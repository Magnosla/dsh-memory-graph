// 事实链扫描器（2026-12-12，报告模式）：纯函数判五类问题；输入注入（链/边界点/FACTS/符号/文件边）。
//
// 五类（都只产条目、不判红；判红在 policy 断言）：
//   no-owner         owner 不是「恰一个且在 points 里」；owner 是边界点时 duties 必须含 chain.requires
//   broken-link      points 相邻两点既不同文件、也没有调用边（L1 import 或 L2 callSite，任一方向）
//   multi-owner      同一 fact 出现两个不同 owner（一个事实两个主人）
//   no-such-point    链上的点不是真实存在的符号（也不是登记过的边界点）
//   unknown-fact     fact id 是 FACTS 风格的 id（全大写）却不在 FACTS 里
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { dirname } from "node:path";
import { RUNTIME_DIRS } from "../lib/tree.mjs";
import { scanCalls } from "./calls-scan.mjs";

/** I/O 装载：运行期层源码（根 *.mjs/*.js + RUNTIME_DIRS 的 *.mjs）。 */
export function loadSources(plugin) {
  const rels = [];
  for (const entry of readdirSync(plugin, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) rels.push(entry.name);
  }
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory()) walk(join(dir, entry.name), `${prefix}/${entry.name}`);
      else if (entry.name.endsWith(".mjs")) rels.push(`${prefix}/${entry.name}`);
    }
  };
  for (const dir of RUNTIME_DIRS) walk(join(plugin, dir), dir);
  return rels.map((rel) => ({ file: rel, source: readFileSync(join(plugin, rel), "utf8") }));
}

/** 符号索引：「file::symbol」集合（声明即算，不区分导出；不扫 tests/）。 */
export function buildSymbolIndex(sources) {
  const symbols = new Set();
  for (const { file, source } of sources) {
    const code = String(source ?? "");
    for (const match of code.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) {
      symbols.add(`${file}::${match[1]}`);
    }
  }
  return symbols;
}

