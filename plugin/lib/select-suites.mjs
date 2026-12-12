// 套件选择器（2026-12-12，§L 核心）：纯函数，只回答「这次改动该跑哪些套件」。
//
// 输入：changed 文件列表；graph（file → import/DI 依赖，含 tests）；covers（suite → 声明覆盖的文件）；
//       spawnRead / untested / extern（声明表的条目数组）。
// 规则：
//   完备：套件沿 graph 能到达任一 changed 文件 → 必须选中；
//   保守：changed 文件没有出现在任何登记（covers/spawn-read/untested/extern）→ violation（不静默空）；
//   边界：changed 只有 package.json / *.md → 空选择 + reason；
//   反向：选中集合里每个套件都必须真的到达/声明了某个 changed 文件（由构造保证，仍再过滤一次）。
// 不依赖 covers 也能选：import 闭包独立成立。
//
// 已知边界（2026-12-12 裁定：不登记、不做维护）：
//   ① `import(pathToFileURL(...))` 这类**动态导入的边看不见**——现有 3 处（gate.mjs 两处按路径加载插件入口、
//      check-injection.mjs 一处加载注入模块），属必需用法。若将来出现「选择器漏跑、原因正是动态导入」，
//      再升级成具名声明（用上下文 pattern，不用行号）。
//   ② 与 mutate-check 的套件选择是**两张图**：那个算「变异条目 → 套件」，这个算「改动文件 → 套件」，
//      用途不同，不合并。
const SUITE_RE = /^tests\/suites\/(.+)-selftest\.mjs$/;
import { entryName, packageJsonName, PATCH_FILE } from "./paths.mjs";

export function suiteNameOf(file) {
  const match = SUITE_RE.exec(String(file));
  return match === null ? null : match[1];
}

/** files：spawnRead/untested/extern 条目或字符串。 */
function filesOf(list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const file = typeof entry === "string" ? entry : entry?.file;
    if (typeof file === "string" && file !== "") out.push(file);
  }
  return out;
}

