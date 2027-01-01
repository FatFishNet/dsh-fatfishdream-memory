# 更新日志

> ⚠️ **行号不再维护（2026-12-04）。** 本文件里的行号是**发布当时**的快照，
> 记录的是「那次修的是哪一处」，不是「现在在哪一行」—— 请**按符号名搜**定位。
> 本文件是历史记录，按规矩不改写已发布的段落。

## 1.4.9（2027-01-01）

> **本版是注入稳定性修复与客户端日期显示修复，没有新增功能、页签、路由或依赖。**
> **schema 仍是 v6，没有迁移，升级无需任何操作。** 包导出、HTTP 请求/响应、事件与补记链路均未改变。

### 修复

- `routeTable` 只输出主题集合，不再显示逐笔变化的条数；排序从 `COUNT(*) DESC` 改为 `topic COLLATE NOCASE, topic COLLATE BINARY`，主题集合不变时注入逐字节稳定。
- 每写一条流水不再改变记忆注入，避免宿主重发 runtime-context 快照而触发多余续步、空回复和额外 token 消耗。
- 注入沙箱新增写流水后 SHA 不变、新主题打破恒定、名次交叉、大小写并列确定顺序、撤销规则独占主题等回归；旧计数渲染与旧 count 排序两种变异分别触发 12 / 6 条断言失败。
- `client.js` 的 `fmtTime` 改用本地日历年月日构造 UTC 午夜计算日差，修复有夏令时（DST）时区在春季切换日后的 1–2 天里「昨天」显示成「今天」、「前天」显示成「昨天」的问题；同时消除 `client.js` 的 TS2362/TS2363 两条类型诊断。只改客户端显示，不涉及存储与接口。

### 兼容性与验证

- 补记判定仍只认 `recordTurnLogWrite` 的真实写入凭据；`prepareCall` 生成、内部 nonce 写入、scope 传递与重试链路未改。
- 6 条补记/记账相关回归共 464 条断言通过；全量回归 `TOTAL=183 FAIL=0`；注入沙箱 `PASS=45 FAIL=0`；类型基线 `125/125`（无新增）。
- 重启后 `include:dsh-memory` 为 active、健康检查 13/13；连续写入三条流水未出现「仅 system-reminder、无用户问题」的空快照唤醒。

### 开发工具与测试

- 新增 `_dbpreview/typecheck.mjs` 与 `_dbpreview/typecheck-baseline.json`：按 `jsconfig.json` 调 TypeScript 引擎并与基线对比，手动运行、不在 `run-all`；当前 125 条诊断，`client.js` 剩 3 条类型声明噪音。
- 新增 `_dbpreview/selfcheck-client-fmttime-dst.mjs`（18 断言；子进程按 `TZ=America/New_York` / `Asia/Hong_Kong` 执行真实 `fmtTime`；3 个临时副本变异均 exit=1），并登记 `run-all`（脚本数 182 → 183）。
- 移除过期的 `show-injection.mjs`（原 `_dbpreview` 手工辅助脚本），现行文档（`TESTING.md`、`维护手册.md`、`test-injection-sandbox.mjs` 注释）已清理引用。

### 文档

- 根 README、包内 README 增加 1.4.9 说明；项目地图升 v66（`fmtTime` 修复、类型检查工具与新回归）；踩坑清单、踩坑详录、维护手册、TESTING 中「记忆索引仍显示条数」的旧描述同步为「只列主题、不显示条数」；TESTING 增加类型检查用法与 DST 回归条目。

## 1.4.8（2026-12-30）

> **本版是 2026-12-27～30 的全量代码审计（A/B/C 系列）与两批复查（R 系列）修复；没有新增功能、页签或开关。**
> **schema 仍是 v6，没有迁移，升级无需任何操作。** 无新增路由（仍 27 条）；`engines.dsh` 仍为 `>=0.3.0-rc.0`；健康自检正常 13 项（显式 root 被忽略时条件追加第 14 项 `config:root-ignored`）。DSH 0.4.0-rc.2 已实测（四层确认通过、health 13/13）。

### 安全与边界

- 标记通道两端统一为行首严格 `<!--mem-log`（客户端去缩进、不再吞 `mem-fact/note/fix`），服务端保持 5 捕获组；流式参数名前缀、双 `-->` 与 CRLF 判定一致（A14/C16/R15）。
- 危险路由改方法级意图头：写方法需 `x-dsh-memory-intent: 1`，GET/HEAD/OPTIONS 放行，`POST /heartbeat` 仍强制；`/scope/delete/status` 补只读白名单；修复增强页 GET 403 回归（B04/R12）。
- `resolveRealPath` / `assertNoPathLinks` 拒绝符号链接与 junction；`migrateRoot` 目标禁止落在已登记工作区；`moveProject` 在文件系统/state 变更前拒绝 UNC `\\` / `//`；`resolveRoot` 拒绝 Windows 相对路径与 `~foo`（B08/B11/C25/R16）。
- 目录权限紧急授权从 AU Modify 收窄为只授当前用户 F，不授 AU/BU/WD；`canRead` 改真读、SDDL `hasLooseAcl`、`verify===null` 记 DEGRADED，失败回读/重试/快照回滚并透传 detail（B07/C35/R19/R09）。
- 写路由请求体 `retryable` 错误分类（A04）；scope 名与已登记项目校验（A05）；`/log` 增加会话格式与生命周期门、`isValidSessionId` 接受裸 UUID（C26/R02）；backfill 改内部 nonce + `x-dsh-memory-backfill` 头（C26/D07）。

### 数据一致性、迁移与记账

- `migrateRoot` 增加 `.dsh-migrate-journal.json` 迁移日志、启动时 `recoverMigrateJournal` 重放、窗口内 409 守卫与心跳串行队列（A03）；`.dsh-migrate-in-progress` 哨兵支持失败后半成品目录按 `source` 安全重试（B2）。
- `state.json` 损坏改为显式 diag 降级，不再被吞成「无数据」；注入返回最小声明段，标记兜底跳过 `appendLog` 防 `__global__` 污染（A07/R03）。
- FTS 同步对历史脏行自愈并记录 `fts-orphan-skipped`（A09/C18/R17-B12）；`openMemoryDb` 初始化失败先关闭句柄、VACUUM 失败 `onWarn`（R10/R17-B12）；事务统一收敛到 `beginTransaction` / `commitTransaction` / `rollbackTransaction`（复查批）。
- 写入记账统一 `recordTurnLogWrite`（A06/R17-A06），`/memory append` 亦接入；`countHeartbeat` 统计同一行非重叠出现次数（C31）；`turnTextSnapshots` / `collectTurnTexts` 按真实 seq 取本轮文本，会话 Map 统一清理并设容量上限（B14/B17/B19）。
- 情绪判据：`不太` 入 `DIMINISHERS`、礼貌语移出反讽信号，新增 `POLITE_SARCASM_WORDS` / `POLITE_SINCERE_WORDS` 与否定感知的 `RESOLUTION_MARKERS` 豁免；修 `stripNoise` 同形引号偶数配对误删真实情绪词（R05/R18-C30）。
- 附件/图片消息在 `archive` 写入带 `role` 的占位而非丢弃（C33/D05）；启动期「指针根 ≠ 配置根」记录 `root-pointer-config-mismatch` 并在 `/state` 暴露 `pointerRoot`（R11）；`/entries` 与 `/scope/list` 对 `profile` / `emotion` / `archive` 的列表契约收敛为 `[]`（C21）。

### 接口与行为变化

- `/root/move` 配置写失败不再回滚：返回 `200`、`ok:true`、`configWritten:false`、`needsRestart:true` 与四要素 `warning`，界面以警告样式提示（D-R01/D-R01b）。
- `/state` 新增 `heartbeatMaxBytes`（C06）、`pointerRoot`（R11）、`rootIgnoredReason`（R16）；显式 root 被忽略时健康检查条件追加失败项 `config:root-ignored`（R16）。
- 6 个只读路由在库不可用时统一返回 `503`（B16/R07）；`/entry/topic` 单条不存在返回 404、批量零部分写入（B03）；`/memory` handler 最外层补 try/catch（R06）。
- `/search` 显式拒绝 `topic` 参数（只要传了就返回 400，结果里的 `topic` 字段仅用于展示）。

### 客户端（client.js）

- 修复请求竞态与过期响应覆盖（请求号 + `payload.table` + busy 锁行，A10）。
- 非流水页截断提示与计数（C01）、删除后页码钳制（C02）、scope 选择失效回退默认（C03）、`loadInfo` 三态与旧响应防闪回（C05）、操作提示不被 `load()` 清掉（C11）、确认态随预览/武装失效重置（C09）。
- 心跳按 UTF-8 字节限额（`TextEncoder` + `/state.heartbeatMaxBytes`，C06）；根目录占位符由 `overview().dirName` 派生（C07）；卸载清理 `DOMContentLoaded` 监听（C12）；码点预算截断与 `summary` 兜底对齐 SQLite（C20）。

### 回归与文档

- 测试脚本 **125 → 182**（净增 57：56 个 `selfcheck-audit-*` + `faultinject-migrate-sentinel`）；15 个既有 `faultinject-*` 改为 `os.tmpdir()` 临时副本模式；47 个变异锚点全匹配，全量回归 `TOTAL=182 FAIL=0`。
- `docs/项目地图.md` 升 v61；`docs/TESTING.md` / `TESTING-INDEX.md` 同步；`docs-dsh-api/v0.4.0-rc.2` 归档 353 文件（rc.1 仅存历史记录）。

## 1.4.7（2026-12-24）

> **本版新增增强功能第二组「禁止等待子代理（wait_agent）」，并修复并发写入、改名状态同步、文件缓存与空查询等一批静默缺陷。**
> **schema 仍是 v6，没有迁移，升级无需任何操作。** 无新增路由（仍 27 条）。

### 新增：增强功能第二组「禁止等待子代理（wait_agent）」

- 第 9 个页签「增强功能」新增第二组，开关 `disableWaitAgent`，**默认关闭**，配置存
  `<记忆根>/enhancements.json`；**开关改动保存后重启 DSH 才生效**。
- 开启后新会话、恢复会话与子代理都不再向模型提供 `wait_agent`：用 DSH 原生
  `tools.restrict({ deny: ['wait_agent'] })` 把它从该 agent 的工具表隐藏
  （装载时对已在线的 agent 补挂，之后 `agent/created` 对新 agent 挂；agent 销毁或
  插件卸载时释放）。**不注册新工具、不改系统提示**；只影响 `wait_agent`，
  `send_message` / `list_agents` / `interrupt_agent` 与后台任务 `job_output` 不受影响。
- `GET /api/dsh-memory/enhancements` 增加 `disableWaitAgent` 组
  （`enabled` / `effective` / `restartRequired` / `error` / `agentsRestricted` / `agentsScopeReady`）。
  `POST` 接受 `{ batchToolCalls?: boolean, disableWaitAgent?: boolean }`；
  `{ enabled: boolean }` 仍是 `batchToolCalls` 的旧别名。
- 健康自检 **11 → 13 项**：新增 `enhancement:batchToolCalls` / `enhancement:disableWaitAgent`
  （开关开启但未生效时报告失败）；`/state` 的 health 增加 `registrationErrors`，
  事件注册失败计入对应事件检查。
- 已知限制（与外部 / 宿主交互）记在包内 README：Agent Teams 的 `team:policy` 提示
  仍可能提到 `wait_agent`；workbuddy 路由的 `tool-removal` 提示可能不渲染；
  `complete:true` 或同名 section 可能静默替换 `batchToolCalls` 段；旧
  `dsh-batch-tool-calls` 残留未加载。

### 增强功能：状态与失败语义

- `disableWaitAgent` 的 `effective` 初值为 `false`，只有 agents 服务注入就绪且挂载零失败后
  才为 `true`；失败是进程级 sticky——成功的 `restrict` 不会清掉之前的失败记录。
  `tools.get('wait_agent')` 缺失只记一次 `enhancement-wait-agent-tool-absent` 日志，不判失败。
- `batchToolCalls.restartRequired` 改为「保存值 ≠ 装载值」，与 `disableWaitAgent` 统一；
  不再拿实际生效值比较（装载失败 / 未生效时会被误报成待重启）。
- 限制的清理改用 `agent.ctx.effect(...)`，不再依赖 `agent/disposed` 监听。
- `migrateRoot` 复制根级文件前等待在途增强功能写盘（`awaitEnhancementWrites`）；
  迁移窗口内（含已入队的在途写）`POST /enhancements` 返回 409「记忆根目录正在迁移」。
- 增强功能写队列遇读盘错误（非坏 JSON）拒绝写入，`POST /enhancements` 返回 500，
  不再用默认配置覆盖用户配置。
- GUI：`sectionError` 改从 `/enhancements` 响应顶层读取（1.4.6 误读
  `batchToolCalls.sectionError`，提示段注册失败时界面不显示原因）；第二组状态行补齐
  「仍有 N 个 agent 保持限制至重启」与「尚未确认生效」中间态。
- 配置容错：`null` / 数组 / 数字等非对象 JSON 也标 `corrupt: true`（与坏 JSON 同恢复语义），
  重新勾选可写回干净配置；非对象配置不注册 section、不注入 agents，装载不中断。

### 加固：`/enhancements` POST 请求体处理

- 输入错误的 `Error` 对象带内部 `code`（`BODY_TOO_LARGE` / `INVALID_BODY_JSON` /
  `INVALID_BODY_TYPE`），`POST /enhancements` 据此分别返回 **413 / 400 / 400**
  （1.4.6 时这些输入不合法一律落到 500）；响应体仍是 `{ ok: false, error }`。
- 读流体量超限即早停（`readBody` 超 8MB 即抛）是 1.4.6 已有的行为，本版补的是 code 映射。
- 原有校验不变：没有可写字段 / 非布尔 → 400，非 GET/POST → 405。

### 修复：并发请求被误拒（`serialize` 串行队列）

- 原来用全局布尔 `inSerialize` 判「锁忙即拒」：只要一个任务还在 `await`，另一个独立调用方
  也会被当成重入直接以 `SERIALIZE_REENTRY` 拒掉。
- 改用 `AsyncLocalStorage` + `currentOwner` token：只有**同一执行链**在任务内部再次调用
  （`getStore() === currentOwner`）才立即以 `SERIALIZE_REENTRY` 拒绝（保留防死锁语义），
  其它异步上下文一律正常排队；`finally` 复位 `currentOwner`。
- `onSerializeReentry` 的 `at` 改取调用栈第 2–4 帧（`slice(2, 5)`），不再每条日志都是
  serialize 自身的栈帧。

### 修复：`/scope/rename` 改名「假成功」

- 原来库已改名但 `state.json` 同步失败时只 `logger.warn` 并返回 200 `ok:true`。
- 现在返回 HTTP **500** `partial: true`（`renamed: true`、`stateSynced: null`、
  `stateSyncError`、`ok: false`），写 `scope-rename-state-sync-FAILED` 诊断；
  客户端 `doRename` 增加 `partial` 分支：清空成功卡与预览，红字报错并刷新工作区列表。

### 修复：写盘后读到旧缓存（`atomicWrite`）

- `atomicWrite` 落盘成功后立即 `syncCache.delete(path)`：同 size、同 mtime 的陈旧缓存条目
  不再让 `state.json` / `policy.md` / `enhancements.json` 的后续读取拿到旧内容。

### 修复：空查询退化成全量（`/entries` 与 `/archive`）

- `/entries`（须带 `table` 的 GUI 翻页接口）与 `/archive` 的 `q` 为空白或含 `\0`（清洗后无词）时，
  `listEntries` / `listArchive` 原来遇到 `buildMatchQuery(q)` 返回 `null` 就不加 MATCH 条件、
  返回全量列表；现改为返回空结果（`rows: [], total: 0`）。不传 `q` 仍不筛选。
  `/search` 不受影响：空白 `q` 直接 400，`dbStore.search` 的匹配器守卫 1.4.6 已存在。

### 修复：`/root/move` 与 `/scope/delete` 并发互斥

- `/root/move` 新增迁移中互斥：`migratingWindow === true || rootMoveInFlight === true` 时返回
  **409** `code: "ROOT_MOVE_IN_PROGRESS"`；进入后置 `rootMoveInFlight = true`，
  只有认领者（`claimedRootMove`）在外层 `finally` 复位，409/400 早退请求不会误清别的请求的占位。
- `/scope/delete` 的 `scopeDeleteBusy` 同样改为只有认领者（`claimedScopeDelete`）在 `finally` 复位。

### 回归与文档

- 测试脚本 **118 → 125**：
  - 12-22 补入 `selfcheck-enhancements-migrate`（10）、`selfcheck-enhancements-runtime`（126）；
  - 12-24 新增 `selfcheck-mutation-tool-guard`（35）、`selfcheck-scope-rename-state-sync`（12）、
    `selfcheck-enhancements-edge`（68）、`selfcheck-b5-migration-race`（52）、
    `selfcheck-enhance-tab-status`（37）；
  - 扩展 `selfcheck-query-nul`（25→40）、`selfcheck-serialize`（30→35）、
    `selfcheck-enhancements`（42→101，11 个故障注入）。
- 测试基建：`meta-mutation-test.mjs` 加 `isMainModule` 主入口守卫（`import` 不再触发变异）、
  单实例锁、按 PID 的 `.mutbak` 备份与信号同步恢复；47 个变异锚点全匹配。
- 本版 `run-all` **TOTAL=125 FAIL=0**；地图 / 文档 11 个校验器全部 exit 0。
- 同步更新：`README.md`、包内 `README.md`、`docs/项目地图.md`（v36）、`docs/TESTING.md`、
  `docs/TESTING-INDEX.md`、`docs/维护手册.md`、`docs/踩坑清单.md`、`docs/踩坑详录.md`、`CONTRIBUTING.md`。

## 1.4.6（2026-12-18）

