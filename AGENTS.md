# FatFishDream

DeepSeek Harness 记忆插件（`dsh-fatfishdream-memory`，显示名「大肥鱼的梦」）的开发项目。

## 按需加载：什么时候读哪份文件

**本文件只放「每轮都要用的」。细节都在下面，按触发条件去读，不要全读。**

| 当你… | 读这个 | 为什么不在本文件 |
|---|---|---|
| **要改任何代码** | [`docs/项目地图.md`](docs/项目地图.md) | 函数定位与行号基准，80 KB，每轮加载不值 |
| **要排障 / 遇到「不报错但行为不对」** | [`docs/踩坑清单.md`](docs/踩坑清单.md)（判据速查，约 9KB）+ [`docs/踩坑详录.md`](docs/踩坑详录.md)（完整案例） | 清单原本 44.8KB「大到没法看」，2026-12-12 拆成「速查 + 案例」两份 |
| **要改 `client.js`（客户端 / 擦除器）** | [`docs/维护手册.md`](docs/维护手册.md) §1 | 改动纪律与四代抖动的事故史 |
| **要改标记正则 / `mem-log`** | [`docs/维护手册.md`](docs/维护手册.md) §2 | 七种写法自检与三类事故 |
| **要改 schema / 写迁移** | [`docs/维护手册.md`](docs/维护手册.md) §3.1 | 迁移顺序与 HMR 陷阱 |
| **要判断「这条防线真的存在吗」** | [`docs/审查判据.md`](docs/审查判据.md) | 判据而非清单，28 KB |
| **不知道某脚本查什么 / 有多少条** | [`docs/TESTING.md`](docs/TESTING.md) | 92 KB，脚本清单以 `run-all.mjs` 为准 |
| **要查某个脚本登记没登记 / 想扫一眼每个脚本的一句话说明** | [`docs/TESTING-INDEX.md`](docs/TESTING-INDEX.md) | `scripts-list` 从 `SCRIPTS` 自动生成的索引，生成物别手改；查「查什么/判据」仍走上一行 |
| **要知道某个坑的来历 / 为什么这么定** | [`docs/DECISIONS.md`](docs/DECISIONS.md) | 历史决策与事故经过 |
| **要找还有什么没做** | [`docs/TODO.md`](docs/TODO.md) | 待办与已修清单 |
| **要整理文档 / 判断文档该放哪** | [`docs/项目文档与Agent指令整理规范.md`](docs/项目文档与Agent指令整理规范.md) | 分层预算与执行流程 |
| **要去测试机上验插件 / 换 DSH 版本后回归** | [`docs/测试用例-0.3.0-rc.1.md`](docs/测试用例-0.3.0-rc.1.md) | 68 条用例 + 0.3.0 契约变更判据；**按宿主版本另存新文件，别覆盖** |
| **犹豫时** | `Get-ChildItem docs\*.md` + 搜关键词 | 先搜再读，别猜 |

> **这份表就是本次整理的全部价值**：把内容移出去不难，难的是让**下一个会话的自己
> 知道去哪找**。所以每个 `docs/` 文件都必须在这里有一行触发条件 —— 新增文档时同步加行。

## 这个项目是什么

一个**零工具**的长期记忆插件。模型不调用任何工具，记忆读写靠数据通道：

| 能力 | 实现 |
|---|---|
| 读记忆 | `systemPrompt.context` 把结论注入每一轮 |
| 查记忆 | pwsh 请求本机 HTTP 接口（`/api/dsh-memory/search`） |
| 写记忆 | 执行工作区脚本 `<cwd>/.dsh-fatfishdream-memory/log.ps1 "一句话"`，插件自动生成；不存在时才退回 `POST /api/dsh-memory/log` |
| 情绪捕获 | 插件监听 `session/event`，自动写入，模型无感知 |
| 原文归档 | 原文一条不落进 `archive`（v4），不注入、不进默认 `/search`。**只从 2026-11-14 04:45 起有** |
| 漏记兜底 | 某轮忘了写流水时，插件在 `turn/end` 后用 `prepareCall` 问模型该记什么再入库。**1.4.0 新增** |

