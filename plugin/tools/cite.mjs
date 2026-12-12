// 引用申报：memory_cite。
//
// 文本重合不算引用（2026-11-14 实测 467 条里 461 条是两个常用字的巧合）。
// 唯一知道"这句话是从哪条记忆长出来的"的是写这句话的人——所以由我显式申报。
// 2026-12-03 改口径：ids 是**本回合的完整引用集合**，每次调用覆盖上一次；删掉上一条＝放弃引用。
// 引用与 miss 都在回合末按最终集合结算：某个检索里若没有任何 id 入选，整池不判；否则
// 入选的 +cite、读过的照旧、其余 +miss。空数组＝本回合不主张（不记 miss）。
// 只存计数，不存理由；不写任何事件。
import { isMemoryId } from "../lib/graph-check.mjs";
import { flat } from "../lib/format.mjs";

export function createCiteTool({ defineTool, usage }) {
  return defineTool({
    name: "memory_cite",
    description:
      "申报本回合真正用到的记忆。ids 传本回合的**完整引用集合**（覆盖上一次）：删掉上一条＝放弃引用；传空数组＝本回合不主张任何引用（不记 miss）。引用与 miss 都在回合末结算；可申报的 id 必须在本回合召回或读过",
    parameters: {
      ids: { type: "array", items: { type: "string" }, required: true, description: "本回合真正影响过回答的记忆 id（完整集合，不是增量）；可以为空数组" },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text:
            value.cited === 0
              ? `当前引用集合为空（本回合不主张任何引用）。${value.pending > 0 ? `还有 ${value.pending} 次检索未引用。` : ""}`
              : `当前引用集合：${(value.ids ?? []).map(flat).join("、")}（${value.cited} 条；回合末结算）。${value.pending > 0 ? `还有 ${value.pending} 次检索未引用。` : ""}`,
        },
      ],
    },
    async execute(args, port) {
      if (!Array.isArray(args.ids) || args.ids.some((id) => typeof id !== "string")) {
        throw new Error(`memory_cite 的 ids 必须是字符串数组；收到 ${JSON.stringify(args.ids)}。`);
      }
      // 只收记忆 id 的形状（2026-12-02）：把 key 当 id 传时，错误会变成「不在本回合召回里」，
      // 把人引去重查而不是去改参数。
      const notIds = args.ids.filter((id) => !isMemoryId(id));
      if (notIds.length > 0) {
        throw new Error(`memory_cite 的 ids 只能是记忆 id（m_+uuid）；这些不像：${notIds.map(flat).join("、")}。`);
      }
      return usage.cite({ sessionId: port?.sessionId, ids: args.ids });
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Cite memory",
      kind: "other",
      rawInput: args,
    }),
  });
}
