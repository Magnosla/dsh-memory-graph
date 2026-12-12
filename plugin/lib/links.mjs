// 关系类型的唯一出处。index.js 与 tools/relations.mjs 都 import 这里——
// 常量散成两份比函数散成两份更难发现：改了这边忘了那边，只会在某次写入时静默放行一个未知类型。
// 2026-12-10（P6）：只导出能力，不导出这张表——消费方用 isLinkType()/linkTypes()/isManualLinkType()。
import { isAreaNode } from "./area-table.mjs";
import { ACTIVE, SUPERSEDED } from "./node-tables.mjs";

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

/** 省略 type 时的默认：related_to（最虚的一档，不会把缺省关系说成证据）。 */
export function defaultLinkType() {
  return LINK_TYPES[3];
}

/** 这个类型是否允许 memory_link / memory_unlink 手工建（supersedes 不算）。 */
export function isManualLinkType(type) {
  return isLinkType(type);
}

/** 这条边是不是取代链：supersedes 的存储（replaces 字段 + 边）与关系是两套读法，判据只留这一份。 */
const SUPERSEDES_TYPE = "supersedes";

export function isSupersedes(edge) {
  return String(edge?.type ?? "") === SUPERSEDES_TYPE;
}

/** 展开时的排序：反证优先于支持，支持优先于推导，"相关"最虚放在后面，被取代的旧版本垫底。
 *  2026-12-10（P5）：只导出 rank 能力——消费方用 linkRank(type)，别 import 这张表。
 *  2026-12-12（C13）：成员从 LINK_TYPES 取，不手抄四个类型名。 */
const LINK_ORDER = [LINK_TYPES[1], LINK_TYPES[0], LINK_TYPES[2], LINK_TYPES[3], SUPERSEDES_TYPE];

/** 关系类型的展开排序名次；未知类型兜底 9（排最后）。 */
export function linkRank(type) {
  const rank = LINK_ORDER.indexOf(type);
  return rank < 0 ? 9 : rank;
}

/**
 * 关系端点必须落在活结论上（2026-12-04 审计·批 3）：连到已归档＝死纤维，连到被取代＝连了个过时的结论。
 * 工具路径（domains/relations.mjs）与提交层（organs/ledger.mjs，含 STALE 重放）共用这一份判据——
 * 以前域里查过、重放不再查，别的会话在这期间归档目标就会漏出一条死边。
 * 返回不可连的原因；null 表示合格。
 */
export function linkEndpointProblem(node) {
  if (node === undefined) return "不存在";
  // 2026-12-12（A3）：区定义不是记忆，不能当关系端点——否则渲染把区名当记忆标题、召回 links
  // 计数虚高、similar 把区 id 当「已连」。判据只此一份，域层与器官层共用。
  if (isAreaNode(node)) return "区定义";
  if (node.status === ACTIVE) return null;
  return node.status === SUPERSEDED ? "已被取代" : "已归档";
}

// 边计划（planEdgeChange 的返回值）四值单源：keep / update / create / drop。
// 2026-12-12（C12）：这张表放在生产者这里；它与取代方式 revision 的 compact / keep 是两套枚举，
// 只是 "keep" 撞词——形态判定走 isPlanKind() / isPlanKeep()。
const PLAN_KINDS = ["keep", "update", "create", "drop"];
const [PLAN_KEEP, PLAN_UPDATE, PLAN_CREATE, PLAN_DROP] = PLAN_KINDS;

/** 是不是边计划的 kind（planEdgeChange 的返回值取值域）。 */
export function isPlanKind(value) {
  return PLAN_KINDS.includes(value);
}

/** 边计划是否「保持原边不动」（已有边 + 无新 note 的那个分支）。 */
export function isPlanKeep(value) {
  return value === PLAN_KEEP;
}

/** 边计划是否「覆盖已有边的说明」（已有边 + 新 note）。 */
export function isPlanUpdate(value) {
  return value === PLAN_UPDATE;
}

/** 边计划是否「拒绝新建」（新边 + 无 note，域里进 rejected）。 */
export function isPlanDrop(value) {
  return value === PLAN_DROP;
}

/**
 * 一次 link 对着「已有边 / 新边 + 这次带不带 note」的唯一定夺（A6，2026-12-11）。
 *   已有边 + 新 note = update（覆盖原说明）；已有边 + 无 note = keep（幂等）；
 *   新边 + note = create；新边 + 无 note = drop（域里进 rejected，器官拒绝整批）。
 * 返回的 note 是要写入的值（keep 时是原说明）。域与器官都走这一份，不再各自写 `!edge.note`。
 */
export function planEdgeChange(existingEdge, note) {
  const incoming = String(note ?? "").trim();
  if (existingEdge !== undefined) {
    return incoming.length > 0
      ? { kind: PLAN_UPDATE, note: incoming }
      : { kind: PLAN_KEEP, note: String(existingEdge?.note ?? "") };
  }
  return incoming.length > 0 ? { kind: PLAN_CREATE, note: incoming } : { kind: PLAN_DROP, note: "" };
}
