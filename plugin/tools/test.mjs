// 检验域：memory_test（只对 lesson）。
//
// 从 index.js 搬出（2026-11-14）：schema、渲染、校验顺序在这里；业务（可否检验、归档）
// 在 domains/intake.mjs 的 test 里。没有检验的教训一直算「未经检验」，不靠时间变可信。
//
// 2026-11-24：并入原 memory_uncite 的「关闭且不留继任」——retired。归档是状态转移，
// 归写/测试，不单开常驻工具；每个死法都必须留下 note。
//
// 契约：createTestTool({ defineTool, ledger, write }) → 工具定义。
// 依赖：lib/format.mjs、lib/node-tables.mjs（VERDICTS 单源）；不 import index。
import { flat } from "../lib/format.mjs";
import { VERDICTS } from "../lib/node-tables.mjs";
export function createTestTool({ defineTool, ledger, write }) {
  return defineTool({
    name: "memory_test",
    description:
      "检验或关闭一条教训（lesson）：held 站住升默认可信；broken/merged/retired 归档并退出召回。没有检验的教训一直算「未经检验」，不靠时间变可信",
    parameters: {
      id: { type: "string", required: true, description: "被检验/关闭的 lesson 节点 id" },
      verdict: {
        type: "string",
        required: true,
        enum: VERDICTS,
        description: "held=反驳后站住；broken=被推翻；merged=并入同教训（不算被推翻）；retired=对象消失（均归档、退出召回）",
      },
      note: {
        type: "string",
        required: true,
        description: "broken 写反驳事例；merged 写并入谁；retired 写为何关",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          // 2026-12-09（TL-7）：盘上可能有 pre-T3 的坏 key（换行能伪造一行结果），
          // 成功文案与同一份适配层其它分支一样过 flat()。
          text:
            value.verdict === "held"
              ? `已检验：${flat(value.id)}「${flat(value.key)}」站住了，今后默认可信。依据：${flat(value.note)}`
              : value.verdict === "merged"
                ? `已合并：${flat(value.id)}「${flat(value.key)}」退出召回（不算被推翻）。依据：${flat(value.note)}`
                : value.verdict === "retired"
                  ? `已关闭：${flat(value.id)}「${flat(value.key)}」归档、退出召回。依据：${flat(value.note)}`
                  : `已归档：${flat(value.id)}「${flat(value.key)}」被推翻，退出召回。别就此结束——用 memory_write 写一条修订后的版本。依据：${flat(value.note)}`,
        },
      ],
    },
    async execute(args) {
      return ledger.serial(async () => {
        ledger.requireLoaded();
        // 2026-12-07：非字符串会被 String() 折成 "undefined"/"[object Object]"，错误话术会把人引向查库。
        if (args.id !== undefined && typeof args.id !== "string") {
          throw new Error(`memory_test 的 id 必须是字符串；收到 ${JSON.stringify(args.id)}。`);
        }
        if (args.note !== undefined && typeof args.note !== "string") {
          throw new Error(`memory_test 的 note 必须是字符串；收到 ${JSON.stringify(args.note)}。`);
        }
        return write.test(args);
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: `Test memory: ${flat(args.verdict ?? "")}`,
      kind: "other",
      rawInput: args,
    }),
  });
}
