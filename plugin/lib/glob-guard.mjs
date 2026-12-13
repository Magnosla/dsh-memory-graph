// glob pattern 守卫（执行前）：pattern 里没有任何字面量、又没给显式 path 时拒绝。
//
// 为什么：`*` / `**/*` / `*.*` 这类 pattern 会把全树列一遍；宿主 glob 超 100 条就截断并落盘，
// 模型只拿到一份截断列表——信息密度最低的那种调用。收窄到目录或类型（`src/**`、
// `**/*.test.md`）几乎总能表达同样的意图。
//
// 判据：去掉 `*`、`/`、`\` 之后，剩下的字符里没有字母/数字（Unicode：[\p{L}\p{N}]，
// 所以中文文件名也算字面量）。
//   - 拦：`*`、`**/*`、`**/**`、`*.*`、`**/*.*`
//   - 放：`*.md`、`**/*.md`、`**/*.test.md`、`src/**`、`**/.env*`、`**/test*`、`**/*.{js,ts}`、`**/记忆*`
// 显式给 path 一律放行，但空串不算显式：`glob("*", path: "src")` 是「看这个目录」，合法。
//
// 宿主契约：immunity/tables/host-contracts.mjs#HC-3（工具名 glob 与参数名 pattern/path 是宿主的；
// 宿主改名或改参数名时守卫会静默不生效，台账要一起改）。
//
// 不拥有：参数解析（lib/guard-args.mjs）、注册与顺序（lib/guard-face.mjs + organs/guards.mjs）。
// 依赖：同层 guard-args；不读盘、不碰宿主。
import { parseArgs } from "./guard-args.mjs";

const HINT =
  "glob 的 pattern 不能只有通配符（会列全树；超 100 条时也只给截断列表）。收窄到目录或类型：src/**、**/*.test.md，或用 path 参数。";

/** pattern 里有没有字面量：去掉通配符与分隔符后还剩字母/数字（Unicode，中文也算）。 */
export function hasLiteral(pattern) {
  return /[\p{L}\p{N}]/u.test(String(pattern ?? "").replace(/[*\\/]/g, ""));
}

/**
 * 这次 glob 调用该不该拦：非空显式 path 一律放行；pattern 缺失/非字符串交给宿主报错（放行）。
 * `path: ""` 不算显式——空串等于没指定目录，仍按 pattern 判。
 * 写成单个 return：多出口会被 decl 扫描成 return-false 边界，要额外登记。
 * @param {object} args execution.arguments 解析后的对象
 */
export function blocksGlob(args) {
  const object = args !== null && typeof args === "object";
  const pathGiven = object && typeof args.path === "string" && args.path.trim() !== "";
  const patternGiven = object && typeof args.pattern === "string";
  return object && !pathGiven && patternGiven && !hasLiteral(args.pattern);
}

/** 守卫工厂（无模块级状态）：返回 undefined 放行，返回字符串即拒绝理由。 */
export function createGlobGuard() {
  return function globGuard(execution) {
    if (execution?.name !== "glob") return undefined;
    const args = parseArgs(execution?.arguments);
    if (args === undefined) return undefined;
    return blocksGlob(args) ? HINT : undefined;
  };
}
