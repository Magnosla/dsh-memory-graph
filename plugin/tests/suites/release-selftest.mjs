// 发版纯函数：版本格式/比较、package.json 与 locale 的文本改写；以及「版本单一来源」的端到端。
import { check, PLUGIN, runEach } from "../harness.mjs";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { bumpLocaleVersion, bumpPackageVersion, compareVersions, validVersion } from "../../lib/release.mjs";
import { localTodayDate, validDate } from "../../lib/changelog.mjs";

const PKG = '{\n  "name": "x",\n  "version": "2.0.0",\n  "description": "d"\n}\n';
const ZH = '{ "meta": { "title": "标题", "description": "跨会话记忆图 v2.0.0——说明。" } }\n';
const EN = '{ "meta": { "title": "Title", "description": "Cross-session memory graph v2.0.0 — words." } }\n';

export const covers = [
  "lib/release.mjs",
  "release.mjs",
  "sync-docs.mjs",
  "lib/cli-params.mjs",
  "lib/changelog.mjs",
];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "版本格式",
      "版本比较",
      "package 只改 version 行",
      "package 缺 version 就报",
      "locale 只改第一个 vX",
      "英文同样",
      "locale 缺版本就报",
      "locale 只改 description，不动标题里的版本号",
      "locale 只有标题带版本就报",
      "日期格式与日历值",
      "E-18 localTodayDate 用本地偏移（TZ=UTC → 2026-12-10；TZ=Asia/Tokyo → 2026-12-11）",
      "release：--date 非法 exit 2",
      "release：--date 2026-12-32 exit 2（M-16）",
      "release：未知参数 exit 2",
      "发版单源：sync-docs 把两份 locale 写成 package.json 的版本",
      "发版单源：同一次 sync-docs 刷新手册 auto:version",
      "发版单源：只改 locale 时 --check 红并点名文件",
      "发版单源：release 走完三处版本一致",
      "release：变更记录缺文件 → 说「不存在」，不说「插入失败」（PS-6）",
      "release：package.json 缺文件 → 说「不存在」，不说「解析失败」（PS-6）",
      "changelog --check：非法日历日 exit 2（M-16）",
    ],
    run: async () => {
      await prologue();
      await suiteRun();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}

