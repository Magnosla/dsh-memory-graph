// 文档引用：`文件.md §N` / `§N.M` / `架构 D11`；解析失败即错误。
//
// 拥有：引用的收集与解析（节标签、决策号）。
// 不拥有：文档结构策略（lib/doc-policy.mjs）、写前拦截（lib/doc-guard.mjs）。
// 依赖：node:fs、node:path、lib/text-io.mjs。
// 契约：checkRefs(entries) → 问题串数组；collectCode(pluginDir) → [{ rel, text }]；
//       docIdentity(rel) → { name, isRoot }（身份按顶层路径算，嵌套同名不算那份文档）；
//       sectionLabels(text) / decisionLabels(text) 供调用方与测试复用。

import { readdirSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { posixPath } from "./guard-path.mjs";
import { isChangelog } from "./paths.mjs";
import { readText } from "./text-io.mjs";

// 本树顶层真实存在的文档：与「记忆系统\ 顶层的 .md」双向对账（tests 断言两侧相等）。
// 2026-12-10（P6）：只导出能力——消费方用 isDocName()/docNames()。
const DOC_NAMES = ["手册", "架构", "评审与设计", "变更记录"];
// 外部文档：在文档根的**上一层**（`_AI协作区`），不在 collectDocs 的收口范围里。
// 只参与引用里的名字识别，不算本树文档、不参与「本文件 §N」解析——标出来，不静默跳过（M-14）。
const EXTERNAL_DOC_NAMES = ["待办", "导航"];

/** 本树顶层文档名（副本）。 */
export function docNames() {
  return [...DOC_NAMES];
}

/** 这个名字是不是本树顶层文档。 */
export function isDocName(name) {
  return DOC_NAMES.includes(name);
}

/** 上一层的外部文档名（副本，只参与引用识别）。 */
export function externalDocNames() {
  return [...EXTERNAL_DOC_NAMES];
}

/** 这个名字是不是外部文档。 */
export function isExternalDocName(name) {
  return EXTERNAL_DOC_NAMES.includes(name);
}

const ALT = [...DOC_NAMES, ...EXTERNAL_DOC_NAMES, "评审", "总则"].join("|");
// 2026-12-04 审计：`手册 \`§5\``（名字、空格、反引号）是常见写法，原先 FILE_RE 不认，
// 落进 BARE_RE 报「本文件 §5 不存在」的假错。名字与反引号/§ 之间允许空白。
const FILE_RE = new RegExp(
  `(${ALT})(?:\\.md)?\\s*` + "`?\\s*§\\s*(\\d+(?:\\.\\d+)*|[零一二三四五六七八九十]+)",
  "g",
);
const BARE_RE = /§\s*(\d+(?:\.\d+)*|[零一二三四五六七八九十]+)/g;
const D_RE = new RegExp(`(${ALT})(?:\\.md)?` + "`?\\s*D(\\d+)", "g");

/** 文档里所有带编号的节（H2–H4）：`2`、`2.1`、`9.6`、`一`。 */
export function sectionLabels(text) {
  const labels = new Set();
  for (const match of String(text).matchAll(/^#{2,4}\s+(\d+(?:\.\d+)*|[零一二三四五六七八九十]+)[.、]?/gm)) {
    labels.add(match[1]);
  }
  return labels;
}

/** 评审的架构决策记录：`**D11`。 */
export function decisionLabels(text) {
  const labels = new Set();
  for (const match of String(text).matchAll(/\*\*D(\d+)/g)) labels.add(match[1]);
  return labels;
}

function docOf(name) {
  return name === "评审" ? "评审与设计" : name;
}

/**
 * 文档身份：从相对文档根的路径认出「哪一份」文档（M-13，2026-12-10）。
 * isRoot = 就在文档根顶层。`子目录\评审与设计.md` 名字一样，但**不是**那份文档：
 * 不进 doc 集、不参与引用解析（口径：身份是哪一份，不是叫什么名）。
 * 只做文本判据：剥 `.md` 后缀，不比较大小写（文档名是固定写法）。
 */
export function docIdentity(rel) {
  const value = posixPath(String(rel ?? ""));
  const slash = value.lastIndexOf("/");
  const leaf = slash < 0 ? value : value.slice(slash + 1);
  return { name: leaf.replace(/\.md$/, ""), isRoot: slash < 0 };
}

function lineAt(text, index) {
  return text.slice(0, index).split(/\r?\n/).length;
}

export function checkRefs(entries) {
  const problems = [];
  const targets = new Map();
  for (const entry of entries) {
    // 读不到（坏编码/被占用）的条目没有 text，静默跳过会让整条引用检查失效——
    // 与 checkDocs 同一决定：登记成问题。2026-12-09（PS-3）。
    if (typeof entry.problem === "string" && entry.problem !== "") {
      problems.push(`${entry.rel}：${entry.problem}`);
      continue;
    }
    // M-13（2026-12-10）：先认身份再认名字——嵌套同名不是那份文档，不进 targets。
    const identity = docIdentity(entry.rel);
    if (!identity.isRoot || !isDocName(identity.name)) continue;
    targets.set(identity.name, { labels: sectionLabels(entry.text), decisions: decisionLabels(entry.text) });
  }

  const reportSection = (entry, text, index, target, label) => {
    const known = targets.get(target);
    if (known === undefined) return; // 插件副本里没有文档：跳过
    if (!known.labels.has(label)) problems.push(`${entry.rel}:${lineAt(text, index)} → ${target}.md §${label} 不存在`);
  };
  const reportDecision = (entry, text, index, target, label) => {
    const known = targets.get(target);
    if (known === undefined) return;
    if (!known.decisions.has(label)) problems.push(`${entry.rel}:${lineAt(text, index)} → ${target}.md D${label} 不存在`);
  };

  for (const entry of entries) {
    const identity = docIdentity(entry.rel);
    const isDoc = identity.isRoot && isDocName(identity.name);
    // 变更记录是历史：旧节号是当时的事实。豁免判据收在 paths.isChangelog()，不在这里写第二份。
    if (isDoc && isChangelog(entry.rel)) continue;
    const text = String(entry.text);
    const covered = [];

    for (const match of text.matchAll(FILE_RE)) {
      covered.push([match.index, match.index + match[0].length]);
      reportSection(entry, text, match.index, docOf(match[1]), match[2]);
    }
    for (const match of text.matchAll(D_RE)) {
      const target = docOf(match[1]);
      reportDecision(entry, text, match.index, target, match[2]);
      // E-9（2026-12-05）：同一列表里的后续编号也要核（`架构 D11、D12` 原先只看 D11）。
      let tail = text.slice(match.index + match[0].length);
      let base = match.index + match[0].length;
      let more;
      while ((more = /^[\s、,，和与/]+D(\d+)/.exec(tail)) !== null) {
        reportDecision(entry, text, base, target, more[1]);
        base += more[0].length;
        tail = tail.slice(more[0].length);
      }
    }
    if (!isDoc) continue; // 代码里不写「本文件 §N」：没有同文档语境

    for (const match of text.matchAll(BARE_RE)) {
      if (covered.some(([from, to]) => match.index >= from && match.index < to)) continue;
      reportSection(entry, text, match.index, identity.name, match[1]);
    }
  }
  return problems;
}

/** 插件代码（不含 backups/node_modules）：引用检查的代码半边。 */
export function collectCode(pluginDir) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "backups" || entry.name === "node_modules") continue;
      const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, next);
      else if (/\.(mjs|js)$/.test(entry.name)) {
        // 2026-12-09（PS-3）：一个非 UTF-8 / 被占用的源文件不该把 doc-check 与 doc-guard 一起抛穿
        // （守卫层瘫痪）。与文档半边 lib/doc-policy.mjs 同一决定：登记成问题，由 checkRefs 报。
        try {
          out.push({ rel: next, text: readText(full) });
        } catch (error) {
          out.push({ rel: next, text: "", problem: `读不到（${error?.message ?? error}）` });
        }
      }
    }
  };
  walk(pluginDir, "");
  return out;
}
