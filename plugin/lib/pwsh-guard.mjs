// pwsh 守卫：不拿 PowerShell 读写文本文件。
// 为什么：本机 pwsh 是 5.1，Get-Content 按 ANSI(GBK) 解码、Set-Content 写回会毁中文。
// 判据是「什么不该出现」（2026-12-02 从命令白名单退回）：文本 IO cmdlet 及其 5.1 别名、
// 引号外的写文件重定向（`2>&1` 这类流合并不算）；其余命令放行——白名单放行 node 就等于绕路全开，
// 却把 Copy-Item / Get-Date 挡住，两头不讨好。
// 2026-12-02 二次审计后收窄：剪贴板两个移出名单（不碰文件）；[IO.File] 整族撤销——.NET 默认编码是 UTF-8，
// 既不按 GBK 解码也不写 UTF-16，那一族的理由是假的（它拦的是正确路径，而 node 这条错误路径是通的）。
// 写文件这一侧**故意不闭合**（Tee-Object、Start-Process -Redirect*、cmd /c 重定向仍放行；
// Export-Csv / Import-Csv 与 clc / ipcsv / epcsv 已在名单里拦，其余 Export-* 放行）：
// 能写文件的动词是开放集，补一条就是承认没闭合；靠话术（pwsh 不落盘）+ text-io 的 UTF-16 识别兜底
// ——漏一次是响的，不是静默的。
// 命令位置匹配：行首、; | & 换行、`(` 与 `{` 之后、赋值号之后；字符串/参数里出现的词不算（有夹具钉住）。
// 另有两条独立规则：node -e/-p 等解释器载荷双引号形状、删除/移动的二次确认。
import { parseArgs } from "./guard-args.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { sessionIdOf } from "./host-text.mjs";

// 文本读写 cmdlet（2026-12-02 从「命令位置白名单」退回）：
// 这个域是「什么不该出现」——会造成毁坏的就是「按 ANSI 解码再写回」的那一族，集合有限、能列完。
// 白名单版本被撤掉的理由：它放行了 node，等于绕路全开；却把 Copy-Item / Get-Date 这类无害操作挡掉。
const TEXT_IO = new Set([
  "get-content", "set-content", "add-content", "clear-content", "out-file",
  "import-csv", "export-csv", "select-string",
  // 5.1 的真实别名
  "gc", "sc", "ac", "cat", "type", "sls",
  // 2026-12-04 审计：`fc` 在 5.1 是 Format-Custom 的别名（格式化输出，不是文件比较，也不读写文本），
  // 列进 TEXT_IO 只会误拒正常用法，撤掉。
  // 2026-12-02（G-4）：5.1 还有这几条别名，之前漏登记就等于名单自述「能列完」是假的。
  // clc 能清空文件、ipcsv/epcsv 是 CSV 读写；gcb/scb 随剪贴板一起移出名单（不碰文件），
  // tee 属「写文件一侧故意不闭合」那条决定，不补。
  "clc", "ipcsv", "epcsv",
]);
const TEXT_IO_DENY =
  "不拿 PowerShell 读写文本：pwsh 是 5.1，Get-Content 按 GBK 解码、Set-Content 写回会毁文件。读文本用 read；只想要行数/大小用 node -p \"…\" 或 (Get-Item f).Length；改文件用 edit 或 node。";
const REDIRECT_DENY =
  "pwsh 的 > 重定向不要用：它会按当前编码写出（`node x.mjs > out.txt` 实测是 UTF-16LE，读 UTF-8 的工具会静默错判）。要落盘就用 node 写文件，或直接用 write 工具。同类还有 Tee-Object、Export-Clixml、Start-Process -Redirect*——名单不追它们，规矩只有一条：**pwsh 不落盘**。";
