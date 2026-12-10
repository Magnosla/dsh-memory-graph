// 插件备份管理（维护脚本，零依赖，只碰 plugin/backups/）。
//   node backup.mjs snapshot          把当前插件树存成一个批次；保留最近两批
//   node backup.mjs prune [--apply]   只看会删哪些旧批次；--apply 才真删
//   node backup.mjs list              列出批次，标出保留/多余
//   node backup.mjs clean [--apply]   清理旧格式条目（扁平文件/旧目录）
// 打印文字一律英文：GUI 的 tool 卡片会跑 markdown/KaTeX，中文夹在 `${…}` 的两颗 $
// 之间会被当成公式、把字吞掉并报 unicodeTextInMathMode（2026-11-20 起）。
// 唯一例外是参数表的报错：它由 lib/cli-params.mjs 打印（中文），与 changelog/release/sync-docs 同源。
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanLegacy, listBackups, listLegacy, prune, snapshot } from "./lib/backup.mjs";
import { parseParams } from "./lib/cli-params.mjs";

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const [rawAction, ...rest] = argv;
const action = String(rawAction ?? "list").trim();
// 2026-12-10（M-11）：参数表收进 lib/cli-params.mjs——未知/重复/缺值一律 exit 2。
// 原先手写 indexOf 找 --root、includes 找 --apply，其余一律静默忽略：`--rrot X` 会落到
// 默认根 plugin\backups 上照样真删，而调用者以为删的是 X\backups。
// 2026-12-02（C-8）的例外也并进来了：--root 缺值 exit 2，不会退回 cwd
// （那会把当前目录整树拍进 cwd\backups）。
const USAGE = "node backup.mjs <snapshot|prune|list|clean> [--apply] [--root <plugin dir>]";
const params = parseParams(rest, {
  known: new Set(["--root", "--apply"]),
  flags: new Set(["--apply"]),
  usage: USAGE,
});
const pluginDir = params.has("--root") ? resolve(String(params.get("--root"))) : dirname(SELF);
const backupsDir = join(pluginDir, "backups");
const apply = params.has("--apply");

function usage() {
  console.log(
    [
      "Usage: node backup.mjs <snapshot|prune|list|clean> [--apply] [--root <plugin dir>]",
      "  snapshot   save the plugin tree as one batch (backups\\<stamp>\\); keep the latest two",
      "  prune      show which old batches would be deleted (add --apply to delete)",
      "  list       list batches and the retention policy",
      "  clean      list legacy entries (flat files/old dirs); add --apply to delete",
      "Retention: the latest two whole batches; older batches are removed whole.",
    ].join("\n"),
  );
}

if (!["snapshot", "prune", "list", "clean"].includes(action)) {
  usage();
  process.exitCode = 2;
} else if (action === "list") {
  const rows = listBackups(backupsDir);
  if (rows.length === 0) {
    console.log("No batches.");
  } else {
    for (const row of rows) console.log(`${row.keep ? "keep" : "extra"}  ${row.name}`);
    console.log(`\n${rows.length} batches; keep ${rows.filter((row) => row.keep).length}.`);
  }
  const legacy = listLegacy(backupsDir);
  if (legacy.length > 0) console.log(`Also ${legacy.length} legacy entries; run clean to inspect/remove.`);
} else if (action === "snapshot") {
  const result = snapshot({ pluginDir, backupsDir });
  if (result.skipped) {
    console.log(`Same tree as the latest batch (${result.stamp}); copy skipped, marker unchanged.`);
  } else {
    console.log(`Snapshot saved: backups\\${result.stamp}\\ (${result.created.length} files).`);
  }
  if (result.removed.length > 0) {
    console.log(`Pruned ${result.removed.length} old batches:`);
    for (const name of result.removed) console.log(`  - ${name}\\`);
  } else {
    console.log("No old batches to prune.");
  }
} else if (action === "prune") {
  const result = prune({ backupsDir, apply });
  if (result.remove.length === 0) {
    console.log("No extra batches.");
  } else {
    console.log(`${apply ? "Deleted" : "Would delete (dry-run; add --apply)"} ${result.remove.length} batches:`);
    for (const name of result.remove) console.log(`  - ${name}\\`);
  }
} else {
  const result = cleanLegacy({ backupsDir, apply });
  if (result.remove.length === 0) {
    console.log("No legacy entries.");
  } else {
    console.log(`${apply ? "Deleted" : "Would delete (dry-run; add --apply)"} ${result.remove.length} legacy entries:`);
    for (const name of result.remove) console.log(`  - ${name}`);
  }
}
