// 工具面：注册与最短路径、schema、参数边界、缺账本 fail-closed。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: index.js（工具边）, lib/define-tool.mjs, tools/search|write|test|diary-write.mjs

import { check, freshRoot, makeHarness, runEach } from "../harness.mjs";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorityText } from "../../lib/authority.mjs";
import { residentNames, maintenanceNames } from "../../lib/tool-face.mjs";

async function testToolSchemas() {
  const root = freshRoot("schema");
  try {
    const h = makeHarness(root);
    const names = [
      "memory_search",
      "memory_read",
      "memory_write",
      "memory_test",
      "memory_area",
      "memory_link",
      "memory_unlink",
      "memory_suggest",
      "memory_expand",
      "diary_write",
    ];
    check("所有工具都注册了", names.every((n) => h.has(n)), names.filter((n) => !h.has(n)).join(","));
    // 与「回顾」按钮共用同一个方法（review.add）：工具面只是第二个调用者。
    check("memory_review 已注册", h.has("memory_review"), "");
    // 工具面唯一出处是 lib/tool-face.mjs：默认注册集合必须正好是常驻名单。
    check(
      "默认注册集合 = 常驻名单",
      h.names().slice().sort().join("\u0000") === residentNames().sort().join("\u0000"),
      `多：${h.names().filter((n) => !residentNames().includes(n)).join("、") || "（无）"}；少：${residentNames().filter((n) => !h.has(n)).join("、") || "（无）"}`,
    );
    check(
      "默认不注册维护工具（省每轮 schema）",
      maintenanceNames().every((name) => !h.has(name)),
      maintenanceNames().filter((name) => h.has(name)).join("、"),
    );
    const hm = makeHarness(root, undefined, { maintenance: true });
    // 维护名单的唯一出处是 lib/tool-face.mjs：注册出来的必须正好是名单上的全部工具。
    // 少一个（此前 plugin_reload 就没进名单、手册跟着少报「维护 4 个」）或多一个，这里直接红。
    check(
      "维护模式注册名单上的全部维护工具",
      maintenanceNames().every((name) => hm.has(name) && hm.schema(name)?.type === "object"),
      maintenanceNames().filter((name) => !hm.has(name)).join("、"),
    );
    check(
      "维护模式没有名单外的工具",
      hm
        .names()
        .filter((name) => !maintenanceNames().includes(name))
        .every((name) => h.has(name)),
      hm.names().filter((name) => !maintenanceNames().includes(name) && !h.has(name)).join("、"),
    );

    const bad = [];
    for (const toolName of names) {
      const schema = h.schema(toolName);
      if (schema?.type !== "object" || typeof schema.properties !== "object") {
        bad.push(`${toolName}: 根不是 {type:"object",properties}`);
        continue;
      }
      const extra = Object.keys(schema).filter(
        (k) => !["type", "properties", "required", "additionalProperties"].includes(k),
      );
      if (extra.length > 0) bad.push(`${toolName}: 顶层多出 ${extra.join(",")}`);
      // 2026-12-02：未知参数必须被拒——拼错一个字母就静默丢内容，是这套工具里最难发现的错。
      if (schema?.additionalProperties !== false) bad.push(`${toolName}: 缺 additionalProperties:false`);
    }
    check("每个工具的 parameters 都是标准对象 schema", bad.length === 0, bad.join("；"));

    const link = h.schema("memory_link");
    check(
      "memory_link 的 type 参数落在 properties 里（不再撞 JSON Schema 关键字）",
      link?.properties?.type?.type === "string" && !("required" in (link?.properties?.type ?? {})),
      JSON.stringify(link),
    );
    check(
      "必填参数进了顶层 required（from/targets）",
      (link?.required ?? []).includes("from") && (link?.required ?? []).includes("targets"),
      JSON.stringify(link?.required ?? null),
    );
    const write = h.schema("memory_write");
    check(
      "memory_write 的 kind/key/summary 仍是必填",
      ["kind", "key", "summary"].every((k) => (write?.required ?? []).includes(k)),
      JSON.stringify(write?.required ?? null),
    );
    // 区工具一个名字两个语义，靠必填 action 分开；没有它，模型必须替自己猜一边。
    const area = h.schema("memory_area");
    check(
      "memory_area 的 action 必填、只收 create/update/remove",
      (area?.required ?? []).includes("action") &&
        JSON.stringify(area?.properties?.action?.enum ?? null) === '["create","update","remove"]',
      JSON.stringify(area ?? null),
    );
    check("memory_area 不再声明 remove 布尔参数", area?.properties?.remove === undefined, JSON.stringify(Object.keys(area?.properties ?? {})));
    const diary = h.schema("diary_write");
    check(
      "diary_write 的 hook/body 必填",
      ["hook", "body"].every((k) => (diary?.required ?? []).includes(k)),
      JSON.stringify(diary?.required ?? null),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testBasics() {
  const root = freshRoot("basic");
  try {
    const h = makeHarness(root);
    check(
      "四个工具都注册了",
      h.has("memory_search") && h.has("memory_read") && h.has("memory_write") && h.has("memory_test"),
    );

    const empty = await h.call("memory_search", { query: "任何东西" });
    check("空库返回 empty 标记", empty.empty === true);
    check("空库给出提示而不是空白", typeof empty.hint === "string" && empty.hint.length > 0);

    const written = await h.call("memory_write", {
      kind: "fact",
      key: "测试节点",
      summary: "一枚用于自检的节点",
      tags: ["自检"],
      weight: 0.6,
      provenance: "doc",
    });
    check("写入成功", written.status === "created" && typeof written.id === "string");
    check(
      "新 id 是 uuid（不再是 32 位哈希）",
      /^m_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(written.id),
      written.id,
    );

    const readBack = await h.call("memory_read", { id: written.id });
    const node = readBack.node;
    check(
      "读回字段完整",
      node !== undefined && node.key === "测试节点" && node.summary === "一枚用于自检的节点",
    );
    check("weight 落盘", node?.weight === 0.6);
    check("kind 落盘", node?.kind === "fact");

    const missing = await h.call("memory_read", { id: "m_00000000" });
    check(
      "读不存在的 id 返回 null（不是 undefined）",
      missing.node === null,
      `实得 ${typeof missing.node}`,
    );
    // E-2（2026-12-05）：非字符串 id 不能被 String() 静默折成 "123" 再当 id 找。
    let badId = null;
    try {
      await h.call("memory_read", { id: 123 });
    } catch (thrown) {
      badId = thrown;
    }
    check(
      "memory_read 拒非字符串 id（E-2）",
      badId !== null && /必须是字符串/.test(String(badId.message)),
      String(badId?.message ?? "没有报错"),
    );

    let duplicate = null;
    let duplicateError = "";
    try {
      duplicate = await h.call("memory_write", {
        kind: "fact",
        key: "测试节点",
        summary: "重复写入",
        provenance: "doc",
      });
    } catch (error) {
      duplicateError = String(error?.message ?? error);
    }
    // 器官层现在也会拒同 key（migrate/CLI 直写），所以这里必须把「被拒」写成断言而不是让异常穿出去——
    // 否则拆掉 intake 前置查重时，套件会崩而不是断言红，变异等于没测。
    check(
      "同 key 重复写入被拒",
      duplicate?.status === "duplicate" && duplicate?.existing?.id === written.id,
      duplicateError,
    );

    let threw = false;
    try {
      await h.call("memory_write", { key: "缺 kind", summary: "x" });
    } catch {
      threw = true;
    }
    check("缺 kind 抛错（fail-closed）", threw);

    // 2026-11-14 推翻旧决定：空 query 原本返回"有 N 条可见候选"，还被记成一次召回，
    // 于是空串能满足"每回合先查一次"。现在缺 query 直接报错（见 变更记录）。
    let emptyQueryError = null;
    try {
      await h.call("memory_search", { query: "" });
    } catch (error) {
      emptyQueryError = error;
    }
    check(
      "空 query 抛错（不再伪装成一次召回）",
      emptyQueryError !== null,
      String(emptyQueryError?.message ?? ""),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testMissingLedger() {
  // 账本文件缺失=故障，不是空库：继续写会新建一份账本，把旧账分成两半（append-only 合不回来）。
  const root = freshRoot("missing-ledger");
  try {
    const graphPath = join(root, "graph.json");
    rmSync(graphPath, { force: true });
    const h = makeHarness(root);
    let searchError = "";
    try {
      await h.call("memory_search", { query: "任意" });
    } catch (error) {
      searchError = String(error?.message ?? error);
    }
    check("图缺失时检索被拒（不返回空库）", searchError.includes("记忆图文件不存在"), searchError);

    let writeError = "";
    try {
      await h.call("memory_write", { kind: "fact", key: "不该写进去", summary: "图不在" });
    } catch (error) {
      writeError = String(error?.message ?? error);
    }
    check("图缺失时写入被拒", writeError.includes("记忆图文件不存在"), writeError);
    check("被拒的写入没有新建图（不会分账）", !existsSync(graphPath));

    const section = h.status();
    check(
      "自检行报图缺失",
      section.includes("graph.json 不存在"),
      section.split("\n").find((line) => line.includes("自检异常")) ?? "",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testArgumentGuards() {
  const root = freshRoot("args");
  try {
    const h = makeHarness(root);
    // 12 条命中 + 4 条不命中：命中数必须超过默认 10 条，否则「默认截断」与「全返回」分不开。
    for (let i = 0; i < 12; i += 1) {
      await h.call("memory_write", { kind: "fact", key: `限流${i}`, summary: "限流", tags: ["限流"] });
    }
    for (let i = 0; i < 4; i += 1) {
      await h.call("memory_write", { kind: "fact", key: `其他${i}`, summary: "无关内容" });
    }
    // 2026-12-02 起非数字 limit 报错：旧行为兜成默认 10 条，调用方以为参数生效了。
    let limitTypeError = null;
    try {
      await h.call("memory_search", { query: "限流", limit: "abc" });
    } catch (error) {
      limitTypeError = error;
    }
    check("limit 非数字给明确错误", limitTypeError !== null, limitTypeError?.message ?? "");
    // 2026-12-07：与 expand/suggest 同口径——非整数不再被静默取整。
    let limitFractionError = null;
    try {
      await h.call("memory_search", { query: "限流", limit: 2.5 });
    } catch (error) {
      limitFractionError = error;
    }
    check("limit 非整数给明确错误", limitFractionError !== null, limitFractionError?.message ?? "");

    const many = await h.call("memory_search", { query: "限流" });
    let emptyScope = null;
    let emptyScopeError = "";
    try {
      emptyScope = await h.call("memory_search", { query: "限流", scope: "" });
    } catch (error) {
      emptyScopeError = String(error?.message ?? error);
    }
    check(
      "空 scope 按省略处理",
      emptyScope !== null && emptyScope.results.length > 0,
      emptyScopeError || String(emptyScope?.results.length),
    );
    let scopeTypeError = null;
    try {
      await h.call("memory_search", { query: "限流", scope: 123 });
    } catch (error) {
      scopeTypeError = error;
    }
    check("scope 传非字符串给明确错误", scopeTypeError !== null, scopeTypeError?.message ?? "");
    const scopedWrite = await h.call("memory_write", {
      kind: "fact",
      key: "空 scope 写",
      summary: "空 scope 写",
      scope: "",
    });
    const globalFind = await h.call("memory_search", { query: "空 scope 写", scope: "global", limit: 20 });
    check(
      "写侧空 scope 回退 global",
      globalFind.results.some((item) => item.id === scopedWrite.id),
      JSON.stringify(globalFind.results),
    );

    let tagsError = "";
    try {
      await h.call("memory_write", { kind: "fact", key: "坏 tags", summary: "x", tags: "不是数组" });
    } catch (error) {
      tagsError = String(error?.message ?? error);
    }
    check("tags 传字符串给明确错误，不崩", tagsError.includes("必须是字符串数组"), tagsError);

    let termsError = "";
    try {
      await h.call("memory_search", { query: "限流", terms: 123 });
    } catch (error) {
      termsError = String(error?.message ?? error);
    }
    check("terms 传非数组给明确错误", termsError.includes("terms 必须是字符串数组"), termsError);

    let typesError = "";
    try {
      await h.call("memory_expand", { id: many.results[0].id, types: "supports" });
    } catch (error) {
      typesError = String(error?.message ?? error);
    }
    check("types 传非数组给明确错误", typesError.includes("types 必须是字符串数组"), typesError);
    // 2026-12-07：空数组没有合理用法（「只要这些」的口径下它是「什么都不要」），报错而不是当全选。
    let emptyTypesError = "";
    try {
      await h.call("memory_expand", { id: many.results[0].id, types: [] });
    } catch (error) {
      emptyTypesError = String(error?.message ?? error);
    }
    check("types 空数组给明确错误", emptyTypesError.includes("types 为空数组"), emptyTypesError);

    let targetsError = "";
    try {
      await h.call("memory_link", { from: many.results[0].id, targets: "不是数组", type: "related_to" });
    } catch (error) {
      targetsError = String(error?.message ?? error);
    }
    check("targets 传非数组给明确类型错误", targetsError.includes("字符串数组"), targetsError);
    let targetsItemError = "";
    try {
      await h.call("memory_link", { from: many.results[0].id, targets: [123], type: "related_to" });
    } catch (error) {
      targetsItemError = String(error?.message ?? error);
    }
    check("targets 元素非字符串给明确错误", targetsItemError.includes("每一项"), targetsItemError);
    // 2026-12-07：非字符串 id/note 不再被 String() 折成 "undefined"/"[object Object]"。
    const lesson = await h.call("memory_write", { kind: "lesson", key: "检验参数", summary: "检验参数" });
    let noteError = "";
    try {
      await h.call("memory_test", { id: lesson.id, verdict: "held", note: { text: "x" } });
    } catch (error) {
      noteError = String(error?.message ?? error);
    }
    check("note 传对象给明确错误", noteError.includes("note 必须是字符串"), noteError);
    let idError = "";
    try {
      await h.call("memory_test", { id: 123, verdict: "held", note: "x" });
    } catch (error) {
      idError = String(error?.message ?? error);
    }
    check("id 传非字符串给明确错误", idError.includes("id 必须是字符串"), idError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAuthoritySlice() {
  // memory_authority 的切节逻辑（总则按需读）：只认 `## 一/二/三`，找不到就报可用项。
  const root = freshRoot("authority");
  try {
    const file = join(root, "总则.md");
    writeFileSync(file, "# 总则\n\n## 一、边界\n甲节正文\n\n## 二、分层\n乙节正文\n", "utf8");
    const one = authorityText(file, "一");
    check("权威区切节只取一节", one.includes("甲节正文") && !one.includes("乙节正文"), one);
    check("权威区省略 section 给全文", authorityText(file, "").includes("乙节正文"));
    let err = null;
    try {
      authorityText(file, "九");
    } catch (caught) {
      err = caught;
    }
    check("权威区坏节报可用项", String(err?.message ?? "").includes("没有这一节"), err?.message ?? "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = [
  "index.js",
  "lib/define-tool.mjs",
  "lib/authority.mjs",
  "lib/tool-face.mjs",
  "tools/search.mjs",
  "tools/write.mjs",
  "tools/test.mjs",
  "tools/diary-write.mjs",
  "tools/authority.mjs",
  "tools/review.mjs",
];

export async function run() {
  await runEach([
    ["testToolSchemas", testToolSchemas],
    ["testBasics", testBasics],
    ["testMissingLedger", testMissingLedger],
    ["testArgumentGuards", testArgumentGuards],
    ["testAuthoritySlice", testAuthoritySlice],
  ]);
}