async function suiteRun() {
  check("版本格式", validVersion("2.11.34") && !validVersion("2.11") && !validVersion("v2.11.34"));
  check("版本比较", compareVersions("2.11.34", "2.11.33") === 1 && compareVersions("2.11.33", "2.11.33") === 0 && compareVersions("2.11.32", "2.11.33") === -1);

  const pkg = bumpPackageVersion(PKG, "2.11.34");
  check("package 只改 version 行", pkg.ok && pkg.text === PKG.replace('"version": "2.0.0"', '"version": "2.11.34"'), pkg.text ?? "");
  check("package 缺 version 就报", bumpPackageVersion("{}\n", "1.0.0").ok === false);

  const zh = bumpLocaleVersion(ZH, "2.11.34");
  check("locale 只改第一个 vX", zh.ok && zh.text.includes("v2.11.34") && !zh.text.includes("v2.0.0"), zh.text ?? "");
  check("英文同样", bumpLocaleVersion(EN, "2.11.34").text.includes("v2.11.34"));
  check("locale 缺版本就报", bumpLocaleVersion("{}", "1.0.0").ok === false);

  // 2026-12-04 审计：原先替换全文第一个 vX.Y.Z——标题里带版本号时改错地方。
  const TITLE_VERSION = '{ "meta": { "title": "v9.9.9 记忆", "description": "图 v2.0.0——说明。" } }\n';
  const bumped = bumpLocaleVersion(TITLE_VERSION, "2.11.34");
  check(
    "locale 只改 description，不动标题里的版本号",
    bumped.ok && bumped.text.includes('"title": "v9.9.9 记忆"') && bumped.text.includes("v2.11.34"),
    bumped.text ?? "",
  );
  check("locale 只有标题带版本就报", bumpLocaleVersion('{ "meta": { "title": "v1.2.3" } }\n', "2.0.0").ok === false);

  check(
    "日期格式与日历值",
    validDate("2026-12-01") && !validDate("2026-02-30") && !validDate("2026-12-1") && !validDate("2026/12/01"),
  );
  // 2026-12-12（P3）：今天日期只有 lib/changelog.mjs 的 localTodayDate 一处，用**本地时区偏移**（不再是固定 +08）。
  // 红例：同一时刻（UTC 17:30）在 TZ=UTC 下应是 2026-12-10，在 TZ=Asia/Tokyo 下是 2026-12-11；固定 +08 会两处都给 11。
  {
    const script = `Date.now = () => Date.parse("2026-12-10T17:30:00.000Z"); const { localTodayDate } = await import(${JSON.stringify(pathToFileURL(join(PLUGIN, "lib/changelog.mjs")).href)}); console.log(localTodayDate());`;
    const runWithTz = (tz) =>
      spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, TZ: tz }, encoding: "utf8" }).stdout.trim();
    const utc = runWithTz("UTC");
    const tokyo = runWithTz("Asia/Tokyo");
    check("E-18 localTodayDate 用本地偏移（TZ=UTC → 2026-12-10；TZ=Asia/Tokyo → 2026-12-11）", utc === "2026-12-10" && tokyo === "2026-12-11", `${utc}/${tokyo}`);
  }
  // 参数表闭合：--date 拼错不再静默用默认日期，而是在写任何文件之前 exit 2。
  const runCli = (args) =>
    spawnSync(process.execPath, [join(PLUGIN, "release.mjs"), ...args], { cwd: PLUGIN, stdio: "ignore" }).status;
  check("release：--date 非法 exit 2", runCli(["--version", "99.0.0", "--notes", "x", "--date", "2026-02-30"]) === 2);
  // M-16（2026-12-10）：形状合法但不是真实日历日——旧实现只查 `^\d{4}-\d{2}-\d{2}$`，会写进去。
  check("release：--date 2026-12-32 exit 2（M-16）", runCli(["--version", "99.0.0", "--notes", "x", "--date", "2026-12-32"]) === 2);
  check("release：未知参数 exit 2", runCli(["--version", "99.0.0", "--notes", "x", "--dat", "2026-12-01"]) === 2);

  // 2026-12-10（待办 §一「发版三处版本的重复」）：单一来源＝package.json，locale 是 sync-docs 的派生物。
  // 全部在临时树里跑（整棵 plugin 拷贝，排除 backups/node_modules），不碰现场文件。
  const tempTree = () => {
    const root = mkdtempSync(join(tmpdir(), "memory-version-"));
    cpSync(PLUGIN, join(root, "plugin"), {
      recursive: true,
      filter: (from) => !/[\\/](backups|node_modules)([\\/]|$)/.test(from),
    });
    cpSync(join(PLUGIN, "..", "手册.md"), join(root, "手册.md"));
    cpSync(join(PLUGIN, "..", "变更记录.md"), join(root, "变更记录.md"));
    // 副本自己要有 data 根：DOC===LIVE_DOC 时 sync-docs 用「文档旁边」的数据根算 auto:areas
    // （lib/paths.mjs 的 DATA_DIR 按插件位置推，于是是临时树下的 data/）。
    mkdirSync(join(root, "data", "memory"), { recursive: true });
    cpSync(join(PLUGIN, "..", "data", "memory", "graph.json"), join(root, "data", "memory", "graph.json"));
    return root;
  };

  // ① 手改 package.json 版本 → sync-docs → 两份 locale 跟随（手改 locale 从此是无效动作）。
  const root = tempTree();
  try {
    const pkgPath = join(root, "plugin", "package.json");
    writeFileSync(pkgPath, `${JSON.stringify({ ...JSON.parse(readFileSync(pkgPath, "utf8")), version: "9.9.1" }, null, 2)}\n`, "utf8");
    const run = spawnSync(process.execPath, [join(root, "plugin", "sync-docs.mjs")], {
      cwd: join(root, "plugin"),
      encoding: "utf8",
      timeout: 120000,
    });
    const zh = readFileSync(join(root, "plugin", "locale", "zh.json"), "utf8");
    const en = readFileSync(join(root, "plugin", "locale", "en.json"), "utf8");
    const doc = readFileSync(join(root, "手册.md"), "utf8");
    check(
      "发版单源：sync-docs 把两份 locale 写成 package.json 的版本",
      run.status === 0 && zh.includes("v9.9.1") && en.includes("v9.9.1"),
      `exit=${run.status} ${(run.stderr ?? "").slice(0, 300)}`,
    );
    check("发版单源：同一次 sync-docs 刷新手册 auto:version", doc.includes("**9.9.1**"), /当前版本[^\n]*/.exec(doc)?.[0] ?? "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // ② 只改 locale → sync-docs --check 红且点名文件（手改 locale 不再是「改了就算」）。
  const root2 = tempTree();
  try {
    const zhPath = join(root2, "plugin", "locale", "zh.json");
    writeFileSync(zhPath, readFileSync(zhPath, "utf8").replace(/v\d+\.\d+\.\d+/, "v0.0.1"), "utf8");
    const run = spawnSync(process.execPath, [join(root2, "plugin", "sync-docs.mjs"), "--check"], {
      cwd: join(root2, "plugin"),
      encoding: "utf8",
      timeout: 120000,
    });
    const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    check(
      "发版单源：只改 locale 时 --check 红并点名文件",
      run.status === 2 && out.includes("locale/zh.json"),
      `exit=${run.status} ${out.slice(0, 400)}`,
    );
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }

  // ③ release 走完：package → 变更记录 → sync-docs，三处版本一致（release 自己不再写 locale）。
  const root3 = tempTree();
  try {
    const run = spawnSync(
      process.execPath,
      [join(root3, "plugin", "release.mjs"), "--version", "9.9.2", "--notes", "发版三处版本单源化", "--date", localTodayDate()],
      { cwd: join(root3, "plugin"), encoding: "utf8", timeout: 120000 },
    );
    const pkg = JSON.parse(readFileSync(join(root3, "plugin", "package.json"), "utf8"));
    const zh = readFileSync(join(root3, "plugin", "locale", "zh.json"), "utf8");
    const en = readFileSync(join(root3, "plugin", "locale", "en.json"), "utf8");
    const log = readFileSync(join(root3, "变更记录.md"), "utf8");
    check(
      "发版单源：release 走完三处版本一致",
      run.status === 0 && pkg.version === "9.9.2" && zh.includes("v9.9.2") && en.includes("v9.9.2") && log.includes("v9.9.2"),
      `exit=${run.status} pkg=${pkg.version} ${(run.stderr ?? "").slice(0, 300)}`,
    );
  } finally {
    rmSync(root3, { recursive: true, force: true });
  }

  // ④ 2026-12-10（PS-6）：readChecked 的 missing 要消费——缺文件说「不存在」，不说「解析失败/插入失败」。
  const runMissing = (mutate) => {
    const root = tempTree();
    try {
      mutate(root);
      const run = spawnSync(process.execPath, [join(root, "plugin", "release.mjs"), "--version", "99.0.0", "--notes", "x"], {
        cwd: join(root, "plugin"),
        encoding: "utf8",
        timeout: 120000,
      });
      return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const missingLog = runMissing((root) => rmSync(join(root, "变更记录.md")));
  check(
    "release：变更记录缺文件 → 说「不存在」，不说「插入失败」（PS-6）",
    missingLog.status === 2 && missingLog.out.includes("变更记录不存在") && !missingLog.out.includes("插入失败"),
    `exit=${missingLog.status} ${missingLog.out.slice(0, 300)}`,
  );
  const missingPkg = runMissing((root) => rmSync(join(root, "plugin", "package.json")));
  check(
    "release：package.json 缺文件 → 说「不存在」，不说「解析失败」（PS-6）",
    missingPkg.status === 2 && missingPkg.out.includes("package.json 不存在") && !missingPkg.out.includes("package.json 解析失败"),
    `exit=${missingPkg.status} ${missingPkg.out.slice(0, 300)}`,
  );

  // ⑤ M-16：根 changelog.mjs 的 --check 也要拒非法日历日（旧实现只查形状 → exit 0）。
  // 红例：把一条 `| 2026-12-32 | … |` 插到主表标记前；判据在 lib/changelog.mjs 的 validDate。
  const root4 = tempTree();
  try {
    const logPath = join(root4, "变更记录.md");
    const logText = readFileSync(logPath, "utf8");
    const marker = "<!-- 变更记录主表到此为止";
    const at = logText.indexOf(marker);
    if (at < 0) throw new Error("临时副本的 变更记录.md 里没有主表标记");
    writeFileSync(logPath, `${logText.slice(0, at)}| 2026-12-32 | v9.9.9 | bad |\n${logText.slice(at)}`, "utf8");
    const run = spawnSync(process.execPath, [join(root4, "plugin", "changelog.mjs"), "--check"], {
      cwd: join(root4, "plugin"),
      encoding: "utf8",
      timeout: 120000,
    });
    const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    check(
      "changelog --check：非法日历日 exit 2（M-16）",
      run.status === 2 && out.includes("2026-12-32"),
      `exit=${run.status} ${out.slice(0, 300)}`,
    );
  } finally {
    rmSync(root4, { recursive: true, force: true });
  }
}
