// diary：日记索引的只读缓存。状态行只读它报坏行数；写入在 lib/diary-write.mjs。
//
// 拥有：日记索引解析结果与 30 秒缓存、写入后的作废入口。
// 不拥有：日记正文与索引的写入（lib/diary-write.mjs）、日记规则。
// 依赖：node:fs、lib/diary-write.mjs 的 parseDiaryIndex。
// 契约：data() → { at, rows, error, bad }；invalidate()。

import { readText } from "../lib/text-io.mjs";
import { parseDiaryIndex } from "../lib/diary-write.mjs";
import { DIARY_CACHE_MS } from "../lib/limits.mjs";

export function createDiary({ indexPath, now = () => Date.now() }) {
  let cache = { at: 0, rows: [], error: "", bad: 0 };

  function data() {
    if (now() - cache.at < DIARY_CACHE_MS && cache.error === "") return cache;
    let rows = [];
    let bad = 0;
    let error = "";
    try {
      // 解析只有一份（lib/diary-write.mjs 的 parseDiaryIndex），与 CLI 共用。
      // 读失败与坏行分开：读不到要报「索引读不到」，坏行只报数。
      const parsed = parseDiaryIndex(readText(indexPath));
      rows = parsed.rows;
      bad = parsed.bad;
    } catch (err) {
      // 文件不存在不是故障：lib/diary-write.mjs 的 readDiaryIndex 把缺失当空索引并允许写入，
      // 这里若报「日记索引读不到（ENOENT；写操作会被拒）」，状态行就是在对首装/删索引说谎。
      if (err?.code !== "ENOENT") error = String(err?.code ?? err?.message ?? "read error");
    }
    cache = { at: now(), rows, error, bad };
    return cache;
  }

  /** 日记写入之后立刻作废缓存：否则状态行最多 30 秒仍显示旧数据。 */
  function invalidate() {
    cache = { at: 0, rows: [], error: "", bad: 0 };
  }

  return { data, invalidate };
}
