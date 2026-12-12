// 孔卡接入点（#5，报告模式）：声明源 = immunity/tables/holes.mjs；实况源 = tests/holes-scan.mjs 的推导。
//
// 五类条目：
//   no-decl          实况有孔、表上没有
//   no-live          表上有、实况没有
//   unknown-live     实况推导出的 duty ∉ 表上声明的 duties（hint 写「职能超出声明」）
//   duty-unsupported 表上声明的 duty ∉ 实况推导（hint 写「声明缺推导支撑」）——双向对拍的反向半边
//   unknown-shape 推导器认不出类别的边界语义（hint 写规则与位置）
//
// 报告模式：compare 只产条目、不判红；直接跑本文件打印条目并 exit 0（同 decl-engine 的 report 约定）。
// 对拍口径（2026-12-12 用户裁定）：duties 双向——推导多出（unknown-live）与声明多出（duty-unsupported）都红。
// 动态派发/静态真看不见的孔不许 weaken 规则：进 DUTY_UNSUPPORTED_EXEMPT（≤2 条，每条写 id、duty、why
// 与「凭什么认为它确实执行该能力」）。
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HOLES } from "../../immunity/tables/holes.mjs";
import { DUTIES, live as scanLive } from "../holes-scan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // plugin/tests/decl
const PLUGIN = resolve(HERE, "..", ".."); // plugin 树

export const name = "holes";

/** 声明表：{ entries: { id: { id, family, duties, why } } }。 */
export const decl = { entries: Object.fromEntries(HOLES.map((hole) => [hole.id, hole])) };

/** 实况：ctx.sources 注入（测试）优先；否则扫生产树。返回 { holes: {id: {duties,family}}, unknownShapes: [] }。 */
export function live(ctx = {}) {
  const plugin = typeof ctx.plugin === "string" && ctx.plugin !== "" ? ctx.plugin : PLUGIN;
  const scanned = Array.isArray(ctx.sources) ? scanLive({ sources: ctx.sources }) : scanLive({ plugin });
  const holes = Object.fromEntries(scanned.holes.map((hole) => [hole.id, { duties: hole.duties, family: hole.family }]));
  return { holes, unknownShapes: scanned.unknownShapes };
}

const ID_RE = /^[^:]+::[^#]+#(?:(?:tool-execute)|(?:op-branch)|(?:cli-params)|(?:config-read)|(?:env-read)|(?:event-handler)|(?:render-exit)|(?:host-register))$/;
const DUTY_SET = new Set(DUTIES);

/** duty-unsupported 豁免（≤2 条）：静态真看不见的动态派发孔。每条写清「凭什么认为它确实执行该能力」。 */
export const DUTY_UNSUPPORTED_EXEMPT = [];

function problemsOf(declared) {
  const problems = [];
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) return ["decl.entries 必须是对象"];
  for (const [id, entry] of Object.entries(declared)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${id}: 不是对象`);
      continue;
    }
    if (ID_RE.test(id) === false && id !== "") problems.push(`${id}: id 不符合 <file>::<symbol>#<shape>`);
    if (typeof entry.id !== "string" || entry.id !== id) problems.push(`${id}: 条目 id 与键不一致`);
    if (typeof entry.family !== "string" || entry.family.trim() === "") problems.push(`${id}: family 必须是非空字符串`);
    if (!Array.isArray(entry.duties)) problems.push(`${id}: duties 必须是数组`);
    else if (entry.duties.length === 0) {
      // 2026-12-12 定稿：cli-params 允许空 duties（纯编排/只打印入口），但 why 必须写明该判据。
      if (!id.endsWith("#cli-params")) problems.push(`${id}: 非 cli-params 孔的 duties 不能为空`);
      else if (typeof entry.why !== "string" || !entry.why.includes("纯编排") || !entry.why.includes("不碰能力")) {
        problems.push(`${id}: cli-params 空 duties 时 why 必须写明「纯编排/只打印，不碰能力」`);
      }
    } else {
      for (const duty of entry.duties) if (!DUTY_SET.has(duty)) problems.push(`${id}: 非法 duty ${JSON.stringify(duty)}`);
      if (new Set(entry.duties).size !== entry.duties.length) problems.push(`${id}: duties 有重复项`);
    }
    if (typeof entry.why !== "string" || entry.why.trim() === "") problems.push(`${id}: why 必须是非空字符串`);
  }
  return problems;
}

