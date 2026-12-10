// 区表的唯一实现：**图上的投影**。区 = 一个 kind=area 的节点（areaDef），
// 节点上的 area 数组仍是成员关系；没有任何独立区文件、没有种子/生长的二分。
//
// 为什么是投影：区表曾经是「areas.json 种子 ∪ 图里的 areaDef − areaUndef」，
// 三个来源合成一张表，还要分「读不到种子」的降级窗口；同一件事有两个真相，
// 读写两侧的规则就对不上（2026-12-09 结构改造）。
//
// 本文件只做三件事：从节点集合扫出区表、区名的唯一归一、造区定义节点（ledger 与迁移共用）。

/** 区定义节点的 kind。知识节点的 kind 仍是 decision|lesson|fact|thread（lib/node-tables.mjs）。 */
export const AREA_KIND = "area";

/** 区名身份的唯一归一：NFKC + trim。写 areaDef 与写节点的 area 字段都走这一份。
 *  判据：**NFKC 后相等就是同一个区**——`Ａ` 与 `A`、` Ａ ` 与 `A` 都指向同一个区，
 *  否则会「用这种拼法写得进、用另一种拼法搜不回」。 */
export const AREA_NAME_MAX = 40;
export function normalizeAreaName(raw) {
  return String(raw ?? "").normalize("NFKC").trim();
}

/** 长度在 NFKC+trim **之后**判，超一位就拒、不截断（截断会悄悄改身份），报错不回显整串。 */
const AREA_CONTROL_RE = /[\u0000-\u001f\u007f]/;
export function checkAreaName(raw, where = "区名") {
  // 缺参仍按「空」报（与 E-2 同口径），别把 undefined 说成类型错误。
  if (raw === undefined) throw new Error(`${where}不能为空。`);
  // 2026-12-09（TL-3）：非字符串一律拒——String(123) 曾把数字折成 "123" 静默建区，
  // 而同形输入在 read/restore/test 全是硬拒；区名的唯一归一不该替调用方做 String()。
  if (typeof raw !== "string") {
    throw new Error(`${where}必须是字符串；收到 ${JSON.stringify(raw)}。`);
  }
  const name = normalizeAreaName(raw);
  if (name === "") throw new Error(`${where}不能为空。`);
  // 控制字符会撕裂状态行与错误文案（换行能伪造一行结果），区名与 key 同一判据。
  if (AREA_CONTROL_RE.test(name)) {
    throw new Error(`${where}不能含控制字符（换行、制表符、NUL 之类）：${JSON.stringify(name).slice(0, 80)}。`);
  }
  const length = [...name].length;
  if (length > AREA_NAME_MAX) {
    throw new Error(`${where}太长：上限 ${AREA_NAME_MAX} 字，收到 ${length} 字。`);
  }
  return name;
}

/** desc 的闸与区名同族（2026-12-09 TL-6）：desc 原样落图永久存储，换行能撕裂回显，
 *  长度按 AREA_NAME_MAX 同级判。空 desc 合法（可选字段），只 trim 不改写内容。 */
export function checkAreaDesc(raw, where = "区描述") {
  if (typeof raw !== "string") {
    throw new Error(`${where}必须是字符串；收到 ${JSON.stringify(raw)}。`);
  }
  const desc = raw.trim();
  if (AREA_CONTROL_RE.test(desc)) {
    throw new Error(`${where}不能含控制字符（换行、制表符、NUL 之类）。`);
  }
  const length = [...desc].length;
  if (length > AREA_NAME_MAX) {
    throw new Error(`${where}太长：上限 ${AREA_NAME_MAX} 字，收到 ${length} 字。`);
  }
  return desc;
}

/** 节点是不是区定义。只有 kind=area 的节点进区表；普通节点只带 area 数组。 */
export function isAreaNode(node) {
  return node !== null && typeof node === "object" && node.kind === AREA_KIND;
}

/**
 * 造一个区定义节点（纯函数；id 由调用方给，迁移与 ledger 共用同一形状）。
 * summary 是盘上不变量（graph-check）：区定义也必须有；不借 desc 的措辞，改 desc 不会动它。
 */
export function areaNodeOf({ id, key, desc = "", recallable = false, keywords = [], ts, status = "active" }) {
  const name = checkAreaName(key, "区定义名");
  return {
    id: String(id ?? ""),
    scope: "global",
    area: [],
    kind: AREA_KIND,
    key: name,
    summary: `区：${name}`,
    body: "",
    tags: [],
    provenance: "doc",
    weight: 0.5,
    ts: String(ts ?? ""),
    status,
    desc: String(desc ?? "").trim(),
    recallable: recallable === true,
    keywords: Array.isArray(keywords) ? keywords.map(String) : [],
    edges: [],
    stats: { cite: 0, miss: 0, touch: 0, lastCited: String(ts ?? ""), tests: [] },
  };
}

/** 形状守卫：非可迭代值给明确错误，而不是在 for..of 深处抛 TypeError（2026-12-04 审计·批 5）。
 *  Set 是合法输入；字符串可迭代但按字符遍历，必须拒。 */
function asList(value, name) {
  if (value === undefined || value === null) return [];
  if (typeof value !== "string" && typeof value[Symbol.iterator] === "function") return value;
  throw new Error(`projectAreaTable：${name} 必须是数组（或 Set 等可迭代集合），收到 ${typeof value}。`);
}

/**
 * 从节点集合投影出区表（纯函数，无 IO）：
 *   byId          区名 → { id, desc, recallable, keywords }
 *   recallableIds 默认召回可见的区名（recallable === true）
 *   problems      投影期发现的结构问题（同名的 active areaDef、空 key 等）
 *
 * 只认 **active** 的 areaDef：归档就是「区被移除」，与节点三态同一套词，不再有 areaUndef 标记。
 * 同名 active 定义只认第一条——graph-check 会把「同 key 双 active」报出来，这里不静默合并。
 */
export function projectAreaTable(nodes) {
  const list = asList(nodes, "nodes");
  const byId = new Map();
  const recallableIds = [];
  const problems = [];
  for (const node of list) {
    if (!isAreaNode(node)) continue;
    if (node.status !== "active") continue;
    const key = node.key;
    if (typeof key !== "string") {
      problems.push(`areaDef ${String(node.id ?? "(无 id)")} 的 key 不是字符串`);
      continue;
    }
    const name = normalizeAreaName(key);
    if (name === "") {
      problems.push(`areaDef ${String(node.id ?? "(无 id)")} 的 key 为空`);
      continue;
    }
    if (byId.has(name)) {
      problems.push(`区定义重复：${name}`);
      continue;
    }
    const def = {
      id: name,
      desc: String(node.desc ?? ""),
      recallable: node.recallable === true,
      keywords: Array.isArray(node.keywords) ? node.keywords.map(String) : [],
    };
    byId.set(name, def);
    if (def.recallable) recallableIds.push(name);
  }
  return { byId, recallableIds, problems };
}

/** 关键词打分结果 → 至多两个区；并列第一不猜，返回空 ids 与候选（交给调用方提示）。 */
export function pickScoredAreas(scored) {
  const sorted = [...scored].sort((a, b) => b.hits - a.hits);
  if (sorted.length === 0) return { ids: [], tie: [] };
  const top = sorted[0].hits;
  const tied = sorted.filter((item) => item.hits === top);
  if (tied.length > 1) return { ids: [], tie: tied.map((item) => item.id) };
  return { ids: sorted.slice(0, 2).map((item) => item.id), tie: [] };
}
