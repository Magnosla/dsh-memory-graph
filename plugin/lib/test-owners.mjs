// 测试脚本归属：套件的 import 闭包看不见 spawn 边，改这些脚本时按这里的显式声明选套件。
// 两个取值：
//   "full" —— 判不清谁受影响，按全量（fail-safe；与 lib/affected.mjs 的「不可达 → 全量」同一语义）。
//   数组   —— 已有套件完整 spawn 运行它（退出码即断言），只跑这些套件。
// 两条不变量由 tests/suites/affected-selftest.mjs 独立枚举钉住（2026-11-25，待办 16）：
//   ① 表键集合 == 测试图里不可达的测试脚本集合（新增 spawn 脚本不登记就红）；
//   ② 闭包条目 == 套件源码里真实 spawn 它的套件集合（写成「存在但错误的套件」会红）。
// 2026-11-25 的决定：mutate-check 保持全量（运行器是选择器的一半）；diary-mutate 保持全量
//（唯一读者是 guards 的 --check，没有套件完整跑它的变异）。
export const TEST_SCRIPT_OWNERS = new Map([
  ["tests/selftest.mjs", "full"],
  ["tests/verify.mjs", "full"],
  ["tests/verify/execute.mjs", "full"],
  ["tests/verify/canaries.mjs", "full"],
  ["tests/suite-list.mjs", "full"],
  ["tests/mutate-check.mjs", "full"],
  ["tests/diary-mutate.mjs", "full"],
  ["tests/selector-check.mjs", "full"],
  ["tests/backup-selftest.mjs", ["guards"]],
  ["tests/diary-selftest.mjs", ["diary-cli"]],
]);

/** 改动文件 → 归属策略；不在表里返回 undefined（调用方继续走原逻辑）。 */
export function testScriptOwner(file) {
  return TEST_SCRIPT_OWNERS.get(file);
}
