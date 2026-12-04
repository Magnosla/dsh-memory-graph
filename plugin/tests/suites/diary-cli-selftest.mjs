// diary.mjs（CLI）的自检接入底座：diary-selftest.mjs 原先是独立脚本，靠人记得跑。
// 这里只包一层（全绿才算过），用例本身仍在 diary-selftest.mjs。
import { check, PLUGIN } from "../harness.mjs";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const covers = ["diary.mjs"];

export async function run() {
  const log = join(tmpdir(), `diary-cli-${process.pid}-${Math.random().toString(16).slice(2)}.log`);
  const fd = openSync(log, "w");
  let status = null;
  try {
    status = spawnSync(process.execPath, [join(PLUGIN, "tests", "diary-selftest.mjs")], {
      stdio: ["ignore", fd, fd],
      cwd: PLUGIN,
    }).status;
  } finally {
    closeSync(fd);
  }
  const text = readFileSync(log, "utf8");
  rmSync(log, { force: true });
  const last = text.trim().split(/\r?\n/).slice(-1)[0] ?? "";
  check("diary-selftest 全绿", status === 0, `exit=${status} ${last}`);
}
