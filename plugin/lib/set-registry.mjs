// 集合与检查器的读者登记（2026-12-02）：两类「白名单只活在纸上」的静态检查。
//
// 背景：审计发现 `validateGraph` 在生产代码里没有调用者，只有测试在调；`NODE_KINDS` /
// `STATUSES` / `LINK_TYPES` / `ID_FORMAT` 一度都定义好了而加载端与写出端不读它们（2026-12-02 已接线）。
// 「有测试」制造了「已接线」的错觉——没有任何信号会红。
//
// 这里不建表（表会漂），直接扫 import：
//   ① 每个集合文件的出口必须至少被一个生产文件 import（不是测试、不是备份副本）；
//   ② 每个名字里带 check/validate 的模块，必须要么被生产文件 import，要么自带 CLI（读 process.argv）。
//
// 零状态、零生成物、纯静态：跑一次几百毫秒，放在 guards 套件里。
import { readdirSync, statSync } from "./fs-kernel.mjs";
import { join, posix } from "node:path";
import { readText } from "./text-io.mjs";
import { RUNTIME_DIRS } from "./layers.mjs";

/** 闭集定义文件：它们存在的意义就是被别处读。 */
export const SET_FILES = ["lib/node-tables.mjs", "lib/links.mjs"];

/**
 * 生产目录：读者只可能出现在这些位置（tests/ 与 backups/ 一律不算）。
 * 目录清单来自 lib/layers.mjs 的 RUNTIME_DIRS（2026-12-10 / E-02）：这里只是别名。
 * 导出是为了让「集合相等」能被断言，不是为了给别处当第二份清单用。
 */
export const PRODUCTION_DIRS = RUNTIME_DIRS;

const CHECKER_RE = /(^|\/)[^/]*(?:check|validate)[^/]*\.mjs$/i;

function walk(dir, rel = "") {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const next = rel === "" ? entry.name : posix.join(rel, entry.name);
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "backups" || entry.name === "node_modules") continue;
      out.push(...walk(full, next));
    } else if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) {
      out.push(next);
    }
  }
  return out;
}

/** 生产源文件清单（相对 posix 路径）。 */
export function productionFiles(pluginDir) {
  const files = [];
  for (const dir of PRODUCTION_DIRS) files.push(...walk(join(pluginDir, dir), dir));
  // 根目录的入口与 CLI 也算生产：它们 import 集合是合法的。
  for (const name of readdirSync(pluginDir)) {
    if (!/\.(mjs|js)$/.test(name)) continue;
    if (name.startsWith(".")) continue;
    files.push(name);
  }
  return files.sort();
}

/** 哪些生产文件 import 了 targetRel（按每个文件的真实相对路径算，同目录的 ./x 也要认）。 */
export function importersOf(pluginDir, targetRel, files = productionFiles(pluginDir)) {
  const out = [];
  for (const rel of files) {
    if (rel === targetRel) continue;
    let text;
    try {
      text = readText(join(pluginDir, rel));
    } catch {
      continue;
    }
    // 从 importer 所在目录到 target 的规范相对路径；附带无 "./" 前缀与裸文件名两种写法。
    const base = posix.relative(posix.dirname(rel), targetRel);
    const candidates = new Set([base, `./${base}`, targetRel, `./${targetRel}`]);
    const bare = base.split("/").pop();
    if (bare) candidates.add(bare);
    if ([...candidates].some((needle) => text.includes(`"${needle}"`) || text.includes(`'${needle}'`))) {
      out.push(rel);
    }
  }
  return out;
}

/** 返回问题清单；空数组=通过。 */
export function registryProblems(pluginDir) {
  const problems = [];
  const files = productionFiles(pluginDir);
  for (const setFile of SET_FILES) {
    const readers = importersOf(pluginDir, setFile, files);
    if (readers.length === 0) {
      problems.push(`集合文件 ${setFile} 没有任何生产读者（测试 import 不算）——白名单只活在纸上`);
    }
  }
  for (const rel of files) {
    if (!CHECKER_RE.test(rel)) continue;
    const readers = importersOf(pluginDir, rel, files);
    if (readers.length > 0) continue;
    let text = "";
    try {
      text = readText(join(pluginDir, rel));
    } catch {
      continue;
    }
    // 自带 CLI（读 argv）的检查器算接线：它可以被人手动跑。
    if (text.includes("process.argv")) continue;
    problems.push(`孤儿检查器 ${rel}：没有生产读者，也没有 CLI——只被测试调用不算`);
  }
  return problems;
}
