/**
 * 变异测试（mutation testing）：真的能抓到 bug 吗？
 *
 * ## 为什么需要它，而不是看「覆盖率」
 *
 * 覆盖率只说明「这行代码被执行过」，不说明「改坏它测试会不会红」。
 * 2026-11-15 的教训：`reportBudget` 从 1.0.0 起就没有调用点，
 * 而 `verify-functions` 的 112 条断言**一直全绿** —— 它测的是「符号还在文件里」。
 *
 * 变异测试直接回答那个问题：**把代码改坏，测试会红吗？**
 *
 * ## 做法
 *
 * 对每个变异点：备份原文件 → 注入一处语义改变 → 跑全量回归 → 恢复。
 *   - 测试红了  = 这个变异被「杀死」（测试有效）
 *   - 测试全绿  = 变异「存活」← **测试盲区**
 *
 * ## 安全性
 *
 * 每轮都从备份恢复，**并用 sha256 校验恢复后的文件与原文逐字节一致**
 * （2026-11-15 加：此前注释这么写、代码里却没有校验，是一句没有兑现的承诺）。
 * 中途异常也会在 finally 里恢复。
 *
 * 启动时先查 `.mutbak` 残留：上一轮若被 kill，恢复语句可能没执行，
 * 残留文件说明**磁盘上的生产文件可能还是被改坏的状态** —— 直接拒绝运行并提示。
 *
 * 跑完即删（备份文件）。
 *
 * ⚠️ 破坏性工具：只能在 `git status` 干净时跑。见 HANDOFF ⑦ / ⑩ §三.⑦。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

// 2026-12-24（P0 事故后）：把脚本位置与仓库根钉成常量，
// 后续所有读写都用绝对路径（不再依赖 process.cwd()）。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

// ⚠️ 2026-12-12 修（C 盘污染事故）：变异体里**不许出现盘符绝对路径**。
//
// 现场：`pointer-path-ignores-homedir` 的 `to` 原先写的是
// `join('C:/fixed', '.dsh', POINTER_BASENAME)`。变异生效后跑全量回归时，
// `selfcheck-migrate-root` / `selfcheck-migrate-window` 会**真调**
// `migrateRoot()` → `writePointer()`，而指针路径由 `pointerPath()` **现算** ——
// 于是每一次真跑都在 `C:\fixed\.dsh\memory-root.json` 落一个文件，
// 内容还指向当时那个临时目录（实测 2026-11-29T12:43:03Z 那轮留下的 root 是
// `...\Temp\dsh-migroot-mfUnHE\ok-dst`）—— 两个临时目录早被删了，指针成了孤儿。
//
// 为什么不能换成「不存在的盘符」：`writePointer` 里是
// `mkdirSync(dirname(path), { recursive: true })`，它会**把目录建出来**。
// 也不能换成相对路径：那会落进工作区。**只能用系统临时目录**，且跑完清掉。
//
// 判据归位：变异要证明的是「不听 homedir」，与落在哪个盘无关 ——
// 用临时目录**同样能让 `selfcheck-schema-assert-pointer` 的 B① 变红**（已验证）。
const MUT_SANDBOX = path.join(os.tmpdir(), `dsh-mut-pointer-${process.pid}`)

// ⚠️ 不要用 'node' 字面量。
//
// 2026-11-15 首版踩到：本机 node **不在 PATH**（AGENTS.md 记过），
// execSync('node ...') 必然抛错，于是每个变异都被当成「KILLED」——
// 报出 100% 杀伤率，而实际上**一个测试都没跑**。
// 那是本轮最危险的一次假绿：结论看起来完美，证据是空的。
//
// process.execPath 是当前正在运行的 node 可执行文件的绝对路径，
// 不依赖 PATH，也不会因为换 shell 而失效。
// （2026-11-15 起实际由 lib-spawn-capture.mjs 的 runCaptured 负责，
//  它默认就用 process.execPath。这里保留说明，避免有人改回字面量 'node'。）

/** 文件内容的 sha256，用于校验「恢复后是否逐字节等于原文」 */
function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// 供自检脚本只读引用（对照恢复前的原文哈希）
export { sha256 }

// ---- 残留扫描与启动自检（2026-12-24 从顶层移入函数）----
//
// 事故背景：今天 19:24 一个代理只想 `import()` 读 MUTATIONS，却因为本文件顶层
// 直接扫描 → 改文件 → 跑回归 → process.exit，导致生产源码被改坏、.mutbak 残留。
// 所以顶层只保留常量与纯函数声明；残留扫描 / dry-run / 变异循环全部收进 main()，
// 并且只有主入口守卫 isMainModule() 为真才调用。见 MUTATIONS 之后的实现。

