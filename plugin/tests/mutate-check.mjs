// 变异检查：把新规则各自破坏掉，跑 selftest，**指定的那条断言**必须变红。
// 只看 exit≠0 不算捕获（2026-11-14 修）：语法错、harness 崩、别的断言红，都会让退出码非零。
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SUITES } from "./suite-list.mjs";
import { affectedMutations, affectedSuites, buildGraph, buildTestGraph, computeAffected, invalidMutationTargets, latestBatch, parseMutationTable, selectMutations, tableCheck, tableDiff } from "../lib/affected.mjs";
import { mutationSummary, splitCoverage } from "../lib/mutation-summary.mjs";
import { BASELINE_FILE, clearMutationLock, readBaseline, setMutationLock, STATE_FILES } from "../immunity/state.mjs";
import { captureEntrySurface, hashSurface } from "../lib/entry-surface.mjs";
import { FULL, decide } from "../lib/verify/plan.mjs";
import { catalog } from "../lib/verify/catalog.mjs";
import { mutationExitCode } from "../lib/verify/refuse.mjs";
import { judgeAlive, judgeCanary, judgeCapture, shouldStop } from "../lib/verify/judge.mjs";
import { duplicateMutationIds } from "../lib/verify/expects.mjs";
import { defaultJobs, runPool } from "../lib/verify/pool.mjs";
import { chooseBaseline } from "../lib/verify/baseline.mjs";
import { MUTATION_TIMEOUT_MS, VERIFY_TIMEOUT_MS, timedOut } from "../lib/verify/timeouts.mjs";
import { stableTreeHash } from "../lib/change-set.mjs";
import { writeTextAtomic } from "../lib/atomic.mjs";
import { readText } from "../lib/text-io.mjs";
import { canarySha } from "../lib/state-read.mjs";
import { blockFor } from "../lib/block-map.mjs";
import { CANARIES } from "./verify/canaries.mjs";

const SRC = dirname(fileURLToPath(import.meta.url)); // plugin/tests
const PLUGIN = join(SRC, "..");
// 自检代码哈希（2026-11-22）：金丝雀表被改动而 manifest 没更新时，只警告、不失败。
{
  let manifest = null;
  try {
    manifest = JSON.parse(readFileSync(join(PLUGIN, "tests", "self-check.json"), "utf8"));
  } catch {
    manifest = null;
  }
  let actual = null;
  try {
    // 哈希口径在 lib/state-read.mjs 的 canarySha（tables.mjs 写 self-check.json 也调它）。
    actual = canarySha(join(SRC, "verify", "canaries.mjs"));
  } catch {
    actual = null;
  }
  if (manifest === null || actual === null) {
    console.log("⚠ 自检代码警告：tests/self-check.json 或 tests/verify/canaries.mjs 缺失/损坏，金丝雀表没被哈希钉住");
  } else if (manifest.sha256 !== actual || Number(manifest.canaries) !== CANARIES.length) {
    console.log("⚠ 自检代码警告：tests/verify/canaries.mjs 与 tests/self-check.json 不一致（改过金丝雀请复核后更新 sha256）");
  }
}

// 金丝雀表在 tests/verify/canaries.mjs（哈希钉在 tests/self-check.json）。
// 变异目录在 _AI协作区\tmp：tests → plugin → 记忆系统 → _AI协作区
const BASE = join(PLUGIN, "..", "..", "tmp", "mut2");
const NODE = process.execPath;
// 选择性变异：--changed=lib/a.mjs,organs/b.mjs；--since=<快照目录> 给旧版本。
// 没给 --changed 就跑全量（默认）。
const changedArg = process.argv.find((arg) => arg.startsWith("--changed="));
// 全量是异常路径：原因"不可判定"那一类必须显式承认，否则退出（警告会被日志吞掉）。
const allowFullArg = process.argv.find((arg) => arg.startsWith("--allow-full="));
const sinceArg = process.argv.find((arg) => arg.startsWith("--since="));
// 全表要显式 --all：日常只经 gate（它自己决定跑哪块）；--check 只核锚点，不算跑变异。
const allFlag = process.argv.includes("--all");
if (changedArg === undefined && !allFlag && !process.argv.includes("--check")) {
  console.error("!! 不传 --changed 等于全表：日常请跑 node gate.mjs；要全表请显式 --all。");
  process.exit(2);
}
const reportArg = process.argv.find((arg) => arg.startsWith("--report="));
// 变异飞行锁（2026-12-02）：变异在跑时改源码会让这一轮作废，白等几分钟。开跑即置锁，
// 退出即清（含异常退出）；--check 只核锚点、秒级，不置锁。读端在 lib/write-guard.mjs。
if (!process.argv.includes("--check")) {
  setMutationLock(PLUGIN);
  process.on("exit", () => clearMutationLock(PLUGIN));
}
// --resume=<report>（2026-11-23）：同树、同选择集，只跑 ran!==true 的条目，并集重判。
const resumeArg = process.argv.find((arg) => arg.startsWith("--resume="));
const baselineArg = process.argv.find((arg) => arg.startsWith("--baseline="));
// 块内并行：默认 4 路。块不缩小，只是同时跑几条。
const jobsArg = process.argv.find((arg) => arg.startsWith("--jobs="));
const JOBS = Math.max(1, Number(jobsArg === undefined ? String(defaultJobs(availableParallelism())) : jobsArg.slice("--jobs=".length)) || 4);
// --fail-fast：第一条没被捕获就停（gate 用）；手工跑不带，全量跑完。
const failFast = process.argv.includes("--fail-fast");
// 默认只回显失败与汇总；--verbose 才逐条打印（318 条全绿时那一屏没人看，2026-11-22 用户提）。
const verbose = process.argv.includes("--verbose");
const CHANGED =
  changedArg === undefined
    ? null
    : changedArg
        .slice("--changed=".length)
        .split(",")
        .map((file) => file.trim())
        .filter((file) => file.length > 0);
const sinceDir = () => (sinceArg === undefined ? latestBatch(PLUGIN) : sinceArg.slice("--since=".length));


