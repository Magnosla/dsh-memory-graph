// turnkind：本轮类型。支撑器官——拥有会话分类与日志，不碰图。
//
// 拥有：每会话分类（内存）、规则文件缓存（60 秒）、`turn-kinds.jsonl` 追加。
// 不拥有：记忆节点/区表、回合记账（usage）、宿主事件与回答文本（由 index 取出后传入）。
// 依赖：lib/turn-kind.mjs（纯分类）、lib/confirm.mjs（判错标签）、node:fs。
// 契约：observe({sessionId, turn, text}) / line({sessionId, text}) /
//       view({sessionId, text}) / info(sessionId) / log(record)。
//
// 为什么是支撑器官：它的状态（会话分类、日志）不能只靠 events.jsonl 重放出来；
// 它只在记忆插件内部被消费，所以留在包内，不单独成插件。

import { classifyTurn, DEFAULT_RULES, fallbackRules, kindLabel, kindTable, rulesWithOverrides } from "../lib/turn-kind.mjs";
import { correctableKinds, kindOf } from "../lib/confirm.mjs";
import { appendText, readJson } from "../lib/text-io.mjs";
import { FILE_CACHE_MS, MAP_MAX, evictOldest } from "../lib/limits.mjs";

// 纠正标签是可纠正六类（含继续型与混合型）；混合型记 corrected=unknown + mixed，
// 因为它表达的是「判不了」，不是第五个协议类型。2026-12-10（P6）：用 correctableKinds() 枚举。
const CORRECTION_RE = new RegExp(`(${correctableKinds().map((id) => kindLabel(id)).join("|")})`);
const CORRECTION_ALL_RE = new RegExp(CORRECTION_RE.source, "g");

