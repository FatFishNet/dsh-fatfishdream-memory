/**
 * 回归测试：**补记写入不许污染主会话的轮次记账**（2026-11-20）。
 *
 * ## 它守的缺陷（当前无任何其他脚本覆盖）
 *
 * 补记从「子代理」重写成「`prepareCall` 直连」之后，POST 到 `/log` 的
 * `sessionId` 变成了**主会话的 sid**。若照常记账，会串两处：
 *
 *   ① `turnActivity[sid].wroteLog = true`
 *      → 下一轮 `turn-stopping` 读到 `wroteThisTurn === true`
 *      → `writeFailStreak` 被清零，**真实漏记被静默抹掉**；
 *   ② `turnLogWrites[sid]` 在补记落库那一刻 +1
 *      → 若这发生在**下一轮进行中**（补记本身要 2~30 秒），
 *        下一轮 `turn/end` 的 `backfill-check` 读到 `wroteCount = 1`
 *      → 判成「这轮写了」→ **真实漏记不再入队**。
 *
 * 合起来就是：**补记越成功，越会把下一轮的漏记判据毒掉**。
 * 而这一切没有任何症状 —— 日志干净、界面正常、health 全绿，
 * 只是那段记忆**不存在**。硬约束 15 把它归为**数据丢失**。
 *
 * ## D07 / C26 之后的契约
 *
 * 补记身份**不再信任请求体 `backfill: true`**（可被任意调用方伪造）。
 * 只有本插件进程 `runBackfillTask` 发出的请求带进程内随机 nonce 请求头，
 * `/log` 用 `isInternalBackfillRequest(req, BACKFILL_NONCE)` 验证。
 * 请求体写 `backfill: true` 的普通调用必须照常记账。
 *
 * ## 为什么两个方向都必须测
 *
 * 只测「补记不记账」会漏掉**反向错误**：如果拦截条件写成了恒真
 * （比如漏了 `!`、或者旧的不安全判定 `body.backfill === true` 还在），
 * 那么**所有**正常写入都不再记账 → 每一轮都被判成「没写」→
 * 补记会对**每一轮**都触发，既烧模型配额又把计数彻底废掉。
 *
 * ## 断言怎么做到「能失败」
 *
 * 从源码抽出 `/log` 路由的记账段与 apply 内的 `recordTurnLogWrite` 单一入口，
 * 喂假 Map / 假 req / 假 body 执行，不抄一份逻辑进测试。
 * 自带第 ④ 段自证：改坏守卫/退回请求体自证，第 ①/③ 段必须变红。
 */
import fs from 'node:fs'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'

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

/** 剥掉注释，只留代码（判据要求：断言「某段代码不在了」时必须先剥注释）。 */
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

/** 把注释、字符串、正则逐字符替换成空格（保持下标对齐），供括号配对用。 */
function maskCode(src) {
  let out = ''
  let i = 0
  let state = 'code'
  let quote = ''
  let inClass = false
  let lastCodeChar = ''
  const blank = (ch) => (ch === '\n' ? '\n' : ' ')
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue }
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue }
      if (ch === '"' || ch === "'" || ch === '`') { state = 'str'; quote = ch; out += ' '; i++; continue }
      if (ch === '/' && '=([,!?&|;:+-*%^~<>{}'.includes(lastCodeChar)) {
        state = 'regex'; inClass = false; out += ' '; i++; continue
      }
      out += ch
      if (!/\s/.test(ch)) lastCodeChar = ch
      i++
      continue
    }
    if (state === 'str') {
      out += blank(ch)
      if (ch === '\\' && next !== undefined) { out += blank(next); i += 2; continue }
      if (ch === quote) { state = 'code'; lastCodeChar = quote }
      i++
      continue
    }
    if (state === 'line') {
      if (ch === '\n') { state = 'code'; out += '\n' } else out += ' '
      i++
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue }
      out += blank(ch)
      i++
      continue
    }
    out += blank(ch)
    if (ch === '\\' && next !== undefined) { out += blank(next); i += 2; continue }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) { state = 'code'; lastCodeChar = '/' }
    i++
  }
  return out
}