const MUTATIONS = [
  {"name":"M690 删掉 throw 形状","file":"lib/decl-scan.mjs","old":"  { shape: \"throw\", re: /\\bthrow\\s+/g },","neu":"  // throw 形状被删","expect":"失败路径：模板字符串消息的 throw 被看见"},
  {"name":"M691 绕过 sanitize 扫原文","file":"lib/decl-scan.mjs","old":"  const code = sanitize(source);","neu":"  const code = source;","expect":"失败路径：模板字符串文本不计"},
  {"name":"M692 关掉 drifted 配对","file":"lib/decl-scan.mjs","old":"    for (let index = 0; index < pairs; index += 1) {","neu":"    for (let index = 0; index < 0; index += 1) {","expect":"失败路径：改一行 → 一条 drifted（旧/新 key）"},
  {"name":"M693 不抛重复 key 错","file":"lib/decl-scan.mjs","old":"      assert(!Object.prototype.hasOwnProperty.call(merged, key), `登记 key 重复：${key}（${origin.get(key)} 与 ${source.file}）`);","neu":"      assert(true, `登记 key 重复：${key}（${origin.get(key)} 与 ${source.file}）`);","expect":"失败路径：同 key 写进两个来源 → 抛错"},
  {"name":"M1 取代不标旧版本","file":"organs/ledger.mjs","old":"        if (target !== undefined && target.status === ACTIVE) {\n          target.status = SUPERSEDED;\n          dropKeyPointer(target);\n        }","neu":"        if (target !== undefined) {\n          target.status = ACTIVE;\n        }","expect":"取代写在 write 里生效：旧版本 superseded"},
  {"name":"M2 byKey 不跟取代走","file":"organs/ledger.mjs","old":"      nodes.set(node.id, node);\n      if (node.status === ACTIVE && !isAreaNode(node)) {\n        const index = keyIndex(node.scope, node.key);\n        if (index !== \"\") {\n          const holder = nodes.get(byKey.get(index));\n          // 不变量：同一 key 只能有一个 active 节点。工具路径有 intake 前置查重，但 migrate / CLI\n          // 可以直接发 write——在器官这里拒绝，否则 byKey 静默指向后一条，旧条目变成「活着但没索引」。\n          // 例外：本节点显式 replaces 这个 holder 时放行——那是合法的替换声明（标记没生效时由测试抓，\n          // 不把「声明要取代」误判成重复写）。\n          if (holder !== undefined && holder.id !== node.id && holder.status === ACTIVE && node.replaces !== holder.id) {\n            throw new Error(\n              `key 冲突：${index} 已有 active 节点 ${holder.id}；要替换它请走 supersedes，或先改掉另一条`,\n            );\n          }\n          byKey.set(index, node.id);\n        }\n      }\n      return op;","neu":"      nodes.set(node.id, node);\n      return op;","expect":"写入后立刻能按 key 查到（不靠重载）"},
  {"name":"M3 broken 不归档","file":"organs/ledger.mjs","old":"      if (verdict !== \"held\") {\n        dropKeyPointer(node);\n        node.status = ARCHIVED;\n      }","neu":"      if (verdict === \"held\") {\n        dropKeyPointer(node);\n        node.status = ARCHIVED;\n      }","expect":"broken 的教训直接归档"},
  {"name":"M4 计数不累加","file":"organs/ledger.mjs","old":"    node.stats[field] += 1;","neu":"    node.stats[field] += 0;","expect":"计数在内存里累加"},
  {"name":"M5 回合末不落盘","file":"organs/ledger.mjs","old":"    if (!countersDirty) return false;","neu":"    return false;","expect":"回合结束落一次盘"},
  {"name":"M506 相对路径不按工作区根解析","file":"lib/guard-path.mjs","old":"  if (workspaceRoot !== \"\") return resolve(workspaceRoot, value);","neu":"  if (false) return resolve(workspaceRoot, value);","expect":"文档策略认工作区相对写法"},
  {"name":"M507 write 放过 B 级文件","file":"lib/write-guard.mjs","old":"    if (isProfilePath(canonical) && NEVER_EDIT.has(base)) {","neu":"    if (false && NEVER_EDIT.has(base)) {","expect":"B 级文件 write 也被拒（读过后仍然拒）"},
  {"name":"M528 守卫根传成插件树","file":"organs/guards.mjs","old":"    workspaceRoot,","neu":"    workspaceRoot: pluginDir,","expect":"write 守卫：相对读 → 绝对写在同一个基准下（M-5 同源）"},
  {"name":"M508 精确 key 也受阈值约束","file":"domains/recall.mjs","old":"      if (rel < 0.15 && !isExactKey(doc.node)) continue;","neu":"      if (rel < 0.15) continue;","expect":"单条库按 key 查得到自己"},
  {"name":"M505 落盘不看别人改过","file":"organs/ledger.mjs","old":"  function persist() {\n    writeGraphChecked();","neu":"  function persist() {\n    writeTextAtomicChecked(graphPath, serializeGraph(snapshot()), fileSha(graphPath));","expect":"别的进程写的节点不会被我这边落盘抹掉"},
  {"name":"M6 计数不补 miss","file":"organs/usage.mjs","old":"          if (ledger.bump(id, \"miss\")) counted.add(id);","neu":"          void 0;","expect":"未被引用的召回项每回合末各记一次 miss（3 次）"},
  {"name":"M7 申报不校验召回池","file":"organs/usage.mjs","old":"      if (!seen.has(id)) {\n        throw new Error(`id=${id} 不在本回合召回/读过的 ${seen.size} 条里；只能申报本回合见过的记忆。`);","neu":"      if (false) {\n        throw new Error(`id=${id} 不在本回合召回/读过的 ${seen.size} 条里；只能申报本回合见过的记忆。`);","expect":"申报召回池外的 id 被拒"},
  {"name":"M8 读过不记 touch","file":"organs/usage.mjs","old":"      bumped = ledger.bump(id, \"touch\") !== false;","neu":"      bumped = false;","expect":"回合结束落一次盘"},
  {"name":"M10 不校验版本号","file":"lib/graph-file.mjs","old":"  if (data.version !== GRAPH_VERSION) {","neu":"  if (false) {","expect":"版本号不认识时 fail-closed"},
  {"name":"M11 悬空边不计数","file":"lib/graph-check.mjs","old":"      if (!nodes.has(String(edge?.to ?? \"\"))) danglingEdges += 1;","neu":"      if (false) danglingEdges += 1;","expect":"悬空边进自检行"},
  {"name":"M12 悬空 replaces 不计数","file":"lib/graph-check.mjs","old":"    if (typeof node?.replaces === \"string\" && !nodes.has(node.replaces)) danglingReplaces += 1;","neu":"    if (false) danglingReplaces += 1;","expect":"悬空 replaces 进自检行"},
  {"name":"M13 同 key 重复写入不拒","file":"domains/intake.mjs","old":"    if (activeId !== undefined && supersedes !== activeId) {","neu":"    if (false) {","expect":"同 key 重复写入被拒"},
  {"name":"M14 重复建边不幂等","file":"organs/ledger.mjs","old":"      if (isPlanKeep(plan.kind)) return op;","neu":"      if (false) return op;","expect":"重复建边幂等、unlink 后清空"},
  {"name":"M15 文档漂移不报","file":"lib/doc-sync.mjs","old":"      if (hit[0] !== body) drift.push(`auto:${name} 与代码不一致`);","neu":"      if (false) drift.push(`auto:${name} 与代码不一致`);","expect":"文档漂移时 sync-docs 报出漂移"},
  {"name":"M703 点名区时不报被挡命中","file":"domains/recall.mjs","old":"      if (hiddenMatches > 0) {","neu":"      if (false) {","expect":"点名区查不到时报告被挡命中"},
  {"name":"M19 取消 rel 门槛","file":"domains/recall.mjs","old":"if (rel < 0.15 && !isExactKey(doc.node)) continue;","neu":"if (false) continue;","expect":"低 rel 时返回 empty:true + 低于阈值 hint"},
  {"name":"M21 移除区不归档独占块","file":"lib/area-table.mjs","old":"ops.push({ t: \"status\", id: String(member.id), status: ARCHIVED });","neu":"ops.push({ t: \"status\", id: String(member.id), status: ACTIVE });","expect":"随区归档的块确实变成 archived"},
  {"name":"M22 空 query 不再报错","file":"tools/search.mjs","old":"if (typeof args.query !== \"string\" || args.query.trim().length === 0) {","neu":"if (false) {","expect":"空 query 抛错（不再伪装成一次召回）"},
  {"name":"M23 cite 也计入工具步","file":"index.js","old":"if (sessionId.length > 0 && exec?.name !== \"memory_cite\") {","neu":"if (sessionId.length > 0) {","expect":"memory_cite 不计工具步"},
  {"name":"M24 最后一条 user 的过滤反了","file":"lib/host-text.mjs","old":"if (message?.role !== \"user\") continue;","neu":"if (message?.role !== \"assistant\") continue;","expect":"取最后一条 user"},
  {"name":"M25 不注册投影","file":"wire/host-edge.mjs","old":"    if (typeof projections.register === \"function\") {","neu":"    if (false) {","expect":"投影注册到达宿主"},
  {"name":"M26 坏行也允许写日记","file":"organs/diary-write.mjs","old":"if (idx.status === \"partial\") {","neu":"if (false) {","expect":"日记索引有坏行时拒绝写入"},
  {"name":"M27 不报本轮未检索","file":"lib/status-text.mjs","old":": \"本轮未检索\";","neu":": \"\";","expect":"未检索；有会话也不报未分区"},
  {"name":"M28 继续型永不入选","file":"lib/turn-kind.mjs","old":"if (continuation !== undefined && cHits.length > 0 && anchored) {","neu":"if (false) {","expect":"分类：继续→继续"},
  {"name":"M29 不截断超预算注入","file":"lib/inject.mjs","old":"return rules.length > budget ?","neu":"return false ?","expect":"超总预算被截断"},
  {"name":"M30 跨 scope 的 supersedes 放行","file":"domains/intake.mjs","old":"if (target.scope !== scope) {","neu":"if (false) {","expect":"跨 scope 的 supersedes 被拒"},
{"name":"M31 retitle 允许撞 key","file":"organs/ledger.mjs","old":"if (holder !== undefined && holder.id !== node.id) {","neu":"if (false) {","expect":"retitle 同 scope 冲突被拒"},
{"name":"M32 只读也报召回","file":"organs/usage.mjs","old":"      hasTurn: state?.searched === true,","neu":"      hasTurn: state !== undefined,","expect":"只读不搜报本轮未检索"},
{"name":"M34 update 不改 recallable","file":"tools/area.mjs","old":"const nextRecallable = args.recallable === undefined ? def.recallable : args.recallable;","neu":"const nextRecallable = def.recallable;","expect":"memory_area update 改 recallable"},
{"name":"M36 key 超长放行","file":"lib/model.mjs","old":"  if (length > KEY_MAX) {","neu":"  if (false) {","expect":"key 超过 40 字被拒"},
{"name":"M37 全览漏收 wire","file":"code-overview.mjs","old":"  ...listDir(\"wire\"),","neu":"  // wire 漏收","expect":"代码全览覆盖全部源文件"},
{"name":"M38 不读旧 lastUsedTs","file":"lib/model.mjs","old":"typeof source.lastUsedTs === \"string\"","neu":"typeof undefined === \"string\"","expect":"旧 lastUsedTs 迁成 lastCited"},
  {"name":"M41 不剥 BOM","file":"lib/text-io.mjs","old":"  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {","neu":"  if (false) {","expect":"文本解码：BOM 被剥掉"},
  {"name":"M42 不校验编码","file":"lib/text-io.mjs","old":"  if (!Buffer.from(text, \"utf8\").equals(bytes)) {","neu":"  if (false) {","expect":"文本解码：GBK 字节被拒"},
  {"name":"M43 不校验代理项","file":"lib/text-io.mjs","old":"  if (roundTrip !== value) {","neu":"  if (false) {","expect":"文本编码：孤立代理项被拒"},
  {"name":"M44 fs 导入旁路","file":"organs/ledger.mjs","old":"import { existsSync } from \"../lib/fs-kernel.mjs\";","neu":"import { existsSync } from \"node:fs\";","expect":"node:fs 导入在白名单内"},
  {"name":"M46 write 覆写不查读过","file":"lib/write-guard.mjs","old":"    if (seen === undefined) {\n      return `write 覆写需要先读过全文：${target}。先 read 整个文件（分几段读也可以），或改用 edit（当前全文当 old_string）。`;\n    }","neu":"    if (seen === undefined) {\n      return undefined;\n    }","expect":"没读过的覆写被拒"},
  {"name":"M47 导入白名单放行裸包名","file":"lib/policy-scan.mjs","old":"  return spec.startsWith(\"node:\") || spec.startsWith(\".\");","neu":"  return true;","expect":"导入白名单能抓住裸包名"},
  {"name":"M49 空参数错误不带参数名","file":"tools/read.mjs","old":"throw new Error(\"memory_read 需要 id：先用 memory_search 取准确 id。\");","neu":"throw new Error(\"memory_read 失败。\");","expect":"空参数错误里带参数名"},
  {"name":"M50 key 超长错误丢上限","file":"lib/model.mjs","old":"    return [`key 不能超过 ${KEY_MAX} 字；收到 ${length} 字：${JSON.stringify(raw).slice(0, 40)}。`];","neu":"    return [\"key 太长。\"];","expect":"key 超长的错误给出上限"},
  {"name":"M51 接口变了也不下探","file":"lib/import-graph.mjs","old":"    if (exportSurface(oldSources[file]) !== exportSurface(newSources[file])) {","neu":"    if (false) {","expect":"接口变了：下探到 c"},
  {"name":"M52 直接 importer 不测","file":"lib/import-graph.mjs","old":"    for (const importer of importersOf(graph, file)) files.add(importer);\n    if (exportSurface(oldSources[file]) !== exportSurface(newSources[file])) {","neu":"    for (const importer of []) files.add(importer);\n    if (exportSurface(oldSources[file]) !== exportSurface(newSources[file])) {","expect":"接口没变：只测自己与直接 importer，不碰 c"},
{"name":"M516 死 pid 的锁也算在跑","file":"lib/mutation-lock.mjs","old":"  if (!alive(lock.pid)) return { active: false, stale: true, lock };","neu":"  if (false) return { active: false, stale: true, lock };","expect":"pid 死了的锁不挡"},
{"name":"M525 副本不写自己的地图","file":"sync-docs.mjs","old":"  FILE_MAP !== \"\" ? resolve(FILE_MAP) : DOC !== LIVE_DOC ? join(dirname(DOC), \"file-map.json\") : undefined;","neu":"  FILE_MAP !== \"\" ? resolve(FILE_MAP) : undefined;","expect":"sync-docs 把副本的地图写在副本旁边"},
{"name":"M526 不认 --file-map","file":"sync-docs.mjs","old":"const FILE_MAP = params.get(\"--file-map\") ?? \"\";","neu":"const FILE_MAP = \"\";","expect":"显式 --file-map 生效"},
{"name":"M53 新增文件拉全表","file":"lib/import-graph.mjs","old":"    if (oldSources?.[file] === undefined) {\n      // 新增文件（2026-12-02 起不再拉全表）：全量跑的是旧代码的变异，验不了新文件，\n      // 只是耗时（实测 1.9 分钟）。新文件自己的变异会在这里被选中；没有条目由 plan 点名承认。\n      files.add(file);\n      for (const importer of importersOf(graph, file)) files.add(importer);\n      continue;\n    }","neu":"    if (oldSources?.[file] === undefined) {\n      full = true;\n      continue;\n    }","expect":"新增文件：只选它自己，不拉全表"},
{"name":"M522 新增文件零选中静默停","file":"lib/verify/plan.mjs","old":"  if (selectedCount === 0 && spawnOnly) {","neu":"  if (false) {","expect":"新增文件零选中：点名承认"},
{"name":"M523 0 选中藏进日志","file":"gate.mjs","old":"      if (mutationReport !== null && Number(mutationReport.selected) === 0) {","neu":"      if (false) {","expect":"0 选中时 gate 把承认行打到控制台"},
  {"name":"M55 改测试也不跑全量变异","file":"lib/gate-steps.mjs","old":"    args.push(\"--changed=\" + codeTargets.join(\",\"));","neu":"    args.push(\"--all\");","expect":"选择性变异带上 --changed"},
  {"name":"M56 运行时改动不提示重载","file":"lib/gate-steps.mjs","old":"    reload: runtimeChanged.length > 0 || pkgReload,","neu":"    reload: false,","expect":"运行时改动 → 提示重载"},
  {"name":"M57 备份守卫不快照","file":"lib/backup-guard.mjs","old":"    if (markerExists(markerPath)) return undefined;","neu":"    if (markerExists(markerPath)) return undefined;\n    if (true) return undefined;","expect":"无标记：自动快照一次后放行"},
  {"name":"M57b 快照失败也放行","file":"lib/backup-guard.mjs","old":"      return `改插件前自动快照失败：${error?.message ?? error}。本次未写入。`;","neu":"      void 0;","expect":"快照失败：拒绝且不放行"},
  {"name":"M58 脏树也允许重载","file":"lib/reload-guard.mjs","old":"    if (changed.length + removed.length === 0) return undefined;","neu":"    if (true) return undefined;","expect":"树不干净时拒绝重载"},
  {"name":"M59 改映射表也按单套件","file":"lib/affected.mjs","old":"    suites: suiteNames.filter((name) => impacted.has(`tests/suites/${name}-selftest.mjs`)),","neu":"    suites: [],","expect":"共用 helper：两个套件都算受影响"},
  {"name":"M60 不可达测试文件不回全量","file":"lib/affected.mjs","old":"  if (changedTests.some((file) => !reachable.has(file))) return { full: true, suites: [] };","neu":"  if (false) return { full: true, suites: [] };","expect":"不可达的测试脚本回落全量"},
  {"name":"M61 文件地图补全计划为空","file":"lib/doc-sync.mjs","old":"    const filled = f.sources.filter((rel) => !Object.hasOwn(map, rel));","neu":"    const filled = [];","expect":"autofillPlan 算出补全而不写盘"},
  {"name":"M62 状态行不报冒烟","file":"lib/status-text.mjs","old":"  const smokeNote = s.smoke?.status === \"failed\" ? `，${flat(String(s.smoke.text ?? \"\"))}` : \"\";","neu":"  const smokeNote = \"\";","expect":"冒烟失败才出现"},
  {"name":"M128 健康项正常也出现","file":"lib/status-text.mjs","old":"  const healthLine = health === \"\" ? \"\" :","neu":"  const healthLine = ","expect":"空库健康：整行省略"},
  {"name":"M129 新建边不查 note","file":"lib/links.mjs","old":"  return value === PLAN_DROP;","neu":"  return false;","expect":"新建边缺 note 被拒"},
  {"name":"M63 守卫参数不解析字符串","file":"lib/guard-args.mjs","old":"      return JSON.parse(raw);","neu":"      return null;","expect":"守卫参数：字符串按 JSON 解析"},
  {"name":"M64 参数清单不校验","file":"lib/params-check.mjs","old":"    if (spec?.docOnly === true) continue;","neu":"    if (spec?.docOnly === true || true) continue;","expect":"params.json 缺名字会被点出来"},
  {"name":"M65 根 CLI 退回文档级","file":"lib/change-set.mjs","old":"    if (rule.level === \"C\") level = \"C\";","neu":"    if (false) level = \"C\";","expect":"根 CLI 按 C 级分级"},
  {"name":"M66 不拦 cordis.patch.yml","file":"lib/write-guard.mjs","old":"    if (base === PATCH_FILE && isProfilePatch(canonical)) {","neu":"    if (false) {","expect":"不写 cordis.patch.yml"},
  {"name":"M67 不拦 profile 的 package.json","file":"lib/write-guard.mjs","old":"    if (base === packageJsonName() && isProfilePath(canonical) && !insidePlugin(target)) {","neu":"    if (false) {","expect":"不写 profile 的 package.json"},
  {"name":"M68 网络导入检测失效","file":"lib/policy-scan.mjs","old":"      if (NET_MODULES.includes(mod)) offenders.push(`${rel} → ${mod}`);","neu":"      if (false) offenders.push(`${rel} → ${mod}`);","expect":"网络导入能被抓出来"},
  {"name":"M70 client.js 不提示刷新","file":"lib/change-set.mjs","old":"  return file === clientName() || file === \"icon.svg\";","neu":"  return false;","expect":"client.js 需要刷新页面"},
  {"name":"M71 diffCount 恒为 0","file":"lib/change-set.mjs","old":"  return changed + removed;","neu":"  return 0;","expect":"diffCount 数差异"},
  {"name":"M72 非法 kind 不查","file":"lib/graph-check.mjs","old":"    if (node.kind !== undefined && !isNodeKind(node.kind) && !isAreaNode(node)) {","neu":"    if (false) {","expect":"非法 kind 会被点出来"},
  {"name":"M73 取代边不比对 replaces","file":"lib/graph-check.mjs","old":"        if (!legacy && node.replaces !== edge.to) {","neu":"        if (false) {","expect":"取代边与 replaces 不一致会被点出来"},
  {"name":"M74 取代边 revision 不查","file":"lib/graph-check.mjs","old":"        if (!REVISION_KINDS.includes(edge.kind)) {","neu":"        if (false) {","expect":"取代边的 revision 非法会被点出来"},
  {"name":"M75 原子写白名单失效","file":"lib/policy-scan.mjs","old":"    .filter((rel) => !allowed.has(rel));","neu":"    .filter(() => true);","expect":"原子写的消费者都在白名单里"},
  {"name":"M76 空 key 不查","file":"lib/graph-check.mjs","old":"    if (!isText(node.key)) add(\"other\", `${at}（${node.id ?? \"?\"}）的 key 为空`);","neu":"    if (false) add(\"other\", `${at}（${node.id ?? \"?\"}）的 key 为空`);","expect":"空 key 会被点出来"},
  {"name":"M77 边界层 import 器官不查","file":"lib/policy-scan.mjs","old":"export function badWireImports(specs) {","neu":"export function badWireImports(specs) {\n  return [];","expect":"边界层守卫能认出坏 import"},
  {"name":"M78 表差分漏掉新增","file":"lib/mutation-table.mjs","old":"    return old === undefined || JSON.stringify(old) !== JSON.stringify(m);","neu":"    return old !== undefined && JSON.stringify(old) !== JSON.stringify(m);","expect":"表差分：新增条目会被选中"},
  {"name":"M79 变异目标不查 tests","file":"lib/mutation-table.mjs","old":"export function invalidMutationTargets(mutations) {","neu":"export function invalidMutationTargets(mutations) {\n  return [];","expect":"变异目标不能是 tests/ 下的文件"},
  {"name":"M80 读过之后变没变都不看","file":"lib/write-guard.mjs","old":"    if (now.mtimeMs !== seen.mtimeMs || now.size !== seen.size) {","neu":"    if (true) {","expect":"读全文后覆写放行"},
  {"name":"M81 部分读也算读过","file":"lib/write-guard.mjs","old":"    const gap = firstUnreadLine(seen.windows, total);","neu":"    const gap = 0;","expect":"只读部分不算读过"},
  {"name":"M84 清标记不删文件","file":"immunity/state.mjs","old":"  rmSync(markerPathOf(pluginDir), { force: true });","neu":"  void 0;","expect":"标记清后不存在"},
  {"name":"M85 不读变异覆盖报表","file":"gate.mjs","old":"      try {\n        mutationReport = JSON.parse(readText(mutationReportPath));\n      } catch {\n        mutationReport = null; // 报表写不出来不改变判定，只是没有覆盖数。\n      }","neu":"      mutationReport = null;","expect":"baseline 记了变异覆盖"},
  {"name":"M86 只改 package.json 不给承认","file":"lib/gate-steps.mjs","old":"    if (allowFull === null) args.push(\"--allow-full=只改了 package.json（不是变异目标）\");","neu":"    if (false) args.push(\"--allow-full=只改了 package.json（不是变异目标）\");","expect":"只改 package.json 时不再全表"},
  {"name":"M88 覆盖行只判 null","file":"lib/gate-report.mjs","old":"  if (result.mutation == null) {","neu":"  if (result.mutation === null) {","expect":"覆盖行：mutation 缺失时不崩"},
  {"name":"M89 不可召回区参与自动分拣","file":"organs/areas.mjs","old":"    for (const id of current.recallableIds) {","neu":"    for (const id of [...current.byId.keys()]) {","expect":"自动分拣不落不可召回区"},
  {"name":"M90 并列时硬选一个","file":"lib/area-table.mjs","old":"  if (tied.length > 1) return { ids: [], tie: tied.map((item) => item.id) };","neu":"  if (false) return { ids: [], tie: tied.map((item) => item.id) };","expect":"关键词并列时不自动定区"},
  {"name":"M91 merged 不归档","file":"organs/ledger.mjs","old":"      if (verdict !== \"held\") {","neu":"      if (verdict === \"broken\") {","expect":"merged 归档、不算被推翻"},
  {"name":"M700 动词不按末段折","file":"lib/pwsh-guard.mjs","old":"  name = name.split(/[\\\\/]/).pop() ?? name;","neu":"  name = name;","expect":"pwsh 守卫：模块限定名删除仍警告"},
  {"name":"M701 不认 here-string","file":"lib/pwsh-guard.mjs","old":"      const hs = hereStringStart(text, i);","neu":"      const hs = null;","expect":"pwsh 守卫：单引号 here-string 正文含奇数撇号时 $() 仍不执行"},
  {"name":"M803 删除动词不剥词中引号","file":"lib/pwsh-guard.mjs","old":"  name = name.replace(/['\"]/g, \"\");","neu":"  name = name;","expect":"pwsh 守卫：词中引号删除仍警告"},
  {"name":"M702 编码载荷不拒","file":"lib/pwsh-guard.mjs","old":"      if (words.slice(1).some(isEncodedFlag)) return ENCODED_HINT;","neu":"      if (false) return ENCODED_HINT;","expect":"pwsh 守卫：-EncodedCommand 被拒"},
  {"name":"M92 把文本 IO 闸请回来","file":"lib/pwsh-guard.mjs","old":"    const command = shellCommandOf(execution);\n    if (command.trim() === \"\") return undefined;","neu":"    if (/\\bget-content\\b/i.test(shellCommandOf(execution))) return \"文本 IO 闸已退役，不许请回来\";\n    const command = shellCommandOf(execution);\n    if (command.trim() === \"\") return undefined;","expect":"pwsh 守卫：Get-Content x -Encoding utf8 放行"},
  {"name":"M94 同一棵树重复入库","file":"lib/backup.mjs","old":"  if (latest !== null && sameTree(fullHash(latest), current)) {","neu":"  if (false) {","expect":"backup-selftest 全绿"},
  {"name":"M95 selftest 失败不回显","file":"lib/gate-report.mjs","old":"          for (const name of names) log(`  ${name}`);","neu":"          void 0;","expect":"gate 红时控制台回显断言名"},
  {"name":"M96 快照忘了改名","file":"lib/backup.mjs","old":"  renameSync(tmp, target);","neu":"  // renameSync(tmp, target);","expect":"快照批次 rename 后按名字落地（合成 backupsDir）"},
  {"name":"M97 临时目录算旧格式","file":"lib/backup.mjs","old":"    .filter((name) => !isBatchName(name) && !name.startsWith(TEMP_PREFIX))","neu":"    .filter((name) => !isBatchName(name))","expect":"backup-selftest 全绿"},
  {"name":"M98 0 条变异冒充全部命中","file":"lib/mutation-summary.mjs","old":"  return selected === 0","neu":"  return selected !== 0","expect":"0 条变异时摘要不冒充全部命中"},
  {"name":"M99 版本日志只认第一行","file":"lib/version-log.mjs","old":"    if (row?.version) latest = row.version.slice(1);","neu":"    if (row?.version && latest === null) latest = row.version.slice(1);","expect":"版本日志：取最新带版本的行"},
  {"name":"M100 文档不留旧版","file":"lib/docs-backup.mjs","old":"  copyFileSync(abs, target);","neu":"  // copyFileSync(abs, target);","expect":"文档改动前会留旧版"},
  {"name":"M500 文档版本不按文件保留","file":"lib/docs-backup.mjs","old":"  const remove = names.slice(0, Math.max(0, names.length - keep));","neu":"  const remove = [];","expect":"文档版本每文件保留 10 份"},
  {"name":"M501 文档范围放到别的项目","file":"lib/docs-backup.mjs","old":"  if (rel.startsWith(\"..\")) return false;\n  if (!rel.toLowerCase().endsWith(\".md\")) return false;\n  if (/^(?:data|experiments|\\.backups)\\//.test(rel)) return false;","neu":"  if (false) return false;\n  if (!rel.toLowerCase().endsWith(\".md\")) return false;\n  if (/^(?:data|experiments|\\.backups)\\//.test(rel)) return false;","expect":"别的项目的 md 不是文档路径"},
  {"name":"M502 同一秒覆盖上一版","file":"lib/docs-backup.mjs","old":"  if (used.length === 0) {\n    target = join(versionDir, `${stamp}.md`);","neu":"  if (true) {\n    target = join(versionDir, `${stamp}.md`);","expect":"同一秒的两次改动各留一版"},
  {"name":"M101 删除二次确认失效","file":"lib/pwsh-guard.mjs","old":"    if (gate.confirmed(ticketOf(execution, command))) return undefined;","neu":"    if (true) return undefined;","expect":"pwsh 守卫：-Recurse 首次警告"},
  {"name":"M103 读窗口缺段也放行","file":"lib/write-guard.mjs","old":"    if (from > reach + 1) break;","neu":"    if (false) break;","expect":"中间缺一段仍拒"},
  {"name":"M104 层目录漏进 gated","file":"lib/layers.mjs","old":"export const GATED_DIRS = LAYERS.filter((layer) => layer.gated).map((layer) => layer.dir);","neu":"export const GATED_DIRS = LAYERS.filter((layer) => layer.gated && layer.dir !== \"domains\").map((layer) => layer.dir);","expect":"gated 覆盖所有层目录"},
  {"name":"M107 宿主访问不拦越界","file":"lib/layers.mjs","old":"  return hit === null ? null : `${rel} 直接访问宿主（${hit[0]}）`;","neu":"  return null;","expect":"宿主访问规则能认出越界"},
  {"name":"M108 index 持状态也放行","file":"lib/layers.mjs","old":"  return bad ? \"index 持有模块级可变状态\" : null;","neu":"  return null;","expect":"index 状态规则能认出 Map 与空数组/对象"},
  {"name":"M110 文档策略不查最后更新时间","file":"lib/doc-policy.mjs","old":"      if (LABEL_RE.test(line)) errors.push(","neu":"      if (false) errors.push(","expect":"文档策略能抓住最后更新时间"},
  {"name":"M111 文档策略不查行数","file":"lib/doc-policy.mjs","old":"      if (n > limit) warnings.push(","neu":"      if (false) warnings.push(","expect":"文档超过上限只告警不报错"},
  {"name":"M112 行数上限不豁免变更记录","file":"lib/doc-policy.mjs","old":"    if (!isChangelog(rel)) {","neu":"    if (true) {","expect":"变更记录不受行数上限约束"},
  {"name":"M113 评审日期检查失效","file":"lib/doc-policy.mjs","old":"      } else if (/\\d{4}-\\d{2}-\\d{2}/.test(text.slice(anchor.index))) {","neu":"      } else if (false) {","expect":"评审 §零 之外没有日期"},
  {"name":"M114 评审勾选检查失效","file":"lib/doc-policy.mjs","old":"      if (/^\\s*- \\[ \\]/m.test(text)) errors.push(","neu":"      if (false) errors.push(","expect":"评审没有待办勾选"},
  {"name":"M115 评审开放标题检查失效","file":"lib/doc-policy.mjs","old":"      if (/^#{2,}\\s.*开放/m.test(text)) errors.push(","neu":"      if (false) errors.push(","expect":"评审没有「开放」标题"},
  {"name":"M116 引用不查节","file":"lib/doc-refs.mjs","old":"    if (!known.labels.has(label)) problems.push(","neu":"    if (false) problems.push(","expect":"引用解析能抓住不存在的节"},
  {"name":"M117 引用不查决策","file":"lib/doc-refs.mjs","old":"    if (!known.decisions.has(label)) problems.push(","neu":"    if (false) problems.push(","expect":"引用解析能抓住不存在的决策"},
  {"name":"M118 文档守卫不拒绝","file":"lib/doc-guard.mjs","old":"    return problems.length > 0 ? `文档策略拒绝写入：${problems.join(\"；\")}` : undefined;","neu":"    return undefined;","expect":"文档守卫拒绝最后更新时间"},
  {"name":"M119 文档守卫不查引用","file":"lib/doc-guard.mjs","old":"    const problems = [...errors, ...refProblems];","neu":"    const problems = [...errors];","expect":"文档守卫拒绝破坏引用的编辑"},
  {"name":"M120 召回门放行未检索的调用","file":"lib/recall-gate.mjs","old":"    if (!gatedNames.has(name)) return undefined;","neu":"    return undefined;","expect":"未检索时 write 被拒"},
  {"name":"M124 相对路径没有工作区基准","file":"lib/write-guard.mjs","old":"  const targetOf = (raw, rootValue) => resolveTarget(raw, { workspaceRoot: rootValue });","neu":"  const targetOf = (raw, rootValue) => resolveTarget(raw, {});","expect":"相对读 → 绝对写放行"},
  {"name":"M125 精确 key 不置顶","file":"domains/recall.mjs","old":"    if (exactAt > 0) {","neu":"    if (false) {","expect":"精确 key 命中置顶"},
  {"name":"M126 body 不查 JSON","file":"domains/intake.mjs","old":"    if (typeof args.body === \"string\" && looksLikeJson(args.body)) {","neu":"    if (false) {","expect":"body 不许是原始 JSON"},
  {"name":"M127 scope 不查白名单","file":"lib/scope.mjs","old":"  if (!SCOPE_RE.test(text)) return [custom ?? shapeMessage(raw)];","neu":"  if (false) return [custom ?? shapeMessage(raw)];","expect":"scope 只能是 global 或 project:"},
  {"name":"M424 空查询不单独处理","file":"domains/recall.mjs","old":"    if (queryTokens.size === 0) {","neu":"    if (false) {","expect":"纯标点查询：空结果 + 专门 hint"},
  {"name":"M130 死开关不报","file":"lib/switch-check.mjs","old":"    if (!files?.has(spec?.file)) problems.push(`死开关 config:${name}（${spec?.file ?? \"缺 file\"} 里没有读者）`);","neu":"    if (false) problems.push(`死开关 config:${name}（${spec?.file ?? \"缺 file\"} 里没有读者）`);","expect":"登记项没有读者会报死开关"},
  {"name":"M131 包清单漏项不报","file":"lib/change-set.mjs","old":"      if (entry.endsWith(\"/\")) return rel.startsWith(entry);","neu":"      if (entry.endsWith(\"/\")) return false;","expect":"包清单覆盖入口的 import 闭包"},
  {"name":"M132 只改 files 也要重载","file":"lib/change-set.mjs","old":"  { name: \"package\", match: (rel) => rel === packageJsonName(), level: \"D\", reload: \"pkg\" },","neu":"  { name: \"package\", match: (rel) => rel === \"package.json\", level: \"D\", reload: \"always\" },","expect":"只改 files 的 package.json 不需要重载"},
  {"name":"M137 同 key 双 active 放行","file":"organs/ledger.mjs","old":"          if (holder !== undefined && holder.id !== node.id && holder.status === ACTIVE) {\n            throw new Error(\n              `key 冲突：${index} 已有 active 节点 ${holder.id}；要恢复 ${node.id}，先把另一条改掉`,\n            );\n          }","neu":"          void 0;","expect":"同 key 已有 active 时恢复被拒"},
  {"name":"M138 坏 key 也进索引","file":"lib/model.mjs","old":"  if (typeof key !== \"string\") return \"\";","neu":"  if (typeof key !== \"string\") return `${scope}\\u0000undefined`;","expect":"缺 key 的坏节点不占 byKey 槽"},
  {"name":"M139 图缺失时不拦写","file":"organs/ledger.mjs","old":"  function requireLoaded() {","neu":"  function requireLoaded() {\n    if (true) return;","expect":"图读不到时写入 fail-closed"},
  {"name":"M140 bump 立刻落盘","file":"organs/ledger.mjs","old":"    countersDirty = true;\n    return true;","neu":"    countersDirty = true;\n    persist();\n    return true;","expect":"bump 不落盘（文件里还是 0）"},
  {"name":"M141 主文件坏了不读 .bak","file":"organs/ledger.mjs","old":"        applySnapshot(parseGraph(readText(`${graphPath}.bak`)));","neu":"        applySnapshot({ nodes: [] });","expect":"主文件坏了能从 .bak 恢复"},
  {"name":"M509 撞上外部写入不重放","file":"organs/ledger.mjs","old":"        if (error?.code !== \"STALE_FILE\") throw error;\n        // 重载成功才能重放；读不到就按原来的 fail-closed 报出去。","neu":"        throw error;\n        // 重载成功才能重放；读不到就按原来的 fail-closed 报出去。","expect":"重载后重写成功，且三个节点都在"},
  {"name":"M142 批量失败不回滚","file":"organs/ledger.mjs","old":"        reloadFromDisk();\n        if (error?.code !== \"STALE_FILE\") throw error;","neu":"        if (error?.code !== \"STALE_FILE\") throw error;","expect":"批量中途失败整体回滚（内存）"},
  {"name":"M143 悬空 supersedes 放行","file":"domains/intake.mjs","old":"      const target = ledger.live(supersedes);","neu":"      const target = ledger.live(supersedes) ?? { status: \"active\", scope, key };","expect":"悬空 supersedes 被拒（fail-closed）"},
  {"name":"M144 supersedes 跨 key 放行","file":"domains/intake.mjs","old":"      } else if (normKey(target.key) !== normKey(key)) {","neu":"      } else if (false) {","expect":"supersedes 的 key 不同被拒"},
  {"name":"M145 weight 越界放行","file":"domains/intake.mjs","old":"        args.weight > 1","neu":"        args.weight > 99","expect":"非数字/越界 weight 一律拒绝（不静默夹取）"},
  {"name":"M146 summary 上限放行","file":"lib/limits.mjs","old":"export const SUMMARY_MAX = 120;","neu":"export const SUMMARY_MAX = 121;","expect":"summary 超过 120 字被拒"},
  {"name":"M147 门漏 diary_write","file":"lib/tool-face.mjs","old":"export const recallGatedNames = () => pick((tool) => tool.requiresRecall === true);","neu":"export const recallGatedNames = () => pick((tool) => tool.requiresRecall === true && tool.name !== \"diary_write\");","expect":"未检索时记忆写工具与 diary_write 也被拒"},
  {"name":"M148 门漏 edit/pwsh","file":"lib/recall-gate.mjs","old":"  return [\"write\", \"edit\", ...shellToolNames()];","neu":"  return [\"write\"];","expect":"未检索时 edit / pwsh 也被拒"},
  {"name":"M392 重置后话术不点名","file":"lib/write-guard.mjs","old":"      if (seen.reset === true) {","neu":"      if (false) {","expect":"读记录重置后要点明重置，而不是只说没读"},
  {"name":"M393 记忆图也允许手改","file":"lib/write-guard.mjs","old":"      if (graph !== null) {","neu":"      if (false) {","expect":"记忆图不许用 edit 手改"},
  {"name":"M149 没召回也能申报","file":"organs/usage.mjs","old":"    if (state === undefined || (state.searched !== true && state.touched.size === 0)) {\n      throw new Error(\"本回合还没有召回或读过记忆，没有可申报的引用。\");\n    }","neu":"    if (state === undefined || (state.searched !== true && state.touched.size === 0)) return { cited: 0, missed: 0, pending: 0, ids: [] };","expect":"没召回过就申报被拒"},
  {"name":"M150 申报不记引用","file":"organs/usage.mjs","old":"        if (ledger.bump(id, \"cite\")) counted.add(id);","neu":"        void 0;","expect":"cite 在回合末记进节点（3 次）"},
  {"name":"M151 使用信号不参与打分","file":"lib/scoring.mjs","old":"  const credit = cites + 0.3 * touches - Math.floor(misses / 3);","neu":"  const credit = 0;","expect":"被引用的排第一"},
  {"name":"M152 连到死纤维也接","file":"domains/relations.mjs","old":"        if (targetProblem !== null) {","neu":"        if (false) {","expect":"连到已归档的块被跳过"},
  {"name":"M153 被取代的也能还原","file":"tools/area.mjs","old":"        if (node.status !== ARCHIVED) {","neu":"        if (false) {","expect":"被取代的不能还原"},
  {"name":"M154 未知关系类型放行","file":"domains/relations.mjs","old":"      if (!isManualLinkType(type)) {\n        throw new Error(\n          `未知的关系类型：${type || \"(空)\"}。可用：${linkTypes().join(\" | \")}（supersedes 由 memory_write 自动产生，不手工连）。`,\n        );\n      }","neu":"      if (!isManualLinkType(type)) {\n      }","expect":"未知关系类型被拒"},
  {"name":"M156 层白名单失效","file":"lib/layers.mjs","old":"export function allowedImport(fromLayer, toLayer) {","neu":"export function allowedImport(fromLayer, toLayer) {\n  if (true) return false;","expect":"层 import 白名单矩阵：允许与拒绝各覆盖"},
  {"name":"M158 移除区不归档残留块","file":"lib/area-table.mjs","old":"    if (member.status === ACTIVE) {","neu":"    if (false) {","expect":"移除区：残留块随区归档"},
  {"name":"M159 多区块也被归档","file":"lib/area-table.mjs","old":"    if (remaining.length > 0) {","neu":"    if (false) {","expect":"还属于别的区的块只被摘区、不归档"},
  {"name":"M161 还原不看同 key 冲突","file":"tools/area.mjs","old":"        if (clash !== undefined) {","neu":"        if (false) {","expect":"同 key 有 active 块时还原仍被拒"},
  {"name":"M162 已移除的区也能写","file":"organs/areas.mjs","old":"      if (bad.length > 0) {","neu":"      if (false) {","expect":"移除的区不能再写进去"},
  {"name":"M164 读后变了也放行","file":"lib/write-guard.mjs","old":"    if (now.mtimeMs !== seen.mtimeMs || now.size !== seen.size) {","neu":"    if (false) {","expect":"读过后文件变了仍拒"},
  {"name":"M165 不可召回区也算可召回","file":"lib/area-table.mjs","old":"    if (def.recallable) recallableIds.push(name);","neu":"    if (true) recallableIds.push(name);","expect":"改不可召回后不再默认可见"},
  {"name":"M166 悬空区的块被藏起来","file":"domains/recall.mjs","old":"      const list = areas.of(node).filter((id) => table.byId.has(id));","neu":"      const list = areas.of(node);","expect":"悬空区的块不会隐身"},
  {"name":"M169 被取代的仍参与召回","file":"domains/recall.mjs","old":"      (node) => node.status !== ARCHIVED && node.status !== SUPERSEDED && !isAreaNode(node),","neu":"      (node) => node.status !== ARCHIVED && !isAreaNode(node),","expect":"被取代的不再参与召回"},
  {"name":"M170 recallable 传错不校验","file":"tools/area.mjs","old":"        if (args.recallable !== undefined && typeof args.recallable !== \"boolean\") {","neu":"        if (false) {","expect":"recallable 传错给明确错误"},
  {"name":"M171 关键词分拣失效","file":"organs/areas.mjs","old":"        if (hay.includes(kw.toLowerCase())) hits += 1;","neu":"        if (false) hits += 1;","expect":"省略 area 时按关键词分拣"},
  {"name":"M172 scope 项目名不成区","file":"organs/areas.mjs","old":"    if (projectDef?.recallable === true) return { areas: [project], tie: [] };","neu":"    if (false) return { areas: [], tie: [] };","expect":"scope 的项目名自动变成区（可召回区）"},
  {"name":"M704 不可召回区也吃 scope","file":"organs/areas.mjs","old":"    if (projectDef?.recallable === true) return { areas: [project], tie: [] };","neu":"    if (projectDef !== undefined) return { areas: [project], tie: [] };","expect":"scope 指向不可召回区时不自组织"},
  {"name":"M705 渲染不再折叠空白","file":"lib/format.mjs","old":"export const flat = (value) => String(value ?? \"\").replace(/\\s+/g, \" \");","neu":"export const flat = (value) => String(value ?? \"\");","expect":"渲染把 key 里的换行折叠成空格"},
  {"name":"M706 空白区名照落盘","file":"lib/area-table.mjs","old":"  if (name === \"\") throw new Error(`${where}不能为空。`);","neu":"  if (false) throw new Error(`${where}不能为空。`);","expect":"补区拒空白区名"},
  {"name":"M707 载入期 scope 不 trim","file":"lib/model.mjs","old":"  const rawScope = typeof node.scope === \"string\" ? node.scope.trim() : \"\";","neu":"  const rawScope = typeof node.scope === \"string\" ? node.scope : \"\";","expect":"载入期 scope 被 trim"},
  {"name":"M708 key 控制字符照收","file":"lib/model.mjs","old":"  if (KEY_CONTROL_RE.test(raw)) {","neu":"  if (false) {","expect":"key 含控制字符被拒"},
  {"name":"M173 缺 action 时不报错","file":"tools/area.mjs","old":"        if (!isAreaAction(action)) {","neu":"        if (false) {","expect":"缺 action 时报错，不默认建区"},
  {"name":"M709 放行即清票","file":"lib/retry-gate.mjs","old":"  return { allow: true, record: { at: prev.at, phase: \"armed\" } };","neu":"  return { allow: true, record: undefined };","expect":"结算前连发两次仍不放"},
  {"name":"M710 票键忽略内容","file":"lib/dup-call-guard.mjs","old":"const ticketOf = (rel, text) => `${rel}\\u0000${text}`;","neu":"const ticketOf = (rel) => `${rel}`;","expect":"dup-call：同文件不同内容要重新确认"},
  {"name":"M174 近名区不拦","file":"tools/area.mjs","old":"        if (near.length > 0 && args.force !== true) {","neu":"        if (false) {","expect":"近名区被拦下"},
  {"name":"M176 write 的 area 不校验","file":"tools/write.mjs","old":"          args.area !== undefined &&\n          (!Array.isArray(args.area) || args.area.some((id) => typeof id !== \"string\"))","neu":"          false","expect":"write 的 area 传字符串给明确错误"},
  {"name":"M177 search 的 area 不校验","file":"tools/search.mjs","old":"          args.area !== undefined &&\n          (!Array.isArray(args.area) || args.area.some((id) => typeof id !== \"string\"))","neu":"          false","expect":"search 的 area 传字符串给明确错误"},
  {"name":"M178 空数组退回分拣","file":"organs/areas.mjs","old":"    if (Array.isArray(area)) {","neu":"    if (Array.isArray(area) && area.length > 0) {","expect":"显式 area:[] 表示不分区（不退回关键词分拣）"},
  {"name":"M180 create 错成不可召回","file":"tools/area.mjs","old":"        const recallable = args.recallable === true;","neu":"        const recallable = false;","expect":"可以建 recallable 区"},
  {"name":"M181 恢复不回索引","file":"organs/ledger.mjs","old":"          byKey.set(index, node.id);\n        }\n      }\n      return op;\n    }\n    if (op.t === \"area\") {","neu":"        }\n      }\n      return op;\n    }\n    if (op.t === \"area\") {","expect":"还原后同 key 再写被拒（byKey 跟着 status 走）"},
  {"name":"M182 broken 归档不警告","file":"tools/area.mjs","old":"        if (node.kind === \"lesson\" && brokenTest) {","neu":"        if (false) {","expect":"test broken 归档的 lesson 才说被推翻"},
  {"name":"M183 归档不摘区","file":"lib/area-table.mjs","old":"      ops.push({ t: \"area\", id: String(member.id), area: [] });\n      archived.push(String(member.id));","neu":"      archived.push(String(member.id));","expect":"随区归档的块同时摘区（restore 后不会悬空）"},
  {"name":"M184 区定义节点不进投影","file":"lib/area-table.mjs","old":"  for (const node of list) {","neu":"  for (const node of []) {","expect":"区表：夹具的 areaDef 节点进投影"},
  {"name":"M185 失败态缓存不重算","file":"organs/areas.mjs","old":"    if (ledger.loaded) cache = { at: now(), value };","neu":"    cache = { at: now(), value };","expect":"图恢复后区表立即重算（失败态不缓存）"},
  {"name":"M186 retitle 不改 key","file":"organs/ledger.mjs","old":"      dropKeyPointer(node);\n      node.key = key;","neu":"      dropKeyPointer(node);\n      void key;","expect":"retitle 改 key"},
  {"name":"M187 retitle 不释放旧 key","file":"organs/ledger.mjs","old":"      dropKeyPointer(node);\n      node.key = key;","neu":"      node.key = key;","expect":"retitle 后旧 key 释放"},
  {"name":"M189 weight 不落盘","file":"domains/intake.mjs","old":"      weight,","neu":"      weight: 0.5,","expect":"weight 落盘"},
  {"name":"M190 kind 不落盘","file":"domains/intake.mjs","old":"      kind: args.kind,","neu":"      kind: \"decision\",","expect":"kind 落盘"},
  {"name":"M191 读不到仍给 undefined","file":"tools/read.mjs","old":"          node: bodyHidden ? { ...node, body: \"\" } : node ?? null,","neu":"          node: bodyHidden ? { ...node, body: \"\" } : node,","expect":"读不存在的 id 返回 null（不是 undefined）"},
  {"name":"M192 缺 kind 放行","file":"domains/intake.mjs","old":"    if (!isNodeKind(args.kind)) {","neu":"    if (false) {","expect":"缺 kind 抛错（fail-closed）"},
  {"name":"M193 limit NaN 放开上限","file":"tools/search.mjs","old":"        if (!Number.isInteger(requested) || requested < 1) {","neu":"        if (false) {","expect":"limit 非数字给明确错误"},
  {"name":"M194 空 scope 不过滤（工具层）","file":"tools/search.mjs","old":"        if (typeof args.scope === \"string\" && args.scope.trim().length === 0) {","neu":"        if (typeof args.scope === \"string\" && args.scope.trim().length === 0 && false) {","expect":"空 scope 被拒（工具层不再折成省略）"},
  {"name":"M195 scope 非字符串不报错","file":"tools/search.mjs","old":"        if (args.scope !== undefined && typeof args.scope !== \"string\") {","neu":"        if (false) {","expect":"scope 传非字符串给明确错误"},
  {"name":"M196 tags 非数组不报错","file":"tools/write.mjs","old":"          args.tags !== undefined &&\n          (!Array.isArray(args.tags) || args.tags.some((tag) => typeof tag !== \"string\"))","neu":"          false","expect":"tags 传字符串给明确错误，不崩"},
  {"name":"M197 terms 非数组不报错","file":"tools/search.mjs","old":"          args.terms !== undefined &&\n          (!Array.isArray(args.terms) || args.terms.some((x) => typeof x !== \"string\"))","neu":"          false","expect":"terms 传非数组给明确错误"},
  {"name":"M199 取代方式读不出","file":"organs/ledger.mjs","old":"        replacedByKind = String(own.kind ?? other.replacesKind ?? \"\");","neu":"        replacedByKind = \"\";","expect":"取代方式读得出来（新端 compact、旧端 replacedByKind）"},
  {"name":"M200 held 不落 tested","file":"organs/ledger.mjs","old":"      node.tested = verdict === \"held\" || verdict === \"broken\";","neu":"      node.tested = false;","expect":"held 的教训 tested=true"},
  {"name":"M201 bump 恒 false","file":"organs/ledger.mjs","old":"  function bump(id, field) {","neu":"  function bump(id, field) {\n    return false;","expect":"bump 命中节点"},
  {"name":"M202 未知结构操作也收留","file":"organs/ledger.mjs","old":"    throw new Error(\n      `未知的结构操作：${JSON.stringify(op.t)}。使用计数不是操作——用 bump(id, \"cite\"|\"miss\"|\"touch\")。`,\n    );","neu":"    return op;","expect":"cite/touch/miss/naked 不再是结构操作"},
  {"name":"M203 坏 tags 不归一","file":"lib/model.mjs","old":"  node.tags = Array.isArray(node.tags)\n    ? node.tags.map((tag) => String(tag))\n    : typeof node.tags === \"string\" && node.tags.trim().length > 0\n      ? [node.tags.trim()]\n      : [];","neu":"  node.tags = node.tags;","expect":"坏 tags 读取归一化"},
  {"name":"M204 丢了写不提示","file":"organs/ledger.mjs","old":"    if (recoveredFromBak) {","neu":"    if (false) {","expect":"恢复后自检行说明丢了最后一次写"},
  {"name":"M205 主文件不修好","file":"organs/ledger.mjs","old":"          writeTextAtomicChecked(graphPath, serializeGraph(snapshot()), readSha, { backup: false });","neu":"          void 0;","expect":"恢复后主文件已修好（下一次写不会备份坏文件）"},
  {"name":"M206 非法 status 不收留","file":"organs/ledger.mjs","old":"        node.status = ACTIVE;","neu":"        void 0;","expect":"非法 status 被按 active 收留"},
  {"name":"M207 结构写不通知","file":"organs/ledger.mjs","old":"      for (const op of ops) notify(op);","neu":"      void ops;","expect":"结构写成功后同步通知一次"},
  {"name":"M209 批量跳过 status 操作","file":"organs/ledger.mjs","old":"      for (const op of ops) applyOperation(op);","neu":"      for (const op of ops.filter((x) => x.t !== \"status\")) applyOperation(op);","expect":"批量变更一次生效"},
  {"name":"M210 批量不落盘","file":"organs/ledger.mjs","old":"      writeGraphChecked();","neu":"      void 0;","expect":"批量变更一次落盘"},
  {"name":"M211 结果只给两条","file":"domains/recall.mjs","old":"    const picked = visibleScored.slice(0, limit);","neu":"    const picked = visibleScored.slice(0, Math.min(limit, 2));","expect":"无配额：3 条同族全出"},
  {"name":"M212 权重不参与","file":"lib/scoring.mjs","old":"  const weight = Number.isFinite(node.weight) ? node.weight : 0.5;","neu":"  const weight = 0.5;","expect":"同等相关下高权重排前（逆着时间戳偏差）"},
  {"name":"M213 删长度归一","file":"domains/recall.mjs","old":"        const norm = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.dl) / avgDl));","neu":"        const norm = tf;","expect":"短而准的排在长而散的前面"},
  {"name":"M214 单字也进 token","file":"lib/text.mjs","old":"    for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);","neu":"    for (let i = 0; i + 1 < chars.length; i += 1) { out.add(chars[i] + chars[i + 1]); out.add(chars[i]); }","expect":"只共享单字不应命中"},
  {"name":"M215 英文不算 ASCII","file":"lib/text.mjs","old":"const ASCII_TOKEN = /^[a-z0-9_]+$/;","neu":"const ASCII_TOKEN = /^$/;","expect":"英文词边界：api 不命中 rapid"},
  {"name":"M216 英文词边界失效","file":"lib/text.mjs","old":"    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) count += 1;","neu":"    if (false) count += 1;","expect":"英文整词仍然命中"},
  {"name":"M218 scope 空结果不解释","file":"domains/recall.mjs","old":"    if (scoped.length === 0) {","neu":"    if (false) {","expect":"scope 过滤后空结果：hint 说 scope"},
  {"name":"M219 不可召回区也进默认召回","file":"lib/area-table.mjs","old":"    if (def.recallable) recallableIds.push(name);","neu":"    recallableIds.push(name);","expect":"改不可召回后不再默认可见"},
  {"name":"M269 被挡条数按存量算","file":"domains/recall.mjs","old":"    const hiddenMatches = hiddenMatched.length;","neu":"    const hiddenMatches = live.length - pool.length;","expect":"无关查询与点名区都不报被挡条数"},
  {"name":"M270 额度外的被挡命中也报","file":"domains/recall.mjs","old":"    const hiddenMatched = board.filter((item) => !visible(item.node));","neu":"    const hiddenMatched = scored.filter((item) => !visible(item.node));","expect":"被挡命中在结果额度外时不报"},
  {"name":"M271 榜上不取被挡命中","file":"domains/recall.mjs","old":"    const board = scored.slice(0, limit);","neu":"    const board = scored.slice(0, 0);","expect":"被挡命中在额度内时照报"},
  {"name":"M272 旧表在读也报缺表","file":"lib/mutation-table.mjs","old":"  if (typeof tableText === \"string\") return { required: true, tableText };","neu":"  if (false) return { required: true, tableText };","expect":"缺表判定：旧表在读 → 返回表文本"},
  {"name":"M273 harness 扫描反了","file":"lib/affected.mjs","old":"    .filter((item) => !String(item?.text ?? \"\").includes('\"../harness.mjs\"'))","neu":"    .filter((item) => String(item?.text ?? \"\").includes('\"../harness.mjs\"'))","expect":"每个套件都 import harness：合成样本缺一条会被点出"},
  {"name":"M274 归属表把 suite-list 当闭包","file":"lib/test-owners.mjs","old":"  [\"tests/suite-list.mjs\", \"full\"],","neu":"  [\"tests/suite-list.mjs\", [\"guards\"]],","expect":"改 suite-list（映射表）按全量"},
  {"name":"M275 没改表也要求差分","file":"lib/mutation-table.mjs","old":"  if (!touched || since === null || since === undefined) return { required: false };","neu":"  if (since === null || since === undefined) return { required: false };","expect":"缺表判定：没改表不要求差分"},
  {"name":"M276 缺表不报错","file":"lib/mutation-table.mjs","old":"    fatal: `!! 批次里没有 tests/mutate-check.mjs，无法做表差分：${since}`,","neu":"    fatal: undefined,","expect":"缺表判定：改表但旧表读不到 → 报错退出"},
  {"name":"M277 备份漏一整层","file":"lib/backup.mjs","old":"      if (entry.isDirectory()) walk(full, rel);","neu":"      if (entry.isDirectory()) { if (entry.name !== \"tools\") walk(full, rel); continue; }","expect":"备份覆盖全部代码文件（聚合）"},
  {"name":"M280 器官导出非 create","file":"organs/ledger.mjs","old":"export function createLedger({ graphPath, now = () => new Date().toISOString(), isAlive = pidAlive }) {","neu":"export const OOPS = 1;\nexport function createLedger({ graphPath, now = () => new Date().toISOString(), isAlive = pidAlive }) {","expect":"器官只导出 create*（聚合）"},
  {"name":"M281 域导出非 create","file":"domains/intake.mjs","old":"export function createIntake({ ledger, areas, now = () => new Date().toISOString() }) {","neu":"export const OOPS = 1;\nexport function createIntake({ ledger, areas, now = () => new Date().toISOString() }) {","expect":"域只导出 create*（聚合）"},
  {"name":"M833 头注释依赖解析失效","file":"lib/policy-scan.mjs","old":"    if (names.length > 0) claims.push({ target: parsed[1], names });","neu":"    if (false) claims.push({ target: parsed[1], names });","expect":"头注释依赖：合成注释能解析出目标与方法"},
  {"name":"M504 注释点名已删的 lib 文件","file":"domains/intake.mjs","old":"// 依赖：ledger 的 byKeyOf/live/append、areas 的 classify、lib/model 的 normKey。","neu":"// 依赖：ledger 的 byKeyOf/live/append、areas 的 classify、lib/replay 的 normKey。","expect":"头注释点名的 lib 文件存在且含该符号"},
  {"name":"M282 工具持有索引","file":"tools/cite.mjs","old":"// 引用申报：memory_cite。","neu":"const nodes = 1;\n// 引用申报：memory_cite。","expect":"工具域不持有索引（聚合）"},
  {"name":"M832 工具 import index 的规则失效","file":"lib/policy-scan.mjs","old":"  return badImports;","neu":"  return [];","expect":"工具 import index 的规则能抓住注入（合成）"},
  {"name":"M284 工具 import 器官","file":"tools/cite.mjs","old":"// 引用申报：memory_cite。","neu":"import { createLedger } from \"../organs/ledger.mjs\";\n// 引用申报：memory_cite。","expect":"工具不 import 器官（聚合）"},
  {"name":"M285 边界层 import 器官","file":"wire/host-edge.mjs","old":"//   projectionWired 会说真话（状态行据此报一句）。","neu":"import { createLedger } from \"../organs/ledger.mjs\";\n//   projectionWired 会说真话（状态行据此报一句）。","expect":"边界层不 import 器官或 index（聚合）"},
  {"name":"M287 套件断言被误剔出覆盖","file":"lib/mutation-summary.mjs","old":"    if (known.has(name)) covered.push(name);\n    else stray.push(name);","neu":"    stray.push(name);","expect":"覆盖只收套件断言"},
  {"name":"M288 粘行检查认不出「|：」","file":"lib/changelog.mjs","old":"    if (/\\|[:：]/.test(line)) bad.push(","neu":"    if (/\\|%%/.test(line)) bad.push(","expect":"变更记录粘行会被认出"},
  {"name":"M289 正常行被误报成粘行","file":"lib/changelog.mjs","old":"    if (/\\|[:：]/.test(line)) bad.push(","neu":"    if (/\\|/.test(line)) bad.push(","expect":"变更记录正常行不误报"},
  {"name":"M290 手改变更记录也放行","file":"lib/changelog-guard.mjs","old":"const rowCount = (text) => text.split(/\\r?\\n/).filter(isDateRow).length;","neu":"const rowCount = () => 0;","expect":"变更记录拒绝新增日期行"},
  {"name":"M291 改字也被拦","file":"lib/changelog-guard.mjs","old":"    return rowCount(next) === rowCount(current) ? undefined : DENY;","neu":"    return DENY;","expect":"变更记录改字放行"},
  {"name":"M293 整篇覆写不拦","file":"lib/changelog-guard.mjs","old":"    if (execution.name === \"write\") return DENY;","neu":"    if (false) return DENY;","expect":"变更记录整篇覆写被拒"},
  {"name":"M294 空层不点名","file":"lib/layers.mjs","old":"  return entries.filter((entry) => Number(entry.count) === 0).map((entry) => entry.dir);","neu":"  return [];","expect":"空层或缺目录会被点出"},
  {"name":"M310 数据文件当测试脚本","file":"lib/affected.mjs","old":"  if (scripts.length !== changedTests.length) changedTests = scripts;","neu":"  void scripts;","expect":"改套件文件只跑该套件（不回全量）"},
  {"name":"M312 回合类型不落盘","file":"organs/turn-kind.mjs","old":"      appendText(logPath, `${JSON.stringify(record)}\\n`);","neu":"      void record;","expect":"turnkind：日志落盘"},
  {"name":"M313 验证型不优先","file":"lib/turn-kind.mjs","old":"  candidates.sort((a, b) => rank(a.kind.id) - rank(b.kind.id) || b.hits.length - a.hits.length);","neu":"  candidates.sort((a, b) => rank(b.kind.id) - rank(a.kind.id) || b.hits.length - a.hits.length);","expect":"分类：审查优先于产出"},
  {"name":"M314 失败命令也算确认","file":"lib/confirm.mjs","old":"    const ok = String(event?.data?.kind ?? \"\") === \"success\" && KIND_LABELS[kind] !== undefined;","neu":"    const ok = true;","expect":"命令折叠：失败不落确认"},
  {"name":"M315 缺文件不说缺","file":"lib/inject.mjs","old":"  return `【${flat(label)}缺失】读不到 ${shown}${flat(detail ? `（${detail}）` : \"\")}。规则不在上下文里，涉及边界时先停下确认。`;","neu":"  return \"\";","expect":"协议缺失有提示"},
  {"name":"M316 未知数据文件不回落","file":"lib/affected.mjs","old":"  if (dataOnly.length > 0) return { full: true, suites: [] };","neu":"  if (false) return { full: true, suites: [] };","expect":"未知数据文件回落全量"},
  {"name":"M317 映射表也当夹具","file":"lib/affected.mjs","old":"  const IGNORED_DATA = new Set([\"tests/assertion-map.json\"]);","neu":"  const IGNORED_DATA = new Set();","expect":"映射表本身不算数据夹具"},
  {"name":"M295 建边不记 linked","file":"domains/relations.mjs","old":"        linked.push(to);","neu":"        void to;","expect":"建边成功"},
  {"name":"M296 扇出只连第一条","file":"domains/relations.mjs","old":"      for (const to of [...new Set(list)]) {","neu":"      for (const to of [...new Set(list)].slice(0, 1)) {","expect":"一次扇出多条"},
  {"name":"M297 不存在的 id 当活节点","file":"domains/relations.mjs","old":"        const target = to.length === 0 ? undefined : ledger.get(to);","neu":"        const target = to.length === 0 ? undefined : (ledger.get(to) ?? { status: \"active\" });","expect":"指向不存在的 id 被跳过"},
  {"name":"M300 同 key 取代也报重复","file":"domains/intake.mjs","old":"    if (activeId !== undefined && supersedes !== activeId) {","neu":"    if (activeId !== undefined) {","expect":"supersedes 写入成功"},
  {"name":"M301 重复返回指错的现存版本","file":"domains/intake.mjs","old":"          id: activeId,","neu":"          id: activeId + \"-x\",","expect":"不能反复替换已被取代的旧版本"},
  {"name":"M304 好行被过滤掉","file":"lib/diary-write.mjs","old":"  return { rows, bad };","neu":"  return { rows: rows.filter((row) => row.id !== \"d-good\"), bad };","expect":"插件读：好行照常留下"},
  {"name":"M305 原子写不存 .bak","file":"lib/atomic.mjs","old":"  if (backup && existsSync(path)) {","neu":"  if (false) {","expect":"原子写：旧内容进 .bak"},
  {"name":"M306 正文不写进条目","file":"organs/diary-write.mjs","old":"  const content = `时间：${ts}\\n一句话：${cleanHook}\\n\\n${text.length > 0 ? `${text}\\n` : \"\"}`;","neu":"  const content = `时间：${ts}\\n一句话：${cleanHook}\\n\\n`;","expect":"日记正文一次写全"},
  {"name":"M307 索引行 author 写死","file":"organs/diary-write.mjs","old":"  const row = { id, file, ts, hook: cleanHook, author: String(author || \"unknown\") };","neu":"  const row = { id, file, ts, hook: cleanHook, author: \"unknown\" };","expect":"日记索引行带 hook 与 author"},
  {"name":"M309 回滚不删孤儿正文","file":"organs/diary-write.mjs","old":"      rmSync(path, { force: true });","neu":"      void path;","expect":"回滚后没有留下孤儿正文"},
  {"name":"M221 点名不可召回区无效","file":"domains/recall.mjs","old":"      if (requestedSet.size > 0) return list.some((id) => requestedSet.has(id));","neu":"      if (requestedSet.size > 0) return false;","expect":"点名不可召回区后能查到"},
  {"name":"M222 代码新了不报未重载","file":"lib/code-freshness.mjs","old":"  if (isInstanceFresh({ loadedAt, newest })) return \"\";","neu":"  if (true) return \"\";","expect":"代码比实例新时报未重载"},
  {"name":"M406 实例新鲜判定恒真","file":"lib/code-freshness.mjs","old":"  return Number.isFinite(loadedAt) && Number.isFinite(newest) && newest <= loadedAt + slack;","neu":"  return true;","expect":"实例新鲜：超过容差算旧"},
  {"name":"M223 读不到最新 mtime","file":"lib/code-freshness.mjs","old":"    return stat.isFile() ? stat.mtimeMs : 0;","neu":"    return 0;","expect":"能读到代码树的最新 mtime"},
  {"name":"M225 append 覆盖写","file":"lib/text-io.mjs","old":"  appendFileSync(path, encodeUtf8(text, path), \"utf8\");","neu":"  writeFileSync(path, encodeUtf8(text, path), \"utf8\");","expect":"appendText 追加 UTF-8"},
  {"name":"M226 可召回区全不可见","file":"lib/area-table.mjs","old":"    if (def.recallable) recallableIds.push(name);","neu":"    if (false) recallableIds.push(name);","expect":"可召回区默认可见"},
  {"name":"M227 归档的区定义也进表","file":"lib/area-table.mjs","old":"    if (node.status !== ACTIVE) continue;","neu":"    if (false) continue;","expect":"迁移：removed 里的是归档区，不进表"},
  {"name":"M711 区名不做 NFKC","file":"lib/area-table.mjs","old":"  return String(raw ?? \"\").normalize(\"NFKC\").trim();","neu":"  return String(raw ?? \"\").trim();","expect":"全角同名建区回已存在（force 也不行）"},
  {"name":"M228 插件导入网络模块","file":"lib/stamp.mjs","old":"export function localStamp(date = new Date()) {","neu":"import http from \"node:http\";\nexport function localStamp(date = new Date()) {","expect":"插件不导入网络模块"},
  {"name":"M229 docOnly 也要标识符","file":"lib/params-check.mjs","old":"    if (spec?.docOnly === true) continue;","neu":"    if (false) continue;","expect":"params.json 的 docOnly 条目不校验（合成）"},
  {"name":"M231 未登记开关不报","file":"lib/switch-check.mjs","old":"    if (known === undefined) {","neu":"    if (false) {","expect":"代码里没登记的开关会被点出来"},
  {"name":"M232 文档承诺不核对","file":"lib/switch-check.mjs","old":"      if (env[hit[0]] === undefined) problems.push(`文档承诺了没登记的 env：${hit[0]}（${doc}）`);","neu":"      if (false) void 0;","expect":"文档承诺了没登记的开关会被点出来"},
  {"name":"M233 两段读留缝也放行","file":"lib/write-guard.mjs","old":"    if (from > reach + 1) break;","neu":"    if (from > reach) break;","expect":"两段读覆盖全文即可覆写"},
  {"name":"M234 全文读也当作有缺口","file":"lib/write-guard.mjs","old":"    const gap = firstUnreadLine(seen.windows, total);","neu":"    const gap = total;","expect":"单次全文读仍可覆写"},
  {"name":"M236 闭包内不触发重载","file":"lib/change-set.mjs","old":"  return runtime.has(file);","neu":"  return false;","expect":"闭包内文件：需要重载"},
  {"name":"M237 files 也算运行期字段","file":"lib/change-set.mjs","old":"const PKG_RUNTIME_FIELDS = [\"main\", \"exports\", \"dsh\", \"type\", \"dependencies\", \"peerDependencies\"];","neu":"const PKG_RUNTIME_FIELDS = [\"main\", \"exports\", \"dsh\", \"type\", \"dependencies\", \"peerDependencies\", \"files\"];","expect":"package.json 只认运行期字段：改 version/files 指纹不变、改 exports 指纹变"},
  {"name":"M238 升级清单丢一项","file":"lib/upgrade.mjs","old":"export const UPGRADE_CHECKS = [\"doc-check\", \"params\", \"selftest\", \"check-injection\"];","neu":"export const UPGRADE_CHECKS = [\"doc-check\", \"params\", \"selftest\"];","expect":"升级清单：四项名字与四条实机逐条对得上"},
  {"name":"M239 成功后不写 baseline","file":"gate.mjs","old":"        writeBaseline(baselinePath, { files: current, entrySurface: await surfaceHash(), mutation: savedMutation, pkgRuntime: pkgNow });","neu":"        void baselinePath;","expect":"成功后写新 baseline"},
  {"name":"M240 无改动不查文档","file":"gate.mjs","old":"    const docOk = runStep(\"doc-check\", [join(pluginDir, \"sync-docs.mjs\"), \"--check\"]) === 0;","neu":"    const docOk = true;","expect":"无改动时不跑 selftest/变异，但仍查文档"},
  {"name":"M241 反向边失效","file":"lib/import-graph.mjs","old":"    if (deps.includes(file)) out.push(from);","neu":"    if (false) out.push(from);","expect":"导入反向边：a 的直接 importer 是 b"},
  {"name":"M242 闭包不下传","file":"lib/import-graph.mjs","old":"    for (const importer of importersOf(graph, file)) {","neu":"    for (const importer of []) {","expect":"闭包：a 的下游含 b 与 c，不含 d"},
  {"name":"M243 入口变了不全量","file":"lib/import-graph.mjs","old":"      if (entrySurfaceChanged) {","neu":"      if (false) {","expect":"入口的基变了：全量"},
  {"name":"M244 受影响集过滤清空","file":"lib/mutation-table.mjs","old":"  return mutations.filter((mutation) => set.has(mutation.file));","neu":"  return [];","expect":"变异过滤：只留下目标文件在受影响集里的"},
  {"name":"M245 全量返回空","file":"lib/mutation-table.mjs","old":"  if (full) return mutations;","neu":"  if (full) return [];","expect":"选中集：全量直接返回全部"},
  {"name":"M246 旧表缺失当无差分","file":"lib/mutation-table.mjs","old":"  if (oldText === null || oldText === undefined) return null;","neu":"  return [];","expect":"表差分：旧表缺失时返回 null"},
  {"name":"M247 无隐藏也出尾注","file":"lib/format.mjs","old":"    value.hiddenMatches > 0 && value.areaRequested !== true","neu":"    value.hiddenMatches >= 0 && value.areaRequested !== true","expect":"没有隐藏条目就没有尾注"},
  {"name":"M248 不可召回区不标不可见","file":"domains/intake.mjs","old":"    const hiddenByDefault = areaList.some((areaId) => !table.recallableIds.includes(areaId));","neu":"    const hiddenByDefault = areaList.length > 0 && areaList.every((areaId) => table.recallableIds.includes(areaId));","expect":"写进不可召回区的结果标记默认不可见"},
  {"name":"M249 失败不写摘要","file":"gate.mjs","old":"  if (ok) return null;","neu":"  return null;","expect":"gate 失败写出摘要文件（含 FAIL 详情）"},
  {"name":"M250 尾注不点名","file":"lib/format.mjs","old":"  const hiddenNames = Array.isArray(value.hiddenMatchAreas) && value.hiddenMatchAreas.length > 0 ? value.hiddenMatchAreas.join(\"、\") : \"没查的专项区\";","neu":"  const hiddenNames = \"没查的专项区\";","expect":"尾注点名被挡住的具体区"},
  {"name":"M251 不可召回区不渲染提示","file":"tools/write.mjs","old":"              value.hiddenByDefault === true","neu":"              false","expect":"不可召回区写入的渲染带提示"},
  {"name":"M252 可召回区也标不可见","file":"domains/intake.mjs","old":"    const hiddenByDefault = areaList.some((areaId) => !table.recallableIds.includes(areaId));","neu":"    const hiddenByDefault = areaList.length > 0;","expect":"写公共区不带默认不可见标记"},
  {"name":"M712 默认召回不看 recallable","file":"domains/recall.mjs","old":"      return list.every((id) => recallable.has(id));","neu":"      return true;","expect":"混入不可召回区后默认整条不召回"},
  {"name":"M713 remove 不归档区定义","file":"organs/ledger.mjs","old":"      existing.status = ARCHIVED;","neu":"      existing.status = ACTIVE;","expect":"移除区只归档定义节点"},
  {"name":"M253 检索结果丢被挡区","file":"tools/search.mjs","old":"          hiddenMatchAreas: out.hiddenMatchAreas ?? [],","neu":"          hiddenMatchAreas: [],","expect":"检索结果的被挡区穿透到工具层"},
  {"name":"M255 非 active 也能 retitle","file":"organs/ledger.mjs","old":"      if (node.status !== ACTIVE) {\n        throw new Error(`retitle 只作用于 active 节点：${String(op.id)} 当前是 ${node.status}`);","neu":"      if (false) {\n        throw new Error(`retitle 只作用于 active 节点：${String(op.id)} 当前是 ${node.status}`);","expect":"retitle 非 active 被拒"},
  {"name":"M256 通知期间允许再写","file":"organs/ledger.mjs","old":"    if (notifying) {\n      throw new Error(\"store 通知期间不得再写入（回调只准失效，不许写）\");","neu":"    if (false) {\n      throw new Error(\"store 通知期间不得再写入（回调只准失效，不许写）\");","expect":"回调里再 append 被拒"},
  {"name":"M257 --body - 不读 stdin","file":"diary.mjs","old":"    if (body === \"-\") body = readStdin();","neu":"    if (false) body = readStdin();","expect":"diary add --body - 读 stdin（标题与正文都在）"},
  {"name":"M258 审阅门不看请求","file":"lib/recall-gate.mjs","old":"      if (waiting !== undefined) {","neu":"      if (false) {","expect":"有待回顾请求时 write 被拒"},
  {"name":"M259 启动子代理不清账","file":"lib/recall-gate.mjs","old":"        review.clear(sessionId);","neu":"        void 0;","expect":"启动子代理后 write 放行（启动即算完成）"},
  {"name":"M260 清账不落盘","file":"organs/review-requests.mjs","old":"    if (removed > 0) save(kept);","neu":"    void 0;","expect":"请求文件在启动子代理后清空"},
  {"name":"M265 传了 area 仍出尾注","file":"lib/format.mjs","old":"    value.hiddenMatches > 0 && value.areaRequested !== true","neu":"    value.hiddenMatches > 0","expect":"传了 area 就不出尾注"},
  {"name":"M266 丢弃 areaRequested","file":"tools/search.mjs","old":"          areaRequested: out.areaRequested === true,","neu":"          areaRequested: false,","expect":"area 检索结果带 areaRequested 标记"},
  {"name":"M267 坏文件不标记","file":"organs/review-requests.mjs","old":"      broken = true;","neu":"      broken = false;","expect":"坏文件会被标记（门放行）"},
  {"name":"M268 坏文件读成有请求","file":"organs/review-requests.mjs","old":"    } catch {\n      broken = true;\n      return [];","neu":"    } catch {\n      broken = true;\n      return [{ id: \"x\", sessionId: \"x\", ts: \"\" }];","expect":"坏文件时读成空请求"},
  {"name":"M318 不可判定不再拦","file":"lib/verify/plan.mjs","old":"  if (full && unjudgeable.length > 0 && allowFull === null) {","neu":"  if (false) {","expect":"不可判定要停"},
  {"name":"M319 零选中一律放行","file":"lib/verify/plan.mjs","old":"  if (selectedCount === 0) {","neu":"  if (false) {","expect":"零选中且含代码改动要停"},
  {"name":"M321 catalog 不认套件头","file":"lib/verify/catalog.mjs","old":"    if (header) {","neu":"    if (false) {","expect":"catalog 与现文本解析结果一致"},
  {"name":"M323 崩溃不标记","file":"lib/verify/report.mjs","old":"      crashed: run.crashed === true,","neu":"      crashed: false,","expect":"JSON 有 crashed 字段"},
  {"name":"M324 套件通过数记 0","file":"lib/verify/report.mjs","old":"      passed: run.passed,","neu":"      passed: 0,","expect":"文本与 JSON 失败数一致"},
  {"name":"M326 工具坏降成红","file":"lib/verify/refuse.mjs","old":"  return { code: 2,","neu":"  return { code: 1,","expect":"verify 工具坏 exit 2"},
  {"name":"M327 gate 不报 verify 步骤","file":"lib/gate-report.mjs","old":"  const status = run(\"verify\", [selftestPath, ...extraArgs], outPath);","neu":"  const status = run(\"selftest\", [selftestPath, ...extraArgs], outPath);","expect":"改代码：doc-check + verify + 选择性变异都跑"},
  {"name":"M401 任务崩了也报内容错","file":"lib/verify/refuse.mjs","old":"  if (crashed > 0) return 2;","neu":"  if (crashed > 0) return 1;","expect":"变异退出码：内容错=1、判不了=2"},
  {"name":"M331 allow-full 不转发","file":"lib/gate-steps.mjs","old":"  if (allowFull !== null) args.push(allowFull);","neu":"  if (false) args.push(allowFull);","expect":"gate 转发显式 --allow-full"},
  {"name":"M332 命中判定改反","file":"lib/verify/judge.mjs","old":"  const hit = failures.some((name) => name === expect);","neu":"  const hit = failures.some((name) => name !== expect);","expect":"变异判定：只认精确 expect"},
  {"name":"M333 命中之外也算命中","file":"lib/verify/judge.mjs","old":"  const others = failures.filter((name) => name !== expect);","neu":"  const others = failures.filter(() => true);","expect":"变异判定：只认精确 expect"},
  {"name":"M334 金丝雀判定反了","file":"lib/verify/judge.mjs","old":"  if (expected === \"survived\") return { ok: hit === false };","neu":"  if (expected === \"survived\") return { ok: hit === true };","expect":"金丝雀判定：kill 要命中、survive 要未命中"},
  {"name":"M336 池不执行停止条件","file":"lib/verify/pool.mjs","old":"                if (stopOn(results[i], i)) stopped = true;","neu":"                if (false) stopped = true;","expect":"runPool：停止后不再派发"},
  {"name":"M338 回退取文本关闭","file":"lib/host-text.mjs","old":"      if (!type.includes(\"user\") || !type.includes(\"message\")) continue;","neu":"      if (true) continue;","expect":"从 session 事件里取 user 文本"},
  {"name":"M339 判错命令只注册三条","file":"wire/host-edge.mjs","old":"      for (const kind of correctableKinds()) {","neu":"      for (const kind of correctableKinds().slice(0, 3)) {","expect":"六条判错命令都注册了"},
  {"name":"M340 投影缺失不报","file":"index.js","old":"      projectionsMissing: !badge.projectionWired,","neu":"      projectionsMissing: false,","expect":"没有投影服务时状态行报一句"},
  {"name":"M341 事件排序后再哈希","file":"lib/entry-surface.mjs","old":"  return JSON.stringify({ tools, events, sections, context });","neu":"  return JSON.stringify({ tools, events: events.slice().sort(), sections, context });","expect":"事件顺序变了 → 基变"},
  {"name":"M342 文件名校验短路","file":"lib/diary-write.mjs","old":"    typeof file === \"string\" &&","neu":"    typeof file === \"string\" ||","expect":"插件读：坏 id/file 行不算存在"},
  {"name":"M343 状态行塞日记行","file":"index.js","old":"      stats: statsLine(),","neu":"      stats: statsLine() + \" 日记：1 条\",","expect":"写完日记后系统提示里仍无日记行"},
  {"name":"M344 坏 id 不留记录","file":"domains/relations.mjs","old":"          rejected.push({ id: to || \"(空)\", reason: \"不存在\" });\n          continue;","neu":"          continue;","expect":"批量里坏的 id 只跳过、不中断"},
  {"name":"M345 状态行不报机器类型","file":"organs/turn-kind.mjs","old":"    return withRulesNote(`本轮类型（机器粗判）：${item.label}（依据：${item.evidence.join(\"、\")}）；预算：${item.budget}。判错直接说。`);","neu":"    return \"\";","expect":"状态行含机器类型"},
  {"name":"M346 空 pre-step 写 unknown","file":"organs/turn-kind.mjs","old":"    if (value.trim().length === 0) return;","neu":"    if (false) return;","expect":"空 pre-step 不写 unknown"},
  {"name":"M347 重载后不补算","file":"organs/turn-kind.mjs","old":"    if (item === undefined) {\n      // 热重载会清空内存 map：用 session 最后一条 user 消息补算，否则整个回合都看不到提示。\n      const value = String(text ?? \"\").trim();\n      if (value.length === 0) return \"\";\n      item = { turn: 0, text: value.slice(0, 1000), ...safeClassify(value) };\n      kinds.set(id, item);\n      prune(kinds, MAP_MAX);\n    }","neu":"    if (item === undefined) return \"\";","expect":"重载后从 session 补出类型"},
  {"name":"M348 入口的基只记下游","file":"lib/import-graph.mjs","old":"      files.add(file);\n      continue;\n    }\n    files.add(file);","neu":"      continue;\n    }\n    files.add(file);","expect":"入口的基没变：只测入口自己"},
  {"name":"M349 空文本也回退","file":"lib/host-text.mjs","old":"      return contentText(event?.data?.message?.content ?? event?.data?.content);","neu":"      const text = contentText(event?.data?.message?.content ?? event?.data?.content);\n      if (text.trim().length > 0) return text;\n      continue;","expect":"最后一条 user 是空文本时不回退到上一轮（C-5）"},
  {"name":"M358 缺基线不再自己跑","file":"lib/verify/baseline.mjs","old":"  const fresh = runSelftest();","neu":"  const fresh = null;","expect":"基线：没传 --baseline 或路径读不到时都自己跑一轮"},
  {"name":"M359 参数基线读不到就报错","file":"lib/verify/baseline.mjs","old":"    if (given === null || given === undefined) {\n      // 读不到不立刻失败：自己跑一轮。UTF-16 的基线也走这条（text-io 会先点名编码）。\n    } else if (hasFailure(given)) {","neu":"    if (given === null || given === undefined) {\n      return { error: \"读不到基线\" };\n    } else if (hasFailure(given)) {","expect":"基线：没传 --baseline 或路径读不到时都自己跑一轮"},
  {"name":"M360 红基线也当基线","file":"lib/verify/baseline.mjs","old":"  if (hasFailure(fresh)) {","neu":"  if (false) {","expect":"基线：红了（参数给的或自动跑的）都不当基线"},
  {"name":"M361 不认 UTF-16","file":"lib/text-io.mjs","old":"  if (looksUtf16(bytes)) {","neu":"  if (false) {","expect":"文本解码：UTF-16 被点名（含无 BOM）"},
  {"name":"M362 在 selftest 里也递归跑","file":"lib/verify/baseline.mjs","old":"  if (busy) {","neu":"  if (false) {","expect":"基线：在 selftest 里不递归，改报缺基线"},
  {"name":"M363 快照太新也放行","file":"lib/verify/plan.mjs","old":"  if (selectedCount === 0 && table?.touched === true && table.sameAsSnapshot === true) {","neu":"  if (false) {","expect":"表差分算不出时停（快照太新）"},
  {"name":"M364 表没变也静默放行","file":"lib/verify/plan.mjs","old":"  if (selectedCount === 0 && table?.touched === true && table.diffCount === 0 && table.sameAsSnapshot !== true) {","neu":"  if (false) {","expect":"表条目没变时也要显式承认（运行器改动曾 0/367 绿）"},
  {"name":"M386 显式承认也不放行","file":"lib/verify/plan.mjs","old":"  if (selectedCount === 0 && allowFull !== null && allowFull.trim() !== \"\") {","neu":"  if (false) {","expect":"显式 --allow-full 时空选中放行并回显原因"},
  {"name":"M387 变异失败行抓不到","file":"lib/gate-report.mjs","old":"    if (/^- M/.test(line)) {","neu":"    if (/^- X/.test(line)) {","expect":"变异失败要点：只取 - M 行与 !! 块（块内到空行）"},
  {"name":"M388 变异输出不回文件","file":"gate.mjs","old":"      const mutationStatus = runStep(\"mutation:changed\", args, mutationOutPath);","neu":"      const mutationStatus = runStep(\"mutation:changed\", args);","expect":"变异步把输出收到文件（失败时有据可查）"},
  {"name":"M389 摘要里不带变异失败要点","file":"gate.mjs","old":"    const lines = mutationFailureLines(mutationOutPath);\n    parts.push(","neu":"    const lines = [];\n    parts.push(","expect":"失败摘要带失败变异名与错误块"},
  {"name":"M412 graph-check 不查 id 格式","file":"lib/graph-check.mjs","old":"      if (!ID_FORMAT.test(node.id)) add(\"other\", `${at} 的 id=${node.id} 不是 m_+uuid`);","neu":"      if (false) add(\"other\", `${at} 的 id=${node.id} 不是 m_+uuid`);","expect":"非 uuid id 会被点出来"},
  {"name":"M413 graph-check 不查断边","file":"lib/graph-check.mjs","old":"      if (isText(edge?.to) && !ids.has(edge.to)) {","neu":"      if (false) {","expect":"关系指向不存在的 id 会被点出来"},
  {"name":"M414 lib 写点扫描失效","file":"lib/layers.mjs","old":"    if (calls > 0 && !LIB_WRITERS.includes(rel)) problems.push(","neu":"    if (calls > 0) problems.push(","expect":"lib 里只有冻结名单在写盘（只准减少）"},
  {"name":"M366 任务崩了不算 crashed","file":"lib/verify/pool.mjs","old":"hit: false, crashed: true,","neu":"hit: false,","expect":"runPool：任务崩了标 crashed（不当没命中）"},
  {"name":"M367 stopOn 抛错就停池","file":"lib/verify/pool.mjs","old":"                if (results[i] !== null && typeof results[i] === \"object\") results[i].stopError = message;","neu":"                stopped = true;","expect":"runPool：stopOn 抛错当不停，池照常 resolve"},
  {"name":"M368 绿结论写成红","file":"lib/verify/refuse.mjs","old":"  const kind = code === 0 ? \"green\" : code === 1 ? \"red\" : \"tool-bad\";","neu":"  const kind = code === 0 ? \"red\" : code === 1 ? \"red\" : \"tool-bad\";","expect":"verify 结论行：三态各归其位"},
  {"name":"M382 并行度不按核数","file":"lib/verify/pool.mjs","old":"  return Math.max(1, Math.min(10, Math.floor(n) - 2));","neu":"  return 4;","expect":"并行度：按核数给、留两个核、封顶 10"},
  {"name":"M379 gate 默认也跑变异","file":"gate.mjs","old":"  mutation = false,","neu":"  mutation = true,","expect":"默认不跑变异"},
  {"name":"M518 取代补标回到事后扫描","file":"migrate.mjs","old":"const statusCount = { active: 0, superseded: 0, archived: 0 };","neu":"for (const n of nodes.values()) {\n  if (typeof n.replaces !== \"string\") continue;\n  const t = nodes.get(n.replaces);\n  if (t !== undefined && t.status === \"active\") t.status = \"superseded\";\n}\nconst statusCount = { active: 0, superseded: 0, archived: 0 };","expect":"migrate：复活过的节点不被取代标记吃掉"},
  {"name":"M519 坏回顾清单直接覆盖","file":"organs/review-requests.mjs","old":"    if (broken) {","neu":"    if (false) {","expect":"坏文件被覆盖前留了副本"},
  {"name":"M520 停用豁免 baseline","file":"lib/reload-guard.mjs","old":"    return args !== undefined && args.action === \"set_plugin\";","neu":"    return args !== undefined && args.action === \"set_plugin\" && args.enabled !== false;","expect":"重载守卫：停用不绕过 baseline 检查"},
  {"name":"M521 投影 reject 不回退","file":"wire/host-edge.mjs","old":"        if (wired !== undefined && typeof wired.catch === \"function\") {\n          wired.catch(() => {\n            projectionWired = false;\n          });\n        }","neu":"        if (wired !== undefined && typeof wired.catch === \"function\") {\n          wired.catch(() => {});\n        }","expect":"投影异步 reject：回退成没挂"},
  {"name":"M517 变异在跑也放行改源码","file":"lib/write-guard.mjs","old":"      if (lock.active && insidePlugin(target)) {","neu":"      if (false) {","expect":"变异在跑时拒改插件树"},
  {"name":"M512 动态 import 不查","file":"lib/policy-scan.mjs","old":"|\\bimport\\s*\\(\\s*[\"'`]([^\"'`]+)[\"'`]/gm;","neu":"|\\bimportX\\s*\\(\\s*[\"'`]([^\"'`]+)[\"'`]/gm;","expect":"动态 import 仍被检出"},
  {"name":"M515 不剥注释","file":"lib/policy-scan.mjs","old":"    const code = sanitize(src);","neu":"    const code = String(src ?? \"\");","expect":"行注释里的分号不算语句边界"},
  {"name":"M511 全览把状态文件当源码","file":"code-overview.mjs","old":"  .filter((name) => /\\.(mjs|js|json|yml)$/.test(name) && !name.startsWith(\".\"))","neu":"  .filter((name) => /\\.(mjs|js|json|yml)$/.test(name))","expect":"全览不含状态点文件"},
  {"name":"M410 改动集漏掉非代码输入","file":"lib/change-set.mjs","old":"    ...HASH_INPUT_FILES.filter((rel) => existsSync(join(pluginDir, rel))),","neu":"    ...HASH_INPUT_FILES.filter(() => false),","expect":"稳定树哈希跟着非代码输入变"},
  {"name":"M415 归属表漏 backup-selftest","file":"lib/test-owners.mjs","old":"  [\"tests/backup-selftest.mjs\", [\"guards\"]],","neu":"","expect":"不可达的测试脚本都在归属表里"},
  {"name":"M416 运行器被闭包","file":"lib/test-owners.mjs","old":"  [\"tests/mutate-check.mjs\", \"full\"],","neu":"  [\"tests/mutate-check.mjs\", [\"guards\"]],","expect":"归属表：full 条目按全量"},
  {"name":"M417 闭包指向存在但错误的套件","file":"lib/test-owners.mjs","old":"  [\"tests/diary-selftest.mjs\", [\"diary-cli\"]],","neu":"  [\"tests/diary-selftest.mjs\", [\"gate\"]],","expect":"归属表：闭包条目与真实 spawn 读者一致"},
  {"name":"M418 套件名写错也放行","file":"lib/affected.mjs","old":"    if (names.size === 0 || missing.length > 0) return { full: true, suites: [] };","neu":"    if (names.size === 0) return { full: true, suites: [] };","expect":"归属表：套件名不存在时回落全量"},
  {"name":"M420 插件管理守卫失效","file":"lib/plugin-manager-guard.mjs","old":"    if (!WRITE_ACTIONS.has(action)) return undefined;","neu":"    if (true) return undefined;","expect":"插件管理守卫：set_plugin 被拒"},
  {"name":"M421 write 撞同 key active 不拒","file":"organs/ledger.mjs","old":"            throw new Error(\n              `key 冲突：${index} 已有 active 节点 ${holder.id}；要替换它请走 supersedes，或先改掉另一条`,\n            );","neu":"            void 0;","expect":"write 撞同 key active 被拒（byKey 仍指原节点）"},
  {"name":"M422 retitle 超长放行","file":"organs/ledger.mjs","old":"      assertKeyShape(key);","neu":"      if (false) assertKeyShape(key);","expect":"retitle 的 key 超过 40 字被拒"},
  {"name":"M423 expect 名核对恒通过","file":"lib/verify/expects.mjs","old":"    if (expect.length === 0 || !known.has(expect)) problems.push({ name: String(m?.name ?? \"?\"), expect });","neu":"    if (false) problems.push({ name: String(m?.name ?? \"?\"), expect });","expect":"变异 expect 名不存在被点出"},
  {"name":"M425 判定器恒假也放行","file":"lib/verify/judge.mjs","old":"    judgeCapture({ failures: [\"甲\"], expect: \"甲\" }).hit === true &&","neu":"    judgeCapture({ failures: [\"甲\"], expect: \"甲\" }).hit === false &&","expect":"判定器活性检查通过"},
  {"name":"M426 编号重复不报","file":"lib/verify/expects.mjs","old":"      if (byId.has(id)) problems.push({ id, first: byId.get(id), name });","neu":"      if (false) problems.push({ id, first: byId.get(id), name });","expect":"变异编号重复被点出"},
  {"name":"M427 注入预算写回字面量","file":"lib/inject.mjs","old":"    budget: DEFAULT_BUDGET,","neu":"    budget: 6000,","expect":"注入预算只在 limits 一份"},
  {"name":"M429 patch 名常量写错","file":"lib/paths.mjs","old":"export const PATCH_FILE = \"cordis.patch.yml\";","neu":"export const PATCH_FILE = \"patch-renamed.yml\";","expect":"不写 cordis.patch.yml"},
  {"name":"M430 状态表漏掉 archived","file":"lib/node-tables.mjs","old":"const STATUSES = [\"active\", \"superseded\", \"archived\"];","neu":"const STATUSES = [\"active\", \"superseded\"];","expect":"状态表三态齐全"},
  {"name":"M530 页参数写回字面量","file":"tools/search.mjs","old":"const DEFAULT_LIMIT = SEARCH_DEFAULT_LIMIT;","neu":"const DEFAULT_LIMIT = 10;","expect":"页参数只在 limits 一处（10/20/8）"},
  {"name":"M534 缓存容量写回字面量","file":"organs/usage.mjs","old":"      prune(turns, MAP_MAX, (entry) => entry.pools.length > 0 || entry.recalled.size > 0 || entry.touched.size > 0 || entry.cited.size > 0);","neu":"      prune(turns, 512, (entry) => entry.pools.length > 0 || entry.recalled.size > 0 || entry.touched.size > 0 || entry.cited.size > 0);","expect":"缓存容量只在 limits 一处（512/60000/30000）"},
  {"name":"M533 键槽手拼 scope\\0key","file":"lib/graph-check.mjs","old":"      const slot = keyIndex(node.scope, node.key);","neu":"      const slot = `${node.scope}\\u0000${node.key}`;","expect":"key 槽只有 model.keyIndex 一处"},
  {"name":"M535 profile patch 不推绝对路径","file":"lib/paths.mjs","old":"  return dir === \"\" ? \"\" : join(dir, PATCH_FILE);","neu":"  return PATCH_FILE;","expect":"契约图：profile.patch 的 CLI 生产者返回绝对路径"},
  {"name":"M536 patch 改动不重载","file":"lib/change-set.mjs","old":"reload: \"always\"","neu":"reload: \"never\"","expect":"cordis.patch.yml 改动要重载（加载期输入）"},
  {"name":"M537 形状拼错不报","file":"lib/contracts.mjs","old":"    shape: \"session-id/v1\",","neu":"    shape: \"session-id/v2\",","expect":"契约图：表里的形状/归属/kind 都在白名单"},
  {"name":"M538 patch 分叉不报","file":"lib/status-text.mjs","old":"  if (pathKey(host) === pathKey(cli)) return \"\";","neu":"  if (true) return \"\";","expect":"patch 来源不一致要报"},
  {"name":"M539 消费者核不到不报","file":"lib/contracts.mjs","old":"    refs: [{ file: \"gate.mjs\", what: \"profilePatchPath 定位 patch\" },","neu":"    refs: [{},","expect":"契约图：消费者都真的接上"},
  {"name":"M540 data.root 环境覆盖失效","file":"lib/paths.mjs","old":"  if (fromEnv !== \"\") return resolve(fromEnv);","neu":"  if (false) return resolve(fromEnv);","expect":"契约冒烟：data.root"},
  {"name":"M541 路径比较不折大小写","file":"lib/guard-path.mjs","old":"  return process.platform === \"win32\" ? canon.toLowerCase() : canon;","neu":"  return canon;","expect":"契约冒烟：path.canon"},
  {"name":"M800 ps 命令丢掉编码前缀","file":"lib/ps-shell.mjs","old":"  return ENCODING_PREFIX + String(command ?? \"\");","neu":"  return String(command ?? \"\");","expect":"ps：命令串带编码前缀与文本 IO 默认值"},
  {"name":"M801 pwsh 守卫：命令位置嵌套 shell 拒收失效","file":"lib/pwsh-guard.mjs","old":"      return NESTED_SHELL_HINT;","neu":"      return undefined;","expect":"pwsh 守卫：命令位置的 pwsh 一律拒"},
  {"name":"M802 ps 不给新 agent 挂限制","file":"lib/ps-activate.mjs","old":"      const dispose = restrictOf(agent, { deny: [DENIED_TOOL] });","neu":"      const dispose = () => {};","expect":"ps：新 agent 在 agent/created 后挂上限制"},
  {"name":"M804 settle 接线断开","file":"index.js","old":"    if (guards !== null) guards.settleExec(exec, decision?.kind === \"accept\" && result?.isError !== true);","neu":"    void 0;","expect":"settle 接线：删票后的第二次仍放行（票真的删了，不是还挂在 armed）"},
  {"name":"M805 here-string 后文被内联","file":"lib/pwsh-guard.mjs","old":"          current += text.slice(i, hs.bodyStart);","neu":"          current += text.slice(i);","expect":"pwsh 守卫：@' 正文含撇号时不把后文内联（无害命令只确认一次）"},
  {"name":"M806 盘上 key 形状不查","file":"lib/graph-check.mjs","old":"      for (const problem of keyShapeProblems(node.key)) add(\"other\", `${at}（${node.id ?? \"?\"}）的 ${problem}`);","neu":"      void 0;","expect":"手改 active 的 key 含换行会被点出来"},
  {"name":"M807 key 长度上限漏判","file":"lib/model.mjs","old":"  const length = [...raw].length;","neu":"  const length = 0;","expect":"手改 active 的 key 超长会被点出来"},
  {"name":"M808 坏地图裸抛给 CLI","file":"lib/doc-sync.mjs","old":"      } catch (error) {\n        return { ok: false, reason: `file-map.json 解析失败：${String(error?.message ?? error).slice(0, 120)}` };\n      }","neu":"      } catch (error) {\n        throw error;\n      }","expect":"坏 file-map：plan 不抛穿且报出文件名"},
  {"name":"M809 archived 的旧 key 也进形状判据","file":"lib/graph-check.mjs","old":"    const activeForKey = node.status === ACTIVE || node.status === undefined;","neu":"    const activeForKey = true;","expect":"archived 的超长 key 不报（历史豁免）"},
  {"name":"M810 缺省 status 不按 active 判","file":"lib/graph-check.mjs","old":"    const activeForKey = node.status === ACTIVE || node.status === undefined;","neu":"    const activeForKey = node.status === ACTIVE;","expect":"删掉 status 的超长 key 会被点出来（缺省按 active）"},
  {"name":"M811 变异守卫按参数子串判","file":"lib/mutation-guard.mjs","old":"    if (!NODE_PROGRAMS.has(nameOf(words[0]))) continue;","neu":"    if (false) continue;","expect":"变异守卫：参数位置的文件名不是调用"},
  {"name":"M812 变异守卫不豁免 --check","file":"lib/mutation-guard.mjs","old":"    if (words.some((word) => flagOf(word) === CHECK_FLAG)) continue;","neu":"    if (false) continue;","expect":"变异守卫：--check 直接放行"},
  {"name":"M813 变异票键丢掉工作目录","file":"lib/ticket-dir.mjs","old":"  return resolved !== \"\" ? resolved : rawWorkdirOf(execution);","neu":"  return \"\";","expect":"变异确认：同文不同 workdir 再警告"},
  {"name":"M814 变异票不结算（名单漏项）","file":"organs/guards.mjs","old":"      for (const name of [\"pwsh-guard\", \"dup-call-guard\", \"reload-guard\", \"mutation-guard\"]) {","neu":"      for (const name of [\"pwsh-guard\", \"dup-call-guard\", \"reload-guard\"]) {","expect":"settle 接线：手跑变异删票后的第二次仍放行"},
  {"name":"M815 变异失败也删票","file":"lib/mutation-guard.mjs","old":"    gate.settle(ticketOf(execution, command), ok);","neu":"    gate.settle(ticketOf(execution, command), true);","expect":"settle 接线：手跑变异失败不清票（退回 pending，重发不再要求确认）"},
  {"name":"M816 ps 不等窗口直接返作业","file":"tools/ps.mjs","old":"        if (background) return { jobId, running: true };","neu":"        if (true) return { jobId, running: true };","expect":"ps：窗口内完成返回完整结果（前台格式不变）"},
  {"name":"M817 jobs 缺失静默放行","file":"tools/ps.mjs","old":"        if (jobsNow === null || jobsNow === undefined || typeof jobsNow.start !== \"function\") {","neu":"        if (false) {","expect":"ps：jobs 服务不可用时不执行命令"},
  {"name":"M818 ps 超窗结果吞 jobId","file":"tools/ps.mjs","old":"  if (value?.running === true && typeof value?.jobId === \"string\" && value.jobId !== \"\") {","neu":"  if (false) {","expect":"ps：超窗渲染带 jobId（可被 job_output 追）"},
  {"name":"M819 ps 不等那条路仍设执行器期限","file":"tools/ps.mjs","old":"            ...background ? { onExpiry: \"none\" } : {},","neu":"            ...background ? { onExpiry: \"kill\" } : {},","expect":"ps：不等那条路不设执行器期限"},
  {"name":"M820 ps 晚到失败吞成完成","file":"lib/ps-shell.mjs","old":"    return { status: killed ? \"killed\" : \"failed\", detail: messageOf(error) };","neu":"    return { status: \"completed\", detail: \"done\" };","expect":"ps：超窗后起进程失败如实进作业终局"},
  {"name":"M821 ps 窗口内完成不删记录","file":"tools/ps.mjs","old":"    registry.remove(id, owner);","neu":"    void 0;","expect":"ps：窗口内完成的作业从作业表移除（不占表）"},
  {"name":"M822 ps 不严格更宽也放行","file":"lib/ps-shell.mjs","old":"  if (!isWider(requestedMode, effectiveMode)) {","neu":"  if (false) {","expect":"ps：不更宽的 mode 一律拒绝（零审批）"},
  {"name":"M823 ps 无审批也执行","file":"lib/ps-shell.mjs","old":"  if (approver === undefined || approver === null || typeof approver.request !== \"function\") {","neu":"  if (false) {","expect":"ps：无 approval 服务时报 UNAVAILABLE 且未执行"},
  {"name":"M824 ps 审批被拒当成别的结局","file":"lib/ps-shell.mjs","old":"    case \"rejected\":","neu":"    case \"never-rejected\":","expect":"ps：审批被拒抛 REJECTED 且未执行"},
  {"name":"M825 ps 批准后仍用旧 mode","file":"tools/ps.mjs","old":"          effectivePolicy = { ...effectivePolicy, mode: approvedMode };","neu":"          effectivePolicy = { ...effectivePolicy };","expect":"ps：更宽 mode 调一次审批并用批准 mode 执行"},
  {"name":"M826 ps 沙箱拒绝不渲染标记","file":"tools/ps.mjs","old":"  if (value?.sandbox?.denied === true) {","neu":"  if (false) {","expect":"ps：沙箱拒绝渲染拒绝标记与提权提示"},
  {"name":"M827 ps sandboxPolicy 又锁成加载期值","file":"index.js","old":"      sandboxPolicy: () => hostService(ctx, \"sandboxPolicy\"),","neu":"      sandboxPolicy: hostService(ctx, \"sandboxPolicy\"),","expect":"ps：sandboxPolicy 晚就绪后提权可用"},
  {"name":"M830 ps shellEnv 又锁成加载期值","file":"index.js","old":"      shellEnv: () => hostService(ctx, \"shellEnv\"),","neu":"      shellEnv: hostService(ctx, \"shellEnv\"),","expect":"ps：shellEnv 晚就绪后执行时透传 DSH 环境"},
  {"name":"M831 profileContext.patchPath 又锁成加载期值","file":"index.js","old":"  const hostPatchPathOf = () => {\n    try {\n      return String(ctx.get?.(\"profileContext\")?.patchPath ?? \"\");\n    } catch {\n      return \"\";\n    }\n  };","neu":"  const hostPatchPathLocked = (() => {\n    try {\n      return String(ctx.get?.(\"profileContext\")?.patchPath ?? \"\");\n    } catch {\n      return \"\";\n    }\n  })();\n  const hostPatchPathOf = () => hostPatchPathLocked;","expect":"profileContext 晚就绪后 memory-root.json 写到 patch 旁"},
  {"name":"M828 ps 未知沙箱模式静默通过","file":"lib/ps-shell.mjs","old":"  if (at < 0) {","neu":"  if (false) {","expect":"ps：未知沙箱模式报错且不猜宽窄"},
  {"name":"M829 ps 提权目标值域漂移（手写漏项）","file":"lib/ps-shell.mjs","old":"  return MODE_ORDER.slice(1);","neu":"  return [\"workspace-write\"];","expect":"ps：提权目标值域现取且返回副本"},

];

