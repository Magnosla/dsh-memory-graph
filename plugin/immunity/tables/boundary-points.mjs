// 职责声明声明表（#5，报告模式·2026-12-12）：8 类边界形状的边界点 × 每边界点允许的 duties。
// 边界点 = 一个可静态识别的入口函数/分支点；id = <file>::<symbol>#<shape>。
// duties 是闭合集合，词表固定 7 值：read/write/render/host/env/config/event（share 已删，2026-12-12）。
// read 只算读自有存储；render 只算输出面（tool-execute 不声明 render）。
// 关系：tests/boundary-points-scan.mjs 从实现推导边界点与 duties；tests/decl/boundary-points.mjs 对拍（报告模式）。
// 数据表不铺散：按 family（机制）成族；why 一句话写该边界点为什么只做这些。
export const HOLES = [
  // —— arch-report ——
  {
    id: "arch-report.mjs::<module>#cli-params",
    family: "arch-report",
    duties: ["read"],
    why: "只读代码树并打印架构报告，不写盘",
  },
  // —— backup ——
  {
    id: "backup.mjs::<module>#cli-params",
    family: "backup",
    duties: [],
    why: "纯编排/只打印，不碰能力：入口按 argv 分派 snapshot/prune/list/clean 给 lib/backup.mjs；写/删都发生在 lib/backup（不属本入口）。",
  },
  // —— changelog ——
  {
    id: "changelog.mjs::<module>#cli-params",
    family: "changelog",
    duties: ["write"],
    why: "追加/校验变更记录：写在本文件（writeTextAtomicChecked）；--check 只读。",
  },
  // —— client ——
  {
    id: "client.js::TurnKindBadge#render-exit",
    family: "client",
    duties: ["render"],
    why: "客户端徽标文本渲染（模型/GUI 可见）；只渲染",
  },
  {
    id: "client.js::badgeLabel#render-exit",
    family: "client",
    duties: ["render"],
    why: "客户端徽标文本渲染（模型/GUI 可见）；只渲染",
  },
  {
    id: "client.js::commit#render-exit",
    family: "client",
    duties: ["render"],
    why: "客户端徽标文本渲染（模型/GUI 可见）；只渲染",
  },
  {
    id: "client.js::onClick#render-exit",
    family: "client",
    duties: ["render"],
    why: "客户端徽标文本渲染（模型/GUI 可见）；只渲染",
  },
  // —— code-overview ——
  {
    id: "code-overview.mjs::<module>#cli-params",
    family: "code-overview",
    duties: ["read", "write"],
    why: "生成代码概览并写目标文件（写）",
  },
  // —— covers-gap ——
  {
    id: "covers-gap.mjs::<module>#cli-params",
    family: "covers-gap",
    duties: ["read"],
    why: "纯编排/只打印，不碰能力：只读套件 covers、spawn/read 与 untested 登记并打印缺口。",
  },
  // —— diary ——
  {
    id: "diary.mjs::<module>#cli-params",
    family: "diary",
    duties: ["read", "write", "env", "render"],
    why: "日记 12 子命令的共同入口：解析参数，读写日记目录/索引；trash 的行渲染也在这个文件级边界点里",
  },
  {
    id: "diary.mjs::<module>#env-read",
    family: "diary",
    duties: ["env"],
    why: "只读 DSH_SESSION_ID 决定日记作者",
  },
  {
    id: "diary.mjs::<module>#render-exit",
    family: "diary",
    duties: ["render"],
    why: "trash 的清单行：why 过 flat 折叠（旧数据里的换行不得伪造一行结果）",
  },
  {
    id: "diary.mjs::printList#render-exit",
    family: "diary",
    duties: ["render"],
    why: "list/unreviewed 的条目行：hook 过 flat 折叠（旧数据里的换行不得伪造一行结果）",
  },
  // —— domains/recall ——
  {
    id: "domains/recall.mjs::createRecall#event-handler",
    family: "domains/recall",
    duties: ["event"],
    why: "结构写/重载后失效缓存；不读写盘",
  },
  // —— gate ——
  {
    id: "gate.mjs::<module>#cli-params",
    family: "gate",
    duties: ["read", "write"],
    why: "闸门入口：跑套件/变异并写基线",
  },
  // —— graph-report ——
  {
    id: "graph-report.mjs::<module>#cli-params",
    family: "graph-report",
    duties: ["read", "write"],
    why: "把 graph.json 渲染成清单并写 OUT（写）",
  },
  // —— graph-stats ——
  {
    id: "graph-stats.mjs::<module>#cli-params",
    family: "graph-stats",
    duties: ["read", "write"],
    why: "统计 graph.json 并写统计产物（写）",
  },
  // —— index ——
  {
    id: "index.js::apply#config-read",
    family: "index",
    duties: ["config"],
    why: "只读 config.root / config.loadState 决定数据根与一次性实例行为",
  },
  {
    id: "index.js::applyPlugin#config-read",
    family: "index",
    duties: ["config"],
    why: "只读 6 个 config 键（root/loadState/maintenance/diaryIndex/docPath/fileMapPath）做装配；键见 sites",
  },
  {
    id: "index.js::applyPlugin#event-handler",
    family: "index",
    duties: ["read", "write", "event"],
    why: "6 个订阅的并集：读 usage 会话语义统计（usage.stats/stepLine，自有存储派生状态，非宿主 payload）、记账写、状态注入；不代工具写图",
  },
  {
    id: "index.js::applyPlugin#host-register",
    family: "index",
    duties: ["host"],
    why: "按宿主能力注册守卫中间件（ctx.tools.guard）；只注册不执行",
  },
  {
    id: "index.js::applyPlugin#render-exit",
    family: "index",
    duties: ["render"],
    why: "post-execute 的截断提醒文本（模型可见）渲染；只渲染",
  },
  {
    id: "index.js::registerHostTool#host-register",
    family: "index",
    duties: ["host"],
    why: "把宿主工具原样注册（ps）；只注册不执行",
  },
  {
    id: "index.js::registerTool#host-register",
    family: "index",
    duties: ["host"],
    why: "把记忆工具注册给宿主（含 host frame 包装）；只注册不执行",
  },
  {
    id: "index.js::startPsActivation#event-handler",
    family: "index",
    duties: ["event"],
    why: "把 onEvent 原样转订到 ctx.on（事件名由调用方给）；只注册不处理",
  },
  // —— lib/affected ——
  {
    id: "lib/affected.mjs::affectedSuites#render-exit",
    family: "lib/affected",
    duties: ["render"],
    why: "拼受影响套件清单；只渲染",
  },
  // —— lib/changelog-guard ——
  {
    id: "lib/changelog-guard.mjs::changelogGuard#env-read",
    family: "lib/changelog-guard",
    duties: ["env"],
    why: "只读 CHANGELOG_MANUAL 决定放行（手动改写变更记录）",
  },
  // —— lib/format ——
  {
    id: "lib/format.mjs::formatExpand#render-exit",
    family: "lib/format",
    duties: ["render"],
    why: "把节点/结果字段经 flat 折叠成文本；只渲染，不写盘",
  },
  {
    id: "lib/format.mjs::formatNode#render-exit",
    family: "lib/format",
    duties: ["render"],
    why: "把节点/结果字段经 flat 折叠成文本；只渲染，不写盘",
  },
  {
    id: "lib/format.mjs::formatResults#render-exit",
    family: "lib/format",
    duties: ["render"],
    why: "把节点/结果字段经 flat 折叠成文本；只渲染，不写盘",
  },
  // —— lib/inject ——
  {
    id: "lib/inject.mjs::missingText#render-exit",
    family: "lib/inject",
    duties: ["render"],
    why: "拼注入/状态缺失提示；只渲染",
  },
  {
    id: "lib/inject.mjs::statusStepHealth#render-exit",
    family: "lib/inject",
    duties: ["render"],
    why: "拼注入/状态缺失提示；只渲染",
  },
  // —— lib/paths ——
  {
    id: "lib/paths.mjs::<module>#env-read",
    family: "lib/paths",
    duties: ["env"],
    why: "模块级常量只读 DSH_MEMORY_DATA",
  },
  {
    id: "lib/paths.mjs::profilePatchPath#env-read",
    family: "lib/paths",
    duties: ["env"],
    why: "只读 DSH_PROFILE_DIR 定位 profile patch",
  },
  {
    id: "lib/paths.mjs::resolveDataRoot#env-read",
    family: "lib/paths",
    duties: ["env"],
    why: "只读 DSH_MEMORY_DATA 定位数据根",
  },
  // —— lib/post-execute ——
  {
    id: "lib/post-execute.mjs::pwshPostExecute#render-exit",
    family: "lib/post-execute",
    duties: ["render"],
    why: "拼截断提醒文本；只渲染",
  },
  // —— lib/post-execute-rewrite ——
  {
    id: "lib/post-execute-rewrite.mjs::rewriteDecisionContent#render-exit",
    family: "lib/post-execute-rewrite",
    duties: ["render"],
    why: "唯一职责是把 grep/glob 摘要折成模型可见 content；不读写存储、不调宿主",
  },
  // —— lib/status-text ——
  {
    id: "lib/status-text.mjs::formatStatus#render-exit",
    family: "lib/status-text",
    duties: ["render"],
    why: "把计数/状态拼成健康行；只渲染",
  },
  // —— migrate ——
  {
    id: "migrate.mjs::<module>#cli-params",
    family: "migrate",
    duties: ["read", "write"],
    why: "旧库迁移：读旧图写新图（写）",
  },
  // —— migrate-areas ——
  {
    id: "migrate-areas.mjs::<module>#cli-params",
    family: "migrate-areas",
    duties: ["write"],
    why: "区迁移：写图形记录在本文件（ledger.append）。",
  },
  // —— organs/areas ——
  {
    id: "organs/areas.mjs::createAreas#event-handler",
    family: "organs/areas",
    duties: ["event"],
    why: "结构写/重载后失效区表缓存；不读写盘",
  },
  // —— organs/ledger ——
  {
    id: "organs/ledger.mjs::applyOperation/area#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "成员分区分支：非数组硬拒、区名归一、成员存在性校验后写 node.area",
  },
  {
    id: "organs/ledger.mjs::applyOperation/areaDef#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "区定义分支：区名/desc/keywords 品牌闸后建或复活区节点",
  },
  {
    id: "organs/ledger.mjs::applyOperation/areaUndef#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "移除区分支：只归档存在的 active 区，不删历史",
  },
  {
    id: "organs/ledger.mjs::applyOperation/link#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "建边分支：端点/关系类型闸后建边或覆盖 note",
  },
  {
    id: "organs/ledger.mjs::applyOperation/retitle#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "改名分支：key 形状闸 + 冲突判后写 node.key",
  },
  {
    id: "organs/ledger.mjs::applyOperation/status#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "改状态分支：转移表判过、维护 key 索引；只写图不渲染",
  },
  {
    id: "organs/ledger.mjs::applyOperation/test#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "检验分支：verdict 四值闸后写 tests 记录，非 held 归档",
  },
  {
    id: "organs/ledger.mjs::applyOperation/unlink#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "撤边分支：按 (to,type) 幂等删边",
  },
  {
    id: "organs/ledger.mjs::applyOperation/write#op-branch",
    family: "organs/ledger",
    duties: ["write"],
    why: "写分支：归一节点、判 status/validateNode、维护 key 索引；只写图不渲染",
  },
  // —— release ——
  {
    id: "release.mjs::<module>#cli-params",
    family: "release",
    duties: ["write"],
    why: "发版：写 package/变更记录并同步文档（writeTextAtomicChecked/writeChecked 在本文件）。",
  },
  // —— reload ——
  {
    id: "reload.mjs::<module>#cli-params",
    family: "reload",
    duties: ["write"],
    why: "重载：写 marker/load-state（writeTextAtomicChecked 在本文件）。",
  },
  // —— sync-docs ——
  {
    id: "sync-docs.mjs::<module>#cli-params",
    family: "sync-docs",
    duties: ["write"],
    why: "同步文档：写文档/file-map（writeTextAtomicChecked 在本文件）。",
  },
  // —— tables ——
  {
    id: "tables.mjs::<module>#cli-params",
    family: "tables",
    duties: ["write"],
    why: "金丝雀表 CLI：写表文件（replaceText 在本文件）。",
  },
  // —— tools/area ——
  {
    id: "tools/area.mjs::memory_area#tool-execute",
    family: "tools/area",
    duties: ["read", "write"],
    why: "区定义 create/update/remove（写）并渲染；读区表发生在 areas.table() helper，不属本入口。",
  },
  {
    id: "tools/area.mjs::memory_area/render#render-exit",
    family: "tools/area",
    duties: ["render"],
    why: "memory_area 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  {
    id: "tools/area.mjs::memory_restore#tool-execute",
    family: "tools/area",
    duties: ["read", "write"],
    why: "恢复节点状态（写）并渲染",
  },
  {
    id: "tools/area.mjs::memory_restore/render#render-exit",
    family: "tools/area",
    duties: ["render"],
    why: "memory_restore 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  {
    id: "tools/area.mjs::memory_retitle#tool-execute",
    family: "tools/area",
    duties: ["read"],
    why: "改节点 key 并渲染；写发生在 write.retitle → domains/intake.mjs::retitle（ledger.append），不属本入口。",
  },
  {
    id: "tools/area.mjs::memory_retitle/render#render-exit",
    family: "tools/area",
    duties: ["render"],
    why: "memory_retitle 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  {
    id: "tools/area.mjs::memory_set_area#tool-execute",
    family: "tools/area",
    duties: ["read", "write"],
    why: "整组覆盖成员分区（写）并渲染",
  },
  {
    id: "tools/area.mjs::memory_set_area/render#render-exit",
    family: "tools/area",
    duties: ["render"],
    why: "memory_set_area 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/cite ——
  {
    id: "tools/cite.mjs::memory_cite#tool-execute",
    family: "tools/cite",
    duties: ["write"],
    why: "只记引用计数（write 计数）并渲染",
  },
  {
    id: "tools/cite.mjs::memory_cite/render#render-exit",
    family: "tools/cite",
    duties: ["render"],
    why: "memory_cite 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/diary-write ——
  {
    id: "tools/diary-write.mjs::diary_write#tool-execute",
    family: "tools/diary-write",
    duties: ["write"],
    why: "写一条日记条目（写）并渲染",
  },
  {
    id: "tools/diary-write.mjs::diary_write/render#render-exit",
    family: "tools/diary-write",
    duties: ["render"],
    why: "diary_write 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/ps ——
  {
    id: "tools/ps.mjs::ps#tool-execute",
    family: "tools/ps",
    duties: ["host"],
    why: "跑命令并把结果交给宿主 shell（host）；不直接读写插件状态",
  },
  {
    id: "tools/ps.mjs::ps/render#render-exit",
    family: "tools/ps",
    duties: ["render"],
    why: "ps 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  {
    id: "tools/ps.mjs::renderPsResult#render-exit",
    family: "tools/ps",
    duties: ["render"],
    why: "renderPsResult 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/read ——
  {
    id: "tools/read.mjs::memory_read#tool-execute",
    family: "tools/read",
    duties: ["read", "write"],
    why: "读一条记忆并渲染；顺带记读计数（write 计数）",
  },
  {
    id: "tools/read.mjs::memory_read/render#render-exit",
    family: "tools/read",
    duties: ["render"],
    why: "memory_read 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/relations ——
  {
    id: "tools/relations.mjs::memory_link#tool-execute",
    family: "tools/relations",
    duties: ["write"],
    why: "建边或覆盖 note（写）并渲染结果",
  },
  {
    id: "tools/relations.mjs::memory_link/render#render-exit",
    family: "tools/relations",
    duties: ["render"],
    why: "memory_link 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  {
    id: "tools/relations.mjs::memory_unlink#tool-execute",
    family: "tools/relations",
    duties: ["write"],
    why: "撤边（写）并渲染结果",
  },
  {
    id: "tools/relations.mjs::memory_unlink/render#render-exit",
    family: "tools/relations",
    duties: ["render"],
    why: "memory_unlink 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/search ——
  {
    id: "tools/search.mjs::memory_search#tool-execute",
    family: "tools/search",
    duties: ["read"],
    why: "只读图（BM25）并渲染命中；不写状态",
  },
  {
    id: "tools/search.mjs::memory_search/render#render-exit",
    family: "tools/search",
    duties: ["render"],
    why: "memory_search 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/test ——
  {
    id: "tools/test.mjs::memory_test#tool-execute",
    family: "tools/test",
    duties: ["write"],
    why: "写检验记录（held 站住 / 非 held 归档）并渲染",
  },
  {
    id: "tools/test.mjs::memory_test/render#render-exit",
    family: "tools/test",
    duties: ["render"],
    why: "memory_test 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— tools/write ——
  {
    id: "tools/write.mjs::memory_write#tool-execute",
    family: "tools/write",
    duties: ["write"],
    why: "写入口：交给 domains/intake 落盘并渲染结果",
  },
  {
    id: "tools/write.mjs::memory_write/render#render-exit",
    family: "tools/write",
    duties: ["render"],
    why: "memory_write 的输出渲染：只把字段经 flat 拼文本，不写盘",
  },
  // —— wire/host-edge ——
  {
    id: "wire/host-edge.mjs::registerCommands#host-register",
    family: "wire/host-edge",
    duties: ["host"],
    why: "注册斜杠命令（commandsService.register）；只注册不执行",
  },
  {
    id: "wire/host-edge.mjs::registerCommands#render-exit",
    family: "wire/host-edge",
    duties: ["render"],
    why: "命令错误文案（模型可见）渲染；只渲染",
  },
  {
    id: "wire/host-edge.mjs::registerProjection#host-register",
    family: "wire/host-edge",
    duties: ["host"],
    why: "注册投影（projections.register）；只注册不执行",
  },
  {
    id: "wire/host-edge.mjs::registerRoute#host-register",
    family: "wire/host-edge",
    duties: ["host"],
    why: "注册 web 路由（webServer.register）；只注册不执行",
  },
];
