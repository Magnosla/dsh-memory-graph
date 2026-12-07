// 策略守卫：write 的路径黑名单、网络导入拒绝、参数清单与代码对账。
// 这三条以前是手册 §8/§10 的"纪律"，能做成断言的就在这里做。
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../harness.mjs";
import { readText } from "../../lib/text-io.mjs";
import { checkParams } from "../../lib/params-check.mjs";
import { checkSwitches } from "../../lib/switch-check.mjs";
import { checkAtomicWriters, findNetImports } from "../../lib/policy-scan.mjs";
import { checkDocs, collectDocs, REVIEW_MAX_LINES } from "../../lib/doc-policy.mjs";
import { checkRefs, collectCode } from "../../lib/doc-refs.mjs";
import { createDocGuard } from "../../lib/doc-guard.mjs";
import { successionProblems, validateGraph } from "../../lib/graph-check.mjs";
import { createWriteGuard } from "../../lib/write-guard.mjs";
import { isUnder } from "../../lib/guard-path.mjs";
import { backupBeforeEdit, pruneEditBackups } from "../../profile-backup.mjs";
import { planReload } from "../../lib/reload.mjs";
import { createReloadGuard } from "../../lib/reload-guard.mjs";
import { treeHash } from "../../lib/change-set.mjs";

const PLUGIN = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const GRAPH = join(PLUGIN, "..", "data", "memory", "graph.json");
// 守卫必填工作区根：本套件多为绝对路径用例，统一用真实工作区根。
const WS = join(PLUGIN, "..", "..", "..");

export const covers = ["lib/write-guard.mjs", "profile-backup.mjs", "lib/reload.mjs", "reload.mjs", "lib/params-check.mjs", "lib/switch-check.mjs", "lib/policy-scan.mjs", "lib/doc-policy.mjs", "lib/doc-refs.mjs", "lib/doc-guard.mjs", "lib/graph-check.mjs", "lib/node-tables.mjs"];

// 白名单：能拿到原子写原语的文件。新增一个就必须显式加进来——默认拒绝。
const ATOMIC_WRITERS = new Set([
  "diary.mjs",
  "migrate.mjs",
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
  "lib/doc-sync.mjs",
  "changelog.mjs",
]);

function walk(dir, rel = "") {
  return readdirSync(rel === "" ? dir : join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
    return entry.isDirectory() ? walk(dir, next) : [next];
  });
}

export async function run() {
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
  const files = [
    ...readdirSync(PLUGIN).filter((name) => name.endsWith(".mjs")),
    ...["lib", "organs", "tools", "wire"].flatMap((dir) =>
      walk(join(PLUGIN, dir)).map((rel) => `${dir}/${rel}`),
    ),
  ];
  const offenders = findNetImports(files.map((rel) => ({ rel, src: readText(join(PLUGIN, rel)) })));
  check("插件不导入网络模块", offenders.length === 0, offenders.slice(0, 5).join("；"));

  // 3. 参数清单：真实插件必须对得上；合成的坏清单必须被点出来。
  check("params.json 的标识符都在代码里", checkParams(PLUGIN).length === 0, checkParams(PLUGIN).join("；"));
  const dir = mkdtempSync(join(tmpdir(), "memory-params-"));
  try {
    writeFileSync(join(dir, "a.mjs"), "export const present = 1;\n", "utf8");
    writeFileSync(join(dir, "params.json"), JSON.stringify({ present: { file: "a.mjs" }, gone: { file: "a.mjs" } }), "utf8");
    check("params.json 缺名字会被点出来", checkParams(dir).length === 1, checkParams(dir).join("；"));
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

  // 4. 账本不变量：真实 graph.json 必须过；合成的坏图必须被点出来。
  let real = [];
  try {
    real = validateGraph(JSON.parse(readText(GRAPH)));
  } catch {
    real = ["读不到 graph.json——跳过（夹具库或未初始化）"];
  }
  check("真实 graph.json 通过不变量", real.length === 0 || real[0].startsWith("读不到"), real.slice(0, 3).join("；"));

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

  // 5. 原子写原语的白名单：谁 import 了 lib/atomic.mjs，就必须在名单里。
  // 只看 import 语句，不看注释里提到它的路径——否则文档里的路径也算"消费者"。
  const entries = files.map((rel) => ({ rel, src: readText(join(PLUGIN, rel)) }));
  const unexpected = checkAtomicWriters(entries, ATOMIC_WRITERS);
  check("原子写的消费者都在白名单里", unexpected.length === 0, unexpected.join("；"));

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

  // 8. 评审的结构规则：日期只在 §零、无勾选、无「开放」标题。
  const dated = checkDocs([{ rel: "评审与设计.md", text: "## 零、x\n2026-11-11\n\n## 一、y\n2026-11-21\n" }]);
  check("评审 §零 之外没有日期", dated.errors.some((p) => p.includes("日期")), dated.errors.join("；"));
  // E-10（2026-12-05）：缺「## 一、」锚点不能整条日期检查静默失效。
  const noAnchor = checkDocs([{ rel: "评审与设计.md", text: "没有锚点的正文\n" }]);
  check("评审缺 §一 锚点时报错（E-10）", noAnchor.errors.some((p) => p.includes("锚点")), JSON.stringify(noAnchor));
  // E-9（2026-12-05）：`架构 D11、D12` 的后续编号也要核，不能只看第一个。
  const followOn = checkRefs([
    { rel: "架构.md", text: "## 一、x\n**D11 决策甲**\n" },
    { rel: "手册.md", text: "架构 D11、D12\n" },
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
    { rel: "手册.md", text: "见 架构 D1。\n见 架构 D9" + "9。\n" },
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
