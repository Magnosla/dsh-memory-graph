// pwsh/ps 守卫：命令位置判据 + 删除确认的三种减速形态。
//
// 2026-12-09（批「守卫必须让正确路径更便宜」）：
//   - 只拦**命令位置**的嵌套 shell（语句首词，或 ; / 换行 / | / & 之后的首词）。
//     参数里出现 pwsh（`Get-Process pwsh`、`Get-Content .\lib\pwsh-guard.mjs`）放行。
//   - 删除确认只对三种形态：① -Recurse/-Force（含 -r/-f/-rf）；② 目标含通配符或 $ 变量；
//     ③ 目标是工作目录外的绝对路径（`~` 开头的目标同此：shell 会把它展开到用户主目录）。
//     单文件相对路径删除不拦。
//   - eval 规则退役：旧环境（PS5.1 argv 重拼）已不存在，继续全局拦的收益不足。
//
// 已知盲区（不拦及理由）：生僻实现不在用户实际写法范围内，识别它们要付额外的解析成本，
// 收益不足——例如 [IO.File]::Delete(...)、robocopy /MIR、Start-Process pwsh ...。
// 变量拼出来的目标同样不可见；这里只做「常见写法减速带」，不是安全边界。
//
// 注意：MUTATION_VERBS 是已知动词的提示表（收在本文件内部，只经 isMutationVerb 判断），不完备；它不是安全边界。
import { isAbsolute } from "node:path";
import { isUnder } from "./guard-path.mjs";
import { sessionIdOf } from "./host-text.mjs";
import { isShellCall, shellCommandOf } from "./shell-tools.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { resolveWorkdir } from "./shell-workdir.mjs";
import { commandWords, rawWorkdirOf, resolvedDirOf, ticketDirOf } from "./ticket-dir.mjs";

// 已知删除/移动动词的减速带，不完备：只给常见写法减速，漏掉生僻实现是可以接受的。
const MUTATION_VERBS = new Set([
  "remove-item", "move-item", "rm", "ri", "rd", "rmdir", "del", "erase", "mi", "move", "mv", "ren", "rename",
]);

// 命令位置的 shell 程序词（闭合集）。
const SHELL_PROGRAMS = new Set([
  "powershell", "powershell.exe", "pwsh", "pwsh.exe", "cmd", "cmd.exe",
]);

// -EncodedCommand 的合法缩写前缀：-e/-ec/-en/-enc/… 直到全名。
const ENCODED_NAME = "encodedcommand";
const RECURSIVE_FLAGS = new Set(["-recurse", "-r", "-rf"]);
const FORCE_FLAGS = new Set(["-force", "-f", "-rf"]);
const WILDCARD_RE = /[*?\[\]]/;

const ENCODED_HINT =
  "不要在命令位置再启动 shell（-EncodedCommand / -enc 的载荷不可见）：直接把命令写成 cmdlet。";
const NESTED_SHELL_HINT =
  "命令位置不要再启动 powershell/pwsh/cmd（含 .exe）：嵌套 shell 让载荷不可见。直接把命令写成 cmdlet。";

/** 从 `open`（指向 `(`）找配对的 `)`；跳过引号内文本与反引号转义。没闭合返回 -1。 */
function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "`") {
      i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] === "`") {
          i += 2;
          continue;
        }
        if (text[i] === '"') break;
        i += 1;
      }
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * GW-N1（2026-12-12）：从 `open`（指向 `{`）找配对的 `}`——块边界用，比 matchParen 多两条
 * 「看不见的括号」：here-string 正文（`@{ x = @' … } … '@ }`）与 `#` 行注释
 * （`{ # } … }` 里注释的 `}` 不是块尾）。注释判据与 lex 的注释分支同一口径。
 * 没闭合返回 -1。
 */
function matchBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "`") {
      i += 1;
      continue;
    }
    const hs = hereStringStart(text, i);
    if (hs !== null) {
      const end = hereStringEnd(text, hs.bodyStart, hs.quote);
      if (end !== null) {
        i = end.end - 1;
        continue;
      }
    }
    // 2026-12-12 补：`#` 到行尾是注释，注释里的 `}` 不是块尾（跳过整行；行尾没有换行=没闭合）。
    if (ch === "#" && (i === 0 || /[\s;|&(){}]/.test(text[i - 1]))) {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < text.length) {
        if (text[i] === "`") {
          i += 2;
          continue;
        }
        if (text[i] === '"') break;
        i += 1;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** here-string 起始：`@'` / `@"` 后跟（可含空白与 CR 的）换行。不是返回 null。 */
function hereStringStart(text, i) {
  if (text[i] !== "@") return null;
  const quote = text[i + 1];
  if (quote !== "'" && quote !== '"') return null;
  let j = i + 2;
  while (j < text.length && (text[j] === " " || text[j] === "\t" || text[j] === "\r")) j += 1;
  if (text[j] !== "\n") return null;
  return { quote, bodyStart: j + 1 };
}

/** here-string 结束：行首（允许前导空白）出现 `'@` / `"@`。没闭合返回 null。 */
function hereStringEnd(text, from, quote) {
  let i = from;
  while (i <= text.length) {
    let j = i;
    while (j < text.length && (text[j] === " " || text[j] === "\t")) j += 1;
    if (text[j] === quote && text[j + 1] === "@") return { before: i, end: j + 2 };
    const nl = text.indexOf("\n", i);
    if (nl < 0) return null;
    i = nl + 1;
  }
  return null;
}

/**
 * 双引号 here-string 正文里会被 PowerShell 执行的 `$()` 段。
 * 只抽 `$()`（普通正文不当作命令）；`@'` 正文不调用本函数。
 */
function hereStringSubexpressions(body) {
  const out = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "`") {
      i += 1;
      continue;
    }
    if (body[i] === "$" && body[i + 1] === "(") {
      const end = matchParen(body, i + 1);
      if (end > 0) {
        for (const inner of lex(body.slice(i + 2, end)).statements) out.push(inner);
        i = end;
      }
    }
  }
  return out;
}

/**
 * 一次扫描：返回 `{ statements, text }`。
 * - 引号内不切语句；`$()` 展开成独立语句（PowerShell 会执行它）；
 * - `#` 在命令位置起到行尾是注释，不执行、也不算进语句；
 * - 单引号 here-string（`@'`）正文不透明；双引号 here-string（`@"`）正文里的 `$()`
 *   会执行，按双引号规则展开，普通正文仍不可见；
 * - `;`、换行、`|`、`&` 都切语句，因此每条语句的首词就是命令位置；
 * - `{ … }` 脚本块递归展开（`${var}` 除外），块内命令位置同样可见（GW-N1，2026-12-12）。
 */
export function lex(command) {
  const text = String(command);
  const statements = [];
  let current = "";
  let quote = "";
  const flush = () => {
    statements.push(current);
    current = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "") {
      const hs = hereStringStart(text, i);
      if (hs !== null) {
        const end = hereStringEnd(text, hs.bodyStart, hs.quote);
        if (end !== null) {
          if (hs.quote === '"') {
            // 可展开 here-string：只把正文里的 $() 段并入 statements；普通文本不可见。
            for (const inner of hereStringSubexpressions(text.slice(hs.bodyStart, end.before))) {
              statements.push(inner);
            }
          }
          // GW-3（2026-12-10）：结束对象是 {before,end}——bodyStart 在起点对象 hs 上。
          // 拿错对象 = slice 到末尾，后文被内联进同一条语句，无害命令会多一次确认。
          current += text.slice(i, hs.bodyStart);
          current += hs.quote + hs.quote;
          current += hs.quote + "@";
          i = end.end - 1;
          continue;
        }
      }
      if (ch === "`") {
        current += ch;
        if (i + 1 < text.length) {
          current += text[i + 1];
          i += 1;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "#" && (i === 0 || /[\s;|&(){}]/.test(text[i - 1]))) {
        const nl = text.indexOf("\n", i);
        flush();
        if (nl < 0) break;
        i = nl;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        const end = matchParen(text, i + 1);
        if (end > 0) {
          flush();
          for (const inner of lex(text.slice(i + 2, end)).statements) statements.push(inner);
          i = end;
          continue;
        }
      }
      // GW-N1（2026-12-12）：脚本块 `{ … }` 里的命令位置也要可见。`%{ … }`、`& { … }`、
      // `if (…) { … }`、`$x = { … }` 之前整块只算一条首词为 `%{`/`{` 的语句，删除动词被
      // 埋在参数位、守卫零提示放行。这里找配对 `}`、递归 lex 块体、把块内语句并入；
      // `${var}` 是变量语法（前一个字符是 `$`），不当块。判定口径不变：块内语句仍只看首词。
      // 块后紧接的 `|` / `;` / 换行照旧切句（`i` 停在 `}` 上，分隔符下一轮正常处理）。
      if (ch === "{" && text[i - 1] !== "$") {
        const close = matchBrace(text, i);
        if (close > i) {
          flush();
          for (const inner of lex(text.slice(i + 1, close)).statements) statements.push(inner);
          i = close;
          continue;
        }
      }
      if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
        flush();
        continue;
      }
      current += ch;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") {
        if (text[i + 1] === "'") {
          current += text[i + 1];
          i += 1;
          continue;
        }
        quote = "";
      }
      continue;
    }
    // quote === '"'
    if (ch === "`") {
      current += ch;
      if (i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const end = matchParen(text, i + 1);
      if (end > 0) {
        flush();
        for (const inner of lex(text.slice(i + 2, end)).statements) statements.push(inner);
        current = '"';
        i = end;
        continue;
      }
    }
    current += ch;
    if (ch === '"') quote = "";
  }
  flush();
  const kept = statements.map((s) => s.trim()).filter((s) => s !== "");
  return { statements: kept, text: kept.join(" ; ") };
}

