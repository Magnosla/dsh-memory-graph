// decl 套件：批 A 报告模式的回归入口。
// 本套件只跑五组 checks（引擎红例、身份卡、失败路径、配置面、职责声明），不产清单、不判红——
// 清单是 `node tests/decl-engine.mjs --only=... --out=...` 的产物（报告模式）。
// 另加一条接入点双射：DECL_POINTS ↔ tests/decl/*.mjs（目录里多一个文件没登记 → 静默不跑）。
// 注册在集成时由主会话完成：lib/suite-names.mjs + tests/suite-list.mjs。
//
// 2026-12-13（P3）：拆成验证块（blocks）。run() = prologue + 顺序块。
// 失败路径的 26 条按代价分三段：keys（16，合成源码）、shapes（7，canary 形状，M690–M693 落这里）、
// tree（3，全生产树扫描）。tree 块只做一次 live({}) 并注入给两条「生产树」断言（原来各扫一次）。
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../harness.mjs";
import { checks as engineChecks } from "../decl-engine.test.mjs";
import * as identityCard from "../decl/identity-card.mjs";
import * as failurePath from "../decl/failure-path.mjs";
import * as config from "../decl/config.mjs";
import * as boundaryPoints from "../decl/boundary-points.mjs";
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
  "immunity/tables/locks/identity-card.lock.json",
  "tests/decl/failure-path.mjs",
  "immunity/tables/locks/failure-path.lock.json",
  "immunity/tables/locks/failure-path.d/c21b-inject-read.json",
  "immunity/tables/locks/failure-path.d/diary-cli.json",
  "immunity/tables/locks/failure-path.d/domains-tools.json",
  "immunity/tables/locks/failure-path.d/empty-gates.json",
  "immunity/tables/locks/failure-path.d/lib.json",
  "immunity/tables/locks/failure-path.d/organs.json",
  "immunity/tables/locks/failure-path.d/return-empty.json",
  "immunity/tables/locks/failure-path.d/swallowed-catch.json",
  "tests/decl/config.mjs",
  "tests/decl/boundary-points.mjs",
  "tests/boundary-points-scan.mjs",
  "immunity/tables/boundary-points.mjs",
  "lib/decl-scan.mjs",
  "lib/switch-check.mjs",
  "immunity/tables/decl-points.mjs",
];

// —— 共享前置（懒缓存，块自足运行时不依赖别的块） ——
let declDirFiles = null;
async function prologue() {
  if (declDirFiles === null) declDirFiles = readdirSync(join(HERE, "..", "decl"));
}

// 全树 live 表懒缓存：只有 tree 块用；canary 块（--block）不会触发它。
let liveCache = null;
const liveOnce = () => {
  if (liveCache === null) liveCache = failurePath.live({});
  return liveCache;
};

/** 按原顺序跑一组 check；返回 false 算失败，抛错只记这一条（与原 run() 同口径）。 */
async function runChecks(label, checks) {
  for (const [name, fn] of checks) {
    try {
      check(name, (await fn()) !== false);
    } catch (error) {
      check(name, false, `${label}：${String(error?.message ?? error)}`);
    }
  }
}

const SHAPE_NAMES = new Set([
  "失败路径：模板字符串消息的 throw 被看见",
  "失败路径：变量重抛被看见",
  "失败路径：匿名回调里的 throw 被看见",
  "失败路径：模板字符串文本不计",
  "失败路径：变量实参 exit 被看见",
  "失败路径：catch 尾部的 return 空值被看见（非尾部不算）",
  "失败路径：catch 里 log 后继续被看见（函数内 return 不算退出）",
]);
const isTreeCheck = (name) => name.includes("anchor↔源码") || name.includes("生产树");

const failureKeys = failurePath.checks.filter(([name]) => !SHAPE_NAMES.has(name) && !isTreeCheck(name));
const failureShapes = failurePath.checks.filter(([name]) => SHAPE_NAMES.has(name));
const failureAnchor = failurePath.checks.find(([name]) => name.includes("anchor↔源码"));
const failureTree = failurePath.checks.filter(([name]) => name.includes("生产树"));

