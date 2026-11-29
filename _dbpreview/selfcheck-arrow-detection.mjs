/**
 * 回归：`verify-functions` 的箭头函数检测（2026-11-29 补的第二个盲区）。
 *
 * ## 为什么需要这个脚本
 *
 * 2026-11-29 我给 `discoverFunctions` 补了两种箭头函数形态的识别：
 *
 *   ② 单参数无括号 `const x = a =>`      —— 老正则认不出
 *   ③ 参数跨行 `const x = (` 换行 `) =>` —— 改为**显式报出并变红**
 *
 * 补完之后我是**手工**造样本、手工跑、手工看 exit 码验的。
 * 按本项目判据，那叫「只活在日志里的一次手工实测」——**零覆盖**：
 * 明天谁把那条正则顺手删掉（或改回旧版），回归一句都不会说。
 *
 * 所以本脚本把那次手工验证钉死成断言。
 *
 * ## 为什么在临时目录里造变异（这是本脚本的关键设计）
 *
 * `verify-functions.mjs` 用**相对路径**读 4 个源文件：
 *     fs.readFileSync('dsh-fatfishdream-memory/index.js', 'utf8')
 * 所以只要把「4 个源文件 + 脚本」复制进一个空目录，就能在那里跑，
 * **一行真实源码都不用碰**。
 *
 * 对比现有 `faultinject-*.mjs` 的做法（改真实源码 → 跑 → 还原）：
 *
 * | | 改真实源码 | 本脚本（临时目录） |
 * |---|---|---|
 * | 中断后残留 | 可能留下 `.mutbak` 与被改坏的源码 | 无，临时目录整棵删 |
 * | 还原失败 | 静默部分写，要靠 sha256 兜 | 不存在这个问题 |
 * | 能并行跑吗 | **不能**（会打断别的测试） | 能 |
 *
 * **这不是口味问题**：`docs/踩坑清单.md` 记过「变异测试跑的时候不要并行改代码」
 * —— 那次 `job_kill` 后 `finally` 没跑完，留下把 `limiter` 改成 `= 1` 的源码，
 * 情绪降权被静默写坏而 `node --check` 照样通过。在临时目录里造变异从根上消除这个风险。
 *
 * ## 三条判据（缺一条就等于没测）
 *
 * | # | 判据 | 漏了它会发生什么 |
 * |---|---|---|
 * | 1 | 真实源码基线必须绿、且符号数 > 0 | 后面所有注入都建立在一个坏基线上 |
 * | 2 | 形态②注入 → **必须红**；接到调用点 → **必须回绿** | 只测「会红」的话，一个**恒红**的检测器也能通过 |
 * | 3 | 形态③注入 → 必须出现「无法判断」**且 exit≠0** | 只打 WARN 还 exit 0 = CI 里等于没测 |
 *
 * 判据 2 的「必须回绿」是**反向守卫**：
 * 如果检测器被写成「见到箭头函数就报死代码」，判据 2 前半段照样绿，
 * 而那个检测器会把整个项目报红。这正是 coverage-audit 技能说的
 * 「只有正向守卫时，一个 `!` 写反的代码能全绿通过」。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SRC_FILES = ['index.js', 'db-store.mjs', 'db-schema.mjs', 'client.js']
const SOURCE_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const VERIFY = path.join(HERE, 'verify-functions.mjs')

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
 * 建一个「假仓库」：结构必须与真实仓库一致 ——
 * 脚本读的是 `<cwd>/dsh-fatfishdream-memory/*.js`，少一层目录它就读不到。
 *
 * @param {Record<string,string>} [overrides] 文件名 → 内容（用于注入样本）
 * @returns {{ dir: string, run: () => {status:number|null, stdout:string}, cleanup: () => void }}
 */
function makeSandbox(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-arrow-'))
  const sub = path.join(dir, 'dsh-fatfishdream-memory')
  fs.mkdirSync(sub, { recursive: true })
  for (const f of SRC_FILES) {
    const key = f
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      fs.writeFileSync(path.join(sub, f), overrides[key], 'utf8')
    } else {
      fs.copyFileSync(path.join(SOURCE_DIR, f), path.join(sub, f))
    }
  }
  fs.copyFileSync(VERIFY, path.join(dir, 'verify-functions.mjs'))

  return {
    dir,
    run: () => {
      const r = runCaptured([path.join(dir, 'verify-functions.mjs')], { cwd: dir, timeout: 120000 })
      return { status: r.status, stdout: r.stdout ?? '' }
    },
    cleanup: () => {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 删不掉就留给系统 */ }
    },
  }
}

const realIndex = fs.readFileSync(path.join(SOURCE_DIR, 'index.js'), 'utf8')

// ── 注入样本：插到文件最开头（缩进 0），形状必须与真实写法一致 ──
//
// ⚠️ 名字带 `zz` 前缀是为了**绝不可能与真实符号撞名**，
//    也便于在断言里精确匹配输出行。
const INJECT_BARE_DEAD = 'const zzArrowProbeDead = x => x + 1\n\n'
const INJECT_MULTILINE = 'const zzArrowProbeMulti = (\n  a,\n  b,\n) => a + b\n\n'
// 接到调用点：定义在开头，引用在末尾 —— 这样它就不是死代码了
const INJECT_BARE_USED = 'const zzArrowProbeUsed = x => x + 1\n\n'
const TAIL_CALL = '\nzzArrowProbeUsed(1)\n'