let bad = 0;
let missCount = 0;
const failed = [];
mkdirSync(BASE, { recursive: true });

// selftest 的输出走文件而不是管道：沙箱下 Node 的 stdio:"pipe" 可能开不出命名管道而 EPERM。
// 同时这也让"哪条断言红了"成为可核对的事实，而不是从退出码倒推。
const OUT = join(BASE, "selftest-out.txt");
const EXPECT_SUITE = new Map();
function runSelftest(dir, suite) {
  const fd = openSync(OUT, "w");
  try {
    const args = [join(dir, "tests", "selftest.mjs")];
    if (suite !== undefined) args.push(`--only=${suite}`);
    return spawnSync(NODE, args, {
      stdio: ["ignore", fd, fd],
      cwd: dir,
      env: { ...process.env, DSH_MUTATING: "1" },
      timeout: MUTATION_TIMEOUT_MS,
    });
  } finally {
    closeSync(fd);
  }
}

import { mutationSuites } from "../lib/affected.mjs";
// 变异的目标是「指定的断言红」。断言名→suite 的映射从一次全量基线输出里建
// （模板字符串拼出来的断言名也能命中）。**不再回退 covers**：实测 361 条里 73 条
// 的 expect 套件与 covers 声明不一致，回退会跑错套件、变异不红却像绿。
// 缺映射时返回 null（跑全文，慢但不错），并记下名字由调用方点名。
const UNMAPPED = [];
function suitesForMutation(m) {
  const picked = mutationSuites(m, EXPECT_SUITE);
  if (picked.reason === "mapped") return [picked.suite];
  UNMAPPED.push(`${m.name}（expect「${m.expect}」）`);
  return null;
}

