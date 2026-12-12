// 写入域：memory_write。
//
// 从 index.js 搬出（2026-11-14）：schema、形状校验、渲染、候选组合在这里；业务校验与
// 节点构造在 domains/intake.mjs，记账在 usage，候选在同器官的 near。
//
// 契约：createWriteTool({ defineTool, ledger, write, usage, nearOf }) → 工具定义。
// 依赖：lib/format.mjs、lib/node-tables.mjs（KINDS / PROVENANCES / REVISIONS 单源；不 import index）。
import { flat } from "../lib/format.mjs";
import { oneLineProblems } from "../lib/field-rules.mjs";
import { nodeKinds, PROVENANCES, REVISIONS } from "../lib/node-tables.mjs";

const KINDS = nodeKinds();

export function createWriteTool({ defineTool, ledger, write, usage, nearOf }) {
  return defineTool({
    name: "memory_write",
    description:
      "写入一条记忆。kind: decision(选了什么/放弃什么/为什么) | lesson(现象/错误假设/正确做法) | fact(一句话断言+出处) | thread(未验证的猜想+验证方式)。",
    parameters: {
      kind: { type: "string", required: true, enum: KINDS, description: "记忆类型" },
      key: { type: "string", required: true, description: "短标题，用于识别与查重" },
      summary: { type: "string", required: true, description: "一句话摘要" },
      body: { type: "string", description: "可选正文。只放这条摘要装不下的东西。可选；不想用就整个省略，不要传 null" },
      tags: { type: "array", items: { type: "string" }, description: "检索标签。可选；不想用就整个省略，不要传 null" },
      scope: { type: "string", description: "global 或 project:<项目名>。默认 global。可选；不想用就整个省略，不要传 null" },
      area: { type: "array", items: { type: "string" }, description: '这条属于哪个区，如 ["用户"]、["系统","插件"]。可选；不想用就整个省略，不要传 null' },
      provenance: { type: "string", enum: PROVENANCES, description: "来源。用户说的=user，我推断的=inferred，文档里的=doc。可选；不想用就整个省略，不要传 null" },
      supersedes: { type: "string", description: "被这条取代的旧条目id。可选；不想用就整个省略，不要传 null" },
      revision: { type: "string", enum: REVISIONS, description: "compact=旧版折叠，keep=保留可读；省略按 keep。可选；不想用就整个省略，不要传 null" },
      weight: {
        type: "number",
        description:
          "0–1 的自评：我预测这条下周还会被用到吗。0.5=普通，0.8=大概率会，0.2=可能一次都不会。只作先验，不覆盖相关性。可选；不想用就整个省略，不要传 null",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        if (value.status === "duplicate") {
          return [
            {
              type: "text",
              text: `已有同 key 条目：id=${flat(value.existing.id)}「${flat(value.existing.key)}」——${flat(value.existing.summary)}\n（想覆盖它就用 supersedes=${flat(value.existing.id)} 重写；想补充就在那条上另开一条更具体的。）`,
            },
          ];
        }
        const note = value.warnings?.length ? `\n（注意：${value.warnings.join("；")}）` : "";
        // 写完的一刻是"该建边"最容易被想到的时候；过了这一步，suggest 就要靠人回想起来用。
        // 只给候选、不建边：连不连仍是判断。
        const near = Array.isArray(value.near) ? value.near : [];
        const nearText =
          near.length === 0
            ? ""
            : `\n相近未连：\n${near
                .map(
                  (item) =>
                    `- [${flat(item.kind)}${item.kind === "lesson" && item.tested !== true ? "·未检验" : ""}] ${flat(item.key)} (id=${flat(item.id)})`,
                )
                .join("\n")}\n${
                near.some((item) => item.kind === "lesson" && item.tested !== true)
                  ? "要连用 memory_link；那条 lesson 若正被这条支持或推翻，用 memory_test 记一笔。"
                  : "要连用 memory_link（targets 传数组）。"
              }`;
        return [
          {
            type: "text",
            text: `已落盘：${value.id}「${flat(value.key)}」 scope=${flat(value.scope)}${note}${nearText}${
              value.hiddenByDefault === true
                ? `\n（只属于专项区 ${(value.area ?? []).join("、")}：默认检索看不到，要查得带 area 参数。）`
                : ""
            }`,
          },
        ];
      },
    },
    async execute(args, port) {
      return ledger.serial(async () => {
        ledger.requireLoaded();
        // schema 只是声明，不是运行时保证（手册 §3⑤）：形状校验留在适配器，业务在校验器官。
        if (args.scope !== undefined && typeof args.scope !== "string") {
          throw new Error(
            `memory_write 的 scope 必须是字符串（如 global 或 project:名）；收到 ${JSON.stringify(args.scope)}。可选；不想用就整个省略，不要传 null。`,
          );
        }
        // 02 §0：空串默认 = 类型错，未设置的唯一表达 = 省略字段。空串若放行，intake 会把它
        // 折成 global（scopeKeyOf defaultGlobal），调用方以为写的是原值（2026-12-11 批 C5）。
        if (typeof args.scope === "string" && args.scope.trim().length === 0) {
          throw new Error("memory_write 的 scope 不能是空串；想用默认 global 就整个省略该字段。");
        }
        if (
          args.tags !== undefined &&
          (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== "string"))
        ) {
          throw new Error(`memory_write 的 tags 必须是字符串数组；收到 ${JSON.stringify(args.tags)}。可选；不想用就整个省略，不要传 null。`);
        }
        // 2026-12-12（A13）：tag 是写入的一行字段——**按元素**判控制字符（换行/制表/NUL 会把一格
        // 标签拆成两行），点名第几个（从 1 数）；tags 是可选参数，不想用就整个省略。
        if (Array.isArray(args.tags)) {
          args.tags.forEach((tag, index) => {
            const problems = oneLineProblems(tag, `memory_write 的 tags[${index + 1}]`);
            if (problems.length > 0) {
              throw new Error(`${flat(problems[0])} tags 是可选参数：不想用就整个省略该字段，不要传 null。`);
            }
          });
        }
        // 空数组也是类型错：只有 area: [] 显式声明为空有意义；tags 不是。
        if (Array.isArray(args.tags) && args.tags.length === 0) {
          throw new Error("memory_write 的 tags 不能是空数组；不想用就整个省略该字段。");
        }
        if (
          args.area !== undefined &&
          (!Array.isArray(args.area) || args.area.some((id) => typeof id !== "string"))
        ) {
          throw new Error(
            `memory_write 的 area 必须是字符串数组（如 ["插件"]）；收到 ${JSON.stringify(args.area)}。` +
              "空数组表示不分区（等同于不自动分拣）。可选；不想用就整个省略，不要传 null。",
          );
        }
        // 2026-12-07：对象 body 会被 String() 折成 "[object Object]" 落盘，且绕过 JSON 守卫。
        if (args.body !== undefined && typeof args.body !== "string") {
          throw new Error(
            `memory_write 的 body 必须是字符串；收到 ${JSON.stringify(args.body)}。` +
              "结构化数据存成文件，body 写路径与一句摘要。可选；不想用就整个省略，不要传 null。",
          );
        }
        // 02 §0："" 是类型错，不写正文就省略字段。空串放行会被 intake 折成空正文落盘（批 C5）。
        if (typeof args.body === "string" && args.body.trim().length === 0) {
          throw new Error("memory_write 的 body 不能是空串；不想写正文就整个省略该字段。");
        }
        // 02 §6①：supersedes 先过形状闸。没有它，123 / "" 会被当成「查无此 id」，
        // 把类型错说成坏指针——调用方去检索，而不是去改参数。
        if (
          args.supersedes !== undefined &&
          (typeof args.supersedes !== "string" || args.supersedes.trim().length === 0)
        ) {
          throw new Error(
            `memory_write 的 supersedes 必须是字符串 id；收到 ${JSON.stringify(args.supersedes)}。` +
              "可选参数不想用就整个省略该字段。",
          );
        }
        const result = await write.apply(args);
        if (result.status === "duplicate") return result;
        const sessionId = port?.sessionId;
        if (sessionId !== undefined) usage.noteWrite(sessionId);
        return {
          status: "created",
          id: result.id,
          key: result.key,
          scope: result.scope,
          area: result.area,
          hiddenByDefault: result.hiddenByDefault === true,
          // 2026-12-05（M-8）：分拣器算出的警告要真的到渲染层（value.warnings 早就被读了）。
          warnings: Array.isArray(result.warnings) ? result.warnings : [],
          near: nearOf(result.node),
        };
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Remember: ${flat(args.key ?? "")}`,
      kind: "other",
      rawInput: args,
    }),
  });
}
