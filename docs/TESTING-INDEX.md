# 脚本索引（机器生成，勿手改）

> 本文件由 `_dbpreview/scripts-list.mjs` 自动生成，**不要手工编辑**（改了下次 `run-all` 会判过期）。
> 脚本清单唯一真相 = `_dbpreview/run-all.mjs` 的 `SCRIPTS`（本表即由它解析而来）。
> 说明列取自各脚本**源码头部第一行注释**，跟着脚本走、不会另存漂移。
> 想要「每条脚本完整讲什么、补过哪些盲区」的手工精编说明 → 见 [`TESTING.md`](TESTING.md)。

**当前脚本数：125**

| 脚本 | 种类 | 首行说明 |
|---|---|---|
| `verify-eol` | 校验/回归 | 回归守卫：**工作区行尾必须是 LF**（git 不许转成 CRLF）；**仓库里的 `.ps1` 必须带 UTF-8 BOM**。 |
| `verify-agents-size` | 校验/回归 | 回归守卫：`AGENTS.md` 的体积预算。 |
| `verify-functions` | 校验/回归 | 断言式核对：地图里每个 L#### 引用必须指向预期的代码内容。 |
| `selfcheck-arrow-detection` | 校验/回归 | 回归：`verify-functions` 的箭头函数检测（2026-11-29 补的第二个盲区）。 |
| `faultinject-arrow-detection` | 故障注入 | 故障注入：确认 `selfcheck-arrow-detection.mjs` 的断言真的会变红。 |
| `verify-map` | 校验/回归 | 地图行号核对（改进判据版） |
| `verify-map-content` | 校验/回归 | 行号**内容级**验证（verify-map 的补位，不是替代）。 |
| `verify-map-forms` | 校验/回归 | 项目地图行号通用校验（P1） |
| `verify-mutation-no-drive-path` | 校验/回归 | 守卫：变异的「注入值」里**不许出现写死的盘符绝对路径**。 |
| `faultinject-mutation-no-drive-path` | 故障注入 | 故障注入：确认 `verify-mutation-no-drive-path.mjs` **真的会红**。 |
| `verify-anchor-pairs` | 校验/回归 | 行号引用加固 · 形态 K：**散文里的 `符号`（L####）** —— 2026-12-12 新增。 |
| `faultinject-anchor-pairs` | 故障注入 | 故障注入：确认 `verify-anchor-pairs.mjs` 的形态 K **真的会红**。 |
| `selfcheck-full` | 校验/回归 | 自检：本轮所有改动的回归面。 |
| `selfcheck-cap` | 校验/回归 | 自检：listEntries 的 cap 分页逻辑。 |
| `selfcheck-isolation` | 校验/回归 | 验证：检索硬隔离是否正确。 |
| `selfcheck-paging` | 校验/回归 | 端到端自检：流水页分页（每页 30，可翻最近 100）。 |
| `selfcheck-marker-hardened` | 校验/回归 | 验证加固后的标记正则。 |
| `selfcheck-dom-strip` | 校验/回归 | 纯逻辑单测：验证剥离正则的行为。 |
| `selfcheck-eraser-backtrack` | 校验/回归 | 性能守卫：MEM_STRIP_RE 的 O(n²) 回溯修复（2026-12-14 C1，批 4）。 |
| `selfcheck-scrubber-loop` | 校验/回归 | 擦除器调度策略自检（第五代：静止窗口）。 |
| `selfcheck-collapse-guard` | 校验/回归 | 回归测试：`isSafeToCollapse` 的判据是否真的能挡住「隐藏在滚动容器里」。 |
| `selfcheck-ts-sort` | 校验/回归 | 回归测试：流水排序。 |
| `selfcheck-migrate-order` | 校验/回归 | 回归测试：迁移脚本的「全局按时间排序」。 |
| `selfcheck-migrate-db` | 校验/回归 | 回归测试：记忆根目录迁移必须把 memory.db 一起带走。 |
| `selfcheck-copytree-empty` | 校验/回归 | 回归测试：copyTree 不应该为空目录创建空壳。 |
| `selfcheck-topic-clean` | 校验/回归 | 回归测试：topic 不得被 `-->` 污染。 |
| `selfcheck-injection-wording` | 校验/回归 | 回归测试：注入文案不得自相矛盾，且不得把用户侧命令教给模型。 |
| `verify-injection-consistency` | 校验/回归 | 端到端：用真实注入文本，检查「自相矛盾」与「把用户命令教给模型」是否都已消除。 |
| `selfcheck-pure-utils` | 校验/回归 | 回归测试：纯工具函数（路径 / JSON / 日期 / 并发）。 |
| `selfcheck-emotion-guard` | 校验/回归 | 回归测试：情绪判定的输入形态闸门。 |
| `selfcheck-emotion-lexicon` | 校验/回归 | 回归：情绪词典的「复合词误判」闸门。 |
| `selfcheck-emotion-limiter` | 校验/回归 | 情绪判定：**后置限定词**降权（2026-11-15 新增）。 |
| `selfcheck-entry-by-id` | 校验/回归 | 回归：按 id 取单条全文的接口（2026-11-14 新增）。 |
| `selfcheck-log-alive` | 校验/回归 | 流水通道存活检查（2026-11-16，用户要求「哪怕随便发一条消息证实能正常写流水」）。 |
| `selfcheck-archive` | 校验/回归 | v4 原文归档（archive）自检 —— 两层：存储层 + HTTP。 |
| `selfcheck-breakdown` | 校验/回归 | v5 库体积分层自检（`/api/dsh-memory/stats-breakdown`）。 |
| `selfcheck-dir-name` | 校验/回归 | 验证「新用户安装」会得到 dsh-fatfishdream-memory 这个目录名。 |
| `selfcheck-root-drive-filter` | 校验/回归 | 回归：非系统盘候选必须排除「0 字节可用的只读盘（光驱）」（2026-12-13 修）。 |
| `verify-no-self-trigger` | 校验/回归 | 终极验证：把 usageLines 实际渲染出的文本，用真实标记正则跑一遍。 |
| `verify-final` | 校验/回归 | 最终核对：空 topic 是否清零、残留分类是否已消除 |
| `verify-doc-links` | 校验/回归 | 核对文档里引用的文件路径是否真实存在 —— 防止开源后断链。 |
| `verify-agents-codefacts` | 校验/回归 | 校验 `AGENTS.md` 里的「代码事实」引用是否真实存在。 |
| `verify-v3-schema` | 校验/回归 | 验证 schema v3（三层记忆）的两条路径。 |
| `test-marker-forms` | 校验/回归 | 实证：MEM_MARKER_RE 对不同「标记写法」的解析结果，并锁定捕获组下标。 |
| `selfcheck-search-tier` | 校验/回归 | 验证：检索结果的**跨表分层** + 「最近一条流水时间」。 |
| `selfcheck-scope-rename` | 校验/回归 | 回归测试：工作区改名（scope 迁移）+ 迁前/迁后数据量比对。 |
| `selfcheck-policy-sync` | 校验/回归 | 回归测试：policy.md 一次性覆盖（syncPolicyOnce）的真实行为。 |
| `selfcheck-prestep-single-channel` | 校验/回归 | 验证：pre-step 提醒通道（v1）已删除，且**只删了它**。 |
| `selfcheck-ambiguous-queue-removed` | 校验/回归 | 验证：待判情绪队列已彻底删除，且**没删错东西**。 |
| `selfcheck-c1-hiccup-plan` | 校验/回归 | C1-A「打嗝」判据的纯函数回归。 |
| `selfcheck-c1-hiccup-integration` | 校验/回归 | C1-A 端到端验证：**真实**的 `planHiccupFix` + **真实**的 surface replace 调用。 |
| `selfcheck-c1-toolstep-heartbeat` | 校验/回归 | C1-A（修正版）：**补记消息不该带收尾语**。 |
| `selfcheck-c4-session-scoped-state` | 校验/回归 | C4：跨会话共享的「本轮」变量必须按 sessionId 分键（2026-11-18）。 |
| `selfcheck-message-key` | 校验/回归 | 回归测试：消息去重键 `makeMessageKey(session, payload)`。 |
| `selfcheck-concurrency` | 校验/回归 | 并发写入完整性测试（2026-11-17 新增）。 |
| `selfcheck-concurrency-multiproc` | 校验/回归 | 真·多进程并发写测试（2026-11-17）。 |
| `selfcheck-serialize` | 校验/回归 | `serialize()` 串行队列的行为回归（2026-11-17）。 |
| `selfcheck-scope-rename-state-sync` | 校验/回归 | 自检：/scope/rename 的 state.json 同步失败必须显式报错（HTTP 500 partial），不许 200 假成功 |
| `selfcheck-timer-disposer` | 校验/回归 | 延迟调度的资源纪律（待办 Z / W / Y 的回归，2026-11-28）。 |
| `selfcheck-pointer-corrupt` | 校验/回归 | 指针文件与 state.json 的**损坏处理**（待办 D / G / A3 的回归，2026-11-28）。 |
| `verify-l-ranges` | 校验/回归 | 核对文档里 `L####–####` 这种**区间写法**（2026-11-28）。 |
| `selfcheck-heartbeat-delete` | 校验/回归 | 收尾语「删除」路径的安全网 + FTS 删除的参数纪律（待办 E / N，2026-11-28）。 |
| `selfcheck-migrate-root` | 校验/回归 | `migrateRoot` 的**真执行**回归（2026-11-28 新增，待办 C / B2 的护栏）。 |
| `selfcheck-migrate-window` | 校验/回归 | 待办 B 的回归：迁移窗口内的写，切库后必须出现在**新库**（2026-12-03 新增）。 |
| `selfcheck-route-guard` | 校验/回归 | HTTP 路由准入检查的回归（2026-12-04，对应市场安全提示）。 |
| `selfcheck-danger-routes` | 校验/回归 | 危险路由「有意调用」闸门的回归（2026-12-04）。 |
| `selfcheck-dir-perms` | 校验/回归 | 回归：记忆目录 / 数据库文件的权限收窄（`dir-perms.mjs`，2026-12-04）。 |
| `selfcheck-wal-size-limit` | 校验/回归 | 回归：WAL 文件大小上限（`journal_size_limit`）—— 2026-12-11 新增。 |
| `selfcheck-request-body` | 校验/回归 | 回归：请求体闸门 `interpretRequestBody`（2026-12-11 新增） |
| `faultinject-request-body` | 故障注入 | 故障注入：确认 `selfcheck-request-body.mjs` 的断言真的会变红（2026-12-11 新增）。 |
| `verify-symbol-lines` | 校验/回归 | 核对 `docs/项目地图.md` §3.1 的**裸数字行号表**。 |
| `faultinject-p0-assertions` | 故障注入 | 故障注入验证：确认 P0 #5 / #6 两处修好的断言**真的会变红**。 |
| `selfcheck-posix-paths` | 校验/回归 | macOS（POSIX）路径行为回归 —— 在 Windows 上模拟验证。 |
| `faultinject-posix-paths` | 故障注入 | 故障注入：确认 selfcheck-posix-paths 的断言真的会变红。 |
| `selfcheck-archive-collision` | 校验/回归 | 双会话撞键的**端到端**验证（2026-11-17）。 |
| `faultinject-archive-collision` | 故障注入 | 故障注入：确认 selfcheck-archive-collision 的断言真的会变红。 |
| `selfcheck-bugfix-20261117` | 校验/回归 | 2026-11-17 修复的 7 个 bug 的回归测试。 |
| `faultinject-bugfix-20261117` | 故障注入 | 故障注入：确认 `selfcheck-bugfix-20261117.mjs` 的 49 条断言**真的会变红**。 |
| `selfcheck-batch5-20261117` | 校验/回归 | 2026-11-17 第二批修复的回归（TODO 待办 L / A / C / P / O）。 |
| `faultinject-batch5-20261117` | 故障注入 | 故障注入：确认 `selfcheck-batch5-20261117.mjs` 的 43 条断言真的会变红。 |
| `verify-openmemdb-close` | 校验/回归 | 验证修复 A 的**失败路径** —— 迁移失败时是否真的关闭了连接。 |
| `verify-copytree-failure` | 校验/回归 | 验证修复 C 的**失败路径** —— 在临时目录里造「读不进去」，不碰真实记忆目录。 |
| `faultinject-form-j` | 故障注入 | 故障注入：确认 `verify-map-forms` 的**形态 J**（§3.3 带锚点行）真的会变红。 |
| `selfcheck-heartbeat-breakpoint` | 校验/回归 | 断点④：`countHeartbeat()` / `isHeartbeatLast()` 的回归。 |
| `selfcheck-filler-guard` | 校验/回归 | 归档前的「纯标点填充物」闸门回归。 |
| `test-injection-sandbox` | 校验/回归 | 注入沙箱测试：在**临时目录的虚拟库**上跑 300 次注入渲染，验证渲染确定性。 |
| `selfcheck-query-nul` | 校验/回归 | 回归测试：检索词里的控制字符（2026-11-19 实测复现的 500）。 |
| `selfcheck-write-miss-crosscheck` | 校验/回归 | 回归测试：流水漏记的**判据本身**（2026-11-20 实测复现）。 |
| `selfcheck-workspace-script-sync` | 校验/回归 | 回归测试：工作区脚本 `log.ps1` 的自愈与版本同步（2026-11-20 补）。 |
| `selfcheck-script-integrity` | 校验/回归 | 回归：`log.ps1` 的完整性级别（IL）必须被抬到 Medium（2026-12-13 补）。 |
| `selfcheck-e2e-integrity` | 校验/回归 | 一次性端到端验证（2026-12-13）：真实的 `ensureWorkspaceScripts()` 是否真的 |
| `selfcheck-heartbeat-parse-replace` | 校验/回归 | 回归测试：收尾语解析器与文件替换的**行为**（2026-11-20 补）。 |
| `selfcheck-schema-assert-pointer` | 校验/回归 | 回归测试：`assertSupportedSchema` 与 `pointerPath`（2026-11-20 补）。 |
| `selfcheck-show-inactive-wire` | 校验/回归 | 回归测试：「显示已停用」开关的**前后端接线**（2026-11-20 用户实报）。 |
| `selfcheck-logps1-output` | 校验/回归 | 回归测试：工作区脚本 `log.ps1` 的**输出必须足以判断「写对没有」**。 |
| `selfcheck-miss-audit` | 校验/回归 | 回归：真实漏记数据夹具 + 审计工具的**统计口径**。 |
| `selfcheck-client-local-date` | 校验/回归 | 回归：`client.js` 的日期筛选必须用**本地日期**，不能用 `toISOString()` 取 UTC。 |
| `selfcheck-policy-first-two-lines` | 校验/回归 | 回归：`policy.md` 的**前两行格式**是硬性的，任何写入操作都不许动。 |
| `selfcheck-backfill-base-url` | 校验/回归 | 回归测试：补记的**根地址解析**（`resolveLocalBaseUrl` 三层回退）。 |
| `selfcheck-backfill-accounting` | 校验/回归 | 回归测试：**补记写入不许污染主会话的轮次记账**（2026-11-20）。 |
| `selfcheck-backfill-hidden-bugs` | 校验/回归 | 回归测试：补记链的**隐性缺陷**（2026-11-20 排查出的五处）。 |
| `selfcheck-log-heartbeat-in-text` | 校验/回归 | 回归测试：**收尾语混进流水正文**时必须有痕迹（2026-11-21）。 |
| `verify-policy-template-sync` | 校验/回归 | 校验：`POLICY_TEMPLATE`（index.js 里的模板）与当前 `policy.md` 的关系（2026-11-18，2026-11-21 重写）。 |
| `selfcheck-db-rebind-close` | 校验/回归 | `rebindDbStore` 读不读 `close()` 的返回值（2026-11-28 新增，待办 X 的护栏）。 |
| `selfcheck-scope-delete` | 校验/回归 | 回归：工作区清理（scope 物理删除，2026-12-12 新增） |
| `faultinject-scope-delete` | 故障注入 | 故障注入：确认 `selfcheck-scope-delete.mjs` 的断言真的会变红（2026-12-12 新增）。 |
| `faultinject-scope-delete-guards` | 故障注入 | 故障注入：确认新增的第 3 段（H1/H2 修复守卫）真的会红（2026-12-12）。 |
| `selfcheck-restore-scope` | 校验/回归 | 回归：从备份恢复单个工作区（`tool-restore-scope.mjs`，2026-12-12 新增） |
| `faultinject-restore-scope` | 故障注入 | 故障注入：确认 `selfcheck-restore-scope.mjs` 的断言真的会红（2026-12-12）。 |
| `verify-hard-constraints` | 校验/回归 | 回归守卫：硬约束 #1–#5 的**程序化静态校验**（批 4，2026-12-13）。 |
| `faultinject-hard-constraints` | 故障注入 | 故障注入：确认 `verify-hard-constraints.mjs` 的五条判据**真的会红**（批 4，2026-12-13）。 |
| `selfcheck-emotion-updatetext` | 校验/回归 | 回归：updateText 对 emotion 表可写（A1，2026-12-13 新增）。 |
| `selfcheck-fts-safe-delete` | 校验/回归 | 回归：purgeByStatus / hardDeleteOne 复用 removeFtsRowSafe（A2，2026-12-14 新增）。 |
| `selfcheck-heartbeat-readcached` | 校验/回归 | C3：`readHeartbeat` 必须走 `readCached`（mtime+size 双校验缓存），不许裸 `readFileSync`（批 3 / C3，2026-12-14 新增）。 |
| `selfcheck-c6-steerguard-cleanup` | 校验/回归 | C6：fatfishSteerGuard 会话键必须在 turn/end 清理（批 4 / C6，2026-12-14 新增）。 |
| `selfcheck-route-hardening` | 校验/回归 | 2026-12-15 三项修复的**行为级**回归：policy 重建判据 / 删除令牌顺序 / UNC 拒收。 |
| `faultinject-route-hardening` | 故障注入 | 故障注入：确认 `selfcheck-route-hardening.mjs` 的三段行为断言真的会变红（2026-12-15）。 |
| `selfcheck-enhancements` | 校验/回归 | 增强功能（第 9 页签 + 工具并发调用提示段 + 隐藏 wait_agent）回归（2026-12-18 新增）。 |
| `selfcheck-enhancements-runtime` | 校验/回归 | 增强功能（第 9 页签 + 工具并发调用提示段 + 隐藏 wait_agent）的运行时回归（2026-12-22 并入，源自 12-18 临时验证脚本）。 |
| `selfcheck-enhancements-migrate` | 校验/回归 | 增强功能的根目录迁移回归（2026-12-22 并入，源自 12-18 临时验证脚本）。 |
| `selfcheck-enhancements-edge` | 校验/回归 | 自检：增强与迁移边界的五项隐匿缺陷修复（2026-12-24 P2-1～P2-5） |
| `selfcheck-b5-migration-race` | 校验/回归 | 自检：B5 迁移窗口增强配置并发写 409、队列内检查在写盘之前与迁移前等待在途写的回归 |
| `selfcheck-enhance-tab-status` | 校验/回归 | 自检：增强功能页两组开关状态行的真实渲染表达式行为矩阵（含故障注入自证） |
| `selfcheck-mutation-tool-guard` | 校验/回归 | 自检：变异测试脚本的主入口守卫、单实例锁与中断恢复保护（不触发真实变异） |
| `scripts-list` | 校验/回归 | 脚本索引生成器 / 新鲜度检查（批 5 精简版，2026-12-13）。 |
