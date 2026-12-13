// post-execute：shell 类工具（pwsh / ps）截断时在原结果后追加「上限提醒」。
//
// 拥有：本套件的断言——非 shell 工具不动、参数形状不对不动、无标记 / block 决策不动；
//       有标记则保留原内容并追加一句带路径的提示；截断提醒与反引号提醒各自独立。
// 不拥有：宿主怎么截断（`maxOutputBytes`）、状态行与协议。
// 依赖：../harness.mjs（check/runEach）+ ../../lib/post-execute.mjs
// covers: lib/post-execute.mjs

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { check, PLUGIN, runEach } from "../harness.mjs";
import { BACKTICK_HINT, TRUNCATION_MARKER, pwshPostExecute } from "../../lib/post-execute.mjs";
import { rewriteDecisionContent } from "../../lib/post-execute-rewrite.mjs";
import { summarizeGlobText } from "../../lib/glob-summary.mjs";
import { REWRITE_FACE, createRewriteSummarizers, rewriteFaceTools } from "../../lib/rewrite-face.mjs";

const TAIL = "0123456789";
const MARKER = `${TAIL}${TRUNCATION_MARKER}C:/tmp/spill.txt]`;
const BLOCK = `前一段\n${TAIL}\n${TRUNCATION_MARKER}C:/tmp/spill.txt]`;
const accept = (text) => ({ kind: "accept", content: [{ type: "text", text }] });
const shellExec = (name, command) => ({ name, arguments: { command } });

async function testPassthrough() {
  const readDecision = accept(MARKER);
  check(
    "非 shell 工具不动",
    pwshPostExecute({ exec: { name: "read", arguments: { file_path: "a.md" } }, decision: readDecision }) ===
      readDecision,
  );
  const clean = accept("普通输出");
  check("没有截断标记不动", pwshPostExecute({ exec: shellExec("pwsh", "echo hi"), decision: clean }) === clean);
  const blocked = { kind: "block", feedback: [{ type: "text", text: "不行" }] };
  check("block 决策不动", pwshPostExecute({ exec: shellExec("pwsh", "echo hi"), decision: blocked }) === blocked);
  const bare = { kind: "accept" };
  check("没有 content 也没标记不动", pwshPostExecute({ exec: shellExec("pwsh", "echo hi"), decision: bare }) === bare);
  // 名字在集合里但参数形状不对（没有字符串 command）：不追加。
  const noCommand = accept(MARKER);
  check(
    "名字在集合里但参数形状不对：不追加",
    pwshPostExecute({ exec: { name: "pwsh", arguments: { file_path: "a.md" } }, decision: noCommand }) === noCommand,
  );
  // 截断面：有字符串 command（还带反引号）但名字不在集合里——后置处理必须完全不碰。
  const alien = accept(MARKER);
  check(
    "形状像 shell 但名字不在集合里：不追加",
    pwshPostExecute({ exec: shellExec("something-else", "echo `x"), decision: alien }) === alien,
  );
}

async function testAppend() {
  const decision = accept(BLOCK);
  const out = pwshPostExecute({ exec: shellExec("pwsh", "node tests/run.mjs"), decision });
  const text = out.content.map((block) => block.text).join("\n");
  check("原内容保留", text.includes("前一段") && text.includes(TAIL) && text.includes(TRUNCATION_MARKER));
  const expected = `约 ${Buffer.byteLength("前一段\n0123456789")} 字节`;
  check("追加上限提醒", text.includes("[上限提醒]") && text.includes(expected), expected);
  check("提示带 spill 路径", text.includes("C:/tmp/spill.txt"));
  check("先建议改命令、再提 read", text.indexOf("改这条 shell 命令") < text.indexOf("read 该文件"));
  check(
    "截断提醒不写死 pwsh（ps 也走同一条）",
    text.includes("改这条 shell 命令") && !text.includes("改这条 pwsh 命令"),
    text.slice(0, 160),
  );
  check("明确不要重跑原命令", text.includes("不要重跑原命令"));
  check("仍是 accept", out.kind === "accept");
  // next() 原样接受时通常不带 content：内容在 result 上，要从那里取。
  const bare = { kind: "accept" };
  const fromResult = pwshPostExecute({
    exec: shellExec("pwsh", "node tests/run.mjs"),
    result: { content: [{ type: "text", text: MARKER }] },
    decision: bare,
  });
  check(
    "content 在 result 上也能追加",
    fromResult.kind === "accept" && fromResult.content.some((block) => block.text.includes("[上限提醒]")),
  );
}

