// 宿主文本适配：把宿主的事件/消息形状折成纯文本。
// 从 index.js 抽出来（2026-11-14）：这四件是插件里**唯一**知道宿主消息/事件长什么样的代码，
// 宿主契约是外部假设（从 session 事件里反推的），单独成块才好核对、好替换。
//
// 拥有：contentText 的三种形态归一；messages/session 里的「最后一条 user」；会话 id 的归一。
// 不拥有：分类与结算（organs/turn-kind、organs/usage）、工具面、状态行。
// 依赖：无（纯函数，不读文件、不碰 ctx）。
// 契约：
//   contentText(content) → string        string / 文本块数组 / {text}；其它形态给 ""
//   latestUserText(messages) → string    messages 里最后一条 role=user 的文本
//   latestUserTextFromSession(agent) → string
//       agent.session.surface.nodes 是 id 数组；eventAt(id) 取事件；type 同时含 "user" 与 "message"；
//       内容在 data.message.content ?? data.content。取不到给 ""（分类只是提示，不抛错）
//   两处都跳过 source.kind === "runtime-context"：那是宿主每步追加的 reminder（状态/步数），
//   不是用户说的话；拿它分类会把回合类型判成「未判定」（2026-12-01 实测）。
//   2026-12-05（低18）：也跳过我们自己的 memory-graph 状态消息（index 注入的 user 消息）——
//   否则下一轮会把上一轮的类型行当成本轮用户输入，分类自我循环。
//   2026-12-09（HS-1）：判据导出成 isInternalSource（投影折叠用的内部源判定）。

/**
 * 宿主或自家插件注入的 reminder：不是用户说的话。
 * 2026-12-09（HS-1）：导出——wire/host-edge 的投影折叠也要这一条判据。
 * 同一决定两处写会漂（投影那边抄一份就漏了 memory-graph）。
 */
export function isInternalSource(source) {
  return source?.kind === "runtime-context" || source?.kind === "memory-graph";
}

/** 从 string / 文本块数组 / { text } 里取纯文本。 */
export function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((block) => (block?.type === "text" ? String(block.text ?? "") : "")).join("\n");
  }
  if (content !== null && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

/** 会话 id 的唯一归一：命令通道的 agent.id 就是 sessionId；先认 session.id。 */
export function sessionIdOf(agent) {
  return String(agent?.session?.id ?? agent?.id ?? "").trim();
}

/** pre-step 的 messages 里最后一条 user 消息的文本。 */
export function latestUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== "user") continue;
    if (isInternalSource(message?.source)) continue;
    return contentText(message.content);
  }
  return "";
}

/** pre-step 的 messages 有时不带本轮 user 文本；回退到 session 最后一条 user 消息。
 *  2026-12-05（C-5）：找到最后一条 user 消息就返回它的文本，**空文本也返回空**——
 *  原先空文本会被跳过、继续往前找，于是贴图/自动回合沿用了上一轮的文本，类型被判成继续型。 */
export function latestUserTextFromSession(agent) {
  try {
    const surface = agent?.session?.surface?.nodes;
    if (!Array.isArray(surface) || typeof agent.session.eventAt !== "function") return "";
    for (let i = surface.length - 1; i >= 0; i -= 1) {
      const event = agent.session.eventAt(surface[i]);
      const type = String(event?.type ?? "");
      if (!type.includes("user") || !type.includes("message")) continue;
      const source = event?.data?.message?.source ?? event?.data?.source;
      if (isInternalSource(source)) continue;
      // 本轮最后一条外部 user 消息就是答案：它的文本为空，说明这一轮没有文本可分类。
      return contentText(event?.data?.message?.content ?? event?.data?.content);
    }
  } catch {
    // 取不到就当没有；分类只是提示。
  }
  return "";
}
