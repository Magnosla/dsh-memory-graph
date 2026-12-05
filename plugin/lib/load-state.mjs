// 加载自检的只读一半（2026-12-05，6.1/6.2）：load-state 的读、等待激活、失败话术。
// 写归 organs/load-state.mjs（lib 只准读）。
//
// 为什么需要：2026-12-05 的一次热重载把插件整场摘掉——激活失败不回滚、warn 只进宿主 console，
// 插件侧与用户都看不见「它不在了」。插件侧唯一能堵的是「重载后自检」：新实例写 loaded，
// 触发方等不到就明确报「插件不在运行」。import 阶段失败跑不到 apply，是已知边界（靠宿主 console）。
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
  const detail = state === null ? "（没有 load-state，或读不到）" : JSON.stringify(state);
  return `重载后新实例未激活（当前 load-state：${detail}）——插件不在运行，重启 DSH 或修复后重试。`;
}
