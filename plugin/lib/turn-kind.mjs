// 本轮类型分类器（确定性、零依赖）。只做「提示」，最终判断仍由模型做。
//
// 规则在 `data/memory/turn-kind.json`（可编辑，60s 缓存）；这里的内置规则是缺省，
// 用于规则文件缺失时仍能工作。优先序按协议：审查/诊断/找 bug 不算产出型。
//
// 匹配规则（2026-11-10 修）：裸 `includes` 会把「不行」「不可以」判成继续型，
// 而分类结果是要拿去当训练样本的——一个否定词就翻面。所以：
//   ① 命中词前一个字是 不/没/别/非/无 → 这条命中作废；
//   ② 前两个字是 不叫/不是/不算/并非/不再/没有/不想/不愿/不用/不必/无需 → 作废；
//   ③ 含「A不A」问句（行不行、继续不继续）→ 不作继续型；
//   ④ 续做要求命中在开头，或整句 ≤6 字（否则「也许可以再想想」这类判断会被吃掉）；
//   ⑤ 验证型与决策型同时强命中（「评估一下，是否应该继续？」）→ 混合型弃权（2026-12-07）。

import { UNKNOWN_LABEL, kindLabel as builtinKindLabel } from "./confirm.mjs";

// 2026-12-10（M-06）：中文标签的唯一入口是下面的 kindLabel。DEFAULT_RULES 的 label、下发给
// 客户端的 kinds、训练脚本的控制台显示名都从它取；标签文字只在 lib/confirm.mjs 的 KIND_LABELS
// 里写一次，客户端不再自带任何中文标签（颜色留在客户端，按 id 查调色板）。
// 2026-12-10（P5）：LABEL_TO_KIND 的 re-export 已删——标签能力的出口是 confirm 的
// kindOfLabel / protocolLabels；这里不再交出那张表。

/**
 * 中文标签的取法：规则里的 label 优先（turn-kind.json 可改名），否则内置表兜底，
 * 再不然把 id 原样给出去——客户端缺 kinds 字段时的显示与这里同一个口径。
 */
export function kindLabel(kind, rules) {
  const id = String(kind ?? "");
  const kinds = Array.isArray(rules?.kinds) ? rules.kinds : [];
  const custom = kinds.find(
    (item) =>
      item !== null &&
      typeof item === "object" &&
      item.id === id &&
      typeof item.label === "string" &&
      item.label.length > 0,
  );
  if (custom !== undefined) return custom.label;
  if (id === "unknown") return UNKNOWN_LABEL;
  return builtinKindLabel(id);
}

export const DEFAULT_RULES = {
  kinds: [
    {
      id: "verification",
      label: kindLabel("verification"),
      budget: "5 步上限（协议）",
      keywords: ["审查", "检查", "诊断", "找 bug", "找bug", "复盘", "验证", "核对", "查错", "评估", "评审", "核验", "盘点", "review", "debug"],
    },
    {
      id: "decision",
      label: kindLabel("decision"),
      budget: "可逆先做；不可逆比前两名 + 翻转点",
      keywords: ["选", "选哪个", "选哪", "要不要", "该不该", "取舍", "方案", "决定", "权衡", "可逆", "不可逆", "哪个更好", "是否应该", "应不应该", "值不值得", "请讨论", "需要讨论"],
    },
    {
      id: "production",
      label: kindLabel("production"),
      budget: "按交付物收敛、交付即停",
      keywords: ["写", "改", "生成", "润色", "翻译", "构思", "分析", "讨论", "评价", "文学", "哲学", "历史", "政治", "总结", "解释"],
    },
    {
      id: "divergence",
      label: kindLabel("divergence"),
      budget: "发散就是工作、不设预算",
      keywords: ["发散", "随便聊", "闲聊", "聊聊", "头脑风暴", "脑暴", "想到哪", "brainstorm", "open-ended"],
    },
    {
      id: "continuation",
      label: kindLabel("continuation"),
      budget: "不沿用预算（本回合仍要查一次）",
      keywords: ["继续", "接着", "就按这个", "可以", "好的"],
    },
  ],
  priority: ["verification", "decision", "production", "divergence", "continuation"],
};

const NEGATION_CHARS = new Set(["不", "没", "别", "非", "无"]);
const NEGATION_PREFIXES = ["不叫", "不是", "不算", "并非", "不再", "没有", "不想", "不愿", "不用", "不必", "无需"];
/** A 不 A 问句：行不行 / 好不好 / 是不是。这类句子的第一个字不算指令。 */
const A_NOT_A = /(.)不\1/;

/** 五个协议类型 id：分类、训练标签与状态行都按这五个走，不是可扩展的分类体系。 */
export const PROTOCOL_KIND_IDS = ["verification", "decision", "production", "divergence", "continuation"];

/** 下发词表的 id 顺序：五个协议类型 + 判错菜单里的「不确定/混合」+ 未判定。
 *  mixed 不是协议类型（判不了的一种说法），unknown 是「没有关键词/弃权」；两者都要让客户端
 *  显示得出，所以进同一个词表。顺序即菜单顺序。 */
