#!/usr/bin/env node
// 变更记录的写入 CLI：插在「主表到此为止」标记之前，拒倒序、拒重复版本。
//   node changelog.mjs --check
//   node changelog.mjs --version 2.5.0 --notes "一句话" [--date 2026-11-21]
// 逻辑在 lib/changelog.mjs——guards 用的是同一份，所以规则不会两边各写一遍。
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileSha, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { readText } from "./lib/text-io.mjs";
import { checkLog, insertRow } from "./lib/changelog.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PATH = join(HERE, "..", "变更记录.md");
const argv = process.argv.slice(2);
const value = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const raw = readText(PATH);
const rawSha = fileSha(PATH); // 读入前的 sha：写之前比一次（另一个会话可能刚追加过）

if (argv.includes("--check")) {
  const state = checkLog(raw);
  const problems = [];
  if (state.marks !== 1) problems.push(`主表标记 ${state.marks} 个（应 1）`);
  if (!state.markerBeforeAppendix) problems.push("标记不在附录之前");
  if (state.late.length > 0) problems.push(`标记之后还有日期行：${state.late.length} 行`);
  if (state.outOfOrder.length > 0) problems.push(`日期倒挂：${state.outOfOrder.slice(0, 3).join("；")}`);
  if (state.badRows.length > 0) problems.push(`表格坏了：${state.badRows.slice(0, 3).join("；")}`);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(2);
  }
  console.log("一致：标记唯一、位置对、日期不减。");
  process.exit(0);
}

const version = value("--version");
const notes = value("--notes");
const date = value("--date") ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
if (!version || !notes) {
  console.error('用法：node changelog.mjs --version 2.5.0 --notes "一句话" [--date 2026-11-21]');
  process.exit(2);
}

try {
  const next = insertRow(raw, { date, version, notes });
  writeTextAtomicChecked(PATH, next, rawSha, {
    bakPath: join(HERE, "backups", "atomic", "变更记录.md.bak"),
  });
  console.log(`已加一行：| ${date} | ${version} | … |（在标记之前）`);
} catch (error) {
  console.error(`没写：${error.message}`);
  process.exit(2);
}
