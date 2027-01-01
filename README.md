# FatFishDream（大肥鱼的梦）· DSH 长期记忆插件

![FatFishDream（大肥鱼的梦）DSH 长期记忆插件宣传图：跨会话记忆、本地 SQLite、零依赖](dsh-fatfishdream-memory/assets/banner.png)

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（下称 DSH）的长期记忆插件。让模型在新会话里仍记得：用户画像、项目约定、上次进度。

> 包版本 `1.4.9` · MIT · [npm](https://www.npmjs.com/package/dsh-fatfishdream-memory) · schema v6 · 零第三方运行时依赖（只用 DSH 客户端自带的 Node 内置 `node:sqlite`）
> `engines.dsh >=0.3.0-rc.0`（DSH 0.2.2 及更早拒绝安装；当前实测 `0.4.0-rc.2`）
> Windows 已实测；macOS / POSIX 有平台分支与回归用例，未真机验证。
> **跨版本策略**：尽量只依赖 DSH 的公开插件契约，收缩对宿主内部实现的依赖，为后续版本升级留出余量。

### 项目速览

- **是什么**：DeepSeek Harness（DSH）长期记忆插件，包名 `dsh-fatfishdream-memory`
- **核心能力**：跨会话注入用户画像 / 项目规则 / 工作流水；原文归档；关键词检索；漏记补记；本地单文件 SQLite
- **安装**：`dsh plugin --profile <profile> add dsh-fatfishdream-memory`
- **兼容与稳定**：要求 DSH `>=0.3.0-rc.0`，当前在 `0.4.0-rc.2` 实测通过；不注册模型工具，避免适配器拒绝 `tools` 导致会话不可用
- **用户用法** → [包内 README](dsh-fatfishdream-memory/README.md)

终端用户的安装与用法见 [包内 README](dsh-fatfishdream-memory/README.md)（随 npm 分发，自包含）。本文件面向开发者：架构、数据模型、接口、代码结构与设计取舍。

---

## 设计取舍：不注册任何工具

本插件**不向模型注册任何工具**。原因：工具 schema 会进入每次请求的 `tools` 数组，而 DSH 的反向代理适配器本身是可替换的插件——部分适配器（如 WorkBuddy）不认 `tools` 数组，会拒绝整个请求，导致该 profile 下所有会话无法发消息。

这不是 DSH 协议禁止注册工具（`tools` 是每轮请求的正式字段），而是「选哪个适配器」的取舍：**放弃工具调用能力，换取不因自身原因导致会话不可用。**

## 架构：六条数据通道

| 能力 | 通道 | 模型侧操作 |
|---|---|---|
| 读 | `systemPrompt.context` 每轮注入结论（画像 + 当前项目规则 + 全局规则） | 无需操作 |
| 写 | 工作区脚本 `<cwd>/.dsh-fatfishdream-memory/log.ps1` → 本机 `POST /api/dsh-memory/log` | 一行命令 |
| 查 | 本机 HTTP 接口（`/search`、`/entry`、`/entries`、`/archive`） | pwsh 发一次请求 |
| 情绪 | 监听 `session/event`，词典 + 规则判定后自动入库 | 无感知 |
| 归档 | `archive` 表逐条留存 user/assistant 原文，不可变 | 无感知 |
| 补记 | `turn/end` 判定本轮未写 → `llm.prepareCall()` 问模型「该记什么」→ 带内部 `x-dsh-memory-backfill` nonce 头写入 | 无感知 |

写入通道从早期的「正文标记」演进为 HTTP：标记必须出现在正文里，擦与不擦只能二选一（占屏或闪烁），且每条标记几百 token 永久留在会话上下文。标记通道保留为兜底，HTTP 不可用时仍可解析入库。

补记不用子代理而用 `prepareCall`：不占子代理名额、无防递归/清理负担，异步执行不阻塞对话；继承当前选用模型，失败只写诊断日志，瞬时失败重试上限 2 次。

## 数据模型

单库 SQLite（`<记忆根>/memory.db`，WAL 模式，`journal_size_limit = 4 MB`），`PRAGMA user_version` 管理 schema，当前 v6。五张表：

| 表 | 内容 | 注入 | 检索 | 写入方 |
|---|---|---|---|---|
| `profile` | 用户画像（跨项目） | 每轮 | ✅ | GUI |
| `rules` | 规则与偏好（含 `scope` / `kind`） | 按项目 | ✅ | GUI |
| `emotion` | 情绪记录（六类） | ❌ | ❌ | 插件自动 |
| `logs` | 记忆流水 | ❌ | ✅ | 模型经 HTTP |
| `archive` | user/assistant 原文 | ❌ | 仅 `/archive` | 插件自动 |

- **结论层与原文层分离**：`logs`/`rules`/`profile` 是整理过的结论，会遗漏误判；`archive` 是不可变原文层，用于回溯对账。检索默认只查结论层。
- **FTS5**：每张表配一个 contentless FTS5 虚表，省一份正文副本；代价是不能裸 `DELETE`，删行必须走 FTS 同步函数。中文用「逐字拆分 + unicode61」（trigram 搜不到 2 字词，裸 unicode61 把整段中文当一个词）。`logs_fts` 五列的 bm25 权重按列序对应，keywords 最高、summary 次之。
- **删除语义**：`logs` 软删除（改 `status`）；`profile` / `rules` / `emotion` 硬删除，事务内同步清 FTS。工作区清理是唯一能物理删除 `archive` 的入口。
- **迁移**：升级时按 `db-schema.mjs` 的 `MIGRATIONS` 自动迁移；库版本比插件新时拒绝打开，不静默读错。

## 写入位置与安全边界

记忆集中在一个记忆根目录，**刻意留在工作区之外**——工作区沙箱的读写不应碰到记忆库。四级选址（找到即停）：

1. 配置显式路径（只认绝对路径 / `~` 形态 / `auto`；Windows 相对路径、`~foo`、POSIX 上的盘符路径一律丢弃并告警，防止被 `resolve()` 解析进工作区）；
2. 指针文件 `~/.dsh/memory-root.json`（上次实际使用的目录，迁移后重写；路径失效时跳过不报错）；
3. 磁盘已有同名目录（兼容老安装，含系统盘两个历史位置）；
4. 首次安装：Windows 优先 D 盘 → 其余非系统盘按剩余空间 → 文档目录；POSIX 落 `$DSH_HOME` 或 `~/.dsh` 下的同名目录。

根目录内容：`memory.db`（含 `-wal`/`-shm`）、`policy.md`（唯一运行时读写的 .md，行为规则）、`state.json`（项目映射，无记忆正文）、`enhancements.json`、`logs/` 诊断日志、`_scope-delete-backups/` 清理前全量快照（永不自动删）。迁移另有 `.dsh-migrate-journal.json` 日志与 `.dsh-migrate-in-progress` 哨兵：迁移窗口内写穿旧库 + 重放账，崩溃后可恢复，不丢数据。

工作区派生脚本 `.dsh-fatfishdream-memory/log.ps1` 在会话创建时按 sha256 内容比对自愈（不是每轮）；模板唯一真相源在 `index.js` 的 `WORKSPACE_LOG_PS1`。

**数据归属**：记忆数据归用户所有，卸载、重装不删除记忆库；升级时插件会按需自动迁移库结构（升级前建议备份）。

安全边界（实现见 `dir-perms.mjs` 与路由注册层）：

- 记忆目录与库文件权限启动时收窄到当前用户；迁移后重新收窄。ACL 认用户不认程序——以用户身份运行的进程仍能读库，这是本地应用的通用边界。
- HTTP 路由在注册点包来源校验：Host 必须回环、拒 `cross-site`、拒跨源 Origin。挡浏览器网页，不挡本机进程直连（防那层需要凭据，会打断写流水主链路）。
- 工作区清理四道闸：默认锁定（解锁 10 分钟自动锁回）→ 一次性令牌（5 分钟、绑行数指纹）→ 手输 scope 名 + 合计行数双确认 → 共用 scope 目录标红；删前 `VACUUM INTO` 全量快照。

| 危险路由 | 需要的请求头 |
|---|---|
| 不可逆操作（清理、迁移、删除、`/entry/upgrade-global` 等） | 写方法必须带 `x-dsh-memory-intent: 1`（GET/HEAD/OPTIONS 放行，`POST /heartbeat` 仍强制）；自定义头触发 CORS 预检而插件不返回 CORS 头，跨站 fetch 发不出 |

## HTTP 接口

路由前缀 `/api/dsh-memory/*`，共 27 条；注册时显式 `auth: 'anonymous'`（DSH 0.3.0 起不声明会拒掉无凭据的本机调用）。端口每次启动分配，调用方读 `$env:DSH_WEB_URL`，不硬编码。

| 端点 | 方法 | 用途 |
|---|---|---|
| `/search` | GET | 结论层检索，三表轮流取样（profile → rules → logs）；`scope` 必填；显式拒绝 `topic` 参数 |
| `/entry` / `/entries` | GET | 单条 / 分页列表，`table` 必填 |
| `/archive` | GET | 原文层回溯，分页 `limit` / `offset` |
| `/log` | POST | 写入流水；请求体 8MB 上限，坏 JSON 显式 4xx；`cwd` 必须真实存在 |
| `/state` | GET | 根目录、健康自检、`pointerRoot` / `rootIgnoredReason` 等状态 |
| `/scope/list` | GET | 项目列表 |
| `/enhancements` | GET/POST | 增强开关读写（保存值与实际生效值分开返回） |
| 管理类 | POST | 改名、清理、迁移、删除、VACUUM 等，需意图头 |

只读路由在库不可用时统一 503；空查询（空白 / 含 `\0`）返回空结果而非全量。

## 代码结构

纯 ESM JavaScript，无构建步骤；`jsconfig.json` 开 checkJs，类型用手写声明，不引入 `@types/node`。

```
dsh-fatfishdream-memory/        插件本体（可独立安装，npm 打包范围见 package.json files）
  index.js                      Host：注入、情绪、写入通道、归档、HTTP 路由、健康自检
  client.js                     Client：侧边栏入口 + 九页签面板 + 标记擦除器
  db-schema.mjs                 schema 定义 + 迁移 + FTS 辅助
  db-store.mjs                  存储适配层
  enhancements.mjs              增强开关纯逻辑（无 fs）
  scope-delete.mjs              工作区清理纯逻辑（闸门判断）
  dir-perms.mjs                 目录权限收窄
  cordis.patch.yml              bundle patch（各注入段预算）
  locale/                       zh.json 完整；en.json 仅占位
docs/                           开发文档：项目地图 / 维护手册 / 决策 / 测试
CONTRIBUTING.md                 贡献约定
CHANGELOG.md                    版本历史（不随 npm 包分发）
```

健康自检在启动后核验全部挂载点（事件监听、注入层、命令、路由、库与根目录读写、增强开关），任一项缺失在日志点名；显式 root 被忽略时条件追加 `config:root-ignored` 失败项。判据是「全部就位」措辞，不是项数。

## 安装与验证

```bash
# 通过 DSH CLI 安装（转发 pnpm，自动定位 profile 目录）
dsh plugin --profile <profile> add dsh-fatfishdream-memory

# GitHub 安装（插件在仓库子目录）
dsh plugin --profile <profile> add "git+https://github.com/FatFishNet/dsh-fatfishdream-memory.git#path:/dsh-fatfishdream-memory"

# 本地目录安装
dsh plugin --profile <profile> add <clone 路径>/dsh-fatfishdream-memory
```

> `dsh plugin --profile <name> add` 会把安装转发给该 profile 的 pnpm，无需手动定位目录；profile 由 DSH 的插件管理统一维护。

安装后完整重启 DSH 客户端（禁用/启用不会重新加载浏览器模块 `client.js`）。日志出现 `[health-check-verdict] 通过：N 项全部就位` 即挂载成功。

## 增强功能（默认关闭）

配置存 `<记忆根>/enhancements.json`，装载时读一次，保存后重启 DSH 生效（运行中会话的提示前缀不因开关切换而改变）：

- `batchToolCalls`：注册 `systemPrompt.section` 提示段，引导互不依赖的只读调用同步并发；不写对话、不注册工具，关闭时零注入。
- `disableWaitAgent`：DSH 原生 `tools.restrict({ deny: ['wait_agent'] })` 从工具表隐藏 `wait_agent`，覆盖新会话 / 恢复会话 / 子代理；不注册工具、不改系统提示。失败是进程级 sticky，界面如实提示，健康自检对「开启但未生效」报异常。

## 当前版本（1.4.9）

注入稳定性与客户端日期显示修复版，**无新增功能、页签或路由，schema 仍 v6，升级无需任何操作**。要点：

- **注入索引稳定化**：`routeTable` 只列主题集合，不再显示逐笔变化的条数；排序改为 `topic COLLATE NOCASE, topic COLLATE BINARY`，主题集合不变时注入逐字节稳定。
- **消除写流水打嗝**：每写一条流水不再改变记忆注入，避免宿主重发 runtime-context 快照而触发多余续步、空回复和额外 token 消耗。
- **客户端相对日期修复**：`fmtTime` 改用本地日历年月日构造 UTC 午夜计算日差，有夏令时的时区在春季切换日后不再把「昨天」显示成「今天」；同时消除 2 条 TypeScript 类型诊断（纯客户端显示修复）。
- **补记与漏记防线不变**：补记判定仍只认真实写入凭据，`prepareCall` 生成与内部 nonce 写入链路未改；6 条补记/记账回归共 464 条断言通过。
- **兼容性**：包导出、HTTP 路由与响应、事件、schema、第三方依赖均未变化；对外可见变化仅为 `## 记忆索引` 的展示格式与有 DST 时区客户端的相对日期显示。
- **验证**：全量回归 `TOTAL=183 FAIL=0`；注入沙箱 `PASS=45 FAIL=0`；类型基线 `125/125`；新增 DST 回归 18 断言；旧计数渲染/旧 count 排序两种变异分别触发 12/6 条断言变红；重启后连续三条流水未出现空快照唤醒。

历史版本变更见 [CHANGELOG.md](CHANGELOG.md)。

## 开发与贡献

- 改动前先读 [docs/项目地图.md](docs/项目地图.md)（函数在哪、谁调谁、改哪影响什么）与仓库 `AGENTS.md`（开发硬约束）。
- 提 Issue / PR 的约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 回归与变异测试的组织方式、运行入口见 [docs/TESTING.md](docs/TESTING.md)；测试清单以回归入口脚本内的数组为唯一真相，不在文档写死数量。
- 历史决策与踩坑记录在 `docs/DECISIONS.md`、`docs/踩坑清单.md`。

## 已知限制

- macOS / POSIX 未真机验证（权限、APFS、TCC 未覆盖）。
- `archive` 只增不减，无保留期与体积上限。
- 检索为关键词匹配，非语义；情绪识别不了客套与委婉否定。
- 不支持多实例并发（同时运行两个 DSH 会互相覆盖，不致损坏库）。
- 仅支持站点根部署；界面语言仅简体中文。
- 模型侧仍可能漏记流水，由补记兜底；补记继承当前模型，看不到工具调用细节。

## 文档导航

- [包内 README](dsh-fatfishdream-memory/README.md)：终端用户安装、用法与 FAQ
- [存储说明](dsh-fatfishdream-memory/STORAGE.md)：根目录选址、库结构、FTS、备份与迁移
- [单工作区恢复](dsh-fatfishdream-memory/RESTORE.md)：从清理快照恢复某个项目的记忆
- [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md)

## English Overview

FatFishDream (`dsh-fatfishdream-memory`) is a local-first long-term memory plugin for DeepSeek Harness (DSH).
It stores user profile, project rules, work logs, and immutable conversation archives in a single local SQLite database (`node:sqlite`), with zero third-party runtime dependencies.
It does not register model tools, avoiding adapter incompatibilities that can reject requests and break sessions.
Requires DSH `>=0.3.0-rc.0`; tested on DSH `0.4.0-rc.2`.

## 许可

MIT，见 [LICENSE](dsh-fatfishdream-memory/LICENSE)。早期版本衍生自 [chidaic/dsh-light-memory](https://github.com/chidaic/dsh-light-memory)（MIT），当前代码层面已无关联，差异见 [NOTICE](dsh-fatfishdream-memory/NOTICE)。