// 变异清单：每项改一处特定的语义，看测试能不能抓到。
//
// 选取原则：**只挑「改坏了会真的出错」的点**，
// 不挑格式/注释（那些改了本来就不该让测试红）。
export const MUTATIONS = [
  {
    id: 'scrubber-guard',
    file: 'dsh-fatfishdream-memory/client.js',
    desc: '移除 isSafeToCollapse 守卫（回到「除 body 外全能隐藏」）',
    from: '          isSafeToCollapse(el)\n        ) {',
    to: '          true\n        ) {',
  },
  {
    id: 'scrubber-scroll-check',
    file: 'dsh-fatfishdream-memory/client.js',
    desc: '守卫里去掉滚动祖先检查',
    from: "          if (cs.overflowY === 'auto' || cs.overflowY === 'scroll' ||\n              cs.overflow === 'auto' || cs.overflow === 'scroll') {\n            return false\n          }",
    to: '          // mutated: scroll check removed',
  },
  {
    id: 'scope-rename-transaction',
    file: 'dsh-fatfishdream-memory/db-store.mjs',
    desc: '去掉事务（BEGIN/COMMIT 变空操作）',
    // ⚠️ 2026-11-16 修锚点：原来只写 `    d.exec('BEGIN')\n    try {`。
    //
    // 新增 `purgeByStatus`（L516）之后，`d.exec('BEGIN')` 在文件里出现了 **3 处**
    // （purgeByStatus / renameScope / removeGlobalByRegex），
    // 而 `String.replace` **只换第一处** → 变异打到了 purge 身上，
    // `renameScope` 的事务原封不动，于是 selfcheck-scope-rename 全绿 →
    // 变异 SURVIVED（32 个里唯一的存活项，就是这个假象）。
    //
    // 这正是 AGENTS.md 里「变异锚点必须唯一且包含完整上下文」那条。
    // 修法：把 renameScope 独有的那句上下文（`const tables = {}` + 循环头）带进锚点。
    from: "    const tables = {}\n    let total = 0\n    beginTransaction(d)\n    try {",
    to: '    const tables = {}\n    let total = 0\n    try {',
  },
  {
    id: 'scope-rename-merge-count',
    file: 'dsh-fatfishdream-memory/db-store.mjs',
    desc: '合并校验公式退回「迁后=源」',
    from: 'const wantCount = merged ? wantFrom.all + wantTarget.all : wantFrom.all',
    to: 'const wantCount = wantFrom.all',
  },
  {
    id: 'injection-role-warning',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '删掉注入里的 role 区分警告',
    // ⚠️ 2026-11-17 更新锚点：这句话在「同工作区多会话」修正时被重写过。
    //    旧锚点（`assistant 那侧就是你自己说的`）已不存在 → 变异会 SKIP，
    //    而 SKIP 在新规则下计入失败（所以不更新的话回归会红）。
    //    锚点改成新文案里唯一的开头片段，`to` 用等长的替代串避免移位。
    from:
      "'`rows` 每行带 `role`（user / assistant）和 `session_id`：**assistant 那侧是 AI 说的，但不是用户说的**，别当成「我们讨论过」；'",
    to: "'（mutated: role warning removed）',",
  },
  {
    id: 'marker-capture-groups',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '标记正则丢掉 kind 捕获组（会导致所有带标记回复静默丢弃）',
    from: "const MEM_MARKER_RE = /^<!--(mem-log)",
    to: "const MEM_MARKER_RE = /^<!--(?:mem-log)",
  },
  {
    id: 'archive-role-filter',
    file: 'dsh-fatfishdream-memory/db-store.mjs',
    desc: 'archive 的 role 过滤失效',
    from: 'if (role) { where.push(\'role=?\'); params.push(role) }',
    to: 'if (false) { where.push(\'role=?\'); params.push(role) }',
  },
  {
    id: 'fts-cjk-segment',
    file: 'dsh-fatfishdream-memory/db-schema.mjs',
    desc: 'CJK 分词不再逐字切分（中文检索会整体失效）',
    from: 'export function segmentCjk(',
    to: 'export function segmentCjkBroken(',
  },
  {
    id: 'fts-query-control-char',
    file: 'dsh-fatfishdream-memory/db-schema.mjs',
    desc: 'buildMatchQuery 不清洗控制字符（q 含 %00 时 FTS5 报 unterminated string → 500）',
    // 2026-11-19 加。实测形态：
    //   GET /api/dsh-memory/search?q=a%00b → 500 {"error":"unterminated string"}
    // 撤掉清洗行后 selfcheck-query-nul 的三层断言（纯函数 / 真实 FTS5 / 自证）
    // 都必须变红，否则这条防线是空的。
    from: "  const cleaned = String(query ?? '').replace(/[\\u0000-\\u001F\\u007F]/g, ' ')",
    to: "  const cleaned = String(query ?? '')",
  },
  {
    id: 'workspace-script-content-check',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'ensureWorkspaceScripts 退回「只看文件存在」，模板改动永不同步（版本漂流）',
    // 2026-11-20 加。实测形态：2026-11-19 夜里 log.ps1 的新版本
    // （带 turnWrites 输出）**一次都没跑起来** —— 三个工作区全停在 11-18 版。
    //
    // 撤掉内容比对后 selfcheck-workspace-script-sync 的 ③（版本漂流必须覆盖）
    // 与 ⑥（自证）都必须变红。
    from: "    const actual = createHash('sha256').update(current, 'utf8').digest('hex')",
    to: '    const actual = wanted // mutated: 永远认为内容一致',
  },
  {
    id: 'turn-miss-log-uses-wrotememory',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'turn-未记流水 退回用 wroteMemory 判据（log.ps1 在工作区 → 恒真 → 全假阳性）',
    // 2026-11-20 加。实测形态：当天 6 条 turn-未记流水 全部假阳性，
    // 其中 02:08 那条在 7 秒前刚成功写入 id=1078。
    // 锚点带完整条件块（多行），确保唯一命中 turn-未记流水 这一处 ——
    // 别的地方也有 `record.wroteLog !== true` 类似的写法。
    from: "        record.wroteLog !== true &&\n        (logRouteHits.get(sessionKey) ?? 0) === 0",
    to: "        !record.wroteMemory &&\n        (logRouteHits.get(sessionKey) ?? 0) === 0",
  },
  {
    id: 'replace-file-no-rollback',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'replaceFile 去掉回滚（写新文件失败时原文件凭空消失）',
    // 2026-11-20 加。这条路径**正常跑一万次都不会执行**（只有 Windows 上
    // 目标文件被占用才走），却是用户 policy.md 的最后一道保险。
    from: '      await rename(backupPath, targetPath)',
    to: '      // mutated: 回滚被移除',
  },
  {
    id: 'assert-schema-no-deep-recursion',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'assertSupportedSchema 不再递归进 properties（嵌套的坏 schema 漏过）',
    // 2026-11-20 加。这个函数当前是死代码（硬约束 1 不注册工具），
    // 但保留着 —— 换认 tools 的 adapter 时它就是现成的防线。
    // 撤掉递归后 selfcheck-schema-assert-pointer 的 A③ 段必须变红。
    from: '      assertSupportedSchema(child, `${path}.properties.${name}`)',
    to: '      // mutated: 不再递归进 properties',
  },
  {
    id: 'pointer-path-ignores-homedir',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'pointerPath 写死路径、忽略 homedir（多用户/换机时指针位置错）',
    // 2026-11-20 加。它错位的后果是静的：指针读不到 →
    // 每次启动回退盘符探测 → 用户自定义记忆根**静默丢失**。
    //
    // ⚠️ 2026-11-29 修锚点：2026-11-28 的待办 A5 把字面量
    // `'memory-root.json'` 抽成了常量 `POINTER_BASENAME`（因为当时还有一个
    // 值不一致的死常量 `POINTER_FILE='_root.json'`），于是原来那句
    // `join(homedir(), '.dsh', 'memory-root.json')` 再也不会出现 ——
    // 本变异静默变成 SKIP，而 **SKIP 不计入 KILLED**，等于这条防线消失了。
    // 这正是 AGENTS.md「变异锚点必须唯一，新增代码会抢走老锚点」的同一族：
    // **改代码会悄悄让锚点失配，而 run-all 对此一无所知**。
    //
    // 新锚点仍然守着同一件事：把 `homedir()` 换掉（指针位置不再随用户走）。
    //
    // ⚠️ 2026-12-12 修（C 盘污染事故）：`to` 原来是写死的 `'C:/fixed'`，
    // 每跑一次就往 `C:\fixed\.dsh\` 落一个指针文件。原因见文件头的
    // `MUT_SANDBOX` 注释 —— 现在改用系统临时目录，跑完由 `cleanupMutSandbox` 删掉。
    from: "    return join(homedir(), '.dsh', POINTER_BASENAME)",
    to: `    return join('${MUT_SANDBOX.replace(/\\/g, '/')}', '.dsh', POINTER_BASENAME)`,
  },
  // ---- 下面三个用于验证 selfcheck-pure-utils.mjs 是否真的有效 ----
  {
    id: 'parseJson-bom',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'parseJson 不再剥离 BOM（会导致「记忆突然读不到」）',
    from: 'const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text',
    to: 'const cleaned = text',
  },
  {
    id: 'isInside-prefix',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'isInside 退回字符串 startsWith（/a/bc 会被当成 /a/b 的子目录）',
    // 2026-11-16 更新：isInside 已修成「只在 .. 独立成段时算上跳」，
    // 锚点随之改成新实现。旧的 from 仍写 startsWith，永远匹配不上 → SKIP，
    // 而 SKIP 不计入 KILLED，等于这条防线悄悄消失了（见 AGENTS.md 变异章节）。
    from: "  return rel === '' || (!/^\\.\\.($|[\\\\/])/.test(rel) && !isAbsolute(rel))",
    to: "  return String(target).startsWith(String(root))",
  },
  {
    id: 'isSafeSlug-dotdot',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'isSafeSlug 不再拦截 ".."（路径穿越）',
    from: "&& slug !== '.' && slug !== '..'",
    to: '',
  },
  // ---- 2026-11-15：验证「情绪后置限定词」真的有测试守着 ----
  {
    id: 'emotion-limiter-after',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '后置限定词失效（「成功了一半」会被判成高置信喜悦）',
    from: 'const limiter = limiterAfter(text, at + word.length)',
    to: 'const limiter = 1',
  },
  {
    id: 'emotion-limiter-wired',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'limiter 算出来了但没乘进分数（等于没改）',
    // ⚠️ 这里必须带上**前面那行 if 的开头**才能唯一定位。
    //
    // 踩过的坑（2026-11-15）：最初写的是
    //   from: 'record(entry.cls, capScore(entry.i, modifier * limiter), word)'
    // 而这一行在源码里出现 **2 次** —— 一次在 isFixedNegative 分支、一次在正常路径。
    // String.replace 只换第一处（isFixedNegative 分支），而测试用的是
    // 「成功了一半」这种**正常路径**，于是 limiter 依然生效、变异 SURVIVED。
    // 那次 SURVIVED 是变异选错了点，不是测试有盲区。
    from: "        if (negatedBefore(text, at)) {\n          record(entry.cls, Math.min(1, entry.i * modifier * limiter * 0.35), `不${word}`)\n          continue\n        }\n        record(entry.cls, capScore(entry.i, modifier * limiter), word)",
    to: "        if (negatedBefore(text, at)) {\n          record(entry.cls, Math.min(1, entry.i * modifier * limiter * 0.35), `不${word}`)\n          continue\n        }\n        record(entry.cls, capScore(entry.i, modifier), word)",
  },
  {
    id: 'emotion-partial-diminisher',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '去掉「部分/一半」这类完成度削弱词',
    from: "  { words: ['部分', '一半', '局部', '大半'], factor: 0.45 },",
    to: '',
  },
  // ---- 2026-11-16：验证「正文不要写空行」这条注入真的被守着 ----
  //
  // 为什么值得一个变异：它看起来像排版偏好，最容易被以后的会话
  // 当成「可选建议」删掉。而删掉后**没有任何报错**，只是界面底部
  // 又开始空出一大块 —— 正是这个 bug 最初的形态。
  {
    id: 'injection-no-blank-line',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '删掉「正文不要写空行」的注入（界面底部会重新空一大块）',
    // ⚠️ 2026-11-16 更新：写入通道改成 HTTP 后，注入里那条独立的空行规则
    // 被并进了「退化到标记时」那一行（正文里不再有标记，主路径用不到它，
    // 但退化路径仍然需要）。锚点跟着换成新措辞。
    // 守的东西没变：删掉后界面底部会重新空一大块，且**没有任何报错**。
    from: '**正文不要写空行**（擦掉后每个空行留下一个空段，界面底部会空一块）。',
    to: '',
  },
  {
    id: 'policy-no-blank-line',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'POLICY_TEMPLATE 里的空行规则被删（新装用户收不到）',
    from: '**正文不要写空行** —— 擦掉后每个空行会留一个空段，界面底部会空一块。',
    to: '  （已删除）',
  },
  // ---- 2026-11-16：验证「情绪不豁免」规则真的被守着 ----
  //
  // 这条规则防的是「用户说了重要的话，下一个会话的我却不知道」。
  // 用户实报过三次（情绪 #26/#27/#29），同一个坑 2026-11-14 也踩过。
  {
    id: 'injection-write-command-removed',
    // ⚠️ 2026-11-17 17:14：**这条变异保护的对象换了 —— 因为设计换了。**
    //
    // 旧版守的是「注入里必须有『每轮都要记（不跳轮）』那节」，用来证明
    // 「模型不会回到按感觉跳过记录」。
    //
    // 但用户 2026-11-17 拍板「只做兜底，注入可以更加轻量化」，
    // **那节已被主动删除**（实测 turn 70–80 主动写 0 次，它没产生行为）。
    //
    // 所以现在要守的是**兜底所依赖的东西**：
    //   注入里仍然给出「写流水」的**可执行命令**。
    //
    // 为什么这条必须存在：兜底提醒只说「该写了」，**不教参数格式**。
    // 如果注入里连命令都没了，模型收到提醒也不知道怎么调 ——
    // 那就从「漏记」变成「提醒了也写不出」，比原来更糟。
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '删掉注入里的写流水命令本体（兜底提醒了也不会调）',
    // ⚠️ 2026-11-17 17:35 第二次修：**锚点必须打在那条命令本身上。**
    //
    // 第一版锚的是上面那行引言 ``**写流水**（一个动作，不是纪律）：...``，
    // 真跑结果 SURVIVED —— 查出来是**变异本身设计错了**：
    // 命令本体在**下一行**（`pwsh 里 \`Invoke-RestMethod ...`），
    // 只替换引言等于什么都没删，断言当然还是绿的。
    //
    // 这正是 AGENTS.md 里那条「发现 SURVIVED 先问『它改到的是我以为那处吗』，
    // 别急着补测试」——这一次问对了。
    // ⚠️ 2026-11-18 第三次修：**注入改成「一行脚本优先、长命令兜底」后，锚点再次失配。**
    //
    // 这次的选择比前两次更细：命令本体仍然在注入里（作为兜底写法），但前面
    // 多了一行 `& .\.dsh-fatfishdream-memory\log.ps1 "一句话结论"`。
    //
    // 要守的语义没变 —— **注入里必须有一份可执行命令，模型收到提醒照着就能调**。
    // 所以变异仍然打在那条长的 `Invoke-RestMethod` 上，而不是打在脚本那行：
    //   · 打脚本行 → 脚本不存在时仍有长命令可用，变异后行为**没有变化**，
    //     真跑必然是 SURVIVED（而且是「设计错了」型 SURVIVED，不是盲区）
    //   · 打长命令 → 脚本不在的新工作区就真的没有可执行写法了
    //
    // 这也是把「两种写法并存」写进注入的代价：多一条要守的路，就多一条变异。
    // 记住判据：**变异要打的那一行，删掉之后行为必须真的变差。**
    from:
      '            `\\`Invoke-RestMethod -Method Post "$env:DSH_WEB_URL/api/dsh-memory/log" -ContentType \'application/json; charset=utf-8\' -Body ([System.Text.Encoding]::UTF8.GetBytes((@{text=\'本轮正文\';cwd=(Get-Location).Path;sessionId=$env:DSH_SESSION_ID} | ConvertTo-Json)))\\`` +\n',
    to: '',
  },
  {
    id: 'policy-emotion-not-exempt',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'POLICY_TEMPLATE 里的「情绪不豁免」被删（新装用户收不到）',
    // ⚠️ 行首的 `- ` 必须带上。2026-11-16 第一次写漏了它，
    // dry-run 报「变异点未匹配」才发现 —— 这正是 dry-run 存在的价值：
    // 若直接真跑，它会 SKIP，而 SKIP 不算 KILLED，容易被误读成「测试没问题」。
    from: '用户指出的问题、提出的需求、讲的做事偏好，**一律记流水**，即便那条消息同时',
    to: '- （已删除）',
  },
  {
    id: 'policy-template-private-closing',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '给 POLICY_TEMPLATE 塞回一条默认收尾语（新装用户被塞本机偏好）',
    // ★ 2026-11-16 加。守硬约束 9：「模板里不能夹带本机个人偏好」。
    //
    // 实际踩过：把用户整份 policy.md 同步成模板时，他的私人收尾语
    // 「你可爱的大肥鱼一直都在，等待下一轮任务！」被一起搬进模板，
    // 于是所有新装用户的默认收尾语都成了这句话。**是用户自己发现的**，
    // 原有的 66 条断言一条都没红 —— 那时没有任何断言管「模板里的私货」。
    //
    // 判据取 verify-injection-consistency 段 10 的两条：
    // 「模板不含『大肥鱼』」与「模板不含任何默认收尾语行」。
    // 这里塞一条不带「大肥鱼」的收尾语，专门验**第二条**（是否留了默认收尾语位）。
    //
    // 锚点是模板里唯一的二级标题（实测 count=1），不会打到别处。
    from: '## 强制录入：用户的情绪表达（不可关闭）',
    to: '- 每轮回复的结尾，加固定一句：测试收尾语！\n\n## 强制录入：用户的情绪表达（不可关闭）',
  },
  // ---- 2026-11-16：验证「提到标记」与「写错标记」真的被区分 ----
  //
  // 这条防的是排查被误导：模型引用正则/示例时正文含 `<!--mem-` 字样，
  // 旧代码只判 includes 就当成「想写标记」，连续刷 marker-unmatched，
  // 把「这轮真的忘了写流水」掩盖成「格式写错了」。
  {
    id: 'marker-mention-vs-unmatched',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '去掉行首判据（「只是提到标记」会重新刷 marker-unmatched）',
    from: 'const atLineStart = /^[ \\t]*<!--mem-/m.test(text)',
    to: 'const atLineStart = true',
  },
  {
    id: 'marker-mention-diag-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'marker-mention-only 分支被删（「提到标记」不再有独立痕迹）',
    // 注意：不能只改注释 —— 注释不影响行为，变异会 SURVIVED，
    // 那种 SURVIVED 是「变异没改到语义」，不是测试盲区。
    from: "          diag('marker-mention-only', {",
    to: "          void ({" ,
  },
  // ---- 2026-11-16：验证「连续写入失败提醒」逻辑真的被守着 ----
  //
  // 用户要求：连续 4 轮「写了标记却 0 落库」就提醒一次。
  // 历史教训：每轮提醒两天 217 次太吵，所以阈值 + safePushMessage 是硬约束。
  // 若阈值被改成 1，就退回「每轮提醒」的老路。
  {
    id: 'write-fail-threshold-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '阈值退回 2（第 1 轮必然漏，漏记率达 50% 时每两轮漏一条）',
    // ⚠️ 2026-11-17 16:26：阈值从 2 改为 1（用户定），锚点同步。
    // 演进：4 → 2 → 1。改阈值时**必须同时改这里** —— 否则锚点失配 →
    // 真跑变 SKIP，而 SKIP 现在计入失败（2026-11-16 已修），表现为「突然红了」。
    //
    // 这条变异现在的语义是「退回阈值 2」，即把 1 改回 2。
    from: 'const WRITE_FAIL_STREAK_LIMIT = 1',
    to: 'const WRITE_FAIL_STREAK_LIMIT = 2',
  },
  {
    id: 'write-fail-reset-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '写过流水也不清零（提醒一次后永远卡在阈值）',
    from: "      const wroteThisTurn = record !== undefined && record.wroteLog === true\n      if (wroteThisTurn) {\n        if ((writeFailStreak.get(sessionKey) ?? 0) !== 0) {\n          writeFailStreak.set(sessionKey, 0)\n        }\n      } else {",
    to: "      const wroteThisTurn = record !== undefined && record.wroteLog === true\n      if (false) {\n        if ((writeFailStreak.get(sessionKey) ?? 0) !== 0) {\n          writeFailStreak.set(sessionKey, 0)\n        }\n      } else {",
  },
  {
    id: 'write-fail-safe-push-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '提醒不再走 safePushMessage（turn-stopping 异常会中断会话）',
    // ⚠️ 2026-11-17 16:26：文案随阈值 1 改写（「已连续 N 轮」→「这一轮」），锚点同步。
    // ⚠️ 2026-11-18：v1 前四行已删（与同处 v3 的「静默补记」矛盾），锚点换成 v3 首句。
    //    注意 `agent,` 与文案之间夹着 80 行注释（补记三版迭代留档），
    //    所以锚点只能取「调用头 + agent,」这一段，**不能跨到模板串**。
    //    变异后模板串仍留在原位，只是不再走 safePushMessage —— 这正是要注入的语义。
    from: '        const delivered = safePushMessage(\n          agent,',
    to: "        const delivered = agent?.steer({\n          id: 'x',\n          role: 'user',\n          content: [{ type: 'text', text:",
  },
  // ---- 2026-11-17 16:26：防无限循环闸门（随阈值改 1 新增）----
  //
  // ## 为什么这条变异必须存在
  //
  // DSH 契约（agent/turn-stopping）：「a listener that objects steers
  // (agent.steer(...)) and the machine re-reads its inbox: fresh steering
  // runs another step, none closes the turn.」
  //
  // 阈值改成 1 后，每一次漏记都会 steer 一次。**若闸门失效，就是无限循环**：
  //     没写 → steer → 多跑一步 → 还是没写 → 再 steer → …
  // 后果是 token 烧光 + 客户端卡死，比漏记严重得多。
  //
  // 所以必须有变异盯着这个闸门：改坏它，测试要能红。
  {
    id: 'steer-guard-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '拆掉防无限循环闸门（每轮都会 steer → 本轮永不关闭 → 烧 token）',
    // ⚠️ 2026-11-18：条件里多了总开关 `WRITE_FAIL_NUDGE_ENABLED &&`。
    // 变异必须带上它，否则锚点失配 → SKIP → 这条防线**静默消失**。
    // 这正是 AGENTS.md 记过的「变异的 SKIP 必须算失败」那个坑：
    // 锚点失配时输出看起来一切正常，实际真正的防线一条都没被测。
    //
    // 变异语义保持不变：仍然只拆「闸门」这一半（`&& !alreadyNudgedThisTurn`），
    // 不碰总开关 —— 否则测的就不是闸门了。
    from: '      if (WRITE_FAIL_NUDGE_ENABLED && failStreak >= WRITE_FAIL_STREAK_LIMIT && !alreadyNudgedThisTurn) {',
    to: '      if (WRITE_FAIL_NUDGE_ENABLED && failStreak >= WRITE_FAIL_STREAK_LIMIT) {',
  },
  // ---- 2026-11-16 v2：验证「忘写也要计数」这一半真的被守着 ----
  //
  // v1 的漏洞就在这半边：hasMarker === false 时显式不计数，
  // 于是「连续 10 轮压根没写标记」零检测（用户实报）。
  {
    id: 'write-fail-skip-when-no-marker',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '退回 v1 行为：没写标记时不计入 streak（忘写将再次零检测）',
    from: "      } else {\n        const prev = writeFailStreak.get(sessionKey) ?? 0\n        writeFailStreak.set(sessionKey, prev + 1)\n      }",
    to: "      } else {\n        // 退回 v1：不做任何事\n      }",
  },
  {
    id: 'write-fail-count-per-message',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '把计数挪回 assistant/message（按条计数，一轮会顶穿阈值）',
    from: "      const wroteThisTurn = record !== undefined && record.wroteLog === true",
    to: "      const wroteThisTurn = (writeFailStreak.set(sKey, (writeFailStreak.get(sKey) ?? 0) + 1), record !== undefined && record.wroteLog === true)",
  },
  // ---- 2026-11-16：验证新脚本 selfcheck-log-alive 真的守住了写入链路 ----
  //
  // 这个脚本是用户要求加的「哪怕随便发一条消息证实能正常写流水」的可测版本。
  // 它做两件事：① 检查最近 N 分钟有没有流水；② 源码级断言写入链路完整。
  //
  // 下面两个变异分别打断这两条防线：
  {
    id: 'log-alive-write-broken',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '标记解析后不再写入 appendLog（流水全丢，但无报错）',
    // ⚠️ 2026-11-16 修锚点：`cleaned` 已改名为 `finalText`
    //   （空正文/清理后为空改降级写入时引入的中间变量）。
    //   锚点失配时真跑是 SKIP，而 SKIP 不算 KILLED —— 表面上「没红」，
    //   实际是这条防线没了。以 --dry-run 的「已匹配」为准。
    from: 'const r = dbStore.appendLog(projectKey, finalText, { topic, summary, keywords })',
    to: 'const r = { project: projectKey, written: false }',
  },
  {
    id: 'log-alive-diag-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '删掉 mem-写流水诊断（写入成功也无从观察）',
    from: "          diag('mem-写流水', {",
    to: "          void ({",
  },
  // ---- 2026-11-16：HTTP 写入通道（主通道）的三条防线 ----
  //
  // 这条通道是「标记不进正文」的实现。它一旦静默失效，模型会以为写进去了，
  // 而库里一条没有 —— 与「忘了写」完全无法区分（都是「没有发生」）。
  {
    id: 'log-http-cwd-guard-removed',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '去掉 cwd 校验（传错目录/文件路径都会凭空造出假工作区）',
    // ⚠️ 2026-11-16 实测过：这个变异确实能让 selfcheck-log-alive 段 5 变红。
    //
    // ⚠️ 2026-11-17 改锚点：判据从 `exists(cwd)` 升级成 `isDirectoryPath(cwd)`。
    //   为什么升级：`exists()` 走 stat()，**文件也算存在** —— 传
    //   `.../AGENTS.md` 也能通过校验，随后 basename 变成 scope 名，建出假工作区。
    //   锚点必须跟着源码走，否则这条变异会 SKIP（= 防线空了）。
    //   而 SKIP 在真跑时会被算成失败 —— 这正是「把防线失配当信号」的设计。
    from: '              if (!(await isDirectoryPath(cwd))) {',
    to: '              if (false) {',
  },
  {
    id: 'log-http-skip-topic-clean',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'HTTP 通道不再走 sanitizeTopic（两条通道行为开始分叉）',
    // 这条最容易写错锚点：sanitizeTopic 在标记通道里也有一处调用。
    // 所以锚点带上 `body.topic` —— 那是 HTTP 通道独有的入参形态。
    from: "            const topic = sanitizeTopic(topicRaw)",
    to: "            const topic = topicRaw || null",
  },
  {
    id: 'log-http-no-streak-mark',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'HTTP 写完不走统一记账入口（只置 wroteLog，turnLogWrites 漏记 → 重复补记）',
    // A06 起 /log 与标记通道共用 recordTurnLogWrite；这里退回「只手工置 wroteLog」的旧形态。
    // C26 起该调用位于 `if (!fromBackfill)` 分支内，锚点缩进随之更新。
    from: `                const accounted = recordTurnLogWrite(sid, currentTurn.get(sid), {
                  via: 'log',
                  count: 1,
                  logId: r.id,
                })`,
    to: `                const accounted = { turnOfLog: null, turnWrites: null }
                const rec = turnActivity.get(sid) ?? { writes: 0, wroteMemory: false, wroteLog: false }
                rec.wroteLog = true
                turnActivity.set(sid, rec)`,
  },
  // ---- 2026-11-16 第六代：切会话闪烁（完整标记同步快擦）----
  //
  // 这条防线守的是「切会话不闪」。它一旦失效，标记会在那一帧露出原文 ——
  // **没有任何报错**，只有用户肉眼看得见。所以必须靠变异测试兜住。
  {
    id: 'scrubber-faststrip-disabled',
    file: 'dsh-fatfishdream-memory/client.js',
    desc: '退回第五代：完整标记也只排队等 400ms（切会话必闪）',
    // ⚠️ 2026-11-29 修锚点（本脚本自己抓出来的盲区）。
    //
    // 原锚点 `if (hasCompleteMarker(n)) fastStrip(n)` 在 client.js 里出现 **2 次**：
    //   L2520  注释里引用了这句代码
    //   L2720  真正的代码
    // 而本文件执行变异用的是 `orig.replace(m.from, m.to)` —— **只替换第一处**。
    // 于是它改的是**注释**，真正的代码一个字节没动 → 测试当然全绿 → SURVIVED。
    //
    // 这是 AGENTS.md 那条「变异锚点必须唯一 —— 新增代码会抢走老锚点」的
    // 又一个变种：**抢走锚点的是注释**，而且它还长得跟代码一模一样。
    // 判据：锚点必须带上前导换行 + 缩进，把它锚到代码行本身；
    // 若要更保险，应当校验 `orig.split(from).length - 1 === 1`（唯一性）。
    from: '\n              if (hasCompleteMarker(n)) fastStrip(n)',
    to: '\n              if (false) fastStrip(n)',
  },
  {
    id: 'scrubber-faststrip-partial',
    file: 'dsh-fatfishdream-memory/client.js',
    desc: '快擦也处理未闭合标记（流式抖动会回来）',
    from: 'skipPartial: true',
    to: 'skipPartial: false',
  },
  // ---- 2026-11-16：policy.md 一次性覆盖的「只一次」保证 ----
  //
  // 用户明确授权**一次**覆盖。若这道哨兵失效，就变成「每次启动都覆盖」，
  // 用户的 policy.md 会被反复重置 —— 比不覆盖严重得多。
  {
    id: 'policy-sync-always-overwrites',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'readState 丢掉 policySyncVersion（每次启动都覆盖 policy.md）',
    // ⚠️ 2026-11-29 修锚点：2026-11-28 的待办 H/I 把 readState 的读-改-写
    // 收进了 `serialize`（读也在锁内），于是整个 `return { ... }` 块的缩进
    // 少了 2 格 —— 原锚点写的是 8/10 格，现在是 6/8 格，**静默失配**。
    //
    // 这条锚点守的是「用户明确授权仅一次覆盖」那道哨兵。它失配的后果是
    // 连锁的：本变异 SKIP → 不计 KILLED → 看起来「没失败」，实际这条防线
    // 已经不存在。所以缩进也必须跟着改，不能只改 from 的第一行。
    from:
      '      policySyncVersion: Number.isInteger(parsed.policySyncVersion)\n' +
      '        ? parsed.policySyncVersion\n' +
      '        : null,',
    to: '      policySyncVersion: null,',
  },
  // ---- 2026-11-16：守「覆盖丢收尾语」的修复 ----
  //
  // 这次踩的坑正是「覆盖 policy.md 时收尾语随旧文件一起丢失」。
  // 修复是在 syncPolicyOnce 里先 extractHeartbeat 提取、覆盖后 restoreHeartbeat 写回。
  // 下面这个变异把「提取」那行删掉 → 收尾语不再写回 → selfcheck-policy-sync 必须红。
  {
    id: 'policy-sync-heartbeat-lost',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '覆盖 policy.md 前不再提取收尾语（升级后收尾语永久丢失）',
    from: "    const oldHeartbeat = current === undefined ? '' : extractHeartbeat(current)",
    to: "    const oldHeartbeat = ''",
  },
  // ---- 2026-11-16：守「收尾语正则」的两次修正 ----
  //
  // 这条线经过三个版本，两个都是错的，都不能退回去：
  //
  //   ① 吞标题版（原始 bug）：
  //      吞掉所有不以 `-` 开头的行 → 空行 + `##` 标题一起没。
  //      用户 policy.md 从 13850 → 13791 字节、232 → 230 行，**零报错**。
  //
  //   ② 不跟踪续行版（我修 ① 时矫枉过正）：
  //      用户手写折行时会留下**孤立的缩进续行**。
  //
  //   ③ 正确形态（当前）：只跟踪「缩进续行」。
  // 下面两条变异分别退回 ① 和 ②，场景 7 / 场景 8 各抓一个。
  {
    id: 'heartbeat-regex-eats-heading',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '收尾语正则退回「吞标题」版（保存一次就吞掉后面的 ## 标题）',
    // ⚠️ 2026-11-19：正则体已从 `writeHeartbeat` 挪进模块级 `heartbeatBlockReNew`
    // （新句式）与 `heartbeatBlockRe`（旧句式兜底）两个函数。
    // 变异锚点跟到**新句式**那条 —— 它是当前生产主力（policy.md 用的是新句式）。
    // **守的行为没变**：仍然必须只吃「行 + 缩进续行」。
    from: '  return /^[ \\t]*-[^\\n]*才允许在回复最后一行输出[^\\n]*(?:\\n[ \\t]+[^\\n]*)*\\n?/m',
    to: '  return /^[ \\t]*-[^\\n]*才允许在回复最后一行输出[^\\n]*\\n(?:(?!^[ \\t]*-)[^\\n]*\\n?)*/m',
  },
  {
    id: 'heartbeat-regex-orphan-continuation',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '收尾语正则退回「不跟踪续行」版（用户折行时留下孤儿续行）',
    from: '  return /^[ \\t]*-[^\\n]*才允许在回复最后一行输出[^\\n]*(?:\\n[ \\t]+[^\\n]*)*\\n?/m',
    to: '  return /^[ \\t]*-[^\\n]*才允许在回复最后一行输出[^\\n]*\\n?/m',
  },
  // ---- 2026-11-16：删除分支不得内联另一个正则 ----
  //
  // 这条守的是**测试本身的盲区**，不是产品 bug。实测发现：
  // 行为测试测的是「blockRe 这个变量里的正则对不对」，如果调用处被改成
  // 内联正则（不用 blockRe 了），blockRe 本身没变 → 所有正则层面的断言全绿，
  // 而真正执行的代码已经坏了。变异实测确认那会 SURVIVED。
  // 修法是补一条源码级断言：「删除分支必须 current.replace(blockRe, '')」。
  {
    id: 'heartbeat-delete-inlines-regex',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '删除分支内联另一个正则（正则层测试全部无法感知）',
    // ⚠️ 2026-11-19：删除分支改成「两条正则各删一次」（修混合句式只删一半的 bug），
    // 锚点跟着更新。**守的行为没变**：调用点必须走 heartbeatBlockRe* 函数，
    // 不能自己内联一个字面量正则（那样正则层测试全瞎）。
    from: "      updated = current.replace(heartbeatBlockReNew(), '').replace(heartbeatBlockRe(), '')",
    to: "      updated = current.replace(/^[ \\t]*-[^\\n]*\\n?/m, '')",
  },
  // 注：2026-11-16 曾加过两条 `dup-guard-*` 变异，守的是「本轮已用 HTTP 写过
  // 则忽略正文标记」的防呆。该防呆已移除（它只能挡入库、挡不住渲染，
  // 真正的解法是把约束写进 policy.md 源头），所以对应变异一并删除 ——
  // 变异锚点指向已不存在的代码，留着只会变成 SKIP。
  {
    id: 'message-key-no-session',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: '去重键去掉 sessionId（跨会话撞键 → 被撞那条原文永久丢失）',
    // ⚠️ 锚点必须带 makeMessageKey 独有的 `return `${sid}:` 前缀。
    //    只写 `${turn ?? '?'}:${step ?? '?'}` 会匹配到别处（模板字符串形态在
    //    index.js 里不唯一），变异会静默打到错误的行上 —— 见 AGENTS.md
    //    「变异锚点必须唯一」。
    from: '  return `${sid}:${turn ?? \'?\'}:${step ?? \'?\'}`',
    to: '  return `${turn ?? \'?\'}:${step ?? \'?\'}`',
  },
  {
    id: 'message-key-uses-or',
    file: 'dsh-fatfishdream-memory/index.js',
    desc: 'sid 判定从 `=== undefined || === null` 改成 `||`（id=0 被当成缺失）',
    from: "  const sid = id === undefined || id === null ? '?' : String(id)",
    to: "  const sid = id ? String(id) : '?'",
  },
]

