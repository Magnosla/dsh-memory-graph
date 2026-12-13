// 受影响集的两层规则：接口没变，停在一层；接口变了，才下探。
import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { check, PLUGIN } from "../harness.mjs";
import { TEST_SCRIPT_OWNERS } from "../../lib/test-owners.mjs";
import { blockFor } from "../../lib/block-map.mjs";
import {
  affectedMutations,
  affectedSuites,
  computeAffected,
  downstream,
  exportSurface,
  importersOf,
  importsOf,
  invalidMutationTargets,
  mutationSuites,
  selectMutations,
  suitesMissingHarness,
  tableCheck,
  tableDiff,
  tableRemovals,
} from "../../lib/affected.mjs";
import { mutationSummary, splitCoverage } from "../../lib/mutation-summary.mjs";
import { decide } from "../../lib/verify/plan.mjs";
import { catalog } from "../../lib/verify/catalog.mjs";
import { summarizeSuites } from "../../lib/verify/report.mjs";
import { classifyOutcome, mutationExitCode, verdictLine } from "../../lib/verify/refuse.mjs";
import { judgeCanary, judgeCapture, shouldStop } from "../../lib/verify/judge.mjs";
import { defaultJobs, runPool } from "../../lib/verify/pool.mjs";
import { chooseBaseline } from "../../lib/verify/baseline.mjs";

const SUITES = dirname(fileURLToPath(import.meta.url));

export const covers = ["lib/affected.mjs", "lib/import-graph.mjs", "lib/mutation-summary.mjs", "lib/test-owners.mjs", "lib/verify/plan.mjs", "lib/verify/catalog.mjs", "lib/verify/report.mjs", "lib/verify/refuse.mjs", "lib/verify/judge.mjs", "lib/verify/pool.mjs", "lib/verify/baseline.mjs", "lib/block-map.mjs", "immunity/tables/mutations.mjs"];


// 归属表的独立枚举：自己走 tests/ 的 import 图，不复用 lib/affected.mjs（否则表与图同错）。
function testImportGraph() {
  const files = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(PLUGIN, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (next.endsWith(".mjs")) files.push(next);
    }
  };
  walk("tests");
  const known = new Set(files);
  const graphMap = new Map();
  for (const rel of files) {
    const source = readFileSync(join(PLUGIN, rel), "utf8");
    const deps = [];
    for (const hit of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
      const resolved = posix.normalize(posix.join(posix.dirname(rel), hit[1]));
      const withExt = known.has(resolved) ? resolved : `${resolved}.mjs`;
      if (known.has(withExt) && !deps.includes(withExt)) deps.push(withExt);
    }
    graphMap.set(rel, deps);
  }
  return graphMap;
}

const graph = new Map([
  ["lib/a.mjs", []],
  ["lib/b.mjs", ["lib/a.mjs"]],
  ["tools/c.mjs", ["lib/b.mjs"]],
  ["organs/d.mjs", []],
]);

const oldA = "export function run(x) { return x; }";
const newA = "export function run(x) { return x + 1; }";


// affected 的共享前置都在模块级（graph 夹具、oldA/newA）；这里的 prologue 只保持契约形状。
async function prologue() {}

async function block_A1_selector() {
  // 变异该跑哪个套件（2026-11-27）：只认 expect→套件 映射，不回退 covers。
  // 起因：361 条里 73 条的 expect 套件与 covers 声明不一致，回退会跑错套件，
  // 变异不红却被当成绿，直到下一次全量——"跨套件漏检"的来源。
  {
    const map = new Map([["断言 A", "alpha"]]);
    check(
      "变异选套件：映射优先于 covers",
      mutationSuites({ expect: "断言 A", file: "lib/x.mjs" }, map).suite === "alpha",
      "",
    );
    const missing = mutationSuites({ expect: "没映射", file: "lib/x.mjs" }, map);
    check(
      "变异选套件：缺映射不猜，返回 null 由调用方点名",
      missing.suite === null && missing.reason === "missing",
      JSON.stringify(missing),
    );
  }
}

async function block_A2_dispatch() {
  // 覆盖统计的口径：只认套件断言，工具自检不算（否则分母失真、定位退化成「文件:1」）。
  const split = splitCoverage({ failures: ["套件断言", "工具自检"], baselineNames: ["套件断言"] });
  check("覆盖只收套件断言", JSON.stringify(split.covered) === '["套件断言"]', JSON.stringify(split.covered));
  check("工具自检被剔出覆盖", JSON.stringify(split.stray) === '["工具自检"]', JSON.stringify(split.stray));
  check("导出面：函数名与参数表不变", exportSurface(oldA) === exportSurface(newA), exportSurface(oldA));
  // 未知数据文件（夹具/用例）判不出影响时保守回落全量。
  // 2026-12-13（批4 ①）：原 IGNORED_DATA 唯一登记的 tests/assertion-map.json 早已不在盘上，豁免表删除
  // （见 lib/affected.mjs），所以现在**所有**非 .mjs 都回落全量——含那张映射表自己。
  check(
    "未知数据文件回落全量",
    affectedSuites({ changedTests: ["tests/fixtures/a.json"], testGraph: graph, suiteNames: ["a"] }).full === true &&
      affectedSuites({ changedTests: ["tests/assertion-map.json"], testGraph: graph, suiteNames: ["a"] }).full === true,
    JSON.stringify({
      fixture: affectedSuites({ changedTests: ["tests/fixtures/a.json"], testGraph: graph, suiteNames: ["a"] }),
      mapping: affectedSuites({ changedTests: ["tests/assertion-map.json"], testGraph: graph, suiteNames: ["a"] }),
    }),
  );
  // 改套件文件本身 ≠ 不可达测试脚本：它就在套件清单里，应该只跑它自己。
  check(
    "改套件文件只跑该套件（不回全量）",
    JSON.stringify(affectedSuites({ changedTests: ["tests/suites/a-selftest.mjs"], testGraph: graph, suiteNames: ["a", "b"] })) === '{"full":false,"suites":["a"]}',
    JSON.stringify(affectedSuites({ changedTests: ["tests/suites/a-selftest.mjs"], testGraph: graph, suiteNames: ["a", "b"] })),
  );
  check("导入反向边：a 的直接 importer 是 b", JSON.stringify(importersOf(graph, "lib/a.mjs")) === '["lib/b.mjs"]', "");
}

