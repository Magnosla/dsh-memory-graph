import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// 相对导入合规：这些是文件路径，不是包；零依赖约束只是不许 import "@deepseek-ai/*"。
// 盘上只有一个 graph.json（节点记录）；节点模型在 lib/model.mjs，读写在 organs/ledger.mjs。
import { MEMORY_DIR, DIARY_INDEX_PATH, profilePatchPath, rootHintPath, dataDirFrom, graphFilePath } from "./lib/paths.mjs";
import { replaceText } from "./lib/atomic.mjs";
import { formatResults, formatNode } from "./lib/format.mjs";
import { formatStatus, patchWarnOf } from "./lib/status-text.mjs";
import { staleCodeLine, pluginVersion } from "./lib/code-freshness.mjs";
import { runtimeFiles } from "./lib/change-set.mjs";
import { latestUserText, latestUserTextFromSession, sessionIdOf } from "./lib/host-text.mjs";
import { createDiaryWrite } from "./organs/diary-write.mjs";
import { protocolAuthority, statusStepHealth } from "./lib/inject.mjs";
import { WORKSPACE_ROOT_FIX, WORKSPACE_ROOT_REASON } from "./lib/guard-path.mjs";
import { pwshPostExecute } from "./lib/post-execute.mjs";
import { rewriteDecisionContent } from "./lib/post-execute-rewrite.mjs";
import { createRewriteSummarizers } from "./lib/rewrite-face.mjs";
import { createGrepSummary } from "./organs/grep-summary.mjs";
import { createHostEdgeWire } from "./wire/host-edge.mjs";
import { createHostWire, HOST_SERVICES, serviceOf } from "./wire/host.mjs";
import { createPsTool } from "./tools/ps.mjs";
import { createPsActivation } from "./lib/ps-activate.mjs";
import { createReadTool } from "./tools/read.mjs";
import { createSearchTool } from "./tools/search.mjs";
import { createCiteTool } from "./tools/cite.mjs";
import { createTestTool } from "./tools/test.mjs";
import { createWriteTool } from "./tools/write.mjs";
import { createDiaryWriteTool } from "./tools/diary-write.mjs";
import { createRelationTools } from "./tools/relations.mjs";
import { createRelations } from "./domains/relations.mjs";
import { createAreaTools } from "./tools/area.mjs";
import { defineTool } from "./lib/define-tool.mjs";
import { parseArgs } from "./lib/guard-args.mjs";
import { resolveWorkdir } from "./lib/shell-workdir.mjs";
import { createLedger } from "./organs/ledger.mjs";
import { createAreas } from "./organs/areas.mjs";
import { createRecall } from "./domains/recall.mjs";
import { createUsage } from "./organs/usage.mjs";
import { createInjection } from "./organs/injection.mjs";
import { createDiary } from "./organs/diary.mjs";
import { createDocSync, DOC_MISSING } from "./lib/doc-sync.mjs";
import { SUITE_NAMES } from "./tests/suite-names.mjs";
import { createTurnKind } from "./organs/turn-kind.mjs";
import { createIntake } from "./domains/intake.mjs";
import { backupBeforeEdit } from "./profile-backup.mjs";
import { expectedToolNames, maintenanceNames } from "./lib/tool-face.mjs";
import { createGuards } from "./organs/guards.mjs";
import { createReviewRequests } from "./organs/review-requests.mjs";
import { MAP_MAX, evictOldest } from "./lib/limits.mjs";
import { createLoadState } from "./organs/load-state.mjs";
import { createReloadMonitor } from "./organs/reload-monitor.mjs";

const name = "memory-graph";
const inject = ["tools", "systemPrompt", "agents"];
// 插件目录：文档同步要知道代码树在哪（数据目录随 config.root 变，代码树不变）。
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
// 本实例的版本：加载时取一次，与磁盘 package.json 对照（6.3：mtime 判据会被回滚重跑 apply 抹掉）。
const PLUGIN_VERSION = pluginVersion(PLUGIN_DIR);
// 运行期文件只在加载时算一次：状态行每步都问「代码是否比实例新」，不能每步读全树源文件。
// 2026-12-08（H2）：读不出来就退化成 null（code-freshness 回退到按目录扫），**不让插件 import 整个失败**——
// 运行期目录里出现一个非 UTF-8 的 .mjs 或被独占，原先会连 load-state 的 failed 都写不了。
function runtimeFilesSafely(pluginDir) {
  try {
    return runtimeFiles(pluginDir);
  } catch {
    return null;
  }
}
const RUNTIME_FILES = runtimeFilesSafely(PLUGIN_DIR);

/**
 * 宿主工作区根（2026-12-09 / HS-6）：**每次需要时现取**，不在 apply 期读一次锁成常量。
 * 为什么：宿主把同一棵树的条目放在一个 Promise.all 里并发挂载，本插件 apply 可能早于
 * workingDirectory 服务进入 ACTIVE；cordis 的 ctx.get 对未 ACTIVE 的提供者返回 undefined
 * （m_387e5d74）。取到 undefined 后锁死，整场都拿不到。
 *
 * 2026-12-10（M-01 改基准）：值改读 `workingDirectory.get(session)`——会话目录才是宿主
 * write/edit/patch 的相对基准（dsh-working-directory 的 get；header 缺 cwd 时回退
 * defaultDirectory 发生在 **get 内部**，这里不再直接读那个字段）。原实现读 defaultDirectory：
 * 那是构造时定死的部署常量，不随 cd 变、也不等于会话 header 的项目目录，与宿主工具分叉
 * （m_c88d19e6）。session 从 execution 取；状态行等没有 exec 的调用点退到当前发起者
 * （同一会话，不是猜目录）。
 * 取不到返回空串——调用方 fail-closed（守卫拒相对路径、状态行报原因），**不推插件树、不用 cwd**。
 */
function hostWorkspaceRootOf(ctx, execution) {
  try {
    const session = execution?.agent?.session ?? currentSessionOf(ctx);
    if (session === undefined) return "";
    const directory = serviceOf(ctx, HOST_SERVICES.workingDirectory)?.get?.(session);
    return typeof directory === "string" ? directory.trim() : "";
  } catch {
    return "";
  }
}

