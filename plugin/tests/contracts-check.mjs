// contracts-check：把「声明图」与「实际读取」对账的纯函数。
//
// 拥有：一条输出 id 的唯一生产者、needs 解析、形状版本、同形同归属的 distinct、原始推导。
// 不拥有：数据（lib/contracts.mjs）、消费者声明（各模块 NEEDS）、IO（由调用方读源码/跑 Proxy）。
// 依赖：无。纯函数。
// 契约：checkContracts({ outputs, modules }) → problems[]（空数组 = 绿）。
//   outputs: { id: { shape, authority, producer, forbid?, distinct?, status? } }
//   modules: [{ file, source?, provides?, needs?, reads? }]
//     needs: [{ id, key?, shape }]；reads: 实际读到的键名（测试期 Proxy 记录）。
export function checkContracts({ outputs = {}, modules = [] } = {}) {
  const problems = [];
  const entries = Object.entries(outputs ?? {});
  const files = Array.isArray(modules) ? modules : [];
  const statusOf = (def) => (def?.status === "planned" ? "planned" : "enforced");

  // 1. 表本身完整：缺字段的条目不能参与后面的比较。
  for (const [id, def] of entries) {
    if (def === null || typeof def !== "object") {
      problems.push(`输出 ${id} 不是对象`);
      continue;
    }
    if (typeof def.shape !== "string" || def.shape === "") problems.push(`输出 ${id} 缺 shape`);
    if (typeof def.authority !== "string" || def.authority === "") problems.push(`输出 ${id} 缺 authority`);
    if (typeof def.producer !== "string" || def.producer === "") problems.push(`输出 ${id} 缺 producer`);
    if (def.status !== undefined && def.status !== "enforced" && def.status !== "planned") {
      problems.push(`输出 ${id} 的 status 只能是 enforced | planned`);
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

  // 3. 第二生产者：provides 的登记生产者必须与表一致；原始推导由 forbid 扫。planned 行不参与。
  for (const mod of files) {
    const file = String(mod?.file ?? "?");
    for (const item of Array.isArray(mod?.provides) ? mod.provides : []) {
      const id = item?.id;
      const def = outputs[id];
      if (def === undefined) {
        problems.push(`${file}: provides 了未登记的 ${id}`);
        continue;
      }
      if (statusOf(def) === "planned") continue;
      if (def.producer !== file) {
        problems.push(`${file}: 第二生产者（${id} 的登记生产者是 ${def.producer}）`);
      }
    }
    for (const [id, def] of entries) {
      if (def === null || typeof def !== "object" || def.producer === file) continue;
      if (statusOf(def) === "planned") continue;
      if (!(def.forbid instanceof RegExp)) continue;
      const hit = String(mod?.source ?? "").match(def.forbid);
      if (hit !== null) problems.push(`${file}: 自己推导 ${id}（${hit[0]}）——应只从 ${def.producer} 取`);
    }
  }

  // 4. needs 解析 + 实际读取：声明了但没读＝漏接；没生产者/形状不符也红。planned 行不参与。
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
      if (statusOf(def) === "planned") continue;
      if (need.shape !== def.shape) {
        problems.push(`${file}: needs ${id} 形状 ${need.shape} ≠ 生产者 ${def.shape}`);
      }
      if (typeof need.key === "string" && need.key !== "" && !reads.has(need.key)) {
        problems.push(`${file}: 声明需要 ${id}，实际没读 ${need.key}（漏接）`);
      }
    }
  }
  return problems;
}