// 断言名里没有 em dash（2026-11-14 核对 378 条），所以按 " — " 截掉 detail 是安全的。
function assertionNames(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+(?:FAIL|ok)\s{2,}(.+)$/.exec(line);
    if (m) names.push(m[1].split(" — ")[0].trim());
  }
  return names;
}

function failedAssertions(text) {
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+FAIL\s{2,}(.+)$/.exec(line);
    if (m) names.push(m[1].split(" — ")[0].trim());
  }
  return names;
}

// 批次里缺变异表 → 直接报错退出，不跑预检也不跑变异。
// 判定与话术在 lib/affected.mjs 的 tableCheck：测试不再自己写一套（2026-11-22 搬走）。
let oldTableText = null;
let oldTableMissing = false;
if (CHANGED !== null && CHANGED.includes("tests/mutate-check.mjs")) {
  const since = sinceDir();
  oldTableMissing = since !== null;
  if (since !== null) {
    let text = null;
    try {
      text = readFileSync(join(since, "tests", "mutate-check.mjs"), "utf8");
    } catch {
      text = null;
    }
    const verdict = tableCheck({ changed: CHANGED, since, tableText: text });
    if (verdict.fatal !== undefined) {
      console.error(verdict.fatal);
      console.error(verdict.hint);
      process.exit(2); // 批次里缺旧表 = 判不了（待办 30），不是内容错
    }
    if (verdict.required) {
      oldTableText = verdict.tableText;
      oldTableMissing = false;
    }
  }
}

