// 写入限额与注入预算的唯一出处（2026-11-30 收口）。
// 为什么：120/40 原来在 domains/intake.mjs 与 tools/write.mjs 各写一份，改一处漂一处；
// 6000 原来在 lib/inject.mjs（两处）与 organs/injection.mjs 各写一份。这里只放数字，判断留在消费者。
export const SUMMARY_MAX = 120;
export const KEY_MAX = 40;
// 注入总预算：原来 inject-read 定义、inject.mjs 与 organs/injection.mjs 各写死一份 6000。
export const DEFAULT_BUDGET = 6000;

// 检索/扩展/建议的页参数：schema 文案与执行兜底共用（2026-12-05 收口）。
export const SEARCH_DEFAULT_LIMIT = 10;
export const SEARCH_MAX_LIMIT = 20;
export const EXPAND_DEPTH_DEFAULT = 1;
export const EXPAND_DEPTH_MAX = 2;
export const EXPAND_LIMIT_DEFAULT = 10;
export const EXPAND_LIMIT_MAX = 20;
export const SUGGEST_LIMIT_DEFAULT = 8;
export const SUGGEST_LIMIT_MAX = 20;

// 长驻进程内 Map 的容量上限：按插入序淘汰；有活跃会话时跳过（usage 的 Q-1）。
export const MAP_MAX = 512;
// 外部可编辑文件的读缓存；日记索引单独一档（它的写入频率不同）。
export const FILE_CACHE_MS = 60000;
export const DIARY_CACHE_MS = 30000;

/** 按插入序淘汰最旧的，直到 size <= max；isActive 存在时跳过活跃项。 */
export function evictOldest(map, max, isActive) {
  if (isActive === undefined) {
    while (map.size > max) map.delete(map.keys().next().value);
    return;
  }
  for (const key of [...map.keys()]) {
    if (map.size <= max) break;
    if (isActive(map.get(key))) continue;
    map.delete(key);
  }
}
