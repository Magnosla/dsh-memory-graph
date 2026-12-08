// 重载观测（写端）：失败标记 + 事件流水。gate / reload.mjs 写，插件读（健康行显示）。
//
// 拥有：<data>/reload-failure.json（最近一次未解决的重载失败）与 <data>/hmr-events.jsonl（流水）。
// 不拥有：重载触发与判定（gate.mjs、reload.mjs）；读法与话术（lib/reload-monitor.mjs）。
// 依赖：lib/atomic（覆盖写走 checked 入口）、lib/text-io（追加）、lib/reload-monitor（读）。
// 契约：createReloadMonitor({ root }) → { failureLine, readFailure, writeFailure, clearFailure, appendEvent }；
//       写操作失败不抛——观测失败不能反过来让重载失败。
import { existsSync, rmSync } from "../lib/fs-kernel.mjs";
import { join } from "node:path";
import { fileSha, replaceText, writeTextAtomicChecked } from "../lib/atomic.mjs";
import { readText } from "../lib/text-io.mjs";
import {
  EVENTS_FILE,
  failureLine,
  failurePath,
  readFailure as readFailureOf,
} from "../lib/reload-monitor.mjs";

/** 事件流水只留最近这么多条（2026-12-08 / H7）：它是观测面，不是审计账本，涨到几万行只会拖慢读。 */
const EVENTS_MAX = 100;

export function createReloadMonitor({ root }) {  const failureLineOf = () => failureLine(readFailureOf(root));
  return {
    failureLine: failureLineOf,
    readFailure: () => readFailureOf(root),
    // 2a-3（2026-12-08 已归类）：观测面，只关心最新一份；覆盖谁都不影响行为（准 → 整份替换）。
    writeFailure(data) {
      const path = failurePath(root);
      try {
        writeTextAtomicChecked(path, `${JSON.stringify(data)}\n`, fileSha(path), { backup: false });
      } catch {
        // 标记写不进去，健康行就没有提醒；不阻断重载流程本身。
      }
    },
    clearFailure() {
      try {
        if (existsSync(failurePath(root))) rmSync(failurePath(root), { force: true });
      } catch {
        // 清不掉不影响下一次；失败标记最多让健康行多一句。
      }
    },
    appendEvent(event) {
      try {
        const path = join(root, EVENTS_FILE);
        // 2026-12-08（H7）：原先只追加、无轮转，长期驻留按月涨。写前截尾到最近 100 条。
        const kept = [];
        if (existsSync(path)) {
          try {
            const lines = readText(path).split(/\r?\n/).filter((line) => line.trim() !== "");
            kept.push(...lines.slice(-(EVENTS_MAX - 1)));
          } catch {
            // 读不回来就重开一份：流水是观测面，不值得让它把重载拖住。
          }
        }
        kept.push(JSON.stringify({ ts: new Date().toISOString(), ...event }));
        replaceText(path, `${kept.join("\n")}\n`, { backup: false });
      } catch {
        // 流水是观测面，写不进去不能成为重载失败的原因。
      }
    },
  };
}