// 表差分优先用 baseline 里「上一次通过时的变异表」（2026-11-23）：快照可能是改动之后拍的，
// 那时 diff 一字不差、判成「算不出」。baseline 是 gate 成功时写的，永远早于下一次改动。
if (CHANGED !== null && CHANGED.includes("tests/mutate-check.mjs")) {
  const savedTable = readBaseline(join(PLUGIN, BASELINE_FILE))?.mutation?.table;
  if (typeof savedTable === "string" && savedTable.length > 0) {
    oldTableText = savedTable;
    oldTableMissing = false;
  }
}

// 基线耗时（2026-12-12，仪表）：只有自己跑的那轮能记；复用 --baseline 时保持 null。
let baselineMs = null;

// 预检（2026-11-11）：先把所有锚点在目标文件里核一遍。
// 锚点找不到＝这条变异**没在测任何东西**，而它会以「exit=1 期望红→红」的样子
// 混进正常输出——M30 就这样空转过三天。预检不过就立刻停，不跑整轮变异。
{
  const broken = [];
  for (const m of MUTATIONS) {
    const file = m.file ?? "index.js";
    let src;
    try {
      src = readFileSync(join(PLUGIN, file), "utf8");
    } catch {
      broken.push(`${m.name}：读不到 ${file}`);
      continue;
    }
    const hits = src.split(m.old).length - 1;
    if (hits !== 1) broken.push(`${m.name}：${file} 里命中 ${hits} 次（应为 1）`);
  }
  // 变异的目标必须是生产文件：tests/ 下是断言与工具。写在那里，改断言会先让锚点预检失败，
  // 而且破坏的是判决本身（评审与设计「断言与变异」）。遇到就把被测逻辑搬进 lib——M77 就是这么做的。
  for (const item of invalidMutationTargets(MUTATIONS)) broken.push(`${item}（目标必须在生产文件里）`);
  // 锚点坏了就别再花一轮基线 selftest：到这里已经知道答案（2026-11-20）。
  if (broken.length > 0 && !process.argv.includes("--check")) {
    console.log(`\n!! 锚点预检失败：${broken.length} 条变异的锚点坏了\n- ${broken.join("\n- ")}\n`);
    console.log("锚点被搬走、原文改了。修好再跑——不修的话它们会一路「通过」。\n");
    process.exit(1);
  }
  // --check：只核锚点 + 判定器活性 + 编号唯一，不跑基线/变异（给底座用）。
  // 锚点腐坏之外，另两类"默认链路看不见"的病：判定器恒真/恒假、两条变异共用同一个编号。
  if (process.argv.includes("--check")) {
    const judgeOk = judgeAlive();
    const duplicates = duplicateMutationIds(MUTATIONS);
    const badCount = broken.length + duplicates.length + (judgeOk ? 0 : 1);
    console.log(
      `mutate-check --check：${MUTATIONS.length} 条锚点，坏 ${broken.length}；判定器${judgeOk ? "活" : "坏"}；编号重复 ${duplicates.length}`,
    );
    if (!judgeOk) console.log("!! 判定器活性检查失败：judgeCapture/judgeCanary 已不能分辨真/假");
    for (const item of broken) console.log(`  ${item}`);
    for (const item of duplicates) console.log(`  编号/名字重复：${item.first} ↔ ${item.name}`);
    process.exitCode = badCount === 0 ? 0 : 1;
    process.exit();
  }

  // 期望名必须是真实断言名：M5 的 expect 曾写作「schema 断言（工具参数）」，378 条断言里没有它。
  // 旧检查只看退出码，所以这条"永远命中不了"也不会被发现。
  // 基线的来路（2026-11-22 用户定：缺 --baseline 时自己跑一轮，不再靠人记得先跑 gate）。
  // 判定在 lib/verify/baseline.mjs（可被变异钉住）；这里只注入真实的读与跑。
  const picked = chooseBaseline({
    arg: baselineArg === undefined ? undefined : baselineArg.slice("--baseline=".length),
    busy: process.env.DSH_INSIDE_SELFTEST === "1",
    readBaseline: (path) => {
      try {
        return readText(path); // UTF-16 由 text-io 点名，不再冒充「名字对不上」
      } catch {
        return null;
      }
    },
    runSelftest: () => {
      const startedAt = Date.now();
      const out = spawnSync(process.execPath, [join(PLUGIN, "tests", "verify.mjs"), "--verbose"], {
        cwd: PLUGIN,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        timeout: VERIFY_TIMEOUT_MS,
      });
      baselineMs = Date.now() - startedAt;
      if (timedOut(out)) {
        console.error(`!! 基线 selftest 超时（> ${VERIFY_TIMEOUT_MS} ms），按没有基线处理`);
        return null;
      }
      return out.status === 0 ? out.stdout : null;
    },
  });
  if (picked.error !== undefined) {
    console.log(`\n!! ${picked.error}\n`);
    process.exit(2);
  }
  const baselineText = picked.text;
  console.log(
    picked.source === "参数"
      ? "基线复用：gate 的输出（跳过第二轮 selftest）"
      : "基线：没传 --baseline，自己跑了一轮 selftest（约 7 s）",
  );
  const baselineNames = new Set(assertionNames(baselineText));
  // 期望名 → suite 的解析只有一处出处：lib/verify/catalog（2026-11-22 批 2）。
  const view = catalog({ selftestText: baselineText });
  for (const [name, suite] of view.expectToSuite) EXPECT_SUITE.set(name, suite);
  // 2026-12-05（S-0③）：同名断言不再后写覆盖；有重名就判不了「该跑哪个套件」，停在预检。
  for (const name of view.duplicates) {
    broken.push(`断言重名：${name}（基线输出里有同名断言，expect→套件映射不可信）`);
  }
  for (const m of MUTATIONS) {
    if (!baselineNames.has(m.expect)) broken.push(`${m.name}：期望「${m.expect}」不是任何断言名`);
    if (!EXPECT_SUITE.has(m.expect)) broken.push(`${m.name}：基线输出里找不到期望「${m.expect}」所在 suite`);
  }
  if (broken.length > 0) {
    console.log(`\n!! 预检失败：${broken.length} 个变异没在测任何东西\n- ${broken.join("\n- ")}\n`);
    console.log("锚点被搬走、原文改了，或期望名写错了。修好再跑——不修的话它们会一路「通过」。\n");
    process.exit(2);
  }
  console.log(`预检通过：${MUTATIONS.length} 个变异各命中锚点一次，期望名都在 ${baselineNames.size} 条断言里。\n`);


}


