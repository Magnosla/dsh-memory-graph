// 豁免面 meta-scan（2026-12-13 批4）：枚举活树里的「豁免形态」，与 EXEMPTION_REGISTRY 对账。
//
// 为什么要枚举而不是只在 registry 里数条目：只数 registry 管不到"新长出来的豁免"——
// 一份新的 `FOO_EXEMPT`、一个新的 JSON `exempt` 字段可以不带任何校验落地，没人发现。
// 三条线索（别只靠一个正则）：
//   ① 声明名：*_EXEMPT / *_EXEMPTIONS / *_EXCEPTION(S) / *_WHITELIST / *_ALLOWLIST / IGNORED_DATA / *_WRITERS；
//   ② JSON 字段名：extern / exempt / exemptions / untested / ignored / whitelist / allowlist；
//   ③ registry 自身（file + exportName/field）——存在性由 registryProblems 校验。
// 纯函数：源码与 JSON 由调用方注入，不读盘、不 exit。
import { registryShapeProblems } from "./exemption-face.mjs";

export const EXEMPTION_NAME_RE = /^[A-Z0-9_]*(?:EXEMPT|EXEMPTIONS|EXCEPTION|EXCEPTIONS|WHITELIST|ALLOWLIST|IGNORED_DATA|WRITERS)$/;
export const EXEMPTION_FIELD_RE = /^(?:extern|exempt|exemptions|untested|ignored|whitelist|allowlist)$/i;

const DECL_RE = /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Z0-9_]*)\b/g;

/**
 * 枚举豁免形态。
 * @param {object} input
 * @param {Array<{file:string, text:string}>} input.sources 源码（生产面 + tests/*.mjs）
 * @param {Array<{file:string, data:unknown}>} input.jsonFiles 已解析的 JSON（tests/*.json）
 * @returns {Array<{id:string, file:string, name:string|null, field:string|null}>}
 */
export function scanExemptions({ sources = [], jsonFiles = [] } = {}) {
  const forms = new Map();
  for (const item of Array.isArray(sources) ? sources : []) {
    if (typeof item?.file !== "string" || typeof item?.text !== "string") continue;
    for (const hit of item.text.matchAll(DECL_RE)) {
      const name = hit[1];
      if (!EXEMPTION_NAME_RE.test(name)) continue;
      forms.set(`${item.file}::${name}`, { id: `${item.file}::${name}`, file: item.file, name, field: null });
    }
  }
  for (const item of Array.isArray(jsonFiles) ? jsonFiles : []) {
    if (typeof item?.file !== "string") continue;
    const data = item.data;
    if (data === null || typeof data !== "object" || Array.isArray(data)) continue;
    for (const field of Object.keys(data)) {
      if (!EXEMPTION_FIELD_RE.test(field)) continue;
      forms.set(`${item.file}#${field}`, { id: `${item.file}#${field}`, file: item.file, name: null, field });
    }
  }
  return [...forms.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/**
 * 三向对账：
 *   undeclared 实况有、registry 无（新豁免不登记 → 红，这就是"钉住被钉住"）；
 *   noLive     registry 指向的 file/符号/JSON 字段不存在（registry 自己腐烂）；
 *   shape      条目形状（id/file/why/exportName|field/target/stale/status/checker，字段闭合）。
 * @param {object} input
 * @param {Array} input.forms scanExemptions 的结果
 * @param {Array} input.registry EXEMPTION_REGISTRY
 * @param {(rel:string)=>boolean} input.exists
 * @param {(rel:string)=>string} input.textOf 读源码（插件根相对路径）
 * @param {(rel:string)=>unknown} input.jsonOf 取已解析 JSON
 */
export function registryProblems({ forms = [], registry = [], exists, textOf, jsonOf } = {}) {
  const entries = Array.isArray(registry) ? registry : [];
  const shape = [];
  const noLive = [];
  for (const entry of entries) {
    shape.push(...registryShapeProblems(entry));
    const file = String(entry?.file ?? "");
    if (typeof exists !== "function" || file === "" || !exists(file)) {
      noLive.push(`${entry?.id ?? "?"}：文件不存在（${file || "?"}）`);
      continue;
    }
    if (typeof entry?.exportName === "string" && entry.exportName !== "") {
      const text = typeof textOf === "function" ? String(textOf(file) ?? "") : "";
      const re = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var|function|class)\\s+${entry.exportName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (!re.test(text)) noLive.push(`${entry.id}：符号 ${entry.exportName} 不在 ${file} 里（registry 自己腐烂了）`);
    } else if (typeof entry?.field === "string" && entry.field !== "") {
      const data = typeof jsonOf === "function" ? jsonOf(file) : undefined;
      if (data === null || typeof data !== "object" || Array.isArray(data) || !Object.hasOwn(data, entry.field)) {
        noLive.push(`${entry.id}：${file} 里没有字段 ${entry.field}`);
      }
    }
  }
  const undeclared = forms
    .filter(
      (form) =>
        !entries.some(
          (entry) =>
            entry?.file === form.file &&
            ((form.name !== null && entry?.exportName === form.name) || (form.field !== null && entry?.field === form.field)),
        ),
    )
    .map((form) => `${form.id}：豁免形态没有在 EXEMPTION_REGISTRY 登记——先登记（file/exportName|field/why/target/stale/checker），再落地校验`);
  return { shape, noLive, undeclared };
}