**存储**：单库 `memory.db`（SQLite，WAL，schema **v6**）：
`profile` / `rules` / `emotion`（**不进检索**）/ `logs` / **`archive`**。

## 硬约束

**只放「违反就会出事」的规矩。历史事故见 [`docs/DECISIONS.md`](docs/DECISIONS.md)。**

> **⚠️ 先看后果等级，再决定读到哪。** 21 条都已编号，**编号被全仓引用 90 处，
> 永远不要重排或改号**。等级只标在标题后，不影响引用。
>
> | 等级 | 含义 | 条目 |
> |---|---|---|
> | 🔴 **数据损坏 / 全站不可用** | 一处违反，用户数据就没了或所有会话发不出消息 | 1 · 5 · 7 · 14 |
> | 🟠 **静默出错** | 不报错、没日志，事后查不到原因 | 2 · 3 · 4 · 8 · 9 · 15 · 20 |
> | 🟡 **流程 / 一致性** | 会导致返工或前后端不一致 | 6 · 10 · 11 · 12 · 16 · 17 · 18 · 19 · 21 |
> | ⚪ **偏好** | 违反不致命，但用户会明确不满 | 13 |
>
> **长上下文时先确认 🔴 四条**（工具注册 / 直写库 / 迁移顺序 / 记忆目录在工作区外）。
> 其余按 🟠 → 🟡 → ⚪ 逐级看。

1. **不要注册任何工具。**
   当前反向代理适配器（实测 WorkBuddy）不认 `tools` 数组，会拒绝**整个请求** →
   该 profile 下所有会话发不出消息。
   > ⚠️ **不是 DSH 协议禁止**，是「选哪个适配器」的取舍（2026-11-18 用户纠正）。

2. **往对话插消息必须走 `safePushMessage()`。**
   `turn-stopping` 是 serial 事件，抛异常会直接中断本轮会话。
   代码事实（`index.js` 的 `safePushMessage()`）：`try {` ——
   整个函数体包在 try 里，catch 直接 `return false`，所以它**不会向上抛**。

3. **消息的 `source.kind` 必须是 `plugin:<包名>`。**
   裸 `'plugin'` 会让请求以 `requires a producer-owned source kind` 失败。

4. **读用户可编辑的 JSON 必须走 `parseJson()`，不要裸 `JSON.parse`。**
   Windows 记事本 / PowerShell 存的 JSON 常带 BOM，裸解析抛错后被外层 catch 吞成
   「无数据」—— 表现为记忆突然读不到，比报错更难查。

5. **不要用 `write` / `edit` / pwsh 直写 `memory.db`。**
   不是被拒绝，是**损坏数据库**。改记忆数据只能走 HTTP 路由或 GUI。
   代码事实（`index.js` 的 `ensureLayout()`）：`await ensurePolicyFile()` ——
   注意它只预建 `policy.md`（判据与模板写在 `ensurePolicyFile()` 里），
   **`memory.db` 由 `openMemoryDb` 打开并管理，从不被整文件覆写**。

6. **改结构性代码前先备份到 `back/`，命名 `<原名>.<YYYYMMDD-HHMMSS>.<描述词>`。**
   描述词必须写「当时在改什么」。`back/` 已被 gitignore，随便用。
   整理旧格式：`node _dbpreview/tool-tidy-backups.mjs --apply`。
   **禁止**用「字符串索引切割拼接」改函数结构 —— 要重写就整体重写。

7. **改 schema 必须写迁移，并验证旧数据能读。**
   顺序：备份原库 → `MIGRATIONS` 条目 → 升 `SCHEMA_VERSION` → 逐表校验条数 →
   抽样比对原文 → 验证 FTS 可检索。
   **⚠️ 备份必须在改 `SCHEMA_VERSION` 之前** —— HMR 会把新代码立刻装进运行中的插件
   并自动跑迁移（2026-11-14 实踩）。
   **删表必须在迁移条目里带 `drops: true`**，否则不 VACUUM，体积一分不省。

8. **批量数据脚本不能按 `kind` 一刀切。**
   必须区分「迁移遗留的旧数据」与「用户刚手工新建的条目」（2026-11-13 误伤过刚建的
   两条）。更保守：只处理 `source` 非空、或 `created` 早于迁移时刻的条目。

