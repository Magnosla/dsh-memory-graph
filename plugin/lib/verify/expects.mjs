// 变异 expect 名的静态核对（2026-11-25）：默认链路不跑变异时，expect 写错名（或断言被改名）无人发现。
// 只核「名字是否真实存在」这一真伪谓词：不加覆盖率、新鲜度、白名单之类数值目标——免疫系统就是那样死的。
export function expectProblems({ mutations, assertions }) {
  const known = new Set(assertions);
  const problems = [];
  for (const m of mutations) {
    const expect = String(m?.expect ?? "");
    if (expect.length === 0 || !known.has(expect)) problems.push({ name: String(m?.name ?? "?"), expect });
  }
  return problems;
}

// 变异编号/名字唯一性（2026-11-26）：M129 曾被两条不同变异占用（v2.7.8 与 v2.8.0 撞号），
// 两份报告里的 M129 谁也分不清；名字重复同理。编号按完整 token 算（M57 与 M57b 是不同编号）。
export function duplicateMutationIds(mutations) {
  const byId = new Map();
  const byName = new Map();
  const problems = [];
  for (const m of mutations) {
    const name = String(m?.name ?? "");
    const id = (name.match(/^(M\d+[a-z]?)/) ?? [])[1];
    if (id !== undefined) {
      if (byId.has(id)) problems.push({ id, first: byId.get(id), name });
      else byId.set(id, name);
    }
    if (byName.has(name)) problems.push({ id: undefined, first: name, name, duplicateName: true });
    else byName.set(name, true);
  }
  return problems;
}
