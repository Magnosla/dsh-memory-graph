// 文档增量备份：在 `edit` / `write` **覆盖文档之前**，把旧内容复制到
// `<backupsDir>\docs\<相对 docsRoot 的路径>\<stamp>.md`（<相对路径> 含文件名，它本身是目录）。
//
// 备份根由调用方注入（organs/guards.mjs），本模块只管给「这次改动」留一份旧版：
// 每文件 10 版，改动那一刻就留，不等 gate。整树快照（lib/backup.mjs）与 atomic 的 `.bak`
// 是另外两套，各管各的保留策略；这里不碰它们。
// 旧内容不存在（新建文件）或目标不是文档时不做事；复制失败由守卫拒绝写入，不静默放行。
//
// 两个根必须分开（2026-12-01）：
//   - docsRoot：**归属根**，`_AI协作区`。"这份 md 归哪套机制管"= relative(docsRoot, abs) 落在哪。
//   - workspaceRoot：**解析基准**，工作区根（再往上一层）。宿主的相对 file_path 按它解析。
// 合成一个变量时，相对路径会被解析到 `_AI协作区\_AI协作区\…` 这种不存在的位置，静默不留旧版。
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { localStamp } from "./stamp.mjs";
import { parseArgs } from "./guard-args.mjs";
import { canonPath, resolveTarget } from "./guard-path.mjs";

export const KEEP_PER_VERSION_FILE = 10;
const ROOT_DOCS = /^(00_总则|导航|命名规范)\.md$/;
const VERSION_RE = /^\d{8}-\d{4,6}(?:-\d+)?\.md$/;

/**
 * 记忆系统子树的文档（排除 data / experiments / backups）——「归我管」的唯一谓词。
 * 2026-12-02：doc-guard 原先用 dirname(target)===docsDir（只顶层）自己写了一份，
 * 两份定义会漂；现在两边都调这一个函数（doc-guard 的 docsDir 就是 记忆系统 本身）。
 */
export function isMemoryDoc(docsDir, filePath) {
  // 两侧都先 canonPath（剥 `\\?\`、折分隔符）：否则 `\\?\D:\…\手册.md` 与 `D:\…\手册.md` 是同一份
  // 文件、relative() 却算不出归属，本谓词判 false 而 doc-guard 的判 true（2026-12-02 实测分裂）。
  const rel = relative(canonPath(resolve(docsDir)), canonPath(resolve(filePath))).replace(/\\/g, "/");
  if (rel.startsWith("..")) return false;
  if (!rel.toLowerCase().endsWith(".md")) return false;
  if (/^(?:data|experiments|\.backups)\//.test(rel)) return false;
  if (rel.includes("/backups/")) return false;
  return true;
}

/**
 * 插件文档：根三份 + `记忆系统\` 下的 .md。排除数据、实验记录与备份目录本身。
 * 范围故意只到"插件自己的文档"——其它项目的 md 不归这套机制管。
 */
export function isDocPath(docsRoot, filePath, workspaceRoot = "") {
  const abs = resolveTarget(filePath, { workspaceRoot });
  if (abs === null) return false;
  const rel = relative(canonPath(resolve(docsRoot)), canonPath(abs)).replace(/\\/g, "/");
  if (rel.startsWith("..")) return false;
  if (!rel.toLowerCase().endsWith(".md")) return false;
  if (ROOT_DOCS.test(rel)) return true;
  // 2026-12-03（M501）：范围只由 isMemoryDoc 这一处定义——原先这里还有一道
  // `rel.startsWith("记忆系统/")`，两层都拦同一件事，变异打在任何一层上都不可观察。
  return isMemoryDoc(join(docsRoot, "记忆系统"), abs);
}

/** 只留该文件版本目录下最近的 keep 个；文件名是时间戳，天然按时间排序。 */
function pruneVersions(versionDir, keep) {
  if (!existsSync(versionDir)) return 0;
  const names = readdirSync(versionDir).filter((name) => VERSION_RE.test(name)).sort();
  const remove = names.slice(0, Math.max(0, names.length - keep));
  for (const name of remove) rmSync(join(versionDir, name), { force: true });
  return remove.length;
}

/**
 * 给 filePath 的**当前内容**留一份旧版。返回备份文件路径；不是文档、或文件不存在时返回 null。
 * `now` 可注入；同一秒内多次备份靠 `-2`、`-3` 后缀区分（不再用 pid+随机串，名字要能读）。
 */
export function backupDoc({ docsRoot, workspaceRoot = "", filePath, backupsDir, now = new Date() }) {
  if (!isDocPath(docsRoot, filePath, workspaceRoot)) return null;
  const abs = resolveTarget(filePath, { workspaceRoot, pluginRoot: docsRoot });
  if (abs === null || !existsSync(abs)) return null; // 新建：没有旧内容可留
  const rel = relative(docsRoot, abs).replace(/\\/g, "/");
  const versionDir = join(backupsDir, "docs", rel);
  mkdirSync(versionDir, { recursive: true });
  const stamp = localStamp(now);
  let target = join(versionDir, `${stamp}.md`);
  for (let n = 2; existsSync(target); n += 1) target = join(versionDir, `${stamp}-${n}.md`);
  copyFileSync(abs, target);
  pruneVersions(versionDir, KEEP_PER_VERSION_FILE);
  return target;
}

/** 守卫：拦 `edit` / `write`，放行前先留旧版；复制失败就拒绝写入。 */
export function createDocsBackupGuard({ docsRoot, workspaceRoot = "", backupsDir, now = () => new Date() }) {
  return function docsBackupGuard(execution) {
    if (execution?.name !== "write" && execution?.name !== "edit") return undefined;
    const args = parseArgs(execution.arguments);
    const filePath = typeof args?.file_path === "string" ? args.file_path : "";
    if (filePath === "") return undefined;
    try {
      backupDoc({ docsRoot, workspaceRoot, filePath, backupsDir, now: now() });
      return undefined;
    } catch (error) {
      return `文档备份失败，拒绝写入：${error?.message ?? error}（${filePath}）`;
    }
  };
}
