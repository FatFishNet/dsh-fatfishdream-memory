/**
 * 故障注入：确认 `verify-anchor-pairs.mjs` 的形态 K **真的会红**。
 *
 * ## 为什么必须有这一份（而不是「它跑过了，63 通过」）
 *
 * 本项目记过一条判据：**「测试全绿」和「有测试守着」是两件事，
 * 而且报告里长得一样。** 一个永远返回 0 的校验器，输出也是「✅ 全部通过」。
 *
 * 这份脚本注入的是 **2026-12-12 实测出的 7 个真实错误** —— 不是编的。
 * 每一个都曾经在项目地图里存活过，而且当时 **5 个校验器全部 exit=0**。
 *
 * ## 7 个变异（每个单独注入、单独确认变红）
 *
 * | # | 注入 | 错在哪里 | 靠哪条判据抓到 |
 * |---|---|---|---|
 * | ① | `L2873–L4149` → `L2873–L4130` | 区间**上界**错（下界对） | 花括号配平 |
 * | ② | `MEM_MARKER_RE（L5186` → `L5167` | 符号对、行号错（指向注释行） | K5 解析 + 定义行核对 |
 * | ③ | `（L7038）` → `（L7019）` | 同上（两处一起换） | K1 解析 + 定义行核对 |
 * | ④ | 现读 `createDbStore(dbPath, config, log)`（L###）→ 真实行−3 | 符号对、行号错（指向 `*\/`） | K1 解析 + 定义行核对 |
 * | ⑤ | 现读 `logScope` 状态（L###）→ 真实行−6 | 符号与行号之间夹中文 | K2 解析 |
 * | ⑥ | 现读 `client.js` **L### / L### / L###** → 目标=现挑 3 个注释行 | 文件+多号并列 | K3 弱判据（注释行检查） |
 * | ⑦ | 现读 `db-store.mjs:####` → 目标=现挑 1 个注释行 | 冒号行号错（指向注释行） | K4 行号不许落在注释行/空行 |
 *
 * ## 两个「我自己踩过的坑」也固化在这里
 *
 * - **注入必须用 `split().join()`（= `replaceAll`）**，不能 `String.replace`。
 *   实测：`（L7038）` 在地图里出现 **2 次**，`replace` 只换第一处，
 *   于是「注入后校验器没红」被我误判成「校验器有漏」——
 *   **是我的测试方法错了，不是被测对象错了。**
 *   这正是本项目「变异体写错 ≠ 断言没测到」那条。
 * - **每个变异单独注入、单独跑**，不能一次性全注入。
 *   一次性全注入时，只要有一个被别的判据顺带抓到，就看不出「哪条判据真正有效」。
 *
 * 安全：篡改的是临时副本里的 `docs/项目地图.md`，真实仓库文件零改动
 * （统一走 `lib-faultinject-temp.mjs`）。
 */
import { createSandbox, watchRepo, sha } from './lib-faultinject-temp.mjs'

const MAP = 'docs/项目地图.md'
const VERIFIER = '_dbpreview/verify-anchor-pairs.mjs'
const CLIENT_SRC = 'dsh-fatfishdream-memory/client.js'
const DB_STORE_SRC = 'dsh-fatfishdream-memory/db-store.mjs'

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

/**
 * 从地图里**现读**一个`符号`（L####）形态的位置，用来生成变异。
 *
 * ## 为什么不再写死行号（2026-12-13 改）
 *
 * 原来这里把 `MEM_MARKER_RE`（L5237 这样的**具体行号**写死在脚本里。
 * 于是只要 `index.js` 多几行（本日新增 IL 提升逻辑，+48 行），地图行号整体
 * 搬家，这份**故障注入就自己失效**了 —— 但它失效的表现是
 * 「锚点已不存在 → 这条变异失效了」，看起来像脚本坏了，而不是被测对象有问题。
 *
 * 更糟的是：它会让 ⑨「未篡改时必须绿」这条跟着红，因为基线本身就红。
 * 于是一个**测试脆弱性**被误报成「校验器有漏 / 地图有错」。
 *
 * 判据：**变异脚本应该跟着文档走，而不是跟着快照走。**
 * 现读 → 任何行号漂移都自动适配，只有真正缺了那个符号才报错（这才是该报的）。
 *
 * @param {string} symbol 符号名（如 `MEM_MARKER_RE`）
 * @returns {string|null} 地图里出现的那段 `` `symbol`（L####） ``，没有就 null
 */
