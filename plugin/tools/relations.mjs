// relations 工具面：两个工具把入参与渲染留在这里，逻辑全部交给关系域（domains/relations.mjs）。
//
// 拥有：schema、execute 的形状校验入口（required 不是运行时保证，域里还会逐项再查）、渲染。
// 不拥有：关系语义、扇出收集（域）、节点表（ledger，由 index 注入域）。
// 依赖：lib/links 的类型枚举、注入的 relations 端口、lib/format 的 flat（渲染折叠换行）。
import { linkTypes } from "../lib/links.mjs";
import { flat } from "../lib/format.mjs";

export function createRelationTools({ defineTool, relations }) {
  const link = defineTool({
    name: "memory_link",
    description:
      "在两段或多段记忆之间建有向关系：from --type--> targets 里每一个。类型 supports（from 支持 to）/ contradicts（from 反证 to）/ derived_from（from 由 to 推出）/ related_to（相关，无方向语义）。逐条校验：不存在的、连自己、已被取代或已归档的会被跳过并列在返回里；同一关系重复建立幂等。supersedes 不要手工连，它由 memory_write 自动产生。",
    parameters: {
      from: { type: "string", required: true, description: "起点 id" },
      targets: { type: "array", items: { type: "string" }, required: true, description: "终点 id 数组；只连一条也传数组" },
      type: { type: "string", required: true, enum: linkTypes(), description: "关系类型" },
      note: {
        type: "string",
        // 非必填（2026-12-02）：描述承诺「已存在的边重连不必再写」，schema 标 required 就让这句
        // 承诺永远不可达。真正的要求在领域里——新建边缺 note 会被拒（domains/relations.mjs）。
        required: false,
        description: "一句话写明凭什么连（证据、推理或出处）。新建边必填；已存在的边重连不必再写。可选；不想用就整个省略，不要传 null",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        const lines = [`从 ${value.from} --${value.type}-->：`];
        if ((value.linked ?? []).length > 0) {
          lines.push(`新连 ${value.linked.length} 条（${value.linked.map(flat).join("、")}）`);
        }
        if ((value.noted ?? []).length > 0) {
          lines.push(`补上说明 ${value.noted.length} 条（${value.noted.map(flat).join("、")}）`);
        }
        if ((value.updated ?? []).length > 0) {
          lines.push(`更新说明 ${value.updated.length} 条（${value.updated.map(flat).join("、")}）`);
        }
        if ((value.existed ?? []).length > 0) {
          lines.push(`已存在 ${value.existed.length} 条（${value.existed.map(flat).join("、")}）`);
        }
        if ((value.rejected ?? []).length > 0) {
          lines.push(
            `跳过 ${value.rejected.length} 条：${value.rejected.map((r) => `${flat(r?.id)}（${flat(r?.reason)}）`).join("、")}`,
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

  const unlink = defineTool({
    name: "memory_unlink",
    description:
      "撤掉一条连错的关系（from --type--> to）；错的边会持续出现在读取与检索结果里。撤不存在的关系是无操作",
    parameters: {
      from: { type: "string", required: true, description: "起点 id" },
      to: { type: "string", required: true, description: "终点 id" },
      type: { type: "string", required: true, enum: linkTypes() },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text: value.removed
            ? `已撤：${flat(value.from)} --${flat(value.type)}--> ${flat(value.to)}`
            : `本来就没有这条关系：${flat(value.from)} --${flat(value.type)}--> ${flat(value.to)}`,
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

  return [link, unlink];
}
