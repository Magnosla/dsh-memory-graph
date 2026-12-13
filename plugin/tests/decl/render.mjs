// 渲染通道接入点（报告模式，C23 真对拍；2026-12-13 批6b 表搬到 lib/render-face.mjs 并合并分类）：声明面（RENDER_FILES 的 visible/excluded 全量归类）↔
// 实况面（运行期目录 + 根 *.mjs/*.js 动态枚举）。三条对拍：unknown-file / no-live / 证据闭合。
//
// 报告模式：不拦截、不改行为；`node tests/decl-engine.mjs --only=render --out=tmp/decl-report` 产清单、恒 exit 0。
// 不进 decl-points、不进 gate（渲染进 gate 的执法逻辑保持现状：只跑 compare 的证据条目）。
//
// 口径（C23）：
//   声明面：lib/render-face.mjs 的 RENDER_FILES（class: visible|excluded）——每个运行期文件必须
//     显式归为 visible（会向模型输出文本，要证据闭合）或 excluded（写一句 why），二者其一。
//   实况面：runtimeFiles() 动态枚举 RUNTIME_DIRS + 根 *.mjs/*.js，不再用手写列表当扫描面。
//   对拍：unknown-file（实况有、声明没归类 → 红，新文件自动入面）/ no-live（visible 在实况里不存在 → 红）/
//     证据闭合（扫描面 = 全部 visible 文件；splice 规则与词表不变）。
//   splice = 模板 `${expr}` 与字符串 `"…" + x` / `x + "…"`；认不出的记 `<unknown-splice>`，不猜。
//   字面量级 multi：该 splice 所属的字面量静态部分含转义 `\n` 或真换行 → multi（放行单行规则）；否则 single。
//   证据（自动，不登记）：flat(...) / JSON.stringify(...) / 常量字面量 / 语法 number·boolean / 已登记字段。
//
// 依赖：node:fs/path/url、lib/tree.mjs 的 RUNTIME_DIRS、lib/policy-scan.mjs 的 sanitize、
//      lib/decl-scan.mjs 的 collectSpans/symbolAt、lib/render-face.mjs（归类/字段/例外/词表）；
//      不静态 import decl-engine（TLA 环）。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_DIRS } from "../../lib/tree.mjs";
import { clientName, entryName } from "../../lib/paths.mjs";
import { sanitize } from "../../lib/policy-scan.mjs";
import { collectSpans, symbolAt } from "../../lib/decl-scan.mjs";
import {
  RENDER_FIELDS,
  RENDER_FILES,
  RENDER_OUTLET_OVERRIDES,
} from "../../lib/render-face.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/tests/decl
const PLUGIN = resolve(HERE, "..", ".."); // plugin 树

export const name = "render";

/** 证据词表（固定）：single 的 splice 命中即自动通过，不需要登记。 */
export const RENDER_EVIDENCE = Object.freeze(["const", "flat", "JSON.stringify", "label", "number", "boolean", "field"]);

export const EVIDENCE_WORDS = RENDER_EVIDENCE;

/** 出口覆盖只允许这两种；未覆盖时按字面量判。 */
const OUTLET_KINDS = new Set(["single", "multi"]);

// 入口文件名只能从 lib/paths.mjs 拿（static-guards 的文件名闸）；声明表用占位，这里解析。
const FILE_TOKENS = Object.freeze({ "<client>": clientName(), "<entry>": entryName() });

/** 文件清单归一：字符串或 {file, why} → 解析占位、去重排序的文件名数组。 */
function fileList(source) {
  return [
    ...new Set(
      source
        .map((item) => (typeof item === "string" ? item : item?.file))
        .filter((file) => typeof file === "string" && file !== "")
        .map((file) => FILE_TOKENS[file] ?? file),
    ),
  ].sort();
}

