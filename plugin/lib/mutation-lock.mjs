// 变异飞行锁的判定（只读）：变异在跑时改源码，会让这一轮结果作废——全表要几分钟。
//
// 为什么要有它（2026-12-02）：那次我一边等全表，一边改了 `lib/doc-guard.mjs` 的头注释，
// 整轮作废重跑。纪律（"跑变异时别动源码"）在长任务里守不住，改成锁：
//   - 写端：tests/mutate-check.mjs 开跑时置锁、退出时清（写在 immunity/state.mjs）；
//   - 读端：lib/write-guard.mjs 拒绝改插件树（运行时只读状态，不写）。
//
// 陈旧锁不是永久坑：先探 pid 活没活，再看年龄上限。作废时**只忽略、不删除**——
// 守卫不写状态（B 案），清理归下一次 mutate-check 自己去覆盖。
import { existsSync, statSync } from "./fs-kernel.mjs";
import { lockPathOf, readLock } from "./state-read.mjs";

export const LOCK_STALE_MS = 2 * 60 * 60 * 1000;

/** pid 还活着吗；EPERM 说明进程在、只是没权限（那也算活着）。 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** 坏锁兜底：startedAt 缺失时用锁文件的 mtime，别让「活 pid + 坏锁」永久挂在 running。 */
function lockAgeMs(path, lock, now) {
  if (lock !== null && typeof lock.startedAt === "number") return now - lock.startedAt;
  try {
    return now - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * 变异是否正在跑：锁在 + pid 活 + 没超过年龄上限。
 * 返回 { active, lock?, stale? }：stale=true 表示有锁但已作废（别据此拒绝写入）。
 */
export function mutationInFlight(pluginDir, { now = Date.now(), alive = pidAlive, staleMs = LOCK_STALE_MS } = {}) {
  if (pluginDir === "") return { active: false };
  const path = lockPathOf(pluginDir);
  if (!existsSync(path)) return { active: false };
  const lock = readLock(path);
  if (lock === null) {
    // D-4（2026-12-05）：坏锁不能当「没在跑」——半写/手改的锁正是锁失效的窗口。
    // 只看年龄（mtime 兜底）：超过上限才忽略；否则 fail-closed（宁拒一次写，不让整轮变异作废）。
    return lockAgeMs(path, null, now) > staleMs
      ? { active: false, stale: true, lock: null }
      : { active: true, lock: null, corrupt: true };
  }
  if (lockAgeMs(path, lock, now) > staleMs) return { active: false, stale: true, lock };
  if (!alive(lock.pid)) return { active: false, stale: true, lock };
  return { active: true, lock };
}
