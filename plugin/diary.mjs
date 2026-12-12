// 日记的写入与检查。零依赖。
// 用法：
//   node diary.mjs add "一句话" [--body "正文"|--body -]  建条目（文件 + 索引行；正文可选，- 读 stdin）
//   node diary.mjs list [--limit N] [--offset N]  列条目（新→旧；默认全部）
//   node diary.mjs unreviewed [--limit N] [--offset N]  列还没有「重读」行的条目（旧→新；默认全部）
//   node diary.mjs show <id>               读正文（只读，不记账）
//   node diary.mjs mark <id> "一句话"      在正文末尾追加一行带时间戳的重读注
//   node diary.mjs archive <id> [--why "…"]  移进回收站并删索引行（可放回）
//   node diary.mjs trash                   列回收站
//   node diary.mjs purge <id>              从回收站永久删除（只认已在回收站的 id）
//   node diary.mjs rm <id>                 永久删除一条：先删索引行，再删正文
//   node diary.mjs verify                  对账：正文在不在、有没有孤儿、旧格式
//   node diary.mjs gc                      列出不在索引里的孤儿文件（只读，不删）
//   node diary.mjs migrate [--dry-run] [--author 名字]
//                                          旧索引进当前 schema：id/file/ts/hook/author 五字段
//
// 没有分数、没有评审记录：回读是手动的（用户说「检查日记」时跑），产出可以是零；
// 标记只记录真正发生过的改变（迁/注），不记录「留」。
// 索引有坏行/重复时：list/unreviewed/show/gc 仍可用；add/archive/rm/verify 会拒绝。
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from "./lib/fs-kernel.mjs";
import { basename, dirname, join, resolve, sep } from "node:path";