/** 一个命令词归一成「可比较的名字」：剥反引号与词中所有引号、去前导操作符、按 [\\/] 折末段。 */
function verbOf(word) {
  let name = word.replace(/`/g, "");
  // 词中引号 PS7 接受（`Rem"ove-Item`）：折末段前先全部剥掉，再做整词比较。
  name = name.replace(/['"]/g, "");
  name = name.replace(/^[({\[%&,]+/, "");
  name = name.split(/[\\/]/).pop() ?? name;
  return name.toLowerCase();
}

/**
 * 命令词是否是已知的删除/移动动词（折末段、剥引号后整词比较，即 verbOf 的同一口径）。
 * 这是 MUTATION_VERBS 的唯一读口；表本身留在文件内部，调用方不该另拼一份判据。
 */
export function isMutationVerb(word) {
  return MUTATION_VERBS.has(verbOf(word));
}

/** 路径 token 清理：去包裹的括号/引号、去尾随操作符。只做文本清理，不解析。 */
function cleanToken(word) {
  let text = String(word ?? "").trim();
  text = text.replace(/^[({\[%&,]+/, "").replace(/[)\]}.,;]+$/, "");
  const quote = text[0];
  if ((quote === "'" || quote === '"') && text.endsWith(quote)) {
    text = text.slice(1, -1);
    if (quote === "'") text = text.replace(/''/g, "'");
  }
  return text;
}

/** 一个命令词是否是 -EncodedCommand 的缩写前缀（大小写不敏感）。 */
function isEncodedFlag(word) {
  const text = String(word ?? "").toLowerCase();
  if (!text.startsWith("-")) return false;
  const body = text.slice(1).split(/[=:]/, 1)[0];
  return body.length > 0 && ENCODED_NAME.startsWith(body);
}

function flagName(word) {
  return verbOf(word).split(/[=:]/, 1)[0];
}

function isShellProgram(word) {
  return SHELL_PROGRAMS.has(verbOf(word));
}

/** 能可靠用于路径展示的目录：只认绝对路径（解析结果或原始 workdir）。 */
function effectiveDirOf(execution, resolveDir) {
  const resolved = resolvedDirOf(execution, resolveDir);
  if (isAbsolute(resolved)) return resolved;
  const raw = rawWorkdirOf(execution);
  return isAbsolute(raw) ? raw : "";
}

/**
 * 一条语句的删除形态。返回 null = 不是删除语句/是 dry-run；否则带 flags 与目标 token。
 * 只认命令位置（语句首词）的动词；参数里的同名 token 不算。
 */
function deletionShape(statement) {
  const words = commandWords(statement);
  if (words.length === 0) return null;
  if (!isMutationVerb(words[0])) return null;
  const rest = words.slice(1);
  const flags = rest.map((word) => flagName(cleanToken(word)));
  // 只认语句末尾的 -WhatIf（-WhatIf:$false 是显式关闭，不是 dry run）。
  const lastWord = cleanToken(rest[rest.length - 1] ?? "");
  const dry = /^-whatif$/i.test(lastWord);
  if (dry) return null;
  const recursive = flags.some((flag) => RECURSIVE_FLAGS.has(flag));
  const force = flags.some((flag) => FORCE_FLAGS.has(flag));
  const whatIf = flags.some((flag) => flag === "-whatif");
  const targets = rest
    .filter((word) => !String(word).startsWith("-"))
    .map(cleanToken)
    .filter((target) => target !== "");
  const wildcard = targets.some((target) => WILDCARD_RE.test(target) || target.includes("$"));
  return { recursive, force, whatIf, targets, wildcard };
}

/**
 * 删除确认的三种形态；outside 依赖目录，目录为空时不猜。
 * `~` / `~/…` / `~\…` 由 shell 展开到用户主目录（PowerShell 的 `~` 记法），永远不在工作目录里：
 * 它既不是相对路径、也不是 isAbsolute 认得的绝对路径，按「工作目录外」处理，不展开、不解析。
 */
function deletionProblems(statements, dir) {
  const out = [];
  for (const statement of statements) {
    const shape = deletionShape(statement);
    if (shape === null) continue;
    const outside =
      dir !== "" &&
      shape.targets.some((target) => (target.startsWith("~") || isAbsolute(target)) && !isUnder(dir, target));
    if (shape.recursive || shape.force || shape.wildcard || outside) out.push(shape);
  }
  return out;
}

/** 单目标才拼绝对路径；多目标/通配/变量/管道/目录不确定一律「目标无法确定」。 */
function targetText(problems, dir) {
  if (problems.length !== 1) return "目标无法确定";
  const targets = problems[0].targets;
  if (targets.length !== 1) return "目标无法确定";
  const target = targets[0];
  if (WILDCARD_RE.test(target) || target.includes("$") || target.startsWith("~")) return "目标无法确定";
  if (isAbsolute(target)) return target;
  if (isAbsolute(dir)) return resolveWorkdir(target, dir);
  return "目标无法确定";
}

function mutationHint(execution, problems, resolveDir) {
  const resolved = resolvedDirOf(execution, resolveDir);
  const raw = rawWorkdirOf(execution);
  const dir = effectiveDirOf(execution, resolveDir);
  const shownDir = dir !== "" ? dir : resolved !== "" || raw !== "" ? `${resolved || raw}（未解析）` : "不确定";
  const recursive = problems.some((problem) => problem.recursive);
  const force = problems.some((problem) => problem.force);
  const whatIf = problems.some((problem) => problem.whatIf);
  const flags = recursive && force ? "递归+强制" : recursive ? "递归" : force ? "强制" : "否";
  const command = shellCommandOf(execution).trim();
  return [
    "删除/移动被拦了一次（防误删，不是禁止）。本次未执行。",
    `工作目录：${shownDir}`,
    `命令：${command}`,
    `递归/强制：${flags}`,
    `-WhatIf：${whatIf ? "是（本次不按 dry-run 处理）" : "否"}`,
    `目标：${targetText(problems, dir)}`,
    "确认无误就把这条命令原样再发一次（5 分钟内有效）；动文档优先走 edit（会自动留旧版）。",
  ].join("\n");
}

/**
 * @param {{now?:()=>number, resolveDir?:(execution:object)=>string}} [options]
 *   resolveDir 由 index 注入（workingDirectory.get(session) 的同步读取）；测试注入假实现。
 *   拿不到 service / 解析失败时它返回空串，票键退回 execution.arguments.workdir 原值。
 */
export function createPwshGuard({ now = () => Date.now(), resolveDir = () => "" } = {}) {
  const gate = createRetryGate({ now });
  // 确认与结算必须算出同一个键：session + 解析后的目录 + 命令原文。
  const ticketOf = (execution, command) =>
    `${sessionIdOf(execution?.agent)}\u0000${ticketDirOf(execution, resolveDir)}\u0000${command.trim()}`;
  const guard = function pwshGuard(execution) {
    // 入口判据：名字 + 参数形状都从 lib/shell-tools.mjs 来；pwsh/ps 共用。
    if (!isShellCall(execution)) return undefined;
    const command = shellCommandOf(execution);
    if (command.trim() === "") return undefined;
    const { statements } = lex(command);

    // 命令位置的嵌套 shell：语句首词（lex 已按 ; 换行 | & 切句）。
    for (const statement of statements) {
      const words = commandWords(statement);
      if (words.length === 0) continue;
      if (!isShellProgram(words[0])) continue;
      if (words.slice(1).some(isEncodedFlag)) return ENCODED_HINT;
      return NESTED_SHELL_HINT;
    }

    const dir = effectiveDirOf(execution, resolveDir);
    const problems = deletionProblems(statements, dir);
    if (problems.length === 0) return undefined;
    if (gate.confirmed(ticketOf(execution, command))) return undefined;
    return mutationHint(execution, problems, resolveDir);
  };
  /** 动作有结果后结算这张票（post-execute 调）：成功删；明确未执行/可重试失败退回 pending。 */
  guard.settle = (execution, ok = true) => {
    const command = shellCommandOf(execution);
    if (command.trim() === "") return;
    gate.settle(ticketOf(execution, command), ok);
  };
  return guard;
}
