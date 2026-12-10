// 宿主边界：系统提示注入、客户端卡片；不测图边。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: organs/injection.mjs, client.js, lib/inject.mjs

import { check, checkHas, freshRoot, makeHarness, PLUGIN, runEach } from "../harness.mjs";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { apply } from "../../index.js";
import { createInjection } from "../../organs/injection.mjs";
import { budgetOf, capOf, readManifest, readSource } from "../../lib/inject-read.mjs";
import { kindTable } from "../../lib/turn-kind.mjs";
import { CORRECTION_PREFIX } from "../../lib/confirm.mjs";

async function testClientModule() {
  // 客户端模块在启动路径上：factory 必须显式接收 require（新徽标用了 React），apply 不能抛。
  let captured = null;
  const window = {
    __ModuleLoader__: {
      load(spec) {
        captured = spec;
      },
    },
  };
  const source = readFileSync(join(PLUGIN, "client.js"), "utf8");
  let evalError = null;
  try {
    // 关键：不把 require 传给外层函数。factory 漏参数时，body 里的 require 是 undefined，这里会红。
    new Function("window", source)(window);
  } catch (error) {
    evalError = error;
  }
  check("client.js 能注册模块", evalError === null && captured !== null, String(evalError?.message ?? ""));
  if (captured === null) return;
  const React = {
    createElement: () => null,
    useState: () => [null, () => undefined],
    useEffect: () => undefined,
  };
  const fakeRequire = (id) => {
    if (id === "react") return React;
    throw new Error(`unexpected require: ${id}`);
  };
  let mod = null;
  try {
    mod = captured.factory(fakeRequire);
  } catch (error) {
    check("client.js factory 不抛错", false, String(error?.message ?? ""));
  }
  if (mod === null) return;
  check("client.js factory 能执行", typeof mod.apply === "function", "");
  const ctx = {
    slots: {
      inject: (_key, callback) => callback(),
      register: () => undefined,
    },
  };
  let applyError = null;
  try {
    mod.apply(ctx);
  } catch (error) {
    applyError = error;
  }
  check("client.js apply 不抛", applyError === null, String(applyError?.message ?? ""));
  // 组件逻辑的纯函数由 factory 暴露成 _test：不渲染 React 也能测到判定。
  const api = mod._test;
  check("client 纯函数暴露给测试", api !== undefined, "");
  if (api !== undefined) {
    const args = api.confirmArgs("session-x", "decision", { correctionPrefix: CORRECTION_PREFIX });
    check(
      "确认参数是 (sessionId, line, [])",
      args.length === 3 &&
        args[0] === "session-x" &&
        args[1] === `/${CORRECTION_PREFIX}decision` &&
        Array.isArray(args[2]) &&
        args[2].length === 0,
      JSON.stringify(args),
    );
    // 2026-12-10（E-07）：命令前缀只来自宿主下发的 correctionPrefix——
    // 换前缀必须跟着换；缺字段必须空串（fail-closed，不默认回 memory-correct-）。
    check(
      "E-07：换下发前缀 → 命令跟着换",
      api.confirmArgs("session-x", "decision", { correctionPrefix: "probe-" })[1] === "/probe-decision",
      JSON.stringify(api.confirmArgs("session-x", "decision", { correctionPrefix: "probe-" })),
    );
    check(
      "E-07：缺 correctionPrefix → 空串（fail-closed）",
      api.confirmArgs("session-x", "decision", {})[1] === "" && api.confirmArgs("session-x", "decision")[1] === "",
      JSON.stringify([api.confirmArgs("session-x", "decision", {})[1], api.confirmArgs("session-x", "decision")[1]]),
    );
    check(
      "回顾按钮发的命令是 /memory-review",
      (() => {
        const reviewArgs = api.reviewArgs("session-x");
        return (
          reviewArgs.length === 3 &&
          reviewArgs[0] === "session-x" &&
          reviewArgs[1] === "/memory-review" &&
          Array.isArray(reviewArgs[2]) &&
          reviewArgs[2].length === 0
        );
      })(),
      JSON.stringify(api.reviewArgs("session-x")),
    );
    // 2026-12-08：判据从「认两种形状」改成「只有显式失败才算失败」。
    // 为什么：12-07 那次按形状判，第三次实测又出现第三种形状（命令已执行、界面报「未执行」）。
    check(
      "命令失败：result.kind=error 视为失败",
      api.commandOutcome({ commandId: "c1", result: { kind: "error", text: "确认未记录（no-turn）" } }).ok === false,
      JSON.stringify(api.commandOutcome({ result: { kind: "error", text: "x" } })),
    );
    check(
      "命令成功：result.kind=success 视为成功",
      api.commandOutcome({ commandId: "c2", result: { kind: "success", text: "ok" } }).ok === true,
      "",
    );
    check("命令未到达：undefined 视为失败", api.commandOutcome(undefined).ok === false, "");
    // 2026-12-08 实测的第三种形状：只有 commandId，没有 result——命令其实执行成功
    // （command/done 为 success），旧代码在这里报「命令未执行」。未知形状必须放行。
    check(
      "未知形状（只有 commandId）不判失败",
      api.commandOutcome({ commandId: "c3" }).ok === true,
      JSON.stringify(api.commandOutcome({ commandId: "c3" })),
    );
    check(
      "未知形状（result 不是对象）不判失败",
      api.commandOutcome({ commandId: "c4", result: "ok" }).ok === true,
      JSON.stringify(api.commandOutcome({ commandId: "c4", result: "ok" })),
    );
    // 2026-12-07：客户端 remote 层可能已把 result 解包到顶层——两形状都要认（按钮实测踩到）。
    check(
      "命令结果被解包到顶层也认成功",
      api.commandOutcome({ kind: "success", text: "已登记回顾请求" }).ok === true,
      JSON.stringify(api.commandOutcome({ kind: "success", text: "已登记回顾请求" })),
    );
    check(
      "解包后的 error 也能取出话术",
      api.commandOutcome({ kind: "error", text: "回顾请求未登记：拿不到会话 id" }).text.includes("回顾请求未登记"),
      JSON.stringify(api.commandOutcome({ kind: "error", text: "回顾请求未登记：拿不到会话 id" })),
    );
    check(
      "徽标：无 manual 显示本轮",
      api.badgeLabel({ kind: "production", kinds: [{ id: "production", label: "产出型" }] }) === "本轮：产出型",
      api.badgeLabel({ kind: "production", kinds: [{ id: "production", label: "产出型" }] }),
    );
    check(
      "徽标：有 manual 显示已确认",
      api.badgeLabel({
        kind: "production",
        manual: { kind: "decision" },
        kinds: [{ id: "production", label: "产出型" }, { id: "decision", label: "决策型" }],
      }) === "已确认：决策型",
      api.badgeLabel({ kind: "production", manual: { kind: "decision" } }),
    );
    // M-06（2026-12-10）：标签由宿主下发，client 不持中文表——把宿主换名，徽标必须跟着变。
    check(
      "徽标：标签取自宿主下发的 info.kinds（换名会跟着变）",
      api.badgeLabel({ kind: "production", kinds: [{ id: "production", label: "写作型" }] }) === "本轮：写作型",
      api.badgeLabel({ kind: "production", kinds: [{ id: "production", label: "写作型" }] }),
    );
    check(
      "徽标：缺 kinds 时显示 kind id（不回退硬编码）",
      api.badgeLabel({ kind: "production" }) === "本轮：production",
      api.badgeLabel({ kind: "production" }),
    );
  }
  // M-06：七项词表 = 五个协议 + mixed + unknown（菜单要 mixed，徽标兜底要 unknown）。
  const kindTableRows = kindTable();
  check(
    "M-06 kind 词表七项：五个协议 + mixed + unknown",
    kindTableRows.map((item) => item.id).join(",") === "verification,decision,production,divergence,continuation,mixed,unknown",
    JSON.stringify(kindTableRows.map((item) => item.id)),
  );
  check(
    "M-06 词表每项都带非空 label",
    kindTableRows.every((item) => typeof item.label === "string" && item.label.length > 0),
    JSON.stringify(kindTableRows),
  );
  // 判错命令：client 用 template、host 用 template，两端的五类键与前缀必须一致。
  // 2026-11-10 起 host 的权威五类在 lib/confirm.mjs；2026-11-14 起命令注册在 wire/badge.mjs，
  // 所以这里看 lib 的键 + wire 里的命令名与 import。
  const hostSource = readFileSync(join(PLUGIN, "wire", "host-edge.mjs"), "utf8");
  const kindSource = readFileSync(join(PLUGIN, "lib", "confirm.mjs"), "utf8");
  const correctionKinds = ["verification", "decision", "production", "divergence", "continuation", "mixed"];
  // 2026-12-10（M-06）：client 不持中文标签，也不持 KIND_META；六类 id 的权威表在 lib/confirm.mjs。
  // 旧断言 `client/host 两端同用六类` 靠调色板键与菜单过滤两行绿着，已不代表「client 有一张表」。
  check(
    "client 不再有 KIND_META 表（标签只在宿主）",
    !source.includes("KIND_META") && correctionKinds.every((kind) => kindSource.includes(kind)),
    source.includes("KIND_META") ? "client.js 仍出现 KIND_META" : "",
  );
  check(
    "client 的调色板覆盖七类 id（五协议 + mixed + unknown）",
    [...correctionKinds, "unknown"].every((kind) => source.includes(`${kind}:`)),
    "",
  );
  // 2026-12-10（E-07）：判错前缀只由 lib/confirm.mjs 的 CORRECTION_PREFIX 生产、随投影下发；
  // client 与 host 都不得再拼 `memory-correct-` 字面量。扫描面 = 根 *.js（client.js / index.js）。
  const rootJsOffenders = readdirSync(PLUGIN)
    .filter((name) => name.endsWith(".js"))
    .filter((name) => readFileSync(join(PLUGIN, name), "utf8").includes("memory-correct-"));
  check(
    "E-07：client 不得出现 memory-correct- 字面量（前缀只由宿主下发）",
    rootJsOffenders.length === 0 &&
      source.includes("correctionPrefix") &&
      hostSource.includes("CORRECTION_PREFIX") &&
      !hostSource.includes("memory-correct-") &&
      kindSource.includes('CORRECTION_PREFIX = "memory-correct-"'),
    rootJsOffenders.join("、") || "",
  );
}

