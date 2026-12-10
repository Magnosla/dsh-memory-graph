// 文档守卫：`edit` / `write` 覆盖顶层文档之前，重算一遍文档策略。
//
// 只拦**错误**（标签行、日期、勾选、「开放」标题）；行数超限是警告，放行，仍由 gate 打。
// 变更记录不再是整份早退（M-15，2026-12-10）：它照走 checkDocs，标签行照样拦；
// 只豁免行数上限与引用检查（历史行是事实，判据在 lib/paths.mjs 的 isChangelog）。
// 依赖：node:fs、node:path、lib/guard-args.mjs、lib/guard-path.mjs、lib/text-io.mjs、
//       lib/doc-policy.mjs、lib/doc-refs.mjs、lib/paths.mjs。
// 契约：createDocGuard({ docsDir, docCode?, workspaceRoot }) → guard(execution) → 拒绝话术或 undefined。
// workspaceRoot 可传字符串或 (execution) => string（组合根按执行把 session 交给取值器）。
// 相对 file_path 按 workspaceRoot（宿主 workingDirectory 服务给的值；取不到就 fail-closed）解析，
// 与宿主的 edit/write 同基准。

import { existsSync } from "./fs-kernel.mjs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs, pathArg } from "./guard-args.mjs";
import { readText } from "./text-io.mjs";
import { checkDocs, collectDocs } from "./doc-policy.mjs";
import { checkRefs } from "./doc-refs.mjs";
import { WORKSPACE_ROOT_MISSING, pathKey, posixPath, resolveTarget, workspaceRootProvider } from "./guard-path.mjs";
import { isMemoryDoc } from "./docs-backup.mjs";
import { isChangelog } from "./paths.mjs";

/** 消费者声明：根由组合根注入（data 边，见 lib/contracts.mjs）。 */
export const NEEDS = [{ id: "workspace.root", key: "workspaceRoot", shape: "abs-path/v1" }];

export function createDocGuard({ docsDir, docCode = () => [], workspaceRoot = "", exists = existsSync, read = readText } = {}) {
  const dir = resolve(docsDir);
  // 相对路径按工作区根解析（宿主口径）；归一在 lib/guard-path.mjs，六处守卫共用。
  // 2026-12-09（HS-6）：取值器每次调用现取宿主服务，不在构造期锁值、不推插件树。
  if (workspaceRoot === "") {
    throw new Error("createDocGuard 需要 workspaceRoot：根由组合根注入（organs/guards）。");
  }
  const root = workspaceRootProvider(workspaceRoot);
  return function docGuard(execution) {
    if (execution?.name !== "write" && execution?.name !== "edit") return undefined;
    const args = parseArgs(execution.arguments);
    const raw = pathArg(args);
    if (raw.trim() === "") return undefined;
    const target = resolveTarget(raw, { workspaceRoot: root(execution) });
    if (target === null) return WORKSPACE_ROOT_MISSING; // 相对路径且服务缺失：fail-closed
    // 「归我管」与 docs-backup 共用同一个谓词（2026-12-02）：两份定义各写一遍时会漂。
    if (!isMemoryDoc(dir, target)) return undefined;

    let text;
    if (execution.name === "write") {
      if (typeof args.content !== "string") return undefined;
      text = args.content;
    } else {
      if (!exists(target)) return undefined;
      let current;
      try {
        current = read(target);
      } catch (error) {
        // 2026-12-08（P6）：读不到当前内容时**不再静默放行**。其余守卫同类失败都是拒绝；
        // 这里 fail-open 等于「读不了就随便改」，而读不了最常见的原因正是编码坏/被占用。
        return `读不到当前内容（${String(error?.message ?? error).slice(0, 120)}），不替你改：${target}。先确认可读，或改用 node 脚本改。`;
      }
      const oldString = typeof args.old_string === "string" ? args.old_string : "";
      const newString = typeof args.new_string === "string" ? args.new_string : "";
      if (oldString === "") return undefined;
      const at = current.indexOf(oldString);
      if (at < 0) return undefined; // 工具会自己报「找不到」
      if (!args.replace_all && current.indexOf(oldString, at + oldString.length) >= 0) return undefined;
      text = args.replace_all
        ? current.split(oldString).join(newString)
        : current.slice(0, at) + newString + current.slice(at + oldString.length);
    }

    // E-11（2026-12-05）：用相对路径定位这一份，而不是 basename——嵌套文档同名时
    // 原来的 `entry.rel === name` 永远不成立，新文本没进检查。
    const rel = posixPath(relative(dir, target));
    const { errors } = checkDocs([{ rel, text }]);
    // M-15：变更记录也走 checkDocs（标签行拦），但引用检查跳过——历史行的旧节号是事实。
    let refProblems = [];
    if (!isChangelog(rel)) {
      const docs = collectDocs(dir);
      const entries = docs.some((entry) => entry.rel === rel)
        ? docs.map((entry) => (entry.rel === rel ? { rel, text } : entry))
        : [...docs, { rel, text }];
      refProblems = checkRefs([...entries, ...docCode()]);
    }
    const problems = [...errors, ...refProblems];
    return problems.length > 0 ? `文档策略拒绝写入：${problems.join("；")}` : undefined;
  };
}
