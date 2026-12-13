// 变异检查：把新规则各自破坏掉，跑 selftest，**指定的那条断言**必须变红。
// 只看 exit≠0 不算捕获（2026-11-14 修）：语法错、harness 崩、别的断言红，都会让退出码非零。
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SUITES } from "./suite-list.mjs";
import { affectedMutations, affectedSuites, buildGraph, buildTestGraph, computeAffected, invalidMutationTargets, latestBatch, parseMutationTable, selectMutations, tableCheck, tableDiff } from "../lib/affected.mjs";
import { mutationSummary, splitCoverage } from "../lib/mutation-summary.mjs";
import { BASELINE_FILE, clearMutationLock, readBaseline, setMutationLock, STATE_FILES } from "../immunity/state.mjs";
import { captureEntrySurface, hashSurface } from "../lib/entry-surface.mjs";
import { FULL, decide } from "../lib/verify/plan.mjs";
import { catalog } from "../lib/verify/catalog.mjs";
import { mutationExitCode } from "../lib/verify/refuse.mjs";
import { judgeAlive, judgeCanary, judgeCapture, shouldStop } from "../lib/verify/judge.mjs";
import { duplicateMutationIds, expectProblems } from "../lib/verify/expects.mjs";
import { literalCheckNames } from "../lib/check-names.mjs";
import { tableRemovals } from "../lib/mutation-table.mjs";
import { defaultJobs, runPool } from "../lib/verify/pool.mjs";
import { chooseBaseline } from "../lib/verify/baseline.mjs";
import { MUTATION_TIMEOUT_MS, VERIFY_TIMEOUT_MS, timedOut } from "../lib/verify/timeouts.mjs";
import { stableTreeHash } from "../lib/change-set.mjs";
import { writeTextAtomic } from "../lib/atomic.mjs";
import { readText } from "../lib/text-io.mjs";
import { canarySha } from "../lib/state-read.mjs";
import { blockFor } from "../lib/block-map.mjs";
import { CANARIES } from "./verify/canaries.mjs";
import { MUTATIONS } from "../immunity/tables/mutations.mjs";

const SRC = dirname(fileURLToPath(import.meta.url)); // plugin/tests
const PLUGIN = join(SRC, "..");
// 自检代码哈希（2026-11-22）：金丝雀表被改动而 manifest 没更新时，只警告、不失败。
{
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(join(PLUGIN, "tests", "self-check.json"), "utf8"));
  } catch {
    manifest = null;
  }
  let actual = null;
  try {
    // 哈希口径在 lib/state-read.mjs 的 canarySha（tables.mjs 写 self-check.json 也调它）。
    actual = canarySha(join(SRC, "verify", "canaries.mjs"));
  } catch {
    actual = null;
  }
  if (manifest === null || actual === null) {
    console.log("⚠ 自检代码警告：tests/self-check.json 或 tests/verify/canaries.mjs 缺失/损坏，金丝雀表没被哈希钉住");
  } else if (manifest.sha256 !== actual || Number(manifest.canaries) !== CANARIES.length) {
    console.log("⚠ 自检代码警告：哈希过期，更新 tests/self-check.json（改过 tests/verify/canaries.mjs 后复核 sha256；本条只警告，不失败）");
  }
}

// 金丝雀表在 tests/verify/canaries.mjs（哈希钉在 tests/self-check.json）。
// 变异目录在 _AI协作区\tmp：tests → plugin → 记忆系统 → _AI协作区
const BASE = join(PLUGIN, "..", "..", "tmp", "mut2");
const NODE = process.execPath;
// 选择性变异：--changed=lib/a.mjs,organs/b.mjs；--since=<快照目录> 给旧版本。
// 没给 --changed 就跑全量（默认）。
const changedArg = process.argv.find((arg) => arg.startsWith("--changed="));
// 全量是异常路径：原因"不可判定"那一类必须显式承认，否则退出（警告会被日志吞掉）。
const allowFullArg = process.argv.find((arg) => arg.startsWith("--allow-full="));
const sinceArg = process.argv.find((arg) => arg.startsWith("--since="));
// 全表要显式 --all：日常只经 gate（它自己决定跑哪块）；--check 只核锚点，不算跑变异。
const allFlag = process.argv.includes("--all");
if (changedArg === undefined && !allFlag && !process.argv.includes("--check")) {
  console.error("!! 不传 --changed 等于全表：日常请跑 node gate.mjs；要全表请显式 --all。");
  process.exit(2);
}
const reportArg = process.argv.find((arg) => arg.startsWith("--report="));
// 变异飞行锁（2026-12-02）：变异在跑时改源码会让这一轮作废，白等几分钟。开跑即置锁，
// 退出即清（含异常退出）；--check 只核锚点、秒级，不置锁。读端在 lib/write-guard.mjs。
if (!process.argv.includes("--check")) {
  setMutationLock(PLUGIN);
  process.on("exit", () => clearMutationLock(PLUGIN));
}
// --resume=<report>（2026-11-23）：同树、同选择集，只跑 ran!==true 的条目，并集重判。
const resumeArg = process.argv.find((arg) => arg.startsWith("--resume="));
const baselineArg = process.argv.find((arg) => arg.startsWith("--baseline="));
// 块内并行：默认 4 路。块不缩小，只是同时跑几条。
const jobsArg = process.argv.find((arg) => arg.startsWith("--jobs="));
const JOBS = Math.max(1, Number(jobsArg === undefined ? String(defaultJobs(availableParallelism())) : jobsArg.slice("--jobs=".length)) || 4);
// --fail-fast：第一条没被捕获就停（gate 用）；手工跑不带，全量跑完。
const failFast = process.argv.includes("--fail-fast");
// 默认只回显失败与汇总；--verbose 才逐条打印（318 条全绿时那一屏没人看，2026-11-22 用户提）。
const verbose = process.argv.includes("--verbose");
const CHANGED =
  changedArg === undefined
    ? null
    : changedArg
        .slice("--changed=".length)
        .split(",")
        .map((file) => file.trim())
        .filter((file) => file.length > 0);
