// relations 工具面：四个工具把入参与渲染留在这里，逻辑全部交给关系域（domains/relations.mjs）。
//
// 拥有：schema、execute 的形状校验入口（required 不是运行时保证，域里还会逐项再查）、渲染。
// 不拥有：关系语义、扇出收集、死纤维遍历（域）、节点表（ledger，由 index 注入域）。
// 依赖：lib/links 的类型枚举、注入的 relations 端口。
import { LINK_TYPES } from "../lib/links.mjs";
import { flat } from "../lib/format.mjs";
import {
  EXPAND_DEPTH_DEFAULT,
  EXPAND_DEPTH_MAX,
  EXPAND_LIMIT_DEFAULT,
  EXPAND_LIMIT_MAX,
  SUGGEST_LIMIT_DEFAULT,
  SUGGEST_LIMIT_MAX,
} from "../lib/limits.mjs";

export function createRelationTools({ defineTool, formatExpand, relations }) {
  const link = defineTool({
    name: "memory_link",
    description:
      "在两段或多段记忆之间建有向关系：from --type--> targets 里每一个。类型 supports（from 支持 to）/ contradicts（from 反证 to）/ derived_from（from 由 to 推出）/ related_to（相关，无方向语义）。targets 是数组——只连一条也要传数组；一次可扇出到多条。逐条校验：不存在的、连自己、已被取代或已归档的会被跳过并列在返回里，不影响其余。同一关系重复建立幂等。supersedes 不要手工连，它由 memory_write 自动产生。",
    parameters: {
      from: { type: "string", required: true, description: "起点 id。" },
      targets: {
        type: "array",
        items: { type: "string" },
        required: true,
        description: "终点 id 数组；只连一条就传一个元素的数组。",
      },
      type: { type: "string", enum: LINK_TYPES, required: true, description: "关系类型。" },
      note: {
        type: "string",
        // 非必填（2026-12-02）：描述承诺「已存在的边重连不必再写」，schema 标 required 就让这句
        // 承诺永远不可达。真正的要求在领域里——新建边缺 note 会被拒（domains/relations.mjs）。
        required: false,
        description: "一句话写明凭什么连（证据、推理或出处）。新建边必填；已存在的边重连不必再写。",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        const lines = [`从 ${value.from} --${value.type}-->：`];
        if ((value.linked ?? []).length > 0) {
          lines.push(`新连 ${value.linked.length} 条（${value.linked.join("、")}）`);
        }
        if ((value.noted ?? []).length > 0) {
          lines.push(`补上说明 ${value.noted.length} 条（${value.noted.join("、")}）`);
        }
        if ((value.existed ?? []).length > 0) {
          lines.push(`已存在 ${value.existed.length} 条（${value.existed.join("、")}）`);
        }
        if ((value.rejected ?? []).length > 0) {
          lines.push(
            `跳过 ${value.rejected.length} 条：${value.rejected.map((r) => `${r.id}（${r.reason}）`).join("、")}`,
          );
        }
        return [{ type: "text", text: lines.join("\n") }];
      },
    },
    async execute(args) {
      return relations.link(args);
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Link memory",
      kind: "other",
      rawInput: args,
    }),
  });

  // 发现机制：没有它，边只会在"我恰好想起两个 id 有关系"时才长出来。
  const suggest = defineTool({
    name: "memory_suggest",
    description:
      "给一条记忆找「像它、但还没连」的候选：按共享词与标签的加权 Jaccard 相似度排序，排除自己、已连（任一方向、任意知识关系）与非 active 的块。用来发现该连的边——挑中了再用 memory_link 连上。不替你做决定：候选只是候选。",
    parameters: {
      id: { type: "string", required: true, description: "起点 id。" },
      limit: { type: "integer", description: `返回条数：默认 ${SUGGEST_LIMIT_DEFAULT}，上限 ${SUGGEST_LIMIT_MAX}。` },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        const rows = value.suggestions ?? [];
        if (rows.length === 0) {
          return [
            {
              type: "text",
              text: `「${flat(value.node.key)}」没有未连的相似节点（扫描了 ${value.scanned} 条 active）。要么这一带还空，要么它和别处确实没关系。`,
            },
          ];
        }
        const lines = rows.map(
          (item, index) =>
            `${index + 1}. [${flat(item.kind)}] ${flat(item.key)}  (id=${flat(item.id)} 相似度=${Number(item.score).toFixed(3)})\n   ${flat(item.summary)}`,
        );
        return [
          {
            type: "text",
            text: `「${flat(value.node.key)}」(id=${flat(value.node.id)}) 的未连候选，扫描 ${value.scanned} 条 active：\n${lines.join("\n")}\n\n要连就用 memory_link（targets 传数组）。`,
          },
        ];
      },
    },
    async execute(args) {
      return relations.suggest(args);
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Suggest memory links",
      kind: "other",
      rawInput: args,
    }),
  });

  const unlink = defineTool({
    name: "memory_unlink",
    description:
      "撤掉一条连错的关系（from --type--> to）。关系错了不会自己消失，会跟着每次 memory_expand 一起被读到，所以错的要撤。撤不存在的关系是无操作。",
    parameters: {
      from: { type: "string", required: true, description: "起点 id。" },
      to: { type: "string", required: true, description: "终点 id。" },
      type: { type: "string", required: true, enum: LINK_TYPES, description: "要撤的关系类型。" },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text: value.removed
            ? `已撤：${value.from} --${value.type}--> ${value.to}`
            : `本来就没有这条关系：${value.from} --${value.type}--> ${value.to}`,
        },
      ],
    },
    async execute(args) {
      return relations.unlink(args);
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Unlink memory",
      kind: "other",
      rawInput: args,
    }),
  });

  const expand = defineTool({
    name: "memory_expand",
    description:
      `沿关系扩展：从一条记忆出发，按层读取它的关联节点（默认 ${EXPAND_DEPTH_DEFAULT} 层，最多 ${EXPAND_DEPTH_MAX} 层），同一层内按「反证 > 支持 > 推导 > 相关」排序，最多返回 limit 条（默认 ${EXPAND_LIMIT_DEFAULT}，上限 ${EXPAND_LIMIT_MAX}）。出边入边都算。不按分区过滤——你已点明是哪条记忆，就把它的关系全给你。`,
    parameters: {
      id: { type: "string", required: true, description: "起点 id。" },
      depth: { type: "integer", description: `扩展层数：默认 ${EXPAND_DEPTH_DEFAULT}，最多 ${EXPAND_DEPTH_MAX}。` },
      limit: { type: "integer", description: `返回节点上限：默认 ${EXPAND_LIMIT_DEFAULT}，最多 ${EXPAND_LIMIT_MAX}。` },
      types: {
        type: "array",
        items: { type: "string" },
        description: `只要这些关系类型，如 ["contradicts"]；可用 ${LINK_TYPES.join(" | ")}。`,
      },
      includeDead: {
        type: "boolean",
        description: "另一端已归档的死纤维是否也走（默认不走；走了会标 (断)）。",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: formatExpand(value) }],
    },
    async execute(args) {
      // 整数/布尔不再夹取回落（2026-12-02）：`depth:"abc"` 以前静默变 1，调用方以为参数生效了。
      if (args.depth !== undefined && (!Number.isInteger(args.depth) || args.depth < 1 || args.depth > EXPAND_DEPTH_MAX)) {
        throw new Error(
          `memory_expand 的 depth 只能是 ${EXPAND_DEPTH_DEFAULT} 或 ${EXPAND_DEPTH_MAX}；收到 ${JSON.stringify(args.depth)}。`,
        );
      }
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > EXPAND_LIMIT_MAX)) {
        throw new Error(
          `memory_expand 的 limit 必须是 1..${EXPAND_LIMIT_MAX} 的整数；收到 ${JSON.stringify(args.limit)}。`,
        );
      }
      if (args.includeDead !== undefined && typeof args.includeDead !== "boolean") {
        throw new Error(`memory_expand 的 includeDead 必须是布尔；收到 ${JSON.stringify(args.includeDead)}。`);
      }
      if (args.types !== undefined && (!Array.isArray(args.types) || args.types.some((x) => typeof x !== "string"))) {
        throw new Error(`memory_expand 的 types 必须是字符串数组；收到 ${JSON.stringify(args.types)}。`);
      }
      return relations.expand(args);
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Expand memory",
      kind: "other",
      rawInput: args,
    }),
  });

  return [link, suggest, unlink, expand];
}
