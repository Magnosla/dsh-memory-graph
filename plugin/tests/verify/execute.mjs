// verify 的 IO 层（2026-11-22 批 4）：跑 selftest 子进程，把它写出的 JSON 读回来。判定不在这里。
//
// stdout/stderr 走 inherit：gate 把 verify 的输出重定向到文件，selftest 的文本必须原样落进去
// ——变异检查的 --baseline 复用这份输出，丢了它就会以「缺基线」exit 2 被错误归因。
//
// 超时（2026-12-02，M-10①）：不设 timeout 时，任何一套件挂死都会让 gate 永久挂着，exit 矩阵
// 一个字都说不了。掐掉之后归「工具坏」（JSON 读不到 → classifyOutcome 走 broken），不是断言红。
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { SELFTEST_TIMEOUT_MS, timedOut } from "../../lib/verify/timeouts.mjs";

export function runSelftest({ selftestPath, cwd, jsonPath, extraArgs = [], node = process.execPath }) {
  const result = spawnSync(node, [selftestPath, `--json=${jsonPath}`, ...extraArgs], {
    cwd,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: SELFTEST_TIMEOUT_MS,
  });
  if (timedOut(result)) {
    // 2026-12-08（A6）：spawnSync 的 timeout 只杀**直接子进程**，selftest 再起的孙进程会变孤儿继续跑
    // （而它们的输出目录已经被删）。Windows 上按进程树补一刀；拿不到 pid 就明说没处理干净，不假装。
    let note = "只掐掉了直接子进程：可能有孤儿继续跑";
    if (Number.isInteger(result.pid) && result.pid > 0) {
      const kill = spawnSync("taskkill", ["/PID", String(result.pid), "/T", "/F"], { stdio: "ignore", timeout: 10_000 });
      note =
        kill.status === 0
          ? "已按进程树杀掉（taskkill /T /F）"
          : `按进程树杀失败（taskkill exit ${String(kill.status)}）：可能有孤儿继续跑`;
    }
    return {
      status: null,
      json: null,
      jsonError: `selftest 超时（> ${SELFTEST_TIMEOUT_MS} ms）：${note}`,
    };
  }
  let json = null;
  let jsonError = null;
  try {
    json = JSON.parse(readFileSync(jsonPath, "utf8"));
  } catch (error) {
    jsonError = `读不到 selftest 的 JSON（${jsonPath}）：${String(error?.message ?? error)}`;
  }
  return { status: result.status ?? (result.error === undefined ? 1 : null), json, jsonError };
}