const sinceDir = () => (sinceArg === undefined ? latestBatch(PLUGIN) : sinceArg.slice("--since=".length));


// 变异表已搬到 immunity/tables/mutations.mjs（2026-12-13 批5）：这里只留 runner/预检/表差分。

// 2026-12-13（table-parse-2）：变异表文本走 JSON.parse，坏行（如 `\``——JS 合法、JSON 非法）会被
// parseMutationTable 静默跳过，表差分随后把那条当「新增」（M863 实锤：407 个对象只解析出 406，
// 表差分每次报 2）。判据只在这一处：预检把它并入 broken，所有变异运行都会先拦；--check 复用同一结果。
function textRowsBroken() {
  const parsed = parseMutationTable(readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8"));
  const parsedNames = new Set(parsed.map((m) => m.name));
  const missing = MUTATIONS.filter((m) => !parsedNames.has(m.name));
  return {
    total: MUTATIONS.length,
    parsed: parsed.length,
    missing,
    ok: parsed.length === MUTATIONS.length && missing.length === 0,
  };
}

let bad = 0;
let missCount = 0;
const failed = [];
mkdirSync(BASE, { recursive: true });

// selftest 的输出走文件而不是管道：沙箱下 Node 的 stdio:"pipe" 可能开不出命名管道而 EPERM。
// 同时这也让"哪条断言红了"成为可核对的事实，而不是从退出码倒推。
const OUT = join(BASE, "selftest-out.txt");
const EXPECT_SUITE = new Map();
function runSelftest(dir, suite) {
  const fd = openSync(OUT, "w");
  try {
    const args = [join(dir, "tests", "selftest.mjs")];
    if (suite !== undefined) args.push(`--only=${suite}`);
    return spawnSync(NODE, args, {
      stdio: ["ignore", fd, fd],
      cwd: dir,
      env: { ...process.env, DSH_MUTATING: "1" },
      timeout: MUTATION_TIMEOUT_MS,
    });
  } finally {
    closeSync(fd);
  }
}

import { mutationSuites } from "../lib/affected.mjs";
// 变异的目标是「指定的断言红」。断言名→suite 的映射从一次全量基线输出里建
// （模板字符串拼出来的断言名也能命中）。**不再回退 covers**：实测 361 条里 73 条
// 的 expect 套件与 covers 声明不一致，回退会跑错套件、变异不红却像绿。
// 缺映射时返回 null（跑全文，慢但不错），并记下名字由调用方点名。
const UNMAPPED = [];
function suitesForMutation(m) {
  const picked = mutationSuites(m, EXPECT_SUITE);
  if (picked.reason === "mapped") return [picked.suite];
  UNMAPPED.push(`${m.name}（expect「${m.expect}」）`);
  return null;
}

// 断言名里没有 em dash（2026-11-14 核对 378 条），所以按 " — " 截掉 detail 是安全的。
function assertionNames(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+(?:FAIL|ok)\s{2,}(.+)$/.exec(line);
    if (m) names.push(m[1].split(" — ")[0].trim());
  }
  return names;
}

function failedAssertions(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+FAIL\s{2,}(.+)$/.exec(line);
    if (m) names.push(m[1].split(" — ")[0].trim());
  }
  return names;
}

// 批次里缺变异表 → 直接报错退出，不跑预检也不跑变异。
// 判定与话术在 lib/affected.mjs 的 tableCheck：测试不再自己写一套（2026-11-22 搬走）。
let oldTableText = null;
let oldTableMissing = false;
if (CHANGED !== null && CHANGED.includes("immunity/tables/mutations.mjs")) {
  const since = sinceDir();
  oldTableMissing = since !== null;
  if (since !== null) {
    let text = null;
    try {
      text = readFileSync(join(since, "immunity", "tables", "mutations.mjs"), "utf8");
    } catch {
      text = null;
    }
    const verdict = tableCheck({ changed: CHANGED, since, tableText: text });
    if (verdict.fatal !== undefined) {
      console.error(verdict.fatal);
      console.error(verdict.hint);
      process.exit(2); // 批次里缺旧表 = 判不了（待办 30），不是内容错
    }
    if (verdict.required) {
      oldTableText = verdict.tableText;
      oldTableMissing = false;
    }
  }
}

// 表差分优先用 baseline 里「上一次通过时的变异表」（2026-11-23）：快照可能是改动之后拍的，
// 那时 diff 一字不差、判成「算不出」。baseline 是 gate 成功时写的，永远早于下一次改动。
if (CHANGED !== null && CHANGED.includes("immunity/tables/mutations.mjs")) {
  const savedTable = readBaseline(join(PLUGIN, BASELINE_FILE))?.mutation?.table;
  if (typeof savedTable === "string" && savedTable.length > 0) {
    oldTableText = savedTable;
    oldTableMissing = false;
  }
}

// 基线耗时（2026-12-12，仪表）：只有自己跑的那轮能记；复用 --baseline 时保持 null。
let baselineMs = null;

