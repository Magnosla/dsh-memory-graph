// 守卫清单：名字、实现文件、工厂、构造依赖键、一句话用途——唯一出处。
//
// 守卫的实现仍在 lib/*-guard.mjs（无模块级状态的工厂）；这张表回答“有哪些、按什么顺序、
// 拿什么依赖、由谁创建”。organs/guards.mjs 只按 `needs` 裁剪 sources 并调用 `create`；
// index 只做一次注册循环；guards 套件核对“清单 ↔ 盘上文件 ↔ 创建集合”三向一致。
//
// 不拥有：守卫的实现、注册动作（index）、门的判定。
// 依赖：各守卫工厂（同层）；不碰宿主、不读盘。
import { createWriteGuard } from "./write-guard.mjs";
import { createBackupGuard } from "./backup-guard.mjs";
import { createPwshGuard } from "./pwsh-guard.mjs";
import { createPluginManagerGuard } from "./plugin-manager-guard.mjs";
import { createReloadGuard } from "./reload-guard.mjs";
import { createMutationGuard } from "./mutation-guard.mjs";
import { createSelftestGuard } from "./selftest-guard.mjs";
import { createRecallGate } from "./recall-gate.mjs";
import { createDocsBackupGuard } from "./docs-backup.mjs";
import { createDocGuard } from "./doc-guard.mjs";
import { createChangelogGuard } from "./changelog-guard.mjs";
import { createDupCallGuard } from "./dup-call-guard.mjs";
import { createGlobGuard } from "./glob-guard.mjs";

export const GUARD_FACE = [
  {
    name: "write-guard",
    file: "lib/write-guard.mjs",
    create: createWriteGuard,
    needs: ["insidePluginTree", "mutationInFlight", "backupEdit", "workspaceRoot", "graphPath"],
    purpose: "写前必读；写完未变的文件可再写；记忆图/配置不可手改",
  },
  {
    name: "backup-guard",
    file: "lib/backup-guard.mjs",
    create: createBackupGuard,
    needs: ["markerPath", "insidePluginTree", "workspaceRoot", "backupsDir", "snapshotFn"],
    purpose: "改插件树前先拍整批快照",
  },
  { name: "pwsh-guard", file: "lib/pwsh-guard.mjs", create: createPwshGuard, needs: ["resolveDir"], purpose: "拦命令位置嵌套 shell 与三种删除形态" },
  {
    name: "plugin-manager-guard",
    file: "lib/plugin-manager-guard.mjs",
    create: createPluginManagerGuard,
    needs: [],
    purpose: "拦 plugin_manager 写 profile 配置",
  },
  // 2026-12-02 换序：reload-guard 原先在 plugin-manager-guard 之前，于是 `set_plugin` + 脏树时
  // 先出「先跑 gate」，把更准的「写操作禁用」吞掉；docs-backup 原在 recall-gate 之前，
  // 被 recall-gate 拒掉的文档 edit 也已经留了版。
  {
    name: "reload-guard",
    file: "lib/reload-guard.mjs",
    create: createReloadGuard,
    needs: ["currentTree", "baselinePath", "patchPath"],
    purpose: "树≠gate baseline 时拒绝重载；手改 patch 首回警告",
  },
  {
    name: "recall-gate",
    file: "lib/recall-gate.mjs",
    create: createRecallGate,
    needs: ["usage", "review"],
    purpose: "本回合没回顾就拦写类工具",
  },
  // 2026-12-10：变异守卫是策略性减速（不是安全拦截）：排在 recall-gate 之后——ps 调用未检索时
  // 先由召回门拒，票不会被下游拒绝白白挂成 armed；也不抢 pwsh-guard 的嵌套 shell / 删除确认位。
  {
    name: "mutation-guard",
    file: "lib/mutation-guard.mjs",
    create: createMutationGuard,
    needs: ["resolveDir"],
    purpose: "手跑 tests/mutate-check.mjs 先警告一次（默认走 gate）",
  },
  {
    name: "selftest-guard",
    file: "lib/selftest-guard.mjs",
    create: createSelftestGuard,
    needs: ["resolveDir"],
    purpose: "手跑无参数全量 tests/selftest.mjs 先警告一次（默认走 gate）",
  },
  {
    name: "docs-backup",
    file: "lib/docs-backup.mjs",
    create: createDocsBackupGuard,
    needs: ["docsRoot", "workspaceRoot", "backupsDir"],
    purpose: "改文档前留旧版（每文件 10 版）",
  },
  {
    name: "doc-guard",
    file: "lib/doc-guard.mjs",
    create: createDocGuard,
    needs: ["docsDir", "workspaceRoot", "docCode"],
    purpose: "写文档前重算标签/日期/勾选/开放标题",
  },
  {
    name: "changelog-guard",
    file: "lib/changelog-guard.mjs",
    create: createChangelogGuard,
    needs: ["changelogPath", "workspaceRoot"],
    purpose: "变更记录只许 CLI 写",
  },
  {
    name: "dup-call-guard",
    file: "lib/dup-call-guard.mjs",
    create: createDupCallGuard,
    needs: ["workspaceRoot", "relOf"],
    purpose: "写/编辑新增未声明的生产者调用时，先拒一次（双击确认）",
  },
  // 2026-12-13：glob 的 pattern 守卫（执行前）。只认 glob 调用，与其它守卫的工具面互不相交，
  // 所以位置放在末尾；它不拦写类工具，也不会抢召回门/删除确认的位置。
  {
    name: "glob-guard",
    file: "lib/glob-guard.mjs",
    create: createGlobGuard,
    needs: [],
    purpose: "拦 pattern 里没有字面量、又没给 path 的 glob（会列全树）",
  },
];
