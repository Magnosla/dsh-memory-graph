// 恢复路径序列：restore / purge / release / 版本回退 四条端到端断言。
// 真实 CLI 与真实函数组合只在临时副本上跑；不碰现场 data。
//
// 拥有：本套件的断言与临时副本的编排。
// 不拥有：夹具（../harness.mjs）、被调用的生产行为（tools/area.mjs、diary.mjs、release.mjs）。
// 依赖：../harness.mjs + node:child_process/fs/os/path。
// covers: tools/area.mjs, organs/ledger.mjs, lib/graph-file.mjs, diary.mjs, release.mjs, sync-docs.mjs

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, freshRoot, PLUGIN, runEach } from "../harness.mjs";
import { makeHarness } from "../plugin-harness.mjs";
import { createLedger } from "../../organs/ledger.mjs";
import { MARKER, parseRow } from "../../lib/changelog.mjs";

const TIMEOUT_MS = 120000;
const graphPathOf = (root) => join(root, "graph.json");

/** 跑一条 CLI；stdout/stderr 合成一段文本，调用方按 status 与正文断言。 */
function runCli(args, options = {}) {
  const run = spawnSync(process.execPath, args, {
    cwd: options.cwd ?? PLUGIN,
    encoding: "utf8",
    timeout: options.timeout ?? TIMEOUT_MS,
  });
  return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

/** diary.mjs 的 --dir 是全局选项，但要跟在子命令后面（参数表按子命令闭合）。 */
function diary(dir, ...args) {
  return runCli([join(PLUGIN, "diary.mjs"), ...args, "--dir", dir]);
}

/** 从 `已建：<id>  <file>` 里取回夹具 id 与正文文件名。 */
function addedEntry(run) {
  if (run?.status !== 0) throw new Error(`diary add 失败（exit=${run?.status}）：${String(run?.out ?? "").slice(0, 300)}`);
  const line = String(run.out)
    .split(/\r?\n/)
    .find((item) => item.trim().startsWith("已建："));
  const hit = /已建：(\S+)\s+(\S+\.md)/.exec(line ?? "");
  if (hit === null) throw new Error(`diary add 没有给出「已建」行：${String(run.out).slice(0, 300)}`);
  return { id: hit[1], file: hit[2] };
}

function linesOf(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "");
}

function manifestRows(dir) {
  return linesOf(join(dir, "trash", "manifest.jsonl")).map((line) => JSON.parse(line));
}

function indexRows(dir) {
  return linesOf(join(dir, "index.jsonl")).map((line) => JSON.parse(line));
}

function trashEntries(dir) {
  const trash = join(dir, "trash");
  if (!existsSync(trash)) return [];
  return readdirSync(trash).filter((name) => name !== "manifest.jsonl" && name.endsWith(".md"));
}

/**
 * 1）restore：写 → 归档 → memory_restore。归档走 memory_test（lesson 的归档路径），
 * 不走 memory_area remove——后者按设计会把区字段摘成 []，那就测不出「区不丢」。
 */
