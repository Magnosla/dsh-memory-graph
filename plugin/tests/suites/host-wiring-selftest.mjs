// 宿主装配：投影 / 命令 / 路由三条注册路径，以及服务缺失时的降级。
//
// 拥有：本套件的断言——注册是否到达宿主、路由是否读同一份投影快照、判错命令是否落日志、
//       没有投影服务时状态行是否报一句。
// 不拥有：按钮的客户端形态（client.js 的 _test 管）、投影折叠语义（turnkind 套件管）。
// 依赖：../harness.mjs（makeHarness/freshRoot/check/runEach）+ lib/confirm.mjs
// covers: index.js

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, freshRoot, makeHarness, runEach } from "../harness.mjs";
import { KIND_LABELS } from "../../lib/confirm.mjs";
import { createHostEdgeWire } from "../../wire/host-edge.mjs";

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
      "五条判错命令都注册了",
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
    check("判错命令返回已确认", /已确认/.test(String(result?.text ?? "")), JSON.stringify(result));
    const log = await readWhenWritten(join(root, "turn-kinds.jsonl"), '"corrected":"decision"');
    check(
      "correction 落日志（corrected=decision、source=command）",
      log.includes('"corrected":"decision"') && log.includes('"source":"command"'),
      log.slice(-240),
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

export const covers = ["index.js", "wire/host-edge.mjs"];

export async function run() {
  await runEach([
    ["testWiring", testWiring],
    ["testNoHost", testNoHost],
    ["testProjectionFailure", testProjectionFailure],
  ]);
}
