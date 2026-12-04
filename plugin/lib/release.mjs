// 发版的纯函数：版本号格式、比较、两处文本改写（package.json 的 version、locale 描述里的 vX.Y.Z）。
// 只算，不碰磁盘——写盘与跑 sync-docs 在根脚本 release.mjs。
export function validVersion(text) {
  return /^\d+\.\d+\.\d+$/.test(String(text ?? ""));
}

/** 逐段比数字；a > b 返回 1，相等 0，小于 -1。 */
export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

/** package.json：只替换 "version" 那一行，不重排整个文件。 */
export function bumpPackageVersion(text, version) {
  const raw = String(text ?? "");
  if (!/"version"\s*:\s*"[^"]+"/.test(raw)) return { ok: false, error: '找不到 "version" 字段' };
  return { ok: true, text: raw.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${version}"`) };
}

/** locale：只替换 meta.description 里的 vX.Y.Z，标题/其它字段里出现的版本号不动。 */
export function bumpLocaleVersion(text, version) {
  const raw = String(text ?? "");
  // 2026-12-04 审计：原先替换全文第一个 vX.Y.Z——标题里带版本号时改错地方。
  const pattern = /("description"\s*:\s*"(?:[^"\\]|\\.)*?)v\d+\.\d+\.\d+/;
  if (!pattern.test(raw)) return { ok: false, error: "description 里找不到 vX.Y.Z" };
  return { ok: true, text: raw.replace(pattern, `$1v${version}`) };
}

/** 发版日期：YYYY-MM-DD 且是真实日历日（2026-12-04：原先 `--date` 拼错会静默用默认日期）。 */
export function validDate(text) {
  const raw = String(text ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const at = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === raw;
}
