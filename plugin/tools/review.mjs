// 回顾请求：memory_review。
// 与输入框下方的「回顾」按钮**共用同一个方法**（`organs/review-requests.mjs` 的 `add`）：
// 两处调用、一份实现。按钮走命令通道，工具走模型工具面，落到同一条请求上。
export function createReviewTool({ defineTool, review }) {
  return defineTool({
    name: "memory_review",
    description:
      "登记一条回顾请求（等价于点输入框下方的「回顾」按钮）。登记后写类工具会被拒，直到用 subagent 或 subagent_fork 启动回顾子代理——启动即算完成。",
    parameters: {},
    output: {
      schema: { type: "object" },
      render: (_args, value) => [
        {
          type: "text",
          text: `已登记回顾请求（${value.id}）：写类工具已锁，直到 subagent / subagent_fork 启动回顾子代理。`,
        },
      ],
    },
    async execute(_args, port) {
      const sessionId = String(port?.sessionId ?? "").trim();
      if (sessionId === "") throw new Error("memory_review 需要会话 id。");
      return review.add(sessionId);
    },
    presentCall: () => ({ card: "generic", title: "Request memory review", kind: "other", rawInput: {} }),
  });
}
