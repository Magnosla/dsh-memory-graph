// 后置处理：pwsh 输出被截断时，在原结果后追加一句「上限提醒」。
//
// 为什么在这：宿主把 pwsh 输出截到 `maxOutputBytes`（profile patch 里 `pwsh-sandbox` 配置，当前 4096 字节），
// 只留尾部 + 一行 `[output truncated; full output: <path>]`。宿主那行改不了，但
// `tools/post-execute` 是 waterfall，可以 accept 一份替换过的 content（2026-12-01 查证）。
// 提示要跟结果放在一起，而不是状态行/协议里——它只对这一次截断有意义。
//
// 纯函数、零 IO、不 import。上限数字不硬编码：从结果实际保留的尾部字节量算出来，
// 改配置（4096→2048）后提示自动跟着变。

export const TRUNCATION_MARKER = "[output truncated; full output: ";

/** 最后一个带截断标记的块：它前面那段就是本次保留的尾部。字节数按 UTF-8 算。 */
function keptBytes(blocks) {
  let bytes = 0;
  for (const block of blocks) {
    if (block?.type !== "text") continue;
    const text = String(block.text ?? "");
    const at = text.lastIndexOf(TRUNCATION_MARKER);
    if (at < 0) continue;
    // 宿主渲染时在标记前补了一个 "\n"：减掉它，剩下的才是本次真正保留的尾部字节（6000 输出 → 4096，不是 4095）。
    bytes = Math.max(0, Buffer.byteLength(text.slice(0, at)) - 1);
  }
  return bytes;
}

export const BACKTICK_HINT =
  "[反引号提醒] 这条 pwsh 命令里有反引号：PowerShell 双引号串里它是转义符（`n 换行、`t 制表、`\" 引号），传给 node 的文本在 shell 层就被改写。要原样传递，用单引号串，或写临时文件再让 node 读。";

/** 命令文本：arguments 可能是对象，也可能是 JSON 字符串（宿主两种都给过）。 */
function commandOf(exec) {
  const raw = exec?.arguments;
  if (typeof raw === "string") return raw;
  if (raw !== null && typeof raw === "object" && typeof raw.command === "string") return raw.command;
  return "";
}

/**
 * @param {object} input
 * @param {{ name?: string, arguments?: unknown }} input.exec 本次工具调用
 * @param {{ content?: { type: string, text?: string }[], isError?: boolean }} [input.result] 归一化结果（decision 没带 content 时用它）
 * @param {{ kind: string, content?: { type: string, text?: string }[] }} input.decision 下游瀑布的决策
 * @returns 原 decision，或追加提示后的 accept
 */
export function pwshPostExecute({ exec, result, decision }) {
  if (exec?.name !== "pwsh") return decision;
  if (decision?.kind !== "accept") return decision;
  const notes = [];
  // 反引号提醒与截断无关，独立判定（2026-12-02）：命令里出现反引号就先提醒一句，
  // 因为 shell 会在 node 看到之前改写文本——这种坏法是静默的，且常是命令失败的真因。
  if (commandOf(exec).includes("`")) notes.push(BACKTICK_HINT);
  // next() 的「原样接受」可能不带 content（内容还在 result 上）；两处都看。
  const blocks = Array.isArray(decision.content)
    ? decision.content
    : Array.isArray(result?.content)
      ? result.content
      : null;
  if (blocks === null) return decision;
  // 错误结果也会带截断标记（宿主截断 stderr 时），那时追加「上限提醒」是噪音（2026-12-02 修）。
  if (result?.isError !== true) {
    const text = blocks
      .map((block) => (block?.type === "text" ? String(block.text ?? "") : ""))
      .join("\n");
    const at = text.lastIndexOf(TRUNCATION_MARKER);
    if (at >= 0) {
      const close = text.indexOf("]", at + TRUNCATION_MARKER.length);
      const path = close > 0 ? text.slice(at + TRUNCATION_MARKER.length, close) : "";
      const where = path.length > 0 && path !== "(unavailable)" ? path : "（spill 路径不可用）";
      const bytes = keptBytes(blocks);
      const kept = bytes > 0 ? `，只保留了尾部（约 ${bytes} 字节）` : "，只保留了尾部";
      notes.push(
        `[上限提醒] 本次 pwsh 输出被截断${kept}；完整输出在 ${where}。先判断是否真的需要这么多字符：不需要就改这条 pwsh 命令（缩小范围、先筛选、只打摘要）；确实需要全文，才 read 该文件（可按行区间取），不要重跑原命令。`,
      );
    }
  }
  if (notes.length === 0) return decision;
  return {
    ...decision,
    content: [...blocks, ...notes.map((text) => ({ type: "text", text }))],
  };
}
