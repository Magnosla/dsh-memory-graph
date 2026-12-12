// 渲染通道声明表（报告模式，C23 真对拍：声明面 ↔ 实况面）：只放归类/例外/白名单，不逐条登记 splice。
//
// - RENDER_VISIBLE / RENDER_EXCLUDED：运行期文件全量归类（visible 要证据闭合；excluded 写 why）。
// - RENDER_EVIDENCE：固定的证据词表（single 的 splice 必须命中其中之一，自动通过，不需要登记）。
// - RENDER_FIELDS：字段白名单（field 证据）——渲染文本只取该字段才登记；未登记字段 → unknown-live。
// - RENDER_OUTLET_OVERRIDES：出口例外（默认按 splice 所属字面量判 single/multi；只有例外才在此覆盖）。
//
// 本表是纯数据（免疫层 tables/），不进 gate、不进 decl-points——报告模式。
//
// C22 扩面：client.js（浏览器侧宿主模块，无构建、自插值直接进 GUI）已进扫描面（第 14 个文件）。
// 它自己的 5 个出口 / 14 处 splice 全部由 flat(...) 闭合，故**没有新增字段与出口例外**：
// 客户端渲染的都是宿主自由文本（label / budget / evidence / 错误文本），登记字段等于给自由文本
// 开白名单；按本通道口径应加 flat，不该进 RENDER_FIELDS。详见报告 render-client.md。
/**
 * 声明面（C23 真对拍）：每个运行期文件必须显式归类，二者其一。
 * - visible：会向模型输出文本，渲染通道要做证据闭合（扫描面 = 全部 visible 文件）。
 * - excluded：不向模型输出渲染文本；why 写为什么它不需要闭合。
 *
 * 实况面 = RUNTIME_DIRS + 根 *.mjs/*.js 的动态枚举（tests/decl/render.mjs 的 runtimeFiles）。
 * 两个入口文件名不在这里裸写（static-guards：文件名只许出现在 lib/paths.mjs）：用占位 `<client>` /
 * `<entry>`，由 tests/decl/render.mjs 调 lib/paths.mjs 的 clientName() / entryName() 解析。
 * 对拍三条：unknown-file（实况有、这里没归类 → 红）/ no-live（visible 在实况里不存在 → 红）/
 * 证据闭合（只扫 visible，compare 必须 0 条）。新文件不靠人记得加面，靠对拍发现。
 */
export const RENDER_VISIBLE = Object.freeze([
  { file: "<client>", why: "浏览器侧宿主模块（clientName()）：自插值直接进 GUI，用户/模型可见，必须证据闭合" },
  { file: "lib/format.mjs", why: "GUI 文本格式化：检索/详情/展开等渲染文本的主出口" },
  { file: "lib/inject.mjs", why: "系统提示节正文与缺失提示（注入文本的最终拼装处）" },
  { file: "lib/post-execute-rewrite.mjs", why: "grep 摘要的改写结果直接进模型可见 content（decision.content），必须证据闭合" },
  { file: "lib/status-text.mjs", why: "健康行（/memory-status 类状态文本）的渲染出口" },
  { file: "tools/area.mjs", why: "区工具回显文本（已改区/已还原等）" },
  { file: "tools/cite.mjs", why: "引用申报的回显文本" },
  { file: "tools/diary-write.mjs", why: "日记写入的卡片/回显（私记层不出文本，但声明面照收）" },
  { file: "tools/ps.mjs", why: "进程/沙箱结果回显文本" },
  { file: "tools/read.mjs", why: "读取/检索命中的渲染文本" },
  { file: "tools/relations.mjs", why: "连边/撤边结果回显（跳过行、更新说明行）" },
  { file: "tools/search.mjs", why: "检索结果渲染文本" },
  { file: "tools/test.mjs", why: "检验/归档结果渲染文本" },
  { file: "tools/write.mjs", why: "写入回显（同 key 提示、列表行）" },
  { file: "wire/host-edge.mjs", why: "宿主边缘错误消息（回顾请求未登记等）" },
]);

