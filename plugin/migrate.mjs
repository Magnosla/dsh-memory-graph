// 一次性迁移：events.jsonl（事件日志）→ graph.json（节点记录）。默认 dry-run。
//
// 只迁「判断」：write / status / area / areaDef / areaUndef / link / unlink / test。
// cite / touch / miss / use / naked 全部丢弃——它们是旧模型的痕迹，不是节点状态；
// 使用计数从 0 重新累积。
//
// 用法：
//   node migrate.mjs                 只统计，不写
//   node migrate.mjs --apply         写 graph.json（仅副本；现场库拒绝，见下）
//   node migrate.mjs --root <目录>   指定记忆目录
//
// 已退役（2026-12-08，仿 steer：行为停、代码留；恢复时解块）：「事件日志 → 图」这套输入
// 在存储改版（graph.json 单写、事件日志下线）时就停了。现场库的 events.jsonl 是旧账，
// 再跑一次等于拿旧账重建今天的图——所以现场库（DSH_MEMORY_DATA 解析出的根）拒绝 --apply，
// 只允许 --root 指到副本上重跑历史迁移；干跑照常。保留实现供查考。
import { copyFileSync, existsSync, statSync } from "./lib/fs-kernel.mjs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { replaceText } from "./lib/atomic.mjs";
import { serializeGraph } from "./lib/graph-file.mjs";
import { countDangling, validateGraph } from "./lib/graph-check.mjs";
import { coerceStats, keyIndex, normalizeNode } from "./lib/model.mjs";
import { areaNodeOf } from "./lib/area-table.mjs";
import { isManualLinkType, isSupersedes } from "./lib/links.mjs";
import { MEMORY_DIR, graphFilePath } from "./lib/paths.mjs";
import { readText } from "./lib/text-io.mjs";
import { ACTIVE, ARCHIVED, DEFAULT_REVISION, isStatus, SUPERSEDED } from "./lib/node-tables.mjs";

const argv = process.argv.slice(2);
const APPLY = argv.includes("--apply");
const force = argv.includes("--force");
// 参数表闭合（2026-12-04）：未知参数与缺值一律 exit 2——`--root=<dir>` 与拼错曾静默回落现场图。
const ROOT_EQ = "--root=";
const rootEq = argv.find((arg) => arg.startsWith(ROOT_EQ));
const rootFlag = argv.indexOf("--root");
if (rootEq !== undefined && rootEq.length <= ROOT_EQ.length) {
  console.error("--root= 缺目录");
  process.exit(2);
}
if (rootFlag >= 0) {
  const value = argv[rootFlag + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error("--root 缺目录");
    process.exit(2);
  }
}
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--root") {
    i += 1; // 值在上一段已校验
    continue;
  }
  if (arg === "--apply" || arg === "--force" || arg.startsWith(ROOT_EQ)) continue;
  console.error(`未知参数：${arg}（可用：--apply --force --root <目录>）`);
  process.exit(2);
}
const root = resolve(
  rootEq !== undefined ? rootEq.slice(ROOT_EQ.length) : rootFlag >= 0 ? String(argv[rootFlag + 1]) : MEMORY_DIR,
);
const eventsPath = join(root, "events.jsonl");
const graphPath = graphFilePath(root);

// 已退役（2026-12-08）：现场库拒绝 --apply——输入 events.jsonl 是旧账，重跑会把历史重建到今天图上。
// 位置故意放在任何文件访问之前：拒绝时不读、也不写任何东西。
if (APPLY && root === resolve(MEMORY_DIR)) {
  console.error(
    `\n拒绝写：${root} 是现场记忆库。migrate 已退役（events.jsonl 已下线，重跑等于拿旧账重建今天的图）。要重跑历史迁移，先复制一份再用 --root 指过去。`,
  );
  process.exit(2);
}

const nodes = new Map();
const areaDefs = new Map();
const areaRemoved = new Set();
const stat = {
  lines: 0,
  badLines: 0,
  write: 0,
  status: 0,
  area: 0,
  areaDef: 0,
  areaUndef: 0,
  link: 0,
  unlink: 0,
  test: 0,
  dropped: {},
  keyConflicts: 0,
  unknown: 0,
};

// 2026-12-10（P5）：状态判据走 lib/node-tables 的 isStatus，不再自己建 Set(STATUSES)。
const DROP = new Set(["cite", "touch", "miss", "use", "naked"]);

