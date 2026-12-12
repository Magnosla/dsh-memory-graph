// contracts：决定点契约的唯一出处（data 边）。
//
// 拥有：每个决定输出的 id / 形状版本 / 归属 / 类型 / 生产者 / 禁止的原始推导（forbid）/
//       同形同归属时后来者的 distinct 理由 / 消费者。
// 不拥有：运行时取数、消费者声明（NEEDS 留在消费者同文件）、校验（tests/contracts-check.mjs）。
// 依赖：lib/paths.mjs（入口文件名）。纯数据。
// 契约：OUTPUTS[id] → { shape, authority, kind, producer, export?, refs?, forbid?, distinct? }
//
// 2026-12-06：status（enforced/planned）已删——契约行只登记已接线的；欠账记 `_AI协作区\待办.md`。
// 形状与归属是白名单：新增值必须显式改下面的 SHAPES / AUTHORITIES，拼错即红。
// kind 已接线（2026-12-06）：
//   data   = 注入型输出：必须有 consumers（空数组/接不上就红）；
//   unique = 唯一实现型：没有消费者概念，靠 forbid 扫第二生产者。
// 为什么是 data 边：import 边说“谁能 import 谁”，call 边说“谁调谁”，
// 但“谁产出哪个值、形状改了谁要跟”没有地方表达——backup-guard 的 workspaceRoot
// 就是在这条隐式边上漏掉的。表只覆盖携带归属的决定输出，不给每个函数建。

import { entryName } from "./paths.mjs";

export const SHAPES = new Set([
  "abs-path/v1",
  "session-id/v1",
  "file-path/v1",
  "canon-path/v1",
  "key/v1",
  "scope/v1",
  "doc-id/v1",
  "checked-write/v1",
  "page-limit/v1",
  "name-list/v1",
  "input-rules/v1",
  "fs-capability/v1",
]);

export const AUTHORITIES = new Set(["host", "config", "plugin"]);

export const KINDS = new Set(["data", "unique"]);

