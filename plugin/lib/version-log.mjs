// 变更记录是流水，但版本号只认最新一条**带版本列**的记录——它必须与 package.json 对齐。
// 表头从 2026-11-20 起是「日期 | 版本 | 变更」；更早的行没有版本列，不计。
// 纯函数：给 gate 做对账，也给套件直接断言，不用读盘两次。
const VERSION_RE = /^v(\d+\.\d+\.\d+)$/;

export function latestLoggedVersion(text) {
  let latest = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    // | a | b | c | → ["", "a", "b", "c", ""]
    if (cells.length < 4) continue;
    if (!/^\d{4}-\d{2}-\d{2}/.test(cells[1])) continue;
    const m = VERSION_RE.exec(cells[2]);
    if (m) latest = m[1];
  }
  return latest;
}

/** 变更记录里最新一行的日期（YYYY-MM-DD）。gate 用它核对"改了代码就该留一行"。 */
export function latestLoggedDate(text) {
  let latest = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const date = /^\d{4}-\d{2}-\d{2}/.exec(cells[1]);
    if (date !== null) latest = date[0];
  }
  return latest;
}
