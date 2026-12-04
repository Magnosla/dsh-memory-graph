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