// 预检（2026-11-11）：先把所有锚点在目标文件里核一遍。
// 锚点找不到＝这条变异**没在测任何东西**，而它会以「exit=1 期望红→红」的样子
// 混进正常输出——M30 就这样空转过三天。预检不过就立刻停，不跑整轮变异。
{
  const broken = [];
  for (const m of MUTATIONS) {
    const file = m.file ?? "index.js";
    let src;
    try {
      src = readFileSync(join(PLUGIN, file), "utf8");
    } catch {
      broken.push(`${m.name}：读不到 ${file}`);
      continue;
    }
    const hits = src.split(m.old).length - 1;
    if (hits !== 1) broken.push(`${m.name}：${file} 里命中 ${hits} 次（应为 1）`);
  }
  // 变异的目标必须是生产文件：tests/ 下是断言与工具。写在那里，改断言会先让锚点预检失败，
  // 而且破坏的是判决本身（评审与设计「断言与变异」）。遇到就把被测逻辑搬进 lib——M77 就是这么做的。
  for (const item of invalidMutationTargets(MUTATIONS)) broken.push(`${item}（目标必须在生产文件里）`);
  // 2026-12-13（table-parse-2）：文本坏行以前只在 --check 里拦，正常跑变异/gate 时看不见；
  // 上提到这里并入 broken——「所有变异运行先拦文本坏行」和锚点坏走同一条出口。
  const textRows = textRowsBroken();
  if (!textRows.ok) {
    broken.push(
      `文本坏行：${textRows.total} 个字面量对象，parseMutationTable 只解析出 ${textRows.parsed} 个，缺：${textRows.missing.map((m) => m.name).join("、") || "（无缺失但条数不等）"}`,
    );
  }
  // 锚点坏了就别再花一轮基线 selftest：到这里已经知道答案（2026-11-20）。
  if (broken.length > 0 && !process.argv.includes("--check")) {
    console.log(`\n!! 预检失败：${broken.length} 条（锚点坏了或表文本有坏行）\n- ${broken.join("\n- ")}\n`);
    console.log("锚点被搬走、原文改了，或表文本有 JSON 坏行。修好再跑——不修的话它们会一路「通过」。\n");
    process.exit(1);
  }
  // --check：只核锚点 + 判定器活性 + 编号唯一，不跑基线/变异（给底座用）。
  // 锚点腐坏之外，另两类"默认链路看不见"的病：判定器恒真/恒假、两条变异共用同一个编号。
  if (process.argv.includes("--check")) {
    const judgeOk = judgeAlive();
    const duplicates = duplicateMutationIds(MUTATIONS);
    const literalNames = literalCheckNames(PLUGIN);
    const badExpect = expectProblems({ mutations: MUTATIONS, assertions: literalNames });
    const savedTable = readBaseline(join(PLUGIN, BASELINE_FILE))?.mutation?.table;
    const removed = typeof savedTable === "string" ? tableRemovals(MUTATIONS, savedTable, parseMutationTable) : null;
    // 文本坏行已在预检并入 broken（判据只有 textRowsBroken 一处），这里只复用计数。
    const badCount = broken.length + duplicates.length + (judgeOk ? 0 : 1) + badExpect.length + (removed?.length ?? 0);
    console.log(
      `mutate-check --check：${textRows.total} 个对象，解析 ${textRows.parsed}；${MUTATIONS.length} 条锚点，坏 ${broken.length}；判定器${judgeOk ? "活" : "坏"}；编号重复 ${duplicates.length}`,
    );
    if (!judgeOk) console.log("!! 判定器活性检查失败：judgeCapture/judgeCanary 已不能分辨真/假");
    for (const item of broken) console.log(`  ${item}`);
    for (const item of duplicates) console.log(`  编号/名字重复：${item.first} ↔ ${item.name}`);
    for (const item of badExpect) console.log(`  expect 名不存在：${item.name} → 「${item.expect}」`);
    for (const item of removed ?? []) console.log(`  表里删除了条目（覆盖损失）：${item.name}`);
    process.exitCode = badCount === 0 ? 0 : 1;
    process.exit();
  }

  // 期望名必须是真实断言名：M5 的 expect 曾写作「schema 断言（工具参数）」，378 条断言里没有它。
  // 旧检查只看退出码，所以这条"永远命中不了"也不会被发现。
  // 基线的来路（2026-11-22 用户定：缺 --baseline 时自己跑一轮，不再靠人记得先跑 gate）。
  // 判定在 lib/verify/baseline.mjs（可被变异钉住）；这里只注入真实的读与跑。
  const picked = chooseBaseline({
    arg: baselineArg === undefined ? undefined : baselineArg.slice("--baseline=".length),
    busy: process.env.DSH_INSIDE_SELFTEST === "1",
    readBaseline: (path) => {
      try {
        return readText(path); // UTF-16 由 text-io 点名，不再冒充「名字对不上」
      } catch {
        return null;
      }
    },
    runSelftest: () => {
      const startedAt = Date.now();
      const out = spawnSync(process.execPath, [join(PLUGIN, "tests", "verify.mjs"), "--verbose", "--parallel"], {
        cwd: PLUGIN,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        timeout: VERIFY_TIMEOUT_MS,
      });
      baselineMs = Date.now() - startedAt;
      if (timedOut(out)) {
        console.error(`!! 基线 selftest 超时（> ${VERIFY_TIMEOUT_MS} ms），按没有基线处理`);
        return null;
      }
      return out.status === 0 ? out.stdout : null;
    },
  });
  if (picked.error !== undefined) {
    console.log(`\n!! ${picked.error}\n`);
    process.exit(2);
  }
  const baselineText = picked.text;
  // 2026-12-13：删掉「约 7 s」那句——它是写死的估算，且下面有真实计时；
  // 没传 --baseline 时不再打印，基线耗时看计时段。
  if (picked.source === "参数") {
    console.log("基线复用：gate 的输出（跳过第二轮 selftest）");
  }
  const baselineNames = new Set(assertionNames(baselineText));
  // 期望名 → suite 的解析只有一处出处：lib/verify/catalog（2026-11-22 批 2）。
  const view = catalog({ selftestText: baselineText });
  for (const [name, suite] of view.expectToSuite) EXPECT_SUITE.set(name, suite);
  // 2026-12-05（S-0③）：同名断言不再后写覆盖；有重名就判不了「该跑哪个套件」，停在预检。
  for (const name of view.duplicates) {
    broken.push(`断言重名：${name}（基线输出里有同名断言，expect→套件映射不可信）`);
  }
  for (const m of MUTATIONS) {
    if (!baselineNames.has(m.expect)) broken.push(`${m.name}：期望「${m.expect}」不是任何断言名`);
    if (!EXPECT_SUITE.has(m.expect)) broken.push(`${m.name}：基线输出里找不到期望「${m.expect}」所在 suite`);
  }
  if (broken.length > 0) {
    console.log(`\n!! 预检失败：${broken.length} 个变异没在测任何东西\n- ${broken.join("\n- ")}\n`);
    console.log("锚点被搬走、原文改了，或期望名写错了。修好再跑——不修的话它们会一路「通过」。\n");
    process.exit(2);
  }
  console.log(`预检通过：${MUTATIONS.length} 个变异各命中锚点一次，期望名都在 ${baselineNames.size} 条断言里。\n`);


}


