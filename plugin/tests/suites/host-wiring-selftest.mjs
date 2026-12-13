// 宿主装配：投影 / 命令 / 路由三条注册路径，以及服务缺失时的降级。
//
// 拥有：本套件的断言——注册是否到达宿主、路由是否读同一份投影快照、判错命令是否落日志、
//       没有投影服务时状态行是否报一句。
// 不拥有：按钮的客户端形态（client.js 的 _test 管）、投影折叠语义（turnkind 套件管）。
// 依赖：../harness.mjs（makeHarness/freshRoot/check/runEach）+ lib/confirm.mjs
// covers: index.js

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, freshRoot, PLUGIN, runEach } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { CORRECTION_PREFIX, correctableKinds } from "../../lib/confirm.mjs";
import { kindLabel } from "../../lib/turn-kind.mjs";
import { createHostEdgeWire } from "../../wire/host-edge.mjs";
import { createLoadState } from "../../organs/load-state.mjs";

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = String(body ?? "");
    },
  };
}

async function readWhenWritten(path, needle) {
  // turnkind.log 是 fire-and-forget（appendFile(...).catch），返回时文件可能还没落；
  // 审计可以丢，但测试得等一条写完成后才能断言。
  for (let i = 0; i < 50; i += 1) {
    try {
      const text = readFileSync(path, "utf8");
      if (text.includes(needle)) return text;
    } catch {
      // 文件还没建出来
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return "";
}

function routeView(harness, sessionId) {
  const response = fakeResponse();
  harness.host.routes
    .get("/memory-turn-kind")
    .handler({ url: `/memory-turn-kind?session=${sessionId}` }, response);
  return { status: response.statusCode, body: JSON.parse(response.body) };
}

async function testWiring() {
  const root = freshRoot("hostwire");
  try {
    const agent = { session: { id: "s-wire" } };
    const h = makeHarness(root, agent, { withHost: true });
    check("投影注册到达宿主", h.host.defs.has("memory-turn-kind"));
    const kinds = correctableKinds();
    check(
      "六条判错命令都注册了",
      kinds.every((kind) => h.host.commands.has(`${CORRECTION_PREFIX}${kind}`)),
      kinds.join(","),
    );
    check("回顾命令已注册", h.host.commands.has("memory-review"), [...h.host.commands.keys()].join(","));

    // 投影的 apply 只认事件：投 turn/start 与 user/message，view 的回合号应来自折叠后的 state。
    h.host.push("s-wire", { type: "turn/start", data: { turn: 3 } });
    h.host.push("s-wire", { type: "user/message", data: { content: "帮我找 bug" } });
    const first = routeView(h, "s-wire");
    check(
      "路由读投影快照：回合号来自折叠状态",
      first.status === 200 && first.body.turn === 3,
      JSON.stringify(first.body),
    );
    // 2026-12-10（M-06 / R3 补缺）：宿主一次下发七项词表，客户端只读它。
    // 红例：删掉 wire 的 `kinds: result.kinds,` → 这里 undefined；少一项（如 unknown）→ 顺序/长度红。
    check(
      "投影下发 correctionPrefix（与 lib/confirm.mjs 同一个常量）",
      first.body.correctionPrefix === CORRECTION_PREFIX,
      JSON.stringify(first.body.correctionPrefix ?? null),
    );
    const expectedKindIds = ["verification", "decision", "production", "divergence", "continuation", "mixed", "unknown"];
    check(
      "投影下发 kinds 七项（五个协议 + mixed + unknown）",
      Array.isArray(first.body.kinds) && first.body.kinds.map((item) => item.id).join(",") === expectedKindIds.join(","),
      JSON.stringify(first.body.kinds ?? null),
    );
    check(
      "投影 kinds 的 label 来自 kindLabel（服务端单源）",
      Array.isArray(first.body.kinds) && first.body.kinds.every((item) => item.label === kindLabel(item.id)),
      JSON.stringify(first.body.kinds ?? null),
    );

    const result = await h.host.commands.get("memory-correct-decision").handler({ agent });
    check("判错命令：改判返回已改判", /已改判/.test(String(result?.text ?? "")), JSON.stringify(result));
    const log = await readWhenWritten(join(root, "turn-kinds.jsonl"), '"corrected":"decision"');
    check(
      "correction 落日志（corrected=decision、source=command）",
      log.includes('"corrected":"decision"') && log.includes('"source":"command"'),
      log.slice(-240),
    );
    // 2026-12-07：选中的正是机器判的那类 → 记确认，不进 correction 集。
    const confirmResult = await h.host.commands.get("memory-correct-verification").handler({ agent });
    check("判错命令：同类再点返回已确认", /已确认/.test(String(confirmResult?.text ?? "")), JSON.stringify(confirmResult));
    const confirmLog = await readWhenWritten(join(root, "turn-kinds.jsonl"), '"t":"confirmation"');
    check(
      "confirmation 落日志且不是 correction",
      confirmLog.includes('"t":"confirmation"') &&
        confirmLog.includes('"corrected":"verification"') &&
        confirmLog.includes('"choice":"verification"'),
      confirmLog.slice(-240),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testLateHostServices() {
  // 2026-12-10（接线端口）：wire 的三个服务可能在 apply 之后才 ACTIVE（宿主把同一棵树的条目
  // 放在 Promise.all 里并发挂载）。注入写成值 = 整场缺失；写成取值函数 + register() 幂等，
  // 第一次状态行组装（生产里是 agent/pre-step）就会补上。
  const root = freshRoot("hostwire-late");
  try {
    const agent = { session: { id: "s-wire-late" } };
    const h = makeHarness(root, agent, {
      withHost: true,
      hostLate: ["sessionProjections", "commands", "webServer"],
    });
    // 前提：apply 期三个服务都不可见，三条注册确实都没到达宿主（否则下面的绿是白送的）。
    check(
      "迟到就绪：apply 期三条注册都不到宿主",
      !h.host.defs.has("memory-turn-kind") &&
        h.host.commands.size === 0 &&
        h.host.routes.size === 0 &&
        h.status().includes("宿主未注入投影服务"),
      JSON.stringify({ defs: [...h.host.defs.keys()], commands: [...h.host.commands.keys()] }),
    );
    for (const name of ["sessionProjections", "commands", "webServer"]) h.releaseHost(name);
    // 生产里每回合第一步都组装状态行；迟到窗口在那时补注册。
    const status = h.status();
    check(
      "投影在迟到就绪后注册到达宿主",
      h.host.defs.has("memory-turn-kind") && !status.includes("宿主未注入投影服务"),
      JSON.stringify({ status, defs: [...h.host.defs.keys()] }),
    );
    const kinds = correctableKinds();
    check(
      "六条判错命令在迟到就绪后都注册了",
      kinds.every((kind) => h.host.commands.has(`${CORRECTION_PREFIX}${kind}`)) && h.host.commands.has("memory-review"),
      [...h.host.commands.keys()].join(","),
    );
    check("路由在迟到就绪后注册到达宿主", h.host.routes.has("/memory-turn-kind"), [...h.host.routes.keys()].join(","));
    const lateView = routeView(h, "s-wire-late");
    check(
      "迟到就绪后投影仍下发 kinds 七项",
      Array.isArray(lateView.body.kinds) && lateView.body.kinds.length === 7,
      JSON.stringify(lateView.body.kinds ?? null),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testProfilePatchLate() {
  // 2026-12-10（P2）：profileContext 在 apply 期可能还没 ACTIVE（宿主 Promise.all 并发挂载）。
  // patchPath 现取 + 状态行补写；把注入改回 apply 期的值 → memory-root.json 永不出现、分叉检测静默。
  const root = freshRoot("hostwire-patch");
  const profileDir = mkdtempSync(join(tmpdir(), "mem-profile-"));
  const cliDir = mkdtempSync(join(tmpdir(), "mem-cli-"));
  const savedProfileDir = process.env.DSH_PROFILE_DIR;
  try {
    // CLI 来源与宿主来源分叉：状态行应报不一致。
    process.env.DSH_PROFILE_DIR = cliDir;
    let service;
    const agent = { session: { id: "s-patch-late" } };
    const h = makeHarness(root, agent, {
      withHost: true,
      hostService: (name) => (name === "profileContext" ? service : undefined),
    });
    const hintPath = join(profileDir, "memory-root.json");
    const before = h.status();
    check(
      "profileContext 未就绪时不写 memory-root.json",
      !existsSync(hintPath) && !before.includes("profile patch 路径不一致"),
      before.slice(0, 240),
    );
    service = { patchPath: join(profileDir, "cordis.patch.yml") };
    const after = h.status();
    check(
      "profileContext 晚就绪后 memory-root.json 写到 patch 旁",
      existsSync(hintPath) && JSON.parse(readFileSync(hintPath, "utf8")).root === root,
      existsSync(hintPath) ? readFileSync(hintPath, "utf8").slice(0, 240) : "（文件不存在）",
    );
    check(
      "profileContext 晚就绪后状态行报 patch 来源不一致",
      after.includes("profile patch 路径不一致") && after.includes("宿主"),
      after.slice(0, 240),
    );
  } finally {
    if (savedProfileDir === undefined) delete process.env.DSH_PROFILE_DIR;
    else process.env.DSH_PROFILE_DIR = savedProfileDir;
    rmSync(root, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
    rmSync(cliDir, { recursive: true, force: true });
  }
}

async function testProjectionSkipsInjectedUserMessage() {
  // 2026-12-09（HS-1）：投影折叠 user/message 时只看 content，不看 source.kind。
  // 插件自己在 agent/pre-step 注入的那条 user 消息（source.kind=memory-graph）于是可能在
  // 「首条外部消息为空文本 + 重载」时占住 state.text，把状态行正文当成本轮用户输入分类。
  const root = freshRoot("hostwire-injected");
  try {
    const agent = { session: { id: "s-wire-injected" } };
    const h = makeHarness(root, agent, { withHost: true });
    h.host.push("s-wire-injected", { type: "turn/start", data: { turn: 4 } });
    h.host.push("s-wire-injected", {
      type: "user/message",
      data: {
        source: { kind: "memory-graph", form: "status" },
        message: { content: [{ type: "text", text: "〔本轮：工具步 1。〕\n本轮类型（机器粗判）：验证型（依据：检查）" }] },
      },
    });
    // 首条外部消息是空文本（贴图 / 自动回合）：这一轮没有可分类的用户文本。
    h.host.push("s-wire-injected", { type: "user/message", data: { content: [{ type: "text", text: "" }] } });
    const view = routeView(h, "s-wire-injected");
    check(
      "插件注入的 user 消息不成为用户输入",
      view.status === 200 && view.body.kind === "unknown" && view.body.turn === 4,
      JSON.stringify(view.body),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testNoHost() {
  const root = freshRoot("hostnone");
  try {
    const h = makeHarness(root);
    // 状态行在 context（动态面），不在 section（静态面）——2026-12-01 起。
    const status = h.status();
    check(
      "没有投影服务时状态行报一句",
      status.includes("宿主未注入投影服务，徽标不可用"),
      status,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testProjectionFailure() {
  // 2026-12-02：只有注册真的成功才算「投影已挂」。原先先置 true 再注册，同步抛错或异步 reject
  // 之后状态行仍说已挂，而徽标永远是空的。
  const make = (projections) =>
    createHostEdgeWire({
      ctx: { agents: undefined, get: (name) => (name === "sessionProjections" ? projections : undefined) },
      turnkind: { view: () => ({ kind: "unknown", label: "", budget: "", evidence: [] }) },
      sessionIdOf: () => "s-wire",
      utcIso: () => "2026-12-02T00:00:00.000Z",
      review: null,
    });

  const throwsWire = make({ register: () => { throw new Error("boom"); } });
  throwsWire.register();
  check("投影同步抛错：不算已挂", throwsWire.projectionWired === false, String(throwsWire.projectionWired));

  const rejectsWire = make({ register: async () => { throw new Error("boom"); } });
  rejectsWire.register();
  await Promise.resolve();
  await Promise.resolve();
  check("投影异步 reject：回退成没挂", rejectsWire.projectionWired === false, String(rejectsWire.projectionWired));

  const okWire = make({ register: async () => {} });
  okWire.register();
  check("投影注册成功：算已挂", okWire.projectionWired === true, String(okWire.projectionWired));
}

async function testLoadState() {
  // 2026-12-05（6.1）：apply 成功写 loaded；失败写 failed（器官的 write 单测，apply 抛错路径难造）。
  const root = freshRoot("load-state");
  try {
    makeHarness(root);
    const state = JSON.parse(readFileSync(join(root, "load-state.json"), "utf8"));
    const version = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8")).version;
    check(
      "加载成功写 load-state（phase=loaded、版本、pid）",
      state.phase === "loaded" && state.version === version && state.pid === process.pid,
      JSON.stringify(state),
    );
    check("loadedAt 是可解析时间", Number.isFinite(Date.parse(state.loadedAt)), String(state.loadedAt));
    const store = createLoadState({ root });
    store.write({ phase: "failed", error: "boom", stack: "x", version, time: state.loadedAt });
    check(
      "加载失败的状态可读回（phase=failed + error）",
      store.read().phase === "failed" && store.read().error === "boom",
      JSON.stringify(store.read()),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testWaitForActivation() {
  // 2026-12-05（6.2）：桩触发两条路径——load-state 不更新（插件没起来）/ 新实例晚于 marker。
  const root = freshRoot("activation");
  try {
    const store = createLoadState({ root });
    const stale = await store.waitForActivation({ sinceMs: Date.now() + 60_000, timeoutMs: 120, intervalMs: 20 });
    check("load-state 不更新 → 判定未激活", stale.ok === false, JSON.stringify(stale));
    const since = Date.now();
    store.write({
      phase: "loaded",
      version: "test",
      pid: process.pid,
      loadedAt: new Date(since + 50).toISOString(),
    });
    const fresh = await store.waitForActivation({ sinceMs: since, timeoutMs: 500, intervalMs: 20 });
    check("新实例的 loaded 晚于 marker → 判定激活", fresh.ok === true && fresh.state.version === "test", JSON.stringify(fresh));
    // 旧的 loaded（早于 marker）不算激活。
    const oldSince = Date.parse(String(fresh.state.loadedAt)) + 1;
    const tooOld = await store.waitForActivation({ sinceMs: oldSince, timeoutMs: 100, intervalMs: 20 });
    check("旧的 loaded 早于 marker 不算激活", tooOld.ok === false, JSON.stringify(tooOld));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = [
  "index.js",
  "wire/host-edge.mjs",
  "organs/load-state.mjs",
  "lib/load-state.mjs",
  "lib/confirm.mjs",
  "lib/turn-kind.mjs",
];

async function testCorrectionCommandSameSource() {
  // 2026-12-10（E-07 / A-3，批 5.6）：宿主注册的命令名与 client 用下发前缀拼出的命令逐字相同。
  // 红例：client 自拼前缀且两处值不同（不同 prefix 常量）→ 逐字比较红；宿主改拼错 → 红。
  const root = freshRoot("hostwire-prefix");
  try {
    const agent = { session: { id: "s-prefix" } };
    const h = makeHarness(root, agent, { withHost: true });
    const registered = [...h.host.commands.keys()].filter((name) => name.startsWith(CORRECTION_PREFIX));
    check("A-3 宿主注册了六条判错命令", registered.length === 6, registered.join(","));
    // 与 host-boundary 同一种加载方式：读 client.js，拿 factory 的 _test。
    const source = readFileSync(join(PLUGIN, "client.js"), "utf8");
    let captured = null;
    const window = { __ModuleLoader__: { load: (spec) => { captured = spec; } } };
    new Function("window", source)(window);
    const React = { createElement: () => null, useState: () => [null, () => undefined], useEffect: () => undefined };
    const mod = captured?.factory((id) => {
      if (id === "react") return React;
      throw new Error(`unexpected require: ${id}`);
    });
    const api = mod?._test;
    check("A-3 client 暴露 confirmArgs", typeof api?.confirmArgs === "function", "");
    if (typeof api?.confirmArgs === "function") {
      const mismatched = registered.filter((name) => {
        const kind = name.slice(CORRECTION_PREFIX.length);
        return api.confirmArgs("s-prefix", kind, { correctionPrefix: CORRECTION_PREFIX })[1] !== `/${name}`;
      });
      check(
        "A-3 宿主注册名与 client 拼出的命令逐字相同",
        registered.length > 0 && mismatched.length === 0,
        mismatched
          .map((name) => `${name} vs ${api.confirmArgs("s-prefix", name.slice(CORRECTION_PREFIX.length), { correctionPrefix: CORRECTION_PREFIX })[1]}`)
          .join("；"),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "testWiring",
    asserts: [
      "投影注册到达宿主",
      "六条判错命令都注册了",
      "回顾命令已注册",
      "路由读投影快照：回合号来自折叠状态",
      "投影下发 correctionPrefix（与 lib/confirm.mjs 同一个常量）",
      "投影下发 kinds 七项（五个协议 + mixed + unknown）",
      "投影 kinds 的 label 来自 kindLabel（服务端单源）",
      "判错命令：改判返回已改判",
      "correction 落日志（corrected=decision、source=command）",
      "判错命令：同类再点返回已确认",
      "confirmation 落日志且不是 correction",
    ],
    run: async () => {
      await prologue();
      await testWiring();
    },
  },
  {
    name: "testLateHostServices",
    asserts: [
      "迟到就绪：apply 期三条注册都不到宿主",
      "投影在迟到就绪后注册到达宿主",
      "六条判错命令在迟到就绪后都注册了",
      "路由在迟到就绪后注册到达宿主",
      "迟到就绪后投影仍下发 kinds 七项",
    ],
    run: async () => {
      await prologue();
      await testLateHostServices();
    },
  },
  {
    name: "testProfilePatchLate",
    asserts: [
      "profileContext 未就绪时不写 memory-root.json",
      "profileContext 晚就绪后 memory-root.json 写到 patch 旁",
      "profileContext 晚就绪后状态行报 patch 来源不一致",
    ],
    run: async () => {
      await prologue();
      await testProfilePatchLate();
    },
  },
  {
    name: "testProjectionSkipsInjectedUserMessage",
    asserts: [
      "插件注入的 user 消息不成为用户输入",
    ],
    run: async () => {
      await prologue();
      await testProjectionSkipsInjectedUserMessage();
    },
  },
  {
    name: "testNoHost",
    asserts: [
      "没有投影服务时状态行报一句",
    ],
    run: async () => {
      await prologue();
      await testNoHost();
    },
  },
  {
    name: "testProjectionFailure",
    asserts: [
      "投影同步抛错：不算已挂",
      "投影异步 reject：回退成没挂",
      "投影注册成功：算已挂",
    ],
    run: async () => {
      await prologue();
      await testProjectionFailure();
    },
  },
  {
    name: "testLoadState",
    asserts: [
      "加载成功写 load-state（phase=loaded、版本、pid）",
      "loadedAt 是可解析时间",
      "加载失败的状态可读回（phase=failed + error）",
    ],
    run: async () => {
      await prologue();
      await testLoadState();
    },
  },
  {
    name: "testWaitForActivation",
    asserts: [
      "load-state 不更新 → 判定未激活",
      "新实例的 loaded 晚于 marker → 判定激活",
      "旧的 loaded 早于 marker 不算激活",
    ],
    run: async () => {
      await prologue();
      await testWaitForActivation();
    },
  },
  {
    name: "testCorrectionCommandSameSource",
    asserts: [
      "A-3 宿主注册了六条判错命令",
      "A-3 client 暴露 confirmArgs",
      "A-3 宿主注册名与 client 拼出的命令逐字相同",
    ],
    run: async () => {
      await prologue();
      await testCorrectionCommandSameSource();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
