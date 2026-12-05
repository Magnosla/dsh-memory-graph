// 触发一次 HMR 重组合：只改 patch 里那一行 # reload-marker，别的一概不碰。
//
// 用法：
//   node reload.mjs                     用 $env:DSH_PROFILE_DIR\cordis.patch.yml
//   node reload.mjs <patch 路径>        指定文件
//
// 为什么要有它：宿主只在 patch 变动时重组合，而 plugin_manager 的写操作被禁；
// 手改注释既能误删配置、又会写出假时间戳。这里把"改"收窄成一行、时间戳由 Date.now() 生成。
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readText } from "./lib/text-io.mjs";
import { fileSha, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { planReload, RELOAD_WINDOW_NOTE } from "./lib/reload.mjs";
import { treeHash } from "./lib/change-set.mjs";
import { readBaseline } from "./lib/state-read.mjs";
import { MEMORY_DIR, PATCH_FILE } from "./lib/paths.mjs";
import { activationFailureLine, waitForActivation } from "./lib/load-state.mjs";

const explicit = process.argv[2];
const profileDir = process.env.DSH_PROFILE_DIR ?? "";
const patch = explicit ?? (profileDir === "" ? "" : join(profileDir, PATCH_FILE));

if (patch === "" || !existsSync(patch)) {
  console.error(`找不到 patch：${patch === "" ? "(没给路径，也没有 DSH_PROFILE_DIR)" : patch}`);
  process.exit(1);
}

// 与 reload-guard 同一条判据：树没跑过 gate，CLI 也不许把磁盘代码上线。
const pluginDir = dirname(fileURLToPath(import.meta.url));
const baselinePath = join(pluginDir, ".gate-baseline.json");
const baseline = readBaseline(baselinePath);
// 文件在、却读不出（坏 JSON / 坏形状）= 不知道树是否 gate 过：拒绝，不 fail-open（2026-12-04）。
if (baseline === null && existsSync(baselinePath)) {
  console.error("未重载：.gate-baseline.json 存在但读不出（坏 JSON 或形状不对）；修好它或跑 node gate.mjs --init。");
  process.exit(1);
}
if (baseline !== null && baseline.files !== null && typeof baseline.files === "object") {
  const current = treeHash(pluginDir);
  const dirty =
    Object.keys(current).some((file) => baseline.files[file] !== current[file]) ||
    Object.keys(baseline.files).some((file) => !(file in current));
  if (dirty) {
    console.error("未重载：代码树与最近一次 gate 不一致；先跑 node gate.mjs（绿了会自动重载）。");
    process.exit(1);
  }
}

const patchSha = fileSha(patch);
const plan = planReload(readText(patch), Date.now());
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
writeTextAtomicChecked(patch, plan.after, patchSha);
const activated = await waitForActivation({ root: MEMORY_DIR, sinceMs: markerAt });
if (!activated.ok) {
  console.error(activationFailureLine(activated.state));
  process.exit(2);
}
console.log(`已重载：${patch} 第 ${plan.index} 行 ${plan.before} → ${plan.afterLine}；新实例已激活（v${String(activated.state.version ?? "?")}）`);
// 同一句由 gate 打：重载之后那一步里，本插件的工具调用会以 UNKNOWN_TOOL 失败。
console.log(RELOAD_WINDOW_NOTE);
