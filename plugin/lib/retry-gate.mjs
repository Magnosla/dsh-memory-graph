// 二次确认闸：同一个动作被拒一次后，窗口内原样再来一次才放行。
//
// 为什么单独成模块（2026-12-02）：删除/移动（pwsh-guard）、手改 patch（reload-guard）、
// memory_write 改名（intake）三处要的是同一条判定，各写一份必然漂。告警文案仍由调用点自己写
// ——三处说的是三件事，只有窗口判定该共用。
//
// 形态：工厂（闭包持有 Map），不是纯函数——窗口判定本身有状态；`now` 注入后测试不用 sleep。
// 键由调用点拼（命令文本 / agent+路径 / agent+旧 id+新 key）。
export const CONFIRM_WINDOW_MS = 5 * 60 * 1000;

export function createRetryGate({ windowMs = CONFIRM_WINDOW_MS, now = () => Date.now() } = {}) {
  const seen = new Map();

  return {
    /**
     * 首次调用：记下时间并返回 false（调用方应拒绝并给告警）。
     * 窗口内同 key 再调：返回 true（放行，并清掉这次记录）。
     * 超窗再调：按首次处理。
     */
    confirmed(key) {
      const at = now();
      // E-1（2026-12-05）：顺手清过期项——长驻进程里 seen 只增不减，每个被拒过的 key 留一条。
      for (const [seenKey, seenAt] of seen) {
        if (at - seenAt > windowMs) seen.delete(seenKey);
      }
      const last = seen.get(key);
      if (last !== undefined && at - last <= windowMs) {
        seen.delete(key);
        return true;
      }
      seen.set(key, at);
      return false;
    },
    /** 测试与收尾用；生产路径不调用。 */
    reset() {
      seen.clear();
    },
  };
}
