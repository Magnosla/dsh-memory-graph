// areas：分区表。区的可见性规则与缓存都住在这里。
//
// 拥有：areas.json 种子 + 运行期 areaDef/areaUndef 合成出的区表、60 秒缓存、classify。
// 不拥有：节点本身与 area 事件（节点挂哪个区是 write/area 事件的事），也不拥有重放——
//       它只读 ledger.areaState() 的只读快照。
// 依赖：node:fs（种子）、ledger 的 areaState/onAppend。
// 契约：table() / of(node) / classify(fields) / invalidate()。
// 失效：订阅 ledger.append；只有 areaDef/areaUndef 改变区表，其它事件不碰缓存。

import { readJson } from "../lib/text-io.mjs";
import { checkAreaName, composeAreaTable, pickScoredAreas } from "../lib/area-table.mjs";
import { FILE_CACHE_MS } from "../lib/limits.mjs";

export function createAreas({ seedPath, ledger, now = () => Date.now() }) {
  let cache = null;

  /**
   * 区表：种子 + 运行期 areaDef，再被 areaUndef 压过。
   * 读不到种子、或种子里有被丢弃的条目时 seedReadable=false：区表不再可信，
   * 写入侧不再硬拒区名、删区一律停用（2026-12-05 A-1：单条 layer 非法曾让 remove 误判块的归属）。
   */
  function table() {
    if (cache !== null && now() - cache.at < FILE_CACHE_MS) return cache.value;
    // 保证读的是重放完成后的状态；load 幂等，失败时按种子降级。
    ledger.load();
    const { defs, removed } = ledger.areaState();
    let seedAreas = [];
    let defaultValue = [];
    let seedReadable = false;
    try {
      const manifest = readJson(seedPath);
      // 合法 JSON、错误形状与「读不到」同待遇：否则 seedReadable 会停在 true，
      // 检索降级为全可见、写入却拿空 byId 硬拒显式区，且状态行不报警。
      if (!Array.isArray(manifest.areas)) throw new Error("areas.json 的 areas 不是数组");
      seedReadable = true;
      seedAreas = manifest.areas;
      defaultValue = (Array.isArray(manifest.defaultPublic) ? manifest.defaultPublic : []).map(String);
    } catch {
      // 读不到或形状不对：清掉半份种子，按「分区表读不到」降级。
      seedReadable = false;
      seedAreas = [];
      defaultValue = [];
    }
    const tableValue = composeAreaTable({
      seedAreas,
      defaultPublic: defaultValue,
      defs: [...defs.values()],
      removed,
    });
    // 单条种子非法与被整份读不到同待遇（A-1）：rejected 里每一条都意味着 byId 缺一个真实区名，
    // 而 remove 正是按 byId 判「块还属不属于别的区」——那会把同属它的活块误归档。
    const value = {
      ...tableValue,
      seedReadable: seedReadable && tableValue.rejected.length === 0,
      ok: tableValue.byId.size > 0,
    };
    // 图读不到时不缓存：否则图恢复后最多 60 秒看不到生长区与区定义。
    if (ledger.loaded) cache = { at: now(), value };
    return value;
  }

  function of(node) {
    return Array.isArray(node?.area) ? node.area.filter((id) => typeof id === "string") : [];
  }

  /**
   * 分拣器：显式 area 优先；其次按 scope 的项目名；最后按**公共区**关键词打分，至多取两个。
   * 自动分拣不落 special 区（special 必须点名）；关键词并列第一时不猜，留空并报告候选。
   */
  function classifyDetailed({ area, scope, key, summary, tags }) {
    const current = table();
    if (Array.isArray(area)) {
      // 显式空数组＝明确不分区：白名单校验对空数组自然通过，不退回关键词自动分拣。
      // 2026-12-08（T5）：每个名字过 NFKC+trim+长度（空名与超长照拒——种子读不到也照拒：
      // 「区名是否存在」可以降级，名字本身的形状不行）。
      const wanted = [...new Set(area.map((entry) => checkAreaName(entry, "memory_write 的 area 区名")))];
      // 种子读不到时区名无从校验：检索侧已降级为「全部可见」，写入侧硬拒就成了读写不对称。
      if (!current.seedReadable) return { areas: wanted, tie: [] };
      const bad = wanted.filter((id) => !current.byId.has(id));
      if (bad.length > 0) {
        throw new Error(
          `未知的区：${bad.join("、")}。可用：${[...current.byId.keys()].join(" | ")}。`,
        );
      }
      return { areas: wanted, tie: [] };
    }
    const project = scope.startsWith("project:") ? scope.slice("project:".length) : "";
    // 2026-12-08（E4）：只让**公共区**吃 scope 的项目名。special 区的契约是「必须点名」，
    // 但原先按 byId 判——与工程同名的 special 区会把所有 project:<名> 的自动分拣吞掉。
    if (project.length > 0 && current.publicIds.includes(project)) return { areas: [project], tie: [] };
    const hay = `${key} ${summary} ${(tags ?? []).join(" ")}`.toLowerCase();
    const scored = [];
    for (const id of [...new Set(current.publicIds)]) {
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
      if (node.status !== "active") continue;
      const held = of(node);
      if (held.some((id) => !current.byId.has(id))) dangling += 1;
    }
    return { dangling };
  }

  /** 状态行的分区告警：措辞留在 areas，index 不再判 seedReadable。 */
  function warnLine() {
    const current = table();
    if (current.seedReadable) return "";
    if (current.rejected.length > 0) {
      const ids = current.rejected.map((row) => row.id || "(空 id)").join("、");
      return `，【分区表种子 ${current.rejected.length} 条非法（${ids}）：已按降级处理，删区已停用】`;
    }
    return "，【分区表读不到：已全部可见】";
  }

  return { table, of, classify, classifyDetailed, invalidate, counts, warnLine };
}
