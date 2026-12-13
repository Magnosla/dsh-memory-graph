// 消息契约：坏参数的错误必须说清"哪个参数、谁能修"。
// 这些以前是手册里 50 行症状表的一部分；现在钉在测试里，改文案丢了修法会红。
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, freshRoot, testId } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { formatResults } from "../../lib/format.mjs";

export const covers = ["*", "lib/model.mjs", "domains/intake.mjs", "domains/recall.mjs", "lib/scope.mjs", "lib/format.mjs", "tools/search.mjs"];

// 自带的空图：不依赖真实数据，变异检查的临时副本里也能跑。
const EMPTY_GRAPH = JSON.stringify({ version: 1, savedAt: "", areas: { defs: {}, removed: [] }, nodes: [] });


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "缺 kind 时点名 kind",
      "缺 key 时点名 key",
      "key 超长的错误给出上限",
      "supersedes 指向空处时点名不存在",
      "body 不许是原始 JSON",
      "scope 只能是 global 或 project:",
      "缺区名时点名区名",
      "缺 query 时点名 query",
      "link 的 from 不存在时点名",
      "test 找不到 id 时给出指引",
      "diary_write 缺 hook 时点名 hook",
      "尾注点名被挡住的具体区",
      "没有隐藏条目就没有尾注",
      "非空结果把 hint 追加在末尾",
      "被反证数渲染在结果行",
      "传了 area 就不出尾注",
      "渲染把 key 里的换行折叠成空格",
      "area 检索结果带 areaRequested 标记",
      "检索结果的被挡区穿透到工具层",
    ],
    run: async () => {
      await prologue();
  const root = freshRoot("messages");
  writeFileSync(join(root, "graph.json"), EMPTY_GRAPH, "utf8");
  try {
    const h = makeHarness(root);
    const cases = [
      ["memory_write", {}, "kind", "缺 kind 时点名 kind"],
      ["memory_write", { kind: "fact" }, "key", "缺 key 时点名 key"],
      [
        "memory_write",
        { kind: "fact", key: "x".repeat(41), summary: "s" },
        "40",
        "key 超长的错误给出上限",
      ],
      [
        "memory_write",
        { kind: "fact", key: "k", summary: "s", supersedes: testId("m_nope") },
        "不存在",
        "supersedes 指向空处时点名不存在",
      ],
      [
        "memory_write",
        { kind: "fact", key: "JSON 正文", summary: "s", body: '{"a":1}' },
        "只写散文",
        "body 不许是原始 JSON",
      ],
      [
        "memory_write",
        { kind: "fact", key: "坏 scope", summary: "s", scope: "随便写" },
        "project:",
        "scope 只能是 global 或 project:",
      ],
      ["memory_area", {}, "区名", "缺区名时点名区名"],
      ["memory_search", {}, "query", "缺 query 时点名 query"],
      [
        "memory_link",
        { from: testId("m_nope"), targets: [testId("m_x")], type: "supports" },
        "不存在",
        "link 的 from 不存在时点名",
      ],
      ["memory_test", { id: testId("m_nope") }, "找不到", "test 找不到 id 时给出指引"],
      ["diary_write", {}, "hook", "diary_write 缺 hook 时点名 hook"],
    ];
    for (const [name, args, fragment, label] of cases) {
      let message = "";
      try {
        await h.call(name, args);
      } catch (error) {
        message = String(error?.message ?? error);
      }
      check(label, message.includes(fragment), message || "(没有报错)");
    }
    // 尾注：只在被挡住时说话，且要指名具体区——固定举例会让人误以为「专项区」是别人的东西。
    const oneResult = {
      id: testId("m_x"),
      kind: "fact",
      key: "k",
      summary: "s",
      scope: "global",
      rel: 0.5,
      uses: 0,
      links: 0,
      area: [],
    };
    const withHidden = formatResults({ empty: false, hiddenMatches: 2, hiddenMatchAreas: ["文学史", "抽象代数"], results: [oneResult] });
    check("尾注点名被挡住的具体区", withHidden.includes("文学史") && withHidden.includes("抽象代数"), withHidden);
    const withoutHidden = formatResults({ empty: false, hiddenMatches: 0, results: [oneResult] });
    check("没有隐藏条目就没有尾注", !withoutHidden.includes("另有"), withoutHidden);
    // 2026-12-13：recall 的「只有 1 条候选」hint 会随非空结果一起回来，渲染必须带出来；
    // 空 hint 不追加（没有就静默，别多一行空括号）。
    const withHint = formatResults({ empty: false, results: [oneResult], hint: "只有 1 条候选，无从比较" });
    check("非空结果把 hint 追加在末尾", withHint.includes("只有 1 条候选"), withHint);
    // 用户 2026-11-22 定的条件：只有 hidden>0 且「本次没传 area」时才提示。
    const withArea = formatResults({ empty: false, hiddenMatches: 2, hiddenMatchAreas: ["文学史"], areaRequested: true, results: [oneResult] });
    check("传了 area 就不出尾注", !withArea.includes("另有"), withArea);
    const refuted = formatResults({ empty: false, results: [{ ...oneResult, refutedBy: 1 }] });
    check("被反证数渲染在结果行", refuted.includes("被反证1"), refuted);
    // 2026-12-08（T3）：渲染层折叠 key/summary 里的换行，否则内容能伪造一条结果行。
    const tricky = formatResults({
      empty: false,
      hiddenMatches: 0,
      results: [{ ...oneResult, key: "a\nb", summary: "c\nd" }],
    });
    check("渲染把 key 里的换行折叠成空格", tricky.includes("a b") && !tricky.includes("a\nb"), tricky);
    // 数据也要穿透到工具层：适配层重建返回对象时丢过字段（write 的 hiddenByDefault 同样丢过）。
    await h.call("memory_area", { action: "create", id: "专项检索", desc: "被挡住" });
    await h.call("memory_write", { kind: "fact", key: "被挡住的条目", summary: "检索测试", area: ["专项检索"] });
    await h.call("memory_write", { kind: "fact", key: "公共条目", summary: "检索测试" });
    const searched = await h.call("memory_search", { query: "检索测试" });
    const byArea = await h.call("memory_search", { query: "检索测试", area: ["专项检索"] });
    check("area 检索结果带 areaRequested 标记", byArea.areaRequested === true, String(byArea.areaRequested));
    check(
      "检索结果的被挡区穿透到工具层",
      Array.isArray(searched.hiddenMatchAreas) && searched.hiddenMatchAreas.includes("专项检索"),
      JSON.stringify(searched.hiddenMatchAreas ?? null),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
