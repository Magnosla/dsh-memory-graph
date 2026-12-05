// 一次性快照脚本：把 graph.json 渲染成人类可读清单。派生物，不是真相。
// 用法： node _AI协作区\记忆系统\plugin\graph-report.mjs
import { readJson, readText, writeText } from "./lib/text-io.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGraph } from "./lib/graph-file.mjs";
import { MEMORY_DIR } from "./lib/paths.mjs";
import { posixPath } from "./lib/guard-path.mjs";

// 2026-12-05（低16）：入口兜底——一行诊断 + exit 1，别让未捕获异常吐一整段栈（也遮住真正的失败原因）。
process.on("uncaughtException", (error) => {
  console.error(`graph-report 失败：${error?.message ?? error}`);
  process.exit(1);
});

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = posixPath(process.argv[2] ?? MEMORY_DIR);
const G = `${ROOT}/graph.json`;
const SEED = `${ROOT}/areas.json`;
const OUT = posixPath(process.argv[3] ?? join(here, "..", "..", "tmp", "记忆图快照.md"));

const data = parseGraph(readText(G));
const nodes = new Map(data.nodes.map((node) => [String(node.id), node]));
const areaDefs = new Map(
  Object.entries(data.areas?.defs ?? {}).map(([id, def]) => [id, { ...def, id }]),
);
const areaRemoved = new Set((data.areas?.removed ?? []).map(String));
// 记录模型没有事件类型、没有归档文件：所有节点都在这一个 nodes 里。

const all = [...nodes.values()];
const byStatus = {};
const byKind = {};
const byScope = {};
for (const n of all) {
  byStatus[n.status ?? "(缺)"] = (byStatus[n.status ?? "(缺)"] ?? 0) + 1;
  byKind[n.kind ?? "(缺 kind)"] = (byKind[n.kind ?? "(缺 kind)"] ?? 0) + 1;
  byScope[n.scope ?? "(缺)"] = (byScope[n.scope ?? "(缺)"] ?? 0) + 1;
}

const kindOrder = { decision: 0, fact: 1, lesson: 2, thread: 3 };
const statusOrder = { active: 0, superseded: 1, archived: 2 };
const shown = all.slice().sort((a, b) => {
  const sa = statusOrder[a.status] ?? 9;
  const sb = statusOrder[b.status] ?? 9;
  if (sa !== sb) return sa - sb;
  const ka = kindOrder[a.kind] ?? 9;
  const kb = kindOrder[b.kind] ?? 9;
  if (ka !== kb) return ka - kb;
  return String(b.ts).localeCompare(String(a.ts));
});

function esc(s) {
  return String(s ?? "").replace(/\|/g, "\\|");
}
function d(ts) {
  if (!ts) return "—";
  const t = new Date(ts);
  if (Number.isNaN(t.getTime())) return "—";
  const p = (x) => String(x).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}

// 区表：种子 − 移除，再接上生长出来的。
let seedAreas = [];
let defaultPublic = [];
try {
  const manifest = readJson(SEED);
  seedAreas = Array.isArray(manifest.areas) ? manifest.areas : [];
  defaultPublic = Array.isArray(manifest.defaultPublic) ? manifest.defaultPublic.map(String) : [];
} catch {
  seedAreas = [];
}
const areaRows = new Map();
for (const entry of seedAreas) {
  if (typeof entry?.id !== "string") continue;
  areaRows.set(entry.id, { id: entry.id, layer: entry.layer === "special" ? "special" : "public", desc: String(entry.desc ?? ""), seed: true });
}
for (const def of areaDefs.values()) if (!areaRows.has(def.id)) areaRows.set(def.id, { ...def, seed: false });
for (const id of areaRemoved) areaRows.delete(id);
const areaList = [...areaRows.values()].sort((a, b) => (a.seed === b.seed ? a.id.localeCompare(b.id) : a.seed ? -1 : 1));

