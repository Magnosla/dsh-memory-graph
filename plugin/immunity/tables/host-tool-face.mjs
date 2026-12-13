// 宿主工具面（2026-12-13 批7b 从 lib 迁到 immunity/tables）：外部依赖契约，运行时不用，与 host-contracts 同类。
import { entryName } from "../../lib/paths.mjs";
export const HOST_TOOL_FACE = Object.freeze([
  {
    tool: "glob",
    hostPackage: "dsh-tool-fs-search",
    args: ["pattern", "path"],
    plugin: { rewrites: true, shell: false, registers: false },
    argsReaders: ["lib/glob-guard.mjs", "lib/guard-args.mjs"],
    contract: "HC-3",
    why: "宿主 fs-search 的目录列举工具；pattern 空通配由 glob-guard 拦，超截断摘要由 REWRITE_FACE 的 glob 条目做。",
  },
  {
    tool: "grep",
    hostPackage: "dsh-tool-fs-search",
    args: ["pattern", "path"],
    plugin: { rewrites: true, shell: false, registers: false },
    argsReaders: [],
    contract: "HC-3",
    why: "同模块注册的搜索工具；结果摘要由 organs/grep-summary 解析宿主渲染文本，参数不由本插件读。",
  },
  {
    tool: "read",
    hostPackage: null,
    args: [],
    plugin: { rewrites: false, shell: false, registers: false },
    argsReaders: [],
    contract: null,
    why: "宿主读工具：write-guard 按名识别读调用（写完再读的时序判据）；参数面由宿主 schema 与守卫各自读，不在此表建模。",
  },
  {
    tool: "write",
    hostPackage: null,
    args: [],
    plugin: { rewrites: false, shell: false, registers: false },
    argsReaders: [],
    contract: null,
    why: "宿主写工具：守卫/后置处理按名识别；参数面不在此表建模（file_path/content 由宿主 schema 与本插件守卫读）。",
  },
  {
    tool: "edit",
    hostPackage: null,
    args: [],
    plugin: { rewrites: false, shell: false, registers: false },
    argsReaders: [],
    contract: null,
    why: "宿主编辑工具：守卫按名识别；参数面不在此表建模（file_path/old_string/new_string 由守卫读）。",
  },
  {
    tool: "plugin_manager",
    hostPackage: null,
    args: [],
    plugin: { rewrites: false, shell: false, registers: false },
    argsReaders: [],
    contract: null,
    why: "宿主插件管理工具：plugin-manager-guard 按名拦 profile 写操作。",
  },
  {
    tool: "pwsh",
    hostPackage: null,
    args: ["command", "workdir", "timeoutMs"],
    plugin: { rewrites: false, shell: true, registers: false },
    argsReaders: ["lib/shell-tools.mjs", "lib/ps-shell.mjs", "lib/ticket-dir.mjs", "tools/ps.mjs", entryName()],
    contract: null,
    why: "宿主旧 shell 入口，与 ps 同参数形状（判据在 lib/shell-tools.mjs）；宿主换名时 shell 判据要一起改。",
  },
  {
    tool: "ps",
    hostPackage: null,
    args: ["command", "workdir", "timeoutMs"],
    plugin: { rewrites: false, shell: true, registers: true },
    argsReaders: ["lib/shell-tools.mjs", "lib/ps-shell.mjs", "lib/ticket-dir.mjs", "tools/ps.mjs", entryName()],
    contract: null,
    why: "本插件注册的 shell 入口（替换宿主 pwsh 的模型入口）：参数校验/执行在 tools/ps.mjs，召回门与 shell 判据按名派生。",
  },
]);

/** 全部宿主工具名（副本）：扫描与文档用。 */
export function hostToolNames() {
  return HOST_TOOL_FACE.map((entry) => entry.tool);
}

/** 按工具名取条目；没有返回 null。 */
export function hostToolOf(name) {
  return HOST_TOOL_FACE.find((entry) => entry.tool === String(name)) ?? null;
}

/** 某个 HC 契约名下的工具名（HC-3 的反向：契约说它管工具，表里必须有条目）。 */
export function hostToolsFor(contractId) {
  return HOST_TOOL_FACE.filter((entry) => entry.contract === contractId).map((entry) => entry.tool);
}
