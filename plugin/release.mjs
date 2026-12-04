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
import { bumpLocaleVersion, bumpPackageVersion, compareVersions, validVersion } from "./lib/release.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const value = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const version = value("--version");
const notes = value("--notes");
const date = value("--date") ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

if (!version || !notes) {
  console.error('用法：node release.mjs --version X.Y.Z --notes "一句话" [--date 2026-12-01]');
  process.exit(2);
}
if (!validVersion(version)) {
  console.error(`版本号不合法：${version}`);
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

const pkg = bumpPackageVersion(pkgText, version);
if (!pkg.ok) {
  console.error(`没写 package.json：${pkg.error}`);
  process.exit(2);
}
writeChecked(pkgPath, pkg.text, join(HERE, "backups", "atomic", "package.json.bak"), pkgSha);

for (const locale of ["zh.json", "en.json"]) {
  const path = join(HERE, "locale", locale);
  const localeText = readText(path);
  const localeSha = fileSha(path);
  const bumped = bumpLocaleVersion(localeText, version);
  if (!bumped.ok) {
    console.error(`没写 locale/${locale}：${bumped.error}`);
    process.exit(2);
  }
  writeChecked(path, bumped.text, join(HERE, "backups", "atomic", "locale", `${locale}.bak`), localeSha);
}

const logPath = join(HERE, "..", "变更记录.md");
const logText = readText(logPath);
const logSha = fileSha(logPath);
const nextLog = insertRow(logText, { date, version, notes });
writeChecked(logPath, nextLog, join(HERE, "backups", "atomic", "变更记录.md.bak"), logSha);

const status = spawnSync(process.execPath, [join(HERE, "sync-docs.mjs")], { stdio: "inherit", cwd: HERE }).status ?? 1;
if (status !== 0) {
  console.error("sync-docs 失败：版本与变更记录已写；修好文档后再跑一次 sync-docs。");
  process.exit(1);
}
console.log(`已发版 v${version}；下一步：node plugin\\gate.mjs（绿了且运行期有改会自动重载）。`);
