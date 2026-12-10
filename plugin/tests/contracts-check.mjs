// contracts-check：把「声明图」与「实际读取」对账的纯函数。
//
// 拥有：一条输出 id 的唯一生产者、needs 解析、形状版本、白名单、消费者接线、同形同归属、原始推导。
// 不拥有：数据（lib/contracts.mjs）、消费者声明（各模块 NEEDS）、IO（由调用方读源码/跑 Proxy）。
// 依赖：lib/policy-scan.mjs（sanitize：比对前剥注释/字符串，2026-12-06）。
// 契约：checkContracts({ outputs, modules, sources?, shapes?, authorities?, kinds? }) → problems[]（空数组 = 绿）。
//   outputs: { id: { shape, authority, producer, export?, refs?, forbid?, distinct? } }
//   modules: [{ file, source?, provides?, needs?, reads? }]
//   sources: { file: source }，给根 CLI 这类「不在 modules 里」的消费者核接线；
//   shapes/authorities: 可选白名单（Set）；给了就要求每行的值在集合里。
import { sanitize } from "../lib/policy-scan.mjs";

/** import 不是「自己推导」：匹配 forbid 前把 import / export-from 语句剥掉（2026-12-06）。 */
function withoutImports(source) {
  return String(source)
    .replace(/^\s*import\b[^\n]*$/gm, "")
    .replace(/^\s*export\s+\{[^}]*\}\s+from\s+[^\n]*$/gm, "");
}

function consumerSource(file, modules, sources) {
  if (Object.prototype.hasOwnProperty.call(sources, file)) return String(sources[file]);
  const mod = modules.find((item) => String(item?.file ?? "") === file);
  return mod !== undefined && typeof mod.source === "string" ? String(mod.source) : null;
}