9. **`policy.md` 是用户数据：改它之前先确认「这次改动是谁要的」。**
   `POLICY_TEMPLATE`（代码里的模板）= 我们的；`policy.md`（运行时文件）= **用户的**。
   **用户明确要求** → 可改，改完告诉用户改了哪几行；**我自己觉得该改** → 不动。
   改前先查 `state.json` 的 `policySyncVersion`；**绝不**为「让老用户也收到」写自动追加；
   模板**不能**夹带本机偏好；想要的行为变更**优先写进 `usageLines`**。
   > 完整推导（`ensureLayout` / `syncPolicyOnce` 覆盖时机）→
   > [`docs/维护手册.md`](docs/维护手册.md) §2.5

10. **交接文件（`.dsh-handoff/`）由用户本人决定，不要主动生成或改写。**
      只在用户明确要求时写；「会话快满了」是用户的判断，不是我的行动信号。
      收尾该给的是**对话里的一句结论**，不是替他建文件。

11. **发现文件不见 / 状态与预期不符时，先问「是不是你删的」，别急着修。**
      先确认是否用户主动操作，再判断是不是自己的错；不擅自「恢复」他删的东西
      （那是覆盖他的决定，比丢文件更糟）；从回收站/备份捞文件前先问一句。
      判据：`git status` 能看出来的改动多半是用户做的。

12. **不要主动提醒「该发新版了」—— 发版节奏由用户决定。**
      改完只报告「改了什么、验证到什么程度」，**不要**附「要发版吗」这类推动性提问；
      版本号只在用户明确要求时升。被问「还有什么没做」时如实列事实，不加催办语气。

13. **记忆尽量不放系统盘。** D 盘优先，只有系统盘时落
    `%USERPROFILE%\Documents\dsh-fatfishdream-memory`。

14. **记忆根目录必须留在工作区之外 —— 这是安全边界，不是疏忽。**
      **已实测生效**：`workspace-write` 下写 `D:\dsh-fatfishdream-memory\*` 返回
      `[sandbox: file access denied]`。不要把它「优化」进工作区（那是拆掉防线），
      也别因为「改 policy.md 要提权很麻烦」就建议搬目录 —— 那个摩擦是故意的。
      这条与硬约束 5 是一对：**5 是「不许」，沙箱是「不能」**，两道防线互相兜底。

15. **影响「记流水」的缺陷一律按严重问题对待，不按体验问题降级。**
    **判据**：先问「它会不会让某条该进库的记忆没进库？」会 → 按**数据丢失**对待。
    **只定归类标准，不涉及怎么修**（三种修法全部失败，不再新增判据）。
    反向也成立：不影响写入的缺陷别拿这条拔高优先级。
    > 为什么与实例 → [`docs/维护手册.md`](docs/维护手册.md) §2.5

16. **插件改名后必须重新装载**，不是改文件就行：
    `dsh plugin --profile <名> remove <包名>` + `add <路径>`，两条都要跑。
    装载后 `entryId` 仍是 `include:dsh-memory`（来自 patchId），但 `moduleName`
    已是新包名 —— 看到 entryId 没变是正常的。

17. **改名称类需求先分类「插件身份 vs 数据目录」。**
    跟着产品名走的：包名、`source.kind`、显示名、README 标题。
    **刻意不改**的：HTTP 路径 `/api/dsh-memory/*`、slot id、日志前缀、effect 标签。

18. **GUI 文字有两个来源，要一起改**：`locale/*.json` 的 `meta.title`
    → 插件列表/详情页；`client.js` 里 slot 注册的 `label` → 侧边栏菜单/面板标题。
    **不要硬编码真实值**：目录名用 `overview().dirName`，主题色用 `Theme.listTokens`。

19. **包内要分发的文档，不能放在被 `.gitignore` 或 `package.json files`
    排除的目录下** —— 会 git 不上传、npm 不打包，README 里的链接永久断链。
    改完跑 `_dbpreview/verify-doc-links.mjs` 核对。

