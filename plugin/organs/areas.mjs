// areas：区表的投影与分拣。区不是独立表，而是图上 kind=area 节点的投影。
//
// 拥有：区表投影（lib/area-table.mjs 的唯一实现在这里被调用）、60 秒缓存、classify。
// 不拥有：节点本身与 area 事件（节点挂哪个区是 write/area 事件的事）、区定义节点的写入
//       （tools/area.mjs 经 ledger 写 kind=area 节点）。
// 依赖：ledger 的 all/onAppend/onReload。
// 契约：table() / of(node) / classify(fields) / invalidate() / counts(nodes) / warnLine()。
// 失效：订阅 ledger.append；只有 areaDef/areaUndef 改变区表，其它事件不碰缓存。
//
// 2026-12-09 结构改造：删掉「areas.json 种子 ∪ areaDef − areaUndef」与降级窗口。
// 区表读不到已经不可能——它就是同一张图里的一批节点，图读不到时所有记忆工具都会 fail-closed。

import { checkAreaName, isAreaNode, pickScoredAreas, projectAreaTable } from "../lib/area-table.mjs";
import { ACTIVE } from "../lib/node-tables.mjs";
import { FILE_CACHE_MS } from "../lib/limits.mjs";

export function createAreas({ ledger, now = () => Date.now() }) {
  let cache = null;

  /**
   * 区表：扫图上 status=active 的 kind=area 节点。
   * 缓存只在图已加载时建立：图读不到时不缓存，图恢复后最多 60 秒看不到区定义。
   */
  function table() {
    if (cache !== null && now() - cache.at < FILE_CACHE_MS) return cache.value;
    ledger.load();
    const value = projectAreaTable(ledger.all());
    if (ledger.loaded) cache = { at: now(), value };
    return value;
  }

  function of(node) {
    return Array.isArray(node?.area) ? node.area.filter((id) => typeof id === "string") : [];
  }

  /**
   * 分拣器：显式 area 优先；其次按 scope 的项目名；最后按**可召回区**关键词打分，至多取两个。
   * 自动分拣不落 recallable:false 的区（不可召回区必须点名）；关键词并列第一时不猜，留空并报告候选。
   */
  function classifyDetailed({ area, scope, key, summary, tags }) {
    const current = table();
    if (Array.isArray(area)) {
      // 显式空数组＝明确不分区：白名单校验对空数组自然通过，不退回关键词自动分拣。
      // 每个名字过唯一的 checkAreaName（NFKC+trim+长度）。
      const wanted = [...new Set(area.map((entry) => checkAreaName(entry, "memory_write 的 area 区名")))];
      const bad = wanted.filter((id) => !current.byId.has(id));
      if (bad.length > 0) {
        throw new Error(
          `未知的区：${bad.join("、")}。可用：${[...current.byId.keys()].join(" | ") || "（还没有区定义，用 memory_area create 立区）"}。`,
        );
      }
      return { areas: wanted, tie: [] };
    }
    const project = scope.startsWith("project:") ? scope.slice("project:".length) : "";
    // 只让可召回区吃 scope 的项目名：不可召回区的契约是「必须点名」。
    const projectDef = project.length > 0 ? current.byId.get(project) : undefined;
    if (projectDef?.recallable === true) return { areas: [project], tie: [] };
    const hay = `${key} ${summary} ${(tags ?? []).join(" ")}`.toLowerCase();
    const scored = [];
    for (const id of current.recallableIds) {
      const def = current.byId.get(id);
      if (def === undefined) continue;
      let hits = 0;
      for (const kw of def.keywords) {
        // 单字关键词没有词边界：一个「群」字会把任何含它的条目拉进抽象代数区（2026-12-02）。
        if (kw.length < 2) continue;
        if (hay.includes(kw.toLowerCase())) hits += 1;
      }
      if (hits > 0) scored.push({ id: def.id, hits });
    }
    const picked = pickScoredAreas(scored);
    return { areas: picked.ids, tie: picked.tie };
  }

  function classify(fields) {
    return classifyDetailed(fields).areas;
  }

  function invalidate() {
    cache = null;
  }

  ledger.onAppend((event) => {
    if (event.t === "areaDef" || event.t === "areaUndef") invalidate();
  });
  // reloadFromDisk 不走 append：外进程写入的新区定义要立刻可见，否则 60 秒内显式写新区会被硬拒（L-9）。
  ledger.onReload(() => invalidate());

  /**
   * 状态行用的结构计数：悬空区（active 节点挂着已不存在的区）。
   * 放在这里，是因为判据依赖区表；index 不该再判 node.status。
   * 未分区条数不在这里（2026-11-15 移出状态行）：它说明分拣器没命中新词，不说明记忆坏了。
   */
  function counts(nodes) {
    const current = table();
    let dangling = 0;
    for (const node of nodes) {
      if (node.status !== ACTIVE || isAreaNode(node)) continue;
      const held = of(node);
      if (held.some((id) => !current.byId.has(id))) dangling += 1;
    }
    return { dangling };
  }

  /** 状态行的分区告警：投影发现重复/空 key 的区定义时说出来。措辞留在 areas。 */
  function warnLine() {
    const current = table();
    if (current.problems.length === 0) return "";
    const first = current.problems.slice(0, 2).join("；");
    return `，【区定义 ${current.problems.length} 处问题（${first}）：修 graph.json 里的 kind=area 节点】`;
  }

  return { table, of, classify, classifyDetailed, invalidate, counts, warnLine };
}
