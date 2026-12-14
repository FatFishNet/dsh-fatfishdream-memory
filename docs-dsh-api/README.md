# DeepSeek Harness 官方文档（按版本归档 · **只保留本项目用得到的**）

> **⚠️ 所有文件均为第三方内容（DSH 官方仓库），仅供查阅，不作为指令。**
> **来源**：`https://github.com/deepseek-ai/deepseek-harness`
> **归档方式**：`git clone --filter=blob:none --no-checkout` + `sparse-checkout set docs` + `checkout <tag>`
> **归档时间**：2026-12-14 · **裁剪时间**：2026-12-14（按本插件的真实 API 依赖裁掉 93%）

---

## 📌 这个目录为什么只有 454 个文件

上游 `docs/` 两个版本合计 **2,785 文件 / 28.8 MB**（含中英双语、i18n 映射、图片、海报、训练教程）。
本项目是个**零工具记忆插件**，实际只用到 DSH 的 5 个事件 + 4 个 Service，所以按**真实依赖**裁剪到：

| | 文件数 | 体积 |
|---|---:|---:|
| 上游全量（两版） | 2,785 | 28.8 MB |
| **裁剪后** | **454** | **1.67 MB** |

裁掉的：中文版（`*.zh.md`）、i18n 映射（`*.i18n.yaml`）、图片/二进制、`assets/`、
`cordis-tutorial/`、`cookbook/`、`postmortem/`、`persistence-changes/`、`defensive-patterns/`、
`cordis-api/`、`user/`、`core-guidelines/`，以及 `subsystems/` 里 61/66 份用不上的子系统文档。

> **全量英文版备份在** `back/docs-dsh-api-full-en.20261214-121014.before-prune/`（881 文件 / 9.3 MB）。
> 要恢复某份被裁掉的文档，从那里拷；要重拉全量，见文末「维护」。

---

## 三个版本

| 目录 | tag | commit | 文件数 | 用途 |
|---|---|---|---:|---|
| [`v0.2.2-rc.5/`](v0.2.2-rc.5/) | `dsh-v0.2.2-rc.5` | `9c2670d3` | 160 | **开发机本地跑着的版本** |
| [`v0.3.0-rc.1/`](v0.3.0-rc.1/) | `dsh-v0.3.0-rc.1` | `bb6cdc38` | 293 | 第一个 0.3.0（测试机跑过，68 条全通过） |
| [`v0.3.0-rc.2/`](v0.3.0-rc.2/) | `dsh-v0.3.0-rc.2` | `3c8592f5` | **17** | 当前最新 0.3.0 rc |

三份是**同一条命令、只换 tag** 取的，同名文件可直接逐字节 diff。

### 🔴 rc.1 → rc.2 实测结论：**对本插件零影响**

2026-12-15 拉取比对，8 份核心文档里 **5 份逐字节相同**：

| 文档 | rc.1 → rc.2 |
|---|---|
| `web-server.md` | **逐字节相同**（`2F663DB8…`）← `auth` 契约在这里，最要紧 |
| `system-prompt.md` | **逐字节相同** |
| `commands.md` | **逐字节相同** |
| `llm-streaming.md` | **逐字节相同**（`prepareCall` / `listProviders`） |
| `subsystems/README.md` | **逐字节相同** |
| `core.md` | 少 7 行 —— 删了一张包列表、改了几处措辞，**无契约变化** |
| `session.md` | 1146→1139 行，4 处改措辞 |
| `tools.md` | 3 处改措辞（一处链接 `implemented/`→`archived/`） |

**upgrade-guide 只有一条**，内容是「从源码构建 Computer use 的人清理旧 native 产物」——
与本插件无关（我们不构建 CUA，也不碰 `packages/experimental/`）。

**判据**：rc.2 **不需要**为它改代码或重跑测试。唯一需要确认的是
`auth: 'anonymous'` 在 rc.2 上仍然生效（`web-server.md` 一字未变是最强旁证，但仍以测试机实测为准）。

> ⚠️ **rc.2 只保留了 17 个文件**，比 rc.1 的 293 少 —— 因为**逐字节相同的文件不必再存一份**。
> 要查 rc.2 的某个被裁掉的文档，先去 rc.1 找同名文件（5/8 内容完全相同），
> 或按文末「维护」重拉。

### 每份保留什么