function braceEnd(masked, openAt) {
  let depth = 0
  for (let i = openAt; i < masked.length; i++) {
    if (masked[i] === '{') depth++
    else if (masked[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** 抽出顶层 `function NAME(...) { ... }` 声明文本。 */
function extractFnDecl(name) {
  const head = `function ${name}(`
  const at = SRC.indexOf(head)
  if (at < 0) return null
  const masked = maskCode(SRC)
  const open = masked.indexOf('{', at)
  if (open < 0) return null
  const end = braceEnd(masked, open)
  if (end < 0) return null
  return SRC.slice(at, end + 1)
}

/** 抽出 apply 内 `function recordTurnLogWrite(...)` 的真实函数文本。 */
function extractHelper() {
  const head = 'function recordTurnLogWrite('
  const at = SRC.indexOf(head)
  if (at < 0) return null
  const open = SRC.indexOf('{', at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++
    else if (SRC[i] === '}') {
      depth--
      if (depth === 0) return SRC.slice(at, i + 1)
    }
  }
  return null
}

/**
 * 抽出 `/log` 路由 handler 里「按会话记账」这段，拼成一个可执行函数。
 *
 * 锚点说明（C26 / D07 起，改源码时要一起改这里，否则第 ⓪ 段会明确报「锚点失配」）：
 *   · `const fromBackfill = …` 到 `if (!fromBackfill) { … }` 闭合括号
 *   · 它只用 `sid` / `req` / `body` / `turnActivity` / `logRouteHits` /
 *     `turnLogWrites` / `currentTurn` / `diag` / `r` /
 *     `recordTurnLogWrite` / `isValidSessionId` / `isInternalBackfillRequest` /
 *     `capSessionMap` / `SESSION_STATE_LIMIT` / `BACKFILL_NONCE`。
 */
function extractAccounting() {
  const startAnchor = 'const fromBackfill = isInternalBackfillRequest(req, BACKFILL_NONCE)'
  const a = SRC.indexOf(startAnchor)
  if (a < 0) return null
  const masked = maskCode(SRC)
  const ifAt = masked.indexOf('if (!fromBackfill) {', a)
  if (ifAt < 0) return null
  const open = masked.indexOf('{', ifAt)
  if (open < 0) return null
  const end = braceEnd(masked, open)
  if (end < 0) return null
  return SRC.slice(a, end + 1)
}

/**
 * 把抽出的源码套进一个函数里执行。
 *
 * 注入的符号：
 *   · `req`           —— 请求（headers 决定是否内部补记）
 *   · `body`          —— 请求体（请求体里的 backfill 不再被采信）
 *   · `sid`           —— 会话键（必须是已知真实会话）
 *   · `turnActivity`  —— Map<string, {writes,wroteMemory,wroteLog}>
 *   · `logRouteHits`  —— Map<string, number>
 *   · `turnLogWrites` —— Map<string, {turn, writes}>
 *   · `currentTurn`   —— Map<string, number>
 *   · `r`             —— appendLog 的结果（需要 `.id`）
 *   · `diag`          —— 诊断收集器
 *   · 其余 —— C26 从源码抽出的校验/上限 helper 与常量
 */
function buildRunner(code, helper) {
  const params = [
    'req', 'body', 'sid', 'turnActivity', 'logRouteHits', 'turnLogWrites', 'currentTurn',
    'r', 'diag', 'isValidSessionId', 'isInternalBackfillRequest', 'capSessionMap',
    'SESSION_STATE_LIMIT', 'BACKFILL_NONCE',
  ]
  return new Function(...params, `
    ${helper}
    ${code}
    return {
      fromBackfill,
      routeHits: logRouteHits.get(sid) ?? 0,
      activity: turnActivity.get(sid) ?? null,
      turnWrites: turnLogWrites.get(sid) ?? null,
      turnOfLog,
      turnWritesOut: turnWrites,
    }
  `)
}

// ---- 从源码抽真实 helper 与常量 ----
const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(SRC)?.[1] ?? NaN)
const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(SRC)?.[1] ?? NaN)
const BACKFILL_AUTH_HEADER = /const BACKFILL_AUTH_HEADER = '([^']+)'/.exec(SRC)?.[1] ?? ''
const isValidSessionIdDecl = extractFnDecl('isValidSessionId')
const isValidSessionId = isValidSessionIdDecl
  ? new Function('SESSION_ID_MAX_LEN', `return (${isValidSessionIdDecl})`)(SESSION_ID_MAX_LEN)
  : null