/** 当前发起者的会话：没有 execution 可拿时用它（状态行 / 健康行），仍是同一会话的目录。 */
function currentSessionOf(ctx) {
  try {
    return serviceOf(ctx, HOST_SERVICES.agents)?.currentInitiator?.()?.session;
  } catch {
    return undefined;
  }
}

/** UTC 的 ISO 时间（节点 ts 与计数 lastUsed 用）。日记的 localIso 是本地偏移，勿合并。 */
function utcIso() {
  return new Date().toISOString();
}

/**
 * 加载入口：整体包 try/catch，成功/失败都写 load-state（2026-12-05，6.1）。
 * 宿主激活失败不回滚、warn 只进宿主 console，所以「新实例到底起没起来」只能由插件自己写下来。
 */
export function apply(ctx, config) {
  // 2026-12-07：root 必须 resolve——相对路径会被宿主按当前 cwd 解释，CLI 又不认非绝对提示，
  // 两边会各用一棵库。
  const root = dataDirFrom(config?.root, MEMORY_DIR);
  // A7–A9：布尔配置只接受 true/false；字符串 "true"/"yes"/1 都是配置错（整个省略该字段才取默认）。
  const configProblems = [];
  for (const name of ["maintenance", "loadState", "docSync"]) {
    const value = config?.[name];
    if (value !== undefined && typeof value !== "boolean") {
      configProblems.push(`config.${name} 必须是布尔（true/false），收到 ${JSON.stringify(value)}；不要用字符串或数字，整个省略该字段才取默认`);
    }
  }
  if (configProblems.length > 0) throw new Error(`配置错误：\n- ${configProblems.join("\n- ")}`);
  const loadState = createLoadState({ root });
  // 自检写入是副作用：检查/夹具类的一次性实例可关掉，免把真实库的 load-state 刷成自己。
  const enabled = config?.loadState !== false;
  try {
    const result = applyPlugin(ctx, config);
    if (enabled) {
      loadState.write({
        phase: "loaded",
        version: PLUGIN_VERSION,
        pid: process.pid,
        loadedAt: new Date().toISOString(),
      });
    }
    return result;
  } catch (error) {
    if (enabled) {
      loadState.write({
        phase: "failed",
        error: String(error?.message ?? error),
        stack: String(error?.stack ?? ""),
        version: PLUGIN_VERSION,
        time: new Date().toISOString(),
      });
    }
    throw error;
  }
}

