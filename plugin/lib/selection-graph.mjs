// 套件选择图（2026-12-12，§L）：构造 selectSuites 的输入（生产 import 图 + tests 图 + DI 边）。
//
// DI 扫描器与 SUITES 由调用方注入；本文件只 import lib（lib/ 与 tests/ 分层）。
// 注入缺省时只有生产 import 图与 tests 图，没有 DI 边与 covers。
import { join, posix } from "node:path";
import { buildGraph, importsOf, walkSource } from "./import-graph.mjs";
import { gatedFiles } from "./change-set.mjs";
import { readText } from "./text-io.mjs";

export function buildSelectionGraph(pluginDir, { scanDiEdges = null, loadComposerSources = null, opaqueRoots = [] } = {}) {
  const graph = buildGraph(pluginDir);
  const testFiles = walkSource(pluginDir, "tests").filter((file) => file.endsWith(".mjs"));
  const known = new Set([...graph.keys(), ...testFiles]);
  for (const file of testFiles) {
    const deps = [];
    for (const spec of importsOf(readText(join(pluginDir, file)))) {
      const resolved = posix.normalize(posix.join(posix.dirname(file), spec));
      const withExt = known.has(resolved) ? resolved : `${resolved}.mjs`;
      if (known.has(withExt) && !deps.includes(withExt)) deps.push(withExt);
    }
    graph.set(file, deps);
  }
  if (typeof scanDiEdges === "function" && typeof loadComposerSources === "function") {
    try {
      const { edges } = scanDiEdges({ composerSources: loadComposerSources(pluginDir) });
      const add = (from, to) => {
        if (!from || !to) return;
        if (!graph.has(from)) graph.set(from, []);
        if (!graph.get(from).includes(to)) graph.get(from).push(to);
      };
      for (const edge of edges) {
        add(edge.composer, edge.factoryModule);
        add(edge.factoryModule, edge.depModule);
      }
    } catch {
      // DI 扫描坏不阻断选择：import 闭包仍然成立（与旧 gate 同一处理）。
    }
  }
  for (const root of Array.isArray(opaqueRoots) ? opaqueRoots : []) {
    if (graph.has(root)) graph.set(root, []);
  }
  return graph;
}

export function selectionInputs(pluginDir, { suites = [], scanDiEdges = null, loadComposerSources = null, opaqueRoots = [] } = {}) {
  const readJson = (rel) => {
    try {
      return JSON.parse(readText(join(pluginDir, rel)));
    } catch {
      return null;
    }
  };
  const spawnRead = readJson("immunity/tables/spawn-read.json")?.entries ?? [];
  const untested = readJson("immunity/exemptions/untested.json");
  return {
    graph: buildSelectionGraph(pluginDir, { scanDiEdges, loadComposerSources, opaqueRoots }),
    existing: new Set(gatedFiles(pluginDir)),
    covers: new Map(
      (Array.isArray(suites) ? suites : []).map((suite) => [suite.name, Array.isArray(suite.module.covers) ? suite.module.covers : []]),
    ),
    spawnRead,
    untested: untested?.entries ?? [],
    };
}
