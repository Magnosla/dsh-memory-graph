// 账面扫描器（#11，2026-12-12 双射版）：对 immunity/tables/facts.mjs 逐条算问题，并让 live 与 FACTS 双射。
//
// 纯函数层：scanFacts({ plugin }) 只读；不 import 引擎，不写盘，不读时钟。
//
// 尺子（2026-12-12 用户统一口径）：
//   live     = 运行期层（tools/domains/organs/wire/lib + 根 *.mjs/*.js）里**所有纯字符串集合常量**
//              （数组不论导出与否、不论长度；`new Set([...])` 的集合字面量按同一类处理——它同样是
//              一份值集合、同样会被第二个文件抄一遍；空数组 `[]` 不是值集合，不列）。
//   declared = FACTS（双射面）+ DECLARED_SURFACE（immunity/registry/declared-surface.mjs 的 L2 声明数据：
//   tables/** 与 registry 的登记，只查登记与符号存在）。
//
// 判据：
//   no-decl      live 有、FACTS 无 → 新数组必须登记（哪怕登记成 local）；
//   no-live      FACTS 有、live 无 → 登记了不存在的符号；
//   no-owner     owner 符号不存在（FACTS 与 DECLARED_SURFACE 都查）；
//   literal-copy 运行期层出现与某非 local fact 值集合相同的字面量数组；
//   why-copies-values  why 里出现 owner 值集合里的值（所有 fact 都查——台账自己的副本也不行）；
//   no-consumer  非 local 的 fact 在运行期层没人 import 其 owner 文件（local 不查：它没有跨文件消费者）。
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { RUNTIME_DIRS } from "../lib/tree.mjs";
import { sanitize } from "../lib/policy-scan.mjs";
import { FACTS } from "../immunity/tables/facts.mjs";
import { DECLARED_SURFACE } from "../immunity/registry/declared-surface.mjs";

function walk(dir, rel, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (["backups", "node_modules", "tests", "immunity"].includes(entry.name) || entry.name.startsWith("tmp")) continue;
      walk(join(dir, entry.name), next, out);
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(next);
  }
}