console.log('=== 箭头函数检测回归（临时目录造变异，不碰真实源码）===\n')

// ────────────────────────────────────────────────────────────
// 判据 1：真实源码基线
// ────────────────────────────────────────────────────────────
console.log('① 基线：真实源码必须绿，且确实扫到了符号\n')
{
  const box = makeSandbox()
  try {
    const { status, stdout } = box.run()
    check('基线 exit=0', status === 0, `实际 exit=${status}`)
    // 从输出里抠出「（165 个符号已检查，无新增死代码）」
    const m = stdout.match(/（(\d+) 个符号已检查/)
    check('能读到符号数（说明真的扫了，不是空跑）', !!m, m ? '' : '输出里没有「N 个符号已检查」')
    check('符号数 > 0', !!m && Number(m[1]) > 0, m ? `实际 ${m[1]}` : '—')
    check('代码规模行存在（4 个文件都被读了）', /源码规模:.*index\.js=\d+/.test(stdout))
  } finally {
    box.cleanup()
  }
}

// ────────────────────────────────────────────────────────────
// 判据 2：形态②（单参数无括号）—— 死代码必须红，接回调用点必须绿
// ────────────────────────────────────────────────────────────
console.log('\n② 形态② `const x = a =>` —— 识别 + 反向守卫\n')
{
  // 2a：死代码 → 必须红
  const boxDead = makeSandbox({ 'index.js': INJECT_BARE_DEAD + realIndex })
  try {
    const { status, stdout } = boxDead.run()
    check('注入死代码后 exit≠0', status !== 0, `实际 exit=${status}`)
    check('输出指名了那个符号', /zzArrowProbeDead/.test(stdout), '没提到 zzArrowProbeDead')
    check('判定为「无人调用」', /zzArrowProbeDead.*无人调用/.test(stdout))
  } finally {
    boxDead.cleanup()
  }

  // 2b：同一形态，**接到调用点** → 必须回绿（反向守卫）
  //
  // 没有这一条，一个「见到 const 箭头就报死代码」的恒红检测器也能让 2a 通过。
  const boxUsed = makeSandbox({ 'index.js': INJECT_BARE_USED + realIndex + TAIL_CALL })
  try {
    const { status, stdout } = boxUsed.run()
    check('接回调用点后 exit=0（反向守卫）', status === 0, `实际 exit=${status}`)
    check('输出里不再提这个符号', !/zzArrowProbeUsed.*无人调用/.test(stdout))
  } finally {
    boxUsed.cleanup()
  }
}

// ────────────────────────────────────────────────────────────
// 判据 3：形态③（参数跨行）—— 必须显式报出，且必须算失败
// ────────────────────────────────────────────────────────────
console.log('\n③ 形态③ 参数跨行 —— 必须报出且变红（不能只 WARN）\n')
{
  const box = makeSandbox({ 'index.js': INJECT_MULTILINE + realIndex })
  try {
    const { status, stdout } = box.run()
    check('参数跨行 → exit≠0', status !== 0, `实际 exit=${status}`)
    check('输出里有「无法判断作用域」', /无法判断作用域/.test(stdout), '没报出来')
    check('指名了那个符号', /zzArrowProbeMulti/.test(stdout))
    check(
      '计入了汇总行（跳过的必须算失败）',
      /\d+ 处作用域无法判断/.test(stdout),
      '汇总行里没有这一项',
    )
  } finally {
    box.cleanup()
  }
}

// ────────────────────────────────────────────────────────────
// 判据 4：清理 —— 临时目录不许残留
// ────────────────────────────────────────────────────────────
console.log('\n④ 临时目录不残留\n')
{
  const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-arrow-')).length
  const box = makeSandbox()
  const during = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-arrow-')).length
  box.cleanup()
  const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-arrow-')).length
  check('建出了临时目录', during === before + 1, `前 ${before} 中 ${during}`)
  check('清理后回到原数量', after === before, `后 ${after}，期望 ${before}`)
}

// ────────────────────────────────────────────────────────────
// 判据 5：真实源码**必须没被碰过**
//
// 本脚本的设计前提是「一行真实源码都不动」。若哪天有人为了省事改成
// 直接改真实源码，这条断言会立刻抓到。
// ────────────────────────────────────────────────────────────
console.log('\n⑤ 真实源码零改动\n')
{
  const now = fs.readFileSync(path.join(SOURCE_DIR, 'index.js'), 'utf8')
  check('index.js 与本脚本启动时读到的内容一致', now === realIndex)
  const leftovers = fs.readdirSync(SOURCE_DIR).filter((n) => n.endsWith('.mutbak'))
  check('源码目录没有 .mutbak 残留', leftovers.length === 0, leftovers.join(', '))
}

console.log(`\n结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
