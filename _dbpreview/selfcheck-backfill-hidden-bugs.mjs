/**
 * 回归测试：补记链的**隐性缺陷**（2026-11-20 排查出的五处）。
 *
 * 上一对脚本（`selfcheck-backfill-base-url` / `-accounting`）守的是
 * 「根地址怎么拿」与「记账污不污染」。本脚本守的是另外五处 ——
 * 它们共同的特征是：**没有症状**。
 *
 * | # | 缺陷 | 表现 |
 * |---|---|---|
 * | ① | `logRouteHits` 在 `turn-stopping` 里被提前删 → `backfill-check` 恒读 0 | 漏记判据少一半，已写过的轮次会被重复补 |
 * | ② | POST 无超时 → `backfillBusy` 永不释放 | 整个补记永久停摆，后续只有 enqueued 没有 done/failed |
 * | ③ | `backfillDone` 只增不减 + `retryable` 恒 false | 失败一次即永久放弃 |
 * | ④ | `retryable` 写了 5 处、读了 0 处 | 恒假分支（AGENTS.md 明令禁止） |
 * | ⑤ | `task.scope` 算了不用，只传 cwd | cwd 为 null 时静默写进 `desktop` |
 * | ⑥ | 「可重试」失败只放 key，任务早已 shift 出队 → 永久丢失（2026-12-14 B1） | turn/end 每个 `${sid}:${turn}` 只来一次，注释承诺的「隔一轮再来」从未存在 |
 *
 * 2026-12-14 B1 新增第 ⑧ 段（源码级 + 行为级）与第 ⑨ 段（变异注入，
 * **系统临时目录拷贝**，不碰仓库文件）。行为级把补记机制整段抽出来、
 * 用假 ctx / 假 fetch / 假 timer / 假时钟跑真场景（重入队 → 延迟再泵 →
 * 上限 → gave-up），不是抄一份逻辑。
 *
 * ## 断言的写法约束
 *
 * 全部是**源码结构断言**（关键顺序 / 关键字段是否被读），
 * 但每一条都配了「改坏了会红」的证明（第 ⑥ 段故障注入在外部跑，
 * 这里第 ⑦ 段放可自证的结构断言）。
 *
 * ⚠️ 一律 `stripComments()` 之后再断言 —— 本文件里大量注释引用了
 *    `logRouteHits.delete(sessionKey)` 这类**已经删掉的旧写法**做说明，
 *    不剥注释就会命中自己的说明（2026-11-20 在这个坑里栽过三次）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runCaptured } from './lib-spawn-capture.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const INDEX = path.join(ROOT, 'dsh-fatfishdream-memory', 'index.js')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`❌ ${name}  ← ${detail}`)
  }
}

const SRC = fs.readFileSync(INDEX, 'utf8')

/** 剥掉块注释与行注释，只留代码。 */
function stripComments(text) {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, '')
  return noBlock
    .split('\n')
    .map((l) => {
      const i = l.indexOf('//')
      return i >= 0 ? l.slice(0, i) : l
    })
    .join('\n')
}

const CODE = stripComments(SRC)

/** 取某个 diag/函数调用点所在的「区段」，用于判断先后顺序。 */
function indexOfCode(needle) {
  return CODE.indexOf(needle)
}

// ============================================================
console.log('=== ① logRouteHits 的清理必须在 turn/end，不能在 turn-stopping ===\n')

{
  // 关键：两个 `session/event` 回调里，哪个包含 delete
  const turnStoppingAt = indexOfCode("safeOn('agent/turn-stopping'")
  // ⚠️ 锚点必须用**代码**，不能用 `// ---- 接线：turn/end 触发 ----` 那行注释 ——
  //    剥注释后它是 -1（这条自己就踩了一次：第一版取到 -1，
  //    导致「turn/end 段」实际是空串，断言假红）。
  const backfillAt = indexOfCode('const routeHits = logRouteHits.get(sid)')

  check('能找到 turn-stopping 监听器', turnStoppingAt > 0, String(turnStoppingAt))
  check('能找到 turn/end 补记段（锚点是代码不是注释）', backfillAt > 0, String(backfillAt))

  if (turnStoppingAt > 0 && backfillAt > 0) {
    const stoppingSeg = CODE.slice(turnStoppingAt, backfillAt)
    const backfillSeg = CODE.slice(backfillAt)

    // ★ 核心断言：turn-stopping 段里**不许**有 logRouteHits.delete
    check('turn-stopping 段里没有 logRouteHits.delete（否则 turn/end 恒读 0）',
      !stoppingSeg.includes('logRouteHits.delete'),
      '有它 = ① 回归到修复前，实测 17/17 次 routeHits 恒为 0')

    // ★ 核心断言：turn/end 段里**必须**有它
    check('turn/end 段里有 logRouteHits.delete（清理不能丢，否则计数长住）',
      backfillSeg.includes('logRouteHits.delete'),
      '缺它 = Map 无限增长且下一轮读到上一轮计数')

    // ★ 顺序断言：delete 必须在「读 routeHits」之后
    const readAt = backfillSeg.indexOf('const routeHits = logRouteHits.get(sid)')
    const delAt = backfillSeg.indexOf('logRouteHits.delete(sid)')
    check('turn/end 里能读到 routeHits 取值', readAt >= 0, String(readAt))
    check('turn/end 里能读到 logRouteHits.delete', delAt >= 0, String(delAt))
    if (readAt >= 0 && delAt >= 0) {
      check('先读后清（read 在 delete 之前）', readAt < delAt,
        `read=${readAt} delete=${delAt}`)

      // ★ 清理必须在所有 return 之前 —— 也就是在第一个 `if (wroteCount` 之前
      //   A06：补记判定只看写入凭据 wroteCount，不再把 routeHits 当「写了」的凭据
      const firstReturnAt = backfillSeg.indexOf('if (wroteCount > 0)')
      check('清理早于「本轮写了」那个 return', delAt < firstReturnAt,
        `delete=${delAt} return=${firstReturnAt}（晚于它 → 写过的那轮把计数留给下一轮）`)
    }
  }
}