/** 从套件文件沿图做正向 BFS；返回触及的节点集合。 */
function reachableFrom(graph, start) {
  const seen = new Set([start]);
  const queue = [start];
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

export function selectSuites({ changed = [], graph = new Map(), covers = new Map(), spawnRead = [], untested = [], extern = [] } = {}) {
  const reasons = new Map();
  const changedList = [...new Set((Array.isArray(changed) ? changed : []).filter((file) => typeof file === "string" && file !== ""))];
  if (changedList.length === 0) return { suites: [], violations: [], reasons, reason: "无改动" };
  // 边界：只改 package.json / 纯文档 → 不跑任何套件（没有运行期入口）。
  if (changedList.every((file) => file === packageJsonName() || file.endsWith(".md"))) {
    return { suites: [], violations: [], reasons, reason: "只有 package.json / 纯文档（没有运行期入口）" };
  }
  const changedSet = new Set(changedList);
  /** 套件 → 选中原因；同一来源最多 3 个文件（「自身」只有一条）。 */
  const addReason = (suite, text) => {
    const list = reasons.get(suite) ?? [];
    const source = text.split(": ")[0];
    if (list.filter((entry) => entry.split(": ")[0] === source).length >= 3) return;
    list.push(text);
    reasons.set(suite, list);
  };
  const spawnFiles = new Set(filesOf(spawnRead));
  const untestedFiles = new Set(filesOf(untested));
  const externFiles = new Set(filesOf(extern));
  const coveredBy = new Map();
  for (const [suite, files] of covers instanceof Map ? covers : Object.entries(covers ?? {})) {
    for (const file of filesOf(Array.isArray(files) ? files : [])) {
      if (!coveredBy.has(file)) coveredBy.set(file, new Set());
      coveredBy.get(file).add(suite);
    }
  }
  const registered = (file) =>
    coveredBy.has(file) ||
    spawnFiles.has(file) ||
    untestedFiles.has(file) ||
    externFiles.has(file) ||
    file.startsWith("tests/") ||
    file.endsWith(".md") ||
    file === packageJsonName() ||
    file === "file-map.json" ||
    file === "params.json" ||
    file === "switches.json" ||
    file === PATCH_FILE ||
    file.startsWith("locale/");

  // 保守：改动文件没有任何登记 → violation（即使它在图里也不许静默空选）。
  // 测试文件/文档不算「没登记」：套件文件自身归自己，其它 tests 文件与 .md 由测试/文档流程承接。
  const violations = changedList
    .filter((file) => !registered(file))
    .map((file) => ({ file, kind: "violation", why: "没有登记：covers / spawn-read / untested / extern 都不含它；补登记或改回被覆盖的路径" }));

  const selected = new Set();
  const declaredSelected = new Set();
  // ⓪ 改的就是套件文件本身：直接归它自己（与 affected 的 suiteSelf 同口径）。
  for (const file of changedList) {
    const suite = suiteNameOf(file);
    if (suite !== null) {
      selected.add(suite);
      declaredSelected.add(suite);
      addReason(suite, "自身");
    }
  }
  // ① covers 声明：套件声明覆盖了 changed 文件。
  for (const file of changedList) {
    for (const suite of coveredBy.get(file) ?? []) {
      selected.add(suite);
      declaredSelected.add(suite);
      addReason(suite, `covers: ${file}`);
    }
  }
  // ② spawn/read：条目按 by 指向的套件源码归属（tests/suites/x-selftest.mjs → x）。
  for (const entry of Array.isArray(spawnRead) ? spawnRead : []) {
    if (typeof entry !== "object" || entry === null || !changedSet.has(entry.file)) continue;
    for (const source of Array.isArray(entry.by) ? entry.by : []) {
      const suite = suiteNameOf(source);
      if (suite !== null) {
        selected.add(suite);
        declaredSelected.add(suite);
        addReason(suite, `spawn/read: ${entry.file}`);
      }
    }
  }
  // ③ import/DI 闭包：套件可达任一 changed 文件（不依赖 covers）。
  for (const [file] of graph instanceof Map ? graph : Object.entries(graph ?? {})) {
    const suite = suiteNameOf(file);
    if (suite === null) continue;
    const reached = reachableFrom(graph, file);
    for (const changedFile of changedList) {
      if (reached.has(changedFile)) {
        selected.add(suite);
        addReason(suite, `可达: ${changedFile}`);
      }
    }
  }

  // 反向不变量：只保留「确实到达/声明了某个 changed 文件」的套件。
  const suites = [...selected]
    .filter((suite) => {
      if (declaredSelected.has(suite)) return true;
      const suiteFile = `tests/suites/${suite}-selftest.mjs`;
      const reached = graph instanceof Map && graph.has(suiteFile) ? reachableFrom(graph, suiteFile) : new Set();
      return changedList.some((file) => reached.has(file));
    })
    .sort();
  const kept = new Set(suites);
  for (const suite of [...reasons.keys()]) if (!kept.has(suite)) reasons.delete(suite);
  return { suites, violations, reasons, reason: suites.length === 0 && violations.length === 0 ? "没有套件可达这些改动（已登记，但都不在 import/DI/声明路径上）" : "" };
}

/**
 * 变异 ⇒ 选择器（2026-12-12 P2）：每条变异的目标文件必须让它的 expect 所属套件被选中。
 * select(files) 返回 { suites, violations }；问题三类：
 *   missing-suite（expect 名没有套件映射）、violation（该文件未登记）、miss（select 没选中 expect 套件）。
 */
export function selectionProblems({ mutations = [], expectToSuite = new Map(), select } = {}) {
  const map = expectToSuite instanceof Map ? expectToSuite : new Map(Object.entries(expectToSuite ?? {}));
  const problems = [];
  for (const mutation of Array.isArray(mutations) ? mutations : []) {
    const file = typeof mutation?.file === "string" && mutation.file !== "" ? mutation.file : entryName();
    const expect = String(mutation?.expect ?? "");
    const suite = map.get(expect);
    if (suite === undefined) {
      problems.push({ mutation: mutation?.name ?? "?", file, expect, suite: null, kind: "missing-suite" });
      continue;
    }
    const selected = select([file]);
    const suites = Array.isArray(selected?.suites) ? selected.suites : [];
    if (suites.includes(suite)) continue;
    const violations = Array.isArray(selected?.violations) ? selected.violations : [];
    problems.push({ mutation: mutation?.name ?? "?", file, expect, suite, kind: violations.length > 0 ? "violation" : "miss" });
  }
  return problems;
}
