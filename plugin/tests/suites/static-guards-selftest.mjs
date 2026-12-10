// 结构守卫：导入白名单、schema 形状、空参数必报错、头注释依赖对账。
// 这三条以前只在手册 §3 的散文里；现在由测试盯着，谁回退谁红。
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { check, errorHint, freshRoot, makeHarness, PLUGIN } from "../harness.mjs";
import { isAllowedImport, sanitize } from "../../lib/policy-scan.mjs";
import { GATED_DIRS, libWriteProblems } from "../../lib/layers.mjs";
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

// covers-gap 不认 "*"（2026-12-04 已核），新文件必须点名——否则"全树静态检查"只是没分类。
export const covers = ["*", "lib/contracts.mjs", "lib/scope.mjs", "lib/call-sites.mjs"];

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

// 头注释的「依赖：」行：注释是资产，注释里的方法名却会随器官换代慢慢失真
// （2026-12-01：domains/intake 同时挂着 ledger 的 archived 与 lib/replay）。
// 只认「目标 的 名字/名字」这一段；散文（注入的 incoming 读端口）、node:* 与层目录名不判。
function depClaims(source) {
  const match = String(source).match(/^\/\/ 依赖：(.+)$/m);
  if (match === null) return [];
  const claims = [];
  for (const segment of match[1].replace(/。$/, "").split("、")) {
    const parsed = segment.trim().match(/^(\S+) 的 (.+)$/);
    if (parsed === null) continue;
    const names = parsed[2]
      .split("/")
      .map((item) => item.trim())
      .filter((item) => /^[A-Za-z_$][\w$]*$/.test(item));
    if (names.length > 0) claims.push({ target: parsed[1], names });
  }
  return claims;
}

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
export async function run() {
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

  // ===== 批 5.5：P4 收口的静态唯一性断言 =====
  // 2026-12-10：E-04 / E-15 / E-17 / E-06 / E-11 / E-19。判据都在「生产代码剥注释后」。
  const prodCode = (rel) => withoutComments(readFileSync(join(PLUGIN, rel), "utf8"));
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

  // E-18 今天日期：唯一实现 = lib/changelog.mjs 的 localTodayDate（+08 口径）。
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
        code: withoutComments(readFileSync(file, "utf8")),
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
    .filter((rel) => /\b(UPGRADE_CHECKS|UPGRADE_LIVE)\b/.test(prodCode(rel)));
  check(
    "P6-C 升级清单表只留在 lib/upgrade.mjs（gate 走 upgradePlan）",
    upgradeLeak.length === 0 &&
      !/\b(UPGRADE_CHECKS|UPGRADE_LIVE)\b/.test(prodCode("gate.mjs")) &&
      /upgradePlan\(/.test(prodCode("gate.mjs")),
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
      return depClaims(readFileSync(file, "utf8")).map((claim) => ({ ...claim, file: rel }));
    });
    const drift = depProblems(claims, surfaces);
    check("头注释依赖的器官方法都在实际接口上", drift.organ.length === 0, drift.organ.slice(0, 5).join("；"));
    check("头注释点名的 lib 文件存在且含该符号", drift.lib.length === 0, drift.lib.slice(0, 5).join("；"));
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