/** 对拍：声明表 × 实况 → 条目数组（按 key 排序；JSON 可表达）。 */
export function compare(declTable, liveTable) {
  const declared = declTable?.entries;
  const problems = problemsOf(declared);
  if (problems.length > 0) throw new Error(`孔卡声明表形状不对：${problems.slice(0, 5).join("；")}`);
  if (liveTable === null || typeof liveTable !== "object" || liveTable.holes === null || typeof liveTable.holes !== "object") {
    throw new Error("live 必须是 { holes, unknownShapes }");
  }
  const entries = [];
  for (const [id, liveHole] of Object.entries(liveTable.holes)) {
    const entry = declared[id];
    if (entry === undefined) {
      entries.push({ key: id, kind: "no-decl", live: { duties: liveHole.duties, family: liveHole.family }, hint: "实况有孔、表上没有——补进 immunity/tables/holes.mjs（按 family 成族）。" });
      continue;
    }
    const extra = liveHole.duties.filter((duty) => !entry.duties.includes(duty));
    if (extra.length > 0) {
      entries.push({
        key: id,
        kind: "unknown-live",
        decl: { duties: entry.duties },
        live: { duties: liveHole.duties },
        hint: `职能超出声明：推导多出 ${extra.join("、")}——要么补进 duties（并写 why），要么收窄实现。`,
      });
    }
    // 反向半边：声明有、推导没有 → duty-unsupported（豁免只认具名 id+duty，≤2）。
    const unsupported = entry.duties.filter(
      (duty) => !liveHole.duties.includes(duty) && !DUTY_UNSUPPORTED_EXEMPT.some((exempt) => exempt.id === id && exempt.duty === duty),
    );
    if (unsupported.length > 0) {
      entries.push({
        key: id,
        kind: "duty-unsupported",
        decl: { duties: entry.duties },
        live: { duties: liveHole.duties },
        hint: `声明缺推导支撑：声明多出 ${unsupported.join("、")}——能力发生在别处就删声明，识别器漏了就补词；确属动态派发才进 DUTY_UNSUPPORTED_EXEMPT（≤2，写 why）。`,
      });
    }
  }
  for (const id of Object.keys(declared)) {
    if (liveTable.holes[id] === undefined) {
      entries.push({ key: id, kind: "no-live", decl: { duties: declared[id].duties }, hint: "表上有、实况没有——孔没了或形状变了，核对后删/改声明。" });
    }
  }
  for (const unknown of liveTable.unknownShapes ?? []) {
    entries.push({
      key: `${unknown.file}::<unknown-shape>#${unknown.rule}`,
      kind: "unknown-shape",
      live: { rule: unknown.rule, line: unknown.line },
      hint: `推导器认不出类别的边界语义（${unknown.rule}，:${unknown.line}）：先判它该不该是孔，再决定扩形状词表还是收口。`,
    });
  }
  entries.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0));
  return entries;
}

// —— checks（decl 套件跑这些；也直接证红） ——

const SELF_DECL = Object.fromEntries(HOLES.map((hole) => [hole.id, hole]));

function realLive() {
  return live({ plugin: PLUGIN });
}

function countKinds(entries) {
  const counts = {};
  for (const entry of entries) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
  return counts;
}

function realTreeDeclaredBaseline() {
  const ids = Object.keys(decl.entries);
  if (ids.length !== 85) throw new Error(`孔卡表应有 85 条，实得 ${ids.length}`);
}

