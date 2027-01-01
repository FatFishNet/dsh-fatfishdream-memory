# FatFishDream（大肥鱼的梦）· DSH 长期记忆插件

![FatFishDream（大肥鱼的梦）DSH 长期记忆插件宣传图：跨会话记忆、本地 SQLite、零依赖](https://raw.githubusercontent.com/FatFishNet/dsh-fatfishdream-memory/master/dsh-fatfishdream-memory/assets/banner.png)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（下称 DSH）用的长期记忆插件。包名 `dsh-fatfishdream-memory`。

让模型在新会话里仍记得：**你是什么样的人**、**这个项目有哪些约定**、**上次做到哪儿了**。

> 版本 `1.4.8` · MIT 许可 · [npm](https://www.npmjs.com/package/dsh-fatfishdream-memory) · 零第三方运行时依赖（只用 DSH 客户端自带的 Node 内置 `node:sqlite`）
>
> **兼容性**：要求 DSH `>=0.3.0-rc.0`，**0.2.2 及更早会被拒绝安装**；当前在 DSH `0.4.0-rc.2` 上实测通过。
>
> **跨版本策略**：尽量只依赖 DSH 的公开插件契约，收缩对宿主内部实现的依赖，为后续版本升级留出余量。

---

## 它能做什么

- **跨会话记住结论**：用户画像、项目规则、工作流水，每轮自动注入上下文，模型无需任何操作。
- **不注册模型工具，避免适配器冲突**：只通过上下文注入和本机接口工作，不往请求里塞 `tools` schema；即使代理适配器不支持工具数组，也不会因为它导致整个会话无法发消息。
- **原文归档**：对话原文逐条留存（`archive` 表），结论有遗漏时可回溯原文。
- **记忆可检索**：按项目和关键词查结论层记忆，或回溯原文层。
- **漏记自动补上**：某轮模型忘了写流水时，插件在轮次结束后自动补记，不阻塞对话。
- **情绪自动记录**：识别你消息里的情绪并归档，只给你自己看，模型无感知。
- **全部存本地**：单文件 SQLite，不上传云端，不依赖外部数据库和服务。

## 安装

```bash
# 通过 DSH CLI 安装（自动定位 profile 目录，把安装转发给该 profile 的 pnpm）
dsh plugin --profile <profile> add dsh-fatfishdream-memory

# GitHub 安装（插件在仓库子目录，用 #path: 指定）
dsh plugin --profile <profile> add "git+https://github.com/FatFishNet/dsh-fatfishdream-memory.git#path:/dsh-fatfishdream-memory"

# 本地目录安装（clone 到本地后指向包目录）
dsh plugin --profile <profile> add <clone 路径>/dsh-fatfishdream-memory
```

> `dsh plugin --profile <profile> add ...` 会以 `<profile>` 对应的 profile 目录为工作目录转发给 pnpm，自动定位、自动登记，不需要手动进目录安装。

装完**必须完整重启 DSH 客户端**。禁用再启用不能替代重启——`client.js` 是浏览器模块，禁用/启用不会让它重新加载，你会以为新版本没生效。

**装成功的判据**是日志里出现：

```
[health-check-verdict] 通过：N 项全部就位
```

> 判据是「全部就位」这个措辞，不是那个数字——项数随版本增减。任一项缺失会在日志里点名，这是排查「DSH 升级后插件静默失效」的第一现场。

成功后侧边栏会出现「大肥鱼的梦」入口。

## 九个页签

| 页签 | 用途 |
|---|---|
| 用户画像 | 跨项目的事实与偏好，每轮注入 |
| 规则与偏好 | 按项目维护的约定，可按项目/类型筛选 |
| 情绪记录 | 插件自动记录，可人工修正误判 |
| 记忆流水 | 模型写入的工作日志，按项目与时间筛选 |
| 工作区改名 | 改名或合并：选源 → 预览数据量 → 确认 → 比对迁前迁后 |
| 工作区清理 | 彻底删除某个工作区的全部记忆（不可逆，默认锁定，见下文） |
| 收尾语 | 每轮固定结尾语句 |
| 存储设置 | 查看记忆根目录位置、库体积构成，迁移到其他盘 |
| 增强功能 | 两组增强开关，默认关闭、重启 DSH 后生效 |

## 写记忆

插件会自动在每个工作区生成短命令脚本，模型（或你自己）只需要一行：

```powershell
& .\.dsh-fatfishdream-memory\log.ps1 "一句话结论"
```

`cwd`、`sessionId`、UTF-8 编码、`Content-Type`、POST 方法全部固化在脚本里，内部请求本机 `POST /api/dsh-memory/log`。要指定分类时加第二个参数：

```powershell
& .\.dsh-fatfishdream-memory\log.ps1 "改了注入文案" "注入/预算"
```

### 工作区里的这个目录是什么

```
<工作区>/.dsh-fatfishdream-memory/
  log.ps1       写流水短命令脚本
  README.txt    给使用者看的说明
```

它只是运行时派生文件，**不是记忆**——记忆本体在记忆根目录（见「数据存在哪」）。删掉整个目录没关系，下次在该工作区对话时会重建。

- **生成时机**：该工作区第一次对话时自动创建；新工作区的第一轮可能还没生成，此时用下面的长命令。
- **自愈时机**：只在会话创建时检查，不是每轮。会话中途删掉，要等下一个新会话才恢复。
- **更新判据是内容**（sha256 比对），不是「文件存在」：插件升级后会自动把旧脚本覆写为新版。代价是**你手改过的脚本会被覆盖**；要定制请改插件源码里的模板。
- 工作区提交进 git 的话，建议自己加进 `.gitignore`（插件不会替你改）：

```gitignore
.dsh-fatfishdream-memory/
```

### 没有脚本时的长命令（兜底）

```powershell
$json = @{
  text      = '正文'
  sessionId = $env:DSH_SESSION_ID
  cwd       = (Get-Location).Path
} | ConvertTo-Json
Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" `
  -ContentType 'application/json; charset=utf-8' `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($json))
```

| 参数 | 约束 |
|---|---|
| `text` | **必填**，为空返回 400 |
| `topic` | 可省（补「开发日志」）；传了必须是 14 个分类之一，非法值返回 400 |
| `summary` | 可省（从正文截取）；≤35 字，超出截断 |
| `keywords` | 全角竖线 `｜` 分隔；无名词写 `无` |
| `scope` | 可省，省略时按 `cwd` 解析 |
| `cwd` | **目录必须真实存在**，否则 400 |
| `sessionId` | 建议传；不传会影响本轮写入计数与补记判定 |

14 个 topic：开发日志 / 技术讨论 / 构建/编译 / 注入/预算 / 插件/装载 / 路径/沙箱 / 格式/编码 / 文档/行号 / 情绪判据 / 用户画像 / 数据清理 / GUI/界面 / Git / 闲聊。

### HTTP 不通时：正文标记兜底

HTTP 不可用（端口变化、接口异常）时，可在回复正文里写标记，插件解析后照样入库，标记不会留在界面上：

```
<!--mem-log topic=开发日志 summary=概述 keywords=词A｜词B
正文
-->
```

参数顺序固定 `topic` → `summary` → `keywords` 且与 `topic` 同行，写反会静默丢摘要。三条禁止写法：

| 禁止 | 后果 |
|---|---|
| 写 `<!--/mem-log-->` 这类闭合标签 | 不会被剥离，永久入库并逐轮注入 |
| 开标签自带 `-->` 后再加闭合标签 | 同上 |
| 整条压成一行 | 正则不匹配，整条静默丢失，零报错 |

## 查记忆

```powershell
# 结论层检索（scope 必填，缺省 400）
$env:DSH_WEB_URL/api/dsh-memory/search?q=<关键词>&scope=<项目名>&summary=1

# 按 id 取全文（table 必填，各表 id 各自编号）
$env:DSH_WEB_URL/api/dsh-memory/entry?id=<id>&table=<table>

# 原文层回溯
$env:DSH_WEB_URL/api/dsh-memory/archive?scope=<项目名>&q=<关键词>&limit=50
```

| 端点 | 返回字段 | 说明 |
|---|---|---|
| `/search` | `hits` | 只查结论层（流水 / 规则 / 画像） |
| `/entry` | `entry` | 按 id 取单条，须带 `table` |
| `/entries` | `entries` | 分页列表，`table` 必填 |
| `/archive` | `rows` | 只查原文层，分页 `limit` / `offset` |

- **端口每次启动都可能变**，必须读 `$env:DSH_WEB_URL`，不要硬编码。
- 结论层检索是三表轮流取样（`profile → rules → logs`），表内按相关度排；同一张表连续出现是正常的。
- 检索是**关键词匹配**，不是语义检索，换个说法可能命中不到；查不到结论时去 `/archive` 回溯原文。

## 漏记会自动补上

这套系统唯一的失效方式是「模型忘了写流水」，而它没有任何症状——日志干净、界面正常，只是那段记忆不存在。所以插件有一条兜底链路：

```
turn/end → 判定本轮没写 → 直接问模型「这一轮该记什么」 → 自动写入 logs 表
```

- **异步执行，不阻塞对话**；失败只写诊断日志，不影响主会话。
- **用你当前选的模型**，不额外配置；你换模型，补记跟着换。
- 补记看到的是一轮的对话原文，**看不到工具调用细节**，所以它写的是结论，不是操作流水。
- 瞬时失败会自动重试（上限 2 次）；想确认它工作过，查诊断日志里的 `backfill-done`。

## 情绪记录

插件自动识别你消息里的情绪并记录，模型无感知。

- 六类：爱意 / 夸赞 / 吐槽 / 友善 / 喜悦 / 低落。
- 词典打分 + 否定/程度/转折规则 + 反讽检测；命中即记，置信度只标强/弱，不按阈值丢弃——误判可以靠原文追溯，漏判则永久丢失。
- 只处理真实用户消息，代码块、行内代码、引用内容、URL 不计入。
- **不注入、不进检索**，只在 GUI 里给你看；搜不到它是设计如此。误判可在页签里人工修正。

## 工作区清理（默认锁定）

把某个工作区在 `rules` / `logs` / `archive` 三张表里的行**物理删除**。`profile` / `emotion` 没有项目维度，不受影响；全局规则保留。

因为不可逆，所以默认锁定：

- 页签里点【开启删除功能】解锁 **10 分钟**，超时自动锁回，也可随时手动关；锁定态下删除接口一律 403。
- 执行前有多道确认：一次性令牌（5 分钟有效、绑定行数指纹）→ 手输项目名 + 当前合计行数双确认 → 共用同一项目的目录标红提醒。
- **删前自动做全量备份**，放在记忆根目录的 `_scope-delete-backups/`，**永不自动删除**。
- 删除过程中若有新记忆写入，本次整体取消、一行不删，等写入停下后重试。

## 数据存在哪

**所有记忆集中在一个「记忆根目录」，不会散落到电脑各处。** 记忆数据归你所有：卸载、重装不会删除记忆库；升级插件时会按需自动迁移库结构（升级前建议先备份）；文件留在原位置，备份、迁移或删除由你决定。

### 根目录怎么确定

按下面顺序找，找到即停：

1. 你在设置里手动指定的路径（最高优先级）；
2. 指针文件记录的上次使用位置；
3. 磁盘上已有的同名目录（兼容老安装，指针指向的路径失效时也会自动往下找，不会卡死）；
4. 首次安装按平台选址：
   - **Windows**：优先非系统盘（D 盘优先，其余按剩余空间）；一块数据盘都没有时落「文档」目录下的同名目录。
   - **macOS / Linux**：落 `$DSH_HOME` 下的同名目录；未设 `DSH_HOME` 时落 `~/.dsh/` 下。

选定后会写入指针文件，之后每次启动按它走，路径不会跳。落在系统盘时日志会提示（重装系统可能丢失），但不阻止使用。**想换位置用「存储设置」页签迁移，不要手动搬库文件。**

### 根目录里有什么

| 文件 / 目录 | 是什么 | 能不能删 |
|---|---|---|
| `memory.db`（含 `-wal` / `-shm`） | **全部记忆都在这里**，单文件 SQLite | 删了记忆就没了；`-wal`/`-shm` 运行时存在，别手动删 |
| `policy.md` | 行为规则，每轮注入 | 删了插件会重建默认份 |
| `state.json` | 项目名 ↔ 目录映射，不含记忆正文 | 删了会重新登记项目 |
| `enhancements.json` | 增强开关配置 | 删了恢复默认关闭 |
| `logs/YYYY-MM-DD.log` | 诊断日志，**不是记忆** | 可以随时删，无自动清理 |
| `_scope-delete-backups/` | 清理工作区前的自动全量快照 + 台账 | **永不自动删除**；要清理自己挑旧的删 |

除记忆根目录外，只有两处小写入：

- **指针文件** `~/.dsh/memory-root.json`：只记根目录路径，不含记忆正文；
- **工作区脚本** `<工作区>/.dsh-fatfishdream-memory/`：派生命令脚本，不是记忆，删掉会重建。

当前根目录位置、库体积构成都能在 GUI「存储设置」页签查看。

### 库里有什么

单库 SQLite（WAL 模式），五张表：

| 表 | 内容 | 注入 | 谁写 |
|---|---|---|---|
| `profile` | 用户画像（跨项目） | 每轮 | 你在 GUI |
| `rules` | 规则与偏好 | 按项目 | 你在 GUI |
| `emotion` | 情绪记录 | 否，也不进检索 | 插件自动 |
| `logs` | 记忆流水 | 否，仅检索 | 模型经 HTTP |
| `archive` | 对话原文逐条留存 | 否，仅 `/archive` | 插件自动 |

**结论层 vs 原文层**：`logs` 是模型整理过的结论，会漏也会错；`archive` 是一条不落的原文，不可变、可追溯。检索默认只查结论层（否则原文会淹没结论），要追溯才走 `/archive`。原文层是后续版本才加的，更早的对话未回填——查不到时应理解为「无此段记录」，而不是「没发生过」。

**库会长大**：主要是 `archive` 只增不减，当前不做自动清理（记忆要完整）。「存储设置」页签会显示体积构成，先看构成再决定要不要清理，不要盲删。

### 安全边界

- 记忆是本机**明文 SQLite**，不上传云端；启动时插件会把记忆目录权限收窄到当前用户，挡住同机其他用户账号。但**以你身份运行的其他程序仍能读到它**——这是本地应用的通用边界，不是本插件特有的缺口。
- 本机 HTTP 接口拒绝跨站网页调用，浏览器里的网页发不出这类请求。
- **不要用编辑器或脚本直接改 `memory.db`**：页结构、WAL 和全文索引会不同步，直写不是「被拒绝」，是损坏数据库。改数据走 GUI 或 HTTP 接口。

| 危险路由 | 需要的请求头 |
|---|---|
| 不可逆操作（清理、迁移、删除、`/entry/upgrade-global` 等） | `x-dsh-memory-intent: 1`（写方法强制；GET/HEAD/OPTIONS 放行，`POST /heartbeat` 仍强制） |

## 备份与迁移

**备份（最稳）**：关掉 DSH，把整个记忆根目录复制走。WAL 模式下运行中单独拷 `memory.db` 可能缺最近的提交——要么连 `-wal` / `-shm` 一起拷，要么整目录复制。

**运行中在线备份**：用 SQLite 的 `VACUUM INTO`，对运行中的库也一致。把下面这段存成 `backup.mjs`：

```js
// 用法：node backup.mjs <记忆库路径> <输出文件>
import { DatabaseSync } from 'node:sqlite'
const [, , src, dst] = process.argv
if (!src || !dst) process.exit(1)
new DatabaseSync(src).exec(`VACUUM INTO '${dst.replace(/\\/g, '/')}'`)
console.log('已备份到', dst)
```

```bash
node backup.mjs "<记忆根>/memory.db" "<备份目录>/memory-backup.db"
```

产物是整理过碎片的干净单文件，可直接拿去恢复。本机 `node` 不在 PATH 时，可用 DSH 自带运行时（`$env:ELECTRON_RUN_AS_NODE = 1` 后用 `& $env:DSH_NODE_EXECUTABLE backup.mjs ...`）。

**换盘（同一台机器）**：用「存储设置」页签的迁移。它会搬文件 → 重新绑定数据库连接 → 更新指针，三步缺一不可；只搬文件不重绑，插件会继续读写旧路径，表现为「迁移后记忆空了」。迁移期间的新写入会自动补进新库，不会丢。

**换电脑**：关 DSH → 整目录复制到新机 → 放到同样的位置（或任意位置后在「存储设置」重新绑定）→ 开 DSH。项目名 ↔ 目录映射里的旧机器路径可能不存在，不影响记忆读写，按需重登记即可。

**误删了一个工作区**：自动快照在 `_scope-delete-backups/`，旁边的 `manifest.jsonl` 台账记着每次删的是哪个项目、删了多少行。只恢复那一个项目需要源码仓库里的恢复工具（不在 npm 包内）；也可以直接让 DSH 里的 AI 帮你从快照恢复——先预览行数、确认后再写入。

**整库回退（最后手段）**：关 DSH → 用备份覆盖 `memory.db`（同时删掉 `-wal` / `-shm`）→ 开 DSH。**代价必须先想清楚**：备份是那一刻的整库快照，覆盖回去会把备份之后**所有项目**的新写入一起退回。只想救一个项目别走这条路；做之前先把当前库再备份一份，留后悔的机会。

## 增强功能（默认关闭）

「增强功能」页签有两组开关，配置存记忆根目录的 `enhancements.json`，**保存后重启 DSH 才生效**——运行中的会话不会因拨动开关而改变行为。

- **工具并发调用**（`batchToolCalls`）：在系统提示里加一段提示，让互不依赖的只读调用尽量同一步发出、多条独立 shell 合并成一次；有依赖或破坏性操作照旧单步。不写对话、不注册工具，关闭时零注入。**PTC 模式（`agentPreset=ptc`）下不生效**：该模式由 `run_code` 内置并发规则负责，本段不注入。
- **禁止等待子代理**（`disableWaitAgent`）：用 DSH 原生 `tools.restrict` 把 `wait_agent` 从工具表隐藏，新会话、恢复会话与子代理都生效。不注册新工具、不改系统提示；只影响 `wait_agent`，`send_message` / `list_agents` / `interrupt_agent` 不受影响。

开关开启但未生效时，健康自检会报告异常；界面会如实提示失败原因，不会假装已生效。

## 常见问题

**会和其他工具/适配器冲突吗？** 不会注册模型工具，不改变请求的 `tools` 数组；只做本地注入、写入和检索。

**装完侧边栏没有入口？** 先看日志的健康检查行，缺哪一项会直接点名；确认已完整重启客户端。

**检索不到某条记忆？** 检索是关键词匹配，不是语义检索，换个说法可能命中不到；也可以到 `/archive` 回溯原文。

**情绪记录为什么搜不到？** `emotion` 表刻意不注入、不进检索，只在 GUI 给你看。

**早期对话没有原文归档？** 原文层是后续版本才加的，更早的对话未回填；「无此段记录」不等于「没发生过」。

**记忆库位置怎么改？** 在「存储设置」页签迁移，不要手动搬库文件。

**插件会在电脑上到处留文件吗？** 记忆集中在一个根目录，另有指针文件和工作区命令脚本，位置都能在「存储设置」查看；诊断日志可删，不是记忆。

**卸载插件会删掉记忆吗？** 不会。卸载、重装都不会删除记忆库；升级时插件会按需自动迁移库结构（建议先备份）。重装后按指针或同名目录自动找回，也可以在「存储设置」重新绑定。只有你主动清理某个工作区，或手动删除根目录文件，记忆才会消失。

**升级要做什么操作？** 不需要。schema 升级由插件自动迁移完成；库版本比插件新时会拒绝打开并提示升级插件，不会静默读错。升级前建议按上文备份一次。

## 已知限制

- macOS / POSIX 有适配分支和回归用例，未在真机验证（权限、APFS、TCC 未覆盖）。
- `archive` 只增不减，暂无保留期与体积上限，用得越久越大。
- 换通道前的历史消息里可能还有旧标记，切过去偶发闪烁；不会再增加。
- 情绪识别基于词典与规则，识别不了客套、压抑、委婉否定。
- 检索为关键词匹配，非语义检索。
- 不支持多实例并发：同时运行两个 DSH 会互相覆盖（不致损坏库）。
- 仅支持站点根部署，不支持子路径挂载。
- 界面语言仅简体中文。
- 模型侧仍可能漏记流水，由补记兜底；补记继承当前模型、看不到工具调用细节。
- `log.ps1` 只在会话创建时检查自愈；手改脚本会被内容比对覆盖。

## English Overview

FatFishDream (`dsh-fatfishdream-memory`) is a local-first long-term memory plugin for DeepSeek Harness (DSH).
It stores user profile, project rules, work logs, and immutable conversation archives in a single local SQLite database (`node:sqlite`), with zero third-party runtime dependencies.
It does not register model tools, avoiding adapter incompatibilities that can reject requests and break sessions.
Requires DSH `>=0.3.0-rc.0`; tested on DSH `0.4.0-rc.2`.

## 许可与衍生

MIT 许可，见 [LICENSE](LICENSE)。

早期版本衍生自 [chidaic/dsh-light-memory](https://github.com/chidaic/dsh-light-memory)（作者 chidaic，MIT）。当前版本在存储架构、写入通道和注入策略上均已重写，代码层面已无关联，差异说明见 [NOTICE](NOTICE)。
