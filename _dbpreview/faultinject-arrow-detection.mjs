/**
 * 故障注入：确认 `selfcheck-arrow-detection.mjs` 的断言真的会变红。
 *
 * ## 为什么必须有这个文件
 *
 * `selfcheck-arrow-detection` 自己是**在临时目录里造变异**的脚本。
 * 它有可能坏成这个样子而全绿：
 *   - 复制源码时漏文件 → 脚本自己在假目录里跑不通，却把「跑不通」当成通过
 *   - 判据写成恒真（比如把 `status !== 0` 写成 `status !== 0 || true`）
 *   - 注入样本根本没写进假目录（比如文件名写错），于是它测的是一个**没注入的基线**
 *
 * 这三种都不会报错，只会让 PASS=17 很好看。**所以要让检测器自己被检测。**
 *
 * ## 做法：改 `verify-functions.mjs` 自己
 *
 * 这里是**唯一**需要改真实文件的地方，因为被注入的对象就是检测器本体：
 *
 *   真实 `_dbpreview/verify-functions.mjs`  →  改坏  →  跑 selfcheck  →  必须红
 *
 * 每次注入都是：
 *   ① 改真实文件 → ② 跑 selfcheck → ③ 断言 selfcheck exit≠0 → ④ 还原
 * 结束时按 **sha256 逐字节**核对还原结果，不一致直接判失败。
 *
 * ⚠️ 与所有 `faultinject-*` 一样：**跑的时候不要并行改代码**。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const VERIFY = path.join(HERE, 'verify-functions.mjs')
const SELFCHECK = path.join(HERE, 'selfcheck-arrow-detection.mjs')
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

const original = fs.readFileSync(VERIFY, 'utf8')
const originalHash = sha(original)

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(name)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

/**
 * 注入一处变异，跑 selfcheck，断言它变红，然后还原。
 *
 * @param {string} label        变异名
 * @param {string} from         锚点（必须**唯一**出现，否则说明锚点坏了）
 * @param {string} to           替换成什么
 * @param {{expectRed?: boolean}} [opts] 默认期望红；`expectRed:false` 用于自证「变异确实没意义」
 */
function trial(label, from, to, opts = {}) {
  const expectRed = opts.expectRed !== false
  const n = original.split(from).length - 1
  if (n !== 1) {
    // 锚点失配必须让本脚本失败，不能默默跳过
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处`)
    return
  }
  try {
    fs.writeFileSync(VERIFY, original.replace(from, to), 'utf8')
    const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 180000 })
    const ran = r.status !== null
    const red = ran && r.status !== 0
    check(
      `${label} → 期望${expectRed ? '红' : '绿'}，实际 exit=${r.status}`,
      ran && red === expectRed,
      ran ? '' : '子进程没跑起来（不是测试失败，是环境问题）',
    )
  } finally {
    fs.writeFileSync(VERIFY, original, 'utf8')
  }
}

console.log('=== 改造箭头函数检测器，selfcheck-arrow-detection 必须变红 ===\n')

// ── ① 把形态② 的识别整段拿掉 —— 回到 2026-11-29 之前 ──
// 期望：注入的死代码认不出 → 判据 2「注入死代码后 exit≠0」失败
trial(
  '去掉形态②（单参数无括号）识别',
  '    const bare = line.match(/^\\s*const\\s+([a-z_$][\\w$]*)\\s*=\\s*(?:async\\s+)?[A-Za-z_$][\\w$]*\\s*=>/)\n    if (bare) { found.push(bare[1]); continue }',
  '',
)

// ── ② 形态③ 只打 WARN，不让脚本变红（回到「CI 里等于没测」）──
// 期望：判据 3「参数跨行 → exit≠0」失败
trial(
  '形态③ 的 unable 不再计入失败判定',
  'const okAll = fail === 0 && missing === 0 && deadNew === 0 && unableScopes.length === 0',
  'const okAll = fail === 0 && missing === 0 && deadNew === 0',
)

// ── ③ 把形态① 收紧的正则放回去（不要求同行 `) =>`）──
// 期望：判据 3 失败 —— 参数跨行会被当成「发现了」，不再进 unable 清单
trial(
  '形态① 正则退回「不要求同行 `) =>`」',
  '      if (/\\)\\s*=>/.test(line)) found.push(paren[1])',
  '      if (true) found.push(paren[1])',
)

// ── ④ 让「无人调用」永不成立（恒绿检测器）──
// 期望：判据 2 的两个正向断言失败
trial(
  '死代码判据恒假（refs === 0 永不成立）',
  '  if (refs === 0) {',
  '  if (refs === -99999) {',
)

// ── ⑤ 反向守卫自证：把判据 2b 的调用点接到一个**不存在的**名字上 ──
//
// 这一条验证的是「2b 真的在测调用点」：如果 selfcheck 里的 2b 写得有问题
// （比如根本没把 TAIL_CALL 拼进去），这处变异不会让它红。
// 我们改 selfcheck 自己来实现 —— 见下方 trial_selfcheck。
console.log('\n=== 反向守卫：改 selfcheck 自己，确认它能发现自己的漏洞 ===\n')

{
  const SC = fs.readFileSync(SELFCHECK, 'utf8')
  const scHash = sha(SC)
  // 把「接回调用点」那次的 TAIL_CALL 去掉 —— 等于让它变成又一份死代码，
  // 此时「必须回绿」应当失败。若它仍然通过，说明那条断言是假的。
  const from = "const TAIL_CALL = '\\nzzArrowProbeUsed(1)\\n'"
  const n = SC.split(from).length - 1
  if (n !== 1) {
    check('selfcheck 的 TAIL_CALL 锚点唯一', false, `匹配 ${n} 处`)
  } else {
    try {
      fs.writeFileSync(SELFCHECK, SC.replace(from, "const TAIL_CALL = '\\n'"), 'utf8')
      const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 180000 })
      check(
        `去掉调用点后 selfcheck 必须红 → 实际 exit=${r.status}`,
        r.status !== null && r.status !== 0,
        r.status === null ? '子进程没跑起来' : '',
      )
    } finally {
      fs.writeFileSync(SELFCHECK, SC, 'utf8')
    }
    check('selfcheck 已逐字节还原', sha(fs.readFileSync(SELFCHECK, 'utf8')) === scHash)
  }
}

// ── 还原核对 ──
const afterHash = sha(fs.readFileSync(VERIFY, 'utf8'))
check(
  'verify-functions.mjs 已逐字节还原',
  afterHash === originalHash,
  `期望 ${originalHash.slice(0, 12)} 实际 ${afterHash.slice(0, 12)}`,
)

// ── 还原之后再跑一次：必须回到绿 ──
{
  const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 180000 })
  check(
    `还原后 selfcheck 回绿 → 实际 exit=${r.status}`,
    r.status === 0,
    r.status === null ? '子进程没跑起来' : '',
  )
}

console.log(`\n结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
