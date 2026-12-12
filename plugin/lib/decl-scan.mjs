// 失败路径扫描器的纯函数层：形状表、命中扫描、函数跨度、行规范化/anchor、key 构造、drifted 配对、分片合并。
// 不读文件、不读时钟、不联网；输入是内存里的源码与声明条目，输出纯数据。调用方 tests/decl/failure-path.mjs 只做 I/O 与 checks。
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { sanitize } from "./policy-scan.mjs";

export const SHAPES = [
  { shape: "exit", re: /process\s*\.\s*exit\s*\(/g },
  { shape: "throw", re: /\bthrow\s+/g },
  { shape: "return-false", re: /\breturn\s+false\b/g },
  // 第四类（2026-12-12 形状面补齐）：catch 体尾部把异常改写成「没有」——[] / {} / null / undefined / 裸 return。
  // 只认 catch 块的**末尾语句**：函数体里普通的 return []、try 里的 return、catch 里 if 分支的提前 return
  // 都不是「用一个空结果顶替失败」。token 本身是普通的 return 空值，位置由 findHits 的 catchTail 过滤。
  { shape: "return-empty", re: /\breturn[ \t]*(?:\[\s*\]|\{\s*\}|null\b|undefined\b|;)/g, catchTail: true },
  // 第五类（2026-12-12）：swallowed-catch —— catch 体非空，且体内（函数作用域之外）没有任何退出/转移
  // （throw / return / continue / break / process.exit( / process.abort(），即「抓到后记一笔就继续」。
  // 不是 token 形状：每个 catch 块至多一条，位置由 findHits 的 catchBody 分支产出。
  { shape: "swallowed-catch", catchBody: true },
];

// op 字段允许的形状名（scanFieldGate 的产出词表）——唯一出处。
// 消费方：tests/suites/ops-selftest.mjs 的 SCANNED_SHAPES（对拍 op-table 的 type）与 op-table 的 type 值域；
// 词表外的 type 一律红。coerce-string 的口径见 scanFieldGate 里的注释（只归一、无类型闸的消费形态）。
export const FIELD_SHAPES = [
  "string",
  "string[]",
  "number",
  "uuid",
  "boolean",
  "node",
  "coerce-string",
];

const CONTROL_WORDS = new Set([
  "if", "for", "while", "switch", "catch", "with", "function", "return", "typeof", "new",
  "delete", "void", "in", "of", "instanceof", "do", "else", "try", "finally", "await", "yield",
  "throw", "case", "default", "break", "continue", "var", "let", "const", "class", "extends",
]);

/** catch 块的块体区间（内边界；不递归，嵌套 catch 各自一条）。code 是 sanitize 后的同长文本。 */
function catchBodies(code) {
  const bodies = [];
  for (const match of code.matchAll(/\bcatch\b/g)) {
    const at = match.index;
    // promise.catch(...) / obj.catch：方法调用不是 catch 块。
    if (code.slice(0, at).trimEnd().endsWith(".")) continue;
    let cursor = skipSpace(code, at + "catch".length);
    if (code[cursor] === "(") {
      const close = matchBracket(code, cursor, "(", ")");
      if (close < 0) continue;
      cursor = skipSpace(code, close + 1);
    }
    if (code[cursor] !== "{") continue;
    const end = matchBracket(code, cursor, "{", "}");
    if (end < 0) continue;
    bodies.push({ start: cursor + 1, end });
  }
  return bodies;
}

/** 命中的 return 空值是否是所在 catch 块的末尾语句（后面只剩一个可选分号与空白）。 */
function isEmptyReturnAtTail(code, bodies, match) {
  const body = bodies.find((item) => match.index >= item.start && match.index < item.end);
  if (body === undefined) return;
  const rest = code.slice(match.index + match[0].length, body.end).replace(/^[ \t]*;/, "");
  return rest.trim() === "";
}

/** 函数作用域区间（catch 体内的 function 体与箭头函数块体）：这些块里的 return 不算 catch 的退出。 */
function functionScopes(body) {
  const ranges = [];
  for (const match of body.matchAll(/\bfunction\b/g)) {
    const brace = body.indexOf("{", match.index);
    if (brace < 0) continue;
    const end = matchBracket(body, brace, "{", "}");
    if (end > 0) ranges.push([brace, end]);
  }
  for (const match of body.matchAll(/=>\s*\{/g)) {
    const brace = match.index + match[0].length - 1;
    const end = matchBracket(body, brace, "{", "}");
    if (end > 0) ranges.push([brace, end]);
  }
  return ranges;
}

/**
 * catch 体内（函数作用域之外）是否有退出/转移：throw / return / continue / break / process.exit( / process.abort(。
 * 函数体里的 return 不算（嵌套函数自己的返回）；箭头表达式体里不可能有 return，不特殊处理。
 */
function hasExitTransfer(body) {
  const scopes = functionScopes(body);
  const insideFunction = (index) => scopes.some(([start, end]) => index > start && index < end);
  const pattern = /\b(?:throw|return|continue|break)\b|process\s*\.\s*(?:exit|abort)\s*\(/g;
  for (const match of body.matchAll(pattern)) {
    if (!insideFunction(match.index)) return true;
  }
  return false;
}

/** catch 体是否「静默吞错」：非空、且没有（函数作用域外的）退出/转移。 */
function isSwallowedCatch(code, body) {
  const text = code.slice(body.start, body.end);
  if (text.trim() === "") return false;
  return !hasExitTransfer(text);
}

/**
 * 按源码出现顺序列出形状。catchTail 形状（return-empty）只保留 catch 块尾部的命中；
 * catchBody 形状（swallowed-catch）每个 catch 体至多一条、锚在该 catch 的 `{` 上。
 * 判定在 sanitize 后的同长文本上做，字符串/注释里的 `return []` 与普通函数返回值都不计数。
 */
export function findHits(code) {
  const hits = [];
  const bodies = SHAPES.some((item) => item.catchTail === true || item.catchBody === true) ? catchBodies(code) : [];
  for (const { shape, re, catchTail } of SHAPES) {
    if (re === undefined) continue;
    for (const match of code.matchAll(re)) {
      if (catchTail === true && !isEmptyReturnAtTail(code, bodies, match)) continue;
      hits.push({ index: match.index, shape });
    }
  }
  if (SHAPES.some((item) => item.catchBody === true)) {
    for (const body of bodies) {
      if (isSwallowedCatch(code, body)) hits.push({ index: body.start - 1, shape: "swallowed-catch" });
    }
  }
  hits.sort((left, right) => left.index - right.index || (left.shape < right.shape ? -1 : left.shape > right.shape ? 1 : 0));
  return hits;
}

/** 命中所在整行折叠空白并 trim（保留字符串原文；调用方传入只剥注释的源码）。 */
export function normalizeLine(text, index) {
  let start = text.lastIndexOf("\n", index - 1) + 1;
  let end = text.indexOf("\n", index);
  if (end < 0) end = text.length;
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

function anchorOf(line) {
  return {
    head: line.slice(0, 40),
    hash: createHash("sha256").update(line, "utf8").digest("hex").slice(0, 8),
  };
}

function matchBracket(text, openIndex, open, close) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === open) depth += 1;
    else if (text[index] === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

export function skipSpace(text, index) {
  let at = index;
  while (at < text.length && /\s/.test(text[at])) at += 1;
  return at;
}

/** 函数边界（启发式）：function 声明/表达式、const/let/var 箭头、方法简写。 */
export function collectSpans(code) {
  const spans = [];
  const add = (symbol, brace) => {
    if (symbol === undefined || symbol === null || symbol === "") return;
    if (spans.some((span) => span.name === symbol && span.start === brace)) return;
    const end = matchBracket(code, brace, "{", "}");
    if (end < 0) return;
    spans.push({ name: symbol, start: brace, end, length: end - brace });
  };

  for (const match of code.matchAll(/\bfunction\b\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g)) {
    const paren = match.index + match[0].lastIndexOf("(");
    const close = matchBracket(code, paren, "(", ")");
    if (close < 0) continue;
    const brace = skipSpace(code, close + 1);
    if (code[brace] !== "{") continue;
    let symbol = match[1];
    if (symbol === undefined) {
      const before = code.slice(Math.max(0, match.index - 120), match.index);
      const assigned = /([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?$/.exec(before);
      if (assigned !== null) symbol = assigned[1];
    }
    add(symbol, brace);
  }

  for (const match of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g)) {
    let at = match.index + match[0].length;
    if (code.startsWith("async", at) && /\s/.test(code[at + 5] ?? "")) at = skipSpace(code, at + 5);
    if (code[at] === "(") {
      const close = matchBracket(code, at, "(", ")");
      if (close < 0) continue;
      let arrow = skipSpace(code, close + 1);
      if (code[arrow] !== "=" || code[arrow + 1] !== ">") continue;
      arrow = skipSpace(code, arrow + 2);
      if (code[arrow] === "{") add(match[1], arrow);
      continue;
    }
    if (!/[A-Za-z_$]/.test(code[at] ?? "")) continue;
    let end = at;
    while (end < code.length && /[\w$]/.test(code[end])) end += 1;
    end = skipSpace(code, end);
    if (code[end] !== "=" || code[end + 1] !== ">") continue;
    end = skipSpace(code, end + 2);
    if (code[end] === "{") add(match[1], end);
  }

  const methodRe = /(?:^|[{};,\n])\s*(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  for (const match of code.matchAll(methodRe)) {
    const symbol = match[1];
    if (CONTROL_WORDS.has(symbol)) continue;
    const paren = match.index + match[0].lastIndexOf("(");
    const close = matchBracket(code, paren, "(", ")");
    if (close < 0) continue;
    const brace = skipSpace(code, close + 1);
    if (code[brace] !== "{") continue;
    add(symbol, brace);
  }

  return spans;
}

/** 包含该偏移的最近（最小）函数体；没有则为 <module>。 */
export function symbolAt(spans, index) {
  let found = null;
  for (const span of spans) {
    if (index <= span.start || index >= span.end) continue;
    if (found === null || span.length < found.length) found = span;
  }
  return found === null ? "<module>" : found.name;
}

/** 扫一个文件的源码 → { [key]: { file, symbol, shape, head, hash } }。 */
export function scanSource(file, source) {
  const code = sanitize(source);
  // 命中判定用「字符串/正则也空白化」的版本；整行规范化用「只剥注释」的版本，保留行内原文。
  // 两者与原文等长，所以 hit.index 可以直接映射。
  const lineSource = sanitize(source, { keepStrings: true, keepRegex: true });
  const spans = collectSpans(code);
  const table = {};
  const seen = new Map(); // `${symbol}\0${shape}\0${整行}` -> 出现次数
  for (const hit of findHits(code)) {
    const symbol = symbolAt(spans, hit.index);
    const line = normalizeLine(lineSource, hit.index);
    const { head, hash } = anchorOf(line);
    const groupKey = `${symbol}\u0000${hit.shape}\u0000${line}`;
    const occurrence = (seen.get(groupKey) ?? 0) + 1;
    seen.set(groupKey, occurrence);
    const suffix = occurrence === 1 ? "" : `~${occurrence}`;
    const key = `${file}::${symbol}#${hit.shape}:${head}~${hash}${suffix}`;
    table[key] = { file, symbol, shape: hit.shape, head, hash };
  }
  return table;
}

const KEY_PREFIX_RE = /^(.*::(?:<module>|[A-Za-z_$][\w$]*)#(?:exit|throw|return-false|return-empty|swallowed-catch)):/;

/** key 的配对前缀：<file>::<symbol>#<shape>。 */
function keyPrefix(key) {
  const matched = KEY_PREFIX_RE.exec(key);
  return matched === null ? null : matched[1];
}

const byKey = (left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0);

function bucketByPrefix(items) {
  const buckets = new Map();
  for (const item of items) {
    const prefix = keyPrefix(item.key);
    if (prefix === null) continue;
    const bucket = buckets.get(prefix) ?? [];
    bucket.push(item);
    buckets.set(prefix, bucket);
  }
  return buckets;
}

function noDeclEntry(item, suffix = "") {
  const value = item.value;
  const where =
    value !== null && typeof value === "object"
      ? `${value.symbol ?? "?"} 的 ${value.shape ?? "?"}（${value.file ?? "?"}）`
      : "实现里";
  return {
    key: item.key,
    kind: "no-decl",
    live: value,
    hint: `实况有、声明无：${where} 未登记——核对后补进 failure-path.lock.json 的 entries。${suffix}`,
  };
}

function noLiveEntry(item, suffix = "") {
  return {
    key: item.key,
    kind: "no-live",
    decl: item.value,
    hint: `声明有、实况无：这行登记已对不上实现（命中行文本改动或删除）——核对后从 failure-path.lock.json 删除或修正。${suffix}`,
  };
}

/** 对拍：先算 no-live / no-decl；同 file::symbol#shape 前缀的按 key 排序一对一配成 drifted，配不上保留原类。 */
export function pairDrifted(declared, liveTable) {
  const noDecl = [];
  for (const [key, value] of Object.entries(liveTable)) {
    if (!Object.prototype.hasOwnProperty.call(declared, key)) noDecl.push({ key, value });
  }
  const noLive = [];
  for (const [key, value] of Object.entries(declared)) {
    if (!Object.prototype.hasOwnProperty.call(liveTable, key)) noLive.push({ key, value });
  }

  const entries = [];
  const oldBuckets = bucketByPrefix(noLive);
  const newBuckets = bucketByPrefix(noDecl);
  const prefixes = [...new Set([...oldBuckets.keys(), ...newBuckets.keys()])].sort();
  for (const prefix of prefixes) {
    const oldSide = (oldBuckets.get(prefix) ?? []).sort(byKey);
    const newSide = (newBuckets.get(prefix) ?? []).sort(byKey);
    const pairs = Math.min(oldSide.length, newSide.length);
    for (let index = 0; index < pairs; index += 1) {
      const before = oldSide[index];
      const after = newSide[index];
      entries.push({
        key: before.key,
        kind: "drifted",
        decl: before.value,
        live: after.value,
        hint: `疑似同一行被改：${before.key} → ${after.key}；复核断言是否仍成立。`,
      });
    }
    for (const item of oldSide.slice(pairs)) entries.push(noLiveEntry(item, "（无配对）"));
    for (const item of newSide.slice(pairs)) entries.push(noDeclEntry(item, "（无配对）"));
  }
  for (const item of noLive.filter((entry) => keyPrefix(entry.key) === null).sort(byKey)) {
    entries.push(noLiveEntry(item, "（无配对）"));
  }
  for (const item of noDecl.filter((entry) => keyPrefix(entry.key) === null).sort(byKey)) {
    entries.push(noDeclEntry(item, "（无配对）"));
  }
  return entries;
}

/** 合并多份 entries（按给定顺序）；同一 key 重复 → 抛错，列出 key 与两个来源文件。 */
export function mergeEntries(sources) {
  const merged = {};
  const origin = new Map();
  for (const source of sources) {
    for (const [key, value] of Object.entries(source.entries)) {
      assert(!Object.prototype.hasOwnProperty.call(merged, key), `登记 key 重复：${key}（${origin.get(key)} 与 ${source.file}）`);
      merged[key] = value;
      origin.set(key, source.file);
    }
  }
  return merged;
}

// —— 参数/操作字段的形状识别（批 C12a，2026-12-12）：从 tests/decl/identity-card.mjs 抽出。 ——
//
// 纯函数：只读传入的源码文本；prefix 参数化（工具参数用 "args."，将来的 op 字段用 "op."）。
// 认这些形态：typeof / Array.isArray + some 的 typeof / Number.isInteger|isFinite / trim 判空 /
// enum 闸（isX / CONST.includes|has / 字面量比较链）/ 数组长度闸（length === 0 与否定非空）。
// 认不出 → null（unknown，不许猜）。调用方不得再自带同名识别正则。

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `<prefix><field>` 的正则源码形式（prefix 与 field 都转义；`args?.x` 也要认）。 */
function qualifiedName(field, prefix) {
  const base = prefix.endsWith(".") ? prefix.slice(0, -1) : prefix;
  return `${escapeRegExp(base)}\\??\\.${escapeRegExp(field)}`;
}

/**
 * 字段的局部别名：`const x = args.field` 与 `const x = String(args.field ?? "").trim()`。
 * 2026-12-12（身份卡全量）：只认 `args.x` 会漏掉「先折成本地变量再判空/判整」的真实形态
 * （memory_link 的 from/targets、memory_test 的 note、memory_search 的 limit 都是这样）。
 * 每条返回 `{ name, tail }`：tail = 该声明之后的后缀。判空/长度必须只看后缀——
 * 否则 `domains/relations.mjs` 里 link 的循环变量 `to.length === 0` 会被算到 unlink 的 `args.to` 上。
 */
function fieldAliasTails(field, text, prefix) {
  const qualified = qualifiedName(field, prefix);
  const tails = [];
  const patterns = [
    new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${qualified}\\b`, "g"),
    new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*String\\(\\s*${qualified}\\b`, "g"),
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      tails.push({ name: match[1], tail: text.slice(match.index) });
    }
  }
  return tails;
}


function enumGateOf(field, text, prefix) {
  const qualified = qualifiedName(field, prefix);
  const names = [qualified, escapeRegExp(field)];
  const addName = (name) => {
    const token = escapeRegExp(name);
    if (!names.includes(token)) names.push(token);
  };
  // 别名：const revision = args.revision; 之后的比较链用别名（revision 的真实形态）。
  const aliasPattern = new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*${qualified}\\b`, "g");
  for (const match of text.matchAll(aliasPattern)) addName(match[1]);
  const who = names.join("|");

  // ① 判定函数：isNodeKind(args.kind)。函数名必须 is + 大写开头，正则闸 .test(...) 不在此列。
  // C13（2026-12-12）：排除 isArray——`Array.isArray(x)` 是数组闸，不是值域的枚举闸；
  // 原先它被当成「isX(x) + 返回字符串」读成 string（EN-20 的 area 数组闸成了误报）。
  if (new RegExp(`\\bis(?!Array\\b)[A-Z][A-Za-z0-9_$]*\\s*\\(\\s*(?:${who})\\s*\\)`).test(text)) {
    return { shape: "string", empty: "illegal" };
  }

  // ② 常量成员：PROVENANCES.includes(args.provenance) / SET.has(...)。常量名要求全大写，
  //    避免 text.includes(key) 这类字符串包含被误认。
  const member = new RegExp(`\\b([A-Z][A-Z0-9_]*)\\s*\\.\\s*(?:includes|has)\\s*\\(\\s*(?:${who})\\s*\\)`).exec(text);
  if (member !== null) {
    const values = resolveConstant(member[1], text);
    return {
      shape: "string",
      empty: "illegal",
      ...(values.length > 0 ? { enum: values } : {}),
    };
  }

  // ③ 字面量比较链：同一标识符至少两个字符串字面量比较（qualified / 别名 / 裸字段名）。
  // 2026-12-12（empty 观测）：`typeof x !== "string"` 也会被这条正则抓成比较值，和 `x !== ""`
  // 拼出「两个值」的假 enum（ps.workdir）。比较值是 JS 类型名时不算枚举成员。
  const TYPE_NAMES = new Set(["string", "number", "boolean", "object", "function", "symbol", "bigint", "undefined"]);
  for (const name of names) {
    for (const operator of ["!==", "==="]) {
      const values = [];
      const pattern = new RegExp(`${name}\\s*${operator}\\s*"([^"]*)"`, "g");
      for (const match of text.matchAll(pattern)) {
        if (!TYPE_NAMES.has(match[1])) values.push(match[1]);
      }
      if (values.length >= 2) {
        return { shape: "string", empty: "illegal", enum: [...new Set(values)].sort() };
      }
    }
  }
  return null;
}

/** 同文件里 `const NAME = ["a", "b"]` → ["a","b"]；找不到（导入常量）→ []。 */
function resolveConstant(constName, text) {
  const pattern = new RegExp(`(?:const|let|var)\\s+${escapeRegExp(constName)}\\s*=\\s*\\[([^\\]]*)\\]`);
  const match = pattern.exec(text);
  if (match === null) return [];
  const values = [];
  for (const literal of match[1].matchAll(/"([^"]*)"|'([^']*)'/g)) {
    values.push(literal[1] ?? literal[2]);
  }
  return [...new Set(values)].sort();
}

