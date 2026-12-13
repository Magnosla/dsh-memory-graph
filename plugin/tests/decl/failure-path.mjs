// 失败路径接入点（报告模式）：把生产树里五类「失败路径」形状抽成清单，
// 对拍人写的登记表 immunity/tables/locks/failure-path.lock.json。
//
// 形状：process.exit( / throw（词边界）/ return false / catch 块尾部的 return 空值
//       （[]、{}、null、undefined、裸 return）/ catch 体静默吞错（swallowed-catch）；
//       key 里的 shape 记 exit / throw / return-false / return-empty / swallowed-catch。
// return-empty 的口径（2026-12-12 形状面补齐）：只有 catch 块**末尾语句**的空值 return 算「把异常改写为
// 没有」（静默吞错）；函数体里普通的 return []、try 里的 return、catch 里 if 分支的提前 return 都不算——
// 它们的值没有把 catch 的失败语义替换成「空结果」。
// swallowed-catch 的口径（2026-12-12 第五类）：catch 体**非空**，且体内（函数作用域之外）没有任何退出/转移
// （throw / return / continue / break / process.exit( / process.abort(）——「抓到后记一笔就继续」。函数体/箭头
// 函数块体内的 return 不算 catch 的退出（嵌套函数自己的返回）；if/for/while/try 的块内 return 算。process.exitCode
// 只是标记、进程继续，不算退出。每个 catch 块至多一条，锚在该 catch 的 `{` 行。
// key：<文件>::<符号>#<shape>:<head40>~<hash8>[~N]；符号 = 最近外层命名函数（函数声明 / const 箭头 / 方法，含 async），
//      没有则为 <module>；head40 = 命中所在整行在「只剥注释」的源码里折叠空白、trim 后的前 40 字；
//      hash8 = 同一整行规范化文本的 SHA-256 前 8 个 hex（整行不截断）；同 (file, symbol, shape) 内整行完全相同
//      时按出现顺序追加 ~2、~3（第一份不加）。插入新行不影响旧 key；改行得新 key，由 drifted 配对识别。
// 声明表条目校验（schema）：why / assertion 非空字符串，semantic ∈ broken/rejected/control，
// check ∈ executable/text-template/none；via 可选数组，每项必须是已登记 key 且不得自指；旧字段 assertionType 不许残留。
// compare：live 有、decl 无 → no-decl；decl 有、live 无 → no-live；同 file::symbol#shape 前缀的按 key 排序
//      一对一配成 drifted（decl=旧登记值，live=新实况），配不上的保留原类并注明「无配对」。
//
// 依赖：node:fs/path/url/crypto、lib/policy-scan.mjs 的 sanitize（剥注释；整行保留字符串原文）、lib/tree.mjs 的 GATED_DIRS。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GATED_DIRS } from "../../lib/tree.mjs";
import { sanitize } from "../../lib/policy-scan.mjs";
import { mergeEntries, pairDrifted, scanSource } from "../../lib/decl-scan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/tests/decl
const PLUGIN = resolve(HERE, "..", ".."); // plugin 树

export const name = "failure-path";

const LOCK_FILE = join(PLUGIN, "immunity", "tables", "locks", "failure-path.lock.json");
const SHARD_DIR = join(PLUGIN, "immunity", "tables", "locks", "failure-path.d");

