// 回合类型的宿主装配（wire）：徽标诊断、投影注册、判错命令、读路由。
//
// 从 index.js 搬出（2026-11-14）。为什么是 wire 不是器官：它不持状态、不读文件，
// 只收宿主服务并把器官的输出翻译成宿主契约（投影 schema / 命令 / HTTP）。
// 架构 D13 管的是 flows（编排、不碰宿主）；这里是反向的——只碰宿主、不编排器官。
//
// 拥有：badgeDiag/badgeView（读投影快照）、recordCorrection（写 correction 日志）、
//       投影注册、五条判错命令、/memory-turn-kind 路由。
// 不拥有：回合分类（organs/turn-kind）、日志文件、组合根。
// 依赖：lib/confirm.mjs（commandUpdate/KIND_LABELS）、lib/host-text.mjs（contentText/latestUserTextFromSession）。
// 契约：createBadgeWire({ ctx, turnkind, sessionIdOf, utcIso }) →
//   { register(), badgeDiag(id), badgeView(id), recordCorrection(kind, invocation), projectionWired }
//   register() 负责三条注册；宿主服务缺失时静默跳过，但 projectionWired 会说真话（状态行据此报一句）。
import { KIND_LABELS, commandUpdate } from "../lib/confirm.mjs";
import { contentText, latestUserTextFromSession } from "../lib/host-text.mjs";

