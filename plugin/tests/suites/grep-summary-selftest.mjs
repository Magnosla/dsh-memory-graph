// grep 摘要：解析、阈值、全文落盘、摘要字段。
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { check, runEach } from "../harness.mjs";
import { createGrepSummary } from "../../organs/grep-summary.mjs";

const FIXTURE = [
  "Found 3 matches",
  "",
  "C:\\ws\\A.md",
  "Line 2: alpha",
  "Line 4: beta",
  "",
  "C:\\ws\\B.md",
  "Line 9: gamma",
].join("\n");

function bigText() {
  const lines = ["Found 101 matches", ""];
  for (let i = 1; i <= 101; i += 1) {
    if (i === 1) lines.push("C:\\ws\\big.md");
    lines.push(`Line ${i}: hit ${i}`);
  }
  return lines.join("\n");
}

function tmpDir() {
  return join(tmpdir(), `dsh-grep-summary-test-${randomUUID()}`);
}

export const covers = ["organs/grep-summary.mjs"];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "解析总数",
      "解析文件数",
      "本地行号按文本计",
      "小结果不摘要",
      "解析宿主截断",
      "摘要报全量与已返回部分，不把已见文件数当总数",
      "截断时按文件表注明仅已返回部分",
      "摘要说明本地不是全部",
      "命中超阈值摘要",
      "摘要含全文路径",
      "摘要含本地行号说明",
      "摘要保留前 20 条",
      "全文完整落盘",
      "按文件给范围",
      "字符超阈值也摘要",
      "按文件分组有上限",
      "分组不超过 20 条",
      "恰好 100 条仍不摘要",
      "阈值是或的关系",
      "保留前 20 条是常量",
    ],
    run: async () => {
      await prologue();
      await suiteRun();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}

async function suiteRun() {
  const dir = tmpDir();
  const summary = createGrepSummary({ dir, now: () => Date.parse("2026-12-01T12:00:00Z") });
  try {
    const parsed = summary.parseGrepText(FIXTURE);
    check("解析总数", parsed.total === 3, String(parsed.total));
    check("解析文件数", parsed.files.length === 2, String(parsed.files.length));
    check(
      "本地行号按文本计",
      parsed.matches[0].localLine === 4 && parsed.matches[2].localLine === 8,
      JSON.stringify(parsed.matches.map((m) => m.localLine)),
    );

    check("小结果不摘要", summary.summarize(FIXTURE) === null);

    const trunc = summary.parseGrepText("Found 2 of 100 matches\n\nC:\\ws\\T.md\nLine 1: a\nLine 3: b");
    check("解析宿主截断", trunc.total === 100 && trunc.shown === 2, `${trunc.total}/${trunc.shown}`);
    const truncSummary = createGrepSummary({ dir, thresholdChars: 1, thresholdMatches: 1 }).summarize(
      "Found 2 of 100 matches\n\nC:\\ws\\T.md\nLine 1: a\nLine 3: b",
    );
    check(
      "摘要报全量与已返回部分，不把已见文件数当总数",
      truncSummary.summary.includes("grep 命中 100 行（宿主只返回 2 条）；已返回部分：2 条 / 1 个文件"),
      truncSummary.summary,
    );
    check(
      "截断时按文件表注明仅已返回部分",
      truncSummary.summary.includes("按文件（仅已返回部分；命中数；本地行号范围）"),
      truncSummary.summary,
    );
    check("摘要说明本地不是全部", truncSummary.summary.includes("不是全部"), truncSummary.summary);

    const big = summary.summarize(bigText());
    check("命中超阈值摘要", big !== null);
    check("摘要含全文路径", big.summary.includes(big.path), big.summary.slice(0, 200));
    check("摘要含本地行号说明", big.summary.includes("本地行号"), big.summary.slice(0, 200));
    check("摘要保留前 20 条", (big.summary.match(/^\d+\. /gm) ?? []).length === 20);
    check("全文完整落盘", readFileSync(big.path, "utf8") === bigText());
    check("按文件给范围", big.summary.includes("C:\\ws\\big.md: 101 行"), big.summary.slice(0, 400));

    const long = summary.summarize("Found 1 matches\n\nC:\\ws\\L.md\nLine 1: " + "x".repeat(summary.thresholds.chars + 10));
    check("字符超阈值也摘要", long !== null);

    // 文件多时，分组只列前 20，其余合并一行。
    const many = ["Found 25 matches", ""];
    for (let i = 1; i <= 25; i += 1) {
      many.push(`C:\\ws\\f${i}.md`, `Line 1: hit ${i}`, "");
    }
    const manySummary = createGrepSummary({ dir, thresholdChars: 1, thresholdMatches: 1 }).summarize(many.join("\n"));
    check("按文件分组有上限", manySummary.summary.includes("其余 5 个文件"), manySummary.summary.slice(0, 400));
    check("分组不超过 20 条", (manySummary.summary.match(/^- /gm) ?? []).length === 21);

    check("恰好 100 条仍不摘要", summary.summarize("Found 100 matches\n\nC:\\ws\\S.md\nLine 1: x") === null);
    check("阈值是或的关系", summary.thresholds.chars === 10_000 && summary.thresholds.matches === 100);
    check("保留前 20 条是常量", summary.keepMatches === 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
