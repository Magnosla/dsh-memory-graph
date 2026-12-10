// 召回门：本回合没检索过，不许动**会改状态**的工具——
// write / edit / shell 类工具（pwsh、ps），memory_* 的写工具，以及 diary_write。
//
// 为什么做成守卫而不是协议文字：协议是"我会不会做"，守卫是"做不做得到"。
// 用户原话（2026-11-21）："一个人不可能不去检索自己脑子里的东西，就开始大摇大摆地说出一堆东西"。
// 但把读也拦上，纯查文件的小任务要多绕一次检索；用户 2026-11-21 定：门只拦写。
// 写记忆、写日记同样算写——用户 2026-11-21："没读就写，是不可以的"。代价是
// "读了不搜就回答"不再被工具面挡住——那属于文本纪律，不归这台门管。
//
// 边界（故意留的）：
//   - 只拦默认列表里的写类工具；read / glob / grep 等纯读一律放行，新增工具默认也不拦；
//   - memory_cite 放行：它是记账动作，且它本来就要求先召回（usage.cite 会校验池子）；
//   - 拿不到会话 id 时不拦：宁可漏拦一次，也不因为拿不到上下文把工具全锁死；
//   - 冒充不了：要过门必须真调 memory_search，参数由调用方自己填——插件不替他填。
//
// 这台门不判断"搜得好不好"，只判断"搜没搜"。搜得敷衍由人看调用记录发现（用户 2026-11-21 明确接受）。
//
// 名单：hostGatedNames() 是**工具名集合**（门只看名字，不看参数形状）；宿主三件手写，其中 shell 类
// 工具的名字从 lib/shell-tools.mjs 派生——pwsh 隐身、ps 上线时不用回来改这里。
// **插件自己的工具由 lib/tool-face.mjs 的 requiresRecall 派生**，不在这里手抄。
// 历史决定写成数据而不是漏项：memory_cite（记账）是 requiresRecall:false；
// 回顾请求 2026-12-09 起只由输入框下方的按钮登记（工具下线）；plugin_reload 自 2026-11-30 起进门。
import { shellToolNames } from "./shell-tools.mjs";
import { recallGatedNames } from "./tool-face.mjs";
import { sessionIdOf } from "./host-text.mjs";

/** 宿主侧手写 + shell 类的门名单（工具名）。2026-12-10（P6）：只导出能力。 */
export function hostGatedNames() {
  return ["write", "edit", ...shellToolNames()];
}

export const DEFAULT_GATED = [...hostGatedNames(), ...recallGatedNames()];

export const SUBAGENT_TOOLS = ["subagent", "subagent_fork"];

export function createRecallGate({ usage, gated = DEFAULT_GATED, review = null, subagentTools = SUBAGENT_TOOLS } = {}) {
  const gatedNames = new Set(gated);
  const startsSubagent = new Set(subagentTools);
  return function recallGate(execution) {
    const name = String(execution?.name ?? "").trim();
    if (name === "") return undefined;
    const sessionId = sessionIdOf(execution?.agent);
    // 启动子代理即算完成（用户 2026-11-22 定的判据）：清账后再放行这次调用。
    if (review !== null && startsSubagent.has(name)) {
      try {
        review.clear(sessionId);
      } catch {
        // 清账失败不能反向把人锁死。
      }
      return undefined;
    }
    if (!gatedNames.has(name)) return undefined;
    // 有些调用（维护命令）没有 agent：不拦，见文件头「边界」。
    if (sessionId === "") return undefined;
    let state;
    try {
      state = usage.stats(sessionId);
    } catch {
      return undefined; // 记账器官异常时不能把人锁死
    }
    if (state?.hasTurn !== true) {
      // 用「查」而不是「回顾」：后者已被用户点的「回顾」按钮占用（2026-12-02 撞名）。
      return `本回合还没查过。${name} 会改状态——先查一下你正要做的这件事（不是当前话题）：做过吗、结论如何？memory_search 的 query 写这件事，terms 扩同义词。查不到相关不必硬引。`;
    }
    if (review !== null) {
      let waiting;
      try {
        waiting = review.pending(sessionId);
      } catch {
        waiting = undefined;
      }
      if (waiting !== undefined) {
        return `有一条待回顾的请求（${waiting.ts}）：先用 subagent 或 subagent_fork 启动回顾子代理，再用 ${name}。`;
      }
    }
    return undefined;
  };
}