const capSessionMapDecl = extractFnDecl('capSessionMap')
const capSessionMap = capSessionMapDecl ? new Function(`return (${capSessionMapDecl})`)() : null
const isInternalBackfillDecl = extractFnDecl('isInternalBackfillRequest')
const isInternalBackfillRequestFn = isInternalBackfillDecl
  ? new Function('BACKFILL_AUTH_HEADER', 'timingSafeEqual',
    `return (${isInternalBackfillDecl})`)(BACKFILL_AUTH_HEADER, timingSafeEqual)
  : null

const CODE_SEG = extractAccounting()
const HELPER_SEG = extractHelper()

// ============================================================
console.log('=== ⓪ 锚点核对：抽不出源码块就必须立刻失败 ===\n')

check('能从源码抽出 /log 的记账块', typeof CODE_SEG === 'string' && CODE_SEG.length > 300,
  CODE_SEG === null ? '锚点失配 —— 源码结构变了，本脚本已失效' : `长度 ${CODE_SEG?.length}`)
check('能从源码抽出 recordTurnLogWrite 统一入口', typeof HELPER_SEG === 'string' && HELPER_SEG.length > 300,
  HELPER_SEG === null ? '锚点失配 —— 单一记账入口没了' : `长度 ${HELPER_SEG?.length}`)
check('能从源码抽出 isValidSessionId 纯函数', typeof isValidSessionId === 'function', '')
check('能从源码抽出 capSessionMap（Map 上界）', typeof capSessionMap === 'function', '')
check('能从源码抽出 BACKFILL_AUTH_HEADER 常量', BACKFILL_AUTH_HEADER !== '', BACKFILL_AUTH_HEADER)
check('能从源码抽出 SESSION_STATE_LIMIT 常量', Number.isInteger(SESSION_STATE_LIMIT), String(SESSION_STATE_LIMIT))
check('能从源码抽出 isInternalBackfillRequest', typeof isInternalBackfillRequestFn === 'function', '')

