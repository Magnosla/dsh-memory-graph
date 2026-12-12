// graph.json 的唯一解析与序列化实现：一行一个节点，整份原子替换。
//
// 为什么一行一个节点：整份仍是合法 JSON，但 diff / grep 能落到单个节点上；
// 漂亮缩进会把 ~190 KB 撑成三倍，没有读者需要。
// 崩溃安全不靠这个格式，靠 lib/atomic.mjs 的 temp + .bak + rename。

export const GRAPH_VERSION = 1;

import { validateGraph } from "./graph-check.mjs";

/**
 * 稳定序列化：节点按传入顺序（Map 插入序）逐行输出。
 * 区定义也在 nodes 里（kind=area），盘上不再有独立的 areas 段——区是图上的投影，不是第二份表。
 * strict=true 时先跑盘上不变量（validateGraph），不合法就拒——写路径必须用这个；
 * 默认 false 只给夹具与纯序列化用（夹具会造假 id，那是故意的）。
 */
export function serializeGraph({ nodes, savedAt }, { strict = false } = {}) {
  // 2026-12-04 审计：非数组 nodes 原先静默写成 "nodes": []——一个形状错误会顶掉整张图。
  if (!Array.isArray(nodes)) throw new Error(`serializeGraph：nodes 必须是数组，收到 ${typeof nodes}。`);
  const list = nodes;
  const graph = { version: GRAPH_VERSION, savedAt: savedAt ?? "", nodes: list };
  if (strict) {
    const problems = validateGraph(graph);
    if (problems.length > 0) {
      throw new Error(`拒绝写出不合法的图（${problems.length} 条）：${problems.slice(0, 3).join("；")}`);
    }
  }
  const lines = list.map((node) => `    ${JSON.stringify(node)}`);
  const body = lines.length === 0 ? "" : `\n${lines.join(",\n")}\n  `;
  return (
    "{\n" +
    `  "version": ${GRAPH_VERSION},\n` +
    `  "savedAt": ${JSON.stringify(graph.savedAt)},\n` +
    `  "nodes": [${body}]\n` +
    "}\n"
  );
}

/** 读出来的东西只做形状检查；字段级校验在 store 的加载路径里。 */
export function parseGraph(text) {
  const data = JSON.parse(String(text ?? ""));
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("graph.json 顶层不是对象");
  }
  if (data.version !== GRAPH_VERSION) {
    const error = new Error(`graph.json 的 version 是 ${JSON.stringify(data.version)}，本版只认 ${GRAPH_VERSION}`);
    // 2026-12-11（C8）：版本不认识是「数据比插件新」，不是「文件坏了」。
    // 单独错误码给加载方：它必须拒绝加载，绝不能拿旧 .bak 顶上（那会把新格式主图替换成旧备份）。
    error.code = "GRAPH_VERSION_UNSUPPORTED";
    throw error;
  }
  if (!Array.isArray(data.nodes)) throw new Error("graph.json 的 nodes 不是数组");
  return data;
}
