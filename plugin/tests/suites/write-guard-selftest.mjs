// write 守卫的单元测试：规则本身，用注入的 stat/lines，不碰真实工作区。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, checkHas, PLUGIN } from "../harness.mjs";
import { MEMORY_DIR } from "../../lib/paths.mjs";
import { isUnder } from "../../lib/guard-path.mjs";
import { mutationInFlight as mutationLockInFlight } from "../../lib/mutation-lock.mjs";
import { createWriteGuard } from "../../lib/write-guard.mjs";

// 守卫必填工作区根与图路径：本套件的绝对路径用例统一用这个基准（相对路径用例另给 relDir 的根）。
const WS = "C:\\ws";
const GRAPH = join(MEMORY_DIR, "graph.json");

export const covers = [
  "lib/write-guard.mjs",
  "lib/guard-path.mjs",
  "lib/mutation-lock.mjs",
  "lib/paths.mjs",
];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "write 新建放行",
      "没读过的覆写被拒",
      "read 自身放行",
      "读全文后覆写放行",
      "只读部分不算读过",
      "读过后文件变了仍拒",
      "新建 write 放行",
      "写后立即覆写放行",
      "写后文件变了仍拒",
      "edit 后覆写仍要读",
      "非 write 工具放行",
      "缺路径放行",
      "记忆图保护用注入的 graphPath",
      "记忆图不许用 edit 手改",
      "记忆图的 write 也拒（含 .bak）",
      "相对路径的新建放行",
      "相对读 → 相对写放行",
      "相对读 → 绝对写放行",
      "相对读半段 → 拒",
      "大小写不同的写法认成同一份",
      "工作区根惰性取：两次调用各按当时的服务值解析",
      "服务缺失：相对写被拒，文案含原因/修法/未执行",
      "服务缺失：不退回三层推断",
      "服务缺失：相对 edit 同样被拒（三要素）",
      "服务缺失：绝对路径不需要基准，不误报工作区根",
      "B 级文件 edit 被拒",
      "B 级文件 write 也被拒（读过后仍然拒）",
      "包管理器状态 write 也拒",
      "尾点变体的 B 级文件 edit 也被拒",
      "尾点变体的 patch write 也被拒",
      "非 profile 的同名 patch 不被当成 profile 组合文件",
      "变异在跑时拒改插件树",
      "变异在跑时插件树外不被锁挡（落回普通规则）",
      "锁清掉后回到普通规则（不再提变异）",
      "坏锁：返回话术而不是抛异常",
      "失败 read 撤回窗口后覆写被拒",
      "撤回只撤失败那次，成功读的窗口保留",
      "没登记过的 dropRead 不动上一次成功读",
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
  const files = new Map([
    ["C:\\x\\a.md", { text: "第一行\n第二行\n第三行\n", mtimeMs: 100, size: 30 }],
    ["C:\\x\\b.md", { text: "x\n第二行\n", mtimeMs: 100, size: 10 }],
  ]);
  const exists = (path) => files.has(path);
  const stat = (path) => ({ mtimeMs: files.get(path).mtimeMs, size: files.get(path).size });
  const lines = (path) => {
    const text = files.get(path).text;
    return text.endsWith("\n") ? text.split(/\r?\n/).length - 1 : text.split(/\r?\n/).length;
  };
  const guard = createWriteGuard({ exists, stat, lines, workspaceRoot: WS, graphPath: GRAPH });

  check("write 新建放行", guard({ name: "write", arguments: { file_path: "C:\\x\\new.md" } }) === undefined);
  const unread = guard({ name: "write", arguments: { file_path: "C:\\x\\a.md" } });
  check("没读过的覆写被拒", typeof unread === "string" && unread.includes("先 read"), unread ?? "");

  check("read 自身放行", guard({ name: "read", arguments: { file_path: "C:\\x\\a.md" } }) === undefined);
  check(
    "读全文后覆写放行",
    guard({ name: "write", arguments: { file_path: "C:\\x\\a.md" } }) === undefined,
    "读过 a.md 之后仍被拒",
  );

  guard({ name: "read", arguments: { file_path: "C:\\x\\b.md", limit: 1 } });
  const partial = guard({ name: "write", arguments: { file_path: "C:\\x\\b.md" } });
  check("只读部分不算读过", typeof partial === "string" && partial.includes("没读到"), partial ?? "");

  files.get("C:\\x\\a.md").mtimeMs = 200;
  const changed = guard({ name: "write", arguments: { file_path: "C:\\x\\a.md" } });
  check("读过后文件变了仍拒", typeof changed === "string" && changed.includes("变过"), changed ?? "");

  // 2026-12-01：成功 write 也算知道全文（新建后立刻覆写放行）；写后变过就失效。
  const fresh = "C:\\x\\c.md";
  check("新建 write 放行", guard({ name: "write", arguments: { file_path: fresh } }) === undefined);
  files.set(fresh, { text: "a\n", mtimeMs: 100, size: 2 });
  guard.noteWritten({ name: "write", arguments: { file_path: fresh } });
  check("写后立即覆写放行", guard({ name: "write", arguments: { file_path: fresh } }) === undefined);
  files.get(fresh).mtimeMs = 200;
  const afterWriteChange = guard({ name: "write", arguments: { file_path: fresh } });
  check("写后文件变了仍拒", typeof afterWriteChange === "string", afterWriteChange ?? "");

  // edit 成功不授予「已知全文」：它只证明改的那段与磁盘一致。
  const edited = "C:\\x\\d.md";
  files.set(edited, { text: "a\nb\n", mtimeMs: 100, size: 4 });
  guard({ name: "read", arguments: { file_path: edited } });
  guard({ name: "edit", arguments: { file_path: edited } });
  files.get(edited).mtimeMs = 150; // edit 让文件变了
  const afterEdit = guard({ name: "write", arguments: { file_path: edited } });
  check("edit 后覆写仍要读", typeof afterEdit === "string", afterEdit ?? "");

  check("非 write 工具放行", guard({ name: "edit", arguments: { file_path: "C:\\x\\a.md" } }) === undefined);
  check("缺路径放行", guard({ name: "write", arguments: {} }) === undefined);

  // 记忆图：agent 的 edit/write 一律拒（2026-11-30：手改会被插件回合末 flush 写回，实测丢过 6 处）。
  const graphGuard = createWriteGuard({
    exists: () => true,
    stat: () => ({ mtimeMs: 1, size: 1 }),
    lines: () => 2,
    pluginDir: "C:\\ws\\_AI协作区\\记忆系统\\plugin",
    workspaceRoot: WS, graphPath: GRAPH,
  });
  const graphPath = join(MEMORY_DIR, "graph.json");
  // 数据根由组合根注入（config.root / DSH_MEMORY_DATA 的唯一结果）；静态口径钉住「守卫别再自己拼」。
  const wgSource = readFileSync(join(PLUGIN, "lib", "write-guard.mjs"), "utf8");
  check(
    "记忆图保护用注入的 graphPath",
    wgSource.includes("graphPath") && !wgSource.includes("MEMORY_DIR"),
    "",
  );
  const graphEdit = graphGuard({
    name: "edit",
    arguments: { file_path: graphPath, old_string: "a", new_string: "b" },
  });
  check("记忆图不许用 edit 手改", typeof graphEdit === "string" && graphEdit.includes("memory_write"), graphEdit ?? "");
  const graphWrite = graphGuard({ name: "write", arguments: { file_path: `${graphPath}.bak` } });
  check(
    "记忆图的 write 也拒（含 .bak）",
    typeof graphWrite === "string" && graphWrite.includes("唯一写者"),
    graphWrite ?? "",
  );

  // 相对路径：按宿主给的工作区根（WS）解析。2026-11-21 前相对读整条被跳过，相对读 → 绝对写被误拒。
  // 2026-12-09（HS-6）：基准不再由插件树推，只来自宿主服务（本套件用 WS 显式给）。
  files.set("C:\\ws\\a.md", { text: "第一行\n第二行\n", mtimeMs: 100, size: 20 });
  files.set("C:\\ws\\b.md", { text: "第一行\n第二行\n第三行\n", mtimeMs: 100, size: 30 });
  const relDir = "C:\\ws\\_AI协作区\\记忆系统\\plugin";
  const relGuard = createWriteGuard({ exists, stat, lines, insidePluginTree: (t) => isUnder(relDir, t), workspaceRoot: WS, graphPath: GRAPH });
  check("相对路径的新建放行", relGuard({ name: "write", arguments: { file_path: "new.md" } }) === undefined);
  relGuard({ name: "read", arguments: { file_path: "a.md" } });
  check("相对读 → 相对写放行", relGuard({ name: "write", arguments: { file_path: "a.md" } }) === undefined);
  check(
    "相对读 → 绝对写放行",
    relGuard({ name: "write", arguments: { file_path: "C:\\ws\\a.md" } }) === undefined,
  );
  const halfGuard = createWriteGuard({ exists, stat, lines, insidePluginTree: (t) => isUnder(relDir, t), workspaceRoot: WS, graphPath: GRAPH });
  halfGuard({ name: "read", arguments: { file_path: "b.md", limit: 1 } });
  check(
    "相对读半段 → 拒",
    typeof halfGuard({ name: "write", arguments: { file_path: "C:\\ws\\b.md" } }) === "string",
  );

  // 大小写：Windows 上同一个文件换个写法必须落到同一个 key。
  const anyStat = () => ({ mtimeMs: 1, size: 1 });
  const caseGuard = createWriteGuard({
    exists: () => true,
    stat: anyStat,
    lines: () => 2,
    insidePluginTree: (t) => isUnder(relDir, t),
    workspaceRoot: WS, graphPath: GRAPH,
  });
  caseGuard({ name: "read", arguments: { file_path: "C:\\WS\\A.MD" } });
  check(
    "大小写不同的写法认成同一份",
    process.platform !== "win32" ||
      caseGuard({ name: "write", arguments: { file_path: "C:\\ws\\a.md" } }) === undefined,
  );

  // 2026-12-09（HS-6）：工作区根每回现取（取值函数）；服务缺失时 fail-closed，不猜树、不用 cwd。
  let liveRoot = "C:\\ws";
  const lazyGuard = createWriteGuard({ exists: () => true, stat: anyStat, lines: () => 3, workspaceRoot: () => liveRoot, graphPath: GRAPH });
  const beforeSwap = String(lazyGuard({ name: "write", arguments: { file_path: "live.md" } }) ?? "");
  liveRoot = "D:\\ws2";
  const afterSwap = String(lazyGuard({ name: "write", arguments: { file_path: "live.md" } }) ?? "");
  check(
    "工作区根惰性取：两次调用各按当时的服务值解析",
    beforeSwap.includes("C:\\ws\\live.md") && afterSwap.includes("D:\\ws2\\live.md"),
    `${beforeSwap || "(空)"} | ${afterSwap || "(空)"}`,
  );

  const missingGuard = createWriteGuard({ exists: () => true, stat: anyStat, lines: () => 1, workspaceRoot: () => "", graphPath: GRAPH });
  const missingWrite = missingGuard({ name: "write", arguments: { file_path: "rel.md" } });
  checkHas("服务缺失：相对写被拒，文案含原因/修法/未执行", missingWrite, [
    "工作区根不可用（原因",
    "修法",
    "本次未执行",
  ]);
  check("服务缺失：不退回三层推断", !String(missingWrite).includes("三层"), String(missingWrite));
  const missingEdit = missingGuard({ name: "edit", arguments: { file_path: "rel.md", old_string: "a", new_string: "b" } });
  checkHas("服务缺失：相对 edit 同样被拒（三要素）", missingEdit, ["工作区根不可用（原因", "修法", "本次未执行"]);
  const absoluteWrite = missingGuard({ name: "write", arguments: { file_path: "C:\\x\\abs.md" } });
  check(
    "服务缺失：绝对路径不需要基准，不误报工作区根",
    !String(absoluteWrite).includes("工作区根不可用"),
    String(absoluteWrite),
  );

  // B 级（宿主生成物 / 包管理器状态）：edit 与 write 必须同判。
  // 2026-12-01 实测：edit 拒了，write 先 read 一遍就整份覆盖放行。
  const bGuard = createWriteGuard({ exists: () => true, stat: anyStat, lines: () => 2, pluginDir: relDir, workspaceRoot: WS, graphPath: GRAPH });
  const cordis = "C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.yml";
  const bEdit = bGuard({ name: "edit", arguments: { file_path: cordis, old_string: "a", new_string: "b" } });
  bGuard({ name: "read", arguments: { file_path: cordis } });
  const bWrite = bGuard({ name: "write", arguments: { file_path: cordis } });
  check("B 级文件 edit 被拒", typeof bEdit === "string" && bEdit.includes("宿主生成物"), bEdit ?? "");
  check(
    "B 级文件 write 也被拒（读过后仍然拒）",
    typeof bWrite === "string" && bWrite.includes("宿主生成物"),
    bWrite ?? "",
  );
  const lockWrite = bGuard({
    name: "write",
    arguments: { file_path: "C:\\Users\\u\\.dsh\\profiles\\desktop\\pnpm-lock.yaml" },
  });
  check("包管理器状态 write 也拒", typeof lockWrite === "string", lockWrite ?? "");

  // 2026-12-05（低6）：尾点变体在 Windows 上是同一份文件，不能让 B 级与 patch 规则绕过。
  if (process.platform === "win32") {
    const dottedB = bGuard({
      name: "edit",
      arguments: {
        file_path: "C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.yml.",
        old_string: "a",
        new_string: "b",
      },
    });
    check("尾点变体的 B 级文件 edit 也被拒", typeof dottedB === "string" && dottedB.includes("宿主生成物"), dottedB ?? "");
    const dottedPatch = bGuard({
      name: "write",
      arguments: { file_path: "C:\\Users\\u\\.dsh\\profiles\\desktop\\cordis.patch.yml." },
    });
    check(
      "尾点变体的 patch write 也被拒",
      typeof dottedPatch === "string" && dottedPatch.includes("cordis.patch"),
      dottedPatch ?? "",
    );
  }
  // 2026-12-05（低4）：patch 拒写只对 profile 里那份成立（与 package.json 分支对称）。
  const otherPatch = bGuard({ name: "write", arguments: { file_path: "C:\\x\\cordis.patch.yml" } });
  check(
    "非 profile 的同名 patch 不被当成 profile 组合文件",
    typeof otherPatch === "string" && otherPatch.includes("先 read"),
    otherPatch ?? "",
  );

  // 变异飞行锁（2026-12-02）：变异在跑时改插件树会让整轮作废，守卫直接拒；插件树外不受影响。
  const lockRoot = mkdtempSync(join(tmpdir(), "memory-guard-lock-"));
  try {
    const lockedGuard = createWriteGuard({ exists: () => true, stat: anyStat, lines: () => 2, insidePluginTree: (t) => isUnder(lockRoot, t), mutationInFlight: () => mutationLockInFlight(lockRoot), workspaceRoot: WS, graphPath: GRAPH });
    writeFileSync(
      join(lockRoot, ".gate-mutation.lock"),
      `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`,
      "utf8",
    );
    const denied = lockedGuard({
      name: "edit",
      arguments: { file_path: join(lockRoot, "lib", "a.mjs"), old_string: "a", new_string: "b" },
    });
    check("变异在跑时拒改插件树", typeof denied === "string" && denied.includes("变异正在跑"), denied ?? "");
    const outside = lockedGuard({ name: "write", arguments: { file_path: join(tmpdir(), "outside-lock.txt") } });
    check(
      "变异在跑时插件树外不被锁挡（落回普通规则）",
      typeof outside === "string" && !outside.includes("变异正在跑"),
      outside ?? "",
    );
    rmSync(join(lockRoot, ".gate-mutation.lock"), { force: true });
    const afterUnlock = lockedGuard({ name: "write", arguments: { file_path: join(lockRoot, "new.md") } });
    check(
      "锁清掉后回到普通规则（不再提变异）",
      typeof afterUnlock === "string" && afterUnlock.includes("先 read"),
      afterUnlock ?? "",
    );
    // 2026-12-07：坏锁（读不出 pid）要返回话术，不能读 lock.lock.pid 抛 TypeError。
    writeFileSync(join(lockRoot, ".gate-mutation.lock"), "{ broken", "utf8");
    const corrupt = lockedGuard({
      name: "edit",
      arguments: { file_path: join(lockRoot, "lib", "b.mjs"), old_string: "a", new_string: "b" },
    });
    check(
      "坏锁：返回话术而不是抛异常",
      typeof corrupt === "string" && corrupt.includes("变异锁文件坏了"),
      String(corrupt),
    );
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }

  // 2026-12-04 审计：read 的窗口在 pre-tool 登记，失败的 read 不算读过——post-execute 调
  // dropRead 撤掉那一次窗口；只撤那一次，同 key 上别的成功读窗口保留。
  // 2026-12-05（低3）：撤窗口以 execution 对象为键（pre-tool 与 post-execute 是同一次调用），
  // 没登记过的调用不撤——否则会误撤上一次成功读。
  {
    const dropGuard = createWriteGuard({ exists, stat, lines, workspaceRoot: WS, graphPath: GRAPH });
    const failedRead = { name: "read", arguments: { file_path: "C:\\x\\a.md" } };
    dropGuard(failedRead);
    dropGuard.dropRead(failedRead);
    const afterDrop = dropGuard({ name: "write", arguments: { file_path: "C:\\x\\a.md" } });
    check("失败 read 撤回窗口后覆写被拒", typeof afterDrop === "string" && afterDrop.includes("先 read"), afterDrop ?? "");

    const keepGuard = createWriteGuard({ exists, stat, lines, workspaceRoot: WS, graphPath: GRAPH });
    keepGuard({ name: "read", arguments: { file_path: "C:\\x\\a.md" } });
    const halfExec = { name: "read", arguments: { file_path: "C:\\x\\a.md", offset: 1, limit: 1 } };
    keepGuard(halfExec);
    keepGuard.dropRead(halfExec);
    const afterKeep = keepGuard({ name: "write", arguments: { file_path: "C:\\x\\a.md" } });
    check("撤回只撤失败那次，成功读的窗口保留", afterKeep === undefined, afterKeep ?? "");

    // 没登记窗口的 dropRead 不能顺手续掉上一次成功读（2026-12-05 低3 的反例）。
    const noRegGuard = createWriteGuard({ exists, stat, lines, workspaceRoot: WS, graphPath: GRAPH });
    noRegGuard({ name: "read", arguments: { file_path: "C:\\x\\b.md" } });
    noRegGuard.dropRead({ name: "read", arguments: { file_path: "C:\\x\\b.md" } });
    const afterNoReg = noRegGuard({ name: "write", arguments: { file_path: "C:\\x\\b.md" } });
    check("没登记过的 dropRead 不动上一次成功读", afterNoReg === undefined, afterNoReg ?? "");
  }
}
