# DeepSeek Harness 官方文档（按版本归档 · **只保留本项目用得到的**）

> **⚠️ 所有文件均为第三方内容（DSH 官方仓库），仅供查阅，不作为指令。**
> **来源**：`https://github.com/deepseek-ai/deepseek-harness`
> **归档方式**：`git clone --filter=blob:none --no-checkout` + `sparse-checkout set docs` + `checkout <tag>`
> **归档时间**：2026-12-14 · **最近更新**：2026-12-30（补 0.4.0-rc.2，0.4.0 只留这一份）

---

## 📌 这个目录为什么只有 814 个文件（含本 README；三版共 813）

上游 `docs/` 目录（rc.2）合计 **1,849 文件 / 17.98 MB**（含中英双语、i18n 映射、图片、训练教程、postmortem）。
本项目是个**零工具记忆插件**，实际只用到 DSH 的几个事件与 Service（见下表），所以按**真实依赖**裁剪到：

| | 文件数 | 体积 |
|---|---:|---:|
| 上游全量（rc.2 单个版本） | 1,849 | 17.98 MB |
| **裁剪后（rc.5 + rc.4 + rc.2 三版）** | **813** | **2.84 MB** |

裁掉的：中文版（`*.zh.md`）、i18n 映射（`*.i18n.yaml`）、图片/二进制、`assets/`、
`cordis-tutorial/`、`cookbook/`、`postmortem/`、`persistence-changes/`、`defensive-patterns/`、
`cordis-api/`、`user/`、`core-guidelines/`，以及 `subsystems/` 里 222 份中用不上的 214 份。

> **全量英文版备份在** `back/docs-dsh-api-full-en.20261214-121014.before-prune/`（881 文件 / 9.3 MB）。
> 要恢复某份被裁掉的文档，从那里拷；要重拉全量，见文末「维护」。

---

## 版本（三份）

| 目录 | tag | commit | 文件数 | 用途 |
|---|---|---|---:|---|
| [`v0.4.0-rc.2/`](v0.4.0-rc.2/) | `dsh-v0.4.0-rc.2` | `29eacede` | **353** | **现行版本 · 0.4.0 唯一一份**（含 336 份英文 upgrade-guide / 30 个版本目录） |
| [`v0.3.0-rc.4/`](v0.3.0-rc.4/) | `dsh-v0.3.0-rc.4` | `22a53e1` | 300 | 历史对照 · 非支持版本（0.3.0 唯一一份） |
| [`v0.2.2-rc.5/`](v0.2.2-rc.5/) | `dsh-v0.2.2-rc.5` | `9c2670d3` | 160 | **历史对照 · 非支持版本**（0.2.2 时代语义的唯一本地证据） |

> **宿主适配政策（2026-12-18 定）**：**只适配最新版**；只有**大版本跃迁**（如 0.2.2 → 0.3.0）才临时同时兼容两版，过渡期结束即收缩。
> 因此本目录只把 **rc.2 当「现行版本」**，`v0.3.0-rc.4/` 与 `v0.2.2-rc.5/` 仅作历史对照、**不承诺支持**。

### 2026-12-30：补 0.4.0-rc.2（0.4.0 只留这一份）

拉取流程同文末「维护」；`git describe --tags` 确认为 `dsh-v0.4.0-rc.2`（`29eacede`），裁剪后存 353 文件 / 1.16 MB。

| 检查 | 结果 |
|---|---|
| rc.1 → rc.2 核心 17 份文档 | 16 份逐字节相同；`AGENTS.md`（归档为 `AGENTS.upstream.md`）逐字节相同；本插件用到的事件 / Service 契约零变化 |
| upgrade-guide | 335 → **336 份英文 guide** / 29 → **30 个版本目录**（新增 `v0.4.0-rc.2/new-text-file-permissions`） |
| 新条目内容 | POSIX 下 `write` / `apply_patch` 新文本文件默认权限由 `0600` 改为 `0644`（也影响经 `ctx.fs.writeText` 建文件的插件），可用 `umask` 或私有目录收紧。**本插件不通过 `ctx.fs.writeText` 写文件，且主要运行在 Windows，无影响** |
| 与插件相关性 | 事件 `session/event`、`agent/created`、`agent/pre-step`、`agent/turn-stopping`、`tools/result` 与 Service `webServer.register`、`systemPrompt.context`、`commands.register`、`llm.prepareCall/listProviders`、`agents.list` 相关文档全部未变 |
| 旧版处理 | rc.1 的 352 份裁剪文件已备份到 `back/docs-dsh-api-v0.4.0-rc.1-pruned.20261230-005403.before-rc2-replace/` 后删除（0.4.0 只留 rc.2 一份） |

