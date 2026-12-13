// recall：召回域。词法打分、区可见性、相近候选都在这里。
//
// 拥有：BM25 近似打分、rel 门槛、区可见性过滤、空查询判定、`similar/near` 候选。
// 不拥有：节点表与重放（ledger）、区表（areas）、回合记账（usage，P4 前由 index 转交）。
// 依赖：ledger 的 values、areas 的 table/of、lib 的 text/scoring、注入的 incoming 读端口。
// 契约：search({query,terms,scope,area,limit}) → {results,empty,hiddenMatches,hiddenMatchAreas,hint?,searched}；
// hiddenMatches 是「命中且被挡住」的条数（不是被挡住的存量）；hiddenMatchAreas 是那些命中所在的区。
//       similar(node,opts)、near(node)。
//
// 纯查询，不改状态。调用方负责 `requireLoaded()` 与把结果记进回合。

import { tokenize, hitCount, fieldNames, fieldWeight, BM25_K1, BM25_B } from "../lib/text.mjs";
import { fieldMap, priorOf } from "../lib/scoring.mjs";
import { flat, hiddenHintOf } from "../lib/format.mjs";
import { scopeKeyOf } from "../lib/scope.mjs";
import { isAreaNode, normalizeAreaName } from "../lib/area-table.mjs";
import { ACTIVE, ARCHIVED, SUPERSEDED } from "../lib/node-tables.mjs";
import { SEARCH_DEFAULT_LIMIT } from "../lib/limits.mjs";
import { DEFAULT_PROVENANCE } from "../lib/node-tables.mjs";
import { defaultLinkType } from "../lib/links.mjs";

