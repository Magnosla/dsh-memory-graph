// 读取域：memory_read。
//
// 拆分试点的第一条（2026-11-11）。规矩只有一条：**工具只通过 store 取状态，不持有任何索引**。
// 自己留一份 nodes / byKey 正是这个项目最忌讳的 bug 类型——重放只有一份、原子写只有一份，
// 两条教训都是"复制实现"换来的。
//
// store 是循环系统（账本 + 重放 + 索引），这个文件只是把管子的一头接上去：
// 参数形状、渲染、presentCall 在这里；取血的动作全在 store 里。
import { flat } from "../lib/format.mjs";
import { ACTIVE, isCompactRevision } from "../lib/node-tables.mjs";

export function createReadTool({ defineTool, formatNode, ledger, usage, recall }) {
  return defineTool({
    name: "memory_read",
    description:
      "读取一条记忆的全文（含正文、标签、出边与入边）。先用 memory_search 拿到 id。被「压实」版本取代的旧版默认折叠正文，加 includeBody:true 展开",
    parameters: {
      id: { type: "string", required: true, description: "memory_search 返回的完整 id（m_加 uuid）" },
      includeBody: { type: "boolean", description: "被压实取代的旧版默认不返回正文；设为 true 才展开原文。可选；不想用就整个省略，不要传 null" },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => {
        // 2026-12-09（suggest 下沉）：「相近未连」候选附在正文之后，最多 3 条；没有就零输出。
        const near = Array.isArray(value.near) ? value.near : [];
        const nearText =
          near.length === 0
            ? ""
            : `\n\n相近未连：\n${near
                .map(
                  (item) =>
                    `- [${flat(item.kind)}${item.kind === "lesson" && item.tested !== true ? "·未检验" : ""}] ${flat(item.key)} (id=${flat(item.id)})${
                      typeof item.summary === "string" && item.summary !== "" ? ` ${flat(item.summary)}` : ""
                    }`,
                )
                .join("\n")}\n${
                near.some((item) => item.kind === "lesson" && item.tested !== true)
                  ? "要连用 memory_link；那条 lesson 若正被这条支持或推翻，用 memory_test 记一笔。"
                  : "要连用 memory_link（targets 传数组）。"
              }`;
        return [
          {
            type: "text",
            text:
              formatNode(
                value.node,
                value.incoming ?? [],
                value.out ?? null,
                value.chain ?? {},
              ) +
              (value.bodyHidden
                ? "\n\n（正文已折叠：这条被一个「压实」版本取代。加 includeBody:true 可展开原文。）"
                : "") +
              nearText,
          },
        ];
      },
    },
    async execute(args, port) {
      const sessionId = port?.sessionId;
      return ledger.serial(async () => {
        ledger.requireLoaded();
        // E-2（2026-12-05）：非字符串 id 不再被 String() 静默折成 "undefined"/"123"。
        // undefined 仍按「缺参」处理，由下面那句报「需要 id」——空参数报错要带参数名。
        if (args.id !== undefined && typeof args.id !== "string") {
          throw new Error(`memory_read 的 id 必须是字符串；收到 ${JSON.stringify(args.id)}。`);
        }
        const id = String(args.id ?? "").trim();
        if (id === "") throw new Error("memory_read 需要 id：先用 memory_search 取准确 id。");
        // includeBody 只认布尔（2026-12-02）：`"true"` / `1` 会被静默当 false，正文悄悄折叠。
        // 2026-12-05（低9）：形状校验挪到 usage.touch 之前——参数坏的调用不该先记一次「读过」。
        if (args.includeBody !== undefined && typeof args.includeBody !== "boolean") {
          throw new Error(`memory_read 的 includeBody 必须是布尔；收到 ${JSON.stringify(args.includeBody)}。可选；不想用就整个省略，不要传 null。`);
        }
        // 图里只有一张表：归档/被取代的块仍在 nodes 里，只是不进召回池。
        const live = ledger.live(id);
        const node = ledger.get(id);
        if (live !== undefined && live.status === ACTIVE) {
          // 只对 active 记：被取代/归档的块不可 cite（2026-12-07 判定），记了也没有消费者。
          // 读过是弱信号：看过不等于用上，但完全没被看过的东西更可疑。
          // 审计写入失败不该让"读一条记忆"整个失败——读是弱操作。
          await usage.touch(id, sessionId);
        }
        // 找不到时必须给 null 而不是 undefined：undefined 会让工具输出
        // 变成非 lossless JSON，整次调用报错（手册 §3③）。
        const chain =
          node === undefined
            ? { supersedesTo: "", supersedesKind: "", replacedBy: "", replacedByKind: "" }
            : ledger.chain(node);
        const bodyHidden = isCompactRevision(chain.replacedByKind) && args.includeBody !== true;
        // 2026-12-09：读一条是「正在细看这条」的语境时刻，候选最可行动。
        // 口径复用 recall.near（写完后给的「相近未连」是同一个打分器）；只对 active 给。
        const near = live !== undefined && live.status === ACTIVE && node !== undefined ? recall.near(node) : [];
        return {
          node: bodyHidden ? { ...node, body: "" } : node ?? null,
          out: node === undefined ? [] : ledger.outLinks(node),
          incoming: node === undefined ? [] : ledger.incoming(id),
          chain,
          supersedesTo: chain.supersedesTo,
          replacedBy: chain.replacedBy,
          bodyHidden,
          near,
        };
      });
    },
    presentCall: (args) => ({
      card: "generic",
      title: "Read memory",
      kind: "other",
      rawInput: args,
    }),
  });
}
