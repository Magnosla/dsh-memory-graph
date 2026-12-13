// 批8 wiring：covers 证据索引。当前以「报告 + 红证」接入 policy：
// - 真实树：打印缺直接证据的条目数（报告模式；硬红口径待 lead 裁定，见 tmp/12.13/reports/covers-evidence.md）；
// - 合成输入：必须红（假 covers / 删证据）。
// 注意：这里不 import tests/suite-list.mjs——避免把 suite-list 变成「可达测试脚本」，
// 撞 affected 的归属表不变量（tests 图会把 suite 的静态 import 当边）。covers 直接读套件源码。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { coversEvidenceProblems } from "./covers-evidence-scan.mjs";

/** 从套件源码里取 `export const covers = [...]`（与 suite-list 同源，但不建立 import 边）。 */
export function coversOf(source) {
  const match = /export\s+const\s+covers\s*=\s*\[([\s\S]*?)\]/.exec(String(source));
  if (match === null) return [];
  return [...match[1].matchAll(/"([^"]+)"/g)].map((hit) => hit[1]);
}

export function suiteSources(pluginDir) {
  const dir = join(pluginDir, "tests", "suites");
  return readdirSync(dir)
    .filter((name) => name.endsWith("-selftest.mjs"))
    .sort()
    .map((name) => {
      const source = readFileSync(join(dir, name), "utf8");
      return { name: name.replace(/-selftest\.mjs$/, ""), covers: coversOf(source), source };
    });
}

export function realProblems(pluginDir) {
  return coversEvidenceProblems({ suites: suiteSources(pluginDir) });
}
