// 全量 selftest 守卫：手跑「全量」时先警告一次（默认走 `node gate.mjs`，全量只在 release 前或 --all）。
//
// 2026-12-12 判据改成「是不是在跑全量」：命令位置 `node` + 参数里出现 `tests/selftest.mjs`，
// 且**没有** `--only=` / `--help` / `--list` / `--changed=` 中任何一个 → 全量，警告一次。
// 重定向/管道不算参数：`*>`、`>`、`>>`、`2>&1`、`|`、`| tee x` 先剥掉再判（否则 `*>` 会把全量伪装成「有参数」）。
// 语句切分沿用 lib/pwsh-guard.mjs 的 lex（; / 换行 / | / & 切句）；参数里的同名文件不是调用。
//
// 不拦：`node gate.mjs` 任何参数；带 --only=/--help/--list/--changed= 的 selftest；其它脚本。
//
// 结算：动作有结果后由 organs/guards.mjs 的 settleExec 调 guard.settle；成功删票，ok=false 退回 pending。
// 票键：会话 + 解析后的工作目录 + 命令原文，与 pwsh-guard / mutation-guard 相同口径。
import { isShellCall, shellCommandOf } from "./shell-tools.mjs";
import { sessionIdOf } from "./host-text.mjs";
import { lex } from "./pwsh-guard.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { commandWords, ticketDirOf } from "./ticket-dir.mjs";

const SCRIPT_NAME = "selftest.mjs";

const HINT =
  "全量 selftest 被拦了一次：默认不手跑全量——正常路径是 `node gate.mjs`（它按改动选套件）；全量只在 release 前或显式 `--all` 时跑。手跑一次会白跑：它只让 gate 再跑一遍，没有增量。不是禁止——确认无误就把这条命令原样再发一次，5 分钟内有效。";

/** 一个命令词的可比较名：剥反引号与引号、去前导操作符，按 [\\/] 折末段并折大小写。 */
function nameOf(word) {
  const text = String(word ?? "").replace(/`/g, "").replace(/['"]/g, "");
  const cleaned = text.replace(/^[({\[%&,]+/, "");
  return (cleaned.split(/[\\/]/).pop() ?? "").toLowerCase();
}

/** 剥 shell 重定向：`*>`、`>`、`>>`、`2>&1`、`&>` 及其目标；保留引号内的词。 */
function stripRedirections(text) {
  return String(text ?? "")
    .replace(/\d*>>?\s*&\d+/g, " ")
    .replace(/\d*&>>?\s*("[^"]*"|'[^']*'|[^\s|&;]+)/g, " ")
    .replace(/\d*\*?>>?\s*("[^"]*"|'[^']*'|[^\s|&;]+)/g, " ")
    .replace(/\d*\*?>>?\s*$/g, " ");
}

/** 定向跑/打印类参数：出现任意一个就不是全量。 */
function isDirected(word) {
  const text = String(word ?? "");
  return text.startsWith("--only=") || text.startsWith("--changed=") || text === "--help" || text === "--list";
}

/** 这条命令是否在跑「全量 selftest」：node 后紧跟 selftest.mjs，且没有 --only=/--changed=/--help/--list。 */
function handFullSelftest(command) {
  const text = String(command ?? "").trim();
  if (text === "") return false;
  const { statements } = lex(text);
  for (const statement of statements) {
    const words = commandWords(stripRedirections(statement));
    if (words.length < 2) continue;
    const program = nameOf(words[0]);
    if (program !== "node" && program !== "node.exe") continue;
    // 只认「node 后紧跟脚本」：`node --check tests/selftest.mjs` 不是跑套件。
    if (nameOf(words[1]) !== SCRIPT_NAME) continue;
    if (words.slice(2).some(isDirected)) continue;
    return true;
  }
  return false;
}

/**
 * @param {{now?:()=>number, resolveDir?:(execution:object)=>string}} [options]
 *   resolveDir 由 index 注入（与 pwsh-guard / mutation-guard 同一个端口）。
 */
export function createSelftestGuard({ now = () => Date.now(), resolveDir = () => "" } = {}) {
  const gate = createRetryGate({ now });
  const ticketOf = (execution, command) =>
    `${sessionIdOf(execution?.agent)}\u0000${ticketDirOf(execution, resolveDir)}\u0000${command.trim()}`;
  const guard = function selftestGuard(execution) {
    if (!isShellCall(execution)) return undefined;
    const command = shellCommandOf(execution);
    if (!handFullSelftest(command)) return undefined;
    if (gate.confirmed(ticketOf(execution, command))) return undefined;
    return HINT;
  };
  /** 结算一张已放行的票（post-execute 调）：成功删；明确未执行/可重试失败退回 pending。 */
  guard.settle = (execution, ok = true) => {
    const command = shellCommandOf(execution);
    if (!handFullSelftest(command)) return;
    gate.settle(ticketOf(execution, command), ok);
  };
  return guard;
}