20. **工作区行尾必须是 LF：`core.autocrlf=false` 且 `core.eol=lf`（两个都要设）。**
    守卫 [`_dbpreview/verify-eol.mjs`](_dbpreview/verify-eol.mjs) 在 `SCRIPTS` **第 1 位**。
    **捞回文件后先跑它。**
    > 只设一个为什么不够、CRLF 下实测 `FAIL=12` 全是假红 → [`docs/维护手册.md`](docs/维护手册.md) §2.5

21. **新增 / 修改的行号引用必须带符号锚点，不许只写裸 `L####`。**
    **为什么**：2026-12-12 实测把地图里 **7 个真实错误**注入回去，
    当时 **5 个校验器全部 exit=0，一个都没抓到**。那些错误在地图里存活过、没人发现 ——
    因为「只写行号」的引用**让校验器无法判断这个数字该指向什么**，
    它只能退化成「该行非空」，指到注释也算通过。
    **写法**（任选一种，都要求同一行里有符号名）：
    `` `符号`（L####） `` / `L####  类型:符号名`（`fn` / `decl` / `call` / `lit`）
    **新增引用一律带锚点**；存量裸数字**只许降不许升**（基线门禁在
    [`_dbpreview/verify-anchor-pairs.mjs`](_dbpreview/verify-anchor-pairs.mjs)，基线 **31**，2026-12-12 实测值）。
    **豁免**：`DECISIONS.md` / `CHANGELOG.md` / `TODO.md`、项目地图 §0 修订日志、
    以及 `维护手册.md` §4.9「盲区案例区」—— 历史记录的行号**就该是当时的值**，
    改成今天的值会让记录失真（§4.9 那 100 多处全是「当年的行号长什么样」的证据）。
    > ⚠️ `维护手册.md` 的「活引用」（如「实测定义在 L####」）**不在任何校验器覆盖内**，
    > 源码变动后需**人工复核** —— 2026-12-12 开子代理全量核过一次，修了 4 处过期。
    > 判据细节、四种之前全盲的写法、明确不判的边界 →
    > [`docs/维护手册.md`](docs/维护手册.md) §4.9

## 标记擦除器与标记通道

正文里的 `mem-log` 标记在界面上是**被 DOM 擦掉的**（不是渲染器隐藏）；**看到标记 ≠ 记忆没写进去**（插件读事件原文，与显示层解耦）。改 `client.js` 擦除器前必读 [`docs/维护手册.md`](docs/维护手册.md) §1。

标记语法与纪律（参数顺序 `topic`→`summary`→`keywords`、三条禁令、收尾 `-->` 单独一行、topic 14 类、**5 个捕获组**、只认 `mem-log`）见 [`docs/维护手册.md`](docs/维护手册.md) §2。改标记正则前先跑 `_dbpreview/test-marker-forms.mjs`。

## 派生脚本 `log.ps1` 的三条硬前提

`log.ps1` 由插件在**每个工作区**生成、是写记忆的**主通道**。它跑不起来 = 该工作区一条流水都写不进（硬约束 15）。

1. **必须是 UTF-8 带 BOM。** Windows PowerShell 5.1 对无 BOM 的 `.ps1` 按 ANSI 解码，中文注释直接 `ParserError`。别用「无 BOM 另存」修它。
2. **请求体必须发 UTF-8 字节**（`[System.Text.Encoding]::UTF8.GetBytes(...)`）。5.1 传字符串 body 会按 ANSI 编码，中文全变 `?`，中文 topic 还会被 400 拒收。
3. **文件的完整性级别（IL）必须抬到 Medium。** DSH 沙箱给工作区目录打 `Low` 标签，其下新文件继承 `Low(I)`；**PS 5.1 在 `RemoteSigned` 下拒绝执行 Low IL 的任何未签名脚本**（PS 7 不检查 —— 这就是「本机能跑、测试机不能跑」的真相）。插件在 `ensureWorkspaceScripts()` 的**两条分支**都调 `promoteIntegrityLevel()`；重建会回落 Low，所以不能只在新建时抬。

判据：报 `not digitally signed` 时先看 `icacls <文件>` 的 `Mandatory Label`，**不要**去改执行策略。
细节与实测矩阵见 [`docs/踩坑清单.md`](docs/踩坑清单.md) / [`docs/踩坑详录.md`](docs/踩坑详录.md)。

## 已知行为与坑

