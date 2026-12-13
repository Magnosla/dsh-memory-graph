// 闸门分级与调用顺序：用假 runner，不真跑 selftest/变异。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, PLUGIN } from "../harness.mjs";
import { readChecked, textSha, writeTextAtomicChecked } from "../../lib/atomic.mjs";
import { baselineRestoreLines, classify, coverageLine, createGate, declReportDir, declReportStep, failureLines, instanceLoadedAtOf, partitionSelection, restoreBaselineAfterReloadFailure, runSelftestStep, shadowSelection, suiteReasonLines, shouldPrintCoverage, treeHash, writeFailureDigest, GATE_SPEC, gateCli, gateStepNames } from "../../gate.mjs";
import { helpText, parseArgs } from "../../lib/cli-args.mjs";
import { aggregateParallel } from "../../lib/verify/parallel.mjs";
import { verdictLine } from "../../lib/verify/refuse.mjs";
import { selectSuites, selectionProblems } from "../../lib/select-suites.mjs";
import { buildSelectionGraph, selectionInputs } from "../../lib/selection-graph.mjs";
import { parseMutationTable } from "../../lib/mutation-table.mjs";
import { DECL_POINTS as LIB_DECL_POINTS } from "../../immunity/tables/decl-points.mjs";
import { gatedFiles, needsPageRefresh, needsReload, pkgRuntimeFingerprint, runtimeFiles, stableTreeHash } from "../../lib/change-set.mjs";
import { PATCH_FILE, clientName, entryFileNames, entryName, isEntryFile } from "../../lib/paths.mjs";
import { upgradePlan } from "../../lib/upgrade.mjs";
import { clearMarker, hasMarker, readBaseline, setMarker, writeBaseline } from "../../immunity/state.mjs";
import { createBackupGuard } from "../../lib/backup-guard.mjs";
import { isUnder } from "../../lib/guard-path.mjs";
import { duplicateMutationIds, expectProblems } from "../../lib/verify/expects.mjs";
import { judgeAlive } from "../../lib/verify/judge.mjs";
import { MUTATION_TIMEOUT_MS, SELFTEST_TIMEOUT_MS, timedOut } from "../../lib/verify/timeouts.mjs";
import { logicChanged, reloadDecision } from "../../lib/gate-steps.mjs";
import { FULL, decide } from "../../lib/verify/plan.mjs";
import { expectNameProblems } from "../../lib/gate-report.mjs";
import { readLoadState } from "../../lib/load-state.mjs";
import { isInstanceFresh } from "../../lib/code-freshness.mjs";
import { protocolAuthority } from "../../lib/inject.mjs";
import { failureLine } from "../../lib/reload-monitor.mjs";

export const covers = [
  "gate.mjs",
  "reload.mjs",
  "lib/gate-report.mjs",
  "lib/gate-steps.mjs",
  "lib/upgrade.mjs",
  "lib/reload-monitor.mjs",
  "immunity/state.mjs",
  "lib/verify/expects.mjs",
  "lib/verify/timeouts.mjs",
  "lib/cli-args.mjs",
  "lib/check-names.mjs",
  "lib/select-suites.mjs",
  "lib/change-set.mjs",
  "lib/verify/judge.mjs",
  "lib/selection-graph.mjs",
  "lib/verify/parallel.mjs",
  "lib/atomic.mjs",
  "lib/backup-guard.mjs",
  "lib/code-freshness.mjs",
  "lib/guard-path.mjs",
  "lib/inject.mjs",
  "lib/load-state.mjs",
  "lib/mutation-table.mjs",
  "lib/paths.mjs",
  "lib/verify/plan.mjs",
  "lib/verify/refuse.mjs",
];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "memory-gate-"));
  for (const sub of ["lib", "organs", "domains", "tools", "wire", "tests", "immunity/tables"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "index.js"), "import './lib/a.mjs';\n", "utf8");
  writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 1;\n", "utf8");
  writeFileSync(join(dir, "tools", "b.mjs"), "import '../lib/a.mjs';\n", "utf8");
  writeFileSync(join(dir, "tests", "suite-list.mjs"), "export const SUITES = [];\n", "utf8");
  writeFileSync(join(dir, "sync-docs.mjs"), "\n", "utf8");
  writeFileSync(join(dir, "tests", "selftest.mjs"), "\n", "utf8");
  writeFileSync(join(dir, "immunity", "tables", "mutations.mjs"), "\n", "utf8");
  // 夹具要长得像真树：gate 的金丝雀审计读它；缺了会让桩报告触发「自检可能被跳过」的假警报。
  writeFileSync(join(dir, "tests", "self-check.json"), `${JSON.stringify({ canaries: 2 })}\n`, "utf8");
  return dir;
}


// gate 的共享前置都在模块级（fixture 等）；这里的 prologue 只保持契约形状。
async function prologue() {}

async function block_G01() {
  // 套件选择器（2026-12-12，§L）：合成图六例——import 闭包、covers-only、spawn-only、violation、边界、反向。
  {
    const graph = new Map([
      ["tests/suites/a-selftest.mjs", ["lib/b.mjs"]],
      ["tests/suites/b-selftest.mjs", ["lib/only-covers.mjs"]],
      ["tests/suites/c-selftest.mjs", ["lib/unreached.mjs"]],
      ["lib/b.mjs", []],
      ["lib/only-covers.mjs", []],
      ["lib/unreached.mjs", []],
    ]);
    const covers = new Map([["a", ["lib/only-covers.mjs"]]]);
    const spawnRead = [{ file: "tools/spawn-only.mjs", by: ["tests/suites/b-selftest.mjs"], kind: "spawn" }];
    check(
      "选择器：import 闭包（改 B → 选中 import 它的 A，不靠 covers）",
      JSON.stringify(selectSuites({ changed: ["lib/b.mjs"], graph, covers: new Map() }).suites) === JSON.stringify(["a"]),
    );
    check(
      "选择器：只被 covers 声明 → 选中",
      JSON.stringify(selectSuites({ changed: ["lib/only-covers.mjs"], graph: new Map(), covers }).suites) === JSON.stringify(["a"]),
    );
    const withCovers = selectSuites({ changed: ["lib/only-covers.mjs"], graph: new Map(), covers });
    check(
      "选择器：reasons 记下 covers 来源",
      (withCovers.reasons.get("a") ?? []).includes("covers: lib/only-covers.mjs"),
    );
    const selfSuite = selectSuites({ changed: ["tests/suites/a-selftest.mjs"], graph, covers: new Map() });
    check(
      "选择器：reasons 记下「自身」",
      (selfSuite.reasons.get("a") ?? []).includes("自身"),
    );
    check(
      "选择器：只被 spawn 声明 → 选中",
      JSON.stringify(selectSuites({ changed: ["tools/spawn-only.mjs"], graph: new Map(), covers: new Map(), spawnRead }).suites) ===
        JSON.stringify(["b"]),
    );
    const violation = selectSuites({ changed: ["lib/unreached.mjs"], graph, covers: new Map() });
    check(
      "选择器：完全未登记的文件 → violation（不静默空）",
      violation.violations.length === 1 && violation.violations[0].file === "lib/unreached.mjs" && violation.violations[0].kind === "violation",
      JSON.stringify(violation),
    );
    const boundary = selectSuites({ changed: ["package.json"], graph, covers: new Map() });
    check(
      "选择器：只改 package.json → 空选择 + reason",
      boundary.suites.length === 0 && boundary.reason.includes("package.json"),
      JSON.stringify(boundary),
    );
    const reverse = selectSuites({ changed: ["lib/b.mjs"], graph, covers: new Map() });
    check(
      "选择器：不选不可达套件（反向）",
      !reverse.suites.includes("c") && reverse.suites.length === 1,
      JSON.stringify(reverse),
    );
    const deleted = selectSuites({ changed: ["lib/deleted.mjs"], graph: new Map(), covers: new Map(), existing: new Set() });
    check(
      "选择器：已删文件（现树没有）不产生 violation",
      deleted.violations.length === 0,
      JSON.stringify(deleted),
    );
    // 批9：双模式（direct 只走 covers；loaded 回退旧模式；影子差异只 warning）
    const twoGraph = new Map([
      ["tests/suites/b-selftest.mjs", ["lib/only-covers.mjs"]],
      ["lib/only-covers.mjs", []],
    ]);
    const twoCovers = new Map([["a", ["lib/only-covers.mjs"]]]);
    const directMode = selectSuites({ changed: ["lib/only-covers.mjs"], graph: twoGraph, covers: twoCovers, grades: new Map([["lib/only-covers.mjs", "direct"]]) });
    check(
      "选择器：direct 文件只走新模式（covers/spawn/自身，不走 import 闭包）",
      JSON.stringify(directMode.suites) === JSON.stringify(["a"]) && directMode.selectionMode === "two-mode",
      JSON.stringify(directMode),
    );
    check(
      "选择器：影子差异只记 warning（旧有新无的 b 不判红、只列出）",
      JSON.stringify(directMode.warnings) === JSON.stringify(["b"]) && directMode.violations.length === 0,
      JSON.stringify(directMode),
    );
    const loadedMode = selectSuites({ changed: ["lib/only-covers.mjs"], graph: twoGraph, covers: twoCovers, grades: new Map([["lib/only-covers.mjs", "loaded"]]) });
    check(
      "选择器：loaded 文件回退旧模式（import 闭包照旧）",
      loadedMode.selectionMode === undefined && JSON.stringify(loadedMode.suites) === JSON.stringify(["a", "b"]),
      JSON.stringify(loadedMode),
    );
    const noneMode = selectSuites({ changed: ["lib/only-covers.mjs"], graph: twoGraph, covers: twoCovers, grades: new Map([["lib/only-covers.mjs", "none"]]) });
    check(
      "选择器：none 档位也回退旧模式（不凭空缩集合）",
      noneMode.selectionMode === undefined && JSON.stringify(noneMode.suites) === JSON.stringify(["a", "b"]),
      JSON.stringify(noneMode),
    );

    const deletedWithImporter = selectSuites({
      changed: ["lib/deleted.mjs", "lib/importer.mjs"],
      graph: new Map([
        ["tests/suites/a-selftest.mjs", ["lib/importer.mjs"]],
        ["lib/importer.mjs", []],
      ]),
      covers: new Map([["a", ["lib/importer.mjs"]]]),
      existing: new Set(["lib/importer.mjs"]),
    });
    check(
      "选择器：删文件 + 导入方同批 → 仍选中导入方套件",
      JSON.stringify(deletedWithImporter.suites) === JSON.stringify(["a"]) && deletedWithImporter.violations.length === 0,
      JSON.stringify(deletedWithImporter),
    );
  }

}

async function block_G02() {
  // 变异 ⇒ 选择器（2026-12-12 P2）：假 select 覆盖 选中 / 漏选 / violation 三例。
  {
    const mutations = [
      { name: "M-ok", file: "lib/ok.mjs", expect: "断言 A" },
      { name: "M-miss", file: "lib/miss.mjs", expect: "断言 A" },
      { name: "M-violation", file: "lib/violation.mjs", expect: "断言 A" },
    ];
    const expectToSuite = new Map([["断言 A", "a"]]);
    const fakeSelect = (files) => {
      if (files.includes("lib/ok.mjs")) return { suites: ["a"], violations: [] };
      if (files.includes("lib/violation.mjs")) return { suites: [], violations: [{ file: "lib/violation.mjs", kind: "violation" }] };
      return { suites: [], violations: [] };
    };
    const problems = selectionProblems({ mutations, expectToSuite, select: fakeSelect });
    check(
      "选择器对拍：选中/漏选/violation 三例各归其位",
      problems.length === 2 &&
        problems.some((item) => item.mutation === "M-miss" && item.kind === "miss") &&
        problems.some((item) => item.mutation === "M-violation" && item.kind === "violation"),
      JSON.stringify(problems),
    );
  }

}

