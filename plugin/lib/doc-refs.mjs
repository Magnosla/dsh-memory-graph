// 文档引用：`文件.md §N` / `§N.M` / `架构 D11`；解析失败即错误。
//
// 拥有：引用的收集与解析（节标签、决策号）。
// 不拥有：文档结构策略（lib/doc-policy.mjs）、写前拦截（lib/doc-guard.mjs）。
// 依赖：node:fs、node:path、lib/text-io.mjs。
// 契约：checkRefs(entries) → 问题串数组；collectCode(pluginDir) → [{ rel, text }]；
//       sectionLabels(text) / decisionLabels(text) 供调用方与测试复用。

import { readdirSync } from "./fs-kernel.mjs";
import { basename, join } from "node:path";
import { readText } from "./text-io.mjs";

export const DOC_NAMES = ["手册", "架构", "评审与设计", "待办", "变更记录"];

const ALT = [...DOC_NAMES, "评审", "总则", "导航"].join("|");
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

function lineAt(text, index) {
  return text.slice(0, index).split(/\r?\n/).length;
}

export function checkRefs(entries) {
  const problems = [];
  const targets = new Map();
  for (const entry of entries) {
    const name = basename(entry.rel).replace(/\.md$/, "");
    if (DOC_NAMES.includes(name)) {
      targets.set(name, { labels: sectionLabels(entry.text), decisions: decisionLabels(entry.text) });
    }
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
    const name = basename(entry.rel).replace(/\.md$/, "");
    const isDoc = DOC_NAMES.includes(name);
    if (isDoc && name === "变更记录") continue; // 历史：旧节号是当时的事实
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
      reportSection(entry, text, match.index, name, match[1]);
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
      else if (/\.(mjs|js)$/.test(entry.name)) out.push({ rel: next, text: readText(full) });
    }
  };
  walk(pluginDir, "");
  return out;
}
