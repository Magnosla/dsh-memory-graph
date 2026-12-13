// op 白名单：结构操作 t 的表（immunity/tables/op-table.mjs）与器官分支、测试构造的三向对拍，
// 加上字段闭合集合与字段形状对拍（C12b）。
//
// 拥有：本套件的七条断言（表↔分支、每类型至少一次真实构造、未知类型被拒、表完整性、
//       字段集合↔分支体、字段形状↔已知闸、义务表点名的断言存在）。
// 不拥有：夹具（../harness.mjs）、op 的实现（organs/ledger.mjs 只读）、表本身（immunity/tables/op-table.mjs）、
//        扫描纯函数（../ops-scan.mjs）。
// covers: immunity/tables/op-table.mjs, organs/ledger.mjs

import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, freshRoot, PLUGIN, runEach } from "../harness.mjs";
import { createLedger } from "../../organs/ledger.mjs";
import { OPS } from "../../immunity/tables/op-table.mjs";
import { FIELD_SHAPES } from "../../lib/decl-scan.mjs";
import { branchBlocks, fieldsIn, isArrayMisfire, shapeOf } from "../ops-scan.mjs";

const TS = "2026-12-12T00:00:00.000Z";
const LEDGER = join(PLUGIN, "organs", "ledger.mjs");
const TESTS = join(PLUGIN, "tests");
const OWN_FILE = fileURLToPath(import.meta.url);

// op.t === "<x>" 的字面量分支。`op.t === "link" || op.t === "unlink"` 这种合写会分别命中两次；
// 分支体里再判一次 `op.t === "link"`（600 行）也照样收进集合——对拍只看「有哪些 t」。
const BRANCH_RE = /op\.t\s*===\s*"([A-Za-z]+)"/g;
// 测试里真实构造 op 的写法：`{ t: "write", ... }`。verdict: 之类以 t 结尾的字段不命中（\b 卡在 t 前）。
const CONSTRUCT_RE = /\bt:\s*"([A-Za-z]+)"/g;

function walk(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, rel) : [rel];
  });
}

function matches(re, text) {
  const found = new Set();
  for (const match of text.matchAll(re)) found.add(match[1]);
  return found;
}

function diff(leftName, left, rightName, right) {
  const onlyLeft = [...left].filter((item) => !right.has(item)).sort();
  const onlyRight = [...right].filter((item) => !left.has(item)).sort();
  if (onlyLeft.length === 0 && onlyRight.length === 0) return "";
  return `${leftName}有、${rightName}无：${onlyLeft.join("、") || "（无）"}；${rightName}有、${leftName}无：${onlyRight.join("、") || "（无）"}`;
}

// 器官这一侧的 t 集合：static 扫源码，不运行分支（未知类型那条才真跑）。
function branchTypes() {
  return matches(BRANCH_RE, readFileSync(LEDGER, "utf8"));
}

// 测试这一侧的 t 集合：扫 tests/ 下全部 .mjs（suites + 工具）。
// 排除本文件自身：否则在这里写一个 `t: "areaUndef"` 字面量就算「构造过」，对拍自证。
function constructedTypes() {
  const found = new Set();
  for (const rel of walk(TESTS)) {
    if (!rel.endsWith(".mjs")) continue;
    const full = join(TESTS, rel);
    if (full === OWN_FILE) continue;
    for (const type of matches(CONSTRUCT_RE, readFileSync(full, "utf8"))) found.add(type);
  }
  return found;
}

function testTableMatchesBranches() {
  const table = new Set(OPS.map((entry) => entry?.t));
  const branches = branchTypes();
  check(
    "op 白名单：表与器官分支双向相等",
    diff("表", table, "分支", branches) === "",
    diff("表", table, "分支", branches),
  );
}

function testEveryTypeConstructed() {
  // 只在表里列一条不叫「活着」：每种 op 至少要在某个套件里真被 append/mutate 一次，
  // 否则分支写错也全绿（表↔分支对拍只证明两边名字一样）。
  const constructed = constructedTypes();
  const missing = [...new Set(OPS.map((entry) => entry?.t))].filter((type) => !constructed.has(type));
  check(
    "op 白名单：每个类型至少被真实构造一次",
    missing.length === 0,
    `tests/ 里没有构造：${missing.join("、")}`,
  );
}

