// 运行实例与磁盘代码的对照。改了插件代码却没重载时，旧实例的行为看起来像 bug
// （2026-11-15 真踩过：`memory_cite` 仍被计入工具步，而磁盘代码早已排除它）。
// 只读 mtime，不读内容；调用方给 pluginDir 与本实例的加载时间。
//
// 只扫运行时：index.js 的 import 闭包（runtimeFiles）。按目录扫会把 CLI/测试专用
// 文件（如 lib/doc-policy.mjs）也算成运行时改动，加载后一直提示「未重载」
// （2026-11-21 修；gate 的 needsReload 是同一类误报，一起改了）。
// 闭包贵在读全部源文件：index.js 在加载时算一次、经 runtime 传进来；
// 省略时现算（测试与小目录用），别在每步都调。

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIRS } from "./layers.mjs";
import { runtimeFiles } from "./change-set.mjs";
import { PATCH_FILE } from "./paths.mjs";
import { readText } from "./text-io.mjs";

const CODE_EXT = [".js", ".mjs"];
const ROOT_FILES = ["index.js"];

const touch = (path) => {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.mtimeMs : 0;
  } catch {
    return 0; // 不存在的入口/目录跳过；这只是提示，不是校验。
  }
};

/** 闭包建不出来时的兜底：旧的按目录扫（会多报，但不会漏报）。 */
function legacyNewest(pluginDir) {
  let newest = 0;
  for (const name of ROOT_FILES) newest = Math.max(newest, touch(join(pluginDir, name)));
  for (const dir of RUNTIME_DIRS) {
    const abs = join(pluginDir, dir);
    let names;
    try {
      names = readdirSync(abs);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!CODE_EXT.some((ext) => name.endsWith(ext))) continue;
      newest = Math.max(newest, touch(join(abs, name)));
    }
  }
  return newest;
}

/**
 * 代码树里最新的 mtime（毫秒）。
 * files：运行期文件列表（index.js 的 import 闭包）；null = 建图失败，退回按目录扫。
 * 省略时现算——热路径（状态行）必须由调用方传。
 */
export function newestCodeMtime(pluginDir, files) {
  let list = files;
  if (list === null) return legacyNewest(pluginDir);
  if (list === undefined) {
    try {
      list = [...runtimeFiles(pluginDir)];
    } catch {
      return legacyNewest(pluginDir);
    }
  }
  let newest = 0;
  for (const rel of list) newest = Math.max(newest, touch(join(pluginDir, rel)));
  return newest;
}

/** package.json 的版本；读不到给空串（不把「读不到」报成「版本不同」）。 */
export function pluginVersion(pluginDir) {
  try {
    return String(JSON.parse(readText(join(pluginDir, "package.json"))).version ?? "");
  } catch {
    return "";
  }
}

/** 磁盘代码比本实例新时给一行警告；否则空串。2 秒容差吸收同一批写入的时间差。 */
export function staleCodeLine({ pluginDir, loadedAt, runtime, instanceVersion = "" }) {
  // 2026-12-05（6.3）：版本也要对——mtime 判据有个反向：回滚重跑 apply 刷新了 loadedAt，
  // 会把「磁盘比实例新」抹掉。版本不同就一律告警。
  const disk = pluginVersion(pluginDir);
  if (disk !== "" && instanceVersion !== "" && disk !== instanceVersion) {
    return `⚠ 插件代码未重载：磁盘版本 v${disk}，本实例 v${instanceVersion}——改一次 profiles/desktop/${PATCH_FILE} 的注释即可触发重组合。`;
  }
  if (!Number.isFinite(loadedAt)) return "";
  const newest = newestCodeMtime(pluginDir, runtime);
  if (!(newest > loadedAt + 2000)) return "";
  return (
    `⚠ 插件代码未重载：磁盘代码比本实例新——改一次 profiles/desktop/${PATCH_FILE} 的注释即可触发重组合。`
  );
}
