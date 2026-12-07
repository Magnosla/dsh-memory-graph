// 宿主装配：投影 / 命令 / 路由三条注册路径，以及服务缺失时的降级。
//
// 拥有：本套件的断言——注册是否到达宿主、路由是否读同一份投影快照、判错命令是否落日志、
//       没有投影服务时状态行是否报一句。
// 不拥有：按钮的客户端形态（client.js 的 _test 管）、投影折叠语义（turnkind 套件管）。
// 依赖：../harness.mjs（makeHarness/freshRoot/check/runEach）+ lib/confirm.mjs
// covers: index.js

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, freshRoot, makeHarness, PLUGIN, runEach } from "../harness.mjs";
import { KIND_LABELS } from "../../lib/confirm.mjs";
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
    const kinds = Object.keys(KIND_LABELS);
    check(
      "六条判错命令都注册了",
      kinds.every((kind) => h.host.commands.has(`memory-correct-${kind}`)),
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

export const covers = ["index.js", "wire/host-edge.mjs", "organs/load-state.mjs", "lib/load-state.mjs"];

export async function run() {
  await runEach([
    ["testWiring", testWiring],
    ["testNoHost", testNoHost],
    ["testProjectionFailure", testProjectionFailure],
    ["testLoadState", testLoadState],
    ["testWaitForActivation", testWaitForActivation],
  ]);
}