/** 文件级边：L1 import + L2 callSite 的 importer→source（相对路径解析成 plugin 相对路径；方向不限）。 */
export function buildFileEdges(sources) {
  const { imports, callSites } = scanCalls({ files: sources });
  const resolve = (importer, spec) => {
    if (typeof spec !== "string" || !spec.startsWith(".")) return null;
    return join(dirname(importer), spec).replace(/\\/g, "/").replace(/^\.\//, "");
  };
  const edges = new Set();
  for (const entry of imports) {
    const target = resolve(entry.importer, entry.source);
    if (target !== null) edges.add(`${entry.importer}->${target}`);
  }
  for (const entry of callSites) {
    const target = resolve(entry.importer, entry.source);
    if (target !== null) edges.add(`${entry.importer}->${target}`);
  }
  return edges;
}

/** 每个文件里出现过的调用名集合（`B(` / `obj.B(` → B）；同文件邻接的严判据用。
 * 先把函数声明 `function NAME(` 遮蔽掉，避免把「定义」当成「调用点」；调用点才算数。 */
export function buildCallPoints(sources) {
  const byFile = new Map();
  for (const { file, source } of sources) {
    const text = String(source ?? "").replace(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g, "function (");
    const names = new Set();
    for (const match of text.matchAll(/(?:^|[^\w$.])(?:[A-Za-z_$][\w$]*\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\(/g)) names.add(match[1]);
    byFile.set(file, names);
  }
  return byFile;
}

function splitPoint(at) {
  const [file, symbol] = String(at ?? "").split("::");
  return { file: file ?? "", symbol: symbol ?? "" };
}

/** 点的「可调用符号名」：边界点 id 的分支/形状后缀剥掉（applyOperation/status#op-branch → applyOperation）。 */
function callableSymbol(at) {
  return splitPoint(at).symbol.split("#")[0].split("/")[0];
}

/** op 模板展开：instances 每条变成一条虚拟链（tool#tool-execute → domain → owner）。 */
function expandChains(chains) {
  const out = [];
  for (const chain of chains) {
    if (Array.isArray(chain.instances) && chain.instances.length > 0) {
      for (const inst of chain.instances) {
        const points = [];
        if (typeof inst.tool === "string" && inst.tool !== "") points.push({ at: `${inst.tool}#tool-execute`, role: "tool" });
        if (typeof inst.domain === "string" && inst.domain !== "") points.push({ at: inst.domain, role: "domain" });
        points.push({ at: inst.owner, role: "persist" });
        out.push({ ...chain, id: `op.${inst.name}`, fact: `op.${inst.name}`, factId: null, points, owner: inst.owner, instances: undefined });
      }
    } else {
      out.push(chain);
    }
  }
  return out;
}

/**
 * 扫链 → [{ chain, kind, hint }]。
 * holes 传 [{ id, duties }]；facts 传 FACTS（用 id 集）；symbols = buildSymbolIndex；edges = buildFileEdges。
 */
export function scanChains({ chains, holes = [], facts = [], chainFacts = [], symbols = new Set(), edges = new Set(), callPoints = new Map(), diEdges = new Set() }) {
  const problems = [];
  const holeById = new Map(holes.map((hole) => [hole.id, hole]));
  const holeIds = new Set(holeById.keys());
  const factIds = new Set(facts.map((fact) => fact.id));
  const fieldFactIds = new Set(chainFacts.map((fact) => fact.id));
  const exists = (at) => holeIds.has(at) || symbols.has(at);
  const expanded = expandChains(chains);

  for (const chain of expanded) {
    const points = Array.isArray(chain.points) ? chain.points : [];
    // no-such-point：每个点都要真实存在。
    for (const point of points) {
      if (!exists(point.at)) problems.push({ chain: chain.id, kind: "no-such-point", hint: `点不存在：${point.at}` });
    }
    // no-owner：owner 恰一个（字段本身只有一个值）且在 points 里；是边界点时 duties 要含 requires。
    if (typeof chain.owner !== "string" || chain.owner === "") {
      problems.push({ chain: chain.id, kind: "no-owner", hint: "owner 缺失" });
    } else {
      if (!points.some((point) => point.at === chain.owner)) problems.push({ chain: chain.id, kind: "no-owner", hint: `owner 不在 points 里：${chain.owner}` });
      const ownerHole = holeById.get(chain.owner);
      if (ownerHole !== undefined && typeof chain.requires === "string" && !ownerHole.duties.includes(chain.requires)) {
        problems.push({ chain: chain.id, kind: "no-owner", hint: `owner 的 duties 缺 ${chain.requires}：${chain.owner}` });
      }
    }
    // broken-link：同文件必须出现对 B 的调用点（B( / obj.B(）；跨文件退化为「有 import/callSite 边或调用点」（方向不限）。
    for (let index = 0; index + 1 < points.length; index += 1) {
      const left = splitPoint(points[index].at);
      const right = splitPoint(points[index + 1].at);
      if (left.file === right.file) {
        const called = (callPoints.get(left.file) ?? new Set()).has(callableSymbol(points[index + 1].at));
        if (called) continue;
        problems.push({ chain: chain.id, kind: "broken-link", hint: `同文件断边：${points[index].at} ⇢ ${points[index + 1].at}（该文件里没有对 ${callableSymbol(points[index + 1].at)} 的调用点）` });
        continue;
      }
      if (edges.has(`${left.file}->${right.file}`) || edges.has(`${right.file}->${left.file}`)) continue;
      // 第三边源（2026-12-12）：DI 组装边（index.js 等组装处的显式实参；工厂模块 → 依赖模块）。
      if (diEdges.has(`${left.file}->${right.file}`) || diEdges.has(`${right.file}->${left.file}`)) continue;
      problems.push({ chain: chain.id, kind: "broken-link", hint: `断边：${points[index].at} ⇢ ${points[index + 1].at}（不同文件且无 import/调用/DI 组装边）` });
    }
    // unknown-fact：值域类 factId 必须能在 FACTS 对上；字段级 factId=null 必须在 CHAIN_FACTS 登记。
    if (chain.factId === null || chain.factId === undefined) {
      if (!fieldFactIds.has(chain.id)) problems.push({ chain: chain.id, kind: "unknown-fact", hint: `字段级事实未在 CHAIN_FACTS 登记：${chain.id}` });
    } else if (!factIds.has(chain.factId)) {
      problems.push({ chain: chain.id, kind: "unknown-fact", hint: `FACTS 里没有这个 factId：${chain.factId}` });
    }
  }

  // multi-owner：同一事实（factId 优先，字段级用链 id）出现两个不同 owner。
  const byFact = new Map();
  for (const chain of expanded) {
    const fact = chain.factId ?? chain.id;
    if (!byFact.has(fact)) byFact.set(fact, new Map());
    const owners = byFact.get(fact);
    owners.set(chain.owner, (owners.get(chain.owner) ?? 0) + 1);
  }
  for (const [fact, owners] of byFact) {
    if (owners.size > 1) problems.push({ chain: fact, kind: "multi-owner", hint: `同一事实有 ${owners.size} 个 owner：${[...owners.keys()].join(" / ")}` });
  }
  return problems;
}

/** 打印前 n 条问题。 */
export function summarizeProblems(problems, n = 10) {
  return problems.slice(0, n).map((problem) => `${problem.chain}: ${problem.kind} —— ${problem.hint}`);
}

/**
 * 事实链窄版反向（2026-12-13 批 3，用户裁定 A）：只对「值域 7 + op 模板 9 实例」判反向。
 *   no-decl     FACTS 的 kind=值域（或 boundary 扫描器推导的 #op-branch 洞）没有链 / CHAIN_FACTS；
 *   no-consumer 链的 factId 不在 FACTS；CHAIN_FACTS 的 op.* 没有洞、字段级条目没有对应链。
 * 不判：词表 / 白名单 / local；字段事实（factId=null）的消费由 scanChains 的 unknown-fact 管。
 *
 * @param {object} input
 * @param {Array} input.chains CHAINS
 * @param {Array} input.chainFacts CHAIN_FACTS
 * @param {Array} input.facts FACTS
 * @param {Array<{id:string}>} input.holes boundary-points 扫描器的 holes（取 #op-branch）
 * @param {string[]} input.valueFactExclusions 已知「值域标签但按词表处理」的 id（EMPTY_CARD_VALUES）
 */
export function chainReverseGaps({ chains = [], chainFacts = [], facts = [], holes = [], valueFactExclusions = [] } = {}) {
  const noDecl = [];
  const noConsumer = [];
  const staleExclusions = [];
  const factIds = new Set(facts.map((fact) => fact.id));
  const kindById = new Map(facts.map((fact) => [fact.id, fact.kind]));
  const excluded = new Set(valueFactExclusions);
  const chainFactIds = new Set(chains.filter((chain) => typeof chain.factId === "string" && chain.factId !== "").map((chain) => chain.factId));
  const chainFactsIds = new Set(chainFacts.map((entry) => entry.id));
  const instanceOps = new Set(
    chains.flatMap((chain) => (Array.isArray(chain.instances) ? chain.instances : []).map((inst) => inst?.name).filter((name) => typeof name === "string" && name !== "")),
  );
  const opNames = [...new Set(
    holes
      .map((hole) => String(hole?.id ?? ""))
      .filter((id) => id.endsWith("#op-branch"))
      .map((id) => id.split("::")[1]?.split("#")[0]?.split("/") ?? [])
      .filter((parts) => parts.length === 2 && parts[0] === "applyOperation")
      .map((parts) => parts[1]),
  )];

  // no-decl：值域事实必须有链（factId 指向 FACTS id）。
  for (const fact of facts) {
    if (fact.kind !== "值域" || excluded.has(fact.id)) continue;
    if (!chainFactIds.has(fact.id)) noDecl.push(`值域事实 ${fact.id} 没有链（CHAINS.factId）`);
  }
  // no-decl：每个 #op-branch 洞必须有 CHAIN_FACTS op.<name> 与 CHAINS 实例。
  for (const op of opNames) {
    if (!chainFactsIds.has(`op.${op}`)) noDecl.push(`op.${op} 没有 CHAIN_FACTS 条目（洞 #op-branch）`);
    if (!instanceOps.has(op)) noDecl.push(`op.${op} 没有链实例（CHAINS.instances）`);
  }

  // no-consumer：声明指向不存在的事实。
  for (const chain of chains) {
    if (typeof chain.factId === "string" && chain.factId !== "" && !factIds.has(chain.factId)) {
      noConsumer.push(`链 ${chain.id} 的 factId 不在 FACTS：${chain.factId}`);
    }
  }
  for (const entry of chainFacts) {
    const id = String(entry?.id ?? "");
    if (id.startsWith("op.")) {
      if (!opNames.includes(id.slice("op.".length))) noConsumer.push(`CHAIN_FACTS ${id} 指向不存在的 op`);
      continue;
    }
    if (!chains.some((chain) => chain.id === id)) noConsumer.push(`CHAIN_FACTS ${id} 没有对应链`);
  }

  // 例外表不许腐烂：仍存在、仍是值域、且仍没有链。
  for (const id of excluded) {
    if (!factIds.has(id)) staleExclusions.push(`例外 ${id} 已不在 FACTS`);
    else if (kindById.get(id) !== "值域") staleExclusions.push(`例外 ${id} 的 kind 已不是值域`);
    else if (chainFactIds.has(id)) staleExclusions.push(`例外 ${id} 已有链，例外应删掉`);
  }

  return { noDecl: [...noDecl].sort(), noConsumer: [...noConsumer].sort(), staleExclusions: [...staleExclusions].sort(), valueFacts: facts.filter((fact) => fact.kind === "值域").map((fact) => fact.id), opNames };
}
