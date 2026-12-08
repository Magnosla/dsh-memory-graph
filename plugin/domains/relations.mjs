// relations：关系域。连边 / 撤边 / 未连候选 / 邻域扩展的校验与遍历都住在这里。
//
// 拥有：关系类型语义校验、扇出前先收集后落盘、死纤维判定（另一端是否 active）。
// 不拥有：节点表与写序（ledger）、相似度打分（recall.similar，由注入提供）、
//         工具 schema 与渲染（tools/relations.mjs）、落盘（ledger.append/mutate）。
// 依赖：lib/links 的类型与顺序、注入的 ledger 与 recall。
import { LINK_TYPES, LINK_ORDER, linkEndpointProblem } from "../lib/links.mjs";
import {
  EXPAND_DEPTH_DEFAULT,
  EXPAND_LIMIT_DEFAULT,
  SUGGEST_LIMIT_DEFAULT,
  SUGGEST_LIMIT_MAX,
} from "../lib/limits.mjs";

export function createRelations({ ledger, recall }) {
  /** 扇出连边：先收集、最后落一次盘（N 条边不该写 N 次整图）。 */
  async function link(args) {
    return ledger.serial(async () => {
      ledger.requireLoaded();
      const from = String(args.from ?? "").trim();
      const type = String(args.type ?? "").trim();
      // required 不是运行时保证（手册 §3⑤），逐项再校验。
      const fromNode = from.length === 0 ? undefined : ledger.get(from);
      if (fromNode === undefined) throw new Error(`from 不存在：${from || "(空)"}`);
      if (!LINK_TYPES.includes(type)) {
        throw new Error(
          `未知的关系类型：${type || "(空)"}。可用：${LINK_TYPES.join(" | ")}（supersedes 由 memory_write 自动产生，不手工连）。`,
        );
      }
      const fromProblem = linkEndpointProblem(fromNode);
      if (fromProblem !== null) {
        throw new Error(`${from} 当前不是 active（${fromProblem}）：关系只接在活结论之间。`);
      }
      if (!Array.isArray(args.targets)) {
        throw new Error(`targets 必须是字符串数组；收到 ${JSON.stringify(args.targets)}。`);
      }
      if (args.targets.some((x) => typeof x !== "string")) {
        throw new Error("targets 里每一项都必须是字符串 id。");
      }
      const list = args.targets.map((x) => x.trim());
      if (list.length === 0) throw new Error("targets 至少给一个 id（只连一条也传数组）。");
      const note = String(args.note ?? "").trim();
      const linked = [];
      const noted = [];
      const existed = [];
      const rejected = [];
      const ops = [];
      for (const to of [...new Set(list)]) {
        // 统一走 ledger.get：压实后的归档块不是"不存在"，要说清是被归档了。
        const target = to.length === 0 ? undefined : ledger.get(to);
        if (target === undefined) {
          rejected.push({ id: to || "(空)", reason: "不存在" });
          continue;
        }
        if (to === from) {
          rejected.push({ id: to, reason: "不能连自己" });
          continue;
        }
        // 关系只接在活结论之间：连到已归档＝立刻死纤维；连到被取代＝连了个过时的结论。
        // 判据只有一份（lib/links.mjs）：器官提交层（含 STALE 重放）跑的是同一个函数。
        const targetProblem = linkEndpointProblem(target);
        if (targetProblem !== null) {
          rejected.push({ id: to, reason: targetProblem });
          continue;
        }
        const source = fromNode;
        const existing = (Array.isArray(source.edges) ? source.edges : []).find(
          (edge) => edge?.to === to && edge?.type === type,
        );
        if (existing !== undefined) {
          if (note.length > 0 && !existing.note) {
            ops.push({ t: "link", from, to, type, note });
            noted.push(to);
          } else {
            existed.push(to);
          }
          continue;
        }
        // 新建边必须写理由：关系会跟着每次 expand 被读到，没理由的边等于噪声。
        // 只对新建边要求——已存在的边重连不必再写（幂等），旧边可以后补说明。
        if (note.length === 0) {
          rejected.push({ id: to, reason: "新建边必须写 note：一句话说明凭什么连（证据、推理或出处）" });
          continue;
        }
        const event = { t: "link", from, to, type };
        if (note.length > 0) event.note = note;
        ops.push(event);
        linked.push(to);
      }
      if (ops.length > 0) await ledger.mutate(ops);
      const status =
        linked.length > 0 ? "linked" : noted.length > 0 ? "noted" : existed.length > 0 ? "exists" : "none";
      return { status, from, type, linked, noted, existed, rejected };
    });
  }

  /** 发现机制：没有它，边只会在"我恰好想起两个 id 有关系"时才长出来。 */
  async function suggest(args) {
    return ledger.serial(async () => {
      ledger.requireLoaded();
      const id = String(args.id ?? "").trim();
      // 2026-12-08（T4）：空 id 是缺参，别报成「没有这个 id」把人引去查库。
      if (id === "") throw new Error("memory_suggest 需要 id：先用 memory_search 取准确 id。");
      const root = ledger.live(id);
      if (root === undefined) {
        throw new Error(`没有这个 id：${id}`);
      }
      if (root.status !== "active") {
        throw new Error(`${id} 当前是 ${root.status}：候选只给活结论找（维护模式下先 memory_restore，或重写）。`);
      }
      // 2026-12-05（低13）：与 memory_expand 同口径——非整数/越界硬拒，不夹取回落。
      // 夹取会让 memory_suggest(limit: 0) 静默变成 1，用户以为参数生效了。
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > SUGGEST_LIMIT_MAX)) {
        throw new Error(`memory_suggest 的 limit 必须是 1..${SUGGEST_LIMIT_MAX} 的整数；收到 ${JSON.stringify(args.limit)}。`);
      }
      const limit = args.limit === undefined ? SUGGEST_LIMIT_DEFAULT : args.limit;
      const { liveTokens, linked, scored } = recall.similar(root);
      const suggestions = scored.slice(0, limit).map((item) => ({
        id: String(item.node.id),
        key: String(item.node.key ?? "(无标题)"),
        kind: String(item.node.kind ?? "unclassified"),
        summary: String(item.node.summary ?? ""),
        score: Math.round(Number(item.score) * 1000) / 1000,
      }));
      return {
        node: { id: String(root.id), key: String(root.key ?? "") },
        scanned: liveTokens.length,
        linkedCount: linked.size,
        suggestions,
      };
    });
  }

  async function unlink(args) {
    return ledger.serial(async () => {
      ledger.requireLoaded();
      const from = String(args.from ?? "").trim();
      const to = String(args.to ?? "").trim();
      const type = String(args.type ?? "").trim();
      if (!ledger.has(from)) {
        throw new Error(`from 不存在：${from || "(空)"}`);
      }
      if (!LINK_TYPES.includes(type)) {
        throw new Error(`未知的关系类型：${type || "(空)"}。可用：${LINK_TYPES.join(" | ")}。`);
      }
      const source = ledger.live(from);
      const has = (Array.isArray(source.edges) ? source.edges : []).some(
        (edge) => edge?.to === to && edge?.type === type,
      );
      if (!has) return { removed: false, from, to, type };
      await ledger.append({ t: "unlink", from, to, type });
      return { removed: true, from, to, type };
    });
  }

  async function expand(args) {
    return ledger.serial(async () => {
      ledger.requireLoaded();
      const id = String(args.id ?? "").trim();
      const root = ledger.get(id);
      if (root === undefined) throw new Error(`没有这个 id：${id || "(空)"}`);
      // 工具层（tools/relations.mjs）已经硬拒非整数/越界；域层信任适配器，不再夹取。
      // 夹取会把 depth:0 / limit:0 静默变成 1，调用方以为参数生效了（2026-12-05 收口）。
      const depth = args.depth === undefined ? EXPAND_DEPTH_DEFAULT : args.depth;
      const limit = args.limit === undefined ? EXPAND_LIMIT_DEFAULT : args.limit;
      // 2026-12-03（M198）：types 的数组形状在 tools/relations.mjs 适配器已校验；这里不再重复。
      // 2026-12-07：空数组没有合理用法（「只要这些」的口径下它是「什么都不要」），报错而不是当全选。
      if (Array.isArray(args.types) && args.types.length === 0) {
        throw new Error("memory_expand 的 types 为空数组；要全部类型就别传 types。");
      }
      // 成员是否合法仍在这里查（适配器不认 LINK_TYPES）。
      const unknownTypes = Array.isArray(args.types)
        ? args.types.map(String).filter((x) => !LINK_TYPES.includes(x))
        : [];
      if (unknownTypes.length > 0) {
        throw new Error(
          `memory_expand 的 types 有未知类型：${unknownTypes.join("、")}。可用：${LINK_TYPES.join(" | ")}。`,
        );
      }
      const only = Array.isArray(args.types) && args.types.length > 0 ? new Set(args.types.map(String)) : null;
      // 死纤维默认不走：另一端已经归档，它还能"提供证据"是假的。
      const includeDead = args.includeDead === true;
      const seen = new Set([id]);
      const hiddenSeen = new Set();
      const deadSeen = new Set();
      const rows = [];
      let hidden = 0;
      // 死纤维默认不走、也不提示（2026-12-07 用户判定：提示它等于让归档/被取代失去意义）。
      // deadHidden 仍计数，留给测试与 includeDead 路径；默认渲染里不出现。
      let deadHidden = 0;
      let frontier = [id];
      for (let hop = 1; hop <= depth; hop += 1) {
        const next = [];
        // E-3（2026-12-05）：邻居先跨来源汇总再排序——原先每个来源各自排序后直接拼接，
        // depth=2 的行序取决于 frontier 的遍历顺序，不是链接类型的全局序。
        const steps = [];
        for (const from of frontier) {
          // 起点的每一层都走 ledger.get：压实之后，邻域里的归档块也要能当节点走。
          const node = ledger.get(from);
          if (node === undefined) continue;
          for (const edge of Array.isArray(node.edges) ? node.edges : []) {
            const type = String(edge?.type ?? "related_to");
            // 取代链不进遍历：它是出身，不是邻域。被取代节点不在召回池（domains/recall.mjs:33
            // 只放 active），从它出发是罕见路径；要看继任用 memory_read 的 replacedBy。
            // 审计曾把「双向不可见」列为缺陷——这是取舍，别再改回遍历。
            if (type === "supersedes") continue;
            if (only !== null && !only.has(type)) continue;
            const other = String(edge.to);
            const dead = ledger.get(other)?.status !== "active";
            if (dead && !includeDead) {
              if (!deadSeen.has(other)) {
                deadSeen.add(other);
                deadHidden += 1;
              }
              continue;
            }
            steps.push({ dir: "out", other, type, note: String(edge.note ?? ""), dead, from });
          }
          for (const edge of ledger.incoming(from)) {
            if (only !== null && !only.has(edge.type)) continue;
            if (edge.dead && !includeDead) {
              if (!deadSeen.has(edge.from)) {
                deadSeen.add(edge.from);
                deadHidden += 1;
              }
              continue;
            }
            steps.push({ dir: "in", other: edge.from, type: edge.type, note: edge.note, dead: edge.dead, from });
          }
        }
        steps.sort(
          (a, b) => (LINK_ORDER[a.type] ?? 9) - (LINK_ORDER[b.type] ?? 9) || a.other.localeCompare(b.other),
        );
        for (const step of steps) {
          if (seen.has(step.other) || ledger.get(step.other) === undefined) continue;
          if (rows.length >= limit) {
            // 到上限就只计数、不再并入：剩下的已经算"看得见但没给"。
            // 同一节点可能从多条路径到达，按 id 去重，别把"另有 N 条"数大。
            if (!hiddenSeen.has(step.other)) {
              hiddenSeen.add(step.other);
              hidden += 1;
            }
            continue;
          }
          seen.add(step.other);
          const other = ledger.get(step.other);
          rows.push({
            id: String(other.id),
            key: String(other.key ?? "(无标题)"),
            kind: String(other.kind ?? "unclassified"),
            status: String(other.status ?? "active"),
            summary: String(other.summary ?? ""),
            hop,
            dir: step.dir,
            via: String(step.from),
            type: step.type,
            note: step.note,
            dead: step.dead === true,
          });
          if (hop < depth) next.push(other.id);
        }
        frontier = next;
      }
      return {
        node: { id: String(root.id), key: String(root.key ?? "") },
        depth,
        limit,
        filtered: only !== null,
        nodes: rows,
        // 2026-12-03（R-2）：字段改名如实——这里只数「因上限没展开的直接邻居」，
        // 它们的子树既没返回也没计数；所以不再叫 hiddenByLimit（那个名字像在数全部藏起来的）。
        hiddenNeighbors: hidden,
        deadHidden,
        truncated: hidden > 0,
      };
    });
  }

  return { link, suggest, unlink, expand };
}
