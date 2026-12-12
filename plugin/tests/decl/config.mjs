// 配置面接入点（报告模式，批 C21b · #9「配置面」）：声明源 = 根 switches.json（同一份表，
// lib/switch-check.mjs 是另一个消费者），实况源 = 生产文件里的读取点。不另开第二张声明表。
//
// 扫描口径（与 switch-check 共用同一份实现，不在这里复制）：
//   config：config.k / config?.k / config["k"] / config?.["k"] / const { a, b: c } = config ；
//   env：process.env.X / process.env["X"] ；
//   数据文件键：静态不可从读者推出键名，声明里用 reader + pattern（先例是 params.json 的 match）——
//     扫描器只验证「声明的那一行所在文件里确实出现该 pattern」（剥注释、剥字符串后）。
// 对拍：
//   实况有、声明无      → no-decl（补进 switches.json）
//   声明有、实况无      → no-live（死声明；数据文件键 = pattern 在 reader 里找不到）
//   声明缺四列之一      → unknown-live（C2 的入口：先红，补齐后转绿）
//   只有 CLI 消费者、未标 intentional → unknown-live（C6：运行期不生效的配置必须写明）
//   声明的 reader 文件与实况读者文件不符 → declared-vs-live
// 报告模式：`node tests/decl-engine.mjs --only=config --out=...` 产清单、恒 exit 0。
//
// 依赖：node:fs/path/url、lib/switch-check.mjs 的 productionFiles/CONFIG_READ/ENV_READ/两个剥注释函数；
//      不静态 import decl-engine（顶层 await 环，见 failure-path）。
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_READ,
  ENV_READ,
  productionFiles,
  stripComments,
  stripCommentsKeepStrings,
} from "../../lib/switch-check.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/tests/decl
const PLUGIN = resolve(HERE, "..", ".."); // plugin 树
export const SWITCHES = join(PLUGIN, "switches.json");

export const name = "config";

/** #9 的四列：缺一即 unknown-live。base/why 等是描述列，不计入硬要求。 */
export const REQUIRED_FIELDS = Object.freeze(["type", "empty", "default", "reader"]);

/** 声明表（switches.json）：env / config / data 三段。data 的键已带文件名#键。 */
export function readTable() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(SWITCHES, "utf8"));
  } catch (error) {
    throw new Error(`switches.json 读不了或不是合法 JSON：${error?.message ?? error}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("switches.json 不是对象");
  }
  for (const section of ["env", "config", "data"]) {
    if (parsed[section] === undefined) continue;
    if (parsed[section] === null || typeof parsed[section] !== "object" || Array.isArray(parsed[section])) {
      throw new Error(`switches.json 的 ${section} 段必须是对象`);
    }
  }
  return parsed;
}

/** 三段 → 扁平条目（key 带前缀）；形状坏了当场抛，不静默跳过。 */
export function buildEntries(table = readTable()) {
  const entries = [];
  const seen = new Set();
  const add = (key, entry, defaultSource) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${key} 不是对象`);
    if (typeof entry.reader !== "string" || entry.reader.trim() === "") throw new Error(`${key} 缺 reader（file:line）`);
    if (seen.has(key)) throw new Error(`switches.json 重复键：${key}`);
    seen.add(key);
    entries.push({ ...entry, key, source: typeof entry.source === "string" ? entry.source : defaultSource });
  };
  for (const [key, entry] of Object.entries(table.env ?? {})) add(`env.${key}`, entry, "env");
  for (const [key, entry] of Object.entries(table.config ?? {})) add(`config.${key}`, entry, "host-config");
  for (const [key, entry] of Object.entries(table.data ?? {})) add(`data.${key}`, entry, "data-file");
  return entries;
}

export const CONFIG_ENTRIES = buildEntries();

export const decl = { entries: Object.fromEntries(CONFIG_ENTRIES.map((entry) => [entry.key, entry])) };

// 2026-12-12（C21b）：方括号形态要保留字符串才看得见（sanitize 默认把字符串空白化）；
// 解构形态只在代码里出现（字符串已剥），因此分开用两份文本。
const CONFIG_BRACKET = /(?<![\w.])config\s*\??\.?\s*\[\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\]/g;
const CONFIG_DESTRUCTURE = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*config\b/g;
const ENV_BRACKET = /process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
const IDENT = /^[A-Za-z_$][\w$]*$/;

function lineAt(text, index) {
  let line = 1;
  for (let at = 0; at < index; at += 1) if (text[at] === "\n") line += 1;
  return line;
}