/** H1：8 类形状都能被识别（合成夹具；每类恰好 1 孔）。 */
function shapeVocabularyCanary() {
  const sources = [
    { file: "tools/fake.mjs", source: 'export function createFake({ defineTool }) {\n  return defineTool({ name: "fake_tool", description: "", parameters: {}, async execute() { return {}; } });\n}\n' },
    { file: "organs/fake.mjs", source: 'function applyOperation(op) {\n    if (op.t === "write") {\n      return op;\n    }\n}\nexport { applyOperation };\n' },
    { file: "fake-cli.mjs", source: 'const argv = process.argv.slice(2);\nconsole.log(argv.length);\n' },
    { file: "lib/fake.mjs", source: 'export function readConfig(config) { return config.root; }\n' },
    { file: "lib/fake-env.mjs", source: 'export function env() { return process.env.FAKE_X; }\n' },
    { file: "index-fake.js", source: 'export function applyPlugin(ctx) { ctx.on("fake/event", async (payload) => { await payload; }); }\n' },
    { file: "lib/fake-render.mjs", source: 'import { flat } from "./format.mjs";\nexport function renderX(value) { return `x=${flat(value)}`; }\n' },
    { file: "index-fake-register.js", source: 'export function apply(ctx) { ctx.tools.register({ name: "x" }); }\n' },
  ];
  const { holes } = scanLive({ sources });
  const shapes = new Set(holes.map((hole) => hole.shape));
  const expected = ["tool-execute", "op-branch", "cli-params", "config-read", "env-read", "event-handler", "render-exit", "host-register"];
  const missing = expected.filter((shape) => !shapes.has(shape));
  if (missing.length > 0) throw new Error(`没认出的形状：${missing.join("、")}（实得 ${[...shapes].join("、") || "空"}）`);
  if (holes.length !== expected.length) throw new Error(`合成夹具应恰好 ${expected.length} 孔，实得 ${holes.length} 孔：${holes.map((hole) => hole.id).join(" | ")}`);
}

/** H2：表空 → live 里每个孔都报 no-decl；当前树应为 85。 */
function emptyTableShowsNoDecl() {
  const liveTable = realLive();
  const entries = compare({ entries: {} }, liveTable);
  const noDecl = entries.filter((entry) => entry.kind === "no-decl");
  const liveCount = Object.keys(liveTable.holes).length;
  if (noDecl.length !== liveCount) throw new Error(`表空应报 ${liveCount} 条 no-decl，实得 ${noDecl.length}`);
  if (noDecl.length !== 85) throw new Error(`当前树孔数应为 85（口径基线），实得 ${noDecl.length}`);
}

/** H3：表里加一个假孔 → no-live。 */
function fakeDeclaredShowsNoLive() {
  const fake = "lib/fake.mjs::nobody#tool-execute";
  const entries = compare({ entries: { ...SELF_DECL.entries, [fake]: { id: fake, family: "lib/fake", duties: ["read"], why: "测试假孔" } } }, realLive());
  const hit = entries.find((entry) => entry.key === fake && entry.kind === "no-live");
  if (hit === undefined) throw new Error(`假孔应报 no-live：${entries.filter((entry) => entry.key === fake).map((entry) => entry.kind).join(",") || "没有条目"}`);
}

/** H4：把某孔 duties 改缺一项 → unknown-live 点名（当前树确定有一项推导 duty）。 */
function missingDutyShowsUnknownLive() {
  const liveTable = realLive();
  const target = Object.keys(liveTable.holes).find((id) => liveTable.holes[id].duties.length >= 2);
  if (target === undefined) throw new Error("没有可测的孔（所有孔 duty 都 <2）");
  const declared = { ...SELF_DECL };
  const truncated = { ...declared[target], duties: declared[target].duties.slice(0, -1) };
  const entries = compare({ entries: { ...declared, [target]: truncated } }, liveTable);
  const hit = entries.find((entry) => entry.key === target && entry.kind === "unknown-live");
  if (hit === undefined) throw new Error(`改缺一项 duty 应报 unknown-live：${target}`);
  if (!hit.hint.includes("职能超出声明")) throw new Error(`unknown-live 的 hint 应写「职能超出声明」：${hit.hint}`);
}

/** H5：词表外的边界形状（process.on，且不是 CLI 入口）→ unknown-shape。 */
function unknownShapeIsReported() {
  const liveTable = live({ sources: [{ file: "lib/hook.mjs", source: 'process.on("uncaughtException", () => {});\n' }] });
  const entries = compare({ entries: {} }, liveTable);
  const hit = entries.find((entry) => entry.kind === "unknown-shape");
  if (hit === undefined) throw new Error(`process.on 应报 unknown-shape：${entries.map((entry) => entry.kind).join(",") || "没有条目"}`);
}

/** H6：真实树：声明 == 实况（报告 0 条）。 */
function realTreeCompareEmpty() {
  const entries = compare(decl, realLive());
  if (entries.length !== 0) {
    throw new Error(`真实树孔卡对拍应 0 条，实得 ${entries.length} 条：${entries.slice(0, 3).map((entry) => `${entry.kind} ${entry.key}`).join(" | ")}`);
  }
}