升级 DSH 后先看日志的 `health-check-verdict`：开头是「通过：N 项全部就位」还是
「发现 N 项异常」—— **只看措辞，别看项数**（项数会随自检项增减）。

43 条「不报错」类坑的**完整清单**见 [`docs/踩坑清单.md`](docs/踩坑清单.md)（判据一句）/
[`docs/踩坑详录.md`](docs/踩坑详录.md)（完整案例），两份同序、标题一字不差；
其余坑（中文检索 / contentless FTS / junction / 依赖面 / 日志路径）见
[`docs/维护手册.md`](docs/维护手册.md) §3。

## 项目结构

`dsh-fatfishdream-memory/`（插件本体：index.js / client.js / db-*.mjs / cordis.patch.yml / locale）、`docs/`（地图·维护手册·踩坑清单·详录·决策·TESTING·TODO·审查判据·整理规范）、`_dbpreview/`（回归与校验脚本，**清单只以 `run-all.mjs` 的 `SCRIPTS` 为准**）、`docs-dsh-api/`、`types/`、`_archive/`、`back/`（备份不进 git）、`fatfishpic/`（私人照片，不许删）、`.dsh-handoff/`（交接单，只在用户要求时写）、`.dsh-fatfishdream-memory/`（生成的 log.ps1）。

## 记忆位置

工作记忆在 `D:\dsh-fatfishdream-memory\memory.db`；`policy.md` 是行为规则（每轮注入，
不进数据库）；`logs/YYYY-MM-DD.log` 是诊断日志（不是记忆）。

**写记忆**：在工作区根目录执行 `& .\.dsh-fatfishdream-memory\log.ps1 "一句话结论"`。
脚本首次对话时自动生成，`cwd` / `sessionId` 固化在内；**判据是「sha256 与模板不一致
就重写」**，不是「存在就跳过」。删了会重建。

**绝不要用 `write` / `edit` / pwsh 直碰 `memory.db`** —— 会损坏数据库。

> 本节只讲「**怎么**写」，不讲「什么时候必须写」—— 后者是**每轮注入**
> （`usageLines`）的职责。本文件会话启动时读一次，对「每轮」没有约束力。
> `WRITE_FAIL_NUDGE_ENABLED = false`（`steer` 会让本轮多跑一步，表现为「打嗝」约 8 秒），
> **运行时提醒没了，只靠 1.4.0 的补记兜底**。

## 怎么改这个项目

**动手前先读 [`docs/项目地图.md`](docs/项目地图.md)，完整流程见 [`docs/维护手册.md`](docs/维护手册.md) §4。** 要点：定位→备份 `back/`→改→`node --check`→`run-all`（清单见 [`docs/TESTING.md`](docs/TESTING.md)）→重载看日志→改 `index.js` 按符号名重算地图行号→同步文档。**改注入比改文档更重要**（文档错了没人看，注入错了每轮都错）。

## 卡住的时候：先找现成的，别自己推（2026-11-17 用户定）

用户原话：**「需要什么先从 github 上拿现成的案例参考。」** 顺序：① 本机已装插件（`$env:DSH_PROFILE_DIR/node_modules/`）→ ② `cordis_inspect_query`（查 DSH 契约）→ ③ GitHub / 插件市场 → ④ 联网。说「我要自己写一个 X」前，先答「本机 / GitHub 有没有 X」，答不上就是没查。⚠️ **抄不等于照单全收**：别人的代码有自己的版本约束，抄完在本机验一遍。

## 文档与记忆的边界

每轮要用、删了不失传 → 记忆（`rules`/`profile`，GUI 维护）；偶尔要查但要完整 → `docs/` 与 `AGENTS.md`；只是过程记录 → 流水。⚠️ **跨会话必须一直生效的行为要求，至少要在 `AGENTS.md` 留一份**（`rules` 用户会删，实测 84→7）。

> **关于「下一个会话的我」**：会话结束后的我不会记得任何事，**「记得」只有一种实现：写下来，没写下的等于没发生过**。收尾前自问「下一个会话的我会在什么情况下需要这条信息」——每轮用→写记忆；改这部分代码才用→写文档；只是过程→写流水。完整讨论见 [`docs/维护手册.md`](docs/维护手册.md) §5。