export const RENDER_EXCLUDED = Object.freeze([
  { file: "arch-report.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "backup.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "changelog.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "check-injection.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "code-overview.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "covers-gap.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "diary.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "lib/cli-args.mjs", why: "参数解析器：帮助/错误话术由调用方（gate 等根 CLI）打印，属根 CLI 族，不自己向模型输出渲染文本（口径见 01 §M）" },
  { file: "lib/selftest-guard.mjs", why: "守卫：拦截话术由宿主命令通道回给调用方，不自己向模型输出渲染文本" },
  { file: "lib/check-names.mjs", why: "断言名字面量扫描器：只产名字集合给 gate-report 用，不向模型输出渲染文本" },
  { file: "lib/select-suites.mjs", why: "套件选择器：只算要跑哪些套件，结果由 gate 打印，不自己向模型输出渲染文本" },
  { file: "lib/block-map.mjs", why: "库层：只做变异 expect → 验证块的映射，不直接输出渲染文本" },
  { file: "lib/selection-graph.mjs", why: "库层：只构造选择图输入，不直接输出渲染文本（插值在面内调用方）" },
  { file: "domains/intake.mjs", why: "域层：把入参归一成数据，不直接输出渲染文本（结果由 tools/* 渲染）" },
  { file: "domains/recall.mjs", why: "域层：把入参归一成数据，不直接输出渲染文本（结果由 tools/* 渲染）" },
  { file: "domains/relations.mjs", why: "域层：把入参归一成数据，不直接输出渲染文本（结果由 tools/* 渲染）" },
  { file: "gate.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "graph-report.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "graph-stats.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "<entry>", why: "宿主组合根（entryName()）：注册服务/工具与接线，不产出渲染文本" },
  { file: "lib/affected.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/arch-projection.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/area-table.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/atomic.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/backup-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/backup.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/call-sites.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/change-set.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/changelog-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/changelog.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/cli-params.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/code-freshness.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/confirm.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/contracts.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/decl-scan.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/define-tool.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/diary-write.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/doc-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/doc-policy.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/doc-refs.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/doc-sync.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/docs-backup.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/dup-call-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/entry-surface.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/field-rules.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/fs-kernel.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/gate-report.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/gate-steps.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/graph-check.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/graph-file.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/guard-args.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/guard-face.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/guard-path.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/host-text.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/import-graph.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/inject-read.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/layers.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/limits.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/links.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/load-state.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/model.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/mutation-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/mutation-lock.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/mutation-summary.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/mutation-table.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/node-fields.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/node-tables.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/params-check.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/paths.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/plugin-manager-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/policy-scan.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/post-execute.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/ps-activate.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/ps-shell.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/pwsh-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/recall-gate.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/release.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/reload-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/reload-monitor.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/reload.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/retry-gate.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/scope.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/scoring.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/set-registry.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/shell-tools.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/shell-workdir.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/stamp.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/state-read.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/suite-names.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/switch-check.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/test-owners.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/text-io.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/text.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/ticket-dir.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/tool-face.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/turn-kind-features.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/turn-kind.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/upgrade.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/validate.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/baseline.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/catalog.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/expects.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/judge.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/plan.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/pool.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/refuse.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/report.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/verify/timeouts.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/version-log.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "lib/write-guard.mjs", why: "库层：只提供数据/判定/格式化原料，不直接输出渲染文本（插值在面内调用方）" },
  { file: "migrate-areas.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "migrate.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "organs/areas.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/diary-write.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/diary.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/grep-summary.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/guards.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/injection.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/ledger.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/load-state.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/reload-monitor.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/review-requests.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/turn-kind.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "organs/usage.mjs", why: "状态器官：产出交给宿主/适配层，不直接向模型输出渲染文本（注入节正文由 lib/inject.mjs 组装）" },
  { file: "profile-backup.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "release.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "reload.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "sync-docs.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "tables.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
  { file: "train-turn-kind.mjs", why: "根 CLI：只写终端 stdout/stderr 与日志，不向模型输出渲染文本" },
]);

export const RENDER_EVIDENCE = Object.freeze(["const", "flat", "JSON.stringify", "label", "number", "boolean", "field"]);

// 候选来源：C18/C22 对「模型可见面」的扫描（tools/ + wire/ + client.js + lib/format.mjs +
// lib/inject.mjs + lib/status-text.mjs）里 field 形 x.y 的实测命中；why 是登记理由。
// client.js 的 x.y splice（outcome.text / info.label / info.budget / info.evidence / item.label）
// 已全部加 flat，**不在此登记**——自由文本走 flat 证据，不走字段白名单。
export const RENDER_FIELDS = Object.freeze([
  { field: "id", why: "节点/请求/组 id（生成值），渲染文本只取该字段" },
  { field: "type", why: "节点 kind 枚举（fact/lesson/decision/area），渲染文本只取该字段" },
  { field: "via", why: "关系来源类型枚举，渲染文本只取该字段" },
  { field: "depth", why: "展开深度（数字），渲染文本只取该字段" },
  { field: "links", why: "链接类型集合，渲染只取该字段（不拼自由文本）" },
  { field: "hiddenMatches", why: "被区挡住的命中计数（数字），渲染只取该字段" },
  { field: "key", why: "记忆 key（短标识），渲染文本只取该字段" },
  { field: "status", why: "状态枚举（active/archived），渲染文本只取该字段" },
  { field: "cited", why: "是否已被引用（布尔），渲染只取该字段" },
  { field: "exitCode", why: "进程退出码（数字），渲染只取该字段" },
  { field: "jobId", why: "后台任务 id（生成值），渲染只取该字段" },
  { field: "signal", why: "进程信号名（枚举），渲染只取该字段" },
  { field: "timeoutMs", why: "超时毫秒数（数字），渲染只取该字段" },
  { field: "from", why: "关系起点 id（生成值），渲染只取该字段" },
  // C16 扩面（lib/status-text.mjs 健康行）：字段来自上游已验的状态快照（数字/枚举/错误码/布尔）。
  { field: "areaCount", why: "区表条数（上游统计，数字），渲染只取该字段" },
  { field: "dangling", why: "悬空区条数（上游统计，数字），渲染只取该字段" },
  { field: "diaryBad", why: "日记索引坏行数（上游统计，数字），渲染只取该字段" },
  { field: "diaryError", why: "日记索引错误文本（上游已验错误码/文本），渲染只取该字段" },
  { field: "loadError", why: "记忆图载入错误码（上游已验枚举），渲染只取该字段" },
  { field: "nodeCount", why: "库内节点数（上游统计，数字），渲染只取该字段" },
  { field: "smoke", why: "加载期冒烟结果（上游已验枚举文案），渲染只取该字段" },
  { field: "recalled", why: "本轮召回条数（上游统计，数字），渲染只取该字段" },
  { field: "session", why: "本轮落盘条数（上游统计，数字），渲染只取该字段" },
]);

// 出口例外：目前按字面量判 single/multi 已够用；出现「混合出口的单行例外」时登记在这里。
// client.js 无出口例外：它的字面量全是单行，且每个 splice 已有 flat 证据。
export const RENDER_OUTLET_OVERRIDES = Object.freeze([]);
