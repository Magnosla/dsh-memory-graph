// 边界点推导器（#5 职责声明·报告模式）：8 类形状 → 边界点 key 集合 + 每边界点推导 duties。
//
// 纯函数层：scan(sources) 只吃 [{ file, source }]，不读盘、不读时钟、不 import 引擎。
// 形状词表（2026-12-12 定稿，C22 + 第 8 类）：
//   tool-execute   defineTool({...}) 的 name
//   op-branch      行首 4 空格 if (op.t === "x")（|| 合写按每个 t 记）
//   cli-params     根脚本里出现 process.argv = 一个 CLI 入口
//   config-read    config.x / config?.x / config["x"] / const {…} = config（按 file+symbol 记一边界点，键进 sites）
//   env-read       process.env.X / process.env["X"]
//   event-handler  ctx.on("事件") / ctx.on(动态名) / .onAppend( / .onReload(（按 file+symbol 记一边界点，事件名进 sites）
//   render-exit    函数体里的 flat( / type:"text" / statusText( / badgeLabel(（按函数记，不按调用点）
//   host-register  ctx.tools.register / ctx.tools.guard / wire 的 register*（按入口函数记）
//
// 粒度（定稿）：边界点 = 一个可静态识别的入口函数/分支点；CLI 子命令并进入口；render 按函数。
// duties 推导（近似、可解释）：在边界点体（分支体/工具块/处理函数/整个 CLI 文件）里按调用能力映射 8 个 duty；
//   推导不出其它 duty 时按形状给基线（config-read → config；env-read → env；host-register → host；
//   event-handler → event；render-exit → render）。未知形状进 unknownShapes，不猜。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sanitize } from "../lib/policy-scan.mjs";
import { collectSpans, symbolAt } from "../lib/decl-scan.mjs";
import { RUNTIME_DIRS } from "../lib/tree.mjs";

// duties 词表（2026-12-12 定稿 7 值）：read 只算「读自有存储」，render 只算「输出面」。
// share 已删（零使用、推导器无规则、被 write/host 覆盖）。
export const DUTIES = Object.freeze(["read", "write", "render", "host", "env", "config", "event"]);

/** 8 类形状（声明给文档/报告用；顺序固定）。 */
export const SHAPES = Object.freeze([
  "tool-execute",
  "op-branch",
  "cli-params",
  "config-read",
  "env-read",
  "event-handler",
  "render-exit",
  "host-register",
]);

const ROOT = /^[^/]+\.(?:mjs|js)$/;

function walk(dir, rel, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (["backups", "node_modules", "tests", "immunity"].includes(entry.name) || entry.name.startsWith("tmp")) continue;
      walk(join(dir, entry.name), next, out);
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      out.push(next);
    }
  }
}

/** 扫描面：RUNTIME_DIRS + 根 *.mjs/*.js（排除 tests/backups/immunity/tmp*）。 */
export function productionFiles(plugin) {
  const rels = [];
  for (const dir of RUNTIME_DIRS) walk(join(plugin, dir), dir, rels);
  for (const entry of readdirSync(plugin, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".mjs") && !entry.name.endsWith(".js")) continue;
    rels.push(entry.name);
  }
  return rels;
}

/** 实况源文件（测试用；也是 live() 的读盘点）。 */
export function liveSources(plugin) {
  return productionFiles(plugin).map((rel) => ({ file: rel, source: readFileSync(join(plugin, rel), "utf8") }));
}

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

