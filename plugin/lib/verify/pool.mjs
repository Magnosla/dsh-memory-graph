// 块内并行（2026-11-22 从 tests/mutate-check.mjs 下沉）：--fail-fast 只停止派发新任务，
// 已在跑的跑完。是否停由调用方给的 stopOn 判（undefined = 不早停）。
// 放这里是为了让「停止接线」也能被变异钉住，而不是只靠 mutate-check 里的自检。
//
// 两种「工具自己坏了」必须和「断言红了」分开（2026-11-22）：
//   任务抛错     → 结果带 crashed:true，汇总按「工具坏」报，不能当成「没命中」；
//   停止条件抛错 → 当「不停」并记 stopError，池必须照常 resolve（否则整轮挂住）。

/**
 * 默认并行度（2026-11-23）：按核数给，留两个核给系统与套件里 spawn 的子进程，上限 **10**
 * （2026-12-08 用户定：本机 20 逻辑 / 14 物理；同日先由 8 提到 12，再定为 10）。
 * 为什么要按核数：每条变异的大头是「起一个 node 跑它所属的套件」（实测单套件 1.0s，
 * guards 3.8s），整树拷贝只有 240ms；20 核上固定 4 路等于只用五分之一。
 */
export function defaultJobs(cpus) {
  const n = Number.isFinite(cpus) ? cpus : 4;
  return Math.max(1, Math.min(10, Math.floor(n) - 2));
}

export function runPool(tasks, limit, stopOn) {
  return new Promise((resolve) => {
    const results = new Array(tasks.length);
    let next = 0;
    let running = 0;
    let stopped = false;
    const pump = () => {
      if (stopped) {
        if (running === 0) resolve(results);
        return;
      }
      while (running < limit && next < tasks.length) {
        const i = next++;
        running += 1;
        tasks[i]()
          .then((result) => {
            results[i] = result;
          })
          .catch((error) => {
            results[i] = { name: "?", hit: false, crashed: true, statuses: [], failures: [], note: String(error?.message ?? error) };
          })
          .finally(() => {
            running -= 1;
            if (stopOn !== undefined && results[i]) {
              try {
                if (stopOn(results[i], i)) stopped = true;
              } catch (error) {
                // 结果可能是任意值（数字/字符串）：只有对象才挂得上字段，别为此崩掉整轮。
                const message = String(error?.message ?? error);
                if (results[i] !== null && typeof results[i] === "object") results[i].stopError = message;
              }
            }
            if (next >= tasks.length && running === 0) resolve(results);
            else pump();
          });
      }
      if (next >= tasks.length && running === 0) resolve(results);
    };
    pump();
  });
}
