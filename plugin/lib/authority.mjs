// 权威区按需读取：清单是 inject.json 的 authority.files，正文只在 memory_authority 调用时读。
// 2026-11-21：总则不再常驻注入（省 1.3k 字符），改成按需工具；这份文件负责"读哪、切哪节"。
import { readText } from "./text-io.mjs";
import { readManifest } from "./inject-read.mjs";

/** 权威区的第一个文件（当前只有 00_总则.md）。读不到清单就明说，不静默返回空。 */
export function authoritySource(manifestPath) {
  const read = readManifest(manifestPath);
  // 2026-12-05（低15）：工具错误文案不带数据目录/临时文件全路径——换机器、换安装位置时那些路径只会误导。
  if (!read.ok) throw new Error("读不到注入清单（inject.json）：检查记忆数据目录里的清单是否存在、能否解析。");
  const entries = Array.isArray(read.manifest?.authority?.files) ? read.manifest.authority.files : [];
  const first = entries[0];
  if (first === undefined) throw new Error("注入清单里没有 authority.files；权威区没有来源。");
  // 2026-12-04 已核「空 path 会被报成 ENOENT」不成立：唯一消费者 tools/authority.mjs 先判
  // `source.path === ""` 并抛「权威区路径为空：检查 inject.json 的 authority.files」，走不到 readText("")。
  return { label: String(first.label ?? "权威区"), path: String(first.path ?? "") };
}

/** 读一个文件并按 `## 一/二/三` 切节。section 为空给全文；找不到这一节就报可用项。 */
export function authorityText(path, section) {
  let text;
  try {
    text = readText(path);
  } catch {
    // 2026-12-05（低15）：不把数据目录/临时文件全路径塞进工具错误文案。
    throw new Error("读不到权威区正文：文件缺失或不是 UTF-8。检查 inject.json 的 authority.files 指向。");
  }
  const key = String(section ?? "").trim();
  if (key === "") return text;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s/.test(line) && line.includes(key));
  if (start < 0) throw new Error(`没有这一节：${key}。可用：一（边界与权限）/ 二（五层结构）/ 三（冲突裁决）。`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}
