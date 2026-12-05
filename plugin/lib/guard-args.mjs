// 守卫参数的唯一解析面：execution.arguments 可能是对象，也可能是 JSON 字符串。
// 解析失败返回 undefined——交给宿主报错，守卫不制造新故障。
// 判据：守卫里不再出现 JSON.parse / typeof args === "string" 的分叉。
export function parseArgs(raw) {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return raw !== null && typeof raw === "object" ? raw : undefined;
}

/**
 * 写类工具的文件参数：file_path 与 path 两种历史形态的唯一读取面（2026-12-05）。
 * 之前 write-guard 认两种、其余四个守卫只认 file_path——同一份参数一个检查了、一个静默跳过。
 * 不是对象/两种都没有 → ""；调用方按「没有路径」处理。
 */
export function pathArg(args) {
  if (args === null || typeof args !== "object") return "";
  return typeof args.file_path === "string" ? args.file_path : typeof args.path === "string" ? args.path : "";
}
