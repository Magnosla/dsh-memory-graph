#!/usr/bin/env node
// 金丝雀清单的写盘 CLI。白名单/归因那套已随免疫系统在 2026-11-23 删除。
//
//   node tables.mjs self-check   重新生成 tests/self-check.json（金丝雀哈希与条数）
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readBytes } from "./lib/text-io.mjs";
import { fileSha, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { CANARIES } from "./tests/verify/canaries.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF_CHECK_PATH = join(HERE, "tests", "self-check.json");
const argv = process.argv.slice(2);

function runSelfCheck() {
  const bytes = readBytes(join(HERE, "tests", "verify", "canaries.mjs"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const body = { canaries: CANARIES.length, sha256 };
  // 2a-3（2026-12-08 已归类）：唯一写者是本 CLI，内容只由 canaries 哈希决定（准 → 整份替换）。
  try {
    writeTextAtomicChecked(SELF_CHECK_PATH, `${JSON.stringify(body, null, 2)}\n`, fileSha(SELF_CHECK_PATH), {
      backup: false,
    });
  } catch (error) {
    // 2026-12-07：STALE_FILE 用一句话说清，不甩堆栈。
    console.error(
      `没写 self-check.json：${error?.code === "STALE_FILE" ? "文件在你读入之后变过，重跑一次" : String(error?.message ?? error)}`,
    );
    process.exit(1);
  }
  console.log(`已写 ${SELF_CHECK_PATH}：${body.canaries} 条金丝雀，sha256=${sha256.slice(0, 12)}…`);
  process.exit(0);
}

if (argv[0] === "self-check") runSelfCheck();
else {
  console.log("用法：node tables.mjs self-check   重新生成 tests/self-check.json（金丝雀哈希与条数）");
  process.exit(2);
}
