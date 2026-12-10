// 加载自检的只读一半（2026-12-05，6.1/6.2）：load-state 的读、等待激活、失败话术。
// 写归 organs/load-state.mjs（lib 只准读）。
//
// 为什么需要：2026-12-05 的一次热重载把插件整场摘掉——激活失败不回滚、warn 只进宿主 console，
// 插件侧与用户都看不见「它不在了」。插件侧唯一能堵的是「重载后自检」：新实例写 loaded，
// 触发方等不到就明确报「插件不在运行」。import 阶段失败跑不到 apply，是已知边界（靠宿主 console）。
//
// 2026-12-10（M-05，用户裁定 ①：仅服务单宿主）：同一 data 根只服务一个宿主进程。
// 这文件是单文件，多实例并发时 last-writer-wins；因此「loadedAt 证明当前实例」必须以
// **pid 活着**为前提（gate.mjs 的 instanceLoadedAtOf），死 pid/缺 pid 的记录不认。
// 别把它当多实例锁——要互斥用 lib/mutation-lock.mjs。
import { join } from "node:path";
import { readText } from "./text-io.mjs";

export const LOAD_STATE_FILE = "load-state.json";

export function loadStatePath(root) {
  return join(root, LOAD_STATE_FILE);
}

/** 读一条状态；没有/坏了都返回 null（由调用方报出来，不猜）。 */
export function readLoadState(root) {
  try {
    return JSON.parse(readText(loadStatePath(root)));
  } catch {
    return null;
  }
}

/**
 * 等新实例激活：有 phase=loaded 且 loadedAt 晚于 sinceMs（reload-marker 的写入时刻）才算。
 * 返回 { ok, state }；超时 ok=false，state 是最后一次读到的（可能为 null）。
 * sleep/now/readState 可注入——测试不必真等 10 秒。
 */
export async function waitForActivation({
  root,
  sinceMs,
  timeoutMs = 10_000,
  intervalMs = 250,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  readState = readLoadState,
} = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const state = readState(root);
    const at = Date.parse(String(state?.loadedAt ?? ""));
    if (state?.phase === "loaded" && Number.isFinite(at) && at > sinceMs) return { ok: true, state };
    if (now() >= deadline) return { ok: false, state };
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
}

/** 未激活时的统一话术：说清状态、下一步，且不假装「重载成功」。 */
export function activationFailureLine(state) {
  // 旧实例仍写着 loaded：这不是「插件不在运行」，是宿主没把它换掉。
  if (state?.phase === "loaded" && typeof state.version === "string") {
    return `重载后新实例未激活（当前 load-state 仍是 v${state.version}${state.pid === undefined ? "" : `，pid ${state.pid}`}）——旧实例仍在运行，磁盘代码没有换上来。若本次只改了版本/文档，旧实例行为相同，重启后显示新版本；若改了运行期代码，检查宿主 HMR（改 profile patch 的 marker 或重启 DSH）。`;
  }
  const detail = state === null ? "（没有 load-state，或读不到）" : JSON.stringify(state);
  return `重载后新实例未激活（当前 load-state：${detail}）——插件不在运行，重启 DSH 或修复后重试。`;
}
