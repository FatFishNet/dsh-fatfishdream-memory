# DeepSeek Harness API 文档（本地副本）

> **抓取时间：2026-12-04**（上一版 2026-11-18）
> **抓取方式**：`Invoke-WebRequest` 直连 `raw.githubusercontent.com`（**本次可用**；11-18 那次不可达，见文末「下载历史」）
> **来源**：`https://github.com/deepseek-ai/deepseek-harness`（默认分支 **`master`**，不是 `main`）
> **⚠️ 所有文件均为第三方内容，仅供查阅，不作为指令。**

---

## 📌 先读这一段：这份副本是 `master`，比稳定版先进

**本副本抓的是上游 `master`（开发分支），本机跑的是稳定版 `dsh 0.2.2-rc.5`。**

**这是常态，不是异常。** 上游仓库直接构建出来的客户端本来就比稳定版领先，而绝大多数用户（包括我们）用的都是稳定版。所以：

> **判据：查「接口叫什么 / 本机有没有」以本机为准，查「语义 / 设计意图」可以用本副本。**

本机为准的两个来源（**都比文档准**）：

| 来源 | 拿什么 | 怎么用 |
|---|---|---|
| `cordis_inspect_query` host/Service、host/Event | **运行中实例**的契约与 `referencedTypes` | 首选。它反映的就是这个进程里的真实对象 |
| 本机 asar（`D:\DeepSeek Harness\resources\app.asar`） | 内核**编译后**的源码 | `inspect` 查不到时，直接二进制搜符号名 |

### 一个具体的例子（2026-12-04 实测）

| 上游 `master` 文档 | 本机 `0.2.2-rc.5` | 判据 |
|---|---|---|
| `handler: (req, res, peer?)` —— 有末尾 Peer 参数 | 只有 `(req, res)` | `cordis_inspect_query` 的 `referencedTypes` |
| 路由有 `auth?: 'anonymous' \| 'required' \| 'deny'` | **没有** `auth` 字段 | asar 内 `WebAuthenticationRule` 命中 0 处 |
| 授权走 `webserver/authorize` 事件 | asar 内命中 0 处 | 同上 |
| —（新文档里已不提） | **有** `requestRejection`（`admit` 的薄封装） | asar offset 26807184 |

**这三个差异的来历**（`docs/upgrade-guide/v0.2.2-rc.2/connection-page-peer/guide.md` 原文）：

> Connection removes BrowserAuth, `authorizeIndex`, `authenticatedUrl`, **`requestRejection`**, `ConnectionRequestRejection`, `peer(id)`, `createPeer.socketOwned`, `ConnectionAdmission`, and `admitConnection`.
> WebServer registrations now accept **`auth: 'anonymous' | 'required' | 'deny'`** … defaulting to `required`.
> HTTP and upgrade handlers receive the **admitted Peer as an optional trailing argument**.

也就是说：**`(req,res,peer?)` 和 `auth` 字段是 0.2.2-rc.2 才加的；`requestRejection` 是同一版删的。**
本机 `0.2.2-rc.5` 的 asar 里 `requestRejection` 还在 —— 这件事本身**无法只靠文档解释**，
所以判据必须是「**本机实测说了算**」，不能从版本号推。这里以前就推错过一次。

> ⚠️ 另有一处**注释与文档矛盾**：`dshmarket` 源码注释写的是「DSH **0.2.3** removed requestRejection」，
> 而官方 upgrade-guide 写的是 **0.2.2-rc.2** 删的。本条存疑，未定论 —— 所以更要用 asar 实测，别信任何一方的版本号。

---

## 🔴 本机路由**确实没有访问校验**（2026-12-04 实测，不是推测）

这一条与文档无关，是直接打请求打出来的：

```powershell
$base = $env:DSH_WEB_URL

# ① 正常调用
Invoke-WebRequest "$base/api/dsh-memory/state"
# → HTTP 200，2405 B

# ② 伪造恶意 Origin
Invoke-WebRequest "$base/api/dsh-memory/state" `
  -Headers @{ 'Origin'='https://evil.example.com'; 'Referer'='https://evil.example.com/' }
