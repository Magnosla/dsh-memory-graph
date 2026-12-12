// intake：写入受理域。校验一次写入请求，构造节点与事件，交给 ledger 落盘。
//
// 拥有：kind/key/summary/weight/supersedes 的校验、同 key 冲突判定、节点构造、write/test 事件。
// 不拥有：节点表与写序（ledger）、区表（areas）、落盘计数（usage）、相近候选（recall，由流程组合）。
// 依赖：ledger 的 byKeyOf/live/append、areas 的 classify、lib/model 的 normKey。
// 契约：apply(args) → {status:"created", id, key, scope, node} | {status:"duplicate", existing}；
//       test(args) → {status:"tested", id, key, verdict, note, tested}。
//
// 写入是唯一会改图的域；校验失败一律抛错，不返回半成品。

import { randomUUID } from "node:crypto";
import { normKey } from "../lib/model.mjs";
import { assertBody, assertKeyShape, assertOneLine } from "../lib/field-rules.mjs";

import { ACTIVE, ARCHIVED, DEFAULT_PROVENANCE, DEFAULT_REVISION, isNodeKind, isRevision, isVerdict, nodeKinds, PROVENANCES, SUPERSEDED } from "../lib/node-tables.mjs";
import { SUMMARY_MAX } from "../lib/limits.mjs";
import { scopeKeyOf } from "../lib/scope.mjs";
import { createRetryGate } from "../lib/retry-gate.mjs";

