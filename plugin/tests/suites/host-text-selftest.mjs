// 宿主文本适配：消息/事件形状 → 纯文本。纯函数，不建 root、不起 harness。
//
// 拥有：本套件的断言——contentText 三形态、最后一条 user、session 回退。
// 不拥有：分类与结算（turnkind/usage）、工具面、状态行。
// 依赖：../harness.mjs（check/runEach）+ ../../lib/host-text.mjs
// covers: lib/host-text.mjs

import { check, runEach } from "../harness.mjs";
import {
  contentText,
  latestUserText,
  latestUserTextFromSession,
} from "../../lib/host-text.mjs";

function event(type, text) {
  return { type, data: { message: { content: [{ type: "text", text }] } } };
}

// 宿主每轮/每步追加的 reminder（source.kind=runtime-context）：不是用户说的话。
function reminderEvent(text) {
  return {
    type: "user/message",
    data: { source: { kind: "runtime-context" }, message: { content: [{ type: "text", text }] } },
  };
}

// 插件自己注入的状态消息（source.kind=memory-graph）：下一轮不能当成本轮用户输入。
function memoryEvent(text) {
  return {
    type: "user/message",
    data: { source: { kind: "memory-graph", form: "status" }, message: { content: [{ type: "text", text }] } },
  };
}

function agentOf(events) {
  const ids = events.map((_, i) => `e${i}`);
  const byId = new Map(ids.map((id, i) => [id, events[i]]));
  return { session: { surface: { nodes: ids }, eventAt: (id) => byId.get(id) } };
}

async function testContentText() {
  check("字符串原样返回", contentText("原文") === "原文");
  // 非文本块不是被跳过，而是给空串后再 join：三个块 → 两条换行（既有行为，逐字保留）。
  check(
    "文本块数组取 text 块，非文本块留空行",
    contentText([{ type: "text", text: "a" }, { type: "tool_use" }, { type: "text", text: "b" }]) === "a\n\nb",
    JSON.stringify(contentText([{ type: "text", text: "a" }, { type: "tool_use" }, { type: "text", text: "b" }])),
  );
  check("对象取 .text", contentText({ text: "c" }) === "c");
  check("空值与未知形态给空串", contentText(null) === "" && contentText(42) === "" && contentText(undefined) === "");
}

async function testLatestUserText() {
  check(
    "取最后一条 user",
    latestUserText([
      { role: "user", content: "第一" },
      { role: "assistant", content: "答" },
      { role: "user", content: [{ type: "text", text: "第二" }] },
    ]) === "第二",
  );
  check("没有 user 给空串", latestUserText([{ role: "assistant", content: "x" }]) === "");
  check("非数组给空串", latestUserText(undefined) === "");
  check(
    "跳过 runtime-context reminder",
    latestUserText([
      { role: "user", content: "真实" },
      { role: "user", source: { kind: "runtime-context" }, content: "<system-reminder>状态" },
    ]) === "真实",
  );
  // 2026-12-05（低18）：自家状态消息（memory-graph）同样不是用户输入。
  check(
    "跳过自家 memory-graph 状态消息",
    latestUserText([
      { role: "user", content: "真实" },
      { role: "user", source: { kind: "memory-graph", form: "status" }, content: "〔本轮：工具步 2。〕" },
    ]) === "真实",
  );
}

async function testLatestUserFromSession() {
  check(
    "从 session 事件里取 user 文本",
    latestUserTextFromSession(agentOf([event("user/message", "前文"), event("assistant/message", "回答")])) === "前文",
  );
  check(
    "最后一条 user 是空文本时不回退到上一轮（C-5）",
    (() => {
      const stale = latestUserTextFromSession(agentOf([event("user/message", "真实"), event("user/message", "   ")]));
      return stale.trim() === "";
    })(),
  );
  check("拿不到 session 给空串", latestUserTextFromSession({}) === "");
  check(
    "session 里跳过 runtime-context reminder",
    latestUserTextFromSession(agentOf([event("user/message", "真实"), reminderEvent("<system-reminder>状态")])) ===
      "真实",
  );
  check(
    "session 里跳过自家 memory-graph 状态消息",
    latestUserTextFromSession(agentOf([event("user/message", "真实"), memoryEvent("〔本轮：工具步 2。〕")])) === "真实",
  );
}

export const covers = ["lib/host-text.mjs"];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "testContentText",
    asserts: [
      "字符串原样返回",
      "文本块数组取 text 块，非文本块留空行",
      "对象取 .text",
      "空值与未知形态给空串",
    ],
    run: async () => {
      await prologue();
      await testContentText();
    },
  },
  {
    name: "testLatestUserText",
    asserts: [
      "取最后一条 user",
      "没有 user 给空串",
      "非数组给空串",
      "跳过 runtime-context reminder",
      "跳过自家 memory-graph 状态消息",
    ],
    run: async () => {
      await prologue();
      await testLatestUserText();
    },
  },
  {
    name: "testLatestUserFromSession",
    asserts: [
      "从 session 事件里取 user 文本",
      "最后一条 user 是空文本时不回退到上一轮（C-5）",
      "拿不到 session 给空串",
      "session 里跳过 runtime-context reminder",
      "session 里跳过自家 memory-graph 状态消息",
    ],
    run: async () => {
      await prologue();
      await testLatestUserFromSession();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
