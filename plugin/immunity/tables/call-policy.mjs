// 调用策略表（2026-12-12，用户拍板粒度：只覆盖「能力边」——7 个 duty 的提供方）。
//
// 粒度：只登记能力提供方（ledger 读/写、usage 记账、ctx 宿主、process.env、config、渲染出口、事件）；
// 普通函数调用不入策略——否则只能照着扫描结果抄一遍，是伪对拍。
// 已知边界：DI 注入的边界点没有静态调用边（与事实链同一盲区）；宿主/全局调用（process.env、ctx.get）
// 若没有 import 边，本表只能登记「能被 import 到并被调用的」提供方。
// 另两条（2026-12-12 记录）：
//   ① allowedCallers 是按现状反推的——它的语义是「新增 caller 必须显式登记」，不是「设计上只允许这些」；
//      要当设计意图用，得逐条写清为什么，不能把表当理由。
//   ② 方法/成员调用（`ledger.mutate(...)`、`obj.get(...)`）不在本扫描面：扫描只认 import 符号的调用点，
//      所以「经注入对象的成员写入」在这里看不见，属已知盲区。
//
// 判据见 tests/call-policy-scan.mjs：① providers 的能力边必须被某条 allowedCallers 覆盖，否则 no-decl；
// ② 每条策略至少匹配一条实际边，否则 no-live；③ 同一实际边被两条策略同时匹配，ambiguous。
import { entryName } from "../../lib/paths.mjs";

export const CALL_POLICY = [
  {
    id: "ledger-io",
    capability: "ledger 读/写",
    providers: ["lib/graph-file.mjs::parseGraph", "lib/graph-file.mjs::serializeGraph"],
    allowedCallers: ["graph-report.mjs", "graph-stats.mjs", "organs/ledger.mjs", "migrate.mjs", "migrate-areas.mjs"],
    why: "节点表/图的读解析与写序列化只该经 graph-file；报告、统计、迁移、器官是既有消费者。",
  },
  {
    id: "usage-account",
    capability: "usage 记账",
    providers: ["organs/usage.mjs::createUsage", "lib/limits.mjs::evictOldest"],
    allowedCallers: [entryName(), "organs/turn-kind.mjs", "organs/usage.mjs"],
    why: "回合计数与配额淘汰只归 usage 器官；turn-kind 只借淘汰函数做自己的表。",
  },
  {
    id: "ctx-host",
    capability: "ctx 宿主",
    providers: [
      "lib/inject.mjs::protocolAuthority",
      "lib/inject.mjs::statusStepHealth",
      "lib/inject.mjs::composeMissing",
      "lib/inject.mjs::composeSources",
    ],
    allowedCallers: [entryName(), "organs/injection.mjs"],
    why: "宿主授权/健康行/注入合成只在组合根与注入器官消费，避免各自解释宿主形状。",
  },
  {
    id: "process-env",
    capability: "process.env",
    providers: ["lib/paths.mjs::entryPath"],
    allowedCallers: ["check-injection.mjs", "gate.mjs"],
    why: "环境与 profile 决定的入口/数据根路径只归 paths 解析；entryPath 是唯一入口，别处再拼即第二份。",
  },
  {
    id: "config",
    capability: "config",
    providers: ["lib/switch-check.mjs::checkSwitches"],
    allowedCallers: ["gate.mjs"],
    why: "配置/开关的校验唯一入口；gate 是唯一调用者。",
  },
  {
    id: "render-exit",
    capability: "渲染出口",
    providers: [
      "lib/format.mjs::flat",
      "lib/format.mjs::hiddenHintOf",
      "lib/status-text.mjs::formatStatus",
    ],
    allowedCallers: [
      "diary.mjs",
      entryName(),
      "lib/format.mjs",
      "lib/inject.mjs",
      "lib/post-execute-rewrite.mjs",
      "lib/status-text.mjs",
      "tools/area.mjs",
      "tools/ps.mjs",
      "tools/read.mjs",
      "tools/relations.mjs",
      "tools/test.mjs",
      "tools/write.mjs",
      "wire/host-edge.mjs",
      "domains/recall.mjs",
    ],
    why: "进入模型/健康行的文本必须先过 flat 一族；消费点就是渲染出口。",
  },
  {
    id: "event-handler",
    capability: "事件",
    providers: ["lib/post-execute-rewrite.mjs::rewriteDecisionContent", "lib/post-execute.mjs::pwshPostExecute"],
    allowedCallers: [entryName()],
    why: "post-execute 事件的内容改写与 shell 结算只由组合根接线调用。",
  },
];
