// 文本与词法：分词、计数、字段权重、BM25 参数。纯函数，无 IO。
// 从 index.js 抽出来（2026-11-08）：它只被检索与 suggest 用，与插件状态无关。

export function tokenize(text) {
  const out = new Set();
  // 2026-12-02（Q-4）：入口先 NFKC——全角字母/数字（ＡＰＩ）此前整类失索引，混合查询会丢半。
  // 2026-12-05（C-1）：与 normKey 同口径剥 \p{Cf}（零宽/方向控制符）——从网页粘进来的
  // 零宽字符会把一个词切成两段，建了索引却召不回。
  const lower = String(text ?? "").normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "");
  for (const run of lower.match(/[a-z0-9_]{2,}/g) ?? []) out.add(run);
  // 汉字扩到 Ext B（\u{20000}-\u{2A6DF}），假名也收（メモリ这类词此前整类丢失）。
  // 二字组规则不变：单字不入索引是 2026-12-02 定的（单字 idf 过高会造成虚假重叠）。
  for (const run of lower.match(/[\u3040-\u30ff\u3400-\u9fff\u{20000}-\u{2a6df}]+/gu) ?? []) {
    // 只取二字组，不再把单个汉字当 token。
    // 单字在小语料里 idf 很高（一个只出现在 1/14 节点里的字，idf≈2.3），
    // 于是任何含「存」「知」「了」的节点都会被当成强相关——这是虚假重叠的主要来源。
    // 2026-12-02：单字不再保留为 token。单个汉字在小语料里 idf 极高，会让「的」「了」命全库；
    // 单字查询由 recall 的 hint 通道提示补词，比给一个假答案好。
    // 2026-12-04：按码点切——非 BMP 汉字（Ext B）的 UTF-16 length 是 2，旧判据 `run.length === 1`
    // 让单个 Ext B 字混进索引，真二字组反而永远拼不出来。
    const chars = [...run];
    if (chars.length < 2) continue;
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  }
  return out;
}

export function countOccurrences(haystack, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

/**
 * 命中次数：英文 token 按词边界，中文（二字组）仍按原文子串。
 * 为什么必须分开：查询侧 tokenize 只取英文整词，文档侧 fieldMap 只做小写，
 * 两边口径不一致时 `api` 会命中 `rapid`、`id` 会命中 `valid`——短词误召回。
 * 中文二字组不含英文，子串匹配就是它要的语义。
 */
const ASCII_TOKEN = /^[a-z0-9_]+$/;

export function hitCount(haystack, token) {
  if (token.length === 0) return 0;
  if (!ASCII_TOKEN.test(token)) return countOccurrences(haystack, token);
  let count = 0;
  let at = haystack.indexOf(token);
  while (at !== -1) {
    const before = at === 0 ? "" : haystack[at - 1];
    const after = at + token.length >= haystack.length ? "" : haystack[at + token.length];
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) count += 1;
    at = haystack.indexOf(token, at + 1);
  }
  return count;
}

export const FIELD_WEIGHTS = { key: 4, tags: 3, summary: 2, body: 1 };
/** BM25 词频饱和系数与长度归一化强度（教科书默认值，未在本库上调过）。 */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
