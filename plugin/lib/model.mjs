// 节点模型：key 归一化、索引键、字段归一化。纯函数，无 IO。
// 从 lib/replay.mjs 抽出来（2026-11-14，存储改为 graph.json 记录）：重放没有了，
// 但这些"入口归一"的规则仍然是唯一的，检索、写入、存储三处必须同源。
import { normalizeAreaName } from "./area-table.mjs";
import { KEY_MAX } from "./limits.mjs";

/** 区名/区成员 id 的控制字符判据（与 lib/area-table.mjs 的 AREA_CONTROL_RE 同款；2026-12-11 EN-25）。 */
const AREA_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * 同 key 归一化：只比「是不是同一个 key」，不改变显示。
 * 2026-12-02（W-1）：先 NFKC（全角字母/数字折成半角）、剥 \p{Cf}（零宽与方向控制符），
 * 再折大小写与标点空白。不折这两样的话，从网页/聊天窗口粘贴带进来的零宽字符、全角字母
 * 会各占一个槽——同一件事正面造出「同 key 双活」，而写端三道闸都看不见。
 */
export function normKey(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, "");
}

export function keyIndex(scope, key) {
  // 非字符串 key（坏节点缺字段）不能走 String()——它会被归一成字面量 "undefined"，
  // 占住 byKey 的一个槽，让同 key 查重失真。
  if (typeof key !== "string") return "";
  const normalized = normKey(key);
  // 归一化后为空（纯标点 key）同样不进索引。
  return normalized.length === 0 ? "" : `${scope}\u0000${normalized}`;
}

/**
 * 统计字段归一：新格式是整数计数 {cite, miss, touch, lastCited, tests}；
 * 旧账本回放出来的是时间戳数组（uses/touches/misses），迁移脚本用 coerceStats 一并读。
 * lastUsed/lastUsedTs 是 2026-11-15 之前的字段名，入口兼容读，下一次结构写改成 lastCited。
 */
export function coerceStats(stats, ts) {
  const source = stats !== null && typeof stats === "object" && !Array.isArray(stats) ? stats : {};
  const count = (value) => {
    if (Array.isArray(value)) return value.length;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  // 改名（2026-11-15）：字段一直只由 cite 更新，touch 不动它；旧名让人以为是「最后使用」。
  const lastCited =
    typeof source.lastCited === "string"
      ? source.lastCited
      : typeof source.lastUsed === "string"
        ? source.lastUsed
        : typeof source.lastUsedTs === "string"
          ? source.lastUsedTs
          : String(ts ?? "");
  return {
    cite: count(source.cite ?? source.uses),
    miss: count(source.miss ?? source.misses),
    touch: count(source.touch ?? source.touches),
    lastCited,
    tests: Array.isArray(source.tests) ? source.tests : [],
  };
}

/**
 * key 的形状判据（2026-12-08 批 2b-2b / T3 写入侧）：非空、无控制字符、不超过 KEY_MAX 字。
 * 换行能伪造结果行（渲染层已经在折叠，但写入端也该拒）；NUL 能撕裂索引行。
 * 2026-12-10（EN-2）：盘上不变量（graph-check）也吃这一份——它原先只判空串，控制字符与超长都漏了。
 * 两个导出：写入口用 assertKeyShape（抛错）、检查器用 keyShapeProblems（返回问题清单）。
 */
const KEY_CONTROL_RE = /[\u0000-\u001f\u007f]/;
/** 不合形状就返回问题（空数组 = 合规）；空串不在这里报——「key 为空」由调用方按自己的话术报。 */
export function keyShapeProblems(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  if (KEY_CONTROL_RE.test(raw)) {
    return [`key 不能含控制字符（换行、制表符、NUL 之类）：${JSON.stringify(raw).slice(0, 80)}。`];
  }
  const length = [...raw].length;
  if (length > KEY_MAX) {
    return [`key 不能超过 ${KEY_MAX} 字；收到 ${length} 字：${JSON.stringify(raw).slice(0, 40)}。`];
  }
  return [];
}
export function assertKeyShape(raw) {
  const problems = keyShapeProblems(raw);
  if (problems.length > 0) throw new Error(problems[0]);
  return raw;
}

/**
 * 进入内存图的节点字段归一化。手改过 graph.json 可能把 tags 写成字符串、
 * 把 area/edges 写成对象；下游一旦 .join/.length 就会整次调用失败。
 * 只改结构，不改 key/summary（它们的类型错误由自检行报，别在这里抹掉证据）。
 */
export function normalizeNode(node) {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return undefined;
  node.tags = Array.isArray(node.tags)
    ? node.tags.map((tag) => String(tag))
    : typeof node.tags === "string" && node.tags.trim().length > 0
      ? [node.tags.trim()]
      : [];
  // 2026-12-08（T5）：area 里的区名也归一——区表按 NFKC 判身份，节点这边不归一就会出现
  // 「表里有 A、节点挂着 Ａ」，检索按 A 查得到表却过滤掉节点。
  // 2026-12-11（EN-25）：归一后丢弃含控制字符的成员 id——坏名不可能对应任何区定义
  //（区名判据同 lib/area-table.mjs 的 AREA_CONTROL_RE），留着只会让悬空坏名扩散到渲染层。
  node.area = Array.isArray(node.area)
    ? node.area.map((id) => normalizeAreaName(String(id))).filter((id) => !AREA_CONTROL_RE.test(id))
    : [];
  node.edges = Array.isArray(node.edges) ? node.edges : [];
  // scope 缺失会让 byKey 写进 "undefined" 槽、按 global 查不到，却在渲染里显示 global。
  // 在入口归一，让索引、检索、展示三处同源。summary 不补，保留自检的“缺必填字段”。
  // 2026-12-08（E3）：载入期 trim。原先只判「非空」，`" project:x "` 原样进索引，而查询侧 scopeKeyOf
  // 会 trim → 这条永远搜不到，且自检不报（形状看着是对的）。修完仍不合形状的留给 graph-check 报，
  // 不在这里把证据抹成 global。
  const rawScope = typeof node.scope === "string" ? node.scope.trim() : "";
  node.scope = rawScope.length > 0 ? rawScope : "global";
  // 2.0 之前写入的 lesson 没有 tested 字段；检索引擎按「未经检验」处理，行为正确，
  // 但节点模型承诺 lesson 默认 false。在入口补齐，下一次结构写就会带上。
  if (node.kind === "lesson" && typeof node.tested !== "boolean") node.tested = false;
  node.stats = coerceStats(node.stats, node.ts);
  return node;
}