function add(bucket, key, where) {
  if (bucket[key] === undefined) bucket[key] = new Set();
  bucket[key].add(where);
}

/** 扫一段源码 → { config, env, data, files }。data 由声明里的 reader+pattern 反查。 */
function scanOne(rel, source, out) {
  const raw = String(source ?? "");
  const code = stripComments(raw);
  const keep = stripCommentsKeepStrings(raw);
  out.files.set(rel, { code, keep });
  for (const match of code.matchAll(CONFIG_READ)) add(out.config, match[1], `${rel}:${lineAt(code, match.index)}`);
  for (const match of keep.matchAll(CONFIG_BRACKET)) add(out.config, match[1], `${rel}:${lineAt(keep, match.index)}`);
  for (const match of code.matchAll(CONFIG_DESTRUCTURE)) {
    for (const part of match[1].split(",")) {
      const name = part.split(":")[0].split("=")[0].trim().replace(/^\.\.\./, "");
      if (IDENT.test(name)) add(out.config, name, `${rel}:${lineAt(code, match.index)}`);
    }
  }
  for (const match of code.matchAll(ENV_READ)) add(out.env, match[1] ?? match[2], `${rel}:${lineAt(code, match.index)}`);
  for (const match of keep.matchAll(ENV_BRACKET)) add(out.env, match[1], `${rel}:${lineAt(keep, match.index)}`);
}

function readTree(plugin) {
  const sources = [];
  for (const rel of productionFiles(plugin)) {
    let source;
    try {
      source = readFileSync(join(plugin, rel), "utf8");
    } catch (error) {
      throw new Error(`读不了生产文件 ${rel}：${error?.message ?? error}`);
    }
    sources.push({ file: rel, source });
  }
  if (sources.length === 0) throw new Error("扫描面为空：0 个生产文件");
  return sources;
}

function normalizeSources(sources) {
  if (Array.isArray(sources)) return sources;
  if (sources !== null && typeof sources === "object") {
    return Object.entries(sources).map(([file, source]) => ({ file, source }));
  }
  throw new Error("ctx.sources 必须是 [{ file, source }] 数组或 { rel: src } 对象");
}

/** 实况：ctx.sources 注入（测试）优先；否则扫生产树（根脚本 + GATED_DIRS）。 */
export function live(ctx = {}) {
  const plugin = typeof ctx.plugin === "string" && ctx.plugin !== "" ? ctx.plugin : PLUGIN;
  const sources = ctx.sources === undefined ? readTree(plugin) : normalizeSources(ctx.sources);
  const out = { config: {}, env: {}, data: {}, files: new Map() };
  for (const item of sources) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error("ctx.sources 的项必须是 { file, source } 对象");
    const rel = String(item.file ?? "").replace(/\\/g, "/");
    if (rel === "") throw new Error("ctx.sources 的项缺 file");
    scanOne(rel, item.source, out);
  }
  // 数据文件键：只在声明的 reader 文件里找 pattern（同一份 stripped 文本，注释/字符串已剥）。
  for (const entry of CONFIG_ENTRIES) {
    if (entry.source !== "data-file") continue;
    const file = String(entry.reader ?? "").split(":")[0];
    const pattern = String(entry.pattern ?? "");
    if (file === "" || pattern === "") continue;
    const scanned = out.files.get(file);
    if (scanned === undefined) continue;
    const at = scanned.code.indexOf(pattern);
    if (at < 0) continue;
    add(out.data, entry.key, `${file}:${lineAt(scanned.code, at)}`);
  }
  const flat = { config: {}, env: {}, data: {} };
  for (const bucket of ["config", "env", "data"]) {
    for (const [key, set] of Object.entries(out[bucket])) flat[bucket][key] = [...set].sort();
  }
  return flat;
}

const byKey = (left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0);

function readerFile(of) {
  const first = Array.isArray(of) ? of[0] : of;
  return String(first ?? "").split(":")[0];
}

