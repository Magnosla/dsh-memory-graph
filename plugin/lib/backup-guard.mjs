// 备份守卫：改插件树之前，没有"这一轮已备份"的标记就当场拍一张快照。
// 标记由 snapshot 写、gate 成功时清；它表示"这一轮已备份"。
//
// 范围只到插件树：数据有账本的原子 .bak，文档有 .backups 的增量副本，
// 两者各有自己的守卫。把范围写成整个"记忆系统"，会让改文档时拍一张
// 不含被改文件的插件批次——那种"备份"回滚不了任何东西。
import { resolve } from "node:path";
import { parseArgs } from "./guard-args.mjs";
import { isUnder, resolveTarget, workspaceRootOf } from "./guard-path.mjs";
import { markerExists } from "./state-read.mjs";

export function createBackupGuard({
  markerPath,
  pluginDir = "",
  backupsDir = "",
  snapshotFn = null,
}) {
  const root = pluginDir === "" ? "" : resolve(pluginDir);
  // 相对路径按工作区根解析（与宿主的 edit/write 同一基准）。
  // 插件树固定在 <workspace>\_AI协作区\记忆系统\plugin（往上是三层，不是两层——
  // `PLUGIN_DIR/../..` 是 `_AI协作区`，拿它当工作区根会把相对路径解析到不存在的兄弟目录）。
  // 归一实现在 lib/guard-path.mjs：五处守卫共用一份，避免各自拼基准。
  const workspaceRoot = workspaceRootOf(pluginDir);

  const targetOf = (raw) => resolveTarget(raw, { workspaceRoot });

  // 「在树内」只有一处实现（lib/guard-path.mjs 的 isUnder）。
  function inside(target) {
    return target !== null && isUnder(root, target);
  }

  return function backupGuard(execution) {
    if (execution?.name !== "edit" && execution?.name !== "write") return undefined;
    const args = parseArgs(execution.arguments);
    if (args === undefined) return undefined;
    const raw = typeof args.file_path === "string" ? args.file_path : "";
    if (raw.trim() === "") return undefined;
    const target = targetOf(raw);
    if (!inside(target)) return undefined;
    if (markerExists(markerPath)) return undefined;
    // fail-closed：快照失败就不放行。备份没做成还写下去，是这次改动最坏的结局。
    try {
      if (typeof snapshotFn !== "function") throw new Error("没有注入快照实现；运行时不许自己拍快照（B 案）");
      snapshotFn({ pluginDir: root, backupsDir });
    } catch (error) {
      return `改插件前自动快照失败：${error?.message ?? error}。本次未写入。`;
    }
    return undefined;
  };
}