let selected = MUTATIONS;
let selectionFull = CHANGED === null;
if (CHANGED !== null) {
  const changed = CHANGED;
  const since = sinceDir();

  const graph = buildGraph(PLUGIN);
  // 代码图不含 tests/：把测试文件混进来会让 computeAffected 因「图里没有」直接判全量，
  // 套件映射就永远轮不到。测试文件走下面的测试图，代码文件走代码图。
  const codeChanged = changed.filter((file) => !file.startsWith("tests/") && file !== "package.json");
  const oldSources = {};
  const newSources = {};
  for (const file of codeChanged) {
    // 改名/迁移会留下"已删除"的 changed 项：读不到就当它被移除，不在这里崩。
    // computeAffected 对"图里没有/新文件"按全量处理，安全性不丢。
    let text;
    try {
      text = readFileSync(join(PLUGIN, file), "utf8");
    } catch {
      continue;
    }
    newSources[file] = text;
    if (since !== null) {
      try {
        oldSources[file] = readFileSync(join(since, file), "utf8");
      } catch {
        // 旧版本不在批次里：computeAffected 会按全量处理。
      }
    }
  }
  let entrySurfaceChanged = true;
  if (changed.some((file) => file === "index.js" || file === "client.js")) {
    try {
      const baseline = readBaseline(join(PLUGIN, BASELINE_FILE));
      if (typeof baseline.entrySurface === "string") {
        const dir = mkdtempSync(join(tmpdir(), "memory-entry-"));
        try {
          const { apply } = await import(pathToFileURL(join(PLUGIN, "index.js")).href);
          const surface = captureEntrySurface(apply, dir);
          entrySurfaceChanged = hashSurface(surface) !== baseline.entrySurface;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    } catch {
      entrySurfaceChanged = true;
    }
  }
  const result = computeAffected({
    changed: codeChanged,
    graph,
    oldSources,
    newSources,
    entrySurfaceChanged,
    // 没有快照时所有文件都像"新增"：不做差分判断（computeAffected 内部按全量）。
    oldSourcesKnown: since !== null,
  });
  // 新增/删除文件（2026-12-02）：零选中时由 plan 点名承认，不再拉全表。
  // 没有快照时不算「新增」——那只是取不到旧版本，不是文件新。
  const newFiles =
    since === null
      ? []
      : codeChanged.filter(
          (file) => graph.has(file) && newSources[file] !== undefined && oldSources[file] === undefined,
        );
  const removedFiles = codeChanged.filter((file) => !graph.has(file));
  const fileSelected = affectedMutations(MUTATIONS, result.files);
  // 变异表自己不算“测试脚本”：它由下面的表差分处理。混进测试图会因为不可达回落到全量。
  const changedTests = changed.filter(
    (file) => file.startsWith("tests/") && file !== "tests/mutate-check.mjs",
  );
  let suiteSelected = [];
  let tableSelected = [];
  let full = result.full;
  const fullReasons = [];
  if (result.full) {
    // 无快照时每个改动文件都判「旧源缺失」——理由要能点名，别让「代码闭包」当口袋（2026-11-23）。
    fullReasons.push(since === null && codeChanged.length > 0 ? FULL.snapshotRows.text : FULL.codeClosure.text);
  }
  if (changedTests.length > 0) {
    const testGraph = buildTestGraph(PLUGIN);
    const suites = affectedSuites({ changedTests, testGraph, suiteNames: SUITES.map((suite) => suite.name) });
    if (suites.full) {
      full = true;
      fullReasons.push(suites.reason === "harness" ? FULL.harnessChanged.text : FULL.testsUnmapped.text);
    } else {
      const suiteSet = new Set(suites.suites);
      suiteSelected = MUTATIONS.filter((m) => suiteSet.has(EXPECT_SUITE.get(m.expect)));
    }
  }
  // 变异表是数据：只跑「新增或改过」的条目，改表不再触发全量。
  // 旧表必须从批次里读——oldSources 只装代码文件（tests/ 被排除），拿它当来源会永远拿不到。
  if (changed.includes("tests/mutate-check.mjs")) {
    // 旧表在预检之前已经读过：缺批次文件时那条路径直接 exit 1，不会走到这里。
    const diff = tableDiff(MUTATIONS, oldTableText, parseMutationTable);
    if (diff === null) {
      full = true;
      fullReasons.push(FULL.snapshotTable.text);
    } else {
      tableSelected = diff;
    }
  }
  selected = selectMutations({
    mutations: MUTATIONS,
    full,
    groups: [fileSelected, suiteSelected, tableSelected],
  });
  selectionFull = full;
  if (UNMAPPED.length > 0) {
    // 缺映射不是"换个套件试试"，而是"不知道跑哪个"：点名、跑全文，别静默猜。
    const unique = [...new Set(UNMAPPED)].slice(0, 10);
    console.log(
      `⚠ ${new Set(UNMAPPED).size} 条变异缺 expect→套件 映射，将跑全文（慢但不错）：\n- ${unique.join("\n- ")}` +
        (new Set(UNMAPPED).size > unique.length ? "\n- …" : ""),
    );
  }
  // 早失败一次：把与改动直接相关的变异排前面，其余排后面（--fail-fast 才有意义）。
  if (failFast) {
    const priority = new Set([...fileSelected, ...suiteSelected, ...tableSelected].map((m) => m.name));
    selected = [...selected.filter((m) => priority.has(m.name)), ...selected.filter((m) => !priority.has(m.name))];
  }
  if (full) {
    // 全量不是正常状态：写成警告，别让它读起来像一条合理的解释（2026-11-22：一句"合理原因"让我连续几轮忽略全表）。
    console.log(
      `⚠ 全量选择：${[...new Set(fullReasons)].join("；")}` +
        "——改动本该只影响一部分变异；先确认这条原因属实，再继续。\n",
    );
  }
  // 停不停、说什么由 lib/verify/plan 判（2026-11-22 从 CLI 搬走）：那里的判定能被变异覆盖。
  const decision = decide({
    changed,
    full,
    fullReasons,
    selectedCount: selected.length,
    newFiles,
    removedFiles,
    allowFull: allowFullArg === undefined ? null : allowFullArg.slice("--allow-full=".length),
    // 「表差分为 0」要分成两种（2026-11-22）：表真的没变，或快照太新看不见条目。
    // 判据：改了表却和快照一字不差 → 快照在改动之后拍的 → 算不出。
    table: changed.includes("tests/mutate-check.mjs")
      ? {
          touched: true,
          sameAsSnapshot:
            oldTableText !== null && oldTableText === readFileSync(join(PLUGIN, "tests", "mutate-check.mjs"), "utf8"),
          diffCount: tableSelected.length,
        }
      : null,
  });
  if (decision.message !== "") console.log(decision.message);
  if (decision.acknowledged !== "") console.log(`${decision.acknowledged}\n`);
  if (decision.stop) process.exit(decision.code);
  console.log(
    `选择性变异：改动 ${changed.length} 个文件 → 受影响 ${selected.length}/${MUTATIONS.length} 条（表差分=${
      tableSelected.length
    }，since=${since === null ? "无快照" : since.split(/[\\/]/).pop()}）\n`,
  );
}

// 续跑（2026-11-23）：只跑上次没跑的。两样身份必须一致——树（输入）、选择集（名字与顺序）。
// 不一致就 exit 2：把两棵树的结果并进一份报表，比不续跑更坏。
let PRIOR = null;
let PRIOR_BY_NAME = null;
const resumedNames = new Set();
if (resumeArg !== undefined) {
  const path = resumeArg.slice("--resume=".length);
  let prior;
  try {
    prior = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.log(`\n!! 续跑的报表读不了（${path}）：${String(error?.message ?? error)}\n`);
    process.exit(2);
  }
  const currentTree = stableTreeHash(PLUGIN);
  if (prior.treeHash !== currentTree) {
    console.log(
      `\n!! 树变了（报表 ${String(prior.treeHash).slice(0, 12)}…，当前 ${currentTree.slice(0, 12)}…）：续跑会把两棵树的结果混进一份报表。\n`,
    );
    process.exit(2);
  }
  const names = selected.map((m) => m.name).join("\u0000");
  const priorNames = Array.isArray(prior.results) ? prior.results.map((result) => String(result?.name)).join("\u0000") : "";
  if (names !== priorNames) {
    console.log("\n!! 选择集变了（与报表里的变异列表不是同一批）：续跑只认同一次选择。\n");
    process.exit(2);
  }
  PRIOR = prior;
  PRIOR_BY_NAME = new Map(prior.results.map((result) => [String(result?.name), result]));
  for (const result of prior.results) {
    if (result?.ran === true && result?.crashed !== true) resumedNames.add(String(result.name));
  }
  console.log(`续跑：沿用 ${resumedNames.size} 条已跑结果，补跑 ${selected.length - resumedNames.size} 条\n`);
}

// 续跑时不写这份「只报选择集」的半截报表：它会在最后写完整报表之前，把要续跑的那份盖掉。
if (reportArg !== undefined && resumeArg === undefined) {
  writeFileSync(
    reportArg.slice("--report=".length),
    `${JSON.stringify({ selected: selected.length, total: MUTATIONS.length, full: selectionFull })}\n`,
    "utf8",
  );
}

if (process.argv.includes("--plan")) {
  console.log(`--plan：选中 ${selected.length}/${MUTATIONS.length} 条`);
  for (const m of selected) {
    const mode = suitesForMutation(m);
    console.log(`- ${m.name}（${m.file ?? "index.js"}） mode=${mode === null ? "全文" : mode.join(",")}`);
  }
  process.exit(0);
}

function runSelftestAsync(dir, suite, outPath, block) {
  return new Promise((resolve) => {
    const out = openSync(outPath, "w");
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      try {
        closeSync(out);
      } catch {
        // 已关
      }
      resolve(status);
    };
    const args = [join(dir, "tests", "selftest.mjs")];
    if (suite !== undefined) args.push(`--only=${suite}`);
    if (block !== undefined) args.push(`--block=${block}`);
    const child = spawn(NODE, args, { cwd: dir, stdio: ["ignore", out, out], env: { ...process.env, DSH_MUTATING: "1" } });
    // 2026-12-05（S-0①）：挂死的 selftest 不能把整轮变异永久卡住。超时按 verify 工具坏（2），
    // 不是断言红（1）——「工具坏了」与「断言没红」是两种结论。
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 已经退出：close 会走正常路径。
      }
      finish(2);
    }, VERIFY_TIMEOUT_MS);
    child.on("error", () => {
      clearTimeout(timer);
      // 2026-12-08（A7）：spawn 失败是「工具坏」（2），不是「红但没命中」（-1）。
      // 原先 -1 被归成后者，等于把「变异跑都没跑起来」说成「断言没红」。
      finish(2);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code ?? 1);
    });
  });
}

