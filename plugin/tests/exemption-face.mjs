// 豁免面（2026-12-13 批4）：一份「索引」，不是第二份数据。
//
// 数据仍留在原处：immunity/exemptions/untested.json 的 entries、immunity/layer-rules.mjs 的 LIB_WRITERS、
// tests/suites/policy-selftest.mjs 的 ATOMIC_WRITERS、免疫/声明表里的 *_EXEMPT、tests/decl/render.mjs 的派生证据例外……
// 这张表只登记三件事：① 哪份豁免（file + exportName 或 JSON field）；② target/stale 语义；
// ③ 校验器是谁（纯函数：注入实况后返回问题清单，自己不 exit）。
//
// 递归的停点（别只钉一层）：
//   豁免 → EXEMPTION_REGISTRY（这张表登记它）→ DECLARED_SURFACE + tests/tables-scan.mjs（这张表
//   自己也是表，必须被"新表登记"扫描看见）→ 套件 canary（每条 checker 一条合成红证）→
//   suite-names（跑它的套件必须登记）→ gate（根：不自指，它只管"跑没跑"）。
//   本条链写在这里而不是只写进报告：读到这份文件的人先看到"谁钉谁"。
//
// 为什么要有它：每条豁免各自 ad-hoc 补断言时，「能钉住」本身没人钉——一份新豁免可以不带任何校验
// 就落地，而没人会发现。tests/exemption-scan.mjs 的 meta-scan 用这张表与活树对账：
//   ① 活树里的豁免形态必须都登记（新 *_EXEMPT / JSON 的 extern|exempt|untested 未登记 → 红）；
//   ② registry 自己的目标必须存在（file/符号/JSON 字段；registry 也会腐烂）；
//   ③ 条目 shape 合法（pinned 必须有 checker，字段闭合——不许 skip/exempt/trusted 这类自我豁免）；
//   ④ 每个 pinned checker 本轮必须被实际调用过（登记了不跑 → 红，见 callChecker/checkerUsage）。
//
// status 的含义：
//   pinned  = 校验器已迁到这里（checker 非空），由套件/covers-gap 在实况上调用；
//   pending = 判据还留在原套件（或还没钉），registry 只做登记与提醒——第二轮再迁 checker。
import { libWriterDrift, libWriterEntries } from "../immunity/layer-rules.mjs";
import { EXEMPTION_REGISTRY as EXEMPTION_DATA } from "../immunity/registry/exemption-registry.mjs";

const ATOMIC_IMPORT_RE = /from\s+["'][^"']*\/atomic\.mjs["']/;

/** 条目 id：source 形态 file::NAME，JSON 形态 file#field。 */
export const exemptionId = (entry) =>
  typeof entry?.field === "string" && entry.field !== "" ? `${entry.file}#${entry.field}` : `${entry.file}::${entry.exportName}`;

/** 共享判据①：why/reason 非空（每条豁免都查）。 */
export function whyProblems(items, idOf) {
  const issues = [];
  for (const item of Array.isArray(items) ? items : []) {
    const why = String(item?.why ?? item?.reason ?? "");
    if (why.trim() === "") issues.push(`${idOf(item)}：缺 why/reason——写清「这条豁免凭什么成立」，不是「允许它」`);
  }
  return issues;
}

/** 共享判据②：目标存在（no-live）。exists 由调用方注入。 */
export function targetProblems(items, exists, idOf, fileOf) {
  const issues = [];
  for (const item of Array.isArray(items) ? items : []) {
    const file = fileOf(item);
    if (typeof exists !== "function" || !exists(file)) issues.push(`${idOf(item)}：目标不存在（${file}）——豁免指向空气：恢复目标或删条目`);
  }
  return issues;
}

/** 共享判据③：无过期（stale）。isUsed(item) === false 表示这条豁免已不再被使用。 */
export function staleProblems(items, isUsed, idOf) {
  const issues = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (typeof isUsed === "function" && isUsed(item) === false) issues.push(`${idOf(item)}：已不被使用——过期登记，删掉（别再挡路）`);
  }
  return issues;
}

/** 共享判据④：条数上限（cap）。返回空数组表示没超。 */
export function capProblems(items, cap, label = "豁免") {
  const count = Array.isArray(items) ? items.length : 0;
  if (cap === null || cap === undefined) return [];
  return count > cap ? [`${label} ${count} 条 > 上限 ${cap}`] : [];
}

