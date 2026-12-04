// 插件管理守卫（2026-11-25）：agent 一律不许发起会重写 profile patch / 清单的 plugin_manager 操作。
// 背景：一次 set_plugin 曾把 profiles/desktop/cordis.patch.yml 整份重写——注释丢失、
// agent-default-model 条目消失，新会话落回 deepseek-official（API key 路由）报「API 密钥无效」。
// 证据：operations.jsonl 2026-11-25T13:10:10.353Z 的 enable 与 patch 文件 CreationTime 21:10:10 同秒。
// 只拦写操作；list_* 与 set_version_exemption（只写 compatibility.json）放行。
// UI 上的点击不经过工具守卫，拦不住——这是已知边界，A 案（home patch 升层）才覆盖。
import { parseArgs } from "./guard-args.mjs";

const WRITE_ACTIONS = new Set(["set_plugin", "set_bundle", "install_bundle", "remove_bundle"]);

export function createPluginManagerGuard() {
  return function pluginManagerGuard(execution) {
    if (execution?.name !== "plugin_manager") return undefined;
    const args = parseArgs(execution.arguments);
    const action = typeof args?.action === "string" ? args.action : "";
    if (!WRITE_ACTIONS.has(action)) return undefined;
    return `本 profile 禁用 plugin_manager 的写操作（策略，不是故障）。重载插件：改一次 profile patch 的注释即可触发 HMR 重组合；装/卸/改开关请用户重启桌面端或到 UI 操作。list_* 仍可用。`;
  };
}
