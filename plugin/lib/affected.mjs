// 测试图与受影响套件：改测试文件 → 该跑哪些套件。
//
// 2026-12-02 拆分：这个文件原来三件事混在一起（生产 import 图 / 测试图 / 变异表解析），
// 现在只剩「测试图 + 受影响套件 + 批次目录」，另外两件搬去：
//   `lib/import-graph.mjs`（生产 import 图、导出面、computeAffected）
//   `lib/mutation-table.mjs`（读表、表差分、套件映射、选择与目标校验）
// 两个模块在这里**转发导出**，所以既有的 `tests/mutate-check.mjs`、`lib/change-set.mjs`
// 不需要改 import 语句——拆分是内部整理，不是接口变更。
//
// 本文件保留的规则（见评审与设计）：
//   - 测试文件 → 套件：只信 import 闭包与「显式归属表」（spawn 边在图里看不见）；
//   - 判不出影响时回落全量（静默跑 0 套比跑全量糟）。

import { readdirSync } from "./fs-kernel.mjs";
import { join, posix } from "node:path";
import { readText } from "./text-io.mjs";
import { downstream, importsOf, walkSource } from "./import-graph.mjs";
import { testScriptOwner } from "./test-owners.mjs";

export { computeAffected, downstream, exportSurface, forwardClosure, importersOf } from "./import-graph.mjs";
export { buildGraph } from "./import-graph.mjs";
export { importsOf, walkSource } from "./import-graph.mjs";
export {
  affectedMutations,
  invalidMutationTargets,
  mutationSuites,
  parseMutationTable,
  selectMutations,
  tableCheck,
  tableDiff,
  tableRemovals,
} from "./mutation-table.mjs";

/** 最近一批快照目录（旧版本源码的出处）；没有就 null。 */
export function latestBatch(pluginDir) {
  const dir = join(pluginDir, "backups");
  try {
    const batches = readdirSync(dir)
      .filter((name) => /^\d{8}-\d{6}$/.test(name))
      .sort();
    return batches.length > 0 ? join(dir, batches[batches.length - 1]) : null;
  } catch {
    return null;
  }
}

/** 测试文件 → 受影响套件。helper 被几个套件 import，就落进几个等价类。 */
export function affectedSuites({ changedTests, testGraph, suiteNames }) {
  const suiteFiles = suiteNames.map((name) => `tests/suites/${name}-selftest.mjs`);
  const reachable = forwardClosureOf(testGraph, suiteFiles);
  // 不在任何套件 import 闭包里的测试文件（如被 spawn 的脚本）——图里无路，回落全量。
  // 只算脚本：别的非脚本文件（夹具、用例数据）可能被套件在运行时读取，判不出影响就保守回落全量——
  // 静默跑 0 条比跑全量糟（2026-11-22 回顾指出）。
  // 2026-12-13（批4 ①）：原 IGNORED_DATA 只剩一条 `tests/assertion-map.json`，该文件早已不在盘上，
  // 条目成了「指向不存在文件的豁免」且没有断言钉住它——删表。现在**所有**非 .mjs 文件一律回落全量
  // （比原先更保守；变异工具自己的数据表也走全量，代价是改数据时多跑几套）。
  const dataOnly = changedTests.filter((file) => !file.endsWith(".mjs"));
  if (dataOnly.length > 0) return { full: true, suites: [] };
  const scripts = changedTests.filter((file) => file.endsWith(".mjs"));
  if (scripts.length !== changedTests.length) changedTests = scripts;
  // harness/聚合入口（2026-12-12）：tests/selftest.mjs 是套件的入口，不被任何套件 import——
  // 图里永远不可达。它的变更影响全部套件，所以按**全量（computed）**算，并带具名 reason，
  // 不做「不可达 → unknown」那档（那样会要求 --allow-full）。
  if (changedTests.includes("tests/selftest.mjs")) return { full: true, suites: [], reason: "harness" };
  // 改的是套件文件本身：它就在测试图里（不用经 import 才可达），直接归自己，不要回落全量。
  // 之前没这条时，改一个套件 → 不在 reachable → full=true → 每次跑全表（2026-11-22 发现）。
  const suiteSelf = changedTests.filter((file) => suiteFiles.includes(file));
  if (suiteSelf.length === changedTests.length) {
    return {
      full: false,
      suites: suiteSelf.map((file) => file.slice("tests/suites/".length, -"-selftest.mjs".length)),
    };
  }
  // 测试脚本归属表（待办 16）：spawn 边不在 import 图里，不可达脚本的影响面由表显式声明。
  // 只改表内脚本时按表接管；混合改动继续走下面的原逻辑（含「不可达 → 全量」）。
  const owners = changedTests.map((file) => testScriptOwner(file));
  if (owners.every((owner) => owner !== undefined)) {
    if (owners.some((owner) => owner === "full")) return { full: true, suites: [] };
    const names = new Set(owners.flat());
    const missing = [...names].filter((name) => !suiteNames.includes(name));
    // 空归属或套件名写错：判不了影响，回落全量（fail-safe），不静默跑 0 套。
    if (names.size === 0 || missing.length > 0) return { full: true, suites: [] };
    return { full: false, suites: suiteNames.filter((name) => names.has(name)) };
  }
  if (changedTests.some((file) => !reachable.has(file))) return { full: true, suites: [] };
  const impacted = new Set(downstream(testGraph, changedTests));
  return {
    full: false,
    suites: suiteNames.filter((name) => impacted.has(`tests/suites/${name}-selftest.mjs`)),
  };
}

/** 正向闭包（内部用；测试图与生产图同构，但这里只用来算套件可达性）。 */
function forwardClosureOf(graph, roots) {
  const seen = new Set(roots);
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift();
    for (const dep of graph.get(file) ?? []) {
      if (!seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
  }
  return seen;
}

/** 建测试 import 图：tests/ 下的相对 import。 */
export function buildTestGraph(pluginDir) {
  const files = walkSource(pluginDir, "tests").filter((rel) => rel.endsWith(".mjs"));
  const known = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const source = readText(join(pluginDir, rel));
    const deps = [];
    for (const spec of importsOf(source)) {
      const resolved = posix.normalize(posix.join(posix.dirname(rel), spec));
      const withExt = known.has(resolved) ? resolved : `${resolved}.mjs`;
      if (known.has(withExt) && !deps.includes(withExt)) deps.push(withExt);
    }
    graph.set(rel, deps);
  }
  return graph;
}

/** 哪些 selftest 套件没 import harness：缺一条，「改 harness 会选中全表」那条回路就断了。 */
export function suitesMissingHarness(files) {
  return (Array.isArray(files) ? files : [])
    .filter((item) => typeof item?.name === "string" && item.name.endsWith("-selftest.mjs"))
    .filter((item) => !String(item?.text ?? "").includes('"../harness.mjs"'))
    .map((item) => item.name);
}
