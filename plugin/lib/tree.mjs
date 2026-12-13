// 层数据（2026-12-13 批7b 从 lib/layers.mjs 拆出）：目录名 / role / gated / runtime，以及派生目录清单。
// 纯数据 + layerOf；规则（import 白名单、写盘名单、空层、工厂名、ctx 白名单）在 immunity/layer-rules.mjs。
// 为什么数据在 lib：运行时（arch-report / 选择器 / change-set / gate-steps）只该依赖数据，不依赖验证规则。
export const LAYERS = [
  { dir: "lib", role: "无状态叶子", gated: true },
  { dir: "domains", role: "无状态域", gated: true },
  { dir: "organs", role: "状态器官", gated: true },
  { dir: "tools", role: "适配器", gated: true },
  { dir: "wire", role: "宿主边缘", gated: true },
  // 验证工作台（第六层）：状态归它，运行时不得 import；见 immunity/state.mjs 头注释。
  { dir: "immunity", role: "验证工作台", gated: true, runtime: false },
];

/** 进 gate 代码树的目录（treeHash / 变更分级 / 变异选择都只看这些）。 */
export const GATED_DIRS = LAYERS.filter((layer) => layer.gated).map((layer) => layer.dir);

/** 运行时目录：进「未重载」判断与文档源文件的口径，不含验证工作台。 */
export const RUNTIME_DIRS = LAYERS.filter((layer) => layer.gated && layer.runtime !== false).map((layer) => layer.dir);

/** 相对路径 → 层目录名（根文件返回 ""）。 */
export function layerOf(rel) {
  const at = String(rel).indexOf("/");
  return at < 0 ? "" : String(rel).slice(0, at);
}
