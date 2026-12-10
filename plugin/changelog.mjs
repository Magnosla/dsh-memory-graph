#!/usr/bin/env node
// 变更记录的写入 CLI：插在「主表到此为止」标记之前，拒倒序、拒重复版本。
//   node changelog.mjs --check
//   node changelog.mjs --version 2.5.0 --notes "一句话" [--date 2026-11-21]
// 逻辑在 lib/changelog.mjs（标记之前、日期不减、拒重复版本）。
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readChecked, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { checkLog, insertRow, localTodayDate } from "./lib/changelog.mjs";
import { parseParams } from "./lib/cli-params.mjs";
import { changelogName, changelogPath } from "./lib/paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PATH = changelogPath();
const argv = process.argv.slice(2);
// 2026-12-08（P2）：原先的 value() 不查缺值——`--notes --date 2026-12-09` 会把 `--date` 写进正文、
// 真正的说明静默丢失。参数表收进 lib/cli-params.mjs，与 release / sync-docs 同一份。
// 2026-12-10（批 2 / M-10）：`--check` 也并进 flags——原先在 parseParams 之外单独判断过它；
// 现在与 sync-docs.mjs 同形（布尔开关走 flags），调用方不再手写参数扫描。
const USAGE = 'node changelog.mjs [--check] --version X.Y.Z --notes "一句话" [--date 2026-12-01]';
const params = parseParams(argv, {
  known: new Set(["--check", "--version", "--notes", "--date"]),
  flags: new Set(["--check"]),
  usage: USAGE,
});
const CHECK = params.get("--check") === true;
// 2026-12-08（P1）：sha 与文本来自同一次读；读不到就明确报错，不拿空串往下写。
const checked = readChecked(PATH);
if (checked.missing) {
  console.error(`没写：变更记录不存在（${PATH}）。`);
  process.exit(2);
}
const raw = checked.text;
const rawSha = checked.sha;

if (CHECK) {
  const state = checkLog(raw);
  const problems = [];
  if (state.marks !== 1) problems.push(`主表标记 ${state.marks} 个（应 1）`);
  if (!state.markerBeforeAppendix) problems.push("标记不在附录之前");
  if (state.late.length > 0) problems.push(`标记之后还有日期行：${state.late.length} 行`);
  if (state.outOfOrder.length > 0) problems.push(`日期倒挂：${state.outOfOrder.slice(0, 3).join("；")}`);
  if (state.badDates.length > 0) problems.push(`日期不是真实日历日：${state.badDates.slice(0, 3).join("；")}`);
  if (state.badRows.length > 0) problems.push(`表格坏了：${state.badRows.slice(0, 3).join("；")}`);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(2);
  }
  console.log("一致：标记唯一、位置对、日期不减、日期都是真实日历日。");
  process.exit(0);
}

const version = params.get("--version");
const notes = params.get("--notes");
const date = params.get("--date") ?? localTodayDate();

try {
  const next = insertRow(raw, { date, version, notes });
  writeTextAtomicChecked(PATH, next, rawSha, {
    bakPath: join(HERE, "backups", "atomic", changelogName() + ".bak"),
  });
  console.log(`已加一行：| ${date} | ${version} | … |（在标记之前）`);
} catch (error) {
  console.error(`没写：${error.message}`);
  process.exit(2);
}