// 抽支点先自证：块里必须真的包含我们要测的那几处判断
if (typeof CODE_SEG === 'string') {
  check('抽出的块含 fromBackfill 判定（内部 nonce，不是 body）',
    CODE_SEG.includes('const fromBackfill = isInternalBackfillRequest(req, BACKFILL_NONCE)'), '')
  check('抽出的块含 !fromBackfill 守卫（记账段）',
    CODE_SEG.includes('if (!fromBackfill)'), '')
  check('抽出的块不再用 body.backfill 作为 fromBackfill 判定',
    !/const fromBackfill\s*=\s*body\.backfill/.test(CODE_SEG), '')
  check('抽出的块调用 recordTurnLogWrite 单一入口',
    /recordTurnLogWrite\(sid,\s*currentTurn\.get\(sid\)/.test(CODE_SEG), '')
}
if (typeof HELPER_SEG === 'string') {
  check('统一入口含 turnActivity.wroteLog 置位',
    /wroteLog = true/.test(HELPER_SEG), '')
  check('统一入口含 turnLogWrites.set', HELPER_SEG.includes('turnLogWrites.set'), '')
}

if (typeof CODE_SEG !== 'string' || typeof HELPER_SEG !== 'string' ||
    typeof isValidSessionId !== 'function' || typeof capSessionMap !== 'function') {
  // 抽不到就别往下跑，直接以失败收场，避免「0 条断言 = 0 失败」的假绿
  console.log('\n' + '─'.repeat(70))
  console.log('❌ 抽取失败，后续断言无法建立 —— 本脚本视为失败')
  process.exit(1)
}

const SID = 'session-00000000-0000-4000-8000-0000000000a1'
const TEST_NONCE = 'backfill-accounting-test-nonce'
const API = {
  isValidSessionId,
  isInternalBackfillRequest: isInternalBackfillRequestFn,
  capSessionMap,
  SESSION_STATE_LIMIT,
  BACKFILL_NONCE: TEST_NONCE,
}

/** 造一套干净的记账状态（sid 必须是格式合法的真实会话，且已在生命周期 Map 里）。 */
function freshState(prevTurn = 5) {
  return {
    turnActivity: new Map(),
    logRouteHits: new Map(),
    turnLogWrites: new Map([[SID, { turn: prevTurn, writes: 0 }]]),
    currentTurn: new Map([[SID, prevTurn]]),
  }
}

/** 跑一次，返回记账结果。 */
function runOnce({ body = {}, headers = {} } = {}) {
  const st = freshState(5)
  const diags = []
  const out = buildRunner(CODE_SEG, HELPER_SEG)(
    { headers },
    body,
    SID,
    st.turnActivity,
    st.logRouteHits,
    st.turnLogWrites,
    st.currentTurn,
    { id: 999 },
    (name, payload) => diags.push([name, payload]),
    API.isValidSessionId,
    API.isInternalBackfillRequest,
    API.capSessionMap,
    API.SESSION_STATE_LIMIT,
    API.BACKFILL_NONCE,
  )
  return { out, diags }
}

function makeRunner(code) {
  return buildRunner(code, HELPER_SEG)
}

// ============================================================
console.log('\n=== ① 内部补记写入：三处记账一个都不许动 ===\n')

{
  const { out, diags } = runOnce({ headers: { [BACKFILL_AUTH_HEADER]: TEST_NONCE } })

  check('fromBackfill 被正确识别为 true（内部 nonce 请求头）', out.fromBackfill === true, String(out.fromBackfill))

  // ★ 核心断言 ①：logRouteHits 不许涨
  check('补记写入 → logRouteHits 不涨（保持 0）',
    out.routeHits === 0, `实际 ${out.routeHits}`)

  // ★ 核心断言 ②：turnActivity 不许被创建/置位
  check('补记写入 → turnActivity 保持为 null（没被创建）',
    out.activity === null, JSON.stringify(out.activity))

  // ★ 核心断言 ③：turnLogWrites 不许 +1
  check('补记写入 → turnLogWrites.writes 保持 0',
    out.turnWrites !== null && out.turnWrites.writes === 0,
    JSON.stringify(out.turnWrites))

  // ★ 核心断言 ④：响应里的 turn / turnWrites 必须是 null
  check('补记写入 → turnOfLog 为 null', out.turnOfLog === null, String(out.turnOfLog))
  check('补记写入 → 响应的 turnWrites 为 null', out.turnWritesOut === null, String(out.turnWritesOut))

  // 但必须留一条可审计的诊断（拦的是计数，不是留痕）
  check('补记写入 → 输出 log-from-backfill 诊断（可审计）',
    diags.some(([n]) => n === 'log-from-backfill'), JSON.stringify(diags.map((d) => d[0])))
}

// ============================================================
console.log('\n=== ② 正常写入：三处记账必须照常生效（反向守卫）===\n')

{
  // ★ 不带内部凭据 —— 这是模型正常 POST 的形态
  const { out, diags } = runOnce()

  check('正常写入 → fromBackfill 为 false', out.fromBackfill === false, String(out.fromBackfill))

  check('正常写入 → logRouteHits +1（从 0 变 1）',
    out.routeHits === 1, `实际 ${out.routeHits}`)
  check('正常写入 → turnActivity.wroteLog = true',
    out.activity !== null && out.activity.wroteLog === true,
    JSON.stringify(out.activity))
  check('正常写入 → turnLogWrites.writes 从 0 变 1',
    out.turnWrites !== null && out.turnWrites.writes === 1,
    JSON.stringify(out.turnWrites))
  check('正常写入 → turnOfLog 不为 null', out.turnOfLog !== null, String(out.turnOfLog))
  check('正常写入 → 响应的 turnWrites = 1', out.turnWritesOut === 1, String(out.turnWritesOut))
  check('正常写入 → 不输出 log-from-backfill 诊断',
    diags.some(([n]) => n === 'log-from-backfill') === false,
    JSON.stringify(diags.map((d) => d[0])))
}

// ============================================================
console.log('\n=== ③ 请求体 backfill:true 不再自证（D07）===\n')

{
  for (const [label, val] of [
    ['布尔 true', true],
    ['字符串 "true"', 'true'],
    ['数字 1', 1],
  ]) {
    const { out, diags } = runOnce({ body: { backfill: val } })
    check(`请求体 backfill=${label} 不算补记（fromBackfill=false）`,
      out.fromBackfill === false, String(out.fromBackfill))
    check(`请求体 backfill=${label} → 仍然正常记账（routeHits=1）`,
      out.routeHits === 1, `实际 ${out.routeHits}`)
    if (val === true) {
      check('请求体伪造 backfill=true → 仍输出 log-backfill-claim-rejected 诊断',
        diags.some(([n]) => n === 'log-backfill-claim-rejected'), JSON.stringify(diags.map((d) => d[0])))
    }
  }

  // 带错误 nonce 的请求头同样不算补记
  const { out } = runOnce({
    body: { backfill: true },
    headers: { [BACKFILL_AUTH_HEADER]: 'wrong-nonce' },
  })
  check('错误 nonce 请求头 + 请求体 backfill=true → 仍正常记账',
    out.fromBackfill === false && out.routeHits === 1, JSON.stringify(out))

  // 反过来：只要内部 nonce 正确，即使请求体不写 backfill 也算补记
  const out2 = runOnce({ body: { backfill: false }, headers: { [BACKFILL_AUTH_HEADER]: TEST_NONCE } }).out
  check('内部 nonce 正确（请求体无 backfill）→ 才算补记',
    out2.fromBackfill === true && out2.routeHits === 0, JSON.stringify(out2))
}

// ============================================================
console.log('\n=== ④ 自证：把守卫改坏，①/②/③ 必须变红 ===\n')

{
  // 自证 1：去掉 `!fromBackfill` 的 `!`（补记也会记账）
  const noBang = CODE_SEG.replace('if (!fromBackfill) {', 'if (fromBackfill) {')
  check('自证：!fromBackfill 的注入锚点唯一（改得到）',
    noBang !== CODE_SEG, '锚点没匹配上 → 下面的自证无效')
  if (noBang !== CODE_SEG) {
    const brokenRun = makeRunner(noBang)
    const st = freshState(5)
    const broken = brokenRun(
      { headers: { [BACKFILL_AUTH_HEADER]: TEST_NONCE } }, {}, SID,
      st.turnActivity, st.logRouteHits, st.turnLogWrites, st.currentTurn,
      { id: 999 }, () => {},
      API.isValidSessionId, API.isInternalBackfillRequest, API.capSessionMap,
      API.SESSION_STATE_LIMIT, API.BACKFILL_NONCE,
    )
    check('自证：把 `!` 去掉后，① 的「logRouteHits 不涨」断言会红',
      broken.routeHits !== 0, `错误实现返回 ${broken.routeHits}`)
    check('自证：把 `!` 去掉后，① 的「turnActivity 保持 null」断言会红',
      broken.activity !== null, JSON.stringify(broken.activity))
  }

  // 自证 2：退回旧的不安全判定（信任请求体 backfill:true）
  const insecure = CODE_SEG.replace(
    'const fromBackfill = isInternalBackfillRequest(req, BACKFILL_NONCE)',
    'const fromBackfill = body.backfill === true',
  )
  check('自证：内部 nonce 判定的注入锚点唯一', insecure !== CODE_SEG, '锚点没匹配上')
  if (insecure !== CODE_SEG) {
    const brokenRun2 = makeRunner(insecure)
    const st = freshState(5)
    const broken2 = brokenRun2(
      { headers: {} }, { backfill: true }, SID,
      st.turnActivity, st.logRouteHits, st.turnLogWrites, st.currentTurn,
      { id: 999 }, () => {},
      API.isValidSessionId, API.isInternalBackfillRequest, API.capSessionMap,
      API.SESSION_STATE_LIMIT, API.BACKFILL_NONCE,
    )
    check('自证：退回 body.backfill 自证后，③ 的「伪造 body 仍记账」断言会红',
      broken2.fromBackfill === true && broken2.routeHits === 0,
      `错误实现 fromBackfill=${broken2.fromBackfill} routeHits=${broken2.routeHits}`)
  }

  // 自证 3：把整段记账包进 `if (false)`（等于彻底不记账）
  const disabled = CODE_SEG.replace('if (!fromBackfill) {', 'if (false) {')
  check('自证：整体失能的注入锚点唯一', disabled !== CODE_SEG, '锚点没匹配上')
  if (disabled !== CODE_SEG) {
    const brokenRun3 = makeRunner(disabled)
    const st = freshState(5)
    const broken3 = brokenRun3(
      { headers: {} }, {}, SID,
      st.turnActivity, st.logRouteHits, st.turnLogWrites, st.currentTurn,
      { id: 999 }, () => {},
      API.isValidSessionId, API.isInternalBackfillRequest, API.capSessionMap,
      API.SESSION_STATE_LIMIT, API.BACKFILL_NONCE,
    )
    check('自证：记账整体失能后，② 的「正常写入 routeHits=1」断言会红',
      broken3.routeHits === 0, `错误实现返回 ${broken3.routeHits}`)
  }
}

// ============================================================
// ⑤ 接线：补记那侧必须真的带内部 nonce 头，且请求体不再自证
// ============================================================
console.log('\n=== ⑤ 接线：runBackfillTask 必须带内部 nonce 请求头 ===\n')

{
  const rbt = CODE.indexOf('const runBackfillTask = ')
  check('能找到 runBackfillTask', rbt > 0, String(rbt))
  if (rbt > 0) {
    const nextTop = (() => {
      const candidates = [
        CODE.indexOf('\n  const pumpBackfill = ', rbt),
        CODE.indexOf('\n  const enqueueBackfill = ', rbt),
        CODE.indexOf('\n  safeOn(', rbt),
      ].filter((n) => n > rbt)
      return candidates.length > 0 ? Math.min(...candidates) : rbt + 12000
    })()
    const tail = CODE.slice(rbt, nextTop)
    check('内部 nonce 请求头出现在 runBackfillTask 的 POST 里',
      tail.includes('[BACKFILL_AUTH_HEADER]: BACKFILL_NONCE') && tail.includes('/api/dsh-memory/log'),
      `窗口 ${tail.length} 字符，位置不对 → 这条凭据可能没生效`)
    check('runBackfillTask 请求体里不再写 backfill: true',
      !/\bbackfill:\s*true\b/.test(tail), '请求体自证回潮 = D07 被推翻')
    check('runBackfillTask 只有一个 POST /log 调用点',
      tail.split('/api/dsh-memory/log').length - 1 === 1, '')
  }

  // 全局：源码代码里不再有任何 `backfill: true` 请求体字段
  check('源码（剥注释后）里不再出现 backfill: true 字段',
    !/\bbackfill:\s*true\b/.test(CODE), '请求体自证回潮')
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
