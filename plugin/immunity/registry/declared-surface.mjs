// L2 登记：声明面（2026-12-13 批7a 从 immunity/tables/facts.mjs 拆出；纯数据、零 import）。
// 这里只登记 L1 表/锁的 { id, owner, why }；L2 自己不是表，不进 tables-scan 的实况面。
// 读者：tests/facts-scan.mjs、tests/suites/policy-selftest.mjs、tests/tables-scan.mjs（经 caller 注入）。
export const DECLARED_SURFACE = [
  {
    id: "DECL_POINTS",
    owner: "immunity/tables/decl-points.mjs::DECL_POINTS",
    why: "声明接入点名单：验证面数据，不是运行期值域；gate 与 decl-engine 按它跑。",
  },
  {
    id: "SITES_LOCK",
    owner: "immunity/tables/locks/sites-lock.json::sites",
    why: "站点锁的消费者名单：JSON 声明数据，由 sites 套件读文件对账。",
  },
  {
    id: "HOST_CONTRACTS",
    owner: "immunity/tables/host-contracts.mjs::HOST_CONTRACTS",
    why: "宿主接触面契约表：验证面声明数据，不是运行期值域。",
  },
  {
    id: "HOLES",
    owner: "immunity/tables/boundary-points.mjs::HOLES",
    why: "职责声明表：验证面声明数据（入口/职责），不是运行期值域。",
  },
  {
    id: "ZERO_CONSUMER_EXEMPT",
    owner: "immunity/tables/facts.mjs::ZERO_CONSUMER_EXEMPT",
    why: "零消费豁免白名单（≤2 条，每条写理由）：豁免表自身也登记，避免成为第二份账。",
  },
  {
    id: "CALL_POLICY",
    owner: "immunity/tables/call-policy.mjs::CALL_POLICY",
    why: "调用策略表：能力边的声明数据，由 policy 套件对拍。",
  },
  {
    id: "CHAINS",
    owner: "immunity/tables/fact-chains.mjs::CHAINS",
    why: "事实链声明表：值域 7 + op 模板 + 字段事实；由 policy 套件对拍。",
  },
  {
    id: "CHAIN_FACTS",
    owner: "immunity/tables/fact-chains.mjs::CHAIN_FACTS",
    why: "字段级/op 模板事实登记表：factId=null 时链必须在这里登记。",
  },
  {
    id: "OPS",
    owner: "immunity/tables/op-table.mjs::OPS",
    why: "op 白名单：结构操作清单与字段义务，由 ops 套件对拍。",
  },
  {
    id: "RENDER_FILES",
    owner: "lib/render-face.mjs::RENDER_FILES",
    why: "渲染面分类表（2026-12-13 批6b 从 immunity/tables 搬到 lib，RENDER_VISIBLE/RENDER_EXCLUDED 合并成 class 字段）：每个运行期文件必须归类，由 render 套件对拍。",
  },
  {
    id: "RENDER_FIELDS",
    owner: "lib/render-face.mjs::RENDER_FIELDS",
    why: "渲染字段白名单：只登记会进模型文本的字段（批6b 随渲染面搬到 lib）。",
  },
  {
    id: "RENDER_OUTLET_OVERRIDES",
    owner: "lib/render-face.mjs::RENDER_OUTLET_OVERRIDES",
    why: "渲染出口例外表：默认按字面量判，只有例外在此覆盖（批6b 随渲染面搬到 lib）。",
  },
  {
    id: "TOOL_FACE",
    owner: "lib/tool-face.mjs::TOOL_FACE",
    why: "工具面声明表（未导出的常量，能力函数从它派生）：运行期声明面也登记。",
  },
  {
    id: "GUARD_FACE",
    owner: "lib/guard-face.mjs::GUARD_FACE",
    why: "守卫清单：名字/文件/工厂/依赖键的唯一出处。",
  },
  {
    id: "REWRITE_FACE",
    owner: "lib/rewrite-face.mjs::REWRITE_FACE",
    why: "改写面：可改写工具与摘要器的唯一出处。",
  },
  {
    id: "HOST_TOOL_FACE",
    owner: "immunity/tables/host-tool-face.mjs::HOST_TOOL_FACE",
    why: "宿主工具面：宿主工具名/参数/用在哪一个面的唯一出处。",
  },
  {
    id: "LAYERS",
    owner: "lib/tree.mjs::LAYERS",
    why: "层清单：目录/角色/import 白名单的唯一出处。",
  },
  {
    id: "LIB_WRITERS",
    owner: "immunity/layer-rules.mjs::LIB_WRITERS",
    why: "lib 写盘白名单（只列允许写盘的文件）：白名单自身也登记。",
  },
  {
    id: "LIB_WRITER_WHY",
    owner: "immunity/layer-rules.mjs::LIB_WRITER_WHY",
    why: "写盘冻结名单每条的理由表（豁免面里 LIB_WRITERS 的 why 数据源）：声明数据也登记。",
  },
  {
    id: "SUITE_NAMES",
    owner: "tests/suite-names.mjs::SUITE_NAMES",
    why: "套件名单的唯一出处：文档 auto:suites 与 tests/suite-list.mjs 都从这里取。",
  },
  {
    id: "SHELL_TOOLS",
    owner: "lib/shell-tools.mjs::SHELL_TOOLS",
    why: "shell 类工具名集合（未导出的常量，判据函数从它派生）。",
  },
  {
    id: "EXEMPTION_REGISTRY",
    owner: "tests/exemption-face.mjs::EXEMPTION_REGISTRY",
    why: "豁免面登记表（2026-12-13 批4）：每份豁免的索引（file/exportName|field/why/target/stale/checker）。它自己也是表，不许因放在 tests/ 就不被表扫描看见——实况面由 tests/tables-scan.mjs 的 tests/*-face.mjs 枚举。",
  },
  {
    id: "LOCK_IDENTITY_CARD",
    owner: "immunity/tables/locks/identity-card.lock.json::cards",
    why: "身份卡锁表（2026-12-13 批5 从 tests/decl 搬入）：人写的参数卡声明面，decl 套件读。",
  },
  {
    id: "LOCK_FAILURE_PATH",
    owner: "immunity/tables/locks/failure-path.lock.json::entries",
    why: "失败路径主锁表（2026-12-13 批5 搬入）：主文件与分片合并成声明面，decl 套件读。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_C21B_INJECT_READ",
    owner: "immunity/tables/locks/failure-path.d/c21b-inject-read.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_DIARY_CLI",
    owner: "immunity/tables/locks/failure-path.d/diary-cli.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_DOMAINS_TOOLS",
    owner: "immunity/tables/locks/failure-path.d/domains-tools.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_EMPTY_GATES",
    owner: "immunity/tables/locks/failure-path.d/empty-gates.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_LIB",
    owner: "immunity/tables/locks/failure-path.d/lib.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_ORGANS",
    owner: "immunity/tables/locks/failure-path.d/organs.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_RETURN_EMPTY",
    owner: "immunity/tables/locks/failure-path.d/return-empty.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_FAILURE_PATH_SHARD_SWALLOWED_CATCH",
    owner: "immunity/tables/locks/failure-path.d/swallowed-catch.json::entries",
    why: "失败路径分片（2026-12-13 批5 搬入）：与主表合并。",
  },
  {
    id: "LOCK_NORMALIZE",
    owner: "immunity/tables/locks/normalize-lock.json::sites",
    why: "归一授权表（2026-12-13 批5 搬入）：谁有权实现名字归一，policy 套件读。",
  },
  {
    id: "LOCK_CLAIMS",
    owner: "immunity/tables/locks/claims-lock.json::claims",
    why: "注释承诺锁表（2026-12-13 批5 搬入）：static-guards 三向对账。",
  },
  {
    id: "SPAWN_READ",
    owner: "immunity/tables/spawn-read.json::entries",
    why: "spawn/read 登记表（2026-12-13 批5 搬入）：covers-gap、spawn-read-scan、select-suites 读。",
  },
  {
    id: "MUTATIONS",
    owner: "immunity/tables/mutations.mjs::MUTATIONS",
    why: "变异表数据（2026-12-13 批5 从 tests/mutate-check.mjs 搬出）：gate 的 expect 核对、表差分、baseline 读这个文件。",
  },
];
