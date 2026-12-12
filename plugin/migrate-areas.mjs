#!/usr/bin/env node
// 一次性迁移：把「独立区表」改成「图上的投影」。
//
// 输入：data/memory/graph.json（节点 + 旧的 areas.defs/removed）与 data/memory/areas.json（种子文件）。
// 输出：同样的 graph.json，其中每个区是一个 kind=area 节点：
//   - areas.json 的 8 个区 + graph.areas.defs 的区 → active 的 kind=area 节点；
//   - layer:public → recallable:true，layer:special → recallable:false；
//   - graph.areas.removed 里的区 → 归档（archived）的 kind=area 节点；
//   - 节点上的 area 数组原样不动；graph.json 不再写 areas 段；areas.json 删除。
//
// 幂等：重跑只按同名区节点更新字段，不重复建；已是投影模型时输出「未改动」。
// 先备份：graph.json → graph.json.pre-area-projection-<时间戳>（areas.json 同样留一份再删）。
//
// 用法：
//   node migrate-areas.mjs --root <记忆目录>           只统计，不写（默认指向现场库）
//   node migrate-areas.mjs --root <副本目录> --apply   真写（30 秒内刚写过的图需要 --force）
//
// --root 是「含 graph.json 的目录」（与 migrate.mjs 同口径：默认 MEMORY_DIR）。
import { copyFileSync, existsSync, rmSync, statSync } from "./lib/fs-kernel.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { replaceText } from "./lib/atomic.mjs";
import { serializeGraph } from "./lib/graph-file.mjs";
import { validateGraph } from "./lib/graph-check.mjs";
import { areaNodeOf, isAreaNode, normalizeAreaName } from "./lib/area-table.mjs";
import { ACTIVE, ARCHIVED } from "./lib/node-tables.mjs";
import { MEMORY_DIR, graphFilePath } from "./lib/paths.mjs";
import { readJson } from "./lib/text-io.mjs";

