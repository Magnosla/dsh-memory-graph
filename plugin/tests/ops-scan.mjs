// op 字段白名单的静态扫描（纯函数）：按 op.t 切器官分支体、收 op.<字段>、推导形状。
//
// 拥有：从源码文本推「每个分支体用到哪些 op 字段」与「字段的已知形状」。
// 不拥有：声明（immunity/tables/op-table.mjs 的 fields）、I/O 与断言（tests/suites/ops-selftest.mjs）。
// 形状识别不另写：复用 lib/decl-scan.mjs 的 scanFieldGate（唯一生产者，sites-lock 有登记）。
//
// 口径（与 tests/suites/ops-selftest.mjs 的注释一致）：
//   - 顶层分支 = 行首恰好 4 空格的 `if (op.t === "x") {`；6 空格的是分支体内的子判断（link/unlink 各自那半）。
//   - 合写分支（`op.t === "link" || op.t === "unlink"`）算一个分支体，字段集合按两类型的并集对拍——
//     静态文本分不清「unlink 已 return 之后的尾段只属于 link」这类控制流，宁可让声明留在正确类型上、
//     按并集比较，也不做控制流猜测（见报告「存疑」）。
import { scanFieldGate } from "../lib/decl-scan.mjs";
import { sanitize } from "../lib/policy-scan.mjs";

// 行首 4 空格的无条件分支。行尾只允空白（`[ \t]*$` 不吃换行，行首索引才落在 `{` 附近）。
const TOP_BRANCH_RE = /^ {4}if \((op\.t === [^\n]*?)\) \{[ \t]*$/gm;
const GUARD_TYPE_RE = /op\.t === "([A-Za-z]+)"/g;
const FIELD_RE = /\bop\.([A-Za-z_$][\w$]*)/g;

function matchBrace(code, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < code.length; index += 1) {
    if (code[index] === "{") depth += 1;
    else if (code[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

/**
 * 切器官的分支体 → [{ types, body, line }]。
 * 括号配对在 sanitize 后的同长文本上做（字符串/注释被空白化，不会被 `{` 干扰）；
 * body 取原文区间（形状闸要读 `"held"` 这类字符串字面量）。
 */
export function branchBlocks(source) {
  const raw = String(source ?? "");
  const code = sanitize(raw);
  const blocks = [];
  for (const match of code.matchAll(TOP_BRANCH_RE)) {
    const brace = match.index + match[0].lastIndexOf("{");
    const end = matchBrace(code, brace);
    if (end < 0) continue;
    // 类型名要回原文取：sanitize 把 `"write"` 的内容空白化了（同长），扫它只能扫到空格。
    const guard = raw.slice(match.index, match.index + match[0].length);
    const types = [...new Set([...guard.matchAll(GUARD_TYPE_RE)].map((hit) => hit[1]))];
    if (types.length === 0) continue;
    blocks.push({ types, body: raw.slice(brace + 1, end), line: lineAt(code, match.index) });
  }
  return blocks;
}

/** 分支体里出现的 op.<字段>（op.t 不算字段）。注释/字符串先空白化，避免解释性文字误报。 */
export function fieldsIn(body) {
  const found = new Set();
  for (const match of sanitize(String(body ?? "")).matchAll(FIELD_RE)) {
    if (match[1] !== "t") found.add(match[1]);
  }
  return found;
}

/**
 * 字段的已知形状：{ shape, empty } 或 null（认不出 = unknown，不猜）。
 * 扫描文本用分支体原文（enum 臂依赖字符串字面量）；sanitize 会把 `"held"` 抹掉，所以不能先剥字符串。
 */
/**
 * 字段的已知形状：{ shape, empty } 或 null（认不出 = unknown，不猜）。
 * 扫描文本用分支体原文（enum 臂依赖字符串字面量）；sanitize 会把 `"held"` 抹掉，所以不能先剥字符串。
 * 注意：field 只给字段名（"area"），prefix 由 scanFieldGate 拼上；传 "op.area" 会变成
 * "op.op.area"，而裸名分支又会误扫到同名变量——这是 C12a 接口的口径（identity-card 同此）。
 */
export function shapeOf(field, body) {
  return scanFieldGate(field, String(body ?? ""), "op.");
}

/**
 * C12a 识别器的已知误判：`!Array.isArray(op.x)` 会被枚举闸当成 `isArray(op.x)` → string。
 * 只在声明 string[] 时用来把 string 归到「误判」而不是「新形状红」（前提是数组闸真的在）；
 * 需求方（ops 套件）负责把这条局限写进报告——不是把误判洗成正确。
 */
export function isArrayMisfire(field, body) {
  return new RegExp(`!\\s*Array\\.isArray\\(\\s*op\\.${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(
    String(body ?? ""),
  );
}
