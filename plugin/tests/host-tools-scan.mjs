// 宿主工具面扫描器（2026-12-13）：把「宿主工具名/参数名/渲染标记」的代码实况与
// lib/host-tool-face.mjs 的声明面双向对拍。
//
// 纯函数：输入全部注入（表、运行期源码、三个面名、契约表、宿主注册集），不读盘、不读环境、不读时钟。
// 判据：
//   no-decl     运行期用 `exec(ution).name` 比较的工具名不在 TOOL_FACE 也不在表里；
//               读表里声明的参数名但文件不在该条目的 argsReaders；
//               用宿主渲染标记但没引用该标记所属的 HC id。
//   no-consumer 表里每条没有任何消费者；argsReaders 指向不存在的运行期文件。
//   no-live     表里 registers=false 的工具不在宿主注册集；注册集未注入时只出报告行，不静默。
//   crossFace   REWRITE_FACE / SHELL_TOOLS 成员在表里没标对应标志；TOOL_FACE 与 registers 双向不符；
//               contract/hostPackage 与 HC 台账对不上；标了 hostToolFace 的契约在表里没有条目。
//   shape       tool 唯一、args/why/argsReaders 形状、plugin 三标志为布尔、hostPackage 允许 null。
// 另返回 report：不能判红但必须让人看见的项（宿主注册集不可得、hostVer 无实况/不匹配）。
import { sanitize } from "../lib/policy-scan.mjs";

const PLUGIN_FLAGS = ["rewrites", "shell", "registers"];
const NAME_COMPARE_RE = /\b(?:exec|execution)\s*\??\.\s*name\s*[!=]==?\s*["']([^"']+)["']/g;

