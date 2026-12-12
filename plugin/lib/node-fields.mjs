// 盘上节点/边的字段白名单（唯一出处）：graph-check 用它拒未知字段；写入口构造的字段以这里为准。
//
// 字段来源（grep 写入口，2026-12-12）：
//   节点：domains/intake.mjs 的 write 构造（id/scope/area/kind/key/summary/body/tags/provenance/
//         weight/ts/status/tested/edges/stats/replaces/replacesKind）
//         + lib/model.mjs#normalizeNode（area/edges/scope/tested/stats 的入口归一）
//         + lib/area-table.mjs#areaNodeOf（区定义的附加字段，见 AREA_NODE_FIELDS）。
//   边：lib/links.mjs#planEdgeChange（to/type/note）+ write 里的 supersedes 边（to/type/kind）。
//
// 边界：这只是**盘上**字段集，不是「可写 API」。不在这里的字段 → graph-check 报未知字段（只报不拦写，
// 写入口行为不变，见 organs/ledger.mjs 的 validateNode 过滤）；新增字段时三处一起改：写入口、本表、断言。
// 数据表不导出裸 Set/函数：调用方自己按集合用（与 lib/node-tables.mjs 同款）。
export const NODE_FIELDS = [
  "area",
  "body",
  "edges",
  "id",
  "key",
  "kind",
  "provenance",
  "replaces",
  "replacesKind",
  "scope",
  "stats",
  "status",
  "summary",
  "tags",
  "tested",
  "ts",
  "weight",
];

/** 区定义（kind=area）的附加字段：只许出现在区节点上，普通节点带了算未知。 */
export const AREA_NODE_FIELDS = ["desc", "keywords", "recallable"];

/** edges[] 每条边的字段：关系边 to/type/note；supersedes 边 to/type/kind。 */
export const EDGE_FIELDS = ["kind", "note", "to", "type"];

// stats 容器内部（C20 余量，2026-12-12）：顶层字段钉完，stats 里塞什么仍然随便——但读路径只认
// coerceStats 的这几列（lib/model.mjs），其余键没有读者，只会安静地散在盘上。
// 依据：真实 graph.json 662 节点的 stats 键并集就是这 5 个；写入口 domains/intake.mjs、
// lib/area-table.mjs、migrate.mjs 也只写这 5 个。
export const STATS_FIELDS = ["cite", "lastCited", "miss", "tests", "touch"];

// stats.tests 每条记录：由 migrate.mjs 的 test 事件重建、intake.mjs 的 test 操作追加，
// 字段只有 ts/verdict/note。verdict 的取值域由 intake 的闸管，这里只管字段名。
export const TEST_RECORD_FIELDS = ["note", "ts", "verdict"];
