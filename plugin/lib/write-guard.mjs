// write 守卫：新建放行；覆写只有一种情形——同一会话里**读过的行窗口并集**覆盖全文，
// 且文件在读过之后没变。为什么：宿主的 write 没有「读过才让写」的校验，盲覆盖不可恢复
// （2026-11-18 实测）。2026-11-20 从「一律拒」改成「读过再写可以」；2026-11-21 放宽为
// 「多段读也算」——"一次读完"只是其中一种读法，要求单次读全会把正常的两段读误判成没读。
// 2026-11-21 晚：read 的相对路径也记（原来只记绝对路径，相对读整条被跳过，相对读 → 绝对写被误拒）；
// write 也放行相对路径，按工作区根解析（与 edit 同基准）。路径比较在 Windows 上不分大小写。
//
// 2026-11-27 加 edit 分支（宿主 profile 分级）：
//   A 级 cordis.patch.yml / package.json —— 预检 old_string 恰好出现一次 → 调 backupEdit 备份 → 放行；
//   B 级 cordis.yml / pnpm-lock.yaml / pnpm-workspace.yaml —— 一律拒（宿主生成物与包管理器状态，
//        没有手改的正当用途；拒绝而不设只读，因为只读会连宿主自己和 pnpm 都写不进去）。
// 守卫本身不写盘：备份由注入的 backupEdit 完成（lib 只准读，写盘归器官或根脚本）。
// 2026-12-01：写好也算「知道全文」。成功 write 后记下 {mtimeMs, size}；下次覆写同一路径时，
// 若磁盘与写记录一致就直接放行——内容就是我刚发出去的那份，再读一遍是纯摩擦（建了 tmp 脚本
// 想立刻改，却被逼着先读全文或换文件名）。写后文件又被改过，记录失效，回到读校验。
// 只认 write，不认 edit：edit 成功只证明改的那段与磁盘一致，不能推知全文（改第 999 行不代表知道第 1 行）。
import { existsSync, statSync } from "./fs-kernel.mjs";
import { isAbsolute } from "node:path";
import { parseArgs, pathArg } from "./guard-args.mjs";
import { readText } from "./text-io.mjs";
import { PATCH_FILE, graphFileName, isProfilePath, isProfilePatch, packageJsonName } from "./paths.mjs";
import { WORKSPACE_ROOT_MISSING, canonName, canonPath, pathKey, resolveTarget, workspaceRootProvider } from "./guard-path.mjs";
import { sessionIdOf } from "./host-text.mjs";

/** 消费者声明：根/数据根由组合根注入（data 边，见 lib/contracts.mjs）。 */
export const NEEDS = [
  { id: "workspace.root", key: "workspaceRoot", shape: "abs-path/v1" },
  { id: "data.root", key: "graphPath", shape: "abs-path/v1" },
];

const DEFAULT_LIMIT = 2000; // read 的默认页大小：没给 limit 时按 [offset, offset+1999] 记窗口

