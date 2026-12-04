// verify：验证组合根（2026-11-22 批 4）。gate 只调它；selftest 是它的子进程。
//
// 退出码：0 绿；1 断言红；2 工具坏（selftest 跑不起来 / JSON 缺失或坏 / 退出码与 JSON 对不上）。
// 文本输出原样转发：gate 捕获它，再交给 mutate-check 当 --baseline。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyOutcome, verdictLine } from "../lib/verify/refuse.mjs";
import { runSelftest } from "./verify/execute.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = dirname(HERE);
const forward = process.argv.slice(2).filter((arg) => arg.startsWith("--only=") || arg.startsWith("--changed="));
// 逐条通过项默认不打印（2026-12-02）：基线要的「全部断言名」只有机器读，
// 手动跑一次不该喷 1000 行被宿主截成 4KB 尾巴。需要名字的调用方（gate / mutate-check 兜底）显式传 --verbose。
const verbose = process.argv.includes("--verbose");
const dir = mkdtempSync(join(tmpdir(), "verify-"));
try {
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
} finally {
  rmSync(dir, { recursive: true, force: true });
}
