// 断言名的字面量扫描（唯一出处）：tests/selftest.mjs 的重名校验与 gate 的 expect 名核对共用。
//
// 2026-12-12（§L 前置 5 + 更正）：断言名有两种写法——
//   ① 直接 check("…")：duplicateCheckNames 只认这一种（重名判定）；
//   ② 表驱动/循环：名字作为数组元素或参数传给 check(name…)（messages / relations / host-boundary / contract-smoke）。
// 因此 literalCheckNames 的扫描面是 **tests/ 下所有 .mjs 的字符串字面量**（剥注释后）；它只回答「这个名字是否真的
// 存在于测试源码里」这个真伪谓词，不承担「是否被执行到」的判定（后者由输出/套件选择负责）。模板拼的名字（含 ${）跳过。
import { readdirSync } from "./fs-kernel.mjs";
import { readText } from "./text-io.mjs";
import { join } from "node:path";
import { sanitize } from "./policy-scan.mjs";

const LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
const CHECK_PATTERNS = [
  /\bcheck\(\s*"((?:[^"\\]|\\.)*)"/g,
  /\bcheck\(\s*'((?:[^'\\]|\\.)*)'/g,
  /\bcheck\(\s*`((?:[^`\\]|\\.)*)`/g,
];

function testFiles(pluginDir) {
  const files = [];
  const walk = (rel) => {
    let entries;
    try {
      entries = readdirSync(join(pluginDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith(".mjs") && next !== "tests/mutate-check.mjs") files.push(next);
    }
  };
  walk("tests");
  return files.sort();
}

/** 全部字面量断言候选（tests/ 所有字符串字面量，剥注释；跳过含 ${ 的模板）。 */
export function literalCheckNames(pluginDir) {
  const names = new Set();
  for (const file of testFiles(pluginDir)) {
    const text = sanitize(readText(join(pluginDir, file)), { keepStrings: true, keepRegex: true });
    for (const match of text.matchAll(LITERAL)) {
      const value = match[2];
      if (value === "" || value.includes("${")) continue;
      names.add(value);
    }
  }
  return [...names];
}

/** 重名清单：[{ name, at, file }]——只认套件里直接 check("…") 的字面量。 */
export function duplicateCheckNames(pluginDir) {
  const seen = new Map();
  const duplicates = [];
  for (const file of testFiles(pluginDir)) {
    if (!file.includes("/suites/")) continue;
    const text = readText(join(pluginDir, file));
    for (const pattern of CHECK_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        const name = match[1];
        if (name.includes("${")) continue;
        const at = seen.get(name);
        if (at !== undefined) duplicates.push({ name, at, file });
        else seen.set(name, file);
      }
    }
  }
  return duplicates;
}