// 删除/移动：二次确认闸。
const MUTATION_RE =
  /(?:^|[\s(|&;'"{])\s*(?:remove-item|move-item|rm|ri|rd|rmdir|del|erase|mi|move|mv|ren|rename)\b/i;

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
 * 双引号里的 `$()` 是命令替换，PowerShell 会执行（单引号不会）。
 * 2026-12-07：原先把整个引号段当字面量，`"$(Get-Content f)"` / `"$(node x > out)"`
 * 两道闸都看不见。这里把内容展开成顶层命令段再判，只展开双引号内的。
 */
function expandSubexpressions(text) {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "`" && quote !== "'") {
      out += ch;
      if (i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      }
      continue;
    }
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = "";
        out += ch;
        continue;
      }
      if (ch === "$" && text[i + 1] === "(") {
        const end = matchParen(text, i + 1);
        if (end > 0) {
          out += `" ; ${expandSubexpressions(text.slice(i + 2, end))} ; "`;
          i = end;
          continue;
        }
      }
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const end = matchParen(text, i + 1);
      if (end > 0) {
        out += ` ; ${expandSubexpressions(text.slice(i + 2, end))} ; `;
        i = end;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * 按「命令位置」切段：; | & 换行以及 `(` `{`（子表达式/脚本块的开始），**引号内不切**（`python -c "a;b"` 是一段）。
 * 赋值位置（`$c = Get-Content`）单独用正则抓出来，不做按 `=` 的文本切分——
 * 否则 `node --input-type=module` 会被切出一个假命令（2026-12-02 自测踩到）。
 */
function commandTokens(command) {
  const segments = [];
  const text = String(command);
  let current = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    // 反引号转义下一个字符（单引号内不是转义）：被转义的引号不改变引号态（2026-12-05 H-1）。
    if (ch === "`" && quote !== "'") {
      current += ch;
      if (i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      }
      continue;
    }
    if (quote !== "") {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "(" || ch === "{") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);
  const tokens = segments
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      const token = (/^\S+/.exec(part.replace(/^&\s*/, "")) ?? [""])[0];
      // 2026-12-02（G-5）：`& 'Remove-Item' foo` 的命令名带引号。不剥壳的话，
      // textIoProblem 见到引号开头就跳过、MUTATION_RE 又要求动词前是空白/分隔符——两道闸同时漏。
      // 2026-12-05（M-4）：命令名里插反引号（`S`et-Content`）同样是同一个命令，折回再比。
      return token.replace(/^(['"])(.*)\1$/, "$2").replace(/`/g, "");
    })
    .filter((token) => token !== "");
  for (const match of String(command).matchAll(/(?:^|[;|&\n])\s*\$[\w:.]+\s*=\s*([^\s;|&]+)/g)) {
    tokens.push(match[1]);
  }
  return tokens;
}

/** 返回第一个命中的文本读写 cmdlet 名；没有就返回 null。 */
function textIoProblem(command) {
  for (const token of commandTokens(command)) {
    if (["'", '"', "$", "@", "{", "(", "&"].includes(token[0])) continue;
    // 模块限定名（Microsoft.PowerShell.Management\Set-Content）只比最后一段（2026-12-04）。
    const name = token.replace(/^.*\\/, "").toLowerCase();
    if (TEXT_IO.has(name)) return name;
  }
  return null;
}

/** 引号外的 `>` 就是重定向（PowerShell 用 -gt 做比较，不会出现裸 `>`）。`=>` 是 JS 箭头，不算。
 *  `2>&1` / `*>&1` 是流合并（fd 到 fd）：不落盘、不涉及编码，放行（2026-12-02 实测被误拒）。
 *  注释里的 `>` 更不是重定向——先剥注释再判（2026-12-02 审计：与 `=>`、`2>&1` 同一类误报）。
 *  拦的是「写文件」那几种：`>`、`>>`、`2>`、`*>`，以及任何 `> <路径>`。
 */
function redirectionProblem(command) {
  const text = String(command);
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    // 反引号转义下一个字符（单引号内不是转义）：被转义的引号不闭合字符串（2026-12-05 H-1）。
    if (ch === "`" && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote !== "") {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    // `#` 在命令位置起注释，直到行尾：PowerShell 的注释不执行，里面的 `>` 不是重定向。
    if (ch === "#" && (i === 0 || /[\s;|&(){}]/.test(text[i - 1]))) {
      const end = text.indexOf("\n", i);
      if (end < 0) break;
      i = end;
      continue;
    }
    // 2026-12-02：`node -e "... => ..."` 被当成重定向拒了——箭头函数遍地是，这是误报。
    if (ch !== ">" || text[i - 1] === "=") continue;
    // 流合并：右边是 `&` 加流号（`2>&1`）。PS 的 `>&` 只能指向流，写不出文件。
    if (text[i + 1] === "&" && /[0-9*]/.test(text[i + 2] ?? "")) continue;
    // `2>$null` / `> $null` 是丢弃，不落盘、不涉及编码：与流合同类，放行（2026-12-04）。
    if (/^\s*\$null\b/i.test(text.slice(i + 1))) continue;
    return true;
  }
  return false;
}

/** 剥 PowerShell 行注释（`#` 起、引号内不算）：注释里出现的 `-WhatIf` 不是开关（2026-12-04）。 */
function stripComments(text) {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    // 反引号转义下一个字符（单引号内不是转义）：不改引号态，也不让 # 起注释（2026-12-05 H-1）。
    if (ch === "`" && quote !== "'") {
      out += ch;
      if (i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      }
      continue;
    }
    if (quote !== "") {
      out += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;|&(){}]/.test(text[i - 1]))) {
      const end = text.indexOf("\n", i);
      if (end < 0) break;
      out += "\n";
      i = end;
      continue;
    }
    out += ch;
  }
  return out;
}

