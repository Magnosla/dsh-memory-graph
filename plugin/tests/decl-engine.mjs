// 声明引擎（批 A·报告模式）：同一对拍，两种出口。
//
// 对拍 = 人写的声明表（decl）+ 机器从实现推导的实况（live）；接入点给 compare，产出差异条目。
// 出口由 mode 决定：report 只产清单、不拦截、恒 exit 0；enforce 差异非空 exit 1。
// 条目只用 JSON 可表达的值：undefined/NaN/Map/Set/Date/类实例一律拒（"没有这个键"用条件展开）。
//
// 契约：compareAccessPoint(ap) → entries[]；run({ names, accessPoints, outDir, enforce }) → { exitCode, total, reports }。
// 依赖：node:fs/path/url。不读时钟、不读宿主。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DECL_POINTS } from "../immunity/tables/decl-points.mjs";

export const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/tests
export const PLUGIN = resolve(HERE, ".."); // plugin 树
// 2026-12-12（职责声明通电·第 1 级）：unknown-shape 是职责声明接入点的第四类条目（词表外边界形状）。
// 2026-12-12（职责声明双向对拍）：duty-unsupported 是第五类（声明有、推导无）；只带 key/kind/hint，JSON 可表达。
export const ENTRY_KINDS = Object.freeze(["no-decl", "no-live", "unknown-live", "declared-vs-live", "drifted", "unknown-shape", "duty-unsupported"]);

/** JSON 可表达性检查：可 → null；不可 → 一句问题描述（含路径）。 */
export function isJsonSafe(value, path = "$") {
  if (value === undefined) return `${path} 是 undefined`;
  if (value === null) return null;
  const type = typeof value;
  if (type === "number") return Number.isFinite(value) ? null : `${path} 不是有限数`;
  if (type === "string" || type === "boolean") return null;
  if (type === "function" || type === "symbol" || type === "bigint") return `${path} 的类型 ${type} 不可 JSON 化`;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const problem = isJsonSafe(value[index], `${path}[${index}]`);
      if (problem !== null) return problem;
    }
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return `${path} 不是普通对象（类实例不可 JSON 化）`;
  for (const [key, item] of Object.entries(value)) {
    const problem = isJsonSafe(item, `${path}.${key}`);
    if (problem !== null) return problem;
  }
  return null;
}

function normalizeEntry(name, entry, index) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${name}: 第 ${index + 1} 条不是对象`);
  }
  if (typeof entry.key !== "string" || entry.key.trim() === "") {
    throw new Error(`${name}: 第 ${index + 1} 条缺 key`);
  }
  if (!ENTRY_KINDS.includes(entry.kind)) {
    throw new Error(`${name}: 条目 ${entry.key} 的 kind 非法：${JSON.stringify(entry.kind)}`);
  }
  const hint = entry.hint === undefined ? "" : entry.hint;
  if (typeof hint !== "string") throw new Error(`${name}: 条目 ${entry.key} 的 hint 必须是字符串`);
  const normalized = {
    name,
    key: entry.key,
    kind: entry.kind,
    decl: entry.decl === undefined ? null : entry.decl,
    live: entry.live === undefined ? null : entry.live,
    hint,
  };
  for (const field of ["decl", "live"]) {
    const problem = isJsonSafe(normalized[field], `${name}.${entry.key}.${field}`);
    if (problem !== null) throw new Error(problem);
  }
  return normalized;
}

function validateAccessPoint(ap) {
  if (ap === null || typeof ap !== "object") throw new Error("接入点不是对象");
  if (typeof ap.name !== "string" || ap.name.trim() === "") throw new Error("接入点缺 name");
  if (typeof ap.compare !== "function") throw new Error(`${ap.name}: 缺 compare(decl, live)`);
}

/** 跑一个接入点：声明源 vs 实况源 → 已排序、去重的条目（不写盘、不判红）。 */
export function compareAccessPoint(ap) {
  validateAccessPoint(ap);
  const decl = ap.decl === undefined ? {} : ap.decl;
  const live = typeof ap.live === "function" ? ap.live({ plugin: PLUGIN }) : ap.live;
  const raw = ap.compare(decl, live);
  if (!Array.isArray(raw)) throw new Error(`${ap.name}: compare 必须返回数组`);
  const seen = new Set();
  const entries = [];
  raw.forEach((entry, index) => {
    const normalized = normalizeEntry(ap.name, entry, index);
    const dedupe = `${normalized.kind}::${normalized.key}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    entries.push(normalized);
  });
  entries.sort((left, right) => {
    if (left.key !== right.key) return left.key < right.key ? -1 : 1;
    if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
    return 0;
  });
  return entries;
}

