// ps 激活：per-agent 限制宿主 pwsh + 通道健康状态。
//
// 把「模型看不到 pwsh」从写 profile patch 改成宿主官方机制——对每个 agent 的
// agent 作用域工具表调用 restrict({ deny: ["pwsh"] })。只过滤继承来的名字，
// agent 自己注册的工具不受影响；是「工具表里没有」，不是「守卫拒绝」。
//
// 拥有：
//   ① 对已存在/新建 agent 挂限制；幂等（先撤旧限制再挂当前这一条）；
//   ② agent/disposed 释放；插件重载后用 agent 上的 Symbol.for 标记去重；
//   ③ ps 通道健康：加载期检测 + 运行期 spawn/decode 失败；
//   ④ 状态行两段：ps 通道是否可用；本会话是否看不到宿主 pwsh。
// 不拥有：执行/命令前缀（lib/ps-shell.mjs）、工具 schema（tools/ps.mjs）、
//        事件订阅与宿主动作（index.js 注入 onEvent/restrictOf）。
// 依赖：lib/ps-shell.mjs（runPsSmoke/shellAvailable）；不读文件、不碰宿主对象。
// 契约：createPsActivation({ agents, restrictOf, onEvent, currentAgent, shell, smoke, log }) →
//   { start, attach, release, noteChannelFailure, noteChannelOk, line,
//     stateOf, restrictedIds, channel, failures }。
import { runPsSmoke, shellAvailable } from "./ps-shell.mjs";

/** 要从每个 agent 的工具表里过滤掉的名字。 */
export const DENIED_TOOL = "pwsh";

/** 加载期通道检测超时。 */
export const SMOKE_TIMEOUT_MS = 2000;

/**
 * 跨模块重载仍可见的 agent 标记：Symbol.for 不随模块重新求值而变。
 * 值是 { dispose }——上一个插件实例挂的限制，新实例先撤再挂，避免双重注册。
 */
const RESTRICT_MARK = Symbol.for("@local/dsh-memory-graph/ps-pwsh-restrict");

/** 只有这两类算通道坏；超时是命令没跑完，非零退出是命令结果。 */
const CHANNEL_BAD_REASONS = new Set(["spawn", "decode"]);

function messageOf(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return "无法打印的错误";
  }
}

function agentIdOf(agent) {
  // Agent.id 与 session.id 同一（AgentRegistry.enter 校验）；这里只做字符串归一，
  // 不再从 agent.session.id 自己推导——那一步归 lib/host-text.mjs 的 sessionIdOf。
  try {
    return String(agent?.id ?? "");
  } catch {
    return "";
  }
}

function readMark(agent) {
  try {
    return agent?.[RESTRICT_MARK];
  } catch {
    return undefined;
  }
}

function writeMark(agent, dispose, log) {
  try {
    Object.defineProperty(agent, RESTRICT_MARK, { value: { dispose }, configurable: true });
    return true;
  } catch (error) {
    log(`ps：无法在 agent 上记限制标记（${messageOf(error)}）；插件重载后可能重复注册。`);
    return false;
  }
}

function clearMark(agent) {
  try {
    delete agent[RESTRICT_MARK];
  } catch {
    // 删不掉就留着：下次 attach 会先 dispose 它再挂新的。
  }
}

function disposeSafely(dispose, log) {
  if (typeof dispose !== "function") return;
  try {
    dispose();
  } catch (error) {
    log(`ps：撤旧限制失败（${messageOf(error)}）`);
  }
}

/** 通道状态的一段文案。 */
function channelText(channel) {
  if (channel?.state === "ok") return "ps 通道可用";
  if (channel?.state === "bad") return `ps 通道不可用：${channel.reason}`;
  if (channel?.state === "checking") return "ps 通道检测中";
  return "ps 通道未检测";
}

