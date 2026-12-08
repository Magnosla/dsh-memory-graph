// graph-check：账本的盘上不变量检查（只读）。为什么值得硬查：id/key 空、kind 非法、
// supersedes 混进关系，都不会让工具报错——召回只是安静地错。
// 白名单：与「谁可以写 graph.json」一起用，见 tests/suites/policy-selftest.mjs。

import { NODE_KINDS, REVISION_KINDS, STATUSES } from "./node-tables.mjs";
import { LINK_TYPES } from "./links.mjs";
import { keyIndex } from "./model.mjs";
import { SCOPE_RE } from "./scope.mjs";
// id 只有一种格式（2026-11-24 迁移后）：m_ + uuid。旧的 m_+8 位十六进制已全部换掉。
export const ID_FORMAT = /^m_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 记忆 id 的唯一判据：graph-check 与 memory_cite 共用（2026-12-05；cite 原先用自己的宽松正则）。 */
export function isMemoryId(value) {
  return typeof value === "string" && ID_FORMAT.test(value);
}

const isText = (value) => typeof value === "string" && value.trim() !== "";

// supersedes 的存储是双份：节点字段 replaces 是权威指针，edges[] 里那条 type=supersedes
// 记的是 revision（compact/keep），读路径一律把它过滤掉。所以这里不禁止它，
// 只查两件事：目标必须与 replaces 一致、kind 必须是 compact|keep。
// 旧账：11-07 迁移前的节点只有边、没有 replaces，按日期豁免。
export const LEGACY_SUPERSEDES_BEFORE = "2026-11-08";


/**
 * 单个节点的检查（写路径用）：只报这个节点自身的问题，不报跨节点的重复/悬空。
 * 复用 validateGraph 同一份规则——两处各写一遍必然漂（2026-12-02）。
 */
export function validateNode(node, at = "node") {
  return validateGraph({ version: 1, nodes: [node] })
    .filter((line) => !line.includes("指向不存在的 id"))
    .map((line) => line.replace(/^nodes\[0\]/, at));
}

