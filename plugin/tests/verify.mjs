// verify：验证组合根（2026-11-22 批 4）。gate 只调它；selftest 是它的子进程。
//
// 退出码：0 绿；1 断言红；2 工具坏（selftest 跑不起来 / JSON 缺失或坏 / 退出码与 JSON 对不上）。
// 文本输出原样转发：gate 捕获它，再交给 mutate-check 当 --baseline。
//
// 2026-12-13：加 --parallel[=N]（全量或多套件时每套件一个子进程；--changed/单套件仍串行）。
// 聚合是纯函数 lib/verify/parallel.mjs——顺序按 suite-list，崩溃只影响本套件，工具坏才 exit 2。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { classifyOutcome, verdictLine } from "../lib/verify/refuse.mjs";
import { aggregateParallel } from "../lib/verify/parallel.mjs";
import { SELFTEST_TIMEOUT_MS } from "../lib/verify/timeouts.mjs";
import { SUITE_NAMES } from "./suite-names.mjs";
import { stableTreeHash } from "../lib/change-set.mjs";
import { runSelftest } from "./verify/execute.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = dirname(HERE);
const args = process.argv.slice(2);
const forward = args.filter((arg) => arg.startsWith("--only=") || arg.startsWith("--changed="));
// 逐条通过项默认不打印（2026-12-02）：基线要的「全部断言名」只有机器读，
// 手动跑一次不该喷 1000 行被宿主截成 4KB 尾巴。需要名字的调用方（gate / mutate-check 兜底）显式传 --verbose。
const verbose = args.includes("--verbose");
const parallelArg = args.find((arg) => arg === "--parallel" || arg.startsWith("--parallel="));
const changedArg = args.find((arg) => arg.startsWith("--changed="));
const onlyArg = args.find((arg) => arg.startsWith("--only="));
const onlyNames =
  onlyArg === undefined
    ? null
    : [...new Set(onlyArg.slice("--only=".length).split(",").map((name) => name.trim()).filter(Boolean))];

function jobsOf(arg) {
  if (arg !== undefined && arg.startsWith("--parallel=")) {
    const value = Number.parseInt(arg.slice("--parallel=".length), 10);
    if (Number.isInteger(value) && value > 0) return value;
  }
  const env = Number.parseInt(String(process.env.DSH_VERIFY_JOBS ?? ""), 10);
  if (Number.isInteger(env) && env > 0) return env;
  return Math.min(10, Math.max(1, cpus().length - 2));
}

function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "拿不到 pid：可能有孤儿继续跑";
  const kill = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 });
  return kill.status === 0 ? "已按进程树杀掉" : `按进程树杀失败（taskkill exit ${String(kill.status)}）`;
}

function runWorker(name, index, dir) {
  const jsonPath = join(dir, `${index}.json`);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HERE, "selftest.mjs"), `--only=${name}`, "--verbose", `--json=${jsonPath}`], {
      cwd: PLUGIN,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, SELFTEST_TIMEOUT_MS);
    const finish = (status, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let json = null;
      let jsonError = null;
      try {
        json = JSON.parse(readFileSync(jsonPath, "utf8"));
      } catch (readError) {
        jsonError = `读不到 selftest 的 JSON（${jsonPath}）：${String(readError?.message ?? readError)}`;
      }
      if (timedOut) {
        json = null;
        jsonError = `selftest 超时（> ${SELFTEST_TIMEOUT_MS} ms）：${killTree(child.pid)}`;
      }
      const text = `${stdout}${stderr === "" ? "" : `${stdout.endsWith("\n") || stdout === "" ? "" : "\n"}${stderr}`}`;
      resolve({ name, text, json, status: timeoutStatus(timedOut, status, error), ms: Date.now() - startedAt, jsonError });
    };
    child.on("error", (error) => {
      finish(null, error);
    });
    child.on("close", (status) => {
      finish(status, undefined);
    });
  });
}

function timeoutStatus(timedOut, status, error) {
  if (timedOut) return null;
  if (error !== undefined) return null;
  return status;
}

const dir = mkdtempSync(join(tmpdir(), "verify-"));
try {
  const useParallel =
    parallelArg !== undefined &&
    changedArg === undefined &&
    (onlyNames === null || onlyNames.length > 1);
  if (!useParallel) {
    const outcome = runSelftest({
      selftestPath: join(HERE, "selftest.mjs"),
      cwd: PLUGIN,
      jsonPath: join(dir, "runs.json"),
      extraArgs: [...forward, ...(verbose ? ["--verbose"] : [])],
    });
    const verdict = classifyOutcome(outcome);
    const suites = Array.isArray(outcome?.json?.suites) ? outcome.json.suites : [];
    const failed = suites.reduce((sum, suite) => sum + (Array.isArray(suite?.failures) ? suite.failures.length : 0), 0);
    const passed = suites.reduce((sum, suite) => sum + (Number(suite?.passed) || 0), 0);
    if (verdict.message !== "") console.error(verdict.message);
    // 最后一行是给人/智能体读的结论：不要挪位置、也不要改成 stderr（2026-11-22）。
    console.log(verdictLine({ code: verdict.code, passed, failed }));
    process.exitCode = verdict.code;
  } else {
    const unknown = onlyNames === null ? [] : onlyNames.filter((name) => !SUITE_NAMES.includes(name));
    if (unknown.length > 0) {
      console.error(`verify：未知套件 ${unknown.join("、")}`);
      process.exitCode = 2;
    } else {
      const names = onlyNames === null ? SUITE_NAMES : SUITE_NAMES.filter((name) => onlyNames.includes(name));
      const jobs = Math.min(jobsOf(parallelArg), names.length);
      const treeBefore = stableTreeHash(PLUGIN);
      const results = new Array(names.length);
      let next = 0;
      const lane = async () => {
        while (true) {
          const index = next;
          next += 1;
          if (index >= names.length) return;
          results[index] = await runWorker(names[index], index, dir);
        }
      };
      await Promise.all(Array.from({ length: jobs }, () => lane()));
      const treeAfter = stableTreeHash(PLUGIN);
      const summary = aggregateParallel(results);
      const failed = summary.json.suites.reduce((sum, suite) => sum + (Array.isArray(suite?.failures) ? suite.failures.length : 0), 0);
      const passed = summary.json.suites.reduce((sum, suite) => sum + (Number(suite?.passed) || 0), 0);
      let code = summary.code;
      let message = "";
      if (treeBefore !== treeAfter) {
        code = 2;
        message =
          "verify：运行期文件在测试期间被改（stableTreeHash 变了），本次结果作废——等改动停下后重跑一次";
      } else if (summary.code === 2) {
        message = "verify 工具坏：有套件子进程没写出可用的 JSON 或退出码异常";
      } else if (summary.code === 1) {
        message = `verify：断言红 ${failed} 项（崩溃套件 ${summary.crashed}）`;
      }
      process.stdout.write(summary.text);
      if (message !== "") console.error(message);
      console.log(verdictLine({ code, passed, failed }));
      process.exitCode = code;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
