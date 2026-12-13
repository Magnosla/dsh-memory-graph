// 套件选择器（2026-12-12，§L 核心）：纯函数，只回答「这次改动该跑哪些套件」。
//
// 输入：changed 文件列表；graph（file → import/DI 依赖，含 tests）；covers（suite → 声明覆盖的文件）；
//       spawnRead / untested（声明表的条目数组）。
// 规则：
//   完备：套件沿 graph 能到达任一 changed 文件 → 必须选中；
//   保守：changed 文件没有出现在任何登记（covers/spawn-read/untested）→ violation（不静默空）；
//   已删：existing 给出现树文件集时，**不在现树的 changed 文件视为已登记**——登记源都要求文件存在，
//         已删文件无法登记；不豁免会让每次删文件都停在 violation，逼人维护一份「已删清单」。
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

/** 不需要运行期套件的登记文件：地图/参数/开关/补丁。为什么放行见上方 registered 的逐条注释。 */
const NON_SOURCE_FILES = new Set(["file-map.json", "params.json", "switches.json", PATCH_FILE]);

/** files：spawnRead/untested 条目或字符串。 */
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

function standardSelect({ changed = [], graph = new Map(), covers = new Map(), spawnRead = [], untested = [], existing = null } = {}) {
  const reasons = new Map();
  const changedList = [...new Set((Array.isArray(changed) ? changed : []).filter((file) => typeof file === "string" && file !== ""))];
  if (changedList.length === 0) return { suites: [], violations: [], reasons, reason: "无改动" };
  // 边界：只改 package.json / 纯文档 → 不跑任何套件（没有运行期入口）；why 见 NON_SOURCE_FILES。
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
  const coveredBy = new Map();
  for (const [suite, files] of covers instanceof Map ? covers : Object.entries(covers ?? {})) {
    for (const file of filesOf(Array.isArray(files) ? files : [])) {
      if (!coveredBy.has(file)) coveredBy.set(file, new Set());
      coveredBy.get(file).add(suite);
    }
  }
  const registered = (file) =>
    (existing instanceof Set && !existing.has(file)) || // 已删文件：登记源都要求存在，见头注③
    coveredBy.has(file) ||
    spawnFiles.has(file) ||
    untestedFiles.has(file) ||
    // 非源码改动：没有运行期入口，套件选择不因它们变；逐条 why 见 NON_SOURCE_FILES。
    file.startsWith("tests/") || // 测试文件/套件自身：由测试流程与套件自身承接
    file.endsWith(".md") || // 文档：无运行期入口
    file === packageJsonName() || // 版本/元数据：无运行期入口
    NON_SOURCE_FILES.has(file) || // 地图/参数/开关/补丁：配置，不 import
    file.startsWith("locale/"); // 文案资源：无运行期入口

  // 保守：改动文件没有任何登记 → violation（即使它在图里也不许静默空选）。
  // 测试文件/文档不算「没登记」：套件文件自身归自己，其它 tests 文件与 .md 由测试/文档流程承接。
  const violations = changedList
    .filter((file) => !registered(file))
    .map((file) => ({ file, kind: "violation", why: "没有登记：covers / spawn-read / untested 都不含它；补登记或改回被覆盖的路径" }));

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
/**
 * 双模式选择（批9）：grades 是文件级档位 Map（direct/indirect/loaded/none，来自 covers-evidence-scan 的 fileGrades）。
 * - 能判断（F 档位 direct/indirect 且至少一条 covers 声明）→ 新模式：只按 covers + spawn-read + 套件自身，**不**走 import 闭包；
 * - 判断不了（loaded/none/无声明）→ 旧模式：import 闭包照旧。
 * 每次同时算旧模式（standardSelect 全量）做影子对拍：旧有新无的套件只记 warnings，不判红。
 */
export function selectSuites({ grades = null, ...inputs } = {}) {
  const standard = standardSelect(inputs);
  if (grades === null || grades === undefined) return standard;
  const gradeOf = grades instanceof Map ? (file) => grades.get(file) : (file) => grades?.[file];
  const changedList = [...new Set((Array.isArray(inputs.changed) ? inputs.changed : []).filter((file) => typeof file === "string" && file !== ""))];
  const qualified = changedList.filter((file) => gradeOf(file) === "direct" || gradeOf(file) === "indirect");
  if (qualified.length === 0) return standard;
  const covers = inputs.covers instanceof Map ? inputs.covers : new Map(Object.entries(inputs.covers ?? {}));
  const spawnRead = Array.isArray(inputs.spawnRead) ? inputs.spawnRead : [];
  const selected = new Set();
  for (const file of changedList) {
    if (!qualified.includes(file)) {
      for (const suite of standardSelect({ ...inputs, changed: [file] }).suites) selected.add(suite);
      continue;
    }
    for (const [suite, files] of covers) {
      if (Array.isArray(files) && files.includes(file)) selected.add(suite);
    }
    for (const entry of spawnRead) {
      if (entry?.file !== file) continue;
      for (const source of Array.isArray(entry.by) ? entry.by : []) {
        const name = /^tests\/suites\/(.+)-selftest\.mjs$/.exec(String(source));
        if (name !== null) selected.add(name[1]);
      }
    }
    const self = /^tests\/suites\/(.+)-selftest\.mjs$/.exec(file);
    if (self !== null) selected.add(self[1]);
  }
  return {
    ...standard,
    suites: [...selected].sort(),
    warnings: standard.suites.filter((suite) => !selected.has(suite)),
    selectionMode: "two-mode",
    gradeByFile: Object.fromEntries(changedList.map((file) => [file, gradeOf(file) ?? "none"])),
  };
}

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
