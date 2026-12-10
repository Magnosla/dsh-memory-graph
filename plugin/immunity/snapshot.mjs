#!/usr/bin/env node
// 快照 CLI（验证工作台）：拍一批插件树，成功后置「这一轮已备份」。
// 为什么是子进程：运行时守卫不许写状态（B 案）——拍完由这里置标，运行时只读。
// 用法：node immunity/snapshot.mjs [--root <插件树>] [--backups <目录>]
// 2026-12-05（B-4）：树与备份目录可显式传入；守卫工厂不再给两个被忽略的参数。
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../lib/backup.mjs";
import { parseParams } from "../lib/cli-params.mjs";
import { setMarker } from "./state.mjs";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
// 参数表唯一出口 lib/cli-params.mjs（2026-12-10 M-11）：原先手写循环只查「认不认识」，
// 重复给的参数 last-wins（`--backups a --backups b` 静默只认 b）；现在未知/重复/缺值一律 exit 2。
const params = parseParams(process.argv.slice(2), {
  known: new Set(["--root", "--backups"]),
  usage: "node immunity/snapshot.mjs [--root <插件树>] [--backups <目录>]",
});
const ROOT = params.has("--root") ? resolve(String(params.get("--root"))) : HERE;
const BACKUPS = params.has("--backups") ? resolve(String(params.get("--backups"))) : join(ROOT, "backups");

try {
  snapshot({ pluginDir: ROOT, backupsDir: BACKUPS });
  setMarker(ROOT, Date.now());
} catch (error) {
  console.error(`快照失败：${String(error?.message ?? error)}`);
  process.exit(1);
}
