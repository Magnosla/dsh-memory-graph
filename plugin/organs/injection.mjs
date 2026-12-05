// injection：静态注入文本。清单与源文件由 lib/inject-read.mjs 读，拼接与缺失文案由 lib/inject.mjs 的纯函数做。
//
// 拥有：60 秒缓存、缺失时不缓存。
// 不拥有：读取策略、缺失文案、单文件截断（都在 lib；判据：本文件不出现 try/catch，也不出现"缺失"字样）。
// 契约：text() → { at, protocol, authorityTitle, authority, budget }。
import { composeMissing, composeSources, AUTHORITY_TITLE } from "../lib/inject.mjs";
import { readManifest, readSource, DEFAULT_BUDGET } from "../lib/inject-read.mjs";
import { FILE_CACHE_MS } from "../lib/limits.mjs";

export function createInjection({ manifestPath, now = () => Date.now() }) {
  let cache = { at: 0, protocol: "", authorityTitle: "", authority: "", budget: DEFAULT_BUDGET };

  /** 静态注入：60 秒缓存。读不到时给缺失提示，不抛错——规则不在上下文里要显式说出来。 */
  function text() {
    if (now() - cache.at < FILE_CACHE_MS) return cache;
    const read = readManifest(manifestPath);
    // 缺失不缓存：文件一被修好，下一回合就该看见，而不是再等 60 秒。
    if (!read.ok) return { at: now(), ...composeMissing(manifestPath, read.reason ?? "") };

    const manifest = read.manifest ?? {};
    const protocol = readSource(manifest.protocol, "协议");
    // 权威区不再常驻（2026-11-21）：正文由 memory_authority 按需读，这里只留标题与一句触发。
    // 2026-12-02（H-3）：0 不能被 `|| undefined` 兜回默认预算——capOf 对单文件的 0 是抛错的，
    // 总预算也该同一口径：给了就用给的值（包括 0 这种坏值），由 lib/inject.mjs 判它不合法。
    const rawBudget = manifest.budgetChars ?? manifest.budgetBytes;
    const budget =
      rawBudget === undefined || rawBudget === null || rawBudget === "" ? undefined : Number(rawBudget);
    const composed = composeSources({
      protocol,
      files: [],
      authorityTitle: String(manifest.authority?.title ?? AUTHORITY_TITLE),
      budget,
    });
    const value = { at: now(), ...composed };
    if (composed.missing.length === 0) cache = value;
    return value;
  }

  return { text };
}