function findAnchor(symbol, mapText) {
  const re = new RegExp('`' + symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '`（L\\d+')
  const m = re.exec(mapText)
  return m ? m[0] : null
}

// ── E7-PURE-HELPERS-START ──
// ★ 2026-12-14（E7）：④⑤⑥⑦⑧ 现读化新增的**纯函数块**（整体写；只依赖入参，不闭包模块状态）。
//   「纯」是刻意的：临时目录的 resilience 实验按上下两个标记把这**整块**原样抽出去，
//   对「行号整体平移 +N 的假地图」跑 —— 抽出去还能命中，才证明现读逻辑不依赖本机路径。
//   ①②③ 的 findAnchor 是历史写法（闭包 original），保持不动。
//
//   与 verify-anchor-pairs 的约定：isComment 与那边保持**同一形状**，
//   「现挑的目标行」和「K3/K4 会判红的行」才不会各说各话。
const E7_IS_COMMENT = (t) => /^\s*(\/\/|\/\*|\*|<!--)/.test(t)

/** 转义正则元字符（本块共用） */
function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 现读 `` `符号`（L####） `` 全形态（含右括号）。④⑧ 用。
 * @returns {{text: string, line: number}|null} 找不到返回 null（调用方响亮失败）
 */
function findBracketAnchor(mapText, symbol) {
  const m = new RegExp('`' + escRe(symbol) + '`（L(\\d+)）').exec(mapText)
  return m === null ? null : { text: m[0], line: Number(m[1]) }
}

/**
 * 现读 K2 形态 `` `符号` 夹词（L####） ``——符号与行号之间夹中文短词。⑤ 用。
 * findAnchor 的紧贴正则抓不到这类（中间有中文），所以单独一个现读器。
 */
function findK2Anchor(mapText, symbol, infix) {
  const m = new RegExp('`' + escRe(symbol) + '`\\s*' + escRe(infix) + '\\s*（L(\\d+)）').exec(mapText)
  return m === null ? null : { text: m[0], line: Number(m[1]) }
}

/**
 * 现读 K3 形态 `` `文件` **L### / L### / L###** ``（文件在前 + 3 号并列）。⑥ 用。
 * 分隔符类与 verify-anchor-pairs 的 K3 正则一致（空白、斜杠、星号、逗号、顿号、「和」）。
 * @returns {{text: string, nums: number[]}|null} nums 恒 3 个，否则 null
 */
function findFileListAnchor(mapText, file) {
  const re = new RegExp('`' + escRe(file) + '`[\\s*]*((?:L\\d{3,5}[\\s/*,，、和]+){2}L\\d{3,5})\\*{0,2}')
  const m = re.exec(mapText)
  if (m === null) return null
  const nums = Array.from(m[1].matchAll(/L(\d{3,5})/g), (x) => Number(x[1]))
  return nums.length === 3 ? { text: m[0], nums } : null
}

/**
 * 现读 K4 冒号形态 `` `文件.mjs:####` ``（带反引号的单号）。⑦ 用。
 * 后面跟区间号的形态（`file:646-651`）不收——那种由区间判据管，不在这里变异。
 */
function findColonAnchor(mapText, file) {
  const m = new RegExp('`' + escRe(file) + ':(\\d{3,5})(?!\\s*[-–—])`').exec(mapText)
  return m === null ? null : { text: m[0], line: Number(m[1]) }
}

