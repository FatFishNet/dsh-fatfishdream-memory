/**
 * 全量回归 runner —— 一条命令跑完所有脚本，输出 FAIL=N 汇总行。
 *
 * ## 为什么单独抽出来（2026-11-15）
 *
 * 以前是每次手写一个 foreach 循环贴进 pwsh。问题：
 *   1. 变异测试需要用代码调用（execSync），不能依赖 PowerShell
 *   2. 手写循环容易漏脚本（我从 30 数到 31 时手动加过好几次）
 *   3. 汇总格式不一致，没法用正则稳定解析
 *
 * 现在脚本清单只有这一处定义。新增脚本加进 SCRIPTS 即可，
 * 文档里的清单也引用它（`docs/TESTING.md` 别再手抄一份）。
 *
 * ## 捕获输出必须走 runCaptured（2026-11-15 修）
 *
 * 受限沙箱（`workspace-write` / `read-only`）不允许程序开命名管道，
 * 而 `spawnSync(..., { encoding: 'utf8' })` 默认 `stdio: 'pipe'` →
 * 每个子进程都拿回 `EPERM`、`status = null`。
 *
 * 旧代码写的是 `const code = r.status ?? -1`，于是
 * **「一个都没跑起来」被算成「32 个全部失败」**，报出
 * `TOTAL=32 FAIL=32` —— 而同一时刻用 pwsh 循环跑是 32/32 全绿。
 * 那条假红会让下一个会话误判「插件全崩」，然后去修一个不存在的问题。
 *
 * 现在改用 `lib-spawn-capture.mjs`：先试管道，被拒就退回临时文件捕获。
 *
 * ## 三种结果必须分开，不能混
 *
 *   PASS    exit=0
 *   FAIL    真的跑了，且 exit≠0          ← 计入 `FAIL=`
 *   ERROR   压根没跑起来（status=null）  ← **不计入 FAIL**，但整体 exit≠0
 *
 * ERROR 不进 FAIL 计数是有意的：否则变异测试会把
 * 「runner 自己崩了」误读成「测试抓到了 bug」（假绿）。
 * exit≠0 且 FAIL=0 时，`meta-mutation-test.mjs` 会判 ERROR —— 那正是我们要的。
 *
 * 用法：
 *   node _dbpreview/run-all.mjs            # 跑全部
 *   node _dbpreview/run-all.mjs --verbose  # 打印每个脚本的 exit
 *   node _dbpreview/run-all.mjs --only a,b # 只跑指定
 *
 * 输出最后一行固定为：
 *   TOTAL=32 FAIL=2 scriptA,scriptB
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

// ---- 脚本清单（唯一真相）----
//
// ⚠️ 这里**刻意不含** `audit-full.mjs` / `audit-rules.mjs` / `audit-baseline.mjs`。
//
// 它们是「完整自检」（阶段性全面体检），不是日常回归的一部分：
//   - audit-full 自己会调用 run-all（D 段），放进来会无限递归
//   - 它的成本远高于其它脚本，混进来会让日常回归变慢，然后大家都去跳过
//
// 完整自检只手动跑：`node _dbpreview/audit-full.mjs`（见 docs/TESTING.md §0.01）
export const SCRIPTS = [
  // 2026-11-21 新增，**必须是第 1 个**。
  // 为什么放最前：后面所有脚本全靠「字符串锚点去 index.js 里找代码」，
  // 而锚点里写死的是 \n。一旦工作区是 CRLF（core.autocrlf=true 的默认后果），
  // 锚点永远匹配不上 —— 实测同一棵树 CRLF 下 FAIL=12、归一 LF 后 FAIL=0，
  // 那 12 个红全是环境噪音，会把人引去改没坏的东西。
  // 这是**前置条件检查**，不是并列的一项。
  // ⚠️ 不写死总数：脚本会增减，写死的数字每次加脚本都要跟着改（2026-11-26 修）。
  'verify-eol',
  // ★ 2026-11-26 新增。守 `AGENTS.md` 的体积预算。
  // 为什么要有它：2026-11-26 实测该文件长到 65470 字节，而系统实际只读到 65141 ——
  // 尾部 330 字节被**静默截断**（被吞的是「关于下一个会话的我」整节），
  // 而当时全套 78 个脚本 `grep 65536` 是 **0 命中**，**没有任何东西发现这件事**。
  // 放在第 2 位：它和行尾一样属于「前置条件」，跑贵脚本之前先确认基线没坏。
  'verify-agents-size',
  'verify-functions',
  // ★ 2026-11-29 新增：`verify-functions` 箭头函数检测的回归 + 配套故障注入。
  //
  // 为什么现在才有：11-29 我给它补了两种箭头形态的识别（单参数无括号 /
  // 参数跨行改为显式报出），当时是**手工**造样本验的 —— 按本项目判据，
  // 那叫「只活在日志里的手工实测」，零覆盖。把那条正则顺手删掉，回归不会说话。
  //
  // 特殊性：它**不在真实源码里造变异**，而是把 4 个源文件复制进临时目录再注入。
  // 这样从根上消除 `docs/踩坑清单.md` 记的那个风险（变异中途被 kill →
  // 留下被改坏的源码 + `.mutbak`，`node --check` 照样通过）。
  'selfcheck-arrow-detection',
  // 配套故障注入：改坏检测器 / 改坏 selfcheck 自己，确认上面 17 条断言会红。
  // ⚠️ 它会改真实 `verify-functions.mjs`（跑完 sha256 逐字节还原），
  //    与其它 faultinject 一样：跑的时候不要并行改代码。
  'faultinject-arrow-detection',
  'verify-map',
  'verify-map-content',
  // 2026-11-17 新增：补齐另外四种行号形态（表格列 / 行首 / 正文内联 / 行号在前）。
  // 为什么必须加：上面两个脚本只覆盖 108 处里的 26 处，其余 82 处
  // 「该行非空就算过」—— 实测抽查 45 处全部错位，而它们自报 0 落空。
  'verify-map-forms',
  // ★ 2026-12-12 新增（C 盘污染事故的守卫）：变异体的 `to:` 值里
  //   不许出现写死的盘符绝对路径。
  //
  //   现场：`meta-mutation-test` 有个变异把 `pointerPath()` 换成
  //   `join('C:/fixed', ...)`。变异期间跑全量回归，而 `selfcheck-migrate-root` /
  //   `selfcheck-migrate-window` 会**真调** `migrateRoot()` → `writePointer()`，
  //   指针路径由 `pointerPath()` **现算** → 每跑一次就往 `C:\fixed\.dsh\` 落一个文件。
  //
  //   为什么必须进 SCRIPTS 而不是只靠人工想起：污染的是**测试自己的副作用**，
  //   `run-all` 全绿、`meta-mutation-test` 全 KILLED，两个都不会红。
  //   而 `meta-mutation-test` 本身不在 SCRIPTS 里（见文件头注释），
  //   真跑又要几十分钟 —— 所以只能用静态守卫兜住「下次谁再写一个 C:/xxx」。
  'verify-mutation-no-drive-path',
  //   配套故障注入：确认上面那道守卫真的会红（含「豁免腐烂」「伪造豁免」两类）。
  //   ⚠️ 与其它 faultinject 一样：跑的时候不要并行改代码。
  'faultinject-mutation-no-drive-path',
  // ★ 2026-12-12 新增（行号引用加固 · 方案 A 的第 2 层）：
  //   形态 K —— 散文里的「`符号`（L####）」。
  //
  //   为什么必须新增：实测把地图里 **7 个真实错误**注入回去，
  //   当时 5 个校验器（verify-map / -content / -forms / -symbol-lines / -l-ranges）
  //   **全部 exit=0，一个都没抓到**。那 7 个错误在地图里存活过，没人发现。
  //
  //   覆盖四种之前全盲的写法：
  //     · `\`foo\`（L1–L2）` 的**区间上界**（花括号配平）
  //     · **裸符号**（无反引号）紧贴行号：`MEM_MARKER_RE（L5167`
  //     · 符号与行号之间**夹中文**：`\`logScope\` 状态（L795）`
  //     · `文件.js` **L1 / L2 / L3** 并列，与 `文件.mjs:起-止`
  //
  //   还带一条**基线门禁**：未加固的裸数字只许降不许升（当前 97 → 实测 80）。
  'verify-anchor-pairs',
  //   配套故障注入：把 7 个真实错误逐个注回去，每个都必须让上面变红。
  //   ⚠️ 它会临时改 `docs/项目地图.md`（跑完 sha256 逐字节还原），
  //      与其它 faultinject 一样：跑的时候不要并行改代码。
  'faultinject-anchor-pairs',
  'selfcheck-full',
  'selfcheck-cap',
  'selfcheck-isolation',
  'selfcheck-paging',
  'selfcheck-marker-hardened',
  'selfcheck-dom-strip',
  // ★ 2026-12-14 新增：MEM_STRIP_RE 的 O(n²) 回溯阈值守卫（批 4 C1）。
  //   旧惰性体在「未闭合起点 × 长正文」下 20000 行实测 125-1004ms；
  //   新惰性体（遇下一个起点终止 + 5000 上界）实测 <2ms。
  //   有人换回旧 O(n²) 形态 → B1/B2/B5 必须红（变异 M1 已验证）；
  //   为过阈值改坏语义 → 脚本内行为锚点红。
  'selfcheck-eraser-backtrack',
  'selfcheck-scrubber-loop',
  'selfcheck-collapse-guard',
  'selfcheck-ts-sort',
  'selfcheck-migrate-order',
  'selfcheck-migrate-db',
  'selfcheck-copytree-empty',
  'selfcheck-topic-clean',
  'selfcheck-injection-wording',
  'verify-injection-consistency',
  'selfcheck-pure-utils',
  'selfcheck-emotion-guard',
  'selfcheck-emotion-lexicon',
  'selfcheck-emotion-limiter',
  'selfcheck-entry-by-id',
  // ★ 2026-11-16 新增：流水通道存活检查。
  //   守的是「最近 N 分钟有没有成功写入过流水」—— 抓「模型压根没写」这类
  //   解析层测试看不见的失效。详见脚本头部注释。
  'selfcheck-log-alive',
  'selfcheck-archive',
  'selfcheck-breakdown',
  'selfcheck-dir-name',
  // ★ 2026-12-13 修（单盘/光驱 bug）：候选数据盘必须 free>0，
  //   否则 VirtualBox 的 0 字节只读光驱(D:) 会被当数据盘、首次安装写库失败且不回落。
  //   回归抽取真实 listCandidateDrives() 用假磁盘跑，并自证「去掉过滤就漏」。
  'selfcheck-root-drive-filter',
  'verify-no-self-trigger',
  'verify-final',
  'verify-doc-links',
  // ★ 2026-11-18 新增：AGENTS.md 里的「代码事实」引用守卫。
  //
  // 为什么需要它：`AGENTS.md` 长期有一处引用写着 `index.js` L2086，
  // 而真正的代码在 L2145（L2086 是 `.map((line) => line.trim())`）。
  //
  // 更关键的是**没有任何脚本守这一块**：
  //   · verify-map 系只读 docs/项目地图.md
  //   · verify-doc-links 读 AGENTS.md，但只查链接目标是否存在
  // 实测把引用改成**不存在的函数名** `noSuchFunctionXYZ()`、
  // 或**真实但无关的** `analyzeEmotion()`，五个脚本全部报绿。
  //
  // 本脚本核四件事：文件存在、符号有唯一定义、代码片段存在、片段在符号体内。
  // 自带 `--self-test` 做三次故障注入，证明这些断言**确实会红**。
  'verify-agents-codefacts',
  'verify-v3-schema',
  'test-marker-forms',
  'selfcheck-search-tier',
  'selfcheck-scope-rename',
  // ★ 2026-11-16 新增：policy.md 一次性覆盖的真实行为回归。
  //   这是唯一真正 import 并执行 createStore.ensureLayout 的脚本 ——
  //   之前的测试只查「源码里有没有那几行字」，从不执行覆盖逻辑，
  //   于是漏掉了「升级时收尾语随覆盖丢失」这个真 bug。详见脚本头部注释。
  'selfcheck-policy-sync',
  // ★ 2026-11-18 新增：pre-step 提醒通道（v1）已删除的守卫。
  //
  // 那条通道**一次都没执行过** —— 闸门在每轮开始被设成当前轮，判据
  // `remindedFor.turn === turn` 恒为真，分支结构上不可达。日志侧
  // `[pre-step-hit]` 235 次 vs `[pre-step-write-nudge]` 0 次完全吻合。
  //
  // 这个脚本守三件事，缺一都会退化成「看起来删干净了」：
  //   ① 死代码确实不在了（判据只看可执行代码，注释里应保留推导记录）
  //   ② pre-step 的**轮次记账还在** —— 删多了会让 `/log` 的重记检测静默失效
  //   ③ 活的 v3 通道仍完整 —— 它被顺手删掉的话，漏记就彻底没人管
  'selfcheck-prestep-single-channel',
  // ★ 2026-11-18 新增：待判情绪队列已彻底删除的守卫。
  //
  // 那条队列死在两处：生产者 enqueueAmbiguous **全项目 0 个调用点**
  // （2026-11-14 起弱信号改为直接入库），而仅剩一条的 sessionId 是
  // "session-1"（不是真实会话 id），永远被过滤、永远出不了队。
  // 它还在 `/memory status` 报「待判 1 条」，让用户以为功能还在。
  //
  // 守三件事：
  //   ① 队列删干净了（代码 + state.json 字段 + 导出 + 诊断）
  //   ② **情绪录入没被误伤** —— 弱信号走 recordEmotion 直接入库才是现状
  //   ③ state.json 结构变更后仍能读写（老用户带 BOM + 旧键不能启动失败）
  'selfcheck-ambiguous-queue-removed',
  // ★ 2026-11-18 新增：C1-A「收尾语打嗝」判据的守卫。
  //
  // 实测 97 个 turn（9.2%）里 ≥2 条 assistant 消息各带一次收尾语，
  // 其中 95 个是「第 1 条真回答（位置正确）+ 最后 1 条补记（多嗝一次）」。
  //
  // ⚠️ 这条判据的方向极易搞反：直觉是「收尾语要在最后，所以保留最后一条」，
  //    但实测形态是反的 —— 那样会把**正确的那条**删掉、保留补记上那次，
  //    而补记消息（「已补记 id=xxx」）本来就是历史上一直想消灭的东西。
  //    脚本里对此有专门断言。
  //
  // 只测判据（纯函数），不测 surface replace 的调用 ——
  // 那部分需要真实 session 对象，改由运行时探针 `[c1-probe]` 与日志验证。
  'selfcheck-c1-hiccup-plan',
  // ★ 2026-11-18 新增：C1-A 的**集成**验证（判据之外的那一半）。
  //
  // 上一个脚本只测纯函数判据。但判据对了、**调用链还可能没接上** ——
  // 这正是 AGENTS.md 记过的「reportBudget 静默失效」（函数在、调用点没了）。
  //
  // 本脚本三件事：
  //   ① 源码事实核对：turn-stopping 里确实调了 planHiccupFix 与 session.append
  //   ② 用假 session 跑集成逻辑，断言 surfaceOp 形状与替换范围正确
  //   ③ **非文本块（图片/工具调用）必须原样保留** —— 只替换 text 块
  'selfcheck-c1-hiccup-integration',
  // ★ 2026-11-18 新增：C1-A（修正版）—— **补记消息不该带收尾语**。
  //
  // 用户观察点破了真正的主症：
  //   「收尾语先出来，但下面还在执行指令，指令结束后打嗝并发出第二条收尾语」
  //
  // 实盘三轮（本会话）：turn 13/15 是「真回答 + 补记」各带一次 → 打嗝；
  // turn 14 只有补记带。**共同点是补记那条每次都带** ——
  // 它是插件 steer 出来的工具步骤，本来就不是「一轮回复」。
  //
  // v3 文案**已经写明**「不要加收尾语」，模型仍然加。
  // 三个版本的文案全部失败过（详见脚本头与 index.js 里那段注释），
  // 所以必须由**归档闸门**兜底 —— 与 filler-guard 拦住「。」同一个思路。
  //
  // ⚠️ 它只改 archive 里存的那一份，不改界面已显示的消息
  //    （后者需要 surface replace，已证实结构上不可能）。
  'selfcheck-c1-toolstep-heartbeat',
  // ★ 2026-11-18 新增：C4 的「跨轮状态必须按 sessionId 分键」守卫。
  //
  // 交接单记的是「3 个模块级变量未分键」，实测是 **5 个**。逐个体检后
  // 只有两个真影响正确性，本次改它们：
  //
  //   `turnStartedAt`  A 先打点，B 结算时算出的是 A 的时长（实测会翻倍）
  //   `logRouteHits`   A 调 /log 会记进 B 的计数，而这是「区分没写 vs 写了被拒」
  //                    的核心判据，串了这个区分就失效
  //
  // 另外三个（lastInjectionBytes / lastInjectionHasWriteRule / c1ProbeDone）
  // 已论证只影响诊断、且每次都会重写（分键等于造永不清理的 Map），不改，脚本里有白名单。
  //
  // ⚠️ 脚本里那条「行为隔离」断言不是查源码文本，而是用两个会话**交错跑**
  //    同一段算法并断言数字互不污染 —— 只断言「源码里有 Map」是恒真断言的近亲。
  'selfcheck-c4-session-scoped-state',
  // ★ 2026-11-16 新增：消息去重键的真实行为回归。
  //   守的是「不同 session 的同一 turn:step 不能撞键」—— 撞了那条原文永久丢失。
  //   抽成顶层纯函数 makeMessageKey 之前它**无法黑盒验证**：需要伪造两个会话
  //   消费相同 turn:step，而单会话测试里 sid 恒定，加不加前缀行为一样 →
  //   那种测试会绿却证明不了任何事。详见脚本头部注释。
  'selfcheck-message-key',
  // ★ 2026-11-17 新增：并发写入完整性（多进程）。
  //   守的是「并发写会不会丢」—— 记忆里唯一一次「丢到只剩 1 条」的实测记录
  //   是 D13（.md 时代的读-改-写），改 SQLite 之后从未实测过。
  //   这个脚本 fork 4 个真实进程同时写同一个临时库，断言成功次数 == 库里条数。
  'selfcheck-concurrency',
  'selfcheck-concurrency-multiproc',
  // ★ 2026-11-17 新增：serialize() 串行队列的行为回归。
  //   守的是「state.json 的读-改-写不会互相覆盖」。此前 serialize 只用在 2 处，
  //   registerProject / moveProject / /scope/rename 三条**没走锁** ——
  //   实测故障注入：去掉锁后并发注册 12 个项目，**12 个全丢**。
  //   2026-12-24 补 P1-1：锁被占用时独立并发必须排队而非误判 SERIALIZE_REENTRY
  //   （AsyncLocalStorage 区分同链重入与跨上下文并发），含副本注入自证（35 条断言）。
  'selfcheck-serialize',
  // ★ 2026-12-24 新增（P1-2）：/scope/rename 库已改名但 state.json 同步失败时，
  //   必须返回 HTTP 500 partial 而非 200 ok:true，client 对应 partial 红字分支不显示成功卡（12 条断言）。
  'selfcheck-scope-rename-state-sync',
  // ★ 2026-11-28 新增（待办 Z / W / Y）：延迟调度的资源纪律。
  //   三件同一反模式：**做了动作，却不接住那个句柄/结果** ——
  //     Z 裸 ROLLBACK 会顶掉原始错误；
  //     W 只写不读的变量让人以为「调用方能知道结果」；
  //     Y 裸 setTimeout 卸载后仍会再触发一次（且 checkWritableRoot 会写探针文件）。
  //   三条都**不报错、日志干净**，只能靠这种源码级断言守着。
  //   脚本内含反证段，验证「判据真的能失败」。
  'selfcheck-timer-disposer',
  // ★ 2026-11-28 新增（待办 D / G / A3）：指针文件与 state.json 的**损坏处理**。
  //   这两条链路的共同形态：**文件坏了 → 静默当成「没有」→ 上游覆盖写入 → 数据没了**。
  //     D · 指针写坏/读坏 → 重新选址并覆盖指针 → 记忆根静默漂移
  //     G · state.json 解析失败 → fallback → 下游 writeState 把坏文件覆盖掉
  //   判据（硬约束 15）：这是「该保留的信息真的会丢」，只是它不报错。
  //   ⚠️ 含**端到端段**：真的 createStore 跑一遍。写这个脚本时它就是靠端到端
  //      抓到 diag is not defined（源码级断言全绿，真跑起来第一行就崩）。
  'selfcheck-pointer-corrupt',
  // ★ 2026-11-28 新增：L####–#### 区间写法（维护手册 §4.9 盲区表第 ⑤ 类）。
  //   这条盲区 2026-11-21 就记下了「终点无人管，改 9999 四个脚本全绿」，一直没人补。
  //   本次补上时实测出 3 处真错（倒序 L702–696、区间没挪 L3283–3345、七页签三个数字全错）。
  //   判据分三层，**每层的局限都写在脚本头注释里** —— 覆盖不了的 27 处会被计数打印，
  //   不让「全绿」冒充「全查过」。
  'verify-l-ranges',
  // ★ 2026-11-28 新增（待办 E / N）：收尾语删除的安全网 + FTS 删除的参数纪律。
  //   E：①「没传 text」不再被当成「清除」（空 body / 漏传会让整句收尾语消失）；
  //      ② 删除前备份整份 policy.md（原先是零备份，而这项目没有任何地方存它的内容）。
  //   N: removeFts 的默认参数 null 已移除（contentless FTS 传空值 = 删不掉且报错名误导）。
  'selfcheck-heartbeat-delete',
  // ★ 2026-11-28 新增（待办 C / B2）：**唯一真正执行 `migrateRoot` 的脚本**。
  //   C：失败提示必须回答「我的记忆还在吗」—— 原先只有一句
  //      `String(error.message)`，用户在迁移失败后最怕的就是记忆没了，
  //      而事实是源目录一个字节都不动。现在断言 error 里带源路径 +
  //      「你的记忆没有动」+ 独立字段 sourceIntact/sourceRoot。
  //      还断言 sourceRoot 取的是 **try 之前的快照** —— 失败可能发生在
  //      setRoot() 之后，catch 里现读 store.root 会指向新根（把用户引到半成品）。
  //   B2：「目标目录非空」的文案必须说明「可能是上次失败留下的、删掉可重试」，
  //      否则用户会以为自己路径填错，而真实原因是他自己上次失败留的残骸。
  //      2026-12-27 落地哨兵 `.dsh-migrate-in-progress`：失败后目标留哨兵，
  //      源库修好后对同一目标重试必须成功；哨兵只在 source 行等于当前源 root
  //      时放行整个半成品目录，成功后只单文件 unlink 哨兵。
  //   ⚠️ 另有两条**反向**断言，别改成绿：
  //      ① migrateRoot 体内唯一的删除是对哨兵的单文件 unlink（包在 try/catch），
  //         不许出现 rm/rmSync/rmdir/递归删除（源侧只读）；
  //      ② 失败后**目标不被清理**（刻意取舍，见 migrateRoot docstring）。
  'selfcheck-migrate-root',
  //   配套故障注入（2026-12-27，B2 哨兵）：8 个变异（删哨兵放行 / 只放行只含哨兵 /
  //   不校验 source / 不删哨兵 / 改递归 rm / 不写哨兵 / 哨兵写在等待在途写之前 /
  //   去掉 try-catch），每个都必须让上面变红且指定对照组仍绿。
  //   ⚠️ 它改真实 index.js（跑完 sha256 逐字节还原），跑时不要并行改代码。
  'faultinject-migrate-sentinel',
  // ★ 2026-12-03 新增：待办 B —— 迁移窗口内的写必须补进新库。
  //
  //   守的那个 bug：`/root/move` 里 `migrateRoot`（定格快照）与
  //   `rebindDbStore`（切库）之间有一段窗口，期间 `dbStore` 仍闭着旧库，
  //   写只落旧库；新库是旧快照 → 那几条**不在新库**。
  //   `archive` 原文层不可再生，按硬约束 15 属数据丢失。
  //
  //   ⚠️ 它内置**反向验证**（第 4 段：关掉重放后主症断言必须变红）。
  //      若哪天第 4 段变绿，说明前面的断言已经测不到东西了 —— 别改绿。
  'selfcheck-migrate-window',
  // ★ 2026-12-04 新增：HTTP 路由准入检查（对应市场安全提示）。
  //
  //   守的 bug：`webServer.register` 挂上去的路由**默认不过** Connection 的
  //   来源校验，任何网页都能 fetch 本机接口读写整个记忆库。
  //   实测（未修时）Origin: https://evil.example.com → HTTP 200。
  //
  //   ⚠️ 但**绝不能**直接接 `connection.admit` —— 它要求 Cookie，而模型写
  //      流水用的是无 Cookie 的 `Invoke-RestMethod`，接了会全变 401。
  //      本脚本第 6 段专门断言「没有调用 admit / requestRejection」。
  //
  //   ⚠️ 第 5 段是反向验证：把 cross-site 判断删掉后，恶意请求必须**被放行**，
  //      证明第 2 段测的是真东西。它变绿说明整个脚本空转。
  'selfcheck-route-guard',
  // ★ 2026-12-04 新增：危险路由的「有意调用」闸门。
  //
  //   守的缺口：`checkRequestSource` 挡的是「请求来自哪」，但**挡不住同源页面**
  //   —— 用户随便打开的任何同源页面在浏览器看来都是自己人。
  //   对读接口最多算遗憾；对 `/purge`（物理删）和 `/root/move`（搬记忆目录）
  //   来说，一次误触就是不可逆的数据损失。
  //
  //   做法抄自同生态 `dsh-sticky-memory`：要求自定义请求头。有效性来自浏览器行为
  //   —— 跨站 fetch 带自定义头会触发 CORS 预检，本插件不返回 CORS 头，预检失败。
  //
  //   ⚠️ 第 2 段有一条**反向**断言：`/log` 与 `/search` 必须**不在**清单里。
  //      它们进了清单就是打断了模型写流水的主链路（硬约束 15：数据丢失）。
  //   ⚠️ 第 5 段是 6 个变异，每个都先自证「目标真的变了」。
  'selfcheck-danger-routes',
  // ★ 2026-12-04 新增：记忆目录 / 数据库文件的权限收窄。
  //
  //   守的缺口：目录默认权限是 Windows 继承出来的
  //   （`BUILTIN\Users: ReadAndExecute` + `Authenticated Users: Modify`），
  //   本机**任何用户账号**都能读走全部对话原文。2026-12-04 实测确认。
  //
  //   ⚠️ 两条设计纪律，脚本守着：
  //      ① 失败必须降级，绝不抛出 —— 它是加固，不是启动前提；
  //      ② 改完必须仍可读 —— 改错权限会让插件自己都打不开库。
  'selfcheck-dir-perms',
  // ★ 2026-12-11 新增：WAL 文件大小上限（`journal_size_limit`）。
  //
  //   守的缺口：SQLite 的 autocheckpoint 是 PASSIVE，把数据写回主库但**不缩文件**；
  //   而本插件从不在退出时 close（只有 rebindDbStore 会），所以「最后一个连接关闭
  //   时删 WAL」那条永远不执行 —— 文件永久停在历史峰值。2026-12-11 实测真实库：
  //   37.95 MB 的 WAL 里只有 686 帧有效（2.68 MB），其余 33.50 MB 是废弃帧。
  //
  //   ⚠️ 这个缺陷**从数据上看不出来**（条数、检索、体积统计全正常），只有磁盘不对。
  //   ⚠️ 第 ③ 段是反向验证：把 limit 改回 -1 后 WAL 必须停在 > 10 MB，
  //      证明第 ② 段测的是真东西。它变绿说明整个脚本空转。
  //   ⚠️ 用大事务撑峰值才测得出差异（小事务下 autocheckpoint 自己就稳在 4 MB）。
  'selfcheck-wal-size-limit',
  // ★ 2026-12-11 新增：请求体闸门 `interpretRequestBody`（8MB 上限 + 坏 JSON→4xx）。
  //   从 apply 闭包里的 readBody 抽出成顶层纯函数后可直接喂 Buffer。
  //   守卫 selfcheck-request-body，配套 faultinject-request-body（改坏必红）。
  'selfcheck-request-body',
  'faultinject-request-body',
  // ★ 2026-11-16 新增：§3.1 裸数字行号表的核对。
  //   verify-map 只认带 L 前缀的引用，§3.1 那张表写的是裸数字 →
  //   它**完全不受校验**。实测表里 15 行全部指错位置而 verify-map 报 0 处落空。
  'verify-symbol-lines',
  // ★ 2026-11-17 新增：P0 #5 / #6 两处「假绿断言」的故障注入守卫。
  //   为什么需要它：这两条断言被反复改错过三次 ——
  //   ① 原始版 `/A|B/` 任一成立；
  //   ② 改成「两词都出现」后，另一个**同名句子**在替它通过；
  //   ③ 再改成「都出现」后，INJECT_TEXT 是多段拼接，仍被别段满足。
  //   三次都是绿的，通读源码看不出来 —— 只有「改坏对应代码看它红不红」
  //   才能发现。所以把它固化成回归，而不是一次性排查。
  //   ⚠️ 它会临时改写 index.js（跑完逐字节还原 sha256），
  //      与 meta-mutation-test 一样：跑的时候不要并行改代码。
  'faultinject-p0-assertions',
  // ★ 2026-11-17 新增：macOS / POSIX 路径行为。
  //   守的是硬约束 14 —— 记忆目录必须留在工作区之外。
  //   在 POSIX 下 `expandRoot('')` 曾产出 `D:\<名称>`，被 resolve() 当相对路径 →
  //   记忆会**建进当前工作区**（那里是 LLM 可以随意操作的地方）。
  //   本脚本用假 platform + path.posix 在 Windows 上精确复现 POSIX 语义。
  'selfcheck-posix-paths',
  //   配套故障注入：确认上面那 23 条断言真的会红（含「Windows 分支不许变」）。
  'faultinject-posix-paths',
  // ★ 2026-11-17 新增：双会话撞键的**逻辑链端到端**验证。
  //   TODO.md 曾记「真实双会话同 (turn,step) 撞车时原文不丢」未验，
  //   当时的判断是「宿主 session/event 驱动不了，只能靠碰巧」。
  //   对了一半：事件源确实驱动不了，但**去重的四步都在插件自己代码里**
  //   （取键 → Set 判重 → appendArchive → 读回），所以用两个真实 store 实例
  //   喂完全相同的 (turn, step) 就能忠实复现撞车条件。
  //   ⚠️ 它证明的是「逻辑链端到端」，**不是**「宿主真实并发时序」——
  //      后者仍需两个真会话，别据此宣称全验完。
  'selfcheck-archive-collision',
  //   配套故障注入：去掉 sid 后必须红（守住 2026-11-16 那个「丢整轮原文」的修复）。
  'faultinject-archive-collision',
  // ★ 2026-11-17 新增：一次完整代码审查修掉的 7 个 bug 的回归。
  //   为什么要独立一个文件：这 7 个 bug 有共同点 ——
  //   **正常路径下行为完全不变，只有故障路径才暴露**。
  //   所以 46 个既有脚本全绿的情况下它们还活着。
  //   每条断言都标了 [回退验证]（把修复撤掉该怎么让它红）。
  'selfcheck-bugfix-20261117',
  //   配套故障注入：逐个撤掉修复，确认上面 42 条断言真的会红。
  //   2026-11-17 实测：8 个变异全部 KILLED。
  //   ⚠️ 它会临时改写 index.js / db-store.mjs（跑完 sha256 逐字节还原），
  //      跑的时候不要并行改代码。
  'faultinject-bugfix-20261117',
  // ★ 2026-11-17 新增：第二批修复（TODO 待办 L / A / C / P / O）的回归。
  //   L  search() 不过滤 review='retracted' —— 用户撤销的规则仍被当结论检索
  //   A  迁移失败不 close 连接 —— Windows 上锁库，备份/再迁移全失败
  //   C  copyTree 读目录失败静默 return 0 —— 迁移报「成功」但少文件且零日志
  //   P  Number(body.id) 接受 true(=1) / [7](=7) —— 传错类型会误删 id=1
  //   O  limit/offset 无校验 —— -1 静默返 0 条，2.5/1e21 直接 500
  //   收口方式：P 抽 parseId()、O 抽 clampInt()，各把 5-6 处变 1 处。
  'selfcheck-batch5-20261117',
  //   配套故障注入：逐个撤掉修复，确认上面 42 条断言真的会红。
  //   2026-11-17 实测：6 个变异全部 KILLED。
  //   ⚠️ 同 faultinject-bugfix：临时改写 3 个源文件，跑时别动代码。
  'faultinject-batch5-20261117',
  // ★ 2026-11-17 新增：batch5 里两条「故障路径」修复的行为验证。
  //   为什么需要单独两个脚本：
  //   修复 A（迁移失败要 close）和 C（copyTree 读失败要记账）都只发生在
  //   **故障路径**上 —— 正常跑一百次也不会走到。而构造真实故障要动真实库/真实目录，
  //   风险太高（2026-11-16 的 /root/move 事故就是「想测失败路径结果真的执行了」）。
  //   这两个脚本改用**临时目录 + 临时库**构造同样的故障，不碰用户数据。
  //
  //   verify-openmemdb-close：建一个「版本落后但结构是新的」临时库，
  //     让 ALTER 撞 duplicate column → 迁移必然失败 →
  //     **判据是抛错后能否立刻可写重开**（不能重开 = 连接没释放）。
  //     实测：撤掉修复后连临时目录都删不掉（EPERM），正是它要防的场景。
  //
  //   verify-copytree-failure：在临时目录里用一个**文件**冒充目录，
  //     `readdir` 抛 ENOTDIR（非 ENOENT）→ 必须记进 skipped。
  //     实测：撤掉修复后 skipped 从 1 条变 0 条，迁移会「报成功但少文件」。
  'verify-openmemdb-close',
  'verify-copytree-failure',
  // ★ 2026-11-17 新增：§3.3「apply 内部」行号表的故障注入。
  //   为什么需要它：§3.3 那个代码块原来是「裸 L#### + 中文描述」，
  //   **三个校验脚本全都不看它** —— 实测 13 处里 10 处指向无关代码，
  //   而当时三脚本同时报 0 失败。现已改成「L#### 类型:锚点 描述」，
  //   由 verify-map-forms 的**形态 J** 逐个核对。
  //   本脚本篡改**地图本身**（不改源码），确认：
  //     行号改错 / 锚点写错 / 类型写错 / 删掉锚点 —— 四种都必须变红。
  //   2026-11-17 实测：13 项全绿，地图按 sha256 逐字节还原。
  //   ⚠️ 它临时改写 docs/项目地图.md，跑时别并行改文档。
  'faultinject-form-j',
  // ★ 2026-11-17 新增：断点④ —— 归档时记录「这条消息带不带收尾语」。
  //
  // 为什么需要：双收尾语的主症是「补写那条消息又加了一条」，而原先只能
  // 事后查 archive 表判断 —— 那样会**数错对象**（把同一轮其它正常回复的
  // 收尾语也算进去），2026-11-17 实测因此得出过错误结论。
  //
  // 它守的是两个纯函数 `countHeartbeat` / `isHeartbeatLast`，
  // 用 `extract()` 从源码抽出来直接喂四种形态，不依赖任何 I/O。
  'selfcheck-heartbeat-breakpoint',
  // ★ 2026-11-18 新增：归档前的「纯标点填充物」闸门。
  //
  // 起因：补记那一步文案改到「不要输出任何文字」后，模型仍每轮发一个
  // 中文句号「。」，界面上孤零零挂一个「。」。三个文案版本全部失败。
  // 真正的放行点是代码里那一行：`'。'.trim()` 仍非空 → 照常归档、照常显示。
  //
  // 判据用 \p{P}（Unicode 标点），不写死「。」；刻意不拦 \p{S}（emoji），
  // 因为用户真的会发纯 emoji 的回复，那是有效内容。
  'selfcheck-filler-guard',
  // ★ 2026-11-19 新增：注入渲染的分段字节账 + 300 次确定性验证。
  //
  // 为什么需要它：生产端每轮只记**一个数** `lastInjectionBytes`（总字节）。
  // 总字节对得上，仍可能是「全局规则被挤掉了、而记忆索引刚好长了同样多」——
  // 静默失效。而 `## 全局规则` 是唯一来自 policy.md 的一段，它缺了以后
  // 每轮注入里的「心跳收尾语」就没了，模型不会报错，只是不再照做。
  //
  // 做法（与其它脚本不同的两处）：
  //   ① 它在**临时目录里自建虚拟库**，数据量按真实库只读统计的「等量蓝图」
  //      灌入（连每条文本的字节数都对齐），所以能复现出与生产**逐段相同**
  //      的字节账（实测总字节 6429，与生产差 0）；
  //   ② 渲染走**真实源码**：从 index.js 抽 renderFromDb / finishInjection /
  //      policyTextSync / activeLines 等 12 个函数，`new Function` 执行。
  //      不 import 是因为它们是 apply/createStore 的内部函数。
  //
  // 真实库只以 readOnly 打开做 SELECT，policy.md 只读复制，临时目录跑完即删。
  // ⚠️ 结论边界：它只证明「库与 policy.md 不变时渲染确定」，
  //    **不**证明「生产每轮注入成功」—— 后者看运行日志。
  'test-injection-sandbox',
  // ★ 2026-11-19 新增：检索词里的控制字符（实测复现的 500）。
  //
  // 起因：`GET /api/dsh-memory/search?q=a%00b` 直接 500
  // `{"ok":false,"error":"unterminated string"}`。
  // 根因是 FTS5 的 MATCH 用 C 字符串解析，`\u0000` 被当成字符串终止符。
  //
  // 为什么值得单列一个脚本，而不是塞进 selfcheck-pure-utils：
  //   ① 它有三层，pure-utils 只有纯函数那一层 —— 没有真实 FTS5 就证明不了
  //      「这条表达式拿去 MATCH 不会炸」；
  //   ② 它还带 `--self-test` 式的自证（内存里撤掉清洗行，断言必须变红），
  //      这套机制和 pure-utils 的抽取方式不同，混在一起会让两边都难读。
  //
  // 另一类危害比 500 更隐蔽：`\u0001` 不报错，却会被当成真实 token，
  // 导致「本该有结果的查询静默返回 0 条」。修复前没有任何断言守它。
  //
  // ⚠️ 它只改内存里的函数体，**不碰磁盘上的源文件** ——
  //   或临时目录里的源码副本，**不碰仓库文件** —— 不需要 sha256 还原。
  //   2026-12-24 补 P1-4：直接调 listEntries/listArchive 断言 q 清洗后为空时返回 0 条（40 条断言）。
  'selfcheck-query-nul',
  // ★ 2026-11-20 新增：流水**漏记判据本身**的行为回归。
  //
  // 为什么必须单独一个，而不是塞进现有的几个漏记相关脚本：
  //   · selfcheck-marker-hardened 只做**源码文本核对**（那句在不在），
  //     测不出判据算得对不对；
  //   · selfcheck-log-alive 守的是「写流水的通道还活着」；
  //   · meta-mutation-test 有 streak 变异，但要跑全套回归才生效，
  //     日常单跑看不见。
  //
  // 而 2026-11-20 实盘查出的三个问题**全在「判据算得对不对」这一层**：
  //   ① `turn-未记流水` 用 `wroteMemory`，而它只在「写进记忆根目录」时置位。
  //      log.ps1 在工作区、store.root 在 D 盘 → 判据恒真。当天 6 条全假阳性，
  //      其中 02:08 那条，7 秒前刚成功写入 id=1078。
  //   ② `write-streak-check` 的 diag 没有 sessionId，而 turn 是每会话各自
  //      从 1 数起的 → 按 turn 聚合必然串账。
  //   ③ record 不存在（纯思考轮）与真的没写被算成同一结果 →
  //      「漏记集中在纯分析轮」这个真实现象无法从数据里区分。
  //
  // ⚠️ 它用 extract 抽**真实源码里的判据**求值，不抄一份。
  //    自带反向自证：把三处临时修好 → 24/0 全绿；还原 → sha256 逐字节一致。
  //    磁盘上只读，不改任何生产文件。
  'selfcheck-write-miss-crosscheck',
  // ★ 2026-11-20 新增：工作区脚本 log.ps1 的自愈与版本同步。
  //
  // 为什么必须有：2026-11-19 夜里 log.ps1 的新版本（带 turnWrites 输出）
  // **一次都没跑起来** —— 三个工作区全停在 11-18 那版（718 vs 模板 1599 字节）。
  // 根因是判据 `if (await exists(scriptPath)) return false`：只看文件在不在，
  // 模板改了什么都不会同步，而且**静默**（返回 false 兼作「没新建」，
  // 上层只在该值为 true 时打 workspace-script-installed）。
  //
  // 这是「改了代码，但跑的不是这版」在**派生文件**上的形态。
  //
  // ⚠️ 当晚我是用临时脚本验的，跑完就删了 → 回归里这个函数零覆盖
  //    （grep ensureWorkspaceScripts _dbpreview/ 是 0 命中）。
  //    只要有人「顺手简化」改回 exists()，版本漂流立刻复发而回归全绿。
  //
  // 它从源码抽**真实函数体**求值（连同模板常量，用 new Function 拿到
  // 运行时真值 —— 源码里的 `\`` 是转义，直接截文本会写出坏文件）。
  // 全程在系统临时目录，不碰用户的 .dsh-fatfishdream-memory/。
  // 自带反向自证：把内容比对换成恒等 → 旧内容不再被覆盖 → 断言变红。
  'selfcheck-workspace-script-sync',
  // ★ 2026-12-13 新增：`log.ps1` 的完整性级别（IL）必须被抬到 Medium。
  //
  // 为什么补（2026-12-13 在 PS 5.1 机器上实测出来的**数据丢失级**缺陷）：
  //   DSH 沙箱给工作区目录打 `Low` 完整性标签，其下新建文件继承 `Low(I)`；
  //   而 PS 5.1 在 RemoteSigned 下**拒绝执行 Low IL 的未签名脚本**。
  //   `log.ps1` 是写记忆的主通道 —— 跑不起来 = 该工作区流水一条都写不进。
  //
  // 测四层：源码契约（两条分支都要调）/ 导出契约 / 降级不抛 / 真机 PS 5.1 实跑。
  // 自带故障注入：跳过真正的 icacls 后，「PS 5.1 能直接执行」那条必须变红
  //（实测注入后 19→16，失败 3 条，其中包含决定性那条）。
  'selfcheck-script-integrity',
  // ★ 2026-12-13 新增：IL 提升的**端到端接线**验证。
  //
  // `selfcheck-script-integrity` 验的是两件分开的事（源码契约 + 函数行为），
  // 但「① 真的连到 ②」是第三件事。本脚本把两者拼起来真跑：
  //   从源码抽 `ensureWorkspaceScripts` 的完整函数体，注入**真实的**
  //   `promoteIntegrityLevel`（不是替身），在临时目录造「沙箱工作区」
  //   （目录打 Low、脚本继承 Low），然后断言：
  //     · 全新工作区 → 文件变成 Medium → PS 5.1 真能跑
  //     · 内容已一致但仍是 Low → 也必须抬（最容易漏的分支）
  //     · 重复调用不重复跑 icacls
  //     · 故障注入：摘掉抬升后文件回落 Low、PS 5.1 真拒跑（对照组）
  'selfcheck-e2e-integrity',
  // ★ 2026-11-20 新增：收尾语解析器 + 文件替换的**行为**回归（两段）。
  //
  // 为什么补（2026-11-20 用覆盖扫描查出来的两个真空白）：
  //
  //   段 A `parseHeartbeatFromPolicy`：2026-11-19 刚重构成「单一来源」，
  //     而它**从没被任何回归脚本执行过** —— 只有 selfcheck-policy-sync
  //     按符号名抓源码文本，抓不到「解出来的句子对不对」。
  //     它的失效形态极其隐蔽：解析失败返回 ''→ countHeartbeat 得 null →
  //     heartbeat-turn-verdict 恒报 missing，看起来像模型没加收尾语。
  //     当晚就因此排查了整整一轮。
  //
  //   段 B `replaceFile`：同样零覆盖。它是 atomicWrite 的底座，
  //     正常路径只有一步 rename，Windows 目标被占用时才走
  //     「挪到 .bak → 写新的 → 失败就回滚」那条复杂路径。
  //     **这条路径正常跑一万次都不会执行**，但写错就会让用户的
  //     policy.md 凭空消失。
  //
  // 断言重点：A 段钉四种句式（新/旧/行在但截不出/没有行）+ 读写互为逆运算；
  //          B 段钉「任何失败分支都不许让目标文件消失」，含双重失败时的报错内容。
  // 两段都带反向自证（改坏对应实现 → 断言变红）。
  // 全程用系统临时目录，不碰用户的 policy.md 与记忆目录。
  'selfcheck-heartbeat-parse-replace',
  // ★ 2026-11-20 新增：`assertSupportedSchema` 与 `pointerPath`（最后两个覆盖空白）。
  //
  // 补之前 `grep <函数名> _dbpreview/` 是 0 命中。两者性质完全不同：
  //
  //   A `assertSupportedSchema` —— **死代码**（已登记 knownDead 白名单）。
  //     它是「注册工具前的 schema 自检」，而硬约束 1 让本插件永久不注册工具。
  //     怎么躲过死代码检测的：`usageOf` 原来只跳过定义行，而它在函数体内
  //     **递归调用自己两次** → 被算成「有引用」。2026-11-20 修了 usageOf
  //     （排除自递归）后才暴露。测它是为了证明「留着的那段死代码是对的」。
  //
  //   B `pointerPath` —— 有真实调用点（readPointer / writePointer），但从未单独验证。
  //     它错位的后果：指针读不到 → 每次启动回退盘符探测 → 用户自定义记忆根静默丢失。
  //     依赖 homedir()，所以只能靠**注入假 homedir** 测，绝不碰真实 home。
  //
  // 附带记录一个事实（不断言正确性）：`POINTER_FILE = '_root.json'` 与实际使用的
  // `memory-root.json` **不一致**，且全文件零引用 —— 工具路线遗留，不影响行为。
  'selfcheck-schema-assert-pointer',
  // ★ 2026-11-20 新增：用户实报的「显示已停用」开关失效。
  //
  // 现象：停用了一条全局规则，勾选「显示已停用的」看不到它。
  // 实测（本机）：不带 status → 8 条全 active；status=all → 9 条（多 1 条 stale）。
  //
  // **后端是对的**（index.js 那段 2026-11-16 的注释专门讲了为什么不能传 undefined）。
  // **前端漏了**：`if (!showInactive) params.set('status', 'active')` ——
  // 勾选时什么都不传 → 后端回落 active → 停用条目永远列不出来。
  //
  // ## 为什么之前没有任何脚本抓到（这是本条最值得记的部分）
  //
  //   · `audit-rules.mjs` 那条规则守的是**后端**（`|| 'active'` 附近有没有
  //     `includeAll`），后端确实改好了 → 一直绿；
  //   · `selfcheck-full.mjs` 只核对依赖数组里**有没有** `showInactive`，
  //     不核对**它的值有没有真的被用上**。
  //
  // 于是**两端各自的测试都绿，接缝是断的**。这类 bug 的判据：
  // 「一个跨两端的约定，有没有一端在测试里被验证过它真的传了？」
  //
  // ⚠️ 本脚本是**静态**的：证明接线对，证明不了真实数据出现 ——
  //    那要靠带/不带 status 的 total 对比（见脚本 E 段打印的基线）。
  // ⚠️ 写它时踩过一次「断言命中注释」：修复时我把旧写法留在注释里作对照，
  //    第一版断言直接匹配原文 → 假红两条。现在统一 `stripLineComments()` 后再生效。
  'selfcheck-show-inactive-wire',
  // ★ 2026-11-20 新增：`log.ps1` 的**输出信息量**（不是「能不能写进去」）。
  //
  // 守的是同一个病的三次复发：
  //   ① 2026-11-19 `turnWrites` —— 脚本只打 `ok id=N turn=M`，同一轮连写 5 条
  //      我看不出那是 5 条还是 5 轮；
  //   ② 2026-11-20 `topic` —— 我调用时只传一个参数，`$Topic` 是 null →
  //      请求体没 topic → 服务端补「开发日志」。正文写着「判为闲聊」，
  //      **实际归进开发日志**，而输出一个字都没提 topic。
  //
  // 病根一句话：**脚本把服务端的响应剪裁成一行，剪掉了判断对错所需的信息。**
  //
  // 之前没有任何测试守这个 —— 它们全在测「能不能成功写进去」。
  //
  // 本脚本三层：
  //   ① 模板文本层（topic / turnWrites / 未传提示 必须在 Write-Output 里）
  //   ② **真实执行层**：临时目录放脚本 + 独立进程 mock server + 真跑 pwsh，
  //      断言 stdout 的实际文字（传 topic / 不传 topic 两组）
  //   ③ 自证（删掉 topic 输出 → ① 和 ② 都必须红）
  //
  // ⚠️ 两个实测过的坑，写在脚本注释里：
  //   · mock server **不能跑在同一进程**（spawnSync 会阻塞事件循环，
  //     server 永远 accept 不到连接 → status=null，8 条假红）；
  //   · 自证不能对整模板匹配 `$r.topic`（「未指定 topic」那行也含它，
  //     删掉成功输出后仍命中 → 自证假红）。
  'selfcheck-logps1-output',
  // ★ 2026-11-20 新增：真实漏记数据的**统计口径**回归。
  //
  // 背景：「04:00 后 24 轮里 18 轮漏记」这个数字，当天是**临时脚本算的、跑完就删**，
  // 于是它**无法复现** —— 下次谁觉得可疑，都得重新手写统计，而重写出来的数字
  // 一旦不同，谁也说不清是「数据变了」还是「口径变了」。
  //
  // 现有夹具：`fixtures/turns-2026-11-20.txt`（181 行，逐字节冻结的日志切片，
  // 带 sha256）+ `fixtures/turns-2026-11-20.expected.json`（已知答案）。
  //
  // 它守的是**四个实测过的串账陷阱**，每一个都对应一个真会算错的错法：
  //   ① 只按 turn 号聚合（turn 每会话各自从 1 数起）→ 27 行 / 漏 19（正确 25 / 18）
  //   ② 配对键用 ts 而不是 (sessionId, turn) → 配对只剩 8/62（正确 36）
  //   ③ 把无 sessionId 的老行并进会话口径 → 20 行老行混入
  //   ④ 拿 turn-end 当分母 → 26 轮「没有结算」被当成「漏记」
  //
  // ⚠️ 它守的是**统计口径**，不是「模型该不该写流水」（那是模型行为，回归测不了）。
  // ⚠️ 自带 5 个故障注入（M1–M5），每个都先断言锚点唯一再注入。
  //    写这个脚本时我自己踩了三处：注入打到守卫行之前、锚点打在窗口内（那里只有一个
  //    会话，变异天然无效）、streakTs 的 TDZ —— 都已写进脚本注释。
  'selfcheck-miss-audit',
  // ★ 2026-11-20 新增：`client.js` 的日期筛选必须用**本地日期**。
  //
  // 用户实报：「你还是把服务器时间和本地时间算成两天」。
  // 实测（本地 05:23，UTC 还是前一天）：点「今天」→ 筛出 2026-11-19，
  // 当天流水一条都看不见，反而显示昨天的 520 条。
  //
  // **根因**：`client.js` 三处用 `toISOString().slice(0,10)` 取日期，
  // 而 `toISOString()` **永远输出 UTC**。本机 UTC+8，每天本地 00:00–08:00
  // 这 8 小时 UTC 还停在前一天 → 整差一天。
  //
  // **为什么躲过了所有既有测试**：那个 bug 在 `client.js`，而回归里
  // **没有任何东西执行 `client.js`**（浏览器模块，Node 里跑不了 __ModuleLoader__）。
  // 既有测试全在测后端，而后端早就是本地时间了 —— **后端一直对，断在前端**。
  // 与 `selfcheck-show-inactive-wire` 同型（两端各自绿、接缝是断的）。
  //
  // ⚠️ 关键做法：**假造一个「本地与 UTC 不同日」的时刻**再断言。
  //    若拿现在的时间跑，且恰好在 08:00 之后，本地与 UTC 同一天，
  //    bug 与修复表现完全一样 —— 那种断言会绿，却什么都没证明。
  //
  // ⚠️ 另一处：所有「不许出现 toISOString」的断言都先 `stripComments()`。
  //    因为修复时**故意把旧写法留在注释里作对照**，直接匹配原文会假红
  //    （2026-11-20 已经在这个坑里栽过两次）。
  'selfcheck-client-local-date',
  // ★ 2027-01-02 新增：`fmtTime` 夏令时日期差回归（子进程 TZ=America/New_York / Asia/Hong_Kong）。
  //   修复前本地午夜相减在春季切换日后把「昨天」显示成「今天」；从源码抽真实函数体，
  //   12 个行为用例 + 3 个结构/前提断言，3 个临时副本变异均 exit=1。
  'selfcheck-client-fmttime-dst',
  // ★ 2026-11-20 新增：`policy.md` **前两行格式**是硬性的。
  //
  // 用户定：第 1 行 `## 给模型的规则`、第 2 行「- **每轮必须无条件执行** …log.ps1…」。
  // 无论发生什么（初始化覆盖 / 删收尾语重建 / GUI 反复改），这两行都不许动。
  //
  // **用户实报的 bug**：GUI 里删掉收尾语再重新填进去，
  // 「必须执行」会变成第三行 —— 因为 `writeHeartbeat` 的 `else` 分支
  // 用 `anchor = /^(#{1,2}.*给模型的规则.*\\n)/m` 把新行**插到标题正下方**。
  //
  // ⚠️ 这类 bug 尤其难测，因为**它依赖初始状态**：
  //    · 若收尾语本来就在第 2 行 → 插回第 2 行 → 看起来正常（我第一次就栽在这）
  //    · 若「必须执行」在第 2 行 → 收尾语插进去 → **把规则挤到第 3 行**
  //    所以本脚本用**四种文本形态**分别喂，其中三种是「必须执行在第 2 行」。
  //
  // ⚠️ 并且必须测 **CRLF** 输入 —— 第一版 `locateRulesSection` 在归一化文本上
  //    算字符偏移，套到原始 CRLF 文本上每行少算 1 个字符，
  //    插入点落在句子中间（写出来是「…不许套模板\n。\n」）。
  //    本机 policy.md 正是 CRLF，不测它就是没测。
  'selfcheck-policy-first-two-lines',
  // ★ 2026-11-20 新增：**补记（漏记自动补写）整条链**的两条防线。
  //
  // 为什么必须补：补记从「子代理」重写成「`prepareCall` 直连模型」之后，
  // 整块代码（`resolveLocalBaseUrl` / `runBackfillTask` / `generateBackfillText`
  // / `enqueueBackfill` / `pumpBackfill` / `collectTurnTexts`）**一条回归都没有**。
  // 实测确认：`_dbpreview/` 里 `backfill` 的命中是 **0 处**。
  //
  // 于是「补记能用」这个结论只活在某一天的日志里（12:56:41 那次手工实测），
  // 第二天谁改坏了也没有任何脚本会红 —— 而补记坏掉的表现是
  // **漏记 + 无补记**：日志干净、界面正常、health 全绿，只是记忆不存在。
  // 硬约束 15 把这类归为**数据丢失**，不是体验问题。
  //
  // ⚠️ 这两条尤其容易写成「断言在，被测的差异不在」：
  //    `resolveLocalBaseUrl` 原来是内联在 `apply` 闭包里的（直接摸 `ctx`），
  //    测它只能比对字符串 —— 那种断言在真正该失败时不会红。
  //    所以先给它加了两个**带默认值**的注入参数（`getService` / `env`，
  //    默认就是原来的 `ctx.get` 与 `process.env`，生产行为零变化），
  //    测试才能执行**同一份源码里的函数体**。
  //
  //    改源码时若动了抽取锚点，这两条会**明确报锚点失配并以非 0 退出**，
  //    不会静默变成 0 断言 0 失败。
  'selfcheck-backfill-base-url',
  'selfcheck-backfill-accounting',
  // ★ 2026-11-20 新增：补记链的**隐性缺陷**（五处，全部无症状）。
  //
  // 前两条守「根地址怎么拿」与「记账污不污染」；这一条守的是排查时
  // 挖出来的另外五处，它们的共同点是**测试全绿、日志干净、行为是错的**：
  //
  //   ① `logRouteHits` 在 `turn-stopping` 里被提前删 → `backfill-check` 恒读 0
  //      （实测全部日志 17 次，`routeHits` 分布是 `0 → 17 次`，一次非 0 都没有）
  //   ② POST 的 `fetch` 没超时 → `backfillBusy` 永不释放 → 整个补记永久停摆
  //      （已复现：永不 resolve 的 fetch，3 秒后 busy 仍 true、队列积到 24 条）
  //   ③ `backfillDone` 只增不减 + 全部 `retryable: false` → 失败一次永久放弃
  //   ④ `retryable` 写了 5 处、读了 0 处 —— 恒假字段（AGENTS.md 明令禁止）
  //   ⑤ `task.scope` 算了不用 → cwd 为 null 时 `/log` 回落 `process.cwd()`，
  //      实测静默写进 `desktop`（探针数据已清理）
  //
  // ⚠️ 第 ⑦ 段是**反向守卫**：修 ① 最容易「修过头」把「本轮写了就跳过」整段删掉，
  //    修 ③ 最容易无条件释放 key 导致同一轮反复补。只测「该拦的拦了」会漏掉这些。
  'selfcheck-backfill-hidden-bugs',
  // ★ 2026-11-21 新增：**收尾语混进流水正文**要有痕迹。
  //
  // 用户实报：另一工作区（ForzaOverlay）的流水 `id=1331` 正文里含「大肥鱼是漂亮老婆」，
  // 而那正是 `policy.md` 的收尾语。查证是**合法引用**（正文在概括「用户夸了这句」），
  // 但**当时分不出真假** —— 「提到收尾语」和「把收尾语抄进正文」在检索里长得一样。
  //
  // 修法是 `/log` 写入时记一行 `log-heartbeat-in-text`，带 `hits` 与 `last`：
  //   · 出现在中间 → 多半是引用
  //   · 出现在**末行** → 高度可疑（收尾语被当成结尾写进去了）
  //
  // **只记录，不拦截、不改写** —— 拦了会丢真实内容，改了就是替调用方做决定。
  //
  // ⚠️ 本脚本第 ① 段有一条**反直觉**的断言：现场样本的 `hits` 必须**等于 0**。
  //    因为正文写的是「大肥鱼是漂亮老婆」（无感叹号），而收尾语带「！」。
  //    那个 0 是**正确行为**，不是漏判 —— 放宽判据会让每条讲这事的流水都报警。
  'selfcheck-log-heartbeat-in-text',
  // ★ 2026-11-26 补登记。这个脚本 2026-11-24 就写好了、能跑、PASS=18，
  //   但**从来没进过 SCRIPTS** —— 一条活着却没人跑的防线（git log -S 确认从未登记）。
  //   它守的是「POLICY_TEMPLATE 与 policy.md 的口径一致」：模板不能夹带私人内容、
  //   policy 多出的行要可解释。缺了它，模板漂移不会有任何症状。
  'verify-policy-template-sync',
  // ★ 2026-11-28 新增：`rebindDbStore` 读不读 `close()` 的返回值（待办 X）。
  //
  // `dbStore.close()` **不抛错** —— 它把失败包成 `{ok:false, error}` 返回
  // （体内 0 处 throw）。原来 `rebindDbStore` 只有一个 `catch`，
  // 等于**守着一扇不存在的门**：那个 catch 是恒假分支，而真正的失败信号
  // （旧句柄没关掉）彻底消失，GUI 照样收到 `dbRebound: true`。
  //
  // 来历值得记住：**2026-11-16 把 close() 改成「返回失败」时只改了生产端，
  // 没改消费端** —— 能力做了、信号有了，就是没人看。本项目记过
  // 「写死了值、却没人读的字段 = 恒假分支」，这是同一族的另一半。
  //
  // 修法：判断抽成顶层纯函数 `classifyCloseResult`（置文件末尾，前 9675 行零位移），
  // 这样才能从源码抽出来直接喂各种返回值 —— 否则 `rebindDbStore` 在 `apply`
  // 闭包里，要测它得注入 `config`/`dbPath`/`initDbStore`/`diag`/`dbStore` 一整套。
  //
  // ⚠️ 两层断言缺一不可：纯函数级（分类对不对）+ 接线级（rebindDbStore 真的调了它、
  //    顺序对、failure 不污染返回值）。**只测纯函数的话，把调用删掉照样绿。**
  //    变异 6 个全 KILLED，其中 M1 = 完整退回旧实现。
  'selfcheck-db-rebind-close',
  // ★ 2026-12-12 新增：工作区清理（scope 物理删除）的回归 + 配套故障注入。
  //
  // 守的缺口：这是全系统**唯一能物理删除 archive 原文**的入口，不可逆。
  // 它的正确性几乎全靠一批纯判断（禁止空/__global__/all、双确认、行数指纹、
  // 一次性令牌、共用 scope 识别）加一条危险的 DB 流程（备份→备份校验→
  // 逐行 removeFts 删除→事务→VACUUM→manifest）。
  //
  // ⚠️ 第 2 段用**真实临时库**（不碰用户库）：断言「备份可打开且行数吻合」、
  //    「删后 FTS 无孤立索引（直接数 archive_fts 里 rowid 不在主表的行 ——
  //    只验 listArchive 会漏，因为主表删了 JOIN 回来也是 0）」、
  //    「profile / emotion 一行未动」、「全局规则仍可检索」。
  // ⚠️ faultinject 5 个变异，每个都必须让 selfcheck 变红，跑完 sha256 逐字节还原。
  'selfcheck-scope-delete',
  'faultinject-scope-delete',
  // ★ 2026-12-12 新增：H1/H2 修复守卫的故障注入（审计后补）。
  //
  // 为什么单独一个：数据安全审计实测过，把「备份校验整段」删掉、VACUUM 换成
  // SELECT 1、不调 onAfterDelete 这三条真防线后，selfcheck 仍 **62/62 全绿**。
  // 本次补了第 3 段（H1 窗口取消 / H2 脏行 / hookError / vacuum 字段），
  // 本脚本负责证明**新补的断言也会红**，别再出现「补了但测不到」。
  //
  // ⚠️ 它改真实 `db-store.mjs`（跑完 sha256 逐字节还原）。跑时不要并行改代码。
  'faultinject-scope-delete-guards',
  // ★ 2026-12-12 新增：**从备份恢复单个工作区**的回归 + 故障注入。
  //
  // 为什么必须有：数据安全审计指出「备份文件生成了」这件事看起来像退路，
  // 但全仓**没有一处**写过「怎么把某个 scope 捞回来」、也没有脚本执行过恢复逻辑。
  // 按本项目判据，那叫零覆盖 —— 退路从未被验证过。
  //
  // ⚠️ 它跑的是**真实子进程**（`tool-restore-scope.mjs` 末尾有 process.exit，
  //    import 会终止测试进程），参数与用户手敲的完全一致。
  // ⚠️ 样本库由脚本用 `createDbStore` **现造**（schema v6：`desktop` 4 条 logs
  //    + `otherscope` 提供高 id，用来验「恢复后 id 是新分配的」）；
  //    造不出来会**明确判失败**（不是跳过 —— 跳过等于 0 断言 0 失败，是假绿）。
  //    （2026-12-14 前它读的是本机真实备份 `_scope-delete-backups\...desktop...db`，已解耦。）
  // ⚠️ 配套 faultinject 拆 4 处（syncFts / 真写 / 幂等两层 / 同文件保护），
  //    每个都必须让 selfcheck 变红。
  'selfcheck-restore-scope',
  'faultinject-restore-scope',
  // ★ 2026-12-13 批 4：硬约束 #1–#5 从散文升级成可执行静态校验（方案 §4.2）。
  //   在此之前这 5 条只有 AGENTS.md 一句话，违反了没有任何脚本会红。
  //   ⚠️ AGENTS.md 里 #1–#5 的条文仍保留（编号被引用 168 处），本脚本只是第二道防线。
  'verify-hard-constraints',
  //   配套故障注入：临时目录拷贝注入（不碰真实 index.js），5 个注入各证明对应判据会红。
  'faultinject-hard-constraints',
  // ★ 2026-12-13 新增（A1）：updateText 对 emotion 表可写。
  //   emotion 是四张表里唯一没有 topic 列的（profile/rules/logs 都有），
  //   updateText 的通用分支硬查 `SELECT text,topic` 必抛
  //   `no such column: topic` → 路由 catch 返 400，GUI 编辑情绪正文每次必失败。
  //   自带故障注入（系统临时目录拷贝，不碰真实源码）：M1 撤掉 emotion 分支
  //   （= 修复前代码）断言必红；M2 跳过 emotion 的 syncFts 证明 FTS 断言不恒真。
  'selfcheck-emotion-updatetext',
  // ★ 2026-12-14 新增（A2）：purgeByStatus / hardDeleteOne 复用 removeFtsRowSafe。
  //   contentless FTS 对「主表有、FTS 无索引」的历史脏行执行 'delete' 会抛
  //   `database disk image is malformed`——待删集合里只要有一条脏行，整批
  //   删除失败，报错还把人引向「库坏了」死路。deleteScope 早已防住（审计 H2），
  //   A2 补齐另外两个删除入口。自带故障注入（系统临时目录拷贝，不碰真实源码）：
  //   M1/M2 把两处换回 removeFts（= 修复前代码），断言必红。
  'selfcheck-fts-safe-delete',
  // ★ 2026-12-14 批 3（C3）：readHeartbeat 必须走 readCached（mtime+size 双校验缓存），不许裸 readFileSync。
  //   它每条 assistant 消息都跑，审计实测 187µs/次 vs readCached 6µs；readCached 对 ENOENT
  //   返回 undefined 而非抛错，替换处显式抛回走原 catch 的诊断路径（「policy.md 消失」不静默）。
  //   行为级用真实源码切片注入假 fs（首读真读 / 二读走缓存 / mtime 或 size 单独变化失效重读）。
  //   自带故障注入（系统临时目录拷贝，不碰真实源码）：修复回滚成裸 readFileSync，断言必须红。
  'selfcheck-heartbeat-readcached',
  // ★ 2026-12-14 批 4（C6）：fatfishSteerGuard 会话键必须在 turn/end 清理。
  //   防循环闸门以会话为键 set「上次提醒的 turn 号」，修复前全文件无 delete —— 长驻进程
  //   每会话永久留一条。审计判定可删：两个读点（turn-stopping 防循环 / 归档剥离 C1-A）
  //   都是「与当前 turn ===」比较，跨轮必不命中；steer 契约保证补记步消息先于本轮
  //   turn/end 到达。行为级用真实源码切片 + 假 Map 跑两轮（set → turn/end 清 → 键消失
  //   → 下轮 set 重建 + 同轮判重），并断言「删 vs 残留」对下一轮判定结果逐点一致。
  //   自带故障注入（系统临时目录拷贝，不碰真实源码）：M1 拆掉清理调用、M2 set 值偏移，
  //   各自子进程重跑自身必红且不误伤指定绿断言。
  'selfcheck-c6-steerguard-cleanup',
  // ★ 2026-12-15 新增：三项修复（J2×J3 判据 / 删除令牌顺序 / UNC 拒收）的**行为级**回归。
  //
  // 为什么不能塞进现有脚本：
  //   · `selfcheck-policy-sync` 只覆盖 ensureLayout 的覆盖行为，没有
  //     「坏 state 被 readState 隔离后缺 policy.md」这条叠加场景 ——
  //     那正是「曾经初始化过，却被误判成全新空根」的那个洞；
  //   · `selfcheck-scope-delete` 测的是**纯逻辑 + deleteScope**，路由层
  //     （令牌检查时机 → 错误码）从来没有被执行过。重放旧令牌得到的是
  //     「确认条数与当前合计行数不一致（当前 0 行）」而不是「令牌已使用」，
  //     用户会以为自己数错了 —— 只有真发一次重复请求才看得见；
  //   · `selfcheck-migrate-root` 真调 migrateRoot，但没有 `/root/move` 路由层的
  //     UNC 拒收断言；而 UNC 只要漏过校验就会去 mkdir 网络共享。
  //
  // 做法：临时根 + 假 ctx 调**真实** `apply()`，从 `webServer.register` 捕获
  // 真实 handler，构造带 headers 的 req（可被 `for await` 读取）与 mock res。
  // ⚠️ 进 apply **之前**把 USERPROFILE/HOME 指到临时目录（apply 会 writePointer，
  //    不改环境变量就覆盖用户真实 `~/.dsh/memory-root.json`）；
  // ⚠️ UNC 探针固定用 `\\\\127.0.0.1\\<不存在的共享名>`，即使变异后真的走到
  //    migrateRoot 也必然失败（实测 ~7ms），不碰任何真实共享。
  'selfcheck-route-hardening',
  //   配套故障注入：6 个变异（判据退回 / 隔离前缀失效 / 前置检查删除 /
  //   前置检查挪回 validate 之后 / 拦下指纹不符 / UNC 守卫删除），每个都必须让
  //   selfcheck 变红，且**指定对照组仍绿**（防止「红只是碰巧」）。
  //   ⚠️ 它改真实 index.js（跑完 sha256 逐字节还原），跑时不要并行改代码。
  'faultinject-route-hardening',
  // ★ 2026-12-18 新增（2026-12-24 扩第二个开关并补冲突审计回归）：增强功能（第 9 页签 + 工具并发调用提示段 + 隐藏 wait_agent）。
  //   纯逻辑（归一化 / 文案 / 文件缺失与坏 JSON 语义）+ 源码级（装载时闸门、
  //   parseJson、路由、迁移搬文件、GUI 页签、disableWaitAgent 的
  //   restrict({ deny: ['wait_agent'] }) / ctx.inject(['agents']) / agent.ctx.effect 清理、
  //   A1 sticky、A2 restartRequired、A3 健康 13 项与 registrationErrors、B5 迁移等待、
  //   B6 读错不覆盖）+ 自带 11 个故障注入（两个装载闸门、files、deny 名、sectionError 层级、
  //   A1 成功清错、B6 闸门、B5 await、A2 公式、A3 健康恒 ok、FI⑪ disableWaitAgent
  //   restartRequired 退回 effective；101 条断言，含 1 条锚点唯一）。
  //   ⚠️ 开关「重启后生效」：关闭时连 section 都不注册（零注入），不是注册后返回空串。
  'selfcheck-enhancements',
  // ★ 2026-12-22 并入（2026-12-24 扩第二个开关并补冲突审计回归）：增强功能的运行时回归（源自 12-18 临时验证脚本）。
  //   假 ctx 真调 apply() 与真实路由 handler：A 开启 / B 关闭 / C 缺文件 / D 坏 JSON /
  //   E 缺 systemPrompt.section / F section 注册抛错；G disableWaitAgent 开启（已有/新 agent
  //   restrict、agent.ctx.effect 清理、卸载释放、agentsRestricted、不注册 agent/disposed）；H 关闭时零操作 + POST 契约
  //   （disableWaitAgent / batchToolCalls / enabled 旧别名 / 400）；I restrict 抛错；
  //   J 失败后新 agent 成功仍 sticky；K enhancements.json 读盘错误（目录）不覆盖；
  //   L 等长 JSON + 精确同 mtime 下缓存失效与不回滚（P1-3）；
  //   M registrationErrors 运行时故障注入（M1 整事件注册失败 → failed 恰为 ['event:tools/result']；
  //   M2 同事件部分 handler 失败仍 attached 但按 regErr 判红；M3 全文件去注释扫描 agent/disposed
  //   零注册 + PROBE 12 旧切片外变异 + 临时副本运行时自证）；
  //   覆盖 A–M 十三个场景；每场景断言记忆 context 与 /state health（13 项；126 条断言）。
  'selfcheck-enhancements-runtime',
  //   根目录迁移回归：root/move 搬 enhancements.json、迁移后 GET/POST 指向新根、读盘缓存失效。
  'selfcheck-enhancements-migrate',
  // ★ 2026-12-24 新增（P2-1～P2-5 + 复核补修）：增强与迁移边界回归 + 12 组副本/内存变异自证。
  //   /root/move 409 互斥与 claimedRootMove（非认领请求不误清锁，含 scopeDeleteBusy 同构修复）、
  //   disableWaitAgent effective 初值与 agentsScopeReady 诚实、POST 坏 JSON 400 / 超限 413 与流式早停、
  //   client 部分挂载后关闭状态行与默认关闭不误报、非对象 JSON corrupt:true（68 条断言，全程临时目录）。
  'selfcheck-enhancements-edge',
  // ★ 2026-12-24 新增（P3 B5）：B5 迁移窗口 409 与队列内检查先于写盘、迁移前等待在途写的**行为级**回归。
  //   写盘门闩冻结 atomicWrite、队列内 409、顺序断言（pos > 0 判据）、3 个副本变异区分入口/队列层；
  //   52 条断言，全程临时目录，不碰真实记忆根。
  'selfcheck-b5-migration-race',
  // ★ 2026-12-24 新增（P3）：增强功能页两组开关状态行的真实渲染表达式行为矩阵（20 场景）+ 4 组内存故障注入自证。
  //   只读 client.js 源码文本，不启动 DSH；37 条断言。
  'selfcheck-enhance-tab-status',
  // ★ 2026-12-24 新增（P0）：meta-mutation-test 主入口守卫、单实例锁与中断恢复保护。
  //   import 不触发变异、--dry-run 匹配、活锁拒跑、恢复函数可用、未守卫副本自证（35 条断言）。
  'selfcheck-mutation-tool-guard',
  // ★ 2026-12-27 阶段 1 审计修复回归（每项一个独立脚本，全部使用临时目录/临时库）：
  //   A08 policy.md BOM 读取链；B09 locateRulesSection 无尾随换行；
  //   B10 注入兜底命令 UTF-8 + usageLines 文案；B08 初始 root 相对路径/~foo 守卫；
  //   B11 isInside realpath/junction 守卫；A02 moveProject 保留 .scope；
  //   B12+C18 openMemoryDb 统一 close/WAL 校验/VACUUM 留痕；
  //   A09 FTS 更新路径保护历史脏行；B13 查重/setReview/hardDeleteOne 守卫。
  'selfcheck-audit-a08-policy-bom',
  'selfcheck-audit-b09-rules-newline',
  'selfcheck-audit-b10-fallback-utf8',
  'selfcheck-audit-b08-root-paths',
  'selfcheck-audit-b11-is-inside-realpath',
  'selfcheck-audit-a02-moveproject-scope',
  'selfcheck-audit-b12-open-db',
  'selfcheck-audit-a09-fts-dirty-update',
  'selfcheck-audit-b13-store-guards',
  // ★ 2026-12-29 审计复查第二批（fix-txn-nesting）：db-store 全部 BEGIN 站点走统一事务标记
  //   （beginTransaction/commitTransaction/rollbackTransaction；15 断言；临时副本注入嵌套调用）。
  'selfcheck-audit-txn-nesting',
  // ★ 2026-12-27 阶段 2 审计修复回归（A04/A05/A06，全部临时目录 + 真实源码行为断言）：
  //   A04 /log 内部错误 503/500 + retryable 与补记重试（51/0；4 变异自证）；
  //   A05 /log 显式 scope 校验、删 process.cwd() 回落与补记无 scope 不入队（48/48；6 变异自证）；
  //   A06 recordTurnLogWrite 单一记账入口与补记只看 wroteCount（37/37；6 变异自证）。
  'selfcheck-audit-a04-log-5xx',
  'selfcheck-audit-a05-log-scope',
  'selfcheck-audit-a06-turn-write-accounting',
  // ★ 2026-12-27 阶段 3：A11 全局规则 kind 统一 pref（D01 选 A；53 断言，4 变异自证）。
  //   覆盖 createEntry 服务端强制、upgradeToGlobal 同 UPDATE 置 pref、
  //   AddRuleForm 客户端 payload 与 /entry/create diag 实际 kind；全程临时目录。
  'selfcheck-audit-a11-global-rule-kind',
  // ★ 2026-12-27 阶段 4：A01 四表 id 独立编号，写/删/状态/分类/审阅路由强制显式 table（48 断言，5 变异自证）。
  //   覆盖 findTableById 歧义、四路由强制 table、批量预校验、/memory show/emotions/review、
  //   logs 拒绝与 restoreEntry 原子恢复；内存库与临时目录，不碰真实记忆根。
  'selfcheck-audit-a01-table-required',
  // ★ 2026-12-27 阶段 5：A14+C16 唯一标记规范（D02/D03 选 A；150 断言，7 变异自证）。
  //   双端 15 语料一致 + 旧 kind/缩进/Tab/未闭合语义；内存库与临时目录，不碰真实记忆根。
  'selfcheck-audit-a14-marker-canonical',
  // ★ 2026-12-27 阶段 6：A07 state.json 损坏/读取失败的安全降级（43 断言，6 变异自证）。
  //   覆盖损坏 state、null cwd、注入失败最小声明段、db 不可用情绪分支；不碰真实记忆根。
  'selfcheck-audit-a07-state-degrade',
  // ★ 2026-12-29 代码审计 R03（A07 × A05）：流水 scope 守卫，五个 appendLog 写入点逐个验；
  //   state 损坏时标记跳过 appendLog 且不给本轮记账（D-R03），journal 重放与 testWindow 仍走 legacy。
  'selfcheck-audit-r03-log-scope-guard',
  // ★ 2026-12-27 阶段 7：A12 /scope/rename state.json 同步枚举所有有效 scope（48 断言，4 变异自证）。
  //   覆盖共用 scope、键名撞 scope、合并到已有 scope、cleanup 不误删、stateSynced 兼容；不碰真实记忆根。
  'selfcheck-audit-a12-scope-rename-state',
  // ★ 2026-12-28 阶段 8（本批最后一项）：A10 客户端页签/筛选竞态（53 断言，5 变异自证）。
  //   真实 client.js 在 VM 中加载（假 React hooks/fetch），覆盖旧响应乱序/失败/跨表行操作/busy 禁用；
  //   不启浏览器/服务、不碰真实记忆根。
  'selfcheck-audit-a10-client-race',
  // ★ 2026-12-28 审计修复本批（A13/C30/C27/C33/C26/B01–B05，10 项全验收；全部临时目录/临时库）：
  //   A13 情绪误判（不太/道谢反讽/转折权重/引号线性配对，34/0，M1–M7 全红）；
  //   C30 stripNoise 线性引号配对（46/0，M1–M8 全红）；
  //   C27 /root/move 拒绝目标落在已登记工作区（50/0，M1–M7 全红）；
  //   C33 archive 附件/图片占位（43/0，M1–M9 全红）；
  //   C26 /log 会话 sid 守卫 + backfill 内部 nonce（83/0，M1–M7 全红）；
  //   B01 健康检查完整比对（46/0，M1–M6 全红）；
  //   B02 清理 status/arm/delete 指纹一致（50/0，M1–M5 全红）；
  //   B03 /entry/topic 与 /entry/update 守卫（39/0，M1–M7 全红）；
  //   B04 DANGER_ROUTES 补齐 + 非 /log 写路由断言（75/0，M1–M11 全红）；
  //   B05 /root/move 仅 editor.edit 失败的部分成功语义（36/0，M1–M7 全红）。
  'selfcheck-audit-a13-emotion-misjudge',
  'selfcheck-audit-c30-strip-noise-quotes',
  'selfcheck-audit-c27-root-move-workspace',
  'selfcheck-audit-c33-archive-attachment-placeholder',
  'selfcheck-audit-c26-log-session-guard',
  'selfcheck-audit-b01-health-check-completeness',
  'selfcheck-audit-b02-scope-delete-fingerprint',
  'selfcheck-audit-b03-entry-topic-update',
  'selfcheck-audit-b04-danger-routes-complete',
  'selfcheck-audit-b05-root-move-edit-failure',
  // ★ 2026-12-28 审计修复本批（B06/B07/B14/B15/B16/B17/B18/B19/C35/A03，10 项全验收；全部临时目录/临时库）：
  //   B06 注入示例 scope 编码 + Markdown 转义 + validateScopeName 名校验（110/0，M1–M11 全红）；
  //   B07 dir-perms canRead 真读 / verify===null 降级 / well-known SID / hasLooseAcl（92/0，M1–M5 全红）；
  //   B14 collectTurnTexts 限定本 turn 且只认 source.kind==='user'（74/0，M1–M8 全红）；
  //   B15 /memory search 未登记项目明确报错不跨项目检索（33/0，M1–M7 全红）；
  //   B16 6 个只读路由库不可用统一 503（53/0，M1–M8 全红）；
  //   B17 会话/按轮 Map 生命周期清理与上界（97/0，M1–M11 全红）；
  //   B18 未配置 heartbeat 不误报 missing + misplaced 判据（25/0，M1–M7 全红）；
  //   B19 user 侧 archive 行带本轮 turn（32/0，M1–M8 全红）；
  //   C35 icacls 非 0 退出回读 ACL / 部分生效回滚（88/0，M1–M7 全红）；
  //   A03 migrateRoot 迁移事务化 + journal + 窗口写拦截（81/0，M1–M8 全红）。
  'selfcheck-audit-b06-scope-encoding-validation',
  'selfcheck-audit-b07-dir-perms-verify',
  'selfcheck-audit-b14-collect-turn-texts',
  'selfcheck-audit-b15-memory-search-scope',
  'selfcheck-audit-b16-readonly-routes-503',
  'selfcheck-audit-b17-session-map-cleanup',
  'selfcheck-audit-b18-heartbeat-status',
  'selfcheck-audit-b19-user-archive-turn',
  'selfcheck-audit-c35-icacls-partial-apply',
  'selfcheck-audit-a03-migration-transaction',
  // ★ 2026-12-28 批 6：P2 剩余 C 系列 10 项（C01/C02/C03/C05/C06/C07/C09/C11/C12/C20）——
  //   C01 非流水页截断提示与计数（20/0，M1–M6 全红）；
  //   C02 删除后页码回收与分页控件条件（38/0，M1–M5 全红）；
  //   C03 scope/logScope 选项失效校验（44/0，M1–M4 全红）；
  //   C05 /state 读取三态（27/0，M1–M6 全红）；
  //   C06 收尾语按 UTF-8 字节限额（52/0，M1–M8 全红）；
  //   C07 根目录占位符由 dirName 派生（19/0，M1–M4 全红）；
  //   C09 二次确认态随预览/武装失效重置（114/0，M1–M4 全红）；
  //   C11 操作提示不被 load() 清掉（52/0，M1–M5 全红）；
  //   C12 卸载移除 DOMContentLoaded 监听（30/0，M1–M6 全红）；
  //   C20 码点预算截断与 summary 兜底对齐 SQLite（86/0，M1–M6 全红）。
  'selfcheck-audit-c01-truncation-hint',
  'selfcheck-audit-c02-page-clamp',
  'selfcheck-audit-c03-scope-selection',
  'selfcheck-audit-c05-loadinfo-error',
  'selfcheck-audit-c06-heartbeat-bytes',
  'selfcheck-audit-c07-dirname-placeholder',
  'selfcheck-audit-c09-confirm-reset',
  'selfcheck-audit-c11-action-message',
  'selfcheck-audit-c12-domcontentloaded-cleanup',
  'selfcheck-audit-c20-codepoint-budget',
  // 2026-12-28 补：B04 回归补漏——增强页 GET 读配置也需带 x-dsh-memory-intent
  //   （8/0，M1–M4 全红：去头 / 错值 / 错名 / 同类 GET 漏头）。
  'selfcheck-audit-b04-enhancements-get-intent',
  // ★ 2026-12-28 阶段 6 第一批：P2 剩余 3 个条件性 bug（C25/C24/C31）——
  //   C25 /project/move 拒绝 UNC + project 精确匹配（42/0，M1–M9 全红）；
  //   C24 解锁门手动/超时关锁作废令牌（26/0，M1–M3 全红）；
  //   C31 countHeartbeat 按行内非重叠出现次数（31/0，M1–M4 全红）。
  'selfcheck-audit-c25-project-move-guards',
  'selfcheck-audit-c24-unlock-token-invalidation',
  'selfcheck-audit-c31-count-heartbeat-occurrences',
  // ★ 2026-12-28 第二批：C21 listScopes 契约（20/0，M1–M6 全红）。
  'selfcheck-audit-c21-list-scopes-contract',
  // ★ 2026-12-29 R11：启动期「指针根 ≠ 配置根」可观测性（diag + logger.warn + /state.pointerRoot）
  'selfcheck-audit-r11-root-pointer-mismatch',
  // ★ 2026-12-15 批 5：脚本索引生成物新鲜度检查。生成 docs/TESTING-INDEX.md；
  //   SCRIPTS 或脚本首行注释变了却没 `--write`，这里就会红（生成物只能由生成器产出）。
  'scripts-list',
]

// ---- 参数 ----
const argv = process.argv.slice(2)
const verbose = argv.includes('--verbose')
const onlyIdx = argv.indexOf('--only')
const only = onlyIdx >= 0 && argv[onlyIdx + 1]
  ? new Set(argv[onlyIdx + 1].split(',').map((s) => s.trim()))
  : null

// 防止有人把完整自检加进 SCRIPTS —— 那会造成 audit-full 调 run-all 调 audit-full 的递归。
// ⚠️ 必须检查**用户传入的 --only 参数**，而不只是过滤后的 list ——
// 否则 `--only audit-full` 会被过滤成空列表，检查形同虚设（2026-11-16 实测）。
const FORBIDDEN = new Set(['audit-full', 'audit-rules', 'audit-baseline'])
const requested = only ? [...only] : SCRIPTS
for (const s of requested) {
  if (FORBIDDEN.has(s)) {
    console.error(`❌ ${s} 是完整自检的组成部分，不能放进 run-all（会递归调用自己）。`)
    console.error('   完整自检请直接跑：node _dbpreview/audit-full.mjs')
    process.exit(1)
  }
}

const list = only ? SCRIPTS.filter((s) => only.has(s)) : SCRIPTS

// ---- 逐个跑 ----
const failed = []   // 真的跑了且 exit≠0
const errored = []  // 压根没跑起来
const details = []
const captureModes = new Set()
// 逐脚本异常透传（2026-12-14 E5）：全绿 ≠ 没话说 —— 单脚本的 ⚠️ / SKIP / stderr
// 此前只活在子进程输出里，汇总只有 FAIL 数，绿着的时候就没人看得见。
const anomalies = [] // [{ name, lines: [去重后的异常行] }]

/**
 * 抽一个脚本输出里的异常行：行首 ⚠️/⏭ 的行 + 含独立 SKIP 词的行 + stderr 行。
 *
 * 判据为什么这么窄（防「异常明细」变噪音源）：
 *   · 行首 ⚠️/⏭：脚本约定用它们开头打警告/跳过；夹在句中的 ⚠️ 是散文引用，不算。
 *   · `\bSKIP\b`：带词边界的独立 SKIP 词；`SKIPPED`（dir-perms 的断言标签）
 *     不会被它命中 —— 那是正常输出，不是跳过标记。
 *   · stderr 整行透传（pipe 模式）；file 模式下两股输出合流无法区分，
 *     如实标注，不假装看见了（lib-spawn-capture 的既有边界）。
 */
