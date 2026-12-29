/**
 * C26 回归（行为级 + 变异自证）：`/log` 的 sid 闸门与内部补记凭据（D07）。
 *
 * ## 守的缺陷
 *
 *   ① `turnActivity` / `logRouteHits` 以任意 `sessionId` 为键，伪造/超长 sid
 *      可以让两个 Map 无界增长；且未知 sid 也会被当成真实会话记账。
 *   ② `backfill: true` 由请求体自证：任何调用方写这个字段就能跳过按会话记账，
 *      从而毒掉漏记判据（D07 决策选 A：内部 nonce / 专用入口）。
 *
 * ## 判据：全部从源码抽真实代码执行，不抄逻辑
 *
 *   · `isValidSessionId` / `isInternalBackfillRequest` / `capSessionMap`
 *   · `/api/dsh-memory/log` 的真实 handler 表达式
 *   · `recordTurnLogWrite`（apply 内唯一记账入口）
 *   · `runBackfillTask`（真实补记 POST）
 *
 * 第 ① 段在真实源码上跑行为断言；第 ② 段在系统临时目录副本上做 7 个变异
 * （M1…M7），每个变异必须让至少一条断言变红；用完清理临时文件。
 * 全程不访问 `D:\dsh-fatfishdream-memory`、不写 `memory.db`、
 * 不动 `policy.md`、不注册任何工具。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { runCaptured } from './lib-spawn-capture.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const INDEX = path.join(ROOT, 'dsh-fatfishdream-memory', 'index.js')
const SRC = fs.readFileSync(INDEX, 'utf8')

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

/** 把注释、字符串字面量、正则字面量逐字符替换成空格（保留换行与列偏移）。 */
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

/** 抽出 `function NAME(...) { ... }` 的声明文本（允许 `export ` 前缀）。 */
function extractFunctionDecl(masked, src, name) {
  const head = `function ${name}(`
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到 function ${name}`)
  const open = masked.indexOf('{', at)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${name} 括号没配对`)
  const mAsync = /async\s+$/.exec(src.slice(Math.max(0, at - 8), at))
  return src.slice(mAsync ? at - mAsync[0].length : at, end + 1)
}

/** 抽出 `const NAME = <expr>`（箭头函数）的表达式文本。 */
function extractConstExpr(masked, src, name) {
  const head = `const ${name} = `
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到 const ${name}`)
  const open = masked.indexOf('{', at + head.length)
  if (open < 0) throw new Error(`${name} 找不到函数体起点`)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${name} 括号没配对`)
  return src.slice(at + head.length, end + 1)
}

/** 抽出 `/api/dsh-memory/log` 路由的 `handler: ...` 表达式文本。 */
function extractLogHandlerExpr(masked, src) {
  const routeAt = src.indexOf("path: '/api/dsh-memory/log'")
  if (routeAt < 0) throw new Error('源码里找不到 /log 路由')
  const head = 'handler: '
  const at = masked.indexOf(head, routeAt)
  if (at < 0) throw new Error('/log 路由找不到 handler')
  const open = masked.indexOf('{', at + head.length)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('/log handler 括号没配对')
  return src.slice(at + head.length, end + 1)
}

/** 抽出 `const TOPIC_WHITELIST = [ ... ]` 的数组字面量并求值。 */
function extractArray(masked, src, name) {
  const head = `const ${name} = `
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`找不到 ${name}`)
  const open = masked.indexOf('[', at + head.length)
  let depth = 0
  let end = -1
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '[') depth++
    else if (masked[i] === ']') { depth--; if (depth === 0) { end = i; break } }
  }
  if (end < 0) throw new Error(`${name} 括号没配对`)
  return new Function(`return (${src.slice(open, end + 1)})`)()
}

const SID_A = 'session-1c419e4d-a1d2-4402-b411-6640da935f99'
const SID_B = 'session-00000000-0000-4000-8000-000000000002'
const SID_FAKE = 'session-11111111-2222-4333-8444-555555555555'
const SID_BARE = '00a50807-4b1c-4f8a-9e21-3c7d5e1a2b34'
const SID_BARE_FAKE = '11111111-2222-4333-8444-555555555555'
const TEST_NONCE = 'c26-test-nonce-0123456789abcdef'