/**
 * 从源码文本里**现挑** count 个确定是注释行的行号（1-based、升序、互不相同），⑥⑦ 用。
 *
 * K3/K4 的语义是「行号不许落在注释行/空行」，所以变异目标**必须是注释行**才必然红。
 * 从 after 行起**向后环扫**（优先挑锚点附近的注释行，贴近真实行号漂移的形状），
 * 挑不够就绕回文件头继续。只挑 ≥L100：K3/K4 的正则要 3 位以上数字，
 * 挑了两位数行号校验器根本看不见，变异会静默空转。
 * 挑不出足够数量 → 抛错：响亮失败，不许静默放行。
 *
 * @param {string} sourceText 源文件全文
 * @param {number} count 要挑几个
 * @param {Set<number>} avoid 不要挑的行号（如锚点自身的行号）
 * @param {number} after 从哪一行起环扫（1-based）
 * @returns {number[]} 注释行行号数组
 */
function pickCommentLines(sourceText, count, avoid = new Set(), after = 1) {
  const lines = sourceText.split(/\r?\n/)
  if (lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  const hits = []
  for (let k = 0; hits.length < count && k < total; k++) {
    const n = ((after - 1 + k) % total) + 1
    if (n < 100 || avoid.has(n) || !E7_IS_COMMENT(lines[n - 1])) continue
    hits.push(n)
  }
  if (hits.length < count) {
    throw new Error(
      `pickCommentLines：现挑不出 ${count} 个注释行（只找到 ${hits.length}，要求 ≥L100）——` +
        '该文件的注释形态或行数变了，先核对与 verify-anchor-pairs 的 isComment 是否一致',
    )
  }
  // 断言（双重保险）：挑出的每一行确实满足注释判据，语义不许漂
  for (const n of hits) {
    if (!E7_IS_COMMENT(lines[n - 1])) {
      throw new Error(`pickCommentLines：内部错误——挑出的 L${n} 不是注释行，拒绝注入`)
    }
  }
  return hits
}

/**
 * 把 text 里按序出现的每个 L 号换成 targets，其余字符（分隔符、加粗号等）原样保留。⑥ 用。
 */
function swapLineNums(text, targets) {
  const parts = text.split(/(L\d{3,5})/)
  let ti = 0
  for (let i = 0; i < parts.length; i++) {
    if (ti < targets.length && /^L\d{3,5}$/.test(parts[i])) parts[i] = 'L' + targets[ti++]
  }
  if (ti < targets.length) {
    throw new Error(`swapLineNums：text 里只有 ${ti} 个 L 号，换不完 ${targets.length} 个目标`)
  }
  return parts.join('')
}
// ── E7-PURE-HELPERS-END ──

/** 跑副本里的校验器，返回 { status, out } */
function runVerifier(box) {
  const r = box.run(VERIFIER, 120000)
  return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
}

/**
 * 注入一个错误 → 跑校验器 → 还原副本。
 *
 * `occurrences` 是期望的出现次数（防止「锚点已经不存在了」被静默放过：
 * 那样注入等于没注入，而校验器当然不红 —— 会误判成「校验器有漏」）。
 */
function trial(box, label, from, to, expectOccurrences) {
  const original = box.read(MAP)
  const n = original.split(from).length - 1
  check(`${label}：锚点出现 ${expectOccurrences} 次（实际 ${n}）`, n === expectOccurrences,
    n === 0 ? '锚点已不存在 —— 这条变异失效了，请更新' : `实际 ${n} 次`)
  if (n !== expectOccurrences) return

  // ⚠️ 必须 replaceAll：`String.replace` 只换第一处（本脚本头注释记了这次踩坑）
  box.write(MAP, original.split(from).join(to))
  let r
  try {
    r = runVerifier(box)
  } finally {
    box.write(MAP, original)
  }
  check(`${label} → 期望红，实际 exit=${r.status}`, r.status !== null && r.status !== 0,
    r.status === null ? '校验器没跑起来' : '没抓到 ← 判据有漏')
}

console.log('=== 基线：没改任何东西时校验器必须是绿的 ===\n')

const watch = watchRepo()
const box = createSandbox('anchor-pairs')
try {
  const original = box.read(MAP)
  const origHash = sha(original)

  {
    const r = runVerifier(box)
    check('基线校验器通过（否则后面「变红」没有参照）', r.status === 0,
      r.out.trim().split('\n').slice(-3).join(' | '))
  }

  console.log('\n=== ① 区间上界错（下界对）—— 2026-12-12 实测错误 1/7 ===\n')
  // ★ 2026-12-13 改：同样改成现读，避免 index.js 行数一变就失效。
  //   原写法把 `L2873–L4149` 整串写死，重算后这个区间搬到了 L2921–L4197。
  {
    const m = /`createStore`（L(\d+)–L(\d+)/.exec(original)
    if (m === null) {
      check('能从地图现读到 `createStore`（L####–L####）区间', false, '地图里没有该区间')
    } else {
      const from = m[0].slice('`createStore`（'.length) // `L2921–L4197`
      const wrong = from.replace(/L(\d+)$/, (_, hi) => 'L' + (Number(hi) - 19))
      trial(box, `现读区间 ${from} → ${wrong}`, from, wrong, 1)
    }
  }

  console.log('\n=== ② 符号对、行号错（指向注释行）—— 实测错误 2/7 ===\n')
  // ★ 2026-12-13 改：**现读地图**，不再写死行号。
  // 原来这里是 `trial('MEM_MARKER_RE`（L5237 → L5167', 'MEM_MARKER_RE`（L5237', ...)`，
  // 行号 5237 是当时的快照。后来 index.js 新增 IL 提升逻辑（+48 行），
  // 地图重算后这串变成 L5285，于是「锚点出现 0 次 → 这条变异失效」。
  // 现在：从地图里现读真实锚点，把其中的数字改成另一个数字（必然错）。
  {
    const anchor = findAnchor('MEM_MARKER_RE', original)
    if (anchor === null) {
      check('能从地图现读到 `MEM_MARKER_RE`（L####）形态', false,
        '地图里没有这个符号的锚点 → 该补锚点，或符号已改名')
    } else {
      const m = /L(\d+)/.exec(anchor)
      const realLine = Number(m[1])
      const wrong = anchor.replace(/L\d+/, 'L' + (realLine - 70))
      trial(box, `现读锚点 ${anchor} → ${wrong}`, anchor, wrong, 1)
    }
  }

  console.log('\n=== ③ 裸数字形态（无符号名，靠 K1 解析）===\n')
  // ★ 2026-12-13 改：**现读地图**里一处真实存在的裸 `（L####）`。
  {
    const m = /（L\d+）/.exec(original)
    if (m === null) {
      check('能从地图现读到一处裸（L####）形态', false,
        '地图里已经没有裸数字了 —— 若确实全部锚定完，本条应删掉而不是保留空转')
    } else {
      const anchor = m[0]
      const wrong = anchor.replace(/L(\d+)/, (_, n) => 'L' + (Number(n) + 11))
      trial(box, `现读裸数字 ${anchor} → ${wrong}`, anchor, wrong, 1)
    }
  }

  console.log('\n=== ④ 符号对、行号错（指向 */）—— 实测错误 4/7 ===\n')
  // ★ 2026-12-14 改（E7）：**现读地图**，不再写死 L220。
  {
    const a = findBracketAnchor(original, 'createDbStore(dbPath, config, log)')
    if (a === null) {
      check('能从地图现读到 `createDbStore(dbPath, config, log)`（L####）', false,
        '地图里没有该锚点 → 该补锚点，或符号已改名')
    } else {
      const wrong = a.text.replace(/L\d+/, 'L' + (a.line - 3))
      trial(box, `现读锚点 ${a.text} → ${wrong}`, a.text, wrong, 1)
    }
  }

  console.log('\n=== ⑤ 符号与行号之间夹中文 —— 实测错误 5/7 ===\n')
  // ★ 2026-12-14 改（E7）：**现读地图**，不再写死 L832。
  {
    const a = findK2Anchor(original, 'logScope', '状态')
    if (a === null) {
      check('能从地图现读到 `logScope` 状态（L####）形态', false,
        '地图里没有该 K2 锚点 → 该补锚点，或引用已改写')
    } else {
      const wrong = a.text.replace(/L\d+/, 'L' + (a.line - 6))
      trial(box, `现读锚点 ${a.text} → ${wrong}`, a.text, wrong, 1)
    }
  }

  console.log('\n=== ⑥ 文件 + 多号并列 —— 实测错误 6/7 ===\n')
  // ★ 2026-12-14 改（E7）：两头都不再写死 —— 最疼的一条，一天里**两次**手工重定向
  {
    const a = findFileListAnchor(original, 'client.js')
    if (a === null) {
      check('能从地图现读到 `client.js` **L#### / L#### / L####** 三号并列', false,
        '地图里没有该 K3 锚点 → 该补锚点，或引用已改写')
    } else {
      let targets = null
      try {
        targets = pickCommentLines(box.read(CLIENT_SRC), 3, new Set(a.nums), a.nums[0])
      } catch (e) {
        check('能从 client.js 现挑 3 个注释行当变异目标', false, String((e && e.message) || e))
      }
      if (targets !== null) {
        const wrong = swapLineNums(a.text, targets)
        trial(box, `现读锚点 ${a.text} → ${wrong}（目标=现挑注释行 ${targets.join(' / ')}）`,
          a.text, wrong, 1)
      }
    }
  }

  console.log('\n=== ⑦ 冒号形态行号错（指向注释行）—— 实测错误 7/7 的后续 ===\n')
  // ★ 2026-12-14 改（E7）：锚点现读（findColonAnchor）+ 目标**现挑**
  {
    const a = findColonAnchor(original, 'db-store.mjs')
    if (a === null) {
      check('能从地图现读到 `db-store.mjs:####` 冒号形态', false,
        '地图里没有该 K4 锚点 → 该补锚点，或引用已改写')
    } else {
      let targets = null
      try {
        targets = pickCommentLines(box.read(DB_STORE_SRC), 1, new Set([a.line]), a.line)
      } catch (e) {
        check('能从 db-store.mjs 现挑 1 个注释行当变异目标', false, String((e && e.message) || e))
      }
      if (targets !== null) {
        const wrong = a.text.replace(/:\d+`$/, ':' + targets[0] + '`')
        trial(box, `现读锚点 ${a.text} → ${wrong}（目标=现挑注释行 L${targets[0]}）`,
          a.text, wrong, 1)
      }
    }
  }

  console.log('\n=== ⑧ 批次①新锚定的 3 处（§5 指向定义行）===\n')
  for (const sym of ['TS_ORDER', 'deleteScope', 'appendArchive']) {
    const a = findBracketAnchor(original, sym)
    if (a === null) {
      check(`能从地图现读到 \`${sym}\`（L####）`, false,
        '地图里没有该锚点 → 该补锚点，或符号已改名')
    } else {
      const wrong = a.text.replace(/L\d+/, 'L' + (a.line - 19))
      trial(box, `现读锚点 ${a.text} → ${wrong}`, a.text, wrong, 1)
    }
  }

  // ============================================================
  // 反向：合法写法不许被误报
  // ============================================================
  console.log('\n=== ⑨ 反向：把「正确值」再注入一遍，必须仍然绿 ===\n')
  {
    box.write(MAP, original)
    const r = runVerifier(box)
    check('⑨ 文件内容未变时校验器为绿（防「恒红」造成的假通过）', r.status === 0,
      r.out.trim().split('\n').slice(-2).join(' | '))
  }

  // ============================================================
  // 还原校验
  // ============================================================
  console.log('\n=== 还原校验（逐字节）===\n')
  check('项目地图.md 副本已逐字节还原', box.sha(MAP) === origHash)
} finally {
  box.cleanup()
}

const after = watch.check()
check('真实仓库文件零改动（哈希前后一致）', after.ok, after.diffs.join(' | '))

console.log('\n' + '─'.repeat(64))
console.log(`结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
