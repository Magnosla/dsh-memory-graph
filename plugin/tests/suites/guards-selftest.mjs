// 结构闸门：架构依赖、单实现、备份覆盖、locale 一致、工具域不持索引。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: 全树（静态检查）

import { check, checkHas, freshRoot, patchGraph, PLUGIN, runEach, skip, tally, testId } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { badIndexImports, badWireImports } from "../../lib/policy-scan.mjs";
import { STATE_FILES } from "../../immunity/state.mjs";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { posixPath, workspaceRootProvider } from "../../lib/guard-path.mjs";
import { CODE_FILES, snapshot } from "../../lib/backup.mjs";
import { GATED_DIRS, LAYERS } from "../../lib/tree.mjs";
import { allowedImport, emptyLayers, factoryMismatch, hostAccessProblem, indexStateProblem, moduleNameProblem } from "../../immunity/layer-rules.mjs";
import { SUITE_NAMES } from "../suite-names.mjs";
import { layerDirDrift } from "../layers-scan.mjs";
import { suiteNameDrift } from "../suite-names-scan.mjs";
import { spawnReadDrift } from "../spawn-read-scan.mjs";
import { entryFileNames } from "../../lib/paths.mjs";
import { GUARD_FACE } from "../../lib/guard-face.mjs";
import { registryProblems } from "../../lib/set-registry.mjs";
import { createGuards } from "../../organs/guards.mjs";
import { createLedger } from "../../organs/ledger.mjs";
import { createReloadGuard } from "../../lib/reload-guard.mjs";
import { isStatus } from "../../lib/node-tables.mjs";
import { checkLog, insertRow, tableProblems } from "../../lib/changelog.mjs";
import { createChangelogGuard } from "../../lib/changelog-guard.mjs";
import { createDocGuard } from "../../lib/doc-guard.mjs";
import { isInstanceFresh, newestCodeMtime, staleCodeLine } from "../../lib/code-freshness.mjs";
import { packGaps, runtimeFiles } from "../../lib/change-set.mjs";
import { latestLoggedDate, latestLoggedVersion } from "../../lib/version-log.mjs";
import { createDocSync, toolNamesInSource } from "../../lib/doc-sync.mjs";
const createDocSyncWithSuites = (options) => createDocSync({ suites: SUITE_NAMES, ...options });
import { decodeUtf8, encodeUtf8, appendText } from "../../lib/text-io.mjs";
import { areaNodeOf, pickScoredAreas, projectAreaTable } from "../../lib/area-table.mjs";
import { createDocsBackupGuard } from "../../lib/docs-backup.mjs";
import { expectedToolNames, toolFaceNames } from "../../lib/tool-face.mjs";
import { MUTATION_TIMEOUT_MS, VERIFY_TIMEOUT_MS } from "../../lib/verify/timeouts.mjs";


async function testLocaleVersion() {
  // 前端显示的版本号来自 locale 描述（不是 package.json），两边必须一致；
  // 2026-11-08 就因此漂过一次：代码 1.7.x，界面还写着 v1.2。
  const pkg = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8"));
  for (const file of ["zh.json", "en.json"]) {
    const hit = /v(\d+\.\d+\.\d+)/.exec(readFileSync(join(PLUGIN, "locale", file), "utf8"));
    check(
      `locale ${file} 的版本与 package.json 一致`,
      hit !== null && hit[1] === pkg.version,
      hit === null ? "描述里没有版本号" : `${hit[1]} vs ${pkg.version}`,
    );
  }
}

async function testBackupCoverage() {
  // 根目录的代码文件必须都登记进备份列表；否则以后新增一个根脚本会悄悄漏备。
  const rootCode = readdirSync(PLUGIN).filter((name) => /\.(mjs|js)$/.test(name));
  const missing = rootCode.filter((name) => !CODE_FILES.includes(name));
  check("根目录代码文件都登记进备份列表", missing.length === 0, missing.join(","));
  // 反向：名单里的名字必须还在盘上。单向只查"树有、表无"，删掉文件后表里的残留永远不响。
  const dead = CODE_FILES.filter((name) => !existsSync(join(PLUGIN, name)));
  check("备份列表里没有已删掉的文件", dead.length === 0, dead.join(","));
  // 工作台的状态点文件：新增一个不登记，就是又一块无主状态。
  const stateLike = readdirSync(PLUGIN).filter((name) => /^\..*\.json$/.test(name) || /^\..*-marker$/.test(name));
  const unregistered = stateLike.filter((name) => !STATE_FILES.includes(name));
  check("插件根的状态点文件都登记在 immunity/state", unregistered.length === 0, unregistered.join(","));
}

async function testSingleImplementations() {
  const diarySource = readFileSync(join(PLUGIN, "diary.mjs"), "utf8");
  const backupSource = readFileSync(join(PLUGIN, "lib", "backup.mjs"), "utf8");
  const stampSource = readFileSync(join(PLUGIN, "lib", "stamp.mjs"), "utf8");
  check("localStamp 只有一份实现", /export function localStamp\s*\(/.test(stampSource) && !/function timestampSlug\s*\(/.test(diarySource) && !/function formatStamp\s*\(/.test(backupSource));
  check("diary.mjs 使用共享 localStamp", diarySource.includes("localStamp") && diarySource.includes("./lib/stamp.mjs"));
  check("lib/backup.mjs 使用共享 localStamp", backupSource.includes("localStamp") && backupSource.includes("./stamp.mjs"));

  // 2026-12-05（B 批）：同一决定两份的静态收口。
  const docSyncSource = readFileSync(join(PLUGIN, "lib", "doc-sync.mjs"), "utf8");
  check(
    "套件名单只从 tests/suite-names.mjs 取",
    docSyncSource.includes("suites: suitesInput") && !docSyncSource.includes('from "./suite-names.mjs"'),
    "",
  );
  const injectionSources = ["organs/injection.mjs", "check-injection.mjs"].map((rel) =>
    readFileSync(join(PLUGIN, rel), "utf8"),
  );
  check(
    "总预算别名只在 lib/inject-read.mjs 解析",
    injectionSources.every((src) => !src.includes("budgetChars") && !src.includes("budgetBytes")),
    "",
  );
  const guardsSource = readFileSync(join(PLUGIN, "organs", "guards.mjs"), "utf8");
  check(
    "守卫状态文件名不写字面量",
    guardsSource.includes("markerPathOf") &&
      guardsSource.includes("baselinePathOf") &&
      !guardsSource.includes(".gate-marker") &&
      !guardsSource.includes(".gate-baseline.json"),
    "",
  );
  const indexSource = readFileSync(join(PLUGIN, "index.js"), "utf8");
  check(
    "LOADED_AT 在 apply 内取",
    !/^const LOADED_AT/m.test(indexSource) && /function applyPlugin[\s\S]{0,200}?const LOADED_AT = Date\.now\(\)/.test(indexSource),
    "",
  );
}

function testToolIsolation() {
  const dir = join(PLUGIN, "tools");
  if (!existsSync(dir)) {
    check("tools/ 尚未出现（拆分未开始）", true, "");
    return;
  }
  const strip = (text) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/gm, "$1");
  const names = readdirSync(dir).filter((f) => f.endsWith(".mjs"));
  check("tools/ 至少有一个域文件", names.length > 0, names.join(","));
  // 聚合：一条断言数违规文件（逐文件名字无法逐条钉）。
  const toolIndexOffenders = names.flatMap((name) =>
    ["nodes", "byKey", "areaDefs"]
      .filter((id) => new RegExp(`\\b${id}\\b(?!\\s*:)`).test(strip(readFileSync(join(dir, name), "utf8"))))
      .map((id) => `tools/${name}:${id}`),
  );
  check("工具域不持有索引（聚合）", toolIndexOffenders.length === 0, toolIndexOffenders.slice(0, 5).join(","));
}


let strip = null;
let importsOf = null;
let files = null;
let indexCode = null;
let prologueReady = false;

async function prologue() {
  if (prologueReady) return;
  prologueReady = true;
  strip = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/gm, "$1");
  importsOf = (code) => [...code.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((match) => match[1]);
  files = (dir) => readdirSync(dir).filter((name) => name.endsWith(".mjs"));
  indexCode = strip(readFileSync(join(PLUGIN, "index.js"), "utf8"));
}

function block_G_arch_imports() {
  // ① tools 不 import index（聚合）：否则 index→tools（注册）与 tools→index（取流程）成环。
  const toolIndexImportOffenders = badIndexImports(
    files(join(PLUGIN, "tools")).map((name) => ({ rel: `tools/${name}`, src: readFileSync(join(PLUGIN, "tools", name), "utf8") })),
  );
  check("工具不 import index（聚合）", toolIndexImportOffenders.length === 0, toolIndexImportOffenders.slice(0, 5).join(","));
  check(
    "工具 import index 的规则能抓住注入（合成）",
    badIndexImports([
      { rel: "tools/x.mjs", src: 'import { apply } from "../index.js";' },
      { rel: "tools/y.mjs", src: 'import { a } from "../lib/a.mjs";' },
    ]).length === 1,
    "",
  );

  // ⓪ index 不碰 fs：P5b 后所有文件读写都进了器官（架构.md §1.3）。
  check("index 不 import node:fs", !/\bfrom\s+["']node:fs(\/promises)?["']/.test(indexCode), "");
  check("index 不判断节点领域字段", !/\bnode\.(?:status|tested)\b|\btable\.(?:ok|seedReadable)\b/.test(indexCode), "");

  // ② organs 不互相 import（目录可能还没出现，P1 前允许空）。
  const organsDir = join(PLUGIN, "organs");
  if (!existsSync(organsDir)) {
    check("organs/ 尚未出现（P1 前允许）", true, "");
  } else {
    for (const name of files(organsDir)) {
      const specs = importsOf(strip(readFileSync(join(organsDir, name), "utf8")));
      const hits = specs.filter((s) => s.startsWith("./") || /^\.\.\/organs\//.test(s));
      check(`器官 ${name} 不 import 其它器官`, hits.length === 0, hits.join(","));
    }
    // ②b/②c 公开面 = 工厂（聚合：一条断言数违规文件，逐文件名字无法逐条钉）。
    const exportedNames = (dir, name) =>
      [...strip(readFileSync(join(dir, name), "utf8")).matchAll(/export\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z0-9_$]+)/g)].map(
        (m) => m[1],
      );
    const organOffenders = files(organsDir).flatMap((name) =>
      exportedNames(organsDir, name)
        .filter((id) => !id.startsWith("create"))
        .map((id) => `organs/${name}:${id}`),
    );
    check("器官只导出 create*（聚合）", organOffenders.length === 0, organOffenders.slice(0, 5).join(","));
    const domainsDir = join(PLUGIN, "domains");
    if (existsSync(domainsDir)) {
      const domainOffenders = files(domainsDir).flatMap((name) =>
        exportedNames(domainsDir, name)
          .filter((id) => !id.startsWith("create"))
          .map((id) => `domains/${name}:${id}`),
      );
      check("域只导出 create*（聚合）", domainOffenders.length === 0, domainOffenders.slice(0, 5).join(","));
    }
  }

  // ③ lib 不上行（聚合）：不 import index / tools / organs。
  const libNames = files(join(PLUGIN, "lib"));
  const libUpward = libNames.flatMap((name) =>
    importsOf(strip(readFileSync(join(PLUGIN, "lib", name), "utf8")))
      .filter((s) => /^\.\.\/(index|tools|organs)\b/.test(s))
      .map((s) => `lib/${name}→${s}`),
  );
  check("lib 不上行（聚合）", libUpward.length === 0, libUpward.slice(0, 5).join(","));

  // ④ 文件名不用禁用词（入口 index.js 除外）——这些名字回答不了"该读哪个"。
  // 边界层只收 ctx、不创建器官：wire/ 不许 import organs/，也不许 import index。
  // （wire 的合法依赖只有 lib 与宿主传给它的 ctx。）
  const wireNames = readdirSync(join(PLUGIN, "wire")).filter((name) => name.endsWith(".mjs"));
  const wireOffenders = wireNames.flatMap((name) =>
    badWireImports(importsOf(strip(readFileSync(join(PLUGIN, "wire", name), "utf8")))).map((s) => `wire/${name}→${s}`),
  );
  check("边界层不 import 器官或 index（聚合）", wireOffenders.length === 0, wireOffenders.slice(0, 5).join(","));
  check(
    "边界层守卫能认出坏 import",
    badWireImports(["./a.mjs", "../organs/ledger.mjs", "../index.js"]).length === 2,
    JSON.stringify(badWireImports(["./a.mjs", "../organs/ledger.mjs", "../index.js"])),
  );

  const forbidden = ["utils", "helpers", "common", "misc", "core", "base", "manager", "service", "factory", "data"];
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "backups" || entry.name === "node_modules" || entry.name === "locale") return [];
      const full = join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  const bad = walk(PLUGIN)
    .filter((p) => /\.(mjs|js)$/.test(p) && p !== join(PLUGIN, "index.js"))
    .map((p) => p.split(/[\\/]/).pop())
    .filter((name) => forbidden.includes(name.replace(/\.[^.]+$/, "")));
  check("文件名不含禁用词", bad.length === 0, bad.join(","));

  // ④b tools 只依赖 lib：不 import organs（流程函数由 index 注入，R4）。（聚合）
  const toolOrganOffenders = files(join(PLUGIN, "tools")).flatMap((name) =>
    importsOf(strip(readFileSync(join(PLUGIN, "tools", name), "utf8")))
      .filter((s) => /^\.\.\/organs\//.test(s))
      .map((s) => `tools/${name}→${s}`),
  );
  check("工具不 import 器官（聚合）", toolOrganOffenders.length === 0, toolOrganOffenders.slice(0, 5).join(","));

  // ⑥ lib 无模块级可变状态：let/var 与无字面量参数的 Map/Set 都算（常量表允许）。（聚合）
  const libMutableOffenders = libNames.flatMap((name) =>
    strip(readFileSync(join(PLUGIN, "lib", name), "utf8"))
      .split(/\r?\n/)
      .filter(
        (line) =>
          /^(let|var)\s/.test(line) || /^const\s+[A-Za-z0-9_$]+\s*=\s*new\s+(Map|Set|WeakMap)\s*\(\s*\)/.test(line),
      )
      .map((line) => `lib/${name}:${line.trim()}`),
  );
  check("lib 无模块级可变状态（聚合）", libMutableOffenders.length === 0, libMutableOffenders.slice(0, 5).join("；"));

  // ⑦ 无 import 环：环在 ESM 下表现为 TDZ 或空对象，不报错（R5）。
  {
    const roots = [[""], ["lib"], ["organs"], ["tools"], ["wire"]];
    const graph = new Map();
    for (const [layer] of roots) {
      const abs = layer ? join(PLUGIN, layer) : PLUGIN;
      const names = readdirSync(abs).filter((n) => n.endsWith(".mjs"));
      for (const name of names) {
        const rel = layer ? `${layer}/${name}` : name;
        const dir = layer ? layer : ".";
        graph.set(
          rel,
          importsOf(strip(readFileSync(join(abs, name), "utf8")))
            .filter((s) => s.startsWith("."))
            .map((s) => posixPath(normalize(join(dir, s)))),
        );
      }
    }
    for (const [node, outs] of graph) graph.set(node, outs.filter((t) => graph.has(t)));
    const state = new Map();
    const dfs = (node) => {
      state.set(node, 1);
      for (const next of graph.get(node) ?? []) {
        if (state.get(next) === 1) return true;
        if (!state.get(next) && dfs(next)) return true;
      }
      state.set(node, 2);
      return false;
    };
    const cyclic = [];
    for (const node of graph.keys()) {
      state.clear();
      if (dfs(node)) cyclic.push(node);
    }
    check("import 环为 0（R5）", cyclic.length === 0, cyclic.slice(0, 3).join(","));
  }

}

function block_G_backup_cover() {
  // ⑤ 备份必须覆盖新增目录（2026-11-22 聚合：逐文件断言有 200+ 条，名字无法逐条钉）。
  const snapDir = mkdtempSync(join(tmpdir(), "memory-backup-cover-"));
  try {
    const snap = snapshot({ pluginDir: PLUGIN, backupsDir: snapDir });
    const created = new Set(snap.created);
    const missingBackups = GATED_DIRS.filter((sub) => existsSync(join(PLUGIN, sub))).flatMap((sub) =>
      readdirSync(join(PLUGIN, sub))
        .filter((name) => name.endsWith(".mjs"))
        .map((name) => `${sub}/${name}`)
        .filter((rel) => !created.has(rel)),
    );
    check("备份覆盖全部代码文件（聚合）", missingBackups.length === 0, missingBackups.slice(0, 5).join(","));
    check(
      "快照批次 rename 后按名字落地（合成 backupsDir）",
      existsSync(join(snapDir, snap.stamp)) && snap.created.length > 0,
      `stamp=${snap.stamp}`,
    );
  } finally {
    rmSync(snapDir, { recursive: true, force: true });
  }

}

function block_G_arch_layers() {
  // ⑧ 层模型的唯一出处：gated 覆盖、import 白名单、工厂名同词干、清单不许再抄一份。
  const missingGated = LAYERS.filter((layer) => layer.gated && !GATED_DIRS.includes(layer.dir)).map((layer) => layer.dir);
  check("gated 覆盖所有层目录", missingGated.length === 0, missingGated.join(","));

  const badEdges = [];
  for (const layer of LAYERS) {
    const abs = join(PLUGIN, layer.dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).filter((n) => n.endsWith(".mjs"))) {
      const src = strip(readFileSync(join(abs, name), "utf8"));
      for (const match of src.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
        const spec = match[1];
        if (!spec.startsWith(".")) continue;
        const target = posixPath(normalize(join(layer.dir, spec)));
        if (!allowedImport(layer.dir, target.split("/")[0])) badEdges.push(`${layer.dir}/${name} → ${spec}`);
      }
    }
  }
  check(
    "层 import 白名单矩阵：允许与拒绝各覆盖",
    allowedImport("domains", "lib") === true &&
      allowedImport("organs", "domains") === true &&
      allowedImport("", "tools") === true &&
      allowedImport("lib", "domains") === false &&
      allowedImport("wire", "domains") === false &&
      allowedImport("nope", "lib") === false,
    "",
  );
  check("每层的 import 都在白名单内", badEdges.length === 0, badEdges.slice(0, 5).join("；"));

  const badFactory = [];
  for (const layer of LAYERS) {
    if (!["organs", "domains", "wire"].includes(layer.dir)) continue;
    const abs = join(PLUGIN, layer.dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).filter((n) => n.endsWith(".mjs"))) {
      const src = strip(readFileSync(join(abs, name), "utf8"));
      const ex = [...src.matchAll(/export\s+function\s+(create[A-Za-z0-9_$]+)/g)].map((m) => m[1]);
      const why = factoryMismatch(layer.dir, name.replace(/\.mjs$/, ""), ex);
      if (why !== null) badFactory.push(why);
    }
  }
  check("工厂名与文件同词干", badFactory.length === 0, badFactory.join("；"));
  check(
    "工厂名规则能认出不同词干",
    factoryMismatch("wire", "host-edge", ["createBadgeWire"]) !== null &&
      factoryMismatch("wire", "host-edge", ["createHostEdgeWire"]) === null,
    "",
  );

  const hardcoded = [];
  for (const layer of LAYERS) {
    const abs = join(PLUGIN, layer.dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).filter((n) => n.endsWith(".mjs"))) {
      if (`${layer.dir}/${name}` === "lib/tree.mjs") continue;
      if (/\[\s*"lib"\s*,\s*"organs"\s*,\s*"tools"\s*,\s*"wire"\s*\]/.test(readFileSync(join(abs, name), "utf8"))) {
        hardcoded.push(`${layer.dir}/${name}`);
      }
    }
  }
  check("层目录清单只有 layers.mjs 一份", hardcoded.length === 0, hardcoded.join(","));

  // ⑨ 命名、宿主访问、index 状态：原先只靠 §1/§7 的说明。
  const badNames = [];
  for (const layer of LAYERS) {
    const abs = join(PLUGIN, layer.dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).filter((n) => n.endsWith(".mjs"))) {
      const why = moduleNameProblem(name);
      if (why !== null) badNames.push(`${layer.dir}/${name}`);
    }
  }
  check("模块名是 kebab-case", badNames.length === 0, badNames.join(","));
  check(
    "命名规则能认出驼峰",
    moduleNameProblem("turnKind.mjs") !== null && moduleNameProblem("turn-kind.mjs") === null,
    "",
  );

  const badHost = [];
  for (const layer of LAYERS) {
    const abs = join(PLUGIN, layer.dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs).filter((n) => n.endsWith(".mjs"))) {
      const why = hostAccessProblem(`${layer.dir}/${name}`, strip(readFileSync(join(abs, name), "utf8")));
      if (why !== null) badHost.push(why);
    }
  }
  check("宿主对象只在 index/wire", badHost.length === 0, badHost.join("；"));
  check(
    "宿主访问规则能认出越界",
    hostAccessProblem("lib/x.mjs", "ctx.get('a')") !== null &&
      hostAccessProblem("lib/x.mjs", "ctx.on('agent/turn-stopping', () => {})") !== null &&
      hostAccessProblem("tools/x.mjs", "ctx.systemPrompt.section({})") !== null &&
      hostAccessProblem("tools/x.mjs", "ctx?.sessionId") !== null &&
      hostAccessProblem("tools/x.mjs", "const { id } = ctx") !== null &&
      hostAccessProblem("wire/x.mjs", "ctx.get('a')") === null,
    "",
  );

  const indexState = indexStateProblem(indexCode);
  check("index 不持模块级可变状态", indexState === null, indexState ?? "");
  check(
    "index 状态规则能认出 Map 与空数组/对象",
    indexStateProblem("const a = new Map();") !== null &&
      indexStateProblem("const a = [];") !== null &&
      indexStateProblem("const a = {};") !== null &&
      indexStateProblem("const a = 1;") === null,
    "",
  );

  // 2026-12-10 用户裁定：默认静默，设 `GATE_FAT_WARN=1` 才打印。
  // 拆分阈值是提醒不是红：经验值，不该拦交付；用户裁定这条提醒目前是纯成本，所以默认连扫都不扫。
  if (process.env.GATE_FAT_WARN === "1") {
    // 2026-12-02 两处修正：① `len > 350 || ex > 12` 会把 91 行 / 13 导出的数据表（lib/layers.mjs）
    // 报成偏大——导出多而正文短的是表，不是「该拆」的信号，加个行数下限；
    // ② 原来只扫 LAYERS 的层目录，根文件（diary.mjs 613 行、gate.mjs 568 行）从来没被提过。
    const fat = [];
    const measure = (label, abs, name) => {
      const src = strip(readFileSync(join(abs, name), "utf8"));
      const len = src.split(/\r?\n/).length;
      const ex = [...src.matchAll(/^export\s+/gm)].length;
      if (len > 350 || (ex > 12 && len >= 200)) fat.push(`${label}/${name}（${len} 行 / ${ex} 导出）`);
    };
    for (const layer of LAYERS) {
      const abs = join(PLUGIN, layer.dir);
      if (!existsSync(abs)) continue;
      for (const name of readdirSync(abs).filter((n) => n.endsWith(".mjs"))) measure(layer.dir, abs, name);
    }
    for (const name of readdirSync(PLUGIN).filter((n) => /\.(mjs|js)$/.test(n))) measure(".", PLUGIN, name);
    if (fat.length > 0) console.warn(`⚠ 文件偏大（提醒，不是失败）：${fat.join("；")}——行数不是拆分理由，判据见 架构.md §3.3`);
  }

  // ⑩ 文档不撒谎：架构 §1 引用的断言名必须真实存在。
  const archPath = join(PLUGIN, "..", "架构.md");
  if (existsSync(archPath)) {
    const cited = [...readFileSync(archPath, "utf8").matchAll(/断言：`([^`]+)`/g)].map((m) => m[1]);
    const src = readFileSync(new URL("./guards-selftest.mjs", import.meta.url), "utf8");
    const missing = cited.filter((name) =>
      name.includes("X")
        ? !src.includes(`check(\`${name.split("X")[0]}`)
        : !src.includes(`check("${name}`) && !src.includes(`check(\`${name}`),
    );
    check("架构引用的断言都存在", missing.length === 0, missing.join("；"));
  }

  // ⑪ 变更记录：标记唯一、日期行只在标记之前、日期不减（与 changelog CLI 共用 lib/changelog.mjs）。
  const logPath = join(PLUGIN, "..", "变更记录.md");
  if (existsSync(logPath)) {
    const state = checkLog(readFileSync(logPath, "utf8"));
    check("变更记录有主表结束标记", state.marks === 1, `找到 ${state.marks} 个`);
    check("主表标记在附录之前", state.markerBeforeAppendix, "");
    check("主表行都在标记之前", state.late.length === 0, state.late.map((line) => line.slice(0, 24)).join("；"));
    check("变更记录按日期不减", state.outOfOrder.length === 0, state.outOfOrder.slice(0, 3).join("；"));
    check("变更记录表格没粘行", state.badRows.length === 0, state.badRows.slice(0, 3).join("；"));
    // M-16（2026-12-10）：日期行还必须是真实日历日；真实记录历史行全是真日期（实测 0 条）。
    check("变更记录日期都是真实日历日", state.badDates.length === 0, state.badDates.slice(0, 3).join("；"));
  }
  // 规则本身的正负例：不依赖真实文件，变异跑在插件副本里（副本没有 变更记录.md）也能验。
  const merged = ["| 日期 | 变更 |", "|---|---|", "| 2026-11-22 | 甲 |：乙 |"];
  const clean = ["| 日期 | 变更 |", "|---|---|", "| 2026-11-22 | 甲与乙 |"];
  check("变更记录粘行会被认出", tableProblems(merged).length === 1, JSON.stringify(tableProblems(merged)));
  check("变更记录正常行不误报", tableProblems(clean).length === 0, JSON.stringify(tableProblems(clean)));
  // 2026-12-12（P5）：无附录节的变更记录不能误报「标记不在附录之前」；有附录但标记在附录之后仍必须红。
  const noAppendixLog = ["# 变更记录", "", "| 日期 | 变更 |", "|---|---|", "| 2026-12-10 | 甲 |", "<!-- 变更记录主表到此为止 -->", ""].join("\n");
  const appendixBeforeMarker = ["# 变更记录", "", "## 附：历史", "", "| 日期 | 变更 |", "|---|---|", "| 2026-12-10 | 甲 |", "<!-- 变更记录主表到此为止 -->", ""].join("\n");
  const noAppendixState = checkLog(noAppendixLog);
  check(
    "变更记录无附录时标记判据不误报",
    noAppendixState.marks === 1 && noAppendixState.markerBeforeAppendix === true,
    JSON.stringify({ marks: noAppendixState.marks, markerBeforeAppendix: noAppendixState.markerBeforeAppendix }),
  );
  const appendixBeforeState = checkLog(appendixBeforeMarker);
  check(
    "变更记录标记在附录之后仍判 false",
    appendixBeforeState.markerBeforeAppendix === false,
    JSON.stringify({ marks: appendixBeforeState.marks, markerBeforeAppendix: appendixBeforeState.markerBeforeAppendix }),
  );
  // 2026-12-03（L-26②）：重复版本要扫全表——无空格形态也要认出来。附录里的日期行会先被
  // 「标记之后不得有日期行」那条拒，所以重复扫描不会漏在附录（那条更早失败）。
  const dupBase = [
    "# 变更记录",
    "",
    "| 日期 | 版本 | 变更 |",
    "|---|---|---|",
    "|2026-12-01|v1.0.0|无空格形态|",
    "",
    "<!-- 变更记录主表到此为止 -->",
    "",
    "## 附：历史",
    "",
  ].join("\n");
  const tryInsert = (text, version) => {
    try {
      insertRow(text, { date: "2026-12-02", version, notes: "新增一行" });
      return null;
    } catch (error) {
      return String(error?.message ?? error);
    }
  };
  check("重复版本（无空格形态）被拒", String(tryInsert(dupBase, "v1.0.0")).includes("已有一行"), String(tryInsert(dupBase, "v1.0.0")));
  const lateBase = dupBase.replace("<!-- 变更记录主表到此为止 -->", "<!-- 变更记录主表到此为止 -->\n\n| 2026-11-01 | v0.9.0 | 附录里的行 |");
  check(
    "附录里的日期行先被 late 规则拒",
    String(tryInsert(lateBase, "v0.9.0")).includes("标记之后"),
    String(tryInsert(lateBase, "v0.9.0")),
  );
  // M-16（2026-12-10）：日期判据从「形状」变成「形状 + 真实日历日」。
  // 红例：旧实现只查 `^\d{4}-\d{2}-\d{2}$`，`2026-12-32` 会写进去、checkLog 也不报。
  const badCalendar = [
    "# 变更记录",
    "",
    "| 日期 | 版本 | 变更 |",
    "|---|---|---|",
    "| 2026-12-01 | v1.0.0 | ok |",
    "| 2026-12-32 | v2.0.0 | bad |",
    "",
    "<!-- 变更记录主表到此为止 -->",
    "",
    "## 附：历史",
    "",
  ].join("\n");
  const badCalendarState = checkLog(badCalendar);
  check(
    "变更记录拒非法日历日",
    (badCalendarState.badDates ?? []).length === 1 && (badCalendarState.badDates ?? [])[0] === "2026-12-32",
    JSON.stringify(badCalendarState.badDates ?? null),
  );
  const badDateInsert = (() => {
    try {
      insertRow(dupBase, { date: "2026-12-32", version: "9.9.9", notes: "x" });
      return null;
    } catch (error) {
      return String(error?.message ?? error);
    }
  })();
  check("变更记录插入拒非法日历日", String(badDateInsert).includes("真实日历日"), String(badDateInsert));
  // 手改一律拒：插入点位该由 marker + 日期算出，CLI 顺手校验日期/版本/表形。
  // 手改只拦「日期行增删」：用临时文件测，不依赖真仓库的 变更记录.md（变异副本里没有它）。
  const guardDir = mkdtempSync(join(tmpdir(), "memory-chlog-"));
  const guardLog = join(guardDir, "变更记录.md");
  writeFileSync(guardLog, "# 变更记录\n\n| 日期 | 变更 |\n|---|---|\n| 2026-11-05 | 首版 |\n", "utf8");
  const changelogGuard = createChangelogGuard({ changelogPath: guardLog, workspaceRoot: PLUGIN });
  check(
    "变更记录拒绝新增日期行",
    typeof changelogGuard({
      name: "edit",
      arguments: {
        file_path: guardLog,
        old_string: "| 2026-11-05 | 首版 |",
        new_string: "| 2026-11-05 | 首版 |\n| 2026-11-06 | 新增 |",
      },
    }) === "string",
    "",
  );
  check(
    "变更记录改字放行",
    changelogGuard({ name: "edit", arguments: { file_path: guardLog, old_string: "首版", new_string: "初版" } }) === undefined,
    "",
  );
  check(
    "变更记录整篇覆写被拒",
    typeof changelogGuard({ name: "write", arguments: { file_path: guardLog, content: "x" } }) === "string",
    "",
  );
  check(
    "变更记录守卫不碰别的文档",
    changelogGuard({ name: "edit", arguments: { file_path: join(PLUGIN, "..", "手册.md"), old_string: "a", new_string: "b" } }) === undefined,
    "",
  );
  rmSync(guardDir, { recursive: true, force: true });
  // 每层都至少有一个文件：目录空了或整目录没了，那一层上的所有规则断言都会「无违规」地恒绿。
  const layerEntries = GATED_DIRS.map((dir) => ({
    dir,
    count: existsSync(join(PLUGIN, dir)) ? files(join(PLUGIN, dir)).length : 0,
  }));
  check("各层目录都有文件（聚合）", emptyLayers(layerEntries).length === 0, emptyLayers(layerEntries).join(","));
  check(
    "空层或缺目录会被点出",
    JSON.stringify(emptyLayers([{ dir: "有文件", count: 3 }, { dir: "目录没了", count: 0 }])) === '["目录没了"]',
    "",
  );
}

