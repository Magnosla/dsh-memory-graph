// 日记脚本的变异检查：把每处修补逐一退回旧写法，diary-selftest 必须变红。
// 与 mutate-check.mjs 一个道理：没失败过的断言等于没有断言。
// 用法：node 记忆系统\plugin\tests\diary-mutate.mjs
//
// 锚点是**精确文本**：重构会让它失配。失配时这里会报「原文命中 N 次」并不计入"被捕获"，
// 属于响亮失败——改一下锚点即可，不会静默放过。
import { closeSync, cpSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url)); // plugin/tests
const PLUGIN = join(SRC, "..");
const BASE = join(PLUGIN, "..", "..", "tmp", "dmut");
const NODE = process.execPath;

const MUTATIONS = [
  {
    name: "M1 show 不查正文存在",
    old: "  if (!existsSync(path)) {",
    neu: "  if (false) {",
    expect: "正文缺失时 show 不抛裸栈",
  },
  {
    name: "M2 unreviewed 不看「重读」行",
    old: '      return !/^重读 /m.test(readText(path));',
    neu: "      return true;",
    expect: "unreviewed 列出未检查的两条",
  },
  {
    name: "M3 mark 不带时间戳",
    old: "`${glue}\\n重读 ${localStampText()}：${text}\\n`",
    neu: "`${glue}\\n重读：${text}\\n`",
    expect: "重读行格式正确",
  },
  {
    name: "M4 archive 不移动文件",
    old: "      renameSync(bodyPath, trashPath);",
    neu: "      void 0;",
    expect: "正文进了回收站",
  },
  {
    name: "M5 archive 不写回收站清单",
    old: `      appendText(
        TRASH_MANIFEST,
        \`\${JSON.stringify({ id: row.id, file: row.file, ts: localIso(), why })}\\n\`,
      );`,
    neu: "      void 0;",
    expect: "清单记了 why",
  },
  {
    name: "M6 purge 不去掉清单行",
    old: "  const rest = trash.rows.filter((item) => item.id !== id);",
    neu: "  const rest = trash.rows;",
    expect: "purge 去掉了清单行",
  },
  {
    name: "M7 archive 幂等不查清单（重复记账）",
    old: "  if (!trash.rows.some((entry) => entry.id === row.id)) {",
    neu: "  if (true) {",
    expect: "清单没有重复行",
  },
  {
    name: "M8 verify 不查回收站孤儿",
    old: '    if (name.endsWith(".md") && !trashed.has(name)) problems.push(`回收站孤儿：trash/${name}`);',
    neu: "    void 0;",
    expect: "回收站孤儿让 verify 失败",
  },
  {
    name: "M9 verify 不查清单指向的缺失文件",
    old: "    if (!trashDir.names.includes(entry.file)) problems.push(`回收站清单指向缺失文件：${entry.id} ${entry.file}`);",
    neu: "      void 0;",
    expect: "回收站清单指向缺失文件时 verify 失败",
  },
  {
    name: "M10 BOM 不剥",
    file: "lib/text-io.mjs",
    old: '  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {',
    neu: '  if (false) {',
    expect: "索引带 BOM 不报坏行",
  },
  {
    name: "M11 迁移保留旧字段",
    old: "    return next;",
    neu: "    return row;",
    expect: "每行恰好五个字段",
  },
  {
    name: "M12 迁移不回填 author",
    old: '      author: typeof row.author === "string" && row.author.trim() !== "" ? row.author : fillAuthor,',
    neu: "      author: row.author,",
    expect: "缺 author 回填指定名字",
  },
  {
    name: "M13 目录读不到当空目录",
    old: '    if (error?.code === "ENOENT") return { names: [], error: "" };',
    neu: '    return { names: [], error: "" };',
    expect: "回收站读不到时 verify 失败",
  },
  {
    name: "M14 verify 不检旧格式",
    old: "  if (legacy.length > 0) {",
    neu: "  if (false) {",
    expect: "旧格式让 verify 失败",
  },
  {
    name: "M15 索引失败不回滚正文",
    file: "organs/diary-write.mjs",
    old: "      rmSync(path, { force: true });",
    neu: "      void 0;",
    expect: "失败后没有留下正文",
  },
  {
    name: "M16 时间戳退回 UTC 偏移",
    file: "lib/diary-write.mjs",
    old: "  const offset = -date.getTimezoneOffset();",
    neu: "  const offset = 0;",
    expect: "时间戳带本地偏移（+14:00）",
  },
  {
    name: "M17 list 忽略 --offset",
    old: "  const rows = [...idx.rows].sort((a, b) => stamp(b.ts) - stamp(a.ts)).slice(skip, skip + take);",
    neu: "  const rows = [...idx.rows].sort((a, b) => stamp(b.ts) - stamp(a.ts)).slice(0, take);",
    expect: "list --offset 生效",
  },
  {
    name: "M18 list 忽略 --limit",
    old: `  const take = Math.max(1, windowArg("--limit") ?? Infinity);
  const rows = [...idx.rows].sort((a, b) => stamp(b.ts) - stamp(a.ts)).slice(skip, skip + take);`,
    neu: `  const take = Infinity;
  const rows = [...idx.rows].sort((a, b) => stamp(b.ts) - stamp(a.ts)).slice(skip, skip + take);`,
    expect: "list --limit 生效",
  },
  {
    name: "M19 unreviewed 默认截断 10",
    old: `  const take = Math.max(1, windowArg("--limit") ?? Infinity);
  // 未检查 = 正文里没有行首「重读 」。正文缺失的也算未检查——那正是要看见的东西。`,
    neu: `  const take = Math.min(10, Math.max(1, windowArg("--limit") ?? Infinity));
  // 未检查 = 正文里没有行首「重读 」。正文缺失的也算未检查——那正是要看见的东西。`,
    expect: "unreviewed 默认列全部（不截断 10）",
  },
];

