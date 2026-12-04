// 文件名时间戳的唯一实现：YYYYMMDD-HHmmss（本地时间）。
// 备份名与迁移快照名共用。若要加毫秒，必须同时改 lib/backup.mjs 的 STAMP_RE（时间部分 4–6 位）
// 与这里的格式——否则备份保留策略会把新名字当成“不合规”，不参与清理。
export function localStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}
