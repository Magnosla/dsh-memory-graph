// 验证工作台的写端（第六层 immunity）：状态归它，运行时不得 import 本文件。
// 只读面在 lib/state-read.mjs——运行时守卫从那里读，本文件只管两个转移：
//   markSnapshot：备份侧（immunity/snapshot.mjs 子进程）置「这一轮已备份」
//   clearBatch：gate 成功后清，下一轮改前重新快照
import { rmSync } from "../lib/fs-kernel.mjs";
import { join } from "node:path";
import { replaceText } from "../lib/atomic.mjs";
import {
  BASELINE_FILE,
  baselinePathOf,
  hasMarker,
  LOCK_FILE,
  lockPathOf,
  markerExists,
  MARKER_FILE,
  markerPathOf,
  readBaseline,
} from "../lib/state-read.mjs";

export { BASELINE_FILE, LOCK_FILE, MARKER_FILE, baselinePathOf, lockPathOf, markerPathOf, markerExists, hasMarker, readBaseline };

export const BASELINE_VERSION = 1;

/** 插件根下的状态点文件：新增一个就必须登记（否则 guards 报红）。 */
export const STATE_FILES = [BASELINE_FILE, MARKER_FILE, LOCK_FILE];

// 2a-3（2026-12-08 已归类，2026-12-10 PS-7 合并）：本文件三处覆盖写各只有一个写者——lock=mutate-check、
// marker=immunity/snapshot、baseline=gate；写的内容与目标旧值无关，属于「准 → 整份替换」，
// 唯一实现是 replaceText（写前现取 sha 与自己比不是代际校验，只是同一语义的第二份实现）。
/** 置变异飞行锁：唯一写者 tests/mutate-check.mjs（开跑时置、退出时清）。
 *  D-4（2026-12-05）：走原子写——半写的锁会被读端判成「坏锁」，而坏锁的语义是「可能在跑」。 */
export function setMutationLock(pluginDir, { pid = process.pid, startedAt = Date.now() } = {}) {
  const path = lockPathOf(pluginDir);
  replaceText(path, `${JSON.stringify({ pid, startedAt })}\n`, { backup: false });
}

/** 清变异飞行锁：正常退出与异常退出都走（mutate-check 注册了进程退出钩子）。 */
export function clearMutationLock(pluginDir) {
  rmSync(lockPathOf(pluginDir), { force: true });
}

/** 置标记：只记时间戳，语义是「这一轮已备份」。唯一写者：immunity/snapshot.mjs。 */
export function setMarker(pluginDir, stamp) {
  const path = markerPathOf(pluginDir);
  replaceText(path, String(stamp), { backup: false });
}

/** 清标记：下一轮改前必须重新快照。唯一写者：gate 成功后。 */
export function clearMarker(pluginDir) {
  rmSync(markerPathOf(pluginDir), { force: true });
}

/** 写 baseline：只认登记的字段，别的键落不下来。唯一写者：gate。
 *  走 replaceText（D-4 同一收口）：覆盖写只许有一个实现；baseline 由本轮 gate 结果整份派生，不依赖旧值。 */
export function writeBaseline(
  path,
  { files, entrySurface = null, mutation = null, pkgRuntime = null, shared = null, savedAt = new Date().toISOString() },
) {
  replaceText(
    path,
    `${JSON.stringify({ version: BASELINE_VERSION, savedAt, files, entrySurface, mutation, pkgRuntime, shared })}\n`,
    { backup: false },
  );
}