/** 稳定序列化：无时钟、无随机序；同一棵树跑两次字节一致。 */
export function serializeEntries(entries) {
  return `${JSON.stringify(entries, null, 2)}\n`;
}

/** 按约定载入 tests/decl/<name>.mjs。 */
export async function loadAccessPoint(name) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`接入点名非法：${name}`);
  const file = join(HERE, "decl", `${name}.mjs`);
  if (!existsSync(file)) throw new Error(`接入点不存在：${file}`);
  return import(pathToFileURL(file).href);
}

// 输出根：默认落 _AI协作区\tmp\decl-report；--out 相对路径也以 _AI协作区 为基。
function outBase() {
  return resolve(PLUGIN, "..", "..");
}

/**
 * 跑一组接入点。
 * accessPoints 显式给（测试）优先；否则按 names 载入。
 * outDir 非 null 时每接入点写 <outDir>/<name>.json。
 */
export async function run({ names = [], accessPoints = null, outDir = null, enforce = false, log = console } = {}) {
  const points = accessPoints ?? (await Promise.all(names.map((name) => loadAccessPoint(name))));
  if (points.length === 0) throw new Error("没有接入点可跑（names 与 accessPoints 都为空）");
  const reports = [];
  for (const ap of points) {
    const entries = compareAccessPoint(ap);
    reports.push({ name: ap.name, entries });
    if (outDir !== null) {
      const dir = isAbsolute(outDir) ? outDir : join(outBase(), outDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${ap.name}.json`), serializeEntries(entries), "utf8");
    }
    const counts = {};
    for (const entry of entries) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
    const detail = Object.entries(counts)
      .map(([kind, count]) => `${kind} ${count}`)
      .join("、");
    log.error(`${ap.name}: ${entries.length} 条${detail === "" ? "" : `（${detail}）`}`);
  }
  const total = reports.reduce((sum, report) => sum + report.entries.length, 0);
  return { exitCode: enforce && total > 0 ? 1 : 0, total, reports };
}

async function main() {
  const args = process.argv.slice(2);
  let only = null;
  let outDir = null;
  let enforce = false;
  for (const arg of args) {
    if (arg.startsWith("--only=")) only = arg.slice("--only=".length);
    else if (arg.startsWith("--out=")) outDir = arg.slice("--out=".length);
    else if (arg === "--enforce") enforce = true;
    else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  // --only 可选（2026-12-11 批 C9）：缺省用 immunity/tables/decl-points.mjs 的单源名单；显式给仍支持。
  if (only !== null && only.trim() === "") {
    console.error("--only 为空：给名字列表，或整条去掉用默认名单");
    process.exit(2);
  }
  const names = only === null ? [...DECL_POINTS] : only.split(",").map((name) => name.trim()).filter((name) => name !== "");
  if (names.length === 0) {
    console.error("--only 里没有名字");
    process.exit(2);
  }
  try {
    const result = await run({ names, outDir, enforce });
    process.exitCode = result.exitCode;
  } catch (error) {
    console.error(`decl-engine 失败：${error?.message ?? error}`);
    process.exitCode = 2;
  }
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) await main();