async function testBacktick() {
  // 2026-12-02：pwsh 双引号串里的反引号会把后一个字符当转义（`n 变真换行），
  // 这种坏法是静默的——当天给 changelog 传 --notes 就踩了它，所以加一条只提醒不拒绝的注。
  const withTick = pwshPostExecute({
    exec: { name: "pwsh", arguments: { command: "node -e \"console.log('a`tb')\"" } },
    decision: accept("输出"),
  });
  check(
    "含反引号追加提醒",
    Array.isArray(withTick.content) && withTick.content.some((block) => String(block.text).includes("[反引号提醒]")),
  );
  check("提醒说清怎么绕", String(withTick.content.at(-1).text).includes("单引号串"));
  check(
    "反引号提醒用 shell 说法，不写死 pwsh",
    BACKTICK_HINT.includes("这条 shell 命令") && !BACKTICK_HINT.includes("这条 pwsh 命令"),
    BACKTICK_HINT,
  );
  const plain = accept("输出");
  check(
    "没有反引号不动",
    pwshPostExecute({ exec: shellExec("pwsh", "node tests/verify.mjs"), decision: plain }) === plain,
  );
  // 命令失败时截断提醒要静音，但反引号提醒仍要在——它常常正是失败的原因。
  const failed = pwshPostExecute({
    exec: { name: "pwsh", arguments: { command: "node -e \"x`ny\"" } },
    result: { isError: true, content: [{ type: "text", text: MARKER }] },
    decision: accept(MARKER),
  });
  const failedText = failed.content.map((block) => block.text).join("\n");
  check("错误结果仍给反引号提醒", failedText.includes("[反引号提醒]"));
  check("错误结果不给截断提醒", !failedText.includes("[上限提醒]"));
  // arguments 是 JSON 字符串时也要认得出（宿主两种都给过）。
  const asString = pwshPostExecute({
    exec: { name: "pwsh", arguments: JSON.stringify({ command: "echo `x" }) },
    decision: accept("输出"),
  });
  check("arguments 是字符串也认得出", asString.content.some((block) => String(block.text).includes("[反引号提醒]")));
}

async function testPs() {
  // 2026-12-09：宿主之后用 ps 顶掉 pwsh，两者参数形状相同。后置处理若还按名字硬匹配，
  // 换工具后这条提醒会**静默**消失——所以这里用 name:"ps" 走完整条路径。
  const decision = accept(BLOCK);
  const out = pwshPostExecute({ exec: shellExec("ps", "node tests/run.mjs"), decision });
  const text = out.content.map((block) => block.text).join("\n");
  check(
    "ps 截断时追加上限提醒",
    text.includes("[上限提醒]") && text.includes("C:/tmp/spill.txt"),
    text.slice(-120),
  );
  const expected = `约 ${Buffer.byteLength("前一段\n0123456789")} 字节`;
  check("ps 的上限提醒按尾部字节算", text.includes(expected), expected);
  // 非零退出码（宿主报 isError，带 `[exit code: N]`）：截断提醒静音，反引号提醒仍在——与 pwsh 同一行为。
  const failed = pwshPostExecute({
    exec: { name: "ps", arguments: { command: "node -e \"x`ny\"" } },
    result: { isError: true, content: [{ type: "text", text: `${MARKER}\n[exit code: 1]` }] },
    decision: accept(`${MARKER}\n[exit code: 1]`),
  });
  const failedText = failed.content.map((block) => block.text).join("\n");
  check("ps 的非零退出码不给截断提醒", !failedText.includes("[上限提醒]"), failedText.slice(-120));
  check("ps 的非零退出码仍给反引号提醒", failedText.includes("[反引号提醒]"));
}

