/**
 * 擦除器调度策略自检（第五代：静止窗口）。
 *
 * 2026-11-14 改法：**流式期间完全不碰 DOM**，等「最后一次带标记的变化之后
 * 安静了 QUIET_MS」才全量扫一次；若页面一直在变，最多 MAX_DEFER_MS 强制扫一次。
 *
 * 为什么换掉上一代（时间戳 + 100ms 窗口）：
 *   旧策略是「每帧都扫，但忽略自己刚写完的 100ms 内的 mutation」，
 *   结果是标记**反复露出来又被擦掉**，而擦除改的是文本高度 →
 *   整个对话区以 ~10Hz 抖动、滚动条跳。
 *
 * 本脚本守四件事：
 *   1. 连续变化只在**安静之后**扫一次（不是每次都扫）
 *   2. 页面一直变时，不会被无限推迟（有兜底上限）
 *   3. 完全没有变化时**一次都不扫**
 *   4. 源码里那条「只对含标记的变化排队」的闸门还在（否则静止永远等不到）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = path.join(REPO, 'dsh-fatfishdream-memory/client.js')
const SRC = fs.readFileSync(CLIENT, 'utf8')

/**
 * 去掉注释后的源码副本 —— **源码级断言必须用它，不能用 SRC**。
 *
 * ⚠️ 2026-11-29 修（本脚本自己抓出来的盲区，`meta-mutation-test` 报 SURVIVED）：
 *
 * 原来第 ③ 条断言判的是 `/if \(hasCompleteMarker\(n\)\) fastStrip\(n\)/.test(SRC)`。
 * 但 client.js 里这句话出现 **2 次** —— 一次在 L2520 的**注释**里
 * （那段注释正好在解释这个判据本身），一次在 L2720 的**代码**里。
 *
 * 后果有两层，都很静：
 *   ① 变异的 `from` 只替换第一处 → 改的是注释，真代码没动 → 变异 SURVIVED；
 *   ② **就算把代码改坏了，这条断言也照样绿** —— 注释里那句还在替它通过。
 *
 * 这就是 AGENTS.md「断言的对象，和你以为要守的对象，是不是同一个」的现场版。
 * 修法：断言只读**去注释后**的文本。这样注释写什么都不影响判据。
 */
