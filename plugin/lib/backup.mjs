// 备份的唯一实现：整批快照与保留。
//
// 每批一个目录 backups\<YYYYMMDD-HHmmss>\，里面是插件当时的**完整可运行树**
// （lib / organs / tools / tests / locale + 根文件）。保留最近 2 批，更旧的整批删除。
//
// 为什么按批：一次改动常同时碰 index.js 与 lib/；按文件各自保留，回滚时两者会停在
// 不同时间点，等于回滚出一个从未存在过的组合。整批保留才有"回到某一刻"的语义。
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "./fs-kernel.mjs";
import { dirname, basename, join } from "node:path";
import { localStamp } from "./stamp.mjs";
import { readBytes, readText, writeText } from "./text-io.mjs";
import { diffCount, treeHash } from "./change-set.mjs";
import { baselinePathOf } from "./state-read.mjs";
import { PATCH_FILE, clientName, entryName } from "./paths.mjs";

const KEEP_BATCHES = 2;
const BATCH_RE = /^\d{8}-\d{4,6}$/;
// 批次先写临时目录再改名：中断只留下 .tmp-*（不算批次、不被保留策略选中）。
const TEMP_PREFIX = ".tmp-";
const STALE_TEMP_MS = 6 * 60 * 60 * 1000;
// backups\ 下还有两类常住子目录：docs（文档逐文件版本）、atomic（原子写的 .bak）。
// 它们不是批次，也绝不能被 clean 当旧格式条目递归删掉——2026-11-29 加这道豁免。
// 2026-12-10（P6）：保留目录名单只在本文件用，删导出（0 生产消费者）。
const RESERVED_DIRS = new Set(["docs", "atomic"]);

// 快照覆盖插件代码；数据与文档不在这里（数据有 append-only 账本，文档改动另存）。
// 这张表主要给"根文件必须登记进备份"的自检用；实际收集走 collectTree。
export const CODE_FILES = [
  entryName(),
  "gate.mjs",
  clientName(),
  "diary.mjs",
  "graph-stats.mjs",
  "graph-report.mjs",
  "check-injection.mjs",
  "train-turn-kind.mjs",
  "backup.mjs",
  "profile-backup.mjs",
  "reload.mjs",
  "release.mjs",
  "code-overview.mjs",
  "arch-report.mjs",
  "changelog.mjs",
  "covers-gap.mjs",
  "sync-docs.mjs",
  "migrate.mjs",
  "migrate-areas.mjs",
  "tables.mjs",
  PATCH_FILE,
];

export function isBatchName(name) {
  return BATCH_RE.test(String(name));
}

/** 只算「该删哪些批次」，不碰磁盘。批次名天然按时间排序；`protect` 是刚建的那批，
 *  时钟回拨时它会排到旧批之前——2026-12-07：不能刚建完就删掉它。 */
export function planPrune(names, protect = "") {
  const batches = names.filter(isBatchName).sort().reverse();
  let keep = batches.slice(0, KEEP_BATCHES);
  let remove = batches.slice(KEEP_BATCHES);
  if (protect !== "" && remove.includes(protect)) {
    remove = remove.filter((name) => name !== protect);
    if (keep.length >= KEEP_BATCHES) remove.push(keep.pop());
    keep.push(protect);
    keep.sort();
    remove.sort();
  }
  return { keep: keep.sort(), remove: remove.sort() };
}

/** 列出批次，标出保留/多余。 */
export function listBackups(backupsDir) {
  if (!existsSync(backupsDir)) return [];
  const names = readdirSync(backupsDir).filter(isBatchName).sort();
  const kept = new Set(planPrune(names).keep);
  return names.map((name) => ({ name, stamp: name, keep: kept.has(name) }));
}

/** 非批次条目：旧扁平备份、旧目录。只由 clean 命令处理，prune 不碰。 */
export function listLegacy(backupsDir) {
  if (!existsSync(backupsDir)) return [];
  return readdirSync(backupsDir)
    .filter((name) => !isBatchName(name) && !name.startsWith(TEMP_PREFIX))
    .filter((name) => !RESERVED_DIRS.has(name))
    .sort();
}

/** 删除旧批次；apply=false 时只看计划。 */
export function prune({ backupsDir, apply = false, protect = "" }) {
  if (!existsSync(backupsDir)) return { keep: [], remove: [], applied: apply };
  const plan = planPrune(readdirSync(backupsDir), protect);
  if (apply) {
    for (const name of plan.remove) {
      rmSync(join(backupsDir, name), { recursive: true, force: true });
    }
  }
  return { ...plan, applied: apply };
}

/** 清理旧格式条目；apply=false 只看计划。 */
export function cleanLegacy({ backupsDir, apply = false }) {
  const remove = listLegacy(backupsDir);
  if (apply) {
    for (const name of remove) {
      rmSync(join(backupsDir, name), { recursive: true, force: true });
    }
  }
  return { remove, applied: apply };
}

/**
 * 快照完整性校验：逐个文件比 SHA256，返回与源不一致的相对路径。
 * 「一键快照」得自己证明没漏——只返回 created 列表不算证明。
 */
export function verifySnapshot({ pluginDir, target, files }) {
  const digest = (path) => {
    try {
      return createHash("sha256").update(readBytes(path)).digest("hex");
    } catch {
      return "";
    }
  };
  return files.filter((rel) => digest(join(target, rel)) !== digest(join(pluginDir, rel)));
}

