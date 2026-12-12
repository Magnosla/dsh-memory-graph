// 日记域：diary_write（私记层，不是记忆）。
//
// 从 index.js 搬出（2026-11-14）：schema、校验、渲染在这里；写入只经 organs/diary-write.mjs
// 的唯一实现（正文 + 索引一次完成），写后立刻作废 diary 的 30 秒缓存。
// 卡片默认只显示 "Diary"（不含 hook/body）；client.js 把它渲染为空，让它不出现在对话里。
//
// 契约：createDiaryWriteTool({ defineTool, ledger, diary, diaryWrite }) → 工具定义。
// 依赖：lib/field-rules.mjs（字段形状闸，纯函数；不 import index）。
import { assertOneLine } from "../lib/field-rules.mjs";

export function createDiaryWriteTool({ defineTool, ledger, diary, diaryWrite }) {
  return defineTool({
    name: "diary_write",
    description:
      "写一条日记（私记层，不是记忆）。只在正式回答前、如果你在生成中咽回了话／改动、撞到规则张力、或有“像”没理由的连接时调用；一次写全 hook 与正文。不问用户，不在回答里提；没有值得记的就不调用",
    parameters: {
      hook: { type: "string", required: true, description: "一句话：这条日记是什么" },
      body: { type: "string", required: true, description: "完整正文：咽回去了什么、为什么、改成了什么。写入时给全，不事后补" },
    },
    output: {
      schema: { type: "object" },
      render: () => [{ type: "text", text: "已记。" }],
    },
    async execute(args, port) {
      return ledger.serial(async () => {
        // 2026-12-07：非字符串会被 String() 折成 "[object Object]" 写进日记与索引。
        if (args.hook !== undefined && typeof args.hook !== "string") {
          throw new Error(`diary_write 的 hook 必须是字符串；收到 ${JSON.stringify(args.hook)}。`);
        }
        if (args.body !== undefined && typeof args.body !== "string") {
          throw new Error(`diary_write 的 body 必须是字符串；收到 ${JSON.stringify(args.body)}。`);
        }
        // 2026-12-12（A13）：hook 是「一行」字段——换行/制表符/NUL 能在 list 里伪造一条记录，
        // 写入端拒收；渲染面的 flat 只兜旧数据。判据走 lib/field-rules.mjs，不在这里再写正则。
        const hook = String(args.hook ?? "").trim();
        assertOneLine(hook, "diary_write 的 hook");
        const body = String(args.body ?? "");
        if (hook.length === 0) throw new Error("diary_write 需要 hook（一句话）。");
        if (body.trim().length === 0) throw new Error("diary_write 需要 body（完整正文）。");
        const author = String(port?.sessionId ?? "").trim() || "unknown";
        const entry = diaryWrite.add({
          hook,
          body,
          author,
          requireBody: true,
        });
        diary.invalidate();
        return { status: "created", id: String(entry.id), file: String(entry.file) };
      });
    },
    presentCall: () => ({ card: "generic", title: "Diary", kind: "other" }),
  });
}
