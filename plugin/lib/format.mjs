// 渲染：把工具返回值变成给人看的文本。纯函数，无 IO。
// 从 index.js 抽出来（2026-11-08）：渲染改动最频繁，单独成文件后改它不必读 2000 行。
import { ACTIVE, DEFAULT_PROVENANCE, isCompactRevision, isInferredProvenance, isRevision } from "./node-tables.mjs";
import { defaultLinkType } from "./links.mjs";

/** 折叠所有空白（2026-12-04 审计）：key/summary/note 里的换行能伪造一条结果行。
 *  2026-12-08（T3）：导出给 write / relations 的适配层共用——三处各写一遍正则会漂。 */
export const flat = (value) => String(value ?? "").replace(/\s+/g, " ");

/**
 * 被挡命中的尾注：条件与文案的唯一入口（2026-12-10 E-11）。
 * 用户 2026-11-22 定的条件：只有 hidden>0 且「本次没传 area」时才提示。
 * 返回不带外层括号/换行的正文，空串＝不说话；recall 的空结果分支也调它判同一条件——
 * 两边各写一份，改一边忘了另一边是这类复制最常见的坏法。
 */
export function hiddenHintOf(value) {
  const show =
    value.hiddenMatches > 0 && value.areaRequested !== true;
  if (!show) return "";
  const hiddenNames = Array.isArray(value.hiddenMatchAreas) && value.hiddenMatchAreas.length > 0 ? value.hiddenMatchAreas.join("、") : "没查的专项区";
  return `另有 ${value.hiddenMatches} 条在被挡住的区：${hiddenNames}；需要时给 area 参数，或 area:["*"] 查全部。`;
}

export function formatResults(value) {
  const results = value.results ?? [];
  if (value.empty === true) {
    return flat(value.hint ?? "记忆库为空：没有任何节点。先写第一条（memory_write），再谈检索。");
  }
  if (results.length === 0) {
    return "没有命中。改用 terms 展开同义词或别名再试；仍然没有，就说明这条记忆还不存在——需要的话直接 memory_write。";
  }
  const lines = results.map((item, index) => {
    // 2026-12-02（Q-2）：渲染层零清洗——key/summary 里的换行能伪造一条结果行（下游没有解析器，
    // 但观感面一样会被骗）。折叠所有空白，别让内容自己造行。
    const key = flat(item.key);
    const summary = flat(item.summary);
    const bits = [`${index + 1}. [${flat(item.kind)}] ${key}`, `   ${summary}`];
    const flag = isInferredProvenance(item.provenance) ? " 〔推断·未核实〕" : "";
    const testFlag = item.kind === "lesson" ? (item.tested === true ? " 〔已检验〕" : " 〔未经检验〕") : "";
    const areaFlag = Array.isArray(item.area) && item.area.length > 0 ? ` ${item.area.map((id) => `#${flat(id)}`).join("")}` : "";
    // 关联数只是"值得展开"的提示：没有它，图里连了什么永远看不见。
    const linkFlag = item.links > 0 ? ` 关联${item.links}` : "";
    // 2026-12-13：入边反证要在搜索结果里可见（否则只命中的一侧显示「关联 0」）。
    const refutedFlag = item.refutedBy > 0 ? ` 被反证${item.refutedBy}` : "";
    bits.push(
      `   id=${flat(item.id)} scope=${flat(item.scope)} rel=${Number(item.rel ?? 0).toFixed(2)} 引用${flat(item.uses ?? 0)}次${linkFlag}${refutedFlag}${flag}${testFlag}${areaFlag}`,
    );
    return bits.join("\n");
  });
  // 2026-12-10（E-11）：尾注条件/文案只从 hiddenHintOf 来（recall 用同一个函数判空结果分支）。
  const hiddenHint = hiddenHintOf(value);
  const hiddenNote = hiddenHint === "" ? "" : `\n\n（${hiddenHint}）`;
  // 2026-12-13（recall-escape）：非空结果也可能带 hint（只有 1 条候选时就是这么回来的）。
  // 与 hiddenNote 并列追加在末尾，空 hint 不追加；结果行格式与字段都不动。
  const valueHint = flat(value.hint ?? "");
  const hintNote = valueHint === "" ? "" : `\n\n（${valueHint}）`;
  return `命中 ${results.length} 条：\n${lines.join("\n")}${hiddenNote}${hintNote}`;
}

