// 区域可见性的唯一实现：种子 ∪ areaDef − areaUndef，公共性三个来源，同名以种子为准。
// 为什么抽出来：organs/areas.mjs 用实时状态、lib/doc-sync.mjs 用文件快照，两处曾各写一遍；
// 规则改一次要记得改两处，靠注释「口径一致」不是机制。
/** 形状守卫：非可迭代值给明确错误，而不是在 for..of 深处抛 TypeError（2026-12-04 审计·批 5）。
 *  Set 是合法输入（areas.mjs 的 removed 就是 Set）；字符串可迭代但按字符遍历，必须拒。 */
function asList(value, name) {
  if (value === undefined || value === null) return [];
  if (typeof value !== "string" && typeof value[Symbol.iterator] === "function") return value;
  throw new Error(`composeAreaTable：${name} 必须是数组（或 Set 等可迭代集合），收到 ${typeof value}。`);
}

export function composeAreaTable({ seedAreas = [], defaultPublic = [], defs = [], removed = [] }) {
  const seeds = asList(seedAreas, "seedAreas");
  const publics = asList(defaultPublic, "defaultPublic");
  const defList = asList(defs, "defs");
  const removedList = asList(removed, "removed");
  const byId = new Map();
  const seedIds = new Set();
  // E-5（2026-12-05）：种子区的定义即使被 areaUndef 移除也要留着——被移除的种子区再 create 时，
  // 工具要能如实回它的 layer/desc，而不是拿空串冒充。
  const seedById = new Map();
  const rejected = [];
  for (const entry of seeds) {
    if (typeof entry?.id !== "string" || entry.id.length === 0) {
      rejected.push({ id: String(entry?.id ?? ""), why: "id 为空" });
      continue;
    }
    // layer 是闭合两值：拼错（"Public"、带空格）不再是「默认 public」——那会把错的一侧落到可见上（2026-12-02）。
    if (entry.layer !== "public" && entry.layer !== "special") {
      rejected.push({ id: entry.id, why: `layer=${JSON.stringify(entry.layer)} 不在 public|special` });
      continue;
    }
    byId.set(entry.id, {
      id: entry.id,
      layer: entry.layer,
      desc: String(entry.desc ?? ""),
      keywords: Array.isArray(entry.keywords) ? entry.keywords.map(String) : [],
    });
    seedById.set(entry.id, byId.get(entry.id));
    seedIds.add(entry.id);
  }
  // 运行期建的区接在种子上：同名的以种子为准（种子是人定的，事件是长出来的）。
  for (const def of defList) {
    if (typeof def?.id !== "string" || def.id.length === 0) continue;
    if (!byId.has(def.id)) {
      byId.set(def.id, {
        ...def,
        keywords: Array.isArray(def.keywords) ? def.keywords.map(String) : [],
      });
    }
  }
  // 移除是最后说的话：它压过种子与 areaDef。
  for (const id of removedList) byId.delete(String(id));
  // 公共性：① defaultPublic 点名的；② 种子自带 public；③ 非种子的 areaDef public。
  // ③ 必须排除种子已有的 id：否则把区写进 areas.json 定成 special 是空操作。
  const publicIds = [
    ...new Set([
      ...publics.map(String).filter((id) => byId.has(id)),
      ...[...byId.values()]
        .filter((def) => def.layer === "public" && seedIds.has(def.id))
        .map((def) => def.id),
      ...defList
        .filter((def) => def?.layer === "public" && typeof def.id === "string" && !seedIds.has(def.id) && byId.has(def.id))
        .map((def) => def.id),
    ]),
  ];
  return { byId, publicIds, seedIds, seedById, rejected };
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