/**
 * 通用条目校验（2026-12-13 批4b）：why 非空 + 目标文件存在（no-live）+ 可选必填键。
 * 用于 CJK/COMPUTED/REVISION 这类"文件/字面量级"豁免：它们"仍在用"由各自块里的扫描器判，
 * 这里只钉条目本身不腐烂（why 与目标）。
 */
export function checkWhyTargets({ entries, exists, whyKey = "why", fileKey = "file", requiredKeys = [] } = {}) {
  const issues = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const file = String(entry?.[fileKey] ?? "");
    const why = String(entry?.[whyKey] ?? "");
    if (file === "") {
      issues.push("有条目缺 file");
      continue;
    }
    if (why.trim() === "") issues.push(`${file}：缺 why——写清这条豁免凭什么成立`);
    if (typeof exists !== "function" || !exists(file)) issues.push(`${file}：目标不存在——恢复文件或删条目`);
    for (const key of requiredKeys) {
      if (typeof entry?.[key] !== "string" || String(entry[key]).trim() === "") issues.push(`${file}：缺 ${key}`);
    }
  }
  return issues;
}

/** untested 登记校验（immunity/exemptions/untested.json 的 entries）：why 非空 + 文件存在 + kind 三档。
 *  过期（已被 covers/spawn 收走）由 covers-gap --strict 判，这里不重复。 */
export const untestedKinds = Object.freeze(["product", "immunity", "data"]);
export function checkUntestedEntries({ entries, exists } = {}) {
  const issues = [...checkWhyTargets({ entries, exists })];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const file = String(entry?.file ?? "");
    if (file === "") continue;
    if (!untestedKinds.includes(String(entry?.kind ?? ""))) {
      issues.push(`${file}：kind 必须是 ${untestedKinds.join("|")}（实得 ${JSON.stringify(entry?.kind ?? null)}）——按生产代码/免疫 CLI 胶水/数据词表各归一类`);
    }
  }
  return issues;
}

/** ZCE 校验：每条 id 是 FACTS 里的 fact、why 非空、≤2 条。
 *  "现在仍零消费"由 policy 的账面断言判（facts-scan 的 consumers），这里不重复扫描。 */
export function checkZeroConsumerExempt({ entries, facts = [], limit = 2 } = {}) {
  const issues = [];
  const ids = new Set((Array.isArray(facts) ? facts : []).map((fact) => String(fact?.id ?? "")));
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = String(entry?.id ?? "");
    if (id === "") {
      issues.push("豁免条目缺 id");
      continue;
    }
    if (String(entry?.why ?? "").trim() === "") issues.push(`${id}：缺 why（为什么它只能被验证面消费）`);
    if (!ids.has(id)) issues.push(`${id}：指向不存在的 fact（FACTS 里没有）`);
  }
  return [...issues, ...capProblems(entries, limit, "零消费豁免")];
}

/** HOST_CTX 两表：白名单（文件字符串）存在 + 夹具豁免（{file,why}）why 非空且文件存在。 */
export function checkHostCtxLists({ whitelist = [], exempt = [], exists } = {}) {
  const issues = [];
  for (const file of Array.isArray(whitelist) ? whitelist : []) {
    if (typeof exists !== "function" || !exists(String(file))) issues.push(`${file}：白名单里的文件不存在`);
  }
  return [...issues, ...checkWhyTargets({ entries: exempt, exists })];
}

/**
 * 渲染面派生证据例外（批6c）：标 excluded 的文件里出现渲染证据词时，若确属"不进模型可见面"，
 * 在 tests/decl/render.mjs 的 DERIVED_EVIDENCE_EXCEPTIONS 里登记 why。checker 钉两件事：
 * 例外仍在数据里、目标文件里仍能看到那个证据点（看不到 = 例外过期，删掉）。
 */
function renderDerivedProblems({ file, evidence, exceptions, exists, sources }) {
  const issues = [];
  const entry = (Array.isArray(exceptions) ? exceptions : []).find((item) => item.file === file);
  if (entry === undefined) issues.push(`${file}：DERIVED_EVIDENCE_EXCEPTIONS 里没有这条例外——补回例外（并写 why）或删豁免`);
  else if (String(entry.why ?? "").trim() === "") issues.push(`${file}：例外缺 why——写清为什么它的证据词不进模型可见面`);
  if (typeof exists !== "function" || !exists(file)) issues.push(`${file}：目标不存在——恢复文件或删例外`);
  const source = typeof sources === "function" ? String(sources(file) ?? "") : "";
  if (source !== "" && !source.includes(evidence)) issues.push(`${file}：源码里已看不到证据点 ${evidence}——例外过期（扫描不再误报），删掉`);
  return issues;
}

