// 状态行渲染：把一份状态快照拼成一句话。纯函数，无 IO、不碰器官。
// 从 index.js 抽出来（2026-11-14）：取数（跨器官编排）留在 index，拼句子在这里——
// 文案有分支组合（无会话/未检索/续做/有召回/各种告警），纯函数才能逐条断言，
// 不必为测一句状态行去造五个器官的夹具。
//
// 2026-12-07：重载触发只认 patch 文本变化（dsh-hmr 的 refresh 比较 patch 全文）；
// marker 里的数字宿主不读，它只负责让 patch 文本不同（2026-12-07 实测）。
//
// 2026-11-21：健康项正常时不出现。节点数、区数、冒烟通过、悬空零、日记正常这些，
// 每回合都报只是噪音；只有异常时才多一行，并且那时才带节点数/区数（诊断用）。
// 「记忆图：」前缀由此成为"有异常"的信号。正常时只剩可操作的那句：
//   本次运行已落盘 N 条；本轮召回 X 条 / 引用 Y 条[，未申报引用]。
//
// 拥有：状态行的文案与标点，含各分支的取舍。
// 不拥有：取数（index.js）、器官状态、注入预算。
// 依赖：lib/guard-path.mjs（pathKey；只给 patchWarnOf 归一用）。
// 契约：formatStatus(snapshot) → string（可能是空串：正常且无会话时整行省略）。
//   nodeCount    库内节点数（只在异常行里出现）
//   areaCount    区表里的区数（只在异常行里出现）
//   areaWarn     区表的告警文本（已带标点），空串表示没有
//   loadError    ledger 的载入错误码/文本；"" 表示正常
//   dangling     悬空区条数
//   diaryError   日记索引读失败文本；"" 表示正常
//   diaryBad     日记索引坏行数
//   usage        null = 拿不到会话；否则 { hasTurn, recalled, cited, session, pendingCite }
//   reloadWarn   上次重载失败的一句话（已带标点），空串表示没有
//   docWarn      自动区同步失败的一句话（已带标点），空串表示没事——写成功不说话
//   patchWarn    profile patch 两个来源分叉的一句话（已带标点），空串表示一致/拿不到
//   smoke        加载期冒烟的结构化结果 { status: "ok"|"skipped"|"failed", text }；只有 failed 进状态行
import { pathKey } from "./guard-path.mjs";
import { flat } from "./format.mjs";

/** profile patch 的两个来源（宿主 profileContext / CLI 的 DSH_PROFILE_DIR）分叉时的告警。 */
export function patchWarnOf(hostPatch, cliPatch) {
  const host = String(hostPatch ?? "");
  const cli = String(cliPatch ?? "");
  if (host === "" || cli === "") return "";
  if (pathKey(host) === pathKey(cli)) return "";
  return `，【profile patch 路径不一致：宿主 ${host} / CLI ${cli}】`;
}

export function formatStatus(s) {
  // 区数只在异常行里出现；「生长/种子」不再是概念，区就是图上的一批定义节点。
  const areaNote = s.areaCount > 0 ? `，区 ${s.areaCount} 个` : "";
  const loadWarn =
    s.loadError.length === 0
      ? ""
      : s.loadError === "GRAPH_MISSING"
        ? "，【记忆图文件不存在：写操作已停止，先找回 graph.json】"
        : `，【记忆图读不到：${flat(s.loadError)}，稍后自动重试】`;
  // 悬空区 = 节点挂着一个已不存在的区 id。数据没丢（按未分区可见），但结构上留着一条断链。
  const danglingNote = s.dangling > 0 ? `，悬空区 ${s.dangling} 条` : "";
  // 日记索引的坏行数：只报数、不施压；读失败与坏行分开报，后者会挡住写操作。
  const diaryNote = s.diaryError
    ? `，日记索引读不到（${s.diaryError}；写操作会被拒）`
    : s.diaryBad > 0
      ? `，日记索引 ${s.diaryBad} 行坏行（写操作会被拒）`
      : "";
  // 宿主没注入投影服务：徽标与 /memory-turn-kind 会静默空白，状态行得报一句。
  const projectionNote = s.projectionsMissing ? "，宿主未注入投影服务，徽标不可用" : "";
  // 手册自动区由 sync-docs CLI 写；加载只校验：漂了就说，干净不吭声（沉默是正常态）。
  const docNote = flat(s.docWarn ?? "");
  // profile patch 有两个来源（宿主 profileContext / CLI 的 DSH_PROFILE_DIR）：分叉了就说。
  const patchNote = flat(s.patchWarn ?? "");
  // 冒烟是行为级信号，但"通过"不该每回合占一行：只有失败才进状态行。
  // 2026-12-12（B 类第 2 件）：判据是 smoke.status（结构化的 "failed"），不再匹配文案里的「失败」。
  const smokeNote = s.smoke?.status === "failed" ? `，${flat(String(s.smoke.text ?? ""))}` : "";
  // 回顾请求文件坏了：门已放行（不锁死），但必须报出来——否则"门消失"没人知道。
  // 2026-12-02（Q-6）：这句不带句号——下面 healthLine 模板统一补「。」，否则拼出「）。。」。
  const reviewNote = s.reviewBroken === true ? "，回顾请求文件损坏（门已放行，删掉它会自愈）" : "";
  // 上次重载失败（gate / reload.mjs 留的标记）：跨会话的提醒，不是本回合状态。
  const reloadNote = flat(s.reloadWarn ?? "");
  const health = [flat(s.areaWarn ?? ""), loadWarn, danglingNote, diaryNote, projectionNote, docNote, patchNote, reviewNote, reloadNote, smokeNote]
    .filter((part) => typeof part === "string" && part.length > 0)
    .join("");
  // 正常时整行省略；异常时才带节点数/区数，方便定位是"图没了"还是"结构坏了"。
  const healthLine = health === "" ? "" : `记忆图：库内 ${s.nodeCount} 个节点${areaNote}${health}。`;
  if (s.usage == null) return healthLine;
  // 「本轮未检索」只报告、不施压。2026-12-07：继续型不再免报——召回门照拦，文案与门同口径。
  // 分类未知（info 为空）时按普通回合报——这条取舍由断言钉住（「还没查过就报」）。
  const pending = s.usage.pendingCount ?? 0;
  const recallNote = s.usage.hasTurn
    ? `本轮召回 ${s.usage.recalled} 条 / 引用 ${flat(s.usage.cited ?? 0)} 条${pending > 0 ? `，${pending} 次检索未引用` : ""}`
    : "本轮未检索";
  const runNote = s.usage.session === 0 ? "本次运行已落盘 0 条" : `本次运行已落盘 ${s.usage.session} 条`;
  return `${healthLine}${runNote}${recallNote === "" ? "" : `；${recallNote}`}。`;
}