let selected = MUTATIONS;
let selectionFull = CHANGED === null;
if (CHANGED !== null) {
  const changed = CHANGED;
  const since = sinceDir();

  const graph = buildGraph(PLUGIN);
  // 代码图不含 tests/：把测试文件混进来会让 computeAffected 因「图里没有」直接判全量，
  // 套件映射就永远轮不到。测试文件走下面的测试图，代码文件走代码图。
  const codeChanged = changed.filter((file) => !file.startsWith("tests/") && file !== "package.json");
  const oldSources = {};
  const newSources = {};
  for (const file of codeChanged) {
    // 改名/迁移会留下"已删除"的 changed 项：读不到就当它被移除，不在这里崩。
    // computeAffected 对"图里没有/新文件"按全量处理，安全性不丢。
    let text;
    try {
      text = readFileSync(join(PLUGIN, file), "utf8");
    } catch {
      continue;
    }
    newSources[file] = text;
    if (since !== null) {
      try {
        oldSources[file] = readFileSync(join(since, file), "utf8");
      } catch {
        // 旧版本不在批次里：computeAffected 会按全量处理。
      }
    }
  }
  let entrySurfaceChanged = true;
  if (changed.some((file) => file === "index.js" || file === "client.js")) {
    try {
      const baseline = readBaseline(join(PLUGIN, BASELINE_FILE));
      if (typeof baseline.entrySurface === "string") {
        const dir = mkdtempSync(join(tmpdir(), "memory-entry-"));
        try {
          const { apply } = await import(pathToFileURL(join(PLUGIN, "index.js")).href);
          const surface = captureEntrySurface(apply, dir);
          entrySurfaceChanged = hashSurface(surface) !== baseline.entrySurface;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } catch {
      entrySurfaceChanged = true;
    }
  }
  const result = computeAffected({
    changed: codeChanged,
    graph,
    oldSources,
    newSources,
    entrySurfaceChanged,
    // 没有快照时所有文件都像"新增"：不做差分判断（computeAffected 内部按全量）。
    oldSourcesKnown: since !== null,
  });
  // 新增/删除文件（2026-12-02）：零选中时由 plan 点名承认，不再拉全表。
  // 没有快照时不算「新增」——那只是取不到旧版本，不是文件新。
  const newFiles =
    since === null
      ? []
      : codeChanged.filter(
          (file) => graph.has(file) && newSources[file] !== undefined && oldSources[file] === undefined,
        );
  const removedFiles = codeChanged.filter((file) => !graph.has(file));
  const fileSelected = affectedMutations(MUTATIONS, result.files);
  // 变异表自己不算“测试脚本”：它由下面的表差分处理。混进测试图会因为不可达回落到全量。
  const changedTests = changed.filter(
    (file) => file.startsWith("tests/") && file !== "tests/mutate-check.mjs",
  );
  let suiteSelected = [];
  let tableSelected = [];
  let full = result.full;
  const fullReasons = [];
  if (result.full) {
    // 无快照时每个改动文件都判「旧源缺失」——理由要能点名，别让「代码闭包」当口袋（2026-11-23）。
    fullReasons.push(since === null && codeChanged.length > 0 ? FULL.snapshotRows.text : FULL.codeClosure.text);
  }
  if (changedTests.length > 0) {
    const testGraph = buildTestGraph(PLUGIN);
    const suites = affectedSuites({ changedTests, testGraph, suiteNames: SUITES.map((suite) => suite.name) });
    if (suites.full) {
      full = true;
      fullReasons.push(suites.reason === "harness" ? FULL.harnessChanged.text : FULL.testsUnmapped.text);
    } else {
      const suiteSet = new Set(suites.suites);
      suiteSelected = MUTATIONS.filter((m) => suiteSet.has(EXPECT_SUITE.get(m.expect)));
    }
  }
  // 变异表是数据：只跑「新增或改过」的条目，改表不再触发全量。
  // 旧表必须从批次里读——oldSources 只装代码文件（tests/ 被排除），拿它当来源会永远拿不到。
  if (changed.includes("immunity/tables/mutations.mjs")) {
    // 旧表在预检之前已经读过：缺批次文件时那条路径直接 exit 1，不会走到这里。
    const removals = tableRemovals(MUTATIONS, oldTableText, parseMutationTable);
    if (removals !== null && removals.length > 0) {
      console.log(`\n!! 变异表删除了条目（覆盖损失）：${removals.map((mutation) => mutation.name).join("、")}\n删变异可以，但会让对应规则失去保护；要删就说明理由并同步覆盖，否则恢复条目。\n`);
      process.exit(1);
    }
    const diff = tableDiff(MUTATIONS, oldTableText, parseMutationTable);
    if (diff === null) {
      full = true;
      fullReasons.push(FULL.snapshotTable.text);
    } else {
      tableSelected = diff;
    }
  }
  selected = selectMutations({
    mutations: MUTATIONS,
    full,
    groups: [fileSelected, suiteSelected, tableSelected],
  });
  selectionFull = full;
  if (UNMAPPED.length > 0) {
    // 缺映射不是"换个套件试试"，而是"不知道跑哪个"：点名、跑全文，别静默猜。
    const unique = [...new Set(UNMAPPED)].slice(0, 10);
    console.log(
      `⚠ ${new Set(UNMAPPED).size} 条变异缺 expect→套件 映射，将跑全文（慢但不错）：\n- ${unique.join("\n- ")}` +
        (new Set(UNMAPPED).size > unique.length ? "\n- …" : ""),
    );
  }
  // 早失败一次：把与改动直接相关的变异排前面，其余排后面（--fail-fast 才有意义）。
  if (failFast) {
    const priority = new Set([...fileSelected, ...suiteSelected, ...tableSelected].map((m) => m.name));
    selected = [...selected.filter((m) => priority.has(m.name)), ...selected.filter((m) => !priority.has(m.name))];
  }
  if (full) {
    // 全量不是正常状态：写成警告，别让它读起来像一条合理的解释（2026-11-22：一句"合理原因"让我连续几轮忽略全表）。
    console.log(
      `⚠ 全量选择：${[...new Set(fullReasons)].join("；")}` +
        "——改动本该只影响一部分变异；先确认这条原因属实，再继续。\n",
    );
  }
  // 停不停、说什么由 lib/verify/plan 判（2026-11-22 从 CLI 搬走）：那里的判定能被变异覆盖。
  const decision = decide({
    changed,
    full,
    fullReasons,
    selectedCount: selected.length,
    newFiles,
    removedFiles,
    allowFull: allowFullArg === undefined ? null : allowFullArg.slice("--allow-full=".length),
    // 「表差分为 0」要分成两种（2026-11-22）：表真的没变，或快照太新看不见条目。
    // 判据：改了表却和快照一字不差 → 快照在改动之后拍的 → 算不出。
    table: changed.includes("immunity/tables/mutations.mjs")
      ? {
          touched: true,
          sameAsSnapshot:
            oldTableText !== null && oldTableText === readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8"),
          diffCount: tableSelected.length,
        }
      : null,
  });
  if (decision.message !== "") console.log(decision.message);
  if (decision.acknowledged !== "") console.log(`${decision.acknowledged}\n`);
  if (decision.stop) process.exit(decision.code);
  console.log(
    `选择性变异：改动 ${changed.length} 个文件 → 受影响 ${selected.length}/${MUTATIONS.length} 条（表差分=${
      tableSelected.length
    }，since=${since === null ? "无快照" : since.split(/[\\/]/).pop()}）\n`,
  );
}

// 续跑（2026-11-23）：只跑上次没跑的。两样身份必须一致——树（输入）、选择集（名字与顺序）。
// 不一致就 exit 2：把两棵树的结果并进一份报表，比不续跑更坏。
let PRIOR = null;
let PRIOR_BY_NAME = null;
const resumedNames = new Set();
if (resumeArg !== undefined) {
  const path = resumeArg.slice("--resume=".length);
  let prior;
  try {
    prior = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.log(`\n!! 续跑的报表读不了（${path}）：${String(error?.message ?? error)}\n`);
    process.exit(2);
  }
  const currentTree = stableTreeHash(PLUGIN);
  if (prior.treeHash !== currentTree) {
    console.log(
      `\n!! 树变了（报表 ${String(prior.treeHash).slice(0, 12)}…，当前 ${currentTree.slice(0, 12)}…）：续跑会把两棵树的结果混进一份报表。\n`,
    );
    process.exit(2);
  }
  const names = selected.map((m) => m.name).join("\u0000");
  const priorNames = Array.isArray(prior.results) ? prior.results.map((result) => String(result?.name)).join("\u0000") : "";
  if (names !== priorNames) {
    console.log("\n!! 选择集变了（与报表里的变异列表不是同一批）：续跑只认同一次选择。\n");
    process.exit(2);
  }
  PRIOR = prior;
  PRIOR_BY_NAME = new Map(prior.results.map((result) => [String(result?.name), result]));
  for (const result of prior.results) {
    if (result?.ran === true && result?.crashed !== true) resumedNames.add(String(result.name));
  }
  console.log(`续跑：沿用 ${resumedNames.size} 条已跑结果，补跑 ${selected.length - resumedNames.size} 条\n`);
}

// 续跑时不写这份「只报选择集」的半截报表：它会在最后写完整报表之前，把要续跑的那份盖掉。
if (reportArg !== undefined && resumeArg === undefined) {
  writeFileSync(
    reportArg.slice("--report=".length),
    `${JSON.stringify({ selected: selected.length, total: MUTATIONS.length, full: selectionFull })}\n`,
    "utf8",
  );
}

if (process.argv.includes("--plan")) {
  console.log(`--plan：选中 ${selected.length}/${MUTATIONS.length} 条`);
  for (const m of selected) {
    const mode = suitesForMutation(m);
    console.log(`- ${m.name}（${m.file ?? "index.js"}） mode=${mode === null ? "全文" : mode.join(",")}`);
  }
  process.exit(0);
}

function runSelftestAsync(dir, suite, outPath, block) {
  return new Promise((resolve) => {
    const out = openSync(outPath, "w");
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      try {
        closeSync(out);
      } catch {
        // 已关
      }
      resolve(status);
    };
    const args = [join(dir, "tests", "selftest.mjs")];
    if (suite !== undefined) args.push(`--only=${suite}`);
    if (block !== undefined) args.push(`--block=${block}`);
    const child = spawn(NODE, args, { cwd: dir, stdio: ["ignore", out, out], env: { ...process.env, DSH_MUTATING: "1" } });
    // 2026-12-05（S-0①）：挂死的 selftest 不能把整轮变异永久卡住。超时按 verify 工具坏（2），
    // 不是断言红（1）——「工具坏了」与「断言没红」是两种结论。
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 已经退出：close 会走正常路径。
      }
      finish(2);
    }, VERIFY_TIMEOUT_MS);
    child.on("error", () => {
      clearTimeout(timer);
      // 2026-12-08（A7）：spawn 失败是「工具坏」（2），不是「红但没命中」（-1）。
      // 原先 -1 被归成后者，等于把「变异跑都没跑起来」说成「断言没红」。
      finish(2);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code ?? 1);
    });
  });
}