async function testRewriteDecisionContent() {
  // 2026-12-12（B 类第 3 件）：grep 摘要的内容改写抽成 lib 纯函数——正常/畸形各一，且 handler 不再内联构造 content。
  const summarize = (text) => (text.includes("hit") ? { summary: `摘要（${text.length} 字符）` } : null);
  const rewritten = rewriteDecisionContent({
    result: { isError: false, content: [{ type: "text", text: "hit line" }] },
    decision: { kind: "accept", content: [{ type: "text", text: "hit line" }], additionalContexts: { k: 1 } },
    summarize,
  });
  check(
    "改写成摘要且保留 additionalContexts",
    rewritten?.kind === "accept" &&
      Array.isArray(rewritten?.content) &&
      rewritten.content.length === 1 &&
      String(rewritten.content[0]?.text ?? "").includes("摘要") &&
      rewritten?.additionalContexts?.k === 1,
    JSON.stringify(rewritten),
  );
  const passthrough = [
    rewriteDecisionContent({ result: {}, decision: { kind: "block" }, summarize }),
    rewriteDecisionContent({ result: { isError: true }, decision: { kind: "accept" }, summarize }),
    rewriteDecisionContent({ result: {}, decision: { kind: "accept" }, summarize: () => null }),
    rewriteDecisionContent({ result: {}, decision: { kind: "accept" } }),
  ];
  check("非 accept / 失败 / 摘要 null / 没摘要器 都不改写", passthrough.every((value) => value === null));
  check(
    "畸形输入不改写（content 非数组、摘要 null）",
    rewriteDecisionContent({
      result: { content: "not-array" },
      decision: { kind: "accept", content: undefined },
      summarize: () => null,
    }) === null,
  );
  // handler 侧：index.js 只调用纯函数，不再自己拼摘要 content。
  const indexSource = readFileSync(join(PLUGIN, "index.js"), "utf8");
  check(
    "post-execute handler 不再直接构造 grep 摘要内容",
    indexSource.includes("rewriteDecisionContent(") &&
      !indexSource.includes("summarized.summary") &&
      !indexSource.includes("const summarized ="),
    "",
  );
}

// 层二 result guard（2026-12-13）：glob 结果里出现宿主自己的截断标记
// 「Showing X of Y paths」且 Y > X 时才改写；没有标记就原样返回（解析不出就不改写，不发假摘要）。
// 路径按行读：文件名里的空格属于行内，不按空白切分。
const GLOB_SPILL = "C:\\Users\\Magno\\AppData\\Local\\Temp\\dsh-spill-ab\\session-1\\9f3c-glob-results.txt";

function globPaths(count) {
  return Array.from({ length: count }, (_, i) =>
    i === 0 ? "D:/ws/my docs/report one.md" : `D:/ws/dir-${i % 7}/file-${String(i).padStart(3, "0")}.md`,
  );
}

function globText(paths, { shown = 100, total = paths.length, spill = GLOB_SPILL, footer = true } = {}) {
  const body = paths.join("\n");
  if (!footer) return body;
  const recovery =
    spill === ""
      ? "The complete result could not be saved; narrow pattern or path to see more."
      : `Full sorted result stored at: ${spill}. Use read with offset/limit, or grep this path to search within it.`;
  return `${body}\n\n(Showing ${shown} of ${total} paths. ${recovery})`;
}

