// 身份卡接入点（批 A 起·报告模式；2026-12-12 扩到全部工具参数）：
// 每个已注册工具参数一张卡，一卡一项。
//
// 双源：
//   卡 = immunity/tables/locks/identity-card.lock.json（人写；JSON 可表达）。
//   实况 = live()：用 **readdir 扫 tools/**（不硬编码文件/参数清单）解析每个 defineTool 的
//           parameters 表，再用 lib/decl-scan.mjs 的 scanFieldGate / scanAssertShape 从实现里的闸
//           推导实际接受形状（typeof / Array.isArray / Number.* / trim 判空 / enum /
//           数组长度闸 / 局部别名 / assertShape 声明表 / 字段级消费者）。
//           无闸 = unknown（不猜）。
//
// 对拍：compare() 对 type 分支集合（shape + 每分支 empty）、required、nullPolicy、consumerProbe；
// consumerProbe；无卡 / 无实况 / 实况无可识别闸 → 条目。报告模式只产清单、不拦截、不改生产行为。
//
// empty 的口径（02 §0）：空串默认 = 类型错；实况只有「实现接受空值 **且** 实现/卡文案里
// 显式给了空值语义（空数组表示… / 可以为空数组 / checkAreaDesc 允许空）」才判 meaningful。
// 「没闸」不等于 meaningful——那是缺闸，按 02 默认落 illegal，并在报告里点名。
//
// 直接运行 `node tests/decl/identity-card.mjs` 跑 checks；接入点契约见 ../decl-engine.mjs
// 与 tmp/12.11/specs/batch-A.md §3。
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EMPTY_CARD_VALUES, gateKindOf, isEquivalentEmpty, scanAssertShape, scanFieldGate } from "../../lib/decl-scan.mjs";
import { sanitize } from "../../lib/policy-scan.mjs";

export const name = "identity-card";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, "..", "..");
const LOCK_FILE = join(PLUGIN, "immunity", "tables", "locks", "identity-card.lock.json");
const TOOLS_DIR = join(PLUGIN, "tools");
const DOMAINS_DIR = join(PLUGIN, "domains");

const lock = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
const cards = Array.isArray(lock.cards) ? lock.cards : [];

/** 声明源：`tool::param` → 卡（人写；JSON 可表达）。同名参数跨工具必须分开，不能只按参数名。 */
export const decl = Object.fromEntries(
  cards
    .filter((card) => typeof card?.tool === "string" && typeof card?.param === "string")
    .map((card) => [`${card.tool}::${card.param}`, card]),
);

function sourceText(ctx, rel) {
  const injected = ctx.sources?.[rel];
  if (typeof injected === "string") return injected;
  const plugin = typeof ctx.plugin === "string" ? ctx.plugin : PLUGIN;
  return readFileSync(join(plugin, rel), "utf8");
}

