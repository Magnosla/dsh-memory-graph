// 日记脚本回归测试。每个用例在独立临时目录里复制一份 diary.mjs，只碰副本。
// 用法：node 记忆系统\plugin\tests\diary-selftest.mjs
// 变异检查：node 记忆系统\plugin\tests\diary-mutate.mjs（自动逐处改坏副本，应见红）
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = process.env.DIARY_SRC ?? join(dirname(fileURLToPath(import.meta.url)), "..", "diary.mjs");

let pass = 0;
const fails = [];
const ONLY = process.env.DIARY_ONLY ?? "";
let casesRun = 0;
function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
    return;
  }
  fails.push(name);
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
}
function caseRun(name, fn) {
  if (ONLY !== "" && !name.includes(ONLY)) return;
  casesRun += 1;
  fn();
}

function caseDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `diary-${label}-`));
  mkdirSync(join(dir, "plugin"), { recursive: true });
  cpSync(SRC, join(dir, "plugin", "diary.mjs"));
  // diary.mjs 经 organs/diary-write.mjs 写盘（2026-11-25 从 lib 搬入），副本要把 organs/ 一起带上；
  // 同时从 ./lib/paths.mjs 取数据目录，lib/ 也不能缺，否则临时目录里 ../.. 解不出真实的数据根。
  cpSync(join(dirname(SRC), "lib"), join(dir, "plugin", "lib"), { recursive: true });
  cpSync(join(dirname(SRC), "organs"), join(dir, "plugin", "organs"), { recursive: true });
  mkdirSync(join(dir, "data", "diary"), { recursive: true });
  return { dir, data: join(dir, "data", "diary") };
}
let runSeq = 0;
function run(c, args, envOverride = {}) {
  // 沙箱里子进程的管道 stdio 会 EPERM；用文件描述符接输出，不走 pipe。
  runSeq += 1;
  const outPath = join(c.dir, `.out-${runSeq}.log`);
  const fd = openSync(outPath, "w");
  const env = { ...process.env, DSH_SESSION_ID: "s-test" };
  for (const [key, value] of Object.entries(envOverride)) {
    // null = 该项不设；"" = 设成空串。
    if (value === null) delete env[key];
    else env[key] = value;
  }
  let status = null;
  try {
    const result = spawnSync(process.execPath, [join(c.dir, "plugin", "diary.mjs"), ...args], {
      stdio: ["ignore", fd, fd],
      env,
    });
    status = result.status;
  } finally {
    closeSync(fd);
  }
  return { status, out: readFileSync(outPath, "utf8") };
}
function row(id, over = {}) {
  return {
    id,
    file: `2026-11-08-${id}.md`,
    ts: "2026-11-08T00:00:00.000Z",
    hook: `条目${id}`,
    author: "other",
    ...over,
  };
}
function writeIndex(c, rows) {
  writeFileSync(join(c.data, "index.jsonl"), `${rows.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
}
function bodyPath(c, id) {
  return join(c.data, `2026-11-08-${id}.md`);
}
function writeBody(c, id, tail = "") {
  writeFileSync(bodyPath(c, id), `时间：2026-11-08\n一句话：条目${id}\n\n正文${tail}\n`, "utf8");
}
function readIndexRows(c) {
  return readFileSync(join(c.data, "index.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}
function finish(c) {
  rmSync(c.dir, { recursive: true, force: true });
}

console.log("日记脚本自检\n");

// 1 坏日期：显示「日期未知」，不出现 NaN，并计入坏行
caseRun("1 坏日期：显示「日期未知」，不出现 NaN，并计入坏行", () => {
  const c = caseDir("ts");
  writeIndex(c, [row("d-ts", { ts: "not-a-date" })]);
  const r = run(c, ["list"]);
  check("坏日期显示「日期未知」", r.out.includes("日期未知") && !r.out.includes("NaN"), r.out.trim());
  check("坏日期计入坏行", r.out.includes("坏行"));
  finish(c);
});

// 2 重复 id：只出现一次，计入坏行
caseRun("2 重复 id：只出现一次，计入坏行", () => {
  const c = caseDir("dup");
  writeIndex(c, [row("d-dup"), row("d-dup", { hook: "重复" })]);
  const r = run(c, ["list"]);
  const dupLines = r.out.split("\n").filter((line) => line.startsWith("d-dup "));
  check("重复 id 只出现一次", dupLines.length === 1, r.out.trim());
  check("重复 id 计入坏行", r.out.includes("坏行"));
  finish(c);
});

// 3 越界 path 被丢弃
caseRun("3 越界 path 被丢弃", () => {
  const c = caseDir("file");
  writeIndex(c, [row("d-evil", { file: "../../evil.md" }), row("d-ok")]);
  const r = run(c, ["list"]);
  check("越界 file 被丢弃", !r.out.includes("d-evil"), r.out.trim());
  check("正常条目仍在", r.out.includes("d-ok"));
  finish(c);
});

// 4 hook 类型：计入坏行，仍按字符串显示
caseRun("4 hook 类型：计入坏行，仍按字符串显示", () => {
  const c = caseDir("hook");
  writeIndex(c, [row("d-hook", { hook: 12345 })]);
  const r = run(c, ["list"]);
  check("坏 hook 计入坏行", r.out.includes("坏行"));
  check("坏 hook 仍显示", r.out.includes("12345"));
  finish(c);
});

// 5 正文缺失：verify 失败
caseRun("5 正文缺失：verify 失败", () => {
  const c = caseDir("missing");
  writeIndex(c, [row("d-miss")]);
  const v = run(c, ["verify"]);
  check("正文缺失让 verify 失败", v.status !== 0 && v.out.includes("正文缺失"), `status=${v.status} ${v.out.trim()}`);
  finish(c);
});

// 6 孤儿正文：verify 失败
caseRun("6 孤儿正文：verify 失败", () => {
  const c = caseDir("orphan-body");
  writeIndex(c, [row("d-ok")]);
  writeBody(c, "d-ok");
  writeFileSync(join(c.data, "2026-11-08-orphan.md"), "时间：2026-11-08\n一句话：孤儿\n\n", "utf8");
  const v = run(c, ["verify"]);
  check("孤儿正文让 verify 失败", v.status !== 0 && v.out.includes("孤儿正文"), `status=${v.status} ${v.out.trim()}`);
  finish(c);
});

// 7 干净库：verify 通过，且回收站为 0 条
caseRun("7 干净库：verify 通过，且回收站为 0 条", () => {
  const c = caseDir("clean");
  writeIndex(c, [row("d-clean")]);
  writeBody(c, "d-clean");
  const v = run(c, ["verify"]);
  check("干净库 verify 通过", v.status === 0 && v.out.includes("对账通过"), `status=${v.status} ${v.out.trim()}`);
  check("干净库回收站为 0", v.out.includes("回收站 0 条"), v.out.trim());
  finish(c);
});

// 8 正文缺失：show 说人话，不抛裸栈
caseRun("8 正文缺失：show 说人话，不抛裸栈", () => {
  const c = caseDir("show-missing");
  writeIndex(c, [row("d-nobody")]);
  const r = run(c, ["show", "d-nobody"]);
  check(
    "正文缺失时 show 不抛裸栈",
    r.status !== 0 && r.out.includes("正文缺失") && !r.out.includes("Error:"),
    `status=${r.status} ${r.out.trim()}`,
  );
  finish(c);
});

// 9 unreviewed：只列没有「重读」行的，旧的先
caseRun("9 unreviewed：只列没有「重读」行的，旧的先", () => {
  const c = caseDir("unreviewed");
  writeIndex(c, [
    row("d-old", { ts: "2026-11-01T00:00:00.000Z" }),
    row("d-new", { ts: "2026-11-08T00:00:00.000Z" }),
    row("d-done", { ts: "2026-11-05T00:00:00.000Z" }),
  ]);
  writeBody(c, "d-old");
  writeBody(c, "d-new");
  writeBody(c, "d-done", "\n重读 2026-11-06 09:00：留\n");
  const r = run(c, ["unreviewed"]);
  const lines = r.out.split("\n").filter((line) => /^d-/.test(line));
  check("unreviewed 列出未检查的两条", r.out.includes("d-old") && r.out.includes("d-new") && !r.out.includes("d-done"), r.out.trim());
  check("unreviewed 旧的先", lines.length === 2 && lines[0].startsWith("d-old"), lines.join("|"));
  const limited = run(c, ["unreviewed", "--limit", "1"]);
  check("unreviewed --limit 生效", limited.out.split("\n").filter((line) => /^d-/.test(line)).length === 1, limited.out.trim());
  finish(c);
});

// 9b list/unreviewed：默认全部；--limit/--offset 只做分页
caseRun("9b list/unreviewed：默认全部；--limit/--offset 只做分页", () => {
  const c = caseDir("window");
  const rows = Array.from({ length: 12 }, (_, i) => {
    const n = String(i + 1).padStart(2, "0");
    return row(`d-${n}`, { ts: `2026-11-${n}T00:00:00.000Z` });
  });
  writeIndex(c, rows);
  for (const item of rows) writeBody(c, item.id);

  const all = run(c, ["list"]);
  check("list 默认列全部", all.out.split("\n").filter((line) => /^d-/.test(line)).length === 12, all.out.trim());
  const one = run(c, ["list", "--limit", "1"]);
  check("list --limit 生效", one.out.split("\n").filter((line) => /^d-/.test(line)).length === 1, one.out.trim());
  const second = run(c, ["list", "--limit", "1", "--offset", "1"]);
  check("list --offset 生效", second.out.includes("d-11") && !second.out.includes("d-12"), second.out.trim());
  const pending = run(c, ["unreviewed"]);
  check("unreviewed 默认列全部（不截断 10）", pending.out.split("\n").filter((line) => /^d-/.test(line)).length === 12, pending.out.trim());
  const past = run(c, ["unreviewed", "--offset", "20"]);
  check(
    "unreviewed offset 越过末尾时不报「没有」",
    past.out.includes("共 12 条") && !past.out.includes("没有未检查的条目"),
    past.out.trim(),
  );
  finish(c);
});

// 9c.（2026-12-10 PS-8）分页参数不许静默落默认：非数字/缺值 exit 2，且不打印条目。
// 原先 windowArg 对 `--limit abc` 返回 null，list 照样把全部条目打出来。
caseRun("9c 分页参数非法：exit 2，不静默打印全部", () => {
  const c = caseDir("window-bad");
  writeIndex(c, [row("d-1"), row("d-2")]);
  writeBody(c, "d-1");
  writeBody(c, "d-2");
  const abc = run(c, ["list", "--limit", "abc"]);
  check("list --limit abc：exit 2", abc.status === 2, `exit=${abc.status} ${abc.out.trim()}`);
  check("list --limit abc：点出参数名", abc.out.includes("--limit"), abc.out.trim());
  check("list --limit abc：不打印条目", !/^d-/m.test(abc.out), abc.out.trim());
  const missing = run(c, ["list", "--limit"]);
  check("list --limit 缺值：exit 2", missing.status === 2, `exit=${missing.status} ${missing.out.trim()}`);
  finish(c);
});

// 10 正文缺失的条目也算未检查
caseRun("10 正文缺失的条目也算未检查", () => {
  const c = caseDir("unreviewed-missing");
  writeIndex(c, [row("d-gone")]);
  const r = run(c, ["unreviewed"]);
  check("正文缺失时仍列为未检查", r.out.includes("d-gone"), r.out.trim());
  finish(c);
});

// 11 mark：追加一行带时间戳的重读注，不改原有正文
caseRun("11 mark：追加一行带时间戳的重读注，不改原有正文", () => {
  const c = caseDir("mark");
  writeIndex(c, [row("d-mk")]);
  writeBody(c, "d-mk");
  const before = readFileSync(bodyPath(c, "d-mk"), "utf8");
  const r = run(c, ["mark", "d-mk", "还是不说"]);
  check("mark 成功", r.status === 0 && r.out.includes("已记重读"), `status=${r.status} ${r.out.trim()}`);
  const text = readFileSync(bodyPath(c, "d-mk"), "utf8");
  check("重读行格式正确", /^重读 \d{4}-\d{2}-\d{2} \d{2}:\d{2}：还是不说$/m.test(text), text);
  check("原正文没被改写", text.startsWith(before.trimEnd()), text.slice(0, 40));
  const after = run(c, ["unreviewed"]);
  check("mark 之后不再列为未检查", !after.out.includes("d-mk"), after.out.trim());
  finish(c);
});

// 12 mark：正文缺失时拒绝，不建文件
caseRun("12 mark：正文缺失时拒绝，不建文件", () => {
  const c = caseDir("mark-missing");
  writeIndex(c, [row("d-gone")]);
  const r = run(c, ["mark", "d-gone", "x"]);
  check("正文缺失时 mark 拒绝", r.status !== 0 && r.out.includes("正文缺失"), `status=${r.status} ${r.out.trim()}`);
  check("mark 失败不建正文", !existsSync(bodyPath(c, "d-gone")));
  finish(c);
});

// 13 archive：正文进回收站、清单记 why、索引行删掉
caseRun("13 archive：正文进回收站、清单记 why、索引行删掉", () => {
  const c = caseDir("archive");
  writeIndex(c, [row("d-arc"), row("d-keep")]);
  writeBody(c, "d-arc");
  writeBody(c, "d-keep");
  const r = run(c, ["archive", "d-arc", "--why", "已迁进图"]);
  check("archive 成功", r.status === 0 && r.out.includes("已归档"), `status=${r.status} ${r.out.trim()}`);
  check("正文进了回收站", existsSync(join(c.data, "trash", "2026-11-08-d-arc.md")));
  check("原位置没有正文", !existsSync(bodyPath(c, "d-arc")));
  const rows = readIndexRows(c);
  check("索引行已删", rows.every((item) => item.id !== "d-arc") && rows.some((item) => item.id === "d-keep"), JSON.stringify(rows));
  const manifestPath = join(c.data, "trash", "manifest.jsonl");
  const manifest = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : "";
  check("清单记了 why", manifest.includes("已迁进图") && manifest.includes("d-arc"), manifest);

  const t = run(c, ["trash"]);
  check("trash 列出条目与 why", t.out.includes("d-arc") && t.out.includes("已迁进图"), t.out.trim());

  const v = run(c, ["verify"]);
  check("归档后 verify 通过", v.status === 0 && v.out.includes("回收站 1 条"), `status=${v.status} ${v.out.trim()}`);

  // 14 purge：删文件 + 去掉清单行
  const p = run(c, ["purge", "d-arc"]);
  check("purge 成功", p.status === 0, `status=${p.status} ${p.out.trim()}`);
  check("purge 删掉了回收站文件", !existsSync(join(c.data, "trash", "2026-11-08-d-arc.md")));
  check("purge 去掉了清单行", !readFileSync(join(c.data, "trash", "manifest.jsonl"), "utf8").includes("d-arc"));
  // 越界条目：清单里写 ../index.jsonl 会解析到日记目录内部，必须在删之前拒掉。
  appendFileSync(
    join(c.data, "trash", "manifest.jsonl"),
    `${JSON.stringify({ id: "d-evil", file: "../index.jsonl", ts: "2026-11-08T00:00:00.000Z", why: "x" })}\n`,
    "utf8",
  );
  const evil = run(c, ["purge", "d-evil"]);
  check("purge 拒绝清单里的越界文件名", evil.status !== 0 && evil.out.includes("不合法"), `status=${evil.status} ${evil.out.trim()}`);
  check("越界条目没有删掉索引", existsSync(join(c.data, "index.jsonl")));
  // PS-2（2026-12-09）：合法 basename + 在目录内 ≠ 条目文件。清单写成 manifest.jsonl 时，
  // 原来的两关都放行，purge 会把回收站清单本身删掉（随后回写 STALE：账本清空、正文成孤儿）。
  const manifestNow = () => readFileSync(join(c.data, "trash", "manifest.jsonl"), "utf8");
  appendFileSync(
    join(c.data, "trash", "manifest.jsonl"),
    `${JSON.stringify({ id: "d-manifest", file: "manifest.jsonl", ts: "2026-11-08T00:00:00.000Z", why: "x" })}\n`,
    "utf8",
  );
  const manifestBefore = manifestNow();
  const mf = run(c, ["purge", "d-manifest"]);
  check(
    "purge 拒绝把回收站清单当条目删",
    mf.status !== 0 && mf.out.includes("不合法") && mf.out.includes("manifest.jsonl"),
    `status=${mf.status} ${mf.out.trim()}`,
  );
  check(
    "回收站清单没有被删掉",
    existsSync(join(c.data, "trash", "manifest.jsonl")) && manifestNow() === manifestBefore,
    manifestNow(),
  );
  // 正常条目文件仍然能删（新造一条带日期前缀的条目）。
  writeFileSync(join(c.data, "trash", "2026-11-09-d-ps2.md"), "时间：2026-11-09\n一句话：条目d-ps2\n\n", "utf8");
  appendFileSync(
    join(c.data, "trash", "manifest.jsonl"),
    `${JSON.stringify({ id: "d-ps2", file: "2026-11-09-d-ps2.md", ts: "2026-11-09T00:00:00.000Z", why: "x" })}\n`,
    "utf8",
  );
  const okEntry = run(c, ["purge", "d-ps2"]);
  check(
    "正常条目文件仍能 purge",
    okEntry.status === 0 && !existsSync(join(c.data, "trash", "2026-11-09-d-ps2.md")) && !manifestNow().includes("d-ps2"),
    `status=${okEntry.status} ${okEntry.out.trim()}`,
  );
  const missing = run(c, ["purge", "d-arc"]);
  check("purge 找不到 id 时报错", missing.status !== 0 && missing.out.includes("回收站里没有这个 id"), `status=${missing.status} ${missing.out.trim()}`);
  finish(c);
});

// 15 archive 幂等：文件已在回收站、索引行还在 → 补删索引，不重复写清单
caseRun("15 archive 幂等：文件已在回收站、索引行还在 → 补删索引，不重复写清单", () => {
  const c = caseDir("archive-rerun");
  writeIndex(c, [row("d-arc")]);
  mkdirSync(join(c.data, "trash"), { recursive: true });
  writeFileSync(join(c.data, "trash", "2026-11-08-d-arc.md"), "时间：2026-11-08\n一句话：条目d-arc\n\n", "utf8");
  writeFileSync(
    join(c.data, "trash", "manifest.jsonl"),
    `${JSON.stringify({ id: "d-arc", file: "2026-11-08-d-arc.md", ts: "2026-11-08T00:00:00.000Z", why: "早先" })}\n`,
    "utf8",
  );
  const r = run(c, ["archive", "d-arc"]);
  check("重跑 archive 不报错", r.status === 0 && r.out.includes("已归档"), `status=${r.status} ${r.out.trim()}`);
  const lines = readFileSync(join(c.data, "trash", "manifest.jsonl"), "utf8").trim().split("\n");
  check("清单没有重复行", lines.length === 1, lines.join("|"));
  check("重跑补删了索引行", readIndexRows(c).length === 0, JSON.stringify(readIndexRows(c)));
  finish(c);
});

// 16 archive：索引有坏行时拒绝（重写索引会抹掉坏行）
caseRun("16 archive：索引有坏行时拒绝（重写索引会抹掉坏行）", () => {
  const c = caseDir("archive-partial");
  writeFileSync(join(c.data, "index.jsonl"), `${JSON.stringify(row("d-arc"))}\n{ 坏行\n`, "utf8");
  writeBody(c, "d-arc");
  const r = run(c, ["archive", "d-arc"]);
  check(
    "索引坏行时 archive 拒绝",
    r.status !== 0 && r.out.includes("拒绝重写"),
    `status=${r.status} ${r.out.trim()}`,
  );
  check("拒绝时正文没被移走", existsSync(bodyPath(c, "d-arc")));
  finish(c);
});

// 16b archive：回收站清单有坏行时拒绝，正文/索引都不动
caseRun("16b archive：回收站清单有坏行时拒绝，正文/索引都不动", () => {
  const c = caseDir("archive-trash-bad");
  writeIndex(c, [row("d-arc")]);
  writeBody(c, "d-arc");
  mkdirSync(join(c.data, "trash"), { recursive: true });
  writeFileSync(
    join(c.data, "trash", "manifest.jsonl"),
    `${JSON.stringify({ id: "d-old", file: "x.md", ts: "2026-11-08T00:00:00.000Z" })}\n{ 坏行\n`,
    "utf8",
  );
  const r = run(c, ["archive", "d-arc"]);
  check(
    "回收站清单坏行时 archive 拒绝",
    r.status !== 0 && r.out.includes("回收站清单有"),
    `status=${r.status} ${r.out.trim()}`,
  );
  check("拒绝时正文没被移走（清单坏）", existsSync(bodyPath(c, "d-arc")));
  check("拒绝时索引行还在", readIndexRows(c).some((item) => item.id === "d-arc"));
  finish(c);
});

// 17 索引坏行时，只读与追加仍可用
caseRun("17 索引坏行时，只读与追加仍可用", () => {
  const c = caseDir("partial-readonly");
  writeFileSync(join(c.data, "index.jsonl"), `${JSON.stringify(row("d-ok"))}\n{ 坏行\n`, "utf8");
  writeBody(c, "d-ok");
  const u = run(c, ["unreviewed"]);
  check("坏行时 unreviewed 仍列出好行", u.status === 0 && u.out.includes("d-ok") && u.out.includes("坏行"), `status=${u.status} ${u.out.trim()}`);
  const m = run(c, ["mark", "d-ok", "留"]);
  check("坏行时 mark 仍可用", m.status === 0 && readFileSync(bodyPath(c, "d-ok"), "utf8").includes("重读 "), `status=${m.status} ${m.out.trim()}`);
  finish(c);
});

// 18 回收站清单指向缺失文件：verify 失败
caseRun("18 回收站清单指向缺失文件：verify 失败", () => {
  const c = caseDir("trash-missing");
  writeIndex(c, [row("d-ok")]);
  writeBody(c, "d-ok");
  mkdirSync(join(c.data, "trash"), { recursive: true });
  writeFileSync(
    join(c.data, "trash", "manifest.jsonl"),
    `${JSON.stringify({ id: "d-x", file: "2026-11-08-d-x.md", ts: "2026-11-08T00:00:00.000Z", why: "" })}\n`,
    "utf8",
  );
  const v = run(c, ["verify"]);
  check(
    "回收站清单指向缺失文件时 verify 失败",
    v.status !== 0 && v.out.includes("回收站清单指向缺失文件"),
    `status=${v.status} ${v.out.trim()}`,
  );
  finish(c);
});

// 19 回收站孤儿：文件在 trash 里但清单没记
caseRun("19 回收站孤儿：文件在 trash 里但清单没记", () => {
  const c = caseDir("trash-orphan");
  writeIndex(c, [row("d-ok")]);
  writeBody(c, "d-ok");
  mkdirSync(join(c.data, "trash"), { recursive: true });
  writeFileSync(join(c.data, "trash", "2026-11-08-d-orphan.md"), "x", "utf8");
  const v = run(c, ["verify"]);
  check("回收站孤儿让 verify 失败", v.status !== 0 && v.out.includes("回收站孤儿"), `status=${v.status} ${v.out.trim()}`);
  const g = run(c, ["gc"]);
  check("gc 列出回收站孤儿", g.out.includes("trash/2026-11-08-d-orphan.md"), g.out.trim());
  finish(c);
});

// 20 带 BOM：索引能读能写（BOM 不是坏数据，别把它诊断成坏行）
caseRun("20 带 BOM：索引能读能写（BOM 不是坏数据，别把它诊断成坏行）", () => {
  const c = caseDir("bom");
  const bom = "\uFEFF";
  writeFileSync(join(c.data, "index.jsonl"), bom + JSON.stringify(row("d-bom")) + "\n", "utf8");
  writeBody(c, "d-bom");
  const l = run(c, ["list"]);
  check("索引带 BOM 不报坏行", l.status === 0 && !l.out.includes("坏行"), `status=${l.status} ${l.out.trim()}`);
  const v = run(c, ["verify"]);
  check("BOM 索引 verify 通过", v.status === 0 && v.out.includes("对账通过"), `status=${v.status} ${v.out.trim()}`);
  const a = run(c, ["add", "BOM 之后的新条目"]);
  check("索引带 BOM 仍可写入", a.status === 0 && a.out.includes("已建"), `status=${a.status} ${a.out.trim()}`);
  finish(c);
});

// 21 正文在写入时给全：--body 写进文件，不是留给事后补
caseRun("21 正文在写入时给全：--body 写进文件，不是留给事后补", () => {
  const c = caseDir("add-body");
  const a = run(c, ["add", "带正文的一条", "--body", "正文第一行"]);
  check("add --body 成功", a.status === 0 && a.out.includes("已建"), `status=${a.status} ${a.out.trim()}`);
  const files = readdirSync(c.data).filter((name) => name.endsWith(".md"));
  const text = files.length === 1 ? readFileSync(join(c.data, files[0]), "utf8") : "";
  check("正文一次写全", text.includes("正文第一行"), text);
  finish(c);
});

// 22 旧格式迁移：恰好五字段、缺 author 回填、旧字段进快照
caseRun("22 旧格式迁移：恰好五字段、缺 author 回填、旧字段进快照", () => {
  const c = caseDir("migrate");
  const legacy = {
    id: "d-legacy",
    file: "2026-11-05.md",
    ts: "2026-11-05T22:18:00+08:00",
    pull: 0.5,
    hook: "旧条目",
    why: "什么时候回来",
    check: "检查什么",
    reads: 0,
    lastRead: null,
    cash: 0,
    state: "alive",
  };
  writeFileSync(join(c.data, "2026-11-05.md"), "时间：2026-11-05\n一句话：旧条目\n\n正文\n", "utf8");
  writeIndex(c, [legacy, row("d-new")]);
  const dry = run(c, ["migrate", "--dry-run"]);
  check(
    "迁移 dry-run 不写盘",
    dry.status === 0 && readFileSync(join(c.data, "index.jsonl"), "utf8").includes('"pull"'),
    `status=${dry.status} ${dry.out.trim()}`,
  );
  const r = run(c, ["migrate", "--author", "cunzhi"]);
  check("旧格式迁移成功", r.status === 0 && r.out.includes("已迁移"), `status=${r.status} ${r.out.trim()}`);
  const rows = readIndexRows(c);
  check(
    "每行恰好五个字段",
    rows.every((item) => Object.keys(item).join(",") === "id,file,ts,hook,author"),
    JSON.stringify(rows),
  );
  check("缺 author 回填指定名字", rows.find((item) => item.id === "d-legacy")?.author === "cunzhi");
  check("新条目原样保留", rows.find((item) => item.id === "d-new")?.author === "other");
  const snaps = readdirSync(c.data).filter((name) => name.startsWith("index.pre-migrate-"));
  check(
    "迁移前快照保留旧字段",
    snaps.length === 1 && readFileSync(join(c.data, snaps[0]), "utf8").includes('"why"'),
    snaps.join(","),
  );
  finish(c);
});

// 23 已是新格式：迁移不动盘
caseRun("23 已是新格式：迁移不动盘", () => {
  const c = caseDir("migrate-clean");
  writeIndex(c, [row("d-clean")]);
  const before = readFileSync(join(c.data, "index.jsonl"), "utf8");
  const r = run(c, ["migrate"]);
  check("新格式无需迁移", r.status === 0 && r.out.includes("无需迁移"), `status=${r.status} ${r.out.trim()}`);
  check("无需迁移时不重写", readFileSync(join(c.data, "index.jsonl"), "utf8") === before);
  finish(c);
});

// 24 坏行/重复索引：拒绝迁移，不重写
caseRun("24 坏行/重复索引：拒绝迁移，不重写", () => {
  const c = caseDir("migrate-partial");
  writeFileSync(join(c.data, "index.jsonl"), `${JSON.stringify(row("d-ok"))}\n{ 坏行\n`, "utf8");
  const r = run(c, ["migrate"]);
  check(
    "坏行索引拒绝迁移",
    r.status !== 0 && r.out.includes("坏行") && r.out.includes("已拒绝"),
    `status=${r.status} ${r.out.trim()}`,
  );
  check("拒绝时索引未被重写", readFileSync(join(c.data, "index.jsonl"), "utf8").includes("{ 坏行"));
  finish(c);
});

// 25 目录读不到：不能伪装成「没有孤儿」
caseRun("25 目录读不到：不能伪装成「没有孤儿」", () => {
  const c = caseDir("dir-unreadable");
  writeIndex(c, [row("d-ok")]);
  writeBody(c, "d-ok");
  writeFileSync(join(c.data, "trash"), "not a dir", "utf8");
  const v = run(c, ["verify"]);
  check(
    "回收站读不到时 verify 失败",
    v.status !== 0 && v.out.includes("回收站目录读不到"),
    `status=${v.status} ${v.out.trim()}`,
  );
  const g = run(c, ["gc"]);
  check(
    "回收站读不到时 gc 报错并失败",
    g.status !== 0 && g.out.includes("回收站目录读不到"),
    `status=${g.status} ${g.out.trim()}`,
  );
  check("gc 不再说「没有孤儿文件」", !g.out.includes("没有孤儿文件"));
  finish(c);
});

// 26 旧格式行：verify 指出迁移，不静默通过
caseRun("26 旧格式行：verify 指出迁移，不静默通过", () => {
  const c = caseDir("legacy-row");
  writeFileSync(
    join(c.data, "index.jsonl"),
    `${JSON.stringify({
      id: "d-old",
      file: "2026-11-05.md",
      ts: "2026-11-05T22:18:00+08:00",
      pull: 0.5,
      hook: "旧",
      why: "w",
      check: "c",
      state: "alive",
    })}\n`,
    "utf8",
  );
  writeFileSync(join(c.data, "2026-11-05.md"), "时间：2026-11-05\n一句话：旧\n\n", "utf8");
  const v = run(c, ["verify"]);
  check("旧格式让 verify 失败", v.status !== 0 && v.out.includes("migrate"), `status=${v.status} ${v.out.trim()}`);
  check("失败信息说明条数", v.out.includes("1 条非当前 schema"), v.out.trim());
  finish(c);
});

// 27 add：索引写入失败时不留孤儿正文
caseRun("27 add：索引写入失败时不留孤儿正文", () => {
  const c = caseDir("add-index-fail");
  writeFileSync(join(c.data, "index.jsonl"), "", "utf8");
  mkdirSync(join(c.data, "index.jsonl.bak"));
  const r = run(c, ["add", "写不进去", "--body", "b"]);
  check(
    "索引失败时 add 报错",
    r.status !== 0 && r.out.includes("日记索引写入失败"),
    `status=${r.status} ${r.out.trim()}`,
  );
  check(
    "失败后没有留下正文",
    readdirSync(c.data).filter((name) => name.endsWith(".md")).length === 0,
    readdirSync(c.data).join(","),
  );
  check("失败信息说正文已回滚", r.out.includes("正文已回滚"), r.out.trim());
  finish(c);
});

// 28 时间戳用本地偏移，文件名取本地日期
caseRun("28 时间戳用本地偏移，文件名取本地日期", () => {
  const c = caseDir("local-time");
  const r = run(c, ["add", "本地时间", "--body", "b"], { TZ: "Pacific/Kiritimati" });
  check("add 成功（本地时区）", r.status === 0, `status=${r.status} ${r.out.trim()}`);
  const rows = readIndexRows(c);
  const ts = rows[0]?.ts ?? "";
  check("时间戳带本地偏移（+14:00）", ts.endsWith("+14:00"), ts);
  check("文件名取时间戳的日期", (rows[0]?.file ?? "").startsWith(`${ts.slice(0, 10)}-`), `${ts} / ${rows[0]?.file}`);
  const text = readFileSync(join(c.data, rows[0].file), "utf8");
  check("正文首行用同一时间戳", text.split("\n")[0] === `时间：${ts}`, text.split("\n")[0]);
  finish(c);
});

// 29 archive：清单读不到时拒绝，正文与索引都不动（不制造“回收站有文件、清单没记录”的孤儿）
caseRun("29 archive：清单读不到时拒绝，正文与索引都不动（不制造“回收站有文件、清单没记录”的孤儿）", () => {
  const c = caseDir("archive-manifest-fail");
  writeIndex(c, [row("d-arc")]);
  writeBody(c, "d-arc");
  mkdirSync(join(c.data, "trash"), { recursive: true });
  mkdirSync(join(c.data, "trash", "manifest.jsonl"));
  const r = run(c, ["archive", "d-arc"]);
  check(
    "清单读不到时 archive 拒绝",
    r.status !== 0 && r.out.includes("回收站清单读不到"),
    `status=${r.status} ${r.out.trim()}`,
  );
  check("拒绝时正文没被移走（清单读不到）", existsSync(bodyPath(c, "d-arc")));
  check("拒绝时索引行还在（清单读不到）", readIndexRows(c).some((item) => item.id === "d-arc"));
  finish(c);
});

if (ONLY !== "" && casesRun === 0) {
  console.error(`没有匹配的日记用例：${ONLY}`);
  process.exit(2);
}
console.log(`\n通过 ${pass} 项，失败 ${fails.length} 项`);
if (fails.length > 0) process.exitCode = 1;
