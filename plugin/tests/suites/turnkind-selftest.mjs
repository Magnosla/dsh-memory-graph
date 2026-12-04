// 本轮类型与确认：类型分类、确认式纠正、分类/纠正日志。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: organs/turnkind.mjs, lib/turn-kind.mjs, lib/confirm.mjs

import { check, checkHas, freshRoot, makeHarness, runEach } from "../harness.mjs";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyTurn, DEFAULT_RULES } from "../../lib/turn-kind.mjs";
import { commandUpdate } from "../../lib/confirm.mjs";
import { createTurnKind } from "../../organs/turn-kind.mjs";

function testTurnKind() {
  const kind = (text) => classifyTurn(text, DEFAULT_RULES).kind;
  check("分类：审查→验证型", kind("检查这段代码") === "verification", kind("检查这段代码"));
  check("分类：找 bug→验证型", kind("帮我找 bug") === "verification", kind("帮我找 bug"));
  check("分类：选→决策型", kind("选 A 还是 B") === "decision", kind("选 A 还是 B"));
  check("分类：写→产出型", kind("写一段散文") === "production", kind("写一段散文"));
  // 2026-12-02：单字「行」出词表后，复合词不再被判继续型（L-7）。
  check("复合词不再判继续型", kind("去银行办卡") === "unknown", kind("去银行办卡"));
  check("行李到了不判继续型", kind("行李到了") === "unknown", kind("行李到了"));
  check("短句继续仍认", kind("继续") === "continuation", kind("继续"));
  check("分类：继续→继续", kind("继续") === "continuation", kind("继续"));
  check("分类：闲聊→发散型", kind("随便聊聊") === "divergence", kind("随便聊聊"));
  check("分类：审查优先于产出", kind("检查我写的这段") === "verification", kind("检查我写的这段"));
  check("分类：评估→验证型", kind("评估这段代码") === "verification", kind("评估这段代码"));
  check("分类：空→未判定", kind("") === "unknown", kind(""));
  // 否定词会翻面：这几条在 2026-11-10 之前全被判成继续型（训练样本因此被污染）。
  check("分类：不行不是继续", kind("不行") === "unknown", kind("不行"));
  check("分类：不可以不是继续", kind("不可以") === "unknown", kind("不可以"));
  check("分类：行不行是问句", kind("行不行") === "unknown", kind("行不行"));
  check("分类：这不叫继续", kind("这不叫继续") === "unknown", kind("这不叫继续"));
  check("分类：也许可以再想想不算继续", kind("也许可以再想想") === "unknown", kind("也许可以再想想"));
  check("分类：那就继续仍是继续", kind("那就继续") === "continuation", kind("那就继续"));
  check("分类：不想写不是产出", kind("不想写") === "unknown", kind("不想写"));
  // 规则文件是用户可编辑的：合法 JSON、错误形状不能把 classifyTurn 抛进系统提示。
  const safeKind = (rules) => {
    try {
      return classifyTurn("检查这段代码", rules).kind;
    } catch {
      return "THROW";
    }
  };
  check("分类：kinds 含 null 回退默认规则", safeKind({ kinds: [null] }) === "verification", safeKind({ kinds: [null] }));
  check(
    "分类：keywords 非数组不抛",
    safeKind({ kinds: [{ id: "verification", keywords: {} }] }) === "unknown",
    safeKind({ kinds: [{ id: "verification", keywords: {} }] }),
  );
}