const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const hostRefsOf = (src) => [...String(src).matchAll(/host-contracts\.mjs#HC-(\d+)/g)].map((match) => `HC-${match[1]}`);
const asList = (value) => (Array.isArray(value) ? value : []);
const sorted = (list) => [...new Set(list)].sort();

function shapeProblems(table) {
  const problems = [];
  if (!Array.isArray(table)) return ["表不是数组"];
  const seen = new Set();
  table.forEach((entry, index) => {
    const where = `第 ${index + 1} 条`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${where} 不是对象`);
      return;
    }
    if (typeof entry.tool !== "string" || entry.tool.trim() === "") problems.push(`${where} 缺 tool`);
    else if (seen.has(entry.tool)) problems.push(`${where} tool 重复：${entry.tool}`);
    else seen.add(entry.tool);
    if (!Array.isArray(entry.args)) problems.push(`${where} args 不是数组`);
    else {
      if (entry.args.some((arg) => typeof arg !== "string" || arg.trim() === "")) problems.push(`${where} args 有空项`);
      if (new Set(entry.args).size !== entry.args.length) problems.push(`${where} args 有重复`);
    }
    if (!Array.isArray(entry.argsReaders)) problems.push(`${where} argsReaders 不是数组`);
    else if (entry.argsReaders.some((file) => typeof file !== "string" || file.trim() === "")) problems.push(`${where} argsReaders 有空项`);
    const plugin = entry.plugin;
    if (plugin === null || typeof plugin !== "object" || Array.isArray(plugin)) problems.push(`${where} 缺 plugin`);
    else for (const key of PLUGIN_FLAGS) if (typeof plugin[key] !== "boolean") problems.push(`${where} plugin.${key} 不是布尔`);
    if (typeof entry.why !== "string" || entry.why.trim() === "") problems.push(`${where} why 为空`);
    if (entry.hostPackage !== null && typeof entry.hostPackage !== "string") problems.push(`${where} hostPackage 形状不对`);
    if (entry.contract !== null && typeof entry.contract !== "string") problems.push(`${where} contract 形状不对`);
  });
  return problems;
}

/**
 * 对拍宿主工具面。
 * @param {object} input
 * @param {Array} input.table HOST_TOOL_FACE
 * @param {Array} input.contracts HOST_CONTRACTS（取 renderMarkers / hostPackage / hostToolFace）
 * @param {Array<{rel:string, src:string}>} input.runtimeSources 运行期源码（相对插件根）
 * @param {string[]} input.rewriteTools REWRITE_FACE 成员
 * @param {string[]} input.shellTools SHELL_TOOLS 成员
 * @param {string[]} input.toolFace TOOL_FACE 成员
 * @param {string[]|null} input.hostRegistered 宿主注册的工具名；null = 不可得（只报告）
 * @param {string|null} input.hostVer 实况宿主版本；null = 拿不到
 * @param {string|null} input.expectedHostVer 台账里的宿主版本
 */
export function checkHostTools({
  table = [],
  contracts = [],
  runtimeSources = [],
  rewriteTools = [],
  shellTools = [],
  toolFace = [],
  hostRegistered = null,
  hostVer = null,
  expectedHostVer = null,
} = {}) {
  const shape = shapeProblems(table);
  const entries = asList(table).filter((entry) => entry !== null && typeof entry === "object");
  const byTool = new Map(entries.filter((entry) => typeof entry.tool === "string").map((entry) => [entry.tool, entry]));
  const contractsById = new Map(asList(contracts).filter((item) => item !== null && typeof item === "object").map((item) => [item.id, item]));
  const pluginNames = new Set(asList(toolFace));
  const rewriteNames = new Set(asList(rewriteTools));
  const shellNames = new Set(asList(shellTools));
  const sources = asList(runtimeSources).filter((item) => item !== null && typeof item === "object" && typeof item.rel === "string" && typeof item.src === "string");
  const runtimeRels = new Set(sources.map((item) => item.rel));

  const noDecl = [];
  const noConsumer = [];
  const noLive = [];
  const crossFace = [];
  const report = [];

  // ① 工具名比较：.name === "x" 里的名字必须是 TOOL_FACE（本插件）或表里的宿主工具。
  const comparedNames = new Set();
  for (const { rel, src } of sources) {
    const code = sanitize(String(src), { keepStrings: true, keepRegex: true });
    for (const match of code.matchAll(NAME_COMPARE_RE)) {
      const name = match[1];
      comparedNames.add(name);
      const entry = byTool.get(name);
      if (entry === undefined) {
        if (!pluginNames.has(name)) noDecl.push(`${rel}:${lineOf(code, match.index)} 比较工具名 ${name}，但既不在 TOOL_FACE 也不在宿主工具面`);
        continue;
      }
      if (entry.contract !== null && !hostRefsOf(src).includes(entry.contract)) {
        noDecl.push(`${rel}:${lineOf(code, match.index)} 比较宿主工具名 ${name}，但没引用 host-contracts.mjs#${entry.contract}`);
      }
    }
  }

  // ② 参数名：只许在表里声明，读它的文件必须在声明该参数的条目的 argsReaders（同参数跨条目取并集；
  //    白名单有存在检查，见 no-consumer）。
  const argReaders = new Map();
  for (const entry of entries) {
    for (const arg of asList(entry.args)) {
      if (typeof arg !== "string" || arg === "") continue;
      if (!argReaders.has(arg)) argReaders.set(arg, new Set());
      for (const rel of asList(entry.argsReaders)) argReaders.get(arg).add(rel);
    }
  }
  for (const entry of entries) {
    for (const arg of asList(entry.args)) {
      if (typeof arg !== "string" || arg === "") continue;
      const readers = argReaders.get(arg) ?? new Set();
      const real = `(?:\\bargs\\b\\s*(?:\\?\\.|\\.)\\s*${escapeRe(arg)}\\b|parseArgs\\([^)]*\\)\\s*\\?\\.\\s*${escapeRe(arg)}\\b)`;
      const accessRe = new RegExp(real, "g");
      for (const { rel, src } of sources) {
        if (readers.has(rel)) continue;
        const code = sanitize(String(src), { keepStrings: true, keepRegex: true });
        for (const match of code.matchAll(accessRe)) {
          noDecl.push(`${rel}:${lineOf(code, match.index)} 读宿主参数 ${arg}（${entry.tool}），但该文件不在 argsReaders`);
        }
      }
    }
  }

  // ③ 宿主渲染标记：出现即要引用所属契约（扫 RAW：标记常写在正则/注释里，剥掉就看不见了）。
  const markerOwners = [];
  for (const contract of contractsById.values()) {
    for (const marker of asList(contract.renderMarkers)) if (typeof marker === "string" && marker !== "") markerOwners.push({ marker, contract });
  }
  for (const { rel, src } of sources) {
    const refs = hostRefsOf(src);
    const text = String(src);
    for (const { marker, contract } of markerOwners) {
      const at = text.indexOf(marker);
      if (at < 0 || refs.includes(contract.id)) continue;
      noDecl.push(`${rel}:${lineOf(text, at)} 解析宿主渲染标记 ${JSON.stringify(marker)}，但没引用 host-contracts.mjs#${contract.id}`);
    }
  }

  // ④ 消费点：每条至少一个面/文件在用；argsReaders 指向不存在的文件同样算坏白名单。
  for (const entry of entries) {
    const consumers = [];
    if (entry.plugin?.registers === true && pluginNames.has(entry.tool)) consumers.push("TOOL_FACE");
    if (entry.plugin?.rewrites === true && rewriteNames.has(entry.tool)) consumers.push("REWRITE_FACE");
    if (entry.plugin?.shell === true && shellNames.has(entry.tool)) consumers.push("SHELL_TOOLS");
    if (comparedNames.has(entry.tool)) consumers.push("运行期名字比较");
    const readers = asList(entry.argsReaders);
    for (const rel of readers) if (runtimeRels.has(rel)) consumers.push(rel);
    if (consumers.length === 0) noConsumer.push(`no-consumer ${entry.tool}（TOOL_FACE/REWRITE_FACE/SHELL_TOOLS/名字比较/argsReaders 都没有）`);
    for (const rel of readers) if (!runtimeRels.has(rel)) noConsumer.push(`no-consumer ${entry.tool}：argsReader 不存在 ${rel}`);
  }

  // ⑤ 宿主注册集：registers=false 的工具必须在宿主注册集里；拿不到注册集只报告。
  if (Array.isArray(hostRegistered)) {
    const registered = new Set(hostRegistered);
    for (const entry of entries) {
      if (entry.plugin?.registers === true) continue;
      if (!registered.has(entry.tool)) noLive.push(`no-live ${entry.tool}（宿主注册集里没有）`);
    }
  } else {
    report.push("宿主注册集未注入：no-live 不判红（设 DSH_HOST_TOOLS 或注入 hostRegistered 才判）");
  }
  if (typeof hostVer === "string" && hostVer !== "") {
    if (typeof expectedHostVer === "string" && expectedHostVer !== "" && hostVer !== expectedHostVer) {
      report.push(`hostVer 不匹配：实况 ${hostVer} / 台账 ${expectedHostVer}——宿主契约需复核`);
    }
  } else {
    report.push(`hostVer 无实况：未比对（台账期望 ${expectedHostVer ?? "未登记"}）`);
  }

  // ⑥ 交叉面：三个面与表、表与契约、表与 TOOL_FACE。
  for (const tool of rewriteNames) if (byTool.get(tool)?.plugin?.rewrites !== true) crossFace.push(`REWRITE_FACE 成员 ${tool} 不在宿主工具面或未标 rewrites:true`);
  for (const tool of shellNames) if (byTool.get(tool)?.plugin?.shell !== true) crossFace.push(`SHELL_TOOLS 成员 ${tool} 不在宿主工具面或未标 shell:true`);
  for (const tool of byTool.keys()) {
    const marked = byTool.get(tool)?.plugin?.registers === true;
    if (pluginNames.has(tool) !== marked) crossFace.push(`registers 标志与 TOOL_FACE 不符：${tool}（TOOL_FACE=${pluginNames.has(tool)} / 表=${marked}）`);
  }
  for (const entry of entries) {
    if (entry.contract === null || entry.contract === undefined) continue;
    const contract = contractsById.get(entry.contract);
    if (contract === undefined) {
      crossFace.push(`contract 不存在：${entry.tool} → ${entry.contract}`);
      continue;
    }
    if (entry.hostPackage !== null && entry.hostPackage !== undefined && typeof contract.hostPackage === "string" && contract.hostPackage !== entry.hostPackage) {
      crossFace.push(`hostPackage 与契约不符：${entry.tool}（表 ${entry.hostPackage} / ${entry.contract} ${contract.hostPackage}）`);
    }
  }
  for (const contract of contractsById.values()) {
    if (contract.hostToolFace === true && !entries.some((entry) => entry.contract === contract.id)) {
      crossFace.push(`契约 ${contract.id} 标了 hostToolFace，但表里没有条目`);
    }
  }

  return {
    shape: sorted(shape),
    noDecl: sorted(noDecl),
    noConsumer: sorted(noConsumer),
    noLive: sorted(noLive),
    crossFace: sorted(crossFace),
    report: sorted(report),
  };
}
