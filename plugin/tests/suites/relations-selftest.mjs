// 关系与图结构：建边、扇出、活性、取代链、渲染回退。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: tools/relations.mjs, lib/format.mjs

import { check, freshRoot, patchGraph, patchNode, runEach, testId } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { formatExpand, formatNode, formatResults } from "../../lib/format.mjs";
import { defaultLinkType, linkRank, linkTypes } from "../../lib/links.mjs";
import { createRelations } from "../../domains/relations.mjs";

async function testGraphStructure() {
  const root = freshRoot("graph");
  try {
    const h = makeHarness(root);
    const add = (key, summary, extra = {}) =>
      h.call("memory_write", { kind: "fact", key, summary, tags: ["gr"], provenance: "doc", ...extra });
    const a = await add("核心结论甲", "核心记忆甲的正文");
    const b = await add("支持证据乙", "支持证据乙的正文");
    const c = await add("反例丙", "反证丙的正文");
    const d = await add("二阶来源丁", "二阶来源丁的正文");

    // ① 建边
    const l1 = await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "甲由乙支撑" });
    check("建边成功", l1.status === "linked" && l1.linked.includes(b.id), JSON.stringify(l1));
    const again = await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports" });
    check("同一关系重复建立幂等", again.status === "exists" && again.existed.includes(b.id), JSON.stringify(again));
    const backA = await h.call("memory_read", { id: a.id });
    check(
      "边与 note 落盘在 from 上",
      (backA.out ?? []).some((e) => e.to === b.id && e.type === "supports" && e.note === "甲由乙支撑"),
      JSON.stringify(backA.out),
    );
    check("没被指的一侧没有入边", (backA.incoming ?? []).length === 0);
    const outText = h.render("memory_read", { id: a.id }, backA);
    check(
      "出边渲染带目标标题（不只给 id）",
      outText.includes(`supports→「${b.key}」`) && outText.includes(b.id),
      outText,
    );

    await h.call("memory_link", { from: a.id, targets: [c.id], type: "contradicts", note: "丙是甲的反例" });
    await h.call("memory_link", { from: c.id, targets: [d.id], type: "derived_from", note: "丙由丁推出" });
    const backB = await h.call("memory_read", { id: b.id });
    check(
      "被连的一端能看到入边",
      (backB.incoming ?? []).some((e) => e.from === a.id && e.type === "supports"),
      JSON.stringify(backB.incoming),
    );
    const inText = h.render("memory_read", { id: b.id }, backB);
    check(
      "入边渲染带来源标题（不只给 id）",
      inText.includes(`「${a.key}」`) && inText.includes(`${a.id}→supports`),
      inText,
    );
    // 2026-12-13（待办 §一·1）：入边反证必须在搜索结果里可见——查询只命中被反证的一侧时，
    // 不能只显示「关联 0」而把反证藏在 memory_read 里。
    const refSearch = await h.call("memory_search", { query: c.key, limit: 20 });
    const cHit = (refSearch.results ?? []).find((r) => r.id === c.id);
    check(
      "入边反证：被 ACTIVE 来源 contradicts 的条目带 refutedBy",
      cHit?.refutedBy === 1,
      JSON.stringify({ found: cHit !== undefined, refutedBy: cHit?.refutedBy ?? null }),
    );
    const refText = h.render("memory_search", { query: c.key, limit: 20 }, refSearch);
    check("入边反证：结果行显示「被反证1」", refText.includes("被反证1"), refText);

    // ② 批量扇出与逐条校验
    const e = await add("扇出终点己", "扇出测试的目标己");
    const f = await add("扇出终点庚", "扇出测试的目标庚");
    const g = await add("扇出终点辛", "扇出测试的目标辛");
    // 必须有两个**有效**终点：只有一个时，"连完第一条就 break" 与正常扇出不可区分。
    let fan;
    try {
      fan = await h.call("memory_link", { from: e.id, targets: [f.id, g.id, testId("m_deadbeef")], type: "related_to", note: "同一批扇出" });
    } catch (error) {
      // 批量里坏 id 直接抛错时这里会抛出；不接住，整轮在断言之前就中止，
      // 变异检查会把它记成"红了"而没有任何断言失败（2026-11-14 核对 expect 时发现）。
      fan = { error: String(error?.message ?? error) };
    }
    check("一次扇出多条", fan.linked?.length === 2 && fan.status === "linked", JSON.stringify(fan));
    check(
      "批量里坏的 id 只跳过、不中断",
      fan.rejected?.length === 1 && fan.rejected[0].reason === "不存在",
      JSON.stringify(fan.rejected),
    );
    const fanAgain = await h.call("memory_link", { from: e.id, targets: [f.id], type: "related_to" });
    check("批量重连已存在的边不重复记", fanAgain.status === "exists" && fanAgain.linked.length === 0);

    // 逐条校验建边：自连、空处、未知类型、缺 note
    for (const [name, args, needle] of [
      ["自连被跳过", { from: a.id, targets: [a.id], type: "related_to" }, "不能连自己"],
      ["指向不存在的 id 被跳过", { from: a.id, targets: [testId("m_deadbeef")], type: "related_to" }, "不存在"],
    ]) {
      const out = await h.call("memory_link", args);
      check(
        name,
        (out.rejected ?? []).some((row) => String(row.reason).includes(needle)),
        JSON.stringify(out.rejected ?? []),
      );
    }
    let badType = null;
    try {
      await h.call("memory_link", { from: a.id, targets: [b.id], type: "likes" });
    } catch (error) {
      badType = error;
    }
    check("未知关系类型被拒", badType !== null, badType?.message ?? "没有报错");
    // 新建边必须写 note：不写理由的边会跟着每次读取被读到，等于噪声。
    const noNote = await h.call("memory_link", { from: a.id, targets: [d.id], type: "supports" });
    check(
      "新建边缺 note 被拒",
      (noNote.rejected ?? []).some((row) => String(row.reason).includes("note")),
      JSON.stringify(noNote.rejected ?? []),
    );
    // 2026-12-02（R-4）：schema 里 note 若标 required，描述承诺的「已存在的边重连不必再写」永远不可达。
    check(
      "note 在 schema 里非必填（重连可省 note）",
      h.schema("memory_link")?.properties?.note?.required !== true,
      JSON.stringify(h.schema("memory_link")?.properties?.note ?? null),
    );

    const proj = await add("项目决定戊", "项目的决定戊的正文", { scope: "project:文学史" });
    const cross = await h.call("memory_link", { from: a.id, targets: [proj.id], type: "supports", note: "甲的结论支持文学史项目的决定" });
    check("跨 scope 建边允许", cross.status === "linked");

    // ③ 边活性：归档一端 → 边失效；还原 → 边复活
    patchNode(root, b.id, { status: "archived" });
    const h2 = makeHarness(root, undefined, { maintenance: true });
    // h2 之后一律走 h2：两个实例各持一份内存图，混用会让后写的节点在另一个实例里"不存在"。
    const add2 = (key, summary, extra = {}) =>
      h2.call("memory_write", { kind: "fact", key, summary, tags: ["gr"], provenance: "doc", ...extra });
    const readA = await h2.call("memory_read", { id: a.id });
    check("memory_read 标出断开的出边", (readA.out ?? []).some((e) => e.to === b.id && e.dead === true));
    const linkDead = await h2.call("memory_link", { from: a.id, targets: [b.id], type: "supports" });
    check(
      "连到已归档的块被跳过",
      (linkDead.rejected ?? []).some((row) => row.id === b.id && String(row.reason).includes("已归档")),
      JSON.stringify(linkDead.rejected ?? []),
    );
    const restored = await h2.call("memory_restore", { id: b.id });
    check("已归档的块能还原", restored.status === "restored");

    // ④ 还原的边界：被取代的不能还原
    // key 不能含断言里的判据词——否则报错信息里出现「可被取代的」就会让断言假通过（真踩过）。
    const v1 = await add2("同键旧版本", "第一版正文");
    await h2.call("memory_write", {
      kind: "fact",
      key: "同键旧版本",
      summary: "第二版正文",
      tags: ["gr"],
      provenance: "doc",
      supersedes: v1.id,
    });
    let restSup = null;
    try {
      await h2.call("memory_restore", { id: v1.id });
    } catch (error) {
      restSup = error;
    }
    check(
      "被取代的不能还原",
      restSup !== null && String(restSup?.message ?? "").includes("只有已归档的块能还原"),
      restSup?.message ?? "",
    );

    // ⑤ 取代链不是关系；被取代的那一端算死
    const keeper = await add2("会被取代的结论", "先活着，后来被取代");
    await h2.call("memory_link", { from: a.id, targets: [keeper.id], type: "supports", note: "当时确实支持" });
    const finale = await h2.call("memory_write", {
      kind: "fact",
      key: "会被取代的结论",
      summary: "取代之后的新结论",
      tags: ["gr"],
      provenance: "doc",
      supersedes: keeper.id,
    });
    const readNew = await h2.call("memory_read", { id: finale.id });
    check(
      "取代链不进 out（它不是知识关系）",
      !(readNew.out ?? []).some((e) => e.type === "supersedes"),
      JSON.stringify(readNew.out ?? []),
    );
    check("取代链单独给出 supersedesTo", readNew.supersedesTo === keeper.id, String(readNew.supersedesTo ?? ""));
    const readOld = await h2.call("memory_read", { id: keeper.id });
    check("旧版本能读出「被谁取代」", readOld.replacedBy === finale.id, String(readOld.replacedBy ?? ""));
    // 不能依赖排名：limit 取满池子，靠它自己的文字必能召回，否则就是自召回坏了。
    const poolSearch = await h2.call("memory_search", { query: "会被取代的结论 取代之后的新结论", limit: 20 });
    const hit = poolSearch.results.find((r) => r.id === finale.id);
    check("关联计数不含取代链", hit !== undefined && hit.links === 0, JSON.stringify({ found: hit !== undefined, links: hit?.links ?? null }));
    const linkStale = await h2.call("memory_link", { from: a.id, targets: [keeper.id], type: "supports" });
    check(
      "连到被取代的块被跳过",
      (linkStale.rejected ?? []).some((row) => row.id === keeper.id && String(row.reason).includes("已被取代")),
      JSON.stringify(linkStale.rejected ?? []),
    );

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function testFormatFallback() {
  const node = {
    id: testId("m_fallback"),
    key: "回退路径",
    summary: "摘要",
    kind: "fact",
    scope: "global",
    status: "active",
    provenance: "inferred",
    tags: [],
    body: "",
    edges: [{ to: testId("m_old"), type: "supersedes" }],
  };
  const text = formatNode(node, [], null, "", "");
  check("formatNode 回退路径不显示 supersedes 边", !text.includes("supersedes"), text);
}

