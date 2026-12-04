// 关系类型的唯一出处。index.js 与 tools/relations.mjs 都 import 这里——
// 常量散成两份比函数散成两份更难发现：改了这边忘了那边，只会在某次写入时静默放行一个未知类型。
export const LINK_TYPES = ["supports", "contradicts", "derived_from", "related_to"];

/** 展开时的排序：反证优先于支持，支持优先于推导，"相关"最虚放在后面，被取代的旧版本垫底。 */
export const LINK_ORDER = { contradicts: 0, supports: 1, derived_from: 2, related_to: 3, supersedes: 4 };