/** 一个区在 active 知识节点里的成员数（不含区定义节点）。 */
export function memberCounts(nodes) {
  const counts = {};
  for (const node of nodes) {
    if (isAreaNode(node) || node.status !== ACTIVE) continue;
    for (const id of Array.isArray(node.area) ? node.area : []) {
      const name = normalizeAreaName(id);
      if (name !== "") counts[name] = (counts[name] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * 纯迁移（不碰磁盘）：返回新的节点数组与差异清单。
 * nodes 会被浅拷贝；已有的区节点按对象原地改字段，不会重复建同名节点。
 */
export function planAreaMigration({ nodes, areas, manifest, now = () => new Date().toISOString(), newId = () => `m_${randomUUID()}` }) {
  const list = Array.isArray(nodes) ? nodes.map((node) => (node !== null && typeof node === "object" ? { ...node } : node)) : [];
  const areaByKey = new Map();
  for (const node of list) {
    if (!isAreaNode(node)) continue;
    const name = normalizeAreaName(node.key);
    if (name !== "" && !areaByKey.has(name)) areaByKey.set(name, node);
  }
  const added = [];
  const updated = [];
  const archived = [];
  const upsert = ({ key, desc = "", recallable = false, keywords = [], status = ACTIVE }) => {
    const name = normalizeAreaName(key);
    if (name === "") return;
    const next = {
      desc: String(desc ?? "").trim(),
      recallable: recallable === true,
      keywords: Array.isArray(keywords) ? keywords.map(String) : [],
      status,
    };
    const existing = areaByKey.get(name);
    if (existing === undefined) {
      const node = areaNodeOf({ id: newId(), key: name, ...next, ts: now() });
      list.push(node);
      areaByKey.set(name, node);
      added.push(name);
      return;
    }
    const changed =
      existing.desc !== next.desc ||
      existing.recallable !== next.recallable ||
      JSON.stringify(existing.keywords ?? []) !== JSON.stringify(next.keywords) ||
      existing.status !== next.status;
    if (!changed) return;
    existing.desc = next.desc;
    existing.recallable = next.recallable;
    existing.keywords = next.keywords;
    existing.status = next.status;
    if (status === ARCHIVED) archived.push(name);
    else updated.push(name);
  };

  // 1) areas.json 种子（8 个）：layer 是旧二分，映射成 recallable。
  for (const entry of Array.isArray(manifest?.areas) ? manifest.areas : []) {
    if (typeof entry?.id !== "string") continue;
    upsert({
      key: entry.id,
      desc: entry.desc,
      recallable: entry.layer === "public",
      keywords: entry.keywords,
    });
  }
  // 2) graph.areas.defs（生长区）：同名字段一并并进同一个区节点。
  const defs = areas?.defs;
  if (defs !== null && typeof defs === "object" && !Array.isArray(defs)) {
    for (const [id, def] of Object.entries(defs)) {
      upsert({
        key: id,
        desc: def?.desc,
        recallable: def?.layer === "public",
        keywords: def?.keywords,
      });
    }
  }
  // 3) graph.areas.removed（已移除的区）：落成归档的 areaDef，历史还读得出来。
  for (const id of Array.isArray(areas?.removed) ? areas.removed : []) {
    if (typeof id !== "string") continue;
    const name = normalizeAreaName(id);
    if (name === "") continue;
    const existing = areaByKey.get(name);
    if (existing !== undefined && existing.status === ARCHIVED) continue;
    upsert({ key: name, desc: "", recallable: false, keywords: [], status: ARCHIVED });
  }

  return { nodes: list, added, updated, archived };
}

function parseArgs(argv) {
  const apply = argv.includes("--apply");
  const force = argv.includes("--force");
  const rootEq = argv.find((arg) => arg.startsWith("--root="));
  const rootAt = argv.indexOf("--root");
  let root = MEMORY_DIR;
  if (rootEq !== undefined) {
    if (rootEq.length <= "--root=".length) throw new Error("--root= 缺目录");
    root = rootEq.slice("--root=".length);
  } else if (rootAt >= 0) {
    const value = argv[rootAt + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("--root 缺目录");
    root = value;
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      i += 1;
      continue;
    }
    if (arg === "--apply" || arg === "--force" || arg.startsWith("--root=")) continue;
    throw new Error(`未知参数：${arg}（可用：--apply --force --root <目录>）`);
  }
  return { apply, force, root: resolve(String(root)) };
}

if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(2);
  }
  const { apply, force, root } = options;
  const graphPath = graphFilePath(root);
  const seedPath = join(root, "areas.json");
  if (!existsSync(graphPath)) {
    console.error(`读不到图：${graphPath}。改过数据目录就把 --root 指过去。`);
    process.exit(1);
  }
  let graph;
  try {
    graph = readJson(graphPath);
  } catch (error) {
    console.error(`graph.json 解析失败：${String(error?.message ?? error)}`);
    process.exit(1);
  }
  let manifest = null;
  try {
    manifest = readJson(seedPath);
  } catch {
    // 已迁移过的库没有 areas.json：正常，按图里的区节点重算（幂等）。
  }
  const plan = planAreaMigration({ nodes: graph.nodes, areas: graph.areas, manifest });
  const problems = validateGraph({ version: 1, nodes: plan.nodes });
  const before = memberCounts(graph.nodes);
  const after = memberCounts(plan.nodes);
  const areaCount = plan.nodes.filter((node) => isAreaNode(node) && node.status === ACTIVE).length;
  const archivedCount = plan.nodes.filter((node) => isAreaNode(node) && node.status === ARCHIVED).length;
  const unfiled = (nodes) => nodes.filter((node) => !isAreaNode(node) && node.status === ACTIVE && (node.area ?? []).length === 0).length;

  const summary = {
    root,
    区数: areaCount,
    来源: {
      种子: Array.isArray(manifest?.areas) ? manifest.areas.length : 0,
      生长: graph.areas?.defs !== null && typeof graph.areas?.defs === "object" ? Object.keys(graph.areas.defs).length : 0,
      归档: Array.isArray(graph.areas?.removed) ? graph.areas.removed.length : 0,
    },
    归档的区: archivedCount,
    新增: plan.added,
    更新: plan.updated,
    本次归档: plan.archived,
    成员数前: before,
    成员数后: after,
    未分区: { 前: unfiled(graph.nodes), 后: unfiled(plan.nodes) },
    未改动: plan.added.length + plan.updated.length + plan.archived.length === 0,
    ...(problems.length > 0 ? { 图不合法: problems.slice(0, 5) } : {}),
  };
  console.log(JSON.stringify(summary, null, 2));

  // 自检：成员数必须逐一相等（迁移只加区定义节点，不该动任何节点的 area）。
  const mismatches = Object.keys(before).filter((id) => (before[id] ?? 0) !== (after[id] ?? 0));
  if (mismatches.length > 0) {
    console.error(`自检失败：区成员数变了（${mismatches.join("、")}）。未写入任何文件。`);
    process.exit(1);
  }
  if (problems.length > 0) {
    console.error(`自检失败：迁移结果不满足盘上不变量 ${problems.length} 条。未写入任何文件。`);
    process.exit(1);
  }
  if (!apply) {
    console.log("\n（dry-run：没写任何文件；确认后加 --apply）");
    process.exit(0);
  }
  if (plan.added.length + plan.updated.length + plan.archived.length === 0) {
    // 图已经是投影模型：若种子文件还在（上一次删失败/只跑了 dry-run），补完删除这一步。
    if (existsSync(seedPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const seedBackup = `${seedPath}.pre-area-projection-${stamp}`;
      copyFileSync(seedPath, seedBackup);
      rmSync(seedPath, { force: true });
      console.log(`已是投影模型：图未改动；areas.json 已备份到 ${seedBackup} 并删除。`);
    } else {
      console.log("已是投影模型：没有改动。");
    }
    process.exit(0);
  }
  if (!force) {
    const ageMs = Date.now() - statSync(graphPath).mtimeMs;
    if (ageMs < 30_000) {
      console.error(
        `\n拒绝写：${graphPath} 在 ${Math.round(ageMs / 1000)} 秒前刚被写过（插件每回合会 flush）。等会话闲下来再重跑，或加 --force。`,
      );
      process.exit(1);
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const graphBackup = `${graphPath}.pre-area-projection-${stamp}`;
  copyFileSync(graphPath, graphBackup);
  const seedBackup = existsSync(seedPath) ? `${seedPath}.pre-area-projection-${stamp}` : "";
  if (seedBackup !== "") copyFileSync(seedPath, seedBackup);
  try {
    // PS-7（2026-12-10）：投影产物整份派生，走整份替换的唯一实现（写前现取 sha 与自己比不是代际校验）。
    replaceText(graphPath, serializeGraph({ nodes: plan.nodes, savedAt: new Date().toISOString() }));
  } catch (error) {
    console.error(`\n没写 graph.json：${String(error?.message ?? error)}（备份在 ${graphBackup}）`);
    process.exit(1);
  }
  // 只有图成功写出去之后才删种子文件：写失败时旧文件还在，可回滚。
  if (existsSync(seedPath)) rmSync(seedPath, { force: true });
  console.log(
    `\n已写出 ${graphPath}（${plan.nodes.length} 个节点，其中区定义 ${areaCount + archivedCount} 个）。` +
      `备份：${graphBackup}${seedBackup ? `、${seedBackup}` : ""}。areas.json ${existsSync(seedPath) ? "仍在（删除失败？）" : "已删除"}。`,
  );
}
