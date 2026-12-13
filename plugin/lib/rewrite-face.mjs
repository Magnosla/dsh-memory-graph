// 改写面：哪些工具的结果做摘要改写、每条用哪个摘要器。
//
// 为什么要这张表：可改写工具的成员原先抄在两个地方（post-execute 的集合与 index 的工具名判断），
// 分派又写一次工具名；加第三个工具要改三处，漏一处就静默不生效。
//
// 分层：面只 import 同层 lib（glob 摘要纯函数）。grep 的摘要是 organs/grep-summary.mjs 的产品，
// 按层白名单 lib 不能 import organs，所以这个工厂由 index 注入（它本来就 import 那个器官）。
// 面知道「哪些工具、用哪个摘要器」；index 只知道「把一个工厂交给面」。
//
// 消费方：index.js 建一次 Map<tool, summarize>；lib/post-execute-rewrite.mjs 不认识工具名。
// 静态检查（static-guards 的 S12）保证面外不再出现成员的工具名字面量。
import { summarizeGlobText } from "./glob-summary.mjs";

export const REWRITE_FACE = Object.freeze([
  {
    tool: "grep",
    // 摘要器 = 器官工厂的产物：宿主截断时把全文写到临时目录，只回前 20 条 + 按文件的本地行号。
    summarizer: (deps) => deps.createGrepSummary().summarize,
    why: "命中行按「命中数 × 行宽」膨胀，宿主 250 条就截断；摘要比截断列表的信息密度高",
  },
  {
    tool: "glob",
    // glob 的完整结果已由宿主落盘，这里只要纯函数摘要（不写文件）。
    summarizer: () => summarizeGlobText,
    why: "glob 超 100 条只回前 100 条；同类路径重复度高，摘要给前 20 条 + 分布 + 落盘路径",
  },
]);

/** 面成员的工具名（顺序即表的顺序）——断言与静态检查从这里取，不另抄一份清单。 */
export function rewriteFaceTools() {
  return REWRITE_FACE.map((entry) => entry.tool);
}

/**
 * 建 Map<tool, summarize>。deps 是摘要器需要的实现（grep 的工厂由 index 注入）；
 * 成员只来自 REWRITE_FACE——加/删一条不用改任何调用方。
 * @param {{ createGrepSummary?: Function }} deps
 * @returns {Map<string, (text: string) => ({ summary?: unknown } | null | undefined)>}
 */
export function createRewriteSummarizers(deps) {
  const summarizers = new Map();
  for (const entry of REWRITE_FACE) summarizers.set(entry.tool, entry.summarizer(deps));
  return summarizers;
}