/** 运行期层文件（相对 plugin 的 posix 路径，已排序）。 */
export function productionFiles(plugin) {
  const rels = [];
  for (const dir of RUNTIME_DIRS) walk(join(plugin, dir), dir, rels);
  for (const entry of readdirSync(plugin, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".mjs") && !entry.name.endsWith(".js")) continue;
    rels.push(entry.name);
  }
  return rels;
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const normalizeRel = (rel) => rel.replace(/\\/g, "/").replace(/^\.\//, "");

function resolveSpec(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  return normalizeRel(join(dirname(fromFile), spec));
}

/** 符号是否存在（const/let/var/function/class/导出）。 */
export function symbolExists(text, symbol) {
  return new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:const|let|var|function|class)\\s+${escapeRe(symbol)}\\b`).test(text);
}

/** 符号是否导出。 */
export function symbolIsExported(text, symbol) {
  return new RegExp(`(?:^|\\n)\\s*export\\s+(?:async\\s+)?(?:const|let|var|function|class)\\s+${escapeRe(symbol)}\\b`).test(text);
}

function skipString(text, index) {
  const quote = text[index];
  for (let at = index + 1; at < text.length; at += 1) {
    if (text[at] === "\\") {
      at += 1;
      continue;
    }
    if (text[at] === quote) return at + 1;
  }
  return text.length;
}

/** 从 openIndex 起找配对括号（字符串跳过）。 */
function matchPair(text, openIndex, open, close) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '"' || ch === "'" || ch === "`") {
      index = skipString(text, index) - 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 数组/集合字面量的元素：全是字符串才返回数组，否则 null。 */
function pureStrings(inner) {
  const values = [];
  let depth = 0;
  for (let at = 0; at < inner.length; at += 1) {
    const ch = inner[at];
    if (ch === '"' || ch === "'" || ch === "`") {
      const stringEnd = skipString(inner, at);
      if (depth !== 0 || ch === "`") return null;
      values.push(inner.slice(at + 1, stringEnd - 1));
      at = stringEnd - 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (depth === 0 && !/[\s,]/.test(ch)) return null;
  }
  return values;
}

/**
 * 运行期层的字符串集合常量：数组（含 Object.freeze）与 new Set([...]) 字面量。
 * 不论导出、不论长度（≥1）；空数组不算值集合。
 * 返回 [{ file, symbol, line, values, isSet, exported }]。
 */
export function stringCollections(plugin, sources = null) {
  const rels = sources === null ? productionFiles(plugin) : sources.map((item) => item.file);
  const read = (rel) => (sources === null ? readFileSync(join(plugin, rel), "utf8") : sources.find((item) => item.file === rel)?.source ?? "");
  const live = [];
  for (const rel of rels) {
    let raw;
    try {
      raw = read(rel);
    } catch {
      continue;
    }
    const text = sanitize(raw, { keepStrings: true, keepRegex: true });
    const pattern = /\b(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(Object\.freeze\(\s*)?(new\s+Set\(\s*)?\[/g;
    for (const match of text.matchAll(pattern)) {
      const isSet = match[4] !== undefined;
      const bracket = match.index + match[0].lastIndexOf("[");
      const end = matchPair(text, bracket, "[", "]");
      if (end < 0) continue;
      const values = pureStrings(text.slice(bracket + 1, end));
      if (values === null || values.length === 0) continue;
      live.push({
        file: rel,
        symbol: match[2],
        line: text.slice(0, match.index).split("\n").length,
        values: [...new Set(values)],
        isSet,
        exported: symbolIsExported(text, match[2]),
      });
    }
  }
  return live;
}

/** owner "<file>::<symbol>" 的信息：{ file, symbol, exists, isJson, valueSet }。 */
function ownerInfo(plugin, owner, sources = null) {
  const [file, symbol] = String(owner ?? "").split("::");
  const empty = { file: file ?? "", symbol: symbol ?? "", exists: false, isJson: false, valueSet: new Set() };
  if (typeof file !== "string" || typeof symbol !== "string" || file === "" || symbol === "") return empty;
  let text = "";
  try {
    text = sources === null
      ? readFileSync(join(plugin, file), "utf8")
      : sources.find((item) => item.file === file)?.source ?? "";
  } catch {
    return empty;
  }
  if (file.endsWith(".json")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ...empty, isJson: true };
    }
    const exists = parsed !== null && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, symbol);
    const valueSet = new Set();
    if (exists && symbol === "sites") {
      const collect = (value) => {
        if (Array.isArray(value)) for (const item of value) collect(item);
        else if (value !== null && typeof value === "object") {
          if (typeof value.file === "string") valueSet.add(value.file);
          for (const item of Object.values(value)) collect(item);
        }
      };
      collect(parsed[symbol]);
    }
    return { file, symbol, exists, isJson: true, valueSet };
  }
  const exists = symbolExists(text, symbol);
  return { file, symbol, exists, isJson: false, valueSet: exists ? valueSetOf(text, symbol) : new Set() };
}

/** owner 的值集合：同名常量的数组/Set 字面量里的字符串。 */
function valueSetOf(text, symbol) {
  const pattern = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+${escapeRe(symbol)}\\s*=\\s*(?:Object\\.freeze\\(\\s*)?(?:new\\s+Set\\(\\s*)?\\[`);
  const match = pattern.exec(text);
  if (match === null) return new Set();
  const bracket = match.index + match[0].lastIndexOf("[");
  const end = matchPair(text, bracket, "[", "]");
  if (end < 0) return new Set();
  return new Set(pureStrings(text.slice(bracket + 1, end)) ?? []);
}

/** 运行期文件里的纯字符串数组（literal-copy 用，≥3 元素）。 */
function stringArrays(text) {
  const arrays = [];
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '"' || ch === "'" || ch === "`") {
      index = skipString(text, index) - 1;
      continue;
    }
    if (ch !== "[") continue;
    const end = matchPair(text, index, "[", "]");
    if (end < 0) continue;
    const values = pureStrings(text.slice(index + 1, end));
    if (values !== null && values.length >= 3) arrays.push({ line: text.slice(0, index).split("\n").length, values });
    index = end;
  }
  return arrays;
}

/** 文本里的相对 import 的 spec 列表。 */
function importSpecsOf(text) {
  const specs = [];
  for (const match of text.matchAll(/\bimport\s+[^;]*?\s+from\s+["']([^"']+)["']/g)) specs.push(match[1]);
  return specs;
}

const sameSet = (a, b) => a.size === b.size && [...a].every((value) => b.has(value));

/** 扫一条 fact → { id, kind, problems, valueSetSize, consumers }。 */
export function scanFact(plugin, fact, sources = null) {
  const info = ownerInfo(plugin, fact.owner, sources);
  const problems = [];
  if (!info.exists) problems.push({ kind: "no-owner", hint: `owner 不存在：${fact.owner}` });

  // why 不许抄值：所有 kind 都查（local 也一样——台账自己的第二份副本也不许有）。
  if (info.exists && info.valueSet.size > 0 && typeof fact.why === "string") {
    const copied = [...info.valueSet].find((value) => value !== "" && fact.why.includes(value));
    if (copied !== undefined) problems.push({ kind: "why-copies-values", hint: `${fact.id}: why 抄了 owner 的值 ${JSON.stringify(copied)}` });
  }

  const rels = sources === null ? productionFiles(plugin) : sources.map((item) => item.file);
  const read = (rel) => (sources === null ? readFileSync(join(plugin, rel), "utf8") : sources.find((item) => item.file === rel)?.source ?? "");
  const isLocal = fact.kind === "local";

  // literal-copy：只查非 local（local 没有跨文件消费者）。
  if (!isLocal && info.exists && info.valueSet.size >= 3) {
    for (const rel of rels) {
      if (rel === info.file) continue;
      let raw;
      try {
        raw = read(rel);
      } catch {
        continue;
      }
      const text = sanitize(raw, { keepStrings: true, keepRegex: true });
      for (const array of stringArrays(text)) {
        const got = new Set(array.values);
        if (!sameSet(got, info.valueSet)) continue;
        problems.push({ kind: "literal-copy", hint: `${rel}:${array.line} 抄了 ${fact.id} 的值集合（${[...got].join(",")}）`, file: rel, line: array.line });
      }
    }
  }

  // no-consumer：只查非 local 的代码 fact（JSON 声明表不做 import 判定）。
  let consumers = [];
  if (!isLocal && info.exists && !info.isJson) {
    for (const rel of rels) {
      if (rel === info.file) continue;
      let raw;
      try {
        raw = read(rel);
      } catch {
        continue;
      }
      const text = sanitize(raw, { keepStrings: true, keepRegex: true });
      if (importSpecsOf(text).some((spec) => resolveSpec(rel, spec) === info.file)) consumers.push(rel);
    }
    consumers = [...new Set(consumers)].sort();
    if (consumers.length === 0) problems.push({ kind: "no-consumer", hint: `运行期层没有任何文件 import ${info.file}（owner 所在文件）` });
  }

  return { id: fact.id, kind: fact.kind, problems, valueSetSize: info.valueSet.size, consumers };
}

/**
 * 扫全账：FACTS（双射面）+ DECLARED_SURFACE（声明面）。
 * 返回 { facts, live, noDecl, noLive, declared, liveCount, localCount }。
 */
export function scanFacts({ plugin, sources = null } = {}) {
  const facts = FACTS.map((fact) => scanFact(plugin, fact, sources));
  const live = stringCollections(plugin, sources);
  const liveOwners = new Set(live.map((item) => `${item.file}::${item.symbol}`));
  const declaredOwners = new Set(FACTS.map((fact) => fact.owner));
  const noDecl = live
    .filter((item) => !declaredOwners.has(`${item.file}::${item.symbol}`))
    .map((item) => ({ owner: `${item.file}::${item.symbol}`, line: item.line, values: item.values }));
  const noLive = FACTS.filter((fact) => !liveOwners.has(fact.owner)).map((fact) => ({ id: fact.id, owner: fact.owner }));
  const declared = DECLARED_SURFACE.map((entry) => {
    const info = ownerInfo(plugin, entry.owner, sources);
    return { id: entry.id, owner: entry.owner, problems: info.exists ? [] : [{ kind: "no-owner", hint: `声明表 owner 不存在：${entry.owner}` }] };
  });
  const localCount = facts.filter((fact) => fact.kind === "local").length;
  return { facts, live, noDecl, noLive, declared, liveCount: live.length, localCount };
}

/** 打印前 n 条问题（no-decl / no-live 在前，然后各 fact 的 problems）。 */
export function summarizeProblems(ledger, n = 10) {
  const lines = [];
  for (const item of ledger.noDecl) lines.push(`no-decl —— ${item.owner}（${item.values.slice(0, 5).join(",")}…）`);
  for (const item of ledger.noLive) lines.push(`no-live —— ${item.id}（${item.owner}）`);
  for (const entry of ledger.declared ?? []) for (const problem of entry.problems) lines.push(`${entry.id}: ${problem.kind} —— ${problem.hint}`);
  for (const result of ledger.facts) {
    for (const problem of result.problems) {
      if (problem.kind === "no-consumer") continue; // 零消费由豁免规则单管，不混进打印
      lines.push(`${result.id}: ${problem.kind} —— ${problem.hint}`);
      if (lines.length >= n) return lines.slice(0, n);
    }
  }
  return lines.slice(0, n);
}
