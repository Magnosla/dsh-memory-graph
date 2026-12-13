// P4 的钉子（2026-12-02）：加载端对「同 key 多 active」不能沉默。
//
// 拥有：graph.json 里出现两条同 scope+key 的 active 节点时，healthLine 必须报出来；
//       正常的图必须不报（否则这条告警会被噪音淹没，等于没有）。
// 不拥有：那份坏形状是怎么造出来的（migrate/手改/CLI 都行，这里直接写盘造）、
//         写端查重（ledger-selftest 已有）、L-8 写回失败与 L-10 并发索引（要注入故障/并发，未覆盖）。
// 依赖：../harness.mjs（check/freshRoot/runEach）+ organs/ledger.mjs + lib/graph-file.mjs
// covers: organs/ledger.mjs

import { check, freshRoot, runEach, testId } from "../harness.mjs";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLedger } from "../../organs/ledger.mjs";
import { serializeGraph } from "../../lib/graph-file.mjs";
import { validateGraph } from "../../lib/graph-check.mjs";

const TS = "2026-12-02T00:00:00.000Z";

function node(id, key) {
  return {
    id,
    scope: "global",
    kind: "fact",
    key,
    summary: `摘要${id}`,
    body: "",
    tags: [],
    area: [],
    provenance: "doc",
    weight: 0.5,
    ts: TS,
    status: "active",
    edges: [],
  };
}

/** 直接写盘造形状：写端会拒，所以坏图只能从文件进来。 */
function writeGraph(root, nodes) {
  writeFileSync(
    join(root, "graph.json"),
    serializeGraph({ nodes, areas: { defs: {}, removed: [] }, savedAt: TS }),
    "utf8",
  );
}

async function testDuplicateKeyNotice() {
  const root = freshRoot("p4-dup-key");
  try {
    writeGraph(root, [node(testId("m_dup_a"), "同名"), node(testId("m_dup_b"), "同名")]);
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS });
    ledger.load();
    const line = ledger.healthLine();
    check("同 key 多 active 会被报出来", line.includes("同 key 多 active"), line);
    check("报的是 1 组", line.includes("1 组"), line);
    check("告警说清后果（写同 key 会被拒）", line.includes("写同 key 会被拒"), line);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCleanGraphSilent() {
  const root = freshRoot("p4-clean");
  try {
    writeGraph(root, [node(testId("m_ok_a"), "甲"), node(testId("m_ok_b"), "乙")]);
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS });
    ledger.load();
    const line = ledger.healthLine();
    check("正常图不报同 key", !line.includes("同 key 多 active"), line);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testGraphInvariants() {
  // 2026-12-02 新增的四条盘上不变量：同 key 双 active、自指边、重复边、ts 非时间。
  const base = (id, over = {}) => ({ ...node(id, "键" + id), ...over });
  const graphOf = (nodes) => ({ version: 1, nodes, areas: { defs: {}, removed: [] } });
  const dup = validateGraph(graphOf([base(testId("m_a"), { key: "同名" }), base(testId("m_b"), { key: "同名" })]));
  check("同 key 双 active 被认出", dup.some((line) => line.includes("同 key")), dup.join("；"));
  const self = validateGraph(graphOf([base(testId("m_a"), { edges: [{ to: testId("m_a"), type: "related_to" }] })]));
  check("自指边被认出", self.some((line) => line.includes("指向自己")), self.join("；"));
  const twice = validateGraph(
    graphOf([
      base(testId("m_a"), {
        edges: [
          { to: testId("m_b"), type: "related_to" },
          { to: testId("m_b"), type: "related_to" },
        ],
      }),
      base(testId("m_b")),
    ]),
  );
  check("重复边被认出", twice.some((line) => line.includes("重复")), twice.join("；"));
  const badTs = validateGraph(graphOf([base(testId("m_a"), { ts: "昨天" })]));
  check("非时间的 ts 被认出", badTs.some((line) => line.includes("ts 不是可解析")), badTs.join("；"));
  // 状态表只有 node-tables.STATUSES 一份：盘上校验认的必须和写端同一张表（2026-12-02）。
  const badStatusNode = validateGraph(graphOf([base(testId("m_a"), { status: "archivd" })]));
  check(
    "盘上校验用同一张状态表",
    badStatusNode.some((line) => line.includes("archivd") && line.includes("非法")),
    badStatusNode.join("；"),
  );
}

async function testWriteRejects() {
  const root = freshRoot("p4-write-reject");
  try {
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS });
    ledger.load();
    let badStatus = null;
    try {
      await ledger.append({ t: "write", node: { ...node(testId("m_bad"), "写了坏状态"), status: "archivd" } });
    } catch (error) {
      badStatus = error;
    }
    check("写端拒非法 status", badStatus !== null && String(badStatus.message).includes("status"), String(badStatus?.message ?? ""));
    let badId = null;
    try {
      await ledger.append({ t: "write", node: { ...node("m_ok_probe", "合法占位"), id: "m_not_a_uuid" } });
    } catch (error) {
      badId = error;
    }
    check("写端拒非 uuid 的 id", badId !== null && String(badId.message).includes("uuid"), String(badId?.message ?? ""));
    await ledger.append({ t: "write", node: node(testId("m_src"), "来源") });
    await ledger.append({ t: "write", node: node(testId("m_dst"), "目标") });
    let fakeChain = null;
    try {
      await ledger.append({ t: "link", from: testId("m_src"), to: testId("m_dst"), type: "supersedes" });
    } catch (error) {
      fakeChain = error;
    }
    check("link 造不出取代边", fakeChain !== null && String(fakeChain.message).includes("supersedes"), String(fakeChain?.message ?? ""));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = [
  "organs/ledger.mjs",
  "lib/graph-check.mjs",
  "lib/graph-file.mjs",
];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "testDuplicateKeyNotice",
    asserts: [
      "同 key 多 active 会被报出来",
      "报的是 1 组",
      "告警说清后果（写同 key 会被拒）",
    ],
    run: async () => {
      await prologue();
      await testDuplicateKeyNotice();
    },
  },
  {
    name: "testCleanGraphSilent",
    asserts: [
      "正常图不报同 key",
    ],
    run: async () => {
      await prologue();
      await testCleanGraphSilent();
    },
  },
  {
    name: "testGraphInvariants",
    asserts: [
      "同 key 双 active 被认出",
      "自指边被认出",
      "重复边被认出",
      "非时间的 ts 被认出",
      "盘上校验用同一张状态表",
    ],
    run: async () => {
      await prologue();
      await testGraphInvariants();
    },
  },
  {
    name: "testWriteRejects",
    asserts: [
      "写端拒非法 status",
      "写端拒非 uuid 的 id",
      "link 造不出取代边",
    ],
    run: async () => {
      await prologue();
      await testWriteRejects();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