/** 按语句切（引号内不切），返回带删除/移动动词的语句。-WhatIf 只对「自己那一句」生效。 */
function deletingStatements(command) {
  const out = [];
  // 2026-12-05（低1）：先剥注释再测动词——注释里的 remove-item 不是命令，不该触发确认闸。
  const text = stripComments(String(command));
  let current = "";
  let quote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    // 反引号转义下一个字符（单引号内不是转义）：不改引号态（2026-12-05 H-1）。
    if (ch === "`" && quote !== "'") {
      current += ch;
      if (i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
      }
      continue;
    }
    if (quote !== "") {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  out.push(current);
  // 2026-12-05（M-4）：`R`emove-Item` 是同一个动词，先折掉反引号再测。
  return out
    .map((part) => part.trim())
    .filter((part) => part !== "" && MUTATION_RE.test(part.replace(/`/g, "")));
}
const MUTATION_HINT =
  "删除/移动被拦了一次（防误删，不是禁止）：确认无误就把这条命令原样再发一次，5 分钟内有效。动文档时优先走 edit（会自动留旧版）。";
// 传给解释器的代码片段（2026-11-26 从 node 扩到多语言）：pwsh 5.1 重拼原生 argv 时内层双引号会被吃掉/转义错。
// 判据是确定的：外层 `'` 且载荷含 `"` → 解释器收到裸标识符（ReferenceError/SyntaxError）；
// 外层 `"` 且含 `\"` → ParserError。只拦这两种形状；变量拼出来的载荷看不见，放过（退回「写临时文件」的自觉）。
const CODE_RUNNERS = [
  { program: "node(?:\\.exe)?", flags: ["-e", "--eval", "-p", "--print"] },
  { program: "(?:python|python3|pythonw|py)(?:\\.exe)?", flags: ["-c"] },
  { program: "perl(?:\\.exe)?", flags: ["-e", "-E"] },
  { program: "ruby(?:\\.exe)?", flags: ["-e"] },
];
const EVAL_HINT =
  "把代码直接写在命令行里（node -e/-p、python -c、perl/ruby -e 等）时，PowerShell 5.1 会吃掉内层双引号：外层双引号里写 \\\"、或外层单引号里写 \"，实测两种都坏。把代码写成临时文件再跑（.mjs / .py），或只用不含字面双引号的简单表达式。";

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
  // 键 = 原样的命令文本：同一条再来一次就放行，5 分钟内有效（窗口判定在 lib/retry-gate.mjs）。
  const gate = createRetryGate({ now });
  return function pwshGuard(execution) {
    if (execution?.name !== "pwsh") return undefined;
    const args = parseArgs(execution.arguments);
    const command = typeof args?.command === "string" ? args.command : "";
    if (command.trim() === "") return undefined;
    // 2026-12-07：双引号里的 $() 展开成命令段，否则命令替换里的文本 IO / 重定向全被当字符串跳过。
    const expanded = expandSubexpressions(command);
    const evalHint = codeEvalProblem(expanded);
    if (evalHint !== null) return evalHint;
    // 文本 IO 两路：cmdlet（含别名）、引号外的写文件重定向（2026-12-02 起不再管 [IO.File]）。
    if (textIoProblem(expanded) !== null) return TEXT_IO_DENY;
    if (redirectionProblem(expanded)) return REDIRECT_DENY;
    // 删除/移动仍走二次确认；`-WhatIf` 只豁免它自己那一句。
    const deleting = deletingStatements(expanded);
    // 精确到开关形态：`-WhatIf:$false` 是显式关闭，不是 dry run（2026-12-04；`\b` 会放它过去）。
    // 2026-12-07：只认「语句末尾就是 -WhatIf」。子串匹配会让引号里的文件名、或
    // `-WhatIf:$false`（显式关闭）也过闸——两条都是真删不确认。
    const dryOnly =
      deleting.length > 0 &&
      deleting.every((statement) => /-whatif\s*$/i.test(stripComments(statement).trim()));
    if (deleting.length > 0 && !dryOnly) {
      // 2026-12-04 审计：键补会话/代理维度——A 确认过的删除不能替 B 也确认一次；
      // agent.id 在会话内跨回合稳定（2026-12-03 复核），拿不到就退化成「全体共用一个键」。
      const agentKey = sessionIdOf(execution?.agent);
      if (gate.confirmed(`${agentKey}\u0000${command.trim()}`)) return undefined;
      return MUTATION_HINT;
    }
    return undefined;
  };
}