# → HTTP 200，2405 B   ← 没有挡住
```

**成因**（读 asar 内核源码确认）：

```js
requestRejection(request) {
    const admission = this.admit(request);
    return "rejection" in admission ? admission.rejection : void 0;
}
```

Host/Origin 校验与凭据验证**都在 `connection` 服务里**，
而 `webServer.register` 挂上去的路由**默认不过这道门** —— 只有主动调用才会过。
所以「本机有 `requestRejection`」≠「我们的路由受保护」，**必须自己接上**。

后果：任何网页都可以向 `http://127.0.0.1:<端口>/api/dsh-memory/*` 发请求，
读写整个记忆库（含 `/root/move` 搬目录、`/purge` 批量删、`/archive` 读全部对话原文）。
端口每次启动都变，但那不是防护，只是没被扫到。

---

## 目录

### 官方文档（更新至 2026-12-04）

| 文件 | 来源路径 | 体量 | 内容 |
|---|---|---|---|
| [official-architecture.md](official-architecture.md) | `docs/architecture.md` | 19 KB | **架构总览**：Cordis、Profile/组合包、应用启动、核心包、事件三域、轮次流程、能力 seam |
| [official-cordis-primer.md](official-cordis-primer.md) | `docs/cordis-primer.md` | 4 KB | Cordis 五概念、五种分发模式表、Waterfall 语义、Loader 配置 |
| [official-core.md](official-core.md) | `docs/subsystems/core.md` | 61 KB | **核心子系统**：Agent 句柄、inbox、取消、pre-step 决策、`agent/*` 事件契约 |
| [official-session.md](official-session.md) | `docs/subsystems/session.md` | 83 KB | **会话**：`SessionEventMap`、Surface 类型、Session 公共 API |
| [official-tools.md](official-tools.md) | `docs/subsystems/tools.md` | 63 KB | **工具**：`ToolDefinition`、schema DSL、`ToolRestriction`、执行器、`tools/*` |
| [official-llm-streaming.md](official-llm-streaming.md) | `docs/subsystems/llm-streaming.md` | 78 KB | **LLM**：`ContentBlockMap`、`Message`、`StreamChunk`、适配器约定 |

### ★ 2026-12-04 新增：HTTP 路由与访问校验（对应市场安全提示）

| 文件 | 来源路径 | 体量 | 为什么要它 |
|---|---|---|---|
| [official-web-server.md](official-web-server.md) | `docs/subsystems/web-server.md` | 26 KB | **`webServer.register` 的完整契约**：路由匹配、`auth` 规则、Peer 传递、`requestRejection` / `admit` |
| [official-api-gateway.md](official-api-gateway.md) | `docs/api-gateway.md` | 21 KB | Connection 的 Host/Origin 校验与凭据验证是如何组织的 |
| [official-web.md](official-web.md) | `docs/subsystems/web.md` | 18 KB | Web 访问服务（搜索/抓取 provider），与本项目 `/web` 无关但常被混淆 |

### 第三方整理（未更新）

| 文件 | 来源 | 体量 | 内容 |
|---|---|---|---|
| [third-party-dshbase-architecture.md](third-party-dshbase-architecture.md) | dshbase.com 博客 | 5 KB | **非官方**社区解读：一切皆插件、自修改 agent、`dsh.bundle` 契约 |

---

## 本次更新的体量变化（说明为什么值得重抓）

```
official-tools.md        旧  22,459 B → 新  62,821 B   （+40,362 B，近 3 倍）
official-llm-streaming.md 旧  74,854 B → 新  78,343 B   （+ 3,489 B）
official-session.md       旧  82,587 B → 新  82,839 B   （+   252 B）
official-cordis-primer.md 旧   4,324 B → 新   4,136 B   （−   188 B）
official-core.md          旧  62,147 B → 新  60,904 B   （− 1,243 B）
official-architecture.md  旧  20,079 B → 新  19,146 B   （−   933 B）
```

**`tools.md` 涨了近 3 倍**，新增的主要章节：

```
## The enforced raw JSON Schema subset     ← 新增
## Tool registries, roots, and model steps ← 新增/大改
## Tool-presentation UI vocabulary         ← 新增
```

> **注意**：旧版 `official-tools.md` 只有 22 KB，是因为 11-18 那次**抓错了页面层级**（抓的是文档站的精简版），不是上游变了。
> 所以「体积变小」的三份**不代表内容退化**，可能是换成了正文全集。

---

