// 策略守卫：write 的路径黑名单、网络导入拒绝、参数清单与代码对账。
// 这三条以前是手册 §8/§10 的"纪律"，能做成断言的就在这里做。
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../harness.mjs";
import { BODY_MAX } from "../../lib/limits.mjs";
import { readText } from "../../lib/text-io.mjs";
import { checkParams } from "../../lib/params-check.mjs";
import { checkSwitches } from "../../lib/switch-check.mjs";
import { checkAtomicWriters, findNetImports, nakedFieldChecks, sanitize } from "../../lib/policy-scan.mjs";
import { writeTextAtomic } from "../../lib/atomic.mjs";
import { checkContracts } from "../contracts-check.mjs";
import { OUTPUTS } from "../../lib/contracts.mjs";
import { checkDocs, collectDocs, REVIEW_MAX_LINES } from "../../lib/doc-policy.mjs";
import { checkRefs, collectCode, docIdentity, docNames, externalDocNames } from "../../lib/doc-refs.mjs";
import { createDocGuard } from "../../lib/doc-guard.mjs";
import { isChangelog } from "../../lib/paths.mjs";
import { successionProblems, validateGraph, validateGraphDetails, validateNode } from "../../lib/graph-check.mjs";
import { createWriteGuard } from "../../lib/write-guard.mjs";
import { isUnder } from "../../lib/guard-path.mjs";
import { backupBeforeEdit, pruneEditBackups } from "../../profile-backup.mjs";
import { planReload } from "../../lib/reload.mjs";
import { createReloadGuard } from "../../lib/reload-guard.mjs";
import { treeHash } from "../../lib/change-set.mjs";
import * as configPoint from "../decl/config.mjs";
import * as boundaryPoints from "../decl/boundary-points.mjs";
import { DUTIES, live as scanHoles } from "../boundary-points-scan.mjs";
import { CALL_POLICY } from "../../immunity/tables/call-policy.mjs";
import { checkCallPolicy } from "../call-policy-scan.mjs";
import { FACTS, ZERO_CONSUMER_EXEMPT } from "../../immunity/tables/facts.mjs";
import { OPS } from "../../immunity/tables/op-table.mjs";
import { realProblems } from "../covers-evidence-wiring.mjs";
import { coversEvidenceProblems, missingCovers } from "../covers-evidence-scan.mjs";
import { suiteSources as coversSuiteSources } from "../covers-evidence-wiring.mjs";
import { DECLARED_SURFACE } from "../../immunity/registry/declared-surface.mjs";
import { CHAINS, CHAIN_FACTS } from "../../immunity/tables/fact-chains.mjs";
import { HOLES } from "../../immunity/tables/boundary-points.mjs";
import { scanFacts, summarizeProblems } from "../facts-scan.mjs";
import { buildCallPoints, buildFileEdges, buildSymbolIndex, chainReverseGaps, loadSources, scanChains, summarizeProblems as summarizeChainProblems } from "../fact-chains-scan.mjs";
import { scanTables } from "../tables-scan.mjs";
import { callChecker, EXEMPTION_REGISTRY } from "../exemption-face.mjs";
import { loadComposerSources, scanDiEdges } from "../di-edges-scan.mjs";

const { CONFIG_ENTRIES, REQUIRED_FIELDS } = configPoint;

const PLUGIN = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const GRAPH = join(PLUGIN, "..", "data", "memory", "graph.json");
// 守卫必填工作区根：本套件多为绝对路径用例，统一用真实工作区根。
const WS = join(PLUGIN, "..", "..", "..");

export const covers = [
  "lib/write-guard.mjs",
  "profile-backup.mjs",
  "lib/reload.mjs",
  "reload.mjs",
  "lib/params-check.mjs",
  "lib/switch-check.mjs",
  "lib/policy-scan.mjs",
  "lib/doc-policy.mjs",
  "lib/doc-refs.mjs",
  "lib/doc-guard.mjs",
  "lib/graph-check.mjs",
  "lib/node-tables.mjs",
  "lib/contracts.mjs",
  "lib/field-rules.mjs",
  "lib/node-fields.mjs",
  "immunity/tables/facts.mjs",
  "immunity/tables/fact-chains.mjs",
  "immunity/tables/call-policy.mjs",
  "tests/facts-scan.mjs",
  "tests/fact-chains-scan.mjs",
  "tests/call-policy-scan.mjs",
  "tests/di-edges-scan.mjs",
  "lib/stamp.mjs",
  "lib/paths.mjs",
  "lib/model.mjs",
  "tests/tables-scan.mjs",
  "immunity/tables/op-table.mjs",
  "immunity/tables/locks/normalize-lock.json",
  "lib/atomic.mjs",
  "lib/change-set.mjs",
  "lib/guard-path.mjs",
  "lib/limits.mjs",
  "lib/reload-guard.mjs",
  "lib/text-io.mjs",
];

// 白名单：能拿到原子写原语的文件。新增一个就必须显式加进来——默认拒绝。
const ATOMIC_WRITERS = new Set([
  "diary.mjs",
  "migrate.mjs",
  // 2026-12-09：区表投影迁移（独立区表 → kind=area 节点）也要原子写图。
  "migrate-areas.mjs",
  "sync-docs.mjs",
  "tables.mjs",
  "reload.mjs",
  "release.mjs",
  "gate.mjs",
  "organs/ledger.mjs",
  "organs/diary-write.mjs",
  // 2026-12-05（低10）：回顾请求改走原子写（半截文件不再可能），显式加进来。
  "organs/review-requests.mjs",
  // 2026-12-05（6.1）：加载自检写 load-state.json，显式加进来。
  "organs/load-state.mjs",
  // 2026-12-07：重载失败标记走原子写，显式加进来。
  "organs/reload-monitor.mjs",
  // 2026-12-13（批4 ③）：lib/doc-sync.mjs 的写盘已搬进 sync-docs.mjs 多年，import 面里早已没有
  // lib/atomic.mjs——条目腐烂（no-stale 抓到），删掉；它若再需要原子写，反向扫描会重新点名。
  "changelog.mjs",
  // 2026-12-11（PS-N3）：训练脚本的三份派生输出（seed JSONL / candidate / model）改走
  // replaceText（原子整份替换，backup:false）——半截 JSON 会被运行期消费方读坏。
  // 按本表约定显式登记，默认拒绝不变。
  "train-turn-kind.mjs",
  // 2026-12-10（批 2 / M-02）：根提示整份替换改走 replaceText（PS-7 唯一入口），
  // 于是 index.js 成了 atomic.mjs 的消费者。它不拼 fileSha、不直接调 writeTextAtomicChecked；
  // 扫描面扩到根 *.js 后暴露，按本表约定显式登记（默认拒绝不变）。
  "index.js",
  // 2026-12-10：扫描面补上 immunity/ 后暴露的第一处未登记（此前这层根本没被扫过）。
  // 它不是新写者：状态点文件（lock/marker/baseline）一直走 writeTextAtomicChecked，
  // 半写的锁会被读端判成「坏锁＝可能在跑」（D-4）。按本表约定显式登记，默认拒绝不变。
  "immunity/state.mjs",
]);

