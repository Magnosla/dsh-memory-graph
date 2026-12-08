// 日记写入器官：CLI 的 add 与插件的 diary_write 共用同一份实现。
// 2026-11-25 从 lib 搬入（待办 19）：正文 + 索引 + 回滚的写盘归器官，lib 只准读。
// 契约：createDiaryWrite({ dir, indexPath }) → { add({ hook, body, author, requireBody, now, index }) }。
// 为什么仍要唯一实现：CLI 与对话工具若各写一份，迟早一个带正文、一个不带；测试也只能覆盖其中一条路径。
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "../lib/fs-kernel.mjs";
import { resolve, sep } from "node:path";
import { fileSha, writeTextAtomic, writeTextAtomicChecked } from "../lib/atomic.mjs";
import { localIso, readDiaryIndex } from "../lib/diary-write.mjs";
import { writeText } from "../lib/text-io.mjs";

export function createDiaryWrite({ dir, indexPath }) {
  return {
    add: (entry) => writeDiaryEntry({ dir, indexPath, ...entry }),
  };
}

/**
 * 建一条日记：先写正文，再写索引；中途失败最坏是孤儿正文（gc 能列出来），
 * 不会出现索引指向空处。正文在写入时给全，不再要求事后补文件。
 *
 * requireBody=true 时正文为空直接拒绝（对话工具用）；CLI 的 add 默认为 false，
 * 保留旧用法（先建条目、正文稍后补）。
 *
 * index：调用方已经读过的索引（CLI 的 requireWritable 会先读一次）。传了就复用，
 * 不再读第二遍；不传则自己读。返回的 rows 是这次写下去的完整索引行，调用方刷新
 * 派生分数时不必再读一次索引。
 */
function writeDiaryEntry({
  dir,
  indexPath,
  hook,
  body = "",
  author = "unknown",
  requireBody = false,
  now = localIso(),
  index,
}) {
  const cleanHook = String(hook ?? "").replace(/\s+/g, " ").trim();
  if (cleanHook.length === 0) throw new Error("日记需要一句话（hook）");
  const text = String(body ?? "").trim();
  if (requireBody && text.length === 0) throw new Error("日记需要正文（body）");
  // 2026-12-02（H-2）：sha 必须在读索引**之前**取。原先取在正文写盘之后，跨进程追加落在
  // [读索引, 取 sha] 窗口里时，校验用的是追加后的值、整份重写会把那一行吃掉（无 STALE、无日志）。
  const indexSha = fileSha(indexPath);
  const idx = index ?? readDiaryIndex(indexPath);
  if (idx.status === "error") throw new Error(`日记索引读不到：${idx.error}；拒绝写入`);
  if (idx.status === "partial") {
    throw new Error(`日记索引有 ${idx.bad} 行坏行/重复；先备份再修，拒绝写入`);
  }
  const ts = now;
  const id = `d-${randomUUID()}`;
  const file = `${ts.slice(0, 10)}-${id}.md`;
  const root = resolve(dir);
  const path = resolve(root, file);
  if (!path.startsWith(root + sep)) throw new Error(`非法的文件名：${file}`);
  const content = `时间：${ts}\n一句话：${cleanHook}\n\n${text.length > 0 ? `${text}\n` : ""}`;
  mkdirSync(root, { recursive: true });
  writeText(path, content);
  const row = { id, file, ts, hook: cleanHook, author: String(author || "unknown") };
  const serialize = (list) => `${list.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const indexFailure = (error) => {
    // 索引没写成，正文就没人指向它：撤掉，别留孤儿。撤不掉也要说出来。
    let cleanup = "正文已回滚";
    try {
      rmSync(path, { force: true });
    } catch {
      cleanup = `正文可能残留：${file}（跑 diary gc 看）`;
    }
    return new Error(`日记索引写入失败（${error?.message ?? error}）；${cleanup}`);
  };
  // 并发保护（L-10）：整份重写前比一次 sha（读之前取，见函数开头的 indexSha）；
  // 冲突则重读合并再试一次，别把别人刚加的行吃掉。
  let list = [...idx.rows, row];
  try {
    writeTextAtomicChecked(indexPath, serialize(list), indexSha);
  } catch (error) {
    if (error?.code !== "STALE_FILE") throw indexFailure(error);
    // 2026-12-05（低8 / C-1）：sha 与 fresh 读同源——先取 sha 再读，别在读之后、写之前现取
    // （那是原来 H-2 的窗口：追加落在中间时，校验基准变成追加后的值）。
    const retrySha = fileSha(indexPath);
    const fresh = readDiaryIndex(indexPath);
    if (fresh.status !== "ok") throw indexFailure(error);
    list = [...fresh.rows, row];
    try {
      writeTextAtomicChecked(indexPath, serialize(list), retrySha);
    } catch (second) {
      throw indexFailure(second);
    }
  }
  return { id, file, ts, rows: list };
}