/**
 * 对给定 index.js 源码文本跑整套 C26 行为断言。
 * 真实源码与变异副本共用这一份套件。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)
  const step = (label, fn) => {
    try { return fn() } catch (e) { throw new Error(`${label}: ${e?.message ?? e}`) }
  }

  // ---- 从源码抽真实代码 ----
  const helperExpr = step('抽 recordTurnLogWrite', () =>
    extractFunctionDecl(masked, sourceText, 'recordTurnLogWrite'))
  const logHandlerExpr = step('抽 /log handler', () =>
    extractLogHandlerExpr(masked, sourceText))
  const backfillExpr = step('抽 runBackfillTask', () =>
    extractConstExpr(masked, sourceText, 'runBackfillTask'))
  const validateLogScopeName = step('抽 validateLogScopeName', () =>
    new Function(`return (${extractFunctionDecl(masked, sourceText, 'validateLogScopeName')})`)())
  const SESSION_ID_MAX_LEN = step('抽 SESSION_ID_MAX_LEN', () =>
    Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(sourceText)?.[1] ?? NaN))
  const SESSION_STATE_LIMIT = step('抽 SESSION_STATE_LIMIT', () =>
    Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(sourceText)?.[1] ?? NaN))
  const BACKFILL_AUTH_HEADER = step('抽 BACKFILL_AUTH_HEADER', () =>
    /const BACKFILL_AUTH_HEADER = '([^']+)'/.exec(sourceText)?.[1] ?? '')
  const isValidSessionId = step('抽 isValidSessionId', () =>
    new Function('SESSION_ID_MAX_LEN',
      `return (${extractFunctionDecl(masked, sourceText, 'isValidSessionId')})`)(SESSION_ID_MAX_LEN))
  const capSessionMap = step('抽 capSessionMap', () =>
    new Function(`return (${extractFunctionDecl(masked, sourceText, 'capSessionMap')})`)())
  const isInternalBackfillRequest = step('抽 isInternalBackfillRequest', () =>
    new Function('BACKFILL_AUTH_HEADER', 'timingSafeEqual',
      `return (${extractFunctionDecl(masked, sourceText, 'isInternalBackfillRequest')})`)(BACKFILL_AUTH_HEADER, timingSafeEqual))
  const TOPIC_WHITELIST = step('抽 TOPIC_WHITELIST', () => extractArray(masked, sourceText, 'TOPIC_WHITELIST'))
  const markerHelpers = step('抽清洗函数', () => new Function('TOPIC_WHITELIST', `
    const SUMMARY_MAX = 35
    const KEYWORDS_MAX = 8
    ${extractFunctionDecl(masked, sourceText, 'stripParamTail')}
    ${extractFunctionDecl(masked, sourceText, 'sanitizeTopic')}
    ${extractFunctionDecl(masked, sourceText, 'sanitizeSummary')}
    ${extractFunctionDecl(masked, sourceText, 'sanitizeKeywords')}
    return { sanitizeTopic, sanitizeSummary, sanitizeKeywords }
  `)(TOPIC_WHITELIST))

  eq('抽取前提：真实 helper / handler / runBackfillTask 都在',
    helperExpr.length > 200 && logHandlerExpr.length > 1000 && backfillExpr.length > 1000 &&
    SESSION_ID_MAX_LEN === 44 && SESSION_STATE_LIMIT > 0 && BACKFILL_AUTH_HEADER !== '',
    `长度 ${helperExpr.length}/${logHandlerExpr.length}/${backfillExpr.length} 常量 ${SESSION_ID_MAX_LEN}/${SESSION_STATE_LIMIT}/${BACKFILL_AUTH_HEADER}`)

  const LOG_PARAMS = [
    'diag', 'json', 'dbStoreExists', 'readBody', 'sanitizeTopic', 'TOPIC_WHITELIST',
    'sanitizeSummary', 'sanitizeKeywords', 'isDirectoryPath', 'store', 'readStateSync',
    'noteMigrateWindowWrite', 'dbStore', 'turnActivity', 'logRouteHits', 'turnLogWrites',
    'currentTurn', 'readHeartbeat', 'countHeartbeat', 'isHeartbeatLast',
    'classifyLogRouteError', 'validateLogScopeName', 'isValidSessionId',
    'isInternalBackfillRequest', 'capSessionMap', 'SESSION_STATE_LIMIT', 'BACKFILL_NONCE',
    '__c26RecordSpy',
  ]
  // 用真实 recordTurnLogWrite 声明做一层可观测包装，只统计调用，不改其行为
  const makeLog = new Function(...LOG_PARAMS, `"use strict";\n${helperExpr}
const __c26OrigRecord = recordTurnLogWrite
recordTurnLogWrite = (...__c26Args) => { __c26RecordSpy(...__c26Args); return __c26OrigRecord(...__c26Args) }
return (${logHandlerExpr})`)
  const makeBackfill = new Function(
    'diag', 'generateBackfillText', 'resolveLocalBaseUrl', 'fetch', 'AbortSignal',
    'BACKFILL_POST_TIMEOUT_MS', 'Date', 'validateLogScopeName',
    'BACKFILL_AUTH_HEADER', 'BACKFILL_NONCE',
    `"use strict";\nreturn (${backfillExpr})`,
  )

  function fresh() {
    return {
      diags: [],
      turnActivity: new Map(),
      logRouteHits: new Map(),
      turnLogWrites: new Map(),
      currentTurn: new Map(),
      appendCalls: [],
    }
  }
  const diagOf = (st) => (name, payload) => st.diags.push([name, payload ?? null])
  const namesOf = (st) => st.diags.map((d) => d[0])
  const diagsNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])
  const mapSizes = (st) => ({
    turnActivity: st.turnActivity.size,
    logRouteHits: st.logRouteHits.size,
    turnLogWrites: st.turnLogWrites.size,
    currentTurn: st.currentTurn.size,
  })

  async function callLog(st, opts = {}) {
    const {
      sid = SID_A,
      known = true,
      turn = 7,
      headers = {},
      bodyExtra = {},
      dbStoreExists = true,
      recordSpy = () => {},
    } = opts
    // 模拟 agent/pre-step：真实会话的生命周期 Map 里有它；伪造 sid 没有。
    if (sid !== null && known) {
      st.currentTurn.set(sid, turn)
      const counter = st.turnLogWrites.get(sid)
      if (!counter || counter.turn !== turn) st.turnLogWrites.set(sid, { turn, writes: 0 })
    }
    const reqBody = {
      text: 'C26 /log 正文',
      scope: 'c26-probe',
      topic: '开发日志',
      ...(sid === null ? {} : { sessionId: sid }),
      ...bodyExtra,
    }
    const out = { status: null, payload: null }
    const json = (_res, status, payload) => { out.status = status; out.payload = payload }
    const dbStore = {
      appendLog: (scope, text) => {
        const id = 900 + st.appendCalls.length
        st.appendCalls.push({ scope, text })
        return { id, project: scope, bytes: text.length, summary: 'C26 摘要' }
      },
    }
    const handler = makeLog(
      diagOf(st), json, () => dbStoreExists, async () => reqBody,
      markerHelpers.sanitizeTopic, TOPIC_WHITELIST,
      markerHelpers.sanitizeSummary, markerHelpers.sanitizeKeywords,
      async () => false,
      { resolveProjectKey: () => ({ key: 'c26-probe', scope: 'c26-probe' }) },
      () => ({ projects: { 'c26-probe': { name: 'c26-probe' } } }),
      () => {}, dbStore,
      st.turnActivity, st.logRouteHits, st.turnLogWrites, st.currentTurn,
      () => '', () => 0, () => false,
      () => ({ status: 400, retryable: false }),
      validateLogScopeName,
      isValidSessionId,
      isInternalBackfillRequest,
      capSessionMap,
      SESSION_STATE_LIMIT,
      TEST_NONCE,
      recordSpy,
    )
    await handler({ method: 'POST', headers }, {})
    return out
  }

  // ============================================================
  // S1：isValidSessionId 格式 / 长度边界（session-<uuid> 与 DSH 子代理裸 <uuid>）
  // ============================================================
  {
    const valid44 = SID_A
    eq('S1：会话 id 上限常量为 44（session- + UUID）', SESSION_ID_MAX_LEN === 44, String(SESSION_ID_MAX_LEN))
    eq('S1：真实形态 sid（长度 44）合法', valid44.length === 44 && isValidSessionId(valid44) === true,
      `len=${valid44.length}`)
    eq('S1：长度 43（截断）非法', isValidSessionId(valid44.slice(0, 43)) === false, '')
    eq('S1：长度 45（超长 1 位）非法', isValidSessionId(valid44 + 'a') === false, '')
    eq('S1：超长 200+ 非法', isValidSessionId('session-' + 'a'.repeat(200)) === false, '')
    eq('S1：sess- 前缀仍非法', isValidSessionId('sess-1c419e4d-a1d2-4402-b411-6640da935f99') === false, '')
    eq('S1：DSH 子代理裸 UUID（长度 36）合法', SID_BARE.length === 36 && isValidSessionId(SID_BARE) === true,
      `len=${SID_BARE.length}`)
    eq('S1：裸 UUID 长度 37（超长 1 位）非法', isValidSessionId(SID_BARE + 'a') === false, '')
    eq('S1：裸 UUID 长度 35（截断）非法', isValidSessionId(SID_BARE.slice(0, 35)) === false, '')
    eq('S1：非十六进制字符非法', isValidSessionId('session-12345678-1234-4123-8123-123456789abz') === false, '')
    eq('S1：裸 UUID 非十六进制字符非法', isValidSessionId('00a50807-4b1c-4f8a-9e21-3c7d5e1a2b3z') === false, '')
    eq('S1：带空白/控制字符非法', isValidSessionId(valid44 + '\n') === false &&
      isValidSessionId(' ' + valid44) === false &&
      isValidSessionId(SID_BARE + '\n') === false && isValidSessionId('\t' + SID_BARE) === false, '')
    eq('S1：路径穿越形态非法', isValidSessionId('../../etc/passwd') === false, '')
    eq('S1：非字符串非法', isValidSessionId(null) === false && isValidSessionId(42) === false &&
      isValidSessionId({}) === false, '')
  }

  // ============================================================
  // S2：伪造 / 超长 / 非法 sid：写入照常落库，但四个 Map 一个键都不许建
  // ============================================================
  {
    const st = fresh()
    const badSids = [
      ['非 uuid', 'session-fake'],
      ['超长 200+', 'session-' + 'a'.repeat(200)],
      ['超长 1 位', SID_A + 'x'],
      ['路径穿越', '../../etc/passwd'],
      ['超长垃圾', 'x'.repeat(5000)],
    ]
    for (const [label, sid] of badSids) {
      const before = st.appendCalls.length
      const out = await callLog(st, { sid, known: false, bodyExtra: { text: `坏 sid ${label}` } })
      eq(`S2 [${label}]：写入仍 200 落库（硬约束 15，坏 sid 只跳过记账）`,
        out.status === 200 && st.appendCalls.length === before + 1,
        `status=${out.status} writes=${st.appendCalls.length}`)
      eq(`S2 [${label}]：四个 Map 均未增长`,
        st.turnActivity.size === 0 && st.logRouteHits.size === 0 &&
        st.turnLogWrites.size === 0 && st.currentTurn.size === 0,
        JSON.stringify(mapSizes(st)))
      const rej = diagsNamed(st, 'log-sid-rejected')
      eq(`S2 [${label}]：输出 log-sid-rejected 且 reason=invalid-format`,
        rej.length >= 1 && rej[rej.length - 1]?.reason === 'invalid-format',
        JSON.stringify(rej))
    }
    // 超长 sid 的可观测字段只留长度，不把整段垃圾写进日志
    const rejLast = diagsNamed(st, 'log-sid-rejected').slice(-1)[0]
    eq('S2：超长 sid 诊断带 sidLen 且 sid 截断到 12',
      rejLast?.sidLen === 5000 && String(rejLast?.sid ?? '').length <= 12,
      JSON.stringify(rejLast))
  }

  // ============================================================
  // S3：格式合法但未知的 sid（不在生命周期 Map 里）→ 不记账
  // ============================================================
  {
    const st = fresh()
    const out = await callLog(st, { sid: SID_FAKE, known: false })
    eq('S3：未知但格式合法的 sid → 仍 200 落库', out.status === 200 && st.appendCalls.length === 1,
      `status=${out.status} writes=${st.appendCalls.length}`)
    eq('S3：未知会话 → 四个 Map 一个键都没有',
      st.turnActivity.size === 0 && st.logRouteHits.size === 0 &&
      st.turnLogWrites.size === 0 && st.currentTurn.size === 0,
      JSON.stringify(mapSizes(st)))
    const rej = diagsNamed(st, 'log-sid-rejected')
    eq('S3：输出 log-sid-rejected 且 reason=unknown-session（格式校验通过、真实性校验拦住）',
      rej.length === 1 && rej[0]?.reason === 'unknown-session' &&
      rej[0]?.sid === SID_FAKE.slice(0, 12),
      JSON.stringify(rej))

    // 缺 sid：保持 A06 语义（log-no-sid、不建键）
    const st2 = fresh()
    const out2 = await callLog(st2, { sid: null, known: false })
    eq('S3：缺 sid → 200、log-no-sid 诊断、不建任何 Map 键',
      out2.status === 200 && diagsNamed(st2, 'log-no-sid').length === 1 &&
      st2.turnActivity.size === 0 && st2.logRouteHits.size === 0 &&
      st2.turnLogWrites.size === 0,
      JSON.stringify({ sizes: mapSizes(st2), diags: namesOf(st2) }))
  }

  // ============================================================
  // S4：真实会话正常记账（不误杀）
  // ============================================================
  {
    const st = fresh()
    const spy = []
    const r1 = await callLog(st, { sid: SID_A, known: true, turn: 11, recordSpy: (...a) => spy.push(a) })
    eq('S4：真实会话 /log → 200',
      r1.status === 200 && st.appendCalls.length === 1, `status=${r1.status}`)
    eq('S4：真实会话 → recordTurnLogWrite 被调用 1 次（sid/turn/via=log）',
      spy.length === 1 && spy[0][0] === SID_A && spy[0][1] === 11 && spy[0][2]?.via === 'log',
      JSON.stringify(spy))
    eq('S4：真实会话 → logRouteHits=1',
      st.logRouteHits.get(SID_A) === 1, String(st.logRouteHits.get(SID_A)))
    eq('S4：真实会话 → turnLogWrites={turn:11,writes:1}',
      st.turnLogWrites.get(SID_A)?.turn === 11 && st.turnLogWrites.get(SID_A)?.writes === 1,
      JSON.stringify(st.turnLogWrites.get(SID_A)))
    eq('S4：真实会话 → turnActivity.wroteLog=true',
      st.turnActivity.get(SID_A)?.wroteLog === true,
      JSON.stringify(st.turnActivity.get(SID_A)))
    eq('S4：真实会话 → 响应 turn=11 / turnWrites=1',
      r1.payload?.turn === 11 && r1.payload?.turnWrites === 1,
      JSON.stringify({ turn: r1.payload?.turn, turnWrites: r1.payload?.turnWrites }))
    eq('S4：真实会话不输出 log-sid-rejected',
      diagsNamed(st, 'log-sid-rejected').length === 0, JSON.stringify(namesOf(st)))

    const r2 = await callLog(st, { sid: SID_A, known: true, turn: 11 })
    eq('S4：同轮第二次 → writes=2 / routeHits=2',
      r2.status === 200 && st.turnLogWrites.get(SID_A)?.writes === 2 &&
      st.logRouteHits.get(SID_A) === 2,
      JSON.stringify({ writes: st.turnLogWrites.get(SID_A), hits: st.logRouteHits.get(SID_A) }))
  }

  // ============================================================
  // S4b：真实子代理裸 UUID（currentTurn 有键）→ 正常记账
  // ============================================================
  {
    const st = fresh()
    const spy = []
    const r1 = await callLog(st, { sid: SID_BARE, known: true, turn: 21, recordSpy: (...a) => spy.push(a) })
    eq('S4b：真实子代理裸 UUID /log → 200 落库',
      r1.status === 200 && st.appendCalls.length === 1, `status=${r1.status}`)
    eq('S4b：真实子代理裸 UUID → recordTurnLogWrite 被调用（sid/turn/via=log）',
      spy.length === 1 && spy[0][0] === SID_BARE && spy[0][1] === 21 && spy[0][2]?.via === 'log',
      JSON.stringify(spy))
    eq('S4b：真实子代理裸 UUID → turnWrites 递增为 1 / logRouteHits=1 / wroteLog=true',
      st.turnLogWrites.get(SID_BARE)?.turn === 21 && st.turnLogWrites.get(SID_BARE)?.writes === 1 &&
      st.logRouteHits.get(SID_BARE) === 1 && st.turnActivity.get(SID_BARE)?.wroteLog === true,
      JSON.stringify({
        writes: st.turnLogWrites.get(SID_BARE), hits: st.logRouteHits.get(SID_BARE),
        activity: st.turnActivity.get(SID_BARE),
      }))
    eq('S4b：真实子代理裸 UUID → 响应 turn=21 / turnWrites=1',
      r1.payload?.turn === 21 && r1.payload?.turnWrites === 1,
      JSON.stringify({ turn: r1.payload?.turn, turnWrites: r1.payload?.turnWrites }))
    eq('S4b：真实子代理裸 UUID 不输出 log-sid-rejected',
      diagsNamed(st, 'log-sid-rejected').length === 0, JSON.stringify(namesOf(st)))

    const r2 = await callLog(st, { sid: SID_BARE, known: true, turn: 21, recordSpy: (...a) => spy.push(a) })
    eq('S4b：同轮第二次 → recordTurnLogWrite 累计 2 次 / turnWrites=2',
      r2.status === 200 && spy.length === 2 && st.turnLogWrites.get(SID_BARE)?.writes === 2,
      JSON.stringify({ spy: spy.length, writes: st.turnLogWrites.get(SID_BARE) }))
  }

  // ============================================================
  // S3b：伪造裸 UUID（无生命周期 Map 键）→ 拒绝记账，写入照常落库
  // ============================================================
  {
    const st = fresh()
    const spy = []
    const out = await callLog(st, { sid: SID_BARE_FAKE, known: false, recordSpy: (...a) => spy.push(a) })
    eq('S3b：伪造裸 UUID → 200 落库（硬约束 15）',
      out.status === 200 && st.appendCalls.length === 1, `status=${out.status}`)
    const rej = diagsNamed(st, 'log-sid-rejected')
    eq('S3b：伪造裸 UUID → log-sid-rejected / reason=unknown-session',
      rej.length === 1 && rej[0]?.reason === 'unknown-session' &&
      rej[0]?.sid === SID_BARE_FAKE.slice(0, 12), JSON.stringify(rej))
    eq('S3b：伪造裸 UUID → recordTurnLogWrite 未调用、四个 Map 一个键都没有',
      spy.length === 0 && st.turnActivity.size === 0 && st.logRouteHits.size === 0 &&
      st.turnLogWrites.size === 0 && st.currentTurn.size === 0,
      JSON.stringify({ spy: spy.length, sizes: mapSizes(st) }))
    eq('S3b：伪造裸 UUID → 响应无 turn / turnWrites',
      out.payload?.turn === null && out.payload?.turnWrites === null,
      JSON.stringify({ turn: out.payload?.turn, turnWrites: out.payload?.turnWrites }))
  }

  // ============================================================
  // S5：请求体伪造 backfill:true 不能跳过会话记账（D07）
  // ============================================================
  {
    const st = fresh()
    const out = await callLog(st, { sid: SID_A, known: true, turn: 12, bodyExtra: { backfill: true } })
    eq('S5：请求体 backfill:true（无内部凭据）→ 仍 200 落库',
      out.status === 200 && st.appendCalls.length === 1, `status=${out.status}`)
    eq('S5：伪造 backfill:true 不能跳过记账 → routeHits=1 / writes=1 / wroteLog=true',
      st.logRouteHits.get(SID_A) === 1 &&
      st.turnLogWrites.get(SID_A)?.writes === 1 &&
      st.turnActivity.get(SID_A)?.wroteLog === true,
      JSON.stringify({
        hits: st.logRouteHits.get(SID_A), writes: st.turnLogWrites.get(SID_A),
        activity: st.turnActivity.get(SID_A),
      }))
    eq('S5：伪造被记录为 log-backfill-claim-rejected（可观测）',
      diagsNamed(st, 'log-backfill-claim-rejected').length === 1, JSON.stringify(namesOf(st)))
    eq('S5：响应里仍带真实轮次信息（turn=12 / turnWrites=1）',
      out.payload?.turn === 12 && out.payload?.turnWrites === 1,
      JSON.stringify({ turn: out.payload?.turn, turnWrites: out.payload?.turnWrites }))
    eq('S5：响应不泄露内部 nonce', !JSON.stringify(out.payload ?? {}).includes(TEST_NONCE), '')

    // 错误 nonce 请求头 + 请求体自证同样不能跳过记账
    const st2 = fresh()
    const out2 = await callLog(st2, {
      sid: SID_A,
      known: true,
      turn: 12,
      headers: { [BACKFILL_AUTH_HEADER]: 'wrong-nonce' },
      bodyExtra: { backfill: true },
    })
    eq('S5：错误 nonce 请求头 → 仍按用户写入记账（routeHits=1 / writes=1）',
      out2.status === 200 && st2.logRouteHits.get(SID_A) === 1 &&
      st2.turnLogWrites.get(SID_A)?.writes === 1,
      JSON.stringify({ hits: st2.logRouteHits.get(SID_A), writes: st2.turnLogWrites.get(SID_A) }))

    // isInternalBackfillRequest 本身的边界
    eq('S5：isInternalBackfillRequest 正确 nonce → true',
      isInternalBackfillRequest({ headers: { [BACKFILL_AUTH_HEADER]: TEST_NONCE } }, TEST_NONCE) === true, '')
    eq('S5：isInternalBackfillRequest 错误 nonce → false',
      isInternalBackfillRequest({ headers: { [BACKFILL_AUTH_HEADER]: 'wrong' } }, TEST_NONCE) === false, '')
    eq('S5：isInternalBackfillRequest 缺 headers → false（不崩）',
      isInternalBackfillRequest({}, TEST_NONCE) === false &&
      isInternalBackfillRequest(null, TEST_NONCE) === false, '')
  }

  // ============================================================
  // S6：真实内部补记仍工作、且不影响用户写入记账
  // ============================================================
  {
    const captured = []
    const out = []
    const fakeFetch = async (url, init) => {
      captured.push({ url, init })
      return { ok: true, status: 200, json: async () => ({ ok: true, id: 901 }) }
    }
    const backfillTask = makeBackfill(
      () => {},
      async () => ({ ok: true, text: 'C26 补记正文' }),
      () => ({ ok: true, base: 'http://127.0.0.1:9', from: 'fake' }),
      fakeFetch,
      { timeout: (ms) => ({ ms }) },
      15000,
      Date,
      validateLogScopeName,
      BACKFILL_AUTH_HEADER,
      TEST_NONCE,
    )
    const res = await backfillTask({
      key: `${SID_A}:12`, sessionId: SID_A, turn: 12, scope: 'c26-probe', cwd: null,
      topic: '开发日志', userText: '用户', assistantText: '助手', enqueuedAt: 1,
    })
    eq('S6：真实补记任务成功（POST 1 次）',
      res?.ok === true && captured.length === 1, JSON.stringify(res))
    const req0 = captured[0]
    const postedBody = JSON.parse(req0?.init?.body ?? '{}')
    eq('S6：补记 POST 到 /api/dsh-memory/log，方法 POST',
      String(req0?.url ?? '').endsWith('/api/dsh-memory/log') && req0?.init?.method === 'POST',
      `${req0?.url} ${req0?.init?.method}`)
    eq('S6：补记请求头带内部 nonce；请求体不再写 backfill:true',
      req0?.init?.headers?.[BACKFILL_AUTH_HEADER] === TEST_NONCE &&
      postedBody.backfill === undefined && postedBody.sessionId === SID_A,
      JSON.stringify({ headers: req0?.init?.headers, backfill: postedBody.backfill }))

    // 用真实 /log handler 重放这份补记请求
    const st = fresh()
    st.currentTurn.set(SID_A, 12)
    st.turnLogWrites.set(SID_A, { turn: 12, writes: 0 })
    const replay = await callLog(st, {
      sid: SID_A,
      known: true,
      turn: 12,
      headers: req0?.init?.headers ?? {},
      bodyExtra: postedBody,
    })
    eq('S6：重放真实补记请求 → 200 落库（补记本身照常工作）',
      replay.status === 200 && st.appendCalls.length === 1, `status=${replay.status}`)
    eq('S6：内部补记不记账（routeHits 不涨、turnLogWrites 保持 0、turnActivity 不置位）',
      st.logRouteHits.has(SID_A) === false &&
      st.turnLogWrites.get(SID_A)?.writes === 0 &&
      st.turnActivity.has(SID_A) === false,
      JSON.stringify({
        hits: st.logRouteHits.get(SID_A) ?? null,
        writes: st.turnLogWrites.get(SID_A),
        activity: st.turnActivity.get(SID_A) ?? null,
      }))
    eq('S6：内部补记输出 log-from-backfill 审计诊断',
      diagsNamed(st, 'log-from-backfill').length === 1, JSON.stringify(namesOf(st)))
    eq('S6：补记响应不泄露内部 nonce', !JSON.stringify(replay.payload ?? {}).includes(TEST_NONCE), '')

    // 补记之后用户下一轮正常写入，记账不受影响
    const next = await callLog(st, { sid: SID_A, known: true, turn: 13 })
    eq('S6：补记之后用户写入记账正常（routeHits=1 / writes=1 / wroteLog=true）',
      next.status === 200 && st.logRouteHits.get(SID_A) === 1 &&
      st.turnLogWrites.get(SID_A)?.turn === 13 &&
      st.turnLogWrites.get(SID_A)?.writes === 1 &&
      st.turnActivity.get(SID_A)?.wroteLog === true,
      JSON.stringify({
        hits: st.logRouteHits.get(SID_A), writes: st.turnLogWrites.get(SID_A),
        activity: st.turnActivity.get(SID_A),
      }))
  }

  // ============================================================
  // S7：Map 上界（capSessionMap + /log 接线）
  // ============================================================
  {
    const m = new Map([['a', 1], ['b', 2], ['c', 3], ['d', 4]])
    const dropped = capSessionMap(m, 2)
    eq('S7：capSessionMap 超限时淘汰最旧键（4→2，保留 c/d）',
      m.size === 2 && m.has('c') && m.has('d') && dropped === 2,
      JSON.stringify({ size: m.size, keys: [...m.keys()], dropped }))
    const m2 = new Map([['a', 1], ['b', 2]])
    eq('S7：capSessionMap 未超限不动 Map', capSessionMap(m2, 2) === 0 && m2.size === 2, '')

    // handler 接线：两个 Map 到上界后，新真实会话写入仍把 size 压在 SESSION_STATE_LIMIT
    const st = fresh()
    for (let i = 0; i < SESSION_STATE_LIMIT; i++) {
      st.logRouteHits.set(`old-hit-${i}`, 1)
      st.turnActivity.set(`old-act-${i}`, { writes: 0, wroteMemory: false, wroteLog: false })
    }
    const SID_NEW = SID_B
    st.currentTurn.set(SID_NEW, 1)
    st.turnLogWrites.set(SID_NEW, { turn: 1, writes: 0 })
    const out = await callLog(st, { sid: SID_NEW, known: true, turn: 1 })
    eq('S7：Map 已在 1024 上界时新写入 → logRouteHits 仍 ≤ 上界且保留新 sid',
      out.status === 200 && st.logRouteHits.size <= SESSION_STATE_LIMIT &&
      st.logRouteHits.get(SID_NEW) === 1,
      `size=${st.logRouteHits.size} hits=${st.logRouteHits.get(SID_NEW)}`)
    eq('S7：Map 已在 1024 上界时新写入 → turnActivity 仍 ≤ 上界且保留新 sid',
      st.turnActivity.size <= SESSION_STATE_LIMIT && st.turnActivity.get(SID_NEW)?.wroteLog === true,
      `size=${st.turnActivity.size}`)
  }

  return results
}

// ============================================================
console.log('=== ⓪ 真实源码行为断言 ===\n')
let real = null
let realErr = null
try { real = await runSuite(SRC) } catch (e) { realErr = e }
check('真实源码套件完整跑完（无异常）', realErr === null && real !== null,
  realErr ? String(realErr?.message ?? realErr) : '')
if (real !== null) for (const r of real) check(r.name, r.ok, r.detail)
if (real) console.log(`  真实源码：${real.length} 条行为断言，红 ${real.filter((r) => !r.ok).length} 条`)

// ============================================================
console.log('\n=== ① 变异自证：临时目录副本改回旧行为，每次必须红 ≥1 ===\n')

const MUTANTS = [
  {
    id: 'M1',
    label: 'isValidSessionId 放宽成恒真（不校验格式/长度）',
    from: "  return /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)",
    to: '  return true',
  },
  {
    id: 'M1b',
    label: 'isValidSessionId 退回只认 session- 前缀（拒绝子代理裸 UUID）',
    from: "  return /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)",
    to: "  return /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)",
  },
  {
    id: 'M2',
    label: '/log 不校验 sid 是否真实会话（格式合法就记账）',
    from: "              const sidKnown = sid !== '' && !sidFormatBad &&\n                (currentTurn.has(sid) || turnLogWrites.has(sid) || turnActivity.has(sid))",
    to: "              const sidKnown = sid !== '' && !sidFormatBad",
  },
  {
    id: 'M3',
    label: '/log 退回信任请求体 backfill:true',
    from: 'const fromBackfill = isInternalBackfillRequest(req, BACKFILL_NONCE)',
    to: 'const fromBackfill = body.backfill === true',
  },
  {
    id: 'M4',
    label: 'runBackfillTask 不再带正确的内部 nonce',
    from: '          [BACKFILL_AUTH_HEADER]: BACKFILL_NONCE,',
    to: '          [BACKFILL_AUTH_HEADER]: \'not-the-nonce\',',
  },
  {
    id: 'M5',
    label: 'isInternalBackfillRequest 忽略 nonce 值（只看有没有头）',
    from: '  if (given.length !== expected.length) return false\n  return timingSafeEqual(given, expected)',
    to: '  return true',
  },
  {
    id: 'M6',
    label: 'capSessionMap 不做淘汰（Map 上界失效）',
    from: '  while (map.size > limit) {',
    to: '  while (false) {',
  },
  {
    id: 'M7',
    label: '内部补记也走记账（去掉 !fromBackfill 守卫）',
    from: "if (!fromBackfill) {\n              const sidFormatBad = sid !== '' && !isValidSessionId(sid)",
    to: "if (true) {\n              const sidFormatBad = sid !== '' && !isValidSessionId(sid)",
  },
]

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'c26-log-session-guard-'))
try {
  for (const mu of MUTANTS) {
    const n = SRC.split(mu.from).length - 1
    check(`${mu.id}：变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
    if (n !== 1) continue
    const mutated = SRC.replace(mu.from, mu.to)
    const copy = path.join(tmpRoot, `${mu.id}.index.mjs`)
    fs.writeFileSync(copy, mutated, 'utf8')
    const chk = runCaptured(['--check', copy], { cwd: tmpRoot, timeout: 60000 })
    check(`${mu.id}：变异副本 node --check 通过`, chk.status === 0,
      chk.status === null ? 'node 没跑起来' : `${chk.stdout}${chk.stderr}`.split('\n')[0].slice(0, 160))
    let mRes = null
    let mErr = null
    try { mRes = await runSuite(mutated) } catch (e) { mErr = e }
    if (mErr !== null || mRes === null) {
      check(`${mu.id}：套件在变异副本上执行异常（注入未验证）`, false,
        String(mErr?.message ?? mErr))
      continue
    }
    const red = mRes.filter((r) => !r.ok)
    console.log(`  ${mu.id}（${mu.label}）：红 ${red.length}/${mRes.length} 条 —— ${red.slice(0, 2).map((r) => r.name).join('；')}`)
    check(`${mu.id}：改回「${mu.label}」后断言必须红 ≥1`, red.length >= 1,
      red.length === 0 ? '(全绿 = 断言恒真，注入无效)' : `红 ${red.length} 条`)
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
  check('临时目录已清理，无残留 .mutbak', !fs.existsSync(tmpRoot), tmpRoot)
  const leftovers = fs.readdirSync(os.tmpdir()).filter((f) => f.includes('c26-log-session-guard-'))
  check('系统临时目录无 c26 残留', leftovers.length === 0, JSON.stringify(leftovers))
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
