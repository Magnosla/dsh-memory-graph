// 改动闸门：一次命令回答「这轮改了什么、该跑什么、跑过没有」。
//
// 分级由路径定，不靠人记：
//   B 测试或测试工具 / C 运行时逻辑 / D 契约（index、client、package.json）。
//   哈希树只收代码件，`.md` 不在树里：纯文档批次这里报「无改动」，但 doc-check 照跑——
//   文档策略是闸门，不是文档里的提醒。
// 闸门：doc-check 常跑；B/C/D 加 verify。变异**默认不跑**（2026-11-23 定：验证器已过成本拐点），
// 要跑时显式给 --mutation；仍按改动选（B 测试 → 测试图；C 运行时 → 文件闭包）。
// 成功才写 baseline（整棵树哈希 + 时间）；失败不动它——重载守卫靠 baseline 判断「脏」。
//
// 可注入 runner：测试用假命令，不真跑 selftest/变异。

import { existsSync, mkdirSync, rmSync } from "./lib/fs-kernel.mjs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { readText, writeText } from "./lib/text-io.mjs";
import { readChecked, replaceText, textSha, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { helpText, parseArgs } from "./lib/cli-args.mjs";
import { planReload, REFRESH_PAGE_NOTE, RELOAD_WINDOW_NOTE } from "./lib/reload.mjs";
import { MEMORY_DIR, PATCH_FILE, changelogPath, entryPath, entryName, packageJsonPath, profilePatchPath } from "./lib/paths.mjs";
import { activationFailureLine, readLoadState, waitForActivation } from "./lib/load-state.mjs";
import { isInstanceFresh, newestCodeMtime } from "./lib/code-freshness.mjs";
import { createReloadMonitor } from "./organs/reload-monitor.mjs";
import { latestLoggedDate, latestLoggedVersion } from "./lib/version-log.mjs";
import { localStamp } from "./lib/stamp.mjs";
import { captureEntrySurface, hashSurface } from "./lib/entry-surface.mjs";
import { snapshot } from "./lib/backup.mjs";
import { clearMarker, hasMarker, readBaseline, writeBaseline } from "./immunity/state.mjs";
import { baselinePathOf } from "./lib/state-read.mjs";
import { pidAlive } from "./lib/mutation-lock.mjs";
import { checkParams } from "./lib/params-check.mjs";
import { checkSwitches } from "./lib/switch-check.mjs";
import { verdictLine } from "./lib/verify/refuse.mjs";

// 代码树清单、整树哈希与 A/B/C/D 分级只有一份：lib/change-set.mjs（gate 与重载守卫共用）。
import { classify, gatedFiles, jsonInputProblems, runtimeFiles, treeHash } from "./lib/change-set.mjs";
import { DECL_POINTS } from "./immunity/tables/decl-points.mjs";
export { classify, gatedFiles, treeHash };

/**
 * M-05（2026-12-10）：load-state.json 里的 loadedAt 只有在 pid **活着**时才算当前实例的证据。
 * 同一 data 根只服务一个宿主进程；文件是单文件，多实例/崩溃重启后会残留 last-writer 的记录。
 * 死 pid 或没有 pid 的那份不认（返回 NaN）——否则 gate 会把「根本没有实例」读成
 * 「运行实例已是当前代码」而走「无需重载」分支，重载被静默跳过。
 */
export function instanceLoadedAtOf(state, isAlive = pidAlive) {
  const pid = Number(state?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return Number.NaN;
  return Date.parse(String(state?.loadedAt ?? ""));
}
import { canaryMismatch, changedFiles, logicChanged, mutationArgs, pkgFingerprintOf, reloadDecision } from "./lib/gate-steps.mjs";
import { upgradePlan } from "./lib/upgrade.mjs";
import { UPGRADE_TIMEOUT_MS } from "./lib/verify/timeouts.mjs";

// 报表类函数（静态核 expect 名、selftest 步、覆盖行、失败行、变异失败要点）搬去
// lib/gate-report.mjs（2026-12-02）：它们只回答「红了怎么告诉人」，与「这轮该跑哪些检查」无关。
// writeFailureDigest 留在本文件——它要写盘，而 lib 只准读。这里转发导出，
// 既有的 `import { coverageLine, … } from "./gate.mjs"` 不用改。
import { coverageLine, defaultRun, expectNameProblems, failureLines, mutationFailureLines, runSelftestStep, unrunCount } from "./lib/gate-report.mjs";
import { SUITES } from "./tests/suite-list.mjs";
import { selectSuites } from "./lib/select-suites.mjs";
import { fileGrades } from "./tests/covers-evidence-scan.mjs";
import { readFileSync } from "./lib/fs-kernel.mjs";
import { parseMutationTable } from "./lib/mutation-table.mjs";
import { loadComposerSources, scanDiEdges } from "./tests/di-edges-scan.mjs";
import { selectionInputs } from "./lib/selection-graph.mjs";
export { coverageLine, expectNameProblems, failureLines, runSelftestStep };
// 2026-12-13：execute 的声明式步骤名（与 createExecuteSteps 里的 STEPS 一一对应）。

/** 批9：文件级档位（direct/indirect/loaded/none），给选择器双模式用；读不到就退回旧模式。 */
function selectionGrades(pluginDir) {
  const suites = SUITES.map((suite) => ({
    name: suite.name,
    covers: Array.isArray(suite.module.covers) ? suite.module.covers : [],
    source: readFileSync(join(pluginDir, "tests", "suites", `${suite.name}-selftest.mjs`), "utf8"),
  }));
  return fileGrades({ suites, sources: [] });
}

export function gateStepNames() {
  return ["doc-check", "select", "params", "version-log", "changelog", "verify", "decl", "mutation:check", "mutation:changed", "mutation:resume", "finalize"];
}

/**
 * 失败摘要：stdout 可能被截断或被管道过滤，摘要必须自己留在盘上（2026-11-22 被吞过一次）。
 * 返回摘要路径；成功时返回 null。`log` 可注入，测试用它接住打印。
 */
export function writeFailureDigest({ ok, level, changed, ran, selftestOutPath, mutationReportPath, mutationOutPath = null, log = console.log }) {
  if (ok) return null;
  // 路径带 pid：并行变异时多个 selftest 进程会同时写摘要，共用固定名会读到别的进程那份（偶发红）。
  const failurePath = join(tmpdir(), `dsh-gate-failure-${process.pid}.txt`);
  const parts = [
    `gate 失败 ${new Date().toISOString()}`,
    `level=${level}`,
    `changed=${changed.join(",")}`,
    `ran=${ran.join("、") || "无"}`,
  ];
  // 控制台只留断言名，这里存全部 FAIL/CRASH 详情（期望/实际、临时路径）——诊断从这里读。
  try {
    const detail = readText(selftestOutPath)
      .split(/\r?\n/)
      .filter((line) => /^== |\bFAIL\b|\bCRASH\b|^通过 \d+ 项/.test(line))
      .join("\n");
    parts.push(`--- selftest 失败详情 ---\n${detail.length > 0 ? detail : "（输出里没有 FAIL/CRASH 行）"}`);
  } catch {
    parts.push("（selftest 输出读不到）");
  }
  try {
    parts.push(`--- 变异报表 ---\n${readText(mutationReportPath)}`);
  } catch {
    parts.push("（变异报表读不到：预检/选择器在写报表前就退出了，看下面的「变异失败要点」）");
  }
  // 变异输出是唯一同时含「失败变异名」与「!! 块」的地方（2026-11-23）：报表里没有这两类。
  if (mutationOutPath !== null) {
    const lines = mutationFailureLines(mutationOutPath);
    parts.push(
      `--- 变异失败要点（完整输出 ${mutationOutPath}）---\n${lines.length > 0 ? lines.join("\n") : "（输出里没有 - M / !! 行）"}`,
    );
  }
  try {
    writeText(failurePath, `${parts.join("\n")}\n`);
    log(`!! 失败摘要：${failurePath}`);
    return failurePath;
  } catch {
    // 摘要写不出去时，控制台是唯一副本：回显详情，否则「只报红、不给原因」。
    log("!! 失败摘要写不出去（不影响判定），回显失败详情：");
    try {
      const text = readText(selftestOutPath);
      const detail = text
        .split(/\r?\n/)
        .filter((line) => /^== |\bFAIL\b|\bCRASH\b|^通过 \d+ 项/.test(line))
        .join("\n");
      log(detail.length > 0 ? detail : text.slice(-2000));
    } catch {
      log("（selftest 输出也读不到）");
    }
    return null;
  }
}

// 2026-12-11（批 C1，A 口径：看见不拦截）：decl 报告接入。
// 声明（人写卡）与实况（机器推导）的差异只打印、不判红——看见 ≠ 拦截；
// 引擎自己坏（exit≠0、没写出可解析的报告）才红：仪器坏 ≠ 无漂移（同 verify exit 2 的口径）。
// 名单单源在 immunity/tables/decl-points.mjs（2026-12-11 批 C9；2026-12-12 搬进验证工作台）：gate 与引擎 CLI 共用，不在这里再写一份。

/** 报告目录：规格约定 `_AI协作区\tmp\decl-report`（plugin 的上两级），与引擎默认值同一处。 */
export function declReportDir(pluginDir) {
  return resolve(pluginDir, "..", "..", "tmp", "decl-report");
}

/** 引擎/输出坏时的错误摘要：控制台只留「哪坏」，不吐整份输出。 */
function declErrorLines(outPath) {
  try {
    return readText(outPath)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .slice(-5);
  } catch {
    return [];
  }
}

/**
 * 跑 decl 引擎（report 模式）并打印有差异的接入点。
 * 返回 true = 不判红（0 条或有差异）；false = 引擎/输出坏了，gate 红。
 * runner 与 gate 其余步骤同形：run(label, args, capturePath) → exit code。
 */
export function declReportStep({ run, pluginDir, outDir, outPath, log = console.log }) {
  // 先删上一轮的报告：引擎没写出文件时读到旧报告，会把「没跑」读成「0 条」或上一轮的差异。
  let failed = false;
  for (const name of DECL_POINTS) {
    try {
      rmSync(join(outDir, `${name}.json`), { force: true });
    } catch {
      // 删不掉不改变判定：下一步读不到就当仪器坏。
    }
  }
  const status = run(
    "decl",
    [join(pluginDir, "tests", "decl-engine.mjs"), `--only=${DECL_POINTS.join(",")}`, `--out=${outDir}`],
    outPath,
  );
  if (status !== 0) {
    log(`!! decl 报告失败（exit ${status}）：引擎/接入点坏了，报告不可信（仪器坏 ≠ 无漂移）。`);
    const lines = declErrorLines(outPath);
    for (const line of lines) log(`   ${line}`);
    if (lines.length === 0) log("   （引擎输出读不到：没有错误摘要）");
    return false;
  }
  for (const name of DECL_POINTS) {
    let entries;
    try {
      entries = JSON.parse(readText(join(outDir, `${name}.json`)));
    } catch {
      // exit 0 但没写出报告＝引擎没按契约跑完，不是「没有漂移」。
      log(`!! decl 报告读不到（${name}.json）：引擎 exit 0 但没写出报告——按仪器坏处理。`);
      return false;
    }
    if (!Array.isArray(entries) || entries.some((entry) => entry === null || typeof entry !== "object" || typeof entry.key !== "string")) {
      log(`!! decl 报告形状不对（${name}.json）：不是「条目数组」——按仪器坏处理。`);
      return false;
    }
    if (entries.length === 0) continue; // 0 条：不打印任何内容。
    failed = true;
    const counts = {};
    for (const entry of entries) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    const detail = Object.entries(counts)
      .map(([kind, count]) => `${kind} ${count}`)
      .join("、");
    log(`decl: ${name} ${entries.length} 条（${detail}）`);
    const keys = entries.slice(0, 5).map((entry) => entry.key);
    const more = entries.length > keys.length ? `…（共 ${entries.length} 条，只列前 5）` : "";
    log(`  ${name} 前 ${keys.length} 条 key：${keys.join("、")}${more}`);
  }
  // 2026-12-13（用户拍板）：decl 有差异 = gate 直接红，不再只打印；不建"未来差异"白名单
  // （真实树 0 条；要容忍就当场讨论判据，别再挂空豁免）。
  if (failed) {
    log("!! decl 有差异（gate 硬拦）：去修声明表或实况；不再依赖套件被选中。");
    return false;
  }
  return true;
}

/**
 * execute() → { ok, level, changed, ran:[], reload }
 * 成功才写 baseline；写失败返回 ok=false（不能把没记上的成功当成功）。
 */
export function createGate({
  pluginDir,
  run = defaultRun(pluginDir),
  baselinePath = baselinePathOf(pluginDir),
  mutationReportPath = join(tmpdir(), `memory-mutation-report-${process.pid}.json`),
  selftestOutPath = join(tmpdir(), `memory-selftest-${process.pid}.txt`),
  mutationOutPath = join(tmpdir(), `memory-mutation-out-${process.pid}.txt`),
  declOutDir = declReportDir(pluginDir),
  declOutPath = join(tmpdir(), `memory-decl-out-${process.pid}.txt`),
  mutation = false,
  allowFull = null,
  full = false,
  drySelect = false,
  explain = false,
  log = console.log,
}) {

  /** 入口的基：跑一次 apply，抓工具/提示节/事件顺序。抓不到就 null（按“变了”处理）。 */
  async function surfaceHash() {
    const dir = join(tmpdir(), `memory-entry-${process.pid}-${Date.now()}`);
    try {
      mkdirSync(dir, { recursive: true });
      const { apply } = await import(pathToFileURL(entryPath(pluginDir)).href);
      if (typeof apply !== "function") return null;
      return hashSurface(captureEntrySurface(apply, dir));
    } catch {
      return null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

function createExecuteSteps(context) {
  const { pluginDir, full, drySelect, mutation, allowFull, explain, baseline, baselinePath, current, changed, level, ran, runStep, realTree, pkgVersion, versionLogPath, touchesLogic, selftestOutPath, mutationReportPath, mutationOutPath, declOutDir, declOutPath, log, state } = context;
    const step = (name, when, body, label = true) => ({ name, when, run: body, label });
    const STEPS = [
      step("doc-check", () => true, async () => {
        state.ok = runStep("doc-check", [join(pluginDir, "sync-docs.mjs"), "--check"]) === 0;
        // doc-check 的「一致：…」默认只留漂移时；--explain 连一致行一起展开（捕获在 runStep 里）。
        if (state.docCheckText && (!state.ok || explain)) log(state.docCheckText.trimEnd());
        if (!state.ok) return undefined;
        if (level === "A") {
          const badInputs = jsonInputProblems(pluginDir, changed);
          if (badInputs.length > 0) {
            console.log(`!! 输入 JSON 解析失败：\n- ${badInputs.join("\n- ")}`);
            writeFailureDigest({ ok: false, level, changed, ran, selftestOutPath, mutationReportPath, mutationOutPath, log });
            return {
              ok: false,
              level,
              changed,
              ran,
              reload: false,
              refreshPage: false,
              reloadReason: "",
              mutation: null,
              note: "输入 JSON 坏了（A 级改动）",
            };
          }
        }
        if (!full && changed.length === 0 && baseline !== null) {
          let snapshotOk = true;
          if (hasMarker(pluginDir)) {
            try {
              snapshot({ pluginDir, backupsDir: join(pluginDir, "backups") });
            } catch (error) {
              const message = String(error?.message ?? error);
              if (!message.includes("批次已存在且同树")) {
                snapshotOk = false;
                console.error(`!! 无改动补拍接受态快照失败（marker 保留，下次重跑 gate 会再试）：${message}`);
              }
            }
            if (snapshotOk) clearMarker(pluginDir);
          }
          return {
            ok: state.ok && snapshotOk,
            level: "A",
            changed,
            ran,
            reload: false,
            refreshPage: false,
            reloadReason: "自上次 gate 无改动",
            mutation: null,
            note: "自上次 gate 无改动",
          };
        }
        return undefined;
      }),
      step("select", () => !full && realTree && changed.length > 0, async () => {
        try {
          state.selection = selectForGate(pluginDir, changed);
        if (state.selection?.warnings?.length > 0) log(`影子：${state.selection.warnings.length} 条旧有新无（under-claim 0 / harness 过选 ${state.selection.warnings.length}）`);
        } catch (error) {
          state.ok = false;
          log(`!! 套件选择器坏了（kind: broken）：${String(error?.message ?? error)}`);
        }
        if (state.selection !== null && state.selection.violations.length > 0) {
          state.ok = false;
          log(
            `!! 套件选择：${state.selection.violations.length} 个改动文件没有登记（kind: violation）：\n- ${state.selection.violations
              .map((item) => `${item.file}：${item.why}`)
              .join("\n- ")}\n   修法：把它登记进 covers / spawn-read / untested / extern，或改回被覆盖的路径；不要用 --allow-full 绕过。`,
          );
        }
        if (state.selection !== null) {
          const normalInputs = { ...selectionInputs(pluginDir, { suites: SUITES, scanDiEdges, loadComposerSources }), grades: selectionGrades(pluginDir) };
          const comparison = selectSuites({ changed, ...normalInputs });
          if (explain) log(shadowSelectionLine(state.selection, comparison, SUITES.length, "对照（全闭包）"));
        }
        if (drySelect) {
          log(
            `套件选择（dry）：${state.selection === null ? "选择器坏了" : `${state.selection.suites.length} 个套件${state.selection.suites.length > 0 ? `：${state.selection.suites.join("、")}` : ""}`}${
              state.selection?.reason ? `；原因：${state.selection.reason}` : ""
            }`,
          );
          return {
            ok: state.ok,
            level,
            changed,
            ran: ["select"],
            reload: false,
            refreshPage: false,
            reloadReason: "",
            mutation: null,
            note: "",
          };
        }
        return undefined;
      }),
      step("params", () => state.ok && existsSync(join(pluginDir, "params.json")), async () => {
        ran.push("params");
        let missing;
        try {
          missing = [...checkParams(pluginDir), ...checkSwitches(pluginDir)];
        } catch (error) {
          missing = [`清单读不了：${String(error?.message ?? error)}`];
        }
        if (missing.length > 0) {
          console.log(`!! params.json / switches.json 与代码对不上：\n- ${missing.join("\n- ")}`);
          state.ok = false;
        }
      }),
      step("version-log", () => state.ok && pkgVersion && existsSync(versionLogPath), async () => {
        ran.push("version-log");
        const logged = latestLoggedVersion(readText(versionLogPath));
        if (logged !== pkgVersion) {
          console.log(
            `!! 版本号不一致：变更记录最新 v${logged ?? "(无)"}，package.json ${pkgVersion}。给最新一行补版本列，或同步 package.json/locale。`,
          );
          state.ok = false;
        }
      }),
      step("changelog", () => state.ok && touchesLogic && existsSync(versionLogPath), async () => {
        ran.push("changelog");
        const now = new Date();
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
        const loggedDate = latestLoggedDate(readText(versionLogPath));
        if (loggedDate !== today) {
          console.log(
            `!! 改了逻辑文件，但变更记录没有今天的行（最新 ${loggedDate ?? "(无)"}，今天 ${today}）。先补一行再 gate。`,
          );
          state.ok = false;
        }
      }),
      step("verify", () => state.ok && (level !== "A" || full), async () => {
        if (state.selection !== null) {
          const total = SUITES.length;
          if (state.selection.suites.length === total) {
            log(`套件选择：${total}/${total}（${representativeReason(state.selection)}）`);
          } else if (state.selection.suites.length === 0) {
            log(`套件选择：0/${total}${state.selection.reason ? `（${state.selection.reason}）` : ""}——本批不跑 selftest/verify。`);
          } else {
            log(`套件选择：${state.selection.suites.length}/${total}`);
            for (const line of suiteReasonLines(state.selection, explain)) log(line);
          }
        }
        const suiteArgs = full || state.selection === null ? [] : state.selection.suites.length > 0 ? [`--only=${state.selection.suites.join(",")}`] : null;
        if (suiteArgs === null) {
          // 0 个套件：上面的选择输出已带 reason。
        } else if (
          !runSelftestStep({
            run: runStep,
            selftestPath: join(pluginDir, "tests", "verify.mjs"),
            outPath: selftestOutPath,
            extraArgs: ["--verbose", "--parallel", ...suiteArgs],
          })
        ) {
          state.ok = false;
        } else {
          const problems = expectNameProblems(pluginDir, selftestOutPath);
          if (problems.length > 0) {
            state.ok = false;
            const problemLines = problems.map((p) => (typeof p === "string" ? p : `${p.name} → 「${p.expect}」`));
            log(`!! 变异 expect 名核对失败（默认链路不跑变异，但名字必须核得上）：\n- ${problemLines.join("\n- ")}`);
          }
        }
      }),
      step("decl", () => state.ok && level !== "A" && existsSync(join(pluginDir, "tests", "decl-engine.mjs")), async () => {
        if (!declReportStep({ run: runStep, pluginDir, outDir: declOutDir, outPath: declOutPath, log })) {
          state.ok = false;
        }
      }),
      // 2026-12-13（批6a/b）：变异静态检查（--check：锚点/编号/判定器/解析计数/expect 名）默认总跑；
      // 它不跑变异本身（秒级），mutation 关闭时也跑；失败照常红。
      step("mutation:check", () => state.ok && existsSync(join(pluginDir, "tests", "mutate-check.mjs")), async () => {
        const status = runStep("mutation:check", [join(pluginDir, "tests", "mutate-check.mjs"), "--check"]);
        if (status !== 0) {
          state.ok = false;
          log("!! 变异静态检查失败（--check：锚点/编号/判定器/解析计数/expect 名）：修好再 gate。");
        }
      }),
      step("mutation:changed", () => (full && changed.length === 0) || (mutation && state.ok && level !== "A"), async () => {
        if (full && changed.length === 0) {
          log("变异：--full 且无改动，未自动跑全表；需要时显式 node tests/mutate-check.mjs --all。");
        }
        if (!(mutation && state.ok && level !== "A")) return undefined;
        const args = mutationArgs({ pluginDir, changed, allowFull, baselinePath: full || state.selection === null ? selftestOutPath : null, mutationReportPath });
        log(`变异：输出写到 ${mutationOutPath}（失败时只回显 - M / !! 行）`);
        const mutationStatus = runStep("mutation:changed", args, mutationOutPath);
        if (mutationStatus !== 0 && unrunCount(mutationReportPath) > 0) {
          state.resumeArgs = [...args.filter((arg) => arg !== "--fail-fast"), `--resume=${mutationReportPath}`];
        }
        if (mutationStatus !== 0) {
          state.ok = false;
          if (mutationStatus === 2) {
            log("!! 变异检查判不了（exit 2）：参数、基线、报表或工具坏了——不是断言红。");
          } else if (mutationStatus === 1) {
            log("!! 变异检查红（exit 1）：有变异没命中指定断言——改断言。");
          }
          const lines = mutationFailureLines(mutationOutPath);
          log(`!! 变异失败要点（完整输出 ${mutationOutPath}）：`);
          if (lines.length === 0) log("   （输出里没有 - M / !! 行）");
          for (const line of lines) log(line);
        }
        try {
          state.mutationReport = JSON.parse(readText(mutationReportPath));
        } catch {
          state.mutationReport = null;
        }
        if (state.mutationReport !== null && Number(state.mutationReport.selected) === 0) {
          const ack = readText(mutationOutPath)
            .split(/\r?\n/)
            .find((line) => line.includes("没有变异条目") || line.includes("空选中已承认"));
          log(`变异：0 选中${ack === undefined ? "" : `——${ack}`}`);
        }
        if (state.mutationReport !== null) {
          let expectedCanaries = null;
          try {
            expectedCanaries = Number(JSON.parse(readText(join(pluginDir, "tests", "self-check.json"))).canaries);
          } catch {
            expectedCanaries = null;
          }
          const canariesRan = Number(state.mutationReport.canaries);
          const warning = canaryMismatch(expectedCanaries, canariesRan);
          if (warning !== null) log(warning);
        }
        return undefined;
      }),
      step("mutation:resume", () => state.resumeArgs !== null, async () => {
        const resumeStatus = runStep("mutation:resume", state.resumeArgs, mutationOutPath);
        if (resumeStatus === 2) {
          log("!! 续跑判不了（exit 2）：树/名单/选择集与报表不一致，或工具坏了——报表保持半截，tables 会拒收。");
        } else if (resumeStatus !== 0) {
          log("!! 续跑也是红（完整冲突集已写进报表，红还是红）。");
        }
        state.resumeArgs = null;
      }),
      step("finalize", () => state.ok, async () => {
        let pkgText = null;
        try {
          pkgText = readText(packageJsonPath(pluginDir));
        } catch {
          pkgText = null;
        }
        state.pkgNow = pkgText === null ? null : pkgFingerprintOf(pkgText);
        let tableReadFailure = "";
        try {
          mkdirSync(dirname(baselinePath), { recursive: true });
          let tableText = null;
          try {
            tableText = readText(join(pluginDir, "immunity", "tables", "mutations.mjs"));
          } catch (error) {
            tableReadFailure = `读变异表失败：${String(error?.message ?? error)}（baseline 已写，这次没有可留的旧表）`;
            console.error(`!! ${tableReadFailure}`);
          }
          let savedMutation = null;
          if (state.mutationReport !== null) {
            savedMutation = tableText === null ? { ...state.mutationReport } : { ...state.mutationReport, table: tableText };
          }
          writeBaseline(baselinePath, { files: current, entrySurface: await surfaceHash(), mutation: savedMutation, pkgRuntime: state.pkgNow });
          let snapshotOk = true;
          try {
            snapshot({ pluginDir, backupsDir: join(pluginDir, "backups") });
          } catch (error) {
            const message = String(error?.message ?? error);
            if (message.includes("批次已存在且同树")) {
              // 同秒重复且内容一致：备份已在，按成功处理。
            } else {
              snapshotOk = false;
              state.ok = false;
              state.snapshotFailure = message;
              console.error(`!! 接受态快照失败（marker 保留；下次 gate 即使无改动也会补拍；本轮判失败，不重载）：${message}`);
            }
          }
          if (snapshotOk) clearMarker(pluginDir);
          state.tableReadFailure = tableReadFailure;
        } catch (error) {
          return { ok: false, level, changed, ran, reload: false, refreshPage: false, mutation: null, note: `baseline 写不进去：${String(error?.message ?? error)}` };
        }
        return undefined;
      }, false),
    ];
  return STEPS;
}

  async function execute() {
    const baseline = readBaseline(baselinePath);
    const current = treeHash(pluginDir);
    const changed = changedFiles({ baseline, current });
    const level = classify(changed);
    const ran = [];
    const runStep = (label, args, capture) => {
      ran.push(label);
      const actualCapture = capture ?? (label === "doc-check" ? docCheckOutPath : undefined);
      const status = run(label, args, actualCapture);
      if (label === "doc-check") {
        try {
          state.docCheckText = readText(docCheckOutPath);
        } catch {
          state.docCheckText = "";
        }
      }
      return status;
    };
    const realTree = resolve(pluginDir) === resolve(dirname(fileURLToPath(import.meta.url)));
    let pkgVersion = null;
    try {
      pkgVersion = JSON.parse(readText(packageJsonPath(pluginDir))).version ?? null;
    } catch {
      pkgVersion = null;
    }
    const versionLogPath = changelogPath(dirname(pluginDir));
    const touchesLogic = logicChanged(changed);
    const state = { ok: true, selection: null, mutationReport: null, resumeArgs: null, pkgNow: null };
    const docCheckOutPath = join(tmpdir(), `memory-gate-doc-check-${process.pid}.txt`);
    const STEPS = createExecuteSteps({ pluginDir, full, drySelect, mutation, allowFull, explain, baseline, baselinePath, current, changed, level, ran, runStep, realTree, pkgVersion, versionLogPath, touchesLogic, selftestOutPath, mutationReportPath, mutationOutPath, declOutDir, declOutPath, log, state });
    for (const stepItem of STEPS) {
      if (stepItem.when !== undefined && !stepItem.when()) {
        state.skipped = state.skipped === undefined ? [stepItem.name] : [...state.skipped, stepItem.name];
        continue;
      }
      const outcome = await stepItem.run();
      if (outcome !== undefined) return outcome;
    }
    const runtime = runtimeFiles(pluginDir);
    const { reload, refreshPage, reason: reloadReason } = reloadDecision({ changed, baseline, pkgNow: state.pkgNow, runtime });
    writeFailureDigest({ ok: state.ok, level, changed, ran, selftestOutPath, mutationReportPath, mutationOutPath, log });
    const notes = [];
    if (state.tableReadFailure) notes.push(state.tableReadFailure);
    if (state.snapshotFailure) notes.push(`接受态快照失败：${state.snapshotFailure}`);
    return {
      ok: state.ok,
      level,
      changed,
      ran,
      reload: state.ok && reload,
      refreshPage,
      reloadReason,
      mutation: state.mutationReport,
      ...(notes.length === 0 ? {} : { note: notes.join("；") }),
    };
  }

  return { execute };
}

/**
 * 绿了且运行期有改：自动重载（只改 profile patch 的 reload-marker）。
 * 副本（mutation 的 tmp 拷贝）跳过——那里的“绿”不能上线真实例。
 * 返回 { note, reloaded }：reloaded 为真时，调用方还要单独打印重载窗口的读法
 * （lib/reload.mjs 的 RELOAD_WINDOW_NOTE）——那句是预测，不是汇报，别并进总结行。
 */
async function autoReloadNote(pluginDir, changed = []) {
  const real = resolve(pluginDir).toLowerCase();
  if (real.startsWith(resolve(tmpdir()).toLowerCase())) {
    return { note: "；运行时已改（副本里不自动重载）", reloaded: false, failed: false };
  }
  const patchPath = profilePatchPath();
  if (patchPath === "" || !existsSync(patchPath)) {
    // 2026-12-08（A1）：没有 patch 时原先返回 failed:false——gate 绿、baseline 已写、下一轮「无改动」
    // 早退，这次重载永远不会再试。按失败处理：回写旧 baseline，让下一轮重来，并在健康行留痕。
    const reloadMonitor = createReloadMonitor({ root: MEMORY_DIR });
    const line = "运行时已改但没有可用的 patch（DSH_PROFILE_DIR 未设或 patch 不在）：这次改动没有上线。";
    try {
      reloadMonitor.writeFailure({ at: new Date().toISOString(), by: "gate", message: line });
    } catch {
      // 留痕失败不改变判定。
    }
    return { note: `；${line}`, reloaded: false, failed: true };
  }
  const reloadMonitor = createReloadMonitor({ root: MEMORY_DIR });
  let before = "";
  let plan = null;
  let lastFailure = "";
  // 2026-12-08（2a-3）：凭据跟着「作决定的那次读」与「那次提交」走。写前现取 sha 只能发现
  // 「两次取 sha 之间」的变化，发现不了「作决定之后、第一次取 sha 之前」别人写的变化——
  // 那种变化会被当成「基准就是新内容」而整份覆盖掉。
  let beforeSha = "";
  let writtenSha = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      // 2026-12-09（PS-1）：文本与 sha 必须来自**同一次读**（readChecked）。原先 readText 后
      // fileSha 是两次读：并发写落在中间时，checked 写拿旧文本对新 sha 比——恒过，把别人的
      // 更新整份覆盖。文件不存在时显式拒绝，别让下面的 planReload 把"空文件"当成唯一解释。
      const checked = readChecked(patchPath);
      if (checked.missing) throw new Error(`patch 不存在：${patchPath}`);
      before = checked.text;
      beforeSha = checked.sha;
      // marker 每次都必须不同：dsh-hmr 只比较 patch 文本，相同就是空转。
      plan = planReload(before, Date.now() + attempt);
      if (!plan.ok) throw new Error(plan.error);
      if (!plan.changed) return { note: "；marker 未变，未触发重载", reloaded: false, failed: false };
      // 2026-12-05（6.2）：marker 的写入时刻就是「新实例的 loadedAt 必须晚于」的门槛。
      const markerAt = Date.now();
      // 基准 = 读到 before 的那次读；不是写前现取。
      writeTextAtomicChecked(patchPath, plan.after, beforeSha);
      // 这次提交产出的凭据：后面「还原 marker」「回滚 patch」都以它为基准——
      // 若有人在我们提交之后改过目标，就报冲突、保留对方的版本，而不是拿 before 覆盖他。
      writtenSha = textSha(plan.after);
      reloadMonitor.appendEvent({ event: "reload-attempt", by: "gate", attempt, marker: plan.afterLine, changed });
      // 重载后自检：插件自己写 loaded；等不到就是「插件不在运行」，不能当成功报。
      const activated = await waitForActivation({ root: MEMORY_DIR, sinceMs: markerAt });
      if (activated.ok) {
        reloadMonitor.clearFailure();
        reloadMonitor.appendEvent({
          event: "reload-ok",
          by: "gate",
          attempt,
          version: String(activated.state?.version ?? ""),
        });
        return {
          note: `；已自动重载（${plan.afterLine}）；新实例已激活（v${String(activated.state.version ?? "?")}）`,
          reloaded: true,
          failed: false,
        };
      }
      lastFailure = activationFailureLine(activated.state);
      // 2026-12-07：宿主 HMR 只替换「自应用就绪以来文件在磁盘上真的变过」的模块（dsh-hmr）。
      // 运行实例若已加载当前全部运行期代码，这次写 marker 是空转：不产生新实例，也不能算失败。
      const state = readLoadState(MEMORY_DIR);
      // 2026-12-10（M-05）：先校验 pid 活着——死 pid/缺 pid 的 loadedAt 不认（见 instanceLoadedAtOf）。
      const loadedAt = instanceLoadedAtOf(state);
      const newest = newestCodeMtime(pluginDir, runtimeFiles(pluginDir));
      if (isInstanceFresh({ loadedAt, newest })) {
        try {
          // 没有真正重载：把 marker 还原，patch 保持原样（也避免留下假的加载期变动）。
          writeTextAtomicChecked(patchPath, before, writtenSha);
        } catch (error) {
          console.error(`!! 运行实例已是当前代码，但 marker 还原失败：${String(error?.message ?? error)}`);
        }
        reloadMonitor.appendEvent({ event: "reload-noop", by: "gate", attempt });
        return { note: "；运行实例已是当前代码，无需重载", reloaded: false, failed: false };
      }
      // 还有一次机会：宿主 reconcile 的偶发抛错被吞掉时，第二次通常能过（2026-12-07 实测）。
    } catch (error) {
      lastFailure = `自动重载失败：${String(error?.message ?? error)}`;
    }
  }
  // 两次都没成：先按 D23 处理「改的是加载期 patch」的回滚，再留失败标记。
  if (Array.isArray(changed) && changed.includes(PATCH_FILE)) {
    const restoreAt = Date.now();
    try {
      const restoreSha = writtenSha;
      writeTextAtomicChecked(patchPath, before, restoreSha);
      const restored = await waitForActivation({ root: MEMORY_DIR, sinceMs: restoreAt });
      if (restored.ok) {
        console.error(`!! 新配置没有起来，已回滚 patch：旧内容已写回并激活（v${String(restored.state?.version ?? "?")}）。`);
      } else {
        console.error(`!! 回滚也未激活：${activationFailureLine(restored.state)}`);
      }
    } catch (error) {
      console.error(`!! 回滚写回 patch 失败：${String(error?.message ?? error)}——请手动恢复 patch 并重启 DSH。`);
    }
  }
  reloadMonitor.writeFailure({
    at: new Date().toISOString(),
    by: "gate",
    marker: plan?.afterLine ?? "",
    changed,
    message: lastFailure,
  });
  reloadMonitor.appendEvent({ event: "reload-failed", by: "gate", attempts: 2, message: lastFailure });
  return { note: `；${lastFailure}`, reloaded: false, failed: true };
}

/**
 * 重载失败后回写上一份 baseline（2026-12-10 / GA-4；2026-12-12 GA-N1 改无条件写）。
 * 语义是「覆盖本轮自己写的 baseline」——唯一走 restore 的路径在本轮里必已覆盖过它，任何版本校验
 * 都会恒判 STALE 并把失败吞掉。所以这里只做整份替换（replaceText），失败如实抛给调用方判「通道断」。
 * baseline 不存在/空（读入时 missing 或空文件）→ 删掉，让下一轮从头判断；读入的是坏文件 → 删掉重来。
 */
export function restoreBaselineAfterReloadFailure({
  baselinePath,
  checked,
  write = replaceText,
  remove = rmSync,
}) {
  if (checked === null || checked === undefined || checked.missing === true || checked.text === "") {
    remove(baselinePath, { force: true });
    return;
  }
  write(baselinePath, checked.text, { backup: false });
}

/**
 * 执行选择（2026-12-12 P2 证据分区，已切默认）：有变异证据的文件走 opaque（index.js 不展开），
 * 其余文件走完整闭包保守；逐文件选择后并集，violations/reasons 一并合并。
 */
export function partitionSelection({ changed = [], mutationFiles = new Set(), selectNormal, selectOpaque }) {
  const files = Array.isArray(changed) ? changed : [];
  const evidence = files.filter((file) => mutationFiles.has(file));
  const conservative = files.filter((file) => !mutationFiles.has(file));
  const suites = new Set();
  const violations = [];
  const reasons = new Map();
  const reasonText = new Set();
  const collect = (result) => {
    for (const suite of result.suites ?? []) suites.add(suite);
    for (const violation of result.violations ?? []) violations.push(violation);
    if (typeof result.reason === "string" && result.reason !== "") reasonText.add(result.reason);
    for (const [suite, list] of result.reasons ?? []) {
      const merged = reasons.get(suite) ?? [];
      for (const item of list) if (!merged.includes(item)) merged.push(item);
      reasons.set(suite, merged);
    }
  };
  if (evidence.length > 0) for (const file of evidence) collect(selectOpaque([file]));
  if (conservative.length > 0) for (const file of conservative) collect(selectNormal([file]));
  const base = [...reasonText].join("；");
  const reason = conservative.length > 0 ? `${base}${base === "" ? "" : "；"}证据分区：${conservative.length} 个无证据文件走完整闭包保守` : base;
  return { suites: [...suites].sort(), violations, reason, reasons, evidence, conservative };
}

/** 兼容旧探针/单测：只返回 suites/evidence/conservative 的影子视图（执行用 partitionSelection）。 */
export function shadowSelection(args) {
  const result = partitionSelection(args);
  return { suites: result.suites, evidence: result.evidence, conservative: result.conservative };
}

/** 套件选择 + violation 输出（供 execute）：证据分区逐文件选，再并集。 */
function selectForGate(pluginDir, changed) {
  const mutationFiles = new Set(
    parseMutationTable(readText(join(pluginDir, "immunity", "tables", "mutations.mjs"))).map((mutation) => mutation.file ?? entryName()),
  );
  const normalInputs = selectionInputs(pluginDir, { suites: SUITES, scanDiEdges, loadComposerSources });
  const opaqueInputs = selectionInputs(pluginDir, { suites: SUITES, scanDiEdges, loadComposerSources, opaqueRoots: [entryName()] });
  return partitionSelection({
    changed,
    mutationFiles,
    selectNormal: (files) => selectSuites({ changed: files, ...normalInputs }),
    selectOpaque: (files) => selectSuites({ changed: files, ...opaqueInputs }),
  });
}

/** 逐套件原因行：默认不打印（--explain 才展开）。只读、不改执行。 */
export function suiteReasonLines(selection, explain) {
  if (!explain || selection === null) return [];
  return selection.suites.map((suite) => `  ${suite} ← ${(selection.reasons?.get(suite) ?? []).join("；")}`);
}

/** 变异覆盖行：跑过变异或 --explain 才打印（默认不再常驻「按需 --mutation」）。 */
export function shouldPrintCoverage(result, explain) {
  if (explain) return true;
  if (result?.mutation != null) return true;
  return Array.isArray(result?.ran) && result.ran.some((step) => String(step).startsWith("mutation"));
}

/** 对照/影子行：prefix 缺省「影子选择」；N/35（+a −b：名字）。只打印，不改执行。 */
export function shadowSelectionLine(selection, other, total, prefix = "影子选择") {
  const before = new Set(selection.suites);
  const after = new Set(other.suites);
  const added = other.suites.filter((suite) => !before.has(suite));
  const removed = selection.suites.filter((suite) => !after.has(suite));
  const names = [...added.map((suite) => `+${suite}`), ...removed.map((suite) => `−${suite}`)];
  const shown = names.slice(0, 8).join("、");
  return `${prefix}：${other.suites.length}/${total}（+${added.length} −${removed.length}${shown ? `：${shown}${names.length > 8 ? "…" : ""}` : ""}）`;
}

/** N/总数 时挑一条最能说明「为什么全选」的原因（如可达 index.js）。 */
function representativeReason(selection) {
  for (const list of selection.reasons?.values() ?? []) {
    for (const reason of list) {
      if (reason.startsWith("可达") && reason.includes(entryName())) return reason;
    }
  }
  for (const list of selection.reasons?.values() ?? []) {
    if (list.length > 0) return list[0];
  }
  return "全部套件";
}


export function baselineRestoreLines({ restored, error }) {
  if (restored === true) {
    return {
      error: null,
      info: "!! 已回写上一份 baseline：下一次 node gate.mjs 会再试重载；两次都失败再看 hmr-events.jsonl 与宿主 console。",
    };
  }
  return {
    error: `!! baseline 回写失败（通道断）：${String(error?.message ?? error ?? "未知错误")}——先修文件通道/权限（或删掉 baseline 让下一轮重建），再手跑 node gate.mjs；不要直接重跑。`,
    info: null,
  };
}

// CLI 参数（2026-12-12 统一到 lib/cli-args.mjs）：gate 只认这四项。
export const GATE_SPEC = {
  flags: [
    { name: "mutation", type: "boolean" },
    { name: "upgrade", type: "boolean" },
    { name: "init", type: "boolean" },
    { name: "allow-full", type: "string", inlineOnly: true },
    { name: "full", type: "boolean" },
    { name: "dry-select", type: "boolean" },
    { name: "explain", type: "boolean" },
  ],
  positionals: [],
};

/** gate 的 CLI 解析（纯函数，供自测；未知/多余参数进 errors，--help 只置 help）。 */
export function gateCli(argv) {
  const parsed = parseArgs(argv, GATE_SPEC);
  const errors = [...parsed.errors];
  if (parsed.rest.length > 0) errors.push(`未知参数：${parsed.rest.join(" ")}；用 --help 看可用参数`);
  const allowFullValue = parsed.values["allow-full"];
  return {
    ...parsed,
    errors,
    mutation: parsed.values.mutation === true,
    upgrade: parsed.values.upgrade === true,
    init: parsed.values.init === true,
    full: parsed.values.full === true,
    drySelect: parsed.values["dry-select"] === true,
    explain: parsed.values.explain === true,
    allowFull: allowFullValue === undefined ? null : `--allow-full=${allowFullValue}`,
  };
}

// CLI：node gate.mjs [--init]
// --init 只写当前 baseline（首次接入用），不跑闸门。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pluginDir = dirname(fileURLToPath(import.meta.url));
  const cli = gateCli(process.argv.slice(2));
  if (cli.help) {
    console.log(helpText(GATE_SPEC));
    process.exit(0);
  }
  if (cli.errors.length > 0) {
    console.error(cli.errors.join("\n"));
    process.exit(2);
  }
  // 全量承认由操作者给：node gate.mjs --allow-full="<原因>"（会转发给变异检查并记进日志）。
  const allowFull = cli.allowFull;
  const mutation = cli.mutation;
  if (cli.upgrade) {
    // 升级检查：清单来自 lib/upgrade.mjs（可测的数据），这里只负责跑与打印。
    const plan = upgradePlan();
    const runCli = (args) =>
      spawnSync(process.execPath, args, { stdio: "inherit", cwd: pluginDir, timeout: UPGRADE_TIMEOUT_MS }).status ?? 1;
    // 2026-12-04：裸调让坏清单变成崩栈（execute 里已有 try/catch，这条分支漏了）。
    let missing = [];
    try {
      missing = [...checkParams(pluginDir), ...checkSwitches(pluginDir)];
    } catch (error) {
      missing = [`params.json / switches.json 读不出：${String(error?.message ?? error)}`];
    }
    if (missing.length > 0) console.log(`!! params.json / switches.json 与代码对不上：\n- ${missing.join("\n- ")}`);
    const results = {
      "doc-check": runCli([join(pluginDir, "sync-docs.mjs"), "--check"]),
      params: missing.length === 0 ? 0 : 1,
      selftest: runCli([join(pluginDir, "tests", "selftest.mjs")]),
      "check-injection": runCli([join(pluginDir, "check-injection.mjs")]),
    };
    const checks = plan.checks.map((name) => [name, results[name] ?? 1]);
    const ok = checks.every(([, status]) => status === 0);
    console.log(`\n升级静态检查：${ok ? "通过" : "失败"}（${checks.map(([name, s]) => `${name}=${s}`).join("、")}）`);
    console.log(`下面 ${plan.live.length} 件要实机做（gate 调不到活插件）：`);
    plan.live.forEach((line, i) => console.log(`${i + 1}. ${line}`));
    process.exitCode = ok ? 0 : 1;
  } else if (cli.init) {
    const pluginDir = dirname(fileURLToPath(import.meta.url));
    let surface = null;
    try {
      const { apply } = await import(pathToFileURL(entryPath(pluginDir)).href);
      const dir = join(tmpdir(), `memory-entry-${process.pid}-${Date.now()}`);
      try {
        mkdirSync(dir, { recursive: true });
        surface = typeof apply === "function" ? hashSurface(captureEntrySurface(apply, dir)) : null;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      surface = null;
    }
    writeBaseline(baselinePathOf(pluginDir), { files: treeHash(pluginDir), entrySurface: surface });
    console.log(`gate：已写 baseline（--init，未跑闸门；entrySurface=${surface === null ? "未捕获" : "已记录"}）`);
  } else {
    const pluginDir = dirname(fileURLToPath(import.meta.url));
    const baselinePath = baselinePathOf(pluginDir);
    // 2026-12-07：重载失败时要把 baseline 回写，否则下一轮 gate 认为「无改动」、永远不再试。
    // 2026-12-10（GA-4）：文本与 sha 必须来自同一次读；回写点现取 fileSha 与自己比恒过（分钟级窗口不设防）。
    let baselineChecked = null;
    try {
      baselineChecked = readChecked(baselinePath);
    } catch {
      baselineChecked = null;
    }
    // 2026-12-08（A8）：gated 文件被锁/不可解码时，treeHash/readText 会裸抛穿 execute，顶层 await 未捕获
    // → 崩栈收场：没有 verdict、没有失败摘要。这里折成 exit 2（工具坏），与 params 的 W-4 同一口径。
    let result;
    try {
      result = await createGate({ pluginDir, allowFull, mutation, full: cli.full, drySelect: cli.drySelect, explain: cli.explain }).execute();
    } catch (error) {
      console.error(`!! gate 崩了（多半是某个 gated 文件被锁/不可解码）：${String(error?.message ?? error)}`);
      console.log("VERDICT=red（工具坏，exit 2；这不是断言红）");
      process.exit(2);
    }
    const coverage = coverageLine(result);
    let pkgVersion = "?";
    try {
      pkgVersion = JSON.parse(readText(packageJsonPath(pluginDir))).version;
    } catch {
      pkgVersion = "?";
    }
    const reloadInfo = result.reload && result.ok ? await autoReloadNote(pluginDir, result.changed) : null;
    const reloadFailed = reloadInfo !== null && reloadInfo.failed === true;
    // 2026-12-04：重载与不重载都要说原因，别让人从「没重载」猜。
    const reloadTail = result.reload
      ? `；重载判定：${result.reloadReason ?? "原因未知"}${
          reloadInfo !== null ? reloadInfo.note : result.ok ? "；运行时已改，需要重载" : "；本轮没通过，不重载"
        }`
      : `；不重载：${result.reloadReason ?? "原因未知"}`;
    console.log(
      `gate：level=${result.level} 改动 ${result.changed.length} 个，跑了 ${result.ran.join("、") || "无"}；${
        result.ok ? "通过" : "失败"
      }${reloadTail}\n构建：v${pkgVersion}+${localStamp()}`,
    );
    if (shouldPrintCoverage(result, cli.explain)) console.log(coverage);
    // 重载窗口单独一行：它是给下一步的预测，混在「通过」后面会被当成装饰。
    if (reloadInfo !== null && reloadInfo.reloaded) console.log(RELOAD_WINDOW_NOTE);
    // 2026-12-08：客户端文件改动不重载宿主，但必须给出动作——否则「不重载」被读成「不用管」。
    if (result.ok && result.refreshPage === true) console.log(REFRESH_PAGE_NOTE);
    if (reloadFailed) {
      let restored = false;
      let restoreError = null;
      try {
        restoreBaselineAfterReloadFailure({ baselinePath, checked: baselineChecked });
        restored = true;
      } catch (error) {
        restoreError = error;
      }
      // GA-N1：健康行要区分「可重试」与「通道断」——把回写结果写回失败标记（写不进去就只剩 console）。
      try {
        const monitor = createReloadMonitor({ root: MEMORY_DIR });
        const previous = monitor.readFailure() ?? { at: new Date().toISOString(), by: "gate" };
        monitor.writeFailure({ ...previous, restored });
      } catch {
        // 标记写不进去不改变判定。
      }
      console.error(`!! ${String(reloadInfo.note ?? "").replace(/^；/, "")}`);
      const restoreLines = baselineRestoreLines({ restored, error: restoreError });
      if (restoreLines.error !== null) console.error(restoreLines.error);
      if (restoreLines.info !== null) console.error(restoreLines.info);
    }
    // 最后一行是给人/智能体读的结论：退出码会被 shell 管道篡改，这一行不会（2026-11-22）。
    const code = reloadFailed ? 2 : result.ok ? 0 : 1;
    console.log(verdictLine({ code }));
    process.exitCode = code;
  }
}
