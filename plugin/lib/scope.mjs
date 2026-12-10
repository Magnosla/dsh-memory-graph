// scope：作用域形状的唯一出处（global 与 project:<名>）。
//
// 为什么单独成文件：intake 的写入口与 recall 的读入口原先各写一条正则；放松任意一处，
// 另一处立刻半开——写入接受、检索报“形状不对”，或写入造出一个检索端永远不存在的 scope。
// 默认值由调用方给：写入缺省 global；检索缺省表示“不限定”。
//
// 拥有：SCOPE_RE、scopeProblems 的形状/长度判据与 scopeKeyOf 的 trim。
// 不拥有：领域默认值、入口话术（写入与检索不同，由调用方给）、scope 的可见性。
// 依赖：lib/limits.mjs 的 SCOPE_MAX。纯函数。
import { SCOPE_MAX } from "./limits.mjs";

// 2026-12-10（P6）：形状正则只在本文件用，删导出（0 生产消费者）。
const SCOPE_RE = /^(?:global|project:\S+)$/;

function shapeMessage(raw) {
  return `scope 形状不对：${JSON.stringify(raw)}；应是 global 或 project:<名字>（不带空格）。`;
}

/**
 * scope 的域：形状 + 长度；返回问题清单（空数组 = 合规）。
 * 2026-12-10（EN-5）：scope 曾是三类身份里唯一无上限的（key ≤40、区名 ≤40）；`project:` 后的
 * 任意长串会直接进索引与结果行。判据只此一处：graph-check 判盘上值，scopeKeyOf 判写/检索入口。
 * 不在这里 trim：入口先 trim 再判；盘上的 `" global "` 仍是形状错（载入期已 trim，盘上不该有）。
 * 2026-12-10（变异查因 M127）：形状判据只在这里测一次；入口要自己的话术就传 shapeMessage，
 * 不再在外面用 SCOPE_RE 再测一遍（那层会被这里兜住，永远测不到）。
 */
export function scopeProblems(raw, { shapeMessage: custom } = {}) {
  const text = String(raw ?? "");
  if (!SCOPE_RE.test(text)) return [custom ?? shapeMessage(raw)];
  const length = [...text].length;
  if (length > SCOPE_MAX) {
    const project = text.startsWith("project:") ? text.slice("project:".length) : "";
    return [
      `scope 不能超过 ${SCOPE_MAX} 字（含 project: 前缀）；收到 ${length} 字` +
        (project === "" ? "" : `（project: 后的名字 ${[...project].length} 字）`) +
        "。",
    ];
  }
  return [];
}

/**
 * 原始 scope → 规范键；空串/非字符串按调用方语义（defaultGlobal=true 时写入口落 global）。
 * message 由调用方给（同一个判据，写入与检索的话术不同），只覆盖形状错误；长度错误要带上限与
 * 实收长度，不被入口话术盖掉。
 */
export function scopeKeyOf(raw, { defaultGlobal = false, message } = {}) {
  if (typeof raw !== "string") return defaultGlobal ? "global" : undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return defaultGlobal ? "global" : undefined;
  // 形状与长度都从 scopeProblems 这一处判；入口话术（message）只覆盖形状错误。
  const problem = scopeProblems(trimmed, { shapeMessage: message })[0];
  if (problem !== undefined) throw new Error(problem);
  return trimmed;
}
