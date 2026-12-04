// node-tables：节点字段的取值域（kind / provenance / revision）。
// 为什么单独成文件：写入校验（器官 + 工具 schema）与盘上校验（graph-check）必须用同一份表——
// 两份各自维护时，"加一个 kind"会只改一处，另一处静默拒绝或漏检（2026-11-20 收口）。
export const NODE_KINDS = ["decision", "lesson", "fact", "thread"];
export const PROVENANCES = ["user", "user_confirmed", "inferred", "doc"];
export const REVISION_KINDS = ["compact", "keep"];
// 节点三态：ledger 校验、migrate 归一、召回过滤都读这里（2026-11-30 收口：原来两处各写一份 Set）。
export const STATUSES = ["active", "superseded", "archived"];
