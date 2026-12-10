// 闸门分级与调用顺序：用假 runner，不真跑 selftest/变异。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, PLUGIN } from "../harness.mjs";
import { readChecked, textSha, writeTextAtomicChecked } from "../../lib/atomic.mjs";
import { classify, coverageLine, createGate, failureLines, instanceLoadedAtOf, restoreBaselineAfterReloadFailure, runSelftestStep, treeHash, writeFailureDigest } from "../../gate.mjs";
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

export const covers = ["gate.mjs", "reload.mjs", "lib/gate-report.mjs", "lib/gate-steps.mjs", "lib/upgrade.mjs", "lib/reload-monitor.mjs", "organs/reload-monitor.mjs", "immunity/state.mjs", "lib/verify/expects.mjs", "lib/verify/timeouts.mjs"];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "memory-gate-"));
  for (const sub of ["lib", "organs", "domains", "tools", "wire", "tests"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, "index.js"), "import './lib/a.mjs';\n", "utf8");
  writeFileSync(join(dir, "lib", "a.mjs"), "export const x = 1;\n", "utf8");
  writeFileSync(join(dir, "tools", "b.mjs"), "import '../lib/a.mjs';\n", "utf8");
  writeFileSync(join(dir, "tests", "suite-list.mjs"), "export const SUITES = [];\n", "utf8");
  writeFileSync(join(dir, "sync-docs.mjs"), "\n", "utf8");
  writeFileSync(join(dir, "tests", "selftest.mjs"), "\n", "utf8");
  writeFileSync(join(dir, "tests", "mutate-check.mjs"), "\n", "utf8");
  // 夹具要长得像真树：gate 的金丝雀审计读它；缺了会让桩报告触发「自检可能被跳过」的假警报。
  writeFileSync(join(dir, "tests", "self-check.json"), `${JSON.stringify({ canaries: 2 })}\n`, "utf8");
  return dir;
}

