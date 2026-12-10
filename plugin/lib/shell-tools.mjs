// shell 类工具：名字集合与形状判据的唯一出处（2026-12-09）。
//
// 为什么要这一层：pwsh 守卫、后置处理、召回门三处各自硬匹配过工具名 `"pwsh"`。
// 宿主把 pwsh 换成参数形状相同的 `ps` 时三处都得改，漏一处的坏法是**静默**的——
// 规则还在，只是不再作用于任何调用。名单与判据只放这里，新增同类工具只改这一处。
//
// 判据（两条同时成立才算 shell 调用）：
//   ① 工具名在 SHELL_TOOLS 里——名字是闭合集合，集外的一律不碰（write/edit 也有字符串参数，
//      但不是命令；「形状像」不等于「就是」，外溢的代价是把别的工具的调用塞进命令判定）；
//   ② arguments 里有字符串的 `command`（对象或 JSON 字符串两种形态都认，见 lib/guard-args.mjs）。
// 名字集合只该列**参数里真有 command** 的工具：ps 与 pwsh 是同一套 `{ command, workdir?, timeoutMs? }`。
//
// 不拥有：守卫的判定规则（lib/pwsh-guard.mjs）、后置提示文案（lib/post-execute.mjs）、
// 召回门名单的其余部分（lib/recall-gate.mjs 的 write/edit）。纯函数，无 IO。
import { parseArgs } from "./guard-args.mjs";

/** 参数形状为 `{ command, ... }` 的工具名。新增同类工具：加名字，三处调用点自动跟着走。
 *  2026-12-10（P5）：只导出能力——外面要名单用 shellToolNames()，要判据用 isShellToolName()。 */
const SHELL_TOOLS = ["pwsh", "ps"];

const SHELL_SET = new Set(SHELL_TOOLS);

/** 名单副本（召回门派生等需要枚举时用）。 */
export function shellToolNames() {
  return [...SHELL_TOOLS];
}

/** 这个名字是不是 shell 类工具。 */
export function isShellToolName(name) {
  return SHELL_SET.has(String(name ?? ""));
}

/** 是否是 shell 调用：名字与参数形状都对上才为真。 */
export function isShellCall(execution) {
  if (!isShellToolName(execution?.name)) return false;
  return typeof parseArgs(execution?.arguments)?.command === "string";
}

/** shell 调用里那条命令的原文；不是 shell 调用或没有字符串 command 时返回 ""。 */
export function shellCommandOf(execution) {
  if (!isShellToolName(execution?.name)) return "";
  const args = parseArgs(execution?.arguments);
  return typeof args?.command === "string" ? args.command : "";
}