// 2026-12-13（双向缺口批 2）：三张声明表 ↔ 实况的双向对账。旧断言都只查一侧：
//   layers 只查「声明层非空」；suite-names 只查「名单有、模块无」；spawn-read 只查「目标在不在盘上」。
// 缺的那一侧（盘上有、声明无 / 声明有、实况无）正是新增目录/套件静默不跑、白名单腐烂的地方。
const NON_LAYER_DIRS = new Set(["tests", "backups", "tmp_reports", "locale", "data", "node_modules"]);

/** 插件根下「直接含 .mjs」的代码目录（不含 tests/backups 等工作目录）。 */
function codeDirNames() {
  return readdirSync(PLUGIN, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !NON_LAYER_DIRS.has(entry.name))
    .filter((entry) => readdirSync(join(PLUGIN, entry.name)).some((name) => name.endsWith(".mjs")))
    .map((entry) => entry.name);
}

function block_G_bidi() {
  // ① layers ↔ 盘上根代码目录。
  const layerDrift = layerDirDrift({ layers: LAYERS, dirs: codeDirNames() });
  check(
    "层目录双射：盘上代码目录都登记在 LAYERS（no-decl）",
    layerDrift.noDecl.length === 0,
    `${layerDrift.noDecl.join("、") || "无"}——下一步：新目录要加进 lib/layers.mjs，否则 gate 的 treeHash/变更分级判不到它`,
  );
  check(
    "层目录双射：LAYERS 的目录都在盘上（no-live）",
    layerDrift.noLive.length === 0,
    `${layerDrift.noLive.join("、") || "无"}——下一步：补目录或删登记（空层由「各层目录都有文件」兜底）`,
  );
  const syntheticLayers = [{ dir: "lib" }, { dir: "organs" }];
  const redLayerNoDecl = layerDirDrift({ layers: syntheticLayers, dirs: ["lib", "organs", "newdir"] });
  check(
    "层目录双射：新目录未登记 → no-decl（自检）",
    JSON.stringify(redLayerNoDecl.noDecl) === '["newdir"]' && redLayerNoDecl.noLive.length === 0,
    JSON.stringify(redLayerNoDecl),
  );
  const redLayerNoLive = layerDirDrift({ layers: syntheticLayers, dirs: ["lib"] });
  check(
    "层目录双射：登记目录缺失 → no-live（自检）",
    JSON.stringify(redLayerNoLive.noLive) === '["organs"]' && redLayerNoLive.noDecl.length === 0,
    JSON.stringify(redLayerNoLive),
  );
  const okLayerDrift = layerDirDrift({ layers: syntheticLayers, dirs: ["lib", "organs"] });
  check(
    "层目录双射：合法树两侧都 0（自检）",
    okLayerDrift.noDecl.length === 0 && okLayerDrift.noLive.length === 0,
    JSON.stringify(okLayerDrift),
  );

  // ② suite-names ↔ tests/suites/*.mjs。
  const suiteFiles = readdirSync(join(PLUGIN, "tests", "suites")).filter((name) => name.endsWith(".mjs"));
  const suiteDrift = suiteNameDrift({ names: SUITE_NAMES, files: suiteFiles });
  check(
    "套件名双射：磁盘套件文件都登记在 SUITE_NAMES（no-decl）",
    suiteDrift.noDecl.length === 0,
    `${suiteDrift.noDecl.join("、") || "无"}——下一步：新套件要进 lib/suite-names.mjs + tests/suite-list.mjs，否则静默不跑`,
  );
  check(
    "套件名双射：SUITE_NAMES 都有磁盘文件（no-live）",
    suiteDrift.noLive.length === 0,
    `${suiteDrift.noLive.join("、") || "无"}——下一步：补 tests/suites/<名>-selftest.mjs 或删名单`,
  );
  const redSuiteNoDecl = suiteNameDrift({ names: ["write", "policy"], files: ["write-selftest.mjs", "policy-selftest.mjs", "new-selftest.mjs"] });
  check(
    "套件名双射：新文件未登记 → no-decl（自检）",
    JSON.stringify(redSuiteNoDecl.noDecl) === '["new"]' && redSuiteNoDecl.noLive.length === 0,
    JSON.stringify(redSuiteNoDecl),
  );
  const redSuiteNoLive = suiteNameDrift({ names: ["write", "policy"], files: ["write-selftest.mjs"] });
  check(
    "套件名双射：登记名缺失 → no-live（自检）",
    JSON.stringify(redSuiteNoLive.noLive) === '["policy"]' && redSuiteNoLive.noDecl.length === 0,
    JSON.stringify(redSuiteNoLive),
  );
  const okSuiteDrift = suiteNameDrift({ names: ["write", "policy"], files: ["write-selftest.mjs", "policy-selftest.mjs"] });
  check(
    "套件名双射：合法树两侧都 0（自检）",
    okSuiteDrift.noDecl.length === 0 && okSuiteDrift.noLive.length === 0,
    JSON.stringify(okSuiteDrift),
  );

  // ③ spawn-read.json ↔ 实况 spawn/读点。
  const spawnReadTable = JSON.parse(readFileSync(join(PLUGIN, "immunity", "tables", "spawn-read.json"), "utf8"));
  const spawnEntries = Array.isArray(spawnReadTable.entries) ? spawnReadTable.entries : [];
  const spawnByFiles = [...new Set(spawnEntries.flatMap((entry) => (Array.isArray(entry.by) ? entry.by : [])))];
  const spawnBySources = spawnByFiles
    .filter((rel) => existsSync(join(PLUGIN, rel)))
    .map((rel) => ({ file: rel, source: readFileSync(join(PLUGIN, rel), "utf8") }));
  const spawnDrift = spawnReadDrift({
    entries: spawnEntries,
    sources: spawnBySources,
    exists: (rel) => existsSync(join(PLUGIN, rel)),
  });
  check(
    "spawn-read：没有过期条目（no-consumer）",
    spawnDrift.stale.length === 0 && spawnDrift.missingBy.length === 0,
    `过期 [${spawnDrift.stale.map((entry) => entry.file).join("、") || "无"}]；坏 by [${spawnDrift.missingBy.map((entry) => `${entry.file}←${entry.by}`).join("、") || "无"}]——下一步：恢复 spawn/读点或删 immunity/tables/spawn-read.json 条目`,
  );
  check(
    "spawn-read：spawn 目标都在盘上（no-live）",
    spawnDrift.missingTargets.length === 0,
    spawnDrift.missingTargets.map((entry) => entry.file).join("、") || "无——下一步：补回脚本或删条目",
  );
  const silentBy = [{ file: "tests/by.mjs", source: "export const x = 1;" }];
  const spawnCallBy = [{ file: "tests/by.mjs", source: 'spawnSync(process.execPath, [join(PLUGIN, "gone.mjs")]);' }];
  const staleDrift = spawnReadDrift({
    entries: [{ file: "gone.mjs", by: ["tests/by.mjs"], kind: "spawn" }],
    sources: silentBy,
    exists: () => true,
  });
  check(
    "spawn-read：by 不再 spawn → stale（自检）",
    staleDrift.stale.length === 1 && staleDrift.missingTargets.length === 0,
    JSON.stringify(staleDrift),
  );
  const missingTargetDrift = spawnReadDrift({
    entries: [{ file: "gone.mjs", by: ["tests/by.mjs"], kind: "spawn" }],
    sources: spawnCallBy,
    exists: () => false,
  });
  check(
    "spawn-read：spawn 目标不在盘上 → no-live（自检）",
    missingTargetDrift.missingTargets.length === 1 && missingTargetDrift.stale.length === 0,
    JSON.stringify(missingTargetDrift),
  );
  const runtimeDataDrift = spawnReadDrift({
    entries: [{ file: "runtime.json", by: ["tests/by.mjs"], kind: "read" }],
    sources: [{ file: "tests/by.mjs", source: 'readFileSync(join(DATA, "runtime.json"));' }],
    exists: () => false,
  });
  check(
    "spawn-read：读目标不在盘上但有读点 → 不算过期（区分）",
    runtimeDataDrift.stale.length === 0 &&
      runtimeDataDrift.missingTargets.length === 0 &&
      runtimeDataDrift.runtimeData.length === 1,
    JSON.stringify(runtimeDataDrift),
  );
  const okSpawnDrift = spawnReadDrift({
    entries: [{ file: "gone.mjs", by: ["tests/by.mjs"], kind: "spawn" }],
    sources: spawnCallBy,
    exists: () => true,
  });
  check(
    "spawn-read：合法条目放行（自检）",
    okSpawnDrift.stale.length === 0 && okSpawnDrift.missingTargets.length === 0 && okSpawnDrift.runtimeData.length === 0,
    JSON.stringify(okSpawnDrift),
  );
}