export function checkContracts({ outputs = {}, modules = [], sources = {}, shapes = null, authorities = null, kinds = null } = {}) {
  const problems = [];
  const entries = Object.entries(outputs ?? {});
  const files = Array.isArray(modules) ? modules : [];

  // 1. 表本身完整：缺字段的条目不能参与后面的比较；词汇必须在白名单里。
  for (const [id, def] of entries) {
    if (def === null || typeof def !== "object") {
      problems.push(`输出 ${id} 不是对象`);
      continue;
    }
    if (typeof def.shape !== "string" || def.shape === "") problems.push(`输出 ${id} 缺 shape`);
    if (typeof def.authority !== "string" || def.authority === "") problems.push(`输出 ${id} 缺 authority`);
    if (typeof def.producer !== "string" || def.producer === "") problems.push(`输出 ${id} 缺 producer`);
    if (shapes !== null && !shapes.has(def.shape)) {
      problems.push(`输出 ${id} 的 shape「${String(def.shape)}」不在白名单`);
    }
    if (authorities !== null && !authorities.has(def.authority)) {
      problems.push(`输出 ${id} 的 authority「${String(def.authority)}」不在白名单`);
    }
    if (kinds !== null) {
      if (typeof def.kind !== "string" || !kinds.has(def.kind)) {
        problems.push(`输出 ${id} 的 kind「${String(def.kind)}」不在 KINDS`);
      } else if (def.kind === "data" && (!Array.isArray(def.refs) || def.refs.length === 0)) {
        problems.push(`输出 ${id} 是 data，必须写非空 refs（消费者声明）`);
      }
    }
  }

  // 2. 同形状同归属：每组第一个 id 是正主；后来者必须写 distinct 理由（docPath/dataRoot 是合法例子）。
  const byShape = new Map();
  for (const [id, def] of entries) {
    if (def === null || typeof def !== "object") continue;
    const key = `${def.shape}\u0000${def.authority}`;
    const canonical = byShape.get(key);
    if (canonical === undefined) {
      byShape.set(key, id);
      continue;
    }
    if (String(def.distinct ?? "") === "") {
      problems.push(`输出 ${canonical} 与 ${id} 同形状同归属：后来的 ${id} 必须写 distinct 理由`);
    }
  }

  // 3. 第二生产者：原始推导由 forbid 扫。
  //    import 语句不算推导——宿主常量从生产者 import 是合法读取（2026-12-06）。
  //    剥注释但保留字符串/正则：forbid 要匹配的正是模板串与正则里的写法。
  for (const mod of files) {
    const file = String(mod?.file ?? "?");
    const code = withoutImports(sanitize(String(mod?.source ?? ""), { keepStrings: true, keepRegex: true }));
    for (const [id, def] of entries) {
      if (def === null || typeof def !== "object" || def.producer === file) continue;
      if (!(def.forbid instanceof RegExp)) continue;
      const hit = code.match(def.forbid);
      if (hit !== null) problems.push(`${file}: 自己推导 ${id}（${hit[0]}）——应只从 ${def.producer} 取`);
    }
  }

  // 4. needs 解析 + 实际读取：声明了但没读＝漏接；没生产者/形状不符也红。
  for (const mod of files) {
    const file = String(mod?.file ?? "?");
    const reads = new Set(Array.isArray(mod?.reads) ? mod.reads.map(String) : []);
    for (const need of Array.isArray(mod?.needs) ? mod.needs : []) {
      const id = need?.id;
      const def = outputs[id];
      if (def === undefined) {
        problems.push(`${file}: needs ${id} 没有生产者`);
        continue;
      }
      if (need.shape !== def.shape) {
        problems.push(`${file}: needs ${id} 形状 ${need.shape} ≠ 生产者 ${def.shape}`);
      }
      if (typeof need.key === "string" && need.key !== "" && !reads.has(need.key)) {
        problems.push(`${file}: 声明需要 ${id}，实际没读 ${need.key}（漏接）`);
      }
    }
  }

  // 5. 消费者接线（2026-12-06）：data 行登记了 refs，就必须核到「它真的从生产者拿值」。
  //    export 给了 → 调了那个导出；没给 export → 至少 import 了生产者模块（给根 CLI 用）。
  //    unique 行的 refs 由调用点投影核（static-guards 的 call-sites），不在这里核接线。
  for (const [id, def] of entries) {
    if (def === null || typeof def !== "object" || def.kind !== "data") continue;
    const list = Array.isArray(def.refs) ? def.refs : null;
    if (list === null || list.length === 0) continue; // 空 refs 由第 1 条报
    for (const ref of list) {
      const file = String(ref?.file ?? "");
      const raw = consumerSource(file, files, sources);
      if (raw === null) {
        problems.push(`输出 ${id} 的消费者 ${file} 不在 sources/modules 里（核不了接线）`);
        continue;
      }
      const code = sanitize(raw, { keepStrings: true });
      const want =
        typeof def.export === "string" && def.export !== ""
          ? `${def.export}(`
          : String(def.producer ?? "").split("/").pop();
      if (want === "") continue;
      if (!code.includes(want)) problems.push(`输出 ${id} 的消费者 ${file} 没接上生产者（缺 ${want}）`);
    }
  }
  return problems;
}

/**
 * workspaceRootOf 调用点扫描（2026-12-06 白名单 → 2026-12-09 / HS-6 全面禁止）：
 * 工作区根只许从宿主 workingDirectory 服务惰性取（lib/guard-path.mjs 的 workspaceRootProvider）；
 * 「插件树往上三层」的推断已删除，任何文件（包括原来的 organs/guards.mjs 与定义处）再出现
 * workspaceRootOf( 都是退回推断。allowed 默认空集——不再有白名单。
 */
export function workspaceRootViolations(files, allowed = []) {
  const allowedSet = new Set(allowed);
  return (Array.isArray(files) ? files : [])
    .filter((item) => typeof item?.source === "string")
    .filter((item) => /workspaceRootOf\s*\(/.test(sanitize(item.source)))
    .map((item) => String(item.file ?? "?"))
    .filter((file) => !allowedSet.has(file));
}