/** 从 openIndex 的 '{' 起找配对的 '}'（跳过字符串字面量；参数表里没有正则/模板表达式）。 */
function matchBrace(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// —— 动态发现：readdir（不硬编码工具文件/参数清单） ——

/** 工具文件名（ctx.toolFiles 可注入，测试用；默认 readdir tools/*.mjs）。 */
function toolFileNames(ctx = {}) {
  if (Array.isArray(ctx.toolFiles)) return ctx.toolFiles.map(String);
  const dir = typeof ctx.plugin === "string" ? join(ctx.plugin, "tools") : TOOLS_DIR;
  return readdirSync(dir)
    .filter((file) => file.endsWith(".mjs"))
    .sort();
}

/** 域文件名（闸常住在 domains/；默认 readdir domains/*.mjs，测试可注入）。 */
function domainFileNames(ctx = {}) {
  if (Array.isArray(ctx.domainFiles)) return ctx.domainFiles.map(String);
  const dir = typeof ctx.plugin === "string" ? join(ctx.plugin, "domains") : DOMAINS_DIR;
  return readdirSync(dir)
    .filter((file) => file.endsWith(".mjs"))
    .sort();
}

/** 一个文件里的 defineTool({...}) 对象 → [{ name, paramsText }]。 */
function defineToolObjects(text) {
  const tools = [];
  for (const match of text.matchAll(/\bdefineTool\s*\(\s*\{/g)) {
    const open = match.index + match[0].lastIndexOf("{");
    const close = matchBrace(text, open);
    if (close < 0) continue;
    const body = text.slice(open + 1, close);
    const nameMatch = /\bname\s*:\s*"([^"]+)"/.exec(body);
    if (nameMatch === null) continue;
    const paramsMatch = /\bparameters\s*:\s*\{/.exec(body);
    if (paramsMatch === null) continue;
    const paramsOpen = paramsMatch.index + paramsMatch[0].lastIndexOf("{");
    const paramsClose = matchBrace(body, paramsOpen);
    if (paramsClose < 0) continue;
    tools.push({ name: nameMatch[1], paramsText: body.slice(paramsOpen + 1, paramsClose) });
  }
  return tools;
}

/** parameters 块里每个顶层 `param: { ... }` → [{ param, text }]。 */
function topLevelEntries(paramsText) {
  const entries = [];
  let at = 0;
  while (at < paramsText.length) {
    while (at < paramsText.length && /[\s,]/.test(paramsText[at])) at += 1;
    if (at >= paramsText.length) break;
    const match = /^([A-Za-z_$][\w$]*)\s*:\s*\{/.exec(paramsText.slice(at));
    if (match === null) break;
    const open = at + match[0].lastIndexOf("{");
    const close = matchBrace(paramsText, open);
    if (close < 0) break;
    entries.push({ param: match[1], text: paramsText.slice(at, close + 1) });
    at = close + 1;
  }
  return entries;
}

function requiredOf(entryText) {
  return /\brequired\s*:\s*true\b/.test(entryText);
}

function schemaTypeOf(entryText) {
  const match = /\btype\s*:\s*"(string|integer|number|boolean|array|object)"/.exec(entryText);
  return match === null ? undefined : match[1];
}

function paramBlockOf(writeText, param) {
  for (const tool of defineToolObjects(writeText)) {
    for (const entry of topLevelEntries(tool.paramsText)) {
      if (entry.param === param) return entry.text;
    }
  }
  return undefined;
}

/**
 * 空语义证据（只认实现/卡文案里的显式说法），分两档：
 * - **distinct**（真空语义）：空值与「省略字段」行为不同——`可以为空数组`、`空数组表示摘成…`、
 *   `空数组表示不分区`、`空字符串表示…`、`空表示…`，或 `checkAreaDesc`（update 时空串＝清空描述）。
 * - **omit-equivalent**（只是重述省略）：`空数组表示无额外检索词` / `空数组表示不限定区` 这类
 *   「空 ≡ 不筛选」的文案。02 §0 要求「未设置的唯一表达 = 省略字段」，所以这不算 meaningful 证据；
 *   它是政策推定的来源（卡 meaningful、实况 accepted、无 distinct 语义 → 按 §0 视为该拒）。
 * 证据只在「本工具文件 + 本参数的 schema 条目」里找，且工具文件里的说法必须落在**本参数名附近**
 * ——否则同一个文件里 memory_set_area.area 的「空数组表示摘成未分区」会串给 memory_area.action。
 */
function hasEmptySemantics(param, entryText, toolText) {
  const token = param.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`checkAreaDesc\\(\\s*args\\.${token}\\b`).test(toolText)) return true;
  const distinct = ["可以为空数组", "空数组表示摘成", "空数组表示不分区", "空字符串表示", "空表示"];
  if (distinct.some((source) => new RegExp(source).test(entryText))) return true;
  const near = new RegExp(`\\b${token}\\b`);
  for (const source of distinct) {
    for (const match of toolText.matchAll(new RegExp(source, "g"))) {
      const context = toolText.slice(Math.max(0, match.index - 240), match.index + 240);
      if (near.test(context)) return true;
    }
  }
  return false;
}

/**
 * 实况源：一个参数在实现里的类型 + **空值观测**（观测值，不是主张）。
 * 类型优先级：闸（scanFieldGate）> assertShape 声明表；都没有 → 不给 type（= unknown）。
 * empty 三值（观测）：
 *   rejected = 实现拒空（判空/长度闸、`args.x === ""`、checkAreaName/validateEscalationArgs、
 *              enum/闭合集合——"" 不在集合里，实现直接抛）
 *   accepted = 有类型闸（typeof/Array.isArray/assertShape/uuid/node…），但没有拒空判据
 *   unknown  = 连类型闸都找不到（不给 type，对拍落 unknown-live）
 * 空语义证据（emptySemantics）单独带出，**绝不折进 empty**：它只服务「政策推定」一类条目。
 * nullPolicy 是 02 §0 的全局口径：null = 类型错。（normalize 已于 2026-12-12 移除：工具实参来自
 * JSON，深拷贝无必要，归一层不实现——卡字段闭集见下。）
 */
function observeParam(entry, toolText, domainText) {
  const sources = `${toolText}\n${domainText}`;
  const gate =
    scanFieldGate(entry.param, sources) ??
    scanAssertShape(toolText)[entry.param] ??
    null;
  const gateKind = gateKindOf(entry.param, sources);
  if (gate === null) {
    return {
      required: requiredOf(entry.text),
      empty: "unknown",
      nullPolicy: "error",
      consumerProbe: true,
      ...(gateKind === undefined ? {} : { gate: gateKind }),
    };
  }
  const schemaType = schemaTypeOf(entry.text);
  // 整数：Number.isInteger 在识别器里是 number；schema 声明 integer 时细化到 integer（不丢精度）。
  const shape = gate.shape === "number" && schemaType === "integer" ? "integer" : gate.shape;
  const empty = gate.empty === "illegal" ? "rejected" : "accepted";
  const emptySemantics = empty === "accepted" && hasEmptySemantics(entry.param, entry.text, toolText);
  return {
    type: [
      {
        shape,
        empty,
        ...(emptySemantics ? { emptySemantics: true } : {}),
        ...(Array.isArray(gate.enum) ? { enum: gate.enum } : {}),
      },
    ],
    required: requiredOf(entry.text),
    nullPolicy: "error",
    consumerProbe: true,
    ...(gateKind === undefined ? {} : { gate: gateKind }),
  };
}

// 工具 → 它实际委托的域文件（接线事实，不是参数清单；参数集合仍由 readdir 决定）。
// 不把所有 domains 拼给所有工具：note / id / from 这些同名参数会串用别的工具的闸
// （memory_test 的 note 判空曾误算到 memory_link.note 上）。
const AUX_DOMAINS = new Map([
  ["memory_write", ["intake.mjs"]],
  ["memory_test", ["intake.mjs"]],
  ["memory_link", ["relations.mjs"]],
  ["memory_unlink", ["relations.mjs"]],
]);

/** 实况：readdir 扫全部工具文件 → `${tool}::${param}` → 观察值。 */
export function live(ctx = {}) {
  const explicitDomains = Array.isArray(ctx.domainFiles) ? ctx.domainFiles : null;
  const result = {};
  const seenTools = new Set();
  for (const file of toolFileNames(ctx)) {
    const text = sourceText(ctx, `tools/${file}`);
    for (const tool of defineToolObjects(text)) {
      if (seenTools.has(tool.name)) throw new Error(`工具重名：${tool.name}（${file}）`);
      seenTools.add(tool.name);
      const domains = explicitDomains ?? AUX_DOMAINS.get(tool.name) ?? [];
      const domainText = domains.map((domain) => sourceText(ctx, `domains/${domain}`)).join("\n");
      for (const entry of topLevelEntries(tool.paramsText)) {
        result[`${tool.name}::${entry.param}`] = observeParam(entry, text, domainText);
      }
    }
  }
  return result;
}

// —— 对拍 ——

function asBranches(type) {
  if (!Array.isArray(type)) return [];
  return type.filter((branch) => branch !== null && typeof branch === "object");
}

function shapeSet(type) {
  return [...new Set(asBranches(type).map((branch) => branch.shape))].sort();
}

/** shape → 分支对象（卡与实况都用；空值观测在每个分支上）。 */
function branchesByShape(type) {
  const result = {};
  for (const branch of asBranches(type)) {
    if (typeof branch.shape === "string") result[branch.shape] = branch;
  }
  return result;
}

function declView(card) {
  return {
    ...(typeof card?.tool === "string" ? { tool: card.tool } : {}),
    ...(typeof card?.param === "string" ? { param: card.param } : {}),
    ...(Array.isArray(card?.type) ? { type: card.type } : {}),
    required: card?.required === true,
    nullPolicy: card?.nullPolicy,
    consumerProbe: card?.consumerProbe === true,
    gate: card?.gate,
  };
}

function diffHints(card, observed) {
  // enum 是 string 的子集声明：只对拍 shape 集合；empty 另走 emptyFindings（观测值 vs 卡的主张）。
  const hints = [];
  const cardShapes = shapeSet(card.type);
  const liveShapes = shapeSet(observed.type);
  if (cardShapes.join("|") !== liveShapes.join("|")) {
    hints.push(`type 分支集合：卡 [${cardShapes.join("、")}]，实况 [${liveShapes.join("、")}]`);
  }
  if ((card.required === true) !== (observed.required === true)) {
    hints.push(`required：卡 ${card.required === true}，实况 ${observed.required === true}`);
  }
  // nullPolicy / consumerProbe 进对拍（不只是写在卡里）：卡与实况任一偏离 → 条目。
  if (card.nullPolicy !== observed.nullPolicy) {
    hints.push(`nullPolicy：卡 ${JSON.stringify(card.nullPolicy)}，实况 ${JSON.stringify(observed.nullPolicy)}`);
  }
  if ((card.consumerProbe === true) !== (observed.consumerProbe === true)) {
    hints.push(`consumerProbe：卡 ${card.consumerProbe === true}，实况 ${observed.consumerProbe === true}`);
  }
  // 2026-12-12（NULL-1）：gate 进对拍。typeof 卡必须真的找到类型闸，否则 gate-missing；
  // coerce 卡允许实现只有 String()/??（也可更严为 typeof），但实况至少要认出一个。
  if (card.gate === "typeof") {
    if (observed.gate !== "typeof") {
      hints.push(`gate-missing：卡 typeof，实况 ${JSON.stringify(observed.gate ?? null)}（实现里找不到类型判据）`);
    }
  } else if (card.gate === "coerce") {
    if (observed.gate !== "coerce" && observed.gate !== "typeof") {
      hints.push(`gate-missing：卡 coerce，实况 ${JSON.stringify(observed.gate ?? null)}（连 String()/?? 都没有）`);
    }
  }
  return hints;
}

/**
 * 空值对拍：卡的主张（illegal / meaningful / equivalent）vs 实况观测（rejected / accepted / unknown）。
 * 三类分开返回、分开落 kind：
 *   ① 差异（driftHints → declared-vs-live）：卡 illegal 而实况 accepted；或卡 meaningful 而实况 rejected；
 *      或卡 equivalent 而实况 rejected（实现比声明严）/ accepted 但有 distinct 语义（声明把有语义的空当等价）。
 *   ② 政策推定（presumptionHints → drifted，单列）：卡 meaningful 而实况 accepted，但实现/文案没有空语义
 *      —— 按 02 §0「空串默认类型错」应视为该拒；这是判断，**不折进实况 empty**。
 *   ③ unknown（unknownHints → unknown-live）：实况空值观测不到判据。
 * equivalent 是 2026-12-12 的第三态：显式登记「实现接受空、且空与省略等价」；它只与
 * 实况 accepted + 无 distinct 语义一致（由 lib/decl-scan.mjs 的 isEquivalentEmpty 判定）。
 */
function emptyFindings(card, observed) {
  const driftHints = [];
  const presumptionHints = [];
  const unknownHints = [];
  const cardBranches = branchesByShape(card.type);
  const liveBranches = branchesByShape(observed.type);
  for (const shape of Object.keys(liveBranches)) {
    const branch = liveBranches[shape];
    const cardEmpty = cardBranches[shape]?.empty;
    if (cardEmpty === undefined) continue; // shape 集合的差异由 diffHints 报
    const observation = branch.empty;
    if (observation === "unknown") {
      unknownHints.push(`empty ${shape}：实况 unknown（实现里找不到空判据）`);
      continue;
    }
    if (cardEmpty === "equivalent") {
      if (observation === "rejected") {
        driftHints.push(`empty 差异 ${shape}：卡 equivalent，实况 rejected（实现比声明严）`);
      } else if (!isEquivalentEmpty(observation, branch.emptySemantics)) {
        driftHints.push(
          `empty 差异 ${shape}：卡 equivalent，实况 accepted 且有 distinct 空语义（声明把有语义的空当等价）`,
        );
      }
      continue;
    }
    if (cardEmpty === "illegal" && observation === "accepted") {
      driftHints.push(`empty 差异 ${shape}：卡 illegal，实况 accepted（实现接受空）`);
      continue;
    }
    if (cardEmpty === "meaningful" && observation === "rejected") {
      driftHints.push(`empty 差异 ${shape}：卡 meaningful，实况 rejected（实现拒空）`);
      continue;
    }
    if (cardEmpty === "meaningful" && observation === "accepted" && branch.emptySemantics !== true) {
      presumptionHints.push(
        `empty ${shape}：卡 meaningful，实况 accepted，但实现/文案没有空语义 → 按 02 §0 视为该拒（政策推定，不折进实况）`,
      );
    }
  }
  return { driftHints, presumptionHints, unknownHints };
}

/** 对拍：卡 vs 实况 → 差异条目（kind 四类，key = `tool::param`）。 */
export function compare(decl, live) {
  const declared = decl ?? {};
  const actual = live ?? {};
  const entries = [];
  for (const key of Object.keys(actual)) {
    if (!(key in declared)) {
      entries.push({
        key,
        kind: "no-decl",
        live: { ...actual[key] },
        hint: "实况有、卡无：新增参数未登记",
      });
    }
  }
  for (const key of Object.keys(declared)) {
    const card = declared[key];
    if (!(key in actual)) {
      entries.push({
        key,
        kind: "no-live",
        decl: declView(card),
        hint: "卡有、实况无：卡声明了实现里不存在的参数",
      });
      continue;
    }
    const observed = actual[key] ?? {};
    if (!Array.isArray(observed.type)) {
      entries.push({
        key,
        kind: "unknown-live",
        decl: declView(card),
        live: { ...observed },
        hint: "实现里没有可识别的类型闸（typeof / Array.isArray / Number / trim / enum / assertShape）；空值观测 = unknown",
      });
      continue;
    }
    const hints = diffHints(card, observed);
    const { driftHints, presumptionHints, unknownHints } = emptyFindings(card, observed);
    // 2026-12-12（NULL-1）：gate 不匹配单列 kind=gate-missing——声明 typeof 而实现只有 coerce，是独立缺口。
    const gateHints = hints.filter((hint) => hint.startsWith("gate-missing："));
    const otherHints = hints.filter((hint) => !hint.startsWith("gate-missing："));
    if (gateHints.length > 0) {
      entries.push({
        key,
        kind: "gate-missing",
        decl: declView(card),
        live: { ...observed },
        hint: gateHints.join("；"),
      });
    }
    if (otherHints.length + driftHints.length > 0) {
      entries.push({
        key,
        kind: "declared-vs-live",
        decl: declView(card),
        live: { ...observed },
        hint: [...otherHints, ...driftHints].join("；"),
      });
    }
    // ② 政策推定：单列 kind（drifted），不折进实况 empty；报告按 kind 单独计数。
    if (presumptionHints.length > 0) {
      entries.push({
        key,
        kind: "drifted",
        decl: declView(card),
        live: { ...observed },
        hint: presumptionHints.join("；"),
      });
    }
    if (unknownHints.length > 0) {
      entries.push({
        key,
        kind: "unknown-live",
        decl: declView(card),
        live: { ...observed },
        hint: unknownHints.join("；"),
      });
    }
  }
  return entries;
}

// —— checks：直接运行本文件时逐条跑，红则 exit 1。名字跨接入点唯一，统一「身份卡：」前缀。 ——

function expectEntry(entries, key, kind, label) {
  const hit = entries.find((entry) => entry.key === key && entry.kind === kind);
  if (hit === undefined) {
    const seen = entries.map((entry) => `${entry.kind}::${entry.key}`).join("、");
    throw new Error(`${label}：期望 ${kind} ${key}，实得 ${seen === "" ? "空清单" : seen}`);
  }
  return hit;
}

function readSource(rel) {
  return readFileSync(join(PLUGIN, rel), "utf8");
}

function compareProblems(declared, actual) {
  return compare(declared, actual).map((entry) => `${entry.kind}::${entry.key}`);
}

/** 参数集合 / 可推导性：卡集合与实况集合双向相等，且实况个个有类型（不靠 unknown 占位）。 */
function paramSetProblems(declared, actual) {
  const problems = [];
  const liveNames = Object.keys(actual).sort();
  const declNames = Object.keys(declared).sort();
  if (liveNames.length === 0) problems.push("实况参数为空：readdir 没扫到任何工具参数");
  if (declNames.join("、") !== liveNames.join("、")) {
    const missing = liveNames.filter((name) => !declNames.includes(name));
    const extra = declNames.filter((name) => !liveNames.includes(name));
    problems.push(
      `卡集合与实况集合不一致：实况 ${liveNames.length} 个 / 卡 ${declNames.length} 个；缺卡 ${missing.join("、") || "无"}；多卡 ${extra.join("、") || "无"}`,
    );
  }
  const untyped = liveNames.filter((name) => !Array.isArray(actual[name]?.type));
  if (untyped.length > 0) problems.push(`实况参数没有可推导类型：${untyped.join("、")}`);
  return problems;
}

/** 从 readdir 得到的工具名集合（与 live 的 key 前缀对拍，防止扫描面漏文件）。 */
function discoveredToolNames() {
  const names = new Set();
  for (const file of toolFileNames({ plugin: PLUGIN })) {
    for (const tool of defineToolObjects(readSource(`tools/${file}`))) names.add(tool.name);
  }
  return names;
}

async function cardSetMatchesSchema() {
  const actual = live({ plugin: PLUGIN });
  const problems = paramSetProblems(decl, actual);
  const tools = discoveredToolNames();
  const liveTools = new Set(Object.keys(actual).map((key) => key.split("::")[0]));
  if (tools.size < 2) problems.push(`readdir 只发现 ${tools.size} 个工具，扫描面可疑`);
  if ([...tools].sort().join("、") !== [...liveTools].sort().join("、")) {
    problems.push(`工具集合不一致：defineTool ${[...tools].join("、")}；实况 ${[...liveTools].join("、")}`);
  }
  if (problems.length > 0) throw new Error(problems.join("；"));
  return true;
}

/** 卡字段本身必须完整：少一个字段，对拍就没有输入。 */
/** 卡对象的字段闭集（2026-12-12 定）：不做归一（normalize 已移除），不加别字段。 */
const CARD_FIELDS = Object.freeze(["tool", "param", "type", "required", "nullPolicy", "consumerProbe", "gate"]);

function cardFieldProblems(list) {
  const problems = [];
  const seen = new Set();
  for (const card of list) {
    const at = typeof card?.tool === "string" && typeof card?.param === "string" ? `${card.tool}::${card.param}` : "?";
    const keys = Object.keys(card ?? {}).sort();
    const expected = [...CARD_FIELDS].sort();
    if (keys.join("|") !== expected.join("|")) {
      const extra = keys.filter((key) => !CARD_FIELDS.includes(key));
      const missing = CARD_FIELDS.filter((key) => !keys.includes(key));
      problems.push(`${at} 字段集合不在闭集内：多 [${extra.join("、") || "无"}]；缺 [${missing.join("、") || "无"}]`);
    }
    if (typeof card?.tool !== "string" || card.tool.trim() === "") problems.push(`${at} 缺 tool`);
    if (typeof card?.param !== "string" || card.param.trim() === "") problems.push(`${at} 缺 param`);
    if (seen.has(at)) problems.push(`${at} 重复`);
    seen.add(at);
    if (!Array.isArray(card?.type) || card.type.length === 0) {
      problems.push(`${at} type 不是非空数组`);
    } else {
      for (const [index, branch] of card.type.entries()) {
        if (typeof branch?.shape !== "string" || branch.shape.trim() === "") problems.push(`${at} type[${index}] 缺 shape`);
        if (!EMPTY_CARD_VALUES.includes(branch?.empty)) {
          problems.push(`${at} type[${index}] empty 非法：${JSON.stringify(branch?.empty)}`);
        }
      }
    }
    if (typeof card?.required !== "boolean") problems.push(`${at} required 不是布尔`);
    if (card?.nullPolicy !== "error") problems.push(`${at} nullPolicy 不是 "error"`);
    if (card?.consumerProbe !== true) problems.push(`${at} consumerProbe 不是 true`);
  }
  return problems;
}

async function cardFieldsComplete() {
  const problems = cardFieldProblems(cards);
  if (problems.length > 0) throw new Error(problems.join("；"));
  return true;
}

/** 白名单断言必须能红：多一个字段（例如 normalize 长回来）或少一个字段都要点名。 */
async function cardFieldWhitelistCanary() {
  const extra = cards.map((card, index) => (index === 0 ? { ...card, normalize: "deepCopy" } : card));
  const extraProblems = cardFieldProblems(extra);
  if (!extraProblems.some((problem) => problem.includes("normalize") && problem.includes("多"))) {
    throw new Error(`多出 normalize 字段未被闭集断言抓住：${extraProblems.join("；") || "无问题"}`);
  }
  const missing = cards.map((card, index) => {
    if (index !== 0) return card;
    const { consumerProbe, ...rest } = card;
    return rest;
  });
  if (!cardFieldProblems(missing).some((problem) => problem.includes("缺"))) {
    throw new Error("少一个字段未被闭集断言抓住");
  }
  return true;
}

async function removedCardYieldsNoDecl() {
  const tampered = { ...decl };
  delete tampered["memory_write::body"];
  const entries = compare(tampered, live({ plugin: PLUGIN }));
  expectEntry(entries, "memory_write::body", "no-decl", "删掉 body 卡");
  return true;
}

async function missingLiveYieldsNoLive() {
  const writeText = readSource("tools/write.mjs");
  const tampered = writeText.replace(/\n      weight: \{[\s\S]*?\n      \},\n/, "\n");
  if (tampered === writeText) throw new Error("篡改 tools/write.mjs 未生效：找不到 weight 参数条目");
  const before = Object.keys(live({ plugin: PLUGIN })).length;
  const actual = live({ plugin: PLUGIN, sources: { "tools/write.mjs": tampered } });
  if (Object.keys(actual).length !== before - 1) {
    throw new Error(`期望漏掉 weight 后实况剩 ${before - 1} 个参数，实得 ${Object.keys(actual).length} 个`);
  }
  if (actual["memory_write::weight"] !== undefined) throw new Error("期望 weight 从实况中消失，实际仍在");
  const entries = compare(decl, actual);
  expectEntry(entries, "memory_write::weight", "no-live", "实况漏掉 weight");
  return true;
}

async function wrongCardShapeYieldsDeclaredVsLive() {
  const tampered = {
    ...decl,
    "memory_write::weight": { ...decl["memory_write::weight"], type: [{ shape: "string", empty: "illegal" }] },
  };
  const entries = compare(tampered, live({ plugin: PLUGIN }));
  expectEntry(entries, "memory_write::weight", "declared-vs-live", "把 weight 卡改成 string");
  return true;
}

async function gateMissingYieldsUnknownLive() {
  const readText = readSource("tools/read.mjs");
  const tampered = readText.replace('typeof args.includeBody !== "boolean"', "true");
  if (tampered === readText) throw new Error("篡改 tools/read.mjs 未生效：找不到 includeBody 的 typeof 闸");
  const actual = live({ plugin: PLUGIN, sources: { "tools/read.mjs": tampered } });
  if (actual["memory_read::includeBody"] === undefined) throw new Error("实况缺 includeBody 参数");
  if (actual["memory_read::includeBody"].type !== undefined) {
    throw new Error(`期望 includeBody 无 typeof 闸 → 类型 unknown，实得 ${JSON.stringify(actual["memory_read::includeBody"].type)}`);
  }
  if (actual["memory_read::includeBody"].empty !== "unknown") {
    throw new Error(`期望 includeBody 的空值观测为 unknown，实得 ${JSON.stringify(actual["memory_read::includeBody"].empty)}`);
  }
  if (actual["memory_read::includeBody"].gate !== undefined) {
    throw new Error(`期望去掉 typeof 后 gate 也认不出，实得 ${JSON.stringify(actual["memory_read::includeBody"].gate)}`);
  }
  const entries = compare(decl, actual);
  expectEntry(entries, "memory_read::includeBody", "unknown-live", "去掉 includeBody 的 typeof 闸");
  return true;
}

/** gate 对拍 canary（2026-12-12，NULL-1）：把实现里的 typeof 闸拆掉、只剩 String() 归一 → coerce；
 *  卡仍声明 typeof → declared-vs-live 且 hint 带 gate-missing。fixture 只注入 sources。 */
async function gateKindDriftCanary() {
  const text = readSource("tools/diary-write.mjs");
  const tampered = text.split('typeof args.hook !== "string"').join("false");
  if (tampered === text) throw new Error("篡改 tools/diary-write.mjs 未生效：找不到 hook 的 typeof 闸");
  const actual = live({ plugin: PLUGIN, sources: { "tools/diary-write.mjs": tampered } });
  if (actual["diary_write::hook"]?.gate !== "coerce") {
    throw new Error(`期望 hook 的 gate 掉成 coerce，实得 ${JSON.stringify(actual["diary_write::hook"]?.gate)}`);
  }
  const entries = compare(decl, actual);
  const hit = expectEntry(entries, "diary_write::hook", "gate-missing", "把 hook 的 typeof 闸拆掉");
  if (!String(hit.hint).includes("gate-missing")) {
    throw new Error(`typeof→coerce 未产 gate-missing：${hit.hint}`);
  }
  return true;
}

/** gate 对拍 canary（纯对象）：卡 typeof / 实况 coerce → gate-missing；coerce 卡 + coerce 实况 → 不红。 */
async function gateKindCanary() {
  const real = live({ plugin: PLUGIN })["memory_write::body"];
  if (real === undefined) throw new Error("实况缺 memory_write::body");
  const target = "memory_write::body";
  const declared = { ...decl[target] };
  const drift = compare({ [target]: { ...declared, gate: "typeof" } }, { [target]: { ...real, gate: "coerce" } });
  const hit = expectEntry(drift, target, "gate-missing", "卡 typeof / 实况 coerce");
  if (!String(hit.hint).includes("gate-missing")) {
    throw new Error(`gate typeof→coerce 未产 gate-missing：${hit.hint}`);
  }
  const coerceOk = compare({ [target]: { ...declared, gate: "coerce" } }, { [target]: { ...real, gate: "coerce" } });
  if (coerceOk.some((entry) => entry.key === target)) {
    throw new Error(`coerce 卡 + coerce 实况不该红：${JSON.stringify(coerceOk)}`);
  }
  return true;
}

async function nullPolicyDriftCanary() {
  const tampered = {
    ...decl,
    "memory_write::body": { ...decl["memory_write::body"], nullPolicy: "coerce" },
  };
  const entries = compare(tampered, live({ plugin: PLUGIN }));
  const hit = expectEntry(entries, "memory_write::body", "declared-vs-live", "把 body 的 nullPolicy 改成 coerce");
  if (!String(hit.hint).includes("nullPolicy")) {
    throw new Error(`nullPolicy 偏离未进 hint：${hit.hint}`);
  }
  return true;
}

// —— canary：enum 闸识别（批 C4b-2）。fixture 只注入 sources，不碰生产树。 ——

function fixtureSources({ params, intake, toolText = "" }) {
  const entries = params.map((param) => `      ${param}: { type: "string" },`).join("\n");
  const write = [
    "// fixture：只提供 parameters 块供 live 解析，不参与生产。",
    toolText,
    "function fixtureTool() {",
    "  return defineTool({",
    '    name: "fixture",',
    "    parameters: {",
    entries,
    "    },",
    "  });",
    "}",
    "",
  ].join("\n");
  return { "tools/write.mjs": write, "domains/intake.mjs": intake };
}

function fixtureCard(param) {
  return {
    [`fixture::${param}`]: {
      tool: "fixture",
      param,
      type: [{ shape: "string", empty: "illegal" }],
      required: false,
      nullPolicy: "error",
      consumerProbe: true,
    },
  };
}

function fixtureLive({ params, intake, toolText = "" }) {
  return live({
    toolFiles: ["write.mjs"],
    domainFiles: ["intake.mjs"],
    sources: fixtureSources({ params, intake, toolText }),
  });
}

function enumOf(branch) {
  return Array.isArray(branch?.enum) ? branch.enum.join(",") : "";
}

async function enumGatePredicate() {
  const actual = fixtureLive({
    params: ["x"],
    intake: 'function fixture(args) {\n  if (!isNodeKind(args.x)) throw new Error("bad");\n}\n',
  });
  const branch = actual["fixture::x"]?.type?.[0];
  if (branch === undefined || branch.shape !== "string") {
    throw new Error(`期望 isNodeKind(args.x) → string 闸，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  const entries = compare(fixtureCard("x"), actual);
  if (entries.length !== 0) throw new Error(`卡 string 与推导 string 应一致，实得 ${JSON.stringify(entries)}`);
  return true;
}

async function enumGateIncludes() {
  const actual = fixtureLive({
    params: ["x"],
    intake: 'const LIST = ["a", "b"];\nfunction fixture(args) {\n  if (!LIST.includes(args.x)) throw new Error("bad");\n}\n',
  });
  const branch = actual["fixture::x"]?.type?.[0];
  if (branch === undefined || branch.shape !== "string") {
    throw new Error(`期望 LIST.includes(args.x) → string 闸，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  if (enumOf(branch) !== "a,b") throw new Error(`期望带出 enum a,b，实得 ${JSON.stringify(branch.enum)}`);
  const entries = compare(fixtureCard("x"), actual);
  if (entries.length !== 0) throw new Error(`卡 string 与推导 string(+enum) 应一致，实得 ${JSON.stringify(entries)}`);
  return true;
}

async function enumGateLiteralChain() {
  const actual = fixtureLive({
    params: ["x"],
    intake: 'function fixture(x) {\n  if (x !== "a" && x !== "b") throw new Error("bad");\n}\n',
  });
  const branch = actual["fixture::x"]?.type?.[0];
  if (branch === undefined || branch.shape !== "string") {
    throw new Error(`期望字面量比较链 → string 闸，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  if (enumOf(branch) !== "a,b") throw new Error(`期望带出 enum a,b，实得 ${JSON.stringify(branch.enum)}`);
  return true;
}

async function regexGateNotEnum() {
  const actual = fixtureLive({
    params: ["x"],
    intake: 'function fixture(args) {\n  if (!/^global/.test(args.x)) throw new Error("bad");\n}\n',
  });
  if (actual["fixture::x"] === undefined) throw new Error("实况缺 x");
  if (actual["fixture::x"].type !== undefined) {
    throw new Error(`正则闸被误认成类型闸：${JSON.stringify(actual["fixture::x"].type)}`);
  }
  const entries = compare(fixtureCard("x"), actual);
  expectEntry(entries, "fixture::x", "unknown-live", "正则闸");
  return true;
}

// —— canary：数组长度闸 + 空值语义（批 C5 / 2026-12-12 空值口径）。fixture 只注入 sources。 ——

/** 从 fixture 推导 x 的 string[] 分支，返回它的 empty 策略。 */
function fixtureArrayEmpty(intake, toolText = "") {
  const actual = fixtureLive({ params: ["x"], intake, toolText });
  const branch = actual["fixture::x"]?.type?.[0];
  if (branch === undefined || branch.shape !== "string[]") {
    throw new Error(`期望 string[] 闸，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  return branch.empty;
}

async function arrayLengthGateCanary() {
  // 空数组在拒绝分支（length === 0 / !(length > 0) / !(length !== 0)）→ 实况观测 rejected。
  const equalForm = fixtureArrayEmpty(
    [
      "function fixture(args) {",
      '  if (!Array.isArray(args.x) || args.x.some((item) => typeof item !== "string")) throw new Error("bad");',
      '  if (args.x.length === 0) throw new Error("empty");',
      "}",
      "",
    ].join("\n"),
  );
  if (equalForm !== "rejected") {
    throw new Error(`length === 0 应观测 rejected，实得 ${equalForm}`);
  }
  const negatedGreater = fixtureArrayEmpty(
    [
      "function fixture(args) {",
      '  if (!Array.isArray(args.x) || args.x.some((item) => typeof item !== "string")) throw new Error("bad");',
      '  if (!(args.x.length > 0)) throw new Error("empty");',
      "}",
      "",
    ].join("\n"),
  );
  if (negatedGreater !== "rejected") {
    throw new Error(`!(length > 0) 应观测 rejected，实得 ${negatedGreater}`);
  }
  const negatedNotEqual = fixtureArrayEmpty(
    [
      "function fixture(args) {",
      '  if (!Array.isArray(args.x) || args.x.some((item) => typeof item !== "string")) throw new Error("bad");',
      '  if (!(args.x.length !== 0)) throw new Error("empty");',
      "}",
      "",
    ].join("\n"),
  );
  if (negatedNotEqual !== "rejected") {
    throw new Error(`!(length !== 0) 应观测 rejected，实得 ${negatedNotEqual}`);
  }
  return true;
}

async function arrayEmptyPolicyCanary() {
  // 没有长度闸：实况只能观测到 accepted（接受空），不能因为「没有空语义」就改写成 rejected
  // ——「按 02 §0 该拒」是政策推定，由 compare 单列（drifted），不折进 empty。
  const noWord = fixtureLive({
    params: ["x"],
    intake: [
      "function fixture(args) {",
      '  if (!Array.isArray(args.x) || args.x.some((item) => typeof item !== "string")) throw new Error("bad");',
      "}",
      "",
    ].join("\n"),
  })["fixture::x"]?.type?.[0];
  if (noWord?.empty !== "accepted") {
    throw new Error(`无长度闸、无空语义应只观测 accepted，实得 ${JSON.stringify(noWord)}`);
  }
  if (noWord.emptySemantics === true) throw new Error("无空语义时空语义证据不应为 true");

  const withWord = fixtureLive({
    params: ["x"],
    intake: [
      "function fixture(args) {",
      '  if (!Array.isArray(args.x) || args.x.some((item) => typeof item !== "string")) throw new Error("bad");',
      "}",
      "",
    ].join("\n"),
    toolText: " // 空数组表示不分区（distinct 空语义证据；必须在本工具文件里，别让同名参数串味）。",
  })["fixture::x"]?.type?.[0];
  if (withWord?.empty !== "accepted") {
    throw new Error(`有显式空语义时实况仍应是 accepted，实得 ${JSON.stringify(withWord)}`);
  }
  if (withWord.emptySemantics !== true) throw new Error("有显式空语义时 emptySemantics 应为 true");
  return true;
}

// —— canary：empty 三类条目（差异 / 政策推定 / unknown），fixture 不碰生产树。 ——

function emptyFixture({ intake, toolText = "" }) {
  return fixtureLive({ params: ["x"], intake, toolText });
}

function emptyCard(empty) {
  return {
    "fixture::x": {
      tool: "fixture",
      param: "x",
      type: [{ shape: "string", empty }],
      required: false,
      nullPolicy: "error",
      consumerProbe: true,
    },
  };
}

async function emptyObservationCanary() {
  // 同一个判据表里的三种观测：类型闸 + 判空 → rejected；只有类型闸 → accepted；连类型闸都没有 → unknown。
  const accepted = emptyFixture({
    intake: "function fixture(args) {\n  if (typeof args.x !== \"string\") throw new Error(\"bad\");\n}\n",
  });
  if (accepted["fixture::x"]?.type?.[0]?.empty !== "accepted") {
    throw new Error(`期望 accepted，实得 ${JSON.stringify(accepted["fixture::x"])}`);
  }
  const rejected = emptyFixture({
    intake:
      "function fixture(args) {\n  if (typeof args.x !== \"string\" || args.x.trim().length === 0) throw new Error(\"bad\");\n}\n",
  });
  if (rejected["fixture::x"]?.type?.[0]?.empty !== "rejected") {
    throw new Error(`期望 rejected，实得 ${JSON.stringify(rejected["fixture::x"])}`);
  }
  const unknown = emptyFixture({
    intake: 'function fixture(args) {\n  if (!/^global/.test(args.x)) throw new Error("bad");\n}\n',
  });
  if (unknown["fixture::x"]?.empty !== "unknown") {
    throw new Error(`期望 unknown，实得 ${JSON.stringify(unknown["fixture::x"])}`);
  }
  return true;
}

async function emptyDriftIllegalAcceptedCanary() {
  // 卡 illegal、实况 accepted（只有类型闸、没有判空）→ ①差异。
  const actual = emptyFixture({
    intake: "function fixture(args) {\n  if (typeof args.x !== \"string\") throw new Error(\"bad\");\n}\n",
  });
  if (actual["fixture::x"]?.type?.[0]?.empty !== "accepted") {
    throw new Error(`期望实况 accepted，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  const entries = compare(emptyCard("illegal"), actual);
  const hit = expectEntry(entries, "fixture::x", "declared-vs-live", "卡 illegal、实况 accepted");
  if (!String(hit.hint).includes("empty 差异")) throw new Error(`差异 hint 不明确：${hit.hint}`);
  return true;
}

async function emptyDriftMeaningfulRejectedCanary() {
  // 卡 meaningful、实况 rejected（有判空闸）→ ①差异。
  const actual = emptyFixture({
    intake:
      "function fixture(args) {\n  if (typeof args.x !== \"string\" || args.x.trim().length === 0) throw new Error(\"bad\");\n}\n",
  });
  if (actual["fixture::x"]?.type?.[0]?.empty !== "rejected") {
    throw new Error(`期望实况 rejected，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  const entries = compare(emptyCard("meaningful"), actual);
  const hit = expectEntry(entries, "fixture::x", "declared-vs-live", "卡 meaningful、实况 rejected");
  if (!String(hit.hint).includes("empty 差异")) throw new Error(`差异 hint 不明确：${hit.hint}`);
  return true;
}

async function emptyPolicyPresumptionCanary() {
  // 卡 meaningful、实况 accepted、文案无空语义 → ②政策推定单列（drifted）；
  // 实况 empty 必须仍是 accepted（不许被折成 rejected）。
  const actual = emptyFixture({
    intake: "function fixture(args) {\n  if (typeof args.x !== \"string\") throw new Error(\"bad\");\n}\n",
  });
  const entries = compare(emptyCard("meaningful"), actual);
  const hit = expectEntry(entries, "fixture::x", "drifted", "卡 meaningful、实况 accepted、无空语义");
  if (!String(hit.hint).includes("政策推定")) throw new Error(`政策推定 hint 不明确：${hit.hint}`);
  if (actual["fixture::x"]?.type?.[0]?.empty !== "accepted") {
    throw new Error(`实况 empty 被折掉了：${JSON.stringify(actual["fixture::x"])}`);
  }
  // 有文案语义时不产政策推定。
  const withWord = emptyFixture({
    intake: "function fixture(args) {\n  if (typeof args.x !== \"string\") throw new Error(\"bad\");\n}\n",
    toolText: " // 空字符串表示不限定（空语义证据）。",
  });
  if (compare(emptyCard("meaningful"), withWord).some((entry) => entry.kind === "drifted")) {
    throw new Error("有空语义时不应产出政策推定");
  }
  return true;
}

async function emptyEquivalentCanary() {
  // 卡 equivalent 的两种一致/两种差异：
  //   accepted + 无 distinct 语义 → 一致（不产条目，也不再产政策推定）；
  //   rejected → 差异（实现比声明严，必须红一条）；
  //   accepted + 有 distinct 语义 → 差异（声明把有语义的空当等价）。
  const accepted = emptyFixture({
    intake: "function fixture(args) {\n  if (typeof args.x !== \"string\") throw new Error(\"bad\");\n}\n",
  });
  if (compare(emptyCard("equivalent"), accepted).length !== 0) {
    throw new Error("卡 equivalent + 实况 accepted（无 distinct 语义）应一致，实得条目");
  }
  const rejected = emptyFixture({
    intake:
      "function fixture(args) {\n  if (typeof args.x !== \"string\" || args.x.trim().length === 0) throw new Error(\"bad\");\n}\n",
  });
  const rejectedEntries = compare(emptyCard("equivalent"), rejected);
  const hit = expectEntry(rejectedEntries, "fixture::x", "declared-vs-live", "卡 equivalent、实况 rejected");
  if (!String(hit.hint).includes("实现比声明严")) throw new Error(`equivalent/rejected 差异 hint 不明确：${hit.hint}`);
  const distinct = emptyFixture({
    intake: "function fixture(args) {\n  if (typeof args.x !== \"string\") throw new Error(\"bad\");\n}\n",
    toolText: " // 空字符串表示不限定（与省略等价？这里按 distinct 语义证据处理）。",
  });
  if (!compare(emptyCard("equivalent"), distinct).some((entry) => entry.kind === "declared-vs-live")) {
    throw new Error("卡 equivalent + 实况 accepted 但有 distinct 语义应红");
  }
  return true;
}

async function emptyUnknownCanary() {
  const actual = emptyFixture({
    intake: 'function fixture(args) {\n  if (!/^global/.test(args.x)) throw new Error("bad");\n}\n',
  });
  if (actual["fixture::x"]?.empty !== "unknown") {
    throw new Error(`期望整参数 empty=unknown，实得 ${JSON.stringify(actual["fixture::x"])}`);
  }
  const entries = compare(emptyCard("illegal"), actual);
  expectEntry(entries, "fixture::x", "unknown-live", "空的观测");
  return true;
}

// —— check：enum 单源 + schema vs 实况（批 C6b / C7，2026-12-11；C12 收 revision，2026-12-12）。 ——
//
// 单源口径（C7）：kind / provenance 的 schema enum 不写字面量，必须引用 tools/write.mjs 从
// ../lib/node-tables.mjs 拿到的 nodeKinds() / PROVENANCES。
// 2026-12-12（C12）：revision 也进了 lib/node-tables.mjs（REVISIONS）：schema 写 enum: REVISIONS、
// intake 用 isRevision()，两侧都没有字面量，所以「schema 字面量 ↔ intake 比较链」对拍整段删除——
// 单源之后没有第二个来源可比。
// 断言：(a) import 语句含 nodeKinds 与 PROVENANCES；(b) const KINDS = nodeKinds()；
// (c) kind / provenance 块是 enum: KINDS / enum: PROVENANCES，且不含字面量 enum: [。

function singleSourceProblems(writeText) {
  const problems = [];

  // (a) tools/write.mjs 从 ../lib/node-tables.mjs 拿 nodeKinds 与 PROVENANCES。
  const importMatch = /import\s*\{([^}]*)\}\s*from\s*"\.\.\/lib\/node-tables\.mjs"/.exec(writeText);
  if (importMatch === null) {
    problems.push('kind/provenance: 缺 `import { ... } from "../lib/node-tables.mjs"`');
  } else {
    const bindings = importMatch[1]
      .split(",")
      .map((binding) => binding.trim())
      .filter((binding) => binding !== "");
    for (const name of ["nodeKinds", "PROVENANCES"]) {
      if (!bindings.includes(name)) problems.push(`kind/provenance: import 里没有 ${name}`);
    }
  }

  // (b) KINDS 必须由 nodeKinds() 派生（单一来源，不再由 index.js 传参）。
  if (!/\bconst\s+KINDS\s*=\s*nodeKinds\(\)\s*;/.test(writeText)) {
    problems.push("kind: 缺 `const KINDS = nodeKinds()`（KINDS 必须由 nodeKinds() 派生）");
  }

  // (c) 两个参数块分别引用单源常量，且不许写字面量 enum: [（revision 的字面量不在此列）。
  for (const [param, expression] of [["kind", "KINDS"], ["provenance", "PROVENANCES"]]) {
    const block = paramBlockOf(writeText, param);
    if (block === undefined) {
      problems.push(`${param}: schema 里找不到参数块`);
      continue;
    }
    if (!new RegExp(`enum\\s*:\\s*${expression}\\b`).test(block)) {
      problems.push(`${param}: 参数块里不是 enum: ${expression}`);
    }
    if (/enum\s*:\s*\[/.test(block)) {
      problems.push(`${param}: 参数块里出现字面量 enum: [（必须引用单源常量）`);
    }
  }
  return problems;
}

async function schemaEnumConsistency() {
  const problems = singleSourceProblems(readSource("tools/write.mjs"));
  if (problems.length > 0) throw new Error(problems.join("；"));
  return true;
}

async function schemaEnumDriftCanary() {
  const writeText = readSource("tools/write.mjs");

  const kindShift = writeText.replace("enum: KINDS", 'enum: ["decision"]');
  if (kindShift === writeText) throw new Error("夹具未生效：找不到 kind 的 enum: KINDS");
  const kindProblems = singleSourceProblems(kindShift);
  if (!kindProblems.some((problem) => problem.startsWith("kind:"))) {
    throw new Error(`kind 改为字面量后未红，实得 ${kindProblems.length === 0 ? "无问题" : kindProblems.join("；")}`);
  }

  if (singleSourceProblems(writeText).length !== 0) throw new Error("恢复后应绿");
  return true;
}

// —— check：真实树执法（批 C9·item2b / 2026-12-12 全量；empty 三值观测）。 ——
//
// 前两条用**真实** live()（readdir 全量工具 + domains）与真实卡：生产树「差异」必须 0 条、
// 参数集合必须双向相等、每个参数都必须有可推导类型；政策推定单列、必须非空且单独打印。
// 后面用篡改后的 decl 夹具证明断言真的会红。

async function realTreeEmptyDriftsZero() {
  const entries = compare(decl, live({ plugin: PLUGIN }));
  const drifts = entries.filter((entry) => entry.kind === "declared-vs-live");
  const unknowns = entries.filter((entry) => entry.kind === "unknown-live");
  if (drifts.length > 0) {
    throw new Error(`生产树差异 ${drifts.length} 条：${drifts.map((entry) => `declared-vs-live::${entry.key}`).join("、")}`);
  }
  if (unknowns.length > 0) {
    throw new Error(`生产树 unknown ${unknowns.length} 条：${unknowns.map((entry) => `unknown-live::${entry.key}`).join("、")}`);
  }
  return true;
}

async function realTreeEquivalentRegistered() {
  const actual = live({ plugin: PLUGIN });
  const entries = compare(decl, actual);
  const drifted = entries.filter((entry) => entry.kind === "drifted");
  if (drifted.length > 0) {
    throw new Error(
      `生产树仍有政策推定 ${drifted.length} 条（应显式登记为 equivalent）：${drifted.map((entry) => entry.key).join("、")}`,
    );
  }
  const equivalent = cards.filter((card) =>
    Array.isArray(card.type) && card.type.some((branch) => branch?.empty === "equivalent"),
  );
  if (equivalent.length === 0) {
    throw new Error("生产树没有 equivalent 卡：至少 memory_search::area / memory_search::terms 应显式登记");
  }
  const keys = equivalent.map((card) => `${card.tool}::${card.param}`);
  for (const key of keys) {
    const branch = actual[key]?.type?.[0];
    if (!isEquivalentEmpty(branch?.empty, branch?.emptySemantics)) {
      throw new Error(`${key} 登记 equivalent 但实况不满足（accepted + 无 distinct 语义）：${JSON.stringify(actual[key])}`);
    }
  }
  console.log(`  empty equivalent（显式登记）：${keys.length} 张 —— ${keys.join("、")}`);
  return true;
}

async function realTreeParamSet() {
  const problems = paramSetProblems(decl, live({ plugin: PLUGIN }));
  if (problems.length > 0) throw new Error(problems.join("；"));
  return true;
}

async function realTreeAllTyped() {
  const actual = live({ plugin: PLUGIN });
  const untyped = Object.keys(actual).filter((key) => !Array.isArray(actual[key]?.type));
  if (untyped.length > 0) throw new Error(`实况参数没有可推导类型：${untyped.join("、")}`);
  if (Object.keys(actual).length <= 11) {
    throw new Error(`实况参数只有 ${Object.keys(actual).length} 个（仍是旧口径）：readdir 扫描面没生效`);
  }
  return true;
}

async function realTreeCanGoRed() {
  const actual = live({ plugin: PLUGIN });

  const deleted = { ...decl };
  delete deleted["memory_write::body"];
  if (paramSetProblems(deleted, actual).length === 0) {
    throw new Error("删一张卡后参数集合断言未红");
  }
  const deletedCompare = compareProblems(deleted, actual);
  if (!deletedCompare.some((problem) => problem.includes("no-decl::memory_write::body"))) {
    throw new Error(`删一张卡后 compare 断言未红，实得 ${deletedCompare.length === 0 ? "空" : deletedCompare.join("、")}`);
  }

  const changed = {
    ...decl,
    "memory_write::weight": { ...decl["memory_write::weight"], type: [{ shape: "string", empty: "illegal" }] },
  };
  const changedCompare = compareProblems(changed, actual);
  if (!changedCompare.some((problem) => problem.includes("declared-vs-live::memory_write::weight"))) {
    throw new Error(`改 weight 卡 type 后 compare 断言未红，实得 ${changedCompare.length === 0 ? "空" : changedCompare.join("、")}`);
  }
  if (paramSetProblems(changed, actual).length !== 0) {
    throw new Error(`改 type 不应让参数集合断言红，实得 ${paramSetProblems(changed, actual).join("；")}`);
  }
  return true;
}

async function newParamYieldsNoDecl() {
  // readdir 发现一个新文件里的新工具参数：没卡就必须进 no-decl（证明参数集合不是硬编码）。
  const fake = [
    "function fakeTool() {",
    "  return defineTool({",
    '    name: "fake_tool",',
    "    parameters: {",
    "      x: { type: \"string\" },",
    "    },",
    "  });",
    "}",
    "",
  ].join("\n");
  const actual = live({ toolFiles: ["fake.mjs"], domainFiles: [], sources: { "tools/fake.mjs": fake } });
  if (actual["fake_tool::x"] === undefined) throw new Error("注入的新工具参数没有被 live 发现");
  const entries = compare(decl, actual);
  expectEntry(entries, "fake_tool::x", "no-decl", "新增工具参数未登记");
  return true;
}

// —— check：识别器单源（批 C12a，2026-12-12）。 ——
//
// 形状识别（typeof / Array.isArray / Number / trim / enum / 数组长度闸 / assertShape）只许有
// lib/decl-scan.mjs 一份实现；本文件不得再自带 gateOf / enumGateOf / resolveConstant 等本地实现
// 或识别正则。读自己的源码做静态断言（不依赖运行期调用路径）；字符串/注释/正则字面量先 sanitize 掉，
// 免得把 check 里的夹具字符串误当成第二份实现。
function selfSourceText() {
  return readFileSync(fileURLToPath(import.meta.url), "utf8");
}

function sharedScannerProblems(source) {
  const problems = [];
  const imported = /^import\s*\{([^}]*)\}\s*from\s*"\.\.\/\.\.\/lib\/decl-scan\.mjs";?$/m.exec(source);
  if (imported === null) {
    problems.push('缺 `import { ... } from "../../lib/decl-scan.mjs"`');
  } else {
    const bindings = imported[1].split(",").map((binding) => binding.trim());
    for (const name of ["scanFieldGate", "scanAssertShape"]) {
      if (!bindings.includes(name)) problems.push(`import 未包含 ${name}`);
    }
  }
  const code = sanitize(source);
  const local = /(?:^|\n)\s*(?:async\s+)?function\s+(gateOf|enumGateOf|resolveConstant|escapeRegExp)\s*\(/.exec(code);
  if (local !== null) problems.push(`仍有本地实现：function ${local[1]}(`);
  const recognition = [
    ["typeof 闸", /\btypeof\s+(?:args|op)\./],
    ["Array.isArray 闸", /\b!\s*Array\.isArray\s*\(/],
    ["Number.isInteger 闸", /\bNumber\.isInteger\s*\(/],
    ["Number.isFinite 闸", /\bNumber\.isFinite\s*\(/],
    ["trim 判空闸", /\.trim\(\)\.length\s*===/],
  ];
  for (const [label, pattern] of recognition) {
    if (pattern.test(code)) problems.push(`仍有本地识别正则：${label}`);
  }
  return problems;
}

async function sharedScannerIsSingleSource() {
  const problems = sharedScannerProblems(selfSourceText());
  if (problems.length > 0) throw new Error(problems.join("；"));
  // 自检：喂一段带本地 gateOf 的假源码，断言必须红（防止这条检查空转）。
  const fake = 'import { scanFieldGate } from "../../lib/decl-scan.mjs";\nfunction gateOf(param) {}\n';
  if (sharedScannerProblems(fake).length === 0) throw new Error("本地 gateOf 样本未被判红（断言空转）");
  return true;
}

export const checks = [
  ["身份卡：卡集合 = 实现参数集合（readdir 全量）", cardSetMatchesSchema],
  ["身份卡：卡字段闭集（tool/param/type/required/nullPolicy/consumerProbe/gate）", cardFieldsComplete],
  ["身份卡：卡字段闭集能抓住多余/缺失字段（canary）", cardFieldWhitelistCanary],
  ["身份卡：删一张卡 → 清单出现 no-decl", removedCardYieldsNoDecl],
  ["身份卡：live 漏一个 → 清单出现 no-live", missingLiveYieldsNoLive],
  ["身份卡：卡 type 与推导不符 → declared-vs-live", wrongCardShapeYieldsDeclaredVsLive],
  ["身份卡：无闸参数 → unknown-live", gateMissingYieldsUnknownLive],
  ["身份卡：nullPolicy 偏离 → declared-vs-live（canary）", nullPolicyDriftCanary],
  ["身份卡：enum 闸 isX(arg) → string（canary）", enumGatePredicate],
  ["身份卡：enum 闸 CONST.includes(item) → string（canary）", enumGateIncludes],
  ["身份卡：enum 闸字面量比较链 → string（canary）", enumGateLiteralChain],
  ["身份卡：正则闸不误认成 enum 闸（canary）", regexGateNotEnum],
  ["身份卡：数组长度闸 → empty rejected（canary）", arrayLengthGateCanary],
  ["身份卡：无长度闸 → 实况 accepted（空语义另记）（canary）", arrayEmptyPolicyCanary],
  ["身份卡：enum 单源（kind/provenance）", schemaEnumConsistency],
  ["身份卡：kind 改字面量 → 红（canary）", schemaEnumDriftCanary],
  ["身份卡：gate typeof 掉成 coerce → gate-missing（canary）", gateKindCanary],
  ["身份卡：拆掉实现里的 typeof 闸 → coerce 且 gate-missing（canary）", gateKindDriftCanary],
  ["身份卡：empty 观测定三值（rejected/accepted/unknown）", emptyObservationCanary],
  ["身份卡：empty 差异（卡 illegal、实况 accepted）→ declared-vs-live", emptyDriftIllegalAcceptedCanary],
  ["身份卡：empty 差异（卡 meaningful、实况 rejected）→ declared-vs-live", emptyDriftMeaningfulRejectedCanary],
  ["身份卡：empty 政策推定单列（不折进实况）", emptyPolicyPresumptionCanary],
  ["身份卡：empty 卡 equivalent 与实况一致 / 更严必红", emptyEquivalentCanary],
  ["身份卡：empty 观不到判据 → unknown-live", emptyUnknownCanary],
  ["身份卡：生产树差异 0（0 条清单）", realTreeEmptyDriftsZero],
  ["身份卡：生产树参数集合与 readdir 一致", realTreeParamSet],
  ["身份卡：生产树无 unknown（每个参数都有推导类型）", realTreeAllTyped],
  ["身份卡：生产树 equivalent 显式登记且与实况一致", realTreeEquivalentRegistered],
  ["身份卡：生产树断言可红（删卡 / 改卡夹具）", realTreeCanGoRed],
  ["身份卡：新增工具参数 → no-decl（readdir canary）", newParamYieldsNoDecl],
  ["身份卡：识别器单源（import lib/decl-scan，无本地 gate）", sharedScannerIsSingleSource],
];

async function main() {
  let failed = 0;
  for (const [title, fn] of checks) {
    try {
      const result = await fn();
      if (result === false) throw new Error("返回 false");
      console.log(`PASS ${title}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${title}：${error?.message ?? error}`);
    }
  }
  // 条目按 kind 分开计数、分开打印；equivalent 是卡的第三态（接受但等价于省略）。
  try {
    const entries = compare(decl, live({ plugin: PLUGIN }));
    const count = (kind) => entries.filter((entry) => entry.kind === kind).length;
    const equivalent = cards.filter((card) =>
      Array.isArray(card.type) && card.type.some((branch) => branch?.empty === "equivalent"),
    ).length;
    console.log(
      `\n对拍：差异 ${count("declared-vs-live")} 条；政策推定 ${count("drifted")} 条（单列）；unknown ${count("unknown-live")} 条；equivalent 卡 ${equivalent} 张；总计 ${entries.length} 条`,
    );
  } catch (error) {
    console.log(`\n对拍计数失败：${error?.message ?? error}`);
  }
  console.log(`\n通过 ${checks.length - failed} 项，失败 ${failed} 项`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) await main();
