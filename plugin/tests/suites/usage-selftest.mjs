// 使用计数：显式申报（memory_cite）、读过（touch）、缺 stats 的老节点、回合末落盘。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// covers: organs/usage.mjs, tools/cite.mjs

import { check, freshRoot, runEach, testId } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const SESSION = "s-usage";
const EXEC = { agent: { session: { id: SESSION } } };

function graphText(root) {
  return readFileSync(join(root, "graph.json"), "utf8");
}

async function testOldStatsShape() {
  const root = freshRoot("stats-shape");
  try {
    const id = testId("m_aaaaaaaa");
    const graphPath = join(root, "graph.json");
    const data = JSON.parse(readFileSync(graphPath, "utf8"));
    data.nodes.push({
      id,
      scope: "global",
      kind: "fact",
      key: "老格式节点",
      summary: "stats 里没有 cite 字段",
      tags: [],
      provenance: "doc",
      ts: "2026-11-01T00:00:00.000Z",
      status: "active",
      // 旧格式：时间戳数组。加载时应归一成整数计数。
      stats: { touches: ["2026-11-01T00:00:00.000Z"], lastUsedTs: "2026-11-02T00:00:00.000Z" },
    });
    const fs = await import("node:fs");
    fs.writeFileSync(graphPath, JSON.stringify(data), "utf8");

    const h = makeHarness(root);
    const found = await h.call("memory_search", { query: "stats 里没有 cite 字段" });
    check("缺 cite 字段的老节点能正常召回", found.results.some((item) => item.id === id));
    const readBack = await h.call("memory_read", { id });
    check("缺 cite 字段的老节点读完不崩", readBack.node?.id === id);
    check(
      "旧数组计数被归一成整数",
      readBack.node?.stats?.cite === 0 && readBack.node?.stats?.touch === 2,
      JSON.stringify(readBack.node?.stats ?? null),
    );
    check(
      "旧 lastUsedTs 迁成 lastCited",
      readBack.node?.stats?.lastCited === "2026-11-02T00:00:00.000Z",
      JSON.stringify(readBack.node?.stats ?? null),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testReadSurvivesCountPersistFailure() {
  const root = freshRoot("auditfail");
  try {
    const h = makeHarness(root);
    const written = await h.call("memory_write", {
      kind: "fact",
      key: "计数落盘失败也要能读",
      summary: "落盘失败时读仍应成功",
      provenance: "doc",
    });
    // 把 graph.json 换成同名目录：此后任何落盘都会失败（EISDIR）。
    // 读一条已加载的记忆只改内存计数，不该被落盘连累。
    rmSync(join(root, "graph.json"));
    mkdirSync(join(root, "graph.json"));
    let threw = false;
    let read;
    try {
      read = await h.call("memory_read", { id: written.id });
    } catch {
      threw = true;
    }
    check("计数落盘失败时 memory_read 不抛错", !threw);
    check("计数落盘失败时仍返回节点", read?.node?.id === written.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCountsAccumulateThenFlush() {
  const root = freshRoot("counts");
  try {
    const h = makeHarness(root);
    const written = await h.call("memory_write", {
      kind: "fact",
      key: "计数攒着落盘",
      summary: "读一次不立刻写盘",
      provenance: "doc",
    });
    await h.call("memory_read", { id: written.id }, EXEC);
    check("计数只在内存里（读完还没落盘）", !graphText(root).includes('"touch":1'));
    await h.fire("agent/turn-stopping", { agent: { session: { id: SESSION } } });
    const persisted = JSON.parse(graphText(root)).nodes.find((item) => item.id === written.id);
    check("回合结束落一次盘", persisted?.stats?.touch === 1, JSON.stringify(persisted?.stats ?? null));

    const reloaded = makeHarness(root);
    const back = await reloaded.call("memory_read", { id: written.id });
    check("重载后 touch 还在（再读一次变 2）", back.node?.stats?.touch === 2, JSON.stringify(back.node?.stats ?? null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCiteExplicitly() {
  const root = freshRoot("cite");
  try {
    const h = makeHarness(root);
    const add = (key) =>
      h.call("memory_write", {
        kind: "fact",
        key,
        summary: "使用信号测试同一句话",
        tags: ["u"],
        provenance: "doc",
      });
    const cited = await add("甲被引用");
    const missed = await add("乙被无视");
    await add("丙对照");

    const search = () => h.call("memory_search", { query: "使用信号测试同一句话", limit: 3 }, EXEC);
    const endTurn = () => h.fire("agent/turn-stopping", { agent: { session: { id: SESSION } } });
    await search();
    const out = await h.call("memory_cite", { ids: [cited.id] }, EXEC);
    check("cite 只记最终集合，不立即记分", out.cited === 1 && out.missed === 0 && out.pending === 0, JSON.stringify(out));
    await endTurn(); // 2026-12-03：引用与 miss 都在回合末结算

    // 连续两轮"召回但只申引甲"：乙与丙累计 3 次 miss，按 1/3 一档沉底。
    for (let i = 0; i < 2; i += 1) {
      await search();
      await h.call("memory_cite", { ids: [cited.id] }, EXEC);
      await endTurn();
    }

    // 读回检查放最后：读过会免掉本回合的 miss，不能插在回合中间。
    const citedBack = await h.call("memory_read", { id: cited.id });
    check("cite 在回合末记进节点（3 次）", citedBack.node?.stats?.cite === 3, JSON.stringify(citedBack.node?.stats ?? null));
    const missedBack = await h.call("memory_read", { id: missed.id });
    check("未被引用的召回项每回合末各记一次 miss（3 次）", missedBack.node?.stats?.miss === 3, JSON.stringify(missedBack.node?.stats ?? null));
    await h.fire("agent/turn-stopping", { agent: { session: { id: SESSION } } });

    const reloaded = makeHarness(root);
    const order = (await reloaded.call("memory_search", { query: "使用信号测试同一句话", limit: 3 })).results.map(
      (item) => item.key,
    );
    check("被引用的排第一", order[0] === "甲被引用", `实得 ${order.join(" > ")}`);
    check("召回未用三次的沉底", order[order.length - 1] === "乙被无视", `实得 ${order.join(" > ")}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCiteGuards() {
  const root = freshRoot("cite-guards");
  try {
    const h = makeHarness(root);
    // 没召回过就申报：没有池子可判，明确报错。
    let noRecall = null;
    try {
      await h.call("memory_cite", { ids: [] }, EXEC);
    } catch (error) {
      noRecall = error;
    }
    check("没召回过就申报被拒", noRecall !== null && String(noRecall.message).includes("没有召回"), String(noRecall?.message ?? ""));

    const written = await h.call("memory_write", {
      kind: "fact",
      key: "只能申报见过的",
      summary: "召回池之外的 id 不认",
      provenance: "doc",
    });
    await h.call("memory_search", { query: "只能申报见过的", limit: 3 }, EXEC);
    let unknown = null;
    try {
      await h.call("memory_cite", { ids: ["m_99999999-9999-4999-8999-999999999999"] }, EXEC);
    } catch (error) {
      unknown = error;
    }
    check("申报召回池外的 id 被拒", unknown !== null && String(unknown.message).includes("不在本回合"), String(unknown?.message ?? ""));

    let noSession = null;
    try {
      await h.call("memory_cite", { ids: [written.id] }, { agent: {} });
    } catch (error) {
      noSession = error;
    }
    check("没有会话时申报被拒", noSession !== null && String(noSession.message).includes("会话"), String(noSession?.message ?? ""));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testStatusLineCounts() {
  const root = freshRoot("status-counts");
  try {
    const h = makeHarness(root, { session: { id: SESSION } });
    await h.call("memory_write", { kind: "fact", key: "状态行计数", summary: "同 key 用来召回", provenance: "doc" }, EXEC);
    const line = h.status().split("\n").find((row) => row.includes("本次运行"));
    check("状态行报本次运行落盘 1 条", String(line).includes("本次运行已落盘 1 条"), String(line));
    await h.call("memory_search", { query: "同 key 用来召回" }, EXEC);
    const line2 = h.status().split("\n").find((row) => row.includes("本次运行"));
    check("状态行报本轮召回条数", String(line2).includes("本轮召回 1 条"), String(line2));
    check("未引用时提示 n-m", String(line2).includes("1 次检索未引用"), String(line2));
    await h.call("memory_cite", { ids: [] }, EXEC);
    const line3 = h.status().split("\n").find((row) => row.includes("本次运行"));
    check("cite 后状态行仍报本轮召回（不再翻成未检索）", String(line3).includes("本轮召回 1 条"), String(line3));
    check("cite 后不再提示未引用", !String(line3).includes("检索未引用"), String(line3));
    // 再检索一次：n 增、m 不变 → 提醒重新出现。
    await h.call("memory_search", { query: "同 key 用来召回" }, EXEC);
    const line4 = h.status().split("\n").find((row) => row.includes("本次运行"));
    check("新检索后重新提示未引用", String(line4).includes("1 次检索未引用"), String(line4));
    const again = await h.call("memory_cite", { ids: [] }, EXEC);
    check("空 cite 也能把 n-m 清零", again.cited === 0 && again.pending === 0, JSON.stringify(again));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCiteNotCountedAsStep() {
  const root = freshRoot("step-cite");
  try {
    const agent = { session: { id: SESSION } };
    const h = makeHarness(root, agent);
    // 2026-12-03：步数从状态行移到 agent/pre-step 的极短 user 消息，所以这里改看那一条。
    const stepAt = (step) => h.fire("agent/pre-step", { agent, turn: 1, step });
    const footOf = (decision) =>
      (Array.isArray(decision?.messages) ? decision.messages : [])
        .map((message) => (Array.isArray(message?.content) ? message.content : []).map((block) => String(block?.text ?? "")).join(""))
        .join("\n");
    await stepAt(1);
    check("回合一开头就发完整状态", footOf(await stepAt(1)).includes("本次运行"), footOf(await stepAt(1)));
    await h.fire("tools/pre-execute", { name: "memory_cite", agent });
    const afterCite = await stepAt(2);
    check("memory_cite 不计工具步", !footOf(afterCite).includes("工具步"), footOf(afterCite));
    await h.fire("tools/pre-execute", { name: "memory_search", agent });
    const afterSearch = await stepAt(3);
    check("其它工具在下一步开头计工具步", footOf(afterSearch).includes("工具步 1"), footOf(afterSearch));
    check("步数不再出现在状态行", !h.status().includes("工具步"), h.status());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testReadOnlyTurnIsNotSearch() {
  // 读过（touch）也会建回合状态，但那不是检索：状态行不能把「只读」报成「召回 0 条」。
  const root = freshRoot("read-only-status");
  try {
    const h = makeHarness(root, { session: { id: SESSION } });
    const written = await h.call("memory_write", {
      kind: "fact",
      key: "只读回合",
      summary: "读过不等于检索",
      provenance: "doc",
    }, EXEC);
    await h.call("memory_read", { id: written.id }, EXEC);
    const line = h.status().split("\n").find((row) => row.includes("本次运行")) ?? "";
    check("只读不搜报本轮未检索", line.includes("本轮未检索") && !line.includes("本轮召回"), line);

    await h.call("memory_search", { query: "读过不等于检索" }, EXEC);
    const line2 = h.status().split("\n").find((row) => row.includes("本次运行")) ?? "";
    check("读后再搜正常报召回", line2.includes("本轮召回"), line2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCiteTurnEndRules() {
  const root = freshRoot("cite-rules");
  try {
    const agent = { session: { id: SESSION } };
    const h = makeHarness(root, agent);
    const add = (key, summary) => h.call("memory_write", { kind: "fact", key, summary, provenance: "doc" }, EXEC);
    const a = await add("回合末结算甲", "回合末结算法摘要");
    const b = await add("回合末结算乙", "回合末结算乙摘要");
    const c = await add("回合末结算丙", "回合末结算丙摘要");
    const d = await add("丁独有词", "丁专属摘要");
    const endTurn = () => h.fire("agent/turn-stopping", { agent });
    const search = (query) => h.call("memory_search", { query, limit: 5 }, EXEC);
    const statOf = async (id, field) => (await h.call("memory_read", { id })).node?.stats?.[field] ?? 0;

    // ① 空 cite：整池不判，零 miss。
    await search("回合末结算");
    await h.call("memory_cite", { ids: [] }, EXEC);
    await endTurn();
    check("空 cite 不记 miss", (await statOf(a.id, "miss")) === 0, String(await statOf(a.id, "miss")));

    // ② 0 命中检索：算「用过 search」，不再提醒未检索，也不增 n。
    await endTurn(); // 关掉上面读出来的空回合状态
    const emptyTurn = await search("绝不存在的查询词 zzzq");
    check("0 命中检索返回空", (emptyTurn.results ?? []).length === 0, JSON.stringify(emptyTurn));
    const afterEmpty = h.status();
    check("0 命中检索不算未检索", !afterEmpty.includes("本轮未检索"), afterEmpty);
    check("0 命中检索不增 n（无提醒）", !afterEmpty.includes("检索未引用"), afterEmpty);
    await endTurn();

    // ③ 覆盖：cite[a] → cite[b]，a 被删掉，回合末记 miss；最终集合里的 b 记 cite。
    await search("回合末结算");
    await h.call("memory_cite", { ids: [a.id] }, EXEC);
    await h.call("memory_cite", { ids: [b.id] }, EXEC);
    await endTurn();
    check("覆盖删掉的引用记 miss", (await statOf(a.id, "miss")) === 1, String(await statOf(a.id, "miss")));
    check("最终集合里的记 cite", (await statOf(b.id, "cite")) === 1, String(await statOf(b.id, "cite")));
    await endTurn();

    // ④ 读过也能被 cite 计入引用；池里没有任何入选 id 时整池剔除。
    await h.call("memory_read", { id: c.id }, EXEC); // 先 touch，离开召回池也能申报
    await search("丁独有词"); // 池子只有 d
    await h.call("memory_cite", { ids: [c.id] }, EXEC);
    await endTurn();
    check("读过的也能被 cite 计入引用", (await statOf(c.id, "cite")) === 1, String(await statOf(c.id, "cite")));
    check("池子里没有任何 id 入选时整池剔除", (await statOf(d.id, "miss")) === 0, String(await statOf(d.id, "miss")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testTurnRollSettlesStale() {
  const root = freshRoot("turn-roll");
  try {
    const agent = { session: { id: SESSION } };
    const h = makeHarness(root, agent);
    const a = await h.call("memory_write", { kind: "fact", key: "推进甲", summary: "推进结算甲", provenance: "doc" }, EXEC);
    const b = await h.call("memory_write", { kind: "fact", key: "推进乙", summary: "推进结算乙", provenance: "doc" }, EXEC);
    await h.fire("agent/pre-step", { agent, turn: 1, step: 1 });
    await h.call("memory_search", { query: "推进结算", limit: 5 }, EXEC);
    await h.call("memory_cite", { ids: [a.id] }, EXEC);
    // 不送 turn-stopping，直接进入下一回合：应补结算上一回合。
    await h.fire("agent/pre-step", { agent, turn: 2, step: 1 });
    const back = (await h.call("memory_read", { id: b.id })).node?.stats ?? {};
    check("宿主没送 turn-stopping 时进新回合会补结算", back.miss === 1, JSON.stringify(back));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCiteFromReadOnlyTurn() {
  // 2026-12-04：工具说明写「召回或读过」，实现原先要求本回合至少检索过一次；
  // 纯读回合（只 memory_read）应当能申报——否则说明与实现货不对板。
  const root = freshRoot("cite-read-only");
  try {
    const agent = { session: { id: SESSION } };
    const h = makeHarness(root, agent);
    const written = await h.call(
      "memory_write",
      { kind: "fact", key: "只读回合申报", summary: "只读过也能申报引用", provenance: "doc" },
      EXEC,
    );
    await h.call("memory_read", { id: written.id }, EXEC);
    const out = await h.call("memory_cite", { ids: [written.id] }, EXEC);
    check("只读过、没检索过的条目也能申报", out.cited === 1, JSON.stringify(out));
    await h.fire("agent/turn-stopping", { agent });
    const back = await h.call("memory_read", { id: written.id }, EXEC);
    check("只读回合的申报在回合末记进节点", back.node?.stats?.cite === 1, JSON.stringify(back.node?.stats ?? null));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testPendingPerPool() {
  // 2026-12-04 改口径：「N 次检索未引用」按池判，不再是「检索次数 − cite 次数」。
  // 同一 id 命中两个池时，cite 它同时抵消两池；空 cite 只清此刻之前的池（清零点）。
  const root = freshRoot("pending-pools");
  try {
    const agent = { session: { id: SESSION } };
    const h = makeHarness(root, agent);
    const footOf = (decision) =>
      (Array.isArray(decision?.messages) ? decision.messages : [])
        .map((message) => (Array.isArray(message?.content) ? message.content : []).map((block) => String(block?.text ?? "")).join(""))
        .join("\n");
    const at = async (step) => footOf(await h.fire("agent/pre-step", { agent, turn: 1, step }));
    const a = await h.call("memory_write", { kind: "fact", key: "鲸鱼目击", summary: "鲸鱼鲸鱼的记录", provenance: "doc" }, EXEC);
    await h.call("memory_write", { kind: "fact", key: "松树目击", summary: "松树松树的记录", provenance: "doc" }, EXEC);
    await h.call("memory_search", { query: "鲸鱼", limit: 5 }, EXEC);
    await h.call("memory_search", { query: "鲸鱼", limit: 5 }, EXEC);
    await h.call("memory_search", { query: "松树", limit: 5 }, EXEC);
    check("三池都未引用", (await at(1)).includes("3 次检索未引用"), (await at(1)).slice(0, 200));
    const cited = await h.call("memory_cite", { ids: [a.id] }, EXEC);
    check(
      "cite 共同命中项同时抵消两池（鲸鱼两次），只剩松树那池",
      cited.pending === 1 && (await at(2)).includes("1 次检索未引用"),
      `${JSON.stringify(cited)} / ${(await at(2)).slice(0, 160)}`,
    );
    const blank = await h.call("memory_cite", { ids: [] }, EXEC);
    check(
      "空 cite 清掉此刻之前的三个池",
      blank.pending === 0 && !(await at(3)).includes("检索未引用"),
      `${blank.pending} / ${(await at(3)).slice(0, 160)}`,
    );
    await h.call("memory_search", { query: "松树", limit: 5 }, EXEC);
    check("清零点之后的新检索重新提醒", (await at(4)).includes("1 次检索未引用"), (await at(4)).slice(0, 200));

    // 只读（不检索）回合：read 或 read+cite 都仍报「未检索」。
    const root2 = freshRoot("pending-read-only");
    try {
      const h2 = makeHarness(root2, agent);
      const written = await h2.call("memory_write", { kind: "fact", key: "只读不检索", summary: "纯读回合不该算检索", provenance: "doc" }, EXEC);
      await h2.call("memory_read", { id: written.id }, EXEC);
      check("读过但没检索：报未检索", footOf(await h2.fire("agent/pre-step", { agent, turn: 1, step: 1 })).includes("未检索"));
      await h2.call("memory_cite", { ids: [written.id] }, EXEC);
      check(
        "读过并申报、仍未检索：仍报未检索",
        footOf(await h2.fire("agent/pre-step", { agent, turn: 1, step: 2 })).includes("未检索"),
      );
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = ["organs/ledger.mjs", "index.js", "lib/model.mjs", "lib/scoring.mjs"];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "缺 cite 字段的老节点能正常召回",
      "缺 cite 字段的老节点读完不崩",
      "旧数组计数被归一成整数",
      "旧 lastUsedTs 迁成 lastCited",
      "计数落盘失败时 memory_read 不抛错",
      "计数落盘失败时仍返回节点",
      "计数只在内存里（读完还没落盘）",
      "回合结束落一次盘",
      "重载后 touch 还在（再读一次变 2）",
      "cite 只记最终集合，不立即记分",
      "cite 在回合末记进节点（3 次）",
      "未被引用的召回项每回合末各记一次 miss（3 次）",
      "被引用的排第一",
      "召回未用三次的沉底",
      "空 cite 不记 miss",
      "0 命中检索返回空",
      "0 命中检索不算未检索",
      "0 命中检索不增 n（无提醒）",
      "覆盖删掉的引用记 miss",
      "最终集合里的记 cite",
      "读过的也能被 cite 计入引用",
      "池子里没有任何 id 入选时整池剔除",
      "只读过、没检索过的条目也能申报",
      "只读回合的申报在回合末记进节点",
      "宿主没送 turn-stopping 时进新回合会补结算",
      "没召回过就申报被拒",
      "申报召回池外的 id 被拒",
      "没有会话时申报被拒",
      "状态行报本次运行落盘 1 条",
      "状态行报本轮召回条数",
      "未引用时提示 n-m",
      "cite 后状态行仍报本轮召回（不再翻成未检索）",
      "cite 后不再提示未引用",
      "新检索后重新提示未引用",
      "空 cite 也能把 n-m 清零",
      "只读不搜报本轮未检索",
      "读后再搜正常报召回",
      "回合一开头就发完整状态",
      "memory_cite 不计工具步",
      "其它工具在下一步开头计工具步",
      "步数不再出现在状态行",
      "三池都未引用",
      "cite 共同命中项同时抵消两池（鲸鱼两次），只剩松树那池",
      "空 cite 清掉此刻之前的三个池",
      "清零点之后的新检索重新提醒",
      "读过但没检索：报未检索",
      "读过并申报、仍未检索：仍报未检索",
    ],
    run: async () => {
      await prologue();
      await suiteRun();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}

async function suiteRun() {
  await runEach([
    ["testOldStatsShape", testOldStatsShape],
    ["testReadSurvivesCountPersistFailure", testReadSurvivesCountPersistFailure],
    ["testCountsAccumulateThenFlush", testCountsAccumulateThenFlush],
    ["testCiteExplicitly", testCiteExplicitly],
    ["testCiteTurnEndRules", testCiteTurnEndRules],
    ["testCiteFromReadOnlyTurn", testCiteFromReadOnlyTurn],
    ["testTurnRollSettlesStale", testTurnRollSettlesStale],
    ["testCiteGuards", testCiteGuards],
    ["testStatusLineCounts", testStatusLineCounts],
    ["testReadOnlyTurnIsNotSearch", testReadOnlyTurnIsNotSearch],
    ["testCiteNotCountedAsStep", testCiteNotCountedAsStep],
    ["testPendingPerPool", testPendingPerPool],
  ]);
}
