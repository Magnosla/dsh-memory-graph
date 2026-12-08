// 分区与还原：区结构、种子优先级、还原工具、压实中的区事件、坏区表降级、区移除级联与悬空区。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: organs/areas.mjs, tools/area.mjs, compact.mjs

import { check, freshRoot, makeHarness, patchGraph, PLUGIN, runEach } from "../harness.mjs";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { apply } from "../../index.js";
import { createLedger } from "../../organs/ledger.mjs";
import { createAreas } from "../../organs/areas.mjs";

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

    let layerError = "";
    try {
      await h.call("memory_area", { action: "create", id: "大小写层名", layer: "PUBLIC" });
    } catch (error) {
      layerError = String(error?.message ?? error);
    }
    // 2026-12-02 起 layer 走 lib/validate 的 assertIn：文案变成「不在闭合集合里 + 可用值」，
    // 判据仍是「明确说清能填什么」。
    check(
      "layer 传错给明确错误",
      layerError.includes("PUBLIC") && layerError.includes("public") && layerError.includes("special"),
      layerError,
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
      key: "special 区不参与自动分拣",
      summary: "插件加载时的事",
      provenance: "doc",
    });
    const specialBack = await h.call("memory_read", { id: specialOnly.id });
    check(
      "自动分拣不落 special 区",
      Array.isArray(specialBack.node?.area) && specialBack.node.area.length === 0,
      `实得 ${JSON.stringify(specialBack.node?.area ?? null)}`,
    );

    // 2026-12-08（E4）：special 区的契约是「必须点名」——与工程同名的 special 区不该被 scope 自动分拣吃掉。
    const specialScoped = await h.call("memory_write", {
      kind: "fact",
      key: "项目名与 special 区同名",
      summary: "scope 指向 special 区时不该自动归区",
      scope: "project:插件",
      provenance: "doc",
    });
    const specialScopedBack = await h.call("memory_read", { id: specialScoped.id });
    check(
      "scope 指向 special 区时不自组织",
      Array.isArray(specialScopedBack.node?.area) && specialScopedBack.node.area.length === 0,
      `实得 ${JSON.stringify(specialScopedBack.node?.area ?? null)}`,
    );

    const projectScoped = await h.call("memory_write", {
      kind: "fact",
      key: "项目名即区名",
      summary: "scope 带公共区名时自动归区",
      scope: "project:系统",
      provenance: "doc",
    });
    const projectBack = await h.call("memory_read", { id: projectScoped.id });
    check(
      "scope 的项目名自动变成区（公共区）",
      Array.isArray(projectBack.node?.area) && projectBack.node.area.includes("系统"),
      `实得 ${JSON.stringify(projectBack.node?.area ?? null)}`,
    );

    // 自建区：append 一条 areaDef 即生效，不必改配置文件。
    const made = await h.call("memory_area", { id: "新项目", action: "create", layer: "special", desc: "自检用" });
    check("memory_area 能自建区", made.status === "created" && made.id === "新项目");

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

    const pub = await h.call("memory_area", { id: "公共新增", action: "create", layer: "public", desc: "默认可见" });
    check("可以建公共区", pub.status === "created" && pub.layer === "public");

    // 重放：新开一个 harness 读同一个目录，自建的区应当还在。
    const reopened = makeHarness(root);
    const exists = await reopened.call("memory_area", { id: "新项目", action: "create" });
    check("自建区经事件重放后仍在", exists.status === "exists");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAreaGuards() {
  // area 传成字符串会被静默忽略：write 退回关键词分拣、search 只查公共区（"库里没有"是假象）。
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
    const made = await hm.call("memory_area", { action: "create", id: "Alpha", layer: "special", desc: "T5 用" });
    const dup = await hm.call("memory_area", { action: "create", id: "Ａlpha", layer: "special", force: true });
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
      await hm.call("memory_area", { action: "create", id: "长".repeat(41), layer: "special" });
    } catch (error) {
      longArea = String(error?.message ?? error);
    }
    check(
      "超长区名被拒且不回显整串",
      /上限 40/.test(longArea) && !longArea.includes("长".repeat(20)),
      longArea || "没有报错",
    );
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

