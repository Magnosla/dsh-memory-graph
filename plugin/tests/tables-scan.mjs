// 元表扫描器（2026-12-13 批 3，批 5/7a 扩面）：声明表必须集中在 immunity/tables/，并登记在 immunity/registry/declared-surface.mjs（L2）的 DECLARED_SURFACE。
//
// 为什么要有这一层：账本（FACTS）只管运行期字符串集合；「有哪几张声明表」原先只靠人记得往
// DECLARED_SURFACE 里加，新增一张表（或往 tests/ 里再放一个 lock.json）不会被任何断言发现。
//
// 实况面（自动枚举，不靠人记得）：
//   ① immunity/tables/** 的全大写 const 数据表（.mjs，含 tables/ 根；批5 起 mutations.mjs 也在这里）；
//   ② immunity/tables/** 的 JSON 表（含 locks/ 与 failure-path.d/ 分片）：文件级必须登记一次；
//   ③ 运行期 lib 的声明面：lib/*-face.mjs 的全大写 const（导出与否都算，TOOL_FACE 就未导出），
//      另加已知表文件 lib/shell-tools.mjs（lib/tree.mjs 已不再是声明表）；
//   ④ 验证面 tests/*-face.mjs 的全大写 const（批4：豁免面 EXEMPTION_REGISTRY 也是表）。
// 声明面：immunity/registry/declared-surface.mjs 的 DECLARED_SURFACE { id, owner }；owner = <file>::<symbol>（JSON 取顶层键）。
//
// 判据：
//   no-decl  实况里有、登记里没有 → 红（「新增一张表要登记」的扫描本身）；
//            JSON 表文件没出现在任何 owner 里 → 红；
//            tests/ 下还有 *.lock.json / spawn-read.json / untested.json 残留 → 红（表已集中到 immunity/tables/，
//            豁免在 immunity/exemptions/；位置是约定，红才是执行——不禁止在别处建表，建了登记即可）；
//   no-live  登记的文件不存在（JSON 未注入也算不可证）；
//   no-owner 文件在、导出/符号不存在；
//   shape    登记条目形状（id/owner/why）、id/owner 唯一。
//
// 例外：facts.mjs 的 FACTS / DECLARED_SURFACE 是账本自身，不登记自己（LEDGER_META，附理由）。
// 纯函数：输入全部注入，不读盘、不读环境。

export const LEDGER_META = Object.freeze(["FACTS", "DECLARED_SURFACE"]);
export const LIB_TABLE_EXTRAS = Object.freeze(["lib/shell-tools.mjs"]);

