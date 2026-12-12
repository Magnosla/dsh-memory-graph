// 打分：时间衰减、字段映射、先验。无状态：不持模块级状态；daysSince 读时钟。
// 从 index.js 抽出来（2026-11-08）：评分口径只该有一处，参数见手册 §10。

import { coerceStats } from "./model.mjs";
import { foldText } from "./text.mjs";
import { isInferredProvenance } from "./node-tables.mjs";

export function daysSince(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 999;
  return Math.max(0, (Date.now() - t) / 86400000);
}

// 2026-12-10（E-08）：字段文本折叠不再自带一份——NFKC / 剥 \p{Cf} / 小写的顺序只在
// lib/text.mjs 的 foldText 里定义。查询侧 tokenize 与这里的文档侧若各走一路，全角字母/数字
// （ＡＰＩ）与零宽字符就会让同一段文本在两侧折成两个词形（2026-12-05 M-7 的成因）。
// 注意 foldText 保留标点与空白（只折词形）：用 normKey 会把 `a-b` 与 `ab` 折成同一个 token，
// 命中密度算错。它不决定任何东西是不是同一个实体。

export function fieldMap(node) {
  const tagList = Array.isArray(node.tags) ? node.tags : [];
  return {
    key: foldText(node.key),
    tags: foldText(tagList.join(" ")),
    summary: foldText(node.summary),
    body: foldText(node.body),
  };
}

export function priorOf(node) {
  const stats = coerceStats(node.stats, node.ts);
  // lastCited 只由 cite 更新：时间新鲜度反映「最后一次被引用」，不是最后一次被读。
  const last = stats.lastCited || node.ts;
  // 自评权重：写的时候对"下周还会用到吗"给的分。只作先验，不覆盖相关性——
  // 给高了不会让它自动变重要，只会让它在同等相关时先被看到。它是预测，不是评价。
  const weight = Number.isFinite(node.weight) ? node.weight : 0.5;
  const weightFactor = 0.8 + 0.4 * Math.min(1, Math.max(0, weight));
  // 来源：推断出来的东西与用户明说的同权，是我们早该修掉的洞。
  // 取 0.90，不是 0.75：实测 0.75 让一条 rel=0.98 的推断节点输给 rel=0.87 的，
  // 那是"压过相关性"，不是"输掉势均力敌"。降权只该在相关性接近时起作用。
  const provenanceFactor = isInferredProvenance(node.provenance) ? 0.9 : 1;
  // 使用信号分三档，合成一个有符号的 credit：
  //   引用（cite）  +1   —— 强正：我被它影响过，且这个声明是公开可查的
  //   读过（touch） +0.3 —— 弱正：只是看过，不等于用了
  //   召回未用     −1/3 —— 负：每被召回三次都没被读也没被引，扣一格
  // 只有正分的话，噪声节点只是"涨得慢"，永远不会沉下去；有了负分才会真的退场。
  const cites = stats.cite;
  const touches = stats.touch;
  const misses = stats.miss;
  const credit = cites + 0.3 * touches - Math.floor(misses / 3);
  const boost = 0.18 * (1 - Math.exp(-Math.max(credit, 0) / 3));
  const penalty = 0.25 * (1 - Math.exp(Math.min(credit, 0) / 3));
  const recency = 0.12 * Math.exp(-daysSince(last) / 30);
  // 教训默认"未经检验"：写下来不等于成立。只有被 memory_test 判 held（反驳过且站住）才升为默认。
  // 不设时限：没人反驳只说明它没被用到，不说明它成立——用时间换信任，换来的不是证据。
  const untestedFactor = node.kind === "lesson" && node.tested !== true ? 0.93 : 1;
  // 上下都不封到 0 或无穷：有用的变重，没用的变轻，但相关性永远是主项。
  return (1 + boost - penalty + recency) * weightFactor * provenanceFactor * untestedFactor;
}
