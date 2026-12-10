// 双击确认：写/编辑的提案内容里出现某契约值的生产者调用，但目标文件不在该值的 refs 里时，
// 第一次拒（理由就是告警），同一内容 5 分钟内原样再发一次才放行。
//
// 不拥有：refs 数据（lib/contracts.mjs）、窗口判定（lib/retry-gate.mjs）、
//         文件相对路径（组合根注入 relOf）、文件内容对账（static-guards 的 call-sites）。
// 局限：只认「导出名 + (」的直接调用；改名/回调/动态属性看不到——和 call-sites 同一盲区。
import { OUTPUTS } from "./contracts.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { parseArgs, pathArg } from "./guard-args.mjs";
import { WORKSPACE_ROOT_MISSING, resolveTarget, workspaceRootProvider } from "./guard-path.mjs";
import { readText } from "./text-io.mjs";

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 2026-12-08（G5）：票的键用**全文**，不再用 djb2 指纹——32 位哈希相撞时第二次未告警就放行。
 *  代价是这条内容在窗口内留 5 分钟，比放行一次「第二生产者」便宜。 */
const ticketOf = (rel, text) => `${rel}\u0000${text}`;

/** 某个导出名在文本里的调用次数（文本只用于「新增了没有」的比较）。 */
function countCalls(text, exportName) {
  return (String(text).match(new RegExp(`\\b${escapeRe(exportName)}\\s*\\(`, "g")) ?? []).length;
}

export function createDupCallGuard({ workspaceRoot = "", relOf = () => "", now = () => Date.now(), read = readText } = {}) {
  const gate = createRetryGate({ now });
  // 2026-12-09（HS-6）：每次调用现取宿主工作区根，不在构造期锁值、不推插件树。
  const root = workspaceRootProvider(workspaceRoot);
  const rows = Object.entries(OUTPUTS).filter(
    ([, def]) => typeof def?.export === "string" && def.export !== "",
  );

  /** 从一次执行里取出参数/绝对路径/插件相对路径/本次写入文本；不归本守卫管返回 null。 */
  function targetOf(execution) {
    if (execution?.name !== "edit" && execution?.name !== "write") return null;
    const args = parseArgs(execution.arguments);
    if (args === undefined) return null;
    const raw = pathArg(args);
    if (raw.trim() === "") return null;
    // 2026-12-10（M-01）：取值器收 execution——基准是这一次调用所属会话的目录（get(session)）。
    const abs = resolveTarget(raw, { workspaceRoot: root(execution) });
    if (abs === null) return { rootMissing: true }; // 相对路径且服务缺失：交回调用方 fail-closed
    // 只管插件里的生产代码，不管测试/备份/插件树外。
    const rel = relOf(abs);
    if (rel === "" || rel.startsWith("tests/") || rel.startsWith("backups/")) return null;
    const text = execution.name === "write" ? String(args.content ?? "") : String(args.new_string ?? "");
    if (text.trim() === "") return null;
    return { args, abs, rel, text };
  }

  const guard = function dupCallGuard(execution) {
    const target = targetOf(execution);
    if (target === null) return undefined;
    if (target.rootMissing === true) return WORKSPACE_ROOT_MISSING;
    const { args, abs, rel, text } = target;
    // 2026-12-07：只拦「新增」。write 对比旧文件全文，edit 对比被替换的片段；
    // 旧内容里本来就有的调用不重复告警（避免日常编辑被误拒）。
    const before =
      execution.name === "write"
        ? (() => {
            try {
              return read(abs);
            } catch {
              return "";
            }
          })()
        : String(args.old_string ?? "");

    const hit = rows.find(([id, def]) => {
      if (rel === def.producer) return false;
      const declared = Array.isArray(def.refs) && def.refs.some((ref) => String(ref?.file ?? "") === rel);
      return !declared && countCalls(text, def.export) > countCalls(before, def.export);
    });
    if (hit === undefined) return undefined;
    const [id, def] = hit;
    if (gate.confirmed(ticketOf(rel, text))) return undefined;
    return (
      `等价用途警告：${rel} 写入了 ${id} 的生产者 ${def.export}()，但该文件不在 lib/contracts.mjs 的 refs 里。` +
      "若确认要新增，请原样再发一次（5 分钟内）；否则复用现有调用，或把这段收成一个函数。"
    );
  };
  /** 动作有结果后结算这张票（post-execute 调）：成功删；可重试失败退回 pending。 */
  guard.settle = (execution, ok = true) => {
    const target = targetOf(execution);
    if (target === null || target.rootMissing === true) return;
    gate.settle(ticketOf(target.rel, target.text), ok);
  };
  return guard;
}
