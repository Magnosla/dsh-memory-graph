// 验证链上子进程的超时（2026-12-02，M-10①）。
//
// 为什么必须有：spawnSync 不设 timeout 时，子进程挂死 = 父进程永久挂，而 exit 矩阵（0 绿 / 1 断言红 /
// 2 工具坏）对「挂死」一个字都说不了——既不是红也不是坏，就是没有输出。加了 timeout 之后，超时归
// 「工具坏」（exit 2 那一档）：该修的是工具，不是断言。
//
// 阈值取实测的若干倍（实测：全量 selftest 约 7 s，单套件 1–2 s，全表变异约 90 s）。
// 留足余量是故意的：这套测试要在慢机器 / 并发跑时也不误判。
export const SELFTEST_TIMEOUT_MS = 180_000;
export const VERIFY_TIMEOUT_MS = 180_000;
export const MUTATION_TIMEOUT_MS = 600_000;
export const UPGRADE_TIMEOUT_MS = 120_000;

/**
 * 这次 spawn 是不是被我们掐掉的。Node 在 timeout 时给 error.code === "ETIMEDOUT"
 * （status 为 null、signal 为 SIGTERM）——判据用它，而不是看 status 是否为 null：
 * 子进程自己崩掉的 status 也是 null，两者要分开。
 */
export function timedOut(result) {
  return result?.error?.code === "ETIMEDOUT";
}
