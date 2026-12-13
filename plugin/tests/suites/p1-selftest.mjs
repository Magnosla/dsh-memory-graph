// 2026-12-02 P1 批次新增判据的钉子：注入上限、grep 摘要格式哨兵、body 散文判定。
//
// 拥有：这三条判据本身——0/负上限是配置错误（不再兜成 4000 或原样透传）；宿主渲染格式认不出时
//       不摘要（不发「N 个文件、前 0 条」的假摘要）；以 [ 或 { 开头但解析不成 JSON 的散文放行。
// 不拥有：注入预算与截断（host-boundary / check-injection）、grep 阈值（grep-summary）、
//         memory_write 的完整写入路径（write）。
// 依赖：../harness.mjs（check/runEach）+ 三个模块。
// covers: lib/inject-read.mjs, organs/grep-summary.mjs, domains/intake.mjs

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { check, runEach } from "../harness.mjs";
import { DEFAULT_CAP, capOf } from "../../lib/inject-read.mjs";
import { createGrepSummary } from "../../organs/grep-summary.mjs";
import { createIntake } from "../../domains/intake.mjs";
import { createRetryGate } from "../../lib/retry-gate.mjs";
import { readChecked, textSha, writeTextAtomic, writeTextAtomicChecked } from "../../lib/atomic.mjs";
import { pathKey } from "../../lib/guard-path.mjs";
import { assertCanon, assertIn, assertShape } from "../../lib/validate.mjs";
import { importersOf, PRODUCTION_DIRS } from "../../lib/set-registry.mjs";
import { RUNTIME_DIRS } from "../../lib/tree.mjs";