// ---- 2026-12-24（P0）：主入口守卫、单实例锁、残留扫描、中断恢复 ----
//
// 背景：今天 19:24 另一个代理只执行了
//   node -e "import('./_dbpreview/meta-mutation-test.mjs')..."
// 以为只是读一读 MUTATIONS；但本文件当时顶层直接执行变异循环、**没有 main 守卫**，
// 结果生产源码被改坏、.mutbak 残留。
//
// 所以现在：顶层只留常量与纯函数，所有副作用（锁 / 残留扫描 / dry-run /
// 信号处理 / 变异循环 / 汇总退出）一律收进 main()，只有 isMainModule() 为真才调用。
//
// 为什么用「解析 argv[1] 与 import.meta.url 比较」而不是 endsWith：
//   `node -e "import(...)"` 时 process.argv[1] 是 undefined（实测），
//   旧式字符串判断会直接 TypeError；这里必须先把「为空」当成「不是主模块」。

/**
 * 当前是否以「主脚本」身份运行。
 *
 * @param {string|undefined} argv1  默认 process.argv[1]；`node -e` / `import()` 时为 undefined
 * @returns {boolean}
 */
export function isMainModule(argv1 = process.argv[1]) {
  if (!argv1) return false
  const norm = (p) => {
    const abs = path.resolve(p)
    // Windows 路径大小写不敏感（盘符 / 目录大小写常不一致），其余平台保持原样
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
  return norm(argv1) === norm(fileURLToPath(import.meta.url))
}

/**
 * 查上一轮可能留下的 .mutbak 残留（纯函数：不打印、不 exit）。
 *
 * 为什么必须是纯函数：import 本模块只读 MUTATIONS 时，不能因为工作区里有残留
 * 就当场 process.exit(1)（那正是 2026-12-24 事故的一半形态）。
 * 兼容旧命名 `.mutbak` 与新命名 `.mutbak.<pid>`（2026-12-24 起备份带 pid，
 * 避免并发实例互相覆盖同一个备份）。
 *
 * @returns {string[]} 文件名（不含目录），按字典序稳定排列
 */
export function scanLeftovers() {
  const dir = path.join(REPO, 'dsh-fatfishdream-memory')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.includes('.mutbak'))
    .map((e) => e.name)
    .sort()
}

