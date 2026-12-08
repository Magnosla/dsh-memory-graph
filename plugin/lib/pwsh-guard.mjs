// pwsh 守卫：一个词法器 + 三条规则（编码载荷、解释器引号形状、删除/移动二次确认）。
//
// 2026-12-08（批 0）：文本 IO 与写文件重定向两族已随 PS7 退役，只剩三条规则；
// 同时把原来四套「各自解一遍引号态」的扫描器（expandSubexpressions / stripComments /
// deletingStatements / commandTokens）合流成一个 lex()——引号态、here-string 态、`$()` 展开、
// 注释剥离、语句切分、命令词切分一次算完，三条规则只读它的输出。
// 为什么必须合流：G1/G2/G3 三条审计发现全部来自「同一个解析决定在多处实现」，
// 修单条正则只是把下一个洞往后挪一批。
//
// 已知盲区（头注声明，别当没有）：`iex '…'` 的单引号载荷不执行、也看不见（G6，本批不修）；
// 变量拼出来的载荷同样不可见（退回「写临时文件」的自觉）。
//
// 重启条件（仅此一条）：通道回退到 5.1 就不再支持，**重装 PowerShell 7**，不恢复文本 IO 闸。
import { parseArgs } from "./guard-args.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { sessionIdOf } from "./host-text.mjs";

// 删除/移动动词。判定不用正则前缀类，而是「把每个命令词按 [\\/] 折末段后整词比较」——
// 扩前缀类会误伤含动词字样的文件名参数（`Copy-Item D:\a\remove-item-notes.md D:\b\`）。
const MUTATION_VERBS = new Set([
  "remove-item", "move-item", "rm", "ri", "rd", "rmdir", "del", "erase", "mi", "move", "mv", "ren", "rename",
]);
const MUTATION_HINT =
  "删除/移动被拦了一次（防误删，不是禁止）：确认无误就把这条命令原样再发一次，5 分钟内有效。动文档时优先走 edit（会自动留旧版）。";
// 编码载荷：`pwsh -EncodedCommand <base64>` / `powershell -enc <base64>` 的载荷不可见。
// 2026-12-08 新建这条规则（旧清单把它误记成「保留不动」的既有闸，实际从来没有过）。
const ENCODED_HINT =
  "不要把命令编码后塞给另一个 shell（-EncodedCommand / -enc）：载荷不可见，守卫看不见你在删什么。直接把命令写出来。";
const CODE_RUNNERS = [
  { program: "node(?:\\.exe)?", flags: ["-e", "--eval", "-p", "--print"] },
  { program: "(?:python|python3|pythonw|py)(?:\\.exe)?", flags: ["-c"] },
  { program: "perl(?:\\.exe)?", flags: ["-e", "-E"] },
  { program: "ruby(?:\\.exe)?", flags: ["-e"] },
];
const EVAL_HINT =
  "把代码直接写在命令行里（node -e/-p、python -c、perl/ruby -e 等）时，PowerShell 会吃掉内层双引号：外层双引号里写 \\\"、或外层单引号里写 \"，实测两种都坏。把代码写成临时文件再跑（.mjs / .py），或只用不含字面双引号的简单表达式。";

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
 * 一次扫描：返回 `{ statements, text }`。
 * - 引号/here-string 内不切语句；`$()` 展开成独立语句（PowerShell 会执行它）；
 * - `#` 在命令位置起到行尾是注释，不执行、也不算进语句；
 * - here-string 正文替换成一对引号（不可见，但不影响其后的语句）。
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
          current += text.slice(i, end.bodyStart); // 起始标记（含换行）
          current += hs.quote + hs.quote; // 正文不可见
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

/** 一条语句里的命令词：空白切分（引号内的空白不切），保留引号原样，供动词/程序名判定。 */
function commandWords(statement) {
  const words = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i];
    if (quote === "") {
      if (ch === "`") {
        current += ch + (statement[i + 1] ?? "");
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current !== "") words.push(current);
        current = "";
        continue;
      }
      current += ch;
      continue;
    }
    current += ch;
    if (ch === quote) quote = "";
  }
  if (current !== "") words.push(current);
  return words;
}

