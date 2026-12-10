// post-execute：shell 类工具（pwsh / ps）截断时在原结果后追加「上限提醒」。
//
// 拥有：本套件的断言——非 shell 工具不动、参数形状不对不动、无标记 / block 决策不动；
//       有标记则保留原内容并追加一句带路径的提示；截断提醒与反引号提醒各自独立。
// 不拥有：宿主怎么截断（`maxOutputBytes`）、状态行与协议。
// 依赖：../harness.mjs（check/runEach）+ ../../lib/post-execute.mjs
// covers: lib/post-execute.mjs

import { check, runEach } from "../harness.mjs";
import { BACKTICK_HINT, TRUNCATION_MARKER, pwshPostExecute } from "../../lib/post-execute.mjs";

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

export const covers = ["lib/post-execute.mjs"];

export async function run() {
  await runEach([
    ["testPassthrough", testPassthrough],
    ["testAppend", testAppend],
    ["testBacktick", testBacktick],
    ["testPs", testPs],
  ]);
}
