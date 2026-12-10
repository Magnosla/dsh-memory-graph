// 关系类型的唯一出处。index.js 与 tools/relations.mjs 都 import 这里——
// 常量散成两份比函数散成两份更难发现：改了这边忘了那边，只会在某次写入时静默放行一个未知类型。
// 2026-12-10（P6）：只导出能力，不导出这张表——消费方用 isLinkType()/linkTypes()/isManualLinkType()。
const LINK_TYPES = ["supports", "contradicts", "derived_from", "related_to"];

/** 是不是已知的手工关系类型（supersedes 不在表内，它由 memory_write 自动产生）。 */
export function isLinkType(type) {
  return LINK_TYPES.includes(type);
}

/**
 * 手工可连的关系类型（JSON Schema 的 enum 用它）。supersedes 只能由 memory_write 的
 * supersedes/replaces 产生，不在这一组里——2026-12-10（E-04）：原先这份排除在四处各写一遍。
 * 返回副本：调用方拿到的是 schema 的 enum，别让它改到唯一出处。
 */
export function linkTypes() {
  return [...LINK_TYPES];
}

/** 这个类型是否允许 memory_link / memory_unlink 手工建（supersedes 不算）。 */
export function isManualLinkType(type) {
  return isLinkType(type);
}

/** 这条边是不是取代链：supersedes 的存储（replaces 字段 + 边）与关系是两套读法，判据只留这一份。 */
export function isSupersedes(edge) {
  return String(edge?.type ?? "") === "supersedes";
}

/** 展开时的排序：反证优先于支持，支持优先于推导，"相关"最虚放在后面，被取代的旧版本垫底。
 *  2026-12-10（P5）：只导出 rank 能力——消费方用 linkRank(type)，别 import 这张表。 */
const LINK_ORDER = { contradicts: 0, supports: 1, derived_from: 2, related_to: 3, supersedes: 4 };

/** 关系类型的展开排序名次；未知类型兜底 9（排最后）。 */
export function linkRank(type) {
  return LINK_ORDER[type] ?? 9;
}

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