function applyPlugin(ctx, config) {
  // 本实例的加载时间：在 apply 内取一次（2026-12-05 B-5）。原先放在模块级——模块只 import 一次，
  // 重载后沿用首次导入的时间，staleCodeLine 会把旧实例的年龄一直报下去。
  const LOADED_AT = Date.now();
  // 宿主门（2026-12-13）：服务名与取法各一处（wire/host.mjs）。这里把本次 apply 的 ctx 绑成门；
  // 模块级的 hostWorkspaceRootOf / currentSessionOf 只拿得到 ctx，直接用 serviceOf(ctx, name)。
  const host = createHostWire(ctx);
  // 维护工具默认不注册：memory_restore 只在 config.maintenance=true 时挂上，
  // 平时不占每轮的工具 schema（见 cordis.patch.yml 的注释）。
  const MAINTENANCE = config?.maintenance === true;
  // 本实例真正注册的工具名：加载末尾与 lib/tool-face.mjs 对账（名单是唯一出处）。
  const registered = [];
  // 数据目录只在一处定义（lib/paths.mjs）：宿主可以不配，缺省按约定算出来；
  // config 里的值仍作 override，方便换库或临时副本。2026-12-07：resolve——相对路径会让
  // 宿主按 cwd 落库，而 CLI 只认绝对提示，两边各用一棵。
  // 2026-12-08（H5）：空串/纯空白回退 MEMORY_DIR，口径与 lib/paths.mjs 的 dataDirFrom 一致——
  // 原先 `config?.root ?? MEMORY_DIR` 放行空串，resolve("") = 宿主 cwd，整棵库落错位。
  const root = dataDirFrom(config?.root, MEMORY_DIR);
  const graphPath = graphFilePath(root);
  // 重载探针（2026-12-07）：每次实例加载/销毁都留一条流水；失败标记由 gate 写、健康行显示。
  // 一次性实例（config.loadState=false）不写：它们若用真实数据根，会把流水刷成测试噪声。
  const reloadMonitor = createReloadMonitor({ root });
  if (config?.loadState !== false) {
    try {
      reloadMonitor.appendEvent({ event: "loaded", version: PLUGIN_VERSION, pid: process.pid });
      ctx.effect(() => () => reloadMonitor.appendEvent({ event: "disposed", version: PLUGIN_VERSION }));
    } catch {
      // 观测不阻断加载。
    }
  }
  // 回顾请求与图同目录：它是待办不是缓存，重载插件不能把它清掉。
  const review = createReviewRequests({ path: join(root, "review-requests.json") });
  const injectPath = join(root, "inject.json");
  const turnKindRulesPath = join(root, "turn-kind.json");
  const turnKindsLogPath = join(root, "turn-kinds.jsonl");
  // 2026-12-08（H4）：相对路径按宿主 cwd 解释会与 CLI 各用一棵库——与 root 同一条口径，包 resolve。
  const diaryIndexPath = config?.diaryIndex ? resolve(String(config.diaryIndex)) : DIARY_INDEX_PATH;
  // 日记正文与索引同目录；工具与注入共用这一处，测试用 config.diaryIndex 指到临时目录。
  const diaryDir = dirname(diaryIndexPath);
  // 写日记的唯一实现绑到这份数据目录（器官；2026-11-25 从 lib 搬入，待办 19）。
  const diaryWrite = createDiaryWrite({ dir: diaryDir, indexPath: diaryIndexPath });

  // 手册里「会变的数字」（版本 / 工具名单 / 套件数 / 区表）由 sync-docs.mjs 现算并写；
  // 插件加载**只读校验，不写盘**（2026-11-25 用户定；写路径唯一归 CLI）。
  // 漂了、地图漏了/多了，就在状态行说出来并点名该跑的命令；文档不在（插件副本、临时库）静默跳过。
  // 文档路径默认按数据目录算；check-injection 用 config.docPath 指到不存在的位置，插件加载本身已是只读。
  // 2026-12-09（HS-2）：空串/纯空白按「未配置」处理（与 H5 的 root 同口径，dataDirFrom 也是 trim 后回退）——
  // 原先 `String(config?.docPath ?? 默认)` 让空串穿透 `??`，docSync 报 missing，文档校验整个静默关闭。
  // 相对路径以**手册所在的记忆系统根**（数据根的上两级，与默认值同源）为基准，不按宿主 cwd：
  // 按 cwd 解释时宿主与 CLI 各读一份，而文档校验照样绿。
  const docBase = resolve(root, "..", "..");
  // A7（2026-12-12 定稿口径）：「未设置」= 省略字段。显式配置了就必须解析成功；
  // 空串不是「未设置」，按类型错处理（docPath 不声明「空有意义」）。
  const hasDocConfig = Object.prototype.hasOwnProperty.call(config ?? {}, "docPath");
  let docConfigError = "";
  let docPath;
  if (!hasDocConfig) {
    docPath = join(docBase, "手册.md");
  } else if (typeof config.docPath !== "string") {
    docConfigError = `docPath 必须是字符串（收到 ${JSON.stringify(config.docPath)}）；不配置就整个省略该字段`;
    docPath = join(docBase, "手册.md");
  } else if (config.docPath.trim() === "") {
    docConfigError = "docPath 配成了空串——空串不是「未设置」（省略该字段才用默认）；改成有效路径，或删掉这项配置";
    docPath = join(docBase, "手册.md");
  } else {
    docPath = resolve(docBase, config.docPath.trim());
  }
  // 现场手册 vs 副本（C-11）：只有现场手册才把数据根显式交给 doc-sync——副本（测试/临时树）
  // 旁边没有 data/ 是正常的，不该被当成「区表算不出」。
  const isLiveDoc = resolve(docPath) === resolve(join(PLUGIN_DIR, "..", "手册.md"));
  const DOC_SYNC = config?.docSync !== false;
  const docSync = createDocSync({
    suites: SUITE_NAMES,
    pluginDir: PLUGIN_DIR,
    docPath,
    fileMapPath: config?.fileMapPath ? String(config.fileMapPath) : undefined,
    // 数据根显式给（A-2）：文档在 记忆系统\，数据在 记忆系统\data\；搬迁/配置 root 时 docPath 旁边不一定有 data/。
    dataRoot: isLiveDoc ? dirname(root) : undefined,
  });
  let docWarn = "";
  // 2026-12-06：profile patch 有两个来源（宿主 profileContext / CLI 的 DSH_PROFILE_DIR）。
  // 不拆表；比对进状态行（写错文件会让重载不触发）。
  // 2026-12-10（P2）：**每次用时现取**，不在 apply 期锁值——宿主用 Promise.all 并发挂载，
  // 那一刻 profileContext 可能还没 ACTIVE（m_387e5d74）；锁成 "" 会让 memory-root.json
  // 永远写不出来、两来源分叉检测也永远静默。取不到返回空串，调用方按「没有 patch」处理。
  const hostPatchPathOf = () => {
    try {
      return String(host.serviceOf(HOST_SERVICES.profileContext)?.patchPath ?? "");
    } catch {
      return "";
    }
  };
  const cliPatchPath = profilePatchPath();
  // ps 工具（2026-12-09）：替换宿主 pwsh 的模型入口。执行走 ctx.shell（pwsh-sandbox），
  // 不裸 spawn；ctx.shell 不在时照常注册但拒绝执行，「看不到宿主 pwsh」改由宿主官方的
  // per-agent 工具限制实现（agent 作用域的 tools.restrict），不再写 profile patch。
  //
  // 2026-12-09 修：加载期不锁 ctx.get("shell") 的值。宿主把同一树的条目放在一个
  // Promise.all 里并发挂载（cordis-plugin-loader/src/config/group.ts:57），本插件的 apply
  // 可能早于 pwsh-sandbox 的 shell 服务进入 ACTIVE；而 cordis 的 ctx.get 对提供者 fiber
  // 未 ACTIVE 的实现返回 undefined（cordis/src/reflect.ts:255）。锁一次值 = 整个进程都拿不到。
  // 现在 ps 工具每次执行时再取（tools/ps.mjs），激活器改成 inject(["shell"]) 后再启动。
  const shellOf = () => host.serviceOf(HOST_SERVICES.shell);
  let psActivation = null;
  /** 造一次激活器并启动：先给已存在 agent 挂限制（不等 shell），再异步做通道检测。 */
  function startPsActivation(shell = shellOf) {
    psActivation = createPsActivation({
      // agents 在模块顶的 inject 声明里，cordis 保证 apply 时已 ACTIVE——这里锁的是「按声明已就绪」
      // 的服务，不是 ctx.get 现取；不锁值的理由（HS-6）对它不适用。
      agents: host.serviceOf(HOST_SERVICES.agents),
      // 宿主动作留在 index：lib 不碰宿主对象。filter 由 lib 给出（{ deny: ["pwsh"] }）。
      restrictOf: (agent, filter) => {
        const tools = agent?.ctx?.tools;
        if (tools === undefined || typeof tools.restrict !== "function") {
          throw new Error("tools.restrict 不可用");
        }
        return tools.restrict(filter);
      },
      // 事件订阅由 index 接宿主；lib 只收 attach/release 回调。ctx.on 归本插件 fiber 回收。
      onEvent: (name, handler) => ctx.on(name, handler),
      currentAgent: () => {
        try {
          return host.serviceOf(HOST_SERVICES.agents)?.currentInitiator?.();
        } catch {
          return undefined;
        }
      },
      shell,
      log: (text) => {
        try {
          ctx.logger?.warn?.(text);
        } catch {
          // 观测不阻断。
        }
      },
    });
    // 异步跑，不阻塞 apply；限制在第一次 await 前已挂到已存在 agent。
    void psActivation.start().catch(() => {});
  }
  // 2026-12-06（C）：把解析后的数据根写到 profile 旁；CLI 读同一份，别各自推。
  // 只认宿主给的 patch 路径——夹具没有它就不写，避免把真实 profile 刷成假根。
  // 2026-12-10（P2）：路径现取；apply 期拿不到就先不写，留一次机会给第一次状态行组装
  // （生产里每回合第一步都会走 statusText），而不是整场没有 memory-root.json。
  // 并发加载只会互相覆盖等价内容（准 → 整份替换）。
  let rootHintTried = false;
  function writeRootHintOnce() {
    if (rootHintTried) return;
    const hintPath = rootHintPath(hostPatchPathOf());
    if (hintPath === "") return; // 服务还没就绪：下次再试
    rootHintTried = true;
    try {
      // 2026-12-10（M-02 / PS-7）：整份替换走 replaceText。原先的 fileSha 凭据取自写之前的同一刻
      // （拿此刻的 sha 和自己比，恒过），不是代际校验；这条写本来就是 last-write-wins
      // （并发加载写等价内容），没有 STALE 可吞，也就没有可校验的代际。
      replaceText(hintPath, `${JSON.stringify({ root, plugin: PLUGIN_DIR, at: utcIso() })}\n`, { backup: false });
    } catch {
      // 写不进提示文件就退回 env/默认；加载不因这个副作用失败。
    }
  }
  writeRootHintOnce();
  try {
    const docResult = DOC_SYNC ? docSync.plan() : { ok: false, missing: true, reason: "disabled", drift: [], uncovered: [], stale: [] };
    // 2026-12-12（C21b）：哨兵的另一半——配置了 docPath 却指向不存在的文件，原先落进
    // plan() 的 `missing:true` 分支，状态行一个字都不说，文档校验整段静默关闭。
    // check-injection 是「指到不存在处做只读体检」的设计内用法，由 config-decl 标 intentional；
    // 正常用户打错一个字也走到同一条路，所以必须说出来。默认路径缺失（副本/临时库）仍静默。
    if (docConfigError !== "") {
      // A7：显式配置坏了（空串/非字符串）是最该说的一类——不能落进「默认路径缺失」的静默分支。
      docWarn = `，【配置错误：${docConfigError}】`;
    } else if (docResult.missing === true && docResult.reason === DOC_MISSING) {
      docWarn = `，【文档校验：docPath 指向的文件不存在：${docPath}（改对路径或删掉这项配置）】`;
    } else if (docResult.missing !== true) {
      if (!docResult.ok) {
        docWarn = `，【文档校验：算不出该写什么（${docResult.reason ?? "未知原因"}）】`;
      } else {
        const parts = [];
        if (docResult.drift.length > 0) {
          parts.push(`自动区漂移 ${docResult.drift.length} 处（跑 node plugin\\sync-docs.mjs）`);
        }
        const missed = docResult.uncovered ?? [];
        if (missed.length > 0) {
          parts.push(`漏 ${missed.length} 个源文件：${missed.slice(0, 3).join("、")}${missed.length > 3 ? " 等" : ""}`);
        }
        const stale = docResult.stale ?? [];
        if (stale.length > 0) {
          parts.push(`多 ${stale.length} 个旧条目：${stale.slice(0, 3).join("、")}${stale.length > 3 ? " 等" : ""}`);
        }
        if (parts.length > 0) docWarn = `，【文档校验：${parts.join("；")}】`;
      }
    }
  } catch (error) {
    docWarn = `，【文档校验读不到：${String(error?.message ?? error)}】`;
  }

  const ledger = createLedger({ graphPath, now: utcIso });
  // 区表是图节点的投影（kind=area）：没有独立区文件、没有种子，所以不再传 seedPath。
  const areas = createAreas({ ledger });
  const recall = createRecall({ ledger, areas, incoming: (id) => ledger.incoming(id) });
  const usage = createUsage({ ledger, now: utcIso });
  // 每个 turn 只留一次回合——steer 会再跑一步，第二次进来不能再留。
  // 惩罚已删（2026-11-21 用户决定：罚一条无辜的记忆没有因果），只剩 steer。
  const steeredTurns = new Set();
  function pruneTurnKeys() {
    evictOldest(steeredTurns, MAP_MAX);
  }
  // steer 的文案：只说要做什么，不复述惩罚细节（细节在状态行与日志里）。
  const VIOLATION_STEER =
    "本回合没有检索记忆就直接收尾了。先调 memory_search：query 用你自己的话，terms 补同义词、别名、出处名；查完再回答。";
  const injection = createInjection({ manifestPath: injectPath });
  const diary = createDiary({ indexPath: diaryIndexPath });
  const turnkind = createTurnKind({ rulesPath: turnKindRulesPath, logPath: turnKindsLogPath, now: utcIso });
  const write = createIntake({ ledger, areas, now: utcIso });
  const relations = createRelations({ ledger });

  const nodes = {
    values: () => ledger.values(),
    get size() {
      return ledger.size();
    },
  };
  // 回合类型在 organs/turn-kind.mjs（支撑器官）。这里只做宿主翻译与薄委托。
  function turnKindLine() {
    const agent = ctx.agents?.currentInitiator?.();
    return turnkind.line({ sessionId: sessionIdOf(agent), text: latestUserTextFromSession(agent) });
  }

  // 回合类型的宿主装配（徽标 / 投影 / 判错命令 / 读路由）在 wire/host-edge.mjs：
  // 它只收宿主服务、不创建器官，组合根只调一次 register()。
  const badge = createHostEdgeWire({ ctx, turnkind, sessionIdOf, utcIso, review });
  badge.register();

  // 相近候选在 domains/recall.mjs（P3）。保留同名薄委托，调用点不用改。
  const nearOf = (node) => recall.near(node);

  // 存储、写序、自检都在 organs/ledger.mjs（P1）。
  const load = () => ledger.load();
  const healthLine = () => ledger.healthLine();

  // 加载期冒烟的行为在 domains/recall.mjs（index 不碰节点字段）；这里只把它接进状态行。
  // 2026-12-05（Q-5）：冒烟要真召回一次（全库 BM25），不能每步都跑——只在结构写 / 重载后失效。
  let smokeCache = null;
  const invalidateSmoke = () => {
    smokeCache = null;
  };
  ledger.onAppend(invalidateSmoke);
  ledger.onReload(invalidateSmoke);
  function smokeLine() {
    const wasLoaded = ledger.loaded;
    load();
    // E-6（2026-12-05）：由「读不到」转成「读到了」时丢掉旧的失败结果，
    // 否则状态行会一直报冒烟失败，直到下一次结构写或重载。
    if (!wasLoaded && ledger.loaded) invalidateSmoke();
    if (smokeCache === null) smokeCache = recall.smoke();
    return smokeCache;
  }

  // 状态行的取数在这里（跨器官编排留在 index），拼句子在 lib/status-text.mjs。
  function statsLine() {
    load();
    const table = areas.table();
    // 悬空区 = 节点挂着一个已不存在的区 id。它不再是"下回补"，而是"某个模块被移除时没处置干净"，
    // 所以单独报出来：数据没丢（按未分区可见），但结构上留着一条断链。
    const { dangling } = areas.counts(nodes.values());
    const diaryState = diary.data();
    const sessionId = sessionIdOf(ctx.agents?.currentInitiator?.());
    return formatStatus({
      nodeCount: nodes.size,
      areaCount: table.byId.size,
      areaWarn: areas.warnLine(),
      loadError: ledger.loadError,
      dangling,
      diaryError: diaryState.error,
      diaryBad: diaryState.bad,
      // 上次重载失败：由 gate/reload.mjs 写标记，健康行每回合提醒（下次会话也能看见）。
      reloadWarn: reloadMonitor.failureLine(),
      usage: sessionId.length === 0 ? null : usage.stats(sessionId),
      projectionsMissing: !badge.projectionWired,
      reviewBroken: review.health().broken,
      docWarn,
      patchWarn: patchWarnOf(hostPatchPathOf(), cliPatchPath),
      smoke: smokeLine(),
    });
  }

  /**
   * 工作区根不可用时的健康行（2026-12-09 / HS-6）：报**原因**，不打印任何推断出来的树。
   * 每次 statusText 组装时现取一次服务——服务起来后这一行自己消失，不用重启插件。
   */
  function workspaceRootLine() {
    if (hostWorkspaceRootOf(ctx) !== "") return "";
    return `工作区根：不可用（原因：${WORKSPACE_ROOT_REASON}）；相对 file_path 的写/编辑会被拒，不猜插件树、不用进程 cwd。修法：${WORKSPACE_ROOT_FIX}。`;
  }

  /** 完整状态文本（状态/类型/健康）。宿主快照不再承载它：pre-step 发它，测试读 apply 的返回值。 */
  function statusText() {
    // 2026-12-10（接线端口）：wire 的三个宿主服务可能在 apply 之后才 ACTIVE（m_387e5d74）。
    // register() 幂等且只接已就绪的服务；状态行每回合第一步都会组装，迟到窗口就在这里补上——
    // 不补的话投影/判错命令/路由整场缺失，且只有状态行上一句「未注入」能看出来。
    badge.register();
    // 2026-12-10（P2）：profileContext 晚就绪时补写 memory-root.json；就绪后只写一次。
    writeRootHintOnce();
    return statusStepHealth({
      stats: statsLine(),
      turnKind: turnKindLine(),
      health: [
        healthLine(),
        staleCodeLine({ pluginDir: PLUGIN_DIR, loadedAt: LOADED_AT, runtime: RUNTIME_FILES, instanceVersion: PLUGIN_VERSION }),
        // ps 通道的加载期冒烟/回退结果：正常时为空（沉默是正常态），失败/回退时才占一行。
        // 激活器在 inject(["shell"]) 之后才建，所以可能还没有——没有就不占行。
        psActivation?.line() ?? "",
        workspaceRootLine(),
      ]
        .filter(Boolean)
        .join("\n"),
    });
  }

  // 静态面：协议。只随文件变——系统提示保持稳定，路由若把 systemPrompt 变化复制进历史，
  // 也不会每步多一份整提示（2026-12-01 实测 in-history：57 份 × ~2.9k token）。
  ctx.systemPrompt.section({
    name: "memory-protocol",
    order: 950,
    text: () => {
      // 2026-12-08（H3）：inject.json 的上限非法时 capOf 会抛。抛在渲染回调里等于每次系统提示
      // 组装都炸，而注释还宣称「加载时抛」——那不是加载期。这里兜底成一条可见的降级提示：
      // 渲染不崩、原因照说、修法照给。加载期仍会读一次并缓存，坏配置在状态行之外也能被看见。
      try {
        const staticText = injection.text();
        return protocolAuthority({
          protocol: staticText.protocol,
          budget: staticText.budget,
        });
      } catch (error) {
        return `【记忆插件：静态注入读失败】${String(error?.message ?? error).slice(0, 200)}。修好 inject.json 的上限/总预算再重载；在此期间记忆工具照常可用。`;
      }
    },
  });

  // 动态面（2026-12-03 全切）：不再注册 systemPrompt.context。宿主的重发粒度是**整块快照**——
  // 任一 context 文本变了，它把全部 ≈1k 字符重发一遍（实测其中我们只占 107）。所以所有每回合/每步
  // 变化的内容改由 agent/pre-step 以极短 user 消息发出：回合第一步发完整状态（状态/类型/健康），
  // 之后只发步数；中途状态真变了再补一条完整状态。宿主快照因此只在会话开始时出现一次。

  const lastStatus = new Map();
  ctx.on("agent/pre-step", async (payload, next) => {
    try {
      // 宿主没送 turn-stopping 时兜底：进新回合先结掉上一回合（M-4 同类，2026-12-03）。
      // C-3（2026-12-05）：rollTurn 现在同时复位步计数并 flush，必须等它结束再进 observeStep。
      await usage.rollTurn({ sessionId: sessionIdOf(payload?.agent), turn: payload?.turn });
    } catch {
      // 补结算失败不能挡住回合。
    }
    try {
      usage.observeStep({
        sessionId: sessionIdOf(payload?.agent),
        turn: payload?.turn,
        step: payload?.step,
      });
    } catch {
      // 计数器失败不能影响回合。
    }
    try {
      turnkind.observe({
        sessionId: sessionIdOf(payload?.agent),
        turn: payload?.turn,
        text: latestUserText(payload?.messages) || latestUserTextFromSession(payload?.agent),
      });
    } catch {
      // 类型分类失败不能影响回合。
    }
    let decision = typeof next === "function" ? await next() : { kind: "enter", messages: payload?.messages ?? [] };
    // 动态状态与步数（2026-12-03）：本插件不注册 systemPrompt.context（宿主按整块重发），全部走这里。
    // 回合第一步必发完整状态（状态/类型/健康）；之后只在状态真变了时补发；每步再带一行步数。
    try {
      const sessionId = sessionIdOf(payload?.agent);
      const key = sessionId === "" ? "\u0000none" : sessionId;
      const full = statusText();
      const stats = sessionId === "" ? null : usage.stats(sessionId);
      const step = sessionId === "" ? "" : usage.stepLine(sessionId);
      const pending = stats?.pendingCount ?? 0;
      // 持久提醒（2026-12-03；2026-12-07 改）：继续型不再免报——类型不重判，但召回门照拦，
      // 文案必须与门一致，否则状态行说「接着上一回合」、写操作却被「本回合还没查过」拒掉。
      const warn =
        stats?.hasTurn === true
          ? pending > 0
            ? `${pending} 次检索未引用`
            : ""
          : "未检索";
      const parts = [];
      if (step !== "") parts.push(step.replace(/。$/, ""));
      if (warn !== "") parts.push(warn);
      const note = parts.length === 0 ? "" : `〔${parts.join("；")}。〕`;
      const firstOfTurn = Number(payload?.step) === 1;
      const changed = lastStatus.get(key) !== full;
      let text = "";
      if (firstOfTurn || changed) {
        lastStatus.set(key, full);
        evictOldest(lastStatus, MAP_MAX);
        text = note === "" ? full : full === "" ? note : `${full}\n\n${note}`;
      } else {
        text = note;
      }
      if (text !== "" && decision !== undefined && Array.isArray(decision.messages)) {
        decision = {
          ...decision,
          messages: [
            ...decision.messages,
            {
              id: randomUUID(),
              role: "user",
              content: [{ type: "text", text }],
              source: { kind: "memory-graph", form: "status" },
            },
          ],
        };
      }
    } catch {
      // 注入不是决策的一部分：拼不出来就只给原决策。
    }
    return decision;
  });

  // 后置处理：pwsh 截断提醒 + write 成功后记「已知全文」（tools/post-execute 是 waterfall）。
  // 先让下游决策落地，再决定要不要改写，避免吞掉别人的 accept/block。
  let guards = null;
  // 可改写工具 ↔ 摘要器：成员只在 lib/rewrite-face.mjs；这里只把它的摘要器依赖交进去。
  const rewriteSummarizers = createRewriteSummarizers({ createGrepSummary });
  ctx.on("tools/post-execute", async (exec, result, next) => {
    // 2026-12-04 已核「next 可能是 undefined」不成立：tools/post-execute 是 cordis waterfall，
    // 调度器为每个 listener 当场构造 next（cordis/src/events.ts 的 waterfall），类型侧也是必填；
    // 同一 listener 只能调一次 next（重复调会抛 called multiple times），这里只在下面调一次。
    let decision = await next();
    // 2026-12-04 审计：read 的窗口在 pre-tool 就登记了，执行失败（isError）时文件其实没读到；
    // 不撤掉，一次失败的 read 就能把「先读过再覆写」的闸放行。只撤这次调用的窗口。
    if (exec?.name === "read" && result?.isError === true && guards !== null) {
      guards.dropRead(exec);
    }
    // 结果过大时只回摘要（哪些工具要改写、用哪个摘要器：lib/rewrite-face.mjs 的改写面）。
    // 内容改写是纯函数（lib/post-execute-rewrite.mjs）：本 handler 不写工具名，只按面查表。
    const summarize = rewriteSummarizers.get(exec?.name);
    if (summarize !== undefined && decision?.kind === "accept" && result?.isError !== true) {
      try {
        const rewritten = rewriteDecisionContent({ result, decision, summarize });
        if (rewritten !== null) decision = rewritten;
      } catch {
        // 摘要失败保留原结果：不能让 grep 整体坏掉。
      }
    }
    if (exec?.name === "write" && decision?.kind === "accept" && result?.isError !== true && guards !== null) {
      guards.noteWritten(exec);
    }
    // 2026-12-08（G4）：动作有结果才给票据结算——成功删票，明确未执行/可重试的失败退回 pending；
    // 没走到这里（崩了/结果不明）票留在 armed，同键后续调用被拒到超窗，不当未执行放行。
    if (guards !== null) guards.settleExec(exec, decision?.kind === "accept" && result?.isError !== true);
    return pwshPostExecute({ exec, result, decision });
  });

  ctx.on("tools/pre-execute", async (exec, next) => {
    try {
      const sessionId = sessionIdOf(exec?.agent) || sessionIdOf(ctx.agents?.currentInitiator?.());
      // memory_cite 是记账动作，不是调查：不计入「本轮工具步」。
      if (sessionId.length > 0 && exec?.name !== "memory_cite") {
        usage.observeTool({ sessionId, name: exec?.name });
      }
    } catch {
      // 计数失败不能影响工具调用。
    }
    return typeof next === "function" ? next() : { kind: "allow" };
  });

  ctx.on("agent/turn-stopping", async (payload) => {
    const agent = payload?.agent;
    const sessionId = sessionIdOf(agent);
    if (sessionId.length === 0) {
      // 拿不到会话 id 也要有回合边界：否则上一回合的池子漏进下一回合（M-4）。
      try {
        await usage.settleAll();
      } catch {
        // 兜底失败不能挡住回合结束。
      }
      return;
    }
    // 先读本回合的召回状态：settle 会把它清掉，结算前必须先判。
    let stats = { hasTurn: false, recalled: 0, cited: 0 };
    try {
      load();
      stats = usage.stats(sessionId);
    } catch {
      // 读不到就按"没检索"处理：宁可罚错一次，也不让违规静默通过。
    }
    const turnKey = `${sessionId}\u0000${String(payload?.turn ?? -1)}`;
    if (stats.hasTurn !== true) {
      // steer 停用中（用户 2026-11-21：「这条路目前是错误的，但代码有用」）。
      // 恢复时解开本块，并补「没检索的回合会 steer」的断言与变异——停用的代码没有守卫。
      /*
      if (!steeredTurns.has(turnKey) && typeof agent?.steer === "function") {
        steeredTurns.add(turnKey);
        pruneTurnKeys();
        try {
          // 必须是完整 UserMessage：宿主不校验 steer 入参，缺 id/role 会原样落盘，
          // 序列化时产出一条没有 role 的请求项，下一轮 UNSUPPORTED_CONTENT / 422 直接打死会话。
          // id 还兼 inbox 查重，缺了两次 pending 会撞 "message undefined is already pending"。
          await agent.steer({
            id: randomUUID(),
            role: "user",
            content: [{ type: "text", text: VIOLATION_STEER }],
            source: { kind: "memory-graph" },
          });
        } catch {
          // 留不住就算了：不需要让回合崩。
        }
      }
      */
    }
    try {
      usage.resetStep(sessionId);
    } catch {
      // 计数器失败不能影响回合。
    }
    // 图读不到也要清回合状态：否则上一回合的召回/读过会漏到下一回合——
    // 状态行误报「本轮召回 N 条」、cite 的池子被污染、结算时给上一回合的条目记 miss。
    // settle 里的 flush 自己会 requireLoaded 并吞掉失败，不会写坏图，所以不必提前 return。
    try {
      await usage.settle({ sessionId });
    } catch {
      // Accounting must never break a turn.
    }
  });

  /** 把宿主 exec 折成插件自己的调用语境；工具只收 ctx，不收 exec（R2）。 */
  function withHostFrame(tool) {
    return {
      ...tool,
      // 与状态行 / turn-stopping 同一口径（见 sessionIdOf）：session.id 缺省时退到 agent.id。
      // 都拿不到就仍是 undefined——usage 用 !== undefined 判断，空串会造出一条没人读的回合状态。
      execute: (args, exec) => {
        const sessionId = sessionIdOf(exec?.agent);
        return tool.execute(args, { sessionId: sessionId.length > 0 ? sessionId : undefined });
      },
    };
  }
  const registerTool = (tool) => {
    // 记下真正注册的名字：加载末尾与 lib/tool-face.mjs 对账（名单是唯一出处）。
    registered.push(String(tool.name ?? ""));
    ctx.tools.register(withHostFrame(tool));
  };
  // ps 是宿主面工具（参数形状同 pwsh，且需要 signal / agent 的沙箱策略与 DSH 环境），
  // 不走 withHostFrame——那层是给 memory_* 工具收窄宿主语境的；这里仍只把宿主 exec 折成
  // 几个纯数据端口，不把 exec 本身交给工具实现。
  const registerHostTool = (tool) => {
    registered.push(String(tool.name ?? ""));
    ctx.tools.register(tool);
  };

  // 守卫收归一个支撑器官（organs/guards.mjs）：创建、顺序、依赖、清单都在那里；这里只做一次注册。
  // 宿主没有 tools.guard（老版本）时静默跳过，不阻断插件加载。
  if (typeof ctx.tools?.guard === "function" && typeof ctx.effect === "function") {
    // 2026-12-09（HS-6）：工作区根改成「每次使用时现取」——传的是取值函数，不是 apply 期读到的值。
    // apply 期服务可能还没 ACTIVE，那时读到的空值一旦锁成常量，就永远拿不回真值（m_387e5d74）；
    // 旧实现就是这样退回「插件树上三层」并每回合打印路径基准的。取不到由守卫 fail-closed
    // （lib/guard-path 的 WORKSPACE_ROOT_MISSING），组合根这里不做任何推断。
    // 2026-12-10（M-01）：取值器现在收 execution——基准是**这个会话**的目录（get(session)），
    // 与宿主 write/edit/patch 同一个；守卫按各自的需要把 execution 原样传进来。
    guards = createGuards({
      pluginDir: PLUGIN_DIR,
      patchPath: hostPatchPathOf,
      backupEdit: backupBeforeEdit,
      usage,
      review,
      workspaceRoot: (execution) => hostWorkspaceRootOf(ctx, execution),
      graphPath,
      // 票键用：session 的 committed 目录 + 本次 workdir（与 ps 工具同一份 resolveWorkdir）。
      // 拿不到 session 时 workdir 原值返回；拿不到 workdir 时用 session 目录。
      resolveDir: (execution) => {
        try {
          // 会话目录与守卫的解析基准同源（2026-12-10 / M-01）：原先这里另抄一份 hostService + get。
          // 空串按「拿不到」处理：否则 resolveWorkdir 会把相对 workdir 解析到进程 cwd（猜）。
          const sessionDir = hostWorkspaceRootOf(ctx, execution) || undefined;
          const args = parseArgs(execution?.arguments);
          const raw = typeof args?.workdir === "string" ? args.workdir : undefined;
          return resolveWorkdir(raw, sessionDir) ?? "";
        } catch {
          return "";
        }
      },
    });
    const guardList = guards.list();
    ctx.effect(() => {
      const disposers = guardList.map((guard) => ctx.tools.guard(guard));
      return () => {
        for (const dispose of disposers) if (typeof dispose === "function") dispose();
      };
    });
  }

  registerTool(createSearchTool({ defineTool, formatResults, ledger, recall, usage }));
  registerTool(createReadTool({ defineTool, formatNode, ledger, usage, recall }));
  registerTool(createCiteTool({ defineTool, usage }));

  // 关系域（memory_link / memory_unlink）在 domains/relations.mjs；
  // tools/relations.mjs 只留 schema 与渲染。
  // 一律走 registerTool：R2 说工具只收 ctx，绕过 withHostFrame 就会拿到 exec（2026-11-15 修）。
  for (const tool of createRelationTools({ defineTool, relations })) registerTool(tool);

  // 分区域已独立成 tools/area.mjs（建区/移区 + 维护工具）。
  // 维护工具默认不注册（省每轮 schema）：config.maintenance=true 时才挂上。
  const areaTools = createAreaTools({ defineTool, ledger, areas, write });
  if (MAINTENANCE) {
    // 名单的唯一出处是 lib/tool-face.mjs；这里按名单注册，creator 表必须与名单严格对齐。
    // 对不上就加载失败：不让「加了工具但没进名单」悄悄变成 doc-sync 眼里的常驻工具（2026-11-30）。
    const maintenance = maintenanceNames();
    // 公共名从工具对象自身取（createAreaTools 的返回不再重抄名字）；名单出处仍是 TOOL_FACE。
    const creators = Object.fromEntries(areaTools.maintenance.map((tool) => [tool.name, tool]));
    const unlisted = Object.keys(creators).filter((name) => !maintenance.includes(name));
    const unimplemented = maintenance.filter((name) => creators[name] === undefined);
    if (unlisted.length > 0 || unimplemented.length > 0) {
      throw new Error(
        `维护工具名单与注册表不一致：名单多出 ${unimplemented.join("、") || "（无）"}，注册表多出 ${unlisted.join("、") || "（无）"}。`,
      );
    }
    for (const name of maintenance) registerTool(creators[name]);
  }

  registerTool(
    createWriteTool({ defineTool, ledger, write, usage, nearOf }),
  );

  registerTool(createTestTool({ defineTool, ledger, write }));

  registerTool(areaTools.resident);

  // 日记是私记层：只由我在正式回答前写，不问用户、不进回答、不计入记忆状态行。
  registerTool(
    createDiaryWriteTool({ defineTool, ledger, diary, diaryWrite }),
  );

  // ps 替换宿主 pwsh 的模型入口。注册成功后由 psActivation 冒烟；冒烟走 ps 自己的
  // runPsCommand（同一个 ctx.shell、同一编码前缀），不另起 spawnSync——那证明不了这个工具能跑。
  registerHostTool(
    createPsTool({
      defineTool,
      // 传取值函数而不是值：加载期 shell 可能还没就绪（见上面的说明）。
      shell: shellOf,
      // 作业注册表（ctx.jobs）同样惰性取：宿主 tools/jobs 行可能比本插件晚 ACTIVE，
      // 加载期锁下 undefined 会让 ps 整场报「jobs 服务不可用」。取不到时工具明确拒绝执行，不退回裸前台。
      jobs: () => host.serviceOf(HOST_SERVICES.jobs),
      // workingDirectory 也惰性取（HS-6）。它和守卫的 resolveDir 不是同一个字段：
      // ps 要 ensure(agent) 的「相对 workdir 解析基准」；守卫票键要 get(session) 的 committed 会话目录。
      workingDirectory: () => host.serviceOf(HOST_SERVICES.workingDirectory),
      // shellEnv 同样惰性取（2026-12-10）：DSH_* 环境在每次执行时现收集；apply 期服务
      // 可能还没 ACTIVE，锁成值后 `collect` 永远不会被调到，命令侧看不出少了几个变量。
      shellEnv: () => host.serviceOf(HOST_SERVICES.shellEnv),
      // sandboxPolicy 也惰性取：apply 期可能还没 ACTIVE，锁值会让本场提权永远「无策略」；
      // 取不到时非提权路径照旧用执行器默认 policy，提权则 fail-closed 报不可用。
      sandboxPolicy: () => host.serviceOf(HOST_SERVICES.sandboxPolicy),
      // 提权审批走 ctx.approval（它不在宿主 inject 名单里）：惰性取，拿不到时工具明确报
      // 「无审批通道、未执行」，不静默按窄 mode 跑。
      approval: () => host.serviceOf(HOST_SERVICES.approval),
      onChannelFailure: (reason) => psActivation?.noteChannelFailure(reason),
      onChannelOk: () => psActivation?.noteChannelOk(),
    }),
  );

  // 工具面唯一出处是 lib/tool-face.mjs：运行期注册集合必须正好等于名单（维护模式取全集）。
  // 反方向（tools/*.mjs 里每个名字都在名单里）由 guards 的静态断言看；这里看真的注册了什么。
  const expected = expectedToolNames({ maintenance: MAINTENANCE }).sort();
  const actual = [...new Set(registered)].sort();
  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `工具面与注册表不一致：名单里没注册 ${missing.join("、") || "（无）"}，注册了名单外的 ${extra.join("、") || "（无）"}。`,
    );
  }

  // per-agent 限制在 apply 期就挂（不等 shell）；shell 就绪后只补一次通道检测：
  // `ctx.inject(["shell"])` 是 cordis 的硬依赖写法（Service inspect 里 shell 的
  // hardDependency 就是 inject:["shell"]），等提供者 fiber ACTIVE 才回调。
  // 没有 inject 的宿主（测试夹具）直接再补一次；拿不到就由状态行报「shell 服务不可用」。
  startPsActivation();
  if (typeof ctx.inject === "function") {
    ctx.inject(["shell"], (shellCtx) => {
      void psActivation?.setShell?.(shellCtx.shell);
    });
  } else {
    void psActivation?.setShell?.(shellOf());
  }

  // 测试读状态文本用：宿主忽略 apply 的返回值；现场由 agent/pre-step 的极短消息承载状态。
  return { statusText };
}

export { inject, name };