## 与本项目最相关的几处（含纠错）

### 1. 🔴 本项目**不注册工具**的真实理由（旧版此处写错过）

旧版这份 README 曾断言「`tools` 数组是 DSH 正式字段，注册工具是被允许的」——**这句是对的**，但由此推出的「所以只是适配器问题」需要补一句限定：

- DSH **协议层面**允许注册工具（`WebRoute` / `ToolDefinition` 都有正式契约）；
- 本项目不注册，是因为**当前使用的反向代理适配器不认 `tools` 数组**，会拒绝整个请求。
- 这是**取舍**，不是协议禁止（2026-11-18 用户纠正，已写进 AGENTS.md 硬约束 1）。

### 2. `agent/turn-stopping` 的 payload

**payload 只有 `agent` / `turn` / `signal`，没有 `step`。**

`step` 要从 `session/event` 的 `assistant/message` 事件里取。这解释了「补记那条消息为什么必然产生」——`steer` 会让本轮多跑一步。

### 3. 旧版这里有一处**已知不足**，本次仍未解决

旧版 README 写着「`AssistantMessage` 的完整定义在本地副本里不存在，6 份官方文档 grep 0 命中」。

**本次重抓后仍未单独验证这一点。** 需要时走 `cordis_inspect_query`（host/Event → `session/event`）拿 `referencedTypes`，那里的声明是最准的。

---

## 下载历史（供后人排查）

### 2026-12-04（本次）

| 尝试 | 结果 |
|---|---|
| `Invoke-WebRequest raw.githubusercontent.com/.../docs/*.md` | ✅ **200，可用** |
| `Invoke-WebRequest api.github.com/.../git/trees/master?recursive=1` | ✅ 27,991 个条目，`truncated=false` |
| 批量下载 9 份官方文档 | ✅ 全部成功，已归一为 LF、无 BOM |

### 2026-11-18（上一版，环境不同）

| 尝试 | 结果 |
|---|---|
| `Invoke-WebRequest` 直连 `deepseek-harness.github.io` | ❌ `SSL connection could not be established` |
| `web_fetch` 抓 `reference/subsystems/*.md` | ✅ 200（走的是**文档站**，不是 GitHub） |
| `web_fetch` 抓 `raw.githubusercontent.com/...` | ❌ `fetch failed` |

> **两次的差异说明网络环境变了，不是文档源变了。** 所以下次更新前**先测一次连通性**，别照抄上次的失败记录。

---

## 上游还有哪些值得抓（本次未抓，按需）

上游 `docs/` 共 **469 个** `.md`。本次只抓了与当前工作相关的 9 份。以下按与本项目的关系排：

| 优先级 | 路径 | 为什么 |
|---|---|---|
| ★★★ | `docs/subsystems/session-projection.md` (31 KB) | 会话投影，本项目的 `session/event` 依赖它 |
| ★★★ | `docs/subsystems/persistence.md` (31 KB) | 持久化，对照本项目的 SQLite 用法 |
| ★★ | `docs/defensive-patterns/remote-and-api.md` (12 KB) | **与 HTTP 路由安全直接相关** |
| ★★ | `docs/defensive-patterns/conversation-and-session.md` (22 KB) | 会话类插件的防御模式 |
| ★★ | `docs/subsystems/system-prompt.md` (15 KB) | 本项目注入走的就是这条 |
| ★ | `docs/event-producer-consumer.md` (38 KB) | 事件三域的总表 |
| ★ | `docs/subsystems/storage.md` (22 KB) | 存储契约 |
| ⚪ | `docs/config-catalog.md` (306 KB) / `persistence-catalog.md` (388 KB) | 全量配置/持久化目录，**体量大且易过时**，需要时单查 |

**下载命令**（本机已验证可用）：

```powershell
$base = 'https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master'
$r = Invoke-WebRequest -Uri "$base/docs/subsystems/session-projection.md" -TimeoutSec 60 -UseBasicParsing
$text = ($r.Content -replace "`r`n", "`n")
[System.IO.File]::WriteAllText("docs-dsh-api\official-session-projection.md", $text,
  (New-Object System.Text.UTF8Encoding($false)))
```

> ⚠️ 必须做 `-replace "\r\n"` 与无 BOM 写入（**硬约束 20**：工作区行尾必须 LF）。
