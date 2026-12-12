// 结构守卫：导入白名单、schema 形状、空参数必报错、头注释依赖对账。
// 这三条以前只在手册 §3 的散文里；现在由测试盯着，谁回退谁红。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { check, errorHint, freshRoot, PLUGIN } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { headerDependencyClaims, isAllowedImport, sanitize } from "../../lib/policy-scan.mjs";
import { GATED_DIRS, RUNTIME_DIRS, libWriteProblems } from "../../lib/layers.mjs";
import { createLedger } from "../../organs/ledger.mjs";
import { isManualLinkType, isLinkType, isSupersedes, linkRank, linkTypes } from "../../lib/links.mjs";
import { canarySha } from "../../lib/state-read.mjs";
import { correctableKinds, kindLabel, kindOfLabel, protocolLabels } from "../../lib/confirm.mjs";
import { expectedToolNames, toolFaceNames } from "../../lib/tool-face.mjs";
import { isShellToolName, shellToolNames } from "../../lib/shell-tools.mjs";
import { isNodeKind, isStatus, nodeKinds } from "../../lib/node-tables.mjs";
import { fieldNames, fieldWeight } from "../../lib/text.mjs";
import { docNames, externalDocNames, isDocName, isExternalDocName } from "../../lib/doc-refs.mjs";
import { hostGatedNames } from "../../lib/recall-gate.mjs";
import { DEFAULT_RULES, fallbackRules, rulesWithOverrides } from "../../lib/turn-kind.mjs";
import { createAreas } from "../../organs/areas.mjs";
import { checkContracts, workspaceRootViolations } from "../contracts-check.mjs";
import { callSiteProblems } from "../../lib/call-sites.mjs";
import { AUTHORITIES, KINDS, OUTPUTS, SHAPES } from "../../lib/contracts.mjs";
import { SMOKES } from "../contract-smoke.mjs";
import { profilePatchPath } from "../../lib/paths.mjs";
import { createBackupGuard, NEEDS } from "../../lib/backup-guard.mjs";
import { NEEDS as WRITE_NEEDS } from "../../lib/write-guard.mjs";
import { NEEDS as DOC_NEEDS } from "../../lib/doc-guard.mjs";
import { NEEDS as CHANGELOG_NEEDS } from "../../lib/changelog-guard.mjs";
import { NEEDS as DOCS_NEEDS } from "../../lib/docs-backup.mjs";
import { scanCalls } from "../calls-scan.mjs";
import { HOST_CONTRACTS } from "../../immunity/tables/host-contracts.mjs";

// covers-gap 不认 "*"（2026-12-04 已核），新文件必须点名——否则"全树静态检查"只是没分类。
export const covers = ["*", "lib/contracts.mjs", "lib/scope.mjs", "lib/call-sites.mjs", "immunity/tables/host-contracts.mjs", "lib/policy-scan.mjs", "tools/read.mjs", "domains/intake.mjs", "lib/layers.mjs", "tools/search.mjs", "organs/usage.mjs", "lib/graph-check.mjs", "lib/paths.mjs", "lib/guard-path.mjs"];

function walk(dir, prefix) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, rel) : [rel];
  });
}

function productionFiles() {
  const files = readdirSync(PLUGIN)
    .filter((name) => /\.(mjs|js)$/.test(name))
    .map((name) => join(PLUGIN, name));
  // 目录清单只从 LAYERS 读：手写清单漏过 domains（2026-11-22 审计发现），扫描面缺一层等于守卫没管它。
  for (const dir of GATED_DIRS) {
    const base = join(PLUGIN, dir);
    for (const rel of walk(base, "")) if (rel.endsWith(".mjs")) files.push(join(base, rel));
  }
  return files;
}

// 声明锁（2026-12-10 判据 2）：注释里「A 与 B 必须一致 / 共用这一份」式承诺，
// 必须指出成对断言（测试名 + 套件，或 mutate-check 的变异用例）；指不出就改注释。
// 收的是「两个东西必须一样」的承诺；对象同一性（同一份文件/字节/记录）与过去时缺陷回顾
// 不算承诺，逐条登记在 tests/claims-lock.json 的 exempt 里并写理由。
const PROMISE_RE =
  /共用这一份|共用同一份|共用一份|同一份|两处口径|口径若分家|口径一致|必须同源|必须一致|必须用同一份|必须来自同一份|别再各写|同源/;

function promiseComments(entries) {
  const hits = [];
  for (const { rel, src } of entries) {
    String(src)
      .split("\n")
      .forEach((raw, index) => {
        const match = PROMISE_RE.exec(raw);
        if (match === null) return;
        const before = raw.slice(0, match.index);
        const inComment = before.includes("//") || /^\s*\*/.test(raw) || before.includes("/*");
        if (!inComment) return;
        hits.push({ file: rel, line: index + 1, text: raw.trim() });
      });
  }
  return hits;
}

/** 没被 claims/exempt 接住的承诺注释。表按「同一文件 + 该行含登记的原句」匹配。 */
const uncoveredClaims = (hits, entries) =>
  hits.filter(
    (hit) =>
      !entries.some(
        (entry) => String(entry?.file ?? "") === hit.file && hit.text.includes(String(entry?.quote ?? "")),
      ),
  );

function claimShapeProblems(lock) {
  if (lock === null || typeof lock !== "object" || Array.isArray(lock)) return ["声明锁表不是对象"];
  const problems = [];
  for (const [kind, list] of [
    ["claims", lock.claims],
    ["exempt", lock.exempt],
  ]) {
    if (!Array.isArray(list)) {
      problems.push(`缺 ${kind} 数组`);
      continue;
    }
    for (const entry of list) {
      const where = `${kind}: ${entry?.file ?? "?"}`;
      if (typeof entry?.file !== "string" || entry.file === "") problems.push(`${where} 缺 file`);
      if (typeof entry?.quote !== "string" || entry.quote === "") problems.push(`${where} 缺 quote`);
      if (kind === "claims" && (!Array.isArray(entry?.asserts) || entry.asserts.length === 0)) {
        problems.push(`${where} 缺 asserts`);
      }
      if (kind === "exempt" && (typeof entry?.reason !== "string" || entry.reason.trim() === "")) {
        problems.push(`${where} 缺 reason`);
      }
      for (const assert of Array.isArray(entry?.asserts) ? entry.asserts : []) {
        const byMutation = typeof assert?.mutation === "string" && assert.mutation !== "";
        const byTest =
          typeof assert?.suite === "string" &&
          assert.suite !== "" &&
          typeof assert?.name === "string" &&
          assert.name !== "";
        if (!byMutation && !byTest) problems.push(`${where} 的断言项形状不对：要 {suite,name} 或 {mutation}`);
      }
    }
  }
  return problems;
}

