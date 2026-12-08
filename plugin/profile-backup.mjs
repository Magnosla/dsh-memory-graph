// 宿主 profile 编辑备份（2026-11-27）：守卫放行 edit 前后调用的写盘实现。
// 放在根脚本而不是 lib/：lib 只准读（写盘归器官或根脚本），所以 insert 的 backupEdit 由这里提供。
//
// 命名：<文件名>.bak-edit-<epochms>，与宿主自己的 <文件名>.bak-<epochms> 分开，回滚时知道该挑哪个。
// 保留：每天最多 2 份（留首尾），总量最多 6 份，超出按时间删最老。
import { copyFileSync, readdirSync, rmSync, statSync } from "./lib/fs-kernel.mjs";
import { dirname, resolve } from "node:path";

const BAK_RE = /\.bak-edit-\d+$/;
export const KEEP_PER_DAY = 2;
export const KEEP_TOTAL = 6;

function dayOf(mtimeMs) {
  const d = new Date(mtimeMs);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 只删，不复制；导出给测试对着真目录跑。 */
export function pruneEditBackups(target) {
  const dir = dirname(target);
  const base = target.split(/[\\/]/).pop() ?? "";
  const prefix = `${base}.bak-edit-`;
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(prefix) && BAK_RE.test(n));
  } catch {
    return;
  }
  const entries = names
    .map((name) => {
      const path = resolve(dir, name);
      try {
        return { path, name, mtimeMs: statSync(path).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  const byDay = new Map();
  for (const entry of entries) {
    const day = dayOf(entry.mtimeMs);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(entry);
  }
  const keep = new Set();
  for (const list of byDay.values()) {
    if (list.length <= KEEP_PER_DAY) {
      for (const entry of list) keep.add(entry.path);
      continue;
    }
    keep.add(list[0].path); // 当天最早
    keep.add(list[list.length - 1].path); // 当天最新
  }
  for (const entry of entries) {
    if (keep.has(entry.path)) continue;
    try {
      rmSync(entry.path, { force: true });
    } catch {
      // 删不掉就留着，不影响放行
    }
  }
  const survivors = entries.filter((entry) => keep.has(entry.path));
  if (survivors.length <= KEEP_TOTAL) return;
  for (const entry of survivors.slice(0, survivors.length - KEEP_TOTAL)) {
    try {
      rmSync(entry.path, { force: true });
    } catch {
      // 同上
    }
  }
}

/** 给 createWriteGuard 的 backupEdit：复制一份再按保留策略清理。 */
export function backupBeforeEdit(target) {
  // 名字只取一次：两次 Date.now() 会返回一个从未创建的路径（2026-11-29 审出）。
  // 拿到"刚建的那一份"就立刻落进局部变量，别回头再问系统"最新的在哪"。
  const bak = `${target}.bak-edit-${Date.now()}`;
  copyFileSync(target, bak);
  pruneEditBackups(target);
  return bak;
}