// 副本池（2026-11-23）：每条变异新建一棵树，实测 2.03 秒/条，其中复制 140ms、副本里冷读约 800ms，
// 都和判定无关。改成「建 JOBS 棵树一次，之后每条只写入被改的那个文件 → 跑 → 恢复」，
// 实测 1.27 秒/条。语义不变：每条仍然从一个与插件树一致的起点开始。
const TREES = [];
const freeTrees = [];
const treeWaiters = [];
let poolMs = 0;

function prepareTrees() {
  const startedAt = Date.now();
  for (let i = 0; i < JOBS; i += 1) {
    const dir = join(BASE, `tree-${i + 1}`);
    rmSync(dir, { recursive: true, force: true });
    // 整棵插件目录照搬（跳过 backups）：selftest 还要 spawn diary.mjs、读源码，
    // 少拷一个文件就会让“结构断言”假红——那是假阳性，比漏测还坏。
    cpSync(PLUGIN, dir, { recursive: true, filter: (src) => !src.includes("backups") });
    const tree = { dir, out: join(BASE, `out-tree-${i + 1}.txt`) };
    TREES.push(tree);
    freeTrees.push(tree);
  }
  poolMs = Date.now() - startedAt;
}

function takeTree() {
  if (freeTrees.length > 0) return Promise.resolve(freeTrees.pop());
  return new Promise((resolve) => treeWaiters.push(resolve));
}

