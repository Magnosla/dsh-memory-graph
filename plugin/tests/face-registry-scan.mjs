// FACE_REGISTRY 扫描器（2026-12-13 批 5 后半）：登记表 ↔ 实况表面 ↔ 断言名。
//
// 判据：
//   no-decl      实况里的表（kind=table 的文件）没有 registry 条目 → 红（registry 自己不自指，调用方标 self）；
//   no-live      registry 条目指向的表文件不在实况面 → 红；
//   no-owner     registry 的 exportName/field 不在该文件的导出/顶层键里 → 红；
//   checker      checks 里的字符串 id 必须在套件断言名清单里（找不到 = 登记了不跑/写错名）→ 红；
//   shape        mode 合法、checks 四键齐、why 非空、id 唯一、exportName|field 恰一。
// 纯函数：输入全部注入（registry / liveTables / assertionNames），不读盘、不读环境。
//
// liveTables 条目：{ file, symbols: string[], kind: "table"|"support", self?: boolean }
//   kind=table   进 no-decl（实况表必须登记）；kind=support 只做存在/符号核对（如 lib/paths.mjs）。
//   self=true    跳过 no-decl（registry 自己）。
const CHECKS_KEYS = ["noDecl", "noConsumer", "exists", "canary"];
const MODES = ["enforced", "report-only", "not-applicable"];
const asList = (value) => (Array.isArray(value) ? value : []);

export function checkFaceRegistry({ registry = [], liveTables = [], assertionNames = [] } = {}) {
  const shape = [];
  const noDecl = [];
  const noLive = [];
  const noOwner = [];
  const checkerProblems = [];
  const names = new Set(asList(assertionNames));
  const tables = asList(liveTables).filter((item) => item !== null && typeof item === "object" && typeof item.file === "string");
  const byFile = new Map(tables.map((item) => [item.file, item]));
  const entries = asList(registry).filter((item) => item !== null && typeof item === "object" && !Array.isArray(item));
  const ids = new Set();
  const registryFiles = new Set();
  for (const entry of entries) {
    const where = `registry[${entry.id ?? "?"}]`;
    if (typeof entry.id !== "string" || entry.id.trim() === "") shape.push("条目缺 id");
    else if (ids.has(entry.id)) shape.push(`id 重复：${entry.id}`);
    else ids.add(entry.id);
    if (typeof entry.file !== "string" || entry.file.trim() === "") shape.push(`${where} 缺 file`);
    else registryFiles.add(entry.file);
    const hasExport = typeof entry.exportName === "string" && entry.exportName !== "";
    const hasField = typeof entry.field === "string" && entry.field !== "";
    if (hasExport === hasField) shape.push(`${where} 必须恰有 exportName 或 field`);
    if (!MODES.includes(entry.mode)) shape.push(`${where} mode 非法：${JSON.stringify(entry.mode)}`);
    if (entry.checks === null || typeof entry.checks !== "object" || Array.isArray(entry.checks)) {
      shape.push(`${where} 缺 checks`);
    } else {
      for (const key of CHECKS_KEYS) {
        if (!(key in entry.checks)) shape.push(`${where} checks 缺 ${key}`);
        const value = entry.checks[key];
        if (value !== null && (typeof value !== "string" || value.trim() === "")) shape.push(`${where} checks.${key} 不是非空字符串或 null`);
        if (typeof value === "string" && value.trim() !== "" && !names.has(value)) checkerProblems.push(`${where} checks.${key} 的 checker 不存在：${value}`);
      }
    }
    if (typeof entry.why !== "string" || entry.why.trim() === "") shape.push(`${where} why 为空`);
  }
  // no-decl：实况表（kind=table、非 self）必须出现在 registry 的 file 集里。
  for (const table of byFile.values()) {
    if (table.kind !== "table" || table.self === true) continue;
    if (table.file.startsWith("immunity/registry/")) {
      noDecl.push(`${table.file}：L2 登记目录不是表，不得进实况面`);
      continue;
    }
    if (!registryFiles.has(table.file)) noDecl.push(`实况表不在 FACE_REGISTRY：${table.file}`);
  }
  // no-live / no-owner。
  for (const entry of entries) {
    const table = byFile.get(entry.file);
    if (table === undefined) {
      noLive.push(`${entry.id} 指向不存在的表文件：${entry.file}`);
      continue;
    }
    const symbol = typeof entry.exportName === "string" && entry.exportName !== "" ? entry.exportName : entry.field;
    if (Array.isArray(table.symbols) && table.symbols.length > 0 && !table.symbols.includes(symbol)) {
      noOwner.push(`${entry.id} 的 ${symbol} 不在 ${entry.file} 的导出/顶层键里`);
    }
  }
  const dedupe = (list) => [...new Set(list)].sort();
  return { shape: dedupe(shape), noDecl: dedupe(noDecl), noLive: dedupe(noLive), noOwner: dedupe(noOwner), checkerProblems: dedupe(checkerProblems) };
}
