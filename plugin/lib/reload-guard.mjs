// 重载守卫：树与最近一次 gate 的 baseline 不一致时，拒绝一切“会让磁盘代码上线”的动作。
// 停用（enabled:false）**不豁免**（2026-12-02）：逃生口交给宿主 UI——agent 侧的 set_plugin
// 由 plugin-manager-guard 全拒，这里的旧分支从未真正放行过，留着只会误导人。
//
// 2026-12-01：plugin_reload 工具下线——重载改为 gate 绿后自动做；手改 patch 仍留作应急，
// 但加**首回警告**：第一次 edit 打到 patch → 拒，指向 gate / CLI；5 分钟内同一 agent + 同一路径
// 再发一次 → 放行（之后仍过 baseline 检查）。第一次就拒，是为了让“跑 gate”成为默认路径，
// 而不是靠我记得。
// 2026-12-02：窗口判定在 lib/retry-gate.mjs。
// 2026-12-07：树哈希由组合根注入（currentTree 谓词），守卫不拿 pluginDir——自己推树的原料没有了。
// 2026-12-10：票开始结算（此前只进不出）。确认闸 2026-12-08 起是两相位，没有 settle 的票会一直
//   挂在 armed，窗口内同键重发全被拒，而告警还在教人「再发一次」——现场四连发全是那句就是这么来的。
//   结算与删除确认同一语义：成功删票、ok=false 退回 pending。票键同时改用 pathKey：同一文件的
//   `/` 与 `\` 写法必须共用一张票（原先 raw toLowerCase，键与两侧的等值判据不是同一份归一）。
// 覆盖：plugin_manager 的 set_plugin（旧路径）；edit / write 改 profile 的 cordis.patch.yml。
import { existsSync } from "./fs-kernel.mjs";
import { parseArgs, pathArg } from "./guard-args.mjs";
import { baselineDiff, readBaseline } from "./state-read.mjs";
import { isProfilePatch } from "./paths.mjs";
import { pathKey } from "./guard-path.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { sessionIdOf } from "./host-text.mjs";

export function createReloadGuard({ currentTree = () => ({}), baselinePath, patchPath = "", now = () => Date.now() } = {}) {
  // 2026-12-10（P2）：patchPath 可以是「每次现取」的函数——apply 期 profileContext 可能还没
  // ACTIVE，锁成空串会让 patch 特判永远走不到（m_387e5d74）。判定时才调用。
  const patchPathOf = typeof patchPath === "function" ? patchPath : () => patchPath;
  // agent + 归一化路径 → 上次警告时间；只对手改 patch 生效。
  const gate = createRetryGate({ now });

  /** 手改 patch 的 edit；write 由 write-guard 一律拒，不在这里重复。 */
  function manualPatch(execution) {
    if (String(execution?.name ?? "") !== "edit") return null;
    const args = parseArgs(execution.arguments);
    if (args === undefined) return null;
    const target = pathArg(args).trim();
    if (target === "") return null;
    // patchPath 是宿主给的绝对路径；用 pathKey 比，兼容大小写/分隔符/\\?\ 写法。
    // 2026-12-10（P2）：判定时现取，不在守卫构造期锁值。
    const hostPatchPath = String(patchPathOf?.() ?? "");
    if (hostPatchPath !== "" && pathKey(target) === pathKey(hostPatchPath)) return target;
    return isProfilePatch(target) ? target : null;
  }

  function pluginManagerReload(execution) {
    if (String(execution?.name ?? "") !== "plugin_manager") return false;
    const args = parseArgs(execution.arguments);
    return args !== undefined && args.action === "set_plugin";
  }

  /** 票键：会话 + 归一化路径。用 pathKey（与 manualPatch 的等值判据同一份归一）：
   *  同一文件的 `/` 与 `\`、大小写、`\\?\` 写法共用一张票，否则每次换写法都从「首次」重来。 */
  function ticketKey(execution, target) {
    return `${sessionIdOf(execution?.agent)}\u0000${pathKey(target)}`;
  }

  function reloadGuard(execution) {
    const manual = manualPatch(execution);
    if (manual !== null) {
      if (!gate.confirmed(ticketKey(execution, manual))) {
        return "重载请跑 node gate.mjs：绿了会自动重载；急用可 node plugin\\reload.mjs。确认要手改 patch 的话，5 分钟内把这条再发一次。";
      }
    } else if (!pluginManagerReload(execution)) {
      return undefined;
    }
    const baseline = readBaseline(baselinePath);
    // 文件存在、却读不出：不知道树是否 gate 过，拒绝（与 reload.mjs 同一判据；此前是 fail-open）。
    if (baseline === null && existsSync(baselinePath)) {
      return "重载被拒：.gate-baseline.json 存在但读不出（坏 JSON 或形状不对）；先修好或跑 node gate.mjs --init。";
    }
    if (baseline === null) return undefined; // 没有 baseline（首次接入）时放行，由 gate --init 建立。
    const files = baseline.files;
    if (files === null || typeof files !== "object") return undefined;
    const current = currentTree();
    // 与 reload.mjs 同一条判据：差异由 lib/state-read.mjs 的 baselineDiff 算（两处不再各自手写）。
    const { changed, removed } = baselineDiff(files, current);
    if (changed.length + removed.length === 0) return undefined;
    return `代码树与最近一次 gate 不一致（${changed.length} 个改动、${removed.length} 个删除）：先跑 node gate.mjs（绿了会自动重载）。`;
  }

  /** 结算一张已放行的票（由 organs/guards.mjs 的 settleExec 在 post-execute 统一调，与 pwsh-guard 同语义）：
   *  成功删票——下一次手改重新首拒；明确未执行/可重试的失败退回 pending——原窗口内重发不再警告。 */
  reloadGuard.settle = (execution, ok = true) => {
    const manual = manualPatch(execution);
    if (manual !== null) gate.settle(ticketKey(execution, manual), ok);
  };

  return reloadGuard;
}
