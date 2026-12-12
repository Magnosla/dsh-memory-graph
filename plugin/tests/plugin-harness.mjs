// plugin-harness：需要插件入口（apply）的测试夹具。
//
// 从 tests/harness.mjs 拆出（2026-12-12）：公共断言工具不该静态依赖 ../index.js——
// 否则「只改 index.js 闭包外的东西」也会因为所有套件 import harness 而被全量选中。
// 使用者必须从本模块 import makeHarness；tests/suites/*.mjs 有静态断言盯着。
import { join } from "node:path";
import { apply } from "../index.js";

// 假宿主服务：只实现插件真正用到的四个端口，语义对齐宿主（register 返回 Promise）。
// 为什么要有它：投影/命令/路由三条注册路径此前在测试里走不到——harness 的 ctx 没有 get，
// 所有 `typeof ctx.get === "function"` 分支都是空的（评审 2026-11-14 §四.1）。
function createFakeHost(workingDirectory = undefined) {
  const sessions = new Map();
  const defs = new Map();
  const events = new Map();
  const commands = new Map();
  const routes = new Map();
  const services = {
    ...workingDirectory === undefined ? {} : { workingDirectory },
    sessions: { get: (id) => sessions.get(id) },
    sessionProjections: {
      register: async (def) => {
        defs.set(def.key, def);
      },
      snapshot: (session, keys) => {
        const values = {};
        for (const key of keys ?? [...defs.keys()]) {
          const def = defs.get(key);
          if (def === undefined) continue;
          let state = def.init({ id: session?.id });
          for (const event of events.get(session?.id) ?? []) {
            const next = def.apply(state, event);
            if (next !== null && next !== undefined) state = next;
          }
          if (typeof def.wire?.view === "function") values[key] = def.wire.view(state);
        }
        return { values };
      },
    },
    commands: {
      register: (command) => {
        commands.set(command.name, command);
      },
    },
    webServer: {
      register: (route) => {
        routes.set(route.path, route);
        return () => {};
      },
    },
  };
  return {
    services,
    defs,
    commands,
    routes,
    /** 造一条会话并投递一个事件（投影的 apply 按投递顺序折叠）。 */
    push(sessionId, event) {
      if (!sessions.has(sessionId)) sessions.set(sessionId, { id: sessionId });
      const list = events.get(sessionId) ?? [];
      list.push(event);
      events.set(sessionId, list);
    },
  };
}

/**
 * 造一个假 ctx.get：host 自带的五个端口之外，允许套件按名字注入服务（`options.hostService`）。
 * 为什么要有这个口：index.js 的接线（比如把 sandboxPolicy 写成取值函数还是值）只有经由
 * ctx.get 才看得见；直接给 createPsTool 传 lambda 会绕过接线，接错也全绿。
 * @param {string} name 服务名
 * @returns {unknown} 服务实例（可能先 undefined，后就绪）
 */
function hostServiceOf(host, options, name) {
  return host.services[name] ?? options.hostService?.(name);
}

export function makeHarness(root, agent = undefined, options = {}) {
  const tools = new Map();
  const handlers = new Map();
  const guards = [];
  let sectionProvider = "";
  let contextProvider = "";
  const host = options.withHost === true ? createFakeHost(options.workingDirectory) : undefined;
  // 迟到窗口（2026-12-10）：这些服务在 apply 期对 ctx.get 不可见（模拟宿主 Promise.all 并发挂载
  // 时本插件先跑），releaseHost(name) 之后才可见。默认空集，既有测试的行为不变。
  const lateHidden = new Set(Array.isArray(options.hostLate) ? options.hostLate : []);
  const ctx = {
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition);
        return () => {};
      },
      guard: (guard) => {
        guards.push(guard);
        return () => {
          const at = guards.indexOf(guard);
          if (at >= 0) guards.splice(at, 1);
        };
      },
    },
    systemPrompt: {
      section: (section) => {
        sectionProvider = section.text;
        return () => {};
      },
      context: (spec) => {
        contextProvider = spec.text;
        return () => {};
      },
    },
    agents: { currentInitiator: () => agent },
    effect: (fn) => {
      const dispose = fn();
      return typeof dispose === "function" ? dispose : () => {};
    },
    on: (name, handler) => {
      handlers.set(name, handler);
      return () => {};
    },
    ...(host === undefined
      ? {}
      : {
          get: (name) => (lateHidden.has(name) ? undefined : hostServiceOf(host, options, name)),
        }),
  };
  const api = apply(ctx, { root, diaryIndex: join(root, "diary.jsonl"), ...options });
  return {
    call: (name, args, exec = {}) => tools.get(name).execute(args, exec),
    names: () => [...tools.keys()],
    guard: (exec) => {
      for (const guard of guards) {
        const reason = guard(exec);
        if (typeof reason === "string" && reason.length > 0) return reason;
      }
      return undefined;
    },
    fire: (name, ...args) => {
      const handler = handlers.get(name);
      return handler === undefined ? Promise.resolve() : Promise.resolve(handler(...args));
    },
    section: () => (typeof sectionProvider === "function" ? sectionProvider() : sectionProvider),
    // 2026-12-03：状态行不再走 systemPrompt.context（宿主整块重发），改由 agent/pre-step 消息承载；
    // 测试直接读 apply 返回的 statusText()，与注入用的是同一份组装。
    status: () => String(api?.statusText?.() ?? ""),
    render: (name, args, value) =>
      ((tools.get(name)?.output?.render?.(args, value)) ?? [])
        .map((block) => String(block?.text ?? ""))
        .join("\n"),
    has: (name) => tools.has(name),
    schema: (name) => tools.get(name)?.parameters,
    /** 让一个在 apply 期被隐藏的服务「就绪」：此后 ctx.get(name) 才看得见它。 */
    releaseHost: (name) => lateHidden.delete(name),
    host,
  };
}
