// 调用表 L1+L2（只读扫描器，2026-12-12；static-guards 接线：冒烟 + 孤儿导入守卫）。
//
// L1：解析运行期层的 ESM `import` —— 默认导入、命名导入、`X as Y`、`import * as ns`、副效应导入。
//     得到每个导入方文件的导入边与「导入的本地名」。
// L2：对每个本地名在导入方文件里找使用点：`local(` = call，`local.` = member，其余 = passed。
//     注释与字符串不算（模板字面量里的 `${...}` 是代码，单独抽出参与扫描）。
//
// 纯函数：scanCalls({ files }) → { imports, callSites, orphans, unresolved, stats }；不读盘、不 import 引擎。
//   files: [{ file, source }]
//   imports    每条 { importer, source, symbols: [{ imported, local }], line }
//   callSites  每条 { importer, source, imported, local, kind: "call"|"member"|"passed", line }
//   orphans    导入了但零使用 { importer, source, imported, local, line }
//   unresolved 裸调用名无法归因到 import / 本文件定义 / 已知全局 { file, name, line }
//   stats      裸调用归因计数（bareCalls / imported / globals / local / unresolved）
import { sanitize } from "../lib/policy-scan.mjs";

// 裸调用里这些词不是「函数名」：关键字/语句头/声明位。
const CALL_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "typeof", "void", "delete", "new", "await",
  "yield", "function", "class", "import", "export", "super", "else", "do", "try", "finally",
  "throw", "case", "with", "in", "of", "instanceof", "let", "const", "var", "async", "static",
  "get", "set",
]);

// 已知全局可调用名（宿主/JS 内建）：不计入 unresolved。
const GLOBAL_CALLS = new Set([
  "JSON", "Number", "String", "Boolean", "Math", "Object", "Array", "Promise", "Set", "Map",
  "WeakMap", "WeakSet", "Error", "TypeError", "RangeError", "SyntaxError", "Date", "RegExp",
  "Symbol", "BigInt", "console", "process", "isNaN", "isFinite", "parseInt", "parseFloat",
  "encodeURI", "encodeURIComponent", "decodeURI", "decodeURIComponent", "setTimeout",
  "setInterval", "clearTimeout", "clearInterval", "queueMicrotask", "structuredClone", "require",
  "eval", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "Buffer", "Intl", "Reflect",
  "Proxy", "AbortController", "fetch", "crypto",
]);

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lineOf = (code, index) => code.slice(0, index).split("\n").length;

/** 解析 import 子句（默认 / 命名 / 别名 / 命名空间）。 */
function parseClause(clause) {
  const symbols = [];
  const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
  if (ns !== null) symbols.push({ imported: "*", local: ns[1] });
  const braces = /\{([\s\S]*?)\}/.exec(clause);
  if (braces !== null) {
    for (const part of braces[1].split(",")) {
      const entry = part.trim();
      if (entry === "") continue;
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(entry);
      if (asMatch !== null) symbols.push({ imported: asMatch[1], local: asMatch[2] });
      else if (/^[A-Za-z_$][\w$]*$/.test(entry)) symbols.push({ imported: entry, local: entry });
    }
  }
  const hasDefault = ns === null ? /^\s*[A-Za-z_$][\w$]*\s*(?:,|$)/.test(clause) : /^\s*[A-Za-z_$][\w$]*\s*,/.test(clause);
  if (hasDefault) {
    const name = /^\s*([A-Za-z_$][\w$]*)/.exec(clause);
    if (name !== null) symbols.push({ imported: "default", local: name[1] });
  }
  return symbols;
}

