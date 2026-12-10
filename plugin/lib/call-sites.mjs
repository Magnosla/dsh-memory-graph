// 调用点投影：一个值被谁调用。纯函数，输入是 [{ file, source }]，不读盘。
//
// 不是契约：这是从代码算出来的事实；「谁允许调用」在 lib/contracts.mjs 的 refs。
// 套件的用法：调用点 ⊆ refs ∪ {生产者}（漏声明红）、refs 里每个文件都要真的调它（过期红）。
// 局限：只认直接调用 `<export>(`；改名/回调/动态属性扫不到——报告是下界，不是全集。
import { posix } from "node:path";
import { sanitize } from "./policy-scan.mjs";

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 源码里对某个导出函数的调用点。注释与字符串先由 sanitize 剥掉，避免文档/文案冒充调用。
 *
 * options.methodCalls === false：不计 `x.name(` 这类方法调用（2026-12-10，站点锁加入）。
 * 为什么需要：按名字扫，`owners.flat()` 与 `flat(value)` 一模一样，但前者是 Array#flat、
 * 不是 lib/format 的决定。默认 true——arch-report / callSiteProblems 的口径不变（宁可多报）。
 */
export function callersOf(exportName, files, options = {}) {
  const name = String(exportName ?? "");
  if (name === "") return [];
  const skipMethods = options.methodCalls === false;
  const pattern = new RegExp(`\\b${escapeRe(name)}\\s*\\(`, "g");
  const out = [];
  for (const item of Array.isArray(files) ? files : []) {
    // keepStrings：调用可能藏在模板串的 ${} 里（write-guard / reload-guard 的 sessionIdOf），
    // 整串剥掉会漏；注释仍被 sanitize 的注释分支剥掉。代价：字符串里写出 `<export>(` 也会算调用点。
    const code = sanitize(String(item?.source ?? ""), { keepStrings: true });
    for (const hit of code.matchAll(pattern)) {
      // 前一个字符是 `.`（含 `?.`）＝方法调用，不是这个导出函数的调用点。
      if (skipMethods && code[hit.index - 1] === ".") continue;
      const line = code.slice(0, hit.index).split("\n").length;
      out.push({ file: String(item?.file ?? "?"), line });
    }
  }
  return out;
}

/**
 * 谁 import 了某个生产者模块（解析相对 specifier 到插件内路径）。
 * 与 callersOf 互补：import 是「拿到」的最稳信号，改名/回调也躲不掉 import 这一层；
 * 但 import 不一定调用（转出、只取常量），所以只适合做报告，不适合当门。
 */
export function importersOf(producerRel, files) {
  const want = posix.normalize(String(producerRel ?? ""));
  if (want === "") return [];
  const out = [];
  for (const item of Array.isArray(files) ? files : []) {
    const file = String(item?.file ?? "");
    const code = sanitize(String(item?.source ?? ""), { keepStrings: true });
    for (const hit of code.matchAll(/from\s+["']([^"']+)["']/g)) {
      const spec = hit[1];
      if (!spec.startsWith(".")) continue;
      if (posix.normalize(posix.join(posix.dirname(file), spec)) === want) {
        out.push(file);
        break;
      }
    }
  }
  return out;
}

/**
 * 声明图对账：有 export 的行，实际调用点必须 ⊆ refs ∪ {生产者}；refs 的每个文件必须真的调它。
 * 没有 export 的行（常量/数字/清单类）不在这里判——它们的防线是 forbid / 数字扫描。
 */
export function callSiteProblems(outputs, files) {
  const problems = [];
  for (const [id, def] of Object.entries(outputs ?? {})) {
    if (def === null || typeof def !== "object") continue;
    if (typeof def.export !== "string" || def.export === "") continue;
    const hits = callersOf(def.export, files).filter((hit) => hit.file !== def.producer);
    const declared = new Set(
      (Array.isArray(def.refs) ? def.refs : []).map((ref) => String(ref?.file ?? "")).filter((file) => file !== ""),
    );
    for (const hit of hits) {
      if (!declared.has(hit.file)) {
        problems.push(`${hit.file}:${hit.line} 调用了 ${id} 的生产者 ${def.export}，未在 refs 声明`);
      }
    }
    for (const file of declared) {
      if (!hits.some((hit) => hit.file === file)) {
        problems.push(`输出 ${id} 的 refs 里 ${file} 没有调用 ${def.export}（声明过期）`);
      }
    }
  }
  return problems;
}
