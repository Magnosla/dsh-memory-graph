// covers 证据扫描（2026-12-13 批8）：套件声明 covers 的文件，必须有**直接证据**。
//
// 为什么：covers 是选择器的输入（改这个文件就选这个套件），但旧检查只查「文件存在/有套件」，
// 不查「套件里真的碰过它」。声明与证据脱钩 → 选择器把改动导向不会发现它的套件。
//
// 判定（对每个 suite.covers 条目，`"*"` 除外）：
//   ① 直接 import：套件源码里的 import/动态 import 解析后等于该文件（不含经 harness→index 的传递可达）；
//   ② 结构读取：套件源码里用 readSource/readFileSync/readText/prodCode/productFiles/walkSource/existsSync
//      等直接读到该文件字面量（结构断言也算，报告里注明「结构证据」）；
//   ③ spawn：套件源码里 spawn/spawnSync 的命令/参数直接出现该文件（只对根 CLI/脚本文件成立）。
//   都找不到 → 红。返回 { suite, file, missing: string[] }。
//
// 纯函数：套件源码与 covers 由调用方注入；不读盘。
import { posix } from "node:path";

const READ_FUNCS = ["readSource", "proxyRead", "readText", "readFileSync", "prodCode", "productFiles", "walkSource", "existsSync", "sourceText", "textOf", "readCode"];
const SPAWN_FUNCS = ["spawnSync", "spawn", "execFileSync"];

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 套件文件自身相对路径（决定 import 解析的基准）。 */
const suiteFileOf = (name) => `tests/suites/${name}-selftest.mjs`;

/** import 直接命中目标文件？spec 相 对于套件文件目录解析。 */
function importHits(source, suiteFile, file) {
  const base = posix.dirname(suiteFile);
  const re = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g;
  for (const match of String(source).matchAll(re)) {
    const resolved = posix.normalize(posix.join(base, match[1]));
    if (resolved === file || `${resolved}.mjs` === file || resolved.replace(/\.mjs$/, "") === file.replace(/\.mjs$/, "")) return true;
  }
  return false;
}

/** 结构读取/spawn 的直接命中（按字面量文件名，容忍 join("lib","x.mjs") 的写法）。 */
function literalHits(source, file, funcs) {
  const base = posix.basename(file);
  const dirs = file.split("/").slice(0, -1);
  const nameRe = `["']${escaped(base)}["']`;
  const fullRe = `["']${escaped(file)}["']`;
  const dirParts = dirs.map((dir) => `["']${escaped(dir)}["']`).join("\\s*,\\s*");
  const joined = dirs.length > 0 ? `${dirParts}\\s*,\\s*${nameRe}` : nameRe;
  const targetRe = `(?:${fullRe}|${joined})`;
  for (const func of funcs) {
    const callRe = new RegExp(`${func}\\s*\\([^;]{0,400}?${targetRe}`, "m");
    if (callRe.test(String(source))) return true;
  }
  return false;
}

/**
 * 文件级档位（批9）：direct / indirect / loaded / none。纯函数。
 * diEdges：scanDiEdges 的 [{composer, factoryModule, depModule}]（可省略）。
 */