/** 声明：{ fields, overrides, visible, excluded }（visible/excluded 是全量归类，不逐条登记 splice）。 */
export function buildDecl(options = {}) {
  const fieldsSource = Array.isArray(options.fields) ? options.fields : RENDER_FIELDS;
  const fields = [
    ...new Set(
      fieldsSource
        .map((item) => (typeof item === "string" ? item : item?.field))
        .filter((name) => typeof name === "string" && name !== ""),
    ),
  ].sort();
  const overridesSource = Array.isArray(options.overrides) ? options.overrides : RENDER_OUTLET_OVERRIDES;
  const overrides = {};
  for (const item of overridesSource) {
    if (item === null || typeof item !== "object" || typeof item.outlet !== "string" || item.outlet === "") continue;
    if (!OUTLET_KINDS.has(item.kind)) continue;
    overrides[item.outlet] = { kind: item.kind, why: String(item.why ?? "") };
  }
  const visible = fileList(Array.isArray(options.visible) ? options.visible : RENDER_FILES.filter((item) => item.class === "visible"));
  const excluded = fileList(Array.isArray(options.excluded) ? options.excluded : RENDER_FILES.filter((item) => item.class === "excluded"));
  return { fields, overrides, visible, excluded };
}

export const decl = buildDecl();

/**
 * 条目侧检查（2026-12-13 批6b，红）：
 *   ① visible 文件存在（现有 surfaceProblems 的 no-live 保留；这里只判条目语义，不重复读面）；
 *   ② 派生候选：标 excluded 的运行期文件，源码里出现渲染证据（DERIVED_EVIDENCE）→ 红（例外才写 why，暂人工）；
 *   ③ RENDER_FIELDS：每个字段至少在某个 visible 文件里出现过（没用 → 死字段 → 红）。
 * sources：file → 源码（调用方注入；placeholder <client>/<entry> 已解析后的文件名）。
 */
export const DERIVED_EVIDENCE = Object.freeze(["flat(", 'type:"text"', "statusText(", "badgeLabel("]);

/** 人工例外（暂）：为什么这些 excluded 文件里出现证据词仍不归 visible。 */
export const DERIVED_EVIDENCE_EXCEPTIONS = Object.freeze([
  { file: "diary.mjs", why: "根 CLI：flat 只用于终端列表输出（console.log），不进模型可见面" },
  { file: "index.js", why: "组合根有本地 statusText() 函数（不是 lib/status-text 的调用），只做宿主接线" },
]);