// 关系清单：知识关系与取代链分开。活性只看另一端是否 active（被取代也算断）。
const edges = [];
const chains = [];
for (const n of all) {
  for (const e of Array.isArray(n.edges) ? n.edges : []) {
    const type = String(e.type ?? "related_to");
    const target = nodes.get(String(e.to));
    const row = {
      from: n.id,
      fromKey: n.key,
      type,
      to: String(e.to),
      toKey: target?.key ?? "(不存在)",
      note: String(e.note ?? ""),
      targetStatus: target?.status ?? "(不存在)",
    };
    if (type === "supersedes") chains.push(row);
    else edges.push({ ...row, dead: target?.status !== "active" });
  }
}
const deadEdges = edges.filter((e) => e.dead).length;
// 度数：入边数按知识关系数；枢纽一眼看得出。
const inDegree = new Map();
for (const e of edges) inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
const degreeOf = (n) => (Array.isArray(n.edges) ? n.edges.filter((e) => String(e?.type) !== "supersedes").length : 0) + (inDegree.get(n.id) ?? 0);
const hubs = all
  .filter((n) => n.status === "active" && degreeOf(n) > 0)
  .sort((a, b) => degreeOf(b) - degreeOf(a))
  .slice(0, 5);
// 自检：每条取代链的旧端都应该是 superseded。不是，就说明写入时漏了 replaces（快照会骗人）。
const staleChains = chains.filter((c) => c.targetStatus !== "superseded");

const md = [];
md.push("# 记忆图快照（派生物）");
md.push("");
md.push(`> 由 \`graph.json\` 一次性渲染，生成时间 ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}。`);
md.push("> **真相唯一在 `记忆系统\\data\\memory\\graph.json`**；本文件可随时删除、随时重生成，不要手动编辑。");
md.push("");
md.push("## 一、文件完整性");
md.push("");
md.push("| 项 | 值 |");
md.push("|---|---|");
md.push(`| 节点数 | ${all.length} |`);
md.push(`| 状态分布 | ${Object.entries(byStatus).map(([k, v]) => `${k} ${v}`).join(" · ")} |`);
md.push(`| kind 分布 | ${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join(" · ")} |`);
md.push(`| scope 分布 | ${Object.entries(byScope).map(([k, v]) => `${k} ${v}`).join(" · ")} |`);
md.push(`| 关系 | ${edges.length} 条（活 ${edges.length - deadEdges} · 死 ${deadEdges}） |`);
md.push(`| 取代链 | ${chains.length} 条（` + "`supersedes` 不是关系：不参与遍历，也不计入上面的关系数） |");
if (staleChains.length > 0) {
  md.push(`| ⚠ 取代链自检 | ${staleChains.length} 条的旧端状态不是 superseded——写入时大概率漏了 \`node.replaces\`，本表的状态列不可信 |`);
}
md.push(`| 区 | ${areaList.length} 个（种子 ${areaList.filter((a) => a.seed).length} · 生长 ${areaList.filter((a) => !a.seed).length}） |`);
md.push("");

md.push("## 二、区（模块）");
md.push("");
md.push("| 区 | 层 | 来源 | 活块 | 说明 |");
md.push("|---|---|---|---|---|");
for (const area of areaList) {
  // 「活块」按手册的口径＝召回池里的 active；superseded 可读但不召回，不能算活。
  const live = all.filter((n) => Array.isArray(n.area) && n.area.includes(area.id) && n.status === "active").length;
  const total = all.filter((n) => Array.isArray(n.area) && n.area.includes(area.id)).length;
  const layerLabel = area.layer === "public" || (area.seed && defaultPublic.includes(area.id)) ? "公共" : "专项";
  md.push(`| ${esc(area.id)} | ${layerLabel} | ${area.seed ? "种子" : "生长"} | ${live}/${total} | ${esc(area.desc)} |`);
}
md.push("");
// 悬空区：块挂着已不存在的区 id
const known = new Set(areaList.map((a) => a.id));
const dangling = all.filter(
  (n) =>
    n.status !== "archived" &&
    n.status !== "superseded" &&
    // 2026-12-05（低16）：area 形状坏时先别崩——它不是数组就等于没有区，别让报告在 .some 上抛穿。
    Array.isArray(n.area) &&
    n.area.some((id) => !known.has(id)),
);
if (dangling.length > 0) {
  md.push(`**悬空区** ${dangling.length} 条（区没了但块还挂着，按未分区可见）：${dangling.map((n) => n.id).join("、")}`);
  md.push("");
}