function testConfirmFold() {
  const base = { sessionId: "s1", turn: 7, text: "", done: false, confirm: null, pendingCommand: null };
  const run = { type: "command/run", data: { commandId: "cmd-1", name: "memory-correct-decision" } };
  const done = { type: "command/done", data: { commandId: "cmd-1", kind: "success", text: "已确认：决策型" } };
  const afterRun = commandUpdate(base, run);
  check(
    "命令折叠：run 记下待完成命令",
    afterRun?.pendingCommand?.name === "memory-correct-decision",
    JSON.stringify(afterRun),
  );
  const afterDone = commandUpdate({ ...base, ...afterRun }, done);
  check(
    "命令折叠：done 成功落到本回合",
    afterDone?.confirm?.kind === "decision" && afterDone.confirm.turn === 7,
    JSON.stringify(afterDone),
  );
  const failed = commandUpdate({ ...base, ...afterRun }, { ...done, data: { ...done.data, kind: "error" } });
  check("命令折叠：失败不落确认", failed?.confirm === null, JSON.stringify(failed));
  check(
    "命令折叠：别的命令不认",
    commandUpdate(base, { type: "command/run", data: { commandId: "x", name: "compact" } }) === null,
    "",
  );
  check(
    "命令折叠：done 对不上 id 不认",
    commandUpdate({ ...base, pendingCommand: { id: "other", name: "memory-correct-decision" } }, done) === null,
    "",
  );
  check("命令折叠：无关事件返回 null", commandUpdate(base, { type: "turn/end" }) === null, "");
}

async function testTurnKindLog() {
  const root = freshRoot("turnkind-log");
  try {
    const turnkind = createTurnKind({
      rulesPath: join(root, "turn-kind.json"),
      logPath: join(root, "turn-kinds.jsonl"),
      now: () => "2026-01-01T00:00:00.000Z",
    });
    let threw = false;
    try {
      turnkind.observe({ sessionId: "s-tk", turn: 1, text: "帮我找 bug" });
    } catch {
      threw = true;
    }
    turnkind.observe({ sessionId: "s-tk", turn: 2, text: "判错：这是发散型" });
    turnkind.observe({ sessionId: "s-tk", turn: 3, text: "判错：这是继续型" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const log = existsSync(join(root, "turn-kinds.jsonl"))
      ? readFileSync(join(root, "turn-kinds.jsonl"), "utf8")
      : "";
    const lines = log
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const corrections = lines.filter((event) => event.t === "correction");
    check("turnkind：observe 不抛错", !threw, "");
    check("turnkind：分类进入内存", turnkind.info("s-tk") !== undefined, "");
    check("turnkind：日志落盘", log.includes('"t":"turn-kind"'), log.slice(0, 80));
    check(
      "turnkind：发散型纠正写入 divergence",
      corrections.length === 1 && corrections[0].corrected === "divergence",
      JSON.stringify(corrections),
    );
    check(
      "turnkind：继续型不进入纠正日志",
      corrections.every((event) => event.corrected !== "继续型"),
      JSON.stringify(corrections),
    );
    check(
      "turnkind：纠正日志不留空 corrected",
      corrections.every((event) => typeof event.corrected === "string" && event.corrected.length > 0),
      JSON.stringify(corrections),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testTurnKindBadRules() {
  const root = freshRoot("turnkind-bad-rules");
  try {
    writeFileSync(join(root, "turn-kind.json"), JSON.stringify({ kinds: [null] }), "utf8");
    const agent = { session: { id: "s-bad-rules" } };
    const h = makeHarness(root, agent);
    let section = "";
    let error = null;
    try {
      await h.fire("agent/pre-step", {
        agent,
        turn: 1,
        step: 0,
        messages: [{ role: "user", content: [{ type: "text", text: "检查代码" }] }],
      });
      section = h.status();
    } catch (caught) {
      error = caught;
    }
    checkHas(
      "turnkind：坏规则不拖垮系统提示",
      error === null ? section : `调用抛错：${String(error?.message ?? error)}`,
      "状态：记忆图",
    );
    checkHas("turnkind：坏规则回退内置规则", section, "本轮类型（机器）：验证型");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = ["organs/turn-kind.mjs", "lib/turn-kind.mjs", "lib/confirm.mjs"];

export async function run() {
  await runEach([
    ["testTurnKind", testTurnKind],
    ["testConfirmFold", testConfirmFold],
    ["testTurnKindLog", testTurnKindLog],
    ["testTurnKindBadRules", testTurnKindBadRules],
  ]);
}