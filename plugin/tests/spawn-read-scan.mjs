// spawn/read 登记表双射（2026-12-13，双向缺口批 2）：immunity/tables/spawn-read.json ↔ 实况。
//
// 现有 covers-gap.mjs 只查「spawn 的 .mjs 目标在不在盘上」——条目本身腐烂不报：
// 套件不再 spawn/读那个文件，登记却留着，covers 覆盖面被高估。这里补三件事：
//
//   stale（no-consumer）：条目的 by 源码都不再出现目标文件名 → 登记过期 → 红。
//   missingBy：条目的 by 源码文件已不在盘上 → 红。
//   missingTarget（no-live）：kind=spawn 的 .mjs 目标不在盘上 → 红。
//   runtimeData（区分，不红）：kind=read 的数据文件盘上没有，但 by 里读点仍在
//     （如 graph.json / reload-failure.json，运行期才生成）→ 这不是坏声明，单独报告。
//
// 纯函数：sources 只传存在的 by 源码；exists 判断插件根相对路径是否存在。
export function spawnReadDrift({ entries, sources, exists }) {
  const sourceByFile = new Map();
  for (const item of Array.isArray(sources) ? sources : []) {
    sourceByFile.set(item.file, String(item.source ?? ""));
  }
  const onDisk = typeof exists === "function" ? exists : () => true;
  const stale = [];
  const missingBy = [];
  const missingTargets = [];
  const runtimeData = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const file = String(entry?.file ?? "");
    if (file === "") continue;
    const kind = entry.kind === "read" ? "read" : "spawn";
    const by = Array.isArray(entry.by) ? entry.by : [];
    for (const rel of by) {
      if (!sourceByFile.has(rel)) missingBy.push({ file, by: rel });
    }
    const present = by.filter((rel) => sourceByFile.has(rel));
    // 读/写的证据是字面量文件名（双引号）：源码里连名字都没有，说明读/写点已经搬走或删除。
    const liveBy = present.filter((rel) => sourceByFile.get(rel).includes(`"${file}"`));
    if (liveBy.length === 0) {
      stale.push({
        file,
        kind,
        by: present,
        why: present.length === 0 ? "by 源码都不在盘上" : "by 源码已不再 spawn/读该文件",
      });
    }
    const targetOnDisk = onDisk(file) || onDisk(`tests/${file}`);
    if (kind === "spawn" && file.endsWith(".mjs") && !targetOnDisk) {
      missingTargets.push({ file, by: present });
    }
    if (kind === "read" && !targetOnDisk && liveBy.length > 0) {
      runtimeData.push({ file, by: liveBy });
    }
  }
  return { stale, missingBy, missingTargets, runtimeData };
}
