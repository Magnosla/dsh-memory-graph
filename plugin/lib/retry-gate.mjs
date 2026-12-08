// 二次确认闸：同一个动作被拒一次后，窗口内原样再来一次才放行。
//
// 为什么单独成模块（2026-12-02）：删除/移动（pwsh-guard）、手改 patch（reload-guard）、
// memory_write 改名（intake）三处要的是同一条判定，各写一份必然漂。告警文案仍由调用点自己写
// ——三处说的是三件事，只有窗口判定该共用。
//
// 形态：工厂（闭包持有 Map），不是纯函数——窗口判定本身有状态；`now` 注入后测试不用 sleep。
// 键由调用点拼（命令文本 / agent+路径 / agent+旧 id+新 key）。
//
// 2026-12-07：判定抽成纯函数 gateStep（状态转换），confirmed 只剩 Map + 时钟 + 过期清理。
// 这样「立即放行 / 5 分钟放行 / 超窗重来」可以单独喂时间戳测，变异也能钉到分支。
export const CONFIRM_WINDOW_MS = 5 * 60 * 1000;

/**
 * 纯判定：给定上一次记录与本次尝试，返回「放不放行 + 新记录」。
 * 票有两个相位（2026-12-08 / G4，按 Astra 复核补的执行中状态）：
 *   pending —— 已拒过、等用户原样重发；再来一次就放行（转到 armed）。
 *   armed   —— 已放行、等执行结果。这期间同键再来**一律不放**，否则同一次确认能在
 *              上一次动作还没结束时就放行第二条等价动作。只有 settle 能收掉它：
 *              成功删票（下次按首次算）；明确未执行/可重试的失败退回 pending。
 * 过期：任何相位超过窗口都按首次重来。调用方负责把 record 写回/删掉；这里不碰 Map、不读时钟。
 */
export function gateStep(prev, attempt, windowMs) {
  const expired = prev !== undefined && attempt.now - prev.at > windowMs;
  if (prev === undefined || expired) return { allow: false, record: { at: attempt.now, phase: "pending" } };
  if (prev.phase === "armed") return { allow: false, record: prev };
  return { allow: true, record: { at: prev.at, phase: "armed" } };
}

export function createRetryGate({ windowMs = CONFIRM_WINDOW_MS, now = () => Date.now() } = {}) {
  const seen = new Map();

  return {
    /**
     * 首次调用：记下时间并返回 false（调用方应拒绝并给告警）。
     * 窗口内同 key 再调：返回 true（放行；记录留到 settle 结算）。
     * 超窗再调：按首次处理。
     */
    confirmed(key) {
      const at = now();
      // E-1（2026-12-05）：顺手清过期项——长驻进程里 seen 只增不减，每个被拒过的 key 留一条。
      // 2026-12-07：seen 里存的是 { at }，以前 `at - seenAt` 是 NaN、这条清理从来没执行过。
      for (const [seenKey, seenAt] of seen) {
        if (at - seenAt.at > windowMs) seen.delete(seenKey);
      }
      const step = gateStep(seen.get(key), { now: at }, windowMs);
      if (step.record === undefined) seen.delete(key);
      else seen.set(key, step.record);
      return step.allow;
    },
    /**
     * 结算一张已放行的票（2026-12-08 / G4）：成功删；明确未执行或可重试的失败退回 pending
     * （原窗口内重发能再获准一次，不再重复告警）。**不调用** settle 表示「结果不明」——
     * 票留在 armed，同键后续调用被拒，直到超窗，不能当未执行放行。
     */
    settle(key, ok = true) {
      if (ok === true) {
        seen.delete(key);
        return;
      }
      const prev = seen.get(key);
      if (prev !== undefined) seen.set(key, { at: prev.at, phase: "pending" });
    },
    /** 测试与收尾用；生产路径不调用。 */
    reset() {
      seen.clear();
    },
  };
}