async function testFormatMissingFields() {
  // 渲染层对缺字段必须降级：崩掉会把一个好结果变成工具失败。
  const text = formatResults({
    results: [{ kind: "fact", key: "缺字段", summary: "没有 rel 与 uses", id: testId("m_x"), scope: "global" }],
  });
  check("缺 rel / uses 也能渲染", text.includes("rel=0.00") && text.includes("引用0次"), text.slice(0, 120));
}

function testFormatFoldNewlines() {
  // 2026-12-04 审计：formatNode / formatExpand 的 key/summary/note 不折叠换行，能伪造结果行。
  const text = formatNode(
    {
      id: testId("m_fold"),
      key: "两行\n标题",
      summary: "摘要第一行\n摘要第二行",
      kind: "fact",
      scope: "global",
      status: "active",
      provenance: "doc",
      tags: ["标\n签"],
      body: "",
    },
    [{ key: "邻\n居", from: testId("m_in"), type: "related_to", note: "凭\n据", dead: false }],
    [{ to: testId("m_out"), toKey: "邻\n居", type: "related_to", note: "凭\n据", dead: false }],
  );
  check("formatNode 折叠 key", text.includes("两行 标题") && !text.includes("两行\n标题"), text.slice(0, 160));
  check("formatNode 折叠 summary", text.includes("摘要第一行 摘要第二行"), text.slice(0, 200));
  check("formatNode 折叠边 note", text.includes("（凭 据）") && !text.includes("凭\n据"), text.slice(0, 300));
  const expanded = formatExpand({
    node: { id: testId("m_root"), key: "根\n标题" },
    depth: 1,
    limit: 10,
    filtered: false,
    truncated: false,
    nodes: [
      {
        id: testId("m_n"),
        key: "邻\n居",
        kind: "fact",
        status: "active",
        summary: "摘\n要",
        hop: 1,
        dir: "out",
        via: testId("m_root"),
        type: "related_to",
        note: "凭\n据",
        dead: false,
      },
    ],
  });
  check(
    "formatExpand 折叠 key/summary/note",
    expanded.includes("邻 居") && expanded.includes("摘 要") && !expanded.includes("凭\n据"),
    expanded.slice(0, 300),
  );
  // B12（2026-12-12）：formatNode 的出边/入边 id 原先裸插值——坏盘字段里的换行能伪造一行边。
  const edgeFolded = formatNode(
    { id: testId("m_root"), kind: "fact", key: "根", scope: "global", summary: "s", body: "", tags: [] },
    [{ key: "上游", from: `${testId("m_in")}\n伪造：from 换行`, type: "related_to", note: "", dead: false }],
    [{ to: `${testId("m_out")}\n伪造：to 换行`, type: "related_to", note: "", dead: false }],
  );
  check(
    "B12：formatNode 的出/入边 id 折叠换行",
    !edgeFolded.includes("\n伪造") && edgeFolded.includes("伪造：from 换行") && edgeFolded.includes("伪造：to 换行"),
    edgeFolded.slice(0, 400),
  );
  // A10（2026-12-12）：path 行的 id/type/via 原先裸插值——坏盘字段里的换行能伪造一行路径。
  const expandedPath = formatExpand({
    node: { id: testId("m_root"), key: "根" },
    depth: 1,
    limit: 10,
    filtered: false,
    truncated: false,
    nodes: [
      {
        id: `${testId("m_n")}\n伪造：id 换行`,
        key: "邻居",
        kind: "fact",
        status: "active",
        summary: "摘要",
        hop: 1,
        dir: "in",
        via: `${testId("m_root")}\n伪造：via 换行`,
        type: "related\n_to",
        note: "",
        dead: false,
      },
    ],
  });
  check(
    "A10：formatExpand 的路径行也折叠换行（id/type/via）",
    !expandedPath.includes("\n伪造") && expandedPath.includes("--related _to-->") && expandedPath.includes("伪造：id 换行"),
    expandedPath.slice(0, 400),
  );
  // 2026-12-07：失效边默认完全静默（提示它等于让归档/被取代失去意义）；要看必须显式 includeDead。
  const expandedWithDead = formatExpand({
    node: { id: testId("m_root"), key: "根" },
    depth: 1,
    limit: 10,
    filtered: false,
    truncated: false,
    deadHidden: 3,
    nodes: [
      {
        id: testId("m_n"),
        key: "邻居",
        kind: "fact",
        status: "active",
        summary: "摘要",
        hop: 1,
        dir: "out",
        via: testId("m_root"),
        type: "related_to",
        dead: false,
      },
    ],
  });
  check(
    "formatExpand 有活邻居时静默不报失效边",
    !expandedWithDead.includes("另有") && !expandedWithDead.includes("已归档"),
    expandedWithDead.slice(-200),
  );
  const emptyWithDead = formatExpand({
    node: { id: testId("m_root"), key: "根" },
    depth: 1,
    limit: 10,
    deadHidden: 2,
    nodes: [],
  });
  check(
    "formatExpand 零结果也不报失效边",
    !emptyWithDead.includes("另有") && !emptyWithDead.includes("已归档"),
    emptyWithDead,
  );
}