// ---- 单实例锁：两个变异进程同时跑，会互相覆盖备份 / 恢复对方正在用的文件 ----
//
// 2026-12-24 加。锁文件路径：DSH_MUTATION_LOCK_PATH（自检用）或系统临时目录。
// 关键判定是「不能误删活锁」：EEXIST 时必须探活 PID，
// 只有 ESRCH（进程不存在）才算陈旧锁；EPERM 说明进程在但无权限发信号，按活着处理。
let lockAcquired = false
let activeMutation = null

function lockFilePath() {
  return process.env.DSH_MUTATION_LOCK_PATH || path.join(os.tmpdir(), 'dsh-meta-mutation-test.lock')
}

function tryCreateLock(lockPath) {
  try {
    const fd = fs.openSync(lockPath, 'wx')
    try {
      fs.writeSync(fd, `${process.pid}\n`)
    } finally {
      fs.closeSync(fd)
    }
    return true
  } catch {
    return false
  }
}

function acquireLock() {
  const lockPath = lockFilePath()
  if (tryCreateLock(lockPath)) {
    lockAcquired = true
    return true
  }

  // 锁已存在：先探活。读不到 / 解析不出 PID 一律按「活着」处理 ——
  // 宁可拒绝运行，也不能误删别人正在用的锁（否则两个进程会同时改生产文件）。
  let alive = true
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    const pid = Number.parseInt(raw, 10)
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        alive = true
      } catch (err) {
        // ESRCH：进程不存在 → 陈旧锁；EPERM 等：进程存在（或无权限探测）→ 按活着
        alive = err?.code !== 'ESRCH'
      }
    }
  } catch {
    alive = true
  }
  if (alive) return false

  // 陈旧锁：删掉后重试一次；重试失败（可能被别人抢先）就返回 false
  try {
    fs.unlinkSync(lockPath)
  } catch {
    return false
  }
  if (tryCreateLock(lockPath)) {
    lockAcquired = true
    return true
  }
  return false
}

