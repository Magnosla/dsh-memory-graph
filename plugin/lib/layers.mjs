// 层的唯一出处：哪些目录是代码层、是否进 gate 的代码树、允许 import 谁。
// 为什么单独成文件：这张清单原来抄在五处（change-set / doc-sync / arch-projection /
// guards 备份循环 / 手册文字），加 domains 时漏了最关键的 change-set——只改 domain 的改动
// gate 报「无改动」。清单只能有一个出处，消费者全从这里读。
import { isEntryFile } from "./paths.mjs";

export const LAYERS = [
  { dir: "lib", role: "无状态叶子", gated: true, imports: [] },
  { dir: "domains", role: "无状态域", gated: true, imports: ["lib"] },
  { dir: "organs", role: "状态器官", gated: true, imports: ["lib", "domains"] },
  { dir: "tools", role: "适配器", gated: true, imports: ["lib", "domains"] },
  { dir: "wire", role: "宿主边缘", gated: true, imports: ["lib"] },
  // 验证工作台（第六层）：状态归它，运行时不得 import；见 immunity/state.mjs 头注释。
  // tables/ 只放验证声明数据（纯数据、零 import），不放状态。
  { dir: "immunity", role: "验证工作台", gated: true, runtime: false, imports: ["lib"] },
];

/** 进 gate 代码树的目录（treeHash / 变更分级 / 变异选择都只看这些）。 */
export const GATED_DIRS = LAYERS.filter((layer) => layer.gated).map((layer) => layer.dir);

/** 运行时目录：进「未重载」判断与文档源文件的口径，不含验证工作台。 */
export const RUNTIME_DIRS = LAYERS.filter((layer) => layer.gated && layer.runtime !== false).map((layer) => layer.dir);

// R3：lib 只准读。2026-11-25 收口：review-requests / diary-write 搬进 organs/，doc-sync 的写搬进
// sync-docs.mjs，名单只剩 atomic（唯一写实现本身，豁免）。新增写点一律算违规。
// 2026-12-10（P6）：写盘冻结名单只在本文件用，删导出（0 生产消费者）。
const LIB_WRITERS = ["lib/atomic.mjs"];

export function libWriteProblems(files) {
  const problems = [];
  for (const { rel, src } of files) {
    if (rel === "lib/text-io.mjs") continue;
    const calls = (String(src).match(/\b(?:writeText|writeTextAtomic|writeFileSync|appendText)\(/g) ?? []).length;
    if (calls > 0 && !LIB_WRITERS.includes(rel)) problems.push(`${rel} 有 ${calls} 个写盘调用`);
  }
  return problems;
}

/** 相对路径 → 层目录名（根文件返回 ""）。 */
export function layerOf(rel) {
  const at = String(rel).indexOf("/");
  return at < 0 ? "" : String(rel).slice(0, at);
}

/**
 * 空层目录：某一层一个文件都没有时，这一层上的规则断言全都「恒绿」（没有文件就没有违规）。
 * 入参是 [{dir, count}]；返回 count 为 0 的 dir 名。
 */
export function emptyLayers(entries) {
  return entries.filter((entry) => Number(entry.count) === 0).map((entry) => entry.dir);
}

/** from 层的文件 import to 层，是否在白名单内。根文件（index 等）不设上限。 */
export function allowedImport(fromLayer, toLayer) {
  if (fromLayer === "") return true;
  if (fromLayer === toLayer) return true;
  const layer = LAYERS.find((item) => item.dir === fromLayer);
  if (layer === undefined) return false;
  return layer.imports.includes(toLayer);
}

/** 器官/域/血管的工厂名必须与文件同词干；返回不符合的原因，符合时返回 null。 */
export function factoryMismatch(layer, stem, exports) {
  const pascal = stem
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const want = layer === "wire" ? `create${pascal}Wire` : `create${pascal}`;
  if (exports.length === 1 && exports[0] === want) return null;
  return `${layer}/${stem}.mjs 导出 ${exports.join(",") || "(无)"}，应为 ${want}`;
}

/** 模块文件名必须是 kebab-case（早先 turnkind 就是这么漂的）。 */
export function moduleNameProblem(name) {
  return /^[a-z0-9]+(-[a-z0-9]+)*\.mjs$/.test(name) ? null : `${name} 不是 kebab-case`;
}

/** 宿主访问白名单 = 两个入口文件；名字从 lib/paths.mjs 取（E-03：不再自己拼那对名字）。 */
// 2026-12-10（P6）：不再导出 HOST_WHITELIST——宿主面白名单就是「入口文件」这个判据本身，
// 调用方问 paths.isEntryFile(rel)，别再 import 一份名字数组。

/** R2：只有 index 碰宿主对象；wire 按 D9 例外。非这两处的文件出现任何 `ctx.`/`ctx?.`/`ctx[` 或
 *  `{…} = ctx` 解构都算违规——它们该拿注入的端口（`{ sessionId }`），不该摸宿主；
 *  白名单只该列"允许的人"，不该列"知道的宿主成员"。 */
export function hostAccessProblem(rel, src) {
  if (isEntryFile(rel) || rel.startsWith("wire/")) return null;
  // 2026-12-04：`ctx?.` / `ctx["x"]` / 解构 同样是摸宿主——旧的 `\bctx\.` 把这三类全放过去了。
  const hit = src.match(/\bctx\s*(?:\.|\?\.|\[)/) ?? src.match(/\{[^}]*\}\s*=\s*ctx\b/);
  return hit === null ? null : `${rel} 直接访问宿主（${hit[0]}）`;
}

/** §1.3：index 不持模块级可变状态（let/var、空 Map/Set/数组/对象）。空数组也能 push，
 *  和空 Map 一样是"以后会长东西"的口子——判据是"可变"，不是"是不是容器类"。 */
export function indexStateProblem(src) {
  const bad =
    /^(let|var)\s/m.test(src) ||
    /^const\s+[A-Za-z0-9_$]+\s*=\s*(new\s+(Map|Set|WeakMap)\s*\(\s*\)|\[\s*\]|\{\s*\})\s*;?/m.test(src);
  return bad ? "index 持有模块级可变状态" : null;
}
