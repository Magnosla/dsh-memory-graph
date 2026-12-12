// node-tables：枚举取值域单源（node kind / provenance / 取代方式）。
// 为什么单独成文件：写入校验（器官 + 工具 schema）与盘上校验（graph-check）必须用同一份表——
// 两份各自维护时，"加一个 kind"会只改一处，另一处静默拒绝或漏检（2026-11-20 收口）。
export const PROVENANCES = ["user", "user_confirmed", "inferred", "doc"];
// 来源的派生值：省略 provenance 时按 inferred 记；区定义等文档来源写 doc。
// 2026-12-12（C13）：默认值与「推断」角色原先在 5 处各写一遍，现从这里取。
const INFERRED_PROVENANCE = PROVENANCES[2];
export const DEFAULT_PROVENANCE = INFERRED_PROVENANCE;
export const DOC_PROVENANCE = PROVENANCES[3];

/** 是不是「推断」来源：渲染标〔推断·未核实〕、打分降权只对这一个值。 */
export function isInferredProvenance(value) {
  return value === INFERRED_PROVENANCE;
}
// 取代方式（revision）：compact=旧版折叠（读时正文留空），keep=旧版保留可读。
// 2026-12-12（C12）：memory_write 的 revision 参数与盘上 supersedes 边的 kind 是同一个取值域；
// 顺序即定义：REVISIONS[1] 是省略 revision 时的默认。消费方别 import 这张表，用 isRevision()。
export const REVISIONS = ["compact", "keep"];
/** 省略 revision 时的默认：keep（旧版保留可读）。 */
export const DEFAULT_REVISION = REVISIONS[1];
/** graph-check 的消费名：盘上 supersedes 边的 kind 走同一个取值域，从单源派生。 */
export const REVISION_KINDS = REVISIONS;

/** 是不是合法的取代方式（memory_write 的 revision / 盘上 supersedes 边的 kind）。 */
export function isRevision(value) {
  return REVISIONS.includes(value);
}

/** 旧版是否被整体折叠：只有 compact 折叠正文，keep 保留可读。 */
export function isCompactRevision(value) {
  return value === REVISIONS[0];
}

// 检验结论（memory_test.verdict）：held=站住；broken / merged / retired 均归档退出召回。
// 2026-12-12（C13）：schema、intake 与 ledger 的校验链原各写一份全集，现收成一份。
export const VERDICTS = ["held", "broken", "merged", "retired"];

/** 是不是合法的检验结论（memory_test.verdict / op 的 test 分支）。 */
export function isVerdict(value) {
  return VERDICTS.includes(value);
}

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
// 2026-12-12：值域与转移表都收在这里；消费方用 isStatus()/ACTIVE 等常量，不写状态字面量。
export const STATUSES = ["active", "superseded", "archived"];

/** 三态取值名：单源的具名常量（消费方 import 这些，不写魔法索引/字面量）。 */
export const ACTIVE = STATUSES[0];
export const SUPERSEDED = STATUSES[1];
export const ARCHIVED = STATUSES[2];

// 三态转移白名单（2026-12-07）：工具面只走得到 archived→active（restore），但 migrate / CLI
// 能直发 status——在器官这里拒绝非法转移，别让被取代的条目借 status 复活。
const STATUS_TRANSITIONS = {
  [ACTIVE]: [SUPERSEDED, ARCHIVED],
  [ARCHIVED]: [ACTIVE],
  [SUPERSEDED]: [ARCHIVED],
};

/** 状态转移是否合法（from → to）。 */
export function canTransition(from, to) {
  return (STATUS_TRANSITIONS[from] ?? []).includes(to);
}

/** 是不是合法的节点状态。 */
export function isStatus(value) {
  return STATUSES.includes(value);
}
