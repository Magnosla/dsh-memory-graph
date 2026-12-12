// post-execute 的**内容改写**（纯函数）：grep 结果过大时，把模型可见 content 换成摘要。
// 从 index.js 的 tools/post-execute handler 抽出（2026-12-12，B 类第 3 件）：
// handler 只剩记账（dropRead / noteWritten / settleExec）与截断提醒；内容改写在这里单测。
//
// 边界：
//   - 不读盘、不写盘、不碰 ctx；只做「decision → 新 decision | null」。
//   - 返回 **新** decision（不改入参）；null = 不改写，调用方保留原 decision。
//   - summarize 由调用方注入（器官函数不往 lib 上行）：`(text) => { summary } | null`。
//   - 产物是模型可见文本（grep 摘要）——它属渲染面，已登记进 render-table 的 visible
//     （2026-12-12 裁决）：插值过 flat(...) 满足证据闭合。
import { flat } from "./format.mjs";
/**
 * @param {{ exec?: object, result?: object, decision?: object,
 *          summarize?: (text: string) => ({ summary?: unknown } | null | undefined) }} input
 * @returns {object|null} 新 decision；null = 不改写
 */
export function rewriteDecisionContent({ exec, result, decision, summarize }) {
  // 只改 grep 的成功结果；read/write 的记账、truncation 提醒都不在这里。
  if (exec?.name !== "grep" || decision?.kind !== "accept" || result?.isError === true) return null;
  if (typeof summarize !== "function") return null;
  // 内容可能挂在 decision 上（next() 原样接受）或 result 上（宿主归一化）。
  const blocks = Array.isArray(decision.content)
    ? decision.content
    : Array.isArray(result?.content)
      ? result.content
      : [];
  const text = blocks.map((block) => (block?.type === "text" ? String(block.text ?? "") : "")).join("\n");
  const summarized = summarize(text);
  if (summarized === null || summarized === undefined) return null;
  return {
    // 宿主契约把 additionalContexts 当批结果的一部分；重建 content 不能把它丢掉（对齐 glob 分支）。
    ...(decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {}),
    kind: "accept",
    content: [{ type: "text", text: `${flat(String(summarized.summary ?? ""))}` }],
  };
}
