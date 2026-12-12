// decl 套件：批 A 报告模式的回归入口。
// 本套件只跑五组 checks（引擎红例、身份卡、失败路径、配置面、孔卡），不产清单、不判红——
// 清单是 `node tests/decl-engine.mjs --only=... --out=...` 的产物（报告模式）。
// 另加一条接入点双射：DECL_POINTS ↔ tests/decl/*.mjs（目录里多一个文件没登记 → 静默不跑）。
// 注册在集成时由主会话完成：lib/suite-names.mjs + tests/suite-list.mjs。
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../harness.mjs";
import { checks as engineChecks } from "../decl-engine.test.mjs";
import * as identityCard from "../decl/identity-card.mjs";
import * as failurePath from "../decl/failure-path.mjs";
import * as config from "../decl/config.mjs";
import * as holes from "../decl/holes.mjs";
import { DECL_POINTS } from "../../immunity/tables/decl-points.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 接入点双射（纯函数，可注入合成输入做红例）：
 *   no-decl = 目录里有、名单里没有（新增 tests/decl/foo.mjs 但忘了登记 → 静默不跑）；
 *   no-live = 名单里有、目录里没有（登记了不存在的接入点）。
 * files 传目录里的文件名（如 ["config.mjs","identity-card.lock.json"]）；只认 *.mjs，忽略 *.lock.json。
 */
export function declPointDrift({ names, files }) {
  const declared = new Set(names);
  const actual = new Set(
    files
      .filter((file) => file.endsWith(".mjs"))
      .map((file) => file.slice(0, -".mjs".length)),
  );
  const noDecl = [...actual].filter((name) => !declared.has(name)).sort();
  const noLive = [...declared].filter((name) => !actual.has(name)).sort();
  return { noDecl, noLive };
}

export const covers = [
  "tests/decl-engine.mjs",
  "tests/decl-engine.test.mjs",
  "tests/decl/identity-card.mjs",
  "tests/decl/identity-card.lock.json",
  "tests/decl/failure-path.mjs",
  "tests/decl/failure-path.lock.json",
  "tests/decl/config.mjs",
  "tests/decl/holes.mjs",
  "tests/holes-scan.mjs",
  "immunity/tables/holes.mjs",
  "lib/decl-scan.mjs",
  "lib/switch-check.mjs",
  "immunity/tables/decl-points.mjs",
];

export async function run() {
  const groups = [
    ["引擎", engineChecks],
    ["身份卡", identityCard.checks],
    ["失败路径", failurePath.checks],
    ["配置", config.checks],
    ["孔卡", holes.checks],
  ];
  for (const [label, checks] of groups) {
    for (const [name, fn] of checks) {
      try {
        const result = await fn();
        check(name, result !== false);
      } catch (error) {
        check(name, false, `${label}：${String(error?.message ?? error)}`);
      }
    }
  }

  // 接入点双射：名单在 immunity/tables/decl-points.mjs，文件在 tests/decl/*.mjs。
  const files = readdirSync(join(HERE, "..", "decl"));
  const drift = declPointDrift({ names: DECL_POINTS, files });
  check(
    "decl 接入点：DECL_POINTS ↔ tests/decl 目录（no-decl/no-live 为空）",
    drift.noDecl.length === 0 && drift.noLive.length === 0,
    `no-decl：${drift.noDecl.join(",") || "无"}；no-live：${drift.noLive.join(",") || "无"}`,
  );
}