export async function run() {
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
      writeFileSync(
        join(sentinelDir, "tests", "mutate-check.mjs"),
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
  // 2026-12-05（M-10）：起点标记的锚点正则必须与真实表同形。旧正则漏了引号，真表上数出 0 个锚点，
  // `anchors > 0` 的哨兵整段失效——格式漂移时静默绿。真表与一条「冒号后有空格」的漂移各钉一次。
  {
    const realTable = readFileSync(join(PLUGIN, "tests", "mutate-check.mjs"), "utf8");
    const anchors = (realTable.match(/"name"\s*:\s*"M\d+/g) ?? []).length;
    const objects = (realTable.match(/\{"name":"M/g) ?? []).length;
    check("真实变异表：起点标记锚点数与对象数一致", anchors > 0 && anchors === objects, `${anchors}/${objects}`);
  }
  {
    const driftDir = mkdtempSync(join(tmpdir(), "expect-anchor-"));
    try {
      mkdirSync(join(driftDir, "tests"), { recursive: true });
      writeFileSync(
        join(driftDir, "tests", "mutate-check.mjs"),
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
  // 2026-12-10（GA-3）：读不到/解不出断言清单 ≠ 每条变异 expect 都不存在。
  // 后者会 gate 红但把真因说成「断言改名」，人照着改断言；前者必须单独报。
  {
    const dir = mkdtempSync(join(tmpdir(), "expect-missing-list-"));
    try {
      mkdirSync(join(dir, "tests"), { recursive: true });
      writeFileSync(
        join(dir, "tests", "mutate-check.mjs"),
        '  {"name":"M1 甲","expect":"断言甲"},\n  {"name":"M2 乙","expect":"断言乙"},\n',
        "utf8",
      );
      const noOut = expectNameProblems(dir, join(dir, "out.txt"));
      check(
        "断言清单读不到：单独报，不逐条判「不存在」（GA-3）",
        noOut.length === 1 && String(noOut[0]).includes("断言清单读不到"),
        JSON.stringify(noOut),
      );
      writeFileSync(join(dir, "out.txt"), "这行不是 selftest 输出\n", "utf8");
      const garbled = expectNameProblems(dir, join(dir, "out.txt"));
      check(
        "断言清单解不出：单独报，不逐条判「不存在」（GA-3）",
        garbled.length === 1 && String(garbled[0]).includes("断言清单是空的"),
        JSON.stringify(garbled),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // 2026-12-10（GA-4）：reload 失败回写 baseline 的凭据必须是「读到它那次」的 sha。
  // 回写点现取 fileSha 与 writeTextAtomicChecked 内部的 now 同刻同源，恒过——别人在 gate 跑动期间
  // 改过 baseline 也会被无声盖掉。这里模拟「读入后、回写前」另一个写者改了它。
  {
    const dir = mkdtempSync(join(tmpdir(), "baseline-restore-"));
    try {
      const path = join(dir, ".gate-baseline.json");
      writeFileSync(path, '{"version":1,"files":{}}\n', "utf8");
      const checked = readChecked(path);
      writeFileSync(path, '{"version":1,"files":{"x":1}}\n', "utf8");
      let conflict = null;
      try {
        restoreBaselineAfterReloadFailure({ baselinePath: path, checked });
      } catch (error) {
        conflict = error;
      }
      check(
        "baseline 回写用读入时的 sha：别人改过就拒绝（GA-4）",
        conflict !== null && conflict.code === "STALE_FILE" && readFileSync(path, "utf8").includes('"x":1'),
        String(conflict?.message ?? "没有报错"),
      );
      let removed = false;
      restoreBaselineAfterReloadFailure({ baselinePath: join(dir, "none.json"), checked: null, remove: () => { removed = true; } });
      check("baseline 读入时就不存在：删掉而不是凭空写（GA-4）", removed === true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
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
  // 根 CLI 是执行逻辑：改了必须跑 selftest，不能按文档跳过。
  check("根 CLI 按 C 级分级", classify(["gate.mjs"]) === "C", classify(["gate.mjs"]));
  check("文档仍是 A 级", classify(["导航.md"]) === "A", classify(["导航.md"]));
  check("根 CLI 不需要重载", needsReload("gate.mjs") === false, "");
  check("index.js 需要重载", needsReload("index.js") === true, "");
  check("client.js 需要刷新页面", needsPageRefresh("client.js") === true && needsReload("client.js") === false, "");
  // 2026-12-05（低19）：补丁文件进 hash 输入（改 patch 不再报「0 改动」）；图标也要刷新页面。
  check("cordis.patch.yml 进改动集", gatedFiles(PLUGIN).includes(PATCH_FILE), "");
  // 2026-12-06：看见不够——改 patch 必须触发重载（加载期输入，不在 import 闭包里）。
  check("cordis.patch.yml 改动要重载（加载期输入）", needsReload(PATCH_FILE) === true, "");
  check(
    "重载判定：只改 patch 也要重载",
    reloadDecision({ changed: [PATCH_FILE], baseline: null, pkgNow: null, runtime: new Set() }).reload === true,
    "",
  );
  check("icon.svg 需要刷新页面", needsPageRefresh("icon.svg") === true && needsReload("icon.svg") === false, "");
  // 默认链路不跑变异，但 expect 写错名（或断言被改名）必须当场红：静态核名的纯函数。
  check(
    "变异 expect 名不存在被点出",
    expectProblems({ mutations: [{ name: "M1", expect: "根本没这条断言" }], assertions: ["真实断言"] }).length === 1,
  );
  check(
    "变异 expect 名存在时通过",
    expectProblems({ mutations: [{ name: "M1", expect: "真实断言" }], assertions: ["真实断言"] }).length === 0,
  );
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
  check(
    "升级清单：静态四项 + 实机四条",
    upgradePlan().checks.length === 4 && upgradePlan().live.length === 4,
    JSON.stringify(upgradePlan()),
  );
  check("分级：lib 是 C", classify(["lib/a.mjs"]) === "C", classify(["lib/a.mjs"]));
  check("分级：index 是 D", classify(["index.js"]) === "D", classify(["index.js"]));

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

  // 覆盖行：mutation 缺失（undefined）时不能崩——早退对象就是这种形状。
  let line;
  try {
    line = coverageLine({ mutation: undefined });
  } catch {
    line = "CRASH";
  }
  check("覆盖行：mutation 缺失时不崩", line === "变异：按需（--mutation）", line);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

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