const DERIVED_PATTERNS = Object.freeze([
  { word: "flat(", re: /(^|[^.\w])flat\(/m },
  { word: 'type:"text"', re: /type\s*:\s*"text"/ },
  { word: "statusText(", re: /(^|[^.\w])statusText\(/m },
  { word: "badgeLabel(", re: /(^|[^.\w])badgeLabel\(/m },
]);

export function renderEntryProblems({ files = RENDER_FILES, fields = RENDER_FIELDS, sources = {} } = {}) {
  const problems = [];
  const resolve = (file) => FILE_TOKENS[file] ?? file;
  const exempt = new Set(DERIVED_EVIDENCE_EXCEPTIONS.map((item) => item.file));
  const visibleSources = [];
  for (const item of Array.isArray(files) ? files : []) {
    const raw = String(item?.file ?? "");
    const file = resolve(raw);
    if (file === "" || (item?.class !== "visible" && item?.class !== "excluded")) continue;
    const source = sources[file];
    if (typeof source !== "string") continue;
    if (item.class === "visible") {
      visibleSources.push(source);
      continue;
    }
    if (exempt.has(file)) continue;
    const code = sanitize(source);
    const hit = DERIVED_PATTERNS.find((pattern) => pattern.re.test(code));
    if (hit !== undefined) problems.push(`${file}：标 excluded 但源码里有渲染证据 ${hit.word}——归 visible 或写 why 登记例外`);
  }
  for (const entry of Array.isArray(fields) ? fields : []) {
    const field = String(entry?.field ?? "");
    if (field === "") continue;
    const used = visibleSources.some((source) => new RegExp(`\\b${field}\\b`).test(source));
    if (!used) problems.push(`RENDER_FIELDS 的 ${field} 没在任何 visible 文件里出现（死字段）`);
  }
  return problems;
}

// —— 纯词法小工具（不读文件、不读时钟） ——

function skipSpace(text, index) {
  let at = index;
  while (at < text.length && /\s/.test(text[at])) at += 1;
  return at;
}

function skipSpaceBack(text, index) {
  let at = index;
  while (at >= 0 && /\s/.test(text[at])) at -= 1;
  return at;
}

/** 从引号起跳过一段普通字符串；返回闭引号后一位（未闭合到行尾）。 */
function skipQuoted(text, start) {
  const quote = text[start];
  let at = start + 1;
  while (at < text.length) {
    if (text[at] === "\\") {
      at += 2;
      continue;
    }
    if (text[at] === quote) return at + 1;
    if (text[at] === "\n") return at;
    at += 1;
  }
  return at;
}

/** 从反引号起跳过整段模板（含 ${…} 嵌套）；返回闭反引号后一位。 */
function skipTemplate(text, start) {
  let at = start + 1;
  while (at < text.length) {
    const ch = text[at];
    if (ch === "\\") {
      at += 2;
      continue;
    }
    if (ch === "`") return at + 1;
    if (ch === "$" && text[at + 1] === "{") {
      const close = matchPair(text, at + 2, "{", "}");
      if (close < 0) return at;
      at = close + 1;
      continue;
    }
    at += 1;
  }
  return at;
}

/** 从开括号后一位起找配对闭括号；跳过字符串/模板；找不到 -1。 */
function matchPair(text, start, open, close) {
  let depth = 1;
  let at = start;
  while (at < text.length) {
    const ch = text[at];
    if (ch === '"' || ch === "'") {
      at = skipQuoted(text, at);
      continue;
    }
    if (ch === "`") {
      at = skipTemplate(text, at);
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return at;
    }
    at += 1;
  }
  return -1;
}

/** 从 end 起吸收成员/下标/调用链，返回链尾后一位。 */
function extendChain(text, end) {
  let at = end;
  while (at < text.length) {
    const ch = text[at];
    if (ch === "." || (ch === "?" && text[at + 1] === ".")) {
      at = ch === "?" ? at + 2 : at + 1;
      while (at < text.length && /[\w$]/.test(text[at])) at += 1;
      continue;
    }
    if (ch === "[") {
      const close = matchPair(text, at + 1, "[", "]");
      if (close < 0) return at;
      at = close + 1;
      continue;
    }
    if (ch === "(") {
      const close = matchPair(text, at + 1, "(", ")");
      if (close < 0) return at;
      at = close + 1;
      continue;
    }
    break;
  }
  return at;
}

const OPERAND_PREFIXES = ["typeof", "await", "new"];

/** `+` 右侧的操作数；纯字符串 → null（静态拼接）；认不出 → null。 */
function readOperand(text, index) {
  let at = skipSpace(text, index);
  const start = at;
  if (at >= text.length) return null;
  if (text[at] === '"' || text[at] === "'") return null;
  if (text[at] === "`") {
    const end = skipTemplate(text, at);
    return end > at + 1 ? { expr: text.slice(at, end) } : null;
  }
  let prefix = "";
  for (const word of OPERAND_PREFIXES) {
    if (text.startsWith(word, at) && /\s/.test(text[at + word.length] ?? "")) {
      prefix += `${word} `;
      at = skipSpace(text, at + word.length);
      break;
    }
  }
  while (text[at] === "!" || text[at] === "-" || text[at] === "+") {
    prefix += text[at];
    at = skipSpace(text, at + 1);
  }
  let end = -1;
  if (text[at] === "(" || text[at] === "[") {
    const close = matchPair(text, at + 1, text[at], text[at] === "(" ? ")" : "]");
    if (close < 0) return null;
    end = extendChain(text, close + 1);
  } else if (/[A-Za-z_$]/.test(text[at] ?? "")) {
    end = at;
    while (end < text.length && /[\w$]/.test(text[end])) end += 1;
    end = extendChain(text, end);
  } else if (/[0-9]/.test(text[at] ?? "")) {
    end = at;
    while (end < text.length && /[\w.]/.test(text[end])) end += 1;
    end = extendChain(text, end);
  }
  if (end <= start) return null;
  const expr = text.slice(start, end).trim();
  return expr === "" || expr === prefix.trim() ? null : { expr };
}

/** `+` 左侧的操作数（`x + "…"` 用）；纯字符串 → null。 */
function readOperandBefore(text, plusIndex) {
  let at = skipSpaceBack(text, plusIndex - 1);
  if (at < 0) return null;
  let start = at;
  if (text[at] === ")" || text[at] === "]") {
    const wasCall = text[at] === ")";
    const open = wasCall ? "(" : "[";
    const close = wasCall ? ")" : "]";
    let depth = 1;
    at -= 1;
    while (at >= 0) {
      if (text[at] === close) depth += 1;
      else if (text[at] === open) {
        depth -= 1;
        if (depth === 0) break;
      }
      at -= 1;
    }
    if (at < 0) return null;
    start = at;
    // 调用形态要把函数名一起收进 expr（`flat(...)` 才是 flat 证据；只取 `(...)` 会丢证据）。
    if (wasCall) {
      let callee = start - 1;
      while (callee >= 0 && /[\w$.]/.test(text[callee])) callee -= 1;
      start = callee + 1;
    }
  } else {
    while (at >= 0 && /[\w$.?]/.test(text[at])) at -= 1;
    start = at + 1;
  }
  const expr = text.slice(start, skipSpaceBack(text, plusIndex - 1) + 1).trim();
  if (expr === "" || /^["'`]/.test(expr)) return null;
  return { expr };
}

/** 字面量静态部分是否含转义 \n 或真换行（per-literal 的 multi 判据）。 */
function literalHasNewline(raw) {
  return raw.includes("\\n") || raw.includes("\n");
}

/** 扫一段（已剥注释、保留字符串的）源码 → [{ expr, unknown, at, multi }]。 */
function scanSplices(text) {
  const splices = [];
  let at = 0;
  while (at < text.length) {
    const ch = text[at];
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(text, at);
      const multi = literalHasNewline(text.slice(at, end));
      const after = skipSpace(text, end);
      if (text[after] === "+") {
        const operand = readOperand(text, after + 1);
        if (operand === null) {
          const next = skipSpace(text, after + 1);
          const nextChar = text[next];
          if (nextChar !== '"' && nextChar !== "'" && nextChar !== "`") {
            splices.push({ expr: "<unknown-splice>", unknown: true, at: next, multi });
          }
        } else {
          splices.push({ ...operand, at: after + 1, multi });
        }
      }
      const before = skipSpaceBack(text, at - 1);
      if (text[before] === "+") {
        const operand = readOperandBefore(text, before);
        if (operand !== null) splices.push({ ...operand, at: before, multi });
      }
      at = end;
      continue;
    }
    if (ch === "`") {
      const end = skipTemplate(text, at);
      // 先判整段模板的静态部分是否含换行（不是表达式内部的换行）。
      const chunks = [];
      let chunkStart = at + 1;
      let inner = at + 1;
      while (inner < end) {
        if (text[inner] === "\\") {
          inner += 2;
          continue;
        }
        if (text[inner] === "$" && text[inner + 1] === "{") {
          chunks.push(text.slice(chunkStart, inner));
          const close = matchPair(text, inner + 2, "{", "}");
          if (close < 0 || close > end) {
            splices.push({ expr: "<unknown-splice>", unknown: true, at: inner, multi: literalHasNewline(chunks.join("")) });
            break;
          }
          const expr = text.slice(inner + 2, close).trim();
          splices.push(
            expr === ""
              ? { expr: "<unknown-splice>", unknown: true, at: inner, multi: literalHasNewline(chunks.join("")) }
              : { expr, at: inner, multi: literalHasNewline(chunks.join("")) },
          );
          inner = close + 1;
          chunkStart = inner;
          continue;
        }
        inner += 1;
      }
      chunks.push(text.slice(chunkStart, end - 1));
      const multi = literalHasNewline(chunks.join(""));
      for (const splice of splices) if (splice.at > at && splice.at < end) splice.multi = multi;
      const after = skipSpace(text, end);
      if (text[after] === "+") {
        const operand = readOperand(text, after + 1);
        if (operand === null) {
          const next = skipSpace(text, after + 1);
          const nextChar = text[next];
          if (nextChar !== '"' && nextChar !== "'" && nextChar !== "`") {
            splices.push({ expr: "<unknown-splice>", unknown: true, at: next, multi });
          }
        } else {
          splices.push({ ...operand, at: after + 1, multi });
        }
      }
      at = end;
      continue;
    }
    at += 1;
  }
  return splices;
}

// —— 扫描面与实况 ——

function walk(dir, prefix) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, rel) : [rel];
  });
}

