// glob 结果摘要（纯函数，不读盘、不写盘）：只认宿主自己报的截断标记。
//
// 为什么要改：宿主 glob 超过 100 条时就只回前 100 条 + 一句落盘路径
// （`(Showing X of Y paths. Full sorted result stored at: …)`）；100 行同类路径吃掉大量上下文，
// 信息密度却极低。摘要保留前 20 条（整行原样）、扩展名与目录分布，并给出宿主落盘路径的 read 指引。
//
// 边界：
//   - 没有 `Showing X of Y paths`（或 Y 不大于 X）→ 返回 null：原样放行，不发假摘要。
//   - 分布只基于**宿主已返回的那部分**（截断时不是全量），摘要里逐条注明。
//   - 路径只按换行读：文件名里的空格属于行内，不按空白切分。
// 宿主契约：immunity/tables/host-contracts.mjs#HC-4（`Showing X of Y paths`、`Full sorted result stored at:`、
// `sampled across` 都是宿主渲染文本；宿主改文案时这里会退化成原样返回）。
const SHOWING_RE = /^\(Showing (\d+) of (\d+) paths\b/;
const SPILL_RE = /Full sorted result stored at: (.+?)(?:\.\s|\.?\)?\s*$)/;
const SAMPLED_RE = /sampled across \d+ of the \d+ top-level entries/;
const KEEP = 20;
const SHOW_GROUPS = 8;

/** 最后一个路径分隔符之后的部分（兼容 `/` 与 `\`，不依赖平台）。 */
function baseName(path) {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/** 扩展名（小写，含点）；无扩展名或隐藏文件（`.env`）归一类。 */
function extOf(path) {
  const base = baseName(path);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "（无扩展名）" : base.slice(dot).toLowerCase();
}

/** 目录（最后一个分隔符之前）；没有分隔符的归根目录。 */
function dirOf(path) {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut <= 0 ? "（根目录）" : path.slice(0, cut);
}

/** 计数并取前 SHOW_GROUPS 名，其余折一行；排序只看计数与名字，结果稳定。 */
function distribution(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const top = sorted.slice(0, SHOW_GROUPS).map(([name, count]) => `${name} ${count}`);
  if (sorted.length > SHOW_GROUPS) {
    const rest = sorted.slice(SHOW_GROUPS);
    top.push(`其余 ${rest.length} 种 ${rest.reduce((sum, [, count]) => sum + count, 0)} 条`);
  }
  return top.join("、");
}

/**
 * 解析宿主渲染的 glob 文本。
 * @param {string} text 模型可见结果
 * @returns {{ shown: number, total: number, paths: string[], spillPath: string, sampled: boolean } | null}
 *   null = 不是截断结果（没有标记或 Y 不大于 X）
 */
export function parseGlobText(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let footer = -1;
  let shown = 0;
  let total = 0;
  // 从尾部找最后一个标记行：布局一定是「路径行们 + 空行 + (Showing …)」，从后往前最稳。
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const hit = SHOWING_RE.exec(lines[i]);
    if (hit === null) continue;
    footer = i;
    shown = Number(hit[1]);
    total = Number(hit[2]);
    break;
  }
  if (footer < 0 || !(total > shown)) return null;
  const paths = lines.slice(0, footer).filter((line) => line.trim() !== "");
  if (paths.length === 0) return null;
  const spill = SPILL_RE.exec(lines[footer]);
  return {
    shown,
    total,
    paths,
    spillPath: spill === null ? "" : spill[1].trim(),
    sampled: SAMPLED_RE.test(lines[footer]),
  };
}

/**
 * 摘要（给 post-execute 的内容改写用）。
 * @param {string} text glob 的渲染文本
 * @returns {{ summary: string } | null} null = 不改写
 */
export function summarizeGlobText(text) {
  const parsed = parseGlobText(text);
  if (parsed === null) return null;
  const head = parsed.paths.slice(0, KEEP);
  const returned = parsed.paths.length;
  const basis = `基于已返回的 ${returned} 条`;
  const lines = [
    `glob 共 ${parsed.total} 条（宿主只返回前 ${parsed.shown} 条${parsed.sampled ? "，按顶层目录抽样" : ""}）。`,
    "",
    `前 ${head.length} 条路径：`,
    ...head.map((path, index) => `${index + 1}. ${path}`),
    "",
    `扩展名分布（${basis}）：${distribution(parsed.paths.map(extOf))}`,
    `目录分布（${basis}${parsed.sampled ? "；抽样页面的分布只能示意" : ""}）：${distribution(parsed.paths.map(dirOf))}`,
    parsed.spillPath === "" ? "宿主没给落盘路径（这次没能保存完整结果）。" : `宿主落盘：${parsed.spillPath}`,
  ];
  lines.push(
    parsed.spillPath === ""
      ? "要看全部：重跑时收窄 pattern 或加 path；要更少：同上。"
      : `要看全部：read ${parsed.spillPath} offset/limit；要更少：收窄 pattern 或加 path`,
  );
  return { summary: lines.join("\n") };
}
