// harness：测试共用的夹具与报告（所有套件只共享这一份）。
//
// 拥有：进程内唯一的计数（tally）、临时根目录、公共断言工具、PLUGIN 路径。
// 不拥有：具体断言（各套件）、场景编排（selftest.mjs）、需要插件入口的 makeHarness（tests/plugin-harness.mjs）。
// 依赖：node:fs/crypto/os/path/url、lib/area-table.mjs。**不依赖插件入口**。
// 契约：check(name, condition, detail)、skip(name, reason)、freshRoot(label)、tally、PLUGIN、HERE。

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { areaNodeOf } from "../lib/area-table.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN = join(HERE, "..");
export const tally = {
  passed: 0,
  skipped: [],
  failures: [],
  produced: [],
  get names() {
    return this.produced;
  },
};

/**
 * 由 label 派生一个稳定的 uuid（v4 形状）作为夹具 id（2026-12-02）。
 * 为什么不再用 `m_old` 这种手写 id：写路径改 strict 之后，validateGraph 会拒非 uuid 的 id——
 * 夹具要合法，同时还得在断言里认得出是哪一条，所以用「label → 确定性 uuid」。
 */
export function testId(label) {
  const hex = createHash("sha256").update(String(label)).digest("hex");
  return `m_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 直接改 graph.json（测试要造"手工改过"的状态时用；改完新建 harness 才会读进去）。 */
export function patchGraph(root, fn) {
  const path = join(root, "graph.json");
  const data = JSON.parse(readFileSync(path, "utf8"));
  fn(data);
  writeFileSync(path, JSON.stringify(data), "utf8");
}

/** 改单个节点：patchNode(root, id, { status: "archived" }) */
export function patchNode(root, id, patch) {
  patchGraph(root, (data) => {
    const node = data.nodes.find((item) => item && item.id === id);
    if (node === undefined) throw new Error(`graph.json 里没有 ${id}`);
    Object.assign(node, patch);
  });
}

/** 崩溃信息里认得出的坑 → 一句「该改什么」。只认确定的那几种，不猜。 */
export function errorHint(message) {
  const text = String(message ?? "");
  if (/before initialization/.test(text)) {
    return "（TDZ：辅助函数或常量在定义之前被用了——把它提到模块顶层、放在所有调用之前。）";
  }
  return "";
}

// 每条测试单独 try/catch：一条抛错只记成它自己的失败，不带走同套后面的断言。
// 没有这层，变异导致某条测试中途抛错时，后面真正的目标断言根本没机会红——
// 变异检查会看到"崩了但没有 FAIL"（2026-11-14 Phase 3.5 的 M2 就是这样暴露的）。
export async function runEach(entries) {
  for (const [name, fn] of entries) {
    try {
      await fn();
    } catch (error) {
      const message = String(error?.message ?? error);
      const hint = errorHint(message);
      tally.failures.push(`${name} 崩溃：${message}${hint}`);
      console.log(`  CRASH ${name}：${message}${hint}`);
    }
  }
}

// 默认不逐条打印通过项：一屏 700+ 行没人看（2026-11-22 用户提）。
// gate 的基线要全部断言名，所以 verify 跑 selftest 时始终带 --verbose；人调试时也可 `--only=<套件> --verbose`。
let showOk = false;
export function setShowOk(value) {
  showOk = value === true;
}

export function check(name, condition, detail = "") {
  tally.produced.push(name);
  if (condition) {
    tally.passed += 1;
    if (showOk) console.log(`  ok    ${name}`);
    return;
  }
  tally.failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
  console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
}

/**
 * 跳过一条断言（2026-12-02，M-10④）：**不计数**。
 * 之前两处「副本里没有数据 / 变异在跑」用 check(name, true) 记成通过，通过数里混着没跑的项——
 * 加一条断言等于通过数 +1，跳过也 +1，两者分不开。跳过固定打印，否则「跳过」会静默消失。
 */
export function skip(name, reason = "") {
  tally.skipped.push(reason ? `${name} — ${reason}` : name);
  console.log(`  skip  ${name}${reason ? ` — ${reason}` : ""}`);
}

/**
 * 「包含」断言：失败时说缺了哪句话，而不是把整段值倒出来（2026-12-01）。
 * needle 可给多个：`checkHas(name, actual, ["状态：", "本次运行"])`。
 */
export function checkHas(name, actual, needle) {
  const needles = Array.isArray(needle) ? needle : [needle];
  const text = String(actual ?? "");
  const missing = needles.filter((item) => !text.includes(item));
  if (missing.length === 0) {
    check(name, true);
    return;
  }
  const head = text.replace(/\s+/g, " ").slice(0, 120);
  check(name, false, `缺少「${missing.join("」「")}」；实际前 120 字：${head || "（空）"}`);
}

export function freshRoot(label) {
  const root = mkdtempSync(join(tmpdir(), `memgraph-${label}-`));
  // 故意不写 inject.json：默认 root 没有注入文件，staticInjectionText 走「协议缺失」分支。
  // 注入相关的断言在 testInjection 里自建 root 与 inject.json。
  // 2026-12-09：区是图上的 kind=area 节点，夹具不再写 areas.json。
  // 两个区固定给所有套件用：系统（可召回，关键词 沙箱）与 插件（不可召回，关键词 插件）。
  const ts = "2026-11-30T00:00:00.000Z";
  writeFileSync(
    join(root, "graph.json"),
    JSON.stringify({
      version: 1,
      savedAt: "",
      nodes: [
        areaNodeOf({ id: testId("m_area_system"), key: "系统", desc: "t", recallable: true, keywords: ["沙箱"], ts }),
        areaNodeOf({ id: testId("m_area_plugin"), key: "插件", desc: "t", recallable: false, keywords: ["插件"], ts }),
      ],
    }),
    "utf8",
  );
  writeFileSync(join(root, "diary.jsonl"), "", "utf8");
  return root;
}
