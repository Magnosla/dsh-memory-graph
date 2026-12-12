// 选择与拒绝：一次改动该跑多少变异、哪种情况必须停。纯函数，不碰 process。
//
// 判定原先在 tests/mutate-check.mjs 里（2026-11-22 搬走）：停在 tests 下的判定无法被变异覆盖，
// 于是「零选中被静默放过」这类错误会一直绿着。话术也在这里——CLI 只负责打印与退出码。
const TEST_ONLY_ACK = "批次只改了 tests/（没有代码目标）";
// 「表差分为 0」有两种来源，长得一样但差得远（2026-11-22 实测踩到）：
//   表真的没变；或快照是在改动之后拍的，差分根本看不见那些条目。
// 后者必须停——不然新加的变异会被「空选中已承认」静默吞掉。
const TABLE_NOT_JUDGEABLE =
  "!! 改了变异表，但快照里的表与当前一字不差：这是「算不出」，不是「没变」。\n" +
  "   快照很可能是在改动之后拍的（gate 开跑时拍备份），表差分看不见那些条目。\n" +
  "   换一个更旧的 --since=<批次>；确认这些条目无需重跑，再加 --allow-full=<一句话原因>。\n";

/**
 * 全量原因分两类（2026-12-02，T-1）：判据是「算不算得出影响面」，不是文案里有没有某个词。
 *   unknown  = 输入缺失导致选不出（快照不可用、测试图断链）→ 必须显式承认，否则停；
 *   computed = 算出来了、结果就是全部（代码闭包要求全量）→ 全量是结论，不需要人点头。
 * 读写两侧共用这一张表：改文案时两边一起变，不会再出现「正则匹配不到自己写的原因」。
 */
export const FULL = {
  snapshotRows: { kind: "unknown", text: "没有快照：取不到旧版本，无法做逐行差分" },
  snapshotTable: { kind: "unknown", text: "没有快照，无法做表差分" },
  testsUnmapped: { kind: "unknown", text: "测试脚本在套件图里不可达" },
  harnessChanged: { kind: "computed", text: "harness 变更（tests/selftest.mjs 聚合入口）：影响全部套件，按全量算" },
  codeClosure: { kind: "computed", text: "代码闭包要求全量" },
};

// 只按「unknown」那一档建集合：computed 的全量不拦人。
const UNJUDGEABLE = new Set(
  Object.values(FULL)
    .filter((entry) => entry.kind === "unknown")
    .map((entry) => entry.text),
);

export function isUnjudgeable(reason) {
  return UNJUDGEABLE.has(reason);
}

export function decide({
  changed = [],
  full = false,
  fullReasons = [],
  selectedCount = 0,
  allowFull = null,
  table = null,
  newFiles = [],
  removedFiles = [],
}) {
  const reasons = [...new Set(fullReasons)];
  const unjudgeable = reasons.filter(isUnjudgeable);
  // 「判不出影响」比警告更严重：必须显式承认，否则停；全量本身不是错，错在没人承认。
  if (full && unjudgeable.length > 0 && allowFull === null) {
    return {
      stop: true,
      code: 2,
      message:
        `!! 全量原因不可判定：${unjudgeable.join("；")}\n` +
        "   确认这是预期后重跑，并显式带上 --allow-full=<一句话原因>（会记进日志）；不确认就别放行。\n",
      acknowledged: "",
    };
  }
  // 0 条 = 这次改动没有任何变异在验证它。静默通过比跑全量糟（2026-11-22 真发生：gate 绿、0/306）。
  // 空串（`--allow-full=`）不算承认：打印理由就是记录，没理由等于没记录（2026-12-04）。
  if (selectedCount === 0 && allowFull !== null && allowFull.trim() !== "") {
    return { stop: false, code: 0, message: "", acknowledged: `空选中已承认：${allowFull}` };
  }
  // 改了变异表却一条都没选中：先分清「算不出」与「条目没变」。
  if (selectedCount === 0 && table?.touched === true && table.sameAsSnapshot === true) {
    return { stop: true, code: 2, message: TABLE_NOT_JUDGEABLE, acknowledged: "" };
  }
  // 表条目没变、文件却变了：多半是只动了运行器（tests/mutate-check.mjs 不在任何套件的闭包里，
  // 改它时一条变异都不会选中来验证它）。静默放行等于「整个副本池一条没跑」照样绿——2026-11-23
  // 实锤 v2.9.12 的 gate 就是 0/367 绿。只有全表会真正把这个运行器完整跑一遍；确认只动格式/注释
  // 才用 --allow-full 显式承认（上面的分支先处理它）。sameAsSnapshot 的条件留给上一条分支：
  // 两个判定分开，各自的变异才杀得掉自己的断言。
  if (selectedCount === 0 && table?.touched === true && table.diffCount === 0 && table.sameAsSnapshot !== true) {
    return {
      stop: true,
      code: 2,
      message:
        "!! 改了变异表文件，但表条目没变：很可能只动了运行器。\n" +
        "   tests/mutate-check.mjs 不在任何套件的闭包里——只改它时，没有任何变异能验证它。\n" +
        "   要么跑全表（至少让运行器完整跑一遍），要么 --allow-full=<一句话原因> 确认这轮只动格式/注释。\n",
      acknowledged: "",
    };
  }
  if (selectedCount === 0 && changed.length > 0 && changed.every((file) => file.startsWith("tests/"))) {
    return { stop: false, code: 0, message: "", acknowledged: `空选中已承认：${TEST_ONLY_ACK}` };
  }
  // 新增/删除文件没有变异条目：不是静默放过，而是点名承认（2026-12-02 用户定：打印理由就是记录）。
  // 只在「改动全是新增/删除」时生效——混合改动里还有真实代码被改却没被变异验证，那要停。
  // 变异不是入场券：新文件必须先进某套件的 covers 或 EXEMPT（covers-gap --strict 守），这里只报"没变异覆盖"。
  const spawnOnly = changed.length > 0 && newFiles.length + removedFiles.length === changed.length;
  if (selectedCount === 0 && spawnOnly) {
    const parts = [];
    if (newFiles.length > 0) parts.push(`新增 ${newFiles.join("、")}`);
    if (removedFiles.length > 0) parts.push(`删除 ${removedFiles.join("、")}`);
    return {
      stop: false,
      code: 0,
      message: "",
      acknowledged: `没有变异条目（它们还没有/不再有变异覆盖）：${parts.join("；")}`,
    };
  }
  if (selectedCount === 0) {
    return {
      stop: true,
      code: 2,
      message:
        "!! 一个变异都没选中：这次改动没有被任何变异验证。\n" +
        "   如果这是纯测试/文档改动、确认无需变异，加 --allow-full=<一句话原因> 显式放行。\n",
      acknowledged: "",
    };
  }
  // 选中了变异：全量若已有人承认，也把承认打出来（gate 日志靠这一行判断是不是全表）。
  return { stop: false, code: 0, message: "", acknowledged: full && allowFull !== null ? `全量已承认：${allowFull}` : "" };
}
