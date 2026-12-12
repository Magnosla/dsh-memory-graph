// 文档策略：把「必须」从文字搬进断言。
//
// 拥有：两条判据——文档不许写「最后更新/最后修改」（错误）；除变更记录外，文档超过上限（警告；评审 120，其余 250）。
// 不拥有：自动区生成（lib/doc-sync.mjs）、问题怎么打印与怎么退出（调用方）。
// 依赖：node:fs、node:path、lib/text-io.mjs（文本解码拒绝 GBK/BOM）。
// 契约：collectDocs(dir) → [{ rel, text }]（只顶层 .md；目录不存在返回 []）；
//       checkDocs(entries) → { errors, warnings }，串里带文件名与行号；
//       评审专用规则与 120 行上限只对**顶层** `评审与设计.md`（身份见 lib/doc-refs.mjs 的 docIdentity）。

import { existsSync, readdirSync } from "./fs-kernel.mjs";
import { join } from "node:path";
import { readText } from "./text-io.mjs";
import { isChangelog } from "./paths.mjs";
import { docIdentity } from "./doc-refs.mjs";

// 评审只收理由，压到 120；其余文档是维护/契约手册，250 够用。
export const REVIEW_MAX_LINES = 120;
export const DEFAULT_MAX_LINES = 250;

// 只认「最后更新：」这种标签行，不认散文里提到的词——否则解释这条规则本身就会误报。
// 2026-12-04：列表项（`- 最后更新：`）与粗体（`**最后更新**：`）同样是标签，旧正则只认行首/引用前缀。
// 2026-12-05（低2）：前缀是任意组合（`> **最后更新**：`），旧写法把 `**` 钉在 `>` 之前。
const LABEL_RE = /^\s*(?:[-*+]\s+|\*\*|>\s*)*最后(?:更新|修改)(?:\*\*)?\s*[：:]/;

// 变更记录按时间追加，不受上限约束；其余文档都得能被读完。豁免判据的唯一出处是 paths.isChangelog()。

export function collectDocs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => {
      // 2026-12-05（低5）：一个坏编码的文档不该把整个守卫/闸门抛穿——登记成问题，由 checkDocs 报。
      try {
        return { rel: entry.name, text: readText(join(dir, entry.name)) };
      } catch (error) {
        return { rel: entry.name, text: "", problem: `读不到（${error?.message ?? error}）` };
      }
    });
}

function lineCount(text) {
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length;
}

export function checkDocs(entries) {
  const errors = [];
  const warnings = [];
  for (const entry of entries) {
    const { rel, text } = entry;
    // 2026-12-05（低5）：读不到的文档登记成错误（不是静默当成空文档，也不是抛穿整条守卫）。
    if (typeof entry.problem === "string" && entry.problem !== "") {
      errors.push(`${rel}：${entry.problem}`);
      continue;
    }
    const lines = text.split(/\r?\n/);
    const identity = docIdentity(rel);
    // 评审规则只认**顶层**那一份（M-13）：嵌套的 `子目录\评审与设计.md` 名字一样，不是那份文档。
    const isReview = identity.isRoot && identity.name === "评审与设计";
    lines.forEach((line, at) => {
      if (LABEL_RE.test(line)) errors.push(`${rel}:${at + 1} 含「最后更新」或「最后修改」`);
    });
    if (isReview) {
      // E-10（2026-12-05）：锚点按行首匹配；找不到时日期检查不能整条静默失效，要直接报。
      // 2026-12-12：章号改成小数（0 / 1 / 1.1）后「## 一、」不再是唯一形状，两种都认。
      const anchor = /^##\s*(?:一、|\d+[.、])/m.exec(text);
      if (anchor === null) {
        errors.push(`${rel}：找不到「## 1」或「## 一、」锚点，§零 之外的日期检查无法执行`);
      } else if (/\d{4}-\d{2}-\d{2}/.test(text.slice(anchor.index))) {
        errors.push(`${rel}：§零 之外有日期`);
      }
      if (/^\s*- \[ \]/m.test(text)) errors.push(`${rel}：有待办勾选`);
      if (/^#{2,}\s.*开放/m.test(text)) errors.push(`${rel}：标题含「开放」`);
    }
    if (!isChangelog(rel)) {
      const n = lineCount(text);
      const limit = isReview ? REVIEW_MAX_LINES : DEFAULT_MAX_LINES;
      if (n > limit) warnings.push(`${rel}：行数 ${n} 超过上限 ${limit}（只告警）`);
    }
  }
  return { errors, warnings };
}
