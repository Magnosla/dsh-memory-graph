// 变更记录的读写逻辑：插行位置由文件里的标记决定，不再靠「文件末尾」。
// 「标记之前、日期不减」的规则在这里定义。
//
// 2026-12-02（白名单化）：行识别从「恰好一个空格 + 一个特征 `|：`」换成 canon——
// 一行要么是「| 日期 | [版本 |] 文本 |」这种形状，要么不是行。旧实现只认一种排版，
// 拼错/缺空格/粘行的形态对它隐形，而 rowOf 又是倒序与重复版本的地基。
export const MARKER = "<!-- 变更记录主表到此为止";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^v\d+\.\d+\.\d+$/;
const HEADER = /^\|\s*日期\s*\|/;

/**
 * 日期判据：形状是 YYYY-MM-DD，且是真实日历日（2026-12-10 M-16：原先这本在 release.mjs，
 * insertRow 只查形状、`--date 2026-12-32` 会静默写进变更记录）。这里只留一份。
 */
export function validDate(text) {
  const raw = String(text ?? "");
  if (!DATE.test(raw)) return false;
  const at = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === raw;
}

/** 「今天」的日期（本地时区偏移）：根 changelog.mjs 与 release.mjs 的 --date 缺省值都调它。
 * 注：按进程时区取日期（CI 里 TZ=UTC 就是 UTC 日期）；不引入显式配置。 */
export function localTodayDate() {
  const now = new Date(Date.now());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** 一行的 canon：必须以竖线开头结尾，首格是日期；第二格若是 vX.Y.Z 就是带版本的行。 */
export function parseRow(line) {
  const text = String(line ?? "").trim();
  if (!text.startsWith("|") || !text.endsWith("|") || text.length < 4) return null;
  const cells = text.slice(1, -1).split("|").map((cell) => cell.trim());
  if (!DATE.test(cells[0] ?? "")) return null;
  const version = VERSION.test(cells[1] ?? "") ? cells[1] : null;
  return { date: cells[0], version, cells };
}

export const isDateRow = (line) => parseRow(line) !== null;

/**
 * 表格形状：表头之后的行必须是「一行一条」——以竖线收尾、且一条行里只出现一个日期。
 * 旧实现只查「|：」这一个特征（粘行的副产物），其余形态都不可靠；现在换成结构判据，
 * 粘行会在「行里出现第二个日期」上被抓到。
 */
export function tableProblems(lines) {
  const bad = [];
  let inTable = false;
  lines.forEach((line, i) => {
    if (HEADER.test(line)) {
      inTable = true;
      return;
    }
    if (!inTable) return;
    if (line.trim() === "") return;
    if (!line.startsWith("|")) {
      inTable = false;
      return;
    }
    if (!line.trimEnd().endsWith("|")) {
      bad.push(`${i + 1} 行：没有以竖线收尾，表格断了`);
      return;
    }
    const dates = line
      .slice(1, -1)
      .split("|")
      .filter((cell) => DATE.test(cell.trim()));
    if (dates.length > 1) bad.push(`${i + 1} 行：出现 ${dates.length} 个日期，多半是把两行粘成了一行`);
    // 粘行的另一条残留：前一行的结尾竖线接着后一行的冒号。这是「什么不该出现」，
    // 正文里合法地出现竖线不会被它误伤（它要求竖线紧挨冒号）。
    if (/\|[:：]/.test(line)) bad.push(`${i + 1} 行：出现「|：」，多半是把两行粘成了一行`);
  });
  return bad;
}

/** 在标记之前插入一行；倒序或重复版本直接拒。返回新文本。 */
export function insertRow(raw, { date, version, notes }) {
  if (!validDate(date)) throw new Error(`日期不合法：${date}（要 YYYY-MM-DD，且是真实日历日）`);
  const tag = version.startsWith("v") ? version : `v${version}`;
  if (!VERSION.test(tag)) throw new Error(`版本不像 X.Y.Z：${version}`);
  if (typeof notes !== "string" || notes.trim() === "") throw new Error("变更说明不能为空");
  // 行是表格单元格：竖线与换行会把这一行切碎（2026-12-02）。
  if (/[\r\n|]/.test(notes)) throw new Error("变更说明里不能有竖线或换行：那会把这一行切成两行/两格");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith(MARKER));
  if (at < 0) throw new Error("缺主表结束标记，先手工放一行 `<!-- 变更记录主表到此为止 … -->`");
  const appendix = lines.findIndex((line) => line.startsWith("## 附："));
  if (appendix >= 0 && appendix < at) throw new Error("主表标记在附录之后，位置不对");
  // 写之前先拒绝「标记之后还有日期行」（2026-12-02）：否则新行会插到那些行前面，--check 才红。
  const late = lines.slice(at + 1).filter(isDateRow);
  if (late.length > 0) {
    throw new Error(`主表标记之后还有 ${late.length} 行日期行：先把它们移到标记之前，再插新行。`);
  }
  const rows = lines.slice(0, at).filter(isDateRow);
  // 重复版本：扫全表（含附录），按 canon 的行判，不再要求 `| vX |` 这种带空格的精确形态。
  if (lines.some((line) => parseRow(line)?.version === tag)) throw new Error(`版本 ${tag} 已有一行`);
  const last = rows[rows.length - 1];
  if (last && date < parseRow(last).date) {
    throw new Error(`日期倒序：${date} 早于最后一行 ${parseRow(last).date}`);
  }
  let pos = at;
  while (pos > 0 && lines[pos - 1].trim() === "") pos -= 1;
  // 2026-12-02（C-4）：原来每次都插「行 + 空行」，而回退位置前面本来就有一堆空行——每插一行
  // 净增一条空行（现场积到 101 连空）。分隔行只在后面不是空行时才补。
  const row = `| ${date} | ${tag} | ${notes} |`;
  if (lines[pos] === undefined || lines[pos].trim() !== "") lines.splice(pos, 0, row, "");
  else lines.splice(pos, 0, row);
  return lines.join(eol);
}

/** 四条不变量：标记唯一且在附录前、日期行都在标记前、日期不减、日期是真实日历日。 */
export function checkLog(raw) {
  const lines = raw.split(/\r?\n/);
  const marks = lines.filter((line) => line.startsWith(MARKER)).length;
  const at = lines.findIndex((line) => line.startsWith(MARKER));
  const appendix = lines.findIndex((line) => line.startsWith("## 附："));
  const late = at >= 0 ? lines.slice(at + 1).filter(isDateRow) : [];
  const rows = at >= 0 ? lines.slice(0, at).filter(isDateRow) : [];
  // 2026-12-10（M-16）：日期行还必须是真实日历日——形状对而 2 月 30 日、12 月 32 日也要报。
  const badDates = lines.map((line) => parseRow(line)).filter((row) => row !== null && !validDate(row.date)).map((row) => row.date);
  const outOfOrder = [];
  for (let i = 1; i < rows.length; i += 1) {
    const prev = parseRow(rows[i - 1]).date;
    const next = parseRow(rows[i]).date;
    if (next < prev) outOfOrder.push(`${prev} → ${next}`);
  }
  return {
    marks,
    // 2026-12-12（P5）：没有附录节时不再恒 false——否则 changelog --check 会对「无附录」误报
    // 「标记不在附录之前」。无附录只查标记存在且唯一；有附录才查位置（标记之后、附录之前）。
    markerBeforeAppendix: marks === 1 && (appendix < 0 || (at > 0 && appendix > at)),
    late,
    outOfOrder,
    badDates,
    badRows: tableProblems(lines),
  };
}
