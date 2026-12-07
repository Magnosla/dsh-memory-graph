// 重载观测（写端）：失败标记 + 事件流水。gate / reload.mjs 写，插件读（健康行显示）。
//
// 拥有：<data>/reload-failure.json（最近一次未解决的重载失败）与 <data>/hmr-events.jsonl（流水）。
// 不拥有：重载触发与判定（gate.mjs、reload.mjs）；读法与话术（lib/reload-monitor.mjs）。
// 依赖：lib/atomic（覆盖写走 checked 入口）、lib/text-io（追加）、lib/reload-monitor（读）。
// 契约：createReloadMonitor({ root }) → { failureLine, readFailure, writeFailure, clearFailure, appendEvent }；
//       写操作失败不抛——观测失败不能反过来让重载失败。
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileSha, writeTextAtomicChecked } from "../lib/atomic.mjs";
import { appendText } from "../lib/text-io.mjs";
import {
  EVENTS_FILE,
  failureLine,
  failurePath,
  readFailure as readFailureOf,
} from "../lib/reload-monitor.mjs";

export function createReloadMonitor({ root }) {
  const failureLineOf = () => failureLine(readFailureOf(root));
  return {
    failureLine: failureLineOf,
    readFailure: () => readFailureOf(root),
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
        appendText(join(root, EVENTS_FILE), `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
      } catch {
        // 流水是观测面，写不进去不能成为重载失败的原因。
      }
    },
  };
}