function collectAnomalyLines(out, stderr, captureMode) {
  const collected = []
  const seen = new Set()
  const add = (t) => {
    if (!t || seen.has(t)) return
    seen.add(t)
    collected.push(t)
  }
  for (const l of String(out).split(/\r?\n/)) {
    const t = l.trim()
    if (!t) continue
    if (/^[⚠⏭]/.test(t) || /\bSKIP\b/.test(t)) add(t)
  }
  if (captureMode === 'pipe') {
    for (const l of String(stderr || '').split(/\r?\n/)) {
      const t = l.trim()
      if (t && !seen.has(t)) add(`[stderr] ${t}`)
    }
  } else if (String(stderr || '').trim() !== '') {
    add('[stderr] （file 捕获模式下 stderr 与 stdout 合流，无法单独区分）')
  }
  // 单脚本最多透传 8 行，防止话痨脚本把汇总撑爆；多的折叠成一行计数。
  if (collected.length > 8) {
    const rest = collected.length - 8
    return [...collected.slice(0, 8), `（…还有 ${rest} 行未列出）`]
  }
  return collected
}

for (const name of list) {
  const file = path.join(HERE, `${name}.mjs`)
  if (!fs.existsSync(file)) {
    errored.push(name)
    details.push({ name, kind: 'ERROR', note: `脚本不存在：${path.relative(REPO, file)}` })
    if (verbose) console.log(`  ?? ${name} 脚本不存在`)
    continue
  }

  const r = runCaptured([file], {
    cwd: REPO,
    timeout: 120000,
    env: { ...process.env, DSH_BASE: process.env.DSH_BASE || process.env.DSH_WEB_URL || '' },
  })
  captureModes.add(r.captureMode)

  const out = `${r.stdout || ''}${r.stderr || ''}`
  {
    const lines = collectAnomalyLines(out, r.stderr, r.captureMode)
    if (lines.length > 0) anomalies.push({ name, lines })
  }

  if (r.status === null) {
    // 连临时文件退路都失败了 —— 这是基础设施问题，不是测试结论
    errored.push(name)
    details.push({
      name,
      kind: 'ERROR',
      note: `无法启动：${r.error ? (r.error.code || '') + ' ' + r.error.message : '未知原因'}`.slice(0, 200),
    })
    continue
  }

  if (r.status !== 0) {
    failed.push(name)
    details.push({
      name,
      kind: 'FAIL',
      note: out.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 200),
    })
  } else if (verbose) {
    console.log(`  ✅ ${name}`)
  }
}