async function block_A3_graph_affected() {
  // C-6（2026-12-05）：注释里的 import 不进图（幻影边曾把无关文件拉进受影响集）。
  check(
    "注释里的 import 不进图（C-6）",
    JSON.stringify(importsOf('// import "./ghost.mjs"\n/* from "./phantom.mjs" */\nimport x from "./real.mjs";')) === '["./real.mjs"]',
    JSON.stringify(importsOf('// import "./ghost.mjs"\nimport x from "./real.mjs";')),
  );
  check(
    "闭包：a 的下游含 b 与 c，不含 d",
    JSON.stringify(downstream(graph, ["lib/a.mjs"]).sort()) === JSON.stringify(["lib/a.mjs", "lib/b.mjs", "tools/c.mjs"]),
    "",
  );

  const sameSurface = computeAffected({
    changed: ["lib/a.mjs"],
    graph,
    oldSources: { "lib/a.mjs": oldA },
    newSources: { "lib/a.mjs": newA },
  });
  check(
    "接口没变：只测自己与直接 importer，不碰 c",
    sameSurface.full === false && sameSurface.files.join(",") === "lib/a.mjs,lib/b.mjs",
    sameSurface.files.join(","),
  );

  const changedSurface = computeAffected({
    changed: ["lib/a.mjs"],
    graph,
    oldSources: { "lib/a.mjs": oldA },
    newSources: { "lib/a.mjs": "export function run(x, y) { return x + y; }" },
  });
  check(
    "接口变了：下探到 c",
    changedSurface.files.includes("tools/c.mjs") && changedSurface.files.includes("lib/b.mjs"),
    changedSurface.files.join(","),
  );

  const newFile = computeAffected({
    changed: ["organs/d.mjs"],
    graph,
    oldSources: {},
    newSources: { "organs/d.mjs": "export const x = 1;" },
  });
  check(
    "新增文件：只选它自己，不拉全表",
    newFile.full === false && newFile.files.join(",") === "organs/d.mjs",
    JSON.stringify(newFile),
  );
  const newFileWithImporter = computeAffected({
    changed: ["lib/a.mjs"],
    graph,
    oldSources: {},
    newSources: { "lib/a.mjs": "export const x = 1;" },
  });
  check(
    "新增文件：带上它现在的 importer（改 import 那次已在改动集里）",
    newFileWithImporter.full === false &&
      newFileWithImporter.files.includes("lib/a.mjs") &&
      newFileWithImporter.files.includes("lib/b.mjs"),
    newFileWithImporter.files.join(","),
  );
  const deletedFile = computeAffected({
    changed: ["organs/gone.mjs"],
    graph,
    oldSources: { "organs/gone.mjs": "export const x = 1;" },
    newSources: {},
  });
  check(
    "删除文件：也不拉全表（连带在 importer 上）",
    deletedFile.full === false && deletedFile.files.join(",") === "organs/gone.mjs",
    JSON.stringify(deletedFile),
  );
  const noSource = computeAffected({
    changed: ["tools/c.mjs"],
    graph,
    oldSources: { "tools/c.mjs": "export const x = 1;" },
    newSources: {},
  });
  check("读不到当前源码：仍按全量（唯一的真盲区）", noSource.full === true, JSON.stringify(noSource));
  const noSnapshot = computeAffected({
    changed: ["lib/a.mjs"],
    graph,
    oldSources: {},
    newSources: { "lib/a.mjs": "export const x = 1;" },
    oldSourcesKnown: false,
  });
  check("没有快照：仍按全量（不把每个文件当新增）", noSnapshot.full === true, JSON.stringify(noSnapshot));

  const entryUnchanged = computeAffected({
    changed: ["index.js"],
    graph: new Map([...graph, ["index.js", ["lib/a.mjs"]]]),
    oldSources: { "index.js": "export function apply() {}" },
    newSources: { "index.js": "export function apply() { /* 组装顺序调整 */ }" },
    entrySurfaceChanged: false,
  });
  check("入口的基没变：只测入口自己", entryUnchanged.full === false && entryUnchanged.files.join(",") === "index.js", entryUnchanged.files.join(","));

  const entryChanged = computeAffected({
    changed: ["index.js"],
    graph: new Map([...graph, ["index.js", ["lib/a.mjs"]]]),
    oldSources: { "index.js": "export function apply() {}" },
    newSources: { "index.js": "export function apply() { ctx.on('x', f); }" },
    entrySurfaceChanged: true,
  });
  check("入口的基变了：全量", entryChanged.full === true, "");

  const library = computeAffected({
    changed: ["lib/atomic.mjs"],
    graph: new Map([...graph, ["lib/atomic.mjs", []]]),
    oldSources: { "lib/atomic.mjs": "export const x = 1;" },
    newSources: { "lib/atomic.mjs": "export const x = 2;" },
  });
  check("库文件接口没变：不因“核心”就全量", library.full === false, "");

  const mutations = [
    { name: "M-a", file: "lib/a.mjs" },
    { name: "M-d", file: "organs/d.mjs" },
  ];
  const picked = affectedMutations(mutations, sameSurface.files);
  check(
    "选中集：全量直接返回全部",
    selectMutations({ mutations: [{ name: "a" }], full: true, groups: [] }).length === 1,
    "",
  );
  check(
    "选中集：并集去重",
    selectMutations({ mutations: [{ name: "a" }, { name: "b" }], full: false, groups: [[{ name: "a" }], [{ name: "a" }, { name: "b" }]] }).length === 2,
    "",
  );
  const parse = (text) => JSON.parse(text);
  check(
    "表差分：新增条目会被选中",
    JSON.stringify(tableDiff([{ name: "a" }, { name: "b" }], JSON.stringify([{ name: "a" }]), parse)) === JSON.stringify([{ name: "b" }]),
    "",
  );
  check("表差分：旧表缺失时返回 null", tableDiff([{ name: "a" }], null, parse) === null, "");
  const removals = tableRemovals([{ name: "b" }], JSON.stringify([{ name: "a" }, { name: "b" }]), parse);
  check("表差分：旧表有、新表没有 → removed（覆盖损失）", JSON.stringify(removals) === JSON.stringify([{ name: "a" }]), JSON.stringify(removals));
  check("表差分：旧表缺失时 removed 返回 null", tableRemovals([{ name: "a" }], null, parse) === null, "");
  check("变异过滤：只留下目标文件在受影响集里的", picked.map((m) => m.name).join(",") === "M-a", picked.map((m) => m.name).join(","));
}

