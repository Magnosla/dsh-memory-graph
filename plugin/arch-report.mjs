#!/usr/bin/env node
// 架构投影按需打印：层 / 文件 / 导出 / 工具。**不写进 架构.md**——投影是给运行者查的，
// 放在文档里只会占注意力；完整文件清单仍由 file-map.json 承担。
//
// --calls [--value=<id>]：打印每个契约值的调用点（值 → n 文件 / m 调用点；未声明的打 ??）。
// 用途来自 lib/contracts.mjs 的 refs；调用点由 lib/call-sites.mjs 从源码算。
import { existsSync, readdirSync } from "./lib/fs-kernel.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { archRegionBody } from "./lib/arch-projection.mjs";
import { OUTPUTS } from "./lib/contracts.mjs";
import { callersOf, importersOf } from "./lib/call-sites.mjs";
import { GATED_DIRS } from "./lib/layers.mjs";
import { posixPath } from "./lib/guard-path.mjs";
import { enforceCli } from "./lib/cli-args.mjs";

const ARCH_SPEC = {
  flags: [
    { name: "calls", type: "boolean" },
    { name: "value", type: "string" },
  ],
  positionals: [{ name: "rest", rest: true }],
};
const ARCH_CLI = enforceCli(process.argv.slice(2), ARCH_SPEC);
import { readText } from "./lib/text-io.mjs";

const PLUGIN = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const valueArg = argv.find((arg) => arg.startsWith("--value="));
const only = valueArg === undefined ? "" : valueArg.slice("--value=".length);

function walk(dir, prefix, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, rel, out);
    else out.push({ file: posixPath(rel), source: readText(full) });
  }
}

if (argv.includes("--calls")) {
  const files = [];
  for (const name of readdirSync(PLUGIN)) {
    if (!/\.(mjs|js)$/.test(name)) continue;
    files.push({ file: name, source: readText(join(PLUGIN, name)) });
  }
  for (const dir of GATED_DIRS) walk(join(PLUGIN, dir), dir, files);
  for (const [id, def] of Object.entries(OUTPUTS)) {
    if (only !== "" && id !== only) continue;
    if (typeof def?.export !== "string" || def.export === "") continue;
    const hits = callersOf(def.export, files).filter((hit) => hit.file !== def.producer);
    const what = new Map(
      (Array.isArray(def.refs) ? def.refs : []).map((ref) => [String(ref?.file ?? ""), String(ref?.what ?? "")]),
    );
    const fileCount = new Set(hits.map((hit) => hit.file)).size;
    console.log(`\n${id} → ${fileCount} 个文件 / ${hits.length} 个调用点（${def.export}）`);
    for (const hit of hits) {
      console.log(`  ${hit.file}:${hit.line}  ${what.get(hit.file) ?? "?? 未在 refs 声明"}`);
    }
    const refs = new Set((Array.isArray(def.refs) ? def.refs : []).map((ref) => String(ref?.file ?? "")));
    const importers = importersOf(def.producer, files).filter((file) => file !== def.producer && !refs.has(file));
    if (importers.length > 0) {
      console.log(`  ⚠ 未声明但 import 了生产者（报告，不进门）：${importers.join("、")}`);
    }
  }
  process.exit(0);
}

console.log(archRegionBody({ pluginDir: PLUGIN }));
