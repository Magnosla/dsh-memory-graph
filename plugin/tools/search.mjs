// 检索域：memory_search。
//
// 从 index.js 搬出（2026-11-14）：参数校验、schema、渲染全在这里；取状态只经器官端口
// （ledger 的写序与守卫、recall 的检索、usage 的召回记账），不持有任何索引。
//
// 契约：createSearchTool({ defineTool, formatResults, ledger, recall, usage }) → 工具定义。
// 依赖：无（不 import index；guards 会查这条）。
import { SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT } from "../lib/limits.mjs";

// 条数只有一个来源（lib/limits.mjs）；schema 文案与执行兜底都取这两个常量。
const DEFAULT_LIMIT = SEARCH_DEFAULT_LIMIT;
const MAX_LIMIT = SEARCH_MAX_LIMIT;

export function createSearchTool({ defineTool, formatResults, ledger, recall, usage }) {
  return defineTool({
    name: "memory_search",
    description:
      "按词法检索跨会话记忆（中文按二字组切分，英文按词）。terms 用于自行扩展同义词、别名、出处名——这一步决定召回质量。只返回摘要与 id，不返回正文；需要细节再用 memory_read。",
    parameters: {
      query: { type: "string", required: true, description: "用户问题的原始表述" },
      terms: { type: "array", items: { type: "string" }, description: "扩展检索词：同义词、别名、人物/作品名、可能的原文字眼。空数组表示无额外检索词。可选；不想用就整个省略，不要传 null" },
      scope: { type: "string", description: "限定作用域，如 global 或 project:文学史；省略则不限定。可选；不想用就整个省略，不要传 null" },
      area: { type: "array", items: { type: "string" }, description: '要查的专项区（["*"] 不限区）。默认只查公共区与未分区；空数组表示不限定区。可选；不想用就整个省略，不要传 null' },
      limit: { type: "integer", description: `返回条数：默认 ${DEFAULT_LIMIT}，上限 ${MAX_LIMIT}。可选；不想用就整个省略，不要传 null` },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: formatResults(value) }],
    },
    async execute(args, port) {
      const sessionId = port?.sessionId;
      return ledger.serial(async () => {
        ledger.requireLoaded();
        // 2026-12-07：与 expand/suggest 同口径——非整数硬拒。原先 2.5 被静默取整，调用方以为参数生效了。
        const requested = args.limit === undefined ? DEFAULT_LIMIT : args.limit;
        if (!Number.isInteger(requested) || requested < 1) {
          throw new Error(`memory_search 的 limit 必须是不小于 1 的整数；收到 ${JSON.stringify(args.limit)}。可选；不想用就整个省略，不要传 null。`);
        }
        const limit = requested;
        if (limit > MAX_LIMIT) {
          throw new Error(`memory_search 的 limit 不能超过 ${MAX_LIMIT}；收到 ${JSON.stringify(args.limit)}。可选；不想用就整个省略，不要传 null。`);
        }
        // area 传成字符串会被静默丢弃 → 只查公共区，「库里没有」是假象。宁可报错。
        if (
          args.area !== undefined &&
          (!Array.isArray(args.area) || args.area.some((id) => typeof id !== "string"))
        ) {
          throw new Error(
            `memory_search 的 area 必须是字符串数组（如 ["文学史"] 或 ["*"]）；收到 ${JSON.stringify(args.area)}。可选；不想用就整个省略，不要传 null。`,
          );
        }
        // terms 同属「传错类型就悄悄换语义」：字符串会被丢成 []，召回变差却没有任何信号。
        if (
          args.terms !== undefined &&
          (!Array.isArray(args.terms) || args.terms.some((x) => typeof x !== "string"))
        ) {
          throw new Error(`memory_search 的 terms 必须是字符串数组；收到 ${JSON.stringify(args.terms)}。可选；不想用就整个省略，不要传 null。`);
        }
        // scope 同属「传错类型就悄悄换语义」：数字/对象会让过滤结果直接为空。
        // 非字符串报错；空串也不再有「省略」含义（见下一条闸）。
        if (args.scope !== undefined && typeof args.scope !== "string") {
          throw new Error(
            `memory_search 的 scope 必须是字符串（如 global 或 project:名）；收到 ${JSON.stringify(args.scope)}。可选；不想用就整个省略，不要传 null。`,
          );
        }
        // 2026-12-12（空值闸对齐）：空串曾被 scopeKeyOf 折成「不限定」，与身份卡的 empty=illegal
        // 相反，也让「传错了」与「不想限定」分不开。可选参数不想用就整个省略该字段。
        if (typeof args.scope === "string" && args.scope.trim().length === 0) {
          throw new Error(
            'memory_search 的 scope 不能为空字符串；收到 ""。scope 是可选参数：不想限定就整个省略该字段（省略 = 不限定）。',
          );
        }
        // query 必填：空串原本会静默走完——返回"有 N 条可见候选，但相关度都低于 0.15"，
        // 还被记成一次召回。没有 query 的检索不是检索，缺了就报错。
        if (typeof args.query !== "string" || args.query.trim().length === 0) {
          throw new Error("memory_search 的 query 必填（非空字符串）。");
        }
        const scopeFilter = args.scope;
        const out = recall.search({
          query: args.query,
          terms: Array.isArray(args.terms) ? args.terms.map(String) : [],
          scope: scopeFilter,
          area: args.area,
          limit,
        });
        if (out.searched && sessionId !== undefined) {
          usage.recordRecall(sessionId, out.results.map((item) => item.id));
        }
        return {
          results: out.results,
          empty: out.empty,
          hiddenMatches: out.hiddenMatches ?? 0,
          hiddenMatchAreas: out.hiddenMatchAreas ?? [],
          areaRequested: out.areaRequested === true,
          ...(out.hint === undefined ? {} : { hint: out.hint }),
        };
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Search memory",
      kind: "other",
      rawInput: args,
    }),
  });
}