export function checkRenderDiaryFlat({ exceptions, exists, sources } = {}) {
  return renderDerivedProblems({ file: "diary.mjs", evidence: "flat(", exceptions, exists, sources });
}
export function checkRenderIndexStatusText({ exceptions, exists, sources } = {}) {
  return renderDerivedProblems({ file: "index.js", evidence: "statusText(", exceptions, exists, sources });
}

/** 代码面排除表（批6c）：文件存在 + 已在 DECLARED_SURFACE 登记为表 + why 非空。 */
export function checkCodeFaceExclusion({ entries, exists, declaredOwners } = {}) {
  const issues = [];
  const owners = declaredOwners instanceof Set ? declaredOwners : new Set(Array.isArray(declaredOwners) ? declaredOwners : []);
  for (const entry of Array.isArray(entries) ? entries : []) {
    const file = String(entry?.file ?? "");
    const symbol = String(entry?.symbol ?? "");
    if (file === "") {
      issues.push("排除表条目缺 file");
      continue;
    }
    if (String(entry?.why ?? "").trim() === "") issues.push(`${file}：缺 why——写清为什么它不是生产代码`);
    if (typeof exists !== "function" || !exists(file)) issues.push(`${file}：文件不存在——恢复文件或删排除`);
    if (symbol === "" || !owners.has(`${file}::${symbol}`)) {
      issues.push(`${file}：没有在 DECLARED_SURFACE 登记为表（${file}::${symbol || "?"}）——先登记表，再做代码面排除`);
    }
  }
  return issues;
}

/** claims-lock 的 exempt 校验：reason 非空 + 原句仍在源码里（防发霉）。
 *  status:"pending" 的条目 = 已知债（本批只留 graph-check 一条），允许存在但仍要求 reason/原句。 */
export function checkClaimsExempt({ entries, textOf } = {}) {
  const issues = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const file = String(entry?.file ?? "");
    const quote = String(entry?.quote ?? "");
    const reason = String(entry?.reason ?? "");
    if (file === "") {
      issues.push("exempt 有条目缺 file");
      continue;
    }
    if (quote === "") issues.push(`${file}：exempt 缺 quote（没有原句就无法防发霉）`);
    if (reason.trim() === "") issues.push(`${file}：exempt 缺 reason——写清它属于对象同一性/过去时哪一类`);
    const text = typeof textOf === "function" ? String(textOf(file) ?? "") : "";
    if (quote !== "" && !text.includes(quote)) issues.push(`${file}：原句已不在源码里（「${quote}」）——豁免发霉，删条目或改回原句`);
  }
  return issues;
}

/**
 * LIB_WRITERS 校验器：条目文件存在（no-live）、文件里确实还有写盘调用（无过期）、每条有 why；
 * cap 固定 1（"只准减少"：再加一个 lib 写者必须显式改上限，不能悄悄加）。
 * 三向判据在 immunity/layer-rules.mjs::libWriterDrift（数据与机制同处）；这里只把问题翻成人话。
 */
export function checkLibWriters({ entries = libWriterEntries(), sources, exists } = {}) {
  const drift = libWriterDrift({ entries, sources, exists });
  return [
    ...drift.noLive.map((file) => `${file}：目标不存在或没有源码（no-live）——文件改名/删除后同步删条目`),
    ...drift.unused.map((file) => `${file}：条目已不被使用（文件里没有写盘调用）——过期登记，删掉`),
    ...drift.noWhy.map((file) => `${file}：缺 why——在 immunity/layer-rules.mjs 的 LIB_WRITER_WHY 里写清它在实现哪个唯一写路径`),
    ...capProblems(entries, 1, "lib 写盘冻结名单"),
  ];
}

/**
 * ATOMIC_WRITERS 两向对账（纯函数，套件与自检共用）：
 *   noLive  条目文件不在盘上（登记了不存在的写者）；
 *   unused  条目文件已不再 import lib/atomic.mjs（它不该再算原子写消费者，条目该删）。
 * 白名单本身是"默认拒绝"：表外出现 import 一律红（lib/policy-scan.mjs::checkAtomicWriters）；
 * 这里补的是"条目腐烂"。sources 由调用方给（套件传剥过注释的源码）。
 */