async function testUnknownTypeRejected() {
  // 白名单之外的类型必须在器官层被拒：migrate / CLI 是侧门，绕过工具参数也进不来新 op。
  const root = freshRoot("op-unknown");
  try {
    const ledger = createLedger({ graphPath: join(root, "graph.json"), now: () => TS });
    ledger.load();
    let message = "";
    try {
      await ledger.append({ t: "no-such-op" });
    } catch (error) {
      message = String(error?.message ?? error);
    }
    check("op 白名单：未知类型在器官被拒", message.includes("未知的结构操作"), message || "没有报错");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function testTableShape() {
  const problems = [];
  const seen = new Set();
  OPS.forEach((entry, index) => {
    const at = `第 ${index + 1} 条`;
    if (typeof entry?.t !== "string" || entry.t.trim() === "") problems.push(`${at}的 t 为空`);
    if (typeof entry?.why !== "string" || entry.why.trim() === "") problems.push(`${at}（${String(entry?.t)}）缺 why`);
    const t = entry?.t;
    if (typeof t === "string") {
      if (seen.has(t)) problems.push(`重复的 t：${t}`);
      seen.add(t);
    }
  });
  check("op 白名单：表每行都有 t/why 且 t 不重复", problems.length === 0, problems.join("；"));
}

// —— C12b：字段闭合集合与形状对拍 ——

// 与 scanFieldGate 的产出词表对得上、才做严格比对。uuid / boolean / node 是域类型：
// 2026-12-12（H 轮 op 形状补齐）起识别器能推导它们（normalizeNode → node、typeof !== "boolean" → boolean、
// `String(op.id ?? "")` 进 .get 查 → uuid），所以也进严格比对，不再只报告「未比对」。
// 2026-12-12（词表单源）：词表唯一出处是 lib/decl-scan.mjs 的 FIELD_SHAPES，本文件不再手抄一份；
// 词表外的 type 由 testForeignFieldTypes 对拍红。
const SCANNED_SHAPES = new Set(FIELD_SHAPES);
// 与 tests/selftest.mjs 的 validateCheckNames 同口径：只认字面量 check 名（模板拼的跳过）。
const CHECK_LITERAL_RES = [
  /\bcheck\(\s*"((?:[^"\\]|\\.)*)"/g,
  /\bcheck\(\s*'((?:[^'\\]|\\.)*)'/g,
  /\bcheck\(\s*`((?:[^`\\]|\\.)*)`/g,
];

function blocksByType() {
  const blocks = branchBlocks(readFileSync(LEDGER, "utf8"));
  const byType = new Map();
  for (const block of blocks) for (const type of block.types) byType.set(type, block.body);
  return { blocks, byType };
}

function testFieldSets() {
  // 分支体里出现 op.<字段> 却没声明 → 红；声明了却没出现 → 红（表漂）。
  // 合写分支（link || unlink）是一个分支体，按两类型声明的并集对拍。
  const { blocks } = blocksByType();
  const problems = [];
  for (const block of blocks) {
    const declared = new Set();
    for (const type of block.types) {
      for (const field of Object.keys(OPS.find((entry) => entry.t === type)?.fields ?? {})) declared.add(field);
    }
    const problem = diff(`分支体（${block.types.join("+")}）`, fieldsIn(block.body), "表", declared);
    if (problem !== "") problems.push(problem);
  }
  check("op 白名单：字段集合与分支体双向相等", problems.length === 0, problems.join("；"));
}

function testFieldShapes() {
  // 声明形状 vs scanFieldGate 的实况：已知形状不一致 → 红（「新形态」）。
  // unknown 仍只记录不猜（但本函数末两条 check 要求它为 0）；域类型 uuid/boolean/node 已进严格比对。
  const { byType } = blocksByType();
  const mismatches = [];
  const unknown = [];
  const artifacts = [];
  const domainTypes = [];
  for (const entry of OPS) {
    const body = byType.get(entry.t) ?? "";
    for (const [field, declared] of Object.entries(entry.fields ?? {})) {
      const at = `${entry.t}.${field}`;
      if (!SCANNED_SHAPES.has(declared?.type)) {
        domainTypes.push(at);
        continue;
      }
      const actual = shapeOf(field, body);
      if (actual === null) {
        unknown.push(at);
        continue;
      }
      if (actual.shape === declared.type) continue;
      if (declared.type === "string[]" && actual.shape === "string" && isArrayMisfire(field, body)) {
        artifacts.push(at);
        continue;
      }
      mismatches.push(`${at}：声明 ${declared.type}，实况 ${actual.shape}`);
    }
  }
  console.log(
    `  op 字段形状报告：unknown ${unknown.length} 个（${unknown.join("、") || "无"}）；` +
      `isArray 误判 ${artifacts.length} 个（${artifacts.join("、") || "无"}）；` +
      `域类型未比对 ${domainTypes.length} 个（${domainTypes.join("、") || "无"}）`,
  );
  check("op 白名单：字段形状与已知闸一致", mismatches.length === 0, mismatches.join("；"));
  // 2026-12-12（H 轮形状面补齐）：形状面覆盖从「约 5/23」推到全量——两份不变量：
  // ① 每个字段都能被识别器推导出形状（unknown 0）；② 域类型（uuid/boolean/node）也进严格比对（未比对 0）。
  // 这两条把原先「只打印不判红」的报告行变成执法：新增字段/新闸形态导致识别不出时，套件直接红。
  check("op 白名单：字段形状全部可推导（unknown 为 0）", unknown.length === 0, unknown.join("、"));
  check("op 白名单：域类型已进入严格比对（未比对为 0）", domainTypes.length === 0, domainTypes.join("、"));
}

function testDeclaredChecksExist() {
  // checks 是「这条义务由哪条断言钉住」——名字写错/断言删了不能静默。
  const declared = new Set();
  for (const entry of OPS) {
    for (const field of Object.values(entry.fields ?? {})) {
      for (const name of field?.checks ?? []) declared.add(name);
    }
  }
  const known = new Set();
  for (const rel of walk(TESTS)) {
    if (!rel.endsWith(".mjs")) continue;
    const text = readFileSync(join(TESTS, rel), "utf8");
    for (const pattern of CHECK_LITERAL_RES) {
      for (const match of text.matchAll(pattern)) if (!match[1].includes("${")) known.add(match[1]);
    }
  }
  const missing = [...declared].filter((name) => !known.has(name));
  check("op 白名单：义务表点名的断言都真实存在", missing.length === 0, `tests/ 里找不到：${missing.join("、")}`);
}

function testArrayShapeCanary() {
  // C13 canary：识别器必须把 Array.isArray(op.area) 读成 string[]，而不是 enum 闸的 string。
  // 合成分支体，不依赖 ledger（这测的是 lib/decl-scan.mjs 的识别口径；删掉它 ops 会红在别处但不点名原因）。
  const fixture =
    'if (!Array.isArray(op.area)) {\n  throw new Error("必须是数组");\n}\nconst wanted = op.area.map((entry) => entry);';
  const actual = shapeOf("area", fixture);
  check(
    "op 白名单：Array.isArray 推导为 string[]（识别器 canary）",
    actual !== null && actual.shape === "string[]",
    actual === null ? "识别器返回 null" : `实得 ${JSON.stringify(actual)}`,
  );
}

// —— 2026-12-12（词表单源 + coerce-string） ——

/** 表里每个 type 都必须是 FIELD_SHAPES 的成员；帮助函数单独抽出来，便于注入假表证明它会红。 */
function foreignFieldTypes(ops) {
  const problems = [];
  for (const entry of ops) {
    for (const [field, declared] of Object.entries(entry?.fields ?? {})) {
      if (typeof declared?.type !== "string") {
        problems.push(`${String(entry?.t)}.${field}：type 不是字符串`);
      } else if (!FIELD_SHAPES.includes(declared.type)) {
        problems.push(`${String(entry?.t)}.${field}：type「${declared.type}」不在 FIELD_SHAPES 词表里`);
      }
    }
  }
  return problems;
}

function testForeignFieldTypes() {
  // 词表外即红：op-table 的 type 是声明，FIELD_SHAPES 是识别器能产出的值域；两边各写一份就会漂。
  const problems = foreignFieldTypes(OPS);
  check("op 白名单：字段类型都在 FIELD_SHAPES 词表内", problems.length === 0, problems.join("；"));
  // canary：注入词表外 type → 必须红（真实表今天是干净的，没有这条断言就证明不了它会红）。
  const injected = foreignFieldTypes([{ t: "fake", fields: { x: { type: "mystery-shape" } } }]);
  check("op 白名单：词表外 type 对拍红（canary）", injected.length > 0, injected.join("；") || "没有红");
}

function testCoerceShapeCanary() {
  // 只归一、无类型闸的 op 字段 → coerce-string（String(...) / ?? now() / planEdgeChange(...)）。
  // 旧词表下这三类被记成 string；新词表必须分开，否则「实现把任意输入折成字符串」会被读成「有字符串闸」。
  const untyped = shapeOf("ts", "const ts = op.ts ?? now();");
  check(
    "op 白名单：只归一无类型闸 → coerce-string（识别器 canary）",
    untyped !== null && untyped.shape === "coerce-string",
    untyped === null ? "识别器返回 null" : `实得 ${JSON.stringify(untyped)}`,
  );
  const typed = shapeOf("ts", 'if (typeof op.ts !== "string") {\n  throw new Error("必须是字符串");\n}');
  check(
    "op 白名单：有 typeof 闸 → string（coerce 反例）",
    typed !== null && typed.shape === "string",
    typed === null ? "识别器返回 null" : `实得 ${JSON.stringify(typed)}`,
  );
}

export const covers = [
  "immunity/tables/op-table.mjs",
  "organs/ledger.mjs",
  "lib/decl-scan.mjs",
];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "testTableMatchesBranches",
    asserts: [
      "op 白名单：表与器官分支双向相等",
    ],
    run: async () => {
      await prologue();
      await testTableMatchesBranches();
    },
  },
  {
    name: "testEveryTypeConstructed",
    asserts: [
      "op 白名单：每个类型至少被真实构造一次",
    ],
    run: async () => {
      await prologue();
      await testEveryTypeConstructed();
    },
  },
  {
    name: "testUnknownTypeRejected",
    asserts: [
      "op 白名单：未知类型在器官被拒",
    ],
    run: async () => {
      await prologue();
      await testUnknownTypeRejected();
    },
  },
  {
    name: "testTableShape",
    asserts: [
      "op 白名单：表每行都有 t/why 且 t 不重复",
    ],
    run: async () => {
      await prologue();
      await testTableShape();
    },
  },
  {
    name: "testFieldSets",
    asserts: [
      "op 白名单：字段集合与分支体双向相等",
    ],
    run: async () => {
      await prologue();
      await testFieldSets();
    },
  },
  {
    name: "testFieldShapes",
    asserts: [
      "op 白名单：字段形状与已知闸一致",
      "op 白名单：字段形状全部可推导（unknown 为 0）",
      "op 白名单：域类型已进入严格比对（未比对为 0）",
    ],
    run: async () => {
      await prologue();
      await testFieldShapes();
    },
  },
  {
    name: "testDeclaredChecksExist",
    asserts: [
      "op 白名单：义务表点名的断言都真实存在",
    ],
    run: async () => {
      await prologue();
      await testDeclaredChecksExist();
    },
  },
  {
    name: "testArrayShapeCanary",
    asserts: [
      "op 白名单：Array.isArray 推导为 string[]（识别器 canary）",
    ],
    run: async () => {
      await prologue();
      await testArrayShapeCanary();
    },
  },
  {
    name: "testForeignFieldTypes",
    asserts: [
      "op 白名单：字段类型都在 FIELD_SHAPES 词表内",
      "op 白名单：词表外 type 对拍红（canary）",
    ],
    run: async () => {
      await prologue();
      await testForeignFieldTypes();
    },
  },
  {
    name: "testCoerceShapeCanary",
    asserts: [
      "op 白名单：只归一无类型闸 → coerce-string（识别器 canary）",
      "op 白名单：有 typeof 闸 → string（coerce 反例）",
    ],
    run: async () => {
      await prologue();
      await testCoerceShapeCanary();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
