// 文档同步：手册里「会变的数字」从代码现算。**唯一实现**——CLI（sync-docs.mjs）负责写，插件（index.js）只读校验。
//
// 为什么要有这一层：这些数字手写就漂（2026-11-15 实测：版本停在 1.8.0、工具名单两处漏 memory_cite、
// 文件地图漏 9 个现存文件）。2026-11-25 用户定：加载时只校验、不写盘；写是 CLI 的事（唯一写者），
// gate 的 --check 负责在交付前强制一致。
//
// 拥有：事实采集（版本 / 工具名 / 套件数 / 运行期源文件清单）、自动区正文、比较、文件地图补全计划。
// 不拥有：写盘（sync-docs.mjs）、参数解析与退出码、状态行文案（index.js 只读 plan() 的结果）。
// 依赖：node:fs、node:path。不 import 任何上层。
// 契约：
//   createDocSync({ pluginDir, docPath, fileMapPath, dataRoot }) → { plan(), autofillPlan() }
//   plan() → { ok, missing, drift:[], uncovered:[], stale:[], text, facts }
//     uncovered = 有源文件、file-map.json 里没有；stale = map 里有、源文件没了。
//     （地图是数据，不在手册里重复；漏项/多余都在加载时与 --check 里报出来。）
//     ok=false 只在"算不出来"时（缺 package.json / tools 目录、解析不到套件、读不到源码/文档）——
//     那时不动文档；读不到统一折成 ok:false（PS-N2），不向加载方或 CLI 抛栈。
//     missing=true 表示文档不存在或没有自动区标记：这是副本里的正常情形，静默跳过。
//   autofillPlan() → { filled:[], refreshed:[], text }：纯计算，不写盘；写由 CLI 做。

import { existsSync, readdirSync } from "./fs-kernel.mjs";
import { dirname, join } from "node:path";
import { readJson, readText } from "./text-io.mjs";
import { projectAreaTable } from "./area-table.mjs";
import { graphFilePath, packageJsonPath } from "./paths.mjs";
import { RUNTIME_DIRS } from "./tree.mjs";
import { maintenanceNames, residentNames, toolFaceNames } from "./tool-face.mjs";
// 工具面（名字 / 维护 / 召回门）的唯一出处是 lib/tool-face.mjs：
// index.js 注册时断言「名单 = 注册表」，这里是文档侧的事实来源，不再扫 tools/*.mjs 分类。

/** plan() 的 missing 原因之一：配置/默认的 docPath 指向的文件不存在（C21b）。
 *  index 据此把「配置了却打错路径」变成状态行里的可见告警；缺自动区仍是另一种 missing。 */
export const DOC_MISSING = "文件不存在";

function walk(dir, prefix) {
  // 2026-12-04：副本缺某层目录时不再抛（与 change-set.mjs:17 同口径）。
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, rel) : [rel];
  });
}

function region(name, body) {
  return `<!-- auto:${name} -->\n${body}\n<!-- /auto:${name} -->`;
}

/**
 * 一个 tools/*.mjs 源码里声明的工具名（2026-12-03，C-5）：只认 `defineTool({ name: "…" })` 首参。
 * 旧实现扫任何 `name: "x"`，给工具加合法的 schema 字段（如 parameters.name 的描述）就会报假红。
 */