async function testInjection() {
  // 2026-11-09：静态注入改为数据文件（协议.md + inject.json）+ 代码拼接。
  const root = freshRoot("inject");
  try {
    const protocolPath = join(root, "protocol.md");
    writeFileSync(protocolPath, "## 记忆（图：可复用的结论）\n测试协议\n\n## 经验层（协作偏好 + 决策纪律）\n测试经验\n", "utf8");
    const manifest = (budget) => JSON.stringify({
      budgetChars: budget,
      protocol: { path: protocolPath, maxChars: 500 },
    });
    writeFileSync(join(root, "inject.json"), manifest(2000), "utf8");
    const agent = { session: { id: "s-inject" } };
    const h = makeHarness(root, agent);
    const section = h.section();
    checkHas("注入含协议", section, "测试协议");
    checkHas("注入含经验层", section, "测试经验");
    // 状态行在 context（动态面），协议在 section（静态面）——2026-12-01 起。
    const status = h.status();
    checkHas("注入含状态行", status, ["状态：", "本次运行"]);
    check("日记不注入：无首回合清单", !section.includes("本会话首回合清单"), "");
    check("日记不注入：无每回合一行", !/\n日记：/.test(section), "");
    await h.fire("agent/pre-step", {
      agent,
      turn: 1,
      step: 0,
      messages: [{ role: "user", content: [{ type: "text", text: "检查一下这段" }] }],
    });
    const hinted = h.status();
    checkHas("状态行含机器类型", hinted, "本轮类型（机器）：验证型");
    checkHas("机器类型带依据", hinted, "依据：检查");
    await h.fire("agent/pre-step", { agent, turn: 1, step: 1, messages: [] });
    checkHas("工具步不覆盖回合类型", h.status(), "本轮类型（机器）：验证型");
    const surfaceAgent = {
      session: {
        id: "s-surface",
        surface: { nodes: ["e-user"] },
        eventAt: (id) =>
          id === "e-user"
            ? { type: "user/message", data: { message: { content: [{ type: "text", text: "检查这个" }] } } }
            : undefined,
      },
    };
    const surfaceHarness = makeHarness(root, surfaceAgent);
    await surfaceHarness.fire("agent/pre-step", { agent: surfaceAgent, turn: 1, step: 0, messages: [] });
    checkHas(
      "session 回退取到 user 文本",
      surfaceHarness.status(),
      "本轮类型（机器）：验证型",
    );
    checkHas(
      "重载后从 session 补出类型",
      makeHarness(root, surfaceAgent).status(),
      "本轮类型（机器）：验证型",
    );
    const emptyAgent = { session: { id: "s-empty" } };
    const emptyHarness = makeHarness(root, emptyAgent);
    await emptyHarness.fire("agent/pre-step", { agent: emptyAgent, turn: 2, step: 0, messages: [] });
    check(
      "空 pre-step 不写 unknown",
      !emptyHarness.status().includes("本轮类型（机器）：未判定"),
      emptyHarness.status().slice(0, 200),
    );
    // 总预算截断：新实例，避开 60s 缓存。
    writeFileSync(join(root, "inject.json"), manifest(20), "utf8");
    const budgeted = makeHarness(root, { session: { id: "s-inject-budget" } }).section();
    checkHas("超总预算被截断", budgeted, "静态注入超总预算，已截断");
    // 合法 JSON、错误形状（显式 null）：必须降级为缺失提示，不能整轮抛错。
    writeFileSync(
      join(root, "inject.json"),
      JSON.stringify({ protocol: null }),
      "utf8",
    );
    let nullSection = "";
    let nullError = null;
    try {
      nullSection = makeHarness(root, { session: { id: "s-inject-null" } }).section();
    } catch (caught) {
      nullError = caught;
    }
    check(
      "注入清单 null 项不抛，降级为缺失",
      nullError === null && nullSection.includes("【协议缺失】"),
      nullError ? String(nullError?.message ?? nullError) : nullSection.slice(0, 200),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testInjectionMissingNotCached() {
  // 注入文件缺失时过去会缓存 60 秒：修好文件后状态行仍说「协议缺失」。
  const root = freshRoot("injection-cache");
  try {
    const protocolPath = join(root, "protocol.md");
    const manifestPath = join(root, "inject.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ protocol: { path: protocolPath, maxChars: 200 } }),
      "utf8",
    );
    const injection = createInjection({ manifestPath });
    const first = injection.text();
    checkHas("协议缺失有提示", first.protocol, "【协议缺失】");

    writeFileSync(protocolPath, "## 记忆（图：可复用的结论）\n正文", "utf8");
    const second = injection.text();
    checkHas("协议缺失不缓存（修好立即生效）", second.protocol, "## 记忆");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** 只问「抛没抛」：HS-3 的必红断言要的是配置错误被拒，不是错误文案。 */
function errorOf(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

async function testInjectionConfigInvalid() {
  // 2026-12-09（HS-3）：布尔/数组走 Number(raw) 时 true→1、[500]→500，配置错伪装成「超预算」。
  const root = freshRoot("inject-config");
  try {
    const protocolPath = join(root, "protocol.md");
    writeFileSync(protocolPath, "## 记忆（图：可复用的结论）\n正文很长，足够被截断\n", "utf8");
    check("capOf 照收有限数字", capOf({ maxChars: 500 }) === 500);
    check("capOf 拒绝布尔（旧实现 Number(true)=1）", errorOf(() => capOf({ maxChars: true })) !== null);
    check("capOf 拒绝数组（旧实现 Number([500])=500）", errorOf(() => capOf({ maxChars: [500] })) !== null);
    check("budgetOf 拒绝布尔（旧实现 Number(true)=1）", !Number.isFinite(budgetOf({ budgetChars: true })));

    // 单文件上限是布尔：不能说成「超出单文件预算」——那是配置非法。
    writeFileSync(
      join(root, "inject.json"),
      JSON.stringify({ protocol: { path: protocolPath, maxChars: true } }),
      "utf8",
    );
    const capSection = makeHarness(root, { session: { id: "s-cap-bool" } }).section();
    check(
      "布尔 maxChars 报配置非法，不冒充超单文件预算",
      capSection.includes("配置非法") && !capSection.includes("超出单文件预算"),
      capSection.slice(0, 200),
    );

    // 总预算是布尔：不能说成「超总预算」——同样是配置非法。
    writeFileSync(
      join(root, "inject.json"),
      JSON.stringify({ budgetChars: true, protocol: { path: protocolPath, maxChars: 4000 } }),
      "utf8",
    );
    const budgetSection = makeHarness(root, { session: { id: "s-budget-bool" } }).section();
    check(
      "布尔 budgetChars 报配置不合法，不冒充超总预算",
      budgetSection.includes("配置不合法") && !budgetSection.includes("超总预算"),
      budgetSection.slice(0, 200),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testInjectionSourceBase() {
  // 2026-12-09（HS-4）：宿主运行期与 CLI（check-injection）的 cwd 不同；相对 path 若按 cwd 读，
  // 两边会读成两份文件而体检照样绿。基准必须是 inject.json 所在目录。
  const base = freshRoot("inject-base");
  try {
    const manifestDir = join(base, "cfg");
    const cwdA = join(base, "cwd-a");
    const cwdB = join(base, "cwd-b");
    for (const dir of [manifestDir, cwdA, cwdB]) mkdirSync(dir, { recursive: true });
    // 真规则只在清单旁边；两个 cwd 下各放一份同名诱饵——按 cwd 读就会读到它们。
    writeFileSync(join(manifestDir, "rule.md"), "共同规则甲", "utf8");
    writeFileSync(join(cwdA, "rule.md"), "A 的诱饵", "utf8");
    writeFileSync(join(cwdB, "rule.md"), "B 的诱饵", "utf8");
    const manifestPath = join(manifestDir, "inject.json");
    writeFileSync(manifestPath, JSON.stringify({ protocol: { path: "rule.md", maxChars: 500 } }), "utf8");
    // 体检用的条目路径与插件读取走同一份清单：label 缺省时 label 就是条目 path。
    const readFrom = (cwd) => {
      const oldCwd = process.cwd();
      try {
        process.chdir(cwd);
        const loaded = readManifest(manifestPath);
        const label = String(loaded.manifest.protocol.label ?? loaded.manifest.protocol.path);
        return { source: readSource(loaded.manifest.protocol, "协议"), label };
      } finally {
        process.chdir(oldCwd);
      }
    };
    const fromA = readFrom(cwdA);
    const fromB = readFrom(cwdB);
    check(
      "两个 cwd 下读到同一份注入文件",
      fromA.source.missing === false &&
        fromB.source.missing === false &&
        fromA.source.raw === "共同规则甲" &&
        fromA.source.raw === fromB.source.raw,
      JSON.stringify({
        a: fromA.source.raw,
        b: fromB.source.raw,
        missingA: fromA.source.missing,
        missingB: fromB.source.missing,
      }),
    );
    check(
      "体检用的条目路径是绝对路径（基准=注入配置所在目录）",
      isAbsolute(fromA.label) &&
        fromA.label === fromB.label &&
        isAbsolute(fromA.source.path) &&
        fromA.source.path === fromB.source.path,
      JSON.stringify({ labelA: fromA.label, labelB: fromB.label, pathA: fromA.source.path }),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

export const covers = ["organs/injection.mjs", "client.js", "lib/inject.mjs", "lib/inject-read.mjs"];

export async function run() {
  await runEach([
    ["testClientModule", testClientModule],
    ["testInjection", testInjection],
    ["testInjectionMissingNotCached", testInjectionMissingNotCached],
    ["testInjectionConfigInvalid", testInjectionConfigInvalid],
    ["testInjectionSourceBase", testInjectionSourceBase],
  ]);
}