// 日记写入与索引：diary_write 落盘、坏索引回滚、两读口径、原子写 .bak。
//
// 拥有：本套件的断言；跨域断言只在这里留一份。
// 不拥有：夹具（../harness.mjs）、其他套件的断言、场景编排（../selftest.mjs）。
// 依赖：../harness.mjs + 下面这些模块。
// covers: lib/diary-write.mjs, lib/atomic.mjs, organs/diary.mjs

import { check, freshRoot, PLUGIN, runEach } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTextAtomic } from "../../lib/atomic.mjs";
import { createDiary } from "../../organs/diary.mjs";

async function testDiaryTwoReaders() {
  const root = freshRoot("diary-two");
  try {
    const good = JSON.stringify({
      id: "d-good",
      file: "2026-11-08-good.md",
      ts: "2026-11-08T00:00:00.000Z",
      hook: "两口径对照",
      author: "other",
    });
    // 坏形状：file 越界（路径白名单，见 00_说明 §file）——两端都不该把它算成一行。
    const badShape = JSON.stringify({
      id: "d-evil",
      file: "../../evil.md",
      ts: "2026-11-08T00:00:00.000Z",
      hook: "越界文件名",
      author: "other",
    });
    const indexText = `${good}\n${badShape}\n{ 坏行\n`;
    // 插件读的那份（makeHarness 的 diaryIndex）
    writeFileSync(join(root, "diary.jsonl"), indexText, "utf8");
    // CLI 读的那份（data/diary/index.jsonl），内容相同
    mkdirSync(join(root, "data", "diary"), { recursive: true });
    writeFileSync(join(root, "data", "diary", "index.jsonl"), indexText, "utf8");

    // 插件半边：直接读器官的解析结果——坏形状行与坏行都不算一行，好行照常留下。
    const diaryOrgan = createDiary({ indexPath: join(root, "diary.jsonl"), now: () => 100000 });
    const parsed = diaryOrgan.data();
    check(
      "插件读：坏 id/file 行不算存在",
      !parsed.rows.some((row) => row.id === "d-evil" || row.file.includes("..")),
      JSON.stringify(parsed.rows),
    );
    check("插件读：好行照常留下", parsed.rows.some((row) => row.id === "d-good"), JSON.stringify(parsed.rows));
    check("插件读：坏行计数 2", parsed.bad === 2, String(parsed.bad));

    const agent = { session: { id: "s-two-readers" } };
    const h = makeHarness(root, agent);
    const section = h.status();
    // 索引有坏行时整块不注入（fail-safe）：所以「坏行不出现」在 section 里测不出差，
    // 真正守这条规则的是上面的器官断言。
    check("日记不注入：坏索引也不出现日记块", !section.includes("两口径对照"), section.slice(0, 120));
    check(
      "状态行报日记索引坏行数",
      section.includes("日记索引 2 行坏行"),
      section.split("\n").find((line) => line.includes("记忆图：库内")) ?? "",
    );

    let seq = 0;
    const runDiary = (args) => {
      seq += 1;
      const log = join(root, `.diary-${seq}.log`);
      const fd = openSync(log, "w");
      try {
        const status = spawnSync(process.execPath, [join(PLUGIN, "diary.mjs"), ...args], {
          stdio: ["ignore", fd, fd],
          // DSH_MEMORY_DATA 指向的是「数据」这一层（里面是 记忆/ 与 日记/），不是它的上一级。
          env: { ...process.env, DSH_MEMORY_DATA: join(root, "data"), DSH_SESSION_ID: "s-cli" },
        }).status;
        return { status, out: readFileSync(log, "utf8") };
      } finally {
        closeSync(fd);
      }
    };
    const listed = runDiary(["list"]);
    check(
      "日记坏行：CLI 读仍放行（好行照常列出）",
      listed.status === 0 && listed.out.includes("d-good"),
      listed.out.trim(),
    );
    check(
      "日记坏行：CLI 也不把坏 id/file 行当存在",
      !listed.out.includes("d-evil"),
      listed.out.trim(),
    );
    const added = runDiary(["add", "坏索引下的新条目"]);
    check(
      "日记坏行：CLI 写被拒（不带着坏行重建索引）",
      added.status !== 0 && added.out.includes("坏行"),
      `status=${added.status} ${added.out.trim()}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testDiaryWrite() {
  // 日记的对话口：一次写全 hook + 正文，不依赖 CLI；坏索引拒绝写入。
  const root = freshRoot("diary-write");
  try {
    const h = makeHarness(root);
    const exec = { agent: { session: { id: "s-diary-write" } } };
    const before = h.status();
    check("写日记前没有日记行", !before.includes("日记："), before.split("\n").find((line) => line.includes("日记")) ?? "");
    const made = await h.call(
      "diary_write",
      { hook: "一句话", body: "正文第一行\n正文第二行" },
      exec,
    );
    check("diary_write 建条目", made.status === "created" && typeof made.file === "string", JSON.stringify(made));
    // 日记不注入（2026-11-09 定案）：写完之后系统提示里也不该出现「日记：N 条」。
    // invalidateDiaryCache 仍保留——状态行的坏行提示要跟着刷新。
    const afterWrite = h.status();
    check(
      "写完日记后系统提示里仍无日记行",
      !afterWrite.includes("日记："),
      afterWrite.split("\n").find((line) => line.includes("日记")) ?? "",
    );
    const text = readFileSync(join(root, made.file), "utf8");
    check(
      "日记正文一次写全",
      text.includes("正文第一行") && text.includes("正文第二行"),
      text,
    );
    const index = readFileSync(join(root, "diary.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const row = index.find((item) => item.id === made.id);
    check(
      "日记索引行带 hook 与 author",
      row?.hook === "一句话" && row?.author === "s-diary-write",
      JSON.stringify(row),
    );
    let missing = null;
    try {
      await h.call("diary_write", { hook: "只有一句" }, exec);
    } catch (error) {
      missing = error;
    }
    check(
      "缺正文被拒（不建空条目）",
      missing !== null && String(missing.message).includes("body"),
      String(missing?.message ?? ""),
    );
    // 索引写不进去时，正文要回滚，不留孤儿（CLI 与工具共用写入核心）。
    // 先清掉上一次成功写入留下的 .bak（它是文件），再把同名位置占成目录制造失败。
    const mdBefore = readdirSync(root).filter((name) => name.endsWith(".md")).length;
    rmSync(join(root, "diary.jsonl.bak"), { force: true });
    mkdirSync(join(root, "diary.jsonl.bak"));
    let rollback = null;
    try {
      await h.call("diary_write", { hook: "写不进去", body: "正文" }, exec);
    } catch (error) {
      rollback = error;
    }
    check(
      "索引写入失败时正文回滚",
      rollback !== null && String(rollback.message).includes("正文已回滚"),
      String(rollback?.message ?? ""),
    );
    check(
      "回滚后没有留下孤儿正文",
      readdirSync(root).filter((name) => name.endsWith(".md")).length === mdBefore,
      readdirSync(root).filter((name) => name.endsWith(".md")).join(","),
    );
    // 清掉为制造失败而占位的 .bak 目录：否则下一条「坏索引拒绝写入」会被它连带挡下，
    // 变异 M41（partial 检查）就会假绿。
    rmSync(join(root, "diary.jsonl.bak"), { recursive: true, force: true });
    writeFileSync(join(root, "diary.jsonl"), "not json\n", "utf8");
    let bad = null;
    try {
      await h.call("diary_write", { hook: "坏索引", body: "正文" }, exec);
    } catch (error) {
      bad = error;
    }
    check("日记索引有坏行时拒绝写入", bad !== null, String(bad?.message ?? ""));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testAtomicWrite() {
  // 原子写的唯一实现：新文件落盘、旧内容进 .bak、成功后不留临时文件。
  const dir = mkdtempSync(join(tmpdir(), "memgraph-atomic-"));
  try {
    const target = join(dir, "index.jsonl");
    writeTextAtomic(target, "a\n");
    check("原子写：新文件落盘", readFileSync(target, "utf8") === "a\n");
    writeTextAtomic(target, "b\n");
    // 不要直接 readFileSync：.bak 不存在时那会抛错，整轮在断言之前就崩。
    // 变异检查只看退出码时，这会被记成"红了"，而没有任何断言真的失败（2026-11-14 核对 expect 时发现）。
    const bak = existsSync(`${target}.bak`) ? readFileSync(`${target}.bak`, "utf8") : "";
    check("原子写：旧内容进 .bak", bak === "a\n", bak);
    check("原子写：成功后不留临时文件", readdirSync(dir).every((name) => !name.includes(".tmp-")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const covers = ["lib/diary-write.mjs", "lib/atomic.mjs", "organs/diary.mjs", "index.js", "tools/diary-write.mjs"];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "testDiaryTwoReaders",
    asserts: [
      "插件读：坏 id/file 行不算存在",
      "插件读：好行照常留下",
      "插件读：坏行计数 2",
      "日记不注入：坏索引也不出现日记块",
      "状态行报日记索引坏行数",
      "日记坏行：CLI 读仍放行（好行照常列出）",
      "日记坏行：CLI 也不把坏 id/file 行当存在",
      "日记坏行：CLI 写被拒（不带着坏行重建索引）",
    ],
    run: async () => {
      await prologue();
      await testDiaryTwoReaders();
    },
  },
  {
    name: "testDiaryWrite",
    asserts: [
      "写日记前没有日记行",
      "diary_write 建条目",
      "写完日记后系统提示里仍无日记行",
      "日记正文一次写全",
      "日记索引行带 hook 与 author",
      "缺正文被拒（不建空条目）",
      "索引写入失败时正文回滚",
      "回滚后没有留下孤儿正文",
      "日记索引有坏行时拒绝写入",
    ],
    run: async () => {
      await prologue();
      await testDiaryWrite();
    },
  },
  {
    name: "testAtomicWrite",
    asserts: [
      "原子写：新文件落盘",
      "原子写：旧内容进 .bak",
      "原子写：成功后不留临时文件",
    ],
    run: async () => {
      await prologue();
      await testAtomicWrite();
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
