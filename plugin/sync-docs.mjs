#!/usr/bin/env node
// 文档同步的 CLI：**唯一写者**（2026-11-25 起；插件加载只读校验，不写盘）。
//
// 什么时候用它：
//   node sync-docs.mjs --check   闸门（gate 的 doc-check 与 guards 跑同一套判定）：漂移、文件地图漏项、文档策略错误、源码/文档读不到（坏编码或占用） → exit 2；行数超限只告警
//   node sync-docs.mjs           重写自动区 + 补文件地图（改了版本/工具/区表，或文档被手改之后跑）
//   node sync-docs.mjs --doc X [--file-map Y]
//                              换一份文档（自检用它造漂移副本）；地图默认写在副本旁边，--file-map 可显式指定
//
// 架构的投影不在文档里：要层/文件/导出摘要就跑 `node arch-report.mjs`；全量看 file-map.json。
import { existsSync } from "./lib/fs-kernel.mjs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fileSha, readChecked, writeTextAtomicChecked } from "./lib/atomic.mjs";
import { createDocSync } from "./lib/doc-sync.mjs";
import { SUITE_NAMES } from "./tests/suite-names.mjs";
import { bumpLocaleVersion } from "./lib/release.mjs";
import { parseParams } from "./lib/cli-params.mjs";
import { checkDocs, collectDocs } from "./lib/doc-policy.mjs";
import { checkRefs, collectCode } from "./lib/doc-refs.mjs";
import { DATA_DIR, changelogPath } from "./lib/paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

// 参数表闭合（2026-12-02）：未知参数、缺值、重复一律 exit 2。
// 旧实现用 indexOf 找已知参数、其余静默忽略——`--chek` 拼错一个字就会从「只读闸门」
// 滑进「重写自动区 + 补地图」的写盘模式，还 exit 0。
// 2026-12-08（P2）：实现收进 lib/cli-params.mjs，与 release / changelog 共用一份。
const KNOWN_ARGS = new Set(["--check", "--doc", "--file-map"]);
const params = parseParams(argv, {
  known: KNOWN_ARGS,
  flags: new Set(["--check"]),
  usage: "node sync-docs.mjs [--check] [--doc <手册路径>] [--file-map <地图路径>]",
});
const CHECK = params.get("--check") === true;
const LIVE_DOC = resolve(join(HERE, "..", "手册.md"));
const DOC = resolve(params.get("--doc") ?? LIVE_DOC);
// 文件地图：--file-map 显式优先；换了文档（副本）就默认写在副本旁边。
// 2026-12-02 实踩：自检用 --doc 指向副本时，CLI 仍把真 file-map.json 当写入目标——
// 一次临时文件的自检把探针文件写进了现场地图，`sync-docs --check` 才在下一轮红。
const FILE_MAP = params.get("--file-map") ?? "";
const fileMapPath =
  FILE_MAP !== "" ? resolve(FILE_MAP) : DOC !== LIVE_DOC ? join(dirname(DOC), "file-map.json") : undefined;
const docSync = createDocSync({
  suites: SUITE_NAMES,
  pluginDir: HERE,
  docPath: DOC,
  fileMapPath,
  // A-2：现场文档用真实数据根；--doc 副本沿用「文档旁边」的旧口径（副本通常没有 data/）。
  dataRoot: DOC === LIVE_DOC ? DATA_DIR : undefined,
});

function skip() {
  // 副本（--doc 指到别处，或插件被整棵拷到 tmp 做变异）没有手册/标记，是正常情形。
  // 判据用「同一目录里有没有 变更记录.md」——现场工作区有，tmp 里只拷了 plugin/ 就没有。
  const copy = LIVE_DOC !== DOC || !existsSync(changelogPath(dirname(LIVE_DOC)));
  if (!copy) {
    console.error(
      `现场手册没有可用的自动区：${DOC}\n` +
        "这会让 doc-check 永远显示一致（标记全丢时整条闸门失效）。先确认文件存在，并手工放回 <!-- auto:x -->…<!-- /auto:x -->，再跑 node plugin\\sync-docs.mjs。",
    );
    process.exit(2);
  }
  console.log(`跳过：找不到 ${DOC}，或里面没有 <!-- auto:* --> 标记（副本里正常）`);
  process.exit(0);
}

