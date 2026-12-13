// covers 缺口报告：源文件的「有覆盖」= 三源任一。
//   ① 某套件 covers 声明；② immunity/tables/spawn-read.json 登记（spawn 目标 / read 数据文件）；
//   ③ immunity/exemptions/untested.json 登记（接受未测，每条写 why）。
// 三源都无 → 缺口（strict exit 1）。
// untested 双向：登记的文件必须真实存在；已不再「未覆盖」（被 covers/spawn 收走）的旧登记 → 过期，strict 红。
// 用法：node covers-gap.mjs [--strict]
import { readdirSync, readFileSync, existsSync } from "./lib/fs-kernel.mjs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SUITES } from "./tests/suite-list.mjs";
import { spawnReadDrift } from "./tests/spawn-read-scan.mjs";
import { checkUntestedEntries } from "./tests/exemption-face.mjs";
import { posixPath } from "./lib/guard-path.mjs";
import { enforceCli } from "./lib/cli-args.mjs";

const PLUGIN = dirname(fileURLToPath(import.meta.url));
const COVERS_SPEC = {
  flags: [{ name: "strict", type: "boolean" }],
  positionals: [{ name: "rest", rest: true }],
};
const CLI = enforceCli(process.argv.slice(2), COVERS_SPEC);
const STRICT = CLI.values.strict === true;

const SKIP_DIRS = new Set(["tests", "backups", "data", "node_modules", ".git", "tmp", "locale"]);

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

function readJson(rel) {
  const path = join(PLUGIN, rel);
  if (!existsSync(path)) throw new Error(`${rel} 不存在（三源判据要求它存在）`);
  return JSON.parse(readFileSync(path, "utf8"));
}

const sources = walk(PLUGIN).sort();
const covered = new Set();
for (const suite of SUITES) {
  const covers = Array.isArray(suite.module.covers) ? suite.module.covers : [];
  // covers:"*" 不是真通配：显式跳过后，新文件必须进某套件 covers。
  for (const entry of covers) if (entry !== "*") covered.add(entry);
}

const spawnRead = readJson("immunity/tables/spawn-read.json");
const spawnEntries = Array.isArray(spawnRead.entries) ? spawnRead.entries : [];
const spawnFiles = new Set(spawnEntries.map((entry) => entry.file));
// 反向/过期：条目登记了 spawn 或 read，但 by 源码已不再出现目标文件名 → 覆盖面被高估。
// read 的数据文件盘上没有、读点仍在（graph.json 等运行期生成）不算过期，单独报告。
const spawnByFiles = [...new Set(spawnEntries.flatMap((entry) => (Array.isArray(entry.by) ? entry.by : [])))];
const spawnBySources = spawnByFiles
  .filter((rel) => existsSync(join(PLUGIN, rel)))
  .map((rel) => ({ file: rel, source: readFileSync(join(PLUGIN, rel), "utf8") }));
const spawnDrift = spawnReadDrift({
  entries: spawnEntries,
  sources: spawnBySources,
  exists: (rel) => existsSync(join(PLUGIN, rel)),
});
const untested = readJson("immunity/exemptions/untested.json");
const untestedMap = new Map((untested.entries ?? []).map((entry) => [entry.file, entry.why]));
// 2026-12-13（批6a）：untested 的形状（file/why/kind 三档）走豁免面的共享校验器——covers-gap 与套件调的是同一个函数。
// 2026-12-13（批4b）：extern 子表已删。它对任何判定面都没有效果——文档在插件树外、
// locale 被 SKIP_DIRS 跳过、changed 面对 .md/locale 有硬编码放行；留着只像"有判据"。
const untestedProblems = checkUntestedEntries({
  entries: untested.entries ?? [],
  exists: (rel) => existsSync(join(PLUGIN, rel)) || existsSync(join(PLUGIN, "tests", rel)),
});

const uncovered = sources.filter((file) => !covered.has(file) && !spawnFiles.has(file) && !untestedMap.has(file));
const gaps = uncovered;
const staleUntested = [];
for (const [file, why] of untestedMap) {
  const existsInTree = existsSync(join(PLUGIN, file)) || existsSync(join(PLUGIN, "tests", file));
  if (!existsInTree) {
    staleUntested.push([file, `登记的文件不存在（${why}）`]);
    continue;
  }
  if (covered.has(file) || spawnFiles.has(file)) staleUntested.push([file, `已被 covers 或 spawn/read 覆盖，登记该删（${why}）`]);
}
const missingSpawnTargets = [...spawnFiles].filter((file) => {
  if (!file.endsWith(".mjs")) return false;
  return !(existsSync(join(PLUGIN, file)) || existsSync(join(PLUGIN, "tests", file)));
});

console.log("covers 缺口报告\n");
console.log(`源文件 ${sources.length}；covers 覆盖 ${covered.size}；spawn/read ${spawnFiles.size}；untested ${untestedMap.size}；缺口 ${gaps.length}\n`);
for (const [file, why] of untestedMap) console.log(`  [untested] ${file.padEnd(32)} ${why}`);
for (const file of gaps) console.log(`  [缺口] ${file.padEnd(32)} 未分类——补 suite covers 或登记 spawn/read/untested`);
for (const [file, why] of staleUntested) console.log(`  [过期 untested] ${file}：${why}`);
for (const { file, why } of spawnDrift.stale) console.log(`  [过期 spawn/read] ${file}：${why}——下一步：恢复调用点或删登记`);
for (const { file, by } of spawnDrift.missingBy) console.log(`  [坏 spawn/read by] ${file}：by 源码 ${by} 不存在`);
for (const file of missingSpawnTargets) console.log(`  [坏 spawn 声明] ${file}：spawn 目标不在盘上`);
for (const { file } of spawnDrift.runtimeData) console.log(`  [运行期数据] ${file}：盘上暂无，读点仍在（不算过期）`);
for (const problem of untestedProblems) console.log(`  [untested 形状] ${problem}`);
if (
  STRICT &&
  (gaps.length > 0 ||
    staleUntested.length > 0 ||
    spawnDrift.stale.length > 0 ||
    spawnDrift.missingBy.length > 0 ||
    missingSpawnTargets.length > 0 ||
    untestedProblems.length > 0)
) {
  console.log(
    `\nstrict：缺口 ${gaps.length}；过期 untested ${staleUntested.length}；过期 spawn/read ${spawnDrift.stale.length}；坏 by ${spawnDrift.missingBy.length}；坏 spawn 声明 ${missingSpawnTargets.length}；untested 形状 ${untestedProblems.length}。`,
  );
  process.exitCode = 1;
}
