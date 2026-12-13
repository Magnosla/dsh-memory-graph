// 聚合入口：全量跑所有套件。--list 列套件；--only=<name> 只跑一套；--changed=<file> 选覆盖该文件的套件。
import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, setShowOk, tally } from "./harness.mjs";
import { SUITES } from "./suite-list.mjs";
import { duplicateCheckNames } from "../lib/check-names.mjs";
import { summarizeSuites } from "../lib/verify/report.mjs";
import { posixPath } from "../lib/guard-path.mjs";
import { stableTreeHash } from "../lib/change-set.mjs";

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 自指保护（2026-11-22）：套件里会起 mutate-check 子进程；它缺 --baseline 时想自己跑一轮
// selftest，而这一轮 selftest 又会回到同一个套件——实测无限递归挂死。这个标记让子进程知道
// 自己已经在 selftest 里，缺基线就报错而不是再跑一轮。
process.env.DSH_INSIDE_SELFTEST = "1";

function coversOf(suite) {
  const covers = suite.module.covers;
  return Array.isArray(covers) ? covers : [];
}

function validateCovers() {
  const errors = [];
  for (const suite of SUITES) {
    const covers = suite.module.covers;
    if (!Array.isArray(covers) || covers.length === 0) {
      errors.push(`${suite.name}: covers 必须是非空数组`);
      continue;
    }
    const seen = new Set();
    for (const entry of covers) {
      if (typeof entry !== "string" || entry.trim() === "") {
        errors.push(`${suite.name}: covers 含非字符串/空项`);
        continue;
      }
      if (entry !== "*" && seen.has(entry)) errors.push(`${suite.name}: covers 重复 ${entry}`);
      seen.add(entry);
      if (entry !== "*" && !existsSync(resolve(PLUGIN, entry))) {
        errors.push(`${suite.name}: covers 路径不存在 ${entry}`);
      }
    }
  }
  if (errors.length > 0) {
    console.error(`covers 校验失败：\n${errors.join("\n")}`);
    process.exit(2);
  }
}

validateCovers();

// 断言名唯一（2026-12-02）：catalog 按名字把变异的 expect 映射到套件，同名时后写覆盖前写，
// 相关变异的"期望红哪条"就静默落到后一个套件（真出过一次：重载守卫那条在 protection 与 policy 各一份）。
// 在跑之前静态扫一遍：字面量名字重复即红。已知边界——模板拼出来的名字（含 ${）静态看不见，跳过。
function validateCheckNames() {
  // 2026-12-12：字面量扫描抽到 lib/check-names.mjs（gate 的 expect 名核对共用同一份，避免选跑假红）。
  const duplicates = duplicateCheckNames(PLUGIN);
  if (duplicates.length > 0) {
    console.error(`断言名校验失败：\n${duplicates.map((item) => `断言重名「${item.name}」：${item.at} 与 ${item.file}`).join("\n")}`);
    process.exit(2);
  }
}

validateCheckNames();

const args = process.argv.slice(2);
// 默认只回显失败与汇总；--verbose 才逐条打印通过项（gate 的基线由 verify 带 --verbose 保完整）。
setShowOk(args.includes("--verbose"));
if (args.includes("--list")) {
  for (const suite of SUITES) console.log(`${suite.name}\t${coversOf(suite).join(", ")}`);
  process.exit(0);
}

const onlyArg = args.find((arg) => arg.startsWith("--only="));
const changedArg = args.find((arg) => arg.startsWith("--changed="));
const blockArg = args.find((arg) => arg.startsWith("--block="));
// 结构化双写（2026-11-22 批 3）：文本输出不变，同一批结果另存 JSON 供 verify 归因。
const jsonArg = args.find((arg) => arg.startsWith("--json="));
if (onlyArg !== undefined && changedArg !== undefined) {
  console.error("--only 与 --changed 不能同时用");
  process.exit(2);
}

let selected = SUITES;
if (onlyArg !== undefined) {
  // 2026-12-12：--only 支持逗号分隔（套件选择器一次给多个），按名字集合过滤、保持出现顺序去重；
  // 未知名一次列全，不再把 "gate,guards" 当成一个未知套件。
  const names = [...new Set(onlyArg.slice("--only=".length).split(",").map((name) => name.trim()).filter(Boolean))];
  const known = new Map(SUITES.map((suite) => [suite.name, suite]));
  const unknown = names.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    console.error(`未知套件：${unknown.join("、")}（--list 看清单）`);
    process.exit(2);
  }
  selected = names.map((name) => known.get(name));
} else if (changedArg !== undefined) {
  const changed = posixPath(changedArg.slice("--changed=".length));
  if (changed === "diary.mjs") {
    console.error("提示：diary.mjs 由 diary-selftest/diary-mutate 覆盖；主套件不测它。");
  }
  // lib/ 与 index.js 是共享入口：不知道谁依赖它时，全跑比漏跑安全。
  const shared = changed.startsWith("lib/") || changed === "index.js";
  selected = shared
    ? SUITES
    : SUITES.filter((suite) => {
        const covers = coversOf(suite);
        return (
          covers.includes("*") ||
          covers.some((entry) => entry === changed || entry.endsWith(`/${changed}`) || changed.endsWith(`/${entry}`))
        );
      });
  if (selected.length === 0) {
    console.error(`没有 suite 覆盖：${changed}（跑全量）`);
    selected = SUITES;
  }
}

