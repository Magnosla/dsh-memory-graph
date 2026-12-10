// 工具面：每个工具的名字、是否维护工具、是否要求本回合检索过——唯一出处。
//
// 为什么要有这一层：这些事实原先散在三处手抄清单（index 的注册块、doc-sync 的维护名单、
// recall-gate 的写工具名单），各漏过一次（plugin_reload 2026-11-30 只进了注册块）。
// 现在 index.js 按它注册并在加载时断言「注册集合 = 名单」，doc-sync 按它写手册自动区，
// recall-gate 的门名单由它派生；tools/*.mjs 只负责实现，名字必须与这里一致（guards 静态核对）。
//
// 不拥有：工具的实现与 schema（tools/）、注册动作（index）、门的行为（lib/recall-gate）。
// 依赖：无。纯数据 + 纯函数。
//
// 字段：
//   maintenance    true = 只在 config.maintenance 时注册（省每轮 schema）
//   requiresRecall true = 没检索过记忆就拒（召回门名单由它派生，不再手抄）
// 两条判据不重合：memory_cite 写计数、回顾请求（按钮）写待办标记，但都是「记账动作」，
// 故意 requiresRecall:false；别用"会不会写"来推导这道门。
//
// 2026-12-10（P5）：只导出能力，不导出这张表——消费方按名字要名单时用
// toolFaceNames() / expectedToolNames();别把字段拼进第二份清单。
const TOOL_FACE = [
  { name: "memory_search", maintenance: false, requiresRecall: false },
  { name: "memory_read", maintenance: false, requiresRecall: false },
  { name: "memory_write", maintenance: false, requiresRecall: true },
  { name: "memory_test", maintenance: false, requiresRecall: true },
  { name: "memory_area", maintenance: false, requiresRecall: true },
  { name: "memory_link", maintenance: false, requiresRecall: true },
  { name: "memory_unlink", maintenance: false, requiresRecall: true },
  { name: "memory_cite", maintenance: false, requiresRecall: false },
  { name: "diary_write", maintenance: false, requiresRecall: true },
  // 宿主面 shell 工具（替换宿主 pwsh 的模型入口）。它不是记忆工具，但注册在本插件里，
  // 文档自动区与运行期对账都按这张表走；召回门按名字由 lib/shell-tools.mjs 的
  // SHELL_TOOLS 派发（HOST_GATED），这里不再重复计入。
  { name: "ps", maintenance: false, requiresRecall: false },
  { name: "memory_restore", maintenance: true, requiresRecall: true },
  { name: "memory_set_area", maintenance: true, requiresRecall: true },
  { name: "memory_retitle", maintenance: true, requiresRecall: true },
];

const pick = (predicate) => TOOL_FACE.filter(predicate).map((tool) => tool.name);

/** 全部工具名（副本）：文档自动区与「名单↔实现」对账用。 */
export function toolFaceNames() {
  return TOOL_FACE.map((tool) => tool.name);
}

/** 应注册的工具名：常驻 + （maintenance 为真时）维护工具。index.js 按它核对注册集合。 */
export function expectedToolNames({ maintenance = false } = {}) {
  return TOOL_FACE.filter((tool) => tool.maintenance !== true || maintenance === true).map((tool) => tool.name);
}

/** 常驻工具名（不含维护工具）。 */
export const residentNames = () => pick((tool) => tool.maintenance !== true);

/** 维护工具名（config.maintenance=true 时才注册）。 */
export const maintenanceNames = () => pick((tool) => tool.maintenance === true);

/** 召回门名单：requiresRecall 为真的工具名。宿主自带写工具（write/edit/pwsh）不在这里。 */
export const recallGatedNames = () => pick((tool) => tool.requiresRecall === true);
