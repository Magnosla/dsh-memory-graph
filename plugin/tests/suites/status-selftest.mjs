// 状态行：把快照拼成一句话的分支组合。纯函数，不建 root、不起 harness。
//
// 拥有：本套件的断言——健康项何时出现、四种会话分支、标点规则。
// 不拥有：取数与器官状态（见 index.js 的 statsLine）、其它套件的断言。
// 依赖：../harness.mjs（check/runEach）+ ../../lib/status-text.mjs
// covers: lib/status-text.mjs

import { check, runEach } from "../harness.mjs";
import { formatStatus, patchWarnOf } from "../../lib/status-text.mjs";

const base = {
  nodeCount: 0,
  areaCount: 0,
  areaWarn: "",
  loadError: "",
  loose: 0,
  dangling: 0,
  diaryError: "",
  diaryBad: 0,
  usage: null,
  continuation: false,
  docWarn: "",
  patchWarn: "",
  reloadWarn: "",
  smoke: null,
};

function render(over) {
  return formatStatus({ ...base, ...over });
}

async function testHealthyIsSilent() {
  // 2026-11-21 起：健康项正常时不出现；正常且无会话时整行省略。
  check("空库健康：整行省略", render({}) === "", render({}));
  check(
    "有节点/区数也省略（正常不占位）",
    render({ nodeCount: 5, areaCount: 8 }) === "",
    render({ nodeCount: 5, areaCount: 8 }),
  );
  check(
    "冒烟通过不出现",
    !render({ smoke: { status: "ok", text: "冒烟：通过" } }).includes("冒烟"),
    render({ smoke: { status: "ok", text: "冒烟：通过" } }),
  );
  // 2026-12-07：上次重载失败是跨会话提醒——进健康行，直到下一次成功重载清掉标记。
  check(
    "上次重载失败进健康行",
    render({ reloadWarn: "，【上次重载未激活（19:01:49，gate）：看 hmr-events.jsonl 与宿主 console】" }).includes(
      "上次重载未激活",
    ),
    render({ reloadWarn: "，【上次重载未激活（19:01:49，gate）：看 hmr-events.jsonl 与宿主 console】" }),
  );
  check(
    "冒烟失败才出现",
    render({ smoke: { status: "failed", text: "冒烟：失败（key=k 未命中）" } }).includes("冒烟：失败"),
    render({ smoke: { status: "failed", text: "冒烟：失败（key=k 未命中）" } }),
  );
  // 2026-12-12（B 类第 2 件）：失败判据是 status，不是文案——文案里没有「失败」两字也必须出现。
  const noWordSmoke = render({ smoke: { status: "failed", text: "冒烟：key=k 未命中" } });
  check("冒烟失败只看 status，不靠文案", noWordSmoke.includes("冒烟：key=k 未命中"), noWordSmoke);
  check("没跑冒烟就不出现这个词", !render({}).includes("冒烟"), render({}));
}

async function testAnomaliesShowOneLine() {
  check(
    "图不存在：带节点数与告警",
    render({ loadError: "GRAPH_MISSING" }) ===
      "记忆图：库内 0 个节点，【记忆图文件不存在：写操作已停止，先找回 graph.json】。",
    render({ loadError: "GRAPH_MISSING" }),
  );
  check(
    "图其它读错误",
    render({ loadError: "EACCES" }) === "记忆图：库内 0 个节点，【记忆图读不到：EACCES，稍后自动重试】。",
    render({ loadError: "EACCES" }),
  );
  // A12（2026-12-12）：loadError 是宿主错误串，可能含换行——裸插值会伪造健康行。
  const multilineLoad = render({ loadError: "EACCES\n伪造：状态行" });
  check(
    "A12：loadError 含换行时健康行仍是一行",
    !multilineLoad.includes("\n伪造") && multilineLoad.includes("EACCES 伪造：状态行"),
    multilineLoad,
  );
  // 未分区条数 2026-11-15 移出状态行：传进来也不显示。
  check(
    "悬空区与日记坏行；未分区不显示",
    render({ nodeCount: 5, loose: 4, dangling: 2, diaryBad: 3 }) ===
      "记忆图：库内 5 个节点，悬空区 2 条，日记索引 3 行坏行（写操作会被拒）。",
    render({ nodeCount: 5, loose: 4, dangling: 2, diaryBad: 3 }),
  );
  check(
    "日记读失败压过坏行",
    render({ diaryError: "EACCES", diaryBad: 3 }) ===
      "记忆图：库内 0 个节点，日记索引读不到（EACCES；写操作会被拒）。",
    render({ diaryError: "EACCES", diaryBad: 3 }),
  );
  check(
    "宿主未注入投影服务时报一句",
    render({ projectionsMissing: true }) === "记忆图：库内 0 个节点，宿主未注入投影服务，徽标不可用。",
    render({ projectionsMissing: true }),
  );
}

