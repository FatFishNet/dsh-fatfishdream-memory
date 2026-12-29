/**
 * A06 回归：**本轮流水写入单一记账 + 补记判定只看写入凭据**（2026-12-27）。
 *
 * ## 守的缺陷
 *
 * 标记通道写入只更新 `turnActivity.wroteLog`，不更新 `turnLogWrites`；
 * 补记判定又同时看 `turnLogWrites` 与 `logRouteHits` →
 * 用正文标记写成功的轮次仍被补记，重复一条；`/log` 缺 sid 也不计入。
 *
 * ## 判据：全部从源码抽真实代码执行，不抄逻辑
 *
 *   · `recordTurnLogWrite`（apply 内的唯一记账入口）
 *   · `/api/dsh-memory/log` 的真实 handler 表达式
 *   · `session/event` 里 assistant/message 的真实标记处理片段（含 markerWritten 计数）
 *   · `session/event` 里 turn/end 的真实补记判定片段
 *
 * 喂假 Map / diag / session / store / dbStore 跑真场景。
 * 第 ② 段在**系统临时目录**的 index.js 副本上做变异自证（6 个变异全红），
 * 用完清理；全程不访问 `D:\dsh-fatfishdream-memory`、不写 `memory.db`、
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

// C26：/log 现在只对格式合法的真实会话 id 记账，夹具统一换成真实形态。
const SID1 = 'session-00000000-0000-4000-8000-000000000001'
const SID2 = 'session-00000000-0000-4000-8000-000000000002'
const SID4 = 'session-00000000-0000-4000-8000-000000000004'
const SID5 = 'session-00000000-0000-4000-8000-000000000005'
const SID6 = 'session-00000000-0000-4000-8000-000000000006'
const SID7 = 'session-00000000-0000-4000-8000-000000000007'
const A06_TEST_NONCE = 'a06-test-nonce-0123456789abcdef'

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

/**
 * 把注释、字符串字面量、正则字面量逐字符替换成空格（保留换行与列偏移）。
 * 这样下标与原源码严格对齐，括号配对不会被注释里的 `{`、正则里的反引号骗到。
 */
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
    // regex
    out += blank(ch)
    if (ch === '\\' && next !== undefined) { out += blank(next); i += 2; continue }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) { state = 'code'; lastCodeChar = '/' }
    i++
  }
  return out
}

/** 从 masked 的 `{` 起按括号配对找闭合 `}`，返回原下标。 */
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

/** 抽出 `const NAME = [ ... ]` 数组字面量并求值。 */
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

/** 抽出 assistant/message 标记通道真实处理片段（从 hasMarker 到监听器的 catch 之前）。 */
function extractMarkerFragment(src) {
  const startAnchor = "const hasMarker = text.includes('<!--mem-')"
  const a = src.indexOf(startAnchor)
  if (a < 0) throw new Error('找不到标记通道片段')
  const endAnchor = "\n    } catch (error) {"
  const b = src.indexOf(endAnchor, a)
  if (b < 0) throw new Error('找不到标记通道片段结尾')
  return src.slice(a, b)
}

/** 抽出 `if (head) { ... }` 整块文本（从 if 到匹配的闭合花括号）。 */
function extractIfBlock(masked, src, head) {
  const at = src.indexOf(head)
  if (at < 0) throw new Error(`找不到分支：${head}`)
  const open = masked.indexOf('{', at + head.length - 1)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`分支括号没配对：${head}`)
  return src.slice(at, end + 1)
}

/** 抽出 turn/end 补记监听器的函数体文本。 */
function extractTurnEndBody(masked, src) {
  const anchor = "diag('backfill-check', { turn, wroteCount, routeHits"
  const atAnchor = src.indexOf(anchor)
  if (atAnchor < 0) throw new Error('找不到 turn/end 补记段')
  const at = src.lastIndexOf("safeOn('session/event'", atAnchor)
  if (at < 0) throw new Error("找不到 turn/end 的 safeOn('session/event'")
  const arrow = masked.indexOf('=>', at)
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('turn/end 监听器括号没配对')
  return src.slice(open, end + 1)
}