// 归一调用的授权面（2026-12-10 判据 1）：NFKC 折叠与 trim+toLowerCase 各写一遍＝两个身份口径。
// 判据不是「有没有出现归一」，是「出现在哪个文件」——授权面在 immunity/tables/locks/normalize-lock.json。
// 谁想新增第二处，先改表并写清为什么不能调生产者的那一个；表外的出现一律红。
const NORMALIZE_PATTERNS = [
  { id: "nfkc", re: /\.normalize\(\s*["']NFKC["']\s*\)/g },
  { id: "trimLower", re: /\.trim\(\)\s*\.toLowerCase\(\)/g },
];
function normalizationProblems(entries, lock) {
  const problems = [];
  for (const { rel, src } of entries) {
    // keepStrings：判据 `.normalize("NFKC")` 的参数就是字符串，剥掉就看不见了；注释仍被剥。
    const code = sanitize(String(src), { keepStrings: true });
    for (const { id, re } of NORMALIZE_PATTERNS) {
      for (const hit of code.matchAll(re)) {
        const allowed = Array.isArray(lock?.sites?.[rel]?.patterns) && lock.sites[rel].patterns.includes(id);
        if (!allowed) problems.push(`${rel}:${code.slice(0, hit.index).split("\n").length} [${id}]`);
      }
    }
  }
  return problems;
}

// 原子写白名单的两向对账已抽到豁免面（tests/exemption-face.mjs::checkAtomicWriterEntries）：
// 本文件只负责在实况上调用它并补合成红证，不再自己写第二份判据。

function walk(dir, rel = "") {
  return readdirSync(rel === "" ? dir : join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
    return entry.isDirectory() ? walk(dir, next) : [next];
  });
}


let sharedFiles = null;

async function prologue() {
  if (sharedFiles !== null) return;
  sharedFiles = [
    ...readdirSync(PLUGIN).filter((name) => /\.(mjs|js)$/.test(name)),
    ...["lib", "organs", "tools", "wire", "domains", "immunity"].flatMap((dir) =>
      walk(join(PLUGIN, dir)).map((rel) => `${dir}/${rel}`),
    ),
  ];
}

async function block_P0_succession() {
  // 2026-12-02（N-4）：取代链坏形状只在加载期报（successionProblems），不进 strict 序列化。
  {
    const mkNode = (id, extra = {}) => ({ id, kind: "fact", key: `k-${id}`, summary: "s", body: "", status: "active", scope: "global", ts: "2026-01-01", ...extra });
    const A = "m_11111111-1111-1111-1111-111111111111";
    const B = "m_22222222-2222-2222-2222-222222222222";
    const C = "m_33333333-3333-3333-3333-333333333333";
    check("取代链：指向仍 active 被点出", successionProblems({ nodes: [mkNode(A, { replaces: B }), mkNode(B)] }).some((p) => p.includes("仍 active")));
    check("取代链：自指被点出", successionProblems({ nodes: [mkNode(A, { replaces: A })] }).some((p) => p.includes("指向自己")));
    check("取代链：成环被点出", successionProblems({ nodes: [mkNode(A, { replaces: B, status: "superseded" }), mkNode(B, { replaces: A, status: "superseded" })] }).some((p) => p.includes("成环")));
    check("取代链：多个继任者被点出", successionProblems({ nodes: [mkNode(A, { replaces: B, status: "superseded" }), mkNode(C, { replaces: B, status: "superseded" }), mkNode(B, { status: "superseded" })] }).some((p) => p.includes("继任者")));
    check("取代链：健康链不误报", successionProblems({ nodes: [mkNode(A, { replaces: B }), mkNode(B, { status: "superseded" })] }).length === 0);
  }
}

async function block_P1_write_guard() {
  // 1. write 路径黑名单：组合文件与 profile 的 package.json 直接拒绝。
  const guard = createWriteGuard({ exists: () => true, insidePluginTree: (t) => isUnder(PLUGIN, t), workspaceRoot: WS, graphPath: GRAPH });
  const write = (file_path) => guard({ name: "write", arguments: { file_path } });
  // 2026-12-05（低4）：patch 拒写只对 profile 里那份成立——路径必须真是 profile。
  check(
    "不写 cordis.patch.yml",
    (write("C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.patch.yml") ?? "").includes("不写 cordis.patch.yml"),
    "",
  );
  check(
    "不写 profile 的 package.json",
    (write("C:\\Users\\u\\.dsh\\profiles\\desktop\\package.json") ?? "").includes("profile 的 package.json"),
    "",
  );
  check(
    "插件自己的 package.json 不算 profile",
    !(write(join(PLUGIN, "package.json")) ?? "").includes("profile 的 package.json"),
    "",
  );
  // 2026-12-04 审计：判据收窄到 PROFILE_RE——别的项目的 package.json 不该被这条拒。
  check(
    "别的项目的 package.json 不受 profile 规则管",
    !(write("C:\\work\\proj\\package.json") ?? "").includes("profile 的 package.json"),
    "",
  );

  // 1b. edit 分级（2026-11-27）：A 级先备份再放行；B 级一律拒；预检不过不备份。
  {
    const dir = mkdtempSync(join(tmpdir(), "edit-policy-"));
    try {
      const profile = join(dir, ".dsh", "profiles", "desktop");
      mkdirSync(profile, { recursive: true });
      const patch = join(profile, "cordis.patch.yml");
      writeFileSync(patch, "# a\n- id: x\n# b\n", "utf8");
      const backups = [];
      const eg = createWriteGuard({ exists: () => true, insidePluginTree: (t) => isUnder(PLUGIN, t), workspaceRoot: WS, graphPath: GRAPH, backupEdit: (t) => backups.push(t) });
      const editOn = (file_path, old_string, new_string) =>
        eg({ name: "edit", arguments: { file_path, old_string, new_string } });

      check(
        "改 patch：old_string 唯一 → 放行并备份",
        editOn(patch, "# a\n", "# a2\n") === undefined && backups.length === 1,
        JSON.stringify(backups),
      );
      check(
        "改 patch：old_string 缺失 → 拒且不备份",
        typeof editOn(patch, "# zzz\n", "# q\n") === "string" && backups.length === 1,
        JSON.stringify(backups),
      );
      writeFileSync(patch, "# dup\n# dup\n", "utf8");
      check("改 patch：old_string 出现两次 → 拒", typeof editOn(patch, "# dup\n", "# q\n") === "string");
      check("B 级 cordis.yml 一律拒", typeof editOn(join(profile, "cordis.yml"), "# a", "# b") === "string");
      check("profile 外文件不管", editOn(join(dir, "notes.txt"), "a", "b") === undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 1c. 保留策略：每天最多 2 份（留首尾）、总量最多 6 份。
  {
    const dir = mkdtempSync(join(tmpdir(), "bak-prune-"));
    try {
      const target = join(dir, "cordis.patch.yml");
      writeFileSync(target, "x", "utf8");
      const make = (serial, dayOffset) => {
        const p = `${target}.bak-edit-${1000000000000 + serial}`;
        writeFileSync(p, "old", "utf8");
        const at = new Date(2026, 0, 10 + dayOffset, 12, 0, 0);
        utimesSync(p, at, at);
        return p;
      };
      const sameDay = [make(1, 0), make(2, 0), make(3, 0), make(4, 0)];
      pruneEditBackups(target);
      check(
        "当天超过 2 份只留首尾",
        sameDay.filter((p) => existsSync(p)).length === 2,
        readdirSync(dir).join(","),
      );
      for (let day = 1; day <= 3; day += 1) {
        make(10 + day, day);
        make(20 + day, day);
      }
      pruneEditBackups(target);
      const left = readdirSync(dir).filter((n) => n.includes(".bak-edit-"));
      check("总量超过 6 份删最老", left.length === 6, left.join(","));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 1c2. backupBeforeEdit 的返回值必须是真实存在的那一份（2026-11-29）：
  // 以前复制与返回各调一次 Date.now()，返回路径可能指向从未创建的文件。
  // 现在没有调用方用返回值；但"备份在哪"一旦被拿去报给人，指错就是假证据。
  {
    const dir = mkdtempSync(join(tmpdir(), "bak-return-"));
    try {
      const target = join(dir, "cordis.patch.yml");
      writeFileSync(target, "old\n", "utf8");
      const bak = backupBeforeEdit(target);
      check(
        "backupBeforeEdit 返回真实存在的备份",
        existsSync(bak) && readText(bak) === "old\n",
        bak,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 1d. 重载标记（2026-11-27）：只改一行；缺失/重复拒绝；同一时间戳幂等。
  {
    const missing = planReload("# a\n- id: x\n", 2000);
    check("重载：没有标记行就拒绝", missing.ok === false, JSON.stringify(missing));
    const dup = planReload("# reload-marker: 1\n- id: x\n# reload-marker: 2\n", 3000);
    check("重载：标记行重复也拒绝", dup.ok === false, JSON.stringify(dup));
    const once = planReload("# a\n# reload-marker: 1000\n- id: x\n", 2000);
    const again = once.ok ? planReload(once.after, 2000) : { ok: false };
    check(
      "重载：只改标记行，且同一时间戳幂等",
      once.ok === true &&
        once.after === "# a\n# reload-marker: 2000\n- id: x\n" &&
        again.ok === true &&
        again.after === once.after &&
        again.changed === false,
      JSON.stringify({ once: once.after, again: again.after }),
    );
  }

  // 1f. 重载守卫：手改 patch 首回警告、5 分钟内同 agent+路径再发才放行；之后仍过 baseline。
  {
    const dir = mkdtempSync(join(tmpdir(), "reload-guard-"));
    try {
      const baseline = join(dir, "baseline.json");
      const patch = join(dir, ".dsh", "profiles", "desktop", "cordis.patch.yml");
      mkdirSync(dirname(patch), { recursive: true });
      writeFileSync(patch, "# reload-marker: 0\n", "utf8");
      let clock = 1000;
      const guard = createReloadGuard({ currentTree: () => treeHash(dir), baselinePath: baseline, now: () => clock });
      const edit = (agentId) => ({
        name: "edit",
        agent: { id: agentId },
        arguments: { file_path: patch, old_string: "a", new_string: "b" },
      });
      check("重载守卫：没有 baseline 也先警告", typeof guard(edit("a")) === "string");
      check("重载守卫：5 分钟内同 agent 再发放行", guard(edit("a")) === undefined);
      writeFileSync(baseline, JSON.stringify({ version: 1, savedAt: "", files: treeHash(dir) }), "utf8");
      check("重载守卫：树一致时手改先警告", typeof guard(edit("b")) === "string");
      check("重载守卫：树一致时第二回放行", guard(edit("b")) === undefined);
      clock += 5 * 60 * 1000 + 1;
      check("重载守卫：超过 5 分钟重新警告", typeof guard(edit("b")) === "string");
      writeFileSync(join(dir, "index.js"), "export const x = 1;\n", "utf8");
      const warnC = guard(edit("c"));
      check("重载守卫：树变了先警告", typeof warnC === "string" && warnC.includes("gate"), warnC ?? "");
      const denyC = guard(edit("c"));
      check("重载守卫：树变了第二回被 baseline 拒", typeof denyC === "string" && denyC.includes("不一致"), denyC ?? "");
      check(
        "重载守卫：plugin_manager 树变了就拒",
        typeof guard({ name: "plugin_manager", arguments: { action: "set_plugin" } }) === "string",
      );
      check(
        "重载守卫（工厂直调）：停用也不绕过 baseline",
        typeof guard({ name: "plugin_manager", arguments: { action: "set_plugin", enabled: false } }) === "string",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

}

async function block_P2a_net() {
  // 2. 网络导入拒绝：先用夹具证明"抓得出来"，再扫真实插件。
  check(
    "网络导入能被抓出来",
    findNetImports([{ rel: "x.mjs", src: 'import http from "node:http";' }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "x.mjs", src: 'import http from "node:http";' }])),
  );
  // 误报两侧（2026-12-02）：注释与字符串里出现的 import 不是语句，不该判违规；
  // 同一行 `;` 之后的真语句仍要抓到。
  check(
    "块注释里的 import 不算违规",
    findNetImports([{ rel: "c.mjs", src: '/* import x from "node:http" */\nconst a = 1;\n' }]).length === 0,
    JSON.stringify(findNetImports([{ rel: "c.mjs", src: '/* import x from "node:http" */\nconst a = 1;\n' }])),
  );
  // 行注释里出现 `;` 之后的假语句：剥注释这一步在这里是唯一防线。
  const inComment = 'const a = 1; // ; import x from "node:http"\n';
  check(
    "行注释里的分号不算语句边界",
    findNetImports([{ rel: "e.mjs", src: inComment }]).length === 0,
    JSON.stringify(findNetImports([{ rel: "e.mjs", src: inComment }])),
  );
  const inString = `const s = "import x from 'node:http'";\n`;
  check(
    "字符串里的 import 不算违规",
    findNetImports([{ rel: "b.mjs", src: inString }]).length === 0,
    JSON.stringify(findNetImports([{ rel: "b.mjs", src: inString }])),
  );
  check(
    "同一行 ; 之后的真语句仍被抓住",
    findNetImports([{ rel: "d.mjs", src: 'const a = 1; import x from "node:http";' }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "d.mjs", src: 'const a = 1; import x from "node:http";' }])),
  );
  // 2026-12-02（G-1）：正则字面量里的引号曾开启字符串态、跨行吞掉后文真实 import。
  // 这四条是那条洞的回归钉：带引号的正则在前，后文的真 import 必须仍然看得见。
  const regexFirst = `const q = /["']/;\nimport x from "node:https";\n`;
  check(
    "双引号正则不吞后文 import",
    findNetImports([{ rel: "g1.mjs", src: regexFirst }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "g1.mjs", src: regexFirst }])),
  );
  const regexSingle = `const q = /'/;\nimport x from "node:http2";\n`;
  check(
    "单引号正则不吞后文 import",
    findNetImports([{ rel: "g2.mjs", src: regexSingle }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "g2.mjs", src: regexSingle }])),
  );
  const division = `const a = b / c;\nimport x from "node:https";\n`;
  check(
    "除号不被当成正则开头",
    findNetImports([{ rel: "g3.mjs", src: division }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "g3.mjs", src: division }])),
  );
  const dynamicImport = `const m = await import("node:net");\n`;
  check(
    "动态 import 仍被检出",
    findNetImports([{ rel: "g4.mjs", src: dynamicImport }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "g4.mjs", src: dynamicImport }])),
  );
  // D-2（2026-12-05）：动态 import 的模板字面量写法（import(`node:http`)）也要检出。
  const dynamicTemplate = "const m = await import(`node:http`);\n";
  check(
    "动态 import 的模板字面量被检出（D-2）",
    findNetImports([{ rel: "g5.mjs", src: dynamicTemplate }]).length === 1,
    JSON.stringify(findNetImports([{ rel: "g5.mjs", src: dynamicTemplate }])),
  );
  // 2026-12-10 审计：扫描面漏了 domains/ 与 immunity/——两层里的网络导入与原子写消费者
  // 从来没被这两条规则看过，「当前树零命中」只对五层成立。补全后若真扫出问题，先停下来报告。
  // 2026-12-10（批 2 / M-02）：根面原来只扫 *.mjs——index.js 与 client.js 从来没被这两条规则看过，
  // `index.js:265` 的假凭据就是这样藏住的。面扩到根 *.js；不扩面则红例永远扫不到。
  const offenders = findNetImports(sharedFiles.map((rel) => ({ rel, src: readText(join(PLUGIN, rel)) })));
  check("插件不导入网络模块", offenders.length === 0, offenders.slice(0, 5).join("；"));

}

async function block_P2b_call_policy() {
  // 调用策略表（2026-12-12，用户拍板：只覆盖能力边）。报告先出；套件只做执法断言（不进 gate 硬拦）。
  {
    const runtimeSources = sharedFiles.map((rel) => ({ file: rel, source: readText(join(PLUGIN, rel)) }));
    const report = checkCallPolicy({ files: runtimeSources, policy: CALL_POLICY });
    const gaps = [
      ...report.noDecl.map((gap) => `no-decl ${gap.caller}→${gap.callee}`),
      ...report.noLive.map((id) => `no-live ${id}`),
      ...report.ambiguous.map((gap) => `ambiguous ${gap.caller}→${gap.callee}`),
    ];
    check(
      "调用策略：真实树能力边全部被声明覆盖（no-decl/no-live/ambiguous 均 0）",
      gaps.length === 0 && report.covered.length > 0,
      gaps.join("；") || "无覆盖边",
    );
    check(
      "调用策略表：id 唯一、providers/allowedCallers 非空、capability 与 why 都在",
      new Set(CALL_POLICY.map((rule) => rule.id)).size === CALL_POLICY.length &&
        CALL_POLICY.every(
          (rule) =>
            typeof rule.id === "string" &&
            typeof rule.capability === "string" &&
            typeof rule.why === "string" &&
            Array.isArray(rule.providers) &&
            rule.providers.length > 0 &&
            Array.isArray(rule.allowedCallers) &&
            rule.allowedCallers.length > 0,
        ),
    );
    // 2026-12-13（双向缺口批 2）：白名单/提供方的 no-consumer 一侧——字符串匹配查不到死条目。
    check(
      "调用策略：allowedCallers 无死条目（no-consumer）",
      report.deadCallers.length === 0,
      report.deadCallers.map((gap) => `${gap.policy}:${gap.pattern}`).join("；") || "无",
    );
    check(
      "调用策略：providers 符号都存在（no-consumer）",
      report.missingProviders.length === 0,
      report.missingProviders.map((gap) => `${gap.policy}:${gap.provider}`).join("；") || "无",
    );
    // 必红①：拿掉合法 caller（真实树里有 lib/format.mjs 内部调用 flat 的边）→ no-decl。
    const tamperedRender = CALL_POLICY.map((rule) =>
      rule.id === "render-exit"
        ? { ...rule, allowedCallers: rule.allowedCallers.filter((caller) => caller !== "lib/format.mjs") }
        : rule,
    );
    const redNoDecl = checkCallPolicy({ files: runtimeSources, policy: tamperedRender });
    check(
      "调用策略：拿掉合法 caller → no-decl（canary）",
      redNoDecl.noDecl.some((gap) => gap.caller === "lib/format.mjs" && gap.callee === "lib/format.mjs::flat"),
      JSON.stringify(redNoDecl.noDecl.slice(0, 3)),
    );
    // 必红②：加一条没人用的策略 → no-live。
    const deadRule = {
      id: "dead-rule",
      capability: "canary",
      providers: ["lib/format.mjs::flat"],
      allowedCallers: ["nobody.mjs"],
      why: "canary：无人使用",
    };
    const redNoLive = checkCallPolicy({ files: runtimeSources, policy: [...CALL_POLICY, deadRule] });
    check("调用策略：死规则 → no-live（canary）", redNoLive.noLive.includes("dead-rule"), JSON.stringify(redNoLive.noLive));
    // 必红③：造一条被两条策略同时覆盖的边 → ambiguous。
    const overlapRule = {
      id: "overlap-rule",
      capability: "canary",
      providers: ["lib/format.mjs::flat"],
      allowedCallers: ["*"],
      why: "canary：与 render-exit 重叠",
    };
    const redAmbiguous = checkCallPolicy({ files: runtimeSources, policy: [...CALL_POLICY, overlapRule] });
    check(
      "调用策略：同一能力边被两条策略覆盖 → ambiguous（canary）",
      redAmbiguous.ambiguous.length > 0 &&
        redAmbiguous.ambiguous.every((gap) => gap.callee === "lib/format.mjs::flat"),
      JSON.stringify(redAmbiguous.ambiguous.slice(0, 3)),
    );
    // 必红④：白名单里塞一个不存在的 caller → no-consumer（旧实现只做字符串匹配，永远绿）。
    const ghostCaller = CALL_POLICY.map((rule) =>
      rule.id === "render-exit" ? { ...rule, allowedCallers: [...rule.allowedCallers, "ghost-caller.mjs"] } : rule,
    );
    const redDeadCaller = checkCallPolicy({ files: runtimeSources, policy: ghostCaller });
    check(
      "调用策略：不存在的 caller → no-consumer（canary）",
      redDeadCaller.deadCallers.some((gap) => gap.policy === "render-exit" && gap.pattern === "ghost-caller.mjs"),
      JSON.stringify(redDeadCaller.deadCallers.slice(0, 3)),
    );
    // 必红⑤：provider 改成不存在的符号 → no-consumer。
    const ghostProvider = CALL_POLICY.map((rule) =>
      rule.id === "config"
        ? { ...rule, providers: [...rule.providers, "lib/switch-check.mjs::ghostSymbol"] }
        : rule,
    );
    const redMissingProvider = checkCallPolicy({ files: runtimeSources, policy: ghostProvider });
    check(
      "调用策略：不存在的 provider → no-consumer（canary）",
      redMissingProvider.missingProviders.some(
        (gap) => gap.policy === "config" && gap.provider === "lib/switch-check.mjs::ghostSymbol",
      ),
      JSON.stringify(redMissingProvider.missingProviders.slice(0, 3)),
    );
  }

}

async function block_P2c_forbid() {
  // 2b. forbid 规则的合成红例（2026-12-10 审计）：只靠「当前树零命中」是安全剧场——
  // 规则被删掉、正则被改坏，零命中照样成立。每条都构造一个坏输入，checkContracts 必须点出它：
  // 判定用的是 lib/contracts.mjs 里真表的那一行，所以删/改 forbid 会让这里红，而不是静默。
  // 与 static-guards 的分工：那边钉旧写法能否被抓（path.canon/key.normalized/write.text），
  // 这里补审计点名的四处（含 checkAtomicWriters：它不经过 checkContracts）。
  const syntheticSecondProducer = (id, source) =>
    checkContracts({
      outputs: { [id]: OUTPUTS[id] },
      modules: [{ file: "lib/synthetic-second-producer.mjs", source }],
    });
  {
    const badFileArg = syntheticSecondProducer("path.fileArg", "const rel = arguments.file_path;\n");
    check(
      "规则 path.fileArg 能抓住第二生产者（合成）",
      badFileArg.some((item) => item.includes("自己推导 path.fileArg")),
      badFileArg.join("；") || "坏输入没有被点出来",
    );
    const badScope = syntheticSecondProducer("scope.shape", "const re = /^project:\\S+$/;\n");
    check(
      "规则 scope.shape 能抓住第二生产者（合成）",
      badScope.some((item) => item.includes("自己推导 scope.shape")),
      badScope.join("；") || "坏输入没有被点出来",
    );
    const badDoc = syntheticSecondProducer("doc.owned", 'const ROOT_DOCS = ["手册.md"];\n');
    check(
      "规则 doc.owned 能抓住第二生产者（合成）",
      badDoc.some((item) => item.includes("自己推导 doc.owned")),
      badDoc.join("；") || "坏输入没有被点出来",
    );
    // 白名单外的原子写消费者：当前树绿只因为扫描面没盖到的地方没有写者——规则本身必须能红。
    const smuggledWriter = [
      { rel: "immunity/synthetic-writer.mjs", src: 'import { writeTextAtomic } from "../lib/atomic.mjs";\n' },
    ];
    const smuggled = checkAtomicWriters(smuggledWriter, ATOMIC_WRITERS);
    check(
      "规则 checkAtomicWriters 能抓住白名单外的写者（合成）",
      smuggled.includes("immunity/synthetic-writer.mjs"),
      JSON.stringify(smuggled) || "坏输入没有被点出来",
    );
  }

}

async function block_P3_config() {
  // 3. 参数清单：真实插件必须对得上；合成的坏清单必须被点出来。
  check("params.json 的标识符都在代码里", checkParams(PLUGIN).length === 0, checkParams(PLUGIN).join("；"));
  const dir = mkdtempSync(join(tmpdir(), "memory-params-"));
  try {
    writeFileSync(join(dir, "a.mjs"), "export const present = 1;\n", "utf8");
    writeFileSync(join(dir, "params.json"), JSON.stringify({ present: { file: "a.mjs" }, gone: { file: "a.mjs" } }), "utf8");
    check("params.json 缺名字会被点出来", checkParams(dir).length === 1, checkParams(dir).join("；"));
    writeFileSync(
      join(dir, "params.json"),
      JSON.stringify({ present: { file: "a.mjs" }, note: { file: "a.mjs", match: "NOT_IN_CODE", docOnly: true } }),
      "utf8",
    );
    check("params.json 的 docOnly 条目不校验（合成）", checkParams(dir).length === 0, checkParams(dir).join("；"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3b. 开关登记：真插件三个方向都对得上；合成的坏读者/坏登记/坏文档必须被点出来。
  check("switches.json 与代码、文档对得上", checkSwitches(PLUGIN).length === 0, checkSwitches(PLUGIN).join("；"));
  const swDir = mkdtempSync(join(tmpdir(), "memory-switches-"));
  try {
    const docs = join(swDir, "docs");
    mkdirSync(docs, { recursive: true });
    const writeSwitches = (table) =>
      writeFileSync(join(swDir, "switches.json"), JSON.stringify(table), "utf8");
    const writeIndex = (extra = "") =>
      writeFileSync(join(swDir, "index.js"), `const a = config?.known;\nconst b = process.env.DSH_OK;\n${extra}`, "utf8");
    writeIndex();
    writeSwitches({
      env: { DSH_OK: { file: "index.js" } },
      config: { known: { file: "index.js" }, dead: { file: "index.js" } },
    });
    check(
      "登记项没有读者会报死开关",
      checkSwitches(swDir, { docsDir: docs }).some((p) => p.includes("死开关 config:dead")),
      checkSwitches(swDir, { docsDir: docs }).join("；"),
    );
    writeIndex("const c = config?.typo;\n");
    check(
      "代码里没登记的开关会被点出来",
      checkSwitches(swDir, { docsDir: docs }).some((p) => p.includes("未登记开关 config:typo")),
      checkSwitches(swDir, { docsDir: docs }).join("；"),
    );
    writeSwitches({
      env: { DSH_OK: { file: "index.js" } },
      config: { known: { file: "index.js" }, typo: { file: "index.js" } },
    });
    writeFileSync(join(docs, "手册.md"), "用 `DSH_OK` 与 `config.known`；别写 `DSH_NOT_REG`。\n", "utf8");
    check(
      "文档承诺了没登记的开关会被点出来",
      checkSwitches(swDir, { docsDir: docs }).some((p) => p.includes("DSH_NOT_REG")),
      checkSwitches(swDir, { docsDir: docs }).join("；"),
    );
    // 2026-12-07：single 声明只许登记文件读——第二个读者要点出来。
    writeIndex();
    writeSwitches({ env: { DSH_OK: { file: "index.js", single: true } }, config: {} });
    writeFileSync(join(swDir, "other.mjs"), "const c = process.env.DSH_OK;\n", "utf8");
    check(
      "single 的 env 被别的文件读会点出来",
      checkSwitches(swDir, { docsDir: docs }).some((p) => p.includes("DSH_OK") && p.includes("single")),
      checkSwitches(swDir, { docsDir: docs }).join("；"),
    );
  } finally {
    rmSync(swDir, { recursive: true, force: true });
  }

  // 3c. 配置面（批 C21b / 接入点 #9）：声明表 = 根 switches.json（与 switch-check 同一份），实况 = 生产树读取点。
  // 与 decl 引擎的 report 口径同一份 compare；这里只钉四条会伤人的判据。
  const cfgLive = configPoint.live({ plugin: PLUGIN });
  const cfgDiff = configPoint.compare(configPoint.decl, cfgLive);
  const cfgOf = (kind) => cfgDiff.filter((entry) => entry.kind === kind).map((entry) => entry.key);
  check(
    "配置面：生产文件的 config/env 读取全在声明表里",
    cfgOf("no-decl").length === 0,
    cfgOf("no-decl").join("；"),
  );
  check(
    "配置面：声明表没有死条目（声明有、实况无）",
    cfgOf("no-live").length === 0,
    cfgOf("no-live").join("；"),
  );
  const incomplete = CONFIG_ENTRIES.filter((entry) =>
    REQUIRED_FIELDS.some((field) => typeof entry?.[field] !== "string" || entry[field].trim() === ""),
  );
  check(
    "配置面：每条声明都有 type/empty/default/reader 四列",
    incomplete.length === 0,
    incomplete.map((entry) => entry.key).join("；"),
  );
  const cliOnly = CONFIG_ENTRIES.filter((entry) => entry.runtimeConsumer === false && entry.intentional !== true);
  check(
    "配置面：只有 CLI 消费者的键必须标 intentional",
    cliOnly.length === 0,
    cliOnly.map((entry) => entry.key).join("；"),
  );
  const pathEntries = CONFIG_ENTRIES.filter((entry) => /string\((?:path|dir)\)|绝对路径/.test(String(entry.type)));
  const noBaseline = pathEntries.filter(
    (entry) => typeof entry.baseline !== "string" || entry.baseline.trim() === "" || entry.baseline === "n/a",
  );
  check(
    "配置面：路径类配置都声明了解析基准",
    noBaseline.length === 0,
    noBaseline.map((entry) => entry.key).join("；"),
  );
  const synthetic = configPoint.compare(
    { entries: { "config.synthetic": { key: "config.synthetic", source: "host-config", reader: "index.js:1" } } },
    { config: { synthetic: ["index.js:1"] }, env: {}, data: {} },
  );
  check(
    "配置面：声明缺列会被点出来（自检）",
    synthetic.some((entry) => entry.kind === "unknown-live"),
    JSON.stringify(synthetic),
  );

}

async function block_P4_ledger() {
  // 4. 账本不变量：真实 graph.json 必须过；合成的坏图必须被点出来。
  let real = [];
  try {
    real = validateGraph(JSON.parse(readText(GRAPH)));
  } catch {
    real = ["读不到 graph.json——跳过（夹具库或未初始化）"];
  }
  check("真实 graph.json 通过不变量", real.length === 0 || real[0].startsWith("读不到"), real.slice(0, 3).join("；"));

  // C20（2026-12-12）：字段枚举钉——盘上节点/边只许出现在 lib/node-fields.mjs 的白名单里。
  // 未知字段原先被静默接受（手改 graph.json 加 foo:1 没人报），召回/渲染都只当它不存在。
  const fieldBase = (over = {}) => ({
    id: "m_00000000-0000-4000-8000-000000000001",
    scope: "global",
    area: [],
    kind: "fact",
    key: "字段白名单",
    summary: "字段白名单",
    body: "",
    tags: [],
    provenance: "doc",
    weight: 0.5,
    ts: "2026-12-12T00:00:00.000Z",
    status: "active",
    edges: [],
    stats: { cite: 0, miss: 0, touch: 0, lastCited: "2026-12-12T00:00:00.000Z", tests: [] },
    ...over,
  });
  const unknownNodeField = validateGraph({ version: 1, nodes: [fieldBase({ foo: 1 })] });
  check(
    "未知节点字段会被点出来（字段白名单）",
    unknownNodeField.some((line) => line.includes("未知字段") && line.includes("foo")),
    unknownNodeField.join("；") || "没有报错（未知字段被静默接受）",
  );
  const unknownEdgeField = validateGraph({
    version: 1,
    nodes: [
      fieldBase({ id: "m_00000000-0000-4000-8000-000000000001", edges: [{ to: "m_00000000-0000-4000-8000-000000000002", type: "related_to", note: "x", foo: 1 }] }),
      fieldBase({ id: "m_00000000-0000-4000-8000-000000000002" }),
    ],
  });
  check(
    "未知边字段会被点出来（边白名单）",
    unknownEdgeField.some((line) => line.includes("未知字段") && line.includes("foo")),
    unknownEdgeField.join("；") || "没有报错（未知边字段被静默接受）",
  );
  const areaExtras = validateGraph({
    version: 1,
    nodes: [fieldBase({ kind: "area", key: "字段区", summary: "区：字段区", desc: "说明", recallable: true, keywords: ["词"] })],
  });
  check(
    "区定义的附加字段（desc/recallable/keywords）不误报",
    !areaExtras.some((line) => line.includes("未知字段")),
    areaExtras.join("；"),
  );
  const knownFields = validateGraph({
    version: 1,
    nodes: [
      fieldBase({
        kind: "lesson",
        tested: true,
        replaces: "m_00000000-0000-4000-8000-000000000002",
        replacesKind: "keep",
        edges: [{ to: "m_00000000-0000-4000-8000-000000000002", type: "supersedes", kind: "keep" }],
      }),
      fieldBase({ id: "m_00000000-0000-4000-8000-000000000002" }),
    ],
  });
  check(
    "已知字段不误报（含 replaces/replacesKind/tested/边 kind）",
    !knownFields.some((line) => line.includes("未知字段")),
    knownFields.join("；"),
  );
  check(
    "真实 graph.json 没有未知字段（字段白名单）",
    !real.some((line) => line.includes("未知字段")),
    real.filter((line) => line.includes("未知字段")).slice(0, 5).join("；"),
  );

  // C20 余量（2026-12-12）：stats 容器内部也钉住——stats 子键与 stats.tests 记录字段各自一份白名单。
  // 依据：真实 graph.json 的 stats 键并集 {cite,lastCited,miss,tests,touch}（662 节点，探针 field-enum），
  // stats.tests 记录字段并集 {note,ts,verdict}；写入口（domains/intake.mjs、lib/area-table.mjs、migrate.mjs）
  // 只写这几列。未知子键没有读者，塞进去只会安静地散在盘上——与顶层未知字段同一条理由。
  const unknownStatsKey = validateGraph({
    version: 1,
    nodes: [fieldBase({ stats: { cite: 0, miss: 0, touch: 0, lastCited: "2026-12-12T00:00:00.000Z", tests: [], foo: 1 } })],
  });
  check(
    "未知 stats 子键会被点出来（stats 白名单）",
    unknownStatsKey.some((line) => line.includes("未知字段") && line.includes("foo") && line.includes("m_00000000-0000-4000-8000-000000000001")),
    unknownStatsKey.join("；") || "没有报错（未知 stats 子键被静默接受）",
  );
  const unknownTestField = validateGraph({
    version: 1,
    nodes: [fieldBase({ stats: { cite: 0, miss: 0, touch: 0, lastCited: "2026-12-12T00:00:00.000Z", tests: [{ ts: "2026-12-12T00:00:00.000Z", verdict: "held", note: "x", foo: 1 }] } })],
  });
  check(
    "未知 stats.tests 记录字段会被点出来（tests 白名单）",
    unknownTestField.some((line) => line.includes("未知字段") && line.includes("foo") && line.includes("m_00000000-0000-4000-8000-000000000001")),
    unknownTestField.join("；") || "没有报错（未知 tests 记录字段被静默接受）",
  );

  const badKind = validateGraph({ version: 1, nodes: [{ id: "a", key: "k", summary: "s", kind: "nope" }] });
  check("非法 kind 会被点出来", badKind.some((p) => p.includes("kind")), badKind.join("；"));
  const badSupersedes = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "k", summary: "s", kind: "fact", replaces: "z", edges: [{ to: "b", type: "supersedes", kind: "keep" }] }],
  });
  check(
    "取代边与 replaces 不一致会被点出来",
    badSupersedes.some((p) => p.includes("不一致")),
    badSupersedes.join("；"),
  );
  const badRevision = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "k", summary: "s", kind: "fact", replaces: "b", edges: [{ to: "b", type: "supersedes", kind: "other" }] }],
  });
  check("取代边的 revision 非法会被点出来", badRevision.some((p) => p.includes("revision")), badRevision.join("；"));
  const badKey = validateGraph({ version: 1, nodes: [{ id: "a", key: "  ", summary: "s", kind: "fact" }] });
  check("空 key 会被点出来", badKey.some((p) => p.includes("key 为空")), badKey.join("；"));
  // EN-2（2026-12-10）：盘上 key 形状只判 active。历史不返工：archived / superseded 的旧 key
  // 允许保留（导入/迁移带进超长 key 时，active 必须当次 retitle 或归档）。
  const newlineKey = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "a\nb", summary: "s", kind: "fact", status: "active" }],
  });
  check("手改 active 的 key 含换行会被点出来", newlineKey.some((p) => p.includes("控制字符")), newlineKey.join("；"));
  const overlongKey = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "长".repeat(41), summary: "s", kind: "fact", status: "active" }],
  });
  check(
    "手改 active 的 key 超长会被点出来",
    overlongKey.some((p) => p.includes("不能超过 40")),
    overlongKey.join("；"),
  );
  const archivedLong = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "长".repeat(41), summary: "s", kind: "fact", status: "archived" }],
  });
  check(
    "archived 的超长 key 不报（历史豁免）",
    !archivedLong.some((p) => p.includes("不能超过 40")),
    archivedLong.join("；"),
  );
  const supersededNewline = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "a\nb", summary: "s", kind: "fact", status: "superseded" }],
  });
  check(
    "superseded 的控制字符 key 不报（历史豁免）",
    !supersededNewline.some((p) => p.includes("控制字符")),
    supersededNewline.join("；"),
  );
  // 2026-12-10：load 把缺 status 的节点按 active 收留（ledger.applySnapshot）；盘上校验若放过，
  // 就是同一决定两处口径。缺省视作 active，key 形状照判。
  const noStatusLong = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "长".repeat(41), summary: "s", kind: "fact" }],
  });
  check(
    "删掉 status 的超长 key 会被点出来（缺省按 active）",
    noStatusLong.some((p) => p.includes("不能超过 40")),
    noStatusLong.join("；"),
  );
  // EN-5（2026-12-10）：scope 与 key/区名同档有上限（含 project: 前缀）；长度是域判据，盘上也要报。
  const overlongScope = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "k", summary: "s", kind: "fact", status: "active", scope: `project:${"长".repeat(41)}` }],
  });
  check(
    "手改 active 的 scope 超长会被点出来",
    overlongScope.some((p) => p.includes("scope 不能超过") && p.includes("40") && p.includes("49")),
    overlongScope.join("；"),
  );
  // EN-8（2026-12-10）：body 上限与写入口同一条判据；active 判、archived 豁免（历史不返工）。
  const overlongBody = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "k", summary: "s", kind: "fact", status: "active", scope: "global", body: "长".repeat(BODY_MAX + 1) }],
  });
  check(
    "手改 active 的 body 超长会被点出来",
    overlongBody.some((p) => p.includes("body 不能超过") && p.includes(String(BODY_MAX + 1))),
    overlongBody.join("；"),
  );
  const archivedLongBody = validateGraph({
    version: 1,
    nodes: [{ id: "a", key: "k", summary: "s", kind: "fact", status: "archived", scope: "global", body: "长".repeat(BODY_MAX + 1) }],
  });
  check(
    "archived 的超长 body 不报（历史豁免）",
    !archivedLongBody.some((p) => p.includes("body 不能超过")),
    archivedLongBody.join("；"),
  );
  const A = "m_00000000-0000-4000-8000-000000000001";
  const B = "m_00000000-0000-4000-8000-000000000002";
  const badId = validateGraph({ version: 1, nodes: [{ id: "a", key: "k", summary: "s", kind: "fact" }] });
  check("非 uuid id 会被点出来", badId.some((p) => p.includes("不是 m_+uuid")), badId.join("；"));
  const dangling = validateGraph({
    version: 1,
    nodes: [{ id: A, key: "k", summary: "s", kind: "fact", edges: [{ to: B, type: "related_to" }] }],
  });
  check("关系指向不存在的 id 会被点出来", dangling.some((p) => p.includes("不存在")), dangling.join("；"));
  const badEdges = validateGraph({
    version: 1,
    nodes: [{ id: A, key: "k", summary: "s", kind: "fact", edges: { not: "array" } }],
  });
  check(
    "edges 非数组会被点出来（不再是 TypeError）",
    badEdges.some((p) => p.includes("edges 不是数组")),
    badEdges.join("；"),
  );

  // 2026-12-12（B 类第 3 件）：写字路径按**结构化 kind** 过滤，不再按错误文案过滤。
  // 红例：普通问题行的回显恰好含「指向不存在的 id」/「未知字段」（非法 id / 非法 kind 原样回显）——
  // 旧文案过滤会把它们误删；结构化过滤只删 dangling-id / unknown-field 两类。
  const lookalike = validateNode({ id: "指向不存在的 id", key: "k", summary: "s", kind: "未知字段" }, "write");
  check(
    "普通问题行含判据字样不被误过滤（结构化过滤）",
    lookalike.some((line) => line.includes("不是 m_+uuid")) && lookalike.some((line) => line.includes("kind=")),
    lookalike.join("；") || "被文案过滤误删光了",
  );
  const detailKinds = validateGraphDetails({
    version: 1,
    nodes: [fieldBase({ foo: 1 }), { id: B, key: "k", summary: "s", kind: "fact", edges: [{ to: "m_00000000-0000-4000-8000-000000000099", type: "related_to" }] }],
  });
  check(
    "结构化判据带 kind（unknown-field 与 dangling-id）",
    detailKinds.some((problem) => problem.kind === "unknown-field" && problem.message.includes("未知字段")) &&
      detailKinds.some((problem) => problem.kind === "dangling-id" && problem.message.includes("指向不存在的 id")),
    detailKinds.map((problem) => `${problem.kind}:${problem.message.slice(0, 18)}`).join("；"),
  );

}