async function testGlobSummary() {
  const rewrite = (text) =>
    rewriteDecisionContent({
      exec: { name: "glob" },
      result: { isError: false, content: [{ type: "text", text }] },
      decision: { kind: "accept", content: [{ type: "text", text }] },
      summarize: summarizeGlobText,
    });
  const truncated = globText(globPaths(100), { shown: 100, total: 150 });
  const out = rewrite(truncated);
  const summary = String(out?.content?.[0]?.text ?? "");
  check(
    "glob 截断：改写成摘要并含「共 150 条」",
    out?.kind === "accept" && summary.includes("glob 共 150 条") && summary.includes("宿主只返回前 100 条"),
    `kind=${out?.kind ?? "(null)"} ${summary.slice(0, 120)}`,
  );
  check(
    "glob 截断：只保留前 20 条路径（第 21 条不再出现）",
    summary.includes("1. D:/ws/my docs/report one.md") &&
      summary.includes("20. D:/ws/dir-5/file-019.md") &&
      !summary.includes("file-020.md"),
    summary.slice(summary.indexOf("前 "), summary.indexOf("前 ") + 300),
  );
  check(
    "glob 截断：带空格的路径整行保留（不按空格切）",
    summary.includes("D:/ws/my docs/report one.md"),
    summary.slice(0, 200),
  );
  check(
    "glob 截断：摘要给出宿主落盘路径与 read 指引",
    summary.includes(GLOB_SPILL) && summary.includes(`要看全部：read ${GLOB_SPILL} offset/limit`),
    summary.slice(-200),
  );
  check(
    "glob 截断：扩展名/目录分布注明基于已返回部分",
    summary.includes("扩展名分布（基于已返回的 100 条）") && summary.includes("目录分布（基于已返回的 100 条"),
    summary.slice(-320),
  );
  const plain = globText(globPaths(3), { footer: false });
  check(
    "glob 无截断标记：原样返回（不改写）",
    summarizeGlobText(plain) === null && rewrite(plain) === null,
    String(rewrite(plain)),
  );
  const noTruncation = globText(globPaths(3), { shown: 3, total: 3 });
  check(
    "glob 标记 X=Y 时也不改写（不是截断）",
    rewrite(noTruncation) === null,
    String(rewrite(noTruncation)),
  );
  // 宿主没能落盘（spill 失败）：仍给摘要，但不能编一个 read 路径。
  const unsaved = globText(globPaths(100), { shown: 100, total: 120, spill: "" });
  const unsavedSummary = String(rewrite(unsaved)?.content?.[0]?.text ?? "");
  check(
    "glob 截断但没落盘路径：摘要说明而不是假 read",
    unsavedSummary.includes("glob 共 120 条") && !unsavedSummary.includes("要看全部：read "),
    unsavedSummary.slice(-160),
  );
}

// 改写面（2026-12-13）：可改写工具 + 摘要器收成一张面；index 只按面建 map，不再写工具名。
async function testRewriteFace() {
  const fakeGrep = { summarize: (text) => ({ summary: `fake:${text.length}` }) };
  const map = createRewriteSummarizers({ createGrepSummary: () => fakeGrep });
  check(
    "改写面：map 的键就是面成员（加/删一条不用改第二处）",
    JSON.stringify([...map.keys()]) === JSON.stringify(rewriteFaceTools()),
    `${[...map.keys()].join("、")} vs ${rewriteFaceTools().join("、")}`,
  );
  check(
    "改写面：每条都有摘要器与理由",
    REWRITE_FACE.every((entry) => typeof entry.summarizer === "function" && String(entry.why ?? "").trim() !== ""),
    REWRITE_FACE.map((entry) => entry.tool).join("、"),
  );
  check(
    "改写面：面外工具查不到摘要器（map miss 不改写）",
    map.get("不存在的工具") === undefined && map.size === REWRITE_FACE.length,
    [...map.keys()].join("、"),
  );
  check(
    "改写面：grep 的摘要器来自注入的器官工厂",
    map.get("grep")("任意命中")?.summary === "fake:4",
    JSON.stringify(map.get("grep")("任意命中")),
  );
  check(
    "改写面：glob 的摘要器是纯函数（没截断就 null）",
    map.get("glob")("D:/ws/a.md") === null,
    String(map.get("glob")("D:/ws/a.md")),
  );
  // index 侧接线：只按面建 map，不写工具名（工具名只在面里）。
  const indexSource = readFileSync(join(PLUGIN, "index.js"), "utf8");
  check(
    "index 从改写面建 map、不写工具名",
    /createRewriteSummarizers\(\{ createGrepSummary \}\)/.test(indexSource) && !indexSource.includes('"glob"'),
    "",
  );
}

