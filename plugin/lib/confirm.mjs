// 「已确认」的唯一实现（纯函数）。
//
// 徽标的「已确认」不再读宿主 Map：它由会话事件推出来——
//   command/run  {commandId, name}          记下待完成的命令
//   command/done {commandId, kind, text}    成功且是我们那条 → 记到本回合
// 事件形状取自真实会话日志（2026-11-11 核对）。
// `turn-kinds.jsonl` 仍照写，只用于训练样本；界面不再依赖它。

export const KIND_LABELS = {
  verification: "验证型",
  decision: "决策型",
  production: "产出型",
  divergence: "发散型",
  continuation: "接着上一回合",
  mixed: "不确定/混合",
};

/** 中文标签 → id（老日志里的聊天纠正写的是中文，新日志写 id）。 */
export const LABEL_TO_KIND = Object.fromEntries(
  Object.entries(KIND_LABELS).map(([id, label]) => [label, id]),
);

/** 把标签或 id 归一成 id；不认识就返回 undefined。
 *  2026-12-04 已核「原型链不设防」不成立：`kindOf("toString")` 确实走原型链返回 "toString"，
 *  但唯一调用方 organs/turn-kind.mjs 的入参来自 `验证型|决策型|产出型|发散型` 闭合标签
 *  （CORRECTION_ALL_RE），传不到内建名。加 Object.hasOwn 属防御，不是修 bug。 */
export function kindOf(value) {
  const text = String(value ?? "");
  return KIND_LABELS[text] !== undefined ? text : LABEL_TO_KIND[text];
}

/** 判错命令的统一前缀。 */
export const CORRECTION_PREFIX = "memory-correct-";

/**
 * 从一条会话事件推出「待完成命令」或「本回合已确认」。
 * 返回 null 表示这条事件与判错无关（调用方原样保留 state）。
 * 返回的字段是完整值，调用方直接合并——不要传部分补丁。
 */
export function commandUpdate(state, event) {
  const type = String(event?.type ?? "");
  if (type === "command/run") {
    const commandId = String(event?.data?.commandId ?? "");
    const name = String(event?.data?.name ?? "");
    if (commandId.length === 0 || !name.startsWith(CORRECTION_PREFIX)) return null;
    return { pendingCommand: { id: commandId, name }, confirm: state.confirm ?? null };
  }
  if (type === "command/done") {
    const commandId = String(event?.data?.commandId ?? "");
    const pending = state.pendingCommand;
    if (!pending || pending.id !== commandId) return null;
    const kind = pending.name.slice(CORRECTION_PREFIX.length);
    const ok = String(event?.data?.kind ?? "") === "success" && KIND_LABELS[kind] !== undefined;
    return { pendingCommand: null, confirm: ok ? { turn: state.turn, kind } : null };
  }
  return null;
}