export function createIntake({ ledger, areas, now = () => new Date().toISOString() }) {
  // 改名（key 不同）的二次确认：首拒并记时间，5 分钟内同参数重发才放行（A-1）。
  const renameGate = createRetryGate();
  async function apply(args) {
    if (!isNodeKind(args.kind)) {
      throw new Error(
        `memory_write 需要 kind，取值为 ${nodeKinds().join(" | ")}；收到 ${JSON.stringify(args.kind)}。`,
      );
    }
    if (typeof args.key !== "string" || args.key.trim().length === 0) {
      throw new Error("memory_write 需要非空的 key。");
    }
    if (typeof args.summary !== "string" || args.summary.trim().length === 0) {
      throw new Error("memory_write 需要非空的 summary。");
    }
    if (args.provenance !== undefined && !PROVENANCES.includes(args.provenance)) {
      throw new Error(
        `memory_write 的 provenance 必须是 ${PROVENANCES.join(" | ")}；收到 ${JSON.stringify(args.provenance)}。可选；不想用就整个省略，不要传 null。`,
      );
    }
    const scope = scopeKeyOf(args.scope, {
      defaultGlobal: true,
      message: `memory_write 的 scope 只能是 global 或 project:<名>；收到 ${JSON.stringify(args.scope)}。项目内容用 project:<项目名>。`,
    });
    const key = String(args.key).trim();
    // 2026-12-08（T3 写入侧）：key 不许含控制字符——换行能伪造结果行，NUL 能撕裂索引行。
    // 判据在 lib/model.mjs（graph-check 用的是同一份）。2026-12-10（变异查因 M36/M50）：
    // 这里原来自带一份「[...key].length > KEY_MAX」的长度检查，与 model.keyShapeProblems 的
    // 超长判据是同一决定的第二份实现（先被 assertKeyShape 拒，永远走不到）——删掉，只留共享判据。
    assertKeyShape(key);
    if ([...String(args.summary).trim()].length > SUMMARY_MAX) {
      throw new Error(`memory_write 的 summary 不能超过 ${SUMMARY_MAX} 字（只放一句话摘要，细节进 body）。`);
    }
    // body 只写散文：原始 JSON / 工具输出里的字段名会污染词法检索，让无关节点互相命中。
    // 判据是「能解析成 JSON」，不是「以 [ 或 { 开头」——`[2026-12-01] 读完…` 是合法散文（2026-12-02 修）。
    if (typeof args.body === "string" && looksLikeJson(args.body)) {
      throw new Error(
        "memory_write 的 body 只写散文：不要粘原始 JSON 或工具输出。结构化数据存成文件，body 里写路径与一句摘要。",
      );
    }
    // 2026-12-10（EN-8）：body 是整段散文，但也要有域（上限见 lib/limits.mjs 的 BODY_MAX）。
    // 判据与 graph-check 共用 lib/field-rules.mjs 的一份；换行是正文的一部分，不按控制字符拒。
    const body = args.body === undefined ? "" : String(args.body);
    assertBody(body);
    // 归一化后为空（纯空白/标点）的 key 会占住 byKey 的空槽，让查重与去重一起失真。
    if (normKey(key).length === 0) {
      throw new Error("memory_write 的 key 不能只由空白或标点组成。");
    }
    let weight = 0.5;
    if (args.weight !== undefined) {
      if (
        typeof args.weight !== "number" ||
        !Number.isFinite(args.weight) ||
        args.weight < 0 ||
        args.weight > 1
      ) {
        throw new Error(
          `memory_write 的 weight 必须是 0–1 之间的数；收到 ${JSON.stringify(args.weight)}。可选；不想用就整个省略，不要传 null。`,
        );
      }
      weight = args.weight;
    }
    const revision = args.revision;
    if (revision !== undefined && !isRevision(revision)) {
      throw new Error(`memory_write 的 revision 只能是 compact | keep；收到 ${JSON.stringify(revision)}。可选；不想用就整个省略，不要传 null。`);
    }
    if (revision !== undefined && args.supersedes === undefined) {
      throw new Error("revision 只能和 supersedes 一起用：它描述的是这一版如何取代旧版。");
    }
    const existing = ledger.byKeyOf(scope, key);
    // 只有活着的同 key 节点才算冲突：已归档的 key 必须能重新写。
    // 旧写法把调用方推向 supersedes 一个 archived 节点，等于把"归档"改写成"被取代"
    // （被取代的不能还原），而且压实后该 id 根本不在主日志里，只会留一条坏指针。
    const activeId = existing?.status === ACTIVE ? existing.id : undefined;
    const supersedes = args.supersedes;
    const revisionKind = supersedes === undefined ? undefined : revision ?? DEFAULT_REVISION;
    if (activeId !== undefined && supersedes !== activeId) {
      return {
        status: "duplicate",
        existing: {
          id: activeId,
          key: existing?.key ?? key,
          summary: existing?.summary ?? "",
        },
      };
    }
    let renamedFrom;
    if (supersedes !== undefined) {
      const target = ledger.live(supersedes);
      if (target === undefined) {
        throw new Error(
          `supersedes 指向的 id 不存在：${String(supersedes)}。先用 memory_search 取准确 id；指向空处的取代链不是出身，是坏指针。`,
        );
      }
      if (target.status !== ACTIVE) {
        throw new Error(
          `supersedes 只能指向 active 的节点：${supersedes} 当前是 ${target.status}。` +
            (target.status === SUPERSEDED
              ? "它已经被新版本取代；要改就接当前活着的那一版。"
              : "已归档的块不在召回池里；直接写同 key 的新条目即可，不用 supersedes。"),
        );
      }
      if (target.scope !== scope) {
        throw new Error(
          `supersedes 指向的 ${supersedes} 属于 scope=${target.scope}，与本次 scope=${scope} 不同。` +
            `跨作用域覆盖会误伤别的项目——要替换它，用它的 scope 重写。`,
        );
      } else if (normKey(target.key) !== normKey(key)) {
        // 2026-12-02（A-1）：key 不同＝改名，不是同 key 覆写。首拒并说清后果；5 分钟内同参数
        // 再发一次才放行——一次批量写里改旧 key + 写取代边，旧节点不会永久留在召回池。
        if (!renameGate.confirmed(`${supersedes}\u0000${normKey(key)}`)) {
          throw new Error(
            `改名被拦了一次（key 不同＝改名，不是同 key 覆写；直接放开会让旧 key 悄无声息地退出召回，之后靠旧词再也查不到它——内容不丢，memory_read 按 id 仍能读）：` +
              `确认要换 key，就把这条原样再发一次，5 分钟内有效。只改内容请保持 key 不变；不确定就先问用户。`,
          );
        }
        if (ledger.byKeyOf(scope, key) !== undefined) {
          throw new Error(`新 key「${key}」上已有活节点：改名会撞出同 key 双 active，先处理那一条再改名。`);
        }
        renamedFrom = target;
      }
    }
    const ts = now();
    // 32 位 id 会撞：同毫秒同 key 的两条 write 会生成同一个 id，重放时新版本把自己标成被取代。
    // uuid 没有这个可能，也不依赖 (scope,key,ts) 的确定性。
    const id = `m_${randomUUID()}`;
    const classified = areas.classifyDetailed({
      area: args.area,
      scope,
      key,
      summary: String(args.summary),
      tags: args.tags ?? [],
    });
    const areaList = classified.areas;
    const warnings =
      classified.tie.length > 0
        ? [`区可能是 ${classified.tie.join(" / ")} 之一，未自动分区；请显式给 area`]
        : [];
    const node = {
      id,
      scope,
      area: areaList,
      kind: args.kind,
      key,
      summary: String(args.summary).trim(),
      body,
      tags: args.tags ?? [],
      provenance: args.provenance ?? DEFAULT_PROVENANCE,
      weight,
      ts,
      status: ACTIVE,
      ...(args.kind === "lesson" ? { tested: false } : {}),
      edges: supersedes === undefined ? [] : [{ to: supersedes, type: "supersedes", kind: revisionKind }],
      stats: { cite: 0, miss: 0, touch: 0, lastCited: ts, tests: [] },
      // 替换关系写进同一条 write 事件：重放时一次到位，不会出现"旧的没了、新的没有"的中间态。
      ...(supersedes === undefined ? {} : { replaces: supersedes, replacesKind: revisionKind }),
    };
    if (renamedFrom === undefined) {
      await ledger.append({ t: "write", ts, node });
    } else {
      // 改名与取代同一条批量：先改旧节点的 key，再写新节点（取代边指向旧 id）。
      // 中间态不会落盘——两件事要么都成，要么都不成。
      await ledger.mutate([
        { t: "retitle", ts, id: String(renamedFrom.id), key },
        { t: "write", ts, node },
      ]);
    }
    // 默认召回要求「所属区全部 recallable:true」：只要挂了不可召回区，整条默认就搜不到。
    // 写入路径必须自己说出来，不能等人去翻区表（2026-12-09 投影模型）。
    const table = areas.table();
    const hiddenByDefault = areaList.some((areaId) => !table.recallableIds.includes(areaId));
    // 2026-12-05（M-8）：分拣警告必须随返回值出去——工具侧早就在渲染 value.warnings，
    // 但这里没带，等于「算出来了却永远不显示」。
    return { status: "created", id, key, scope, node, area: areaList, hiddenByDefault, warnings };
  }

  async function test(args) {
    // 2026-12-09（TL-5）：与 tools/read.mjs 的 E-2 同口径——缺参报缺参，别把「没给 id」说成「库里没有」，
    // 否则调用方会去检索一个根本没写出来的 id。非字符串也不再被 String() 折成 "undefined"。
    if (args.id !== undefined && typeof args.id !== "string") {
      throw new Error(`memory_test 的 id 必须是字符串；收到 ${JSON.stringify(args.id)}。`);
    }
    const id = String(args.id ?? "").trim();
    if (id === "") throw new Error("memory_test 需要 id：先用 memory_search 取准确 id。");
    const node = ledger.live(id);
    if (node === undefined) {
      throw new Error(`memory_test 找不到 id=${id}。先用 memory_search 取准确 id。`);
    }
    if (node.kind !== "lesson") {
      throw new Error(`memory_test 只检验 lesson；${id} 的 kind 是 ${node.kind ?? "缺"}。`);
    }
    if (node.status === ARCHIVED || node.status === SUPERSEDED) {
      throw new Error(`${id} 已经是 ${node.status}，不再检验。`);
    }
    const verdict = String(args.verdict ?? "");
    if (!isVerdict(verdict)) {
      throw new Error(`verdict 只能是 held / broken / merged / retired，收到 ${JSON.stringify(args.verdict)}。`);
    }
    const note = String(args.note ?? "").trim();
    if (note.length === 0) {
      throw new Error("memory_test 需要 note：写你拿什么去反驳它。没有反例的检验不算检验。");
    }
    // 2026-12-12（A13）：note 是一行字段——控制字符（换行/制表/NUL）走统一 assertOneLine，不落盘。
    assertOneLine(args.note ?? "", "memory_test 的 note");
    const ts = now();
    await ledger.append({ t: "test", ts, id, verdict, note });
    return { status: "tested", id, key: String(node.key ?? ""), verdict, note, tested: verdict === "held" || verdict === "broken" };
  }

  async function retitle(args) {
    // 与 memory_test 同口径：缺参报缺参（下面的「需要 id」），非字符串不再被 String() 折成 "undefined" 去查。
    if (args.id !== undefined && typeof args.id !== "string") {
      throw new Error(`memory_retitle 的 id 必须是字符串；收到 ${JSON.stringify(args.id)}。`);
    }
    const id = String(args.id ?? "").trim();
    const key = String(args.key ?? "").trim();
    assertKeyShape(key);
    if (id.length === 0) throw new Error("memory_retitle 需要 id。");
    if (key.length === 0) throw new Error("memory_retitle 需要非空的 key。");
    const node = ledger.live(id);
    if (node === undefined) throw new Error(`memory_retitle 找不到 id=${id}。先用 memory_search 取准确 id。`);
    // status 守卫只在器官层（applyOperation 的 retitle 分支）：两层各查一次时，改坏任一层都测不出来，
    // 因为另一层还兜着。域层这里只做「找得到就往下走」，不重复判 status。
    const from = String(node.key ?? "");
    await ledger.append({ t: "retitle", ts: now(), id, key });
    return { status: "retitled", id, from, to: key };
  }

  return { apply, test, retitle };
}

/**
 * body 是否像「原始数据」：单个 JSON、JSONL、多对象，或 ```json 围栏里的任一种。
 * 2026-12-02（W-2）：原先只挡「单个能 parse 的 JSON」，JSONL 与围栏全放行——而 JSONL 恰是本插件
 * 自己的存储形态。判据是手段（能不能 parse），目标是「字段名不进词法检索」。
 */
function looksLikeJson(text) {
  const raw = String(text ?? "").trim();
  if (raw === "") return false;
  const unfenced = raw
    .replace(/^```[A-Za-z0-9_-]*\s*\r?\n?/, "")
    .replace(/\r?\n?```\s*$/, "")
    .trim();
  const lines = unfenced.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) return false;
  // 2026-12-05（C-2）：先整段 parse——美化过的单个对象（`{\n "a":1\n}`）逐行 parse 会失败，
  // 原先被当成「不是 JSON」放行。整段不是 JSON 才按行试 JSONL。
  try {
    JSON.parse(unfenced);
    return true;
  } catch {
    // 继续按行试。
  }
  for (const line of lines) {
    try {
      JSON.parse(line.trim());
    } catch {
      return false;
    }
  }
  return true;
}
