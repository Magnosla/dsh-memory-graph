// 注入源的唯一读取面：读清单、读单个源文件、算上限。
//
// 为什么单独一层：读取策略（缺 path、读不到、maxChars 兼容、默认 4000）以前散在
// organs/injection.mjs 与 check-injection.mjs 两处，改一处漂一处。现在只有这里一份；
// 组装（拼标题、拼缺失提示、按上限截断）在 lib/inject.mjs 的纯函数 composeSources。
//
// 约定：这里只返回结构，不拼文本；读失败不抛，返回 missing 标记。
import { readJson, readText } from "./text-io.mjs";

export const DEFAULT_CAP = 4000;
export { DEFAULT_BUDGET } from "./limits.mjs";

/**
 * 单文件上限：maxChars 为准，兼容旧键 maxBytes。
 * 0 与负数都是配置错误（0 不是「关掉这段」——要关就从清单里删掉这一项），加载时抛，
 * 不悄悄兜成 4000，也不把 -5 当上限用（2026-12-02 修）。
 */
export function capOf(entry) {
  const raw = entry?.maxChars ?? entry?.maxBytes;
  if (raw === undefined || raw === null) return DEFAULT_CAP;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(
      `inject.json 的上限非法：maxChars/maxBytes=${JSON.stringify(raw)}（必须 >= 1；0 不是「关掉这段」，要关就删掉该段）。`,
    );
  }
  return n;
}

/**
 * 总预算：budgetChars 为准，兼容旧键 budgetBytes（2026-12-05 B-2：注入器官与体检各写过一份，
 * 体检用 `|| null` 会把 0 吞掉，两处口径不一致）。
 * 缺省/空串 → undefined；0 与负数原样返回，由 lib/inject.mjs 判它不合法（别在这里兜回默认值）。
 */
export function budgetOf(manifest) {
  const raw = manifest?.budgetChars ?? manifest?.budgetBytes;
  if (raw === undefined || raw === null || raw === "") return undefined;
  return Number(raw);
}

/** 读清单。ok=false 表示读不到（缺失提示由调用方决定怎么表达）。 */
export function readManifest(manifestPath) {
  try {
    return { ok: true, manifest: readJson(manifestPath) };
  } catch (error) {
    // 2026-12-04：带上原因——编码/权限问题被说成「读不到路径」正是 text-io 要避免的误诊。
    return { ok: false, manifest: null, reason: String(error?.message ?? error).slice(0, 120) };
  }
}

/**
 * 读一个注入源。entry 可以是 protocol 项或 authority.files 里的一项。
 * 返回 raw（未截断、已 trim）、chars（截断前字符数）、cap、overCap、missing。
 */
export function readSource(entry, label, title = label) {
  const fallbackPath = "(inject.json 缺 path)";
  if (entry === null || entry === undefined || typeof entry.path !== "string") {
    return { label, title, path: fallbackPath, raw: "", chars: 0, cap: capOf(entry), overCap: false, missing: true };
  }
  const cap = capOf(entry);
  try {
    const raw = readText(entry.path).trim();
    return { label, title, path: entry.path, raw, chars: raw.length, cap, overCap: raw.length > cap, missing: false };
  } catch (error) {
    return {
      label,
      title,
      path: entry.path,
      raw: "",
      chars: 0,
      cap,
      overCap: false,
      missing: true,
      // 2026-12-04：带出原因（编码/权限），别一律说成「读不到」。
      reason: String(error?.message ?? error).slice(0, 120),
    };
  }
}