async function block_A4_block_for() {
  // 块映射（2026-12-12 P3）：无块 / 0 命中 / 唯一命中 / 多块命中四例。
  const fakeBlocks = [
    { name: "A", asserts: ["x"] },
    { name: "B", asserts: ["y"] },
    { name: "C", asserts: ["dup"] },
    { name: "D", asserts: ["dup"] },
  ];
  check(
    "blockFor：无块/0 命中/唯一命中/多块命中四例",
    blockFor({ blocks: [], expect: "x" }) === null &&
      blockFor({ blocks: fakeBlocks, expect: "z" }) === null &&
      blockFor({ blocks: fakeBlocks, expect: "x" }) === "A" &&
      blockFor({ blocks: fakeBlocks, expect: "dup" }) === null,
  );

}

async function block_A5_owners() {
  // 测试图：helper 被两个套件 import → 两个等价类；suite-list 是映射表 → 全量；孤立脚本 → 全量。
  const testGraph = new Map([
    ["tests/suites/a-selftest.mjs", ["tests/harness.mjs", "tests/helper.mjs", "tests/suite-list.mjs"]],
    ["tests/suites/b-selftest.mjs", ["tests/harness.mjs", "tests/helper.mjs"]],
    ["tests/helper.mjs", ["tests/harness.mjs"]],
    ["tests/harness.mjs", []],
    ["tests/suite-list.mjs", ["tests/harness.mjs"]],
    ["tests/standalone.mjs", []],
  ]);
  const suiteNames = ["a", "b"];
  check(
    "共用 helper：两个套件都算受影响",
    JSON.stringify(affectedSuites({ changedTests: ["tests/helper.mjs"], testGraph, suiteNames }).suites) === '["a","b"]',
    "",
  );
  check(
    "改单个套件：只算它自己",
    JSON.stringify(affectedSuites({ changedTests: ["tests/suites/a-selftest.mjs"], testGraph, suiteNames }).suites) === '["a"]',
    "",
  );
  check(
    "改 suite-list（映射表）按全量",
    affectedSuites({ changedTests: ["tests/suite-list.mjs"], testGraph, suiteNames: ["a", "b", "guards"] }).full === true,
    "",
  );
  // 缺表判定（2026-11-22 从 tests 搬进 lib，这里只喂输入）。
  check("缺表判定：没改表不要求差分", tableCheck({ changed: ["lib/a.mjs"], since: "batch-x" }).required === false, "");
  const noTable = tableCheck({ changed: ["immunity/tables/mutations.mjs"], since: "batch-x" });
  check("缺表判定：改表但旧表读不到 → 报错退出", typeof noTable.fatal === "string", JSON.stringify(noTable));
  check(
    "缺表判定：旧表在读 → 返回表文本",
    tableCheck({ changed: ["immunity/tables/mutations.mjs"], since: "batch-x", tableText: "abc" }).tableText === "abc",
    "",
  );
  check(
    "不可达的测试脚本回落全量",
    affectedSuites({ changedTests: ["tests/standalone.mjs"], testGraph, suiteNames }).full === true,
    "",
  );

  // 归属表（待办 16）：独立枚举——不遍历表来证明表，也不复用 lib/affected.mjs 的图。
  const realGraph = testImportGraph();
  const onDiskSuites = readdirSync(join(PLUGIN, "tests", "suites"))
    .filter((name) => name.endsWith("-selftest.mjs"))
    .map((name) => `tests/suites/${name}`);
  const reachableTests = new Set(onDiskSuites);
  const open = [...onDiskSuites];
  while (open.length > 0) {
    for (const dep of realGraph.get(open.shift()) ?? []) {
      if (!reachableTests.has(dep)) {
        reachableTests.add(dep);
        open.push(dep);
      }
    }
  }
  const unreachableTests = [...realGraph.keys()].filter((file) => !reachableTests.has(file)).sort();
  const tableKeys = [...TEST_SCRIPT_OWNERS.keys()].sort();
  check(
    "不可达的测试脚本都在归属表里",
    JSON.stringify(unreachableTests) === JSON.stringify(tableKeys),
    JSON.stringify({ unreachableTests, tableKeys }),
  );
  check(
    "归属表里的脚本都存在",
    tableKeys.every((file) => existsSync(join(PLUGIN, file))),
    tableKeys.filter((file) => !existsSync(join(PLUGIN, file))).join(","),
  );

  // 闭包条目必须等于「套件源码里真实 spawn 它」的套件集合：写成存在但错误的套件是唯一静默口子。
  const closureEntries = [...TEST_SCRIPT_OWNERS].filter(([, owner]) => owner !== "full");
  const spawnReaders = {};
  for (const [script] of closureEntries) {
    const base = posix.basename(script);
    spawnReaders[script] = onDiskSuites
      .filter((suiteFile) => {
        const source = readFileSync(join(PLUGIN, suiteFile), "utf8");
        return source.split(/\r?\n/).some((line) => /spawnSync|spawn\(|cpSync/.test(line) && line.includes(base));
      })
      .map((suiteFile) => suiteFile.slice("tests/suites/".length, -"-selftest.mjs".length))
      .sort();
  }
  const tableReaders = Object.fromEntries(closureEntries.map(([script, owner]) => [script, owner.slice().sort()]));
  check(
    "归属表：闭包条目与真实 spawn 读者一致",
    JSON.stringify(spawnReaders) === JSON.stringify(tableReaders),
    JSON.stringify({ spawnReaders, tableReaders }),
  );

  // spawn/read 声明表（2026-12-12，§L 前置 2）：正向（声明必须在 by 源码出现）+ 反向（spawn 目标必须登记）。
  {
    const table = JSON.parse(readFileSync(join(PLUGIN, "immunity", "tables", "spawn-read.json"), "utf8"));
    const entries = Array.isArray(table.entries) ? table.entries : [];
    const sourceLines = (rel) => (existsSync(join(PLUGIN, rel)) ? readFileSync(join(PLUGIN, rel), "utf8").split(/\r?\n/) : []);
    const spawnEntries = entries.filter((entry) => entry.kind === "spawn");
    const readEntries = entries.filter((entry) => entry.kind === "read");
    const missingSpawn = spawnEntries.filter((entry) => {
      const base = posix.basename(entry.file);
      return !(entry.by ?? []).some((rel) =>
        sourceLines(rel).some((line) => /spawnSync\(|spawn\(|execFile\(/.test(line) && line.includes(base)),
      );
    });
    check(
      "spawn 声明：每条都能在 by 源码里找到 spawn/execFile 参数（正向）",
      missingSpawn.length === 0,
      missingSpawn.map((entry) => entry.file).join("、"),
    );
    const testSources = [
      ...onDiskSuites,
      ...readdirSync(join(PLUGIN, "tests")).filter((name) => name.endsWith(".mjs")).map((name) => `tests/${name}`),
    ];
    const spawned = new Set();
    for (const rel of testSources) {
      for (const line of sourceLines(rel)) {
        const at = line.search(/spawnSync\(|spawn\(|execFile\(/);
        if (at < 0) continue;
        // 夹具定义里的 spawn 是字符串（如 guards-selftest 的 source: 'spawnSync(...)'），不是真调用。
        if (line.lastIndexOf("source:", at) >= 0) continue;
        for (const match of line.matchAll(/["'`]([A-Za-z0-9_.-]+\.mjs)["'`]/g)) spawned.add(match[1]);
      }
    }
    const declared = new Set(spawnEntries.map((entry) => posix.basename(entry.file)));
    const undeclared = [...spawned].filter((base) => !declared.has(base)).sort();
    check(
      "spawn 声明：套件里出现的 spawn 目标都已登记（反向）",
      undeclared.length === 0,
      undeclared.join("、"),
    );
    const runtimeFiles = [
      ...readdirSync(PLUGIN).filter((name) => /\.(mjs|js)$/.test(name)),
      ...["lib", "domains", "organs", "tools", "wire"].flatMap((dir) =>
        readdirSync(join(PLUGIN, dir), { recursive: true })
          .filter((name) => typeof name === "string" && /\.(mjs|js)$/.test(name))
          .map((name) => `${dir}/${name.split("\\").join("/")}`),
      ),
    ];
    const unread = readEntries.filter((entry) => !runtimeFiles.some((rel) => readFileSync(join(PLUGIN, rel), "utf8").includes(entry.file)));
    check("read 声明：每条都能在生产源码里找到该文件的读写点", unread.length === 0, unread.map((entry) => entry.file).join("、"));
    // 必红 canary：删一条声明 → 反向红；伪造一条源码里不 spawn 的 → 正向红。
    const withoutBackup = spawnEntries.filter((entry) => posix.basename(entry.file) !== "backup.mjs");
    check(
      "spawn 声明 canary：删一条 → 反向抓得到",
      spawned.has("backup.mjs") && !new Set(withoutBackup.map((entry) => posix.basename(entry.file))).has("backup.mjs"),
    );
    const fakeEntry = { file: "nope.mjs", by: ["tests/suites/guards-selftest.mjs"], kind: "spawn" };
    check(
      "spawn 声明 canary：伪造一条源码里不 spawn 的 → 正向抓得到",
      !(fakeEntry.by ?? []).some((rel) =>
        sourceLines(rel).some((line) => /spawnSync\(|spawn\(|execFile\(/.test(line) && line.includes(fakeEntry.file)),
      ),
    );
  }
  const ownerFull = affectedSuites({ changedTests: ["tests/mutate-check.mjs"], testGraph: new Map(), suiteNames: ["guards"] });
  check("归属表：full 条目按全量", ownerFull.full === true, JSON.stringify(ownerFull));
  const ownerClosed = affectedSuites({ changedTests: ["tests/backup-selftest.mjs"], testGraph: new Map(), suiteNames: ["guards", "other"] });
  check(
    "归属表：闭包条目只跑读者套件",
    JSON.stringify(ownerClosed) === '{"full":false,"suites":["guards"]}',
    JSON.stringify(ownerClosed),
  );
  const ownerMissing = affectedSuites({ changedTests: ["tests/backup-selftest.mjs"], testGraph: new Map(), suiteNames: ["other"] });
  check("归属表：套件名不存在时回落全量", ownerMissing.full === true, JSON.stringify(ownerMissing));

}

async function block_A6_invalid_targets() {
  // 变异目标只准是生产文件：tests/ 下的条目必须被点出来（夹具就是"坏输入"）。
  const badTargets = invalidMutationTargets([
    { name: "M-a", file: "lib/a.mjs" },
    { name: "M-root", file: "gate.mjs" },
    { name: "M-tests", file: "tests/suites/x-selftest.mjs" },
  ]);
  check(
    "变异目标不能是 tests/ 下的文件",
    badTargets.length === 1 && badTargets[0].startsWith("M-tests"),
    badTargets.join("；"),
  );

}

async function block_A7_summary_diff() {
  // 收尾摘要：0 条时不能说「全部命中」（那是在回答没人问的问题）。
  check(
    "0 条变异时摘要不冒充全部命中",
    !mutationSummary(0).includes("全部命中") && mutationSummary(0).includes("没有可跑的变异"),
    mutationSummary(0),
  );
  check("有变异时摘要报数量", mutationSummary(3).includes("3 个变异全部命中"), mutationSummary(3));

  // 选择与拒绝：停不停的判定在 lib/verify/plan（2026-11-22 从 mutate-check 搬走，变异可覆盖）。
  const unjudgeable = decide({ full: true, fullReasons: ["测试脚本在套件图里不可达"], selectedCount: 3 });
  check("不可判定要停", unjudgeable.stop === true && unjudgeable.code === 2, JSON.stringify(unjudgeable));
  const testsOnly = decide({ changed: ["tests/suites/a-selftest.mjs"], selectedCount: 0 });
  check("只改 tests 放行", testsOnly.stop === false && testsOnly.acknowledged.includes("tests/"), JSON.stringify(testsOnly));
  const noTarget = decide({ changed: ["lib/a.mjs"], selectedCount: 0 });
  check("零选中且含代码改动要停", noTarget.stop === true && noTarget.code === 2, JSON.stringify(noTarget));
  // 新增/删除文件没有变异条目：点名承认，不拉全表、也不静默（2026-12-02）。
  const spawnOnly = decide({ changed: ["lib/new.mjs"], newFiles: ["lib/new.mjs"], selectedCount: 0 });
  check(
    "新增文件零选中：点名承认",
    spawnOnly.stop === false && spawnOnly.acknowledged.includes("lib/new.mjs"),
    JSON.stringify(spawnOnly),
  );
  const spawnMixed = decide({
    changed: ["lib/new.mjs", "lib/a.mjs"],
    newFiles: ["lib/new.mjs"],
    selectedCount: 0,
  });
  check(
    "新增文件 + 别的代码改动：仍然停",
    spawnMixed.stop === true && spawnMixed.code === 2,
    JSON.stringify(spawnMixed),
  );
  // 表差分为 0 的两种来源（2026-11-22）：快照太新 = 算不出，必须停；表条目真没变 = 可能只动了运行器，
  // 也只有停（2026-11-23：运行器不在任何套件闭包里，0/367 也能绿）。确认无害才用 --allow-full 承认。
  const tableStale = decide({
    changed: ["tests/mutate-check.mjs"],
    selectedCount: 0,
    table: { touched: true, sameAsSnapshot: true, diffCount: 0 },
  });
  check("表差分算不出时停（快照太新）", tableStale.stop === true && tableStale.code === 2, JSON.stringify(tableStale));
  const tableFormatOnly = decide({
    changed: ["tests/mutate-check.mjs"],
    selectedCount: 0,
    table: { touched: true, sameAsSnapshot: false, diffCount: 0 },
  });
  check(
    "表条目没变时也要显式承认（运行器改动曾 0/367 绿）",
    tableFormatOnly.stop === true && tableFormatOnly.code === 2,
    JSON.stringify(tableFormatOnly),
  );
  const tableFormatAcked = decide({
    changed: ["tests/mutate-check.mjs"],
    selectedCount: 0,
    allowFull: "只调了注释",
    table: { touched: true, sameAsSnapshot: false, diffCount: 0 },
  });
  check(
    "显式 --allow-full 时空选中放行并回显原因",
    tableFormatAcked.stop === false && tableFormatAcked.acknowledged.includes("只调了注释"),
    JSON.stringify(tableFormatAcked),
  );

}

async function block_A8_catalog() {
  // 清单单一出处（批 2）：catalog 只把 selftest 文本解析成断言与「期望名 → suite」，
  // 结果必须与现文本解析逐条一致；变异表不经过 catalog。
  const fixture = [
    "== alpha",
    "  ok  第一条断言",
    "  ok  第二条断言 — 明细",
    "  FAIL  第三条断言",
    "== beta",
    "  ok  第一条断言",
  ].join("\n");
  const refNames = [];
  const refSuites = new Map();
  {
    let suite = null;
    for (const line of fixture.split(/\r?\n/)) {
      const header = /^== (\S+)/.exec(line);
      if (header) {
        suite = header[1];
        continue;
      }
      const hit = /^\s+(?:FAIL|ok)\s{2,}(.+)$/.exec(line);
      if (hit && suite) {
        const name = hit[1].split(" — ")[0].trim();
        refNames.push(name);
        // 2026-12-05（S-0③）：同名断言不再后写覆盖——参照实现也取第一次出现的套件。
        if (!refSuites.has(name)) refSuites.set(name, suite);
      }
    }
  }
  const view = catalog({ selftestText: fixture });
  check(
    "catalog 与现文本解析结果一致",
    JSON.stringify(view.assertions) === JSON.stringify(refNames) &&
      JSON.stringify([...view.expectToSuite]) === JSON.stringify([...refSuites]),
    JSON.stringify([...view.expectToSuite]),
  );
  // 2026-12-05（S-0③）：同名断言不能静默后写覆盖——expect→套件会指到最后一个，变异跑错套件。
  const dupView = catalog({ selftestText: "== 甲\n  ok  同名\n== 乙\n  ok  同名\n" });
  check(
    "catalog 点出重名断言且不后写覆盖",
    dupView.duplicates.length === 1 && dupView.expectToSuite.get("同名") === "甲",
    JSON.stringify([...dupView.expectToSuite]),
  );

}

async function block_A9_summarize_json() {
  // selftest 结构化双写（批 3）：崩溃套件必须落条目；文本与 JSON 报同一组数。
  const crashedView = summarizeSuites([
    { name: "x", passed: 0, failures: ["x 崩溃：boom"], crashed: true },
    { name: "y", passed: 2, failures: [], crashed: false },
  ]);
  check(
    "JSON 有 crashed 字段",
    crashedView.suites[0].crashed === true && crashedView.suites[1].crashed === false,
    JSON.stringify(crashedView),
  );
  check(
    "summary 带套件耗时 ms",
    summarizeSuites([{ name: "x", passed: 1, failures: [], crashed: false, ms: 42 }]).suites[0].ms === 42 &&
      summarizeSuites([{ name: "y", passed: 0, failures: [], crashed: false }]).suites[0].ms === 0,
    "",
  );
  const jsonDir = mkdtempSync(join(tmpdir(), "selftest-json-"));
  try {
    const jsonPath = join(jsonDir, "runs.json");
    // 载体：write-guard（38 条纯函数断言、单跑 ~0.5s、自身不 spawn 子套件）。
    // 只借它验「文本汇总与 JSON 双写同源」的 selftest 契约，不依赖 policy 的全树扫描。
    const child = spawnSync(
      process.execPath,
      [join(PLUGIN, "tests", "selftest.mjs"), "--only=write-guard", `--json=${jsonPath}`],
      { cwd: PLUGIN, encoding: "utf8" },
    );
    // 子进程起不来时没有 runs.json：直接 readFileSync 会把 EPERM 报成 ENOENT，
    // 把人引向「文件/路径」而不是「进程」（2026-12-01 沙箱里就是这么假红的）。
    // 先看 child.error，把真正的启动错误摆出来，再决定要不要读文件。
    if (child.error !== undefined) {
      check(
        "selftest 子进程能起来（否则 JSON 双写无从验证）",
        false,
        `${child.error.code ?? ""}：${child.error.message}`,
      );
    } else {
      const text = String(child.stdout ?? "");
      const runs = JSON.parse(readFileSync(jsonPath, "utf8"));
      const textMatch = /通过 (\d+) 项，失败 (\d+) 项/.exec(text);
      const passed = runs.suites.reduce((sum, suite) => sum + suite.passed, 0);
      const failures = runs.suites.reduce((sum, suite) => sum + suite.failures.length, 0);
      check(
        "文本与 JSON 失败数一致",
        textMatch !== null && child.status === 0 && Number(textMatch[1]) === passed && Number(textMatch[2]) === failures,
        `${textMatch?.[0] ?? "文本没有汇总行"}；json passed=${passed} failures=${failures} exit=${child.status}`,
      );
    }
  } finally {
    rmSync(jsonDir, { recursive: true, force: true });
  }

}

async function block_A10_quiet() {
  // selftest 默认静默：控制台只留失败与汇总，--verbose 才逐条（gate 的基线由 verify 保完整）。
  // 载体同上（write-guard）：ok 行不刷是 selftest 的打印契约，与被跑哪个套件无关。
  const quietRun = spawnSync(process.execPath, [join(PLUGIN, "tests", "selftest.mjs"), "--only=write-guard"], { cwd: PLUGIN, encoding: "utf8" });
  const quietText = String(quietRun.stdout ?? "");
  check(
    "selftest 默认不刷通过项",
    quietRun.status === 0 && !/^  ok  /m.test(quietText) && /通过 \d+ 项，失败 0 项/.test(quietText),
    quietText.slice(0, 160),
  );

}

async function block_A11_verify_exit() {
  // verify 的退出码分类（批 4）：绿 0、断言红 1、工具坏 2；gate 要能分开修。
  const green = classifyOutcome({ status: 0, json: { suites: [] } });
  const red = classifyOutcome({ status: 1, json: { suites: [{ name: "x", passed: 1, failures: ["FAIL x"], crashed: false }] } });
  check("verify 绿与红各归其位", green.code === 0 && red.code === 1, JSON.stringify([green.code, red.code]));
  const noJson = classifyOutcome({ status: null, json: null, jsonError: "没有 JSON" });
  const contradictory = classifyOutcome({ status: 0, json: { suites: [{ name: "x", passed: 0, failures: ["FAIL x"], crashed: false }] } });
  check("verify 工具坏 exit 2", noJson.code === 2 && contradictory.code === 2, JSON.stringify([noJson.code, contradictory.code]));
  // 结论行（2026-11-22）：退出码会被 shell 管道篡改，判绿红只认这一行；三态必须各归其位。
  check(
    "verify 结论行：三态各归其位",
    verdictLine({ code: 0, passed: 3, failed: 0 }) === "VERDICT=green passed=3 failed=0" &&
      verdictLine({ code: 1, passed: 3, failed: 2 }) === "VERDICT=red passed=3 failed=2" &&
      verdictLine({ code: 2 }) === "VERDICT=tool-bad",
    JSON.stringify([verdictLine({ code: 0, passed: 3, failed: 0 }), verdictLine({ code: 1, passed: 3, failed: 2 }), verdictLine({ code: 2 })]),
  );

}

async function block_A12_mutation_exit() {
  // mutate-check 的退出码（2026-11-23 对齐 verify 的原义）：内容错=1、判不了=2、绿=0。
  const exitCodes = [
    mutationExitCode({ misses: 0, crashed: 0 }),
    mutationExitCode({ misses: 1, crashed: 0 }),
    mutationExitCode({ misses: 0, crashed: 1 }),
  ];
  check("变异退出码：内容错=1、判不了=2", JSON.stringify(exitCodes) === "[0,1,2]", JSON.stringify(exitCodes));

}

async function block_A13_judge() {
  // 判定下沉 lib/verify/judge（2026-11-22）：命中只认精确 expect；金丝雀抓「判定恒真/恒假」。
  const live = judgeCapture({ failures: ["a"], expect: "a" });
  const dead = judgeCapture({ failures: ["b"], expect: "a" });
  const caseMismatch = judgeCapture({ failures: ["A"], expect: "a" });
  const dup = judgeCapture({ failures: ["a", "a"], expect: "a" });
  check(
    "变异判定：只认精确 expect",
    live.hit === true &&
      live.others.length === 0 &&
      dead.hit === false &&
      dead.others.join("|") === "b" &&
      caseMismatch.hit === false &&
      dup.hit === true,
    JSON.stringify([live, dead, caseMismatch, dup]),
  );
  check(
    "金丝雀判定：kill 要命中、survive 要未命中",
    judgeCanary({ expected: "killed", hit: true }).ok === true &&
      judgeCanary({ expected: "killed", hit: false }).ok === false &&
      judgeCanary({ expected: "survived", hit: false }).ok === true &&
      judgeCanary({ expected: "survived", hit: true }).ok === false,
    JSON.stringify([judgeCanary({ expected: "killed", hit: true }), judgeCanary({ expected: "survived", hit: false })]),
  );

}

async function block_A14_pool_stop() {
  // 停止条件（2026-11-23 起）：只有「没命中」停；跨变异冲突已降为提示，不再停派发。
  const stopMiss = shouldStop({ result: { hit: false } });
  const stopHit = shouldStop({ result: { hit: true } });
  const stopNone = shouldStop({ result: undefined });
  check(
    "停止条件：只有没命中停",
    stopMiss === true && stopHit === false && stopNone === false,
    JSON.stringify([stopMiss, stopHit, stopNone]),
  );
  const dispatched = [];
  const poolTasks = [0, 1, 2, 3].map((i) => async () => {
    dispatched.push(i);
    return i;
  });
  const poolResult = await runPool(poolTasks, 1, (value) => value === 1);
  check(
    "runPool：停止后不再派发",
    JSON.stringify(dispatched) === "[0,1]" && poolResult[0] === 0 && poolResult[2] === undefined,
    JSON.stringify({ dispatched, pooled: poolResult }),
  );
  // 工具坏 ≠ 断言红（2026-11-22）：任务崩了要标 crashed；停止条件崩了不能把池挂住。
  const crashedRun = await runPool(
    [
      async () => {
        throw new Error("boom");
      },
      async () => 2,
    ],
    1,
    undefined,
  );
  check(
    "runPool：任务崩了标 crashed（不当没命中）",
    crashedRun[0]?.crashed === true && crashedRun[0]?.hit === false && crashedRun[1] === 2,
    JSON.stringify(crashedRun),
  );
  const throwingStop = await runPool([async () => ({ n: 1 }), async () => ({ n: 2 }), async () => ({ n: 3 })], 1, () => {
    throw new Error("stopOn 坏了");
  });
  check(
    "runPool：stopOn 抛错当不停，池照常 resolve",
    Array.isArray(throwingStop) && throwingStop.length === 3 && throwingStop[2]?.n === 3,
    JSON.stringify(throwingStop),
  );

}

async function block_A15_pool_baseline() {
  // 并行度（2026-11-23）：按核数给、留两个核、封顶 10（2026-12-08 从 12 改回 10）。
  check(
    "并行度：按核数给、留两个核、封顶 10",
    defaultJobs(20) === 10 && defaultJobs(6) === 4 && defaultJobs(3) === 1 && defaultJobs(1) === 1 && defaultJobs(NaN) === 2,
    JSON.stringify([defaultJobs(20), defaultJobs(6), defaultJobs(3), defaultJobs(1), defaultJobs(NaN)]),
  );

  // 基线的来路（2026-11-22）：缺 --baseline 自己跑一轮，不靠人记得先跑 gate。
  const givenOk = chooseBaseline({ arg: "b.txt", readBaseline: () => "ok\n", runSelftest: () => "fresh\n" });
  let autoRan = false;
  const autoPicked = chooseBaseline({
    arg: undefined,
    readBaseline: () => null,
    runSelftest: () => {
      autoRan = true;
      return "fresh\n";
    },
  });
  const unreadable = chooseBaseline({ arg: "absent.txt", readBaseline: () => null, runSelftest: () => "fresh\n" });
  check(
    "基线：没传 --baseline 或路径读不到时都自己跑一轮",
    givenOk.source === "参数" &&
      givenOk.text === "ok\n" &&
      autoRan === true &&
      autoPicked.source === "自动" &&
      autoPicked.text === "fresh\n" &&
      unreadable.error === undefined &&
      unreadable.source === "自动" &&
      unreadable.text === "fresh\n",
    JSON.stringify({ givenOk, autoRan, autoPicked, unreadable }),
  );
  const givenRed = chooseBaseline({ arg: "b.txt", readBaseline: () => "  FAIL x\n", runSelftest: () => "fresh\n" });
  const freshRed = chooseBaseline({ arg: undefined, readBaseline: () => null, runSelftest: () => "  FAIL y\n" });
  check(
    "基线：红了（参数给的或自动跑的）都不当基线",
    typeof givenRed.error === "string" && typeof freshRed.error === "string" && givenRed.text === undefined,
    JSON.stringify([givenRed, freshRed]),
  );
}

async function block_A16_self_reference() {
  // 自指保护（2026-11-22 实测挂死）：在 selftest 里跑 mutate-check 时不能自己再跑一轮 selftest。
  let busyRan = false;
  const busyPicked = chooseBaseline({
    arg: undefined,
    readBaseline: () => null,
    busy: true,
    runSelftest: () => {
      busyRan = true;
      return "fresh\n";
    },
  });
  check(
    "基线：在 selftest 里不递归，改报缺基线",
    busyRan === false && typeof busyPicked.error === "string" && busyPicked.error.includes("缺 --baseline"),
    JSON.stringify({ busyRan, busyPicked }),
  );


}

async function block_A17_harness() {
  // 改 tests/harness.mjs 必然选中全表：每个套件都 import 它。
  // full=false 但选中全表是正确行为（不是缺陷），由这条断言钉住，别去「修」。
  // 判定在 lib/affected 的 suitesMissingHarness：扫描面在测试里，判断只有一个出处。
  const missingHarness = suitesMissingHarness(
    readdirSync(SUITES)
      .filter((name) => name.endsWith("-selftest.mjs"))
      .map((name) => ({ name, text: readFileSync(join(SUITES, name), "utf8") })),
  );
  const syntheticMissing = suitesMissingHarness([
    { name: "a-selftest.mjs", text: 'import { check } from "../harness.mjs";\n' },
    { name: "b-selftest.mjs", text: 'import { check } from "../other.mjs";\n' },
  ]);
  check(
    "每个套件都 import harness：合成样本缺一条会被点出",
    JSON.stringify(syntheticMissing) === '["b-selftest.mjs"]',
    JSON.stringify(syntheticMissing),
  );
  check("每个套件都 import harness（改 harness 会选中全表）", missingHarness.length === 0, missingHarness.join(","));
}

export const blocks = [
  {
    name: "A1-selector",
    asserts: [
      "变异选套件：映射优先于 covers",
      "变异选套件：缺映射不猜，返回 null 由调用方点名",
    ],
    run: async () => {
      await prologue();
      await block_A1_selector();
    },
  },
  {
    name: "A2-dispatch",
    asserts: [
      "覆盖只收套件断言",
      "工具自检被剔出覆盖",
      "导出面：函数名与参数表不变",
      "未知数据文件回落全量",
      "改套件文件只跑该套件（不回全量）",
      "导入反向边：a 的直接 importer 是 b",
    ],
    run: async () => {
      await prologue();
      await block_A2_dispatch();
    },
  },
  {
    name: "A3-graph-affected",
    asserts: [
      "注释里的 import 不进图（C-6）",
      "闭包：a 的下游含 b 与 c，不含 d",
      "接口没变：只测自己与直接 importer，不碰 c",
      "接口变了：下探到 c",
      "新增文件：只选它自己，不拉全表",
      "新增文件：带上它现在的 importer（改 import 那次已在改动集里）",
      "删除文件：也不拉全表（连带在 importer 上）",
      "读不到当前源码：仍按全量（唯一的真盲区）",
      "没有快照：仍按全量（不把每个文件当新增）",
      "入口的基没变：只测入口自己",
      "入口的基变了：全量",
      "库文件接口没变：不因“核心”就全量",
      "选中集：全量直接返回全部",
      "选中集：并集去重",
      "表差分：新增条目会被选中",
      "表差分：旧表缺失时返回 null",
      "表差分：旧表有、新表没有 → removed（覆盖损失）",
      "表差分：旧表缺失时 removed 返回 null",
      "变异过滤：只留下目标文件在受影响集里的",
    ],
    run: async () => {
      await prologue();
      await block_A3_graph_affected();
    },
  },
  {
    name: "A4-blockFor",
    asserts: [
      "blockFor：无块/0 命中/唯一命中/多块命中四例",
    ],
    run: async () => {
      await prologue();
      await block_A4_block_for();
    },
  },
  {
    name: "A5-owners",
    asserts: [
      "共用 helper：两个套件都算受影响",
      "改单个套件：只算它自己",
      "改 suite-list（映射表）按全量",
      "缺表判定：没改表不要求差分",
      "缺表判定：改表但旧表读不到 → 报错退出",
      "缺表判定：旧表在读 → 返回表文本",
      "不可达的测试脚本回落全量",
      "不可达的测试脚本都在归属表里",
      "归属表里的脚本都存在",
      "归属表：闭包条目与真实 spawn 读者一致",
      "spawn 声明：每条都能在 by 源码里找到 spawn/execFile 参数（正向）",
      "spawn 声明：套件里出现的 spawn 目标都已登记（反向）",
      "read 声明：每条都能在生产源码里找到该文件的读写点",
      "spawn 声明 canary：删一条 → 反向抓得到",
      "spawn 声明 canary：伪造一条源码里不 spawn 的 → 正向抓得到",
      "归属表：full 条目按全量",
      "归属表：闭包条目只跑读者套件",
      "归属表：套件名不存在时回落全量",
    ],
    run: async () => {
      await prologue();
      await block_A5_owners();
    },
  },
  {
    name: "A6-invalid-targets",
    asserts: [
      "变异目标不能是 tests/ 下的文件",
    ],
    run: async () => {
      await prologue();
      await block_A6_invalid_targets();
    },
  },
  {
    name: "A7-summary-diff",
    asserts: [
      "0 条变异时摘要不冒充全部命中",
      "有变异时摘要报数量",
      "不可判定要停",
      "只改 tests 放行",
      "零选中且含代码改动要停",
      "新增文件零选中：点名承认",
      "新增文件 + 别的代码改动：仍然停",
      "表差分算不出时停（快照太新）",
      "表条目没变时也要显式承认（运行器改动曾 0/367 绿）",
      "显式 --allow-full 时空选中放行并回显原因",
    ],
    run: async () => {
      await prologue();
      await block_A7_summary_diff();
    },
  },
  {
    name: "A8-catalog",
    asserts: [
      "catalog 与现文本解析结果一致",
      "catalog 点出重名断言且不后写覆盖",
    ],
    run: async () => {
      await prologue();
      await block_A8_catalog();
    },
  },
  {
    name: "A9-summarize-json",
    asserts: [
      "JSON 有 crashed 字段",
      "summary 带套件耗时 ms",
      "文本与 JSON 失败数一致",
    ],
    run: async () => {
      await prologue();
      await block_A9_summarize_json();
    },
  },
  {
    name: "A10-quiet",
    asserts: [
      "selftest 默认不刷通过项",
    ],
    run: async () => {
      await prologue();
      await block_A10_quiet();
    },
  },
  {
    name: "A11-verify-exit",
    asserts: [
      "verify 绿与红各归其位",
      "verify 工具坏 exit 2",
      "verify 结论行：三态各归其位",
    ],
    run: async () => {
      await prologue();
      await block_A11_verify_exit();
    },
  },
  {
    name: "A12-mutation-exit",
    asserts: [
      "变异退出码：内容错=1、判不了=2",
    ],
    run: async () => {
      await prologue();
      await block_A12_mutation_exit();
    },
  },
  {
    name: "A13-judge",
    asserts: [
      "变异判定：只认精确 expect",
      "金丝雀判定：kill 要命中、survive 要未命中",
    ],
    run: async () => {
      await prologue();
      await block_A13_judge();
    },
  },
  {
    name: "A14-pool-stop",
    asserts: [
      "停止条件：只有没命中停",
      "runPool：停止后不再派发",
      "runPool：任务崩了标 crashed（不当没命中）",
      "runPool：stopOn 抛错当不停，池照常 resolve",
    ],
    run: async () => {
      await prologue();
      await block_A14_pool_stop();
    },
  },
  {
    name: "A15-pool-baseline",
    asserts: [
      "并行度：按核数给、留两个核、封顶 10",
      "基线：没传 --baseline 或路径读不到时都自己跑一轮",
      "基线：红了（参数给的或自动跑的）都不当基线",
    ],
    run: async () => {
      await prologue();
      await block_A15_pool_baseline();
    },
  },
  {
    name: "A16-self-reference",
    asserts: [
      "基线：在 selftest 里不递归，改报缺基线",
    ],
    run: async () => {
      await prologue();
      await block_A16_self_reference();
    },
  },
  {
    name: "A17-harness",
    asserts: [
      "每个套件都 import harness：合成样本缺一条会被点出",
      "每个套件都 import harness（改 harness 会选中全表）",
    ],
    run: async () => {
      await prologue();
      await block_A17_harness();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