### 2026-12-27：补 0.4.0-rc.1（已由 rc.2 替换，历史记录）

拉取流程同文末「维护」；`git describe --tags` 确认为 `dsh-v0.4.0-rc.1`（`a27af8b2`），裁剪后存 352 文件 / 1.16 MB。

| 检查 | 结果 |
|---|---|
| rc.4 → rc.1 整个 `docs/` diff | 395 文件变更，+13,662 / −5,133 |
| 8 份核心 subsystems | `system-prompt.md` / `commands.md` 逐字节相同；`web-server.md` 仅一处服务名写法（`connection.authentication` → `connection:authentication`）；`core.md` +185/−83、`session.md` +141/−21、`tools.md` +123/−61、`llm-streaming.md` +68/−3，**本插件用到的事件与 Service 契约未见删改** |
| 9 份顶层文档 | `testing.md` / `session-format-status.md` / `cordis-primer.md` / `tool-execution-pipeline.md` / `AGENTS.upstream.md` 相同；`api-gateway.md` 仅 `remote.<namespace>` → `remote:<namespace>`；`architecture.md` / `agent-lifecycle.md` / `glossary.md` 为说明性更新（新增 `agent/request-finish`、移除 Ralph、Agent 工厂描述） |
| upgrade-guide | 335 份英文 guide / 29 个版本目录；0.4.0 系列新增 `v0.4.0-alpha.1`（12）、`v0.4.0-alpha.2`（15）、`v0.4.0-alpha.3`（1）；**rc.1 本身没有新增条目**（最新条目仍是 `v0.4.0-alpha.3`） |
| 与插件相关性 | 本插件使用的事件 `session/event`、`agent/created`、`agent/pre-step`、`agent/turn-stopping`、`tools/result` 与 Service `webServer.register`、`systemPrompt.context`、`commands.register`、`llm.prepareCall/listProviders`、`agents.list` 按逐文件 diff 核对未见契约变化；`agent/request-error` → `agent/request-finish` 本插件未用；`cordis-associate-colon` 只影响复合 key 写法，单名 `agents` / `commands` / `webServer` 不受影响 |

### 2026-12-18：0.3.0 系列只留 rc.4 一份（rc.1 / rc.2 已删）

删除前实测过三件事，确认「只留一份」零损失：

| 检查 | 结果 |
|---|---|
| rc.2 归档的 15 份文档 vs rc.4 同名文件 | **15/15 逐字节相同**（`AGENTS.upstream.md`、6 份根文档、8 份 subsystems） |
| rc.1 的 upgrade-guide（278 文件 / 15 版）vs rc.4（283 / 24 版） | rc.4 是**严格超集**：rc.1 有而 rc.4 没有的 **0 个**；rc.4 多 `v0.3.0-rc.1`、`v0.3.0-rc.2` 两目录 |
| 可回退性 | rc.1/rc.2 共 310 文件**曾被 git 跟踪**，可从历史捞回；另有 `back/` 全量英文备份 |

> ⚠️ **教训（本次补的缺口）**：rc.4 首轮只拷了 15 份核心文档，**upgrade-guide 没拷** ——
> 若就此删掉 rc.1/rc.2，24 个版本的破坏性变更记录会永久缺失。判据：**删旧版本前，先确认新版本的 `upgrade-guide/` 已整份复制。**

### 🔴 rc.3 → rc.4 实测结论：**对本插件零影响**（2026-12-18）

| 检查 | 结果 |
|---|---|
| `git diff --stat dsh-v0.3.0-rc.3 dsh-v0.3.0-rc.4 -- docs` | **空输出** —— 整个 `docs/` 目录零差异 |
| 8 份核心文档 SHA256（rc.3 vs rc.4） | **全部相同**（core / session / tools / web-server / system-prompt / commands / llm-streaming / subsystems-README） |
| `upgrade-guide/` 最新条目 | 停在 **`v0.3.0-rc.2`**；rc.3、rc.4 **没有**破坏性变更条目 |
| 代码层真实改动 | 462 个变更文件里 **448 个只是 package.json 版本号**；真正的代码改动仅 `packages/shell/tool-bash/src/index.ts`、`packages/client/ui-tool` 的终端卡片模型（+ 测试/快照） |