/** 对拍：声明表（key 已带前缀）× 实况 → 条目数组（排序稳定）。 */
export function compare(declared, observed) {
  const entries = declared?.entries;
  if (entries === null || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("decl.entries 必须是对象");
  }
  const lives = {
    ...Object.fromEntries(Object.entries(observed?.config ?? {}).map(([key, at]) => [`config.${key}`, at])),
    ...Object.fromEntries(Object.entries(observed?.env ?? {}).map(([key, at]) => [`env.${key}`, at])),
    ...Object.fromEntries(Object.entries(observed?.data ?? {})),
  };
  const problems = [];

  for (const [key, at] of Object.entries(lives)) {
    if (entries[key] === undefined) {
      problems.push({
        key,
        kind: "no-decl",
        live: { readers: at },
        hint: `生产文件读了 ${key}，声明表没有——补进 switches.json`,
      });
    }
  }

  for (const [key, entry] of Object.entries(entries)) {
    const missing = REQUIRED_FIELDS.filter((field) => typeof entry?.[field] !== "string" || entry[field].trim() === "");
    if (missing.length > 0) {
      problems.push({
        key,
        kind: "unknown-live",
        decl: { missing },
        hint: `声明缺四列：${missing.join("、")}（type / empty / default / reader 是 #9 的硬要求）`,
      });
    }
    const live = lives[key];
    if (live === undefined) {
      problems.push({
        key,
        kind: "no-live",
        decl: { source: entry?.source ?? "", reader: entry?.reader ?? "", pattern: entry?.pattern ?? "" },
        hint:
          entry?.source === "data-file"
            ? `声明有、reader 里找不到 pattern「${entry?.pattern ?? "（缺）"}」——死声明或 reader 写错（pattern 是精确子串；读点换写法/搬家时同步改 reader/pattern）`
            : `声明有、生产文件里没有读者——死声明或搬家后没改登记`,
      });
      continue;
    }
    const declaredFile = String(entry?.reader ?? "").split(":")[0];
    if (declaredFile !== "" && readerFile(live) !== "" && declaredFile !== readerFile(live)) {
      problems.push({
        key,
        kind: "declared-vs-live",
        decl: { reader: entry.reader },
        live: { readers: live },
        hint: `声明 reader 是 ${declaredFile}，实况读者是 ${readerFile(live)}——搬家后没改声明`,
      });
    }
    if (entry?.runtimeConsumer === false && entry?.intentional !== true) {
      problems.push({
        key,
        kind: "unknown-live",
        decl: { runtimeConsumer: false, intentional: entry?.intentional ?? false },
        live: { readers: live },
        hint: "这条只有 CLI/测试消费者，运行期不生效——标 intentional: true 并写 why，或删掉该键",
      });
    }
  }

  return problems.sort(byKey);
}

// —— checks（decl 套件用：先证扫描能红，再钉真实树） ——

function onlyLive(table) {
  return Object.keys(table).sort();
}

async function configDotForm() {
  const observed = live({ sources: [{ file: "index.js", source: "const root = config?.root;\nconst m = config.maintenance;\n" }] });
  const got = onlyLive(observed.config);
  if (!got.includes("root") || !got.includes("maintenance")) throw new Error(`没认出 config.<key>：${got.join(",")}`);
}

async function configBracketForm() {
  const observed = live({ sources: [{ file: "index.js", source: 'const d = config?.["diaryIndex"];\nconst f = config["fileMapPath"];\n' }] });
  const got = onlyLive(observed.config);
  if (!got.includes("diaryIndex") || !got.includes("fileMapPath")) throw new Error(`没认出方括号形态：${got.join(",")}`);
}

async function configDestructureForm() {
  const observed = live({ sources: [{ file: "index.js", source: "const { root, docPath: doc } = config;\n" }] });
  const got = onlyLive(observed.config);
  if (!got.includes("root") || !got.includes("docPath")) throw new Error(`没认出解构形态：${got.join(",")}`);
}

async function envForms() {
  const observed = live({
    sources: [{ file: "lib/paths.mjs", source: 'const a = process.env.DSH_MEMORY_DATA;\nconst b = process.env["DSH_PROFILE_DIR"];\n' }],
  });
  const got = onlyLive(observed.env);
  if (!got.includes("DSH_MEMORY_DATA") || !got.includes("DSH_PROFILE_DIR")) throw new Error(`没认出 env 读法：${got.join(",")}`);
}

async function commentsAreNotReaders() {
  const observed = live({
    sources: [{ file: "lib/ghost.mjs", source: "// config.ghost\n/* config.ghost2 */\nconst s = \"config.ghost3\";\n" }],
  });
  const got = onlyLive(observed.config);
  if (got.length !== 0) throw new Error(`注释/字符串里的 config.x 不应计数，实得 ${got.join(",")}`);
}

