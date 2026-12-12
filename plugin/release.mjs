#!/usr/bin/env node
// 发版 CLI：只写两处——package.json 的版本号与变更记录；locale 与手册 auto:version 由 sync-docs 派生。
// 2026-12-10（待办 §一）：版本单一来源＝package.json，单一写者（locale）＝sync-docs.mjs；
// release 不再写 locale，否则又变成两个写者（手改 locale 是无效动作，下次 sync-docs 会覆盖）。
//
//   node release.mjs --version 2.11.34 --notes "一句话" [--date 2026-12-01]
//
// 顺序：变更记录 → package.json → sync-docs（locale 与 auto:version 在最后一步同步）。任一失败即停并报，
// 报什么取决于「已写哪份、没写哪份」——只写了一部分时不许说「没写任何文件」。
// 重载不在这里做：跑 node gate.mjs，绿了且运行期有改时 gate 自己会重载。
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readChecked, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { insertRow, localTodayDate, validDate } from "./lib/changelog.mjs";
import { parseParams } from "./lib/cli-params.mjs";
import { bumpPackageVersion, compareVersions, validVersion } from "./lib/release.mjs";
import { timedOut, UPGRADE_TIMEOUT_MS } from "./lib/verify/timeouts.mjs";
import { changelogName, changelogPath, packageJsonName, packageJsonPath } from "./lib/paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
// 参数表闭合（2026-12-04 审计）：未知参数、重复、缺值一律 exit 2；--date 拼错不再静默用默认日期。
// 2026-12-08（P2）：实现收进 lib/cli-params.mjs，与 changelog / sync-docs 共用一份。
const KNOWN_ARGS = new Set(["--version", "--notes", "--date"]);
const params = parseParams(argv, { known: KNOWN_ARGS, usage: 'node release.mjs --version X.Y.Z --notes "一句话" [--date 2026-12-01]' });
const version = params.get("--version") ?? "";
const notes = params.get("--notes") ?? "";
const date = params.get("--date") ?? localTodayDate();

if (!version || !notes) {
  console.error('用法：node release.mjs --version X.Y.Z --notes "一句话" [--date 2026-12-01]');
  process.exit(2);
}
if (!validVersion(version)) {
  console.error(`版本号不合法：${version}`);
  process.exit(2);
}
if (!validDate(date)) {
  console.error(`日期不合法：${date}（要 YYYY-MM-DD，且是真实日历日）`);
  process.exit(2);
}

const pkgPath = packageJsonPath(HERE);
// 2026-12-08（P1）：sha 与文本来自**同一次读**。原先 readText 之后才 fileSha，两次读之间的窗口里
// 别人写一次，代际校验就恒过——旧文本覆盖新内容。readChecked 把两次读并成一次。
const pkgChecked = readChecked(pkgPath);
// 2026-12-10（PS-6）：readChecked 的 missing 必须消费——缺文件与坏内容归因不同，
// 原先一跤跌进 JSON.parse 的 catch，把「文件不存在」说成「解析失败」，排障方向就错了。
if (pkgChecked.missing) {
  console.error(`package.json 不存在：${pkgPath}（发版要读它；这是缺文件，不是解析失败）。`);
  process.exit(2);
}
const pkgText = pkgChecked.text;
const pkgSha = pkgChecked.sha;
let current = "0.0.0";
try {
  current = JSON.parse(pkgText).version;
} catch {
  console.error("package.json 解析失败");
  process.exit(2);
}
if (compareVersions(version, current) <= 0) {
  console.error(`新版本必须大于当前 ${current}（收到 ${version}）`);
  process.exit(2);
}

function writeChecked(path, next, bakPath, expectedSha) {
  writeTextAtomicChecked(path, next, expectedSha, { bakPath });
}

// 2026-12-04 审计：先把要写的文本全部算出来（纯函数），再动手写——原先先写 package、
// 最后才校验变更记录，失败时留下「版本号已改、变更记录没写」的半成品且无回滚。
// 2026-12-10：locale 不再是这里的目标（sync-docs 派生），要算的只剩 package 与变更记录两份。
const pkg = bumpPackageVersion(pkgText, version);
if (!pkg.ok) {
  console.error(`没写 package.json：${pkg.error}`);
  process.exit(2);
}

const logPath = changelogPath(dirname(HERE));
const logChecked = readChecked(logPath);
// 2026-12-10（PS-6）：同 package.json——缺变更记录是「缺文件」，不是「插入失败」。
if (logChecked.missing) {
  console.error(`变更记录不存在：${logPath}（发版要往里插一行；这是缺文件，不是解析失败）。`);
  process.exit(2);
}
const logText = logChecked.text;
const logSha = logChecked.sha;
// 2026-12-12：写序对调成「变更记录 → package.json」。
// 变更记录是纯追加，写失败可原样重跑；package.json 是版本号的唯一来源，放最后一步——它写成功发版才算成立。
// 原先 package 先写，变更记录失败就留下「版本号已前进、变更记录没跟上」的半截状态，而且话术分不清写了哪份。
// 任一步失败都停，话术按「哪步失败、哪步还没写」分支：只写了一部分时不许说「没写任何文件」。
let nextLog;
let step = "变更记录插入";
try {
  nextLog = insertRow(logText, { date, version, notes });
  step = "写变更记录";
  writeChecked(logPath, nextLog, join(HERE, "backups", "atomic", changelogName() + ".bak"), logSha);
  step = "写 package.json";
  writeChecked(pkgPath, pkg.text, join(HERE, "backups", "atomic", packageJsonName() + ".bak"), pkgSha);
} catch (error) {
  const detail = String(error?.message ?? error);
  if (step !== "写 package.json") {
    // 走到这里两份文件都没被改写：insertRow 是纯函数，变更记录的写是原子替换。
    console.error(`没写任何文件（${step}失败）：${detail}`);
  } else {
    // 这一支是真的只写了一部分：变更记录已前进、版本号还是旧的。必须明说，别让人以为盘上干净。
    console.error(`已写变更记录（v${version} 那一行已在），package.json 没写：${detail}`);
    console.error(
      `盘上是半截状态：变更记录已前进，版本号还是 ${current}。重跑前先把变更记录里 v${version} 那一行删掉（或从 backups/atomic/${changelogName()}.bak 取回旧版），否则 insertRow 会以「版本已有一行」拒。`,
    );
  }
  process.exit(2);
}

const syncResult = spawnSync(process.execPath, [join(HERE, "sync-docs.mjs")], {
  stdio: "inherit",
  cwd: HERE,
  timeout: UPGRADE_TIMEOUT_MS,
});
if (timedOut(syncResult)) {
  console.error("sync-docs 超时：版本与变更记录已写；确认没被占用后重跑 sync-docs。");
  process.exit(1);
}
const status = syncResult.status ?? 1;
if (status !== 0) {
  console.error("sync-docs 失败：版本与变更记录已写；修好文档后再跑一次 sync-docs。");
  process.exit(1);
}
console.log(`已发版 v${version}；下一步：node plugin\\gate.mjs（绿了且运行期有改会自动重载）。`);
