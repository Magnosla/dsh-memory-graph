// node-tables：节点字段的取值域（kind / provenance / revision）。
// 为什么单独成文件：写入校验（器官 + 工具 schema）与盘上校验（graph-check）必须用同一份表——
// 两份各自维护时，"加一个 kind"会只改一处，另一处静默拒绝或漏检（2026-11-20 收口）。
export const PROVENANCES = ["user", "user_confirmed", "inferred", "doc"];
export const REVISION_KINDS = ["compact", "keep"];
// 知识节点的 kind；区定义节点是另一个 kind（lib/area-table.mjs 的 AREA_KIND，由 isAreaNode 判）。
// 2026-12-10（P6）：只导出能力——消费方用 isNodeKind()，别 import 这张表。
const NODE_KINDS = ["decision", "lesson", "fact", "thread"];

/** 是不是知识节点的 kind（不含区定义 kind）。 */
export function isNodeKind(kind) {
  return NODE_KINDS.includes(kind);
}

/** 名单副本（schema enum 等需要枚举时用）。 */
export function nodeKinds() {
  return [...NODE_KINDS];
}
// 节点三态：ledger 校验、migrate 归一、召回过滤都读这里（2026-11-30 收口：原来两处各写一份 Set）。
// 2026-12-10（P5）：只导出能力——消费方用 isStatus(s)，别再 import 这张表自己建 Set。
const STATUSES = ["active", "superseded", "archived"];

/** 是不是合法的节点状态。 */
export function isStatus(value) {
  return STATUSES.includes(value);
}
