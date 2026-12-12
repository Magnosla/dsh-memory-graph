#!/usr/bin/env node
// 生成「记忆系统-代码全览.txt」：把 plugin/ 下的代码按依赖顺序拼成可搜索文本。
//
// 用法：
//   node code-overview.mjs                     写默认全览（工作区\记忆系统-代码全览.txt）
//   node code-overview.mjs --out <文件>        指定输出文件
//   node code-overview.mjs --root <目录>       指定插件目录（默认本文件所在目录）
//   node code-overview.mjs --dry-run           只打印统计，不写文件
//
// 只取代码：index → organs → tools → lib → domains → client → wire → 根脚本 → package/cordis → tests（递归，含 suites 与 verify）。
// 不含 backups/、locale/、icon.svg；数据与文档不在这里。
import { existsSync, mkdirSync, readdirSync, statSync } from "./lib/fs-kernel.mjs";
import { dirname, join, resolve } from "node:path";
import { PATCH_FILE, clientName, entryName, packageJsonName, packageJsonPath } from "./lib/paths.mjs";
import { fileURLToPath } from "node:url";
import { readJson, readText, writeText } from "./lib/text-io.mjs";
import { enforceCli } from "./lib/cli-args.mjs";

const CODE_OVERVIEW_SPEC = {
  flags: [
    { name: "out", type: "string" },
    { name: "root", type: "string" },
    { name: "dry-run", type: "boolean" },
  ],
  positionals: [{ name: "rest", rest: true }],
};
enforceCli(process.argv.slice(2), CODE_OVERVIEW_SPEC);

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function arg(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && typeof argv[index + 1] === "string" ? argv[index + 1] : fallback;
}

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(
    [
      "用法：node code-overview.mjs [--out <文件>] [--root <插件目录>] [--dry-run]",
      "  默认输出：工作区\\记忆系统-代码全览.txt",
      "  只收代码与包清单；不含 backups/、locale/、icon.svg。",
    ].join("\n"),
  );
  process.exit(0);
}

const pluginDir = resolve(arg("--root", HERE));
const out = resolve(arg("--out", join(HERE, "..", "..", "..", "记忆系统-代码全览.txt")));
const dryRun = argv.includes("--dry-run");

function listDir(sub) {
  // 递归：lib/verify、tests/verify 这类子目录曾整层漏在「全览」外
  // （2026-11-23 发现）——漏一层等于交出去一份不完整的全览，外部评审就看不到判定链。
  const dir = join(pluginDir, sub);
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(abs, entry.name), next);
      else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(next);
    }
  };
  walk(dir, sub);
  return out.sort();
}

// 根目录脚本：显式排掉入口/客户端/包清单，其余自动收进来（新脚本不必再改这里）。
// 点文件（`.gate-baseline.json` 这类运行状态）不是源码：它每轮 gate 都变，收进全览等于
// 把一份哈希表塞给读者，也让「重生成时 diff 核对」失去意义（2026-12-02）。
const rootScripts = readdirSync(pluginDir)
  .filter((name) => /\.(mjs|js|json|yml)$/.test(name) && !name.startsWith("."))
  .filter((name) => ![entryName(), clientName(), packageJsonName(), PATCH_FILE].includes(name))
  .filter((name) => statSync(join(pluginDir, name)).isFile())
  .sort();

const files = [
  entryName(),
  ...listDir("organs"),
  ...listDir("tools"),
  ...listDir("lib"),
  ...listDir("immunity"),
  ...listDir("domains"),
  clientName(),
  ...listDir("wire"),
  ...rootScripts,
  packageJsonName(),
  PATCH_FILE,
  ...listDir("tests"),
].filter((rel) => existsSync(join(pluginDir, rel)));

function countLines(text) {
  if (text.length === 0) return 0;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

const entries = files.map((rel) => {
  const text = readText(join(pluginDir, rel)).replace(/\r\n/g, "\n");
  return { rel, text, lines: countLines(text), bytes: Buffer.byteLength(text, "utf8") };
});

function renderEntries(list) {
  return list
    .map((entry) => `// ===== file: ${entry.rel} =====\n${entry.text}${entry.text.endsWith("\n") ? "" : "\n"}`)
    .join("\n");
}

const packageJson = readJson(packageJsonPath(pluginDir));
const now = new Date();
const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
const totalLines = entries.reduce((sum, entry) => sum + entry.lines, 0);
const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
const totalKb = (totalBytes / 1024).toFixed(1);

const list = entries
  .map(
    (entry) =>
      `${entry.rel.padEnd(30)} ${String(entry.lines).padStart(5)} 行 ${(entry.bytes / 1024).toFixed(1).padStart(7)} KB`,
  )
  .join("\n");

const header = [
  "记忆插件（@local/dsh-memory-graph）代码全览",
  `生成时间：${date}（自动生成；v${packageJson.version}）    源目录：_AI协作区\\记忆系统\\plugin\\`,
  "",
  "这是零依赖的本地插件包（link: 安装，不经过 npm）。入口 index.js 是组合根 + 流程编排；",
  "纯函数在 lib\\；有状态器官在 organs\\（图器官 ledger/areas；支撑器官 usage/turnkind/injection/diary；",
  "域 recall/write）；工具适配器在 tools\\；宿主边界在 wire\\（投影/命令/路由），index 只登记。不 import 任何 @deepseek-ai/* 包。",
  "",
  "不含：数据（data\\）、文档（协议/总则/手册/评审与设计/架构/变更记录）、历史（backups\\）、资源（locale\\、icon.svg）。",
  "文件之间用「// ===== file: 路径 =====」分隔；顺序按依赖：入口 → 器官 → 工具 → 纯函数库 → 客户端 → 宿主接线（wire）→ 命令行脚本 → 包清单 → 自检（tests，含 suites 与 verify）。",
  "",
  `文件清单（共 ${entries.length} 个，${totalLines} 行，约 ${totalKb} KB）：`,
  list,
  "",
  "=".repeat(80),
  "",
].join("\n");

const text = `${header}${renderEntries(entries)}`;

if (dryRun) {
  console.log(`将生成 ${out}（${entries.length} 个文件，${totalLines} 行，约 ${totalKb} KB）。`);
} else {
  mkdirSync(dirname(out), { recursive: true });
  writeText(out, text);
  console.log(`已生成 ${out}（${entries.length} 个文件，${totalLines} 行，约 ${totalKb} KB）。`);
}
