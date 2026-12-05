// 系统提示注入的唯一组装面。两面分开，因为缓存代价不同（2026-12-01）：
//   静态面（systemPrompt.section）：协议 + 权威区，只随文件变；整份系统提示保持稳定。
//   动态面（systemPrompt.context）：状态行 + 步数行 + 自检行，每步重算；宿主只在文本变了时
//   追加一条尾部 reminder，前缀缓存不动（路由能力位 in-history 时，section 每变一次就复制整份提示）。
//
// 静态正文不在代码里：协议 + 经验层在 `记忆系统\协议.md`，权威区在 `00_总则.md`，
// 由 `data\memory\inject.json` 列清单、单文件上限与总预算。本文件只负责拼：
//   1. protocolAuthority({ protocol, authorityTitle, authority, budget }) —— 协议 + 权威区，含总预算截断。
//   2. statusStepHealth({ stats, step, health }) —— 状态行 + 步数行 + 自检行；普通函数，不建表。
//
// 纯函数、零 IO：文件由 lib/inject-read.mjs 读取后传入；数字常量来自 lib/limits.mjs。
import { DEFAULT_BUDGET } from "./limits.mjs";
import { posixPath } from "./guard-path.mjs";

export const AUTHORITY_TITLE = "权威区（始终在场，不进图，不衰减）";

/** 缺失提示：整份注入里只有这一处生成这句话。 */
export function missingText(label, path, reason = "") {
  // 2026-12-04：只写文件名不写绝对路径——入口基的哈希会随调用方给的 root 变，临时 root 让哈希恒不同；
  // 原因也拼进来（编码/权限），别把读失败一律说成「路径不对」。
  // 2026-12-05（C-7）：原因里同样不能带路径（readText 的错误会把绝对路径拼进去），否则入口基哈希
  // 仍会随 root 变——entrySurfaceChanged 恒 true，D 级改动永远退化成全量。
  const shown = posixPath(path).split("/").pop() || "(未知路径)";
  const detail = String(reason ?? "")
    .split(String(path ?? ""))
    .join("")
    .replace(/['"]{2}/g, "")
    .replace(/[（(]\s*[)）]/g, "")
    .trim();
  return `【${label}缺失】读不到 ${shown}${detail ? `（${detail}）` : ""}。规则不在上下文里，涉及边界时先停下确认。`;
}

function renderSource(source) {
  if (source.missing) return missingText(source.label, source.path, source.reason ?? "");
  if (source.overCap) return `${source.raw.slice(0, source.cap)}\n…（截断：超出单文件预算）`;
  return source.raw;
}

/**
 * 组装静态注入：协议节 + 权威区各文件节 + 缺失汇总。
 * 输入是 readSource 的结构体；输出与 organs/injection 的 text() 同形（不含总预算截断）。
 */
export function composeSources({ protocol, files, authorityTitle = AUTHORITY_TITLE, budget }) {
  const authorityParts = [];
  const missing = [];
  for (const source of files) {
    if (source.missing) missing.push(source.label);
    authorityParts.push(`### ${source.title ?? source.label}\n${renderSource(source)}`);
  }
  let authority = authorityParts.join("\n\n");
  if (missing.length > 0) {
    authority += `\n\n【权威区缺失】${missing.join("、")} 读不到——规则不在上下文里，涉及边界时先停下确认。`;
  }
  return {
    protocol: renderSource(protocol),
    authorityTitle,
    authority,
    budget: budget ?? DEFAULT_BUDGET,
    missing: (protocol.missing ? ["协议"] : []).concat(missing),
  };
}

/** 清单本身读不到：协议与权威区都缺，两处文案都在这里生成。 */
export function composeMissing(manifestPath, reason = "") {
  return {
    protocol: missingText("协议", manifestPath, reason),
    authorityTitle: AUTHORITY_TITLE,
    authority: missingText("权威区", manifestPath, reason),
    budget: DEFAULT_BUDGET,
    missing: ["协议", "权威区"],
  };
}

export function protocolAuthority({ protocol, authorityTitle, authority, budget }) {
  // 2026-12-02（H-3）：预算必须是正整数。0/NaN 若被 `||` 兜成默认值，配置错误就永远不可见；
  // 直接顶一条可读的错，而不是静默把内容截成空。
  if (budget !== undefined && (!Number.isFinite(budget) || budget <= 0)) {
    return "（注入总预算配置不合法：budgetChars 必须是正整数。想要默认值就删掉这个字段——0 不是「关掉」。）";
  }
  // 权威区 2026-11-21 起不再常驻：正文由 `memory_authority` 按需读，注入里只留一句触发。
  const rules =
    authority === ""
      ? `${protocol}\n\n### 权威区（按需）\n涉及分层/边界/冲突裁决，或要改本目录规则前：先调 memory_authority；平时不用。`
      : `${protocol}\n\n### ${authorityTitle}\n${authority}`;
  return rules.length > budget ? `${rules.slice(0, budget)}\n…（静态注入超总预算，已截断）` : rules;
}

export function statusStepHealth({ stats, step, health, turnKind }) {
  const parts = [];
  if (stats) parts.push(`状态：${stats}`);
  if (turnKind) parts.push(turnKind);
  if (step) parts.push(step);
  if (health) parts.push(health);
  return parts.join("\n\n");
}
