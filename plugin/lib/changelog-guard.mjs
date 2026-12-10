// 变更记录守卫：`write` 一律拒；`edit` 只在**日期行增删**时拒（改错别字、补正文放行）。
//
// 为什么：插入点位由 marker + 日期比较算出（lib/changelog.mjs:insertRow），CLI 顺带校验
// 日期不倒序、版本不重复、表格形状；手改新行这三样全绕过——2026-11-22 我就把两行粘成了一行。
// 逃生阀：环境变量 CHANGELOG_MANUAL=1 时全放行（真要手工重排历史时用，用完就关）。
// 依赖：node:fs、node:path、lib/changelog.mjs、lib/guard-args.mjs。
// 契约：createChangelogGuard({ changelogPath }) → guard(execution) → 拒绝话术或 undefined。
import { resolve } from "node:path";
import { isDateRow } from "./changelog.mjs";
import { readText } from "./text-io.mjs";
import { parseArgs, pathArg } from "./guard-args.mjs";
import { WORKSPACE_ROOT_MISSING, pathKey, resolveTarget, workspaceRootProvider } from "./guard-path.mjs";

/** 消费者声明：根由组合根注入（data 边，见 lib/contracts.mjs）。 */
export const NEEDS = [{ id: "workspace.root", key: "workspaceRoot", shape: "abs-path/v1" }];

const DENY =
  "变更记录只经 CLI 追加：node changelog.mjs --version X.Y.Z --notes \"一句话\"。" +
  "手改会绕过 marker 定位、日期不倒序与表格形状这三道校验（要手工重排历史就设 CHANGELOG_MANUAL=1）。";

const rowCount = (text) => text.split(/\r?\n/).filter(isDateRow).length;

export function createChangelogGuard({ changelogPath, workspaceRoot = "", read = readText }) {
  if (workspaceRoot === "") {
    throw new Error("createChangelogGuard 需要 workspaceRoot：根由组合根注入（organs/guards）。");
  }
  // 2026-12-09（HS-6）：每次调用现取宿主工作区根，不在构造期锁值、不推插件树。
  const root = workspaceRootProvider(workspaceRoot);
  const target = resolve(changelogPath);
  return function changelogGuard(execution) {
    if (execution?.name !== "edit" && execution?.name !== "write") return undefined;
    const args = parseArgs(execution.arguments);
    const raw = pathArg(args);
    if (raw.trim() === "") return undefined;
    // 相对路径按工作区根解析（宿主口径；2026-12-10 / M-01：＝会话目录 get(session)）。
    // 之前只认绝对路径，写法一换整层跳过。
    const abs = resolveTarget(raw, { workspaceRoot: root(execution) });
    if (abs === null) return WORKSPACE_ROOT_MISSING; // 相对路径且服务缺失：fail-closed
    if (pathKey(abs) !== pathKey(target)) return undefined;
    if (process.env.CHANGELOG_MANUAL === "1") return undefined;
    if (execution.name === "write") return DENY;
    const oldString = typeof args.old_string === "string" ? args.old_string : "";
    const newString = typeof args.new_string === "string" ? args.new_string : "";
    if (oldString === "") return undefined;
    let current;
    try {
      current = read(target);
    } catch {
      return undefined; // 读不到就当没有这个文件，交给工具自己报错
    }
    const next = current.split(oldString).join(newString);
    if (next === current) return undefined;
    // 只拦「日期行数量变了」：改字、修标点、补正文都放行，否则日常只能去找绕过路径。
    return rowCount(next) === rowCount(current) ? undefined : DENY;
  };
}