> **新增第 9 页签「增强功能」**（页内第一组「工具并发调用」）；
> **只适配 DSH 0.3.0 及以上**（`engines.dsh` 保持 `>=0.3.0-rc.0`，0.2.2 及更早会被拒绝安装）。
> **schema 仍是 v6，没有迁移，升级无需任何操作。**

### 新增：增强功能页签（第 9 个，id `enhance`）

- 页内第一组标题「工具并发调用」；总开关 `batchToolCalls` 默认关闭，配置存
  `<记忆根>/enhancements.json`（缺文件/坏 JSON 回落关闭且不改写，未知键保留）。
  **开关改动保存后重启 DSH 才生效**，运行中的会话提示前缀不因拨动开关而改变。
- 开启后注册 `systemPrompt.section`（`fatfish:batch-tool-calls`，order 9500）：
  互不依赖的只读调用尽量同一步发 3–5 个、多条独立 shell 合并成一次
  （要拿两条结果用 `;` 或分开调用，只有后一条依赖前一条成功时才用 `&&`）；
  有依赖、同文件 edit、read→edit、破坏性操作照旧单步。
  **不写对话、不注册工具**；关闭时零注入。
- 新增 `GET/POST /api/dsh-memory/enhancements`：GET 返回保存值 `enabled` 与
  当前进程实际生效值 `effective`（含 `restartRequired` / `sectionError` / `corrupt`）；
  POST 只接受布尔 `enabled`，写盘走 `atomicWrite` + 串行队列；迁移窗口内 POST 返回 409。
  路由数 26 → **27**。
- GUI 页签底部贴本机实测：同一组 4 个 read 调用，并发 1 步 / 2 次请求输入 53,567 token
  （缓存命中 20,992）、输出 726；串行 4 步 / 5 次请求输入 128,805 token（缓存命中 108,800）、
  输出 768 → 省 75,238 输入 token（约 58%），输出仅差 42；注入段本身约 147 token/步，
  属于输入侧，命中缓存后成本更低。

### 兼容：只适配 DSH 0.3.0 及以上

- 删除增强功能里 `systemPrompt.section` 缺失的老宿主守卫（`effective:false` +
  `sectionError` 语义不变；注册抛错仍由 try/catch 上报）。
- 清理 `auth: 'anonymous'` 注释里的旧版说明；更新两个 README 的当前兼容性说明；
  修正 `_dbpreview/tool-c1-probe-static.mjs` 的旧文档路径（v0.2.2-rc.5 → v0.3.0-rc.4）。
- `docs-dsh-api/v0.2.2-rc.5/` 保留为「历史对照 · 非支持版本」；`engines.dsh` 不变。

### 回归与文档

- 新增 `selfcheck-enhancements`（42 断言 + 2 个故障注入），`run-all` 117 → **118**；
  本版 `run-all` **TOTAL=118 FAIL=0**。
- 同步 `README.md`、包内 `README.md`、`docs/项目地图.md`（v30）、`docs/TESTING.md`、
  `docs/TESTING-INDEX.md`、`docs/维护手册.md`。

## 1.4.5（2026-12-15）

> **安装声明：`engines.dsh` 已收紧为 `>=0.3.0-rc.0`** —— DSH `0.2.2` 及更早的宿主**会被拒绝安装**。
> 本版**代码**仍同时兼容 `0.2.2-rc.5` 与 `0.3.0-rc.2`，但那是为了**开发机升级窗口不中断**的过渡措施，
> 不是「继续支持 0.2.2」的承诺。仍停留在 0.2.2 的用户请固定使用 `1.4.4`。
>
> ⚠️ 为什么下限写 `-rc.0` 而不是 `>=0.3.0`：semver 默认不允许预发布版本匹配范围，
> `>=0.3.0` 会把当前的 `0.3.0-rc.2` 判成**不满足**（2026-12-15 实测两个 semver 实现结论一致）。
> 宿主自身判断时常带宽松口径，但插件**不能赌这一点**。
>
> 本版含 **12-13 PS 5.1 兼容批** 与 **12-14 七批修复**（2026-12-13 全量审计问题单），
> 以及 **0.3.0 路由鉴权适配**与随后两轮测试报告驱动的修复。
> 排列按对用户的影响从重到轻（沿用 1.3.0 惯例）。**schema 仍是 v6，无迁移，升级无需任何操作。**

### 真 bug 两件（A 批）

- **GUI 编辑 emotion 正文必 400**：`updateText` 对非 logs 表写死 `SELECT text,topic`，emotion 无
  `topic` 列 → SELECT 先抛。改按实际列查。回归 `selfcheck-emotion-updatetext`（21 断言 + 变异）。
- **purge / hardDelete 遇 FTS 脏行卡死删除**：两处裸 `removeFts` → 换 `removeFtsRowSafe`。
  回归 `selfcheck-fts-safe-delete`（56 断言，M1/M2 还原旧代码必红）。

### 静默风险三件（B 批）

- **补记兜底「可重试」实际没有重试路径**：瞬时失败那轮永久丢。新增 `scheduleBackfillRetry`
  （上限 2 次、60s 延迟泵、`notBefore` 闸门），超限 `backfill-gave-up` 留痕。回归 43→**126** 断言 + 5 变异。
- **`/entry/upgrade-global` 不可逆但不在 DANGER_ROUTES**：补意图头闸门（10→11 条）+ GUI 二次确认
  + 根/包内双 README 同步。回归 88 断言 + 3 变异。
- **icacls 判据依赖英文输出**：抽 `parseIntegrityOutput`（英文文案 + SID 双判据），
  当前行为一字不差。`selfcheck-script-integrity` 26→**58**（后随 C2 至 61）断言。

### 隐性性能（C 批）

- **擦除器 O(n²) 回溯**：`MEM_STRIP_RE` 同口径阻断 + `{0,5000}?` 上界；20000 行极端密度
  1004ms → **1.00ms**，合法形态 30/30 逐字节等价；新 perf 自检 8 断言。
- **agent/created 同步 icacls ~26ms × N**：`readIntegrityLevel` 改真异步 + fire-and-forget；
  **「每次真读」一字未动**（TTL 缓存经决定性实验否决：mtime/size 对 IL-only 外力降级结构性失明）。
- **readHeartbeat 裸读盘 80.8µs/条**：换 `readCached` → **6.8µs**；ENOENT 显式抛回保诊断。回归 19 断言。
- **steerGuard 会话键无 delete**：turn/end 清理。回归 26 断言。
- （两项侦察结案不动代码：routeTable 515µs 噪音级——登记阈值缓修；stripPolicyPhrases ≈23µs/条
  且不在注入链——不修。）

### 0.3.0 路由鉴权适配（12-13）

`withSourceCheck` 注册路由时显式声明 `auth: 'anonymous'`
（DSH 0.2.2-rc.2+ 路由契约字段，默认 `required`；0.3.0 起不声明则无凭据的本机 HTTP 调用被拒，
测试机 VM 实测 401）。属「超集字段」：本机 0.2.2-rc.5 无此字段、忽略之，实测无害
（health 10/10、GET state/search 200）。来源校验（`checkRequestSource`）与危险路由意图头
（`checkDangerIntent`）不变。

### 测试盲区补防线（E 批）

E1 dom-strip 补 MEM_PARTIAL_RE 一致性断言；E2 相对路径设防（变异转红）；E3「跳过」自省；
E4 局限登记；E5 run-all 逐脚本异常透传（实战抓出 4 个不可见输出）；E6 recalc 工具认 async；
E7 faultinject 锚点全部现读化（地图 +137 零脚本改动自动适配）；E8 verify-symbol-lines 支持
5 位行号（68→70，当场抓出 map#224 真漂移并修复）。

### 文档与工具面（D 批 + F4/F5）

TESTING-INDEX 加载表入口行（doc-links 115→116）；备份目录豁免条款；selfcheck-e2e-memory 改名
tool-e2e-memory（10 处引用同步）；活引用锚点化；TESTING.md 补 6 脚本条目；CONTRIBUTING 入口链接；
`.test-progress.json` 入 .gitignore；suite 示例占位路径。回归面：`run-all` **110→115** FAIL=0、
verify-symbol-lines 90/0（核对 70）、faultinject 23/0、anchor-pairs 78/0（基线 31）。

### `log.ps1` 在 PS 5.1 下的三层缺陷修复（12-13 兼容批）

| 缺陷 | 现象 | 修法 |
|---|---|---|
| ① BOM | 无 BOM 的 `.ps1` 被 5.1 按 ANSI 解码，中文注释直接 ParserError | `WORKSPACE_LOG_PS1` 模板首字符加 `\uFEFF`；`verify-eol` 新增第 ④ 段「仓库 `.ps1` 必须带 UTF-8 BOM」（含 3 条自证） |
| ② 请求体编码 | 5.1 传字符串 body 按 ANSI 编码：中文全变 `?`、中文 topic 被 400 拒收 | 请求体改发 UTF-8 字节（`UTF8.GetBytes` + `charset=utf-8`） |
| ③ 完整性级别 | 工作区打 Low 标签；5.1 在 RemoteSigned 下拒绝执行 Low IL 未签名脚本（PS 7 不检查） | `promoteIntegrityLevel`（icacls 抬 Medium）/ `readIntegrityLevel`；两条分支都抬；判据「现在是不是 Medium」**每次真读**——首版进程内缓存会让「外力降回 Low 后再也不抬」且日志说谎，已修记坑 |

**测试机两阶段实测**：第 1 阶段 PASS=17/0，第 2 阶段（新开会话）PASS=3/0，自愈链路成立；
`workspace-write` 下第 6 节 FAIL 属环境所限，不是插件缺陷。

### 兼容性测试脚本换代

删除 `compat-smoke-test.ps1`，由 `_dbpreview/tool-compat-test-suite.ps1` 取代；
顺带修测试机报的 2 个脚本 bug 与 7 处测试自身断言缺陷
（教训：断言不许绑死用户数据快照或具体行号）。

**新增回归**：selfcheck-script-integrity（26 断言）、selfcheck-e2e-integrity（14 条，真 PS 5.1）、
selfcheck-root-drive-filter（8 条；顺带修光驱空转 bug）。`verify-eol` 9/0。

**文档同步**：AGENTS.md 新增「log.ps1 三条硬前提」；踩坑清单/详录 40→43 条；项目地图全量重算。

## 1.4.4（2026-12-12）

**本版主线：给「删掉一个工作区」这件事做了一条带四道闸、可备份、可恢复的完整链路。**
外加若干处修复与加固（WAL 体积、`logs` 检索权重、库不可用时的文案、`/log` 请求体）。
**schema 仍是 v5，无迁移，升级无需任何操作。**

### 工作区清理的已知边界（如实记录）

这份功能做了两轮独立审计（安全面 / 数据面），**高危项已全部修复**，
但仍留两条边界。写在这里而不是藏着，是因为它们决定了「这个功能能信到什么程度」：

1. **行数指纹抓不住「换掉中间某行、头尾 id 不变」**。
   指纹含三表行数 + 每表 `minId`/`maxId`，所以「删一行 + 加一行」会被抓住
   （审计 M-2 已修）；但若替换的那一行恰好不改变首尾 id，指纹相同会放行。
   影响仍限定在**同一个 scope 内**、且有备份，不会波及别的 scope。
   要彻底消除需在 arm/delete 各扫一遍全量内容哈希 —— 40MB 库不划算，**选择接受**。
2. **VACUUM 失败的界面表现未实测**。
   数据已删、失败原因会通过返回体 `vacuum.ok=false` + `error` 透出，
   GUI 结果面板也有红字「空间未回收，不影响删除结果」；但这条分支**逼不出来**
   （只读文件、并发读事务都没构造出失败），所以「界面实际长什么样」属于
   **未验证**，不能算已确认正常。

其余已知取舍：解锁接口与 `/purge` 同级（挡不住本机进程，只防同源页面误触）；
`VACUUM INTO` 不能参数化（SQL 侧已转义单引号）；`onAfterDelete` 失败时
数据已删但 `state.json` 未注销（`hookError` 会透出，有备份）。

### 从备份恢复单个工作区（新增）

新增 `_dbpreview/tool-restore-scope.mjs` 与包内文档 `RESTORE.md`。
**只把某一个 scope 的行搬回去**，不动其他工作区 —— 这与 `STORAGE.md` 里
「整库覆盖」的老建议有本质区别（后者会把备份之后所有 scope 的新数据一起退回）。

三个必须知道的限制：① 重新 INSERT 后 **`id` 会变**（靠 scope+ts 关联，功能无影响）；
② **必须重建 FTS**（工具已自动做）；③ `state.json` 的项目登记**不会自动补回**。

### 工作区清理：彻底物理删除某个 scope（GUI 第 8 页签）

**新能力**：把某个工作区的全部记忆**物理抹除**——`rules` / `logs` / `archive` 三表中
`scope = X` 的行（含 `archive` 原文层，这是全系统唯一能删原文的入口）。
`profile` / `emotion` 没有 scope 列，**不动**；`rules` 里 `__global__` 的全局规则**保留**。

**默认锁定、页签按钮开启**（2026-12-12 按用户要求调整）：四条路由
（`status` / `unlock` / `arm` / `delete`）**始终注册**，默认锁定：
锁定态下 `status` 只回 `{locked:true}`，`arm` / `delete` 一律 **403**。
GUI 第 8 页签点【开启删除功能】解锁 **10 分钟**，超时自动重新锁定，
也可点【关闭删除功能】立即锁回。环境变量 `DSH_MEMORY_ALLOW_SCOPE_DELETE=1`
仍保留作「启动即解锁」的高级用法。
⚠️ 解锁接口与 `/purge` 同级：**挡不住本机任意进程**，只防同源页面误触 —— 这是便利换来的取舍。

**四道防手滑**：
0. **解锁门**：默认锁定，页签按钮开启 10 分钟，超时自动锁定（`createUnlockGate`）；
1. **双确认**：手输完整 `scope` 名 + 当前**合计行数**，后端都校验；
2. **行数指纹** `sha256(scope, rules, logs, archive)`：arm 时算、delete 时重算，
   不等说明期间库被改过 → **409**（防 TOCTOU）；
3. **一次性令牌**：arm 签发、5 分钟过期、delete 用掉即废。

**删除顺序**（每一步都有理由）：
`VACUUM INTO` 全量快照 → 重新打开备份核对三表行数 → 事务内**逐行 `removeFts` + DELETE**
→ 事务外注销 `state.json` 里挂在同一 scope 的项目 → `VACUUM` → 写 `manifest.jsonl`。
备份放 `<记忆根>/_scope-delete-backups/`，**永不自动删**。

**共用 scope 必须标红**：`state.projects` 的键是目录名，条目可带 `.scope`。
实测「大白饭」的 scope 是 `SoftTest`，两者共用 → 按项目名删会误删两个项目，
所以 GUI **按 scope 操作并标出关联目录**。

**界面口径（2026-12-12 按用户反馈调整）**：
- 列表**不显示 `__global__`**，页签说明也不再提它 —— 全局规则属于用户级配置，
  归「规则与偏好」页管理，放在工作区清理里只会让人误以为它能当工作区删。
- 双确认要填的是**合计行数**（与卡片上的「合计 N」一致），**不是** `archive` 行数。
  早先要用户输原文层行数（常为 0），与看到的合计对不上，被当成「检测坏了」。

**输入加固（2026-12-12 安全测试后）**：`confirmCount` 只接受**整数或纯数字字符串**，
拒绝数组 / 布尔 / 带空格 / 小数等隐式转换。

**工作区名不设字符限制（2026-12-12 用户纠正）**：`slugify` 只替换 `\/:*?"<>|` 与空白，
大小写、点号、括号、各国文字、emoji 都会保留；因此保留值只认**精确的 `__global__`**
（区分大小写），`all` / `ALL` / `__GLOBAL__` 都当合法工作区名；备份文件名也只替换
操作系统非法字符、保留其余字符。若某个磁盘目录名恰好叫 `__global__`，注册时
**把记忆名锁成大写 `__GLOBAL__`**（目录名不动），避免与全局规则撞同一个 scope。

**回归**：`_dbpreview/selfcheck-scope-delete.mjs`（**62 断言**：纯逻辑 + 解锁门 TTL +
真实临时库，验证备份可开且行数吻合、删后 FTS 无孤立索引、profile/emotion 一行未动、全局规则仍在）
+ `faultinject-scope-delete.mjs`（**6 个变异**全部 KILLED，含「解锁门永不过期」）。`SCRIPTS` 95 → 97。

**改动文件**：新增 `scope-delete.mjs`（纯逻辑 + 解锁门）；`db-store.mjs` 加 `deleteScope`；
`index.js` 始终注册四条路由（`status`/`unlock`/`arm`/`delete`）+ 4 条进 `DANGER_ROUTES`；
`client.js` 加第 8 页签（含【开启删除功能】按钮与 10 分钟倒计时）。未改 schema，版本号不变。

### WAL 文件不再无限膨胀

**现象**：`memory.db-wal` 会永久停在历史峰值。2026-12-11 实测：文件 36.20 MB，
但里面只有 **2.68 MB** 是有效帧，**33.50 MB 是上一代残留的废弃帧**——
纯占磁盘，数据一条不少。

**根因**（两条叠加）：

1. SQLite 的 autocheckpoint 是 **PASSIVE** 模式：每涨满 1000 页（约 4 MB）
   就把数据写回主库，但**文件本身不缩**。只有 `TRUNCATE` 或 `close` 才缩。
2. 本插件**从不在退出时 close**（全仓只有 `rebindDbStore` 会调）。
   于是 SQLite 那条「最后一个连接关闭时 checkpoint 并删除 WAL」永远不会执行。

结果：一旦某次大事务把 WAL 顶到 30+ MB，文件就再也回不去。

**修法**：`openMemoryDb()` 里加 `PRAGMA journal_size_limit = 4194304`（4 MB，
与默认 autocheckpoint 阈值 1000 页同量级）。SQLite 会在**后续 checkpoint 完成后**
自动把文件截回上限内。

