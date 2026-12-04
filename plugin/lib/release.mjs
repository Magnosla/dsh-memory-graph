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

/** locale：只替换描述里第一个 vX.Y.Z，其余文字不动。 */
export function bumpLocaleVersion(text, version) {
  const raw = String(text ?? "");
  if (!/v\d+\.\d+\.\d+/.test(raw)) return { ok: false, error: "描述里找不到 vX.Y.Z" };
  return { ok: true, text: raw.replace(/v\d+\.\d+\.\d+/, `v${version}`) };
}