const tableHead = () => {
  md.push("| # | 状态 | 区 | scope | kind | 标题（key） | 检验 | 来源 | 引用 | 未用 | 出边 | 入边 | 写入时间 | id |");
  md.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
};
const tableRows = (rows) => {
  rows.forEach((n, i) => {
    const uses = n.stats?.cite ?? 0;
    const misses = n.stats?.miss ?? 0;
    const test = n.kind === "lesson" ? (n.tested === true ? "已检验" : "未检验") : "—";
    const area = (Array.isArray(n.area) ? n.area : []).join("+") || "未分区";
    const outs = Array.isArray(n.edges) ? n.edges.filter((e) => String(e?.type) !== "supersedes").length : 0;
    md.push(
      `| ${i + 1} | ${esc(n.status)} | ${esc(area)} | ${esc(n.scope)} | ${esc(n.kind ?? "缺")} | ${esc(n.key)} | ${test} | ${esc(n.provenance ?? "—")} | ${uses} | ${misses} | ${outs} | ${inDegree.get(n.id) ?? 0} | ${d(n.ts)} | \`${n.id}\` |`,
    );
  });
};

const liveShown = shown.filter((n) => n.status === "active");
const historyShown = shown.filter((n) => n.status !== "active");
md.push(`## 三、现行块（active，${liveShown.length} 条）`);
md.push("");
tableHead();
tableRows(liveShown);
md.push("");
md.push(`## 四、留档块（superseded / archived，${historyShown.length} 条）`);
md.push("");
tableHead();
tableRows(historyShown);
md.push("");

md.push("## 五、关系（纤维）");
md.push("");
if (edges.length === 0) {
  md.push("（还没有知识关系。`memory_link(from, to, type, note)` 建边。）");
} else {
  md.push("| 起点 | 类型 | 终点 | 状态 | 说明 |");
  md.push("|---|---|---|---|---|");
  for (const e of edges) {
    md.push(
      `| \`${e.from}\` ${esc(e.fromKey)} | ${esc(e.type)} | \`${e.to}\` ${esc(e.toKey)} | ${e.dead ? "死（另一端已不 active）" : "活"} | ${esc(e.note)} |`,
    );
  }
}
md.push("");

if (hubs.length > 0) {
  md.push("**枢纽**（按出边+入边数）：");
  md.push("");
  for (const hub of hubs) {
    md.push(`- \`${hub.id}\` ${hub.key} — 度数 ${degreeOf(hub)}（出 ${(hub.edges ?? []).filter((e) => String(e?.type) !== "supersedes").length} / 入 ${inDegree.get(hub.id) ?? 0}）`);
  }
  md.push("");
}

md.push("## 六、取代链（出身，不是关系）");
md.push("");
if (chains.length === 0) {
  md.push("（没有取代关系。）");
} else {
  md.push("| 新版本 | 它取代了 | 旧版本状态 |");
  md.push("|---|---|---|");
  for (const chain of chains) {
    md.push(`| \`${chain.from}\` ${esc(chain.fromKey)} | \`${chain.to}\` ${esc(chain.toKey)} | ${esc(chain.targetStatus)} |`);
  }
}
md.push("");

const active = all.filter((n) => n.status === "active");
md.push(`## 七、当前可召回（active，${active.length} 条）`);
md.push("");
for (const n of active) {
  md.push(`- **${n.key}** 〔${n.kind}〕${n.summary}`);
}
md.push("");

const superseded = all.filter((n) => n.status !== "active");
if (superseded.length) {
  md.push("## 八、已退出召回（留档可读）");
  md.push("");
  for (const n of superseded) md.push(`- \`${n.id}\` 〔${n.status}/${n.kind}〕${n.key}`);
  md.push("");
}

writeText(OUT, md.join("\n"));
console.log(
  "written",
  OUT,
  "nodes=",
  all.length,
  "edges=",
  edges.length,
  "areas=",
  areaList.length,
);