function apply(event) {
  const t = String(event?.t ?? "");
  if (DROP.has(t)) {
    stat.dropped[t] = (stat.dropped[t] ?? 0) + 1;
    return;
  }
  if (t === "write") {
    const node = normalizeNode({ ...event.node });
    // 旧统计不迁：cite/miss/touch 从 0 开始；stats.tests 由 test 事件重建。
    if (node !== undefined) {
      node.stats = coerceStats(undefined, node.ts);
      // 旧事件只记 replaces，不记 supersedes 边；2.0 的「被谁取代」与 compact
      // 折叠都从边读，所以迁移时补一条 keep 边（旧数据没有 compact/keep 信息）。
      if (typeof node.replaces === "string" && node.replaces.length > 0) {
        node.edges = Array.isArray(node.edges) ? node.edges : [];
        if (!node.edges.some((edge) => isSupersedes(edge) && edge?.to === node.replaces)) {
          node.edges.push({ to: node.replaces, type: "supersedes", kind: DEFAULT_REVISION });
        }
        if (node.replacesKind === undefined) node.replacesKind = DEFAULT_REVISION;
      }
    }
    if (node === undefined || typeof node.id !== "string" || node.id.length === 0) {
      stat.badLines += 1;
      return;
    }
    if (!isStatus(node.status)) {
      // 与写端同口径：非法 status 不再「收留为 active」，记为坏行（2026-12-02）。
      stat.badLines += 1;
      return;
    }
    // 2026-12-02：同 key 已有别的 active 节点时拒绝落这条。
    // 否则迁移能造出「被取代者复活」或「同 key 双 active」——写端会拒，迁移不该默默接受。
    // 2026-12-04：先判冲突再动 status——旧顺序在被拒的路径上已经把 target 标成 superseded，
    // 被丢弃的事件留下副作用（节点静默退出召回）。
    if (node.status === ACTIVE) {
      const clash = [...nodes.values()].find(
        (other) =>
          other.id !== node.id && other.status === ACTIVE && keyIndex(other.scope, other.key) === keyIndex(node.scope, node.key),
      );
      if (clash !== undefined && node.replaces !== clash.id) {
        stat.keyConflicts += 1;
        return;
      }
    }
    // 取代关系在**这个 write 事件此刻**生效（与 ledger.applyOperation 同形）。原先跑完事件流再
    // 统一标一遍，会把「取代之后目标又被 write / status: active 复活」的节点重新标死，静默退出召回。
    if (typeof node.replaces === "string") {
      const target = nodes.get(node.replaces);
      if (target !== undefined && target.status === ACTIVE) target.status = SUPERSEDED;
    }
    nodes.set(node.id, node);
    stat.write += 1;
    return;
  }
  if (t === "status") {
    const node = nodes.get(String(event.id ?? ""));
    if (node === undefined || !isStatus(event.status)) {
      stat.badLines += 1;
      return;
    }
    // 2026-12-05（N-5）：与写端 / 器官同口径——恢复成 active 时同 key 不能已有别的 active，
    // 否则迁移能造出「活着但没索引」的节点（写端会拒，迁移不该默默接受）。
    if (event.status === ACTIVE) {
      const clash = [...nodes.values()].find(
        (other) =>
          other.id !== node.id &&
          other.status === ACTIVE &&
          keyIndex(other.scope, other.key) === keyIndex(node.scope, node.key),
      );
      if (clash !== undefined) {
        stat.keyConflicts += 1;
        return;
      }
    }
    node.status = event.status;
    stat.status += 1;
    return;
  }
  if (t === "area") {
    const node = nodes.get(String(event.id ?? ""));
    if (node === undefined) {
      stat.badLines += 1;
      return;
    }
    node.area = Array.isArray(event.area) ? event.area.map(String) : [];
    stat.area += 1;
    return;
  }
  if (t === "areaDef") {
    const id = String(event.id ?? "");
    if (id.length === 0) {
      stat.badLines += 1;
      return;
    }
    areaDefs.set(id, {
      layer: event.layer === "public" ? "public" : "special",
      desc: String(event.desc ?? ""),
      ts: String(event.ts ?? ""),
    });
    areaRemoved.delete(id);
    stat.areaDef += 1;
    return;
  }
  if (t === "areaUndef") {
    const id = String(event.id ?? "");
    areaDefs.delete(id);
    areaRemoved.add(id);
    stat.areaUndef += 1;
    return;
  }
  if (t === "link" || t === "unlink") {
    const source = nodes.get(String(event.from ?? ""));
    const to = String(event.to ?? "");
    const type = String(event.type ?? "related_to");
    if (source === undefined) {
      stat.badLines += 1;
      return;
    }
    // 关系类型必须是四种之一，且 supersedes 不能从 link 进（它只由 write+replaces 产生）。
    if (!isManualLinkType(type)) {
      stat.badLines += 1;
      return;
    }
    source.edges = Array.isArray(source.edges) ? source.edges : [];
    const at = source.edges.findIndex((edge) => edge?.to === to && edge?.type === type);
    if (t === "unlink") {
      if (at >= 0) source.edges.splice(at, 1);
      stat.unlink += 1;
      return;
    }
    if (at < 0) {
      source.edges.push(event.note ? { to, type, note: String(event.note) } : { to, type });
    }
    stat.link += 1;
    return;
  }
  if (t === "test") {
    const node = nodes.get(String(event.id ?? ""));
    const verdict = String(event.verdict ?? "");
    if (node === undefined || (verdict !== "held" && verdict !== "broken")) {
      stat.badLines += 1;
      return;
    }
    node.tested = verdict === "held" || verdict === "broken";
    node.stats.tests.push({ ts: String(event.ts ?? ""), verdict, note: String(event.note ?? "") });
    if (verdict === "broken") node.status = ARCHIVED;
    stat.test += 1;
    return;
  }
  stat.unknown += 1;
}

