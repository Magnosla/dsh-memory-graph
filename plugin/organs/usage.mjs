// usage：回合记账与使用计数。召回痕迹、步计数、落盘计数住在这里。
//
// 2026-11-14 起：引用/未用不再是事件，也不再从回答文本里猜。
//   - 读过（touch）→ 节点 stats.touch +1，只改内存；
//   - 引用/未用由 memory_cite 显式申报：申报的 +cite，本回合召回但没申报、也没读过的 +miss；
//   - 回合结束统一 flush() 落一次盘；不写任何「某时某刻发生过什么」。
// 没有 naked：某回合没写记忆不再建档。

import { MAP_MAX, evictOldest } from "../lib/limits.mjs";

export function createUsage({ ledger, now = () => new Date().toISOString() }) {
  /** @type {Map<string, { recalled: Set<string>, touched: Set<string> }>} */
  const turns = new Map();
  /** @type {Map<string, { turn: number, step: number, tools: Set<string>, toolSteps: number, diarySteps: number }>} */
  const steps = new Map();
  /** @type {Map<string, { session: number, turn: number }>} */
  const counts = new Map();
  // 最近活跃的会话：turn-stopping 拿不到 id 时用它定位「当前会话」（C-4：不再结所有会话）。
  let lastActiveSession = "";

  /** 长驻进程里这些 Map 只增不减：超过上限按插入序淘汰最旧的（活跃会话先跳过）。 */
  function prune(map, max, isActive) {
    evictOldest(map, max, isActive);
  }

  function turnOf(sessionId) {
    lastActiveSession = sessionId;
    let state = turns.get(sessionId);
    if (state === undefined) {
      // 2026-12-03 口径：cite 只记**最终集合**，引用与 miss 都在回合末结算（见 settle）。
      // 2026-12-04 改口径：「N 次检索未引用」按池判（见 pendingSearches），clearedAt 是空 cite 的清零点。
      state = { pools: [], recalled: new Set(), touched: new Set(), cited: new Set(), searched: false, hitSearches: 0, citeCalls: 0, clearedAt: 0 };
      turns.set(sessionId, state);
      prune(turns, MAP_MAX, (entry) => entry.pools.length > 0 || entry.recalled.size > 0 || entry.touched.size > 0 || entry.cited.size > 0);
    }
    return state;
  }

  /**
   * 未引用检索数（2026-12-04 改口径）：按池判——某池没有一条 id 进本次引用集合，就算一次「未引用」。
   * 同一 id 命中多个池时，cite 它同时抵消这些池（按交集判，不按来源判）。
   * 空 cite 记为清零点（clearedAt = 当时池数）：那是「本轮明确不主张」，清掉此刻之前的所有池；
   * 清零点之后新出现的池重新计数，已清掉的池不会复活。
   */
  function pendingSearches(state) {
    if (state === undefined) return 0;
    const cited = state.cited ?? new Set();
    let count = 0;
    for (let index = Math.max(0, state.clearedAt ?? 0); index < state.pools.length; index += 1) {
      const pool = state.pools[index];
      if (![...pool].some((id) => cited.has(id))) count += 1;
    }
    return count;
  }

  function stepOf(sessionId) {
    lastActiveSession = sessionId;
    let state = steps.get(sessionId);
    if (state === undefined) {
      state = { turn: -1, step: -1, tools: new Set(), toolSteps: 0, diarySteps: 0 };
      steps.set(sessionId, state);
      // 已知限制（2026-12-07 判不修）：这里没有 isActive 保护。同一进程累计超过 512 个会话时，
      // 仍在用的老会话的步计数会被当期淘汰——只影响状态行读数（工具步归 0），不动记忆数据。
      prune(steps, MAP_MAX);
    }
    return state;
  }

  /** 检索流程结算时调用：本回合每次检索各开一个池，记下这一次返回了哪些 id。 */
  function recordRecall(sessionId, ids) {
    if (sessionId === undefined) return;
    const state = turnOf(sessionId);
    state.searched = true;
    // 池里只放「图里真有」的 id：死 id 进了池，结算时 bump 静默失败，miss 计数就这么丢了（2026-12-02）。
    const pool = new Set(ids.map(String).filter((id) => ledger.get(id) !== undefined));
    if (pool.size === 0) return;
    // 每次有命中的检索单独记一个池子；提醒的 n 也在这里 +1（0 命中的检索不增 n）。
    state.pools.push(pool);
    state.hitSearches += 1;
    for (const id of pool) state.recalled.add(id);
  }

  /** 宿主进入新的一步：同一步重试/重入不重复计数，只有进入新 step 才结算上一步。 */
  function observeStep({ sessionId, turn, step }) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    const state = stepOf(sessionId);
    const t = Number(turn) || 0;
    const s = Number(step) || 0;
    if (state.turn === t && state.step === s) return;
    if (state.tools.size > 0) {
      const names = [...state.tools];
      // 只有"这一步只写了日记"才算日记步；同一 step 还调了别的工具，仍算工具步。
      if (names.length === 1 && names[0] === "diary_write") state.diarySteps += 1;
      else state.toolSteps += 1;
      state.tools.clear();
    }
    state.turn = t;
    state.step = s;
    state.tools = new Set();
  }

  /** 宿主执行某个工具：挂到当前步上，等下一步/回合结束时结算。 */
  function observeTool({ sessionId, name }) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    const state = stepOf(sessionId);
    if (state.turn >= 0 && state.step >= 0) state.tools.add(String(name ?? ""));
  }

  function stepLine(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return "";
    const state = steps.get(sessionId);
    if (state === undefined || (state.toolSteps === 0 && state.diarySteps === 0)) return "";
    return `本轮：工具步 ${state.toolSteps}，日记步 ${state.diarySteps}。`;
  }

  function resetStep(sessionId) {
    steps.delete(sessionId);
  }

  /** 读过一条：+1 touch，只改内存；失败不连累读取。 */
  async function touch(id, sessionId) {
    let bumped = false;
    try {
      // 2026-12-02（L-6）：只有真记上才算「用过了」。原先 touched 无条件 add，
      // 该 id 之后被 cite 时凭它豁免 miss——「没记上」与「用过了」被混成同一件事。
      bumped = ledger.bump(id, "touch") !== false;
    } catch {
      // 计数没记上，记忆照给。
    }
    if (bumped && sessionId !== undefined) turnOf(sessionId).touched.add(String(id));
  }

  /**
   * 申报本回合用到的记忆（2026-12-03 改口径）。
   * ids 是**完整引用集合**：每次调用覆盖上一次；删掉上一条＝放弃引用（它所在的检索若还有别的引用，它记 miss）。
   * 这里只记集合与调用次数，不记分——cite/miss 都在回合末按最终集合结算（settle）。
   * 可申报面仍是"本回合召回或读过的 id"；凭空指一个 id 不记。
   */
  function cite({ sessionId, ids }) {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("memory_cite 拿不到会话 id，无法判断本回合召回了什么。");
    }
    const state = turns.get(sessionId);
    if (state === undefined || (state.searched !== true && state.touched.size === 0)) {
      throw new Error("本回合还没有召回或读过记忆，没有可申报的引用。");
    }
    // 被取代/归档的块即使读过也不可申报：read 只对 active 记 touch（tools/read.mjs），
    // 所以「读过也不可 cite」是判定，不是缺口。
    const seen = new Set([...state.recalled, ...state.touched]);
    const wanted = [];
    for (const raw of ids) {
      const id = String(raw);
      if (!seen.has(id)) {
        throw new Error(`id=${id} 不在本回合召回/读过的 ${seen.size} 条里；只能申报本回合见过的记忆。`);
      }
      if (!wanted.includes(id)) wanted.push(id);
    }
    state.cited = new Set(wanted);
    state.citeCalls += 1;
    // 空集合＝本轮明确不主张：清零点落在当前池数之后，此刻之前的未引用提醒一起清掉。
    if (wanted.length === 0) state.clearedAt = state.pools.length;
    return { cited: wanted.length, missed: 0, total: wanted.length, pending: pendingSearches(state), ids: wanted };
  }


  /**
   * 结算的同步部分：不 flush。回合结束与「回合推进时补结算」共用同一份记账。
   * 规则（2026-12-03）：每个池子若「没有任何 id 在最终集合里」→ 整池剔除（没表态就不下判断）；
   * 否则逐 id：在集合 → +cite；读过 → 不动；其余 → +miss。
   */
  function settleNow(sessionId) {
    const state = turns.get(sessionId);
    if (state !== undefined) {
      const counted = new Set();
      for (const id of state.cited) {
        if (ledger.bump(id, "cite")) counted.add(id);
      }
      for (const pool of state.pools) {
        if (![...pool].some((id) => state.cited.has(id))) continue;
        for (const id of pool) {
          if (counted.has(id)) continue;
          if (state.touched.has(id)) {
            counted.add(id);
            continue;
          }
          if (ledger.bump(id, "miss")) counted.add(id);
        }
      }
    }
    turns.delete(sessionId);
  }

  async function settle({ sessionId }) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    settleNow(sessionId);
    try {
      await ledger.flush();
    } catch {
      // 计数丢了无所谓，下一次结构写会带上。
    }
  }

  /**
   * 宿主没送 turn-stopping 时兜底（M-4 同类）：同一会话进入新回合，先把上一回合结掉，
   * 否则上一回合的召回会漏进下一回合的引用/未引用判断。
   */
  const lastTurn = new Map();
  async function rollTurn({ sessionId, turn }) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    const t = Number(turn) || 0;
    const prev = lastTurn.get(sessionId);
    if (prev !== undefined && prev !== t) {
      // 2026-12-05（C-3）：兜底结算必须同时复位步计数并落盘——原先只 settleNow，
      // 步数跨回合累加（下一回合第一步就显示上回合的步数），计数也要等下一次结构写才落。
      settleNow(sessionId);
      resetStep(sessionId);
      try {
        await ledger.flush();
      } catch {
        // 计数晚一点落盘不影响下一回合；下一次结构写会带上。
      }
    }
    lastTurn.set(sessionId, t);
    if (lastTurn.size > MAP_MAX) evictOldest(lastTurn, MAP_MAX);
  }

  /**
   * 兜底：turn-stopping 拿不到会话 id 时，回合边界就丢了，上一回合的池子会漏进下一回合（M-4）。
   * 只结**最近活跃**的那个会话（2026-12-05 C-4）：原先遍历 turns 会把并行会话的池子也提前
   * 结算成 miss/cite——那是在替别的会话做判断。
   */
  async function settleAll() {
    if (lastActiveSession === "") return;
    await settle({ sessionId: lastActiveSession });
  }

  /** 本回合落盘一条：状态行的"本次运行已落盘 N 条"由此而来。 */
  function noteWrite(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    const counter = counts.get(sessionId) ?? { session: 0, turn: 0 };
    counter.session += 1;
    counter.turn += 1;
    counts.set(sessionId, counter);
    // 同上：超过 512 个会话后，活跃会话的「本次运行已落盘 N 条」可能被淘汰回 0；只影响读数。
    prune(counts, MAP_MAX);
  }

  /** 状态行读取用：不创建状态，避免"看一眼"就制造一条空回合。 */
  function stats(sessionId) {
    const state = turns.get(sessionId);
    const counter = counts.get(sessionId);
    const pending = pendingSearches(state);
    return {
      // 读过（touch）也会建回合状态，但那不是检索；只认 recordRecall 置的位。
      hasTurn: state?.searched === true,
      recalled: state?.recalled.size ?? 0,
      cited: state?.cited.size ?? 0,
      session: counter?.session ?? 0,
      // 检索过、还有「有命中却没 cite」的检索：提醒 n-m（0 命中的检索不增 n）。
      pendingCount: pending,
      pendingCite: pending > 0,
    };
  }

  return {
    recordRecall,
    observeStep,
    observeTool,
    rollTurn,
    stepLine,
    resetStep,
    touch,
    cite,
    settle,
    settleAll,
    noteWrite,
    stats,
  };
}