const VOLATILE = new Set([".gate-marker"]);

/** 整树内容哈希（排除每次快照都会变的标记）；collectTree 已排掉 backups/。 */
function fullHash(dir) {
  const out = {};
  for (const rel of collectTree(dir)) {
    if (VOLATILE.has(rel)) continue;
    out[rel] = createHash("sha256").update(readBytes(join(dir, rel))).digest("hex");
  }
  return out;
}

/** 最新批次目录；没有就 null。 */
function latestBatchDir(backupsDir) {
  try {
    const batches = readdirSync(backupsDir).filter(isBatchName).sort();
    return batches.length > 0 ? join(backupsDir, batches[batches.length - 1]) : null;
  } catch {
    return null;
  }
}

function sameTree(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
  }
  return true;
}

/** 扫掉崩溃残留的旧临时目录（够旧才删，免得踩到正在跑的另一次快照）。 */
function sweepStaleTemps(backupsDir, now = Date.now()) {
  if (!existsSync(backupsDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(backupsDir)) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    try {
      if (statSync(join(backupsDir, name)).mtimeMs < now - STALE_TEMP_MS) {
        rmSync(join(backupsDir, name), { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // 单个删不掉不影响整批。
    }
  }
  return removed;
}

/**
 * 把当前插件树复制成一个新批次，然后只保留最近 KEEP_BATCHES 批。
 * `now` 可注入，测试用它固定时间戳。
 * 同一棵树不重复入库：上一轮 gate 成功时刚拍过，这一轮改前再拍是同一份内容——
 * 重复副本只会挤占保留位、把回滚深度砍半。比较用整树哈希（排除 .gate-marker）。
 * 批次是原子的：先拷到 `.tmp-*`，对账通过后才 rename 成正式名。中断在任何一步，
 * backups/ 里要么没有这个批次，要么是完整的它；半截目录不会被 list/prune 当成批次。
 */
export function snapshot({ pluginDir, backupsDir, now = new Date() }) {
  sweepStaleTemps(backupsDir, now.getTime());
  const current = fullHash(pluginDir);
  const latest = latestBatchDir(backupsDir);
  if (latest !== null && sameTree(fullHash(latest), current)) {
    return { stamp: basename(latest), dir: latest, created: [], removed: [], skipped: true };
  }
  const stamp = localStamp(now);
  const target = join(backupsDir, stamp);
  if (existsSync(target)) {
    // 2026-12-08（A5）：同名批次存在不等于「这次的状态已备份」——它可能是**改动前**的树。
    // 同树才算成功（gate 按这个错过的原因判成功）；树不同必须说出来，别让接受态备份缺失静默。
    const same = sameTree(fullHash(target), current);
    throw new Error(
      same
        ? `批次已存在且同树：${target}（同一秒内重复快照，内容一致，视为已备份）`
        : `批次已存在但树不同：${target} 是改动前的树，这次接受态没有备份；等一秒再重跑 gate`,
    );
  }
  const tmp = join(backupsDir, `${TEMP_PREFIX}${stamp}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(tmp, { recursive: true });
  const created = collectTree(pluginDir);
  for (const rel of created) {
    const dst = join(tmp, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(pluginDir, rel), dst);
  }
  // 复制完立刻对账：对不上就整批删掉，别让 list 把半批当可用批次，也别触发保留策略
  // （删旧批次换一个坏批次是最坏的结果）。
  const bad = verifySnapshot({ pluginDir, target: tmp, files: created });
  if (bad.length > 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(
      `快照不完整：${bad.length}/${created.length} 个文件与源不一致（${bad.slice(0, 3).join("、")}${bad.length > 3 ? " 等" : ""}）；已删除临时目录。`,
    );
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    // 改名失败：批次不存在，临时目录保留（以 .tmp- 开头，不会被当成批次）。
    throw new Error(`快照改名失败：${error?.code ?? error?.message}；临时目录保留：${tmp}`);
  }
  const pruned = prune({ backupsDir, apply: true, protect: stamp });
  // 备份标记不在这里置：快照是 lib 引擎，置标归工作台（immunity/snapshot.mjs）。
  // 提醒（不阻断）：距上次 gate 还有改动时，交付前该再跑一次闸门。
  try {
    // 2026-12-10（E-14）：baseline 路径的唯一出处是 lib/state-read.mjs 的 baselinePathOf，
    // 别在这里 join 第二份（同一条路径两处拼，改名/换位置时会漂）。
    const baseline = JSON.parse(readText(baselinePathOf(pluginDir)));
    const dirty = diffCount(treeHash(pluginDir), baseline?.files);
    if (dirty > 0) console.warn(`提示：距上次 gate 有 ${dirty} 个文件改动，交付前跑 node gate.mjs`);
  } catch {
    // 没有 baseline（首装/副本）：不提醒。
  }
  return { stamp, dir: target, created, removed: pruned.remove };
}

/** 插件目录下的完整代码树；排除 backups（否则递归）、node_modules 与每次快照都会变的 VOLATILE 标记。 */
function collectTree(pluginDir) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "backups" || entry.name === "node_modules" || entry.name === ".git") continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      // 标记/覆盖索引不进快照：它们由 gate 并发改写，拷到一半变一次就会让对账报「快照不完整」。
      if (VOLATILE.has(rel)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out.push(rel);
    }
  };
  walk(pluginDir, "");
  return out.sort();
}
