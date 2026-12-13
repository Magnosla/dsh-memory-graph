// 调用策略扫描（2026-12-12，只读纯函数）：把调用表 L2 的「导入后被调用」边与同文件能力边，
// 投影到 immunity/tables/call-policy.mjs 声明的 providers 上，输出三类缺口。
//
// 结构：checkCallPolicy({ files, policy }) → { edges, noDecl, noLive, ambiguous, covered, deadCallers, missingProviders }
//   files: [{ file, source }]（运行期层）
//   edges: [{ caller, callee, line }]（caller=文件，callee=file::symbol）
//   noDecl: 边命中某策略 providers，但 caller 不在该策略 allowedCallers → 未声明
//   noLive: 策略一条实际边都没匹配到 → 死规则
//   ambiguous: 同一实际边被 ≥2 条策略同时匹配 → 多对多
//   deadCallers（2026-12-13，双向缺口批 2）：allowedCallers 里点名的 caller 没有任何实际边 → 白名单腐烂
//   missingProviders（同上）：providers 里点名的 文件::符号 在扫描面里不存在 → 声明指向空处
import { sanitize } from "../lib/policy-scan.mjs";
import { scanCalls } from "./calls-scan.mjs";

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** provider 是否在源码里真的定义（function/const/let/var/class）。 */
export function providerDefined(source, symbol) {
  const code = sanitize(String(source ?? ""));
  return new RegExp(
    `(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var|class)\\s+${escapeRe(symbol)}\\b`,
  ).test(code);
}

/** 运行期文件里的 import source 解析成树内相对路径；node: 内建与解析不到的返回 null。 */
function resolveSource(importer, source) {
  if (typeof source !== "string" || !source.startsWith(".")) return null;
  const base = importer.split("/").slice(0, -1);
  const parts = [...base, ...source.split("/")];
  const out = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** caller 是否在 allowedCallers 里（唯一通配：`dir/*` 前缀）。 */
export function callerAllowed(patterns, caller) {
  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.endsWith("/*")) return caller.startsWith(pattern.slice(0, -1));
    return caller === pattern;
  });
}

/** 同文件里的调用点（排除定义行与注释/字符串）。 */
function sameFileCalls(source, symbol) {
  const code = sanitize(String(source ?? ""));
  const re = new RegExp(`(?<![\\w$.])${escapeRe(symbol)}\\s*\\(`, "g");
  const lines = [];
  let match;
  while ((match = re.exec(code)) !== null) {
    const before = code.slice(0, match.index).match(/([A-Za-z_$][\w$]*)\s*$/);
    if (before !== null && before[1] === "function") continue;
    lines.push(code.slice(0, match.index).split("\n").length);
  }
  return lines;
}

export function checkCallPolicy({ files, policy }) {
  const list = Array.isArray(files) ? files : [];
  const rules = Array.isArray(policy) ? policy : [];
  const providers = new Map();
  for (const rule of rules) {
    for (const provider of rule.providers ?? []) {
      if (!providers.has(provider)) providers.set(provider, []);
      providers.get(provider).push(rule);
    }
  }

  const edges = new Map();
  const add = (caller, callee, line) => {
    const key = `${caller}→${callee}`;
    if (!edges.has(key)) edges.set(key, { caller, callee, line });
  };

  const scanned = scanCalls({ files: list });
  for (const site of scanned.callSites) {
    if (site.kind !== "call") continue;
    const resolved = resolveSource(site.importer, site.source);
    if (resolved === null) continue;
    const callee = `${resolved}::${site.imported}`;
    if (!providers.has(callee)) continue;
    add(site.importer, callee, site.line);
  }

  // 同文件能力边：provider 在自己的文件里被调用（如 paths 内部用 resolveDataRoot）。
  for (const { file, source } of list) {
    for (const callee of providers.keys()) {
      const [providerFile, symbol] = callee.split("::");
      if (providerFile !== file) continue;
      const defined = new RegExp(`(?:export\\s+)?(?:function|const)\\s+${escapeRe(symbol)}\\b`).test(sanitize(String(source ?? "")));
      if (!defined) continue;
      for (const line of sameFileCalls(source, symbol)) add(file, callee, line);
    }
  }

  const noDecl = [];
  const ambiguous = [];
  const covered = [];
  for (const edge of edges.values()) {
    const rulesForEdge = providers.get(edge.callee) ?? [];
    const matched = rulesForEdge.filter((rule) => callerAllowed(rule.allowedCallers ?? [], edge.caller));
    if (matched.length === 0) noDecl.push({ ...edge, policies: rulesForEdge.map((rule) => rule.id) });
    else if (matched.length > 1) ambiguous.push({ ...edge, policies: matched.map((rule) => rule.id) });
    else covered.push({ ...edge, policy: matched[0].id });
  }
  const used = new Set(covered.map((edge) => edge.policy));
  const noLive = rules.filter((rule) => !used.has(rule.id)).map((rule) => rule.id);

  // no-consumer①：allowedCallers 里的名字必须对应至少一条该策略的实际边（"*" 通配除外）。
  // 只做字符串匹配时，caller 改名/删除后只要规则还有别的真实 caller，死白名单条目会静默存活。
  const deadCallers = [];
  for (const rule of rules) {
    const liveEdges = covered.filter((edge) => edge.policy === rule.id);
    for (const pattern of rule.allowedCallers ?? []) {
      if (pattern === "*") continue;
      if (!liveEdges.some((edge) => callerAllowed([pattern], edge.caller))) {
        deadCallers.push({ policy: rule.id, pattern });
      }
    }
  }

  // no-consumer②：providers 点名的 文件::符号 必须在扫描面里真的定义（文件不在面里也算缺）。
  const sourceByFile = new Map(list.map((item) => [item.file, String(item.source ?? "")]));
  const missingProviders = [];
  for (const rule of rules) {
    for (const provider of rule.providers ?? []) {
      const [providerFile, symbol] = String(provider).split("::");
      if (!sourceByFile.has(providerFile) || !providerDefined(sourceByFile.get(providerFile), symbol)) {
        missingProviders.push({ policy: rule.id, provider });
      }
    }
  }

  return {
    edges: [...edges.values()],
    noDecl,
    noLive,
    ambiguous,
    covered,
    deadCallers,
    missingProviders,
  };
}

export function formatPolicyGaps(report) {
  const lines = [];
  for (const gap of report.noDecl) lines.push(`no-decl：${gap.caller} → ${gap.callee}（策略 ${gap.policies.join("、")} 都不允许该 caller）`);
  for (const id of report.noLive) lines.push(`no-live：策略 ${id} 没有匹配到任何实际能力边`);
  for (const gap of report.ambiguous) lines.push(`ambiguous：${gap.caller} → ${gap.callee} 同时被 ${gap.policies.join("、")} 匹配`);
  for (const gap of report.deadCallers ?? []) lines.push(`no-consumer：策略 ${gap.policy} 的 allowedCaller ${gap.pattern} 没有任何实际边`);
  for (const gap of report.missingProviders ?? []) lines.push(`no-consumer：策略 ${gap.policy} 的 provider ${gap.provider} 在源码里不存在`);
  return lines;
}
