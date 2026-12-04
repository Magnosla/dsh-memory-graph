# 记忆图谱 · dsh-memory-graph

> **English** — A cross-session memory graph for [DeepSeek Harness](https://deepseek.com) (DSH) agents.
> Judgments are written down as nodes, overturned ones are superseded but kept, and unused ones sink
> into the old pages — like marginalia in a book. Recall is lexical (Chinese bigrams, English words),
> fully local, zero dependencies, no embeddings. Twelve resident tools plus four maintenance tools,
> 29 test suites. MIT licensed.

给 AI 智能体用的**跨会话记忆图**：不是聊天记录的向量库，而是一张「结论 + 理由 + 出处」的图。
写下的判断留在页边，被推翻的退成注脚，用不到的，就沉在旧页里——像一部书的眉批。

这是 [DeepSeek Harness](https://deepseek.com)（下称 DSH）的第三方插件。DSH 提供插件宿主与
`memory_*` / `diary_write` 工具面；本仓库只包含插件本体、测试与注入协议，**不含任何个人数据**。

![记忆图示意图](plugin/icon.svg)

## 它解决什么

对话结束，上下文就没了。常见的「记忆」做法是把聊天记录切片、做向量检索，但检索出一堆相似的
片段并不等于记住了什么：你不知道哪条已过时、哪条被推翻过、为什么当时那样判断。

这张图换一种存法：

- **节点**是一条可复用的结论（`decision` 选了什么、`lesson` 错在哪、`fact` 断言加出处、`thread` 待验证的猜想）。
- **纤维**是节点之间的有向边：`supports` / `contradicts` / `derived_from` / `related_to`，每条边必须写
  `note`——凭什么连。
- **取代链**：判断被推翻时不覆写，用 `supersedes` 连到旧节点，旧节点降为 `superseded`，
  默认不再召回，但还在图上可追溯。
- **三态**：`active` / `superseded` / `archived`。节点从不物理删除；归档可以放回，被取代的不能。
- **区**（area）只决定检索可见性：`public` 区默认参与召回，`special` 区要显式点名。

召回同样是「回顾」而不是「自动注入」：每个工具调用都明说不写判据就不写，写之前要先查
「我做过吗、结果如何」。插件用**召回门**替你把这条纪律钉住——本回合没检索过记忆，写工具直接拒。

## 工具

常驻 12 个（每轮进 schema），维护 4 个（`maintenance: true` 时才注册）：

| 工具 | 作用 |
| --- | --- |
| `memory_search` | 词法检索（中文二字组、英文分词），`terms` 由调用方扩同义词/别名/出处名 |
| `memory_read` | 读一条的全文、标签、出入边 |
| `memory_write` | 写一条；同 key 重复会拒并回显已有条目，要改就带 `supersedes` |
| `memory_test` | 检验一条 lesson：`held` 站住 / `broken` 被推翻 / `merged` 合并 / `retired` 关闭 |
| `memory_link` / `memory_unlink` | 建有向关系（必带 `note`）/ 撤掉连错的边 |
| `memory_suggest` | 按共享词与标签给「像它但还没连」的候选，不替你做决定 |
| `memory_expand` | 沿关系扩展 1–2 层，同层内按「反证 > 支持 > 推导 > 相关」排 |
| `memory_area` | 建区 / 改区 / 移除区（移除只归档属于该区的块） |
| `memory_cite` / `memory_review` | 申报本回合真正用到的记忆 / 登记一次回顾请求 |
| `diary_write` | 日记：私记层，不进检索、不进注入、不向用户报告 |
| `memory_authority`〔维护〕 | 读权威区（分层/边界/裁决规则） |
| `memory_restore`〔维护〕 | 把归档块放回 |
| `memory_set_area` / `memory_retitle`〔维护〕 | 改分区 / 改标题 |

## 安装

前提：DSH 桌面端，插件 API 版本与 2026-12 的开发期一致；本插件是 **bundle 插件**（自带
`cordis.patch.yml`）。Node 版本与 DSH 运行时相同即可（ESM、零依赖、无构建）。

```powershell
# 1) 取回仓库（任意目录）
git clone https://github.com/Magnosla/dsh-memory-graph.git

# 2) 初始化数据目录：空图、区种子、注入清单、日记索引
cd dsh-memory-graph
node setup.mjs
```

> npm 包（`npm i dsh-memory-graph`）只含 `plugin/` 本体，不含本仓库根部的 `setup.mjs` 与 `docs/`；首装按上面的 git clone 走。

```jsonc
// 3) 在 DSH profile 的 package.json 里注册（profile 目录通常在 ~/.dsh/profiles/<名>/）
{
  "dependencies": {
    "dsh-memory-graph": "link:D:/path/to/dsh-memory-graph/plugin"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-memory-graph"]
    }
  }
}
```

4. 重启 DSH（或新开会话）。插件自带的 patch 会 insert 一个 id 为 `memory-graph` 的条目，
   不需要再手写 `cordis.patch.yml`。加载成功的标志：工具列表里出现 `memory_search` 等，
   系统提示末尾出现状态行；插件页（设置 → 插件）里能看到「记忆图谱」。

> 如果 profile 里此前装过同名的本地版本（例如 `@local/dsh-memory-graph`），先删掉旧的
> bundle 条目与依赖，否则两套 `memory_*` 同名工具会冲突。

### 让四个维护工具出现

编辑插件自己的 `plugin/cordis.patch.yml`：

```yaml
config:
  maintenance: true
```

改完重载（见下）。`memory_authority` 等只在整理/修复时用，用完改回 `false` 省每轮 schema。

## 配置

| 位置 | 作用 |
| --- | --- |
| `data/memory/graph.json` | 记忆图：单个 JSON 文件，节点一行一个，**整份原子替换**；上一版为 `graph.json.bak` |
| `data/memory/areas.json` | 区种子（`defaultPublic` + `areas`），区表 = 种子 ∪ 图里的 `areaDef` − `areaUndef` |
| `data/memory/inject.json` | 注入清单：协议文件路径、单文件上限、总预算。路径必须是绝对路径 |
| `data/diary/index.jsonl` | 日记索引（插件只读索引，按行追加） |
| `docs/protocol.md` | 注入到系统提示的协议正文——改它即改 agent 的行为 |
| `DSH_MEMORY_DATA` | 环境变量：把整个数据根指到别处（多库、临时副本） |

`data/` 默认被 `.gitignore` 忽略。**不要提交它**：里面是你的记忆、日记与事故样本。

## 设计取舍

- **词法检索，不用向量。** 中文按二字组切分、英文按词，召回质量交给调用方扩词（同义词、别名、出处名）。
  可解释、零依赖、不联网，也不会把「语义相近但结论相反」的片段混进来。
- **fail-closed。** 图读不到、注入清单读不到、索引坏行——插件不猜、不静默重建，直接报「不可用」，
  并告诉你去备份和修哪份文件。首装空图必须由 `setup.mjs` 显式创建。
- **单写者假设。** 插件是 `graph.json` 的唯一写者；多进程同写没有锁。写入前比对文件 sha，
  撞上另一个写者时重载并重放，绝不拿旧图覆盖别人。
- **注入分两面。** 静态面（协议 + 权威区）只随文件变，整份系统提示保持稳定；动态面（状态行、
  步数、自检）每步重算。这样前缀缓存不会被状态行打穿。
- **取代不删除。** 被推翻的判断保留为 `superseded`，取代链可追溯；归档块可 `memory_restore` 放回。
- **日记与记忆分开。** 日记是私记，不进检索、不进注入、不向用户报告；能写成「断言＋验证方式」
  的才进图。

## 开发与测试

```powershell
node --check plugin/index.js          # 语法
node plugin/tests/selftest.mjs        # 全量：29 个套件、1000 余条断言
npm test                              # 同上（在 plugin/ 下）
node plugin/code-overview.mjs         # 代码全览
```

测试全部在临时目录里跑，不碰 `data/`。少数用例需要启动 node 子进程；受限沙箱里会跳过或报
EPERM，那是环境限制，不是断言失败。

仓库同时带了几件作者用的工具（`gate.mjs`、`sync-docs.mjs`、`release.mjs`、`backup.mjs` 等），
它们面向完整的维护文档树（手册、变更记录、架构、评审）。公开仓库不含这些文档，插件加载时
会自动跳过文档校验；单独跑这些 CLI 会提示缺文件——属预期行为。

## 隐私

- 全部数据落在本地 `data/`，插件不发起任何网络请求。
- 仓库发布前请确认：`data/` 未被提交、profile 的 `cordis.patch.yml` 里没有 API key 之类的凭据
  （插件本身不读 profile 配置，但 DSH 的 patch 文件常被放凭据）。
- `.gitignore` 已忽略 `data/`、`node_modules/`、`*.bak`。

## License

MIT。见 [LICENSE](LICENSE)。
