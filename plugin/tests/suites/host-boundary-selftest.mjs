// 宿主边界：系统提示注入、客户端卡片；不测图边。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: organs/injection.mjs, client.js, lib/inject.mjs

import { check, checkHas, freshRoot, makeHarness, PLUGIN, runEach } from "../harness.mjs";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apply } from "../../index.js";
import { createInjection } from "../../organs/injection.mjs";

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
    const args = api.confirmArgs("session-x", "decision");
    check(
      "确认参数是 (sessionId, line, [])",
      args.length === 3 &&
        args[0] === "session-x" &&
        args[1] === "/memory-correct-decision" &&
        Array.isArray(args[2]) &&
        args[2].length === 0,
      JSON.stringify(args),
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
      api.badgeLabel({ kind: "production" }) === "本轮：产出型",
      api.badgeLabel({ kind: "production" }),
    );
    check(
      "徽标：有 manual 显示已确认",
      api.badgeLabel({ kind: "production", manual: { kind: "decision" } }) === "已确认：决策型",
      api.badgeLabel({ kind: "production", manual: { kind: "decision" } }),
    );
  }
  // 判错命令：client 用 template、host 用 template，两端的五类键与前缀必须一致。
  // 2026-11-10 起 host 的权威五类在 lib/confirm.mjs；2026-11-14 起命令注册在 wire/badge.mjs，
  // 所以这里看 lib 的键 + wire 里的命令名与 import。
  const hostSource = readFileSync(join(PLUGIN, "wire", "host-edge.mjs"), "utf8");
  const kindSource = readFileSync(join(PLUGIN, "lib", "confirm.mjs"), "utf8");
  const correctionKinds = ["verification", "decision", "production", "divergence", "continuation", "mixed"];
  check(
    "纠正命令在 client/host 两端同用六类",
    correctionKinds.every((kind) => source.includes(kind) && kindSource.includes(kind)) &&
      source.includes("memory-correct-") &&
      hostSource.includes("memory-correct-") &&
      hostSource.includes("./lib/confirm.mjs") &&
      source.includes("kind !== 'unknown'"),
    "",
  );
}

async function testInjection() {
  // 2026-11-09：静态注入改为数据文件（协议.md + inject.json）+ 代码拼接。
  const root = freshRoot("inject");
  try {
    const protocolPath = join(root, "protocol.md");
    const authorityPath = join(root, "authority.md");
    writeFileSync(protocolPath, "## 记忆（图：可复用的结论）\n测试协议\n\n## 经验层（协作偏好 + 决策纪律）\n测试经验\n", "utf8");
    writeFileSync(authorityPath, "## 总则\n测试总则\n", "utf8");
    const manifest = (budget) => JSON.stringify({
      budgetChars: budget,
      protocol: { path: protocolPath, maxChars: 500 },
      authority: {
        title: "权威区（始终在场，不进图，不衰减）",
        files: [{ label: "总则", path: authorityPath, maxChars: 500 }],
      },
    });
    writeFileSync(join(root, "inject.json"), manifest(2000), "utf8");
    const agent = { session: { id: "s-inject" } };
    const h = makeHarness(root, agent);
    const section = h.section();
    checkHas("注入含协议", section, "测试协议");
    checkHas("注入含经验层", section, "测试经验");
    checkHas("注入含权威区按需指针", section, "memory_authority");
    check("总则不再常驻注入", !section.includes("测试总则"), "");
    // 状态行在 context（动态面），协议/权威区在 section（静态面）——2026-12-01 起。
    const status = h.status();
    checkHas("注入含状态行", status, ["状态：", "本次运行"]);
    check("日记不注入：无首回合清单", !section.includes("本会话首回合清单"), "");
    check("日记不注入：无每回合一行", !/\n日记：/.test(section), "");
    const iProtocol = section.indexOf("测试协议");
    const iAuthority = section.indexOf("### 权威区（按需）");
    check("协议在权威区之前", iProtocol >= 0 && iAuthority > iProtocol, `${iProtocol}/${iAuthority}`);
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
      JSON.stringify({ protocol: null, authority: { title: "权威区", files: [null] } }),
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
      nullError === null && nullSection.includes("【协议缺失】") && nullSection.includes("memory_authority"),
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
      JSON.stringify({ protocol: { path: protocolPath, maxChars: 200 }, authority: { title: "权威", files: [] } }),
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

export const covers = ["organs/injection.mjs", "client.js", "lib/inject.mjs", "lib/inject-read.mjs"];

export async function run() {
  await runEach([
    ["testClientModule", testClientModule],
    ["testInjection", testInjection],
    ["testInjectionMissingNotCached", testInjectionMissingNotCached],
  ]);
}