function errorOf(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

async function errorOfAsync(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

/** 只够跑通 apply 的假下游：不落盘、不分拣；未实现的 ledger 方法一律返回 undefined。 */
function fakeIntake() {
  const base = { live: () => undefined, append: async () => {}, byKeyOf: () => undefined };
  const ledger = new Proxy(base, { get: (target, key) => (key in target ? target[key] : () => undefined) });
  const areas = {
    classifyDetailed: () => ({ areas: [], tie: [] }),
    table: () => ({ recallableIds: [] }),
  };
  return createIntake({ ledger, areas, now: () => "2026-12-02T10:00:00.000Z" });
}

async function testCapOf() {
  check("上限缺省是 DEFAULT_CAP", capOf({}) === DEFAULT_CAP && capOf(undefined) === DEFAULT_CAP);
  check("上限按 maxChars", capOf({ maxChars: 200 }) === 200);
  check("maxChars:0 是配置错误（不再兜成 4000）", errorOf(() => capOf({ maxChars: 0 })) !== null);
  check("负上限是配置错误（不再原样透传）", errorOf(() => capOf({ maxChars: -5 })) !== null);
}

async function testGrepSentinel() {
  // 溢出目录必须是临时目录：以前写死成相对名字 `unused-in-sentinel`，每跑一次就在插件树里留一个目录
  // （2026-12-02 发现 plugin/unused-in-sentinel/ 就是这么来的）。
  const dir = mkdtempSync(join(tmpdir(), "memory-grep-sentinel-"));
  try {
    const summary = createGrepSummary({ dir });
    // 认不出的格式：每行都被当成一个「文件」，命中 0 条——不能摘要成「N 个文件、前 0 条」。
    const unknown = "some/path/a.mjs\nsome/path/b.mjs\nsome/path/c.mjs\n";
    check("格式认不出时不摘要", summary.summarize(unknown) === null);
    // 认得的小结果本来就不摘要（阈值仍起作用）。
    const known = "Found 1 match\nsrc/a.mjs\nLine 3: const x = 1;\n";
    check("认得的小结果不摘要", summary.summarize(known) === null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testBodyGuard() {
  const intake = fakeIntake();
  const write = (body) => intake.apply({ kind: "fact", key: "k", summary: "s", body });
  check("以 [ 开头的散文放行", (await errorOfAsync(() => write("[2026-12-01] 读完《草窗》"))) === null);
  check("以 { 开头的散文放行", (await errorOfAsync(() => write("{注} 这是散文"))) === null);
  const json = await errorOfAsync(() => write('{"a": 1}'));
  check("真 JSON 对象仍拒", json !== null && String(json.message).includes("只写散文"));
  const array = await errorOfAsync(() => write("[1, 2]"));
  check("真 JSON 数组仍拒", array !== null && String(array.message).includes("只写散文"));
}

async function testRetryGate() {
  let clock = 1_000;
  const gate = createRetryGate({ now: () => clock });
  // 2026-12-08（G4，按 Astra 复核补「执行中」）：票有两个相位，验收就按这四步打。
  check("首次要确认", gate.confirmed("k") === false);
  clock += 1_000;
  check("原样重发获准", gate.confirmed("k") === true);
  check("结算前同键再来不放", gate.confirmed("k") === false);
  // 连发第二次才分得开「armed（一直不放）」与「票被删了（这次拒、下次就放）」——
  // 第一次拒两种状态长得一样，只测一次等于没测（M709 就是在这里被抓出来的）。
  check("结算前连发两次仍不放", gate.confirmed("k") === false);
  gate.settle("k", true);
  check("成功结算后再来按首次算", gate.confirmed("k") === false);
  clock += 1_000;
  check("再确认一次放行", gate.confirmed("k") === true);
  // 明确未执行/可重试的失败：退回 pending，原窗口内重发直接放行（不再重复告警）。
  gate.settle("k", false);
  check("可重试的失败：原窗口内重发直接放行", gate.confirmed("k") === true);
  gate.settle("k", true);
  clock += 6 * 60 * 1000;
  check("超窗重新确认", gate.confirmed("k") === false);
  check("不同键不共享窗口", gate.confirmed("other") === false);
}

async function testPathKey() {
  // 只在 Windows 上有意义：剥 `\\?\` 前缀 + 折大小写，让五道守卫认得出「同一份文件」。
  if (process.platform !== "win32") {
    check("pathKey 非 Windows 原样返回", pathKey("C:\\A\\B.md") === "C:\\A\\B.md");
    return;
  }
  check("pathKey 折大小写", pathKey("D:\\A\\B.MD") === "d:\\a\\b.md");
  check("pathKey 剥 \\\\?\\ 前缀", pathKey("\\\\?\\D:\\a\\B.md") === "d:\\a\\b.md");
  check("pathKey 剥 \\\\.\\ 前缀", pathKey("\\\\.\\D:\\a\\B.md") === "d:\\a\\b.md");
  check("pathKey 去尾点（a.md. 与 a.md 同判）", pathKey("D:\\a\\B.md.") === "d:\\a\\b.md");
  check("pathKey 保留 UNC 形态", pathKey("\\\\?\\UNC\\Srv\\Share\\x.md") === "\\\\srv\\share\\x.md");
}

async function testValidate() {
  check("assertIn 放行集合内", assertIn(["a", "b"], "a", "x") === "a");
  check("assertIn 拒绝集合外", errorOf(() => assertIn(["a", "b"], "c", "x")) !== null);
  check("assertIn 报可用值", String(errorOf(() => assertIn(["a", "b"], "c", "x"))?.message).includes("a、b"));
  check("assertCanon 放行规范形", assertCanon((v) => v.trim(), "a", "x") === "a");
  check("assertCanon 拒绝非规范形", errorOf(() => assertCanon((v) => v.trim(), " a ", "x")) !== null);
  const spec = { name: { type: "string", required: true }, n: { type: "integer", enum: [1, 2] } };
  check("assertShape 放行合法形状", assertShape(spec, { name: "a", n: 1 }, "x") !== undefined);
  check("assertShape 拒绝未知键", errorOf(() => assertShape(spec, { name: "a", oops: 1 }, "x")) !== null);
  check("assertShape 拒绝缺必填", errorOf(() => assertShape(spec, {}, "x")) !== null);
  check("assertShape 拒绝类型不符", errorOf(() => assertShape(spec, { name: 1 }, "x")) !== null);
  check("assertShape 拒绝枚举外", errorOf(() => assertShape(spec, { name: "a", n: 3 }, "x")) !== null);
}

async function testRegistryReaderScan() {
  // 同目录的 ./x.mjs 也必须算「读到了」——第一版只认 lib/ 前缀，漏了 graph-file 对 graph-check 的 import。
  const pluginDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const readers = importersOf(pluginDir, "lib/graph-check.mjs");
  check("同目录相对 import 也算读者", readers.includes("lib/graph-file.mjs"), readers.join("、"));
  check("读者清单不含测试", !readers.some((rel) => rel.startsWith("tests/")), readers.join("、"));
}

/**
 * 2026-12-08（2a-3，按 Astra 的验收句）：回滚必须拿「那次提交产出的凭据」，不是回滚前现读的。
 * 场景：写出 B → 另一写者改成 C → 仍用 B 的凭据回滚到 A。预期报冲突，盘上仍是 C。
 * 这条比「代码里搜不到裸 sha」更能证明修对了：它直接测旧内容不会盖掉别人的新内容。
 */
async function testRollbackConflict() {
  const dir = mkdtempSync(join(tmpdir(), "memory-rollback-"));
  const path = join(dir, "target.txt");
  try {
    writeTextAtomic(path, "A\n", { backup: false });
    const checkedA = readChecked(path);
    writeTextAtomicChecked(path, "B\n", checkedA.sha, { backup: false });
    const shaB = textSha("B\n");
    // 另一写者（别的会话/CLI）在提交之后改了目标。
    writeTextAtomic(path, "C\n", { backup: false });
    let conflict = null;
    try {
      writeTextAtomicChecked(path, "A\n", shaB, { backup: false });
    } catch (error) {
      conflict = error;
    }
    check(
      "回滚撞上别人改过：报冲突",
      conflict !== null && conflict.code === "STALE_FILE",
      String(conflict?.message ?? "没有报错"),
    );
    check("冲突时盘上仍是对方的版本", readFileSync(path, "utf8") === "C\n", readFileSync(path, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const covers = [
  "lib/inject-read.mjs",
  "organs/grep-summary.mjs",
  "domains/intake.mjs",
  "lib/retry-gate.mjs",
  "lib/guard-path.mjs",
  "lib/validate.mjs",
  "lib/set-registry.mjs",
  "lib/atomic.mjs",
  "lib/tree.mjs",
];


// 共享前置在模块级；prologue 只保持契约形状，不发断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "生产目录就是 layers.RUNTIME_DIRS（同一份，不是等值副本）",
      "上限缺省是 DEFAULT_CAP",
      "上限按 maxChars",
      "maxChars:0 是配置错误（不再兜成 4000）",
      "负上限是配置错误（不再原样透传）",
      "格式认不出时不摘要",
      "认得的小结果不摘要",
      "以 [ 开头的散文放行",
      "以 { 开头的散文放行",
      "真 JSON 对象仍拒",
      "真 JSON 数组仍拒",
      "首次要确认",
      "原样重发获准",
      "结算前同键再来不放",
      "结算前连发两次仍不放",
      "成功结算后再来按首次算",
      "再确认一次放行",
      "可重试的失败：原窗口内重发直接放行",
      "超窗重新确认",
      "不同键不共享窗口",
      "回滚撞上别人改过：报冲突",
      "冲突时盘上仍是对方的版本",
      "pathKey 折大小写",
      "pathKey 剥 \\\\?\\ 前缀",
      "pathKey 剥 \\\\.\\ 前缀",
      "pathKey 去尾点（a.md. 与 a.md 同判）",
      "pathKey 保留 UNC 形态",
      "assertIn 放行集合内",
      "assertIn 拒绝集合外",
      "assertIn 报可用值",
      "assertCanon 放行规范形",
      "assertCanon 拒绝非规范形",
      "assertShape 放行合法形状",
      "assertShape 拒绝未知键",
      "assertShape 拒绝缺必填",
      "assertShape 拒绝类型不符",
      "assertShape 拒绝枚举外",
      "同目录相对 import 也算读者",
      "读者清单不含测试",
    ],
    run: async () => {
      await prologue();
  // 2026-12-10（E-02 / 批 5.5）：目录清单只有一份——判断用**引用相等**，不是集合相等。
  // 红例：把 `lib/set-registry.mjs` 写成五项字面量数组（值相等、引用不同）→ 本条红；
  // 集合相等（.sort().join()）在等值副本下恒绿，属无效红例。
  check("生产目录就是 layers.RUNTIME_DIRS（同一份，不是等值副本）", PRODUCTION_DIRS === RUNTIME_DIRS);
  await runEach([
    ["testCapOf", testCapOf],
    ["testGrepSentinel", testGrepSentinel],
    ["testBodyGuard", testBodyGuard],
    ["testRetryGate", testRetryGate],
    ["testRollbackConflict", testRollbackConflict],
    ["testPathKey", testPathKey],
    ["testValidate", testValidate],
    ["testRegistryReaderScan", testRegistryReaderScan],
  ]);
    },
  },
];

export async function run() {
  await prologue();
  for (const block of blocks) await block.run();
}
