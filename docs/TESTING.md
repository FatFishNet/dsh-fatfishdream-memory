# 怎么验证

改动后按这个清单走一遍。标 ⚠️ 的是**必须重启 DSH** 才能可靠验证的项。

## 0. 全量回归（一条命令跑完所有脚本）

> **不写死脚本数** —— 它随时会变。跑完看最后一行 `TOTAL=N`，那就是当时的真实数量。
> 唯一真相是 `run-all.mjs` 的 `SCRIPTS` 数组。
> **完整脚本索引（每个脚本的「种类 + 首行说明」）见 [`TESTING-INDEX.md`](TESTING-INDEX.md)** ——
> 它由 `_dbpreview/scripts-list.mjs` 从 `SCRIPTS` 自动生成，`run-all` 会检查它是否过期（生成物只能由生成器产出）。

改完代码先跑这个，全绿再往下走。

> **流水为空时会跳过部分数据相关断言**（`selfcheck-paging` 整个脚本跳过、
> `selfcheck-full` 的 D 段、`selfcheck-ts-sort` 的真实库段）。这是预期状态 ——
> 用户随时可能清空 logs，测试不该依赖用户数据；分页 / cap 逻辑改由
> `selfcheck-cap.mjs` 自建 150 条种子覆盖，检索隔离由
> `selfcheck-isolation.mjs` 自建 3 个项目种子覆盖。

> ### 📌 1.4.0 新增的两个脚本（2026-11-21）
>
> | 脚本 | 断言 | 守什么 |
> |---|---|---|
> | `selfcheck-backfill-hidden-bugs` | 126 | 补记链七处隐性缺陷的回归信号：`logRouteHits` 清理位置、POST 超时、失败可重试、`retryable` 被读、显式 `scope`、**可重试失败真的重试（2026-12-14 B1：源码级 + 行为级 + 5 变异全红）** |
> | `selfcheck-log-heartbeat-in-text` | 21 | 收尾语混进流水正文时**留痕**（只记录不拦截）。⚠️ 含一条反直觉断言：现场样本的 `hits` 必须 **=0**（正文写的是无感叹号的版本），那个 0 是正确行为 |
>
> 两者都从源码抽函数体执行，都带反向自证。
>
> ### 📌 2026-12-13 批新增的六个脚本（断言数 2026-12-14 实跑重填，抄自各自汇总行）
>
> | 脚本 | 断言 | 守什么 |
> |---|---|---|
> | `selfcheck-script-integrity` | 61 | `log.ps1` 的完整性级别（IL）必须被抬到 Medium：`parseIntegrityOutput` 双判据解析（合成样本，不碰 icacls）+ 故障注入（解析函数变异必须红；临时目录副本，不碰仓库文件） |
> | `selfcheck-e2e-integrity` | 16 | 真跑 `ensureWorkspaceScripts()` 的端到端 IL 链路：真读已是 Medium → 跳过不重复抬；故障注入自证：摘掉抬升后文件必须回落 Low |
> | `selfcheck-root-drive-filter` | 8 | 非系统盘候选必须排除「0 字节可用的只读盘（光驱）」（2026-12-13 修）；自证：删掉 `free>0` 过滤后光驱必须重新出现 |
> | `verify-hard-constraints` | 9 | 硬约束 #1–#5 的**程序化静态校验**（不注册工具 / `parseJson` / 不得直写 `memory.db` 等，扫 4 文件） |
> | `faultinject-hard-constraints` | 16 | 逐条证明上面五条判据**真的会红**（注入违规 → 校验器 exit=1 → 变红的确实是那一条） |
> | `scripts-list` | — | 脚本索引生成器 / 新鲜度检查：`TESTING-INDEX.md` 必须与 `run-all.mjs` 的 `SCRIPTS` 一致（数量以 `SCRIPTS` 为准，不在这里写死；它不打印断言计数） |
>
> **本文件不是脚本总表** —— 完整清单只有一处真相：`_dbpreview/run-all.mjs` 的 `SCRIPTS` 数组。
> 下面按「改了什么 → 验证哪一步」组织，新脚本在相关章节里提，不逐条登记。

```powershell
# 有全局 node 就直接用；没有时用 DSH 自带的运行时（路径模板如下，按你的安装位置替换）。
$node = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
$env:DSH_BASE = 'http://127.0.0.1:<当前端口>'   # 端口每重启都变，见 §6 注

# 跑全部（脚本清单只在 run-all.mjs 里维护一份，别在这儿手抄）
& $node _dbpreview\run-all.mjs

# 加 --verbose 看每个脚本的 exit
& $node _dbpreview\run-all.mjs --verbose

# 只跑指定的几个（调试用）
& $node _dbpreview\run-all.mjs --only verify-functions,selfcheck-scope-rename
```

### ⚠️ 受限权限下这一点必须知道（2026-11-15）

**症状**：`workspace-write` / `read-only` 权限下跑 `run-all.mjs`，
曾报出 **`TOTAL=32 FAIL=32`，每个都是 `exit=-1`** —— 而同一时刻用 pwsh
`foreach` 循环跑，基线是 **32/32 全绿**。（32 是当时的脚本数；11-29 已是 88 ——
这条记的是**现象与判据**，不是当前清单，**别拿它当现状**。）

**根因**：整个脚本没有真的跑起来。受限沙箱**不允许程序开命名管道**，
而 `spawnSync(..., { encoding:'utf8' })` 默认 `stdio: 'pipe'` → 每个子进程
都拿回 `EPERM`、`status = null`。旧代码写的是 `const code = r.status ?? -1`，
于是「一个都没跑起来」被算成「32 个全部失败」。

**这是假红，不是插件坏了。** 判据很好记：

| 你看到 | 含义 |
|---|---|
| 全部脚本都是 `exit=-1` 且 `note` 空白 | 管道被拒，**环境问题**，不是代码问题 |
| 少数几个 `FAIL`，附带了脚本自己的输出 | 真的失败 |

**现在已修**：`run-all.mjs` 走 `_dbpreview/lib-spawn-capture.mjs` —— 先试管道，
被拒就退回**临时文件捕获**。受限模式下会自动降级，正常输出 `TOTAL=N FAIL=0`
（⚠️ **`N` 一律以当场输出为准，本文件不写死它** —— 这行曾写「TOTAL=84」，
2026-11-29 实际是 88。脚本数会随新增而变化，唯一真相是 `run-all.mjs` 的 `SCRIPTS`）。
输出里若出现 `（输出经临时文件捕获：… 属正常降级）`，说明走的正是这条降级路径。

**⚠️ 别再用 `r.status ?? -1` 把「没启动」归进失败计数。** 同理，
任何自写脚本捕获子进程输出都应 import 这个 helper，不要自己 `spawnSync` 带 `encoding`。

**另一种假绿，方向相反，一并记着**：`ERROR`（压根没跑起来）**不计入 `FAIL=`**，
但整体 exit 会 ≠0。这样变异测试才能把「runner 自己崩了」判成 ERROR 而不是
「测试抓到了 bug」。**看到 `FAIL=0` 但 exit≠0，就是有脚本没跑起来，本轮结果无效。**

> **⚠️ 2026-11-15 起不再手抄脚本清单。**
> 以前文档里有一份、pwsh 里有一份，加脚本时漏改过好几次
> （`selfcheck-collapse-guard` / `selfcheck-pure-utils` 都差点漏）。
> 现在唯一真相是 `run-all.mjs` 的 `SCRIPTS` 数组。
> **新增脚本只改那一处**，文档与命令自动跟上。

> ## ⚠️ 下面这张表的「断言数」列**会漂**，别当判据
>
> **2026-11-20 08:05 已逐脚本真跑重填**（数字取自每个脚本自己最后那行汇总，没猜）。
> 重填命令：`node _dbpreview/<脚本>.mjs` 跑一遍，抄它打的 `N 通过 / M 失败` 或 `PASS=N`。
>
> ⚠️ `selfcheck-logps1-output` 当时没抄到数字：它在 `workspace-write` 沙箱下
> 起不了子进程（`stdio: 'pipe'` → `spawn EPERM`），整脚本在跑断言前就崩，
> **不是它的断言坏了**。当天已按 `selfcheck-concurrency-multiproc` 的现成写法修好
> （`stdio: 'ignore'` + 端口走临时文件），实测 **19 通过 / 0 失败**，已补进本表。
>
> 历史上抽查 12 个里 9 个对不上，当时的偏差记在这里留证：
>
> | 脚本 | 表里写 | 实测 |
> |---|---|---|
> | `selfcheck-marker-hardened` | 32 | **37** |
> | `selfcheck-scrubber-loop` | 23 | **20** |
> | `selfcheck-topic-clean` | 37 | **47** |
> | `selfcheck-injection-wording` | 25 | **29** |
> | `verify-injection-consistency` | 69 | **86** |
> | `verify-functions` 死代码扫描 | 124 | **153** |
>
> **判据不应该是「数字等于表里写的」**，而是「**脚本 exit 0**」。
> 要让数字准确，正确做法是跑一遍再填 —— 但下次改脚本它又漂了。
>
> **所以**：本表的作用是「让你知道这个脚本大概查什么、量级多大」，
> **不是**声称某个精确数字。真要精确值：`node _dbpreview/<脚本>.mjs` 自己看最后一行。
>
> （同一类病在 `docs/项目地图.md` §3.1 的裸数字表也记过一次：
> **校验脚本也有看不见的地方，而且它不会告诉你。**）

| 脚本 | 断言数 | 查什么 |
|---|---|---|
| `verify-functions` | 108 通过 + 216 个符号死代码扫描 | 两段：**A** 地图里每个「行号 → 函数名」是否对上（现算锚点，不平移旧行号）；**C 死代码检测** 自动扫描缩进 ≤2 格的 `function` 声明与 `const` 箭头函数，统计「除定义行、除注释行」外的引用次数，为 0 即死代码（2026-11-15 加，当场查出 10 个，其中 `reportBudget` 已造成预算告警静默失效）。<br>**2026-11-29 补箭头函数盲区**：① 新增识别**单参数无括号**形态 `const x = a =>`（此前漏，实测源码中 0 处 = 潜伏盲区）；② 识别到 `const x = (` 但同行没有 `) =>` 时（参数跨行），**不再假装能判断**，而是打印「⚠️ 有 N 处函数定义无法判断作用域」并让脚本**变红**（跳过的必须算失败）；③ 修正原免责声明 —— 旧版写「只检查 `function` 声明，`const x = () => {}` 不在范围内」，而 `discoverFunctions` 从 `670859b` 起就收箭头函数了，**那句话是错的**。真正的剩余盲区是「箭头函数体内的自递归判不了」。 |
| **`selfcheck-arrow-detection`** | **17** | **箭头函数检测的回归**（2026-11-29 新增）。守 `verify-functions` 在 11-29 补的两条分支：② 单参数无括号 `const x = a =>` 必须被识别；③ 参数跨行必须**显式报出且 exit≠0**。<br>**设计特点：不在真实源码里造变异** —— 把 4 个源文件复制进临时目录再注入，从根上消除「变异中途被 kill → 留下被改坏的源码 + `.mutbak`」的风险（`踩坑清单` 记过的那次，情绪降权被静默写坏而 `node --check` 照样通过）。<br>含**反向守卫**：死代码必须红，接回调用点必须**回绿** —— 只测前半段的话，一个恒红检测器也能通过 |
| **`faultinject-arrow-detection`** | **8** | 上面那个的故障注入（2026-11-29）。改坏 `verify-functions.mjs` 四处（去掉形态②识别 / unable 不计入失败 / 形态① 正则退回 / 死代码判据恒假），每处都必须让 `selfcheck-arrow-detection` 变红；另有一处**改 selfcheck 自己**（去掉调用点），确认那条反向守卫不是假的。跑完 sha256 逐字节还原，再跑一次确认回绿。<br>⚠️ 它改真实 `verify-functions.mjs`，**跑时别并行改代码** |