/**
 * 扫一个字段在实现里的闸。
 * 第一个参数是**字段裸名**（`"area"`），不要带前缀——prefix 由本函数拼上：
 * `scanFieldGate("area", body, "op.")` 扫 `op.area`；传 `"op.area"` 会变成 `op.op.area`，
 * 而并行的裸名分支又会误扫同名变量（C12b 报告存疑 2 记录过这个口径）。
 *
 * prefix 决定字段的限定前缀（工具参数 "args."，op 字段 "op."）。
 * 只认这些形态（batch-A §4 / 03 §2 / C4b-2 / C5 / C13 / H 轮）：
 * typeof、Array.isArray（单独出现即可推 string[]，empty 看长度闸）、
 * Number.isInteger/isFinite、trim 判空、
 * 数组长度闸（length === 0 / !(length > 0) / !(length !== 0)）、
 * enum 闸（isX / CONST.includes|has / 字面量比较链）、
 * 域类型闸（normalizeNode(x) → node；`String(x ?? "")` 再进 .get 查 → uuid）、
 * helper 消费点（areaNameOf / areaDescOf / planEdgeChange / `x ?? now()` → string）。
 * 一个都认不出 → null（unknown，不许猜）。
 *
 * @param {string} field 字段裸名（不含 prefix，如 "area"）
 * @param {string} text 待扫源码（多段可拼接）
 * @param {string} [prefix="args."] 字段限定前缀（工具参数 "args."，op 字段 "op."）
 * @returns {{ shape: string, empty: string, enum?: string[] } | null} 认出的形状与空值语义；认不出为 null
 */