// 数据与代码分离：脚本在 记忆系统\plugin\，数据在 记忆系统\data\diary\。
// 目录名只在 lib/paths.mjs 定义一次；搬迁时用 DSH_MEMORY_DATA 覆盖，不必改代码。
import { DIARY_DIR, requireDataDir } from "./lib/paths.mjs";
import { fileSha, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { parseParams } from "./lib/cli-params.mjs";
import { isDiaryFileName, localIso, readDiaryIndex } from "./lib/diary-write.mjs";
// 2026-12-12（A13）：hook/why 是盘上旧数据也可能带换行的字段——打印前过 flat（渲染面的唯一出口），
// 否则一条记录会打印成两行，第二行看起来就是一条新结果。
import { flat } from "./lib/format.mjs";
import { createDiaryWrite } from "./organs/diary-write.mjs";
import { readText, appendText, readStdin } from "./lib/text-io.mjs";
import { localStamp } from "./lib/stamp.mjs";

const argv = process.argv.slice(2);
const [command, ...args] = argv;
// 参数表的唯一出口是 lib/cli-params.mjs（2026-12-10 M-10）：每个子命令一张闭合表，
// 拼错/重复/缺值一律 exit 2。原先每个分支各自 indexOf，`migrate --dryrun` 会被静默忽略并真迁移。
const PARAMS = {
  add: { known: ["--body"], flags: [] },
  list: { known: ["--limit", "--offset"], flags: [] },
  unreviewed: { known: ["--limit", "--offset"], flags: [] },
  archive: { known: ["--why"], flags: [] },
  migrate: { known: ["--author"], flags: ["--dry-run"] },
  show: { known: [], flags: [] },
  mark: { known: [], flags: [] },
  trash: { known: [], flags: [] },
  purge: { known: [], flags: [] },
  rm: { known: [], flags: [] },
  verify: { known: [], flags: [] },
  gc: { known: [], flags: [] },
};
// 认不出的子命令只认 --dir，然后落到末尾的用法（exit 1）——参数错也从同一张表报 exit 2。
const SPEC = Object.hasOwn(PARAMS, command) ? PARAMS[command] : { known: [], flags: [] };
/** 位置参数只在前缀（`add "一句话"`、`show <id>`）：第一个 `--` 之前原样保留，之后整段交给 parseParams。 */
function splitPayload(tokens) {
  const at = tokens.findIndex((token) => token.startsWith("--"));
  return at < 0 ? { head: tokens, tail: [] } : { head: tokens.slice(0, at), tail: tokens.slice(at) };
}
const { head, tail } = splitPayload(args);
const params = parseParams(tail, {
  known: new Set(["--dir", ...SPEC.known, ...SPEC.flags]),
  flags: new Set(SPEC.flags),
  usage: "node diary.mjs <add|list|unreviewed|show|mark|archive|trash|purge|rm|verify|gc|migrate> [参数…]",
});
// --dir：指到别处的日记目录（插件与测试用），也便于在副本上维护。
// 给了它就不再检查默认数据根，改为检查这个目录本身。它是全局选项，但要跟在子命令后面：
// 参数表是按子命令闭合的，`diary.mjs --dir X list` 现在会被当成「认不出的子命令」。
const DIR = params.has("--dir") ? String(params.get("--dir")).trim() : DIARY_DIR;
if (params.has("--dir")) {
  if (DIR.length === 0 || !existsSync(DIR)) {
    console.error(`数据目录不存在：${DIR}`);
    process.exit(1);
  }
} else {
  // 数据目录缺失就直说：比在深处抛 ENOENT 有用得多（路径只此一处，见 lib/paths.mjs）。
  try {
    requireDataDir();
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
const INDEX = join(DIR, "index.jsonl");
// 写入的唯一实现（器官；2026-11-25 从 lib 搬入，待办 19）。
const diaryWrite = createDiaryWrite({ dir: DIR, indexPath: INDEX });
const TRASH = join(DIR, "trash");
const TRASH_MANIFEST = join(TRASH, "manifest.jsonl");
// 回收站里的**条目文件**名（organs/diary-write.mjs 生成 `YYYY-MM-DD-d-<uuid>.md`；旧条目是
// `YYYY-MM-DD[-后缀].md`）。purge 只许删这种文件：`manifest.jsonl` 既是合法 basename、也在
// trash/ 内，但删掉它账本就清空、正文成孤儿（2026-12-09 PS-2 实跑复现）。
// 判据在 lib/diary-write.mjs 的 isDiaryFileName（索引解析也用它）。
// 作者身份只用来记「这条是谁写的」，不再有评审、没有「读者」概念。
// 缺身份时记 "unknown" 是哨兵，不是会话 id；历史条目也用它。
const AUTHOR_RAW = String(process.env.DSH_SESSION_ID ?? "").trim();
const AUTHOR = AUTHOR_RAW.length > 0 ? AUTHOR_RAW : "unknown";
function warnNoAuthor() {
  if (AUTHOR === "unknown") console.error('注意：未设置 DSH_SESSION_ID，作者记为 "unknown"。');
}
const DAY = 86400000;

/** 相对日记目录解析；越界（绝对路径、../）返回 null。 */
function inside(name) {
  const target = resolve(DIR, name);
  const root = resolve(DIR) + sep;
  return target.startsWith(root) ? target : null;
}
// BOM 在 lib/text-io.mjs 的 decodeUtf8 里剥；文件名时间戳在 lib/stamp.mjs。
function stamp(ts) {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : -Infinity;
}
function stampOldestFirst(ts) {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : Infinity;
}
function ageDays(ts) {
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.floor((Date.now() - parsed) / DAY));
}
function ageLabel(ts) {
  const age = ageDays(ts);
  return age === null ? "日期未知" : `${age} 天前`;
}
/** 重读注的时间戳：到分钟，人读得懂，排序也够用。 */
function localStampText() {
  return localIso().slice(0, 16).replace("T", " ");
}
/** 索引读取只有一份实现（lib/diary-write.mjs）；这里只把数据目录绑上去，并在读之前取 sha。 */
function readIndex() {
  // sha 必须在读索引之前取（与 organs/diary-write.mjs 的 add 同序）：读之后、写之前被人追加，
  // checked 写就会 STALE，而不是拿旧 rows 把那一行吃掉。
  const sha = fileSha(INDEX);
  return { ...readDiaryIndex(INDEX), sha };
}
function requireWritable() {
  const idx = readIndex();
  if (idx.status === "partial") {
    console.error(`索引有 ${idx.bad} 行坏行/重复；先备份再修，拒绝重写。`);
    process.exit(1);
  }
  if (idx.status === "error") {
    console.error(`索引读不到：${idx.error}；拒绝重写。`);
    process.exit(1);
  }
  return idx;
}
function warnIfPartial(idx) {
  if (idx.status === "partial") {
    console.error(`注意：索引有 ${idx.bad} 行坏行/重复；只读可用，写操作已拒绝。`);
  }
  if (idx.status === "error") {
    console.error(`索引读不到：${idx.error}。`);
  }
}
/** 原子写；失败抛错，由调用方决定是退出还是降级（回收站清单是派生物，不该拖垮已完成的主写入）。 */
function writeAtomic(path, text, sha) {
  try {
    writeTextAtomicChecked(path, text, sha);
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
function writeRows(rows, sha) {
  // 2026-12-05：CLI 的整份重写也过代际校验。原先三条写路径都用 plain writeTextAtomic，
  // 读之后别人 add 的那一行会被静默覆盖（插件 add 早已 checked；CLI 没跟）。
  try {
    writeTextAtomicChecked(INDEX, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", sha);
  } catch (error) {
    console.error(`${error?.message ?? error}`);
    process.exit(1);
  }
}
/**
 * 回收站清单（一行一条：id/file/ts/why）。
 * 读不到与坏行分开：读不到时不能当成「空回收站」，否则 purge 会对着空清单说「没有这个 id」。
 */
function readTrash() {
  // 读之前取 sha：purge 的整份重写要能发现「读之后别人追加了条目」。
  const sha = fileSha(TRASH_MANIFEST);
  if (!existsSync(TRASH_MANIFEST)) return { rows: [], bad: 0, sha };
  let raw = "";
  try {
    raw = readText(TRASH_MANIFEST);
  } catch (error) {
    return { rows: [], bad: 1, sha, error: String(error?.code ?? error?.message ?? "read error") };
  }
  const rows = [];
  let bad = 0;
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      bad += 1;
      continue;
    }
    if (entry === null || typeof entry.id !== "string" || typeof entry.file !== "string") {
      bad += 1;
      continue;
    }
    rows.push(entry);
  }
  return { rows, bad, sha };
}
function findRow(rows, id) {
  return rows.find((row) => row.id === id);
}
function printList(rows) {
  // 顺序由调用方决定：list 按新→旧，unreviewed 按旧→新。没有任何分数。
  for (const row of rows) {
    console.log(`${row.id}  ${ageLabel(row.ts)}  ${flat(row.hook ?? "")}`);
  }
}

// 分页参数（2026-12-10 PS-8）：解析与「未知/重复/缺值 exit 2」收口到 lib/cli-params.mjs——
// 原先手写 windowArg 对非数字静默落默认（`--limit abc` 打印全部），与 P2 收口不是同一族。
// 解析本身在上面的那次 parseParams（list/unreviewed 的参数表）；这里只读数并验数值。
// 数值本身再验一次：非负整数才收，错了当场 exit 2，不静默放行。
const PAGING_USAGE = "node diary.mjs list|unreviewed [--limit N] [--offset N]";
function windowArgs() {
  const read = (name) => {
    if (!params.has(name)) return null;
    const raw = params.get(name);
    if (!/^\d+$/.test(raw)) {
      console.error(`${name} 要非负整数（收到「${raw}」）。不给就是全部。\n用法：${PAGING_USAGE}`);
      process.exit(2);
    }
    return Number(raw);
  };
  return { skip: Math.max(0, read("--offset") ?? 0), take: Math.max(1, read("--limit") ?? Infinity) };
}

if (command === "add") {
  // 正文在写入时给全；--body - 读 stdin，避免命令行里引号/换行把长正文搅坏。
  // --body 只吃一个 token（引号里给全）；多词未加引号现在会落成「不认识的位置参数」→ exit 2。
  let body = "";
  if (params.has("--body")) {
    body = String(params.get("--body"));
    if (body === "-") body = readStdin();
  }
  const hook = head.join(" ").trim();
  if (hook.length === 0) {
    console.error('用法：node diary.mjs add "一句话" [--body "正文"|--body -]');
    process.exit(1);
  }
  // 2026-12-05（低7）：只做一次可读性预检，不把读到的索引传进器官——器官必须自己
  // 「先取 sha 再读」，否则中间窗口里的追加会被整份重写吃掉（CLI 路径的 H-2）。
  requireWritable();
  warnNoAuthor();
  try {
    const entry = diaryWrite.add({ hook, body, author: AUTHOR });
    console.log(`已建：${entry.id}  ${entry.file}`);
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
} else if (command === "list") {
  const idx = readIndex();
  // 2026-12-02（C-7）：索引读不到不能落到「没有条目」——紧邻的 unreviewed 早就 exit 1 了。
  if (idx.status === "error") {
    console.error(`索引读不到：${idx.error}；无法列出。`);
    process.exit(1);
  }
  warnIfPartial(idx);
  const { skip, take } = windowArgs();
  const rows = [...idx.rows].sort((a, b) => stamp(b.ts) - stamp(a.ts)).slice(skip, skip + take);
  printList(rows);
} else if (command === "unreviewed") {
  const idx = readIndex();
  if (idx.status === "error") {
    // 索引读不到不能落到「没有未检查的条目」——那是把「读不到」说成「没有」。
    console.error(`索引读不到：${idx.error}；无法列出未检查条目。`);
    process.exit(1);
  }
  warnIfPartial(idx);
  const { skip, take } = windowArgs();
  // 未检查 = 正文里没有行首「重读 」。正文缺失的也算未检查——那正是要看见的东西。
  const pending = idx.rows.filter((row) => {
    const path = inside(row.file);
    if (path === null) return true;
    try {
      return !/^重读 /m.test(readText(path));
    } catch {
      return true;
    }
  });
  const rows = [...pending].sort((a, b) => stampOldestFirst(a.ts) - stampOldestFirst(b.ts)).slice(skip, skip + take);
  // 判据是「一共有几条未检查」，不是「这一页有几条」：offset 越过末尾时不能报成「没有」。
  if (pending.length === 0) console.log("没有未检查的条目。");
  else if (rows.length === 0) console.log(`第 ${skip + 1} 条起没有更多未检查条目（共 ${pending.length} 条）。`);
  else printList(rows);
} else if (command === "show") {
  const idx = readIndex();
  // 2026-12-02（C-7）：索引读不到时不能落到「没有这个 id」——那是把故障说成查无此条。
  if (idx.status === "error") {
    console.error(`索引读不到：${idx.error}；无法定位条目。`);
    process.exit(1);
  }
  warnIfPartial(idx);
  const row = findRow(idx.rows, head[0]);
  if (row === undefined) {
    console.error(`没有这个 id：${head[0] || "(空)"}`);
    process.exit(1);
  }
  const path = inside(row.file);
  if (path === null) {
    console.error(`非法文件路径：${row.file}`);
    process.exit(1);
  }
  // 索引有行、正文没了（被手删、archive/rm 中途失败、孤儿被误清）是很正常的一种坏状态。
  // 这里不打裸栈：那会让人以为脚本坏了，而实际是数据缺了一块，verify/gc 能指出来。
  if (!existsSync(path)) {
    console.error(`正文缺失：${row.id} ${row.file}（跑 node diary.mjs verify / gc 查）`);
    process.exit(1);
  }
  console.log(readText(path));
} else if (command === "mark") {
  const idx = readIndex();
  warnIfPartial(idx);
  // 2026-12-08（P4）：索引读不到时，后面 findRow 必然空 → 报「没有这个 id」，把人引去查 id。
  // 这里先拦住：读不到就说读不到，与 show 等命令同一口径。
  if (idx.status === "error") {
    console.error(`日记索引读不到：${idx.error}；拒绝按 id 定位（这不是「没有这个 id」）。`);
    process.exit(1);
  }
  const row = findRow(idx.rows, head[0]);
  if (row === undefined) {
    console.error(`没有这个 id：${head[0] || "(空)"}`);
    process.exit(1);
  }
  const text = head.slice(1).join(" ").trim();
  if (text.length === 0) {
    console.error('用法：node diary.mjs mark <id> "一句话"');
    process.exit(1);
  }
  const path = inside(row.file);
  if (path === null || !existsSync(path)) {
    console.error(`正文缺失：${row.id} ${row.file}（跑 node diary.mjs verify 查）`);
    process.exit(1);
  }
  // 只追加、不改写正文：已检查状态就写在正文里，不再有第二份状态文件。
  const current = readText(path);
  const glue = current.endsWith("\n") ? "" : "\n";
  appendText(path, `${glue}\n重读 ${localStampText()}：${text}\n`);
  console.log(`已记重读：${row.id}`);
} else if (command === "archive") {
  const idx = requireWritable();
  const row = findRow(idx.rows, head[0]);
  if (row === undefined) {
    console.error(`没有这个 id：${head[0] || "(空)"}`);
    process.exit(1);
  }
  const why = String(params.get("--why") ?? "").trim();
  const bodyPath = inside(row.file);
  // row.file 已过白名单（无分隔符、无 ..），拼进 trash/ 仍在目录内。
  const trashPath = inside(join("trash", row.file));
  if (bodyPath === null || trashPath === null) {
    console.error(`非法文件路径：${row.file}`);
    process.exit(1);
  }
  try {
    mkdirSync(TRASH, { recursive: true });
  } catch (error) {
    console.error(`回收站目录不可用：${error?.code ?? error?.message}`);
    process.exit(1);
  }
  // 清单坏行/读不到时，像 purge/verify 一样先拒绝：此时文件还在原位、索引未动，
  // 修好清单后重跑即可。反过来先移动再发现清单坏，会留下“已归档但无法 purge”的死角。
  const trash = readTrash();
  if (trash.error !== undefined) {
    console.error(`回收站清单读不到：${trash.error}；索引未动。`);
    process.exit(1);
  }
  if (trash.bad > 0) {
    console.error(`回收站清单有 ${trash.bad} 行坏行；先备份再修，索引未动。`);
    process.exit(1);
  }
  // 顺序：先移文件，再记清单，最后删索引行。最后一步失败时文件已在回收站、清单也有记录，
  // 重跑 archive 会跳过移动、补写清单并补删索引（幂等）。反过来先删索引行，
  // 移动失败就会留下一条「索引说没有、文件还在」的孤儿，反而更难收拾。
  if (existsSync(bodyPath)) {
    try {
      renameSync(bodyPath, trashPath);
    } catch (error) {
      try {
        copyFileSync(bodyPath, trashPath);
        rmSync(bodyPath, { force: true });
      } catch (fallback) {
        console.error(`移动失败：${bodyPath} → ${trashPath}（${fallback?.code ?? fallback?.message}）；索引未动。`);
        process.exit(1);
      }
    }
  } else if (!existsSync(trashPath)) {
    console.error(`正文不在，回收站里也没有：${row.file}；先跑 node diary.mjs verify 查。`);
    process.exit(1);
  }
  if (!trash.rows.some((entry) => entry.id === row.id)) {
    try {
      appendText(
        TRASH_MANIFEST,
        `${JSON.stringify({ id: row.id, file: row.file, ts: localIso(), why })}\n`,
      );
    } catch (error) {
      // 文件已经安全躺在回收站里，只是少了「为什么删」这一句，不值得回滚。
      console.error(`已移入回收站，但清单没写成（${error?.code ?? error?.message}）：${row.file}`);
    }
  }
  writeRows(idx.rows.filter((item) => item.id !== row.id), idx.sha);
  console.log(`已归档：${row.id} → trash/${row.file}`);
} else if (command === "trash") {
  const trash = readTrash();
  if (trash.error !== undefined) {
    console.error(`回收站清单读不到：${trash.error}`);
    process.exit(1);
  }
  if (trash.rows.length === 0) {
    console.log("回收站是空的。");
  } else {
    for (const entry of [...trash.rows].sort((a, b) => stampOldestFirst(a.ts) - stampOldestFirst(b.ts))) {
      // why 同样是旧数据字段：带换行时 flat 折叠回一行，别让「为什么删」伪造出一条新结果。
      console.log(`${entry.id}  ${ageLabel(entry.ts)}  ${entry.file}${entry.why ? `  ${flat(entry.why)}` : ""}`);
    }
    if (trash.bad > 0) console.error(`注意：回收站清单有 ${trash.bad} 行坏行。`);
  }
} else if (command === "purge") {
  const trash = readTrash();
  if (trash.error !== undefined) {
    console.error(`回收站清单读不到：${trash.error}`);
    process.exit(1);
  }
  if (trash.bad > 0) {
    console.error(`回收站清单有 ${trash.bad} 行坏行；先备份再修，拒绝重写。`);
    process.exit(1);
  }
  const id = head[0];
  const entry = trash.rows.find((item) => item.id === id);
  if (entry === undefined) {
    console.error(`回收站里没有这个 id：${id || "(空)"}（直接删正文用 rm）`);
    process.exit(1);
  }
  // 清单只该存 basename，而且必须是**回收站里的条目文件**：
  // - 带分隔符或 .. 的条目会解析到日记目录内部（如 "../index.jsonl"），通过 inside 后把索引删掉；
  // - 合法 basename + 在目录内还不够：`manifest.jsonl` 两关都过，rmSync 会删掉回收站清单本身，
  //   随后回写因 sha 已变而退 STALE——账本清空、正文成孤儿（2026-12-09 PS-2）。
  // 条目命名规则见 lib/diary-write.mjs 的 isDiaryFileName；清单与其它文件一律拒。
  const name = entry.file;
  if (name !== basename(name) || !isDiaryFileName(name)) {
    console.error(`清单里的文件名不合法：${name}（只接受回收站内的条目文件名）`);
    process.exit(1);
  }
  const path = inside(join("trash", name));
  // 落在 trash/ 本身（不是它的子目录，也不是日记目录其它位置）才算回收站条目。
  if (path === null || dirname(path) !== resolve(TRASH)) {
    console.error(`非法文件路径：${name}`);
    process.exit(1);
  }
  // 2026-12-12：写序对调成「清单 → 正文」。清单先落，之后才动正文；清单写失败时回收站是自洽的
  // （正文在、条目在），writeAtomic 自己也会说「原文件未动」——不会留下「正文已删、清单还记着」的沉默死角。
  // 反过来先删正文时清单写失败：正文没了、清单还指着它，而话术只说清单写失败，没人知道正文也没了。
  const rest = trash.rows.filter((item) => item.id !== id);
  writeAtomic(TRASH_MANIFEST, rest.length > 0 ? `${rest.map((item) => JSON.stringify(item)).join("\n")}\n` : "", trash.sha);
  try {
    rmSync(path, { force: true });
  } catch (error) {
    // 走到这里是真·中间态：清单已经删掉这条记录，正文还躺在回收站里。必须点明，否则 verify 的孤儿
    // 报告看起来像「文件自己冒出来的」——沉默的不一致正是要避免的那种状态。
    console.error(
      `清单已删掉 ${id} 这条记录，但正文没删掉：${path}（${error?.code ?? error?.message}）；回收站里会多一个没有清单记录的孤儿文件，node diary.mjs verify 会报出来。`,
    );
    process.exit(1);
  }
  console.log(`已永久删除：${id}`);
} else if (command === "verify") {
  const idx = readIndex();
  if (idx.status === "partial") {
    console.error(`索引有 ${idx.bad} 行坏行/重复，先修索引再对账。`);
    process.exit(1);
  }
  if (idx.status === "error") {
    console.error(`索引读不到：${idx.error}`);
    process.exit(1);
  }
  const problems = [];
  // 旧格式（多字段或缺 author）不会让 readIndex 失败——它会照常被读、被写回。
  // verify 是诊断口，必须把它指出来，否则「数据与代码两套结构」会一直静默并存。
  const NORMAL_FIELDS = ["id", "file", "ts", "hook", "author"];
  const legacy = idx.rows.filter((row) => {
    const keys = Object.keys(row);
    return (
      keys.length !== NORMAL_FIELDS.length ||
      NORMAL_FIELDS.some((key) => !keys.includes(key)) ||
      typeof row.author !== "string" ||
      row.author.trim() === ""
    );
  });
  if (legacy.length > 0) {
    problems.push(`索引有 ${legacy.length} 条非当前 schema（旧字段或缺 author）；跑 node diary.mjs migrate`);
  }
  // 正文：索引里的每一条都必须有正文文件。
  for (const row of idx.rows) {
    const path = inside(row.file);
    if (path === null || !existsSync(path)) problems.push(`正文缺失：${row.id} ${row.file}`);
  }
  // 孤儿：正文不该出现在索引之外。
  const files = new Set(idx.rows.map((row) => row.file));
  const bodies = readDirNames(DIR);
  if (bodies.error !== "") problems.push(`日记目录读不到：${DIR}（${bodies.error}）`);
  for (const entry of bodies.names) {
    if (entry.endsWith(".md") && entry !== "00_说明.md" && !files.has(entry)) {
      problems.push(`孤儿正文：${entry}`);
    }
  }
  // 回收站：清单与目录必须对得上。回收站本来就不在索引里，所以单独对，不算孤儿正文。
  const trash = readTrash();
  if (trash.error !== undefined) problems.push(`回收站清单读不到：${trash.error}`);
  if (trash.bad > 0) problems.push(`回收站清单有 ${trash.bad} 行坏行`);
  const trashDir = readDirNames(TRASH);
  if (trashDir.error !== "") problems.push(`回收站目录读不到：${TRASH}（${trashDir.error}）`);
  const trashed = new Set(trash.rows.map((entry) => entry.file));
  for (const entry of trash.rows) {
    if (!trashDir.names.includes(entry.file)) problems.push(`回收站清单指向缺失文件：${entry.id} ${entry.file}`);
  }
  for (const name of trashDir.names) {
    if (name.endsWith(".md") && !trashed.has(name)) problems.push(`回收站孤儿：trash/${name}`);
  }
  if (problems.length > 0) {
    console.error(`对账失败：${problems.length} 项`);
    for (const problem of problems.slice(0, 10)) console.error(`  - ${problem}`);
    if (problems.length > 10) console.error(`  …另有 ${problems.length - 10} 项`);
    process.exit(1);
  }
  console.log(`对账通过：${idx.rows.length} 条；正文在、无孤儿；回收站 ${trash.rows.length} 条。`);
} else if (command === "rm") {
  const idx = requireWritable();
  const row = findRow(idx.rows, head[0]);
  if (row === undefined) {
    console.error(`没有这个 id：${head[0] || "(空)"}`);
    process.exit(1);
  }
  // 先删索引行：之后即使崩溃，也只是留下孤儿文件，不会出现"索引指向已删正文"。
  const rows = idx.rows.filter((item) => item.id !== row.id);
  writeRows(rows, idx.sha);
  let leftover = 0;
  const path = inside(row.file);
  if (path !== null) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      leftover += 1;
      console.error(`删不掉 ${path}：${error?.code ?? error?.message}`);
    }
  }
  console.log(`已删：${row.id}${leftover > 0 ? `（${leftover} 个文件残留，跑 diary gc 看）` : ""}`);
} else if (command === "gc") {
  const idx = readIndex();
  warnIfPartial(idx);
  const problems = [];
  const bodies = readDirNames(DIR);
  if (bodies.error !== "") problems.push(`日记目录读不到：${DIR}（${bodies.error}）`);
  const files = new Set(idx.rows.map((row) => row.file));
  const orphans = [];
  for (const entry of bodies.names) {
    if (entry.endsWith(".md") && entry !== "00_说明.md" && !files.has(entry)) orphans.push(entry);
  }
  // 回收站里没有清单记录的文件：说明某次 archive 在写清单前就断了。
  const trash = readTrash();
  // 清单读不到/有坏行时 trashed 不可信：此时不能把回收站里的文件全列成孤儿（2026-12-02 修）。
  if (trash.error !== undefined || (trash.bad ?? 0) > 0) {
    problems.push(`回收站清单不可信：${TRASH_MANIFEST}（${trash.error ?? `坏行 ${trash.bad} 条`}）`);
  }
  const trashDir = readDirNames(TRASH);
  if (trashDir.error !== "") problems.push(`回收站目录读不到：${TRASH}（${trashDir.error}）`);
  const trashed = new Set(trash.rows.map((entry) => entry.file));
  for (const name of trashDir.names) {
    if (name.endsWith(".md") && !trashed.has(name)) orphans.push(`trash/${name}`);
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    console.error("目录读不到，孤儿清单不完整。");
    process.exitCode = 1;
  }
  if (orphans.length > 0) {
    console.log(`孤儿文件 ${orphans.length} 个（只列不删）：\n${orphans.join("\n")}`);
  } else if (problems.length === 0) {
    console.log("没有孤儿文件。");
  }
} else if (command === "migrate") {
  // 旧索引（2026-11-05 的 pull/why/check/reads/lastRead/cash/state、缺 author）一次性迁到
  // 当前 schema：每行恰好 id/file/ts/hook/author。作者缺失时默认记 "unknown"——
  // 编一个会话 id 就是假数据；"unknown" 只表示「不知道谁写的」，不再有评审含义。
  // 迁移前把整份索引复制成快照（只增不覆盖），旧字段的内容（why/check）不会丢。
  const dryRun = params.has("--dry-run");
  const authorName = String(params.get("--author") ?? "").trim();
  const fillAuthor = authorName !== "" ? authorName : "unknown";
  const idx = readIndex();
  if (idx.status === "empty") {
    console.log("索引为空，无需迁移。");
    process.exit(0);
  }
  if (idx.status === "error") {
    console.error(`索引读不到：${idx.error}；拒绝迁移。`);
    process.exit(1);
  }
  if (idx.status === "partial") {
    console.error(`索引有 ${idx.bad} 行坏行/重复；先备份修好再迁移（迁移会重写整个索引，已拒绝）。`);
    process.exit(1);
  }
  const FIELDS = ["id", "file", "ts", "hook", "author"];
  const dropped = new Map();
  let filledAuthor = 0;
  const rows = idx.rows.map((row) => {
    const next = {
      id: row.id,
      file: row.file,
      ts: row.ts,
      hook: row.hook,
      author: typeof row.author === "string" && row.author.trim() !== "" ? row.author : fillAuthor,
    };
    for (const key of Object.keys(row)) {
      if (!FIELDS.includes(key)) dropped.set(key, (dropped.get(key) ?? 0) + 1);
    }
    if (next.author !== row.author) filledAuthor += 1;
    return next;
  });
  const changed = idx.rows.filter((row, index) => JSON.stringify(row) !== JSON.stringify(rows[index])).length;
  const droppedText = [...dropped.entries()].map(([key, count]) => `${key}×${count}`).join("、");
  if (changed === 0) {
    console.log(`索引已是新格式（${rows.length} 条），无需迁移。`);
    process.exit(0);
  }
  const staleState = idx.rows.filter((row) => row.state === "archived").length;
  console.log(
    `索引共 ${rows.length} 条，其中 ${changed} 条需要迁移；补 author ${filledAuthor} 条；丢弃字段 ${droppedText || "无"}。`,
  );
  if (staleState > 0) {
    console.error(
      `注意：${staleState} 条旧 state=archived——新机制没有归档态，迁移后会按「存在即显示」处理；不想要就先 diary rm。`,
    );
  }
  if (dryRun) {
    console.log("（dry-run，未写入。）");
    process.exit(0);
  }
  const snapshot = join(DIR, `index.pre-migrate-${localStamp()}.jsonl`);
  try {
    copyFileSync(INDEX, snapshot);
  } catch (error) {
    console.error(`迁移前快照失败（${error?.code ?? error?.message}）；未改索引。`);
    process.exit(1);
  }
  writeRows(rows, idx.sha);
  console.log(`已迁移 ${rows.length} 条；迁移前索引：${snapshot}`);
} else {
  console.log(
    [
      "用法：",
      '  node diary.mjs add "一句话"',
      "  node diary.mjs list [--limit N] [--offset N]",
      "  node diary.mjs unreviewed [--limit N] [--offset N]",
      "  node diary.mjs show <id>",
      '  node diary.mjs mark <id> "一句话"',
      '  node diary.mjs archive <id> [--why "为什么"]',
      "  node diary.mjs trash",
      "  node diary.mjs purge <id>",
      "  node diary.mjs rm <id>",
      "  node diary.mjs verify",
      "  node diary.mjs gc",
      "  node diary.mjs migrate [--dry-run] [--author 名字]",
    ].join("\n"),
  );
  process.exit(1);
}

/**
 * 列目录，并把「读不到」与「不存在」分开：
 * ENOENT 是正常状态（trash 可能还没建）；权限、被换成文件、磁盘错误必须报出来，
 * 否则 verify/gc 会把「读不到」伪装成「空目录」，说「没有孤儿文件」。
 */
function readDirNames(dir) {
  try {
    return { names: readdirSync(dir), error: "" };
  } catch (error) {
    if (error?.code === "ENOENT") return { names: [], error: "" };
    return { names: [], error: String(error?.code ?? error?.message ?? "read error") };
  }
}
