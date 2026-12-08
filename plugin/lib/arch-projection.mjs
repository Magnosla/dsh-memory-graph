// 架构投影：架构.md 里「有哪些文件、各自干什么、有哪些工具」不手抄，从源码现算。
// 手写区只留判据、规则、决策；名单由 `sync-docs.mjs` 写进 `<!-- auto:arch -->` 区，
// gate 的 doc-check 每次都核对——名字漂了直接红，不靠记性。
//
// 粒度：lib/ 与根脚本只报数量（它们不是角色，读 file-map.json 看全量）；
// organs/ domains/ tools/ wire/ 逐文件列导出，因为「谁有什么职责」正是读者要查的。
import { existsSync, readdirSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { readText } from "./text-io.mjs";
import { LAYERS } from "./layers.mjs";

const RUNTIME = LAYERS.map(({ dir, role }) => [dir, role]);

const exportsOf = (src) =>
  [...src.matchAll(/export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z0-9_$]+)/g)].map((m) => m[1]);

/** auto:arch 区的正文（不含标记本身）。 */
export function archRegionBody({ pluginDir }) {
  const lines = [];
  for (const [dir, role] of RUNTIME) {
    const abs = join(pluginDir, dir);
    if (!existsSync(abs)) continue;
    const files = readdirSync(abs).filter((n) => n.endsWith(".mjs")).sort();
    lines.push(`**\`${dir}/\`** —— ${role}`);
    for (const file of files) {
      const ex = exportsOf(readText(join(abs, file)));
      lines.push(`- \`${dir}/${file}\`${ex.length > 0 ? ` → ${ex.map((id) => `\`${id}\``).join("、")}` : ""}`);
    }
    lines.push("");
  }

  const toolsAbs = join(pluginDir, "tools");
  const toolRows = [];
  if (existsSync(toolsAbs)) {
    for (const file of readdirSync(toolsAbs).filter((n) => n.endsWith(".mjs")).sort()) {
      const src = readText(join(toolsAbs, file));
      for (const hit of src.matchAll(/\bname:\s*"((?:memory_[a-z_]+)|diary_write)"/g)) {
        toolRows.push(`\`${hit[1]}\` → \`tools/${file}\``);
      }
    }
  }
  lines.push(`**工具**（${toolRows.length}）`, ...toolRows.map((row) => `- ${row}`), "");

  const libs = existsSync(join(pluginDir, "lib"))
    ? readdirSync(join(pluginDir, "lib")).filter((n) => n.endsWith(".mjs")).length
    : 0;
  const roots = readdirSync(pluginDir).filter((n) => /\.(mjs|js)$/.test(n)).sort();
  lines.push(
    `**\`lib/\`** —— 无状态叶子：${libs} 个文件（逐个见 \`file-map.json\`，这里只报数量）。`,
    `**根目录** —— 入口与工作台：${roots.map((n) => `\`${n}\``).join("、")}。`,
    "",
    "> 本区由 `lib/arch-projection.mjs` 从源码现算，`sync-docs.mjs` 写；gate 的 doc-check 核对。**别手改**。",
  );
  return lines.join("\n");
}
