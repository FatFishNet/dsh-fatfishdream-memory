/**
 * 行号引用加固 · 形态 K：**散文里的 `符号`（L####）** —— 2026-12-12 新增。
 *
 * ## 为什么单独一个脚本，不塞进 `verify-map-forms`
 *
 * `verify-map-forms` 已经 11 种形态、141 条基线。形态 K 与它们的差别是
 * 「**信号来源**不同」：A~J 靠**结构**（表格列 / 行首 / 代码块），
 * 而 K 靠「同一行里有**符号名 + 行号**这两个东西，且紧邻」。
 * 混进去会让那份 141 条基线整体变动，故障注入的锚点也要跟着改 —— 收益是负的。
 *
 * ## 这个脚本要抓的那次实测（2026-12-12）
 *
 * 地图里 **7 处**行号是错的，而当时 5 个校验器（`verify-map` / `-content` /
 * `-forms` / `-symbol-lines` / `-l-ranges`）**全部 exit=0，一个都没抓到**。
 * 实测注入同样的 7 个错误、逐个跑，结论：
 *
 *     verify-map             ⬜ 没抓到
 *     verify-map-content     ⬜ 没抓到
 *     verify-map-forms       ⬜ 没抓到
 *     verify-symbol-lines    ⬜ 没抓到
 *     verify-l-ranges        ⬜ 没抓到
 *
 * 为什么它们都看不见 —— 三种成因，各自都要有对应的判据：
 *
 * | ⑦ 处里的形态 | 为什么之前的脚本看不见 |
 * |---|---|
 * | `\`createStore\`（L2873–L4149）` 区间终点 | `\d{3,4}` 能匹配，但**没脚本核终点**；`verify-l-ranges` 只在区间紧邻**唯一可定位符号**时才判，这里紧邻的 `createStore` 能定位，但那一条只核**下界** |
 * | `MEM_MARKER_RE（L5186，另见 L5202 白名单 / …）` | 一行里 5 个引用，形态 D 的 `（L####）` 只认**紧贴**的符号 → 第 2 个起全丢 |
 * | `\`createDbStore(...)\`（L220）`、`\`logScope\` 状态（L801）`、`\`diag(...)\`（L7038）` | 符号与行号之间**夹了中文**（「状态」），形态 D 的 `\s*[（(]` 匹配不上 |
 * | `client.js` **L3314 / L3319 / L3330** | 文件在前、行号加粗、三个号并列 —— 没有任何形态认这个 |
 *
 * ## 判据（三道，全部「现算」不写死期望值）
 *
 * **① 符号 + 行号必须指向该符号的声明/引用**（复用形态 J 的严格判据）。
 * 这是核心：**按声明形态精确匹配**，不是「该行包含这个词」。
 * ⚠️ 形态 J 的注释记着为什么：试过「包含锚点词」→ `dbStore` 在 62 行都出现，
 * 那等于没有判据；试过「描述括号里的英文令牌出现在该行」→ 3 误报 3 漏抓。
 *
 * **② 行号落在注释行 / 空行 → 直接报红。**
 * `verify-map` 只判「该行非空」，所以指向注释行也算过 —— 这是「静默过期」的根源。
 * 实测：地图里 12 处裸数字指向注释行（占 12.4%）。
 *
 * **③ 数字必须指向 `symbol` 声明本身，不是「同名的别的东西」。**
 * 例：`ctx.effect` 在 client.js 有 3 处，写 `L2815` 时那行是个注释。
 *
 * ## 明确不做的（写出来，避免下一个人以为已经守住了）
 *
 * - **不判「纯裸数字只有行号没有符号」**（`（L5992）` 这种）。
 *   没有符号名就没有判据，只能人工核 —— 强行判会变成「该行非空」的弱判据，
 *   那就是 `verify-map` 今天的样子。这类统一计入「未加固」计数。
 *   **已知局限（2026-12-14 E4 登记）**：现存裸数字 31 处（盲区护栏基线 31）只数
 *   个数、不查内容 —— 行号漂移**不会报警**。裸数字没有符号名，内容核对设计上
 *   不可行（做内容核对等于重写 `verify-symbol-lines`）；门禁只防**数量上升**。
 *   这 31 处若哪天集体过期，需人工复核或迁去带符号锚点的形态。
 *   审计判定：低优先级，登记即可，不做内容核对扩展。
 * - **不核区间终点**（`L2873–L4149` 的 L4149）。它需要「函数体花括号配平」，
 *   不是行号判据能做的；已有 `verify-l-ranges` 覆盖了一部分。
 *   本脚本对区间**只核下界**，并把「只核了下界」如实报出来。
 * - **不查 `DECISIONS.md` / `CHANGELOG.md` / `TODO.md`** —— 历史记录的行号
 *   就该是当时的值（本项目的既有约定）。
 *
 * 用法：node _dbpreview/verify-anchor-pairs.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')

const SRC = {
  'index.js': path.join(REPO, 'dsh-fatfishdream-memory/index.js'),
  'client.js': path.join(REPO, 'dsh-fatfishdream-memory/client.js'),
  'db-store.mjs': path.join(REPO, 'dsh-fatfishdream-memory/db-store.mjs'),
  'db-schema.mjs': path.join(REPO, 'dsh-fatfishdream-memory/db-schema.mjs'),
  'scope-delete.mjs': path.join(REPO, 'dsh-fatfishdream-memory/scope-delete.mjs'),
  'dir-perms.mjs': path.join(REPO, 'dsh-fatfishdream-memory/dir-perms.mjs'),
}

function loadLines(p) {
  const a = fs.readFileSync(p, 'utf8').split(/\r?\n/)
  // 末尾换行会被 split 算成一个空元素 → 减掉，否则每个文件多算 1 行
  if (a[a.length - 1] === '') a.pop()
  return a
}

const sources = {}
for (const [k, p] of Object.entries(SRC)) sources[k] = loadLines(p)

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}

// ============================================================
// 形态 K 的解析：一行里「符号」与「行号」的 6 种配对方式
// ============================================================
//
// 设计原则：**每一种配对都必须能唯一确定「这个行号属于这个符号」**。
// 宁可少收（漏掉一些，计入「未加固」），不能错配 ——
// 错配会产生假红，而假红会让人去改本来就对的东西
//（本项目记过：「解释不通的通过」要当红灯看；「解释不通的失败」同理）。

/** 符号名的合法形状：标识符，可带 `.` 分段，可带 `()` 或 `(带参数的调用)` */
const SYM = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^`()]*\))?/

/**
 * 配对规则。每条返回 [{ sym, n, note }]。
 *
 * ⚠️ 顺序有意义：先收「符号在前」的强形态，再收「文件在前」的。
 * 同一条 `L####` 不会被收两次 —— 用 `seen` 去重（按 L 位置）。
 */
