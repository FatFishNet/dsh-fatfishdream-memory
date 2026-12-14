/**
 * 项目地图行号通用校验（P1）
 *
 * ## 为什么需要这个脚本
 *
 * 2026-11-17 的审计发现：地图里 108 处 `L####`，三个既有脚本只覆盖 26 处，
 * 其余 82 处**没有任何内容校验**。抽查其中可现算的 45 处，**全部对不上**。
 *
 * 既有脚本各自的盲区：
 *   - `verify-map`         只判「该行非空」→ 错位后的行全都是非空的
 *   - `verify-map-content` 只认 「`符号`（L####）」紧贴形态 → 28/108
 *   - `verify-symbol-lines` 只守 §3.1 那张裸数字表
 *
 * 本脚本补的是**其余三种形态**：
 *   A. | `符号` | L#### |          表格列
 *   B. L####  符号名               行首锚点
 *   C. | 数字 | `符号` |           裸数字表（§5 那种）
 *
 * ## 判据（必须严格，否则又是恒真）
 *
 * 1. 能从符号名在源码里**唯一定位**到定义行 → 比对
 * 2. 定位不到 → **不判红**，只记「无法自动核对」（手写描述性文字属于此类）
 * 3. 能定位但行号不符 → **判红**
 *
 * ⚠️ 第 2 条是刻意的：地图里有些行首条目写的是描述（「注入层」「标记写入监听」），
 *    不是符号名，自动核对不了。把它们判红会制造大量噪音，人就开始忽略整个脚本
 *    —— 那正是 AGENTS.md 里「会随时间自然变红的断言等于没有断言」的同一个病。
 *
 * ## 跳过自省（2026-12-14 批 7 E3）
 *
 * 第 2 条的代价是「跳过」这一类行**既不升也不查** —— 若哪天出现新的跳过形态
 * （有人加了新分支、或归因正则被改坏），没人会知道。所以输出段对每一条跳过
 * 做**归因核对**：必须能归进现有跳过逻辑的实际模式（B? 行首非符号词 /
 * E 加粗行号 / I? 非行号数字），且**内容也要对得上**（不只看 form 字段）；
 * 归不进去 → 响亮失败。新跳过形态必须先在分类器里登记归因，再放行。
 */
import { readFileSync, existsSync } from 'node:fs'

const FILES = {
  index: 'dsh-fatfishdream-memory/index.js',
  client: 'dsh-fatfishdream-memory/client.js',
  store: 'dsh-fatfishdream-memory/db-store.mjs',
  schema: 'dsh-fatfishdream-memory/db-schema.mjs',
}

const sources = {}
for (const [k, p] of Object.entries(FILES)) {
  sources[k] = existsSync(p) ? readFileSync(p, 'utf8').split('\n') : []
}

// 源码行数上界（2026-12-14 E3 从形态 I 分支提升到模块级：
// 「跳过自省」分类器要按同一把尺子复核 I? 的归因）。文件缺失时该文件是空数组。
const MAX_SOURCE_LINES = Math.max(...Object.values(sources).map((ls) => ls.length))

/**
 * 按符号名找定义行（1-based）。返回 { file, line, count } 或 null。
 *
 * ⚠️ 2026-11-17 修（第一版漏了三种形态，导致 24 处「无法核对」）：
 *   ① **函数有缩进**：`function readHeartbeat()` 在 apply 内部，前面有 2 空格，
 *      而第一版用 `^function` 锚死了行首 → 一律定位不到。
 *      改成允许行首缩进 `^\s*`。
 *   ② **React 组件是 `const X = (`**：`client.js` 里
 *      `const MemoryPanel = (` 后面直接换行，第一版要求 `= $` 结尾 → 漏。
 *      改成 `=` 后面允许空白/换行（用 `=\s*$` 或 `=\s*\(`）。
 *   ③ **事件名不是符号**：`tools/result`、`agent/turn-stopping` 是事件名，
 *      根本没有「定义行」。这类应当在调用前就排除（含 `/` 且像 `a/b` 形态的
 *      交给另一套判断），不要在这里硬找。
 */