/**
 * 实况面：运行期目录（RUNTIME_DIRS）+ 根 *.mjs/*.js 的动态枚举。
 * 这是声明面的对拍对手——新文件不加这里，加了也不用在别处维护；未归类会被 unknown-file 点出来。
 */
export function runtimeFiles(pluginDir) {
  const out = [];
  for (const layer of RUNTIME_DIRS) {
    const base = join(pluginDir, layer);
    for (const rel of walk(base, "").filter((item) => item.endsWith(".mjs"))) out.push(`${layer}/${rel}`);
  }
  for (const entry of readdirSync(pluginDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) out.push(entry.name);
  }
  return [...new Set(out)].sort();
}

/**
 * 声明面 ↔ 实况面对拍（纯函数，不读盘）：files 是相对插件根的路径数组。
 * - unknown-file：实况有、visible/excluded 都没归类 → 红（新文件自动入面的落点）；
 * - no-live：visible 里的文件在实况里不存在 → 红（改名/删除后忘了更新清单）。
 */
export function surfaceProblems(declared, files) {
  const visible = new Set(Array.isArray(declared?.visible) ? declared.visible : []);
  const excluded = new Set(Array.isArray(declared?.excluded) ? declared.excluded : []);
  const actual = new Set(Array.isArray(files) ? files : []);
  const entries = [];
  for (const file of [...actual].sort()) {
    if (visible.has(file) || excluded.has(file)) continue;
    entries.push({
      key: `${file}::<unknown-file>`,
      kind: "unknown-file",
      live: { file },
      hint: "实况运行期文件未归类：在 lib/render-face.mjs 的 RENDER_FILES 显式登记 visible 或 excluded（为什么它不向模型输出文本）",
    });
  }
  for (const file of [...visible].sort()) {
    if (actual.has(file)) continue;
    entries.push({
      key: `${file}::<missing>`,
      kind: "no-live",
      decl: { file },
      hint: "visible 清单里的文件在实况里不存在：改名/删除后忘更新清单，或清单写错",
    });
  }
  return entries;
}

