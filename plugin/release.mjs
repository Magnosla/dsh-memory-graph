#!/usr/bin/env node
// 发版 CLI：版本号三处（package.json / locale zh+en）+ 变更记录 + sync-docs，一次做完。
// 手写的只剩 --notes 与“发不发”；版本号、locale 前缀、变更记录、手册自动区都归脚本。
//
//   node release.mjs --version 2.11.34 --notes "一句话" [--date 2026-12-01]
//
// 顺序：package → locale → 变更记录 → sync-docs。任一失败即停并报；已写的保持（文件各自原子）。
// 重载不在这里做：跑 node gate.mjs，绿了且运行期有改时 gate 自己会重载。
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileSha, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { readText } from "./lib/text-io.mjs";
import { insertRow } from "./lib/changelog.mjs";
import { bumpLocaleVersion, bumpPackageVersion, compareVersions, validDate, validVersion } from "./lib/release.mjs";
import { timedOut, UPGRADE_TIMEOUT_MS } from "./lib/verify/timeouts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
// 参数表闭合（2026-12-04 审计）：未知参数、重复、缺值一律 exit 2；--date 拼错不再静默用默认日期。
const KNOWN_ARGS = new Set(["--version", "--notes", "--date"]);
function parseParams(args) {
  const problems = [];
  const seen = new Set();
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!KNOWN_ARGS.has(token)) {
      problems.push(`不认识的参数：${token}（可用：${[...KNOWN_ARGS].join("、")}）`);
      continue;
    }
    if (seen.has(token)) problems.push(`参数重复：${token}`);
    seen.add(token);
    const value = args[i + 1];
    if (typeof value !== "string" || value.startsWith("--")) {
      problems.push(`${token} 缺值`);
      continue;
    }
    values.set(token, value);
    i += 1;
  }
  if (problems.length > 0) {
    console.error(`${problems.join("\n")}\n\n用法：node release.mjs --version X.Y.Z --notes "一句话" [--date 2026-12-01]`);
    process.exit(2);
  }
  return values;
}
const params = parseParams(argv);
const version = params.get("--version") ?? "";
const notes = params.get("--notes") ?? "";
const date = params.get("--date") ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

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

const pkgPath = join(HERE, "package.json");
const pkgText = readText(pkgPath);
// 2026-12-02（C-1）：sha 必须在读入时取。原先 writeChecked 在写前一刻现取，等于和自己比，恒真。
const pkgSha = fileSha(pkgPath);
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

// 2026-12-04 审计：先把三份文本全部算出来（纯函数），再动手写——原先先写 package/locale、
// 最后才校验变更记录，失败时留下「版本号已改、变更记录没写」的半成品且无回滚。
const pkg = bumpPackageVersion(pkgText, version);
if (!pkg.ok) {
  console.error(`没写 package.json：${pkg.error}`);
  process.exit(2);
}
const locales = [];
for (const locale of ["zh.json", "en.json"]) {
  const path = join(HERE, "locale", locale);
  const localeText = readText(path);
  const localeSha = fileSha(path);
  const bumped = bumpLocaleVersion(localeText, version);
  if (!bumped.ok) {
    console.error(`没写 locale/${locale}：${bumped.error}`);
    process.exit(2);
  }
  locales.push({ path, text: bumped.text, sha: localeSha, name: locale });
}

const logPath = join(HERE, "..", "变更记录.md");
const logText = readText(logPath);
const logSha = fileSha(logPath);
let nextLog;
try {
  nextLog = insertRow(logText, { date, version, notes });
} catch (error) {
  console.error(`没写任何文件（变更记录插入失败）：${error?.message ?? error}`);
  process.exit(2);
}

writeChecked(pkgPath, pkg.text, join(HERE, "backups", "atomic", "package.json.bak"), pkgSha);
for (const locale of locales) {
  writeChecked(locale.path, locale.text, join(HERE, "backups", "atomic", "locale", `${locale.name}.bak`), locale.sha);
}
writeChecked(logPath, nextLog, join(HERE, "backups", "atomic", "变更记录.md.bak"), logSha);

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
