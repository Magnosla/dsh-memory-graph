// 一次性初始化：建 data/ 下的空图、区种子与注入清单。
// 已存在的文件一律跳过——重复跑不会覆盖你的记忆。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
// 2026-12-04：数据根可用 DSH_MEMORY_DATA 覆盖（与插件同一个变量），相对路径按 cwd 解析成绝对路径。
const DATA = process.env.DSH_MEMORY_DATA?.trim() ? resolve(process.env.DSH_MEMORY_DATA.trim()) : join(ROOT, "data");
const MEMORY = join(DATA, "memory");
const DIARY = join(DATA, "diary");

mkdirSync(MEMORY, { recursive: true });
mkdirSync(DIARY, { recursive: true });

function writeIfMissing(file, content) {
  if (existsSync(file)) {
    console.log(`跳过（已存在）：${file}`);
    return;
  }
  writeFileSync(file, content, "utf8");
  console.log(`创建：${file}`);
}

// 空图：fail-closed——缺图是故障，插件不会把空目录当空库顺手创建。
writeIfMissing(
  join(MEMORY, "graph.json"),
  JSON.stringify({ version: 1, nodes: [], areas: { defs: {}, removed: [] } }) + "\n",
);

// 区种子：只有一个默认公共区。按需在 data/memory/areas.json 里增删。
writeIfMissing(
  join(MEMORY, "areas.json"),
  JSON.stringify(
    {
      defaultPublic: ["通用"],
      areas: [
        {
          id: "通用",
          layer: "public",
          desc: "默认分区：没有更合适的分区时放这里",
          keywords: ["通用", "杂项"],
        },
      ],
    },
    null,
    2,
  ) + "\n",
);

// 注入清单：路径必须是绝对路径（宿主从任意 cwd 启动）。
writeIfMissing(
  join(MEMORY, "inject.json"),
  JSON.stringify(
    {
      budgetChars: 6400,
      protocol: {
        label: "协议（记忆 / 日记）",
        path: join(ROOT, "docs", "protocol.md"),
        maxChars: 4000,
      },
      authority: { title: "权威区（按需）", files: [] },
    },
    null,
    2,
  ) + "\n",
);

// 日记索引：空文件即可，插件按行追加。
writeIfMissing(join(DIARY, "index.jsonl"), "");

console.log(`
完成。下一步：
  1. 在 DSH profile 的 package.json 里加依赖：  "dsh-memory-graph": "link:<本仓库绝对路径>/plugin"
     并把它加进 dsh.profile.bundles。
  2. 重启 DSH（或新开会话）让插件加载。
  3. 数据目录：${DATA}（默认为本仓库的 data/；想放别处就设环境变量 DSH_MEMORY_DATA）。
`);