// ============================================================
console.log('\n=== ② POST 必须有超时，且 busy 必须无条件放开 ===\n')

{
  // ★ 核心断言：fetch 必须带 signal
  const fetchAt = indexOfCode('await fetch(`${base}/api/dsh-memory/log`')
  check('能找到 POST 的 fetch 调用', fetchAt > 0, String(fetchAt))
  if (fetchAt > 0) {
    const seg = CODE.slice(fetchAt, fetchAt + 500)
    check('POST fetch 带 signal（AbortSignal.timeout）',
      /signal:\s*AbortSignal\.timeout\(/.test(seg),
      '没有它 → fetch 可能永不返回，backfillBusy 永久卡死（已复现：queue=24 全卡）')
  }

  // 超时常量必须存在且是有限数
  const m = CODE.match(/const BACKFILL_POST_TIMEOUT_MS = (\d+)/)
  check('存在 BACKFILL_POST_TIMEOUT_MS 常量', m !== null)
  if (m) {
    const ms = Number(m[1])
    check('POST 超时是合理正整数（1s ~ 60s）', ms >= 1000 && ms <= 60000, `${ms}ms`)
  }

  // ★ 核心断言：pump 的 finally 里必须放开 busy
  const pumpAt = indexOfCode('const pumpBackfill = async () =>')
  check('能找到 pumpBackfill', pumpAt > 0, String(pumpAt))
  if (pumpAt > 0) {
    const seg = CODE.slice(pumpAt, pumpAt + 2600)
    check('pumpBackfill 的 finally 里放开了 backfillBusy',
      /finally\s*\{[\s\S]{0,300}?backfillBusy = false/.test(seg),
      '缺它 = 一次挂住就永久停摆')
  }
}

// ============================================================
console.log('\n=== ③ 失败必须可重试，且 backfillDone 有边界 ===\n')

{
  // ★ backfillDone 必须能 delete
  check('存在 releaseBackfillKey（把 key 放出来重试）',
    CODE.includes('const releaseBackfillKey ='), '缺它 = 失败一次永久放弃')

  // 它必须真的调用了 backfillDone.delete
  const relAt = indexOfCode('const releaseBackfillKey = ')
  if (relAt > 0) {
    const seg = CODE.slice(relAt, relAt + 300)
    check('releaseBackfillKey 真的 delete', /backfillDone\.delete\(/.test(seg), seg.slice(0, 120))
  }

  // pump 的失败分支必须调用它
  const pumpAt = indexOfCode('const pumpBackfill = async () =>')
  const pumpBoundary = indexOfCode('const enqueueBackfill =')
  if (pumpAt > 0) {
    // ⚠️ 窗口必须收敛到**函数体**（到下一个顶层函数为止），不能用固定的 2600。
    //    实测 `pumpBackfill` 段只有 964 字符，2600 会把 `enqueueBackfill` 里
    //    那处 `releaseBackfillKey(dropped.key)` 也算进来 → 计数变 3 处、基线假红。
    const pumpEnd = pumpBoundary > pumpAt ? pumpBoundary : pumpAt + 1200
    const seg = CODE.slice(pumpAt, pumpEnd)
    // ⚠️ 这里曾经写成「段里出现 releaseBackfillKey( 就算过」，结果是**弱断言**：
    //    `releaseBackfillKey` 在 catch 分支里还有一处，删掉「失败分支」那处后
    //    断言仍然绿（2026-11-20 故障注入实测：注入 ③ 仍绿）。
    //    现在必须**指名**那处：`if (!outcome.ok && outcome.retryable === true)` 之后
    //    紧跟一次调用 —— 少一处都红。
    check('pumpBackfill 在「可重试失败」时释放 key',
      /if \(!outcome\.ok && outcome\.retryable === true\) \{\s*\n\s*releaseBackfillKey\(/.test(seg),
      '缺它 = 可重试的失败仍然永久放弃（③ 未修）')
    check('pumpBackfill 在异常路径也释放 key',
      /catch[\s\S]{0,400}?releaseBackfillKey\(/.test(seg),
      '缺它 = 抛出来的错误永久放弃')
    // 两处必须都在（只留一处是弱修复）
    const calls = (seg.match(/releaseBackfillKey\(/g) ?? []).length
    check('pumpBackfill 里释放调用有 2 处（失败分支 + 异常分支）',
      calls === 2, `实际 ${calls} 处`)
  }

  // ★ 容量上限
  const lm = CODE.match(/const BACKFILL_DONE_LIMIT = (\d+)/)
  check('存在 BACKFILL_DONE_LIMIT', lm !== null, '缺它 = Set 只增不减')
  if (lm) {
    const n = Number(lm[1])
    check('BACKFILL_DONE_LIMIT 是合理正整数', n >= 10 && n <= 100000, String(n))
  }
  check('enqueueBackfill 里有修剪调用', CODE.includes('trimBackfillDone()'), '')

  // 被队列挤掉的也必须释放（否则队列一满最旧那条永久放弃）
  const enqAt = indexOfCode('const enqueueBackfill =')
  if (enqAt > 0) {
    const seg = CODE.slice(enqAt, enqAt + 1200)
    check('队列溢出时释放被挤掉的 key',
      /releaseBackfillKey\(dropped\.key\)/.test(seg),
      '缺它 = 队列一满，最旧那条永久放弃')
  }
}

// ============================================================
console.log('\n=== ④ retryable 必须真的被读（不许是恒假字段）===\n')

{
  const written = (CODE.match(/retryable:\s*(true|false|transient)/g) ?? []).length
  const read = (CODE.match(/\.retryable\b/g) ?? []).length
  // 注意：`read` 会统计到 `outcome.retryable` 这类读取
  const compare = (CODE.match(/outcome\.retryable\s*===\s*true/g) ?? []).length

  check('retryable 有写入', written > 0, `写入 ${written} 处`)
  check('retryable 真的被读取（不再是恒假字段）',
    read > 0, `读取 ${read} 处 —— 为 0 说明写死的字段没人用`)
  check('pump 用严格 === true 判定（不是真值判断）',
    compare > 0,
    '写成 `if (outcome.retryable)` 会让字符串 "false" 也通过')

  // ★ 5xx / 429 必须可重试，4xx 必须不可重试
  check('5xx 与 429 被判为可重试',
    /res\.status\s*>=\s*500\s*\|\|\s*res\.status\s*===\s*429/.test(CODE),
    '缺它 = 服务端短暂故障被当成永久失败')
  check('异常路径 retryable 为 true',
    /catch[\s\S]{0,400}?retryable:\s*true/.test(CODE.slice(indexOfCode('const runBackfillTask ='))),
    '缺它 = 网络抖一下升级成永久丢')
}

// ============================================================
console.log('\n=== ⑤ POST 必须显式传 scope，不依赖 cwd 反推 ===\n')

{
  const fetchAt = indexOfCode('await fetch(`${base}/api/dsh-memory/log`')
  if (fetchAt > 0) {
    const seg = CODE.slice(fetchAt, fetchAt + 1400)
    // ★ 核心断言：body 里必须有 scope 字段
    check('POST body 里显式传了 scope',
      /scope:\s*typeof task\.scope/.test(seg),
      '缺它 = cwd 为 null 时 /log 回落到 process.cwd()，静默写进 desktop（已实测）')

    // 并且仍然保留 cwd（作为兜底，不能只传 scope 把 cwd 丢了）
    check('POST body 里仍然带 cwd（兜底不改）', /cwd:\s*task\.cwd/.test(seg), '')
  }

  // 反向：/log 侧必须「有 scope 就优先用它」
  const scopeAt = indexOfCode("let scope = typeof body.scope === 'string'")
  check('/log 支持显式 scope', scopeAt > 0, '缺它 = 传了也没用')
  if (scopeAt > 0) {
    const seg = CODE.slice(scopeAt, scopeAt + 600)
    check('/log 在有 scope 时跳过 cwd 分支',
      /if \(scope === ''\)/.test(seg),
      '缺它 = 即使传了 scope 仍会被 cwd 覆盖')
  }
}

// ============================================================
console.log('\n=== ⑥ 自证：剥注释函数本身必须可靠 ===\n')

{
  // 本文件所有断言都建立在 stripComments 之上。它坏了，
  // 上面的断言会**一起**给出错误结论 —— 所以必须自证。
  const sample = [
    '/**',
    ' * 旧写法 logRouteHits.delete(sessionKey)',
    ' */',
    'const a = 1 // 注释里的 logRouteHits.delete',
    'const b = 2',
  ].join('\n')
  const out = stripComments(sample)
  check('自证：块注释被剥掉', !out.includes('旧写法'), out.replace(/\s+/g, ' ').slice(0, 60))
  check('自证：行注释被剥掉', !out.includes('注释里的'), out.replace(/\s+/g, ' ').slice(0, 60))
  check('自证：真实代码保留', out.includes('const a = 1') && out.includes('const b = 2'), '')
  check('自证：剥完后不含任何 logRouteHits.delete',
    !out.includes('logRouteHits.delete'), out)

  // ★ 关键自证：本文件的 ① 段断言「turn-stopping 段里没有 logRouteHits.delete」，
  //   而源码注释里**确实**有这句话（用来解释为什么挪走）。
  //   若不剥注释，那条断言会假红 —— 下面这条证明剥注释**确实起作用了**：
  check('自证：原文（不剥）含 logRouteHits.delete 的说明性引用',
    SRC.includes('logRouteHits.delete'), '源码注释里应有对旧写法的说明')
  const strippedCount = (CODE.match(/logRouteHits\.delete/g) ?? []).length
  const rawCount = (SRC.match(/logRouteHits\.delete/g) ?? []).length
  check('自证：剥注释后引用数严格少于原文（证明剥离有效）',
    strippedCount < rawCount,
    `剥后 ${strippedCount} 处 < 原文 ${rawCount} 处`)
  // 剥完后应当只剩 1 处真实调用
  check('剥注释后 logRouteHits.delete 只剩 1 处真实调用',
    strippedCount === 1, `实际 ${strippedCount} 处`)
}

// ============================================================
console.log('\n=== ⑦ 反向守卫：旧行为不许被「修过头」 ===\n')

{
  // 修 ① 时最容易修过头：把「本轮写了」那条分支整个删掉。
  // A06：判据收紧为只看 wroteCount（单一记账入口的结果），但「本轮写了就跳过」语义不变。
  check('「本轮写了就跳过」这个判断还在（只看 wroteCount）',
    CODE.includes('if (wroteCount > 0)') && !CODE.includes('if (wroteCount > 0 || routeHits > 0)'),
    '缺它 = 每轮都会补记，包括已经写过的；若仍带 || routeHits > 0 = 尝试次数冒充写入凭据')

  // 修 ② 时最容易修过头：把 busy 判断删掉 → 并发跑多条抢配额。
  const pumpAt = indexOfCode('const pumpBackfill = async () =>')
  if (pumpAt > 0) {
    const seg = CODE.slice(pumpAt, pumpAt + 300)
    check('并发上限 1 的守卫还在（if (backfillBusy) return）',
      /if \(backfillBusy\) return/.test(seg),
      '缺它 = 补记与用户对话抢模型配额')
  }

  // 修 ③ 时最容易修过头：成功之后也释放 key → 同一轮会被重复补。
  const pumpSeg = pumpAt > 0 ? CODE.slice(pumpAt, pumpAt + 2600) : ''
  if (pumpSeg !== '') {
    // 释放必须挂在「失败」条件下，不能无条件调用
    check('成功路径不释放 key（否则同轮会被重复补）',
      /if \(!outcome\.ok && outcome\.retryable === true\)/.test(pumpSeg),
      '无条件释放 = 同一轮反复补，直到队列被自己挤爆')
  }

  // 修 ⑤ 时最容易修过头：只传 scope，把 cwd 丢了。
  check('cwd 仍在 body 里（兜底不能丢）',
    /cwd:\s*task\.cwd/.test(CODE), '')
}

// ============================================================
console.log('\n=== ⑧ B1（2026-12-14）：可重试失败必须真的重试 —— 源码级 + 行为级 ===\n')

/**
 * B1 断言套件：对给定的一份 index.js 源码文本跑全部 B1 断言。
 *
 *   · 真实源码（⑧ 段）→ 逐条计入全局 pass/fail，必须全绿；
 *   · 变异副本（⑨ 段，系统临时目录）→ 必须 ≥1 红，否则断言恒真、注入无效。
 *
 * 断言代码只有这一份 —— 「变异体下它会红」才是 ⑧ 段的证明（A2 同款结构）。
 * 行为级把补记机制整段（BACKFILL_TIMEOUT_MS … enqueueBackfill）从源码里
 * 抽出来执行，用假 ctx / 假 fetch / 假 timer / 假时钟跑真场景 —— 不是抄一份逻辑。
 */
async function runB1Suite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })
  const CODE_B1 = stripComments(sourceText)

  // ---------- 源码级 ----------
  const mMax = CODE_B1.match(/const BACKFILL_RETRY_MAX = (\d+)/)
  eq('源码级：存在 const BACKFILL_RETRY_MAX（重试上限）', mMax !== null,
    '缺它 = 可重试失败无限循环 / 队列无限增长')
  if (mMax) eq('源码级：BACKFILL_RETRY_MAX = 2（用户确认的方案）', Number(mMax[1]) === 2, `实际 ${mMax[1]}`)
  const mDelay = CODE_B1.match(/const BACKFILL_RETRY_DELAY_MS = (\d+)/)
  eq('源码级：存在 const BACKFILL_RETRY_DELAY_MS（重试间隔）', mDelay !== null, '')
  if (mDelay) eq('源码级：BACKFILL_RETRY_DELAY_MS = 60000（用户确认的方案）', Number(mDelay[1]) === 60000, `实际 ${mDelay[1]}`)
  const doneLimitAt = CODE_B1.indexOf('const BACKFILL_DONE_LIMIT =')
  const retryMaxAt = CODE_B1.indexOf('const BACKFILL_RETRY_MAX =')
  const pumpDefAt = CODE_B1.indexOf('const pumpBackfill = async () =>')
  eq('源码级：重试常量定义在补记常量簇（DONE_LIMIT 之后、pump 之前）',
    doneLimitAt > 0 && retryMaxAt > doneLimitAt && pumpDefAt > retryMaxAt,
    `DONE_LIMIT@${doneLimitAt} RETRY_MAX@${retryMaxAt} pump@${pumpDefAt}`)

  eq('源码级：scheduleBackfillRetry 定义恰好 1 处',
    (CODE_B1.match(/const scheduleBackfillRetry =/g) ?? []).length === 1,
    `实际 ${(CODE_B1.match(/const scheduleBackfillRetry =/g) ?? []).length} 处`)
  const callCount = (CODE_B1.match(/scheduleBackfillRetry\(/g) ?? []).length
  eq('源码级：pump 的两个失败分支（outcome / catch）都接上了重试，恰 2 处调用',
    callCount === 2, `实际 ${callCount} 处 —— 少一处 = 那条路径的任务仍然永久丢失`)
  eq('源码级：重入队调用带 attempts 递增（enqueueBackfill({ ...task, attempts）',
    (CODE_B1.match(/enqueueBackfill\(\{ \.\.\.task, attempts/g) ?? []).length === 1, '')
  eq('源码级：attempts 递增表达式恰 1 处',
    (CODE_B1.match(/const attempts = \(task\.attempts \?\? 0\) \+ 1/g) ?? []).length === 1, '')
  eq('源码级：上限判据 (task.attempts ?? 0) < BACKFILL_RETRY_MAX 恰 1 处',
    (CODE_B1.match(/\(task\.attempts \?\? 0\) < BACKFILL_RETRY_MAX/g) ?? []).length === 1, '')
  eq("源码级：backfill-retry diag 恰 1 处且带 key/attempts/delay",
    (CODE_B1.match(/diag\('backfill-retry', \{ key: task\.key, attempts, delay: BACKFILL_RETRY_DELAY_MS \}\)/g) ?? []).length === 1, '')
  eq("源码级：backfill-gave-up diag 恰 1 处且带 key/attempts",
    (CODE_B1.match(/diag\('backfill-gave-up', \{ key: task\.key, attempts: task\.attempts \?\? 0 \}\)/g) ?? []).length === 1, '')
  eq('源码级：延迟再泵的 kick 恰 1 处（setTimeout(pumpBackfill, BACKFILL_RETRY_DELAY_MS)）',
    (CODE_B1.match(/const kick = setTimeout\(pumpBackfill, BACKFILL_RETRY_DELAY_MS\)/g) ?? []).length === 1, '')
  eq('源码级：kick 带 .unref?.()（对齐现有 kick 写法，不阻塞进程退出）',
    /const kick = setTimeout\(pumpBackfill, BACKFILL_RETRY_DELAY_MS\)\s*\n\s*kick\.unref\?\.\(\)/.test(CODE_B1), '')

  // 释放与重入队的顺序（反了会被 enqueueBackfill 的幂等检查拦住）
  eq('源码级：outcome 分支先 release 再 schedule（顺序不能反）',
    CODE_B1.includes('releaseBackfillKey(task.key)\n        scheduleBackfillRetry(task)'), '')
  eq('源码级：catch 分支先 release 再 schedule（顺序不能反）',
    CODE_B1.includes('releaseBackfillKey(task.key)\n      scheduleBackfillRetry(task)'), '')

  // notBefore 闸门：没有它，队尾 kick（setTimeout(pumpBackfill, 0)）会在重入队后
  // 几毫秒内把任务再泵出来，「延迟再泵」完全落空 —— 三次尝试挤在一起。
  const gateAt = CODE_B1.indexOf("if (typeof head?.notBefore === 'number' && head.notBefore > Date.now()) return")
  eq('源码级：pump 入口的 notBefore 闸门恰 1 处',
    (CODE_B1.match(/typeof head\?\.notBefore === 'number' && head\.notBefore > Date\.now\(\)\) return/g) ?? []).length === 1, '')
  const busyTrueAt = CODE_B1.indexOf('backfillBusy = true')
  eq('源码级：闸门在 backfillBusy = true 之前（未到点直接 return，不占并发位）',
    gateAt > 0 && busyTrueAt > gateAt, `gate@${gateAt} busy@${busyTrueAt}`)

  // helper 内部结构：重试与 gave-up 必须互斥，gave-up 分支不许再入队
  const helperAt = CODE_B1.indexOf('const scheduleBackfillRetry =')
  if (helperAt > 0 && pumpDefAt > helperAt) {
    const helperSeg = CODE_B1.slice(helperAt, pumpDefAt)
    const retryDiagAt = helperSeg.indexOf("diag('backfill-retry'")
    const gaveUpDiagAt = helperSeg.indexOf("diag('backfill-gave-up'")
    eq('源码级：helper 是 if（重试）/ else（gave-up）互斥结构',
      retryDiagAt > 0 && gaveUpDiagAt > retryDiagAt && helperSeg.slice(retryDiagAt, gaveUpDiagAt).includes('} else {'), '')
    eq('源码级：gave-up 分支不重入队（helper 段内 enqueueBackfill 恰 1 处）',
      (helperSeg.match(/enqueueBackfill\(/g) ?? []).length === 1, '')
  } else {
    eq('源码级：helper 段可切片（定义在 pump 之前）', false, `helper@${helperAt} pump@${pumpDefAt}`)
  }

  // ---------- 行为级 ----------
  const START_ANCHOR = 'const BACKFILL_TIMEOUT_MS = 30000'
  const ENQ_ANCHOR = 'const enqueueBackfill = (task) => {'
  const startAt = sourceText.indexOf(START_ANCHOR)
  const enqAt = sourceText.indexOf(ENQ_ANCHOR)
  if (startAt < 0 || enqAt < 0) throw new Error(`B1 抽取失败：start@${startAt} enq@${enqAt}`)
  // enqueueBackfill 函数体内没有注释，括号配对可靠
  let depth = 0
  let enqEnd = -1
  for (let i = enqAt + ENQ_ANCHOR.length - 1; i < sourceText.length; i++) {
    if (sourceText[i] === '{') depth++
    else if (sourceText[i] === '}') { depth--; if (depth === 0) { enqEnd = i; break } }
  }
  if (enqEnd < 0) throw new Error('B1 抽取失败：enqueueBackfill 括号没配对')
  const region = sourceText.slice(startAt, enqEnd + 1)
  eq('行为级前提：抽取区间 ≥2000 字符（切片非空，防断言退化成恒真）', region.length >= 2000, String(region.length))
  const scopeFnMatch = sourceText.match(/export function validateLogScopeName\(scope\) \{[\s\S]*?\n\}/)
  eq('行为级前提：从源码抽到 validateLogScopeName 纯函数', scopeFnMatch !== null, '')
  const validateLogScopeName = new Function(
    `return (${scopeFnMatch ? scopeFnMatch[0].replace(/^export\s+/, '') : '() => false'})`,
  )()
  // C26：runBackfillTask 现在带内部 nonce 请求头，夹具注入真正的头名与测试 nonce。
  const headerMatch = sourceText.match(/const BACKFILL_AUTH_HEADER = '([^']+)'/)
  const BACKFILL_AUTH_HEADER = headerMatch ? headerMatch[1] : 'x-dsh-memory-backfill'
  const BACKFILL_NONCE = 'b1-test-nonce'
  for (const must of ['BACKFILL_RETRY_MAX', 'BACKFILL_RETRY_DELAY_MS', 'scheduleBackfillRetry', 'pumpBackfill', 'enqueueBackfill', 'releaseBackfillKey', 'runBackfillTask']) {
    eq(`行为级前提：抽取区间含 ${must}`, region.includes(must), '')
  }

  const factory = new Function('diag', 'ctx', 'fetch', 'setTimeout', 'clearTimeout', 'Date', 'validateLogScopeName',
    'BACKFILL_AUTH_HEADER', 'BACKFILL_NONCE',
    '"use strict";\n' + region +
    '\nreturn { BACKFILL_RETRY_MAX, BACKFILL_RETRY_DELAY_MS, backfillQueue, backfillDone, isBusy: () => backfillBusy, enqueueBackfill, pumpBackfill, releaseBackfillKey, scheduleBackfillRetry }')

  function makeHarness({ clock = 1000000, streamError = false, throwInCtx = false, fetchImpl = null } = {}) {
    const state = { clock, runCount: 0 }
    const diags = []
    const timers = []
    const diag = (name, payload) => diags.push([name, payload ?? null])
    const setTimeout = (fn, ms) => { const t = { fn, ms: Number(ms) || 0 }; timers.push(t); return t }
    const clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1) }
    const ctx = throwInCtx
      ? { get: () => { throw new Error('ctx exploded') } }
      : {
          get(key) {
            if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake' }) }
            if (key === 'llm') {
              const stream = streamError
                ? async function* () { yield { type: 'error', reason: { kind: 'error' } } }
                : async function* () {
                    yield { type: 'text-delta', text: 'B1 行为级假正文' }
                    yield { type: 'finish', reason: { kind: 'stop' } }
                  }
              return { prepareCall: async () => ({ config: { provider: 'fake', model: 'fake' }, stream }) }
            }
            if (key === 'webApp') return { getAdvertisedUrl: () => 'http://127.0.0.1:9/' }
            return undefined
          },
        }
    const fetch = async () => {
      state.runCount++
      if (fetchImpl) return fetchImpl(state)
      const e = new Error('The operation was aborted due to timeout')
      e.name = 'TimeoutError'
      throw e
    }
    const fakeDate = { now: () => state.clock }
    return { state, diags, diag, timers, ctx, fetch, setTimeout, clearTimeout, fakeDate }
  }

  const flush = async () => { await new Promise((resolve) => setImmediate(resolve)) }
  const makeTask = (h, key) => ({
    key,
    sessionId: key.split(':')[0],
    turn: Number(key.split(':')[1]),
    scope: 'b1-test',
    cwd: null,
    topic: '开发日志',
    userText: 'B1 行为级：用户那句',
    assistantText: 'B1 行为级：回复那句',
    enqueuedAt: h.state.clock,
  })
  const pumpKicks = (h, m) => h.timers.filter((t) => t.fn === m.pumpBackfill)
  const delayedKicks = (h, m) => pumpKicks(h, m).filter((t) => t.ms === m.BACKFILL_RETRY_DELAY_MS)
  function fireTimers(h, list) {
    for (const t of list) {
      const i = h.timers.indexOf(t)
      if (i >= 0) h.timers.splice(i, 1)
      void t.fn()
    }
  }
  /** 把假时钟推到最早未到点的 notBefore（模拟延迟真正流逝），再触发才不会被闸门挡住 */
  function advanceToDue(h, m) {
    let due = h.state.clock
    for (const t of m.backfillQueue) {
      if (typeof t?.notBefore === 'number' && t.notBefore > due) due = t.notBefore
    }
    h.state.clock = due
    return due
  }

  // S1：POST 超时（retryable）→ 重入队 → 延迟再泵 → 两次后 gave-up
  {
    const h = makeHarness()
    const m = factory(h.diag, h.ctx, h.fetch, h.setTimeout, h.clearTimeout, h.fakeDate, validateLogScopeName, BACKFILL_AUTH_HEADER, BACKFILL_NONCE)
    eq('S1：新任务入队成功（幂等检查不拦新 key）', m.enqueueBackfill(makeTask(h, 'sessA:5')) === true, '')
    await m.pumpBackfill()
    await flush()
    const retry1 = h.diags.find((d) => d[0] === 'backfill-retry')
    eq('S1：可重试失败 → backfill-retry 留痕（修复前只有 backfill-failed，任务已丢）',
      retry1 !== undefined, JSON.stringify(h.diags.map((d) => d[0])))
    eq('S1：backfill-retry 带 attempts=1', retry1?.[1]?.attempts === 1, JSON.stringify(retry1?.[1] ?? null))
    eq('S1：backfill-retry 带 delay=60000', retry1?.[1]?.delay === m.BACKFILL_RETRY_DELAY_MS, JSON.stringify(retry1?.[1] ?? null))
    eq('S1：任务回到队列（修复前这里已经永久丢失）', m.backfillQueue.length === 1, String(m.backfillQueue.length))
    eq('S1：队列里的任务 attempts=1', m.backfillQueue[0]?.attempts === 1, JSON.stringify(m.backfillQueue[0] ?? null))
    eq('S1：队列里的任务带 notBefore（延迟再泵的依据）',
      typeof m.backfillQueue[0]?.notBefore === 'number', JSON.stringify(m.backfillQueue[0]?.notBefore ?? null))
    eq('S1：延迟 kick 已安排（setTimeout 60000）', delayedKicks(h, m).length === 1, String(delayedKicks(h, m).length))
    eq('S1：key 被 enqueueBackfill 收回（backfillDone 防重复）', m.backfillDone.has('sessA:5'), '')
    eq('S1：busy 已在 finally 放开', m.isBusy() === false, '')
    const runs0 = h.state.runCount
    const retries0 = h.diags.filter((d) => d[0] === 'backfill-retry').length
    fireTimers(h, pumpKicks(h, m).filter((t) => t.ms === 0))
    await m.pumpBackfill()
    await flush()
    eq('S1：未到点提前泵 = 空手而回（不消耗尝试次数）',
      h.state.runCount === runs0 && m.backfillQueue.length === 1,
      `runCount=${h.state.runCount} queue=${m.backfillQueue.length}`)
    eq('S1：提前泵不产生新的 backfill-retry',
      h.diags.filter((d) => d[0] === 'backfill-retry').length === retries0, '')
    advanceToDue(h, m)
    fireTimers(h, delayedKicks(h, m))
    await flush()
    eq('S1：到点后真的再泵了一次（runCount=2）', h.state.runCount === 2, String(h.state.runCount))
    const retry2 = h.diags.filter((d) => d[0] === 'backfill-retry')[1]
    eq('S1：第二次失败 → attempts=2 再次入队',
      retry2?.[1]?.attempts === 2 && m.backfillQueue.length === 1 && m.backfillQueue[0]?.attempts === 2,
      `retry2=${JSON.stringify(retry2?.[1] ?? null)} queue=${m.backfillQueue.length}`)
    advanceToDue(h, m)
    fireTimers(h, delayedKicks(h, m))
    await flush()
    const gaveUp = h.diags.find((d) => d[0] === 'backfill-gave-up')
    eq('S1：超过上限 → backfill-gave-up', gaveUp !== undefined, JSON.stringify(h.diags.map((d) => d[0])))
    eq('S1：gave-up 带 attempts=2', gaveUp?.[1]?.attempts === 2, JSON.stringify(gaveUp?.[1] ?? null))
    eq('S1：gave-up 后队列清空（不无限循环）', m.backfillQueue.length === 0, String(m.backfillQueue.length))
    eq('S1：总共只跑了 3 次（原任务 + 2 次重试）', h.state.runCount === 3, String(h.state.runCount))
    eq('S1：gave-up 后不再安排新的 60s kick', delayedKicks(h, m).length === 0, String(delayedKicks(h, m).length))
    advanceToDue(h, m)
    let guard = 0
    while (h.timers.length > 0 && guard++ < 12) { fireTimers(h, [...h.timers]); await flush() }
    eq('S1：剩余 timer 全部触发也不再跑（无埋伏重试循环）',
      h.state.runCount === 3 && m.backfillQueue.length === 0 && guard <= 12,
      `runCount=${h.state.runCount} rounds=${guard}`)
  }

  // S2：4xx 不可重试 → 不重入队、没有 retry/gave-up 痕迹（反向守卫：不许修过头）
  {
    const h = makeHarness({ fetchImpl: () => ({ ok: false, status: 400, text: async () => 'bad request' }) })
    const m = factory(h.diag, h.ctx, h.fetch, h.setTimeout, h.clearTimeout, h.fakeDate, validateLogScopeName, BACKFILL_AUTH_HEADER, BACKFILL_NONCE)
    m.enqueueBackfill(makeTask(h, 'sessB:7'))
    await m.pumpBackfill()
    await flush()
    eq('S2：400 不可重试 → 没有 backfill-retry', h.diags.some((d) => d[0] === 'backfill-retry') === false,
      JSON.stringify(h.diags.map((d) => d[0])))
    eq('S2：400 不可重试 → 没有 backfill-gave-up（它只属于重试耗尽）',
      h.diags.some((d) => d[0] === 'backfill-gave-up') === false, '')
    eq('S2：不重入队（队列空；4xx 重试一百次结果一样）', m.backfillQueue.length === 0, String(m.backfillQueue.length))
    eq('S2：key 留在 backfillDone（防同一轮重复补）', m.backfillDone.has('sessB:7'), '')
    eq('S2：没有安排任何 60s kick', delayedKicks(h, m).length === 0, String(delayedKicks(h, m).length))
  }

  // S3：stream failure（生成阶段 transient）→ 同样重试，且不消耗 POST
  {
    const h = makeHarness({ streamError: true })
    const m = factory(h.diag, h.ctx, h.fetch, h.setTimeout, h.clearTimeout, h.fakeDate, validateLogScopeName, BACKFILL_AUTH_HEADER, BACKFILL_NONCE)
    m.enqueueBackfill(makeTask(h, 'sessC:9'))
    await m.pumpBackfill()
    await flush()
    eq('S3：stream failure 判为可重试 → backfill-retry',
      h.diags.some((d) => d[0] === 'backfill-retry'), JSON.stringify(h.diags.map((d) => d[0])))
    eq('S3：生成失败不消耗 POST（runCount=0）', h.state.runCount === 0, String(h.state.runCount))
    advanceToDue(h, m)
    fireTimers(h, delayedKicks(h, m))
    await flush()
    advanceToDue(h, m)
    fireTimers(h, delayedKicks(h, m))
    await flush()
    eq('S3：重试耗尽 → backfill-gave-up（runCount 仍 0）',
      h.diags.some((d) => d[0] === 'backfill-gave-up') && h.state.runCount === 0,
      `diags=${JSON.stringify(h.diags.map((d) => d[0]))} runCount=${h.state.runCount}`)
    eq('S3：耗尽后队列清空', m.backfillQueue.length === 0, String(m.backfillQueue.length))
  }

  // S4：runBackfillTask 自身抛出（pump 的 catch 分支）→ 也要重试
  {
    const h = makeHarness({ throwInCtx: true })
    const m = factory(h.diag, h.ctx, h.fetch, h.setTimeout, h.clearTimeout, h.fakeDate, validateLogScopeName, BACKFILL_AUTH_HEADER, BACKFILL_NONCE)
    m.enqueueBackfill(makeTask(h, 'sessD:3'))
    await m.pumpBackfill()
    await flush()
    eq('S4：runBackfillTask 抛出 → backfill-threw 留痕',
      h.diags.some((d) => d[0] === 'backfill-threw'), JSON.stringify(h.diags.map((d) => d[0])))
    eq('S4：catch 分支也重入队（attempts=1，修复前同样永久丢失）',
      m.backfillQueue.length === 1 && m.backfillQueue[0]?.attempts === 1,
      `queue=${m.backfillQueue.length} head=${JSON.stringify(m.backfillQueue[0] ?? null)}`)
    eq('S4：catch 分支的 backfill-retry 带 delay',
      h.diags.some((d) => d[0] === 'backfill-retry' && d[1]?.delay === m.BACKFILL_RETRY_DELAY_MS), '')
    advanceToDue(h, m)
    fireTimers(h, delayedKicks(h, m))
    await flush()
    advanceToDue(h, m)
    fireTimers(h, delayedKicks(h, m))
    await flush()
    eq('S4：catch 分支重试耗尽 → backfill-gave-up',
      h.diags.some((d) => d[0] === 'backfill-gave-up'), JSON.stringify(h.diags.map((d) => d[0])))
    eq('S4：异常发生在生成之前，fetch 一次都没被调（runCount=0）',
      h.state.runCount === 0, String(h.state.runCount))
  }

  const srcN = results.filter((r) => r.name.startsWith('源码级')).length
  const behN = results.filter((r) => r.name.startsWith('行为级') || r.name.startsWith('S')).length
  console.log(`  B1 套件小结：${results.length} 条断言（源码级 ${srcN} + 行为级/前提 ${behN}），红 ${results.filter((r) => !r.ok).length} 条`)
  return results
}

// 真实源码：全绿才算过（任何一条红都会让本脚本 exit 1）
let b1Results = null
let b1Threw = null
try { b1Results = await runB1Suite(SRC) } catch (e) { b1Threw = e }
check('⑧ B1 套件在真实源码上完整跑完（无异常）', b1Threw === null && b1Results !== null,
  b1Threw ? String(b1Threw?.message ?? b1Threw) : '')
if (b1Results !== null) for (const r of b1Results) check(r.name, r.ok, r.detail)

// ============================================================
console.log('\n=== ⑨ B1 故障注入：系统临时目录拷贝，剥掉重入队必须红（不碰仓库文件） ===\n')

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'b1-backfill-retry-'))
try {
  const MUTANTS = [
    {
      label: 'M1 剥掉 outcome 分支的重入队（= 修复前：只放 key）',
      from: '        releaseBackfillKey(task.key)\n        scheduleBackfillRetry(task)',
      to: '        releaseBackfillKey(task.key)',
    },
    {
      label: 'M2 剥掉 catch 分支的重入队（= 修复前）',
      from: '      releaseBackfillKey(task.key)\n      scheduleBackfillRetry(task)',
      to: '      releaseBackfillKey(task.key)',
    },
    {
      label: 'M3 拆掉上限（BACKFILL_RETRY_MAX 2→999）',
      from: 'const BACKFILL_RETRY_MAX = 2',
      to: 'const BACKFILL_RETRY_MAX = 999',
    },
    {
      label: 'M4 拆掉 notBefore 闸门（延迟再泵被队尾 kick 绕过）',
      from: "    const head = backfillQueue[0]\n    if (typeof head?.notBefore === 'number' && head.notBefore > Date.now()) return",
      to: '    const head = backfillQueue[0]',
    },
    {
      label: 'M5 延迟 kick 变成立即 kick（BACKFILL_RETRY_DELAY_MS→0）',
      from: 'const kick = setTimeout(pumpBackfill, BACKFILL_RETRY_DELAY_MS)',
      to: 'const kick = setTimeout(pumpBackfill, 0)',
    },
  ]
  for (const mu of MUTANTS) {
    // 锚点不唯一 = 源码漂移，注入无效 —— 记失败并跳过，绝不硬注入
    const n = SRC.split(mu.from).length - 1
    check(`${mu.label}：变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
    if (n !== 1) continue
    const mutated = SRC.replace(mu.from, mu.to)
    check(`${mu.label}：变异真的改到了源码`, mutated !== SRC, '')
    // 按工单要求落盘到系统临时目录（本脚本从头到尾不写仓库里的 index.js）
    const tmpCopy = path.join(tmpRoot, `${mu.label.slice(0, 2)}.index.mutated.mjs`)
    fs.writeFileSync(tmpCopy, mutated, 'utf8')
    // 变异副本必须整体语法有效（.mjs 扩展名让 node --check 按 ESM 解析；
    // 锚点打坏结构 = 注入无效，必须红出来，不许静默）
    const chk = runCaptured(['--check', tmpCopy], { cwd: tmpRoot, timeout: 60000 })
    check(`${mu.label}：变异副本 node --check 通过`,
      chk.status === 0,
      chk.status === null ? 'node 没跑起来（status=null）' : `${chk.stdout}${chk.stderr}`.split('\n')[0].slice(0, 160))
    let mResults = null
    let mThrew = null
    try { mResults = await runB1Suite(mutated) } catch (e) { mThrew = e }
    if (mThrew !== null) {
      // 套件自己炸了 = 注入没验证成，不算「抓到了」（不许把没跑起来当成跑了并失败）
      check(`${mu.label}：套件在变异副本上执行异常（注入未验证）`, false, String(mThrew?.message ?? mThrew))
      continue
    }
    const red = mResults.filter((r) => !r.ok)
    console.log(`  ${mu.label.slice(0, 2)}：变异下 ${red.length}/${mResults.length} 条断言红 —— 例：${red.slice(0, 2).map((r) => r.name).join(' / ')}`)
    check(`${mu.label}：还原修复前行为后断言必须红 ≥1`,
      red.length >= 1,
      red.length === 0
        ? '(全绿 = 断言恒真，注入无效)'
        : red.slice(0, 4).map((r) => r.name).join('；') + (red.length > 4 ? ` 等 ${red.length} 条` : ''))
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

// ============================================================
console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
