// 加载自检器官：实例加载成功/失败写一条 load-state（写盘归器官；读与等待在 lib/load-state.mjs）。
//
// 为什么需要（2026-12-05）：一次热重载把插件整场摘掉——激活失败不回滚、warn 只进宿主 console，
// 插件侧唯一能堵的盲区是「重载后自检」：新实例写 loaded，触发方（gate / reload）等不到就报
// 「插件不在运行」。import 阶段失败跑不到 apply，是已知边界（靠宿主 console）。
import { fileSha, writeTextAtomicChecked } from "../lib/atomic.mjs";
import { loadStatePath, readLoadState, waitForActivation } from "../lib/load-state.mjs";

/**
 * 绑一个数据目录（与 graph.json 同目录）：写状态、等激活。
 * write 失败不盖过原错误：自检是可观测性，不是加载的必要条件。
 */
export function createLoadState({ root }) {
  function write(state) {
    const path = loadStatePath(root);
    try {
      writeTextAtomicChecked(path, `${JSON.stringify(state)}\n`, fileSha(path), { backup: false });
    } catch {
      // 数据目录只读/被占：加载本身已经失败或已成功，这里不让它再抛一次。
    }
  }

  return {
    path: loadStatePath(root),
    read: () => readLoadState(root),
    write,
    waitForActivation: (options) => waitForActivation({ root, ...options }),
  };
}