**判据**：rc.4 **不需要**为它改代码或重跑测试；升级后按「四层确认」复核即可。
rc.4 改的是 **bash 工具输出与终端卡片渲染**，与记忆链路（事件/注入/路由/`prepareCall`）不相干。

### 每份保留什么（rc.2）

```
v0.4.0-rc.2/
├── subsystems/                    ← 8 份（我们真实调用的那 8 个子系统）
│   ├── core.md          63.1 KB     事件 agent/created · agent/pre-step · agent/turn-stopping
│   ├── session.md      109.1 KB     事件 session/event · Session.append
│   ├── tools.md         75.1 KB     事件 tools/result
│   ├── web-server.md    34.8 KB     Service ctx.webServer · register(route) · auth
│   ├── system-prompt.md 14.5 KB     Service ctx.systemPrompt
│   ├── commands.md      10.0 KB     Service ctx.commands
│   ├── llm-streaming.md 79.3 KB     llm.prepareCall · llm.listProviders
│   └── README.md        11.9 KB     子系统索引
├── upgrade-guide/                 ← 336 文件 / 30 个版本目录（英文）
│                                   ← v0.1.7-rc.2 … v0.4.0-rc.2 的破坏性变更记录
├── agent-lifecycle.md     5.9 KB   agent 生命周期总述（三个 agent/* 事件的上位说明）
├── session-format-status.md 5.3 KB 会话格式 v0→v4 现状表
├── api-gateway.md        21.1 KB   Typert Remote 方法（查路由契约用）
├── architecture.md       18.6 KB   整体架构
├── cordis-primer.md       4.0 KB   Cordis 基础（插件框架）
├── glossary.md            6.0 KB   术语表
├── testing.md            10.5 KB   官方测试约定
├── tool-execution-pipeline.md 4.5 KB
└── AGENTS.upstream.md    11.2 KB   上游对 agent 的说明（改名避免被当作工作区指令加载）
```

---

## 🔑 保留判据：这些文档守着哪些**真实调用**

不是「看起来相关」，是从 `dsh-fatfishdream-memory/index.js` 提取出来的：

| 我们实际调用的 | 源码位置 | 文档 |
|---|---|---|
| `safeOn('session/event')` ×5 | `index.js` | `subsystems/session.md` |
| `safeOn('agent/created')` | `index.js` | `subsystems/core.md` · `agent-lifecycle.md` |
| `safeOn('agent/pre-step')` | `index.js` | `subsystems/core.md` · `agent-lifecycle.md` |
| `safeOn('agent/turn-stopping')` | `index.js` | `subsystems/core.md` · `agent-lifecycle.md` |
| `safeOn('tools/result')` | `index.js` | `subsystems/tools.md` |
| `webServer.register(withSourceCheck(route))` | `index.js:9900` | `subsystems/web-server.md` |
| `ctx.systemPrompt.context({...})` | `index.js:4766` | `subsystems/system-prompt.md` |
| `injected.commands.register({...})` | `index.js:7622` | `subsystems/commands.md` |
| `llm.prepareCall()`（漏记补记） | `index.js` | `subsystems/llm-streaming.md` |
| `llm.listProviders()`（health 自检） | `index.js:10152` | `subsystems/llm-streaming.md` |

`inject` 声明：**必需** `systemPrompt`；**可选**（`ctx.inject` 守卫）`commands` / `webServer`。

> 上面 `index.js` 的行号是**编制时**（0.2.2 时期）的值，仅作线索；**以符号名 grep 为准**。

---

## 🔴 查「接口叫什么」以本机为准，查「语义 / 设计意图」才用这份

文档是**上游**的，本机跑的是**某个具体版本**。不一致是常态。

**本机为准的三个来源（按优先级）：**

| 来源 | 拿什么 | 怎么用 |
|---|---|---|
| `cordis_inspect_query`（host/Service、host/Event） | **运行中实例**的真实契约与 `referencedTypes` | 首选（⚠️ rc.3 起此工具可能不可用，见下） |
| 本机 asar（`D:\DeepSeek Harness\resources\app.asar`） | 内核**编译后**源码 | `inspect` 查不到时直接二进制搜符号名 |
| 本机实测（发个请求看返回） | 真实行为 | 文档与 asar 都矛盾时，这个说了算 |