function parsePairs(text) {
  const out = []
  const seen = new Set()
  const push = (sym, n, note) => {
    const key = `${sym}@${n}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ sym, n, note })
  }

  // ── K1：`符号`（L####…）  反引号包住符号，紧跟全/半角括号 + 行号 ──
  //   也吃区间（只取下界，note 会标注「区间，只核下界」）
  for (const m of text.matchAll(
    new RegExp(`\`(${SYM.source})\`\\s*[（(]\\s*\\*{0,2}L(\\d{3,5})(?:(?:\\s*[–—-]\\s*L?(\\d{3,5}))|(?:\\s*/\\s*\\*{0,2}L?\\d{3,5}))?`, 'g'),
  )) {
    push(m[1], +m[2], m[3] ? `区间，只核下界（上界 L${m[3]} 未核）` : 'K1 括号')
  }

  // ── K2：`符号` 状态（L####）  符号与行号之间夹中文短词 ──
  //   ⚠️ 这是形态 D 漏掉的那一类（D 要求 `[（(]` 紧贴符号）。
  //   限定「中间 0~6 个汉字、不含反引号、不含另一个 L####」——
  //   跨距放宽会错配（`\`a\` ... \`b\`（L1）` 那种会配到 b 上，所以禁止中间出现反引号）。
  for (const m of text.matchAll(
    new RegExp(`\`(${SYM.source})\`\\s*(?:状态|声明|定义|常量|函数|字段|位置|在|见)?\\s*[（(]\\s*\\*{0,2}L(\\d{3,5})`, 'g'),
  )) {
    push(m[1], +m[2], 'K2 符号后夹中文')
  }

  // ── K5：**裸符号名**（不带反引号）+（L####）──
  //   实测现场：`→ MEM_MARKER_RE（L5167，另见 L5183 白名单）→ 写库`
  //   —— 符号在正文里裸写、没有反引号，形态 D 要求反引号 → 整条漏掉。
  //
  //   ⚠️ 判据必须够窄，否则会把中文/普通词当符号：
  //     · 至少 4 个字符（`SET` / `WAL` 这类 3 字母缩写不捕，它们也不该当锚点）
  //     · 只允许标识符字符 + `.` 分段，**不含空格**
  //     · 左侧必须是行首或分隔符（空白 / 全角括号 / 冒号 / 顿号 / 逗号）
  //       —— 这样 `另见 L5183` 的 `另见` 不会被当成符号（它是中文，过不了标识符判据）
  for (const m of text.matchAll(
    /(?:^|[\s（(、。，:：])([A-Za-z_$][\w$]{3,}(?:\.[A-Za-z_$][\w$]*)*)\s*[（(]\s*\*{0,2}L(\d{3,5})/g,
  )) {
    push(m[1], +m[2], 'K5 裸符号紧贴括号')
  }

  // ── K6b：`符号` [类型词] L#### —— **无反引号包围行号**的散文写法 ──
  //
  //   实测现场（2026-12-12）：`**数据库初始化**（\`dbPath\` 声明 L4408、\`initDbStore\` 定义 L4427、
  //   首次调用 L4434、\`rebindDbStore\` L4470、\`checkWritableRoot\` L4583 定义 / L4593 延迟）`
  //   —— 一行 6 个行号，**括号在整串的两端**，每个符号后面直接跟数字（或「声明/定义」再跟数字），
  //   中间**没有** `（`。K1/K2 都要求 `（L####`，所以整行 6 个全部漏掉。
  //
  //   判据：反引号包住的符号 + 可选类型词 + `L####`（**不允许**中间出现 `（`，否则交给 K1/K2）。
  //   ⚠️ 类型词表是白名单，不是任意中文 —— 任意中文会跨句错配
  //   （`\`a\` 和 \`b\`（L1）` 那种会配到 a 上）。
  for (const m of text.matchAll(
    new RegExp(
      `\`(${SYM.source})\`\\s*(?:声明|定义|常量|函数|字段|位置|首次调用|延迟调度|调用|注册|在|见)?\\s*L(\\d{3,5})\\b`,
      'g',
    ),
  )) {
    push(m[1], +m[2], 'K6b 符号+可选类型词+行号（无括号）')
  }

  // ── K3：`文件.js` **L1 / L2 / L3**  文件在前、多个行号并列 ──
  //   实测现场：`ctx.effect` 在 `client.js` **L3314 / L3319 / L3330** 三处。
  //   这类**没有单个符号锚点**（符号在句子更前面），所以只做弱判据：
  //   行号必须在那个文件的行数范围内，且**不许落在注释行/空行**。
  for (const m of text.matchAll(/(\w[\w.-]*\.(?:js|mjs))[`\s*]*((?:L\d{3,5}[\s/*,，、和]+)+L?\d{3,5}|L\d{3,5})/g)) {
    const file = m[1]
    for (const mm of m[2].matchAll(/L(\d{3,5})/g)) {
      push(`__file__${file}`, +mm[1], 'K3 文件+多号（弱：只判存在性）')
      // 用特殊前缀避免与符号配对混在一起
    }
  }

  // ── K4：`文件.mjs:行号` / `文件.mjs:646-651`  冒号形态 ──
  //   实测：三个 verify-map-* 脚本对这一形态 **0 命中**。
  for (const m of text.matchAll(/(\w[\w.-]*\.(?:js|mjs)):(\d{3,5})(?:\s*[-–—]\s*(\d{3,5}))?/g)) {
    push(`__file__${m[1]}`, +m[2], m[3] ? `K4 冒号区间，只核下界（上界 ${m[3]} 未核）` : 'K4 冒号')
  }

  return out
}

// ============================================================
// 判据实现
// ============================================================

const isComment = (t) => /^\s*(\/\/|\/\*|\*|<!--)/.test(t)
const isBlank = (t) => (t ?? '').trim() === ''

/**
 * 按「声明形态精确匹配」判一个符号是否在该行。
 *
 * 与 `verify-map-forms` 的 `checkFormJ` 同源，但这里不需要 fn/decl/call 前缀
 *（散文里说「`foo`（L123）」时，foo 可能是函数、常量、或只是被调用）。
 * 所以判据是：**该行必须让 foo 处于「被定义」或「被引用」的位置**，
 * 且**不能只是注释里提了一句**。
 */
function symOnLine(sym, line) {
  if (isBlank(line)) return { ok: false, why: '空行' }
  if (isComment(line)) return { ok: false, why: '注释行' }
  // ⚠️ 必须先剥掉参数列表再转义。
  //   2026-12-12 踩过：`createDbStore(dbPath, config, log)` 整串去转义后，
  //   正则要求「行里出现 `createDbStore(dbPath, config, log)` 这串字面量」——
  //   而源码定义行是 `createDbStore(dbPath, config = {}, log = () => {})`，
  //   参数默认值不同 → 永远对不上 → 判红（假红）。
  const bareSym = sym.replace(/\([^`()]*\)$/, '')
  const e = bareSym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lastSeg = bareSym.includes('.') ? bareSym.split('.').pop() : bareSym
  const eLast = lastSeg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    // 定义：function foo / const foo = / let foo / var foo / class foo
    `^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${e}\\b`,
    `^\\s*(?:export\\s+)?(?:const|let|var)\\s+${e}\\b`,
    `^\\s*(?:export\\s+)?class\\s+${e}\\b`,
    // 解构：const [logScope, setLogScope] = / const { a, b } =
    `^\\s*(?:export\\s+)?(?:const|let|var)\\s*[\\[\\{][^\\]\\}]*\\b${e}\\b`,
    // 对象属性 / 方法简写：`  foo: ...` 或 `  foo(...) {`
    `^\\s*(?:async\\s+)?${e}\\s*[:(]`,
    // 链式调用（`systemPrompt.context` / `ctx.effect`）：整串出现即算
    `\\b${e}\\s*\\(`,
    // 带点符号的末段：`effect(` / `context(`
    lastSeg !== bareSym ? `^\\s*(?:async\\s+)?${eLast}\\s*[:(]|\\b${eLast}\\s*\\(` : null,
    // 被引用：出现在非注释位置即可（含 foo. / foo( / foo, ）
    `(^|[^\\w$.])${e}([^\\w$]|$)`,
  ].filter((p) => p !== null)
  const ok = patterns.some((p) => new RegExp(p).test(line))
  return { ok, why: `该行不满足 ${bareSym} 的定义/引用形态` }
}

