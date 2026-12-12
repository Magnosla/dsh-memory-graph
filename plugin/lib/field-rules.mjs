// 字段的域（2026-12-10）：每个可写入字段的「上限 + 形状」判据的唯一出口。
//
// 为什么收口：EN-5（scope 无上限）、EN-8（body 无上限）、EN-7（器官层区名不过品牌）是同一类病——
// 同一个域的判据散在消费方，工具、器官、graph-check 各写一份，修一处漏两处。这里只导出**能力函数**
// （问题清单、抛错或品牌归一），调用方不再自己比较长度、不再自己写控制字符正则。常量在 lib/limits.mjs。
//
// 实现仍归各字段的生产者，本文件只做唯一出口，不复制判据：
//   key   → lib/model.mjs 的 keyShapeProblems/assertKeyShape（写入、器官与 graph-check 共用）
//   scope → lib/scope.mjs 的 scopeProblems（形状仍是 SCOPE_RE 一份）
//   body  → 本文件（整段散文只限长度；换行是正文的一部分，不按控制字符拒）
//   area  → lib/area-table.mjs 的 checkAreaName/checkAreaDesc（品牌函数：调用即归一+拒非法）
//
// 契约：assertKeyShape(raw) / keyShapeProblems(raw) / scopeProblems(raw) / bodyProblems(text) /
//       assertBody(text) / oneLineProblems(raw, where) / assertOneLine(raw, where) /
//       areaNameOf(raw, where) / areaDescOf(raw, where)。
// 不导出裸表/裸常量：要判就调函数，别把上限抄走。
import { BODY_MAX } from "./limits.mjs";
import { checkAreaDesc, checkAreaName } from "./area-table.mjs";

export { assertKeyShape, keyShapeProblems } from "./model.mjs";
export { scopeProblems } from "./scope.mjs";

/** body 的域：整段散文只限长度。 */
export function bodyProblems(text) {
  const value = String(text ?? "");
  const length = [...value].length;
  if (length > BODY_MAX) {
    return [
      `body 不能超过 ${BODY_MAX} 字；收到 ${length} 字。长篇内容存成文件，body 里写路径与一句摘要。`,
    ];
  }
  return [];
}

/** 写入/自检共用：body 超长就抛（话术带上限与实收长度）。 */
export function assertBody(text) {
  const problems = bodyProblems(text);
  if (problems.length > 0) throw new Error(problems[0]);
  return String(text ?? "");
}

/**
 * 「一行」字段的形状闸（2026-12-12 A13）：不许含控制字符。
 * 换行/制表符能把一条记录拆成两行（伪造一行结果），NUL 能撕裂索引行——写入端就该拒，
 * 别指望渲染面兜：渲染面只能折叠空白，救不了已经落盘的 NUL/ESC。
 * 判据与 key（lib/model.mjs）、区名（lib/area-table.mjs）同族；新调用方从这里取，
 * 不再各自写一份控制字符正则。
 */
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
export function oneLineProblems(raw, where = "字段") {
  const value = String(raw ?? "");
  if (!CONTROL_CHAR_RE.test(value)) return [];
  return [
    `${where}不能含控制字符（换行、制表符、NUL 之类）：${JSON.stringify(value).slice(0, 80)}；要写成一行。`,
  ];
}
export function assertOneLine(raw, where = "字段") {
  const problems = oneLineProblems(raw, where);
  if (problems.length > 0) {
    throw new Error(problems[0]);
  }
  return String(raw ?? "");
}

/** 区名的唯一归一（NFKC+trim）+ 长度/控制字符闸；器官与工具都经这里，别再手写。 */
export function areaNameOf(raw, where = "区名") {
  return checkAreaName(raw, where);
}

/** 区描述：与区名同族的长度/控制字符闸（TL-6），只 trim 不改写内容。 */
export function areaDescOf(raw, where = "区描述") {
  return checkAreaDesc(raw, where);
}