function releaseLock() {
  if (!lockAcquired) return
  const lockPath = lockFilePath()
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim()
    // 只删「自己的」锁：PID 必须是本进程，避免误删其他实例的锁
    if (Number.parseInt(raw, 10) === process.pid) fs.unlinkSync(lockPath)
  } catch {
    // 锁已被删 / 读不到：静默容错
  } finally {
    lockAcquired = false
  }
}

/**
 * 用「内存里的原文」把目标文件恢复回去，并校验 sha256、删除备份。
 *
 * 为什么抽成导出函数：restoreActiveMutation 与自检脚本必须走**同一份**恢复逻辑，
 * 否则自检测的是抄来的假实现，真正中断时跑的仍是另一条路径（盲区）。
 *
 * @param {string} target    被改写的生产文件（绝对路径）
 * @param {string} original  原文内容
 * @param {string} [backup]  备份文件路径；存在则恢复成功后删除
 */
export function restoreFileFromBackup(target, original, backup) {
  fs.writeFileSync(target, original, 'utf8')
  const restored = fs.readFileSync(target, 'utf8')
  const restoredHash = sha256(restored)
  const origHash = sha256(original)
  if (restoredHash !== origHash) {
    // 大声报错：生产文件可能停留在被改坏的状态（沿用原 finally 的报错文案）
    throw new Error(
      `恢复失败！${target} 与原文不一致（orig=${origHash.slice(0, 12)} restored=${restoredHash.slice(0, 12)}）。` +
      `请立即手动恢复：git checkout -- ${path.relative(REPO, target)}`,
    )
  }
  if (backup && fs.existsSync(backup)) {
    fs.unlinkSync(backup)
  }
}

