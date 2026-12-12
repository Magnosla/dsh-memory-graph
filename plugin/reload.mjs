// 触发一次 HMR 重组合：只改 patch 里那一行 # reload-marker，别的一概不碰。
//
// 用法：
//   node reload.mjs                     用 $env:DSH_PROFILE_DIR\cordis.patch.yml
//   node reload.mjs <patch 路径>        指定文件
//
// 为什么要有它：宿主只在 patch 变动时重组合，而 plugin_manager 的写操作被禁；
// 手改注释既能误删配置、又会写出假时间戳。这里把"改"收窄成一行、时间戳由 Date.now() 生成。
import { existsSync } from "./lib/fs-kernel.mjs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readChecked, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { planReload, RELOAD_WINDOW_NOTE } from "./lib/reload.mjs";
import { treeHash } from "./lib/change-set.mjs";
import { baselineDiff, baselinePathOf, readBaseline } from "./lib/state-read.mjs";
import { MEMORY_DIR, profilePatchPath } from "./lib/paths.mjs";
import { activationFailureLine, readLoadState, waitForActivation } from "./lib/load-state.mjs";
import { runtimeFiles } from "./lib/change-set.mjs";
import { isInstanceFresh, newestCodeMtime } from "./lib/code-freshness.mjs";
// GA-N2（2026-12-11）：loadedAt 只有 pid 活着时才算当前实例的证据——与 gate 的「无需重载」
// 分支共用同一条判据（instanceLoadedAtOf）。死 pid 残留的 loadedAt 会让 CLI 误判「实例已最新」而空转。
import { instanceLoadedAtOf } from "./gate.mjs";
import { createReloadMonitor } from "./organs/reload-monitor.mjs";
import { enforceCli } from "./lib/cli-args.mjs";

const RELOAD_SPEC = {
  flags: [],
  positionals: [{ name: "rest", rest: true }],
};
const RELOAD_CLI = enforceCli(process.argv.slice(2), RELOAD_SPEC);
const explicit = RELOAD_CLI.rest[0] ?? profilePatchPath();
const patch = explicit ?? profilePatchPath();

if (patch === "" || !existsSync(patch)) {
  console.error(`找不到 patch：${patch === "" ? "(没给路径，也没有 DSH_PROFILE_DIR)" : patch}`);
  process.exit(1);
}

// 与 reload-guard 同一条判据：树没跑过 gate，CLI 也不许把磁盘代码上线。
const pluginDir = dirname(fileURLToPath(import.meta.url));
const reloadMonitor = createReloadMonitor({ root: MEMORY_DIR });
const baselinePath = baselinePathOf(pluginDir);
const baseline = readBaseline(baselinePath);
// 文件在、却读不出（坏 JSON / 坏形状）= 不知道树是否 gate 过：拒绝，不 fail-open（2026-12-04）。
if (baseline === null && existsSync(baselinePath)) {
  console.error("未重载：.gate-baseline.json 存在但读不出（坏 JSON 或形状不对）；修好它或跑 node gate.mjs --init。");
  process.exit(1);
}
if (baseline !== null && baseline.files !== null && typeof baseline.files === "object") {
  // 与 reload-guard 同一条判据（lib/state-read.mjs 的 baselineDiff）：树没跑过 gate，CLI 也不许把磁盘代码上线。
  const { changed, removed } = baselineDiff(baseline.files, treeHash(pluginDir));
  if (changed.length + removed.length > 0) {
    console.error("未重载：代码树与最近一次 gate 不一致；先跑 node gate.mjs（绿了会自动重载）。");
    process.exit(1);
  }
}

// 2026-12-07：实例已是当前代码时写 marker 是空转——dsh-hmr 只替换「已加载模块真的变过」的实例，
// 没有已加载模块变化就没有新实例。先判，不制造一次假失败（对照实验：碰未加载文件的 mtime 必然空转）。
{
  const state = readLoadState(MEMORY_DIR);
  const newest = newestCodeMtime(pluginDir, runtimeFiles(pluginDir));
  const loadedAt = instanceLoadedAtOf(state);
  if (isInstanceFresh({ loadedAt, newest })) {
    console.log("运行实例已是当前代码，无需重载。");
    process.exit(0);
  }
}

// 2a-3（2026-12-08 已归类）：决策用的文本与提交用的 sha 必须来自同一次读。
// 2026-12-09（PS-1）：原先先 fileSha 再 readText 是两次读——并发写落在中间时 sha 属于旧内容、
// 决策却基于新文本，checked 写必然误报 STALE（fail-closed，方向安全但行为错）；反过来写成
// 「先读文本后取 sha」就是恒过覆盖。readChecked 一次读同时给出两者。
const checked = readChecked(patch);
if (checked.missing) {
  console.error(`未重载：patch 不存在：${patch}`);
  process.exit(1);
}
const patchSha = checked.sha;
const plan = planReload(checked.text, Date.now());
if (!plan.ok) {
  console.error(`未重载：${plan.error}`);
  process.exit(1);
}
if (plan.changed === false) {
  console.log(`标记已是 ${plan.afterLine}，未改动`);
  process.exit(0);
}
// 2026-12-05（6.2）：marker 的写入时刻就是门槛；写完等新实例写 loaded（≤10s）。
// 等不到就明确报「插件不在运行」并 exit 2——这正是 2026-12-05 那次整场摘掉时看不见的盲区。
const markerAt = Date.now();
try {
  writeTextAtomicChecked(patch, plan.after, patchSha);
} catch (error) {
  // 2026-12-07：STALE_FILE 不再以堆栈示人——那是「文件在你读入之后变过，重跑一次」。
  console.error(
    `未重载：${error?.code === "STALE_FILE" ? "patch 在你读入之后变过，重跑一次" : String(error?.message ?? error)}`,
  );
  process.exit(1);
}
const activated = await waitForActivation({ root: MEMORY_DIR, sinceMs: markerAt });
if (!activated.ok) {
  const line = activationFailureLine(activated.state);
  // 2026-12-07：失败留标记（健康行会提醒，跨会话可见）+ 流水，不只打一行字。
  reloadMonitor.writeFailure({ at: new Date().toISOString(), by: "reload.mjs", marker: plan.afterLine, message: line });
  reloadMonitor.appendEvent({ event: "reload-failed", by: "reload.mjs", message: line });
  console.error(line);
  process.exit(2);
}
reloadMonitor.clearFailure();
reloadMonitor.appendEvent({ event: "reload-ok", by: "reload.mjs", version: String(activated.state?.version ?? "") });
console.log(`已重载：${patch} 第 ${plan.index} 行 ${plan.before} → ${plan.afterLine}；新实例已激活（v${String(activated.state.version ?? "?")}）`);
// 同一句由 gate 打：重载之后那一步里，本插件的工具调用会以 UNKNOWN_TOOL 失败。
console.log(RELOAD_WINDOW_NOTE);
