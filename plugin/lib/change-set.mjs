// 改动集：哪些文件算“代码树”、整树哈希、按路径分级。gate 与重载守卫共用。
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { readBytes } from "./text-io.mjs";
import { GATED_DIRS as RUNTIME_DIRS } from "./layers.mjs";
import { posixPath } from "./guard-path.mjs";
import { buildGraph, forwardClosure } from "./affected.mjs";
import { PATCH_FILE } from "./paths.mjs";
const TEST_TOOLS = new Set([
  "tests/mutate-check.mjs",
  "tests/suite-list.mjs",
  "tests/harness.mjs",
]);

function walk(dir, rel) {
  // 夹具/副本里可能没有某个层目录（比如老副本没有 domains）：跳过，不崩。
  if (!existsSync(join(dir, rel))) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = posix.join(rel, entry.name);
    return entry.isDirectory() ? walk(dir, next) : [next];
  });
}

// gatedFiles 收的是**一次 gate 真的读到的输入**（2026-11-23 核，2026-12-02 收进改动集）：
//   params.json / switches.json —— policy-selftest 在副本里直接读；
//   file-map.json               —— doc-sync 在副本里读写；
//   locale/*.json               —— host-text 与消息断言读。
// 它们原先只在 stableTreeHash 里算，于是「只改这几份」时 changed=[] → gate 报「无改动」并
// 跳过 params/switches 检查——登记项与代码对不上的那条闸，恰好在这类改动上不存在。
// 文档与 data/ 仍不进：变异副本里没有它们（guards 见不到就跳过），算进来只会让报表假过期。
const HASH_INPUT_FILES = [
  "params.json",
  "switches.json",
  "file-map.json",
  "locale/zh.json",
  "locale/en.json",
  // 2026-12-05（低19）：补丁文件也是 gate 的输入。漏了它，改 patch 后 gate 报「0 改动」，
  // 下一次重载也不触发——2026-12-05 那次重载事故就是这么被放大的。
  PATCH_FILE,
];

export function gatedFiles(pluginDir) {
  const root = readdirSync(pluginDir).filter((name) => /\.(mjs|js)$/.test(name) || name === "package.json");
  return [
    ...root,
    ...HASH_INPUT_FILES.filter((rel) => existsSync(join(pluginDir, rel))),
    ...RUNTIME_DIRS.flatMap((dir) => walk(pluginDir, dir)),
    ...walk(pluginDir, "tests"),
  ].sort();
}

export function treeHash(pluginDir) {
  const out = {};
  for (const rel of gatedFiles(pluginDir)) {
    out[rel] = createHash("sha256").update(readBytes(join(pluginDir, rel))).digest("hex");
  }
  return out;
}

// 稳定树哈希（2026-11-23，待办 13/23）：把「没复现」钉在同一棵树上。
// 非代码输入已并入 gatedFiles（2026-12-02），这里只负责排序后取一个哈希。
export function stableTreeHash(pluginDir) {
  const map = treeHash(pluginDir);
  const lines = Object.keys(map)
    .sort()
    .map((rel) => `${rel}\0${map[rel]}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function classify(changed) {
  let level = "A";
  for (const file of changed) {
    if (TEST_TOOLS.has(file) || file.startsWith("tests/")) return "B";
    if (file === "index.js" || file === "client.js" || file === "package.json") return "D";
    // 根脚本（gate/backup/migrate/…）是执行逻辑，不是文档：改它必须跑 selftest。
    if (/\.(mjs|js)$/.test(file)) level = "C";
  }
  return level;
}

/**
 * 谁真的被插件加载：index.js 的 import 闭包。
 * 按目录判会误报——lib/ 下还有 CLI/测试专用文件（如 lib/doc-policy.mjs），
 * 它们不进插件进程，改了却一直喊「未重载」（2026-11-21 实测，见 待办 历史）。
 */
export function runtimeFiles(pluginDir) {
  return forwardClosure(buildGraph(pluginDir), ["index.js"]);
}

/** 包清单之外、但运行/显示时要用的资源（locale、图标、包补丁）。 */
const PACK_ASSETS = ["locale/zh.json", "locale/en.json", "icon.svg", PATCH_FILE];

/**
 * 包的落地面：package.json 的 files 是否覆盖入口的 import 闭包与上面那些资源；返回漏掉的项。
 * 判定放这里而不是断言里，是为了能被变异钉住（变异只准打生产文件）。
 * link 安装走目录、不读 files，漏了不会当场炸；npm pack 之后入口 import 直接断
 * （domains/ 2026-11-21 就这么漏过一轮）。
 */
export function packGaps(pluginDir, pkg) {
  const files = Array.isArray(pkg?.files) ? pkg.files : [];
  const escaped = (part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const covered = (rel) =>
    files.some((entry) => {
      if (entry.includes("*")) {
        const pattern = entry.split("*").map(escaped).join("[^/]*");
        return new RegExp(`^${pattern}$`).test(rel);
      }
      if (entry.endsWith("/")) return rel.startsWith(entry);
      return rel === entry;
    });
  const runtime = [...runtimeFiles(pluginDir)].map((rel) =>
    posixPath(rel).replace(/^\.\//, ""),
  );
  const missing = runtime.filter((rel) => !covered(rel));
  const absent = PACK_ASSETS.filter((rel) => !existsSync(join(pluginDir, rel)) || !covered(rel));
  return { missing, absent };
}

/**
 * package.json 里影响**运行期行为**的字段指纹。files / description / private 是打包与说明，
 * version 是显示/元数据（PLUGIN_VERSION、load-state、状态行文案），都不换实例；
 * main / exports / dsh / type / 依赖变了才要 set_plugin（2026-12-05：version 从指纹里撤掉——
 * 版本-only 发布曾被 gate 当成运行期改动，宿主没有代码可重组，重载等不到新实例而误报）。
 */
const PKG_RUNTIME_FIELDS = ["main", "exports", "dsh", "type", "dependencies", "peerDependencies"];
export function pkgRuntimeFingerprint(pkg) {
  return JSON.stringify(PKG_RUNTIME_FIELDS.map((key) => [key, pkg?.[key] ?? null]));
}

/** 旧目录判据（只在没传 runtime 的兜底路径用；新调用方传 runtimeFiles 的结果）。 */
const LOADED_DIRS = ["lib/", "organs/", "tools/", "wire/"];

/**
 * file 改了要不要 set_plugin 重载。
 * 传 runtime（runtimeFiles 的结果）时按闭包判；不传时退回按目录判（旧调用方兜底，会多报）。
 * package.json 不在闭包里：要不要重载看运行期字段（gate 用 pkgRuntimeFingerprint 比对），这里一律 false。
 */
export function needsReload(file, runtime) {
  if (file === "package.json") return false;
  if (runtime !== undefined) return runtime.has(file);
  return file === "index.js" || LOADED_DIRS.some((dir) => file.startsWith(dir));
}

/** 不进插件进程、但换掉之后要刷新页面才看到的资源。 */
export function needsPageRefresh(file) {
  // 2026-12-05（低19）：图标换掉同样要刷新页面（它由客户端按 URL 取）。
  return file === "client.js" || file === "icon.svg";
}

/** 当前树与 baseline 的差异条数（用于"上次 gate 之后有改动"的提醒）。 */
export function diffCount(current, baselineFiles) {
  const files = baselineFiles ?? {};
  const changed = Object.keys(current).filter((file) => files[file] !== current[file]).length;
  const removed = Object.keys(files).filter((file) => !(file in current)).length;
  return changed + removed;
}
