// DI 组装边扫描器（2026-12-12，纯函数层）：把「组装处显式实参」抽成边。
//
// 口径（写死，不猜）：
//   - 只认**显式组装实参**：`createXxx({ depA, depB })` / `new Xxx({ ... })` 里列出的属性名；
//   - **不认 `ctx.get(...)`**——运行期解析，静态不可见，记为盲区（不进 edges/unresolved）；
//   - 组装处 = 由代码动态定：根脚本（含 `create\w+({\` / `new \w+({\`）都扫，不手抄文件清单。
//
// 边：{ composer, factory, factoryModule, depName, depModule, depSymbol }
//   factoryModule = 组装文件 import 到的工厂模块（用于链邻接：工厂模块 → 依赖模块）；
//   depModule     = depName 在组装文件 import 里的来源模块，或本地 `const dep = createXxx(...)` 的工厂模块。
// unresolved：解析不出的（spread / 工厂未 import / 本地绑定失配 / 外部模块），不猜；值参数单列 values。
import { readFileSync, readdirSync } from "node:fs";
import { sanitize } from "../lib/policy-scan.mjs";
export function parseAssemblies(source) {
  const text = String(source ?? "");
  const calls = [];
  const pattern = /\b(create[A-Za-z0-9_$]+)\s*\(\s*\{|\bnew\s+([A-Za-z_$][\w$]*)\s*\(\s*\{/g;
  for (const match of text.matchAll(pattern)) {
    const open = match.index + match[0].lastIndexOf("{");
    const close = matchBrace(text, open, "{", "}");
    if (close < 0) continue;
    calls.push({
      factory: match[1] ?? match[2],
      start: open + 1,
      end: close,
      text: text.slice(open + 1, close),
    });
  }
  return calls;
}

function matchBrace(text, openIndex, open, close) {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      for (; j < text.length; j += 1) {
        if (text[j] === "\\") { j += 1; continue; }
        if (text[j] === quote) break;
      }
      i = j;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/** 拆顶层属性：返回 [{ name?, spread?, raw }]。 */
export function topProperties(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= body.length; i += 1) {
    const ch = body[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      for (; j < body.length; j += 1) {
        if (body[j] === "\\") { j += 1; continue; }
        if (body[j] === quote) break;
      }
      i = j;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if ((ch === "," && depth === 0) || i === body.length) {
      const raw = body.slice(start, i).trim();
      if (raw !== "") parts.push(raw);
      start = i + 1;
    }
  }
  return parts.map((raw) => {
    if (raw.startsWith("...")) return { spread: true, raw };
    const name = raw.split(":")[0].trim();
    return /^[A-Za-z_$][\w$]*$/.test(name) ? { name, raw } : { raw };
  });
}

/**
 * 扫组装源码 → { edges, unresolved, factories }。
 * composerSources: [{ file, source }]（根脚本）。
 */
export function scanDiEdges({ composerSources }) {
  const edges = [];
  const unresolved = [];
  const values = [];
  const factories = new Set();
  for (const { file, source } of composerSources) {
    // 先剥注释（组装实参里常夹行注释，注释里的 `{`/`,` 会被当成属性）。
    const text = sanitize(String(source ?? ""));
    // import：local → { module, imported }
    const importByLocal = new Map();
    for (const match of text.matchAll(/import\s+([^;]*?)\s+from\s+["']([^"']+)["']/g)) {
      const clause = match[1];
      const spec = match[2];
      const names = clause.replace(/[{}]/g, " ").split(",").map((part) => part.trim()).filter(Boolean);
      for (const name of names) {
        const [imported, local = imported] = name.split(/\s+as\s+/).map((part) => part.trim());
        if (!/^[A-Za-z_$][\w$]*$/.test(imported) || !/^[A-Za-z_$][\w$]*$/.test(local)) continue;
        importByLocal.set(local, { spec, imported, module: resolveRelative(file, spec) });
      }
    }
    // 本地工厂绑定：const x = createY(...)
    const bindings = new Map();
    for (const match of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(create[A-Za-z0-9_$]+)\s*\(/g)) {
      bindings.set(match[1], match[2]);
    }
    for (const call of parseAssemblies(text)) {
      factories.add(call.factory);
      const factoryImport = importByLocal.get(call.factory);
      if (factoryImport === undefined) {
        unresolved.push({ composer: file, factory: call.factory, depName: null, reason: "factory 未 import（不能定位工厂模块）" });
        for (const prop of topProperties(call.text)) {
          if (prop.spread === true) unresolved.push({ composer: file, factory: call.factory, depName: "...", reason: "spread" });
        }
        continue;
      }
      for (const prop of topProperties(call.text)) {
        if (prop.spread === true) {
          unresolved.push({ composer: file, factory: call.factory, depName: "...", reason: "spread" });
          continue;
        }
        if (prop.name === undefined) {
          unresolved.push({ composer: file, factory: call.factory, depName: null, reason: `属性无法解析：${prop.raw.slice(0, 40)}` });
          continue;
        }
        const depName = prop.name;
        const viaImport = importByLocal.get(depName);
        if (viaImport !== undefined) {
          if (viaImport.module === null) {
            unresolved.push({ composer: file, factory: call.factory, depName, reason: `外部模块 ${viaImport.spec}` });
            continue;
          }
          edges.push({ composer: file, factory: call.factory, factoryModule: factoryImport.module, depName, depModule: viaImport.module, depSymbol: viaImport.imported });
          continue;
        }
        const viaBinding = bindings.get(depName);
        if (viaBinding !== undefined) {
          const bindingImport = importByLocal.get(viaBinding);
          if (bindingImport === undefined || bindingImport.module === null) {
            unresolved.push({ composer: file, factory: call.factory, depName, reason: "本地工厂绑定无法定位模块" });
            continue;
          }
          edges.push({ composer: file, factory: call.factory, factoryModule: factoryImport.module, depName, depModule: bindingImport.module, depSymbol: viaBinding });
          continue;
        }
        // 既不是 import 也不是本地工厂绑定：按「值/宿主参数」单列（不是模块依赖，不算 unresolved）。
        values.push({ composer: file, factory: call.factory, depName });
      }
    }
  }
  return { edges, unresolved, values, factories: [...factories].sort() };
}

function resolveRelative(fromFile, spec) {
  if (typeof spec !== "string" || !spec.startsWith(".")) return null;
  const base = fromFile.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") base.pop();
    else base.push(part);
  }
  return base.join("/");
}

/** 组装处文件清单：根 *.mjs/*.js 里出现显式组装调用的文件（不手抄）。 */
export function loadComposerSources(plugin) {
  const sources = [];
  for (const name of readdirSync(plugin).sort()) {
    if (!(name.endsWith(".mjs") || name.endsWith(".js"))) continue;
    let text;
    try { text = readFileSync(`${plugin}/${name}`, "utf8"); } catch { continue; }
    if (/\bcreate[A-Za-z0-9_$]+\s*\(\s*\{|\bnew\s+[A-Za-z_$][\w$]*\s*\(\s*\{/.test(text)) sources.push({ file: name, source: text });
  }
  return sources;
}
