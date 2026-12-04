// 基线的来路（2026-11-22 用户定：不再靠人记得「先跑 gate」）。
//
// 为什么从这里拿：预检必须基于**本轮**的 selftest 输出；过期文件或空文件会让
// 「基线里没有的名字」被当成新断言，写出 723/150/0 这种假数字——数字错一次比跑不了麻烦得多。
//
// 只判定，不碰 fs、不碰子进程：读与跑都由调用方注入（tests/mutate-check.mjs 给真实现），
// 变异才钉得住（tests/ 下的代码不是变异目标）。
//
// 契约：chooseBaseline({ arg, readBaseline, runSelftest }) → { text, source } | { error }
//   arg            --baseline= 后面的路径；undefined / "" = 没传
//   readBaseline   (路径) → 文本；读不了返回 null（不存在、或不是 UTF-8）
//   runSelftest    () → 文本；跑不起来返回 null
// 判定：参数给的基线优先；读不到就自己跑一轮；给的或跑的**不是全绿**都不当基线。
export function chooseBaseline({ arg, readBaseline, runSelftest, busy = false }) {
  if (arg !== undefined && arg !== "") {
    const given = readBaseline(arg);
    if (given === null || given === undefined) {
      // 读不到不立刻失败：自己跑一轮。UTF-16 的基线也走这条（text-io 会先点名编码）。
    } else if (hasFailure(given)) {
      return { error: `复用的基线不是全绿（${arg}）：先修 selftest，再看变异。` };
    } else {
      return { text: given, source: "参数" };
    }
  }
  // 已经在 selftest 里跑：**不能**自己再跑一轮——selftest 里有套件会起 mutate-check 子进程，
  // 子进程再起 selftest 就是无限递归（2026-11-22 实测挂死，用户判为自指）。
  if (busy) {
    return {
      error:
        "缺 --baseline：预检必须基于本轮的 selftest 输出。" +
        "（这次是在 selftest 里跑 mutate-check，不能递归再跑一轮；用 node gate.mjs，或显式加 --baseline=…）",
    };
  }
  const fresh = runSelftest();
  if (fresh === null || fresh === undefined) {
    return { error: "没拿到本轮 selftest 输出：先看 node tests/verify.mjs 能不能跑通（exit 2 = 工具坏）。" };
  }
  if (hasFailure(fresh)) {
    return { error: "自动跑的那轮 selftest 不是全绿：先修 selftest，再看变异。" };
  }
  return { text: fresh, source: "自动" };
}

function hasFailure(text) {
  // 2026-12-04：套件崩溃只打 `CRASH`（失败明细在尾部「失败 N 项」），旧判据把它当全绿基线。
  return (
    /^\s*FAIL\s/m.test(text) ||
    /^\s*CRASH\s/m.test(text) ||
    /^通过 \d+ 项，失败 [1-9]\d* 项/m.test(text)
  );
}