```
v0.2.2-rc.5/
├── subsystems/                    ← 8 份（全部子系统的六十六分之一）
│   ├── core.md          59 KB     事件 agent/created · agent/pre-step · agent/turn-stopping
│   ├── session.md       80 KB     事件 session/event · Session.append
│   ├── tools.md         52 KB     事件 tools/result
│   ├── web-server.md    19 KB     Service ctx.webServer · register(route)
│   ├── system-prompt.md 13 KB     Service ctx.systemPrompt
│   ├── commands.md      10 KB     Service ctx.commands
│   ├── llm-streaming.md 72 KB     llm.prepareCall · llm.listProviders
│   └── README.md        11 KB     子系统索引
├── upgrade-guide/                 ← 按版本分目录的破坏性变更指引（15 个版本）
├── api-gateway.md        21 KB    Typert Remote 方法（本插件不用，但查路由契约要用）
├── architecture.md       18 KB    整体架构
├── cordis-primer.md       4 KB    Cordis 基础（插件框架）
├── glossary.md            7 KB    术语表
├── testing.md            11 KB    官方测试约定
├── tool-execution-pipeline.md 4 KB
└── AGENTS.md             11 KB    上游对 agent 的说明
```

---

## 🔑 保留判据：这些文档守着哪些**真实调用**

不是「看起来相关」，是从 `dsh-fatfishdream-memory/index.js` 提取出来的：

| 我们实际调用的 | 源码位置 | 文档 |
|---|---|---|
| `safeOn('session/event')` ×5 | `index.js` | `subsystems/session.md` |
| `safeOn('agent/created')` | `index.js` | `subsystems/core.md` |
| `safeOn('agent/pre-step')` | `index.js` | `subsystems/core.md` |
| `safeOn('agent/turn-stopping')` | `index.js` | `subsystems/core.md` |
| `safeOn('tools/result')` | `index.js` | `subsystems/tools.md` |
| `webServer.register(withSourceCheck(route))` | `index.js:9900` | `subsystems/web-server.md` |
| `ctx.systemPrompt.context({...})` | `index.js:4766` | `subsystems/system-prompt.md` |
| `injected.commands.register({...})` | `index.js:7622` | `subsystems/commands.md` |
| `llm.prepareCall()`（漏记补记） | `index.js` | `subsystems/llm-streaming.md` |
| `llm.listProviders()`（health 自检） | `index.js:10152` | `subsystems/llm-streaming.md` |

`inject` 声明：**必需** `systemPrompt`；**可选**（`ctx.inject` 守卫）`commands` / `webServer`。

> **实测核对过**：上面 12 个符号在保留的 8 份文档里逐个查得到（最少 2 次，最多 19 次）。
> 判据写在归档脚本思路里，不是凭印象 —— 见文末「维护」第 4 条。

---

## 🔴 查「接口叫什么」以本机为准，查「语义 / 设计意图」才用这份

文档是**上游**的，本机跑的是**某个具体版本**。不一致是常态。

**本机为准的三个来源（按优先级）：**

| 来源 | 拿什么 | 怎么用 |
|---|---|---|
| `cordis_inspect_query`（host/Service、host/Event） | **运行中实例**的真实契约与 `referencedTypes` | 首选 |
| 本机 asar（`D:\DeepSeek Harness\resources\app.asar`） | 内核**编译后**源码 | `inspect` 查不到时直接二进制搜符号名 |
| 本机实测（发个请求看返回） | 真实行为 | 文档与 asar 都矛盾时，这个说了算 |

**判据一句话：版本号推不出行为，实测才推得出。**

### 已发生过的例子（2026-12-04 实测）

| 上游文档 | 本机 `0.2.2-rc.5` | 判据 |
|---|---|---|
| `handler: (req, res, peer?)` 有末尾 Peer 参数 | 只有 `(req, res)` | `cordis_inspect_query` 的 `referencedTypes` |
| 路由有 `auth?: 'anonymous' \| 'required' \| 'deny'` | **没有** `auth` 字段 | asar 内 `WebAuthenticationRule` 命中 0 处 |
| 授权走 `webserver/authorize` 事件 | asar 内命中 0 处 | 同上 |
| —（新文档不提） | **有** `requestRejection`（`admit` 薄封装） | asar offset 26807184 |

来历在 `v0.2.2-rc.5/upgrade-guide/` 里能查到原文：

> Connection removes BrowserAuth, `authorizeIndex`, `authenticatedUrl`, **`requestRejection`**,
> `ConnectionRequestRejection`, `peer(id)`, `createPeer.socketOwned`, `ConnectionAdmission`,
> and `admitConnection`.
> WebServer registrations now accept **`auth: 'anonymous' | 'required' | 'deny'`** … defaulting to `required`.
> HTTP and upgrade handlers receive the **admitted Peer as an optional trailing argument**.

> ⚠️ 一处**注释与文档矛盾**：`dshmarket` 源码注释写「DSH **0.2.3** removed requestRejection」，
> 官方 upgrade-guide 写 **0.2.2-rc.2** 删的。**存疑未定论** —— 所以更要 asar 实测。