async function testCodeFreshness() {
  // 2026-11-15 真踩过：插件改了代码没重载，旧实例的行为看起来像 bug。
  const dir = mkdtempSync(join(tmpdir(), "memory-fresh-"));
  try {
    writeFileSync(join(dir, "index.js"), "// x\n", "utf8");
    const newer = staleCodeLine({ pluginDir: dir, loadedAt: Date.now() - 60000 });
    check("代码比实例新时报未重载", newer.includes("未重载"), newer);
    // 2026-12-06：不再教「改 patch 注释」——version-only 这么做也等不到新实例；改为重启/看 gate。
    check("未重载提示给出重载办法", newer.includes("重启 DSH"), newer);
    check("未重载提示不点名旧入口", !newer.includes("plugin_manager"), newer);
    const older = staleCodeLine({ pluginDir: dir, loadedAt: Date.now() + 60000 });
    check("代码比实例旧时不报", older === "", older);
    check("能读到代码树的最新 mtime", newestCodeMtime(dir) > 0);
    // 2026-12-07：gate 自动重载的空转判据（与 staleCodeLine 同源）——实例不旧于代码时不该判「未激活」。
    check("实例新鲜：容差内的更新不算旧", isInstanceFresh({ loadedAt: 10_000, newest: 11_000 }) === true);
    check("实例新鲜：超过容差算旧", isInstanceFresh({ loadedAt: 10_000, newest: 13_001 }) === false);
    check("实例新鲜：loadedAt 缺失时保守算旧", isInstanceFresh({ loadedAt: Number.NaN, newest: 1 }) === false);

    // 2026-12-06：版本不同但运行期文件没变 = 纯版本发布，不报警（重启后显示新版本即可）。
    const verDir = mkdtempSync(join(tmpdir(), "memory-fresh-ver-"));
    try {
      writeFileSync(join(verDir, "index.js"), "// x\n", "utf8");
      writeFileSync(join(verDir, "package.json"), JSON.stringify({ version: "9.9.9" }), "utf8");
      const versionOnly = staleCodeLine({ pluginDir: verDir, loadedAt: Date.now() + 60_000, instanceVersion: "1.0.0" });
      check("版本不同但文件没变：不告警", versionOnly === "", versionOnly);
      // 版本不同 + 文件确实更新：仍要报，且带两个版本（6.3 的诊断价值）。
      const mismatch = staleCodeLine({ pluginDir: verDir, loadedAt: Date.now() - 60_000, instanceVersion: "1.0.0" });
      check(
        "版本不同且文件更新：告警并带上两个版本",
        mismatch.includes("9.9.9") && mismatch.includes("1.0.0"),
        mismatch,
      );
      const same = staleCodeLine({ pluginDir: verDir, loadedAt: Date.now() - 60_000, instanceVersion: "9.9.9" });
      check("版本相同且文件更新：普通告警", same.includes("磁盘代码比本实例新"), same);
    } finally {
      rmSync(verDir, { recursive: true, force: true });
    }
    // CLI 不算运行时：只碰 gate.mjs 之类的根脚本，不该报「未重载」。
    const cliDir = mkdtempSync(join(tmpdir(), "memory-fresh-cli-"));
    try {
      writeFileSync(join(cliDir, "gate.mjs"), "// cli\n", "utf8");
      check("CLI 文件不算运行时", newestCodeMtime(cliDir) === 0, String(newestCodeMtime(cliDir)));
    } finally {
      rmSync(cliDir, { recursive: true, force: true });
    }

    // 闭包判据：lib/ 下不进插件进程的文件（doc-policy 类）改了不该报。
    const graphDir = mkdtempSync(join(tmpdir(), "memory-fresh-graph-"));
    try {
      mkdirSync(join(graphDir, "lib"), { recursive: true });
      writeFileSync(join(graphDir, "index.js"), "import './lib/a.mjs';\n", "utf8");
      writeFileSync(join(graphDir, "lib", "a.mjs"), "export const x = 1;\n", "utf8");
      writeFileSync(join(graphDir, "lib", "cli-only.mjs"), "// cli\n", "utf8");
      const old = new Date(Date.now() - 120000);
      utimesSync(join(graphDir, "index.js"), old, old);
      utimesSync(join(graphDir, "lib", "a.mjs"), old, old);
      const runtime = runtimeFiles(graphDir);
      const loadedAt = Date.now() - 60000;
      check("闭包外的新文件不报未重载", staleCodeLine({ pluginDir: graphDir, loadedAt, runtime }) === "", "");
      utimesSync(join(graphDir, "lib", "a.mjs"), new Date(), new Date());
      check(
        "闭包内的文件新了会报未重载",
        staleCodeLine({ pluginDir: graphDir, loadedAt, runtime }).includes("未重载"),
      );
    } finally {
      rmSync(graphDir, { recursive: true, force: true });
    }

    // 版本对账：只认带版本列的最新行；2026-11-20 起的新行不写开放项/决定（去 待办/评审）。
    check(
      "版本日志：取最新带版本的行",
      latestLoggedVersion("| 2026-11-20 | v2.0.0 | a |\n| 2026-11-21 | v2.1.0 | b |") === "2.1.0",
      latestLoggedVersion("| 2026-11-20 | v2.0.0 | a |\n| 2026-11-21 | v2.1.0 | b |") ?? "(null)",
    );
    check("版本日志：旧格式行不算版本", latestLoggedVersion("| 2026-11-05 | 首版 |") === null);
    // M-08 日期侧（2026-12-10）：旧格式行的整格不是日期，前缀正则会把 `2026-11-12 [A]` 算进最新日期。
    // 旧格式行放在新格式行**之后**才够尖（否则取到的都是后一行）。
    check(
      "版本日志：旧格式行的日期不计入最新日期",
      latestLoggedDate("| 2026-11-20 | v2.0.0 | a |\n| 2026-11-12 [A] | 旧格式行 |") === "2026-11-20",
      latestLoggedDate("| 2026-11-20 | v2.0.0 | a |\n| 2026-11-12 [A] | 旧格式行 |") ?? "(null)",
    );
    const changelogPath = join(PLUGIN, "..", "变更记录.md");
    if (existsSync(changelogPath)) {
      const banned = /未做|未验证|已知缺口|遗留|翻转点/;
      const offenders = readFileSync(changelogPath, "utf8")
        .split(/\r?\n/)
        .map((line) => line.split("|").map((cell) => cell.trim()))
        .filter((cells) => cells.length >= 3 && /^\d{4}-\d{2}-\d{2}/.test(cells[1]) && cells[1] >= "2026-11-20")
        .filter((cells) => banned.test(cells.join("|")));
      check(
        "变更记录新行不写开放项/决定（去 待办/评审）",
        offenders.length === 0,
        offenders.slice(0, 2).map((cells) => cells[1]).join("、"),
      );
    }

    // 文档守卫：改前留旧版（按文件分版本，每文件 10 份）；非文档、新建、别的项目的 md 不备份。
    const docsRoot = mkdtempSync(join(tmpdir(), "memory-docs-"));
    try {
      mkdirSync(join(docsRoot, "记忆系统"), { recursive: true });
      const doc = join(docsRoot, "记忆系统", "手册.md");
      writeFileSync(doc, "old", "utf8");
      let tick = 0;
      const guard = createDocsBackupGuard({
        docsRoot,
        workspaceRoot: docsRoot,
        backupsDir: join(docsRoot, ".backups"),
        now: () => new Date(2026, 10, 20, 22, 40, tick),
      });
      guard({ name: "edit", arguments: { file_path: doc } });
      const versionDir = join(docsRoot, ".backups", "docs", "记忆系统", "手册.md");
      check(
        "文档改动前会留旧版",
        existsSync(join(versionDir, "20261120-224000.md")) &&
          readFileSync(join(versionDir, "20261120-224000.md"), "utf8") === "old",
      );
      // 同一秒的第二次改动不能覆盖上一版：加 -2 后缀另存。
      guard({ name: "write", arguments: { file_path: doc } });
      check("同一秒的两次改动各留一版", existsSync(join(versionDir, "20261120-224000-2.md")));
      // 每文件只留 10 版：再改 12 次后，最早的几份被本文件的保留策略清掉。
      for (let i = 1; i <= 12; i += 1) {
        tick = i;
        writeFileSync(doc, `v${i}`, "utf8");
        guard({ name: "edit", arguments: { file_path: doc } });
      }
      const left = readdirSync(versionDir).filter((name) => name.endsWith(".md"));
      check("文档版本每文件保留 10 份", left.length === 10, String(left.length));
      // 2026-12-04 审计：同秒 11 版以上原按字典序删（`-10` 排在 `-2` 前），会删新留旧。
      const sameSecond = mkdtempSync(join(tmpdir(), "memory-docs-same-second-"));
      try {
        const doc2 = join(sameSecond, "记忆系统", "手册.md");
        mkdirSync(join(sameSecond, "记忆系统"), { recursive: true });
        writeFileSync(doc2, "v0", "utf8");
        const fixedNow = new Date(2026, 11, 4, 22, 17, 23);
        const guard2 = createDocsBackupGuard({
          docsRoot: sameSecond,
          workspaceRoot: sameSecond,
          backupsDir: join(sameSecond, ".backups"),
          now: () => fixedNow,
        });
        for (let i = 1; i <= 12; i += 1) {
          writeFileSync(doc2, `v${i}`, "utf8");
          guard2({ name: "edit", arguments: { file_path: doc2 } });
        }
        const dir2 = join(sameSecond, ".backups", "docs", "记忆系统", "手册.md");
        const left2 = readdirSync(dir2);
        check(
          "同秒多版按数字后缀保留最新的 10 个",
          left2.length === 10 &&
            !left2.includes("20261204-221723-2.md") &&
            left2.includes("20261204-221723-10.md") &&
            left2.includes("20261204-221723-12.md"),
          left2.join(","),
        );
      } finally {
        rmSync(sameSecond, { recursive: true, force: true });
      }
      const before = readdirSync(join(docsRoot, ".backups", "docs")).length;
      guard({ name: "write", arguments: { file_path: join(docsRoot, "tmp.txt") } });
      guard({ name: "edit", arguments: { file_path: join(docsRoot, "记忆系统", "新.md") } });
      check(
        "非文档与新建不备份",
        readdirSync(join(docsRoot, ".backups", "docs")).length === before,
        String(readdirSync(join(docsRoot, ".backups", "docs")).length),
      );
      // 范围只到插件文档：别的项目的 md 不进这份历史。
      mkdirSync(join(docsRoot, "文学史"), { recursive: true });
      const other = join(docsRoot, "文学史", "README.md");
      writeFileSync(other, "x", "utf8");
      guard({ name: "edit", arguments: { file_path: other } });
      check("别的项目的 md 不在保护范围", !existsSync(join(docsRoot, ".backups", "docs", "文学史")));
    } finally {
      rmSync(docsRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testDocSync() {
  // 手册里「会变的数字」由 sync-docs.mjs 从代码现算。两条：① 现场的手册必须与代码一致
  // （漂了就是手册在骗人）；② 一份手改过的副本必须 exit 2 且点名哪个自动区漂了。
  // ②不依赖真文档，所以插件副本（变异检查的 tmp 树）里也照跑。
  const script = join(PLUGIN, "sync-docs.mjs");
  const run = (args) => {
    const out = join(tmpdir(), `memory-docsync-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    const fd = openSync(out, "w");
    try {
      // stdout/stderr 都写文件：沙箱下 Node 的 stdio:"pipe" 可能开不出命名管道而 EPERM。
      const result = spawnSync(process.execPath, [script, ...args], { stdio: ["ignore", fd, fd], cwd: PLUGIN, timeout: VERIFY_TIMEOUT_MS });
      return { status: result.status, text: readFileSync(out, "utf8") };
    } finally {
      closeSync(fd);
      rmSync(out, { force: true });
    }
  };

  const dir = mkdtempSync(join(tmpdir(), "memory-doc-drift-"));
  try {
    const copy = join(dir, "手册.md");
    writeFileSync(
      copy,
      [
        "# 假手册",
        "<!-- auto:version -->",
        "手改过的版本号",
        "<!-- /auto:version -->",
        "<!-- auto:tools -->",
        "手改过的工具名单",
        "<!-- /auto:tools -->",
        "<!-- auto:suites -->",
        "手改过的套件数",
        "<!-- /auto:suites -->",
      ].join("\n"),
      "utf8",
    );
    const drifted = run(["--check", "--doc", copy]);
    check(
      "文档漂移时 sync-docs 报出漂移",
      drifted.status === 2 && drifted.text.includes("auto:version 与代码不一致"),
      `exit=${drifted.status} ${drifted.text.trim().slice(0, 200)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const live = join(PLUGIN, "..", "手册.md");
  if (!existsSync(live)) {
    check("副本里没有手册时跳过现场比对", true, "");
    return;
  }
  const real = run(["--check"]);
  check("现场手册与代码一致", real.status === 0, real.text.trim().slice(0, 300));
}

async function testDocSyncReadFaults() {
  // PS-N2（2026-12-11）：PS-3 的同决定第三、四处漏收——facts() 的 tools 遍历与 plan() 的
  // 文档本体原先裸 readText：非 UTF-8 / 被占用时栈直接抛给 CLI（exit 1），与
  // collectDocs / collectCode 的「坏文件登记成问题」口径不一致。
  // 为什么现有断言没抓到：PS-3 只给文档半边与代码半边加了坏编码反例，tools 与文档本体这两处
  // 既没有单元反例、CLI 面也没造过坏 tools 文件。
  // 红例（修前实测）：plan() 直接抛 ENOENT 之外的解码错误；sync-docs 崩、exit 1、输出带栈。
  const dir = mkdtempSync(join(tmpdir(), "memory-docsync-read-"));
  try {
    const bad = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]); // GBK「你好」

    // ① facts() 的 tools 遍历：读不到 → plan() 折 ok:false，点名文件，不抛。
    const fakePlugin = join(dir, "plugin");
    mkdirSync(join(fakePlugin, "tools"), { recursive: true });
    writeFileSync(join(fakePlugin, "package.json"), JSON.stringify({ version: "0.0.0" }), "utf8");
    writeFileSync(join(fakePlugin, "tools", "坏编码.mjs"), bad);
    const fakeDoc = join(dir, "假手册.md");
    writeFileSync(fakeDoc, "# 假手册\n", "utf8");
    let toolsResult = null;
    try {
      toolsResult = createDocSyncWithSuites({ pluginDir: fakePlugin, docPath: fakeDoc }).plan();
    } catch (error) {
      toolsResult = { threw: String(error?.message ?? error) };
    }
    check(
      "tools 文件读不到时 plan 不抛、折成 ok:false 并点名文件",
      toolsResult?.ok === false &&
        /tools[\\/]坏编码\.mjs/.test(String(toolsResult.reason)) &&
        String(toolsResult.reason).includes("读不到"),
      JSON.stringify(toolsResult).slice(0, 240),
    );

    // ② plan() 的文档本体：读不到 → ok:false 话术，不抛。
    const badDoc = join(dir, "坏编码手册.md");
    writeFileSync(badDoc, bad);
    let docResult = null;
    try {
      docResult = createDocSyncWithSuites({ pluginDir: PLUGIN, docPath: badDoc }).plan();
    } catch (error) {
      docResult = { threw: String(error?.message ?? error) };
    }
    check(
      "文档读不到时 plan 不抛、折成 ok:false 点明文档",
      docResult?.ok === false && String(docResult.reason).includes("文档读不到"),
      JSON.stringify(docResult).slice(0, 240),
    );

    // ③ CLI 面：整树拷到 tmp（与 PS-3 的 collectCode 坏编码反例同一手法），放坏 tools 文件。
    const copy = join(dir, "plugin-copy");
    cpSync(PLUGIN, copy, {
      recursive: true,
      filter: (from) => !/[\\/](backups|node_modules)([\\/]|$)/.test(from),
    });
    writeFileSync(join(copy, "tools", "坏编码.mjs"), bad);
    const run = (args) => {
      const log = join(dir, `cli-${Math.random().toString(16).slice(2)}.txt`);
      const fd = openSync(log, "w");
      try {
        const result = spawnSync(process.execPath, [join(copy, "sync-docs.mjs"), ...args], {
          stdio: ["ignore", fd, fd],
          cwd: copy,
          timeout: VERIFY_TIMEOUT_MS,
        });
        return { status: result.status, text: readFileSync(log, "utf8") };
      } finally {
        closeSync(fd);
        rmSync(log, { force: true });
      }
    };
    const liveDoc = join(PLUGIN, "..", "手册.md");
    const toolsBad = run(["--check", "--doc", liveDoc]);
    check(
      "非 UTF-8 tools 文件：doc-check exit 2 点名该文件且无栈",
      toolsBad.status === 2 &&
        toolsBad.text.includes("tools/坏编码.mjs") &&
        toolsBad.text.includes("读不到") &&
        !/\n\s+at /.test(toolsBad.text),
      `exit=${toolsBad.status} ${toolsBad.text.trim().slice(0, 240)}`,
    );
    const badDoc2 = join(dir, "再一份坏手册.md");
    writeFileSync(badDoc2, bad);
    const checkBadDoc = run(["--check", "--doc", badDoc2]);
    check(
      "文档坏编码：doc-check exit 2 话术且无栈",
      checkBadDoc.status === 2 && checkBadDoc.text.includes("文档读不到") && !/\n\s+at /.test(checkBadDoc.text),
      `exit=${checkBadDoc.status} ${checkBadDoc.text.trim().slice(0, 240)}`,
    );
    const writeBadDoc = run(["--doc", badDoc2]);
    check(
      "文档坏编码：写模式 exit 2 话术且无栈",
      writeBadDoc.status === 2 && writeBadDoc.text.includes("文档读不到") && !/\n\s+at /.test(writeBadDoc.text),
      `exit=${writeBadDoc.status} ${writeBadDoc.text.trim().slice(0, 240)}`,
    );
    // 读不到就不写：副本旁不许冒 .bak / file-map.json。
    check(
      "文档读不到时写模式不落任何文件",
      !existsSync(`${badDoc2}.bak`) && !existsSync(join(dir, "file-map.json")),
      readdirSync(dir).join("、"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testDocMapWarn() {
  // 地图是数据：漏项与多余都必须进状态行；加载**只读**（2026-11-25 起），写归 sync-docs CLI。
  const root = freshRoot("doc-map-warn");
  try {
    const doc = join(root, "手册.md");
    const map = join(root, "file-map.json");
    writeFileSync(
      doc,
      [
        "# 假手册",
        "<!-- auto:version -->", "旧", "<!-- /auto:version -->",
        "<!-- auto:tools -->", "旧", "<!-- /auto:tools -->",
        "<!-- auto:suites -->", "旧", "<!-- /auto:suites -->",
        "<!-- auto:areas -->", "旧", "<!-- /auto:areas -->",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(map, JSON.stringify({ "ghost.mjs": "已不存在的旧文件" }), "utf8");
    const beforeDoc = readFileSync(doc, "utf8");
    const beforeMap = readFileSync(map, "utf8");
    const h = makeHarness(root, undefined, { docPath: doc, fileMapPath: map });
    const stats = h.status().split("\n").find((line) => line.includes("记忆图：")) ?? "";
    check(
      "加载只报漂移与地图缺口，不自动补全",
      stats.includes("文档校验") &&
        stats.includes("漂移") &&
        stats.includes("漏 ") &&
        stats.includes("多 1 个旧条目") &&
        !stats.includes("自动补全"),
      stats,
    );
    check("加载不写文档", readFileSync(doc, "utf8") === beforeDoc, "");
    check("加载不补 file-map", readFileSync(map, "utf8") === beforeMap, "");

    // 地图补全是纯函数：计划里能看到缺口，但不写盘（先断言，后面 CLI 会真的写这份副本地图）。
    const auto = createDocSyncWithSuites({ pluginDir: PLUGIN, docPath: doc, fileMapPath: map }).autofillPlan();
    check(
      "autofillPlan 算出补全而不写盘",
      auto.filled.includes("lib/doc-sync.mjs") && readFileSync(map, "utf8") === beforeMap,
      JSON.stringify({ filled: auto.filled.length }),
    );
    check("autofillPlan 会删掉已不存在的条目", auto.removed.includes("ghost.mjs"), JSON.stringify(auto.removed));

    // PS-4（2026-12-10 审计遗留）：坏/缺 file-map 原先把 readJson 的栈抛给 CLI（facts() 那半边已包）。
    // 两个入口都如实报「解析失败 + 文件名」：不抛穿、也不静默跳过。
    const badMap = join(root, "file-map-broken.json");
    writeFileSync(badMap, "{ not json", "utf8");
    const planBad = (() => {
      try {
        return createDocSyncWithSuites({ pluginDir: PLUGIN, docPath: doc, fileMapPath: badMap }).plan();
      } catch (error) {
        return { threw: String(error?.message ?? error) };
      }
    })();
    const autoBad = (() => {
      try {
        return createDocSyncWithSuites({ pluginDir: PLUGIN, docPath: doc, fileMapPath: badMap }).autofillPlan();
      } catch (error) {
        return { threw: String(error?.message ?? error) };
      }
    })();
    check(
      "坏 file-map：plan 不抛穿且报出文件名",
      planBad.threw === undefined && planBad.ok === false && String(planBad.reason).includes("file-map.json"),
      JSON.stringify(planBad).slice(0, 160),
    );
    check(
      "坏 file-map：autofillPlan 不抛穿且报出文件名",
      autoBad.threw === undefined && autoBad.ok === false && String(autoBad.reason).includes("file-map.json"),
      JSON.stringify(autoBad).slice(0, 160),
    );

    // 2026-12-03（C-5）：只认 defineTool 首参的 name，schema 里的 name 不算工具名。
    const toolSrc = 'defineTool({ name: "memory_x", parameters: { name: { type: "string" } } }); const other = { name: "not_a_tool" };';
    check(
      "工具名只认 defineTool 首参",
      JSON.stringify(toolNamesInSource(toolSrc)) === '["memory_x"]',
      JSON.stringify(toolNamesInSource(toolSrc)),
    );

    // 2026-12-03（M-8 后半）：版本标记丢了、别的区还在——必须报「缺自动区」，不能走副本的 missing 静默。
    // 判据顺序也在这里：缺区检查要排在「缺 version 就 missing」之前。
    const noVersion = join(root, "手册-无版本.md");
    writeFileSync(noVersion, readFileSync(doc, "utf8").replace(/<!-- auto:version -->[\s\S]*?<!-- \/auto:version -->/g, ""), "utf8");
    const planned = createDocSyncWithSuites({ pluginDir: PLUGIN, docPath: noVersion, fileMapPath: map }).plan();
    check(
      "版本标记丢失报缺自动区（不静默跳过）",
      planned.ok === false && String(planned.reason).includes("缺自动区"),
      JSON.stringify({ ok: planned.ok, missing: planned.missing, reason: planned.reason }),
    );

    // A-2（2026-12-05 审计）：区表的数据根不再从 docPath 推。显式 dataRoot 指到别处时，
    // auto:areas 必须按那份区表比较，而不是因为「文档旁边没有 data/」静默跳过。
    const dataRoot = join(root, "elsewhere-data");
    mkdirSync(join(dataRoot, "memory"), { recursive: true });
    writeFileSync(
      join(dataRoot, "memory", "graph.json"),
      JSON.stringify({
        version: 1,
        savedAt: "",
        nodes: [
          areaNodeOf({
            id: "m_aaaa0000-0000-4000-8000-000000000001",
            key: "搬迁区",
            desc: "t",
            recallable: true,
            ts: "2026-12-09T00:00:00.000Z",
          }),
        ],
      }),
      "utf8",
    );
    const withDataRoot = createDocSyncWithSuites({ pluginDir: PLUGIN, docPath: doc, fileMapPath: map, dataRoot }).plan();
    check(
      "dataRoot 决定区表数据根（不再从 docPath 推）",
      withDataRoot.ok === true && withDataRoot.drift.some((row) => row.includes("auto:areas")),
      JSON.stringify({ ok: withDataRoot.ok, drift: withDataRoot.drift }),
    );
    // C-11（2026-12-05）：显式数据根却读不到区表 → 报「算不出」，不静默跳过 auto:areas。
    const missingAreas = createDocSyncWithSuites({
      pluginDir: PLUGIN,
      docPath: doc,
      fileMapPath: map,
      dataRoot: join(root, "no-such-data"),
    }).plan();
    check(
      "区表算不出时不静默（C-11）",
      missingAreas.ok === false && /区表算不出/.test(String(missingAreas.reason)),
      JSON.stringify({ ok: missingAreas.ok, reason: missingAreas.reason }),
    );

    // 写归 CLI：--doc 指到副本，自动区被重写；地图与备份都留在副本旁边（2026-12-02）。
    // 2026-11-29 实踩（备份）与 2026-12-02 实踩（地图）是同一个错误：换了一份文档，写入目标却没跟着换。
    const liveMap = join(PLUGIN, "file-map.json");
    const liveMapBefore = readFileSync(liveMap, "utf8");
    const liveBak = join(PLUGIN, "backups", "atomic", "手册.md.bak");
    const bakBefore = existsSync(liveBak) ? readFileSync(liveBak) : null;
    const runSync = (args) => {
      const log = join(tmpdir(), `memory-docmap-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
      const fd = openSync(log, "w");
      try {
        return spawnSync(process.execPath, [join(PLUGIN, "sync-docs.mjs"), ...args], {
          stdio: ["ignore", fd, fd],
          cwd: PLUGIN,
          timeout: VERIFY_TIMEOUT_MS,
        }).status;
      } finally {
        closeSync(fd);
        rmSync(log, { force: true });
      }
    };
    const status = runSync(["--doc", doc]);
    check("sync-docs CLI 重写自动区", status === 0 && readFileSync(doc, "utf8").includes("当前版本 **"), `exit=${status}`);
    check(
      "sync-docs 把副本的地图写在副本旁边",
      readFileSync(map, "utf8").includes("lib/doc-sync.mjs"),
      readFileSync(map, "utf8").slice(0, 120),
    );
    check("sync-docs 改副本不动现场文件地图", readFileSync(liveMap, "utf8") === liveMapBefore, "");
    const bakAfter = existsSync(liveBak) ? readFileSync(liveBak) : null;
    check(
      "sync-docs 改副本不覆盖现场的手册 .bak",
      (bakBefore === null && bakAfter === null) ||
        (bakBefore !== null && bakAfter !== null && bakBefore.equals(bakAfter)),
      bakBefore === null ? `现场没有 .bak，现在 ${bakAfter?.length ?? "没有"}` : `${bakBefore.length} → ${bakAfter?.length ?? "没有"} 字节`,
    );
    check("sync-docs 把副本的备份留在副本旁", existsSync(`${doc}.bak`), doc);
    // 显式 --file-map 优先于「副本旁边」。
    const map2 = join(root, "file-map-2.json");
    const status2 = runSync(["--doc", doc, "--file-map", map2]);
    check(
      "显式 --file-map 生效",
      status2 === 0 && existsSync(map2) && readFileSync(map2, "utf8").includes("lib/doc-sync.mjs"),
      `exit=${status2}`,
    );
    // 2026-12-04 审计：--check 原先不看 autofillPlan——「（自动）」角色过期时只报绿。
    const staleMap = JSON.parse(readFileSync(map, "utf8"));
    staleMap["lib/doc-sync.mjs"] = "（自动）过期的旧角色";
    writeFileSync(map, `${JSON.stringify(staleMap, null, 2)}\n`, "utf8");
    const logCheck = join(tmpdir(), `memory-docmap-check-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    const fdCheck = openSync(logCheck, "w");
    let checkStatus = null;
    try {
      checkStatus = spawnSync(
        process.execPath,
        [join(PLUGIN, "sync-docs.mjs"), "--check", "--doc", doc, "--file-map", map],
        { stdio: ["ignore", fdCheck, fdCheck], cwd: PLUGIN, timeout: VERIFY_TIMEOUT_MS },
      ).status;
    } finally {
      closeSync(fdCheck);
    }
    const checkText = readFileSync(logCheck, "utf8");
    rmSync(logCheck, { force: true });
    check(
      "文件地图角色过期时 --check 报可刷新",
      checkStatus === 2 && checkText.includes("可刷新"),
      `exit=${checkStatus} ${checkText.trim().slice(0, 200)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testDocPathConfig() {
  // 2026-12-09（HS-2）：docPath 空串穿透 `??` → docSync 报 missing → 文档校验整个静默关闭；
  // 相对路径按宿主 cwd 解释 → 同一份配置在宿主与 CLI 指向不同文件、校验照样绿。
  const base = freshRoot("docpath-config");
  try {
    // 数据根放深两层：默认文档 = 数据根的上两级（记忆系统根），落在 base 里。
    const root = join(base, "data", "memory");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "graph.json"), readFileSync(join(base, "graph.json")));
    writeFileSync(join(root, "diary.jsonl"), readFileSync(join(base, "diary.jsonl")));
    const docText = [
      "# 假手册",
      "<!-- auto:version -->", "旧版本", "<!-- /auto:version -->",
      "<!-- auto:tools -->", "旧工具", "<!-- /auto:tools -->",
      "<!-- auto:suites -->", "旧套件", "<!-- /auto:suites -->",
    ].join("\n");
    writeFileSync(join(base, "手册.md"), docText, "utf8");
    // A7（2026-12-12）：空串不是「未设置」——显式配了空串必须报配置错误，而不是静默用默认。
    const emptyDoc = makeHarness(root, undefined, { docPath: "" });
    check(
      "空串 docPath 报配置错误（不是「未设置」）",
      emptyDoc.status().includes("空串不是「未设置」") && !emptyDoc.status().includes("按未配置处理"),
      emptyDoc.status().slice(0, 240),
    );
    // 未配置（省略字段）→ 用默认、不报错（行为不变）。
    const absentDoc = makeHarness(root, undefined, {});
    check(
      "省略 docPath → 用默认、不报配置错误",
      !absentDoc.status().includes("docPath") && !absentDoc.status().includes("配置错误"),
      absentDoc.status().slice(0, 240),
    );
    // 相对路径的基准是记忆系统根，不是进程 cwd：这个文件不在 cwd 下也读得到。
    writeFileSync(join(base, "相对手册.md"), docText, "utf8");
    const relativeDoc = makeHarness(root, undefined, { docPath: "相对手册.md" });
    check(
      "相对 docPath 以记忆系统根为基准（不按 cwd）",
      relativeDoc.status().includes("文档校验"),
      relativeDoc.status().slice(0, 240),
    );
    // C21b（P0-2）：配置了 docPath 却指向不存在的文件——不能再落进 plan() 的 missing 分支静默关校验。
    const missingDoc = makeHarness(root, undefined, { docPath: "不存在的-手册.md" });
    check(
      "docPath 指向不存在：状态行可见告警（不静默关校验）",
      missingDoc.status().includes("docPath 指向的文件不存在"),
      missingDoc.status().slice(0, 240),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function testCoversGap() {
  // 完整性（源文件 → covers）原先只在独立命令里，靠人记得跑；新加源文件不写 suite
  // 时 selftest 仍全绿。放进底座：guards 每次全量跑都执行 covers-gap --strict。
  const log = join(tmpdir(), `memory-covers-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
  const fd = openSync(log, "w");
  let status = null;
  try {
    status = spawnSync(process.execPath, [join(PLUGIN, "covers-gap.mjs"), "--strict"], {
      stdio: ["ignore", fd, fd],
      cwd: PLUGIN,
      timeout: VERIFY_TIMEOUT_MS,
    }).status;
  } finally {
    closeSync(fd);
  }
  const text = readFileSync(log, "utf8");
  rmSync(log, { force: true });
  check(
    "源文件都有 suite 或豁免（covers-gap --strict）",
    status === 0,
    `exit=${status} ${text.split(/\r?\n/).find((line) => line.startsWith("源文件")) ?? ""}`,
  );
}

async function testTextIoBoundary() {
  // 2026-12-08（批 2a-2）：`node:fs` 的唯一进口是 lib/fs-kernel.mjs，其余活树源码一律不许直接 import。
  // 理由：读/写/取 sha/失败口径原本散在十几个文件里各写一遍——P1（sha 取在读之后）就是这种重复的产物。
  // 这条检查现在管的是「门是否唯一」；文本往返本身由 kernel 上面的 text-io/atomic 管。
  const offenders = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["backups", "node_modules", "locale", "tests"].includes(entry.name)) continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!/\.(mjs|js)$/.test(entry.name)) continue;
      if (rel === "lib/fs-kernel.mjs") continue;
      const code = readFileSync(full, "utf8");
      if (/from\s*["']node:fs["']/.test(code)) offenders.push(rel);
      if (/import\s*\(\s*["']node:fs["']\s*\)/.test(code)) offenders.push(`${rel}:dynamic`);
      if (/["']node:fs\/promises["']/.test(code)) offenders.push(`${rel}:promises`);
    }
  };
  walk(PLUGIN, "");
  check("node:fs 导入在白名单内", offenders.length === 0, offenders.join(","));
}

function testTextIoCodec() {
  const path = "(test)";
  const throws = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  check("文本解码：合法 UTF-8 原样返回", decodeUtf8(Buffer.from("中文 a\n", "utf8"), path) === "中文 a\n");
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("abc", "utf8")]);
  check("文本解码：BOM 被剥掉", decodeUtf8(bom, path) === "abc");
  check("文本解码：GBK 字节被拒", throws(() => decodeUtf8(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), path)));
  // 2026-11-22：UTF-16 字节几乎都是合法 UTF-8（ASCII+NUL），不点名就会表现成「名字对不上」。
  const utf16Rejected = (buffer) => {
    try {
      decodeUtf8(buffer, path);
      return "";
    } catch (error) {
      return String(error?.message ?? error);
    }
  };
  const withBom = utf16Rejected(Buffer.from("中文 a\n", "utf16le"));
  const withoutBom = utf16Rejected(Buffer.from("abcd", "utf16le"));
  check(
    "文本解码：UTF-16 被点名（含无 BOM）",
    withBom.includes("UTF-16") && withoutBom.includes("UTF-16"),
    `${withBom} | ${withoutBom}`,
  );
  check("文本编码：孤立代理项被拒", throws(() => encodeUtf8("\uD800", path)));
  const tmp = join(tmpdir(), `memory-append-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
  try {
    appendText(tmp, "中文\n");
    appendText(tmp, "第二行\n");
    check("appendText 追加 UTF-8", readFileSync(tmp, "utf8") === "中文\n第二行\n");
    check("appendText 拒绝孤立代理项", throws(() => appendText(tmp, "\uD800")));
  } finally {
    rmSync(tmp, { force: true });
  }
}

function testAreaTable() {
  const ts = "2026-12-09T00:00:00.000Z";
  // 区表是图节点的投影（2026-12-09）：只有 active 的 kind=area 节点进表，归档的不进。
  const nodes = [
    areaNodeOf({ id: "m_a0000000-0000-4000-8000-000000000001", key: "A", desc: "专项", recallable: false, ts }),
    areaNodeOf({ id: "m_b0000000-0000-4000-8000-000000000002", key: "B", desc: "公共", recallable: true, ts }),
    areaNodeOf({ id: "m_c0000000-0000-4000-8000-000000000003", key: "Ｃ", desc: "全角", recallable: true, ts }),
    areaNodeOf({ id: "m_d0000000-0000-4000-8000-000000000004", key: "D", desc: "已移除", recallable: true, ts, status: "archived" }),
    { ...areaNodeOf({ id: "m_e0000000-0000-4000-8000-000000000005", key: "B", desc: "同名第二条", recallable: true, ts }) },
  ];
  const table = projectAreaTable(nodes);
  check("区表：recallable 由节点字段决定", table.byId.get("A")?.recallable === false && table.byId.get("B")?.recallable === true, JSON.stringify(table.recallableIds));
  check("区表：可召回区名归一后进表", table.recallableIds.includes("C"), table.recallableIds.join(","));
  check("区表：归档的 areaDef 不进表", !table.byId.has("D"));
  check("区表：同名 active 定义被报出来", table.problems.some((line) => line.includes("区定义重复")), table.problems.join("；"));
  const tiePick = pickScoredAreas([
    { id: "甲", hits: 1 },
    { id: "乙", hits: 1 },
  ]);
  check(
    "关键词并列时不自动定区",
    tiePick.ids.length === 0 && tiePick.tie.length === 2,
    JSON.stringify(tiePick),
  );
  // 2026-12-04 审计（批 5）：非可迭代的 nodes 原先在 for..of 深处抛 TypeError。
  let nodesMessage = "";
  try {
    projectAreaTable({ not: "array" });
  } catch (error) {
    nodesMessage = String(error?.message ?? error);
  }
  check("区域表：非数组 nodes 给明确错误", nodesMessage.includes("nodes 必须是数组"), nodesMessage);
}

async function testDiaryStdin() {
  // --body - 读 stdin：静态导入白名单看不见“调用了一个没导入的名字”，只有跑一遍才抓得到。
  const dir = mkdtempSync(join(tmpdir(), "memory-stdin-"));
  const bodyPath = join(dir, "body.txt");
  const dataDir = join(dir, "data");
  mkdirSync(dataDir);
  writeFileSync(bodyPath, "stdin 正文\n", "utf8");
  const log = join(dir, "out.log");
  const inFd = openSync(bodyPath, "r");
  const outFd = openSync(log, "w");
  let status = null;
  try {
    status = spawnSync(
      process.execPath,
      [join(PLUGIN, "diary.mjs"), "add", "stdin 用例", "--body", "-", "--dir", dataDir],
      { stdio: [inFd, outFd, outFd], cwd: PLUGIN, timeout: VERIFY_TIMEOUT_MS },
    ).status;
  } finally {
    closeSync(inFd);
    closeSync(outFd);
  }
  const index = existsSync(join(dataDir, "index.jsonl")) ? readFileSync(join(dataDir, "index.jsonl"), "utf8") : "";
  const text = readFileSync(log, "utf8");
  // 正文落在条目自己的 .md 里，索引只记 hook 与文件名；要验「真的读了 stdin」必须读正文文件。
  let bodyOk = false;
  try {
    const first = index.split(/\r?\n/).find((line) => line.trim().length > 0);
    const file = JSON.parse(first).file;
    bodyOk = typeof file === "string" && readFileSync(join(dataDir, file), "utf8").includes("stdin 正文");
  } catch {
    bodyOk = false;
  }
  rmSync(dir, { recursive: true, force: true });
  check(
    "diary add --body - 读 stdin（标题与正文都在）",
    status === 0 && index.includes("stdin 用例") && bodyOk,
    `exit=${status} ${text.slice(0, 120)}`,
  );
}

async function testBackupSelftest() {
  const log = join(tmpdir(), `memory-backup-${process.pid}.txt`);
  const fd = openSync(log, "w");
  let status = null;
  try {
    status = spawnSync(process.execPath, [join(PLUGIN, "tests", "backup-selftest.mjs")], {
      stdio: ["ignore", fd, fd],
      cwd: PLUGIN,
      timeout: MUTATION_TIMEOUT_MS,
    }).status;
  } finally {
    closeSync(fd);
  }
  rmSync(log, { force: true });
  check("backup-selftest 全绿", status === 0, `exit=${status}`);
}

async function testSnapshotCliRoot() {
  // B-4（2026-12-05）：快照 CLI 必须按传入的树拍，不能按自身文件位置推。
  const dir = mkdtempSync(join(tmpdir(), "memory-snapshot-root-"));
  try {
    const tree = join(dir, "plugin");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "a.mjs"), "export const a = 1;\n", "utf8");
    const backups = join(dir, "backups");
    const run = spawnSync(
      process.execPath,
      [join(PLUGIN, "immunity", "snapshot.mjs"), "--root", tree, "--backups", backups],
      { stdio: "ignore", timeout: VERIFY_TIMEOUT_MS },
    );
    check("快照 CLI 按 --root 拍树", run.status === 0, `exit=${run.status}`);
    check("快照 CLI 的 marker 落在 --root 下", existsSync(join(tree, ".gate-marker")), "");
    // M-11（2026-12-10）：参数表收进 parseParams 后，重复参数必须 exit 2。
    // 旧实现手写循环 last-wins：拍的是第二个 --backups，调用者以为拍的是第一个。
    const b1 = join(dir, "backups-1");
    const b2 = join(dir, "backups-2");
    const duplicate = spawnSync(
      process.execPath,
      [join(PLUGIN, "immunity", "snapshot.mjs"), "--root", tree, "--backups", b1, "--root", tree, "--backups", b2],
      { stdio: "ignore", timeout: VERIFY_TIMEOUT_MS },
    );
    check(
      "快照 CLI 重复参数 exit 2，两处都不建（M-11）",
      duplicate.status === 2 && !existsSync(b1) && !existsSync(b2),
      `exit=${duplicate.status} b1=${existsSync(b1)} b2=${existsSync(b2)}`,
    );
    // 拼错参数：旧版已 exit 2（防倒退，不是新增判据）。
    const typo = spawnSync(
      process.execPath,
      [join(PLUGIN, "immunity", "snapshot.mjs"), "--root", tree, "--rrot", "X"],
      { stdio: "ignore", timeout: VERIFY_TIMEOUT_MS },
    );
    check("快照 CLI 拼错参数 exit 2（M-11）", typo.status === 2, `exit=${typo.status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testInjectionBudget() {
  // check-injection 正常配置 exit 0，判据在 JSON 里：缺文件 / 截断 / 超预算（畸形配置走 configError，非 0）。
  // 变异副本里没有 data/，跳过（那里测的是同一份代码，不是数据）。
  const injectPath = join(PLUGIN, "..", "data", "memory", "inject.json");
  if (!existsSync(injectPath)) {
    skip("注入预算", "副本里没有 data/（mutation 拷贝只跑代码，不跑数据）");
    return;
  }
  const log = join(tmpdir(), `memory-inject-${process.pid}.json`);
  const fd = openSync(log, "w");
  let status = null;
  try {
    status = spawnSync(process.execPath, [join(PLUGIN, "check-injection.mjs")], {
      stdio: ["ignore", fd, fd],
      cwd: PLUGIN,
      timeout: MUTATION_TIMEOUT_MS,
    }).status;
  } finally {
    closeSync(fd);
  }
  const text = readFileSync(log, "utf8");
  rmSync(log, { force: true });
  let report = null;
  try {
    report = JSON.parse(text);
  } catch {
    report = null;
  }
  check(
    "注入预算内且未截断",
    status === 0 && report !== null && !report.missing && !report.truncated && !report.overBudget,
    `exit=${status} ${
      report === null
        ? "输出不是 JSON"
        : JSON.stringify({ missing: report.missing, truncated: report.truncated, overBudget: report.overBudget })
    }`,
  );
}

async function testInjectionReport() {
  // 2026-12-09（HS-3/HS-4 收口）：体检输出要给出每条源实际读取的绝对路径，
  // 畸形配置（上限/总预算是布尔）要结构化报 configError 并按既有约定非 0——不能静默通过。
  const dataRoot = mkdtempSync(join(tmpdir(), "memory-inject-report-"));
  try {
    const memory = join(dataRoot, "memory");
    mkdirSync(memory, { recursive: true });
    const rule = join(memory, "rule.md");
    writeFileSync(rule, "## 记忆（图：可复用的结论）\n正文\n", "utf8");
    const runWith = (manifest, tag) => {
      writeFileSync(join(memory, "inject.json"), JSON.stringify(manifest), "utf8");
      const log = join(tmpdir(), `memory-inject-report-${process.pid}-${tag}.json`);
      const fd = openSync(log, "w");
      let status = null;
      try {
        status = spawnSync(process.execPath, [join(PLUGIN, "check-injection.mjs")], {
          stdio: ["ignore", fd, fd],
          cwd: PLUGIN,
          timeout: MUTATION_TIMEOUT_MS,
          env: { ...process.env, DSH_MEMORY_DATA: dataRoot },
        }).status;
      } finally {
        closeSync(fd);
      }
      const text = readFileSync(log, "utf8");
      rmSync(log, { force: true });
      let report = null;
      try {
        report = JSON.parse(text);
      } catch {
        report = null;
      }
      return { status, report, text };
    };
    const ok = runWith({ protocol: { label: "协议", path: "rule.md", maxChars: 4000 } }, "ok");
    check(
      "体检：每条源带实际读取的绝对路径",
      ok.status === 0 &&
        ok.report !== null &&
        Array.isArray(ok.report.files) &&
        ok.report.files.length === 1 &&
        isAbsolute(ok.report.files[0].path) &&
        ok.report.files[0].path === rule,
      `exit=${ok.status} ${JSON.stringify(ok.report?.files)}`,
    );
    const bad = runWith({ budgetChars: true, protocol: { path: "rule.md", maxChars: true } }, "bad");
    check(
      "体检：畸形配置结构化报 configError 且非 0",
      bad.status !== 0 &&
        bad.report !== null &&
        String(bad.report.configError ?? "").length > 0 &&
        bad.report.files.every((file) => file.chars === null),
      `exit=${bad.status} ${bad.text.slice(0, 240)}`,
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

async function testMutationPreflight() {
  // 变异运行中，副本里本来就有锚点被改掉——预检必然红，那不是问题，是变异的定义。
  // 真正的锚点预检只在基线（未变异）树里跑，那里才说明"锚点还在不在"。
  if (process.env.DSH_MUTATING === "1") {
    skip("锚点预检", "变异运行中：副本里的锚点本来就被改过，预检在这里必红");
    return;
  }
  // 慢变异不每天跑，但锚点失配必须当场红：重构搬走一行，另一头的变异会静默失效。
  const runs = [
    ["mutate-check", join(PLUGIN, "tests", "mutate-check.mjs")],
    ["diary-mutate", join(PLUGIN, "tests", "diary-mutate.mjs")],
  ];
  const bad = [];
  for (const [name, script] of runs) {
    const run = spawnSync(process.execPath, [script, "--check"], { cwd: PLUGIN, stdio: "ignore", timeout: MUTATION_TIMEOUT_MS });
    if (run.status !== 0) bad.push(name);
  }
  // 批次里缺变异表：必须报错退出，而不是静默跑全量。用空目录当 --since：表文件必然读不到。
  // 这条路径在预检之前，所以不会递归再跑一轮 selftest。
  const empty = mkdtempSync(join(tmpdir(), "memory-batch-"));
  const log = join(tmpdir(), `memory-batch-${process.pid}.txt`);
  const fd = openSync(log, "w");
  let missingStatus = null;
  try {
    missingStatus = spawnSync(
      process.execPath,
      [join(PLUGIN, "tests", "mutate-check.mjs"), "--changed=immunity/tables/mutations.mjs", `--since=${empty}`],
      { stdio: ["ignore", fd, fd], cwd: PLUGIN, timeout: MUTATION_TIMEOUT_MS },
    ).status;
  } finally {
    closeSync(fd);
  }
  const missingText = readFileSync(log, "utf8");
  rmSync(log, { force: true });
  rmSync(empty, { recursive: true, force: true });
  check("批次缺变异表时判不了（exit 2）", missingStatus === 2, `exit=${missingStatus}`);
  check("缺变异表时说明原因，而不是静默全量", missingText.includes("无法做表差分"), missingText.slice(0, 140));
  // 手跑全表必须先说“全表”：不传 --changed、不给 --all → 早退 exit 2。
  const bare = spawnSync(process.execPath, [join(PLUGIN, "tests", "mutate-check.mjs")], {
    cwd: PLUGIN,
    stdio: "ignore",
    timeout: MUTATION_TIMEOUT_MS,
  });
  check("手跑全表必须显式 --all（无参数 exit 2）", bare.status === 2, `exit=${bare.status}`);
  check("变异锚点与判定器都还在（--check）", bad.length === 0, bad.join(","));
}

async function testCodeOverviewCoverage() {
  // 代码全览必须收齐运行期源文件；分卷已去掉（2026-12-01），只看全览完整性。
  // `wire/` 就曾整目录漏在清单外；`lib/verify/`、`tests/verify/` 又整层漏过
  // （2026-11-23）：旧 expected 与 code-overview 都只数一层，两边同时漏、断言永远绿。
  // 期望集必须**独立递归**枚举：一边漏了另一边才红——不能共用同一份 walker。
  const walkMjs = (root, rel) => {
    const dir = join(root, rel);
    if (!existsSync(dir)) return [];
    const out = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) out.push(...walkMjs(root, next));
      else if (entry.isFile() && entry.name.endsWith(".mjs")) out.push(next);
    }
    return out;
  };
  const rootScripts = readdirSync(PLUGIN)
    .filter((name) => /\.(mjs|js|json|yml)$/.test(name) && !name.startsWith("."))
    .filter((name) => !["index.js", "client.js", "package.json", "cordis.patch.yml"].includes(name))
    .sort();
  const expectedRels = [
    "index.js",
    "client.js",
    ...GATED_DIRS.flatMap((dir) => walkMjs(PLUGIN, dir)),
    ...rootScripts,
    "package.json",
    "cordis.patch.yml",
    ...walkMjs(PLUGIN, "tests"),
  ].sort();
  const expected = expectedRels.length;

  // 沙箱下 Node 的 stdio:"pipe" 可能开不出命名管道（EPERM），与 testDocSync 一样写文件。
  const runOverview = (args) => {
    const log = join(tmpdir(), `memory-overview-${process.pid}-${Math.random().toString(16).slice(2)}.txt`);
    const fd = openSync(log, "w");
    let status = null;
    try {
      status = spawnSync(process.execPath, [join(PLUGIN, "code-overview.mjs"), ...args], {
        stdio: ["ignore", fd, fd],
        cwd: PLUGIN,
      }).status;
    } finally {
      closeSync(fd);
    }
    const text = readFileSync(log, "utf8");
    rmSync(log, { force: true });
    return { status, text };
  };

  const dry = runOverview(["--dry-run"]);
  const match = /（(\d+) 个文件/.exec(dry.text);
  check(
    "代码全览覆盖全部源文件",
    dry.status === 0 && match !== null && Number(match[1]) === expected,
    `期望 ${expected}，实得 ${match?.[1] ?? "?"}；exit=${dry.status}`,
  );

  const dir = mkdtempSync(join(tmpdir(), "memory-overview-out-"));
  try {
    const out = join(dir, "overview.txt");
    const written = runOverview(["--out", out]);
    const re = /^\/\/ ===== file: (.+?) =====$/gm;
    const fullRels = existsSync(out) ? [...readFileSync(out, "utf8").matchAll(re)].map((hit) => hit[1]) : [];
    check("代码全览写出全览文件", written.status === 0 && existsSync(out), `exit=${written.status}`);
    check(
      "全览仍完整",
      JSON.stringify([...fullRels].sort()) === JSON.stringify(expectedRels),
      `条目 ${fullRels.length} / 期望 ${expected}：${fullRels.length === expected ? "条目集合不一致" : "数量不一致"}`,
    );
    const dotted = fullRels.filter((rel) => rel.split("/").pop().startsWith("."));
    check("全览不含状态点文件", dotted.length === 0, dotted.join(","));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testPackCoverage() {
  // 包清单（package.json 的 files）必须覆盖 index.js 的 import 闭包。link 安装走目录、
  // 不经过 files，所以漏一个目录不会当场炸；一 npm pack 入口 import 就断（domains/ 如此）。
  const pkg = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8"));
  // 判定在 lib/change-set.mjs 的 packGaps（生产文件，才能被变异 M131 钉住）。
  const { missing, absent } = packGaps(PLUGIN, pkg);
  check("包清单覆盖入口的 import 闭包", missing.length === 0, missing.join("、"));
  check("包清单覆盖声明过的资源文件", absent.length === 0, absent.join("、"));
}

export const covers = [
  "*",
  "lib/guard-face.mjs",
  "lib/guard-path.mjs",
  "organs/guards.mjs",
  "lib/code-freshness.mjs",
  "lib/text-io.mjs",
  "lib/area-table.mjs",
  "lib/version-log.mjs",
  "lib/docs-backup.mjs",
  "lib/tree.mjs",
  "immunity/layer-rules.mjs",
  "lib/limits.mjs",
  "lib/changelog.mjs",
  "lib/changelog-guard.mjs",
  "lib/dup-call-guard.mjs",
  "lib/doc-sync.mjs",
  "code-overview.mjs",
  "organs/ledger.mjs",
  "sync-docs.mjs",
  "lib/policy-scan.mjs",
  "lib/backup.mjs",
  "lib/change-set.mjs",
  "domains/intake.mjs",
  "tools/cite.mjs",
  "wire/host-edge.mjs",
  "diary.mjs",
  "migrate.mjs",
  "lib/inject.mjs",
  "lib/node-tables.mjs",
  "index.js",
  "lib/mutation-guard.mjs",
  "lib/glob-guard.mjs",
  "immunity/tables/spawn-read.json",
  "immunity/exemptions/untested.json",
  "lib/doc-guard.mjs",
  "lib/guard-args.mjs",
  "lib/paths.mjs",
  "lib/reload-guard.mjs",
  "lib/set-registry.mjs",
  "lib/stamp.mjs",
  "lib/tool-face.mjs",
  "lib/verify/timeouts.mjs",
];

// 工具面：lib/tool-face.mjs 与 tools/*.mjs 必须双向一致。
// 这是"工具名"的静态断言：漏登记一行，工具的注册/文档/门名单会在三处各错一次（2026-11-30 之前）。
async function testToolFace() {
  const dir = join(PLUGIN, "tools");
  const found = readdirSync(dir)
    .filter((file) => file.endsWith(".mjs"))
    .flatMap((file) =>
      [...readFileSync(join(dir, file), "utf8").matchAll(/\bname:\s*"([A-Za-z][A-Za-z0-9_]*)"/g)].map((m) => m[1]),
    );
  const foundSet = new Set(found);
  const face = toolFaceNames();
  const faceSet = new Set(face);
  check("工具面清单名字唯一", faceSet.size === face.length, face.join("、"));
  check("工具面清单里的每条都有 tools/*.mjs 实现", face.every((name) => foundSet.has(name)), face.filter((name) => !foundSet.has(name)).join("、"));
  check("tools/*.mjs 里每个工具都在工具面清单里", found.every((name) => faceSet.has(name)), found.filter((name) => !faceSet.has(name)).join("、"));
  // 2026-12-10（P5）：不再交出字段表——用能力核对「维护模式才注册维护工具」。
  check(
    "工具面：维护工具只在 maintenance 时进注册名单",
    face.includes("memory_search") &&
      !expectedToolNames().includes("memory_restore") &&
      expectedToolNames({ maintenance: true }).includes("memory_restore"),
    JSON.stringify({ resident: expectedToolNames().length, all: expectedToolNames({ maintenance: true }).length }),
  );
}

// 限额与注入预算：数字只许在 lib/limits.mjs 一份（2026-11-30 收口）。
async function testNumberSources() {
  const read = (rel) => readFileSync(join(PLUGIN, rel), "utf8");
  const intake = read("domains/intake.mjs");
  const inject = read("lib/inject.mjs");
  const injection = read("organs/injection.mjs");
  const limits = read("lib/limits.mjs");
  check("限额不在入口写死", !/\.length > (120|40)\b/.test(intake), "intake 仍写字面量上限");
  check(
    "注入预算只在 limits 一份",
    !/\b6000\b/.test(inject) && !/\b6000\b/.test(injection),
    "inject / injection 仍写 6000",
  );
  check(
    "限额与预算的值就是契约",
    limits.includes("SUMMARY_MAX = 120;") && limits.includes("KEY_MAX = 40;") && limits.includes("DEFAULT_BUDGET = 6000;"),
    "limits 值与契约不符",
  );
}

// patch 文件名与入口文件清单：名字只在 lib/paths.mjs 一份；入口必须在备份清单里（2026-11-30 收口）。
async function testPathSources() {
  const stripComments = (text) =>
    String(text)
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ");
  const rootFiles = readdirSync(PLUGIN).filter((name) => /\.(mjs|js)$/.test(name));
  const layerFiles = ["lib", "domains", "organs", "tools", "wire"].flatMap((dir) => {
    const abs = join(PLUGIN, dir);
    if (!existsSync(abs)) return [];
    return readdirSync(abs)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => `${dir}/${name}`);
  });
  const offenders = [...rootFiles, ...layerFiles].filter(
    (rel) => rel !== "lib/paths.mjs" && stripComments(readFileSync(join(PLUGIN, rel), "utf8")).includes("cordis.patch.yml"),
  );
  check("patch 名只在 lib/paths.mjs", offenders.length === 0, offenders.join("、"));
  check(
    "入口文件都在备份清单里",
    entryFileNames().every((name) => CODE_FILES.includes(name)),
    entryFileNames().filter((name) => !CODE_FILES.includes(name)).join("、"),
  );
}

// 状态词表：定义只在 lib/node-tables.mjs（2026-11-30 收口：ledger 与 migrate 原来各有一份 Set）。
async function testStatusSource() {
  const stripComments = (text) =>
    String(text)
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*\/\/.*$/gm, " ");
  const rootFiles = readdirSync(PLUGIN).filter((name) => /\.(mjs|js)$/.test(name));
  const layerFiles = ["lib", "domains", "organs", "tools", "wire"].flatMap((dir) => {
    const abs = join(PLUGIN, dir);
    if (!existsSync(abs)) return [];
    return readdirSync(abs)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => `${dir}/${name}`);
  });
  const dup = [...rootFiles, ...layerFiles].filter((rel) =>
    stripComments(readFileSync(join(PLUGIN, rel), "utf8")).includes('new Set(["active", "superseded", "archived"])'),
  );
  check("状态定义只在 lib/node-tables.mjs", dup.length === 0, dup.join("、"));
  check(
    "状态表三态齐全",
    isStatus("active") && isStatus("superseded") && isStatus("archived") && !isStatus("nope"),
    `${isStatus("active")}/${isStatus("superseded")}/${isStatus("archived")}/${isStatus("nope")}`,
  );
}

async function testGuardFace() {
  // 守卫清单 ↔ 盘上文件 ↔ createGuards 创建集合：三向一致，防止再漏一段。
  const names = GUARD_FACE.map((entry) => entry.name);
  check("守卫清单名字唯一", new Set(names).size === names.length, names.join("、"));
  // 2026-12-10：变异守卫是策略性减速（不是安全拦截），位次本身是决定：ps 调用未检索时先由
  // recall-gate 拒（否则票会挂成 armed 等执行）；嵌套 shell / 删除确认也先出更准的理由。
  check(
    "变异守卫排在召回门与 pwsh 守卫之后",
    names.indexOf("mutation-guard") > names.indexOf("recall-gate") &&
      names.indexOf("mutation-guard") > names.indexOf("pwsh-guard"),
    names.join("、"),
  );
  const missing = GUARD_FACE.filter((entry) => !existsSync(join(PLUGIN, entry.file))).map((entry) => entry.file);
  check("守卫清单的文件都在盘上", missing.length === 0, missing.join("、"));
  const onDisk = readdirSync(join(PLUGIN, "lib"))
    .filter((name) => name.endsWith("-guard.mjs") || name === "recall-gate.mjs" || name === "docs-backup.mjs")
    .map((name) => `lib/${name}`);
  const inFace = new Set(GUARD_FACE.map((entry) => entry.file));
  check(
    "盘上的守卫文件都进了清单",
    onDisk.every((rel) => inFace.has(rel)),
    `${onDisk.filter((rel) => !inFace.has(rel)).join("、")}。新守卫 → 同时进 GUARD_FACE（清单/工厂/依赖）与创建集合；三处缺一不可`,
  );
  const made = createGuards({
    pluginDir: PLUGIN,
    // 2026-12-09（HS-6）：根不再从插件树推，显式给（这里只为通过构造期必填，不测解析基准）。
    workspaceRoot: PLUGIN,
    graphPath: join(PLUGIN, "..", "data", "memory", "graph.json"),
    usage: { stats: () => ({ hasTurn: false }) },
    review: null,
  });
  check("createGuards 按清单创建", made.list().length === GUARD_FACE.length, `${made.list().length} vs ${GUARD_FACE.length}`);
  check("byName 取得到 write-guard", typeof made.byName("write-guard") === "function");
  // P2：依赖边是闭集——缺一个就构造期抛，不整体下发、不静默。
  // 2026-12-09（HS-6）：工作区根不再从插件树推，必须显式给（这里给插件树本身，只为把断言
  // 留在「缺 graphPath」这条依赖边上，不是让守卫去推）。
  let missingDeps = "";
  try {
    createGuards({ pluginDir: PLUGIN, workspaceRoot: PLUGIN, usage: { stats: () => ({ hasTurn: false }) }, review: null });
  } catch (error) {
    missingDeps = String(error?.message ?? error);
  }
  check("守卫依赖缺失在构造期抛", missingDeps.includes("graphPath") || missingDeps.includes("没提供"), missingDeps);
  // 2026-12-02：集合与检查器必须有生产读者。「有测试」不等于「已接线」——审计里 validateGraph
  // 只在测试里被调，就是这个洞。判据在 lib/set-registry.mjs（扫 import，零状态）。
  const registry = registryProblems(PLUGIN);
  check("集合与检查器都有生产读者", registry.length === 0, registry.join("；"));
}

async function testGuardDepsProbe() {
  // 反向探针：构造期只能读 face.needs 里声明的键（reads ⊆ needs），不能偷偷摸别的端口。
  const sources = {
    pluginDir: PLUGIN,
    workspaceRoot: join(PLUGIN, "..", "..", ".."),
    graphPath: join(PLUGIN, "..", "data", "memory", "graph.json"),
    patchPath: "",
    backupEdit: null,
    usage: { stats: () => ({ hasTurn: false }) },
    review: null,
    markerPath: join(PLUGIN, ".gate-marker"),
    backupsDir: join(PLUGIN, "backups"),
    snapshotFn: () => {},
    baselinePath: join(PLUGIN, ".gate-baseline.json"),
    docsRoot: join(PLUGIN, "..", ".."),
    docsDir: join(PLUGIN, ".."),
    changelogPath: join(PLUGIN, "..", "变更记录.md"),
    insidePluginTree: () => false,
    mutationInFlight: () => ({ active: false, lock: null }),
    currentTree: () => ({}),
    docCode: () => [],
    relOf: (abs) => String(abs ?? ""),
    resolveDir: () => "",
  };
  const problems = [];
  for (const entry of GUARD_FACE) {
    const reads = new Set();
    const deps = new Proxy(
      { ...sources },
      {
        get(target, key) {
          if (typeof key === "string" && key in target) reads.add(key);
          return target[key];
        },
      },
    );
    entry.create(deps);
    const unread = entry.needs.filter((key) => !reads.has(key));
    const undeclared = [...reads].filter((key) => !entry.needs.includes(key));
    if (unread.length > 0) problems.push(`${entry.name} 声明了没读：${unread.join("、")}`);
    if (undeclared.length > 0) problems.push(`${entry.name} 读了没声明：${undeclared.join("、")}`);
  }
  check("守卫构造只读 needs（双向）", problems.length === 0, problems.join("；"));
}

async function testGuardHostRootMatrix() {
  // 环境矩阵：宿主 cwd = 插件树本身（≠ 三上退）。守卫必须按注入的 workspaceRoot 解析，
  // 不能退回「插件树上三层」——那正是 backup-guard 静默不拍快照的那条。
  const pluginDir = mkdtempSync(join(tmpdir(), "memory-root-matrix-"));
  try {
    const made = createGuards({
      pluginDir,
      workspaceRoot: pluginDir,
      graphPath: join(pluginDir, "graph.json"),
      usage: { stats: () => ({ hasTurn: false }) },
      review: null,
    });
    const backup = made.byName("backup-guard");
    const verdict = backup({ name: "edit", arguments: { file_path: "lib/a.mjs" } });
    check(
      "宿主 cwd = 插件树：备份守卫仍按同一基准解析",
      typeof verdict === "string" && verdict.includes("快照失败"),
      verdict ?? "",
    );
  } finally {
    rmSync(pluginDir, { recursive: true, force: true });
  }
}

// 路径写法一致性（2026-12-01）：同一个目标，绝对路径、工作区相对路径、大小写变体必须同判。
// 之前 doc-guard / changelog-guard 只认绝对路径，docs-backup 又把归属根当解析基准，
// 于是相对写法整层跳过——备份不留、策略不跑，写入照常放行。
async function testPathForms() {
  const { pathArg } = await import("../../lib/guard-args.mjs");
  check(
    "guard-args：pathArg 认 file_path 与 path",
    pathArg({ file_path: "a" }) === "a" && pathArg({ path: "b" }) === "b" && pathArg(null) === "",
  );
  const root = mkdtempSync(join(tmpdir(), "memory-pathforms-"));
  try {
    const docsDir = join(root, "记忆系统");
    mkdirSync(docsDir, { recursive: true });
    const doc = join(docsDir, "状态行.md");
    writeFileSync(doc, "# 状态行\n", "utf8");
    const bad = "最后更新：2026-12-01\n# 状态行\n";
    const docGuard = createDocGuard({ docsDir, workspaceRoot: root });
    const forms = [
      ["绝对", doc],
      ["工作区相对", "记忆系统/状态行.md"],
      ["大写", doc.toUpperCase()],
    ];
    for (const [label, form] of forms) {
      // 2026-12-10（变异查因 M506）：原先只判「返回字符串」——相对路径解析失败时守卫返回的是
      // 「工作区根不可用」，也是字符串，于是这条永远绿。必须认出是**文档策略**拒的。
      const reason = docGuard({ name: "write", arguments: { file_path: form, content: bad } });
      check(
        `文档策略认${label}写法`,
        typeof reason === "string" && reason.includes("文档策略拒绝写入"),
        String(reason ?? "（放行）"),
      );
    }
    check(
      "文档策略不误伤非文档",
      docGuard({ name: "write", arguments: { file_path: "记忆系统/说明.txt", content: bad } }) === undefined,
    );
    check(
      "文档策略认 path 形态（与 file_path 同一读取面）",
      typeof docGuard({ name: "write", arguments: { path: doc, content: bad } }) === "string",
    );
    // D-3（2026-12-05）：NTFS 默认数据流写法归一到同一个键（cordis.yml::$DATA 就是那个文件）。
    const { pathKey } = await import("../../lib/guard-path.mjs");
    if (process.platform === "win32") {
      check(
        "::$DATA 与文件本身同键（D-3）",
        pathKey("C:\\x\\cordis.yml::$DATA") === pathKey("C:\\x\\cordis.yml"),
        pathKey("C:\\x\\cordis.yml::$DATA"),
      );
    }

    const log = join(docsDir, "变更记录.md");
    writeFileSync(log, "# 变更记录\n\n| 日期 | 变更 |\n|---|---|\n| 2026-11-05 | 首版 |\n", "utf8");
    const clGuard = createChangelogGuard({ changelogPath: log, workspaceRoot: root });
    check(
      "变更记录守卫认工作区相对路径",
      typeof clGuard({ name: "write", arguments: { file_path: "记忆系统/变更记录.md", content: "x" } }) === "string",
    );

    const backupsDir = join(root, ".backups");
    const dbGuard = createDocsBackupGuard({
      docsRoot: root,
      workspaceRoot: root,
      backupsDir,
      now: () => new Date(2026, 11, 1, 23, 0, 0),
    });
    dbGuard({ name: "write", arguments: { file_path: "记忆系统/状态行.md" } });
    const versionDir = join(backupsDir, "docs", "记忆系统", "状态行.md");
    check(
      "文档备份认工作区相对路径",
      existsSync(join(versionDir, "20261201-230000.md")),
      existsSync(versionDir) ? readdirSync(versionDir).join(",") : "(没有版本目录)",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 历史迁移工具（2026-12-02）：migrate 的取代标记改成就地生效。旧写法跑完事件流统一标一遍，
// 会把「取代之后又被 write 复活」的节点重新标死（静默退出召回）。migrate 没有自己的套件，
// 这条断言借 guards 的 CLI 夹具跑一次真进程——它是唯一覆盖 migrate 的地方。
async function testMigrateOrder() {
  const dir = mkdtempSync(join(tmpdir(), "memory-migrate-order-"));
  try {
    // id 用真格式：migrate 现在走 serializeGraph({strict:true})，假 id 会被盘上不变量拒掉。
    const OLD = "m_11111111-1111-4111-8111-111111111111";
    const NEW = "m_22222222-2222-4222-8222-222222222222";
    const mk = (id, extra = {}) => ({
      id,
      key: id,
      summary: id,
      kind: "fact",
      scope: "global",
      status: "active",
      tags: [],
      body: "",
      provenance: "doc",
      weight: 0.5,
      ts: "2026-11-01T00:00:00.000Z",
      edges: [],
      stats: { cite: 0, miss: 0, touch: 0 },
      ...extra,
    });
    const events = [
      { t: "write", node: mk(OLD) },
      { t: "write", node: mk(NEW, { replaces: OLD }) },
      { t: "write", node: mk(OLD) }, // 取代之后又写回来：这是后来的事实
    ];
    writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const log = join(dir, "migrate-out.txt");
    const fd = openSync(log, "w");
    let status = null;
    try {
      status = spawnSync(process.execPath, [join(PLUGIN, "migrate.mjs"), "--root", dir, "--apply"], {
        stdio: ["ignore", fd, fd],
        cwd: PLUGIN,
      }).status;
    } finally {
      closeSync(fd);
    }
    const graph = JSON.parse(readFileSync(join(dir, "graph.json"), "utf8"));
    const byId = new Map(graph.nodes.map((item) => [item.id, item]));
    check("migrate 跑通", status === 0, readFileSync(log, "utf8").slice(-200));
    check(
      "migrate：复活过的节点不被取代标记吃掉",
      byId.get(OLD)?.status === "active",
      JSON.stringify([...byId.values()].map((item) => [item.id, item.status])),
    );

    // 2026-12-05（N-5）：status 恢复同 key 的 active 要被拒（与写端 / 器官同口径）。
    const conflictDir = mkdtempSync(join(tmpdir(), "memory-migrate-conflict-"));
    try {
      const A = "m_33333333-3333-4333-8333-333333333333";
      const B = "m_44444444-4444-4444-8444-444444444444";
      const events2 = [
        { t: "write", node: mk(A, { key: "同一个 key" }) },
        { t: "status", id: A, status: "archived" },
        { t: "write", node: mk(B, { key: "同一个 key" }) },
        { t: "status", id: A, status: "active" },
      ];
      writeFileSync(join(conflictDir, "events.jsonl"), `${events2.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
      const log2 = join(conflictDir, "migrate-out.txt");
      const fd2 = openSync(log2, "w");
      let status2 = null;
      try {
        status2 = spawnSync(process.execPath, [join(PLUGIN, "migrate.mjs"), "--root", conflictDir, "--apply"], {
          stdio: ["ignore", fd2, fd2],
          cwd: PLUGIN,
          timeout: VERIFY_TIMEOUT_MS,
        }).status;
      } finally {
        closeSync(fd2);
      }
      const graph2 = JSON.parse(readFileSync(join(conflictDir, "graph.json"), "utf8"));
      check("migrate 同 key 场景跑通", status2 === 0, readFileSync(log2, "utf8").slice(-200));
      check(
        "migrate：status 恢复同 key 不会造出双 active",
        graph2.nodes.filter((item) => item.status === "active").length === 1,
        JSON.stringify(graph2.nodes.map((item) => [item.id, item.status])),
      );
    } finally {
      rmSync(conflictDir, { recursive: true, force: true });
    }

    // 2026-12-08：migrate 已退役——现场库（DSH_MEMORY_DATA 解析出的根）拒绝 --apply，
    // 只允许对副本跑；拒绝那行被删掉时这条必红。
    const liveDir = mkdtempSync(join(tmpdir(), "memory-migrate-live-"));
    try {
      const liveData = join(liveDir, "data");
      mkdirSync(join(liveData, "memory"), { recursive: true });
      const log4 = join(liveDir, "migrate-out.txt");
      const fd4 = openSync(log4, "w");
      let status4 = null;
      try {
        status4 = spawnSync(process.execPath, [join(PLUGIN, "migrate.mjs"), "--apply"], {
          stdio: ["ignore", fd4, fd4],
          cwd: PLUGIN,
          env: { ...process.env, DSH_MEMORY_DATA: liveData },
          timeout: VERIFY_TIMEOUT_MS,
        }).status;
      } finally {
        closeSync(fd4);
      }
      const text4 = readFileSync(log4, "utf8");
      check("migrate：现场库拒绝 --apply", status4 === 2, text4.slice(-300));
      check("migrate：拒绝时点明已退役", text4.includes("已退役"), text4.slice(-300));
      check("migrate：拒绝时没写图", !existsSync(join(liveData, "memory", "graph.json")));
    } finally {
      rmSync(liveDir, { recursive: true, force: true });
    }

    // 2026-12-05（N-5）：dry-run 也要跑 validateGraph——悬空边在 apply 前就该点出来（exit 1）。
    const dryDir = mkdtempSync(join(tmpdir(), "memory-migrate-dry-"));
    try {
      const C = "m_55555555-5555-4555-8555-555555555555";
      const events3 = [
        { t: "write", node: mk(C) },
        { t: "link", from: C, to: "m_66666666-6666-4666-8666-666666666666", type: "related_to" },
      ];
      writeFileSync(join(dryDir, "events.jsonl"), `${events3.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
      const log3 = join(dryDir, "migrate-out.txt");
      const fd3 = openSync(log3, "w");
      let status3 = null;
      try {
        status3 = spawnSync(process.execPath, [join(PLUGIN, "migrate.mjs"), "--root", dryDir], {
          stdio: ["ignore", fd3, fd3],
          cwd: PLUGIN,
          timeout: VERIFY_TIMEOUT_MS,
        }).status;
      } finally {
        closeSync(fd3);
      }
      const text3 = readFileSync(log3, "utf8");
      check("migrate dry-run：坏图 exit 1", status3 === 1, text3.slice(-300));
      check("migrate dry-run：点出不变量问题", text3.includes("不满足盘上不变量"), text3.slice(-300));
      check("migrate dry-run：不写文件", !existsSync(join(dryDir, "graph.json")));
    } finally {
      rmSync(dryDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 2026-12-05（M-5）：write 守卫与 doc/changelog/docs-backup 用同一个解析基准。
// 2026-12-09（HS-6）改写：宿主给了工作目录时，同一个相对路径不能在 write 守卫里落到别的猜测上；
// 现在基准还能是**取值函数**（apply 期服务未就绪时的正路），两次调用各按当时的服务值解析。
async function testWriteGuardWorkspaceRoot() {
  const pluginDir = mkdtempSync(join(tmpdir(), "memory-ws-plugin-"));
  const wsRoot = mkdtempSync(join(tmpdir(), "memory-ws-root-"));
  try {
    writeFileSync(join(wsRoot, "rel.md"), "第一行\n", "utf8");
    writeFileSync(join(pluginDir, "rel.md"), "第一行\n", "utf8");
    const made = createGuards({
      pluginDir,
      graphPath: join(wsRoot, "graph.json"),
      usage: { stats: () => ({ hasTurn: false }) },
      review: null,
      workspaceRoot: wsRoot,
    });
    const guard = made.byName("write-guard");
    check(
      "write 守卫：相对路径按宿主给的工作目录解析",
      guard({ name: "read", arguments: { file_path: "rel.md" } }) === undefined,
    );
    const written = guard({ name: "write", arguments: { file_path: join(wsRoot, "rel.md") } });
    check("write 守卫：相对读 → 绝对写在同一个基准下（M-5 同源）", written === undefined, written ?? "");

    // 惰性取根：函数形态每次调用现取——不是 apply 期读一次锁成常量（HS-6 的根因）。
    // 用「没读过就覆写」的拒话术读出实际解析到的绝对路径，才能证明两次真的换了基准。
    let live = wsRoot;
    const lazyMade = createGuards({
      pluginDir,
      graphPath: join(wsRoot, "graph.json"),
      usage: { stats: () => ({ hasTurn: false }) },
      review: null,
      workspaceRoot: () => live,
    });
    const lazyGuard = lazyMade.byName("write-guard");
    const before = String(lazyGuard({ name: "write", arguments: { file_path: "rel.md" } }) ?? "");
    live = pluginDir;
    const after = String(lazyGuard({ name: "write", arguments: { file_path: "rel.md" } }) ?? "");
    check(
      "write 守卫：工作区根惰性取（两次调用各按当时的服务值）",
      before.includes(join(wsRoot, "rel.md")) && after.includes(join(pluginDir, "rel.md")),
      `${before || "(空)"} | ${after || "(空)"}`,
    );
  } finally {
    rmSync(pluginDir, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
}

// HS-6（2026-12-09）：服务缺失 → 状态行报原因（不猜），守卫拒相对写/编辑并给出三要素。
async function testWorkspaceRootFailClosed() {
  const root = freshRoot("hs6-missing");
  const root2 = freshRoot("hs6-present");
  try {
    const missing = makeHarness(root, undefined);
    const text = missing.status();
    check("工作区根：服务缺失时状态行报原因", text.includes("工作区根：不可用") && text.includes("workingDirectory"), text);
    check("工作区根：不再出现「路径基准」", !text.includes("路径基准"), text);
    check("工作区根：不再打印推断出来的树", !text.includes("插件树上三层"), text);
    const denied = missing.guard({ name: "write", arguments: { file_path: "记忆系统/手册.md" } });
    checkHas("工作区根：守卫拒相对写（原因/修法/未执行 三要素）", denied, [
      "工作区根不可用（原因",
      "修法",
      "本次未执行",
    ]);
    const deniedEdit = missing.guard({ name: "edit", arguments: { file_path: "记忆系统/手册.md", old_string: "a", new_string: "b" } });
    checkHas("工作区根：守卫拒相对 edit（三要素）", deniedEdit, ["工作区根不可用（原因", "修法", "本次未执行"]);

    // 服务在：用假 workingDirectory 注入，状态行不再报不可用（值来自服务，不是树推断）。
    // 2026-12-10（M-01）：宿主契约里 get 恒返回字符串（回退在 get 内部发生）——
    // 旧夹具的 `get: () => undefined` 在新契约下等于「没有目录」，正确结果就是报不可用。
    // 状态行没有 execution，会话从 agents.currentInitiator 取：假宿主必须让 ctx.get("agents") 看得见它。
    const statusAgent = { id: "s", session: { id: "s" } };
    const agentsService = () => ({ currentInitiator: () => statusAgent });
    const provided = makeHarness(root2, statusAgent, {
      withHost: true,
      hostService: (name) => (name === "agents" ? agentsService() : undefined),
      workingDirectory: { defaultDirectory: join(root2, "ws"), get: (session) => (session?.id === "s" ? join(root2, "ws") : "") },
    });
    check("工作区根：服务在时状态行不报警", !provided.status().includes("工作区根：不可用"), provided.status());

    // 反面（M-01）：get 为空时不得退回部署常量 defaultDirectory——那正是 m_c88d19e6 的分叉。
    const emptyAgent = { id: "s2", session: { id: "s2" } };
    const emptyDir = makeHarness(root2, emptyAgent, {
      withHost: true,
      hostService: (name) => (name === "agents" ? { currentInitiator: () => emptyAgent } : undefined),
      workingDirectory: { defaultDirectory: join(root2, "deploy-only"), get: () => "" },
    });
    check(
      "工作区根：get 为空时状态行报不可用（不退回 defaultDirectory）",
      emptyDir.status().includes("工作区根：不可用"),
      emptyDir.status(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(root2, { recursive: true, force: true });
  }
}

// M-01（2026-12-10）：工作区根的基准是会话目录 `get(session)`，不是部署常量 defaultDirectory。
// 红例：把 hostWorkspaceRootOf 改回读 workingDirectory.defaultDirectory → 第一条必红。
async function testWorkspaceRootSessionDir() {
  const root = freshRoot("ws-session");
  try {
    const sessionDir = join(root, "会话目录A");
    const deployDir = join(root, "部署常量B");
    // 目标文件要存在：write 守卫对**已存在**文件的覆写才会拒并报出解析到的绝对路径。
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "rel.md"), "第一行\n", "utf8");
    const agent = { id: "s-ws", session: { id: "s-ws" } };
    const h = makeHarness(root, agent, {
      withHost: true,
      workingDirectory: { defaultDirectory: deployDir, get: (session) => (session?.id === "s-ws" ? sessionDir : "") },
    });
    // 用「没读过就覆写」的拒话术读出实际解析到的绝对路径（与 testWriteGuardWorkspaceRoot 同法）。
    // execution 带 agent（真实守卫调用总有）——这样钉的正是 execution.agent.session 这条路径。
    // 先过一次召回门：write 是写类工具，没检索时 recall-gate 会先于 write-guard 拒。
    await h.call("memory_search", { query: "工作区根会话目录" }, { agent });
    const reason = String(h.guard({ name: "write", arguments: { file_path: "rel.md" }, agent }) ?? "");
    check(
      "工作区根：相对 file_path 按会话目录（get）解析，不按 defaultDirectory",
      reason.includes(sessionDir) && !reason.includes(deployDir),
      reason || "(没有拒绝话术——守卫放行了，读不到解析基准)",
    );

    // provider 必须把 execution 原样交给 source：六个守卫靠它拿 session。
    let seen = null;
    const provider = workspaceRootProvider((execution) => {
      seen = execution;
      return "C:\\ws\\从 execution 取";
    });
    const execution = { agent: { session: { id: "s-ws" } } };
    const value = provider(execution);
    check(
      "workspaceRootProvider 把 execution 传给 source",
      seen === execution && value === "C:\\ws\\从 execution 取",
      JSON.stringify({ same: seen === execution, value }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// M-12（2026-12-10）：区定义与记忆标题是两套身份——activeClash 必须排除 kind=area、只认 active。
// 这条与 lib/contracts.mjs 的 claims 表成对：organs/ledger.mjs「判据与 byKey 索引同源」。
async function testActiveClash() {
  const root = freshRoot("m12-clash");
  try {
    const archivedId = testId("m12-archived-生物");
    patchGraph(root, (data) => {
      data.nodes.push(
        areaNodeOf({ id: testId("m12-area-生物"), key: "生物", desc: "区定义", recallable: true, keywords: [], ts: "2026-11-30T00:00:00.000Z" }),
      );
      data.nodes.push({
        id: archivedId,
        key: "生物",
        summary: "归档的同名记忆",
        kind: "lesson",
        status: "archived",
        scope: "global",
        ts: "2026-11-30T00:00:00.000Z",
      });
    });
    const ledger = createLedger({ graphPath: join(root, "graph.json") });
    ledger.healthLine(); // 触发 load（查询面先读一次图；all() 不加载）
    check("M-12 ledger 导出 activeClash", typeof ledger.activeClash === "function");
    // 红例：去掉 isAreaNode(node) → 区定义节点会被当成冲突；去掉 status 过滤 → 归档记忆也算冲突。
    check(
      "M-12 activeClash 排除区定义、只认 active",
      ledger.activeClash("global", "生物") === undefined,
      JSON.stringify(ledger.activeClash("global", "生物")?.key ?? null),
    );
    patchGraph(root, (data) => {
      data.nodes.push({
        id: testId("m12-live-生物"),
        key: "生物",
        summary: "活着的同名记忆",
        kind: "fact",
        status: "active",
        scope: "global",
        ts: "2026-11-30T00:00:00.000Z",
      });
    });
    const ledger2 = createLedger({ graphPath: join(root, "graph.json") });
    ledger2.healthLine();
    check(
      "M-12 activeClash 找得到同键活记忆",
      ledger2.activeClash("global", "生物")?.key === "生物",
      JSON.stringify(ledger2.activeClash("global", "生物")?.key ?? null),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// M-12 行为侧：建区（区名＝某块记忆的 key）后把那块记忆归档，memory_restore 必须成功。
// 红例：tools/area.mjs 退回自抄全表扫描（不排除 kind=area）→ 还原被区定义节点假冲突拦死。
async function testRestoreAfterAreaCreate() {
  const root = freshRoot("m12-restore");
  try {
    const h = makeHarness(root, undefined, { maintenance: true });
    const area = await h.call("memory_area", { action: "create", id: "生物", desc: "区定义" });
    const written = await h.call("memory_write", { kind: "lesson", key: "生物", summary: "同名记忆" });
    await h.call("memory_test", { id: written.id, verdict: "broken", note: "归档" });
    let restored = null;
    let restoreError = null;
    try {
      restored = await h.call("memory_restore", { id: written.id });
    } catch (error) {
      restoreError = error;
    }
    check(
      "M-12 建区后同名记忆仍可还原（区定义不算冲突）",
      restored?.status === "restored",
      restoreError ? String(restoreError?.message ?? restoreError) : JSON.stringify({ area: area?.id ?? null, restored }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testIsUnder() {  // 2026-12-02：write-guard 与 backup-guard 各抄过一份 `startsWith(root + sep)`，收成唯一出处。
  // 这几条钉的就是那个判据（前缀歧义 / 根自身 / 空基准）。
  const { isUnder } = await import("../../lib/guard-path.mjs");
  if (process.platform !== "win32") {
    skip("isUnder", "只在 Windows 上验路径形态（大小写与分隔符规则不同）");
    return;
  }
  check("isUnder：子路径在内", isUnder("C:\\a", "C:\\a\\b") === true);
  check("isUnder：前缀相同的兄弟不在内", isUnder("C:\\a", "C:\\ab") === false);
  check("isUnder：根自身算在内", isUnder("C:\\a", "C:\\a") === true);
  check("isUnder：空基准一律不在内", isUnder("", "C:\\a") === false);
  check("isUnder：大小写不敏感", isUnder("C:\\A", "c:\\a\\b") === true);
  check("isUnder：分隔符混写等价", isUnder("C:\\a", "C:/a/b") === true);
}

async function testDocsBackupPaths() {  // 2026-12-02（G-2）：`\\?\` 拼写下两个谓词曾给出相反答案（isDocPath=false / isMemoryDoc=true），
  // 于是真实编辑发生、旧版不备份、也无提示。两个谓词现在都先 canonPath。
  const docsBackup = await import("../../lib/docs-backup.mjs");
  const guardPath = await import("../../lib/guard-path.mjs");
  const docsRoot = "D:\\ws\\_AI协作区";
  const memDir = `${docsRoot}\\记忆系统`;
  const plain = `${memDir}\\手册.md`;
  const extended = `\\\\?\\${plain}`;
  check("docs-backup：plain 拼写判为文档", docsBackup.isDocPath(docsRoot, plain) === true);
  check(
    "别的项目的 md 不是文档路径",
    docsBackup.isDocPath(docsRoot, `${docsRoot}\\文学史\\文学史.md`) === false,
    String(docsBackup.isDocPath(docsRoot, `${docsRoot}\\文学史\\文学史.md`)),
  );
  check("docs-backup：\\\\\\\\?\\\\ 拼写同样判为文档", docsBackup.isDocPath(docsRoot, extended) === true);
  check(
    "docs-backup：两个谓词对同一文件同答案",
    docsBackup.isMemoryDoc(memDir, plain) === docsBackup.isMemoryDoc(memDir, extended),
    `${docsBackup.isMemoryDoc(memDir, plain)} / ${docsBackup.isMemoryDoc(memDir, extended)}`,
  );
  // resolveTarget 收窄（2026-12-02）：相对路径没有工作区基准时返回 null，不再退回 pluginRoot 去猜。
  check("resolveTarget：无基准的相对路径返回 null", guardPath.resolveTarget("记忆系统\\手册.md", {}) === null);
  check(
    "resolveTarget：给了基准才解析",
    guardPath.resolveTarget("记忆系统\\手册.md", { workspaceRoot: "D:\\ws" }) !== null,
  );
}

async function testChangelogBlankLines() {
  // 2026-12-02（C-4）：插行原先每次都「行 + 空行」，每插一行净增一条空行（现场积到 101 连）。
  const base = [
    "| 日期 | 版本 | 变更 |",
    "|---|---|---|",
    "",
    "| 2026-01-01 | v2.0.0 | x |",
    "",
    "<!-- 变更记录主表到此为止",
    "",
  ].join("\n");
  let cur = base;
  for (const version of ["2.0.1", "2.0.2"]) {
    cur = insertRow(cur, { date: "2026-01-02", version, notes: "n" });
  }
  const blanks = cur.split("\n").filter((line) => line.trim() === "").length;
  check("变更记录插行不再净增空行", blanks === 3, `空行 ${blanks}`);
}

async function testSkipAccounting() {
  // 2026-12-02（M-10④）：跳过必须能从通过数里分出来——之前的 check(name, true) 让「没跑」也算「通过」。
  const before = tally.passed;
  skip("跳过自检（本行不计入）", "");
  const after = tally.passed;
  tally.skipped.pop();
  check("跳过不增加通过数", after === before, `passed ${before}→${after}`);
}

async function testDupCallGuard() {
  // 双击确认：未声明的新调用先拒；同内容 5 分钟内重发放行；超窗重新拒；已声明/树外直接放行。
  const { createDupCallGuard } = await import("../../lib/dup-call-guard.mjs");
  let now = 0;
  const relOf = (abs) => {
    const text = String(abs ?? "").replace(/\\/g, "/");
    if (text.endsWith("lib/other.mjs")) return "lib/other.mjs";
    if (text.endsWith("index.js")) return "index.js";
    return "";
  };
  const guard = createDupCallGuard({ workspaceRoot: "C:\\ws", relOf, now: () => now });
  const exec = {
    name: "write",
    arguments: { file_path: "C:\\ws\\plugin\\lib\\other.mjs", content: "const id = sessionIdOf(agent);\n" },
  };
  const first = guard(exec);
  check("dup-call：未声明的新调用先拒", typeof first === "string" && first.includes("等价用途警告"), first ?? "");
  now = 1000;
  const second = guard(exec);
  check("dup-call：同内容 5 分钟内重发放行", second === undefined, second ?? "");
  now = 1000 + 6 * 60 * 1000;
  const third = guard(exec);
  check("dup-call：超窗后重新拒", typeof third === "string", third ?? "");
  // 2026-12-08（G5）：票键是全文——**同一文件、不同内容**必须各自确认。
  // 旧实现用 32 位 djb2 指纹做键，改这段文本能撞出同一个键，于是第二段内容未经告警就放行。
  const otherBody = {
    name: "write",
    arguments: { file_path: "C:\\ws\\plugin\\lib\\other.mjs", content: "const ok = isMemoryDoc(root, target);\n" },
  };
  // 每次只调一次 guard：它是有状态的（第二次调用会消耗掉确认票），把调用写进 check 的
  // 说明参数里会悄悄改变被测状态。
  const otherFirst = guard(otherBody);
  check("dup-call：同文件不同内容要重新确认", typeof otherFirst === "string", String(otherFirst));
  const otherSecond = guard(otherBody);
  check("dup-call：那段内容再发一次才放行", otherSecond === undefined, String(otherSecond));
  const declared = guard({
    name: "write",
    arguments: { file_path: "C:\\ws\\plugin\\index.js", content: "const id = sessionIdOf(agent);\n" },
  });
  check("dup-call：已声明的文件直接放行", declared === undefined, declared ?? "");
  const outside = guard({
    name: "write",
    arguments: { file_path: "C:\\ws\\docs\\a.md", content: "const id = sessionIdOf(agent);\n" },
  });
  check("dup-call：插件树外不管", outside === undefined, outside ?? "");
  const existingGuard = createDupCallGuard({
    workspaceRoot: "C:\\ws",
    relOf: (abs) => (String(abs).replace(/\\/g, "/").endsWith("lib/existing.mjs") ? "lib/existing.mjs" : ""),
    now: () => now,
    read: () => "const id = sessionIdOf(agent);\n",
  });
  const existing = existingGuard({
    name: "write",
    arguments: { file_path: "C:\\ws\\plugin\\lib\\existing.mjs", content: "const id = sessionIdOf(agent);\n" },
  });
  check("dup-call：旧内容已有同调用不拦", existing === undefined, existing ?? "");
}

// 层一 pattern 守卫（2026-12-13）：pattern 里没有任何字面量、又没给显式 path——那就是「列全树」，
// 必然超宿主 100 条上限被截断，模型只拿到一份截断列表。判据：去掉 `*` `\` `/` 后没有 [A-Za-z0-9]。
async function testGlobGuard() {
  const made = createGuards({
    pluginDir: PLUGIN,
    workspaceRoot: PLUGIN,
    graphPath: join(PLUGIN, "..", "data", "memory", "graph.json"),
    usage: { stats: () => ({ hasTurn: false }) },
    review: null,
  });
  const guard = made.byName("glob-guard");
  const call = (args) => (typeof guard === "function" ? guard({ name: "glob", arguments: args }) : "（守卫未接线）");
  const blocked = (args) => typeof call(args) === "string" && call(args).includes("只有通配符");
  const passed = (args) => call(args) === undefined;
  check("glob 守卫：清单里有这一条", typeof guard === "function", typeof guard);
  check(
    "glob 守卫：拦 `**/*`（pattern 只有通配符且没给 path）",
    blocked({ pattern: "**/*" }),
    String(call({ pattern: "**/*" })),
  );
  check("glob 守卫：放行 **/*.test.md（有字面）", passed({ pattern: "**/*.test.md" }), String(call({ pattern: "**/*.test.md" })));
  check("glob 守卫：放行带 path 的 *（看这个目录）", passed({ pattern: "*", path: "src" }), String(call({ pattern: "*", path: "src" })));
  // 空串 path 等于没指定目录：不能拿它绕过判据（2026-12-13 收尾）。
  check(
    "glob 守卫：空串 path 不算显式（pattern 有通配符、path 为空串 → 仍拦）",
    blocked({ pattern: "*", path: "" }),
    String(call({ pattern: "*", path: "" })),
  );
  // 拦的完整集合与放行的完整集合：边界例子留在报告里，断言按表钉。
  const wildOnly = ["*", "**/*", "**/**", "*.*", "**/*.*", "**/**/*"];
  check(
    "glob 守卫：六种纯通配写法全拦（聚合）",
    wildOnly.every((pattern) => blocked({ pattern })),
    wildOnly.filter((pattern) => !blocked({ pattern })).join("、"),
  );
  const withLiteral = ["*.md", "**/*.md", "**/*.test.md", "src/**", "**/.env*", "**/test*", "**/*.{js,ts}", "**/记忆*", "**/*.文档"];
  check(
    "glob 守卫：九种带字面写法全放行（聚合）",
    withLiteral.every((pattern) => passed({ pattern })),
    withLiteral.filter((pattern) => !passed({ pattern })).join("、"),
  );
  check(
    "glob 守卫：arguments 是字符串也认得出",
    typeof guard === "function" && typeof guard({ name: "glob", arguments: JSON.stringify({ pattern: "**/*" }) }) === "string",
    String(typeof guard === "function" ? guard({ name: "glob", arguments: JSON.stringify({ pattern: "**/*" }) }) : "（守卫未接线）"),
  );
  check(
    "glob 守卫：别的工具不碰",
    typeof guard === "function" && guard({ name: "grep", arguments: { pattern: "**/*" } }) === undefined,
  );
}

async function testReloadGuardSettle() {
  // 2026-12-10：reload-guard 的票「只进不出」回归钉。policy 套件只断言「首拒 / 同键重发放行」，
  // 那时没有 settle——armed 之后没人再看一眼，所以「窗口内重发永远被拒、告警却教人重发」能全绿存活。
  const dir = mkdtempSync(join(tmpdir(), "reload-ticket-"));
  try {
    const patch = join(dir, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    mkdirSync(dirname(patch), { recursive: true });
    writeFileSync(patch, "# reload-marker: 0\n", "utf8");
    const baseline = join(dir, "no-baseline.json");
    const edit = (filePath) => ({
      name: "edit",
      agent: { id: "s-reload-ticket" },
      arguments: { file_path: filePath, old_string: "# reload-marker: 0\n", new_string: "# reload-marker: 1\n" },
    });
    const guardAt = (now) =>
      createReloadGuard({ baselinePath: baseline, patchPath: patch, currentTree: () => ({}), now: () => now });

    // ① 首拒 → 同键放行 → 成功 settle → 再发回到首拒 → 再发才放行。
    const g1 = guardAt(1000);
    check("重载票：首回要求再确认", typeof g1(edit(patch)) === "string");
    check("重载票：5 分钟内同键重发放行", g1(edit(patch)) === undefined);
    g1.settle(edit(patch), true);
    check("重载票：成功后票被删（再发重新首拒）", typeof g1(edit(patch)) === "string");
    check("重载票：删票后的第二次仍放行", g1(edit(patch)) === undefined);

    // ② 放行后 ok=false → 退回 pending：窗口内重发不再确认（与 pwsh 删除确认同语义）。
    const g2 = guardAt(2000);
    check("重载票：失败用例首回要求确认", typeof g2(edit(patch)) === "string");
    check("重载票：失败用例重发放行", g2(edit(patch)) === undefined);
    g2.settle(edit(patch), false);
    check("重载票：失败不清票（退回 pending，重发直接放行）", g2(edit(patch)) === undefined);

    // ③ 同一文件 `/` 与 `\` 两种写法共用一张票：键与 manualPatch 的等值判据同一份归一（pathKey）。
    const g3 = guardAt(3000);
    const slash = patch.replace(/\\/g, "/");
    check("重载票：正斜杠写法首回要求确认", typeof g3(edit(slash)) === "string");
    check("重载票：反斜杠写法沿用同一张票（放行）", g3(edit(patch)) === undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testSettleWiring() {
  // 2026-12-10（审计「settle 接线零测试」）：删除确认的票由 index.js 的 tools/post-execute
  // 交给 organs/guards.mjs 的 settleExec 结算。守卫自己的 settle 在 protection 套件里测过；
  // 这里钉的是**接线**——把 index.js 那句 settleExec 删掉，下面两条结论都会红。
  // 票有三个相位（pending → armed → 删/退回 pending），只看一次调用分不出「删了」和「还 armed」：
  //   armed 时同键**两次都拒**；被 settle 删票后才是「先拒一次、第二次放行」。
  const root = freshRoot("settle-wiring");
  try {
    const agent = { session: { id: "s-settle-wiring" } };
    const h = makeHarness(root, agent);
    // 先过一次召回门：ps 是写类工具，没检索时 recall-gate 会在 pwsh-guard 放行之后自己拒。
    await h.call("memory_search", { query: "settle 接线测试" }, { agent });
    const accept = async () => ({ kind: "accept" });
    const post = (exec, isError) => h.fire("tools/post-execute", exec, { isError }, accept);

    // 成功路径：settle 删票 → 同命令再来按「首次」重新警告，窗口内重发的第二次仍放行。
    const okExec = { name: "ps", arguments: { command: "Remove-Item .\\settle-ok -Recurse" }, agent };
    const okFirst = h.guard(okExec);
    check("settle 接线：首次删除被警告", typeof okFirst === "string" && okFirst.includes("本次未执行"), String(okFirst));
    check("settle 接线：原样重发放行（票已 armed）", h.guard(okExec) === undefined);
    await post(okExec, false);
    check("settle 接线：动作成功后同命令重新警告（票被删）", typeof h.guard(okExec) === "string");
    check("settle 接线：删票后的第二次仍放行（票真的删了，不是还挂在 armed）", h.guard(okExec) === undefined);

    // 失败路径：明确失败（isError）不清票，退回 pending → 原窗口内重发直接放行、不再警告。
    const failExec = { name: "ps", arguments: { command: "Remove-Item .\\settle-fail -Force" }, agent };
    check("settle 接线：失败用例首次被警告", typeof h.guard(failExec) === "string");
    check("settle 接线：失败用例重发放行（票已 armed）", h.guard(failExec) === undefined);
    await post(failExec, true);
    check("settle 接线：失败不清票（退回 pending，窗口内重发直接放行）", h.guard(failExec) === undefined);

    // 手改 patch 的票同一条接线（2026-12-10）：reload-guard 此前只有 confirmed、没有 settle，
    // 也不在 settleExec 名单里——放行一次就把票挂在 armed，窗口内重发全被拒，而告警还在教人重发。
    // 用「再发是否还要求确认」判相位：armed 与 pending 的告警文字相同，只有放行/放行后的相位分得开。
    const patch = join(root, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    mkdirSync(dirname(patch), { recursive: true });
    writeFileSync(patch, "# reload-marker: 0\n", "utf8");
    const editExec = {
      name: "edit",
      arguments: { file_path: patch, old_string: "# reload-marker: 0\n", new_string: "# reload-marker: 1\n" },
      agent,
    };
    const confirmText = "5 分钟内把这条再发一次";
    const asksConfirm = (reason) => typeof reason === "string" && reason.includes(confirmText);

    const patchFirst = h.guard(editExec);
    check("settle 接线：手改 patch 首回要求确认", asksConfirm(patchFirst), String(patchFirst));
    const patchArmed = h.guard(editExec);
    check("settle 接线：手改 patch 重发放行（票已 armed）", !asksConfirm(patchArmed), String(patchArmed));
    await post(editExec, false);
    const patchAfterOk = h.guard(editExec);
    check("settle 接线：手改 patch 成功后票被删（再发重新要求确认）", asksConfirm(patchAfterOk), String(patchAfterOk));
    const patchAfterOk2 = h.guard(editExec);
    check("settle 接线：手改 patch 删票后的第二次仍放行", !asksConfirm(patchAfterOk2), String(patchAfterOk2));
    await post(editExec, true);
    const patchAfterFail = h.guard(editExec);
    check(
      "settle 接线：手改 patch 失败不清票（退回 pending，重发不再要求确认）",
      !asksConfirm(patchAfterFail),
      String(patchAfterFail),
    );

    // 变异守卫同一条接线（2026-12-10）：首次警告、重发放行、settleExec 结算删票/退回 pending。
    // 判相位同上面：armed 时同键两次都警告；被 settle 删票后才是「先警告一次、第二次放行」。
    const mutationExec = {
      name: "ps",
      arguments: { command: "node tests/mutate-check.mjs --all" },
      agent,
    };
    const asksMutationConfirm = (reason) => typeof reason === "string" && reason.includes("变异被拦了一次");

    const mutationFirst = h.guard(mutationExec);
    check("settle 接线：手跑变异首回要求确认", asksMutationConfirm(mutationFirst), String(mutationFirst));
    const mutationArmed = h.guard(mutationExec);
    check(
      "settle 接线：手跑变异重发放行（票已 armed）",
      !asksMutationConfirm(mutationArmed),
      String(mutationArmed),
    );
    await post(mutationExec, false);
    const mutationAfterOk = h.guard(mutationExec);
    check(
      "settle 接线：手跑变异成功后票被删（再发重新要求确认）",
      asksMutationConfirm(mutationAfterOk),
      String(mutationAfterOk),
    );
    const mutationAfterOk2 = h.guard(mutationExec);
    check(
      "settle 接线：手跑变异删票后的第二次仍放行",
      !asksMutationConfirm(mutationAfterOk2),
      String(mutationAfterOk2),
    );
    await post(mutationExec, true);
    const mutationAfterFail = h.guard(mutationExec);
    check(
      "settle 接线：手跑变异失败不清票（退回 pending，重发不再要求确认）",
      !asksMutationConfirm(mutationAfterFail),
      String(mutationAfterFail),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}


export const blocks = [
  {
    name: "G-IsUnder",
    asserts: [
      "isUnder：子路径在内",
      "isUnder：前缀相同的兄弟不在内",
      "isUnder：根自身算在内",
      "isUnder：空基准一律不在内",
      "isUnder：大小写不敏感",
      "isUnder：分隔符混写等价",
    ],
    run: async () => {
      await prologue();
      await testIsUnder();
    },
  },
  {
    name: "G-WriteGuardWorkspaceRoot",
    asserts: [
      "write 守卫：相对路径按宿主给的工作目录解析",
      "write 守卫：相对读 → 绝对写在同一个基准下（M-5 同源）",
      "write 守卫：工作区根惰性取（两次调用各按当时的服务值）",
    ],
    run: async () => {
      await prologue();
      await testWriteGuardWorkspaceRoot();
    },
  },
  {
    name: "G-DocsBackupPaths",
    asserts: [
      "docs-backup：plain 拼写判为文档",
      "别的项目的 md 不是文档路径",
      "docs-backup：\\\\\\\\?\\\\ 拼写同样判为文档",
      "docs-backup：两个谓词对同一文件同答案",
      "resolveTarget：无基准的相对路径返回 null",
      "resolveTarget：给了基准才解析",
    ],
    run: async () => {
      await prologue();
      await testDocsBackupPaths();
    },
  },
  {
    name: "G-ChangelogBlankLines",
    asserts: [
      "变更记录插行不再净增空行",
    ],
    run: async () => {
      await prologue();
      await testChangelogBlankLines();
    },
  },
  {
    name: "G-SkipAccounting",
    asserts: [
      "跳过不增加通过数",
    ],
    run: async () => {
      await prologue();
      await testSkipAccounting();
    },
  },
  {
    name: "G-LocaleVersion",
    asserts: [
      "locale zh.json 的版本与 package.json 一致",
      "locale en.json 的版本与 package.json 一致",
    ],
    run: async () => {
      await prologue();
      await testLocaleVersion();
    },
  },
  {
    name: "G-BackupCoverage",
    asserts: [
      "根目录代码文件都登记进备份列表",
      "备份列表里没有已删掉的文件",
      "插件根的状态点文件都登记在 immunity/state",
    ],
    run: async () => {
      await prologue();
      await testBackupCoverage();
    },
  },
  {
    name: "G-PackCoverage",
    asserts: [
      "包清单覆盖入口的 import 闭包",
      "包清单覆盖声明过的资源文件",
    ],
    run: async () => {
      await prologue();
      await testPackCoverage();
    },
  },
  {
    name: "G-SingleImplementations",
    asserts: [
      "localStamp 只有一份实现",
      "diary.mjs 使用共享 localStamp",
      "lib/backup.mjs 使用共享 localStamp",
      "套件名单只从 tests/suite-names.mjs 取",
      "总预算别名只在 lib/inject-read.mjs 解析",
      "守卫状态文件名不写字面量",
      "LOADED_AT 在 apply 内取",
    ],
    run: async () => {
      await prologue();
      await testSingleImplementations();
    },
  },
  {
    name: "G-ToolFace",
    asserts: [
      "工具面清单名字唯一",
      "工具面清单里的每条都有 tools/*.mjs 实现",
      "tools/*.mjs 里每个工具都在工具面清单里",
      "工具面：维护工具只在 maintenance 时进注册名单",
    ],
    run: async () => {
      await prologue();
      await testToolFace();
    },
  },
  {
    name: "G-GuardFace",
    asserts: [
      "守卫清单名字唯一",
      "变异守卫排在召回门与 pwsh 守卫之后",
      "守卫清单的文件都在盘上",
      "盘上的守卫文件都进了清单",
      "createGuards 按清单创建",
      "byName 取得到 write-guard",
      "守卫依赖缺失在构造期抛",
      "集合与检查器都有生产读者",
    ],
    run: async () => {
      await prologue();
      await testGuardFace();
    },
  },
  {
    name: "G-GuardDepsProbe",
    asserts: [
      "守卫构造只读 needs（双向）",
    ],
    run: async () => {
      await prologue();
      await testGuardDepsProbe();
    },
  },
  {
    name: "G-GuardHostRootMatrix",
    asserts: [
      "宿主 cwd = 插件树：备份守卫仍按同一基准解析",
    ],
    run: async () => {
      await prologue();
      await testGuardHostRootMatrix();
    },
  },
  {
    name: "G-WorkspaceRootFailClosed",
    asserts: [
      "工作区根：服务缺失时状态行报原因",
      "工作区根：不再出现「路径基准」",
      "工作区根：不再打印推断出来的树",
      "工作区根：守卫拒相对写（原因/修法/未执行 三要素）",
      "工作区根：守卫拒相对 edit（三要素）",
      "工作区根：服务在时状态行不报警",
      "工作区根：get 为空时状态行报不可用（不退回 defaultDirectory）",
    ],
    run: async () => {
      await prologue();
      await testWorkspaceRootFailClosed();
    },
  },
  {
    name: "G-WorkspaceRootSessionDir",
    asserts: [
      "工作区根：相对 file_path 按会话目录（get）解析，不按 defaultDirectory",
      "workspaceRootProvider 把 execution 传给 source",
    ],
    run: async () => {
      await prologue();
      await testWorkspaceRootSessionDir();
    },
  },
  {
    name: "G-ActiveClash",
    asserts: [
      "M-12 ledger 导出 activeClash",
      "M-12 activeClash 排除区定义、只认 active",
      "M-12 activeClash 找得到同键活记忆",
    ],
    run: async () => {
      await prologue();
      await testActiveClash();
    },
  },
  {
    name: "G-RestoreAfterAreaCreate",
    asserts: [
      "M-12 建区后同名记忆仍可还原（区定义不算冲突）",
    ],
    run: async () => {
      await prologue();
      await testRestoreAfterAreaCreate();
    },
  },
  {
    name: "G-DupCallGuard",
    asserts: [
      "dup-call：未声明的新调用先拒",
      "dup-call：同内容 5 分钟内重发放行",
      "dup-call：超窗后重新拒",
      "dup-call：同文件不同内容要重新确认",
      "dup-call：那段内容再发一次才放行",
      "dup-call：已声明的文件直接放行",
      "dup-call：插件树外不管",
      "dup-call：旧内容已有同调用不拦",
    ],
    run: async () => {
      await prologue();
      await testDupCallGuard();
    },
  },
  {
    name: "G-GlobGuard",
    asserts: [
      "glob 守卫：清单里有这一条",
      "glob 守卫：拦 `**/*`（pattern 只有通配符且没给 path）",
      "glob 守卫：放行 **/*.test.md（有字面）",
      "glob 守卫：放行带 path 的 *（看这个目录）",
      "glob 守卫：空串 path 不算显式（pattern 有通配符、path 为空串 → 仍拦）",
      "glob 守卫：六种纯通配写法全拦（聚合）",
      "glob 守卫：九种带字面写法全放行（聚合）",
      "glob 守卫：arguments 是字符串也认得出",
      "glob 守卫：别的工具不碰",
    ],
    run: async () => {
      await prologue();
      await testGlobGuard();
    },
  },
  {
    name: "G-NumberSources",
    asserts: [
      "限额不在入口写死",
      "注入预算只在 limits 一份",
      "限额与预算的值就是契约",
    ],
    run: async () => {
      await prologue();
      await testNumberSources();
    },
  },
  {
    name: "G-PathSources",
    asserts: [
      "patch 名只在 lib/paths.mjs",
      "入口文件都在备份清单里",
    ],
    run: async () => {
      await prologue();
      await testPathSources();
    },
  },
  {
    name: "G-StatusSource",
    asserts: [
      "状态定义只在 lib/node-tables.mjs",
      "状态表三态齐全",
    ],
    run: async () => {
      await prologue();
      await testStatusSource();
    },
  },
  {
    name: "G-PathForms",
    asserts: [
      "guard-args：pathArg 认 file_path 与 path",
      "文档策略认绝对写法",
      "文档策略认工作区相对写法",
      "文档策略认大写写法",
      "文档策略不误伤非文档",
      "文档策略认 path 形态（与 file_path 同一读取面）",
      "::$DATA 与文件本身同键（D-3）",
      "变更记录守卫认工作区相对路径",
      "文档备份认工作区相对路径",
    ],
    run: async () => {
      await prologue();
      await testPathForms();
    },
  },
  {
    name: "G-MigrateOrder",
    asserts: [
      "migrate 跑通",
      "migrate：复活过的节点不被取代标记吃掉",
      "migrate 同 key 场景跑通",
      "migrate：status 恢复同 key 不会造出双 active",
      "migrate：现场库拒绝 --apply",
      "migrate：拒绝时点明已退役",
      "migrate：拒绝时没写图",
      "migrate dry-run：坏图 exit 1",
      "migrate dry-run：点出不变量问题",
      "migrate dry-run：不写文件",
    ],
    run: async () => {
      await prologue();
      await testMigrateOrder();
    },
  },
  {
    name: "G-ToolIsolation",
    asserts: [
      "tools/ 至少有一个域文件",
      "工具域不持有索引（聚合）",
    ],
    run: async () => {
      await prologue();
      await testToolIsolation();
    },
  },
  {
    name: "G-arch-imports",
    asserts: [
      "工具不 import index（聚合）",
      "工具 import index 的规则能抓住注入（合成）",
      "index 不 import node:fs",
      "index 不判断节点领域字段",
      "器官 areas.mjs 不 import 其它器官",
      "器官 diary-write.mjs 不 import 其它器官",
      "器官 diary.mjs 不 import 其它器官",
      "器官 grep-summary.mjs 不 import 其它器官",
      "器官 guards.mjs 不 import 其它器官",
      "器官 injection.mjs 不 import 其它器官",
      "器官 ledger.mjs 不 import 其它器官",
      "器官 load-state.mjs 不 import 其它器官",
      "器官 reload-monitor.mjs 不 import 其它器官",
      "器官 review-requests.mjs 不 import 其它器官",
      "器官 turn-kind.mjs 不 import 其它器官",
      "器官 usage.mjs 不 import 其它器官",
      "器官只导出 create*（聚合）",
      "域只导出 create*（聚合）",
      "lib 不上行（聚合）",
      "边界层不 import 器官或 index（聚合）",
      "边界层守卫能认出坏 import",
      "文件名不含禁用词",
      "工具不 import 器官（聚合）",
      "lib 无模块级可变状态（聚合）",
      "import 环为 0（R5）",
    ],
    run: async () => {
      await prologue();
      await block_G_arch_imports();
    },
  },
  {
    name: "G-backup-cover",
    asserts: [
      "备份覆盖全部代码文件（聚合）",
      "快照批次 rename 后按名字落地（合成 backupsDir）",
    ],
    run: async () => {
      await prologue();
      await block_G_backup_cover();
    },
  },
  {
    name: "G-arch-layers",
    asserts: [
      "gated 覆盖所有层目录",
      "层 import 白名单矩阵：允许与拒绝各覆盖",
      "每层的 import 都在白名单内",
      "工厂名与文件同词干",
      "工厂名规则能认出不同词干",
      "层目录清单只有 layers.mjs 一份",
      "模块名是 kebab-case",
      "命名规则能认出驼峰",
      "宿主对象只在 index/wire",
      "宿主访问规则能认出越界",
      "index 不持模块级可变状态",
      "index 状态规则能认出 Map 与空数组/对象",
      "架构引用的断言都存在",
      "变更记录有主表结束标记",
      "主表标记在附录之前",
      "主表行都在标记之前",
      "变更记录按日期不减",
      "变更记录表格没粘行",
      "变更记录日期都是真实日历日",
      "变更记录粘行会被认出",
      "变更记录正常行不误报",
      "变更记录无附录时标记判据不误报",
      "变更记录标记在附录之后仍判 false",
      "重复版本（无空格形态）被拒",
      "附录里的日期行先被 late 规则拒",
      "变更记录拒非法日历日",
      "变更记录插入拒非法日历日",
      "变更记录拒绝新增日期行",
      "变更记录改字放行",
      "变更记录整篇覆写被拒",
      "变更记录守卫不碰别的文档",
      "各层目录都有文件（聚合）",
      "空层或缺目录会被点出",
    ],
    run: async () => {
      await prologue();
      await block_G_arch_layers();
    },
  },
  {
    name: "G-bidi",
    asserts: [
      "层目录双射：盘上代码目录都登记在 LAYERS（no-decl）",
      "层目录双射：LAYERS 的目录都在盘上（no-live）",
      "层目录双射：新目录未登记 → no-decl（自检）",
      "层目录双射：登记目录缺失 → no-live（自检）",
      "层目录双射：合法树两侧都 0（自检）",
      "套件名双射：磁盘套件文件都登记在 SUITE_NAMES（no-decl）",
      "套件名双射：SUITE_NAMES 都有磁盘文件（no-live）",
      "套件名双射：新文件未登记 → no-decl（自检）",
      "套件名双射：登记名缺失 → no-live（自检）",
      "套件名双射：合法树两侧都 0（自检）",
      "spawn-read：没有过期条目（no-consumer）",
      "spawn-read：spawn 目标都在盘上（no-live）",
      "spawn-read：by 不再 spawn → stale（自检）",
      "spawn-read：spawn 目标不在盘上 → no-live（自检）",
      "spawn-read：读目标不在盘上但有读点 → 不算过期（区分）",
      "spawn-read：合法条目放行（自检）",
    ],
    run: async () => {
      await prologue();
      block_G_bidi();
    },
  },
  {
    name: "G-CodeFreshness",
    asserts: [
      "代码比实例新时报未重载",
      "未重载提示给出重载办法",
      "未重载提示不点名旧入口",
      "代码比实例旧时不报",
      "能读到代码树的最新 mtime",
      "实例新鲜：容差内的更新不算旧",
      "实例新鲜：超过容差算旧",
      "实例新鲜：loadedAt 缺失时保守算旧",
      "版本不同但文件没变：不告警",
      "版本不同且文件更新：告警并带上两个版本",
      "版本相同且文件更新：普通告警",
      "CLI 文件不算运行时",
      "闭包外的新文件不报未重载",
      "闭包内的文件新了会报未重载",
      "版本日志：取最新带版本的行",
      "版本日志：旧格式行不算版本",
      "版本日志：旧格式行的日期不计入最新日期",
      "变更记录新行不写开放项/决定（去 待办/评审）",
      "文档改动前会留旧版",
      "同一秒的两次改动各留一版",
      "文档版本每文件保留 10 份",
      "同秒多版按数字后缀保留最新的 10 个",
      "非文档与新建不备份",
      "别的项目的 md 不在保护范围",
    ],
    run: async () => {
      await prologue();
      await testCodeFreshness();
    },
  },
  {
    name: "G-DocSync",
    asserts: [
      "文档漂移时 sync-docs 报出漂移",
      "现场手册与代码一致",
    ],
    run: async () => {
      await prologue();
      await testDocSync();
    },
  },
  {
    name: "G-DocSyncReadFaults",
    asserts: [
      "tools 文件读不到时 plan 不抛、折成 ok:false 并点名文件",
      "文档读不到时 plan 不抛、折成 ok:false 点明文档",
      "非 UTF-8 tools 文件：doc-check exit 2 点名该文件且无栈",
      "文档坏编码：doc-check exit 2 话术且无栈",
      "文档坏编码：写模式 exit 2 话术且无栈",
      "文档读不到时写模式不落任何文件",
    ],
    run: async () => {
      await prologue();
      await testDocSyncReadFaults();
    },
  },
  {
    name: "G-DocMapWarn",
    asserts: [
      "加载只报漂移与地图缺口，不自动补全",
      "加载不写文档",
      "加载不补 file-map",
      "autofillPlan 算出补全而不写盘",
      "autofillPlan 会删掉已不存在的条目",
      "坏 file-map：plan 不抛穿且报出文件名",
      "坏 file-map：autofillPlan 不抛穿且报出文件名",
      "工具名只认 defineTool 首参",
      "版本标记丢失报缺自动区（不静默跳过）",
      "dataRoot 决定区表数据根（不再从 docPath 推）",
      "区表算不出时不静默（C-11）",
      "sync-docs CLI 重写自动区",
      "sync-docs 把副本的地图写在副本旁边",
      "sync-docs 改副本不动现场文件地图",
      "sync-docs 改副本不覆盖现场的手册 .bak",
      "sync-docs 把副本的备份留在副本旁",
      "显式 --file-map 生效",
      "文件地图角色过期时 --check 报可刷新",
    ],
    run: async () => {
      await prologue();
      await testDocMapWarn();
    },
  },
  {
    name: "G-DocPathConfig",
    asserts: [
      "空串 docPath 报配置错误（不是「未设置」）",
      "省略 docPath → 用默认、不报配置错误",
      "相对 docPath 以记忆系统根为基准（不按 cwd）",
      "docPath 指向不存在：状态行可见告警（不静默关校验）",
    ],
    run: async () => {
      await prologue();
      await testDocPathConfig();
    },
  },
  {
    name: "G-CodeOverviewCoverage",
    asserts: [
      "代码全览覆盖全部源文件",
      "代码全览写出全览文件",
      "全览仍完整",
      "全览不含状态点文件",
    ],
    run: async () => {
      await prologue();
      await testCodeOverviewCoverage();
    },
  },
  {
    name: "G-CoversGap",
    asserts: [
      "源文件都有 suite 或豁免（covers-gap --strict）",
    ],
    run: async () => {
      await prologue();
      await testCoversGap();
    },
  },
  {
    name: "G-TextIoBoundary",
    asserts: [
      "node:fs 导入在白名单内",
    ],
    run: async () => {
      await prologue();
      await testTextIoBoundary();
    },
  },
  {
    name: "G-TextIoCodec",
    asserts: [
      "文本解码：合法 UTF-8 原样返回",
      "文本解码：BOM 被剥掉",
      "文本解码：GBK 字节被拒",
      "文本解码：UTF-16 被点名（含无 BOM）",
      "文本编码：孤立代理项被拒",
      "appendText 追加 UTF-8",
      "appendText 拒绝孤立代理项",
    ],
    run: async () => {
      await prologue();
      await testTextIoCodec();
    },
  },
  {
    name: "G-AreaTable",
    asserts: [
      "区表：recallable 由节点字段决定",
      "区表：可召回区名归一后进表",
      "区表：归档的 areaDef 不进表",
      "区表：同名 active 定义被报出来",
      "关键词并列时不自动定区",
      "区域表：非数组 nodes 给明确错误",
    ],
    run: async () => {
      await prologue();
      await testAreaTable();
    },
  },
  {
    name: "G-DiaryStdin",
    asserts: [
      "diary add --body - 读 stdin（标题与正文都在）",
    ],
    run: async () => {
      await prologue();
      await testDiaryStdin();
    },
  },
  {
    name: "G-BackupSelftest",
    asserts: [
      "backup-selftest 全绿",
    ],
    run: async () => {
      await prologue();
      await testBackupSelftest();
    },
  },
  {
    name: "G-SnapshotCliRoot",
    asserts: [
      "快照 CLI 按 --root 拍树",
      "快照 CLI 的 marker 落在 --root 下",
      "快照 CLI 重复参数 exit 2，两处都不建（M-11）",
      "快照 CLI 拼错参数 exit 2（M-11）",
    ],
    run: async () => {
      await prologue();
      await testSnapshotCliRoot();
    },
  },
  {
    name: "G-InjectionBudget",
    asserts: [
      "注入预算内且未截断",
    ],
    run: async () => {
      await prologue();
      await testInjectionBudget();
    },
  },
  {
    name: "G-InjectionReport",
    asserts: [
      "体检：每条源带实际读取的绝对路径",
      "体检：畸形配置结构化报 configError 且非 0",
    ],
    run: async () => {
      await prologue();
      await testInjectionReport();
    },
  },
  {
    name: "G-MutationPreflight",
    asserts: [
      "批次缺变异表时判不了（exit 2）",
      "缺变异表时说明原因，而不是静默全量",
      "手跑全表必须显式 --all（无参数 exit 2）",
      "变异锚点与判定器都还在（--check）",
    ],
    run: async () => {
      await prologue();
      await testMutationPreflight();
    },
  },
  {
    name: "G-ReloadGuardSettle",
    asserts: [
      "重载票：首回要求再确认",
      "重载票：5 分钟内同键重发放行",
      "重载票：成功后票被删（再发重新首拒）",
      "重载票：删票后的第二次仍放行",
      "重载票：失败用例首回要求确认",
      "重载票：失败用例重发放行",
      "重载票：失败不清票（退回 pending，重发直接放行）",
      "重载票：正斜杠写法首回要求确认",
      "重载票：反斜杠写法沿用同一张票（放行）",
    ],
    run: async () => {
      await prologue();
      await testReloadGuardSettle();
    },
  },
  {
    name: "G-SettleWiring",
    asserts: [
      "settle 接线：首次删除被警告",
      "settle 接线：原样重发放行（票已 armed）",
      "settle 接线：动作成功后同命令重新警告（票被删）",
      "settle 接线：删票后的第二次仍放行（票真的删了，不是还挂在 armed）",
      "settle 接线：失败用例首次被警告",
      "settle 接线：失败用例重发放行（票已 armed）",
      "settle 接线：失败不清票（退回 pending，窗口内重发直接放行）",
      "settle 接线：手改 patch 首回要求确认",
      "settle 接线：手改 patch 重发放行（票已 armed）",
      "settle 接线：手改 patch 成功后票被删（再发重新要求确认）",
      "settle 接线：手改 patch 删票后的第二次仍放行",
      "settle 接线：手改 patch 失败不清票（退回 pending，重发不再要求确认）",
      "settle 接线：手跑变异首回要求确认",
      "settle 接线：手跑变异重发放行（票已 armed）",
      "settle 接线：手跑变异成功后票被删（再发重新要求确认）",
      "settle 接线：手跑变异删票后的第二次仍放行",
      "settle 接线：手跑变异失败不清票（退回 pending，重发不再要求确认）",
    ],
    run: async () => {
      await prologue();
      await testSettleWiring();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
