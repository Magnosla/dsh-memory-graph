// 分区与还原：区是图上的 kind=area 节点（投影），不是独立表；没有种子、没有降级窗口。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: organs/areas.mjs, tools/area.mjs, lib/area-table.mjs, migrate-areas.mjs

import { check, freshRoot, patchGraph, runEach } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLedger } from "../../organs/ledger.mjs";
import { createAreas } from "../../organs/areas.mjs";
import { checkAreaName, isAreaNode, projectAreaTable } from "../../lib/area-table.mjs";
import { memberCounts, planAreaMigration } from "../../migrate-areas.mjs";

const TS = "2026-12-09T00:00:00.000Z";

function graphOf(root) {
  return JSON.parse(readFileSync(join(root, "graph.json"), "utf8"));
}

function areaNodeOf(key, over = {}) {
  return graphOf(over.root).nodes.find((node) => isAreaNode(node) && node.key === key);
}

async function testAreas() {
  const root = freshRoot("area");
  try {
    const h = makeHarness(root);
    const pluginNode = await h.call("memory_write", {
      kind: "fact",
      key: "插件区条目",
      summary: "只在插件区可见",
      area: ["插件"],
      provenance: "doc",
    });
    const back = await h.call("memory_read", { id: pluginNode.id });
    check("area 落盘", Array.isArray(back.node?.area) && back.node.area[0] === "插件");

    let unknownArea = null;
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "不存在的区",
        summary: "x",
        area: ["不存在"],
        provenance: "doc",
      });
    } catch (error) {
      unknownArea = error;
    }
    check("未知的区被拒", unknownArea !== null);

    let recallableError = "";
    try {
      await h.call("memory_area", { action: "create", id: "布尔写错", recallable: "PUBLIC" });
    } catch (error) {
      recallableError = String(error?.message ?? error);
    }
    check(
      "recallable 传错给明确错误",
      recallableError.includes("recallable") && recallableError.includes("布尔"),
      recallableError,
    );

    const autoByTag = await h.call("memory_write", {
      kind: "fact",
      key: "自动分拣靠关键词",
      summary: "沙箱里的事",
      tags: ["沙箱"],
      provenance: "doc",
    });
    const autoBack = await h.call("memory_read", { id: autoByTag.id });
    check(
      "省略 area 时按关键词分拣",
      Array.isArray(autoBack.node?.area) && autoBack.node.area.includes("系统"),
      `实得 ${JSON.stringify(autoBack.node?.area ?? null)}`,
    );

    const specialOnly = await h.call("memory_write", {
      kind: "fact",
      key: "不可召回区不参与自动分拣",
      summary: "插件加载时的事",
      provenance: "doc",
    });
    const specialBack = await h.call("memory_read", { id: specialOnly.id });
    check(
      "自动分拣不落不可召回区",
      Array.isArray(specialBack.node?.area) && specialBack.node.area.length === 0,
      `实得 ${JSON.stringify(specialBack.node?.area ?? null)}`,
    );

    const specialScoped = await h.call("memory_write", {
      kind: "fact",
      key: "项目名与不可召回区同名",
      summary: "scope 指向不可召回区时不该自动归区",
      scope: "project:插件",
      provenance: "doc",
    });
    const specialScopedBack = await h.call("memory_read", { id: specialScoped.id });
    check(
      "scope 指向不可召回区时不自组织",
      Array.isArray(specialScopedBack.node?.area) && specialScopedBack.node.area.length === 0,
      `实得 ${JSON.stringify(specialScopedBack.node?.area ?? null)}`,
    );

    const projectScoped = await h.call("memory_write", {
      kind: "fact",
      key: "项目名即区名",
      summary: "scope 带可召回区名时自动归区",
      scope: "project:系统",
      provenance: "doc",
    });
    const projectBack = await h.call("memory_read", { id: projectScoped.id });
    check(
      "scope 的项目名自动变成区（可召回区）",
      Array.isArray(projectBack.node?.area) && projectBack.node.area.includes("系统"),
      `实得 ${JSON.stringify(projectBack.node?.area ?? null)}`,
    );

    // 立区 = 写一个 kind=area 节点：图里能读到它，没有第二份表。
    const made = await h.call("memory_area", { id: "新项目", action: "create", recallable: false, desc: "自检用" });
    check("memory_area 能自建区", made.status === "created" && made.id === "新项目" && made.recallable === false);
    const madeDef = areaNodeOf("新项目", { root });
    check(
      "create 写的是 kind=area 节点（不是独立表）",
      madeDef !== undefined && madeDef.recallable === false && madeDef.desc === "自检用" && madeDef.status === "active",
      JSON.stringify(madeDef ? { kind: madeDef.kind, recallable: madeDef.recallable, desc: madeDef.desc } : null),
    );

    // action 没有默认值：建区可以撤、移除会把活块归档，替调用方猜哪一边都是错。
    let noAction = "";
    try {
      await h.call("memory_area", { id: "无动作区" });
    } catch (error) {
      noAction = String(error?.message ?? error);
    }
    check("缺 action 时报错，不默认建区", noAction.includes("需要 action"), noAction);
    const afterNoAction = await h.call("memory_area", { id: "无动作区", action: "create" });
    check("缺 action 的调用没有留下区", afterNoAction.status === "created", `实得 ${afterNoAction.status}`);

    // 旧形状必须被拒：只删参数不管的话，多余参数会被忽略，「移除」会静默变成「建区」。
    let legacy = "";
    try {
      await h.call("memory_area", { id: "新项目", remove: true });
    } catch (error) {
      legacy = String(error?.message ?? error);
    }
    check("旧的 remove:true 被拒，不静默改建区", legacy.includes("remove 参数已取消"), legacy);
    const inNew = await h.call("memory_write", {
      kind: "fact",
      key: "新区的条目",
      summary: "自建区里的一条",
      area: ["新项目"],
      provenance: "doc",
    });
    check("自建区可以立即写节点", inNew.status === "created");

    const near = await h.call("memory_area", { id: "插件扩展", action: "create", desc: "近名" });
    check("近名区被拦下", near.status === "near" && near.existing.includes("插件"));
    const forced = await h.call("memory_area", { id: "插件扩展", action: "create", desc: "确认要建", force: true });
    check("force:true 可以强建", forced.status === "created");

    const pub = await h.call("memory_area", { id: "公共新增", action: "create", recallable: true, desc: "默认可见" });
    check("可以建 recallable 区", pub.status === "created" && pub.recallable === true);

    // 重放：新开一个 harness 读同一个目录，自建的区应当还在。
    const reopened = makeHarness(root);
    const exists = await reopened.call("memory_area", { id: "新项目", action: "create" });
    check("自建区经重放后仍在", exists.status === "exists");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaGuards() {
  // area 传成字符串会被静默忽略：write 退回关键词分拣、search 只查可召回区（"库里没有"是假象）。
  // 两处都改成明确报错；显式空数组＝不分区（与 memory_set_area 的 [] 同义）。
  const root = freshRoot("area-guards");
  try {
    const h = makeHarness(root);
    let writeError = "";
    try {
      await h.call("memory_write", {
        kind: "fact",
        key: "区名传字符串",
        summary: "沙箱关键词",
        area: "插件",
        provenance: "doc",
      });
    } catch (error) {
      writeError = String(error?.message ?? error);
    }
    check("write 的 area 传字符串给明确错误", writeError.includes("area 必须是字符串数组"), writeError);

    let searchError = "";
    try {
      await h.call("memory_search", { query: "沙箱关键词", area: "插件" });
    } catch (error) {
      searchError = String(error?.message ?? error);
    }
    check("search 的 area 传字符串给明确错误", searchError.includes("area 必须是字符串数组"), searchError);

    const empty = await h.call("memory_write", {
      kind: "fact",
      key: "显式空数组",
      summary: "沙箱关键词也不该自动归区",
      area: [],
      provenance: "doc",
    });
    const emptyBack = await h.call("memory_read", { id: empty.id });
    check(
      "显式 area:[] 表示不分区（不退回关键词分拣）",
      Array.isArray(emptyBack.node?.area) && emptyBack.node.area.length === 0,
      JSON.stringify(emptyBack.node?.area ?? null),
    );

    check("默认模式没有补区工具", !h.has("memory_set_area"));
    const hm = makeHarness(root, undefined, { maintenance: true });
    const loose = await hm.call("memory_write", {
      kind: "fact",
      key: "待补区",
      summary: "先没区",
      area: [],
      provenance: "doc",
    });
    const moved = await hm.call("memory_set_area", { id: loose.id, area: ["插件"] });
    const movedBack = await hm.call("memory_read", { id: loose.id });
    check(
      "维护工具能改区",
      moved.status === "moved" && Array.isArray(movedBack.node?.area) && movedBack.node.area[0] === "插件",
      JSON.stringify(movedBack.node?.area ?? null),
    );
    let unknown = "";
    try {
      await hm.call("memory_set_area", { id: loose.id, area: ["不存在的区"] });
    } catch (error) {
      unknown = String(error?.message ?? error);
    }
    check("补区也拒绝未知的区", unknown.includes("未知的区"), unknown);
    // 2026-12-08（T1）：area 事件与 write 同口径——空白区名不许落盘。原先零校验，
    // 落进去之后 validateGraph 每回合拒这份图，状态行一直挂告警。
    let blankArea = "";
    try {
      await hm.call("memory_set_area", { id: loose.id, area: [""] });
    } catch (error) {
      blankArea = String(error?.message ?? error);
    }
    check("补区拒空白区名", /不能为空|空白/.test(blankArea), blankArea || "没有报错");
    // 2026-12-08（T5）：NFKC 后相等就是同一个区——全角/空格拼法不许造出第二个「Alpha」。
    const made = await hm.call("memory_area", { action: "create", id: "Alpha", recallable: false, desc: "T5 用" });
    const dup = await hm.call("memory_area", { action: "create", id: "Ａlpha", recallable: false, force: true });
    check(
      "全角同名建区回已存在（force 也不行）",
      made.status === "created" && dup.status === "exists",
      JSON.stringify({ made: made.status, dup: dup.status }),
    );
    const inArea = await hm.call("memory_write", {
      kind: "fact",
      key: "T5 写入",
      summary: "全角区名",
      area: ["Ａlpha"],
      provenance: "doc",
    });
    const inAreaBack = await hm.call("memory_read", { id: inArea.id });
    check(
      "写入时区名被归一",
      JSON.stringify(inAreaBack.node?.area ?? []) === JSON.stringify(["Alpha"]),
      JSON.stringify(inAreaBack.node?.area ?? null),
    );
    let longArea = "";
    try {
      await hm.call("memory_area", { action: "create", id: "长".repeat(41), recallable: false });
    } catch (error) {
      longArea = String(error?.message ?? error);
    }
    check(
      "超长区名被拒且不回显整串",
      /上限 40/.test(longArea) && !longArea.includes("长".repeat(20)),
      longArea || "没有报错",
    );
    let controlArea = "";
    try {
      await hm.call("memory_area", { action: "create", id: "换行\n区" });
    } catch (error) {
      controlArea = String(error?.message ?? error);
    }
    check("区名含控制字符被拒", controlArea.includes("控制字符"), controlArea || "没有报错");
    const detached = await hm.call("memory_set_area", { id: loose.id, area: [] });
    const detachedBack = await hm.call("memory_read", { id: loose.id });
    check(
      "空数组＝摘成未分区",
      detached.status === "moved" && Array.isArray(detachedBack.node?.area) && detachedBack.node.area.length === 0,
      JSON.stringify(detachedBack.node?.area ?? null),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaRecallableProjection() {
  // recallable 是区节点上的字段：改它就是改默认可见性，不再有「种子说了算」。
  const root = freshRoot("area-recallable");
  try {
    const h = makeHarness(root);
    const made = await h.call("memory_area", { id: "新项目", action: "create", recallable: true, desc: "默认可见" });
    check("areaDef 可以是可召回", made.status === "created" && made.recallable === true);
    const node = await h.call("memory_write", {
      kind: "fact",
      key: "可召回区条目",
      summary: "改 recallable 前默认可见",
      area: ["新项目"],
      provenance: "doc",
    });
    const visible = await h.call("memory_search", { query: "改 recallable 前默认可见" });
    check("可召回区默认可见", visible.results.some((item) => item.id === node.id));

    const updated = await h.call("memory_area", { id: "新项目", action: "update", recallable: false });
    check(
      "areaDef update 改 recallable",
      updated.status === "updated" && updated.to.recallable === false,
      JSON.stringify(updated),
    );
    const hidden = await h.call("memory_search", { query: "改 recallable 前默认可见" });
    check("改不可召回后不再默认可见", !hidden.results.some((item) => item.id === node.id));
    const named = await h.call("memory_search", { query: "改 recallable 前默认可见", area: ["新项目"] });
    check("点名仍能查到不可召回区", named.results.some((item) => item.id === node.id));
    // 正常时状态行只剩可操作那句，不该再出现「生长」这种旧概念。
    const stats = h.status().split("\n").find((line) => line.includes("记忆图：")) ?? "";
    check("转成不可召回后不再算生长区", !stats.includes("生长"), `实得 ${stats}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaProjectionVisibility() {
  // 区定义节点被手工归档（模拟外部删定义）时，成员按未分区可见，状态行报悬空区。
  const root = freshRoot("area-projection");
  try {
    const h = makeHarness(root);
    const node = await h.call("memory_write", {
      kind: "fact",
      key: "悬空区前的条目",
      summary: "区定义没了之后仍应可见",
      area: ["插件"],
      provenance: "doc",
    });
    patchGraph(root, (data) => {
      const def = data.nodes.find((item) => item.kind === "area" && item.key === "插件");
      if (def === undefined) throw new Error("夹具里没有 插件 区定义");
      def.status = "archived";
    });
    const broken = makeHarness(root);
    const found = await broken.call("memory_search", { query: "区定义没了之后仍应可见" });
    check("区定义归档后成员按未分区可见", found.results.some((item) => item.id === node.id));
    const stats = broken.status().split("\n").find((line) => line.includes("记忆图：")) ?? "";
    check("区定义归档后状态行报悬空区", stats.includes("悬空区"), stats);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRestoreKeepsIndex() {
  // A 归档 → B 写 → B 归档 → 还原 A → 再写 C：byKey 必须指回 A，C 应被判重复。
  const root = freshRoot("restore-key");
  try {
    const h = makeHarness(root, undefined, { maintenance: true });
    const a = await h.call("memory_write", { kind: "lesson", key: "X", summary: "A" });
    await h.call("memory_test", { id: a.id, verdict: "broken", note: "归档 A" });
    const b = await h.call("memory_write", { kind: "lesson", key: "X", summary: "B" });
    await h.call("memory_test", { id: b.id, verdict: "broken", note: "归档 B" });
    await h.call("memory_restore", { id: a.id });
    const c = await h.call("memory_write", { kind: "fact", key: "X", summary: "C" });
    check("还原后同 key 再写被拒（byKey 跟着 status 走）", c.status === "duplicate", JSON.stringify(c));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRestoreTwin() {
  // 还原的冲突检查只该看 active：superseded 的替身不会因为这次还原变成活块。
  const root = freshRoot("restore-twin");
  try {
    const h = makeHarness(root, undefined, { maintenance: true });
    const oldVersion = await h.call("memory_write", { kind: "fact", key: "归档的最新版", summary: "第一版" });
    const latest = await h.call("memory_write", {
      kind: "lesson",
      key: "归档的最新版",
      summary: "第二版（最新）",
      supersedes: oldVersion.id,
    });
    await h.call("memory_test", { id: latest.id, verdict: "broken", note: "归档最新版" });
    let restored = null;
    let restoreError = null;
    try {
      restored = await h.call("memory_restore", { id: latest.id });
    } catch (error) {
      restoreError = error;
    }
    check(
      "归档的最新版不被 superseded 替身拦住",
      restored?.status === "restored",
      restoreError ? String(restoreError?.message ?? restoreError) : JSON.stringify(restored),
    );

    // 真正有 active 同 key 块时仍须拦住——放宽的是「谁算冲突」，不是「不查冲突」。
    const a = await h.call("memory_write", { kind: "lesson", key: "有活替身的归档块", summary: "A" });
    await h.call("memory_test", { id: a.id, verdict: "broken", note: "归档 A" });
    await h.call("memory_write", { kind: "fact", key: "有活替身的归档块", summary: "活着的同键" });
    let clash = null;
    try {
      await h.call("memory_restore", { id: a.id });
    } catch (error) {
      clash = error;
    }
    check(
      "同 key 有 active 块时还原仍被拒",
      clash !== null && String(clash?.message ?? "").includes("已有活着的记忆"),
      clash?.message ?? "",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRestoreWarning() {
  const root = freshRoot("restore-warning");
  try {
    const h = makeHarness(root, undefined, { maintenance: true });
    await h.call("memory_area", { id: "警告区", action: "create", desc: "restore 警告测试" });
    const byArea = await h.call("memory_write", {
      kind: "lesson",
      key: "区移除归档的教训",
      summary: "它没被推翻，只是随区归档",
      area: ["警告区"],
    });
    await h.call("memory_area", { id: "警告区", action: "remove" });
    const restoredByArea = await h.call("memory_restore", { id: byArea.id });
    check(
      "区移除归档的 lesson 不说被推翻",
      !(restoredByArea.warnings ?? []).some((warning) => warning.includes("被推翻")),
      JSON.stringify(restoredByArea.warnings ?? []),
    );
    const broken = await h.call("memory_write", {
      kind: "lesson",
      key: "被推翻的教训",
      summary: "真的被反例推翻",
    });
    await h.call("memory_test", { id: broken.id, verdict: "broken", note: "反例" });
    const restoredBroken = await h.call("memory_restore", { id: broken.id });
    check(
      "test broken 归档的 lesson 才说被推翻",
      (restoredBroken.warnings ?? []).some((warning) => warning.includes("被推翻")),
      JSON.stringify(restoredBroken.warnings ?? []),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testCompactAreas() {
  // 区定义就是节点：remove = 归档定义节点；重载后原样还在；再 create 会复活同一条。
  const root = freshRoot("compact-areas");
  try {
    const h = makeHarness(root);
    await h.call("memory_area", { id: "压实区", action: "create", recallable: false, desc: "压实区事件测试" });
    const node = await h.call("memory_write", {
      kind: "fact",
      key: "压实区节点",
      summary: "只在压实区里的节点",
      area: ["压实区"],
      provenance: "doc",
    });
    await h.call("memory_area", { id: "插件", action: "remove" });
    const archivedDef = areaNodeOf("插件", { root });
    check("移除区只归档定义节点", archivedDef?.status === "archived", JSON.stringify(archivedDef?.status ?? null));
    const reloaded = makeHarness(root);
    const hidden = await reloaded.call("memory_search", { query: "只在压实区里的节点" });
    check("重载后不可召回区仍隐藏", !hidden.results.some((item) => item.id === node.id), JSON.stringify(hidden.results));
    const explicit = await reloaded.call("memory_search", { query: "只在压实区里的节点", area: ["压实区"] });
    check("重载后区定义仍在", explicit.results.some((item) => item.id === node.id), JSON.stringify(explicit.results));
    check("重载后不报悬空区", !reloaded.status().includes("悬空区"), reloaded.status());
    const recreate = await reloaded.call("memory_area", { id: "插件", action: "create", recallable: false });
    check(
      "被移除的区可以重新 create（复活归档定义）",
      recreate.status === "created" && areaNodeOf("插件", { root })?.status === "active",
      JSON.stringify(recreate),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRemoveWriteFailure() {
  // remove 是整批 mutate：写盘失败必须整批回滚，不留「部分归档、部分摘区」的中间态。
  // 注入方式：把 graph.json 临时换成目录 → 原子写的备份/rename 必然失败。
  const root = freshRoot("area-remove-fail");
  try {
    const h = makeHarness(root, undefined, { maintenance: true });
    await h.call("memory_area", { id: "故障区", action: "create", recallable: false, desc: "写失败用" });
    const solo = await h.call("memory_write", {
      kind: "fact",
      key: "故障区里的块",
      summary: "写失败那一轮不该被归档",
      area: ["故障区"],
      provenance: "doc",
    });
    const graphPath = join(root, "graph.json");
    const before = readFileSync(graphPath, "utf8");
    rmSync(graphPath);
    mkdirSync(graphPath, { recursive: true });
    let failed = null;
    try {
      await h.call("memory_area", { id: "故障区", action: "remove" });
    } catch (error) {
      failed = error;
    }
    check(
      "写盘失败时 remove 报整批回滚",
      failed !== null && String(failed.message).includes("整批回滚"),
      String(failed?.message ?? "（没抛错）"),
    );
    // 恢复原文件：失败那轮不该留下任何已应用的改动。
    rmSync(graphPath, { recursive: true, force: true });
    writeFileSync(graphPath, before, "utf8");
    const revived = await h.call("memory_read", { id: solo.id });
    check("失败那轮没有留下半截状态（块仍 active）", revived.node?.status === "active", JSON.stringify(revived.node?.status));
    const again = await h.call("memory_area", { id: "故障区", action: "remove" });
    check("恢复后重试整批成功", again.status === "removed" && again.archived.includes(solo.id), JSON.stringify(again));
    const after = await h.call("memory_read", { id: solo.id });
    check("重试成功后才归档", after.node?.status === "archived", JSON.stringify(after.node?.status));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreasSubscription() {
  const root = freshRoot("areas-sub");
  try {
    const graphPath = join(root, "graph.json");
    const ledger = createLedger({ graphPath });
    ledger.load();
    const areas = createAreas({ ledger });
    check("区表：夹具的 areaDef 节点进投影", areas.table().byId.has("系统"), JSON.stringify([...areas.table().byId.keys()]));
    await ledger.append({ t: "areaDef", id: "新长出的区", recallable: false, desc: "" });
    check(
      "区表：append areaDef 后自动可见（无需手动作废）",
      areas.table().byId.has("新长出的区"),
      "",
    );
    await ledger.append({ t: "areaUndef", id: "系统" });
    check("区表：areaUndef 后不再在表里", !areas.table().byId.has("系统"), "");
    await ledger.append({ t: "areaDef", id: "系统", recallable: true, desc: "复活" });
    check("区表：同名 areaDef 复活归档定义", areas.table().byId.has("系统"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 从 testGraphStructure ⑥ 迁入（Phase 3.5）：区移除级联与悬空区。
async function testAreaRemovalCascade() {
  const root = freshRoot("area-module");
  try {
    const h2 = makeHarness(root, undefined, { maintenance: true });

    // 移除区：只属于它的活块随之归档；还有别的区的块只摘区。
    const made = await h2.call("memory_area", { id: "玩具区", action: "create", recallable: false, desc: "自检用模块" });
    check("建区成功", made.status === "created");
    const solo = await h2.call("memory_write", {
      kind: "fact",
      key: "只在玩具区",
      summary: "只属于玩具区的块",
      area: ["玩具区"],
      provenance: "doc",
    });
    const shared = await h2.call("memory_write", {
      kind: "fact",
      key: "同时属于两区",
      summary: "同时属于玩具区与插件区",
      area: ["玩具区", "插件"],
      provenance: "doc",
    });
    const removed = await h2.call("memory_area", { id: "玩具区", action: "remove" });
    check(
      "移除区：残留块随区归档",
      removed.status === "removed" && removed.archived.includes(solo.id),
      JSON.stringify(removed),
    );
    const soloAfter = await h2.call("memory_read", { id: solo.id });
    check("随区归档的块确实变成 archived", soloAfter.node?.status === "archived");
    check(
      "随区归档的块同时摘区（restore 后不会悬空）",
      (soloAfter.node?.area ?? []).length === 0,
      JSON.stringify(soloAfter.node?.area ?? null),
    );
    const restoredSolo = await h2.call("memory_restore", { id: solo.id });
    const soloRestored = await h2.call("memory_read", { id: solo.id });
    check(
      "归档摘区后 restore 不产生悬空区",
      restoredSolo.status === "restored" && (soloRestored.node?.area ?? []).length === 0,
      JSON.stringify({ restored: restoredSolo.status, area: soloRestored.node?.area ?? null }),
    );
    check("restore 后状态行不报悬空区", !h2.status().includes("悬空区"), h2.status());
    const sharedAfter = await h2.call("memory_read", { id: shared.id });
    check(
      "还属于别的区的块只被摘区、不归档",
      sharedAfter.node?.status === "active" &&
        !(sharedAfter.node?.area ?? []).includes("玩具区") &&
        (sharedAfter.node?.area ?? []).includes("插件"),
      JSON.stringify({ status: sharedAfter.node?.status, area: sharedAfter.node?.area }),
    );
    let rewrite = null;
    try {
      await h2.call("memory_write", {
        kind: "fact",
        key: "移除后再写进去",
        summary: "区没了还往这儿写",
        area: ["玩具区"],
        provenance: "doc",
      });
    } catch (error) {
      rewrite = error;
    }
    check("移除的区不能再写进去", rewrite !== null && String(rewrite?.message ?? "").includes("未知的区"));

    // 2026-12-09：种子概念已删，可召回区不再有「不能用工具移除」的特权。
    const publicRemove = await h2.call("memory_area", { id: "系统", action: "remove" });
    check(
      "公共区也能被工具移除（种子概念已删）",
      publicRemove.status === "removed" && areaNodeOf("系统", { root })?.status === "archived",
      JSON.stringify(publicRemove),
    );

    // 悬空区：区定义被摘掉但块还活着（手工移除才不会级联）→ 块不能隐身。
    await h2.call("memory_area", { id: "幽灵区", action: "create", desc: "手工移除模拟" });
    const ghost = await h2.call("memory_write", {
      kind: "fact",
      key: "幽灵区里的块",
      summary: "区被手工移除后仍在",
      area: ["幽灵区"],
      provenance: "doc",
    });
    patchGraph(root, (data) => {
      const def = data.nodes.find((node) => node.kind === "area" && node.key === "幽灵区");
      if (def === undefined) throw new Error("夹具里没有 幽灵区 定义");
      def.status = "archived";
    });
    const h4 = makeHarness(root);
    const found = await h4.call("memory_search", { query: "区被手工移除后仍在" });
    check("悬空区的块不会隐身", found.results.some((item) => item.id === ghost.id));
    const stats = h4.status().split("\n").find((line) => line.includes("记忆图：")) ?? "";
    check("悬空区会在状态行报警", stats.includes("悬空区"), stats);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRetitle() {
  const root = freshRoot("retitle");
  try {
    const off = makeHarness(root);
    check("memory_retitle 默认不注册", !off.has("memory_retitle"));
    const h = makeHarness(root, undefined, { maintenance: true });
    check("memory_retitle 维护模式注册", h.has("memory_retitle"));
    const a = await h.call("memory_write", { kind: "fact", key: "旧标题", summary: "旧标题条目" });
    const b = await h.call("memory_write", { kind: "fact", key: "占位", summary: "占位条目" });
    const result = await h.call("memory_retitle", { id: a.id, key: "新标题" });
    const back = await h.call("memory_read", { id: a.id });
    check("retitle 改 key", back.node?.key === "新标题" && result.status === "retitled", JSON.stringify(result));
    const reuse = await h.call("memory_write", { kind: "fact", key: "旧标题", summary: "旧 key 已释放" });
    check("retitle 后旧 key 释放", reuse.status === "created", JSON.stringify(reuse));
    let conflict = null;
    try {
      await h.call("memory_retitle", { id: a.id, key: "占位" });
    } catch (error) {
      conflict = error;
    }
    check("retitle 同 scope 冲突被拒", conflict !== null, conflict ? String(conflict.message) : "");
    const lesson = await h.call("memory_write", { kind: "lesson", key: "归档教训", summary: "会被归档" });
    await h.call("memory_test", { id: lesson.id, verdict: "broken", note: "反例" });
    let archived = null;
    try {
      await h.call("memory_retitle", { id: lesson.id, key: "再改" });
    } catch (error) {
      archived = error;
    }
    check("retitle 非 active 被拒", archived !== null, archived ? String(archived.message) : "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaUpdate() {
  // recallable 是区节点的属性：建错（默认 false）之后必须能用工具改回来。
  const root = freshRoot("area-update");
  try {
    const h = makeHarness(root);
    const created = await h.call("memory_area", { id: "可改层区", action: "create", desc: "先不可召回" });
    check("建区默认不可召回", created.status === "created" && created.recallable === false, JSON.stringify(created));
    const node = await h.call("memory_write", {
      kind: "fact",
      key: "改层区条目",
      summary: "改 recallable 前默认不可见",
      area: ["可改层区"],
      provenance: "doc",
    });
    const before = await h.call("memory_search", { query: "改 recallable 前默认不可见" });
    check("不可召回区默认不可见", !before.results.some((item) => item.id === node.id), JSON.stringify(before.results));

    const updated = await h.call("memory_area", { id: "可改层区", action: "update", recallable: true });
    check(
      "memory_area update 改 recallable",
      updated.status === "updated" && updated.to.recallable === true,
      JSON.stringify(updated),
    );
    const after = await h.call("memory_search", { query: "改 recallable 前默认不可见" });
    check("改可召回后默认可见", after.results.some((item) => item.id === node.id), JSON.stringify(after.results));

    let missing = null;
    try {
      await h.call("memory_area", { id: "不存在的区", action: "update", recallable: true });
    } catch (error) {
      missing = error;
    }
    check("没有的区 update 被拒", missing !== null && String(missing.message).includes("没有这个区"), missing?.message ?? "");

    const ignored = await h.call("memory_area", { id: "可改层区", action: "create", recallable: false });
    check(
      "create 对已存在区给忽略告警",
      ignored.status === "exists" && String(ignored.warning ?? "").includes("update"),
      JSON.stringify(ignored),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaTableNotCachedWhenGraphMissing() {
  // 图读不到时如果也缓存区表，图恢复后最多 60 秒看不到区定义。
  const root = freshRoot("area-cache");
  try {
    const graphPath = join(root, "graph.json");
    rmSync(graphPath);
    const ledger = createLedger({ graphPath });
    const areas = createAreas({ ledger });
    const first = areas.table();
    check("图缺失时区表为空（不按种子降级）", first.byId.size === 0, JSON.stringify([...first.byId.keys()]));
    check("图缺失时 ledger 未加载", ledger.loaded === false, String(ledger.loaded));

    writeFileSync(
      graphPath,
      JSON.stringify({
        version: 1,
        savedAt: "",
        nodes: [
          {
            id: "m_f0000000-0000-4000-8000-000000000001",
            scope: "global",
            area: [],
            kind: "area",
            key: "生长区",
            summary: "区：生长区",
            body: "",
            tags: [],
            provenance: "doc",
            weight: 0.5,
            ts: TS,
            status: "active",
            desc: "",
            recallable: true,
            keywords: [],
            edges: [],
            stats: { cite: 0, miss: 0, touch: 0, lastCited: TS, tests: [] },
          },
        ],
      }),
      "utf8",
    );
    const second = areas.table();
    check("图恢复后区表立即重算（失败态不缓存）", second.byId.has("生长区"), JSON.stringify([...second.byId.keys()]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaMigration() {
  // 迁移在 fixture 图上跑两次：幂等、成员数不变、removed 变成归档的 areaDef。
  const fixtureNode = (id, area) => ({
    id,
    scope: "global",
    area,
    kind: "fact",
    key: `键-${id.slice(-1)}`,
    summary: `摘要-${id.slice(-1)}`,
    body: "",
    tags: [],
    provenance: "doc",
    weight: 0.5,
    ts: TS,
    status: "active",
    edges: [],
    stats: { cite: 0, miss: 0, touch: 0, lastCited: TS, tests: [] },
  });
  const nodes = [
    fixtureNode("m_11111111-1111-4111-8111-111111111111", ["甲"]),
    fixtureNode("m_22222222-2222-4222-8222-222222222222", ["甲", "乙"]),
    fixtureNode("m_33333333-3333-4333-8333-333333333333", ["丙"]),
    { ...fixtureNode("m_44444444-4444-4444-8444-444444444444", ["乙"]), status: "archived" },
  ];
  const areas = {
    defs: { 乙: { layer: "special", desc: "生长乙", ts: TS }, 丁: { layer: "public", desc: "生长丁", ts: TS } },
    removed: ["戊"],
  };
  const manifest = {
    areas: [
      { id: "甲", layer: "public", desc: "种子甲", keywords: ["甲词"] },
      { id: "乙", layer: "public", desc: "种子乙", keywords: ["乙词"] },
    ],
  };
  let seq = 0;
  const newId = () => `m_${String(++seq).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const first = planAreaMigration({ nodes, areas, manifest, now: () => TS, newId });
  check(
    "迁移：种子 + 生长区 + removed 各成 areaDef",
    first.added.length === 4 && first.updated.includes("乙"),
    JSON.stringify({ added: first.added, updated: first.updated }),
  );
  const table = projectAreaTable(first.nodes);
  check("迁移：removed 里的是归档区，不进表", !table.byId.has("戊") && first.nodes.some((n) => isAreaNode(n) && n.key === "戊" && n.status === "archived"));
  check(
    "迁移：成员数前后一致",
    JSON.stringify(memberCounts(nodes)) === JSON.stringify(memberCounts(first.nodes)),
    `${JSON.stringify(memberCounts(nodes))} vs ${JSON.stringify(memberCounts(first.nodes))}`,
  );
  check("迁移：普通节点的 area 不被改动", JSON.stringify(first.nodes.slice(0, 4).map((n) => n.area)) === JSON.stringify(nodes.map((n) => n.area)));

  // 第二次：areas.json 已删掉，graph 里也没有 areas 段——只按图里的 areaDef 重算。
  const second = planAreaMigration({ nodes: first.nodes, areas: undefined, now: () => TS, newId });
  check("迁移幂等：重跑不新增区节点", second.added.length === 0, JSON.stringify(second.added));
  check(
    "迁移幂等：区节点数不变",
    second.nodes.filter((n) => isAreaNode(n)).length === first.nodes.filter((n) => isAreaNode(n)).length,
    String(second.nodes.filter((n) => isAreaNode(n)).length),
  );
  check(
    "迁移幂等：成员数仍一致",
    JSON.stringify(memberCounts(second.nodes)) === JSON.stringify(memberCounts(nodes)),
    JSON.stringify(memberCounts(second.nodes)),
  );
  const archived = second.nodes.find((n) => isAreaNode(n) && n.key === "戊");
  check("迁移：removed 归档在重跑后仍归档", archived?.status === "archived", JSON.stringify(archived?.status ?? null));
}

// 2026-12-09（TL-3/TL-6/TL-7）：区名的唯一归一不再替调用方做 String()；
// desc 与区名同族的闸；成功文案里的存量坏 key 必须折叠（pre-T3 数据仍在盘上）。
async function testAreaInputGates() {
  const root = freshRoot("area-gates");
  try {
    const h = makeHarness(root);
    // TL-3：checkAreaName(123) 曾返回 "123"——数字被静默折成一个区名。
    let coercedResult = null;
    let coercedError = "";
    try {
      coercedResult = checkAreaName(123, "memory_area 的区名");
    } catch (error) {
      coercedError = String(error?.message ?? error);
    }
    check(
      "区名传数字被拒（不再静默折成 \"123\"）",
      coercedResult === null && /必须是字符串/.test(coercedError),
      `返回 ${JSON.stringify(coercedResult)}；报错 ${coercedError || "无"}`,
    );
    let numberAreaError = "";
    try {
      await h.call("memory_area", { action: "create", id: 123 });
    } catch (error) {
      numberAreaError = String(error?.message ?? error);
    }
    check(
      "memory_area 非字符串区名报「区名必须是字符串」",
      numberAreaError.includes("区名必须是字符串"),
      numberAreaError || "没有报错（静默建了区）",
    );

    // TL-6：desc 原样落图永久存储——长度与控制字符都得和区名同一族。
    let longDescError = "";
    try {
      await h.call("memory_area", { action: "create", id: "desc上限", desc: "描".repeat(41) });
    } catch (error) {
      longDescError = String(error?.message ?? error);
    }
    check("区 desc 超长被拒（上限 40）", /上限 40/.test(longDescError), longDescError || "没有报错（永久落图）");
    let controlDescError = "";
    try {
      await h.call("memory_area", { action: "create", id: "desc控制", desc: "行一\n伪造：已建区" });
    } catch (error) {
      controlDescError = String(error?.message ?? error);
    }
    check("区 desc 含控制字符被拒", controlDescError.includes("控制字符"), controlDescError || "没有报错（换行进了图）");
    await h.call("memory_area", { action: "create", id: "desc更新", desc: "短" });
    let updateDescError = "";
    try {
      await h.call("memory_area", { action: "update", id: "desc更新", desc: "行一\n行二" });
    } catch (error) {
      updateDescError = String(error?.message ?? error);
    }
    check("区 desc 的闸同样作用于 update", updateDescError.includes("控制字符"), updateDescError || "没有报错（update 绕过了闸）");

    // TL-7：存量坏 key（pre-T3 数据）在 restore 成功文案里裸插值会伪造一行结果。
    const lesson = await h.call("memory_write", { kind: "lesson", key: "待还原", summary: "存量坏 key 夹具" });
    await h.call("memory_test", { id: lesson.id, verdict: "broken", note: "先归档" });
    patchGraph(root, (data) => {
      const node = data.nodes.find((item) => item.id === lesson.id);
      node.key = "待还原\n伪造：已归档一区";
    });
    const reopened = makeHarness(root, undefined, { maintenance: true });
    const restored = await reopened.call("memory_restore", { id: lesson.id });
    const text = String(reopened.render("memory_restore", {}, restored));
    const forgedLine = text.split("\n").find((line) => line.startsWith("伪造"));
    check(
      "memory_restore 成功文案折叠存量坏 key（不伪造结果行）",
      forgedLine === undefined,
      JSON.stringify(text),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = ["organs/areas.mjs", "lib/area-table.mjs", "migrate-areas.mjs", "organs/ledger.mjs", "domains/recall.mjs"];


// areas 的共享前置都在模块级（helpers、夹具）；这里的 prologue 只保持契约形状。
async function prologue() {}

export const blocks = [
  {
    name: "testAreas",
    asserts: [
      "area 落盘",
      "未知的区被拒",
      "recallable 传错给明确错误",
      "省略 area 时按关键词分拣",
      "自动分拣不落不可召回区",
      "scope 指向不可召回区时不自组织",
      "scope 的项目名自动变成区（可召回区）",
      "memory_area 能自建区",
      "create 写的是 kind=area 节点（不是独立表）",
      "缺 action 时报错，不默认建区",
      "缺 action 的调用没有留下区",
      "旧的 remove:true 被拒，不静默改建区",
      "自建区可以立即写节点",
      "近名区被拦下",
      "force:true 可以强建",
      "可以建 recallable 区",
      "自建区经重放后仍在",
    ],
    run: async () => {
      await prologue();
      await testAreas();
    },
  },
  {
    name: "testAreaInputGates",
    asserts: [
      "区名传数字被拒（不再静默折成 \"123\"）",
      "memory_area 非字符串区名报「区名必须是字符串」",
      "区 desc 超长被拒（上限 40）",
      "区 desc 含控制字符被拒",
      "区 desc 的闸同样作用于 update",
      "memory_restore 成功文案折叠存量坏 key（不伪造结果行）",
    ],
    run: async () => {
      await prologue();
      await testAreaInputGates();
    },
  },
  {
    name: "testAreaGuards",
    asserts: [
      "write 的 area 传字符串给明确错误",
      "search 的 area 传字符串给明确错误",
      "显式 area:[] 表示不分区（不退回关键词分拣）",
      "默认模式没有补区工具",
      "维护工具能改区",
      "补区也拒绝未知的区",
      "补区拒空白区名",
      "全角同名建区回已存在（force 也不行）",
      "写入时区名被归一",
      "超长区名被拒且不回显整串",
      "区名含控制字符被拒",
      "空数组＝摘成未分区",
    ],
    run: async () => {
      await prologue();
      await testAreaGuards();
    },
  },
  {
    name: "testAreaRecallableProjection",
    asserts: [
      "areaDef 可以是可召回",
      "可召回区默认可见",
      "areaDef update 改 recallable",
      "改不可召回后不再默认可见",
      "点名仍能查到不可召回区",
      "转成不可召回后不再算生长区",
    ],
    run: async () => {
      await prologue();
      await testAreaRecallableProjection();
    },
  },
  {
    name: "testAreaProjectionVisibility",
    asserts: [
      "区定义归档后成员按未分区可见",
      "区定义归档后状态行报悬空区",
    ],
    run: async () => {
      await prologue();
      await testAreaProjectionVisibility();
    },
  },
  {
    name: "testRestoreKeepsIndex",
    asserts: [
      "还原后同 key 再写被拒（byKey 跟着 status 走）",
    ],
    run: async () => {
      await prologue();
      await testRestoreKeepsIndex();
    },
  },
  {
    name: "testRestoreTwin",
    asserts: [
      "归档的最新版不被 superseded 替身拦住",
      "同 key 有 active 块时还原仍被拒",
    ],
    run: async () => {
      await prologue();
      await testRestoreTwin();
    },
  },
  {
    name: "testRestoreWarning",
    asserts: [
      "区移除归档的 lesson 不说被推翻",
      "test broken 归档的 lesson 才说被推翻",
    ],
    run: async () => {
      await prologue();
      await testRestoreWarning();
    },
  },
  {
    name: "testCompactAreas",
    asserts: [
      "移除区只归档定义节点",
      "重载后不可召回区仍隐藏",
      "重载后区定义仍在",
      "重载后不报悬空区",
      "被移除的区可以重新 create（复活归档定义）",
    ],
    run: async () => {
      await prologue();
      await testCompactAreas();
    },
  },
  {
    name: "testAreaRemovalCascade",
    asserts: [
      "建区成功",
      "移除区：残留块随区归档",
      "随区归档的块确实变成 archived",
      "随区归档的块同时摘区（restore 后不会悬空）",
      "归档摘区后 restore 不产生悬空区",
      "restore 后状态行不报悬空区",
      "还属于别的区的块只被摘区、不归档",
      "移除的区不能再写进去",
      "公共区也能被工具移除（种子概念已删）",
      "悬空区的块不会隐身",
      "悬空区会在状态行报警",
    ],
    run: async () => {
      await prologue();
      await testAreaRemovalCascade();
    },
  },
  {
    name: "testRemoveWriteFailure",
    asserts: [
      "写盘失败时 remove 报整批回滚",
      "失败那轮没有留下半截状态（块仍 active）",
      "恢复后重试整批成功",
      "重试成功后才归档",
    ],
    run: async () => {
      await prologue();
      await testRemoveWriteFailure();
    },
  },
  {
    name: "testAreasSubscription",
    asserts: [
      "区表：夹具的 areaDef 节点进投影",
      "区表：append areaDef 后自动可见（无需手动作废）",
      "区表：areaUndef 后不再在表里",
      "区表：同名 areaDef 复活归档定义",
    ],
    run: async () => {
      await prologue();
      await testAreasSubscription();
    },
  },
  {
    name: "testAreaTableNotCachedWhenGraphMissing",
    asserts: [
      "图缺失时区表为空（不按种子降级）",
      "图缺失时 ledger 未加载",
      "图恢复后区表立即重算（失败态不缓存）",
    ],
    run: async () => {
      await prologue();
      await testAreaTableNotCachedWhenGraphMissing();
    },
  },
  {
    name: "testAreaUpdate",
    asserts: [
      "建区默认不可召回",
      "不可召回区默认不可见",
      "memory_area update 改 recallable",
      "改可召回后默认可见",
      "没有的区 update 被拒",
      "create 对已存在区给忽略告警",
    ],
    run: async () => {
      await prologue();
      await testAreaUpdate();
    },
  },
  {
    name: "testAreaMigration",
    asserts: [
      "迁移：种子 + 生长区 + removed 各成 areaDef",
      "迁移：removed 里的是归档区，不进表",
      "迁移：成员数前后一致",
      "迁移：普通节点的 area 不被改动",
      "迁移幂等：重跑不新增区节点",
      "迁移幂等：区节点数不变",
      "迁移幂等：成员数仍一致",
      "迁移：removed 归档在重跑后仍归档",
    ],
    run: async () => {
      await prologue();
      await testAreaMigration();
    },
  },
  {
    name: "testRetitle",
    asserts: [
      "memory_retitle 默认不注册",
      "memory_retitle 维护模式注册",
      "retitle 改 key",
      "retitle 后旧 key 释放",
      "retitle 同 scope 冲突被拒",
      "retitle 非 active 被拒",
    ],
    run: async () => {
      await prologue();
      await testRetitle();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