/** 一个命令词归一成「可比较的名字」：剥反引号与成对引号、去前导操作符、按 [\\/] 折末段。 */
function verbOf(word) {
  let name = word.replace(/`/g, "");
  name = name.replace(/^[({\[%&,]+/, "");
  name = name.replace(/^(['"])(.*)\1$/, "$2");
  name = name.split(/[\\/]/).pop() ?? name;
  return name.toLowerCase();
}

/** 返回「带删除/移动动词的语句」。删除确认按语句判，`-WhatIf` 也只豁免自己那一句。 */
function deletionStatements(statements) {
  const out = [];
  for (const statement of statements) {
    const hit = commandWords(statement).some((word) => MUTATION_VERBS.has(verbOf(word)));
    if (hit) out.push(statement);
  }
  return out;
}

/** 编码载荷：语句里出现 shell 程序名且带 -EncodedCommand / -enc。 */
function encodedPayloadProblem(statements) {
  for (const statement of statements) {
    const words = commandWords(statement).map(verbOf);
    const shell = words.some(
      (w) => w === "powershell" || w === "pwsh" || w === "cmd" || w === "powershell.exe" || w === "pwsh.exe" || w === "cmd.exe",
    );
    if (!shell) continue;
    if (words.some((w) => w === "-encodedcommand" || w === "-enc")) return ENCODED_HINT;
  }
  return null;
}

function codeEvalProblem(command) {
  for (const { program, flags } of CODE_RUNNERS) {
    // 解释器可以写成带引号的完整路径（`& "C:\Program Files\nodejs\node.exe"`），也可以是不带引号的
    // 相对/绝对路径（`.\node.exe -e …`、`C:\tools\node.exe -e …`）——两种路径前缀都吃（D-5）。
    const at = new RegExp(
      `(?:^|[;|&({\\n]|\\$\\()\\s*(?:"[^"\\n]*[\\\\/]|[^\\s;|&(){}"']*[\\\\/])?${program}\\b`,
      "i",
    ).exec(command);
    if (at === null) continue;
    const after = command.slice(at.index + at[0].length);
    const flag = new RegExp(`(?:^|\\s)(${flags.join("|")})(?=\\s|$|=)`, "i").exec(after);
    if (flag === null) continue;
    let rest = after.slice(flag.index + flag[0].length).trimStart();
    // --eval=<payload> 的等号形态（2026-12-02 实测漏检：原来看到 "=" 直接跳过）。
    if (rest.startsWith("=")) rest = rest.slice(1).trimStart();
    if (rest.length === 0) continue;
    const quote = rest[0];
    if (quote === "'") {
      // PowerShell 的转义单引号是两个连续单引号：'' 不结束字符串（2026-12-02 实测漏检）。
      let end = 1;
      while (end < rest.length) {
        if (rest[end] !== "'") {
          end += 1;
          continue;
        }
        if (rest[end + 1] === "'") {
          end += 2;
          continue;
        }
        break;
      }
      if (end < rest.length && rest.slice(1, end).includes('"')) return EVAL_HINT;
      continue;
    }
    if (quote === '"' && /\\"/.test(rest)) return EVAL_HINT;
  }
  return null;
}

export function createPwshGuard({ now = () => Date.now() } = {}) {
  // 键 = 原样的命令文本 + 会话：同一条再来一次就放行，5 分钟内有效（窗口判定在 lib/retry-gate.mjs）。
  const gate = createRetryGate({ now });
  // 确认与结算必须算出同一个键（2026-12-08 / G4）：两处各拼一遍就等于悄悄换键。
  const ticketOf = (execution, command) => `${sessionIdOf(execution?.agent)}\u0000${command.trim()}`;
  const guard = function pwshGuard(execution) {
    if (execution?.name !== "pwsh") return undefined;
    const args = parseArgs(execution.arguments);
    const command = typeof args?.command === "string" ? args.command : "";
    if (command.trim() === "") return undefined;
    const { statements, text } = lex(command);
    const payloadHint = encodedPayloadProblem(statements);
    if (payloadHint !== null) return payloadHint;
    const evalHint = codeEvalProblem(text);
    if (evalHint !== null) return evalHint;
    const deleting = deletionStatements(statements);
    // 精确到开关形态：`-WhatIf:$false` 是显式关闭，不是 dry run；只认「语句末尾就是 -WhatIf」。
    const dryOnly = deleting.length > 0 && deleting.every((statement) => /-whatif\s*$/i.test(statement));
    if (deleting.length > 0 && !dryOnly) {
      if (gate.confirmed(ticketOf(execution, command))) return undefined;
      return MUTATION_HINT;
    }
    return undefined;
  };
  /** 动作有结果后结算这张票（post-execute 调）：成功删；明确未执行/可重试失败退回 pending。 */
  guard.settle = (execution, ok = true) => {
    const args = parseArgs(execution?.arguments);
    const command = typeof args?.command === "string" ? args.command : "";
    if (command.trim() === "") return;
    gate.settle(ticketOf(execution, command), ok);
  };
  return guard;
}
