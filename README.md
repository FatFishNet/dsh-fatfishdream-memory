# FatFishDream · 大肥鱼的梦

面向 [DeepSeek Harness](https://github.com/deepseek-ai)（下称 DSH）的长期记忆插件。

让模型在新的会话里仍然记得：**你是什么样的人**、**这个项目有哪些约定**、**上次做到哪儿了**。

仅依赖 DSH 客户端内置的 Node.js 原生 SQLite 模块，**零第三方运行时依赖**。


## 设计取舍：不注册任何工具

本插件**不向模型注册任何工具**。记忆的读写通过四条数据通道完成：

| 能力 | 通道 | 模型侧操作 |
|---|---|---|
| 读 | `systemPrompt.context` 每轮注入结论 | 无需操作 |
| 写 | 工作区脚本 `<cwd>\.dsh-fatfishdream-memory\log.ps1` → 本机 `POST /api/dsh-memory/log` | 一行命令 |
| 查 | 本机 HTTP 接口 | 用 pwsh 发一次请求 |
| 情绪 | 插件监听用户消息自动记录 | 无感知 |

**为什么不注册工具**：工具 schema 会进入每次请求的 `tools` 数组。而**反向代理适配器
本身也是一个可替换的插件**（DSH 的「一切皆插件」——`llm-streaming` 的 provider/adapter
那一层）——当前使用的这个适配器（已实测 WorkBuddy）不认 `tools` 数组，会以「参数结构
不符合要求」为由**拒绝整个请求**，导致该 profile 下所有会话无法发送消息。本项目因此
实际中断过两次，每次都要手动卸载插件才能恢复。

> ⚠️ 准确地说：**这是「选用了哪个适配器」的问题，不是 DSH 协议禁止注册工具。**
> DSH 允许注册工具（`tools` 是每轮请求的正式字段），换一个认 `tools` 的 adapter
> 就能绕过去。本插件选择不注册，是为了**在当前这台机器的适配器下也不会拖垮会话**，
> 而不是因为「DSH 不让」。

所以这里的取舍很明确：

> **放弃工具调用能力，换取「不因自身原因导致会话不可用」。**

---

## 写入通道的演进（这一段是本版最重要的变化）

### 早期做法：正文标记

模型在回复正文里内嵌一段标记，插件监听 `session/event` 解析后落库：

```
<!--mem-log topic=开发日志 summary=修好并发写库丢失 keywords=FTS｜bm25
正文写在这里
-->
```

功能上是通的，但它有一个**无法回避的副作用**：标记必须出现在正文里。于是界面上
只剩两种结局，二选一：

- **不擦除** → 标记永久占屏。窗口缩小时正文被挤掉，用户原话：
  「*我甚至看不到你回复的正文，全是流水占了大半屏幕*」。
- **擦除** → 标记被流式渲染显示后再抹去，表现为**闪烁**。用户原话：
  「*现在选择擦除后，开始闪了*」。

前五代擦除器都在「怎么擦得更隐蔽」上打补丁，结果分别栽在：跨段正则误伤说明文字、
`display:none` 包裹导致内容永久消失、`el.remove()` 触发 React 重建后反复闪、
全局 CSS `!important` 打断其他面板的滚动条。

**病根不是「怎么擦」，是「标记根本不该出现在正文里」。**

### 现在：工作区脚本 `log.ps1`（内部走 HTTP）

2026-11-18 起，插件在每个工作区生成 `.dsh-fatfishdream-memory\log.ps1`；模型只需执行
`& .\.dsh-fatfishdream-memory\log.ps1 "一句话结论"`。脚本把 `cwd` / `sessionId` / UTF-8 /
`Content-Type` / POST 方法固化后，再请求本机 `POST /api/dsh-memory/log`。
下面是脚本内部调用的 HTTP 形态（脚本不可用时的退化通道），标记不进正文：

```powershell
Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" `
  -ContentType 'application/json' `
  -Body (@{
    text      = '正文'
    sessionId = $env:DSH_SESSION_ID
    cwd       = (Get-Location).Path
  } | ConvertTo-Json)
```

`topic` 与 `summary` 可省（分别补「开发日志」、从正文截取），完整参数见包内 README。

**三重收益**：

1. **不占屏** —— 正文里没有标记，界面干净。
2. **不闪烁** —— 没有东西需要擦除。
3. **更省 token** —— 一条长标记约 300~600 token，且会**永久留在会话上下文**里。
   按 10 轮算就是几千 token 的纯开销，现在归零。

标记通道**保留作为兜底**：HTTP 不可用（端口变化、接口异常）时可退回写标记，
插件照常解析入库。两条通道通一条就够。

---

## 安装

```bash
# npm 安装（推荐）
dsh plugin --profile <profile> add dsh-fatfishdream-memory

# GitHub 安装（插件位于仓库子目录，用 #path: 指定）
dsh plugin --profile <profile> add "git+https://github.com/FatFishNet/dsh-fatfishdream-memory.git#path:/dsh-fatfishdream-memory"

# 本地安装
dsh plugin --profile <profile> add <clone 路径>/dsh-fatfishdream-memory
```

安装后须**完整重启 DSH 客户端**。禁用再启用**不能替代重启** —— `client.js` 是
浏览器模块，禁用/启用不会触发它重新加载。

安装成功的判据是日志出现：

```
[health-check-verdict] 通过：13 项全部就位
```

十三项为：五个事件监听（`session/event` / `tools/result` / `agent/turn-stopping` /
`agent/created` / `agent/pre-step`）、注入层、`/memory` 命令、HTTP 路由、
库可读、根目录可读、根目录可写、两个增强检查
（`enhancement:batchToolCalls` / `enhancement:disableWaitAgent`）；
SQLite 是唯一存储；库不可用时 `db:readable` 为 `ok:false`（正常 13 项不缩水），显式配置的 root 被忽略时条件追加第 14 项 `config:root-ignored`。
任一缺失会在日志里列出失败项 —— 这是排查「DSH 升级后插件静默失效」的第一现场。

> ⚠️ **判据是「全部就位」这个措辞，不是那个数字** —— 项数会随后续版本增减。
> 拿项数当判据，会在某次版本变化后被自己误导（文档里曾长期写 10 项，实际一度已是 11 项，现为 13 项）。

---

## 九个页签

侧边栏「大肥鱼的梦」入口展开后：

| 页签 | 用途 |
|---|---|
| 用户画像 | 跨项目的事实与偏好 |
| 规则与偏好 | 按项目维护的约定，可按项目/类型筛选 |
| 情绪记录 | 插件自动记录，可人工修正误判 |
| 记忆流水 | 模型写入的工作日志，按项目与时间筛选 |
| 工作区改名 | 改名或合并：选源 → 预览数据量 → 确认 → 执行并比对迁前迁后 |
| 工作区清理 | **彻底删除某个工作区的全部记忆**（不可逆，默认关闭） |
| 收尾语 | 每轮固定结尾语句 |
| 存储设置 | 记忆根目录迁移、库体积构成 |
| 增强功能 | 两组，均默认关闭、重启 DSH 后生效：①「工具并发调用」提示段（`batchToolCalls`）；②「禁止等待子代理（wait_agent）」（`disableWaitAgent`，从工具表隐藏 wait_agent，不注册工具、不改系统提示）；后续增强项往下排 |

---

## 存储

单库 SQLite（`<记忆根目录>/memory.db`，WAL 模式），四张业务表 + 一张原文层：

| 表 | 内容 | 是否注入 | 写入方 |
|---|---|---|---|
| `profile` | 用户画像（跨项目） | 是，每轮 | 用户在 GUI |
| `rules` | 规则与偏好（含 `scope` / `kind`） | 是，按项目 | 用户在 GUI |
| `emotion` | 情绪记录 | 否，也不进检索 | 插件自动 |
| `logs` | 记忆流水 | 否，仅检索 | 模型经 HTTP |
| `archive` | user/assistant 原文逐条留存 | 否，仅按 `/archive` 回溯 | 插件自动 |

**结论层 vs 原文层**：`logs` 是模型整理过的结论，会遗漏也会误判；`archive` 是
一条不落的原文，不可变、可追溯。检索默认只查结论层（原文会淹没结论），
需要回溯时走 `/archive`。

> `archive` 自 2026-11-14 04:45（v4）起才有，此前对话未回填。
> 查不到时应说「无此段记录」，而不是「未发生过」。

`emotion` 是唯一**既不注入也不进检索**的表 —— 它只给用户自己看。
搜不到情绪记录是设计如此，不是失效。

根目录选址、FTS 设计、备份迁移、体积构成详见
[`dsh-fatfishdream-memory/STORAGE.md`](dsh-fatfishdream-memory/STORAGE.md)。

---

## 模型侧用法

### 写流水

见上文「现在：工作区脚本 `log.ps1`（内部走 HTTP）」。只接受 `POST`，返回 `{ok, id, scope, bytes, summary, topic, scopeFrom, streakCleared, turn, turnWrites}`。

| 参数 | 约束 |
|---|---|
| `text` | **必填**，为空返回 400 |
| `topic` | **14 个分类之一**，封闭集合；非法值返回 400 且不写入 |
| `summary` | ≤35 字；超出会截断（HTTP 路径静默截断；仅标记通道记 `summary-truncated` 诊断） |
| `keywords` | 全角竖线 `｜` 分隔；无名词写 `无` |
| `scope` | 可省，省略时按 `cwd` 解析 |
| `cwd` | **目录必须真实存在**，否则 400（防止写错路径凭空造出假工作区） |
| `sessionId` | 建议传。不传会影响本轮写入计数（`turnLogWrites`）与补记判定；运行时「连续未写」提醒已关闭（`WRITE_FAIL_NUDGE_ENABLED = false`） |

14 个 topic：开发日志 / 技术讨论 / 构建/编译 / 注入/预算 / 插件/装载 / 路径/沙箱 /
格式/编码 / 文档/行号 / 情绪判据 / 用户画像 / 数据清理 / GUI/界面 / Git / 闲聊

### 查记忆

```powershell
# 结论层检索（scope 必填，缺省返回 400）
$env:DSH_WEB_URL/api/dsh-memory/search?q=<关键词>&scope=<项目名>&summary=1

# 按 id 取全文（table 必填，四表 id 各自编号）
$env:DSH_WEB_URL/api/dsh-memory/entry?id=<id>&table=<table>

# 原文层回溯
$env:DSH_WEB_URL/api/dsh-memory/archive?scope=<项目名>&q=<关键词>&limit=50
```

| 端点 | 返回字段 | 说明 |
|---|---|---|
| `/search` | `hits` | 仅结论层（流水 / 规则 / 画像） |
| `/archive` | `rows` | 仅原文层，分页 `limit` / `offset` |
| `/entries` | `entries` | GUI 分页，`table` 必填 |
| `/entry` | `entry` | 按 id 取单条，须带 `table` |

**端口每次启动都变**，必须读 `$env:DSH_WEB_URL`，不要硬编码。

结论层检索为**三表轮流取样**（`profile → rules → logs`），表内按相关度排序。
同一张表连续出现属正常，不是排序异常。

### 写入（兜底）：正文标记

HTTP 不可用时使用。参数顺序固定 `topic` → `summary` → `keywords`，且与 `topic`
同行 —— 顺序颠倒时后续参数会被前一参数整段吞并，**且不报错**。

三条禁止写法（`node --check` 查不出）：

| 禁止 | 后果 |
|---|---|
| 写 `<!--/mem-log-->` 这类闭合标签 | 不会被剥离，永久入库并逐轮注入 |
| 开标签自带 `-->` 后再加闭合标签 | 同上 |
| 整条压成一行 | 正则不匹配，**整条静默丢失**，零报错 |

---

## 漏记兜底：自动补写（1.4.0 新增）

**这套系统唯一的失效方式是「模型忘了写流水」，而它没有任何症状。**

日志干净、界面正常、`health` 全绿 —— 只是那段记忆不存在，而且没人知道它本该存在。
硬约束 15 因此把它归为**数据丢失**，不是体验问题。

1.4.0 加了一条兜底链路：

```
turn/end  →  判定本轮没写（turnLogWrites + logRouteHits 双判据）
          →  llm.prepareCall() 直接问模型「这一轮该记什么」
          →  POST /api/dsh-memory/log（带 backfill:true，不占轮次记账）
```

| 项 | 说明 |
|---|---|
| 模型 | 继承你当前选的那个（`agentDefaultModel.currentSelection()`），不额外配置 |
| 耗时 | 实测约 **2 秒**，异步执行，**不阻塞对话** |
| 内容 | **模型产出**。插件只负责把文本 POST 进库 |
| 失败 | 包在 try 里，只写诊断日志，**绝不影响主会话** |
| 重试 | 5xx / 429 / 网络异常可重试；4xx（请求本身错了）不重试 |

**为什么不用子代理**（第一版是，实跑成功 6 次后废弃）：
266 行实代码里 **130 行在处理子代理的副作用**（名额上限 / 防递归 / 引号转义 / dispose 泄漏），
且与用户正常委派**共用同一个 8 格名额池**。换 `prepareCall` 后这四类问题一个都不存在，
单次耗时从 5~11 秒降到 2 秒。

**怎么确认它工作过**：

```
2026-11-21T13:58:06.136 [backfill-done] {"id":1268,"durationMs":2441,"text":"…"}
```

---

## 情绪捕获

插件自动识别并记录用户消息中的情绪，模型无感知。

- 六个类别：爱意 / 夸赞 / 吐槽 / 友善 / 喜悦 / 低落
- 判定 = 情感词典打分 + 否定 / 程度 / 转折规则 + 反讽检测 + 后置限定词降权
- 命中即记：逐条入库，`confidence` 只标强（≥0.62）/ 弱，**不按阈值丢弃**
- 只处理真实用户消息（代码块、行内代码、被讨论的引号内容、URL 不计入）
- 不注入、不进检索，仅供用户在 GUI 查看

> **为什么「命中即记」**：误判可以靠 `archive` 原文追溯，漏判则永久丢失。
> 修正误判通过扩充复合词词典实现，不退回按阈值丢弃。
>
> 后置限定词：`modifierBefore()` 只能看命中词**前面** 3 个字，而中文的
> 「一半 / 一点 / 部分」大量出现在**后面** —— 于是「成功了一半」曾按 0.8 强置信
> 记成喜悦。现在补 `limiterAfter()` 看词后（一半/部分→0.45，一点/一些→0.5，
> 只降不升）。

---

## 开发

改动前先读 [`docs/项目地图.md`](docs/项目地图.md)（函数在哪、谁调谁、改哪影响什么）。

```
FatFishDream/
  dsh-fatfishdream-memory/   插件本体（可独立安装）
    index.js                 Host：注入、情绪、写入通道、归档、HTTP 路由、健康自检
client.js                Client：侧边栏入口 + 九页签面板 + 标记擦除器
    db-schema.mjs            schema 定义 + 迁移 + FTS 辅助
    db-store.mjs             存储适配层
    cordis.patch.yml         bundle patch（各段预算）
  docs/                      开发文档（地图 / 维护手册 / 决策 / 测试）
  _dbpreview/                回归测试与变异测试
  _dbbackup/                 真实库备份（回退点，不可删）
```

硬约束清单见 [`AGENTS.md`](AGENTS.md)，踩过的坑见
[`docs/DECISIONS.md`](docs/DECISIONS.md)。

### 测试

```powershell
$node = "D:\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
$env:DSH_BASE = $env:DSH_WEB_URL
& $node _dbpreview\run-all.mjs          # 全量回归
& $node _dbpreview\meta-mutation-test.mjs --dry-run   # 先看变异锚点是否全匹配
```

**变异测试会临时改坏生产文件**，跑之前先看 `--dry-run`，且工作区应干净。
完整清单见 [`docs/TESTING.md`](docs/TESTING.md)。

---

## 当前状态

| 项 | 值 |
|---|---|
| 包版本 | `1.4.8`（MIT） |
| schema | v6 |
| 代码规模 | `index.js` **约 1.39 万行** / `client.js` 约 3980 / `db-store.mjs` 约 2590 / `db-schema.mjs` 约 650。⚠️ **不写死精确行数** —— 它每次改代码都会漂，且没人会记得同步（2026-12-15 实测本行原本写 9700/2800/1800/520，实际已是 11438/3403/2129/564，**四个数全偏**）。要精确值：`(Get-Content <文件>).Count` |
| HTTP 路由 | 27 条 |
| 回归测试 | **N 个脚本 + 47 个变异**（锚点须 47/47 匹配，真跑全 KILLED）。⚠️ **脚本数不写死** —— 2026-11-29 是 88，但随时会变（这行曾写「80」，两轮改动后就成了假话），**唯一真相是 `run-all.mjs` 的 `SCRIPTS` 数组**（`node _dbpreview/run-all.mjs` 最后一行会报 `TOTAL=N`，2026-12-30 实测 **182**） |
| 每轮注入 | **6~8 KB**（`injectedBytes` 实测 6037~8153，1434 个样本；随记忆数据量浮动，**不是固定值**） |
| 第三方依赖 | 零（仅 Node 内置模块） |
| 平台 | Windows 已实测；macOS / POSIX 有平台分支与 43 条回归（`selfcheck-posix-paths` 36 + `faultinject-posix-paths` 7），**未在真机验证** |
| 宿主兼容 | **DSH 0.4.0-rc.2 已实测（2026-12-30）**；`engines.dsh` 要求 `>=0.3.0-rc.0`（**DSH 0.2.2 及更早会被拒绝安装**）。**只适配 DSH 0.3.0 及以上**；1.4.5 是最后一版「代码同时兼容两代宿主」的版本，之后不再保留旧宿主兼容代码 |
| 健康自检 | 启动后核验 13 项挂载点（5 个事件 + 注入 + 命令 + 路由 + 库 + 根目录可读 + 根目录可写 + 两个增强检查 `enhancement:batchToolCalls` / `enhancement:disableWaitAgent`）；SQLite 是唯一存储，库不可用时 `db:readable` 为 `ok:false` 但**总项数仍是 13**（不会缩水成 12）。显式配置的 root 被忽略时条件追加第 14 项 `config:root-ignored`（`ok:false`，经 `/state.health` 与面板可见）；`registrationErrors` 在 `/state` 的 health 里可见。⚠️ 项数随后续版本增减，**判据是「全部就位」这个措辞，不是那个数字** |
| 覆盖度 | 顶层函数 **201/273 被回归真正执行**（另有 51 个只被按名定位、21 个零覆盖 —— `meta-audit-coverage.mjs` 现算，2026-12-30 实测）。⚠️ 这个数**每次加删函数都会变**，以脚本现算为准 |

### 相对 1.4.7 的变更（1.4.8，2026-12-30）

> **本版是 2026-12-27～30 的全量代码审计与两批复查修复，没有新增功能或开关；schema 仍是 v6，无迁移，升级无需任何操作。** 路由仍 27 条；`engines.dsh` 仍为 `>=0.3.0-rc.0`；DSH 0.4.0-rc.2 已实测（四层确认、health 13/13）。

| 类别 | 内容 |
|---|---|
| **安全与边界加固** | 标记通道两端统一为行首严格 `<!--mem-log`（服务端保持 5 捕获组，流式/CRLF 一致）；危险路由改方法级意图头（写方法需 `x-dsh-memory-intent: 1`，`POST /heartbeat` 仍强制）；`resolveRealPath`/`assertNoPathLinks` 拒绝符号链接与 junction，`moveProject` 拒绝 UNC，`resolveRoot` 拒绝 Windows 相对路径与 `~foo`；目录权限只授当前用户 F 并加真读校验/回读重试/失败快照回滚；补 scope、会话与 backfill nonce 校验 |
| **数据、迁移与记账** | `migrateRoot` 增加 `.dsh-migrate-journal.json` 日志、启动恢复与 `.dsh-migrate-in-progress` 哨兵安全重试；`state.json` 损坏显式降级；FTS 脏行自愈；开库失败先关句柄、事务统一 helper；写入记账统一 `recordTurnLogWrite`，`collectTurnTexts` 按真实 seq 取本轮文本，会话 Map 统一清理并设容量上限 |
| **情绪与归档** | 修正 `不太`、礼貌语与否定语境的情绪判据；附件/图片消息在 `archive` 写带 `role` 的占位而非丢弃；启动期「指针根 ≠ 配置根」记录 `root-pointer-config-mismatch` 并在 `/state` 暴露 |
| **接口与行为变化** | `/root/move` 配置写失败不再回滚：返回 `200`、`ok:true`、`configWritten:false`、`needsRestart:true` 与四要素 warning；`/state` 新增 `heartbeatMaxBytes` / `pointerRoot` / `rootIgnoredReason`，显式 root 被忽略时条件追加第 14 项 `config:root-ignored`；6 个只读路由库不可用时统一 503；`/entry/topic` 单条 404 与批量零部分写入一致；`/search` 显式拒绝 `topic` 参数，`/entries` 与 `/archive` 空查询不再退化成全量；`/log` 增加会话格式与生命周期门 |
| **GUI / 客户端** | 修复请求竞态与过期响应覆盖；补非流水页截断提示、页码钳制、scope 选择失效回退、`loadInfo` 三态、操作提示不被 `load()` 清掉、确认态随预览/武装失效重置、心跳按 UTF-8 字节限额、根目录占位符由 `overview().dirName` 派生、`DOMContentLoaded` 清理、码点预算截断与 `summary` 兜底对齐 SQLite |
| **回归与文档** | 测试脚本 125 → **182**（净增 57：56 个 `selfcheck-audit-*` + `faultinject-migrate-sentinel`），15 个既有 `faultinject-*` 改临时副本模式，47 个变异锚点全匹配，`run-all` **TOTAL=182 FAIL=0**；`docs/项目地图.md` 升 v61、`docs/TESTING.md` / `TESTING-INDEX.md` 同步；`docs-dsh-api/v0.4.0-rc.2` 归档 353 文件 |

### 相对 1.4.6 的变更（1.4.7，2026-12-24）

> **本版新增增强功能第二组「禁止等待子代理（wait_agent）」，并修复并发写入、改名状态同步、文件缓存与空查询等一批静默缺陷。**
> **schema 仍是 v6，无迁移，升级无需任何操作。** 新增 1 组增强功能（默认关闭、重启后生效）；无新增路由（仍 27 条）。

| 类别 | 内容 |
|---|---|
| **新增：增强功能②「禁止等待子代理（wait_agent）」** | 第 9 页签新增第二组，开关 `disableWaitAgent` 默认关闭，配置存 `<记忆根>/enhancements.json`，**保存后重启 DSH 才生效**。开启后新会话、恢复会话与子代理都不再向模型提供 `wait_agent`（用 DSH 原生 `tools.restrict({ deny: ['wait_agent'] })` 从工具表隐藏；**不注册工具、不改系统提示**）；只影响 `wait_agent`，`send_message` / `list_agents` / `interrupt_agent` 与后台任务 `job_output` 不受影响 |
| **新增：接口与健康项** | `GET /enhancements` 增加 `disableWaitAgent` 组（`enabled` / `effective` / `restartRequired` / `error` / `agentsRestricted` / `agentsScopeReady`）；`POST` 接受 `{batchToolCalls?, disableWaitAgent?}`（`{enabled}` 仍是 `batchToolCalls` 旧别名）；健康自检 **11 → 13 项**，`/state` health 增加 `registrationErrors` |
| **增强功能：状态与失败语义** | `disableWaitAgent.effective` 初值 `false`，agents 服务注入就绪且零失败才 `true`，失败 sticky 到重启；`batchToolCalls.restartRequired` 改为「保存值 ≠ 装载值」；清理改用 `agent.ctx.effect`；迁移前等待在途增强写、窗口内 POST 409；读盘错误不覆盖配置；GUI `sectionError` 改从响应顶层读取，并新增「仍有 N 个 agent 保持限制至重启」「尚未确认生效」中间态 |
| **加固：`/enhancements` POST** | 输入错误按内部 `code` 映射：非 JSON / 非对象 400、超 8MB 413（响应体为 `{ok:false,error}`）；`null` / 数组等非对象 `enhancements.json` 标 `corrupt:true`，POST 干净配置可覆盖修复 |
| **修复：并发请求被误拒** | `serialize` 串行队列改用 `AsyncLocalStorage` 区分「同执行链重入」（立即报 `SERIALIZE_REENTRY`，防永久死锁）与「合法并发」（正常排队）；重入日志的 `at` 改取调用方栈帧 |
| **修复：改名「假成功」** | `/scope/rename` 在库已改名但 `state.json` 同步失败时，原来只 warn 并返回 200；现在返回 HTTP 500 `partial:true`（`renamed` / `stateSynced:null` / `stateSyncError`），GUI 红字报错并刷新真实列表 |
| **修复：写盘后读到旧缓存** | `atomicWrite` 写完即清 `syncCache`（`state.json` / `policy.md` / `enhancements.json`），同 size 同 mtime 的陈旧缓存条目不再生效 |
| **修复：空查询退化成全量** | `/entries`（须带 `table`）与 `/archive` 的 `q` 为空白或含 `\0` 时，由「匹配器为空就返回全量列表」改为「返回空结果」（不传 `q` 仍不筛选） |
| **修复：迁移 / 删除并发互斥** | `/root/move` 增加迁移中 409 `ROOT_MOVE_IN_PROGRESS`；`/root/move` 与 `/scope/delete` 的忙标志改为只有认领者在 `finally` 复位，409/400 早退请求不再误清别人持有的锁 |
| **回归** | 脚本 118 → **125**（12-22 补入 2 个增强功能回归脚本 + 本轮新增 5 个），`run-all` **TOTAL=125 FAIL=0**；47 个变异锚点全匹配 |

### 相对 1.4.5 的变更（1.4.6，2026-12-18）

> **本版主线：新增第 9 页签「增强功能」（第 1 组「工具并发调用」）+ 收缩为只支持 DSH 0.3.0 及以上。**
> **schema 仍是 v6，无迁移，升级无需任何操作。** 增强功能默认关闭，需要用户在 GUI 手动开启并重启 DSH。

| 类别 | 内容 |
|---|---|
| **新增：增强功能页签（第 9 个，id `enhance`）** | 页内第一组标题「工具并发调用」（后续增强项往下排），总开关 `batchToolCalls`，默认关闭；配置存 `<记忆根>/enhancements.json`。**开关改动保存后重启 DSH 才生效**，运行中的会话提示前缀不因拨动开关而改变 |
| **新增：工具并发调用提示段** | 开启后注册 `systemPrompt.section`（`fatfish:batch-tool-calls`，order 9500）：互不依赖的只读调用尽量同一步发 3–5 个、多条独立 shell 合并成一次（要拿两条结果用 `;` 或分开调用，只有后一条依赖前一条成功时才用 `&&`）；有依赖、同文件 edit、read→edit、破坏性操作照旧单步。**不写对话、不注册工具**；关闭时零注入 |
| **新增：`GET/POST /api/dsh-memory/enhancements`** | 读/写开关。GET 同时返回保存值与当前进程实际生效值（`restartRequired`）；POST 只接受布尔 `enabled` |
| **增强功能页签注脚（实测）** | 同一组 4 个 read 调用：并发 1 步 / 2 次请求 53,567 输入 token（缓存命中 20,992）、输出 726；串行 4 步 / 5 次请求 128,805 输入 token（缓存命中 108,800）、输出 768 → 省 75,238 输入 token（约 58%），输出仅差 42；注入段约 147 token/步，属于输入侧，命中缓存后成本更低 |
| **兼容：只适配 DSH 0.3.0 及以上** | 删掉增强功能里 `systemPrompt.section` 缺失的老宿主守卫（`effective:false` + `sectionError` 语义不变）；更新 README 当前兼容说明与 `tool-c1-probe-static` 的旧文档路径；`engines.dsh` 保持 `>=0.3.0-rc.0`；`docs-dsh-api/v0.2.2-rc.5/` 仅留作历史对照 |
| **回归** | `selfcheck-enhancements`（42 断言 + 2 个故障注入）；脚本数 117 → **118**；`run-all` **TOTAL=118 FAIL=0** |

### 相对 1.4.4 的变更（1.4.5，2026-12-15）

> **本版主线：补齐「在旧宿主与新宿主上都不出错」的兼容面，并清掉五处会静默丢数据/静默失败的缺陷。**
> 外加一处 PS 5.1 兼容批量修复（Windows 测试机上 `log.ps1` 跑不起来的三层原因）。
> **schema 仍是 v6，无迁移，升级无需任何操作。**

> ⚠️ **兼容性说明（本版是最后一个「双宿主」版本）**
> 1.4.5 的**代码**同时兼容 DSH `0.2.2-rc.5` 与 `0.3.0-rc.2` —— 两者都实测可用。
> 但**安装声明已经收紧**：`engines.dsh` 现在是 `>=0.3.0-rc.0`，**0.2.2 及更早会被拒绝安装**。
> 也就是说「代码还能跑」与「允许你装」是两回事：保留双兼容代码是为了**开发机升级窗口**不中断，
> 而不是承诺继续支持 0.2.2。仍停留在 0.2.2 的用户请固定使用 **1.4.4**。

| 类别 | 内容 |
|---|---|
| **修复：GUI 编辑情绪正文必 400** | 更新正文时对非 `logs` 表写死了 `SELECT text,topic`，而 `emotion` 表没有 `topic` 列 → 语句先抛错。现按实际列查。回归 `selfcheck-emotion-updatetext`（21 断言 + 变异） |
| **修复：purge / 硬删除遇到 FTS 脏行会卡死** | 两处直接调 `removeFts` → 换成 `removeFtsRowSafe`。否则索引里存在脏行时，删除操作会一直失败。回归 `selfcheck-fts-safe-delete`（56 断言，还原旧代码必红） |
| **修复：补记兜底的「可重试」其实没有重试路径** | 瞬时失败的那一轮会**永久丢失**。现加 `scheduleBackfillRetry`（最多重试 2 次、60s 延迟泵、`notBefore` 闸门），超限留 `backfill-gave-up` 痕迹。断言 43 → **126** + 5 变异 |
| **加固：`/entry/upgrade-global` 补入危险路由闸门** | 「把项目规则升级为全局」影响**所有项目**的注入且不可逆，此前不在危险清单。现要求意图头 + GUI 二次确认（危险路由 10 → 11 条） |
| **修复：`log.ps1` 在 Windows PowerShell 5.1 下跑不起来（三层原因）** | ①**BOM**：无 BOM 的 `.ps1` 被 5.1 按 ANSI 解码，中文注释直接 ParserError → 模板首字符加 BOM，`verify-eol` 新增第 ④ 段守着<br>②**请求体编码**：5.1 传字符串 body 按 ANSI 编码，中文全变 `?`、中文 topic 被 400 拒收 → 改发 UTF-8 字节<br>③**完整性级别**：DSH 沙箱给工作区打 `Low` 标签，5.1 在 `RemoteSigned` 下**拒绝执行 Low IL 的未签名脚本**（PS 7 不检查，所以「本机能跑、测试机不能跑」）→ 两条创建分支都抬到 `Medium`，且**每次真读**（缓存版会让「外力降回 Low 后再也不抬」且日志说谎，已否决）。**这就是硬约束「派生脚本三条硬前提」的由来** |
| **修复：icacls 判据依赖英文输出** | 抽 `parseIntegrityOutput`（英文文案 + SID 双判据），当前行为一字不差。`selfcheck-script-integrity` 26 → **58** 断言 |
| **性能：擦除器 O(n²) 回溯** | `MEM_STRIP_RE` 加同口径阻断 + `{0,5000}?` 上界；20000 行极端密度 **1004ms → 1.00ms**，合法形态 30/30 逐字节等价 |
| **性能：`agent/created` 同步 icacls ~26ms × N** | 改真异步 + fire-and-forget；**「每次真读」一字未动** |
| **性能：`readHeartbeat` 裸读盘 80.8µs/条** | 换 `readCached` → **6.8µs**；ENOENT 显式抛回以保诊断 |
| **适配：DSH 0.3.0 路由鉴权** | 注册路由时显式声明 `auth: 'anonymous'`。该字段 0.2.2-rc.2+ 才有，默认 `required`；0.3.0 起不声明则**无凭据的本机 HTTP 调用被拒**（测试机 VM 实测 401，导致模型写不进流水）。属「超集字段」：0.2.2-rc.5 忽略之，实测无害。来源校验与危险路由意图头不变 |
| **新增回归与故障注入** | `selfcheck-route-hardening`（76 断言，含真实删除路由的令牌重放/TOCTOU/UNC 拒绝）、`faultinject-route-hardening`（6 变异全部 KILLED）。回归面 110 → **117** 脚本 |

**说明**：本版两项修复（损坏 `state.json` 后的 policy 静默重建、删除令牌的错误提示顺序）
都没有放宽任何安全闸 —— 令牌仍是一次性、指纹仍有效、TOCTOU 仍返回 409。
完整记录见 [CHANGELOG](CHANGELOG.md) 1.4.5 一节。

### 相对 1.4.3 的变更（1.4.4，2026-12-12）

> **本版主线：给「删掉一个工作区」这件事做了一条带四道闸、可备份、可恢复的完整链路。**
> 外加三处修复：WAL 不再无限膨胀、`logs` 检索权重归位、库不可用时的文案不再误导。
> **schema 仍是 v5，无迁移，升级无需任何操作。**

| 类别 | 内容 |
|---|---|
| **新能力：工作区清理（GUI 第 8 页签）** | 把某个工作区在 `rules` / `logs` / `archive` 三表里的行**物理删除**（`archive` 原文层是全系统**唯一**能删原文的入口）。`profile` / `emotion` 无 scope 列**不动**，`__global__` 全局规则**保留**。默认**锁定**，页签点【开启删除功能】解锁 **10 分钟**，超时自动锁回，锁定态下删除一律 **403**。**四道闸**：解锁门 → 一次性令牌（5 分钟、绑行数指纹）→ 双确认（手输 scope 名 + 当前**合计行数**）→ 共用同一 scope 的目录**标红**。删前 `VACUUM INTO` 全量备份到 `<记忆根>/_scope-delete-backups/`，**永不自动删**。⚠️ 解锁接口与 `/purge` 同级，只防同源页面误触，**挡不住本机任意进程** —— 这是便利换来的取舍 |
| **新工具：从备份恢复单个工作区** | `_dbpreview/tool-restore-scope.mjs` + 包内 [`RESTORE.md`](dsh-fatfishdream-memory/RESTORE.md)：**只把某一个 scope 的行搬回去**，不动其他工作区（区别于 `STORAGE.md` 里「整库覆盖」的老建议）。三个限制：① 重新 INSERT 后 `id` 会变（靠 scope+ts 关联，功能无影响）② 必须重建 FTS（工具已自动做）③ `state.json` 的项目登记**不会自动补回** |
| **修复：WAL 文件不再无限膨胀** | `memory.db-wal` 原来会永久停在历史峰值（2026-12-11 实测：文件 36.20 MB，里面只有 **2.68 MB** 是有效帧，其余是废弃帧）。`openMemoryDb()` 加 `PRAGMA journal_size_limit = 4 MB`，SQLite 在后续 checkpoint 完成后自动截回（实测 19.70 → 4.00 MB）。只在**大事务把峰值顶高之后**才有价值，小事务本来就稳在 4 MB |
| **修复：`logs` 检索权重把 keywords / summary 弄反** | `LOGS_BM25` 按列位实际把 summary 权重给了 3、keywords 给了 2，与设计决议（keywords 3 / summary 2）相反。已改回 `2.0, 3.0, …`。只影响 `logs` **同表内**英文排序；中文查询只命中 `seg` 列，日常感知不到 |
| **修复：库不可用时的提示不再误导** | 数据库打不开时，日志与约 17 处文案仍写「回退到文件存储」—— 而文件式记忆 2026-11-13 已删除，此时记忆**完全不可用**。统一改为「记忆库不可用（文件式记忆已移除，不会回退）」 |
| **加固：`/log` 请求体** | 加 8MB 上限（流式早停）；坏 JSON / 非对象 body 显式返回 **4xx**（原先会被 catch 成 500） |

**说明**：本版的「工作区清理」做了两轮独立审计（安全面 / 数据面），高危项已全部修复，
但仍留两条**如实记录**的边界（行数指纹抓不住「换掉中间某行、头尾 id 不变」；VACUUM
失败的界面表现未实测）。完整说明见 [CHANGELOG](CHANGELOG.md) 1.4.4 一节与包内 README。

### 相对 1.4.2 的变更（1.4.3，2026-12-04）

> **本版主线：补「谁能碰到记忆库」。**
> 1.4.2 修的是「网页能不能调本机接口」，这一版补的是**同机用户**与**不可逆操作**两层。

| 项 | 以前 | 现在 |
|---|---|---|
| 记忆目录权限 | Windows 继承出来的默认 ACL：`BUILTIN\Users: 读` + `Authenticated Users: 改` —— **同机任何用户账号都能读走全部对话原文** | 启动时收窄到「只有当前用户」，`memory.db` / `-wal` / `-shm` 一并处理 |
| 不可逆操作（`/purge`、`/root/move`、`/scope/rename`、`/entry/delete`、`/vacuum`、`/project/move`、`/entry/upgrade-global`） | 同源页面即可触发，一次误触就是不可逆的损失（删改丢数据；把项目规则升成全局则影响所有项目的注入） | 要求 `x-dsh-memory-intent: 1`；跨站 fetch 会因 CORS 预检失败而发不出 |

**边界说清楚**：NTFS 的 ACL 认用户不认程序，所以以你身份运行的其他程序仍能读这个库 ——
这是本地应用的通用边界。记忆库是明文 SQLite，DB Browser 之类的工具能直接打开它。
详见包内 README 的「1.4.3 更新了什么」。

### 相对 1.4.1 的变更（1.4.2，2026-12-03 ~ 12-04）

> **本版主线：把两个「知道它存在、但一直没修」的老缺陷修掉了。**
> 一个会丢数据（迁移窗口），一个关系到能不能在插件市场上架（HTTP 路由无访问校验）。
> **schema 仍是 v5，无迁移，老用户升级无需任何操作。**
> 回归脚本 **88 → 90**，全量 **90 项 FAIL=0**。

| 类别 | 内容 |
|---|---|
| **修复：迁移窗口丢数据（待办 B）** | `/root/move` 里 `migrateRoot`（定格快照）与 `rebindDbStore`（切库）之间有一段窗口，期间 `dbStore` 仍闭着旧库，写只落旧库；新库是旧快照 → 那几条**不在新库**，且**不报错**。`archive` 原文层**不可再生**。修法：窗口内**写穿旧库 + 记重放账**，切库后逐条补进新库。崩溃也不会丢（已在旧库）。守住的是 `selfcheck-migrate-window.mjs`（42 条，含真并发段与反向验证） |
| **修复：HTTP 路由无访问校验** | `webServer.register` 挂上去的路由**默认不过** Connection 的来源校验 —— 任何网页都能 `fetch` 本机接口读写整个记忆库（实测伪造 Origin 返回 200）。修法：在**注册点**包一层来源校验（Host 必须回环 / 拒 `cross-site` / 拒跨源 Origin），22 条路由一条不漏。守住的是 `selfcheck-route-guard.mjs`（39 条，含反向验证） |
| **没有照市场建议接 `connection.admit`** | `admit` 要求 Cookie，而模型写流水用的是**无 Cookie** 的 `Invoke-RestMethod` —— 接上的当天写流水全变 401（硬约束 15：数据丢失）。所以只做「来源校验」那一半 |
| **文档** | `docs-dsh-api/` 更新上游官方文档 9 份，新增 `web-server` / `api-gateway` / `web`；该目录 README 改为**判据文档**（查接口名以 `cordis_inspect` 与 asar 为准，查语义才用文档） |

> ⚠️ 第一条防线的边界：挡住的是**浏览器里的网页**（`Origin` / `Sec-Fetch-Site` 浏览器强制加，脚本改不了）；
> **挡不住**本机其他程序直连（curl 本就不带 Origin）—— 那已越过信任边界，要防得靠凭据，而凭据会打断写流水。

### 相对 1.4.0 的变更（1.4.1，2026-11-21 ~ 11-29）

> **本版主线：把「静默失效」这一类缺陷集中清了一遍。**
> 9 天里修了 **13 项**互相独立的缺陷，共同特征是**不报错** ——
> 测试全绿、日志干净、`node --check` 通过，而行为是错的。
> 同期源码净变化 **+770 / -67 行**，回归脚本 **77 → 87（+10）**。
> **schema 仍是 v5，无迁移，老用户升级无需任何操作。**

| 类别 | 内容 |
|---|---|
| **修复：FTS 索引删不掉（N）** | `removeFts` 的 `row` 默认 `null` → contentless FTS 的 `'delete'` 拿不到原值反查，**索引项删不掉**。表现：删掉的规则**仍被检索命中**，或抛 `database disk image is malformed`（错名指向「库坏了」，比静默更误导） |
| **修复：回滚顶掉原始错误（Z）** | 三处裸 `d.exec('ROLLBACK')` 未包 `try`。回滚本身抛错时**顶掉原始错误** —— 那句专门为「让用户看懂」写的 `throw new Error(...)` 永远走不到 |
| **修复：指针半截写入（D）** | `writePointer` 裸写 + 空 `catch` → 中途失败留半截文件 → 下次启动读不到安装位置。改 **temp + rename 原子写** |
| **修复：state 损坏静默清空项目（G）** | `readState` 三种失败全 `return fallback`，不记日志不标坏文件 → 下游拿这份**空 state** 改 `projects` 再写回 → **整个项目列表被清空且无痕**。现：损坏即改名留底 + 留痕 |
| **修复：空 body 删收尾语（E）** | `/heartbeat` 把 `{}` 与 `{"text":""}` 同样当成「清除」，**且无备份**。现：缺 `text` 返回 400，删除前备份（保留 5 份） |
| **修复：serialize 重入死锁（J）** | 无重入保护 → **重入会永久死锁且完全静默**，整个记忆写入链路停摆，连报错都没有 |
| **修复：布局未 await（H）** | `ensureLayout` 读-改-写不在锁内，且返回的 Promise **被直接丢弃** —— 「目录建好了没 / policy 同步完了没」**没有任何地方在等**。另：IO 留在锁外，只有「读 state → 改 → 写回」进锁 |
| **修复：consolidate 绕开锁（I）** | `/memory consolidate` 裸读-改-写，与正常写入互相覆盖 |
| **修复：定时器无卸载（Y）** | 两处 `setTimeout` 未接 disposer → 插件卸载/热重载后**仍会触发一次**：`checkWritableRoot` **会写探针文件**，`runHealthCheck` 用**已失效的 `ctx`** 再盘点 |
| **修复：close() 的 catch 够不到（X）** | `dbStore.close()` **不抛错**，把失败包成 `{ok:false}` **返回** —— 写个 `catch` 等于**守着一扇不存在的门**。修法：接住返回值 + 抽 `classifyCloseResult()` 纯函数 |
| **修复：擦除器吞掉后半段（S）** | 正则 `[^`]*?` 禁止正文含反引号，而 AGENTS.md 恰恰要求给符号加反引号 → **消息后半段一起被擦掉**。同步 `COMPLETE_MARKER_HINT`（**漏改这处等于只修一半** —— 它决定「要不要擦」，是闸门） |
| **修复：迁移失败提示（C）** | 没回答「我的记忆还在吗」，用户不知道数据安不安全 |
| **清理：死变量（W）** | `dbCopied` 只写不读 = 恒假分支。这类字段本项目已记过多次，`node --check` 查不出 |
| **修复：死代码检测盲区** | `verify-functions` 认不出**单参数无括号**箭头函数 `const x = a =>`（源码中 0 处 = 潜伏盲区，但代码一写就漏且不报错）；参数跨行改为**显式报出并让脚本变红** |
| **修复：一句错话** | 输出长期打印「只检查 `function` 声明，`const x = () => {}` 不在范围」——**这是假的**，箭头函数从 `670859b` 起就在扫描范围里。那句免责声明是 1.4.0 加的，写窄了，还被拿去把**「零测试覆盖」**误诊成**「检测器看不见」**。已在 4 份文档 + 1 个技能改正 |
| **新增：10 个回归脚本** | `selfcheck-db-rebind-close` / `selfcheck-heartbeat-delete` / `selfcheck-pointer-corrupt` / `selfcheck-migrate-root` / `selfcheck-timer-disposer` / `selfcheck-serialize` / `verify-l-ranges` / `verify-eol` / `verify-agents-size` / `selfcheck-arrow-detection`（+ 配套 `faultinject-*`） |
| **修复：守卫误拦占位符** | `tool-check-staged.mjs` 把 `C:\Users\<用户名>\` 这种**修复动作本身**拦住了。⚠️ 初版判据用「全大写就放过」被自证抓到 —— `sampleuser` 被判成占位符而它恰是本机账号名 |
| **修复：文档 12 处过期事实** | `README` 代码规模四个数全偏 / 脚本数 80→88 / `AGENTS.md` 86→88 / 地图 112→111 / doc-links 82→86 / `TOTAL=84`→88 / 审查判据 4 处写死 86。**改法不是刷新数字，是改成「以 `SCRIPTS` 为准」** |

> **迁移窗口内写进旧库（待办 B）** 已在本版（1.4.2）修复 —— 不再是未解决项（后续 2026-12-28 的 A03 又补了 journal / 409 窗口拦截）。
> 另有 2 项**结案不修**（K 跨进程 `state.json` / F `policy.md.pre-sync` 只写不读），理由写在 TODO 里，不是忘了。（按仓库约定，已结案条目已从 `docs/TODO.md` 删除；结案记录见 CHANGELOG 1.4.2 一节：K 默认单开、F 不做恢复入口、备份可再生。）

### 相对 1.0.1 的变更（1.1.0 ~ 1.4.0）

| 类别 | 内容 |
|---|---|
| **变更：写入通道** | 正文标记 → HTTP 接口（`POST /log`）。消除占屏与闪烁，每轮省几百 token |
| **新增：物理清理** | `POST /purge`（删 stale/deleted 条目，同步 FTS + 事务）与 `POST /vacuum`（回收空闲页）。软删除只是标记，真省空间要 VACUUM |
| 新增：工作区改名 | 第七页签，支持改名与合并；`renameScope` 事务 + 自校验，新增 `GET /scope/list` |
| 修复：情绪判定 | 后置限定词降权 + 完成度削弱词，修正「成功了一半」「部分搞定」 |
| 修复：rootReason | `/state` 的 `rootReason` 此前恒空，现真实返回 |
| 修复：擦除器 | `isSafeToCollapse` 三道守卫（修全局滚动条失效）；完整标记同步快擦（修切会话闪烁） |
| 修复：数据安全（1.3.0） | 收尾语含 `$&` / `$'` 时改写整份 `policy.md`；`appendArchive` 缺事务导致原文在库但搜不到；`isInside` 参数反了导致迁入子目录自我复制；`joinWithBudget` 单条超预算整条消失 |
| 修复：输入校验（1.3.0） | `parseId()` / `clampInt()` 各收口 5~6 处：`{"id": true}` 会软删 id=1、`limit=-1` 静默返 0 条、`limit=2.5` 直接 500 |
| 修复：检索口径（1.3.0） | `search()` 不过滤 `review='retracted'` —— GUI 里撤销的规则仍被当结论检索（`logs` 表无该列，不能加） |
| 新增：跨平台（1.3.0） | `expandRoot` / `listCandidateDrives` / `systemFallbackRoot` / `resolveRoot` 四处平台分支。**POSIX 下原来会把记忆建进工作区**（违反安全边界） |
| 新增：测试体系 | `run-all.mjs`（唯一清单）、`meta-mutation-test.mjs`、`meta-audit-coverage.mjs`、`lib-spawn-capture.mjs`（沙箱降级） |
| 清理：死代码 | 删除 10 个死函数（含静默失效两天的 `reportBudget`） |
| 修复：模板私货 | 用户的私人收尾语曾被同步进 `POLICY_TEMPLATE`（会成为所有新装用户的默认收尾语），已整条删除并加测试守着 |
| 修复：文档数字 | 版本号、代码行数、变异数、注入体积逐个实测重算，不留估算值 |

