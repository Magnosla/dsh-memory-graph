// 完备性账面（#11，2026-12-12 双射版）：运行期层「字符串集合常量」的 owner 登记。
//
// 双射面 FACTS：live（运行期层所有纯字符串数组/Set 集合常量，不论导出/长度）↔ declared（本表）。
//   - no-decl：live 有、本表无 → 新数组必须登记（哪怕登记成 local）；
//   - no-live：本表有、live 无 → 登记了不存在的符号；
//   - no-owner / why-copies-values：所有条目都查；
//   - literal-copy / no-consumer：只查非 local（local 是文件内部自用列表，没有跨文件消费者）。
// 声明面 DECLARED_SURFACE：immunity/tables 的声明数据（含 JSON），不进双射，只要求「表里登记 + 符号存在」。
// why 只说数量与用途，不枚举值（why-copies-values 自检管着）。
export const FACTS = [
  {
    id: "SKIP_DIRS__covers_gap_mjs",
    kind: "local",
    owner: "covers-gap.mjs::SKIP_DIRS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "FIELDS__diary_mjs",
    kind: "local",
    owner: "diary.mjs::FIELDS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "NORMAL_FIELDS__diary_mjs",
    kind: "local",
    owner: "diary.mjs::NORMAL_FIELDS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "inject__index_js",
    kind: "local",
    owner: "index.js::inject",
    why: "单文件内部使用（local）。",
  },
  {
    id: "IGNORED_DATA__lib_affected_mjs",
    kind: "local",
    owner: "lib/affected.mjs::IGNORED_DATA",
    why: "单文件内部使用（local）。",
  },
  {
    id: "RESERVED_DIRS__lib_backup_mjs",
    kind: "local",
    owner: "lib/backup.mjs::RESERVED_DIRS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "VOLATILE__lib_backup_mjs",
    kind: "local",
    owner: "lib/backup.mjs::VOLATILE",
    why: "单文件内部使用（local）。",
  },
  {
    id: "PKG_RUNTIME_FIELDS__lib_change_set_mjs",
    kind: "local",
    owner: "lib/change-set.mjs::PKG_RUNTIME_FIELDS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "TEST_TOOLS__lib_change_set_mjs",
    kind: "local",
    owner: "lib/change-set.mjs::TEST_TOOLS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "CODE_EXT__lib_code_freshness_mjs",
    kind: "local",
    owner: "lib/code-freshness.mjs::CODE_EXT",
    why: "单文件内部使用（local）。",
  },
  {
    id: "AUTHORITIES__lib_contracts_mjs",
    kind: "local",
    owner: "lib/contracts.mjs::AUTHORITIES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "KINDS__lib_contracts_mjs",
    kind: "local",
    owner: "lib/contracts.mjs::KINDS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "SHAPES__lib_contracts_mjs",
    kind: "local",
    owner: "lib/contracts.mjs::SHAPES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "CONTROL_WORDS__lib_decl_scan_mjs",
    kind: "local",
    owner: "lib/decl-scan.mjs::CONTROL_WORDS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "EMPTY_CARD_VALUES",
    kind: "值域",
    owner: "lib/decl-scan.mjs::EMPTY_CARD_VALUES",
    why: "卡片空值策略三个取值的唯一出处；identity-card 按它校验卡字段。",
  },
  {
    id: "FIELD_SHAPES",
    kind: "词表",
    owner: "lib/decl-scan.mjs::FIELD_SHAPES",
    why: "scanFieldGate 能推导出的字段形状词表的唯一出处；识别器与验证面都按它比对。",
  },
  {
    id: "TYPE_NAMES__lib_decl_scan_mjs",
    kind: "local",
    owner: "lib/decl-scan.mjs::TYPE_NAMES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "DOC_NAMES__lib_doc_refs_mjs",
    kind: "local",
    owner: "lib/doc-refs.mjs::DOC_NAMES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "EXTERNAL_DOC_NAMES__lib_doc_refs_mjs",
    kind: "local",
    owner: "lib/doc-refs.mjs::EXTERNAL_DOC_NAMES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "EXT_PREFIXES__lib_guard_path_mjs",
    kind: "local",
    owner: "lib/guard-path.mjs::EXT_PREFIXES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "RESERVED_NAMES__lib_import_graph_mjs",
    kind: "local",
    owner: "lib/import-graph.mjs::RESERVED_NAMES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "LIB_WRITERS__lib_layers_mjs",
    kind: "local",
    owner: "lib/layers.mjs::LIB_WRITERS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "LINK_TYPES",
    kind: "值域",
    owner: "lib/links.mjs::LINK_TYPES",
    why: "四种手动关系类型的唯一出处；对外只经 linkTypes()/isLinkType()，不导出裸表。",
  },
  {
    id: "PLAN_KINDS",
    kind: "值域",
    owner: "lib/links.mjs::PLAN_KINDS",
    why: "link 变更定夺四种结果的唯一出处；消费方用 isPlanKeep 等谓词，不自己抄结果名。",
  },
  {
    id: "NODE_PROGRAMS__lib_mutation_guard_mjs",
    kind: "local",
    owner: "lib/mutation-guard.mjs::NODE_PROGRAMS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "AREA_NODE_FIELDS",
    kind: "白名单",
    owner: "lib/node-fields.mjs::AREA_NODE_FIELDS",
    why: "区定义附加字段的闭合白名单：只许出现在区节点上，普通节点带了算未知。",
  },
  {
    id: "EDGE_FIELDS",
    kind: "白名单",
    owner: "lib/node-fields.mjs::EDGE_FIELDS",
    why: "每条边的字段闭合白名单（关系边与 supersedes 边各几个字段，见 owner）；graph-check 拒未知字段。",
  },
  {
    id: "NODE_FIELDS",
    kind: "白名单",
    owner: "lib/node-fields.mjs::NODE_FIELDS",
    why: "盘上节点可写字段的闭合白名单（graph-check 拒未知字段、写入口按它构造）；新增字段三处一起改。",
  },
  {
    id: "STATS_FIELDS",
    kind: "白名单",
    owner: "lib/node-fields.mjs::STATS_FIELDS",
    why: "stats 容器内部 5 个可写键的白名单；graph-check 拒未知键。",
  },
  {
    id: "TEST_RECORD_FIELDS",
    kind: "白名单",
    owner: "lib/node-fields.mjs::TEST_RECORD_FIELDS",
    why: "每条检验记录 3 个字段的白名单；graph-check 拒未知字段。",
  },
  {
    id: "NODE_KINDS__lib_node_tables_mjs",
    kind: "local",
    owner: "lib/node-tables.mjs::NODE_KINDS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "PROVENANCES",
    kind: "值域",
    owner: "lib/node-tables.mjs::PROVENANCES",
    why: "节点来源四个取值的唯一出处；缺省推断值由它派生。",
  },
  {
    id: "REVISIONS",
    kind: "值域",
    owner: "lib/node-tables.mjs::REVISIONS",
    why: "revision 两个取值的唯一出处（含缺省值的推导）；消费方用 isRevision()/isCompactRevision()。",
  },
  {
    id: "STATUSES__lib_node_tables_mjs",
    kind: "值域",
    owner: "lib/node-tables.mjs::STATUSES",
    why: "节点生命周期三态的唯一出处（含 ACTIVE/SUPERSEDED/ARCHIVED 具名常量与 canTransition）；2026-12-12 导出后由 local 改判值域。",
  },
  {
    id: "VERDICTS",
    kind: "值域",
    owner: "lib/node-tables.mjs::VERDICTS",
    why: "memory_test 四种结论的唯一出处；schema 与器官同引用。",
  },
  {
    id: "WRITE_ACTIONS__lib_plugin_manager_guard_mjs",
    kind: "local",
    owner: "lib/plugin-manager-guard.mjs::WRITE_ACTIONS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "KEYWORDS_BEFORE_REGEX__lib_policy_scan_mjs",
    kind: "local",
    owner: "lib/policy-scan.mjs::KEYWORDS_BEFORE_REGEX",
    why: "单文件内部使用（local）。",
  },
  {
    id: "NET_MODULES__lib_policy_scan_mjs",
    kind: "local",
    owner: "lib/policy-scan.mjs::NET_MODULES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "CHANNEL_BAD_REASONS__lib_ps_activate_mjs",
    kind: "local",
    owner: "lib/ps-activate.mjs::CHANNEL_BAD_REASONS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "MODE_ORDER__lib_ps_shell_mjs",
    kind: "local",
    owner: "lib/ps-shell.mjs::MODE_ORDER",
    why: "单文件内部使用（local）。",
  },
  {
    id: "FORCE_FLAGS__lib_pwsh_guard_mjs",
    kind: "local",
    owner: "lib/pwsh-guard.mjs::FORCE_FLAGS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "MUTATION_VERBS__lib_pwsh_guard_mjs",
    kind: "local",
    owner: "lib/pwsh-guard.mjs::MUTATION_VERBS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "RECURSIVE_FLAGS__lib_pwsh_guard_mjs",
    kind: "local",
    owner: "lib/pwsh-guard.mjs::RECURSIVE_FLAGS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "SHELL_PROGRAMS__lib_pwsh_guard_mjs",
    kind: "local",
    owner: "lib/pwsh-guard.mjs::SHELL_PROGRAMS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "SUBAGENT_TOOLS__lib_recall_gate_mjs",
    kind: "local",
    owner: "lib/recall-gate.mjs::SUBAGENT_TOOLS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "SET_FILES__lib_set_registry_mjs",
    kind: "local",
    owner: "lib/set-registry.mjs::SET_FILES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "SHELL_TOOLS__lib_shell_tools_mjs",
    kind: "local",
    owner: "lib/shell-tools.mjs::SHELL_TOOLS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "SUITE_NAMES",
    kind: "白名单",
    owner: "lib/suite-names.mjs::SUITE_NAMES",
    why: "套件名单的唯一出处：文档 auto:suites 与 tests/suite-list.mjs 都从这里取，新增/删除套件只改这一处。",
  },
  {
    id: "DOC_FILES__lib_switch_check_mjs",
    kind: "local",
    owner: "lib/switch-check.mjs::DOC_FILES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "NEGATION_CHARS__lib_turn_kind_mjs",
    kind: "local",
    owner: "lib/turn-kind.mjs::NEGATION_CHARS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "NEGATION_PREFIXES__lib_turn_kind_mjs",
    kind: "local",
    owner: "lib/turn-kind.mjs::NEGATION_PREFIXES",
    why: "单文件内部使用（local）。",
  },
  {
    id: "PROTOCOL_KIND_IDS",
    kind: "值域",
    owner: "lib/turn-kind.mjs::PROTOCOL_KIND_IDS",
    why: "协议分类 5 个 kind id 的唯一出处（KIND_TABLE_IDS 由它派生；train-turn-kind 的 CLASSES 引用它）。",
  },
  {
    id: "UPGRADE_CHECKS",
    kind: "白名单",
    owner: "lib/upgrade.mjs::UPGRADE_CHECKS",
    why: "升级检查清单的唯一出处；gate 的 --upgrade 按它跑。",
  },
  {
    id: "UPGRADE_LIVE",
    kind: "词表",
    owner: "lib/upgrade.mjs::UPGRADE_LIVE",
    why: "升级后「实跑一遍」的验证话术清单的唯一出处；gate 的升级检查打印它。",
  },
  {
    id: "NEVER_EDIT__lib_write_guard_mjs",
    kind: "local",
    owner: "lib/write-guard.mjs::NEVER_EDIT",
    why: "单文件内部使用（local）。",
  },
  {
    id: "DROP__migrate_mjs",
    kind: "local",
    owner: "migrate.mjs::DROP",
    why: "单文件内部使用（local）。",
  },
  {
    id: "COUNTERS__organs_ledger_mjs",
    kind: "local",
    owner: "organs/ledger.mjs::COUNTERS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "KNOWN_ARGS__release_mjs",
    kind: "local",
    owner: "release.mjs::KNOWN_ARGS",
    why: "单文件内部使用（local）。",
  },
  {
    id: "KNOWN_ARGS__sync_docs_mjs",
    kind: "local",
    owner: "sync-docs.mjs::KNOWN_ARGS",
    why: "单文件内部使用（local）。",
  },
];