// 副本池（2026-11-23）：每条变异新建一棵树，实测 2.03 秒/条，其中复制 140ms、副本里冷读约 800ms，
// 都和判定无关。改成「建 JOBS 棵树一次，之后每条只写入被改的那个文件 → 跑 → 恢复」，
// 实测 1.27 秒/条。语义不变：每条仍然从一个与插件树一致的起点开始。
const TREES = [];
const freeTrees = [];
const treeWaiters = [];
let poolMs = 0;

function prepareTrees() {
  const startedAt = Date.now();
  for (let i = 0; i < JOBS; i += 1) {
    const dir = join(BASE, `tree-${i + 1}`);
    rmSync(dir, { recursive: true, force: true });
    // 整棵插件目录照搬（跳过 backups）：selftest 还要 spawn diary.mjs、读源码，
    // 少拷一个文件就会让“结构断言”假红——那是假阳性，比漏测还坏。
    cpSync(PLUGIN, dir, { recursive: true, filter: (src) => !src.includes("backups") });
    const tree = { dir, out: join(BASE, `out-tree-${i + 1}.txt`) };
    TREES.push(tree);
    freeTrees.push(tree);
  }
  poolMs = Date.now() - startedAt;
}

function takeTree() {
  if (freeTrees.length > 0) return Promise.resolve(freeTrees.pop());
  return new Promise((resolve) => treeWaiters.push(resolve));
}