// ============================================================
// 跑地图
// ============================================================
const MAP_PATH = path.join(REPO, 'docs/项目地图.md')
const mapLines = loadLines(MAP_PATH)

/**
 * §0「快照信息」的区间 —— **历史叙述区，豁免行号核对**。
 *
 * ⚠️ 为什么豁免：§0 是**修订日志**，里面写的是「v18 那年模板在 L1341–L1606」
 * 这类记录。那个行号对**当时那一版**是对的，用今天的源码去核必然报红 ——
 * 而把它改成今天的值，反而会让历史记录失真（改的人会以为 v18 就发生在 4149）。
 *
 * ⚠️ 为什么必须**动态算**而不是写死 `13..139`：
 * 2026-12-12 我自己往 §0 尾部加了一段 v28 记录，§0 就变长了 ——
 * 写死的上界会让新增的历史记录**不再被豁免**，然后报警一堆假红。
 * 这与本项目「写死了值、却没人读的字段 = 恒假分支」是同一族。
 */
function section0Range(lines) {
  const start = lines.findIndex((l) => /^## 0\.\s/.test(l))
  if (start < 0) return { start: -1, end: -1 }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## 1\.\s/.test(lines[i])) {
      end = i
      break
    }
  }
  // 转成 1-based 的「行号区间」：[start+1, end]
  return { start: start + 1, end }
}
const SEC0 = section0Range(mapLines)
const inSec0 = (lineNo) => lineNo >= SEC0.start && lineNo <= SEC0.end
console.log(`  ℹ️ §0 历史叙述区：L${SEC0.start}–L${SEC0.end}（动态计算，豁免行号核对）`)