// 2026-12-10（待办 §一「发版三处版本的重复」）：locale 里的版本号是 package.json 的**派生物**，
// 唯一写者就是本 CLI。手改 locale 会被下一次 sync-docs 覆盖（--check 先把漂移报出来、点名文件）。
// 改写用 lib/release.mjs 的 bumpLocaleVersion：与 auto:version 同一个来源，不写第二套。
function localePlan(version) {
  const drift = [];
  const writes = [];
  for (const name of ["zh.json", "en.json"]) {
    const path = join(HERE, "locale", name);
    let checked;
    try {
      checked = readChecked(path);
    } catch (error) {
      drift.push(`locale/${name}：读不到（${String(error?.message ?? error).slice(0, 120)}）`);
      continue;
    }
    if (checked.missing) {
      drift.push(`locale/${name}：不存在`);
      continue;
    }
    const bumped = bumpLocaleVersion(checked.text, version);
    if (!bumped.ok) {
      drift.push(`locale/${name}：${bumped.error}`);
      continue;
    }
    if (bumped.text !== checked.text) {
      drift.push(`locale/${name}：版本不是 ${version}`);
      writes.push({ name, path, text: bumped.text, sha: checked.sha });
    }
  }
  return { drift, writes };
}

function uncomputable(result) {
  // PS-N2（2026-12-11）：读不到（坏编码 / 被占用）原先是裸栈 exit 1，与 --check 自己的
  // 「文档有问题 → exit 2」口径相反。算不出就是 doc-check 不通过，统一 exit 2、只给一句
  // 可读话术；exit 1 留给「算得出但写不进去」（下面的写失败分支）。
  console.error(`算不出该写什么：${result.reason ?? "未知原因"}。文档未改动。`);
  process.exit(2);
}

if (CHECK) {
  const result = docSync.plan();
  if (result.missing === true) skip();
  if (!result.ok) uncomputable(result);
  const problems = [];
  if (result.drift.length > 0) problems.push(`自动区漂移：\n- ${result.drift.join("\n- ")}`);
  if (result.uncovered.length > 0) problems.push(`§2 文件地图漏了：\n- ${result.uncovered.join("\n- ")}`);
  // 双向：多了的条目（文件已不存在）同样算错。单向对账只能发现"少"，发现不了"删了没清"。
  if (result.stale.length > 0) problems.push(`§2 文件地图多了（文件已不存在）：\n- ${result.stale.join("\n- ")}`);
  // 2026-12-04 审计：「（自动）」角色与文件头注释不一致时，--check 原先只改首行注释仍报绿。
  const mapPlan = docSync.autofillPlan();
  if (mapPlan.refreshed.length > 0) {
    problems.push(
      `§2 文件地图可刷新 ${mapPlan.refreshed.length} 条「（自动）」角色（文件头注释改过但地图没跟；跑 node plugin\\sync-docs.mjs）`,
    );
  }
  const docs = collectDocs(dirname(DOC));
  const { errors, warnings } = checkDocs(docs);
  if (errors.length > 0) problems.push(`文档策略错误：\n- ${errors.join("\n- ")}`);
  const refProblems = checkRefs([...docs, ...collectCode(HERE)]);
  if (refProblems.length > 0) problems.push(`引用解析失败：\n- ${refProblems.join("\n- ")}`);
  // 2026-12-10（待办 §一）：locale 的版本是 package.json 的派生物；漂移在这里点名文件报出来。
  const locale = localePlan(result.facts.version);
  if (locale.drift.length > 0) {
    problems.push(
      `locale 版本与 package.json 不一致（v${result.facts.version}）：\n- ${locale.drift.join("\n- ")}\n` +
        "（locale 的版本是派生物：跑 node plugin\\sync-docs.mjs 同步，手改无效）",
    );
  }
  for (const warning of warnings) console.log(`⚠ ${warning}`);
  if (problems.length > 0) {
    console.error(
      `${problems.join("\n")}\n\n跑 \`node plugin\\sync-docs.mjs\` 重写自动区并补文件地图；插件加载只校验、不写。`,
    );
    process.exit(2);
  }
  const summary = `v${result.facts.version}、${result.facts.resident.length} 个常驻工具 + ${result.facts.maintenance?.length ?? "?"} 个维护工具、${result.facts.suites.length} 个套件、${result.facts.sources.length} 个源文件`;
  console.log(`一致：${summary}，都在地图里。`);
  process.exit(0);
}