function findSymbol(name) {
  // 含 `/` 的通常是事件名（tools/result）或路径，不是可定义符号 —— 直接放弃
  if (name.includes('/') || name === 'ctx.effect' || name === 'let' || name === 'HTTP') return null
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    // function / async function，允许缩进（apply 内部全是缩进的）
    new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${esc}\\s*\\(`),
    // const/let/var，允许 `=` 后换行（React 组件 `const X = (`）
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:$|\\()`),
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=`),
  ]
  const hits = []
  for (const [fk, lines] of Object.entries(sources)) {
    lines.forEach((l, i) => {
      if (patterns.some((re) => re.test(l))) hits.push({ file: fk, line: i + 1 })
    })
  }
  if (hits.length === 0) return null
  return { ...hits[0], count: hits.length }
}

/**
 * 按**事件名**找注册行（1-based）。返回 { file, line } 或 null。
 *
 * ⚠️ 2026-11-17 加（补 3 处真错位）：
 *   地图里有三行写的是事件名：
 *     | `tools/result`        | L3198 |
 *     | `agent/turn-stopping` | L3119 |
 *     | `agent/created`       | L3500 |
 *   它们的「定义」不是 const/function，而是 `safeOn('事件名', ...)` 这一行。
 *   第一版用 findSymbol 找不到，于是把这 3 条记成「无法核对」——
 *   **那是我判据错了，它们其实是错了 700~900 行的真错误**。
 *
 *   实际正确位置：tools/result L4040、turn-stopping L4101、agent/created L4252。
 */
function findEvent(name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`safeOn\\('${esc}'`)
  const hits = []
  for (const [fk, lines] of Object.entries(sources)) {
    lines.forEach((l, i) => {
      if (re.test(l)) hits.push({ file: fk, line: i + 1 })
    })
  }
  if (hits.length === 0) return null
  return { ...hits[0], count: hits.length }
}

/**
 * `ctx.effect`、`ctx.inject` 这类**对象方法调用**不是定义符号，
 * 判据只能是「该行确实包含这个调用」。
 *
 * ⚠️⚠️ 2026-11-17 踩过的坑（**这里差点误判文档**）：
 *   第一版只返回「第一个命中的行」，而 `ctx.effect` 在 **index.js 有 2 处
 *   （L2814 / L5842）、client.js 有 3 处（L2474 / L2479 / L2490）**。
 *   按文件字典序 index 在前，于是返回 index.js:2814，
 *   报「地图 L2474 错，实际 2814」——**但地图是对的**：
 *   那一行讲的是 client.js 里「擦除器挂载在 ctx.effect」，L2474 后面紧跟
 *   `() => installMarkerScrubber()`，完全正确。
 *
 *   修法：**多文件都可能有同名调用**，不能只返回第一个。
 *   返回全部命中，核对时只要**任一命中**等于 claimed 就算对。
 */
function findCall(name) {
  const hits = []
  for (const [fk, lines] of Object.entries(sources)) {
    lines.forEach((l, i) => {
      if (l.includes(name)) hits.push({ file: fk, line: i + 1 })
    })
  }
  return hits.length ? { hits, first: hits[0] } : null
}

const MAP = 'docs/项目地图.md'
const lines = readFileSync(MAP, 'utf8').split('\n')

const results = []

// ── 形态 A：| `符号` | L#### | ──
const RE_TABLE_L = /^\|\s*`([^`]+)`\s*\|\s*L(\d{3,5})\s*\|/
// ── 形态 B：行首 L####  符号名 ──
const RE_LEAD_L = /^L(\d{3,5})\s{2,}([^\s（(←]+)/
// ── 形态 C：| 数字 | `符号` | ──
const RE_BARE_NUM = /^\|\s*(\d{2,4})\s*\|\s*`([^`]+)`\s*\|/
// ── 形态 D：任意位置 `符号`（L####）—— 覆盖正文里的自由引用 ──
//    注意：分隔符既可能是全角括号也可能是半角，还可能是「（L1643–2063）」这种区间
//    （只取起点）。
//    ⚠️ 2026-11-17 修：原来的字符类 `[\w$/.-]` 不含 `()`，
//    于是 `\`overview()\`（L1640）` 这种**带空调用括号**的写法整条漏掉。
//    现在把 `()` 纳入，并在取到后**去掉尾部的 `()`** 再当符号名查找。
const RE_INLINE_SYM_L = /`([A-Za-z_$][\w$/.-]*(?:\(\))?)`\s*[（(]\s*L(\d{3,5})/g
// ── 形态 F：正文里「`符号` 声明 L####」这种**符号在前、行号在后但中间有字** ──
//    例如：「`dbPath` 声明 L2074」。跨距限定 20 字符，避免跨到别的句子。
//
//    ⚠️ 2026-11-17 修：`L290` 那行写的是**行号在前、符号在后**：
//      「L3303 \`sanitizeTopic\` / L3333 \`sanitizeSummary\`」
//    而本正则要求「符号…行号」，于是把 L290 的 `sanitizeTopic` 和**下一个**行号
//    （L3333，属于 sanitizeSummary）错误配对，报出两条假失败。
//
//    这是一个**真规则的缺陷**，不是文档错。修法：**只配对同一对反引号+紧邻行号**，
//    跨距压到 12 字符，并且**要求行号紧跟在符号之后**（中间只能是
//    「声明/定义/常量在/在」这类短词），不允许跨过另一个符号或斜杠分隔。
const RE_INLINE_SYM_SPACED = /`([A-Za-z_$][\w$.]*)`\s*(?:声明|定义|常量在|在|是)?\s*L(\d{3,5})\b/g
// ── 形态 G：「L#### `符号`」—— 行号在前、符号在后（L290 那种）──
//    ⚠️ 关键：这里也要**按顺序配对**，不能复用上面的捕获组顺序。
const RE_L_THEN_SYM = /L(\d{3,5})\s*`([A-Za-z_$][\w$.]*)`/g
// ── 形态 E：**L####**（加粗行号，前面有描述性文字）──
//    这类无法从行号反推符号名（描述是中文），只做「该行非空」的弱检查，
//    单独统计，不计入失败 —— 但要把数量如实报出来，避免制造「全都覆盖了」的错觉。
const RE_BOLD_L = /\*\*L(\d{3,5})\*\*/g

// 形态 B 的「非符号词」表（2026-12-14 E3 从 forEach 内提升到模块级：
// 输出段的「跳过自省」分类器要按同一张表复核 B? 的归因 —— 两处必须共用一份，
// 分裂成两份早晚会漂）。
const NOT_SYMBOLS = new Set([
  'let', 'const', 'var', 'function', 'class', 'return', 'if', 'else',
  'HTTP', 'GET', 'POST', 'SQLite', 'JSON', 'API', 'GUI', 'CSS', 'DOM',
])

// ── 形态 H：§11 HTTP 路由表 —— `| 方法 | `/api/dsh-memory/xxx` | 行号 | ...` ──
//    ⚠️ 2026-11-17 加：这张表原来 **20 行全部错位**（偏差 +762 ~ +941），
//    而三个既有脚本都看不见它（表格列形态、且 `path:` 行不在符号定义里）。
//    判据很直接：按路径字符串在 index.js 里找 `path: '<路径>'` 的真实行号。
const RE_ROUTE_ROW = /^\|\s*[A-Z/]+\s*\|\s*\*{0,2}`(\/api\/dsh-memory\/[^`]+)`\*{0,2}\s*\|\s*\*{0,2}(\d{3,5})\*{0,2}\s*\|/

// ── 形态 I：| `符号(参数)` | 裸数字 | —— §5 db-store.mjs 表 ──
//    符号可能带参数列表（如 `appendLog(project, content, {...})`）或为空（`routeTable`）。
const RE_SYM_CALL_BARE =
  /^\|\s*\*{0,2}`([A-Za-z_$][\w$]*)\s*(?:\([^`]*\))?`\*{0,2}\s*\|\s*\*{0,2}(\d{3,5})\*{0,2}\s*\|/

// ── 形态 J：行首 L#### + `类型:锚点` —— §3.3「apply 内部」代码块 ──
//
// ⚠️ 2026-11-17 加。这一节原来写的是「L####  + 中文描述」，
//    而**三个脚本全都不看它**：形态 B 要求行首 L#### 后跟**符号名**，
//    这里是中文（「注入层」「情绪录入监听」），于是被归进「跳过」。
//    实测 13 处里 **10 处指向无关代码**，而当时三个脚本同时报 0 失败。
//
//    **为什么不复用形态 B**：形态 B 只能判「该行非空/非注释」——
//    那正是「错位后全绿」的根源。这里要求**锚点按声明形态精确匹配**：
//
//      fn:foo    → 必须是 foo 自己的定义行（function foo( / const foo = ( / const foo = async (）
//      decl:foo  → const/let/var 声明 foo（允许无等号，如 `let dbStore`）
//      call:foo  → 该行引用了 foo（`foo(` / `foo.` / `setTimeout(foo, n)` 都算）
//      lit:text  → 该行字面包含 text（事件名用，引号要带上：lit:'session/event'）
//
//    **判据经过故障注入验证**（2026-11-17）：
//      基线 25/25 通过、把行号改成 ±1/±2/±5/±20/±500 共 247 次 **全部抓到、0 漏**。
//    ⚠️ 别把它降级成「该行包含某词」—— 实测 `dbStore` 在 62 行出现，
//       那种判据等于没有判据（这是本文件诞生时踩过的同一个坑）。
//    ⚠️ 2026-11-17 踩过的坑：最初写成 `(?:\s{2,}|$)`，结果**描述为空的行全部匹配不上**
//       —— 因为地图是 CRLF，`split('\n')` 后每行尾部带 `\r`，而 `.`/`$` 在 `\r` 前不成立。
//       （`\s` 本身包含 `\r`，所以 `\s{2,}` 能过；但 `$` 不能。）改用 `(?:\s{2,}|\r?$)`。
//       这个 bug 是「盲区护栏」自己抓到的：它报「未带锚点 9 条」，而那 9 行明明有锚点。
const RE_FORM_J = /^L(\d{3,5})\s{2,}(fn|decl|call|lit):(\S+?)(?:\s{2,}|\r?$)/
// 「跳过」护栏：§3.3 代码块里**未带锚点**的行数上限。当前约定为 0。
const FORM_J_MAX_UNANCHORED = 0

lines.forEach((text, idx) => {
  const mapLine = idx + 1

  // ── 形态 J 必须最先判断 ──
  //   它的行首形态（`L####  中文`）与形态 B 重叠，但锚点规则更严。
  //   放在 B 之前，才能保证「带锚点的行」走 J 的精确判据，
  //   而不是被 B 当成非空行的弱判据放过去。
  let m = text.match(RE_FORM_J)
  if (m) {
    results.push({
      form: 'J',
      mapLine,
      kind: m[2],
      anchor: m[3],
      sym: m[3],
      claimed: Number(m[1]),
      raw: text.trim(),
    })
    return
  }

  m = text.match(RE_TABLE_L)
  if (m) {
    results.push({ form: 'A', mapLine, sym: m[1], claimed: Number(m[2]), raw: text.trim() })
    return
  }

  m = text.match(RE_LEAD_L)
  if (m) {
    const sym = m[2]
    // ⚠️ 2026-11-17 修：行首形态抓到的「第二个词」不一定是符号名。
    //   实测被误抓的：`let`（"L2655  let dbPath / ..."）、`HTTP`（"L4541  HTTP 路由…"）
    //   —— 它们是英文单词，不是符号。
    //   判据加强：必须是标识符形态，**且不能是 JS 关键字或常见描述词**。
    //   （NOT_SYMBOLS 在文件前部模块级定义 —— 跳过自省的分类器要用同一张表。）
    if (/^[A-Za-z_$][\w$]*$/.test(sym) && !NOT_SYMBOLS.has(sym)) {
      results.push({ form: 'B', mapLine, sym, claimed: Number(m[1]), raw: text.trim() })
    } else {
      results.push({ form: 'B?', mapLine, sym, claimed: Number(m[1]), raw: text.trim(), skip: true })
    }
    return
  }

  m = text.match(RE_BARE_NUM)
  if (m) {
    results.push({ form: 'C', mapLine, sym: m[2], claimed: Number(m[1]), raw: text.trim() })
    return
  }

  // 形态 D：一条行里可能有多个 `符号`（L####）
  RE_INLINE_SYM_L.lastIndex = 0
  let found = false
  let mm
  while ((mm = RE_INLINE_SYM_L.exec(text)) !== null) {
    // 去掉尾部空括号：`overview()` → `overview`
    const sym = mm[1].replace(/\(\)$/, '')
    results.push({ form: 'D', mapLine, sym, claimed: Number(mm[2]), raw: text.trim() })
    found = true
  }
  if (found) return

  // 形态 F：`符号` 声明 L####（中间只允许短词，不允许跨符号）
  RE_INLINE_SYM_SPACED.lastIndex = 0
  let sf = false
  while ((mm = RE_INLINE_SYM_SPACED.exec(text)) !== null) {
    results.push({ form: 'F', mapLine, sym: mm[1], claimed: Number(mm[2]), raw: text.trim() })
    sf = true
  }
  if (sf) return

  // 形态 G：L#### `符号`（行号在前）
  RE_L_THEN_SYM.lastIndex = 0
  let gl = false
  while ((mm = RE_L_THEN_SYM.exec(text)) !== null) {
    results.push({ form: 'G', mapLine, sym: mm[2], claimed: Number(mm[1]), raw: text.trim() })
    gl = true
  }
  if (gl) return

  // 形态 H：路由表行（必须在其他形态之前判断 —— 它的路径在反引号里，
  // 会被形态 D 误当成符号名去 findSymbol）
  m = text.match(RE_ROUTE_ROW)
  if (m) {
    results.push({ form: 'H', mapLine, sym: m[1], claimed: Number(m[2]), raw: text.trim() })
    return
  }

  // 形态 I：| `符号(参数)` | 裸数字 |  —— §5 db-store 表就是这种
  //    ⚠️ 2026-11-17 加：这张表 30 行**全部错位**（差 59~315 行），
  //    而既有脚本一个都看不见它（符号在反引号里、行号是裸数字列）。
  m = text.match(RE_SYM_CALL_BARE)
  if (m) {
    // ⚠️ 2026-11-17 再加排除：这张「裸数字表」的形态**和字节预算表长得一样**：
    //    | `factsBytes` | 8000 | `cordis.patch.yml` |     ← 8000 是**字节**，不是行号
    //    | `routeTable(name)` | 354 |                     ← 354 是行号
    //  判据：**同一张表里靠前的表头**出现「预算 / bytes / 默认值」等词，
    //  或该数字明显超出源码行数上界（5843），就判定为「非行号」，不进核对。
    //  这里用**两条互补的判据**（任一命中即排除），避免依赖表头位置。
    const n = Number(m[2])
    // （MAX_SOURCE_LINES 在文件前部模块级定义 —— 跳过自省的分类器要用同一把尺子。）
    const looksLikeBudget = n > MAX_SOURCE_LINES
    const rowMentionsBytes = /bytes|预算|patch\.yml/i.test(text)
    if (looksLikeBudget || rowMentionsBytes) {
      results.push({ form: 'I?', mapLine, sym: m[1], claimed: n, raw: text.trim(), skip: true })
      return
    }
    results.push({ form: 'I', mapLine, sym: m[1], claimed: n, raw: text.trim() })
    return
  }

  // 形态 E：只有加粗行号，无符号名 → 记录但不核对
  RE_BOLD_L.lastIndex = 0
  let eb
  while ((eb = RE_BOLD_L.exec(text)) !== null) {
    results.push({ form: 'E', mapLine, claimed: Number(eb[1]), raw: text.trim(), skip: true })
  }
})

// ── 形态 H：§11 HTTP 路由表 —— `| 方法 | `/api/dsh-memory/xxx` | 行号 | ...` ──
//    ⚠️ 2026-11-17 加：这张表原来 **20 行全部错位**（偏差 +762 ~ +941），
//    而三个既有脚本都看不见它（表格列形态、且 `path:` 行不在符号定义里）。
//    判据很直接：按路径字符串在 index.js 里找 `path: '<路径>'` 的真实行号。
//    同时核对**条数**：表里出现多少条路径，源码里就该有多少条 `path:` 声明。
//    （正则 `RE_ROUTE_ROW` 定义在上面，与形态判断放在一起，别在这里重复声明。）

// ── 形态 H 的源码侧数据：所有 `path: '/api/...'` 声明 ──
const ROUTE_DECLS = []
for (const [fk, ls] of Object.entries(sources)) {
  ls.forEach((l, i) => {
    const m = l.match(/path:\s*'(\/api\/dsh-memory\/[^']+)'/)
    if (m) ROUTE_DECLS.push({ file: fk, line: i + 1, path: m[1] })
  })
}

// ── 形态 J 的第二半：§3.3 代码块的「盲区计数护栏」 ──
//
// ⚠️ 2026-11-17 加。光给现有行加锚点只解决了「现在对不对」，
//    挡不住下次有人按老格式（裸 L#### + 中文描述）再加一行 ——
//    那种行会静默落进「跳过」，脚本照样全绿。
//
//    所以这里**主动扫一遍 §3.3 代码块**，数出「形如 L#### 但没带锚点」的行，
//    超过 FORM_J_MAX_UNANCHORED 就判失败。
//    这样「新增盲区」本身成为一个可失败的断言，而不是没人知道的默认值。
const FORM_J_BLOCK_START = /^###\s*3\.3\b/
const FORM_J_BLOCK_END = /^###\s*3\.4\b/
const formJUnanchoredLines = []
{
  let inside = false
  let inFence = false
  lines.forEach((l, i) => {
    if (FORM_J_BLOCK_START.test(l)) { inside = true; return }
    if (inside && FORM_J_BLOCK_END.test(l)) { inside = false; return }
    if (!inside) return
    if (/^```/.test(l.trim())) { inFence = !inFence; return }
    if (!inFence) return
    // 代码块里形如 `L####  描述` 的行
    if (!/^L\d{3,5}\s{2,}/.test(l)) return
    if (!RE_FORM_J.test(l)) formJUnanchoredLines.push({ mapLine: i + 1, text: l.trim() })
  })
}

// ── 核对 ──
let pass = 0
let fail = 0
let unknown = 0
let skipped = 0
const failures = []

/**
 * 形态 J 判据：按「声明形态」精确匹配，不是「该行包含某词」。
 * 返回 { ok: true|false, why?: string }。
 *
 * ⚠️ 2026-11-17 实测记录（别退化它）：
 *   最早试过「描述括号里的英文令牌出现在该行就算对」→ 3 处误报 + 3 处漏抓。
 *   又试过「该行包含锚点词」→ `dbStore` 在 62 行都出现，等于没有判据。
 *   最终这条「按 fn/decl/call 的声明形态匹配」：基线 25/25、故障注入 247/247 全抓。
 */
function checkFormJ(r) {
  const line = sources.index[r.claimed - 1]
  if (line === undefined) return { ok: false, why: `L${r.claimed} 超出 index.js 行数` }
  // 注释行一律不算 —— 否则「注释里提到这个符号」会冒充「定义在这里」
  if (/^\s*(\/\/|\*|\/\*)/.test(line)) return { ok: false, why: '该行是注释' }

  const e = r.anchor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let re
  switch (r.kind) {
    case 'fn':
      // function foo( / const foo = ( / const foo = async ( / const foo = function
      re = new RegExp(
        `^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${e}\\s*\\(` +
          `|^\\s*(?:export\\s+)?(?:const|let|var)\\s+${e}\\s*=\\s*(?:async\\s*)?(?:function\\b|\\()`,
      )
      break
    case 'decl':
      // 允许无等号（`let dbStore`），也允许 `const routes = [`
      re = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:const|let|var)\\s+${e}\\s*(?:=|$)`)
      break
    case 'call':
      // 引用即可：`setTimeout(checkWritableRoot, 1500)` 没有括号也算。
      // 锚点自身可能带点（systemPrompt.context），所以左侧只排标识符字符，不排 `.`
      re = new RegExp(`(^|[^\\w$])${e}([^\\w$]|$)`)
      break
    case 'lit':
      // 事件名这类字面量：引号在锚点里带着，直接 includes 最准确
      return { ok: line.includes(r.anchor), why: `该行不含字面量 ${r.anchor}` }
    default:
      return { ok: false, why: `未知类型 ${r.kind}` }
  }
  return { ok: re.test(line), why: `该行不满足 ${r.kind}:${r.anchor}` }
}

for (const r of results) {
  if (r.skip) {
    skipped++
    continue
  }

  // 形态 J：§3.3 的带锚点行
  if (r.form === 'J') {
    const res = checkFormJ(r)
    if (res.ok) {
      pass++
    } else {
      fail++
      // 给出「按声明形态找到的真实位置」，方便直接修文档
      const found = r.kind === 'lit' ? null : findSymbol(r.anchor)
      failures.push({
        ...r,
        actual: { file: 'index', line: found ? found.line : r.claimed },
        note: res.why,
      })
    }
    continue
  }

  // 形态 H（路由）：按路径字符串找真实 `path:` 行，不走 findSymbol
  if (r.form === 'H') {
    const decl = ROUTE_DECLS.find((d) => d.path === r.sym)
    if (!decl) {
      unknown++
      continue
    }
    if (decl.line === r.claimed) {
      pass++
    } else {
      fail++
      failures.push({ ...r, actual: { file: decl.file, line: decl.line } })
    }
    continue
  }

  // ⚠️ 2026-11-17 修：有两类「符号」不能用 findSymbol 查，要按各自形态另找。
  //   ① **事件名**（含 `/`）：定义行是 `safeOn('事件名', ...)`。
  //      第一版把 `tools/result` 等 3 条记成「无法核对」——
  //      实际它们错了 700~900 行（3198→4040、3119→4101、3500→4252）。
  //   ② **对象方法调用**（`ctx.effect`）：不是定义符号，只判「该行包含它」。
  const isEventName = r.sym.includes('/')
  const isCallLike = /^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(r.sym)

  if (isEventName || isCallLike) {
    // 事件名：safeOn 注册行唯一，可直接比。
    // 对象方法调用：**多文件都有同名调用**（见 findCall 的长注释），
    // 只要任一命中等于 claimed 就算对 —— 不能只认第一个。
    if (isEventName) {
      const found = findEvent(r.sym)
      if (found === null) {
        unknown++
        continue
      }
      if (found.line === r.claimed) {
        pass++
      } else {
        fail++
        failures.push({ ...r, actual: found })
      }
      continue
    }
    const call = findCall(r.sym)
    if (call === null) {
      unknown++
      continue
    }
    if (call.hits.some((h) => h.line === r.claimed)) {
      pass++
    } else {
      fail++
      failures.push({ ...r, actual: call.first })
    }
    continue
  }

  const hit = findSymbol(r.sym)
  if (hit === null) {
    unknown++
    continue
  }
  // 地图里也有对 client.js / db-store.mjs 的引用：只要**任一文件**在 claimed 行
  // 出现该符号名，就认为对得上（不强制与 findSymbol 的文件一致）。
  const atClaimed = Object.values(sources).some(
    (ls) => ls[r.claimed - 1] !== undefined && ls[r.claimed - 1].includes(r.sym),
  )
  if (atClaimed) {
    pass++
  } else {
    fail++
    failures.push({ ...r, actual: hit })
  }
}

// ── 输出 ──
console.log('=== 项目地图行号校验（形态 A/B/C）===\n')
console.log(`共扫描到 ${results.length} 处可结构化引用：`)
for (const form of ['A', 'B', 'C', 'D', 'F', 'G', 'H', 'I', 'J', 'E']) {
  const n = results.filter((r) => r.form === form).length
  if (n > 0) {
    const label = {
      A: '| `符号` | L#### |',
      B: '行首 L#### 符号',
      C: '| 数字 | `符号` |',
      D: '正文 `符号`（L####）',
      F: '正文 `符号` 声明 L####',
      G: '正文 L#### `符号`',
      H: '§11 HTTP 路由表',
      I: '| `符号(参数)` | 裸数字 |（§5）',
      J: '§3.3 行首 L#### + 类型:锚点',
      E: '**L####**（无符号名，仅记录）',
    }[form]
    console.log(`  形态${form}（${label}）：${n}`)
  }
}

// 路由条数核对：表里出现的路径条数必须等于源码里的 `path:` 声明条数
const mapRouteCount = results.filter((r) => r.form === 'H').length
console.log(`\n  §11 路由：表里 ${mapRouteCount} 条 / 源码 ${ROUTE_DECLS.length} 条`)
if (mapRouteCount !== ROUTE_DECLS.length) {
  console.log(`  ⚠️ 条数不一致 —— 表里可能漏列或多列了路由`)
}
console.log(`  跳过（无符号名、设计上不核对；归因构成见下面「跳过自省」）：${skipped}`)
console.log(`  无法自动核对（符号定位不到）：${unknown}`)

// ── 跳过自省（2026-12-14 批 7 E3）──
//
// 病：跳过的行此前静默通过 —— 若哪天出现新的跳过形态（新分支、归因正则被
// 改坏），没人会知道。这里把每一条跳过按**现有跳过逻辑的实际归因模式**分类
// 核对（不只看 form 字段，内容也要对得上），归不进去 → 响亮失败：
// 新跳过形态必须先在 SKIP_CLASS_DEFS 里登记归因，再放行。
const SKIP_CLASS_DEFS = [
  {
    id: 'B?',
    label: '行首 L#### + 非符号词（中文描述 / let·HTTP 等描述词）',
    match(r) {
      return (
        r.form === 'B?' &&
        /^L\d{3,5}\s{2,}/.test(r.raw) &&
        (typeof r.sym !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(r.sym) || NOT_SYMBOLS.has(r.sym))
      )
    },
  },
  {
    id: 'E',
    label: '加粗行号 **L####**（无符号名，设计上只记不查）',
    match(r) {
      return r.form === 'E' && /\*\*L\d{3,5}\*\*/.test(r.raw)
    },
  },
  {
    id: 'I?',
    label: '裸数字表判为「非行号」（预算 / bytes 表）',
    match(r) {
      return r.form === 'I?' && (/bytes|预算|patch\.yml/i.test(r.raw) || r.claimed > MAX_SOURCE_LINES)
    },
  },
]
const skipClassCounts = new Map()
const unclassifiedSkips = []
for (const r of results) {
  if (!r.skip) continue
  const cls = SKIP_CLASS_DEFS.find((c) => c.match(r))
  if (cls === undefined) {
    unclassifiedSkips.push(r)
    continue
  }
  skipClassCounts.set(cls.id, (skipClassCounts.get(cls.id) ?? 0) + 1)
}
console.log('  跳过自省（E3）：每条跳过必须归进已知模式，未知形态 → 红：')
for (const c of SKIP_CLASS_DEFS) {
  console.log(`    ${c.id}（${c.label}）：${skipClassCounts.get(c.id) ?? 0}`)
}
console.log(`    未知形态：${unclassifiedSkips.length}`)
if (unclassifiedSkips.length > 0) {
  fail++
  console.log('  ❌ 下面这些跳过归不进任何已知模式 —— 新跳过形态必须先登记归因再放行：')
  for (const u of unclassifiedSkips) {
    console.log(`     地图 L${u.mapLine} [形态${u.form}] ${u.raw.slice(0, 90)}`)
  }
}

// 形态 J 的盲区护栏
const formJCount = results.filter((r) => r.form === 'J').length
console.log(
  `  §3.3 锚点行：${formJCount} 条；**未带锚点的行：${formJUnanchoredLines.length}**（上限 ${FORM_J_MAX_UNANCHORED}）`,
)
if (formJUnanchoredLines.length > 0) {
  console.log('  ⚠️ 下面这些行会让它们静默落进「跳过」，等于没有校验：')
  for (const u of formJUnanchoredLines) console.log(`     地图 L${u.mapLine}: ${u.text.slice(0, 90)}`)
  console.log('     修法：按「L####  类型:锚点  中文描述」补锚点（类型见 §3.3 上方的约定表）')
}
console.log('')

if (failures.length > 0) {
  console.log(`❌ 对不上 ${failures.length} 处：\n`)
  for (const f of failures) {
    if (f.form === 'J') {
      console.log(`  地图 L${f.mapLine} [形态J ${f.kind}] \`${f.anchor}\` 声称 L${f.claimed} —— ${f.note}`)
    } else {
      console.log(`  地图 L${f.mapLine} [形态${f.form}] \`${f.sym}\` 声称 L${f.claimed} → 实际 L${f.actual.line}（${f.actual.file}.mjs/js）`)
    }
    console.log(`     原文: ${f.raw.slice(0, 100)}`)
  }
  console.log('')
}

console.log(`${failures.length === 0 ? '✅' : '❌'} 结果：PASS=${pass} FAIL=${fail} 跳过=${skipped} 无法核对=${unknown}`)
// 路由条数不一致也算失败 —— 否则「表里少列一条」永远不会被发现
const routeMismatch = mapRouteCount !== ROUTE_DECLS.length
if (routeMismatch) console.log('❌ 路由条数与源码不一致')

// 盲区护栏：§3.3 里未带锚点的行数超标也算失败 —— 否则「下次有人写回老格式」没人发现
const formJBlind = formJUnanchoredLines.length > FORM_J_MAX_UNANCHORED
if (formJBlind) {
  console.log(`❌ §3.3 未带锚点的行 ${formJUnanchoredLines.length} 条，超过上限 ${FORM_J_MAX_UNANCHORED}`)
}

process.exit(fail === 0 && !routeMismatch && !formJBlind ? 0 : 1)
