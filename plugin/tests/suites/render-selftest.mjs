// 渲染通道套件（批 C15 起步，C23 改真对拍）：声明面 ↔ 实况面三条对拍 + 证据闭合回归。
//
// 判据：
//   1-3. 证据闭合（合成夹具，不扫真树）：flat / JSON.stringify / 常量 / 语法 number·boolean 放行；
//        single/multi 按字面量判；字段登记（RENDER_FIELDS）与未登记字段。
//   4. 扫描面 = 声明里的全部 visible（实况逐个在册；client.js 在、gate.mjs/organs 不在）。
//   5. 声明归类完整：RENDER_VISIBLE / RENDER_EXCLUDED 每条都有 why、不重复、不交集、无空项。
//   6. 实况对拍 0 条：surfaceProblems(声明, runtimeFiles) 空（unknown-file / no-live 都为 0）。
//   7. 生产树证据闭合 0 条（compare 空；gate 的 decl 步骤按名单跑的就是这条）。
//   8. unknown-file 能红：实况多一个未归类文件 → 点名红。
//   9. no-live 能红：visible 里有一个实况不存在的文件 → 点名红。
//  10. excluded 不做证据闭合（归类的后果）：同一份带未闭合插值的源码，visible 里红、移出 visible 后不查。
//  11. client.js 条目为 0（浏览器侧单独点名）。
//
// 不拥有：引擎、声明表（只读）。covers 点名三个文件（covers-gap 不认 "*"）：client.js 进面后
// 改它必须把本套件选上（--changed=client.js），否则浏览器侧的缺口又落回「改了没人跑」。
import { check, PLUGIN } from "../harness.mjs";
import { buildDecl, compare, decl as tableDecl, live, runtimeFiles, surfaceProblems } from "../decl/render.mjs";
import { RENDER_EXCLUDED, RENDER_VISIBLE } from "../../immunity/tables/render-table.mjs";

export const covers = ["tests/decl/render.mjs", "immunity/tables/render-table.mjs", "client.js"];

const FILE = "tools/fixture-render.mjs";
const OUTLET = `${FILE}::render`;

// 合成源码：五种安全形态 + 三种不安全形态；multi 用「转义 \n」与「真换行」各一条。
const SOURCE = [
  "const CONST_VALUE = 1;",
  "function render(items, obj) {",
  "  const a = `num ${items.length}`;",
  "  const b = `flat ${flat(items.key)}`;",
  "  const c = `json ${JSON.stringify(obj)}`;",
  "  const d = `bool ${true}`;",
  "  const e = `lit ${CONST_VALUE}`;",
  "  const f = `field ${obj.key}`;",
  "  const g = `bad ${String(obj.bad)}`;",
  "  const k = `label ${label(obj.flag)}`;",
  "  const h = `multi ${obj.alsoBad}\\nnext`;",
  "  const i = `actual ${obj.thirdBad}",
  "next`;",
  "  const j = `unreg ${obj.unregistered}`;",
  "  return a + b + c + d + e + f + g + k + h + i + j;",
  "}",
  "",
].join("\n");

const decl = buildDecl({ fields: [{ field: "key", why: "夹具：渲染文本只取 key" }] });
const entries = compare(decl, live({ sources: { [FILE]: SOURCE } }));

const unknown = (expr) => entries.filter((entry) => entry.kind === "unknown-live" && entry.key === `${OUTLET}::${expr}`);
const short = () => entries.map((entry) => `${entry.kind}::${entry.key}`).join("、") || "空清单";

// 带一处未闭合插值的合成源码：用来证明「visible 才查证据，excluded 不查」。
const UNCLOSED = ["function badge(obj) {", "  return `bad ${String(obj.raw)}`;", "}", ""].join("\n");