/**
 * 从当前活动变异恢复（信号处理器 / finally 共用）。
 *
 * @returns {boolean} 有活动变异并恢复成功返回 true；没有活动变异返回 false
 */
export function restoreActiveMutation() {
  const cur = activeMutation
  if (!cur) return false
  restoreFileFromBackup(cur.target, cur.original, cur.backup)
  activeMutation = null
  return true
}

/**
 * 清掉变异沙箱（2026-12-12 加，C 盘污染事故的配套；2026-12-24 改为只在 main 里注册）。
 *
 * 为什么必须有：变异体把 `pointerPath()` 指到 `MUT_SANDBOX`，
 * 而回归里的 `selfcheck-migrate-root` / `selfcheck-migrate-window` 会**真调**
 * `migrateRoot()` → `writePointer()` → `mkdirSync(dirname(...))`。
 * 也就是说**光靠变异体「不写真实路径」不够** —— 它会真的在沙箱里建出目录和文件。
 * 不清就是「换了个地方继续留垃圾」。
 *
 * 放在 `process.on('exit')` 而不是 `finally`：`finally` 只管单个变异，
 * 而这里要保证**整个进程**无论正常结束、抛错、还是被 Ctrl+C 都清。
 * （`exit` 事件在 `process.exit()` 与自然结束前都会触发；被 SIGKILL 时不触发，
 *  那时残留的只是临时目录，系统会自己清，不会污染用户盘。）
 */