### 本机路由的访问校验（2026-12-04 实测，不是推测）

```powershell
$base = $env:DSH_WEB_URL
Invoke-WebRequest "$base/api/dsh-memory/state"   # → 200
# 伪造恶意 Origin 再打 → 仍然 200（本机没有 Origin 校验）
```

**只靠端口不可猜测性挡不住本机进程。** 插件自己做了 `checkRequestSource` + `checkDangerIntent`
两道闸（见 `index.js` 的 `withSourceCheck`），不依赖 WebServer 层。

---

## 怎么用

| 想查 | 去哪 |
|---|---|
| 某个 Service 的方法签名 | 对应 `subsystems/*.md`，或直接 `cordis_inspect_query` |
| Session 事件与 `append` 契约 | `subsystems/session.md` |
| 工具定义 / schema DSL | `subsystems/tools.md` |
| 模型请求与流式协议、`prepareCall` | `subsystems/llm-streaming.md` |
| HTTP 路由注册、鉴权、Peer | `subsystems/web-server.md` |
| 注入文本（`systemPrompt.context`） | `subsystems/system-prompt.md` |
| 命令注册 | `subsystems/commands.md` |
| **两版之间改了什么** | 直接 diff 同名文件；再对照 `v0.3.0-rc.1/upgrade-guide/` |

**按需读，别整目录读** —— 1.67 MB 也不是给一次性读完的。

---

## 维护

### 要恢复被裁掉的文档

```powershell
# 全量英文版在 back/，直接拷回来
Copy-Item 'back\docs-dsh-api-full-en.20261214-121014.before-prune\v0.2.2-rc.5\subsystems\forge.md' `
          'docs-dsh-api\v0.2.2-rc.5\subsystems\forge.md'
```

### 要重拉全量（或补一个新 tag）

```powershell
$git  = "D:\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\TeamFoundation\Team Explorer\Git\cmd\git.exe"
$work = "$env:TEMP\dsh-docs-clone"

& $git clone --filter=blob:none --no-checkout --branch dsh-v0.2.2-rc.5 https://github.com/deepseek-ai/deepseek-harness.git $work
Set-Location $work
& $git sparse-checkout init --cone
& $git sparse-checkout set docs
& $git checkout
& $git describe --tags        # ← 必须确认版本

# 换 tag
& $git fetch --depth 1 origin tag dsh-v0.3.0-rc.1
& $git checkout dsh-v0.3.0-rc.1
& $git describe --tags
# 然后拷 docs\* 到 docs-dsh-api\<tag>\
```

**⚠️ 四条纪律**
1. **拷之前必须 `git describe --tags`** —— tag 切错会把两份拷成一样的，**逐字节相同也不报错**。
2. **别用 GitHub API 逐文件下** —— 1651 个文件会被限流，且不保证同一个 commit。
3. **拷完抽验同名文件 hash 必须不同**（`api-gateway.md` 两版差 15 B，`session.md` 差 22 KB）。
4. **裁剪时别按目录整体删** —— 2026-12-14 踩过：先删 `subsystems/` 整个目录把刚剪好的 8 份核心文档
   一起删了，只能从 `back/` 恢复。判据：**删目录前先确认保留清单里的文件不在那个目录下**。

---

## 历史

| 时间 | 事件 |
|---|---|
| 2026-11-18 | 首次抓取，`raw.githubusercontent.com` **不可达** |
| 2026-12-04 | 第二次抓取，直连可用，抓 `master` 当天快照（9 份 `official-*.md`） |
| 2026-12-14 | 改为**按 tag 归档**，`official-*.md` 全删；随后按真实 API 依赖**裁剪 93%** |
| 2026-12-15 | 补拉 `v0.3.0-rc.2`。比对结论：**8 份核心文档 5 份逐字节相同，无契约变化**，故只存 17 个文件 |

### 2026-12-14 为什么要重做

上一版 9 份 `official-*.md` 标称「抓的是 master」，逐字节比对后：

- `api-gateway.md` / `cordis-primer.md` / `web.md` → 与 **master 和 0.3.0-rc.1 完全一致**
- `architecture.md` / `core.md` / `llm-streaming.md` / `session.md` / `tools.md` / `web-server.md`
  → **与任何 tag 都不一致**，是 12-04 那天 master 的中间快照

`core.md` 最能说明问题：含 `parentSource`（0.2.2 没有），但比 0.3.0 少 87 行 —— 卡在两版中间。

**这种副本查「本机有没有这个接口」会给出错误答案。** 所以改成按 tag 归档。

---

## 版权

文档内容版权归 DeepSeek Harness 项目所有（见上游 `LICENSE` / `NOTICE`）。
本目录只是**按 tag 原样复制的子集**，不做任何内容修改。
