// 双击确认：写/编辑的提案内容里出现某契约值的生产者调用，但目标文件不在该值的 refs 里时，
// 第一次拒（理由就是告警），同一内容 5 分钟内原样再发一次才放行。
//
// 不拥有：refs 数据（lib/contracts.mjs）、窗口判定（lib/retry-gate.mjs）、
//         文件相对路径（组合根注入 relOf）、文件内容对账（static-guards 的 call-sites）。
// 局限：只认「导出名 + (」的直接调用；改名/回调/动态属性看不到——和 call-sites 同一盲区。
import { OUTPUTS } from "./contracts.mjs";
import { createRetryGate } from "./retry-gate.mjs";
import { parseArgs, pathArg } from "./guard-args.mjs";
import { resolveTarget } from "./guard-path.mjs";
import { readText } from "./text-io.mjs";

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 内容指纹：只用来做「同内容」的键，不做安全用途。 */
function textHash(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
  return hash.toString(16);
}

/** 某个导出名在文本里的调用次数（文本只用于「新增了没有」的比较）。 */
function countCalls(text, exportName) {
  return (String(text).match(new RegExp(`\\b${escapeRe(exportName)}\\s*\\(`, "g")) ?? []).length;
}

export function createDupCallGuard({ workspaceRoot = "", relOf = () => "", now = () => Date.now(), read = readText } = {}) {
  const gate = createRetryGate({ now });
  const rows = Object.entries(OUTPUTS).filter(
    ([, def]) => typeof def?.export === "string" && def.export !== "",
  );

  return function dupCallGuard(execution) {
    if (execution?.name !== "edit" && execution?.name !== "write") return undefined;
    const args = parseArgs(execution.arguments);
    if (args === undefined) return undefined;
    const raw = pathArg(args);
    if (raw.trim() === "") return undefined;
    const abs = resolveTarget(raw, { workspaceRoot });
    if (abs === null) return undefined;
    const rel = relOf(abs);
    // 只管插件里的生产代码，不管测试/备份/插件树外。
    if (rel === "" || rel.startsWith("tests/") || rel.startsWith("backups/")) return undefined;
    const text = execution.name === "write" ? String(args.content ?? "") : String(args.new_string ?? "");
    if (text.trim() === "") return undefined;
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
    if (gate.confirmed(`${rel}\u0000${textHash(text)}`)) return undefined;
    return (
      `等价用途警告：${rel} 写入了 ${id} 的生产者 ${def.export}()，但该文件不在 lib/contracts.mjs 的 refs 里。` +
      "若确认要新增，请原样再发一次（5 分钟内）；否则复用现有调用，或把这段收成一个函数。"
    );
  };
}