| `verify-map` | 170 处引用（2026-12-30 实测，以脚本输出为准，会漂） | 地图 `L####` 是否越界/落空（**只判非空行，漂移不报**）。⚠️ 它**看不见 §3.1 的裸数字表**与 §5 的裸数字表，那两张由 `verify-symbol-lines` / `verify-map-forms` 守 |
| `verify-map-content` | 35（34 个锚点现算） | **地图准绳**：每处「`符号`（L####）」那一行必须含该符号；锚点由源码现算 |
| **`verify-map-forms`** | **228**（PASS=228 / FAIL=0 / 跳过=6 / 无法核对=0；2026-12-30 实测） | **2026-11-17 新增，补齐既有三脚本的盲区**。覆盖另外 **10 种**行号形态：A 表格列 / B 行首 / C 裸数字表 / D 正文内联 / F `符号` 声明 L#### / G 行首号在前 / **H §11 路由表** / I `符号(参数)` \| 裸数字（§5） / **J §3.3 带锚点行** / E 加粗行号。判据按符号类型分派：**普通符号** → 源码里找 `function`/`const` 定义行；**事件名**（含 `/`，如 `tools/result`）→ 找 `safeOn('事件名'` 注册行；**对象方法调用**（如 `ctx.effect`）→ 多文件全部命中里任一匹配即算对；**路由** → 找 `path: '<路径>'`。符号定位不到时**不判红**（只计入「无法核对」，避免描述性文字制造噪音），但**路由条数不一致判红**。⚠️ 还特意排除「字节预算表」（`\| `factsBytes` \| 8000 \|` 里的 8000 是字节不是行号）。<br>**形态 J 专守地图 §3.3「`apply` 内部」代码块**（2026-11-17 加）：那里原来写「裸 `L####` + 中文描述」，**三个脚本全都不看它** —— 实测 13 处里 **10 处指向无关代码**。现在改成 `L####  类型:锚点  描述`，按 `fn:` / `decl:` / `call:` / `lit:` 四种**声明形态**精确核对（不是「该行包含某词」—— 实测 `dbStore` 在 62 行出现，那种判据等于没有）。<br>**另有盲区计数护栏**：§3.3 里「形如 `L####` 但没带锚点」的行数**上限为 0**，超了直接红 —— 这样「下次有人写回老格式」不会静默落进「跳过」。 |
| **`faultinject-form-j`** | **17** | **形态 J 的故障注入**（2026-11-17 新增）。它篡改**文档**（`docs/项目地图.md`）而不是源码 —— 因为形态 J 真正守的就是文档。覆盖：① 行号 +1/-1/+500 ② 锚点改成不存在的符号 ③ 锚点类型换错 ④ 删掉锚点退回裸中文描述（护栏）。**每种都必须 exit 1**；末尾按 sha256 逐字节还原，并再跑一次确认变绿。<br>⚠️ 它临时改写地图，**跑时别并行改文档**。<br>**已知取舍**：`lit:` 只保证「该行出现这串字面量」，不保证「这是定义行」—— 所以它**只该用于事件名**（带引号，普通行不会碰巧出现）。用它守普通符号名会偏弱，那就该用 `fn:`/`decl:`/`call:`。 |
| `chk-map-lines` | 193 处（2026-12-30 实测，以脚本输出为准） | 逐条打印每处 `L####` 的真实内容，人工核对「该行是不是说的那个函数」 |
| **`verify-agents-size`** | **3**（+4 项自证） | **`AGENTS.md` 的体积预算**（2026-11-26 新增）。双阈值：24000 警戒 / 30000 硬失败；系统实读上限 65141。**2026-11-26 之前它长到 65470，尾部 330 字节被静默截断而无人发现** —— 这就是它存在的理由。`--self-test` 四项故障注入 |
| `selfcheck-full` | 41 | 存储与注入总检（含 `schema v6`、`archive` 表与 FTS 一致性、**entries 已删 / confidence 已归一化 / search 不含 emotion**；流水为空时跳过中文检索段） |
| `selfcheck-cap` | 13 | cap 分页逻辑（**自建 150 条种子**，不依赖真实流水） |
| `selfcheck-isolation` | 18 | 检索按项目隔离（**自建 3 个项目种子**）；含 4 项「emotion 不在检索池」断言 |
| `selfcheck-paging` | 15 | 流水页分页（**需 `DSH_BASE`**；流水 <130 条时整脚本跳过）。**2026-11-15 修**：原来断言「最多的项目 total === 100」，等于要求库里必有项目超过 100 条 —— 数据掉下来就红。现在先查真实条数再断言 `total === min(真实, 100)`，与数据量解耦 |
| `selfcheck-marker-hardened` | 37（正则 + 源码级 + 按轮计数） | 标记正则行首锚点；**D 段断言解析失败必须记账**（`markerMatched`/`markerWritten`/`marker-unmatched`/`marker-dropped`/`empty-body`）；**E 段**区分「写错标记」与「只是提到标记」；**F 段**写入失败提醒；**G 段** `writeFailStreak` 按轮计数（不是按条） |
| `selfcheck-dom-strip` | 64 | 界面擦除正则（含「别吃掉说明文字」）。**2026-11-28 补 10 条**：标记正文含反引号时必须擦净、其后正文必须保留、`skipPartial:true` 快擦路径对照、`COMPLETE_MARKER_HINT` 闸门三条 —— 旧代码下其中 4 条变红（原来这两个数字 22/17 也早就和实测不符）。**2026-12-14 补 6 条（C1/E1 批 4）**：新惰性体等价锚点 5 条（正文嵌行首 `<!-- 讲解 -->` 不漏擦、行首 `<!--` 无箭头不阻断、缩进起点、2580 字符上界内、未闭合+完整连写的已知边界）+ `MEM_PARTIAL_RE` 源码一致性第三条。**2026-12-27 A14/C16 适配（54 → 59）**：同步新正则/顺序/闸门并更新缩进、旧 kind、`-->` 后尾段用例。**2026-12-29 R15（59 → 64）**：同步客户端与服务端同构的完整区间、CRLF、流式参数名前缀与单行紧凑不擦用例 |
| `selfcheck-eraser-backtrack` | 8 | **`MEM_STRIP_RE` 的 O(n²) 回溯阈值守卫**（2026-12-14 C1 批 4）。旧惰性体在「未闭合起点 × 长正文」下 20000 行实测 125-1004ms；新惰性体（遇下一个起点终止 + 5000 上界）实测 <2.5ms。阈值 50ms 给足余量；脚本内行为锚点防「为过阈值改坏语义」。从 client.js 源码抽真跑，换回旧形态必红（变异 M1 已验证） |
| `selfcheck-scrubber-loop` | **20** | **擦除器调度（第五代：静止窗口 + 第六代：完整标记同步快擦）**：连续变化只在安静后扫一次、一直不安静时有兜底上限、无变化不扫；**段 5 守第六代**（`hasCompleteMarker` 判据、`fastStrip` 只擦完整标记、接线在 `addedNodes`、未闭合仍走延迟、`characterData` 不抢跑、异常退回 `schedule`），共 10 条 |
| `selfcheck-ts-sort` | 10（+真实库段） | 流水排序（锁定「三种按时间排的写法全错」；真实库段在空库时跳过） |
| `selfcheck-migrate-order` | 9 | 迁移时全局按时间排序 |
| `selfcheck-migrate-db` | 11 | 迁移时用 VACUUM INTO 复制主库（含「文本复制会损坏库」反证） |
| `selfcheck-copytree-empty` | 14 | 空目录迁移不产生空壳 |
| `selfcheck-topic-clean` | 47 | topic 不被 `-->` 污染（含白名单） |
| `selfcheck-injection-wording` | 30 | 注入文案无自相矛盾 |
| `verify-injection-consistency` | 87 | 注入里「写禁读通」表述一致（含 `archive?scope=` 入口、**情绪不在检索里**两句必须存在）；2026-11-16 起守「每轮必记」且**反向断言不得出现任何判据措辞**；**段 10 守 `POLICY_TEMPLATE` 不夹带本机个人偏好**（模板不含「大肥鱼」、不含任何默认收尾语行 —— 用户私人收尾语曾被同步进模板） |
| `selfcheck-emotion-guard` | 19 | 情绪录入的形态闸门（不误吞提示词） |
| `selfcheck-emotion-lexicon` | 27 | **情绪词典复合词闸门**：麻烦≠烦 / 积累≠累 / 无语义≠无语，且不误伤「好烦」「累死了」 |
| **`selfcheck-emotion-limiter`** | **10** | **后置限定词降权**（「成功了一半」不得判 strong）。不复刻逻辑 —— 从源码抽出 `analyzeEmotion` 函数体 + 注入闭包依赖，用 `new Function` **直接执行真实代码** |
| `selfcheck-entry-by-id` | 13 | **按 id 取单条全文**（`/entry?id=&table=`）：正文一致、缺参数 400、未知表 400、不存在 404；旧 `/entry/<id>` 仍 401 |
| `selfcheck-heartbeat-delete` | **27** | **收尾语删除的安全网 + FTS 删除参数纪律**（待办 E/N，2026-11-28）。E：①「没传 `text`」不再被当成「清除」（空 body / 漏传会让整句收尾语消失，方法白名单挡不住 POST 空 body）②删除前**备份整份** policy.md（原先零备份，而这项目没有任何地方存它的内容）。N：`removeFts` 的 `row = null` 默认值已移除（contentless FTS 传空值 = 删不掉，且会抛 `database disk image is malformed` 这种误导性错名） |
| **`selfcheck-migrate-root`** | **55** | **唯一真正执行 `migrateRoot` 的脚本**（待办 C / B2，2026-11-28 新增；2026-12-27 补 B2 哨兵重试）。现有 4 个迁移脚本全是源码文本断言或把 `backupDbFile` / `copyTree` 抄一份单测，**这个最危险的写函数此前零行为覆盖**。①成功路径：库/policy/state/logs 都到新根、新库能独立打开、指针已指向新根、哨兵已删；②**源目录逐字节校验**：原有文件 sha256 全等且一个不少（只允许新增 sqlite 旁路 `-wal`/`-shm` —— 第一次跑就抓到这一点，是 SQLite 只读打开时自己生成的）；③失败路径（用非 SQLite 文件冒充库 → VACUUM 必抛）：源完好、**目标留残骸 + 哨兵**（内容标识当前源 root 并带 startedAt）；④`sourceRoot` 必须是 `try` 之前的快照（失败可能发生在 `setRoot()` 之后，catch 里现读会指向新根）；⑤B2 幂等重试：修好源库（`openMemoryDb`）后对**同一目标**再次 `migrateRoot` 必须成功、半成品被覆盖、哨兵已删、源仍逐字节完好、新库种子数据在；任意非空无哨兵 / 哨兵指向别的源 / 哨兵损坏仍被拒且不碰用户文件；⑥源码级：`migrateRoot` 体内唯一删除是对哨兵的单文件 `unlink`（包在 try/catch 里），禁止 `rm`/`rmSync`/`rmdir`/递归删除；哨兵写入在 `awaitEnhancementWrites()` 之后、复制根级文件之前（B5 时序）。<br>⚠️ 两条**反向断言别改成绿**：目标失败后不被清理是**刻意取舍**（见 `migrateRoot` docstring）；若将来实现改成「失败清理」，回来先读 docstring。 |
| **`faultinject-migrate-sentinel`** | **51** | 配套故障注入（2026-12-27，B2 哨兵）：M1 删除哨兵放行 / M2 只放行「只含哨兵」的目录 / M3 不校验 source / M4 成功后不删哨兵 / M5 改递归 `rm` / M6 不写哨兵 / M7 哨兵写入挪到 `awaitEnhancementWrites()` 之前 / M8 去掉 unlink 外 try/catch；每个都必须让 `selfcheck-migrate-root` 变红且指定对照组仍绿（证明没误伤），跑完按 sha256 还原 `index.js`。⚠️ 改真实源码，不可与其它脚本并行跑 |
| **`selfcheck-db-rebind-close`** | **26** | **`close()` 的返回值到底有没有人读**（待办 X，2026-11-28 新增）。`dbStore.close()` **不抛错**、把失败包成 `{ok:false, error}` 返回（体内 0 处 `throw`），所以 `rebindDbStore` 里原来那个 `catch` 是**恒假分支**：日志里永远不会有 `db-rebind-close-FAILED`，而真正的失败信号（旧句柄没关掉 → 旧目录删不掉）彻底消失，GUI 照样收到 `dbRebound: true`。**两层缺一不可**：①纯函数级 —— `classifyCloseResult` 六种分类（`close-failed` / `checkpoint-failed` / `already-closed` / `clean` / `no-store` / `threw`）+ 三条反向（`no-store` 不得走失败分支、抛错不得与 `close-failed` 重复报、**close 状态不许污染 `dbOk`**）；②接线级 —— 真的接住返回值、真的调 `classifyCloseResult`、`stage` 真的被 `diag` 出去、`initDbStore()` 必须在分类之前、`catch` 保留。⚠️ **只测纯函数的话，把调用删掉本脚本照样绿** —— 第 ③ 段专守接线。变异 6 个全 KILLED（含 M1 完整退回旧实现）。 |
| `verify-anchor-pairs` | **PASS=98**（2026-12-30 实测；形态 K 锚点 80 处；未加固裸数字 12 处 / 基线 31） | **形态 K：散文里的「`符号`（L####）」**（2026-12-12 新增，方案 A 第 2 层）。**为什么必须新增**：把地图里 **7 个真实错误**注入回去，当时 5 个校验器（`verify-map` / `-content` / `-forms` / `-symbol-lines` / `-l-ranges`）**全部 exit=0，一个都没抓到**。覆盖五种之前全盲的写法：① 区间**上界**（花括号配平算函数体终点）② **裸符号**无反引号紧贴行号（`MEM_MARKER_RE（L5167`）③ 符号与行号之间**夹中文**（`` `logScope` 状态（L795） ``）④ `文件.js` **L1 / L2 / L3** 并列与 `文件.mjs:起-止` ⑤ **`\`符号\` 类型词 L####`**（行号不带括号，如 `\`dbPath\` 声明 L4408、…`，K6b）。**带基线门禁**：未加固裸数字只许降不许升（基线 31，从 97→80→71（扣形态J前）→34（扣形态J/A/G后）→31（批次①锚定3处后）多次收紧）。⚠️ **裸数字计数会扣除「形态 J/A/C/G 已覆盖」的行** —— 否则按硬约束 21 加一条形态 J 反而会让计数上涨、惩罚正确写法（2026-12-12 修这个 bug）。⚠️ **明确不判的**：纯裸数字（无符号名，如 `（L5992）`）、纯中文描述 + 行号（`轮次提醒（L7038）`）、**指向调用点**的引用（`\`符号\` L####` 只适用定义行；调用点会被误判红，如 `延迟调度 L4612`）—— 已在校验器里如实记录边界；`DECISIONS.md` / `CHANGELOG.md` / `TODO.md` **豁免**。⚠️ §0 修订日志区**动态计算**区间后豁免（写死上界会让新增的历史记录不再豁免，2026-12-12 我自己加 v28 记录时踩到） |
| `faultinject-anchor-pairs` | **24** | 配套故障注入（2026-12-12）：把 **7 个真实错误**逐个注回地图，每个都必须让上面变红 + 一条反向（内容未变时仍绿，防「恒红」造成的假通过）+ 还原校验。⚠️ **两个坑已固化在脚本里**：① 注入必须用 `split().join()`（`replaceAll`），`String.replace` 只换第一处 —— `（L7038）` 在地图里出现 **2 次**，只用 replace 会让「注入后没红」被误判成「校验器有漏」，**是我的测试方法错了，不是被测对象错了**；② 每个变异**单独**注入、单独跑，一次全注入时只要有一个被别的判据顺带抓到，就看不出哪条判据真正有效 |
| `verify-l-ranges` | **按文档现算**（不写死；2026-12-30 实测：扫到 32 处区间 → **70 通过 / 0 失败**，判定了 4 处、跳过 28 处 —— 每次跑以脚本输出为准，这几项都会随文档漂） | **`L####–####` 区间写法**（维护手册 §4.9 盲区表第 ⑤ 类，2026-11-21 记下、2026-11-28 才补）。三层判据：①倒序 ②越界 ③**紧邻**符号必须落在区间内。⚠️ **归属率按文档现算，别写死**（2026-12-12 实测：34 处里 **14 处能确定归属文件** = 显式标注 8 + 项目地图章节推断 6，其余 20 处是教学示例/历史快照，只能做宽松判据）。判据：①倒序 ②**按归属文件**判越界（比「不超最大文件」严得多）③紧邻符号须落在区间内。归属统计每次打印 |
| `selfcheck-pointer-corrupt` | **29** | **指针文件与 state.json 的损坏处理**（待办 D/G/A3，2026-11-28 新增）：① 指针用 `temp+rename` 原子写（半截 JSON 不能落成正式文件）② ENOENT 静默 / 内容损坏**留痕**，两者必须分开 ③ 坏 state.json **改名留底**而不是被 fallback 覆盖 ④ `readStateSync` 只留痕不改名（纯读、且在注入热路径；A07 起损坏时抛 `state.json 损坏(...)` 交由调用方降级）。**含端到端段**（真的 `createStore` 跑一遍）—— 写这个脚本时正是端到端抓到 `diag is not defined`：源码级断言全绿，真跑起来第一行就崩 |
| `selfcheck-timer-disposer` | **17** | **延迟调度的资源纪律**（待办 Z/W/Y，2026-11-28 新增）：① 每处直接 `ROLLBACK` 必须包 `try`（否则顶掉原始错误）；2026-12-29 起直接 `ROLLBACK` 收敛到 `rollbackTransaction()` helper 一处，断言同时数 `rollbackTransaction` 引用（防空断言）② 不许留「只写不读」的变量 ③ `setTimeout` 必须接住句柄 + `unref` + `clearTimeout`。**自带反证段**，验证判据真的会红。⚠️ 已有明示边界：判据只认「独占一行的 `try {`」，同行写法不判 |
| `selfcheck-serialize` | **35** | **`state.json` 那把锁（D13）**：并发注册 12 个项目一个不丢、抛错不卡队列、严格串行、返回值语义。**2026-11-28 补 5 条重入用例**（待办 J/A1）：锁内再调必须立刻 reject 而**不得永久卡死**、拒绝后队列仍可用、必须留痕 —— 原实现下 3 条变红且**进程挂死（exit=13）**。**又补 11 条**（待办 H/I）：`consolidate` 的读-改-写必须进锁且 readState 也在锁内、`ensureLayout` 进锁但 mkdir 留锁外、锁内重新读 state、`layoutReady` 必须被读过。⚠️ 本行是 2026-11-28 补登记的：**它一直在 `SCRIPTS` 里跑，却从没进过这张表**。**2026-12-24 P1-1 扩 5 条（30 → 35）**：`serialize` 改用 `AsyncLocalStorage` 后，锁被占用时独立并发任务 / 6 个 `registerProject` 必须排队执行而非报 `SERIALIZE_REENTRY`、任务结束后遗留定时器写入不误判，并附临时副本「改回锁忙即拒」注入自证 |
| **`selfcheck-log-alive`** | **31** | **流水通道存活检查**（需 `DSH_BASE`）。**判据在 2026-11-16 22:40 第三次也是最后一次改写，读之前先看下面这段**。<br>① **进程存活度**：诊断日志最新一行的时戳距今 < 15 分钟（心跳 5 分钟一行）+ 日志里必须能看到 `[heartbeat]`（防止「日志有行但不是心跳」蒙混）；② 源码级断言**标记通道**整条链路（`MEM_MARKER_RE` → `appendLog` → `mem-写流水` diag）；③ **段 5 守 HTTP 写入通道**（路由注册、复用三套 `sanitize*`、置位 `wroteLog`、拒绝非 POST、`cwd` 不存在时拒绝）。`KNOWN_BAD_IDS` 精确豁免历史空 topic 条目。<br>**⚠️「上一轮写没写流水」这条判据已被彻底删除，不要加回来。** 它前后写过三版（距今 N 分钟 / 最近一条 user 之后有无流水 / 已封口区间有无流水），每版都在测「模型有没有在场」，而**回归测试不该测模型行为**——结果与代码无关，用户歇几小时回来它必然红。用户 2026-11-16 22:26 原话：「我中间歇了几个小时，真的需要让你更改断言吗」。<br>**现在的分工是三个维度各读一处，互不顶替**：进程活着 → 本段；记忆在写入 → `writeFailStreak`（运行时 `agent/turn-stopping` 按轮结算；漏记提醒逻辑保留，但由 `WRITE_FAIL_NUDGE_ENABLED` 门控，当前为 `false` 即不提醒，写流水只能靠自觉与补记兜底）；代码没坏 → 本段之外的源码/行为断言。 |
| **`selfcheck-archive`** | **49（存储 36 + HTTP 13）** | **v4 原文归档**：存储层（写入/过滤/FTS 中文/分页/统计口径/不污染 `/search`）+ HTTP（`/archive` 200 形状、`role=x` 400、limit）。加 `--no-http` 可只跑存储层 |
| **`selfcheck-breakdown`** | **24（存储 18 + HTTP 6）** | **v5 库体积分层**：`dbstat` 不列空闲页所以 `core+archive+system+free` 必须**精确等于** `page_count×page_size`；索引归属（`idx_archive_*`→archive、`idx_logs_*`→core）；缓存与失效；**反向断言 `stats()` 里没有 dbstat**。加 `--no-http` 只跑存储层 |
| **`selfcheck-scope-rename`** | **85** | **工作区改名 + 迁前/迁后数据量比对**（自建临时库）。①`snapshotScope` 口径（all/active/minId/maxId、archive 无 status 列）②正常改名三表九项校验全过 ③异常路径（目标占用/`__global__`/同名/空名/空工作区）④**事务回滚**：用触发器模拟第二张表失败，断言 rules 仍在旧 scope（没事务的话它会被改走）⑤`countScope` 的 `activeOnly` ⑥**`listScopesWithData` 必须包含「全是停用条目」的工作区**（`byScope` 会漏的那种），且默认排除 `__global__` ⑦**合并**：目标已有数据时默认拒绝并提示可勾选合并，`allowMerge:true` 后条数 = 源+目标、行集合取并集（独立临时库，20 项）⑧源码级：`resolveProjectKey` 返回 `scope`、写入用 scope 不用 key、死代码已删、**撞名时调用 `avoidReservedScope`**；**2026-12-27 A12 适配**：2 条过期源码文本断言改为更强断言（调用 `collectProjectsForScope(projects, from)`、不含键名优先/单 key break），85/0 |
| `selfcheck-dir-name` | 12 | 目录名可移植（四种安装场景）。**2026-11-16 修恒真断言**：改为按 `/state` 的真实 `rootReason` 判断走了哪一级（`configured` / `pointer` / `discovered-on-X` / `first-install-X`），未知值判失败 |
| **`selfcheck-search-tier`** | **12** | **检索按表分层**（自建种子）：段序固定 profile→rules→logs、小 limit 时三表各露一条、组内仍按 bm25、`lastLogTs()` 按 id 取最新；另 3 条源码级断言守着「整理提醒不再只看 `lastConsolidate`」 |
| `verify-no-self-trigger` | — | 注入文本不会被自己匹配 |
| `verify-final` | 9 | 数据总览 |
| `verify-doc-links` | 107 处（2026-12-30 实测，以脚本输出为准，会漂） | 文档路径引用无断链（防开源后失效）。⚠️ 2026-11-26 修了盲区：以 `../` 开头的相对路径（指向上级目录里的归档文件）**此前整类被跳过**，归档后新加的链接根本不在核对范围里。**2026-11-28 又补一处盲区：`docs/踩坑清单.md` 根本不在 `DOCS` 清单里**（全仓引用最多的一份，却从来没被查过）—— 收录后当场 75 → 82，2026-12-24 实跑 **105 处**（2026-12-30 实测 107 处）。注：`踩坑清单.md` 已于 2026-12-12 拆成「速查 + 详录」两份，清单本身 2026-12-24 实测 **11,435 字节**（约 11.2 KB），完整案例在 `docs/踩坑详录.md` |
| **`verify-policy-template-sync`** | **18** | `POLICY_TEMPLATE` 与 `policy.md` 的口径一致（模板不含私人内容 / policy 多出的行可解释）。**2026-11-24 就写好了，但直到 2026-11-26 才补进 `SCRIPTS`** —— 一条活着却没人跑的防线 |
| `verify-v3-schema` | 55 | **三层记忆 v3 + 原文归档 v4 + v5 收尾**：现有库迁移 / 空库全建 / 存储层读写检索 / `archive` 写入与回溯（用 `_dbbackup` 副本，不碰真实库） |
| `test-marker-forms` | 37 | 标记写法自检（**改标记正则必须跑**：须保持 5 个捕获组，kind 组丢失会让所有带标记回复静默丢弃）；2026-12-29 R15 补 CRLF 标准/无参数标记两例（30 → 37） |
| **`selfcheck-policy-sync`** | **82** | **policy.md 一次性覆盖的真实行为回归**（2026-11-16 新增）。**唯一真正 import 并执行 `createStore.ensureLayout` 的脚本** —— 之前所有测试只查「源码里有没有那几行字」，从不执行覆盖逻辑，于是漏掉了「升级时收尾语随覆盖丢失」这个真 bug。覆盖 10 个场景：①老用户升级 ②二次启动不覆盖 ③state.json 丢失 ④无收尾语不写空行 ⑤全新安装不产生冗余备份 ⑥覆盖后格式合法 ⑦**替换不吞后续标题** ⑧**折行时不留孤儿续行** ⑨**删除分支**（含「必须复用 blockRe、不得内联正则」的源码级断言）⑩**异常输入**（state 损坏 / 空文件 / 重复收尾语均不崩）。场景 7/8/9 都从源码提取真实 `blockRe` 执行，不是抄一份逻辑 |
| **`selfcheck-message-key`** | **26** | **消息去重键的真实行为回归**（2026-11-16 新增）。守的是「**不同会话的同一 `turn:step` 不能撞键**」—— 撞了那条既不进 `archive`（原文永久丢失）也不解析标记，且无任何日志。修复原先**内联在监听器里，无法黑盒验证**（需要伪造两个会话消费相同 turn:step；单会话测试里 `sid` 恒定，加不加前缀行为一样 → 那种测试会绿却证明不了任何事）。现在逻辑抽成顶层纯函数 `makeMessageKey(session, payload)`，本脚本从源码抽取函数体执行，用两个不同 session 调两次断言键不等。另覆盖：`id`/`turn`/`step` 为 `0` 时**不得**被当成缺失（`??` vs `\|\|`）、缺失字段降级为 `?` 不抛错、返回值恒为 string |
| **`verify-symbol-lines`** | **PASS=96**（2026-12-30 实测，其中共核对 **74 个符号行号** + 若干范围断言；总数以脚本输出为准，不写死） | **§3.1 裸数字行号表的核对**（2026-11-16 新增）。`verify-map` 只认带 `L` 前缀的引用（`L1234`），而 §3.1 那张表写的是**裸数字**（`\| 45 \| \`name\` \|`）→ 它**完全不受任何校验**。实测：表里 15 行**全部指向错位置**（`name` 表说 45、实际 83；`POLICY_TEMPLATE` 说 610、实际 790），而 `verify-map` 一直报「111 处引用，0 处落空」。本脚本按符号名**现算**真实行号（不写死期望值），逐条断言一致，并额外断言「至少核对 10 个符号」防止表格被改坏后静默零覆盖 |
| **`selfcheck-posix-paths`** | **36** | **macOS / POSIX 路径行为**（2026-11-17 新增）。守硬约束 14 —— 记忆目录必须留在工作区之外。原逻辑全假设 Windows 盘符：POSIX 下 `expandRoot('')` 产出 `D:\<名称>`，被 `resolve()` 当**相对路径** → 记忆**建进当前工作区**（那里 LLM 可以随意操作）。本脚本用假 `platform` + `path.posix` 在 Windows 上精确复现 POSIX 语义，**不需要真 Mac**。含「Windows 分支必须完全不变」的对照断言，防改坏现有用户。⚠️ 它证明的是平台分支逻辑对，**不证明** macOS 端到端跑通（权限 / APFS / TCC 不在内） |
| **`faultinject-posix-paths`** | **7** | 配套故障注入（2026-11-17）：逐条把平台分支改坏（去掉 POSIX 分支 / 去掉早退 / 改落 Documents / 破坏 Windows 默认根 / 去掉盘符路径防护），确认 `selfcheck-posix-paths` 每条都真的会红。**它会临时改写 `index.js`，跑完按 sha256 逐字节还原** —— 同 `meta-mutation-test`，跑时不要并行改代码 |
| **`verify-mutation-no-drive-path`** | **8**（含 3 条自证） | **变异体不许注入写死的盘符路径**（2026-12-12 新增，**C 盘污染事故**的守卫）。现场：`meta-mutation-test` 的 `pointer-path-ignores-homedir` 把 `pointerPath()` 换成 `join('C:/fixed', ...)`，而变异期间跑的 `selfcheck-migrate-root` / `selfcheck-migrate-window` 会**真调** `migrateRoot()` → `writePointer()`，指针路径由 `pointerPath()` **现算** → 每跑一次就往 `C:\fixed\.dsh\` 落一个指针文件（实测残留内容指向早已删除的临时目录，是孤儿指针）。**这条坑的特征：`run-all` 全绿、`meta-mutation-test` 全 KILLED，两个都不会红** —— 它污染的不是被测代码，是测试自己的副作用。判据两道：① `to:` 值里不许有盘符字面量（允许 `${TMPDIR}` 动态值）；② 每个豁免必须指名消费脚本，守卫去读它、**证明它没有真实落盘能力**（查 fs 写侧调用 + 是否 import 真插件模块，**不查变量名** —— 首版按「有没有出现 `writePointer` 这个词」判，把注入的假实现 `(p) => written.push(p)` 误判成违规，本脚本自己抓到的）。豁免腐烂（匹配不到 to: 值）也算失败 |
| **`faultinject-mutation-no-drive-path`** | **10** | 配套故障注入（2026-12-12）：① 把变异 `to:` 改回 `C:/fixed` → 上面必须红；② 改写成相对路径 `./fixed` → **当前不红，已知边界**（守则只管盘符；工作区有 `.gitignore` + `verify-eol` 兜底）；③ 给 `ALLOWLIST` 塞一条 `script` 指向不存在文件的伪造豁免 → 必须红；④ 删掉 `faultinject-posix-paths` 那条合法例外 → 豁免被判定「腐烂」必须红；④-b 还原后再验一次绿（防「总是红」）。⚠️ 首版 ② 写成「替换转义后期望仍绿」，那是**恒真断言**（换完 `C:\\` 当然还在），已改成「记录现状、不判定对错」并写明边界 |
| **`selfcheck-archive-collision`** | **14** | **双会话撞键的逻辑链端到端验证**（2026-11-17 新增）。补 TODO 里「真实双会话同 `(turn,step)` 撞车时原文不丢」那一层。当初以为验不了（宿主 `session/event` 驱动不了），**对了一半** —— 事件源确实驱动不了，但去重的四步（取键 → Set 判重 → `appendArchive` → `listArchive` 读回）全在插件自己代码里，所以用两个**真实 store 实例**喂完全相同的 `(turn, step)` 就能复现撞车。断言：两条都在、`session_id` 不同、正文各自完整、同会话重复投递仍去重。⚠️ **不含宿主真实并发时序**，别据此宣称全验完 |
| **`faultinject-archive-collision`** | **4** | 配套故障注入（2026-11-17）：键里去掉 `sessionId`（= 2026-11-16 修复前的写法）/ `sid` 恒为 `'?'` → 上面必须变红。实测均 exit=1。⚠️ 同样临时改写 `index.js` |
| **`faultinject-p0-assertions`** | **6** | **P0 两处假绿断言的长期守卫**（2026-11-17 新增）。`verify-injection-consistency` 的「搜不到 ≠ 没发生过」与 `selfcheck-injection-wording` 的「不猜 / 不编」各改错过三次（`\|` 任一成立 → 同名句子替它通过 → 多段拼接被别段满足），**三次都是绿的、通读源码看不出来**。本脚本把「改坏必须变红」固化成回归。⚠️ 临时改写 `index.js` |
| **`selfcheck-bugfix-20261117`** | **49** | **第一批 7 个 bug 的回归**（2026-11-17）。覆盖：`$` 被 `String.replace` 展开（会改写整份 `policy.md`）/ `appendArchive` 缺事务（原文在库但搜不到）/ `isInside` 参数反序 / POSIX 守卫黑名单漏 4 种形态 / `joinWithBudget` 单条超预算整条消失 / `cwd` 只判存在不判目录 / `topic`+`summary` 残缺假成功。每条都标了 `[回退验证]` |
| **`faultinject-bugfix-20261117`** | **11** | 上面那 7 个的故障注入：逐个撤掉修复，确认断言真的变红。实测 **8 个变异全 KILLED**。⚠️ 临时改写 `index.js` / `db-store.mjs`，跑时别并行改代码 |
| **`selfcheck-batch5-20261117`** | **43** | **第二批 5 个修复的回归**（2026-11-17）。覆盖 TODO 待办：`L` `search()` 不过滤 `review='retracted'`（用户撤销的规则仍被当结论）/ `A` 迁移失败不 `close` 连接（Windows 锁库）/ `C` `copyTree` 读目录失败静默 `return 0`（迁移报成功但少文件）/ `P` `Number(body.id)` 接受 `true`(=1) 与 `[7]`(=7) / `O` `limit`+`offset` 无校验（`-1` 静默返 0 条、`2.5` 直接 500）。`P`/`O` 用 `parseId()` / `clampInt()` 各把 5-6 处收口成 1 处 |
| **`faultinject-batch5-20261117`** | **9** | 上面那 5 个的故障注入。实测 **6 个变异全 KILLED**。<br>⚠️ **写这条注入时踩过一次坑**：第一版把 `return 0` 插在注释之后 —— 那只是塞了一句死代码，真正的 `if (ENOENT) return 0` 和 `skipped.push` 还在，断言照样绿。要撤掉修复必须**删掉那两行实际逻辑**。⚠️ 临时改写 3 个源文件 |
| **`verify-openmemdb-close`** | **6** | **迁移失败必须释放连接的行为验证**（2026-11-17 新增）。对应 batch5 的修复 A：`openMemoryDb` 迁移失败时只 `ROLLBACK` 不 `close`，Windows 上会**锁住 `memory.db`**，用户连备份和再迁移都做不了。<br>**为什么必须单独一个脚本**：这个修复**只发生在故障路径上**，正常跑一百次也走不到。而构造真实故障要动真实库（2026-11-16 的 `/root/move` 事故就是「想测失败路径结果真的执行了」）。<br>**做法**：建一个「版本落后但结构是新的」**临时库**，让 `ALTER` 撞 duplicate column → 迁移必然失败 → **判据是抛错后能否立刻可写重开**（不能重开 = 连接没释放）。<br>**实测**：撤掉修复后**连临时目录都删不掉**（EPERM），正是它要防的场景 |
| **`verify-copytree-failure`** | **14** | **`copyTree` 读目录失败必须记账的行为验证**（2026-11-17 新增）。对应 batch5 的修复 C：原来 `readdir` 失败静默 `return 0` → 迁移报「成功」但少文件、日志里一个字都没有。<br>**做法**：在**临时目录**里用一个**文件**冒充目录，`readdir` 抛 `ENOTDIR`（不是 `ENOENT`）→ 必须记进 `skippedEntries`。<br>**实测**：撤掉修复后 `skipped` 从 1 条变 0 条，迁移会「报成功但少文件」。<br>两个脚本都**不碰用户数据**，只用临时目录 / 临时库 |
| **`selfcheck-prestep-single-channel`** | **17** | **C2：pre-step 提醒通道已删除的守卫**（2026-11-18）。那条通道（`preStepReminded` 闸门 + `pre-step-write-nudge`）**一次都没执行过** —— 闸门每轮被重置成当前轮，判据 `remindedFor.turn === turn` 恒真，分支结构上不可达（日志侧 `[pre-step-hit]` 235 次 vs nudge **0 次**，完全吻合）。<br>守三件事：①死代码不在了（**判据只看可执行代码**，注释里应保留推导记录 —— 删代码≠删证据）②**pre-step 的轮次记账还在**（删多了会让 `/log` 的重记检测静默失效，而那种失效没有症状）③活的 v3 通道仍完整。 |
| **`selfcheck-ambiguous-queue-removed`** | **13** | **C3：待判情绪队列已彻底删除的守卫**（2026-11-18）。那条队列死在两处：生产者 `enqueueAmbiguous` **全项目 0 个调用点**（2026-11-14 起弱信号改为直接入库），而仅剩一条的 `sessionId` 是 `"session-1"`（不是真实会话 id），永远被过滤、永远出不了队 —— 却一直在 `/memory status` 报「待判 1 条」。<br>守三件事：①队列删干净了 ②**情绪录入没被误伤**（弱信号走 `recordEmotion` 直接入库才是现状）③**state.json 结构变更后仍能读写** —— 造带 BOM + `ambiguous` 旧键的文件，断言读取不抛错、写回时旧键被自然抹掉、其余字段全保留。 |
| **`selfcheck-c1-hiccup-plan`** | **21** | **C1-A「收尾语打嗝」判据**（2026-11-18）。实测全库 1055 个 turn 里 97 个（9.2%）≥2 条 assistant 消息各带一次收尾语；其中 95 个形态一致：第 1 条是真回答（位置正确）+ 最后 1 条是补记（多嗝一次）。<br>⚠️ **判据方向极易搞反** —— 直觉是「收尾语要在最后，所以保留最后一条」，但实测形态是反的：那样会删掉**正确的那条**、保留补记上那次，而补记消息本来就是历史上一直想消灭的东西。脚本对方向有专门断言。<br>另含：中间提到收尾语不算（讨论规则的情形）、删完会变空则放弃修复、不就地改传入数组。 |
| **`selfcheck-c1-hiccup-integration`** | **19** | **C1-A 的集成验证**（2026-11-18），判据之外的另一半。上一个脚本只测纯函数，**判据对了调用链还可能没接上**（AGENTS.md 记过的「reportBudget 静默失效」就是这种病）。<br>本脚本：①源码事实核对 ②用**假 session** 跑集成逻辑，断言 `surfaceOp` 形状与替换范围（单条、不误伤真回答）③**非文本块（图片/工具调用）必须原样保留**。<br>⚠️ 断言按阶段分支：`append` 启用时查形状，被注释时查「有没有明确标注只诊断」—— 删掉那几条会让「恢复时接错」无人守。 |
| **`selfcheck-c4-session-scoped-state`** | **17** | **C4：跨轮状态必须按 sessionId 分键**（2026-11-18）。交接单记「3 个模块级变量未分键」，实测 **5 个**；逐个体检后只改两个真影响正确性的：`turnStartedAt`（A 先打点，B 结算时算出的是 A 的时长，实测会翻倍）与 `logRouteHits`（A 调 /log 会记进 B 的计数，而这是「区分没写 vs 写了被拒」的核心判据）。<br>关键断言**不是查源码文本**，而是用两个会话**交错跑**同一段算法、断言数字互不污染，外加**反证**（用改造前的共享变量会得到错值，如 `turnMs` 8000 而非 4000）。<br>判据两处修正（都写进脚本注释）：只认 apply 作用域（否则抓到 `stripNoise` 的局部变量）、白名单排除 `logDir`/`injectedPrompt`（名字命中关键字但性质完全不同）。 |
| **`selfcheck-logps1-output`** | **19** | **`log.ps1` 的输出必须足以判断「写对没有」**（2026-11-19/20，同一病三次复发）。三次事故都是「脚本把服务端响应剪成一行，剪掉了判断对错所需的信息」：① 只打 `ok id/turn`，看不出**同一轮连写 5 条**（服务端一直返回 `turnWrites`，脚本没打）② 少传 topic 时服务端补了默认值，输出**一个字没提 topic**，正文写着「判为闲聊」实际归了开发日志。<br>三层：① 模板文本层（必须有 `Write-Output … $r.topic` / `$r.turnWrites`，且不是硬编码字面量）② **真跑 pwsh** 打临时目录里的脚本 + 独立进程 mock server，断言 stdout 实际文字（含「未指定 topic 时提示里要带出服务端实际补的那一类」）③ 自证（删掉 topic 输出后 ① 必须变红）。<br>⚠️ 两个沙箱坑都写在注释里：**mock server 不能与 `spawnSync` 同进程**（事件循环被阻塞 → server 永远 accept 不到）；**子进程不能 `stdio: 'pipe'`**（`spawn EPERM`，2026-11-20 修）。 |

| **`selfcheck-wal-size-limit`** | **8** | **WAL 文件大小上限**（2026-12-11 新增）。守 `openMemoryDb()` 里那行 `PRAGMA journal_size_limit = 4 MB`。⚠️ 三个实测要点：①它是**连接级** PRAGMA，验证必须走 `openMemoryDb`（裸 `new DatabaseSync()` 读到的是默认 `-1`）；②它是**延迟回收**（大事务提交那一刻仍是峰值，要等下一次 autocheckpoint 才截）；③**小事务下 WAL 本就被 autocheckpoint 稳定在 4 MB，设不设都一样**，所以第 ② 段必须用**大事务**撑峰值。第 ③ 段是反向验证：把 limit 改回 `-1` 后 WAL 必须停在 **> 10 MB**，否则说明第 ② 段恒真、整个脚本空转。不需要 DSH 在跑（临时库） |
| **`selfcheck-request-body`** | **12** | **请求体闸门**（2026-12-11 新增）。守从 `readBody` 抽出的顶层纯函数 `interpretRequestBody`：**8MB 体积上限** + 坏 JSON/非对象→抛错（路由 catch 返 4xx，不再 TypeError→500）。12 断言：`MAX_REQUEST_BODY_BYTES===8MB`、合法对象、带 BOM、空 body→`{}`、坏 JSON、标量(123)、null、自定义 `maxBytes`、真实 8MB+1。纯函数直接喂 `Buffer`，不需要 DSH。 |
| **`faultinject-request-body`** | **5** | 上面那个的故障注入（2026-12-11）。改真实 `index.js` 里 `interpretRequestBody`：**M1** 删体积上限 / **M2** 对象校验改 `if(false)` / **M3** 去掉 `parseJson` 的 try-catch —— 三处都必须让 `selfcheck-request-body` 变红；跑完按 sha256 逐字节还原，再跑一次确认回绿。<br>⚠️ 它改真实 `index.js`，**跑时别并行改代码**。 |
| **`selfcheck-scope-delete`** | **73** | **工作区清理（scope 物理删除）**（2026-12-12 新增）。这是全系统唯一能删 `archive` 原文的入口，不可逆。第 1 段纯逻辑：env 门、禁止空（保留值只认精确 `__global__`；`all`/`ALL`/`__GLOBAL__` 与各国文字/标点/emoji 都当合法工作区名）、**撞名避让（`__global__` → `__GLOBAL__`）**、行数指纹（同值相同、改值不同）、双确认（名称/合计条数）、**输入加固（confirmCount 只收整数/纯数字字符串，拒数组/布尔/带空格/小数）**、一次性令牌（过期/重放/指纹不符）、**解锁门 TTL**（默认锁定 / 按钮开启 / 10 分钟超时自动锁 / 手动关）、共用 scope 归集（大白饭→SoftTest）、备份命名（只替换 OS 非法字符、保留其余）。第 2 段**真实临时库**：`dryRun` 报数不删；真删后三表归零、备份文件可打开且行数吻合、`manifest.jsonl` 存在、**删后 FTS 无孤立索引**（直接数 `archive_fts` 里 rowid 不在主表的行 —— 只验 `listArchive` 会漏，因为主表删了 JOIN 回来也是 0）、**profile/emotion 一行未动**、全局规则仍可检索。 |
| **`faultinject-scope-delete`** | **15** | 上面那个的故障注入（2026-12-12）。变异：**M1** 去掉 `__global__` 保护 / **M2** 指纹漏掉 `archive` / **M3** 令牌用后不消耗 / **M3b** 指纹丢掉 id 范围（审计 M-2 的修复）/ **M4** 删除时不做 `removeFts` / **M5** 不生成备份文件 / **M6** 解锁门永不过期 —— 每个都必须让 `selfcheck-scope-delete` 变红；每次跑完按 sha256 逐字节还原，最后再跑一次确认回绿。<br>⚠️ 它改真实 `scope-delete.mjs` 与 `db-store.mjs`，**跑时别并行改代码**。 |
| **`faultinject-scope-delete-guards`** | **9** | H1/H2 修复守卫的故障注入（2026-12-12，审计后补）。拆 **M7** 事务内行数再校验 / **M8** 脏行保护 / **M9** `hookError` 透出 / **M10** `vacuum` 上报，四处都必须让 selfcheck 第 3 段变红。<br>⚠️ 它存在的理由：审计实测「把备份校验整段删掉，selfcheck 仍 62/62 全绿」—— 补了断言不等于补了防线，必须证明它会红。 |
| **`selfcheck-restore-scope`** | **18** | **从备份恢复单个工作区**（2026-12-12 新增）。守「删 → 恢复 → FTS 同步 → 幂等」整条链：A 基线删除归零 / B dry-run 只报数不写库 / C `--apply` 后行数正确**且已进 FTS**（只写主表 = 搜不到）/ D 三表无孤立索引 / F 恢复后 `id` 是新分配的（不复制主键）/ E 幂等（再跑全部跳过）/ G 三种错误路径非 0 退出（缺参数、不存在的 scope、**目标库与备份同文件 → 拒绝执行**）。<br>⚠️ 跑**真实子进程**（工具末尾有 `process.exit`，import 会终止测试进程）；样本库由脚本用 `createDbStore` **现造**（schema v6：`desktop` 4 条 logs + `otherscope` 提供高 id），造不出来就**判失败**而不是跳过（2026-12-14 前它读本机真实备份，已解耦）。 |
| **`faultinject-restore-scope`** | **9** | 上面那个的故障注入。拆 **M1** `syncFts` / **M2** 真写 / **M3** 幂等（**两层都拆**：计划阶段 `existingKeys` + 写入前 SQL 查重）/ **M4** 同文件保护，四处都必须让 selfcheck 变红。<br>⚠️ M3 的教训：只拆一层时另一层会兜住，测试照常绿 —— 那不是断言没测到，是变异不完整。 |
| **`selfcheck-emotion-updatetext`** | **21** | **updateText 对 emotion 表可写**（A1，2026-12-13 新增）。emotion 是四张表里**唯一没有 topic 列**的（profile/rules/logs 都有），`updateText` 的通用分支硬查 `SELECT text,topic` 必抛 `no such column: topic` → 路由 catch 返 400，GUI 编辑情绪正文**每次必失败**。修法照 `setTopic`「按表实际列查」：emotion 分支只 SELECT text。三段：① `:memory:` 全链路（改正文、`review='edited'`、FTS 旧词移除/新词命中 —— 证明旧值反查删除的 topic 口径与 insert 路径一致，contentless FTS 的 delete 值不匹配会静默失败、profile 通用分支不被误伤）② 前提自证（emotion 无 topic、profile/rules 有 —— 防 schema 漂移后空转）③ 故障注入在**系统临时目录拷贝**源码（不碰真实源码、不碰真实库）：**M1** 撤掉 emotion 分支（= 修复前代码）必抛 `no such column: topic` 且核心断言红、**M2** 跳过 emotion 的 `syncFts` 证明 FTS 断言不恒真。①③共用同一份 `coreAssertions` —— 断言只有一份，「变异体下它会红」才是 ① 的证明。不需要 DSH 在跑。 |
| **`selfcheck-fts-safe-delete`** | **56** | **purgeByStatus / hardDeleteOne 复用 removeFtsRowSafe（A2，2026-12-14 新增）**。contentless FTS 对「主表有、FTS 无索引」的历史脏行执行 'delete' 必抛 `database disk image is malformed`（库本身 quick_check: ok）——修复前这两个删除入口裸调 `removeFts`，待删集合里只要有一条脏行**整批删除失败**，报错还把人引向「库坏了」死路（`deleteScope` 早已用 `removeFtsRowSafe` 防住，审计 H2）。三段：① `:memory:` 造脏行（直接 SQL 绕过 syncFts 插主表 = 历史脏行的形成方式）+ 干净行（INSERT 后手动 syncFts），两条路径全覆盖——purgeByStatus（rules/logs）与 hardDeleteOne（profile/rules/emotion/logs），断言脏行在场删除仍成功、干净行照常删且 FTS 旧词移除、删后 FTS 无孤立索引、重复删除幂等 ② 前提自证内联（脏行确实缺索引、干净行确实有——防造行方式漂移后空转）③ 故障注入在**系统临时目录拷贝**源码（不碰真实源码、不碰真实库）：M1/M2 把两处 removeFtsRowSafe 换回 removeFts（= 修复前代码），必抛 malformed 且核心断言红。①③共用同一份场景函数。不需要 DSH 在跑。 |
| **`selfcheck-heartbeat-readcached`** | **19** | **`readHeartbeat` 必须走 `readCached` 缓存（批 3 / C3，2026-12-14 新增）**。它在 apply 消息管线里每条 assistant 消息都跑，原来是裸 `readFileSync`（审计实测 187µs/次），换同文件现成的 `readCached`（`statSync` + mtimeMs/size 双校验，`policyTextSync` 已在用；本机复测 80.8µs → 6.8µs，2048 字节热缓存）。三段：① 源码级（符号锚点切片）：`readHeartbeat` 体内必须调 `readCached(store.paths.policy)`、不得有裸 `readFileSync(`、**ENOENT 等价处理必须在位** —— `readCached` 对 ENOENT 返回 `undefined` 而非抛错，替换处显式抛回走原 catch，否则「policy.md 消失」返回值虽等价（都是 `''`）但诊断消失、静默化 ② 行为级（真实源码切片 `syncCache`/`readCached`/三个 HEARTBEAT 常量/`parseHeartbeatFromPolicy`/`readHeartbeat` + 假 fs）：首读真读盘（reads=1）、二读命中缓存（reads 仍 =1）、stat 双校验未变信缓存、mtime 单独变 / size 单独变各自失效重读、ENOENT 诊断留痕、EACCES 原样重抛走原 catch、无收尾语行不留诊断、格式坏留 `line-found-but-empty` ③ 自带故障注入（系统临时目录拷贝，不碰仓库源码）：修复回滚成裸 `readFileSync` 后子进程重跑自身（输出走临时文件 fd，本机沙箱 `stdio:'pipe'` 会 EPERM），**8 通过 / 7 失败**——源码级 3 条 + 缓存 4 条全红；ENOENT/EACCES/解析段保持绿 = 与旧行为逐点等价的自证。不需要 DSH 在跑 |
| **`selfcheck-c6-steerguard-cleanup`** | **26** | **fatfishSteerGuard 会话键必须在 turn/end 清理（批 4 / C6，2026-12-14 新增）**。防无限循环闸门以会话为键 set「上次提醒的 turn 号」，修复前全文件无 delete —— 长驻进程每个会话永久留一条（审计判定：影响轻微、可删）。修法：补记 turn/end 监听器内、sid 判空之后加 `fatfishSteerGuard.delete()`（index.js +2 行）。删除安全的依据（脚本头部有完整推导）：两个读点都是「与**当前** turn ===」比较（turn-stopping 防循环 `=== bpTurn`、归档剥离 C1-A `=== payload.turn`），跨轮旧值必不命中；DSH steer 契约保证补记步消息先于本轮 turn/end 到达，同轮读不丢；值是单整数、被 set 覆盖，无跨轮累积。三段：① 源码级（符号锚点）：delete 全文件唯一、键模板与 set 侧同构（同一前缀常量 + 会话标识）、清理位于 turn/end 判定 → sid 判空 → 清理 → turnIsInt 之前（非整数 turn 收尾也清）、带 C6 注释锚点 ② 行为级（真实源码切片 + 假 Map 容器）：两轮模拟 —— 第 1 轮 set → 同轮读命中（归档剥离判据成立）→ turn/end 后键消失 → 第 2 轮 set 重建 + 同轮判重仍生效；另断言「删 vs 残留」对下一轮闸门/归档判定结果逐点一致（删除不改变对外行为）、清理不误删其他会话的键 ③ 自带故障注入（系统临时目录拷贝，不碰仓库源码）：M1 拆掉清理调用 → 子进程重跑自身必红（源码级 + turn/end 清理断言）且 set 断言不误伤；M2 set 值偏移 +1 → set/重建断言必红且清理断言不误伤（子进程输出走临时文件 fd，沙箱 `stdio:'pipe'` 会 EPERM）。⚠️ 生产里 `WRITE_FAIL_NUDGE_ENABLED = false`（用户关闭兜底），行为段以启用态喂参才能走 set→清→重建完整路径。不需要 DSH 在跑 |
| **`selfcheck-enhancements`** | **108** | **增强功能（第 9 页签 + 工具并发调用提示段 + 隐藏 wait_agent，2026-12-18 新增、2026-12-24 扩第二开关并补冲突审计回归、2027-01-01 加 PTC 过滤）**。① 纯逻辑：两个开关（`batchToolCalls` / `disableWaitAgent`）默认关闭、非布尔回落、未知键保留、文件缺失/坏 JSON 回落且不改写用户文件、文案逐字节稳定、**PTC 预设（`agentPreset=ptc`）不注入而 standard/undefined 仍注入原文案**、**`resolveAgentPreset` 优先读 `agentPresets.presetForSession` 投影（header=standard/投影=ptc 时返回 ptc），服务不可用退回 header**；② 源码级：装载时读一次配置、`batchToolCallsAtMount` 才注册 `systemPrompt.section`、**section text 通过 `resolveAgentPreset(assembleCtx.agent)` 按当前生效 preset 过滤**、`disableWaitAgentAtMount` 才 `restrict({ deny: ['wait_agent'] })` / `inject(['agents'])`、清理改 `agent.ctx.effect`（不再挂 `agent/disposed`）、成功不清 error/effective（A1 sticky）、健康 13 项含两个增强检查与 `registrationErrors`（A3）、batch `restartRequired` 比较装载值（A2）、迁移前 `awaitEnhancementWrites` + 写队列 409（B5）、写队列读错不覆盖（B6）、不注册工具、读 JSON 走 `parseJson`、路由与写盘队列、POST 新旧字段、迁移搬 `enhancements.json`、`package.json files`、`client.js` 第 9 页签第二组与状态行优先级、`sectionError` 从响应顶层读取、client 说明 PTC 下不生效；③ 自带 12 个故障注入（两个装载闸门、`files`、deny 名、`sectionError` 层级、A1 成功清错、B6 闸门、B5 await、A2 公式、A3 健康恒 ok、FI⑪ `disableWaitAgent.restartRequired` 退回比较 `effective`、FI⑫ 去掉 PTC 过滤退回固定常量；另含 1 条锚点唯一断言）。不需要 DSH 在跑 |
| **`selfcheck-enhancements-runtime`** | **129** | **增强功能的运行时回归（2026-12-22 并入，源自 12-18 临时验证脚本；2026-12-24 扩第二开关并补冲突审计回归；2027-01-01 加 PTC 过滤）**。用假 ctx 真调 `apply()` 与真实路由 handler，覆盖 A–M 十三个场景：开启 / 关闭 / 缺文件 / 坏 JSON / 缺 `systemPrompt.section` / section 注册抛错 / 第二个开关开启（装载时给已有 agent 挂限制、`agent/created` 给新 agent 挂、`agent.ctx.effect` 清理、卸载释放、`agentsRestricted` 计数）/ 第二个开关关闭（零 restrict、不 inject、不挂 `agent/disposed`，POST 契约含 `disableWaitAgent`、`batchToolCalls`、`enabled` 旧别名与非法输入 400）/ restrict 抛错（apply 与 `agent/created` 都不抛、GET `effective=false` + error、restartRequired=false）/ J restrict 失败后新 agent 成功仍保持 sticky（error 不消失、health 仍报失败）/ K `enhancements.json` 是目录（读盘错误）时 apply 不抛、GET/POST 500、目录不被写 / L 等长 JSON + 精确整秒同 mtime 下 `atomicWrite` 失效 `syncCache`、后续单字段补丁不回滚前一补丁（2026-12-24 P1-3；前置条件断言保证同 mtime 同 size）；每场景都断言记忆注入 context 仍注册、`/state` health（总项数 13；E/F 断言 `enhancement:batchToolCalls` 失败且核心项不失败，I/J 断言 `enhancement:disableWaitAgent` 失败且核心项不失败），**A 场景断言 section text 在 standard/缺省 preset 返回原文案、在 PTC 投影下返回空串（header=standard 也按投影=ptc 跳过）**，并覆盖 `/enhancements` 的 GET/POST 校验（400/405、未知键保留、并发 POST、卸载 disposer）。⚠️ 在 import 插件前把 USERPROFILE/HOME 指到临时目录；全程临时根，不碰真实记忆根。G 开启态不注册 `agent/disposed`；P3 新增 M 场景：M1 整事件注册失败（`tools/result` 整事件 `failed`、`registrationErrors` 恰为 `['tools/result: boom-tools-result']`）、M2 同事件部分 handler 失败仍 attached 但按 `regErr` 判红、M3 全文件去注释扫描 `agent/disposed` 零注册 + 扫描器正反自证 + PROBE 12 旧切片外变异 + 临时副本运行时自证；覆盖 A–M 十三个场景，共 129 条断言。不需要 DSH 在跑 |
| **`selfcheck-enhancements-migrate`** | **10** | **增强功能的根目录迁移回归（2026-12-22 并入，源自 12-18 临时验证脚本）**。M0–M5：`root/move` 时 `enhancements.json` 随根搬到新根且逐字节一致、迁移后 GET/POST 写新根、旧根不再被写、手工改盘后读盘缓存失效、迁移后 `/state` health ok。全程临时根，不碰真实记忆根。不需要 DSH 在跑 |
| **`selfcheck-b5-migration-race`** | **52** | **B5 迁移窗口增强配置并发写 409、队列内检查在写盘之前与迁移前等待在途写的回归（2026-12-24 P3 新增）**。三层防线行为级自证：`/enhancements` POST 入口 `migratingWindow` 409 预检查、`writeEnhancementConfig` 串行队列内 `migratingWindow === true` 抛 `ENHANCEMENT_MIGRATING` 映射 409、`migrateRoot` 复制根级文件前 `await awaitEnhancementWrites()`。写盘门闩冻结 `atomicWrite` 验证队列内 409 与检查先于写盘、顺序断言（`pos > 0` 判据）、3 个副本变异区分入口/队列层；共 52 条断言，全程临时目录，不碰真实记忆根 |
| **`selfcheck-enhance-tab-status`** | **37** | **增强功能页两组开关状态行的真实渲染表达式行为矩阵（2026-12-24 P3 新增）**。从 `client.js` 的 `renderEnhance()` 精确定位 `key: 'state'`（`batchToolCalls`）与 `key: 'wait-state'`（`disableWaitAgent`）的 `enhanceData === null` 三元式并 `new Function` 求值，断言对象即用户真实看到的状态行表达式：20 场景矩阵（加载中 / 配置损坏 / `sectionError` 优先级与不抢占 `restartRequired` 或关闭分支 / `restartRequired` 开启关闭两向 / tokens 动态插值 / 关闭文案逐字一致等）+ 4 组内存故障注入（FI-UI-1～4）自证会变红；共 37 条断言，只读源码文本，不启动 DSH |
| **`selfcheck-enhancements-edge`** | **68** | **P2-1～P2-5 增强与迁移边界（2026-12-24 新增）**。真调 `apply()` 路由、`createStore`、纯函数与提取的 client 三元式：P2-1 `/root/move` 在 `migratingWindow` 已开时返回 409 `ROOT_MOVE_IN_PROGRESS` 且不开第二次窗、失败后 `rootMoveInFlight` 正常复位；P2-2 `disableWaitAgent` 在 `ctx.inject(['agents'])` 回调不执行 / `scope.agents` 缺失时 `effective=false`、`agentsScopeReady=false` 且健康自检失败并写明原因，正常挂载与 0 在线 agent 场景不误伤；P2-3 POST 坏 JSON / 数组 / null / 标量返回 400、超 8MB body 返回 413 且不改文件，`interpretRequestBody` 带对应错误 `code`；P2-4 部分挂载失败后关闭开关显示「仍有 N 个 agent 保持限制至重启」；P2-5 非对象 JSON 配置 `corrupt:true` 且 POST 可恢复干净配置。变异自证不碰仓库源码。自带 **12 组**临时副本 / 内存变异自证（M1/M1b/M1c/M2/M2b/M3/M3b/M3c/M4/M4b/M4c/M5；含复核发现的「非认领请求 finally 误清 rootMoveInFlight」「默认关闭误报 agents 未就绪」「流式早停早退」三项变异的专项自证）|
| **`selfcheck-mutation-tool-guard`** | **35** | **变异工具自我保护（P0，2026-12-24 新增）**。起因：审计中误用 `import("./meta-mutation-test.mjs")` 触发顶层变异循环，把 `client.js` 留在变异态。守：`meta-mutation-test.mjs` 加 `isMainModule` 主入口守卫（import 只导出 `MUTATIONS` 等函数，不改文件、不注册进程退出钩子、不 exit）、单实例锁（`DSH_MUTATION_LOCK_PATH`，EEXIST 探活、死锁清理）、`.mutbak.<pid>` 与 SIGINT/SIGTERM 先同步还原再退出。测试在子进程验证 import 安全、`--dry-run` 47/47 匹配、活锁拒跑、`restoreFileFromBackup` 恢复；自证用临时目录内「去掉主守卫 + 残留哨兵」副本确认未守卫版会在 import 时跑进 main（exit 1、无 `IMPORTED_OK`），**绝不 import 未守卫的仓库脚本**。全程临时目录与 `runCaptured` |
| **`selfcheck-scope-rename-state-sync`** | **12** | **`/scope/rename` 的 `state.json` 同步失败不装成功（P1-2，2026-12-24 新增）**。假 ctx 真调 `apply()` 与路由：① 正常改名 200 `ok:true` 且 `state.json` 映射指向新 scope；② `state.json` 换成目录制造真实 `EISDIR` 后，库已改名但 state 同步抛错 → 必须 **HTTP 500**、`ok:false`、`partial:true`、`renamed:true`、`stateSynced:null`、`stateSyncError` 非空、error 提 `state.json`，并用 `/entries` 核实库里确已改名；③ `client.js` `doRename` 对 `r.partial === true` 走红字分支（清成功 `wsResult`、刷新列表）且「下一条消息读到新名字」保证语仅在 `stateSynced` 非空时出现；④ 内存变异自证谓词与副本变异验证 200 旧行为必红。USERPROFILE 指向临时目录，不碰真实记忆根 |
| `selfcheck-query-nul` | **40** | **检索词控制符清洗与「空查询不退化成全量」（2026-11-20 新增；2026-12-24 P1-4 扩）**。原 25 条：NUL/C0 控制符清洗不抛 FTS5 `unterminated string`、不误伤中文/英文检索。新增 15 条（25 → 40）：直接调真实 `createDbStore` 的 `listEntries`/`listArchive`，断言非空 `q` 清洗后为 null（纯空格、NUL、NUL+控制符）时返回 `{rows:[],total:0}` 而非全表，`q:""`/缺省仍不筛选、正常词仍命中；故障注入在**临时目录源码副本**删掉两处 `if (!mq) return { rows: [], total: 0 }` 后跑同一判定函数，5 条核心断言必红（顺带补登此前未进本表的该脚本） |
| **`selfcheck-audit-a08-policy-bom`** | **35** | **policy.md UTF-8 BOM 读取链（2026-12-27 A08）**。`readCached` 剥至多一个前导 U+FEFF、心跳/规则定位容忍首行 BOM，不自动改写用户 `policy.md`；覆盖带/不带 BOM 逐字等价、旧句式心跳、双 BOM、磁盘文件字节不变；不碰真实记忆根 |
| **`selfcheck-audit-b09-rules-newline`** | **124** | **`locateRulesSection` 无尾随换行（2026-12-27 B09）**。无尾随换行的 LF/CRLF/BOM 文本插入收尾语后仍在下一行行首；覆盖空规则区、标题在末尾、缩进续行、有后续小节；不碰真实记忆根 |
| **`selfcheck-audit-b10-fallback-utf8`** | **49** | **注入兜底命令 UTF-8 + usageLines 文案（2026-12-27 B10）**。两处兜底命令含 `[System.Text.Encoding]::UTF8.GetBytes`；本机 PS5.1/PS7 用 stub `Invoke-RestMethod` 实跑，断言 `-Body` 为 `byte[]` 且中文不丢；usageLines 不再写「summary、topic 必带」；自证变异会红 |
| **`selfcheck-audit-b08-root-paths`** | **163** | **初始 root 路径守卫（2026-12-27 B08）**。Windows 相对路径/`~foo`、POSIX `~foo` 被拒绝并走自动选址；合法绝对路径、`auto`、精确 `~` 形态放行；模拟平台并覆盖指针/盘符/系统兜底回退；不碰真实记忆根；变异自证 48 红 |
| **`selfcheck-audit-b11-is-inside-realpath`** | **59** | **`isInside` 迁移守卫 realpath（2026-12-27 B11；2026-12-29 R13 补文案断言）**。临时目录真实 junction/symlink 覆盖链接指回 root 内、父目录是链接的不存在目标、反向链接等；验证 `assertNoPathLinks`/`resolveRealPath` 接入 `migrateRoot`/`moveProject`/沙盒判据；R13 起断言错误消息含「链接祖先路径」+ 具体链接路径 +「请改用不含 junction / 符号链接的真实路径」（判定未放松）；不碰真实根 |
| **`selfcheck-audit-a02-moveproject-scope`** | **22** | **`moveProject` 保留 `.scope`（2026-12-27 A02）**。临时目录真实 `createStore`/`moveProject`：改名后 scope≠key 搬家仍保留 `.scope`、自定义字段、`dir`/`movedAt` 更新、`resolveProjectKey` 仍返回旧 scope；变异自证 3 红 |
| **`selfcheck-audit-b12-open-db`** | **75** | **`openMemoryDb` close/WAL/VACUUM 留痕（2026-12-27 B12+C18）**。临时库 + Proxy 注入 6 个初始化步骤失败、锁库/坏库/只读库；每步失败 `close()` 恰好 1 次；WAL 非 `wal` 走 `onWarn`；VACUUM 失败留 diag 不阻止启动；`vacuum-FAILED` 告警提示写明需带 `x-dsh-memory-intent: 1`（2026-12-29 C18 提示补全）；变异自证 |
| **`selfcheck-audit-a09-fts-dirty-update`** | **117** | **FTS 更新路径保护脏行（2026-12-27 A09）**。临时库构造主表有、FTS 无 rowid 的脏行，覆盖 logs/rules/emotion 的 `updateText`/`setTopic` 不抛 malformed 且新词可搜；正常行 delete-insert 不回归；副本变异还原旧逻辑必红；④ 段（2026-12-29 fix-a09-log）：`log` 回调抛错时 `hardDeleteOne`/`purgeByStatus`/`deleteScope` 删除路径仍完成，SQL 异常不吞 |
| **`selfcheck-audit-b13-store-guards`** | **39** | **查重/`setReview`/`hardDeleteOne` 守卫（2026-12-27 B13）**。软删/撤回后同内容可新建、正常重复形状不变；`setReview` 对 logs 明确拒绝、不存在 id 不谎报成功；`hardDeleteOne` 拒绝 archive、四表合法硬删与 FTS 同步 |
| **`selfcheck-audit-txn-nesting`** | **15** | **db-store 事务统一 helper 与嵌套 BEGIN 守卫（2026-12-29 审计复查 fix-txn-nesting）**。① 结构断言（真实源码）：全部 BEGIN/COMMIT/ROLLBACK 收敛到 `beginTransaction`/`commitTransaction`/`rollbackTransaction` 三个 helper（裸 `exec('BEGIN…')` 只许在 helper 内一处），每个开事务函数配对 `rollbackTransaction`；② 真实执行（旧代码必红）：在 `hardDeleteOne` 事务体内注入 `withReadSnapshot` 调用（临时副本），旧代码嵌套 BEGIN 必抛、删除失败，新代码重入标记识别后照常删除；③ 回归护栏：事务中途失败回滚后，快照读（`snapshotScope`）与写事务（`updateText`）仍可用且写入真的落库（防 finally 漏清标记导致后续写静默不提交）；临时副本注入 + `:memory:`，不碰真实源码/库 |
| **`selfcheck-audit-a04-log-5xx`** | **51**（真实源码行为断言；外层 18/0） | **`/log` 内部错误 5xx + 补记 `retryable`（2026-12-27 A04）**。从源码抽真实 `/log` handler、真实 `runBackfillTask` 与真实 `apply()` 路由：库不可用/SQLITE_BUSY/FULL/IOERR/CANTOPEN/READONLY → 503 + `retryable:true`，未预期内部异常 → 500（不再 400），输入错仍 400/413；补记按 `retryable`、`5xx/429` 重试，4xx 不重试；全程系统临时目录，不碰真实记忆根；4 变异自证（M1 红 10 / M2 红 4 / M3 红 1 / M4 红 1） |
| **`selfcheck-audit-a05-log-scope`** | **48**（真实源码行为断言；外层 26/0） | **`/log` 显式 scope 校验与补记无 scope 不入队（2026-12-27 A05）**。从源码抽真实 `/log` handler、真实 `turn/end` 与 `runBackfillTask`：显式 scope 走 `validateLogScopeName`，cwd 分支删 `process.cwd()` 回落并要求 `state.projects[resolved.key]` 已登记；无/非法/未登记 scope 打 `backfill-skip-no-scope` 不入队/不 POST；子进程 `chdir` 验证绝不回落；全程系统临时目录，不碰真实记忆根；6 变异自证（红数合计 26） |
| **`selfcheck-audit-a06-turn-write-accounting`** | **57**（真实源码行为断言；外层 82/0） | **本轮流水写入单一记账入口（2026-12-27 A06；2026-12-29 R17-A06 扩展）**。从源码抽真实 `recordTurnLogWrite`、`/log` handler、标记通道与 `turn/end` 补记判定：标记与 `/log` 共用入口，`/memory append` 成功写库后也接入同一入口（真实会话才记账、未知/非法 sid 不建键、不递增 `logRouteHits`），补记判定只看 `turnLogWrites.wroteCount > 0`，`routeHits` 仅诊断/清理；标记不递增 `logRouteHits`，`/log` 无 sid 打 `log-no-sid` 不建 Map 键；补记不入账；全程系统临时目录，不碰真实记忆根；8 变异自证（含 A06 `/memory append` 统一记账） |
| **`selfcheck-audit-a11-global-rule-kind`** | **88** | **全局规则 kind 统一 `pref`（2026-12-27 A11 / D01 选 A；2026-12-29 补 R10 启动归一失败隔离）**。四段行为级：① `:memory:` 真实 `createDbStore`/`createEntry`/`upgradeToGlobal`/`factsTextSync`/`projectTextSync` —— 全局新建 redline/state 落 pref 且注入可见、项目规则升级后同 UPDATE 置 `scope='__global__'+kind='pref'` 并进入全局注入、幂等 `changed:false`、历史全局非 pref 坏行归一、项目规则不受影响；② 抽真实 `AddRuleForm.submit` 验 payload.kind（全局 pref / 项目保留 / 画像不受影响）；③ 抽真实 `/entry/create` handler 验 diag `kind='pref'` 且 `requestedKind` 保留原值；④ 系统临时目录变异自证 7/7（createEntry、upgradeToGlobal、client payload、diag、打开时归一、查重归一、启动期归一调用）；R10-4 补 `initDbStore()` 归一抛错仍保留库、记 `global-rule-kind-normalize-FAILED`、open 失败先 `close()`；不碰真实记忆根、`memory.db`、`policy.md` |
| **`selfcheck-audit-a01-table-required`** | **60** | **四表独立 id 与写路由强制显式 table（2026-12-27 A01）**。真实源码行为：`findTableById` 返回 `{table,tables,ambiguous}` 仅 `/memory show` 用、歧义提示 `<table>:<id>`；`requireTableForMutation` 守 `/entry/update`、`/entry/delete`、`/entry/status`、`/entry/topic`（单条 + 批量预校验零部分写入）缺 table 一律 400；`/memory show` 支持 `<table>:<id>`、`/memory emotions` 每条带 `emotion#id`、`/memory review` 强制 `table:id` 且 `logs` 三种动作显式拒绝；`db-store.restoreEntry` 单条原子 UPDATE 同时置 `status='active'` + 清 `review/review_note`（缺列/行不存在报错）；5 变异自证全红（M1=5 / M2=1 / M3=2 / M4=3 / M5=2）；内存库 + 临时目录，不碰真实记忆根 |
| **`selfcheck-audit-a14-marker-canonical`** | **444** | **双端唯一标记规范（2026-12-27 A14+C16 / D02·D03 选 A；2026-12-29 R15 复查补齐）**。44 语料 + M1–M14 变异 + 2 清理；双端完整擦除区间逐字一致（`MEM_STRIP_RE` 与 `MEM_MARKER_RE` 的 `match[0]` 相同）；行首严格 `mem-log`（无缩进、不认旧 `mem-fact/note/fix`）、`-->` 后同行正文只剥标记留后文、Tab 注释与 `hasMarker`/快擦/`COMMENT_LIKE` 同口径；未闭合标记遇下一条行首 `^<!--mem-log` 即停（5 捕获组与参数顺序不变）；R15 覆盖流式参数名前缀（topic/summary/keywords 全部非空前缀）、CRLF 标准/无参数/双箭头/紧凑标记；单行紧凑服务端不解析、客户端也不擦，双箭头整段擦；`stripMemMarkers` 顺序 PARTIAL→STRIP→COMMENT_LIKE；M1–M14 全红；全程临时目录，不碰真实记忆根 |
| **`selfcheck-audit-a07-state-degrade`** | **45**（主套件 37/0） | **state.json 损坏 / 读取失败的安全降级（2026-12-27 A07）**。损坏 state（含 BOM/坏 JSON）下 `readStateSync` 抛 `state.json 损坏(...)` 而非吞错，5 调用方 `diag` 并安全降级：`inject-FAILED` 返回非空最小声明段、`assistant-state-FAILED` scope=null 仍 archive+标记且去重键外层 catch 回滚（`assistant-handler-FAILED`）、`user-state-FAILED`、`log-state-FAILED`、`backfill-state-FAILED`；`resolveProjectKey` 防非字符串 cwd/claimed.cwd/dir；`finishInjection` db 不可用去 .md 时代文案；删除不存在 `store.recordEmotion` 死分支（`emotion-write-skipped`/`emotion-write-failed`/`emotion-check-FAILED`）；7 变异自证 7/7（M1 红 2 / M2 恢复旧「catch 退回 `return ''`」变异 红 3 / M3 红 1 / M4 红 2 / M5 红 5 / M6 红 2 / M7 只删 usageLines 指引 红 1）；全程临时目录，不碰真实记忆根 |
| **`selfcheck-audit-a12-scope-rename-state`** | **48** | **`/scope/rename` state.json 同步复用 `collectProjectsForScope`（2026-12-27 A12）**。7 场景：共用 scope 的所有有效登记逐个改、键名撞 scope（key===from 是真实占用者不被覆盖）、改名到已有 scope（合并）不删目标登记、cleanup 不误删任何登记、key===to 才删冗余 `.scope`、`stateSynced` 增 `keys` 并兼容原 key/scope、无关联 state 不变；4 变异自证全红（M1 单 key+break 红 7 / M2 key===from 优先 红 2 / M3 cleanup 误删 红 6 / M4 key===to 不删冗余 红 2）；全程临时目录，不碰真实记忆根 |
| **`selfcheck-audit-a10-client-race`** | **53** | **客户端页签/筛选竞态（2026-12-28 A10）**。真实 `client.js` 在 VM 中加载（假 React hooks + 假 fetch，不启浏览器/服务、不碰真实记忆根），直接点击真实页签与 `EntryRow` 按钮：旧响应乱序不覆盖、切 tab/筛选后旧请求丢弃、失败清空旧列表并显示错误、`payload.table` 不一致不写状态、跨页签加载中旧行保留自己的表且行按钮 disabled/不发请求、修改/停用/删除 payload 带自己的 table、分页与重载回归；5 变异自证全红（M1 去请求号红 2 / M2 去 payload.table 校验红 1 / M3 行表取 TAB_TABLE[tab] 红 4 / M4 不传 busy 红 7 / M5 EntryRow 忽略外层 busy 红 5）；系统临时目录副本，finally 清理 |
| **`selfcheck-audit-a13-emotion-misjudge`** | **54** | **情绪误判（2026-12-28 A13；2026-12-29 R05 扩展 + 收窄）**。`不太` 不再当非否定（「我不太喜欢」不记成爱意）、`谢谢啊`/`真贴心` 不再算反讽、转折权重在 `capScore` 之前并入 modifier、`stripNoise` 引号线性配对；R05 礼貌语反讽信号 3 收窄为**评价型**礼貌语 `真贴心`/`真周到` ∧ `NEGATIVE_CONTEXT` ∧ ¬`RESOLUTION_MARKERS`，道谢/体恤型 `谢谢啊`/`谢了啊`/`辛苦了呢`/`真是辛苦` 不再因负面语境自动反讽（只在 `IRONY_MARKERS` 明确标记时判）；`RESOLUTION_MARKERS` 豁免加否定感知（标记起始位置前 ≤4 字符出现 `还没/没有/并未/不算/谈不上` 等则不算解决）；M1–M10 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-c30-strip-noise-quotes`** | **55** | **`stripNoise` 引号线性配对（2026-12-28 C30；2026-12-29 R18-C30 复查修正）**。长引文后的真实情绪词不再被跨引号配对吞掉，覆盖长引文 + 后续短引号、嵌套/未闭合等语料；R18-C30 复查补偶数引号/两组长引文夹短词（`"长"好开心"长"`）与 >40 字长引文语料，`startAt` 只在奇数引号时才偏移；M1–M9 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-c27-root-move-workspace`** | **81** | **`/root/move` 拒绝目标落在已登记工作区内部（2026-12-28 C27 / D04；2026-12-29 复查补场景 G/H）**。硬约束 14 安全边界：临时目录真实调用覆盖工作区内目标、子目录、大小写/相对路径等拒绝与合法外部目标放行；场景 G：默认数据目录 `<root>/<key>` 目标不再被 C27 报「工作区」错误，改走 `migrateRoot` 根内守卫；场景 H：相对 `dir` 按进程 cwd 解析，与 `migrateRoot` 实际搬移路径一致；M1–M9 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-c33-archive-attachment-placeholder`** | **48** | **只含图片/附件的消息也进 archive（2026-12-28 C33 / D05）**。按决策存带 role 的占位（不存附件本体），覆盖 user/assistant 两侧、纯文本不回归、空内容不写；A07 43/0、`selfcheck-full` 41/0 仅参数/锚点最小适配；M1–M9 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-c26-log-session-guard`** | **83** | **`/log` 会话 sid 守卫与 `backfill` 内部 nonce（2026-12-28 C26 / D07）**。限制 sid 长度/格式、只对真实会话记账、`backfill` 改内部 nonce/专用入口（请求体不再自证）；A04 18/0、A05 26/0、A06 56/0、backfill-accounting 48/0 等既有回归通过（仅夹具/契约适配）；M1–M7 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b01-health-check-completeness`** | **61** | **健康检查完整性（2026-12-28 B01；2026-12-29 复查补场景 E）**。db 不可用也 push `db:readable:{ok:false}`、command register 成功后才置 `registeredCommand`、`routes` 按环境相关预期清单精确比对；dbStore undefined / register 抛错 / 单条 route 注册失败均不漏报；场景 E：`rootIgnoredReason` 非空时条件性追加健康失败项 `config:root-ignored`（正常仍 13 项；非空 14 项、ok=false）；M1–M9 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b02-scope-delete-fingerprint`** | **63** | **工作区清理指纹一致（2026-12-28 B02）**。`status` 与 `arm`/`delete` 使用同形状快照（`minId/maxId`），同一时刻 `status.fingerprint === arm.fingerprint`；覆盖三端一致与指纹变化；M1–M5 变异自证全红；临时目录/临时库 |
| **`selfcheck-audit-b03-entry-topic-update`** | **50** | **`/entry/topic` 与 `/entry/update` 守卫（2026-12-28 B03；2026-12-29 复查补单条 404）**。topic 漏字段/非字符串不再静默清空、非空 topic 走白名单、批量先全量校验再事务、`/entry/update` 无有效字段 400/条目不存在 404、`updateText`+`setReview` 同事务；单条 `/entry/topic` 不存在条目同样 404（与批量/`/entry/update` 同口径）；A01 60/0（夹具补 `normalizeEntryTopic` 等）；M1–M10 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b04-danger-routes-complete`** | **180** | **危险路由清单补齐（2026-12-28 B04；2026-12-29 R12 方法级）**。`DANGER_ROUTES` 补入 `/entry/update`、`/entry/status`、`/entry/topic`、`/heartbeat`，用「所有非 `/log` 写路由必须在该集合」遍历断言，`/log` 仍排除；R12 起从真实 `index.js` 抽出 `checkDangerIntent`：GET/HEAD/OPTIONS 无头放行、写方法无头 403、有头放行，403 文案不含「不可逆」，`/scope/delete/status` 补只读方法白名单（写方法 405）；只读允许清单逐条对回真实路由表（替换原「查测试自己常量」的恒真断言，M15）；M1–M15 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b05-root-move-edit-failure`** | **38** | **`/root/move` 配置写失败不回滚（2026-12-28 B05；2026-12-29 R01/D-R01b）**。`migrateRoot`/`rebindDbStore` 成功而配置没写成（`editor`/`entry` 缺失或 `editor.edit` 抛错）时继续用新根，返回 `200 + ok:true + configWritten:false + needsRestart:true` + 四要素 warning（含「不要删除目标目录」），不出现 `sourceIntact`/「你的记忆没有动」；验证新根可见、继续 `/log` 落新根、模拟重启走指针；M1–M7 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b06-scope-encoding-validation`** | **110** | **注入示例 scope 编码 + Markdown 转义 + 名校验（2026-12-28 B06）**。注入里 `search`/`archive` 示例改用 `encodeURIComponent(scope)`，Markdown 标题/注释中的反引号、`<`/`>`、控制字符被转义；新增 `validateScopeName`（委托 `validateLogScopeName`）用于 `/scope/rename` 等；`client.js` 上限 60 → 128；M1–M11 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b07-dir-perms-verify`** | **94** | **`dir-perms.mjs` 权限校验加固（2026-12-28 B07；2026-12-29 R19 紧急性授权只授当前用户 F）**。`verify===null`（icacls 失败/超时）返回 `DEGRADED` 不再报 `APPLIED`；`canRead` 真正打开读 1 字节/列目录；内置组改用 well-known SID；新增 `hasLooseAcl`（SDDL 判据）；R19 起断言紧急授权参数为 `${USER}:(OI)(CI)F`、不含 AU/BU/WD；M1–M5 变异自证全红 |
| **`selfcheck-audit-b14-collect-turn-texts`** | **74** | **补记取文本限定本 turn 且只认真实用户（2026-12-28 B14）**。新增 `turnTextSnapshots`，pre-step 记 `{turn, fromSeq}`，`collectTurnTexts(session, turn, endSeq)` 按 `[fromSeq, endSeq)` 取文本且 user 只认 `source.kind==='user'`；不再拿全 session 最后一条 user 消息，合成来源不再混入补记；M1–M8 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b15-memory-search-scope`** | **33** | **`/memory search` 未登记项目不退化跨项目（2026-12-28 B15）**。解析不到已登记项目时返回明确 `error` 不检索，提供显式跨项目入口（`/memory search!`）；不再传 `projectName=null` 静默跨项目；M1–M7 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b16-readonly-routes-503`** | **59** | **库不可用时只读路由统一 503（2026-12-28 B16；2026-12-29 R07 补 `/stats-breakdown`）**。`/entries`、`/entry`、`/archive`、`/persona-check`、`/search`、`/scope/list`、`/stats-breakdown` 七条路由库不可用统一 503 + `{ok:false,error}`，`/scope/list` 不再伪装 `{ok:true,scopes:[]}`；`/search` 的 topic 400 仍优先；`selfcheck-route-hardening` E5 断言最小适配（101/0）；M1–M9 变异自证全红 |
| **`selfcheck-audit-b17-session-map-cleanup`** | **97** | **会话/按轮 Map 生命周期清理（2026-12-28 B17）**。新增 `cleanupSessionTurnState`/`capSessionTurnMaps`，pre-step/turn-stopping/turn-end/session-disposed 清理，7 个 Map 有上界；取消/abort 轮不再污染下一轮；A05/A06/B14 夹具补参数；M1–M11 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b18-heartbeat-status`** | **25** | **收尾语状态判定补齐（2026-12-28 B18）**。heartbeat 增加 `configured`/`lastHeartbeatLast`，未配置时不再每轮误报 `missing`；`count===1` 但不在末条时判 `misplaced`；已配置且 0 处仍报 `missing`；M1–M7 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-b19-user-archive-turn`** | **32** | **user 侧 archive 行带本轮 turn（2026-12-28 B19）**。user archive turn 优先取 `currentTurn.get(sid)`，取不到回退 `message.turn`/null；user/assistant 行按 turn 配对；C33/A07 夹具补 `currentTurn`；M1–M8 变异自证全红；不碰真实记忆根 |
| **`selfcheck-audit-c35-icacls-partial-apply`** | **89**（R09 子套件 20/0） | **`icacls` 部分生效回读与回滚（2026-12-28 C35；2026-12-29 R19/R09 扩展）**。`icacls` 非 0 退出后回读 ACL：未变则核实、已变则重试、快照 `/restore` 尽力回滚，detail 如实记录；R19 起紧急授权只授当前用户 F（不含 AU/BU/WD）；R09 起 `detail` 透传到 `permsReport`/`migratedPermsNote` 与 `dir-perms-degraded`/`root-migrate-perms-degraded` 两处 diag，`logger.warn` 带 rollback/restored 摘要；R09 复查起重试/回读成功（APPLIED + detail）也分别进 `dir-perms-recovered`/`root-migrate-perms-recovered`（隔离夹具 + 整包临时副本）；M1–M7 + M-R09-1–5 变异自证全红 |
| **`selfcheck-audit-a03-migration-transaction`** | **87** | **根目录迁移事务化（2026-12-28 A03；2026-12-29 复查补 S5a–S5d / M9–M11）**。`migrateRoot` 自持 `serialize`，prepare → journal → 同步 rebind → flush 窗口写 → state → pointer → setRoot；新增 `persistMigrateJournal`/`recoverMigrateJournal`（apply 启动）/ `flushMigrateWindowWrites`/`replayMigrateItems`，`noteMigrateWindowWrite` 以旧库行 id 为幂等键；窗口内 409 路由（`/scope/delete/delete`、`/scope/rename`、`/purge`、`/vacuum`、`/entry/{update,create,delete,topic,status,upgrade-global}`、`/heartbeat`）、`/memory review` 拒绝、`/log`/标记通道/`/memory append` 写穿+记账；db-store 支持显式 id 且无 schema 改动；`selfcheck-migrate-window`（note 计数 4→6、rebind 锚点）与 A01/A06/A11/B03 沙箱夹具最小适配；S5 拆为 S5a–S5d（journal 恢复的调用序/间距判定搬进 `apply` 函数体内，阈值 1500 字符；M9–M11）；M1–M11 变异自证全红（连续 3 次稳定）；`/root/move` 的 config editor 写入仍在 `serialize` 锁外（R01 起不再回滚，保持 B05 语义，已记录风险） |
| **`selfcheck-audit-c01-truncation-hint`** | **20** | **非流水页截断提示（2026-12-28 C01）**。`/entries` 非流水页仍 `limit=300`；`payload.total > entries.length` 时显示「已加载 N / 共 M 条（已截断：仅加载前 N 条）」，未截断沿用 `共 N 条`；不承诺 `/memory search`（emotion 不参与检索）；logs 分页文案/参数不变；M1–M6 变异自证全红；VM 真实 `client.js`，不碰真实记忆根 |
| **`selfcheck-audit-c02-page-clamp`** | **38** | **删除后页码回收（2026-12-28 C02）**。`total` 缩小时把越界 `page` 钳到最后一个合法页并重载，页码收敛只触发一次；分页控件条件含 `page > 0`（`total===PAGE_SIZE` 时不再消失）；A10 请求号/视图契约不变；覆盖 `total 31→30`、`91→90` 多页场景；M1–M5 变异自证全红 |
| **`selfcheck-audit-c03-scope-selection`** | **44** | **scope/logScope 选择失效校验（2026-12-28 C03）**。`scope` 只在规则页、`logScope` 只在流水页且 entries 就绪（规则页还要等 knownScopes 拉取结束）时按新选项集校验；改名/清理/删空后失效选择回默认并重载，合法选择/加载中/空选项不误重置；M1–M4 变异自证全红 |
| **`selfcheck-audit-c05-loadinfo-error`** | **27** | **`/state` 读取三态（2026-12-28 C05）**。`loadInfo` 区分加载中/失败/成功并可显示原因（HTTP 非 2xx、JSON 解析失败、`ok:false`、网络异常）；已加载时刷新不闪回「尚未运行」；失败后成功刷新清错；`infoSeq` 防旧响应；M1–M6 变异自证全红 |
| **`selfcheck-audit-c06-heartbeat-bytes`** | **70** | **收尾语按 UTF-8 字节限额（2026-12-28 C06）**。`/state` 暴露 `heartbeatMaxBytes: HEARTBEAT_MAX_BYTES`；客户端移除 30 个 UTF-16 `maxLength`，用 `TextEncoder` 字节计数/提示并从 `/state` 取限额，超限不发 POST、上限未就绪暂停保存；26/27 汉字与 20/21 emoji 边界、服务端 `writeHeartbeat` 闸门；M1–M9 变异自证全红（9 变异） |
| **`selfcheck-audit-c07-dirname-placeholder`** | **24** | **根目录占位符由 `info` 派生（2026-12-28 C07）**。`rootPlaceholder(info)` 动态生成占位符，`/state` 未就绪给通用文案，不再硬编码旧/新目录名；`rootDraft` 回填不变；M1–M4 变异自证全红 |
| **`selfcheck-audit-c09-confirm-reset`** | **119** | **二次确认态随预览/武装失效重置（2026-12-28 C09）**。改名/清理的输入变化、取消预览/武装、重新预览/武装、武装过期/解锁超时、换 scope/锁定同步清 `*Confirming`；确认卡片以当前有效 `wsPreview`（canRename/from/to 匹配）或 `cleanupArmed + sc` 为渲染前提，`doRename`/`doCleanup` 早退兜底；M1–M5 变异自证全红（M5 为 R14-A12 成功提示列 `stateSynced.keys`） |
| **`selfcheck-audit-c11-action-message`** | **52** | **操作提示不被 `load()` 清掉（2026-12-28 C11）**。`load()` 自己的读取错误带 `source:'load'`，成功只清这一类；EntryRow/表单等操作的 ok/err 提示保留；load 失败仍覆盖旧消息；A10 失效响应不改 message；M1–M5 变异自证全红 |
| **`selfcheck-audit-c12-domcontentloaded-cleanup`** | **30** | **卸载移除 `DOMContentLoaded` 监听（2026-12-28 C12）**。回调引用保存 → cleanup 用同一引用 `removeEventListener`、置 `disposed`；`start()` 有 disposed/started 守卫（迟到/重复触发不建第二个 observer）；覆盖未触发卸载、body 立即启动、先触发再卸载、监听移除失效的第二层防线、卸载后重载；M1–M6 变异自证全红（含变异与收尾共 40/0） |
| **`selfcheck-audit-c20-codepoint-budget`** | **99** | **码点预算截断与 summary 兜底对齐（2026-12-28 C20）**。`joinWithBudget` 按码点截断（`truncateUtf8Bytes`），省略标记/换行/省略号计入预算，单条超长与 0/极小预算不超限不崩；`updateText` 新兜底按码点取前 40 字符（对齐 SQLite `substr(text,1,40)`），并兼容旧 JS `slice(0,40)` 历史兜底，手写 summary 不动；M1–M6 变异自证全红；临时库测试 |
| **`selfcheck-audit-b04-enhancements-get-intent`** | **19**（变异 7/7） | **增强页 / 只读 GET 意图头行为（2026-12-28 B04；2026-12-29 R12 方法级改写）**。R12 起 `checkDangerIntent` 只对写方法要求意图头：GET 无头 200 / POST 无头 403 / POST 有头 200（`/enhancements` 与 `/scope/delete/status` 三态）；硬约束 `POST /heartbeat` 无头仍 403；真实 `client.js` VM 验证 GET 带头、两个开关恢复渲染（保留为 harmless 客户端一致性约定）；M1–M7 变异自证全红 |
| **`selfcheck-audit-c25-project-move-guards`** | **42** | **`/project/move` 拒绝 UNC + project 精确匹配（2026-12-28 C25）**。`moveProject` 与路由在任何文件系统/state 变更前拒绝 `\\`、`//` UNC 目标；`project` 与 `state.projects` 精确匹配，不再 `slugify` 改写键，不存在键返回 400 且无幽灵条目；覆盖空项目目录 + UNC、正常搬家、中文/空格/长 hash 键；M1–M9 变异自证全红；临时目录/临时库 |
| **`selfcheck-audit-c24-unlock-token-invalidation`** | **55**（真实源码 34/0） | **解锁门关锁作废旧令牌（2026-12-28 C24；2026-12-29 R08 扩展）**。`createUnlockGate` 新增 `onLock`：手动 lock 与超时自动锁都清令牌；`/unlock` 每次重新解锁前也清旧令牌；覆盖「解锁→武装→超时→重新解锁→旧令牌 `/delete` 被拒且无删除」、手动 lock、正常流程、一次性、跨 scope 指纹、`initial:true`；R08 起 `/arm` 与 `/delete` 在 `readBody` 后复查解锁到期，锁定返回 403 且不消耗令牌；M1–M5 变异自证全红；真实路由 + 临时库 |
| **`selfcheck-audit-c31-count-heartbeat-occurrences`** | **31** | **`countHeartbeat` 按出现次数统计（2026-12-28 C31）**。同一行 2/3 处收尾语分别计 2/3，保持空行、竖线引用行与 `>` 引用行跳过及空配置 `null`；真实 B18 判定同行两处报 `duplicated`（非 `ok`）、`/log` 的 `log-heartbeat-in-text.hits=2`；M1–M4 变异自证全红 |
| **`selfcheck-audit-c21-list-scopes-contract`** | **20** | **`listScopes` 与 `/entries` 的 scopes 契约（2026-12-28 C21）**。`profile`/`emotion`/`archive` 的 `listScopes` 返回 `[]`，未知表抛「未知的表」不回落 `rules`；`/entries` 对 profile / emotion 返回空 `scopes`（rules/logs 仍正确），非法 table 仍 400；客户端消费面保持兼容；M1–M6 变异自证全红；临时库/临时根 |
| **`selfcheck-audit-r03-log-scope-guard`** | **36** | **R03 流水 scope 守卫（2026-12-29 A07×A05）**。`requireLogScope` 拒绝空/非字符串/`__global__`；`appendLog` 默认过守卫、内部 Symbol legacy 通道仅 journal/测试窗口；标记通道 state 损坏跳过 appendLog、archive 仍写、不记账；`/memory append` 无效 scope 返回 error；`/log` 纵深守卫；3 变异自证全红。 |
| **`selfcheck-dir-perms`** | **120** | **记忆目录 / 数据库文件权限收窄（2026-12-04；2026-12-29 R19/R09 扩展）**。四类判据（失败降级不抛 / 改完仍可读 / 确实收窄 / 发布不漏文件）+ R1–R5 反向验证；R19 起 R3 的降级夹具断言 ACL 不含 AU/BU/WD（紧急授权只授当前用户 F）；R09 起补 4 条静态协同断言（`permsReport`/`migratedPermsNote` 均带 `detail`，两处 diag 原样传对象）；不碰真实记忆根 |
| **`selfcheck-audit-r11-root-pointer-mismatch`** | **20**（基线；变异自证 13/0） | **启动期「指针根 ≠ 配置根」可观测性（2026-12-29 R11；复查补告警文案与大小写比较）**。父子进程隔离临时 HOME/USERPROFILE/DSH_HOME：配置根与指针根不一致时 `diag('root-pointer-config-mismatch', { configRoot, pointerRoot, root })` + `logger.warn`（如实说明指针已回写、告警引用启动前快照）；`/state.pointerRoot` 正确；两一致/无指针时不告警；Windows 下仅大小写不同不误报；不改选址优先级；内嵌变异自证 M1–M4（去 mismatch diag / 去 `logger.warn` / `/state.pointerRoot` 缺失 / `sameRootPath` 退化成大小写敏感比较），4 变异、7 个预期红点全红；整包临时副本，不碰真实源码 |
| **`selfcheck-client-fmttime-dst`** | **18** | **`client.js` 的 `fmtTime` 夏令时日期差（2027-01-02）**。从源码抽真实 `fmtTime`，在子进程显式 `TZ=America/New_York`（2027 春/秋切换）与 `Asia/Hong_Kong`（无 DST 对照）执行，覆盖昨天/前天/当天/跨年/跨日边界/空与非法输入；3 个临时副本故障注入（回退旧本地午夜相减、昨天分支错位、关闭 `sameYear`）均 exit=1；不碰真实记忆根 |

> **哪些不需要 DSH**（2026-11-15 实测：清空 `DSH_BASE` / `DSH_WEB_URL` 后全跑，
> 只有 3 个失败）：**硬依赖只有 `tool-e2e-memory` / `selfcheck-entry-by-id` /
> `selfcheck-paging` 这 3 个**。另外 4 个会读环境变量但缺省时自动跳过 HTTP 段、以 0 退出：
> `selfcheck-archive`（存储层 36 项照跑，加 `--no-http` 效果相同）、
> `selfcheck-breakdown`（存储层 18 项）、`verify-injection-consistency`（纯源码文本断言）、
> `selfcheck-log-alive`（2026-11-16 实测：打印「跳过：没有 DSH_BASE」并 exit 0）。
> 其余全是纯静态或自建临时库，插件没跑也能验证。
> ⚠️ `selfcheck-log-alive` 跳过后**等于没查流水** —— 它守的就是「通道还活着」，
> 所以流水相关的排查必须在 `DSH_BASE` 有值的前提下跑，别把跳过当通过。

## 0.01 完整自检（`audit-full`）—— 阶段性的全面体检

**平时不用。** 日常改代码走 §0 的全量回归就够；这个用于「准备动大手术」
或「很久没体检」时。**由人决定时机，脚本不自己触发。**

```powershell
# 全跑（含 D 段回归，最慢）
& $node _dbpreview\audit-full.mjs

# 只打结论（给模型读，省 token）
& $node _dbpreview\audit-full.mjs --brief

# 跳过 D 段（秒级）
& $node _dbpreview\audit-full.mjs --no-deep
```

### 它和第 7 轮「9 个子代理逐行读 9736 行」的关系

**不能替代逐行审阅。** 说清楚差别：

| | 第 7 轮逐行审查 | `audit-full` |
|---|---|---|
| 成本 | **O(全部行数)** ≈ 13 万 token，每次重付 | **O(规则数)**，秒级 |
| 能发现 | 形态问题 **+ 语义问题**（方向写反、加成顺序错） | 只有**形态**问题 |
| 语义问题 | ✅ | ❌ 但会**指出确切位置**（C 段） |

它的真正价值：**把「读全部代码」降级成「读可疑的那几处」。**
2026-11-16 实测，`--brief` 输出 **148 字节（≈42 token）**，
而第 7 轮读四个文件是 **458 KB（≈13 万 token）**。

### 四段

| 段 | 查什么 |
|---|---|
| **A** | 4 文件 `node --check`、包名一致、`source.kind` 带包名、**没注册工具**（硬约束 1/3） |
| **B** | 9 条静态规则扫描；先跑规则自检，再与基线比对 |
| **C** | 语义类待看 —— 只打印位置与判据，**不判定、不判红** |
| **D** | 调 `run-all` 全量回归 + `meta-mutation-test --dry-run`（`--no-deep` 跳过） |

### B 段的三种状态

| 状态 | 含义 | 判红 |
|---|---|---|
| 🔴 新增 | 规则命中，基线里没有 | ✅ 是 |
| 🟡 已知 | 基线里登记过 | ❌ 否 |
| 🟢 已修复 | 基线里有、这次没命中 | ❌ 否（提示可以删条目） |

**只有新增命中判红。** 否则 29 条已知未修每次都红，跑两次就没人看了 ——
那和「全绿」是同一种失效。

### ⚠️ 规则必须自带失败测试（最重要的设计）

本项目反复踩过同一类坑：`reportBudget` 静默失效两天、变异测试把 `SKIP`
当通过、`check(name, true)` 恒真断言。**静态规则集是同一风险的高发区**：
正则写歪 → 什么都抓不到 → 输出「新增 0」→ 看起来一切正常。

所以 `audit-rules.mjs` 里**每条规则必须带两个样本**：

| 字段 | 要求 | 抓不到/误抓的后果 |
|---|---|---|
| `mustCatch` | 一条已知有问题的代码，scan **必须**抓到 | 规则失效（静默漏报） |
| `mustMiss` | 一条已知没问题的代码，scan **必须**放过 | 规则过宽（假警报） |

`audit-full` 每次都会先跑这一步。**任何一条规则失效即判红**，
绝不允许「规则坏了但输出看起来正常」。

### 维护基线

```powershell
# 把当前命中生成成基线条目（全部标 TODO），然后逐条填 note
& $node _dbpreview\audit-full.mjs --adopt
```

`audit-baseline.mjs` 里每条的 `note` 必须能回答「为什么不修」或「什么时候修」，
分三类标注：

- `【待修】` 确认是缺陷，排进某批
- `【设计】` 刻意如此，写明为什么
- `【误报】` 规则形态匹配但语义安全 → **应改进规则**，别长期靠基线压着

> ⚠️ **不要为了「跑绿」批量往基线里塞条目。** 答不出「为什么不修」的，
> 说明该去修代码。
>
> ⚠️ 基线用**行内容 + 唯一上下文**的指纹，不用行号 —— 行号会漂移，
> 用行号的基线第二天就全废且是静默失效。2026-11-16 实测踩到：
> 9 个写路由的 `await readBody(req)` 行内容完全相同，只按行内容算指纹
> 会 9 处共用同一个 hash → 修好一处另外 8 处一起显示「已修复」。
> **这和「变异锚点必须唯一」是同一个病。**

### 当前基线（2026-11-16）

29 条，全部来自第 7 轮审查：待修 14 / 设计 13 / 误报 2。
9 条语义待看（C 段）。**`audit-full` 全绿 ≠ 代码没问题** ——
它只证明「已知的形态类问题没有新增」。

## 0.05 测试能力自检：这些测试真的管用吗？
**只看断言数量没有意义。** 这个项目曾经有 112 条断言全绿，而
`reportBudget` 从 1.0.0 起就没有调用点（功能静默失效两天没人发现）。
断言测的是「符号还在文件里」，不是「行为对不对」。

所以有两个 meta 工具，定期跑一次。

### `meta-mutation-test.mjs` —— 改坏代码，看测试红不红

**⚠️ 这是唯一会修改生产文件的工具。跑之前先读下面「三项保护」。**

```powershell
# 先看一眼会改哪里（不动文件，安全）
& $node _dbpreview\meta-mutation-test.mjs --dry-run

# 真的跑（会临时改坏生产文件）
& $node _dbpreview\meta-mutation-test.mjs
```

做法：对每个变异点，备份 → 注入一处语义改变 → 跑全量回归 → 恢复。

| 结果 | 含义 |
|---|---|
**KILLED** | 有测试红了 → 这个变异被抓住，测试有效 |
**SURVIVED** | 全绿 → **测试盲区**，改坏了没人管 |
**ERROR** | runner 自己崩了 → **本次结果无效**，先修工具 |
**SKIP** | 变异点没匹配上源码（源码变了）→ 更新 `MUTATIONS` |

⚠️ **必须区分 KILLED 和 ERROR。** 2026-11-15 首版用
`execSync('node ...')`，而本机 node **不在 PATH** —— 每个变异都执行失败，
却全被判成 KILLED，报出「100% 杀伤率」。那是假绿：结论完美，证据是空的。
现在用 `process.execPath`，且解析不出 `TOTAL=/FAIL=` 就记 ERROR。

#### 三项中断保护（2026-11-15 补）

这个工具靠 `try/finally` 恢复，但**进程被 kill 时 `finally` 不一定执行**。
所以加了三项：

| 保护 | 行为 |
|---|---|
① **启动查 `.mutbak` 残留** | 有残留就**拒绝运行**并提示手动恢复 —— 残留说明生产文件可能还是被改坏的状态，此时跑会把坏文件当成「原文」备份，把问题固化 |
② **恢复后校验 sha256** | 恢复完重新读文件、与原文 hash 比对，不一致就**抛错并打印 `git checkout -- <文件>`** 。（此前注释声称「验证 hash 一致」，代码里却没有校验 —— 一句没兑现的承诺） |
③ **`--dry-run`** | 只列出每个变异会改哪个文件、哪个片段、是否匹配，**不改任何文件**；**全匹配 exit 0，有任何一个未匹配 exit 1**（2026-11-16 改：原来无条件 exit 0，于是锚点失配在自动检查里完全看不见） |

**仍然要求：`git status` 干净时才真跑。** 当前工作区若有大量未提交改动，
中断后改坏的内容会和未提交改动混在一起分不清（⑩ §三.⑦ 的教训）。
`--dry-run` 可以随时跑，不受这条限制。

**当前基线（2026-11-20）：47 个变异，KILLED 47 / SURVIVED 0 / SKIP 0 / ERROR 0**（锚点 47/47 全匹配），
杀伤率 100%。

> 2026-11-20 新增第 69 个脚本 `selfcheck-show-inactive-wire`（17 断言）：
> 用户实报「停用一条规则后，勾选『显示已停用的』看不到」。
>
> **根因是前后端接缝断了**：后端 2026-11-16 就改好了（`includeAll: q.get('status') === 'all'`），
> 前端却只有「不勾」那一支（`if (!showInactive) params.set('status','active')`），
> 勾选时什么都不传 → 后端回落 `active` → 停用条目永远列不出来。
>
> **为什么之前没有任何脚本抓到**：
> · `audit-rules.mjs` 那条规则守的是**后端**，后端是对的 → 一直绿；
> · `selfcheck-full.mjs` 只核对依赖数组里**有没有** `showInactive`，
>   不核对**它的值有没有真的被用上**。
>
> 这是「两端各自的测试都绿、接缝是断的」的典型。判据：
> **一个跨两端的约定，有没有一端在测试里被验证过它真的传了？**
>
> ⚠️ 写这个脚本时又踩了一次「断言命中注释」：修复时把旧写法留在注释里作对照，
> 第一版断言直接匹配原文 → 假红两条。现在统一 `stripLineComments()` 后生效。
> **注释里的代码不算代码** —— 这与 2026-11-19 `writeUsesBlockRe` 那次是同一个坑。

> 2026-11-20 新增 4 条（脚本 64→68，变异 42→47）：
>
> | 新脚本 | 断言 | 守什么 |
> |---|---|---|
> | `selfcheck-write-miss-crosscheck` | 26 | 漏记判据本身：`turn-未记流水` 不许用 `wroteMemory`、`write-streak-check` 必须带 sessionId、纯思考轮也要计数 |
> | `selfcheck-workspace-script-sync` | 21 | `log.ps1` 版本漂流：内容不一致必须覆盖（旧实现只看 `exists()` 永不同步） |
> | `selfcheck-heartbeat-parse-replace` | 35 | 收尾语解析器四句式 + `replaceFile` 的失败回滚（任何分支都不许让文件消失）|
> | `selfcheck-schema-assert-pointer` | 46 | `assertSupportedSchema` 递归校验 + `pointerPath` 路径形状（含 homedir 抛错分支）|
>
> 四条都用 `extract()` 抽**真实源码**求值，不是抄一份；
> 都带反向自证（改坏对应实现 → 断言必须红）。
> 补它们的原因是**覆盖扫描发现四处零覆盖**：
> `grep parseHeartbeatFromPolicy / replaceFile / ensureWorkspaceScripts / pointerPath _dbpreview/`
> 当时全部 0 命中 —— 而它们分别守着「每轮注入的收尾语」「用户 policy.md 的最后一道保险」
> 「写流水脚本能不能自动更新」「用户自定义记忆根会不会静默丢失」。
>
> ⚠️ `selfcheck-heartbeat-parse-replace` 的 B 段尤其值得留：
> `replaceFile` 的回滚路径**正常跑一万次都不会执行**（只有 Windows 上目标文件
> 被占用才走），那条路径写错就会让用户的 `policy.md` 凭空消失。

> 2026-11-20 新增第 71 个脚本 `selfcheck-miss-audit`（36 断言）：**真实漏记数据的统计口径**。
>
> 背景：「04:00 后 18 轮漏记」这个数字当天是**临时脚本算的、跑完就删** → **无法复现**。
> 下次谁觉得可疑都得重新手写统计，而数字一旦不同，说不清是「数据变了」还是「口径变了」。
>
> 现在有夹具（`_dbpreview/fixtures/`）：
> - `turns-2026-11-20.txt` —— 181 行 / 26,885 字节，**逐字节冻结**的日志切片，带 sha256；
> - `turns-2026-11-20.expected.json` —— 已知答案 + 每个数字的来历。
>
> 记的是**四个实测过的串账陷阱**（每一个都真会算错）：
>
> | 错法 | 会算出 | 正确 |
> |---|---|---|
> | 只按 turn 号聚合（turn 每会话各自从 1 数起） | 27 行 / 漏 19 | 25 / 18 |
> | 配对键用 ts 而非 `(sessionId, turn)` | 配对仅 8/62 | 36 |
> | 把无 `sessionId` 的老行并进会话口径 | 20 行老行混入 | 单列 |
> | 拿 `turn-end` 当分母 | 26 轮「没结算」被当「漏记」 | 分母只来自 streak |
>
> ⚠️ **它守的是统计口径，不是「模型该不该写流水」** —— 后者是模型行为，回归测不了。
> ⚠️ 顺带纠正交接单一处自相矛盾：**窗口是 25 轮 / 漏 18**（交接单写「24 轮 / 18 漏」，
> 而 31–54 那 24 轮里 17 漏）。第 18 个是 turn 55。
> ⚠️ 写这个脚本时我自己连踩三处，全部写进脚本注释：注入打到守卫行之前、
> 锚点打在窗口内（那里**只有一个会话**，变异天然无效）、`streakTs` 的 TDZ
> （`node --check` 查不出）。

> 2026-11-20 新增第 72 个脚本 `selfcheck-client-local-date`（21 断言）：**前端日期筛选必须是本地日期**。
>
> 用户实报：「你还是把服务器时间和本地时间算成两天」。实测（本地 05:23，UTC 还是前一天）：
>
> | 按钮 | 修复前 | 应为 |
> |---|---|---|
> | 「今天」 | `2026-11-19` | `2026-11-20` |
> | 「近 7 天」to | `2026-11-19` | `2026-11-20` |
> | 「近 7 天」from | `2026-11-12` | `2026-11-13` |
>
> 表现不是「差 8 小时」，是**点「今天」筛出昨天** —— 当天流水一条看不见，
> 反而显示 11-19 的 520 条（11-20 实际 411 条）。
>
> **根因**：`client.js` 三处用 `toISOString().slice(0,10)`，而 `toISOString()` **永远输出 UTC**。
>
> **为什么躲过了所有既有测试**：那个 bug 在 `client.js`，而回归里**没有任何东西执行它**
> （浏览器模块，Node 里跑不了 `__ModuleLoader__`）。既有测试全在测后端 —— 后端
> `nowIso()` / `localDay()` / `diagTimestamp()` **早就是本地时间，一直是对的**。
> **后端对、断在前端**，与 `selfcheck-show-inactive-wire` 同型。
>
> ⚠️ 关键做法：**假造一个「本地与 UTC 不同日」的时刻**再断言。若拿当前时间跑，
> 08:00 之后本地与 UTC 同一天，bug 与修复表现完全一样 —— 断言会绿，却什么都没证明。
> 故障注入实测：把实现改回 `toISOString` → **5 条同时变红**，数字与实报一致（19 / 19 / 12）。
> ⚠️ 所有「不许出现 `toISOString`」的断言都先 `stripComments()` ——
> 修复时**故意把旧写法留在注释里作对照**，直接匹配原文会假红。

> 2026-11-20 新增两个脚本 `selfcheck-backfill-base-url` / `selfcheck-backfill-accounting`
> （各 36 断言，脚本数 73→75）：**补记（漏记自动补写）整条链**。
>
> ### 为什么它们现在才存在
>
> 补记从「子代理」重写成「`prepareCall` 直连模型」之后，整块代码
> （`resolveLocalBaseUrl` / `runBackfillTask` / `generateBackfillText` /
> `enqueueBackfill` / `pumpBackfill` / `collectTurnTexts`）**一条回归都没有**。
> 实测确认：`_dbpreview/` 里 `backfill` 的命中是 **0 处**。
>
> 更糟的是 `verify-functions` 也兜不住它们 —— 但那**不是**因为「箭头函数不在范围内」，
> **而是因为**它只判「有没有人调用」，不判「逻辑对不对」：
> 补记那套确实在符号清单里（2026-11-29 实测 6 个全被 `discoverFunctions` 认出），
> 只是「跑起来对不对」它一个字都说不出。
>
> 于是「补记能用」只活在某一天的日志里（12:56:41 那次手工实测 `id=1253`）。
> 而补记坏掉的表现是**漏记 + 无补记**：日志干净、界面正常、health 全绿，
> 只是那段记忆不存在 —— 硬约束 15 归为**数据丢失**。
>
> ### 它们各守什么
>
> | 脚本 | 守的缺陷 | 当时的现场 |
> |---|---|---|
> | `selfcheck-backfill-base-url` | 根地址解析的三层回退 | `backfill-failed {"reason":"no DSH_WEB_URL"}` 连挂 2 次 |
> | `selfcheck-backfill-accounting` | 补记写入不许污染主会话轮次记账 | 重构引入，**修复前无人发现** |
>
> **第一个的根因值得记**：`DSH_WEB_URL` **不是进程环境变量**。它由 `dsh-web-app`
> 注册进 `shellEnv`，**每次模型 shell 调用时**现算并注入子进程（契约原文：
> 「The namespace is rebuilt for every model shell call」）。所以 `log.ps1`（子进程）
> 读得到，插件进程（Host 主进程）永远读不到 —— 同一台机器上出现分叉。
> 修法是三层回退，且第 ① 层 `webApp.getAdvertisedUrl()` 与 `DSH_WEB_URL`
> **在 asar 源码里是同一个函数**：`const appRootUrl = () => publicUrl ?? ctx.webServer.getOrigin()`。
> 走它等于拿权威来源，不是猜端口。
>
> **第二个是重构引入的**：子代理版 POST 的 sid 是**子会话**的，天然落在另一个键上；
> 换成 `prepareCall` 直连后 sid 变成**主会话**的，于是补记落库那一刻会
> ① 把 `turnActivity.wroteLog` 置 true（下一轮 streak 清零）、
> ② 把 `turnLogWrites` +1（下一轮 `backfill-check` 读到 `wroteCount=1`）。
> **补记越成功，越把下一轮的漏记判据毒掉**，而全程无任何症状。
> 修法是 `/log` 收 `backfill: true` 时跳过记账（库里照写、诊断照留）。（2026-12-28 C26/D07 起 `backfill` 不再靠请求体自证，改由进程内随机 nonce 请求头 `x-dsh-memory-backfill` 识别；「补记不污染主会话记账」语义不变。）
>
> ### 两个关键做法
>
> **① 为了让测试能执行真实源码，先给 `resolveLocalBaseUrl` 加了两个带默认值的参数**
> （`getService = (key) => ctx.get(key)`、`env = process.env`）。
> **生产行为零变化**，但测试从此能抽**同一份函数体**求值，而不是比对字符串。
> 不加的话只能测「源码里有这几个字」—— 那种断言在真正该失败时不会红。
>
> **② 反向守卫与正向守卫同等重要。** 只测「补记不记账」会漏掉反向错误：
> 若拦截条件写成恒真（`body.backfill !== undefined`、漏个 `!`、或整段 `if (false)`），
> 则**所有**正常写入都不再记账 → 每轮都被判「没写」→ 补记对每一轮都触发，
> 既烧配额又把计数彻底废掉。所以第 ② 段专门守「正常写入必须照常记账」。
>
> ### 故障注入实测（5 处，全部变红，还原后 sha256 逐字节一致）
>
> | 注入 | 结果 |
> |---|---|
> | 删掉第 ① 层 `webApp` 分支 | ✅ exit=1 |
> | 把 `env` 提到回退链第一位 | ✅ exit=1 |
> | `tried` 丢掉层名 | ✅ exit=1 |
> | 判定放宽成 `body.backfill !== undefined` | ✅ exit=1 |
> | `runBackfillTask` 不再传 `backfill:true` | ✅ exit=1 |
>
> ⚠️ 写第一个脚本时自己踩了一次「注释里的代码不算代码」：
> 断言「代码里不再裸读 `process.env.DSH_WEB_URL`」第一版只剥 `//` 行注释，
> 而块注释 `/** … */` 里有两处说明性引用 → **假红一条**。
> 修成 `stripComments()` 同时处理块注释，并给剥离函数本身加了自证段。

> **2026-12-14 B1：补记兜底「可重试」实际没有重试路径**（硬约束 15，数据丢失口径）。
> 可重试失败只释放了 key —— 任务早已 `shift` 出队，而同一 `${sid}:${turn}` 的 turn/end
> 只来一次 → 进程生命周期内**永久丢失**，注释承诺的「隔一轮再来」从未存在。
> 修法：重入队 + 延迟再泵（`BACKFILL_RETRY_MAX=2` / `BACKFILL_RETRY_DELAY_MS=60000`，
> 超上限 `backfill-gave-up`）。`selfcheck-backfill-hidden-bugs` 由 43 扩到 **126 断言**，
> 新增 ⑧ 段（源码级 20 + 行为级/前提 42：整段抽取补记机制，假 ctx/假 fetch/假 timer/
> 假时钟跑「重入队 → 延迟再泵 → 上限 → gave-up」全流程）与 ⑨ 段（5 变异，
> **系统临时目录拷贝**、不碰仓库文件：M1/M2 剥两处重入队、M3 拆上限、M4 拆
> `notBefore` 闸门、M5 延迟 kick 变立即 kick，分别红 19/5/9/6/13 条）。
>
> ⚠️ 实现时撞到一个方案没覆盖的坑：**pump 末尾的队尾 kick 会在重入队后 0ms 把任务
> 再泵出来**，「延迟再泵」完全落空。所以 pump 入口加了 `notBefore` 闸门（未到点直接
> return，不占并发位），变异 M4 证明缺了它测试会红。

### `verify-functions` 的死代码检测修过一个盲区（2026-11-20）

`usageOf` 原来只跳过**定义那一行**。于是**在函数体内递归调用自己**的函数
（`assertSupportedSchema` 有两处自递归）被算成「有引用」，**一直躲过检测**。

修法：做括号配对得到函数体范围，落在范围内的引用记为「自递归」，不算外部调用。
修完当天 `assertSupportedSchema` 立刻暴露 —— 它确实零外部调用。

**它是死代码但不删**，已登记 `knownDead` 白名单，理由写在登记处：
它为「注册工具」而写，而硬约束 1 让本插件永久不注册工具；
哪天换认 `tools` 的 adapter，它就是现成的防线。

> 这条的教训与 AGENTS.md 那条同源：**检测器有盲区，而它不会告诉你**。
> 修完之后还要在输出里打印「覆盖边界」，免得下一个人以为全查过了。
>
> ⚠️ **但覆盖边界本身也会写错**（2026-11-29 实测）：当时打印的是「本段只检查
> `function` 声明，`const x = () => {}` 不在范围内」——**后半句是假的**，
> 箭头函数从 `670859b` 起就在扫描范围里。写窄了的免责声明比没有更糟：
> 它让人**不敢依赖一条其实已经有效的检查**，还会误导排障方向
> （拿「箭头函数不在范围内」去解释一个跟箭头函数无关的问题）。
> 现在的边界分三条，其中真正的盲区只剩「箭头函数体内的自递归判不了」。

 > 2026-11-20 新增第 42 条 `fts-query-control-char`：守 `buildMatchQuery` 的控制字符清洗。
> 撤掉那行后 `selfcheck-query-nul` 的三层断言（纯函数 / 真实 FTS5 / 自证）全部变红，
> 磁盘级故障注入实测 **8 条断言失败、exit=1**，还原后 sha256 逐字节一致。
> 它守的是实测复现过的 500：`GET /search?q=a%00b` → `{"error":"unterminated string"}`。

> 2026-11-16 新增第 39/40 条 `message-key-no-session` 与 `message-key-uses-or`：
> 守 `selfcheck-message-key`。前者把去重键里的 `${sid}:` 去掉（跨会话撞键 → 原文永久丢失），
> 后者把 `id === undefined || id === null` 改成 `id ? … : …`（`id=0` 被当成缺失）。
> **这两条是「修复本身也要有防线」的直接落地** —— 去重键修复此前只做了源码事实核对，
> 没有任何断言能区分「有 sid」与「没 sid」的行为差异。
> ⚠️ 锚点必须带 `makeMessageKey` 独有的 `return \`${sid}:` 前缀：只写
> `\`${turn ?? '?'}:${step ?? '?'}\`` 在 index.js 里形态不唯一，变异会静默打错地方
> （见 AGENTS.md「变异锚点必须唯一」）。

> 2026-11-16 新增第 34 条 `policy-template-private-closing`：往 `POLICY_TEMPLATE`
> 里塞回一条默认收尾语，守 `verify-injection-consistency` 段 10 的两条断言
> （模板不含「大肥鱼」/ 模板不含任何默认收尾语行）。
>
> 2026-11-16 新增第 35 条 `policy-sync-heartbeat-lost`：覆盖 `policy.md` 前不再
> 提取收尾语，守 `selfcheck-policy-sync`（升级后收尾语随覆盖丢失）。
>
> 2026-11-16 新增第 36/37 条，守**同一条正则的两次错误版本**（这条线反复过，
> 两个错版本都不能退回去）：
> - `heartbeat-regex-eats-heading`：退回「吞标题」版 —— 会吞掉收尾语后面所有
>   不以 `-` 开头的行（空行 + `##` 标题）。实锤事故：用户 policy.md 一次 GUI
>   保存就从 13850 → 13791 字节、232 → 230 行，**零报错**。
> - `heartbeat-regex-orphan-continuation`：退回「不跟踪续行」版 —— 用户手写
>   折行时替换后留下**孤立的缩进续行**（修前一个时矫枉过正引入的回归）。
>
> 正确形态是只跟踪「缩进续行」：`(?:\n[ \t]+[^\n]*)*\n?`。场景 7 守前者、
> 场景 8 守后者。
>
> 2026-11-16 新增第 38 条 `heartbeat-delete-inlines-regex`：把**删除分支**的
> `current.replace(blockRe, '')` 改成内联另一个正则。这条守的是**测试自身的盲区**，
> 不是产品 bug —— 实测发现：行为测试测的是「blockRe 变量里的正则对不对」，
> 若调用处改用内联正则，blockRe 没变 → 正则层断言全绿，而真正执行的代码已坏
> （该变异在补充源码级断言前是 SURVIVED）。修法是场景 9 里补一条
> 「删除分支必须复用 blockRe」的源码级断言。
>
> 全量真跑已验（38/38 KILLED），生产文件 sha256 与跑前备份逐字节一致。

> ⚠️ **`--dry-run` 必须 N/N 全匹配，有任何一个 ⚠️ 就等于那条防线是空的。**
> 锚点失配时真跑是 **SKIP**，而 SKIP 不计入 KILLED —— 表面上「没红」，
> 实际是那个变异根本没注入进去。2026-11-16 实际踩过：`log-alive-write-broken`
> 的锚点还写着 `appendLog(projectKey, cleaned, ...)`，而「空正文降级写入」
> 那次改动已把实参改名为 `finalText` → 该变异静默失配，流水写入链路无人守。
> **判据**：改过 `index.js` 之后先跑 `--dry-run`，数字必须与变异总数一致。

首轮跑出过一个真盲区：`scrubber-guard` 存活。原因是断言写成
`/isSafeToCollapse\s*\(\s*el\s*\)/`，而函数定义 `function isSafeToCollapse(el)`
**也匹配** —— 把 if 条件里的调用删掉（改成 `true`），断言照样通过。
已改成「打标记语句前 400 字符内必须出现该调用」。

### `meta-audit-coverage.mjs` —— 哪些函数从没被测试执行过

```powershell
& $node _dbpreview\meta-audit-coverage.mjs
```

区分三种状态（这个区分很重要）：

| 状态 | 含义 |
|---|---|
`CALLED` | 测试代码里真的调用了 |
`NAMED` | **只在按名字定位的断言里出现 → 等于没测** |
`NONE` | 完全没出现 |

**当前基线（2026-12-22 实测）：219 个函数，CALLED 129（59%）/ NAMED 61（28%）/ NONE 29（13%）。**
> （2026-11-20 那次是 185 / 104 / 55 / 26；2026-11-16 那次是 154 / 58 / 48 / 48。数字会随函数增删漂，**判据是「NONE 有没有悄悄涨回去」**，不是等于某个数。）

`NAMED` 这一列最有价值：它暴露的是「看起来有测试、实际没有」的假覆盖。

### 补测试的优先级

零覆盖里**优先补纯函数**（无 I/O、无宿主依赖、出错代价高）：

| 函数 | 出错后果 |
|---|---|
`parseJson` | BOM 让裸 `JSON.parse` 抛错，外层 catch 吞成「无数据」→ 记忆突然读不到 |
`isInside` | 迁移/路径判断错 → 数据搬到子目录里 |
`slugify` / `isSafeSlug` | 项目名映射错 / 路径穿越 |
`serialize` | 并发写库互相覆盖（实测丢到只剩 1 条） |

`selfcheck-pure-utils.mjs` 已覆盖前四个（41 项断言），做法是
**从源码抽取函数体执行**（不是复制一份逻辑），源码改了测试跟着变。

---
## 0.1 语法检查

```bash
node --check dsh-fatfishdream-memory/index.js
node --check dsh-fatfishdream-memory/client.js
node --check dsh-fatfishdream-memory/db-store.mjs
node --check dsh-fatfishdream-memory/db-schema.mjs
```

> 若 `node` 不在 PATH，可临时用 `$env:DSH_NODE_EXECUTABLE`（Electron 主程序）+ 
> `$env:ELECTRON_RUN_AS_NODE=1` 当 node 用（适合 `--check` 这类轻量检查）：
>
> ```powershell
> $env:ELECTRON_RUN_AS_NODE = 1
> & $env:DSH_NODE_EXECUTABLE --check dsh-fatfishdream-memory\index.js
> ```
>
> ⚠️ **跑回归不要用 Electron-as-node**：`selfcheck-logps1-output` 在控制台代码页 936（GBK）下会误报 FAIL；全量回归用 DSH 自带运行时 `node.exe`（见本文件开头）或全局 `node`。
>
> ⚠️ **临时脚本用 `write` 工具落盘，不要用 pwsh 的 `Set-Content`**：
> 2026-11-14 实测两次「写完 `Test-Path=True`，node 却报 `MODULE_NOT_FOUND`」，
> 会让人误判成脚本语法错。详见 [`维护手册.md`](维护手册.md) §3。

### 类型检查（基线对比，手动跑）

`jsconfig.json` 已开启 `checkJs`，所以 TypeScript 引擎能报类型错误。改完代码后跑：

```powershell
node _dbpreview\typecheck.mjs                          # 与基线对比；新增诊断 exit 1
node _dbpreview\typecheck.mjs --file client.js --show  # 只看某个文件并打印当前诊断
node _dbpreview\typecheck.mjs --update-baseline        # 确认要接受当前结果后再更新基线
```

- 基线文件：`_dbpreview/typecheck-baseline.json`。按「文件 + TS 编号 + 严重级 + 消息」分组计数、不存行号，所以代码上下移动不会产生假新增；同一组有多条时按条数比较。
- 引擎自动寻找：`--engine <typescript.js>` / `DSH_TYPECHECK_ENGINE` → `$DSH_HOME/tools/lsp-ts/node_modules/typescript/lib/typescript.js`（DSH LSP 用的 TS 5.9.3）→ VS2026 自带 TSServer（经 vswhere 定位）→ 本仓库可解析到的 `typescript` 包。2027-01-02 实测：DSH 的 TS 5.9.3 与 VS2026 的 TS 6.0.0-dev 对同一份 `jsconfig.json` 结果一致。
- **不在 `run-all.mjs` 的 `SCRIPTS` 里**：TypeScript 引擎不是本项目的运行时依赖，其他机器可能没有；有引擎时手动跑，或通过 `--engine` 显式指定。

## 0.5 确认跑的是最新代码

改完代码后，最容易出的错是「文件改了，但运行时还是旧模块」。
三层检查，从弱到强：

### ① 安装是否指向当前源码

```powershell
# 用环境变量取 profile 目录，别写死用户名
$link = "$env:DSH_PROFILE_DIR\node_modules\dsh-fatfishdream-memory"
(Get-Item -LiteralPath $link -Force).LinkTarget
```

应指向**你自己 clone 下来的** `dsh-fatfishdream-memory/` 目录。
如果不是，见 [`维护手册.md`](维护手册.md)：
**junction 会被人重建，profile `package.json` 里的 `link:` 规格才是真相。**
如果是拷贝而不是 Junction，改源码不会影响已安装的副本。

### ② 内容是否一致

```powershell
(Get-FileHash '.\dsh-fatfishdream-memory\index.js' -Algorithm SHA256).Hash
(Get-FileHash "$env:DSH_PROFILE_DIR\node_modules\dsh-fatfishdream-memory\index.js" -Algorithm SHA256).Hash
```

两个哈希必须相同。Junction 安装下这里一定相同，但**不能证明运行时已重载** ——
ESM 模块有进程级缓存，文件变了不代表内存里的模块变了。

### ③ 运行时是否真的重载了（决定性）

对比「源码最后改动时间」和「最后一次 `apply-start` 时间」：

```powershell
$srcTime = (Get-Item 'D:\workspace\dsh-fatfishdream-memory\dsh-fatfishdream-memory\index.js').LastWriteTime
$log = Get-ChildItem 'D:\dsh-fatfishdream-memory\logs\*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$lastApply = (Get-Content $log.FullName -Encoding UTF8 | Select-String 'apply-start' | Select-Object -Last 1).Line
$applyUtc = [datetime]::ParseExact($lastApply.Substring(0,24), "yyyy-MM-ddTHH:mm:ss.fffZ", $null, [System.Globalization.DateTimeStyles]::AdjustToUniversal)
"源码改动: $($srcTime.ToString('HH:mm:ss'))"
"最后加载: $($applyUtc.ToLocalTime().ToString('HH:mm:ss'))"
"已重载: $($applyUtc.ToLocalTime() -ge $srcTime)"
```

`已重载: True` 才说明运行的是最新代码。

**注意**：日志里的时间戳是 UTC，换算本地时间要 +8（东八区）。

**更直接的验证**：找一个只在最新版里存在的特征，比如日志里的阶段标记。
新增功能时留意它产生了哪条 `[xxx]` 日志，然后确认那条日志出现。

## 1. 插件加载

重新加载插件（禁用→启用）或重启 DSH，然后看日志：

```
D:\dsh-fatfishdream-memory\logs\YYYY-MM-DD.log
```

必须看到这几行：

```
[apply-start]      {"rawRoot":"D:\\dsh-fatfishdream-memory"}
[root-resolved]    {"root":"D:\\dsh-fatfishdream-memory","reason":"configured","logDir":"..."}
[db-ready]         {"path":"D:\\dsh-fatfishdream-memory\\memory.db"}   ← 库不可用时是 [db-FAILED]
[tools-none]       不注册工具（记忆靠注入 + 现有工具）
[apply-complete]   {"tools":"none"}
[command-registered]
[route-registered] ×27（每条路由一行，不是汇总行）
[health-check-verdict]  通过：13 项全部就位
```

> ⚠️ **`[health-check-verdict]` 的判据是「全部就位」这个措辞，不是那个数字** ——
> 项数随后续版本增减（本文曾长期写 10，2026-12-15 实测 11：新增 `root:writable`；2026-12-24 实测 13 项＝原有 11 项 + `enhancement:batchToolCalls` / `enhancement:disableWaitAgent`；SQLite 是唯一存储，库不可用时 `db:readable` 为 `ok:false`、总项数仍 13，显式 root 被忽略时条件追加第 14 项 `config:root-ignored`）。
> 同理 `[route-registered]` 的条数会随路由增减变化，2026-12-18 实测为 27 条。

**没有 `[tools-none]`** → 说明又在注册工具了，立刻停下检查
（见 `DECISIONS.md` 坑 1）。

## 2. 注入生效

看当前会话的 system prompt 里有没有「记忆（dsh-memory）」这一段。

**更严格的验证**：用 GUI 在「规则与偏好」页新建一条本项目规则（暗号），
下一轮问模型能否复述。能复述 = 注入链路通。

> **唯一验证路径**：GUI 新建 → `rules` 表 → 下一轮注入。
> 模型侧已经不能写规则了（`mem-note` 标记 2026-11-13 移除），
> 想验证写入通道就写 `mem-log` 流水，查 `logs` 表有没有落库。

## 3. 情绪捕获 ⚠️

**必须由真人用户发消息**，assistant 自己的输出不触发 `user/message`。

让用户发一句带情绪的话，然后检查：

```
日志：    [user-message] {"sourceKind":"user"}
          [emotion-analysis] {"text":"...","hits":["夸赞:1.00"],"weak":false}
emotion： SELECT * FROM emotion ORDER BY id DESC LIMIT 1;
          → cls='夸赞', quote='你好可爱', evidence='可爱', confidence='高置信', score=1.0
```

常用测试句：

| 输入 | 期望类别 |
|---|---|
| 你好可爱 | 夸赞 |
| 谢谢你 | 友善 |
| 太好了 | 喜悦 |
| 你怎么又忘了 | 吐槽 |
| 我不觉得这有什么好的 | 不触发 |

**不生效时**：先看日志有没有 `[user-message]`。
没有 → 监听失效，完整重启 DSH；有但 `hits:[]` → 词典问题。

## 4. ~~轮次提醒~~ 已取消（2026-11-13）

**这个功能已经砍掉了，不再是测试项。** 原来「本轮有写操作且没写记忆时，
下一轮开头插一句问用户要不要记」—— 两天触发 **217 次**，太吵。

**现在只写日志，不打扰对话**：

```
[turn-未记流水] {"writes":3,"note":"有写操作但未写记忆（仅记录，不打扰）"}
```

**新的验证点**：注入里应该有「什么时候记」清单（模型靠它自己判断）。
如果发现模型该记却不记，看这条日志——有它说明确实是漏了，不是功能坏了。

> 注：`agent/turn-stopping` 里按轮计数的 steer 补记提醒（`writeFailStreak`）代码仍在，但由
> `WRITE_FAIL_NUDGE_ENABLED` 门控，当前为 `false`（见 `AGENTS.md`「记忆位置」与
> `docs/维护手册.md` §4.5.1）；因此现在同样是「只写日志、不提醒」。

## 5. `/memory` 命令

```
/memory status        库状态：四张表条数、按项目分布、健康自检
/memory projects      同 status（两者共用同一分支）
/memory search <词>   检索三张表 profile / rules / logs（emotion 不进检索；archive 不在检索池；按表轮取画像→规则→流水循环；FTS，中文按字匹配）
/memory show <id>|<table>:<id>   看某条全文（会显示它在哪张表；歧义时须用 <table>:<id>）
/memory emotions      情绪记录列表（最近 30；每条带 emotion#<id>）
/memory review <table>:<id> retract|delete|restore   标记「说过但当时不算」/「记错了」/恢复（A01 起必须显式表名，不接受裸 id；logs 不支持）
/memory append <内容> 手动追加流水
/memory consolidate   触发一次整理
```

> **`/memory status` 曾是必崩命令**（2026-11-13 修）：它读 `stats().byKind` 并直接 `.map()`，
> 而该字段不存在 —— 每次执行都抛 `TypeError: Cannot read properties of undefined`。
> 现在读 `byTable`（对象）。测这条命令时**不要只看有没有输出**，要确认「按表：」那行
> 四种表都列出来了。

`/memory search` 用中文关键词测（如「沙箱」「工具」「BOM」），应该能命中。

**特别注意测中文 2 字词**（「沙箱」）：这是 FTS5 分词最容易失效的地方，
详见 `db-schema.mjs` 的 `segmentCjk`。

## 6. HTTP 路由

```powershell
Invoke-WebRequest 'http://127.0.0.1:<port>/api/dsh-memory/state' | Select -Expand Content
```

应返回 `ok: true`、`root`、`health`、`db`、`drives`、`onSystemDrive`、`heartbeat`。

**`db` 里必须有 `byTable`**（对象：`{profile, rules, emotion, logs}`，四项之和等于 `total`）
和 `byScope`（数组）。2026-11-13 之前这里读错字段名（`byKind`），
`JSON.stringify` 把 `undefined` 吞掉，**字段静默消失且不报错** ——
所以这一项要显式核对，不能只看 `ok: true`：

```powershell
$j = (Invoke-WebRequest 'http://127.0.0.1:<port>/api/dsh-memory/state' -UseBasicParsing).Content | ConvertFrom-Json
$j.db.byTable            # 必须有值
$j.db.byTable.Profile    # 拿不到就说明字段又丢了
($j.db.byTable.PSObject.Properties.Value | Measure-Object -Sum).Sum -eq $j.db.total   # 应 True
```

**条目接口**（GUI 与模型共用，`index.js` 实际注册 26 个 `/api/dsh-memory/*` 路径；下面只列常用的几类，**是示例、不是全集**，全集以 `index.js` 里的 `path:` 注册为准）：

```
GET  /api/dsh-memory/entries?table=rules&scope=__global__&limit=20
GET  /api/dsh-memory/entry?id=3&table=rules   按 id 取单条全文（table 必填）
GET  /api/dsh-memory/search?q=沙箱       FTS 检索（中文按字；只查 profile / rules / logs 三张表，emotion / archive 不在检索池）
GET  /api/dsh-memory/archive?scope=<项目>&q=<词>   原文层回溯（role/from/to/limit/offset）
GET  /api/dsh-memory/persona-check       人称规范扫描
GET  /api/dsh-memory/heartbeat           读收尾语
POST /api/dsh-memory/entry/create        {"text":"...","scope":"__global__","kind":"pref"}
POST /api/dsh-memory/entry/update        {"id":1,"table":"rules","text":"..."}
POST /api/dsh-memory/entry/status        {"id":1,"table":"rules","status":"stale"}
POST /api/dsh-memory/entry/delete        {"id":1,"table":"rules"}
POST /api/dsh-memory/entry/upgrade-global {"id":1}
POST /api/dsh-memory/heartbeat           {"text":"..."}
GET  /api/dsh-memory/client-report?state=..&stripped=..   客户端擦除器回传（见 §7.5）
```

> 除 `heartbeat` 外路由**不校验 `req.method`**（`kind: 'exact'` 注册），
> 所以方法写错也能通 —— 接口出错时先查参数名，再查方法。

**路径防护**（应当被拒绝）：

```powershell
# 拒绝：目标目录非空
POST /api/dsh-memory/project/move  {"project":"FatFishDream","dir":"C:\\Windows"}

# 拒绝：迁移到当前目录
POST /api/dsh-memory/root/move     {"root":"D:\\dsh-fatfishdream-memory"}
```

## 7. GUI 面板

**入口在左侧栏**（`sidebar.panellist` 的「大肥鱼的梦」图标），不是设置页。
点击后主区域切换到记忆面板，应看到**九个页签**：

```
用户画像 / 规则与偏好 / 情绪记录 / 记忆流水 / 工作区改名 / 工作区清理 / 收尾语 / 存储设置 / 增强功能
```

各页签确认：

- **用户画像 / 规则与偏好**：能列出条目、能改字、能停用、能删除；「＋ 新增」表单能落库
- **情绪记录**：插件自动录入的条目在，可纠正误判
- **记忆流水**：按时间范围能筛；**列表默认显示 `summary`**（v3），点「展开全文」才看正文
- **工作区**（2026-11-15 新增）：下拉列出**有数据**的工作区（**不含 `__global__`**，
  且必须包含「rules 全是停用条目」的 `design`）；选源 + 填新名 → 「预览影响」显示三表行数 →
  「开始迁移」弹确认 → 「确认迁移」后显示迁前/迁后对照与 9 项校验
- **工作区清理**（「工作区改名」之后，入口 `tabBtn('cleanup', '工作区清理')`）：**默认锁定**，
  要先点「开启删除功能（10 分钟）」解锁（超时自动关）；解锁后须**手输完整 scope 名 +
  当前合计行数**双确认才武装，再弹一次「确认彻底删除？」。**删除不可逆**，删前自动全量备份到
  记忆根目录下的 `_scope-delete-backups/`（备份不会自动清理）。删除的是规则 / 流水 / 原文归档，
  **用户画像与情绪记录不受影响**。⚠️ 有会话正在写记忆时会整体取消、一行不删
- **收尾语**：输入框里只有那句话本身（不含「这是会话的心跳…」那段执行说明）
- **存储设置**：显示记忆根目录、是否在系统盘、库体积/条数；有迁移按钮
- **不应有**「打开文件夹」（已移除）

> 页签不对/面板不出现，先查 `client.js` 的 slot 是否注册成功（见 §1 的 `[route-registered]` 同级日志），
> 再查 `locale/*.json` 的 `meta.title`。这两处文字来源不同（见 AGENTS.md 硬约束 18）。

## 7.5 记忆标记在界面上不可见（DOM 擦除）

**这是 2026-11-13 新增的一层，也是最容易被误判为「没生效」的一项。**

### 原理先看懂，否则会白测

记忆写入靠模型在**回复正文里**写 `<!--mem-log ... -->`（零工具架构的唯一通道）。
而 DSH 的对话渲染器把 HTML 注释当**纯文本**吐出来 —— 渲染器里那行是：

```js
case "html": return r.omitHtml ? null : e.value;   // omitHtml 默认 false
```

对话消息（ui-chat 的 `AssistantMarkdown`）调 `MarkdownText` 时**没传 `omitHtml`**，
所以标记会原样显示。`client.js` 里装了一个 MutationObserver 把它从 DOM 里擦掉。

**关键点：插件读的是 session 事件原文，与 DOM 显示完全解耦。**
擦掉的只是那层「显示壳」，入库照常。所以：

> **看到标记 = 显示层没擦掉，不等于记忆没写进去。**

### 怎么测（三档，从弱到强）

**① 静态逻辑（不需要 DSH，改正则后必跑）**

```powershell
# 有全局 node 就直接用；没有时用 DSH 自带运行时（路径按你的安装位置替换）
$node = "<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node _dbpreview\selfcheck-dom-strip.mjs        # 64 项（以脚本输出为准）
& $node _dbpreview\selfcheck-eraser-backtrack.mjs # 8 项：O(n²) 回溯阈值 + 行为锚点（以脚本输出为准）
& $node _dbpreview\selfcheck-scrubber-loop.mjs    # 20 项（以脚本输出为准）
```

两条都要 **0 失败**。它们覆盖了实测踩过的两个坑，改正则前先看这两条：

| 坑 | 断言内容 |
|---|---|
| 正则跨段匹配吞掉说明文字 | 正文里 `` `<!--mem-log` `` + `` `-->` `` 这种行内代码组合**一个字都不能删** |
| 布尔标志在异步回调下失效 | 自激循环必须用**时间戳 + 100ms 窗口**，不能用布尔标志 |

**② 入库是否照常（证明没伤到数据层）**

```powershell
Select-String -Path 'D:\dsh-fatfishdream-memory\logs\2026-11-13.log' -Pattern 'mem-写流水' | Select-Object -Last 3
```

应看到 `{"project":"...","topic":"...","db":true}`。
同时查库条数在涨：

```powershell
Invoke-WebRequest 'http://127.0.0.1:<port>/api/dsh-memory/state' -UseBasicParsing |
  Select-Object -ExpandProperty Content   # db.byTable.logs 应持续增长
```

**③ 界面是否真的擦掉（最终验收）**

看**最新一条** assistant 回复的末尾 —— 正文之后应**直接**是心跳句，
不应该出现 `<!--mem-log ... -->` 区块。

> ⚠️ **一定要看最新那条。** 往上翻历史消息可能还带着标记 ——
> 那是旧版 `client.js` 时期渲染的，擦除器只处理装载之后的 DOM。
> 2026-11-13 因为这个来回排查了三轮。

### 三个必须知道的边界（设计取舍，不是 bug）

| 情况 | 行为 | 为什么 |
|---|---|---|
| 只敲到 `<!--mem`（kind 还没出） | **不擦**，会闪一下 | 无法判断是标记还是正文，宁可闪也不误伤 |
| `code` / `pre` 里的标记示例 | **不擦** | 那是讲解格式的行内代码，本来就该显示 |
| 装载时 body 还没渲染（只有 5 个文本节点） | 靠 MutationObserver 补 | 正常，不是失效 |

### 改动后必须重启客户端，不是只重载插件

`client.js` 是**浏览器模块**（首行 `window.__ModuleLoader__.load({...})`），
DSH 运行时直接喂给浏览器。**禁用→启用插件不会刷新浏览器里的那份代码。**

- 改 `index.js`（host 侧）→ 重载插件即可
- 改 `client.js`（浏览器侧）→ **必须完整重启客户端**

搞错这一点的表现是「代码明明改了，行为一点没变」，非常容易误判成逻辑写错。

### 出问题时怎么定位

擦除器跑在浏览器里，模型看不见控制台。**别让用户开 DevTools 贴代码** ——
`index.js` 里有现成的回传通道：

```
GET /api/dsh-memory/client-report?state=<任意>&stripped=<数字>
```

`client.js` 的 `report()` 就是往这里打，`diag('client-scrubber', ...)` 会写进
`D:\dsh-fatfishdream-memory\logs\YYYY-MM-DD.log`。排查时临时加几行回报，
读完日志再把诊断代码删掉。

> 2026-11-13 的教训：一开始反复让用户开 DevTools、手打 `allow pasting`、贴日志，
> 折腾了四五轮。**正确做法是自己建回传通道。** 而且 `console.log` 在页面加载时
> 只打一次，用户开 DevTools 时日志早没了 —— "控制台没输出"根本不能证明代码没执行。

## 7.6 流水排序（看着像丢数据，其实是排序错）

**2026-11-13 实际发生**：用户报「记忆库只有凌晨 2 点多的记录了，5 点后到现在少了」。

查下来**一条没丢**：

```powershell
# id 是否连续（连续 = 没删过）
node -e "const{DatabaseSync}=require('node:sqlite');
const d=new DatabaseSync('D:/dsh-fatfishdream-memory/memory.db',{readOnly:true});
const ids=d.prepare('SELECT id FROM logs ORDER BY id').all().map(r=>r.id);
console.log('条数',ids.length,'范围',ids[0],'~',ids[ids.length-1],
            '连续',ids[ids.length-1]-ids[0]+1===ids.length);d.close()"
```

真因是**排序**，三层叠加：

1. **两种 ts 格式**：`#1~#234` 无时区后缀（`.md` 迁移来的本地时间），
   `#235` 起带 `Z`（UTC）。字符串比较时 `02:12` > `00:35Z`。
2. **`julianday` 救不了**：实测 SQLite 对无后缀字符串**一律按 UTC 解读**
   （`julianday('...T00:00:00')` 与 `...00:00:00Z` 完全相等）。
   这条已固化成断言：`_dbpreview/selfcheck-ts-sort.mjs` 第 1 节
   （用例名「julianday 也把 #2 排到后面」）。当初的一次性探查脚本
   `diag-julianday.mjs` 已随清理移走，结论留在断言里。
3. **老数据本身有 4 处时间逆序**，最大差 44.6 小时 ——
   `db-migrate.mjs` 当初按目录名逐项目导入，项目之间没有全局排序。

**结论：排序键用 `id`（插入顺序），不是 `ts`。**
id 连续无断号，才真正对应「谁更晚写」。见 `db-store.mjs` 的 `TS_ORDER`。

### 验证方法

```powershell
& $node _dbpreview\selfcheck-ts-sort.mjs        # 项数以脚本输出为准（实测 10 项），含「三种按时间排的写法全错」的断言
& $node _dbpreview\selfcheck-migrate-order.mjs  # 9 项，迁移时的全局排序
```

再直接打接口看首行是不是 id 最大的那条：

```powershell
$j = (Invoke-WebRequest 'http://127.0.0.1:<port>/api/dsh-memory/entries?table=logs&limit=5' -UseBasicParsing).Content | ConvertFrom-Json
$j.entries | Select-Object id, ts
# 第一条的 id 应该等于全表 MAX(id)
```

### 如果将来要动 ts 格式

**先想清楚这三件事，否则会重蹈覆辙**：

- 新增写入必须统一用 `new Date().toISOString()`（带 Z），不要再用无后缀格式
- 历史那 234 条**不要动** —— 无后缀数据无法判定当初写的是本地还是 UTC，
  归一化猜错会让全部时间偏 8 小时，比现在的错位严重得多
- 真要归一化，先备份 + 全量比对，并同步改 `selfcheck-ts-sort.mjs` 的断言

## 8. 资源占用

插件对资源应无可测量影响。实测对照（各 10 秒空闲采样）：

| 指标 | 启用 | 禁用 |
|---|---|---|
| 内存 | 1629 MB | 1742 MB |
| 线程 | 165 | 165 |
| 句柄 | 4262 | 4265 |
| 空闲 CPU | 30.8% | 31.7% |

空闲 30% 是 DSH 自身（GUI 渲染 + 会话），不是插件。

## 9. 数据完整性

改动涉及存储路径或格式时额外检查：

```powershell
# 所有记忆文件不应有 BOM
# 所有 JSON 应能正常解析
node -e "const fs=require('fs');const b=fs.readFileSync('D:/dsh-fatfishdream-memory/state.json');console.log('BOM:', b[0]===0xEF&&b[1]===0xBB&&b[2]===0xBF)"
```

## 10. 三层记忆（schema v3，2026-11-14）

设计见 [`三层记忆设计决议-2026-11-14.md`](../_archive/三层记忆设计决议-2026-11-14.md)（**2026-11-26 已归档**，该文自述已变）。

```powershell
# ① 静态双路径（迁移 + 空库），不碰真实库
& $node _dbpreview\verify-v3-schema.mjs        # 55 项（含 v4 archive）
# ② 标记语法（5 个捕获组）
& $node _dbpreview\test-marker-forms.mjs       # 37 项
```

**真实库迁移只发生在插件重载时**（`MIGRATIONS` 自动跑到当前版本）。验证点：

```powershell
$j = (Invoke-WebRequest "$env:DSH_WEB_URL/api/dsh-memory/state" -UseBasicParsing).Content | ConvertFrom-Json
$j.db.schemaVersion          # 必须是 6
$j.db.archive                # 原文条数（v4 单独字段，不进 byTable）
# 摘要模式：excerpt 应是真摘要（≤35 字），不是正文前 80 字截断；带 keywords 数组
Invoke-WebRequest "$env:DSH_WEB_URL/api/dsh-memory/search?q=沙箱&scope=dsh-fatfishdream-memory&summary=1&limit=3" -UseBasicParsing | Select -Expand Content
```

**新写一条流水**（回复正文里写标记）后查日志：

```
[mem-写流水] {"project":"...","topic":"...","summary":"...","keywords":"...","db":true}
```

缺 summary 的流水会打 `[summary-missing]`；超 35 字会打 `[summary-truncated]`。
**这两个诊断跑一段时间后要统计比例**（设计决议 #4：>20% 说明注入约束不够）。

> ⚠️ `logs_fts` 改过结构（5 列）：`bm25()` 的权重个数必须 = 列数（5 个），
> 少写会直接报错或错位加权。见 `db-store.mjs` 的 `LOGS_BM25`。

### 10.1 端到端：写入 → 落库 → 检索 → 条件查询

**写入那一步必须由模型完成**（脚本无法伪造 `assistant/message` 事件）：

1. 模型在回复正文写一条带唯一关键词的流水，例如 `E2E5A1`；
2. 跑：

```powershell
& $node _dbpreview\tool-e2e-memory.mjs E2E5A1 E2E5A1-BODY   # 25 项
```

覆盖：entries 落库、topic/summary/keywords 齐全、摘要检索返回 keywords、
摘要不返回正文、全文检索可读正文、scope 隔离、`all=1` 跨项目、缺 scope 返回 400、
今天时间范围包含 / 未来范围排除、`limit=1` 分页、软删不在 active 列表、
中文 2 字词可检索、schema 为当前版本（v6）、健康自检全部就位。

> ⚠️ **测试脚本取日期必须用本地时间**：库里 `ts` 是无时区的本地时间，
> `new Date().toISOString()` 在东八区凌晨会给出前一天，时间范围断言会假失败
> （2026-11-14 实测踩到）。用 `getFullYear/getMonth/getDate` 手工拼。

> 跑完记得把测试流水软删（`POST /api/dsh-memory/entry/delete`），别让测试数据留在记忆里。

### 10.1.1 原文归档（archive，schema v4 起）

**这是 v4 最容易「静默失效」的一层**：写不进去时模型照常回复、流水照常落库，
只是原文层空了 —— 等用户想回溯原话才发现找不回来。

```powershell
# 存储层 + HTTP 两层，49 项（需要 DSH 在跑；--no-http 只跑存储层 36 项）
& $node _dbpreview\selfcheck-archive.mjs
```

**真实写入路径的验证**（脚本伪造不了 session 事件）：

1. 发一条消息、收一条回复；
2. 查原文条数涨了 2 条（user 1 + assistant 1）：

```powershell
$j = (Invoke-WebRequest "$env:DSH_WEB_URL/api/dsh-memory/archive?scope=dsh-fatfishdream-memory&limit=5" -UseBasicParsing).Content | ConvertFrom-Json
$j.total
$j.rows | Select-Object id, ts, role, @{n='head';e={$_.text.Substring(0, [Math]::Min(40, $_.text.Length))}}
# 至少能看到 1 条 role=user、1 条 role=assistant
```

3. 日志里应有对应的两行：`[archive-user]` / `[archive-assistant]`；
   写入失败是 `[archive-write-failed] {"role":"..."}`。

**边界要一起测**（都在 `selfcheck-archive.mjs` 里）：

| 断言 | 为什么 |
|---|---|
| `role=x` → 400 | 别把任意字段当开放过滤条件 |
| 空文本 / 纯空白不写 | 空归档只有噪音，没有回溯价值 |
| 没有 `mem-log` 的回复也归档 | **v4 的核心**：模型没记的对话也要留 |
| 超长原文（2 万字）不截断 | 注入型提示词本来就长，截了就丢了现场 |
| 默认 `/search` 不返回 archive | 原文淹掉结论层 = 检索退化成关键词糊墙 |
| `stats().byTable` 仍是四张表 | GUI / 健康检查的「四表」口径不能变 |

> `archive` **没有清理策略**（保留期 / 体积上限都还没做，见 `docs/TODO.md`）。跑一段后看库体积：
> `$j.db.dbSize`。明显膨胀再讨论策略 —— 不要在没数据的时候就上限制。

> ⚠️ **重载插件（禁用→启用）后，`session/event` 监听可能不工作** ——
> 表现是日志里既没有 `[user-message]` 也没有 `[archive-assistant]`，
> 于是 `archive` 一直是 0 条。这不是归档功能坏了，是文档里的老问题
> 「热重载后 session/event 失效」（见文末「已知未解决」）。
> **验证真实写入前先完整重启 DSH**，否则会误判成 v4 写入路径有问题。
> （2026-11-14 实测：迁移成功、路由已注册、健康自检 10 项全过，但 archive=0，
> 原因就是监听没挂上。）

### 10.1.2 emotion 不在检索池（schema v5，2026-11-14）

**为什么**：情绪记录是「个人兴趣记录」，不是可检索的知识。而 `emotion.text` 存的是模板句
（分类名 + 证据 + 置信度 + 原话），这些都被写进了 FTS 索引，于是搜「爱意」「高置信」
「用户表达」命中的全是情绪模板，把结论层挤出结果位。实测 `q=爱意` 5 条里 4 条是 emotion。

```powershell
# 存储层：4 项断言（自建情绪种子后验证 search 不返回它）
& $node _dbpreview\selfcheck-isolation.mjs      # 18 项

# 下面是手工抽查（连真实库）
foreach ($q in '爱意','用户表达','高置信','喜欢') {
  $enc = [uri]::EscapeDataString($q)
  $r = (Invoke-WebRequest "$env:DSH_WEB_URL/api/dsh-memory/search?q=$enc&scope=dsh-fatfishdream-memory&limit=20" -UseBasicParsing).Content | ConvertFrom-Json
  "$q → $($r.hits.Count) 条，table: $(($r.hits | Group-Object table | ForEach-Object { $_.Name + '=' + $_.Count }) -join ' ')"
}
# 期望：结果里**不出现 **table=emotion
```

**边界（别改回去）**：

| 通道 | v5 后的行为 |
|---|---|
| `/search`（模型用） | ❌ 不返回 emotion |
| `/memory search`（用户斜杠命令） | ❌ 不返回 emotion |
| `/entries?table=emotion`（GUI 页签） | ✅ 照常，还能按 `q` 搜 |
| `emotion_fts` | ✅ 保留，供上面那条用 |
| 注入 | ❌ 从来不注入 emotion |

> **注入里必须提到这件事**：模型搜「喜欢」得到 0 条时不能判定「没记住」，
> 因为情绪确实在库里、只是不参与检索。
> `verify-injection-consistency.mjs` 断言了「情绪记录不在检索里」这句话必须存在。

### 10.1.3 v5 迁移与 confidence 归一化

`MIGRATIONS` v5 做三件事：`confidence` 归一化、删 v1 `entries` 冷存档、迁移后 `VACUUM`
（条目带 `drops: true` 才触发）。

```powershell
# 迁移后自动校验（selfcheck-full 的 B 段）
& $node _dbpreview\selfcheck-full.mjs    # 项数以脚本输出为准（会漂），含：
#   ✅ v1 entries 冷存档已彻底移除（v5）
#   ✅ emotion.confidence 已归一化（无中文/无 NULL）
```

**confidence 的合法值只有三种**：`high` / `low` / `legacy`。

| 值 | 含义 |
|---|---|
| `high` | v4 起：分数 ≥ 0.62（含历史『高置信』归一化而来） |
| `low` | v4 起：分数 < 0.62，仍入库（不再丢弃） |
| `legacy` | v4 之前的记录，没有置信度字段 |

> ⚠️ **三种值并存是历史债**：v4 之前写中文『高置信』、之后写 `high`、远古行是 `NULL`。
> 想统计「low 的比例」时用 `confidence='low'` 会因为中文值和 NULL 静默少算 ——
> v5 已统一，不要再引入新写法。

**删 entries 的前置知识**（2026-11-14 干跑踩到）：

```
❌ DROP TABLE entries_fts_data   → 抛 table entries_fts_data may not be dropped
✅ DROP TABLE entries_fts        → 虚拟表本体，影子表由 SQLite 连带清理
✅ 再 DROP TABLE entries
✅ 迁移后 VACUUM                 → 否则体积一分不省（实测反而 +36 KB）
```

### 10.2 清空全部流水（彻底删除，2026-11-14 执行过）

**这不是软删除**：`DELETE FROM logs` + 重建 `logs_fts`。步骤（缺一不可）：

1. 备份：`node _dbpreview\backup-db.mjs`，产物改名为 `memory.db.before-purge-logs-<时间>`；
2. **禁用插件**（让数据库连接干净关闭，避免并发写）；
3. 执行清空（一次性脚本用后即删，照下面重建）：
   - `BEGIN IMMEDIATE` → `DELETE FROM logs` → `DROP TABLE logs_fts`
   - `CREATE VIRTUAL TABLE logs_fts USING fts5(summary, keywords, text, topic, seg, content='', tokenize='unicode61')`
   - `COMMIT` → `VACUUM`
4. 校验：`logs=0`、`logs_fts=0`、profile / rules / emotion 条数不变、`integrity_check=ok`；
5. 重新启用插件，确认日志 `health-check-verdict 通过：N 项全部就位`（N 以实测为准，2026-12-24 数据库模式是 13、文件模式是 12），
   注入里的「记忆索引」仍在，只剩 rules 的主题列表（不显示条数）。

> **不要逐行 `DELETE` + FTS `'delete'`**：整表清空时 DROP 重建更简单，也不会留残索引。
> **更不要用 `UPDATE ... SET status='deleted'` 冒充清空** —— 那是软删，行还在、FTS 还在。
>
> 这是硬约束 5「不要直写 `memory.db`」的**唯一例外**：目前没有对应的 HTTP 路由。
> 必须严格按上面 5 步（备份 → 停插件 → 事务内删表重建 → 校验 → 启插件），
> 少任何一步都可能留下「表空了但 FTS 还有残索引」的错位。
>
> **不需要把它做成功能**（2026-11-14 用户决定）：这次清空是因为架构大改的一次性操作，
> 不是日常需求。以后若真要频繁清空，再讨论 GUI 按钮 / 受保护路由。

---



## 已知未解决

**热重载后 `session/event` 监听可能失效。**

表现：日志里不再出现 `[user-message]`，情绪捕获停止工作。

实测有时正常恢复，所以不是必然失效 —— 更像时序/竞态。

**处理**：完整重启 DSH。这不是代码 bug，重启即可恢复。
