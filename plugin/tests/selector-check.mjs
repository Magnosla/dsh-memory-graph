// 变异 ⇒ 选择器 对拍（2026-12-12 P2，只读）：每条变异的目标文件，必须让它 expect 所属的套件被选中。
// 用法：node tests/selector-check.mjs [--baseline=<verify 输出>]
// 没给 baseline 就自跑 node tests/verify.mjs --verbose（约 65s）；本脚本不写树。
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { catalog } from "../lib/verify/catalog.mjs";
import { parseMutationTable } from "../lib/mutation-table.mjs";
import { selectSuites, selectionProblems } from "../lib/select-suites.mjs";
import { selectionInputs } from "../lib/selection-graph.mjs";
import { SUITES } from "./suite-list.mjs";
import { loadComposerSources, scanDiEdges } from "./di-edges-scan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..");
const baselineArg = process.argv.find((arg) => arg.startsWith("--baseline="));

let baselineText;
if (baselineArg !== undefined) {
  baselineText = readFileSync(baselineArg.slice("--baseline=".length), "utf8");
} else {
  console.log("没给 --baseline，自己跑一轮 verify（约 65s）…");
  const run = spawnSync(process.execPath, [join(PLUGIN, "tests", "verify.mjs"), "--verbose"], {
    cwd: PLUGIN,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.status !== 0) {
    console.error(`verify 没跑通（exit ${run.status ?? "?"}）：先修它再对拍。`);
    process.exit(2);
  }
  baselineText = String(run.stdout ?? "");
}

const view = catalog({ selftestText: baselineText });
const mutations = parseMutationTable(readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8"));
const opaque = process.argv.includes("--opaque");
const inputs = selectionInputs(PLUGIN, {
  suites: SUITES,
  scanDiEdges,
  loadComposerSources,
  opaqueRoots: opaque ? ["index.js"] : [],
});
const select = (files) => selectSuites({ changed: files, ...inputs });
const checkable = opaque ? mutations.filter((mutation) => view.expectToSuite.has(mutation.expect)) : mutations;
const skipped = mutations.length - checkable.length;
const problems = selectionProblems({ mutations: checkable, expectToSuite: view.expectToSuite, select });
const label = opaque ? "选择器对拍（opaque index.js）" : "选择器对拍";

if (problems.length > 0) {
  console.error(`${label}：${problems.length} 条变异没被 expect 套件选中（共 ${checkable.length} 条，跳过 ${skipped} 条 expect 无映射）`);
  for (const problem of problems) {
    console.error(`  ${problem.mutation} ${problem.file} → ${problem.suite ?? "(expect 无映射)"} 缺选（${problem.kind}）`);
  }
  process.exit(1);
}
console.log(`${label}：${checkable.length} 条变异全部被 expect 套件选中（covers ${inputs.covers.size} 套件，断言 ${view.assertions.length} 条，跳过 ${skipped} 条 expect 无映射）`);