export function validateGraph(graph) {
  const problems = [];
  if (!graph || typeof graph !== "object" || Array.isArray(graph)) return ["顶层不是对象"];
  if (graph.version !== 1) problems.push(`version 是 ${JSON.stringify(graph.version)}，应为 1`);
  if (!Array.isArray(graph.nodes)) return [...problems, "nodes 不是数组"];
  const ids = new Set();
  const activeByKey = new Map();
  for (const [index, node] of graph.nodes.entries()) {
    const at = `nodes[${index}]`;
    if (!node || typeof node !== "object") { problems.push(`${at} 不是对象`); continue; }
    // ts 必须先过 canon 再判年代：以前用字符串比较，任何垃圾串（含空串）都排在 2026-11-08 之前，
    // 自动获得 legacy 豁免（2026-12-02）。
    const tsOk = isText(node.ts) && !Number.isNaN(Date.parse(node.ts));
    if (!tsOk) problems.push(`${at}（${node.id ?? "?"}）的 ts 不是可解析的时间：${JSON.stringify(node.ts)}`);
    const legacy = tsOk && node.ts < LEGACY_SUPERSEDES_BEFORE;
    if (!isText(node.id)) problems.push(`${at} 的 id 为空`);
    else if (ids.has(node.id)) problems.push(`${at} 的 id 重复：${node.id}`);
    else {
      if (!ID_FORMAT.test(node.id)) problems.push(`${at} 的 id=${node.id} 不是 m_+uuid`);
      ids.add(node.id);
    }
    if (!isText(node.key)) problems.push(`${at}（${node.id ?? "?"}）的 key 为空`);
    // 2026-12-08（E3 后半）：载入期 trim 之后仍不合形状的 scope 要报出来——否则它只会「安静地搜不到」。
    if (!SCOPE_RE.test(String(node.scope ?? ""))) {
      problems.push(`${at}（${node.id ?? "?"}）的 scope 形状不对：${JSON.stringify(node.scope ?? null)}`);
    }
    if (node.status === "active" && isText(node.key)) {
      // 同 scope 同 canon key 只能有一个 active：写端会拒，盘上没人验过（2026-12-02）。
      // 槽位走 lib/model.mjs 的唯一 keyIndex（2026-12-05：原先在这里手拼 scope\0normKey，与写端口径分家）。
      const slot = keyIndex(node.scope, node.key);
      if (activeByKey.has(slot)) problems.push(`${at}（${node.id ?? "?"}）与 ${activeByKey.get(slot)} 同 key 且都 active`);
      else activeByKey.set(slot, node.id);
    }
    if (!isText(node.summary)) problems.push(`${at}（${node.id ?? "?"}）的 summary 为空`);
    if (node.kind !== undefined && !NODE_KINDS.includes(node.kind)) {
      problems.push(`${at}（${node.id ?? "?"}）的 kind=${JSON.stringify(node.kind)} 不在四类内`);
    }
    if (node.status !== undefined && !STATUSES.includes(node.status)) {
      problems.push(`${at}（${node.id ?? "?"}）的 status=${JSON.stringify(node.status)} 非法`);
    }
    if (node.area !== undefined && (!Array.isArray(node.area) || node.area.some((a) => !isText(a)))) {
      problems.push(`${at}（${node.id ?? "?"}）的 area 不是字符串数组`);
    }
    // 2026-12-04 审计（批 5）：edges 非数组时原先在 .entries() 上抛 TypeError（area 有检查它没有）。
    if (node.edges !== undefined && !Array.isArray(node.edges)) {
      problems.push(`${at}（${node.id ?? "?"}）的 edges 不是数组`);
      continue;
    }
    for (const [edgeIndex, edge] of (node.edges ?? []).entries()) {
      const where = `${at}（${node.id ?? "?"}）.edges[${edgeIndex}]`;
      if (!edge || !isText(edge.to)) problems.push(`${where} 的 to 为空`);
      // 自指边：展开会打转，链也会成环（2026-12-02）。
      if (edge?.to === node.id) problems.push(`${where} 指向自己`);
      // 同一条 (to,type) 出现两次：展开与计数都会虚高（2026-12-02）。
      const twins = (node.edges ?? []).filter((other) => other?.to === edge?.to && other?.type === edge?.type);
      if (twins.length > 1 && (node.edges ?? []).indexOf(edge) === edgeIndex) {
        problems.push(`${where} 与同节点的另一条边重复（to=${edge?.to} type=${edge?.type}）`);
      }
      if (edge?.type === "supersedes") {
        if (!REVISION_KINDS.includes(edge.kind)) {
          problems.push(`${where} 的 revision=${JSON.stringify(edge.kind)} 应在 compact|keep 内`);
        }
        if (!legacy && node.replaces !== edge.to) {
          problems.push(`${where} 指向 ${edge.to}，与 replaces=${JSON.stringify(node.replaces)} 不一致`);
        }
        continue;
      }
      if (!LINK_TYPES.includes(edge?.type)) {
        problems.push(`${where} 的 type=${JSON.stringify(edge?.type)} 不在四种关系内`);
      }
    }
  }
  // 断边也在这里查：关系指向一个不存在的节点时，召回与展开都只是安静地少一条。
  for (const node of graph.nodes) {
    for (const [edgeIndex, edge] of (Array.isArray(node?.edges) ? node.edges : []).entries()) {
      if (isText(edge?.to) && !ids.has(edge.to)) {
        problems.push(`nodes（${node.id ?? "?"}）.edges[${edgeIndex}] 指向不存在的 id：${edge.to}`);
      }
    }
    if (isText(node.replaces) && !ids.has(node.replaces)) {
      problems.push(`${node.id ?? "?"} 的 replaces 指向不存在的 id：${node.replaces}`);
    }
  }
  return problems;
}

/**
 * 取代链的四种坏形状（2026-12-02，N-4）：自指、成环、replaces 指向仍 active、同一 id 多个继任者。
 * **故意不进 validateGraph**：migrate 用 strict 序列化，检查器一报问题它就整份不写（上一轮实测
 * 直接 ENOENT）。所以这条只挂在加载期 healthLine 上——报事实，不拦写。
 */
export function successionProblems(graph) {
  const problems = [];
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const byId = new Map(nodes.filter((node) => isText(node?.id)).map((node) => [node.id, node]));
  const replacedBy = new Map();
  for (const node of nodes) {
    if (!isText(node?.replaces)) continue;
    if (node.replaces === node.id) problems.push(`${node.id} 的 replaces 指向自己`);
    const holders = replacedBy.get(node.replaces) ?? [];
    holders.push(node.id ?? "?");
    replacedBy.set(node.replaces, holders);
  }
  for (const [target, holders] of replacedBy) {
    if (holders.length > 1) problems.push(`${holders.length} 个节点都 replaces ${target}（应只有一个继任者）：${holders.join("、")}`);
    const successor = byId.get(target);
    if (successor !== undefined && successor.status === "active") {
      problems.push(`${holders[0]} 的 replaces 指向仍 active 的 ${target}（被取代的应是 superseded/archived）`);
    }
  }
  for (const node of nodes) {
    if (!isText(node?.id)) continue;
    const trail = new Set([node.id]);
    let cursor = isText(node.replaces) ? byId.get(node.replaces) : undefined;
    while (cursor !== undefined) {
      if (trail.has(cursor.id)) {
        problems.push(`取代链成环：${node.id} → … → ${cursor.id}`);
        break;
      }
      trail.add(cursor.id);
      cursor = isText(cursor.replaces) ? byId.get(cursor.replaces) : undefined;
    }
  }
  return problems;
}