const importSpecs = (source) =>
  [...source.replace(/\/\/.*$/gm, "").matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map(
    (m) => m[1],
  );

// all-text 扫描的共用口径：先剥注释（注释里的旧写法/数字不算生产代码），再按词边界找数字。
// 2026-12-05：改用 policy-scan 的词法状态机——原先的 `/*…*/` 正则会把行注释里的 `/*`
// （index.js 的 "@deepseek-ai/*"）当成块注释开头，把后面几十行整段抹掉，M532 因此永远打不中。
const withoutComments = (source) => sanitize(source, { keepStrings: true, keepRegex: true });
// 只认代码标识符：剥注释 + 空白化字符串/正则。声明表（如 immunity/tables/facts.mjs）在字符串里
// 写 owner 名字是「登记」，不是消费/重写；只有代码里 import 或重写同名表才算第二处。
const codeOnly = (source) => sanitize(source);
const bareNumberIn = (source, number) =>
  new RegExp(`(?<![\\w.$])${number}(?![\\w.])`).test(withoutComments(source));

// 五个高频裸文件名（2026-12-10 收口）：路径与名字都从 lib/paths.mjs 的能力函数拿。
// 扫的是**剥掉注释后的字符串字面量**：正文里提到 graph.json 是解释（注释是资产，不算生产代码），
// 但 `join(root, "graph.json")`、文件清单里的 `"index.js"` 这类写法一个都不留——否则换个文件名
// 仍要逐处追，而最贵的一处是把「插件自己的 package.json」与「profile 的」混成同一棵树。
// 判据只有一条：这些字面量只许出现在 lib/paths.mjs（唯一出处），豁免 0 条。
const BARE_FILE_NAMES = ["变更记录.md", "package.json", "index.js", "client.js", "graph.json"];
const BARE_FILE_RE = new RegExp(
  `^(?:\\./)?(?:.*[/\\\\])?(?:${BARE_FILE_NAMES.map((name) => name.replace(/\./g, "\\.")).join("|")})(?:\\.bak)?$`,
);
const bareFileHits = (entries) => {
  const hits = [];
  for (const { rel, src } of entries) {
    if (rel === "lib/paths.mjs") continue;
    withoutComments(String(src))
      .split("\n")
      .forEach((line, index) => {
        for (const match of line.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
          if (BARE_FILE_RE.test(match[2])) hits.push(`${rel}:${index + 1} ${match[2]}`);
        }
      });
  }
  return hits;
};

// 头注释「依赖：」行的解析已收进 lib/policy-scan.mjs 的 headerDependencyClaims（规则集中一处、可被变异钉住）。

// 判据只认「名字在目标器官真实返回的面里」。扫源码文本会让状态值冒充方法名：
// intake 的 `archived` 在源码里出现 3 次（都是 status 字符串），恰好是这次误判的来源。
function depProblems(claims, surfaces) {
  const organ = [];
  const lib = [];
  for (const { file, target, names } of claims) {
    if (surfaces[target] !== undefined) {
      const keys = new Set(Object.keys(surfaces[target]));
      for (const name of names) if (!keys.has(name)) organ.push(`${file}: ${target}.${name} 不在实际接口上`);
      continue;
    }
    if (!target.startsWith("lib/")) continue; // node:*、注入端口、层目录名：判不了，不判
    // 两种写法并存：`lib/model`（入口）与 `lib/diary-write.mjs`（带后缀）；补 .mjs 前先归一，
    // 否则会去找 lib/diary-write.mjs.mjs（2026-12-01 首跑即撞上）。
    const path = join(PLUGIN, `${target.replace(/\.mjs$/, "")}.mjs`);
    if (!existsSync(path)) {
      lib.push(`${file}: ${target}.mjs 不存在`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    for (const name of names) if (!text.includes(name)) lib.push(`${file}: ${target}.mjs 里没有 ${name}`);
  }
  return { organ, lib };
}

let runtimeSources = null;
let runtimeSpreadSources = null;
let callsRuntimeSources = null;
let prodCode = null;
let hostRefsOf = null;
let prologueReady = false;

async function prologue() {
  if (prologueReady) return;
  prologueReady = true;
  prodCode = (rel) => withoutComments(readFileSync(join(PLUGIN, rel), "utf8"));
  hostRefsOf = (src) => [...String(src).matchAll(/host-contracts\.mjs#HC-(\d+)/g)].map((match) => `HC-${match[1]}`);
}

function ensureRuntimeSources() {
  if (runtimeSources !== null) return;
  runtimeSources = RUNTIME_DIRS.flatMap((dir) => {
    const base = join(PLUGIN, dir);
    if (!existsSync(base)) return [];
    return walk(base, "")
      .filter((rel) => rel.endsWith(".mjs"))
      .map((rel) => ({ rel: `${dir}/${rel}`, src: readFileSync(join(base, rel), "utf8") }));
  });
}

function ensureSpreadSources() {
  ensureRuntimeSources();
  if (runtimeSpreadSources !== null) return;
  runtimeSpreadSources = [
    ...runtimeSources,
    { rel: "index.js", src: readFileSync(join(PLUGIN, "index.js"), "utf8") },
  ];
}

function ensureCallsSources() {
  if (callsRuntimeSources !== null) return;
  callsRuntimeSources = [
    ...RUNTIME_DIRS.flatMap((dir) => {
      const base = join(PLUGIN, dir);
      return walk(base, "")
        .filter((rel) => rel.endsWith(".mjs"))
        .map((rel) => ({ rel: `${dir}/${rel}`, src: readFileSync(join(base, rel), "utf8") }));
    }),
    ...readdirSync(PLUGIN)
      .filter((name) => /\.(mjs|js)$/.test(name))
      .map((name) => ({ rel: name, src: readFileSync(join(PLUGIN, name), "utf8") })),
  ];
}

async function block_S1_imports() {
  const offenders = productionFiles().flatMap((file) =>
    importSpecs(readFileSync(file, "utf8"))
      .filter((spec) => !isAllowedImport(spec))
      .map((spec) => `${file}: ${spec}`),
  );
  check("生产代码只 import node: 与相对路径", offenders.length === 0, offenders.slice(0, 5).join("；"));
  check(
    "导入白名单能抓住裸包名",
    importSpecs('import "left-pad";').filter((spec) => !isAllowedImport(spec)).length === 1,
    "",
  );

}

async function block_S2_immunity() {
  // ===== 2026-12-12（批 C11）：运行期层不得 import 验证工作台（immunity/）=====
  // 判据：RUNTIME_DIRS（lib/domains/organs/tools/wire，从 LAYERS 派生，不另抄清单）下每个源文件，
  // 剥注释后解析「相对 import 的目标」；目标落在 immunity/ 即红——运行时只许 import lib。
  // 豁免 0：验证工作台只进 CLI（gate/check-injection）与测试；运行期拿到的只能是 lib 的能力。
  const immunityImports = (entries) =>
    entries.flatMap(({ rel, src }) => {
      const dir = posix.dirname(rel);
      return importSpecs(withoutComments(String(src)))
        .filter((spec) => spec.startsWith("."))
        .map((spec) => ({ spec, target: posix.normalize(posix.join(dir, spec)) }))
        .filter(({ target }) => target === "immunity" || target.startsWith("immunity/"))
        .map(({ spec }) => `${rel} → ${spec}`);
    });
  ensureRuntimeSources();
  const runtimeImmunityHits = immunityImports(runtimeSources);
  check(
    "运行期层不 import immunity（验证工作台只进 CLI/测试）",
    runtimeImmunityHits.length === 0,
    runtimeImmunityHits.slice(0, 5).join("；"),
  );
  // 判据自身要能红：合成两行运行期 import 必须命中；字符串里的路径（不是 import）不算。
  check(
    "immunity 引入扫描能抓住运行期 import（自检）",
    immunityImports([
      { rel: "lib/synthetic-immunity.mjs", src: 'import { readBaseline } from "../immunity/state.mjs";' },
      { rel: "domains/synthetic-immunity.mjs", src: 'import { OPS } from "../immunity/tables/op-table.mjs";' },
      { rel: "lib/synthetic-immunity.mjs", src: 'const p = "immunity/state.mjs";' },
    ]).length === 2,
    "",
  );

}

async function block_S3_spread() {
  // ===== 2026-12-12（收尾）：运行期层不得把整个实参对象整体展开给下游 =====
  // 判据：`...args` / `...op` 后面**不接 `.`**（`...args.timeoutMs`、`...args.x ? {…} : {}` 是显式
  // 字段，放行）；以及 `Object.assign(x, args)`。扫剥注释/字符串后的源码（文档里的示例不算）。
  // 为什么现在加：生产树当前 0 处整体透传；它守的不是已存在的 bug，而是「将来有人写整体透传」
  // 这一种可观测的回归——纯静态、零运行期成本，所以不做运行期拒收。
  const wholeArgsSpreads = (entries) =>
    entries.flatMap(({ rel, src }) => {
      const code = sanitize(String(src));
      const hits = [];
      for (const match of code.matchAll(/\.\.\.\s*(args|op)\b(?!\s*\.)/g)) {
        const line = code.slice(0, match.index).split("\n").length;
        hits.push(`${rel}:${line} 整体展开 ${match[0].trim()}`);
      }
      for (const match of code.matchAll(/Object\s*\.\s*assign\s*\(\s*[^,()]+,\s*(args|op)\s*\)/g)) {
        const line = code.slice(0, match.index).split("\n").length;
        hits.push(`${rel}:${line} Object.assign(..., ${match[1]})`);
      }
      return hits;
    });
  ensureSpreadSources();
  const runtimeSpreadHits = wholeArgsSpreads(runtimeSpreadSources);
  check(
    "运行期层不整体展开实参（...args / ...op 不接 .）",
    runtimeSpreadHits.length === 0,
    `${runtimeSpreadHits.slice(0, 5).join("；")}${runtimeSpreadHits.length > 5 ? `；…共 ${runtimeSpreadHits.length} 处` : ""}`,
  );
  // 判据自身要能红：整体展开与 Object.assign 必须被抓且点名文件；显式字段/注释里的示例放行。
  const spreadCanary = wholeArgsSpreads([
    { rel: "lib/synthetic-spread.mjs", src: "const merged = { ...args };" },
    { rel: "domains/synthetic-spread.mjs", src: "const merged = { ...op };" },
    { rel: "tools/synthetic-spread.mjs", src: "const merged = Object.assign({}, args);" },
    { rel: "lib/synthetic-spread.mjs", src: "const spec = { ...args.timeoutMs ? { timeoutMs: args.timeoutMs } : {} };" },
    { rel: "lib/synthetic-spread.mjs", src: "// const merged = { ...args };" },
  ]);
  check(
    "整体展开实参扫描能抓红并点名文件（自检）",
    spreadCanary.length === 3 && spreadCanary.some((hit) => hit.startsWith("lib/synthetic-spread.mjs")),
    spreadCanary.join("；") || "一条都没抓到",
  );

}

async function block_S4_host_mentions() {
  ensureSpreadSources();
  // ===== 2026-12-12（宿主契约台账）：宿主行为假设只有一处出处 =====
  // 判据一：运行期层文件里出现**已登记**宿主包名（HOST_CONTRACTS 的 hostPackage）时，同文件必须
  // 带 `host-contracts.mjs#HC-x` 引用，否则红并点名文件:行；判据二：生产树所有 `#HC-x` 引用都必须
  // 落在台账里（悬空引用红）。扫 RAW 源码——包名通常只出现在头注里，剥注释就看不见了。
  const contractIds = new Set(HOST_CONTRACTS.map((item) => item.id));
  const hostPackageNames = HOST_CONTRACTS.map((item) => item.hostPackage);
  const unlinkedHostMentions = (entries, names, ids) => {
    const problems = [];
    for (const { rel, src } of entries) {
      const text = String(src);
      const mentioned = names.filter((name) => text.includes(name));
      if (mentioned.length === 0) continue;
      if (hostRefsOf(text).some((id) => ids.has(id))) continue;
      const line = text.slice(0, text.indexOf(mentioned[0])).split("\n").length;
      problems.push(`${rel}:${line} 提到 ${mentioned.join(", ")} 但没引用 host-contracts.mjs#HC-x`);
    }
    return problems;
  };
  const danglingHostRefs = (entries, ids) => {
    const problems = [];
    for (const { rel, src } of entries) {
      for (const ref of hostRefsOf(src)) if (!ids.has(ref)) problems.push(`${rel} 引用悬空 ${ref}`);
    }
    return problems;
  };
  const runtimeHostMentions = unlinkedHostMentions(runtimeSpreadSources, hostPackageNames, contractIds);
  check(
    "运行期层提宿主包名必须引用 host-contracts.mjs#HC-x",
    runtimeHostMentions.length === 0,
    `${runtimeHostMentions.slice(0, 5).join("；")}${runtimeHostMentions.length > 5 ? `；…共 ${runtimeHostMentions.length} 处` : ""}`,
  );
  const hostRefEntries = productionFiles().map((file) => ({
    rel: file.slice(PLUGIN.length + 1).split("\\").join("/"),
    src: readFileSync(file, "utf8"),
  }));
  const danglingHostRefHits = danglingHostRefs(hostRefEntries, contractIds);
  check(
    "host-contracts 引用都必须落在台账里（无悬空）",
    danglingHostRefHits.length === 0,
    danglingHostRefHits.slice(0, 5).join("；"),
  );
  // 判据自身要能红：夹具里一行宿主包名、无引用 → 红并点名文件:行；同文件带引用 → 放行。
  const mentionCanary = unlinkedHostMentions(
    [{ rel: "lib/synthetic-host.mjs", src: "// 依据 dsh-jobs-local 的同步语义" }],
    hostPackageNames,
    contractIds,
  );
  const mentionAllowed = unlinkedHostMentions(
    [{ rel: "lib/synthetic-host.mjs", src: "// dsh-jobs-local 契约见 host-contracts.mjs#HC-2" }],
    hostPackageNames,
    contractIds,
  );
  check(
    "宿主包名引用扫描能抓红并点名（自检）",
    mentionCanary.length === 1 && mentionCanary[0].startsWith("lib/synthetic-host.mjs:1"),
    mentionCanary.join("；") || "一条都没抓到",
  );
  check("宿主包名引用扫描放行带引用的文件（自检）", mentionAllowed.length === 0, mentionAllowed.join("；"));
  // 删掉一条 HC（这里去掉 HC-2）→ 原引用变成悬空 → 必须红。
  const reducedContractIds = new Set([...contractIds].filter((id) => id !== "HC-2"));
  const danglingCanary = danglingHostRefs(
    [
      { rel: "lib/synthetic-host.mjs", src: "// 契约见 host-contracts.mjs#HC-2" },
      { rel: "lib/synthetic-host.mjs", src: "// 契约见 host-contracts.mjs#HC-1" },
    ],
    reducedContractIds,
  );
  check(
    "删掉一条 HC 后台账引用变悬空（自检）",
    danglingCanary.length === 1 && danglingCanary[0].includes("HC-2"),
    danglingCanary.join("；") || "没抓红",
  );

}

async function block_S5_bijection() {
  ensureSpreadSources();
  // ===== B2（2026-12-12）：台账条目 ↔ 代码引用的双向性 =====
  // 已有「引用悬空红」（引用不在台账）；这里补反向：**台账登记了却零引用** → no-consumer（点名 id）。
  // 同时核 codeRefs 的 `file::symbol` 真实存在（符号级）→ no-owner。判据写成可注入纯函数，红例用合成输入。
  const readLedgerSource = (rel) => {
    const file = join(PLUGIN, rel);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  };
  const hostContractBijection = (contracts, entries, readSource) => {
    const problems = [];
    const referenced = new Set();
    for (const { src } of entries) for (const ref of hostRefsOf(src)) referenced.add(ref);
    for (const contract of contracts) {
      if (!referenced.has(contract.id)) problems.push(`no-consumer ${contract.id}`);
      for (const ref of Array.isArray(contract.codeRefs) ? contract.codeRefs : []) {
        const [file, symbol] = String(ref).split("::");
        const source = readSource(file);
        if (source === null) {
          problems.push(`no-owner ${contract.id} ${ref}`);
          continue;
        }
        if (symbol === undefined) continue;
        const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (!new RegExp(`\\b${escaped}\\b`).test(withoutComments(source))) problems.push(`no-owner ${contract.id} ${ref}`);
      }
    }
    return problems;
  };
  const realBijection = hostContractBijection(HOST_CONTRACTS, runtimeSpreadSources, readLedgerSource);
  check(
    "host-contracts 条目与代码引用双向齐（no-consumer / no-owner）",
    realBijection.length === 0,
    realBijection.slice(0, 5).join("；"),
  );
  // 红例：① 合成台账多一条 HC-99、代码零引用 → no-consumer 1；② codeRefs 指不存在的符号 → no-owner 1。
  const bijectionCanary = [
    ...hostContractBijection([...HOST_CONTRACTS, { id: "HC-99", codeRefs: [] }], runtimeSpreadSources, readLedgerSource),
    ...hostContractBijection([{ id: "HC-1", codeRefs: ["lib/ps-shell.mjs::noSuchSymbol"] }], runtimeSpreadSources, readLedgerSource),
  ];
  const noConsumerCanary = bijectionCanary.filter((item) => item.startsWith("no-consumer"));
  const noOwnerCanary = bijectionCanary.filter((item) => item.startsWith("no-owner"));
  check(
    "双射扫描能抓 no-consumer 与 no-owner（自检）",
    noConsumerCanary.length === 1 &&
      noConsumerCanary[0] === "no-consumer HC-99" &&
      noOwnerCanary.length === 1 &&
      noOwnerCanary[0].includes("noSuchSymbol"),
    bijectionCanary.join("；") || "一条都没抓到",
  );

}

async function block_S6_cjk() {
  ensureSpreadSources();
  // ===== 2026-12-12（B 类第 2 件）：中文文案不进分支判据 =====
  // 运行期层禁止把中文文案当分支判据：`.includes/startsWith/endsWith("<中文…>")` 与
  // `.indexOf("<中文…>") >= 0`。文案改一个字，判据就静默失效（本次修的就是 smoke 靠「失败」两字识别）。
  // 豁免只给**文档结构标记**（解析器与生成器一起改，不存在静默失效），每条写 why；其余一律红。
  const CJK_BRANCH_EXEMPT = [
    {
      file: "lib/changelog.mjs",
      literal: "## 附：",
      why: "解析变更记录的附录标题：格式由本插件定义，改格式时解析器与生成器一起改，不会静默失效",
    },
    {
      file: "lib/doc-sync.mjs",
      literal: "（自动）",
      why: "解析手册文件地图里的角色标记：同样是格式契约，读写两侧同改",
    },
  ];
  const CJK_TEXT_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  const cjkExemptKey = (rel, literal) => `${rel}\u0000${literal}`;
  const cjkBranchHits = (entries, exemptions = CJK_BRANCH_EXEMPT) => {
    const exempted = new Set(exemptions.map((item) => cjkExemptKey(item.file, item.literal)));
    const hits = [];
    const patterns = [
      /\.(?:includes|startsWith|endsWith)\(\s*(["'])((?:(?!\1)[^\\]|\\.)*)\1\s*\)/g,
      /\.indexOf\(\s*(["'])((?:(?!\1)[^\\]|\\.)*)\1\s*\)\s*(?:>=|>)\s*(?:0|-1)/g,
    ];
    for (const { rel, src } of entries) {
      const code = withoutComments(String(src));
      for (const pattern of patterns) {
        for (const match of code.matchAll(pattern)) {
          if (!CJK_TEXT_RE.test(match[2])) continue;
          if (exempted.has(cjkExemptKey(rel, match[2]))) continue;
          const line = code.slice(0, match.index).split("\n").length;
          hits.push(`${rel}:${line} ${match[0].trim()}`);
        }
      }
    }
    return hits;
  };
  const cjkBranchHitsReal = cjkBranchHits(runtimeSpreadSources);
  check(
    "运行期层不拿中文文案当分支判据（豁免 2 条：文档格式解析）",
    cjkBranchHitsReal.length === 0,
    `${cjkBranchHitsReal.slice(0, 8).join("；")}${cjkBranchHitsReal.length > 8 ? `；…共 ${cjkBranchHitsReal.length} 处` : ""}`,
  );
  check(
    "中文判据豁免表只登记文档格式标记，且每条写 why",
    CJK_BRANCH_EXEMPT.length === 2 &&
      CJK_BRANCH_EXEMPT.every((item) => item.file !== "" && item.literal !== "" && item.why.trim() !== ""),
    JSON.stringify(CJK_BRANCH_EXEMPT),
  );
  const cjkCanary = cjkBranchHits([
    { rel: "lib/synthetic-cjk.mjs", src: 'if (s.includes("失败")) { return 1; }' },
    { rel: "lib/synthetic-cjk.mjs", src: 'if (s.startsWith("冒烟：")) { return 1; }' },
    { rel: "lib/synthetic-cjk.mjs", src: 'if (s.indexOf("未命中") >= 0) { return 1; }' },
    { rel: "lib/synthetic-cjk.mjs", src: 'if (s.includes("failed")) { return 1; }' },
    { rel: "lib/synthetic-cjk.mjs", src: '// if (s.includes("失败")) { return 1; }' },
    { rel: "lib/changelog.mjs", src: 'if (line.startsWith("## 附：")) { return 1; }' },
    { rel: "lib/synthetic-cjk.mjs", src: 'if (line.startsWith("## 附：")) { return 1; }' },
  ]);
  check(
    "中文文案判据扫描能抓红、且豁免只按文件+字面量生效（自检）",
    cjkCanary.length === 4,
    cjkCanary.join("；") || "一条都没抓到",
  );

  // 文件名闸：活树 *.mjs/*.js 里这五个字符串只许出现在 lib/paths.mjs。豁免 0 条——
  // 真出现必须裸写的地方，先停下来讨论口径，不要在表里加白名单。
  const bareHits = bareFileHits(
    productionFiles().map((file) => ({
      rel: file.slice(PLUGIN.length + 1).split("\\").join("/"),
      src: readFileSync(file, "utf8"),
    })),
  );
  check(
    "文件名请走 lib/paths.mjs 的能力函数",
    bareHits.length === 0,
    `${bareHits.slice(0, 8).join("；")}${bareHits.length > 8 ? `；…共 ${bareHits.length} 处` : ""}`,
  );
  // 这条自己也要能红：裸写要被看见；注释里的同名文字不算（那是解释，不是路径），
  // lib/paths.mjs 自己更不算（它就是出处）。
  const bareCanary = [
    { rel: "lib/synthetic-bare.mjs", src: 'const p = join(root, "graph.json");' },
    { rel: "lib/synthetic-bare.mjs", src: '// join(root, "graph.json")\nconst x = 1;' },
    { rel: "lib/paths.mjs", src: 'const p = "graph.json";' },
  ];
  check(
    "文件名扫描能抓住裸写（自检）",
    bareFileHits([bareCanary[0]]).length === 1 &&
      bareFileHits([bareCanary[1]]).length === 0 &&
      bareFileHits([bareCanary[2]]).length === 0,
    "",
  );

}

async function block_S7_revision() {
  // ===== 2026-12-12（C12）：compact / keep 是**两套枚举**，各自单源 =====
  // 取代方式（revision，二值）住在 lib/node-tables.mjs 的 REVISIONS；边计划（plan，四值
  // keep/update/create/drop）住在生产者 lib/links.mjs 的 PLAN_KINDS。两套枚举只是撞了 "keep"
  // 一个词，不是同一事实。判据：生产树出现 "compact" / "keep" 字符串字面量即红并点名文件:行
  // （注释里的解释不算第二份值域）。豁免三条，各是**一个枚举的定义处或第三种语义**：
  //   lib/node-tables.mjs —— REVISIONS 定义处；
  //   lib/links.mjs       —— PLAN_KINDS 定义处（planEdgeChange 的返回值形状）；
  //   backup.mjs          —— `row.keep ? "keep" : "extra"` 是备份清单的输出标签，第三种语义。
  const REVISION_LITERAL_RE = /(["'`])(compact|keep)\1/g;
  const REVISION_LITERAL_EXEMPT = new Set(["lib/node-tables.mjs", "lib/links.mjs", "backup.mjs"]);
  const revisionLiteralHits = (entries) => {
    const hits = [];
    for (const { rel, src } of entries) {
      if (REVISION_LITERAL_EXEMPT.has(rel)) continue;
      withoutComments(String(src))
        .split("\n")
        .forEach((line, index) => {
          for (const match of line.matchAll(REVISION_LITERAL_RE)) hits.push(`${rel}:${index + 1} ${match[0]}`);
        });
    }
    return hits;
  };
  const revisionLiteralSources = productionFiles().map((file) => ({
    rel: file.slice(PLUGIN.length + 1).split("\\").join("/"),
    src: readFileSync(file, "utf8"),
  }));
  const revisionLiteralSourceHits = revisionLiteralHits(revisionLiteralSources);
  check(
    "compact/keep 字面量各自只在定义处（两个枚举各自单源）",
    revisionLiteralSourceHits.length === 0,
    `${revisionLiteralSourceHits.slice(0, 5).join("；")}${revisionLiteralSourceHits.length > 5 ? `；…共 ${revisionLiteralSourceHits.length} 处` : ""}`,
  );
  // 判据自身要能红：夹具目录里放一个含 `kind = "compact"` 的文件，必须被抓到并点名文件:行。
  const revisionFixtureDir = join(freshRoot("revision-literal"), "fixtures");
  mkdirSync(revisionFixtureDir, { recursive: true });
  const revisionFixturePath = join(revisionFixtureDir, "synthetic-revision.mjs");
  writeFileSync(revisionFixturePath, 'const kind = "compact";\n', "utf8");
  const revisionFixtureHits = revisionLiteralHits([
    { rel: "fixtures/synthetic-revision.mjs", src: readFileSync(revisionFixturePath, "utf8") },
  ]);
  check(
    "取代方式字面量扫描能抓住并点名文件（自检）",
    revisionFixtureHits.length === 1 && revisionFixtureHits[0].startsWith("fixtures/synthetic-revision.mjs:1"),
    revisionFixtureHits.join("；") || "一条都没抓到",
  );
  rmSync(revisionFixtureDir, { recursive: true, force: true });

}

async function block_S8_schema_enum() {
  // ===== 2026-12-12（C15）：tools 的 schema enum 必须引用常量 =====
  // 判据：tools/*.mjs 剥注释后出现 `enum: [` 字面量即红——值域抄进 schema 就是第二份，
  // 加/删一个取值时 schema 与实现在两处各改各的。豁免 0：schema 要枚举就导出能力函数
  // （linkTypes()/escalationTargets()/areaActions() 同形）。点名 file:line。
  const schemaEnumLiteralHits = (entries) =>
    entries.flatMap(({ rel, src }) =>
      withoutComments(String(src))
        .split("\n")
        .flatMap((line, index) =>
          /enum\s*:\s*\[/.test(line) ? [`${rel}:${index + 1} ${line.trim().slice(0, 80)}`] : [],
        ),
    );
  const toolsDir = join(PLUGIN, "tools");
  const toolSchemaSources = readdirSync(toolsDir)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => ({ rel: `tools/${name}`, src: readFileSync(join(toolsDir, name), "utf8") }));
  const schemaEnumHits = schemaEnumLiteralHits(toolSchemaSources);
  check("tools schema 的 enum 只引用常量（不写字面量）", schemaEnumHits.length === 0, schemaEnumHits.join("；"));
  // 判据自身要能红：夹具里一个 schema 用字面量、一个引用常量；只有字面量那条被点名。
  const schemaEnumCanary = schemaEnumLiteralHits([
    { rel: "tools/synthetic-schema.mjs", src: 'x: { type: "string", enum: ["x"] },' },
    { rel: "tools/synthetic-schema.mjs", src: "y: { type: \"string\", enum: KINDS }," },
  ]);
  check(
    "schema enum 字面量扫描能抓住并点名（自检）",
    schemaEnumCanary.length === 1 && schemaEnumCanary[0].startsWith("tools/synthetic-schema.mjs:1"),
    schemaEnumCanary.join("；") || "一条都没抓到",
  );

}

async function block_S9_calls() {
  // ===== 2026-12-12（C16）：调用表接线 + 孤儿导入 + 禁动态派发 =====
  ensureCallsSources();

  // 冒烟：两个夹具文件、一个 `import { a as b }` + 一处 `b(` → 1 条导入边 + 1 个使用点。
  const callsSmoke = scanCalls({
    files: [
      { file: "a.mjs", source: 'import { a as b } from "./b.mjs";\nb();\n' },
      { file: "b.mjs", source: "export function a() { return 1; }\n" },
    ],
  });
  check(
    "调用表扫描器冒烟：1 条导入边 + 1 个使用点",
    callsSmoke.imports.length === 1 &&
      callsSmoke.imports[0].symbols.length === 1 &&
      callsSmoke.imports[0].symbols[0].imported === "a" &&
      callsSmoke.imports[0].symbols[0].local === "b" &&
      callsSmoke.callSites.length === 1 &&
      callsSmoke.callSites[0].kind === "call",
    JSON.stringify({ imports: callsSmoke.imports.length, sites: callsSmoke.callSites.length }),
  );

  // 孤儿导入：运行期层「导入了但零使用」即红；side-effect 导入（无符号）不算孤儿。
  const callsResult = scanCalls({ files: callsRuntimeSources.map(({ rel, src }) => ({ file: rel, source: src })) });
  const orphanList = callsResult.orphans.map((item) => `${item.importer}:${item.line} ${item.local}（来自 ${item.source}）`);
  check("运行期层没有孤儿导入（导入零使用）", orphanList.length === 0, orphanList.join("；"));
  const orphanCanary = scanCalls({
    files: [
      { file: "lib/synthetic-orphan-a.mjs", source: 'import { a } from "./b.mjs";\n' },
      { file: "lib/synthetic-orphan-a.mjs", source: 'import "./side-effect.mjs";\nimport { c } from "./d.mjs";\nc();\n' },
    ],
  });
  check(
    "孤儿导入扫描能抓住只导入不用（自检）",
    orphanCanary.orphans.length === 1 && orphanCanary.orphans[0].local === "a",
    JSON.stringify(orphanCanary.orphans),
  );

  // 禁动态派发：`x[expr](` / `x?.[k](`。普通属性调用 x.foo( 与宿主注册（ctx.on / ctx.tools.register /
  // wire register）都是属性调用，不在判据内。具名豁免恰 1 条（池分发），总数钉在断言里。
  const computedCallHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
      const hits = [];
      sanitize(String(src))
        .split("\n")
        .forEach((line, index) => {
          if (/(?:\?\.)?\[[^\[\]\n]+\]\s*\(/.test(line)) {
            hits.push({ file: rel, line: index + 1, text: line.trim().slice(0, 120) });
          }
        });
      return hits;
    });
  const COMPUTED_CALL_EXEMPT = [
    { file: "lib/verify/pool.mjs", line: 34, why: "worker 池按索引取任务回调（池分发），是必要形态" },
  ];
  const computedHits = computedCallHits(callsRuntimeSources);
  const computedUncovered = computedHits.filter(
    (hit) => !COMPUTED_CALL_EXEMPT.some((item) => item.file === hit.file && item.line === hit.line),
  );
  check(
    "运行期层没有未豁免的 computed call（禁动态派发）",
    computedUncovered.length === 0 &&
      COMPUTED_CALL_EXEMPT.length <= 1 &&
      COMPUTED_CALL_EXEMPT.every((item) => typeof item.why === "string" && item.why.trim() !== ""),
    computedUncovered.map((hit) => `${hit.file}:${hit.line} ${hit.text}`).join("；"),
  );
  const computedCanary = computedCallHits([
    { rel: "lib/synthetic-dispatch.mjs", src: "handlers[name]();\n" },
    { rel: "lib/synthetic-dispatch.mjs", src: 'x.foo(); ctx.on("x", () => {}); ctx.tools.register(t);\n' },
  ]);
  check(
    "computed call 扫描能抓住并放行属性调用（自检）",
    computedCanary.length === 1 && computedCanary[0].file === "lib/synthetic-dispatch.mjs" && computedCanary[0].line === 1,
    computedCanary.map((hit) => `${hit.file}:${hit.line}`).join("；") || "一条都没抓到",
  );

}

async function block_S10_kind_area() {
  ensureCallsSources();
  // ===== 2026-12-12（C17）：kind 值语境的 "area" 字面量（单源 isAreaNode / AREA_KIND）=====
  // 判据：kind 的比较/赋值里出现字符串字面量 "area" 即红。定义处只有 lib/area-table.mjs；
  // 运行期其余 "area" 字符串是第二种语义（op 动词 t、节点字段名），不是同一个值，不在判据内。
  const kindAreaLiteralHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
      const hits = [];
      withoutComments(String(src))
        .split("\n")
        .forEach((line, index) => {
          if (/(?:\?\.)?kind\s*(?:===|!==|==|!=)\s*["']area["']|kind\s*:\s*["']area["']/.test(line)) {
            hits.push(`${rel}:${index + 1} ${line.trim().slice(0, 120)}`);
          }
        });
      return hits;
    });
  const kindAreaHits = kindAreaLiteralHits(callsRuntimeSources);
  check(
    "运行期层 kind 值语境没有 area 字面量（单源 isAreaNode/AREA_KIND，豁免 0）",
    kindAreaHits.length === 0,
    kindAreaHits.join("；"),
  );
  const kindAreaCanary = kindAreaLiteralHits([
    { rel: "lib/synthetic-area.mjs", src: 'if (node.kind === "area") {}\n' },
    { rel: "lib/synthetic-area.mjs", src: "if (node.kind === AREA_KIND) {}\n" },
    { rel: "lib/synthetic-area.mjs", src: 'ops.push({ t: "area", id });\n' },
  ]);
  check(
    "kind=area 字面量扫描能抓住并放行第二语义（自检）",
    kindAreaCanary.length === 1 && kindAreaCanary[0].startsWith("lib/synthetic-area.mjs:1"),
    kindAreaCanary.join("；") || "一条都没抓到",
  );

}

async function block_S11_status_labels() {
  ensureCallsSources();
  // ===== 2026-12-12（C18）：节点状态字面量只许在 lib/node-tables.mjs =====
  // 判据（状态语境）：同一行出现 status 的比较/赋值/默认值语境 + 三个状态字面量之一；点名 file:line。
  // 豁免恰 1 条 = lib/node-tables.mjs（STATUSES 定义处 + 转移表）。
  // 翻转点：若将来出现「经别名传出去的 status 字面量漂移」（如 `const st = node.status; st === "active"`）
  // 而本判据漏了 → 升级成 blanket + 具名豁免，别继续往语境模式上加。
  const STATUS_LITERAL_EXEMPT = ["lib/node-tables.mjs"];
  const STATUS_LITERAL_RE = /(?:\.status|\bstatus)\s*(?:===|!==|==|!=|\?\?|=|:)\s*["'](?:active|superseded|archived)["']/;
  const statusLiteralHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
      if (STATUS_LITERAL_EXEMPT.includes(rel)) return [];
      const hits = [];
      withoutComments(String(src))
        .split("\n")
        .forEach((line, index) => {
          if (STATUS_LITERAL_RE.test(line)) hits.push(`${rel}:${index + 1} ${line.trim().slice(0, 120)}`);
        });
      return hits;
    });
  const statusLiteralHitsReal = statusLiteralHits(callsRuntimeSources);
  check(
    "运行期层状态语境没有 active/superseded/archived 字面量（单源 node-tables，豁免 1）",
    statusLiteralHitsReal.length === 0 && STATUS_LITERAL_EXEMPT.length === 1,
    statusLiteralHitsReal.join("；"),
  );
  // 自检：状态语境命中；diary 的 row.state 与「常量」不误伤。
  const statusLiteralCanary = statusLiteralHits([
    { rel: "lib/synthetic-status-a.mjs", src: 'if (node.status === "active") {}\n' },
    { rel: "lib/synthetic-status-a.mjs", src: 'ops.push({ status: "archived" });\n' },
    { rel: "lib/synthetic-status-a.mjs", src: 'if (row.state === "archived") {}\n' },
    { rel: "lib/synthetic-status-a.mjs", src: "if (node.status === ACTIVE) {}\n" },
  ]);
  check(
    "状态字面量扫描能抓住状态语境并放行 state/常量（自检）",
    statusLiteralCanary.length === 2 && statusLiteralCanary.every((hit) => hit.startsWith("lib/synthetic-status-a.mjs:")),
    statusLiteralCanary.join("；") || "一条都没抓到",
  );

  // M-06（2026-12-10）：根 *.js（index.js / client.js）里不得再出现 kind 中文标签字面量。
  // 面 = 生产文件里的根 *.js；剥注释再扫——index.js 有一条注释引用「接着上一回合」是在解释召回门
  // 文案，没有渲染效果；生产代码里的字面量才是第二份词表。红例：把「验证型」写回 client.js。
  const KIND_LABELS_ZH = ["验证型", "决策型", "产出型", "发散型", "接着上一回合", "不确定/混合", "未判定", "混合型"];
  const rootJs = productionFiles()
    .filter((file) => file.endsWith(".js"))
    .map((file) => ({ rel: file.slice(PLUGIN.length + 1).split("\\").join("/"), src: readFileSync(file, "utf8") }));
  const labelHits = rootJs.flatMap(({ rel, src }) =>
    withoutComments(src)
      .split("\n")
      .flatMap((line, index) =>
        KIND_LABELS_ZH.filter((label) => line.includes(label)).map((label) => `${rel}:${index + 1} ${label}`),
      ),
  );
  check(
    "kind 中文标签只在宿主（根 *.js 里零字面量）",
    rootJs.some((item) => item.rel === "client.js") && labelHits.length === 0,
    labelHits.join("；") || "根 *.js 里没有 client.js——扫描面不对",
  );
  // 判据自身要能红：合成一行 `const L = "验证型"` 必须命中；注释里的同一串不能误报。
  check(
    "kind 标签扫描能抓住写回 client（自检）",
    withoutComments('const L = "验证型";').includes("验证型") &&
      !withoutComments('// 文案必须与门一致，否则状态行说「接着上一回合」').includes("接着上一回合"),
    "",
  );

  // 2026-12-10（M-16 / R3 补缺）：日期判据只许一个入口。
  // 形状正则 `^\d{4}-\d{2}-\d{2}$` 只允许在 lib/changelog.mjs：DATE 是 parseRow/tableProblems 的
  // **形状**判据，validDate 在形状之上加真实日历判据（唯一日期入口）。别处再写一遍 = 第二份日期判据 → 红。
  // 唯一豁免写在这里（文件级）；若豁免文件里删掉了这个正则，下面第三条会红，豁免不会发霉。
  const DATE_SHAPE_RE = /\^\\d\{4\}-\\d\{2\}-\\d\{2\}\$/;
  const dateShapeSources = productionFiles().map((file) => ({
    rel: file.slice(PLUGIN.length + 1).split("\\").join("/"),
    src: readFileSync(file, "utf8"),
  }));
  const dateShapeHits = dateShapeSources
    .filter((item) => item.rel !== "lib/changelog.mjs")
    .filter((item) => DATE_SHAPE_RE.test(withoutComments(item.src)))
    .map((item) => item.rel);
  check(
    "日期形状正则只许出现在 lib/changelog.mjs（唯一日期入口）",
    dateShapeHits.length === 0,
    dateShapeHits.join("、"),
  );
  check(
    "日期形状判据扫描能抓住第二份（自检）",
    DATE_SHAPE_RE.test(withoutComments("const DATE = /^\\d{4}-\\d{2}-\\d{2}$/;")),
    "合成坏输入没命中",
  );
  check(
    "唯一日期入口内部仍有形状判据（豁免不是空条目）",
    DATE_SHAPE_RE.test(withoutComments(readFileSync(join(PLUGIN, "lib", "changelog.mjs"), "utf8"))),
    "",
  );

}

async function block_S12_uniqueness() {
  // ===== 批 5.5：P4 收口的静态唯一性断言 =====
  // 2026-12-10：E-04 / E-15 / E-17 / E-06 / E-11 / E-19。判据都在「生产代码剥注释后」。
  const countMatches = (rel, pattern) => [...prodCode(rel).matchAll(pattern)].length;

  // E-04：关系类型排除只有一份（lib/links.mjs 的 isManualLinkType / linkTypes）。
  const linkBranch = ["lib/graph-check.mjs", "migrate.mjs", "domains/relations.mjs"].filter(
    (rel) => /[!=]==?\s*"supersedes"/.test(prodCode(rel)) || /\bLINK_TYPES\b/.test(prodCode(rel)),
  );
  check("E-04 关系类型排除只有一份", linkBranch.length === 0, linkBranch.join("、"));
  const toolsRelations = prodCode("tools/relations.mjs");
  const enumCalls = [...toolsRelations.matchAll(/enum:\s*linkTypes\(\)/g)].length;
  check(
    "E-04 tools/relations 的 enum 走 linkTypes()",
    !/\bLINK_TYPES\b/.test(toolsRelations) && enumCalls === 2,
    `enum: linkTypes() ${enumCalls} 处`,
  );
  check(
    "E-04 links 的判据是三个函数",
    typeof isManualLinkType === "function" && typeof linkTypes === "function" && typeof isSupersedes === "function",
    "",
  );
  check(
    "E-04 扫描能抓住旧写法（自检）",
    /[!=]==?\s*"supersedes"/.test('if (type !== "supersedes") {}') && /\bLINK_TYPES\b/.test("!LINK_TYPES.includes(type)"),
    "",
  );

  // E-15：悬空计数只有一份（lib/graph-check.mjs 的 countDangling），ledger 与 migrate 都调它。
  const danglingEdges = ["organs/ledger.mjs", "migrate.mjs", "lib/graph-check.mjs"].reduce(
    (sum, rel) => sum + countMatches(rel, /danglingEdges \+= 1/g),
    0,
  );
  const danglingReplaces = ["organs/ledger.mjs", "migrate.mjs", "lib/graph-check.mjs"].reduce(
    (sum, rel) => sum + countMatches(rel, /danglingReplaces \+= 1/g),
    0,
  );
  check("E-15 悬空计数只有一份", danglingEdges === 1 && danglingReplaces === 1, `${danglingEdges}/${danglingReplaces}`);
  const danglingCallers = ["organs/ledger.mjs", "migrate.mjs"].filter((rel) => /countDangling\(nodes\)/.test(prodCode(rel)));
  check("E-15 ledger 与 migrate 都调 countDangling(nodes)", danglingCallers.length === 2, danglingCallers.join("、"));

  // E-17：pidAlive 只有一份，且导出在 lib/mutation-lock.mjs（ledger 反向 import）。
  const killTotal = ["organs/ledger.mjs", "lib/mutation-lock.mjs"].reduce(
    (sum, rel) => sum + countMatches(rel, /process\.kill\(pid, 0\);/g),
    0,
  );
  const pidDefs = ["organs/ledger.mjs", "lib/mutation-lock.mjs"].reduce(
    (sum, rel) => sum + countMatches(rel, /^(?:export\s+)?function pidAlive\(/gmu),
    0,
  );
  check(
    "E-17 pidAlive 只有一份且导出在 mutation-lock",
    killTotal === 1 &&
      pidDefs === 1 &&
      /export\s+function pidAlive\(/.test(prodCode("lib/mutation-lock.mjs")),
    `kill ${killTotal} / def ${pidDefs}`,
  );
  check(
    "E-17 ledger 反向 import pidAlive",
    prodCode("organs/ledger.mjs").includes('import { pidAlive } from "../lib/mutation-lock.mjs"'),
    "",
  );

  // E-06：ps 不再手拼截断标记（形状只在 lib/post-execute.mjs 的 formatTruncated）。
  const psCode = prodCode("tools/ps.mjs");
  check(
    "E-06 截断标记字面量只在 post-execute（ps 0 处）",
    !psCode.includes("[output truncated; full output: ") && /formatTruncated\(/.test(psCode),
    "",
  );

  // E-11：尾注条件只在 lib/format.mjs 的 hiddenHintOf；recall 不重写 `hiddenMatches > 0 && !areaRequested`。
  // 注意：recall 在「带 area 的空结果」分支仍有 `hiddenMatches > 0`——那是另一个决定（被区挡住），
  // 不是尾注条件；红例只钉旧的那条合取式（p4-e 探针同口径）。
  const recallCode = prodCode("domains/recall.mjs");
  check(
    "E-11 recall 不手写尾注条件",
    !/hiddenMatches\s*>\s*0\s*&&\s*!areaRequested/.test(recallCode) && /hiddenHintOf\(/.test(recallCode),
    "",
  );
  check(
    "E-11 尾注文案只在 hiddenHintOf",
    /export\s+function hiddenHintOf\(/.test(prodCode("lib/format.mjs")) &&
      /hiddenHintOf\(value\)/.test(prodCode("lib/format.mjs")),
    "",
  );

  // E-19：变异表解析只走 lib/mutation-table.mjs 的 parseMutationTable；不再手写 JSON.parse(raw) 循环。
  // 注意：文件里读「报表 JSON」的 unrunCount 仍用 JSON.parse——那是另一个对象（verify 报表），
  // 不是变异表；红例只钉旧的手写解析块。
  const gateReportCode = prodCode("lib/gate-report.mjs");
  check(
    "E-19 gate-report 的变异解析走 parseMutationTable",
    !/JSON\.parse\(raw\)/.test(gateReportCode) &&
      !/for \(const raw of objects\)/.test(gateReportCode) &&
      /parseMutationTable\(table\)/.test(gateReportCode),
    "",
  );
  check(
    "E-19 扫描能抓住旧解析块（自检）",
    /JSON\.parse\(raw\)/.test(withoutComments("for (const raw of objects) { JSON.parse(raw); }")),
    "",
  );

}

async function block_S13_p45() {
  // ===== 批 5.6：P4-F 五条唯一性扫描 =====
  // 每条：活树断言 + 合成坏输入自检 + 唯一豁免（理由写在注释里）。
  // E-12 日记文件名正则：唯一实现 = lib/diary-write.mjs 的 FILE_RE / isDiaryFileName。
  // 豁免：lib/diary-write.mjs（它就是生产者，命中的模式只许在它里面）。
  const diaryCode = prodCode("diary.mjs");
  const diaryWriteCode = prodCode("lib/diary-write.mjs");
  check(
    "E-12 日记文件名判据只有一份（lib/diary-write.mjs）",
    !/ENTRY_FILE_RE/.test(diaryCode) &&
      !/\\d\{4\}-\\d\{2\}-\\d\{2\}/.test(diaryCode) &&
      /isDiaryFileName/.test(diaryWriteCode) &&
      /FILE_RE = \/\^\\d\{4\}/.test(diaryWriteCode),
    "",
  );
  check(
    "E-12 扫描能抓住 diary.mjs 里的第二份（自检）",
    /ENTRY_FILE_RE/.test(withoutComments("const ENTRY_FILE_RE = /^\\d{4}-\\d{2}-\\d{2}\\.md$/;")),
    "",
  );

  // E-13 脏树判据：唯一实现 = lib/state-read.mjs 的 baselineDiff；两个调用方不得手写
  // 「文件在不在当前树 / 内容变没变」的三类集合。
  // 豁免：lib/state-read.mjs（它就是 diff 的实现）。
  const reloadCode = prodCode("reload.mjs");
  const reloadGuardCode = prodCode("lib/reload-guard.mjs");
  check(
    "E-13 脏树判据只有一份（lib/state-read.mjs 的 baselineDiff）",
    !/file in current/.test(reloadCode) &&
      !/file in current/.test(reloadGuardCode) &&
      /baselineDiff\(/.test(reloadCode) &&
      /baselineDiff\(/.test(reloadGuardCode) &&
      /export function baselineDiff\(/.test(prodCode("lib/state-read.mjs")),
    "",
  );
  check(
    "E-13 扫描能抓住手写三类集合（自检）",
    /file in current/.test(withoutComments("const removed = Object.keys(files).filter((file) => !(file in current));")),
    "",
  );

  // E-14 baseline 路径：全树（根 *.mjs/*.js + GATED_DIRS）必须调 baselinePathOf，不得自己
  // join/resolve 文件名。唯一豁免：lib/state-read.mjs——BASELINE_FILE 的定义处/唯一出处。
  // （报错文案里的文件名不算拼装：判据只认 join/resolve 形态，文案不命中。）
  const baselineAssembled = productionFiles()
    .map((file) => ({ rel: file.slice(PLUGIN.length + 1).split("\\").join("/"), src: readFileSync(file, "utf8") }))
    .filter((item) => item.rel !== "lib/state-read.mjs")
    .filter((item) => /(?:join|resolve)\([^)\n]*\.gate-baseline\.json/.test(withoutComments(item.src)))
    .map((item) => item.rel);
  check(
    "E-14 baseline 路径只由 baselinePathOf 拼（全树，唯一豁免 lib/state-read.mjs）",
    baselineAssembled.length === 0,
    baselineAssembled.join("、"),
  );
  check(
    "E-14 gate/reload 调 baselinePathOf",
    /baselinePathOf\(/.test(prodCode("gate.mjs")) && /baselinePathOf\(/.test(prodCode("reload.mjs")),
    "",
  );
  check(
    "E-14 扫描能抓住 lib 里写回的旧拼装（自检）",
    /(?:join|resolve)\([^)\n]*\.gate-baseline\.json/.test(
      withoutComments('const p = join(pluginDir, ".gate-baseline.json");'),
    ),
    "",
  );

  // E-16 canary 哈希：唯一实现 = lib/state-read.mjs 的 canarySha（内部 createHash）。
  // 豁免：lib/state-read.mjs（它就是实现）；tables/mutate-check 只许调它，不许 createHash。
  const mutateSource = readFileSync(join(PLUGIN, "tests", "mutate-check.mjs"), "utf8");
  check(
    "E-16 canary 哈希只有一份（lib/state-read.mjs 的 canarySha）",
    /export function canarySha\(/.test(prodCode("lib/state-read.mjs")) &&
      !/createHash/.test(prodCode("tables.mjs")) &&
      !/createHash/.test(mutateSource) &&
      /canarySha\(/.test(prodCode("tables.mjs")) &&
      /canarySha\(/.test(mutateSource),
    "",
  );
  check("E-16 扫描能抓住 createHash（自检）", /createHash/.test(withoutComments('import { createHash } from "node:crypto";')), "");
  // 行为：canarySha 必须等于 self-check.json 登记的 sha256（改 canary 文件或口径都会红）。
  const canaryActual = canarySha(join(PLUGIN, "tests", "verify", "canaries.mjs"));
  const selfCheck = JSON.parse(readFileSync(join(PLUGIN, "tests", "self-check.json"), "utf8"));
  check(
    "E-16 canarySha 等于 self-check.json 的 sha256",
    canaryActual === selfCheck.sha256,
    `${canaryActual} vs ${selfCheck.sha256}`,
  );

  // E-18 今天日期：唯一实现 = lib/changelog.mjs 的 localTodayDate（本地时区偏移；2026-12-12 起不再固定 +08）。
  // 豁免：lib/changelog.mjs（它就是唯一实现）；两个根 CLI 只许调它。
  check(
    "E-18 今天日期只有一份（lib/changelog.mjs 的 localTodayDate）",
    !/Date\.now\(\) \+ 8/.test(prodCode("changelog.mjs")) &&
      !/Date\.now\(\) \+ 8/.test(prodCode("release.mjs")) &&
      /localTodayDate\(/.test(prodCode("changelog.mjs")) &&
      /localTodayDate\(/.test(prodCode("release.mjs")) &&
      /export function localTodayDate\(/.test(prodCode("lib/changelog.mjs")),
    "",
  );
  check(
    "E-18 扫描能抓住手写 +8（自检）",
    /Date\.now\(\) \+ 8/.test(withoutComments("const d = new Date(Date.now() + 8 * 3600 * 1000);")),
    "",
  );

}

async function block_S14_p5() {
  // ===== 批 P5：只导出能力，不导出数据（2026-12-10） =====
  // 五个数据表删除导出后，名字只许留在 owner 文件里；消费方再 import/重写同名表 → 红。
  // 局限：把表换个名字在本地重写抓不到（删导出后没有名字可扫）——这一半只能靠评审，见报告。
  const dataExports = [
    ["LABEL_TO_KIND", "lib/confirm.mjs"],
    ["TOOL_FACE", "lib/tool-face.mjs"],
    ["SHELL_TOOLS", "lib/shell-tools.mjs"],
    ["STATUSES", "lib/node-tables.mjs"],
    ["LINK_ORDER", "lib/links.mjs"],
    // P6/P7：新删的裸导出（owner 之外只许 0 次；"" = 已整名删除、无 owner）。
    ["KIND_LABELS", "lib/confirm.mjs"],
    ["LINK_TYPES", "lib/links.mjs"],
    ["NODE_KINDS", "lib/node-tables.mjs"],
    ["FIELD_WEIGHTS", "lib/text.mjs"],
    ["DOC_NAMES", "lib/doc-refs.mjs"],
    ["EXTERNAL_DOC_NAMES", "lib/doc-refs.mjs"],
    ["ID_FORMAT", "lib/graph-check.mjs"],
    ["SCOPE_RE", "lib/scope.mjs"],
    ["LIB_WRITERS", "lib/layers.mjs"],
    ["RESERVED_DIRS", "lib/backup.mjs"],
    ["MARKER_LINE", "lib/reload.mjs"],
    ["NET_MODULES", "lib/policy-scan.mjs"],
    ["HOST_WHITELIST", ""],
    ["ENTRY_FILES", ""],
    ["HOST_GATED", ""],
  ];
  const leaked = dataExports.flatMap(([name, owner]) =>
    productionFiles()
      .map((file) => ({
        rel: file.slice(PLUGIN.length + 1).split("\\").join("/"),
        code: codeOnly(readFileSync(file, "utf8")),
      }))
      .filter((item) => item.rel !== owner)
      .filter((item) => new RegExp(`\\b${name}\\b`).test(item.code))
      .map((item) => `${name} → ${item.rel}`),
  );
  check("P5 数据表只留在 owner 文件里（消费方不 import 表）", leaked.length === 0, leaked.join("；"));
  check(
    "P5 扫描能抓住消费方 import 表（自检）",
    /\bLABEL_TO_KIND\b/.test(withoutComments('import { LABEL_TO_KIND } from "./confirm.mjs";')) &&
      /\bSTATUSES\b/.test(withoutComments("const s = STATUSES;")),
    "",
  );
  // 能力侧：删表之后消费方仍要能拿到同样的判断。
  check(
    "P5 kindOfLabel（含旧别名「继续型」，未知 undefined）",
    kindOfLabel("验证型") === "verification" &&
      kindOfLabel("继续型") === "continuation" &&
      kindOfLabel("乱写") === undefined,
    "",
  );
  check(
    "P5 protocolLabels 只给协议五类标签（含别名，不含 mixed）",
    protocolLabels().includes("验证型") &&
      protocolLabels().includes("继续型") &&
      !protocolLabels().includes("不确定/混合"),
    protocolLabels().join("、"),
  );
  check(
    "P5 toolFaceNames / expectedToolNames（维护模式才多维护工具）",
    toolFaceNames().includes("memory_search") &&
      !expectedToolNames().includes("memory_restore") &&
      expectedToolNames({ maintenance: true }).includes("memory_restore"),
    "",
  );
  check(
    "P5 shellToolNames / isShellToolName",
    shellToolNames().includes("ps") && isShellToolName("pwsh") && !isShellToolName("write"),
    shellToolNames().join(","),
  );
  check("P5 isStatus", isStatus("active") && isStatus("archived") && !isStatus("nope"), "");
  check(
    "P5 linkRank（未知兜底 9）",
    linkRank("contradicts") === 0 && linkRank("supersedes") === 4 && linkRank("nope") === 9,
    "",
  );

  // P6：六个 A 档能力（删表后的出口，行为与原表同义）。
  check(
    "P6 correctableKinds / kindLabel",
    correctableKinds().length === 6 &&
      correctableKinds().includes("mixed") &&
      kindLabel("mixed") === "不确定/混合" &&
      kindLabel("nope") === "nope",
    correctableKinds().join(","),
  );
  check(
    "P6 isLinkType（supersedes 不是手工类型）",
    isLinkType("supports") && !isLinkType("supersedes") && !linkTypes().includes("supersedes"),
    "",
  );
  check(
    "P6 isNodeKind / nodeKinds（area 不是知识 kind）",
    isNodeKind("fact") && !isNodeKind("area") && nodeKinds().length === 4,
    nodeKinds().join(","),
  );
  check("P6 fieldNames / fieldWeight", fieldNames().length === 4 && fieldWeight("key") === 4 && fieldWeight("nope") === 0, "");
  check("P6 docNames / isDocName", docNames().includes("手册") && isDocName("手册") && !isDocName("待办"), docNames().join("、"));
  check(
    "P6 externalDocNames / isExternalDocName",
    externalDocNames().includes("待办") && isExternalDocName("导航") && !isExternalDocName("手册"),
    externalDocNames().join("、"),
  );
  check(
    "P6 hostGatedNames（宿主三件 + shell 类）",
    ["write", "edit", "ps"].every((name) => hostGatedNames().includes(name)),
    hostGatedNames().join(","),
  );
  // P6-C：DEFAULT_RULES 表保留；合并/校验/回退收进 rulesWithOverrides / fallbackRules 这一处。
  // 红例：让 rulesWithOverrides 忽略传入（直接回 DEFAULT_RULES）→ label/priority 两条红。
  const customRules = {
    kinds: DEFAULT_RULES.kinds.map((kind, at) => (at === 0 ? { ...kind, label: "写作型" } : { ...kind })),
    priority: ["production"],
  };
  const mergedRules = rulesWithOverrides(customRules);
  check(
    "P6-C rulesWithOverrides 合并 + 回退原因一处",
    mergedRules.kinds[0].label === "写作型" &&
      mergedRules.priority[0] === "production" &&
      mergedRules.fallback === "" &&
      rulesWithOverrides({}).fallback.includes("回退") &&
      fallbackRules("读不到").fallback === "读不到",
    `${mergedRules.kinds[0]?.label}/${mergedRules.priority[0]}/${mergedRules.fallback}`,
  );
  // P6-C：升级清单表保留在 lib/upgrade.mjs；gate 只能经 upgradePlan() 取。
  const upgradeLeak = productionFiles()
    .map((file) => file.slice(PLUGIN.length + 1).split("\\").join("/"))
    .filter((rel) => rel !== "lib/upgrade.mjs")
    .filter((rel) => /\b(UPGRADE_CHECKS|UPGRADE_LIVE)\b/.test(codeOnly(prodCode(rel))));
  check(
    "P6-C 升级清单表只留在 lib/upgrade.mjs（gate 走 upgradePlan）",
    upgradeLeak.length === 0 &&
      !/\b(UPGRADE_CHECKS|UPGRADE_LIVE)\b/.test(codeOnly(prodCode("gate.mjs"))) &&
      /upgradePlan\(/.test(codeOnly(prodCode("gate.mjs"))),
    upgradeLeak.join("、"),
  );

  // R3：lib 只准读。扫描只看 lib/ 下的写盘调用；冻结名单只准减少（2026-11-24）。
  const libFiles = walk(join(PLUGIN, "lib"), "")
    .filter((rel) => rel.endsWith(".mjs"))
    .map((rel) => ({ rel: `lib/${rel}`, src: readFileSync(join(PLUGIN, "lib", rel), "utf8") }));
  const writeProblems = libWriteProblems(libFiles);
  check("lib 里只有冻结名单在写盘（只准减少）", writeProblems.length === 0, writeProblems.join("；"));
  check(
    "lib 写盘扫描能抓住新写点",
    libWriteProblems([{ rel: "lib/new.mjs", src: 'writeText("a", "b");' }]).length === 1,
    "",
  );

}

async function block_S15_schema_harness() {
const root = freshRoot("static-guards");
  try {
    const h = makeHarness(root);
    const names = h.names();
    const badSchema = names.filter((name) => {
      const schema = h.schema(name);
      return (
        schema === undefined ||
        schema.type !== "object" ||
        schema.properties === null ||
        typeof schema.properties !== "object" ||
        !Array.isArray(schema.required)
      );
    });
    check(
      "每个工具的 parameters 都是 object schema（含 properties/required）",
      badSchema.length === 0,
      badSchema.join("、"),
    );

    const hints = {
      memory_search: ["query"],
      memory_read: ["id"],
      memory_write: ["kind"],
      memory_area: ["action", "区名"],
      memory_cite: ["id"],
      memory_link: ["from", "targets", "note"],
      memory_unlink: ["from", "id"],
      memory_test: ["id"],
      diary_write: ["hook"],
    };
    const accepted = [];
    const vague = [];
    for (const name of names) {
      let message = "";
      try {
        await h.call(name, {});
        accepted.push(name);
        continue;
      } catch (error) {
        message = String(error?.message ?? error);
      }
      const hint = hints[name];
      if (hint !== undefined && !hint.some((word) => message.includes(word))) {
        vague.push(`${name}: ${message}`);
      }
    }
    check("每个工具空参数都会报错", accepted.length === 0, accepted.join("、"));
    check("空参数错误里带参数名", vague.length === 0, vague.slice(0, 3).join("；"));

    // 崩溃提示：TDZ 只说"不能访问"，不说该改什么；这一层把修法附上。
    check(
      "TDZ 崩溃会指出修法",
      errorHint("Cannot access 'x' before initialization").includes("模块顶层"),
      errorHint("Cannot access 'x' before initialization"),
    );
    check("认不出的崩溃不附会", errorHint("别的错误") === "", errorHint("别的错误"));

    // 头注释依赖对账：注释是资产，失真的注释会让读代码的人（包括评审）按不存在的接口推理。
    // 表面取自真实工厂（与 index.js 的组装同源），不是另抄一份清单——清单也会漂。
    const surfaceLedger = createLedger({ graphPath: join(root, "graph.json") });
    const surfaces = {
      ledger: surfaceLedger,
      areas: createAreas({ ledger: surfaceLedger }),
    };
    const claims = productionFiles().flatMap((file) => {
      const rel = file.slice(PLUGIN.length + 1).split("\\").join("/");
      return headerDependencyClaims(readFileSync(file, "utf8")).map((claim) => ({ ...claim, file: rel }));
    });
    const drift = depProblems(claims, surfaces);
    check("头注释依赖的器官方法都在实际接口上", drift.organ.length === 0, drift.organ.slice(0, 5).join("；"));
    check("头注释点名的 lib 文件存在且含该符号", drift.lib.length === 0, drift.lib.slice(0, 5).join("；"));
    check(
      "头注释依赖：合成注释能解析出目标与方法",
      JSON.stringify(headerDependencyClaims("// 依赖：ledger 的 byKeyOf/live/append、lib/model 的 normKey。")) ===
        '[{"target":"ledger","names":["byKeyOf","live","append"]},{"target":"lib/model","names":["normKey"]}]',
      JSON.stringify(headerDependencyClaims("// 依赖：ledger 的 byKeyOf/live/append、lib/model 的 normKey。")),
    );
    // 两条检查自己也要能红：假的依赖必须被点出来，否则「全绿」只是没查。
    check(
      "依赖检查能抓住不存在的器官方法",
      depProblems([{ file: "假文件.mjs", target: "ledger", names: ["archived"] }], surfaces).organ.length === 1,
      "",
    );
    check(
      "依赖检查能抓住不存在的 lib 文件",
      depProblems([{ file: "假文件.mjs", target: "lib/replay", names: ["normKey"] }], surfaces).lib.length === 1,
      "",
    );

    // data 边：声明图在 lib/contracts.mjs；扫描面 = 每行 refs 的文件 + 声明 NEEDS 的五个守卫。
    // 不再手挑第二个清单——refs 就是声明面；调用点与 refs 的对账在 call-sites 里做。
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function block_S16_contracts() {
const root = freshRoot("static-guards");
  try {
    const sourceOf = (rel) => readFileSync(join(PLUGIN, rel), "utf8");
    const consumers = [
      ["lib/backup-guard.mjs", NEEDS],
      ["lib/write-guard.mjs", WRITE_NEEDS],
      ["lib/doc-guard.mjs", DOC_NEEDS],
      ["lib/changelog-guard.mjs", CHANGELOG_NEEDS],
      ["lib/docs-backup.mjs", DOCS_NEEDS],
    ];
    const allSources = productionFiles().map((abs) => ({
      file: abs.slice(PLUGIN.length + 1).split("\\").join("/"),
      source: readFileSync(abs, "utf8"),
    }));
    // 2026-12-07：forbid 扫全树（声明面 lib/contracts.mjs 除外——表里写着 forbid 的正文，扫它等于自指）；
    // needs/reads 仍只挂在五个守卫上。
    const allModulesByFile = new Map(
      allSources.filter((item) => item.file !== "lib/contracts.mjs").map((item) => [item.file, item]),
    );
    for (const [file, needs] of consumers) {
      const prev = allModulesByFile.get(file) ?? { file, source: sourceOf(file) };
      allModulesByFile.set(file, { ...prev, needs, reads: needs.map((need) => need.key) });
    }
    const allModules = [...allModulesByFile.values()];
    const realModules = allModules;
    // 根 CLI 不在 modules 里：给它们一份 sources，消费者接线在 checkContracts 里核（2026-12-06）。
    const sources = {
      "gate.mjs": sourceOf("gate.mjs"),
      "reload.mjs": sourceOf("reload.mjs"),
      "check-injection.mjs": sourceOf("check-injection.mjs"),
      "index.js": sourceOf("index.js"),
      "graph-stats.mjs": sourceOf("graph-stats.mjs"),
      "diary.mjs": sourceOf("diary.mjs"),
      "lib/gate-steps.mjs": sourceOf("lib/gate-steps.mjs"),
    };
    const base = { outputs: OUTPUTS, modules: allModules, sources, shapes: SHAPES, authorities: AUTHORITIES, kinds: KINDS };
    const baseProblems = checkContracts(base);
    check("契约图：workspace.root 基线绿", baseProblems.length === 0, baseProblems.join("；"));
    check(
      "契约图：forbid 扫全树（声明面除外）",
      allModules.length === productionFiles().length - 1,
      `${allModules.length} vs ${productionFiles().length - 1}`,
    );
    check("契约图：15 行已登记", Object.keys(OUTPUTS).length === 15, String(Object.keys(OUTPUTS).length));
    // 2026-12-07：调用点投影与 refs 对账——漏声明、过期声明都红。
    const callProblems = callSiteProblems(OUTPUTS, allSources);
    check("契约图：调用点都已声明", callProblems.length === 0, callProblems.join("；"));
    const undeclaredCaller = callSiteProblems({ "session.id": { ...OUTPUTS["session.id"], refs: [] } }, allSources);
    check(
      "契约图：未声明的调用点会被点出",
      undeclaredCaller.some((item) => item.includes("未在 refs 声明")),
      undeclaredCaller.join("；"),
    );
    const staleRef = callSiteProblems(
      {
        "session.id": {
          ...OUTPUTS["session.id"],
          refs: [...OUTPUTS["session.id"].refs, { file: "lib/limitless.mjs", what: "过期条目" }],
        },
      },
      allSources,
    );
    check("契约图：过期 refs 会被点出", staleRef.some((item) => item.includes("声明过期")), staleRef.join("；"));
    // 2026-12-06：形状/归属/kind 是白名单（不是黑名单）——表里出现未登记的词汇就该红。
    const vocabProblems = checkContracts({ outputs: OUTPUTS, modules: [], sources, shapes: SHAPES, authorities: AUTHORITIES, kinds: KINDS })
      .filter((item) => item.includes("白名单") || item.includes("KINDS"));
    check("契约图：表里的形状/归属/kind 都在白名单", vocabProblems.length === 0, vocabProblems.join("；"));
    const vocabBogus = checkContracts({
      outputs: { ...OUTPUTS, bogus: { shape: "abs-path/v9", authority: "nobody", kind: "weird", producer: "lib/paths.mjs" } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
      kinds: KINDS,
    }).filter((item) => item.includes("白名单"));
    check("契约图：白名单拦截拼错/未登记", vocabBogus.length === 2, vocabBogus.join("；"));
    const kindBogus = checkContracts({
      outputs: { ...OUTPUTS, "profile.patch": { ...OUTPUTS["profile.patch"], kind: "weird" } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
      kinds: KINDS,
    }).filter((item) => item.includes("KINDS"));
    check("契约图：kind 必须在白名单", kindBogus.length === 1, kindBogus.join("；"));
    check(
      "契约图：五处消费者声明同形",
      consumers.every(([, needs]) => needs.every((need) => OUTPUTS[need.id]?.shape === need.shape)),
      consumers.map(([file]) => file).join("、"),
    );
    // 2026-12-06：登记了 refs 就必须核到「真的接上」；空数组、核不到、没调用都红。
    const consumerProblems = baseProblems.filter(
      (item) => item.includes("consumers") || item.includes("消费者") || item.includes("接上"),
    );
    check("契约图：消费者都真的接上", consumerProblems.length === 0, consumerProblems.join("；"));
    const emptyConsumers = checkContracts({
      outputs: { ...OUTPUTS, "profile.patch": { ...OUTPUTS["profile.patch"], refs: [] } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
      kinds: KINDS,
    });
    check("契约图：空 refs（消费者）被拒", emptyConsumers.some((item) => item.includes("refs")), emptyConsumers.join("；"));
    const missingConsumer = checkContracts({
      outputs: { ...OUTPUTS, "profile.patch": { ...OUTPUTS["profile.patch"], refs: [{ file: "nope.mjs", what: "x" }] } },
      modules: [],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
    });
    check("契约图：核不到消费者就红", missingConsumer.some((item) => item.includes("核不了接线")), missingConsumer.join("；"));
    // import 不是推导：只 import 常量不算第二生产者；裸用才算（2026-12-06）。
    const importOnly = checkContracts({
      outputs: OUTPUTS,
      modules: [{ file: "lib/other.mjs", source: "import { sessionIdOf } from '../lib/host-text.mjs';\n" }],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
    });
    check("契约图：import 不算自己推导", !importOnly.some((item) => item.includes("自己推导")), importOnly.join("；"));
    const rawUse = checkContracts({
      outputs: OUTPUTS,
      modules: [{ file: "lib/other.mjs", source: "const s = agent?.session?.id;\n" }],
      sources,
      shapes: SHAPES,
      authorities: AUTHORITIES,
    });
    check("契约图：裸用仍被抓", rawUse.some((item) => item.includes("自己推导")), rawUse.join("；"));
    check(
      "契约图：profile.patch 的 CLI 生产者返回绝对路径",
      isAbsolute(profilePatchPath({ DSH_PROFILE_DIR: process.cwd() })) && profilePatchPath({}) === "",
      String(profilePatchPath({ DSH_PROFILE_DIR: process.cwd() })),
    );
    // 2026-12-06：契约冒烟——登记的输出必须真的产出那个形状（每行一条 probe）。
    const smokeIds = new Set(SMOKES.map((item) => item.id));
    check(
      "契约冒烟：每行都有 probe",
      SMOKES.length === Object.keys(OUTPUTS).length && Object.keys(OUTPUTS).every((id) => smokeIds.has(id)),
      `${SMOKES.length}/${Object.keys(OUTPUTS).length}`,
    );
    for (const { id, probe } of SMOKES) {
      let ok = false;
      let detail = "";
      try {
        ok = probe() === true;
      } catch (error) {
        detail = String(error?.message ?? error);
      }
      check(`契约冒烟：${id}`, ok, detail);
    }

    // 2026-12-05 收口：契约表只剩 data 边的消费面；这五条是 all-text 侧的唯一性，
    // 扫全部生产文件（不只 realModules），新文件抄一份旧写法也会红。
    const relOf = (file) => file.slice(PLUGIN.length + 1).split("\\").join("/");
    const productionRel = productionFiles().map((file) => ({ file, rel: relOf(file) }));
    const offendersOf = (pattern, except) => {
      const excepts = Array.isArray(except) ? except : [except];
      return productionRel
        .filter(({ rel }) => !excepts.includes(rel))
        .filter(({ file }) => pattern.test(withoutComments(readFileSync(file, "utf8"))))
        .map(({ rel }) => rel);
    };

    // 2026-12-07：数据根提示文件（memory-root.json）只许 lib/paths.mjs 按名读写；别处出现即算第二来源。
    const hintOffenders = offendersOf(/memory-root\.json|ROOT_HINT_FILE/, ["lib/paths.mjs", "lib/contracts.mjs"]);
    check("提示文件只在 paths 一处", hintOffenders.length === 0, hintOffenders.slice(0, 5).join("、"));
    check("提示文件检查能抓住别处读取", /memory-root\.json/.test('const p = "memory-root.json";'), "");

    // 2026-12-09（HS-6）：「插件树往上三层」的推断已删（workspaceRootOf 不存在了）。
    // 工作区根只许从宿主服务惰性取（lib/guard-path 的 workspaceRootProvider）；
    // 任何文件再出现 workspaceRootOf( 都是退回推断——旧白名单一并撤销。
    const wsCallers = workspaceRootViolations(
      productionFiles().map((file) => ({ file: relOf(file), source: readFileSync(file, "utf8") })),
    );
    check("契约图：没有任何 workspaceRootOf 调用（三层推断已删）", wsCallers.length === 0, wsCallers.slice(0, 5).join("、"));
    check(
      "契约图：旧白名单文件再调 workspaceRootOf 也点出",
      workspaceRootViolations([
        { file: "lib/guard-path.mjs", source: "export function workspaceRootOf(p) {}" },
        { file: "organs/guards.mjs", source: "const r = workspaceRootOf(pluginDir);" },
      ]).length === 2,
      "",
    );

    const pathOffenders = offendersOf(/\.replace\(\/\\\\\/g/, "lib/guard-path.mjs");
    check("路径分隔符归一只有 guard-path 一处", pathOffenders.length === 0, pathOffenders.slice(0, 5).join("、"));
    // contracts.mjs 是声明面，里面就写着这个正则——扫它等于自指，跳过；生产模块才算消费者。
    const keyOffenders = offendersOf(/scope[^\n]{0,40}\\u0000/, ["lib/model.mjs", "lib/contracts.mjs"]);
    check("key 槽只有 model.keyIndex 一处", keyOffenders.length === 0, keyOffenders.slice(0, 5).join("、"));
    const writeOffenders = offendersOf(/writeTextAtomic\(/, "lib/atomic.mjs");
    check("覆盖写只有 atomic 的 checked 入口", writeOffenders.length === 0, writeOffenders.slice(0, 5).join("、"));

    const pageOffenders = ["tools/search.mjs", "domains/recall.mjs", "tools/relations.mjs", "domains/relations.mjs"]
      .flatMap((rel) => [10, 20, 8].filter((n) => bareNumberIn(sourceOf(rel), n)).map((n) => `${rel}:${n}`));
    check("页参数只在 limits 一处（10/20/8）", pageOffenders.length === 0, pageOffenders.join("、"));
    const cacheOffenders = [
      ["organs/usage.mjs", [512]],
      ["organs/turn-kind.mjs", [512, 60000]],
      ["index.js", [512]],
      ["organs/injection.mjs", [60000]],
      ["organs/areas.mjs", [60000]],
      ["organs/diary.mjs", [30000]],
    ].flatMap(([rel, nums]) => nums.filter((n) => bareNumberIn(sourceOf(rel), n)).map((n) => `${rel}:${n}`));
    check("缓存容量只在 limits 一处（512/60000/30000）", cacheOffenders.length === 0, cacheOffenders.join("、"));

    // 工具名清单：tools/*.mjs 各自声明 name（与 TOOL_FACE 双向核对在 guards 套件），
    // 这里钉「别处不得再抄一份数组形态的名单」——index 只 import、不重列。
    const toolNameArrays = productionRel
      .filter(({ rel }) => rel !== "lib/tool-face.mjs" && !rel.startsWith("tools/"))
      .filter(({ file }) => {
        const code = withoutComments(readFileSync(file, "utf8"));
        return [...code.matchAll(/\[[^\]]*\]/g)].some((match) => {
          const names = new Set([...match[0].matchAll(/["']((?:memory|diary)_[a-z_]+)["']/g)].map((m) => m[1]));
          return names.size >= 2;
        });
      })
      .map(({ rel }) => rel);
    check("工具名清单只在 tool-face 一处（数组形态）", toolNameArrays.length === 0, toolNameArrays.slice(0, 5).join("、"));

    // forbid 正则本身要能命中旧写法：只声明不验证，等于把「禁止」写成注释。
    const oldPathStyle = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: 'const rel = relative(a, b).replace(/\\\\/g, "/");' }],
    });
    check(
      "契约图：抓手写路径归一",
      oldPathStyle.some((item) => item.includes("自己推导 path.canon")),
      oldPathStyle.join("；"),
    );
    const oldKeyStyle = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: 'const slot = `${scope}\\u0000${normKey(key)}`;' }],
    });
    check(
      "契约图：抓手拼 key 槽",
      oldKeyStyle.some((item) => item.includes("自己推导 key.normalized")),
      oldKeyStyle.join("；"),
    );
    const plainWrite = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: "writeTextAtomic(path, text);" }],
    });
    check(
      "契约图：抓 plain 覆盖写",
      plainWrite.some((item) => item.includes("自己推导 write.text")),
      plainWrite.join("；"),
    );

    const reads = new Set();
    const proxy = new Proxy(
      {
        markerPath: join(root, ".gate-marker"),
        pluginDir: root,
        backupsDir: join(root, "backups"),
        snapshotFn: () => {},
        workspaceRoot: root,
      },
      {
        get(target, key) {
          if (typeof key === "string") reads.add(key);
          return target[key];
        },
      },
    );
    createBackupGuard(proxy);
    check(
      "契约图：backup-guard 真的读了 workspaceRoot",
      NEEDS.every((need) => reads.has(need.key)),
      [...reads].join(","),
    );

    const raw = checkContracts({
      ...base,
      modules: [...realModules, { file: "lib/other.mjs", source: "const s = agent?.session?.id;" }],
    });
    check("契约图：抓原始推导", raw.some((item) => item.includes("自己推导")), raw.join("；"));

    const needsModule = { file: consumers[0][0], source: sourceOf(consumers[0][0]), needs: consumers[0][1], reads: [] };
    const missing = checkContracts({ ...base, modules: [needsModule] });
    check("契约图：抓漏接", missing.some((item) => item.includes("漏接")), missing.join("；"));

    const bumped = {
      ...OUTPUTS,
      "workspace.root": { ...OUTPUTS["workspace.root"], shape: "abs-path/v2" },
    };
    const shape = checkContracts({ outputs: bumped, modules: realModules });
    check("契约图：抓形状升版", shape.some((item) => item.includes("形状")), shape.join("；"));

    const same = checkContracts({
      outputs: {
        ...OUTPUTS,
        "workspace.base": {
          shape: "abs-path/v1",
          authority: "host",
          producer: "organs/guards.mjs",
          distinct: "",
        },
      },
      modules: realModules,
    });
    check("契约图：抓同形同归属", same.some((item) => item.includes("同形状同归属")), same.join("；"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function block_S17_claims() {
  // 11. 声明锁：注释里的承诺 ↔ 断言（2026-12-10 判据 2）。
  // 三向：声明原句还在、断言名还在、活树里没有表外的承诺注释。
  {
    const lockPath = join(PLUGIN, "tests", "claims-lock.json");
    let lock = null;
    let parseError = "";
    try {
      lock = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch (error) {
      parseError = `声明锁表读不出来（${String(error?.message ?? error).slice(0, 120)}）`;
    }
    const shape = parseError === "" ? claimShapeProblems(lock) : [];
    check("声明锁：表可读且形状合法", parseError === "" && shape.length === 0, parseError || shape.join("；"));

    const claims = Array.isArray(lock?.claims) ? lock.claims : [];
    const exempt = Array.isArray(lock?.exempt) ? lock.exempt : [];
    const all = [...claims, ...exempt];

    // 判定面：活树 *.mjs（根 + GATED_DIRS），不含 tests/ 与 backups/。
    const relOf = (file) => file.slice(PLUGIN.length + 1).split("\\").join("/");
    const prod = productionFiles()
      .filter((file) => file.endsWith(".mjs"))
      .map((file) => ({ rel: relOf(file), src: readFileSync(file, "utf8") }));
    const textOf = new Map(prod.map((item) => [item.rel, item.src]));

    const gone = all
      .filter((entry) => !String(textOf.get(String(entry?.file ?? "")) ?? "").includes(String(entry?.quote ?? "")))
      .map((entry) => `${entry?.file}:${entry?.line ?? "?"}`);
    check(
      "声明锁：登记的声明都还在源码里",
      gone.length === 0,
      `${gone.join("；")}。注释删了/改了就同步删表；表漂了就不再是判断，只剩清单。`,
    );

    const mutateText = readFileSync(join(PLUGIN, "tests", "mutate-check.mjs"), "utf8");
    const suiteText = new Map();
    const unpaired = [];
    for (const entry of claims) {
      for (const assert of Array.isArray(entry?.asserts) ? entry.asserts : []) {
        if (typeof assert?.mutation === "string" && assert.mutation !== "") {
          if (!mutateText.includes(`"${assert.mutation}"`)) {
            unpaired.push(`${entry?.file}: 变异用例不见了「${assert.mutation}」`);
          }
          continue;
        }
        const suite = String(assert?.suite ?? "");
        if (suite === "") continue;
        if (!suiteText.has(suite)) {
          try {
            suiteText.set(suite, readFileSync(join(PLUGIN, suite), "utf8"));
          } catch {
            suiteText.set(suite, "");
          }
        }
        if (!suiteText.get(suite).includes(`"${String(assert?.name ?? "")}"`)) {
          unpaired.push(`${entry?.file}: ${suite} 里找不到断言「${assert?.name ?? "?"}」`);
        }
      }
    }
    check(
      "声明锁：每条声明都有成对断言",
      unpaired.length === 0,
      `${unpaired.join("；")}。断言改名/删了要么改表，要么把承诺从注释里删掉。`,
    );

    const hits = promiseComments(prod);
    const uncovered = uncoveredClaims(hits, all);
    check(
      "声明锁：活树里的承诺注释都已登记或豁免",
      uncovered.length === 0,
      `${uncovered
        .map((hit) => `${hit.file}:${hit.line} ${hit.text}`)
        .join("；")}。新增承诺：给它找一条会因承诺破坏而红的断言再登记；指不出就改成事实描述。`,
    );

    // 安全剧场：规则被改坏时「零命中」照样成立。喂一条表外承诺必须被看见。
    const fake = promiseComments([{ rel: "lib/synthetic-claim.mjs", src: "// 这两处必须一致。\n" }]);
    check(
      "声明锁：表外新增承诺会红（自检）",
      fake.length === 1 && uncoveredClaims(fake, all).length === 1,
      JSON.stringify(fake),
    );
  }
}

export const blocks = [
  {
    name: "S1-imports",
    asserts: [
      "生产代码只 import node: 与相对路径",
      "导入白名单能抓住裸包名",
    ],
    run: async () => {
      await prologue();
      await block_S1_imports();
    },
  },
  {
    name: "S2-immunity",
    asserts: [
      "运行期层不 import immunity（验证工作台只进 CLI/测试）",
      "immunity 引入扫描能抓住运行期 import（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S2_immunity();
    },
  },
  {
    name: "S3-spread",
    asserts: [
      "运行期层不整体展开实参（...args / ...op 不接 .）",
      "整体展开实参扫描能抓红并点名文件（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S3_spread();
    },
  },
  {
    name: "S4-host-mentions",
    asserts: [
      "运行期层提宿主包名必须引用 host-contracts.mjs#HC-x",
      "host-contracts 引用都必须落在台账里（无悬空）",
      "宿主包名引用扫描能抓红并点名（自检）",
      "宿主包名引用扫描放行带引用的文件（自检）",
      "删掉一条 HC 后台账引用变悬空（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S4_host_mentions();
    },
  },
  {
    name: "S5-bijection",
    asserts: [
      "host-contracts 条目与代码引用双向齐（no-consumer / no-owner）",
      "双射扫描能抓 no-consumer 与 no-owner（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S5_bijection();
    },
  },
  {
    name: "S6-cjk",
    asserts: [
      "运行期层不拿中文文案当分支判据（豁免 2 条：文档格式解析）",
      "中文判据豁免表只登记文档格式标记，且每条写 why",
      "中文文案判据扫描能抓红、且豁免只按文件+字面量生效（自检）",
      "文件名请走 lib/paths.mjs 的能力函数",
      "文件名扫描能抓住裸写（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S6_cjk();
    },
  },
  {
    name: "S7-revision",
    asserts: [
      "compact/keep 字面量各自只在定义处（两个枚举各自单源）",
      "取代方式字面量扫描能抓住并点名文件（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S7_revision();
    },
  },
  {
    name: "S8-schema-enum",
    asserts: [
      "tools schema 的 enum 只引用常量（不写字面量）",
      "schema enum 字面量扫描能抓住并点名（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S8_schema_enum();
    },
  },
  {
    name: "S9-calls",
    asserts: [
      "调用表扫描器冒烟：1 条导入边 + 1 个使用点",
      "运行期层没有孤儿导入（导入零使用）",
      "孤儿导入扫描能抓住只导入不用（自检）",
      "运行期层没有未豁免的 computed call（禁动态派发）",
      "computed call 扫描能抓住并放行属性调用（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S9_calls();
    },
  },
  {
    name: "S10-kind-area",
    asserts: [
      "运行期层 kind 值语境没有 area 字面量（单源 isAreaNode/AREA_KIND，豁免 0）",
      "kind=area 字面量扫描能抓住并放行第二语义（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S10_kind_area();
    },
  },
  {
    name: "S11-status-labels",
    asserts: [
      "运行期层状态语境没有 active/superseded/archived 字面量（单源 node-tables，豁免 1）",
      "状态字面量扫描能抓住状态语境并放行 state/常量（自检）",
      "kind 中文标签只在宿主（根 *.js 里零字面量）",
      "kind 标签扫描能抓住写回 client（自检）",
      "日期形状正则只许出现在 lib/changelog.mjs（唯一日期入口）",
      "日期形状判据扫描能抓住第二份（自检）",
      "唯一日期入口内部仍有形状判据（豁免不是空条目）",
    ],
    run: async () => {
      await prologue();
      await block_S11_status_labels();
    },
  },
  {
    name: "S12-uniqueness",
    asserts: [
      "E-04 关系类型排除只有一份",
      "E-04 tools/relations 的 enum 走 linkTypes()",
      "E-04 links 的判据是三个函数",
      "E-04 扫描能抓住旧写法（自检）",
      "E-15 悬空计数只有一份",
      "E-15 ledger 与 migrate 都调 countDangling(nodes)",
      "E-17 pidAlive 只有一份且导出在 mutation-lock",
      "E-17 ledger 反向 import pidAlive",
      "E-06 截断标记字面量只在 post-execute（ps 0 处）",
      "E-11 recall 不手写尾注条件",
      "E-11 尾注文案只在 hiddenHintOf",
      "E-19 gate-report 的变异解析走 parseMutationTable",
      "E-19 扫描能抓住旧解析块（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S12_uniqueness();
    },
  },
  {
    name: "S13-p45",
    asserts: [
      "E-12 日记文件名判据只有一份（lib/diary-write.mjs）",
      "E-12 扫描能抓住 diary.mjs 里的第二份（自检）",
      "E-13 脏树判据只有一份（lib/state-read.mjs 的 baselineDiff）",
      "E-13 扫描能抓住手写三类集合（自检）",
      "E-14 baseline 路径只由 baselinePathOf 拼（全树，唯一豁免 lib/state-read.mjs）",
      "E-14 gate/reload 调 baselinePathOf",
      "E-14 扫描能抓住 lib 里写回的旧拼装（自检）",
      "E-16 canary 哈希只有一份（lib/state-read.mjs 的 canarySha）",
      "E-16 扫描能抓住 createHash（自检）",
      "E-16 canarySha 等于 self-check.json 的 sha256",
      "E-18 今天日期只有一份（lib/changelog.mjs 的 localTodayDate）",
      "E-18 扫描能抓住手写 +8（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S13_p45();
    },
  },
  {
    name: "S14-p5",
    asserts: [
      "P5 数据表只留在 owner 文件里（消费方不 import 表）",
      "P5 扫描能抓住消费方 import 表（自检）",
      "P5 kindOfLabel（含旧别名「继续型」，未知 undefined）",
      "P5 protocolLabels 只给协议五类标签（含别名，不含 mixed）",
      "P5 toolFaceNames / expectedToolNames（维护模式才多维护工具）",
      "P5 shellToolNames / isShellToolName",
      "P5 isStatus",
      "P5 linkRank（未知兜底 9）",
      "P6 correctableKinds / kindLabel",
      "P6 isLinkType（supersedes 不是手工类型）",
      "P6 isNodeKind / nodeKinds（area 不是知识 kind）",
      "P6 fieldNames / fieldWeight",
      "P6 docNames / isDocName",
      "P6 externalDocNames / isExternalDocName",
      "P6 hostGatedNames（宿主三件 + shell 类）",
      "P6-C rulesWithOverrides 合并 + 回退原因一处",
      "P6-C 升级清单表只留在 lib/upgrade.mjs（gate 走 upgradePlan）",
      "lib 里只有冻结名单在写盘（只准减少）",
      "lib 写盘扫描能抓住新写点",
    ],
    run: async () => {
      await prologue();
      await block_S14_p5();
    },
  },
  {
    name: "S15-schema-harness",
    asserts: [
      "每个工具的 parameters 都是 object schema（含 properties/required）",
      "每个工具空参数都会报错",
      "空参数错误里带参数名",
      "TDZ 崩溃会指出修法",
      "认不出的崩溃不附会",
      "头注释依赖的器官方法都在实际接口上",
      "头注释点名的 lib 文件存在且含该符号",
      "头注释依赖：合成注释能解析出目标与方法",
      "依赖检查能抓住不存在的器官方法",
      "依赖检查能抓住不存在的 lib 文件",
    ],
    run: async () => {
      await prologue();
      await block_S15_schema_harness();
    },
  },
  {
    name: "S16-contracts",
    asserts: [
      "契约图：workspace.root 基线绿",
      "契约图：forbid 扫全树（声明面除外）",
      "契约图：15 行已登记",
      "契约图：调用点都已声明",
      "契约图：未声明的调用点会被点出",
      "契约图：过期 refs 会被点出",
      "契约图：表里的形状/归属/kind 都在白名单",
      "契约图：白名单拦截拼错/未登记",
      "契约图：kind 必须在白名单",
      "契约图：五处消费者声明同形",
      "契约图：消费者都真的接上",
      "契约图：空 refs（消费者）被拒",
      "契约图：核不到消费者就红",
      "契约图：import 不算自己推导",
      "契约图：裸用仍被抓",
      "契约图：profile.patch 的 CLI 生产者返回绝对路径",
      "契约冒烟：每行都有 probe",
      "提示文件只在 paths 一处",
      "提示文件检查能抓住别处读取",
      "契约图：没有任何 workspaceRootOf 调用（三层推断已删）",
      "契约图：旧白名单文件再调 workspaceRootOf 也点出",
      "路径分隔符归一只有 guard-path 一处",
      "key 槽只有 model.keyIndex 一处",
      "覆盖写只有 atomic 的 checked 入口",
      "页参数只在 limits 一处（10/20/8）",
      "缓存容量只在 limits 一处（512/60000/30000）",
      "工具名清单只在 tool-face 一处（数组形态）",
      "契约图：抓手写路径归一",
      "契约图：抓手拼 key 槽",
      "契约图：抓 plain 覆盖写",
      "契约图：backup-guard 真的读了 workspaceRoot",
      "契约图：抓原始推导",
      "契约图：抓漏接",
      "契约图：抓形状升版",
      "契约图：抓同形同归属",
      "契约冒烟：workspace.root",
      "契约冒烟：data.root",
      "契约冒烟：session.id",
      "契约冒烟：profile.patch",
      "契约冒烟：path.fileArg",
      "契约冒烟：path.canon",
      "契约冒烟：key.normalized",
      "契约冒烟：scope.shape",
      "契约冒烟：area.field",
      "契约冒烟：doc.owned",
      "契约冒烟：write.text",
      "契约冒烟：limits.page",
      "契约冒烟：registries",
      "契约冒烟：gate.inputs",
      "契约冒烟：fs.capability",
    ],
    run: async () => {
      await prologue();
      await block_S16_contracts();
    },
  },
  {
    name: "S17-claims",
    asserts: [
      "声明锁：表可读且形状合法",
      "声明锁：登记的声明都还在源码里",
      "声明锁：每条声明都有成对断言",
      "声明锁：活树里的承诺注释都已登记或豁免",
      "声明锁：表外新增承诺会红（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S17_claims();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