function releaseTree(tree) {
  const waiter = treeWaiters.shift();
  if (waiter === undefined) freeTrees.push(tree);
  else waiter(tree);
}

/** 把树恢复成「与插件树一致」：被改的文件逐字节写回，状态文件按 STATE_FILES 重放。 */
function resetTree(tree, rel, original) {
  writeFileSync(join(tree.dir, rel), original, "utf8");
  for (const name of STATE_FILES) {
    const from = join(PLUGIN, name);
    const to = join(tree.dir, name);
    if (existsSync(from)) cpSync(from, to);
    else rmSync(to, { force: true });
  }
}

// 一条变异：取一棵树 → 改一处 → 跑它指定的套件 → 看指定断言红没红 → 恢复那棵树。
// 四段耗时（2026-12-12，P0 仪表）：queue=等树、prepare=读源+写变异、run=套件子进程、restore=回写树。
async function runOne(index, m) {
  const startedAt = new Date().toISOString();
  const queueStartedAt = Date.now();
  const tree = await takeTree();
  const queueMs = Date.now() - queueStartedAt;
  const file = m.file ?? "index.js";
  const prepareStartedAt = Date.now();
  const source = readFileSync(join(PLUGIN, file), "utf8");
  const hits = source.split(m.old).length - 1;
  const suiteMs = [];
  let result = null;
  try {
    if (hits !== 1) {
      result = {
        name: m.name,
        file,
        hit: false,
        statuses: [],
        failures: [],
        note: `原文命中 ${hits} 次（应为 1），变异无效`,
        block: null,
        fallback: false,
        queueMs,
        prepareMs: Date.now() - prepareStartedAt,
        runMs: 0,
        restoreMs: 0,
        suiteMs,
        startedAt,
        endedAt: "",
      };
      return result;
    }
    writeFileSync(join(tree.dir, file), source.replace(m.old, m.neu), "utf8");
    const prepareMs = Date.now() - prepareStartedAt;
    const suiteNames = suitesForMutation(m);
    const runs = suiteNames === null ? [null] : suiteNames;
    const mappedSuite = suiteNames !== null && suiteNames.length === 1 ? suiteNames[0] : null;
    const suiteModule = mappedSuite === null ? null : SUITES.find((suite) => suite.name === mappedSuite)?.module ?? null;
    const blocks = suiteModule !== null && Array.isArray(suiteModule.blocks) ? suiteModule.blocks : null;
    const block = blocks === null ? null : blockFor({ blocks, expect: m.expect });
    if (blocks !== null && block === null) {
      result = {
        name: m.name,
        file,
        hit: false,
        statuses: [],
        failures: [],
        crashed: true,
        note: `块定位失败（fail-closed）：expect「${m.expect}」不在 ${mappedSuite} 的任何 blocks 里`,
        block: null,
        fallback: false,
        queueMs,
        prepareMs,
        runMs: 0,
        restoreMs: 0,
        suiteMs,
        startedAt,
        endedAt: "",
      };
      return result;
    }
    const failures = [];
    const statuses = [];
    let hit = false;
    let runMs = 0;
    for (const suite of runs) {
      const suiteStartedAt = Date.now();
      const status = await runSelftestAsync(tree.dir, suite ?? undefined, tree.out, suite === mappedSuite && block !== null ? block : undefined);
      const elapsed = Date.now() - suiteStartedAt;
      runMs += elapsed;
      suiteMs.push({ suite: suite ?? "全文", ms: elapsed });
      statuses.push(status);
      // 2026-12-05（S-0①）：verify 自己坏了（含超时）不是「断言没红」——抛出去让池记 crashed，
      // 汇总按工具坏报（exit 2），不能混进「没命中指定断言」的清单。
      if (status === 2) throw new Error(`verify 工具坏（exit 2）：${suite ?? "全文"}`);
      const current = failedAssertions(readFileSync(tree.out, "utf8"));
      failures.push(...current);
      // 判定只认 lib/verify/judge（可被变异钉住）：命中与「其它红」都从这里出。
      if (judgeCapture({ failures: current, expect: m.expect }).hit) hit = true;
      if (hit) break;
    }
    let fallback = false;
    if (!hit && block !== null) {
      const fallbackStartedAt = Date.now();
      const status = await runSelftestAsync(tree.dir, mappedSuite, tree.out);
      const elapsed = Date.now() - fallbackStartedAt;
      runMs += elapsed;
      suiteMs.push({ suite: `${mappedSuite}（整套件回退）`, ms: elapsed });
      statuses.push(status);
      if (status === 2) throw new Error(`verify 工具坏（exit 2）：${mappedSuite}（整套件回退）`);
      const current = failedAssertions(readFileSync(tree.out, "utf8"));
      failures.push(...current);
      if (judgeCapture({ failures: current, expect: m.expect }).hit) {
        hit = true;
        fallback = true;
      }
    }
    result = {
      name: m.name,
      file,
      hit,
      statuses,
      failures: [...new Set(failures)],
      block,
      fallback,
      note: fallback ? "块 miss 回退整套件" : undefined,
      queueMs,
      prepareMs,
      runMs,
      restoreMs: 0,
      suiteMs,
      startedAt,
      endedAt: "",
    };
    return result;
  } finally {
    const restoreStartedAt = Date.now();
    resetTree(tree, file, source);
    const restoreMs = Date.now() - restoreStartedAt;
    releaseTree(tree);
    if (result !== null) {
      result.restoreMs = restoreMs;
      result.endedAt = new Date().toISOString();
    }
  }
}