async function block_P5_atomic() {
  // 5. 原子写原语的白名单：谁 import 了 lib/atomic.mjs，就必须在名单里。
  // 只看 import 语句，不看注释里提到它的路径——否则文档里的路径也算"消费者"。
  const entries = sharedFiles.map((rel) => ({ rel, src: readText(join(PLUGIN, rel)) }));
  const unexpected = checkAtomicWriters(entries, ATOMIC_WRITERS);
  check("原子写的消费者都在白名单里", unexpected.length === 0, unexpected.join("；"));

  // 2026-12-13（批4 ③，S17 形状）：白名单条目自身两向——目标文件在盘（no-live）、条目仍 import atomic
  // （no-stale；条目腐烂不红的话，白名单会一直留着早就不写盘的文件）。判据在豁免面（共享校验器），
  // 这里只调用 + 补合成红证。
  {
    const atomicExemption = EXEMPTION_REGISTRY.find((entry) => entry.id === "policy.ATOMIC_WRITERS");
    const listed = [...ATOMIC_WRITERS];
    const listedSources = listed
      .filter((rel) => existsSync(join(PLUGIN, rel)))
      .map((rel) => ({ rel, src: sanitize(readText(join(PLUGIN, rel))) }));
    const listProblems = callChecker(atomicExemption, { entries: listed, sources: listedSources, exists: (rel) => existsSync(join(PLUGIN, rel)) });
    check(
      "原子写白名单：条目文件存在、仍 import atomic（no-live/no-stale）",
      listProblems.length === 0,
      `${listProblems.join("；")}。这属于「白名单条目腐烂」：文件改名/删除 → 改 ATOMIC_WRITERS；不再 import lib/atomic.mjs → 删条目。下一步查该文件的 import 面。`,
    );
    // 合成红证（各一条）：目标不存在 / 不再 import，必须被同一个 checker 点出来。
    const canaryGone = callChecker(atomicExemption, { entries: ["lib/synthetic-gone-writer.mjs"], sources: [], exists: () => false });
    check(
      "原子写白名单 canary：目标不存在会被点出来",
      canaryGone.some((line) => line.includes("目标不存在")),
      JSON.stringify(canaryGone),
    );
    const canaryUnused = callChecker(atomicExemption, {
      entries: ["lib/synthetic-no-atomic.mjs"],
      sources: [{ rel: "lib/synthetic-no-atomic.mjs", src: "export const x = 1;\n" }],
      exists: () => true,
    });
    check(
      "原子写白名单 canary：不再 import atomic 会被点出来",
      canaryUnused.some((line) => line.includes("已不再 import")),
      JSON.stringify(canaryUnused),
    );
  }

  // 5a. 2026-12-10（PS-7）：同一语义只许一份实现——「派生文件整份替换」的唯一实现是 replaceText。
  // 在调用点拼 `writeTextAtomicChecked(..., fileSha(path))` 等于拿同刻的 sha 和自己比（恒过），
  // 不是代际校验；出现一处就是第二份实现。本次已合并 tables/immunity/reload-monitor/migrate/migrate-areas。
  {
    const fakeChecked = entries.flatMap(({ rel, src }) => {
      const code = sanitize(String(src));
      return [...code.matchAll(/writeTextAtomicChecked\((?:(?!;)[\s\S])*?fileSha\(/g)].map(
        (hit) => `${rel}:${code.slice(0, hit.index).split("\n").length}`,
      );
    });
    check(
      "派生文件的整份替换只有 replaceText 一份实现（不许在调用点拼 fileSha 当凭据，PS-7）",
      fakeChecked.length === 0,
      fakeChecked.join("、"),
    );
    // 面：根 *.js 必须在扫描面里。不扩面时 index.js 的假凭据永远扫不到——这条钉的是面本身。
    check(
      "PS-7 扫描面含根 *.js（index.js / client.js）",
      sharedFiles.includes("index.js") && sharedFiles.includes("client.js"),
      sharedFiles.filter((name) => name.endsWith(".js")).join("、") || "根面没有 .js",
    );
    // 判据自身要能抓住 .js 里的第二份写法（合成坏输入）。红例：fixture 写
    // `writeTextAtomicChecked(p, t, fileSha(p))` 必须命中；只靠现场零命中是安全剧场。
    const fakeJs = sanitize('writeTextAtomicChecked(p, t, fileSha(p));\n');
    check(
      "PS-7 能抓住 .js 里拼 fileSha（自检）",
      /writeTextAtomicChecked\((?:(?!;)[\s\S])*?fileSha\(/.test(fakeJs),
      "正则没看见合成坏输入",
    );
    // 反向（M-02）：index.js 剥注释后不得再出现 fileSha(。红例：把旧的
    // `writeTextAtomicChecked(hintPath, text, fileSha(hintPath), { backup: false })` 写回去。
    const indexCode = sanitize(readText(join(PLUGIN, "index.js")));
    check(
      "index.js 不再用 fileSha 作写凭据（M-02）",
      !/\bfileSha\s*\(/.test(indexCode),
      `index.js 仍出现 fileSha(：${(/.*fileSha\s*\(.*/.exec(indexCode)?.[0] ?? "").trim()}`,
    );
    check(
      "index.js 的根提示走 replaceText",
      /replaceText\(\s*hintPath\s*,/.test(indexCode),
      "没找到 replaceText(hintPath, …)",
    );
    // 反向判据自身要能红：旧写法（同刻 fileSha 当凭据）必须被这条正则看见。
    check(
      "M-02 反向判据能抓住旧写法（自检）",
      /\bfileSha\s*\(/.test(sanitize("writeTextAtomicChecked(hintPath, text, fileSha(hintPath), { backup: false });")),
      "",
    );
  }

  // 5a-2. 2026-12-10（PS-5）：写临时文件本身失败（ENOSPC/EIO）也要清掉半截 .tmp-*。
  // 注释一直声称 E-8 已收，实际只收了备份/rename 两条失败路径。ENOSPC 造不出来，注入写失败。
  {
    const dir = mkdtempSync(join(tmpdir(), "memory-atomic-cleanup-"));
    try {
      const target = join(dir, "state.json");
      writeFileSync(target, "old\n", "utf8");
      let threw = "";
      try {
        writeTextAtomic(target, "new\n", {
          backup: false,
          write: (tmp) => {
            writeFileSync(tmp, "half", "utf8");
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          },
        });
      } catch (error) {
        threw = String(error?.message ?? error);
      }
      const residue = readdirSync(dir).filter((name) => name.includes(".tmp-"));
      check(
        "原子写：写临时文件失败也清掉 .tmp-*（PS-5）",
        threw.includes("ENOSPC") && residue.length === 0,
        `${threw || "没有抛错"}；残留 ${residue.join("、") || "无"}`,
      );
      check("原子写：写临时文件失败不动原文件（PS-5）", readText(target) === "old\n", readText(target));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 5b. 归一调用的授权面（2026-12-10 判据 1）：同一个名字只许有一处归一实现。
  // 授权面在 immunity/tables/locks/normalize-lock.json；命中表外文件 = 第二个身份口径，不登记就红。
  {
    const lockPath = join(PLUGIN, "immunity", "tables", "locks", "normalize-lock.json");
    let lock = null;
    let lockError = "";
    try {
      lock = JSON.parse(readText(lockPath));
    } catch (error) {
      lockError = `归一登记表读不出来（${String(error?.message ?? error).slice(0, 120)}）`;
    }
    const problems = lockError === "" ? normalizationProblems(entries.filter(({ rel }) => /\.(mjs|js)$/.test(rel)), lock) : [];
    const pending = Array.isArray(lock?.pendingReview) ? lock.pendingReview : [];
    const badPending = pending.filter(
      (item) =>
        typeof item?.file !== "string" ||
        typeof item?.pattern !== "string" ||
        typeof item?.why !== "string" ||
        item.why.trim() === "",
    );
    const matches = (item, problem) =>
      problem.startsWith(`${item?.file ?? ""}:`) && problem.endsWith(`[${item?.pattern ?? ""}]`);
    // 待判项不是授权：它只把「已经存在、还没决定」的那几处挡在红外面；新增的一律红。
    const outside = problems.filter((problem) => !pending.some((item) => matches(item, problem)));
    check(
      "归一：活树里的归一调用都在登记表内",
      lockError === "" && badPending.length === 0 && outside.length === 0,
      lockError ||
        `${badPending
          .map((item) => `pendingReview 缺 file/pattern/why：${JSON.stringify(item)}`)
          .concat(outside)
          .join("；")}。新增归一实现：改调用方去用生产者的那一个；不认可就在 immunity/tables/locks/normalize-lock.json 里说明为什么必须有第二处。`,
    );
    // 待判项修好后必须删记录：否则这条会永久留下，把下一处真新增也一起盖住。
    const resolved = pending.filter((item) => !problems.some((problem) => matches(item, problem)));
    check(
      "归一：待判的第二实现修好后要删记录",
      resolved.length === 0,
      `${resolved.map((item) => `${item?.file} [${item?.pattern}]`).join("；")} 在活树里已经找不到：删掉 pendingReview 里对应记录（或把它改回该有的登记）。`,
    );
    // 2026-12-13 收尾：登记表自身也会腐烂——条目指向不存在的文件/patterns id、decision/why 空都要红。
    const lockShape = (candidate) => {
      const problems = [];
      const knownPatterns = new Set(Object.keys(candidate?.patterns ?? {}));
      const files = new Set(entries.filter(({ rel }) => /\.(mjs|js)$/.test(rel)).map(({ rel }) => rel));
      for (const [file, item] of Object.entries(candidate?.sites ?? {})) {
        if (!files.has(file)) problems.push(`${file}：登记了但活树里不存在（stale）`);
        if (typeof item?.decision !== "string" || item.decision.trim() === "") problems.push(`${file}：decision 为空`);
        if (typeof item?.why !== "string" || item.why.trim() === "") problems.push(`${file}：why 为空`);
        if (!Array.isArray(item?.patterns) || item.patterns.length === 0) problems.push(`${file}：patterns 为空`);
        else for (const id of item.patterns) if (!knownPatterns.has(id)) problems.push(`${file}：patterns id 不存在（${id}）`);
      }
      return problems;
    };
    const lockShapeProblems = lockError === "" ? lockShape(lock) : [];
    check(
      "归一：登记的条目都指向存在的文件、patterns id 存在、decision/why 非空",
      lockError === "" && lockShapeProblems.length === 0,
      lockError || lockShapeProblems.slice(0, 5).join("；"),
    );
    const ghostLock = { ...lock, sites: { ...(lock?.sites ?? {}), "lib/ghost-derive.mjs": { patterns: ["nfkc"], decision: "自检", why: "自检" } } };
    check("归一：登记表 stale 条目会红（自检）", lockShape(ghostLock).some((line) => line.includes("ghost-derive.mjs")), JSON.stringify(lockShape(ghostLock)));

    // 安全剧场：只靠「当前树零命中」挡不住规则本身坏掉——喂一个表外的假源码必须红。
    const synthetic = normalizationProblems(
      [{ rel: "lib/synthetic-normalize.mjs", src: 'export const k = String(raw).normalize("NFKC");\n' }],
      lock,
    );
    check("归一：登记表外的新归一调用会红（自检）", synthetic.length === 1, JSON.stringify(synthetic));

    // 2026-12-10（E-08 / E-10，批 5.5）：锁表删掉 scoring 之后，它再自带折叠必须按「表外」红。
    const scoringSecond = normalizationProblems(
      [{ rel: "lib/scoring.mjs", src: 'const fold = String(v).normalize("NFKC").toLowerCase();\n' }],
      lock,
    );
    check("E-08 打分侧再自带折叠会被锁表抓住（自检）", scoringSecond.length === 1, JSON.stringify(scoringSecond));
    // 生产代码剥注释、保留字符串：数 `.normalize("NFKC")` 的处数。
    const codeOf = (rel) => sanitize(readText(join(PLUGIN, rel)), { keepStrings: true });
    const nfkcCount = (rel) => [...codeOf(rel).matchAll(/\.normalize\(\s*["']NFKC["']\s*\)/g)].length;
    check(
      "E-08 scoring 不再自带 NFKC 折叠",
      nfkcCount("lib/scoring.mjs") === 0,
      `NFKC ${nfkcCount("lib/scoring.mjs")} 处`,
    );
    check(
      "E-08 scoring 的字段折叠调 foldText",
      /foldText\(/.test(codeOf("lib/scoring.mjs")) && /from "\.\/text\.mjs"/.test(codeOf("lib/scoring.mjs")),
      "",
    );
    check(
      "E-08 text.mjs 恰有 1 处 NFKC（foldText 唯一实现）",
      nfkcCount("lib/text.mjs") === 1,
      `NFKC ${nfkcCount("lib/text.mjs")} 处`,
    );
    check("E-08 tokenize 走 foldText", /const lower = foldText\(text\)/.test(codeOf("lib/text.mjs")), "");
    check(
      "E-10 recall 的精确 key 只折一处",
      nfkcCount("domains/recall.mjs") === 1,
      `NFKC ${nfkcCount("domains/recall.mjs")} 处`,
    );
  }

  // 5c. 工具层字段闸（2026-12-10 / EN-5、EN-7、EN-8）：长度/控制字符判据只许来自
  // lib/limits.mjs + lib/field-rules.mjs 的能力函数；工具自己抄一份就红。
  {
    const toolEntries = entries.filter(({ rel }) => rel.startsWith("tools/"));
    const naked = nakedFieldChecks(toolEntries);
    check("工具层不自己写字段长度/控制字符判据", naked.length === 0, naked.slice(0, 5).join("；"));
    // 规则自己也要能红：两条合成判据必须被看见，`.length > 0` 这种非空判断不能误伤。
    const synthetic = nakedFieldChecks([
      { rel: "tools/synthetic-naked.mjs", src: 'if ([...key].length > 40) throw new Error("x");\nif (/[\\u0000-\\u001f]/.test(key)) throw new Error("y");\n' },
      { rel: "tools/synthetic-ok.mjs", src: "if (items.length > 0) ok();\n" },
    ]);
    check("工具层字段闸能抓住裸判据（自检）", synthetic.length === 2, JSON.stringify(synthetic));
  }

}

async function block_P6_write_window() {
  // 6. write 覆写的读取窗口：多段读的并集覆盖全文即可；缺一段仍拒（2026-11-21 修假阳性）。
  {
    const stat = () => ({ mtimeMs: 7, size: 10 });
    const guardOf = () => createWriteGuard({ exists: () => true, stat, lines: () => 300, workspaceRoot: WS, graphPath: GRAPH });
    const read = (guard, offset, limit) =>
      guard({ name: "read", agent: { id: "a" }, arguments: { file_path: "C:\\p\\x.md", offset, limit } });
    const write = (guard) => guard({ name: "write", agent: { id: "a" }, arguments: { file_path: "C:\\p\\x.md" } });

    const half = guardOf();
    read(half, 1, 120);
    check("只读半段还不能覆写", typeof write(half) === "string");

    const twoParts = guardOf();
    read(twoParts, 1, 120);
    read(twoParts, 121, 180);
    check("两段读覆盖全文即可覆写", write(twoParts) === undefined, String(write(twoParts)));

    const gap = guardOf();
    read(gap, 1, 100);
    read(gap, 201, 100);
    check("中间缺一段仍拒", typeof write(gap) === "string");

    const whole = guardOf();
    read(whole, 1, 2000);
    check("单次全文读仍可覆写", write(whole) === undefined, String(write(whole)));

    let calls = 0;
    const changed = createWriteGuard({
      exists: () => true,
      stat: () => ({ mtimeMs: calls++ < 1 ? 7 : 8, size: 10 }),
      lines: () => 300,
      workspaceRoot: WS,
      graphPath: GRAPH,
    });
    read(changed, 1, 300);
    check("读后文件变了仍拒", typeof write(changed) === "string");

    // 两次读之间文件变过：记录会重置；话术必须点明「重置」，不能只说没读到（2026-11-23 现场）。
    let mtime = 7;
    const resetting = createWriteGuard({
      exists: () => true,
      stat: () => ({ mtimeMs: mtime, size: 10 }),
      lines: () => 300,
      workspaceRoot: WS,
      graphPath: GRAPH,
    });
    read(resetting, 1, 120);
    mtime = 8;
    read(resetting, 121, 180);
    const resetMsg = write(resetting);
    check(
      "读记录重置后要点明重置，而不是只说没读",
      typeof resetMsg === "string" && resetMsg.includes("重置") && resetMsg.includes("第 1 行"),
      String(resetMsg),
    );
  }

}

async function block_P7_docs() {
  // 7. 文档策略：标签是错误（拦闸门），行数是警告（只提示）。
  const docs = collectDocs(join(PLUGIN, ".."));
  const realDocs = checkDocs(docs);
  check("文档不写最后更新时间", realDocs.errors.length === 0, realDocs.errors.join("；"));

  const badLabel = checkDocs([{ rel: "手册.md", text: "# x\n最后更新：2026-11-21\n" }]);
  check("文档策略能抓住最后更新时间", badLabel.errors.length === 1, JSON.stringify(badLabel));

  // 2026-12-05（低5）：坏编码文档登记为问题，不让整个收集/守卫抛穿。
  const badEncodingDir = mkdtempSync(join(tmpdir(), "memory-doc-encoding-"));
  try {
    writeFileSync(join(badEncodingDir, "坏.md"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const badDocs = checkDocs(collectDocs(badEncodingDir));
    check(
      "坏编码文档登记为问题而不抛错",
      badDocs.errors.some((line) => line.includes("读不到")),
      JSON.stringify(badDocs.errors),
    );
  } finally {
    rmSync(badEncodingDir, { recursive: true, force: true });
  }

  // 2026-12-09（PS-3）：一个非 UTF-8 / 被占用的源文件不该把 doc-check 与 doc-guard 一起抛穿
  // （守卫层瘫痪）。文档半边（collectDocs/checkDocs）已有同款修复；代码半边照它做——登记成
  // 问题、由 checkRefs 报，不写第二套。
  const badCodeRoot = mkdtempSync(join(tmpdir(), "memory-doc-code-"));
  try {
    writeFileSync(join(badCodeRoot, "坏编码.mjs"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const code = collectCode(badCodeRoot);
    check(
      "坏编码源文件登记成问题而不抛错",
      code.some((entry) => entry.rel === "坏编码.mjs" && String(entry.problem).includes("读不到")),
      JSON.stringify(code),
    );
    const refProblems = checkRefs([...collectDocs(join(PLUGIN, "..")), ...code]);
    check(
      "doc-check 的引用半边如实报出坏编码源文件",
      refProblems.some((line) => line.includes("坏编码.mjs") && line.includes("读不到")),
      refProblems.slice(0, 5).join("；"),
    );
    // doc-guard 走同一条 checkRefs：拒绝（fail-closed），不是抛穿。
    let guardVerdict = "";
    try {
      const guard = createDocGuard({ docsDir: join(PLUGIN, ".."), workspaceRoot: WS, docCode: () => collectCode(badCodeRoot) });
      guardVerdict =
        guard({ name: "write", arguments: { file_path: join(PLUGIN, "..", "手册.md"), content: "x\n" } }) ?? "";
    } catch (error) {
      guardVerdict = `抛穿：${error?.message ?? error}`;
    }
    check(
      "doc-guard 遇到坏编码源文件不抛穿",
      typeof guardVerdict === "string" && guardVerdict.includes("坏编码.mjs") && !guardVerdict.startsWith("抛穿"),
      guardVerdict,
    );

    // 真实 CLI：整树（除 backups/node_modules）拷到临时目录，放一个坏编码 .mjs 再跑 doc-check。
    // 修好前 collectCode 里的 readText 直接抛穿 → node 崩、exit 1；修好后必须 exit 2 并报出该文件。
    const copy = join(badCodeRoot, "plugin");
    cpSync(PLUGIN, copy, {
      recursive: true,
      filter: (from) => !/[\\/](backups|node_modules)([\\/]|$)/.test(from),
    });
    writeFileSync(join(copy, "bad-code.mjs"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const cli = spawnSync(
      process.execPath,
      [join(copy, "sync-docs.mjs"), "--check", "--doc", join(PLUGIN, "..", "手册.md")],
      { encoding: "utf8", timeout: 120000 },
    );
    const cliOut = `${cli.stdout ?? ""}${cli.stderr ?? ""}`;
    check(
      "doc-check 遇到坏编码源文件不抛穿且报出该文件",
      cli.status === 2 && cliOut.includes("bad-code.mjs：读不到") && !/\n\s+at /.test(cliOut),
      `status=${cli.status} ${cliOut.slice(0, 400)}`,
    );
  } finally {
    rmSync(badCodeRoot, { recursive: true, force: true });
  }

  // 2026-12-05（低2）：前缀是任意组合——引用 + 粗体（`> **最后更新**：`）也算标签。
  const quotedBold = checkDocs([{ rel: "手册.md", text: "> **最后更新**：2026-12-01\n" }]);
  check("文档策略能抓住引用里加粗的最后更新时间", quotedBold.errors.length === 1, JSON.stringify(quotedBold));

  const over = checkDocs([{ rel: "评审与设计.md", text: "## 一、\n" + "x\n".repeat(REVIEW_MAX_LINES + 1) }]);
  check(
    "文档超过上限只告警不报错",
    over.errors.length === 0 && over.warnings.length === 1 && over.warnings[0].includes("行数"),
    JSON.stringify(over),
  );

  const log = checkDocs([{ rel: "变更记录.md", text: "x\n".repeat(1000) }]);
  check("变更记录不受行数上限约束", log.warnings.length === 0, JSON.stringify(log));

}

async function block_P7c_doc_identity() {
  // 7b. 文档身份（M-13，2026-12-10）：身份按顶层路径算，嵌套同名不是那份文档。
  // 红例：把 docIdentity 改回 basename 语义（isRoot 恒 true）——下面三条都会红。
  check(
    "docIdentity：顶层是 isRoot、嵌套同名不是那份文档",
    docIdentity("评审与设计.md").isRoot === true &&
      docIdentity("评审与设计.md").name === "评审与设计" &&
      docIdentity("子目录/评审与设计.md").isRoot === false,
    JSON.stringify([docIdentity("评审与设计.md"), docIdentity("子目录/评审与设计.md")]),
  );
  // 两个方向都要钉：嵌套同名既不能「顶替」（§99 被当真）也不能「误报」（§一 被说成不存在）。
  const nested = checkRefs([
    { rel: "评审与设计.md", text: "## 一、约束条件\n" },
    { rel: "子目录/评审与设计.md", text: "## 99、嵌套同名\n" },
    { rel: "手册.md", text: "见 评审与设计.md §" + "99。\n见 评审与设计.md §1。\n" },
  ]);
  check(
    "嵌套同名不顶替真文档（节号两个方向）",
    nested.some((line) => line.includes("§99")) && !nested.some((line) => line.includes("§一")),
    nested.join("；") || "两边都没报——判据没看见嵌套同名的 §99",
  );
  // 嵌套的「评审与设计.md」只按普通文档查：不套 §零 日期/勾选/「开放」，也不吃 120 行上限。
  const nestedReview = checkDocs([{ rel: "子目录/评审与设计.md", text: "## 一、x\n" + "y\n".repeat(300) }]);
  check(
    "嵌套评审文档只按普通文档查（不套 §零/勾选/120 行）",
    nestedReview.errors.length === 0 &&
      nestedReview.warnings.length === 1 &&
      nestedReview.warnings[0].includes("250"),
    JSON.stringify(nestedReview),
  );
  // M-15：变更记录不是整份豁免——标签行照样拦，只豁免行数上限与引用。
  const changelogLabel = checkDocs([{ rel: "变更记录.md", text: "- 最后更新：2026-12-01\n" }]);
  check(
    "checkDocs 仍报变更记录标签行（豁免不扩面）",
    changelogLabel.errors.length === 1 && changelogLabel.errors[0].includes("最后更新"),
    JSON.stringify(changelogLabel),
  );
  check(
    "paths.isChangelog 只认顶层变更记录",
    isChangelog("变更记录.md") === true &&
      isChangelog("子目录/变更记录.md") === false &&
      isChangelog("手册.md") === false,
    JSON.stringify([isChangelog("变更记录.md"), isChangelog("子目录/变更记录.md"), isChangelog("手册.md")]),
  );
  // M-14：docNames() 与实际文件对账。收不到的名字（如「待办」）要么删，要么写进 externalDocNames()。
  const memoryRoot = join(PLUGIN, "..");
  const parentRoot = join(memoryRoot, "..");
  const topDocs = new Set(collectDocs(memoryRoot).map((entry) => entry.rel.replace(/\.md$/, "")));
  check(
    "DOC_NAMES 每一项都在记忆系统顶层",
    docNames().every((name) => topDocs.has(name)),
    `${docNames().filter((name) => !topDocs.has(name)).join("、")} 在顶层不存在`,
  );
  const parentDocs = new Set(collectDocs(parentRoot).map((entry) => entry.rel.replace(/\.md$/, "")));
  check(
    "EXTERNAL_DOC_NAMES 确实在上一层（_AI协作区）且不在顶层",
    externalDocNames().every((name) => parentDocs.has(name) && !topDocs.has(name)),
    `${externalDocNames().filter((name) => !parentDocs.has(name) || topDocs.has(name)).join("、")} 位置不对`,
  );
  check(
    "DOC_NAMES 与 EXTERNAL_DOC_NAMES 不重叠",
    docNames().every((name) => !externalDocNames().includes(name)),
    "",
  );
  // 红例：从 ALT 删掉外部名单 → “待办 §99”落进 BARE 兜底，报「本文件 §99 不存在」。
  const externalRef = checkRefs([{ rel: "手册.md", text: "## 一、x\n见 待办 §99。\n" }]);
  check(
    "外部文档名仍被引用语法识别（本文件 §N 不误报）",
    externalRef.length === 0,
    externalRef.join("；"),
  );
  // M-13 的扫描面：doc-policy 不再用整条 rel 比文档名（红例：写回 `rel === "评审与设计.md"`）。
  const docPolicyCode = sanitize(readText(join(PLUGIN, "lib", "doc-policy.mjs")), { keepStrings: true });
  check(
    "doc-policy 不再用整条 rel 判文档名",
    !/\brel\s*===\s*"[^"]+\.md"/.test(docPolicyCode),
    (/\brel\s*===\s*"[^"]+\.md"/.exec(docPolicyCode)?.[0] ?? "").trim(),
  );
  // 判据自身要能红：把旧写法合成回来必须命中（剥注释、保留字符串）。
  check(
    "doc-policy 的 rel 判据扫描能抓住旧写法（自检）",
    /\brel\s*===\s*"[^"]+\.md"/.test(sanitize('if (rel === "评审与设计.md") {', { keepStrings: true })),
    "",
  );
  // M-01 的接口侧：doc-guard 调工作区根取值器时必须把 execution 传进去（红例：写回 `root()`）。
  const docGuardCode = sanitize(readText(join(PLUGIN, "lib", "doc-guard.mjs")));
  check(
    "doc-guard 调工作区根取值器时传 execution",
    /\broot\(\s*execution\s*\)/.test(docGuardCode),
    "没找到 root(execution)",
  );
  check(
    "doc-guard 的 execution 判据能抓住写回 root()（自检）",
    /\broot\(\s*execution\s*\)/.test(sanitize("const target = resolveTarget(raw, { workspaceRoot: root(execution) });")) &&
      !/\broot\(\s*execution\s*\)/.test(sanitize("const target = resolveTarget(raw, { workspaceRoot: root() });")),
    "",
  );

  // 7c. 变更记录守卫（M-15）：整份早退已删——写「最后更新」必须被拒，正常表格行必须放行。
  const changelogGuardDir = mkdtempSync(join(tmpdir(), "memory-docguard-changelog-"));
  try {
    const changelogFile = join(changelogGuardDir, "变更记录.md");
    writeFileSync(changelogFile, "| 日期 | 版本 | 变更 |\n| --- | --- | --- |\n", "utf8");
    const changelogGuard = createDocGuard({ docsDir: changelogGuardDir, workspaceRoot: WS });
    const writeChangelog = (content) => changelogGuard({ name: "write", arguments: { file_path: changelogFile, content } });
    check(
      "doc-guard 拒绝变更记录里的「最后更新」行（M-15）",
      typeof writeChangelog("- 最后更新：2026-12-01\n") === "string",
      String(writeChangelog("- 最后更新：2026-12-01\n")),
    );
    check(
      "doc-guard 仍放行变更记录正常表格行（M-15）",
      writeChangelog("| 2026-12-02 | v2 | 正常一行 |\n") === undefined,
      String(writeChangelog("| 2026-12-02 | v2 | 正常一行 |\n")),
    );
  } finally {
    rmSync(changelogGuardDir, { recursive: true, force: true });
  }

}

async function block_P8_review() {
  // 8. 评审的结构规则：日期只在 §零、无勾选、无「开放」标题。
  const dated = checkDocs([{ rel: "评审与设计.md", text: "## 零、x\n2026-11-11\n\n## 一、y\n2026-11-21\n" }]);
  check("评审 §0 之外没有日期", dated.errors.some((p) => p.includes("日期")), dated.errors.join("；"));
  // E-10（2026-12-05）：缺「## 一、」锚点不能整条日期检查静默失效。
  const noAnchor = checkDocs([{ rel: "评审与设计.md", text: "没有锚点的正文\n" }]);
  check("评审缺 §一 锚点时报错（E-10）", noAnchor.errors.some((p) => p.includes("锚点")), JSON.stringify(noAnchor));
  // E-9（2026-12-05）：连写的编号后面那个也要核，不能只看第一个。
  const followOn = checkRefs([
    { rel: "架构.md", text: "## 一、x\n**D11 决策甲**\n" },
    { rel: "手册.md", text: "架构 D" + "11、D" + "12\n" },
  ]);
  check("同一列表里的后续 D 号也核（E-9）", followOn.some((p) => p.includes("D12")), followOn.join("；"));

  const checked = checkDocs([{ rel: "评审与设计.md", text: "- [ ] 待办\n" }]);
  check("评审没有待办勾选", checked.errors.some((p) => p.includes("勾选")), checked.errors.join("；"));

  const opened = checkDocs([{ rel: "评审与设计.md", text: "## 开放问题\n" }]);
  check("评审没有「开放」标题", opened.errors.some((p) => p.includes("开放")), opened.errors.join("；"));

  // 9. 引用解析：节（含同文档）与决策。
  const refs = checkRefs([
    { rel: "手册.md", text: "## 4. 数据模型\n" },
    { rel: "架构.md", text: "见 手册.md §4。\n见 手册.md §9" + "9。\n" },
  ]);
  check("引用解析能抓住不存在的节", refs.length === 1 && refs[0].includes("§99"), refs.join("；"));

  const refsD = checkRefs([
    { rel: "架构.md", text: "## 4. 架构决策记录\n\n- **D1 ...\n" },
    { rel: "手册.md", text: "见 架构 D" + "1。\n见 架构 D" + "99。\n" },
  ]);
  check("引用解析能抓住不存在的决策", refsD.length === 1 && refsD[0].includes("D99"), refsD.join("；"));

  // 2026-12-04 审计：`手册 \`§5\``（名字 + 空格 + 反引号）原先落进 BARE_RE 报「本文件 §5 不存在」的假错。
  const spacedRef = checkRefs([
    { rel: "手册.md", text: "## 5. x\n" },
    { rel: "架构.md", text: "见 手册 `§5`。\n" },
  ]);
  check("名字与反引号之间有空格也算引用", spacedRef.length === 0, spacedRef.join("；"));

  const realRefs = checkRefs([...collectDocs(join(PLUGIN, "..")), ...collectCode(PLUGIN)]);
  check("真实文档与代码的引用都能解析", realRefs.length === 0, realRefs.slice(0, 5).join("；"));

  // 10. 文档守卫：写之前拒错误，行数只告警。
  const guardDir = mkdtempSync(join(tmpdir(), "memory-docguard-"));
  try {
    const guardFile = join(guardDir, "评审与设计.md");
    writeFileSync(guardFile, "## 零、设计初衷（2026-11-11）\n\n## 一、约束条件\n", "utf8");
    const guard = createDocGuard({ docsDir: guardDir, workspaceRoot: WS });
    const write = (content) => guard({ name: "write", arguments: { file_path: guardFile, content } });
    check(
      "文档守卫拒绝最后更新时间",
      typeof write("最后更新：2026-11-21\n") === "string",
      String(write("最后更新：2026-11-21\n")),
    );
    check(
      "文档守卫放行正常写入",
      write("## 零、设计初衷（2026-11-11）\n\n## 一、约束条件\n") === undefined,
      String(write("## 零、设计初衷（2026-11-11）\n\n## 一、约束条件\n")),
    );
    const edit = (oldString, newString) =>
      guard({ name: "edit", arguments: { file_path: guardFile, old_string: oldString, new_string: newString } });
    check(
      "文档守卫拒绝在 §零 之外加日期",
      typeof edit("## 一、约束条件", "## 一、约束条件\n2026-11-21") === "string",
      String(edit("## 一、约束条件", "## 一、约束条件\n2026-11-21")),
    );
    check(
      "文档守卫放行超行数（只告警）",
      edit("## 一、约束条件", "## 一、约束条件\n" + "x\n".repeat(REVIEW_MAX_LINES)) === undefined,
      String(edit("## 一、约束条件", "## 一、约束条件\n" + "x\n".repeat(REVIEW_MAX_LINES))),
    );
  } finally {
    rmSync(guardDir, { recursive: true, force: true });
  }

  // 11. 守卫也查引用：改掉手册的节号，架构里指向它的引用必须当场红。
  const refGuardDir = mkdtempSync(join(tmpdir(), "memory-docguard-ref-"));
  try {
    const emptyPlugin = join(refGuardDir, "plugin");
    mkdirSync(emptyPlugin, { recursive: true });
    writeFileSync(join(refGuardDir, "手册.md"), "## 4. 数据模型\n", "utf8");
    writeFileSync(join(refGuardDir, "架构.md"), "见 手册.md §4。\n", "utf8");
    const guard = createDocGuard({ docsDir: refGuardDir, workspaceRoot: WS });
    const out = guard({
      name: "edit",
      arguments: {
        file_path: join(refGuardDir, "手册.md"),
        old_string: "## 4. 数据模型",
        new_string: "## 5. 数据模型",
      },
    });
    check("文档守卫拒绝破坏引用的编辑", typeof out === "string" && out.includes("§4"), String(out));
  } finally {
    rmSync(refGuardDir, { recursive: true, force: true });
  }

}

async function block_P9_holes() {
  // 12. 职责声明（#5·执法阶梯第 2 级，2026-12-12）：C22 §7 的「关键判据进 policy」。
  // 与 tests/decl/boundary-points.mjs 的 checks 同源对拍；这里额外钉「表自身在词表内」——decl 套件的 H7
  // 只在跑 --only=decl 时生效，policy 是每轮都在的门，关键判据要在这层也响。
  {
    // compare 自带声明表形状校验（非法 duty / 空 family 会抛）——这里接住，让两条断言各自红，
    // 而不是一个坏声明把整个 policy 套件 CRASH 掉（那样后面的断言全不跑）。
    let entries = [];
    let compareError = "";
    try {
      entries = boundaryPoints.compare(boundaryPoints.decl, boundaryPoints.live({ plugin: PLUGIN }));
    } catch (error) {
      compareError = String(error?.message ?? error);
    }
    const first = entries.slice(0, 3).map((entry) => `${entry.kind} ${entry.key}`).join("；");
    check(
      "职责声明：真实树 no-decl/no-live/unknown-live/duty-unsupported/unknown-shape 全为 0",
      compareError === "" && entries.length === 0,
      compareError !== "" ? `声明表形状坏了，compare 抛错：${compareError}` : entries.length === 0 ? "" : `${entries.length} 条：${first}`,
    );

    // 2026-12-13（批4b）：DUTY_UNSUPPORTED_EXEMPT 已删（0 条、没豁免任何东西）。反向半边只剩"必须为空"一条。
    const unsupported = entries.filter((entry) => entry.kind === "duty-unsupported");
    check(
      "职责声明：真实树 duty-unsupported 为空",
      compareError === "" && unsupported.length === 0,
      compareError !== ""
        ? `声明表形状坏了，compare 抛错：${compareError}`
        : unsupported.slice(0, 3).map((entry) => `${entry.key} → ${entry.decl.duties.filter((duty) => !entry.live.duties.includes(duty)).join(",")}`).join("；"),
    );

    const declared = Object.values(boundaryPoints.decl.entries);
    const dutySet = new Set(DUTIES);
    const problems = [];
    for (const entry of declared) {
      if (typeof entry?.family !== "string" || entry.family.trim() === "") problems.push(`${entry?.id}: family 为空`);
      if (!Array.isArray(entry?.duties)) {
        problems.push(`${entry?.id}: duties 必须是数组`);
        continue;
      }
      if (entry.duties.length === 0) {
        // cli-params 允许空 duties（纯编排/只打印），但 why 要写明判据；其它边界点仍必须非空。
        if (!String(entry?.id ?? "").endsWith("#cli-params")) problems.push(`${entry?.id}: 非 cli-params 边界点的 duties 不能为空`);
        else if (typeof entry?.why !== "string" || !entry.why.includes("纯编排") || !entry.why.includes("不碰能力")) {
          problems.push(`${entry?.id}: cli-params 空 duties 时 why 必须写明「纯编排/只打印，不碰能力」`);
        }
        continue;
      }
      const bad = entry.duties.filter((duty) => !dutySet.has(duty));
      if (bad.length > 0) problems.push(`${entry.id}: 词表外 duty ${bad.join(",")}`);
    }
    check(
      "职责声明：每条 HOLES 的 duties ⊆ 词表 且 family 非空",
      problems.length === 0,
      problems.length === 0 ? "" : `${problems.length} 条：${problems.slice(0, 3).join("；")}`,
    );
  }

}

async function block_P10_facts() {
  // 13. 完备性账面（#11，2026-12-12 双射版）：live（运行期字符串集合常量）↔ FACTS。
  //   owner 由人写（facts.mjs）、值集合由扫描器算（facts-scan.mjs）；local 类不参与 literal-copy/消费判定。
  {
    let ledger;
    let scanError = "";
    try {
      ledger = scanFacts({ plugin: PLUGIN });
    } catch (error) {
      scanError = String(error?.message ?? error);
      ledger = { facts: [], noDecl: [], noLive: [], declared: [], liveCount: 0, localCount: 0 };
    }
    const describeDecl = (item) => `${item.owner}（${item.values.slice(0, 5).join(",")}）`;

    // ① no-decl：运行期层有、FACTS 无 → 新数组必须登记（哪怕登记成 local）。
    check(
      "账面：live 都有主人（no-decl 为空）",
      scanError === "" && ledger.noDecl.length === 0,
      scanError !== "" ? `扫描器抛错：${scanError}` : `${ledger.noDecl.slice(0, 3).map(describeDecl).join("；")}。新字符串集合须登记 FACTS（local 也算）；同值若在别处手抄或写成比较链，是第二实现，收进单一来源或删掉`,
    );

    // ② no-live：FACTS 有、运行期层无 → 登记了不存在的符号。
    check(
      "账面：FACTS 都对得上 live（no-live 为空）",
      scanError === "" && ledger.noLive.length === 0,
      scanError !== "" ? `扫描器抛错：${scanError}` : ledger.noLive.slice(0, 3).map((item) => `${item.id}（${item.owner}）`).join("；"),
    );

    // ③ no-owner / literal-copy / why-copies-values（三种副本都算问题）。
    const hardProblems = [
      ...ledger.facts.flatMap((result) =>
        result.problems
          .filter((problem) => problem.kind === "no-owner" || problem.kind === "literal-copy" || problem.kind === "why-copies-values")
          .map((problem) => `${result.id}: ${problem.kind} —— ${problem.hint}`),
      ),
      ...ledger.declared.flatMap((entry) => entry.problems.map((problem) => `${entry.id}: ${problem.kind} —— ${problem.hint}`)),
    ];
    check(
      "账面：owner 存在、无字面量副本、why 不抄值（no-owner/literal-copy/why-copies-values 为空）",
      scanError === "" && hardProblems.length === 0,
      scanError !== "" ? `扫描器抛错：${scanError}` : hardProblems.slice(0, 3).join("；"),
    );

    // ④ 消费点：非 local 的 fact 至少一处 import；确实零消费的进 ZERO_CONSUMER_EXEMPT（≤2，每条写理由）。
    const exemptIds = new Set();
    const exemptProblems = [];
    for (const entry of ZERO_CONSUMER_EXEMPT) {
      if (typeof entry?.id !== "string" || entry.id === "") exemptProblems.push("豁免条目缺 id");
      else if (typeof entry?.why !== "string" || entry.why.trim() === "") exemptProblems.push(`${entry.id}: 豁免缺理由`);
      else exemptIds.add(entry.id);
      if (!FACTS.some((fact) => fact.id === entry?.id)) exemptProblems.push(`${entry?.id ?? "?"}: 豁免指向不存在的 fact`);
    }
    if (ZERO_CONSUMER_EXEMPT.length > 2) exemptProblems.push(`零消费豁免 ${ZERO_CONSUMER_EXEMPT.length} 条 > 2`);
    const consumerProblems = [];
    for (const result of ledger.facts) {
      if (result.consumers.length > 0) continue;
      if (result.problems.some((problem) => problem.kind === "no-owner")) continue; // owner 不存在由③点名，不重复报
      if (exemptIds.has(result.id)) continue;
      if (result.kind === "local") continue; // local 是文件内部自用列表，没有跨文件消费者
      const owner = FACTS.find((fact) => fact.id === result.id)?.owner ?? "?";
      consumerProblems.push(`${result.id}: 零消费且未豁免（owner ${owner}）`);
    }
    const allProblems = [...exemptProblems, ...consumerProblems];
    check(
      "账面：非 local fact 至少一处 import（零消费须豁免 ≤2）",
      scanError === "" && allProblems.length === 0,
      scanError !== "" ? `扫描器抛错：${scanError}` : allProblems.slice(0, 3).join("；"),
    );

    // ⑤ 声明面：immunity/tables 的声明数据等，只要求「表里登记 + 符号存在」。
    const declaredProblems = ledger.declared.flatMap((entry) => entry.problems.map((problem) => `${entry.id}: ${problem.kind} —— ${problem.hint}`));
    check(
      "账面：声明面已登记且符号存在（DECLARED_SURFACE）",
      scanError === "" && declaredProblems.length === 0,
      scanError !== "" ? `扫描器抛错：${scanError}` : declaredProblems.slice(0, 3).join("；"),
    );

    if (scanError === "") {
      const anyProblem = ledger.noDecl.length > 0 || ledger.noLive.length > 0 || hardProblems.length > 0 || allProblems.length > 0 || declaredProblems.length > 0;
      if (anyProblem) for (const line of summarizeProblems(ledger, 10)) console.log(`  账面：${line}`);
    }
  }

  // 14. 元表：新声明表必须登记（2026-12-13 批 3）。
  // 实况面自动枚举：immunity/tables/*.mjs 的导出表 + lib 的声明面（*-face.mjs、layers/suite-names/shell-tools）。
  // 账本自身（FACTS/DECLARED_SURFACE）不登记自己，例外写在 tests/tables-scan.mjs 的 LEDGER_META。
  {
    const tableDir = join(PLUGIN, "immunity", "tables");
    const walkTable = (rel = "") =>
      readdirSync(rel === "" ? tableDir : join(tableDir, rel), { withFileTypes: true }).flatMap((entry) => {
        const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
        return entry.isDirectory() ? walkTable(next) : [next];
      });
    const tableFiles = walkTable().sort();
    const tableSources = tableFiles
      .filter((rel) => rel.endsWith(".mjs"))
      .map((rel) => ({ file: `immunity/tables/${rel}`, source: readText(join(tableDir, rel)) }));
    const jsonSources = {};
    for (const rel of tableFiles.filter((name) => name.endsWith(".json"))) {
      jsonSources[`immunity/tables/${rel}`] = JSON.parse(readText(join(tableDir, rel)));
    }
    // tests/ 旧位置残留：表集中到 immunity/tables/、豁免到 immunity/exemptions/；残留由扫描器判红。
    const legacySources = readdirSync(join(PLUGIN, "tests"))
      .filter((name) => name.endsWith(".lock.json") || name === "spawn-read.json" || name === "untested.json")
      .sort()
      .map((name) => ({ file: `tests/${name}` }));
    const libSources = [
      ...loadSources(PLUGIN).filter((item) => item.file.startsWith("lib/")),
      { file: "immunity/layer-rules.mjs", source: readText(join(PLUGIN, "immunity", "layer-rules.mjs")) },
      { file: "tests/suite-names.mjs", source: readText(join(PLUGIN, "tests", "suite-names.mjs")) },
    ];
    // 2026-12-13（批4）：tests/ 侧的声明表也进实况面（命名约定 *-face.mjs）——
    // 豁免面 EXEMPTION_REGISTRY 自己也是表，不许"因为放在 tests/ 就不被表扫描看见"。
    const testsDir = join(PLUGIN, "tests");
    const testFaceSources = readdirSync(testsDir)
      .filter((name) => name.endsWith("-face.mjs"))
      .sort()
      .map((name) => ({ file: `tests/${name}`, source: readText(join(testsDir, name)) }));
    const tablesReport = scanTables({
      declared: DECLARED_SURFACE,
      tableSources,
      libSources,
      testFaceSources,
      jsonSources,
      legacySources,
    });
    const shortTable = (list) => (list.length === 0 ? "" : `${list.slice(0, 5).join("；")}${list.length > 5 ? `；…共 ${list.length} 条` : ""}`);
    check("元表：新表都在 DECLARED_SURFACE（no-decl 为空）", tablesReport.noDecl.length === 0, shortTable(tablesReport.noDecl));
    check("元表：登记都指向存在的模块与导出（no-live/no-owner 为空）", tablesReport.noLive.length === 0 && tablesReport.noOwner.length === 0, shortTable([...tablesReport.noLive, ...tablesReport.noOwner]));
    check("元表：登记表形状（id/owner/why 非空、不重复）", tablesReport.shape.length === 0, shortTable(tablesReport.shape));
    const silentFields = OPS.flatMap((op) =>
      Object.entries(op.fields ?? {})
        .filter(([, field]) => (!Array.isArray(field?.checks) || field.checks.length === 0) && !(typeof field?.reportOnly === "string" && field.reportOnly.trim() !== ""))
        .map(([name]) => `${op.t}.${name}`),
    );
    check("op 白名单：空 checks 必须配 reportOnly（不静默空）", silentFields.length === 0, silentFields.join("；"));

    // 红例①：合成一张未登记的新表 → no-decl（不必真有文件）。
    const newTable = [{ file: "immunity/tables/new-table.mjs", source: "export const NEW_TABLE = [\n];\n" }];
    const undeclared = scanTables({ declared: [], tableSources: newTable, libSources: [], jsonSources: {} });
    check("元表：合成新表未登记 → no-decl（自检）", undeclared.noDecl.some((line) => line.includes("NEW_TABLE")), undeclared.noDecl.join("；"));
    // 红例②：合成悬空登记 → 文件不在 = no-live；文件在、符号不在 = no-owner。
    const fakeDecl = (owner) => ({ id: "X", owner, why: "自检合成" });
    const dangling = scanTables({
      declared: [fakeDecl("lib/missing.mjs::TABLE"), fakeDecl("lib/layers.mjs::NOPE")],
      tableSources: [],
      libSources: [
        { file: "lib/layers.mjs", source: "export const LAYERS = [\n];\n" },
        { file: "lib/suite-names.mjs", source: "export const SUITE_NAMES = [\n];\n" },
        { file: "lib/shell-tools.mjs", source: 'const SHELL_TOOLS = ["x"];\n' },
      ],
      jsonSources: {},
    });
    check("元表：合成悬空登记 → no-live / no-owner（自检）", dangling.noLive.length === 1 && dangling.noOwner.length === 1, [...dangling.noLive, ...dangling.noOwner].join("；"));
    // 红例③：JSON 表未登记 → no-decl；tests/ 旧位置残留 → no-decl（文案指向 immunity/tables）。
    const undeclaredJson = scanTables({ declared: [], jsonSources: { "immunity/tables/locks/new.json": {} } });
    check("元表：合成 JSON 表未登记 → no-decl（自检）", undeclaredJson.noDecl.some((line) => line.includes("new.json")), undeclaredJson.noDecl.join("；"));
    const l2 = scanTables({ declared: DECLARED_SURFACE, tableSources: [{ file: "immunity/registry/face-registry.mjs", source: "export const FACE_REGISTRY = [\n];\n" }], libSources: [], jsonSources: {}, legacySources: [] });
    check("元表：L2 登记目录不得进实况面（自检）", l2.noDecl.some((line) => line.includes("immunity/registry")), l2.noDecl.join("；"));
    const legacy = scanTables({ declared: [], legacySources: [{ file: "tests/old.lock.json" }] });
    check(
      "元表：tests/ 残留旧表 → no-decl（自检）",
      legacy.noDecl.some((line) => line.includes("old.lock.json") && line.includes("immunity/tables")),
      legacy.noDecl.join("；"),
    );
    // 批8：covers 证据索引（报告 + 红证；硬红口径待裁定，见 tmp/12.13/reports/covers-evidence.md）。
    const coversGaps = realProblems(PLUGIN);
    const reverseGaps = (() => {
      const runtime = [];
      const walk = (rel) => {
        for (const entry of readdirSync(join(PLUGIN, rel), { withFileTypes: true })) {
          const next = `${rel}/${entry.name}`;
          if (entry.isDirectory()) walk(next);
          else if (entry.name.endsWith(".mjs")) runtime.push({ file: next, source: readText(join(PLUGIN, next)) });
        }
      };
      for (const dir of ["lib", "domains", "organs", "tools", "wire"]) walk(dir);
      return missingCovers({ suites: coversSuiteSources(PLUGIN), sources: runtime });
    })();
    check("covers 反向：直接证据的文件都在 covers（under-claim 为空）", reverseGaps.length === 0, reverseGaps.slice(0, 5).map((item) => `${item.suite}→${item.file}（${item.kind}）`).join("；"));
    const reverseCanary = missingCovers({ suites: [{ name: "x", covers: [], source: "import { a } from \"../../lib/forward.mjs\";" }], sources: [{ file: "lib/forward.mjs", source: "export const a = 1;" }] });
    check("covers 反向：删 covers 但保留 import → 红（自检）", reverseCanary.length === 1 && reverseCanary[0].kind === "import", JSON.stringify(reverseCanary));
    check("covers 证据索引：真实树缺直接证据（报告，待裁定）", true, `缺直接证据 ${coversGaps.length} 条`);
    const fakeCovers = coversEvidenceProblems({ suites: [{ name: "x", covers: ["lib/nope.mjs"], source: 'import { check } from "../harness.mjs";' }] });
    check("covers 证据索引：假 covers 无证据 → 红（自检）", fakeCovers.length === 1, JSON.stringify(fakeCovers));
    const okCovers = coversEvidenceProblems({ suites: [{ name: "x", covers: ["lib/a.mjs"], source: 'import { a } from "../../lib/a.mjs";' }] });
    check("covers 证据索引：直接 import → 放行（自检）", okCovers.length === 0, JSON.stringify(okCovers));
  }

  // 15. 事实链窄版反向（2026-12-13 批 3，用户裁定 A）：值域 7 + op 9，零豁免。
  // 实况：FACTS 的 kind=值域（EMPTY_CARD_VALUES 是验证面词表，按 7 条口径排除，例外有腐烂检查）+
  //      boundary-points 扫描器推导的 #op-branch 洞。声明：CHAINS.factId / CHAIN_FACTS。
  // 不做：词表 2 / 白名单 7 / local；字段事实（factId=null 的消费由 scanChains 的 unknown-fact 管）。
  {
    const scannedHoles = scanHoles({ plugin: PLUGIN }).holes;
    const reverse = chainReverseGaps({
      chains: CHAINS,
      chainFacts: CHAIN_FACTS,
      facts: FACTS,
      holes: scannedHoles,
      valueFactExclusions: ["EMPTY_CARD_VALUES"],
    });
    const shortChain = (list) => (list.length === 0 ? "" : list.slice(0, 5).join("；"));
    check("事实链反向：值域/op 都有链与 CHAIN_FACTS（no-decl 为空）", reverse.noDecl.length === 0, shortChain(reverse.noDecl));
    check("事实链反向：链与 CHAIN_FACTS 都指向存在的事实（no-consumer 为空）", reverse.noConsumer.length === 0, shortChain(reverse.noConsumer));
    check("事实链反向：例外表不腐（EMPTY_CARD_VALUES 仍是值域且仍无链）", reverse.staleExclusions.length === 0, shortChain(reverse.staleExclusions));

    const redNoDecl = chainReverseGaps({
      chains: [],
      chainFacts: [],
      facts: [{ id: "NEW_VALUE", kind: "值域" }],
      holes: [{ id: "organs/ledger.mjs::applyOperation/ghost#op-branch" }],
    });
    check(
      "事实链反向：合成值域/op 无链 → no-decl（自检）",
      redNoDecl.noDecl.some((line) => line.includes("NEW_VALUE")) && redNoDecl.noDecl.some((line) => line.includes("op.ghost")),
      redNoDecl.noDecl.join("；"),
    );

    const redNoConsumer = chainReverseGaps({
      chains: [{ id: "x", factId: "NOPE" }],
      chainFacts: [{ id: "op.ghost" }, { id: "no.such.chain" }],
      facts: [],
      holes: [],
    });
    check(
      "事实链反向：合成链/CHAIN_FACTS 指向不存在 → no-consumer（自检）",
      redNoConsumer.noConsumer.some((line) => line.includes("NOPE")) &&
        redNoConsumer.noConsumer.some((line) => line.includes("op.ghost")) &&
        redNoConsumer.noConsumer.some((line) => line.includes("no.such.chain")),
      redNoConsumer.noConsumer.join("；"),
    );

    const stale = chainReverseGaps({
      chains: [{ id: "e", factId: "E" }],
      chainFacts: [],
      facts: [{ id: "E", kind: "值域" }],
      holes: [],
      valueFactExclusions: ["E"],
    });
    check("事实链反向：例外已有链 → 例外表腐烂（自检）", stale.staleExclusions.length === 1, stale.staleExclusions.join("；"));
  }

}

async function block_P11_chains() {
  // 14. 事实链（P3 报告模式，2026-12-12）：三张种子链的五类问题 + owner 结构。
  // 纯函数在 tests/fact-chains-scan.mjs；这里只负责装配实况（符号索引 + 文件边）与断言。
  {
    let problems = [];
    let scanError = "";
    try {
      const sources = loadSources(PLUGIN);
      const symbols = buildSymbolIndex(sources);
      const edges = buildFileEdges(sources);
      const callPoints = buildCallPoints(sources);
      // DI 组装边（第三边源）：只认组装处显式实参；工厂模块 → 依赖模块。
      const di = scanDiEdges({ composerSources: loadComposerSources(PLUGIN) });
      const diEdges = new Set(di.edges.map((edge) => `${edge.factoryModule}->${edge.depModule}`));
      problems = scanChains({ chains: CHAINS, holes: HOLES, facts: FACTS, chainFacts: CHAIN_FACTS, symbols, edges, callPoints, diEdges });
    } catch (error) {
      scanError = String(error?.message ?? error);
    }
    check(
      "事实链：所有链五类问题为空（no-owner/broken-link/multi-owner/no-such-point/unknown-fact）",
      scanError === "" && problems.length === 0,
      scanError !== "" ? `扫描器抛错：${scanError}` : summarizeChainProblems(problems, 3).join("；"),
    );
    const structure = [];
    for (const chain of CHAINS) {
      if (Array.isArray(chain.instances)) {
        // op 模板：owner 在实例上；结构由下面单独一条断言钉（实例数 = 9 + 每个实例 owner 在 points）。
        continue;
      }
      if (typeof chain.owner !== "string" || chain.owner === "") structure.push(`${chain.id}: owner 缺失`);
      else if (!chain.points.some((point) => point.at === chain.owner)) structure.push(`${chain.id}: owner 不在 points 里`);
    }
    check(
      "事实链：每条链恰一个 owner 且在 points 里",
      scanError === "" && structure.length === 0,
      structure.slice(0, 3).join("；"),
    );
    // op 模板：实例数写死 9，且每个实例的 owner 必须在其展开后的 points 里。
    const opTemplate = CHAINS.find((chain) => Array.isArray(chain.instances));
    const opProblems = [];
    if (opTemplate === undefined) opProblems.push("没有 op 模板链");
    else {
      if (opTemplate.instances.length !== 9) opProblems.push(`${opTemplate.id}: 实例数 ${opTemplate.instances.length} ≠ 9`);
      for (const inst of opTemplate.instances) {
        const ats = [typeof inst.tool === "string" && inst.tool !== "" ? `${inst.tool}#tool-execute` : null, inst.domain, inst.owner].filter(Boolean);
        if (!ats.includes(inst.owner)) opProblems.push(`${opTemplate.id}.${inst.name}: owner 不在实例 points 里`);
      }
    }
    check(
      "事实链：op 模板实例数 = 9 且实例 owner 在 points 里",
      opProblems.length === 0,
      opProblems.slice(0, 3).join("；"),
    );
    // factId 对齐：值域类必须引用 FACTS 的 id；字段级（null）必须登记在 CHAIN_FACTS。
    const factProblems = [];
    for (const chain of CHAINS) {
      if (!Object.prototype.hasOwnProperty.call(chain, "factId")) factProblems.push(`${chain.id}: 缺 factId 字段`);
      else if (chain.factId === null) {
        if (!CHAIN_FACTS.some((fact) => fact.id === chain.id)) factProblems.push(`${chain.id}: 字段级事实未在 CHAIN_FACTS 登记`);
      } else if (!FACTS.some((fact) => fact.id === chain.factId)) {
        factProblems.push(`${chain.id}: FACTS 里没有 factId ${chain.factId}`);
      }
    }
    check(
      "事实链：factId 与账面对齐（值域引用 FACTS / 字段级登记 CHAIN_FACTS）",
      factProblems.length === 0,
      factProblems.slice(0, 3).join("；"),
    );
  }
}

export const blocks = [
  {
    name: "P0-succession",
    asserts: [
      "取代链：指向仍 active 被点出",
      "取代链：自指被点出",
      "取代链：成环被点出",
      "取代链：多个继任者被点出",
      "取代链：健康链不误报",
    ],
    run: async () => {
      await prologue();
      await block_P0_succession();
    },
  },
  {
    name: "P1-write-guard",
    asserts: [
      "不写 cordis.patch.yml",
      "不写 profile 的 package.json",
      "插件自己的 package.json 不算 profile",
      "别的项目的 package.json 不受 profile 规则管",
      "改 patch：old_string 唯一 → 放行并备份",
      "改 patch：old_string 缺失 → 拒且不备份",
      "改 patch：old_string 出现两次 → 拒",
      "B 级 cordis.yml 一律拒",
      "profile 外文件不管",
      "当天超过 2 份只留首尾",
      "总量超过 6 份删最老",
      "backupBeforeEdit 返回真实存在的备份",
      "重载：没有标记行就拒绝",
      "重载：标记行重复也拒绝",
      "重载：只改标记行，且同一时间戳幂等",
      "重载守卫：没有 baseline 也先警告",
      "重载守卫：5 分钟内同 agent 再发放行",
      "重载守卫：树一致时手改先警告",
      "重载守卫：树一致时第二回放行",
      "重载守卫：超过 5 分钟重新警告",
      "重载守卫：树变了先警告",
      "重载守卫：树变了第二回被 baseline 拒",
      "重载守卫：plugin_manager 树变了就拒",
      "重载守卫（工厂直调）：停用也不绕过 baseline",
    ],
    run: async () => {
      await prologue();
      await block_P1_write_guard();
    },
  },
  {
    name: "P2a-net",
    asserts: [
      "网络导入能被抓出来",
      "块注释里的 import 不算违规",
      "行注释里的分号不算语句边界",
      "字符串里的 import 不算违规",
      "同一行 ; 之后的真语句仍被抓住",
      "双引号正则不吞后文 import",
      "单引号正则不吞后文 import",
      "除号不被当成正则开头",
      "动态 import 仍被检出",
      "动态 import 的模板字面量被检出（D-2）",
      "插件不导入网络模块",
    ],
    run: async () => {
      await prologue();
      await block_P2a_net();
    },
  },
  {
    name: "P2b-callPolicy",
    asserts: [
      "调用策略：真实树能力边全部被声明覆盖（no-decl/no-live/ambiguous 均 0）",
      "调用策略表：id 唯一、providers/allowedCallers 非空、capability 与 why 都在",
      "调用策略：allowedCallers 无死条目（no-consumer）",
      "调用策略：providers 符号都存在（no-consumer）",
      "调用策略：拿掉合法 caller → no-decl（canary）",
      "调用策略：死规则 → no-live（canary）",
      "调用策略：同一能力边被两条策略覆盖 → ambiguous（canary）",
      "调用策略：不存在的 caller → no-consumer（canary）",
      "调用策略：不存在的 provider → no-consumer（canary）",
    ],
    run: async () => {
      await prologue();
      await block_P2b_call_policy();
    },
  },
  {
    name: "P2c-forbid",
    asserts: [
      "规则 path.fileArg 能抓住第二生产者（合成）",
      "规则 scope.shape 能抓住第二生产者（合成）",
      "规则 doc.owned 能抓住第二生产者（合成）",
      "规则 checkAtomicWriters 能抓住白名单外的写者（合成）",
    ],
    run: async () => {
      await prologue();
      await block_P2c_forbid();
    },
  },
  {
    name: "P3-config",
    asserts: [
      "params.json 的标识符都在代码里",
      "params.json 缺名字会被点出来",
      "params.json 的 docOnly 条目不校验（合成）",
      "switches.json 与代码、文档对得上",
      "登记项没有读者会报死开关",
      "代码里没登记的开关会被点出来",
      "文档承诺了没登记的开关会被点出来",
      "single 的 env 被别的文件读会点出来",
      "配置面：生产文件的 config/env 读取全在声明表里",
      "配置面：声明表没有死条目（声明有、实况无）",
      "配置面：每条声明都有 type/empty/default/reader 四列",
      "配置面：只有 CLI 消费者的键必须标 intentional",
      "配置面：路径类配置都声明了解析基准",
      "配置面：声明缺列会被点出来（自检）",
    ],
    run: async () => {
      await prologue();
      await block_P3_config();
    },
  },
  {
    name: "P4-ledger",
    asserts: [
      "真实 graph.json 通过不变量",
      "未知节点字段会被点出来（字段白名单）",
      "未知边字段会被点出来（边白名单）",
      "区定义的附加字段（desc/recallable/keywords）不误报",
      "已知字段不误报（含 replaces/replacesKind/tested/边 kind）",
      "真实 graph.json 没有未知字段（字段白名单）",
      "未知 stats 子键会被点出来（stats 白名单）",
      "未知 stats.tests 记录字段会被点出来（tests 白名单）",
      "非法 kind 会被点出来",
      "取代边与 replaces 不一致会被点出来",
      "取代边的 revision 非法会被点出来",
      "空 key 会被点出来",
      "手改 active 的 key 含换行会被点出来",
      "手改 active 的 key 超长会被点出来",
      "archived 的超长 key 不报（历史豁免）",
      "superseded 的控制字符 key 不报（历史豁免）",
      "删掉 status 的超长 key 会被点出来（缺省按 active）",
      "手改 active 的 scope 超长会被点出来",
      "手改 active 的 body 超长会被点出来",
      "archived 的超长 body 不报（历史豁免）",
      "非 uuid id 会被点出来",
      "关系指向不存在的 id 会被点出来",
      "edges 非数组会被点出来（不再是 TypeError）",
      "普通问题行含判据字样不被误过滤（结构化过滤）",
      "结构化判据带 kind（unknown-field 与 dangling-id）",
    ],
    run: async () => {
      await prologue();
      await block_P4_ledger();
    },
  },
  {
    name: "P5-atomic",
    asserts: [
      "原子写的消费者都在白名单里",
      "原子写白名单：条目文件存在、仍 import atomic（no-live/no-stale）",
      "原子写白名单 canary：目标不存在会被点出来",
      "原子写白名单 canary：不再 import atomic 会被点出来",
      "派生文件的整份替换只有 replaceText 一份实现（不许在调用点拼 fileSha 当凭据，PS-7）",
      "PS-7 扫描面含根 *.js（index.js / client.js）",
      "PS-7 能抓住 .js 里拼 fileSha（自检）",
      "index.js 不再用 fileSha 作写凭据（M-02）",
      "index.js 的根提示走 replaceText",
      "M-02 反向判据能抓住旧写法（自检）",
      "原子写：写临时文件失败也清掉 .tmp-*（PS-5）",
      "原子写：写临时文件失败不动原文件（PS-5）",
      "归一：活树里的归一调用都在登记表内",
      "归一：登记的条目都指向存在的文件、patterns id 存在、decision/why 非空",
      "归一：登记表 stale 条目会红（自检）",
      "归一：待判的第二实现修好后要删记录",
      "归一：登记表外的新归一调用会红（自检）",
      "E-08 打分侧再自带折叠会被锁表抓住（自检）",
      "E-08 scoring 不再自带 NFKC 折叠",
      "E-08 scoring 的字段折叠调 foldText",
      "E-08 text.mjs 恰有 1 处 NFKC（foldText 唯一实现）",
      "E-08 tokenize 走 foldText",
      "E-10 recall 的精确 key 只折一处",
      "工具层不自己写字段长度/控制字符判据",
      "工具层字段闸能抓住裸判据（自检）",
    ],
    run: async () => {
      await prologue();
      await block_P5_atomic();
    },
  },
  {
    name: "P6-write-window",
    asserts: [
      "只读半段还不能覆写",
      "两段读覆盖全文即可覆写",
      "中间缺一段仍拒",
      "单次全文读仍可覆写",
      "读后文件变了仍拒",
      "读记录重置后要点明重置，而不是只说没读",
    ],
    run: async () => {
      await prologue();
      await block_P6_write_window();
    },
  },
  {
    name: "P7-docs",
    asserts: [
      "文档不写最后更新时间",
      "文档策略能抓住最后更新时间",
      "坏编码文档登记为问题而不抛错",
      "坏编码源文件登记成问题而不抛错",
      "doc-check 的引用半边如实报出坏编码源文件",
      "doc-guard 遇到坏编码源文件不抛穿",
      "doc-check 遇到坏编码源文件不抛穿且报出该文件",
      "文档策略能抓住引用里加粗的最后更新时间",
      "文档超过上限只告警不报错",
      "变更记录不受行数上限约束",
    ],
    run: async () => {
      await prologue();
      await block_P7_docs();
    },
  },
  {
    name: "P7c-doc-identity",
    asserts: [
      "docIdentity：顶层是 isRoot、嵌套同名不是那份文档",
      "嵌套同名不顶替真文档（节号两个方向）",
      "嵌套评审文档只按普通文档查（不套 §零/勾选/120 行）",
      "checkDocs 仍报变更记录标签行（豁免不扩面）",
      "paths.isChangelog 只认顶层变更记录",
      "DOC_NAMES 每一项都在记忆系统顶层",
      "EXTERNAL_DOC_NAMES 确实在上一层（_AI协作区）且不在顶层",
      "DOC_NAMES 与 EXTERNAL_DOC_NAMES 不重叠",
      "外部文档名仍被引用语法识别（本文件 §N 不误报）",
      "doc-policy 不再用整条 rel 判文档名",
      "doc-policy 的 rel 判据扫描能抓住旧写法（自检）",
      "doc-guard 调工作区根取值器时传 execution",
      "doc-guard 的 execution 判据能抓住写回 root()（自检）",
      "doc-guard 拒绝变更记录里的「最后更新」行（M-15）",
      "doc-guard 仍放行变更记录正常表格行（M-15）",
    ],
    run: async () => {
      await prologue();
      await block_P7c_doc_identity();
    },
  },
  {
    name: "P8-review",
    asserts: [
      "评审 §0 之外没有日期",
      "评审缺 §一 锚点时报错（E-10）",
      "同一列表里的后续 D 号也核（E-9）",
      "评审没有待办勾选",
      "评审没有「开放」标题",
      "引用解析能抓住不存在的节",
      "引用解析能抓住不存在的决策",
      "名字与反引号之间有空格也算引用",
      "真实文档与代码的引用都能解析",
      "文档守卫拒绝最后更新时间",
      "文档守卫放行正常写入",
      "文档守卫拒绝在 §零 之外加日期",
      "文档守卫放行超行数（只告警）",
      "文档守卫拒绝破坏引用的编辑",
    ],
    run: async () => {
      await prologue();
      await block_P8_review();
    },
  },
  {
    name: "P9-holes",
    asserts: [
      "职责声明：真实树 no-decl/no-live/unknown-live/duty-unsupported/unknown-shape 全为 0",
      "职责声明：真实树 duty-unsupported 为空",
      "职责声明：每条 HOLES 的 duties ⊆ 词表 且 family 非空",
    ],
    run: async () => {
      await prologue();
      await block_P9_holes();
    },
  },
  {
    name: "P10-facts",
    asserts: [
      "账面：live 都有主人（no-decl 为空）",
      "账面：FACTS 都对得上 live（no-live 为空）",
      "账面：owner 存在、无字面量副本、why 不抄值（no-owner/literal-copy/why-copies-values 为空）",
      "账面：非 local fact 至少一处 import（零消费须豁免 ≤2）",
      "账面：声明面已登记且符号存在（DECLARED_SURFACE）",
      "元表：新表都在 DECLARED_SURFACE（no-decl 为空）",
      "元表：登记都指向存在的模块与导出（no-live/no-owner 为空）",
      "元表：登记表形状（id/owner/why 非空、不重复）",
      "op 白名单：空 checks 必须配 reportOnly（不静默空）",
      "元表：合成新表未登记 → no-decl（自检）",
      "元表：合成悬空登记 → no-live / no-owner（自检）",
      "元表：合成 JSON 表未登记 → no-decl（自检）",
      "元表：tests/ 残留旧表 → no-decl（自检）",
      "元表：L2 登记目录不得进实况面（自检）",
      "covers 证据索引：真实树缺直接证据（报告，待裁定）",
      "covers 证据索引：假 covers 无证据 → 红（自检）",
      "covers 证据索引：直接 import → 放行（自检）",
      "covers 反向：直接证据的文件都在 covers（under-claim 为空）",
      "covers 反向：删 covers 但保留 import → 红（自检）",
      "事实链反向：值域/op 都有链与 CHAIN_FACTS（no-decl 为空）",
      "事实链反向：链与 CHAIN_FACTS 都指向存在的事实（no-consumer 为空）",
      "事实链反向：例外表不腐（EMPTY_CARD_VALUES 仍是值域且仍无链）",
      "事实链反向：合成值域/op 无链 → no-decl（自检）",
      "事实链反向：合成链/CHAIN_FACTS 指向不存在 → no-consumer（自检）",
      "事实链反向：例外已有链 → 例外表腐烂（自检）",
    ],
    run: async () => {
      await prologue();
      await block_P10_facts();
    },
  },
  {
    name: "P11-chains",
    asserts: [
      "事实链：所有链五类问题为空（no-owner/broken-link/multi-owner/no-such-point/unknown-fact）",
      "事实链：每条链恰一个 owner 且在 points 里",
      "事实链：op 模板实例数 = 9 且实例 owner 在 points 里",
      "事实链：factId 与账面对齐（值域引用 FACTS / 字段级登记 CHAIN_FACTS）",
    ],
    run: async () => {
      await prologue();
      await block_P11_chains();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
