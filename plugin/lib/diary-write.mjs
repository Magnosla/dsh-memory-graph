// 日记索引的解析与读取（唯一实现）；写入在 organs/diary-write.mjs（2026-11-25 搬走，待办 19）。
// 「一行算不算存在」与「坏行之后怎么办」仍只有一份：CLI 与插件都调 parseDiaryIndex。
import { existsSync } from "./fs-kernel.mjs";
import { readText } from "./text-io.mjs";

const ID_RE = /^d-[0-9a-zA-Z-]{1,64}$/;
const FILE_RE = /^\d{4}-\d{2}-\d{2}(-[^\\/]+)?\.md$/;
function safeId(id) {
  return typeof id === "string" && ID_RE.test(id) && !id.includes("..");
}
/** 日记条目文件名判据（唯一定义）：索引行的 file 与 CLI 的回收站删除判据（diary.mjs 的 purge）都调它。
 *  形如 `YYYY-MM-DD[-后缀].md`；不带分隔符、不带 ..；写侧生成的 `YYYY-MM-DD-d-<uuid>.md` 也走这里。 */
export function isDiaryFileName(file) {
  return (
    typeof file === "string" &&
    FILE_RE.test(file) &&
    !file.includes("..") &&
    !file.includes("/") &&
    !file.includes("\\")
  );
}
/**
 * 本地时区的 ISO 时间（带偏移，如 2026-11-08T18:15:41+08:00）。
 * 用本地而不是 UTC 的 Z：日记正文的「时间」给人看，文件名的日期也用 ts.slice(0,10)，
 * 用 UTC 会让本地凌晨写的条目落到前一天的日期上。Date.parse 认偏移，排序与年龄不受影响。
 */
export function localIso() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const absolute = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, "0")}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

/**
 * 索引解析的唯一实现：CLI（`readDiaryIndex`）与插件的 `diaryData` 都调它。
 * 为什么必须只有一份：两边各写一遍时，「坏行」的定义会悄悄分家——插件只要求 id/file
 * 非空、CLI 还校验正则，于是同一条坏行在注入层"存在"、在评审层"不存在"。
 *
 * 「一行算不算存在」只有一条规则：id 与 file 合规、按 id 去重（先到的算）。
 * 时间/hook 不合规**仍然算存在**（注入时显示「日期未知」/空 hook），但计入 `bad`：
 * CLI 因此拒绝写，插件因此在状态行报数。分叉的只有「坏行之后怎么办」，不是「什么算一行」。
 */
export function parseDiaryIndex(text) {
  const rows = [];
  let bad = 0;
  const seen = new Set();
  // 入参必须已经过 lib/text-io.mjs 的解码（BOM 在那里剥）；这里不再剥第二次。
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      bad += 1;
      continue;
    }
    if (row === null || !safeId(row.id) || !isDiaryFileName(row.file)) {
      bad += 1;
      continue;
    }
    if (seen.has(row.id)) {
      bad += 1;
      continue;
    }
    seen.add(row.id);
    const validTs = typeof row.ts === "string" && Number.isFinite(Date.parse(row.ts));
    if (!validTs || typeof row.hook !== "string") bad += 1;
    rows.push(row);
  }
  return { rows, bad };
}

/**
 * 读索引。坏行/重复只计数，不静默丢；status=partial 时写操作必须拒绝
 * （否则重写索引会把坏行永久抹掉）。解析本身只有一份，见 `parseDiaryIndex`。
 */
export function readDiaryIndex(indexPath) {
  const result = { rows: [], status: "ok", bad: 0, error: "" };
  if (!existsSync(indexPath)) {
    result.status = "empty";
    return result;
  }
  let raw = "";
  try {
    raw = readText(indexPath);
  } catch (error) {
    result.status = "error";
    result.error = String(error?.code ?? error?.message ?? "read error");
    return result;
  }
  const parsed = parseDiaryIndex(raw);
  result.rows = parsed.rows;
  result.bad = parsed.bad;
  if (parsed.rows.length === 0 && parsed.bad === 0) {
    result.status = "empty";
    return result;
  }
  result.status = parsed.bad > 0 ? "partial" : "ok";
  return result;
}