if (blockArg !== undefined) {
  if (onlyArg === undefined || selected.length !== 1) {
    console.error("--block 只能与单个 --only 同用");
    process.exit(2);
  }
  const blockName = blockArg.slice("--block=".length);
  const blocks = Array.isArray(selected[0].module.blocks) ? selected[0].module.blocks : [];
  if (!blocks.some((block) => block.name === blockName)) {
    console.error(`未知块：${selected[0].name}/${blockName}`);
    process.exit(2);
  }
}

const runs = [];
// 2026-12-07：测试期间有人改运行期文件 → 这次结果作废。以前的表现是子进程撞上临时文件消失
// 而 CRASH，或者 mtime/文件集断言随机红——两种都读不出「是并发改动，不是代码坏」。
const treeBefore = stableTreeHash(PLUGIN);
for (const suite of selected) {
  console.log(`\n== ${suite.name}`);
  const beforePassed = tally.passed;
  const beforeFailure = tally.failures.length;
  const beforeNames = tally.produced.length;
  let crashed = false;
  const startedAt = Date.now();
  try {
    if (Array.isArray(suite.module.blocks) && suite.module.blocks.length > 0) {
      const blockName = blockArg === undefined ? null : blockArg.slice("--block=".length);
      if (blockName !== null) {
        const block = suite.module.blocks.find((item) => item.name === blockName);
        await block.run();
      } else {
        for (const block of suite.module.blocks) {
          const beforeProduced = tally.produced.length;
          await block.run();
          const actual = tally.produced.slice(beforeProduced);
          const declared = Array.isArray(block.asserts) ? block.asserts : [];
          const same =
            actual.length === declared.length &&
            actual.every((name) => declared.includes(name)) &&
            declared.every((name) => actual.includes(name));
          const extra = actual.filter((name) => !declared.includes(name));
          const missing = declared.filter((name) => !actual.includes(name));
          check(
            `块声明与实际断言一致：${suite.name}/${block.name}`,
            same,
            same ? "" : `实际 ${actual.length} 条 / 声明 ${declared.length} 条；实际多：${extra.slice(0, 3).join("、") || "无"}；声明多：${missing.slice(0, 3).join("、") || "无"}`,
          );
        }
      }
    } else {
      await suite.module.run();
    }
  } catch (error) {
    crashed = true;
    tally.failures.push(`${suite.name} 崩溃：${error?.message ?? error}`);
    console.log(`  CRASH ${error?.message ?? error}`);
  }
  // 块总账（2026-12-13）：整套件跑完后，实际产出的断言名集合必须等于该套件 blocks 的并集。
  // 块声明对拍只覆盖「块内」，这条抓「prologue 发了断言 / 有断言不在任何块里」。
  if (blockArg === undefined && !crashed && Array.isArray(suite.module.blocks) && suite.module.blocks.length > 0) {
    const actual = [...new Set(tally.produced.slice(beforeNames).filter((name) => !String(name).startsWith("块声明与实际断言一致：")))];
    const declared = [...new Set(suite.module.blocks.flatMap((block) => (Array.isArray(block.asserts) ? block.asserts : [])))];
    const extra = actual.filter((name) => !declared.includes(name));
    const missing = declared.filter((name) => !actual.includes(name));
    if (extra.length > 0 || missing.length > 0) {
      const message = `块总账：${suite.name} 实际 ${actual.length} 名 / 声明 ${declared.length} 名（多：${extra.slice(0, 3).join("、") || "无"} 少：${missing.slice(0, 3).join("、") || "无"}）`;
      tally.failures.push(message);
      console.log(`  FAIL  ${message}`);
    }
  }
  runs.push({ name: suite.name, passed: tally.passed - beforePassed, failures: tally.failures.slice(beforeFailure), crashed, ms: Date.now() - startedAt });
  // 2026-12-02（M-10②）：每跑完一套就落一次 JSON。进程级崩溃时 verify 至少还拿得到已跑的那部分，
  // 而不是「整批结果丢失 → exit 2」与「断言红」混成不可区分。
  if (jsonArg !== undefined) {
    writeFileSync(jsonArg.slice("--json=".length), `${JSON.stringify(summarizeSuites(runs))}\n`, "utf8");
  }
}

const treeAfter = stableTreeHash(PLUGIN);
if (treeBefore !== treeAfter) {
  const message =
    "运行期文件在测试期间被改（stableTreeHash 变了），本次结果作废——等改动停下后重跑一次";
  console.log(`\n!! ${message}`);
  tally.failures.push(message);
  runs.push({ name: "harness", passed: 0, failures: [message], crashed: false, ms: 0 });
}

const skippedNote = tally.skipped.length > 0 ? `，跳过 ${tally.skipped.length} 项` : "";
console.log(`\n通过 ${tally.passed} 项，失败 ${tally.failures.length} 项${skippedNote}`);
if (jsonArg !== undefined) {
  writeFileSync(jsonArg.slice("--json=".length), `${JSON.stringify(summarizeSuites(runs))}\n`, "utf8");
}
if (tally.failures.length > 0) {
  for (const item of tally.failures) console.log(`  - ${item}`);
  process.exitCode = 1;
}
