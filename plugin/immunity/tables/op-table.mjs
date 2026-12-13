// op 白名单：结构操作 t 的唯一清单（纯数据），每条写明它做什么、最小义务是什么。
// 每条的 fields 再声明这个分支体能碰到哪些 op.<字段>（闭合集合：分支体出现未声明字段 → ops 套件红）。
// 为什么单独成文件：器官的分支与测试的夹具各写一份，谁多一条、谁少一条没人对账——
// 表当锚点，ops 套件做静态对拍（表 ↔ 分支 ↔ 字段 ↔ 真实构造），改了任一侧都会红。
//
// fields.<字段>：
//   type   = 期望形状，取值必须 ∈ lib/decl-scan.mjs 导出的 FIELD_SHAPES（词表外 ops 套件红）。
//            string / string[] / number / uuid / boolean / node 由 scanFieldGate 推导后严格对拍；
//            coerce-string = 只归一、无类型闸的消费形态（String(...) / ?? now() / planEdgeChange(...)）——
//            实现把任意输入折成字符串，空值有消费语义，不要读成「有字符串闸」。
//   domain = 语义义务（一句话）；无机器闸的字段在这里写明「闸在哪」。
//   checks = 钉住这条义务的断言名（必须真实存在于 tests/，否则 ops 套件第三条 check 红）。
//   reportOnly = 当前没有独立具名断言时，写明为什么可以没有；空 checks 必须配 reportOnly（policy 套件钉住，不许静默空）。
export const OPS = [
  {
    t: "write",
    why: "写入或按 replaces 取代一个节点；义务：node 形状/status 合法，同 scope 同 key 只能一个 active（显式 replaces 原 holder 时例外）。",
    fields: {
      node: {
        type: "node",
        domain: "节点对象：形状/status 由 normalizeNode + validateNode 判；kind=area 一律拒收（区定义只走 areaDef）",
        checks: ["write 撞同 key active 被拒（byKey 仍指原节点）", "write 拒收 kind=area 节点（区定义只走 areaDef）"],
      },
    },
  },
  {
    t: "status",
    why: "改节点状态；义务：只能是 active | superseded | archived，且按转移表走——被取代的不能借它复活。",
    fields: {
      id: { type: "uuid", domain: "指向已存在的节点", checks: ["同 key 已有 active 时恢复被拒"] },
      status: { type: "string", domain: "三态转移表（active | superseded | archived）", checks: ["被取代的不能借 status 复活"] },
    },
  },
  {
    t: "area",
    why: "整组覆盖节点的区成员；义务：area 必须是字符串数组，每个区名都指向一份存在的 active 区定义。",
    fields: {
      id: { type: "uuid", domain: "指向已存在的节点", checks: [],
        reportOnly: "存在性由 uuid 字段闸与 area 分支器官校验间接覆盖，暂无独立具名断言" },
      area: {
        type: "string[]",
        domain: "区名数组：非数组硬拒（EN-20）；每项过 areaNameOf 品牌归一；成员必须指向存在的 active 区（EN-21）",
        checks: ["器官 area 非数组被拒（不再静默清空）", "器官 area 拒不存在的区名", "器官 area 存在性通过后仍按品牌归一落盘"],
      },
    },
  },
  {
    t: "retitle",
    why: "改 active 非区节点的 key；义务：key 过形状判据（控制字符/长度），不撞同 scope 的 active key。",
    fields: {
      id: { type: "uuid", domain: "active 的非区节点（kind=area 拒收，区改名走 areaDef）", checks: ["retitle 拒改区定义节点（区改名走 areaDef）"] },
      key: {
        type: "string",
        domain: "key 形状：assertKeyShape（控制字符/长度）+ 不撞同 scope active key",
        checks: ["retitle 拒控制字符 key", "retitle 的 key 超过 40 字被拒", "retitle 合法长度照常生效"],
      },
    },
  },
  {
    t: "areaDef",
    why: "建或更新一份区定义（kind=area 节点）；义务：区名归一、recallable 是布尔、desc/keywords 过品牌与限额，同名 archived 区复活而不另造。",
    fields: {
      id: { type: "string", domain: "区名：areaNameOf 归一 + 同名 active 更新 / archived 复活", checks: ["区表：同名 areaDef 复活归档定义"] },
      recallable: { type: "boolean", domain: "布尔，决定默认可见性（不可召回区必须点名）", checks: [],
        reportOnly: "布尔闸由 type=boolean 字段闸覆盖；默认可见性语义无独立断言" },
      desc: { type: "string", domain: "区描述：areaDescOf（长度/控制字符）", checks: ["器官层 areaDef 的 desc 超长被拒", "器官层 areaDef 的 desc 正常落盘"] },
      keywords: {
        type: "string[]",
        domain: "自动分拣词：非数组硬拒；每项过「字符串 + 控制字符 + KEYWORD_MAX」（EN-23）",
        checks: [
          "areaDef keywords 含控制字符被拒",
          "areaDef keywords 超长被拒",
          "areaDef keywords 非字符串被拒（不再 String() 折叠）",
          "areaDef 合法 keywords 正常落盘",
        ],
      },
    },
  },
  {
    t: "areaUndef",
    why: "移除区——把它的定义节点归档；义务：只对存在的 active 区生效，历史节点保留以便重建时复活。",
    fields: {
      id: { type: "string", domain: "区名：只归档存在的 active 区", checks: ["区表：areaUndef 后不再在表里", "areaUndef 后区定义归档（不再是独立区表）"] },
    },
  },
  {
    t: "link",
    why: "建边或覆盖已有边的 note；义务：关系类型在四种手动关系里、两端此刻都是 active、新建边必须带 note（已有边给 note 覆盖、不给则保留）。",
    fields: {
      from: { type: "uuid", domain: "来源节点：存在且此刻 active", checks: [],
        reportOnly: "存在性由 link 分支器官校验覆盖，暂无独立具名断言" },
      to: { type: "uuid", domain: "目标节点：存在且此刻 active（提交这一刻判，STALE 重放也判）", checks: ["重放时目标已被归档：整批拒"] },
      type: { type: "string", domain: "四种手动关系之一；supersedes 只能由 write + replaces 产生", checks: ["器官 link 覆盖已有边说明"] },
      note: { type: "coerce-string", domain: "新建边必须带；已有边不给则保留原说明", checks: ["器官 link 不带 note 时保留原说明", "器官 link 新建边缺 note 被拒（drop）"] },
    },
  },
  {
    t: "unlink",
    why: "撤掉一条边；义务：来源节点存在；那一条边本来就不在时是无操作（幂等）。",
    fields: {
      from: { type: "uuid", domain: "来源节点：存在", checks: ["重复建边幂等、unlink 后清空"] },
      to: { type: "uuid", domain: "边的目标端；边不在时无操作", checks: ["重复建边幂等、unlink 后清空"] },
      type: { type: "string", domain: "四种手动关系之一", checks: [],
        reportOnly: "关系类型白名单由 links 词表与 ops 分支对拍覆盖，暂无独立断言" },
    },
  },
  {
    t: "test",
    why: "记录一次教训检验；义务：verdict 只能是 held | broken | merged | retired，且 broken/merged/retired 直接归档退出召回。",
    fields: {
      id: { type: "uuid", domain: "指向已存在的节点", checks: [],
        reportOnly: "存在性由 uuid 字段闸与 test 分支校验间接覆盖，暂无独立断言" },
      verdict: {
        type: "string",
        domain: "held | broken | merged | retired；非 held 归档退出召回",
        checks: ["held 的教训 tested=true", "broken 的教训直接归档"],
      },
      note: { type: "coerce-string", domain: "检验依据（一句话）；域层只 trim", checks: [],
        reportOnly: "只做 trim，无独立断言" },
      ts: { type: "coerce-string", domain: "检验时间，缺省用 now()", checks: [],
        reportOnly: "缺省 now() 由实现覆盖，无独立断言" },
    },
  },
];
