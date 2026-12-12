// 开关（env / config 项）的自动对账，替代「定期全仓手扫死开关」。
// 为什么需要：没有读者的开关不报错——`config?.maintainance` 拼错就是静默失效，维护工具
// 永远不注册，而文档照旧承诺（外部参考里 CONTENT_MAX_CHARS 就是文档承诺、代码无读者）。
// 口径与 params.json 相同：登记表 switches.json 是唯一事实源，四个方向都查：
//   1. 生产文件里读到 process.env.X / config.X，却没在 switches.json 登记；
//   2. switches.json 登记了，但声明的 file 里找不到读者（死开关/搬家没改登记）；
//   3. 手册/评审/协议里写出的 DSH_* 或 config.<key> 没有登记（文档在承诺不存在的开关）；
//   4. 声明 single 的 env，除登记文件外还有读者（第二读口；2026-12-07 起数据根 env 用这条）。
// 注释不算读者：否则注释里的 config.x 能替死开关作证。
// data 段（数据文件键）不在这里对账——由 tests/decl/config.mjs 用 reader+pattern 校验；
// 只跑 switch-check（如 policy 套件）时不覆盖它，别以为数据键也被查了。

import { existsSync, readdirSync } from "./fs-kernel.mjs";
import { join, relative } from "node:path";
import { readJson, readText } from "./text-io.mjs";
import { sanitize } from "./policy-scan.mjs";
import { GATED_DIRS } from "./layers.mjs";
import { posixPath } from "./guard-path.mjs";

const DOC_FILES = ["手册.md", "评审与设计.md", "协议.md"];
// 2026-12-12（批 C21b）：扫描口径导出给配置接入点（tests/decl/config.mjs）复用——
// 「生产文件」与「注释不算读者」两件事只在这份实现里定义，不在接入点再抄一遍。
export const ENV_READ = /process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
export const CONFIG_READ = /(?<![\w.])config\s*\??\.\s*([A-Za-z_][A-Za-z0-9_]*)/g;

export function stripComments(source) {
  // 2026-12-02（W-3）：原先只剥整行注释，行尾 `// config.x` 会被当成真读者，把死开关洗白。
  // 不再自己写第二份注释识别——复用 policy-scan 的词法 sanitize（它连字符串一起空白化，
  // 而读者本来就该是代码不是字符串）。
  return sanitize(source);
}

export function stripCommentsKeepStrings(source) {
  // 2026-12-04：`process.env["X"]` 的字符串会被 sanitize 挖空 → 方括号读法以前恒不命中；
  // 注释仍由 sanitize 的注释分支剥掉，不会把注释里的写法洗成读者。
  return sanitize(source, { keepStrings: true });
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

/** 会被加载或执行的生产文件：根脚本 + lib/organs/tools/wire。tests/ 不算（测试读开关不证明它活着）。 */
export function productionFiles(pluginDir) {
  const files = readdirSync(pluginDir).filter((name) => /\.(mjs|js)$/.test(name));
  for (const dir of GATED_DIRS) {
    for (const abs of walk(join(pluginDir, dir))) files.push(posixPath(relative(pluginDir, abs)));
  }
  return files.sort();
}

/** 返回问题清单；空数组 = 三个方向都对得上。 */
export function checkSwitches(pluginDir, options = {}) {
  const switchesPath = options.switchesPath ?? join(pluginDir, "switches.json");
  const docsDir = options.docsDir ?? join(pluginDir, "..");
  if (!existsSync(switchesPath)) return ["switches.json 不存在"];
  let table;
  try {
    table = readJson(switchesPath) ?? {};
  } catch {
    return ["switches.json 读不了（不是合法 JSON）"];
  }
  const env = table.env ?? {};
  const config = table.config ?? {};
  const readers = new Map();
  const add = (key, file) => {
    if (!readers.has(key)) readers.set(key, new Set());
    readers.get(key).add(file);
  };
  const ENV_BRACKET = /process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
  for (const rel of productionFiles(pluginDir)) {
    const raw = readText(join(pluginDir, rel));
    const code = stripComments(raw);
    for (const hit of code.matchAll(ENV_READ)) add(`env:${hit[1] ?? hit[2]}`, rel);
    for (const hit of code.matchAll(CONFIG_READ)) add(`config:${hit[1]}`, rel);
    // 方括号形态单独扫（保留字符串的那份）：注释已被剥掉，不会把死开关洗白。
    for (const hit of stripCommentsKeepStrings(raw).matchAll(ENV_BRACKET)) add(`env:${hit[1]}`, rel);
  }
  const problems = [];
  // 1) 代码读了但没登记
  for (const key of [...readers.keys()].sort()) {
    const cut = key.indexOf(":");
    const kind = key.slice(0, cut);
    const name = key.slice(cut + 1);
    const known = kind === "env" ? env[name] : config[name];
    if (known === undefined) {
      problems.push(`未登记开关 ${kind}:${name}（读者 ${[...readers.get(key)].join("、")}）——补进 switches.json`);
    }
  }
  // 2) 登记了但声明的文件里没有读者
  for (const [name, spec] of Object.entries(env)) {
    const files = readers.get(`env:${name}`);
    if (!files?.has(spec?.file)) problems.push(`死开关 env:${name}（${spec?.file ?? "缺 file"} 里没有读者）`);
  }
  for (const [name, spec] of Object.entries(config)) {
    const files = readers.get(`config:${name}`);
    if (!files?.has(spec?.file)) problems.push(`死开关 config:${name}（${spec?.file ?? "缺 file"} 里没有读者）`);
  }
  // 4) single：只许登记文件读——别的文件也读就是第二读口（2026-12-07，数据根 env）。
  for (const [name, spec] of Object.entries(env)) {
    if (spec?.single !== true) continue;
    for (const file of readers.get(`env:${name}`) ?? []) {
      if (file !== spec.file) problems.push(`env:${name} 声明了 single（只许 ${spec.file} 读），但 ${file} 也在读`);
    }
  }
  // 3) 文档承诺了没登记的开关
  for (const doc of DOC_FILES) {
    const path = join(docsDir, doc);
    if (!existsSync(path)) continue;
    const text = readText(path);
    for (const hit of text.matchAll(/\bDSH_[A-Z0-9_]+\b/g)) {
      if (env[hit[0]] === undefined) problems.push(`文档承诺了没登记的 env：${hit[0]}（${doc}）`);
    }
    for (const hit of text.matchAll(/(?<![\w.])config\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (config[hit[1]] === undefined) problems.push(`文档承诺了没登记的 config 项：${hit[1]}（${doc}）`);
    }
  }
  return [...new Set(problems)];
}
