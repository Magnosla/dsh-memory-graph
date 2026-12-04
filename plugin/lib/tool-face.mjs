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
// 两条判据不重合：memory_cite 写计数、memory_review 写待办标记，但都是「记账动作/按钮等价物」，
// 故意 requiresRecall:false；别用"会不会写"来推导这道门。
export const TOOL_FACE = [
  { name: "memory_search", maintenance: false, requiresRecall: false },
  { name: "memory_read", maintenance: false, requiresRecall: false },
  { name: "memory_write", maintenance: false, requiresRecall: true },
  { name: "memory_test", maintenance: false, requiresRecall: true },
  { name: "memory_area", maintenance: false, requiresRecall: true },
  { name: "memory_link", maintenance: false, requiresRecall: true },
  { name: "memory_unlink", maintenance: false, requiresRecall: true },
  { name: "memory_suggest", maintenance: false, requiresRecall: false },
  { name: "memory_expand", maintenance: false, requiresRecall: false },
  { name: "memory_cite", maintenance: false, requiresRecall: false },
  { name: "memory_review", maintenance: false, requiresRecall: false },
  { name: "diary_write", maintenance: false, requiresRecall: true },
  { name: "memory_restore", maintenance: true, requiresRecall: true },
  { name: "memory_set_area", maintenance: true, requiresRecall: true },
  { name: "memory_retitle", maintenance: true, requiresRecall: true },
  // 2026-12-04：权威区按需读的唯一通道，必须常驻——注入里那句「先调 memory_authority」不能指向不存在的工具。
  { name: "memory_authority", maintenance: false, requiresRecall: false },
];

const pick = (predicate) => TOOL_FACE.filter(predicate).map((tool) => tool.name);

/** 常驻工具名（不含维护工具）。 */
export const residentNames = () => pick((tool) => tool.maintenance !== true);

/** 维护工具名（config.maintenance=true 时才注册）。 */
export const maintenanceNames = () => pick((tool) => tool.maintenance === true);

/** 召回门名单：requiresRecall 为真的工具名。宿主自带写工具（write/edit/pwsh）不在这里。 */
export const recallGatedNames = () => pick((tool) => tool.requiresRecall === true);
