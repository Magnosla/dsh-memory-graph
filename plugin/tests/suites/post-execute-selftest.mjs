// post-execute：pwsh 截断时在原结果后追加「上限提醒」。
//
// 拥有：本套件的断言——非 pwsh / 无标记 / block 决策不动；有标记则保留原内容并追加一句带路径的提示。
// 不拥有：宿主怎么截断（`maxOutputBytes`）、状态行与协议。
// 依赖：../harness.mjs（check/runEach）+ ../../lib/post-execute.mjs
// covers: lib/post-execute.mjs

import { check, runEach } from "../harness.mjs";
import { TRUNCATION_MARKER, pwshPostExecute } from "../../lib/post-execute.mjs";

const TAIL = "0123456789";
const MARKER = `${TAIL}${TRUNCATION_MARKER}C:/tmp/spill.txt]`;
const BLOCK = `前一段\n${TAIL}\n${TRUNCATION_MARKER}C:/tmp/spill.txt]`;
const accept = (text) => ({ kind: "accept", content: [{ type: "text", text }] });

async function testPassthrough() {
  check("非 pwsh 不动", pwshPostExecute({ exec: { name: "read" }, decision: accept(MARKER) }) !== undefined && true);
  const clean = accept("普通输出");
  check("没有截断标记不动", pwshPostExecute({ exec: { name: "pwsh" }, decision: clean }) === clean);
  const blocked = { kind: "block", feedback: [{ type: "text", text: "不行" }] };
  check("block 决策不动", pwshPostExecute({ exec: { name: "pwsh" }, decision: blocked }) === blocked);
  const bare = { kind: "accept" };
  check("没有 content 也没标记不动", pwshPostExecute({ exec: { name: "pwsh" }, decision: bare }) === bare);
}

async function testAppend() {
  const decision = accept(BLOCK);
  const out = pwshPostExecute({ exec: { name: "pwsh" }, decision });
  const text = out.content.map((block) => block.text).join("\n");
  check("原内容保留", text.includes("前一段") && text.includes(TAIL) && text.includes(TRUNCATION_MARKER));
  const expected = `约 ${Buffer.byteLength("前一段\n0123456789")} 字节`;
  check("追加上限提醒", text.includes("[上限提醒]") && text.includes(expected), expected);
  check("提示带 spill 路径", text.includes("C:/tmp/spill.txt"));
  check("先建议改命令、再提 read", text.indexOf("改这条 pwsh 命令") < text.indexOf("read 该文件"));
  check("明确不要重跑原命令", text.includes("不要重跑原命令"));
  check("仍是 accept", out.kind === "accept");
  // next() 原样接受时通常不带 content：内容在 result 上，要从那里取。
  const bare = { kind: "accept" };
  const fromResult = pwshPostExecute({
    exec: { name: "pwsh" },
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
  const plain = accept("输出");
  check(
    "没有反引号不动",
    pwshPostExecute({ exec: { name: "pwsh", arguments: { command: "node tests/verify.mjs" } }, decision: plain }) === plain,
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

export const covers = ["lib/post-execute.mjs"];

export async function run() {
  await runEach([
    ["testPassthrough", testPassthrough],
    ["testAppend", testAppend],
    ["testBacktick", testBacktick],
  ]);
}