function readDeclFile(file, label) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`声明文件读不了或不是合法 JSON：${label}（${file}）：${error?.message ?? error}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`声明表不是对象：${label}（${file}）`);
  }
  const entries = parsed.entries;
  if (entries === null || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error(`声明表缺 entries 对象：${label}（${file}）`);
  }
  return { file, label, parsed, entries };
}

function listShardFiles(shardDir) {
  if (!existsSync(shardDir)) return [];
  if (!statSync(shardDir).isDirectory()) throw new Error(`分片路径不是目录：${shardDir}`);
  return readdirSync(shardDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(shardDir, name));
}

/** 读主文件 + 分片目录的 *.json，交给 mergeEntries 合并；同 key 重复由它抛错。 */
function loadDeclFrom(declFile = LOCK_FILE, shardDir = SHARD_DIR) {
  const main = readDeclFile(declFile, "主文件");
  const sources = [{ file: main.file, entries: main.entries }];
  for (const file of listShardFiles(shardDir)) {
    const label = `分片 ${file.slice(shardDir.length + 1)}`;
    const shard = readDeclFile(file, label);
    sources.push({ file, entries: shard.entries });
  }
  return { ...main.parsed, entries: mergeEntries(sources) };
}

function loadDecl() {
  return loadDeclFrom();
}

/** 声明表：{ "$howTo": [...], "entries": { key: { why, assertion, semantic, check, via? } } }。 */
export const decl = loadDecl();

/** 实况：ctx.sources 注入（测试）优先；否则扫生产树。返回 { [key]: { file, symbol, shape, head, hash } }。 */
export function live(ctx = {}) {
  const plugin = typeof ctx.plugin === "string" && ctx.plugin !== "" ? ctx.plugin : PLUGIN;
  const sources = ctx.sources === undefined ? readProductionSources(plugin) : ctx.sources;
  if (!Array.isArray(sources)) throw new Error("ctx.sources 必须是 [{ file, source }] 数组");
  if (sources.length === 0) throw new Error("扫描面为空：0 个源文件");
  const table = {};
  for (const item of sources) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("ctx.sources 的项必须是 { file, source } 对象");
    }
    const rel = String(item.file ?? "").replace(/\\/g, "/");
    if (rel === "") throw new Error("ctx.sources 的项缺 file");
    const source = String(item.source ?? "");
    const scanned = scanSource(rel, source);
    for (const [key, value] of Object.entries(scanned)) {
      if (Object.prototype.hasOwnProperty.call(table, key)) throw new Error(`key 冲突：${key}`);
      table[key] = value;
    }
  }
  return table;
}

const SEMANTICS = new Set(["broken", "rejected", "control"]);
const CHECKS = new Set(["executable", "text-template", "none"]);

/** 声明表条目校验（schema 冻结）：字段合法、via 每项已登记且不自指；违反一律抛错，不静默跳过。 */
function validateDeclared(declared) {
  for (const [key, entry] of Object.entries(declared)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`登记 ${key} 不是对象`);
    }
    if (Object.prototype.hasOwnProperty.call(entry, "assertionType")) {
      throw new Error(`登记 ${key} 残留旧字段 assertionType`);
    }
    for (const field of ["why", "assertion"]) {
      if (typeof entry[field] !== "string" || entry[field].trim() === "") {
        throw new Error(`登记 ${key} 的 ${field} 必须是非空字符串`);
      }
    }
    if (!SEMANTICS.has(entry.semantic)) {
      throw new Error(`登记 ${key} 的 semantic 必须是 broken/rejected/control，实得 ${JSON.stringify(entry.semantic)}`);
    }
    if (!CHECKS.has(entry.check)) {
      throw new Error(`登记 ${key} 的 check 必须是 executable/text-template/none，实得 ${JSON.stringify(entry.check)}`);
    }
    if (entry.via !== undefined) {
      if (!Array.isArray(entry.via) || entry.via.length === 0) {
        throw new Error(`登记 ${key} 的 via 必须是非空数组`);
      }
      for (const target of entry.via) {
        if (typeof target !== "string" || target === "") throw new Error(`登记 ${key} 的 via 项必须是非空字符串`);
        if (target === key) throw new Error(`登记 ${key} 的 via 不得指向自己`);
        if (!Object.prototype.hasOwnProperty.call(declared, target)) {
          throw new Error(`登记 ${key} 的 via 指向未登记 key：${target}`);
        }
      }
    }
  }
}

/** 对拍：校验声明字段后交给 lib/decl-scan.mjs 的 pairDrifted。 */
export function compare(declTable, liveTable) {
  if (declTable === null || typeof declTable !== "object" || Array.isArray(declTable)) {
    throw new Error("decl 必须是对象（{ $howTo, entries }）");
  }
  const declared = declTable.entries;
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) {
    throw new Error("decl.entries 必须是对象");
  }
  if (liveTable === null || typeof liveTable !== "object" || Array.isArray(liveTable)) {
    throw new Error("live 必须是对象");
  }
  validateDeclared(declared);
  return pairDrifted(declared, liveTable);
}

// —— 扫描实现 ——

const byName = (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);

function isExcluded(rel) {
  const first = String(rel).split("/")[0];
  return first === "tests" || first === "backups" || first === "github" || first.startsWith("tmp");
}

function walkMjs(dir, prefix, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort(byName)) {
    const rel = `${prefix}/${entry.name}`;
    if (isExcluded(rel)) continue;
    if (entry.isDirectory()) walkMjs(join(dir, entry.name), rel, out);
    else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(rel);
  }
}

/** 生产树源文件：根 *.mjs/*.js + GATED_DIRS 下的 .mjs（递归）。任何一项对不上就停下抛错。 */
function readProductionSources(plugin) {
  const rels = [];
  for (const entry of readdirSync(plugin, { withFileTypes: true }).sort(byName)) {
    if (!entry.isFile()) continue;
    const rel = entry.name;
    if (!(rel.endsWith(".mjs") || rel.endsWith(".js"))) continue;
    if (isExcluded(rel)) continue;
    rels.push(rel);
  }
  for (const dir of GATED_DIRS) {
    const abs = join(plugin, dir);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new Error(`GATED_DIRS 里的目录不存在：${dir}（清单与树不符，停下）`);
    }
    walkMjs(abs, dir, rels);
  }
  if (rels.length === 0) throw new Error("扫描面为空：0 个源文件（清单与树不符，停下）");
  return rels.map((rel) => ({ file: rel, source: readFileSync(join(plugin, rel), "utf8") }));
}

// —— checks（先写、先红；实现后转绿） ——

/** 本地 JSON 可表达性检查（不与引擎互相 import：引擎 CLI 用顶层 await 跑接入点，静态回指会死锁）。 */
function jsonProblem(value, path = "$") {
  if (value === undefined) return `${path} 是 undefined`;
  if (value === null) return null;
  const type = typeof value;
  if (type === "number") return Number.isFinite(value) ? null : `${path} 不是有限数`;
  if (type === "string" || type === "boolean") return null;
  if (type === "function" || type === "symbol" || type === "bigint") return `${path} 的类型 ${type} 不可 JSON 化`;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const problem = jsonProblem(value[index], `${path}[${index}]`);
      if (problem !== null) return problem;
    }
    return null;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return `${path} 不是普通对象（类实例不可 JSON 化）`;
  for (const [key, item] of Object.entries(value)) {
    const problem = jsonProblem(item, `${path}.${key}`);
    if (problem !== null) return problem;
  }
  return null;
}

const FIXTURE_SOURCES = [
  {
    file: "lib/fixture.mjs",
    source: [
      "// 注释里的 process.exit(9) / throw fake / return false 都不算",
      "export function alpha(value) {",
      "  if (value) return false;",
      '  throw new Error("boom");',
      "}",
      "export const beta = (flag) => {",
      "  if (!flag) process.exit(1);",
      "  return false;",
      "};",
      "if (!alpha) process.exit(2);",
    ].join("\n"),
  },
];

// 在 alpha 的 return false 与已有 throw 之间插入一行新 throw。
const INSERTED_SOURCES = [
  {
    file: "lib/fixture.mjs",
    source: [
      "// 注释里的 process.exit(9) / throw fake / return false 都不算",
      "export function alpha(value) {",
      "  if (value) return false;",
      '  throw new Error("inserted");',
      '  throw new Error("boom");',
      "}",
      "export const beta = (flag) => {",
      "  if (!flag) process.exit(1);",
      "  return false;",
      "};",
      "if (!alpha) process.exit(2);",
    ].join("\n"),
  },
];

const DUPLICATE_SOURCES = [
  {
    file: "lib/dup.mjs",
    source: ['export function dup() {', '  throw new Error("same");', '  throw new Error("same");', "}"].join("\n"),
  },
];

// 改一行：只把 boom 的消息文字改成 boom2，key 应从旧锚漂到新锚。
const MODIFIED_SOURCES = [
  {
    file: "lib/fixture.mjs",
    source: [
      "// 注释里的 process.exit(9) / throw fake / return false 都不算",
      "export function alpha(value) {",
      "  if (value) return false;",
      '  throw new Error("boom2");',
      "}",
      "export const beta = (flag) => {",
      "  if (!flag) process.exit(1);",
      "  return false;",
      "};",
      "if (!alpha) process.exit(2);",
    ].join("\n"),
  },
];

// 删一行：去掉 alpha 的 throw 行。
const DELETED_SOURCES = [
  {
    file: "lib/fixture.mjs",
    source: [
      "// 注释里的 process.exit(9) / throw fake / return false 都不算",
      "export function alpha(value) {",
      "  if (value) return false;",
      "}",
      "export const beta = (flag) => {",
      "  if (!flag) process.exit(1);",
      "  return false;",
      "};",
      "if (!alpha) process.exit(2);",
    ].join("\n"),
  },
];

const FIXTURE_KEYS = [
  "lib/fixture.mjs::<module>#exit:if (!alpha) process.exit(2);~36df83f0",
  "lib/fixture.mjs::alpha#return-false:if (value) return false;~8d6e10ae",
  'lib/fixture.mjs::alpha#throw:throw new Error("boom");~4e8c2ba7',
  "lib/fixture.mjs::beta#exit:if (!flag) process.exit(1);~2eb68054",
  "lib/fixture.mjs::beta#return-false:return false;~dabbdf16",
];

const BOOM_KEY = 'lib/fixture.mjs::alpha#throw:throw new Error("boom");~4e8c2ba7';
const BOOM2_KEY = 'lib/fixture.mjs::alpha#throw:throw new Error("boom2");~d07d073f';

function keysOf(liveTable) {
  return Object.keys(liveTable).sort();
}

function expectKeys(liveTable, want) {
  const got = keysOf(liveTable);
  const left = [...want].sort().join("|");
  if (got.join("|") !== left) {
    throw new Error(`期望 ${[...want].sort().join(",")}，实得 ${got.join(",")}`);
  }
}

function fullDeclFor(liveTable, note = "测试") {
  return Object.fromEntries(
    Object.keys(liveTable).map((key) => [key, { why: note, assertion: note, semantic: "rejected", check: "executable" }]),
  );
}

function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

function declEntry(note) {
  return { why: note, assertion: note, semantic: "rejected", check: "executable" };
}

/** 合成临时树：主文件 + 可选分片目录（shards: null = 目录不存在）。 */
function makeDeclTree({ mainEntries = {}, shards = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "failure-path-shards-"));
  const mainFile = join(root, "failure-path.lock.json");
  writeFileSync(mainFile, JSON.stringify({ $howTo: ["测试"], entries: mainEntries }), "utf8");
  const shardDir = join(root, "failure-path.d");
  if (shards !== null) {
    mkdirSync(shardDir, { recursive: true });
    for (const [name, entries] of Object.entries(shards)) {
      writeFileSync(join(shardDir, name), JSON.stringify({ entries }), "utf8");
    }
  }
  return { root, mainFile, shardDir };
}

async function keyUsesAnchorAndShape() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  expectKeys(liveTable, FIXTURE_KEYS);
  for (const key of FIXTURE_KEYS) {
    const token = /#(exit|throw|return-false|return-empty|swallowed-catch):/.exec(key)?.[1];
    if (liveTable[key]?.shape !== token) {
      throw new Error(`${key} 的 shape 期望 ${token}，实得 ${liveTable[key]?.shape}`);
    }
    if (liveTable[key]?.file !== "lib/fixture.mjs") throw new Error(`${key} 的 file 不对`);
  }
}

async function insertedLineKeepsKeys() {
  const base = live({ sources: FIXTURE_SOURCES });
  const variant = live({ sources: INSERTED_SOURCES });
  const baseKeys = keysOf(base);
  const variantKeys = new Set(keysOf(variant));
  const missing = baseKeys.filter((key) => !variantKeys.has(key));
  if (missing.length > 0) {
    throw new Error(`插入新 throw 后已有 key 变了：${missing.slice(0, 3).join(" / ")}`);
  }
  const extra = variantKeys.size - baseKeys.length;
  if (extra !== 1) throw new Error(`期望只多 1 条，实得 ${extra} 条`);
  const insertedKey = 'lib/fixture.mjs::alpha#throw:throw new Error("inserted");~0bfc5a22';
  if (!variantKeys.has(BOOM_KEY)) throw new Error(`原 throw 的 key 应保持内容锚：${BOOM_KEY}`);
  if (!variantKeys.has(insertedKey)) throw new Error(`新 throw 的 key 应是内容锚：${insertedKey}`);
}

async function duplicateAnchorGetsSuffix() {
  const liveTable = live({ sources: DUPLICATE_SOURCES });
  const want = [
    'lib/dup.mjs::dup#throw:throw new Error("same");~bc82dbb3',
    'lib/dup.mjs::dup#throw:throw new Error("same");~bc82dbb3~2',
  ];
  expectKeys(liveTable, want);
}

async function changedLinePairsAsDrifted() {
  const base = live({ sources: FIXTURE_SOURCES });
  const declTable = { $howTo: [], entries: fullDeclFor(base) };
  const diff = compare(declTable, live({ sources: MODIFIED_SOURCES }));
  const drifted = diff.filter((entry) => entry.kind === "drifted");
  if (diff.length !== 1 || drifted.length !== 1) {
    throw new Error(`期望恰好一条 drifted，实得 ${diff.map((entry) => `${entry.kind} ${entry.key}`).join(",") || "(空)"}`);
  }
  const hit = drifted[0];
  if (hit.key !== BOOM_KEY) throw new Error(`drifted 的 key 应是旧 key：${hit.key}`);
  if (hit.decl?.why !== "测试") throw new Error(`drifted 缺旧登记值：${JSON.stringify(hit.decl)}`);
  if (hit.live?.file !== "lib/fixture.mjs") throw new Error("drifted 缺新实况");
  if (!hit.hint.includes(BOOM_KEY) || !hit.hint.includes(BOOM2_KEY)) {
    throw new Error(`drifted hint 应含旧/新 key：${hit.hint}`);
  }
}

async function deletedLineIsNoLiveWithoutPair() {
  const base = live({ sources: FIXTURE_SOURCES });
  const declTable = { $howTo: [], entries: fullDeclFor(base) };
  const diff = compare(declTable, live({ sources: DELETED_SOURCES }));
  if (diff.length !== 1 || diff[0].kind !== "no-live" || diff[0].key !== BOOM_KEY) {
    throw new Error(`期望一条 no-live ${BOOM_KEY}，实得 ${diff.map((entry) => `${entry.kind} ${entry.key}`).join(",") || "(空)"}`);
  }
  if (!diff[0].hint.includes("无配对")) throw new Error(`删行的 hint 应注明无配对：${diff[0].hint}`);
}

async function keysHaveNoLineNumbers() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  for (const key of keysOf(liveTable)) {
    const matched = /^[^:]+::(?:<module>|[A-Za-z_$][\w$]*)#(?:exit|throw|return-false|return-empty|swallowed-catch):(.*)~[0-9a-f]{8}(?:~\d+)?$/.exec(key);
    if (matched === null) throw new Error(`key 不是新形状：${key}`);
    if (matched[1].length > 40) throw new Error(`key 的 head40 超长（${matched[1].length}）：${key}`);
    if (/[\r\n]/.test(key)) throw new Error(`key 含换行：${JSON.stringify(key)}`);
  }
}

async function commentsAreStripped() {
  const liveTable = live({
    sources: [
      {
        file: "lib/comments.mjs",
        source: "// process.exit(1)\n/* throw err; return false; */\nconst ok = true;\n",
      },
    ],
  });
  const got = keysOf(liveTable);
  if (got.length !== 0) throw new Error(`注释里的形状不应计数，实得 ${got.join(",")}`);
}

async function tamperedDeclDeletion() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  const target = keysOf(liveTable).find((key) => key.includes("#throw:"));
  if (target === undefined) throw new Error("fixture 里没有 throw key");
  const entries = fullDeclFor(liveTable);
  delete entries[target];
  const diff = compare({ $howTo: ["测试"], entries }, liveTable);
  if (!diff.some((entry) => entry.key === target && entry.kind === "no-decl")) {
    throw new Error(`缺 no-decl：${target}；实得 ${diff.map((entry) => `${entry.kind} ${entry.key}`).join(",") || "(空)"}`);
  }
}

async function addedGhostKey() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  const ghost = "lib/ghost.mjs::<module>#exit:if (x) process.exit(1);~deadbeef";
  const entries = {
    ...fullDeclFor(liveTable),
    [ghost]: { why: "不存在", assertion: "无", semantic: "rejected", check: "text-template" },
  };
  const diff = compare({ $howTo: ["测试"], entries }, liveTable);
  if (!diff.some((entry) => entry.key === ghost && entry.kind === "no-live")) {
    throw new Error(`缺 no-live：${ghost}；实得 ${diff.map((entry) => `${entry.kind} ${entry.key}`).join(",") || "(空)"}`);
  }
}

async function schemaValidated() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  const base = fullDeclFor(liveTable);
  const firstKey = Object.keys(base)[0];
  const cases = [
    ["缺 semantic", { ...base, [firstKey]: { why: "x", assertion: "y", check: "executable" } }],
    ["非法 semantic", { ...base, [firstKey]: { why: "x", assertion: "y", semantic: "bogus", check: "executable" } }],
    ["缺 check", { ...base, [firstKey]: { why: "x", assertion: "y", semantic: "rejected" } }],
    ["非法 check", { ...base, [firstKey]: { why: "x", assertion: "y", semantic: "rejected", check: "bogus" } }],
    ["空 why", { ...base, [firstKey]: { why: "  ", assertion: "y", semantic: "rejected", check: "executable" } }],
    ["空 assertion", { ...base, [firstKey]: { why: "x", assertion: " ", semantic: "rejected", check: "executable" } }],
    ["残留 assertionType", { ...base, [firstKey]: { ...base[firstKey], assertionType: "executable" } }],
  ];
  for (const [label, entries] of cases) {
    if (!throws(() => compare({ $howTo: [], entries }, liveTable))) throw new Error(`${label} 应抛错`);
  }
}

async function viaUnregisteredThrows() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  const base = fullDeclFor(liveTable);
  const firstKey = Object.keys(base)[0];
  const ghost = "lib/ghost.mjs::<module>#exit:missing~deadbeef";
  const entries = { ...base, [firstKey]: { ...base[firstKey], via: [ghost] } };
  if (!throws(() => compare({ $howTo: [], entries }, liveTable))) throw new Error("via 指向未登记 key 应抛错");
}

async function viaSelfReferenceThrows() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  const base = fullDeclFor(liveTable);
  const firstKey = Object.keys(base)[0];
  const entries = { ...base, [firstKey]: { ...base[firstKey], via: [firstKey] } };
  if (!throws(() => compare({ $howTo: [], entries }, liveTable))) throw new Error("via 自指应抛错");
}

async function jsonSafeEntries() {
  const liveTable = live({ sources: FIXTURE_SOURCES });
  const diff = compare({ $howTo: [], entries: {} }, liveTable);
  const problem = jsonProblem(diff);
  if (problem !== null) throw new Error(problem);
  for (const entry of diff) {
    if (typeof entry.hint !== "string" || entry.hint === "") throw new Error(`${entry.key} 缺 hint`);
  }
}

async function duplicateKeyAcrossSourcesThrows() {
  const key = FIXTURE_KEYS[0];
  const tree = makeDeclTree({
    shards: { "a.json": { [key]: declEntry("a") }, "b.json": { [key]: declEntry("b") } },
  });
  try {
    let error = null;
    try {
      loadDeclFrom(tree.mainFile, tree.shardDir);
    } catch (caught) {
      error = caught;
    }
    if (error === null) throw new Error(`两个分片同 key 应抛错：${key}`);
    for (const piece of [key, "a.json", "b.json"]) {
      if (!String(error.message).includes(piece)) {
        throw new Error(`重复 key 的错误信息缺「${piece}」：${error.message}`);
      }
    }
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }

  const mixed = makeDeclTree({
    mainEntries: { [key]: declEntry("main") },
    shards: { "a.json": { [key]: declEntry("a") } },
  });
  try {
    let error = null;
    try {
      loadDeclFrom(mixed.mainFile, mixed.shardDir);
    } catch (caught) {
      error = caught;
    }
    if (error === null) throw new Error(`主文件与分片同 key 应抛错：${key}`);
    for (const piece of [key, "failure-path.lock.json", "a.json"]) {
      if (!String(error.message).includes(piece)) {
        throw new Error(`重复 key 的错误信息缺「${piece}」：${error.message}`);
      }
    }
  } finally {
    rmSync(mixed.root, { recursive: true, force: true });
  }
}

async function missingShardDirIsEmpty() {
  const tree = makeDeclTree({ shards: null });
  try {
    const loaded = loadDeclFrom(tree.mainFile, tree.shardDir);
    if (Object.keys(loaded.entries).length !== 0) throw new Error("分片目录不存在时应按空处理");
    const liveTable = live({ sources: FIXTURE_SOURCES });
    const diff = compare(loaded, liveTable);
    if (diff.length !== FIXTURE_KEYS.length || diff.some((entry) => entry.kind !== "no-decl")) {
      throw new Error(`行为应不变：期望 ${FIXTURE_KEYS.length} 条 no-decl，实得 ${diff.length} 条`);
    }

    mkdirSync(tree.shardDir);
    writeFileSync(join(tree.shardDir, "notes.txt"), "不是 json，应被忽略", "utf8");
    const emptyDir = loadDeclFrom(tree.mainFile, tree.shardDir);
    if (Object.keys(emptyDir.entries).length !== 0) throw new Error("空分片目录应按空处理");
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
}

async function shardKeyRemovedFromNoDecl() {
  const mainKey = FIXTURE_KEYS[0];
  const shardKey = FIXTURE_KEYS[2];
  const tree = makeDeclTree({
    mainEntries: { [mainKey]: declEntry("main") },
    shards: { "part-1.json": { [shardKey]: declEntry("shard") } },
  });
  try {
    const loaded = loadDeclFrom(tree.mainFile, tree.shardDir);
    if (Object.keys(loaded.entries).length !== 2) {
      throw new Error(`主文件 + 分片应合并为 2 条，实得 ${Object.keys(loaded.entries).length}`);
    }
    const diff = compare(loaded, live({ sources: FIXTURE_SOURCES }));
    for (const key of [mainKey, shardKey]) {
      if (diff.some((entry) => entry.key === key)) throw new Error(`已登记 key 不应再出现在清单：${key}`);
    }
    if (diff.length !== FIXTURE_KEYS.length - 2) {
      throw new Error(`期望剩 ${FIXTURE_KEYS.length - 2} 条 no-decl，实得 ${diff.length}`);
    }
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
}

// —— C2：canary 边界 + anchor↔源码 fail-closed ——

export let lastAnchorCheckMs = 0;

const ANCHOR_KEY_RE = /^(.*?)::((?:<module>|[A-Za-z_$][\w$]*))#(exit|throw|return-false|return-empty|swallowed-catch):(.*)~([0-9a-f]{8})(?:~\d+)?$/;

function parseAnchorKey(key) {
  const matched = ANCHOR_KEY_RE.exec(key);
  if (matched === null) return null;
  return { file: matched[1], head: matched[4], hash: matched[5] };
}

/** 文件行索引：与 key 生成同一口径（只剥注释、保留字符串原文），每行规范化后缓存 hash8。 */
function lineIndexFor(file) {
  const text = sanitize(readFileSync(file, "utf8"), { keepStrings: true, keepRegex: true });
  const lines = text.split("\n").map((line) => line.replace(/\s+/g, " ").trim());
  const hashes = new Map();
  for (const line of lines) {
    if (line === "") continue;
    if (!hashes.has(line)) hashes.set(line, createHash("sha256").update(line, "utf8").digest("hex").slice(0, 8));
  }
  return { lines, hashes };
}

/** fail-closed：每条 key 都必须能在对应文件里找回「head40 前缀 + 整行 hash8」的那一行。 */
function assertAnchorsResolve(keys) {
  const cache = new Map();
  for (const key of keys) {
    const parsed = parseAnchorKey(key);
    if (parsed === null) throw new Error(`anchor 校验：key 解析失败：${key}`);
    if (!cache.has(parsed.file)) {
      const sourceFile = join(PLUGIN, parsed.file);
      if (!existsSync(sourceFile)) throw new Error(`anchor 校验：文件不存在：${key}（${sourceFile}）`);
      cache.set(parsed.file, lineIndexFor(sourceFile));
    }
    const index = cache.get(parsed.file);
    const found = index.lines.some(
      (line) => line.startsWith(parsed.head) && index.hashes.get(line) === parsed.hash,
    );
    if (!found) {
      throw new Error(`anchor 校验：源码里没有匹配行（head40/hash8 对不上）：${key}（${parsed.file}）`);
    }
  }
}

function canaryLive(source) {
  return live({ sources: [{ file: "lib/canary.mjs", source }] });
}

function onlyEntry(table, label) {
  const entries = Object.values(table);
  if (entries.length !== 1) throw new Error(`${label} 应计 1 条，实得 ${entries.length}`);
  return entries[0];
}

async function canaryTemplateThrow() {
  const entry = onlyEntry(
    canaryLive(["export function boom(x) {", "  throw new Error(`boom ${x}`);", "}"].join("\n")),
    "模板字符串消息的 throw",
  );
  if (entry.shape !== "throw") throw new Error(`shape 应为 throw，实得 ${entry.shape}`);
}

async function canaryRethrowVariable() {
  const entry = onlyEntry(
    canaryLive(["export function rethrow(err) {", "  throw err;", "}"].join("\n")),
    "变量重抛",
  );
  if (entry.shape !== "throw") throw new Error(`shape 应为 throw，实得 ${entry.shape}`);
  if (!entry.head.startsWith("throw err;")) throw new Error(`anchor 应以 throw err; 开头：${entry.head}`);
}

async function canaryAnonymousCallback() {
  const entry = onlyEntry(
    canaryLive(
      ["export function outer(arr) {", '  arr.map(() => { throw new Error("x"); });', "}"].join("\n"),
    ),
    "匿名回调里的 throw",
  );
  if (!["outer", "<module>"].includes(entry.symbol)) {
    throw new Error(`符号应归外层命名函数或 <module>，实得 ${entry.symbol}`);
  }
}

async function canaryTemplateTextIgnored() {
  const table = canaryLive([
    'const text = `process.exit(1); throw new Error("x");`;',
    "export const ok = true;",
  ].join("\n"));
  const count = Object.keys(table).length;
  if (count !== 0) throw new Error(`模板字符串文本不应计数，实得 ${count} 条：${Object.keys(table).join(",")}`);
}

async function canaryExitVariableArg() {
  const entry = onlyEntry(
    canaryLive(["export function stop(code) {", "  process.exit(code);", "}"].join("\n")),
    "变量实参 exit",
  );
  if (entry.shape !== "exit") throw new Error(`shape 应为 exit，实得 ${entry.shape}`);
}

/** catch 块尾部的空值 return：把异常改写成「没有」的那一类。 */
const CATCH_EMPTY_SOURCE = [
  "export function load(path) {",
  "  try {",
  "    return read(path);",
  "  } catch {",
  "    return [];",
  "  }",
  "}",
  "export function pick() {",
  "  return [];", // 不在 catch 里 → 不算
  "}",
  "export function soft(x) { try { return x; } catch { return null; } }",
  "export function giveUp(x) { try { return x; } catch (error) { log(error); return; } }",
  "export function mid(x) { try { return x; } catch { if (x) return {}; return x; } }", // 非尾部 → 不算
].join("\n");

async function canaryCatchTailReturnsEmpty() {
  const liveTable = canaryLive(CATCH_EMPTY_SOURCE);
  const entries = Object.entries(liveTable).filter(([, value]) => value.shape === "return-empty");
  const symbols = new Set(entries.map(([, value]) => value.symbol));
  if (entries.length !== 3) {
    throw new Error(`期望 3 条 return-empty（load/soft/giveUp），实得 ${entries.length} 条：${entries.map(([key]) => key).join(" | ") || "(空)"}`);
  }
  for (const want of ["load", "soft", "giveUp"]) {
    if (!symbols.has(want)) throw new Error(`缺符号 ${want} 的 return-empty：${[...symbols].join(",")}`);
  }
  for (const unwanted of ["pick", "mid"]) {
    if (symbols.has(unwanted)) throw new Error(`${unwanted} 的 return 不在 catch 尾部，不该计数`);
  }
  const loadEntry = entries.find(([, value]) => value.symbol === "load")?.[1];
  if (loadEntry === undefined || !loadEntry.head.startsWith("return [];")) {
    throw new Error(`load 的锚点应以 return []; 开头：${JSON.stringify(loadEntry)}`);
  }
}

const CATCH_SWALLOW_SOURCE = [
  "export function quiet() {",
  "  try { return 1; } catch (error) { console.log(error); }", // log 后继续 → 静默吞错
  "}",
  "export function nested() {",
  "  try { return 1; } catch { setTimeout(() => { return 2; }, 0); }", // 嵌套函数里的 return 不算退出
  "}",
  "export function exits() {",
  "  try { return 1; } catch (error) { console.error(error); process.exit(1); }", // 退出 → 不算
  "}",
  "export function rethrows() {",
  "  try { return 1; } catch (error) { throw error; }", // 重抛 → 不算
  "}",
].join("\n");

/** 第五类：catch 体非空、无退出/转移（函数作用域内的 return 除外）→ swallowed-catch。 */
async function canarySwallowedCatch() {
  const liveTable = canaryLive(CATCH_SWALLOW_SOURCE);
  const entries = Object.entries(liveTable).filter(([, value]) => value.shape === "swallowed-catch");
  const symbols = new Set(entries.map(([, value]) => value.symbol));
  if (entries.length !== 2) {
    throw new Error(`期望 2 条 swallowed-catch（quiet/nested），实得 ${entries.length} 条：${entries.map(([key]) => key).join(" | ") || "(空)"}`);
  }
  for (const want of ["quiet", "nested"]) {
    if (!symbols.has(want)) throw new Error(`缺符号 ${want} 的 swallowed-catch：${[...symbols].join(",")}`);
  }
  for (const unwanted of ["exits", "rethrows"]) {
    if (symbols.has(unwanted)) throw new Error(`${unwanted} 有退出/转移，不该计静默吞错`);
  }
}

async function anchorResolvesToSource() {
  const declared = Object.keys(decl.entries);
  const liveTable = live({});
  const keys = [...declared, ...Object.keys(liveTable)];
  if (keys.length === 0) throw new Error("没有 key 可校验");

  const started = performance.now();
  assertAnchorsResolve(keys);
  lastAnchorCheckMs = performance.now() - started;
  if (lastAnchorCheckMs > 1000) {
    throw new Error(`anchor 校验耗时 ${lastAnchorCheckMs.toFixed(0)}ms > 1000ms（${keys.length} 条）`);
  }

  const tampered = keys[0].replace(/~[0-9a-f]{8}(?:~\d+)?$/, "~deadbeef");
  if (tampered === keys[0]) throw new Error(`无法构造坏 hash：${keys[0]}`);
  if (!throws(() => assertAnchorsResolve([tampered]))) throw new Error("坏 hash 应抛错（fail-closed）");
  const ghost = "lib/__missing__.mjs::<module>#exit:missing~deadbeef";
  if (!throws(() => assertAnchorsResolve([ghost]))) throw new Error("文件不存在应抛错（fail-closed）");
}

function declaredLiveDiff(declTable, liveTable) {
  const declaredKeys = Object.keys(declTable.entries);
  const liveKeys = Object.keys(liveTable);
  const declaredSet = new Set(declaredKeys);
  const liveSet = new Set(liveKeys);
  return {
    declaredCount: declaredKeys.length,
    liveCount: liveKeys.length,
    missing: declaredKeys.filter((key) => !liveSet.has(key)),
    extra: liveKeys.filter((key) => !declaredSet.has(key)),
  };
}

/** 真实树执法：主文件 + 四片的 declared 集合必须与 live 集合双向相等（夹具可注入，便于证红）。 */
async function productionTreeKeysMatch({ declTable = decl, liveTable } = {}) {
  const liveData = liveTable ?? live({});
  const diff = declaredLiveDiff(declTable, liveData);
  if (diff.missing.length > 0 || diff.extra.length > 0) {
    const examples = [...diff.missing.slice(0, 2), ...diff.extra.slice(0, 2)];
    throw new Error(
      `declared(${diff.declaredCount}) 与 live(${diff.liveCount}) 集合不等：登记有实况无 ${diff.missing.length} 条、实况有登记无 ${diff.extra.length} 条；例：${examples.join(" | ")}。新失败形状须登记 lock；若只是多出口，优先改成单 return（别为它多开一条边界键）`,
    );
  }
}

/** 真实树执法：真实 decl/live 跑 compare 必须为空（夹具可注入，便于证红）。 */
async function productionTreeCompareEmpty({ declTable = decl, liveTable } = {}) {
  const liveData = liveTable ?? live({});
  const diff = compare(declTable, liveData);
  if (diff.length !== 0) {
    throw new Error(
      `真实 decl/live 的 compare 应空，实得 ${diff.length} 条：${diff.slice(0, 3).map((entry) => `${entry.kind} ${entry.key}`).join(" | ")}`,
    );
  }
}

export const checks = [
  ["失败路径：key 用内容锚与形状分型", keyUsesAnchorAndShape],
  ["失败路径：插入一行新 throw 不动已有 key", insertedLineKeepsKeys],
  ["失败路径：改一行 → 一条 drifted（旧/新 key）", changedLinePairsAsDrifted],
  ["失败路径：删一行 → no-live（无配对）", deletedLineIsNoLiveWithoutPair],
  ["失败路径：同符号同形状重复行加 ~2", duplicateAnchorGetsSuffix],
  ["失败路径：key 是新形状且不含行号", keysHaveNoLineNumbers],
  ["失败路径：注释里的形状不计", commentsAreStripped],
  ["失败路径：删一条已登记 key → no-decl", tamperedDeclDeletion],
  ["失败路径：加一条不存在 key → no-live", addedGhostKey],
  ["失败路径：缺/非法 semantic 或 check → compare 抛错", schemaValidated],
  ["失败路径：via 指向未登记 key → compare 抛错", viaUnregisteredThrows],
  ["失败路径：via 自指 → compare 抛错", viaSelfReferenceThrows],
  ["失败路径：清单条目 JSON 可表达且 hint 非空", jsonSafeEntries],
  ["失败路径：同 key 写进两个来源 → 抛错", duplicateKeyAcrossSourcesThrows],
  ["失败路径：分片目录不存在/空 → 按空处理", missingShardDirIsEmpty],
  ["失败路径：分片里的 key 不再出现在 no-decl", shardKeyRemovedFromNoDecl],
  ["失败路径：模板字符串消息的 throw 被看见", canaryTemplateThrow],
  ["失败路径：变量重抛被看见", canaryRethrowVariable],
  ["失败路径：匿名回调里的 throw 被看见", canaryAnonymousCallback],
  ["失败路径：模板字符串文本不计", canaryTemplateTextIgnored],
  ["失败路径：变量实参 exit 被看见", canaryExitVariableArg],
  ["失败路径：catch 尾部的 return 空值被看见（非尾部不算）", canaryCatchTailReturnsEmpty],
  ["失败路径：catch 里 log 后继续被看见（函数内 return 不算退出）", canarySwallowedCatch],
  ["失败路径：anchor↔源码 fail-closed（全量 <1s）", anchorResolvesToSource],
  ["失败路径：生产树：declared 集合 == live 集合", productionTreeKeysMatch],
  ["失败路径：生产树：compare 为空", productionTreeCompareEmpty],
];

async function main() {
  let failed = 0;
  for (const [checkName, fn] of checks) {
    try {
      const result = await fn();
      if (result === false) throw new Error("返回 false");
      console.log(`PASS ${checkName}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${checkName}：${error?.message ?? error}`);
    }
  }
  console.log(`\n通过 ${checks.length - failed} 项，失败 ${failed} 项`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) await main();