export function createHostEdgeWire({ ctx, turnkind, sessionIdOf, utcIso, review = null }) {
  const projections = typeof ctx.get === "function" ? ctx.get("sessionProjections") : undefined;
  let projectionWired = false;

  /** 给客户端徽标用：有内存判定就用，没有就从 session 的最后一条 user 消息补算。 */
  function turnKindFor(sessionId) {
    const id = String(sessionId ?? "").trim();
    const agent = id.length > 0 ? ctx.agents?.get?.(id) : undefined;
    return turnkind.view({ sessionId: id, text: agent === undefined ? "" : latestUserTextFromSession(agent) });
  }

  /**
   * 徽标的权威值 + 一条诊断信息。路由与「纠正」都以 view 为准；
   * 失败时 diag 说明断在哪一环（sessions 拿不到 / snapshot 抛错 / 没有 view）。
   */
  function badgeDiag(sessionId) {
    const diag = { sessions: false, projections: false, view: false, error: "" };
    if (sessionId.length === 0) {
      diag.error = "no-session-id";
      return { ...diag, view: null };
    }
    try {
      const service = typeof ctx.get === "function" ? ctx.get("sessions") : undefined;
      const session = service?.get?.(sessionId);
      diag.sessions = session !== undefined;
      diag.projections = projections !== undefined && typeof projections.snapshot === "function";
      if (session === undefined) {
        diag.error = "no-session-object";
        return { ...diag, view: null };
      }
      if (!diag.projections) {
        diag.error = "no-projections";
        return { ...diag, view: null };
      }
      const snapshot = projections.snapshot(session, ["memory-turn-kind"]);
      const view = snapshot?.values?.["memory-turn-kind"] ?? null;
      diag.view = view !== null;
      if (view === null) diag.error = "no-view";
      return { ...diag, view };
    } catch (error) {
      diag.error = String(error?.message ?? error);
      return { ...diag, view: null };
    }
  }

  /** 只要值的调用方用这个。 */
  function badgeView(sessionId) {
    return badgeDiag(sessionId).view;
  }

  /** 客户端判错按钮：五条无参命令各调一次；写 correction（turn/machine/corrected/原文）。 */
  function recordCorrection(kind, invocation) {
    // 命令通道的 agent.id 就是 sessionId；统一走 sessionIdOf，先认 session.id。
    const sessionId = sessionIdOf(invocation?.agent);
    const label = KIND_LABELS[kind] ?? kind;
    const diag = badgeDiag(sessionId);
    const view = diag.view;
    const info = turnkind.info(sessionId);
    const turn = view?.turn ?? info?.turn;
    if (turn === undefined) {
      // 诊断行：确认落不了库时，至少留下它卡在哪一环。
      turnkind.log({
        t: "correction-error",
        ts: utcIso(),
        session: sessionId,
        kind,
        reason: diag.error || "no-turn",
        sessions: diag.sessions,
        projections: diag.projections,
        hasView: diag.view !== null,
        hasInfo: info !== undefined,
      });
      return { kind: "error", text: `确认未记录（${diag.error || "no-turn"}）` };
    }
    const machine = view?.kind ?? info?.kind ?? "unknown";
    // mixed 不是协议类型：记成「未判定」+ mixed 标记；其余按所选类。
    const corrected = kind === "mixed" ? "unknown" : kind;
    // 选中的正是机器判的：这是确认，不是纠错——分开记，否则修正样本里混着大量确认（2026-12-07）。
    const confirmed = corrected === machine;
    turnkind.log({
      t: confirmed ? "confirmation" : "correction",
      ts: utcIso(),
      session: sessionId,
      turn,
      machine,
      corrected,
      choice: kind,
      ...(kind === "mixed" ? { mixed: true } : {}),
      text: String(info?.text ?? "").slice(0, 1000),
      source: "command",
      via: view === null ? "map" : "view",
    });
    return { kind: "success", text: confirmed ? `已确认：${label}` : `已改判：${label}（样本已记录）` };
  }

  /** 三条注册：投影 → 命令 → 路由。顺序在这里可见，不靠阅读位置保证。 */
  function register() {
    // 只有**注册真的成功**才算挂上（2026-12-02）：原先先置 true，同步抛错或异步 reject 之后
    // 状态行仍说「投影已挂」，而徽标永远是空的。
    projectionWired = false;
    if (projections !== undefined && typeof projections.register === "function") {
      const passthroughSchema = {
        parse: (value) => value,
        safeParse: (value) => ({ success: true, data: value }),
      };
      try {
        const wired = projections.register({
            key: "memory-turn-kind",
            stateSchema: passthroughSchema,
            init: (header) => ({
              sessionId: String(header?.id ?? ""),
              turn: 0,
              text: "",
              done: false,
              confirm: null,
              pendingCommand: null,
            }),
            apply: (state, event) => {
              if (event?.type === "turn/start") {
                return { ...state, turn: Number(event.data?.turn) || 0, text: "", done: false, confirm: null };
              }
              // 本回合固定：只取 turn/start 后的第一条 user 消息；steering 不改类型。
              if (event?.type === "user/message") {
                if (state.done) return state;
                const text = contentText(event?.data?.content ?? event?.data?.message?.content);
                if (text.trim().length === 0) return state;
                return { ...state, text, done: true };
              }
              // 判错命令的 run/done 由 lib/confirm.mjs 折叠；与本插件无关的事件返回 null。
              const update = commandUpdate(state, event);
              if (update === null) return state;
              return { ...state, pendingCommand: update.pendingCommand, confirm: update.confirm };
            },
            wire: {
              viewSchema: passthroughSchema,
              view: (state) => {
                const result = turnkind.view({ sessionId: state.sessionId, text: state.text });
                const confirm =
                  state.confirm !== null && state.confirm !== undefined && state.confirm.turn === state.turn
                    ? {
                        turn: state.confirm.turn,
                        kind: state.confirm.kind,
                        label: KIND_LABELS[state.confirm.kind] ?? state.confirm.kind,
                      }
                    : null;
                return {
                  kind: result.kind,
                  label: result.label,
                  budget: result.budget,
                  evidence: result.evidence,
                  turn: state.turn,
                  manual: confirm,
                };
              },
            },
            stateVersion: 3,
          });
        projectionWired = true;
        // 注册可能是异步的：以 reject 为准回退，不让状态行说谎。
        if (wired !== undefined && typeof wired.catch === "function") {
          wired.catch(() => {
            projectionWired = false;
          });
        }
      } catch {
        projectionWired = false; // 注册失败不影响宿主；徽标保持空。
      }
    }

    // 判错按钮：五条无参命令（方案 1），走已确认的 client → host 命令通道。
    const commandsService = typeof ctx.get === "function" ? ctx.get("commands") : undefined;
    if (commandsService !== undefined && typeof commandsService.register === "function") {
      for (const [kind, label] of Object.entries(KIND_LABELS)) {
        try {
          commandsService.register({
            name: `memory-correct-${kind}`,
            description: `记忆纠正：把本回合标为${label}（内部命令）`,
            handler: (invocation) => recordCorrection(kind, invocation),
          });
        } catch {
          // 注册失败不影响宿主。
        }
      }
    }

    // 回顾按钮：登记一条审阅请求，由下一回合的回顾子代理处理（不在这里起回合）。
    if (review !== null && commandsService !== undefined && typeof commandsService.register === "function") {
      try {
        commandsService.register({
          name: "memory-review",
          description: "记忆回顾：为本回合登记一条回顾请求（内部命令）",
          handler: (invocation) => {
            const sessionId = sessionIdOf(invocation?.agent);
            if (sessionId === "") return { kind: "error", text: "回顾请求未登记：拿不到会话 id" };
            try {
              const request = review.add(sessionId);
              return { kind: "success", text: `已登记回顾请求（${request.id}）：下回合开头用子代理审阅` };
            } catch (error) {
              return { kind: "error", text: `回顾请求未登记：${String(error?.message ?? error)}` };
            }
          },
        });
      } catch {
        // 注册失败不影响宿主。
      }
    }

    // 客户端徽标的数据口：只回类型，不回正文；同源 GET、只读、无鉴权数据。
    const webServer = typeof ctx.get === "function" ? ctx.get("webServer") : undefined;
    if (webServer !== undefined) {
      // 2026-12-04 已核「ctx.effect 可能缺失」不成立：effect 是 cordis Context 的核心方法
      // （ReflectService.mixin("fiber", ["runtime", "effect"])），插件 apply 收到的是真 Context；
      // 且 apply 抛错只让本插件 failed，不重试、不崩宿主。
      // D-6（2026-12-05）：注册抛错不能带走整个插件激活（那会让工具面整体消失）；
      // 徽标出口降级为不可用，其余工具与守卫照常注册。
      ctx.effect(() => {
        try {
          return webServer.register({
            kind: "exact",
            path: "/memory-turn-kind",
            handler: (req, res) => {
              try {
                const url = new URL(String(req.url ?? "/"), "http://localhost");
                const sessionId = String(url.searchParams.get("session") ?? "");
                // 与徽标同源：直接读投影快照（含 manual）；投影不可用时才回落到本地分类。
                const view = badgeView(sessionId) ?? turnKindFor(sessionId);
                res.statusCode = 200;
                res.setHeader("content-type", "application/json; charset=utf-8");
                res.setHeader("cache-control", "no-store");
                res.end(JSON.stringify(view));
              } catch {
                res.statusCode = 500;
                res.setHeader("content-type", "application/json; charset=utf-8");
                res.end("{}");
              }
            },
          });
        } catch {
          return () => {};
        }
      });
    }
  }

  return {
    register,
    badgeDiag,
    badgeView,
    recordCorrection,
    get projectionWired() {
      return projectionWired;
    },
  };
}
