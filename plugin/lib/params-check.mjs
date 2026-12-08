// 评分参数清单的校验：params.json 说「该参数在哪个文件」，这里核对它还在。
// 可校验的（有同名标识符）必须出现；docOnly 的概念不校验——那是说明，不是代码锚点。
import { existsSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { readJson, readText } from "./text-io.mjs";

/** 返回缺失清单：形如 "provenanceFactor（lib/scoring.mjs 里找不到）"。全部在则空数组。 */
export function checkParams(pluginDir, paramsPath = join(pluginDir, "params.json")) {
  if (!existsSync(paramsPath)) return ["params.json 不存在"];
  const params = readJson(paramsPath);
  // 2026-12-04：合法 JSON 但形状不对时旧实现 Object.entries(null) 直接崩，而不是返回问题清单。
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    return ["params.json 不是对象（要 { 标识符: { file, match } }）"];
  }
  const missing = [];
  for (const [name, spec] of Object.entries(params)) {
    if (spec?.docOnly === true) continue;
    const file = typeof spec?.file === "string" ? spec.file : "";
    const match = typeof spec?.match === "string" ? spec.match : name;
    const target = join(pluginDir, file);
    if (file === "" || !existsSync(target)) {
      missing.push(`${name}（${file || "缺 file"} 不存在）`);
      continue;
    }
    if (!readText(target).includes(match)) missing.push(`${name}（${file} 里找不到 ${match}）`);
  }
  return missing;
}
