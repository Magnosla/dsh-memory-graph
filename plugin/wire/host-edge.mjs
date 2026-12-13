// 回合类型的宿主装配（wire）：徽标诊断、投影注册、判错命令、读路由。
//
// 从 index.js 搬出（2026-11-14）。为什么是 wire 不是器官：它不持状态、不读文件，
// 只收宿主服务并把器官的输出翻译成宿主契约（投影 schema / 命令 / HTTP）。
// 架构 §2.1 管的是 flows（编排、不碰宿主）；这里是反向的——只碰宿主、不编排器官。
//
// 拥有：badgeDiag/badgeView（读投影快照）、recordCorrection（写 correction 日志）、
//       投影注册、五条判错命令、/memory-turn-kind 路由。
// 不拥有：回合分类（organs/turn-kind）、日志文件、组合根。
// 依赖：lib/confirm.mjs（CORRECTION_PREFIX/commandUpdate/correctableKinds）、lib/turn-kind.mjs（kindLabel）、
//       lib/host-text.mjs（contentText/latestUserTextFromSession）。
// 契约：createBadgeWire({ ctx, turnkind, sessionIdOf, utcIso }) →
//   { register(), badgeDiag(id), badgeView(id), recordCorrection(kind, invocation), projectionWired }
//   register() 幂等：宿主服务缺失时静默跳过，晚到后由 statusText 再调一次补注册；
//   projectionWired 会说真话（状态行据此报一句）。
import { CORRECTION_PREFIX, commandUpdate, correctableKinds } from "../lib/confirm.mjs";
import { kindLabel } from "../lib/turn-kind.mjs";
import { contentText, isInternalSource, latestUserTextFromSession } from "../lib/host-text.mjs";
import { flat } from "../lib/format.mjs";
import { HOST_SERVICES, serviceOf } from "./host.mjs";

export function createHostEdgeWire({ ctx, turnkind, sessionIdOf, utcIso, review = null }) {
  // 2026-12-10（接线端口）：宿主服务一律**使用时现取**——apply 期这些服务可能还没 ACTIVE
  // （宿主把同一棵树的条目放在一个 Promise.all 里并发挂载，m_387e5d74）；锁成值会让投影 /
  // 命令 / 路由整场缺失，而迟到窗口在测试里也红不了。取不到返回 undefined，调用方照旧降级；
  // 取法本身在 wire/host.mjs 的 serviceOf（门是唯一实现）。
  let projectionWired = false;
  // 每个目标最多注册一次；服务晚到时由 index 的 statusText() 再调 register()——生产里每回合
  // 第一步都会组装状态行，所以迟到窗口会在第一次组装时补上，而不是整场缺失。
  let projectionTried = false;
  let commandsTried = false;
  let routeTried = false;

  /** 给客户端徽标用：有内存判定就用，没有就从 session 的最后一条 user 消息补算。 */
  function turnKindFor(sessionId) {
    const id = String(sessionId ?? "").trim();
    const agent = id.length > 0 ? serviceOf(ctx, HOST_SERVICES.agents)?.get?.(id) : undefined;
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
      const service = serviceOf(ctx, HOST_SERVICES.sessions);
      // 投影也现取：徽标与修复后的注册读的是同一个服务实例。
      const projections = serviceOf(ctx, HOST_SERVICES.sessionProjections);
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
    const label = kindLabel(kind);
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

  /**
   * 三条注册：投影 → 命令 → 路由。顺序在这里可见，不靠阅读位置保证。
   * 幂等：服务已在时只接一次；服务晚到时由下一次 register() 接着试（index 的 statusText 每回合调）。
   */
  function register() {
    registerProjection();
    registerCommands();
    registerRoute();
  }

  function registerProjection() {
    if (projectionTried) return;
    const projections = serviceOf(ctx, HOST_SERVICES.sessionProjections);
    if (projections === undefined) return; // 晚到：留着下次再试
    projectionTried = true;
    // 只有**注册真的成功**才算挂上（2026-12-02）：原先先置 true，同步抛错或异步 reject 之后
    // 状态行仍说「投影已挂」，而徽标永远是空的。
    projectionWired = false;
    if (typeof projections.register === "function") {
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
                // 2026-12-09（HS-1）：宿主 reminder 与本插件 pre-step 注入的 user 消息不是用户输入。
                // 判据复用 lib/host-text.mjs 的 isInternalSource——这里抄一份的话，memory-graph 那条
                // （index 的 agent/pre-step 注入的状态行）就会在「首条外部消息为空文本 + 重载」时
                // 占住 state.text，把状态行正文当成本轮用户输入分类。
                const source = event?.data?.message?.source ?? event?.data?.source;
                if (isInternalSource(source)) return state;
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
                        label: kindLabel(state.confirm.kind),
                      }
                    : null;
                return {
                  kind: result.kind,
                  label: result.label,
                  budget: result.budget,
                  evidence: result.evidence,
                  // 2026-12-11（H1）：混合型不是协议类型，但徽标/判错菜单要它——turnkind.view
                  // 判出 mixed 时随投影透传；非 mixed 时**不出现这个键**。不能写成 undefined：
                  // 宿主事件转发要求 lossless JSON，undefined 会被拒（2026-12-11 事故：
                  // `api-session/added ... is not lossless JSON data`，子代理创建失败）。
                  ...(result.mixed === true ? { mixed: true } : {}),
                  turn: state.turn,
                  manual: confirm,
                  // 词表随投影一次下发（2026-12-10 M-06）：客户端的徽标/工具提示/判错菜单都从它取，
                  // 客户端只剩按 id 查颜色，不再自带任何中文标签。
                  kinds: result.kinds,
                  // 判错命令前缀也随投影下发（2026-12-10 E-07）：客户端按 id 拼命令，
                  // 服务端只由 lib/confirm.mjs 的 CORRECTION_PREFIX 提供，client 不再持字面量。
                  correctionPrefix: CORRECTION_PREFIX,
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
  }

  function registerCommands() {
    if (commandsTried) return;
    const commandsService = serviceOf(ctx, HOST_SERVICES.commands);
    if (commandsService === undefined) return; // 晚到：留着下次再试
    commandsTried = true;
    // 判错按钮：五条无参命令（方案 1），走已确认的 client → host 命令通道。
    if (typeof commandsService.register === "function") {
      // 2026-12-10（P6）：命令集合由 correctableKinds() 枚举，标签走 kindLabel。
      for (const kind of correctableKinds()) {
        const label = kindLabel(kind);
        try {
          commandsService.register({
            name: `${CORRECTION_PREFIX}${kind}`,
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
              return { kind: "error", text: `回顾请求未登记：${flat(String(error?.message ?? error))}` };
            }
          },
        });
      } catch {
        // 注册失败不影响宿主。
      }
    }
  }

  function registerRoute() {
    if (routeTried) return;
    // 客户端徽标的数据口：只回类型，不回正文；同源 GET、只读、无鉴权数据。
    const webServer = serviceOf(ctx, HOST_SERVICES.webServer);
    if (webServer === undefined) return; // 晚到：留着下次再试
    routeTried = true;
    if (typeof webServer.register === "function") {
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
