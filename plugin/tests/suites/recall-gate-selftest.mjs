// 召回门 / 回合门：没检索就不许动写类工具（文件/记忆/日记）、不许安静收尾。
// 惩罚已删（2026-11-21）：不再记 miss、不再归档，只剩 steer 把回合留住。
//
// 拥有：这台门与回合的断言。
// 不拥有：usage 的记账规则（usage-selftest）、状态行文案的其它分支（status-selftest）。
// covers: lib/recall-gate.mjs

import { check, freshRoot, runEach } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRecallGate } from "../../lib/recall-gate.mjs";
import { createReviewRequests } from "../../organs/review-requests.mjs";

export const covers = ["lib/recall-gate.mjs", "organs/review-requests.mjs", "lib/tool-face.mjs"];

const exec = (sessionId) => ({ agent: { session: { id: sessionId } } });

function fakeAgent(sessionId, steered) {
  return {
    session: { id: sessionId },
    steer: async (message) => {
      steered.push(message);
    },
  };
}

async function testGateBlocksUntilSearch() {
  const root = freshRoot("gate");
  try {
    const SESSION = "s-gate";
    const h = makeHarness(root, { session: { id: SESSION } }, {});
    await h.call("memory_write", {
      kind: "fact",
      key: "召回门需要一个能命中的节点",
      summary: "先检索再动别的工具",
      body: "召回门：本回合没检索过就不许用别的工具。",
      provenance: "doc",
    }, exec(SESSION));

    const denied = h.guard({ name: "write", ...exec(SESSION), arguments: {} });
    check("未检索时 write 被拒", typeof denied === "string" && denied.includes("memory_search"), String(denied));
    check(
      "拒绝文案要求自己填 query",
      typeof denied === "string" && denied.includes("query"),
      String(denied),
    );
    check("未检索时 edit / pwsh 也被拒", ["edit", "pwsh"].every(
      (name) => typeof h.guard({ name, ...exec(SESSION), arguments: {} }) === "string",
    ));
    // 2026-12-09：ps 与 pwsh 同参数形状。门名单从 lib/shell-tools.mjs 派生，
    // 换工具时不该再靠「记得回来改 HOST_GATED」才被拦。
    check(
      "未检索时 ps 也被拒",
      typeof h.guard({ name: "ps", ...exec(SESSION), arguments: { command: "echo hi" } }) === "string",
    );
    check("未检索时记忆写工具与 diary_write 也被拒", [
      "memory_write", "memory_test", "memory_link", "memory_unlink", "memory_area", "diary_write",
    ].every((name) => typeof h.guard({ name, ...exec(SESSION), arguments: {} }) === "string"));
    check(
      "未检索时维护工具（restore/set_area/retitle）也被拒",
      ["memory_restore", "memory_set_area", "memory_retitle"].every(
        (name) => typeof h.guard({ name, ...exec(SESSION), arguments: {} }) === "string",
      ),
    );
    check("未检索时 read 放行（纯读不拦）", h.guard({ name: "read", ...exec(SESSION), arguments: {} }) === undefined);
    check("未检索时 glob / grep 放行", ["glob", "grep"].every(
      (name) => h.guard({ name, ...exec(SESSION), arguments: {} }) === undefined,
    ));
    check("memory_cite 放行（记账动作）", h.guard({ name: "memory_cite", ...exec(SESSION), arguments: {} }) === undefined);

    const found = await h.call("memory_search", { query: "召回门 检索" }, exec(SESSION));
    check("检索本身不被门拦", Array.isArray(found.results), JSON.stringify(found).slice(0, 80));
    check("检索之后 write 放行", h.guard({ name: "write", ...exec(SESSION), arguments: {} }) === undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testMissingSearchSteers() {
  // steer 停用中：没检索的回合既不罚也不留回合。恢复 steer 时这条要改成「会 steer」。
  const root = freshRoot("steer");
  try {
    const steered = [];
    const agent = fakeAgent("s-steer", steered);
    const h = makeHarness(root, agent);
    await h.fire("agent/turn-stopping", { agent, turn: 1, signal: undefined });
    check("没检索的回合不 steer（steer 停用中）", steered.length === 0, String(steered.length));
    await h.fire("agent/turn-stopping", { agent, turn: 2, signal: undefined });
    check("多回合也不 steer", steered.length === 0, String(steered.length));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCompliantTurnResetsAndDoesNotSteer() {
  const root = freshRoot("reset");
  try {
    const steered = [];
    const agent = fakeAgent("s-ok", steered);
    const h = makeHarness(root, agent);
    await h.call("memory_write", {
      kind: "fact",
      key: "合规回合也会用到的节点",
      summary: "先检索再收尾就不算违规",
      provenance: "doc",
    });
    await h.call("memory_search", { query: "合规回合 节点" }, { agent });
    // 状态行要在回合结算前读：settle 会清本回合的召回状态。
    const section = h.status();
    check("状态行报召回与引用", section.includes("本轮召回") && section.includes("引用"), section.slice(-80));
    await h.fire("agent/turn-stopping", { agent, turn: 1, signal: undefined });
    check("检索过的回合不 steer", steered.length === 0, String(steered.length));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 审阅门：点过「回顾」之后、子代理启动之前，写类工具被拒（用户 2026-11-22 定：启动子代理即算完成）。
async function testReviewGate() {
  const root = freshRoot("review-gate");
  try {
    const SESSION = "s-review";
    const review = createReviewRequests({ path: join(root, "review-requests.json") });
    const gate = createRecallGate({ usage: { stats: () => ({ hasTurn: true }) }, review });
    const blocked = () => typeof gate({ name: "write", ...exec(SESSION), arguments: {} }) === "string";

    review.add(SESSION);
    check("有待回顾请求时 write 被拒", blocked(), "没有被拒");
    // 连点两次合并成一条（否则一次 fork 会把两条一起清掉，第二次点击被静默吞掉）。
    const again = review.add(SESSION);
    check(
      "同一会话连点两次合并成一条（带次数）",
      review.read().length === 1 && again.count === 2,
      JSON.stringify(review.read()),
    );
    // 「启动子代理即算完成」：调用一次子代理工具，清账发生在这道守卫内部。
    gate({ name: "subagent_fork", ...exec(SESSION), arguments: {} });
    check("启动子代理后 write 放行（启动即算完成）", !blocked(), "仍被拒");
    check("请求文件在启动子代理后清空", review.read().length === 0, JSON.stringify(review.read()));

    // 坏文件：门必须放行（fail-open，否则连清账都写不进去），但必须可感知。
    const brokenPath = join(root, "broken.json");
    writeFileSync(brokenPath, "{ 这不是 JSON", "utf8");
    const brokenStore = createReviewRequests({ path: brokenPath });
    check("坏文件时读成空请求", brokenStore.read().length === 0, "");
    check("坏文件会被标记（门放行）", brokenStore.health().broken === true, JSON.stringify(brokenStore.health()));
    const brokenGate = createRecallGate({ usage: { stats: () => ({ hasTurn: true }) }, review: brokenStore });
    check("坏文件时门放行（不锁死）", brokenGate({ name: "write", ...exec(SESSION), arguments: {} }) === undefined, "");

    // 坏文件被覆盖之前先留副本：解析不了不等于内容不值钱（2026-12-02）。
    const badDir = join(root, "review-bad");
    mkdirSync(badDir, { recursive: true });
    const corrupt = join(badDir, "review-requests.json");
    const corruptText = "{ 坏行甲\n{ 坏行乙";
    writeFileSync(corrupt, corruptText, "utf8");
    const store2 = createReviewRequests({ path: corrupt });
    store2.read();
    store2.add("s-bad");
    const kept = readdirSync(badDir).filter((name) => name.startsWith("review-requests.json.bad-"));
    check("坏文件被覆盖前留了副本", kept.length === 1, kept.join(","));
    check(
      "副本内容就是原文",
      kept.length === 1 && readFileSync(join(badDir, kept[0]), "utf8") === corruptText,
      kept.length === 1 ? readFileSync(join(badDir, kept[0]), "utf8") : "(没有副本)",
    );

    // 2026-12-05（低10）：请求有时效——8 天前的请求不再挡写（否则 write 会被永久拒绝）。
    const expiryPath = join(root, "review-expiry.json");
    const oldTs = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      expiryPath,
      JSON.stringify({ requests: [{ id: "r_old", sessionId: SESSION, count: 1, ts: oldTs }] }),
      "utf8",
    );
    const expiryStore = createReviewRequests({ path: expiryPath });
    check("过期请求读成空", expiryStore.read().length === 0, JSON.stringify(expiryStore.read()));
    const expiryGate = createRecallGate({ usage: { stats: () => ({ hasTurn: true }) }, review: expiryStore });
    check(
      "过期请求不再挡写",
      expiryGate({ name: "write", ...exec(SESSION), arguments: {} }) === undefined,
      "仍被拒",
    );

    // 2026-12-05（低10）：save 走原子写——第二次保存留下上一版 .bak，半截文件不再可能。
    const atomicPath = join(root, "review-atomic.json");
    const atomicStore = createReviewRequests({ path: atomicPath });
    atomicStore.add("s-a");
    atomicStore.add("s-b");
    check(
      "请求文件走原子写（留 .bak）",
      existsSync(`${atomicPath}.bak`) && readFileSync(`${atomicPath}.bak`, "utf8").includes("s-a"),
      "",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "召回门",
    asserts: [
      "未检索时 write 被拒",
      "拒绝文案要求自己填 query",
      "未检索时 edit / pwsh 也被拒",
      "未检索时 ps 也被拒",
      "未检索时记忆写工具与 diary_write 也被拒",
      "未检索时维护工具（restore/set_area/retitle）也被拒",
      "未检索时 read 放行（纯读不拦）",
      "未检索时 glob / grep 放行",
      "memory_cite 放行（记账动作）",
      "检索本身不被门拦",
      "检索之后 write 放行",
    ],
    run: async () => {
      await prologue();
      await testGateBlocksUntilSearch();
    },
  },
  {
    name: "回合门",
    asserts: [
      "没检索的回合不 steer（steer 停用中）",
      "多回合也不 steer",
    ],
    run: async () => {
      await prologue();
      await testMissingSearchSteers();
    },
  },
  {
    name: "合规回合",
    asserts: [
      "状态行报召回与引用",
      "检索过的回合不 steer",
    ],
    run: async () => {
      await prologue();
      await testCompliantTurnResetsAndDoesNotSteer();
    },
  },
  {
    name: "审阅门",
    asserts: [
      "有待回顾请求时 write 被拒",
      "同一会话连点两次合并成一条（带次数）",
      "启动子代理后 write 放行（启动即算完成）",
      "请求文件在启动子代理后清空",
      "坏文件时读成空请求",
      "坏文件会被标记（门放行）",
      "坏文件时门放行（不锁死）",
      "坏文件被覆盖前留了副本",
      "副本内容就是原文",
      "过期请求读成空",
      "过期请求不再挡写",
      "请求文件走原子写（留 .bak）",
    ],
    run: async () => {
      await prologue();
      await testReviewGate();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