export const KIND_TABLE_IDS = [...PROTOCOL_KIND_IDS, "mixed", "unknown"];

/** 下发给客户端的词表：[{id, label}]。label 走 kindLabel，turn-kind.json 改名时两端一起变。 */
export function kindTable(rules) {
  return KIND_TABLE_IDS.map((id) => ({ id, label: kindLabel(id, rules) }));
}

/** 单条规则至少要有非空字符串 id；其余字段缺失按“没有关键词”处理，不抛。 */
function isValidKind(kind) {
  return (
    kind !== null &&
    typeof kind === "object" &&
    !Array.isArray(kind) &&
    typeof kind.id === "string" &&
    kind.id.length > 0
  );
}

/**
 * 规则形状归一：坏条目丢弃；一个可用类型都不剩就回退内置规则。
 * turn-kind.json 是用户可编辑文件；合法 JSON 但形状错误时，旧实现会让
 * classifyTurn 在系统提示组装里抛错（整轮失败）。这里只做结构归一，不猜语义。
 */
export function normalizeRules(rules) {
  const source = rules !== null && typeof rules === "object" ? rules : undefined;
  const kinds = Array.isArray(source?.kinds) ? source.kinds.filter(isValidKind) : [];
  // 2026-12-05（低11）：五个协议 id 不是自定义分类体系——缺任何一个都退回内置规则，
  // 否则 byId("verification") 找不到，该类型静默失效（分类与训练标签会悄悄漂）。
  if (kinds.length > 0) {
    const ids = new Set(kinds.map((kind) => kind.id));
    const missing = PROTOCOL_KIND_IDS.filter((id) => !ids.has(id));
    if (missing.length > 0) {
      return {
        kinds: DEFAULT_RULES.kinds,
        priority: DEFAULT_RULES.priority,
        fallback: `turn-kind.json 缺协议类型 ${missing.join("、")}，已回退内置规则`,
      };
    }
  }
  const base = kinds.length > 0 ? source : DEFAULT_RULES;
  const usableKinds = kinds.length > 0 ? kinds : DEFAULT_RULES.kinds;
  const priority = Array.isArray(base?.priority)
    ? base.priority.filter((id) => typeof id === "string")
    : DEFAULT_RULES.priority;
  return {
    kinds: usableKinds,
    priority: priority.length > 0 ? priority : DEFAULT_RULES.priority,
    fallback: "",
  };
}

/** 规则文件读到的 JSON → 规则（合并 + 校验 + 回退原因一处，2026-12-10 / P6-C）。
 *  合法 JSON 但一条可用规则都没有时补一句原因：状态行才看得见「规则文件坏了」。 */
export function rulesWithOverrides(parsed) {
  const rules = normalizeRules(parsed);
  const declared = Array.isArray(parsed?.kinds) ? parsed.kinds.length : 0;
  if (rules.fallback === "" && declared === 0) {
    return { ...rules, fallback: "turn-kind.json 没有 kinds（或形状不对），已回退内置规则" };
  }
  return rules;
}

/** 读失败/坏 JSON 时的内置规则 + 一句原因（与 rulesWithOverrides 同一出口）。 */
export function fallbackRules(reason) {
  return { ...DEFAULT_RULES, fallback: String(reason ?? "") };
}

/** 标签或协议 id → 协议 id；两种写法都认（训练语料与纠正日志来源不同，2026-12-05 M-6）。 */
export function kindOfLabel(value) {
  const key = String(value ?? "").trim();
  if (key === "") return undefined;
  const byLabel = DEFAULT_RULES.kinds.find((kind) => kind.label === key);
  if (byLabel !== undefined) return byLabel.id;
  return PROTOCOL_KIND_IDS.includes(key) ? key : undefined;
}

function occurrences(source, keyword) {
  // 2026-12-05（低12）：纯英文关键词按词边界——preview / interview 里的 review 不是审查。
  if (/^[a-z][a-z0-9_-]*$/i.test(keyword)) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [...source.matchAll(new RegExp(`\\b${escaped}\\b`, "gi"))].map((match) => match.index);
  }
  const out = [];
  let index = source.indexOf(keyword);
  while (index !== -1) {
    out.push(index);
    index = source.indexOf(keyword, index + 1);
  }
  return out;
}

function isNegated(source, index) {
  if (index === 0) return false;
  // 2026-12-04：否定可能隔一到两字（不要继续 / 不需要继续 / 没必要继续）——旧实现只看紧邻一字，
  // 这三种都被判成续做型。窗口取 3 字：多出的两字正好盖住「要/需要/必要」。
  const window = source.slice(Math.max(0, index - 3), index);
  // 2026-12-07：「别忘检查」「别忘了检查」是指令，不是否定——旧实现把整个验证型请求吞成未判定。
  if (/(别|不要|不)忘(记)?(了)?$/.test(window)) return false;
  if ([...window].some((ch) => NEGATION_CHARS.has(ch))) return true;
  return NEGATION_PREFIXES.some((prefix) => window.endsWith(prefix));
}

