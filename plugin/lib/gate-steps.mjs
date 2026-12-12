// gate 的纯判定：只算，不碰磁盘、不打印、不改状态。
//
// 2026-12-02 从 gate.mjs 拆出。边界是一条机械规则，不是审美：
//   `lib/` 只放**不写盘**的东西；写盘、入口、副作用顺序留在 gate.mjs（有静态守卫盯「lib 里只有冻结名单写盘」）。
// 例外为零：`surfaceHash`（建/删 tmp）、baseline 块、快照、清 marker、`writeFailureDigest`、
// `autoReloadNote`（写 patch）、CLI 段——全在 gate.mjs，因为它们都会写。
//
// 好处是可测：这些函数原先只能通过整条链（假 run + baseline + execute）间接覆盖。

import { join } from "node:path";
import { needsPageRefresh, needsReload, pkgRuntimeFingerprint } from "./change-set.mjs";
import { GATED_DIRS } from "./layers.mjs";
import { packageJsonName } from "./paths.mjs";

/** 基线 vs 现树 → 改动清单（含删除：基线里有、现树没有）。
 *  2026-12-04 已核「undefined baseline 会抛 TypeError」不成立：唯一调用点 gate.mjs 的 baseline 来自
 *  readBaseline，只可能是 null 或含 files 的对象；undefined 传不进来（导出函数留的死防御缺口，不修）。 */
export function changedFiles({ baseline, current }) {
  const changed = [];
  for (const [file, hash] of Object.entries(current)) {
    if (baseline === null || baseline.files[file] !== hash) changed.push(file);
  }
  if (baseline !== null) {
    for (const file of Object.keys(baseline.files)) {
      if (!(file in current)) changed.push(file);
    }
  }
  return changed;
}

/** 改了逻辑文件就该在变更记录里留一行（总则 §一）。 */
export function logicChanged(changed) {
  // 「哪些目录算代码」只有一处出处：lib/layers.mjs 的 GATED_DIRS（与 classify 的 C 级同源）。
  // 2026-12-02：这里原先自带一份 /^(lib|organs|domains|tools|wire)\//，漏了 immunity/——
  // 同一次 gate 里 classify 把 immunity/ 判 C 必跑 selftest，这一条却说「不用留变更记录」。
  return changed.some(
    (file) => GATED_DIRS.some((dir) => file.startsWith(`${dir}/`)) || /^[^/]+\.(mjs|js)$/.test(file),
  );
}

/**
 * 变异子进程的参数。
 * 全量承认只能由操作者给（--allow-full=<原因>），这里只按规则拼，不替人决定。
 * package.json 不是变异目标：只改它时显式承认零选中。
 */
export function mutationArgs({ pluginDir, changed, allowFull = null, baselinePath = null, mutationReportPath }) {
  const codeTargets = changed.filter((file) => file !== packageJsonName());
  const args = [join(pluginDir, "tests", "mutate-check.mjs")];
  if (codeTargets.length === 0) {
    args.push("--changed=" + packageJsonName());
    if (allowFull === null) args.push("--allow-full=只改了 package.json（不是变异目标）");
  } else {
    args.push("--changed=" + codeTargets.join(","));
  }
  if (allowFull !== null) args.push(allowFull);
  // 闸门默认 fail-fast：第一条没被捕获就停。手工跑 mutate-check 不带它，全量跑完。
  args.push("--fail-fast");
  if (baselinePath !== null && baselinePath !== undefined && baselinePath !== "") args.push(`--baseline=${baselinePath}`);
  args.push(`--report=${mutationReportPath}`);
  return args;
}

/**
 * 要不要重载。
 * 谁真的被插件加载：index.js 的 import 闭包；闭包外（CLI/测试专用 lib 文件）不用重载。
 * package.json 单独判：只改 files 不必换实例，运行期字段变了才要。没有 baseline 时保守算「变了」。
 */
export function reloadDecision({ changed, baseline, pkgNow, runtime }) {
  const pkgBefore = baseline?.pkgRuntime ?? null;
  const pkgReload = changed.includes(packageJsonName()) && (pkgNow === null || pkgBefore !== pkgNow);
  // 2026-12-04：把「要不要重载、为什么」一次算出来——gate 打印它，省得人从「没重载」猜原因。
  const runtimeChanged = changed.filter((file) => file !== packageJsonName() && needsReload(file, runtime));
  // 2026-12-08：客户端文件也是运行期代码（只是跑在浏览器里）。原先 refreshPage 算了却没打印，
  // 理由还会退化成「运行期代码未变」——用户以为改动已生效，实际不刷新页面就用不到新代码。
  const refreshFiles = changed.filter((file) => needsPageRefresh(file));
  const nonRuntimePkgOnly =
    changed.includes(packageJsonName()) && pkgBefore !== null && pkgNow !== null && pkgBefore === pkgNow;
  const reasons = [];
  if (runtimeChanged.length > 0) reasons.push(`运行时文件改动：${runtimeChanged.join("、")}`);
  if (pkgReload) reasons.push("package.json 的运行期字段变了");
  if (refreshFiles.length > 0) {
    reasons.push(`客户端文件改动：${refreshFiles.join("、")}（刷新页面 F5 才生效；宿主实例不需要重载）`);
  }
  let reason;
  if (reasons.length === 0) {
    reason = nonRuntimePkgOnly
      ? "package.json 只有非运行期字段变了（version/files/description）；宿主运行期代码未变，重启后显示新版本"
      : "改动不在宿主运行期闭包里（CLI / 测试专用），也不需要刷新页面";
  } else {
    // 客户端改动与「只改版本」可以同时出现：两条都说完，别让 package 的说明盖掉刷新提醒。
    if (nonRuntimePkgOnly) reasons.push("package.json 只有非运行期字段变了（version/files/description），不需要重载");
    reason = reasons.join("；");
  }
  return {
    reload: runtimeChanged.length > 0 || pkgReload,
    refreshPage: refreshFiles.length > 0,
    reason,
  };
}

/**
 * 自检代码的金丝雀数量对不上时的警告（2026-11-22）：报告里没有约定数量的金丝雀记录，
 * 说明自检可能被跳过。对得上或清单缺失时返回 null。
 */
export function canaryMismatch(expectedCanaries, canariesRan) {
  const expected = Number(expectedCanaries);
  const ran = Number(canariesRan);
  if (!Number.isFinite(expected) || expected <= 0 || ran === expected) return null;
  return `⚠ 自检代码警告：金丝雀实际执行 ${ran} 条，manifest 记 ${
    Number.isFinite(expected) ? expected : "缺或坏"
  }（自检可能被跳过）`;
}

/** package.json 文本 → 运行期指纹；读不到/不是 JSON 时返回 null（调用方按「变了」保守处理）。 */
export function pkgFingerprintOf(packageJsonText) {
  try {
    return pkgRuntimeFingerprint(JSON.parse(packageJsonText));
  } catch {
    return null;
  }
}
