// contracts：决定点契约的唯一出处（data 边）。
//
// 拥有：每个决定输出的 id / 形状版本 / 归属 / 生产者 / 禁止的原始推导（forbid）/
//       同形同归属时后来者的 distinct 理由 / 是否已接线（status）。
// 不拥有：运行时取数、消费者声明（NEEDS 留在消费者同文件）、校验（tests/contracts-check.mjs）。
// 依赖：无。纯数据。
// 契约：OUTPUTS[id] → { shape, authority, producer, forbid?, distinct?, status }
//
// status 是显式的欠账，不是静默豁免：
//   enforced = 生产者/消费者已按表接线，漏接即红；
//   planned  = 已登记、尚未接线（后续刀补），测试会报数量，gate 不会把它当绿。
// 为什么是 data 边：import 边说“谁能 import 谁”，call 边说“谁调谁”，
// 但“谁产出哪个值、形状改了谁要跟”没有地方表达——backup-guard 的 workspaceRoot
// 就是在这条隐式边上漏掉的。表只覆盖携带归属的决定输出，不给每个函数建。

export const OUTPUTS = {
  "workspace.root": {
    shape: "abs-path/v1",
    authority: "host",
    producer: "organs/guards.mjs",
    // 守卫不得自己再推一份根：这条正则扫消费者源码，命中即“第二生产者”。
    forbid: /workspaceRootOf\s*\(/,
    distinct: "",
    status: "enforced",
  },
  "data.root": {
    shape: "abs-path/v1",
    authority: "config",
    producer: "index.js",
    // 数据根走 config.root / DSH_MEMORY_DATA，不跟宿主工作目录走。
    forbid: /MEMORY_DIR/,
    distinct: "与 workspace.root 的区别：数据根来自 config.root/DSH_MEMORY_DATA，不是宿主工作目录",
    status: "enforced",
  },
  "session.id": {
    shape: "session-id/v1",
    authority: "host",
    producer: "lib/host-text.mjs",
    forbid: /agent\?\.session\?\.id/,
    distinct: "",
    status: "enforced",
  },
  "profile.patch": {
    shape: "abs-path/v1",
    authority: "host",
    producer: "lib/paths.mjs",
    forbid: /PROFILE_RE/,
    distinct: "与 workspace.root 的区别：profile patch 是宿主配置面，不是工作目录",
    status: "enforced",
  },
  "path.fileArg": {
    shape: "file-path/v1",
    authority: "plugin",
    producer: "lib/guard-args.mjs",
    forbid: /\.file_path/,
    distinct: "",
    status: "enforced",
  },
  "path.canon": {
    shape: "canon-path/v1",
    authority: "plugin",
    producer: "lib/guard-path.mjs",
    // 手写分隔符归一是第二生产者：posixPath/relPosix 是唯一入口。生产者自己跳过。
    forbid: /\.replace\(\/\\\\\/g/,
    distinct: "",
    status: "enforced",
  },
  "key.normalized": {
    shape: "key/v1",
    authority: "plugin",
    producer: "lib/model.mjs",
    // 只抓「scope\0key」这一形状（含 node.scope 这类写法）：别处也有 NUL 拼接
    // （确认键、id 对），那是别的契约，不能误伤。
    forbid: /scope[^\n]{0,40}\\u0000/,
    distinct: "",
    status: "enforced",
  },
  "scope.shape": {
    shape: "scope/v1",
    authority: "plugin",
    producer: "lib/scope.mjs",
    forbid: /project:\\S\+/,
    distinct: "",
    status: "enforced",
  },
  "doc.owned": {
    shape: "doc-id/v1",
    authority: "plugin",
    producer: "lib/docs-backup.mjs",
    forbid: /ROOT_DOCS/,
    distinct: "",
    status: "enforced",
  },
  "write.text": {
    shape: "checked-write/v1",
    authority: "plugin",
    producer: "lib/atomic.mjs",
    forbid: /writeTextAtomic\(/,
    distinct: "",
    status: "enforced",
  },
  "limits.page": {
    shape: "page-limit/v1",
    authority: "plugin",
    producer: "lib/limits.mjs",
    forbid: null,
    distinct: "",
    status: "enforced",
  },
  "registries": {
    shape: "name-list/v1",
    authority: "plugin",
    producer: "lib/tool-face.mjs",
    forbid: null,
    distinct: "",
    status: "enforced",
  },
};
