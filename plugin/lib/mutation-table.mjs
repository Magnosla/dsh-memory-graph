// 变异表：读表、表差分、套件映射、选择与目标校验。
//
// 2026-12-02 从 lib/affected.mjs 拆出：这些函数只跟「变异表」有关（解析、差分、选择、归属校验），
// 与「谁受影响」（import 图）无关，混在一个文件里每轮都要来回跳。affected.mjs 对这里做转发，
// 既有 importer 不用改 import 语句。
//
// 表本身仍是 immunity/tables/mutations.mjs 里的字面量（数据，不是这里的数据结构）：
// 这里只读文本，不另存一份，避免两份表漂移。

import { entryName } from "./paths.mjs";

/**
 * 从变异表的文本里读出条目（2026-11-23，待办 13）：根 CLI 要「变异名 → 锚点/expect」，
 * 但表仍是 immunity/tables/mutations.mjs 里的字面量——这里只读文本，不另存一份数据。
 * 坏行跳过：与表差分同口径（坏行由预检报——它的解析条数要与表里字面量数对拍，
 * 不等就在任何变异运行前拦下，不在这里崩）。
 */
/** 从变异表源码里取出所有 `{"name":"M…"}` 对象：按括号配平扫，不按行切（一行两条是合法写法）。 */
export function mutationObjects(text) {
  const source = String(text ?? "");
  const start = '{"name":"M';
  const out = [];
  let i = source.indexOf(start);
  while (i >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < source.length; j += 1) {
      const ch = source[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end < 0) break;
    out.push(source.slice(i, end + 1));
    i = source.indexOf(start, end + 1);
  }
  return out;
}

export function parseMutationTable(text) {
  const out = [];
  // 2026-12-04：改用括号配平扫描——旧实现按行解析，一行写两条时整行丢弃（M109/M110 就在同一行）。
  for (const raw of mutationObjects(text)) {
    try {
      out.push(JSON.parse(raw));
    } catch {
      // 坏对象跳过（由预检报）。
    }
  }
  return out;
}

/**
 * 变异的「该跑哪个套件」：只信 expect→套件 映射（由基线输出建）。
 * 不回退 covers：实测 361 条里 73 条（20%）expect 所在套件与 covers 声明不一致，
 * covers 回退会跑错套件——变异不红却被当成绿，这正是"跨套件漏检"的来源。
 * 缺映射 → suite=null（跑全文，慢但不错），reason="missing"，由调用方点名。
 */
export function mutationSuites(mutation, expectToSuite) {
  const expected = String(mutation?.expect ?? "");
  const suite = expectToSuite instanceof Map ? expectToSuite.get(expected) : undefined;
  if (typeof suite === "string" && suite.length > 0) return { suite, reason: "mapped" };
  return { suite: null, reason: "missing" };
}

/** 变异表按目标文件过滤。 */
export function affectedMutations(mutations, affected) {
  const set = new Set(affected);
  return mutations.filter((mutation) => set.has(mutation.file));
}

export function selectMutations({ mutations, full, groups }) {
  if (full) return mutations;
  // 按 name 去重：同一变异可能同时被代码闭包与套件闭包选中，可能是不同对象。
  const seen = new Set();
  const out = [];
  for (const group of groups) {
    for (const mutation of group) {
      if (!seen.has(mutation.name)) {
        seen.add(mutation.name);
        out.push(mutation);
      }
    }
  }
  return out;
}

/**
 * 批次缺变异表时的判定（2026-11-22 从 tests/mutate-check.mjs 搬来）：
 * 只有「改到了变异表本身」才需要做表差分；旧表读不到不是「新文件」，
 * 停在报错比静默跑全量好。IO 留在调用方，这里只判该怎么反应。
 */
export function tableCheck({ changed, since = null, tableText = null }) {
  const touched = Array.isArray(changed) && changed.includes("immunity/tables/mutations.mjs");
  if (!touched || since === null || since === undefined) return { required: false };
  if (typeof tableText === "string") return { required: true, tableText };
  return {
    required: true,
    fatal: `!! 批次里没有 immunity/tables/mutations.mjs，无法做表差分：${since}`,
    hint: "   这不是“新文件”：变异表一直存在。批次不完整或路径算错了——停在报错比静默跑全量好。",
  };
}

/**
 * 变异表的删除反向（2026-12-13 批6a/c）：旧表有、新表没有的条目 = 覆盖损失。
 * oldText 为 null 时返回 null（调用方按无旧表处理）。
 */
export function tableRemovals(mutations, oldText, parse = parseMutationTable) {
  if (oldText === undefined || oldText === null) {
    return null;
  }
  const next = new Set(mutations.map((mutation) => mutation.name));
  return parse(oldText).filter((mutation) => !next.has(mutation.name));
}

/** 变异表的差分：新增条目与内容变了的条目。oldText 为 null 时返回 null（调用方按全量处理）。 */
export function tableDiff(mutations, oldText, parse = parseMutationTable) {
  if (oldText === null || oldText === undefined) return null;
  const before = new Map(parse(oldText).map((m) => [m.name, m]));
  return mutations.filter((m) => {
    const old = before.get(m.name);
    return old === undefined || JSON.stringify(old) !== JSON.stringify(m);
  });
}

/**
 * 变异目标必须是生产文件：tests/ 下一律拒绝。
 *
 * 理由见评审与设计「断言与变异」：变异写在测试里，锚点在断言文件上，任何一次改断言都会先让
 * `--check` 的锚点预检失败；更根本的是，破坏断言所在的那一行，红的是判决本身。
 * 遇到这种情况就把被测逻辑搬进 lib（M77 的样板），而不是留在 tests/。
 */
export function invalidMutationTargets(mutations) {
  // 2026-12-04 已核「缺 file 默认 index.js = 默认放行」不成立：与 tests/mutate-check.mjs 的
  // `m.file ?? "index.js"` 同口径；真缺 file 时锚点预检会去 index.js 找 old，找不到就按坏锚点退出。
  const bad = [];
  for (const m of mutations) {
    const file = typeof m.file === "string" && m.file.length > 0 ? m.file : entryName();
    if (file.startsWith("tests/")) bad.push(`${m.name}：${file}`);
  }
  return bad;
}