export function scanFieldGate(field, text, prefix = "args.") {
  const qualified = qualifiedName(field, prefix);
  const aliases = fieldAliasTails(field, text, prefix);
  const has = (pattern, source = text) => pattern.test(source);
  const anyAlias = (build) =>
    aliases.some((alias) => has(new RegExp(build(escapeRegExp(alias.name))), alias.tail));
  // C13（2026-12-12）：Array.isArray 是数组的**决定性**证据——原先只在
  // 「!Array.isArray + .some(typeof !== "string")」组合里认；只有数组闸、逐项类型闸藏在 helper
  // （area 走 areaNameOf、keywords 走逐项判据）时会漏进 enum 闸，被 `isArray(x)` 误读成 string。
  // 是否取反都算数组；empty 仍由长度闸决定（空数组合法性不能靠数组闸猜）。
  const arrayCheck = has(new RegExp(`(?:!\\s*)?Array\\.isArray\\(\\s*${qualified}\\b`));
  // 2026-12-12：`String(args.x)` 是消费点的字符串归一（memory_link 的 note 只经 String() 消费，
  // 没有 typeof 闸）；把它记成 string 而不是 unknown——消费点确实按字符串在用。
  // checkAreaName / checkAreaDesc / validateEscalationArgs 是生产树里的字段级消费者：
  // 前两者按区名/描述消费，后者成对消费 sandbox_permissions + justification。
  const stringGate =
    has(new RegExp(`typeof\\s+${qualified}\\b\\s*!==\\s*"string"`)) ||
    has(new RegExp(`String\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`checkAreaName\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`checkAreaDesc\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`validateEscalationArgs\\([^)]*\\b${qualified}\\b`)) ||
    // 2026-12-12（H 轮 op 形状补齐）：闸在 helper 里、识别器原先看不见的消费点——
    // areaNameOf / areaDescOf（品牌归一，lib/field-rules）、planEdgeChange（note 归一，lib/links）、
    // `op.ts ?? now()`（时间戳缺省）。这三类值仍按 string 消费，不该留成 unknown。
    has(new RegExp(`\\bareaNameOf\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`\\bareaDescOf\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`\\bplanEdgeChange\\([^)]*,\\s*${qualified}\\b`)) ||
    has(new RegExp(`${qualified}\\b\\s*\\?\\?\\s*now\\(\\)`));
  // 2026-12-12（H 轮 op 形状补齐）：域类型闸（uuid / node）也要能推导——原先只报告不比对。
  // node：normalizeNode(op.node)（lib/model 的节点归一；非普通对象一律 undefined）；
  // uuid：按 `String(op.id ?? "")` 去图里查——直接查，或先落**不带 .trim() 的**局部别名再查
  // （link/unlink 的 to 是 `const to = String(op.to ?? "");` 再 nodes.get(to)）。
  // 别名要求精确 `String(x ?? "")` + 分号：memory_read/memory_area 的 `String(args.id ?? "").trim()`
  // 是区名/记忆 id 的字符串归一，不是 uuid 查询，不能误判（否则身份卡同步红）。
  // uuid 先于 stringGate 判：uuid 的直接形态里也含 String(op.x），先判 string 会读成 string。
  const nodeGate = has(new RegExp(`\\bnormalizeNode\\(\\s*${qualified}\\b`));
  const uuidDirect = has(new RegExp(`\\.get\\(\\s*String\\(\\s*${qualified}\\b`));
  const uuidAliasPattern = new RegExp(
    `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*String\\(\\s*${qualified}\\s*\\?\\?\\s*""\\s*\\)\\s*;`,
    "g",
  );
  let uuidGate = uuidDirect;
  for (const match of text.matchAll(uuidAliasPattern)) {
    if (new RegExp(`\\.get\\(\\s*${escapeRegExp(match[1])}\\b`).test(text)) {
      uuidGate = true;
      break;
    }
  }
  // 2026-12-12（身份卡全量）：布尔闸——memory_read.includeBody / memory_area.recallable /
  // ps.run_in_background 只有 typeof !== "boolean"，原先一律 unknown。
  const booleanGate = has(new RegExp(`typeof\\s+${qualified}\\b\\s*!==\\s*"boolean"`));
  // 2026-12-12：整数闸经常作用在局部别名上（memory_search 的 requested、ps 的 timeoutMs 直判）。
  const numberGate =
    has(new RegExp(`typeof\\s+${qualified}\\b\\s*!==\\s*"number"`)) ||
    has(new RegExp(`Number\\.(?:isInteger|isSafeInteger|isFinite)\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`!\\s*Number\\.isFinite\\(\\s*${qualified}\\b`)) ||
    anyAlias(
      (name) =>
        `typeof\\s+${name}\\b\\s*!==\\s*"number"` +
        `|Number\\.(?:isInteger|isSafeInteger|isFinite)\\(\\s*${name}\\b` +
        `|!\\s*Number\\.isFinite\\(\\s*${name}\\b`,
    );
  // 字符串判空：直接判 args.x，或先 `const x = String(args.x ?? "").trim()` 再判别名
  // （memory_test 的 note、memory_link 的 from、intake 的 id 都是别名形态）。
  // checkAreaName 明确拒空、validateEscalationArgs 要求 justification 非空；checkAreaDesc 相反（允许空）。
  // 2026-12-12（empty 观测）：`args.x === ""` 也是显式拒空（ps.workdir 的闸就是这个形态）。
  const trimGate =
    has(new RegExp(`${qualified}\\b\\.trim\\(\\)\\.length\\s*===\\s*0`)) ||
    has(new RegExp(`${qualified}\\b\\.trim\\(\\)\\s*===\\s*""`)) ||
    has(new RegExp(`${qualified}\\b\\s*===\\s*""`)) ||
    has(new RegExp(`checkAreaName\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`validateEscalationArgs\\([^)]*\\b${qualified}\\b`)) ||
    // 归一见 id 的别名再进 ledger.has/get/live 查不到就抛「不存在」——空串在这里也是被拒的
    // （memory_unlink.from 只有这一道闸，没有 length 判空）。
    anyAlias((name) => `\\bledger\\.(?:has|get|live)\\(\\s*${name}\\b`) ||
    anyAlias(
      (name) =>
        `\\b${name}\\b\\s*\\.trim\\(\\)\\.length\\s*===\\s*0` +
        `|\\b${name}\\b\\s*\\.length\\s*===\\s*0` +
        `|\\b${name}\\b\\s*===\\s*""`,
    );
  // 数组长度闸：空数组在拒绝分支里被挡掉，才推到 empty illegal；
  // 认 `length === 0` 与「否定非空」两种等价写法，避免把 area: [] 误伤成 illegal。
  // 别名形态：memory_link 的 `const list = args.targets.map(...)` 再判 list.length === 0。
  const emptyArrayGate =
    has(
      new RegExp(
        `${qualified}\\b\\.length\\s*===\\s*0\\b` +
          `|!\\s*\\(?\\s*${qualified}\\b\\.length\\s*(?:!==|>)\\s*0\\b`,
      ),
    ) ||
    anyAlias(
      (name) =>
        `\\b${name}\\b\\.length\\s*===\\s*0\\b` +
        `|!\\s*\\(?\\s*\\b${name}\\b\\.length\\s*(?:!==|>)\\s*0\\b`,
    );

  // 2026-12-12（coerce-string）：只归一、无类型闸的消费形态。区分标准（写死）：
  //   有类型闸 = 出现 typeof / 表声明（assertShape）——保持 string / number / boolean 等；
  //   只归一   = 出现 String(...) / `?? now()` / planEdgeChange(...) 这类消费点，而无 typeof/表声明
  //              —— 实现把任意输入折成字符串，空值有消费语义，记 coerce-string（不再记 string）。
  // 只对 op. 前缀生效：args. 面的形状由身份卡词表声明（string/string[]/...），不扩 coerce-string。
  // 能走到这里的 String(op.id/op.to) 已被 uuidGate 先截走；带 enum / trim 的字段也不算「只归一」。
  const typeofGate = has(new RegExp(`typeof\\s+${qualified}\\b`));
  const enumGate = enumGateOf(field, text, prefix);
  const coerceGate =
    prefix === "op." &&
    !arrayCheck &&
    !nodeGate &&
    !uuidGate &&
    !booleanGate &&
    !numberGate &&
    !typeofGate &&
    !trimGate &&
    enumGate === null &&
    (has(new RegExp(`String\\(\\s*${qualified}\\b`)) ||
      has(new RegExp(`${qualified}\\b\\s*\\?\\?\\s*now\\(\\)`)) ||
      has(new RegExp(`\\bplanEdgeChange\\([^)]*,\\s*${qualified}\\b`)));

  if (arrayCheck) return { shape: "string[]", empty: emptyArrayGate ? "illegal" : "meaningful" };
  if (nodeGate) return { shape: "node", empty: "illegal" };
  if (uuidGate) return { shape: "uuid", empty: "illegal" };
  if (booleanGate) return { shape: "boolean", empty: "illegal" };
  if (coerceGate) return { shape: "coerce-string", empty: "meaningful" };
  // 2026-12-12（empty 观测）：闭合集合（enum / isX / 字面量比较链）里没有 ""，空值会被实现拒掉
  // （memory_link/unlink 的 type 走 isManualLinkType("")→抛错；memory_area 的 action、memory_test 的
  // verdict 走字面量链）。所以有 enum 闸的 string 也记 illegal，而不是因为「没写 trim」记 meaningful。
  if (stringGate) return { shape: "string", empty: trimGate || enumGate !== null ? "illegal" : "meaningful" };
  if (numberGate) return { shape: "number", empty: "illegal" };
  if (enumGate !== null) return enumGate;
  return null;
}

/**
 * 参数的类型闸种类（2026-12-12：身份卡新增 gate 列；NULL-1 用它区分 typeof/coerce）：
 *   "typeof" = 有显式类型/域判据：typeof 比较、assertShape 表、数组闸、isX()/常量成员/字面量比较链、
 *              uuid 查询、node 归一、checkAreaName/assertKeyShape 这类字段级校验器；
 *   "coerce" = 没有类型闸，只有 String(x) / `x ??` 归一；
 *   认不出 → undefined（不猜，交卡表裁决）。
 * 与 scanFieldGate 的分工：那边给 shape/empty，这里只回答「有没有类型闸」。
 */
export function gateKindOf(field, text, prefix = "args.") {
  const qualified = qualifiedName(field, prefix);
  const aliases = fieldAliasTails(field, text, prefix);
  const has = (pattern) => pattern.test(text);
  const anyAlias = (build) => aliases.some((alias) => new RegExp(build(escapeRegExp(alias.name))).test(alias.tail));
  const TYPE_NAMES = new Set(["string", "number", "boolean", "object", "function", "symbol", "bigint", "undefined"]);
  const literalChain = (name) => {
    let hit = false;
    for (const operator of ["!==", "==="]) {
      const pattern = new RegExp(`${name}\\s*${operator}\\s*"([^"]*)"`, "g");
      const values = [];
      for (const match of text.matchAll(pattern)) if (!TYPE_NAMES.has(match[1])) values.push(match[1]);
      if (values.length >= 2) hit = true;
    }
    return hit;
  };
  const isPredicate =
    has(new RegExp(`\\bis(?!Array\\b)[A-Z][A-Za-z0-9_$]*\\s*\\(\\s*${qualified}\\s*\\)`)) ||
    anyAlias((name) => `\\bis(?!Array\\b)[A-Z][A-Za-z0-9_$]*\\s*\\(\\s*${name}\\s*\\)`);
  const memberGate =
    has(new RegExp(`\\b[A-Z][A-Z0-9_]*\\s*\\.\\s*(?:includes|has)\\s*\\(\\s*${qualified}\\s*\\)`)) ||
    anyAlias((name) => `\\b[A-Z][A-Z0-9_]*\\s*\\.\\s*(?:includes|has)\\s*\\(\\s*${name}\\s*\\)`);
  const literalEnum = literalChain(qualified) || aliases.some((alias) => literalChain(escapeRegExp(alias.name)));
  const typeofGate =
    has(new RegExp(`typeof\\s+${qualified}\\b`)) || anyAlias((name) => `typeof\\s+${name}\\b`);
  const arrayGate =
    has(new RegExp(`(?:!\\s*)?Array\\.isArray\\(\\s*${qualified}\\b`)) ||
    anyAlias((name) => `(?:!\\s*)?Array\\.isArray\\(\\s*${name}\\b`);
  const nodeGate = has(new RegExp(`\\bnormalizeNode\\(\\s*${qualified}\\b`)) || anyAlias((name) => `\\bnormalizeNode\\(\\s*${name}\\b`);
  const uuidGate =
    has(new RegExp(`\\.(?:get|has|live)\\(\\s*String\\(\\s*${qualified}\\b`)) ||
    anyAlias((name) => `\\.(?:get|has|live)\\(\\s*${name}\\b`);
  const numberGate =
    has(new RegExp(`Number\\.(?:isInteger|isSafeInteger|isFinite)\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`!\\s*Number\\.isFinite\\(\\s*${qualified}\\b`)) ||
    anyAlias((name) => `Number\\.(?:isInteger|isSafeInteger|isFinite)\\(\\s*${name}\\b`);
  const assertShapeGate = Object.prototype.hasOwnProperty.call(scanAssertShape(text), field);
  const helperGate = new RegExp(
    `\\b(?:checkAreaName|checkAreaDesc|areaNameOf|areaDescOf|assertKeyShape|assertBody|normalizeAreaName|validateEscalationArgs)\\s*\\([^)]*${qualified}\\b`,
  ).test(text);
  const coerceGate =
    has(new RegExp(`String\\(\\s*${qualified}\\b`)) ||
    has(new RegExp(`${qualified}\\b\\s*\\?\\?`)) ||
    aliases.some((alias) => new RegExp(`String\\(\\s*${escapeRegExp(alias.name)}\\b`).test(text));
  if (
    typeofGate ||
    arrayGate ||
    nodeGate ||
    uuidGate ||
    numberGate ||
    isPredicate ||
    memberGate ||
    literalEnum ||
    assertShapeGate ||
    helperGate
  ) {
    return "typeof";
  }
  if (coerceGate) return "coerce";
  return undefined;
}

/**
 * `assertShape({ id: { type: "string" }, force: { type: "boolean" } }, args, "tool")` 的声明表读取：
 * 这是生产树里**表驱动的字段闸**（memory_area 的闭包参数表），机器应当能读，不该当 unknown。
 * 只取第一个实参的对象字面量；返回 `{ [field]: { shape, empty } }`（多张表合并，后者覆盖前者）。
 * @param {string} text 源码文本
 * @returns {Record<string, { shape: string, empty: string }>}
 */
export function scanAssertShape(text) {
  const found = {};
  for (const match of text.matchAll(/\bassertShape\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const close = matchParen(text, open);
    if (close < 0) continue;
    const callArgs = text.slice(open + 1, close);
    const brace = callArgs.indexOf("{");
    if (brace < 0) continue;
    const braceEnd = matchBracket(callArgs, brace, "{", "}");
    if (braceEnd < 0) continue;
    for (const entry of callArgs.slice(brace + 1, braceEnd).matchAll(/([A-Za-z_$][\w$]*)\s*:\s*\{([^{}]*)\}/g)) {
      const type = /(?:^|[,{\s])type\s*:\s*"([A-Za-z]+)"/.exec(entry[2]);
      if (type === null) continue;
      found[entry[1]] = { shape: type[1] === "integer" ? "number" : type[1], empty: "illegal" };
    }
  }
  return found;
}

/** 括号配对（只数括号；assertShape 的声明表里没有嵌套括号/字符串括号）。 */
function matchParen(text, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// —— 身份卡的 empty 值域（2026-12-12 第三态 equivalent）。 ——
//
// 卡的主张：illegal（空是类型错）| meaningful（空有 distinct 语义）|
//             equivalent（实现接受空，但空与省略等价、没有 distinct 语义——宽容但显式登记）。
// 实况观测仍是 rejected / accepted / unknown（不折成卡的语言）；equivalent 是「卡与实况一致」的
// 第三种登记方式，不是把实况改成 equivalent。派生器只回答一个问题：实况是否支持 equivalent。
export const EMPTY_CARD_VALUES = ["illegal", "meaningful", "equivalent"];

/**
 * 实况是否与卡的 `equivalent` 一致：**观测到 accepted**，且实现/文案没有 distinct 空语义。
 * rejected / unknown 都不算（卡 equivalent 而实况 rejected 是差异：实现比声明严）。
 * @param {string} observation 实况空值观测（rejected | accepted | unknown）
 * @param {boolean} hasDistinctSemantics 实现/文案是否有 distinct 空语义（与省略不同的行为）
 * @returns {boolean}
 */
export function isEquivalentEmpty(observation, hasDistinctSemantics) {
  return observation === "accepted" && hasDistinctSemantics !== true;
}
