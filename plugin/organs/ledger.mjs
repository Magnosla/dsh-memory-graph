// ledger（原名 store）：graph.json 的唯一拥有者与写序器官。
//
// 拥有：节点表、byKey、区定义、写序（serial）、加载/重载、自检行、落盘。
// 不拥有：区表合成（areas）、回合状态（usage）、打分（recall）、业务校验（write）。
// 依赖：node:fs、lib/graph-file.mjs、lib/model.mjs；不依赖任何其它器官。
//
// 持久化（2026-11-14 起）：
//   盘上只有 data/memory/graph.json —— 一行一个节点，整份原子替换，上一版留在 .bak。
//   结构变化（write/status/area/areaDef/areaUndef/link/unlink/test）立即落盘；
//   使用计数（cite/miss/touch）只改内存，由调用方在回合结束时 flush()。
//   这样大多数回合一次盘都不写；写入回合重写 ~190 KB。
//
// 契约：查询 get/live/has/values/size/byKeyOf/activeClash/outLinks/incoming/chain；
//       结构写入 append(op)（唯一入口，op 仍是内部动词，不落盘）；
//       计数写入 bump(id, field)；落盘 flush()；生命周期 load/requireLoaded/onAppend/healthLine。

import { existsSync } from "../lib/fs-kernel.mjs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { bytesSha, fileSha, readChecked, textSha, writeTextAtomicChecked } from "../lib/atomic.mjs";
import { decodeUtf8, readBytes, readText } from "../lib/text-io.mjs";
import { KEYWORD_MAX } from "../lib/limits.mjs";
import { parseGraph, serializeGraph } from "../lib/graph-file.mjs";
import { countDangling, successionProblems, validateGraph, validateNode } from "../lib/graph-check.mjs";
import { pidAlive } from "../lib/mutation-lock.mjs";
import { coerceStats, keyIndex, normalizeNode } from "../lib/model.mjs";
import { isLinkType, isPlanDrop, isPlanKeep, isPlanUpdate, linkEndpointProblem, linkRank, planEdgeChange, defaultLinkType } from "../lib/links.mjs";
import { ACTIVE, ARCHIVED, canTransition, isStatus, isVerdict, SUPERSEDED } from "../lib/node-tables.mjs";
import { AREA_KIND, areaNodeOf, isAreaNode, planAreaRemoval, projectAreaTable } from "../lib/area-table.mjs";
import { areaDescOf, areaNameOf, assertKeyShape } from "../lib/field-rules.mjs";