export const blocks = [
  {
    name: "D-engine",
    asserts: [
      "引擎红例①：删一条声明 → 清单出现 no-decl",
      "引擎红例②：live 漏掉一个 → 清单出现 no-live",
      "清单按 key 排序且两次序列化一致",
      "条目里的非 JSON 值被拒",
      "报告模式恒 exit 0",
      "enforce 差异非空 exit 1、无差异 exit 0",
      "清单按接入点名落盘",
    ],
    run: async () => {
      await prologue();
      await runChecks("引擎", engineChecks);
    },
  },
  {
    name: "D-identity",
    asserts: [
      "身份卡：卡集合 = 实现参数集合（readdir 全量）",
      "身份卡：卡字段闭集（tool/param/type/required/nullPolicy/consumerProbe/gate）",
      "身份卡：卡字段闭集能抓住多余/缺失字段（canary）",
      "身份卡：删一张卡 → 清单出现 no-decl",
      "身份卡：live 漏一个 → 清单出现 no-live",
      "身份卡：卡 type 与推导不符 → declared-vs-live",
      "身份卡：无闸参数 → unknown-live",
      "身份卡：nullPolicy 偏离 → declared-vs-live（canary）",
      "身份卡：enum 闸 isX(arg) → string（canary）",
      "身份卡：enum 闸 CONST.includes(item) → string（canary）",
      "身份卡：enum 闸字面量比较链 → string（canary）",
      "身份卡：正则闸不误认成 enum 闸（canary）",
      "身份卡：数组长度闸 → empty rejected（canary）",
      "身份卡：无长度闸 → 实况 accepted（空语义另记）（canary）",
      "身份卡：enum 单源（kind/provenance）",
      "身份卡：kind 改字面量 → 红（canary）",
      "身份卡：gate typeof 掉成 coerce → gate-missing（canary）",
      "身份卡：拆掉实现里的 typeof 闸 → coerce 且 gate-missing（canary）",
      "身份卡：empty 观测定三值（rejected/accepted/unknown）",
      "身份卡：empty 差异（卡 illegal、实况 accepted）→ declared-vs-live",
      "身份卡：empty 差异（卡 meaningful、实况 rejected）→ declared-vs-live",
      "身份卡：empty 政策推定单列（不折进实况）",
      "身份卡：empty 卡 equivalent 与实况一致 / 更严必红",
      "身份卡：empty 观不到判据 → unknown-live",
      "身份卡：生产树差异 0（0 条清单）",
      "身份卡：生产树参数集合与 readdir 一致",
      "身份卡：生产树无 unknown（每个参数都有推导类型）",
      "身份卡：生产树 equivalent 显式登记且与实况一致",
      "身份卡：生产树断言可红（删卡 / 改卡夹具）",
      "身份卡：新增工具参数 → no-decl（readdir canary）",
      "身份卡：识别器单源（import lib/decl-scan，无本地 gate）",
    ],
    run: async () => {
      await prologue();
      await runChecks("身份卡", identityCard.checks);
    },
  },
  {
    name: "D-failure-keys",
    asserts: [
      "失败路径：key 用内容锚与形状分型",
      "失败路径：插入一行新 throw 不动已有 key",
      "失败路径：改一行 → 一条 drifted（旧/新 key）",
      "失败路径：删一行 → no-live（无配对）",
      "失败路径：同符号同形状重复行加 ~2",
      "失败路径：key 是新形状且不含行号",
      "失败路径：注释里的形状不计",
      "失败路径：删一条已登记 key → no-decl",
      "失败路径：加一条不存在 key → no-live",
      "失败路径：缺/非法 semantic 或 check → compare 抛错",
      "失败路径：via 指向未登记 key → compare 抛错",
      "失败路径：via 自指 → compare 抛错",
      "失败路径：清单条目 JSON 可表达且 hint 非空",
      "失败路径：同 key 写进两个来源 → 抛错",
      "失败路径：分片目录不存在/空 → 按空处理",
      "失败路径：分片里的 key 不再出现在 no-decl",
    ],
    run: async () => {
      await prologue();
      await runChecks("失败路径", failureKeys);
    },
  },
  {
    name: "D-failure-shapes",
    asserts: [
      "失败路径：模板字符串消息的 throw 被看见",
      "失败路径：变量重抛被看见",
      "失败路径：匿名回调里的 throw 被看见",
      "失败路径：模板字符串文本不计",
      "失败路径：变量实参 exit 被看见",
      "失败路径：catch 尾部的 return 空值被看见（非尾部不算）",
      "失败路径：catch 里 log 后继续被看见（函数内 return 不算退出）",
    ],
    run: async () => {
      await prologue();
      await runChecks("失败路径", failureShapes);
    },
  },
  {
    name: "D-tree",
    asserts: [
      "失败路径：anchor↔源码 fail-closed（全量 <1s）",
      "失败路径：生产树：declared 集合 == live 集合",
      "失败路径：生产树：compare 为空",
    ],
    run: async () => {
      await prologue();
      if (failureAnchor !== undefined) {
        try {
          check(failureAnchor[0], (await failureAnchor[1]()) !== false);
        } catch (error) {
          check(failureAnchor[0], false, `失败路径：${String(error?.message ?? error)}`);
        }
      }
      const liveTable = liveOnce();
      for (const [name, fn] of failureTree) {
        try {
          check(name, (await fn({ liveTable })) !== false);
        } catch (error) {
          check(name, false, `失败路径：${String(error?.message ?? error)}`);
        }
      }
    },
  },
  {
    name: "D-config",
    asserts: [
      "配置：认出 config.<key> 读法",
      "配置：认出 config[\"k\"] 方括号读法",
      "配置：认出 const { … } = config 解构",
      "配置：认出 process.env 两种读法",
      "配置：注释/字符串里的 config.x 不计",
      "配置：声明缺四列 → unknown-live（合成）",
      "配置：声明表缺 reader/非对象条目抛错（合成）",
      "配置：声明有、实况无 → no-live（合成）",
      "配置：数据文件键 pattern 不在 reader → no-live（合成）",
      "配置：只有 CLI 消费者需标 intentional（合成）",
      "配置：生产树 decl/live 对拍为空",
    ],
    run: async () => {
      await prologue();
      await runChecks("配置", config.checks);
    },
  },
  {
    name: "D-holes",
    asserts: [
      "职责声明：8 类形状都能识别（合成夹具）",
      "职责声明：表空 → live 全报 no-decl（85）",
      "职责声明：假边界点 → no-live",
      "职责声明：duties 改缺一项 → unknown-live",
      "职责声明：声明多写 duty → duty-unsupported",
      "职责声明：词表外形状 → unknown-shape",
      "职责声明：真实树声明 == 实况（0 条）",
      "职责声明：表自身形状与 85 条基线",
    ],
    run: async () => {
      await prologue();
      await runChecks("职责声明", boundaryPoints.checks);
    },
  },
  {
    name: "D-bridge",
    asserts: ["decl 接入点：DECL_POINTS ↔ tests/decl 目录（no-decl/no-live 为空）"],
    run: async () => {
      await prologue();
      // 接入点双射：名单在 immunity/tables/decl-points.mjs，文件在 tests/decl/*.mjs。
      const files = declDirFiles ?? readdirSync(join(HERE, "..", "decl"));
      const drift = declPointDrift({ names: DECL_POINTS, files });
      check(
        "decl 接入点：DECL_POINTS ↔ tests/decl 目录（no-decl/no-live 为空）",
        drift.noDecl.length === 0 && drift.noLive.length === 0,
        `no-decl：${drift.noDecl.join(",") || "无"}；no-live：${drift.noLive.join(",") || "无"}`,
      );
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