export function formatNode(node, incoming = [], out = null, chainInfo = {}, legacyReplacedBy = "") {
  const chainData =
    typeof chainInfo === "string"
      ? { supersedesTo: chainInfo, supersedesKind: "", replacedBy: legacyReplacedBy, replacedByKind: "" }
      : { supersedesTo: "", supersedesKind: "", replacedBy: "", replacedByKind: "", ...chainInfo };
  const { supersedesTo, supersedesKind, replacedBy, replacedByKind } = chainData;
  if (node == null) return "没有这个 id。";
  const testMark =
    node.kind === "lesson" ? (node.tested === true ? " tested=yes" : " tested=no（未经检验）") : "";
  // 出口一律字符串：旧节点可能缺 id/scope/provenance/status/summary，直接插模板会显示 undefined。
  // 2026-12-05（C-10）：这些字段也过 flat——换行能伪造一行状态。
  const provenance = flat(node.provenance ?? DEFAULT_PROVENANCE);
  const status = flat(node.status ?? ACTIVE);
  const id = flat(node.id ?? "");
  const scope = flat(node.scope ?? "global");
  const summary = flat(node.summary ?? "(无摘要)");
  const head = `[${flat(node.kind ?? "unclassified")}] ${flat(node.key ?? "(无标题)")}  (id=${id} scope=${scope} provenance=${provenance} status=${status}${testMark})`;
  const body = node.body ? `\n\n${node.body}` : "";
  const tagList = Array.isArray(node.tags) ? node.tags : [];
  const tags = tagList.length > 0 ? `\n标签: ${tagList.map(flat).join(", ")}` : "";
  // 出边优先用调用方算好的版本（带活性）；没有就退回节点自带的，至少不崩。
  const outs =
    out !== null
      ? out
      : (Array.isArray(node.edges) ? node.edges : [])
          // 取代链是出身，不是知识关系；回退路径也必须和正常路径一样摘掉它。
          .filter((edge) => String(edge?.type ?? defaultLinkType()) !== "supersedes")
          .map((edge) => ({
            to: String(edge?.to ?? ""),
            type: String(edge?.type ?? defaultLinkType()),
            note: String(edge?.note ?? ""),
            dead: false,
          }));
  const mark = (edge) => (edge.dead ? "(断) " : "");
  // 邻居标题与 id 一起给：标题用来判断"要不要走"，id 用来再调 memory_link / expand。
  const showKey = (value) => (value ? `「${flat(value)}」` : "");
  const edges =
    outs.length > 0
      ? `\n出边: ${outs.map((e) => `${mark(e)}${e.type}→${showKey(e.toKey)}${flat(e.to)}${e.note ? `（${flat(e.note)}）` : ""}`).join(" · ")}`
      : "";
  // 入边要扫全图才有，所以由调用方算好传进来；没有入边就不渲染这一行。
  const back =
    incoming.length > 0
      ? `\n入边: ${incoming.map((e) => `${mark(e)}${showKey(e.key)}${flat(e.from)}→${e.type}${e.note ? `（${flat(e.note)}）` : ""}`).join(" · ")}`
      : "";
  // 取代链单独一行：它记的是出身（谁取代了谁），不是知识关系，不该混进出边/入边。
  const kindLabel = (kind) => (isCompactRevision(kind) ? "（压实）" : isRevision(kind) ? "（保留）" : "");
  const chain = [
    supersedesTo ? `取代→${supersedesTo}${flat(kindLabel(supersedesKind))}` : "",
    replacedBy ? `被 ${replacedBy} 取代${flat(kindLabel(replacedByKind))}` : "",
  ]
    .filter((part) => part.length > 0)
    .join(" · ");
  const chainLine = chain.length > 0 ? `\n取代链: ${chain}` : "";
  return `${head}\n${summary}${tags}${edges}${back}${chainLine}${body}`;
}

export function formatExpand(value) {
  if (value.node == null) return "没有这个 id。";
  const rows = Array.isArray(value.nodes) ? value.nodes : [];
  // 失效边默认完全静默——提示它等于让归档/被取代失去意义（用户判定）。
  // 默认视角下「归档＝没有别的关联」：这不是信息丢失，是归档的定义。
  // deadHidden 仍由域层计数；要看得显式给 includeDead:true（那时每行标「失效边」）。
  if (rows.length === 0) {
    return `${flat(value.node.key) || value.node.id} 没有可展开的关联（depth=${value.depth}${flat(value.filtered ? "，已按 types 过滤" : "")}）。`;
  }
  const lines = rows.map((item, index) => {
    const note = item.note ? `（${flat(item.note)}）` : "";
    const path =
      item.dir === "in"
        ? `${flat(item.id)} --${flat(item.type)}--> ${flat(item.via)}`
        : `${flat(item.via)} --${flat(item.type)}--> ${flat(item.id)}`;
    return `${index + 1}. [${item.kind}] ${flat(item.key)}  (id=${flat(item.id)} status=${flat(String(item.status ?? ACTIVE))}${item.dead ? " 失效边" : ""} hop=${item.hop})\n   ${flat(item.summary)}\n   路径: ${path}${note}`;
  });
  const cut =
    value.truncated === true
      ? `\n\n（已到上限 ${value.limit} 条，另有 ${value.hiddenNeighbors} 个邻居没展开（它们的子树也没计入）；调大 limit 或收窄 types。）`
      : "";
  return `从 ${flat(value.node.key)} (id=${value.node.id}) 展开 depth=${value.depth}：\n${lines.join("\n")}${cut}`;
}