const CASE_BY_NAME = {
  "M1 show 不查正文存在": "8 正文缺失：show",
  "M2 unreviewed 不看「重读」行": "9 unreviewed",
  "M3 mark 不带时间戳": "11 mark",
  "M4 archive 不移动文件": "13 archive",
  "M5 archive 不写回收站清单": "13 archive",
  "M6 purge 不去掉清单行": "13 archive",
  "M7 archive 幂等不查清单（重复记账）": "15 archive 幂等",
  "M8 verify 不查回收站孤儿": "19 回收站孤儿",
  "M9 verify 不查清单指向的缺失文件": "18 回收站清单指向缺失文件",
  "M10 BOM 不剥": "20 带 BOM",
  "M11 迁移保留旧字段": "22 旧格式迁移",
  "M12 迁移不回填 author": "22 旧格式迁移",
  "M13 目录读不到当空目录": "25 目录读不到",
  "M14 verify 不检旧格式": "26 旧格式行",
  "M15 索引失败不回滚正文": "27 add",
  "M16 时间戳退回 UTC 偏移": "28 时间戳",
  "M17 list 忽略 --offset": "9b list/unreviewed",
  "M18 list 忽略 --limit": "9b list/unreviewed",
  "M19 unreviewed 默认截断 10": "9b list/unreviewed",
};
const missingCase = MUTATIONS.filter((m) => CASE_BY_NAME[m.name] === undefined);
if (missingCase.length > 0) {
  console.log(`!! 缺少 case 映射：${missingCase.map((m) => m.name).join("、")}`);
  process.exit(1);
}

const src = readFileSync(join(PLUGIN, "diary.mjs"), "utf8");

// --check：只核锚点，不施变异（给底座用；0.1s 级别）。
if (process.argv.includes("--check")) {
  const problems = [];
  for (const m of MUTATIONS) {
    const file = m.file ?? "diary.mjs";
    const text = file === "diary.mjs" ? src : readFileSync(join(PLUGIN, file), "utf8");
    const hits = text.split(m.old).length - 1;
    if (hits !== 1) problems.push(`${m.name}：${file} 命中 ${hits} 次（应为 1）`);
  }
  console.log(`diary-mutate --check：${MUTATIONS.length} 条锚点，坏 ${problems.length}`);
  for (const item of problems) console.log(`  ${item}`);
  process.exitCode = problems.length === 0 ? 0 : 1;
  process.exit();
}

let bad = 0;
for (const [i, m] of MUTATIONS.entries()) {
  const dir = join(BASE, `m${i + 1}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "plugin"), { recursive: true });
  cpSync(join(SRC, "diary-selftest.mjs"), join(dir, "diary-selftest.mjs"));
  // diary.mjs 依赖 ./lib/paths.mjs 与 organs/diary-write.mjs：副本目录要能照原样解出 ../.. 的数据根。
  cpSync(join(PLUGIN, "lib"), join(dir, "plugin", "lib"), { recursive: true });
  cpSync(join(PLUGIN, "organs"), join(dir, "plugin", "organs"), { recursive: true });
  const file = m.file ?? "diary.mjs";
  const fileSrc = file === "diary.mjs" ? src : readFileSync(join(PLUGIN, file), "utf8");
  const hits = fileSrc.split(m.old).length - 1;
  if (hits !== 1) {
    console.log(`!! ${m.name}：原文命中 ${hits} 次（应为 1），变异无效`);
    bad += 1;
    continue;
  }
  const target = join(dir, "plugin", "diary.mjs");
  // DIARY_SRC 永远指向副本里的 diary.mjs；lib 的变异另写一份。
  cpSync(join(PLUGIN, "diary.mjs"), target);
  writeFileSync(join(dir, "plugin", file), fileSrc.replace(m.old, m.neu), "utf8");
  const caseName = CASE_BY_NAME[m.name];
  const outPath = join(dir, "mutate.log");
  const outFd = openSync(outPath, "w");
  let run;
  try {
    run = spawnSync(NODE, [join(dir, "diary-selftest.mjs")], {
      env: { ...process.env, DIARY_SRC: target, DIARY_ONLY: caseName },
      stdio: ["ignore", outFd, outFd],
    });
  } finally {
    closeSync(outFd);
  }
  const out = readFileSync(outPath, "utf8");
  const red = run.status !== 0 && out.includes(`FAIL ${m.expect}`);
  console.log(
    `\n== ${m.name}\n   case=${caseName}\n   exit=${run.status}  期望红：${m.expect}  → ${red ? "红（命中期望断言）" : "未命中（断言无效或红了别条）"}\n`,
  );
  if (!red) {
    const fails = out.split("\n").filter((line) => line.includes("FAIL")).slice(0, 3);
    if (fails.length > 0) console.log(fails.join("\n"));
    bad += 1;
  }
}

console.log(bad === 0 ? `\n${MUTATIONS.length} 个变异全部被捕获。` : `\n有 ${bad} 个变异没被捕获或无法施加。`);
process.exitCode = bad === 0 ? 0 : 1;
