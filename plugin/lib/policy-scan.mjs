// 网络导入检测：只看 import 语句的模块名，不看文件里出现的字符串——
// 否则"检测器自己的模块清单"也会被自己判成违规（本轮实测踩到）。
// 2026-12-02：把「剥注释」换成词法化 sanitize——整条扫一遍：注释变空格、换行保留；
// 除 from / import / ( 之后的字符串外一律空白化（长度不变）。这样两头的病一起治：
//   模板字符串里的 import 文本、`opt:// note; import …` 不再误报；
//   多行静态 import（最常见 ESM 排版）不再漏检。
// 2026-12-10（P6）：网络模块名单只在本文件用，删导出（0 生产消费者）。
const NET_MODULES = ["node:http", "node:https", "node:http2", "node:net", "node:tls", "node:dns", "undici"];

/**
 * 去注释 + 空白化非模块说明的字符串；返回可直接跑 IMPORT_RE 的代码。
 * 保留字符串 = 它可能是模块说明（前面是 from / import / (）；其余字符串不可能是 import 语句。
 *
 * 2026-12-02（G-1）：词法状态补上**正则字面量**。原先只认引号，`/["']/` 里的引号会开启字符串态、
 * 跨行吞掉后文真实 import——而这是 node:* 唯一的一道墙。现在状态是闭合集合：
 *   普通 / 行注释 / 块注释 / 字符串 / 模板 / 正则。
 * 判不出「这个 / 是除号还是正则开头」时偏向按正则处理：漏报比误报坏。
 */
const KEYWORDS_BEFORE_REGEX = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "case", "do", "else", "yield", "await", "throw",
]);

/** 上一个有效 token 是否允许紧跟一个正则字面量（而不是除号）。 */
function regexAllowedAfter(prev) {
  if (prev === undefined) return true;
  if (prev.kind === "word") return KEYWORDS_BEFORE_REGEX.has(prev.text);
  if (prev.kind === "number") return false;
  if (prev.kind === "string" || prev.kind === "regex" || prev.kind === "template") return false;
  if (prev.text === ")" || prev.text === "]" || prev.text === "}") return false; // 保守：当除号
  return true;
}

export function sanitize(source, { keepStrings = false, keepRegex = false } = {}) {
  const text = String(source ?? "");
  let out = "";
  let i = 0;
  let prev;
  let prevPrev;

  const blankOut = (from, to) => {
    for (let k = from; k < to; k += 1) out += text[k] === "\n" ? "\n" : " ";
  };
  const advance = (token) => {
    prevPrev = prev;
    prev = token;
  };

  while (i < text.length) {
    const ch = text[i];
    // 行注释
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      blankOut(i, stop);
      i = stop;
      continue;
    }
    // 块注释
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blankOut(i, stop);
      i = stop;
      continue;
    }
    // 字符串 / 模板
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === ch) break;
        if (ch !== "`" && text[j] === "\n") break; // 未闭合的普通字符串到行尾为止
        j += 1;
      }
      const stop = Math.min(j + 1, text.length);
      const lit = text.slice(i, stop);
      // 模块说明的三种形态：from "x"、import "x"、import("x")。
      const afterFromOrImport = prev !== undefined && prev.kind === "word" && (prev.text === "from" || prev.text === "import");
      const afterImportParen = prev !== undefined && prev.text === "(" && prevPrev !== undefined && prevPrev.kind === "word" && prevPrev.text === "import";
      // keepStrings（2026-12-04）：switch-check 要读 `process.env["X"]` 的字符串；注释仍由上面的分支剥掉。
      if (afterFromOrImport || afterImportParen || keepStrings) out += lit;
      else out += `${ch}${" ".repeat(Math.max(0, lit.length - 2))}${ch}`;
      advance({ kind: ch === "`" ? "template" : "string", text: "" });
      i = stop;
      continue;
    }
    // 正则字面量（歧义时偏向这里）
    if (ch === "/" && regexAllowedAfter(prev)) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length) {
        const c = text[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "\n") break; // 未闭合：到行尾为止，别吞掉后文
        if (inClass) {
          if (c === "]") inClass = false;
          j += 1;
          continue;
        }
        if (c === "[") {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "/") break;
        j += 1;
      }
      const stop = Math.min(j + 1, text.length);
      // 2026-12-05（M532 发现）：keepRegex 给「只剥注释」的静态检查用——正则字面量里的符号
      // 是判据的一部分（`.replace(/\\/g` 这类），blankOut 会把它们连判定逻辑一起抹掉。
      if (keepRegex) out += text.slice(i, stop);
      else blankOut(i, stop);
      advance({ kind: "regex", text: "" });
      i = stop;
      continue;
    }
    // 标识符 / 关键字
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < text.length && /[\w$]/.test(text[j])) j += 1;
      const word = text.slice(i, j);
      out += word;
      advance({ kind: "word", text: word });
      i = j;
      continue;
    }
    // 数字
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9a-fA-FxX._]/.test(text[j])) j += 1;
      out += text.slice(i, j);
      advance({ kind: "number", text: "" });
      i = j;
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    advance({ kind: "punct", text: ch });
    i += 1;
  }
  return out;
}