export function toolNamesInSource(src) {
  return [...String(src).matchAll(/defineTool\(\{\s*name:\s*"([A-Za-z][A-Za-z0-9_]*)"/g)].map((hit) => hit[1]);
}

export function createDocSync({ pluginDir, docPath, fileMapPath, dataRoot, suites: suitesInput = null }) {
  // 文档与数据同一个根：手册在 `记忆系统\`，数据在 `记忆系统\data\`。
  // 区表是 graph.json 里 kind=area 节点的投影，与 organs/areas.mjs 共用 lib/area-table.mjs。
  // 图读不到就返回 null（调用方跳过这一段，不写半份区表）。
  // 2026-12-05（A-2）：数据根不再从 docPath 推——DSH_MEMORY_DATA / config.root 一开，
  // 文档旁边的 data/ 就不存在，auto:areas 会静默算不出、文档检查永远不比较这一区。
  // dataRoot 是数据根（含 memory/）；只有副本（--doc 指向别处）才退回文档旁边。
  function readAreaTable() {
    const base = dataRoot === undefined ? join(dirname(docPath), "data") : dataRoot;
    const graphPath = graphFilePath(join(base, "memory"));
    let graph;
    try {
      graph = readJson(graphPath);
    } catch (error) {
      // C-11（2026-12-05）：带上原因，别让调用方把「算不出」当成「没有区表」静默跳过。
      return { table: null, error: `graph.json 读不到：${String(error?.message ?? error).slice(0, 120)}` };
    }
    if (!Array.isArray(graph?.nodes)) {
      return { table: null, error: "graph.json 的 nodes 不是数组" };
    }
    const table = projectAreaTable(graph.nodes);
    return {
      table: {
        recallable: table.recallableIds,
        explicit: [...table.byId.keys()].filter((id) => !table.recallableIds.includes(id)),
      },
      error: "",
    };
  }

  function areaLine(table) {
    const list = (ids) => (ids.length === 0 ? "（无）" : ids.map((id) => `\`${id}\``).join("、"));
    return (
      `可召回区（默认可见）：${list(table.recallable)}；不可召回区（要显式点名）：${list(table.explicit)}。` +
      "区表 = `graph.json` 里 `kind=area` 的节点（`desc` / `recallable` / `keywords`），没有独立区文件；本行由 `node plugin\\sync-docs.mjs` 重算（加载时只校验），口径同 `organs/areas.mjs` 的 `table()`。"
    );
  }

  /** 一次把事实全算出来；任何一步算不出来就 ok=false（宁可不写，不写半份）。 */
  function facts() {
    const pkgPath = packageJsonPath(pluginDir);
    const toolsDir = join(pluginDir, "tools");
    if (!existsSync(pkgPath) || !existsSync(toolsDir)) return { ok: false, reason: "缺 package.json 或 tools/" };
    // 2026-12-08（P7）：存在但坏了的 JSON 原先裸抛穿到 CLI（栈 + 退出码 1），而不是 ok:false 的失败话术。
    let pkg;
    try {
      pkg = readJson(pkgPath);
    } catch (error) {
      return { ok: false, reason: `package.json 解析失败：${String(error?.message ?? error).slice(0, 120)}` };
    }

    const toolNames = [];
    for (const file of readdirSync(toolsDir).filter((n) => n.endsWith(".mjs")).sort()) {
      // PS-N2（2026-12-11）：PS-3 的同款口径第三处——非 UTF-8 / 被占用时原先裸 readText
      // 把解码错误直接抛穿给 CLI（栈 + exit 1）。坏文件要登记成问题，不是让整条 doc-check 崩。
      let src;
      try {
        src = readText(join(toolsDir, file));
      } catch (error) {
        return { ok: false, reason: `tools/${file} 读不到（${String(error?.message ?? error).slice(0, 160)}）` };
      }
      const names = toolNamesInSource(src);
      if (names.length === 0) {
        // 写法变了就报出来（别静默把整个文件当没有工具）——这条检查的意义正在于双向存在性。
        return { ok: false, reason: `tools/${file} 里解析不到 defineTool 首参的 name（写法变了？）` };
      }
      for (const id of names) if (!toolNames.includes(id)) toolNames.push(id);
    }
    // 工具面唯一出处是 lib/tool-face.mjs。这里只做双向存在性核对：
    // 有文件没进名单 = 死代码；名单里的名字没有实现 = 文档在描述不存在的工具。
    const face = toolFaceNames();
    const orphan = toolNames.filter((id) => !face.includes(id));
    if (orphan.length > 0) return { ok: false, reason: `tools/*.mjs 里有工具面名单外的名字：${orphan.join("、")}` };
    const unimplemented = face.filter((id) => !toolNames.includes(id));
    if (unimplemented.length > 0) {
      return { ok: false, reason: `工具面列了 tools/*.mjs 里没有实现的工具：${unimplemented.join("、")}` };
    }
    const resident = residentNames().sort();
    const maintenance = maintenanceNames().sort();

    // 2026-12-05（B-1）：名单只从 tests/suite-names.mjs 取，不再对 tests/suite-list.mjs 做正则再解析
    // （加套件时写法定一变，正则就静默少数；两份名单正是这个审计项要收掉的东西）。
    const suites = Array.isArray(suitesInput) ? [...suitesInput] : [];
    if (suites.length === 0) return { ok: false, reason: "没有传入 suites（名单在 tests/suite-names.mjs）" };

    const sources = [
      ...readdirSync(pluginDir).filter((name) => /\.(mjs|js)$/.test(name)),
      ...RUNTIME_DIRS.flatMap((dir) => walk(join(pluginDir, dir), dir).filter((rel) => rel.endsWith(".mjs"))),
    ].sort();
    // 文件地图是数据，不是手册里的表格；缺文件时按"全漏"报，不静默。
    const mapPath = fileMapPath ?? join(pluginDir, "file-map.json");
    // 2026-12-08（P7）：同样包 try——坏地图要变成 ok:false 的失败话术，不是裸栈。
    let fileMap = null;
    if (existsSync(mapPath)) {
      try {
        fileMap = readJson(mapPath);
      } catch (error) {
        return { ok: false, reason: `file-map.json 解析失败：${String(error?.message ?? error).slice(0, 120)}` };
      }
    }

    const regions = {
      version: region(
        "version",
        `当前版本 **${pkg.version}**。唯一出处是 \`plugin\\package.json\`；界面上显示的版本在 \`locale\\*.json\`，两处一致由 \`guards\` 套件盯着。本行由 \`node plugin\\sync-docs.mjs\` 重算（加载时只校验），别手改。`,
      ),
      tools: region(
        "tools",
        `常驻 **${resident.length}** 个：${resident.map((id) => `\`${id}\``).join("、")}；维护 **${maintenance.length}** 个（\`maintenance: true\` 时才注册）：${maintenance.map((id) => `\`${id}\``).join("、")}。工具面（名字 / 维护 / 召回门）唯一出处是 \`lib/tool-face.mjs\`：\`index.js\` 注册时断言「注册集合 = 名单」，\`guards\` 核对 \`tools/*.mjs\`，别手抄。`,
      ),
      suites: region(
        "suites",
        `**${suites.length}** 个套件：${suites.join("、")}。唯一出处是 \`tests/suite-names.mjs\`（\`tests/suite-list.mjs\` 只负责把名字挂到模块上），本行由 \`node plugin\\sync-docs.mjs\` 重算。`,
      ),
    };
    const areaTable = readAreaTable();
    let areasError = "";
    if (areaTable.table !== null) {
      regions.areas = region("areas", areaLine(areaTable.table));
    } else if (dataRoot !== undefined) {
      // C-11：显式数据根＝现场调用方；这时读不到区表是真问题，不能静默跳过 auto:areas
      // （副本没有 dataRoot，仍按「这里本来就没有数据」跳过）。
      areasError = areaTable.error || "graph.json 读不到";
    }
    return { ok: true, version: pkg.version, resident, maintenance, suites, sources, fileMap, regions, areasError };
  }
  /** 只读：算出「应该是什么」与「现在差在哪」，不写文件。 */
  function plan() {
    // 2026-12-12（C21b）：文件不存在与「缺自动区」是两种 missing——前者要能在状态行里
    // 点名 docPath 配错（index 据此给可见告警），后者仍按副本/坏文档静默或报原因。
    if (!existsSync(docPath)) return { ok: false, missing: true, reason: DOC_MISSING, drift: [], uncovered: [], text: "", facts: null };
    // PS-N2（2026-12-11）：文档本体读不到（坏编码 / 被占用）原先裸抛，与上面 collectDocs 口径
    // 相反；CLI 拿到的应是 ok:false + 可读原因，不是栈。
    let raw;
    try {
      raw = readText(docPath);
    } catch (error) {
      return {
        ok: false,
        missing: false,
        reason: `文档读不到（${String(error?.message ?? error).slice(0, 160)}）`,
        drift: [],
        uncovered: [],
        text: "",
        facts: null,
      };
    }
    // 行尾按原文件来：Windows 上手册是 CRLF，写回 LF 会让整份 diff 变成"全改了"。
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    let text = raw.replace(/\r\n/g, "\n");

    const f = facts();
    if (!f.ok) return { ok: false, missing: false, reason: f.reason, drift: [], uncovered: [], text: raw, facts: null };
    // C-11（2026-12-05）：文档里有 auto:areas、数据根又读不到区表时报「算不出」，
    // 不再让这一区永远显示一致（读侧静默跳过正是审计要收掉的静默错果）。
    if (f.areasError && /<!-- auto:areas -->/.test(text)) {
      return {
        ok: false,
        missing: false,
        reason: `区表算不出（${f.areasError}）：auto:areas 无法与代码核对`,
        drift: [],
        uncovered: [],
        text: raw,
        facts: f,
      };
    }

    const drift = [];
    const missingRegions = [];
    for (const [name, body] of Object.entries(f.regions)) {
      const pattern = new RegExp(`<!-- auto:${name} -->[\\s\\S]*?<!-- /auto:${name} -->`);
      const hit = pattern.exec(text);
      if (hit === null) {
        // 缺区只能报，不能「跳过并说已更新」——写者只替换已有区，缺了就永远补不上（2026-12-02）。
        missingRegions.push(`auto:${name}`);
        continue;
      }
      // 2026-12-02（C-6）：exec/replace 都用非 global 正则，只认第一份——重复区对 --check、
      // 写者、加载校验三方全不可见（M-8 系把「标记全丢」当真缺陷，重复标记同一威胁更隐蔽）。
      const duplicates = text.split(`<!-- auto:${name} -->`).length - 1;
      if (duplicates !== 1) {
        return {
          ok: false,
          missing: false,
          reason: `自动区 auto:${name} 出现 ${duplicates} 份（应恰好 1 份）：多余的那份永远不会被更新`,
          drift: [],
          uncovered: [],
          text: raw,
          facts: f,
        };
      }
      if (hit[0] !== body) drift.push(`auto:${name} 与代码不一致`);
      text = text.replace(pattern, body);
    }
    if (missingRegions.length > 0) {
      return {
        ok: false,
        missing: false,
        reason: `缺自动区：${missingRegions.join("、")}（写者不会补区，先手工放回 \`<!-- auto:x -->…<!-- /auto:x -->\` 再跑）`,
        drift: [],
        uncovered: [],
        text: raw,
        facts: f,
      };
    }
    if (drift.length > 0 && !raw.includes("<!-- auto:version -->")) {
      return { ok: false, missing: true, drift: [], uncovered: [], text: raw, facts: f };
    }

    // 文件地图覆盖：源文件都该在 map 里；map 里也不该留已删的文件。
    const map = f.fileMap ?? {};
    const uncovered = f.sources.filter((rel) => !Object.hasOwn(map, rel));
    const stale = Object.keys(map).filter((rel) => !f.sources.includes(rel));

    // 文档缺失（插件副本）就跳过——那里本来也没有文档。
    return { ok: true, missing: false, drift, uncovered, stale, text, eol, facts: f };
  }

  /**
   * 文件地图自动补全计划（纯函数，不写盘）：新源文件用头注释首行当角色补一条，标「（自动）」；
   * 角色是人话，只能自动到"够用"；写由 sync-docs.mjs CLI 负责（2026-11-25 起，加载只校验）。
   */
  function autofillPlan() {
    const f = facts();
    // PS-4（2026-12-10）：算不出时也要如实报成问题；静默返回空计划会被当成「无需补全」。
    if (!f.ok) return { ok: false, reason: f.reason, filled: [], refreshed: [], removed: [], text: null };
    const mapPath = fileMapPath ?? join(pluginDir, "file-map.json");
    // 与 facts() 同口径（P7）：坏地图原先在这里裸 readJson，栈直接抛给 CLI。
    let map = {};
    if (existsSync(mapPath)) {
      try {
        map = readJson(mapPath);
      } catch (error) {
        return {
          ok: false,
          reason: `file-map.json 解析失败：${String(error?.message ?? error).slice(0, 120)}`,
          filled: [],
          refreshed: [],
          removed: [],
          text: null,
        };
      }
    }
    const roleOf = (rel) => {
      try {
        const line = readText(join(pluginDir, rel))
          .split(/\r?\n/)
          .find((text) => text.trim().startsWith("//"));
        if (line) return `（自动）${line.trim().replace(/^\/\/\s*/, "").slice(0, 80)}`;
      } catch {
        // 读不到就用兜底角色；补全不是正确性路径。
      }
      return "（自动）未写头注释";
    };
    const filled = f.sources.filter((rel) => !Object.hasOwn(map, rel));
    for (const rel of filled) map[rel] = roleOf(rel);
    // 只补不校会让「（自动）」条目永远停在第一次生成的样子：文件头改了、地图不跟。
    // 前缀就是"这是生成的"的标记，所以每次重新对照头注释；手写条目一律不动。
    const refreshed = [];
    for (const rel of f.sources) {
      if (!String(map[rel] ?? "").startsWith("（自动）")) continue;
      const next = roleOf(rel);
      if (map[rel] !== next) {
        map[rel] = next;
        refreshed.push(rel);
      }
    }
    // 文件没了，地图条目也要删：--check 已经把 stale 当错，写者不删就成了「报得出、修不了」。
    const removed = Object.keys(map).filter((rel) => !f.sources.includes(rel));
    for (const rel of removed) delete map[rel];
    return { filled, refreshed, removed, text: `${JSON.stringify(map, null, 2)}\n` };
  }

  return { plan, autofillPlan };
}