// ---- 汇总 ----
// 兼容既有解析：最后一行必须仍是 `TOTAL=n FAIL=k [names]`。
// ERROR 单独打印在它前面，且**不进 FAIL 计数**（见文件头说明）。
if (verbose) console.log('')
for (const d of details) {
  console.log(`  ${d.kind === 'FAIL' ? '❌' : '💥'} ${d.name} (${d.kind}) ${d.note}`)
}

if (errored.length > 0) {
  console.log('')
  console.log(`⚠️ ${errored.length} 个脚本没跑起来（ERROR，不是测试失败）—— 本次结果不可信`)
  console.log(`   ERROR=${errored.length} ${errored.join(',')}`)
}

if (failed.length > 0 || errored.length > 0) {
  // 只在真走临时文件退路时提示，避免每次都说一句噪音
  if (captureModes.has('file')) {
    console.log('   （输出经临时文件捕获：受限沙箱不允许命名管道，属正常降级）')
  }
}

// ---- 逐脚本异常透传（2026-12-14 E5）----
// 位置纪律：打印在 TOTAL 行**之前** —— 文件头约定「最后一行固定为 TOTAL=…」，
// meta-mutation-test.mjs 等消费方正则解析 TOTAL，末行位置不许变。
// 语义纪律：这里只加可见性；SCRIPTS 清单、FAIL/ERROR 计数与退出码一概不动。
{
  const green = failed.length === 0 && errored.length === 0
  if (anomalies.length > 0) {
    console.log('')
    console.log(`── 逐脚本异常透传（⚠️ / SKIP / stderr，涉及 ${anomalies.length} 个脚本）──`)
    for (const a of anomalies) {
      console.log(`  ${a.name}:`)
      for (const l of a.lines) console.log(`    ${l}`)
    }
  } else if (green) {
    console.log('')
    console.log('── 逐脚本异常透传：无异常明细（全绿，无 ⚠️ / SKIP / stderr 输出）──')
  }
}

console.log(`TOTAL=${list.length} FAIL=${failed.length}${failed.length ? ' ' + failed.join(',') : ''}`)

// ERROR 也要让整体失败：不能把「没测成」当成「通过」
process.exit(failed.length === 0 && errored.length === 0 ? 0 : 1)