// 2026-12-10（P5）：状态判据走 lib/node-tables 的 isStatus，不再自己建 Set(STATUSES)。
// 2026-12-12：三态转移白名单也搬进 node-tables（STATUS_TRANSITIONS + canTransition），这里只调用。
const COUNTERS = new Set(["cite", "miss", "touch"]);
// keywords 与 key/区名同一族：换行能伪造结果行，NUL 能撕裂索引行（EN-23）。
const KEYWORD_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** 进程是否还活着：唯一实现与 Windows 上 ESRCH/EPERM 的区分见 lib/mutation-lock.mjs（E-17，2026-12-10 收口）。 */
export function createLedger({ graphPath, now = () => new Date().toISOString(), isAlive = pidAlive }) {
  const nodes = new Map();
  const byKey = new Map();

  let loaded = false;
  let loadError = "";
  let recoveredFromBak = false;
  let badNodes = 0;
  // 2026-12-02（P4 审计）：加载端对「同 key 多 active」不再沉默；STALE 丢弃计数要留痕。
  // 2026-12-05（§五①）：这里原写「写回失败时下一次写用无备份覆盖」——与现实现矛盾：
  // pendingRewrite 在 2026-12-02（N-1）已改走 sha 校验，无备份覆盖那条路径已撤。
  let duplicateKeys = 0;
  // 同 id 双节点（手改/合并工具造出来的）：2026-12-02（N-2）之前是静默 last-wins，不计数也不告警。
  let duplicateIds = 0;
  let staleSkips = 0;
  // 2026-12-03（M-3）：结构写的失败/丢失必须留痕——没有锁时毫秒级竞态能让一次结构写
  // 「写成功但立刻被别的进程覆盖」；不记录就等于永久静默丢失。
  let lostWrites = 0;
  // 2026-12-05（M-3）：计数落盘被写权挡下的次数。flush 不许静默丢计数——
  // 「丢失必留痕」对结构写与计数写是同一条承诺。
  let counterSkips = 0; // 写权在别的会话（真正的并发写者）挡下的次数 → 进「问题」
  let writeBackFailed = false;
  let badStatus = 0;
  let danglingEdges = 0;
  let danglingReplaces = 0;
  let countersDirty = false;
  // 读入那一刻磁盘内容的 sha。落盘前拿它与磁盘比一次：不一致说明别的进程写过，
  // 拒绝用本进程的整图覆盖它（2026-12-01：migrate/第二个进程写入会被 flush 整份抹掉）。
  let loadedSha = "absent";
  let chain = Promise.resolve();
  // 单写 owner 的凭据文件（2026-12-04 审计·批 3）。与 graph.json 同目录：同一个 data 目录就是同一个库。
  const ownerPath = join(dirname(graphPath), "graph.owner");
  let ownerToken = "";

  const subscribers = new Set();
  let notifying = false;
  let notifyError = "";

  function snapshot() {
    return {
      nodes: [...nodes.values()],
      savedAt: now(),
    };
  }

  /** 落盘唯一入口：一律走 sha 校验（2026-12-02，N-1：pendingRewrite 的「无备份覆盖」已撤）。 */
  function writeGraphChecked() {
    // 不再整图 strict：盘上已有一条旧坏节点时，整图 strict 会让所有写永久失败（锁死）。
    // 写入口严在「这一次写进来的节点」上（见 applyOperation 的 validateNode），2026-12-02。
    const text = serializeGraph(snapshot());
    // 历史（N-1）：曾有一条无 sha、无备份的整份覆盖（pendingRewrite），内存最陈旧时反而最不受保护。
    // 现在一律 checked——盘上若已被别的会话写好，抛 STALE，由 mutate 走「重载 + 重放」，不拿 .bak 基底覆盖别人的提交。
    writeTextAtomicChecked(graphPath, text, loadedSha);
    const written = fileSha(graphPath);
    // C-8（2026-12-05）：读不回来/不存在是「验证失败」，不是「内容不等」——原先会落进下面的
    // 毫秒竞态分支，报成 WRITE_LOST（说「被别的进程覆盖」），把文件占用误诊成并发丢失。
    if (written === "unreadable" || written === "absent") {
      throw new Error(
        `结构写落盘后读不回来（${written}）：无法确认这次写入，文件可能被占用；确认后重试。`,
      );
    }
    // 双进程毫秒竞态：两边都过了 sha 校验、后写的覆盖先写的。没有锁就挡不住，但**必须留痕**，
    // 否则那一次结构写就是无声丢失（M-3）。发现不等就重载成磁盘现状并报出去，让调用方重试。
    if (written !== textSha(text)) {
      lostWrites += 1;
      reloadFromDisk();
      const error = new Error("结构写落盘后立刻被别的进程覆盖（毫秒竞态）：这次写入可能已丢失，请重试。");
      error.code = "WRITE_LOST";
      throw error;
    }
    loadedSha = written;
  }

  /** E-7（2026-12-05）：续期写权——每次成功结构写后把 owner 的 startedAt 刷成现在。
   *  2026-12-10：心跳退成辅助——读端判活只看 pid；startedAt 只用来识别「pid 活着但可能卡死」。 */
  function touchOwner() {
    if (ownerToken === "") return;
    try {
      // 2026-12-08（2a-3）：续期的基准必须来自**这次读**，并且读到的 token 仍得是自己的——
      // 否则拿着合法凭据也可能把已经接管的新 owner 改回旧 owner。
      const checked = readOwnerChecked();
      if (checked.owner === null || checked.owner.token !== ownerToken || checked.owner.pid !== process.pid) return;
      writeTextAtomicChecked(
        ownerPath,
        `${JSON.stringify({ pid: process.pid, token: ownerToken, startedAt: now() })}\n`,
        checked.sha,
        { backup: false },
      );
    } catch {
      // 续期失败不影响这次写入；下一次结构写前的 owner 校验会按接管处理。
    }
  }

  function persist() {
    writeGraphChecked();
    touchOwner();
    countersDirty = false;
    // 主文件已成功提交，恢复警告不再常驻。
    recoveredFromBak = false;
    writeBackFailed = false;
  }

  // 单写 owner（2026-12-04，审计·批 3）：两个 DSH 会话同时写同一个 data 目录时，sha 校验只挡得住
  // 「读入后被改过」，挡不住两边都通过校验、再先后 rename 的窗口。写权记在 `<data>/graph.owner`：
  // { pid, token, startedAt }。结构写前校验：活着的是别人 → 显式拒绝（不是静默重试）；死 pid → 接管。
  // 2026-12-05（E-7）：startedAt 是「最近一次写权确认」——每次成功结构写后续期（心跳）。
  // 2026-12-10：判活改成**优先看 pid**（process.kill(pid, 0)）。原先把 startedAt 当心跳判活，
  //   而心跳只在结构写时刷新，于是「宿主活着但只读」时心跳永远很旧：
  //   ① 活着的写者被误判成死写者，外部 CLI 白等到窗口过期才敢接管（实测被挡 9 分钟）；
  //   ② 死写者留下的 owner 也可能刚写过（心跳新鲜），同样白等。
  //   现在：pid 活着 → 无论心跳多旧都先拒绝；pid 死了 → 立刻接管，不再等窗口。
  // 心跳退成辅助：只有「pid 活着、但心跳超过 OWNER_STUCK_MS」才按「写者可能已卡死」允许接管。
  //   OWNER_STUCK_MS = 24 小时。取这么长的理由：startedAt 只在成功结构写后刷新，一个活着的空闲宿主
  //   本来就可以一天不写结构——10 分钟这种窗口把正常空闲误判成卡死。反过来，「活 pid + 心跳一整天
  //   不动」更可能是 pid 被复用（旧文件挂在无关进程上）或进程卡死，这时接管才合理；而且接管不是
  //   静默的：被接管的会话下次结构写会收到 OWNER_BUSY。不取更长（如一周）是因为卡死的活 pid 会
  //   因此占库那么久。
  // 它不是 OS 锁——认领与 rename 之间仍有毫秒窗口，兜底仍是 sha 校验 + 写后回读（WRITE_LOST 留痕）。
  const OWNER_STUCK_MS = 24 * 60 * 60 * 1000;
  function readOwner() {
    try {
      const data = JSON.parse(readText(ownerPath));
      const pid = Number(data?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return { pid, token: String(data?.token ?? ""), startedAt: String(data?.startedAt ?? "") };
    } catch {
      return null;
    }
  }

  /**
   * 读 owner 并带上「这一次读」的凭据（2026-12-08 / 2a-3）：认领与续期的基准都必须是它。
   * 写前现取 sha 是和自己比——它挡不住「读到 owner 之后、提交之前」别人接管。
   */
  function readOwnerChecked() {
    const checked = readChecked(ownerPath);
    if (checked.missing) return { owner: null, sha: "absent" };
    try {
      const data = JSON.parse(checked.text);
      const pid = Number(data?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return { owner: null, sha: checked.sha };
      return {
        owner: { pid, token: String(data?.token ?? ""), startedAt: String(data?.startedAt ?? "") },
        sha: checked.sha,
      };
    } catch {
      return { owner: null, sha: checked.sha };
    }
  }

  function ownerBusyError(owner) {
    const error = new Error(
      `另一个 DSH 会话正持有这个记忆库的写权（pid ${owner.pid} 仍活着；最近一次结构写于 ${owner.startedAt || "未知"}）：本次写入没有执行。` +
        "判活看 pid 不看心跳——那个会话即使闲着没写，只要进程还在就仍然持有写权。" +
        "等那个会话结束（或关掉它）再写。读取与检索不受影响。",
    );
    error.code = "OWNER_BUSY";
    return error;
  }

  /** owner 的年龄：startedAt 缺失/不可解析 → 当作无限老（坏文件不该永久锁库）。 */
  function ownerAgeMs(owner) {
    const startedAt = Date.parse(owner.startedAt);
    if (!Number.isFinite(startedAt)) return Number.POSITIVE_INFINITY;
    const parsed = Date.parse(now());
    return (Number.isFinite(parsed) ? parsed : Date.now()) - startedAt;
  }

  /** 结构写前确认写权；发生认领时返回 true（调用方要把内存图重载到磁盘状态）。 */
  function ensureOwnership() {
    const checked = readOwnerChecked();
    const current = checked.owner;
    if (current !== null && ownerToken !== "" && current.pid === process.pid && current.token === ownerToken) {
      return false;
    }
    // 2026-12-10：判活优先看 pid。活着的别人 → 立刻拒绝（心跳旧不旧都不算死）。
    // 只有心跳超过 OWNER_STUCK_MS 才按「写者可能已卡死 / pid 被复用」允许接管（下面继续走认领）。
    if (current !== null && current.pid !== process.pid && isAlive(current.pid)) {
      if (ownerAgeMs(current) <= OWNER_STUCK_MS) throw ownerBusyError(current);
    }
    // 没有 owner、owner 的进程已死、pid 活着但心跳超长、或本进程的新实例（重载/重新 apply）：接管。
    // 不能信旧内存——上一个写者可能刚写过后就死了，调用方认领后必须重载。
    const token = randomUUID();
    // 基准 = 读到 owner 的那次读（当初决定「可以接管」所依据的版本）。
    writeTextAtomicChecked(ownerPath, `${JSON.stringify({ pid: process.pid, token, startedAt: now() })}\n`, checked.sha, {
      backup: false,
    });
    const back = readOwner();
    if (back === null || back.token !== token) {
      const error = new Error("记忆库的写权刚被另一个会话接管（graph.owner 已变）：本次写入没有执行，重跑一次。");
      error.code = "OWNER_BUSY";
      throw error;
    }
    ownerToken = token;
    return true;
  }

  function applySnapshot(data) {
    nodes.clear();
    byKey.clear();
    badNodes = 0;
    duplicateKeys = 0;
    duplicateIds = 0;
    badStatus = 0;
    danglingEdges = 0;
    danglingReplaces = 0;
    for (const raw of data.nodes) {
      const node = normalizeNode(raw);
      if (node === undefined || typeof node.id !== "string" || node.id.length === 0) {
        badNodes += 1;
        continue;
      }
      if (!isStatus(node.status)) {
        // 旧文件/手改：状态非法时按 active 收留并报出来，不让整库因为一个字段读不出来。
        badStatus += 1;
        node.status = ACTIVE;
      }
      // 2026-12-02（N-2）：盘上同 id 两行时后者覆盖前者。validateGraph 能报同 id，但它拿到的是
      // 折叠后的 snapshot——永远看不见。这里计数并报出去；下一次结构写会把首个副本物理删掉。
      if (nodes.has(node.id)) duplicateIds += 1;
      nodes.set(node.id, node);
    }
    // 2026-12-07：同 id 双行时 nodes 被后一行覆盖，但先出现那行的 key 索引还留着——它会让
    // byKeyOf 返回一条 key 对不上的节点，之后同 key 写入被假冲突拒。按最终 nodes 重建。
    for (const node of nodes.values()) {
      // 区定义节点不占记忆的 key 槽：区名与记忆标题是两套身份（graph-check 同口径）。
      if (node.status !== ACTIVE || isAreaNode(node)) continue;
      const index = keyIndex(node.scope, node.key);
      // 缺 key 的坏节点不进索引：否则会占住 ""/"undefined" 槽，让查重失真。
      if (index === "") continue;
      // 同 key 多 active：写端会拒，但 migrate / 手改 / CLI 能造出来。加载时不能静默。
      if (byKey.has(index) && byKey.get(index) !== node.id) duplicateKeys += 1;
      byKey.set(index, node.id);
    }
    // E-15（2026-12-10）：悬空计数与 migrate 共用 lib/graph-check.mjs 的一份（原先两处逐字抄）。
    ({ danglingEdges, danglingReplaces } = countDangling(nodes));
  }

  // 读失败时内存图是空的，写操作会在空图上算「同 key 不存在」，落盘后把旧图整个盖掉。
  // 所以工具一律 fail-closed：宁可这一轮没有记忆，不可写坏一张图。
  function load() {
    if (loaded) return;
    let bytes;
    let text;
    try {
      bytes = readBytes(graphPath);
      text = decodeUtf8(bytes, graphPath);
    } catch (error) {
      loadError = error?.code === "ENOENT" ? "GRAPH_MISSING" : String(error?.code ?? error?.message ?? "read error");
      return;
    }
    // 2026-12-05（M-1）：解析与 loadedSha 必须来自同一份字节。原先 readText 之后再用 fileSha
    // 读第二遍，两次读之间别的进程写盘时会把「旧内容」配上「新 sha」——下一次写就放过了覆盖。
    // 2026-12-07：提到 try 外，修复写回也拿它当期望 sha——读到的坏文件字节就是基准；
    // 别人在这之间把主文件修好，写入会 STALE 而不是拿 .bak 覆盖掉它。
    const readSha = bytesSha(bytes);
    try {
      applySnapshot(parseGraph(text));
      loadedSha = readSha;
      recoveredFromBak = false;
      loadError = "";
      loaded = true;
      return;
    } catch (error) {
      // 2026-12-11（C8）：版本不认识 ≠ 文件损坏。走 .bak 会把「新格式主图」替换成旧备份
      //（数据丢失），所以这里只登记并拒绝：不读 .bak、不写回、不置 recoveredFromBak。
      if (error?.code === "GRAPH_VERSION_UNSUPPORTED") {
        loadError = "GRAPH_VERSION_UNSUPPORTED";
        return;
      }
      // 主文件坏了：用上一版 .bak 顶上，并立刻把恢复结果写回主文件。
      // 不备份：此刻主文件是坏的，备份它会覆盖唯一好的 .bak（审计第 1 条的根因）。
      try {
        applySnapshot(parseGraph(readText(`${graphPath}.bak`)));
        recoveredFromBak = true;
        loadError = "";
        loaded = true;
        let wroteBack = false;
        try {
          // 2026-12-07：期望 sha 用读入时的坏文件字节（readSha），不是写前现取——现取会让
          // 「别人刚修好主文件」被我们拿 .bak 覆盖掉，且那次写对方不会重载。
          writeTextAtomicChecked(graphPath, serializeGraph(snapshot()), readSha, { backup: false });
          wroteBack = true;
        } catch {
          // 写不回去就保持警告，交给下一次结构写；但要留痕（M-3：失败必留痕）。
          writeBackFailed = true;
        }
        // 基准只能是「磁盘现在这份」；写回失败时主文件仍是坏的——此时不能再拿它的 sha 当基准，
        // 否则下一次写会以「相符」放行，把坏主文件顶进唯一好的 .bak（2026-12-02，L-8）。
        // C-9（2026-12-05）：原先这里置 pendingRewrite，但该变量已无读者（N-1 后统一走 sha 校验，
        // 「无备份覆盖」路径已撤）；现在只留事实：下一次结构写以磁盘 sha 为基准再试。
        if (wroteBack) loadedSha = fileSha(graphPath);
        return;
      } catch (bakError) {
        // .bak 也不能用。它若是版本不兼容，说「升级插件/回退数据」比说「损坏」可操作。
        loadError = bakError?.code === "GRAPH_VERSION_UNSUPPORTED" ? "GRAPH_VERSION_UNSUPPORTED" : "GRAPH_CORRUPT";
      }
    }
  }

  // 图不可用时的唯一出路：不是在本会话里硬修（write-guard 禁手改记忆文件、召回门又拦着工具），
  // 而是让用户从 GUI 停用插件。给模型一句可直接转告的话，别让它在会话里反复撞门。
  const DISABLE_PLUGIN_HINT =
    "（请转告用户：到 GUI 的插件页停用「记忆系统」插件，会话重载后其余工具即可恢复；数据修好后再启用。）";

  function requireLoaded() {
    load();
    if (!loaded) {
      if (loadError === "GRAPH_MISSING") {
        const dirExists = existsSync(dirname(graphPath));
        throw new Error(
          `记忆图文件不存在：${graphPath}。` +
            (dirExists
              ? "数据目录在、图不在——先找回被移走/改名的 graph.json（或它的 .bak），不要让它分成两份。"
              : "数据目录也不存在——若是全新安装，先建目录与空图（手册 §0）。") +
            `本次操作已停止；文件恢复后自动重试。${DISABLE_PLUGIN_HINT}`,
        );
      }
      // 2026-12-11（C8）：版本不认识与文件损坏必须分开说——前者的动作是升级/回退，后者是修文件。
      if (loadError === "GRAPH_VERSION_UNSUPPORTED") {
        throw new Error(
          "记忆图不可用（graph.json 的版本比本版新：GRAPH_VERSION_UNSUPPORTED）。本次操作已停止：" +
            "这是较新格式的数据，旧插件按旧结构读写会丢数据——请升级插件，或回退数据；不要用 .bak 覆盖主图。" +
            DISABLE_PLUGIN_HINT,
        );
      }
      throw new Error(
        `记忆图不可用（graph.json 读取失败：${loadError || "未知错误"}）。本次操作已停止：` +
          "读不到时内存图是空的，继续写会把旧图整个盖掉。稍后重试即可；持续出现按手册 §5 查文件占用或权限。" +
          DISABLE_PLUGIN_HINT,
      );
    }
  }

  function notify(op) {
    // 上一次回调失败不常驻：本次通知成功就说明回调链恢复了。
    notifyError = "";
    notifying = true;
    try {
      for (const fn of [...subscribers]) {
        try {
          fn(op);
        } catch (error) {
          notifyError = String(error?.message ?? error);
        }
      }
    } finally {
      notifying = false;
    }
  }

  function dropKeyPointer(node) {
    const index = keyIndex(node.scope, node.key);
    if (index !== "" && byKey.get(index) === node.id) byKey.delete(index);
  }

  /** 把一次结构操作应用到内存。op 是内部动词，不落盘；落盘由 append 统一做。 */
  function applyOperation(raw) {
    const op = { ...raw };
    if (op.t === "write") {
      const node = normalizeNode(op.node);
      if (node === undefined || typeof node.id !== "string" || node.id.length === 0) {
        throw new Error("write 操作缺少合法的 node.id");
      }
      // EN-24（2026-12-12）：区定义只能走 areaDef——write 携带 kind=area 会绕过去重/复活语义、
      // recallable 契约与区表缓存的失效订阅（同名双 active、第二条 recallable 静默无视）。
      if (isAreaNode(node)) {
        throw new Error(
          `write 不能写区定义节点（kind=${AREA_KIND}，key=${JSON.stringify(node.key)}）：区定义只走 areaDef / memory_area。`,
        );
      }
      if (!isStatus(node.status)) {
        // 写路径必须拒：非法 status 被「收留」成 active，等于把一条写坏的记录变成活块（2026-12-02）。
        throw new Error(`write 的 status 非法：${JSON.stringify(node.status)}（只能 active | superseded | archived）`);
      }
      // 2026-12-12（A4）：非 active 节点不得走 write——它带着 replaces 会把目标翻成 superseded，
      // 而 successionProblems 只报「replaces 指向仍 active」，op 自己抹掉了检查器的证据：
      // key 静默消失、无继任。归档/取代只能走 status 或 memory_test。
      if (node.status !== ACTIVE) {
        throw new Error(
          `write 只能写 active 节点：收到 status=${JSON.stringify(node.status)}。要归档走 status，要检验走 memory_test。`,
        );
      }
      // 这一次写进来的节点必须自身合法（盘上旧坏节点不连坐，否则一条坏记录锁死所有写）。
      const nodeProblems = validateNode(node, "write");
      if (nodeProblems.length > 0) {
        throw new Error(`拒绝写入：${nodeProblems.join("；")}`);
      }
      const previous = nodes.get(node.id);
      if (previous !== undefined) dropKeyPointer(previous);
      // 取代关系跟同一次操作走：先把旧版本标死，再把 byKey 指向新版本。
      if (typeof node.replaces === "string") {
        const target = nodes.get(node.replaces);
        if (target !== undefined && target.status === ACTIVE) {
          target.status = SUPERSEDED;
          dropKeyPointer(target);
        }
      }
      nodes.set(node.id, node);
      if (node.status === ACTIVE && !isAreaNode(node)) {
        const index = keyIndex(node.scope, node.key);
        if (index !== "") {
          const holder = nodes.get(byKey.get(index));
          // 不变量：同一 key 只能有一个 active 节点。工具路径有 intake 前置查重，但 migrate / CLI
          // 可以直接发 write——在器官这里拒绝，否则 byKey 静默指向后一条，旧条目变成「活着但没索引」。
          // 例外：本节点显式 replaces 这个 holder 时放行——那是合法的替换声明（标记没生效时由测试抓，
          // 不把「声明要取代」误判成重复写）。
          if (holder !== undefined && holder.id !== node.id && holder.status === ACTIVE && node.replaces !== holder.id) {
            throw new Error(
              `key 冲突：${index} 已有 active 节点 ${holder.id}；要替换它请走 supersedes，或先改掉另一条`,
            );
          }
          byKey.set(index, node.id);
        }
      }
      return op;
    }
    if (op.t === "status") {
      const node = nodes.get(String(op.id ?? ""));
      if (node === undefined) throw new Error(`status 指向不存在的节点：${String(op.id)}`);
      // 2026-12-12（A1）：status 不能改区定义节点——工具层 memory_restore 有同一条闸，器官侧门
      // 原先没有：区表缓存只订 areaDef/areaUndef，直接改区节点状态不会失效缓存，也绕过 areaUndef
      // 的「没有这个区」话术与 areaDef 的复活语义。区定义只走 areaDef / memory_area。
      if (isAreaNode(node)) {
        throw new Error(
          `status 不能改区定义节点（kind=${AREA_KIND}，key=${JSON.stringify(node.key)}）：区定义只走 areaDef / memory_area。`,
        );
      }
      if (!isStatus(op.status)) {
        throw new Error(`status 只能是 active | superseded | archived，收到 ${JSON.stringify(op.status)}`);
      }
      // 2026-12-07：转移表在改状态之前判——非法转移不能先 dropKeyPointer 再抛。
      if (op.status !== node.status && !canTransition(node.status, op.status)) {
        throw new Error(
          `非法状态转移：${node.status} → ${op.status}（${node.id}）。被取代的不能还原，只能归档；要改内容就写新版本。`,
        );
      }
      dropKeyPointer(node);
      node.status = op.status;
      if (node.status === ACTIVE) {
        const index = keyIndex(node.scope, node.key);
        if (index !== "") {
          const holder = nodes.get(byKey.get(index));
          // 不变量：同一 key 只能有一个 active 节点。工具路径有前置查重，但 CLI / 迁移
          // 可以直接发 status——在器官这里拒绝，否则会留下「活着但没索引」的节点。
          if (holder !== undefined && holder.id !== node.id && holder.status === ACTIVE) {
            throw new Error(
              `key 冲突：${index} 已有 active 节点 ${holder.id}；要恢复 ${node.id}，先把另一条改掉`,
            );
          }
          byKey.set(index, node.id);
        }
      }
      return op;
    }
    if (op.t === "area") {
      const node = nodes.get(String(op.id ?? ""));
      if (node === undefined) throw new Error(`area 指向不存在的节点：${String(op.id)}`);
      // EN-20（2026-12-11）：非数组不再静默当 []——工具层同形输入是硬拒，器官层静默清空成员
      // 等于把「传错类型」改写成「摘成未分区」。
      if (!Array.isArray(op.area)) {
        throw new Error(`area 的 area 必须是字符串数组；收到 ${JSON.stringify(op.area)}。`);
      }
      // 2026-12-10（EN-7）：器官是 migrate / CLI 的侧门，区名在这里再 `map(String)` 原样落盘就绕过了
      // 品牌函数（控制字符/超长/全角拼法都会进图）。与工具同走 lib/field-rules.mjs 的 areaNameOf。
      const wanted = op.area.map((entry) => areaNameOf(entry, "area 的区名"));
      // EN-21（2026-12-11）：成员必须指向存在的区——悬空区名会让 recall.visible 按表过滤时
      // 把节点当「没有区」，节点从专项区静默翻回默认可见。集合就是器官自己握有的 active kind=area。
      const existingNames = new Set();
      for (const item of nodes.values()) {
        if (isAreaNode(item) && item.status === ACTIVE) existingNames.add(item.key);
      }
      const missing = wanted.filter((name) => !existingNames.has(name));
      if (missing.length > 0) {
        throw new Error(
          `未知的区：${missing.join("、")}。可用：${[...existingNames].join(" | ") || "（还没有区定义）"}。新写入请先在 memory_write 的 area 参数里给，或先 memory_area create。`,
        );
      }
      node.area = wanted;
      return op;
    }
    if (op.t === "retitle") {
      const node = nodes.get(String(op.id ?? ""));
      if (node === undefined) throw new Error(`retitle 指向不存在的节点：${String(op.id)}`);
      // EN-22（2026-12-11）：区节点的 key 就是区身份，必须走 areaDef（唯一通道），
      // 从 retitle 改会绕过区名的归一/存在性/复活语义。
      if (isAreaNode(node)) {
        throw new Error(`retitle 不能改区定义节点：${String(op.id)} 是区（kind=${AREA_KIND}），区改名走 areaDef / memory_area。`);
      }
      if (node.status !== ACTIVE) {
        throw new Error(`retitle 只作用于 active 节点：${String(op.id)} 当前是 ${node.status}`);
      }
      const key = String(op.key ?? "").trim();
      if (key.length === 0) throw new Error("retitle 缺少非空 key");
      // 形状判据调用 lib/model.mjs 的 assertKeyShape（intake.retitle 也调它）：
      // 原先这里只查 KEY_MAX，控制字符能一路落进 key（同一决定两处半份，EN-22）。
      assertKeyShape(key);
      const index = keyIndex(node.scope, key);
      if (index === "") throw new Error("retitle 的 key 不能只由空白或标点组成");
      const holder = nodes.get(byKey.get(index));
      if (holder !== undefined && holder.id !== node.id) {
        throw new Error(`retitle 撞上同 scope 的 active key：${holder.id}`);
      }
      dropKeyPointer(node);
      node.key = key;
      byKey.set(index, node.id);
      return op;
    }
    if (op.t === "areaDef") {
      // 区定义就是图上的一个节点（kind=area）：create/update 都落到这里，没有独立区表。
      // 区名归一只有一份（lib/area-table.mjs 的 checkAreaName）——写 areaDef 与写节点的 area 字段共用。
      const key = areaNameOf(op.id, "areaDef 的区名");
      if (typeof op.recallable !== "boolean") {
        throw new Error(`areaDef 的 recallable 必须是布尔：${JSON.stringify(op.recallable)}`);
      }
      // 2026-12-10（EN-7）：desc 也过品牌（长度/控制字符），不再 String() 后原样落盘。
      const desc = op.desc === undefined ? "" : areaDescOf(op.desc, "areaDef 的 desc");
      // EN-23（2026-12-11）：keywords 是自动分拣词，原先 `map(String)` 原样落图（类型/换行/超长都不查）。
      // 非数组硬拒（与 area 的 EN-20 同口径），逐项过「字符串 + 控制字符 + KEYWORD_MAX」。
      if (op.keywords !== undefined && !Array.isArray(op.keywords)) {
        throw new Error(`areaDef 的 keywords 必须是字符串数组；收到 ${JSON.stringify(op.keywords)}。`);
      }
      const keywords = (op.keywords ?? []).map((entry) => {
        if (typeof entry !== "string") {
          throw new Error(`areaDef 的 keywords 每项必须是字符串；收到 ${JSON.stringify(entry)}。`);
        }
        if (KEYWORD_CONTROL_RE.test(entry)) {
          throw new Error("areaDef 的 keywords 不能含控制字符（换行、制表符、NUL 之类）。");
        }
        const length = [...entry].length;
        if (length > KEYWORD_MAX) {
          throw new Error(`areaDef 的 keywords 单项不能超过 ${KEYWORD_MAX} 字；收到 ${length} 字。`);
        }
        return entry;
      });
      // 同名 active → 更新；只剩 archived（区被移除）→ 复活同一条，不另造一条同名节点。
      const all = [...nodes.values()].filter((node) => isAreaNode(node) && node.key === key);
      const existing = all.find((node) => node.status === ACTIVE) ?? all.find((node) => node.status === ARCHIVED);
      if (existing !== undefined) {
        existing.desc = desc;
        existing.recallable = op.recallable;
        existing.keywords = keywords;
        existing.status = ACTIVE;
        return op;
      }
      const ts = now();
      const node = areaNodeOf({
        id: `m_${randomUUID()}`,
        key,
        desc,
        recallable: op.recallable,
        keywords,
        ts,
      });
      const problems = validateNode(node, "areaDef");
      if (problems.length > 0) throw new Error(`拒绝写入区定义：${problems.join("；")}`);
      nodes.set(node.id, node);
      return op;
    }
    if (op.t === "areaUndef") {
      // 移除区＝把定义节点归档（不是删掉）：历史还在图里，重建同名区时复活它。
      const key = areaNameOf(op.id, "areaUndef 的区名");
      const existing = [...nodes.values()].find(
        (node) => isAreaNode(node) && node.key === key && node.status === ACTIVE,
      );
      if (existing === undefined) throw new Error(`没有这个区：${key}`);
      // 2026-12-12（A5）：级联属器官——直发 areaUndef 也要把成员归档/摘区（同一批、原子），
      // 否则成员挂着已删区的 id，recall.visible 把悬空区当「没有区」，成员静默翻回默认可见。
      const plan = planAreaRemoval({ areaId: key, nodes: nodes.values(), table: projectAreaTable(nodes.values()) });
      for (const cascade of plan.ops) applyOperation(cascade);
      existing.status = ARCHIVED;
      // 摘要在本分支内挂到 op 上：mutate 返回的就是传入的 op 对象（applyOperation 的 return 不参与
      // 汇总，见 mutate 的 for 循环）。工具层只发一个 op，靠这份摘要渲染 archived/detached 数字。
      Object.assign(raw, { archived: plan.archived, detached: plan.detached });
      return op;
    }
    if (op.t === "link" || op.t === "unlink") {
      const source = nodes.get(String(op.from ?? ""));
      if (source === undefined) throw new Error(`${op.t} 的来源节点不存在：${String(op.from)}`);
      const to = String(op.to ?? "");
      // 关系类型必须落在四种关系里：`supersedes` 只能由 write+replaces 产生，
      // 从 link 入口进来就是伪造取代链（2026-12-02）。
      const type = String(op.type ?? defaultLinkType());
      if (type === "supersedes") {
        throw new Error("supersedes 不能由 link 建：它只能通过 memory_write 的 supersedes/replaces 产生。");
      }
      if (!isLinkType(type)) {
        throw new Error(`${op.t} 的关系类型不在四种关系里：${JSON.stringify(op.type)}`);
      }
      // 2026-12-04（审计·批 3）：关系端点必须在**提交这一刻**是 active。域里查过一次，但撞 STALE
      // 后 mutate 会「重载 + 重放」，重放只走这里——别的会话在这期间把目标归档，就会落一条死边。
      // 判据与域共用 lib/links.mjs 的一份；被拒的是整批（mutate 是原子的），不留半批。
      if (op.t === "link") {
        const sourceProblem = linkEndpointProblem(source);
        if (sourceProblem !== null) {
          throw new Error(
            `link 的来源 ${String(op.from)} 此刻不可连（${sourceProblem}）：关系只接在活结论之间。这批没有落盘——可能另一个会话刚改了它，重跑一次。`,
          );
        }
        const targetProblem = linkEndpointProblem(nodes.get(to));
        if (targetProblem !== null) {
          throw new Error(
            `link 的目标 ${to} 此刻不可连（${targetProblem}）：关系只接在活结论之间。这批没有落盘——可能另一个会话刚改了它，重跑一次。`,
          );
        }
      }
      source.edges = Array.isArray(source.edges) ? source.edges : [];
      const at = source.edges.findIndex((edge) => edge?.to === to && edge?.type === type);
      if (op.t === "unlink") {
        if (at >= 0) source.edges.splice(at, 1);
        return op;
      }
      // 已有边 / 新边 × 带不带 note 的定夺只有一份（lib/links.mjs 的 planEdgeChange，A6）。
      const plan = planEdgeChange(at >= 0 ? source.edges[at] : undefined, op.note);
      if (isPlanKeep(plan.kind)) return op;
      if (isPlanUpdate(plan.kind)) {
        source.edges[at].note = plan.note;
        return op;
      }
      if (isPlanDrop(plan.kind)) {
        throw new Error(
          `link 新建边必须写 note：一句话说明凭什么连（证据、推理或出处）。这批没有落盘。`,
        );
      }
      source.edges.push({ to, type, note: plan.note });
      return op;
    }
    if (op.t === "test") {
      const node = nodes.get(String(op.id ?? ""));
      if (node === undefined) throw new Error(`test 指向不存在的节点：${String(op.id)}`);
      // 2026-12-12（A2）：与 domains/intake.mjs 的 test 守卫同口径——只接受 lesson。器官侧门原先
      // 没有这条：直发 {t:"test", id:<区节点>, verdict:"broken"} 会归档区定义且缓存不失效。
      if (node.kind !== "lesson") {
        throw new Error(`test 只接受 lesson：${String(op.id)} 的 kind 是 ${node.kind ?? "缺"}。`);
      }
      const verdict = String(op.verdict ?? "");
      if (!isVerdict(verdict)) {
        throw new Error(`verdict 只能是 held | broken | merged | retired，收到 ${JSON.stringify(op.verdict)}`);
      }
      node.tested = verdict === "held" || verdict === "broken";
      node.stats = coerceStats(node.stats, node.ts);
      node.stats.tests.push({ ts: op.ts ?? now(), verdict, note: String(op.note ?? "") });
      // broken / merged / retired 都退出召回：被推翻 / 重复 / 对象已不存在。区别只在语义与 note。
      if (verdict !== "held") {
        dropKeyPointer(node);
        node.status = ARCHIVED;
      }
      return op;
    }
    throw new Error(
      `未知的结构操作：${JSON.stringify(op.t)}。使用计数不是操作——用 bump(id, "cite"|"miss"|"touch")。`,
    );
  }

  /** 落盘失败或批量中途报错时，从磁盘恢复到最后一次成功提交的状态。 */
  function reloadFromDisk() {
    try {
      // 与 load 同一口径（2026-12-05，M-1）：解析与基准 sha 用同一份字节。
      const bytes = readBytes(graphPath);
      applySnapshot(parseGraph(decodeUtf8(bytes, graphPath)));
      loadedSha = bytesSha(bytes);
      countersDirty = false;
      for (const fn of [...reloadHooks]) {
        try {
          fn();
        } catch {
          // 缓存失效失败不影响重载本身。
        }
      }
    } catch (error) {
      loaded = false;
      // 2026-12-11（C8）：与 load() 同口径——版本不认识不是损坏，话术要指向「升级插件或回退数据」。
      loadError = error?.code === "GRAPH_VERSION_UNSUPPORTED" ? "GRAPH_VERSION_UNSUPPORTED" : "GRAPH_CORRUPT";
    }
  }

  /**
   * 批量结构操作：全部应用到内存后，只序列化、落盘一次；任一操作抛错则整批回滚。
   * 回滚不再序列化「改动前」快照——磁盘上本来就是上一次成功提交的状态，直接重读即可，
   * 省掉单次操作里那次额外的全量序列化。代价：回滚会丢掉尚未 flush 的计数（可接受）。
   *
   * 另一个进程写过（sha 变了）：这批操作是**声明式**的，可以重放——先重载到磁盘状态，
   * 再在它之上重做一次。绝不拿本进程的旧图覆盖别人（2026-12-01）。
   */
  function mutate(rawOps) {
    if (notifying) {
      throw new Error("store 通知期间不得再写入（回调只准失效，不许写）");
    }
    // A14（2026-12-12）：与 EN-20 同口径——非数组硬拒，别把「传错形状」改写成「空批成功」。
    if (!Array.isArray(rawOps)) {
      throw new Error(`mutate 需要 op 数组；收到 ${JSON.stringify(rawOps) ?? String(rawOps)}（${typeof rawOps}）。`);
    }
    const list = rawOps;
    if (list.length === 0) return Promise.resolve([]);
    const ops = list.map((raw) => ({ ...raw, ts: raw?.ts ?? now() }));
    function commit() {
      if (ensureOwnership()) {
        // 刚接管写权：上一个写者（死掉的那个）可能已经写过，本进程的内存图不能当基准。
        reloadFromDisk();
        requireLoaded();
      }
      for (const op of ops) applyOperation(op);
      writeGraphChecked();
      countersDirty = false;
      recoveredFromBak = false;
    }
    return (async () => {
      requireLoaded();
      try {
        commit();
      } catch (error) {
        reloadFromDisk();
        if (error?.code !== "STALE_FILE") throw error;
        // 重载成功才能重放；读不到就按原来的 fail-closed 报出去。
        requireLoaded();
        try {
          commit();
        } catch (retryError) {
          // 第二次又撞上（第三方还在写）：放弃，保留磁盘现状。
          reloadFromDisk();
          throw retryError;
        }
      }
      for (const op of ops) notify(op);
      return ops;
    })();
  }

  /** 单操作入口：结构写立即落盘。 */
  function append(raw) {
    return mutate([raw]).then((ops) => ops[0]);
  }

  /** 使用计数：只改内存。返回是否命中节点。 */
  function bump(id, field) {
    if (!COUNTERS.has(field)) throw new Error(`未知计数：${String(field)}`);
    const node = nodes.get(String(id ?? ""));
    if (node === undefined) return false;
    node.stats = coerceStats(node.stats, node.ts);
    node.stats[field] += 1;
    if (field === "cite") node.stats.lastCited = now();
    countersDirty = true;
    return true;
  }

  /** 回合结束时落一次计数（结构写已经各自落过盘）。 */
  async function flush() {
    requireLoaded();
    if (!countersDirty) return false;
    try {
      // 2026-12-05（M-3）：计数落盘也是整图重写，与结构写同一个窗口——必须过写权。
      if (ensureOwnership()) {
        // 刚接管：上一个写者可能刚写过，内存图不能当基准；重载会丢掉这次计数。
        // 预期行为（重载/死写者接手后的第一次落盘必撞上），不提示：计数是自评，丢一轮不改记忆内容。
        reloadFromDisk();
        countersDirty = false;
        return false;
      }
      persist();
      return true;
    } catch (error) {
      // 计数丢了无所谓，下一次结构写会带上；不能因此让回合失败。
      // 「别人改过」要顺手重载，否则下一次结构写还会拿旧基准再撞一次。
      // 2026-12-02：败者也要留痕——静默丢弃正是这次审计点名的那种病。
      // 2026-12-05（M-3）：「写权在别人手里」同样留痕，承诺不能两头空。
      if (error?.code === "STALE_FILE") {
        staleSkips += 1;
        reloadFromDisk();
      } else if (error?.code === "OWNER_BUSY") {
        counterSkips += 1;
      }
      return false;
    }
  }

  function healthLine() {
    load();
    const problems = [];
    const notices = [];
    if (!loaded) {
      if (loadError === "GRAPH_VERSION_UNSUPPORTED") {
        problems.push(
          "graph.json 的版本本版不认识（GRAPH_VERSION_UNSUPPORTED）——数据比插件新：升级插件，或回退数据；不要用 .bak 覆盖主图",
        );
      } else if (loadError === "GRAPH_MISSING") {
        problems.push("graph.json 不存在——文件可能被移走/改名；恢复前工具一律拒绝（不是空库）");
      } else {
        problems.push(`graph.json 读不到（${loadError || "未知错误"}）——本次结果是空的，下次调用会自动重试`);
      }
    }
    if (recoveredFromBak) {
      // 主文件已修好；但最后一次写确实丢了。报事实，不放进「自检异常」。
      notices.push("上次 graph.json 损坏，已从上一次 .bak 恢复：最后一次写入已丢失；主文件已修好。");
    }
    if (loaded) {
      // 2026-12-02：盘上不变量在加载时算一次。检查器不能只活在测试里——这里只报不拒（读路径宽容），
      // 写路径的严格化在 serializeGraph({strict:true})（migrate 与后续写入口）。
      const graphProblems = validateGraph({ version: 1, ...snapshot() });
      if (graphProblems.length > 0) {
        problems.push(`图不满足盘上不变量 ${graphProblems.length} 条：${graphProblems.slice(0, 2).join("；")}（判据在 lib/graph-check.mjs）`);
      }
      // 2026-12-02（N-4）：取代链的四种坏形状只在加载期报事实，不进 strict 序列化（那会挡住 migrate）。
      const succession = successionProblems({ version: 1, ...snapshot() });
      if (succession.length > 0) {
        problems.push(`取代链有 ${succession.length} 处不完整：${succession.slice(0, 2).join("；")}`);
      }
    }
    if (badNodes > 0) problems.push(`${badNodes} 个节点缺 id 或不是对象，已跳过`);
    if (badStatus > 0) problems.push(`${badStatus} 个节点 status 非法，已按 active 收留`);
    if (duplicateKeys > 0) {
      problems.push(
        `${duplicateKeys} 组同 key 多 active（后出现的占索引，先出现的仍可召回；写同 key 会被拒）——先删/归档多余的一条`,
      );
    }
    if (danglingEdges > 0) problems.push(`${danglingEdges} 条边指向不存在的节点`);
    if (duplicateIds > 0) {
      problems.push(`${duplicateIds} 个节点 id 在盘上出现多次（后出现的覆盖前者，下一次结构写会把首个副本删掉）——先备份再手改`);
    }
    if (danglingReplaces > 0) problems.push(`${danglingReplaces} 条 replaces 指向不存在的节点——被取代的标记可能已丢失`);
    // 2026-12-02（N-3）：结算撞上别人改图时计数被跳过（staleSkips 原先只写不读，等于没有痕迹）。
    if (staleSkips > 0) problems.push(`${staleSkips} 次计数结算因图被别人改过而跳过（重载后会重算；这里只报不改）`);
    // 2026-12-03（M-3）：结构写失败/丢失必留痕。
    if (lostWrites > 0) problems.push(`${lostWrites} 次结构写落盘后立刻被别的进程覆盖（毫秒竞态）——那几次写入可能已丢，重试一次`);
    // 2026-12-05（M-3）：计数写被写权挡下也要留痕，不能只写不读。
    if (counterSkips > 0) {
      problems.push(`${counterSkips} 次计数落盘被跳过（写权在别的会话）——那几次 cite/miss/touch 没有落盘`);
    }
    if (writeBackFailed) problems.push("从 .bak 恢复后写回主文件失败：主文件仍是坏副本，下一次结构写会以磁盘 sha 为基准再试，别在修好前手改");
    if (notifyError.length > 0) problems.push(`落盘通知回调失败（${notifyError}）`);
    let broken = 0;
    for (const node of nodes.values()) {
      if (
        typeof node.id !== "string" ||
        typeof node.key !== "string" ||
        typeof node.summary !== "string"
      ) {
        broken += 1;
      }
    }
    if (broken > 0) problems.push(`${broken} 个节点缺必填字段`);
    const lines = [];
    if (problems.length > 0) {
      lines.push(
        `⚠ 记忆库自检异常：${problems.join("；")}。`,
        "**不要绕开**：先读 `_AI协作区\\记忆系统\\手册.md`（症状表在 §5，修改规程在 §6，回滚在 §7），再动 `plugin\\organs\\ledger.mjs`；修完在 `_AI协作区\\记忆系统\\变更记录.md` 留一行（总则 §一）。",
        "在你修好之前，凡是被这个异常波及的检索结果都不可信。",
      );
    }
    for (const notice of notices) lines.push(notice);
    return lines.join("\n");
  }

  function serial(task) {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 订阅结构写成功（只在落盘后触发）。返回 unsubscribe；回调只许失效/重建。 */
  function onAppend(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  /** 重载（外部改动 / 回滚）后要作废的缓存：reload 不是 append，别让它漏掉（L-9）。 */
  const reloadHooks = new Set();
  function onReload(fn) {
    reloadHooks.add(fn);
    return () => reloadHooks.delete(fn);
  }

  function byKeyOf(scope, key) {
    const index = keyIndex(scope, key);
    if (index === "") return undefined;
    const id = byKey.get(index);
    return id === undefined ? undefined : nodes.get(id);
  }

  /**
   * 同 scope、同 key 的**活着的记忆**（2026-12-10 / M-12）。
   * 判据与 byKey 索引同源：排除区定义节点（区名与记忆标题是两套身份）、只认 status==="active"；
   * 归一走 keyIndex，不另写一份 normKey 比较。
   * 为什么收在这里：tools/area.mjs 的「还原时冲突」原先自抄一份全表扫描，且不排除 kind=area——
   * 建区（区名＝某块记忆的 key）后把那块记忆归档，memory_restore 会被区定义节点假冲突拦死。
   * 返回第一条命中的节点（同 key 双活是坏图，加载时已在 healthLine 报过）。
   */
  function activeClash(scope, key) {
    const index = keyIndex(scope, key);
    if (index === "") return undefined;
    for (const node of nodes.values()) {
      if (isAreaNode(node) || node.status !== ACTIVE) continue;
      if (keyIndex(node.scope, node.key) === index) return node;
    }
    return undefined;
  }

  function get(id) {
    return nodes.get(id);
  }

  /** 出边（带活性）：取代链不是关系，摘出去；活性只看另一端是否 active。 */
  function outLinks(node) {
    if (node === undefined) return [];
    return (Array.isArray(node.edges) ? node.edges : [])
      .filter((edge) => String(edge?.type ?? defaultLinkType()) !== "supersedes")
      .map((edge) => ({
        to: String(edge?.to ?? ""),
        toKey: String(get(String(edge?.to ?? ""))?.key ?? ""),
        type: String(edge?.type ?? defaultLinkType()),
        note: String(edge?.note ?? ""),
        dead: get(String(edge?.to ?? ""))?.status !== ACTIVE,
      }));
  }

  /** 入边：谁指向我。另一端必须还在召回池里才算活；被取代＝结论已不成立。 */
  function incoming(id) {
    const found = [];
    for (const node of nodes.values()) {
      for (const edge of Array.isArray(node.edges) ? node.edges : []) {
        if (edge?.to !== id) continue;
        const type = String(edge?.type ?? defaultLinkType());
        // 与 domains/relations.mjs:192 同一取舍：被取代节点不进召回池（recall.mjs:33 只放 active），
        // 入向取代链故意不在此暴露；要看继任用 memory_read 的 replacedBy。
        if (type === "supersedes") continue;
        found.push({
          from: String(node.id),
          key: String(node.key ?? ""),
          type,
          note: String(edge.note ?? ""),
          dead: node.status !== ACTIVE,
        });
      }
    }
    found.sort((a, b) => linkRank(a.type) - linkRank(b.type) || a.from.localeCompare(b.from));
    return found;
  }

  /** 取代链：它取代了谁、又被谁取代；两种取代方式（compact/keep）一起给出。 */
  function supersedesChain(node) {
    if (node === undefined) {
      return { supersedesTo: "", supersedesKind: "", replacedBy: "", replacedByKind: "" };
    }
    const edge = (Array.isArray(node.edges) ? node.edges : []).find(
      (e) => String(e?.type) === "supersedes",
    );
    const supersedesTo = typeof node.replaces === "string" ? node.replaces : edge?.to ?? "";
    const supersedesKind = String(edge?.kind ?? node.replacesKind ?? "");
    let replacedBy = "";
    let replacedByKind = "";
    for (const other of nodes.values()) {
      const own = (Array.isArray(other.edges) ? other.edges : []).find(
        (e) => String(e?.type) === "supersedes" && String(e?.to) === String(node.id),
      );
      if (own) {
        replacedBy = String(other.id);
        replacedByKind = String(own.kind ?? other.replacesKind ?? "");
        break;
      }
    }
    return { supersedesTo: String(supersedesTo ?? ""), supersedesKind, replacedBy, replacedByKind };
  }

  return {
    load,
    requireLoaded,
    serial,
    append,
    mutate,
    bump,
    flush,
    onAppend,
    onReload,
    get: (id) => nodes.get(id),
    live: (id) => nodes.get(id),
    has: (id) => nodes.has(id),
    healthLine,
    byKeyOf,
    activeClash,
    outLinks,
    incoming,
    chain: supersedesChain,
    values: () => nodes.values(),
    size: () => nodes.size,
    all: () => [...nodes.values()],
    get loadError() {
      return loadError;
    },
    get loaded() {
      return loaded;
    },
    get dirty() {
      return countersDirty;
    },
  };
}
