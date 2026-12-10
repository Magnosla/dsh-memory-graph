// 备份管理自检：批次命名/保留、整树快照、保留最近两批、旧格式清理。
// 只用临时目录，不碰真实 backups/。
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanLegacy,
  isBatchName,
  listBackups,
  listLegacy,
  planPrune,
  prune,
  snapshot,
  verifySnapshot,
} from "../lib/backup.mjs";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");

let passed = 0;
const failures = [];
const check = (name, ok, detail = "") => {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${name}`);
    return;
  }
  failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
};

console.log("备份管理自检\n");

// ① 批次命名与保留计划
check("批次名认得出", isBatchName("20261108-120000"));
check("扁平旧名不是批次", !isBatchName("index-20261108-120000.js"));
const plan = planPrune([
  "20261108-100000",
  "20261108-110000",
  "20261108-120000",
  "20261108-090000",
]);
check(
  "只留最近两批",
  plan.keep.join(",") === "20261108-110000,20261108-120000",
  JSON.stringify(plan.keep),
);
check(
  "更旧的进删除计划",
  plan.remove.join(",") === "20261108-090000,20261108-100000",
  JSON.stringify(plan.remove),
);
// 2026-12-07：时钟回拨时新批名字排在旧批之前——protect 的那批不能被自己的 prune 删掉。
const protectedPlan = planPrune(
  ["20261108-100000", "20261108-110000", "20261108-120000", "20261108-090000"],
  "20261108-090000",
);
check(
  "protect 的批次留在保留位",
  protectedPlan.keep.includes("20261108-090000") && protectedPlan.keep.length === 2,
  JSON.stringify(protectedPlan),
);
check(
  "protect 换掉的是最旧的非受保护批",
  !protectedPlan.remove.includes("20261108-090000") && protectedPlan.remove.includes("20261108-100000"),
  JSON.stringify(protectedPlan.remove),
);

// ② 快照是整棵树；三次快照后收敛到两批
{
  const plugin = mkdtempSync(join(tmpdir(), "backup-plugin-"));
  const backups = join(plugin, "backups");
  try {
    writeFileSync(join(plugin, "index.js"), "console.log(1);", "utf8");
    writeFileSync(join(plugin, "backup.mjs"), "// cli", "utf8");
    writeFileSync(join(plugin, "package.json"), "{}", "utf8");
    for (const sub of ["lib", "organs", "tools", "tests", "locale"]) {
      mkdirSync(join(plugin, sub), { recursive: true });
    }
    writeFileSync(join(plugin, "lib", "model.mjs"), "export {};", "utf8");
    writeFileSync(join(plugin, "organs", "ledger.mjs"), "export {};", "utf8");
    writeFileSync(join(plugin, "tools", "read.mjs"), "export {};", "utf8");
    writeFileSync(join(plugin, "tests", "selftest.mjs"), "// t", "utf8");
    writeFileSync(join(plugin, "locale", "zh.json"), "{}", "utf8");

    const at = (h) => new Date(2026, 10, 8, h, 0, 0);
    const first = snapshot({ pluginDir: plugin, backupsDir: backups, now: at(10) });
    const batch = join(backups, "20261108-100000");
    check("批次目录存在", existsSync(batch) && first.stamp === "20261108-100000");
    check(
      "批次保留原目录结构",
      existsSync(join(batch, "lib", "model.mjs")) &&
        existsSync(join(batch, "organs", "ledger.mjs")) &&
        existsSync(join(batch, "tests", "selftest.mjs")) &&
        existsSync(join(batch, "locale", "zh.json")),
    );
    check("批次含根文件", existsSync(join(batch, "index.js")) && existsSync(join(batch, "package.json")));
    check("批次不含 backups/", !existsSync(join(batch, "backups")));
    check("批次内容与源文件一致", readFileSync(join(batch, "index.js"), "utf8") === "console.log(1);");

    writeFileSync(join(plugin, "index.js"), "console.log(2);", "utf8");
    snapshot({ pluginDir: plugin, backupsDir: backups, now: at(11) });
    writeFileSync(join(plugin, "index.js"), "console.log(3);", "utf8");
    snapshot({ pluginDir: plugin, backupsDir: backups, now: at(12) });
    const dirs = readdirSync(backups).filter(isBatchName).sort();
    check(
      "三次快照后只剩最近两批",
      dirs.join(",") === "20261108-110000,20261108-120000",
      dirs.join(","),
    );
    check("最旧批次已删", !existsSync(join(backups, "20261108-100000")));
    // 同一棵代码树不重复入库：改前快照与上一轮 gate 的快照内容相同，跳过、只刷新标记。
    const skipped = snapshot({ pluginDir: plugin, backupsDir: backups, now: at(13) });
    check(
      "同一棵树重复快照被跳过",
      skipped.skipped === true &&
        !existsSync(join(backups, "20261108-130000")) &&
        readdirSync(backups).filter(isBatchName).length === 2,
      `skipped=${skipped.skipped} dirs=${readdirSync(backups).filter(isBatchName).join(",")}`,
    );

    // 原子批次：先写 .tmp-* 再改名；残留临时目录不算批次，clean 也不碰它。
    check("快照成功后不留临时目录", readdirSync(backups).filter((n) => n.startsWith(".tmp-")).length === 0);
    mkdirSync(join(backups, ".tmp-old"));
    const old = new Date(2026, 10, 8, 6, 0, 0);
    utimesSync(join(backups, ".tmp-old"), old, old);
    mkdirSync(join(backups, ".tmp-fresh"));
    snapshot({ pluginDir: plugin, backupsDir: backups, now: at(14) });
    check("过期临时目录被扫掉", !existsSync(join(backups, ".tmp-old")));
    check("未过期临时目录保留", existsSync(join(backups, ".tmp-fresh")));
    check(
      "临时目录不算旧格式条目",
      !listLegacy(backups).includes(".tmp-fresh"),
      listLegacy(backups).join(","),
    );
    const listed = listBackups(backups);
    check("list 标出保留且两批都保留", listed.length === 2 && listed.every((row) => row.keep));

    // 旧格式清理
    mkdirSync(join(backups, "docs-20260101-000000"), { recursive: true });
    writeFileSync(join(backups, "index-20260101-000000.js"), "x", "utf8");
    check(
      "旧格式条目可列出",
      listLegacy(backups).includes("docs-20260101-000000") &&
        listLegacy(backups).includes("index-20260101-000000.js"),
    );
    const dry = cleanLegacy({ backupsDir: backups, apply: false });
    check(
      "clean dry-run 不删",
      dry.remove.length === 2 && existsSync(join(backups, "index-20260101-000000.js")),
    );
    const real = cleanLegacy({ backupsDir: backups, apply: true });
    check(
      "clean --apply 删旧格式",
      real.remove.every((name) => !existsSync(join(backups, name))),
    );
    check("clean 不碰批次", readdirSync(backups).filter(isBatchName).length === 2);

    // prune dry-run / apply
    mkdirSync(join(backups, "20261108-090000"), { recursive: true });
    writeFileSync(join(backups, "20261108-090000", "index.js"), "x", "utf8");
    const dryPrune = prune({ backupsDir: backups, apply: false });
    check("prune dry-run 计划删最旧批次", dryPrune.remove.includes("20261108-090000"));
    const realPrune = prune({ backupsDir: backups, apply: true });
    check(
      "prune --apply 删最旧批次",
      realPrune.remove.includes("20261108-090000") &&
        !existsSync(join(backups, "20261108-090000")),
    );
  } finally {
    rmSync(plugin, { recursive: true, force: true });
  }
}

// ②b M-11（2026-12-10 / R3 补缺）：CLI 参数表——`prune --rrot X` 必须 exit 2、一个批次都不删。
// 红例：旧实现手写 indexOf/includes，`--rrot` 被静默忽略 → exit 0 且按默认根删到只剩 2 批
//（fix-c 探针改前逐字：`RED H backup prune --apply --rrot X → exit 2，4 批一个不少 — exit=0 剩 2 批`）。
{
  const dir = mkdtempSync(join(tmpdir(), "backup-cli-"));
  try {
    const plugin = join(dir, "plugin");
    mkdirSync(join(plugin, "backups"), { recursive: true });
    copyFileSync(join(PLUGIN, "backup.mjs"), join(plugin, "backup.mjs"));
    cpSync(join(PLUGIN, "lib"), join(plugin, "lib"), { recursive: true });
    const batchNames = ["20261201-000000", "20261202-000000", "20261203-000000", "20261204-000000"];
    for (const name of batchNames) mkdirSync(join(plugin, "backups", name), { recursive: true });
    const run = (args) =>
      spawnSync(process.execPath, [join(plugin, "backup.mjs"), ...args], {
        encoding: "utf8",
        timeout: 60000,
      });
    const typo = run(["prune", "--apply", "--rrot", "X"]);
    const leftAfterTypo = readdirSync(join(plugin, "backups")).filter(isBatchName).sort();
    check(
      "backup prune --rrot：exit 2，4 批一个不少（M-11）",
      typo.status === 2 && leftAfterTypo.length === batchNames.length,
      `exit=${typo.status} left=${leftAfterTypo.join(",") || "0"} out=${String(typo.stderr ?? typo.stdout ?? "").slice(0, 160)}`,
    );
    // 对照：合法 `--root` 仍删到只剩 2 批——证明上一条数的「4 批」不是恒真。
    const ok = run(["prune", "--apply", "--root", plugin]);
    const leftAfterOk = readdirSync(join(plugin, "backups")).filter(isBatchName).sort();
    check(
      "backup prune --apply --root：exit 0，剩最近两批（对照）",
      ok.status === 0 && leftAfterOk.length === 2,
      `exit=${ok.status} left=${leftAfterOk.join(",")}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ③ 快照完整性校验：缺文件 / 内容不一致都必须点名
{
  const plugin = mkdtempSync(join(tmpdir(), "backup-verify-"));
  const target = join(plugin, "target");
  try {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(plugin, "a.mjs"), "A", "utf8");
    writeFileSync(join(plugin, "b.mjs"), "B", "utf8");
    copyFileSync(join(plugin, "a.mjs"), join(target, "a.mjs"));
    check(
      "快照缺文件会被点名",
      verifySnapshot({ pluginDir: plugin, target, files: ["a.mjs", "b.mjs"] }).join(",") === "b.mjs",
    );
    copyFileSync(join(plugin, "b.mjs"), join(target, "b.mjs"));
    check("文件齐了校验通过", verifySnapshot({ pluginDir: plugin, target, files: ["a.mjs", "b.mjs"] }).length === 0);
    writeFileSync(join(target, "a.mjs"), "X", "utf8");
    check(
      "副本内容不一致会被点名",
      verifySnapshot({ pluginDir: plugin, target, files: ["a.mjs", "b.mjs"] }).join(",") === "a.mjs",
    );
  } finally {
    rmSync(plugin, { recursive: true, force: true });
  }
}

console.log(`\n通过 ${passed} 项，失败 ${failures.length} 项`);
if (failures.length > 0) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exitCode = 1;
}