export const covers = ["lib/post-execute.mjs", "lib/post-execute-rewrite.mjs", "lib/glob-summary.mjs", "lib/rewrite-face.mjs"];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "testPassthrough",
    asserts: [
      "非 shell 工具不动",
      "没有截断标记不动",
      "block 决策不动",
      "没有 content 也没标记不动",
      "名字在集合里但参数形状不对：不追加",
      "形状像 shell 但名字不在集合里：不追加",
    ],
    run: async () => {
      await prologue();
      await testPassthrough();
    },
  },
  {
    name: "testAppend",
    asserts: [
      "原内容保留",
      "追加上限提醒",
      "提示带 spill 路径",
      "先建议改命令、再提 read",
      "截断提醒不写死 pwsh（ps 也走同一条）",
      "明确不要重跑原命令",
      "仍是 accept",
      "content 在 result 上也能追加",
    ],
    run: async () => {
      await prologue();
      await testAppend();
    },
  },
  {
    name: "testBacktick",
    asserts: [
      "含反引号追加提醒",
      "提醒说清怎么绕",
      "反引号提醒用 shell 说法，不写死 pwsh",
      "没有反引号不动",
      "错误结果仍给反引号提醒",
      "错误结果不给截断提醒",
      "arguments 是字符串也认得出",
    ],
    run: async () => {
      await prologue();
      await testBacktick();
    },
  },
  {
    name: "testPs",
    asserts: [
      "ps 截断时追加上限提醒",
      "ps 的上限提醒按尾部字节算",
      "ps 的非零退出码不给截断提醒",
      "ps 的非零退出码仍给反引号提醒",
    ],
    run: async () => {
      await prologue();
      await testPs();
    },
  },
  {
    name: "testRewriteDecisionContent",
    asserts: [
      "改写成摘要且保留 additionalContexts",
      "非 accept / 失败 / 摘要 null / 没摘要器 都不改写",
      "畸形输入不改写（content 非数组、摘要 null）",
      "post-execute handler 不再直接构造 grep 摘要内容",
    ],
    run: async () => {
      await prologue();
      await testRewriteDecisionContent();
    },
  },
  {
    name: "PE-GlobSummary",
    asserts: [
      "glob 截断：改写成摘要并含「共 150 条」",
      "glob 截断：只保留前 20 条路径（第 21 条不再出现）",
      "glob 截断：带空格的路径整行保留（不按空格切）",
      "glob 截断：摘要给出宿主落盘路径与 read 指引",
      "glob 截断：扩展名/目录分布注明基于已返回部分",
      "glob 无截断标记：原样返回（不改写）",
      "glob 标记 X=Y 时也不改写（不是截断）",
      "glob 截断但没落盘路径：摘要说明而不是假 read",
    ],
    run: async () => {
      await prologue();
      await testGlobSummary();
    },
  },
  {
    name: "PE-RewriteFace",
    asserts: [
      "改写面：map 的键就是面成员（加/删一条不用改第二处）",
      "改写面：每条都有摘要器与理由",
      "改写面：面外工具查不到摘要器（map miss 不改写）",
      "改写面：grep 的摘要器来自注入的器官工厂",
      "改写面：glob 的摘要器是纯函数（没截断就 null）",
      "index 从改写面建 map、不写工具名",
    ],
    run: async () => {
      await prologue();
      await testRewriteFace();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
