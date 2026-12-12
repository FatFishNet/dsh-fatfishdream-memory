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
 * | ④ | `（L220）` → `（L217）` | 符号对、行号错（指向 `*\/`） | K1 解析 + 定义行核对 |
 * | ⑤ | `状态（L801）` → `状态（L795）` | 符号与行号之间夹中文 | K2 解析 |
 * | ⑥ | `L3314 / L3319 / L3330` → `L2815…` | 文件+多号并列 | K3 弱判据（注释行检查） |
 * | ⑦ | `db-store.mjs:646-648` → `646-651` | 冒号区间上界错（停在注释上） | 区间止行不许是注释 |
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
 * ⚠️ 与其它 faultinject 一样：**跑的时候不要并行改代码**。
 * 本脚本临时改的是 `docs/项目地图.md`，跑完按 sha256 逐字节还原。
 *
 * 用法：node _dbpreview/faultinject-anchor-pairs.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const MAP = path.join(REPO, 'docs/项目地图.md')
const VERIFIER = path.join(HERE, 'verify-anchor-pairs.mjs')

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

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

const original = fs.readFileSync(MAP, 'utf8')
const origHash = sha(original)

/** 跑校验器，返回 { status, out } */
function runVerifier() {
  const r = runCaptured([VERIFIER], { cwd: REPO, timeout: 120000 })
  return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
}

/**
 * 注入一个错误 → 跑校验器 → 还原。
 *
 * `occurrences` 是期望的出现次数（防止「锚点已经不存在了」被静默放过：
 * 那样注入等于没注入，而校验器当然不红 —— 会误判成「校验器有漏」）。
 */
function trial(label, from, to, expectOccurrences) {
  try {
    const n = original.split(from).length - 1
    check(`${label}：锚点出现 ${expectOccurrences} 次（实际 ${n}）`, n === expectOccurrences,
      n === 0 ? '锚点已不存在 —— 这条变异失效了，请更新' : `实际 ${n} 次`)
    if (n !== expectOccurrences) return

    // ⚠️ 必须 replaceAll：`String.replace` 只换第一处（本脚本头注释记了这次踩坑）
    fs.writeFileSync(MAP, original.split(from).join(to), 'utf8')

    const r = runVerifier()
    check(`${label} → 期望红，实际 exit=${r.status}`, r.status !== null && r.status !== 0,
      r.status === null ? '校验器没跑起来' : '没抓到 ← 判据有漏')
  } finally {
    fs.writeFileSync(MAP, original, 'utf8')
  }
}

console.log('=== 基线：没改任何东西时校验器必须是绿的 ===\n')
{
  const r = runVerifier()
  check('基线校验器通过（否则后面「变红」没有参照）', r.status === 0,
    r.out.trim().split('\n').slice(-3).join(' | '))
}

console.log('\n=== ① 区间上界错（下界对）—— 2026-12-12 实测错误 1/7 ===\n')
trial('`createStore`（L2873–L4149）→ 4130', 'L2873–L4149', 'L2873–L4130', 1)

console.log('\n=== ② 符号对、行号错（指向注释行）—— 实测错误 2/7 ===\n')
// ⚠️ 2026-12-13 更新锚点：地图那行在批 2 重算时改成了带反引号的
//    `MEM_MARKER_RE`（L5237… 形态。原锚点串 `MEM_MARKER_RE（L5186` 已不存在。
//    变异目标不变（符号对、行号错），只是跟着文档一起搬家。
//    ⚠️ 再改 index.js 导致行号变化时，这里要跟着改 —— 否则本条会报「锚点已不存在」。
trial('MEM_MARKER_RE`（L5237 → L5167', 'MEM_MARKER_RE`（L5237', 'MEM_MARKER_RE`（L5167', 1)

console.log('\n=== ③ 同上；这个串现在只出现 1 次（原 2 次，批 2 重算后合并）===\n')
// ⚠️ 2026-12-13：原为 `（L7038）` 出现 2 次、用来测 replaceAll。
//    批 2 重算后已改为 `（L7103）`，且只剩 1 处。
//    这里如实降到 1 —— **不要为了保留 2 而伪造第二处**，那会让断言脱离文档现实。
trial('（L7103）→（L7019）', '（L7103）', '（L7019）', 1)

console.log('\n=== ④ 符号对、行号错（指向 */）—— 实测错误 4/7 ===\n')
trial('（L220）返回的对象 →（L217）', '（L220）返回的对象', '（L217）返回的对象', 1)

console.log('\n=== ⑤ 符号与行号之间夹中文 —— 实测错误 5/7 ===\n')
trial('状态（L801）→ 状态（L795）', '状态（L801）', '状态（L795）', 1)

console.log('\n=== ⑥ 文件 + 多号并列 —— 实测错误 6/7 ===\n')
trial('L3314 / L3319 / L3330 → L2815 / L2820 / L2831',
  'L3314 / L3319 / L3330', 'L2815 / L2820 / L2831', 1)

console.log('\n=== ⑦ 冒号区间上界错（停在注释上）—— 实测错误 7/7 ===\n')
trial('db-store.mjs:646-648 → 646-651', 'db-store.mjs:646-648', 'db-store.mjs:646-651', 1)

console.log('\n=== ⑧ 批次①新锚定的 3 处（§5 指向定义行）===\n')
// 2026-12-12 批次①迁移时，把 §5 里这 3 个裸数字改成了可校验锚点。
// 这里证明它们**真的被值校验**（不只是格式变好看了）：
// 把行号改错必须红。
trial('`TS_ORDER`（L218）→ L999', '`TS_ORDER`（L218）', '`TS_ORDER`（L999）', 1)
trial('`deleteScope`（L909）→ L999', '`deleteScope`（L909）', '`deleteScope`（L999）', 1)
trial('`appendArchive`（L2037）→ L999', '`appendArchive`（L2037）', '`appendArchive`（L999）', 1)

// ============================================================
// 反向：合法写法不许被误报
// ============================================================
console.log('\n=== ⑨ 反向：把「正确值」再注入一遍，必须仍然绿 ===\n')
{
  // 把 L4149 换成它自己 → 内容不变，校验器当然要绿。
  // 这条看着平凡，但它能抓到「校验器恒红」这种故障：
  // 若校验器因为别的原因总是 exit=1，上面 7 条会全部「通过」而毫无意义。
  fs.writeFileSync(MAP, original, 'utf8')
  const r = runVerifier()
  check('⑨ 文件内容未变时校验器为绿（防「恒红」造成的假通过）', r.status === 0,
    r.out.trim().split('\n').slice(-2).join(' | '))
}

// ============================================================
// 还原校验
// ============================================================
console.log('\n=== 还原校验（逐字节）===\n')
check('项目地图.md 已逐字节还原', sha(fs.readFileSync(MAP, 'utf8')) === origHash)

console.log('\n' + '─'.repeat(64))
console.log(`结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