async function missingColumnsAreUnknownLive() {
  const point = compare(
    { entries: { "config.root": { key: "config.root", source: "host-config", reader: "index.js:1" } } },
    { config: { root: ["index.js:1"] }, env: {}, data: {} },
  );
  const hit = point.find((entry) => entry.key === "config.root" && entry.kind === "unknown-live");
  if (hit === undefined) throw new Error(`缺四列应报 unknown-live，实得 ${point.map((e) => e.kind).join(",") || "空"}`);
  for (const field of ["type", "empty", "default"]) {
    if (!hit.decl.missing.includes(field)) throw new Error(`缺列清单应含 ${field}，实得 ${hit.decl.missing.join("、")}`);
  }
  if (hit.decl.missing.includes("reader")) throw new Error("reader 已给，不该算缺列");
}

async function buildEntriesRejectsBadShapes() {
  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  if (!throws(() => buildEntries({ config: { a: { type: "x" } } }))) {
    throw new Error("缺 reader 的条目应抛错");
  }
  if (!throws(() => buildEntries({ data: { "x.json#k": { pattern: "x" } } }))) throw new Error("data 段缺 reader 应抛错");
  if (!throws(() => buildEntries({ config: { a: { reader: "  " } } }))) throw new Error("空白 reader 应抛错");
  if (!throws(() => buildEntries({ config: { a: null } }))) throw new Error("非对象条目应抛错");
}

async function unreadDeclIsNoLive() {
  const point = compare(
    { entries: { "config.dead": { key: "config.dead", source: "host-config", type: "boolean", empty: "x", default: "false", reader: "index.js:9" } } },
    { config: {}, env: {}, data: {} },
  );
  if (point.length !== 1 || point[0].kind !== "no-live") throw new Error(`死声明应报 no-live，实得 ${point.map((e) => e.kind).join(",") || "空"}`);
}

async function dataPatternAbsentIsNoLive() {
  const point = compare(
    {
      entries: {
        "data.inject.json#ghost": {
          key: "data.inject.json#ghost",
          source: "data-file",
          type: "number",
          empty: "x",
          default: "1",
          reader: "lib/inject-read.mjs:1",
          pattern: "__ghost_pattern__",
        },
      },
    },
    { config: {}, env: {}, data: {} },
  );
  if (point.length !== 1 || point[0].kind !== "no-live") throw new Error(`数据文件键 pattern 缺失应报 no-live，实得 ${point.map((e) => e.kind).join(",") || "空"}`);
}

async function cliOnlyNeedsIntentional() {
  const entry = {
    key: "data.x#y",
    source: "data-file",
    type: "array",
    empty: "x",
    default: "无",
    reader: "check-injection.mjs:1",
    pattern: "manifest",
    runtimeConsumer: false,
  };
  const withLive = { config: {}, env: {}, data: { "data.x#y": ["check-injection.mjs:1"] } };
  const red = compare({ entries: { [entry.key]: entry } }, withLive);
  if (!red.some((item) => item.kind === "unknown-live")) throw new Error("CLI-only 未标 intentional 应报 unknown-live");
  const green = compare({ entries: { [entry.key]: { ...entry, intentional: true } } }, withLive);
  if (green.length !== 0) throw new Error(`标了 intentional 后应无条目，实得 ${green.map((e) => e.kind).join(",")}`);
}

async function productionTreeCompareEmpty() {
  const point = compare(decl, live({}));
  if (point.length !== 0) {
    throw new Error(
      `真实树 decl/live 应空，实得 ${point.length} 条：${point.slice(0, 3).map((entry) => `${entry.kind} ${entry.key}`).join(" | ")}`,
    );
  }
}

export const checks = [
  ["配置：认出 config.<key> 读法", configDotForm],
  ["配置：认出 config[\"k\"] 方括号读法", configBracketForm],
  ["配置：认出 const { … } = config 解构", configDestructureForm],
  ["配置：认出 process.env 两种读法", envForms],
  ["配置：注释/字符串里的 config.x 不计", commentsAreNotReaders],
  ["配置：声明缺四列 → unknown-live（合成）", missingColumnsAreUnknownLive],
  ["配置：声明表缺 reader/非对象条目抛错（合成）", buildEntriesRejectsBadShapes],
  ["配置：声明有、实况无 → no-live（合成）", unreadDeclIsNoLive],
  ["配置：数据文件键 pattern 不在 reader → no-live（合成）", dataPatternAbsentIsNoLive],
  ["配置：只有 CLI 消费者需标 intentional（合成）", cliOnlyNeedsIntentional],
  ["配置：生产树 decl/live 对拍为空", productionTreeCompareEmpty],
];