let text;
try {
  text = readText(eventsPath);
} catch (error) {
  console.error(`读不到事件日志：${eventsPath}（${error?.code ?? error?.message ?? "未知错误"}）。`);
  process.exit(1);
}
for (const line of text.split(/\r?\n/)) {
  if (line.trim().length === 0) continue;
  stat.lines += 1;
  try {
    apply(JSON.parse(line));
  } catch {
    stat.badLines += 1;
  }
}

// 2026-12-09：区不再是独立表，而是 kind=area 节点。旧事件里的 areaDef/areaUndef 落成节点：
// 定义 → active，移除 → archived；这样重跑历史迁移也不会丢区（此前 areas 段会被序列化丢弃）。
for (const [id, def] of areaDefs) {
  const ts = def.ts || new Date().toISOString();
  const node = areaNodeOf({
    id: `m_${randomUUID()}`,
    key: id,
    desc: def.desc,
    recallable: def.layer === "public",
    keywords: [],
    ts,
  });
  nodes.set(node.id, node);
}
for (const id of areaRemoved) {
  const node = areaNodeOf({
    id: `m_${randomUUID()}`,
    key: id,
    desc: "",
    recallable: false,
    ts: new Date().toISOString(),
    status: ARCHIVED,
  });
  nodes.set(node.id, node);
}

const statusCount = { active: 0, superseded: 0, archived: 0 };
let edges = 0;
let supersedesEdges = 0;
for (const node of nodes.values()) {
  statusCount[node.status] = (statusCount[node.status] ?? 0) + 1;
  for (const edge of node.edges) {
    edges += 1;
    if (isSupersedes(edge)) supersedesEdges += 1;
  }
}
// E-15（2026-12-10）：悬空计数与加载自检共用 lib/graph-check.mjs 的一份，这里不再自己抄循环。
const { danglingEdges, danglingReplaces } = countDangling(nodes);

const summary = {
  root,
  事件行: stat.lines,
  坏行: stat.badLines,
  未知类型: stat.unknown,
  丢弃的使用事件: stat.dropped,
  节点: nodes.size,
  状态: statusCount,
  边: edges,
  取代边: supersedesEdges,
  悬空边: danglingEdges,
  悬空replaces: danglingReplaces,
  区定义: areaDefs.size,
  移除的区: areaRemoved.size,
  操作: {
    write: stat.write,
    status: stat.status,
    area: stat.area,
    areaDef: stat.areaDef,
    areaUndef: stat.areaUndef,
    link: stat.link,
    unlink: stat.unlink,
    test: stat.test,
  },
};
console.log(JSON.stringify(summary, null, 2));

if (!APPLY) {
  // 2026-12-05（N-5）：dry-run 也过盘上不变量——否则「只统计、不写」的路径从不告诉你会写出什么坏图。
  const problems = validateGraph({
    version: 1,
    nodes: [...nodes.values()],
    savedAt: new Date().toISOString(),
  });
  if (problems.length > 0) {
    console.error(`\ndry-run：迁移结果不满足盘上不变量 ${problems.length} 条：\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log("\n（dry-run：没写任何文件；确认后加 --apply）");
  process.exit(0);
}
if (existsSync(graphPath) && !force) {
  console.error(`\ngraph.json 已存在：${graphPath}。迁移会覆盖它，确认后加 --force（或先移走旧文件）。`);
  process.exit(1);
}

// 跨进程写的第一步（2026-11-27）：图刚被人写过就别覆盖。插件每回合末 flush，
// 所以「30 秒内写过」几乎总意味着有活着的会话在写；宁可误拒，让用户稍后重跑。
if (existsSync(graphPath)) {
  const ageMs = Date.now() - statSync(graphPath).mtimeMs;
  if (ageMs < 30_000) {
    console.error(
      `\n拒绝写：${graphPath} 在 ${Math.round(ageMs / 1000)} 秒前刚被写过（插件每回合会 flush）。等会话闲下来再重跑 --apply。`,
    );
    process.exit(1);
  }
}
// 2026-12-04：快照放在全部拒绝判据之后——旧位置让它先写盘，被拒时留下残留文件。
if (existsSync(eventsPath)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  copyFileSync(eventsPath, join(root, `events.pre-migrate-${stamp}.jsonl`));
}

try {
  // PS-7（2026-12-10）：迁移产物整份派生，走整份替换的唯一实现（写前现取 sha 与自己比不是代际校验）。
  replaceText(
    graphPath,
    serializeGraph(
      {
        nodes: [...nodes.values()],
        savedAt: new Date().toISOString(),
      },
      // 写出口必须严：迁移是唯一能批量造坏数据的路径（2026-12-02）。
      { strict: true },
    ),
  );
} catch (error) {
  // 2026-12-07：STALE_FILE 用一句话说清，不甩堆栈。
  console.error(
    `\n没写 graph.json：${error?.code === "STALE_FILE" ? "图在你读入之后变过，重跑一次 --apply" : String(error?.message ?? error)}`,
  );
  process.exit(1);
}
console.log(`\n已写出 ${graphPath}（${nodes.size} 个节点）。events.jsonl 未改动。`);
