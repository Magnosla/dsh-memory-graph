// 守卫清单：名字、实现文件、一句话用途——唯一出处。
//
// 守卫的实现仍在 lib/*-guard.mjs（无模块级状态的工厂）；这张表只回答“有哪些、按什么顺序、
// 由谁创建”。organs/guards.mjs 按它创建，index 只做一次注册循环；guards 套件核对
// “清单 ↔ 盘上文件 ↔ createGuards 的创建集合”三向一致。
//
// 不拥有：守卫的实现、注册动作（index）、门的判定。
// 依赖：无。纯数据。
export const GUARD_FACE = [
  { name: "write-guard", file: "lib/write-guard.mjs", purpose: "写前必读；写完未变的文件可再写；记忆图/配置不可手改" },
  { name: "backup-guard", file: "lib/backup-guard.mjs", purpose: "改插件树前先拍整批快照" },
  { name: "pwsh-guard", file: "lib/pwsh-guard.mjs", purpose: "拦 pwsh 文本 I/O 与已知 5.1 陷阱" },
  { name: "plugin-manager-guard", file: "lib/plugin-manager-guard.mjs", purpose: "拦 plugin_manager 写 profile 配置" },
  // 2026-12-02 换序：reload-guard 原先在 plugin-manager-guard 之前，于是 `set_plugin` + 脏树时
  // 先出「先跑 gate」，把更准的「写操作禁用」吞掉；docs-backup 原在 recall-gate 之前，
  // 被 recall-gate 拒掉的文档 edit 也已经留了版。
  { name: "reload-guard", file: "lib/reload-guard.mjs", purpose: "树≠gate baseline 时拒绝重载；手改 patch 首回警告" },
  { name: "recall-gate", file: "lib/recall-gate.mjs", purpose: "本回合没回顾就拦写类工具" },
  { name: "docs-backup", file: "lib/docs-backup.mjs", purpose: "改文档前留旧版（每文件 10 版）" },
  { name: "doc-guard", file: "lib/doc-guard.mjs", purpose: "写文档前重算标签/日期/勾选/开放标题" },
  { name: "changelog-guard", file: "lib/changelog-guard.mjs", purpose: "变更记录只许 CLI 写" },
];