**三个要点**（都是实测，别想当然）：

- 它是**连接级** PRAGMA，不写进数据库文件 —— 验证必须走 `openMemoryDb`，
  裸连接读到的是默认值 `-1`。
- 它是**延迟回收**，不是提交即缩：大事务提交那一刻 WAL 仍是峰值，要等下一次
  autocheckpoint 才截（实测 19.70 MB → 4.00 MB）。
- 小事务下 WAL 本来就被 autocheckpoint 稳定在 4 MB，**设不设都一样**；
  它的价值在大事务把峰值顶高之后还能收回来。

**不依赖 DSH 关闭**：清理全在运行中完成。关闭时会不会执行合并，这里不押注。

**回归**：`_dbpreview/selfcheck-wal-size-limit.mjs`（8 条断言）。含大事务撑峰值 +
反向验证（去掉上限后 WAL 必须停在 > 10 MB），确保断言不是恒真。

**顺带修了一个测试盲区**：`selfcheck-batch5-20261117.mjs` 里
`/CREATE TABLE IF NOT EXISTS logs \([\s\S]*?review/` 没限定在表定义内，
会被任意处的 "review" 误触发（本次就是被注释里的 `_dbpreview` 命中，
"preview" 含子串 "review"）。已改为先截出表定义再判断。

### 检索：`logs` 的 bm25 权重把 keywords / summary 弄反了（2026-12-11）

**现象**：`LOGS_BM25 = bm25(logs_fts, 3.0, 2.0, …)`，而 `logs_fts` 的列序是
`summary, keywords, text, topic, seg` —— 按列位第 1 个数落在 `summary`，所以**实际是
summary 权重 3 / keywords 2**；这与 2026-11-14 设计决议「keywords 3 / summary 2」正好相反
（源码注释、`STORAGE.md`、`DECISIONS.md` 也都写的是 keywords 最高）。

**影响面**：只影响 `logs` **同表内**排序，且**仅对英文/拉丁词有效** —— 中文查询只命中
`seg` 列（权重 1），所以日常中文检索感知不到。

**修法**：改为 `bm25(logs_fts, 2.0, 3.0, 1.0, 1.0, 1.0)`，注释/`STORAGE.md` 同步。

### 记忆库不可用时的提示不再误导（原「回退文件存储 / 文件模式」）（2026-12-11）

**现象**：数据库打不开时，日志与约 17 处路由/状态文案仍写「回退到文件存储」
「当前为文件模式，统计即真实数据」。但文件式记忆 2026-11-13 已删除，此时**记忆完全不可用**——
两套说法互相矛盾，故障期会把排查引向「降级但还能用」的死路。

**修法**：统一改为「记忆库不可用（文件式记忆已移除，不会回退）」口径。

### `/log` 请求体：加 8MB 上限 + 坏 JSON 返 4xx（不再 500）（2026-12-11）

**现象**：`readBody` 收集请求体**无体积上限**；坏 JSON / 非对象 body 时 handler 取字段
抛 `TypeError` → 被 catch 成 **500**（应 4xx）。

**修法**：加 8MB 上限（流式早停）；坏 JSON / 非对象显式抛错，路由 catch 返 4xx。
**回归**：`selfcheck-request-body`（9 条）+ `faultinject-request-body`（M1/M2/M3 改坏必红）。

### 内部：`readBody` 解析逻辑抽成顶层纯函数 `interpretRequestBody`（2026-12-11）

把「限长 + parseJson(BOM) + 必须是对象」从 `apply` 闭包里的 `readBody` 抽成顶层纯函数
（`readBody` 只保留流式早停），使其可单测、可故障注入。`run-all` 脚本 **93 → 95**。

---

## 1.4.3（2026-12-04）

用户的记忆库是本机明文 SQLite，里面是全部对话原文。这一版补的是**谁能碰它**，
外加一处**用户能直接感知的语义修正**。

### 删除变成真删（画像 / 规则 / 情绪）

以前点「删除」，条目只是标记成 `deleted` —— 行还在库里、还占体积、检索也可能命中，
和「停用」几乎没区别。实测 `profile` 表 14 条里有 10 条是 `deleted`，
用户删掉的东西其实一直躺着。

现在这三类的「删除」是**物理删除，不可恢复**：

- 同步清理全文索引（否则会出现「搜得到、点进去 404」的静默故障）
- 事务包裹，不会留下「主表删了、索引没删」的半状态
- GUI 改成**两步确认**（点一次变「确认删除？」，5 秒内不点自动收回），
  提示语也从「软删除，可恢复」改成「已彻底删除（不可恢复）」

**记忆流水（`logs`）仍然保持软删** —— 那是历史记录，可恢复、留痕有独立价值。

### 两道安全闸

- **不可逆操作要带请求头**：物理删除、搬记忆目录、改 scope 名、删单条、VACUUM
  现在要求 `x-dsh-memory-intent: 1`。网页里的跨站脚本发不出这个请求
  （自定义头会触发 CORS 预检，而本插件不返回 CORS 头 → 预检失败）。
- **记忆目录权限收窄到当前用户**：默认权限是 Windows 继承出来的
  （`Users: 读` + `Authenticated Users: 改`），本机任何用户账号都能读走全部原文。
  现在启动时收到「当前用户 + SYSTEM + Administrators」，`memory.db` / `-wal` / `-shm`
  一并处理；**迁移记忆目录后也会重新收窄**。

**改不动的就明说**：NTFS 的 ACL 认**用户**不认**程序**，所以以你身份运行的
其他程序仍能读这个库 —— 这是本地应用的通用边界，不是本插件特有的缺口。
详见包内 README 的「安全边界」一节。

schema 仍是 v5，无迁移，升级无需任何操作。

## 1.4.2（2026-12-03 ~ 12-04）

修了迁移记忆目录时的窗口丢数据问题（原文归档那层不可再生），
现在窗口内的写会先落旧库、切库后自动补进新库。

加了 HTTP 路由来源校验：跨站网页和 DNS rebinding 一律 403，
实测写流水和查询完全不受影响（各种查询形态都验过）。

schema 仍是 v5，无迁移，升级无需任何操作。

## 1.4.1（2026-11-21 ~ 11-29）

> **本版主线：把「静默失效」这一类缺陷集中清了一遍。**
>
> 1.4.0 发出之后这 **9 天**，工作区里累积修了 **13 项**互相独立的缺陷。
> 它们的共同特征和 1.4.0 一样：**不报错**。测试全绿、日志干净、`node --check` 通过，
> 而行为是错的 —— 要么数据没落地，要么界面吞掉了内容，要么错误被顶掉查不到。
>
> 同期新增 **10 个回归脚本**（77 → 87），源码净变化 **+770 / -67 行**。
>
> **版本号 1.4.0 → 1.4.1**：补丁级。**schema 仍是 v5，无迁移，老用户升级无需任何操作。**

### 一、13 项静默缺陷修复（2026-11-28 集中处理）

按影响面分三组。**每一条都有实测位置和回归脚本**，详见 `docs/TODO.md` 第五节。

#### A 组：数据可能没真正落地（最严重）

| # | 缺陷 | 用户会遇到什么 |
|---|---|---|
| **N** | `removeFts` 的 `row` 默认 `null` → contentless FTS 的 `'delete'` 拿不到原值反查，**索引项删不掉** | 删掉的规则**仍被检索命中**；或抛 `database disk image is malformed`（错名指向「库坏了」，比静默更误导） |
| **Z** | 三处裸 `d.exec('ROLLBACK')` 未包 `try` | 回滚本身抛错时**顶掉原始错误** —— 手册里那句「让用户看懂发生了什么」的 `throw new Error(...)` 永远走不到 |
| **D** | `writePointer` 裸写 + 空 `catch` | 写指针中途失败 → 文件半截 → 下次启动读不到安装位置。现改 **temp + rename 原子写** |
| **G** | `readState` 三种失败全 `return fallback`，不记日志不标坏文件 | 下游拿这份**空 state** 改 `projects` 再写回 → **整个项目列表被清空**，且无痕。现：损坏即改名留底 + 留痕 |
| **E** | `/heartbeat` 空 body 当作「清除收尾语」，**且无备份** | `{}` 与 `{"text":""}` 被同样处理 → 收尾语被删且找不回。现：缺 `text` 返回 400，删除前备份（`POLICY_BACKUP_KEEP = 5`） |

#### B 组：并发与生命周期

| # | 缺陷 | 为什么会出事 |
|---|---|---|
| **J** | `serialize` 无重入保护 | **重入会永久死锁，且完全静默** —— 没有报错，整个记忆写入链路就此停摆 |
| **H** | `ensureLayout` 读-改-写不在锁内，且返回的 Promise **被直接丢弃** | ① 与别的写并发时丢更新；② `apply` 是同步函数，那个 Promise 没人接 —— **「目录建好了没 / policy 同步完了没」没有任何地方在等** |
| **I** | `/memory consolidate` 裸读-改-写 | 绕开 `store.serialize` 同一把锁 → 与正常写入互相覆盖 |
| **Y** | 两处 `setTimeout` 未接 disposer（`checkWritableRoot` / `runHealthCheck`） | 插件卸载/热重载后**仍会触发一次**：前者**会写探针文件**，后者用**已失效的 `ctx`** 再盘点一遍 |
| **W** | `dbCopied` 死变量（只写不读） | 恒假分支 —— 这类字段在本项目已记过多次，`node --check` 查不出 |

#### C 组：错误被掩盖 / 前后端不一致

| # | 缺陷 | 后果 |
|---|---|---|
| **X** | `rebindDbStore` 的 `catch` **够不到** | `dbStore.close()` **不抛错**，它把失败包成 `{ok:false, error}` **返回**。写个 `catch` 等于**守着一扇不存在的门**。修法：接住返回值 + 抽 `classifyCloseResult()` 纯函数 |
| **S** | 擦除器正则 `[^`]*?` 禁止正文含反引号 | **把消息后半段一起擦掉**。实测：`结论\n<!--mem-log …带 `符号`… -->\n后半段` → 只剩 `结论\n`。修 `[\s\S]*?`，并同步 `COMPLETE_MARKER_HINT`（**漏改这处等于只修一半** —— 它决定「要不要擦」，是闸门） |
| **C** | 迁移失败提示没回答「我的记忆还在吗」 | 用户报「迁移失败」时不知道数据安不安全。现提示里直接说明 |

**另有 2 项结案不修**（**K** 跨进程 `state.json` / **F** `policy.md.pre-sync` 只写不读）——
理由写在 `docs/TODO.md`，不是忘了。

**仍有 1 项未解决**：**B**（迁移窗口内写进旧库）。已列入待办，未开工。

### 二、死代码检测的第二个盲区

`verify-functions` 认不出**单参数无括号**箭头函数 `const x = a =>`。
实测源码中 **0 处** —— 是潜伏盲区不是当前故障，但**代码一写就漏，而漏了不报错**。

同时认出：参数跨行的写法 `const x = (` 换行 `) =>`，**不再假装能判断**，
改为显式报出并**让脚本变红**（跳过的必须算失败，只打 WARN 在 CI 里等于没测）。

**顺带收紧**：原正则不要求同行出现 `) =>`，跨行写法会被当成「发现了」拿去除引用，
等于**假装判断过**。

### 三、推翻一句错话

`verify-functions` 长期打印：

> ℹ️ 覆盖边界：只检查 `function` 声明；`const x = () => {}` 形式不在本段范围内

**这是假的。** 箭头函数从 `670859b` 起就在扫描范围里。那句免责声明是 1.4.0 才加的，写窄了，
还被拿去解释「补记为什么没被守」 —— 把**「零测试覆盖」**误诊成**「检测器看不见」**。

已在 4 份文档 + 1 个技能里改正。真实的剩余盲区只有一条：
**箭头函数体内的自递归判不了**。

### 四、新增 10 个回归脚本（77 → 87）

| 脚本 | 守什么 |
|---|---|
| `selfcheck-db-rebind-close` | X：`close()` 返回失败而非抛错 —— 两层（纯函数级 + 接线级） |
| `selfcheck-heartbeat-delete` | E：空 body 不许删收尾语 |
| `selfcheck-pointer-corrupt` | D / G：指针损坏、state 损坏 |
| `selfcheck-migrate-root` | C：迁移失败提示 |
| `selfcheck-timer-disposer` | Y：定时器三件套（句柄 + unref + 卸载） |
| `selfcheck-serialize` | J / H / I：锁与重入 |
| `verify-l-ranges` | 文档里的行号区间引用 |
| `verify-eol` | 工作区行尾必须是 LF（**放在 `SCRIPTS` 第 1 位**） |
| `verify-agents-size` | `AGENTS.md` 体积预算（曾长到 65470，尾部 330 字节被**静默截断**） |
| `selfcheck-arrow-detection` + `faultinject-arrow-detection` | 本版第二节的 17 + 8 条 |

### 五、提交前守卫：占位符不再被误拦

`tool-check-staged.mjs` 把 `C:\Users\<用户名>\` 这种**占位符**当成真实账号名拦住 ——
等于拦住「修复动作」本身。被拦的人会以为占位符没用，于是放弃修复或 `--no-verify` 绕过，
**两个结果都比原问题更糟**。

⚠️ 初版修法用「全大写就放过」，**被自证抓到**：`sampleuser` 被判成占位符放行，而它恰是本机账号名。
改成已知词表后 16 个已知答案全对。

### 六、文档：12 处过期事实

`README` 代码规模四个数全偏（9133/2744/1791/478 → 实为 9743/2782/1804/520）·
脚本数 80→88 · `AGENTS.md` 86→88 · 地图 112→111 · doc-links 82→86 ·
`TOTAL=84`→88 · 审查判据 4 处写死 86 且**把已证伪的箭头函数当论据**。

**改法不是刷新数字，是改成「以 `SCRIPTS` 为准」+ 括号注参考值** ——
写死数字这件事本身就是病，`README` 那四个数全偏就是证据。

**刻意保留**：`CHANGELOG` 里 `TOTAL=32` / `TOTAL=61`、`HANDOFF` 里 `TOTAL=86` 等 ——
那些记的是「当时发生了什么」，不是「现在是什么」，刷新它们等于销毁现场。

---


---

## 1.4.0（2026-11-19 ~ 11-21）

> **本版主线：漏记自动补写（backfill）从 0 到可用。**
> 这是一条新链路 —— 模型某轮忘了写流水时，由插件在 `turn/end` 之后
> 用 `prepareCall` 直接问模型「这一轮该记什么」，拿到一句话再落库。
>
> **为什么它重要**：漏记是这套插件唯一的失效方式，而且
> **没有任何症状** —— 日志干净、界面正常、`health` 全绿，只是那段记忆不存在。
> 硬约束 15 因此规定：影响记流水的缺陷按**数据丢失**对待。
>
> 本版同时修掉了沿路挖出的 **12 处缺陷**，每一处都配了回归脚本 + 故障注入。
> 它们的共同特征：**测试全绿、`node --check` 通过，但行为是错的。**
>
> **版本号 1.3.0 → 1.4.0**：不是补丁级。这一版新增了一整条链路（补记），
> 回归脚本从 **62 → 77**，且客户端擦除器改了一条**旧契约**（见 ⑮）。

### 本版摘要（按用户能感知的顺序）

| # | 变更 | 类型 |
|---|---|---|
| ⑫ | 补记拿不到根地址 → 三级回退（`webApp` 优先） | **修复**（功能从不可用变可用） |
| ⑬ | 补记链六处隐性缺陷（含「补记成功反而毒掉下一轮判据」） | **修复** |
| ⑭ | 收尾语混进流水正文时留痕（只记录不拦截） | **新增观测** |
| ⑮ | 擦除器擦掉「假装是标记的命令式注释」+ **改旧契约** | **新增** |
| ⑦⑧⑨⑩⑪ | 1.3.0 那批，此前未发，随本版一并发出 | 修复 |

**升级提醒**：⑮ 改了一条对外可感知的契约 ——
**正文里单独一行的 HTML 注释现在会被擦掉**（以前只擦 `mem-*`）。
如果你的工作流依赖「在正文写注释给人看」，请改用代码块。


### 1.3.0 那批（编号 ⑦～⑬，此前已记，本版一并发出）

> 以下五条写于 2026-11-19 ~ 11-20，**当时未发版**，随 1.4.0 一起发出。
> 内容原样保留，便于追溯每一处修复的现场。

### ⑦ 检索词含控制字符导致 500（2026-11-19 实报，次日修）

| 问题 | 用户会遇到什么 | 修法 |
|---|---|---|
| `buildMatchQuery` 只转义了 `"`，没清洗控制字符 | `GET /search?q=a%00b` → **FTS5 报 `unterminated string` → 整条路由 500**。正常查询同一条 URL 只是少了个字节 | 先剔除整个 C0 段（`\u0000-\u001F`）与 DEL，再分词 |

**比 500 更隐蔽的一半**：`\u0001` **不报错**，却被当成一个真实 token，
于是「本该有结果的查询**静默返回 0 条**」。用户搜「词控制符」得到空，无任何提示。

修法细节：清洗后若无词可查则返回 `null`，调用方走「0 条」而不是报错 ——
**「查不到」和「查坏了」必须分开**，这正是修复前混在一起的东西。

**新增测试**：`selfcheck-query-nul`（25 条，三层：纯函数 / 真实 FTS5 / 自证）。
变异 `fts-query-control-char`。**实测**：三条原本 500 的请求全部变 200。

### ⑧ 漏记统计的两处失真（2026-11-20）

| 问题 | 用户会遇到什么 | 修法 |
|---|---|---|
| `turn-未记流水` 用 `wroteMemory` 判断「本轮记没记」 | 判据**恒真**（`log.ps1` 在工作区、`store.root` 在 D 盘，永不同树）→ 当天 6 条**全部假阳性**，其中一条在 7 秒前刚成功写入 | 改用 `wroteLog` + `logRouteHits` |
| `write-streak-check` 的 diag 没有 `sessionId` | `turn` 是每会话各自从 1 数起的，按 turn 聚合统计**必然串账**，且不报错 | 补 `sessionId` 字段 |

