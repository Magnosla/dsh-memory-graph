// 事实链（2026-12-12，报告模式）：同一事实穿过哪些边界点、谁说了算、可达吗。
//
// 按去重结果建 **3 族 11 条**：
//   - 值域族 7：LINK_TYPES / REVISIONS / STATUSES / PLAN_KINDS / PROTOCOL_KIND_IDS / VERDICTS / PROVENANCES；
//   - op 模板 1（含 9 实例，instances 字段逐个填 tool/domain/owner）；
//   - 字段关系 3：link.note / supersedes / area。
// **不建**：`EMPTY_CARD_VALUES` 是验证面单点（只有 lib/decl-scan 的空值策略识别器，运行期无第二边界）；
// `tags` 只有 lib/model.mjs::normalizeNode 的加载期防御性归一，无写入口/无决策点（事实太散，owner 无法唯一）。
//
// 口径：
//   - points 按处理顺序列边界点；`at` 用 <file>::<symbol>（边界点加 #shape，如 ...#op-branch）。
//   - owner 恰一个且在 points 里 = 谁决定这个事实（可达 ≠ 归属：A 能调到 B，能力在 B 执行时 owner 是 B）。
//   - requires 是该事实所需能力（owner 若是边界点，其 duties 必须含它）；非边界点 owner 不查。
//   - 相邻两点判据见 tests/fact-chains-scan.mjs：跨文件 import/调用点（方向不限）或 **DI 组装边**；同文件必须有对 B 的调用点。
//
// 2026-12-12 严判据 + DI 边：**链序 = 事实的处理顺序（拒 → 归一 → 保证 → 持久化），不是调用方向**（实例：
// planEdgeChange → ledger link 分支实际是 ledger 调 planEdgeChange，正常反向）。DI 组装边来自 tests/di-edges-scan.mjs
// （只认组装处显式实参；ctx.get 仍是静态盲区）。B 是分支点时「调用点」只按函数名认；分支→分支要另定判据。
//
// factId：值域类事实必须引用 FACTS 的 id；字段级/模板事实用 factId: null，但必须登记到 CHAIN_FACTS，否则 unknown-fact。
export const CHAIN_FACTS = [
  { id: "link.note", why: "边的 note 是字段级事实（不是值域集合），FACTS 只登记运行期字符串集合，故走 CHAIN_FACTS。" },
  { id: "supersedes", why: "supersedes 是边类型 + 目标字段的字段级事实；FACTS 不登记关系边。" },
  { id: "area", why: "area 是节点字段（node-fields 的 NODE_FIELDS），非值域集合；两条写入口，owner 定持久化层。" },
  { id: "op-branch", why: "op 模板容器（9 实例）；实例 id 逐条登记，模板本身不参与 factId 对拍。" },
  { id: "op.write", why: "op 模板实例：write。" },
  { id: "op.test", why: "op 模板实例：test。" },
  { id: "op.link", why: "op 模板实例：link。" },
  { id: "op.unlink", why: "op 模板实例：unlink。" },
  { id: "op.status", why: "op 模板实例：status。" },
  { id: "op.area", why: "op 模板实例：area。" },
  { id: "op.retitle", why: "op 模板实例：retitle。" },
  { id: "op.areaDef", why: "op 模板实例：areaDef。" },
  { id: "op.areaUndef", why: "op 模板实例：areaUndef。" },
];