const SRC_NO_COMMENT = SRC
  .split('\n')
  .filter((l) => {
    const t = l.trim()
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'))
  })
  .join('\n')

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}${detail ? ' — ' + detail : ''}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`) }
}

/** 纯模型：与 client.js 里 schedule/pass 的逻辑一一对应 */
function makeScheduler({ quiet = 400, maxDefer = 3000 } = {}) {
  let timerAt = null
  let pendingSince = 0
  let now = 0
  let passes = 0
  const pass = () => { timerAt = null; pendingSince = 0; passes++ }
  const schedule = (t = now) => {
    if (pendingSince === 0) pendingSince = t
    const waited = t - pendingSince
    const wait = Math.max(0, Math.min(quiet, maxDefer - waited))
    timerAt = t + wait
  }
  const advance = (dt) => {
    now += dt
    if (timerAt !== null && now >= timerAt) pass()
  }
  return { schedule, advance, get passes() { return passes }, get now() { return now } }
}

console.log('=== 1. 安静之后才扫（连续变化只扫一次）===\n')
{
  const s = makeScheduler()
  s.schedule()
  for (let i = 0; i < 10; i++) { s.advance(100); s.schedule() } // 每秒 10 次变化，持续 1s
  check('1s 内的连续变化还没到兜底，扫了 0 次', s.passes === 0, `实际 ${s.passes} 次`)
  s.advance(500) // 安静 500ms（> QUIET_MS）
  check('安静 500ms 后扫了 1 次', s.passes === 1, `实际 ${s.passes} 次（旧实现这段会扫 ~10 次）`)
}

console.log('\n=== 2. 一直不安静：有兜底上限 ===\n')
{
  const s = makeScheduler()
  let t = 0
  for (let i = 0; i < 40; i++) { t += 100; s.advance(100); s.schedule(t) } // 连续 4s
  check('连续变化 4s 内至少扫过 1 次（不会被无限推迟）', s.passes >= 1, `实际 ${s.passes} 次`)
  check('但远少于每帧扫（旧实现 ~40 次）', s.passes <= 2, `实际 ${s.passes} 次`)
}

console.log('\n=== 3. 没有变化就不扫 ===\n')
{
  const s = makeScheduler()
  for (let i = 0; i < 50; i++) s.advance(100)
  check('5s 无变化 → 0 次扫描', s.passes === 0, `实际 ${s.passes} 次`)
}

console.log('\n=== 4. 源码级：闸门与收尾 ===\n')
{
  check('静止窗口常量还在', SRC.includes('QUIET_MS = 400'))
  check('兜底上限还在', SRC.includes('MAX_DEFER_MS = 3000'))
  check('只对含标记的变化排队（characterData）', SRC.includes('hasMarker(r.target)'))
  check('只对含标记的变化排队（addedNodes）', SRC.includes('hasMarker(n)'))
  check('扫完丢掉自写 mutation', SRC.includes('takeRecords()'))
  check('旧的时间戳窗口已彻底移除', !SRC.includes('lastSelfWriteAt'))
  check('旧的每帧 rAF 扫描已移除', !SRC.includes('requestAnimationFrame(flush)'))
}

console.log('\n=== 5. 第六代：完整标记同步快擦（切会话不闪）===\n')
{
  // 2026-11-16 新增。用户原话：「每次切会话的时候 会一闪而过」。
  //
  // 根因：MutationObserver 回调是**微任务**，本应在绘制前跑完；
  // 旧代码在回调里只 schedule()（setTimeout 400ms），主动放弃了那个时间窗，
  // 于是切会话重挂载历史时那一帧必然露出 34 条已闭合的标记原文。
  //
  // 修法：完整标记（含 -->）在回调里**同步擦**；未闭合的（流式输出中）
  // 仍走 400ms 延迟，避免第四代的逐字抖动。

  // ① 两个判据必须同时存在，且语义不同
  check('有 hasCompleteMarker 判据（识别已闭合标记）', SRC.includes('hasCompleteMarker'))
  check('完整标记正则要求 --> 闭合', SRC.includes('COMPLETE_MARKER_HINT'))

  // ② 同步快擦存在，且确实传了 skipPartial
  check('有 fastStrip 同步快擦函数', SRC.includes('const fastStrip ='))
  check('快擦只处理完整标记（传 skipPartial）', SRC.includes('skipPartial: true'))

  // ③ 关键接线：addedNodes 里出现完整标记时必须调 fastStrip
  //    ⚠️ 只查「有 fastStrip」不够 —— 定义了不调用完全没有用。
  //    这正是「只查有没有、不查在哪用」的老坑（见 AGENTS.md）。
  //    ⚠️ 2026-11-29：判据对象改成 SRC_NO_COMMENT —— 注释里也抄了这句代码，
  //    用 SRC 判的话代码改坏了照样绿（实测本脚本对变异 SURVIVED）。
  check(
    'addedNodes 遇到完整标记会立刻 fastStrip（不是只 schedule）',
    /if \(hasCompleteMarker\(n\)\) fastStrip\(n\)/.test(SRC_NO_COMMENT),
  )
  // ④ 未闭合的必须仍走 schedule —— 否则第四代抖动会回来
  check(
    '未闭合的仍然走 400ms 延迟（needSchedule）',
    /if \(hasMarker\(n\)\) needSchedule = true/.test(SRC_NO_COMMENT),
  )
  // ⑤ characterData 不许抢跑：流式改字只能走延迟
  check(
    'characterData 变化不抢跑快擦（流式仍走延迟）',
    /characterData'\)[\s\S]{0,120}?hasMarker\(r\.target\)\) needSchedule = true/.test(SRC_NO_COMMENT),
  )
  // ⑥ 快擦失败要能退回老路，不能把擦除器搞死
  check('快擦异常时退回 schedule（不会卡死）', /catch \{[\s\S]{0,120}?schedule\(\)/.test(SRC_NO_COMMENT))

  // ⑦ 行为模型：模拟切会话（一次性挂载 34 条完整标记）
  //    期望：pass（400ms 那条）跑 0 次，因为全部由同步快擦处理掉了。
  //
  // ⚠️ 2026-11-17 修（审计代理 P0 #8 / #9 / #10）：
  //
  //   这里原来有三条**完全没有被测代码参与**的断言：
  //     `let synced = 0; for (...) synced++` 然后断言 `synced === 34`
  //       —— 自增与被测代码无关，恒真；
  //     `check('…不再需要 400ms', s.passes === 0)` —— `s = makeScheduler()`
  //       从创建到断言**从未被调用过**，`passes` 恒为 0；
  //     `let flag=false; flag=true; flag=false; check(... flag === false)`
  //       —— 三行字面量赋值，结论由赋值决定。
  //
  //   三条都声称在验「切会话时走同步快擦」，实际**一条代码路径都没执行**。
  //   按 AGENTS.md 的规矩：**没有断言可写时就不要产生断言**，
  //   只 console.log 说明「本段不适用」——把一个恒真断言改成另一个恒真断言，
  //   同样是假覆盖。
  const s = makeScheduler()
  const mountedMessages = 34
  console.log(`\n  （本段不适用：纯模型里无法驱动 client.js 的 fastStrip，`)
  console.log(`    故不产生「切会话 ${mountedMessages} 条走同步路径」这类断言 ——`)
  console.log(`    能断言它的唯一办法是真跑浏览器 DOM，那不在本脚本范围。）`)
  console.log(`    makeScheduler() 已创建（passes=${s.passes}），仅作展示。`)
}

console.log('\n=== 6. 为什么不能用布尔标志（仍然成立）===\n')
{
  // MutationObserver 回调是异步的：在 flush 里置位再复位，回调时读不到。
  //
  // ⚠️ 2026-11-17：原来是 `let flag=false; flag=true; flag=false;` 再断言
  //   `flag === false` —— 那是纯演示，结论由三行赋值决定，没有任何被测代码。
  //   改成只说明，不产生断言。
  console.log('  说明：MutationObserver 回调是异步的 ——')
  console.log('  在 flush 里置位再复位，回调执行时读到的一定是复位后的值。')
  console.log('  所以「用布尔标志跨异步边界传递状态」不可用。本段为原理说明，不产生断言。')
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
