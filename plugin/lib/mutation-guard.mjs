// 变异守卫：直接手跑 `tests/mutate-check.mjs` 时先警告一次（默认走 `node gate.mjs`）。
//
// 2026-12-12：gate 现在不按改动选变异；变异只在需要时按 `--mutation` 跑。手跑变异要拷整棵树、
// 写 `.gate-mutation.lock`，可能与 gate 并发。这里不是禁止，只是让「确认要手跑」多一次动作：首次警告，
// 5 分钟内同键原样再发一次才放行（窗口判定在 lib/retry-gate.mjs）。
//
// 判定只认**命令位置**：语句首词是 node（含 node.exe）时，参数里出现 mutate-check.mjs 才算调用；
// 语句切分沿用 lib/pwsh-guard.mjs 的 lex（; / 换行 / | / & 切句，引号与注释不切）。
// 参数里的同名文件（如 `Get-Content tests/mutate-check.mjs`）不是调用，放行。
//
// 不拦：① `node gate.mjs`（任何参数，含 --mutation；它自己按改动选套件）；
//      ② `node tests/mutate-check.mjs --check`（只核锚点，不跑变异、不拷树、不置锁）。
//
// 结算：动作有结果后由 organs/guards.mjs 的 settleExec 调 guard.settle；成功删票（下次重新首拒），
// ok=false 退回 pending（窗口内重发不再警告）。与 pwsh-guard / reload-guard 的结算语义相同。
//
// 票键：会话 + 解析后的工作目录 + 命令原文，与 pwsh-guard 相同口径（同一条命令换个目录就是另一张票）。
import { isShellCall, shellCommandOf } from "./shell-tools.mjs";
import { sessionIdOf } from "./host-text.mjs";
import { lex } from "./pwsh-guard.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { commandWords, ticketDirOf } from "./ticket-dir.mjs";

const SCRIPT_NAME = "mutate-check.mjs";
const CHECK_FLAG = "--check";
const NODE_PROGRAMS = new Set(["node", "node.exe"]);

const HINT =
  "变异被拦了一次（默认不手跑变异：正常路径是 `node gate.mjs`，变异只在需要时按 `--mutation` 跑；手跑要拷整棵树、写 `.gate-mutation.lock`，可能与 gate 并发。不是禁止）——确认无误就把这条命令原样再发一次，5 分钟内有效。";

/** 一个命令词的可比较名：剥反引号与引号、去前导操作符，按 [\\/] 折末段并折大小写。 */
function nameOf(word) {
  const text = String(word ?? "").replace(/`/g, "").replace(/['"]/g, "");
  const cleaned = text.replace(/^[({\[%&,]+/, "");
  return (cleaned.split(/[\\/]/).pop() ?? "").toLowerCase();
}

/** 参数里指向 mutate-check.mjs 的那个词之后的参数；没有返回 null。 */
function argsAfterScript(words) {
  for (let i = 1; i < words.length; i += 1) {
    if (nameOf(words[i]) === SCRIPT_NAME) return words.slice(i + 1);
  }
  return null;
}

/** 参数词去引号后的原文（--check 的比对用它，引号只是 shell 语法）。 */
function flagOf(word) {
  return String(word ?? "").replace(/[`'"]/g, "");
}

/**
 * 这条命令是否需要确认：命令位置的 node、脚本参数是 mutate-check.mjs、且没有 --check。
 * 只认命令位置（lex 已按 ; / 换行 / | / & 切句）——参数里出现同名文件不是调用。
 */
function handMutation(command) {
  const text = String(command ?? "").trim();
  if (text === "") return false;
  const { statements } = lex(text);
  for (const statement of statements) {
    const words = commandWords(statement);
    if (words.length === 0) continue;
    if (!NODE_PROGRAMS.has(nameOf(words[0]))) continue;
    const args = argsAfterScript(words);
    if (args === null) continue;
    if (words.some((word) => flagOf(word) === CHECK_FLAG)) continue;
    return true;
  }
  return false;
}

/**
 * @param {{now?:()=>number, resolveDir?:(execution:object)=>string}} [options]
 *   resolveDir 由 index 注入（与 pwsh-guard 同一个端口：workingDirectory.get(session) 的同步读取）；
 *   拿不到 service / 解析失败时返回空串，票键退回 execution.arguments.workdir 原值。
 */
export function createMutationGuard({ now = () => Date.now(), resolveDir = () => "" } = {}) {
  const gate = createRetryGate({ now });
  // 确认与结算必须算出同一个键：会话 + 解析后的目录 + 命令原文（与 pwsh-guard 的票键同形）。
  const ticketOf = (execution, command) =>
    `${sessionIdOf(execution?.agent)}\u0000${ticketDirOf(execution, resolveDir)}\u0000${command.trim()}`;
  const guard = function mutationGuard(execution) {
    // 入口判据：名字 + 参数形状都从 lib/shell-tools.mjs 来；pwsh/ps 共用。
    if (!isShellCall(execution)) return undefined;
    const command = shellCommandOf(execution);
    if (!handMutation(command)) return undefined;
    if (gate.confirmed(ticketOf(execution, command))) return undefined;
    return HINT;
  };
  /** 结算一张已放行的票（post-execute 调，与 pwsh-guard 同语义）：成功删；明确未执行/可重试失败退回 pending。 */
  guard.settle = (execution, ok = true) => {
    const command = shellCommandOf(execution);
    if (!handMutation(command)) return;
    gate.settle(ticketOf(execution, command), ok);
  };
  return guard;
}
