// 「已确认」的唯一实现（纯函数）。
//
// 徽标的「已确认」不再读宿主 Map：它由会话事件推出来——
//   command/run  {commandId, name}          记下待完成的命令
//   command/done {commandId, kind, text}    成功且是我们那条 → 记到本回合
// 事件形状取自真实会话日志（2026-11-11 核对）。
// `turn-kinds.jsonl` 仍照写，只用于训练样本；界面不再依赖它。

// 2026-12-10（P6）：只导出能力，不导出这张表——消费方用 correctableKinds() / kindLabel()。
const KIND_LABELS = {
  verification: "验证型",
  decision: "决策型",
  production: "产出型",
  divergence: "发散型",
  continuation: "接着上一回合",
  mixed: "不确定/混合",
};

/** 可纠正的类型（六条：五个协议 + mixed）：判错命令/菜单枚举它，别 import 表。 */
export function correctableKinds() {
  return Object.keys(KIND_LABELS);
}

/** 内置显示标签（含 mixed；unknown 专用 UNKNOWN_LABEL）；未知 id 原样返回。 */
export function kindLabel(kind) {
  const id = String(kind ?? "");
  return KIND_LABELS[id] ?? id;
}

/** 第七个显示标签：未判定。它不在 KIND_LABELS 里——判错命令只发六条（菜单不提供「未判定」），
 *  但徽标、工具提示与下发给客户端的词表要能显示它。 */
export const UNKNOWN_LABEL = "未判定";

/** 中文标签 → id（老日志里的聊天纠正写的是中文，新日志写 id）。
 *  「继续型」是旧标签别名（2026-12-05 前种子表这么写），现在菜单写「接着上一回合」；训练脚本
 *  按这张表认语料，两种写法都要能落成 continuation，所以别名挂在同一张表上。
 *  2026-12-10（P5）：只导出能力，不导出这张表——消费方用 kindOfLabel / protocolLabels。 */
const LABEL_TO_KIND = {
  ...Object.fromEntries(Object.entries(KIND_LABELS).map(([id, label]) => [label, id])),
  继续型: "continuation",
};

/** 标签 → id（含旧别名「继续型」）；不认识返回 undefined。纯能力，不交出表。 */
export function kindOfLabel(value) {
  const text = String(value ?? "").trim();
  if (text === "") return undefined;
  return LABEL_TO_KIND[text];
}

// 协议类型 = KIND_LABELS 的六个显示类型去掉 mixed（mixed 只用于判错菜单，不进训练五类）。
const PROTOCOL_KINDS = new Set(Object.keys(KIND_LABELS).filter((id) => id !== "mixed"));

/** 能落到协议五类的标签（含旧别名「继续型」）：给训练脚本拼种子正则，替代 Object.keys(LABEL_TO_KIND)。 */
export function protocolLabels() {
  return Object.keys(LABEL_TO_KIND).filter((label) => PROTOCOL_KINDS.has(LABEL_TO_KIND[label]));
}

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