/** 只读 visible 文件（不存在的跳过——由 no-live 报，不在这里崩）。 */
function readVisibleSources(pluginDir, declared) {
  const out = [];
  for (const file of declared.visible) {
    if (!existsSync(join(pluginDir, file))) continue;
    out.push({ file, source: readFileSync(join(pluginDir, file), "utf8") });
  }
  return out;
}

/** `ctx.sources` 支持对象映射（{ rel: src }）或数组（[{ file, source }]）；测试注入用。 */
function normalizeSources(sources) {
  if (Array.isArray(sources)) return sources;
  if (sources !== null && typeof sources === "object") {
    return Object.entries(sources).map(([file, source]) => ({ file, source }));
  }
  throw new Error("ctx.sources 必须是 { rel: src } 对象或 [{ file, source }] 数组");
}

/** 同文件里 const 声明/解构/import 绑定名（裸标识符的 const 证据）。 */
function constNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of text.matchAll(/\bconst\s*\{([^}]*)\}/g)) {
    for (const name of match[1].matchAll(/[A-Za-z_$][\w$]*/g)) names.add(name[0]);
  }
  for (const match of text.matchAll(/^import\s*\{([^}]*)\}/gm)) {
    for (const name of match[1].matchAll(/[A-Za-z_$][\w$]*/g)) names.add(name[0]);
  }
  return names;
}