// profile 的判据已收进 lib/paths.mjs 的 isProfilePath / isProfilePatch（2026-12-05）；
// 这里只留“哪些文件永远不该手改”的白名单。
const NEVER_EDIT = new Set(["cordis.yml", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
const EDIT_WITH_BACKUP = new Set([PATCH_FILE, packageJsonName()]);

/** 行数：与 read 的 totalLines 同口径（末尾换行不另算一行）。 */
export function countLines(target) {
  const text = readText(target);
  if (text === "") return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

/**
 * 读窗口并集是否覆盖 1..total；覆盖返回 0，否则返回第一个没读到的行号。
 * 窗口右界可能超出真实行数（read 不知道总行数），这里按 total 截断。
 */
export function firstUnreadLine(windows, total) {
  if (total <= 0) return 0;
  const spans = windows
    .map(([from, to]) => [Math.max(1, from), Math.min(total, to)])
    .filter(([from, to]) => from <= to)
    .sort((a, b) => a[0] - b[0]);
  let reach = 0;
  for (const [from, to] of spans) {
    if (from > reach + 1) break;
    if (to > reach) reach = to;
  }
  return reach >= total ? 0 : reach + 1;
}

function occurrences(haystack, needle) {
  if (needle === "") return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

/** A 级：预检 old_string 恰好出现一次 → 交 backupEdit 备份 → 放行。 */
function editProblem(args, target, backupEdit) {
  // 2026-12-05（低6）：先过 canonPath 再判 profile 与文件名——`cordis.yml.` 与 `cordis.yml`
  // 在 Windows 上是同一份文件，尾点变体不该绕过 B 级与备份规则。
  const canonical = canonPath(target);
  if (!isProfilePath(canonical)) return undefined;
  // 文件名比较走 canonName：`CORDIS.YML` 与 `cordis.yml` 是同一份文件（2026-12-02）。
  const base = canonName(canonical.split(/[\\/]/).pop() ?? "");
  if (NEVER_EDIT.has(base)) {
    return `不改 ${base}：它是宿主生成物或包管理器状态，手改只会让磁盘与声明分歧。改配置请改 ${PATCH_FILE}。`;
  }
  if (!EDIT_WITH_BACKUP.has(base)) return undefined;
  const oldString = typeof args.old_string === "string" ? args.old_string : "";
  const newString = typeof args.new_string === "string" ? args.new_string : "";
  if (oldString === "") return `改 ${base} 需要非空 old_string：守卫要先确认这次编辑真的会改文件。`;
  if (oldString === newString) return `改 ${base} 被拒：old_string 与 new_string 相同，这次 edit 不改变内容。`;
  let text;
  try {
    text = readText(target);
  } catch (error) {
    return `改 ${base} 前读不到原文件：${target}（${error?.message ?? error}）`;
  }
  const hits = occurrences(text, oldString);
  if (hits !== 1) {
    return `改 ${base} 被拒：old_string 在文件里出现 ${hits} 次（必须恰好 1 次）。把上下文写长一点再改。`;
  }
  if (typeof backupEdit !== "function") {
    return `改 ${base} 被拒：没有配置备份实现（backupEdit），不允许无备份地改宿主文件。`;
  }
  try {
    backupEdit(target);
  } catch (error) {
    return `改 ${base} 被拒：备份失败（${error?.message ?? error}）。不允许无备份地改宿主文件。`;
  }
  return undefined;
}

export function createWriteGuard({
  exists = existsSync,
  stat = statSync,
  lines = countLines,
  insidePluginTree = () => false,
  mutationInFlight = () => ({ active: false, lock: null }),
  backupEdit = null,
  workspaceRoot = "",
  graphPath = "",
} = {}) {
  // agent + 归一化路径 → { mtimeMs, size, windows: [[from, to], ...] }
  // 同一内容（mtime/size 都没变）的多次读并在一起；内容一变就重置，只认之后的读。
  const reads = new Map();
  // agent + 归一化路径 → { mtimeMs, size }：本会话成功写下的文件（写 = 知道全文）。
  const writes = new Map();
  // execution 对象 → 这一次 read 实际登记的 { key, window }（2026-12-05 低3）：
  // 撤窗口必须认「这一次」，不能按路径找最近一条——那会误撤上一次成功读的窗口。
  const pendingReads = new WeakMap();
  // 相对路径的基准＝工作区根（宿主的 workingDirectory.get(session)，2026-12-10 / M-01：会话目录）。
  // 2026-12-09（HS-6）：取值器每次调用现取——不再在这里按「插件树上三步」推一份（推出来的树与
  // 宿主实际用的基准无关），也不在构造期把服务值锁成常量（apply 期服务可能还没 ACTIVE）。
  // 取值器收 execution（M-01）：基准是**这一次调用所属会话**的目录；归一实现在 lib/guard-path.mjs，
  // 参数形状由 lib/guard-args.mjs 统一读出——否则「一个守卫检查了、另一个静默跳过」。
  if (workspaceRoot === "") {
    throw new Error(
      "createWriteGuard 需要 workspaceRoot：根由组合根注入（organs/guards），守卫不自己推（lib/contracts.mjs 的 data 边）。",
    );
  }
  const root = workspaceRootProvider(workspaceRoot);
  if (graphPath === "") {
    throw new Error(
      "createWriteGuard 需要 graphPath：数据根由组合根注入（index → organs/guards），守卫不自己拼（data.root）。",
    );
  }
  // 2026-12-07：形状契约是 abs-path；相对 graphPath 会让「手改 graph.json 一律拒」静默失效
  // （pathKey 与已归一的绝对 target 永不相等），数据还会写到 cwd。构造期就拒绝。
  if (!isAbsolute(graphPath)) {
    throw new Error(`createWriteGuard 的 graphPath 必须是绝对路径（abs-path/v1）；收到 ${graphPath}。`);
  }
  // 记忆图：写入通道是 memory_*。插件在内存持有整图、回合末 flush 整份重写，agent 手改的文件
  // 会在下一次落盘被写回旧状态（2026-11-30 实测丢过 6 处），所以 edit/write 一律拒。
  // 数据根只认组合根注入的 graphPath（config.root / DSH_MEMORY_DATA 的唯一结果）：
  // 守卫自己拼 pluginDir/../data/memory 时，环境变量一开就保护错对象（2026-12-02）。
  function graphFileOf(target) {
    for (const base of [graphPath, `${graphPath}.bak`]) {
      if (pathKey(target) === pathKey(base)) {
        return base === graphPath ? graphFileName() : graphFileName() + ".bak";
      }
    }
    return null;
  }
  const keyOf = (execution, target) => `${sessionIdOf(execution?.agent)}\u0000${pathKey(target)}`;

  const targetOf = (raw, rootValue) => resolveTarget(raw, { workspaceRoot: rootValue });

  // 插件树边界由组合根注入谓词（insidePluginTree），守卫不拿 pluginDir——自己拼的原料没有（2026-12-07）。
  // 「在树内」只有一处实现（lib/guard-path.mjs 的 isUnder），别在这里再写一份前缀比较。
  function insidePlugin(target) {
    return insidePluginTree(target);
  }

  function recordRead(execution, args, target) {
    try {
      const st = stat(target);
      const offset = typeof args.offset === "number" ? args.offset : 1;
      const limit = typeof args.limit === "number" ? args.limit : DEFAULT_LIMIT;
      const window = [offset, offset + Math.max(0, Math.floor(limit)) - 1];
      const key = keyOf(execution, target);
      const prev = reads.get(key);
      if (prev === undefined || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) {
        // 两次读之间文件变过：旧窗口按旧文本记的，作废；但要把「重置」记下来——
        // 否则 write 侧只报「第 N 行没读到」，读的人会以为是自己漏读了（2026-11-23 现场）。
        reads.set(key, { mtimeMs: st.mtimeMs, size: st.size, windows: [window], reset: prev !== undefined });
      } else {
        prev.windows.push(window);
      }
      // 以 execution 对象为键：pre-tool 与 post-execute 拿到的是同一次调用（宿主契约）。
      // 不是对象（拿不到执行记录）就不记——宁可多拒一次，也不让撤窗口误伤别的读。
      if (execution !== null && typeof execution === "object") pendingReads.set(execution, { key, window });
    } catch {
      // 文件不在或 stat 不了：不记；write 侧按「没读过」拒。
    }
  }

  /** 成功 write 之后记下落盘状态；只有这条路径的覆写可以直接放行。 */
  function noteWritten(execution) {
    const args = parseArgs(execution?.arguments);
    if (args === undefined) return;
    const raw = pathArg(args).trim();
    if (raw === "") return;
    const target = targetOf(raw, root(execution));
    if (target === null) return;
    try {
      const st = stat(target);
      writes.set(keyOf(execution, target), { mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // 记不上不影响调用；下一次 write 仍按「没读过」拒。
    }
  }

  const guard = function writeGuard(execution) {
    const args = parseArgs(execution?.arguments);
    if (args === undefined) return undefined;
    const raw = pathArg(args).trim();
    if (raw === "") return undefined;
    // 2026-12-09（HS-6）：相对路径拿不到工作区根就 fail-closed——原先 target=null 直接返回
    // undefined，等于这道守卫静默跳过、写照常放行；那正是本决定要根除的坑。
    const target = targetOf(raw, root(execution));
    if (target === null) return WORKSPACE_ROOT_MISSING;

    if (execution.name === "edit" || execution.name === "write") {
      const lock = mutationInFlight();
      if (lock.active && insidePlugin(target)) {
        // 坏锁（fail-closed，读不出 pid）单独出话术：别读 lock.lock.pid，那会抛 TypeError，
        // 把「被拒」变成内部错误（2026-12-07）。
        if (lock.lock === null) {
          return "变异锁文件坏了（读不出 pid）：删掉 .gate-mutation.lock，或等 2 小时自动失效；期间改源码会让变异结果作废。";
        }
        return `变异正在跑（pid ${lock.lock.pid}，起于 ${new Date(lock.lock.startedAt).toISOString()}）：改源码会让这一轮结果作废，白等几分钟。等它结束再改。`;
      }
      const graph = graphFileOf(target);
      if (graph !== null) {
        return `不手改 ${graph}：记忆图的唯一写者是插件（内存整图 + 回合末 flush），手改会在下一次落盘被写回。写记忆走 memory_*（改内容用 memory_write，含 supersedes）；手改只能由一次性脚本在插件停用时做。`;
      }
    }
    if (execution.name === "read") {
      recordRead(execution, args, target);
      return undefined;
    }
    if (execution.name === "edit") return editProblem(args, target, backupEdit);
    if (execution.name !== "write") return undefined;

    // profile 的组合与依赖不归插件管：这两类路径直接拒绝（不是"已存在"才拒）。
    // 2026-12-05（低6）：与 edit 分支同口径，先 canonPath 再取文件名（尾点变体）。
    const canonical = canonPath(target);
    const base = canonName(canonical.split(/[\\/]/).pop() ?? "");
    // B 级（宿主生成物 / 包管理器状态）整份覆盖一样没有正当用途：edit 分支的 NEVER_EDIT
    // 对 write 同样成立（2026-12-01 实测：edit 拒了、write 先读一遍就放行）。
    if (isProfilePath(canonical) && NEVER_EDIT.has(base)) {
      return `不写 ${base}：它是宿主生成物或包管理器状态，整份覆盖只会让磁盘与声明分歧。改配置请改 ${PATCH_FILE}。`;
    }
    // 2026-12-05（低4）：patch 拒写只对 profile 里那份成立——与 package.json 分支对称，
    // 别的项目里同名文件不该被这条规则误拒。
    if (base === PATCH_FILE && isProfilePatch(canonical)) {
      return `不写 ${PATCH_FILE}：插件组合由 profile 管。要重载，跑 node gate.mjs（绿了会自动重载）；急用可 node plugin\\reload.mjs。`;
    }
    // 2026-12-04 审计：判据原来只看「不在插件树」，任意别的项目的 package.json 也被拒、
    // 话术却说 profile。收窄到真正的 profile 路径（与 edit 分支共用 isProfilePath 这一份判据）；
    // 仍是「所有 profile」而不是「当前 profile」——别退回到 2026-12-02 撤掉的那种更窄写法。
    if (base === packageJsonName() && isProfilePath(canonical) && !insidePlugin(target)) {
      return "不写 profile 的 package.json：依赖与安装只放插件自己的清单。";
    }
    if (!exists(target)) return undefined;

    // 本会话写过且写后没变 → 内容已知，直接放行；写后变过就作废，落回读校验。
    const written = writes.get(keyOf(execution, target));
    if (written !== undefined) {
      let now;
      try {
        now = stat(target);
      } catch {
        now = null;
      }
      if (now !== null && now.mtimeMs === written.mtimeMs && now.size === written.size) return undefined;
      writes.delete(keyOf(execution, target));
    }

    const seen = reads.get(keyOf(execution, target));
    if (seen === undefined) {
      return `write 覆写需要先读过全文：${target}。先 read 整个文件（分几段读也可以），或改用 edit（当前全文当 old_string）。`;
    }
    let now;
    try {
      now = stat(target);
    } catch {
      return `write 覆写被拒：读不到 ${target} 的状态。改用 edit。`;
    }
    if (now.mtimeMs !== seen.mtimeMs || now.size !== seen.size) {
      return `write 覆写被拒：${target} 在你读过之后变过。重读全文再写，或改用 edit。`;
    }
    let total;
    try {
      total = lines(target);
    } catch {
      return `write 覆写被拒：读不到 ${target} 的全文。改用 edit。`;
    }
    const gap = firstUnreadLine(seen.windows, total);
    if (gap > 0) {
      if (seen.reset === true) {
        return `write 覆写被拒：${target} 的读记录在读过之后重置过（文件当时变过），只认重置之后的读；第 ${gap} 行没读到（全文 ${total} 行）。重读缺的段再写，或改用 edit。`;
      }
      return `write 覆写被拒：${target} 的第 ${gap} 行没读到（全文 ${total} 行）。把缺的那段读完再写，或改用 edit。`;
    }
    return undefined;
  };

  /**
   * 撤掉一次失败的 read 登记的窗口（2026-12-04 审计）：read 的窗口在 pre-tool 就登记了，
   * 执行报错（isError）时文件其实没读到——不清掉，一次失败读就能把盲写放行。
   * 只撤这一次调用登记的窗口；同 key 上别的成功读照旧（读两段只失败一段，另一段仍然算数）。
   */
  guard.dropRead = function dropRead(execution) {
    try {
      // 2026-12-05（低3）：只撤「这一次」登记的窗口。没登记过（stat 失败 / 对象不同）就什么都不动——
      // 顺手续掉上一次成功读的窗口，才是真会放行盲写的那种错。
      if (execution === null || typeof execution !== "object") return;
      const pending = pendingReads.get(execution);
      pendingReads.delete(execution);
      if (pending === undefined) return;
      const entry = reads.get(pending.key);
      if (entry === undefined) return;
      const at = entry.windows.indexOf(pending.window);
      if (at >= 0) entry.windows.splice(at, 1);
      if (entry.windows.length === 0) reads.delete(pending.key);
    } catch {
      // 撤不掉就留着：宁可下一次多拒一次，也不放行没读过的覆写。
    }
  };

  guard.noteWritten = noteWritten;
  return guard;
}
