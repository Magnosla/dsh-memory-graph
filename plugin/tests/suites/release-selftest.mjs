// 发版纯函数：版本格式/比较、package.json 与 locale 的文本改写。
import { check, runEach } from "../harness.mjs";
import { bumpLocaleVersion, bumpPackageVersion, compareVersions, validVersion } from "../../lib/release.mjs";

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
}
