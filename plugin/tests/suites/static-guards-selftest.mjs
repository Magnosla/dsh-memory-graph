// 结构守卫：导入白名单、schema 形状、空参数必报错、头注释依赖对账。
// 这三条以前只在手册 §3 的散文里；现在由测试盯着，谁回退谁红。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { check, errorHint, freshRoot, PLUGIN } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { checkAtomicWriters, headerDependencyClaims, isAllowedImport, sanitize } from "../../lib/policy-scan.mjs";
import { GATED_DIRS, RUNTIME_DIRS } from "../../lib/tree.mjs";
import { libWriteProblems } from "../../immunity/layer-rules.mjs";
import {
  EXEMPTION_REGISTRY,
  callChecker,
  checkAtomicWriterEntries,
  checkClaimsExempt,
  checkHostCtxLists,
  checkLibWriters,
  checkUntestedEntries,
  checkWhyTargets,
  checkZeroConsumerExempt,
  checkerUsage,
} from "../exemption-face.mjs";
import { FACTS, ZERO_CONSUMER_EXEMPT } from "../../immunity/tables/facts.mjs";
import { DECLARED_SURFACE } from "../../immunity/registry/declared-surface.mjs";
import { DERIVED_EVIDENCE_EXCEPTIONS } from "../decl/render.mjs";
import {
  checkCodeFaceExclusion,
  checkRenderDiaryFlat,
  checkRenderIndexStatusText,
} from "../exemption-face.mjs";
import { registryProblems, scanExemptions } from "../exemption-scan.mjs";
import { FACE_REGISTRY } from "../../immunity/registry/face-registry.mjs";
import { checkFaceRegistry } from "../face-registry-scan.mjs";
import { literalCheckNames } from "../../lib/check-names.mjs";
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
import { HOST_TOOL_FACE } from "../../immunity/tables/host-tool-face.mjs";
import { rewriteFaceTools } from "../../lib/rewrite-face.mjs";
import { checkHostTools } from "../host-tools-scan.mjs";
import { HOST_SERVICES } from "../../wire/host.mjs";

// 2026-12-13（批4b）：豁免表从各块里提到模块级——豁免面（S19）要拿它们跑条目侧校验
// （why 非空 / 目标存在），不能因为"定义在函数里"就只判表外红。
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
const REVISION_LITERAL_EXEMPT = [
  { file: "lib/node-tables.mjs", why: "REVISIONS（compact/keep）的定义处" },
  { file: "lib/links.mjs", why: "PLAN_KINDS（keep/update/create/drop）的定义处" },
  { file: "backup.mjs", why: "row.keep 是备份清单的输出标签（第三语义），不是枚举复制" },
];
const COMPUTED_CALL_EXEMPT = [{ file: "lib/verify/pool.mjs", line: 34, why: "worker 池按索引取任务回调（池分发），是必要形态" }];
const HOST_CTX_WHITELIST = ["index.js", "client.js"];
const HOST_CTX_EXEMPT = [
  { file: "check-injection.mjs", why: "体检入口：在自造的假 ctx 上跑一次 apply，只看组装面，不碰宿主" },
  { file: "lib/entry-surface.mjs", why: "入口面夹具：在假 ctx 上跑 apply，捕获组装面" },
];
// 2026-12-13（批6c）：代码面扫描排除的表——不是生产代码（变异数据），数据面由表登记管。
// 排除本身是一份豁免：它登记在 immunity/registry/exemption-registry.mjs，checker 在 S19 里跑
// （文件存在 + 已登记为表）。新增排除必须先登记，别在 productionFiles 里悄悄加一行。
const CODE_FACE_EXCLUDED_TABLES = [
  {
    file: "immunity/tables/mutations.mjs",
    symbol: "MUTATIONS",
    why: "变异数据（old/neu 里故意含 index.js、key 归一文本等），不是生产代码；代码面扫描跳过它，数据面由 DECLARED_SURFACE/tables-scan 管。",
  },
];

// covers-gap 不认 "*"（2026-12-04 已核），新文件必须点名——否则"全树静态检查"只是没分类。
export const covers = [
  "*",
  "lib/contracts.mjs",
  "lib/scope.mjs",
  "lib/call-sites.mjs",
  "immunity/tables/host-contracts.mjs",
  "lib/policy-scan.mjs",
  "tools/read.mjs",
  "domains/intake.mjs",
  "lib/tree.mjs",
  "immunity/layer-rules.mjs",
  "tools/search.mjs",
  "organs/usage.mjs",
  "lib/graph-check.mjs",
  "lib/paths.mjs",
  "lib/guard-path.mjs",
  "wire/host.mjs",
  "immunity/tables/host-tool-face.mjs",
  "tests/host-tools-scan.mjs",
  "immunity/tables/locks/claims-lock.json",
  "immunity/registry/face-registry.mjs",
  "immunity/registry/declared-surface.mjs",
  "immunity/registry/exemption-registry.mjs",
  "tests/face-registry-scan.mjs",
  "domains/recall.mjs",
  "lib/backup-guard.mjs",
  "lib/changelog-guard.mjs",
  "lib/changelog.mjs",
  "lib/check-names.mjs",
  "lib/confirm.mjs",
  "lib/diary-write.mjs",
  "lib/doc-guard.mjs",
  "lib/doc-refs.mjs",
  "lib/docs-backup.mjs",
  "lib/format.mjs",
  "lib/gate-report.mjs",
  "lib/links.mjs",
  "lib/mutation-lock.mjs",
  "lib/node-tables.mjs",
  "lib/recall-gate.mjs",
  "lib/reload-guard.mjs",
  "lib/rewrite-face.mjs",
  "lib/shell-tools.mjs",
  "lib/state-read.mjs",
  "lib/text.mjs",
  "lib/tool-face.mjs",
  "lib/turn-kind.mjs",
  "lib/write-guard.mjs",
  "organs/areas.mjs",
  "organs/ledger.mjs",
  "tools/ps.mjs",
  "tools/relations.mjs",
];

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
  // 目录清单只从 LAYERS 读（数据在 lib/tree.mjs，规则在 immunity/layer-rules.mjs）：手写清单漏过 domains
  // （2026-11-22 审计发现），扫描面缺一层等于守卫没管它。
  // 排除的表来自 CODE_FACE_EXCLUDED_TABLES（不是就地写死）——排除本身登记在豁免面，S19 跑它的 checker。
  const excludedTables = new Set(CODE_FACE_EXCLUDED_TABLES.map((entry) => entry.file));
  for (const dir of GATED_DIRS) {
    const base = join(PLUGIN, dir);
    for (const rel of walk(base, "")) {
      if (excludedTables.has(`${dir}/${rel}`)) continue;
      if (rel.endsWith(".mjs")) files.push(join(base, rel));
    }
  }
  return files;
}

// 改写面（2026-12-13）：可改写工具的工具名字面量只许出现在 lib/rewrite-face.mjs。
// 判据是「剥注释后的字符串字面量」：注释里解释 grep/glob 不算第二处；面外再写一行
// `exec?.name === "glob"` 就会被点名。entries: [{ rel, src }]（src 已是剥注释的代码）。
function rewriteFaceLiteralHits(entries, tools) {
  return entries.flatMap(({ rel, src }) =>
    tools.flatMap((tool) => (src.includes(`"${tool}"`) || src.includes(`'${tool}'`) ? [`${rel}:${tool}`] : [])),
  );
}

