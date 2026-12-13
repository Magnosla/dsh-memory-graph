// 宿主门（wire）：宿主服务名表 + 取服务的唯一入口。
//
// 为什么有它：index.js 与 wire/host-edge.mjs 原先各写一份「try/catch 包 ctx.get」的 helper，
// 服务名的字面量也散在两处。门把这两件事各收成一处——名字在 HOST_SERVICES，取法在 serviceOf。
// 判据（static-guards 的 S18-host-door）：ctx.get 只许在门里，serviceOf 的定义只许在门里。
//
// 拥有：服务名表、惰性取用（不锁值、不缓存）、把 ctx 绑成门对象的工厂。
// 不拥有：cordis 的装配方法（ctx.on / ctx.effect / ctx.inject / ctx.tools / ctx.systemPrompt）——
//         它们是 Context 的核心方法，不是 ctx.get 能取的服务，留在组合根 index。
// 依赖：无（不 import 任何模块）。
// 契约：
//   HOST_SERVICES：运行期用到的宿主服务名（对象，键即名）；新取一个服务先登记在这里。
//   serviceOf(ctx, name) → 服务 | undefined。取不到（服务未 ACTIVE / 老宿主没有 get / get 抛错）一律 undefined，
//     由调用方降级；名字不在 HOST_SERVICES 里也照样透传——门不替调用方猜名字。
//   createHostWire(ctx) → { serviceOf(name) }：把一次 apply 的 ctx 绑进门，闭包里用。
//
// 白名单（R2，见 lib/layers.mjs 的 hostAccessProblem）：ctx.* 只许出现在入口文件
// index.js / client.js 与 wire/*。client.js 在列是因为它是浏览器侧入口，ctx 形状是 slots / remote，
// 不是宿主端这一套；它不能 import 本文件（客户端包单独打包），所以自己那份取法保留。

export const HOST_SERVICES = Object.freeze({
  agents: "agents",
  approval: "approval",
  commands: "commands",
  jobs: "jobs",
  profileContext: "profileContext",
  sandboxPolicy: "sandboxPolicy",
  sessionProjections: "sessionProjections",
  sessions: "sessions",
  shell: "shell",
  shellEnv: "shellEnv",
  webServer: "webServer",
  workingDirectory: "workingDirectory",
});

/**
 * 取一个宿主服务：惰性、不缓存、不锁值。
 * 为什么每次都问 ctx：宿主把同一棵树的条目放在一个 Promise.all 里并发挂载，apply 期服务可能
 * 还没 ACTIVE（m_387e5d74）；锁一次 undefined 就整场拿不到。
 */
export function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

/** 把一次 apply 的 ctx 绑成门对象；调用点只写 `host.serviceOf(HOST_SERVICES.x)`。 */
export function createHostWire(ctx) {
  return Object.freeze({ serviceOf: (name) => serviceOf(ctx, name) });
}