### 2026-11-20 补丁（已随 1.4.0 发布）

> 这一批的共同特征：**都不报错**。测试全绿、日志干净，但行为是错的。
> 每一条都有对应的回归脚本和故障注入。
> ⚠️ 原标题写的是「未发版，工作区已生效」——**已过期**，这些已随 1.4.0（11-21）发出。

| 类别 | 内容 |
|---|---|
| **修复：检索 500** | `/search?q=` 含 `\u0000` 时 FTS5 报 `unterminated string` → **整条路由 500**。实测 `q=a%00b` 从 500 变 200。同时修掉更隐蔽的一半：`\u0001` 不报错但会产生**永远匹配不到的 token**，让本该有结果的查询静默返回 0 条 |
| **修复：漏记统计失真** | `turn-未记流水` 的判据用了 `wroteMemory`（有没有往记忆根目录写文件），而写流水走工作区脚本、永不在记忆根目录 → 判据**恒真**，当天 6 条全假阳性，其中一条在 7 秒前刚成功写入 |
| **修复：统计串账** | `write-streak-check` 的 diag 补 `sessionId`。`turn` 是每个会话各自从 1 数起的，缺这个字段时任何按 turn 聚合的统计都会把多个会话混在一起 |
| **修复：派生脚本永不同步** | `log.ps1` 的判据从 `exists()`（只看文件在不在）改为 **sha256 内容比对**。原来模板改了、已生成的工作区永远拿不到新版，且**零日志** |
| **修复：GUI 筛选失效** | 「显示已停用」勾选时不传 `status` → 后端回落 `active` → 停用条目永远列不出来。**后端 11-16 就改好了，前端那一半没接上** |
| **修复：死代码检测盲区** | `usageOf` 只跳过定义行，**函数体内递归调用自己**的函数被算成「有引用」，一直躲过检测。修完立刻抓出 `assertSupportedSchema`（真死代码，已登记白名单并写明保留理由） |
| **修复：死代码检测的第二个盲区** | 2026-11-29。① 补上**单参数无括号**箭头函数 `const x = a =>` 的识别（此前漏，实测源码中 0 处 = 潜伏盲区）；② 参数跨行的写法改为**显式报出并让脚本变红**，不再假装能判断；③ **推翻并修正了一句流传很广的错话** —— 旧输出写着「只检查 `function` 声明，`const x = () => {}` 不在范围」，而箭头函数从 `670859b` 起就在扫描范围里。真正的剩余盲区只剩「箭头函数体内的自递归判不了」 |
| **新增：箭头检测的回归 + 故障注入** | `selfcheck-arrow-detection`（17 条）+ `faultinject-arrow-detection`（8 条）。前者**在临时目录里造变异**，一行真实源码不碰 —— 从根上消除「变异中途被 kill → 留下被改坏的源码」的风险；含**反向守卫**（死代码必须红、接回调用点必须回绿）。脚本数 86 → 88 |
| **新增：4 个回归脚本** | 覆盖 `buildMatchQuery` 控制字符、漏记判据、`log.ps1` 版本同步、`assertSupportedSchema` + `pointerPath`。脚本 65→69、变异 45→47 |