function result(kind, hits) {
  return {
    kind: kind.id,
    label: String(kind.label || kind.id),
    budget: String(kind.budget || "自行判断"),
    confidence: Math.min(1, 0.4 + 0.2 * hits.length),
    evidence: hits.slice(0, 3),
  };
}

export function classifyTurn(text, rules = DEFAULT_RULES) {
  const source = String(text ?? "").trim().toLowerCase();
  if (source.length === 0) {
    return { kind: "unknown", label: kindLabel("unknown"), budget: "自行判断", confidence: 0, evidence: [] };
  }
  const normalized = normalizeRules(rules);
  const kinds = normalized.kinds;
  const priority = normalized.priority;
  const byId = (id) => kinds.find((kind) => kind.id === id);
  const findHits = (kind) => {
    const hits = [];
    for (const keyword of Array.isArray(kind?.keywords) ? kind.keywords : []) {
      const needle = String(keyword).toLowerCase();
      if (needle.length === 0) continue;
      for (const index of occurrences(source, needle)) {
        if (!isNegated(source, index)) hits.push({ keyword, index });
      }
    }
    return hits;
  };
  const rank = (id) => {
    const index = priority.indexOf(id);
    return index === -1 ? 99 : index;
  };

  const verification = byId("verification");
  const decision = byId("decision");
  const production = byId("production");
  const divergence = byId("divergence");
  const vHits = findHits(verification);
  const dHits = findHits(decision);
  const pHits = findHits(production);
  const xHits = findHits(divergence);

  // 2026-12-07：混合型弃权。修正样本里 51/153 条被改判成决策型，典型是
  // 「请您评估一下……是否应该继续？」——验证与决策同时成立，判哪一个都是猜。
  // 只认「强决策短语」（是否应该/该不该/要不要/请讨论…）；单说「方案」不算，
  // 否则「检查这个方案」会被误弃权。
  const strongDecision = dHits.filter((hit) =>
    ["是否应该", "应不应该", "值不值得", "该不该", "要不要", "请讨论", "需要讨论"].includes(String(hit.keyword)),
  ).length;
  if ((vHits.length > 0 && strongDecision > 0) || (vHits.length >= 2 && dHits.length >= 2)) {
    return {
      kind: "unknown",
      label: "混合型",
      budget: "自行判断",
      confidence: 0.5,
      mixed: true,
      evidence: [`验证型×${vHits.length}`, `决策型×${dHits.length}`],
    };
  }

  // 2026-12-07：priority 是主序，命中数只在同类序内比较。
  // 原先命中数优先，「分析利弊」这类决策请求会被产出型吃掉。
  const candidates = [];
  for (const [kind, hits] of [
    [verification, vHits],
    [decision, dHits],
    [production, pHits],
    [divergence, xHits],
  ]) {
    if (kind !== undefined && hits.length > 0) candidates.push({ kind, hits });
  }
  // 继续只在短句里算，且必须「开头就是它」或整句 ≤6 字——避免长句里的「好/可以」误中。
  // 2026-12-02：词表里删掉了单字「行」——它让「去银行办卡」「行李到了」都判成继续型；
  // 删掉之后长度兜底只放大真命中，不再单独制造误判。
  const continuation = byId("continuation");
  // 2026-12-04：A 不 A 只作废「落在那个问句里」的命中；旧实现命中即清空全部，
  // 把「继续，行不行？」开头那个真续做也扔了。
  const allContinuation = findHits(continuation);
  const aNotA = A_NOT_A.exec(source);
  // 2026-12-07：AB 不 AB（「继续不继续」）单字正则匹配不到，按关键词拼重复问句再剔命中。
  const repeated = [];
  for (const keyword of Array.isArray(continuation?.keywords) ? continuation.keywords : []) {
    const needle = String(keyword).toLowerCase();
    if (needle.length < 2) continue;
    const pattern = `${needle}不${needle}`;
    let at = source.indexOf(pattern);
    while (at !== -1) {
      repeated.push([at, at + pattern.length]);
      at = source.indexOf(pattern, at + 1);
    }
  }
  const inRepeated = (index) => repeated.some(([start, end]) => index >= start && index < end);
  const cHits = allContinuation.filter(
    (hit) =>
      !inRepeated(hit.index) &&
      (aNotA === null || hit.index < aNotA.index || hit.index >= aNotA.index + aNotA[0].length),
  );
  const anchored = cHits.some((hit) => hit.index === 0) || source.length <= 6;
  if (continuation !== undefined && cHits.length > 0 && anchored) {
    candidates.push({ kind: continuation, hits: cHits });
  }

  if (candidates.length === 0) {
    return { kind: "unknown", label: kindLabel("unknown"), budget: "自行判断", confidence: 0, evidence: [] };
  }
  candidates.sort((a, b) => rank(a.kind.id) - rank(b.kind.id) || b.hits.length - a.hits.length);
  return result(candidates[0].kind, candidates[0].hits.map((hit) => hit.keyword));
}