function matchBrace(text, openIndex, open = "{", close = "}") {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === open) depth += 1;
    else if (text[index] === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

// duty 推导规则：只看边界点体文本里的调用/字面量（不猜语义）。
// 2026-12-12 定稿收窄：
//   read   只算「读自有存储」——ledger.get/live/all/byKey/nodeById、areas.of/table、readFileSync/readText/readBytes；
//          不再算 search( / nodes.get( / byKey.get( / .stats( 这类泛读调用。
//   render 只算「输出面」——只有 render-exit 边界点与 cli-params 边界点参与推导；tool-execute 等边界点一律不推导 render
//          （工具职责是产出数据，渲染交输出层；见 holes.mjs 的 duty 口径）。
const DUTY_RULES = [
  ["write", /ledger\.(?:append|mutate)\(|intake\.(?:apply|test)\(|writeTextAtomicChecked\(|writeChecked\(|replaceText\(|writeTextAtomic\(|writeText\(|writeFileSync\(|appendText\(|rmSync\(|renameSync\(|copyFileSync\(|usage\.(?:cite|bump|settle|touch)\(|review\.(?:add|clear)\(|turnkind\.(?:observe|log)\(|\bwrite\.(?:apply|test)\(|\brelations\.(?:link|unlink)\(|\bdiaryWrite\.add\(|nodes\.set\(|byKey\.(?:set|delete)\(|dropKeyPointer\(|node\.(?:status|area|key|tested|edges|stats)\s*=|target\.status\s*=|existing\.(?:desc|recallable|keywords|status)\s*=|source\.edges\s*=|source\.edges\.(?:push|splice)\(/],
  ["read", /ledger\.(?:get|live|all|byKey|nodeById)\(|\bareas\.(?:of|table)\(|usage\.(?:stats|stepLine)\(|\bsearch\(|\breadText\(|readFileSync\(|readBytes\(/],
  ["render", /\bflat\s*\(|type\s*:\s*"text"/],
  ["host", /hostService\(|ctx\.(?:get|tools|on|logger|jobs|effect|shell)\b|\bshellNow\b|\bforegroundPsResult\(/],
  ["env", /process\.env/],
  ["config", /\bconfig\s*(?:\?\.|\.)\s*[A-Za-z_]/],
  ["event", /ctx\.on\(|\.onAppend\(|\.onReload\(/],
];

// render 只由输出面形状推导（render-exit / cli-params）；其它形状即便体内有 flat( 也不算。
const RENDER_SHAPES = new Set(["render-exit", "cli-params"]);

/** 文本 → duty 集合（按 DUTIES 顺序）；extra 为形状基线 duty；shape 用于 render 的形状门。 */
export function dutiesOf(text, extra = [], shape = "") {
  const found = new Set(extra);
  for (const [duty, pattern] of DUTY_RULES) {
    if (duty === "render" && !RENDER_SHAPES.has(shape)) continue;
    if (pattern.test(String(text ?? ""))) found.add(duty);
  }
  return DUTIES.filter((duty) => found.has(duty));
}

function familyOf(file) {
  return file.replace(/\.(?:mjs|js)$/, "");
}

function makeHole(shape, file, symbol, siteTexts, extraDuties = []) {
  const duties = new Set(extraDuties);
  for (const text of siteTexts) for (const duty of dutiesOf(text, [], shape)) duties.add(duty);
  return {
    id: `${file}::${symbol}#${shape}`,
    shape,
    family: familyOf(file),
    duties: DUTIES.filter((duty) => duties.has(duty)),
  };
}

/** 扫一个文件 → 边界点候选。 */
function detect(file, raw) {
  const code = sanitize(raw); // 剥注释、空白化字符串/正则
  const keep = sanitize(raw, { keepStrings: true, keepRegex: true }); // 只剥注释
  const spans = collectSpans(code);
  const holes = [];
  const push = (hole) => holes.push(hole);

  // 1) tool-execute：一个 defineTool 块 = 一个工具边界点；边界点体 = 整块（execute + render 都算义务证据）
  const tools = [];
  for (const match of code.matchAll(/\bdefineTool\s*\(\s*\{/g)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const end = matchBrace(code, brace);
    if (end < 0) continue;
    const block = keep.slice(brace, end);
    const name = /(?:^|[{\s,])name\s*:\s*"([^"]+)"/.exec(block)?.[1] ?? symbolAt(spans, brace);
    tools.push({ start: brace, end, name });
    push(makeHole("tool-execute", file, name, [block]));
  }

  // 2) op-branch：行首 4 空格 if (op.t === "x")；分支体 = 花括号内
  for (const match of keep.matchAll(/^ {4}if \((op\.t === "[A-Za-z]+"(?: \|\| op\.t === "[A-Za-z]+")*)\) \{[ \t]*$/gm)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const end = matchBrace(keep, brace);
    if (end < 0) continue;
    const body = keep.slice(brace, end);
    const types = [...new Set([...match[1].matchAll(/op\.t === "([A-Za-z]+)"/g)].map((item) => item[1]))];
    for (const type of types) push(makeHole("op-branch", file, `applyOperation/${type}`, [body]));
  }

  // 3) cli-params：根脚本一个文件 = 一个 CLI 入口边界点；边界点体 = 整个文件（近似：入口的动作都在文件里）
  // 2026-12-12 定稿：不再给 CLI 塞基线 read——read 只算读自有存储，argv 不算；纯编排入口允许空 duties
  // （H7 与 policy 对 #cli-params 放行空数组，但 why 必须写「纯编排/只打印，不碰能力」）。
  if (ROOT.test(file) && /\bprocess\.argv\b/.test(code)) {
    push(makeHole("cli-params", file, "<module>", [keep]));
  }

  // 4) config-read：按 file+symbol 记一边界点；duty 基线 config（键进 sites）
  const configSites = new Map();
  const addConfig = (index, detail) => {
    const symbol = symbolAt(spans, index);
    if (!configSites.has(symbol)) configSites.set(symbol, []);
    configSites.get(symbol).push({ line: lineAt(raw, index), detail });
  };
  for (const match of code.matchAll(/\bconfig\s*(?:\?\.|\.)\s*([A-Za-z_]\w*)/g)) addConfig(match.index, `config.${match[1]}`);
  for (const match of keep.matchAll(/\bconfig\s*\??\.?\s*\[\s*"([^"]+)"\s*\]/g)) addConfig(match.index, `config["${match[1]}"]`);
  for (const match of code.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*config\b/g)) {
    for (const part of match[1].split(",")) {
      const name = part.split(":")[0].split("=")[0].trim().replace(/^\.\.\./, "");
      if (/^[A-Za-z_$][\w$]*$/.test(name)) addConfig(match.index, `config{${name}}`);
    }
  }
  for (const [symbol, sites] of configSites) {
    const hole = makeHole("config-read", file, symbol, [], ["config"]);
    hole.sites = sites;
    push(hole);
  }

  // 5) env-read：按 file+symbol 记一边界点；duty 基线 env
  const envSites = new Map();
  const addEnv = (index, detail) => {
    const symbol = symbolAt(spans, index);
    if (!envSites.has(symbol)) envSites.set(symbol, []);
    envSites.get(symbol).push({ line: lineAt(raw, index), detail });
  };
  for (const match of code.matchAll(/process\.env\.([A-Za-z_]\w*)/g)) addEnv(match.index, `env.${match[1]}`);
  for (const match of keep.matchAll(/process\.env\[\s*"([^"]+)"\s*\]/g)) addEnv(match.index, `env["${match[1]}"]`);
  for (const [symbol, sites] of envSites) {
    const hole = makeHole("env-read", file, symbol, [], ["env"]);
    hole.sites = sites;
    push(hole);
  }

  // 6) event-handler：按 file+symbol 记一边界点；边界点体 = 各订阅调用的实参文本（内联 handler 的正文）
  const eventSites = new Map();
  const addEvent = (index, openParen, detail) => {
    const symbol = symbolAt(spans, index);
    const close = matchBrace(keep, openParen, "(", ")");
    const args = close < 0 ? "" : keep.slice(openParen + 1, close);
    if (!eventSites.has(symbol)) eventSites.set(symbol, { sites: [], texts: [] });
    const bucket = eventSites.get(symbol);
    bucket.sites.push({ line: lineAt(raw, index), detail });
    bucket.texts.push(args);
  };
  for (const match of keep.matchAll(/\bctx\.on\(\s*"([^"]+)"/g)) addEvent(match.index, match.index + match[0].lastIndexOf("("), `on(${match[1]})`);
  for (const match of code.matchAll(/\bctx\.on\(\s*([A-Za-z_$][\w$]*)\s*,/g)) addEvent(match.index, match.index + match[0].lastIndexOf("("), `on(<动态:${match[1]}>)`);
  for (const match of code.matchAll(/\.onAppend\s*\(/g)) addEvent(match.index, match.index + match[0].lastIndexOf("("), "onAppend");
  for (const match of code.matchAll(/\.onReload\s*\(/g)) addEvent(match.index, match.index + match[0].lastIndexOf("("), "onReload");
  for (const [symbol, bucket] of eventSites) {
    const hole = makeHole("event-handler", file, symbol, bucket.texts, ["event"]);
    hole.sites = bucket.sites;
    push(hole);
  }

  // 7) render-exit：按函数记一边界点（不按 flat 调用点）；工具块内按 <工具名>/render
  const renderSites = new Map();
  const addRender = (index, detail) => {
    const block = tools.find((item) => index > item.start && index < item.end);
    const symbol = block === undefined ? symbolAt(spans, index) : `${block.name}/render`;
    if (!renderSites.has(symbol)) renderSites.set(symbol, []);
    renderSites.get(symbol).push({ line: lineAt(raw, index), detail });
  };
  for (const match of keep.matchAll(/\bflat\s*\(/g)) {
    const before = keep.slice(Math.max(0, match.index - 40), match.index);
    if (/function\s*$/.test(before)) continue; // flat 定义
    addRender(match.index, "flat(");
  }
  for (const match of keep.matchAll(/\btype\s*:\s*"text"/g)) addRender(match.index, 'type:"text"');
  for (const [symbol, sites] of renderSites) {
    const hole = makeHole("render-exit", file, symbol, [], ["render"]);
    hole.sites = sites;
    push(hole);
  }

  // 8) host-register：按入口函数记（工具注册函数 / 守卫注册分支 / wire 的 register*）
  const hostSites = new Map();
  const addHost = (index, openParen, detail, symbolOverride) => {
    const symbol = symbolOverride ?? symbolAt(spans, index);
    const close = matchBrace(code, openParen, "(", ")");
    const args = close < 0 ? "" : code.slice(openParen + 1, close);
    if (!hostSites.has(symbol)) hostSites.set(symbol, { sites: [], texts: [] });
    const bucket = hostSites.get(symbol);
    bucket.sites.push({ line: lineAt(raw, index), detail });
    bucket.texts.push(args);
  };
  for (const match of code.matchAll(/ctx\.tools\.register\s*\(/g)) addHost(match.index, match.index + match[0].lastIndexOf("("), "ctx.tools.register(");
  for (const match of code.matchAll(/ctx\.tools\.guard\s*\(/g)) addHost(match.index, match.index + match[0].lastIndexOf("("), "ctx.tools.guard(");
  if (file.startsWith("wire/")) {
    // 只认真正做注册的三个入口；`function register()` 是调度器（调用它们），不算边界点（避免双计）。
    for (const match of code.matchAll(/function (register(?:Projection|Commands|Route))\s*\(/g)) {
      addHost(match.index, match.index + match[0].lastIndexOf("("), `wire ${match[1]}()`, match[1]);
    }
  }
  for (const [symbol, bucket] of hostSites) {
    const hole = makeHole("host-register", file, symbol, bucket.texts, ["host"]);
    hole.sites = bucket.sites;
    push(hole);
  }

  return holes;
}

/** 未知形状：已知边界语义但落不进 8 类的构造（只认明确模式，不猜）。 */
export function unknownShapes(sources) {
  const KNOWN = [["process-hook", /\bprocess\.(?:on|once)\(/g]];
  const found = [];
  for (const { file, source } of sources) {
    const keep = sanitize(String(source ?? ""), { keepStrings: true, keepRegex: true });
    // CLI 入口文件：process.on 属该入口自己的兜底（CLI 边界点已覆盖），不另记未知形状。
    if (ROOT.test(file) && /\bprocess\.argv\b/.test(keep)) continue;
    for (const [rule, pattern] of KNOWN) {
      for (const match of keep.matchAll(pattern)) found.push({ file, rule, line: lineAt(keep, match.index) });
    }
  }
  return found;
}

/** 扫一组源码 → { holes, unknownShapes }。holes 每项 { id, shape, family, duties, sites? }。 */
export function scan(sources) {
  const byId = new Map();
  for (const item of sources) {
    if (item === null || typeof item !== "object" || typeof item.file !== "string" || typeof item.source !== "string") {
      throw new Error("scan(sources) 每项必须是 { file, source }");
    }
    for (const hole of detect(item.file, item.source)) {
      if (byId.has(hole.id)) {
        const existing = byId.get(hole.id);
        existing.sites = [...(existing.sites ?? []), ...(hole.sites ?? [])];
        for (const duty of hole.duties) if (!existing.duties.includes(duty)) existing.duties.push(duty);
        existing.duties = DUTIES.filter((duty) => existing.duties.includes(duty));
        continue;
      }
      byId.set(hole.id, hole);
    }
  }
  const holes = [...byId.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return { holes, unknownShapes: unknownShapes(sources) };
}

/** 实况入口：plugin 路径 或 sources 注入（测试用）。 */
export function live({ plugin, sources } = {}) {
  if (Array.isArray(sources)) return scan(sources);
  if (typeof plugin !== "string" || plugin === "") throw new Error("live 需要 plugin 路径或 sources");
  return scan(liveSources(plugin));
}
