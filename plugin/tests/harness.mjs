// harness：测试共用的夹具与报告（所有套件只共享这一份）。
//
// 拥有：进程内唯一的计数（tally）、临时根目录、harness 构造、PLUGIN 路径。
// 不拥有：具体断言（各套件）、场景编排（selftest.mjs）、被搬走的测试。
// 依赖：apply（index.js）、node:fs/os/path/url。
// 契约：check(name, condition, detail)、skip(name, reason)、freshRoot(label)、makeHarness(root, agent, options)、tally、PLUGIN、HERE。

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { apply } from "../index.js";
import { areaNodeOf } from "../lib/area-table.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN = join(HERE, "..");
export const tally = { passed: 0, skipped: [], failures: [] };

/**
 * 由 label 派生一个稳定的 uuid（v4 形状）作为夹具 id（2026-12-02）。
 * 为什么不再用 `m_old` 这种手写 id：写路径改 strict 之后，validateGraph 会拒非 uuid 的 id——
 * 夹具要合法，同时还得在断言里认得出是哪一条，所以用「label → 确定性 uuid」。
 */
export function testId(label) {
  const hex = createHash("sha256").update(String(label)).digest("hex");
  return `m_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 直接改 graph.json（测试要造"手工改过"的状态时用；改完新建 harness 才会读进去）。 */
export function patchGraph(root, fn) {
  const path = join(root, "graph.json");
  const data = JSON.parse(readFileSync(path, "utf8"));
  fn(data);
  writeFileSync(path, JSON.stringify(data), "utf8");
}

/** 改单个节点：patchNode(root, id, { status: "archived" }) */
export function patchNode(root, id, patch) {
  patchGraph(root, (data) => {
    const node = data.nodes.find((item) => item && item.id === id);
    if (node === undefined) throw new Error(`graph.json 里没有 ${id}`);
    Object.assign(node, patch);
  });
}

/** 崩溃信息里认得出的坑 → 一句「该改什么」。只认确定的那几种，不猜。 */
export function errorHint(message) {
  const text = String(message ?? "");
  if (/before initialization/.test(text)) {
    return "（TDZ：辅助函数或常量在定义之前被用了——把它提到模块顶层、放在所有调用之前。）";
  }
  return "";
}

// 每条测试单独 try/catch：一条抛错只记成它自己的失败，不带走同套后面的断言。
// 没有这层，变异导致某条测试中途抛错时，后面真正的目标断言根本没机会红——
// 变异检查会看到"崩了但没有 FAIL"（2026-11-14 Phase 3.5 的 M2 就是这样暴露的）。
export async function runEach(entries) {
  for (const [name, fn] of entries) {
    try {
      await fn();
    } catch (error) {
      const message = String(error?.message ?? error);
      const hint = errorHint(message);
      tally.failures.push(`${name} 崩溃：${message}${hint}`);
      console.log(`  CRASH ${name}：${message}${hint}`);
    }
  }
}

// 默认不逐条打印通过项：一屏 700+ 行没人看（2026-11-22 用户提）。
// gate 的基线要全部断言名，所以 verify 跑 selftest 时始终带 --verbose；人调试时也可 `--only=<套件> --verbose`。
let showOk = false;
export function setShowOk(value) {
  showOk = value === true;
}

export function check(name, condition, detail = "") {
  if (condition) {
    tally.passed += 1;
    if (showOk) console.log(`  ok    ${name}`);
    return;
  }
  tally.failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}

/**
 * 跳过一条断言（2026-12-02，M-10④）：**不计数**。
 * 之前两处「副本里没有数据 / 变异在跑」用 check(name, true) 记成通过，通过数里混着没跑的项——
 * 加一条断言等于通过数 +1，跳过也 +1，两者分不开。跳过固定打印，否则「跳过」会静默消失。
 */
export function skip(name, reason = "") {
  tally.skipped.push(reason ? `${name} — ${reason}` : name);
  console.log(`  skip  ${name}${reason ? ` — ${reason}` : ""}`);
}

/**
 * 「包含」断言：失败时说缺了哪句话，而不是把整段值倒出来（2026-12-01）。
 * needle 可给多个：`checkHas(name, actual, ["状态：", "本次运行"])`。
 */
export function checkHas(name, actual, needle) {
  const needles = Array.isArray(needle) ? needle : [needle];
  const text = String(actual ?? "");
  const missing = needles.filter((item) => !text.includes(item));
  if (missing.length === 0) {
    check(name, true);
    return;
  }
  const head = text.replace(/\s+/g, " ").slice(0, 120);
  check(name, false, `缺少「${missing.join("」「")}」；实际前 120 字：${head || "（空）"}`);
}

export function freshRoot(label) {
  const root = mkdtempSync(join(tmpdir(), `memgraph-${label}-`));
  // 故意不写 inject.json：默认 root 没有注入文件，staticInjectionText 走「协议缺失」分支。
  // 注入相关的断言在 testInjection 里自建 root 与 inject.json。
  // 2026-12-09：区是图上的 kind=area 节点，夹具不再写 areas.json。
  // 两个区固定给所有套件用：系统（可召回，关键词 沙箱）与 插件（不可召回，关键词 插件）。
  const ts = "2026-11-30T00:00:00.000Z";
  writeFileSync(
    join(root, "graph.json"),
    JSON.stringify({
      version: 1,
      savedAt: "",
      nodes: [
        areaNodeOf({ id: testId("m_area_system"), key: "系统", desc: "t", recallable: true, keywords: ["沙箱"], ts }),
        areaNodeOf({ id: testId("m_area_plugin"), key: "插件", desc: "t", recallable: false, keywords: ["插件"], ts }),
      ],
    }),
    "utf8",
  );
  writeFileSync(join(root, "diary.jsonl"), "", "utf8");
  return root;
}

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
