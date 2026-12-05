// scope：作用域形状的唯一出处（global 与 project:<名>）。
//
// 为什么单独成文件：intake 的写入口与 recall 的读入口原先各写一条正则；放松任意一处，
// 另一处立刻半开——写入接受、检索报“形状不对”，或写入造出一个检索端永远不存在的 scope。
// 默认值由调用方给：写入缺省 global；检索缺省表示“不限定”。
//
// 拥有：SCOPE_RE 与 scopeKeyOf 的 trim/校验。
// 不拥有：领域默认值、错误话术、scope 的可见性。
// 依赖：无。纯函数。
export const SCOPE_RE = /^(?:global|project:\S+)$/;

/**
 * 原始 scope → 规范键；空串/非字符串按调用方语义（defaultGlobal=true 时写入口落 global）。
 * message 由调用方给（同一个判据，写入与检索的话术不同），避免两处各自维护一份正则。
 */
export function scopeKeyOf(raw, { defaultGlobal = false, message } = {}) {
  if (typeof raw !== "string") return defaultGlobal ? "global" : undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return defaultGlobal ? "global" : undefined;
  if (!SCOPE_RE.test(trimmed)) {
    throw new Error(
      message ?? `scope 形状不对：${JSON.stringify(raw)}；应是 global 或 project:<名字>（不带空格）。`,
    );
  }
  return trimmed;
}