export function createTurnKind({ rulesPath, logPath, now = () => new Date().toISOString() }) {
  /** @type {Map<string, { turn: number, text: string, kind: string, label: string, budget: string, evidence: string[], confidence?: number }>} */
  const kinds = new Map();
  let rulesCache = { at: 0, value: DEFAULT_RULES };

  function prune(map, max) {
    evictOldest(map, max);
  }

  /** 分类规则：turn-kind.json 可编辑；缺文件用内置缺省。60 秒缓存。 */
  function rules() {
    if (Date.now() - rulesCache.at < FILE_CACHE_MS) return rulesCache.value;
    let value = DEFAULT_RULES;
    try {
      // 2026-12-10（P6-C）：读到的 JSON 交给 rulesWithOverrides——合并/校验/回退原因只有那一处。
      value = rulesWithOverrides(readJson(rulesPath));
    } catch (error) {
      // 文件不存在是正常情形（用内置）；存在却读不了/不是 JSON 要说出来，不能静默。
      if (error?.code !== "ENOENT") {
        value = fallbackRules(`turn-kind.json 读不到（${String(error?.message ?? error).slice(0, 80)}），已回退内置规则`);
      }
    }
    rulesCache = { at: Date.now(), value };
    return value;
  }

  /** 规则文件被回退时点一句（2026-12-05 低11）：状态行是唯一常驻的提示位。 */
  function rulesNote() {
    const value = rules();
    return typeof value.fallback === "string" && value.fallback.length > 0 ? `另：${value.fallback}。` : "";
  }

  /** 只认短而明确的判错（「判错：这是X型」）；长讨论里的关键词不算。 */
  function looksLikeCorrection(text) {
    const value = String(text ?? "").trim();
    if (value.length === 0 || value.length > 80) return false;
    if (!/(判错|纠正)/.test(value)) return false;
    return CORRECTION_RE.test(value);
  }

  /** 分类只是提示：任何异常都降级成「未判定」，绝不穿透到系统提示组装。 */
  function safeClassify(text) {
    try {
      return classifyTurn(text, rules());
    } catch {
      return { kind: "unknown", label: kindLabel("unknown"), budget: "自行判断", confidence: 0, evidence: [] };
    }
  }

  function log(record) {
    // 同步追加：一行日志的代价远小于「测试清理目录时还有未完成的句柄」这种竞态
    // （Windows 上是 ENOTEMPTY）。日志失败不能挡住回合，所以吞掉异常。
    try {
      appendText(logPath, `${JSON.stringify(record)}\n`);
    } catch {
      // 日志是训练语料，不是回合的必需品。
    }
  }

  function info(sessionId) {
    return kinds.get(String(sessionId ?? "").trim());
  }

  /** 本回合是否「接着上一回合」。判据留在器官里：index 不读 kind 字段（架构 §1.3）。 */
  function isContinuation(sessionId) {
    const item = kinds.get(String(sessionId ?? "").trim());
    return item !== undefined && item.kind === "continuation";
  }

  /** 每个新回合开始时分类一次；同一轮的工具步重入不再覆盖（否则空文本会把它改成“未判定”）。 */
  function observe({ sessionId, turn, text }) {
    const id = String(sessionId ?? "").trim();
    if (id.length === 0) return;
    const t = Number(turn) || 0;
    const previous = kinds.get(id);
    if (previous !== undefined && previous.turn === t) return;
    const value = String(text ?? "");
    // 空文本（重载后的工具步、或取不到 user 消息）不写 unknown：留给状态行从 session 懒补算。
    if (value.trim().length === 0) return;
    if (previous !== undefined && looksLikeCorrection(value)) {
      const labels = value.match(CORRECTION_ALL_RE) ?? [];
      const chatKind = kindOf(labels.at(-1));
      if (chatKind === undefined) {
        // 入口认了、映射不认：这是口径脱节，不是一条可训练样本。
        log({
          t: "correction-error",
          ts: now(),
          session: id,
          turn: previous.turn,
          machine: previous.kind,
          label: labels.at(-1) ?? "",
          reason: "unknown-label",
          note: value.slice(0, 200),
          source: "chat",
        });
      } else {
        // 聊天里的「这是 X 型」只写训练日志；徽标的「已确认」由命令事件推出（lib/confirm.mjs）。
        log({
          t: "correction",
          ts: now(),
          session: id,
          turn: previous.turn,
          machine: previous.kind,
          corrected: chatKind,
          text: String(previous.text ?? "").slice(0, 1000),
          note: value.slice(0, 200),
          source: "chat",
        });
      }
    }
    const result = safeClassify(value);
    kinds.set(id, { turn: t, text: value.slice(0, 1000), ...result });
    prune(kinds, MAP_MAX);
    log({
      t: "turn-kind",
      ts: now(),
      session: id,
      turn: t,
      kind: result.kind,
      confidence: result.confidence,
      evidence: result.evidence,
      ...(result.mixed === true ? { mixed: true } : {}),
    });
  }

  function line({ sessionId, text }) {
    const id = String(sessionId ?? "").trim();
    if (id.length === 0) return "";
    let item = kinds.get(id);
    if (item === undefined) {
      // 热重载会清空内存 map：用 session 最后一条 user 消息补算，否则整个回合都看不到提示。
      const value = String(text ?? "").trim();
      if (value.length === 0) return "";
      item = { turn: 0, text: value.slice(0, 1000), ...safeClassify(value) };
      kinds.set(id, item);
      prune(kinds, MAP_MAX);
    }
    if (item.kind === "continuation") {
      return withRulesNote(`本轮：${kindLabel("continuation")}（类型不再重判；本回合仍要查一次）。`);
    }
    if (item.kind === "unknown") {
      // 2026-12-07：混合型是「判不了」，不是「没有关键词」——分开说，否则弃权看起来像漏判。
      if (item.mixed === true) return withRulesNote(`本轮：${item.label}（验证型与决策型同时命中）；按你的判断走。`);
      return withRulesNote(`本轮类型（机器粗判）：${kindLabel("unknown")}（无关键词）；按你的判断走。`);
    }
    return withRulesNote(`本轮类型（机器粗判）：${item.label}（依据：${item.evidence.join("、")}）；预算：${item.budget}。判错直接说。`);
  }

  /** 规则回退提示挂在类型行末尾，不单占一行（状态行只该有一行类型）。 */
  function withRulesNote(value) {
    const note = rulesNote();
    return note === "" ? value : `${value}\n${note}`;
  }

  /** 给客户端徽标用：有内存判定就用，没有就用传入的文本补算（不写缓存）。
   *  `kinds` 是下发给客户端的词表（{id,label} 七项）：客户端的徽标、工具提示、判错菜单都从它取，
   *  所以 label 必须走 kindLabel（turn-kind.json 改名时两端一起变）。 */
  function view({ sessionId, text }) {
    const id = String(sessionId ?? "").trim();
    if (id.length === 0) {
      return { kind: "unknown", label: kindLabel("unknown"), budget: "", evidence: [], kinds: kindTable(rules()) };
    }
    const item = kinds.get(id);
    if (item !== undefined) {
      return {
        kind: item.kind,
        label: item.label,
        budget: item.budget,
        evidence: item.evidence,
        turn: item.turn,
        kinds: kindTable(rules()),
        ...(item.mixed === true ? { mixed: true } : {}),
      };
    }
    const value = String(text ?? "");
    if (value.trim().length === 0) {
      return { kind: "unknown", label: kindLabel("unknown"), budget: "", evidence: [], kinds: kindTable(rules()) };
    }
    const result = safeClassify(value);
    return {
      kind: result.kind,
      label: result.label,
      budget: result.budget,
      evidence: result.evidence,
      turn: 0,
      kinds: kindTable(rules()),
      ...(result.mixed === true ? { mixed: true } : {}),
    };
  }

  return { observe, line, view, info, isContinuation, log, rules };
}