export function atomicWriterDrift({ entries, sources, exists } = {}) {
  const noLive = [];
  const unused = [];
  const byFile = new Map(
    (Array.isArray(sources) ? sources : []).map((item) => [item.rel ?? item.file, String(item.src ?? item.source ?? "")]),
  );
  for (const rel of Array.isArray(entries) ? entries : []) {
    const file = String(rel ?? "");
    if (file === "") {
      noLive.push("（空条目）");
      continue;
    }
    if (typeof exists !== "function" || !exists(file)) {
      noLive.push(file);
      continue;
    }
    const source = byFile.get(file);
    if (source === undefined || !ATOMIC_IMPORT_RE.test(source)) unused.push(file);
  }
  return { noLive, unused };
}

/** ATOMIC_WRITERS 校验器：把 drift 翻成人话（目标存在 / 无过期）。 */
export function checkAtomicWriterEntries({ entries, sources, exists } = {}) {
  const drift = atomicWriterDrift({ entries, sources, exists });
  return [
    ...drift.noLive.map((file) => `${file}：目标不存在（no-live）——文件改名/删除后同步改 ATOMIC_WRITERS`),
    ...drift.unused.map((file) => `${file}：已不再 import lib/atomic.mjs——过期登记，删条目（仍写盘但改走 replaceText 之类也不算原子写消费者）`),
  ];
}

/** registry 条目允许出现的字段（闭合；不许 skip/exempt/trusted 这类自我豁免混进来）。 */
export const registryKeys = Object.freeze(["id", "file", "exportName", "field", "why", "target", "stale", "status", "checker"]);

/** registry 条目形状：id/file/why 非空；exportName 或 field 至少一个；target/stale/status 闭合；
 *  pinned 必须有 checker；不允许 REGISTRY_KEYS 之外的字段。 */
export function registryShapeProblems(entry) {
  const problems = [];
  const id = String(entry?.id ?? "?");
  if (typeof entry?.id !== "string" || entry.id.trim() === "") problems.push("registry 有条目缺 id");
  if (typeof entry?.file !== "string" || entry.file.trim() === "") problems.push(`${id}：缺 file`);
  const hasName = typeof entry?.exportName === "string" && entry.exportName !== "";
  const hasField = typeof entry?.field === "string" && entry.field !== "";
  if (!hasName && !hasField) problems.push(`${id}：缺 exportName 或 field（这项豁免在哪个符号/字段上）`);
  if (typeof entry?.why !== "string" || entry.why.trim() === "") problems.push(`${id}：缺 why（这条豁免凭什么成立）`);
  if (entry?.target !== "exists" && entry?.target !== "none") problems.push(`${id}：target 只能是 exists/none`);
  if (entry?.stale !== "function" && entry?.stale !== "none") problems.push(`${id}：stale 只能是 function/none`);
  if (entry?.status !== "pinned" && entry?.status !== "pending") problems.push(`${id}：status 只能是 pinned/pending`);
  if (entry?.status === "pinned" && typeof entry?.checker !== "function") {
    problems.push(`${id}：pinned 条目必须有 checker（否则"钉住"只是一个名字）`);
  }
  for (const key of Object.keys(entry ?? {})) {
    if (!registryKeys.includes(key)) {
      problems.push(`${id}：不允许的字段 ${key}——shape 只收 ${registryKeys.join("/")}；不许用 skip/exempt/trusted 让自己跳过校验`);
    }
  }
  return problems;
}

// 本轮 checker 的实际调用记录（"checker 不许空转"）：套件通过 callChecker 调用，
// meta-scan 断言每个 pinned checker 都真的跑过。跨进程（covers-gap）不共享这份记录，
// 所以那份由 covers-gap 自己的 --strict 负责。
const CALLED_CHECKERS = new Set();
export function callChecker(entry, ctx) {
  if (typeof entry?.checker !== "function") return [];
  CALLED_CHECKERS.add(entry.id);
  return entry.checker(ctx);
}
const checkerByName = {
  checkUntestedEntries,
  checkLibWriters,
  checkAtomicWriterEntries,
  checkZeroConsumerExempt,
  checkWhyTargets,
  checkHostCtxLists,
  checkClaimsExempt,
  checkRenderDiaryFlat,
  checkRenderIndexStatusText,
  checkCodeFaceExclusion,
};

/** 数据在 immunity/registry/exemption-registry.mjs（L2）；这里把 checker 字符串解析成函数。
 *  导出保持 EXEMPTION_REGISTRY 形态（S19 等读者不变），但数据只有一份。 */
export const EXEMPTION_REGISTRY = EXEMPTION_DATA.map((entry) => ({
  ...entry,
  checker: typeof entry.checker === "string" ? checkerByName[entry.checker] ?? null : entry.checker,
}));

export function checkerUsage() {
  return [...CALLED_CHECKERS].sort();
}

