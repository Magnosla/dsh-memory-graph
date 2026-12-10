// 变更记录是流水，但版本号只认最新一条**带版本列**的记录——它必须与 package.json 对齐。
// 表头从 2026-11-20 起是「日期 | 版本 | 变更」；更早的行没有版本列，不计。
// 纯函数：给 gate 做对账，也给套件直接断言，不用读盘两次。
// 2026-12-10（M-08）：行 canon 只有 lib/changelog.mjs 的 parseRow 一份，这里不再自带解析。
// 旧格式行（如 `| 2026-11-12 [A] | … |`）不设 legacy 分支：首格不是整格日期，parseRow 直接不算。
import { parseRow } from "./changelog.mjs";

export function latestLoggedVersion(text) {
  let latest = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const row = parseRow(line);
    if (row?.version) latest = row.version.slice(1);
  }
  return latest;
}

/** 变更记录里最新一行的日期（YYYY-MM-DD）。gate 用它核对"改了代码就该留一行"。 */
export function latestLoggedDate(text) {
  let latest = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const row = parseRow(line);
    if (row !== null) latest = row.date;
  }
  return latest;
}
