// 生产 import 图与受影响集：改动的文件 → 谁受影响。
//
// 两层规则（见评审与设计）：
//   第一层：改动的文件 + 直接 import 它的模块——必测；
//   第二层：只有该文件的**导出面**变了，才继续下探它的下游。
// 导出面用静态文本比对（名字/种类/参数表），它近似“对外接口”，不证明行为没变；
// 所以核心行为文件（index、ledger、text-io、write-guard）不走两层，一律全量。
//
// 2026-12-02 从 lib/affected.mjs 拆出：那里同时装着「生产 import 图」「测试图」「变异表解析」三件事，
// 每轮改选择器都要在一个文件里跳三次。affected.mjs 保留测试图与受影响套件，并对这里做转发，
// 所以既有 importer 不需要改 import 语句。
//
// 选择逻辑本身是纯函数（不读盘）；建图的两处（buildGraph、buildTestGraph）例外。
// 2026-11-20 从 tests/ 搬进 lib：变异只准针对生产文件（评审与设计「断言与变异」）。

import { existsSync, readdirSync } from "./fs-kernel.mjs";
import { join, posix } from "node:path";
import { readText } from "./text-io.mjs";
import { GATED_DIRS } from "./layers.mjs";
import { posixPath } from "./guard-path.mjs";
import { sanitize } from "./policy-scan.mjs";
import { entryFileNames } from "./paths.mjs";

// 2026-12-10（P6）：不再导出 ENTRY_FILES——入口集合按需从 paths.entryFileNames() 现取。

const RESERVED_NAMES = new Set(["default"]);

/** 从源码里猜导出面：名字 + 种类 + 参数表。只做文本近似，不执行。 */
export function exportSurface(source) {
  const code = String(source ?? "").replace(/\/\/.*$/gm, "");
  const out = [];
  for (const hit of code.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(([^)]*)\)/g)) {
    out.push(`fn ${hit[1]}(${hit[2].replace(/\s+/g, " ").trim()})`);
  }
  for (const hit of code.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z0-9_$]+)/g)) {
    out.push(`var ${hit[1]}`);
  }
  for (const hit of code.matchAll(/export\s+class\s+([A-Za-z0-9_$]+)/g)) {
    out.push(`class ${hit[1]}`);
  }
  for (const hit of code.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of hit[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name.length > 0) out.push(`ref ${name}`);
    }
  }
  if (/export\s+default\b/.test(code)) out.push("default");
  return out.filter((line) => !RESERVED_NAMES.has(line)).sort().join("\n");
}

/** 相对 import → 插件内相对路径（"lib/x.mjs"）。
 *  2026-12-05（C-6）：先剥注释（sanitize 复用 policy-scan 的词法状态机）——注释里的
 *  `import "./x.mjs"` 曾在图里造出幻影边（policy-scan→atomic、gate→gate）。 */
export function importsOf(source) {
  const out = [];
  for (const hit of sanitize(source, { keepStrings: true }).matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
    out.push(posixPath(hit[1]));
  }
  return out;
}

export function walkSource(dir, rel) {
  // 夹具/副本里可能缺某个层目录（测试用的小树）：跳过，不崩。
  if (!existsSync(join(dir, rel))) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = posix.join(rel, entry.name);
    return entry.isDirectory() ? walkSource(dir, next) : [next];
  });
}

/** 运行期源文件 → 相对 import 列表。tests/ 不入图（测试工具变了会全量）。 */
export function buildGraph(pluginDir) {
  const files = [
    ...readdirSync(pluginDir).filter((name) => /\.(mjs|js)$/.test(name)),
    ...GATED_DIRS.flatMap((dir) => walkSource(pluginDir, dir).filter((rel) => rel.endsWith(".mjs"))),
  ];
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

export function importersOf(graph, file) {
  const out = [];
  for (const [from, deps] of graph) {
    if (deps.includes(file)) out.push(from);
  }
  return out;
}

/** 反向闭包：谁 import 它、谁 import 那些…… */
export function downstream(graph, files) {
  const seen = new Set(files);
  const queue = [...files];
  while (queue.length > 0) {
    const file = queue.shift();
    for (const importer of importersOf(graph, file)) {
      if (!seen.has(importer)) {
        seen.add(importer);
        queue.push(importer);
      }
    }
  }
  return [...seen];
}

/** 正向闭包：从 roots 出发，沿 import 边走（谁被它们 import）。 */
export function forwardClosure(graph, roots) {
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

/**
 * 计算受影响文件集。
 * - 删除 / 新增 / 读不到当前源码，三种情况分开处理（2026-12-02）：
 *   删除：只选它自己（变异条目即使还在也打不到文件，由锚点预检点名）；
 *   新增：只选它自己 + 现在的 importer（要让新文件生效必须改 import，那次改动已在集合里）；
 *   读不到当前源码：唯一的真盲区，仍按全量。
 * - 核心文件 → 全量；
 * - 导出面变了 → 下探到底；没变 → 只到直接 importer。
 * 返回 { files, full }；full=true 时 files 就是全部节点。
 *
 * `oldSourcesKnown=false`（没有快照）时所有文件都像"新增"，那种情况下不做差分判断，仍然全量。
 */
export function computeAffected({
  changed,
  graph,
  oldSources,
  newSources,
  entrySurfaceChanged = true,
  entryFiles = new Set(entryFileNames()),
  oldSourcesKnown = true,
}) {
  const all = [...graph.keys()];
  const files = new Set();
  let full = false;
  for (const file of changed) {
    if (!graph.has(file)) {
      // 删除：它的连带在 importer 上，而 importer 必然改了 import 语句 → 已在 changed 里。
      files.add(file);
      continue;
    }
    if (newSources?.[file] === undefined) {
      full = true; // 读不到当前源码：算不出接口变化，这是唯一的真盲区。
      continue;
    }
    if (!oldSourcesKnown) {
      full = true;
      continue;
    }
    if (oldSources?.[file] === undefined) {
      // 新增文件（2026-12-02 起不再拉全表）：全量跑的是旧代码的变异，验不了新文件，
      // 只是耗时（实测 1.9 分钟）。新文件自己的变异会在这里被选中；没有条目由 plan 点名承认。
      files.add(file);
      for (const importer of importersOf(graph, file)) files.add(importer);
      continue;
    }
    if (entryFiles.has(file)) {
      // 入口没有 importer，下游传不过去；它的“基”就是组装面。
      // 基没变 → 按“接口没变”处理；基变了 → 外面看到的东西变了，全量。
      if (entrySurfaceChanged) {
        full = true;
        continue;
      }
      files.add(file);
      continue;
    }
    files.add(file);
    for (const importer of importersOf(graph, file)) files.add(importer);
    if (exportSurface(oldSources[file]) !== exportSurface(newSources[file])) {
      for (const down of downstream(graph, [file])) files.add(down);
    }
  }
  return full ? { files: all, full: true } : { files: [...files].sort(), full: false };
}