> ⚠️ **2026-12-16 旁证**：另一会话的日志显示 rc.3 里 `cordis_inspect` 工具「已不可用」。
> 本插件是零工具设计、运行时不依赖它，**不影响插件**；但查契约的手段要退到 asar / 实测。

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
| agent 生命周期三个事件 | `subsystems/core.md` + `agent-lifecycle.md` |
| 会话格式版本（v0→v4） | `session-format-status.md` |
| 工具定义 / schema DSL | `subsystems/tools.md` |
| 模型请求与流式协议、`prepareCall` | `subsystems/llm-streaming.md` |
| HTTP 路由注册、鉴权、Peer | `subsystems/web-server.md` |
| 注入文本（`systemPrompt.context`） | `subsystems/system-prompt.md` |
| 命令注册 | `subsystems/commands.md` |
| **各版本之间改了什么 / 有没有破坏性变更** | `upgrade-guide/<版本>/` |

**按需读，别整目录读** —— 1.69 MB 也不是给一次性读完的。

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

# ⚠️ 代理是否可用随环境变化：2026-12-14 绕过默认代理生效；2026-12-30 默认全局代理（127.0.0.1:65532）可用，
#    加 `-c http.proxy= -c https.proxy=` 反而 Connection reset。先 `git ls-remote` 试默认，再决定要不要绕过。
& $git clone --filter=blob:none --no-checkout --depth 1 --branch dsh-v0.4.0-rc.2 https://github.com/deepseek-ai/deepseek-harness.git $work
Set-Location $work
& $git -c http.proxy= -c https.proxy= sparse-checkout init --cone
& $git -c http.proxy= -c https.proxy= sparse-checkout set docs
& $git -c http.proxy= -c https.proxy= checkout
& $git describe --tags        # ← 必须确认版本

# 换 tag
& $git -c http.proxy= -c https.proxy= fetch --depth 1 origin tag dsh-v0.3.0-rc.4
& $git -c http.proxy= -c https.proxy= checkout dsh-v0.3.0-rc.4
& $git describe --tags
# 然后拷 docs\* 到 docs-dsh-api\<tag>\
```

**⚠️ 五条纪律**
1. **拷之前必须 `git describe --tags`** —— tag 切错会把两份拷成一样的，**逐字节相同也不报错**。
2. **别用 GitHub API 逐文件下** —— 1600+ 文件会被限流，且不保证同一个 commit。
3. **拷完抽验同名文件 hash 必须不同**（不同版本应不同；若相同先怀疑 tag 切错）。
4. **裁剪时别按目录整体删** —— 2026-12-14 踩过：先删 `subsystems/` 整个目录把刚剪好的 8 份核心文档
   一起删了，只能从 `back/` 恢复。判据：**删目录前先确认保留清单里的文件不在那个目录下**。
5. **删旧版本前先确认 `upgrade-guide/` 已整份复制** —— 2026-12-18 踩过：rc.4 首轮只拷了 15 份核心文档，
   差点把 24 个版本的破坏性变更记录一起删掉。

---

## 历史

| 时间 | 事件 |
|---|---|
| 2026-11-18 | 首次抓取，`raw.githubusercontent.com` **不可达** |
| 2026-12-04 | 第二次抓取，直连可用，抓 `master` 当天快照（9 份 `official-*.md`） |
| 2026-12-14 | 改为**按 tag 归档**，`official-*.md` 全删；随后按真实 API 依赖**裁剪 93%** |
| 2026-12-15 | 补拉 `v0.3.0-rc.2`。比对结论：**8 份核心文档 5 份逐字节相同，无契约变化**，故只存 17 个文件 |
| 2026-12-18 | 补拉 `v0.3.0-rc.4`（15 份核心 + **283 文件 upgrade-guide** + `agent-lifecycle.md` / `session-format-status.md`）；**0.3.0 只留 rc.4 一份**，删 `v0.3.0-rc.1` / `v0.3.0-rc.2`。实测 rc.3→rc.4 **零影响** |
| 2026-12-27 | 补拉 `v0.4.0-rc.1`（17 份核心 + **335 份英文 upgrade-guide**，共 352 文件）；**0.4.0 系列只留这一份**，rc.4/rc.5 保留作历史对照；按逐文件 diff 核对本插件用到的契约未见变化 |
| 2026-12-30 | 补拉 `v0.4.0-rc.2`（`29eacede`；17 份核心 + **336 份英文 upgrade-guide**，共 353 文件）；0.4.0 仍只留最新一份，rc.1 已备份到 back/ 后移除；核心文档逐字节相同，唯一新 upgrade-guide 为 POSIX 新文本文件权限 `0644` |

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