export function createRecall({ ledger, areas, incoming = () => [] }) {
  // 2026-12-10（EN-8）：fieldMap 每次检索都把每个节点的四个字段重折 NFKC——一条数 MB 的 body
  // 会让每次检索都重做一次全文折叠。只折查询侧不成立：文档侧不折就召不回全角标题（与
  // lib/text 的 foldText 同口径，recall-selftest「文档侧折 NFKC」钉着）。所以选缓存：按节点对象
  // 记折叠结果，结构写/重载后整体作废——retitle/取代会改 key，缓存不能跨写复用。
  const foldedFields = new Map();
  const forgetFields = () => foldedFields.clear();
  if (typeof ledger.onAppend === "function") ledger.onAppend(forgetFields);
  if (typeof ledger.onReload === "function") ledger.onReload(forgetFields);
  const fieldsOf = (node) => {
    let fields = foldedFields.get(node);
    if (fields === undefined) {
      fields = fieldMap(node);
      foldedFields.set(node, fields);
    }
    return fields;
  };
  // limit 的兜底默认与 tools/search.mjs 的 DEFAULT_LIMIT 对齐：工具总会显式传参，
  // 这里只是留给直接调 recall 的内部调用方，两个默认值不能分家。
  function search({ query, terms = [], scope, area, limit = SEARCH_DEFAULT_LIMIT }) {
    const table = areas.table();
    // 2026-12-08（T5）：点名的区名过同一套归一（NFKC + trim），否则 `Ａ` 写得进、`A` 搜不回。
    const requested = Array.isArray(area) ? area.map((entry) => normalizeAreaName(String(entry))) : [];
    const everything = requested.includes("*");
    // 点名的区必须在区表里：拼错的区名会静默变成「没有相关记忆」，方向正好反（2026-12-02）。
    // 2026-12-09：不再有「区表读不到」的降级窗口——区就是图上的节点，图读不到时这里没有候选可判。
    const unknown = requested.filter((id) => id !== "*" && !table.byId.has(id));
    if (unknown.length > 0) {
      throw new Error(
        `未知的区：${unknown.join("、")}。可用：${[...table.byId.keys()].join(" | ") || "（还没有区定义）"}。`,
      );
    }
    // scope 先 canon 再比：尾空格、空串都按「没传」或直接拒，别让它们静默变成 0 候选（2026-12-02）。
    const scopeKey = scopeKeyOf(scope, {
      message: `scope 形状不对：${JSON.stringify(scope)}；应是 global 或 project:<名字>（不带空格）。`,
    });
    const requestedSet = new Set(requested.filter((id) => id !== "*"));
    const recallable = new Set(table.recallableIds);
    const visible = (node) => {
      // 只让还在区表里的区参与判断：悬空的区 id 当作"没有区"。
      // 不这样兜底，整模块移除后的残留块会被静默藏起来——删模块反倒让记忆消失，是最坏的反向结果。
      const list = areas.of(node).filter((id) => table.byId.has(id));
      if (list.length === 0) return true;
      if (everything) return true;
      // 显式点名：照旧只要属于其中任一区就可见，且能取到 recallable:false 的区。
      if (requestedSet.size > 0) return list.some((id) => requestedSet.has(id));
      // 默认召回（2026-12-09 模型）：所属区**全部** recallable:true 才进；混一个不可召回区就整条挡住。
      return list.every((id) => recallable.has(id));
    };
    // 区定义节点不是记忆：不参加检索、冒烟与相近候选（它们只看知识节点）。
    const live = [...ledger.values()].filter(
      (node) => node.status !== ARCHIVED && node.status !== SUPERSEDED && !isAreaNode(node),
    );
    const pool = live.filter(visible);
    // 尾注只在「默认检索」时说：传了 area 的人已经知道自己在查专项区（用户 2026-11-22 定的条件）。
    const areaRequested = requested.length > 0;
    // 空库也算检索：searched 的语义是"检索执行了"，不是"有结果"。
    // 若这里返回 false，search 工具不记召回，召回门会拦下紧接着的 memory_write——
    // 而 hint 正在叫人去写。全新安装的第一次写入就自锁（2026-11-30 实测）。
    if (live.length === 0) {
      // A4 第④步（2026-12-12）：图里只有 archived/superseded 时，说「库为空、先写第一条」会误导——
      // 空的是「可召回的活节点」，不是没有东西；分开说，并给出找回旧条目的路。
      const retired = [...ledger.values()].filter(
        (node) => !isAreaNode(node) && (node.status === ARCHIVED || node.status === SUPERSEDED),
      ).length;
      return {
        results: [],
        empty: true,
        hiddenMatches: 0,
        hiddenMatchAreas: [],
        areaRequested,
        searched: true,
        hint:
          retired > 0
            ? `记忆图里只有归档/被取代的节点（${retired} 条），没有可召回的活节点——先 memory_read 看旧条目，或用 memory_restore 放回一条；确认要新的再 memory_write。`
            : "记忆库为空。没有可召回的东西——先写第一条（memory_write），检索才有意义。",
      };
    }
    const queryTokens = tokenize([String(query ?? ""), ...terms].join(" "));
    // 分词后为空 = 这次查询里没有可检索的字词（纯标点/符号/空白），不是「没有相关记忆」：
    // 不能落到「相关度都低于 0.15」。searched 仍为 true——检索确实执行了；
    // 空池由 usage.recordRecall 忽略，不会带入 miss（2026-11-30 核实）。
    // 注意 tokenize 返回的是 Set：判空用 size，没有 length。
    if (queryTokens.size === 0) {
      return {
        results: [],
        empty: true,
        hiddenMatches: 0,
        hiddenMatchAreas: [],
        areaRequested,
        searched: true,
        hint: "查询里没有可检索的字词（标点、符号、空白都不成词）；换一个说法，或加 terms——中文按二字组切分。",
      };
    }
    // 打分面是全部活节点：被挡住的节点也要算，否则「另有 N 条」只能数与本次查询无关的存量。
    const scoped = scopeKey === undefined ? live : live.filter((node) => node.scope === scopeKey);
    if (scoped.length === 0) {
      return {
        results: [],
        empty: true,
        hiddenMatches: 0,
        hiddenMatchAreas: [],
        areaRequested,
        searched: true,
        hint: `scope=${scope} 下没有候选；去掉 scope 或换一个（全局共 ${pool.length} 条可见）。`,
      };
    }
    const docs = scoped.map((node) => {
      const fields = fieldsOf(node);
      // 加权字符长度当作文档长度：中文二词组与字近等价，字符数是够用的代理，
      // 而且它是 O(1) 的——不必为了归一化把每个节点重新分词。
      const dl = fields.key.length * 4 + fields.tags.length * 3 + fields.summary.length * 2 + fields.body.length;
      return { node, fields, dl };
    });
    const avgDl = Math.max(1, docs.reduce((sum, doc) => sum + doc.dl, 0) / Math.max(1, docs.length));
    const df = new Map();
    for (const token of queryTokens) {
      let seen = 0;
      for (const doc of docs) {
        const hit = fieldNames().some((field) => hitCount(doc.fields[field], token) > 0);
        if (hit) seen += 1;
      }
      df.set(token, seen);
    }
    const total = docs.length;
    // 2026-12-13（recall-escape）：可达上限的保守上界——tf→∞ 时 BM25 的饱和度趋近 K1+1，
    // 每个 df>0 的查询词最多能贡献 idf*(K1+1)。只用来判「0.15 根本不可达」，不参与门槛判定：
    // 拿它放宽/收紧 0.15 会把「词不够具体」与「门槛太高」混成一件，也会动到既定阈值。
    let rawMax = 0;
    for (const token of queryTokens) {
      const n = df.get(token) ?? 0;
      if (n === 0) continue;
      rawMax += Math.log(1 + (total - n + 0.5) / (n + 0.5)) * (BM25_K1 + 1);
    }
    const relMax = rawMax / (rawMax + 3);
    // 精确 key 命中：查询串就是这条记忆的标题。它不受下面的绝对门槛约束——
    // 门槛是给「弱命中」的闸，不是给「查的就是这条」的闸（2026-12-01：单条库的 idf 恒为
    // ln(4/3)，只命中标题时 rel≈0.1396，永远够不到 0.15，新装的库冒烟必然红）。
    // 2026-12-05（M-7）：查询侧 tokenize 已折 NFKC，标题等值也必须折——否则全角写法的
    // 标题匹配不上，精确 key 置顶与冒烟都失效。
    // 2026-12-10（E-10）：查询侧与节点侧统一走 exactTitleKey——两边各写一遍 trim/NFKC/小写，
    // 顺序一漂就分家。这是「展示文本等值」，不是 lib/model 的 normKey：保留分隔符（`a-b-c` 不是 `abc`）。
    const exactTitleKey = (value) => String(value ?? "").trim().normalize("NFKC").toLowerCase();
    const exactKey = exactTitleKey(query);
    const isExactKey = (node) => exactKey !== "" && exactTitleKey(node.key) === exactKey;
    const scored = [];
    // 打分为正但没过门槛的候选也留下：空结果时要能分开「只有 1 条候选」「词都没命中」
    // 与「命中但够不到门槛」，三句话的处置完全不同（2026-12-13 recall-escape）。
    const allScored = [];
    for (const doc of docs) {
      let raw = 0;
      for (const token of queryTokens) {
        let tf = 0;
        for (const field of fieldNames()) {
          tf += fieldWeight(field) * hitCount(doc.fields[field], token);
        }
        if (tf === 0) continue;
        const n = df.get(token) ?? 0;
        const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
        // BM25 的长度归一化：命中密度而不是命中总量。
        const norm = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.dl) / avgDl));
        raw += idf * norm;
      }
      if (raw <= 0) continue;
      const rel = raw / (raw + 3);
      allScored.push({ node: doc.node, rel });
      if (rel < 0.15 && !isExactKey(doc.node)) continue;
      scored.push({ node: doc.node, rel, score: rel * priorOf(doc.node) });
    }
    scored.sort((a, b) => b.score - a.score);
    // 精确 key 命中置顶：查询串就是这条记忆的标题时，先验不该把它压到后面。
    // 冒烟用它按 key 召回自己；不置顶时一次 miss 惩罚就能把 rel=0.95 的节点压到第 8。
    const exactAt = exactKey === "" ? -1 : scored.findIndex((item) => isExactKey(item.node));
    if (exactAt > 0) {
      const [exact] = scored.splice(exactAt, 1);
      scored.unshift(exact);
    }
    // 被挡住的命中：只有「这次查询确实够得着阈值」的才算——否则尾注会把整库存量报给一个无关查询。
    const visibleScored = scored.filter((item) => visible(item.node));
    // 不做配额：2026-11-21 实测，maxPerTag=2 在 11 条查询里改写了 6 条的前 5 名，
    // 「环境」「教训」两族被换成不相关条目——同族多而相关度高，本来就该一起出。
    const picked = visibleScored.slice(0, limit);
    // B 定义（用户 2026-11-22 定）：只报「本来会出现在这次结果里」的被挡命中——
    // 先把可见与不可见合成一个榜，取前 limit，再看其中几条是被挡的。
    // 弱命中（只共享一两个常用字组）挤不进这个额度，就不算「错过」。
    const board = scored.slice(0, limit);
    // 名字带 Match：这个数数的是「命中且被挡住」的，不是「被挡住的存量」。
    const hiddenMatched = board.filter((item) => !visible(item.node));
    const hiddenMatches = hiddenMatched.length;
    const hiddenMatchAreas = [
      ...new Set(hiddenMatched.flatMap((item) => areas.of(item.node).filter((id) => table.byId.has(id)))),
    ];
    const toResult = (item) => ({
      id: String(item.node.id ?? ""),
      key: String(item.node.key ?? "(无标题)"),
      kind: String(item.node.kind ?? "unclassified"),
      scope: String(item.node.scope ?? "global"),
      summary: String(item.node.summary ?? ""),
      provenance: String(item.node.provenance ?? DEFAULT_PROVENANCE),
      rel: Number(item.rel) || 0,
      uses: item.node.stats?.cite ?? 0,
      // 关联数只数知识关系：取代链是出身，不该让"关联 N"看起来像有 N 条证据。
      links: (Array.isArray(item.node.edges) ? item.node.edges : []).filter(
        (edge) => String(edge?.type ?? defaultLinkType()) !== "supersedes",
      ).length,
      // 2026-12-13（待办 §一·1）：被反证数——只数 ACTIVE 来源的 contradicts 入边。
      // links 仍是出边知识关系，语义不同，不动它；没有入边就显示「关联 0」，有才另起一词。
      refutedBy: incoming(String(item.node.id ?? "")).filter(
        (edge) => String(edge?.type ?? "") === "contradicts" && edge?.dead !== true,
      ).length,
      tested: item.node.tested === true,
      area: areas.of(item.node),
    });
    // 单条候选的逃逸分支也用它：结果字段只有一个出处，别在两处各拼一份形状。
    const results = picked.map(toResult);
    if (results.length === 0) {
      // 2026-12-10（E-11）：尾注条件（hidden>0 且没传 area）只定义在 lib/format 的 hiddenHintOf；
      // 这里拿它的返回值判分支，不另写一份 predicate。
      if (hiddenHintOf({ hiddenMatches, hiddenMatchAreas, areaRequested }) !== "") {
        return {
          results: [],
          empty: true,
          hiddenMatches,
          hiddenMatchAreas,
          areaRequested,
          searched: true,
          // 2026-12-02（L-4）：阈值保持不动（用户定：保持 0.15）。所以话术不能再暗示
          // 「加 area 就能查到」——area 只放宽可见性，不放宽相关度门槛。
          hint: `默认区里没有命中；另有 ${hiddenMatches} 条在被挡住的区（${hiddenMatchAreas.map(flat).join("、")}）。加 area 只放宽可见性，它们仍要过 0.15 阈值；换更具体的词更稳（可用：${[...table.byId.keys()].map(flat).join(" | ")}）。`,
        };
      }
      // 2026-12-08（E2）：兜底分支不再把 hiddenMatches 清零。带 area 检索时「被区挡住」
      // 与「相关度不够」是两件事——混成一句会让人误判「库里没有」，然后重写一条重复的记忆。
      if (hiddenMatches > 0) {
        return {
          results: [],
          empty: true,
          hiddenMatches,
          hiddenMatchAreas,
          areaRequested,
          searched: true,
          hint: `你点名的区里没有命中；另有 ${hiddenMatches} 条过阈值的候选被区挡住（${hiddenMatchAreas.map(flat).join("、")}）。去掉 area 或换点名那个区再查。`,
        };
      }
      // 2026-12-13（recall-escape）：空结果的话术按「为什么空」分开，别都落成「相关度都低于 0.15」——
      // 只有 1 条候选时那句是假话（无从比较），词根本没命中时更是把人往错的方向带。
      if (scoped.length === 1 && allScored.length === 1 && visible(allScored[0].node)) {
        // 只有一条候选，谁都没得比：绝对门槛在这里没有信息量，直接给出来，并标明 rel 仅供参考。
        return {
          results: [toResult(allScored[0])],
          empty: false,
          hiddenMatches,
          hiddenMatchAreas,
          areaRequested,
          searched: true,
          hint: "只有 1 条候选，无从比较；rel 不可跨 scope 比较，仅供参考。",
        };
      }
      if (allScored.length === 0) {
        // 词不在任何候选里：换说法或补 terms 才有用，与「相关度不够」不是同一件事。
        return {
          results: [],
          empty: true,
          hiddenMatches,
          hiddenMatchAreas,
          areaRequested,
          searched: true,
          hint: "没有任何候选命中这些词；换个说法或补 terms。",
        };
      }
      if (relMax < 0.15) {
        // 词在候选里，但连 tf→∞ 的保守上界都到不了 0.15：换词是唯一出路。
        return {
          results: [],
          empty: true,
          hiddenMatches,
          hiddenMatchAreas,
          areaRequested,
          searched: true,
          hint: `这次查询在候选里的可达上限是 ${relMax.toFixed(2)}（< 0.15），没有一条能到可信线；换更具体的词或补 terms 再查。`,
        };
      }
      return {
        results: [],
        empty: true,
        hiddenMatches: 0,
        hiddenMatchAreas: [],
        areaRequested,
        searched: true,
        hint: `有 ${scoped.length} 条候选，但相关度都低于 0.15；换更具体的词或加 terms（点名 area 只影响可见性，不改相关度门槛）。`,
      };
    }
    return { results, empty: false, hiddenMatches, hiddenMatchAreas, areaRequested, searched: true };
  }

  /** 一条记忆的词袋：key/tags/summary/body 都并进来，用来找"像它"的候选。 */
  function tokensOfNode(node) {
    const set = new Set();
    for (const text of [
      node.key ?? "",
      Array.isArray(node.tags) ? node.tags.join(" ") : "",
      node.summary ?? "",
      node.body ?? "",
    ]) {
      for (const token of tokenize(text)) set.add(token);
    }
    return set;
  }

  /**
   * 「像它、但还没连」的候选：共享词加稀有词加权的 Jaccard。
   * `memory_write` 与 `memory_read` 的「相近未连」共用这一份打分——两处口径若分家，
   * 写时给的候选会和 read 自己给的候选不一致，判断就没法解释。
   */
  function similar(root, options = {}) {
    const sharedFloor = Number.isFinite(Number(options.sharedFloor))
      ? Math.max(1, Number(options.sharedFloor))
      : 1;
    const exclude = options.exclude instanceof Set ? options.exclude : new Set();
    const base = tokensOfNode(root);
    const live = [...ledger.values()].filter(
      (node) =>
        node.id !== root.id &&
        node.status === ACTIVE &&
        !isAreaNode(node) &&
        !exclude.has(String(node.id)),
    );
    // 已连的排除：出边（知识关系，取代链不算）与入边都算「已经连着」。
    const linked = new Set();
    for (const edge of Array.isArray(root.edges) ? root.edges : []) {
      if (String(edge?.type ?? defaultLinkType()) !== "supersedes") linked.add(String(edge.to));
    }
    for (const edge of incoming(root.id)) linked.add(String(edge.from));
    const liveTokens = live.map((node) => ({ node, tokens: tokensOfNode(node) }));
    // 只会用到 base 里的词，先算这些词的文档频率；少见词重叠比"共识词重叠"值钱。
    const df = new Map();
    for (const token of base) {
      df.set(token, liveTokens.filter((item) => item.tokens.has(token)).length);
    }
    const scored = [];
    for (const item of liveTokens) {
      if (linked.has(String(item.node.id))) continue;
      let shared = 0;
      let rarity = 0;
      for (const token of item.tokens) {
        if (!base.has(token)) continue;
        shared += 1;
        rarity += Math.log(1 + liveTokens.length / (1 + (df.get(token) ?? 0)));
      }
      if (shared === 0 || shared < sharedFloor) continue;
      const jaccard = shared / (base.size + item.tokens.size - shared);
      scored.push({ node: item.node, shared, jaccard, score: jaccard * rarity });
    }
    scored.sort((a, b) => b.score - a.score || String(a.node.id).localeCompare(String(b.node.id)));
    return { base, liveTokens, linked, scored };
  }

  /**
   * 写完一条后顺带给的候选。只读、不建边——判断仍留在写的人手里。
   * 门槛比 suggest 高（至少两个共享词）：没人主动要的提示，宁可沉默也不要刷屏。
   */
  function near(node) {
    try {
      const { scored } = similar(node, { sharedFloor: 2 });
      return scored.slice(0, 3).map((item) => ({
        id: String(item.node.id),
        key: String(item.node.key ?? "(无标题)"),
        kind: String(item.node.kind ?? "unclassified"),
        tested: item.node.tested === true,
        // 2026-12-09：memory_read 的「相近未连」段要显示摘要；write 的渲染不动。
        summary: String(item.node.summary ?? ""),
      }));
    } catch (error) {
      // EN-26（2026-12-12）：只有「候选源不存在」才是空结果；权限/坏 JSON/ENOTDIR 等必须冒出去，
      // 空结果与读不到不能是同一句话（现场要能看出推导坏了）。
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * 加载期冒烟：从当前图里取第一条 active 节点，按它的 key 真召回一次。
   * 返回**结构化结果**（2026-12-12）：`{ status: "ok" | "skipped" | "failed", text }`——
   * status 是唯一判据，text 只是状态行文案；调用方不再匹配「失败」两个字（改文案不该改行为）。
   * 命中 → ok；空库 / key 分不出 token → skipped；未命中 → failed。放在器官里，index 不碰节点字段（静态守卫）。
   * area 必须传 ["*"]：首节点可能只属于专项区，而默认检索只查公共区——
   * 不放开就会把「节点在、但被区挡住」误报成冒烟失败（2026-11-30 实测）。
   */
  function smoke() {
    // 2026-12-05（低20）：先展开再 find——迭代器上的 .find 是 Node 22+ 的 helper，别把兼容性赌在它上面。
    const first = [...ledger.values()].find((node) => node.status === ACTIVE && !isAreaNode(node));
    if (!first) return { status: "skipped", text: "冒烟：跳过（空库）" };
    // 2026-12-02（Q-3）：key 分不出 token（全角/单字/生僻字）时检索必然空——那是「测不了」，
    // 不是「失败」。原先这会让状态行每回合常驻一条假警报，久了真异常没人看。
    if (tokenize(String(first.key ?? "")).size === 0) return { status: "skipped", text: "冒烟：跳过（key 分不出 token）" };
    const { results } = search({ query: first.key, limit: 5, area: ["*"] });
    const hit = results.some((item) => (item.node?.id ?? item.id) === first.id);
    return hit ? { status: "ok", text: "冒烟：通过" } : { status: "failed", text: `冒烟：失败（key=${first.key} 未命中）` };
  }

  return { search, similar, near, smoke };
}