export function fileGrades({ suites = [], sources = [], diEdges = [] } = {}) {
  const imports = new Map();
  for (const item of Array.isArray(sources) ? sources : []) {
    const file = String(item?.file ?? "");
    const out = new Set();
    for (const match of String(item?.source ?? "").matchAll(/(?:from\s+|import\s*\()\s*["'](\.[^"']+)["']/g)) {
      out.add(posix.normalize(posix.join(posix.dirname(file), match[1])));
    }
    imports.set(file, out);
  }
  const di = Array.isArray(diEdges) ? diEdges : [];
  const grade = new Map();
  const covered = new Map();
  for (const suite of Array.isArray(suites) ? suites : []) {
    const name = String(suite?.name ?? "");
    const source = String(suite?.source ?? "");
    const suiteFile = suiteFileOf(name);
    for (const file of Array.isArray(suite?.covers) ? suite.covers : []) {
      if (typeof file !== "string" || file === "" || file === "*") continue;
      if (!covered.has(file)) covered.set(file, []);
      const self = importHits(source, suiteFile, file) || literalHits(source, file, READ_FUNCS) || literalHits(source, file, SPAWN_FUNCS);
      if (self) {
        grade.set(file, "direct");
        covered.get(file).push({ name, direct: true });
        continue;
      }
      const indirect = sources.some((item) => {
        const g = String(item?.file ?? "");
        if (g === file) return false;
        const gDirect = importHits(source, suiteFile, g) || literalHits(source, g, READ_FUNCS) || literalHits(source, g, SPAWN_FUNCS);
        if (!gDirect) return false;
        const gImports = imports.get(g) ?? new Set();
        if ([...gImports].some((dep) => dep === file || `${dep}.mjs` === file)) return true;
        return di.some((edge) => (edge?.composer === g && (edge?.factoryModule === file || edge?.depModule === file)) || (edge?.factoryModule === g && edge?.depModule === file));
      });
      covered.get(file).push({ name, direct: false, indirect });
      if (!grade.has(file)) grade.set(file, indirect ? "indirect" : "loaded");
    }
  }
  for (const file of covered.keys()) if (!grade.has(file)) grade.set(file, "loaded");
  return grade;
}

/**
 * 反向对拍（批10）：套件直接 import / 结构读取 / spawn 的运行期文件，必须出现在它的 covers。
 * 只认直接证据（不认 harness→index 传递）；runtime 面由调用方注入 sources。
 * @returns {Array<{suite:string,file:string,kind:"import"|"read"|"spawn"}>}
 */
export function missingCovers({ suites = [], sources = [] } = {}) {
  const runtime = new Set((Array.isArray(sources) ? sources : []).map((item) => String(item?.file ?? "")).filter(Boolean));
  const problems = [];
  for (const suite of Array.isArray(suites) ? suites : []) {
    const name = String(suite?.name ?? "");
    if (name === "") continue;
    const source = String(suite?.source ?? "");
    const suiteFile = suiteFileOf(name);
    const covers = new Set(Array.isArray(suite?.covers) ? suite.covers : []);
    const base = posix.dirname(suiteFile);
    const hits = new Map();
    for (const match of source.matchAll(/(?:from\s+|import\s*\()\s*["'](\.[^"']+)["']/g)) {
      const resolved = posix.normalize(posix.join(base, match[1]));
      const file = runtime.has(resolved) ? resolved : runtime.has(`${resolved}.mjs`) ? `${resolved}.mjs` : null;
      if (file !== null) hits.set(`${file}|import`, { file, kind: "import" });
    }
    for (const file of runtime) {
      if (hits.has(`${file}|read`) || hits.has(`${file}|spawn`)) continue;
      if (literalHits(source, file, READ_FUNCS)) hits.set(`${file}|read`, { file, kind: "read" });
      else if (literalHits(source, file, SPAWN_FUNCS)) hits.set(`${file}|spawn`, { file, kind: "spawn" });
    }
    for (const hit of hits.values()) if (!covers.has(hit.file)) problems.push({ suite: name, ...hit });
  }
  return problems;
}
export function coversEvidenceProblems({ suites = [] } = {}) {
  const problems = [];
  for (const suite of Array.isArray(suites) ? suites : []) {
    const name = String(suite?.name ?? "");
    if (name === "") continue;
    const source = String(suite?.source ?? "");
    const suiteFile = suiteFileOf(name);
    const covers = Array.isArray(suite?.covers) ? suite.covers : [];
    for (const file of covers) {
      if (typeof file !== "string" || file === "" || file === "*") continue; // "*"：占位语义（selectSuites 只按字面匹配，见报告）
      if (importHits(source, suiteFile, file)) continue;
      if (literalHits(source, file, READ_FUNCS)) continue;
      if (literalHits(source, file, SPAWN_FUNCS)) continue;
      problems.push({ suite: name, file, missing: ["direct-import", "source-read", "spawn"] });
    }
  }
  return problems;
}