/** 毫秒 → 秒文本（仪表用）。 */
function msText(ms) {
  return `${((ms ?? 0) / 1000).toFixed(1)}s`;
}

/** 升序数组的分位数（最近秩）。 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

// 耗时仪表（2026-12-12，P0）：只打印，不改判定/退出码/crashed 语义。
function timingSummary() {
  const measured = results.filter((result) => result !== undefined && typeof result.runMs === "number");
  if (measured.length === 0) return;
  const totalOf = (result) => (result.queueMs ?? 0) + (result.prepareMs ?? 0) + (result.runMs ?? 0) + (result.restoreMs ?? 0);
  console.log(`\n== 耗时仪表（不影响判定）`);
  console.log(
    `总墙钟：${msText(process.uptime() * 1000)}；基线：${baselineMs === null ? "未知（复用 gate 输出）" : msText(baselineMs)}；副本池创建：${msText(poolMs)}`,
  );
  const suiteTotals = new Map();
  const suiteDurations = [];
  for (const result of measured) {
    for (const item of result.suiteMs ?? []) {
      suiteTotals.set(item.suite, (suiteTotals.get(item.suite) ?? 0) + item.ms);
      suiteDurations.push(item.ms);
    }
  }
  console.log(`各套件累计工作量：`);
  for (const [suite, total] of [...suiteTotals].sort((left, right) => right[1] - left[1])) {
    console.log(`  ${suite}：${msText(total)}`);
  }
  const sortedSuite = [...suiteDurations].sort((left, right) => left - right);
  console.log(`套件单次耗时：P50=${msText(percentile(sortedSuite, 50))}  P95=${msText(percentile(sortedSuite, 95))}`);
  const slowest = [...measured].sort((left, right) => totalOf(right) - totalOf(left)).slice(0, 20);
  console.log(`最慢 20 条：`);
  for (const result of slowest) {
    console.log(
      `  ${result.name}：${msText(totalOf(result))}（run ${msText(result.runMs)} / prepare ${msText(result.prepareMs)} / queue ${msText(result.queueMs)} / restore ${msText(result.restoreMs)}）`,
    );
  }
  const totals = measured.map(totalOf).sort((left, right) => right - left);
  const tailCount = Math.max(1, Math.ceil(totals.length * 0.1));
  const tailMs = totals.slice(0, tailCount).reduce((sum, value) => sum + value, 0);
  const allMs = totals.reduce((sum, value) => sum + value, 0);
  const share = allMs === 0 ? "0" : ((tailMs / allMs) * 100).toFixed(1);
  console.log(`尾部 10%（最慢 ${tailCount} 条）合计 ${msText(tailMs)}，占 ${share}%`);
}

// 块内并行与停止接线在 lib/verify/pool（可被变异钉住），这里只调用。

const expectedBy = new Set(MUTATIONS.map((m) => m.expect));
// --fail-fast 的第二个停止条件（2026-11-22）：判定在 lib/verify/judge 的 shouldStop（可被变异钉住），
// 这里只做接线——命中之外还带未归因跨变异冲突时，和「没命中」一样停派发。
function stopOn(result) {
  return shouldStop({ result });
}

// 金丝雀（2026-11-22）：先验验证器自己，再跑主表。判定器恒真/恒假时主表会全假绿。
// canariesRan 记的是**实际执行数**（不是表长）：循环被删时它会是 0，gate 据此告警。
let canariesRan = 0;
prepareTrees();
for (const [i, canary] of CANARIES.entries()) {
  const result = await runOne(9000 + i, canary);
  canariesRan += 1;
  // 2026-12-02（T-2）：锚失配时 runOne 返回 hit:false 且带 note——must-survive 的金丝雀于是照过，
  // 整条金丝雀在空转。锚没打上不叫「存活」，直接判失败。
  if (typeof result.note === "string" && result.note.includes("变异无效")) {
    console.log(`\n!! 金丝雀空转（${canary.name}）：${result.note}`);
    process.exit(2);
  }
  const verdict = judgeCanary({ expected: canary.expected, hit: result.hit === true });
  if (!verdict.ok) {
    console.log(`\n!! 金丝雀失败（${canary.name}）：期望 ${canary.expected}，实际 hit=${result.hit}`);
    process.exit(2);
  }
}
console.log(`金丝雀通过：${CANARIES.length} 条（must-kill / must-survive）\n`);

const results = await runPool(
  selected.map((m, i) => () => {
    // 续跑：已跑过的条目不再花一次变异——沿用上次的判定，形状与 runOne 的返回对齐。
    if (resumedNames.has(m.name)) {
      const prior = PRIOR_BY_NAME.get(m.name) ?? {};
      return Promise.resolve({
        name: m.name,
        file: m.file ?? "index.js",
        hit: prior.hit === true,
        statuses: [prior.hit === true ? 1 : 0],
        failures: [],
        others: Array.isArray(prior.others) ? [...prior.others] : [],
        resumed: true,
      });
    }
    return runOne(i, m);
  }),
  JOBS,
  failFast ? stopOn : undefined,
);

let ranCount = 0;
for (const [i, m] of selected.entries()) {
  const result = results[i];
  if (result === undefined) continue; // fail-fast 后未派发
  ranCount += 1;
  const suiteNames = suitesForMutation(m);
  const mode = suiteNames === null ? "full" : suiteNames.join(",");
  // 续跑沿用的条目没有本轮的 exit/failures，别让它读起来像「这次跑绿了」。
  const verdict =
    result.resumed === true
      ? result.hit
        ? "红（命中指定断言，续跑沿用上次判定）"
        : "没命中指定断言（续跑沿用上次判定）"
      : result.hit
        ? "红（命中指定断言）"
        : result.statuses.some((status) => status !== 0)
          ? "红，但没命中指定断言"
          : "仍绿（断言无效！）";
  if (!result.hit || verbose) {
    console.log(
      `\n== ${m.name}（${m.file ?? "index.js"}）\n   mode=${mode}  exit=${result.resumed === true ? "续跑" : result.statuses.join("/")}  期望红：${m.expect}  → ${verdict}`,
    );
    if (result.note !== undefined) console.log(`   ${result.note}`);
  }
  if (!result.hit) {
    bad += 1;
    missCount += 1;
    failed.push(
      `${m.name}（期望「${m.expect}」未红${
        result.resumed === true
          ? "：续跑沿用上次判定，本轮没重跑"
          : result.failures.length === 0
            ? "：没有任何断言失败"
            : `；实际红：${result.failures.join("；")}`
      }）`,
    );
  }
}

// 同族一起红：命中 expect 之后还红了的断言。
// 2026-11-23 用户判定：跨变异冲突是坏机制——只记录、不进判定（归因白名单已随免疫系统删除）。
const extras = [];
// 续跑沿用的条目拿不到本轮的 failures，它们上次的 extras 原样带过来（否则并集后的报表会少冲突）。
if (PRIOR !== null && Array.isArray(PRIOR.extras)) {
  const priorExtras = new Map(PRIOR.extras.map((item) => [String(item?.name), item]));
  for (const name of resumedNames) {
    const item = priorExtras.get(name);
    if (item !== undefined) extras.push(item);
  }
}
for (const [i, m] of selected.entries()) {
  const result = results[i];
  if (result === undefined || !result.hit) continue;
  if (result.resumed === true) continue; // 上一行的 extras 已经补过
  const others = judgeCapture({ failures: result.failures, expect: m.expect }).others;
  if (others.length > 0) extras.push({ name: m.name, expect: m.expect, others });
}
let extraReport = extras;
// 2026-11-23 用户判定：跨变异冲突是坏机制，降为提示。
// 理由：它是全表范围的不变量（"任何变异不能打红别的变异的 expect"），把每一对变异都耦合起来；
// 一条断言改动会牵连几十条，而唯一修法是改断言、写白名单、或显式承认全表——全都不碰你正在修的 bug。
// 但断言本来就会连着红：只该看「指定的那条红没红」，那正是 hit。extras 只打印，不进判定。
if (extras.length > 0) {
  console.log(`\n同族一起红（只记录，不影响判定）：${extras.length} 条${verbose ? "" : "（--verbose 看明细）"}`);
  if (verbose) for (const item of extras) console.log(`  - ${item.name}：${item.others.join("；")}`);
}

timingSummary();

if (reportArg !== undefined) {
  // 逐变异结果（待办 13）：audit/prune 靠它判「expect 有没有红」「哪些断言没复现」。
  // 2026-11-23：每条自报 ran/crashed。没有 ran 的结果与「跑了但没命中」同形，
  // --fail-fast 截断的报表就能骗过前置——现在两者的区别写在报表里。
  const reportResults = selected.map((m, i) => {
    const result = results[i];
    const judged = result === undefined ? null : judgeCapture({ failures: result.failures, expect: m.expect });
    return {
      name: m.name,
      expect: m.expect,
      ran: result !== undefined,
      crashed: result?.crashed === true,
      hit: result?.hit === true,
      others: result?.others ?? (judged === null ? [] : [...judged.others]),
      block: result?.block ?? null,
      fallback: result?.fallback === true,
      note: result?.note ?? null,
      queueMs: result?.queueMs ?? null,
      prepareMs: result?.prepareMs ?? null,
      runMs: result?.runMs ?? null,
      restoreMs: result?.restoreMs ?? null,
      startedAt: result?.startedAt ?? null,
      endedAt: result?.endedAt ?? null,
    };
  });
  // 原子写（待办 13）：截断的报表会让 prune 按不完整失败集删条目。
  writeTextAtomic(
    reportArg.slice("--report=".length),
    `${JSON.stringify({
      selected: selected.length,
      total: MUTATIONS.length,
      full: selectionFull,
      // via：只有 gate 的子进程会带 DSH_GATE=1。手跑的报表 trees/选择集可能不是判定当时那份，
      // tables.mjs 只认 gate 产的（reportProblem 里挡）。
      via: process.env.DSH_GATE === "1" ? "gate" : "hand",
      ranCount,
      failFast,
      treeHash: stableTreeHash(PLUGIN),
      results: reportResults,
      extras: extraReport,
      canaries: canariesRan,
    })}\n`,
  );
}

if (failFast && ranCount < selected.length) {
  console.log(`\n!! --fail-fast：有失败，停止派发；已跑 ${ranCount}/${selected.length} 条。`);
}

// 工具坏 ≠ 断言红（2026-11-22）：任务崩了必须单独报，否则会被读成「没有任何断言失败」。
const crashedResults = results.filter((result) => result?.crashed === true);
if (crashedResults.length > 0) {
  console.log(
    `\n!! ${crashedResults.length} 条变异任务崩了（工具坏，不是断言红；先修工具再读判定）：\n- ${crashedResults
      .map((result) => result.note)
      .join("\n- ")}`,
  );
}

console.log(
  bad === 0
    ? `\n${mutationSummary(selected.length)}`
    : `\n有 ${bad} 个变异失败（没命中指定断言）：\n- ${failed.join("\n- ")}`,
);
process.exitCode = mutationExitCode({ misses: missCount, crashed: crashedResults.length });