function cleanupMutSandbox() {
  try {
    fs.rmSync(MUT_SANDBOX, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    console.log(`  ⚠️ 变异沙箱没删干净，可手动删：${MUT_SANDBOX}`)
  }
}

function backupAndRun(m) {
  // 2026-12-24：目标一律用绝对路径（path.resolve(REPO, ...)），
  // 不再依赖运行时 cwd —— cwd 换了也不会改错文件 / 把备份写进别处。
  const target = path.resolve(REPO, m.file)
  const orig = fs.readFileSync(target, 'utf8')
  // 2026-12-24：备份名带 pid（旧名 `${target}.mutbak` 在并发时会被后一个实例覆盖）。
  // scanLeftovers() 兼容 `.mutbak` 与 `.mutbak.<pid>` 两种残留。
  const backup = `${target}.mutbak.${process.pid}`
  fs.writeFileSync(backup, orig, 'utf8')
  const origHash = sha256(orig)
  // 在写变异体**之前**登记活动变异：信号处理器与 finally 都靠这条记录恢复。
  // 登记放在匹配检查之前，是为了让 SKIP 分支也能按原逻辑清掉备份文件。
  activeMutation = { target, original: orig, backup }
  try {
    if (!orig.includes(m.from)) {
      return { id: m.id, desc: m.desc, status: 'SKIP', note: '变异点未匹配（源码已变）' }
    }
    const mutated = orig.replace(m.from, m.to)
    if (mutated === orig) {
      return { id: m.id, desc: m.desc, status: 'SKIP', note: '替换后无变化' }
    }
    fs.writeFileSync(target, mutated, 'utf8')

    // 跑全量回归
    //
    // ⚠️ 这里必须区分三种情况，不能把「runner 崩了」当成「测试抓到了」：
    //   exit=0          → 变异存活（测试全绿）
    //   exit≠0 + FAIL>0 → 变异被杀死（有测试红了）
    //   其它（超时/崩溃/脚本起不来）→ runner 自身出错，**这一轮结果无效**
    //
    // 2026-11-15 补：改走 runCaptured。受限沙箱下 spawnSync 的默认管道会 EPERM，
    // 旧写法只能靠 r.error 判 ERROR —— 虽然没被判成 KILLED，但 11 个变异会全变 ERROR，
    // 等于这个工具在 workspace-write 权限下完全没法用。
    let status
    let note
    const r = runCaptured(['_dbpreview/run-all.mjs'], {
      cwd: REPO,
      timeout: 240000,
      env: { ...process.env, DSH_BASE: process.env.DSH_BASE || process.env.DSH_WEB_URL || '' },
    })

    if (r.error || r.status === null) {
      status = 'ERROR'
      note = `runner 无法启动：${r.error ? ((r.error.code || '') + ' ' + r.error.message).trim() : 'status=null'}`
    } else if (r.signal) {
      status = 'ERROR'
      note = `runner 被信号终止：${r.signal}`
    } else {
      const out = `${r.stdout || ''}\n${r.stderr || ''}`
      const m2 = out.match(/TOTAL=(\d+) FAIL=(\d+)(?: ([^\n]*))?/)
      if (!m2) {
        status = 'ERROR'
        note = `runner 输出无法解析（exit=${r.status}）：${out.trim().split('\n').slice(-2).join(' | ').slice(0, 160)}`
      } else if (Number(m2[2]) > 0) {
        status = 'KILLED'
        note = `被 ${m2[3] || '(?)'} 抓到`
      } else if (r.status === 0) {
        status = 'SURVIVED'
        note = '测试全绿 ← 盲区！'
      } else {
        // FAIL=0 但 exit≠0：runner 里那是「有脚本没跑起来」（ERROR）
        // 或「脚本不存在」。**这一轮结果无效**，不能算抓到。
        status = 'ERROR'
        note = `FAIL=0 但 exit=${r.status}：有脚本没跑起来，本轮结果无效`
      }
    }
    return { id: m.id, desc: m.desc, status, note }
  } finally {
    // 统一恢复：写回原文 + sha256 校验 + 删备份都在 restoreFileFromBackup 里
    // （此前注释声称校验、代码其实没有；2026-11-15 才补上，2026-12-24 抽成统一入口）。
    // 恢复失败时大声抛错；activeMutation 无论成败都清空，避免留下陈旧状态。
    try {
      restoreActiveMutation()
    } finally {
      activeMutation = null
    }
  }
}


function main() {
  // ① 单实例锁：已有活实例在跑就拒绝启动（绝不碰任何生产文件）
  if (!acquireLock()) {
    console.log(`❌ 已有变异测试实例在运行（锁 ${lockFilePath()}），拒绝启动。`)
    process.exit(1)
  }

  // ② 残留扫描（原顶层启动自检）：上一轮若被 kill，finally 可能没执行。
  //    残留的 .mutbak 是**危险信号**：说明磁盘上的生产文件可能仍是被改坏的状态。
  //    此时跑变异测试只会让「坏文件」被当成「原文」备份一次，把问题固化。
  const leftover = scanLeftovers()
  if (leftover.length > 0) {
    console.log('💥 检测到上一轮残留的备份文件，拒绝运行：')
    for (const f of leftover) console.log(`   - dsh-fatfishdream-memory/${f}`)
    console.log('')
    console.log('这说明上一次运行被中断（进程被 kill），生产文件可能还停在被改坏的状态。')
    console.log('处理顺序：')
    console.log('  1. 检查该生产文件是否异常（git diff 看差异）')
    console.log('  2. 需要恢复就 `git checkout -- <文件>`（工作区必须干净才安全）')
    console.log('  3. 确认无误后删除 .mutbak，再重跑本脚本')
    releaseLock()
    process.exit(1)
  }

  // ③ --dry-run：只列出会改哪里，不动任何文件。
  //    2026-11-15 加：这个工具是唯一会改生产文件的脚本，需要「先看看会动什么」。
  //    ⚠️ 2026-11-16：全匹配才 exit 0 —— 未匹配的变异真跑是 SKIP（= 没验证），
  //    不能让锚点失配在自动检查里看不见。
  if (process.argv.includes('--dry-run')) {
    console.log('=== 变异测试（DRY-RUN）：只列出会改哪里，不动任何文件 ===\n')
    let matchedAll = 0
    for (const m of MUTATIONS) {
      let matched = false
      try {
        matched = fs.readFileSync(path.resolve(REPO, m.file), 'utf8').includes(m.from)
      } catch {
        matched = false
      }
      if (matched) matchedAll += 1
      console.log(`  ${m.id.padEnd(26)} ${m.file}`)
      console.log(`    ${m.desc}`)
      console.log(`    变异点${matched ? '已匹配 ✅' : '未匹配 ⚠️（源码变了，真跑会是 SKIP）'}`)
    }
    console.log(`\n共 ${MUTATIONS.length} 个变异，${matchedAll} 个变异点已匹配。`)
    console.log('去掉 --dry-run 才会真的改文件。')
    if (matchedAll !== MUTATIONS.length) {
      const bad = MUTATIONS.length - matchedAll
      console.log(`\n❌ ${bad} 个变异点未匹配 —— 这些变异真跑会是 SKIP（防线不存在），先修锚点。`)
      releaseLock()
      process.exit(1)
    }
    releaseLock()
    process.exit(0)
  }

  // ④ 退出 / 信号处理只在 main 里注册：import 本模块不该往调用方进程上挂 handler。
  process.on('exit', () => {
    cleanupMutSandbox()
    releaseLock()
  })
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      // 2026-12-24：被 Ctrl+C / kill 时先恢复正在改的生产文件，再清沙箱、放锁。
      // 恢复失败只打印不抛出（已经在退出路径上，别让异常吞掉 exit(130)）。
      try {
        restoreActiveMutation()
      } catch (e) {
        console.log(`  ⚠️ 中断恢复失败：${e?.message || e}`)
      }
      cleanupMutSandbox()
      releaseLock()
      process.exit(130)
    })
  }

  // ⑤ 跑原变异循环（汇总与退出码规则不变：errored / survived / skipped 全 0 才 exit 0）
  const results = []
  console.log('=== 变异测试：改坏代码，看测试管不管用 ===\n')
  for (const m of MUTATIONS) {
    process.stdout.write(`  ${m.id.padEnd(26)} `)
    const r = backupAndRun(m)
    results.push(r)
    const icon = r.status === 'KILLED' ? '✅' : r.status === 'SKIP' ? '⏭️ ' : r.status === 'ERROR' ? '💥' : '❌'
    console.log(`${icon} ${r.status.padEnd(10)} ${r.note}`)
  }

  const killed = results.filter((r) => r.status === 'KILLED').length
  const survived = results.filter((r) => r.status === 'SURVIVED').length
  const skipped = results.filter((r) => r.status === 'SKIP').length
  const errored = results.filter((r) => r.status === 'ERROR').length

  console.log(`\n${'='.repeat(56)}`)
  console.log(`共 ${results.length} 个变异：KILLED ${killed} / SURVIVED ${survived} / SKIP ${skipped} / ERROR ${errored}`)
  if (killed + survived > 0) {
    console.log(`变异杀伤率 = ${Math.round(killed / (killed + survived) * 100)}%`)
  }
  if (survived > 0) {
    console.log('\n⚠️ 存活的变异 = 测试盲区：')
    for (const r of results.filter((x) => x.status === 'SURVIVED')) {
      console.log(`  - ${r.id}: ${r.desc}`)
    }
  }
  if (skipped > 0) {
    console.log('\n⏭️  SKIP = 这条防线不存在（不是「通过」）：')
    for (const r of results.filter((x) => x.status === 'SKIP')) {
      console.log(`  - ${r.id}: ${r.note}`)
    }
    console.log('   修法：把该变异的 \`from\` 片段更新成当前源码。')
  }
  if (errored > 0) {
    console.log('\n💥 ERROR = 这次结果不可信，先修 runner：')
    for (const r of results.filter((x) => x.status === 'ERROR')) {
      console.log(`  - ${r.id}: ${r.note}`)
    }
  }

  // ⚠️ 2026-11-16 改：SKIP 也算失败。
  //
  // 原逻辑只把 ERROR / SURVIVED 计入失败，**SKIP 不进任何计数** ——
  // 于是锚点失配时输出「KILLED 26 / SURVIVED 0 / SKIP 1」并 exit 0，
  // 看上去一切正常，而那条防线其实根本没被验证过。
  // 实际踩过：`log-alive-write-broken` 的锚点因 `cleaned` → `finalText` 改名而失配，
  // 流水写入链路的守护被静默移除，连续几轮回归全绿。
  //
  // SKIP 与 SURVIVED 的语义差别只在「原因」，相同的是**这一项没被验证**。
  // 所以：没验证 = 不通过。
  releaseLock()
  process.exit(errored === 0 && survived === 0 && skipped === 0 ? 0 : 1)
}

// 主入口守卫（2026-12-24）：只有 `node _dbpreview/meta-mutation-test.mjs ...` 才执行；
// `import()` / `node -e` 只拿到导出，无任何副作用。
if (isMainModule()) {
  main()
}
