// covers 缺口报告：源文件的「有覆盖」= 三源任一。
//   ① 某套件 covers 声明；② tests/spawn-read.json 登记（spawn 目标 / read 数据文件）；
//   ③ tests/untested.json 登记（接受未测，每条写 why）。
// 三源都无 → 缺口（strict exit 1）。
// untested 双向：登记的文件必须真实存在；已不再「未覆盖」（被 covers/spawn 收走）的旧登记 → 过期，strict 红。
// 用法：node covers-gap.mjs [--strict]
import { readdirSync, readFileSync, existsSync } from "./lib/fs-kernel.mjs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SUITES } from "./tests/suite-list.mjs";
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

const spawnRead = readJson("tests/spawn-read.json");
const spawnFiles = new Set((spawnRead.entries ?? []).map((entry) => entry.file));
const untested = readJson("tests/untested.json");
const untestedMap = new Map((untested.entries ?? []).map((entry) => [entry.file, entry.why]));
// extern：非运行期入口（浏览器侧/宿主数据/文档），不参与缺口，但必须真实存在，且不得与 untested 两边都记。
const extern = new Map((untested.extern ?? []).map((entry) => [entry.file, entry.why]));
const externProblems = [];
for (const [file, why] of extern) {
  const rel = file.startsWith("../") ? join(PLUGIN, file) : join(PLUGIN, file);
  if (!existsSync(rel)) externProblems.push(`${file}：extern 登记的文件不存在（${why}）`);
  if (untestedMap.has(file)) externProblems.push(`${file}：同一文件既在 entries 又在 extern（两边都记）`);
}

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
console.log(`源文件 ${sources.length}；covers 覆盖 ${covered.size}；spawn/read ${spawnFiles.size}；untested ${untestedMap.size}；extern ${extern.size}；缺口 ${gaps.length}\n`);
for (const [file, why] of untestedMap) console.log(`  [untested] ${file.padEnd(32)} ${why}`);
for (const [file, why] of extern) console.log(`  [extern] ${file.padEnd(32)} ${why}`);
for (const file of gaps) console.log(`  [缺口] ${file.padEnd(32)} 未分类——补 suite covers 或登记 spawn/read/untested`);
for (const [file, why] of staleUntested) console.log(`  [过期 untested] ${file}：${why}`);
for (const problem of externProblems) console.log(`  [extern 问题] ${problem}`);
if (STRICT && (gaps.length > 0 || staleUntested.length > 0 || missingSpawnTargets.length > 0 || externProblems.length > 0)) {
  console.log(`\nstrict：缺口 ${gaps.length}；过期 untested ${staleUntested.length}；坏 spawn 声明 ${missingSpawnTargets.length}；extern 问题 ${externProblems.length}。`);
  process.exitCode = 1;
}