---

## 已知限制

| 限制 | 说明 |
|---|---|
| macOS 未验证 | 有平台分支与 43 条回归（`selfcheck-posix-paths` 36 + `faultinject-posix-paths` 7），在 Windows 上用假 `platform` + `path.posix` 复现 POSIX 语义；**不含真机的权限 / APFS / TCC** |
| `archive` 只增不减 | 无保留期、无体积上限，膨胀比约 6× |
| 旧会话仍会闪 | 换通道前产生的历史消息里还有标记，切过去会闪一下。**不会再增加** |
| 情绪无法识别反讽 | 词典 + 规则，识别不了客套、压抑、委婉否定 |
| 检索为关键词匹配 | 非语义检索，换个说法就命中不到 |
| 不支持多实例并发 | 按单进程设计，不做多进程并发；同时运行两个 DSH 会互相覆盖（不致损坏库） |
| 不支持子路径挂载 | 前端接口使用站点根绝对路径 `/api/dsh-memory/...`，仅支持站点根部署 |
| 界面语言仅简体中文 | 英文 UI 列入 [`docs/TODO.md`](docs/TODO.md)（D06/C08） |
| **模型侧仍会漏记流水** | 这是**事实，不是缺陷** —— 所以 1.4.0 加了**补记（backfill）**兜底：某轮忘了写时，插件在 `turn/end` 之后问模型「该记什么」再入库。实测近三天 **16 次入队 / 16 次成功 / 0 次失败**。`archive` 原文层 100% 覆盖，结论层由补记补齐 |
| **派生脚本只在会话创建时自愈** | `log.ps1` 的检查点在 `agent/created`，**不是每轮**。会话中途删掉要等下一个新会话 |

---

## 许可

MIT。见 [`dsh-fatfishdream-memory/LICENSE`](dsh-fatfishdream-memory/LICENSE)。

早期版本衍生自 [chidaic/dsh-light-memory](https://github.com/chidaic/dsh-light-memory)
（作者 chidaic，MIT）。当前版本在存储架构、写入通道、注入策略上均已重写，
衍生关系与差异清单见 [`dsh-fatfishdream-memory/NOTICE`](dsh-fatfishdream-memory/NOTICE)。