/**
 * 对给定 index.js 源码文本跑整套 A06 行为断言。
 * 返回 `{ results, out }`，变异自证与真实源码共用这一份套件。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)
  const step = (label, fn) => {
    try { return fn() } catch (e) { throw new Error(`${label}: ${e?.message ?? e}`) }
  }

  // ---- 从源码抽出真实代码 ----
  const helperExpr = step('抽 recordTurnLogWrite', () => extractFunctionDecl(masked, sourceText, 'recordTurnLogWrite'))
  const logHandlerExpr = step('抽 /log handler', () => extractLogHandlerExpr(masked, sourceText))
  const markerFragment = step('抽标记通道片段', () => extractMarkerFragment(sourceText))
  const appendBlock = step('抽 /memory append 分支', () =>
    extractIfBlock(masked, sourceText, "if (action === 'append') {"))
  const turnEndBody = step('抽 turn/end 片段', () => extractTurnEndBody(masked, sourceText))
  const validateLogScopeName = step('抽 validateLogScopeName', () =>
    new Function(`return (${extractFunctionDecl(masked, sourceText, 'validateLogScopeName')})`)())
  const SESSION_ID_MAX_LEN = step('抽 SESSION_ID_MAX_LEN', () =>
    Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(masked)?.[1] ?? NaN))
  const SESSION_STATE_LIMIT = step('抽 SESSION_STATE_LIMIT', () =>
    Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN))
  const BACKFILL_AUTH_HEADER = step('抽 BACKFILL_AUTH_HEADER', () =>
    /const BACKFILL_AUTH_HEADER = '([^']+)'/.exec(masked)?.[1] ?? '')
  const isValidSessionId = step('抽 isValidSessionId', () =>
    new Function('SESSION_ID_MAX_LEN',
      `return (${extractFunctionDecl(masked, sourceText, 'isValidSessionId')})`)(SESSION_ID_MAX_LEN))
  const capSessionMap = step('抽 capSessionMap', () =>
    new Function(`return (${extractFunctionDecl(masked, sourceText, 'capSessionMap')})`)())
  const isInternalBackfillRequest = step('抽 isInternalBackfillRequest', () =>
    new Function('BACKFILL_AUTH_HEADER', 'timingSafeEqual',
      `return (${extractFunctionDecl(masked, sourceText, 'isInternalBackfillRequest')})`)(BACKFILL_AUTH_HEADER, timingSafeEqual))
  const TOPIC_WHITELIST = step('抽 TOPIC_WHITELIST', () => extractArray(masked, sourceText, 'TOPIC_WHITELIST'))
  const markerHelpers = step('抽标记清洗函数', () => new Function('TOPIC_WHITELIST', `
    const SUMMARY_MAX = 35
    const KEYWORDS_MAX = 8
    ${extractFunctionDecl(masked, sourceText, 'stripParamTail')}
    ${extractFunctionDecl(masked, sourceText, 'sanitizeTopic')}
    ${extractFunctionDecl(masked, sourceText, 'sanitizeSummary')}
    ${extractFunctionDecl(masked, sourceText, 'sanitizeKeywords')}
    return { sanitizeTopic, sanitizeSummary, sanitizeKeywords, stripParamTail }
  `)(TOPIC_WHITELIST))
  const reHead = 'const MEM_MARKER_RE = '
  const reAt = sourceText.indexOf(reHead)
  if (reAt < 0) throw new Error('找不到 MEM_MARKER_RE')
  const reLineEnd = sourceText.indexOf('\n', reAt)
  const MEM_MARKER_RE = step('抽 MEM_MARKER_RE', () =>
    new Function(`return (${sourceText.slice(reAt + reHead.length, reLineEnd).trim()})`)())

  const LOG_PARAMS = [
    'diag', 'json', 'dbStoreExists', 'readBody', 'sanitizeTopic', 'TOPIC_WHITELIST',
    'sanitizeSummary', 'sanitizeKeywords', 'isDirectoryPath', 'store', 'readStateSync',
    'noteMigrateWindowWrite', 'dbStore', 'turnActivity', 'logRouteHits', 'turnLogWrites',
    'currentTurn', 'readHeartbeat', 'countHeartbeat', 'isHeartbeatLast',
    'classifyLogRouteError', 'validateLogScopeName', 'isValidSessionId',
    'isInternalBackfillRequest', 'capSessionMap', 'SESSION_STATE_LIMIT', 'BACKFILL_NONCE',
  ]
  const makeLog = new Function(...LOG_PARAMS, `"use strict";\n${helperExpr}\nreturn (${logHandlerExpr})`)
  const MARKER_PARAMS = [
    'diag', 'text', 'MEM_MARKER_RE', 'sanitizeTopic', 'sanitizeSummary', 'sanitizeKeywords',
    'stripParamTail', 'dbStoreExists', 'dbStore', 'projectKey', 'logger', 'session',
    'turnActivity', 'currentTurn', 'turnLogWrites', 'logRouteHits', 'noteMigrateWindowWrite',
    'recordTurnLogWrite',
  ]
  const makeMarker = new Function(...MARKER_PARAMS, `"use strict";\n${helperExpr}\n${markerFragment}`)
  const APPEND_PARAMS = [
    'diag', 'dbStoreExists', 'dbStore', 'store', 'noteMigrateWindowWrite',
    'currentTurn', 'turnActivity', 'turnLogWrites', 'logRouteHits',
    'isValidSessionId', 'capSessionMap', 'SESSION_STATE_LIMIT',
  ]
  const makeAppend = new Function(...APPEND_PARAMS,
    `"use strict";\n${helperExpr}\nreturn (words, invocation, cwd) => (async (action) => { ${appendBlock} })('append')`)
  const makeTurnEnd = new Function(
    'diag', 'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'turnLogWrites', 'logRouteHits',
    'collectTurnTexts', 'store', 'readStateSync', 'enqueueBackfill', 'backfillQueue',
    'backfillBusy', 'pumpBackfill', 'setTimeout', 'logger', 'validateLogScopeName',
    'cleanupSessionTurnState',
    `"use strict";\nreturn async (session, event) => ${turnEndBody}`,
  )

  eq('抽取前提：真实 recordTurnLogWrite / /log / 标记片段 / turn/end 都在',
    helperExpr.length > 200 && logHandlerExpr.length > 1000 && markerFragment.length > 1000 &&
    appendBlock.length > 500 && turnEndBody.length > 500,
    `长度 ${helperExpr.length}/${logHandlerExpr.length}/${markerFragment.length}/${appendBlock.length}/${turnEndBody.length}`)

  /** 每场景一套全新假状态（绝不复用，避免串场景）。 */
  function fresh() {
    return {
      diags: [],
      turnActivity: new Map(),
      logRouteHits: new Map(),
      turnLogWrites: new Map(),
      currentTurn: new Map(),
      enqueued: [],
      appendCalls: [],
    }
  }
  const diagOf = (st) => (name, payload) => st.diags.push([name, payload ?? null])
  const namesOf = (st) => st.diags.map((d) => d[0])
  const diagsNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])

  const defaultAppend = (st) => (scope, text) => {
    const id = 100 + st.appendCalls.length
    st.appendCalls.push({ scope, text })
    return { id, project: scope, bytes: text.length, summary: 'A06 摘要' }
  }

  async function callLog(st, opts = {}) {
    const {
      sid = SID1,
      turn = null,
      body = {},
      appendLog = null,
      dbStoreExists = true,
      headers = {},
    } = opts
    if (sid !== null && turn !== null) st.currentTurn.set(sid, turn)
    const reqBody = {
      text: 'A06 /log 正文',
      scope: 'a06-probe',
      topic: '开发日志',
      ...(sid === null ? {} : { sessionId: sid }),
      ...body,
    }
    const out = { status: null, payload: null }
    const json = (_res, status, payload) => { out.status = status; out.payload = payload }
    const dbStore = { appendLog: appendLog ?? defaultAppend(st) }
    const handler = makeLog(
      diagOf(st), json, () => dbStoreExists, async () => reqBody,
      markerHelpers.sanitizeTopic, TOPIC_WHITELIST,
      markerHelpers.sanitizeSummary, markerHelpers.sanitizeKeywords,
      async () => false,
      { resolveProjectKey: () => ({ key: 'a06-probe', scope: 'a06-probe' }) },
      () => ({ projects: { 'a06-probe': { name: 'a06-probe' } } }),
      () => {}, dbStore,
      st.turnActivity, st.logRouteHits, st.turnLogWrites, st.currentTurn,
      () => '', () => 0, () => false,
      () => ({ status: 400, retryable: false }),
      validateLogScopeName,
      isValidSessionId,
      isInternalBackfillRequest,
      capSessionMap,
      SESSION_STATE_LIMIT,
      A06_TEST_NONCE,
    )
    await handler({ method: 'POST', headers }, {})
    return out
  }

  function callMarker(st, opts = {}) {
    const { sid = SID1, turn = null, text = null } = opts
    if (sid !== null && turn !== null) st.currentTurn.set(sid, turn)
    const markerText = text ?? [
      '<!--mem-log topic=开发日志 summary=A06 标记通道 keywords=A06',
      'A06 标记通道正文',
      '-->',
    ].join('\n')
    makeMarker(
      diagOf(st), markerText, MEM_MARKER_RE,
      markerHelpers.sanitizeTopic, markerHelpers.sanitizeSummary,
      markerHelpers.sanitizeKeywords, markerHelpers.stripParamTail,
      () => true, { appendLog: defaultAppend(st) }, 'a06-probe', {},
      { id: sid },
      st.turnActivity, st.currentTurn, st.turnLogWrites, st.logRouteHits,
      () => false, // A03：重放账 stub（窗口闸恒关）
    )
  }

  /** 用真实 /memory append 分支跑一次，返回 { r, appendCalls }。 */
  function callAppend(st, opts = {}) {
    const { sid = null, words = ['A06', '/memory', 'append', '正文'] } = opts
    const invocation = {
      agent: { session: { ...(sid !== null ? { id: sid } : {}), header: { cwd: 'C:\\fake\\a06-probe' } } },
    }
    const fn = makeAppend(
      diagOf(st), () => true, { appendLog: defaultAppend(st) },
      { readState: async () => ({}), resolveProjectKey: () => ({ key: 'a06-probe', scope: 'a06-probe' }) },
      () => {},
      st.currentTurn, st.turnActivity, st.turnLogWrites, st.logRouteHits,
      isValidSessionId, capSessionMap, SESSION_STATE_LIMIT,
    )
    return fn(words, invocation, 'C:\\fake\\a06-probe').then((r) => ({ r, appendCalls: st.appendCalls }))
  }

  async function callTurnEnd(st, opts = {}) {
    const { sid = SID1, turn = 3, userText = '用户这一轮的话' } = opts
    const turnEnd = makeTurnEnd(
      diagOf(st), new Map(), 'FATFISH_STEER_GUARD_KEY',
      st.turnLogWrites, st.logRouteHits,
      () => ({ userText, assistantText: '助手回复' }),
      { resolveProjectKey: () => ({ key: 'a06-probe', scope: 'a06-probe' }) },
      () => ({ projects: { 'a06-probe': { name: 'a06-probe', cwd: 'C:\\fake\\a06-probe' } } }),
      (task) => { st.enqueued.push(task); return true },
      [], false, () => {}, () => ({ unref() {} }), {}, validateLogScopeName,
      () => {},
    )
    await turnEnd({ id: sid, header: { cwd: 'C:\\fake\\a06-probe' } }, { type: 'turn/end', data: { turn } })
    return { enqueued: st.enqueued, checkDiag: diagsNamed(st, 'backfill-check')[0] ?? null }
  }

  // ============================================================
  // S1：标记通道写成功 → turnLogWrites 记上本轮 → turn/end 不补记
  // ============================================================
  {
    const st = fresh()
    callMarker(st, { sid: SID1, turn: 3 })
    eq('S1：标记通道真实 appendLog 落库 1 条', st.appendCalls.length === 1, String(st.appendCalls.length))
    eq('S1：turnLogWrites 记上本轮写入 {turn:3,writes:1}',
      st.turnLogWrites.get(SID1)?.turn === 3 && st.turnLogWrites.get(SID1)?.writes === 1,
      JSON.stringify(st.turnLogWrites.get(SID1) ?? null))
    eq('S1：turnActivity.wroteLog = true（保 writeFailStreak 语义）',
      st.turnActivity.get(SID1)?.wroteLog === true,
      JSON.stringify(st.turnActivity.get(SID1) ?? null))
    eq('S1：标记通道不递增 logRouteHits（语义仍是 /log 调用次数）',
      st.logRouteHits.has(SID1) === false, JSON.stringify([...st.logRouteHits]))
    const te = await callTurnEnd(st, { sid: SID1, turn: 3 })
    eq('S1：turn/end 判定 wroteCount=1', te.checkDiag?.wroteCount === 1, JSON.stringify(te.checkDiag))
    eq('S1：标记写入后不补记（enqueue=0，无重复条目）', te.enqueued.length === 0, String(te.enqueued.length))
  }

  // ============================================================
  // S2：/log 同轮多次 + 轮次变更重置
  // ============================================================
  {
    const st = fresh()
    const r1 = await callLog(st, { sid: SID2, turn: 4 })
    const r2 = await callLog(st, { sid: SID2, turn: 4 })
    eq('S2：两次 /log 均 200', r1.status === 200 && r2.status === 200, `${r1.status}/${r2.status}`)
    eq('S2：同一轮 writes=2', st.turnLogWrites.get(SID2)?.writes === 2,
      JSON.stringify(st.turnLogWrites.get(SID2) ?? null))
    eq('S2：响应 turnOfLog / turnWrites 兼容（4 / 2）',
      r2.payload?.turn === 4 && r2.payload?.turnWrites === 2,
      JSON.stringify({ turn: r2.payload?.turn, turnWrites: r2.payload?.turnWrites }))
    eq('S2：log-same-turn-multi 恰 1 次且带 via=log',
      diagsNamed(st, 'log-same-turn-multi').length === 1 && diagsNamed(st, 'log-same-turn-multi')[0]?.via === 'log',
      JSON.stringify(diagsNamed(st, 'log-same-turn-multi')))
    eq('S2：/log 的 logRouteHits=2（尝试次数，诊断用）', st.logRouteHits.get(SID2) === 2,
      String(st.logRouteHits.get(SID2)))
    const r3 = await callLog(st, { sid: SID2, turn: 5 })
    eq('S2：轮次变更后计数重置为 {turn:5,writes:1}，不串轮',
      st.turnLogWrites.get(SID2)?.turn === 5 && st.turnLogWrites.get(SID2)?.writes === 1,
      JSON.stringify(st.turnLogWrites.get(SID2) ?? null))
    eq('S2：新一轮不重复打 log-same-turn-multi',
      diagsNamed(st, 'log-same-turn-multi').length === 1 && r3.payload?.turnWrites === 1,
      JSON.stringify(diagsNamed(st, 'log-same-turn-multi')))
  }

  // ============================================================
  // S3：/log 无 sid → 不抛错、不建键、不污染其它 sid、可观测
  // ============================================================
  {
    const st = fresh()
    st.turnActivity.set('other', { writes: 1, wroteMemory: false, wroteLog: false })
    st.logRouteHits.set('other', 7)
    st.turnLogWrites.set('other', { turn: 1, writes: 1 })
    st.currentTurn.set('other', 1)
    const out = await callLog(st, { sid: null, turn: null })
    eq('S3：缺 sid 仍 200，不抛错', out.status === 200, String(out.status))
    eq('S3：四个按会话 Map 均未新建键（size 全为 1，只有 other）',
      st.turnActivity.size === 1 && st.logRouteHits.size === 1 &&
      st.turnLogWrites.size === 1 && st.currentTurn.size === 1 &&
      st.turnActivity.has('other') && !st.turnActivity.has(''),
      JSON.stringify({
        activity: [...st.turnActivity.keys()], hits: [...st.logRouteHits.keys()],
        writes: [...st.turnLogWrites.keys()], turns: [...st.currentTurn.keys()],
      }))
    eq('S3：其它 sid 的记账值原封不动',
      st.turnActivity.get('other').wroteLog === false &&
      st.logRouteHits.get('other') === 7 &&
      st.turnLogWrites.get('other').writes === 1,
      JSON.stringify([st.turnActivity.get('other'), st.logRouteHits.get('other'), st.turnLogWrites.get('other')]))
    eq('S3：输出 log-no-sid 诊断（可观测）', diagsNamed(st, 'log-no-sid').length === 1,
      JSON.stringify(namesOf(st)))
  }

  // ============================================================
  // S4：补记写入不污染当前轮/下一轮，下一轮真实漏记仍入队
  // ============================================================
  {
    const st = fresh()
    st.currentTurn.set(SID4, 6)
    st.turnLogWrites.set(SID4, { turn: 6, writes: 0 })
    const out = await callLog(st, {
      sid: SID4,
      turn: 6,
      headers: { [BACKFILL_AUTH_HEADER]: A06_TEST_NONCE },
    })
    eq('S4：补记 /log 仍 200 落库', out.status === 200 && st.appendCalls.length === 1, String(out.status))
    eq('S4：补记不置 turnActivity.wroteLog', st.turnActivity.size === 0,
      JSON.stringify([...st.turnActivity]))
    eq('S4：补记不推进当前轮 turnLogWrites', st.turnLogWrites.get(SID4)?.writes === 0,
      JSON.stringify(st.turnLogWrites.get(SID4) ?? null))
    eq('S4：补记不涨 logRouteHits', st.logRouteHits.size === 0,
      JSON.stringify([...st.logRouteHits]))
    eq('S4：保留 log-from-backfill 审计诊断（D07：内部 nonce 补记）',
      diagsNamed(st, 'log-from-backfill').length === 1, JSON.stringify(namesOf(st)))

    // 下一轮（turn=7）真实漏记，且补记在下一轮进行中又落了一次
    st.currentTurn.set(SID4, 7)
    st.turnLogWrites.set(SID4, { turn: 7, writes: 0 })
    await callLog(st, {
      sid: SID4,
      turn: 7,
      headers: { [BACKFILL_AUTH_HEADER]: A06_TEST_NONCE },
    })
    const te = await callTurnEnd(st, { sid: SID4, turn: 7 })
    eq('S4：补记自身不污染下一轮 → 真实漏记仍入队', te.enqueued.length === 1 && te.enqueued[0].turn === 7,
      JSON.stringify(te.enqueued.map((t) => t.key)))
  }

  // ============================================================
  // S5：/log 尝试过但失败（4xx）→ 未记 turnLogWrites → 仍入队补记
  // ============================================================
  {
    const st = fresh()
    st.currentTurn.set(SID5, 8)
    // 模拟「调用过 /log 但没写成功」留下的尝试痕迹（诊断量，不是写入凭据）
    st.logRouteHits.set(SID5, 3)
    const out = await callLog(st, { sid: SID5, turn: 8, body: { scope: '', cwd: '' } })
    eq('S5：4xx 拒绝（未落库）', out.status === 400 && st.appendCalls.length === 0,
      `${out.status} append=${st.appendCalls.length}`)
    eq('S5：失败写入未记 turnLogWrites', st.turnLogWrites.has(SID5) === false,
      JSON.stringify(st.turnLogWrites.get(SID5) ?? null))
    const te = await callTurnEnd(st, { sid: SID5, turn: 8 })
    eq('S5：routeHits=3 仍读取写进 backfill-check 诊断',
      te.checkDiag?.routeHits === 3 && te.checkDiag?.wroteCount === 0,
      JSON.stringify(te.checkDiag))
    eq('S5：判定只看写入凭据，不看尝试次数 → 入队补记',
      te.enqueued.length === 1, JSON.stringify(te.enqueued.map((t) => t.key)))
  }

  // ============================================================
  // S6：标记通道 + /log 同一轮混用 → writes 累加、不重复补记
  // ============================================================
  {
    const st = fresh()
    await callLog(st, { sid: SID6, turn: 9 })
    callMarker(st, { sid: SID6, turn: 9 })
    eq('S6：/log 1 次 + 标记 1 次 → turnLogWrites.writes=2（按通道累加）',
      st.turnLogWrites.get(SID6)?.turn === 9 && st.turnLogWrites.get(SID6)?.writes === 2,
      JSON.stringify(st.turnLogWrites.get(SID6) ?? null))
    eq('S6：turnActivity.wroteLog=true', st.turnActivity.get(SID6)?.wroteLog === true, '')
    eq('S6：logRouteHits 仍只记 /log 的 1 次', st.logRouteHits.get(SID6) === 1,
      String(st.logRouteHits.get(SID6)))
    eq('S6：log-same-turn-multi 恰 1 次且带 via=marker',
      diagsNamed(st, 'log-same-turn-multi').length === 1 &&
      diagsNamed(st, 'log-same-turn-multi')[0]?.via === 'marker',
      JSON.stringify(diagsNamed(st, 'log-same-turn-multi')))
    const te = await callTurnEnd(st, { sid: SID6, turn: 9 })
    eq('S6：混用后不重复补记（enqueue=0）', te.enqueued.length === 0, String(te.enqueued.length))
  }

  // ============================================================
  // S7：一条 assistant 消息含 2 个标记 → 按 markerWritten 累加（不是固定 1）
  // ============================================================
  {
    const st = fresh()
    callMarker(st, {
      sid: SID7,
      turn: 10,
      text: [
        '<!--mem-log topic=开发日志 summary=第一条 keywords=A06',
        '第一条标记正文',
        '-->',
        '<!--mem-log topic=开发日志 summary=第二条 keywords=A06',
        '第二条标记正文',
        '-->',
      ].join('\n'),
    })
    eq('S7：两个标记都真实落库', st.appendCalls.length === 2, String(st.appendCalls.length))
    eq('S7：按实际写入数累加 writes=2（markerWritten 计数）',
      st.turnLogWrites.get(SID7)?.turn === 10 && st.turnLogWrites.get(SID7)?.writes === 2,
      JSON.stringify(st.turnLogWrites.get(SID7) ?? null))
    eq('S7：writes>1 打 log-same-turn-multi（via=marker）',
      diagsNamed(st, 'log-same-turn-multi').length === 1 &&
      diagsNamed(st, 'log-same-turn-multi')[0]?.via === 'marker',
      JSON.stringify(diagsNamed(st, 'log-same-turn-multi')))
    const te = await callTurnEnd(st, { sid: SID7, turn: 10 })
    eq('S7：多标记轮次不补记（enqueue=0）', te.enqueued.length === 0, String(te.enqueued.length))
  }

  // ============================================================
  // S8（R17/A06）：/memory append 真实会话成功写库 → 统一记账入口递增
  // ============================================================
  {
    const st = fresh()
    st.currentTurn.set(SID1, 11)
    st.turnLogWrites.set(SID1, { turn: 11, writes: 0 })
    const { r, appendCalls } = await callAppend(st, { sid: SID1 })
    eq('S8：/memory append 成功写库 1 条',
      r?.kind === 'success' && appendCalls.length === 1 && appendCalls[0].scope === 'a06-probe',
      JSON.stringify({ r, appendCalls }))
    eq('S8：turnLogWrites 递增为 {turn:11,writes:1}',
      st.turnLogWrites.get(SID1)?.turn === 11 && st.turnLogWrites.get(SID1)?.writes === 1,
      JSON.stringify(st.turnLogWrites.get(SID1) ?? null))
    eq('S8：turnActivity.wroteLog = true',
      st.turnActivity.get(SID1)?.wroteLog === true,
      JSON.stringify(st.turnActivity.get(SID1) ?? null))
    eq('S8：不误增 logRouteHits（/memory append 不是 /log 路由）',
      st.logRouteHits.has(SID1) === false, JSON.stringify([...st.logRouteHits]))
    eq('S8：同轮仅 1 次写入，不打 log-same-turn-multi',
      diagsNamed(st, 'log-same-turn-multi').length === 0, JSON.stringify(namesOf(st)))
    const te = await callTurnEnd(st, { sid: SID1, turn: 11 })
    eq('S8：turn/end 判定 wroteCount=1', te.checkDiag?.wroteCount === 1, JSON.stringify(te.checkDiag))
    eq('S8：/memory append 成功后不补记（enqueue=0）', te.enqueued.length === 0, String(te.enqueued.length))
  }

  // ============================================================
  // S9：/memory append 与 /log 同轮混用 → 共用入口累加
  // ============================================================
  {
    const st = fresh()
    st.currentTurn.set(SID2, 12)
    st.turnLogWrites.set(SID2, { turn: 12, writes: 0 })
    await callAppend(st, { sid: SID2 })
    await callLog(st, { sid: SID2, turn: 12 })
    eq('S9：/memory append + /log 同轮 writes=2',
      st.turnLogWrites.get(SID2)?.turn === 12 && st.turnLogWrites.get(SID2)?.writes === 2,
      JSON.stringify(st.turnLogWrites.get(SID2) ?? null))
    eq('S9：logRouteHits 仍只记 /log 的 1 次', st.logRouteHits.get(SID2) === 1,
      String(st.logRouteHits.get(SID2)))
    eq('S9：log-same-turn-multi 恰 1 次且带 via=log',
      diagsNamed(st, 'log-same-turn-multi').length === 1 &&
      diagsNamed(st, 'log-same-turn-multi')[0]?.via === 'log',
      JSON.stringify(diagsNamed(st, 'log-same-turn-multi')))
    const te = await callTurnEnd(st, { sid: SID2, turn: 12 })
    eq('S9：混用后不重复补记（enqueue=0）', te.enqueued.length === 0, String(te.enqueued.length))
  }

  // ============================================================
  // S10：/memory append 未知/伪造 sid → 照常落库但不建任何 Map 键、不记账
  // ============================================================
  {
    const st = fresh()
    st.currentTurn.set('other', 1)
    st.turnLogWrites.set('other', { turn: 1, writes: 0 })
    st.turnActivity.set('other', { writes: 0, wroteMemory: false, wroteLog: false })
    st.logRouteHits.set('other', 3)
    const fakeSid = 'session-11111111-1111-4111-8111-111111111111'
    const { r, appendCalls } = await callAppend(st, { sid: fakeSid })
    eq('S10：未知 sid 仍正常落库（不丢记忆）',
      r?.kind === 'success' && appendCalls.length === 1, JSON.stringify({ r, appendCalls }))
    eq('S10：未知 sid 不创建任何 Map 键（size 全为 1，只有 other）',
      st.turnActivity.size === 1 && st.logRouteHits.size === 1 &&
      st.turnLogWrites.size === 1 && st.currentTurn.size === 1 &&
      !st.turnActivity.has(fakeSid) && !st.turnLogWrites.has(fakeSid) &&
      !st.logRouteHits.has(fakeSid) && !st.currentTurn.has(fakeSid),
      JSON.stringify({
        activity: [...st.turnActivity.keys()], hits: [...st.logRouteHits.keys()],
        writes: [...st.turnLogWrites.keys()], turns: [...st.currentTurn.keys()],
      }))
    eq('S10：留 log-sid-rejected 诊断（reason=unknown-session）',
      diagsNamed(st, 'log-sid-rejected').length === 1 &&
      diagsNamed(st, 'log-sid-rejected')[0]?.reason === 'unknown-session',
      JSON.stringify(diagsNamed(st, 'log-sid-rejected')))
    eq('S10：其它 sid 的记账原封不动',
      st.turnActivity.get('other').wroteLog === false &&
      st.turnLogWrites.get('other').writes === 0 && st.logRouteHits.get('other') === 3, '')

    const st2 = fresh()
    const { r: r2, appendCalls: calls2 } = await callAppend(st2, { sid: 'fake-sid-not-uuid' })
    eq('S10b：非法格式 sid 仍正常落库',
      r2?.kind === 'success' && calls2.length === 1, JSON.stringify(r2))
    eq('S10b：非法格式 sid 不建键 + log-sid-rejected{reason:invalid-format}',
      st2.turnActivity.size === 0 && st2.turnLogWrites.size === 0 &&
      st2.logRouteHits.size === 0 && st2.currentTurn.size === 0 &&
      diagsNamed(st2, 'log-sid-rejected')[0]?.reason === 'invalid-format',
      JSON.stringify(namesOf(st2)))
  }

  // ============================================================
  // S11：/memory append 无 sid → 不建键、打 log-no-sid
  // ============================================================
  {
    const st = fresh()
    st.turnActivity.set('other', { writes: 1, wroteMemory: false, wroteLog: false })
    st.turnLogWrites.set('other', { turn: 1, writes: 1 })
    st.currentTurn.set('other', 1)
    const { r, appendCalls } = await callAppend(st, { sid: undefined })
    eq('S11：无 sid 仍正常落库且返回 success',
      r?.kind === 'success' && appendCalls.length === 1, JSON.stringify(r))
    eq('S11：无 sid 不新建任何 Map 键',
      st.turnActivity.size === 1 && st.turnLogWrites.size === 1 &&
      st.logRouteHits.size === 0 && st.currentTurn.size === 1 &&
      !st.turnActivity.has('') && !st.turnLogWrites.has(''),
      JSON.stringify({ activity: [...st.turnActivity.keys()], writes: [...st.turnLogWrites.keys()] }))
    eq('S11：输出 log-no-sid 诊断（via=memory-append）',
      diagsNamed(st, 'log-no-sid').length === 1 &&
      diagsNamed(st, 'log-no-sid')[0]?.via === 'memory-append',
      JSON.stringify({ r, names: namesOf(st), noSid: diagsNamed(st, 'log-no-sid') }))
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
if (real) console.log(`  真实源码：${real.length} 条断言，红 ${real.filter((r) => !r.ok).length} 条`)

// ============================================================
console.log('\n=== ① 变异自证：临时目录副本改回旧行为，每次必须红 ≥1 ===\n')

const MUTANTS = [
  {
    id: 'M1',
    label: '标记通道不更新 turnLogWrites（改回旧行为）',
    from: "recordTurnLogWrite(sKey, currentTurn.get(sKey), { via: 'marker', count: markerWritten })",
    to: "const rec = turnActivity.get(sKey) ?? { writes: 0, wroteMemory: false, wroteLog: false }; rec.wroteLog = true; turnActivity.set(sKey, rec)",
  },
  {
    id: 'M2',
    label: '/log 不调用统一入口（只置 wroteLog）',
    from: `const accounted = recordTurnLogWrite(sid, currentTurn.get(sid), {
                  via: 'log',
                  count: 1,
                  logId: r.id,
                })`,
    to: `const accounted = { turnOfLog: null, turnWrites: null }
                const rec = turnActivity.get(sid) ?? { writes: 0, wroteMemory: false, wroteLog: false }
                rec.wroteLog = true
                turnActivity.set(sid, rec)`,
  },
  {
    id: 'M3',
    label: 'turn/end 仍用 routeHits>0 跳过补记',
    from: 'if (wroteCount > 0) {',
    to: 'if (wroteCount > 0 || routeHits > 0) {',
  },
  {
    id: 'M4',
    label: '补记写入落进统一入口（污染主会话轮次）',
    from: "if (!fromBackfill) {\n              const sidFormatBad = sid !== '' && !isValidSessionId(sid)",
    to: "if (true) {\n              const sidFormatBad = sid !== '' && !isValidSessionId(sid)",
  },
  {
    id: 'M5',
    label: '计数遇到 turn 变更不重置（串轮）',
    from: 'if (counter === undefined || counter.turn !== turn) {',
    to: 'if (counter === undefined) {',
  },
  {
    id: 'M6',
    label: '标记通道按 1 条记账而非 markerWritten',
    from: "{ via: 'marker', count: markerWritten }",
    to: "{ via: 'marker', count: 1 }",
  },
  {
    id: 'M7',
    label: '/memory append 写库后不调统一记账入口（R17/A06 修复前形态）',
    from: `                      recordTurnLogWrite(sid, currentTurn.get(sid), {
                        via: 'memory-append',
                        count: 1,
                        logId: r.id,
                      })`,
    to: '                      void 0',
  },
  {
    id: 'M8',
    label: '/memory append 会话守卫恒真（未知/伪造 sid 也能建键）',
    from: `                    const sidKnown = !sidFormatBad &&
                      (currentTurn.has(sid) || turnLogWrites.has(sid) || turnActivity.has(sid))`,
    to: '                    const sidKnown = true',
  },
]

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a06-turn-accounting-'))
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
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
