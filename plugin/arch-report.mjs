#!/usr/bin/env node
// 架构投影按需打印：层 / 文件 / 导出 / 工具。**不写进 架构.md**——投影是给运行者查的，
// 放在文档里只会占注意力；完整文件清单仍由 file-map.json 承担。
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { archRegionBody } from "./lib/arch-projection.mjs";

console.log(archRegionBody({ pluginDir: dirname(fileURLToPath(import.meta.url)) }));
