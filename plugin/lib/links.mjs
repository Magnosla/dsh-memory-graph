// 关系类型的唯一出处。index.js 与 tools/relations.mjs 都 import 这里——
// 常量散成两份比函数散成两份更难发现：改了这边忘了那边，只会在某次写入时静默放行一个未知类型。
export const LINK_TYPES = ["supports", "contradicts", "derived_from", "related_to"];

/** 展开时的排序：反证优先于支持，支持优先于推导，"相关"最虚放在后面，被取代的旧版本垫底。 */
export const LINK_ORDER = { contradicts: 0, supports: 1, derived_from: 2, related_to: 3, supersedes: 4 };

/**
 * 关系端点必须落在活结论上（2026-12-04 审计·批 3）：连到已归档＝死纤维，连到被取代＝连了个过时的结论。
 * 工具路径（domains/relations.mjs）与提交层（organs/ledger.mjs，含 STALE 重放）共用这一份判据——
 * 以前域里查过、重放不再查，别的会话在这期间归档目标就会漏出一条死边。
 * 返回不可连的原因；null 表示合格。
 */
export function linkEndpointProblem(node) {
  if (node === undefined) return "不存在";
  if (node.status === "active") return null;
  return node.status === "superseded" ? "已被取代" : "已归档";
}