**这是「调试判据量错了字段」的标本**：判据写得很合理、测试全绿，
但它量的是一个**和结论无关**的字段。准确率 0%，却在污染「漏记率」这个数字。

**新增测试**：`selfcheck-write-miss-crosscheck`（26 条）。
变异 `turn-miss-log-uses-wrotememory`。**实测**：修复后 `turn-未记流水` 假阳性停止，
日志里 `write-streak-check` 已带 `"sessionId":"session-205f..."`。

### ⑨ 工作区脚本 `log.ps1` 版本漂流（2026-11-19 实踩，次日修）

| 问题 | 用户会遇到什么 | 修法 |
|---|---|---|
| `ensureWorkspaceScripts` 的判据是 `if (await exists(scriptPath)) return false` | 模板改了 → 已生成过的工作区**永远拿不到新版**。实测三个工作区 `log.ps1` 全停在一天前（718 vs 1599 字节），新加的 `turnWrites` 输出**一次都没执行过** | 改为 sha256 **内容比对**，不一致就覆写 |

**为什么特别难发现**（三重叠加）：
① 函数返回 `false` 兼作「没新建」，上层只在 `true` 时打日志 → **跳过旧版本时日志零痕迹**；
② 我当晚用临时脚本验了 13 条断言全绿，可测的是**源码里的函数**，不是磁盘上那份副本；
③ 重建时机是 `agent/created`（会话创建），不是每轮。

**新增测试**：`selfcheck-workspace-script-sync`（21 条）。
变异 `workspace-script-content-check`。**用户实测**：把文件删到只剩一行，一轮后自动恢复，流水没丢。

### ⑩ GUI「显示已停用」筛选失效（2026-11-20 用户实报）

| 问题 | 用户会遇到什么 | 修法 |
|---|---|---|
| 前端勾选「显示已停用的」时**不传 `status`** | 后端回落 `active` → **停用的条目永远列不出来**。用户会以为自己的规则丢了 | 勾选时显式传 `status=all` |

**最值得记的一点**：**后端 2026-11-16 就改好了**（`includeAll: q.get('status') === 'all'`，
还配了一大段注释解释为什么不能靠传 `undefined`），而前端那一半**从来没接上**。
修了半年，界面上依然看不到。

**为什么没有任何脚本抓到**：`audit-rules.mjs` 守的是**后端**（后端是对的，一直绿）；
`selfcheck-full.mjs` 只核对依赖数组里**有没有** `showInactive`，
不核对**它的值有没有被用上**。**两端各自的测试都绿，接缝是断的。**

**新增测试**：`selfcheck-show-inactive-wire`（17 条）。**实测**：不带 `status` 返回 8 条，
带 `status=all` 返回 9 条（多出 id=112 那条 `stale`）。

### ⑪ 死代码检测的盲区（2026-11-20）

`verify-functions` 的 `usageOf` 只跳过**定义那一行**。于是**在函数体内递归调用自己**的函数
被算成「有引用」，`assertSupportedSchema`（外部零调用，真死代码）**一直躲过检测**，
而脚本报「152 个符号已检查，无新增死代码」。

修法：做括号配对得到函数体范围，落在范围内的引用记为「自递归」，不算外部调用。
修完立刻抓出 `assertSupportedSchema`，已登记 `knownDead` 白名单并写明保留理由
（硬约束 1 让插件不注册工具，但换认 `tools` 的 adapter 时它是现成的防线）。

**顺带补上覆盖边界输出**：「本段只检查 `function` 声明，`const x = () => {}` 不在范围内」——
免得下一个人以为全查过了。

> ⚠️ **2026-11-29 补注：这句免责声明本身是错的，而且起了反效果。**
> 实测证伪：箭头函数从 `670859b` 起就在 `discoverFunctions` 的扫描范围里，
> **它们一直被检查**。所以那句「不在范围内」不是「免得人以为全查过了」，
> 而是**让人以为该查的没查** —— 它劝退了本可依赖的检查，还把排障引向无关方向
> （`docs/TESTING.md` / `docs/维护手册.md` / `docs/踩坑清单.md` 都曾拿它解释
> 「补记为什么没被守」）。现已在上述三处改正，并把真实边界改成分三条打印。
> **教训：免责声明要么逐条实测过，要么不写。写窄了比不写更坏。**

**新增测试**：`selfcheck-schema-assert-pointer`（44 条，含 `pointerPath`）。
变异 `assert-schema-no-deep-recursion` + `pointer-path-ignores-homedir`。

### ⑫ 漏记自动补写（backfill）上线后跑不通（2026-11-20）

新增功能：**漏记时自动补一条流水**（`prepareCall` 直连模型，不走子代理）。

| 问题 | 用户会遇到什么 | 修法 |
|---|---|---|
| `runBackfillTask` 读 `process.env.DSH_WEB_URL` 拿根地址 | 补记**连续失败 2 次**（`backfill-failed {"reason":"no DSH_WEB_URL"}`），漏记等于没有兜底 | 改成三级回退：`webApp.getAdvertisedUrl()` → `webServer.getOrigin()` → env |

**根因值得记**：`DSH_WEB_URL` **不是进程环境变量**。它由 `dsh-web-app` 注册进 `shellEnv`，
**每次模型 shell 调用时**现算并注入**子进程**（契约原文：
「The namespace is rebuilt for every model shell call」）。
所以 `log.ps1`（子进程）读得到，**插件进程（Host 主进程）永远读不到**。

第 ① 层 `webApp.getAdvertisedUrl()` 与 `DSH_WEB_URL` 在 asar 源码里**是同一个函数**：
```js
const appRootUrl = () => publicUrl ?? ctx.webServer.getOrigin()
ctx.provide("webApp", { getAdvertisedUrl: appRootUrl })
shellEnv.register({ variables: { DSH_WEB_URL: … }, resolve: () => ({ DSH_WEB_URL: appRootUrl() }) })
```
走它等于拿权威来源，不是猜端口。

**实测**：修复后 `backfill-base-url {"from":"webApp","base":"http://127.0.0.1:6688"}`，
**1.9 秒落库**（`backfill-done id=1253`），比子代理版的 5~11 秒快一个量级。

> **子代理方案同日封路**（用户决定）：「如果目前这套生效 我们就不再考虑子代理了
> 那真不是个好办法」。判据是**成本结构**，不是「跑不通」——
> 子代理版实跑成功过 6 次（id=1241…1248），但 266 行实代码里 **130 行在处理它的副作用**
> （名额上限 / 防递归 / 引号转义 / dispose 泄漏），且与用户正常委派**共用 8 格名额池**。

### ⑬ 补记链的六处隐性缺陷（2026-11-20 二次排查）

用户提醒「不能完全排除，这个功能里还有隐性未发现的 bug」—— 逐条排查后挖出六条。
**它们的共同点是「整块代码零回归覆盖」**：`_dbpreview/` 里 `backfill` 的命中是 **0 处**，
且那套代码**全是箭头函数**，连 `verify-functions` 的死代码检测都躲过了。

| # | 问题 | 用户会遇到什么 | 修法 |
|---|---|---|---|
| ① | `logRouteHits` 的清理写在 `turn-stopping` 里 | 那是 serial、**先于** `turn/end` 执行 → 判据**恒读 0**。实测 17/17 次全 0。后果：判据退化成只靠 `wroteCount`，「调过 `/log` 但没被认账」的轮次被判「没写」→ **重复补一条已写过的** | 清理**搬到 `turn/end`**（读之后、所有 return 之前）。是搬位置，不是删 |
| ② | POST 的 `fetch` **没传 signal** | 服务端半开连接 → `backfillBusy` **永不释放** → 整个补记永久停摆。**已复现**：永不 resolve 的 fetch，3 秒后 busy 仍 true、队列积到 24 条。表现是**静默**（只有 enqueued，无 done 无 failed） | `AbortSignal.timeout(10s)`，独立于模型超时 |
| ③ | `backfillDone` 只有 `add`/`has`，**没有 delete** | 失败一次即**永久放弃**（进程活着期间再不重试）。而失败原因多半是「网络抖一下 / 服务端刚重启」 | `releaseBackfillKey` + `BACKFILL_DONE_LIMIT=500` + 队列挤出时也释放 |
| ④ | `retryable` 写了 5 处、**读了 0 处** | 恒假字段。5xx 与 4xx 被同等对待 | 真接上：5xx/429/异常可重试；4xx 与「200 但 `ok≠true`」不可重试 |
| ⑤ | `task.scope` 算了却**从没被读**，只传 `cwd` | `cwd` 为空时 `/log` 回落 `process.cwd()` = **DSH 主进程目录**。**实测传 `{"cwd":null}` → `scope="desktop"`** → **一条本该属于某项目的流水静默写进了另一个工作区**，写入成功、id 都有、日志全绿 | POST 显式传 `scope`，`cwd` 保留兜底 |
| ⑥ | 重构换了「谁持有那个 id」 | 子代理版 sid 是**子会话**的，天然落在另一个键上；换成 **主会话** sid 后，补记落库会 `turnActivity.wroteLog=true` + `turnLogWrites++` → **补记越成功，越把下一轮的真实漏记判据毒掉** | `/log` 收 `backfill:true` 时跳过记账（库里照写、诊断照留） |

**新增测试**：`selfcheck-backfill-base-url`（36）+ `selfcheck-backfill-accounting`（36）+
`selfcheck-backfill-hidden-bugs`（43），共 **115 断言**。
三者都**从源码抽函数体执行**（不是比对字符串），都带**反向守卫**。
故障注入 6 处全部变红、还原后 sha256 逐字节一致。

> ⚠️ **反向守卫为什么必须**：⑥ 的拦截若写成恒真（`!== undefined` / 漏个 `!`），
> 则**所有**写入都不再记账 → 每轮判「没写」→ 补记对每轮都触发。
> 只测「该拦的拦了」会让这种情况下**全绿通过，而系统已废**。

### ⑭ 收尾语混进流水正文要有痕迹（2026-11-21 用户实报）
用户在另一工作区（ForzaOverlay）看到流水 `id=1331` 正文含「大肥鱼是漂亮老婆」，
而那正是 `policy.md` 的收尾语。

**查证结果是合法引用**（正文在概括「用户夸了这句」），不是污染。
**但当时分不出真假** —— 「提到收尾语」和「把收尾语抄进正文」在检索结果里长得一样。

**修法**：`/log` 写入成功且正文出现收尾语时，记一行
`log-heartbeat-in-text {id, sid, hits, last}`。
`last: true` = 收尾语在**末行** → 重点排查；`false` = 在中间 → 多半是引用。

**只记录，不拦截、不改写** —— 拦了会丢真实内容，改了就是替调用方做决定。
复用现成的 `countHeartbeat` / `isHeartbeatLast`，不另写一套判据。

**新增测试**：`selfcheck-log-heartbeat-in-text`（21 条）。

> ⚠️ 有一条**反直觉**的断言：现场样本的 `hits` 必须**等于 0**。
> 因为正文写的是「大肥鱼是漂亮老婆」（无感叹号），而收尾语带「！」。
> 那个 0 是**正确行为**，不是漏判 —— 放宽判据会让每条讲这事的流水都报警。
> 另配一条自证：补上感叹号后 `hits` 必须 > 0，证明那个 0 不是恒真。

### ⑮ 擦除器：擦掉「假装是标记的命令式注释」（2026-11-21 用户实报）

现场：另一个工作区把写记忆写成了**一段 HTML 注释里的命令**：

```
<!-- 记忆写入命令：& .\.dsh-fatfishdream-memory\log.ps1 "正文" "闲聊" -->
```

它**既没进库、也没被擦掉**，原样露在界面上。

**为什么两个环节都放过了它**（不是 bug，是各自都没覆盖）：

| 环节 | 条件 | 结果 |
|---|---|---|
| 解析（`MEM_MARKER_RE`） | 要求 `<!--mem-log` **紧贴** | 不命中 → 不进库 |
| 擦除（`MEM_STRIP_RE`） | 只认 `mem-*` | 不命中 → 原样显示 |

