// 守卫收口：一个支撑器官创建全部守卫（顺序、依赖、清单都在这里）。
//
// 不拥有：守卫的判定逻辑（lib/*-guard）、注册动作（index）、宿主 ctx（R2：器官不碰 ctx）。
// 依赖：lib 的工厂 + lib/guard-face 的清单；快照 CLI 走 spawnSync（与原来 index 里那段一致）。
//
// 说明：实现留在 lib 是因为它们是无模块级状态的工厂；这里管“有哪些、按什么顺序、拿什么依赖”。
// 拆成独立 bundle 的条件见 架构 D14（第二消费者 / 独立保留策略 / 独立重载），目前都没到。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { GUARD_FACE } from "../lib/guard-face.mjs";
import { workspaceRootOf } from "../lib/guard-path.mjs";
import { createWriteGuard } from "../lib/write-guard.mjs";
import { createBackupGuard } from "../lib/backup-guard.mjs";
import { createReloadGuard } from "../lib/reload-guard.mjs";
import { createPwshGuard } from "../lib/pwsh-guard.mjs";
import { createPluginManagerGuard } from "../lib/plugin-manager-guard.mjs";
import { createDocsBackupGuard } from "../lib/docs-backup.mjs";
import { createRecallGate } from "../lib/recall-gate.mjs";
import { createDocGuard } from "../lib/doc-guard.mjs";
import { createChangelogGuard } from "../lib/changelog-guard.mjs";

/**
 * @param {{ pluginDir: string, patchPath?: string, backupEdit?: Function | null,
 *          usage: object, review?: object | null }} deps
 * @returns {{ list: () => Function[], byName: (name: string) => Function | undefined,
 *            noteWritten: (exec: object) => void, dropRead: (exec: object) => void }}
 */
export function createGuards({ pluginDir, patchPath = "", backupEdit = null, usage, review = null, workspaceRoot = "" } = {}) {
  const snapshotFn = () => {
    const out = spawnSync(process.execPath, [join(pluginDir, "immunity", "snapshot.mjs")], { stdio: "ignore" });
    if (out.status !== 0) throw new Error(`快照 CLI 退出码 ${out.status}`);
  };
  // 路径归一只有一份（lib/guard-path.mjs）：相对 file_path 的解析基准＝工作区根。
  // 2026-12-04（审计·批 1 第 4 条）：基准优先由宿主显式给出（index 传 workspaceRoot）；
  // 取不到才退回「插件树上三层」——那是按本地布局碰巧正确的推断，不是契约。
  const root = workspaceRoot !== "" ? workspaceRoot : workspaceRootOf(pluginDir);
  // 2026-12-05（M-5）：write 守卫也拿同一个 root。原先它自己再推一次「树上三层」，
  // 宿主给出别的工作目录时，同一个相对路径在各守卫里会落到不同基准。
  const writeGuard = createWriteGuard({ pluginDir, backupEdit, workspaceRoot: root });
  const creators = {
    "write-guard": () => writeGuard,
    "backup-guard": () =>
      createBackupGuard({
        markerPath: join(pluginDir, ".gate-marker"),
        pluginDir,
        backupsDir: join(pluginDir, "backups"),
        // B 案：运行时只读状态；拍快照与置标由工作台 CLI 完成（运行时不许写状态）。
        snapshotFn,
      }),
    "reload-guard": () =>
      createReloadGuard({
        pluginDir,
        baselinePath: join(pluginDir, ".gate-baseline.json"),
        patchPath,
      }),
    "pwsh-guard": () => createPwshGuard(),
    "plugin-manager-guard": () => createPluginManagerGuard(),
    "docs-backup": () =>
      createDocsBackupGuard({
        // 归属根 `_AI协作区`（记忆系统往上一层）；解析基准是工作区根（再一层）。
        docsRoot: join(pluginDir, "..", ".."),
        workspaceRoot: root,
        // 版本目录落在插件树的 backups\docs 下（手册 §7 与 评审 §八 的唯一出处）；
        // 之前指向 `_AI协作区\.backups`，与文档/决定不符，且那棵目录不受 prune 管理。
        backupsDir: join(pluginDir, "backups"),
      }),
    "recall-gate": () => createRecallGate({ usage, review }),
    "doc-guard": () => createDocGuard({ docsDir: join(pluginDir, ".."), pluginDir, workspaceRoot: root }),
    "changelog-guard": () =>
      createChangelogGuard({ changelogPath: join(pluginDir, "..", "变更记录.md"), workspaceRoot: root }),
  };
  const names = GUARD_FACE.map((entry) => entry.name);
  const missing = names.filter((name) => creators[name] === undefined);
  const extra = Object.keys(creators).filter((name) => !names.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `守卫清单与创建表不一致：清单多出 ${missing.join("、") || "（无）"}，创建表多出 ${extra.join("、") || "（无）"}。`,
    );
  }
  const created = names.map((name) => ({ name, guard: creators[name]() }));
  return {
    list: () => created.map((item) => item.guard),
    byName: (name) => created.find((item) => item.name === name)?.guard,
    noteWritten: (exec) => {
      try {
        writeGuard.noteWritten(exec);
      } catch {
        // 记不上不影响写结果；下一次 write 仍按「没读过」拒。
      }
    },
    dropRead: (exec) => {
      try {
        writeGuard.dropRead(exec);
      } catch {
        // 撤不掉就留着：下一次 write 会按「没读过」拒——多拒一次，不放行没读过的覆写。
      }
    },
  };
}
