// memory_authority：按需读权威区（总则）。
//
// 2026-11-21：总则不再常驻注入。触发是显式的——"这条放哪一层""规则冲突谁优先""要改总则/协议"；
// 平时不用它做检索。读的是 inject.json 里登记的那个文件，切节只按 `## 一/二/三`。
import { authoritySource, authorityText } from "../lib/authority.mjs";

export function createAuthorityTool({ defineTool, manifestPath }) {
  return defineTool({
    name: "memory_authority",
    description: "读权威区：边界、五层、裁决；判断「放哪层」或改规则前用，平时不用。",
    parameters: {
      section: {
        type: "string",
        enum: ["一", "二", "三"],
        description: "一（边界）/ 二（结构）/ 三（裁决）；省略给全文。",
      },
    },
    output: {
      schema: { type: "object" },
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    async execute(args) {
      const source = authoritySource(manifestPath);
      if (source.path === "") throw new Error("权威区路径为空：检查 inject.json 的 authority.files。");
      // 三节是闭合集：不在集合里就报错，别靠子串匹配标题去猜（2026-12-02）。
      const section = args?.section;
      if (section !== undefined && !["一", "二", "三"].includes(String(section))) {
        throw new Error(`memory_authority 的 section 只能是 一 / 二 / 三；收到 ${JSON.stringify(section)}。`);
      }
      return {
        label: source.label,
        section: String(args?.section ?? ""),
        text: authorityText(source.path, args?.section),
      };
    },
  });
}
