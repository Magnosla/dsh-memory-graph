// 入口的“基”：工具、提示节、事件订阅（含顺序）一致 → 入口的对外效果没变。
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { captureEntrySurface, hashSurface } from "../../lib/entry-surface.mjs";

export const covers = ["lib/entry-surface.mjs", "*"];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "同样的组装 → 同样的基",
      "事件顺序变了 → 基变",
      "多一个事件 → 基变",
      "工具参数变了 → 基变",
      "context 文本变了 → 基变",
      "多节提示：第一节变了 → 基变",
      "多节提示：第二节变了 → 基变",
      "工具说明变了 → 基变",
      "真实 index.js 的基非空",
      "入口基不随 root 变化（C-7）",
    ],
    run: async () => {
      await prologue();
  const root = mkdtempSync(join(tmpdir(), "memory-entry-"));
  mkdirSync(root, { recursive: true });
  try {
    const surface = (events) => {
      const apply = (ctx) => {
        ctx.tools.register({ name: "b", parameters: { type: "object", properties: {} } });
        ctx.tools.register({ name: "a", parameters: { type: "object", properties: {} } });
        for (const event of events) ctx.on(event, () => {});
        ctx.systemPrompt.section({ text: "hello" });
      };
      return captureEntrySurface(apply, root);
    };
    const one = surface(["agent/pre-step", "agent/turn-stopping"]);
    const two = surface(["agent/pre-step", "agent/turn-stopping"]);
    const reordered = surface(["agent/turn-stopping", "agent/pre-step"]);
    const extra = surface(["agent/pre-step", "agent/turn-stopping", "tools/pre-execute"]);
    const renamed = (() => {
      const apply = (ctx) => {
        ctx.tools.register({ name: "a", parameters: { type: "object", properties: { x: {} } } });
        ctx.systemPrompt.section({ text: "hello" });
      };
      return captureEntrySurface(apply, root);
    })();
    // 动态面（context）也是入口的对外基：名字/顺序/标志或文本一变，下游看到的入口就变了。
    const withContext = (text) => {
      const apply = (ctx) => {
        ctx.systemPrompt.section({ text: "hello" });
        ctx.systemPrompt.context({ name: "status", order: 300, required: true, interpolate: false, text });
      };
      return captureEntrySurface(apply, root);
    };

    check("同样的组装 → 同样的基", hashSurface(one) === hashSurface(two), "");
    check("事件顺序变了 → 基变", hashSurface(one) !== hashSurface(reordered), "");
    check("多一个事件 → 基变", hashSurface(one) !== hashSurface(extra), "");
    check("工具参数变了 → 基变", hashSurface(one) !== hashSurface(renamed), "");
    check(
      "context 文本变了 → 基变",
      hashSurface(withContext(() => "a")) !== hashSurface(withContext(() => "b")),
      "",
    );

    // 2026-12-05（低21）：多节提示按顺序全部收集（原来只留最后一节，第一节变了基不动）；
    // 工具 description 也进入口基。
    const withSections = (first, second) => {
      const apply = (ctx) => {
        ctx.systemPrompt.section({ text: first });
        ctx.systemPrompt.section({ text: second });
      };
      return captureEntrySurface(apply, root);
    };
    check("多节提示：第一节变了 → 基变", hashSurface(withSections("a", "x")) !== hashSurface(withSections("b", "x")), "");
    check("多节提示：第二节变了 → 基变", hashSurface(withSections("a", "x")) !== hashSurface(withSections("a", "y")), "");
    const withToolDesc = (description) => {
      const apply = (ctx) => {
        ctx.tools.register({ name: "a", description });
      };
      return captureEntrySurface(apply, root);
    };
    check("工具说明变了 → 基变", hashSurface(withToolDesc("甲")) !== hashSurface(withToolDesc("乙")), "");

    // 真实入口能被捕获（不比较内容，只证明能跑通）。
    const entryPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "index.js");
    const { apply } = await import(pathToFileURL(entryPath).href);
    const real = captureEntrySurface(apply, root);
    check("真实 index.js 的基非空", real.length > 10 && real.includes("memory_search"), real.slice(0, 80));
    // C-7（2026-12-05）：入口基不能随 root 变——缺失提示的原因里曾带绝对路径，
    // 临时 root 让 entrySurfaceChanged 恒 true，D 级改动永远退化成全量。
    const root2 = mkdtempSync(join(tmpdir(), "memory-entry-2-"));
    try {
      const real2 = captureEntrySurface(apply, root2);
      check("入口基不随 root 变化（C-7）", hashSurface(real) === hashSurface(real2), "");
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}

import { check } from "../harness.mjs";

