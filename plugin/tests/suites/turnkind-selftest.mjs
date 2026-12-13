// 本轮类型与确认：类型分类、确认式纠正、分类/纠正日志。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: organs/turnkind.mjs, lib/turn-kind.mjs, lib/confirm.mjs

import { check, checkHas, freshRoot, PLUGIN, runEach } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { classifyTurn, DEFAULT_RULES, kindLabel, kindOfLabel, normalizeRules } from "../../lib/turn-kind.mjs";
import { commandUpdate, kindOf } from "../../lib/confirm.mjs";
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
  // 2026-12-07：三处判定偏差（修正样本回放得出）。
  check("分类：别忘检查仍是验证型", kind("别忘检查一下") === "verification", kind("别忘检查一下"));
  check("分类：别忘了检查仍是验证型", kind("别忘了检查一下") === "verification", kind("别忘了检查一下"));
  check("分类：继续不继续是问句", kind("继续不继续？") === "unknown", kind("继续不继续？"));
  check(
    "分类：priority 是主序（决策不被产出吃掉）",
    kind("分析利弊，是否应该保留？") === "decision",
    kind("分析利弊，是否应该保留？"),
  );
  const mixedTurn = classifyTurn("评估一下，是否应该继续？", DEFAULT_RULES);
  check(
    "分类：验证+决策同时成立→混合弃权",
    mixedTurn.kind === "unknown" && mixedTurn.mixed === true,
    JSON.stringify(mixedTurn),
  );
  check(
    "标签：不确定/混合 与 接着上一回合 可映射",
    kindOf("不确定/混合") === "mixed" && kindOf("接着上一回合") === "continuation",
    `${kindOf("不确定/混合")}/${kindOf("接着上一回合")}`,
  );
  // 2026-12-05（低12）：英文关键词按词边界——preview / interview 里的 review 不是审查。
  check("英文关键词按词边界：preview 不算审查", kind("preview the code") === "unknown", kind("preview the code"));
  check("英文关键词按词边界：interview 不算审查", kind("interview notes") === "unknown", kind("interview notes"));
  check("英文关键词按词边界：review 仍认", kind("请 review 这段") === "verification", kind("请 review 这段"));
  // 2026-12-05（M-6）：训练语料两个来源写法不同——中文标签与协议 id 都要认。
  check(
    "标签与协议 id 双向都认",
    kindOfLabel("验证型") === "verification" && kindOfLabel("verification") === "verification" && kindOfLabel("乱写") === undefined,
    `${kindOfLabel("验证型")}/${kindOfLabel("verification")}/${kindOfLabel("乱写")}`,
  );
  // 2026-12-10（M-06 / R3 补缺）：DEFAULT_RULES 的显示标签只能是 kindLabel(id) 的产物。
  // 红例：把某条 label 写回字面量并改一个字（如「验证型X」）→ 这条红；kindLabel 改回读别的表也红。
  const labelsFromKindLabel = (rules) => rules.kinds.every((item) => item.label === kindLabel(item.id));
  check(
    "DEFAULT_RULES 每项 label 来自 kindLabel（单源）",
    labelsFromKindLabel(DEFAULT_RULES),
    DEFAULT_RULES.kinds.map((item) => `${item.id}:${item.label}`).join("、"),
  );
  // 判据自身要能红：喂一份「改过一个 label」的合成规则，比较式必须给 false（不是恒真）。
  const driftedRules = {
    kinds: DEFAULT_RULES.kinds.map((item, at) => (at === 0 ? { ...item, label: `${item.label}X` } : item)),
  };
  check(
    "DEFAULT_RULES label 单源判据能红（自检）",
    !labelsFromKindLabel(driftedRules),
    JSON.stringify(driftedRules.kinds[0]),
  );
  // 2026-12-05（低11）：五个协议 id 缺一不可；缺了回退内置规则并留下可读原因。
  const partial = normalizeRules({ kinds: [{ id: "verification", label: "验证型", keywords: ["检查"] }] });
  check(
    "规则缺协议类型：回退内置规则并点明",
    partial.kinds === DEFAULT_RULES.kinds && partial.fallback.includes("缺协议类型"),
    JSON.stringify(partial.fallback),
  );
  // 规则文件是用户可编辑的：合法 JSON、错误形状不能把 classifyTurn 抛进系统提示。
  const safeKind = (rules) => {
    try {
      return classifyTurn("检查这段代码", rules).kind;
    } catch {
      return "THROW";
    }
  };
  check("分类：kinds 含 null 回退默认规则", safeKind({ kinds: [null] }) === "verification", safeKind({ kinds: [null] }));
  // 2026-12-05（低11）：只给一个协议 id 时已按「缺协议类型」回退内置规则，所以这里只会不抛，
  // 不再断言 unknown——断言的是「坏 keywords 不让分类器炸」。
  check(
    "分类：keywords 非数组不抛",
    safeKind({ kinds: [{ id: "verification", keywords: {} }] }) !== "THROW",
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
  // 2026-12-07：菜单新增「不确定/混合」「接着上一回合」，命令折叠要认这两条。
  const mixedRun = { type: "command/run", data: { commandId: "cmd-9", name: "memory-correct-mixed" } };
  const mixedDone = { type: "command/done", data: { commandId: "cmd-9", kind: "success" } };
  const afterMixed = commandUpdate(commandUpdate(base, mixedRun), mixedDone);
  check("命令折叠：mixed 命令也被接受", afterMixed?.confirm?.kind === "mixed", JSON.stringify(afterMixed));
  const contRun = { type: "command/run", data: { commandId: "cmd-10", name: "memory-correct-continuation" } };
  const afterCont = commandUpdate(commandUpdate(base, contRun), {
    type: "command/done",
    data: { commandId: "cmd-10", kind: "success" },
  });
  check("命令折叠：continuation 命令也被接受", afterCont?.confirm?.kind === "continuation", JSON.stringify(afterCont));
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
    checkHas("turnkind：坏规则回退内置规则", section, "本轮类型（机器粗判）：验证型");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testTurnKindMissingIds() {
  // 2026-12-05（低11）：规则文件只给一部分协议 id 时回退内置规则，并在状态行点一句。
  const root = freshRoot("turnkind-missing-ids");
  try {
    writeFileSync(
      join(root, "turn-kind.json"),
      JSON.stringify({ kinds: [{ id: "verification", label: "验证型", keywords: ["检查"] }] }),
      "utf8",
    );
    const agent = { session: { id: "s-missing-ids" } };
    const h = makeHarness(root, agent);
    await h.fire("agent/pre-step", {
      agent,
      turn: 1,
      step: 0,
      messages: [{ role: "user", content: [{ type: "text", text: "检查代码" }] }],
    });
    const section = h.status();
    checkHas("turnkind：缺协议 id 时状态行点明回退", section, "已回退内置规则");
    checkHas("turnkind：缺协议 id 仍按内置规则分类", section, "本轮类型（机器粗判）：验证型");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// PS-N3（2026-12-11）：train-turn-kind 写的是插件运行期消费物（seed JSONL / candidate / model）。
// 三处裸 writeText 的失败态是「半截 JSON 顶替正本」——消费方解析失败比没有文件更难查。
// 为什么现有断言没抓到：没有任何套件 spawn 过 train-turn-kind.mjs；policy 套件只对
// writeTextAtomic 注入写失败（单元面），CLI 这条链上没有反例。
// 红例（修前实测）：注入了「写一半就 ENOSPC」后，目标文件是 24 B 半截 JSON。
const TRAIN_FAULT_HOOK = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, resolve } from "node:path";
const dir = resolve(process.env.PS_FAULT_DIR ?? "");
const name = process.env.PS_FAULT_NAME ?? "";
const real = fs.writeFileSync;
fs.writeFileSync = (file, data, ...rest) => {
  const target = resolve(String(file));
  const base = basename(target);
  // 裸 writeText 写的是正本名；原子写先写「正本名.tmp-*」，两种都要命中。
  if (name !== "" && (base === name || base.startsWith(name + ".tmp-")) && target.startsWith(dir)) {
    real(file, String(data).slice(0, 24), ...rest);
    const error = new Error("ENOSPC: no space left on device");
    error.code = "ENOSPC";
    throw error;
  }
  return real(file, data, ...rest);
};
syncBuiltinESMExports();
`;

function wholeJsonl(text) {
  if (!text.endsWith("\n")) return false;
  return text
    .split("\n")
    .filter(Boolean)
    .every((line) => {
      try {
        JSON.parse(line);
        return true;
      } catch {
        return false;
      }
    });
}

function wholeJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** data 根 = root，trainer 的 MEMORY_DIR 就是 root/memory（lib/paths.mjs）。 */
function makeSeedRoot(label, rows) {
  const root = freshRoot(label);
  mkdirSync(join(root, "memory"), { recursive: true });
  writeFileSync(join(root, "memory", "turn-kind-seed.md"), ["# 种子", "", ...rows, ""].join("\n"), "utf8");
  return root;
}

function runTrainerWithFault(root, faultName) {
  const hook = join(root, "fault-hook.mjs");
  writeFileSync(hook, TRAIN_FAULT_HOOK, "utf8");
  // 副本不许拿真 profile 的数据根提示；DSH_MEMORY_DATA 是显式覆盖，优先于提示。
  const env = { ...process.env, DSH_MEMORY_DATA: root, PS_FAULT_DIR: root, PS_FAULT_NAME: faultName };
  delete env.DSH_PROFILE_DIR;
  return spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, join(PLUGIN, "train-turn-kind.mjs")], {
    env,
    encoding: "utf8",
    timeout: 120000,
  });
}

/** 目标文件要么不存在、要么是完整 JSON；内存目录里也不许留 .tmp-*。 */
function checkNoHalf(label, root, rel, accept) {
  const target = join(root, "memory", rel);
  const text = existsSync(target) ? readFileSync(target, "utf8") : null;
  const temp = readdirSync(join(root, "memory")).filter((name) => name.includes(".tmp-"));
  check(
    label,
    (text === null || accept(text)) && temp.length === 0,
    `文件=${text === null ? "无" : `${text.length}B ${text.slice(0, 40)}`} 残留=${temp.join("、") || "无"}`,
  );
}

async function testTrainAtomicWrites() {
  const cases = [
    ["seed JSONL", "turn-kind-seed.jsonl", ["| 1 | xyz | 验证型 | 验证型 | - |"], wholeJsonl],
    ["candidate", "turn-kind-model.candidate.json", ["| 1 | xyz | 验证型 | 验证型 | - |"], wholeJson],
    // rules 对 xyz/abc 全判 unknown（acc 0），模型 acc 1 → gate PASS，才会写 model。
    ["model", "turn-kind-model.json", ["| 1 | xyz | 验证型 | 验证型 | - |", "| 2 | abc | 验证型 | 验证型 | - |"], wholeJson],
  ];
  for (const [name, file, rows, accept] of cases) {
    const root = makeSeedRoot(`train-atomic-${name.replace(/\s+/g, "-")}`, rows);
    try {
      const result = runTrainerWithFault(root, file);
      checkNoHalf(`train-turn-kind：${name} 中途 IO 失败不留半截`, root, file, accept);
      // 不是恒过的旁证：失败必须走 atomic 的失败话术，目标名与 .tmp 都在话术里。
      check(
        `train-turn-kind：${name} 失败走 atomic 失败话术`,
        String(result.stderr ?? "").includes("原文件未动"),
        `exit=${result.status} ${String(result.stderr ?? "").trim().split("\n").slice(-2).join(" / ").slice(0, 200)}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

export const covers = ["organs/turn-kind.mjs", "lib/turn-kind.mjs", "lib/confirm.mjs", "train-turn-kind.mjs"];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "分类：审查→验证型",
      "分类：找 bug→验证型",
      "分类：选→决策型",
      "分类：写→产出型",
      "复合词不再判继续型",
      "行李到了不判继续型",
      "短句继续仍认",
      "分类：继续→继续",
      "分类：闲聊→发散型",
      "分类：审查优先于产出",
      "分类：评估→验证型",
      "分类：空→未判定",
      "分类：不行不是继续",
      "分类：不可以不是继续",
      "分类：行不行是问句",
      "分类：这不叫继续",
      "分类：也许可以再想想不算继续",
      "分类：那就继续仍是继续",
      "分类：不想写不是产出",
      "分类：别忘检查仍是验证型",
      "分类：别忘了检查仍是验证型",
      "分类：继续不继续是问句",
      "分类：priority 是主序（决策不被产出吃掉）",
      "分类：验证+决策同时成立→混合弃权",
      "标签：不确定/混合 与 接着上一回合 可映射",
      "英文关键词按词边界：preview 不算审查",
      "英文关键词按词边界：interview 不算审查",
      "英文关键词按词边界：review 仍认",
      "标签与协议 id 双向都认",
      "DEFAULT_RULES 每项 label 来自 kindLabel（单源）",
      "DEFAULT_RULES label 单源判据能红（自检）",
      "规则缺协议类型：回退内置规则并点明",
      "分类：kinds 含 null 回退默认规则",
      "分类：keywords 非数组不抛",
      "命令折叠：run 记下待完成命令",
      "命令折叠：done 成功落到本回合",
      "命令折叠：失败不落确认",
      "命令折叠：别的命令不认",
      "命令折叠：done 对不上 id 不认",
      "命令折叠：无关事件返回 null",
      "命令折叠：mixed 命令也被接受",
      "命令折叠：continuation 命令也被接受",
      "turnkind：observe 不抛错",
      "turnkind：分类进入内存",
      "turnkind：日志落盘",
      "turnkind：发散型纠正写入 divergence",
      "turnkind：继续型不进入纠正日志",
      "turnkind：纠正日志不留空 corrected",
      "turnkind：坏规则不拖垮系统提示",
      "turnkind：坏规则回退内置规则",
      "turnkind：缺协议 id 时状态行点明回退",
      "turnkind：缺协议 id 仍按内置规则分类",
      "train-turn-kind：seed JSONL 中途 IO 失败不留半截",
      "train-turn-kind：seed JSONL 失败走 atomic 失败话术",
      "train-turn-kind：candidate 中途 IO 失败不留半截",
      "train-turn-kind：candidate 失败走 atomic 失败话术",
      "train-turn-kind：model 中途 IO 失败不留半截",
      "train-turn-kind：model 失败走 atomic 失败话术",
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
    ["testTurnKind", testTurnKind],
    ["testConfirmFold", testConfirmFold],
    ["testTurnKindLog", testTurnKindLog],
    ["testTurnKindBadRules", testTurnKindBadRules],
    ["testTurnKindMissingIds", testTurnKindMissingIds],
    ["testTrainAtomicWrites", testTrainAtomicWrites],
  ]);
}