// 声明面：immunity/tables 的声明数据（DECL_POINTS 等）与 JSON 锁表。不进双射，只查登记与符号存在。
export const DECLARED_SURFACE = [
  {
    id: "DECL_POINTS",
    owner: "immunity/tables/decl-points.mjs::DECL_POINTS",
    why: "声明接入点名单：验证面数据，不是运行期值域；gate 与 decl-engine 按它跑。",
  },
  {
    id: "SITES_LOCK",
    owner: "tests/sites-lock.json::sites",
    why: "站点锁的消费者名单：JSON 声明数据，由 sites 套件读文件对账。",
  },
  {
    id: "RENDER_VISIBLE",
    owner: "immunity/tables/render-table.mjs::RENDER_VISIBLE",
    why: "渲染卡表：验证面声明数据，补登/核对用，不是运行期值域。",
  },
  {
    id: "HOST_CONTRACTS",
    owner: "immunity/tables/host-contracts.mjs::HOST_CONTRACTS",
    why: "宿主接触面契约表：验证面声明数据，不是运行期值域。",
  },
  {
    id: "HOLES",
    owner: "immunity/tables/holes.mjs::HOLES",
    why: "孔卡表：验证面声明数据（入口/职责），不是运行期值域。",
  },
];

// 零消费豁免（≤2 条）：非 local 但只有验证面消费者（tests/）的事实。
export const ZERO_CONSUMER_EXEMPT = [
  {
    id: "FIELD_SHAPES",
    why: "词表只被验证面消费（tests/decl/identity-card.mjs 与 ops 套件按它推导形状），运行期不 import；消费者在 tests/。",
  },
  {
    id: "EMPTY_CARD_VALUES",
    why: "空值策略词表只被验证面消费（tests/decl/identity-card.mjs 按它校验卡字段），运行期不 import；消费者在 tests/。",
  },
];
