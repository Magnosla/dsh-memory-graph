// 块映射（2026-12-12 P3）：变异 expect → 套件验证块（按 blocks.asserts 匹配）。
// 0 个或多个块命中返回 null。
export function blockFor({ blocks = [], expect }) {
  const name = String(expect ?? "");
  const hits = (Array.isArray(blocks) ? blocks : []).filter(
    (block) => Array.isArray(block?.asserts) && block.asserts.includes(name),
  );
  if (hits.length !== 1) return null;
  return hits[0].name;
}
