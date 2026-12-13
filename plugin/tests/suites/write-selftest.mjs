// 写入与取代：写入校验、同 key 冲突、取代链、教训检验、写后候选。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: domains/intake.mjs, tools/read.mjs（写后回读）

import { check, freshRoot, patchNode, runEach, testId } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createIntake } from "../../domains/intake.mjs";
import { BODY_MAX, SCOPE_MAX } from "../../lib/limits.mjs";
import { DEFAULT_PROVENANCE, isInferredProvenance } from "../../lib/node-tables.mjs";

async function testSupersede() {
  const root = freshRoot("supersede");
  try {
    const h = makeHarness(root);
    const old = await h.call("memory_write", {
      kind: "fact",
      key: "旧结论",
      summary: "旧的判断",
      tags: ["自检"],
      provenance: "user",
    });
    const fresh = await h.call("memory_write", {
      kind: "fact",
      key: "旧结论",
      summary: "新的判断",
      tags: ["自检"],
      provenance: "user",
      supersedes: old.id,
    });
    check("supersedes 写入成功", fresh.status === "created" && fresh.id !== old.id);

    const oldBack = await h.call("memory_read", { id: old.id });
    check("旧节点标为 superseded", oldBack.node?.status === "superseded");

    const found = await h.call("memory_search", { query: "旧结论 旧的判断 新的判断", limit: 10 });
    const ids = found.results.map((item) => item.id);
    check("被取代的不再参与召回", !ids.includes(old.id));
    check("取代它的那条在结果里", ids.includes(fresh.id));
    check("旧条目仍可按 id 取到（只增不改）", oldBack.node !== undefined);

    // 悬空的 supersedes：坏指针是写进去的，不是长出来的。拒绝，账本当没动过。
    let ghostErr = null;
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "悬空取代",
        summary: "supersedes 指向不存在的 id",
        provenance: "doc",
        supersedes: testId("m_deadbeef"),
      });
    } catch (error) {
      ghostErr = error;
    }
    check("悬空 supersedes 被拒（fail-closed）", ghostErr !== null);
    check(
      "拒绝时说明是坏指针",
      String(ghostErr?.message ?? "").includes("不存在"),
      ghostErr?.message ?? "",
    );
    const ghostPool = await h.call("memory_search", { query: "悬空取代", limit: 20 });
    check("被拒的写入没有落成节点", !ghostPool.results.some((item) => item.key === "悬空取代"));

    // 不能接在已被取代的旧版本后面：同 key 有活版本时，supersedes 旧版只该得到 duplicate。
    const stale = await h.call("memory_write", {
      kind: "fact",
      key: "旧结论",
      summary: "想接在 v1 后面",
      provenance: "user",
      supersedes: old.id,
    });
    check(
      "不能反复替换已被取代的旧版本",
      stale.status === "duplicate" && stale.existing?.id === fresh.id,
      JSON.stringify(stale),
    );

    // 归档后的同 key 必须能重写；旧行为逼调用方 supersedes 一个 archived 节点，
    // 那会把 archived 改成 superseded（再也还原不回来）。
    const doomed = await h.call("memory_write", {
      kind: "fact",
      key: "归档后可重写",
      summary: "先归档",
      provenance: "doc",
    });
    patchNode(root, doomed.id, { status: "archived" });
    const h2 = makeHarness(root);
    let archSuper = null;
    try {
      await h2.call("memory_write", {
        kind: "fact",
        key: "归档后可重写",
        summary: "想取代归档块",
        provenance: "doc",
        supersedes: doomed.id,
      });
    } catch (error) {
      archSuper = error;
    }
    check(
      "supersedes 指向已归档的块被拒",
      archSuper !== null && String(archSuper.message).includes("active 的节点"),
      archSuper?.message ?? "",
    );
    const rewritten = await h2.call("memory_write", {
      kind: "fact",
      key: "归档后可重写",
      summary: "不带 supersedes 直接重写",
      provenance: "doc",
    });
    check("归档后的同 key 可以直接重写", rewritten.status === "created");
    const doomedBack = await h2.call("memory_read", { id: doomed.id });
    check("重写没有把归档块改写成被取代", doomedBack.node?.status === "archived");
    const rewrittenBack = await h2.call("memory_read", { id: rewritten.id });
    check("重写产生的是新的活节点", rewrittenBack.node?.status === "active");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testLessonTesting() {
  const root = freshRoot("lesson");
  try {
    const h = makeHarness(root);
    // 顺序很关键：先写"将被检验"的那条（更旧、recency 更低），再写未经检验的那条。
    // 这样若"未经检验"不降权，新写的那条必然靠新鲜度排在前面——断言才有意义。
    const held = await h.call("memory_write", {
      kind: "lesson",
      key: "甲条目B",
      summary: "同等相关检验",
      tags: ["l"],
      provenance: "doc",
    });
    const untested = await h.call("memory_write", {
      kind: "lesson",
      key: "甲条目A",
      summary: "同等相关检验",
      tags: ["l"],
      provenance: "doc",
    });
    const back = await h.call("memory_read", { id: untested.id });
    check("lesson 写入时 tested=false（默认未经检验）", back.node?.tested === false);

    const tested = await h.call("memory_test", {
      id: held.id,
      verdict: "held",
      note: "拿一个反例试过，它站住了",
    });
    check("memory_test held 成功", tested.status === "tested" && tested.tested === true);
    const afterHeld = await h.call("memory_read", { id: held.id });
    check("held 之后 tested=true", afterHeld.node?.tested === true);

    const ranked = await h.call("memory_search", { query: "同等相关检验", limit: 2 });
    check(
      "同等相关时，已检验的教训排在未经检验的前面",
      ranked.results[0]?.key === "甲条目B",
      `实得 ${ranked.results.map((item) => item.key).join(" > ")}`,
    );

    const doomed = await h.call("memory_write", {
      kind: "lesson",
      key: "会被推翻的教训",
      summary: "这条很快会被推翻",
      tags: ["l2"],
      provenance: "doc",
    });
    await h.call("memory_test", { id: doomed.id, verdict: "broken", note: "反例成立，规则不成立" });
    const afterBroken = await h.call("memory_read", { id: doomed.id });
    check("broken 直接把教训归档", afterBroken.node?.status === "archived");
    check("broken 之后 tested=true（检验过，只是结论被推翻）", afterBroken.node?.tested === true);
    const searchAfter = await h.call("memory_search", { query: "这条很快会被推翻", limit: 5 });
    check(
      "被推翻的教训退出召回",
      !searchAfter.results.some((item) => item.id === doomed.id),
    );

    const dup = await h.call("memory_write", {
      kind: "lesson",
      key: "重复教训",
      summary: "与另一条是同一条教训",
      provenance: "doc",
    });
    const merged = await h.call("memory_test", { id: dup.id, verdict: "merged", note: "并入「会被推翻的教训」" });
    const afterMerged = await h.call("memory_read", { id: dup.id });
    check(
      "merged 归档、不算被推翻",
      merged.verdict === "merged" && afterMerged.node?.status === "archived" && afterMerged.node?.tested !== true,
      JSON.stringify({ verdict: merged.verdict, status: afterMerged.node?.status, tested: afterMerged.node?.tested }),
    );

    let noNote = null;
    try {
      await h.call("memory_test", { id: untested.id, verdict: "held", note: "  " });
    } catch (error) {
      noNote = error;
    }
    check("没有 note 的检验被拒（没有反例不算检验）", noNote !== null);

    // 2026-12-09（TL-5）：缺参曾被说成「找不到 id=」，把人引向检索；缺参就报缺参（E-2 口径）。
    let missingTestId = "";
    try {
      await h.call("memory_test", { verdict: "held", note: "x" });
    } catch (error) {
      missingTestId = String(error?.message ?? error);
    }
    let emptyTestId = "";
    try {
      await h.call("memory_test", { id: "", verdict: "held", note: "x" });
    } catch (error) {
      emptyTestId = String(error?.message ?? error);
    }
    check(
      "memory_test 缺 id 报「需要 id」而不是「找不到」（E-2 口径）",
      missingTestId.includes("需要 id") &&
        emptyTestId.includes("需要 id") &&
        !missingTestId.includes("找不到") &&
        !emptyTestId.includes("找不到"),
      `缺参：${missingTestId || "无报错"}；空串：${emptyTestId || "无报错"}`,
    );

    const notLesson = await h.call("memory_write", {
      kind: "fact",
      key: "一条事实",
      summary: "不是教训",
      provenance: "doc",
    });
    let wrongKind = null;
    try {
      await h.call("memory_test", { id: notLesson.id, verdict: "held", note: "x" });
    } catch (error) {
      wrongKind = error;
    }
    check("memory_test 只作用于 lesson", wrongKind !== null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testSupersedeGuards() {
  // ② supersedes 张冠李戴：换 key 或跨 scope 必须拒绝
  {
    const root = freshRoot("supersede-guard");
    try {
      const h = makeHarness(root);
      const keeper = await h.call("memory_write", {
        kind: "fact",
        key: "甲结论",
        summary: "不该被误伤的一条",
        provenance: "doc",
      });
      let wrongKey = null;
      try {
        await h.call("memory_write", {
          kind: "fact",
          key: "乙结论",
          summary: "换了个 key 却想取代甲",
          supersedes: keeper.id,
          provenance: "doc",
        });
      } catch (error) {
        wrongKey = error;
      }
      check("supersedes 的 key 不同被拒", wrongKey !== null);

      const other = await h.call("memory_write", {
        kind: "fact",
        key: "丙结论",
        summary: "另一条",
        scope: "project:插件",
        provenance: "doc",
      });
      let wrongScope = null;
      try {
        await h.call("memory_write", {
          kind: "fact",
          key: "丙结论",
          summary: "跨 scope 想取代它",
          supersedes: other.id,
          provenance: "doc",
        });
      } catch (error) {
        wrongScope = error;
      }
      check("跨 scope 的 supersedes 被拒", wrongScope !== null);

      const keeperBack = await h.call("memory_read", { id: keeper.id });
      check("被误指的旧节点仍是 active", keeperBack.node?.status === "active");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

}

async function testWriteNear() {
  // 写完一条就顺手给候选：suggest 一直在，但"要另外想起它"让边几乎不长出来。
  // 但没人主动要的提示，宁可沉默也不要刷屏——门槛是至少两个共享词。
  const root = freshRoot("near");
  try {
    const h = makeHarness(root);
    const a = await h.call("memory_write", {
      kind: "fact",
      key: "召回阈值 0.15",
      summary: "低于 0.15 不注入",
      provenance: "doc",
    });
    const b = await h.call("memory_write", {
      kind: "fact",
      key: "召回阈值与先验",
      summary: "召回阈值 0.15 之上按先验排",
      provenance: "doc",
    });
    check(
      "写完一条会给出相近候选",
      (b.near ?? []).some((item) => item.id === a.id),
      `near=${JSON.stringify(b.near ?? [])}`,
    );
    const c = await h.call("memory_write", {
      kind: "fact",
      key: "雨天带伞",
      summary: "出门看天气",
      provenance: "doc",
    });
    check("不相近的写入不给候选（不刷屏）", (c.near ?? []).length === 0, `near=${JSON.stringify(c.near ?? [])}`);

    await h.call("memory_write", {
      kind: "lesson",
      key: "召回先验降权",
      summary: "未经检验的教训降权 0.93",
      provenance: "inferred",
    });
    const d = await h.call("memory_write", {
      kind: "fact",
      key: "召回先验的降权系数",
      summary: "召回先验里教训降权 0.93",
      provenance: "doc",
    });
    const text = h.render("memory_write", {}, d);
    check(
      "候选里有未检验的 lesson 时，提示去 memory_test",
      text.includes("·未检验") && text.includes("memory_test"),
      text,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testSupersedeKinds() {
  const root = freshRoot("supersede-kinds");
  try {
    const h = makeHarness(root);
    const old = await h.call("memory_write", {
      kind: "fact",
      key: "折叠测试",
      summary: "旧版",
      body: "旧正文",
      provenance: "doc",
    });
    const compact = await h.call("memory_write", {
      kind: "fact",
      key: "折叠测试",
      summary: "新版",
      body: "新正文",
      provenance: "doc",
      supersedes: old.id,
      revision: "compact",
    });
    check("revision compact 落盘", compact.status === "created");
    const hidden = await h.call("memory_read", { id: old.id });
    check(
      "压实旧版默认折叠正文",
      hidden.node?.body === "" && hidden.bodyHidden === true,
      JSON.stringify({ body: hidden.node?.body, hidden: hidden.bodyHidden }),
    );
    const shown = await h.call("memory_read", { id: old.id, includeBody: true });
    check("includeBody 展开原文", shown.node?.body === "旧正文", shown.node?.body ?? "");

    const old2 = await h.call("memory_write", {
      kind: "fact",
      key: "保留测试",
      summary: "旧版2",
      body: "旧正文2",
      provenance: "doc",
    });
    await h.call("memory_write", {
      kind: "fact",
      key: "保留测试",
      summary: "新版2",
      body: "新正文2",
      provenance: "doc",
      supersedes: old2.id,
      revision: "keep",
    });
    const kept = await h.call("memory_read", { id: old2.id });
    check("keep 旧版正文默认可见", kept.node?.body === "旧正文2" && kept.bodyHidden === false);

    let bad = null;
    try {
      await h.call("memory_write", { kind: "fact", key: "坏参数", summary: "x", revision: "compact" });
    } catch (error) {
      bad = error;
    }
    check(
      "revision 不带 supersedes 被拒",
      bad !== null && String(bad.message).includes("supersedes"),
      bad?.message ?? "",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testWeightRange() {
  // 越界/非数字的 weight 过去被静默夹取（5→1、-3→0、null→0），调用方以为写的是原值。
  const root = freshRoot("weight-range");
  try {
    const h = makeHarness(root);
    const bad = [1.5, -0.1, "0.8", null, true];
    const rejected = [];
    for (let i = 0; i < bad.length; i += 1) {
      let error = null;
      try {
        await h.call("memory_write", {
          kind: "fact",
          key: `坏权重${i}`,
          summary: "应被拒",
          weight: bad[i],
        });
      } catch (e) {
        error = e;
      }
      rejected.push(error !== null && String(error.message).includes("weight"));
    }
    check("非数字/越界 weight 一律拒绝（不静默夹取）", rejected.every(Boolean), rejected.join(","));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testWriteLimits() {
  const root = freshRoot("write-limits");
  try {
    const h = makeHarness(root);
    let longKey = null;
    try {
      await h.call("memory_write", { kind: "fact", key: "长".repeat(41), summary: "x", provenance: "doc" });
    } catch (error) {
      longKey = error;
    }
    check("key 超过 40 字被拒", longKey !== null && String(longKey.message).includes("40"), longKey?.message ?? "");

    // 2026-12-08（T3 写入侧）：控制字符进 key 能伪造结果行/撕裂索引行，写入端与 graph-check 同一条判据。
    let controlKey = null;
    try {
      await h.call("memory_write", { kind: "fact", key: "a\nb", summary: "x", provenance: "doc" });
    } catch (error) {
      controlKey = error;
    }
    check(
      "key 含控制字符被拒",
      controlKey !== null && /控制字符/.test(String(controlKey.message)),
      String(controlKey?.message ?? "没有报错"),
    );

    let longSummary = null;
    try {
      await h.call("memory_write", { kind: "fact", key: "摘要超长", summary: "长".repeat(121), provenance: "doc" });
    } catch (error) {
      longSummary = error;
    }
    check("summary 超过 120 字被拒", longSummary !== null && String(longSummary.message).includes("120"), longSummary?.message ?? "");

    // EN-5（2026-12-10）：scope 与 key/区名同档有上限（含 project: 前缀）；话术给上限与实收长度。
    let longScope = "";
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "长 scope",
        summary: "x",
        scope: `project:${"长".repeat(41)}`,
        provenance: "doc",
      });
    } catch (error) {
      longScope = String(error?.message ?? error);
    }
    check(
      "scope 超过 40 字被拒（带上限与实收）",
      longScope.includes(String(SCOPE_MAX)) && longScope.includes("49"),
      longScope || "没有报错",
    );

    // EN-8（2026-12-10）：body 是整段散文，但也要有域；话术给上限与实收长度。
    let longBody = "";
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "长 body",
        summary: "x",
        body: "字".repeat(BODY_MAX + 1),
        provenance: "doc",
      });
    } catch (error) {
      longBody = String(error?.message ?? error);
    }
    check(
      "body 超过 2048 字被拒（带上限与实收）",
      longBody.includes(String(BODY_MAX)) && longBody.includes(String(BODY_MAX + 1)),
      longBody || "没有报错",
    );
    const full = await h.call("memory_write", {
      kind: "fact",
      key: "满 body",
      summary: "x",
      body: "字".repeat(BODY_MAX),
      provenance: "doc",
    });
    check("body 正好到上限可写（上限不是「小于」）", full.status === "created", JSON.stringify(full.status));

    let punct = null;
    try {
      await h.call("memory_write", { kind: "fact", key: "!!!", summary: "x", provenance: "doc" });
    } catch (error) {
      punct = error;
    }
    check("纯标点 key 被拒", punct !== null && String(punct.message).includes("标点"), punct?.message ?? "");

    const broken = await h.call("memory_write", { kind: "fact", key: "坏节点", summary: "缺 key", provenance: "doc" });
    patchNode(root, broken.id, { key: undefined });
    const reloaded = makeHarness(root);
    const written = await reloaded.call("memory_write", { kind: "fact", key: "undefined", summary: "不该被判重", provenance: "doc" });
    check("缺 key 的坏节点不占 byKey 槽", written.status === "created", JSON.stringify(written));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testWriteAreaHint() {
  // 只落在专项区的节点默认检索不到：写入结果必须自己说出来（否则人以为写进去了就能搜到）。
  const root = freshRoot("write-area-hint");
  try {
    const h = makeHarness(root);
    // 现立一个 special 区，不依赖种子里有哪几个区。
    await h.call("memory_area", { action: "create", id: "专项测试", desc: "默认不可见" });
    const specialArgs = { kind: "fact", key: "专项写入", summary: "x", area: ["专项测试"] };
    const special = await h.call("memory_write", specialArgs);
    check("写进不可召回区的结果标记默认不可见", special.hiddenByDefault === true, JSON.stringify(special.hiddenByDefault));
    check(
      "不可召回区写入的渲染带提示",
      h.render("memory_write", specialArgs, special).includes("默认检索看不到"),
      h.render("memory_write", specialArgs, special),
    );
    const pubArgs = { kind: "fact", key: "公共写入", summary: "y", area: ["公共测试"] };
    await h.call("memory_area", { action: "create", id: "公共测试", desc: "默认可见", recallable: true });
    const pub = await h.call("memory_write", pubArgs);
    check("写公共区不带默认不可见标记", pub.hiddenByDefault === false, JSON.stringify(pub.hiddenByDefault));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testIntakeWarnings() {
  // 2026-12-05（M-8）：分拣器并列候选的警告必须从 apply 返回值出去（工具渲染 value.warnings）。
  const appended = [];
  const ledger = { byKeyOf: () => undefined, live: () => undefined, append: async (op) => appended.push(op) };
  const areas = { classifyDetailed: () => ({ areas: [], tie: ["甲", "乙"] }), table: () => ({ recallableIds: [] }) };
  const intake = createIntake({ ledger, areas, now: () => "2026-01-01T00:00:00.000Z" });
  const out = await intake.apply({ kind: "fact", key: "并列", summary: "两个区都能命中", provenance: "doc" });
  check(
    "intake：分拣警告进入返回值",
    Array.isArray(out.warnings) && out.warnings.length === 1 && out.warnings[0].includes("甲 / 乙"),
    JSON.stringify(out.warnings),
  );
  check("intake：警告不阻止落盘", appended.length === 1 && out.status === "created", JSON.stringify(appended.length));
}

async function testJsonBodyHidden() {
  // C-2（2026-12-05）：美化过的单个 JSON 也要按原始数据拒收——逐行 parse 曾把它放行。
  const root = freshRoot("json-body");
  try {
    const h = makeHarness(root);
    let error = null;
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "美化 JSON 正文",
        summary: "整段 JSON 也要藏",
        body: '{\n  "a": 1\n}',
        provenance: "doc",
      });
    } catch (thrown) {
      error = thrown;
    }
    check(
      "美化过的单个 JSON 被拒（C-2）",
      error !== null && /散文/.test(String(error.message)),
      String(error?.message ?? "没有报错"),
    );
    let objectError = null;
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "对象正文",
        summary: "对象 body 不应落成 [object Object]",
        body: { steps: [1] },
        provenance: "doc",
      });
    } catch (thrown) {
      objectError = thrown;
    }
    check(
      "对象 body 被拒（不再折成 [object Object]）",
      objectError !== null && /body 必须是字符串/.test(String(objectError.message)),
      String(objectError?.message ?? "没有报错"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testEmptyArgGates() {
  // 02 §0：空串默认 = 类型错；未设置的唯一表达 = 省略字段。空数组同理（只有 area: [] 显式 meaningful）。
  // 这些参数过去会在 schema 层「typeof 就放行」，然后被 intake 折算（"" → global、[] → 空标签），
  // 调用方以为写的是原值。闸必须在 execute 入口、写盘前。
  const root = freshRoot("empty-args");
  try {
    const h = makeHarness(root);
    const rejected = async (label, patch, pieces) => {
      let message = "";
      try {
        await h.call("memory_write", {
          kind: "fact",
          key: `空值闸 ${label}`,
          summary: "空值应被拒",
          provenance: "doc",
          ...patch,
        });
      } catch (error) {
        message = String(error?.message ?? error);
      }
      check(
        `空值：${label} 被拒并给出省略出路`,
        message !== "" && pieces.every((piece) => message.includes(piece)),
        message || "没有报错（写进去了）",
      );
    };
    await rejected("body 空串", { body: "" }, ["body", "空串", "整个省略该字段"]);
    await rejected("scope 空串", { scope: "" }, ["scope", "空串", "整个省略该字段"]);
    await rejected("tags 空数组", { tags: [] }, ["tags", "空数组", "整个省略该字段"]);
    await rejected("supersedes 数字", { supersedes: 123 }, ["supersedes", "必须是字符串 id", "整个省略该字段"]);
    await rejected("supersedes 空串", { supersedes: "" }, ["supersedes", "必须是字符串 id", "整个省略该字段"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// C13：省略参数的默认值必须从单源取。这里钉「省略 provenance → DEFAULT_PROVENANCE」；
// 值不写字面量，改 DEFAULT_PROVENANCE 时这条断言必须跟着变红（2026-12-12）。
async function testDefaultProvenance() {
  const root = freshRoot("default-provenance");
  try {
    const h = makeHarness(root);
    const written = await h.call("memory_write", { kind: "fact", key: "缺省来源", summary: "省略 provenance 的写入" });
    check("省略 provenance 的写入成功", written.status === "created", JSON.stringify(written.status));
    const back = await h.call("memory_read", { id: written.id });
    check(
      "省略 provenance 时落盘为默认来源（且默认是「推断」）",
      back.node?.provenance === DEFAULT_PROVENANCE && isInferredProvenance(back.node?.provenance),
      `实得 ${JSON.stringify(back.node?.provenance)}，DEFAULT=${JSON.stringify(DEFAULT_PROVENANCE)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 2026-12-12（A13）：tags 按元素、test.note 统一走一行字段的控制字符闸——控制字符不许落盘。
async function testOneLineGates() {
  const root = freshRoot("one-line");
  try {
    const h = makeHarness(root);
    let tagsError = "";
    try {
      await h.call("memory_write", { kind: "fact", key: "坏 tag", summary: "x", tags: ["ok", "第二行\n伪造"] });
    } catch (error) {
      tagsError = String(error?.message ?? error);
    }
    check(
      "tags 第 2 个元素含换行被拒（点名第几个 + 省略出路）",
      tagsError.includes("tags[2]") && tagsError.includes("控制字符") && tagsError.includes("整个省略"),
      tagsError || "没有报错（写进去了）",
    );
    const lesson = await h.call("memory_write", { kind: "lesson", key: "坏 note 检验", summary: "x" });
    let noteError = "";
    try {
      await h.call("memory_test", { id: lesson.id, verdict: "held", note: "第一行\n第二行" });
    } catch (error) {
      noteError = String(error?.message ?? error);
    }
    check(
      "test.note 含控制字符被拒（走 assertOneLine）",
      noteError.includes("note") && noteError.includes("控制字符"),
      noteError || "没有报错（note 落盘了）",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = [
  "domains/intake.mjs",
  "lib/model.mjs",
  "organs/ledger.mjs",
  "lib/limits.mjs",
  "domains/recall.mjs",
  "lib/node-tables.mjs",
];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "intake：分拣警告进入返回值",
      "intake：警告不阻止落盘",
      "美化过的单个 JSON 被拒（C-2）",
      "对象 body 被拒（不再折成 [object Object]）",
      "supersedes 写入成功",
      "旧节点标为 superseded",
      "被取代的不再参与召回",
      "取代它的那条在结果里",
      "旧条目仍可按 id 取到（只增不改）",
      "悬空 supersedes 被拒（fail-closed）",
      "拒绝时说明是坏指针",
      "被拒的写入没有落成节点",
      "不能反复替换已被取代的旧版本",
      "supersedes 指向已归档的块被拒",
      "归档后的同 key 可以直接重写",
      "重写没有把归档块改写成被取代",
      "重写产生的是新的活节点",
      "lesson 写入时 tested=false（默认未经检验）",
      "memory_test held 成功",
      "held 之后 tested=true",
      "同等相关时，已检验的教训排在未经检验的前面",
      "broken 直接把教训归档",
      "broken 之后 tested=true（检验过，只是结论被推翻）",
      "被推翻的教训退出召回",
      "merged 归档、不算被推翻",
      "没有 note 的检验被拒（没有反例不算检验）",
      "memory_test 缺 id 报「需要 id」而不是「找不到」（E-2 口径）",
      "memory_test 只作用于 lesson",
      "supersedes 的 key 不同被拒",
      "跨 scope 的 supersedes 被拒",
      "被误指的旧节点仍是 active",
      "写完一条会给出相近候选",
      "不相近的写入不给候选（不刷屏）",
      "候选里有未检验的 lesson 时，提示去 memory_test",
      "revision compact 落盘",
      "压实旧版默认折叠正文",
      "includeBody 展开原文",
      "keep 旧版正文默认可见",
      "revision 不带 supersedes 被拒",
      "非数字/越界 weight 一律拒绝（不静默夹取）",
      "key 超过 40 字被拒",
      "key 含控制字符被拒",
      "summary 超过 120 字被拒",
      "scope 超过 40 字被拒（带上限与实收）",
      "body 超过 2048 字被拒（带上限与实收）",
      "body 正好到上限可写（上限不是「小于」）",
      "纯标点 key 被拒",
      "缺 key 的坏节点不占 byKey 槽",
      "写进不可召回区的结果标记默认不可见",
      "不可召回区写入的渲染带提示",
      "写公共区不带默认不可见标记",
      "空值：body 空串 被拒并给出省略出路",
      "空值：scope 空串 被拒并给出省略出路",
      "空值：tags 空数组 被拒并给出省略出路",
      "空值：supersedes 数字 被拒并给出省略出路",
      "空值：supersedes 空串 被拒并给出省略出路",
      "省略 provenance 的写入成功",
      "省略 provenance 时落盘为默认来源（且默认是「推断」）",
      "tags 第 2 个元素含换行被拒（点名第几个 + 省略出路）",
      "test.note 含控制字符被拒（走 assertOneLine）",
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
    ["testIntakeWarnings", testIntakeWarnings],
    ["testJsonBodyHidden", testJsonBodyHidden],
    ["testSupersede", testSupersede],
    ["testLessonTesting", testLessonTesting],
    ["testSupersedeGuards", testSupersedeGuards],
    ["testWriteNear", testWriteNear],
    ["testSupersedeKinds", testSupersedeKinds],
    ["testWeightRange", testWeightRange],
    ["testWriteLimits", testWriteLimits],
    ["testWriteAreaHint", testWriteAreaHint],
    ["testEmptyArgGates", testEmptyArgGates],
    ["testDefaultProvenance", testDefaultProvenance],
    ["testOneLineGates", testOneLineGates],
  ]);
}