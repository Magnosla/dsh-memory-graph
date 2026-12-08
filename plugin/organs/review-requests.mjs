// 审阅请求器官：用户点一次「回顾」按钮 = 登记一条待处理请求；启动子代理即清账。
// 2026-11-25 从 lib 搬入（待办 19）：状态与写盘归器官，lib 只准读。
import { copyFileSync, existsSync } from "../lib/fs-kernel.mjs";
import { fileSha, writeTextAtomicChecked } from "../lib/atomic.mjs";
import { readText } from "../lib/text-io.mjs";
import { localStamp } from "../lib/stamp.mjs";

// 2026-12-05（低10）：请求有时效。放着不管的旧请求会永久占着「回顾」闸（write 一直被拒），
// 那是提醒，不是账——7 天前的请求在读取时就不算了。
const REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 严格解析：坏 JSON 要能被上层看见，所以这里不吞异常。 */
function parse(raw) {
  const data = JSON.parse(raw);
  return Array.isArray(data?.requests) ? data.requests : [];
}

export function createReviewRequests({ path, now = () => new Date().toISOString() }) {
  // 坏文件：门必须放行（否则连"清账"都写不进去，等于永久锁死），但必须留下可感知的信号。
  let broken = false;
  // 读那一刻盘上的 sha：save 是「读入的整份 + 本次改动」的整份重写，写前要能发现别人改过。
  let readSha = "absent";

  function read() {
    readSha = fileSha(path);
    let raw;
    try {
      raw = readText(path);
    } catch (error) {
      // 只有「文件不存在」是正常态；读不了（编码/权限/占用）必须留信号，
      // 否则坏文件会被当空、下一次 save 直接覆盖掉原文（2026-12-04）。
      broken = error?.code !== "ENOENT";
      return [];
    }
    try {
      const requests = parse(raw);
      broken = false;
      // 读时滤掉过期请求：pending() 与门都只看 live，过期那条不再挡写。
      const at = Date.parse(now());
      return requests.filter((item) => {
        const ts = Date.parse(String(item?.ts ?? ""));
        // 2026-12-08（H6）：ts 不可解析原先被当「永不过期」，一条坏请求能永久占住该会话的回顾闸。
        // 读不出时间就当过期——它已经挡不住下一次写，留着只会挡更久。
        return Number.isFinite(ts) && Number.isFinite(at) && at - ts <= REQUEST_TTL_MS;
      });
    } catch {
      broken = true;
      return [];
    }
  }

  function save(requests) {
    // 坏文件先留一份再覆盖：解析不了不等于没有内容，手修还要原文（2026-12-02）。
    // 留不下副本也照样放行——门不能锁死，状态行的 broken 仍会报。
    if (broken) {
      try {
        if (existsSync(path)) copyFileSync(path, `${path}.bad-${localStamp()}`);
      } catch {
        // 副本没留下就算了：主文件马上会被一份合法内容顶替。
      }
    }
    // 2026-12-05（低10）：走原子写（同目录临时文件 → .bak → rename），半截文件不再可能。
    // 2026-12-05 收口：整份重写走 checked——读入之后别人清过账/加过请求，不能拿旧内容覆盖。
    writeTextAtomicChecked(path, `${JSON.stringify({ requests }, null, 2)}\n`, readSha);
    broken = false; // 写一次就把坏文件修好
  }

  /** 该会话当前待处理的请求（一次只认最早一条：先点的先处理）。 */
  function pending(sessionId) {
    const id = String(sessionId ?? "");
    if (id === "") return undefined;
    return read().find((item) => String(item?.sessionId ?? "") === id);
  }

  function add(sessionId) {
    const id = String(sessionId ?? "").trim();
    if (id === "") throw new Error("登记回顾请求需要会话 id。");
    const requests = read();
    // 同一会话的多次点击合并成一条：点击是「我要回顾」，不是「N 件事」。
    // 否则一次 subagent_fork 会把多条一起清掉，后面的点击被静默吞掉（2026-11-22 核验发现）。
    const existing = requests.find((item) => String(item?.sessionId ?? "") === id);
    if (existing !== undefined) {
      existing.count = (Number(existing.count) || 1) + 1;
      existing.ts = now();
      save(requests);
      return existing;
    }
    const request = { id: `r_${Date.now().toString(36)}_${requests.length + 1}`, sessionId: id, count: 1, ts: now() };
    requests.push(request);
    save(requests);
    return request;
  }

  /** 启动子代理即算完成（用户 2026-11-22 定的判据）：清掉该会话的全部请求，返回清掉的条数。 */
  function clear(sessionId) {
    const id = String(sessionId ?? "").trim();
    if (id === "") return 0;
    const requests = read();
    const kept = requests.filter((item) => String(item?.sessionId ?? "") !== id);
    const removed = requests.length - kept.length;
    if (removed > 0) save(kept);
    return removed;
  }

  /** 状态行用：文件坏了要报，不能静默变成"没有请求"。 */
  function health() {
    return { broken };
  }

  return { read, pending, add, clear, health };
}