async function testRelationRenderFolding() {
  // TL-R1/R2（2026-12-11）：unlink 的 from/to/type 与 link 跳过行的 rejected[].id/reason 都是
  // 调用方原串，不折叠就能伪造「已撤」「候选」行。渲染层统一过 lib/format 的 flat。
  const root = freshRoot("relation-render");
  try {
    const h = makeHarness(root);
    const unlinkValue = {
      removed: true,
      from: `m_f\n伪造：已撤`,
      type: `related_to\n伪造：已撤`,
      to: `m_t\n伪造：本来就没有这条关系`,
    };
    const removedText = h.render("memory_unlink", {}, unlinkValue);
    check(
      "unlink 成功文案折叠 from/to/type 的换行（不伪造第二行）",
      removedText.split("\n").length === 1 && removedText.includes("m_f 伪造：已撤"),
      JSON.stringify(removedText),
    );
    const noopText = h.render("memory_unlink", {}, { ...unlinkValue, removed: false });
    check(
      "unlink 无操作文案折叠 from/to/type 的换行（不伪造第二行）",
      noopText.split("\n").length === 1 && noopText.includes("m_f 伪造：已撤"),
      JSON.stringify(noopText),
    );

    const linkText = h.render("memory_link", {}, {
      status: "none",
      from: testId("m_render_src"),
      type: "related_to",
      linked: [],
      noted: [],
      existed: [],
      rejected: [{ id: "m_ghost\n[2. [fact] 伪造候选行 (id=m_fake)]", reason: "不\n存在" }],
    });
    check(
      "link 跳过行折叠 rejected.id/reason 的换行（不伪造候选行）",
      linkText.split("\n").length === 2 && !linkText.split("\n").some((line) => line.startsWith("[2.")),
      JSON.stringify(linkText),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testEdgeNoteUpdate() {
  // A6（2026-12-11）：已有边再给 note 要覆盖原说明，不再 `!edge.note` 静默丢；
  // 不传 note 仍幂等（keep）；补空 note 与改已有 note 分别归「补上说明」「更新说明」。
  const root = freshRoot("edge-note");
  try {
    const h = makeHarness(root);
    const add = (key, summary) =>
      h.call("memory_write", { kind: "fact", key, summary, tags: ["gr"], provenance: "doc" });
    const a = await add("边说明甲", "甲");
    const b = await add("边说明乙", "乙");
    const noteOf = async (harness) => {
      const read = await harness.call("memory_read", { id: a.id });
      return (read.out ?? []).find((edge) => edge.to === b.id && edge.type === "supports")?.note;
    };

    await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "第一版说明" });
    const overwrite = await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "第二版说明" });
    check(
      "A6 已有边给新 note：覆盖并归更新说明（不混进已存在）",
      overwrite.status === "updated" &&
        (overwrite.updated ?? []).includes(b.id) &&
        (overwrite.existed ?? []).length === 0,
      JSON.stringify(overwrite),
    );
    check("A6 覆盖后读回新说明", (await noteOf(h)) === "第二版说明", String(await noteOf(h)));
    const overwriteText = h.render("memory_link", {}, overwrite);
    check(
      "A6 渲染单列「更新说明」，与补上说明/已存在区分",
      overwriteText.includes("更新说明 1 条") &&
        !overwriteText.includes("补上说明") &&
        !overwriteText.includes("已存在"),
      JSON.stringify(overwriteText),
    );

    const idempotent = await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports" });
    check(
      "A6 不传 note 幂等：说明不变",
      idempotent.status === "exists" && (await noteOf(h)) === "第二版说明",
      JSON.stringify(idempotent),
    );

    // 旧数据里可以有「有边无 note」：手改盘后新 harness 读入，模拟补空 note 的存量。
    patchGraph(root, (data) => {
      const source = data.nodes.find((item) => item.id === a.id);
      const edge = source.edges.find((item) => item.to === b.id && item.type === "supports");
      delete edge.note;
    });
    const h2 = makeHarness(root);
    const fill = await h2.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "补上的说明" });
    check(
      "A6 已有边补空 note：归补上说明（不算已存在）",
      fill.status === "noted" && (fill.noted ?? []).includes(b.id) && (fill.updated ?? []).length === 0,
      JSON.stringify(fill),
    );
    check("A6 补空 note 后读回新说明", (await noteOf(h2)) === "补上的说明", String(await noteOf(h2)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-12（空值闸对齐）：note 是可选参数，空串曾被当作「没给 note」（已有边 keep / 新建边 drop）；
// to 是 required，空串曾静默走 removed:false。现在两者都报错：可选参数不想用就整个省略。
async function testEmptyStringGates() {
  const root = freshRoot("empty-gates");
  try {
    const h = makeHarness(root);
    const add = (key) => h.call("memory_write", { kind: "fact", key, summary: key, tags: ["gr"], provenance: "doc" });
    const a = await add("空值闸甲");
    const b = await add("空值闸乙");
    await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "先建一条边" });

    let noteError = "";
    try {
      await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "" });
    } catch (error) {
      noteError = String(error?.message ?? error);
    }
    check(
      "空 note 被拒（不再当作没给）",
      noteError.includes("note 不能为空字符串") && noteError.includes("整个省略该字段"),
      noteError || "没有报错",
    );

    // 2026-12-12（A13）：note 是一行字段——控制字符（换行）走统一 assertOneLine，不许落盘。
    let controlNoteError = "";
    try {
      await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: "第一行\n第二行" });
    } catch (error) {
      controlNoteError = String(error?.message ?? error);
    }
    check(
      "note 含控制字符被拒（一行字段）",
      controlNoteError.includes("note") && controlNoteError.includes("控制字符"),
      controlNoteError || "没有报错（边说明带换行落盘了）",
    );

    // 2026-12-12（W 表）：note 是可选参数，但非字符串不能先进 String() 折成字面说明再落盘。
    let noteTypeError = "";
    try {
      await h.call("memory_link", { from: a.id, targets: [b.id], type: "supports", note: 123 });
    } catch (error) {
      noteTypeError = String(error?.message ?? error);
    }
    check(
      "note 传非字符串被拒（不折成字面说明）",
      noteTypeError.includes("note 必须是字符串") && noteTypeError.includes("整个省略"),
      noteTypeError || "没有报错（数字被折成说明落盘了）",
    );

    let toError = "";
    try {
      await h.call("memory_unlink", { from: a.id, to: "", type: "supports" });
    } catch (error) {
      toError = String(error?.message ?? error);
    }
    check(
      "unlink 的空 to 被拒（不再静默 removed:false）",
      toError.includes("to 不能为空字符串"),
      toError || "没有报错",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// C13：缺省边类型的读出口径。memory_link 的 type 是必填，默认值真正的消费点是
// 「旧数据/手工写入的边没有 type」——读路径必须按 defaultLinkType() 补，而不是给空串。
async function testDefaultEdgeType() {
  const root = freshRoot("edge-default");
  try {
    const h = makeHarness(root);
    const source = await h.call("memory_write", { kind: "fact", key: "缺省边甲", summary: "缺省边类型的来源端", provenance: "doc" });
    const target = await h.call("memory_write", { kind: "fact", key: "缺省边乙", summary: "缺省边类型的目标端", provenance: "doc" });
    // 模拟旧数据：边只有 to，没有 type。
    patchGraph(root, (data) => {
      const node = data.nodes.find((item) => item.id === source.id);
      node.edges = [{ to: target.id }];
    });
    const reloaded = makeHarness(root);
    const read = await reloaded.call("memory_read", { id: source.id });
    const edge = (read.out ?? []).find((item) => item.to === target.id);
    const manualTypes = linkTypes();
    const weakest = manualTypes.reduce((acc, type) => (linkRank(type) > linkRank(acc) ? type : acc), manualTypes[0]);
    check(
      "缺省边类型是最虚的一档（不把缺省关系说成证据）",
      edge?.type === defaultLinkType() && edge?.type === weakest,
      `实得 ${JSON.stringify(edge?.type)}，默认 ${JSON.stringify(defaultLinkType())}，最虚 ${JSON.stringify(weakest)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-12（A3）：区定义节点不能作关系端点。判据只留 lib/links.mjs 一份，域层直接用它——
// 旧实现只判 status，active 的区定义会进 ops（域层放行）。
async function testLinkEndpointRejectsArea() {
  const area = { id: testId("m_area_endpoint"), kind: "area", status: "active", scope: "global", key: "端点区丙" };
  const memory = { id: testId("m_mem_endpoint"), kind: "fact", status: "active", scope: "global", key: "端点记忆丙", edges: [] };
  const fake = {
    serial: (fn) => fn(),
    requireLoaded: () => {},
    get: (id) => (id === area.id ? area : id === memory.id ? memory : undefined),
    mutate: async () => {},
  };
  const domain = createRelations({ ledger: fake });
  const result = await domain.link({ from: memory.id, targets: [area.id], type: "supports", note: "凭什么" });
  check(
    "域层：区定义不能作关系端点（共用 linkEndpointProblem）",
    (result.rejected ?? []).length === 1 && String(result.rejected[0]?.reason ?? "").includes("区定义"),
    JSON.stringify(result.rejected ?? []),
  );
  check("域层：被拒时没有推任何 op（换回旧代码会 linked）", result.status !== "linked", JSON.stringify(result.status));
}

export const covers = ["domains/relations.mjs", "domains/recall.mjs", "lib/format.mjs", "lib/links.mjs"];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "建边成功",
      "同一关系重复建立幂等",
      "边与 note 落盘在 from 上",
      "没被指的一侧没有入边",
      "出边渲染带目标标题（不只给 id）",
      "被连的一端能看到入边",
      "入边渲染带来源标题（不只给 id）",
      "一次扇出多条",
      "批量里坏的 id 只跳过、不中断",
      "批量重连已存在的边不重复记",
      "自连被跳过",
      "指向不存在的 id 被跳过",
      "未知关系类型被拒",
      "新建边缺 note 被拒",
      "note 在 schema 里非必填（重连可省 note）",
      "跨 scope 建边允许",
      "memory_read 标出断开的出边",
      "连到已归档的块被跳过",
      "已归档的块能还原",
      "被取代的不能还原",
      "取代链不进 out（它不是知识关系）",
      "取代链单独给出 supersedesTo",
      "旧版本能读出「被谁取代」",
      "关联计数不含取代链",
      "入边反证：被 ACTIVE 来源 contradicts 的条目带 refutedBy",
      "入边反证：结果行显示「被反证1」",
      "连到被取代的块被跳过",
      "formatNode 回退路径不显示 supersedes 边",
      "缺 rel / uses 也能渲染",
      "formatNode 折叠 key",
      "formatNode 折叠 summary",
      "formatNode 折叠边 note",
      "formatExpand 折叠 key/summary/note",
      "B12：formatNode 的出/入边 id 折叠换行",
      "A10：formatExpand 的路径行也折叠换行（id/type/via）",
      "formatExpand 有活邻居时静默不报失效边",
      "formatExpand 零结果也不报失效边",
      "unlink 成功文案折叠 from/to/type 的换行（不伪造第二行）",
      "unlink 无操作文案折叠 from/to/type 的换行（不伪造第二行）",
      "link 跳过行折叠 rejected.id/reason 的换行（不伪造候选行）",
      "A6 已有边给新 note：覆盖并归更新说明（不混进已存在）",
      "A6 覆盖后读回新说明",
      "A6 渲染单列「更新说明」，与补上说明/已存在区分",
      "A6 不传 note 幂等：说明不变",
      "A6 已有边补空 note：归补上说明（不算已存在）",
      "A6 补空 note 后读回新说明",
      "空 note 被拒（不再当作没给）",
      "note 含控制字符被拒（一行字段）",
      "note 传非字符串被拒（不折成字面说明）",
      "unlink 的空 to 被拒（不再静默 removed:false）",
      "缺省边类型是最虚的一档（不把缺省关系说成证据）",
      "域层：区定义不能作关系端点（共用 linkEndpointProblem）",
      "域层：被拒时没有推任何 op（换回旧代码会 linked）",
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
    ["testGraphStructure", testGraphStructure],
    ["testFormatFallback", testFormatFallback],
    ["testFormatMissingFields", testFormatMissingFields],
    ["testFormatFoldNewlines", testFormatFoldNewlines],
    ["testRelationRenderFolding", testRelationRenderFolding],
    ["testEdgeNoteUpdate", testEdgeNoteUpdate],
    ["testEmptyStringGates", testEmptyStringGates],
    ["testDefaultEdgeType", testDefaultEdgeType],
    ["testLinkEndpointRejectsArea", testLinkEndpointRejectsArea],
  ]);
}