export const CHAINS = [
  {
    id: "link.note",
    fact: "link.note",
    factId: null,
    points: [
      { at: "domains/relations.mjs::link", role: "reject" },
      { at: "lib/links.mjs::planEdgeChange", role: "guarantee" },
      { at: "organs/ledger.mjs::applyOperation/link#op-branch", role: "persist" },
    ],
    owner: "organs/ledger.mjs::applyOperation/link#op-branch",
    requires: "write",
    why: "note 的语义只在一处决定：domains/relations.mjs::link 拒空串并 trim，lib/links.mjs::planEdgeChange 定夺 keep/update，ledger 的 link 分支把 plan.note 写进边。工具层只声明参数可选，不参与判定。",
  },
  {
    id: "REVISIONS",
    fact: "revision",
    factId: "REVISIONS",
    points: [
      { at: "tools/write.mjs::memory_write#tool-execute", role: "schema" },
      { at: "lib/node-tables.mjs::isRevision", role: "rule" },
      { at: "domains/intake.mjs::apply", role: "validate" },
    ],
    owner: "domains/intake.mjs::apply",
    why: "revision 的取值集合在 lib/node-tables.mjs；schema 的 enum 引用同一常量；domains/intake.mjs::apply 用 isRevision 校验并把 revisionKind 写进 supersedes 边（落盘由 ledger 做，DI 注入无静态边，故不进 points）。",
  },
  {
    id: "status",
    fact: "status",
    factId: "STATUSES__lib_node_tables_mjs",
    points: [
      { at: "lib/node-tables.mjs::canTransition", role: "rule" },
      { at: "organs/ledger.mjs::applyOperation/status#op-branch", role: "enforce" },
      { at: "organs/ledger.mjs::writeGraphChecked", role: "persist" },
    ],
    owner: "organs/ledger.mjs::applyOperation/status#op-branch",
    requires: "write",
    why: "三态转移白名单只在 lib/node-tables.mjs::canTransition；ledger 的 status 分支用它拒绝非法转移，并在同一文件内由 writeGraphChecked 落盘。工具层（memory_restore/set_area）只做前置闸，不决定转移合法性。",
  },
  {
    id: "LINK_TYPES",
    fact: "link.type",
    factId: "LINK_TYPES",
    points: [
      { at: "domains/relations.mjs::link", role: "reject" },
      { at: "lib/links.mjs::planEdgeChange", role: "guarantee" },
      { at: "organs/ledger.mjs::applyOperation/link#op-branch", role: "persist" },
    ],
    owner: "domains/relations.mjs::link",
    why: "手动关系类型的取值集合在 lib/links.mjs；domains/relations.mjs::link 用 isManualLinkType 拒绝非法类型，planEdgeChange 定夺变更，ledger 写边。工具 schema 只是同一集合的引用。",
  },
  {
    id: "PLAN_KINDS",
    fact: "plan.kind",
    factId: "PLAN_KINDS",
    points: [
      { at: "lib/links.mjs::planEdgeChange", role: "guarantee" },
      { at: "organs/ledger.mjs::applyOperation/link#op-branch", role: "persist" },
    ],
    owner: "lib/links.mjs::planEdgeChange",
    why: "link 变更的四种定夺（keep/update/create/drop）只在 planEdgeChange 决定；ledger 的 link 分支按其结果写边。2 点链（规则 → 落盘）。",
  },
  {
    id: "PROTOCOL_KIND_IDS",
    fact: "protocol.kind",
    factId: "PROTOCOL_KIND_IDS",
    points: [
      { at: "index.js::applyPlugin#event-handler", role: "capture" },
      { at: "organs/turn-kind.mjs::createTurnKind", role: "classify" },
      { at: "lib/turn-kind.mjs::classifyTurn", role: "rule" },
    ],
    owner: "lib/turn-kind.mjs::classifyTurn",
    why: "协议五类 id 只在 lib/turn-kind.mjs；organs/turn-kind 的 safeClassify 调 classifyTurn，index 的事件订阅把回合文本送进来。规则决定分类结果。",
  },
  {
    id: "VERDICTS",
    fact: "verdict",
    factId: "VERDICTS",
    points: [
      { at: "tools/test.mjs::memory_test#tool-execute", role: "tool" },
      { at: "domains/intake.mjs::test", role: "validate" },
      { at: "organs/ledger.mjs::applyOperation/test#op-branch", role: "persist" },
      { at: "organs/ledger.mjs::writeGraphChecked", role: "flush" },
    ],
    owner: "domains/intake.mjs::test",
    why: "memory_test 的四结论取值在 lib/node-tables.mjs；intake.test 校验 verdict 并构造 test op，ledger 的 test 分支写入测试记录。owner 在 intake（决定记录形态）。",
  },
  {
    id: "PROVENANCES",
    fact: "provenance",
    factId: "PROVENANCES",
    points: [
      { at: "tools/write.mjs::memory_write#tool-execute", role: "schema" },
      { at: "domains/intake.mjs::apply", role: "validate" },
      { at: "organs/ledger.mjs::applyOperation/write#op-branch", role: "persist" },
    ],
    owner: "domains/intake.mjs::apply",
    why: "来源四取值在 lib/node-tables.mjs；schema 的 enum 引用同一常量，intake.apply 校验并填缺省（DEFAULT_PROVENANCE），ledger 写节点。",
  },
  {
    id: "supersedes",
    fact: "supersedes",
    factId: null,
    points: [
      { at: "tools/write.mjs::memory_write#tool-execute", role: "tool" },
      { at: "domains/intake.mjs::apply", role: "validate" },
      { at: "organs/ledger.mjs::applyOperation/write#op-branch", role: "persist" },
      { at: "organs/ledger.mjs::writeGraphChecked", role: "flush" },
    ],
    owner: "domains/intake.mjs::apply",
    why: "supersedes 的目标与 kind（revisionKind）由 intake.apply 校验并写进 op/边；replaces 是同一事实的回指字段。ledger write 分支持久化。",
  },
  {
    id: "area",
    fact: "area",
    factId: null,
    points: [
      { at: "tools/area.mjs::memory_set_area#tool-execute", role: "tool" },
      { at: "organs/ledger.mjs::applyOperation/area#op-branch", role: "persist" },
      { at: "organs/ledger.mjs::writeGraphChecked", role: "flush" },
    ],
    owner: "organs/ledger.mjs::applyOperation/area#op-branch",
    requires: "write",
    why: "节点的 area 字段由 tool 发 op（set_area 直发；memory_area create 走 areaDef），最终形态由 ledger 的 area 分支写入；两条入口但写入决策点唯一。",
  },
  {
    id: "op-branch",
    fact: "op",
    factId: null,
    points: ["<tool>#tool-execute", "<domain>", "<owner>"],
    instances: [
      { name: "write", tool: "tools/write.mjs::memory_write", domain: "domains/intake.mjs::apply", owner: "organs/ledger.mjs::applyOperation/write#op-branch" },
      { name: "test", tool: "tools/test.mjs::memory_test", domain: "domains/intake.mjs::test", owner: "organs/ledger.mjs::applyOperation/test#op-branch" },
      { name: "link", tool: "tools/relations.mjs::memory_link", domain: "domains/relations.mjs::link", owner: "organs/ledger.mjs::applyOperation/link#op-branch" },
      { name: "unlink", tool: "tools/relations.mjs::memory_unlink", domain: "domains/relations.mjs::unlink", owner: "organs/ledger.mjs::applyOperation/unlink#op-branch" },
      { name: "status", tool: null, domain: "domains/intake.mjs::apply", owner: "organs/ledger.mjs::applyOperation/status#op-branch" },
      { name: "area", tool: "tools/area.mjs::memory_set_area", domain: null, owner: "organs/ledger.mjs::applyOperation/area#op-branch" },
      { name: "retitle", tool: "tools/area.mjs::memory_retitle", domain: "domains/intake.mjs::retitle", owner: "organs/ledger.mjs::applyOperation/retitle#op-branch" },
      { name: "areaDef", tool: "tools/area.mjs::memory_area", domain: null, owner: "organs/ledger.mjs::applyOperation/areaDef#op-branch" },
      { name: "areaUndef", tool: "tools/area.mjs::memory_area", domain: null, owner: "organs/ledger.mjs::applyOperation/areaUndef#op-branch" },
    ],
    owner: null,
    requires: "write",
    why: "9 个 op 同模板：入口（工具或 domain）→ ledger 的 <op> 分支（写）→ writeGraphChecked。实例的 tool/domain 可空（status 无工具；area/areaDef/areaUndef 由工具直发 ledger）。",
  },
];
