#!/usr/bin/env node
// 金丝雀清单的写盘 CLI。白名单/归因那套已随免疫系统在 2026-11-23 删除。
//
//   node tables.mjs self-check   重新生成 tests/self-check.json（金丝雀哈希与条数）
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { replaceText } from "./lib/atomic.mjs";
import { canarySha } from "./lib/state-read.mjs";
import { CANARIES } from "./tests/verify/canaries.mjs";
import { enforceCli } from "./lib/cli-args.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF_CHECK_PATH = join(HERE, "tests", "self-check.json");
const TABLES_SPEC = {
  flags: [],
  positionals: [{ name: "rest", rest: true }],
};
const CLI = enforceCli(process.argv.slice(2), TABLES_SPEC);
const argv = CLI.rest;

function runSelfCheck() {
  // 金丝雀哈希的口径在 lib/state-read.mjs 的 canarySha（mutate-check 启动自检也调它）。
  const sha256 = canarySha(join(HERE, "tests", "verify", "canaries.mjs"));
  const body = { canaries: CANARIES.length, sha256 };
  // 2a-3（2026-12-08 已归类，2026-12-10 PS-7 合并）：唯一写者是本 CLI，内容只由 canaries 哈希决定（准 → 整份替换），
  // 走整份替换的唯一实现 replaceText（写前现取 sha 与自己比不是代际校验）。
  try {
    replaceText(SELF_CHECK_PATH, `${JSON.stringify(body, null, 2)}\n`, { backup: false });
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
