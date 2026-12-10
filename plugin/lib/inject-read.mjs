// 注入源的唯一读取面：读清单、读单个源文件、算上限。
//
// 为什么单独一层：读取策略（缺 path、读不到、maxChars 兼容、默认 4000）以前散在
// organs/injection.mjs 与 check-injection.mjs 两处，改一处漂一处。现在只有这里一份；
// 组装（拼标题、拼缺失提示、按上限截断）在 lib/inject.mjs 的纯函数 composeSources。
//
// 约定：这里只返回结构，不拼文本；读失败不抛，返回 missing 标记。
// 2026-12-09（HS-4）：源路径的唯一基准是**注入配置（inject.json）所在目录**，不是进程 cwd——
// 宿主运行期与 CLI（check-injection）的 cwd 不同，按 cwd 读会让两边读成两份文件而体检照样绿。
// 清单里的相对路径在 readManifest 时按配置目录解析成绝对路径；没有清单路径可作基准时，
// readSource 拒绝相对路径（fail-closed），不拿 cwd 猜。
import { isAbsolute, dirname, resolve } from "node:path";
import { readJson, readText } from "./text-io.mjs";

export const DEFAULT_CAP = 4000;
export { DEFAULT_BUDGET } from "./limits.mjs";

/**
 * 单文件上限：maxChars 为准，兼容旧键 maxBytes。
 * 只接受 >= 1 的**数字**（2026-12-09 HS-3）：布尔/数组/字符串以前走 `Number(raw)`——
 * `maxChars: true` 变成 1（截成 1 字），`[500]` 变成 500，配置错就伪装成「超单文件预算」。
 * 0 与负数也仍然是配置错误（0 不是「关掉这段」——要关就从清单里删掉这一项），加载时抛，
 * 不悄悄兜成 4000，也不把 -5 当上限用（2026-12-02 修）。
 */
export function capOf(entry) {
  const raw = entry?.maxChars ?? entry?.maxBytes;
  if (raw === undefined || raw === null) return DEFAULT_CAP;
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : NaN;
  if (!(n >= 1)) {
    throw new Error(
      `inject.json 的单文件上限是配置非法：maxChars/maxBytes=${JSON.stringify(raw)}（必须是 >= 1 的数字；布尔、数组、字符串都不是上限——这是配置错，不是超预算。0 不是「关掉这段」，要关就删掉该段）。`,
    );
  }
  return n;
}

/**
 * 总预算：budgetChars 为准，兼容旧键 budgetBytes（2026-12-05 B-2：注入器官与体检各写过一份，
 * 体检用 `|| null` 会把 0 吞掉，两处口径不一致）。
 * 缺省/空串 → undefined；数字原样返回（0 与负数由 lib/inject.mjs 判它不合法，别在这里兜回默认值）。
 * 2026-12-09（HS-3）：非数字（布尔/数组/字符串）返回 NaN，同样由 lib/inject.mjs 报「配置不合法」——
 * 以前 `Number(true)` = 1，总预算被截成 1 字，界面却说「超总预算」。
 */
export function budgetOf(manifest) {
  const raw = manifest?.budgetChars ?? manifest?.budgetBytes;
  if (raw === undefined || raw === null || raw === "") return undefined;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : Number.NaN;
}

/**
 * 注入源路径的唯一解析口（2026-12-09 HS-4）：相对路径以 inject.json 所在目录为基准。
 * 没有清单路径时拒绝相对路径——按进程 cwd 解释会与体检各读一份，那是静默错果。
 */
export function resolveSourcePath(rawPath, manifestPath = "") {
  const text = String(rawPath ?? "");
  if (text === "") return text;
  if (isAbsolute(text)) return text;
  const base = String(manifestPath ?? "").trim();
  if (base === "") {
    throw new Error(
      `inject.json 的源路径必须是绝对路径：${JSON.stringify(text)}（相对路径按进程 cwd 解释会与体检各读一份；清单里的相对路径由 readManifest 按 inject.json 所在目录解析）。`,
    );
  }
  return resolve(dirname(base), text);
}

/** 清单条目：只解析有 path 的协议/文档项；形状不对的原样留着，由 readSource 报缺失。 */
function normalizeEntry(entry, manifestPath) {
  if (entry === null || typeof entry !== "object" || typeof entry.path !== "string" || entry.path === "") return entry;
  const resolved = resolveSourcePath(entry.path, manifestPath);
  return resolved === entry.path ? entry : { ...entry, path: resolved };
}

/**
 * 读清单。ok=false 表示读不到（缺失提示由调用方决定怎么表达）。
 * 条目里的相对 path 在这里按清单所在目录解析成绝对路径：同一个清单，无论从哪个 cwd 读，
 * 都指向同一份源文件（2026-12-09 HS-4）。体检输出用的条目路径因此也是绝对路径。
 */
export function readManifest(manifestPath) {
  try {
    const parsed = readJson(manifestPath);
    const manifest = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    if (manifest === null) return { ok: true, manifest: parsed };
    return {
      ok: true,
      manifest: {
        ...manifest,
        protocol: normalizeEntry(manifest.protocol, manifestPath),
        ...(manifest.authority !== null && typeof manifest.authority === "object"
          ? {
              authority: {
                ...manifest.authority,
                ...(Array.isArray(manifest.authority.files)
                  ? { files: manifest.authority.files.map((entry) => normalizeEntry(entry, manifestPath)) }
                  : {}),
              },
            }
          : {}),
      },
    };
  } catch (error) {
    // 2026-12-04：带上原因——编码/权限问题被说成「读不到路径」正是 text-io 要避免的误诊。
    return { ok: false, manifest: null, reason: String(error?.message ?? error).slice(0, 120) };
  }
}

/**
 * 读一个注入源。entry 是 protocol 项。
 * 返回 raw（未截断、已 trim）、chars（截断前字符数）、cap、overCap、missing。
 * path 是实际读取的绝对路径；基准见 resolveSourcePath。
 */
export function readSource(entry, label, title = label, manifestPath = "") {
  const fallbackPath = "(inject.json 缺 path)";
  if (entry === null || entry === undefined || typeof entry.path !== "string") {
    return { label, title, path: fallbackPath, raw: "", chars: 0, cap: capOf(entry), overCap: false, missing: true };
  }
  const cap = capOf(entry);
  try {
    const path = resolveSourcePath(entry.path, manifestPath);
    const raw = readText(path).trim();
    return { label, title, path, raw, chars: raw.length, cap, overCap: raw.length > cap, missing: false };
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