const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const asList = (value) => (Array.isArray(value) ? value : []);
const sorted = (list) => [...new Set(list)].sort();
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** 全大写 const 的数组/对象字面量（可带 Object.freeze）；导出与否都算（TOOL_FACE / SHELL_TOOLS 未导出）。 */
function constTableRe() {
  return /(?:^|\n)[ \t]*(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*(?:Object\.freeze\(\s*)?([[{])/g;
}

/** 符号是否存在（const/let/var/function/class；不区分导出）。 */
function symbolExists(text, symbol) {
  return new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:const|let|var|function|class)\\s+${escapeRe(symbol)}\\b`).test(String(text));
}

/**
 * 扫描声明表与登记表。
 * @param {object} input
 * @param {Array<{id:string, owner:string, why:string}>} input.declared DECLARED_SURFACE
 * @param {Array<{file:string, source:string}>} input.tableSources immunity/tables/*.mjs
 * @param {Array<{file:string, source:string}>} input.libSources lib 的运行期源码
 * @param {Array<{file:string, source:string}>} input.testFaceSources tests/*-face.mjs 的源码（验证面声明表）
 * @param {Record<string, unknown>} input.jsonSources 已解析的 JSON 表（键 = immunity/tables/** 相对路径）
 * @param {Array<{file:string}>|string[]} input.legacySources tests/ 下仍在旧位置的表面（残留 → 红）
 */
export function scanTables({ declared = [], tableSources = [], libSources = [], testFaceSources = [], jsonSources = {}, legacySources = [] } = {}) {
  const shape = [];
  const noDecl = [];
  const noLive = [];
  const noOwner = [];

  const tables = asList(tableSources).filter((item) => isObject(item) && typeof item.file === "string" && typeof item.source === "string");
  const libs = asList(libSources).filter((item) => isObject(item) && typeof item.file === "string" && typeof item.source === "string");
  const testFaces = asList(testFaceSources).filter((item) => isObject(item) && typeof item.file === "string" && typeof item.source === "string");
  const byFile = new Map();
  for (const item of [...tables, ...libs, ...testFaces]) byFile.set(item.file, item.source);

  const live = [];
  const pushLive = (file, symbol) => live.push({ file, symbol, owner: `${file}::${symbol}` });
  for (const item of tables) {
    for (const match of String(item.source).matchAll(constTableRe())) {
      const symbol = match[1];
      if (item.file === "immunity/tables/facts.mjs" && LEDGER_META.includes(symbol)) continue;
      pushLive(item.file, symbol);
    }
  }
  const faceFiles = libs.filter((item) => /^lib\/[^/]*-face\.mjs$/.test(item.file));
  for (const item of faceFiles) for (const match of String(item.source).matchAll(constTableRe())) pushLive(item.file, match[1]);
  const testFaceFiles = testFaces.filter((item) => /^tests\/[^/]*-face\.mjs$/.test(item.file));
  for (const item of testFaceFiles) for (const match of String(item.source).matchAll(constTableRe())) pushLive(item.file, match[1]);
  for (const extra of LIB_TABLE_EXTRAS) {
    const item = libs.find((entry) => entry.file === extra);
    if (item === undefined) {
      noLive.push(`声明表文件缺失：${extra}`);
      continue;
    }
    for (const match of String(item.source).matchAll(constTableRe())) pushLive(item.file, match[1]);
  }
  const liveOwners = new Set(live.map((item) => item.owner));
  if (liveOwners.size !== live.length) shape.push("实况表名重复");

  // 登记形状 + 唯一性。
  const declaredIds = new Set();
  const declaredOwners = new Set();
  for (const entry of asList(declared)) {
    if (!isObject(entry)) {
      shape.push("登记条目不是对象");
      continue;
    }
    if (typeof entry.id !== "string" || entry.id.trim() === "") shape.push("登记条目缺 id");
    else if (declaredIds.has(entry.id)) shape.push(`登记 id 重复：${entry.id}`);
    else declaredIds.add(entry.id);
    if (typeof entry.owner !== "string" || entry.owner.trim() === "") {
      shape.push(`${entry.id ?? "?"} 缺 owner`);
      continue;
    }
    if (declaredOwners.has(entry.owner)) shape.push(`登记 owner 重复：${entry.owner}`);
    declaredOwners.add(entry.owner);
    if (typeof entry.why !== "string" || entry.why.trim() === "") shape.push(`${entry.id ?? entry.owner} 缺 why`);
  }

  // no-decl：实况有、登记无。L2（immunity/registry/**）不是表，不得进实况面。
  for (const item of live) {
    if (item.file.startsWith("immunity/registry/")) {
      noDecl.push(`${item.owner}：L2 登记目录不是表，不得进实况面（immunity/registry/** 由 L2 自己的扫描钉）`);
      continue;
    }
    if (!declaredOwners.has(item.owner)) noDecl.push(`${item.owner} 不在 DECLARED_SURFACE`);
  }

  // JSON 表：文件级登记（至少一条 owner 指向该文件；符号由下面的 no-owner 核）。
  const declaredFiles = new Set([...declaredOwners].map((owner) => owner.slice(0, owner.indexOf("::"))));
  for (const file of Object.keys(jsonSources)) {
    if (!declaredFiles.has(file)) noDecl.push(`JSON 表未登记：${file}（在 DECLARED_SURFACE 加一条 owner 指向它）`);
  }
  // tests/ 旧位置残留：位置是约定，残留红（文案给出迁移目标；不禁止在别处建表，建了登记即可）。
  for (const item of asList(legacySources)) {
    const file = typeof item === "string" ? item : item?.file;
    if (typeof file === "string" && file !== "") noDecl.push(`${file}：表已集中到 immunity/tables/（豁免在 immunity/exemptions/），搬过去并登记`);
  }

  // no-live / no-owner：登记都指向存在的模块 + 符号。
  for (const owner of declaredOwners) {
    const split = owner.indexOf("::");
    if (split <= 0) {
      shape.push(`${owner} 不是 <file>::<symbol>`);
      continue;
    }
    const file = owner.slice(0, split);
    const symbol = owner.slice(split + 2);
    if (file.endsWith(".json")) {
      const parsed = jsonSources[file];
      if (parsed === undefined) {
        noLive.push(`${owner}：JSON 未注入，无法核对`);
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(isObject(parsed) ? parsed : {}, symbol)) noOwner.push(`${owner}：JSON 里没有键 ${symbol}`);
      continue;
    }
    if (!byFile.has(file)) {
      noLive.push(`${owner}：文件不存在`);
      continue;
    }
    if (!symbolExists(byFile.get(file), symbol)) noOwner.push(`${owner}：符号不存在`);
  }

  return { live, noDecl: sorted(noDecl), noLive: sorted(noLive), noOwner: sorted(noOwner), shape: sorted(shape) };
}
