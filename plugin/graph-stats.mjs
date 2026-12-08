// 图的数字：节点数、状态分布、区、关系、教训检验。派生视图，只读 graph.json。
// 盘上只有一份记录；这里直接读它，不再经过重放。
import { statSync } from "./lib/fs-kernel.mjs";
import { join } from "node:path";
import { parseGraph } from "./lib/graph-file.mjs";
import { MEMORY_DIR } from "./lib/paths.mjs";
import { readJson, readText } from "./lib/text-io.mjs";
import { coerceStats } from "./lib/model.mjs";

const R = String(process.argv[2] ?? MEMORY_DIR);
const graphPath = join(R, "graph.json");
let data;
try {
  data = parseGraph(readText(graphPath));
} catch (error) {
  console.error(
    `读不到图：${graphPath}（${error?.code ?? error?.message ?? "未知错误"}）。改过数据目录就把 DSH_MEMORY_DATA 指过去。`,
  );
  process.exit(1);
}

const all = data.nodes.map((node) => ({ ...node, stats: coerceStats(node.stats, node.ts) }));
const by = (status) => all.filter((node) => node.status === status).length;
const lessons = all.filter(
  (node) => node.kind === "lesson" && node.status !== "archived" && node.status !== "superseded",
);
let seed = { areas: [] };
try {
  seed = readJson(join(R, "areas.json"));
} catch {
  // 种子缺失不是错误：区表退化为只有运行期立出来的那些。
}
const seedIds = new Set((seed.areas ?? []).map((area) => String(area.id)));
const runtimeDefs = data.areas?.defs ?? {};
const runtimeRemoved = new Set((data.areas?.removed ?? []).map(String));
const areaIds = new Set([...seedIds, ...Object.keys(runtimeDefs)].filter((id) => !runtimeRemoved.has(id)));
const pending = Object.keys(runtimeDefs).filter((id) => !seedIds.has(id) && !runtimeRemoved.has(id));
const live = all.filter((node) => node.status === "active");
const know = [];
const chains = [];
for (const node of all) {
  for (const edge of node.edges ?? []) {
    (String(edge.type) === "supersedes" ? chains : know).push(edge);
  }
}

// 区/类型分布、引用覆盖、从未引用清单：让「区表有没有分错」「哪些结论该归档」可查，
// 而不是靠印象（手册 §4 的区表，这里给入口）。
const areaCount = {};
const kindCount = {};
const lessonArea = {};
for (const node of live) {
  const areas = Array.isArray(node.area) && node.area.length > 0 ? node.area : ["(未分区)"];
  for (const id of areas) {
    areaCount[id] = (areaCount[id] ?? 0) + 1;
    if (node.kind === "lesson") {
      lessonArea[id] ??= { 总: 0, 已检验: 0 };
      lessonArea[id].总 += 1;
      if (node.tested === true) lessonArea[id].已检验 += 1;
    }
  }
  const kind = String(node.kind ?? "unclassified");
  kindCount[kind] = (kindCount[kind] ?? 0) + 1;
}
const cited = live.filter((node) => (node.stats?.cite ?? 0) > 0);
const neverCited = live.filter((node) => (node.stats?.cite ?? 0) === 0);

console.log(
  JSON.stringify(
    {
      字节: statSync(graphPath).size,
      节点: all.length,
      active: by("active"),
      superseded: by("superseded"),
      archived: by("archived"),
      可召回: live.length,
      教训: lessons.length,
      教训已检验: lessons.filter((node) => node.tested === true).length,
      区: areaIds.size,
      生长区: pending.length,
      未分区: live.filter((node) => (node.area ?? []).length === 0).length,
      悬空区: live.filter((node) => (node.area ?? []).some((id) => !areaIds.has(id))).length,
      知识关系: know.length,
      取代链: chains.length,
      区分布: areaCount,
      类型分布: kindCount,
      引用覆盖: `${cited.length}/${live.length}`,
      从未引用: {
        条数: neverCited.length,
        前20: neverCited.slice(0, 20).map((node) => ({ id: node.id, key: node.key, kind: node.kind })),
      },
      教训按区: lessonArea,
    },
    null,
    2,
  ),
);
