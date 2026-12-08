// 验证状态的只读面（R3 允许的「读文件」）。
// 运行时守卫（backup-guard / reload-guard）只许从这里读；写端归 immunity/state.mjs，
// 运行时不得 import 它——这是 B 案（运行时既不 import immunity、也不写状态）的边界。
import { existsSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { readText } from "./text-io.mjs";

export const BASELINE_FILE = ".gate-baseline.json";
export const MARKER_FILE = ".gate-marker";
// 变异飞行锁（2026-12-02）：变异在跑时改源码会让这一轮作废。写端在 immunity/state.mjs，
// 运行时守卫只从这里读（B 案：运行时既不 import immunity、也不写状态）。
export const LOCK_FILE = ".gate-mutation.lock";

export function baselinePathOf(pluginDir) {
  return join(pluginDir, BASELINE_FILE);
}

export function markerPathOf(pluginDir) {
  return join(pluginDir, MARKER_FILE);
}

export function lockPathOf(pluginDir) {
  return join(pluginDir, LOCK_FILE);
}

/** 读锁：缺文件、坏 JSON、缺 pid 一律 null（调用方按「没在跑」处理）。 */
export function readLock(path) {
  try {
    const data = JSON.parse(readText(path));
    if (data === null || typeof data !== "object" || typeof data.pid !== "number") return null;
    return data;
  } catch {
    return null;
  }
}

export function markerExists(path) {
  return existsSync(path);
}

export function hasMarker(pluginDir) {
  return markerExists(markerPathOf(pluginDir));
}

/** 读 baseline；缺文件或坏 JSON 一律 null（调用方按「没有 baseline」处理）。
 *  2026-12-04：`files` 必须是对象（`null` 与数组都不算——`typeof null === "object"` 曾把它放过去）。 */
export function readBaseline(path) {
  try {
    const data = JSON.parse(readText(path));
    if (!data || typeof data.files !== "object" || data.files === null || Array.isArray(data.files)) return null;
    return data;
  } catch {
    return null;
  }
}
