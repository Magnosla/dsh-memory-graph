// 层目录双射（2026-12-13，双向缺口批 2）：LAYERS ↔ 插件根下真实代码目录。
//
// 为什么需要：LAYERS 是 gate 的 treeHash / 变更分级 / 静态扫描面的唯一判据
// （lib/layers.mjs:1-4 记过 domains 漏登记 → 只改 domain 的改动报「无改动」）。
// 只查「声明层非空」是单向的：新目录不登记，仍然静默不进代码树。
//
//   no-decl（盘上有、表里无）：新增根目录不进 LAYERS → 红。
//   no-live（表里有、盘上无）：登记了不存在/空的目录 → 红。
//
// 纯函数：dirs 由调用方枚举（只传「直接含 .mjs 的代码目录」，tests/backups/... 不算层）。
export function layerDirDrift({ layers, dirs }) {
  const declared = new Set((Array.isArray(layers) ? layers : []).map((layer) => layer.dir));
  const actual = new Set(Array.isArray(dirs) ? dirs : []);
  return {
    noDecl: [...actual].filter((dir) => !declared.has(dir)).sort(),
    noLive: [...declared].filter((dir) => !actual.has(dir)).sort(),
  };
}