// 非 --check：先补地图（补全由 CLI 独占），再重写自动区；两处都只在真变时写。
const docSha = fileSha(DOC); // 读入前的 sha：写之前要比一次，别覆盖另一个进程刚改的内容
// 地图写到哪，与 docSync 读的是同一个路径：--file-map 优先，副本默认写副本旁边（2026-12-02）。
// 原来这里硬编码 join(HERE, "file-map.json")，于是 --doc 副本的自检仍会改现场地图。
const LIVE_MAP = join(HERE, "file-map.json");
const MAP_PATH = fileMapPath ?? LIVE_MAP;
// 读地图之前取 sha：autofillPlan 读的就是这一份，写之前要能发现别人改过。
const mapSha = fileSha(MAP_PATH);
const map = docSync.autofillPlan();
const mapChanged = map.filled.length > 0 || map.refreshed.length > 0 || map.removed.length > 0;
if (mapChanged)
  writeTextAtomicChecked(MAP_PATH, map.text, mapSha, {
    // 只有现场地图的旧版要进插件的 atomic 备份；副本旁边留 `${path}.bak` 即可。
    bakPath: MAP_PATH === LIVE_MAP ? join(HERE, "backups", "atomic", "file-map.json.bak") : "",
  });
const result = docSync.plan();
if (result.missing === true) skip();
if (!result.ok) uncomputable(result);
const summary = `v${result.facts.version}、${result.facts.resident.length} 个常驻工具 + ${result.facts.maintenance?.length ?? "?"} 个维护工具、${result.facts.suites.length} 个套件、${result.facts.sources.length} 个源文件`;
let wrote = false;
if (result.drift.length > 0) {
  const out = result.eol === "\r\n" ? result.text.replace(/\n/g, "\r\n") : result.text;
  // 与其它写盘同一条路：临时文件 → .bak → rename，半写不顶替正本。
  // 只有现场手册的旧版要落进插件的 atomic 备份；--doc 指向副本（自检造漂移）时，
  // 备份留在副本旁边——否则每次自检都会把真手册的 .bak 覆盖成假内容（2026-11-29 实踩：197 B「# 假手册」）。
  try {
    writeTextAtomicChecked(DOC, out, docSha, {
      bakPath: DOC === LIVE_DOC ? join(HERE, "backups", "atomic", "手册.md.bak") : "",
    });
    wrote = true;
  } catch (error) {
    console.error(`写不进去：${String(error?.message ?? error)}（文档可能仍然是旧的）`);
    process.exit(1);
  }
}
if (wrote) console.log(`已更新 ${DOC}\n  ${summary}`);
else console.log(`无需改动：${summary}`);
// 2026-12-10（待办 §一）：locale 跟着 package.json 走——同一来源（package.json）、同一写者（本 CLI）。
// 手册没漂移也要同步：两条路各自独立，不能因为文档已一致就跳过 locale。
const locale = localePlan(result.facts.version);
let wroteLocale = false;
for (const item of locale.writes) {
  try {
    writeTextAtomicChecked(item.path, item.text, item.sha, {
      bakPath: join(HERE, "backups", "atomic", "locale", `${item.name}.bak`),
    });
    wroteLocale = true;
  } catch (error) {
    console.error(`写不进去：locale/${item.name}（${String(error?.message ?? error)}）`);
    process.exit(1);
  }
}
if (wroteLocale) console.log(`已同步 locale/zh.json、locale/en.json 到 v${result.facts.version}`);
if (mapChanged) {
  console.log(`文件地图：补全 ${map.filled.length} 条、刷新 ${map.refreshed.length} 条、删除 ${map.removed.length} 条（角色取头注释，改一句更好）`);
}
if (result.uncovered.length > 0) {
  console.log(`⚠ §2 文件地图还漏 ${result.uncovered.length} 个源文件（重跑 --check 或手工补）：\n- ${result.uncovered.join("\n- ")}`);
}
if (!existsSync(DOC)) process.exit(0);