async function block_G03() {
  // 影子选择（2026-12-12 P2）：index.js 作 opaque root——不展开它的 import，但自身改动仍可达。
  {
    const dir = mkdtempSync(join(tmpdir(), "opaque-root-"));
    try {
      mkdirSync(join(dir, "lib"), { recursive: true });
      mkdirSync(join(dir, "tests", "suites"), { recursive: true });
      mkdirSync(join(dir, "immunity", "tables"), { recursive: true });
      writeFileSync(join(dir, "index.js"), 'import "./lib/only-via-index.mjs";\n', "utf8");
      writeFileSync(join(dir, "lib", "only-via-index.mjs"), "export const x = 1;\n", "utf8");
      writeFileSync(join(dir, "tests", "suites", "a-selftest.mjs"), 'import "../../index.js";\n', "utf8");
      const normal = selectSuites({ changed: ["lib/only-via-index.mjs"], graph: buildSelectionGraph(dir) });
      const opaque = selectSuites({
        changed: ["lib/only-via-index.mjs"],
        graph: buildSelectionGraph(dir, { opaqueRoots: ["index.js"] }),
      });
      check(
        "影子选择：index.js 不展开后，只经它可达的文件不再选中上游套件",
        normal.suites.includes("a") && !opaque.suites.includes("a"),
        JSON.stringify({ normal: normal.suites, opaque: opaque.suites }),
      );
      const opaqueSelf = selectSuites({ changed: ["index.js"], graph: buildSelectionGraph(dir, { opaqueRoots: ["index.js"] }) });
      check(
        "影子选择：index.js 自身改动仍选中 import 它的套件",
        opaqueSelf.suites.includes("a"),
        JSON.stringify(opaqueSelf),
      );
      const partitioned = shadowSelection({
        changed: ["lib/with-evidence.mjs", "lib/without-evidence.mjs"],
        mutationFiles: new Set(["lib/with-evidence.mjs"]),
        selectNormal: () => ({ suites: ["conservative"], violations: [], reasons: new Map() }),
        selectOpaque: () => ({ suites: ["truncated"], violations: [], reasons: new Map() }),
      });
      check(
        "影子选择：有变异证据的走截断、无证据的底座走保守",
        JSON.stringify(partitioned.suites) === '["conservative","truncated"]' &&
          partitioned.evidence.join(",") === "lib/with-evidence.mjs" &&
          partitioned.conservative.join(",") === "lib/without-evidence.mjs",
        JSON.stringify(partitioned),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G04() {
  // 执行选择切默认（2026-12-12 P2）：证据分区——仅证据文件 = opaque；证据 + 底座 = 并集。
  {
    const mutationFiles = new Set(
      parseMutationTable(readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8")).map((mutation) => mutation.file ?? entryName()),
    );
    const normalInputs = selectionInputs(PLUGIN, {});
    const opaqueInputs = selectionInputs(PLUGIN, { opaqueRoots: ["index.js"] });
    const selectNormal = (files) => selectSuites({ changed: files, ...normalInputs });
    const selectOpaque = (files) => selectSuites({ changed: files, ...opaqueInputs });
    const evidenceOnly = partitionSelection({ changed: ["lib/change-set.mjs"], mutationFiles, selectNormal, selectOpaque });
    const opaqueChangeSet = selectSuites({ changed: ["lib/change-set.mjs"], ...opaqueInputs });
    const normalChangeSet = selectSuites({ changed: ["lib/change-set.mjs"], ...normalInputs });
    check(
      "执行选择：仅有证据文件时等于 opaque 选择（不含仅经 index 可达的套件）",
      JSON.stringify(evidenceOnly.suites) === JSON.stringify(opaqueChangeSet.suites) &&
        normalChangeSet.suites.length > opaqueChangeSet.suites.length,
      JSON.stringify({ exec: evidenceOnly.suites, opaque: opaqueChangeSet.suites, normal: normalChangeSet.suites }),
    );
    const fsNormal = selectSuites({ changed: ["lib/fs-kernel.mjs"], ...normalInputs });
    const mixed = partitionSelection({ changed: ["lib/change-set.mjs", "lib/fs-kernel.mjs"], mutationFiles, selectNormal, selectOpaque });
    const expected = [...new Set([...opaqueChangeSet.suites, ...fsNormal.suites])].sort();
    check(
      "执行选择：证据 + 无证据混合 = 两者并集（底座闭包不被截断）",
      JSON.stringify(mixed.suites) === JSON.stringify(expected) &&
        mixed.suites.length > opaqueChangeSet.suites.length &&
        mixed.conservative.length === 1,
      JSON.stringify({ mixed: mixed.suites, expected }),
    );
    // 2026-12-13：recall 是变异覆盖文件（证据文件），opaque 选择会清零 index 出边；
    // relations/messages 必须在 covers 里显式声明 recall，否则改 recall 时两家不跑。
    // 这里只查声明数据（不 import suite-list——那会改归属可达性，撞 test-owners）。
    // 用 split('"') 而不是含引号的正则：literalCheckNames 是字符串字面量扫描器，
    // 正则里出现裸引号会打乱它的配对，让本文件后面所有断言名"消失"。
    const coversOf = (rel) => {
      const text = readFileSync(join(PLUGIN, rel), "utf8");
      const start = text.indexOf("export const covers = [");
      const end = start < 0 ? -1 : text.indexOf("];", start);
      if (start < 0 || end < 0) return [];
      const parts = text.slice(start, end).split('"');
      return parts.filter((_, index) => index % 2 === 1);
    };
    const relationsCovers = coversOf("tests/suites/relations-selftest.mjs");
    const messagesCovers = coversOf("tests/suites/messages-selftest.mjs");
    check(
      "执行选择：relations/messages 的 covers 显式含 domains/recall.mjs（opaque 不靠 index）",
      relationsCovers.includes("domains/recall.mjs") && messagesCovers.includes("domains/recall.mjs"),
      JSON.stringify({ relations: relationsCovers, messages: messagesCovers }),
    );
  }

}

async function block_G05() {
  // harness 拆分（2026-12-12 P1）：公共断言工具不得静态依赖插件入口；
  // 需要 apply 的 makeHarness 只许从 tests/plugin-harness.mjs 进。
  {
    const harnessSource = readFileSync(join(PLUGIN, "tests", "harness.mjs"), "utf8");
    check(
      "公共 harness 不依赖插件入口",
      !harnessSource.includes("../index.js"),
      "tests/harness.mjs 仍出现 ../index.js（公共断言工具又被绑回插件入口）",
    );
    const testFiles = [];
    const walkTests = (rel) => {
      for (const entry of readdirSync(join(PLUGIN, rel), { withFileTypes: true })) {
        const next = `${rel}/${entry.name}`;
        if (entry.isDirectory()) walkTests(next);
        else if (next.endsWith(".mjs")) testFiles.push(next);
      }
    };
    walkTests("tests");
    const wrongImports = [];
    for (const rel of testFiles) {
      const source = readFileSync(join(PLUGIN, rel), "utf8");
      for (const hit of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        if (!/\bmakeHarness\b/.test(hit[1])) continue;
        if (!hit[2].endsWith("plugin-harness.mjs")) wrongImports.push(`${rel} → ${hit[2]}`);
      }
      for (const hit of source.matchAll(/import\s+makeHarness\s+from\s*["']([^"']+)["']/g)) {
        if (!hit[1].endsWith("plugin-harness.mjs")) wrongImports.push(`${rel} → ${hit[1]}`);
      }
    }
    check(
      "makeHarness 的使用者从 plugin-harness 导入",
      wrongImports.length === 0,
      wrongImports.join("；"),
    );
  }

}

async function block_G06() {
  // lib/cli-args（2026-12-12 统一参数解析）：parseArgs 五例 + gate 侧三例。
  {
    const spec = {
      flags: [
        { name: "x", type: "string" },
        { name: "num", type: "number" },
        { name: "flag", type: "boolean" },
        { name: "tag", type: "string", repeatable: true },
      ],
      positionals: [{ name: "first" }],
    };
    check("cli-args：--x=1", parseArgs(["--x=1"], spec).values.x === "1");
    check("cli-args：--x 1", parseArgs(["--x", "1"], spec).values.x === "1");
    check("cli-args：-- 之后全部进 rest", JSON.stringify(parseArgs(["--x", "1", "--", "a", "b"], spec).rest) === JSON.stringify(["a", "b"]));
    const unknown = parseArgs(["--bogus"], spec);
    check(
      "cli-args：未知 flag 进 errors（带出路句）",
      unknown.errors.length === 1 && unknown.errors[0].includes("未知参数 --bogus") && unknown.errors[0].includes("--help"),
      JSON.stringify(unknown.errors),
    );
    check("cli-args：--help 只置 help", parseArgs(["--help"], spec).help === true);
    check("gate CLI：--bogus 报错（未知参数）", gateCli(["--bogus"]).errors.some((line) => line.includes("未知参数 --bogus")), JSON.stringify(gateCli(["--bogus"]).errors));
    check("gate CLI：--allow-full=why 仍被识别", gateCli(["--allow-full=why"]).allowFull === "--allow-full=why");
    check(
      "gate CLI：--help 打印可用参数",
      gateCli(["--help"]).help === true && helpText(GATE_SPEC).includes("--mutation") && helpText(GATE_SPEC).includes("--allow-full"),
      helpText(GATE_SPEC),
    );
  }
}

async function block_G07() {
  // 2026-12-10（E-03 / 批 5.5）：入口判据只认 isEntryFile；三处「入口名清单」都是它的派生。
  // 红例：entryFileNames 返回内部数组本体（不是副本）→ push 污染 → 第一条红；
  // 把白名单/集合写成字面量数组 → 后两条红；isEntryFile 放宽成认 `lib/index.js` → 第二条红。
  {
    const copy = entryFileNames();
    copy.push("x.mjs");
    check(
      "E-03 entryFileNames 是副本（改返回数组不动常量）",
      entryFileNames().length === 2 && entryFileNames().includes(entryName()) && entryFileNames().includes(clientName()),
      entryFileNames().join(","),
    );
    check(
      "E-03 入口判据只认两个裸名",
      isEntryFile(entryName()) &&
        isEntryFile(clientName()) &&
        !isEntryFile(`lib/${entryName()}`) &&
        !isEntryFile("index.mjs") &&
        !isEntryFile(""),
      `${entryName()}/${clientName()}`,
    );
    // 2026-12-10（P6）：HOST_WHITELIST / ENTRY_FILES 的裸导出已删，消费方问
    // paths.entryFileNames() + isEntryFile（同一条判据）。
    check(
      "E-03 入口名清单就是 isEntryFile 认的那两个",
      entryFileNames().length === 2 && entryFileNames().every(isEntryFile),
      entryFileNames().join(","),
    );
  }
}

async function block_G08() {
  // 2026-12-10（M-05）：load-state 的 loadedAt 只有在 pid 活着时才算当前实例的证据。
  // 红例：把 instanceLoadedAtOf 改回 `Date.parse(state.loadedAt)` → 死 pid/缺 pid 两条红；
  // 那会让「根本没有实例」被读成「实例已是最新」，gate 走「无需重载」跳过重载。
  {
    const newer = "2099-01-01T00:00:00.000Z";
    check("M-05 死 pid 的 loadedAt 不认", !Number.isFinite(instanceLoadedAtOf({ pid: 424242, loadedAt: newer }, () => false)));
    check("M-05 缺 pid 的 loadedAt 不认", !Number.isFinite(instanceLoadedAtOf({ loadedAt: newer }, () => true)));
    check("M-05 活 pid 的 loadedAt 才认", Number.isFinite(instanceLoadedAtOf({ pid: 424242, loadedAt: newer }, () => true)));
    check(
      "M-05 gate 的无需重载分支用 pid 校验后的 loadedAt",
      readFileSync(new URL("../../gate.mjs", import.meta.url), "utf8").includes("instanceLoadedAtOf(state)"),
      "",
    );
    // 端到端入口（2026-12-10 / 批 5.6）：真写一份 load-state.json（死 pid + 比实例新的 loadedAt），
    // 走 gate 取实例 loadedAt 的同一入口：instanceLoadedAtOf(readLoadState(root)) 必须是 NaN，
    // 于是 isInstanceFresh 为 false → gate 不会走「无需重载」分支。
    // 红例：入口改回 `Date.parse(state.loadedAt)` → 第一条红（NaN 变成 2099 的有限值、fresh=true）。
    const dir = mkdtempSync(join(tmpdir(), "memory-m05-"));
    try {
      const newest = Date.now() - 60_000;
      writeFileSync(
        join(dir, "load-state.json"),
        JSON.stringify({ phase: "loaded", pid: 99999999, loadedAt: newer, version: "9.9.9" }),
        "utf8",
      );
      const deadAt = instanceLoadedAtOf(readLoadState(dir));
      check(
        "M-05 死 pid 的 load-state 不走「无需重载」",
        !Number.isFinite(deadAt) && !isInstanceFresh({ loadedAt: deadAt, newest }),
        JSON.stringify({ deadAt, fresh: isInstanceFresh({ loadedAt: deadAt, newest }) }),
      );
      // 对照：活 pid + 新 loadedAt → 会走「无需重载」（证明上面不是恒 false）。
      writeFileSync(
        join(dir, "load-state.json"),
        JSON.stringify({ phase: "loaded", pid: process.pid, loadedAt: new Date().toISOString(), version: "9.9.9" }),
        "utf8",
      );
      const liveAt = instanceLoadedAtOf(readLoadState(dir));
      check(
        "M-05 活 pid 的 load-state 才走「无需重载」（对照）",
        Number.isFinite(liveAt) && isInstanceFresh({ loadedAt: liveAt, newest }),
        JSON.stringify({ liveAt, fresh: isInstanceFresh({ loadedAt: liveAt, newest }) }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G09() {
  // 2026-12-11（GA-N2）：reload.mjs 的 freshness 早退也要先校验 pid 活着。M-05 只修了 gate 那条
  // 「无需重载」分支；CLI 这条继续用裸 Date.parse，死 pid 残留的 loadedAt 会让它判「实例已是最新」
  // 而空转——同一份 load-state、同一句话，两处判据分家。现有断言只钉了 gate 的入口，没钉 reload。
  // 红例：把该行改回 `Date.parse(String(state?.loadedAt ?? ""))` → 两条红（源码 + 同一入口判定）。
  {
    const reloadSource = readFileSync(join(PLUGIN, "reload.mjs"), "utf8");
    check(
      "GA-N2 reload.mjs 的 freshness 早退用 instanceLoadedAtOf（pid 校验）",
      /instanceLoadedAtOf\(\s*state\s*\)/.test(reloadSource) && !/Date\.parse\(\s*String\(state\?\.loadedAt/.test(reloadSource),
      "",
    );
    const dir = mkdtempSync(join(tmpdir(), "memory-ga-n2-"));
    try {
      const newest = Date.now() - 60_000;
      writeFileSync(
        join(dir, "load-state.json"),
        JSON.stringify({ phase: "loaded", pid: 99999999, loadedAt: 9_999_999_999_999, version: "9.9.9" }),
        "utf8",
      );
      const loadedAt = instanceLoadedAtOf(readLoadState(dir));
      check(
        "GA-N2 死 pid 的 load-state 经 reload 同一入口不判 fresh",
        /instanceLoadedAtOf\(\s*state\s*\)/.test(reloadSource) && !isInstanceFresh({ loadedAt, newest }),
        JSON.stringify({ loadedAt, fresh: isInstanceFresh({ loadedAt, newest }) }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G10() {
  // 2026-12-07：测试期树哈希守卫（selftest 用它判断「测试跑的时候有人改文件」）。
  {
    const dir = fixture();
    try {
      const before = stableTreeHash(dir);
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 2;\n", "utf8");
      const after = stableTreeHash(dir);
      check("测试期树哈希：改文件后必须变", before !== after, `${before}/${after}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G11() {
  // 2026-12-07：重载失败标记的健康行话术（纯函数）：带时间与去哪看。
  const failureText = failureLine({ at: "2026-12-07T11:01:49.319Z", by: "gate" });
  check(
    "重载失败话术带时间与去向",
    /上次重载未激活（\d{2}:\d{2}:\d{2}，gate）/.test(failureText) && failureText.includes("hmr-events.jsonl"),
    failureText,
  );
  check("没有失败标记时健康行不加话", failureLine(null) === "" && failureLine({}) === "", failureLine({}));
  // 2026-12-02（C-9）：表解析原先没有哨兵，格式一漂移就解析出 0 条、这道闸静默变绿。
  {
    const sentinelDir = mkdtempSync(join(tmpdir(), "expect-sentinel-"));
    try {
      mkdirSync(join(sentinelDir, "tests"), { recursive: true });
      mkdirSync(join(sentinelDir, "immunity", "tables"), { recursive: true });
      writeFileSync(
        join(sentinelDir, "immunity", "tables", "mutations.mjs"),
        '  {"name":"M1 甲","expect":"断言甲"},\n  {"name":"M2 乙" "expect":"断言乙"},\n',
        "utf8",
      );
      writeFileSync(join(sentinelDir, "out.txt"), "  ok    断言甲\n", "utf8");
      const problems = expectNameProblems(sentinelDir, join(sentinelDir, "out.txt"));
      check(
        "变异表解析哨兵：格式漂移被点出",
        problems.length === 1 && /解析不出/.test(problems[0]),
        JSON.stringify(problems),
      );
    } finally {
      rmSync(sentinelDir, { recursive: true, force: true });
    }
  }
}

async function block_G12() {
  // 2026-12-05（M-10）：起点标记的锚点正则必须与真实表同形。旧正则漏了引号，真表上数出 0 个锚点，
  // `anchors > 0` 的哨兵整段失效——格式漂移时静默绿。真表与一条「冒号后有空格」的漂移各钉一次。
  {
    const realTable = readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8");
    const anchors = (realTable.match(/"name"\s*:\s*"M\d+/g) ?? []).length;
    const objects = (realTable.match(/\{"name":"M/g) ?? []).length;
    check("真实变异表：起点标记锚点数与对象数一致", anchors > 0 && anchors === objects, `${anchors}/${objects}`);
  }
  {
    const driftDir = mkdtempSync(join(tmpdir(), "expect-anchor-"));
    try {
      mkdirSync(join(driftDir, "tests"), { recursive: true });
      mkdirSync(join(driftDir, "immunity", "tables"), { recursive: true });
      writeFileSync(
        join(driftDir, "immunity", "tables", "mutations.mjs"),
        '  {"name":"M1 甲","expect":"断言甲"},\n  {"name": "M2 乙","expect":"断言乙"},\n',
        "utf8",
      );
      writeFileSync(join(driftDir, "out.txt"), "  ok    断言甲\n", "utf8");
      const problems = expectNameProblems(driftDir, join(driftDir, "out.txt"));
      check(
        "变异表起点标记漂移：冒号后空格被点出",
        problems.length === 1 && /起点标记漂移/.test(problems[0]),
        JSON.stringify(problems),
      );
    } finally {
      rmSync(driftDir, { recursive: true, force: true });
    }
  }
}

async function block_G13() {
  // 2026-12-10（GA-3）；2026-12-12（§L 前置 5）：断言名改用 tests/suites 字面量扫描，不再读本次输出。
  // 选跑时输出只含跑过的套件——按输出核对会把「没跑到的断言」判成不存在（假红）。
  {
    const dir = mkdtempSync(join(tmpdir(), "expect-missing-list-"));
    try {
      mkdirSync(join(dir, "tests", "suites"), { recursive: true });
      mkdirSync(join(dir, "immunity", "tables"), { recursive: true });
      writeFileSync(
        join(dir, "immunity", "tables", "mutations.mjs"),
        '  {"name":"M1 甲","expect":"断言甲"},\n',
        "utf8",
      );
      writeFileSync(join(dir, "tests", "suites", "a-selftest.mjs"), 'check("断言甲");\n', "utf8");
      const noOut = expectNameProblems(dir, join(dir, "out.txt"));
      check(
        "断言清单不做输出哨兵（静态扫描即可核）：源里有名字、输出没跑 → 不假红",
        noOut.length === 0,
        JSON.stringify(noOut),
      );
      writeFileSync(
        join(dir, "immunity", "tables", "mutations.mjs"),
        '  {"name":"M1 甲","expect":"断言不存在"},\n',
        "utf8",
      );
      const mismatch = expectNameProblems(dir, join(dir, "out.txt"));
      check(
        "expect 名对不上：静态扫描同样红（行为一致）",
        mismatch.length === 1 && mismatch[0].expect === "断言不存在",
        JSON.stringify(mismatch),
      );
      // 表驱动断言名：名字是真字面量，但不在 check( 相邻位置（作为数组元素传给循环/helper）。
      // 输出是补充源：输出里有、字面量扫描没有的名字也必须被认。
      writeFileSync(
        join(dir, "immunity", "tables", "mutations.mjs"),
        '  {"name":"M1 甲","expect":"表驱动名字"},\n',
        "utf8",
      );
      writeFileSync(join(dir, "out.txt"), "== fixture-suite\n  ok    表驱动名字\n", "utf8");
      const tableDriven = expectNameProblems(dir, join(dir, "out.txt"));
      check(
        "表驱动断言名：字面量集之外由 selftest 输出补认（不误报）",
        tableDriven.length === 0,
        JSON.stringify(tableDriven),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G14() {
  // GA-N1（2026-12-12）：restore 的语义是「覆盖本轮自己写的 baseline」，不该带版本校验。
  // 旧实现用 writeTextAtomicChecked(checked.sha)——而唯一走 restore 的路径在本轮里必已覆盖 baseline
  // → 恒 STALE、吞错却照印「已回写」。这里先钉「真写成功」。
  {
    const dir = mkdtempSync(join(tmpdir(), "baseline-restore-"));
    try {
      const path = join(dir, ".gate-baseline.json");
      const original = '{"version":1,"files":{"old":1}}\n';
      writeFileSync(path, original, "utf8");
      const checked = readChecked(path);
      // 模拟本轮成功路径已经覆盖过 baseline
      writeFileSync(path, '{"version":1,"files":{"new":1}}\n', "utf8");
      let conflict = null;
      try {
        restoreBaselineAfterReloadFailure({ baselinePath: path, checked });
      } catch (error) {
        conflict = error;
      }
      check(
        "GA-N1：restore 覆盖本轮写过的 baseline（无条件写，不判 STALE）",
        conflict === null && readFileSync(path, "utf8") === original,
        String(conflict?.message ?? "没写回"),
      );
      // 写失败要抛（调用方据此区分「通道断」），且不假装成功。
      let failed = null;
      try {
        restoreBaselineAfterReloadFailure({
          baselinePath: path,
          checked,
          write: () => {
            throw new Error("EIO");
          },
        });
      } catch (error) {
        failed = error;
      }
      check(
        "GA-N1：restore 写失败会抛（供调用方判「通道断」）",
        failed !== null && String(failed.message).includes("EIO"),
        String(failed?.message ?? "没有报错"),
      );
      let removed = false;
      restoreBaselineAfterReloadFailure({ baselinePath: join(dir, "none.json"), checked: null, remove: () => { removed = true; } });
      check("baseline 读入时就不存在：删掉而不是凭空写（GA-4）", removed === true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G15() {
  // GA-N1：健康行区分「可重试（baseline 已回写）」与「通道断（restore 也失败）」。
  const failureAt = "2026-12-07T11:01:49.319Z";
  check(
    "GA-N1：健康行说「已回写、可重试」",
    failureLine({ at: failureAt, by: "gate", restored: true }).includes("baseline 已回写") &&
      failureLine({ at: failureAt, by: "gate", restored: true }).includes("下一次 node gate.mjs 会再试"),
    failureLine({ at: failureAt, by: "gate", restored: true }),
  );
  check(
    "GA-N1：健康行说「通道断、需人介入」",
    failureLine({ at: failureAt, by: "gate", restored: false }).includes("通道断") &&
      failureLine({ at: failureAt, by: "gate", restored: false }).includes("手跑 node gate.mjs"),
    failureLine({ at: failureAt, by: "gate", restored: false }),
  );
}

async function block_G16() {
  // GA-N1：打印面——「已回写」只在成功分支出现；失败只印通道断。
  const restoredLines = baselineRestoreLines({ restored: true });
  check(
    "GA-N1：成功才印「已回写」",
    restoredLines.error === null && String(restoredLines.info).includes("已回写"),
    JSON.stringify(restoredLines),
  );
  const brokenLines = baselineRestoreLines({ restored: false, error: new Error("EIO") });
  check(
    "GA-N1：失败不印「已回写」、只印「通道断」",
    brokenLines.info === null && brokenLines.error.includes("通道断") && !brokenLines.error.includes("已回写"),
    JSON.stringify(brokenLines),
  );
}

async function block_G17() {
  // 2026-12-02（H-3）：注入总预算 0 曾被 `|| undefined` 兜成默认值，配置错误永不可见。
  check("注入预算 0 被指为不合法", protocolAuthority({ protocol: "x", budget: 0 }).includes("不合法"));
  // 2026-12-02（C-3）：「哪些目录算代码」只有一份出处（lib/layers.mjs 的 GATED_DIRS）。
  // 原先 logicChanged 自带一份正则、漏了 immunity/，同一次 gate 里 classify 却判它 C 必跑 selftest。
  check("逻辑改动：immunity/ 也算（与 classify 同源）", logicChanged(["immunity/snapshot.mjs"]) === true);
  check("逻辑改动：根级 .mjs 也算", logicChanged(["reload.mjs"]) === true);
  check("逻辑改动：文档不算", logicChanged(["手册.md"]) === false);
  // 2026-12-02（T-1）：全量原因按「算不算得出」分档，不按文案里有没有某个词。
  const unknownFull = decide({
    changed: ["lib/x.mjs"],
    full: true,
    fullReasons: [FULL.snapshotRows.text],
    selectedCount: 0,
    allowFull: null,
  });
  check("判不出（快照不可用）：停", unknownFull.stop === true && unknownFull.code === 2, unknownFull.message ?? "");
  const computedFull = decide({
    changed: ["lib/x.mjs"],
    full: true,
    fullReasons: [FULL.codeClosure.text],
    selectedCount: 3,
    allowFull: null,
  });
  check("可判的全量（代码闭包）：不停", computedFull.stop === false, computedFull.message ?? "");
  // 超时（2026-12-02，M-10①）：判据是「我们自己掐的」，不是「status 为空」——子进程自己崩也是空。
  check("超时判定：ETIMEDOUT 认得出来", timedOut({ status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } }) === true);
  check("超时判定：普通失败不算超时", timedOut({ status: 1 }) === false && timedOut({ status: null }) === false);
  check(
    "超时阈值：变异档不低于全量档",
    SELFTEST_TIMEOUT_MS >= 60_000 && MUTATION_TIMEOUT_MS >= SELFTEST_TIMEOUT_MS,
    `${SELFTEST_TIMEOUT_MS}/${MUTATION_TIMEOUT_MS}`,
  );
}

async function block_G18() {
  // 根 CLI 是执行逻辑：改了必须跑 selftest，不能按文档跳过。
  check("根 CLI 按 C 级分级", classify(["gate.mjs"]) === "C", classify(["gate.mjs"]));
  check("文档仍是 A 级", classify(["导航.md"]) === "A", classify(["导航.md"]));
  check("client.js 需要刷新页面", needsPageRefresh("client.js") === true && needsReload("client.js", new Set()) === false, "");
  // 2026-12-05（低19）：补丁文件进 hash 输入（改 patch 不再报「0 改动」）；图标也要刷新页面。
  check("cordis.patch.yml 进改动集", gatedFiles(PLUGIN).includes(PATCH_FILE), "");
  // 2026-12-06：看见不够——改 patch 必须触发重载（加载期输入，不在 import 闭包里）。
  check("cordis.patch.yml 改动要重载（加载期输入）", needsReload(PATCH_FILE, new Set()) === true, "");
  check(
    "重载判定：只改 patch 也要重载",
    reloadDecision({ changed: [PATCH_FILE], baseline: null, pkgNow: null, runtime: new Set() }).reload === true,
    "",
  );
  check("icon.svg 需要刷新页面", needsPageRefresh("icon.svg") === true && needsReload("icon.svg", new Set()) === false, "");
  // 默认链路不跑变异，但 expect 写错名（或断言被改名）必须当场红：静态核名的纯函数。
  check(
    "变异 expect 名不存在被点出",
    expectProblems({ mutations: [{ name: "M1", expect: "根本没这条断言" }], assertions: ["真实断言"] }).length === 1,
  );
  check(
    "变异 expect 名存在时通过",
    expectProblems({ mutations: [{ name: "M1", expect: "真实断言" }], assertions: ["真实断言"] }).length === 0,
  );
}

async function block_G19() {
  // 编号唯一：M129 撞号（v2.7.8 与 v2.8.0）没人发现；M57 / M57b 是合法后缀变体。
  check("变异编号重复被点出", duplicateMutationIds([{ name: "M1 甲" }, { name: "M1 乙" }]).length === 1);
  check("M57 与 M57b 不算撞号", duplicateMutationIds([{ name: "M57 甲" }, { name: "M57b 乙" }]).length === 0);
  // 判定器活性：默认链路不跑变异，但判定器会不会分辨真/假必须被单元级钉住。
  check("判定器活性检查通过", judgeAlive() === true);
  // 闭包判重载：lib/ 下并非个个进插件进程（lib/doc-policy.mjs 只被 CLI 读）。
  {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "lib", "cli-only.mjs"), "// only the CLI reads this\n", "utf8");
      const runtime = runtimeFiles(dir);
      check(
        "闭包内文件：需要重载",
        needsReload("index.js", runtime) === true && needsReload("lib/a.mjs", runtime) === true,
        [...runtime].join(", "),
      );
      check("闭包外的 lib 文件不重载（doc-policy 类误报）", needsReload("lib/cli-only.mjs", runtime) === false, "");
      check("根 CLI 不在闭包", needsReload("gate.mjs", runtime) === false, "");
      check("只改 files 的 package.json 不需要重载", needsReload("package.json", runtime) === false, "");
      check(
        "package.json 只认运行期字段：改 version/files 指纹不变、改 exports 指纹变",
        pkgRuntimeFingerprint({ version: "1.0.0", files: ["a"] }) ===
          pkgRuntimeFingerprint({ version: "1.0.0", files: ["b"] }) &&
          pkgRuntimeFingerprint({ version: "1.0.0" }) === pkgRuntimeFingerprint({ version: "1.0.1" }) &&
          pkgRuntimeFingerprint({ exports: {} }) !== pkgRuntimeFingerprint({ exports: { ".": "./index.js" } }),
        "",
      );
      const versionOnly = reloadDecision({
        changed: ["package.json"],
        baseline: { pkgRuntime: pkgRuntimeFingerprint({ version: "1.0.0" }) },
        pkgNow: pkgRuntimeFingerprint({ version: "1.0.1" }),
        runtime: new Set(["index.js"]),
      });
      check(
        "只改版本不触发重载",
        versionOnly.reload === false && versionOnly.reason.includes("非运行期"),
        versionOnly.reason,
      );
      // 2026-12-08：客户端文件是浏览器侧运行期代码——不重载宿主，但理由必须给出「刷新页面」。
      const clientOnly = reloadDecision({
        changed: ["client.js"],
        baseline: { pkgRuntime: pkgRuntimeFingerprint({ version: "1.0.0" }) },
        pkgNow: pkgRuntimeFingerprint({ version: "1.0.0" }),
        runtime: new Set(["index.js"]),
      });
      check(
        "只改客户端文件：不重载但要求刷新页面",
        clientOnly.reload === false && clientOnly.refreshPage === true && clientOnly.reason.includes("刷新页面"),
        clientOnly.reason,
      );
      check(
        "只改客户端文件不再说「运行期代码未变」",
        !clientOnly.reason.includes("运行期代码未变"),
        clientOnly.reason,
      );
      const clientWithPkg = reloadDecision({
        changed: ["client.js", "package.json"],
        baseline: { pkgRuntime: pkgRuntimeFingerprint({ version: "1.0.0" }) },
        pkgNow: pkgRuntimeFingerprint({ version: "1.0.1" }),
        runtime: new Set(["index.js"]),
      });
      check(
        "客户端改动与只改版本同时出现：两条理由都在",
        clientWithPkg.reload === false &&
          clientWithPkg.refreshPage === true &&
          clientWithPkg.reason.includes("刷新页面") &&
          clientWithPkg.reason.includes("非运行期"),
        clientWithPkg.reason,
      );
      const iconOnly = reloadDecision({ changed: ["icon.svg"], baseline: null, pkgNow: null, runtime: new Set() });
      check(
        "只改图标也要刷新页面",
        iconOnly.refreshPage === true && iconOnly.reason.includes("刷新页面"),
        iconOnly.reason,
      );
      const cliOnly = reloadDecision({ changed: ["gate.mjs"], baseline: null, pkgNow: null, runtime: new Set() });
      check(
        "只改 CLI：不重载也不刷新",
        cliOnly.reload === false && cliOnly.refreshPage === false && cliOnly.reason.includes("不需要刷新页面"),
        cliOnly.reason,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G20() {
  // 变异早停后的续跑（2026-12-02：拆 gate 时 unrunCount 被漏搬，默认链路跑不到这条分支，
  // 于是 ReferenceError 潜伏了一版。这条断言就是让那条分支真的跑一次）。
  {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 2;\n", "utf8");
      writeBaseline(join(dir, ".gate-baseline.json"), {
        files: { ...treeHash(dir), "lib/a.mjs": "stale" },
        entrySurface: null,
      });
      const reportPath = join(dir, "report.json");
      const resumed = [];
      const fakeRun = (label) => {
        if (label === "doc-check" || label === "verify") return 0;
        if (label === "mutation:changed") {
          writeFileSync(
            reportPath,
            JSON.stringify({ results: [{ ran: false }, { ran: false }], selected: 1, total: 2, canaries: 2 }),
            "utf8",
          );
          return 1;
        }
        if (label === "mutation:resume") {
          resumed.push(label);
          return 0;
        }
        return 0;
      };
      await createGate({ pluginDir: dir, mutation: true, run: fakeRun, mutationReportPath: reportPath, log: () => {} }).execute();
      check("变异早停后自动续跑", resumed.length === 1, JSON.stringify(resumed));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const upgrade = upgradePlan();
  check(
    "升级清单：四项名字与四条实机逐条对得上",
    JSON.stringify(upgrade.checks) === '["doc-check","params","selftest","check-injection"]' &&
      upgrade.live.length === 4 &&
      upgrade.live.every((line) => typeof line === "string" && line.trim() !== ""),
    JSON.stringify(upgrade),
  );
  check("分级：lib 是 C", classify(["lib/a.mjs"]) === "C", classify(["lib/a.mjs"]));
  check("分级：index 是 D", classify(["index.js"]) === "D", classify(["index.js"]));

}

async function block_G21() {
  // 失败必须回显细节：这是失败分支，绿色时看不出来（2026-11-20 用户要求补检）。
  {
    const dir = mkdtempSync(join(tmpdir(), "memory-gate-fail-"));
    try {
      const logs = [];
      const fake = (label, args, capture) => {
        writeFileSync(capture, "  FAIL 假断言细节 — 实际值甲乙\n通过 1 项，失败 1 项\n", "utf8");
        return 1;
      };
      check(
        "gate 红时控制台回显断言名",
        runSelftestStep({ run: fake, selftestPath: "x", outPath: join(dir, "out.txt"), log: (s) => logs.push(String(s)) }) === false &&
          logs.join("\n").includes("假断言细节"),
        logs.join(" | "),
      );
      check(
        "gate 红时详情不进控制台（归失败摘要文件）",
        !logs.join("\n").includes("实际值甲乙"),
        logs.join(" | "),
      );
      const missing = [];
      check(
        "回显失败时说明细节缺失",
        runSelftestStep({
          run: () => 1,
          selftestPath: "x",
          outPath: join(dir, "nope", "out.txt"),
          log: (s) => missing.push(String(s)),
        }) === false && missing.join("").includes("细节缺失"),
        missing.join(""),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G22() {
  // 失败摘要必须落盘：stdout 会被截断、被管道过滤（2026-11-22 真被吞过一次）。
  // 2026-11-23 起还要带「失败变异名」与「!! 块」（工具坏/预检失败）：这两类只出现在变异输出里，报表里没有。
  {
    const { readFileSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "memory-gate-digest-"));
    try {
      const outPath = join(dir, "out.txt");
      writeFileSync(outPath, "  FAIL 假断言细节 — 实际值甲乙\n通过 1 项，失败 1 项\n", "utf8");
      const mutationOutPath = join(dir, "mutation-out.txt");
      writeFileSync(
        mutationOutPath,
        "金丝雀通过：2 条\n\n!! 预检失败：\n- M999 锚点坏了（lib/x.mjs）\n\n- M999（期望「x」未红）\n",
        "utf8",
      );
      const digestPath = writeFailureDigest({
        ok: false,
        level: "B",
        changed: ["lib/a.mjs"],
        ran: ["selftest"],
        selftestOutPath: outPath,
        mutationReportPath: join(dir, "no-report.json"),
        mutationOutPath,
        log: () => {},
      });
      const text = digestPath === null ? "" : readFileSync(digestPath, "utf8");
      check(
        "gate 失败写出摘要文件（含 FAIL 详情）",
        digestPath !== null && digestPath.includes("dsh-gate-failure") && text.includes("FAIL 假断言细节") && text.includes("实际值甲乙"),
        text.slice(0, 200),
      );
      check(
        "失败摘要带失败变异名与错误块",
        text.includes("- M999（期望「x」未红）") && text.includes("M999 锚点坏了（lib/x.mjs）"),
        text.slice(-200),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G23() {
  // 变异输出去噪：只留 `- M` 摘要行与 `!!` 块（块内到空行）。
  {
    const fixtureText = [
      "金丝雀通过：2 条",
      "",
      "== M290（lib/x.mjs）",
      "   mode=full  exit=1",
      "",
      "!! 预检失败：",
      "- M999 锚点坏了（lib/x.mjs）",
      "",
      "有 1 个变异失败（没命中指定断言）：",
      "- M999（期望「x」未红）",
    ].join("\n");
    const picked = failureLines(fixtureText);
    check(
      "变异失败要点：只取 - M 行与 !! 块（块内到空行）",
      picked.join("|") === "!! 预检失败：|- M999 锚点坏了（lib/x.mjs）|- M999（期望「x」未红）",
      JSON.stringify(picked),
    );
  }
  check("分级：tests 是 B", classify(["tests/selftest.mjs"]) === "B", classify(["tests/selftest.mjs"]));
  check("分级：文档是 A", classify(["手册.md"]) === "A", classify(["手册.md"]));

}

async function block_G24() {
  // 验证状态有主：baseline 只落登记字段；标记的置/清在同一个模块。
  const stateDir = mkdtempSync(join(tmpdir(), "memory-state-"));
  try {
    writeBaseline(join(stateDir, "b.json"), {
      files: { "a": "1" },
      entrySurface: "h",
      mutation: { selected: 2, total: 3, full: false },
      rogue: true,
    });
    const state = readBaseline(join(stateDir, "b.json"));
    check("baseline 只落登记的字段", state !== null && state.mutation.selected === 2 && !("rogue" in state), JSON.stringify(state));
    setMarker(stateDir, 1);
    check("标记：置后存在", hasMarker(stateDir));
    clearMarker(stateDir);
    check("标记清后不存在", !hasMarker(stateDir), "清标记没生效");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }

}

async function block_G25() {
  // 覆盖行：mutation 缺失（undefined）时不能崩——早退对象就是这种形状。
  let line;
  try {
    line = coverageLine({ mutation: undefined });
  } catch {
    line = "CRASH";
  }
  check("覆盖行：mutation 缺失时不崩", line === "变异：按需（--mutation）", line);
  // 2026-12-13：mutation:check 是静态检查，不等于"跑了变异"——只有 mutation:changed/resume 才算。
  const onlyCheck = coverageLine({ mutation: undefined, ran: ["mutation:check"] });
  check("覆盖行：只跑了 mutation:check 不算「变异跑了」", onlyCheck === "变异：按需（--mutation）", onlyCheck);
  const ranChanged = coverageLine({ mutation: undefined, ran: ["mutation:changed"] });
  check("覆盖行：真跑了 mutation:changed 才说「没留下报表」", ranChanged === "变异：跑了但没留下报表", ranChanged);
  check(
    "覆盖行：有覆盖时带块标记",
    coverageLine({ mutation: { selected: 2, total: 3, full: false } }) === "变异：选中 2/3（块）",
    coverageLine({ mutation: { selected: 2, total: 3, full: false } }),
  );

  const dir = fixture();
  try {
    const baselinePath = join(dir, ".gate-baseline.json");
    writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");

    // 改 lib/a.mjs 的函数体（导出面不变）：C 级，变异只跑 --changed。
    writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 2;\n", "utf8");
    const calls = [];
    const gateLogs = [];
    const reportPath = join(dir, "mutation-report.json");
    writeFileSync(join(dir, ".gate-marker"), "t", "utf8");
    const gate = createGate({
      pluginDir: dir,
      mutation: true,
      baselinePath,
      mutationReportPath: reportPath,
      log: (line) => gateLogs.push(String(line)),
      run: (label, args, capture) => {
        calls.push([label, args.join(" "), capture]);
        if (label.startsWith("mutation")) {
          writeFileSync(reportPath, JSON.stringify({ selected: 2, total: 5, full: false, canaries: 2 }), "utf8");
        }
        return 0;
      },
    });
    const result = await gate.execute();
    check("金丝雀数吻合时不报警", !gateLogs.join("\n").includes("自检代码警告"), gateLogs.join(" | "));
    check("改代码：doc-check + verify + 选择性变异都跑", result.ran.join(",") === "doc-check,verify,mutation:changed", result.ran.join(","));
    check(
      "选择性变异带上 --changed",
      calls.some(([, args]) => args.includes("--changed=lib/a.mjs")),
      JSON.stringify(calls),
    );
    check("gate 默认 fail-fast", calls.some(([, args]) => args.includes("--fail-fast")), JSON.stringify(calls));
    // 失败要点（- M / !!）只在变异输出里：这一步必须把输出收到文件，否则失败时无据可查（2026-11-23）。
    check(
      "变异步把输出收到文件（失败时有据可查）",
      calls.some(([label, , capture]) => label === "mutation:changed" && typeof capture === "string" && capture.length > 0),
      JSON.stringify(calls.map(([label, , capture]) => [label, capture])),
    );
    check("变异复用 gate 的基线输出", calls.some(([, args]) => args.includes("--baseline=")), JSON.stringify(calls));
    check("成功后写新 baseline", JSON.parse(readFileSync(baselinePath, "utf8")).files["lib/a.mjs"] === treeHash(dir)["lib/a.mjs"], "");
    check("成功后清标记（下一轮要重新快照）", !existsSync(join(dir, ".gate-marker")), "标记还在：下一轮的改前备份会被跳过");
    check("baseline 记了变异覆盖", readBaseline(baselinePath)?.mutation?.selected === 2, JSON.stringify(readBaseline(baselinePath)));
    const snapshotCalls = [];
    const backupAfter = createBackupGuard({
      markerPath: join(dir, ".gate-marker"),
      insidePluginTree: (t) => isUnder(dir, t),
      workspaceRoot: dir,
      backupsDir: join(dir, "backups"),
      snapshotFn: () => {
        snapshotCalls.push(1);
        writeFileSync(join(dir, ".gate-marker"), "t", "utf8");
      },
    });
    check(
      "gate 成功后守卫重新拍快照",
      backupAfter({ name: "edit", arguments: { file_path: join(dir, "lib", "a.mjs") } }) === undefined &&
        snapshotCalls.length === 1,
      String(snapshotCalls.length),
    );
    check("运行时改动 → 提示重载", result.reload === true, "");

    // 再跑一次且没改动：不跑任何闸门。
    const again = await createGate({ pluginDir: dir, baselinePath, run: () => 0 }).execute();
    check("无改动时不跑 selftest/变异，但仍查文档", again.ran.join(",") === "doc-check" && again.ok === true, again.ran.join(","));
    check("无改动路径返回完整形状", again.mutation === null && again.refreshPage === false, JSON.stringify(again));
    // 2026-12-12（P1）：显式 --full 且无改动不再早退——必须真的跑全量验证。
    // 用独立夹具：同一夹具里再跑一轮会与上一轮补拍撞「同一秒」，baseline 的 mutation 字段不同 → 树不同。
    const fullDir = fixture();
    try {
      const fullBaselinePath = join(fullDir, ".gate-baseline.json");
      writeFileSync(fullBaselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(fullDir) })}\n`, "utf8");
      const fullLogs = [];
      const fullAgain = await createGate({
        pluginDir: fullDir,
        baselinePath: fullBaselinePath,
        full: true,
        log: (line) => fullLogs.push(String(line)),
        run: () => 0,
      }).execute();
      check(
        "--full 且无改动仍跑全量：doc-check + verify",
        fullAgain.ran.includes("doc-check") && fullAgain.ran.includes("verify"),
        fullAgain.ran.join(","),
      );
      check(
        "--full 且无改动时变异不静默跳过（打印显式命令）",
        fullLogs.some((line) => line.includes("--full 且无改动")),
        JSON.stringify(fullLogs),
      );
    } finally {
      rmSync(fullDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

}

async function block_G26() {
  // 2026-12-09（GA-2）：接受态快照失败会保留 marker，提示「重跑 gate」——但 baseline 已先写，
  // 重跑是 changed=0 早退，什么也不拍；marker 还在，下一次改前的守卫也不会补。
  // 组合场景：marker 存在 + changed=0 → 早退前必须补拍接受态快照，拿到回滚点后才清 marker。
  {
    const dir = fixture();
    try {
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, ".gate-marker"), "t", "utf8");
      const gate = createGate({ pluginDir: dir, baselinePath, run: () => 0 });
      const result = await gate.execute();
      const backupsDir = join(dir, "backups");
      const batches = existsSync(backupsDir)
        ? readdirSync(backupsDir).filter((name) => /^\d{8}-\d{4,6}$/.test(name))
        : [];
      check(
        "GA-2：marker 存在且无改动，早退前仍补拍接受态快照",
        result.changed.length === 0 && batches.length === 1,
        `changed=${result.changed.length} batches=${JSON.stringify(batches)}`,
      );
      check(
        "GA-2：补拍成功后清掉 marker（下一轮改前重新备份）",
        !existsSync(join(dir, ".gate-marker")),
        "marker 还在：接受态没有回滚点",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G27() {
  // 0 选中要打到控制台（2026-12-02）：新增/删除文件没有变异条目时，gate 不该只在日志文件里留一句。
  {
    const dir = fixture();
    try {
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 3;\n", "utf8");
      const logs = [];
      const reportPath = join(dir, "mutation-report.json");
      const outPath = join(dir, "mutation-out.txt");
      const gate = createGate({
        pluginDir: dir,
        mutation: true,
        baselinePath,
        mutationReportPath: reportPath,
        mutationOutPath: outPath,
        log: (line) => logs.push(String(line)),
        run: (label, args, capture) => {
          if (label.startsWith("mutation")) {
            writeFileSync(reportPath, JSON.stringify({ selected: 0, total: 5, full: false, canaries: 2 }), "utf8");
            writeFileSync(capture, "没有变异条目（它们还没有/不再有变异覆盖）：lib/x.mjs\n", "utf8");
          }
          return 0;
        },
      });
      await gate.execute();
      check(
        "0 选中时 gate 把承认行打到控制台",
        logs.join("\n").includes("变异：0 选中") && logs.join("\n").includes("lib/x.mjs"),
        logs.join(" | "),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G28() {
  // 只改非代码输入（params.json / file-map.json / locale）也必须算改动（2026-12-02）：
  // 否则 gate 报「自上次 gate 无改动」并早退，params/switches 检查恰好在这类改动上不跑。
  {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "params.json"), "{}\n", "utf8");
      writeFileSync(join(dir, "switches.json"), "{}\n", "utf8");
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "file-map.json"), "{}\n", "utf8");
      const result = await createGate({ pluginDir: dir, baselinePath, run: () => 0 }).execute();
      check("只改非代码输入不再报「无改动」", result.note !== "自上次 gate 无改动", String(result.note));
      check("非代码输入改动会跑 params 检查", result.ran.includes("params"), result.ran.join(","));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G29() {
  // 2026-12-11（GA-N5）：A 级坏 JSON 早退也要留失败摘要。同一函数其他失败路径都写摘要，
  // 这条直接 return——stdout 被截断时「为什么红」只剩一行 console。现有断言只覆盖了
  // 「普通失败写摘要」，没覆盖早退分支（red 不会自己找上门）。
  // 红例：删掉早退前的 writeFailureDigest 调用 → 摘要文件不存在，本条红。
  {
    const dir = fixture();
    const digestFile = join(tmpdir(), `dsh-gate-failure-${process.pid}.txt`);
    try {
      writeFileSync(join(dir, "params.json"), "{}\n", "utf8");
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "params.json"), "{ 坏 JSON\n", "utf8");
      // 前面「失败摘要必须落盘」那条用过同名（按 pid）路径：不先删，旧文件会让本条假绿。
      rmSync(digestFile, { force: true });
      const result = await createGate({ pluginDir: dir, baselinePath, run: () => 0, log: () => {} }).execute();
      const digest = existsSync(digestFile) ? readFileSync(digestFile, "utf8") : "";
      check(
        "GA-N5 A 级坏 JSON 早退也写失败摘要",
        result.ok === false && String(result.note).includes("输入 JSON") && digest.includes("changed=params.json"),
        JSON.stringify({ note: result.note, digest: digest.slice(0, 160) }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(digestFile, { force: true });
    }
  }

}

async function block_G30() {
  // 2026-12-11（GA-N6）：变异表读失败与 baseline 写失败是两件事。原先读表也在同一个 try 里，
  // 读不到表会报成「baseline 写不进去」，把「表差分缺旧表」误诊成「状态没记上」。
  // 现有断言只测了 as-is 的写失败话术，没有反例能区分两种起因。
  // 红例：把读表放回同一个 try → note 变成「baseline 写不进去」、baseline 不写，两条红。
  {
    const dir = fixture();
    try {
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      // 删表：changed=[immunity/tables/mutations.mjs]（数据文件），fake runner 全绿；baseline 写块读表必然 ENOENT。
      rmSync(join(dir, "immunity", "tables", "mutations.mjs"), { force: true });
      const result = await createGate({ pluginDir: dir, baselinePath, run: () => 0, log: () => {} }).execute();
      check(
        "GA-N6 变异表读失败不误标成「baseline 写不进去」",
        result.ok === true && String(result.note ?? "").includes("读变异表失败") && !String(result.note ?? "").includes("baseline 写不进去"),
        JSON.stringify({ ok: result.ok, note: result.note }),
      );
      const written = readBaseline(baselinePath);
      check("GA-N6 变异表读失败时 baseline 仍写入", written !== null && written.savedAt !== "", JSON.stringify(written));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G31() {
  // 金丝雀数对不上时 gate 要报警（审计本身也得有断言，否则摘掉它没人知道）。
  {
    const dir4 = fixture();
    try {
      const baseline4 = join(dir4, ".gate-baseline.json");
      writeFileSync(baseline4, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir4) })}\n`, "utf8");
      writeFileSync(join(dir4, "lib", "a.mjs"), "export const x = 7;\n", "utf8");
      const logs4 = [];
      const report4 = join(dir4, "mutation-report.json");
      const gate4 = createGate({
        pluginDir: dir4,
        mutation: true,
        baselinePath: baseline4,
        mutationReportPath: report4,
        log: (line) => logs4.push(String(line)),
        run: (label) => {
          if (label.startsWith("mutation")) {
            writeFileSync(report4, JSON.stringify({ selected: 2, total: 5, full: false, canaries: 1 }), "utf8");
          }
          return 0;
        },
      });
      await gate4.execute();
      const text4 = logs4.join("\n");
      check(
        "金丝雀数对不上时报警",
        text4.includes("金丝雀实际执行 1 条") && text4.includes("manifest 记 2"),
        text4,
      );
    } finally {
      rmSync(dir4, { recursive: true, force: true });
    }
  }

}

async function block_G32() {
  // 默认不跑变异（2026-11-23）：闸门的默认是「只验证 + 文档」，变异要 --mutation 才进。
  {
    const dir3 = fixture();
    try {
      const baseline3 = join(dir3, ".gate-baseline.json");
      writeFileSync(baseline3, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir3) })}\n`, "utf8");
      writeFileSync(join(dir3, "lib", "a.mjs"), "export const x = 9;\n", "utf8");
      const labels3 = [];
      const result3 = await createGate({
        pluginDir: dir3,
        baselinePath: baseline3,
        log: () => {},
        run: (label) => {
          labels3.push(label);
          return 0;
        },
      }).execute();
      check("默认不跑变异", result3.ran.join(",") === "doc-check,verify" && result3.mutation === null, result3.ran.join(","));
    } finally {
      rmSync(dir3, { recursive: true, force: true });
    }
  }

  const fullDir = fixture();
  try {
    const baselineFull = join(fullDir, ".gate-baseline.json");
    writeFileSync(baselineFull, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(fullDir) })}\n`, "utf8");
    writeFileSync(join(fullDir, "package.json"), "{}\n", "utf8");
    const fullCalls = [];
    const gateFull = createGate({
      pluginDir: fullDir,
      mutation: true,
      baselinePath: baselineFull,
      mutationReportPath: join(fullDir, "m.json"),
      log: () => {},
      run: (label, args) => {
        fullCalls.push([label, args.join(" ")]);
        return 0;
      },
    });
    await gateFull.execute();
    check(
      "只改 package.json 时不再全表",
      fullCalls.some(([label]) => label === "mutation:changed") &&
        fullCalls.some(([, args]) => args.split(" ").includes("--changed=package.json")) &&
        fullCalls.some(([, args]) => args.includes("--allow-full=只改了 package.json（不是变异目标）")) &&
        !fullCalls.some(([, args]) => args.split(" ").includes("--all")),
      JSON.stringify(fullCalls),
    );
  } finally {
    rmSync(fullDir, { recursive: true, force: true });
  }

}

async function block_G33() {
  // 全量承认必须由操作者显式给（gate --allow-full=…），gate 只转发、不替人决定。
  // 用 tests/ 改动（B 级）而不是 lib/：真实触发就是改测试运行器，且不被「.mjs 全判 A」的变异连带打红。
  const allowDir = fixture();
  try {
    const allowBaseline = join(allowDir, ".gate-baseline.json");
    writeFileSync(allowBaseline, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(allowDir) })}\n`, "utf8");
    writeFileSync(join(allowDir, "tests", "selftest.mjs"), "// changed\n", "utf8");
    const allowCalls = [];
    const allowGate = createGate({
      pluginDir: allowDir,
      mutation: true,
      baselinePath: allowBaseline,
      mutationReportPath: join(allowDir, "m.json"),
      allowFull: "--allow-full=测试承认",
      log: () => {},
      run: (label, args) => {
        allowCalls.push([label, args.join(" ")]);
        return 0;
      },
    });
    await allowGate.execute();
    check("gate 转发显式 --allow-full", allowCalls.some(([, args]) => args.split(" ").includes("--allow-full=测试承认")), JSON.stringify(allowCalls));
  } finally {
    rmSync(allowDir, { recursive: true, force: true });
  }

}

async function block_G34() {
  // 2026-12-09（PS-1）：patch 的文本与提交凭据必须来自同一次读。
  // gate / reload.mjs 是 CLI，且硬边界「不跑 gate」——这里断言两件事：
  //   ① 源码里这两处只有一次读（readChecked），没有「先读文本、后取 sha」或反序的两次读；
  //   ② readChecked 的 (text, sha) 对同一次读自洽：读后被别人改，checked 写判 STALE 拒绝，
  //      别人的内容原地保留（这正是修好后 gate/reload 走的路径）。
  {
    const twoReadOf = (source, variable) => {
      const forward = new RegExp(`readText\\(\\s*${variable}\\s*\\)[\\s\\S]{0,300}?fileSha\\(\\s*${variable}\\s*\\)`);
      const backward = new RegExp(`fileSha\\(\\s*${variable}\\s*\\)[\\s\\S]{0,300}?readText\\(\\s*${variable}\\s*\\)`);
      return forward.test(source) || backward.test(source);
    };
    const gateSource = readFileSync(join(PLUGIN, "gate.mjs"), "utf8");
    const reloadSource = readFileSync(join(PLUGIN, "reload.mjs"), "utf8");
    check(
      "PS-1 gate.mjs 用一次读同时取 patch 文本与 sha",
      /readChecked\(\s*patchPath\s*\)/.test(gateSource) && !twoReadOf(gateSource, "patchPath"),
      "gate.mjs 仍在 readText/fileSha 分两次读 patchPath",
    );
    check(
      "PS-1 reload.mjs 用一次读同时取 patch 文本与 sha",
      /readChecked\(\s*patch\s*\)/.test(reloadSource) && !twoReadOf(reloadSource, "patch"),
      "reload.mjs 仍在 readText/fileSha 分两次读 patch",
    );

    const dir = mkdtempSync(join(tmpdir(), "memory-ps1-"));
    try {
      const path = join(dir, "cordis.patch.yml");
      writeFileSync(path, "# reload-marker: 1\n", "utf8");
      const checked = readChecked(path);
      check(
        "PS-1 一次读出来的文本与 sha 是同一份",
        checked.missing === false && textSha(checked.text) === checked.sha,
        `${checked.sha} vs ${textSha(checked.text)}`,
      );
      // 读之后、提交之前，另一个进程写入了新内容。
      writeFileSync(path, "# reload-marker: 2\n", "utf8");
      let stale = false;
      try {
        writeTextAtomicChecked(path, `${checked.text}# mine\n`, checked.sha, { backup: false });
      } catch (error) {
        stale = error?.code === "STALE_FILE";
      }
      check(
        "PS-1 读后被并发写：判 STALE 拒绝，不用旧文本覆盖新内容",
        stale && readFileSync(path, "utf8") === "# reload-marker: 2\n",
        `${stale} / ${JSON.stringify(readFileSync(path, "utf8"))}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G35() {
  // 2026-12-11（批 C1，A 口径：看见不拦截）：decl 报告接进 gate。
  // 三条要钉的分支：有差异判红、引擎 exit 2 判红、0 条不打印。
  // 红例（接线前）：gate.mjs 没有 declReportStep/declReportDir 导出 → 本套件导入失败，下面全红。
  {
    check(
      "C1 decl 报告目录与规格一致（_AI协作区\\tmp\\decl-report）",
      /[\\/]_AI协作区[\\/]tmp[\\/]decl-report$/.test(declReportDir(PLUGIN)),
      declReportDir(PLUGIN),
    );
    const dir = mkdtempSync(join(tmpdir(), "memory-c1-decl-"));
    try {
      const outDir = join(dir, "decl-report");
      const writeReports = (reports) => {
        mkdirSync(outDir, { recursive: true });
        for (const [name, entries] of Object.entries(reports)) {
          writeFileSync(join(outDir, `${name}.json`), `${JSON.stringify(entries)}\n`, "utf8");
        }
      };
      const entry = (name, key, kind) => ({ name, key, kind, decl: null, live: null, hint: "" });
      const six = Array.from({ length: 6 }, (_, index) => entry("identity-card", `k${index + 1}`, "drifted"));
      const logs = [];
      const redEntries = declReportStep({
        run: () => {
          // 名单从 decl-points 派生（2026-12-12 职责声明通电：holes 进名单后，这里必须按同一份名单
          // 产全部文件，否则 declReportStep 对缺的那份判「报告缺失」→ 红）；只覆盖有差异的接入点。
          writeReports({
            ...Object.fromEntries(LIB_DECL_POINTS.map((name) => [name, []])),
            "identity-card": six,
            "failure-path": [entry("failure-path", "fp1", "no-live")],
          });
          return 0;
        },
        pluginDir: dir,
        outDir,
        outPath: join(dir, "decl-out.txt"),
        log: (line) => logs.push(String(line)),
      });
      const text = logs.join("\n");
      check(
        "C1 decl 有差异：每接入点一行、gate 红",
        redEntries === false &&
          text.includes("decl: identity-card 6 条（drifted 6）") &&
          text.includes("decl: failure-path 1 条（no-live 1）"),
        text,
      );
      check(
        "C1 decl 有差异：每接入点只列前 5 条 key",
        text.includes("k1、k2、k3、k4、k5") && !text.includes("k6"),
        text,
      );

      const logs2 = [];
      const red = declReportStep({
        run: (label, args, capture) => {
          writeFileSync(capture, "decl-engine 失败：接入点不存在：tests/decl/x.mjs\n", "utf8");
          return 2;
        },
        pluginDir: dir,
        outDir,
        outPath: join(dir, "decl-err.txt"),
        log: (line) => logs2.push(String(line)),
      });
      const text2 = logs2.join("\n");
      check(
        "C1 decl 引擎 exit 2：gate 红并打印错误摘要",
        red === false && text2.includes("decl 报告失败（exit 2）") && text2.includes("接入点不存在"),
        text2,
      );

      const logs3 = [];
      const emptyGreen = declReportStep({
        run: () => {
          // 名单从 immunity/tables/decl-points.mjs 派生：新增接入点自动出现在夹具里，不再手抄 4 键。
          writeReports(Object.fromEntries(LIB_DECL_POINTS.map((name) => [name, []])));
          return 0;
        },
        pluginDir: dir,
        outDir,
        outPath: join(dir, "decl-empty.txt"),
        log: (line) => logs3.push(String(line)),
      });
      check("C1 decl 0 条：不打印任何内容且 gate 绿", emptyGreen === true && logs3.length === 0, logs3.join(" | "));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G36() {
  // C1 接线：gate 在 B/C 批次真的跑 decl 步骤，有差异判红（硬拦）。
  {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "tests", "decl-engine.mjs"), "// 夹具占位：runner 被假命令替换\n", "utf8");
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 5;\n", "utf8");
      const declOutDir = join(dir, "decl-out");
      const logs = [];
      const labels = [];
      const result = await createGate({
        pluginDir: dir,
        baselinePath,
        declOutDir,
        log: (line) => logs.push(String(line)),
        run: (label) => {
          labels.push(label);
          if (label === "decl") {
            mkdirSync(declOutDir, { recursive: true });
            for (const name of LIB_DECL_POINTS) {
              const entries =
                name === "identity-card"
                  ? [{ name: "identity-card", key: "memory_write.type", kind: "drifted", decl: null, live: null, hint: "" }]
                  : [];
              writeFileSync(join(declOutDir, `${name}.json`), `${JSON.stringify(entries)}\n`, "utf8");
            }
          }
          return 0;
        },
      }).execute();
      check(
        "C1 gate 接入 decl：B/C 批次跑 decl，差异判红",
        result.ok === false &&
          result.ran.includes("decl") &&
          labels.includes("decl") &&
          logs.join("\n").includes("decl: identity-card 1 条（drifted 1）"),
        JSON.stringify({ ok: result.ok, ran: result.ran, labels, logs }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G37() {
  // C1 接线（坏仪器）：引擎 exit 2 必须让 gate 红——单元之外再钉一次接线，否则「红」可能只停在纯函数里。
  {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "tests", "decl-engine.mjs"), "// 夹具占位\n", "utf8");
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 6;\n", "utf8");
      const result = await createGate({
        pluginDir: dir,
        baselinePath,
        declOutDir: join(dir, "decl-out"),
        log: () => {},
        run: (label, args, capture) => {
          if (label === "decl") {
            writeFileSync(capture, "decl-engine 失败：boom\n", "utf8");
            return 2;
          }
          return 0;
        },
      }).execute();
      check(
        "C1 decl 引擎坏：gate 红",
        result.ok === false && result.ran.includes("decl"),
        JSON.stringify({ ok: result.ok, ran: result.ran }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G38() {
  // C1 与 verify 同条件：A 级批次（纯文档/输入 JSON）不跑 decl——夹具里有引擎也跳过。
  {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "tests", "decl-engine.mjs"), "// 夹具占位\n", "utf8");
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "file-map.json"), "{}\n", "utf8");
      const labels = [];
      const result = await createGate({
        pluginDir: dir,
        baselinePath,
        declOutDir: join(dir, "decl-out"),
        log: () => {},
        run: (label) => {
          labels.push(label);
          return 0;
        },
      }).execute();
      check(
        "C1 decl 与 verify 同条件：A 级批次不跑",
        result.level === "A" && !labels.includes("decl") && !result.ran.includes("decl"),
        JSON.stringify({ level: result.level, ran: result.ran, labels }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_G39() {
  // 2026-12-11（批 C9·1）：接入点名单单源——gate 只认 immunity/tables/decl-points.mjs，不再自带一份。
  // 2026-12-12（批 C11）：表搬进验证工作台；这条跟着新路径走（「运行期层不 import immunity」的守卫在 static-guards）。
  // 红例（实现前）：gate.mjs 里是本地 `export const DECL_POINTS`、且 --only 是第二份字面量 → 第一条红；
  // 实现后两条都绿；第二条还能在「名单变了但 gate 仍写死」时单独红。
  {
    const gateSource = readFileSync(join(PLUGIN, "gate.mjs"), "utf8");
    const importsPoints = /import\s*\{\s*DECL_POINTS\s*\}\s*from\s*"\.\/immunity\/tables\/decl-points\.mjs"/.test(gateSource);
    const localConst = /export const DECL_POINTS\s*=/.test(gateSource);
    const literalOnly = gateSource.includes("--only=identity-card,failure-path");
    check(
      "C9 接入点名单单源：gate 用 immunity/tables/decl-points，不另写一份",
      importsPoints && !localConst && !literalOnly,
      `import=${importsPoints} localConst=${localConst} literalOnly=${literalOnly}`,
    );
    const dir = mkdtempSync(join(tmpdir(), "memory-c9-points-"));
    try {
      const outDir = join(dir, "decl-report");
      const argsSeen = [];
      const green = declReportStep({
        run: (label, args) => {
          argsSeen.push(args);
          if (label === "decl") {
            mkdirSync(outDir, { recursive: true });
            for (const name of LIB_DECL_POINTS) writeFileSync(join(outDir, `${name}.json`), "[]\n", "utf8");
          }
          return 0;
        },
        pluginDir: dir,
        outDir,
        outPath: join(dir, "decl-out.txt"),
        log: () => {},
      });
      const onlyArg = argsSeen.flat().find((arg) => String(arg).startsWith("--only="));
      check(
        "C9 gate 的 --only 由 immunity/tables/decl-points 派生",
        green === true && onlyArg === `--only=${LIB_DECL_POINTS.join(",")}`,
        String(onlyArg),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function block_G45_mutation_static() {
  // 批6a：a) expect 静态核对不再只在 full/selection=null；b) gate 默认（mutation 关闭）也跑 --check。
  {
    const dir = fixture();
    try {
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 2;\n", "utf8");
      writeFileSync(join(dir, "tests", "mutate-check.mjs"), "\n", "utf8");
      const calls = [];
      const gate = createGate({
        pluginDir: dir,
        mutation: false,
        baselinePath,
        log: () => {},
        run: (label, args) => {
          calls.push([label, args.join(" ")]);
          return 0;
        },
      });
      await gate.execute();
      check(
        "mutation:check：mutation 关闭时也跑 --check",
        calls.some(([label, args]) => label === "mutation:check" && args.includes("--check")),
        JSON.stringify(calls),
      );
      check(
        "mutation:check：默认链路不跑变异本体",
        !calls.some(([label]) => label === "mutation:changed"),
        JSON.stringify(calls.map(([label]) => label)),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    // 选跑形状：改 lib/a.mjs（有改动，不是 full）。expect 名坏 → verify 后必须红。
    const dir = fixture();
    try {
      mkdirSync(join(dir, "immunity", "tables"), { recursive: true });
      writeFileSync(
        join(dir, "immunity", "tables", "mutations.mjs"),
        'export const MUTATIONS = [\n{"name":"M1 坏 expect","file":"lib/a.mjs","old":"x","neu":"y","expect":"不存在的断言"},\n];\n',
        "utf8",
      );
      const baselinePath = join(dir, ".gate-baseline.json");
      writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
      writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 2;\n", "utf8");
      const logs = [];
      const gate = createGate({ pluginDir: dir, mutation: false, baselinePath, log: (line) => logs.push(String(line)), run: () => 0 });
      const result = await gate.execute();
      check(
        "expect 名坏：有改动的默认链路也红（不再只在 full/无选择时）",
        result.ok === false && logs.join("\n").includes("变异 expect 名核对失败"),
        JSON.stringify({ ok: result.ok, logs }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export const blocks = [
  {
    name: "G01",
    asserts: [
      "选择器：import 闭包（改 B → 选中 import 它的 A，不靠 covers）",
      "选择器：只被 covers 声明 → 选中",
      "选择器：reasons 记下 covers 来源",
      "选择器：reasons 记下「自身」",
      "选择器：只被 spawn 声明 → 选中",
      "选择器：完全未登记的文件 → violation（不静默空）",
      "选择器：只改 package.json → 空选择 + reason",
      "选择器：不选不可达套件（反向）",
      "选择器：已删文件（现树没有）不产生 violation",
      "选择器：direct 文件只走新模式（covers/spawn/自身，不走 import 闭包）",
      "选择器：影子差异只记 warning（旧有新无的 b 不判红、只列出）",
      "选择器：loaded 文件回退旧模式（import 闭包照旧）",
      "选择器：none 档位也回退旧模式（不凭空缩集合）",
      "选择器：删文件 + 导入方同批 → 仍选中导入方套件",
    ],
    run: async () => {
      await prologue();
      await block_G01();
    },
  },
  {
    name: "G02",
    asserts: [
      "选择器对拍：选中/漏选/violation 三例各归其位",
    ],
    run: async () => {
      await prologue();
      await block_G02();
    },
  },
  {
    name: "G03",
    asserts: [
      "影子选择：index.js 不展开后，只经它可达的文件不再选中上游套件",
      "影子选择：index.js 自身改动仍选中 import 它的套件",
      "影子选择：有变异证据的走截断、无证据的底座走保守",
    ],
    run: async () => {
      await prologue();
      await block_G03();
    },
  },
  {
    name: "G04",
    asserts: [
      "执行选择：仅有证据文件时等于 opaque 选择（不含仅经 index 可达的套件）",
      "执行选择：证据 + 无证据混合 = 两者并集（底座闭包不被截断）",
      "执行选择：relations/messages 的 covers 显式含 domains/recall.mjs（opaque 不靠 index）",
    ],
    run: async () => {
      await prologue();
      await block_G04();
    },
  },
  {
    name: "G05",
    asserts: [
      "公共 harness 不依赖插件入口",
      "makeHarness 的使用者从 plugin-harness 导入",
    ],
    run: async () => {
      await prologue();
      await block_G05();
    },
  },
  {
    name: "G06",
    asserts: [
      "cli-args：--x=1",
      "cli-args：--x 1",
      "cli-args：-- 之后全部进 rest",
      "cli-args：未知 flag 进 errors（带出路句）",
      "cli-args：--help 只置 help",
      "gate CLI：--bogus 报错（未知参数）",
      "gate CLI：--allow-full=why 仍被识别",
      "gate CLI：--help 打印可用参数",
    ],
    run: async () => {
      await prologue();
      await block_G06();
    },
  },
  {
    name: "G07",
    asserts: [
      "E-03 entryFileNames 是副本（改返回数组不动常量）",
      "E-03 入口判据只认两个裸名",
      "E-03 入口名清单就是 isEntryFile 认的那两个",
    ],
    run: async () => {
      await prologue();
      await block_G07();
    },
  },
  {
    name: "G08",
    asserts: [
      "M-05 死 pid 的 loadedAt 不认",
      "M-05 缺 pid 的 loadedAt 不认",
      "M-05 活 pid 的 loadedAt 才认",
      "M-05 gate 的无需重载分支用 pid 校验后的 loadedAt",
      "M-05 死 pid 的 load-state 不走「无需重载」",
      "M-05 活 pid 的 load-state 才走「无需重载」（对照）",
    ],
    run: async () => {
      await prologue();
      await block_G08();
    },
  },
  {
    name: "G09",
    asserts: [
      "GA-N2 reload.mjs 的 freshness 早退用 instanceLoadedAtOf（pid 校验）",
      "GA-N2 死 pid 的 load-state 经 reload 同一入口不判 fresh",
    ],
    run: async () => {
      await prologue();
      await block_G09();
    },
  },
  {
    name: "G10",
    asserts: [
      "测试期树哈希：改文件后必须变",
    ],
    run: async () => {
      await prologue();
      await block_G10();
    },
  },
  {
    name: "G11",
    asserts: [
      "重载失败话术带时间与去向",
      "没有失败标记时健康行不加话",
      "变异表解析哨兵：格式漂移被点出",
    ],
    run: async () => {
      await prologue();
      await block_G11();
    },
  },
  {
    name: "G12",
    asserts: [
      "真实变异表：起点标记锚点数与对象数一致",
      "变异表起点标记漂移：冒号后空格被点出",
    ],
    run: async () => {
      await prologue();
      await block_G12();
    },
  },
  {
    name: "G13",
    asserts: [
      "断言清单不做输出哨兵（静态扫描即可核）：源里有名字、输出没跑 → 不假红",
      "expect 名对不上：静态扫描同样红（行为一致）",
      "表驱动断言名：字面量集之外由 selftest 输出补认（不误报）",
    ],
    run: async () => {
      await prologue();
      await block_G13();
    },
  },
  {
    name: "G14",
    asserts: [
      "GA-N1：restore 覆盖本轮写过的 baseline（无条件写，不判 STALE）",
      "GA-N1：restore 写失败会抛（供调用方判「通道断」）",
      "baseline 读入时就不存在：删掉而不是凭空写（GA-4）",
    ],
    run: async () => {
      await prologue();
      await block_G14();
    },
  },
  {
    name: "G15",
    asserts: [
      "GA-N1：健康行说「已回写、可重试」",
      "GA-N1：健康行说「通道断、需人介入」",
    ],
    run: async () => {
      await prologue();
      await block_G15();
    },
  },
  {
    name: "G16",
    asserts: [
      "GA-N1：成功才印「已回写」",
      "GA-N1：失败不印「已回写」、只印「通道断」",
    ],
    run: async () => {
      await prologue();
      await block_G16();
    },
  },
  {
    name: "G17",
    asserts: [
      "注入预算 0 被指为不合法",
      "逻辑改动：immunity/ 也算（与 classify 同源）",
      "逻辑改动：根级 .mjs 也算",
      "逻辑改动：文档不算",
      "判不出（快照不可用）：停",
      "可判的全量（代码闭包）：不停",
      "超时判定：ETIMEDOUT 认得出来",
      "超时判定：普通失败不算超时",
      "超时阈值：变异档不低于全量档",
    ],
    run: async () => {
      await prologue();
      await block_G17();
    },
  },
  {
    name: "G18",
    asserts: [
      "根 CLI 按 C 级分级",
      "文档仍是 A 级",
      "client.js 需要刷新页面",
      "cordis.patch.yml 进改动集",
      "cordis.patch.yml 改动要重载（加载期输入）",
      "重载判定：只改 patch 也要重载",
      "icon.svg 需要刷新页面",
      "变异 expect 名不存在被点出",
      "变异 expect 名存在时通过",
    ],
    run: async () => {
      await prologue();
      await block_G18();
    },
  },
  {
    name: "G19",
    asserts: [
      "变异编号重复被点出",
      "M57 与 M57b 不算撞号",
      "判定器活性检查通过",
      "闭包内文件：需要重载",
      "闭包外的 lib 文件不重载（doc-policy 类误报）",
      "根 CLI 不在闭包",
      "只改 files 的 package.json 不需要重载",
      "package.json 只认运行期字段：改 version/files 指纹不变、改 exports 指纹变",
      "只改版本不触发重载",
      "只改客户端文件：不重载但要求刷新页面",
      "只改客户端文件不再说「运行期代码未变」",
      "客户端改动与只改版本同时出现：两条理由都在",
      "只改图标也要刷新页面",
      "只改 CLI：不重载也不刷新",
    ],
    run: async () => {
      await prologue();
      await block_G19();
    },
  },
  {
    name: "G20",
    asserts: [
      "变异早停后自动续跑",
      "升级清单：四项名字与四条实机逐条对得上",
      "分级：lib 是 C",
      "分级：index 是 D",
    ],
    run: async () => {
      await prologue();
      await block_G20();
    },
  },
  {
    name: "G21",
    asserts: [
      "gate 红时控制台回显断言名",
      "gate 红时详情不进控制台（归失败摘要文件）",
      "回显失败时说明细节缺失",
    ],
    run: async () => {
      await prologue();
      await block_G21();
    },
  },
  {
    name: "G22",
    asserts: [
      "gate 失败写出摘要文件（含 FAIL 详情）",
      "失败摘要带失败变异名与错误块",
    ],
    run: async () => {
      await prologue();
      await block_G22();
    },
  },
  {
    name: "G23",
    asserts: [
      "变异失败要点：只取 - M 行与 !! 块（块内到空行）",
      "分级：tests 是 B",
      "分级：文档是 A",
    ],
    run: async () => {
      await prologue();
      await block_G23();
    },
  },
  {
    name: "G24",
    asserts: [
      "baseline 只落登记的字段",
      "标记：置后存在",
      "标记清后不存在",
    ],
    run: async () => {
      await prologue();
      await block_G24();
    },
  },
  {
    name: "G25",
    asserts: [
      "覆盖行：mutation 缺失时不崩",
      "覆盖行：只跑了 mutation:check 不算「变异跑了」",
      "覆盖行：真跑了 mutation:changed 才说「没留下报表」",
      "覆盖行：有覆盖时带块标记",
      "金丝雀数吻合时不报警",
      "改代码：doc-check + verify + 选择性变异都跑",
      "选择性变异带上 --changed",
      "gate 默认 fail-fast",
      "变异步把输出收到文件（失败时有据可查）",
      "变异复用 gate 的基线输出",
      "成功后写新 baseline",
      "成功后清标记（下一轮要重新快照）",
      "baseline 记了变异覆盖",
      "gate 成功后守卫重新拍快照",
      "运行时改动 → 提示重载",
      "无改动时不跑 selftest/变异，但仍查文档",
      "无改动路径返回完整形状",
      "--full 且无改动仍跑全量：doc-check + verify",
      "--full 且无改动时变异不静默跳过（打印显式命令）",
    ],
    run: async () => {
      await prologue();
      await block_G25();
    },
  },
  {
    name: "G26",
    asserts: [
      "GA-2：marker 存在且无改动，早退前仍补拍接受态快照",
      "GA-2：补拍成功后清掉 marker（下一轮改前重新备份）",
    ],
    run: async () => {
      await prologue();
      await block_G26();
    },
  },
  {
    name: "G27",
    asserts: [
      "0 选中时 gate 把承认行打到控制台",
    ],
    run: async () => {
      await prologue();
      await block_G27();
    },
  },
  {
    name: "G28",
    asserts: [
      "只改非代码输入不再报「无改动」",
      "非代码输入改动会跑 params 检查",
    ],
    run: async () => {
      await prologue();
      await block_G28();
    },
  },
  {
    name: "G29",
    asserts: [
      "GA-N5 A 级坏 JSON 早退也写失败摘要",
    ],
    run: async () => {
      await prologue();
      await block_G29();
    },
  },
  {
    name: "G30",
    asserts: [
      "GA-N6 变异表读失败不误标成「baseline 写不进去」",
      "GA-N6 变异表读失败时 baseline 仍写入",
    ],
    run: async () => {
      await prologue();
      await block_G30();
    },
  },
  {
    name: "G31",
    asserts: [
      "金丝雀数对不上时报警",
    ],
    run: async () => {
      await prologue();
      await block_G31();
    },
  },
  {
    name: "G32",
    asserts: [
      "默认不跑变异",
      "只改 package.json 时不再全表",
    ],
    run: async () => {
      await prologue();
      await block_G32();
    },
  },
  {
    name: "G33",
    asserts: [
      "gate 转发显式 --allow-full",
    ],
    run: async () => {
      await prologue();
      await block_G33();
    },
  },
  {
    name: "G34",
    asserts: [
      "PS-1 gate.mjs 用一次读同时取 patch 文本与 sha",
      "PS-1 reload.mjs 用一次读同时取 patch 文本与 sha",
      "PS-1 一次读出来的文本与 sha 是同一份",
      "PS-1 读后被并发写：判 STALE 拒绝，不用旧文本覆盖新内容",
    ],
    run: async () => {
      await prologue();
      await block_G34();
    },
  },
  {
    name: "G35",
    asserts: [
      "C1 decl 报告目录与规格一致（_AI协作区\\tmp\\decl-report）",
      "C1 decl 有差异：每接入点一行、gate 红",
      "C1 decl 有差异：每接入点只列前 5 条 key",
      "C1 decl 引擎 exit 2：gate 红并打印错误摘要",
      "C1 decl 0 条：不打印任何内容且 gate 绿",
    ],
    run: async () => {
      await prologue();
      await block_G35();
    },
  },
  {
    name: "G36",
    asserts: [
      "C1 gate 接入 decl：B/C 批次跑 decl，差异判红",
    ],
    run: async () => {
      await prologue();
      await block_G36();
    },
  },
  {
    name: "G37",
    asserts: [
      "C1 decl 引擎坏：gate 红",
    ],
    run: async () => {
      await prologue();
      await block_G37();
    },
  },
  {
    name: "G38",
    asserts: [
      "C1 decl 与 verify 同条件：A 级批次不跑",
    ],
    run: async () => {
      await prologue();
      await block_G38();
    },
  },
  {
    name: "G39",
    asserts: [
      "C9 接入点名单单源：gate 用 immunity/tables/decl-points，不另写一份",
      "C9 gate 的 --only 由 immunity/tables/decl-points 派生",
    ],
    run: async () => {
      await prologue();
      await block_G39();
    },
  },
  {
    name: "G40-parallel",
    asserts: [
      "并行聚合：顺序按输入 runs",
      "并行聚合：crashed 单列且仍判红",
      "并行聚合：工具坏归 2 且 VERDICT 行对得上",
    ],
    run: async () => {
      await prologue();
      const runs = [
        { name: "a", text: "== a\n  ok  甲\n", json: { suites: [{ name: "a", passed: 1, failures: [], crashed: false, ms: 5 }] }, status: 0, ms: 5 },
        { name: "b", text: "== b\n  FAIL  乙\n", json: { suites: [{ name: "b", passed: 0, failures: ["乙"], crashed: true, ms: 6 }] }, status: 1, ms: 6 },
      ];
      const red = aggregateParallel(runs);
      check(
        "并行聚合：顺序按输入 runs",
        red.text.indexOf("== a") < red.text.indexOf("== b") &&
          JSON.stringify(red.json.suites.map((suite) => suite.name)) === '["a","b"]',
        red.text,
      );
      check(
        "并行聚合：crashed 单列且仍判红",
        red.crashed === 1 && red.code === 1 && red.json.suites[1].crashed === true,
        JSON.stringify({ crashed: red.crashed, code: red.code }),
      );
      const broken = aggregateParallel([...runs, { name: "c", text: "== c\n", json: null, status: null, ms: 7 }]);
      check(
        "并行聚合：工具坏归 2 且 VERDICT 行对得上",
        broken.code === 2 && verdictLine({ code: broken.code, passed: 1, failed: 1 }) === "VERDICT=tool-bad passed=1 failed=1",
        verdictLine({ code: broken.code, passed: 1, failed: 1 }),
      );
    },
  },
  {
    name: "G42-steps-declarative",
    asserts: [
      "执行只走声明步骤",
      "STEPS 名字 == ran 标签并集",
    ],
    run: async () => {
      await prologue();
      const source = readFileSync(join(PLUGIN, "gate.mjs"), "utf8");
      const lines = source.split(/\r?\n/);
      const start = lines.indexOf("  async function execute() {");
      if (start < 0) throw new Error("gate.mjs 里找不到 execute()");
      let end = start + 1;
      while (end < lines.length && lines[end] !== "  }") end += 1;
      const body = lines.slice(start + 1, end).join("\n");
      check(
        "执行只走声明步骤",
        body.includes("createExecuteSteps(") && body.includes("for (const stepItem of STEPS)") && !body.includes("runStep("),
        body.slice(0, 160),
      );
      const labels = new Set(["select", "verify", "decl"]); // select 走早退对象；verify/decl 由 lib/gate-report 在 runStep 内部发出
      for (const match of source.matchAll(/(?:ran\.push|runStep)\(\s*"([^"]+)"/g)) labels.add(match[1]);
      const stepNames = gateStepNames();
      const extra = [...labels].filter((name) => !stepNames.includes(name));
      const missing = stepNames.filter((name) => name !== "finalize" && !labels.has(name));
      check(
        "STEPS 名字 == ran 标签并集",
        extra.length === 0 && missing.length === 0,
        `多：${extra.join("、") || "无"} 少：${missing.join("、") || "无"}`,
      );
    },
  },
  {
    name: "G43-snapshot-failure",
    asserts: [
      "GA-2b：接受态快照失败判失败且不重载，marker 保留",
      "GA-2b：无改动补拍成功后转绿并清 marker",
    ],
    run: async () => {
      await prologue();
      const dir = fixture();
      try {
        const baselinePath = join(dir, ".gate-baseline.json");
        writeFileSync(baselinePath, `${JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) })}\n`, "utf8");
        writeFileSync(join(dir, ".gate-marker"), "t", "utf8");
        // 让接受态快照必然失败：backups 是文件而不是目录。
        writeFileSync(join(dir, "backups"), "not-a-dir", "utf8");
        writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 2;\n", "utf8");
        const gate = createGate({ pluginDir: dir, baselinePath, run: () => 0 });
        const failedResult = await gate.execute();
        check(
          "GA-2b：接受态快照失败判失败且不重载，marker 保留",
          failedResult.ok === false &&
            failedResult.reload === false &&
            hasMarker(dir) === true &&
            String(failedResult.note).includes("接受态快照失败"),
          JSON.stringify({ ok: failedResult.ok, reload: failedResult.reload, note: failedResult.note, marker: hasMarker(dir) }),
        );
        // 修好 backups（文件→不存在）后无改动再跑：早退路径补拍成功、清 marker。
        rmSync(join(dir, "backups"), { force: true });
        const again = await gate.execute();
        check(
          "GA-2b：无改动补拍成功后转绿并清 marker",
          again.ok === true && again.changed.length === 0 && hasMarker(dir) === false,
          JSON.stringify({ ok: again.ok, changed: again.changed.length, marker: hasMarker(dir) }),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "G44-output-explain",
    asserts: [
      "输出收口：默认不打印逐套件 ← 明细，--explain 打印",
      "输出收口：变异覆盖行默认不打印，--explain 打印",
    ],
    run: async () => {
      await prologue();
      const selection = { suites: ["a", "b"], reasons: new Map([["a", ["covers"]], ["b", ["import"]]]) };
      const quiet = suiteReasonLines(selection, false);
      const loud = suiteReasonLines(selection, true);
      check(
        "输出收口：默认不打印逐套件 ← 明细，--explain 打印",
        quiet.length === 0 &&
          loud.length === 2 &&
          loud[0].includes("←") &&
          gateCli(["--explain"]).explain === true &&
          helpText(GATE_SPEC).includes("--explain"),
        JSON.stringify({ quiet, loud }),
      );
      const notRun = { mutation: null, ran: ["doc-check", "verify"] };
      check(
        "输出收口：变异覆盖行默认不打印，--explain 打印",
        shouldPrintCoverage(notRun, false) === false && shouldPrintCoverage(notRun, true) === true,
        JSON.stringify({ quiet: shouldPrintCoverage(notRun, false), loud: shouldPrintCoverage(notRun, true) }),
      );
    },
  },
  {
    name: "G45-mutation-static",
    asserts: [
      "mutation:check：mutation 关闭时也跑 --check",
      "mutation:check：默认链路不跑变异本体",
      "expect 名坏：有改动的默认链路也红（不再只在 full/无选择时）",
    ],
    run: async () => {
      await prologue();
      await block_G45_mutation_static();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