function releaseTree(tree) {
  const waiter = treeWaiters.shift();
  if (waiter === undefined) freeTrees.push(tree);
  else waiter(tree);
}

/** 把树恢复成「与插件树一致」：被改的文件逐字节写回，状态文件按 STATE_FILES 重放。 */
function resetTree(tree, rel, original) {
  writeFileSync(join(tree.dir, rel), original, "utf8");
  for (const name of STATE_FILES) {
    const from = join(PLUGIN, name);
    const to = join(tree.dir, name);
    if (existsSync(from)) cpSync(from, to);
    else rmSync(to, { force: true });
  }
}

// 一条变异：取一棵树 → 改一处 → 跑它指定的套件 → 看指定断言红没红 → 恢复那棵树。
// 四段耗时（2026-12-12，P0 仪表）：queue=等树、prepare=读源+写变异、run=套件子进程、restore=回写树。
async function runOne(index, m) {
  const startedAt = new Date().toISOString();
  const queueStartedAt = Date.now();
  const tree = await takeTree();
  const queueMs = Date.now() - queueStartedAt;
  const file = m.file ?? "index.js";
  const prepareStartedAt = Date.now();
  const source = readFileSync(join(PLUGIN, file), "utf8");
  const hits = source.split(m.old).length - 1;
  const suiteMs = [];
  let result = null;
  try {
    if (hits !== 1) {
      result = {
        name: m.name,
        file,
        hit: false,
        statuses: [],
        failures: [],
        note: `原文命中 ${hits} 次（应为 1），变异无效`,
        block: null,
        fallback: false,
        queueMs,
        prepareMs: Date.now() - prepareStartedAt,
        runMs: 0,
        restoreMs: 0,
        suiteMs,
        startedAt,
        endedAt: "",
      };
      return result;
    }
    writeFileSync(join(tree.dir, file), source.replace(m.old, m.neu), "utf8");
    const prepareMs = Date.now() - prepareStartedAt;
    const suiteNames = suitesForMutation(m);
    const runs = suiteNames === null ? [null] : suiteNames;
    const mappedSuite = suiteNames !== null && suiteNames.length === 1 ? suiteNames[0] : null;
    const suiteModule = mappedSuite === null ? null : SUITES.find((suite) => suite.name === mappedSuite)?.module ?? null;
    const blocks = suiteModule !== null && Array.isArray(suiteModule.blocks) ? suiteModule.blocks : null;
    const block = blocks === null ? null : blockFor({ blocks, expect: m.expect });
    if (blocks !== null && block === null) {
      result = {
        name: m.name,
        file,
        hit: false,
        statuses: [],
        failures: [],
        crashed: true,
        note: `块定位失败（fail-closed）：expect「${m.expect}」不在 ${mappedSuite} 的任何 blocks 里`,
        block: null,
        fallback: false,
        queueMs,
        prepareMs,
        runMs: 0,
        restoreMs: 0,
        suiteMs,
        startedAt,
        endedAt: "",
      };
      return result;
    }
    const failures = [];
    const statuses = [];
    let hit = false;
    let runMs = 0;
    for (const suite of runs) {
      const suiteStartedAt = Date.now();
      const status = await runSelftestAsync(tree.dir, suite ?? undefined, tree.out, suite === mappedSuite && block !== null ? block : undefined);
      const elapsed = Date.now() - suiteStartedAt;
      runMs += elapsed;
      suiteMs.push({ suite: suite ?? "全文", ms: elapsed });
      statuses.push(status);
      // 2026-12-05（S-0①）：verify 自己坏了（含超时）不是「断言没红」——抛出去让池记 crashed，
      // 汇总按工具坏报（exit 2），不能混进「没命中指定断言」的清单。
      if (status === 2) throw new Error(`verify 工具坏（exit 2）：${suite ?? "全文"}`);
      const current = failedAssertions(readFileSync(tree.out, "utf8"));
      failures.push(...current);
      // 判定只认 lib/verify/judge（可被变异钉住）：命中与「其它红」都从这里出。
      if (judgeCapture({ failures: current, expect: m.expect }).hit) hit = true;
      if (hit) break;
    }
    let fallback = false;
    if (!hit && block !== null) {
      const fallbackStartedAt = Date.now();
      const status = await runSelftestAsync(tree.dir, mappedSuite, tree.out);
      const elapsed = Date.now() - fallbackStartedAt;
      runMs += elapsed;
      suiteMs.push({ suite: `${mappedSuite}（整套件回退）`, ms: elapsed });
      statuses.push(status);
      if (status === 2) throw new Error(`verify 工具坏（exit 2）：${mappedSuite}（整套件回退）`);
      const current = failedAssertions(readFileSync(tree.out, "utf8"));
      failures.push(...current);
      if (judgeCapture({ failures: current, expect: m.expect }).hit) {
        hit = true;
        fallback = true;
      }
    }
    result = {
      name: m.name,
      file,
      hit,
      statuses,
      failures: [...new Set(failures)],
      block,
      fallback,
      note: fallback ? "块 miss 回退整套件" : undefined,
      queueMs,
      prepareMs,
      runMs,
      restoreMs: 0,
      suiteMs,
      startedAt,
      endedAt: "",
    };
    return result;
  } finally {
    const restoreStartedAt = Date.now();
    resetTree(tree, file, source);
    const restoreMs = Date.now() - restoreStartedAt;
    releaseTree(tree);
    if (result !== null) {
      result.restoreMs = restoreMs;
      result.endedAt = new Date().toISOString();
    }
  }
}

/** 毫秒 → 秒文本（仪表用）。 */
function msText(ms) {
  return `${((ms ?? 0) / 1000).toFixed(1)}s`;
}

/** 升序数组的分位数（最近秩）。 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

// 耗时仪表（2026-12-12，P0）：只打印，不改判定/退出码/crashed 语义。
function timingSummary() {
  const measured = results.filter((result) => result !== undefined && typeof result.runMs === "number");
  if (measured.length === 0) return;
  const totalOf = (result) => (result.queueMs ?? 0) + (result.prepareMs ?? 0) + (result.runMs ?? 0) + (result.restoreMs ?? 0);
  console.log(`\n== 耗时仪表（不影响判定）`);
  console.log(
    `总墙钟：${msText(process.uptime() * 1000)}；基线：${baselineMs === null ? "未知（复用 gate 输出）" : msText(baselineMs)}；副本池创建：${msText(poolMs)}`,
  );
  const suiteTotals = new Map();
  const suiteDurations = [];
  for (const result of measured) {
    for (const item of result.suiteMs ?? []) {
      suiteTotals.set(item.suite, (suiteTotals.get(item.suite) ?? 0) + item.ms);
      suiteDurations.push(item.ms);
    }
  }
  console.log(`各套件累计工作量：`);
  for (const [suite, total] of [...suiteTotals].sort((left, right) => right[1] - left[1])) {
    console.log(`  ${suite}：${msText(total)}`);
  }
  const sortedSuite = [...suiteDurations].sort((left, right) => left - right);
  console.log(`套件单次耗时：P50=${msText(percentile(sortedSuite, 50))}  P95=${msText(percentile(sortedSuite, 95))}`);
  const slowest = [...measured].sort((left, right) => totalOf(right) - totalOf(left)).slice(0, 20);
  console.log(`最慢 20 条：`);
  for (const result of slowest) {
    console.log(
      `  ${result.name}：${msText(totalOf(result))}（run ${msText(result.runMs)} / prepare ${msText(result.prepareMs)} / queue ${msText(result.queueMs)} / restore ${msText(result.restoreMs)}）`,
    );
  }
  const totals = measured.map(totalOf).sort((left, right) => right - left);
  const tailCount = Math.max(1, Math.ceil(totals.length * 0.1));
  const tailMs = totals.slice(0, tailCount).reduce((sum, value) => sum + value, 0);
  const allMs = totals.reduce((sum, value) => sum + value, 0);
  const share = allMs === 0 ? "0" : ((tailMs / allMs) * 100).toFixed(1);
  console.log(`尾部 10%（最慢 ${tailCount} 条）合计 ${msText(tailMs)}，占 ${share}%`);
}

// 块内并行与停止接线在 lib/verify/pool（可被变异钉住），这里只调用。

const expectedBy = new Set(MUTATIONS.map((m) => m.expect));
// --fail-fast 的第二个停止条件（2026-11-22）：判定在 lib/verify/judge 的 shouldStop（可被变异钉住），
// 这里只做接线——命中之外还带未归因跨变异冲突时，和「没命中」一样停派发。
function stopOn(result) {
  return shouldStop({ result });
}

// 金丝雀（2026-11-22）：先验验证器自己，再跑主表。判定器恒真/恒假时主表会全假绿。
// canariesRan 记的是**实际执行数**（不是表长）：循环被删时它会是 0，gate 据此告警。
let canariesRan = 0;
prepareTrees();
for (const [i, canary] of CANARIES.entries()) {
  const result = await runOne(9000 + i, canary);
  canariesRan += 1;
  // 2026-12-02（T-2）：锚失配时 runOne 返回 hit:false 且带 note——must-survive 的金丝雀于是照过，
  // 整条金丝雀在空转。锚没打上不叫「存活」，直接判失败。
  if (typeof result.note === "string" && result.note.includes("变异无效")) {
    console.log(`\n!! 金丝雀空转（${canary.name}）：${result.note}`);
    process.exit(2);
  }
  const verdict = judgeCanary({ expected: canary.expected, hit: result.hit === true });
  if (!verdict.ok) {
    console.log(`\n!! 金丝雀失败（${canary.name}）：期望 ${canary.expected}，实际 hit=${result.hit}`);
    process.exit(2);
  }
}
console.log(`金丝雀通过：${CANARIES.length} 条（must-kill / must-survive）\n`);

const results = await runPool(
  selected.map((m, i) => () => {
    // 续跑：已跑过的条目不再花一次变异——沿用上次的判定，形状与 runOne 的返回对齐。
    if (resumedNames.has(m.name)) {
      const prior = PRIOR_BY_NAME.get(m.name) ?? {};
      return Promise.resolve({
        name: m.name,
        file: m.file ?? "index.js",
        hit: prior.hit === true,
        statuses: [prior.hit === true ? 1 : 0],
        failures: [],
        others: Array.isArray(prior.others) ? [...prior.others] : [],
        resumed: true,
      });
    }
    return runOne(i, m);
  }),
  JOBS,
  failFast ? stopOn : undefined,
);

let ranCount = 0;
for (const [i, m] of selected.entries()) {
  const result = results[i];
  if (result === undefined) continue; // fail-fast 后未派发
  ranCount += 1;
  const suiteNames = suitesForMutation(m);
  const mode = suiteNames === null ? "full" : suiteNames.join(",");
  // 续跑沿用的条目没有本轮的 exit/failures，别让它读起来像「这次跑绿了」。
  const verdict =
    result.resumed === true
      ? result.hit
        ? "红（命中指定断言，续跑沿用上次判定）"
        : "没命中指定断言（续跑沿用上次判定）"
      : result.hit
        ? "红（命中指定断言）"
        : result.statuses.some((status) => status !== 0)
          ? "红，但没命中指定断言"
          : "仍绿（断言无效！）";
  if (!result.hit || verbose) {
    console.log(
      `\n== ${m.name}（${m.file ?? "index.js"}）\n   mode=${mode}  exit=${result.resumed === true ? "续跑" : result.statuses.join("/")}  期望红：${m.expect}  → ${verdict}`,
    );
    if (result.note !== undefined) console.log(`   ${result.note}`);
  }
  if (!result.hit) {
    bad += 1;
    missCount += 1;
    failed.push(
      `${m.name}（期望「${m.expect}」未红${
        result.resumed === true
          ? "：续跑沿用上次判定，本轮没重跑"
          : result.failures.length === 0
            ? "：没有任何断言失败"
            : `；实际红：${result.failures.join("；")}`
      }）`,
    );
  }
}

// 同族一起红：命中 expect 之后还红了的断言。
// 2026-11-23 用户判定：跨变异冲突是坏机制——只记录、不进判定（归因白名单已随免疫系统删除）。
const extras = [];
// 续跑沿用的条目拿不到本轮的 failures，它们上次的 extras 原样带过来（否则并集后的报表会少冲突）。
if (PRIOR !== null && Array.isArray(PRIOR.extras)) {
  const priorExtras = new Map(PRIOR.extras.map((item) => [String(item?.name), item]));
  for (const name of resumedNames) {
    const item = priorExtras.get(name);
    if (item !== undefined) extras.push(item);
  }
}
for (const [i, m] of selected.entries()) {
  const result = results[i];
  if (result === undefined || !result.hit) continue;
  if (result.resumed === true) continue; // 上一行的 extras 已经补过
  const others = judgeCapture({ failures: result.failures, expect: m.expect }).others;
  if (others.length > 0) extras.push({ name: m.name, expect: m.expect, others });
}
let extraReport = extras;
// 2026-11-23 用户判定：跨变异冲突是坏机制，降为提示。
// 理由：它是全表范围的不变量（"任何变异不能打红别的变异的 expect"），把每一对变异都耦合起来；
// 一条断言改动会牵连几十条，而唯一修法是改断言、写白名单、或显式承认全表——全都不碰你正在修的 bug。
// 但断言本来就会连着红：只该看「指定的那条红没红」，那正是 hit。extras 只打印，不进判定。
if (extras.length > 0) {
  console.log(`\n同族一起红（只记录，不影响判定）：${extras.length} 条${verbose ? "" : "（--verbose 看明细）"}`);
  if (verbose) for (const item of extras) console.log(`  - ${item.name}：${item.others.join("；")}`);
}

timingSummary();

if (reportArg !== undefined) {
  // 逐变异结果（待办 13）：audit/prune 靠它判「expect 有没有红」「哪些断言没复现」。
  // 2026-11-23：每条自报 ran/crashed。没有 ran 的结果与「跑了但没命中」同形，
  // --fail-fast 截断的报表就能骗过前置——现在两者的区别写在报表里。
  const reportResults = selected.map((m, i) => {
    const result = results[i];
    const judged = result === undefined ? null : judgeCapture({ failures: result.failures, expect: m.expect });
    return {
      name: m.name,
      expect: m.expect,
      ran: result !== undefined,
      crashed: result?.crashed === true,
      hit: result?.hit === true,
      others: result?.others ?? (judged === null ? [] : [...judged.others]),
      block: result?.block ?? null,
      fallback: result?.fallback === true,
      note: result?.note ?? null,
      queueMs: result?.queueMs ?? null,
      prepareMs: result?.prepareMs ?? null,
      runMs: result?.runMs ?? null,
      restoreMs: result?.restoreMs ?? null,
      startedAt: result?.startedAt ?? null,
      endedAt: result?.endedAt ?? null,
    };
  });
  // 原子写（待办 13）：截断的报表会让 prune 按不完整失败集删条目。
  writeTextAtomic(
    reportArg.slice("--report=".length),
    `${JSON.stringify({
      selected: selected.length,
      total: MUTATIONS.length,
      full: selectionFull,
      // via：只有 gate 的子进程会带 DSH_GATE=1。手跑的报表 trees/选择集可能不是判定当时那份，
      // tables.mjs 只认 gate 产的（reportProblem 里挡）。
      via: process.env.DSH_GATE === "1" ? "gate" : "hand",
      ranCount,
      failFast,
      treeHash: stableTreeHash(PLUGIN),
      results: reportResults,
      extras: extraReport,
      canaries: canariesRan,
    })}\n`,
  );
}

if (failFast && ranCount < selected.length) {
  console.log(`\n!! --fail-fast：有失败，停止派发；已跑 ${ranCount}/${selected.length} 条。`);
}

// 工具坏 ≠ 断言红（2026-11-22）：任务崩了必须单独报，否则会被读成「没有任何断言失败」。
const crashedResults = results.filter((result) => result?.crashed === true);
if (crashedResults.length > 0) {
  console.log(
    `\n!! ${crashedResults.length} 条变异任务崩了（工具坏，不是断言红；先修工具再读判定）：\n- ${crashedResults
      .map((result) => result.note)
      .join("\n- ")}`,
  );
}

console.log(
  bad === 0
    ? `\n${mutationSummary(selected.length)}`
    : `\n有 ${bad} 个变异失败（没命中指定断言）：\n- ${failed.join("\n- ")}`,
);
process.exitCode = mutationExitCode({ misses: missCount, crashed: crashedResults.length });
