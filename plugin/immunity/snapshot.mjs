#!/usr/bin/env node
// 快照 CLI（验证工作台）：拍一批插件树，成功后置「这一轮已备份」。
// 为什么是子进程：运行时守卫不许写状态（B 案）——拍完由这里置标，运行时只读。
// 用法：node immunity/snapshot.mjs
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../lib/backup.mjs";
import { setMarker } from "./state.mjs";

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)));

try {
  snapshot({ pluginDir: PLUGIN, backupsDir: join(PLUGIN, "backups") });
  setMarker(PLUGIN, Date.now());
} catch (error) {
  console.error(`快照失败：${String(error?.message ?? error)}`);
  process.exit(1);
}
