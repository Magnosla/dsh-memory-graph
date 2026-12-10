// 重载标记的纯规划：只算，不碰磁盘（lib 只准读，写盘归根脚本/器官）。
//
// 背景：宿主只在 profile patch 变动时才 HMR 重组合；`plugin_manager` 的写操作在
// 2026-11-25 丢 key 事故后被禁，于是"改一行注释"成了事实上的重载开关。
// 本模块把这件事变成一行可验证的标记：`# reload-marker: <epochms>`。
// 找不到 → 拒绝（不猜该写哪）；多于一条 → 拒绝（不猜该改哪条）。
// 2026-12-10（P6）：marker 行正则只在本文件用，删导出（0 生产消费者）。
const MARKER_LINE = /^\s*#\s*reload-marker:\s*\d+\s*$/;

/**
 * 重载之后读这句（2026-12-02）：宿主按「步骤」解析一份准入工具集，调用只经它执行；
 * 注册在步骤内被替换或移除时，尚未开始的调用返回 `UNKNOWN_TOOL`，不会执行——热重载正中这条。
 * 不是「工具下线若干秒」，所以不能说「等一两秒再试」：同一步里准入集固定，重试仍失败。
 * 只说一遍，gate 与 reload.mjs 都打印它。
 */
export const RELOAD_WINDOW_NOTE =
  '重载已触发：本插件的工具会被重新注册。重新注册落在哪一步，那一步里对它的调用就会报 unknown tool "memory_…"（UNKNOWN_TOOL），不会执行——这不是插件坏了，也不是记忆库坏了。下一步原样重试即可；同一步里重试没用。';

/** 客户端文件（client.js / icon.svg）改了：不重载宿主，但必须刷新页面，否则新代码永远不生效。 */
export const REFRESH_PAGE_NOTE = "客户端改动：刷新页面（F5）才生效；宿主实例不需要因此重载。";

/**
 * @param {string} text  patch 全文
 * @param {number} nowEpochMs 这次重载的时间戳（由调用方取 Date.now()，不手写）
 * @returns {{ok:boolean,error?:string,index?:number,before?:string,afterLine?:string,after?:string,changed?:boolean}}
 */
export function planReload(text, nowEpochMs) {
  if (typeof text !== "string" || text === "") {
    return { ok: false, error: "patch 是空文件；先手工补一行 # reload-marker: 0，再重载" };
  }
  if (!Number.isInteger(nowEpochMs) || nowEpochMs <= 0) {
    return { ok: false, error: `epochms 不合法：${nowEpochMs}` };
  }
  const lines = text.split("\n");
  const hits = [];
  lines.forEach((line, index) => {
    if (MARKER_LINE.test(line)) hits.push(index);
  });
  if (hits.length === 0) return { ok: false, error: "没有 # reload-marker: <epochms> 这一行" };
  if (hits.length > 1) return { ok: false, error: `reload-marker 行有 ${hits.length} 条，只允许一条` };
  const index = hits[0];
  const before = lines[index].trim();
  const afterLine = `# reload-marker: ${nowEpochMs}`;
  lines[index] = afterLine;
  return {
    ok: true,
    index: index + 1,
    before,
    afterLine,
    after: lines.join("\n"),
    changed: before !== afterLine,
  };
}
