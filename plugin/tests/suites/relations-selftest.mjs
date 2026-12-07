// 关系与图结构：建边、扇出、活性、展开、建议、取代链、渲染回退。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: tools/relations.mjs, lib/format.mjs

import { check, freshRoot, makeHarness, patchNode, runEach, testId } from "../harness.mjs";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { formatExpand, formatNode, formatResults } from "../../lib/format.mjs";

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

    // ② 展开：层数、排序、上限、过滤
    const one = await h.call("memory_expand", { id: a.id });
    const ids1 = one.nodes.map((n) => n.id);
    check("展开默认只走一层", ids1.includes(b.id) && ids1.includes(c.id) && !ids1.includes(d.id), ids1.join(","));
    check("同层内反证排在支持前面", one.nodes[0]?.id === c.id, one.nodes.map((n) => n.type).join(","));
    const two = await h.call("memory_expand", { id: a.id, depth: 2 });
    check("depth=2 能走到二阶", two.nodes.some((n) => n.id === d.id));
    const capped = await h.call("memory_expand", { id: a.id, depth: 2, limit: 1 });
    check(
      "limit 真的截断并报出来",
      capped.nodes.length === 1 && capped.truncated === true && capped.hiddenNeighbors > 0,
      JSON.stringify({ n: capped.nodes.length, t: capped.truncated, h: capped.hiddenNeighbors }),
    );
    check(
      "截断字段叫 hiddenNeighbors（不再有 hiddenByLimit）",
      capped.hiddenByLimit === undefined && capped.hiddenNeighbors !== undefined,
      JSON.stringify(Object.keys(capped)),
    );
    // 2026-12-05：域层不再夹取。非法值只能由工具层硬拒，不能静默变成 1/10。
    for (const [name, args, needle] of [
      ["expand：depth 0 硬拒而不是夹成 1", { id: a.id, depth: 0 }, "depth"],
      ["expand：depth 越界硬拒而不是夹成上限", { id: a.id, depth: 3 }, "depth"],
      ["expand：limit 0 硬拒而不是夹成 1", { id: a.id, limit: 0 }, "limit"],
      ["expand：limit 越界硬拒而不是夹成上限", { id: a.id, limit: 21 }, "limit"],
    ]) {
      let message = "";
      try {
        await h.call("memory_expand", args);
      } catch (error) {
        message = String(error?.message ?? error);
      }
      check(name, message.includes(needle), message || "没有报错（参数被接受了）");
    }
    const filtered = await h.call("memory_expand", { id: a.id, types: ["contradicts"] });
    check("types 过滤生效", filtered.nodes.length === 1 && filtered.nodes[0].id === c.id);

    // ③ 批量扇出与逐条校验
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

    // ④ 发现：suggest 给候选，连上后不再出现
    const s1 = await h.call("memory_write", {
      kind: "fact",
      key: "相似甲：沙箱管道",
      summary: "沙箱里管道捕获失败",
      tags: ["gr"],
      provenance: "doc",
    });
    const s2 = await h.call("memory_write", {
      kind: "fact",
      key: "相似乙：沙箱管道",
      summary: "沙箱里管道捕获报错",
      tags: ["gr"],
      provenance: "doc",
    });
    const sug = await h.call("memory_suggest", { id: s1.id });
    check(
      "suggest 给出相似但未连的节点",
      (sug.suggestions ?? []).some((item) => item.id === s2.id),
      JSON.stringify((sug.suggestions ?? []).map((item) => item.id)),
    );
    await h.call("memory_link", { from: s1.id, targets: [s2.id], type: "related_to", note: "都在讲沙箱管道" });
    const sug2 = await h.call("memory_suggest", { id: s1.id });
    check("suggest 排除已连的节点", !(sug2.suggestions ?? []).some((item) => item.id === s2.id));

    // 2026-12-05（低13）：与 memory_expand 同口径——非整数/越界硬拒，不夹取回落。
    let badLimit = null;
    try {
      await h.call("memory_suggest", { id: s1.id, limit: 0 });
    } catch (error) {
      badLimit = String(error?.message ?? error);
    }
    check("suggest：limit 0 硬拒而不是夹成 1", badLimit !== null && badLimit.includes("1..20"), String(badLimit));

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
    // 新建边必须写 note：不写理由的边会跟着每次 expand 被读到，等于噪声。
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

    // ③ 纤维活性：归档一端 → 边失效；还原 → 边复活
    patchNode(root, b.id, { status: "archived" });
    const h2 = makeHarness(root, undefined, { maintenance: true });
    // h2 之后一律走 h2：两个实例各持一份内存图，混用会让后写的节点在另一个实例里"不存在"。
    const add2 = (key, summary, extra = {}) =>
      h2.call("memory_write", { kind: "fact", key, summary, tags: ["gr"], provenance: "doc", ...extra });
    const deadExpand = await h2.call("memory_expand", { id: a.id });
    check("归档后死纤维默认不走", !deadExpand.nodes.some((n) => n.id === b.id));
    const withDead = await h2.call("memory_expand", { id: a.id, includeDead: true });
    const deadRow = withDead.nodes.find((n) => n.id === b.id);
    check("includeDead 能拿到死纤维并标出来", deadRow?.dead === true, JSON.stringify(deadRow ?? null));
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
    const afterRestore = await h2.call("memory_expand", { id: a.id });
    check("还原后纤维复活", afterRestore.nodes.some((n) => n.id === b.id));

    // 入边方向单独钉一次（2026-11-15 补）：上面两条走的是出边分支，入边分支一直没人钉。
    // X→Y，X 归档后从 Y 展开：默认不出现 X，includeDead 才出现并标死。
    const inboundFrom = await add2("入边的一端", "这条会被归档");
    const inboundTo = await add2("入边的终点", "被旧结论指向的那条");
    await h2.call("memory_link", { from: inboundFrom.id, targets: [inboundTo.id], type: "related_to", note: "入边方向测试" });
    patchNode(root, inboundFrom.id, { status: "archived" });
    const h3 = makeHarness(root, undefined);
    const inExpand = await h3.call("memory_expand", { id: inboundTo.id });
    check(
      "已归档的块从入边方向也走不进来",
      !inExpand.nodes.some((n) => n.id === inboundFrom.id),
      JSON.stringify(inExpand.nodes.map((n) => n.id)),
    );
    const inDeadExpand = await h3.call("memory_expand", { id: inboundTo.id, includeDead: true });
    const inDeadRow = inDeadExpand.nodes.find((n) => n.id === inboundFrom.id);
    check("入边的死纤维标成断", inDeadRow?.dead === true, JSON.stringify(inDeadRow ?? null));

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
    const staleExpand = await h2.call("memory_expand", { id: a.id });
    check("指向被取代节点的关系默认不走", !staleExpand.nodes.some((n) => n.id === keeper.id));
    const staleDead = await h2.call("memory_expand", { id: a.id, includeDead: true });
    check("被取代那一端标成死纤维", staleDead.nodes.find((n) => n.id === keeper.id)?.dead === true);
    const finaleDead = await h2.call("memory_expand", { id: finale.id, includeDead: true });
    check("即使 includeDead 也不把取代链当邻域", !finaleDead.nodes.some((n) => n.id === keeper.id));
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
  // 2026-12-07：死纤维默认完全静默（提示它等于让归档/被取代失去意义）；要看必须显式 includeDead。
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
    "formatExpand 有活邻居时静默不报死纤维",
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
    "formatExpand 零结果也不报死纤维",
    !emptyWithDead.includes("另有") && !emptyWithDead.includes("已归档"),
    emptyWithDead,
  );
}

export const covers = ["tools/relations.mjs", "domains/relations.mjs", "lib/format.mjs", "lib/links.mjs"];

export async function run() {
  await runEach([
    ["testGraphStructure", testGraphStructure],
    ["testFormatFallback", testFormatFallback],
    ["testFormatMissingFields", testFormatMissingFields],
    ["testFormatFoldNewlines", testFormatFoldNewlines],
  ]);
}