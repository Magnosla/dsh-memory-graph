// 存储：graph.json 记录模型、原子落盘、取代/检验/区/边、计数、坏文件恢复。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// covers: organs/ledger.mjs, lib/graph-file.mjs, lib/model.mjs, lib/atomic.mjs

import { check, freshRoot, PLUGIN, runEach, testId } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger } from "../../organs/ledger.mjs";
import { countDangling } from "../../lib/graph-check.mjs";
import { parseGraph, serializeGraph } from "../../lib/graph-file.mjs";
import { writeTextAtomicChecked } from "../../lib/atomic.mjs";

const TS = "2026-11-14T00:00:00.000Z";

function node(id, over = {}) {
  return {
    id,
    scope: "global",
    kind: "fact",
    key: `键${id}`,
    summary: `摘要${id}`,
    body: "",
    tags: [],
    area: [],
    provenance: "doc",
    weight: 0.5,
    ts: TS,
    status: "active",
    edges: [],
    ...over,
  };
}

function freshLedger(root, now = () => TS) {
  return createLedger({ graphPath: join(root, "graph.json"), now });
}

async function appendWrite(ledger, n) {
  await ledger.append({ t: "write", node: n });
}

async function testStatusKeyCollision() {
  // 同 key 只能有一个 active。工具路径有前置查重，CLI / 迁移直接发 status 时只能靠器官拒绝；
  // 不拒绝就会留下「活着但没索引」的节点（byKey 指回不活跃的那条）。
  const root = freshRoot("status-collision");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_old"), { key: "撞同一个 key" }));
    await ledger.append({ t: "status", id: testId("m_old"), status: "archived" });
    await appendWrite(ledger, node(testId("m_new"), { key: "撞同一个 key" }));
    let message = "";
    try {
      await ledger.append({ t: "status", id: testId("m_old"), status: "active" });
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check("同 key 已有 active 时恢复被拒", message.includes("key 冲突"), message);
    check(
      "被拒后旧节点仍是 archived",
      ledger.get(testId("m_old"))?.status === "archived",
      String(ledger.get(testId("m_old"))?.status),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testWriteKeyCollision() {
  // 工具路径有 intake 前置查重，migrate / CLI 可以直接发 write——器官必须拒绝同 key 的第二个 active，
  // 否则 byKey 静默指向后一条，旧条目变成「活着但没索引」。
  const root = freshRoot("write-collision");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_first"), { key: "同 key 直写" }));
    let message = "";
    try {
      await appendWrite(ledger, node(testId("m_second"), { key: "同 key 直写" }));
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check(
      "write 撞同 key active 被拒（byKey 仍指原节点）",
      message.includes("key 冲突") && ledger.byKeyOf("global", "同 key 直写")?.id === testId("m_first"),
      message,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testWriteRejectsAreaNode() {
  // EN-24（2026-12-12）：write 与 areaDef 是两条语义通道。write 携带 kind=area 会绕过去重/复活、
  // recallable 语义与区表缓存的失效订阅（持写权直连器官即可造同名双 active）。器官入口必须拒。
  const root = freshRoot("write-area");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    const id = testId("m_area_via_write");
    let message = "";
    try {
      await appendWrite(ledger, node(id, { kind: "area", key: "写进来的区", desc: "", recallable: true, keywords: [] }));
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check(
      "write 拒收 kind=area 节点（区定义只走 areaDef）",
      message.includes("areaDef") && message.includes("kind=area"),
      message || "没有报错",
    );
    check("被拒的区节点没有落盘", ledger.get(id) === undefined, JSON.stringify(ledger.get(id)?.key ?? null));
    await ledger.append({ t: "areaDef", id: "写进来的区", recallable: true, desc: "" });
    check(
      "同一区名仍可走 areaDef 正常建",
      [...ledger.values()].some((item) => item.kind === "area" && item.key === "写进来的区" && item.status === "active"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRetitleKeyLimit() {
  // 上限只在器官查一次：入口（intake）不再重复，两层各查一次测不出来。
  const root = freshRoot("retitle-limit");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_title")));
    let message = "";
    try {
      await ledger.append({ t: "retitle", id: testId("m_title"), key: "长".repeat(41) });
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check("retitle 的 key 超过 40 字被拒", message.includes("40"), message);
    await ledger.append({ t: "retitle", id: testId("m_title"), key: "换成一个合法的短标题" });
    check("retitle 合法长度照常生效", ledger.get(testId("m_title"))?.key === "换成一个合法的短标题");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testStoreCore() {
  const root = freshRoot("store-core");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_a"), { key: "同一个标题" }));
    // 2026-12-08（M2 根因）：这条必须在**没有重载**的时刻读 —— byKey 的重建有两条路：
    // 写路径（applyOperation）与载入/重载路径（applySnapshot）。原先只有「取代后」那条端到端断言，
    // 它之前已经发生过重载，于是写路径那份索引维护删掉也不红（M2 因此一直「不命中」）。
    check(
      "写入后立刻能按 key 查到（不靠重载）",
      ledger.byKeyOf("global", "同一个标题")?.id === testId("m_a"),
      String(ledger.byKeyOf("global", "同一个标题")?.id ?? "undefined"),
    );
    await appendWrite(ledger, node(testId("m_b"), { key: "同一个标题", replaces: testId("m_a"), replacesKind: "compact", edges: [{ to: testId("m_a"), type: "supersedes", kind: "compact" }] }));
    await appendWrite(ledger, node(testId("m_lesson"), { kind: "lesson", key: "站住的教训" }));
    await ledger.append({ t: "test", id: testId("m_lesson"), verdict: "held", note: "反驳过" });
    await appendWrite(ledger, node(testId("m_broken"), { kind: "lesson", key: "被推翻的教训" }));
    await ledger.append({ t: "test", id: testId("m_broken"), verdict: "broken", note: "反例" });
    // 2026-12-04：这条断言必须紧跟 test op——M3 变异会把 held 也归档，后面 link 撞上
    // 「目标已归档」直接在套件里崩掉，断言名就永远进不了失败列表（全量变异抓出来的）。
    check("broken 的教训直接归档", ledger.get(testId("m_broken"))?.status === "archived");
    await ledger.append({ t: "areaDef", id: "临时区", recallable: false, desc: "x" });
    await ledger.append({ t: "area", id: testId("m_b"), area: ["临时区"] });
    await ledger.append({ t: "link", from: testId("m_b"), to: testId("m_lesson"), type: "related_to", note: "凭什么" });
    await ledger.append({ t: "link", from: testId("m_b"), to: testId("m_lesson"), type: "related_to" });
    await ledger.append({ t: "link", from: testId("m_b"), to: testId("m_lesson"), type: "related_to" });
    await ledger.append({ t: "unlink", from: testId("m_b"), to: testId("m_lesson"), type: "related_to" });

    check("取代写在 write 里生效：旧版本 superseded", ledger.get(testId("m_a"))?.status === "superseded");
    // 2026-12-07：status 走转移表——superseded 不能借 status 复活（migrate/CLI 能直发）。
    let reviveError = null;
    try {
      await ledger.append({ t: "status", id: testId("m_a"), status: "active" });
    } catch (thrown) {
      reviveError = thrown;
    }
    check(
      "被取代的不能借 status 复活",
      reviveError !== null && /非法状态转移/.test(String(reviveError.message)),
      String(reviveError?.message ?? "没有报错"),
    );
    check("byKey 跟着取代走", ledger.byKeyOf("global", "同一个标题")?.id === testId("m_b"));
    check(
      "取代方式读得出来（新端 compact、旧端 replacedByKind）",
      ledger.chain(ledger.get(testId("m_b")))?.supersedesKind === "compact" &&
        ledger.chain(ledger.get(testId("m_a")))?.replacedByKind === "compact",
      JSON.stringify(ledger.chain(ledger.get(testId("m_b")))),
    );
    check("held 的教训 tested=true", ledger.get(testId("m_lesson"))?.tested === true);
    check("归档后同 key 可以重写", ledger.byKeyOf("global", "被推翻的教训") === undefined);
    check(
      "重复建边幂等、unlink 后清空",
      (ledger.get(testId("m_b"))?.edges ?? []).filter((e) => e?.type !== "supersedes").length === 0,
    );
    check("area 事件整组覆盖", JSON.stringify(ledger.get(testId("m_b"))?.area) === JSON.stringify(["临时区"]));
    await ledger.append({ t: "areaUndef", id: "临时区" });
    const areaNode = [...ledger.values()].find((node) => node.kind === "area" && node.key === "临时区");
    check("areaUndef 后区定义归档（不再是独立区表）", areaNode?.status === "archived", JSON.stringify(areaNode?.status ?? null));

    // 计数只进内存，flush 才落盘
    check("bump 命中节点", ledger.bump(testId("m_b"), "cite") === true);
    ledger.bump(testId("m_b"), "touch");
    ledger.bump(testId("m_b"), "miss");
    check("计数在内存里累加", ledger.get(testId("m_b"))?.stats?.cite === 1 && ledger.get(testId("m_b"))?.stats?.touch === 1);
    check("bump 不落盘（文件里还是 0）", (() => {
      const text = readFileSync(join(root, "graph.json"), "utf8");
      return !text.includes('"cite":1');
    })());
    await ledger.flush();
    check("flush 后计数落盘", readFileSync(join(root, "graph.json"), "utf8").includes('"cite":1'));

    // 重载：内容、状态、计数、区都回来
    const again = freshLedger(root);
    again.load();
    check("重载后节点仍在", again.get(testId("m_b"))?.key === "同一个标题");
    check("重载后计数仍在", again.get(testId("m_b"))?.stats?.cite === 1 && again.get(testId("m_b"))?.stats?.touch === 1);
    check("重载后状态仍在", again.get(testId("m_broken"))?.status === "archived");

    // 使用信号不是操作
    let rejected = null;
    try {
      await again.append({ t: "cite", id: testId("m_b") });
    } catch (error) {
      rejected = error;
    }
    check(
      "cite/touch/miss/naked 不再是结构操作",
      rejected !== null && String(rejected.message).includes("未知的结构操作"),
      rejected?.message ?? "",
    );

    // 原子写：每次覆盖前留上一版
    check("graph.json 有 .bak", existsSync(join(root, "graph.json.bak")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testBadFieldsNormalized() {
  const root = freshRoot("bad-fields");
  try {
    const id = testId("m_badfields");
    writeFileSync(
      join(root, "graph.json"),
      JSON.stringify({
        version: 1,
        savedAt: "",
        areas: { defs: {}, removed: [] },
        nodes: [
          {
            id,
            scope: "global",
            kind: "fact",
            key: "坏字段节点",
            summary: "tags 不是数组但应能召回",
            tags: "不是数组",
            provenance: "doc",
            ts: TS,
            status: "active",
            stats: "坏 stats",
          },
          {
            id: testId("m_oldlesson"),
            scope: "global",
            kind: "lesson",
            key: "旧教训没有 tested",
            summary: "旧数据没有 tested 字段",
            provenance: "inferred",
            ts: TS,
            status: "active",
          },
        ],
      }),
      "utf8",
    );
    const h = makeHarness(root);
    const found = await h.call("memory_search", { query: "tags 不是数组但应能召回" });
    check("坏 tags 不阻断搜索", found.results.some((item) => item.id === id));
    const readBack = await h.call("memory_read", { id });
    check("坏 tags 读取归一化", readBack.node?.id === id && Array.isArray(readBack.node?.tags));
    check("坏 stats 归一成整数计数", readBack.node?.stats?.cite === 0 && Array.isArray(readBack.node?.stats?.tests));
    const oldLesson = await h.call("memory_read", { id: testId("m_oldlesson") });
    check("旧 lesson 缺 tested 时归一为 false", oldLesson.node?.tested === false, JSON.stringify(oldLesson.node?.tested));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testMissingFieldsRender() {
  const root = freshRoot("missing-fields");
  try {
    writeFileSync(
      join(root, "graph.json"),
      JSON.stringify({
        version: 1,
        savedAt: "",
        areas: { defs: {}, removed: [] },
        nodes: [{ id: testId("m_missingfields"), kind: "fact", key: "缺字段节点" }],
      }),
      "utf8",
    );
    const h = makeHarness(root);
    const readBack = await h.call("memory_read", { id: testId("m_missingfields") });
    check("缺 scope 归一为 global", readBack.node?.scope === "global");
    const rendered = h.render("memory_read", {}, readBack);
    check("缺 summary 渲染不出现 undefined", !rendered.includes("undefined") && rendered.includes("(无摘要)"));
    check("缺 summary 仍进自检", h.status().includes("缺必填字段"), h.status());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testLoadRetry() {
  const root = freshRoot("load-retry");
  try {
    const h = makeHarness(root);
    const created = await h.call("memory_write", {
      kind: "fact",
      key: "加载重试",
      summary: "第一次读不到、第二次应能读到",
      provenance: "doc",
    });
    const saved = readFileSync(join(root, "graph.json"), "utf8");
    const graphPath = join(root, "graph.json");
    rmSync(graphPath);
    mkdirSync(graphPath);

    const flaky = makeHarness(root);
    let searchErr = null;
    try {
      await flaky.call("memory_search", { query: "第一次读不到" });
    } catch (error) {
      searchErr = error;
    }
    check(
      "图读不到时检索 fail-closed（不再返回空）",
      searchErr !== null && String(searchErr.message).includes("记忆图不可用"),
      searchErr?.message ?? "",
    );

    let writeErr = null;
    try {
      await flaky.call("memory_write", {
        kind: "fact",
        key: "坏图时写入",
        summary: "图读不到时不该落盘",
        provenance: "doc",
      });
    } catch (error) {
      writeErr = error;
    }
    check(
      "图读不到时写入 fail-closed",
      writeErr !== null && String(writeErr.message).includes("记忆图不可用"),
      writeErr?.message ?? "",
    );
    check("读不到时自检行会报警", flaky.status().includes("读不到"));

    rmSync(graphPath, { recursive: true, force: true });
    writeFileSync(graphPath, saved, "utf8");
    const second = await flaky.call("memory_search", { query: "第一次读不到、第二次应能读到" });
    check("故障恢复后同一实例能重试加载", second.results.some((item) => item.id === created.id));
    const noHalf = await flaky.call("memory_search", { query: "图读不到时不该落盘", limit: 20 });
    check("fail-closed 的写入没有落成节点", !noHalf.results.some((item) => item.key === "坏图时写入"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCorruptionRecovery() {
  const root = freshRoot("corrupt");
  try {
    const first = makeHarness(root);
    await first.call("memory_write", { kind: "fact", key: "旧的一版", summary: "应留在 .bak", provenance: "doc" });
    await first.call("memory_write", { kind: "fact", key: "新的一版", summary: "主文件里", provenance: "doc" });

    writeFileSync(join(root, "graph.json"), "{ 这不是 JSON\n", "utf8");
    const recovered = makeHarness(root);
    const found = await recovered.call("memory_search", { query: "应留在 .bak" });
    check("主文件坏了能从 .bak 恢复", found.results.some((item) => item.key === "旧的一版"));
    check("恢复后自检行说明丢了最后一次写", recovered.status().includes("从上一次 .bak 恢复"), recovered.status());
    let repaired = false;
    try {
      JSON.parse(readFileSync(join(root, "graph.json"), "utf8"));
      repaired = true;
    } catch {
      // 留在下面一条断言里报。
    }
    check("恢复后主文件已修好（下一次写不会备份坏文件）", repaired);

    writeFileSync(join(root, "graph.json"), "{ 再坏一次\n", "utf8");
    writeFileSync(join(root, "graph.json.bak"), "{ 也坏了\n", "utf8");
    const broken = makeHarness(root);
    let err = null;
    try {
      await broken.call("memory_search", { query: "任何" });
    } catch (error) {
      err = error;
    }
    check("主文件与 .bak 都坏：fail-closed", err !== null && String(err.message).includes("记忆图不可用"));
    check(
      "主文件与 .bak 都坏：错误信息给「停用插件」的出路",
      err !== null && String(err.message).includes("插件页停用"),
      String(err?.message ?? ""),
    );
    check("都坏时自检行报警", broken.status().includes("读不到"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testDanglingReferences() {
  const root = freshRoot("dangling");
  try {
    writeFileSync(
      join(root, "graph.json"),
      JSON.stringify({
        version: 1,
        savedAt: "",
        areas: { defs: {}, removed: [] },
        nodes: [
          node(testId("m_ok")),
          node(testId("m_orphan"), { replaces: testId("m_missing"), edges: [{ to: testId("m_ghost"), type: "related_to" }] }),
        ],
      }),
      "utf8",
    );
    const h = makeHarness(root);
    const section = h.status();
    check("悬空 replaces 进自检行", section.includes("replaces 指向不存在的节点"), section);
    check("悬空边进自检行", section.includes("条边指向不存在的节点"), section);
    const back = await h.call("memory_read", { id: testId("m_orphan") });
    check("悬空引用不阻断读取", back.node?.status === "active");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testHealthLineText() {
  // 自检行的两条「坏」：非法 status、缺 id 的节点。只数计数不够——要看文案真的出现。
  const root = freshRoot("health-text");
  try {
    writeFileSync(
      join(root, "graph.json"),
      JSON.stringify({
        version: 1,
        savedAt: "",
        areas: { defs: {}, removed: [] },
        nodes: [node(testId("m_good")), node(testId("m_badstatus"), { status: "actve" }), { foo: "not-a-node" }],
      }),
      "utf8",
    );
    const h = makeHarness(root);
    const section = h.status();
    check("非法 status 进自检行（带文案）", section.includes("status 非法，已按 active 收留"), section);
    check("坏节点进自检行（带文案）", section.includes("个节点缺 id 或不是对象，已跳过"), section);
    const readBack = await h.call("memory_read", { id: testId("m_badstatus") });
    check("非法 status 被按 active 收留", readBack.node?.status === "active", String(readBack.node?.status));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testNotifications() {
  const root = freshRoot("notify");
  try {
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS });
    ledger.load();
    const seen = [];
    const off = ledger.onAppend((op) => seen.push(op.t));
    await ledger.append({ t: "write", node: node(testId("m_notify"), { key: "通知契约" }) });
    check("结构写成功后同步通知一次", seen.length === 1 && seen[0] === "write", seen.join(","));
    check("通知时节点已可查", ledger.get(testId("m_notify"))?.key === "通知契约");
    ledger.load();
    check("load 不通知", seen.length === 1, seen.join(","));
    off();

    let called = false;
    let nestedError = null;
    ledger.onAppend(() => {
      called = true;
      try {
        const pending = ledger.append({ t: "write", node: node(testId("m_reenter")) });
        if (pending !== undefined && typeof pending.catch === "function") {
          pending.catch((error) => {
            nestedError = error;
          });
        }
      } catch (error) {
        nestedError = error;
        throw error; // 通知层要把它记进自检行，别在这里吞掉
      }
    });
    await ledger.append({ t: "write", node: node(testId("m_again")) });
    check(
      "回调里再 append 被拒",
      called && nestedError !== null && String(nestedError.message).includes("通知期间"),
      nestedError === null ? "(嵌套 append 没被拒)" : String(nestedError.message),
    );
    check("回调失败记进自检行", ledger.healthLine().includes("落盘通知回调失败"), ledger.healthLine());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testVersionGuard() {
  const root = freshRoot("version-guard");
  try {
    const path = join(root, "graph.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    data.version = 99;
    writeFileSync(path, JSON.stringify(data), "utf8");
    const h = makeHarness(root);
    let err = null;
    try {
      await h.call("memory_search", { query: "任意" });
    } catch (error) {
      err = error;
    }
    check(
      "版本号不认识时 fail-closed",
      err !== null && String(err.message).includes("记忆图不可用"),
      err?.message ?? "",
    );
    check("版本号不认识时自检行报警", h.status().includes("读不到"), h.status());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testBatchMutation() {
  const root = freshRoot("batch");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_x")));
    await appendWrite(ledger, node(testId("m_y")));
    await ledger.mutate([
      { t: "status", id: testId("m_x"), status: "archived" },
      { t: "area", id: testId("m_y"), area: [] },
    ]);
    check("批量变更一次生效", ledger.get(testId("m_x"))?.status === "archived");
    const persisted = JSON.parse(readFileSync(join(root, "graph.json"), "utf8"));
    check(
      "批量变更一次落盘",
      persisted.nodes.find((item) => item.id === testId("m_x"))?.status === "archived",
    );

    let err = null;
    try {
      await ledger.mutate([
        { t: "status", id: testId("m_y"), status: "archived" },
        { t: "status", id: testId("m_x"), status: "not-a-status" },
      ]);
    } catch (error) {
      err = error;
    }
    check("批量中途失败整体回滚（内存）", err !== null && ledger.get(testId("m_y"))?.status === "active");
    const after = JSON.parse(readFileSync(join(root, "graph.json"), "utf8"));
    check(
      "批量中途失败磁盘未变",
      after.nodes.find((item) => item.id === testId("m_y"))?.status === "active",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testExternalWriterNotOverwritten() {
  // 2026-12-01：另一个进程（migrate / 第二个会话）写图之后，本实例的整图落盘会把它抹掉。
  // 现在落盘基准是「读入那一刻的 sha」：不一致就拒绝，重载之后才允许再写。
  const root = freshRoot("external-write");
  try {
    const graphPath = join(root, "graph.json");
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_local")));

    // 模拟第二个写者：直接改盘，加一条本实例不知道的节点。
    const data = JSON.parse(readFileSync(graphPath, "utf8"));
    data.nodes.push(node(testId("m_other")));
    writeFileSync(graphPath, JSON.stringify(data), "utf8");

    // A. 结构写撞上外部写入（没先 flush）：重载到磁盘状态后重放这批操作。
    let retryError = null;
    try {
      await appendWrite(ledger, node(testId("m_after")));
    } catch (error) {
      retryError = error;
    }
    const afterRetry = JSON.parse(readFileSync(graphPath, "utf8")).nodes.map((item) => item.id);
    check(
      "重载后重写成功，且三个节点都在",
      retryError === null && [testId("m_local"), testId("m_other"), testId("m_after")].every((id) => afterRetry.includes(id)),
      retryError === null ? afterRetry.join(",") : String(retryError.message),
    );

    // B. 再来一个外部写者，这次走 flush（只落计数）：更不能整图覆盖。
    const again = JSON.parse(readFileSync(graphPath, "utf8"));
    again.nodes.push(node(testId("m_more")));
    writeFileSync(graphPath, JSON.stringify(again), "utf8");
    ledger.bump(testId("m_local"), "cite");
    const flushed = await ledger.flush();
    const afterFlush = JSON.parse(readFileSync(graphPath, "utf8")).nodes.map((item) => item.id);
    check(
      "别的进程写的节点不会被我这边落盘抹掉",
      flushed === false && afterFlush.includes(testId("m_more")),
      `flush=${flushed} 磁盘=${afterFlush.join(",")}`,
    );
    check("撞上外部写入时顺手重载，内存能看到别人的节点", ledger.get(testId("m_more")) !== undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testReplayRechecksLinkTarget() {
  // 2026-12-04（审计·批 3）：STALE 重放原先只重放 op、不重跑域前置。别的会话在两次提交之间
  // 把目标归档时，重放会落一条指向已失效端点的边（已隔离复现）。现在提交层跑同一份端点判据。
  const root = freshRoot("replay-link-target");
  try {
    const graphPath = join(root, "graph.json");
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_src")));
    await appendWrite(ledger, node(testId("m_dst")));
    // 模拟另一个写者在读入之后把目标归档：直接改盘（owner 仍是本进程），下一次写会先撞 STALE。
    const data = parseGraph(readFileSync(graphPath, "utf8"));
    data.nodes.find((item) => item.id === testId("m_dst")).status = "archived";
    writeFileSync(graphPath, serializeGraph(data), "utf8");

    let message = "";
    try {
      await ledger.append({ t: "link", from: testId("m_src"), to: testId("m_dst"), type: "related_to", note: "重放探针" });
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check("重放时目标已被归档：整批拒", message.includes("不可连") && message.includes("已归档"), message);
    const after = parseGraph(readFileSync(graphPath, "utf8"));
    const src = after.nodes.find((item) => item.id === testId("m_src"));
    check(
      "被拒的边没有落盘",
      !(Array.isArray(src?.edges) ? src.edges : []).some((edge) => edge.to === testId("m_dst")),
      JSON.stringify(src?.edges ?? []),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testOwnerRefusesSecondWriter() {
  // 2026-12-04（审计·批 3）：两个 DSH 会话写同一个 data 目录时，sha 校验挡不住双写窗口；
  // 活着的写者是别人时，本实例必须显式拒绝，而不是默默写。
  // 2026-12-10：判活改成 pid——心跳停了 9 分钟（实测被挡的那个场景）也必须立刻拒；
  // 不能等「10 分钟窗口」过期就接管，那会把活着的写者当死写者。
  const root = freshRoot("owner-busy");
  try {
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS, isAlive: () => true });
    ledger.load();
    const nineMinutesAgo = new Date(Date.parse(TS) - 9 * 60 * 1000).toISOString();
    writeFileSync(
      join(root, "graph.owner"),
      `${JSON.stringify({ pid: 4242, token: "other-session", startedAt: nineMinutesAgo })}\n`,
      "utf8",
    );
    let message = "";
    try {
      await appendWrite(ledger, node(testId("m_blocked")));
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check("活写者心跳 9 分钟没刷新也立刻拒（不白等窗口）", message.includes("另一个 DSH 会话"), message);
    check("拒绝话术点名 pid 与持有写权", message.includes("pid 4242") && message.includes("持有"), message);
    check("被拒时图里没有新节点", ledger.get(testId("m_blocked")) === undefined);

    // 心跳新鲜时同样拒：判活只看 pid，不看心跳。
    writeFileSync(
      join(root, "graph.owner"),
      `${JSON.stringify({ pid: 4242, token: "other-session", startedAt: TS })}\n`,
      "utf8",
    );
    let freshMessage = "";
    try {
      await appendWrite(ledger, node(testId("m_blocked_fresh")));
    } catch (error) {
      freshMessage = String(error?.message ?? error);
    }
    check("活写者心跳新鲜时同样拒", freshMessage.includes("另一个 DSH 会话"), freshMessage);
    check(
      "被拒时没有偷偷改写 owner",
      JSON.parse(readFileSync(join(root, "graph.owner"), "utf8")).token === "other-session",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testOwnerTakeoverWhenWriterDead() {
  // 崩溃的写者不该把库永久锁死：pid 已死 → 立刻接管（2026-12-10 起不再等心跳窗口），并重载磁盘状态再写。
  const root = freshRoot("owner-takeover");
  try {
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS, isAlive: () => false });
    ledger.load();
    writeFileSync(
      join(root, "graph.owner"),
      `${JSON.stringify({ pid: 4242, token: "stale-session", startedAt: TS })}\n`,
      "utf8",
    );
    await appendWrite(ledger, node(testId("m_after_takeover")));
    const owner = JSON.parse(readFileSync(join(root, "graph.owner"), "utf8"));
    check("死写者的写权被接管", owner.pid === process.pid && owner.token !== "stale-session", JSON.stringify(owner));
    check("接管后写入落盘", ledger.get(testId("m_after_takeover")) !== undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testOwnerTakeoverWhenWriterStale() {
  // 2026-12-10：心跳退成辅助——pid 活着时，只有心跳超过 24 小时才按「写者可能卡死 / pid 被复用」接管。
  // 所以 3 小时不写（过去会被当死写者）现在必须拒，25 小时才接管。这两条一起钉住阈值。
  const root = freshRoot("owner-stale");
  try {
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS, isAlive: () => true });
    ledger.load();
    const threeHoursAgo = new Date(Date.parse(TS) - 3 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      join(root, "graph.owner"),
      `${JSON.stringify({ pid: 4242, token: "old-session", startedAt: threeHoursAgo })}\n`,
      "utf8",
    );
    let withinMessage = "";
    try {
      await appendWrite(ledger, node(testId("m_blocked_stale")));
    } catch (error) {
      withinMessage = String(error?.message ?? error);
    }
    check("活 pid 心跳 3 小时（未超长）仍然拒", withinMessage.includes("另一个 DSH 会话"), withinMessage);

    const overStuck = new Date(Date.parse(TS) - 25 * 60 * 60 * 1000).toISOString();
    writeFileSync(
      join(root, "graph.owner"),
      `${JSON.stringify({ pid: 4242, token: "old-session", startedAt: overStuck })}\n`,
      "utf8",
    );
    await appendWrite(ledger, node(testId("m_after_stale")));
    const owner = JSON.parse(readFileSync(join(root, "graph.owner"), "utf8"));
    check("活 pid 心跳超 24 小时按卡死接管", owner.pid === process.pid && owner.token !== "old-session", JSON.stringify(owner));
    check("卡死接管后写入落盘", ledger.get(testId("m_after_stale")) !== undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testLoadUsesOneRead() {
  // 2026-12-05（M-1）：解析与基准 sha 用同一份字节；BOM 不再让「读入的」与「盘上的」两侧口径分叉。
  const root = freshRoot("one-read");
  try {
    const graphPath = join(root, "graph.json");
    const text = readFileSync(graphPath, "utf8");
    writeFileSync(graphPath, `\uFEFF${text}`, "utf8");
    const ledger = createLedger({ graphPath, now: () => TS });
    ledger.load();
    check("带 BOM 的图能加载", ledger.loaded === true, String(ledger.loadError));
    await appendWrite(ledger, node(testId("m_bom")));
    check("BOM 文件上的结构写成功（基准是同一次读入的字节）", ledger.get(testId("m_bom")) !== undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCounterFlushOwnership() {
  // 2026-12-05（M-3）：计数落盘也写整图，必须过写权；被挡下要留痕（不能静默丢）。
  const root = freshRoot("counter-owner");
  try {
    const graphPath = join(root, "graph.json");
    const ledger = createLedger({ graphPath, now: () => TS, isAlive: () => true });
    ledger.load();
    await appendWrite(ledger, node(testId("m_counted")));
    ledger.bump(testId("m_counted"), "cite");
    writeFileSync(
      join(root, "graph.owner"),
      `${JSON.stringify({ pid: 4242, token: "other-session", startedAt: TS })}\n`,
      "utf8",
    );
    const flushed = await ledger.flush();
    check("写权在别人手里时计数不落盘", flushed === false);
    const disk = parseGraph(readFileSync(graphPath, "utf8"));
    const persisted = disk.nodes.find((item) => item.id === testId("m_counted"));
    check("计数没有被写进盘", (persisted?.stats?.cite ?? 0) === 0, JSON.stringify(persisted?.stats));
    check("计数丢失留痕", ledger.healthLine().includes("计数落盘被跳过"), ledger.healthLine());

    // 死写者留下的 owner：flush 接管后必须先重载再落盘，否则会拿旧内存图覆盖。
    const takeoverRoot = freshRoot("counter-takeover");
    try {
      const takeover = createLedger({
        graphPath: join(takeoverRoot, "graph.json"),
        now: () => TS,
        isAlive: () => false,
      });
      takeover.load();
      await appendWrite(takeover, node(testId("m_ct")));
      takeover.bump(testId("m_ct"), "cite");
      writeFileSync(
        join(takeoverRoot, "graph.owner"),
        `${JSON.stringify({ pid: 4242, token: "dead-session", startedAt: TS })}\n`,
        "utf8",
      );
      const afterTakeover = await takeover.flush();
      check("接管后计数 flush 被跳过（内存已重载）", afterTakeover === false);
      check(
        "接管后状态行无异常（预期行为不提示）",
        !takeover.healthLine().includes("接管") && !takeover.healthLine().includes("记忆库自检异常"),
        takeover.healthLine(),
      );
    } finally {
      rmSync(takeoverRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testShapeGuards() {
  // 2026-12-04（审计·批 5）：形状错就明确拒，别在深处抛 TypeError 或静默写成空数组。
  let serializeMessage = "";
  try {
    serializeGraph({ nodes: "not-an-array", areas: { defs: {}, removed: [] } });
  } catch (error) {
    serializeMessage = String(error?.message ?? error);
  }
  check("serializeGraph 拒绝非数组 nodes", serializeMessage.includes("nodes 必须是数组"), serializeMessage);

  const dir = mkdtempSync(join(tmpdir(), "memory-atomic-sha-"));
  try {
    let atomicCode = "";
    let atomicMessage = "";
    try {
      writeTextAtomicChecked(join(dir, "a.md"), "x", undefined);
    } catch (error) {
      atomicCode = String(error?.code ?? "");
      atomicMessage = String(error?.message ?? error);
    }
    check(
      "expectedSha 缺失按 STALE_FILE 报（不是 TypeError）",
      atomicCode === "STALE_FILE" && atomicMessage.includes("基准"),
      `${atomicCode} ${atomicMessage}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testAreaOpBrand() {
  // EN-7（2026-12-10）：器官层是 migrate / CLI 的侧门，area/areaDef op 不许绕过品牌函数原样落盘。
  const root = freshRoot("area-brand");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await appendWrite(ledger, node(testId("m_brand"), { key: "品牌测试" }));
    let areaError = "";
    try {
      await ledger.append({ t: "area", id: testId("m_brand"), area: ["a\nb"] });
    } catch (error) {
      areaError = String(error?.message ?? error);
    }
    check("器官层 area 事件拒控制字符区名", /控制字符/.test(areaError), areaError || "没有报错");
    // EN-21 之后成员名必须指向存在的区：先立区，再验品牌归一。
    await ledger.append({ t: "areaDef", id: "临时区", recallable: false, desc: "" });
    await ledger.append({ t: "area", id: testId("m_brand"), area: [" 临时区 "] });
    check(
      "器官层 area 事件走品牌归一（trim）",
      JSON.stringify(ledger.get(testId("m_brand"))?.area) === JSON.stringify(["临时区"]),
      JSON.stringify(ledger.get(testId("m_brand"))?.area),
    );

    let defError = "";
    try {
      await ledger.append({ t: "areaDef", id: "品牌区甲", recallable: false, desc: "长".repeat(41) });
    } catch (error) {
      defError = String(error?.message ?? error);
    }
    check("器官层 areaDef 的 desc 超长被拒", defError.includes("40"), defError || "没有报错");
    await ledger.append({ t: "areaDef", id: "品牌区甲", recallable: false, desc: "合法的说明" });
    const areaNode = [...ledger.values()].find((item) => item.kind === "area" && item.key === "品牌区甲");
    check("器官层 areaDef 的 desc 正常落盘", areaNode?.desc === "合法的说明", String(areaNode?.desc));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-10（E-15 / 批 5.5）：悬空计数只有一份实现（lib/graph-check.mjs），ledger 与 migrate 都调它。
// 红例：把 `nodes.has` 改成 `nodes.size > 0` → 两个计数都变 0；空 `to` 必须算悬空（旧口径同此）。
function testCountDangling() {
  const nodes = new Map([
    ["a", { id: "a", edges: [{ to: "b" }, { to: "missing" }, {}], replaces: "nope" }],
    ["b", { id: "b" }],
  ]);
  const counts = countDangling(nodes);
  check("E-15 countDangling 语义", counts.danglingEdges === 2 && counts.danglingReplaces === 1, JSON.stringify(counts));
}

async function testLinkNoteUpdateAtOrgan() {
  // A6（2026-12-11）：器官侧门与域共用 lib/links 的 planEdgeChange——
  // 已有边给 note 覆盖、不给 note keep、新建边缺 note drop（这里表现为整批拒绝）。
  const root = freshRoot("organ-link-note");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    const from = testId("m_note_src");
    const to = testId("m_note_dst");
    await appendWrite(ledger, node(from, { key: "器官边说明源" }));
    await appendWrite(ledger, node(to, { key: "器官边说明目标" }));
    const noteOf = (type = "supports") =>
      (ledger.get(from)?.edges ?? []).find((edge) => edge?.to === to && edge?.type === type)?.note;
    await ledger.append({ t: "link", from, to, type: "supports", note: "器官第一版" });
    await ledger.append({ t: "link", from, to, type: "supports", note: "器官第二版" });
    check("器官 link 覆盖已有边说明", noteOf() === "器官第二版", String(noteOf()));
    await ledger.append({ t: "link", from, to, type: "supports" });
    check("器官 link 不带 note 时保留原说明", noteOf() === "器官第二版", String(noteOf()));
    let createError = "";
    try {
      await ledger.append({ t: "link", from, to, type: "related_to" });
    } catch (error) {
      createError = String(error?.message ?? error);
    }
    check("器官 link 新建边缺 note 被拒（drop）", /note/.test(createError), createError || "没有报错");
    check("被拒的新边没有落盘", noteOf("related_to") === undefined, JSON.stringify(ledger.get(from)?.edges ?? []));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRetitleShapeGate() {
  // EN-22（2026-12-11）：retitle 原先只查 KEY_MAX 的半份判据——控制字符与区定义节点都能改。
  // 补 assertKeyShape（与 intake.retitle 同款）与 isAreaNode 即拒（区改名走 areaDef）。
  const root = freshRoot("retitle-shape");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    const id = testId("m_retitle_shape");
    await appendWrite(ledger, node(id, { key: "改名前" }));
    let controlError = "";
    try {
      await ledger.append({ t: "retitle", id, key: "合法开头\n伪造：已改标题" });
    } catch (error) {
      controlError = String(error?.message ?? error);
    }
    check("retitle 拒控制字符 key", /控制字符/.test(controlError), controlError || "没有报错");
    check("被拒后 key 未变", ledger.get(id)?.key === "改名前", String(ledger.get(id)?.key));

    await ledger.append({ t: "areaDef", id: "retitle 区", recallable: false, desc: "" });
    const areaNode = [...ledger.values()].find((item) => item.kind === "area" && item.key === "retitle 区");
    let areaError = "";
    try {
      await ledger.append({ t: "retitle", id: areaNode.id, key: "换名" });
    } catch (error) {
      areaError = String(error?.message ?? error);
    }
    check(
      "retitle 拒改区定义节点（区改名走 areaDef）",
      /areaDef/.test(areaError) && /区/.test(areaError),
      areaError || "没有报错",
    );
    check("区节点 key 未被改", areaNode.key === "retitle 区", String(areaNode.key));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaOpGuards() {
  // EN-20/21（2026-12-11）：器官是 migrate / CLI 的侧门——area 非数组不许静默清空成员，
  // 区名必须落在 active kind=area 节点的 key 集合里（否则成员悬空、可见性静默翻转）。
  const root = freshRoot("area-op-guards");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    const id = testId("m_area_guard");
    await appendWrite(ledger, node(id, { key: "器官区闸" }));
    let nonArray = "";
    try {
      await ledger.append({ t: "area", id, area: "文学史" });
    } catch (error) {
      nonArray = String(error?.message ?? error);
    }
    check("器官 area 非数组被拒（不再静默清空）", /数组/.test(nonArray), nonArray || "没有报错");
    check(
      "被拒后成员仍是原值",
      JSON.stringify(ledger.get(id)?.area) === JSON.stringify([]),
      JSON.stringify(ledger.get(id)?.area),
    );
    let unknown = "";
    try {
      await ledger.append({ t: "area", id, area: ["不存在的区XYZ"] });
    } catch (error) {
      unknown = String(error?.message ?? error);
    }
    check("器官 area 拒不存在的区名", /未知的区/.test(unknown) && unknown.includes("不存在的区XYZ"), unknown || "没有报错");
    await ledger.append({ t: "areaDef", id: "器官区甲", recallable: false, desc: "" });
    await ledger.append({ t: "area", id, area: [" 器官区甲 "] });
    check(
      "器官 area 存在性通过后仍按品牌归一落盘",
      JSON.stringify(ledger.get(id)?.area) === JSON.stringify(["器官区甲"]),
      JSON.stringify(ledger.get(id)?.area),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaDefKeywordGuards() {
  // EN-23（2026-12-11）：keywords 原先 `map(String)` 原样落图——类型、控制字符、长度都不查。
  // 上限进 lib/limits.mjs 的 KEYWORD_MAX，器官逐项过「字符串 + 控制字符 + 长度」。
  const root = freshRoot("area-keywords");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    let control = "";
    try {
      await ledger.append({ t: "areaDef", id: "关键词区甲", recallable: false, desc: "", keywords: ["a\nb"] });
    } catch (error) {
      control = String(error?.message ?? error);
    }
    check("areaDef keywords 含控制字符被拒", /控制字符/.test(control), control || "没有报错");
    let long = "";
    try {
      await ledger.append({ t: "areaDef", id: "关键词区乙", recallable: false, desc: "", keywords: ["长".repeat(41)] });
    } catch (error) {
      long = String(error?.message ?? error);
    }
    check("areaDef keywords 超长被拒", /40/.test(long), long || "没有报错");
    let nonString = "";
    try {
      await ledger.append({ t: "areaDef", id: "关键词区丙", recallable: false, desc: "", keywords: [123] });
    } catch (error) {
      nonString = String(error?.message ?? error);
    }
    check("areaDef keywords 非字符串被拒（不再 String() 折叠）", /字符串/.test(nonString), nonString || "没有报错");
    await ledger.append({ t: "areaDef", id: "关键词区丁", recallable: false, desc: "", keywords: ["合法词"] });
    const areaNode = [...ledger.values()].find((item) => item.kind === "area" && item.key === "关键词区丁");
    check(
      "areaDef 合法 keywords 正常落盘",
      JSON.stringify(areaNode?.keywords) === JSON.stringify(["合法词"]),
      JSON.stringify(areaNode?.keywords),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-12（A1/A2/A4）：器官直发面的侧门闸——工具层已有的闸，器官必须有同一条。
// 这些 op 不经 intake，旧实现会放行；断言先红后绿。
async function testSideDoorKindAndStatusGates() {
  const root = freshRoot("side-door-gates");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await ledger.append({ t: "areaDef", id: "侧门区甲", recallable: true, desc: "" });
    const areaNode = [...ledger.values()].find((item) => item.kind === "area" && item.key === "侧门区甲");
    if (areaNode === undefined) throw new Error("夹具失败：没造出区定义节点");

    // A1：status 不能改区定义节点（区表缓存只订 areaDef/areaUndef，改了不会失效）。
    let statusMessage = "";
    try {
      await ledger.append({ t: "status", id: areaNode.id, status: "archived" });
    } catch (error) {
      statusMessage = String(error?.message ?? error);
    }
    check(
      "器官 status 拒改区定义节点（kind=area）",
      statusMessage.includes("区定义") && statusMessage.includes("areaDef"),
      statusMessage || "没有报错",
    );
    check("被拒后区定义仍是 active", ledger.get(areaNode.id)?.status === "active");

    // A2：test 只接受 lesson（区定义被 test 归档会绕过 areaUndef 语义）。
    let testMessage = "";
    try {
      await ledger.append({ t: "test", id: areaNode.id, verdict: "broken", note: "反例" });
    } catch (error) {
      testMessage = String(error?.message ?? error);
    }
    check("器官 test 拒非 lesson 节点", /lesson/.test(testMessage), testMessage || "没有报错");
    check(
      "被拒后区定义没被写 tested 也没被归档",
      ledger.get(areaNode.id)?.status === "active" && ledger.get(areaNode.id)?.tested === undefined,
    );

    // A4：write 只写 active（非 active 带 replaces 会自己抹掉 successionProblems 的证据）。
    const archivedId = testId("m_archived_write");
    let writeMessage = "";
    try {
      await appendWrite(ledger, node(archivedId, { status: "archived" }));
    } catch (error) {
      writeMessage = String(error?.message ?? error);
    }
    check("器官 write 拒非 active 节点", writeMessage.includes("active"), writeMessage || "没有报错");
    check("被拒的非 active 节点没有落盘", ledger.get(archivedId) === undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testLinkRejectsAreaEndpoint() {
  // A3：区定义不是记忆，不能当关系端点；判据由 lib/links.mjs 一份，器官直接用。
  const root = freshRoot("link-area-endpoint");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await ledger.append({ t: "areaDef", id: "端点区乙", recallable: true, desc: "" });
    const areaNode = [...ledger.values()].find((item) => item.kind === "area" && item.key === "端点区乙");
    if (areaNode === undefined) throw new Error("夹具失败：没造出区定义节点");
    const from = testId("m_endpoint_mem");
    await appendWrite(ledger, node(from, { key: "端点记忆" }));
    let message = "";
    try {
      await ledger.append({ t: "link", from, to: areaNode.id, type: "supports", note: "区定义不能当端点" });
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check("器官 link 拒区定义作端点", message.includes("区定义"), message || "没有报错");
    check("被拒后没有落边", (ledger.get(from)?.edges ?? []).length === 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-12（A5）：areaUndef 的级联属器官——直发 {t:"areaUndef"} 也必须把成员归档/摘区，
// 不能留下悬空区 id（否则 recall.visible 把悬空区当「没有区」，成员静默翻回默认可见）。
// 这三组判据原在 tools/area.mjs 的 remove 分支；下沉后直接打器官入口。
async function testAreaUndefCascadesAtOrgan() {
  const root = freshRoot("area-undef-cascade");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    await ledger.append({ t: "areaDef", id: "级联区甲", recallable: true, desc: "" });
    await ledger.append({ t: "areaDef", id: "级联区乙", recallable: false, desc: "" });
    const single = testId("m_only_a");
    const multi = testId("m_multi_ab");
    const old = testId("m_archived_c");
    await appendWrite(ledger, node(single, { key: "只属甲", area: ["级联区甲"] }));
    await appendWrite(ledger, node(multi, { key: "甲乙都属", area: ["级联区甲", "级联区乙"] }));
    await appendWrite(ledger, node(old, { key: "已归档的丙", area: ["级联区甲"] }));
    await ledger.append({ t: "status", id: old, status: "archived" });

    const result = await ledger.append({ t: "areaUndef", id: "级联区甲" });

    check(
      "器官 areaUndef：只属该区的 active 块随区归档",
      ledger.get(single)?.status === "archived",
      String(ledger.get(single)?.status),
    );
    check(
      "器官 areaUndef：随区归档的块同时摘成未分区",
      JSON.stringify(ledger.get(single)?.area) === "[]",
      JSON.stringify(ledger.get(single)?.area),
    );
    check(
      "器官 areaUndef：多区成员只摘该区、仍活着",
      ledger.get(multi)?.status === "active" && JSON.stringify(ledger.get(multi)?.area) === JSON.stringify(["级联区乙"]),
      JSON.stringify({ status: ledger.get(multi)?.status, area: ledger.get(multi)?.area }),
    );
    check(
      "器官 areaUndef：archived 成员被摘成未分区",
      JSON.stringify(ledger.get(old)?.area) === "[]",
      JSON.stringify(ledger.get(old)?.area),
    );
    check(
      "器官 areaUndef 返回 archived/detached 摘要",
      Array.isArray(result?.archived) &&
        result.archived.includes(single) &&
        Array.isArray(result?.detached) &&
        result.detached.includes(multi),
      JSON.stringify({ archived: result?.archived, detached: result?.detached }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// A14（2026-12-12）：mutate 非数组不再静默当空批（与 EN-20 同口径）。
async function testMutateRejectsNonArray() {
  const root = freshRoot("mutate-nonarray");
  try {
    const ledger = freshLedger(root);
    ledger.load();
    let message = "";
    try {
      await ledger.mutate(undefined);
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check(
      "A14：mutate 非数组被拒（不静默当空批）",
      message.includes("数组") && message.includes("undefined"),
      message || "没有报错（成功返回空批）",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = ["organs/ledger.mjs", "lib/graph-file.mjs", "lib/model.mjs", "lib/atomic.mjs", "lib/graph-check.mjs"];


// ledger 的共享前置都在模块级（helpers、夹具）；这里的 prologue 只保持契约形状。
async function prologue() {}

export const blocks = [
  {
    name: "testStoreCore",
    asserts: [
      "写入后立刻能按 key 查到（不靠重载）",
      "broken 的教训直接归档",
      "取代写在 write 里生效：旧版本 superseded",
      "被取代的不能借 status 复活",
      "byKey 跟着取代走",
      "取代方式读得出来（新端 compact、旧端 replacedByKind）",
      "held 的教训 tested=true",
      "归档后同 key 可以重写",
      "重复建边幂等、unlink 后清空",
      "area 事件整组覆盖",
      "areaUndef 后区定义归档（不再是独立区表）",
      "bump 命中节点",
      "计数在内存里累加",
      "bump 不落盘（文件里还是 0）",
      "flush 后计数落盘",
      "重载后节点仍在",
      "重载后计数仍在",
      "重载后状态仍在",
      "cite/touch/miss/naked 不再是结构操作",
      "graph.json 有 .bak",
    ],
    run: async () => {
      await prologue();
      await testStoreCore();
    },
  },
  {
    name: "testStatusKeyCollision",
    asserts: [
      "同 key 已有 active 时恢复被拒",
      "被拒后旧节点仍是 archived",
    ],
    run: async () => {
      await prologue();
      await testStatusKeyCollision();
    },
  },
  {
    name: "testWriteKeyCollision",
    asserts: [
      "write 撞同 key active 被拒（byKey 仍指原节点）",
    ],
    run: async () => {
      await prologue();
      await testWriteKeyCollision();
    },
  },
  {
    name: "testWriteRejectsAreaNode",
    asserts: [
      "write 拒收 kind=area 节点（区定义只走 areaDef）",
      "被拒的区节点没有落盘",
      "同一区名仍可走 areaDef 正常建",
    ],
    run: async () => {
      await prologue();
      await testWriteRejectsAreaNode();
    },
  },
  {
    name: "testRetitleKeyLimit",
    asserts: [
      "retitle 的 key 超过 40 字被拒",
      "retitle 合法长度照常生效",
    ],
    run: async () => {
      await prologue();
      await testRetitleKeyLimit();
    },
  },
  {
    name: "testRetitleShapeGate",
    asserts: [
      "retitle 拒控制字符 key",
      "被拒后 key 未变",
      "retitle 拒改区定义节点（区改名走 areaDef）",
      "区节点 key 未被改",
    ],
    run: async () => {
      await prologue();
      await testRetitleShapeGate();
    },
  },
  {
    name: "testLinkNoteUpdateAtOrgan",
    asserts: [
      "器官 link 覆盖已有边说明",
      "器官 link 不带 note 时保留原说明",
      "器官 link 新建边缺 note 被拒（drop）",
      "被拒的新边没有落盘",
    ],
    run: async () => {
      await prologue();
      await testLinkNoteUpdateAtOrgan();
    },
  },
  {
    name: "testAreaOpBrand",
    asserts: [
      "器官层 area 事件拒控制字符区名",
      "器官层 area 事件走品牌归一（trim）",
      "器官层 areaDef 的 desc 超长被拒",
      "器官层 areaDef 的 desc 正常落盘",
    ],
    run: async () => {
      await prologue();
      await testAreaOpBrand();
    },
  },
  {
    name: "testAreaOpGuards",
    asserts: [
      "器官 area 非数组被拒（不再静默清空）",
      "被拒后成员仍是原值",
      "器官 area 拒不存在的区名",
      "器官 area 存在性通过后仍按品牌归一落盘",
    ],
    run: async () => {
      await prologue();
      await testAreaOpGuards();
    },
  },
  {
    name: "testAreaDefKeywordGuards",
    asserts: [
      "areaDef keywords 含控制字符被拒",
      "areaDef keywords 超长被拒",
      "areaDef keywords 非字符串被拒（不再 String() 折叠）",
      "areaDef 合法 keywords 正常落盘",
    ],
    run: async () => {
      await prologue();
      await testAreaDefKeywordGuards();
    },
  },
  {
    name: "testBadFieldsNormalized",
    asserts: [
      "坏 tags 不阻断搜索",
      "坏 tags 读取归一化",
      "坏 stats 归一成整数计数",
      "旧 lesson 缺 tested 时归一为 false",
    ],
    run: async () => {
      await prologue();
      await testBadFieldsNormalized();
    },
  },
  {
    name: "testMissingFieldsRender",
    asserts: [
      "缺 scope 归一为 global",
      "缺 summary 渲染不出现 undefined",
      "缺 summary 仍进自检",
    ],
    run: async () => {
      await prologue();
      await testMissingFieldsRender();
    },
  },
  {
    name: "testLoadRetry",
    asserts: [
      "图读不到时检索 fail-closed（不再返回空）",
      "图读不到时写入 fail-closed",
      "读不到时自检行会报警",
      "故障恢复后同一实例能重试加载",
      "fail-closed 的写入没有落成节点",
    ],
    run: async () => {
      await prologue();
      await testLoadRetry();
    },
  },
  {
    name: "testCorruptionRecovery",
    asserts: [
      "主文件坏了能从 .bak 恢复",
      "恢复后自检行说明丢了最后一次写",
      "恢复后主文件已修好（下一次写不会备份坏文件）",
      "主文件与 .bak 都坏：fail-closed",
      "主文件与 .bak 都坏：错误信息给「停用插件」的出路",
      "都坏时自检行报警",
    ],
    run: async () => {
      await prologue();
      await testCorruptionRecovery();
    },
  },
  {
    name: "testDanglingReferences",
    asserts: [
      "悬空 replaces 进自检行",
      "悬空边进自检行",
      "悬空引用不阻断读取",
    ],
    run: async () => {
      await prologue();
      await testDanglingReferences();
    },
  },
  {
    name: "testHealthLineText",
    asserts: [
      "非法 status 进自检行（带文案）",
      "坏节点进自检行（带文案）",
      "非法 status 被按 active 收留",
    ],
    run: async () => {
      await prologue();
      await testHealthLineText();
    },
  },
  {
    name: "testNotifications",
    asserts: [
      "结构写成功后同步通知一次",
      "通知时节点已可查",
      "load 不通知",
      "回调里再 append 被拒",
      "回调失败记进自检行",
    ],
    run: async () => {
      await prologue();
      await testNotifications();
    },
  },
  {
    name: "testVersionGuard",
    asserts: [
      "版本号不认识时 fail-closed",
      "版本号不认识时自检行报警",
    ],
    run: async () => {
      await prologue();
      await testVersionGuard();
    },
  },
  {
    name: "testBatchMutation",
    asserts: [
      "批量变更一次生效",
      "批量变更一次落盘",
      "批量中途失败整体回滚（内存）",
      "批量中途失败磁盘未变",
    ],
    run: async () => {
      await prologue();
      await testBatchMutation();
    },
  },
  {
    name: "testExternalWriterNotOverwritten",
    asserts: [
      "重载后重写成功，且三个节点都在",
      "别的进程写的节点不会被我这边落盘抹掉",
      "撞上外部写入时顺手重载，内存能看到别人的节点",
    ],
    run: async () => {
      await prologue();
      await testExternalWriterNotOverwritten();
    },
  },
  {
    name: "testReplayRechecksLinkTarget",
    asserts: [
      "重放时目标已被归档：整批拒",
      "被拒的边没有落盘",
    ],
    run: async () => {
      await prologue();
      await testReplayRechecksLinkTarget();
    },
  },
  {
    name: "testOwnerRefusesSecondWriter",
    asserts: [
      "活写者心跳 9 分钟没刷新也立刻拒（不白等窗口）",
      "拒绝话术点名 pid 与持有写权",
      "被拒时图里没有新节点",
      "活写者心跳新鲜时同样拒",
      "被拒时没有偷偷改写 owner",
    ],
    run: async () => {
      await prologue();
      await testOwnerRefusesSecondWriter();
    },
  },
  {
    name: "testOwnerTakeoverWhenWriterDead",
    asserts: [
      "死写者的写权被接管",
      "接管后写入落盘",
    ],
    run: async () => {
      await prologue();
      await testOwnerTakeoverWhenWriterDead();
    },
  },
  {
    name: "testOwnerTakeoverWhenWriterStale",
    asserts: [
      "活 pid 心跳 3 小时（未超长）仍然拒",
      "活 pid 心跳超 24 小时按卡死接管",
      "卡死接管后写入落盘",
    ],
    run: async () => {
      await prologue();
      await testOwnerTakeoverWhenWriterStale();
    },
  },
  {
    name: "testLoadUsesOneRead",
    asserts: [
      "带 BOM 的图能加载",
      "BOM 文件上的结构写成功（基准是同一次读入的字节）",
    ],
    run: async () => {
      await prologue();
      await testLoadUsesOneRead();
    },
  },
  {
    name: "testCounterFlushOwnership",
    asserts: [
      "写权在别人手里时计数不落盘",
      "计数没有被写进盘",
      "计数丢失留痕",
      "接管后计数 flush 被跳过（内存已重载）",
      "接管后状态行无异常（预期行为不提示）",
    ],
    run: async () => {
      await prologue();
      await testCounterFlushOwnership();
    },
  },
  {
    name: "testShapeGuards",
    asserts: [
      "serializeGraph 拒绝非数组 nodes",
      "expectedSha 缺失按 STALE_FILE 报（不是 TypeError）",
    ],
    run: async () => {
      await prologue();
      await testShapeGuards();
    },
  },
  {
    name: "testCountDangling",
    asserts: [
      "E-15 countDangling 语义",
    ],
    run: async () => {
      await prologue();
      await testCountDangling();
    },
  },
  {
    name: "testSideDoorKindAndStatusGates",
    asserts: [
      "器官 status 拒改区定义节点（kind=area）",
      "被拒后区定义仍是 active",
      "器官 test 拒非 lesson 节点",
      "被拒后区定义没被写 tested 也没被归档",
      "器官 write 拒非 active 节点",
      "被拒的非 active 节点没有落盘",
    ],
    run: async () => {
      await prologue();
      await testSideDoorKindAndStatusGates();
    },
  },
  {
    name: "testLinkRejectsAreaEndpoint",
    asserts: [
      "器官 link 拒区定义作端点",
      "被拒后没有落边",
    ],
    run: async () => {
      await prologue();
      await testLinkRejectsAreaEndpoint();
    },
  },
  {
    name: "testAreaUndefCascadesAtOrgan",
    asserts: [
      "器官 areaUndef：只属该区的 active 块随区归档",
      "器官 areaUndef：随区归档的块同时摘成未分区",
      "器官 areaUndef：多区成员只摘该区、仍活着",
      "器官 areaUndef：archived 成员被摘成未分区",
      "器官 areaUndef 返回 archived/detached 摘要",
    ],
    run: async () => {
      await prologue();
      await testAreaUndefCascadesAtOrgan();
    },
  },
  {
    name: "testMutateRejectsNonArray",
    asserts: [
      "A14：mutate 非数组被拒（不静默当空批）",
    ],
    run: async () => {
      await prologue();
      await testMutateRejectsNonArray();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
