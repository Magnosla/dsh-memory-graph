#!/usr/bin/env node
// 快照 CLI（验证工作台）：拍一批插件树，成功后置「这一轮已备份」。
// 为什么是子进程：运行时守卫不许写状态（B 案）——拍完由这里置标，运行时只读。
// 用法：node immunity/snapshot.mjs [--root <插件树>] [--backups <目录>]
// 2026-12-05（B-4）：树与备份目录可显式传入；守卫工厂不再给两个被忽略的参数。
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../lib/backup.mjs";
import { setMarker } from "./state.mjs";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const KNOWN = new Set(["--root", "--backups"]);
const values = new Map();
const argv = process.argv.slice(2);
// 参数表闭合：拼错不再静默退回自身树。
for (let i = 0; i < argv.length; i += 1) {
  const token = argv[i];
  if (!KNOWN.has(token)) {
    console.error(`不认识的参数：${token}（可用：--root、--backups）`);
    process.exit(2);
  }
  const value = argv[i + 1];
  if (typeof value !== "string" || value.startsWith("--")) {
    console.error(`${token} 缺值`);
    process.exit(2);
  }
  values.set(token, value);
  i += 1;
}
const ROOT = values.has("--root") ? resolve(values.get("--root")) : HERE;
const BACKUPS = values.has("--backups") ? resolve(values.get("--backups")) : join(ROOT, "backups");

try {
  snapshot({ pluginDir: ROOT, backupsDir: BACKUPS });
  setMarker(ROOT, Date.now());
} catch (error) {
  console.error(`快照失败：${String(error?.message ?? error)}`);
  process.exit(1);
}
