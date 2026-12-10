// 运行实例与磁盘代码的对照。改了插件代码却没重载时，旧实例的行为看起来像 bug
// （2026-11-15 真踩过：`memory_cite` 仍被计入工具步，而磁盘代码早已排除它）。
// 只读 mtime，不读内容；调用方给 pluginDir 与本实例的加载时间。
//
// 只扫运行时：index.js 的 import 闭包（runtimeFiles）。按目录扫会把 CLI/测试专用
// 文件（如 lib/doc-policy.mjs）也算成运行时改动，加载后一直提示「未重载」
// （2026-11-21 修；gate 的 needsReload 是同一类误报，一起改了）。
// 闭包贵在读全部源文件：index.js 在加载时算一次、经 runtime 传进来；
// 省略时现算（测试与小目录用），别在每步都调。

import { readdirSync, statSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { RUNTIME_DIRS } from "./layers.mjs";
import { runtimeFiles } from "./change-set.mjs";
import { readText } from "./text-io.mjs";
import { entryName, packageJsonPath } from "./paths.mjs";

const CODE_EXT = [".js", ".mjs"];
const ROOT_FILES = [entryName()];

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
    return String(JSON.parse(readText(packageJsonPath(pluginDir))).version ?? "");
  } catch {
    return "";
  }
}

const RELOAD_ADVICE = "先跑 node gate.mjs（绿则自动重载）；仍不生效再重启 DSH";

/** 2 秒容差吸收同一批写入的时间差；这是「实例不旧于代码」判定的唯一容差值。 */
export const FRESH_SLACK_MS = 2000;

/**
 * 运行实例是否已经加载了当前全部代码：loadedAt 不早于最新代码 mtime（含容差）。
 * 单源（D22，2026-12-07）：状态行的「⚠ 插件代码未重载」与 gate 的自动重载判定共用这一条。
 * 宿主 HMR 只替换「自应用就绪以来文件在磁盘上真的变过」的模块（dsh-hmr），
 * 所以「实例比代码新」时写 reload-marker 再等新实例是空转，不是加载失败。
 */
export function isInstanceFresh({ loadedAt, newest, slack = FRESH_SLACK_MS }) {
  return Number.isFinite(loadedAt) && Number.isFinite(newest) && newest <= loadedAt + slack;
}

/** 磁盘代码比本实例新时给一行警告；否则空串。 */
export function staleCodeLine({ pluginDir, loadedAt, runtime, instanceVersion = "" }) {
  // 2026-12-06：只看「运行期文件是否真的更新」。版本不同但文件没变 = 纯版本发布，
  // 不报警（重载也不会换实例；重启后显示新版本即可）。
  if (!Number.isFinite(loadedAt)) return "";
  const newest = newestCodeMtime(pluginDir, runtime);
  if (isInstanceFresh({ loadedAt, newest })) return "";
  // 版本不同 + 文件更新：6.3 要防的「loadedAt 被刷新、mtime 判不出来」也落在这里，带版本更可诊断。
  const disk = pluginVersion(pluginDir);
  const versionDiff = disk !== "" && instanceVersion !== "" && disk !== instanceVersion;
  const what = versionDiff
    ? `磁盘版本 v${disk}，本实例 v${instanceVersion}，且运行期文件比实例新`
    : "磁盘代码比本实例新";
  return `⚠ 插件代码未重载：${what}——${RELOAD_ADVICE}。`;
}