/** 解析一个文件里的全部 import；返回导入边与「整条 import 语句」在源码中的区间（供掩码）。 */
export function parseImports(code) {
  const imports = [];
  const spans = [];
  const importRe = /\bimport\b/g;
  let match;
  while ((match = importRe.exec(code)) !== null) {
    const at = match.index;
    if (spans.some(([start, end]) => at >= start && at < end)) continue;
    let cursor = at + "import".length;
    while (cursor < code.length && /[ \t\r\n]/.test(code[cursor])) cursor += 1;
    if (code[cursor] === "(") continue; // 动态 import(...)：不是 ESM 静态边
    let source;
    let end;
    let symbols = [];
    if (code[cursor] === '"' || code[cursor] === "'") {
      const close = code.indexOf(code[cursor], cursor + 1);
      if (close < 0) continue;
      source = code.slice(cursor + 1, close);
      end = close + 1;
    } else {
      const fromMatch = /\bfrom\s*(["'])([^"']*)\1/g;
      fromMatch.lastIndex = cursor;
      const fm = fromMatch.exec(code);
      if (fm === null) continue;
      const clause = code.slice(cursor, fm.index);
      if (clause.includes(";")) continue;
      symbols = parseClause(clause);
      source = fm[2];
      end = fm.index + fm[0].length;
    }
    imports.push({ source, symbols, line: lineOf(code, at) });
    spans.push([at, end]);
  }
  return { imports, spans };
}

/** 把区间内非换行字符替换成空格，保持行号可对齐。 */
function maskSpans(code, spans) {
  const chars = [...code];
  for (const [start, end] of spans) {
    for (let index = start; index < end && index < chars.length; index += 1) {
      if (chars[index] !== "\n") chars[index] = " ";
    }
  }
  return chars.join("");
}

/** 模板字面量里的 `${...}` 是代码：沙箱剥字符串会把它一起抹掉，这里补回来。 */
function templateExpressions(raw) {
  const kept = sanitize(String(raw ?? ""), { keepStrings: true, keepRegex: true });
  const parts = [];
  for (const match of kept.matchAll(/\$\{([\s\S]*?)\}/g)) parts.push(match[1]);
  return parts.join("\n");
}

/** 找 local 名在代码里的使用点（不含 import 语句本身、注释、字符串）。 */
function findUses(code, local) {
  const sites = [];
  const re = new RegExp(`(?<![\\w$])${escapeRe(local)}\\b`, "g");
  let match;
  while ((match = re.exec(code)) !== null) {
    // 排除「别人的成员」`x.local` / `x?.local`；但展开语法 `...local` 是使用点。
    const beforeChar = code[match.index - 1] ?? "";
    if (beforeChar === "." && code[match.index - 2] !== ".") continue;
    const after = match.index + local.length;
    let cursor = after;
    while (cursor < code.length && /[ \t]/.test(code[cursor])) cursor += 1;
    // 对象字面量的键（`{ local: ...`）不是使用点。
    const beforeIndex = code.slice(0, match.index).search(/\S\s*$/);
    const beforeSymbol = beforeIndex < 0 ? "" : code[beforeIndex];
    if (code[cursor] === ":" && (beforeSymbol === "{" || beforeSymbol === ",")) continue;
    if (code.startsWith("=>", cursor)) continue; // 参数声明
    let kind = "passed";
    if (code[cursor] === "(") kind = "call";
    else if (code[cursor] === ".") kind = "member";
    else if (code[cursor] === "?" && code[cursor + 1] === ".") kind = "member";
    sites.push({ kind, line: lineOf(code, match.index) });
  }
  return sites;
}

/** 本文件内声明过的名字（函数/类/const/let/var/解构/参数/箭头/赋值目标）——用于把裸调用归因为本地定义。 */
function localDefinitions(code) {
  const names = new Set();
  for (const m of code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\b(?:const|let|var)\s*[\[{]([^\]}]*)[\]}]/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().replace(/^\.\.\./, "").split(":")[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  for (const m of code.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) {
    for (const part of m[1].split(",")) {
      const head = part.trim().replace(/^\.\.\./, "").split("=")[0].trim();
      for (const id of head.matchAll(/[A-Za-z_$][\w$]*/g)) names.add(id[0]);
    }
  }
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*=>/g)) names.add(m[1]);
  // 参数/局部变量的默认值（`{ now = () => ... }`）与普通赋值目标：它们算本地名字，不是陌生全局。
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?!=)/g)) names.add(m[1]);
  return names;
}

/** 方法定义（`foo(a) {`）不是调用：对齐右括号后下一个非空字符是 `{`。 */
function isMethodDefinition(code, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < code.length; index += 1) {
    if (code[index] === "(") depth += 1;
    else if (code[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        let cursor = index + 1;
        while (cursor < code.length && /\s/.test(code[cursor])) cursor += 1;
        return code[cursor] === "{";
      }
    }
  }
  return false;
}

export function scanCalls({ files }) {
  const imports = [];
  const callSites = [];
  const orphans = [];
  const unresolved = [];
  const stats = { bareCalls: 0, imported: 0, globals: 0, local: 0, unresolved: 0 };

  for (const { file, source } of files) {
    const raw = String(source ?? "");
    const code = sanitize(raw);
    const { imports: fileImports, spans } = parseImports(code);
    const withoutImports = maskSpans(code, spans);
    const withTemplates = `${withoutImports}\n${templateExpressions(raw)}`;
    const usedLocals = new Set();

    for (const entry of fileImports) {
      imports.push({ importer: file, source: entry.source, symbols: entry.symbols, line: entry.line });
      for (const symbol of entry.symbols) {
        usedLocals.add(symbol.local);
        const sites = findUses(withTemplates, symbol.local);
        if (sites.length === 0) {
          orphans.push({
            importer: file,
            source: entry.source,
            imported: symbol.imported,
            local: symbol.local,
            line: entry.line,
          });
          continue;
        }
        for (const site of sites) {
          callSites.push({
            importer: file,
            source: entry.source,
            imported: symbol.imported,
            local: symbol.local,
            kind: site.kind,
            line: site.line,
          });
        }
      }
    }

    // unresolved：裸调用名既不是 import 进来的、也不是本文件定义的、也不是已知全局。
    const defined = localDefinitions(withTemplates);
    const callRe = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g;
    let match;
    while ((match = callRe.exec(withTemplates)) !== null) {
      const name = match[1];
      if (CALL_KEYWORDS.has(name)) continue;
      const before = withTemplates.slice(0, match.index).match(/([A-Za-z_$][\w$]*)\s*$/);
      if (before !== null && (before[1] === "function" || before[1] === "new" || before[1] === "class")) continue;
      if (isMethodDefinition(withTemplates, match.index + match[0].length - 1)) continue;
      stats.bareCalls += 1;
      if (usedLocals.has(name)) {
        stats.imported += 1;
        continue;
      }
      if (GLOBAL_CALLS.has(name)) {
        stats.globals += 1;
        continue;
      }
      if (defined.has(name)) {
        stats.local += 1;
        continue;
      }
      stats.unresolved += 1;
      unresolved.push({ file, name, line: lineOf(withTemplates, match.index) });
    }
  }

  return { imports, callSites, orphans, unresolved, stats };
}
