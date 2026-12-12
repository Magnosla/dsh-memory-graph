// 守卫收口：一个支撑器官创建全部守卫（顺序、依赖、清单都在这里）。
//
// 不拥有：守卫的判定逻辑（lib/*-guard）、注册动作（index）、宿主 ctx（R2：器官不碰 ctx）。
// 依赖：lib/guard-face 的清单 + lib/guard-path 的 isUnder/posixPath；快照 CLI 走 spawnSync（与原来 index 里那段一致）。
//
// 说明：实现留在 lib 是因为它们是无模块级状态的工厂；这里只按 face 的 needs 裁剪 sources，
// 再调用 face 的 create。加守卫＝加一行 face，不再手写第二张 creators 表（D21 的“拿什么依赖”）。
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, relative } from "node:path";
import { GUARD_FACE } from "../lib/guard-face.mjs";
import { isUnder, posixPath } from "../lib/guard-path.mjs";
import { changelogPath as changelogPathOf } from "../lib/paths.mjs";
import { treeHash } from "../lib/change-set.mjs";
import { mutationInFlight } from "../lib/mutation-lock.mjs";
import { collectCode } from "../lib/doc-refs.mjs";
import { baselinePathOf, markerPathOf } from "../lib/state-read.mjs";
import { timedOut, VERIFY_TIMEOUT_MS } from "../lib/verify/timeouts.mjs";

/**
 * @param {{ pluginDir: string, patchPath?: string | (() => string), backupEdit?: Function | null,
 *          usage: object, review?: object | null, workspaceRoot?: string | (() => string), graphPath?: string }} deps
 * @returns {{ list: () => Function[], byName: (name: string) => Function | undefined,
 *            noteWritten: (exec: object) => void, dropRead: (exec: object) => void }}
 */
export function createGuards({ pluginDir, patchPath = "", backupEdit = null, usage, review = null, workspaceRoot = "", graphPath = "", resolveDir = () => "" } = {}) {
  // 快照 CLI 的树必须跟着这里的 pluginDir/backups 走（2026-12-05 B-4）：原先两个参数被忽略，
  // CLI 自己按自身文件位置推树——测试/临时副本拍到的永远是现场插件树。
  const backupsDir = join(pluginDir, "backups");
  const snapshotFn = () => {
    const out = spawnSync(
      process.execPath,
      [join(pluginDir, "immunity", "snapshot.mjs"), "--root", pluginDir, "--backups", backupsDir],
      { stdio: "ignore", timeout: VERIFY_TIMEOUT_MS },
    );
    if (timedOut(out)) throw new Error("快照 CLI 超时：备份没拍成，别继续改树。");
    if (out.status !== 0) throw new Error(`快照 CLI 退出码 ${out.status}`);
  };
  // 路径归一只有一份（lib/guard-path.mjs）：相对 file_path 的解析基准＝工作区根。
  // 2026-12-09（HS-6）：基准只从宿主 workingDirectory 服务来，可以是「每次现取」的函数——
  // 组合根把它原样下发给各守卫，取不到时由守卫 fail-closed。这里**不做任何推断**，
  // 也不在构造期把服务值读成常量（apply 期服务可能还没 ACTIVE，见 m_387e5d74）。
  // 组合根一次备齐所有端口；每个守卫只拿 face 声明的 needs。
  const sources = {
    pluginDir,
    // 2026-12-07：守卫不拿 pluginDir——树边界/树哈希/文档代码都折成谓词或派生值注入。
    insidePluginTree: (target) => isUnder(pluginDir, target),
    mutationInFlight: () => mutationInFlight(pluginDir),
    currentTree: () => treeHash(pluginDir),
    docCode: () => collectCode(pluginDir),
    // 插件内相对路径：契约 refs 用的是这种形态；树外返回空串（守卫据此跳过）。
    relOf: (abs) => {
      const target = String(abs ?? "");
      const rel = relative(pluginDir, target);
      // 2026-12-08（T2）：跨盘时 relative 返回的是**目标绝对路径**（C:\…），不以 `..` 开头——
      // 于是 C 盘临时文件被当成插件相对路径，dup-call-guard 误拦要求双确认。
      if (isAbsolute(rel) || rel === "" || rel.startsWith("..")) return "";
      return posixPath(rel);
    },
    // 原样下发：字符串＝已确定的基准；函数＝每次使用时现取宿主服务（index 传的就是这个）。
    workspaceRoot,
    // pwsh 守卫的票键：session + 解析后的目录 + 命令。index 注入真实的 workingDirectory.get。
    resolveDir,
    graphPath,
    // 原样下发：字符串＝已确定的路径；函数＝每次使用时现取（index 传的是取值函数，
    // apply 期 profileContext 可能还没 ACTIVE）。由 reload-guard 在判定时调用。
    patchPath,
    backupEdit,
    usage,
    review,
    markerPath: markerPathOf(pluginDir),
    backupsDir,
    snapshotFn,
    baselinePath: baselinePathOf(pluginDir),
    docsRoot: join(pluginDir, "..", ".."),
    docsDir: join(pluginDir, ".."),
    changelogPath: changelogPathOf(dirname(pluginDir)),
  };
  const created = GUARD_FACE.map((entry) => {
    const missing = entry.needs.filter((key) => sources[key] === undefined);
    if (missing.length > 0) {
      throw new Error(
        `守卫 ${entry.name} 需要的依赖没提供：${missing.join("、")}（按 GUARD_FACE.needs 裁剪，不整体下发）。`,
      );
    }
    const deps = Object.fromEntries(entry.needs.map((key) => [key, sources[key]]));
    return { name: entry.name, guard: entry.create(deps) };
  });
  const byName = (name) => created.find((item) => item.name === name)?.guard;
  return {
    list: () => created.map((item) => item.guard),
    byName,
    noteWritten: (exec) => {
      try {
        byName("write-guard")?.noteWritten(exec);
      } catch {
        // 记不上不影响写结果；下一次 write 仍按「没读过」拒。
      }
    },
    dropRead: (exec) => {
      try {
        byName("write-guard")?.dropRead(exec);
      } catch {
        // 撤不掉就留着：下一次 write 会按「没读过」拒——多拒一次，不放行没读过的覆写。
      }
    },
    /**
     * 动作成功后结算票据（2026-12-08 / G4）：放行不再顺手清票，只有这里清——这样「同一次调用
     * 随后被下游守卫拒掉」时确认不会被白白消耗。没有 settle 的守卫直接跳过。
     */
    settleExec: (exec, ok = true) => {
      for (const name of ["pwsh-guard", "dup-call-guard", "reload-guard", "mutation-guard"]) {
        try {
          byName(name)?.settle?.(exec, ok);
        } catch {
          // 结算失败只影响「下次要不要再确认一次」，不影响本次结果。
        }
      }
      // 2026-12-12：selftest-guard 与 mutation-guard 同族，单独结算（不动上面那行锚点 M814）。
      try {
        byName("selftest-guard")?.settle?.(exec, ok);
      } catch {
        // 同上：结算失败不影响本次结果。
      }
    },
  };
}