export async function run() {
  // 1. 证据闭合：有安全证据的 splice 自动通过（不需要逐条登记），无证据才落 unknown-live。
  check(
    "render：证据闭合 canary（flat/JSON/常量/number/boolean 自动放行，String(x) 不放行）",
    unknown("items.length").length === 0 &&
      unknown("flat(items.key)").length === 0 &&
      unknown("JSON.stringify(obj)").length === 0 &&
      unknown("true").length === 0 &&
      unknown("CONST_VALUE").length === 0 &&
      unknown("label(obj.flag)").length === 0 &&
      unknown("String(obj.bad)").length === 1,
    short(),
  );

  // 2. single/multi 按所属字面量：转义 \n 与真换行都算 multi，里面的不安全 splice 不套单行规则。
  check(
    "render：single/multi 按字面量判（含 \\n 的 multi 放行，单行才查证据）",
    unknown("obj.alsoBad").length === 0 && unknown("obj.thirdBad").length === 0 && unknown("String(obj.bad)").length === 1,
    short(),
  );

  // 3. 字段登记：登记的 x.y 放行；未登记字段落 unknown-live 且在 hint 里说「字段未登记」。
  const unregistered = unknown("obj.unregistered");
  check(
    "render：字段登记（已登记 x.y 放行，未登记字段 → unknown-live）",
    unknown("obj.key").length === 0 &&
      unregistered.length === 1 &&
      String(unregistered[0]?.hint ?? "").includes("字段未登记"),
    short(),
  );

  // 4. 扫描面 = 声明里的全部 visible：实况逐个在册，不靠手写目录列表。
  const observed = live();
  const files = new Set(Object.values(observed.outlets).map((outlet) => outlet.file));
  const visible = new Set(tableDecl.visible);
  const missing = [...visible].filter((file) => !files.has(file));
  const extra = [...files].filter((file) => !visible.has(file));
  check(
    "render：扫描面 = 声明里的全部 visible（动态实况逐个在册）",
    missing.length === 0 &&
      extra.length === 0 &&
      files.size === visible.size &&
      visible.size === 15 &&
      files.has("client.js") &&
      files.has("lib/format.mjs") &&
      files.has("lib/status-text.mjs") &&
      !files.has("gate.mjs") &&
      !files.has("lib/entry-surface.mjs") &&
      ![...files].some((file) => file.startsWith("organs/")),
    `缺 ${missing.join("、") || "无"}；多 ${extra.join("、") || "无"}；文件数 ${files.size}（visible ${visible.size}）`,
  );

  // 5. 声明归类完整：visible/excluded 每条都要有 why，不重复、不交集、无空项。
  const declaration = [
    ...RENDER_VISIBLE.map((item) => ({ ...item, kind: "visible" })),
    ...RENDER_EXCLUDED.map((item) => ({ ...item, kind: "excluded" })),
  ];
  const shapeProblems = [];
  const seen = new Map();
  for (const item of declaration) {
    if (typeof item.file !== "string" || item.file.trim() === "") shapeProblems.push("有空 file");
    if (typeof item.why !== "string" || item.why.trim() === "") shapeProblems.push(`${item.file} 缺 why`);
    if (seen.has(item.file)) shapeProblems.push(`${item.file} 重复（${seen.get(item.file)} 与 ${item.kind}）`);
    else seen.set(item.file, item.kind);
  }
  const excludedFiles = new Set(RENDER_EXCLUDED.map((item) => item.file));
  const overlap = RENDER_VISIBLE.filter((item) => excludedFiles.has(item.file)).map((item) => item.file);
  check(
    "render：声明归类完整（visible/excluded 都有 why，不重复、不交集）",
    shapeProblems.length === 0 && overlap.length === 0 && RENDER_VISIBLE.length === 15,
    `问题：${[...shapeProblems, ...overlap.map((file) => `${file} 同时 visible/excluded`)].slice(0, 5).join("；") || "无"}；visible ${RENDER_VISIBLE.length} / excluded ${RENDER_EXCLUDED.length}`,
  );

  // 6. 实况对拍 0 条：实况面动态枚举后，每个文件都已在声明里归类，visible 也都在实况里。
  const realFiles = runtimeFiles(PLUGIN);
  const surface = surfaceProblems(tableDecl, realFiles);
  check(
    "render：实况对拍 0 条（unknown-file / no-live 都为空）",
    surface.length === 0,
    `非空 ${surface.length} 条：${surface.slice(0, 5).map((entry) => `${entry.kind}::${entry.key}`).join("；")}`,
  );

  // 7. 生产树执法：真实声明表 + 真实扫描面（= visible）→ compare 必须空；gate 的 decl 步骤按名单跑的就是这条。
  const productionEntries = compare(tableDecl, live());
  check(
    "render：生产树证据闭合 0 条（执法）",
    productionEntries.length === 0,
    `非空 ${productionEntries.length} 条：${productionEntries.slice(0, 5).map((entry) => `${entry.kind}::${entry.key}`).join("；")}`,
  );

  // 8. unknown-file 能红：实况里多一个未归类文件（输入用声明清单 + 一个外来文件，不掺实况面的临时文件）。
  const unknownRed = surfaceProblems(tableDecl, [...tableDecl.visible, "tmp-new-surface.mjs"]);
  check(
    "render：未归类文件 → unknown-file 红并点名",
    unknownRed.length === 1 &&
      unknownRed[0].kind === "unknown-file" &&
      String(unknownRed[0].key).startsWith("tmp-new-surface.mjs::"),
    `实得：${unknownRed.map((entry) => `${entry.kind}::${entry.key}`).join("；") || "空清单"}`,
  );

  // 9. no-live 能红：visible 里有一个实况不存在的文件（用声明清单自身当输入，不掺实况面的临时文件）。
  const missingRed = surfaceProblems(tableDecl, tableDecl.visible.filter((file) => file !== "client.js"));
  check(
    "render：visible 缺文件 → no-live 红并点名",
    missingRed.length === 1 && missingRed[0].kind === "no-live" && String(missingRed[0].key).startsWith("client.js::"),
    `实得：${missingRed.map((entry) => `${entry.kind}::${entry.key}`).join("；") || "空清单"}`,
  );

  // 10. excluded 不做证据闭合：同一份带未闭合插值的源码，在 visible 里红；移出 visible（= 归 excluded）后不查。
  const inVisible = compare(buildDecl({ fields: [] }), live({ sources: { "client.js": UNCLOSED }, visible: ["client.js"] }));
  const outOfVisible = compare(buildDecl({ fields: [] }), live({ sources: { "client.js": UNCLOSED }, visible: [] }));
  check(
    "render：excluded 的文件不做证据闭合（归类即豁免检查）",
    inVisible.length === 1 && inVisible[0].kind === "unknown-live" && outOfVisible.length === 0,
    `visible 内 ${inVisible.length} 条、移出后 ${outOfVisible.length} 条：${short()}`,
  );

  // 11. 浏览器侧（C22 扩面）：client.js 是自插值的用户可见面，它自己的条目也必须为 0——单独点名。
  const clientEntries = productionEntries.filter((entry) => String(entry.live?.outlet ?? entry.key).startsWith("client.js::"));
  check(
    "render：浏览器侧 client.js 进面且条目为 0",
    files.has("client.js") && clientEntries.length === 0,
    `client.js 条目 ${clientEntries.length} 条：${clientEntries.slice(0, 5).map((entry) => `${entry.kind}::${entry.key}`).join("；") || "无"}`,
  );
}