/** H7：表自身形状（id 格式 / duties 词表 / family / why / 85 条）+ 反向豁免形状（≤2、具名、写 why）。 */
function tableShapeValid() {
  realTreeDeclaredBaseline();
  const problems = problemsOf(decl.entries);
  if (problems.length > 0) throw new Error(problems.join("；"));
  const exemptProblems = [];
  if (DUTY_UNSUPPORTED_EXEMPT.length > 2) exemptProblems.push(`duty-unsupported 豁免 ${DUTY_UNSUPPORTED_EXEMPT.length} 条 > 2`);
  for (const exempt of DUTY_UNSUPPORTED_EXEMPT) {
    if (typeof exempt?.id !== "string" || SELF_DECL[exempt.id] === undefined) exemptProblems.push(`${exempt?.id ?? "?"}: 豁免 id 不是表里的孔`);
    if (!DUTY_SET.has(exempt?.duty)) exemptProblems.push(`${exempt?.id ?? "?"}: 豁免 duty 非法 ${JSON.stringify(exempt?.duty)}`);
    if (typeof exempt?.why !== "string" || exempt.why.trim() === "") exemptProblems.push(`${exempt?.id ?? "?"}: 豁免缺 why`);
  }
  if (exemptProblems.length > 0) throw new Error(exemptProblems.join("；"));
}

/** H8：声明多写一个假 duty → duty-unsupported 点名（双向的反向半边）。 */
function declaredExtraDutyShowsUnsupported() {
  const liveTable = realLive();
  const target = Object.keys(liveTable.holes).find((id) => DUTIES.some((duty) => !liveTable.holes[id].duties.includes(duty)));
  if (target === undefined) throw new Error("没有可造反向红例的孔（所有孔的 duty 都占满 8 词表）");
  const extraDuty = DUTIES.find((duty) => !liveTable.holes[target].duties.includes(duty));
  const declared = { ...SELF_DECL, [target]: { ...SELF_DECL[target], duties: [...SELF_DECL[target].duties, extraDuty] } };
  const entries = compare({ entries: declared }, liveTable);
  const hit = entries.find((entry) => entry.key === target && entry.kind === "duty-unsupported");
  if (hit === undefined) throw new Error(`声明多写 ${extraDuty} 应报 duty-unsupported：${entries.filter((entry) => entry.key === target).map((entry) => entry.kind).join(",") || "没有条目"}`);
  if (!hit.hint.includes("声明缺推导支撑")) throw new Error(`duty-unsupported 的 hint 应写「声明缺推导支撑」：${hit.hint}`);
  if (!hit.hint.includes(extraDuty)) throw new Error(`duty-unsupported 应点名 duty ${extraDuty}：${hit.hint}`);
}

export const checks = [
  ["孔卡：8 类形状都能识别（合成夹具）", shapeVocabularyCanary],
  ["孔卡：表空 → live 全报 no-decl（85）", emptyTableShowsNoDecl],
  ["孔卡：假孔 → no-live", fakeDeclaredShowsNoLive],
  ["孔卡：duties 改缺一项 → unknown-live", missingDutyShowsUnknownLive],
  ["孔卡：声明多写 duty → duty-unsupported", declaredExtraDutyShowsUnsupported],
  ["孔卡：词表外形状 → unknown-shape", unknownShapeIsReported],
  ["孔卡：真实树声明 == 实况（0 条）", realTreeCompareEmpty],
  ["孔卡：表自身形状与 85 条基线（含反向豁免 ≤2）", tableShapeValid],
];

async function main() {
  let failed = 0;
  for (const [title, fn] of checks) {
    try {
      const result = await fn();
      if (result === false) throw new Error("返回 false");
      console.log(`PASS ${title}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${title}：${error?.message ?? error}`);
    }
  }
  // 报告模式：直接跑本文件打印条目、恒 exit 0（条目不判红；判红在 decl 套件的 checks）。
  const entries = compare(decl, realLive());
  const counts = countKinds(entries);
  console.log(`\n孔卡报告：${entries.length} 条${entries.length === 0 ? "" : `（${Object.entries(counts).map(([kind, count]) => `${kind} ${count}`).join("、")}）`}`);
  for (const entry of entries.slice(0, 20)) console.log(`  ${entry.kind} ${entry.key}`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) await main();
