// 写入限额与注入预算的唯一出处（2026-11-30 收口）。
// 为什么：120/40 原来在 domains/intake.mjs 与 tools/write.mjs 各写一份，改一处漂一处；
// 6000 原来在 lib/inject.mjs（两处）与 organs/injection.mjs 各写一份。这里只放数字，判断留在消费者。
export const SUMMARY_MAX = 120;
export const KEY_MAX = 40;
// 注入总预算：原来 inject-read 定义、inject.mjs 与 organs/injection.mjs 各写死一份 6000。
export const DEFAULT_BUDGET = 6000;