async function testWithSession() {
  check(
    "未检索；有会话也不报未分区",
    render({ nodeCount: 10, areaCount: 2, loose: 4, usage: { hasTurn: false, recalled: 0, session: 2 } }) ===
      "本次运行已落盘 2 条；本轮未检索。",
    render({ nodeCount: 10, areaCount: 2, loose: 4, usage: { hasTurn: false, recalled: 0, session: 2 } }),
  );
  check(
    "有召回",
    render({ usage: { hasTurn: true, recalled: 5, session: 1 } }) ===
      "本次运行已落盘 1 条；本轮召回 5 条 / 引用 0 条。",
    render({ usage: { hasTurn: true, recalled: 5, session: 1 } }),
  );
  check(
    "有召回未引用：句尾提示 n-m",
    render({ usage: { hasTurn: true, recalled: 5, session: 1, pendingCount: 1 } }) ===
      "本次运行已落盘 1 条；本轮召回 5 条 / 引用 0 条，1 次检索未引用。",
    render({ usage: { hasTurn: true, recalled: 5, session: 1, pendingCount: 1 } }),
  );
  check(
    "已申报：不再提示",
    render({ usage: { hasTurn: true, recalled: 5, session: 1, pendingCount: 0 } }) ===
      "本次运行已落盘 1 条；本轮召回 5 条 / 引用 0 条。",
    render({ usage: { hasTurn: true, recalled: 5, session: 1, pendingCount: 0 } }),
  );
  // 2026-12-07：继续型不再免报——类型不重判，但召回门照拦，文案与门同口径。
  check(
    "续做仍报未检索（与召回门同口径）",
    render({ usage: { hasTurn: false, recalled: 0, session: 0 }, continuation: true }) ===
      "本次运行已落盘 0 条；本轮未检索。",
    render({ usage: { hasTurn: false, recalled: 0, session: 0 }, continuation: true }),
  );
  // 异常与会话同时存在：健康行在前，可操作的那句在后。
  check(
    "异常 + 会话：两段都在",
    render({ loadError: "EACCES", usage: { hasTurn: false, recalled: 0, session: 0 } }) ===
      "记忆图：库内 0 个节点，【记忆图读不到：EACCES，稍后自动重试】。本次运行已落盘 0 条；本轮未检索。",
    render({ loadError: "EACCES", usage: { hasTurn: false, recalled: 0, session: 0 } }),
  );
}

async function testPunctuation() {
  const samples = [
    render({}),
    render({ nodeCount: 3, areaCount: 1, loose: 2, dangling: 1, diaryBad: 1 }),
    render({ usage: { hasTurn: true, recalled: 1, session: 1 } }),
    render({ loadError: "EACCES", diaryError: "ENOENT" }),
  ];
  check(
    "非空行都以句号结尾、不以标点开头",
    samples.every((s) => s === "" || (!/^[，。；]/.test(s) && s.endsWith("。"))),
    samples.join(" | "),
  );
  check("不出现「；。」", samples.every((s) => !s.includes("；。")), samples.join(" | "));
  check("不出现连续标点「，。」", samples.every((s) => !s.includes("，。")), samples.join(" | "));
}

async function testPatchWarn() {
  // 2026-12-06：profile patch 有两个来源；分叉必须进状态行，缺一侧不报。
  check("patch 来源一致不报", patchWarnOf("C:\\a\\p.yml", "c:\\a\\p.yml") === "", "");
  check("patch 缺一侧不报", patchWarnOf("", "C:\\a\\p.yml") === "" && patchWarnOf("C:\\a\\p.yml", "") === "", "");
  check(
    "patch 来源不一致要报",
    render({ patchWarn: patchWarnOf("C:\\a\\p.yml", "D:\\b\\p.yml") }).includes("profile patch 路径不一致"),
    render({ patchWarn: patchWarnOf("C:\\a\\p.yml", "D:\\b\\p.yml") }),
  );
  // 2026-12-10（P2）：两个来源出自不同 API（宿主给原生路径、CLI 自己 join），分隔符/盘符大小写
  // 可能不同；判据是 pathKey 归一，同一个文件不能报成分叉。
  check(
    "patch 来源写法不同（分隔符/盘符大小写）不算分叉",
    patchWarnOf("C:\\a\\p.yml", "c:/a/p.yml") === "" && patchWarnOf("C:/a/p.yml", "c:\\a\\p.yml") === "",
    "",
  );
}

export const covers = ["lib/status-text.mjs"];

// 2026-12-13（P4）：普遍块契约（单块包装）：断言集 = 原 run() 的全部断言。
async function prologue() {}

export const blocks = [
  {
    name: "default",
    asserts: [
      "空库健康：整行省略",
      "有节点/区数也省略（正常不占位）",
      "冒烟通过不出现",
      "上次重载失败进健康行",
      "冒烟失败才出现",
      "冒烟失败只看 status，不靠文案",
      "没跑冒烟就不出现这个词",
      "图不存在：带节点数与告警",
      "图其它读错误",
      "A12：loadError 含换行时健康行仍是一行",
      "悬空区与日记坏行；未分区不显示",
      "日记读失败压过坏行",
      "宿主未注入投影服务时报一句",
      "未检索；有会话也不报未分区",
      "有召回",
      "有召回未引用：句尾提示 n-m",
      "已申报：不再提示",
      "续做仍报未检索（与召回门同口径）",
      "异常 + 会话：两段都在",
      "非空行都以句号结尾、不以标点开头",
      "不出现「；。」",
      "不出现连续标点「，。」",
      "patch 来源一致不报",
      "patch 缺一侧不报",
      "patch 来源不一致要报",
      "patch 来源写法不同（分隔符/盘符大小写）不算分叉",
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
    ["testHealthyIsSilent", testHealthyIsSilent],
    ["testAnomaliesShowOneLine", testAnomaliesShowOneLine],
    ["testWithSession", testWithSession],
    ["testPunctuation", testPunctuation],
    ["testPatchWarn", testPatchWarn],
  ]);
}