async function testAreaSeedPrecedence() {
  // ① 种子说了算：把运行期建的区写进 areas.json 并定成 special，必须真的变专项区。
  //    旧写法里 areaDef 的 public 无条件进 publicIds，"转正"是空操作——静默失效最坏。
  {
    const root = freshRoot("area-seed-wins");
    try {
      const h = makeHarness(root);
      const made = await h.call("memory_area", { id: "新项目", action: "create", layer: "public", desc: "默认可见" });
      check("areaDef 可以是 public", made.status === "created" && made.layer === "public");
      const node = await h.call("memory_write", {
        kind: "fact",
        key: "运行期公共区条目",
        summary: "转正前默认可见",
        area: ["新项目"],
        provenance: "doc",
      });
      const visible = await h.call("memory_search", { query: "转正前默认可见" });
      check("非种子的 public 区默认可见", visible.results.some((item) => item.id === node.id));

      const manifest = JSON.parse(readFileSync(join(root, "areas.json"), "utf8"));
      manifest.areas.push({ id: "新项目", layer: "special", desc: "转正成专项区", keywords: [] });
      writeFileSync(join(root, "areas.json"), JSON.stringify(manifest), "utf8");

      const after = makeHarness(root);
      const hidden = await after.call("memory_search", { query: "转正前默认可见" });
      check(
        "写进 areas.json 定成 special 后不再默认可见",
        !hidden.results.some((item) => item.id === node.id),
      );
      const named = await after.call("memory_search", { query: "转正前默认可见", area: ["新项目"] });
      check("转正后点名仍能查到", named.results.some((item) => item.id === node.id));
      // 2026-11-21：正常时状态行只剩可操作那句，「生长」不再出现——转正前后都不该出现"生长"。
      const stats = after.status().split("\n").find((line) => line.includes("记忆图：")) ?? "";
      check("转正后不再算生长区", !stats.includes("生长"), `实得 ${stats}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // ② 种子区只要写了 layer=public 就该默认可见，不必同时列进 defaultPublic。
  {
    const root = freshRoot("area-seed-layer");
    try {
      const manifest = JSON.parse(readFileSync(join(root, "areas.json"), "utf8"));
      manifest.areas.push({ id: "种子公共", layer: "public", desc: "只靠 layer 声明", keywords: [] });
      writeFileSync(join(root, "areas.json"), JSON.stringify(manifest), "utf8");
      const h = makeHarness(root);
      const node = await h.call("memory_write", {
        kind: "fact",
        key: "种子公共区条目",
        summary: "只写 layer 也该可见",
        area: ["种子公共"],
        provenance: "doc",
      });
      const found = await h.call("memory_search", { query: "只写 layer 也该可见" });
      check(
        "种子区 layer=public 默认可见（不必进 defaultPublic）",
        found.results.some((item) => item.id === node.id),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

async function testBadAreaTable() {
  // ① 分区表损坏：不能把已分区的记忆藏起来
  {
    const root = freshRoot("areas-corrupt");
    try {
      const h = makeHarness(root);
      const node = await h.call("memory_write", {
        kind: "fact",
        key: "专项区条目",
        summary: "分区表坏掉后仍应可见",
        area: ["插件"],
        provenance: "doc",
      });
      writeFileSync(join(root, "areas.json"), "{ 这不是 JSON", "utf8");
      const broken = makeHarness(root);
      const found = await broken.call("memory_search", { query: "分区表坏掉后仍应可见" });
      check("分区表损坏时已分区的节点仍可见", found.results.some((item) => item.id === node.id));
      check("分区表损坏会报警", broken.status().includes("分区表读不到"));
      // 读侧降级为全可见，写侧也必须放行显式区；否则「读得到、写必死」是另一头的坏。
      let written = null;
      let writeError = null;
      try {
        written = await broken.call("memory_write", {
          kind: "fact",
          key: "分区表坏了仍能写",
          summary: "显式区不该硬失败",
          area: ["插件"],
          provenance: "doc",
        });
      } catch (error) {
        writeError = error;
      }
      const writtenBack = written === null ? null : await broken.call("memory_read", { id: written.id });
      check(
        "分区表读不到时显式区放行（与检索侧的降级一致）",
        Array.isArray(writtenBack?.node?.area) && writtenBack.node.area[0] === "插件",
        writeError ? String(writeError?.message ?? writeError) : JSON.stringify(writtenBack?.node?.area ?? null),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // ② 合法 JSON、错误形状：必须按「读不到」降级，不能读侧放行、写侧硬拒。
  {
    const root = freshRoot("areas-shape");
    try {
      writeFileSync(join(root, "areas.json"), JSON.stringify({ defaultPublic: ["系统"], areas: {} }), "utf8");
      const h = makeHarness(root);
      check("分区表形状错误会报警", h.status().includes("分区表读不到"), h.status());
      let written = null;
      let writeError = null;
      try {
        written = await h.call("memory_write", {
          kind: "fact",
          key: "形状坏了仍能写",
          summary: "显式区不该硬失败",
          area: ["插件"],
          provenance: "doc",
        });
      } catch (error) {
        writeError = error;
      }
      const writtenBack = written === null ? null : await h.call("memory_read", { id: written.id });
      check(
        "分区表形状错误时显式区放行",
        Array.isArray(writtenBack?.node?.area) && writtenBack.node.area[0] === "插件",
        writeError ? String(writeError?.message ?? writeError) : JSON.stringify(writtenBack?.node?.area ?? null),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
  // 记录存储没有"压实"了：区定义与移除都随 graph.json 落盘，重载后应原样还在。
  const root = freshRoot("compact-areas");
  try {
    const h = makeHarness(root);
    await h.call("memory_area", { id: "压实区", action: "create", layer: "special", desc: "压实区事件测试" });
    const node = await h.call("memory_write", {
      kind: "fact",
      key: "压实区节点",
      summary: "只在压实区里的节点",
      area: ["压实区"],
      provenance: "doc",
    });
    await h.call("memory_area", { id: "插件", action: "remove" });
    const reloaded = makeHarness(root);
    const hidden = await reloaded.call("memory_search", { query: "只在压实区里的节点" });
    check("重载后 special 区仍隐藏", !hidden.results.some((item) => item.id === node.id), JSON.stringify(hidden.results));
    const explicit = await reloaded.call("memory_search", { query: "只在压实区里的节点", area: ["压实区"] });
    check("重载后区定义仍在", explicit.results.some((item) => item.id === node.id), JSON.stringify(explicit.results));
    check("重载后不报悬空区", !reloaded.status().includes("悬空区"), reloaded.status());
    const recreate = await reloaded.call("memory_area", { id: "插件", action: "create" });
    // 2026-12-03（R-3 硬拒）：写了也会被移除标记压过，所以不写，回报实情。
    check(
      "移除后的种子区 create 被硬拒（不假装建了）",
      recreate.status === "exists" && String(recreate.warning ?? "").includes("种子区"),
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
    await h.call("memory_area", { id: "故障区", action: "create", layer: "special", desc: "写失败用" });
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
    writeFileSync(
      join(root, "areas.json"),
      JSON.stringify({ areas: [{ id: "种子区", layer: "public" }], defaultPublic: [] }),
    );
    const graphPath = join(root, "graph.json");
    const ledger = createLedger({ graphPath });
    ledger.load();
    const areas = createAreas({ seedPath: join(root, "areas.json"), ledger });
    check("区表：种子可读", areas.table().byId.has("种子区"), "");
    await ledger.append({ t: "areaDef", id: "新长出的区", layer: "special", desc: "" });
    check(
      "区表：append areaDef 后自动可见（无需手动作废）",
      areas.table().byId.has("新长出的区"),
      "",
    );
    await ledger.append({ t: "areaUndef", id: "种子区" });
    check("区表：areaUndef 自动压过种子", !areas.table().byId.has("种子区"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 从 testGraphStructure ⑥ 迁入（Phase 3.5）：区移除级联与悬空区。
// 夹具独立：原块借用 graph 的 root/h2，这里自建；断言逐字未改。
async function testAreaRemovalCascade() {
  const root = freshRoot("area-module");
  try {
    const h2 = makeHarness(root, undefined, { maintenance: true });

    // 移除区：只属于它的活块随之归档；还有别的区的块只摘区。
    const made = await h2.call("memory_area", { id: "玩具区", action: "create", layer: "special", desc: "自检用模块" });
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
    let publicRemove = null;
    try {
      await h2.call("memory_area", { id: "系统", action: "remove" });
    } catch (error) {
      publicRemove = error;
    }
    check("种子里的公共区不许用工具移除", publicRemove !== null, publicRemove?.message ?? "");

    // 悬空区：区被摘掉但块还活着（手工移除才不会级联）→ 块不能隐身。
    await h2.call("memory_area", { id: "幽灵区", action: "create", desc: "手工移除模拟" });
    const ghost = await h2.call("memory_write", {
      kind: "fact",
      key: "幽灵区里的块",
      summary: "区被手工移除后仍在",
      area: ["幽灵区"],
      provenance: "doc",
    });
    patchGraph(root, (data) => {
      data.areas = data.areas ?? { defs: {}, removed: [] };
      data.areas.removed = data.areas.removed ?? [];
      data.areas.removed.push("幽灵区");
      if (data.areas.defs) delete data.areas.defs["幽灵区"];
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
  // 生长区的 layer 是它的属性：建错（默认 special）之后必须能用工具改回来。
  const root = freshRoot("area-update");
  try {
    const h = makeHarness(root);
    const created = await h.call("memory_area", { id: "可改层区", action: "create", desc: "先 special" });
    check("建区默认 special", created.status === "created" && created.layer === "special", JSON.stringify(created));
    const node = await h.call("memory_write", {
      kind: "fact",
      key: "改层区条目",
      summary: "改层前默认不可见",
      area: ["可改层区"],
      provenance: "doc",
    });
    const before = await h.call("memory_search", { query: "改层前默认不可见" });
    check("special 生长区默认不可见", !before.results.some((item) => item.id === node.id), JSON.stringify(before.results));

    const updated = await h.call("memory_area", { id: "可改层区", action: "update", layer: "public" });
    check(
      "memory_area update 改层",
      updated.status === "updated" && updated.to.layer === "public",
      JSON.stringify(updated),
    );
    const after = await h.call("memory_search", { query: "改层前默认不可见" });
    check("改 public 后默认可见", after.results.some((item) => item.id === node.id), JSON.stringify(after.results));

    let seed = null;
    try {
      await h.call("memory_area", { id: "系统", action: "update", layer: "special" });
    } catch (error) {
      seed = error;
    }
    check("种子区 update 被拒", seed !== null && String(seed.message).includes("种子区"), seed?.message ?? "");

    const ignored = await h.call("memory_area", { id: "可改层区", action: "create", layer: "special" });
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
  // 图读不到时如果也缓存区表，图恢复后最多 60 秒看不到生长区与区定义。
  const root = freshRoot("area-cache");
  try {
    const graphPath = join(root, "graph.json");
    rmSync(graphPath);
    const ledger = createLedger({ graphPath });
    const areas = createAreas({ seedPath: join(root, "areas.json"), ledger });
    const first = areas.table();
    check("图缺失时区表按种子降级", first.seedIds.size > 0, JSON.stringify([...first.seedIds]));
    check("图缺失时 ledger 未加载", ledger.loaded === false, String(ledger.loaded));

    writeFileSync(
      graphPath,
      JSON.stringify({
        version: 1,
        savedAt: "",
        areas: { defs: { 生长区: { layer: "public", desc: "", ts: "" } }, removed: [] },
        nodes: [],
      }),
      "utf8",
    );
    const second = areas.table();
    check("图恢复后区表立即重算（失败态不缓存）", second.byId.has("生长区"), JSON.stringify([...second.byId.keys()]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = ["organs/areas.mjs", "tools/area.mjs"];

async function testRemoveInDegradedWindow() {
  // 2026-12-02（R-1）：区表读不到的窗口里 byId 只有生长区，remove 按 byId 判「别的区」会把
  // 种子区名滤掉 → 同属种子区的活块被当成「只属于此区」归档，区归属不可逆地丢失。现在直接拒。
  const root = freshRoot("degraded-remove");
  try {
    rmSync(join(root, "areas.json"), { force: true });
    const h = makeHarness(root);
    const grown = await h.call("memory_area", { action: "create", id: "临时生长区", desc: "t" });
    check("降级窗口里仍可立区", grown.status === "created", JSON.stringify(grown));
    let error = null;
    try {
      await h.call("memory_area", { action: "remove", id: "临时生长区" });
    } catch (thrown) {
      error = thrown;
    }
    check(
      "降级窗口里 remove 被拒（不可逆动作不做残判）",
      error !== null && /降级窗口/.test(String(error.message)),
      String(error?.message ?? "没有报错"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRejectedSeed() {
  // A-1（2026-12-05 审计）：单条种子 layer 非法时 rejected 非空，区表必须按降级处理——
  // 否则 byId 缺这个区，remove 会把同属它的活块误判成「只属于被删区」而归档。
  const root = freshRoot("rejected-seed");
  try {
    const manifest = JSON.parse(readFileSync(join(root, "areas.json"), "utf8"));
    manifest.areas.push({ id: "坏层区", layer: "Public", desc: "拼错大小写" });
    writeFileSync(join(root, "areas.json"), JSON.stringify(manifest), "utf8");
    const ledger = createLedger({ graphPath: join(root, "graph.json") });
    const areas = createAreas({ seedPath: join(root, "areas.json"), ledger });
    const table = areas.table();
    check("非法种子条目不进区表", !table.byId.has("坏层区"), JSON.stringify([...table.byId.keys()]));
    check(
      "非法种子条目被记录",
      table.rejected.length === 1 && table.rejected[0].id === "坏层区",
      JSON.stringify(table.rejected),
    );
    check("非法种子条目让区表降级", table.seedReadable === false, String(table.seedReadable));

    const h = makeHarness(root);
    check("种子单条非法会报警", h.status().includes("种子") && h.status().includes("非法"), h.status());
    const grown = await h.call("memory_area", { action: "create", id: "非法窗口生长区", desc: "t" });
    check("单条非法时仍可立区", grown.status === "created", JSON.stringify(grown));
    let error = null;
    try {
      await h.call("memory_area", { action: "remove", id: "非法窗口生长区" });
    } catch (thrown) {
      error = thrown;
    }
    check(
      "单条非法时 remove 被拒（降级窗口）",
      error !== null && /降级窗口/.test(String(error.message)) && /种子非法/.test(String(error.message)),
      String(error?.message ?? "没有报错"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testRemovedSeedReport() {
  // E-5（2026-12-05）：被 areaUndef 移除的种子区再 create 时，layer/desc 要从 seedById 如实回，
  // 不能因为 byId 里没有就回空串。
  const root = freshRoot("removed-seed");
  try {
    const h = makeHarness(root);
    const removed = await h.call("memory_area", { action: "remove", id: "插件" });
    check("移除种子区成功", removed.status === "removed", JSON.stringify(removed));
    const back = await h.call("memory_area", { action: "create", id: "插件" });
    check(
      "被移除的种子区再 create 时回真实 layer/desc（E-5）",
      back.status === "exists" && back.layer === "special" && back.desc === "t",
      JSON.stringify(back),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function run() {
  await runEach([
    ["testRemoveInDegradedWindow", testRemoveInDegradedWindow],
    ["testRejectedSeed", testRejectedSeed],
    ["testRemovedSeedReport", testRemovedSeedReport],
    ["testAreas", testAreas],
    ["testAreaGuards", testAreaGuards],
    ["testAreaSeedPrecedence", testAreaSeedPrecedence],
    ["testBadAreaTable", testBadAreaTable],
    ["testRestoreKeepsIndex", testRestoreKeepsIndex],
    ["testRestoreTwin", testRestoreTwin],
    ["testRestoreWarning", testRestoreWarning],
    ["testCompactAreas", testCompactAreas],
    ["testAreaRemovalCascade", testAreaRemovalCascade],
    ["testRemoveWriteFailure", testRemoveWriteFailure],
    ["testAreasSubscription", testAreasSubscription],
    ["testAreaTableNotCachedWhenGraphMissing", testAreaTableNotCachedWhenGraphMissing],
    ["testAreaUpdate", testAreaUpdate],
    ["testRetitle", testRetitle],
  ]);
}