// 层规则（2026-12-13 批7b 从 lib/layers.mjs 拆出）：import 白名单、写盘冻结名单、空层、工厂名、ctx 白名单。
// 数据（目录/role/gated/runtime）在 lib/tree.mjs；这里只放验证规则，运行时不得 import。
import { isEntryFile } from "../lib/paths.mjs";
import { LAYERS } from "../lib/tree.mjs";

/** 每层允许 import 的层（规则；根文件不设上限）。 */
const IMPORT_RULES = {
  lib: [],
  domains: ["lib"],
  organs: ["lib", "domains"],
  tools: ["lib", "domains"],
  wire: ["lib"],
  immunity: ["lib"],
};
// R3：lib 只准读。2026-11-25 收口：review-requests / diary-write 搬进 organs/，doc-sync 的写搬进
// sync-docs.mjs，名单只剩 atomic（唯一写实现本身，豁免）。新增写点一律算违规。
// 2026-12-10（P6）：写盘冻结名单只在本文件用，删导出（0 生产消费者）。
// 2026-12-13（批4 ③）：条目升级为「文件 + why」——why 从行注释搬进表内（LIB_WRITER_WHY，数据对象，
// 不是字符串数组），并由 libWriterDrift 做三向对账：文件在盘（no-live）、文件里确实还有写盘调用
// （无过期：豁免不被使用就该删）、每条写 why。只在套件里判，不新增运行期检查。
const LIB_WRITERS = ["lib/atomic.mjs"];

/** 冻结名单每条的理由：它在实现哪个唯一写路径（不是「为什么允许」，而是「为什么它自己必须写」）。 */
const LIB_WRITER_WHY = {
  "lib/atomic.mjs": "写盘的唯一实现：tmp→fsync→rename 三阶段与半截文件防护都在这里；lib 下其余文件必须经它写，所以名单里只有它。",
};

/** 写盘调用判据：libWriteProblems 与 libWriterDrift 都查这一个正则。 */
const WRITE_CALL_RE = /\b(?:writeText|writeTextAtomic|writeFileSync|appendText)\(/g;

/** 冻结名单的条目形状（文件 + why）：消费者别自己再抄一份。 */
export function libWriterEntries() {
  return LIB_WRITERS.map((file) => ({ file, why: LIB_WRITER_WHY[file] ?? "" }));
}

/**
 * 写盘冻结名单的三向对账（纯函数，套件与自检共用）：
 *   noLive  条目文件不在盘上（登记了不存在的写者）；
 *   unused  条目文件里已经没有写盘调用（豁免该删：它不再挡任何东西）；
 *   noWhy   条目缺 why（表内没有理由，等于只留了个名字）。
 * exists 由调用方注入；sources 是 [{ file, src }]；缺该文件的源码按 noLive 记，不静默。
 */
export function libWriterDrift({ entries, sources, exists }) {
  const noLive = [];
  const unused = [];
  const noWhy = [];
  const byFile = new Map((Array.isArray(sources) ? sources : []).map((item) => [item.file, String(item.source ?? item.src ?? "")]));
  for (const entry of Array.isArray(entries) ? entries : []) {
    const file = String(entry?.file ?? "");
    if (file === "") {
      noLive.push("（空条目）");
      continue;
    }
    if (typeof exists === "function" && !exists(file)) {
      noLive.push(file);
      continue;
    }
    if (typeof entry?.why !== "string" || entry.why.trim() === "") noWhy.push(file);
    const source = byFile.get(file);
    if (source === undefined) noLive.push(file);
    else if ((source.match(WRITE_CALL_RE) ?? []).length === 0) unused.push(file);
  }
  return { noLive, unused, noWhy };
}

export function libWriteProblems(files) {
  const problems = [];
  for (const { rel, src } of files) {
    if (rel === "lib/text-io.mjs") continue;
    const calls = (String(src).match(WRITE_CALL_RE) ?? []).length;
    if (calls > 0 && !LIB_WRITERS.includes(rel)) problems.push(`${rel} 有 ${calls} 个写盘调用`);
  }
  return problems;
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
  return (IMPORT_RULES[fromLayer] ?? []).includes(toLayer);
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
