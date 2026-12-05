// 入口的“对外可观测基”：注册的工具（名+参数）、提示节文本、事件订阅（名+顺序）。
// 入口文件没有 importer，下游传不过去；但如果这三样一字不差，外面看到的入口就没变。
import { createHash } from "node:crypto";

/** 在假 ctx 上跑一次 apply，捕获入口的组装面。调用方给 apply 与一个可写根目录。 */
export function captureEntrySurface(apply, root) {
  const tools = [];
  const events = [];
  // 2026-12-05（低21）：section 可能注册多节（静态注入 + 谁再加一节）；原来单变量只留最后一节，
  // 前面那节变了哈希也不动。改成数组按顺序收集。
  const sections = [];
  let context = null;
  // text 可能是函数：以前 String(函数) 钉住的是闭包源码，改注释变哈希、改注入正文哈希不动（L-20）。
  // 现在真有函数就求值——哈希钉渲染出来的正文。
  const rendered = (spec) => {
    try {
      const text = typeof spec.text === "function" ? spec.text() : spec.text;
      return typeof text === "string" ? text : String(text ?? "");
    } catch {
      return "";
    }
  };
  const ctx = {
    tools: {
      register: (definition) => {
        // 2026-12-05（低21）：工具基纳入 description——说明变了也是对外可观察的变化。
        tools.push([
          definition.name,
          JSON.stringify(definition.parameters ?? {}),
          String(definition.description ?? ""),
        ]);
        return () => {};
      },
      guard: () => () => {},
    },
    systemPrompt: {
      section: (spec) => {
        sections.push(rendered(spec));
        return () => {};
      },
      context: (spec) => {
        context = {
          name: spec.name ?? "",
          order: spec.order ?? null,
          required: spec.required === true,
          interpolate: spec.interpolate === true,
          text: rendered(spec),
        };
        return () => {};
      },
    },
    agents: { currentInitiator: () => undefined },
    on: (name) => {
      events.push(name);
      return () => {};
    },
    effect: (fn) => {
      const dispose = fn();
      return typeof dispose === "function" ? dispose : () => {};
    },
    get: () => undefined,
  };
  apply(ctx, { root, diaryIndex: `${root}/diary.jsonl`, docPath: `${root}/no-manual.md` });
  tools.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return JSON.stringify({ tools, events, sections, context });
}

export function hashSurface(surface) {
  return createHash("sha256").update(String(surface)).digest("hex");
}