// 声明锁（2026-12-10 判据 2）：注释里「A 与 B 必须一致 / 共用这一份」式承诺，
// 必须指出成对断言（测试名 + 套件，或 mutate-check 的变异用例）；指不出就改注释。
// 收的是「两个东西必须一样」的承诺；对象同一性（同一份文件/字节/记录）与过去时缺陷回顾
// 不算承诺，逐条登记在 immunity/tables/locks/claims-lock.json 的 exempt 里并写理由。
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

  // ===== 2026-12-13（宿主工具面）：工具名/参数名/渲染标记的声明面 = lib/host-tool-face.mjs =====
  // 旧规则把工具名抄在 HC-3 的 hostTools 里、只认 `.name === "<tool>"` 一种写法；现在工具面单独成表，
  // 判据在 tests/host-tools-scan.mjs（纯函数，输入全注入）：no-decl / no-consumer / no-live / crossFace / shape。
  // 宿主注册集与宿主版本没有静态实况：环境没给（DSH_HOST_TOOLS / DSH_HOST_VER）时出报告行，不静默。
  const formatHostToolProblems = (list) =>
    list.length === 0 ? "" : `${list.slice(0, 5).join("；")}${list.length > 5 ? `；…共 ${list.length} 条` : ""}`;
  function hostRegisteredFromEnv() {
    const raw = String(process.env.DSH_HOST_TOOLS ?? "").trim();
    return raw === "" ? null : raw.split(",").map((name) => name.trim()).filter((name) => name !== "");
  }
  function hostVersionFromEnv() {
    const raw = String(process.env.DSH_HOST_VER ?? "").trim();
    return raw === "" ? null : raw;
  }
  const hostToolsReport = checkHostTools({
    table: HOST_TOOL_FACE,
    contracts: HOST_CONTRACTS,
    runtimeSources: runtimeSpreadSources,
    rewriteTools: rewriteFaceTools(),
    shellTools: shellToolNames(),
    toolFace: toolFaceNames(),
    hostRegistered: hostRegisteredFromEnv(),
    hostVer: hostVersionFromEnv(),
    expectedHostVer: HOST_CONTRACTS.find((contract) => contract.id === "HC-3")?.assumedAt?.hostVer ?? null,
  });
  for (const line of hostToolsReport.report) console.log(`  宿主工具面报告：${line}`);
  check("宿主工具面：表形状（tool 唯一、args/why/读取点齐备）", hostToolsReport.shape.length === 0, formatHostToolProblems(hostToolsReport.shape));
  check("宿主工具面：运行期提到的工具名/参数/渲染标记都在面里（no-decl 为空）", hostToolsReport.noDecl.length === 0, formatHostToolProblems(hostToolsReport.noDecl));
  check("宿主工具面：每条都有消费者（no-consumer 为空）", hostToolsReport.noConsumer.length === 0, formatHostToolProblems(hostToolsReport.noConsumer));
  check("宿主工具面：宿主注册集覆盖表（no-live 为空；注册集不可得时只报告）", hostToolsReport.noLive.length === 0, formatHostToolProblems(hostToolsReport.noLive));
  check("宿主工具面：与 REWRITE_FACE / SHELL_TOOLS / TOOL_FACE / 契约交叉一致（crossFace 为空）", hostToolsReport.crossFace.length === 0, formatHostToolProblems(hostToolsReport.crossFace));

  // ===== 七条判据的注入式自检（合成表/合成源证红）=====
  const syntheticEntry = (over = {}) => ({
    tool: "ghost",
    hostPackage: null,
    args: [],
    plugin: { rewrites: false, shell: false, registers: false },
    argsReaders: [],
    contract: null,
    why: "自检合成条目",
    ...over,
  });
  const scanSynthetic = (over = {}) =>
    checkHostTools({
      table: [syntheticEntry()],
      contracts: [],
      runtimeSources: [],
      rewriteTools: [],
      shellTools: [],
      toolFace: [],
      hostRegistered: ["ghost"],
      ...over,
    });

  const ghostTool = scanSynthetic({ table: [], runtimeSources: [{ rel: "lib/synthetic-tool.mjs", src: 'if (exec?.name === "ghost") {}' }] });
  check("宿主工具面：比较未登记工具名 → no-decl（自检）", ghostTool.noDecl.some((line) => line.includes("ghost")), ghostTool.noDecl.join("；"));

  const ghostArg = scanSynthetic({
    table: [syntheticEntry({ tool: "glob", args: ["pattern"], argsReaders: ["lib/glob-guard.mjs"] })],
    runtimeSources: [{ rel: "lib/synthetic-arg.mjs", src: "const p = args.pattern;" }],
  });
  const argAllowed = scanSynthetic({
    table: [syntheticEntry({ tool: "glob", args: ["pattern"], argsReaders: ["lib/glob-guard.mjs"] })],
    runtimeSources: [{ rel: "lib/glob-guard.mjs", src: "const p = args.pattern;" }],
  });
  check("宿主工具面：参数读取点在名单外 → no-decl；在名单内 → 放行（自检）", ghostArg.noDecl.some((line) => line.includes("pattern")) && argAllowed.noDecl.length === 0, ghostArg.noDecl.join("；"));

  const markerContract = [{ id: "HC-4", hostPackage: "pkg", renderMarkers: ["Found ("] }];
  const ghostMarker = scanSynthetic({ contracts: markerContract, runtimeSources: [{ rel: "lib/synthetic-marker.mjs", src: "const m = /Found (\\d+)/.exec(text);" }] });
  const markerAllowed = scanSynthetic({ contracts: markerContract, runtimeSources: [{ rel: "lib/synthetic-marker.mjs", src: "// 契约见 host-contracts.mjs#HC-4\nconst m = /Found (\\d+)/.exec(text);" }] });
  check("宿主工具面：渲染标记没引用契约 → no-decl；带引用 → 放行（自检）", ghostMarker.noDecl.some((line) => line.includes("Found")) && markerAllowed.noDecl.length === 0, ghostMarker.noDecl.join("；"));

  const ghostConsumer = scanSynthetic({ table: [syntheticEntry({ tool: "ghost" })] });
  const ghostReader = scanSynthetic({ table: [syntheticEntry({ tool: "ghost", argsReaders: ["lib/missing-reader.mjs"] })] });
  check("宿主工具面：零消费者 / argsReader 不存在 → no-consumer（自检）", ghostConsumer.noConsumer.some((line) => line.includes("ghost")) && ghostReader.noConsumer.some((line) => line.includes("missing-reader")), ghostReader.noConsumer.join("；"));

  const missingHost = scanSynthetic({ hostRegistered: ["other"] });
  const unreportedHost = scanSynthetic({ hostRegistered: null });
  check("宿主工具面：注册集缺工具 → no-live；注册集不可得 → 报告行（自检）", missingHost.noLive.some((line) => line.includes("ghost")) && unreportedHost.noLive.length === 0 && unreportedHost.report.length > 0, missingHost.noLive.join("；"));

  const crossCases = [
    scanSynthetic({ rewriteTools: ["ghost"] }),
    scanSynthetic({ shellTools: ["ghost"] }),
    scanSynthetic({ toolFace: ["ghost"] }),
    scanSynthetic({ table: [syntheticEntry({ tool: "ghost", plugin: { rewrites: false, shell: false, registers: true } })] }),
    scanSynthetic({ table: [syntheticEntry({ tool: "ghost", contract: "HC-99" })] }),
    scanSynthetic({ contracts: [{ id: "HC-3", hostPackage: "pkg", hostToolFace: true }] }),
  ];
  check("宿主工具面：交叉面六类红证都能抓（自检）", crossCases.every((item) => item.crossFace.length === 1), crossCases.map((item) => item.crossFace.join("；")).join(" | "));

  const shapeCases = [scanSynthetic({ table: [syntheticEntry(), syntheticEntry()] }), scanSynthetic({ table: [syntheticEntry({ why: "" })] })];
  check("宿主工具面：形状问题（tool 重复、why 空）→ shape（自检）", shapeCases[0].shape.length >= 1 && shapeCases[1].shape.length >= 1, shapeCases.map((item) => item.shape.join("；")).join(" | "));

  const verMismatch = scanSynthetic({ hostVer: "9.9.9", expectedHostVer: "0.2.2-rc.5" });
  check("宿主工具面：hostVer 不匹配 → 报告行，不判红（自检）", verMismatch.report.some((line) => line.includes("hostVer")) && verMismatch.crossFace.length === 0, verMismatch.report.join("；"));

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
  const revisionLiteralHits = (entries) => {
    const hits = [];
    for (const { rel, src } of entries) {
      if (REVISION_LITERAL_EXEMPT.some((item) => item.file === rel)) continue;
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
  // 2026-12-13（批4b）：原 STATUS_LITERAL_EXEMPT（lib/node-tables.mjs，恰 1 条）已删——判据实测 0 命中
  // （node-tables 也 0），豁免在保护空气、计数断言在保护豁免本身。若将来状态字面量回到状态语境，这条会红。
  const STATUS_LITERAL_RE = /(?:\.status|\bstatus)\s*(?:===|!==|==|!=|\?\?|=|:)\s*["'](?:active|superseded|archived)["']/;
  const statusLiteralHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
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
    "运行期层状态语境没有 active/superseded/archived 字面量（零豁免）",
    statusLiteralHitsReal.length === 0,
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

  // 改写面（2026-12-13）：哪些工具可改写、用哪个摘要器，只在 lib/rewrite-face.mjs。
  // 红例：面外再写一行工具名判断（index.js 或 post-execute-rewrite.mjs 里 `exec?.name === "glob"`）。
  const faceTools = rewriteFaceTools();
  const rewriteFaceHits = rewriteFaceLiteralHits(
    ["index.js", "lib/post-execute-rewrite.mjs"].map((rel) => ({ rel, src: prodCode(rel) })),
    faceTools,
  );
  check("改写面外的工具名字面量 0 处（成员只在面里）", rewriteFaceHits.length === 0, `${rewriteFaceHits.join("、")}。改写成员只在 REWRITE_FACE；面外出现即第二实现：收进面或删掉`);
  check(
    "改写面扫描能抓住面外第二处（自检）",
    rewriteFaceLiteralHits([{ rel: "index.js", src: 'if (exec?.name === "glob") {}' }], faceTools).length === 1 &&
      rewriteFaceLiteralHits([{ rel: "index.js", src: 'if (exec?.name === "read") {}' }], faceTools).length === 0,
    "自检：注入一行面外工具名应被抓；抓不到说明扫描退化了",
  );
  check(
    "改写面成员非空且工具名唯一",
    faceTools.length > 0 && new Set(faceTools).size === faceTools.length,
    faceTools.join("、"),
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
    ["LIB_WRITERS", "immunity/layer-rules.mjs"],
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

  // 2026-12-13（批4 ③）：冻结名单的条目侧走豁免面的共享校验器（file/checker 的索引在
  // tests/exemption-face.mjs，判据在 immunity/layer-rules.mjs::libWriterDrift）：目标存在（no-live）、
  // 仍被使用（无过期）、每条 why、cap=1。上面那条是"反向"（新写点→红）。
  {
    const writerCtx = { sources: libFiles.map(({ rel, src }) => ({ file: rel, src })), exists: (rel) => existsSync(join(PLUGIN, rel)) };
    const writerEntry = EXEMPTION_REGISTRY.find((entry) => entry.id === "lib.layers.LIB_WRITERS");
    const problems = callChecker(writerEntry, writerCtx);
    check(
      "lib 写盘冻结名单：目标存在/仍被使用/why/cap 都成立",
      problems.length === 0,
      `${problems.join("；")}。这属于「豁免本身腐烂」：文件没了→改名单；不再写盘→删条目；缺理由→补 LIB_WRITER_WHY；条目多于 1→先确认是不是第二个写实现。`,
    );
    // 自检（合成源，先看到红）：三条判据各喂一个坏条目，必须被同一个 checker 点出来。
    const ghost = callChecker(writerEntry, { entries: [{ file: "lib/ghost-writer.mjs", why: "x" }], sources: [], exists: () => false });
    check("lib 写盘冻结名单 canary：目标不存在会被点出来", ghost.some((line) => line.includes("目标不存在")), JSON.stringify(ghost));
    const unused = callChecker(writerEntry, {
      entries: [{ file: "lib/atomic.mjs", why: "x" }],
      sources: [{ file: "lib/atomic.mjs", src: "export const noWrite = 1;\n" }],
      exists: () => true,
    });
    check("lib 写盘冻结名单 canary：不再写盘会被点出来", unused.some((line) => line.includes("已不被使用")), JSON.stringify(unused));
    const noWhy = callChecker(writerEntry, {
      entries: [{ file: "lib/atomic.mjs", why: "   " }],
      sources: [{ file: "lib/atomic.mjs", src: 'writeText("a", "b");\n' }],
      exists: () => true,
    });
    check("lib 写盘冻结名单 canary：缺 why 会被点出来", noWhy.some((line) => line.includes("缺 why")), JSON.stringify(noWhy));
    const overCap = callChecker(writerEntry, {
      entries: [
        { file: "lib/atomic.mjs", why: "x" },
        { file: "lib/second-writer.mjs", why: "y" },
      ],
      sources: [
        { file: "lib/atomic.mjs", src: 'writeText("a", "b");\n' },
        { file: "lib/second-writer.mjs", src: 'writeText("c", "d");\n' },
      ],
      exists: () => true,
    });
    check("lib 写盘冻结名单 canary：第二条写者会被 cap 挡住", overCap.some((line) => line.includes("上限")), JSON.stringify(overCap));
  }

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

// 2026-12-13（批6a）：graph-check「复用 validateGraph 同一份规则」转正用的字面量判据。
// 只看 validateNode 的函数体（到第一个顶层 `}`），要求体内真的调 validateGraphDetails；
// 不做行为对拍——行为对拍会把"两处各写一遍"也放过（结果一样不代表同一份实现）。
const validateNodeReusesGraphDetails = (source) => {
  const body = /export function validateNode\b[\s\S]*?\n\}/.exec(String(source));
  return body !== null && /validateGraphDetails\s*\(/.test(body[0]);
};

async function block_S17_claims() {
  // 11. 声明锁：注释里的承诺 ↔ 断言（2026-12-10 判据 2）。
  // 三向：声明原句还在、断言名还在、活树里没有表外的承诺注释。
  {
    const lockPath = join(PLUGIN, "immunity", "tables", "locks", "claims-lock.json");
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

    const mutateText = readFileSync(join(PLUGIN, "immunity", "tables", "mutations.mjs"), "utf8");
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

    // 2026-12-13（批6a）：graph-check「复用 validateGraph 同一份规则」从豁免转正。
    // 字面量级静态断言（不做行为对拍）：validateNode 体内必须真的调 validateGraphDetails，
    // 否则两处规则就分家了——注释说的「同一份」才有东西可依。
    {
      const graphCheckSource = readFileSync(join(PLUGIN, "lib", "graph-check.mjs"), "utf8");
      check(
        "声明锁：validateNode 复用 validateGraphDetails（同一份规则）",
        validateNodeReusesGraphDetails(graphCheckSource),
        "validateNode 体内没有再调 validateGraphDetails——两处规则会分家：让它转调，或把注释里的「复用…同一份规则」删掉",
      );
      // 红证（合成源）：体内不转调的 validateNode 必须被抓住；转调的放行。
      const fakeBroken = "export function validateNode(node) {\n  return [];\n}\n";
      const fakeGood = "export function validateNode(node) {\n  return validateGraphDetails({ version: 1, nodes: [node] });\n}\n";
      check(
        "声明锁 canary：validateNode 不转调 validateGraphDetails 会被抓住",
        validateNodeReusesGraphDetails(fakeBroken) === false && validateNodeReusesGraphDetails(fakeGood) === true,
        JSON.stringify({ broken: validateNodeReusesGraphDetails(fakeBroken), good: validateNodeReusesGraphDetails(fakeGood) }),
      );
    }

    // 安全剧场：规则被改坏时「零命中」照样成立。喂一条表外承诺必须被看见。
    const fake = promiseComments([{ rel: "lib/synthetic-claim.mjs", src: "// 这两处必须一致。\n" }]);
    check(
      "声明锁：表外新增承诺会红（自检）",
      fake.length === 1 && uncoveredClaims(fake, all).length === 1,
      JSON.stringify(fake),
    );
  }
}

async function block_S18_host_door() {
  // ===== 2026-12-13（宿主门）：宿主服务名与取法各一处 =====
  // 规则一：运行期文件（剥注释/字符串/正则后）出现裸 `ctx`，而文件不在白名单 → 红并点名 文件:行。
  //   白名单 = index.js / client.js / wire/*。client.js 在列：它是浏览器侧入口，ctx 形状是
  //   slots / remote，与宿主端不是同一套；它也不能 import wire/host.mjs（客户端包单独打包）。
  //   两个夹具豁免：check-injection.mjs 与 lib/entry-surface.mjs 在自造的假 ctx 上跑 apply，
  //   捕获组装面，不是摸宿主；豁免条目下面还要复核「假 ctx 还在」，避免豁免发霉。
  // 规则二：serviceOf 的定义只许在 wire/host.mjs；client.js 豁免（同一份浏览器侧实现，
  //   进不了服务端门）。规则三：ctx.get 也只许在门里（client.js 豁免）——index / host-edge 必须走 serviceOf。
  // 规则四：门外的 serviceOf 调用不传服务名字面量，名字一律从 HOST_SERVICES 取。
  const relOf = (abs) => abs.slice(PLUGIN.length + 1).split("\\").join("/");
  const hostDoorSources = productionFiles()
    .map((abs) => ({ rel: relOf(abs), src: readFileSync(abs, "utf8") }))
    .filter(({ rel }) => !rel.startsWith("immunity/"));
  const serviceOfExempt = (rel) => rel === "wire/host.mjs" || rel === "client.js";
  const hostDoorWhitelisted = (rel) =>
    HOST_CTX_WHITELIST.includes(rel) || rel.startsWith("wire/") || HOST_CTX_EXEMPT.some((item) => item.file === rel);
  const lineOf = (code, index) => code.slice(0, index).split("\n").length;

  const bareCtxHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
      if (hostDoorWhitelisted(rel)) return [];
      const code = codeOnly(String(src));
      return [...code.matchAll(/\bctx\b/g)].map((match) => `${rel}:${lineOf(code, match.index)}`);
    });
  const bareCtxReal = bareCtxHits(hostDoorSources);
  check(
    "宿主接触：裸 ctx 只在白名单（index/client/wire）",
    bareCtxReal.length === 0,
    `${bareCtxReal.slice(0, 8).join("；")}${bareCtxReal.length > 8 ? `；…共 ${bareCtxReal.length} 处` : ""}。宿主对象只许在组合根与门里；别的文件拿注入端口`,
  );
  // 判据自身要能红：lib 里一行裸 ctx 必须被抓并点名；白名单、夹具、注释、字符串放行。
  const ctxCanary = bareCtxHits([
    { rel: "lib/synthetic-ctx.mjs", src: "const c = ctx;" },
    { rel: "wire/synthetic-ctx.mjs", src: "const c = ctx;" },
    { rel: "index.js", src: "const c = ctx;" },
    { rel: "client.js", src: "const c = ctx;" },
    { rel: "check-injection.mjs", src: "const ctx = {};" },
    { rel: "lib/synthetic-ctx.mjs", src: "// 注释里的 ctx 不算\nconst x = 1;" },
    { rel: "lib/synthetic-ctx.mjs", src: 'const s = "ctx";' },
  ]);
  check(
    "裸 ctx 扫描能抓红、放行白名单与夹具（自检）",
    ctxCanary.length === 1 && ctxCanary[0] === "lib/synthetic-ctx.mjs:1",
    ctxCanary.join("；") || "一条都没抓到",
  );

  const serviceOfDefHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
      if (serviceOfExempt(rel)) return [];
      const code = codeOnly(String(src));
      const hits = [];
      for (const pattern of [/\bfunction\s+serviceOf\b/g, /\bserviceOf\s*=(?!=)/g]) {
        for (const match of code.matchAll(pattern)) hits.push(`${rel}:${lineOf(code, match.index)} ${match[0].trim()}`);
      }
      return hits;
    });
  const serviceOfDefReal = serviceOfDefHits(hostDoorSources);
  check(
    "serviceOf 只在 wire/host.mjs 定义",
    serviceOfDefReal.length === 0,
    `${serviceOfDefReal.slice(0, 5).join("；")}。第二份取法会各自演化：加一个服务只改一半，晚到的服务只有一半文件看得到`,
  );
  const serviceOfCanary = serviceOfDefHits([
    { rel: "lib/synthetic-door.mjs", src: "function serviceOf(ctx) { return ctx; }" },
    { rel: "lib/synthetic-door.mjs", src: "const serviceOf = (ctx) => ctx;" },
    { rel: "wire/host.mjs", src: "function serviceOf(ctx) { return ctx; }" },
    { rel: "client.js", src: "function serviceOf(ctx) { return ctx; }" },
  ]);
  check(
    "serviceOf 扫描能抓红、放行门与 client（自检）",
    serviceOfCanary.length === 2 && serviceOfCanary.every((hit) => hit.startsWith("lib/synthetic-door.mjs:1")),
    serviceOfCanary.join("；") || "一条都没抓到",
  );

  const ctxGetHits = (entries) =>
    entries.flatMap(({ rel, src }) => {
      if (serviceOfExempt(rel)) return [];
      const code = codeOnly(String(src));
      return [...code.matchAll(/\bctx\s*(?:\?\.|\.)\s*get\s*\(/g)].map(
        (match) => `${rel}:${lineOf(code, match.index)}`,
      );
    });
  const ctxGetReal = ctxGetHits(hostDoorSources);
  check(
    "宿主服务只经门取（别处无 ctx.get）",
    ctxGetReal.length === 0,
    `${ctxGetReal.slice(0, 5).join("；")}。取服务一律 serviceOf(ctx, HOST_SERVICES.x)`,
  );
  const ctxGetCanary = ctxGetHits([
    { rel: "lib/synthetic-get.mjs", src: 'const a = ctx.get("sessions");' },
    { rel: "lib/synthetic-get.mjs", src: 'const b = ctx?.get("sessions");' },
    { rel: "wire/host.mjs", src: 'const c = ctx.get("sessions");' },
    { rel: "client.js", src: 'const d = ctx.get("sessions");' },
  ]);
  check(
    "ctx.get 扫描能抓红、放行门与 client（自检）",
    ctxGetCanary.length === 2 && ctxGetCanary.every((hit) => hit.startsWith("lib/synthetic-get.mjs:1")),
    ctxGetCanary.join("；") || "一条都没抓到",
  );

  const literalServiceCalls = (entries) =>
    entries.flatMap(({ rel, src }) => {
      if (serviceOfExempt(rel)) return [];
      const code = withoutComments(String(src));
      return [...code.matchAll(/serviceOf\(\s*(?:ctx|host)\s*,\s*["'`]/g)].map(
        (match) => `${rel}:${lineOf(code, match.index)}`,
      );
    });
  const literalCallReal = literalServiceCalls(hostDoorSources);
  check(
    "门外的 serviceOf 调用不传名字字面量（走 HOST_SERVICES）",
    literalCallReal.length === 0,
    `${literalCallReal.slice(0, 5).join("；")}。名字的清单只有 HOST_SERVICES 一处`,
  );
  const literalCallCanary = literalServiceCalls([
    { rel: "index.js", src: 'const a = serviceOf(ctx, "sessions");' },
    { rel: "wire/host-edge.mjs", src: "const b = serviceOf(ctx, HOST_SERVICES.sessions);" },
  ]);
  check(
    "serviceOf 字面量扫描能抓红、放行常量（自检）",
    literalCallCanary.length === 1 && literalCallCanary[0] === "index.js:1",
    literalCallCanary.join("；") || "一条都没抓到",
  );

  const expectedServices = [
    "agents",
    "approval",
    "commands",
    "jobs",
    "profileContext",
    "sandboxPolicy",
    "sessionProjections",
    "sessions",
    "shell",
    "shellEnv",
    "webServer",
    "workingDirectory",
  ];
  check(
    "HOST_SERVICES 覆盖运行期用到的 12 个服务",
    JSON.stringify(Object.keys(HOST_SERVICES).sort()) === JSON.stringify(expectedServices),
    Object.keys(HOST_SERVICES).sort().join(","),
  );
  // 豁免不是空条目：client 侧那份取法还在、两个夹具的假 ctx 还在；否则豁免该删。
  const clientSource = readFileSync(join(PLUGIN, "client.js"), "utf8");
  const fixtureStillFake = HOST_CTX_EXEMPT.every((item) =>
    readFileSync(join(PLUGIN, item.file), "utf8").includes("const ctx"),
  );
  check(
    "白名单与夹具豁免不是空条目",
    clientSource.includes("function serviceOf") &&
      fixtureStillFake &&
      HOST_CTX_EXEMPT.every((item) => item.why.trim() !== ""),
    `client serviceOf=${clientSource.includes("function serviceOf")} fixtures=${fixtureStillFake}`,
  );
}

// 2026-12-13（批4）：豁免面 meta-scan——"能钉住"本身被钉住。
// 活树里的豁免形态必须登记在 EXEMPTION_REGISTRY；登记的 file/exportName/字段必须存在；
// 每个 pinned checker 本轮必须真的被调用（checkerUsage），并各有一条 canary 红证。
async function block_S19_exemptions() {
  const toRel = (abs) => abs.slice(PLUGIN.length + 1).split("\\").join("/");
  const jsonFiles = ["immunity/exemptions/untested.json", "immunity/tables/locks/claims-lock.json", "immunity/tables/spawn-read.json"].map((rel) => ({
    file: rel,
    data: JSON.parse(readFileSync(join(PLUGIN, rel), "utf8")),
  }));
  const jsonCache = new Map(jsonFiles.map((item) => [item.file, item.data]));
  const sources = [
    ...productionFiles().map((file) => ({ file: toRel(file), text: readFileSync(file, "utf8") })),
    ...walk(join(PLUGIN, "tests"), "")
      .filter((rel) => rel.endsWith(".mjs"))
      .map((rel) => ({ file: `tests/${rel}`, text: readFileSync(join(PLUGIN, "tests", rel), "utf8") })),
  ];
  const exists = (rel) => existsSync(join(PLUGIN, rel));
  const textOf = (rel) => readFileSync(join(PLUGIN, rel), "utf8");
  const jsonOf = (rel) => jsonCache.get(rel);
  const forms = scanExemptions({ sources, jsonFiles });
  const report = registryProblems({ forms, registry: EXEMPTION_REGISTRY, exists, textOf, jsonOf });
  check(
    "豁免面：活树里的豁免形态都已登记（新豁免不登记 → 红）",
    report.undeclared.length === 0,
    `${report.undeclared.join("；")}。这属于「新豁免没进豁免面」：先在 tests/exemption-face.mjs 登记 file/exportName|field、why、target/stale、checker，再由套件调用。`,
  );
  check(
    "豁免面：registry 指向的文件/符号/JSON 字段都存在（no-live）",
    report.noLive.length === 0,
    `${report.noLive.join("；")}。这属于「registry 自己腐烂」：豁免被删/改名后，索引条目也要删。`,
  );
  check(
    "豁免面：registry 条目 shape 合法（pinned 必须有 checker，字段闭合）",
    report.shape.length === 0,
    `${report.shape.join("；")}。这属于「豁免面自身失守」：shape 只收 id/file/exportName/field/why/target/stale/status/checker，不许 skip/exempt/trusted 自我豁免。`,
  );

  const pinned = EXEMPTION_REGISTRY.filter((entry) => entry.status === "pinned");
  const libSources = walk(join(PLUGIN, "lib"), "")
    .filter((rel) => rel.endsWith(".mjs"))
    .map((rel) => ({ file: `lib/${rel}`, src: readFileSync(join(PLUGIN, "lib", rel), "utf8") }));
  const untested = jsonCache.get("immunity/exemptions/untested.json") ?? {};
  const claimsLock = jsonCache.get("immunity/tables/locks/claims-lock.json") ?? {};
  const ctxFor = (id) => {
    if (id === "untested.entries") return { entries: untested.entries ?? [], exists };
    if (id === "lib.layers.LIB_WRITERS") return { sources: libSources, exists };
    if (id === "policy.ATOMIC_WRITERS") {
      return { entries: ["gate.mjs"], sources: [{ rel: "gate.mjs", src: sanitize(readFileSync(join(PLUGIN, "gate.mjs"), "utf8")) }], exists };
    }
    if (id === "facts.ZERO_CONSUMER_EXEMPT") return { entries: ZERO_CONSUMER_EXEMPT, facts: FACTS, limit: 2 };
    if (id === "static.CJK_BRANCH_EXEMPT") return { entries: CJK_BRANCH_EXEMPT, exists };
    if (id === "static.COMPUTED_CALL_EXEMPT") return { entries: COMPUTED_CALL_EXEMPT, exists };
    if (id === "static.REVISION_LITERAL_EXEMPT") return { entries: REVISION_LITERAL_EXEMPT, exists };
    if (id === "static.HOST_CTX_WHITELIST" || id === "static.HOST_CTX_EXEMPT") {
      return { whitelist: HOST_CTX_WHITELIST, exempt: HOST_CTX_EXEMPT, exists };
    }
    if (id === "claims.exempt") return { entries: claimsLock.exempt ?? [], textOf };
    if (id === "render.diary-flat" || id === "render.index-statusText") {
      return { exceptions: DERIVED_EVIDENCE_EXCEPTIONS, exists, sources: textOf };
    }
    if (id === "static.mutations-exclusion") {
      return { entries: CODE_FACE_EXCLUDED_TABLES, exists, declaredOwners: new Set(DECLARED_SURFACE.map((entry) => entry.owner)) };
    }
    return {};
  };
  const runnerProblems = [];
  for (const entry of pinned) {
    const result = callChecker(entry, ctxFor(entry.id));
    if (!Array.isArray(result)) runnerProblems.push(`${entry.id}：checker 没有返回问题数组`);
    else if (result.length > 0) runnerProblems.push(`${entry.id}：${result.slice(0, 3).join("；")}`);
  }
  check(
    "豁免面：每个 pinned checker 本轮都被调用且通过",
    runnerProblems.length === 0 && pinned.every((entry) => checkerUsage().includes(entry.id)),
    `${runnerProblems.join("；") || `pinned=${pinned.map((entry) => entry.id).join(",")}`}。这属于「登记了不跑」：pinned 的 checker 必须由某个套件在实况上调用；不能只写在表里。`,
  );
  check(
    "豁免面：pinned checker 没有空转（usage 覆盖全部 pinned）",
    pinned.every((entry) => checkerUsage().includes(entry.id)),
    `usage=${checkerUsage().join(",")}`,
  );

  // canary①：新豁免不登记 → 红。
  const undeclaredCanary = registryProblems({
    forms: scanExemptions({ sources: [{ file: "lib/synthetic-exempt.mjs", text: "const FOO_EXEMPT = [];\n" }] }),
    registry: EXEMPTION_REGISTRY,
    exists: () => true,
    textOf: () => "",
    jsonOf: () => ({}),
  });
  check(
    "豁免面 canary：未登记的 FOO_EXEMPT 会红",
    undeclaredCanary.undeclared.some((line) => line.includes("FOO_EXEMPT")),
    JSON.stringify(undeclaredCanary.undeclared),
  );
  // canary②：登记指向不存在的 export → 红。
  const ghostRegistry = [
    ...EXEMPTION_REGISTRY,
    { id: "ghost.export", file: "lib/synthetic-exempt.mjs", exportName: "GHOST_EXEMPT", why: "x", target: "exists", stale: "none", status: "pinned", checker: () => [] },
  ];
  const ghostReport = registryProblems({ forms: [], registry: ghostRegistry, exists: () => true, textOf: () => "", jsonOf: () => ({}) });
  check(
    "豁免面 canary：registry 指向不存在的符号会红",
    ghostReport.noLive.some((line) => line.includes("GHOST_EXEMPT")),
    JSON.stringify(ghostReport.noLive),
  );
  // canary③：合法条目 → 三项都空（放行）。
  const legalRegistry = [
    { id: "legal.exempt", file: "lib/synthetic-exempt.mjs", exportName: "LEGAL_EXEMPT", why: "x", target: "exists", stale: "none", status: "pinned", checker: () => [] },
  ];
  const legalReport = registryProblems({
    forms: scanExemptions({ sources: [{ file: "lib/synthetic-exempt.mjs", text: "const LEGAL_EXEMPT = [];\n" }] }),
    registry: legalRegistry,
    exists: () => true,
    textOf: () => "const LEGAL_EXEMPT = [];",
    jsonOf: () => ({}),
  });
  check(
    "豁免面 canary：合法条目放行",
    legalReport.undeclared.length === 0 && legalReport.noLive.length === 0 && legalReport.shape.length === 0,
    JSON.stringify(legalReport),
  );
  // canary④：条目自带 skip 字段 → shape 红（不许自我豁免）。
  const skipReport = registryProblems({
    forms: [],
    registry: [{ id: "ghost.skip", file: "immunity/layer-rules.mjs", exportName: "LIB_WRITERS", why: "x", target: "none", stale: "none", status: "pending", checker: null, skip: true }],
    exists: () => true,
    textOf: () => "const LIB_WRITERS = [];",
    jsonOf: () => ({}),
  });
  check(
    "豁免面 canary：条目不许自带 skip/exempt/trusted 字段",
    skipReport.shape.some((line) => line.includes("skip")),
    JSON.stringify(skipReport.shape),
  );
  // canary⑤⑥⑦：通用条目校验（why/目标）与 claims 原句防霉。
  const whyMissing = checkWhyTargets({ entries: [{ file: "lib/synthetic-exempt.mjs", why: "" }], exists: () => true });
  check(
    "豁免面 canary：条目缺 why 会被点出来",
    whyMissing.some((line) => line.includes("缺 why")),
    JSON.stringify(whyMissing),
  );
  const targetMissing = checkWhyTargets({ entries: [{ file: "lib/synthetic-exempt.mjs", why: "x" }], exists: () => false });
  check(
    "豁免面 canary：条目目标不存在会被点出来",
    targetMissing.some((line) => line.includes("目标不存在")),
    JSON.stringify(targetMissing),
  );
  const quoteGone = checkClaimsExempt({ entries: [{ file: "lib/tree.mjs", quote: "这句注释不存在", reason: "x" }], textOf: () => "const a = 1;" });
  check(
    "豁免面 canary：claims 原句消失会被点出来",
    quoteGone.some((line) => line.includes("原句已不在")),
    JSON.stringify(quoteGone),
  );
  const untestedKind = checkUntestedEntries({ entries: [{ file: "lib/tree.mjs", why: "x" }], exists: () => true });
  check(
    "豁免面 canary：untested 缺 kind 会被点出来",
    untestedKind.some((line) => line.includes("kind 必须是")),
    JSON.stringify(untestedKind),
  );
  // 批6c：渲染派生证据例外 + 代码面排除表 各一条合成红证。
  const renderExceptionGone = checkRenderDiaryFlat({ exceptions: [], exists: () => true, sources: () => "const x = 1;" });
  check(
    "豁免面 canary：diary 派生证据例外缺失会被点出来",
    renderExceptionGone.some((line) => line.includes("没有这条例外")),
    JSON.stringify(renderExceptionGone),
  );
  const renderEvidenceGone = checkRenderIndexStatusText({
    exceptions: [{ file: "index.js", why: "x" }],
    exists: () => true,
    sources: () => "const x = 1;",
  });
  check(
    "豁免面 canary：index 派生证据点消失会被点出来",
    renderEvidenceGone.some((line) => line.includes("证据点")),
    JSON.stringify(renderEvidenceGone),
  );
  const exclusionNotTable = checkCodeFaceExclusion({
    entries: [{ file: "immunity/tables/mutations.mjs", symbol: "MUTATIONS", why: "x" }],
    exists: () => true,
    declaredOwners: new Set(),
  });
  check(
    "豁免面 canary：代码面排除的表没登记为表会被点出来",
    exclusionNotTable.some((line) => line.includes("DECLARED_SURFACE")),
    JSON.stringify(exclusionNotTable),
  );

  // 删除的三条路径（用户 2026-12-13 追问：删豁免会不会卡死）+ 空表合法。
  // a) 豁免删了、目标还在 → 反向判据红（no-decl）；文案给两条路（恢复豁免 / 把目标也删或登记）。
  const undeclaredWriter = libWriteProblems([{ rel: "lib/new-writer.mjs", src: 'writeText("a", "b");' }]);
  check(
    "删除路径 canary：豁免删了、目标还在 → no-decl 红",
    undeclaredWriter.length === 1,
    `${undeclaredWriter.join("；")}。这属于「豁免被删但目标还在」：两条路——恢复豁免（并写 why），或把目标也删/改走 replaceText 等唯一入口。`,
  );
  const undeclaredAtomic = checkAtomicWriters([{ rel: "lib/x.mjs", src: 'import { writeText } from "./atomic.mjs";' }], new Set());
  check(
    "删除路径 canary：原子写白名单删空后表外写者会红",
    undeclaredAtomic.length === 1,
    `${undeclaredAtomic.join("；")}。这属于「豁免被删但目标还在」：恢复 ATOMIC_WRITERS 条目，或把该文件的 atomic import 改走 replaceText/删掉。`,
  );
  // b) 豁免还在、目标没了 → stale/no-live 红。
  const ghostWriter = checkLibWriters({ entries: [{ file: "lib/gone-writer.mjs", why: "x" }], sources: [], exists: () => false });
  check(
    "删除路径 canary：豁免还在、目标没了 → no-live 红",
    ghostWriter.some((line) => line.includes("目标不存在")),
    JSON.stringify(ghostWriter),
  );
  // c) 两者都删 → 绿（空表合法；不设 min-count）。
  const emptyLib = checkLibWriters({ entries: [], sources: [] });
  const emptyUntested = checkUntestedEntries({ entries: [], exists: () => true });
  const emptyAtomic = checkAtomicWriterEntries({ entries: [], sources: [] });
  check(
    "删除路径 canary：两者都删 → 绿（空表合法）",
    emptyLib.length === 0 && emptyUntested.length === 0 && emptyAtomic.length === 0,
    JSON.stringify({ lib: emptyLib, untested: emptyUntested, atomic: emptyAtomic }),
  );
  // 注册表本身删空也合法：无豁免 → 三项都空（不要求"至少一条"）。
  const emptyRegistry = registryProblems({ forms: [], registry: [], exists: () => true, textOf: () => "", jsonOf: () => ({}) });
  check(
    "豁免面 canary：registry 删空也合法（无豁免）",
    emptyRegistry.undeclared.length === 0 && emptyRegistry.noLive.length === 0 && emptyRegistry.shape.length === 0,
    JSON.stringify(emptyRegistry),
  );
}

async function block_S20_face_registry() {
  // FACE_REGISTRY：23 张表（前两轮审计 18 + 补审 5）的登记索引，只登记不改行为。
  // 实况面：immunity/tables/** 的 .mjs（全大写 const）+ 顶层 JSON（locks/*.json、spawn-read.json；
  //   failure-path.d/ 分片属于父表，不单列）+ lib/*-face.mjs + tests/*-face.mjs；
  //   另加 support（lib/paths、shell-tools、suite-names、layers、exemptions/untested）只做存在核对。
  const tableDir = join(PLUGIN, "immunity", "tables");
  const collect = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const next = join(dir, entry.name);
      return entry.isDirectory() ? collect(next) : [next];
    });
  const constSymbols = (text) => [...String(text).matchAll(/(?:^|\n)\s*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=/g)].map((match) => match[1]);
  const symbolsOf = (rel) => constSymbols(readFileSync(join(PLUGIN, rel), "utf8"));
  const live = [];
  for (const abs of collect(tableDir)) {
    const rel = `immunity/tables/${abs.slice(tableDir.length + 1).split("\\").join("/")}`;
    if (rel.endsWith(".mjs")) {
      live.push({ file: rel, symbols: symbolsOf(rel), kind: "table", self: rel === "immunity/registry/face-registry.mjs" });
    } else if (rel.endsWith(".json") && !rel.includes("/failure-path.d/")) {
      live.push({ file: rel, symbols: Object.keys(JSON.parse(readFileSync(join(PLUGIN, rel), "utf8"))), kind: "table" });
    }
  }
  for (const name of readdirSync(join(PLUGIN, "lib")).filter((entry) => entry.endsWith("-face.mjs"))) {
    live.push({ file: `lib/${name}`, symbols: symbolsOf(`lib/${name}`), kind: "table" });
  }
  for (const name of readdirSync(join(PLUGIN, "tests")).filter((entry) => entry.endsWith("-face.mjs"))) {
    live.push({ file: `tests/${name}`, symbols: symbolsOf(`tests/${name}`), kind: "table" });
  }
  for (const [file, symbols] of [
    ["lib/paths.mjs", ["entryFileNames"]],
    ["lib/shell-tools.mjs", ["SHELL_TOOLS"]],
    ["tests/suite-names.mjs", ["SUITE_NAMES"]],
    ["lib/tree.mjs", ["LAYERS"]],
    ["immunity/exemptions/untested.json", Object.keys(JSON.parse(readFileSync(join(PLUGIN, "immunity/exemptions/untested.json"), "utf8")))],
  ]) {
    live.push({ file, symbols, kind: "support" });
  }
  // 断言名清单：字面 check("…") ∪ 各套件 blocks[].asserts（只读文本，不 import suite-list——
  // 那会把 tests/suite-list.mjs 从「不可达测试脚本」变成可达，撞 test-owners 的不变量）。
  const suiteAsserts = [];
  for (const name of readdirSync(join(PLUGIN, "tests", "suites")).filter((entry) => entry.endsWith(".mjs"))) {
    const text = readFileSync(join(PLUGIN, "tests", "suites", name), "utf8");
    for (const block of text.matchAll(/asserts:\s*\[([\s\S]*?)\]/g)) {
      for (const match of block[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)) suiteAsserts.push(match[1]);
    }
  }
  const assertionNames = [...new Set([...literalCheckNames(PLUGIN), ...suiteAsserts])];
  const report = checkFaceRegistry({ registry: FACE_REGISTRY, liveTables: live, assertionNames });
  const short = (list) => (list.length === 0 ? "" : `${list.slice(0, 5).join("；")}${list.length > 5 ? `；…共 ${list.length} 条` : ""}`);
  check("FACE_REGISTRY：实况表都登记（no-decl 为空）", report.noDecl.length === 0, short(report.noDecl));
  check("FACE_REGISTRY：登记都指向存在的表/导出（no-live/no-owner 为空）", report.noLive.length === 0 && report.noOwner.length === 0, short([...report.noLive, ...report.noOwner]));
  check("FACE_REGISTRY：checks 的 checker 都是真实断言名", report.checkerProblems.length === 0, short(report.checkerProblems));
  check("FACE_REGISTRY：表形状（mode/checks/why/id/exportName|field）", report.shape.length === 0, short(report.shape));

  // 红证①：合成实况表未登记 → no-decl。
  const undeclared = checkFaceRegistry({
    registry: FACE_REGISTRY,
    liveTables: [...live, { file: "immunity/tables/new-table.mjs", symbols: ["NEW_TABLE"], kind: "table" }],
    assertionNames,
  });
  check("FACE_REGISTRY：合成实况表未登记 → no-decl（自检）", undeclared.noDecl.some((line) => line.includes("new-table.mjs")), undeclared.noDecl.join("；"));
  // 红证①b：L2 登记目录不得进实况面。
  const l2Live = checkFaceRegistry({ registry: FACE_REGISTRY, liveTables: [...live, { file: "immunity/registry/face-registry.mjs", symbols: ["FACE_REGISTRY"], kind: "table" }], assertionNames });
  check("FACE_REGISTRY：L2 登记目录不得进实况面（自检）", l2Live.noDecl.some((line) => line.includes("immunity/registry")), l2Live.noDecl.join("；"));
  // 红证②：合成 registry 指向不存在的文件 / 符号。
  const fake = (over = {}) => ({ id: "X", file: "lib/missing.mjs", exportName: "X", mode: "enforced", checks: { noDecl: null, noConsumer: null, exists: null, canary: null }, why: "自检", ...over });
  const dangling = checkFaceRegistry({ registry: [fake(), fake({ file: "lib/tree.mjs", exportName: "NOPE" })], liveTables: live, assertionNames });
  check("FACE_REGISTRY：合成悬空登记 → no-live / no-owner（自检）", dangling.noLive.length === 1 && dangling.noOwner.length === 1, [...dangling.noLive, ...dangling.noOwner].join("；"));
  // 红证③：checker id 不存在；④ mode 非法。
  const badChecker = checkFaceRegistry({ registry: [fake({ checks: { noDecl: "FACE_REGISTRY_SYNTHETIC_CHECKER_" + process.pid, noConsumer: null, exists: null, canary: null } })], liveTables: live, assertionNames });
  const badMode = checkFaceRegistry({ registry: [fake({ mode: "always" })], liveTables: live, assertionNames });
  check(
    "FACE_REGISTRY：checker 不存在 / mode 非法 → 红（自检）",
    badChecker.checkerProblems.length === 1 && badMode.shape.some((line) => line.includes("mode")),
    [...badChecker.checkerProblems, ...badMode.shape].join("；"),
  );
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
      "宿主工具面：表形状（tool 唯一、args/why/读取点齐备）",
      "宿主工具面：运行期提到的工具名/参数/渲染标记都在面里（no-decl 为空）",
      "宿主工具面：每条都有消费者（no-consumer 为空）",
      "宿主工具面：宿主注册集覆盖表（no-live 为空；注册集不可得时只报告）",
      "宿主工具面：与 REWRITE_FACE / SHELL_TOOLS / TOOL_FACE / 契约交叉一致（crossFace 为空）",
      "宿主工具面：比较未登记工具名 → no-decl（自检）",
      "宿主工具面：参数读取点在名单外 → no-decl；在名单内 → 放行（自检）",
      "宿主工具面：渲染标记没引用契约 → no-decl；带引用 → 放行（自检）",
      "宿主工具面：零消费者 / argsReader 不存在 → no-consumer（自检）",
      "宿主工具面：注册集缺工具 → no-live；注册集不可得 → 报告行（自检）",
      "宿主工具面：交叉面六类红证都能抓（自检）",
      "宿主工具面：形状问题（tool 重复、why 空）→ shape（自检）",
      "宿主工具面：hostVer 不匹配 → 报告行，不判红（自检）",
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
      "运行期层状态语境没有 active/superseded/archived 字面量（零豁免）",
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
      "改写面外的工具名字面量 0 处（成员只在面里）",
      "改写面扫描能抓住面外第二处（自检）",
      "改写面成员非空且工具名唯一",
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
      "lib 写盘冻结名单：目标存在/仍被使用/why/cap 都成立",
      "lib 写盘冻结名单 canary：目标不存在会被点出来",
      "lib 写盘冻结名单 canary：不再写盘会被点出来",
      "lib 写盘冻结名单 canary：缺 why 会被点出来",
      "lib 写盘冻结名单 canary：第二条写者会被 cap 挡住",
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
      "声明锁：validateNode 复用 validateGraphDetails（同一份规则）",
      "声明锁 canary：validateNode 不转调 validateGraphDetails 会被抓住",
    ],
    run: async () => {
      await prologue();
      await block_S17_claims();
    },
  },
  {
    name: "S18-host-door",
    asserts: [
      "宿主接触：裸 ctx 只在白名单（index/client/wire）",
      "裸 ctx 扫描能抓红、放行白名单与夹具（自检）",
      "serviceOf 只在 wire/host.mjs 定义",
      "serviceOf 扫描能抓红、放行门与 client（自检）",
      "宿主服务只经门取（别处无 ctx.get）",
      "ctx.get 扫描能抓红、放行门与 client（自检）",
      "门外的 serviceOf 调用不传名字字面量（走 HOST_SERVICES）",
      "serviceOf 字面量扫描能抓红、放行常量（自检）",
      "HOST_SERVICES 覆盖运行期用到的 12 个服务",
      "白名单与夹具豁免不是空条目",
    ],
    run: async () => {
      await prologue();
      await block_S18_host_door();
    },
  },
  {
    name: "S19-exemptions",
    asserts: [
      "豁免面：活树里的豁免形态都已登记（新豁免不登记 → 红）",
      "豁免面：registry 指向的文件/符号/JSON 字段都存在（no-live）",
      "豁免面：registry 条目 shape 合法（pinned 必须有 checker，字段闭合）",
      "豁免面：每个 pinned checker 本轮都被调用且通过",
      "豁免面：pinned checker 没有空转（usage 覆盖全部 pinned）",
      "豁免面 canary：未登记的 FOO_EXEMPT 会红",
      "豁免面 canary：registry 指向不存在的符号会红",
      "豁免面 canary：合法条目放行",
      "豁免面 canary：条目不许自带 skip/exempt/trusted 字段",
      "豁免面 canary：条目缺 why 会被点出来",
      "豁免面 canary：条目目标不存在会被点出来",
      "豁免面 canary：claims 原句消失会被点出来",
      "豁免面 canary：untested 缺 kind 会被点出来",
      "豁免面 canary：diary 派生证据例外缺失会被点出来",
      "豁免面 canary：index 派生证据点消失会被点出来",
      "豁免面 canary：代码面排除的表没登记为表会被点出来",
      "删除路径 canary：豁免删了、目标还在 → no-decl 红",
      "删除路径 canary：原子写白名单删空后表外写者会红",
      "删除路径 canary：豁免还在、目标没了 → no-live 红",
      "删除路径 canary：两者都删 → 绿（空表合法）",
      "豁免面 canary：registry 删空也合法（无豁免）",
    ],
    run: async () => {
      await prologue();
      await block_S19_exemptions();
    },
  },
  {
    name: "S20-face-registry",
    asserts: [
      "FACE_REGISTRY：实况表都登记（no-decl 为空）",
      "FACE_REGISTRY：登记都指向存在的表/导出（no-live/no-owner 为空）",
      "FACE_REGISTRY：checks 的 checker 都是真实断言名",
      "FACE_REGISTRY：表形状（mode/checks/why/id/exportName|field）",
      "FACE_REGISTRY：合成实况表未登记 → no-decl（自检）",
      "FACE_REGISTRY：L2 登记目录不得进实况面（自检）",
      "FACE_REGISTRY：合成悬空登记 → no-live / no-owner（自检）",
      "FACE_REGISTRY：checker 不存在 / mode 非法 → 红（自检）",
    ],
    run: async () => {
      await prologue();
      await block_S20_face_registry();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