console.log('=== 形态 K：散文里的 `符号`（L####）逐条现算 ===\n')

/** 章节 → 默认文件（沿用 verify-map 的粗判，但只作「找不到时」的兜底） */
function ownerOf(lineNo) {
  let h = ''
  for (let i = lineNo - 1; i >= 0; i--) {
    const m = mapLines[i].match(/^##\s+(\S+.*)$/)
    if (m) {
      h = m[1].trim()
      break
    }
  }
  if (h.startsWith('3.')) return 'index.js'
  if (h.startsWith('4.')) return 'db-schema.mjs'
  if (h.startsWith('5.')) return 'db-store.mjs'
  if (h.startsWith('6.')) return 'client.js'
  return null
}

/** 全仓找符号的定义行（返回 [{file, line}]）。
 *
 * ⚠️ 必须能吃三种形态，实测各自都踩过（2026-12-12）：
 *   ① `export function createDbStore(...)`      —— 普通定义
 *   ② `const [logScope, setLogScope] = useState` —— **解构声明**
 *      （`logScope` 在 client.js 里只有这一处定义，普通正则找不到它，
 *        于是被归进「符号找不到」而**静默跳过** —— 那等于没有判据）
 *   ③ `const usageLines = dbMode`                —— 普通 const
 */
function findDefs(sym) {
  // 去掉参数列表：`createDbStore(dbPath, config, log)` → `createDbStore`
  const bare = sym.replace(/\([^`()]*\)$/, '')
  const e = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 带点的链式符号（`systemPrompt.context` / `ctx.effect`）：
  // 拆成「最后一段」做定义匹配，**整串**做引用匹配。
  // 为什么：源码里没有 `systemPrompt.context = ...` 这种定义，
  // 它是 `ctx.systemPrompt.context({...})` 的**方法调用** ——
  // 拿整串去 findDefs 必然 0 结果，于是被误判成「锚点无法核对」（假红）。
  const lastSeg = bare.includes('.') ? bare.split('.').pop() : bare
  const eLast = lastSeg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const res = []
  for (const [file, lines] of Object.entries(sources)) {
    lines.forEach((t, i) => {
      if (isComment(t)) return
      const defRe = new RegExp(
        // ① 普通定义 / 对象属性
        `^\\s*(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var|class)\\s+${e}\\b` +
          // ② 解构：const [x, y] = / const { a, b } =
          `|^\\s*(?:export\\s+)?(?:const|let|var)\\s*[\\[\\{][^\\]\\}]*\\b${e}\\b` +
          // ③ 方法简写 / 对象字面量键
          `|^\\s*(?:async\\s+)?${e}\\s*[:(]` +
          // ④ React hooks 赋值
          `|^\\s*[^=]*?\\b${e}\\s*=\\s*(?:React\\.)?use` +
          // ⑤ **带点符号**才允许「整串调用」当定义（`ctx.systemPrompt.context(`）
          //
          // ⚠️ 2026-12-12 修：这条原来对**所有**符号都开，于是
          //   `findDefs('diag')` 把每一个 `diag(` 调用都当成了「定义」——
          //   index.js 里有 **122 处**。后果：任何号码都可能被 `find` 命中，
          //   判据退化成「这个文件里出现过 diag 吗」，等于没有判据。
          //   实测表现：注入 `（L7019）`（那行是 `//`）时校验器**静默通过**。
          //
          //   为什么带点符号可以开：`systemPrompt.context` 在源码里没有
          //   `const systemPrompt.context = ...` 这种定义，只有
          //   `ctx.systemPrompt.context({...})` 的**方法调用**——
          //   不开这条就找不到它（会误判成「锚点无法核对」，也是假红）。
          (lastSeg !== bare ? `|\\b${e}\\s*\\(` : '') +
          // ⑥ 带点符号的末段定义（`ctx.effect(` 里的 `effect`）
          (lastSeg !== bare ? `|^\\s*(?:async\\s+)?${eLast}\\s*[:(]` : ''),
      )
      if (defRe.test(t)) res.push({ file, line: i + 1 })
    })
  }
  return res
}

// ---- ① + ②：符号 + 行号 ----
let checkedSym = 0
let anchoredCount = 0
const unresolved = []

mapLines.forEach((text, idx) => {
  const mapLine = idx + 1
  // 跳过 §0 修订日志（历史叙述：行号是「当时」的值，不该按今天的源码核）
  if (inSec0(mapLine)) return

  for (const p of parsePairs(text)) {
    // K3 / K4 的「文件」形态：只判存在性 + 不许注释/空行（弱判据，单独计数）
    if (p.sym.startsWith('__file__')) {
      const file = p.sym.slice('__file__'.length)
      const lines = sources[file]
      anchoredCount++
      if (!lines) {
        check(`地图 L${mapLine}: 引用了不存在的文件 ${file}`, false, text.trim().slice(0, 90))
        continue
      }
      if (p.n > lines.length) {
        check(`地图 L${mapLine}: ${file}:${p.n} 越界（该文件只有 ${lines.length} 行）`, false, '')
        continue
      }
      const t = lines[p.n - 1]
      // ② 不许落在注释行 / 空行 —— 这条对弱判据同样适用，且正是今天的错法
      check(
        `地图 L${mapLine}: ${file}:${p.n} 指向代码行（不是注释/空行）`,
        !isComment(t) && !isBlank(t),
        `${isBlank(t) ? '空行' : '注释行'} —— ${text.trim().slice(0, 80)}`,
      )
      continue
    }

    anchoredCount++
    checkedSym++
    const defs = findDefs(p.sym)
    if (defs.length === 0) {
      // ⚠️ 2026-12-12 修：原来这里只 `continue`（push 进 unresolved 就完事）——
      //   那是**静默跳过**，与「通过了」在报告里长得一样。
      //   实测：`diag` 这种局部函数名在 index.js 有 112 处定义，
      //   写错行号时 findDefs 返回 112 条、注入的那个号码不在其中，
      //   于是走到这里 → 不报红 → 故障注入显示「没抓到」。
      //
      //   判据：**找不到定义 = 判不了 = 不算通过**。
      //   这正是本项目「变异体的 SKIP 必须算失败」的同一条纪律。
      unresolved.push({ mapLine, sym: p.sym, n: p.n, why: '全仓找不到该符号的定义' })
      check(
        `地图 L${mapLine}: ${p.sym} 声称 L${p.n}（${p.note}）`,
        false,
        `全仓找不到 ${p.sym} 的定义 —— 这个锚点无法核对。` +
          `修法：换成能唯一定位的符号名（局部函数如 diag 不适合当锚点），或写成「L####  类型:符号名」`,
      )
      continue
    }
    const hit = defs.find((d) => d.line === p.n)
    if (hit) {
      // 找到了，但还要确认那一行真的是它（findDefs 已按定义形态筛过，这里是双保险）
      const t = sources[hit.file][hit.line - 1]
      const r = symOnLine(p.sym, t)
      check(
        `地图 L${mapLine}: ${p.sym} → ${hit.file}:${p.n}（${p.note}）`,
        r.ok,
        r.why,
      )
      continue
    }
    const where = defs.map((d) => `${d.file}:${d.line}`).join(', ')
    // 不在任何定义行 → **直接报红，不做「退一步用引用形态判」**。
    //
    // ⚠️ 这段退让逻辑 2026-12-12 首版有，实测在故障注入里漏掉 4/7 处，原因：
    //   `diag` 的定义有 100+ 处（每个函数里都有个局部 `diag`），
    //   写 `L7019`（实际是注释行 `//`）时它当然不在定义行列表里，
    //   于是退到「按章节猜文件 + 弱引用判据」—— 而 `symOnLine` 的弱引用分支
    //   只要该行**提到过**这个词就算过，注释行又已经被前面的 isComment 放行了
    //   （因为这一步拿到的是 `cand[p.n-1]`，判据顺序把注释检查放到了后面）。
    //
    //   判据教训（本项目已记过同族）：`dbStore` 在 62 行出现 →
    //   「该行包含某词」等于没有判据。**这里必须同样严格**：
    //   散文里写 `\`符号\`（L####）` 时，那个行号**就该指向定义行**。
    //   指向「引用行」的写法是不可靠的（引用点太多、会随任何改动漂移），
    //   本项目 §3.3 的形态 J 也正是因为这一点才要求 fn/decl/cal 精确匹配。
    check(
      `地图 L${mapLine}: ${p.sym} 声称 L${p.n}（${p.note}）`,
      false,
      `该行号不是 ${p.sym} 的定义行；它定义在 [${where}]`,
    )
  }
})
console.log(`\n  形态 K 收上来的锚点：${anchoredCount} 处（其中带符号名的 ${checkedSym} 处）`)
console.log(`  符号在全仓找不到：${unresolved.length} 处`)

// ============================================================
// ①b 区间上界：只核下界等于放过一半（2026-12-12 补）
// ============================================================
//
// 为什么必须单独一段：
//   实测 7 个错误里，有 **2 个只错在上界**（下界是对的）：
//     · `createStore`（L2873–L4130）  → 真实终点是 L4149（花括号配平）
//     · `db-store.mjs:646-651`        → 真实是 646-648
//   而 `verify-l-ranges` 那三层判据**只在区间紧邻唯一可定位符号时**才判内容，
//   这两处都没被判到（实测：注入后 5 个脚本全绿）。
//
// 判据分两类，因为「区间的语义」本来就不同：
//
//   A. **符号的函数体区间**（`\`foo\`（L1–L2）`）→ 上界必须是 foo 的花括号配平点。
//      这是最可靠的一类：源码里数得出来，与文档怎么写无关。
//   B. **`文件:起-止` 的代码片段区间** → 上界那行必须还在同一个「语句块」里。
//      判定：起止之间不含空行、且止行不开启新的独立语句。
//      这类判据比 A 弱，但**比「什么都不判」强得多** —— 它至少能抓到
//      「上界多写了 3 行」这种最常见的错法。

/** 从 defLine 起按花括号配平，返回函数体闭合行（1-based）。配不平返回 null。 */
function braceEnd(file, defLine) {
  const lines = sources[file]
  if (!lines) return null
  let depth = 0
  let started = false
  for (let i = defLine - 1; i < lines.length && i < defLine + 2000; i++) {
    const t = lines[i]
    // 跳过字符串/注释里的括号：粗判只处理最常见的情况
    //（行内注释与反引号模板内容可能干扰，故只作参考，配不平就返回 null 不判）
    const code = t.replace(/\/\/.*$/, '').replace(/`[^`]*`/g, '``').replace(/'[^']*'/g, "''")
    for (const ch of code) {
      if (ch === '{') {
        depth++
        started = true
      } else if (ch === '}') {
        depth--
        if (started && depth === 0) return i + 1
      }
    }
  }
  return null
}

console.log('\n=== 区间上界：符号的函数体终点必须对得上 ===\n')

let rangeChecked = 0
mapLines.forEach((text, idx) => {
  const mapLine = idx + 1
  if (inSec0(mapLine)) return
  // 只收「`符号`（L1–L2）」这种「符号 + 区间」的形态 —— 符号能定位，才能算配平点
  for (const m of text.matchAll(
    new RegExp(`\`(${SYM.source})\`\\s*[（(]\\s*L(\\d{3,5})\\s*[–—-]\\s*L?(\\d{3,5})`, 'g'),
  )) {
    const sym = m[1].replace(/\([^`()]*\)$/, '')
    const lo = +m[2]
    const hi = +m[3]
    const defs = findDefs(sym)
    if (defs.length !== 1) continue // 定位不唯一 → 不判（避免假红）
    const d = defs[0]
    rangeChecked++
    const realEnd = braceEnd(d.file, d.line)
    if (realEnd === null) {
      // 配不平就**如实报「未能核对」而不是通过** —— 静默跳过是本项目的老坑
      check(
        `地图 L${mapLine}: \`${sym}\` 区间 ${lo}–${hi} 的上界`,
        false,
        `${d.file}:${d.line} 的花括号配不平（或不是块体），无法核对上界 —— 请人工确认`,
      )
      continue
    }
    check(
      `地图 L${mapLine}: \`${sym}\`（L${lo}–L${hi}）下界`,
      lo === d.line,
      `实际定义在 ${d.file}:${d.line}`,
    )
    check(
      `地图 L${mapLine}: \`${sym}\`（L${lo}–L${hi}）上界`,
      hi === realEnd,
      `实际函数体到 L${realEnd}（${d.file}，花括号配平）`,
    )
  }
})
console.log(`  核对了 ${rangeChecked} 处符号区间`)

console.log('\n=== 区间上界：`文件:起-止` 必须停在同一个语句块内 ===\n')

/**
 * B 类判据（弱）：起止之间不许跨空行，且止行不许开启新的独立语句。
 *
 * ⚠️ 明确它的边界：它**证明不了**「这两行正好是一个完整语句」，
 * 只能抓住「上界多写了」这种最常见错法。写在这里是为了让人知道
 * 它是弱判据 —— 弱判据也比「没有判据」好，但不能据此宣称「区间已守好」。
 */
function rangeStaysInBlock(file, lo, hi) {
  const lines = sources[file]
  if (!lines) return { ok: false, why: `没有 ${file} 的源码` }
  if (lo > hi) return { ok: false, why: '倒序（下界 > 上界）' }
  if (hi > lines.length) return { ok: false, why: `上界越界（该文件 ${lines.length} 行）` }

  // ⚠️ 判据一：**止行不许是注释行**。
  //   2026-12-12 踩过：`db-store.mjs:646-651` 的下界 646 对、上界 651 错，
  //   而 651 是一句**新开的注释**（`// 流水改正文时…`）——
  //   「一个代码片段的行号区间，终点停在半句注释上」本身就是写错的形状。
  //   首版判据只看「止行的下一行是不是新语句」，对这种情况**完全放行**。
  if (isComment(lines[hi - 1])) {
    return {
      ok: false,
      why: `止行 L${hi} 是注释行（${(lines[hi - 1] || '').trim().slice(0, 40)}）—— 区间终点不该停在一句注释上`,
    }
  }

  // 判据二：区间内不许跨空行
  for (let i = lo; i < hi; i++) {
    if (isBlank(lines[i])) {
      return { ok: false, why: `L${i + 1} 是空行 —— 区间跨出了当前块` }
    }
  }

  // 判据三：止行的下一行若是新语句的开始，说明上界多包了一行
  const after = lines[hi]
  if (after !== undefined && /^\s{0,2}(?:\/\/|const |function |return |\/\*)/.test(after)) {
    return { ok: false, why: `L${hi + 1} 已开始新语句（${after.trim().slice(0, 40)}）—— 上界可能多包了一行` }
  }
  return { ok: true, why: '' }
}

let fileRangeChecked = 0
mapLines.forEach((text, idx) => {
  const mapLine = idx + 1
  if (inSec0(mapLine)) return
  for (const m of text.matchAll(/(\w[\w.-]*\.(?:js|mjs)):(\d{3,5})\s*[-–—]\s*(\d{3,5})/g)) {
    const file = m[1]
    const lo = +m[2]
    const hi = +m[3]
    fileRangeChecked++
    const r = rangeStaysInBlock(file, lo, hi)
    check(
      `地图 L${mapLine}: ${file}:${lo}-${hi}`,
      r.ok,
      r.why,
    )
  }
})
console.log(`  核对了 ${fileRangeChecked} 处 文件:起-止 区间（弱判据，只抓「上界多写了」）`)


// ============================================================
// ③ 盲区护栏：未加固的裸数字必须报数，且不许涨
// ============================================================
//
// 与形态 J 的 `FORM_J_MAX_UNANCHORED` 同一个思路：**光修现有的不够**，
// 还要挡住「下次又写回裸数字」。但这里不能设成 0 ——
// 地图里现存的裸数字大多是历史叙述，迁移是分批的（见方案 A §5.3）。
// 所以设一个**基线，只许降不许升**。
//
// ⚠️ 2026-12-12：基线从 97 收紧到 **80**，加 K6b 后实测降到 **71**，再收紧到 71。
// 原因：97 是「初次盘点时的上限」，实测当时只有 80 —— 中间 17 的松动空间
// 意味着「别人可以再写 17 个裸数字而门禁不响」。**那不叫「只降不升」，叫「只降不涨过旧上限」。**
// 现在取实测值，涨一个就红；迁移推进后再继续往下压。
//
// ⚠️⚠️ 2026-12-12 又修一个**会让门禁罚正确写法**的 bug：
// 原计数只扣掉 `parsePairs`（形态 K 的 K1/K2/K3/K4/K5/K6b），**不认识形态 J / A / C / G** ——
// 于是 §3.3 的 26 行 `L4237  fn:apply`（**正是硬约束 21 推荐的写法**）全被算成「裸」。
// 后果：谁按规矩加一条形态 J，计数反而涨 → 门禁变红 → **惩罚正确行为**。
// 修法：把「已被其它校验器覆盖的形态」也从裸数字里扣除（见 `anchoredElsewhere`）。
const BARE_BASELINE = 31

/**
 * 这一行是否已经被**别的校验器**以结构化形态覆盖。
 *
 * 为什么要整行判：这几种形态每行基本只有一个行号，整行跳过足够安全，
 * 而且能避免「同一行里 A 形态的号被算裸」这种误伤。
 *
 * 覆盖的形态（与 `verify-map-forms` 对齐）：
 *   - 形态 J：行首 `L####  类型:符号`（§3.3 代码块，26 行）
 *   - 形态 A：`| \`符号\` | L#### |`（§5 表）
 *   - 形态 C：`| 数字 | \`符号\` |`（§3.1 裸数字表，由 verify-symbol-lines 管）
 *   - 形态 G：`L#### \`符号\``（行号在前、符号在后）
 */
function anchoredElsewhere(text) {
  if (/^L\d{3,5}\s{2,}(fn|decl|call|lit):/.test(text)) return true // 形态 J
  if (/^\|\s*`[^`]+`\s*\|\s*L\d{3,5}\s*\|/.test(text)) return true // 形态 A
  if (/^\|\s*\d{2,5}\s*\|/.test(text)) return true // 形态 C（§3.1）
  if (/L\d{3,5}\s*`[A-Za-z_$][\w$.]*`/.test(text)) return true // 形态 G
  return false
}

let bare = 0
mapLines.forEach((text, idx) => {
  const mapLine = idx + 1
  if (inSec0(mapLine)) return // §0 历史叙述豁免
  if (anchoredElsewhere(text)) return // 已被别的校验器覆盖，不算裸
  // 本行已被形态 K 收走的行号位置，从裸数字里扣掉
  const taken = new Set(parsePairs(text).map((p) => p.n))
  for (const m of text.matchAll(/\bL(\d{3,5})\b/g)) {
    const n = +m[1]
    if (taken.has(n)) continue
    bare++
  }
})

console.log(`\n=== 盲区护栏：未加固的裸数字 ===\n`)
console.log(`  当前 ${bare} 处 / 基线 ${BARE_BASELINE} 处`)
check(
  `未加固的裸数字没变多（${bare} ≤ ${BARE_BASELINE}）`,
  bare <= BARE_BASELINE,
  `多了 ${bare - BARE_BASELINE} 处 —— 新增行号引用必须带符号锚点（见 AGENTS.md 硬约束 21）`,
)

// ============================================================
// ④ 自证：把 2026-12-12 那 7 个真实错误喂进判据，必须全部判红
// ============================================================
//
// 没有这一段，上面全是「跑完了，都没红」，与「判据不存在」看起来一样。
console.log('\n=== 自证：7 个真实错误必须被判红 ===\n')

const HISTORICAL = [
  ['`createStore`（L2873–L4130）**不是 .md 存储的遗留回退** ——', 'createStore', 2873, '区间（只核下界；上界 4130 由 verify-l-ranges 负责）'],
  ['→ MEM_MARKER_RE（L5167，另见 L5183 白名单）→ 写库', 'MEM_MARKER_RE', 5167, '裸符号无引号'],
  ["**现在**：只 `diag('turn-未记流水', {...})`（L7019）写日志，不插对话。", 'diag', 7019, '带字符串参数的调用形态'],
  ['`createDbStore(dbPath, config, log)`（L217）返回的对象：', 'createDbStore', 217, '带参数的调用形态'],
  ['> **流水页的项目下拉（2026-11-13 新增）**：`logScope` 状态（L795）独立于规则页的 `scope` ——', 'logScope', 795, '符号与行号之间夹中文'],
  ['> 真实位置（2026-12-12 重算）：`ctx.effect` 在 `client.js` **L3314 / L3319 / L3330** 三处。', '__file__client.js', 3314, '文件在前 + 多个行号并列'],
  ['**已修（2026-11-13）**：现在按 `PRAGMA table_info(<表>)` 只对**存在的列**拼 `SET` 片段（`db-store.mjs:646-648`）。', '__file__db-store.mjs', 646, '冒号区间'],
]

for (const [line, want, claim, why] of HISTORICAL) {
  const pairs = parsePairs(line)
  const found = pairs.some((p) => {
    if (p.n !== claim) return false
    if (p.sym === want) return true
    // 带参数的形态：解析出来的 sym 可能是 `diag('turn-未记流水', {...})`
    // 或 `createDbStore(dbPath, config, log)` —— 要能对上「标识符」那一截。
    // 用正则取出前导标识符再比，别用 startsWith 硬拼（参数里的字符串会干扰）。
    const lead = p.sym.match(/^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/)
    return lead !== null && lead[1] === want
  })
  check(`自证：能解析出「${want} ↔ L${claim}」（${why}）`, found, `解析到 ${JSON.stringify(pairs)}`)
}

// ⚠️ 诚实记边界：`轮次提醒（L7038）` 这种**纯中文描述 + 行号**没有符号名，
//    本脚本**不判**（没有判据可用）。如实断言「确实不判」，避免下一个人
//    以为它已经被守住了。
{
  const pairs = parsePairs('### 3.6 轮次提醒（L7038）—— 已改为不打扰')
  check(
    '自证：纯中文描述 + 行号 这类**不判**（如实记录边界，不是漏掉）',
    pairs.length === 0,
    `实际解析到 ${JSON.stringify(pairs)} —— 若哪天能解析了，请同步更新注释里的边界说明`,
  )
}

// 再验「指向注释行必然红」这条判据本身
{
  // ⚠️ 2026-12-13 修：原来这里硬编码 `sources['index.js'][7018]`（注释 L7019 当年是注释行）。
  //    每次改 index.js 让行号偏移，这个自证就指向别的代码并变红 ——
  //    而它查的是**判据本身**（`isComment` 对不对），**与具体行号无关**。
  //
  //    判据：自证不该依赖「某个行号恰好是注释」这种会漂的事实。
  //    改成**现找一条注释行**：只要 `isComment` 对它返回 true 就证明判据有效；
  //    再补一条反向（对代码行返回 false），两条一起才有意义。
  const idxLines = sources['index.js']
  const aComment = idxLines.find((l) => /^\s*\/\//.test(l))
  const aCode = idxLines.find((l) => /^\s*(const|let|function|return)\s/.test(l))
  check(
    '自证：注释行会被判为不合格（不是「非空就算过」）',
    aComment !== undefined && isComment(aComment) === true,
    `实际内容：${JSON.stringify(aComment)}`,
  )
  check(
    '自证（反向）：代码行不会被误判成注释',
    aCode !== undefined && isComment(aCode) === false,
    `实际内容：${JSON.stringify(aCode)}`,
  )
  // 保留原意：L4130 那条是「区间终点错」的历史证据，但同样不该绑死行号 ——
  // 这里改成「注释行一定被 isComment 判真」，已由上面第一条覆盖，
  // 故删除硬编码的 t2，避免又一个会随行号漂移的断言。
}

// 反向：修好之后的写法必须能通过
{
  const fixedLines = [
    '`createStore`（L2873–L4149）**不是 .md 存储的遗留回退** ——',
    '`createDbStore(dbPath, config, log)`（L220）返回的对象：',
    '> **流水页的项目下拉（2026-11-13 新增）**：`logScope` 状态（L801）独立于规则页的 `scope` ——',
  ]
  for (const l of fixedLines) {
    const pairs = parsePairs(l)
    check(`自证：修好后的写法能解析出锚点（「${l.slice(0, 40)}…」）`, pairs.length > 0)
  }
}

// ⑤ 自证：本脚本真的看过地图（防「空转全绿」）
check('自证：形态 K 至少收到 10 个锚点（否则等于没解析到东西）', anchoredCount >= 10, `实际 ${anchoredCount}`)
check('自证：核对了至少 5 个带符号的锚点', checkedSym >= 5, `实际 ${checkedSym}`)

console.log('\n' + '─'.repeat(64))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
  console.log(`   （形态 K 锚点 ${anchoredCount} 处；未加固裸数字 ${bare} 处 / 基线 ${BARE_BASELINE}）`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
  console.log(`\n   修法：按「L####  类型:符号名」或「\`符号\`（L####）」补锚点。`)
}
process.exit(fail === 0 ? 0 : 1)