export const OUTPUTS = {
  "workspace.root": {
    shape: "abs-path/v1",
    authority: "host",
    kind: "data",
    producer: "lib/guard-path.mjs",
    export: "workspaceRootProvider",
    // 2026-12-09（HS-6）：生产者从「插件树往上三层」（workspaceRootOf，已删）改成宿主服务的**惰性取值器**。
    // apply 期 ctx.get（workingDirectory）可能返回 undefined（提供者未 ACTIVE），锁一次值 = 整场拿不到；
    // 取值器每次调用现问宿主。取不到由守卫 fail-closed（WORKSPACE_ROOT_MISSING），不推树、不用 cwd。
    // 消费者改列六个真正调取值器的守卫；organs/guards.mjs 只原样下发（值或函数），不生产也不推断。
    refs: [
      { file: "lib/write-guard.mjs", what: "每次 write/edit/read 现取工作区根" },
      { file: "lib/backup-guard.mjs", what: "每次 edit/write 现取工作区根" },
      { file: "lib/docs-backup.mjs", what: "每次 edit/write 现取工作区根" },
      { file: "lib/doc-guard.mjs", what: "每次 write/edit 现取工作区根" },
      { file: "lib/changelog-guard.mjs", what: "每次 write/edit 现取工作区根" },
      { file: "lib/dup-call-guard.mjs", what: "每次 edit/write 现取工作区根" },
    ],
    forbid: null,
    distinct:
      "与 data.root 的区别：工作区根是宿主的会话目录（workingDirectory.get(session)）——基准是会话目录，不是部署常量 defaultDirectory；数据根由 config 决定",
  },
  "data.root": {
    shape: "abs-path/v1",
    authority: "config",
    kind: "data",
    producer: "lib/paths.mjs",
    // 2026-12-06（C）：运行时把 memory 根写进 <profile>/memory-root.json，CLI 的 resolveDataRoot
    // 读同一份（DSH_MEMORY_DATA > 提示 > 默认）。值经 paths 的 DATA_DIR/MEMORY_DIR 常量下发，
    // 消费者按「import 了 paths」核（没有单一导出可调）。
    refs: [
      { file: "gate.mjs", what: "用 MEMORY_DIR 作数据根" },
      { file: "reload.mjs", what: "用 MEMORY_DIR 作数据根" },
      { file: "check-injection.mjs", what: "读 inject.json 的根" },
      { file: entryName(), what: "config?.root 缺省回退 MEMORY_DIR" },
      { file: "graph-stats.mjs", what: "读 graph.json 的根" },
      { file: "diary.mjs", what: "日记目录 DIARY_DIR" },
    ],
    forbid: null, // env 能力由 switch-check 的 single 核（2026-12-07）：数据根 env 只许 lib/paths.mjs 读
    distinct: "与 workspace.root 的区别：数据根来自 profile 的 memory-root.json 提示 / DSH_MEMORY_DATA / 默认，不是宿主工作目录",
  },
  "session.id": {
    shape: "session-id/v1",
    authority: "host",
    kind: "unique",
    producer: "lib/host-text.mjs",
    export: "sessionIdOf",
    refs: [
      { file: entryName(), what: "sessionIdOf 贯穿 usage/turnkind/守卫注册" },
      { file: "wire/host-edge.mjs", what: "命令通道取 sessionId" },
      { file: "lib/write-guard.mjs", what: "读/写记录键" },
      { file: "lib/recall-gate.mjs", what: "本回合回顾判定" },
      { file: "lib/pwsh-guard.mjs", what: "删除确认键" },
      { file: "lib/reload-guard.mjs", what: "重载确认键" },
      { file: "lib/mutation-guard.mjs", what: "手跑变异的确认票键" },
      { file: "lib/selftest-guard.mjs", what: "手跑全量 selftest 的确认票键" },
    ],
    forbid: /agent\?\.session\?\.id/,
    distinct: "",
  },
  "profile.patch": {
    shape: "abs-path/v1",
    authority: "host",
    kind: "data",
    producer: "lib/paths.mjs",
    export: "profilePatchPath",
    // 根 CLI 不走端口，消费者登记在表里；static-guards 核源码里真的调了这个导出（2026-12-06）。
    refs: [{ file: "gate.mjs", what: "profilePatchPath 定位 patch" }, { file: "reload.mjs", what: "显式 patch 缺省走 profilePatchPath" }, { file: entryName(), what: "CLI 面 profilePatchPath + rootHintPath" }],
    forbid: /PROFILE_RE/,
    distinct:
      "与 workspace.root 的区别：profile patch 是宿主配置面，不是工作目录；运行期由宿主 profileContext 直接给，CLI 面才由 profilePatchPath 推",
  },
  "path.fileArg": {
    shape: "file-path/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/guard-args.mjs",
    forbid: /\.file_path/,
    distinct: "",
  },
  "path.canon": {
    shape: "canon-path/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/guard-path.mjs",
    // 手写分隔符归一是第二生产者：posixPath/relPosix 是唯一入口。生产者自己跳过。
    forbid: /\.replace\(\/\\\\\/g/,
    distinct: "",
  },
  "key.normalized": {
    shape: "key/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/model.mjs",
    // 只抓「scope\0key」这一形状（含 node.scope 这类写法）：别处也有 NUL 拼接
    // （确认键、id 对），那是别的契约，不能误伤。
    forbid: /scope[^\n]{0,40}\\u0000/,
    distinct: "",
  },
  "area.field": {
    // 2026-12-09 结构改造：区不再是独立表，而是图上的 kind=area 节点与节点 area 字段的取值。
    // 区名的身份（NFKC+trim、长度、空名）只许由 lib/area-table.mjs 的 checkAreaName 归一——
    // 写 areaDef 的 key 与写节点的 area 数组走同一个函数，否则两种拼法会各造一个区。
    shape: "key/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/area-table.mjs",
    forbid: /\.normalize\("NFKC"\)\.trim\(\)/,
    distinct:
      "与 key.normalized 的区别：这是节点 area 字段与 areaDef.key 的区名身份（NFKC+trim+长度，只归一不改显示），不是记忆标题 key 的比较键（normKey 还要折大小写与标点）",
  },
  "scope.shape": {
    shape: "scope/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/scope.mjs",
    export: "scopeKeyOf",
    refs: [
      { file: "domains/intake.mjs", what: "写入前归一 scope" },
      { file: "domains/recall.mjs", what: "召回时归一 scope" },
    ],
    forbid: /project:\\S\+/,
    distinct: "",
  },
  "doc.owned": {
    shape: "doc-id/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/docs-backup.mjs",
    export: "isMemoryDoc",
    refs: [{ file: "lib/doc-guard.mjs", what: "判断是否本系统文档" }],
    forbid: /ROOT_DOCS/,
    distinct: "",
  },
  "write.text": {
    shape: "checked-write/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/atomic.mjs",
    forbid: /writeTextAtomic\(/,
    distinct: "",
  },
  "limits.page": {
    shape: "page-limit/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/limits.mjs",
    forbid: null,
    distinct: "",
  },
  "registries": {
    shape: "name-list/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/tool-face.mjs",
    forbid: null,
    distinct: "",
  },
  "gate.inputs": {
    shape: "input-rules/v1",
    authority: "plugin",
    kind: "data",
    producer: "lib/change-set.mjs",
    // 输入规则表：classify 与 needsReload 都读它（2026-12-06 单源）。
    refs: [{ file: "gate.mjs", what: "按 INPUT_RULES 给改动分级" }, { file: "lib/gate-steps.mjs", what: "gate 步骤读 INPUT_RULES" }],
    forbid: null,
    distinct: "",
  },
  "fs.capability": {
    shape: "fs-capability/v1",
    authority: "plugin",
    kind: "unique",
    producer: "lib/fs-kernel.mjs",
    // 没有 export：kernel 对外是「一组原语」，不指一个可调函数（调用点检查靠 producer/export 派生）。
    // 2026-12-08（批 2a-2）：`node:fs` 只能从 kernel 进。forbid 故意留空——contracts-check 比对前会
    // 剥掉 import 语句（import 不是「自己推导」），所以「除 kernel 外不许 import node:fs」这条
    // 由 guards-selftest 的边界检查管，而不是这里写一条永远匹配不到的正则。
    forbid: null,
    distinct: "",
  },
};