async function testRestoreSequence() {
  const root = freshRoot("restore-seq");
  try {
    const h = makeHarness(root, undefined, { maintenance: true });
    const target = await h.call("memory_write", { kind: "fact", key: "恢复序列·边另一端", summary: "被连的那条" });
    const node = await h.call("memory_write", {
      kind: "lesson",
      key: "恢复序列·归档再还原",
      summary: "序列断言",
      area: ["插件"],
    });
    const linked = await h.call("memory_link", { from: node.id, targets: [target.id], type: "supports", note: "恢复序列夹具" });
    const tested = await h.call("memory_test", { id: node.id, verdict: "broken", note: "序列：归档" });
    const archived = JSON.parse(readFileSync(graphPathOf(root), "utf8")).nodes.find((item) => item.id === node.id);
    check(
      "恢复序列：归档后 status=archived（restore 的前置状态）",
      linked.rejected?.length === 0 && tested?.id === node.id && archived?.status === "archived",
      `status=${archived?.status} link=${JSON.stringify(linked)}`,
    );

    const restored = await h.call("memory_restore", { id: node.id });
    const back = await h.call("memory_read", { id: node.id });
    check(
      "恢复序列：restore 后 status=active",
      restored?.status === "restored" && back.node?.status === "active",
      `restored=${JSON.stringify(restored)} status=${back.node?.status}`,
    );
    const dup = await h.call("memory_write", { kind: "fact", key: "恢复序列·归档再还原", summary: "同 key 再写" });
    check(
      "恢复序列：restore 后 byKey 可查（同 key 再写被判重复）",
      dup.status === "duplicate",
      JSON.stringify(dup),
    );
    const edge = (back.out ?? []).find((item) => item.to === target.id && item.type === "supports");
    check(
      "恢复序列：restore 后出边不丢且复活",
      edge !== undefined && edge.dead === false,
      JSON.stringify(back.out),
    );
    check(
      "恢复序列：restore 后区字段不丢",
      (back.node?.area ?? []).includes("插件"),
      JSON.stringify(back.node?.area),
    );

    // 新开 harness：只靠盘上的图再确认一遍，不信任上一实例的内存结果。
    const reopened = makeHarness(root);
    const again = await reopened.call("memory_read", { id: node.id });
    const againEdge = (again.out ?? []).find((item) => item.to === target.id && item.type === "supports");
    const againDup = await reopened.call("memory_write", { kind: "fact", key: "恢复序列·归档再还原", summary: "同 key 再写" });
    check(
      "恢复序列：新开 harness 读盘确认 status/byKey/边/区",
      again.node?.status === "active" &&
        againDup.status === "duplicate" &&
        againEdge?.dead === false &&
        (again.node?.area ?? []).includes("插件"),
      JSON.stringify({ status: again.node?.status, dup: againDup.status, edge: againEdge, area: again.node?.area }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 2）purge：add → archive → purge。两条一次归档、只永久删一条，
 * 「清单行数 == 回收站条目文件数」才能真正对账（空的 0 行对 0 条说明不了任何事）。
 */
async function testPurgeSequence() {
  const dir = mkdtempSync(join(tmpdir(), "restore-purge-"));
  try {
    const first = addedEntry(diary(dir, "add", "序列第一条", "--body", "第一条正文"));
    const second = addedEntry(diary(dir, "add", "序列第二条", "--body", "第二条正文"));
    const archiveFirst = diary(dir, "archive", first.id);
    const archiveSecond = diary(dir, "archive", second.id);
    const purged = diary(dir, "purge", first.id);
    const manifest = manifestRows(dir);
    const remaining = trashEntries(dir);
    check(
      "恢复序列：purge 删掉正文（另一条仍在回收站）",
      archiveFirst.status === 0 &&
        archiveSecond.status === 0 &&
        purged.status === 0 &&
        !existsSync(join(dir, "trash", first.file)) &&
        existsSync(join(dir, "trash", second.file)),
      `exit=${purged.status} ${purged.out.slice(0, 200)}`,
    );
    check(
      "恢复序列：purge 后清单行数与回收站条目一致",
      manifest.length === 1 && manifest[0].id === second.id && remaining.length === 1 && remaining[0] === second.file,
      `manifest=${JSON.stringify(manifest)} files=${JSON.stringify(remaining)}`,
    );
    check(
      "恢复序列：purge 后索引行已删",
      indexRows(dir).length === 0,
      JSON.stringify(indexRows(dir)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 坏清单副本：purge 必须拒绝，且正文/索引/清单一个字节都不动。
  const badDir = mkdtempSync(join(tmpdir(), "restore-purge-bad-"));
  try {
    const entry = addedEntry(diary(badDir, "add", "坏清单条目", "--body", "正文"));
    const archive = diary(badDir, "archive", entry.id);
    const manifestPath = join(badDir, "trash", "manifest.jsonl");
    const indexPath = join(badDir, "index.jsonl");
    const manifestWithBad = `${readFileSync(manifestPath, "utf8")}这不是一行 JSON\n`;
    writeFileSync(manifestPath, manifestWithBad, "utf8");
    const indexBefore = readFileSync(indexPath);
    const purged = diary(badDir, "purge", entry.id);
    check(
      "恢复序列：坏清单上 purge 拒绝且正文/索引/清单都没动",
      archive.status === 0 &&
        purged.status !== 0 &&
        purged.out.includes("坏行") &&
        existsSync(join(badDir, "trash", entry.file)) &&
        readFileSync(indexPath).equals(indexBefore) &&
        readFileSync(manifestPath, "utf8") === manifestWithBad,
      `exit=${purged.status} ${purged.out.slice(0, 240)}`,
    );
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
}

/** 把 记忆系统 整棵拷进临时目录（plugin + 变更记录 + 手册 + 一份图；排除 backups/）。 */
function replicaTree() {
  const root = mkdtempSync(join(tmpdir(), "restore-release-"));
  cpSync(PLUGIN, join(root, "plugin"), {
    recursive: true,
    filter: (from) => !/[\\/](backups|node_modules)([\\/]|$)/.test(from),
  });
  const memoryRoot = join(PLUGIN, "..");
  cpSync(join(memoryRoot, "手册.md"), join(root, "手册.md"));
  cpSync(join(memoryRoot, "变更记录.md"), join(root, "变更记录.md"));
  // 副本里「文档旁边」就是数据根：sync-docs 要用它算 auto:areas，缺了整份自动区算不出。
  mkdirSync(join(root, "data", "memory"), { recursive: true });
  cpSync(join(memoryRoot, "data", "memory", "graph.json"), join(root, "data", "memory", "graph.json"));
  return root;
}

function patchBump(version) {
  const [major, minor, patch] = String(version).split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function releaseRun(root, version) {
  return runCli([join(root, "plugin", "release.mjs"), "--version", version, "--notes", "测试"], {
    cwd: join(root, "plugin"),
  });
}

function releaseState(root) {
  return {
    version: JSON.parse(readFileSync(join(root, "plugin", "package.json"), "utf8")).version,
    changelog: readFileSync(join(root, "变更记录.md"), "utf8"),
    handbook: readFileSync(join(root, "手册.md"), "utf8"),
  };
}

/** 变更记录主表最后一行（最新插入）的版本；解析口径与 release 共用 lib/changelog.mjs。 */
function latestChangelogVersion(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith(MARKER));
  const rows = (at < 0 ? [] : lines.slice(0, at))
    .map(parseRow)
    .filter((row) => row !== null && row.version !== null);
  return rows.length === 0 ? "" : rows[rows.length - 1].version;
}

/**
 * 3）release：副本里跑真 CLI。写序是 package → 变更记录 → sync-docs；
 * 手册不可写时 sync-docs 失败，于是两文件已是新版本——这是既有写序，断言它，不修它。
 */
async function testReleaseSequence() {
  const root = replicaTree();
  const handbookPath = join(root, "手册.md");
  try {
    const version = patchBump(JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8")).version);
    const run = releaseRun(root, version);
    const after = releaseState(root);
    check(
      "恢复序列：release 两文件都写且版本一致",
      run.status === 0 && after.version === version && after.changelog.includes(`v${version}`),
      `exit=${run.status} pkg=${after.version} ${run.out.slice(0, 300)}`,
    );

    chmodSync(handbookPath, 0o444);
    const next = patchBump(after.version);
    const blocked = releaseRun(root, next);
    const half = releaseState(root);
    check(
      "恢复序列：手册不可写时 release 非 0 且两文件是已知半成品",
      blocked.status !== 0 &&
        half.version === next &&
        half.changelog.includes(`v${next}`) &&
        !half.handbook.includes(next),
      `exit=${blocked.status} pkg=${half.version} handbookHas=${half.handbook.includes(next)} ${blocked.out.slice(0, 240)}`,
    );

    // C9 §3：失败 → 重跑 → 收敛。失败只是 sync-docs 写不进手册，两文件已是 next；
    // release 的版本门槛要求严格大于当前（同版本重跑被 exit 2 挡死，见 sol N1），
    // 所以「新版本号」取半成品版本 +1（从套件起点算是 +3）。
    // 修好手册 = 恢复可写；失败那次把 手册.md.bak 也从只读源复制成了只读（copyFileSync 带属性），
    // 一并恢复——否则下一次写会在「备份」一步 EPERM。
    chmodSync(handbookPath, 0o666);
    const handbookBak = join(root, "plugin", "backups", "atomic", "手册.md.bak");
    if (existsSync(handbookBak)) chmodSync(handbookBak, 0o666);
    const converged = patchBump(half.version);
    const rerun = releaseRun(root, converged);
    const fixed = releaseState(root);
    const fixedLogVersion = latestChangelogVersion(fixed.changelog);
    check(
      "恢复序列：手册修好后重跑 release 收敛",
      rerun.status === 0 &&
        fixed.version === converged &&
        fixedLogVersion === `v${converged}` &&
        fixed.handbook.includes(`**${converged}**`),
      `exit=${rerun.status} pkg=${fixed.version} log=${fixedLogVersion} ${rerun.out.slice(0, 300)}`,
    );
    const docCheck = runCli([join(root, "plugin", "sync-docs.mjs"), "--check"], { cwd: join(root, "plugin") });
    check(
      "恢复序列：收敛后副本 sync-docs --check 一致",
      docCheck.status === 0 && docCheck.out.includes("一致"),
      `exit=${docCheck.status} ${docCheck.out.slice(0, 400)}`,
    );
  } finally {
    try {
      chmodSync(handbookPath, 0o666);
    } catch {
      // 文件可能已被清掉；清理不必因权限位失败。
    }
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * 4）版本不兼容：v2 主图 + 可读 v1 .bak。旧插件必须拒绝加载，不能拿 .bak 顶上、
 * 更不能写回主文件——那会把新格式的数据替换成旧备份（数据丢失）。
 */
async function testVersionUnsupportedNoFallback() {
  const root = freshRoot("version-unsupported");
  try {
    const v1 = readFileSync(graphPathOf(root));
    writeFileSync(`${graphPathOf(root)}.bak`, v1);
    const data = JSON.parse(v1.toString("utf8"));
    data.version = 2;
    const v2 = `${JSON.stringify(data)}\n`;
    writeFileSync(graphPathOf(root), v2, "utf8");
    const bakBefore = readFileSync(`${graphPathOf(root)}.bak`);

    const ledger = createLedger({ graphPath: graphPathOf(root) });
    ledger.load();
    check(
      "恢复序列：版本不兼容 loadError 是版本专用值（不是 GRAPH_CORRUPT）",
      ledger.loadError === "GRAPH_VERSION_UNSUPPORTED",
      `loadError=${ledger.loadError}`,
    );
    let requireError = null;
    try {
      ledger.requireLoaded();
    } catch (error) {
      requireError = error;
    }
    const requireText = String(requireError?.message ?? "");
    check(
      "恢复序列：版本不兼容 requireLoaded 说升级插件/回退数据",
      requireText.includes("升级插件") && requireText.includes("回退数据") && !requireText.includes("损坏"),
      requireText || "没有报错",
    );
    const health = ledger.healthLine();
    check(
      "恢复序列：版本不兼容的健康行点名版本、不说损坏",
      health.includes("GRAPH_VERSION_UNSUPPORTED") && health.includes("版本") && !health.includes("损坏"),
      health,
    );
    check(
      "恢复序列：版本不兼容拒绝回退 .bak（主图字节不变、无写回）",
      readFileSync(graphPathOf(root)).equals(Buffer.from(v2, "utf8")) &&
        readFileSync(`${graphPathOf(root)}.bak`).equals(bakBefore),
      `main=${readFileSync(graphPathOf(root), "utf8").slice(0, 100)}`,
    );

    // 端到端：插件经 harness 加载同一份图 → 工具 fail-closed，状态行点名版本。
    const h = makeHarness(root);
    let toolError = null;
    try {
      await h.call("memory_search", { query: "任意" });
    } catch (error) {
      toolError = error;
    }
    check(
      "恢复序列：版本不兼容时工具 fail-closed 且状态行点名版本",
      toolError !== null &&
        String(toolError?.message ?? "").includes("记忆图不可用") &&
        h.status().includes("GRAPH_VERSION_UNSUPPORTED"),
      `${String(toolError?.message ?? "")} | ${h.status()}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const covers = [
  "organs/ledger.mjs",
  "lib/graph-file.mjs",
  "lib/changelog.mjs",
  "diary.mjs",
  "release.mjs",
  "sync-docs.mjs",
];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "恢复序列：归档后 status=archived（restore 的前置状态）",
      "恢复序列：restore 后 status=active",
      "恢复序列：restore 后 byKey 可查（同 key 再写被判重复）",
      "恢复序列：restore 后出边不丢且复活",
      "恢复序列：restore 后区字段不丢",
      "恢复序列：新开 harness 读盘确认 status/byKey/边/区",
      "恢复序列：purge 删掉正文（另一条仍在回收站）",
      "恢复序列：purge 后清单行数与回收站条目一致",
      "恢复序列：purge 后索引行已删",
      "恢复序列：坏清单上 purge 拒绝且正文/索引/清单都没动",
      "恢复序列：release 两文件都写且版本一致",
      "恢复序列：手册不可写时 release 非 0 且两文件是已知半成品",
      "恢复序列：手册修好后重跑 release 收敛",
      "恢复序列：收敛后副本 sync-docs --check 一致",
      "恢复序列：版本不兼容 loadError 是版本专用值（不是 GRAPH_CORRUPT）",
      "恢复序列：版本不兼容 requireLoaded 说升级插件/回退数据",
      "恢复序列：版本不兼容的健康行点名版本、不说损坏",
      "恢复序列：版本不兼容拒绝回退 .bak（主图字节不变、无写回）",
      "恢复序列：版本不兼容时工具 fail-closed 且状态行点名版本",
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
  await runEach([
    ["testRestoreSequence", testRestoreSequence],
    ["testPurgeSequence", testPurgeSequence],
    ["testReleaseSequence", testReleaseSequence],
    ["testVersionUnsupportedNoFallback", testVersionUnsupportedNoFallback],
  ]);
}