function isStringLiteral(value) {
  return /^"(?:\\.|[^"\\])*"$/s.test(value) || /^'(?:\\.|[^'\\])*'$/s.test(value);
}

function numberSyntax(value) {
  if (value === "") return false;
  if (/^!/.test(value)) return true; // 规格把 !x 归在数字侧
  if (/^Number\s*\(/.test(value)) return true;
  if (/\.length\b/.test(value)) return true;
  if (/(?:===|!==|==|!=|<=|>=|<|>)/.test(value)) return true;
  if (/^[-+]?\d[\d_]*(?:\.\d+)?$/.test(value) || /^0[xX][0-9a-fA-F]+$/.test(value)) return true;
  if (/[-+*/%]/.test(value) && /[A-Za-z0-9_$)\]]/.test(value)) return true; // 算术
  return false;
}

/** 语法证据：{evidence, field?}；evidence="" 表示没有安全证据。 */
function evidenceOf(expr, consts) {
  const value = String(expr ?? "").trim();
  if (value === "") return { evidence: "" };
  if (/\bflat(?:Map)?\s*\(/.test(value) || /\bmap\(\s*flat\s*\)/.test(value)) return { evidence: "flat" };
  if (/^JSON\s*\.\s*stringify\s*\(/.test(value)) return { evidence: "JSON.stringify" };
  // label(...) = 固定文案枚举（tools/area.mjs:167：flag ? "默认可召回" : "默认不召回"），不插值用户文本。
  if (/^label\s*\(/.test(value)) return { evidence: "label" };
  if (isStringLiteral(value) || /^`(?:\\.|[^`$])*`$/s.test(value)) return { evidence: "const" }; // 常量字面量
  if (/^(?:true|false)$/.test(value)) return { evidence: "boolean" };
  if (numberSyntax(value)) return { evidence: "number" };
  const field = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.exec(value);
  if (field !== null) return { evidence: "field", field: field[0].split(".").pop() }; // 支持 a.b.c，登记末段字段名
  if (/^[A-Za-z_$][\w$]*$/.test(value) && consts.has(value)) return { evidence: "const" }; // const 绑定
  return { evidence: "" };
}

/** 扫一个文件，往 out 里累加出口与 splice；同一出口同一 expr 只留一条（严格取 single）。 */
function scanFile(rel, source, out) {
  const text = sanitize(String(source ?? ""), { keepStrings: true, keepRegex: true });
  const spans = collectSpans(sanitize(String(source ?? "")));
  const consts = constNames(text);
  for (const splice of scanSplices(text)) {
    const symbol = symbolAt(spans, splice.at);
    const outlet = `${rel}::${symbol}`;
    const info = out.outlets[outlet] ?? (out.outlets[outlet] = { outlet, file: rel, symbol, splices: 0 });
    const key = `${outlet}::${splice.expr}`;
    if (Object.prototype.hasOwnProperty.call(out.splices, key)) {
      if (out.splices[key].multi === true && splice.multi !== true) out.splices[key].multi = false;
      continue;
    }
    const evidence = evidenceOf(splice.expr, consts);
    out.splices[key] = {
      outlet,
      file: rel,
      expr: splice.expr,
      multi: splice.multi === true,
      ...(splice.unknown === true ? { unknown: true } : {}),
      ...evidence,
    };
    info.splices += 1;
  }
}

/**
 * 实况（引擎入口）：返回 { outlets, splices, files, surface }。
 * - ctx.sources 注入（套件夹具）→ 只做证据闭合，不判归类（fixture 不是实况面）；ctx.visible 可限定扫描集。
 * - 否则动态枚举实况面：扫描面 = 声明里的全部 visible，surface = unknown-file / no-live 条目。
 */
export function live(ctx = {}) {
  const plugin = typeof ctx.plugin === "string" && ctx.plugin !== "" ? ctx.plugin : PLUGIN;
  const fixture = ctx.sources !== undefined;
  const files = fixture ? [] : runtimeFiles(plugin);
  const surface = fixture ? [] : surfaceProblems(decl, files);
  const sources = fixture ? normalizeSources(ctx.sources) : readVisibleSources(plugin, decl);
  if (sources.length === 0) throw new Error("扫描面为空：0 个源文件");
  const allowed = fixture ? (Array.isArray(ctx.visible) ? new Set(fileList(ctx.visible)) : null) : new Set(decl.visible);
  const out = { outlets: {}, splices: {}, files, surface };
  for (const item of sources) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error("ctx.sources 的项必须是 { file, source } 对象");
    const rel = String(item.file ?? "").replace(/\\/g, "/");
    if (rel === "") throw new Error("ctx.sources 的项缺 file");
    if (allowed !== null && !allowed.has(rel)) continue;
    scanFile(rel, item.source, out);
  }
  return out;
}

const byKey = (left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0);

/**
 * 对拍（证据闭合）：不逐条登记 splice。
 * - multi（按所属字面量判，或出口覆盖 multi）→ 不套单行规则，直接放行；
 * - single：证据命中词表（或已登记字段）→ 自动通过；否则 unknown-live；
 * - 声明表里的例外出口实况不存在 → no-live。
 */
export function compare(declared, observed) {
  const fields = new Set(Array.isArray(declared?.fields) ? declared.fields : []);
  const overrides = declared?.overrides ?? {};
  const liveOutlets = observed?.outlets ?? {};
  const liveSplices = observed?.splices ?? {};
  const entries = [];

  for (const [key, splice] of Object.entries(liveSplices)) {
    const override = overrides[splice.outlet];
    const mode = override?.kind === "multi" ? "multi" : override?.kind === "single" ? "single" : splice.multi === true ? "multi" : "single";
    if (mode === "multi") continue;
    const live = { outlet: splice.outlet, expr: splice.expr, evidence: String(splice.evidence ?? "") };
    if (splice.unknown === true) {
      entries.push({ key, kind: "unknown-live", live, hint: "unknown-splice：识别不出动态项形态，按实况报告、不猜" });
      continue;
    }
    const evidence = String(splice.evidence ?? "");
    if (evidence === "field") {
      if (!fields.has(splice.field)) {
        entries.push({
          key,
          kind: "unknown-live",
          live: { ...live, field: splice.field },
          hint: `字段未登记：${splice.field}（渲染文本只取该字段才登记进 RENDER_FIELDS）`,
        });
      }
      continue;
    }
    if (evidence === "") {
      entries.push({
        key,
        kind: "unknown-live",
        live,
        hint: "single 字面量里的 splice 无安全证据（flat / JSON.stringify / 常量 / 语法 number·boolean / 已登记字段）",
      });
    }
  }

  for (const [outlet, override] of Object.entries(overrides)) {
    if (liveOutlets[outlet] !== undefined) continue;
    entries.push({
      key: `${outlet}::<outlet>`,
      kind: "no-live",
      decl: { outlet, ...override },
      hint: "例外出口声明有、实况无：对不上实现（函数改名/删除）",
    });
  }

  return entries.sort(byKey);
}