// 多行允许：import 子句里只有标识符/大括号/逗号/星号/空白，不会跨语句吃进别的代码。
// D-2（2026-12-05）：动态 import 允许模板字面量（import(`node:http`)）——第三支原来只认引号。
const IMPORT_RE =
  /(?:^|;)\s*(?:import|export)\b[\w\s*{},$]*?\bfrom\s*["']([^"']+)["']|(?:^|;)\s*import\s*["']([^"']+)["']|\bimport\s*\(\s*["'`]([^"'`]+)["'`]/gm;

/** files: [{ rel, src }] → 形如 "lib/a.mjs → node:http" 的清单。 */
export function findNetImports(files) {
  const offenders = [];
  for (const { rel, src } of files) {
    const code = sanitize(src);
    for (const hit of code.matchAll(IMPORT_RE)) {
      const mod = hit[1] ?? hit[2] ?? hit[3];
      if (NET_MODULES.includes(mod)) offenders.push(`${rel} → ${mod}`);
    }
  }
  return offenders;
}

/** 血管只收 ctx：返回 wire 文件里不合法的 import（指向 organs/ 或 index）。 */
export function badWireImports(specs) {
  return specs.filter((s) => /(^|\/)organs\//.test(s) || /(^|\/)index(\.js)?$/.test(s));
}

/** 取源码里的 import 模块名（sanitize 后 from / import 后面的字符串仍在）。 */
function importSpecsOf(source) {
  const specs = [];
  for (const hit of sanitize(String(source ?? "")).matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s+["']([^"']+)["']/g)) {
    specs.push(hit[1] ?? hit[2]);
  }
  return specs;
}

/** tools/ 不得 import 聚合入口 index.js（index→tools 注册与 tools→index 取流程会成环）。entries: [{ rel, src }]。 */
export function badIndexImports(entries) {
  const badImports = (Array.isArray(entries) ? entries : []).flatMap(({ rel, src }) =>
    importSpecsOf(src)
      .filter((spec) => /(^|\/|\\)index(\.js)?$/.test(spec))
      .map((spec) => `${rel}: ${spec}`),
  );
  return badImports;
}

/** 头注释「依赖：」行：只认「目标 的 名字/名字」这一段；散文、node:* 与层目录名不判。 */
export function headerDependencyClaims(source) {
  const match = String(source).match(/^\/\/ 依赖：(.+)$/m);
  if (match === null) return [];
  const claims = [];
  for (const segment of match[1].replace(/。$/, "").split("、")) {
    const parsed = segment.trim().match(/^(\S+) 的 (.+)$/);
    if (parsed === null) continue;
    const names = parsed[2]
      .split("/")
      .map((item) => item.trim())
      .filter((item) => /^[A-Za-z_$][\w$]*$/.test(item));
    if (names.length > 0) claims.push({ target: parsed[1], names });
  }
  return claims;
}

/** 导入白名单：只允许 node: 内置与相对路径；裸包名一律拒绝。 */
export function isAllowedImport(spec) {
  return spec.startsWith("node:") || spec.startsWith(".");
}

const ATOMIC_IMPORT_RE = /from\s+["'][^"']*\/atomic\.mjs["']/;

/** 拿到原子写原语、却不在白名单里的文件。entries: [{ rel, src }]。 */
export function checkAtomicWriters(entries, whitelist) {
  const allowed = whitelist instanceof Set ? whitelist : new Set(whitelist);
  return entries
    // 2026-12-04：在 sanitize 后的代码上判（它剥注释、保留 from 后的字符串）——
    // 旧实现匹配原文，注释里写一句 `from "./atomic.mjs"` 就把文件判成写者。
    .filter(({ src }) => ATOMIC_IMPORT_RE.test(sanitize(String(src))))
    .map(({ rel }) => rel)
    .filter((rel) => !allowed.has(rel));
}

// 工具层字段闸（2026-12-10 / EN-5、EN-7、EN-8）：长度上限与控制字符只许由 lib/limits.mjs +
// lib/field-rules.mjs 的能力函数判。工具自己抄一份 → 改一处漂一处；这里把它变成会红的断言。
// 判据是「直接拿字面量/常量卡 length」与「直接写控制字符范围」；`.length > 0` 只判非空，不算域。
const NAKED_LENGTH_RE = /\.length\s*(?:>=?|<=?)\s*(?:[2-9]\d*|[A-Z][A-Z0-9_]*)/;
const NAKED_CONTROL_RE = /\\u00(?:0[0-9a-f]|1[0-9a-f]|7f)/i;

/** entries: [{ rel, src }] → tools/ 下自己写字段闸的位置。 */
export function nakedFieldChecks(entries) {
  const hits = [];
  for (const { rel, src } of entries) {
    if (!rel.startsWith("tools/")) continue;
    const code = sanitize(String(src), { keepStrings: true, keepRegex: true });
    code.split("\n").forEach((line, index) => {
      if (NAKED_LENGTH_RE.test(line)) hits.push(`${rel}:${index + 1} 长度上限`);
      if (NAKED_CONTROL_RE.test(line)) hits.push(`${rel}:${index + 1} 控制字符`);
    });
  }
  return hits;
}