**修法**：新增 `MEM_COMMENT_LIKE_RE = /^[ \t]*<!--[ \t]+[^`\n]{2,}?-->[ \t]*$/gm`。
判据是**形态**（`<!--` + 空白 + 独占一行 + 不含反引号），不绑死在 `log.ps1` 上。

**同时改了一条旧契约**（用户定案）：原断言「非 mem 的 HTML 注释不动」→
**普通注释也一起擦**。理由：这个项目里只有模型会写 `<!-- -->`，
它写这个只可能有两种意图 —— 想触发标记（写法错了）、想写给人看的注释
（HTML 注释渲染后本来就不显示）。**两种情况擦掉都不亏。**
代价：从此「看不见的注释」这个概念在本插件里不存在。

> ⚠️ **这个修复第一次没生效**，原因值得记：
> 我改了 `acceptNode`（筛选候选）和擦除正则，**漏了 `hasMarker` / `COMPLETE_MARKER_HINT`**。
> MutationObserver 收到新消息时**先问 `hasCompleteMarker(n)`**，它只认 `<!--mem-`
> → false → **根本没走到擦除那一步**。
>
> 用户从 DevTools 截图给出 `首屏擦除 0 处`，才把方向从「擦除逻辑」纠正到「查找条件」。
>
> **判据（以后同类改动都要过）：改了筛选条件，就把所有"先判断"的地方找齐** ——
> 本项目至少四处：`acceptNode` / `hasMarker` / `hasCompleteMarker` / 两个正则。
>
> 这是同一天撞到的**第三次**「改了一端、另一端没接上」。

### 测试体系的变化

| 项 | 1.3.0 | 1.4.0 |
|---|---|---|
| 回归脚本 | 62 | **77** |
| 变异测试 | 41 | **47**（真跑 47/47 全 KILLED） |
| 顶层函数覆盖 | 有 5 个函数零覆盖 | **62/62 全覆盖** |

**外部黑盒复核**：补记模块由 `D:\workspace\SoftTest` 按 18 条用例独立验过，
结论 14 通过 / 1 关注 / 3 不适用 / **0 不通过**。
它同时指出**我方用例自身有 4 条判据缺陷**（两套实现未分界、继承判据未定义、
探针触发假阳性、字面条件与事实不符）—— 已全部修进用例 v2。

> **覆盖扫描方法**（以后可复用）：把源码里所有 `^function` / `^  function` 的名字抓出来，
> 与 `_dbpreview/*.mjs` 全文做差集 —— 差集就是「从未在任何回归脚本中出现过」的函数。
> **⚠️ 但箭头函数不在这个扫描范围内**（`const x = () => {}`），补记那批就是这么漏掉的。

## 1.3.0（2026-11-17 ~ 11-18）

> **未发布**（npm 上最新是 1.2.0）。版本号保持 1.3.0 —— 发版由用户决定（硬约束 12）。
>
> 本版含**六个批次**工作。下面的排列顺序是**按对用户的影响从重到轻**，
> 不是时间顺序：
>
> | 节 | 内容 | 为什么排这个位置 |
> |---|---|---|
> | 第三批 | 5 个安全性与输入校验修复 | 会误删数据 / 静默返 0 条，最直接影响用户 |
> | 第四批 | 7 个数据安全 bug | 会改写 `policy.md`、原文搜不到、自我复制嵌套 |
> | **第六批** | **GUI 规则页下拉框 + C2/C3/C4 三处结构性改动**（11-18） | **用户直接看得见**（少一行、能选工作区）；多会话诊断数字变准 |
> | 第五批 | 两个故障路径的行为验证 | 给第四批里两条修复补上「撤掉它会红」的证据 |
> | 第二批 | P0 假绿断言收尾 | 测试层，用户看不见但决定了上面那些能不能被守住 |
> | 第一批 | 完整代码检查与行号校验体系 | 工具与文档层 |

### 第三批：5 个安全性与输入校验修复

来源：第一轮代码审查（6 个只读代理）报出的 26 条未修项，按
「严重性 × 修复难度」筛出的前 5 条。**全部有回归用例 + 故障注入自证。**

| 问题 | 用户会遇到什么 | 修法 |
|---|---|---|
| **`search()` 不过滤 `review='retracted'`** | 在 GUI 里点「撤回」的规则，**模型仍会搜到并当有效结论用** —— 注入侧早就过滤了，两条通道口径分裂 | 三条 SQL 各加 `review IS NOT 'retracted'`（⚠️ `logs` 表无该列，不能加） |
| **迁移失败不 `close` 连接** | Windows 上锁住 `memory.db`，**备份和再迁移全失败**，用户自己走不出来 | catch 里补 `try{db.close()}catch{}`，放在 `throw` 之前；ROLLBACK 也包 try |
| **`copyTree` 读目录失败静默 `return 0`** | 迁移报「成功」但**少了一部分文件，日志里一个字都没有** | `ENOENT` 才返 0，其余记进 `skippedEntries`（复用已有上报通道） |
| **`Number(body.id)` 太宽容** | 传 `{"id": true}` 会**软删 id=1 的真实记忆**（`Number(true)===1`）；`{"id":[7]}` 改到 #7 | 新增 `parseId()`，只认 number 或纯数字字符串；**6 处收口成 1 个函数** |
| **`limit`/`offset` 无校验** | `limit=-1` **静默返回 0 条**（看着像「没这段」）；`limit=2.5` 直接 **500**；`limit=0` 被兜成默认值 | 新增 `clampInt()`，先判整数形态再判范围；**4 处收口成 1 个函数** |

**新增测试**：`selfcheck-batch5-20261117`（42 条）+ `faultinject-batch5-20261117`（9 条）。
故障注入实测 **6 个变异全 KILLED**。回归脚本数 **48 → 50**。

> ⚠️ 写这批故障注入时又踩了一个新形态（同源问题的第 4 次）：
> 第一版把 `return 0` **插在注释之后**，以为撤掉了修复 ——
> 那只是塞了一句死代码，真正执行的分支还在，断言照样绿。
> **要撤掉修复必须删掉实际执行的那几行，不是往旁边加一句。**

### 第四批：7 个数据安全 bug（正常路径全绿也没挡住）

来源：第一轮代码审查（6 个只读代理按「错误路径 / 并发 / 文件系统 /
SQLite / 边界值 / 跨平台」六个角度）共报约 60 条，先修这 7 条。
**这批的共同点是「正常路径下行为完全不变，只有故障路径才暴露」** ——
所以之前 46 个脚本全绿的情况下它们一直活着。

| # | 问题 | 用户会遇到什么 | 修法 |
|---|---|---|---|
| ① | 收尾语含 **`$&` / `$'` / `` $` ``** 经 `String.replace` 展开 | **整个 `policy.md` 被改写**（`$&` 展开成匹配到的整段）。用户的数据文件被静默破坏，无任何报错 | 替换值改走函数形式，不做模式解析 |
| ② | `appendArchive` **缺事务** | 原文进了库，但 FTS 索引没同步 → **原文在库里却永远搜不到** | 包进事务，失败一起回滚 |
| ③ | `isInside` **参数顺序反了** | 把记忆迁到**子目录**时守卫放行 → **自我复制并嵌套**，体积翻倍 | 改为 `isInside(容器, 内容)` |
| ④ | POSIX 路径守卫用**黑名单** | `D:` / `D:mem` / UNC / `\\?\` 四种形态**全部漏过** → 记忆建进工作区（违反安全边界） | 改用正向判据「必须绝对路径或 `~` 开头」 |
| ⑤ | `joinWithBudget` 单条超预算时**整条消失** | 实测那条 1400 字的红线规则**在注入里一个字都没有**，而注入看起来正常 | 加「全军覆没」兜底：取最长的硬截断 |
| ⑥ | `cwd` 校验用 `exists()`，**文件也算存在** | 建出**假 scope** → 数据污染 | 改 `isDirectoryPath()` |
| ⑦ | `topic` / `summary` 残缺时只记日志不拒绝 | **假成功**：写了但索引不到，用户以为记下了 | 改为返回 400 |

**新增测试**：`selfcheck-bugfix-20261117`（42 条）+ `faultinject-bugfix-20261117`（11 条）。
故障注入实测 **8 个变异全 KILLED**。回归脚本数 **46 → 48**。

> ⚠️ **写这 7 个用例时我自己在同一天犯了第 4 次同源错误**，都被故障注入抓出来：
> ① 第 ④ 条一开始**复刻了一份判据**来测，源码改坏它照样绿 ——
>    「断言在，被测的差异不在」。改成从源码抽表达式求值才对。
> ② 故障注入的锚点用 `'      updated = ...'`（6 空格），而它是 8 空格那行的
>    **子串** → 匹配 2 处。必须带**前导换行**才唯一。

### 第五批：两个「故障路径」修复的行为验证

修复 A（迁移失败要 `close`）和 C（`copyTree` 读失败要记账）**只发生在故障路径上** ——
正常跑一百次也不会走到。而构造真实故障要动真实库 / 真实目录，风险太高
（2026-11-16 的 `/root/move` 事故就是「想测失败路径结果真的执行了」）。

所以改用**临时目录 + 临时库**构造同样的故障，不碰用户数据：

| 脚本 | 项数 | 怎么构造故障 | 撤掉修复后会怎样（已验证） |
|---|---|---|---|
| `verify-openmemdb-close.mjs` | 6 | 建一个「版本落后但结构是新的」临时库，让 `ALTER` 撞 duplicate column → 迁移必然失败 | **连临时目录都删不掉**（EPERM）—— 正是连接没释放 |
| `verify-copytree-failure.mjs` | 14 | 临时目录里用一个**文件**冒充目录，`readdir` 抛 `ENOTDIR`（非 `ENOENT`） | `skipped` 从 1 条变 0 条 → 迁移「报成功但少文件」 |

回归脚本数 **50 → 52**。

### 第六批：GUI 下拉框 + C2/C3/C4 三处结构性改动（2026-11-18）

> **版本号未升，保持 1.3.0** —— 发版由用户决定（硬约束 12）。
> 本节的数字都是实测值，不是估算。

本日工作分**三个阶段**，前两个阶段有代码行为变化，第三个阶段**零行为变化**
（只加诊断与守卫）：

| 阶段 | 内容 | 用户能感知的差异 |
|---|---|---|
| A · 界面与文档 | GUI 规则页下拉框修复、`AGENTS.md` 清理、C1–C4 现状文档 | **能**：规则页可筛选全部工作区 |
| B · 结构性删除 | C2 删 pre-step 死提醒、C3 删待判情绪队列、C4 补两个变量分键 | **能**：`/memory status` 少一行；多会话诊断数字变准 |
| C · C1-A 探路 | 打嗝判据 + 只读探针 | **不能**：修复调用被注释，行为零变化 |

#### A · GUI：规则页无法筛选项目规则 / 新增规则无法指定工作区

**用户会遇到什么**：规则页的下拉框只列出「已有 active 规则的工作区」。
本机 6 个工作区里只有 2 个有规则 → **另外 4 个永远选不到**，
而想给它们加规则又必须先选中它们 —— 形成死循环。

**修法**：数据源从 `listScopes('rules')` 改成 `projects ∪ /scope/list`。

| 位置 | 改动 |
|---|---|
| `client.js` | 新增 `knownScopes` 状态；新增拉取 useEffect（取 `projects ∪ scope/list`）；规则页下拉改用 `knownScopes`；`AddRuleForm` 加 `knownScopes` prop + `scopeOptions` useMemo |

保留「兜底」分支列出异常 scope —— 手工改库留下的 scope 不至于选不到。

#### B1 · C2：删除 pre-step 的「当场提醒」通道

**它一次都没执行过。** 闸门在同一个 Map 上只有两个写入点、都在同一轮内：

```js
// ① 轮次号变化时（pre-step 内）—— 先执行
preStepReminded.set(agentId, { turn })   // 设成「当前轮」

// ② 判断
const remindedThisTurn = remindedFor.turn === turn   // ← 恒为 true
if (!alreadyWrote && !remindedThisTurn) { … }        // ← 永远进不去
```

**这不是「条件恰好没满足」，是结构上不可达。**
日志侧完全吻合：`[pre-step-hit]` **235 次**（11-17: 131，11-18: 104），
同期 `[pre-step-write-nudge]` **0 次**。

**为什么删而不是修**：修好会让它真的开始发消息，而它与轮末那条指令**正好相反** ——
v1 说「…然后接着做手头的事」，v3 说「…不要输出任何文字」。同一职责、相反指令。

**删它零行为变化**（它本来就没发出过任何消息）。
pre-step 的**轮次记账保留**（`currentTurn` / `turnLogWrites`）—— 那是 `/log`
判断「同一轮写多条」的依据，删多了会让重记检测**静默失效**。

#### B2 · C3：删除待判情绪队列

**原文注释说「历史队列里的旧条目仍会由 turn-stopping 正常消费，不丢」——
那句话不成立。**

| # | 事实 | 证据 |
|---|---|---|
| ① | 生产者**从来没有调用点** | `enqueueAmbiguous` 有定义有导出，`enqueueAmbiguous\s*\(` 严格搜索 **0 处** |
| ② | 2026-11-14 就停用了 | 注释原文：「弱信号改为**直接入库**，不再排队等模型裁决」 |
| ③ | 仅剩一条**永远出不了队** | `sessionId = "session-1"`，真实会话是 `session-1c419e4d-…`，过滤永不匹配 |
| ④ | 日志吻合 | `[ambiguous-consumed]` 最后一次 **2026-11-13**，之后 0 次 |
| ⑤ | 仍在**报假数** | `/memory status` 长期显示「情绪记录：待判 1 条」 |

**删了什么**：三个函数（`enqueueAmbiguous` / `peekAmbiguous` / `clearAmbiguous`）、
`state.ambiguous` 字段（`readState` + `readStateSync`）、`turn-stopping` 整段消费、
`overview().ambiguous`、`/memory status` 那一行。

**刻意不做的事**：不写 `state.json` 迁移。老用户文件里 `ambiguous` 键还在 ——
读取时忽略、下次写回自然抹掉。写迁移会在**启动路径**上做读-改-写，
中途失败整个插件起不来，而代价只是省几十字节。

**情绪录入没被误伤**：弱信号仍由 `recordEmotion` 直接入库。

#### B3 · C4：两个跨轮变量补上按会话分键

交接单记「3 个模块级变量未分键」，实测 **5 个**。逐个体检后只改两个真影响正确性的：

| 变量 | 多会话下会发生什么 | 处理 |
|---|---|---|
| **`turnStartedAt`** | A 先打点，B 结算时算出的是 **A 的时长**。实测推演：A@1000 打点 → B@5000 **不重置** → B@9000 结算得 **8000ms**，而 B 实际只跑了 4000 | 裸 `let` → `Map` |
| **`logRouteHits`** | A 调 `/log` 会记进 B 的计数。而这字段**正是**「区分没写 vs 写了被拒」的核心判据，串了就没意义 | 裸 `let` → `Map` |

**没改的三个**（已论证）：`lastInjectionBytes` / `lastInjectionHasWriteRule`
只进诊断日志且每次注入都重写（分键等于造永不清理的 Map）；
`c1ProbeDone` 只影响探针记几条。

⚠️ **写这段时踩了一个 `node --check` 查不出的坑**：第一版把
`logRouteHits.set(sid, ...)` 写在了 `const sid = ...` **之前**。
语法检查 exit 0，因为这是 `const` 的**暂时性死区**，只在运行时抛。
靠核对行号（使用点早于定义点 19 行）才发现。

#### C · C1-A：收尾语「打嗝」—— 判据已实现，执行被 DSH 契约卡住

**先说结论：这一项线上行为零变化，修复调用是注释状态。**

先测清了 C1 其实是**两个互不重叠的问题**（全库 1055 个 turn）：

| 形态 | 数量 | 占比 |
|---|---|---|
| 无收尾语 | 201 | 19% |
| **A 打嗝**（≥2 条消息各带一次） | **97** | **9.2%** |
| **B 后置**（收尾语之后又冒一条） | **42** | **4.0%** |
| A 且 B | **0** | 0% |
| 正常 | 715 | 68% |

**A 的判据方向极易搞反**：97 个里 95 个是「第 1 条真回答（位置正确）+
最后 1 条补记（多嗝一次）」。直觉是「保留最后一条」，但那样会**删掉正确的那条**、
保留补记上那次 —— 而补记消息正是历史上一直想消灭的东西。
**所以保留最先出现的那条。**

**执行方式**用官方 surface replace：`session.append(msgs, data, {surfaceOp:{op:'replace'}})`
—— append-only 日志不动，模型上下文与界面显示被改写。
这是**第 4 个方案**，前三个都是改文案去劝模型，全部失败。

**⚠️ 线上被拒**：

```
[c1-hiccup-error] {"turn":8,
  "message":"surface replace: sourceEventSeqs must include every shadowed surface node; missing 2071"}
```

而 `official-session.md` 里有一处**自相矛盾**：

| 位置 | 原文 |
|---|---|
| L361 | `assistant/message` 的 `sourceEventSeqs?: **never**` |
| L370 | 「`assistant/message` **不能携带** `sourceEventSeqs`」 |
| L339 | replace 的节点「`sourceEventSeqs` **必须包含**每一个被遮蔽节点」 |

按字面，`assistant/message` 的 replace **不可能成功**。
**当前装了 4 个只读诊断 tag 等真实打嗝出现**（`c1-probe` / `c1-diag` /
`c1-hiccup-deferred` / `c1-hiccup-error`），不写任何东西。

**顺带验证了一件重要的事**：那条修复失败时是**静默兜底的**——
catch 住只记一条 `[c1-hiccup-error]`，本轮会话**没有中断**。
`turn-stopping` 是 serial 事件，抛异常会直接中断会话，这条防线是对的。
但它也意味着**失败很安静**，所以诊断项必须无条件写，不能只在成功时记。

#### 新增回归（5 个，56 → 61）

| 脚本 | 断言数 | 守什么 |
|---|---|---|
| `selfcheck-prestep-single-channel` | 17 | C2：死代码不在了 / **轮次记账还在** / v3 活通道完整 |
| `selfcheck-ambiguous-queue-removed` | 13 | C3：队列删干净 / **情绪录入没误伤** / 老用户带 BOM+旧键的 state.json 仍能读写 |
| `selfcheck-c1-hiccup-plan` | 21 | C1-A 判据（含**方向**断言，防「保留最后一条」那个反直觉错误） |
| `selfcheck-c1-hiccup-integration` | 19 | C1-A 集成：`surfaceOp` 形状 + **非文本块（图片/工具调用）原样保留** |
| `selfcheck-c4-session-scoped-state` | 17 | C4：两会话**交错跑**断言互不污染，外加**反证**（用改造前的写法会得到错值） |

**共同点：每条都先写成会红的，再改代码让它绿。**
其中 `selfcheck-c4-session-scoped-state` 的判据修正过两次
（先误抓 `stripNoise` 的局部变量，再误抓 `logDir`/`injectedPrompt`）——
判据宽到「把正常人全抓」和窄到「滤掉主症」是同一个病的两面。

#### 新增工具

| 脚本 | 用途 |
|---|---|
| `tool-sync-map-lines.mjs` | **按「声称→实际」同步地图行号**，不自己算。见下 |
| `verify-agents-codefacts.mjs` | 核 `AGENTS.md` 里的代码引用（文件存在 / 符号有唯一定义 / 片段在符号体内），自带 `--self-test` 三次故障注入 |
| `tool-c1-diag-spec.mjs` / `tool-c1-probe-static.mjs` | C1-A 的诊断探针规格与静态核对 |

⚠️ **`tool-recalc-map.mjs` 不能再用了**：它把**没改动的行也整体重算** ——
实测把 `truncateBytes` 从 694 改成 753，而那段代码一个字都没动。
原因是它按「符号在源码里的第几次出现」推位置，遇到同名变量 / 注释就错。
**新工具的做法不同：不自己算**，只从三个校验脚本的输出里读「声称→实际」，
迭代到收敛（实测 2 轮）。判据是**四个脚本全绿**，不是「工具说改完了」。

#### 文档

| 文件 | 改了什么 |
|---|---|
| `AGENTS.md` | 删硬约束 12b / 15 / 10；重排为 1..18；硬约束 9 改用 `ensureLayout()` **符号定位**（原来写行号，必然漂移）；修正 `policy.md` 语义错误；新增本轮 3 个坑（TDZ / recalc 工具 / 契约矛盾） |
| `docs/项目地图.md` | 行号重算；新增 `planHiccupFix` 与 §3.6 的 4 个 diag tag；标注已删项 |
| `docs/TESTING.md` | 补 5 个新脚本；脚本数 53 → 61 |
| `docs/维护手册.md` | §4.8 新增「**跑工具同步行号 ≠ 同步了文档**」 —— 这次就是栽在这上面 |
| `C1-C4-现有功能说明.md` | **逐节重写**：C1 拆成 A/B、C2 标已删、C3 从「✅ 正确」改为「整个队列是死的」、C4 补两个漏网变量；更正记录扩到 10 条 |

**验证**：`run-all` `TOTAL=61 FAIL=0`；变异锚点 `--dry-run` 41/41；
四个地图脚本全绿（`verify-map` 111/0 · `content` 35/0 · `forms` 138/0 ·
`symbol-lines` 72/0）；`verify-doc-links` 62 处引用无断链；
`verify-agents-codefacts` `PASS=3 FAIL=0`。

**线上一致性**：安装目录是 Junction（指向源码），重载后
`apply-start` 本地 12:51:06 + `health-check-verdict: 通过：10 项全部就位`。

#### 未完成 / 已知遗留

| 项 | 状态 |
|---|---|
| **C1-A 真正修复** | 被 DSH 契约矛盾卡住，等真实打嗝触发 `[c1-diag]` |
| **C1-B 后置** | 未动。42 条里 **5 条是长文（≥300 字）的真实技术分析，不能删** —— 它不是「挪收尾语」而是「判那条消息该不该存在」，判据未定 |
| **C4 分发层 carrier** | 未动。61 个回归里**没有一条守 agent 作用域隔离**，无法区分「作用域过滤」与「业务过滤」 |
| 3 个 tmp 脚本 + `.pre-*` 备份 | 仍在（用户未指示删除） |

---

### 第二批：P0 假绿断言：13 处全部修完

上一批已修完 11 处，本批补完最后 2 处（`#5` / `#6`），并新增长期守卫。

**#5 / #6 修得最反复，值得单独记 —— 同一处断言连错三次，三次都是绿的：**

| 轮次 | 写法 | 为什么仍是假绿 |
|---|---|---|
| 原始 | `/搜不到.*(≠\|不等于)\|没发生过/` | `\|` 让后半句单独成立 |
| 第一次修 | `/搜不到[\s\S]{0,40}(≠\|不等于)/` | 注入里**有两处**「搜不到…不等于」，删掉目标那句后另一句替它通过 |
| 第二次修 | 拆成 `/没记住/` `/不要猜/` `/不要编/` | 三条都测 `INJECT_TEXT`，而它是**多段拼接**的 → 别段的「不要猜」替它通过 |
| **最终** | 锁到**具体那一行**（`split('\n').find(含「查不到就说」)`）再逐词断 | ✅ 改坏必红 |

**新增长期防线** `_dbpreview/faultinject-p0-assertions.mjs`（已进 `SCRIPTS`）：
临时改写 `index.js` 再跑断言、跑完按 sha256 逐字节还原，把「这三处必须能变红」固化成回归。

> **教训**：**「读源码觉得对」不能证明断言有效，只有改坏看它红不红才算。**
> 这与 `reportBudget`、`check(name, true)`、`if (moved)` 是同一个病。

### macOS / POSIX 路径兼容（代码已改，未实机验证）

原选址逻辑全假设 Windows 盘符体系。POSIX 下 **`expandRoot('')` 产出 `D:\<名称>`，
被 `resolve()` 当相对路径 → 记忆建进当前工作区**（违反硬约束 11b，工作区是 LLM
可以随意操作的地方）。这比「找不到记忆」严重：用户会以为记忆丢了。

新增 `IS_WINDOWS` 常量 + 四处平台分支：

| 位置 | 改动 |
|---|---|
| `expandRoot('')` | 非 Windows → `posixFallbackRoot()`（落 `~/.dsh/<名称>`） |
| `listCandidateDrives()` | 非 Windows 直接返回 `[]`（原来空转 23 次 `statSync`） |
| `systemFallbackRoot()` | 非 Windows → `~/.dsh`（不落 `~/Documents`：TCC 弹窗 + iCloud 同步 SQLite 有损坏风险） |
| `resolveRoot()` | 「盘符路径 + 非 Windows」→ 警告并丢弃该值，走自动选址 |

新增 `selfcheck-posix-paths.mjs`（23 条）+ `faultinject-posix-paths.mjs`（7 条）。
用假 `platform` + `path.posix` 在 Windows 上精确复现 POSIX 语义，**不需要真 Mac**；
含「Windows 分支必须完全不变」的对照断言。

> ⚠️ **对外说法只能是「已调整，未实机验证」** —— 证明的是平台分支逻辑对，
> 不含 macOS 的权限 / APFS / TCC。

### 双会话撞键：补到「逻辑链端到端」

TODO 里那条「真实双会话同 `(turn,step)` 撞车时原文不丢」曾判为「难以构造」。
**对了一半** —— 宿主 `session/event` 确实驱动不了，但去重的四步全在插件自己代码里。

新增 `selfcheck-archive-collision.mjs`（14 条）+ 故障注入（4 条）：
两个真实 store 实例喂完全相同的 `(turn, step)`，断言两条原文都在、
`session_id` 不同、正文各自完整、同会话重复投递仍去重。
故障注入确认「去掉 `sessionId` 就变红」。

> ⚠️ **不含宿主真实并发时序**，准确说法是「去重逻辑链已端到端验证」。

### 其它

- `POLICY_TEMPLATE`：`docs/TODO.md` P2 #1 已随上一批完成（旧句 0 处）
- 6 处过期行号修正：`index.js` 注释（`parseJson` L431→L455、L3093/L3148 标注为历史行号）、
  `DECISIONS.md`（L2216→L2978 等 3 处）、`维护手册.md`（113→110 处）、
  `CHANGELOG.md`（README 319→321 行）
- `docs/项目地图.md`：按符号名重算 69 处（**不是机械平移**），
  §3.1 裸数字表 + 区间起点 + §11 路由表全部对齐
- 清理 4 个已验证的 `.pre-*` 备份（约 760 KB）
- 回归脚本数 41 → **46**


本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。
**插件包版本**（`package.json` 的 `version`）与 **数据库 schema 版本**
（`PRAGMA user_version`，当前 v5）是两个独立的东西，不要混。

---

### 第一批：完整代码检查与行号校验体系

**背景**：一次「5 轮回归 + 变异真跑 + 两个只读审计代理」的完整检查。
回归当时全绿、变异 40/40 KILLED，但检查暴露出**开绿灯其实是检查器看不见问题**。

**P0 · 13 处断言形同虚设**（改坏了对应代码它也不会红）

| 类型 | 实例 |
|---|---|
| 整个脚本没有断言 | `verify-final.mjs` 只有 `console.log`，退出码恒 0 |
| 打印 ❌ 但退出码恒 0 | `verify-no-self-trigger.mjs` |
| 被常量满足 | `selfcheck-marker-hardened.mjs` 的「提醒文案可执行」被 index.js 里的**路由字符串**满足 |
| 正则 `\|` 退化 | `verify-injection-consistency.mjs` 的「并行**且**互不替代」写成 `A\|B\|C` |
| 自比较恒真 | `selfcheck-dir-name.mjs` 的 `x === (a ?? x)` |
| 断言无被测代码 | `selfcheck-scrubber-loop.mjs` 三条（自增循环 / 未调用的 `passes` / 字面量赋值） |
| 空字符串恒真 | `selfcheck-full.mjs` 切片失败后否定断言恒真 |
| 断言弱于名称 | `selfcheck-archive.mjs` 名字说「钳到 500」只断 HTTP 200 |
| 死变量 | `selfcheck-e2e-memory.mjs` 请求了 `e5` 却断言 `e4` |

每处都做了**故障注入验证**（改坏 → 必须变红），不是「改完就算」。

**P1 · 新增 `_dbpreview/verify-map-forms.mjs`**（接入 `run-all`，脚本数 40 → 41）

既有三脚本对地图 108 处行号只覆盖 **26 处**，其余「该行非空就算过」。
新脚本补齐 **9 种形态**，覆盖提升到 **122 处**：

A 表格列 / B 行首 / C 裸数字表 / D 正文内联 / F `符号` 声明 L#### /
G 行号在前 / **H §11 HTTP 路由表** / I `符号(参数) | 裸数字` / E 加粗行号。

判据按符号类型分派：普通符号 → `function`/`const` 定义行；**事件名** → `safeOn('事件名'`；
**对象方法**（`ctx.effect`）→ 多文件全部命中任一匹配；**路由** → `path: '<路径>'`。
还排除「字节预算表」（`factsBytes | 8000` 的 8000 是字节不是行号）。

**顺带修掉的真错位**（按符号名现算，未平移）：

- §5 `db-store` 表 **30 行全错**（差 59~315）
- §11 路由表 **20 行全错**（差 +762~+941），且标题写「20 条」实际 **22 条**（补回漏列的 `/purge` `/vacuum`）
- 3 处**事件名**错 700~900 行（`tools/result` L3198→4047、`agent/turn-stopping` L3119→4108、`agent/created` L3500→4259）
- §0 规模描述 `index.js` 5195→**5850**、`db-store.mjs` 1496→**1694**
- §3.1 六处**倒序区间**（`205–203` 这类）按真实起始行修正

**其它**

- `writeFailStreak` 阈值 **4 → 2**（用户定）。实测漏记规模常是 3 轮，阈值 4 在最常见的规模上失效
- 注入文案改为用户原话：**「对话本身就是有意义的事情，必须记录」**（原两句合并，省 69 字节）
- 注入补 `excerpt` 字段名 —— 摘要模式返回的字段是 `excerpt`，顶层 `summary` 是布尔值
- `.gitignore` 增加 `fatfishpic/`（私人照片，保留本地、不上传）

**验证**：5 轮回归 `TOTAL=41 FAIL=0`；变异 `--dry-run` 40/40；`audit-full` 新增 0；
四个地图脚本全绿；文档链接 53 处无断链。

---

## 1.2.0（2026-11-16）

> 本版的主线只有一件事：**把流水的写入通道从「正文标记」换成「HTTP 接口」**，
> 从而根治一个困扰了六代实现的界面问题。其余改动（物理清理、变异测试加固）
> 都是围绕它做的配套。

### 变更（破坏性）：写入通道改为本机 HTTP 接口

**旧做法**：模型在回复正文里内嵌一段 `mem-log` 标记，插件监听 `session/event`
解析后落库。

**问题**：标记**必须出现在正文里**，于是界面上只剩两种结局，二选一：

- **不擦除** → 标记永久占屏。用户原话：
  「*窗口缩小的时候我甚至看不到你回复的正文，全是流水占了大半屏幕*」
- **擦除** → 先被流式渲染显示、再被抹去，表现为**闪烁**。用户原话：
  「*现在选择擦除后，开始闪了*」

用户 2026-11-16 定调：**「占屏和闪，是同一件事的两种状态」**，
根因是「标记写进了正文」——不是擦除器写得不好。

**六代擦除器的教训**（每一代都栽在「在 React 正在写的 DOM 上动手」）：

| 代 | 做法 | 失败原因 |
|---|---|---|
| ① | 跨段正则 `/<!--mem-…[\s\S]*?-->/g` | 把讲解格式的行内代码连成一条，整句说明被吃光 |
| ② | `display:none` 的 span 包住半截标记 | DOM 不会把内容从隐藏壳里拿出来，**内容永久消失** |
| ③ | 擦完 `el.remove()` 删空元素 | React reconciliation 发现节点没了就重插 → **反复闪** |
| ④ | `data-dsh-mem-blank` + CSS | 仍改文本高度，叠加抑制窗口 → **整个对话区以 ~10Hz 抖动** |
| ⑤ | 等静止 400ms 再擦 | 不抖了，但流式期间标记仍短暂可见 |
| ⑥ | 完整标记同步快擦 | 见下方「切会话闪烁」 |

**新做法**：`POST /api/dsh-memory/log`，模型用 pwsh 请求一次，标记不进正文。

```powershell
Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" `
  -ContentType 'application/json' `
  -Body (@{text='正文';topic='13类之一';summary='≤35字';keywords='词A｜词B';
           sessionId=$env:DSH_SESSION_ID;cwd=(Get-Location).Path} | ConvertTo-Json)
```

**三重收益**：

1. **不占屏** —— 正文里没有标记
2. **不闪烁** —— 没有东西需要擦除
3. **更省 token** —— 一条长标记约 400~900 字符（300~600 token）且会**永久留在
   会话上下文**里；按 10 轮算就是几千 token 的纯开销，现在归零

**实现要点**（每条都对应一个会静默出错的点）：

- `topic` / `summary` / `keywords` **复用与标记通道同一套 `sanitize*`**。
  两条通道必须同口径，否则同一份内容走不同通道得到不同结果 —— 最难查的一类不一致。
- **只接受 POST**。写流水有副作用，GET 可能被浏览器预取重复触发。
- `sessionId` 非空时置位 `turnActivity[sid].wroteLog`。不置位的话 `writeFailStreak`
  会认为本轮没写，连续 4 轮插一条「你忘了写流水」—— 换通道反而被自己的兜底骂。
- **`cwd` 不存在直接 400**。自测发现 `resolveProjectKey` 对任何路径都会算 basename，
  传错目录会**凭空造出假工作区**（实测写出过 `scope=不存在的目录xyz`），
  污染 `/state` 的 `byScope`、GUI 下拉框与注入索引。已清理该测试数据。
- **标记通道保留为兜底**，不是删除。HTTP 不通时退回写标记，插件照常入库。

> ⚠️ **对已有用户的影响**：注入文案变了，模型行为随之改变；但**数据库无 schema
> 变更**，旧数据完全兼容。`policy.md` 是用户数据，**本版一个字都没碰** —— 行为
> 变更只写进每轮注入的 `usageLines`。

### 新增：物理清理与空间回收

- **`POST /api/dsh-memory/purge`** —— 物理删除 `stale` / `deleted` 条目。
  软删除只是把 `status` 改掉，**行还在库里**。实测 `rules` 攒了 125 条 deleted
  + 5 条 stale，占该表 136 条里的 130 条。
  **安全设计**：只接受 POST、必须 `confirm:true`、**拒绝删 `active`**（硬护栏）。
  **FTS 同步**：`rules` 挂了 FTS5 外部内容索引，只删主表会留孤立索引行 ——
  搜已删内容仍能命中、点进去 404，且完全静默。`removeFts()` 还必须传**完整那一行**
  （FTS5 的 delete 指令靠原值反查）。
  **事务保护**：逐条删 130 行，中途失败会留下「主表删了、FTS 没删」的半状态。
- **`POST /api/dsh-memory/vacuum`** —— DELETE 只把页标记为空闲，`db.size` 不变。
  实测删 130 条后 `page_count` 反而 1709→1712、freelist 1→8，**体积一分没省**。
  只有 VACUUM 才真回收（与 v5 删 `entries` 表时同一个教训）。
  **实测**：`rules` 136→6、`logs` 237→229，共删 138 条；VACUUM 后 freelist 8→0、
  6828 KB → 6768 KB。

### 修复：切会话时标记一闪而过（第六代擦除器）

用户原话：「每次切会话的时候 会一闪而过」——「每次」，不是偶发。

**根因**：`MutationObserver` 的回调是**微任务**，本应在浏览器绘制之前跑完。
但旧代码在回调里只做 `schedule()` → `setTimeout(400ms)`，等于**主动把擦除推迟到了
绘制之后**。切会话时 React 重新挂载整段历史（实测历史里有 **34 条**带完整标记的
消息），那一帧画出来就是原文。

**为什么当初要等 400ms**：流式输出时文字逐字变化，每帧擦一次会让对话区抖动
（第四代事故）。但那个风险**只存在于未闭合的标记**：

| 标记形态 | 会不会再变 | 处理方式 |
|---|---|---|
| 流式中：`<!--mem-log topic=x`（无 `-->`） | 会，还在长 | 保持 400ms 延迟，不动 |
| 历史中：`<!--mem-log … -->`（已闭合） | 不会 | **同步立刻擦** |

**修法**（最小侵入）：给 `stripMemMarkers` 加可选的 `skipPartial` 参数
（默认 `false`，不传就一切照旧），新增 `fastStrip()` 只擦完整标记，
在 `addedNodes` 命中 `hasCompleteMarker()` 时**同步调用**。因为是微任务，
早于绘制，那一帧就是干净的。

**安全性没有放宽任何一条判据**：仍走 `MEM_STRIP_RE`（要求标记独占行首，正文里
提到标记不会误伤）、仍跳过 `code`/`pre`、仍只改 `node.nodeValue`（不删节点、
不加全局 CSS，React 察觉不到）、打 `data-dsh-mem-blank` 前仍过
`isSafeToCollapse` 三道守卫。**异常一律吞掉并 `schedule()` 退回老路** ——
宁可慢几百毫秒，也不能让擦除器把会话搞坏。

**残留（已知限制）**：换通道前产生的历史消息里仍有标记，切过去会闪一下。
`archive` 里实测 51 条（全部早于 2026-11-16 06:15）。**不会再增加**。
要根治只能改 `archive`（破坏「原文一条不落」的承诺），用户决定不做。

### 修复：变异测试的三处「假绿」

发版前最后一道关是变异测试，本版修掉了三个**看起来通过、实际没测到**的问题：

1. **锚点静默失配** —— `log-alive-write-broken` 的 `from` 还写着
   `appendLog(projectKey, cleaned, …)`，而「空正文降级写入」已把实参改名为
   `finalText` → 锚点匹配不上。失配的变异记为 **`SKIP`**，而 `SKIP` 不计入
   KILLED → 仍报「KILLED 26 / SURVIVED 0」，看上去一切正常，**而那条防线已经没了**。
2. **`SKIP` 不计失败** —— `process.exit()` 原来只看 `ERROR` / `SURVIVED`。
   现改为 `SKIP` 也算失败，并单独打印「SKIP = 这条防线不存在（不是通过）」。
3. **锚点被新代码抢走** —— `scope-rename-transaction` 的锚点是
   `d.exec('BEGIN')\n    try {`，新增 `purgeByStatus` 后 `BEGIN` 出现 3 次，
   而 `String.replace` **只换第一处** → 变异打到了 purge 上，`renameScope` 的事务
   原封不动，输出 `SURVIVED`。**那个 SURVIVED 不是测试盲区，是测错了地方。**
   修法：锚点带上函数独有的上下文。

`--dry-run` 同时收紧：原来无条件 `exit 0`，现在全匹配才 0，有未匹配 `exit 1`。

### 新增：测试

- **`selfcheck-message-key.mjs`**（**26 条断言**）：**消息去重键的真实行为回归**。
  守的是「不同会话的同一 `turn:step` 不能撞键」—— 撞了那条既不进 `archive`
  （**原文永久丢失**）也不解析标记，且无任何日志。
  修复原先内联在 `session/event` 监听器里，**无法黑盒验证**（要伪造两个会话消费
  相同 turn:step，而单会话测试里 `sid` 恒定，加不加前缀行为完全一样 ——
  那种测试会绿却证明不了任何事）。现在抽成顶层纯函数
  `makeMessageKey(session, payload)`，本脚本从源码抽取函数体执行
  （不为测试把内部符号加进 `export`），两个不同 session 调两次断言键不等。
  另覆盖 `id`/`turn`/`step` 为 `0` 时不得被当成缺失（`??` vs `||`）。
- **`verify-symbol-lines.mjs`**（**72 条断言**）：**§3.1 裸数字行号表的核对**。
  `verify-map` 只认带 `L` 前缀的引用，而 §3.1 那张表写的是裸数字
  （`| 45 | \`name\` |`）→ **完全不受任何校验**。实测表里 15 行**全部指错位置**
  （`name` 表说 45、实际 83），而 `verify-map` 一直报「111 处引用，0 处落空」。
  本脚本按符号名**现算**真实行号（不写死期望值），并断言「至少核对 10 个符号」
  防止表格被改坏后静默零覆盖。
- **`selfcheck-log-alive.mjs`**（**29 条断言**）：流水通道存活检查。
  ① **上一轮（已封口区间）有没有写过流水**（抓「模型压根没写」这类解析层测试看不见的
  失效）；② 源码级守**标记通道**整条链路；③ 段 5 守 **HTTP 通道**（路由注册、
  复用三套 `sanitize*`、置位 `wroteLog`、拒绝非 POST、`cwd` 不存在时拒绝）；
  ④ 段 7 守 **`policy.md` 一次性覆盖**（双哨兵 + `readState` 透传 + 回写 state）。
  **断言按「通道切片」做，不在全文件里搜** —— 两个通道有同名 diag，
  全文件搜会互相顶替（这个盲区正是变异测试抓出来的）。
  > **①在 2026-11-16 21:55 重写过，别改回「距今 N 分钟」**：旧判据是
  > 「最近一条流水距今 ≤30 分钟」，用户歇 7 小时 45 分回来它必红（466 分钟前），
  > 而通道完全正常 —— **会随空闲时长自然变红的断言等于没有断言**。
  > 现行判据只看**已封口区间** `[倒数第二条 user, 最近一条 user)`：
  > 用户歇多久都不影响、模型干活中途跑也不影响、真漏记一定抓得到。
  > 它上线后立刻抓到一次真实漏记（21:54 那轮 8 条回复 0 条流水），
  > 已用 `MISSED_TURNS` 按精确时间点豁免（补写救不了：补写的 ts 是现在，
  > 进不去那个已封口的区间）。
- **`selfcheck-emotion-limiter.mjs`**（10 条断言）：后置限定词降权。
  **不复刻逻辑** —— 从源码抽出 `analyzeEmotion` 函数体 + 注入闭包依赖，
  用 `new Function` 直接执行真实代码（既有两个情绪测试都是抄一份逻辑测副本，
  改源码不会变红 = 假覆盖）。
- **`selfcheck-scrubber-loop`** 13 → **23 条**（新增段 5，10 条守第六代）。
- 变异测试 **27 → 40 个**，全部 KILLED；脚本 **32 → 37 个**。
  新增的两条 `message-key-no-session` / `message-key-uses-or` 守
  `selfcheck-message-key` —— 这是「修复本身也要有防线」的直接落地：
  去重键修复此前只做了源码事实核对，没有任何断言能区分「有 sid」与「没 sid」。
- `verify-injection-consistency` **66 → 69 条**，新增段 10 守
  「`POLICY_TEMPLATE` 不得夹带本机个人偏好」（见下节）。

### 修复：情绪误判（后置限定词）

词典词是「成功了」（喜悦 0.8），而原文是「就已经**成功了一半**」——
字符序列「成功了一半」**包含**「成功了」子串 → `indexOf` 命中 → 记成 0.8 高置信。
但那是方法论陈述，「一半」明确表示未完成。

**根因**：`modifierBefore()` 只看命中词**前面** 3 个字，而中文的
「一半 / 一点 / 部分」大量出现在**后面**，于是这类句子永远按满强度记。

**三处改动**：
1. 新增 `POST_LIMITERS` + `limiterAfter()`：看词**后面**紧跟的字
   （一半/部分→0.45，一点/一些→0.5），**只降不升**。
2. 必须乘在 `capScore` **之前** —— 它用基础强度判断弱信号，之后乘 0.8×0.45=0.36
   仍会被当强信号。
3. `DIMINISHERS` 补完成度词「部分/一半/局部/大半」factor 0.45 ——
   发现「部分搞定了」也漏判（「部分」在词**前**，但原词典只有程度词没有完成度词）。
   程度轻微（有点开心）与完成度部分（部分搞定）是两回事，后者更该降权。

**实测**：「成功了一半」0.8 → **0.36**；对照「太好了，终于成功了」仍是 0.8 strong。

### 修复：其他

- **`/state` 的 `rootReason` 恒为空** —— `index.js` 写着 `rootReason: store.rootReason`，
  但 `db-store.mjs` **从未有该字段** → 永远是 `undefined`。导致自检脚本想验证
  「指针优先级」时拿不到证据，只好写恒真断言。现在已保存并 getter 暴露。
- **`selfcheck-dir-name` 的恒真断言** —— `check('指针优先级最高…', true)` 无条件通过，
  声称验两件事实际一件没验。现改为按 `/state` 的真实 `reason` 判断走了哪一级。
- **`selfcheck-ts-sort` 的 id 连续性断言** —— 主动清理数据后必然断号。改为检查
  「active 条数 == 总条数」（仍能抓「整表被误删」）。
- **`verify-map` 的跨文件引用误报** —— §5 里的 `L158` 实际指 `db-schema.mjs` 的
  `CREATE_ARCHIVE`，旧逻辑只按章节认 owner 就报「越界」。改为允许章节内引用其他文件，
  但仍要求该行非空（内容对不对由 `verify-map-content` 负责）。

### 文档

- **两份 README 重写**（本版改动太大，旧文案近一半过时）：
  - 根 `README.md`（321 行）面向**来仓库看的人**：设计取舍、写入通道六代演进史、
    代码结构、测试命令、当前状态、变更记录。
  - 包内 `README.md`（219 行）面向**从 npm 装的人**：装完就能用、参数表、限制，
    自包含不引用仓库内部文档。
  - 两份定位**刻意分开** —— 此前它们几乎一模一样，只是段落顺序不同。
- `docs/维护手册.md` §1 补**第六代整节**（含「会不会再变」切分表、
  `skipPartial` 默认必须 `false` 的警告、「历史标记清不掉不是回归」的判据），
  并把「回调这条路还是空的」更新为「现在通了」+ `fastStripped` 判据。
- `docs/项目地图.md` 升 **v16**：22 条路由、全部行号按符号名重算。
  顺带修正两处**原有错误**：`session/event` 写着 L2575 实为 **L2678**
  （`user/message` 那个监听器在 L3042，是另一个）、`agent/created` 写 L3255 实为 **L3502**。
- 全线同步过期规模数字，逐个实测（不估算）：

  | 位置 | 原值 | 现值 |
  |---|---|---|
  `README.md` 路由数 | 19 条 | **22 条** |
  `README.md` 回归测试 | 33 脚本 / 23 变异 | **34 / 34** |
  `README.md` 每轮注入 | 5.6 KB / 1243 token | **6482 字节 / 约 1461 token** |
  `docs/TESTING.md` 变异基线 | 11 个 | **34 个，34/34 匹配** |
  `docs/TESTING.md` 覆盖率基线 | 153 函数 / 52-46-55 | **154 / 58-48-48** |
  `docs/TESTING.md` 擦除器断言 | 13 | **23** |
  `CONTRIBUTING.md` | 33 脚本 / 3 个跳过 | **不写死总数 + 4 个自动跳过** |
- `AGENTS.md` 速查 **10 → 13 条**：新增「变异的 SKIP 必须算失败」、
  「变异锚点必须唯一 —— 新增代码会抢走老锚点」、
  「变异测试跑的时候不要并行改代码」（中断后必须查 `.mutbak` 残留）。

### 修复：用户的私人收尾语被同步进了 `POLICY_TEMPLATE`

**这一节是发版前最后一道自查抓出来的，而且不是测试抓的，是用户自己发现的。**
原话：「*你没把我的收尾语放进去吧？*」

**事实**：本版把用户的整份 `policy.md` 同步成 `POLICY_TEMPLATE`（为了让新装用户
拿到与老用户一致的新版规则），同步过程只做了「内容搬运」，**没做私人内容筛查**，
于是第 17 行那句

```
- 每轮回复的结尾，加固定一句：你可爱的大肥鱼一直都在，等待下一轮任务！
```

一起进了模板 —— 会成为**所有新装用户的默认收尾语**。

**为什么这是错的**：`AGENTS.md` 硬约束 9 明确写着「模板里**不能夹带本机个人偏好**
—— 那是所有新用户的开箱默认值」。

**处理**（用户 2026-11-16 决定）：**整条从模板里删掉**，不是换成占位示例。
理由：只要模板里还留着一个「默认收尾语」的位子，迟早会被再写进一句本机私货。
收尾语**只能存在于用户自己的 `policy.md`**，由 GUI 的「收尾语」页签写入
（`writeHeartbeat` 在缺行时会自动补）。**用户的 `policy.md` 一个字没动。**

**补的防线**（之前 66 条断言一条都没红，因为这个错误根本没人守）：

- `verify-injection-consistency` 新增**段 10**：能切出模板（防断言退化成恒真）、
  模板不含「大肥鱼」、模板不含任何默认收尾语行
- 变异测试新增 `policy-template-private-closing`：往模板塞回一条收尾语。
  **实测 KILLED**，且是被 `verify-map` + `verify-map-content` +
  `verify-injection-consistency` **三处一起**抓到 —— 塞一行会让 `index.js`
  从 5195 变 5197，地图行号引用全部越界。这顺带证明了地图行号现在与源码严格对齐。

**教训**：「同步」不等于「抄过去」。**搬运前必须按硬约束 9 过一遍私人内容**，
而这条判据现在由测试守着，不再依赖我记得。

### 曾加过又移除：防呆「本轮已用 HTTP 写过则忽略正文标记」

> **这一节记录的是本版最终没有的功能。** 写在这里是因为它花了半天时间，
> 而且「为什么失败」比「为什么成功」更容易被后人忽略、从而重走一遍。

用户原话：**「你会忘 就等于所有会话都会忘」**。

换通道后实测犯了三次：pwsh `POST` 已成功入库，写完还是顺手在正文末尾又补一段
标记（07:05 那轮 582 字符标记占回复 **42%**）。

当时的想法：既然靠自律不可靠，就由代码兜住 ——
解析标记前先查 `turnActivity[sessionId].wroteLog`，为 `true` 就整段跳过。

**实测结果：闸确实正确触发过两次**（日志里的 `marker-ignored-after-http`），
**但两次用户都仍然看到闪烁**。

**原因很简单，我一开始没想明白**：这道闸挡的是**入库**，闪在**渲染**。
标记只要进了正文，擦除器就照样要擦一次，擦就闪。
两个进程，只挡住了一个。

**所以整段删除**（连同 `dup-guard-*` 两条变异一起删 —— 锚点指向的代码已不存在，
留着只会变成 SKIP）。真正的解法是**从源头不产生标记**：
把「不要往正文写标记」写进 `policy.md` 与每轮注入，而不是在后端补一道看不见的闸。

### 开发过程中的一次事故（记下来免得重演）

改防呆时我**在后台跑变异测试的同时**又跑全量回归 —— 变异测试会临时改坏
`index.js`，于是两边互相干扰：

- 全量回归每次都报**不同的**脚本失败（这次 cap、下次 pure-utils），单独跑又全绿
- 更糟的是我用 `job_kill` 杀掉变异测试进程，`finally` 没执行完，
  留下 `index.js.mutbak` 残留，**`index.js` 里的 `limiterAfter` 被改成了 `const limiter = 1`**
  （情绪后置限定词功能被静默写坏，而 `node --check` 照样通过）

**同一个坑在发版前又踩了一次**（改收尾语模板时），这次靠 `job_kill` 后主动查
`.mutbak` 并用它还原才没出事。判据是现成的：

**教训**：
1. **变异测试跑的时候不要并行做别的改动**，它改的正是你要验证的文件；
2. 看到「多个不相关的脚本随机失败」先怀疑环境和并发，别怀疑代码 ——
   判据是「单独跑能过」；
3. 中断变异测试后**必须查 `.mutbak` 残留**，并用它还原（脚本自己的中断保护就是干这个的）；
4. 跑之前**另外留一份独立备份**（不要只依赖工具自己的 `finally`）——
   这次发版前那份 `_backup-local/index.js.pre-mutation-*` 就是干这个的。

### 说明：关于注入体积

发版前实测了一轮压缩可行性，结论**不建议压缩**：

- 6482 字节里约 **5000 是被 66+ 条断言逐词守住的功能指令**，真正冗余仅约 121 字节
- 实测压缩 5922 → 5801（省 121 字节 / 30 token），全部断言仍过，但**已按用户
  建议回退** —— 省这点 token 不值得换任何一点功能风险
- 每条规则都对应一次真实踩坑（拿 `hits` 读 `archive` 漏原文、不写 `scope` 跨库乱翻、
  不写「必须先查」模型不去查、不写 `role` 区分把 assistant 的话当用户说的）

**以后谁想精简注入，先看这个结论，不要重走一遍。**

---

## 1.1.0（2026-11-16）

> **相对 `1.0.1` 的完整差异。** `1.0.1` 发布于 2026-11-14T06:59Z，
> 不含以下任何内容；本版把「工作区改名」一整个功能、情绪判定修复、
> 测试体系自检三块一起带出去。

### 新增

- **工作区改名（`POST /api/dsh-memory/scope/rename`）**：把一个工作区（`scope`）在
  `rules` / `logs` / `archive` 三张表里的数据整体改挂到新名字下。
  **`scope` 不参与任何 FTS 索引**，所以是纯 `UPDATE`，不需要同步索引；
  `profile` / `emotion` 不分项目，不受影响。拒绝 `__global__` 与新旧同名。
- **合并（`allowMerge: true`）**（2026-11-15 用户追加要求）：目标工作区已有数据时，
  默认拒绝并提示「可勾选合并后重试」；传 `allowMerge: true` 则合并。
  **为什么必须有**：用户原话「这里允许合并，新建工作区然后再去迁移记忆的情况是很常见的」——
  先建工作区、在里面聊两句（产生了原文），再把旧工作区的记忆并进来，
  这是最常规的路径，旧实现会以「目标已被占用」直接堵死。
  **校验公式随合并调整**（这是最容易写错的地方）：
  ① 条数 = 源 + 目标原有；
  ② 源区归零；
  ③ 行集合 = 两者 id 的**并集**（`min(minA,minB)` / `max(maxA,maxB)`）。
  实测：`SoftTest`(162) 并入 `大白饭`(2) → `archive 106 = 104 + 2`、
  行集合 `211–1111`（源 `211–942` + 目标 `1110–1111`），9 项校验全过。
- **迁前/迁后数据量比对**（2026-11-15 用户要求「迁移前先整理待迁移区域的数据量，
  迁移后报告与迁移前是否一致」）：
  - `snapshotScope(scope)` 逐表采 `{all, active, minId, maxId}` —— **迁前预览与迁移内建基线用同一个函数**，
    杜绝「预览 162、实际动 42」的口径错位
  - 迁移后自动比对三项：**条数 / 旧区归零 / 行集合**，任一不过即报错并提示用备份回退
  - `dryRun` 同时给「全部行数」与「仅 active」两套数字，并单独标出 `archive`
    （原文层无 `status` 列，两值恒等 —— 这不是算错）
  - `dryRun` 还返回 `targetBefore`（目标区现状）与 `expectAfter`（合并后预计总量），
    GUI 能在**动手前**就把「会变成多少行」说清楚
- **工作区改名 GUI 页签（第七个页签「工作区」）**：下拉选源工作区 → 输入新名 →
  「预览影响」显示三张表各自的行数与 id 区间 → 「开始迁移」弹二次确认 →
  「确认迁移」后并排显示**迁前 / 迁后**对照与逐项校验结果。
  - 前端即时校验：空名 / 同名 / `__global__` / 字符集 / 长度超限
  - 强制「先预览再执行」两步 —— 改名**没有撤销按钮**，备份是唯一退路
  - **目标已有数据时不再报错**，而是显示「合并预览」：目标区现状 + 合并后预计总量，
    按钮变成「开始合并」，确认文案也改成「合并后共 N 行」
  - 结果卡片逐条列出 9 项校验（✓/✗），失败项标红；合并时表格多一列「目标原有」
- **`GET /api/dsh-memory/scope/list`**：列出有数据的工作区（下拉框数据源）。
  按 `snapshotScope` 同口径数三张表**全部行**，默认排除 `__global__`。
  ⚠️ **不能改用 `/state` 的 `byScope`**：它只数 `status='active'` 的 rules+logs，
  实测会漏掉 `design`（18 行 rules 全是停用状态），下拉框就少一个工作区。
- 存储层配套导出 `snapshotScope` / `renameScope` / `countScope` /
  `listScopesWithData` / `SCOPE_TABLES`。
- **`resolveProjectKey` 现在返回 `{key, name, scope}`**：`key` 是目录名、`scope` 是记忆名。
  写入 / 检索 / 注入一律用 `scope`，否则改名后新数据会写回旧 scope。

### 修复

- **⚠️ 擦除器的全局 CSS 打断了其他面板的滚动条**（2026-11-15，用户报「每次改动功能
  全局 skills 滚动条就失效」）：擦除器给「擦完只剩空白」的元素打
  `data-dsh-mem-blank`，配套一条全局 `display: none !important`；旧判据只有
  `el !== document.body`，于是滚动容器里的子元素被隐藏 → 容器 `scrollHeight`
  塌成 0 → 滚动条消失，且 `!important` 无法覆盖。
  **修法**：打标记前加 `isSafeToCollapse(el)` 三道守卫 ——
  ① tag 白名单（排除 `main`/`section`/`ul`/`table` 等骨架）；
  ② **祖先里有 `overflow: auto/scroll` 一律拒绝**（本次事故的直接防线）；
  ③ 高度 > 4px 拒绝（被 flex/grid 撑开的占位块）。
  回归守卫：`selfcheck-dom-strip.mjs` §6（5 条源码断言）+
  新增 `selfcheck-collapse-guard.mjs`（15 条行为断言，用 DOM 替身真跑判据）。
- **擦除器回传通道补上**（TODO 里挂了很久）：新增 `reportDomDiagnostics()`，
  回传被打标记的元素、能滚但不动的容器、head 里注入的 style 条数。
  入口挂在 `window.__dshMemoryReportDom`，不自动跑（遍历全文档成本高）。
- **`<style>` 重复注入**：`blankStyleInstalled` 是模块级布尔，禁用→启用会重置它，
  但标签还在 head 里，每重载一次多一条。现在注入前先 `querySelector` 查重。

- **`renameScope` 没有事务**：原来逐表 `UPDATE`，第 2 张表失败就只改了一半，
  而界面还报「迁移完成」。现在包在 `BEGIN` / `COMMIT` / `ROLLBACK` 里。
- **改名到已有数据的名字会静默合并**：两批数据混在一起后无法拆开。现在直接拒绝。
- **改名后下次开会话「变回旧名」**：`resolveProjectKey` 原来只按 cwd 的 basename 算 key，
  目录名没改的用户改名后会被建一个**新的空 scope**，而数据在旧名下永远见不到。
  现在靠 `state.projects[key].scope` 持久化映射解决。
- **`state.json` 同步的条件 bug**：原来要求 `to` 不存在才清理旧键，
  而 `to` 被插件自动登记过时条件不成立 → 旧键永远删不掉，`overview()` 会列出两个工作区。
  现在按「键 === from / 键 === to / 某条目 .scope === from」三个方向反查源条目。
- **死代码**：`entry.dir = store.projectDir ? ...` 恒真回退 —— `store` 从未导出 `projectDir`。
- **`selfcheck-paging` 的封顶断言依赖数据量**：原来断言「最多的项目 `total === 100`」，
  等于要求库里必有项目超过 100 条，数据掉下来就红。改为先查真实条数再断言
  `total === min(真实, 100)`，与用户数据解耦。
- **`diag-julianday` 断链**：`docs/TESTING.md` 与 `db-store.mjs` 注释里都指向一个
  已被清理掉的一次性脚本。改为指向 `selfcheck-ts-sort.mjs` 第 1 节里固化下来的断言。
- **`.dsh-handoff/` 未被忽略**：交接文档里有本机绝对路径（仓库是公开的），
  已加进 `.gitignore`。

### 测试

- 新增 `_dbpreview/selfcheck-scope-rename.mjs`（**84 项断言**）：自建临时库覆盖
  `snapshotScope` 口径、正常改名九项校验、六条异常路径、**事务回滚**
  （用 SQLite 触发器模拟第二张表失败，断言第一张表没被改走）、`activeOnly`、源码级约束。
- 全量回归由 29 个脚本增至 **33 个**，清单从此只在 `run-all.mjs` 的 `SCRIPTS`
  里维护一份（此前文档与命令各有一份，加脚本时漏改过好几次）。
  > 本节是 1.1.0 发版时的状态。**当前是 53 个脚本**（截至 1.3.0），
  > 见上方 1.3.0 各节。数字以 `SCRIPTS` 数组为准，不要以本行为准。

### 新增（测试体系自检，2026-11-16）

- **`_dbpreview/run-all.mjs`**：全量回归 runner，`TOTAL=n FAIL=k` 汇总格式固定，
  支持 `--verbose` / `--only a,b`。**脚本清单的唯一真相**。
- **`_dbpreview/lib-spawn-capture.mjs`**：捕获子进程输出的沙箱安全层。
  受限权限（`workspace-write` / `read-only`）下程序不能开命名管道，
  `spawnSync(...,{encoding:'utf8'})` 默认 `stdio:'pipe'` 会拿回 `EPERM`、`status=null`。
  旧代码 `const code = r.status ?? -1` 把「没跑起来」算成「全部失败」，
  曾报出假红 `TOTAL=32 FAIL=32`（实际 32/32 全绿）。
  现在遇 `EPERM` 自动退回**临时文件捕获**，并把 `ERROR`（没启动）与
  `FAIL`（真失败）**分开计数** —— 前者不进 `FAIL=`，但整体 exit≠0。
- **`_dbpreview/meta-mutation-test.mjs`**：变异测试，改坏代码看测试红不红。
  发 1.1.0 时是 **16 个变异，16/16 KILLED（100%）**；
  **当前 32 个变异，32/32 KILLED**（见上方「未发布」一节）。三项中断保护：
  ① 启动查 `.mutbak` 残留则拒绝运行（残留 = 生产文件可能仍是坏的）；
  ② 恢复后 **sha256 校验**（此前注释声称校验、代码里没有，是没兑现的承诺）；
  ③ `--dry-run` 只列出会改哪里、不动文件。
- **`_dbpreview/meta-audit-coverage.mjs`**：覆盖率审计，区分 `CALLED`（真调用）/
  `NAMED`（只在按名字定位的断言里出现 → 等于没测）/ `NONE`。
- **`_dbpreview/selfcheck-collapse-guard.mjs`**（18 项）：擦除器守卫判据，
  用 DOM 替身真跑 `isSafeToCollapse`。
- **`_dbpreview/selfcheck-pure-utils.mjs`**（39 项）：`parseJson`（BOM）/
  `isInside` / `isSafeSlug` / `slugify` / 日期。
- **`_dbpreview/selfcheck-emotion-limiter.mjs`**（10 项）：后置限定词降权。
  **不复刻逻辑** —— 从源码抽出 `analyzeEmotion` 函数体 + 注入闭包依赖，
  用 `new Function` **直接执行真实代码**（既有两个情绪测试都是抄一份逻辑测副本，
  改源码不会变红，属假覆盖）。
- `jsconfig.json` + `types/node-globals.d.ts`：启用 `checkJs`。**刻意不装
  `@types/node`** —— 那会破坏零依赖。

### 修复（2026-11-16）

- **情绪误判：后置限定词完全没被看见**。词典词是「成功了」（喜悦 0.8），
  而用户原话是「…就已经**成功了一半**，如何看懂代码是另一回事」。
  `成功了一半` 的字符序列**含有** `成功了` 这个子串 → `indexOf` 命中 → 记成
  「用户表达喜悦（高置信 0.8）」。但那是方法论陈述，「一半」明确表示未完成。
  **根因**：`modifierBefore()` 只看命中词**前面** 3 个字，而中文的
  「一半 / 一点 / 部分」这类削弱语大量出现在**后面**，于是这类句子永远按满强度记。
  **修法**：新增 `POST_LIMITERS` + `limiterAfter()`（看词**后面**紧跟的字，
  一半/部分 → 0.45，一点/一些 → 0.5，**只降不升**），并乘在 `capScore`
  **之前**（`capScore` 用**基础强度**判断弱信号，之后再乘不改它的强弱身份）。
  实测：「成功了一半」0.8 → **0.36**；对照「太好了，终于成功了」仍是 0.8 strong。
- **「部分搞定了」同样漏判**（0.8 strong）：「部分」在命中词**前面**，
  而原 `DIMINISHERS` 只有「稍微 / 有点」这类**程度**词，没有**完成度**词。
  补 `部分 / 一半 / 局部 / 大半` factor 0.45 ——
  程度轻微（有点开心）与完成度部分（部分搞定）是两回事，后者更该降权。
- **`/state` 的 `rootReason` 恒为空串**：`index.js` 里写着
  `rootReason: store.rootReason`，但 `db-store.mjs` **从未有该字段** →
  永远是 `undefined`。导致自检脚本想验证「指针优先级」时拿不到任何证据，
  只好写了一句恒真断言（见下条）。已让 `createStore` 保存并 getter 暴露。
- **测试里的恒真断言**：`selfcheck-dir-name.mjs` 曾有一句
  `check('指针优先级最高，改常量不会移动已有安装', true)` —— 无条件 `pass++`，
  声称验两件事，实际一件都没验。与 `reportBudget` 静默失效两天是**同一种病**
  （断言在，测的东西不在）。现改为按 `/state` 的**真实 `reason`** 判断走了哪一级
  （`configured` / `pointer` / `discovered-on-X` / `first-install-X`），未知值判失败；
  拿不到就**如实报「拿不到」并记失败**，不退回恒真。
  **同时定下规矩**（已写入 `AGENTS.md` 速查）：断言里不写字面量 `true`；
  分支内的「已满足」也要写成可失败的表达式；没有断言可写时**不产生断言**，
  只打印「本段不适用」——把一个恒假断言改成恒真断言，同样是假覆盖。
- **注入补一条：正文不要写空行**（用户报「标记出现再消失，底部空出一大块」）。
  标记在流式输出时以原文短暂可见；擦除器擦掉文字后，标记里的
  **每个空行会留下一个空段落**，仍占行高与段间距。
  实测最近 8 条流水：每条 1~5 个空行、合计约 120~320px。
  `usageLines` 与 `POLICY_TEMPLATE` 都加了这条
  （**只改 `usageLines` 才对老用户生效** —— 模板只在首次安装时生成 `policy.md`）。
  **未动 `client.js` 的隐藏判据**，因此不会重演滚动条事故。
- **⚠️ 情绪不豁免记流水**（2026-11-16 用户实报，本版最重要的行为修正）：
  用户指出的问题、提出的需求、讲的做事偏好，**一律要记流水**，
  即使那条消息同时被判成情绪。**emotion 表与 logs 表是两条独立通道**，
  判成情绪不影响写 `mem-log`。
  **实测漏记三条**（情绪记录 #26 / #27 / #29）：
  - 「你缺少实用的技能包」→ 命中「宝贝」判爱意，技术反馈丢失
  - 「你有可爱的手手，漂亮的眼睛。只是你用的少」→ 命中「漂亮」判夸赞，
    用户其实在说「我有多模态能力但用得少」
  - 「走正规流程想想你刚才回复的是什么」→ 命中「想你」判爱意，其实是**指令**
  这三条的真实内容都是技术反馈，**下一个会话完全不知道用户提过**。
  同一个坑 2026-11-14 已踩过一次（用户自述性格与做插件的原因，判成「情感交流」没记）。
  **机制上并没有互斥**（`analyzeEmotion` 只写 emotion 表，不拦 `mem-log`），
  所以这是模型判断错误而非代码缺陷 —— 因此把判据直接写进每轮注入，
  而不是指望下次自己想明白。
  `usageLines` 增加「## 什么时候必须记（情绪不豁免）」小节，
  `POLICY_TEMPLATE` 同步（新装用户），并给出可执行判据：
  **这条会让下一个会话的我少走一次弯路吗？会 → 记。**
  回归守卫：`verify-injection-consistency.mjs` §9（3 条模板断言）+
  两个新变异（注入侧、模板侧各一），删掉任一处都会变红。

### 文档

- 按符号名重算 `docs/项目地图.md` 全部行号（`db-store.mjs` 1126 → 1297、
  `index.js` 4302 → 4407，两个文件的行号整体变了）。
  2026-11-16 又重算一轮（`index.js` 加 `rootReason` / 情绪限定词 / 空行规则后
  整体下移）：113 处引用 0 落空，逐条按符号名现算，**不平移旧行号**。
- 同步过期的规模数字：路由 19 条、注入约 5100 字节 / 约 1130 token。
- `docs/TESTING.md` 新增「受限权限下的假红」小节（EPERM 判据表），
  `meta-mutation-test` 的三项中断保护与 `--dry-run` 用法。
- `docs/维护手册.md` §3.3 补记 EPERM 的**后果**（此前只记「stdout 捕获为空」，
  没记「会让 `run-all` 报 32 全红」，所以没人联想到回归命令）。
- `AGENTS.md` 速查从 8 条增至 **10 条**：新增「受限权限捕获 EPERM」与
  「断言里不许写字面量 `true`」，两条都带判据与根因。



---

## 1.0.1 — 2026-11-14

### 修复

- **⚠️ 擦除器的全局 CSS 打断了其他面板的滚动条**（2026-11-15，用户报「每次改动功能
  全局 skills 滚动条就失效」）：擦除器给「擦完只剩空白」的元素打
  `data-dsh-mem-blank`，配套一条全局 `display: none !important`；旧判据只有
  `el !== document.body`，于是滚动容器里的子元素被隐藏 → 容器 `scrollHeight`
  塌成 0 → 滚动条消失，且 `!important` 无法覆盖。
  **修法**：打标记前加 `isSafeToCollapse(el)` 三道守卫 ——
  ① tag 白名单（排除 `main`/`section`/`ul`/`table` 等骨架）；
  ② **祖先里有 `overflow: auto/scroll` 一律拒绝**（本次事故的直接防线）；
  ③ 高度 > 4px 拒绝（被 flex/grid 撑开的占位块）。
  回归守卫：`selfcheck-dom-strip.mjs` §6（5 条源码断言）+
  新增 `selfcheck-collapse-guard.mjs`（15 条行为断言，用 DOM 替身真跑判据）。
- **擦除器回传通道补上**（TODO 里挂了很久）：新增 `reportDomDiagnostics()`，
  回传被打标记的元素、能滚但不动的容器、head 里注入的 style 条数。
  入口挂在 `window.__dshMemoryReportDom`，不自动跑（遍历全文档成本高）。
- **`<style>` 重复注入**：`blankStyleInstalled` 是模块级布尔，禁用→启用会重置它，
  但标签还在 head 里，每重载一次多一条。现在注入前先 `querySelector` 查重。

- **包内 README 的发布状态写错了**：`1.0.0` 打出去的 `README.md` 里写着
  「尚未发布到 npm / 当前从 GitHub 安装」——而它当时已经发布。
  npm 的包内容不可变，所以只能发新版本修正；安装说明同时改为
  **npm 优先、GitHub 备选**。
- **`.gitignore` 补 `.npmrc` / `.pnpmrc`**：`npm login` 默认写用户目录，
  但带 `--location=project` 时会在仓库里生成明文 `_authToken` 文件。

## 1.0.0 — 2026-11-14

首个公开发布。开源前做过的修复也一并记在这里。

### 新增

- **检索按表轮取**：`search()` 从「三表 bm25 混排」改为**组内按 bm25、组间按
  `profile → rules → logs` 轮流各取一条**。
  原因：bm25 是各表语料各自算的，跨表比大小没有意义
  （实测 `q=大肥鱼` 时 `logs -7.928` 会压在 `profile -4.668` 前面）。
  代价是同一张表会连续出现，这是正常的。
- **解析层记账**：带上 `mem-log` 标记却一条都没落库时，新增
  `[marker-unmatched]`（正则零匹配）与 `[marker-dropped]`（有匹配但全被跳过，
  带 `reason` 与 `topicRaw`）两条诊断。此前这类失败是**完全静默**的 ——
  实测一天 108 次成功写入、0 次写入失败，却有 5 轮（4.6%）「写了但没进库」。
- **`version` 显示**：GUI 面板标题旁显示插件版本号，来源是 `package.json`
  （不是硬编码，避免发版忘改后一直显示旧版本）。
- **`engines.dsh`**：声明 `>=0.2.2-rc.3`。
- 包内 `README.md` / `STORAGE.md`：面向使用者的说明（装法、标记语法、
  端点字段名、存储结构、备份与迁移）。

### 变更

- **整理提醒的判据**：`agent/created` 的「距上次整理已 N 天」不再只看
  `state.lastConsolidate`（那个字段只有手动 `/memory consolidate` 才会写，
  模型写流水从不更新它，导致条件永远成立、每个新会话都提醒一次）。
  现在取「手动整理日期」与「最近一条流水日期」中较晚者。
  `/memory status` 增加一行「最近写入流水」。
- **擦除器调度（第五代）**：从「每帧扫描 + 100ms 抑制窗口」改为
  **流式期间完全不碰 DOM，安静 400ms 后扫一次**（`MAX_DEFER_MS = 3s` 兜底）。
  原因：擦除必然改变内容高度，在 React 正在写的那块 DOM 上反复擦，
  会让整个对话区抖动、滚动条跳。代价是流式时末尾几行标记短暂可见，
  结束后一次擦净 —— 高度只跳一次，这是**已确认接受**的取舍。

### 修复

- **⚠️ 擦除器的全局 CSS 打断了其他面板的滚动条**（2026-11-15，用户报「每次改动功能
  全局 skills 滚动条就失效」）：擦除器给「擦完只剩空白」的元素打
  `data-dsh-mem-blank`，配套一条全局 `display: none !important`；旧判据只有
  `el !== document.body`，于是滚动容器里的子元素被隐藏 → 容器 `scrollHeight`
  塌成 0 → 滚动条消失，且 `!important` 无法覆盖。
  **修法**：打标记前加 `isSafeToCollapse(el)` 三道守卫 ——
  ① tag 白名单（排除 `main`/`section`/`ul`/`table` 等骨架）；
  ② **祖先里有 `overflow: auto/scroll` 一律拒绝**（本次事故的直接防线）；
  ③ 高度 > 4px 拒绝（被 flex/grid 撑开的占位块）。
  回归守卫：`selfcheck-dom-strip.mjs` §6（5 条源码断言）+
  新增 `selfcheck-collapse-guard.mjs`（15 条行为断言，用 DOM 替身真跑判据）。
- **擦除器回传通道补上**（TODO 里挂了很久）：新增 `reportDomDiagnostics()`，
  回传被打标记的元素、能滚但不动的容器、head 里注入的 style 条数。
  入口挂在 `window.__dshMemoryReportDom`，不自动跑（遍历全文档成本高）。
- **`<style>` 重复注入**：`blankStyleInstalled` 是模块级布尔，禁用→启用会重置它，
  但标签还在 head 里，每重载一次多一条。现在注入前先 `querySelector` 查重。

- **包无法安装**：`package.json` 的 `files` 漏了 `db-store.mjs` 与 `db-schema.mjs`，
  发布出去会 `ERR_MODULE_NOT_FOUND`（插件整行不加载且可能无报错）。
- **图标与标题静默丢失**：`exports` 缺 `"./package.json"`，
  宿主读展示元数据会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` 并被吞掉。
- **`locale` 描述过期**：文案里还写着「操作流水按月分片」（`.md` 时代的东西），
  实际早已是 SQLite 单库。
- **仓库根没有 `LICENSE`**：法律上等于「保留所有权利」，与 README 宣称的 MIT 矛盾。
- **`.vs/` 未被忽略**：Visual Studio 是 `.vs/`，不是 `.vscode/`，
  编辑器缓存（`slnx.sqlite`、`v18/.wsuo`）会被提交。
- **文档里的本机路径**：`docs/TESTING.md` 与 `_archive/` 里的一次性脚本
  含真实用户名路径，已改为 `$env:DSH_PROFILE_DIR` 或占位符。

### 已知限制（首版即存在，未修）

- macOS 未验证：选址逻辑假设 Windows 盘符体系，会静默落到怪路径。
- `archive`（原文层）只增不减，无保留期或体积上限（膨胀比约 6×）。
- 情绪识别靠词典 + 规则，理解不了反讽、客套、委婉否定。
- 检索是关键词匹配，不是语义 —— 换个说法就搜不到。
- 标记写法错误会静默丢（整条压成一行时正则完全不匹配）。