/**
 * @param {object} deps
 * @param {object} [deps.agents] AgentRegistry（只用 list()）
 * @param {(agent:object, filter:{deny:string[]}) => (()=>void)} [deps.restrictOf]
 *   宿主动作：调用 agent 作用域的 tools.restrict(filter)，返回 disposer。由 index 注入。
 * @param {(name:string, handler:Function) => (()=>void)|void} [deps.onEvent]
 *   订阅宿主事件（agent/created、agent/disposed）。由 index 注入。
 * @param {() => object|undefined} [deps.currentAgent] 当前会话的 agent（状态行用）
 * @param {object} [deps.shell] ctx.shell
 * @param {Function} [deps.smoke] 加载期通道检测（默认 runPsSmoke）
 * @param {(text:string)=>void} [deps.log]
 */
export function createPsActivation({
  agents = undefined,
  restrictOf = undefined,
  onEvent = undefined,
  currentAgent = () => undefined,
  shell = undefined,
  smoke = runPsSmoke,
  log = () => {},
} = {}) {
  const entries = new Map(); // agent id → { state: "restricted"|"failed", dispose?, reason? }
  let channel = { state: "unknown", reason: "" };
  let channelFailures = 0;
  let subscriptionError = "";
  let started = false;
  // shell 可以是对象，也可以是返回它的取值函数（index 在 apply 期传 shellOf）。
  // shell 晚就绪时由 setShell 补一次检测，per-agent 限制不被 shell 时序拖住。
  let shellProvider = typeof shell === "function" ? shell : () => shell;

  function agentsAvailable() {
    return agents !== null && typeof agents === "object" && typeof agents.list === "function";
  }

  function restrictAvailable() {
    return typeof restrictOf === "function";
  }

  function listAgents() {
    if (!agentsAvailable()) return [];
    try {
      const list = agents.list();
      return Array.isArray(list) ? list : [];
    } catch (error) {
      subscriptionError = messageOf(error);
      return [];
    }
  }

  function currentAgentSafe() {
    try {
      return currentAgent();
    } catch {
      return undefined;
    }
  }

  function stateOf(agentOrId) {
    const id = typeof agentOrId === "string" ? agentOrId : agentIdOf(agentOrId);
    return entries.get(id)?.state ?? "none";
  }

  function restrictedIds() {
    return [...entries].filter(([, entry]) => entry.state === "restricted").map(([id]) => id);
  }

  /** 撤掉一个 agent 上能看到的限制（本实例的 entries + 旧实例的 agent 标记）。 */
  function release(agent) {
    const id = agentIdOf(agent);
    if (id === "") return;
    const entry = entries.get(id);
    const mark = readMark(agent);
    const disposers = new Set();
    if (typeof entry?.dispose === "function") disposers.add(entry.dispose);
    if (typeof mark?.dispose === "function") disposers.add(mark.dispose);
    for (const dispose of disposers) disposeSafely(dispose, log);
    clearMark(agent);
    entries.delete(id);
  }

  /**
   * 给一个 agent 挂限制。先释放旧限制，再调用 restrictOf；任何异常都收成 failed
   * 状态，不向 agent/created 的串行派发抛（那会让 agent 创建失败）。
   */
  function attach(agent) {
    if (agent === null || typeof agent !== "object") return false;
    const id = agentIdOf(agent);
    if (id === "") return false;
    release(agent);
    if (!agentsAvailable()) {
      entries.set(id, { state: "failed", reason: "agents 服务不可用" });
      return false;
    }
    if (!restrictAvailable()) {
      entries.set(id, { state: "failed", reason: "tools.restrict 不可用" });
      return false;
    }
    try {
      const dispose = restrictOf(agent, { deny: [DENIED_TOOL] });
      if (typeof dispose !== "function") throw new Error("tools.restrict 未返回 disposer");
      writeMark(agent, dispose, log);
      entries.set(id, { state: "restricted", dispose });
      return true;
    } catch (error) {
      entries.set(id, { state: "failed", reason: messageOf(error) });
      return false;
    }
  }

  function subscribe() {
    if (typeof onEvent !== "function") {
      subscriptionError = "agent/created 订阅不可用";
      return;
    }
    try {
      onEvent("agent/created", (payload) => {
        attach(payload?.agent);
      });
      onEvent("agent/disposed", (payload) => {
        release(payload?.agent);
      });
    } catch (error) {
      subscriptionError = messageOf(error);
    }
  }

  async function checkChannel() {
    let current;
    try {
      current = shellProvider();
    } catch {
      current = undefined;
    }
    if (!shellAvailable(current)) {
      channel = { state: "bad", reason: "shell 服务不可用" };
      return;
    }
    channel = { state: "checking", reason: "" };
    try {
      const verdict = await smoke(current, { timeoutMs: SMOKE_TIMEOUT_MS });
      if (verdict?.ok === true) {
        channel = { state: "ok", reason: "" };
        return;
      }
      const reason = verdict?.channel?.reason;
      channel = {
        state: "bad",
        reason: reason === "spawn" ? "起进程失败" : reason === "decode" ? "输出解码失败" : "检测未通过",
      };
    } catch (error) {
      channel = { state: "bad", reason: messageOf(error) };
    }
  }

  /** shell 晚就绪时补一次检测；不改变已挂的 per-agent 限制。 */
  async function setShell(next) {
    shellProvider = () => next;
    await checkChannel();
    return line();
  }

  /**
   * 加载期入口：先给已存在的 agent 挂限制并订阅生命周期，再异步检测通道。
   * 同步部分（订阅 + 已存在 agent）在第一次 await 前完成，状态行不会先看到空白。
   */
  async function start() {
    if (started) return line();
    started = true;
    subscribe();
    for (const agent of listAgents()) attach(agent);
    await checkChannel();
    return line();
  }

  /** 通道坏只认 spawn/decode；超时与非零退出不改变健康状态。 */
  function noteChannelFailure(reason = "spawn") {
    const value = String(reason);
    if (!CHANNEL_BAD_REASONS.has(value)) return line();
    channelFailures += 1;
    channel = { state: "bad", reason: value === "decode" ? "输出解码失败" : "起进程失败" };
    return line();
  }

  function noteChannelOk() {
    channelFailures = 0;
    channel = { state: "ok", reason: "" };
    return line();
  }

  function restrictionLine() {
    if (!agentsAvailable()) return "宿主 pwsh 未限制：agents 服务不可用";
    if (!restrictAvailable()) return "宿主 pwsh 未限制：tools.restrict 不可用";
    const agent = currentAgentSafe();
    if (agent === undefined || agent === null) {
      if (subscriptionError !== "") return `宿主 pwsh 未限制：${subscriptionError}`;
      const failed = [...entries.values()].find((entry) => entry.state === "failed");
      if (failed !== undefined) return `宿主 pwsh 未限制：${failed.reason}`;
      return "宿主 pwsh 将在会话创建时限制";
    }
    const id = agentIdOf(agent);
    const entry = entries.get(id);
    if (entry?.state === "restricted") return "宿主 pwsh 已按设计限制（shell 走 ps）";
    if (entry?.state === "failed") return `宿主 pwsh 未限制：${entry.reason}`;
    if (subscriptionError !== "") return `宿主 pwsh 未限制：${subscriptionError}`;
    return "宿主 pwsh 未限制：本会话尚未挂上";
  }

  /** 状态行一行：通道健康 + per-agent 限制是否挂上。 */
  function line() {
    return `${channelText(channel)}；${restrictionLine()}`;
  }

  return {
    start,
    setShell,
    attach,
    release,
    noteChannelFailure,
    noteChannelOk,
    line,
    stateOf,
    restrictedIds,
    channel: () => ({ ...channel }),
    failures: () => channelFailures,
  };
}
