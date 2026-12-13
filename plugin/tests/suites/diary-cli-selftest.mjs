// diary.mjs（CLI）的自检接入底座：diary-selftest.mjs 原先是独立脚本，靠人记得跑。
// 这里只包一层（全绿才算过），用例本身仍在 diary-selftest.mjs。
import { check, PLUGIN } from "../harness.mjs";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const covers = ["diary.mjs"];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "diary-selftest 全绿",
    ],
    run: async () => {
      await prologue();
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
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
