// 插件备份管理（维护脚本，零依赖，只碰 plugin/backups/）。
//   node backup.mjs snapshot          把当前插件树存成一个批次；保留最近两批
//   node backup.mjs prune [--apply]   只看会删哪些旧批次；--apply 才真删
//   node backup.mjs list              列出批次，标出保留/多余
//   node backup.mjs clean [--apply]   清理旧格式条目（扁平文件/旧目录）
// 打印文字一律英文：GUI 的 tool 卡片会跑 markdown/KaTeX，中文夹在 `${…}` 的两颗 $
// 之间会被当成公式、把字吞掉并报 unicodeTextInMathMode（2026-11-20 起）。
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanLegacy, listBackups, listLegacy, prune, snapshot } from "./lib/backup.mjs";

const SELF = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const action = String(argv[0] ?? "list").trim();
const rootFlag = argv.indexOf("--root");
// 2026-12-02（C-8）：--root 缺值时 resolve("") 会落 cwd，snapshot 就把当前目录整树复制进
// `cwd\backups`。缺值/错位一律报错（sync-docs 12-02 已改成「缺值 exit 2」，兄弟 CLI 跟上）。
if (rootFlag >= 0 && (argv[rootFlag + 1] === undefined || String(argv[rootFlag + 1]).startsWith("--"))) {
  console.error("--root 需要一个目录：缺值不会再退回 cwd（那会把当前目录整树拍进 cwd\\backups）。");
  process.exit(2);
}
const pluginDir = rootFlag >= 0 ? resolve(String(argv[rootFlag + 1])) : dirname(SELF);
const backupsDir = join(pluginDir, "backups");
const apply = argv.includes("--apply");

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
