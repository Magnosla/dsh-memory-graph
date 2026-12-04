// 本轮类型的共享特征：训练脚本与（未来的）模型推理必须用同一份，否则模型不可用。
// 零依赖；哈希到固定桶，模型只存桶权重。
// 桶的含义一变就 bump 版本，让旧模型失效，而不是静默按旧权重算新特征。

export const FEATURE_VERSION = 2;
export const FEATURE_BUCKETS = 2048;

function hash32(input) {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function bucket(prefix, token) {
  return hash32(`${prefix}|${token}`) % FEATURE_BUCKETS;
}

function push(out, index, value = 1) {
  out.push([index, value]);
}

export function featuresFor(text, rules) {
  const source = String(text ?? "");
  const out = [];
  const compact = source.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return out;

  const chars = compact.replace(/\s+/g, "");
  for (let i = 0; i + 2 <= chars.length; i += 1) push(out, bucket("c2", chars.slice(i, i + 2)));
  for (let i = 0; i + 3 <= chars.length; i += 1) push(out, bucket("c3", chars.slice(i, i + 3)));

  for (const word of compact.toLowerCase().match(/[a-z0-9_]+/g) ?? []) push(out, bucket("w", word));

  const length = [...compact].length;
  const bucketName =
    length <= 6 ? "0-6" : length <= 12 ? "7-12" : length <= 24 ? "13-24" : length <= 48 ? "25-48" : "49+";
  push(out, bucket("len", bucketName));
  if (/[?？]/.test(compact)) push(out, bucket("punct", "question"));
  if (length <= 12) push(out, bucket("shape", "short"));

  // 2026-12-04 已核「坏规则不设防」不成立：featuresFor 的唯一调用方 train-turn-kind.mjs 传 DEFAULT_RULES
  // （字面量）。用户可编辑的 turn-kind.json 走 classifyTurn 的 normalizeRules + String()，两条路径信任边界不同。
  for (const kind of rules.kinds ?? []) {
    let hits = 0;
    for (const keyword of kind.keywords ?? []) {
      if (keyword.length === 0) continue;
      if (compact.toLowerCase().includes(keyword.toLowerCase())) hits += 1;
    }
    if (hits > 0) push(out, bucket("rule", kind.id), Math.min(3, hits));
  }
  return out;
}
