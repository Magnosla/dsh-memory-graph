// 重载观测的只读面：失败标记读取与健康行话术。
//
// 拥有：两个数据文件名与读法；failureLine 的文案（纯函数）。
// 不拥有：写盘（归 organs/reload-monitor.mjs——R3：lib 只准读）、重载触发与判定。
// 依赖：node:path、lib/text-io（读）。
// 契约：readFailure(root) → 对象|null；failureLine(failure) → 健康行片段（空串表示没有失败）。
import { join } from "node:path";
import { readText } from "./text-io.mjs";

export const FAILURE_FILE = "reload-failure.json";
export const EVENTS_FILE = "hmr-events.jsonl";

export function failurePath(root) {
  return join(root, FAILURE_FILE);
}

export function eventsPath(root) {
  return join(root, EVENTS_FILE);
}

/** 读失败标记；缺失、坏 JSON、缺 at 一律 null（调用方按「没有失败」处理）。 */
export function readFailure(root) {
  try {
    const data = JSON.parse(readText(failurePath(root)));
    if (data === null || typeof data !== "object" || typeof data.at !== "string") return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * 健康行片段（纯函数）：失败时间（本地时区）+ 下一步看哪里。
 * 空串 = 没有失败。前缀逗号与 status-text 其它片段同形。
 * 2026-12-12（GA-N1）：restored=true 说「已回写、下一轮会再试」；restored=false 说「通道断、需人介入」。
 * 没有 restored 字段的是旧标记（reload.mjs / 历史 gate），保持原来的通用话术。
 */
export function failureLine(failure) {
  if (failure === null || typeof failure !== "object" || typeof failure.at !== "string") return "";
  const at = new Date(failure.at);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (value) => String(value).padStart(2, "0");
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  const by = typeof failure.by === "string" && failure.by !== "" ? `，${failure.by}` : "";
  if (failure.restored === false) {
    return `，【上次重载未激活（${clock}${by}）且 baseline 无法回写（通道断）：先修文件通道/权限或删掉 baseline，再手跑 node gate.mjs；看 hmr-events.jsonl 与宿主 console】`;
  }
  if (failure.restored === true) {
    return `，【上次重载未激活（${clock}${by}）：baseline 已回写，下一次 node gate.mjs 会再试；仍失败看 hmr-events.jsonl 与宿主 console】`;
  }
  return `，【上次重载未激活（${clock}${by}）：看 hmr-events.jsonl 与宿主 console】`;
}
