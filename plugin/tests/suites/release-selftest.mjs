// 发版纯函数：版本格式/比较、package.json 与 locale 的文本改写。
import { check, PLUGIN, runEach } from "../harness.mjs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { bumpLocaleVersion, bumpPackageVersion, compareVersions, validDate, validVersion } from "../../lib/release.mjs";

const PKG = '{\n  "name": "x",\n  "version": "2.0.0",\n  "description": "d"\n}\n';
const ZH = '{ "meta": { "title": "标题", "description": "跨会话记忆图 v2.0.0——说明。" } }\n';
const EN = '{ "meta": { "title": "Title", "description": "Cross-session memory graph v2.0.0 — words." } }\n';

export const covers = ["lib/release.mjs"];

export async function run() {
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
  // 参数表闭合：--date 拼错不再静默用默认日期，而是在写任何文件之前 exit 2。
  const runCli = (args) =>
    spawnSync(process.execPath, [join(PLUGIN, "release.mjs"), ...args], { cwd: PLUGIN, stdio: "ignore" }).status;
  check("release：--date 非法 exit 2", runCli(["--version", "99.0.0", "--notes", "x", "--date", "2026-02-30"]) === 2);
  check("release：未知参数 exit 2", runCli(["--version", "99.0.0", "--notes", "x", "--dat", "2026-12-01"]) === 2);
}
