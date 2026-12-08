// covers 缺口报告：把 plugin 源文件和全部 suite 的 covers 并集对账。
// 用法：node 记忆系统\plugin\covers-gap.mjs [--strict]
// 非 strict 只列清单；strict 下未分类缺口 exit 1，过期豁免也警告。
// 2026-11-20 从 tests/ 挪到插件根：命令行脚本归根；它也是变异目标，不能留在 tests/。
import { readdirSync } from "./lib/fs-kernel.mjs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SUITES } from "./tests/suite-list.mjs";
import { posixPath } from "./lib/guard-path.mjs";

const PLUGIN = dirname(fileURLToPath(import.meta.url));
const STRICT = process.argv.includes("--strict");

const SKIP_DIRS = new Set(["tests", "backups", "data", "node_modules", ".git", "tmp", "locale"]);
const EXEMPT = new Map([
  ["backup.mjs", "backup-selftest"],
  ["lib/backup.mjs", "backup-selftest"],
  ["covers-gap.mjs", "覆盖检查工具；由 guards 的「源文件都有 suite 或豁免」经 CLI 覆盖"],
  ["code-overview.mjs", "生成工具；重生成时 diff 核对"],
  ["sync-docs.mjs", "文档同步；由 guards 的「文档漂移时 sync-docs 报出漂移」经 CLI 覆盖"],
  ["release.mjs", "发版 CLI；判定在 lib/release.mjs，发版时实跑"],
  ["lib/doc-sync.mjs", "同上：CLI 是薄壳，判定逻辑由 guards 的文档同步断言经 CLI 覆盖"],
  ["lib/suite-names.mjs", "套件名单数据；doc-sync 与 tests/suite-list.mjs 共用，文档 auto:suites 由它生成"],
  ["migrate.mjs", "一次性迁移脚本；执行前 dry-run 对账"],
  ["check-injection.mjs", "诊断工具；无契约断言"],
  ["graph-report.mjs", "分析工具；无契约断言"],
  ["graph-stats.mjs", "分析工具；无契约断言"],
  ["train-turn-kind.mjs", "训练工具；无契约断言"],
  ["tables.mjs", "金丝雀清单的写盘 CLI（self-check）；判定在 lib，CLI 是薄壳"],
  ["lib/paths.mjs", "路径常量；由使用方间接覆盖"],
  ["lib/stamp.mjs", "时间戳工具；由 diary-selftest 间接覆盖"],
  ["lib/turn-kind-features.mjs", "训练特征；由 train-turn-kind 使用，无契约断言"],
  ["immunity/snapshot.mjs", "快照 CLI 胶水；由备份/重载守卫的行为间接覆盖"],
  ["lib/fs-kernel.mjs", "node:fs 唯一进口层（批 2a）；不承载决定，由 text-io/atomic 的使用方间接覆盖"],
  ["lib/cli-params.mjs", "CLI 参数表唯一实现；由 release/changelog/sync-docs 的 CLI 断言经调用方覆盖"],
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
      continue;
    }
    if (!/\.(?:mjs|js)$/.test(entry.name)) continue;
    if (entry.name.includes(".bak")) continue;
    out.push(posixPath(relative(PLUGIN, join(dir, entry.name))));
  }
  return out;
}

const sources = walk(PLUGIN).sort();
const covered = new Set();
for (const suite of SUITES) {
  const covers = Array.isArray(suite.module.covers) ? suite.module.covers : [];
  // 2026-12-04 已核「covers: "*" 是真通配」不成立：这里显式跳过 "*"，一个文件都不覆盖；
  // 所以「新文件必须进某套件 covers」没有被架空（mutate-check 也不再回退 covers）。
  for (const entry of covers) if (entry !== "*") covered.add(entry);
}

const uncovered = sources.filter((file) => !covered.has(file));
const gaps = [];
const exempt = [];
const stale = [];
for (const file of uncovered) {
  if (EXEMPT.has(file)) exempt.push([file, EXEMPT.get(file)]);
  else gaps.push(file);
}
for (const [file, reason] of EXEMPT) {
  if (!uncovered.includes(file)) stale.push([file, reason]);
}

console.log("covers 缺口报告\n");
console.log(`源文件 ${sources.length}；covers 覆盖 ${covered.size}；缺口 ${uncovered.length}\n`);
for (const [file, reason] of exempt) console.log(`  [豁免] ${file.padEnd(32)} ${reason}`);
for (const file of gaps) console.log(`  [缺口] ${file.padEnd(32)} 未分类——补 suite 或写进 EXEMPT`);
if (stale.length > 0) {
  console.log("");
  for (const [file, reason] of stale) console.log(`  [过期豁免] ${file}：${reason}`);
}
if (STRICT && gaps.length > 0) {
  console.log(`\nstrict：${gaps.length} 个源文件没有 suite，也没有豁免。`);
  process.exitCode = 1;
}
