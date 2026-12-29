/**
 * B17 回归：按会话/按轮 Map 的生命周期清理（2026-12-28）。
 *
 * ## 守的缺陷
 *
 * `currentTurn` / `turnLogWrites` / `writeFailStreak` / `turnStartedAt` /
 * `turnActivity` / `turnTextSnapshots` 只增不删；长驻进程随会话/轮次无限增长。
 * `turnActivity` 只按 sid 分键，取消/abort 轮可能没有 `turn-stopping`（甚至
 * 没有 `turn/end`），残留的 `wroteLog=true` 会把下一轮判成「已写」，
 * `writeFailStreak` 被错误清零，真实漏记被抹掉。
 *
 * ## 本次实现的口径
 *
 *   · `turnActivity` 仍是 sid 键（A06/C26 契约不变）；freshness 靠：
 *     - `agent/pre-step` 进入新一轮（prev !== turn）先清理旧残留再建新账；
 *     - `agent/turn-stopping` 发现 prev !== turn（该轮没进 pre-step）先清理；
 *     - `turn/end` 所有早退分支之前清本轮键；`session/disposed` 会话级全清。
 *   · `writeFailStreak` 是跨轮计数，turn/end/pre-step 必须保留（`keepFailStreak`），
 *     只在 `session/disposed` 删除 + 所有写入点 `capSessionMap` 上界。
 *   · `turnTextSnapshots`（B14 遗留）也在 turn/end / 新轮 pre-step / 会话销毁清。
 *
 * ## 判据
 *
 * 全部从源码抽真实函数/回调体执行（不抄逻辑）：cleanupSessionTurnState、
 * recordTurnLogWrite、collectTurnTexts、agent/pre-step、agent/turn-stopping、
 * turn/end、session/disposed。第 ② 段在系统临时目录的 index.js 副本上做
 * 变异自证（每个变异必须让至少一条断言变红），结束清理临时文件。
 * 全程不碰 `D:\dsh-fatfishdream-memory`、不写 `memory.db`、不动 `policy.md`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

/** 抽出某个 safeOn(event, ...) 回调的 `{ ... }` 函数体文本。 */
function extractHandlerBody(masked, src, eventLiteral, anchor) {
  let at
  if (anchor !== undefined) {
    const anchorAt = src.indexOf(anchor)
    if (anchorAt < 0) throw new Error(`找不到锚点：${anchor}`)
    at = src.lastIndexOf(eventLiteral, anchorAt)
  } else {
    at = src.indexOf(eventLiteral)
  }
  if (at < 0) throw new Error(`源码里找不到 ${eventLiteral}`)
  const arrow = masked.indexOf('=>', at)
  if (arrow < 0) throw new Error(`${eventLiteral} 回调找不到箭头`)
  const open = masked.indexOf('{', arrow)
  if (open < 0) throw new Error(`${eventLiteral} 回调找不到函数体`)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${eventLiteral} 回调括号没配对`)
  return src.slice(open, end + 1)
}

const MAP_NAMES = [
  'currentTurn',
  'turnLogWrites',
  'turnActivity',
  'turnStartedAt',
  'turnTextSnapshots',
  'logRouteHits',
  'writeFailStreak',
  'fatfishSteerGuard',
]

const SID_A = 'session-11111111-1111-4111-8111-111111111111'
const SID_B = 'session-22222222-2222-4222-8222-222222222222'
const SID_C = 'session-33333333-3333-4333-8333-333333333333'
const SID_D = 'session-44444444-4444-4444-8444-444444444444'
const SID_E = 'session-55555555-5555-4555-8555-555555555555'
const GUARD_KEY = 'test-fatfish-steer-guard'
const GUARD_PREFIX = `${GUARD_KEY}:`

function userEvent(seq, text, kind = 'user') {
  return {
    type: 'user/message',
    seq,
    data: { message: { source: { kind }, content: [{ type: 'text', text }] } },
  }
}
function assistantEvent(seq, turn, text) {
  return {
    type: 'assistant/message',
    seq,
    data: { turn, step: 1, message: { content: [{ type: 'text', text }] } },
  }
}
function makeSession(id, seq, events = []) {
  return {
    id,
    seq,
    header: { cwd: 'C:\\b17-proj' },
    snapshotEvents() { return events },
  }
}

/**
 * 对给定 index.js 源码文本跑整套 B17 行为断言。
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
  const helperExpr = step('抽 cleanupSessionTurnState', () =>
    extractFunctionDecl(masked, sourceText, 'cleanupSessionTurnState'))
  const capMapsExpr = step('抽 capSessionTurnMaps', () =>
    extractFunctionDecl(masked, sourceText, 'capSessionTurnMaps'))
  const capExpr = step('抽 capSessionMap', () =>
    extractFunctionDecl(masked, sourceText, 'capSessionMap'))
  const recordExpr = step('抽 recordTurnLogWrite', () =>
    extractFunctionDecl(masked, sourceText, 'recordTurnLogWrite'))
  const collectExpr = step('抽 collectTurnTexts', () =>
    extractConstExpr(masked, sourceText, 'collectTurnTexts'))
  const preStepBody = step('抽 agent/pre-step', () =>
    extractHandlerBody(masked, sourceText, "safeOn('agent/pre-step'"))
  const stopBody = step('抽 agent/turn-stopping', () =>
    extractHandlerBody(masked, sourceText, "safeOn('agent/turn-stopping'"))
  const turnEndBody = step('抽 turn/end', () =>
    extractHandlerBody(masked, sourceText, "safeOn('session/event'", "diag('backfill-check', { turn, wroteCount, routeHits"))
  const disposedBody = step('抽 session/disposed', () =>
    extractHandlerBody(masked, sourceText, "safeOn('session/disposed'"))
  const SESSION_STATE_LIMIT = step('抽 SESSION_STATE_LIMIT', () =>
    Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN))

  eq('抽取前提：真实函数 / 回调和常量都在',
    helperExpr.length > 200 && capMapsExpr.length > 100 && preStepBody.length > 500 && stopBody.length > 1000 &&
    turnEndBody.length > 1000 && disposedBody.length > 50 && SESSION_STATE_LIMIT === 1024,
    `长度 ${helperExpr.length}/${capMapsExpr.length}/${preStepBody.length}/${stopBody.length}/${turnEndBody.length}/${disposedBody.length} 常量 ${SESSION_STATE_LIMIT}`)
  eq('源码：cleanupSessionTurnState 覆盖 8 个按会话 Map（含 writeFailStreak / fatfishSteerGuard / logRouteHits）',
    /currentTurn/.test(helperExpr) && /turnLogWrites/.test(helperExpr) && /turnActivity/.test(helperExpr) &&
    /turnStartedAt/.test(helperExpr) && /turnTextSnapshots/.test(helperExpr) &&
    /logRouteHits/.test(helperExpr) && /writeFailStreak/.test(helperExpr) && /fatfishSteerGuard/.test(helperExpr), '')
  eq('源码：pre-step 新一轮先 cleanup 再建新账', /cleanupSessionTurnState\(agentId,/.test(preStepBody))
  eq('源码：turn-stopping 兜底分支会 cleanup', /cleanupSessionTurnState\(sessionKey,/.test(stopBody))
  eq('源码：turn/end 调用 cleanup（覆盖早退分支）',
    /cleanupSessionTurnState\(sid,/.test(turnEndBody) && /if \(wroteCount > 0\)/.test(turnEndBody), '')
  eq('源码：session/disposed 回调调用 cleanup（会话级全清）',
    /cleanupSessionTurnState\(sid\)/.test(disposedBody), '')

  async function maybe(fn) {
    try { return await fn() } catch (e) { return { threw: String(e?.message ?? e) } }
  }

  const helperFactory = new Function(...MAP_NAMES, 'FATFISH_STEER_GUARD_KEY',
    `"use strict"; return (${helperExpr})`)
  const capFactory = new Function(`"use strict"; return (${capExpr})`)
  const capMapsFactory = new Function(
    'currentTurn', 'turnLogWrites', 'turnActivity', 'turnStartedAt',
    'turnTextSnapshots', 'logRouteHits', 'writeFailStreak',
    'capSessionMap', 'SESSION_STATE_LIMIT',
    `"use strict"; return (${capMapsExpr})`,
  )
  const recordFactory = new Function('diag', 'turnActivity', 'turnLogWrites',
    `"use strict"; return (${recordExpr})`)
  const collectFactory = new Function('turnTextSnapshots',
    `"use strict"; return (${collectExpr})`)

  function makeEnv() {
    const env = {
      currentTurn: new Map(),
      turnLogWrites: new Map(),
      turnActivity: new Map(),
      turnStartedAt: new Map(),
      turnTextSnapshots: new Map(),
      logRouteHits: new Map(),
      writeFailStreak: new Map(),
      fatfishSteerGuard: new Map(),
      FATFISH_STEER_GUARD_KEY: GUARD_KEY,
      SESSION_STATE_LIMIT,
      diags: [],
      enqueued: [],
      clock: 1_000_000,
      collectCalls: 0,
    }
    env.logger = { warn: (m) => env.diags.push(['logger-warn', String(m)]) }
    env.diag = (stage, detail) => env.diags.push([stage, detail ?? null])
    env.cap = capFactory()
    env.capMaps = capMapsFactory(
      env.currentTurn, env.turnLogWrites, env.turnActivity, env.turnStartedAt,
      env.turnTextSnapshots, env.logRouteHits, env.writeFailStreak,
      env.cap, SESSION_STATE_LIMIT,
    )
    env.cleanup = helperFactory(...MAP_NAMES.map((k) => env[k]), GUARD_KEY)
    env.record = recordFactory(env.diag, env.turnActivity, env.turnLogWrites)
    const collectRaw = collectFactory(env.turnTextSnapshots)
    env.collect = (...args) => { env.collectCalls++; return collectRaw(...args) }
    env.preStep = new Function(
      'diag', 'currentTurn', 'turnLogWrites', 'turnTextSnapshots', 'logger',
      'cleanupSessionTurnState', 'capSessionTurnMaps',
      `"use strict"; return async (payload, next) => ${preStepBody}`,
    )(
      env.diag, env.currentTurn, env.turnLogWrites, env.turnTextSnapshots, env.logger,
      env.cleanup, env.capMaps,
    )
    env.turnStopping = new Function(
      'diag', 'logger', 'readHeartbeat', 'planHiccupFix', 'safePushMessage',
      'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'WRITE_FAIL_NUDGE_ENABLED',
      'WRITE_FAIL_STREAK_LIMIT', 'writeFailStreak', 'turnActivity', 'turnStartedAt',
      'logRouteHits', 'turnLogWrites', 'currentTurn', 'turnTextSnapshots',
      'cleanupSessionTurnState', 'capSessionMap', 'SESSION_STATE_LIMIT',
      'lastInjectionBytes', 'lastInjectionHasWriteRule', 'Date',
      `"use strict"; return async ({ agent, turn }) => ${stopBody}`,
    )(
      env.diag, env.logger, () => '', () => [], () => false,
      env.fatfishSteerGuard, GUARD_KEY, false, 1,
      env.writeFailStreak, env.turnActivity, env.turnStartedAt,
      env.logRouteHits, env.turnLogWrites, env.currentTurn, env.turnTextSnapshots,
      env.cleanup, env.cap, SESSION_STATE_LIMIT,
      null, null, { now: () => env.clock },
    )
    env.turnEnd = new Function(
      'diag', 'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'turnLogWrites', 'logRouteHits',
      'collectTurnTexts', 'store', 'readStateSync', 'enqueueBackfill', 'backfillQueue',
      'backfillBusy', 'pumpBackfill', 'setTimeout', 'logger', 'validateLogScopeName',
      'cleanupSessionTurnState',
      `"use strict"; return async (session, event) => ${turnEndBody}`,
    )(
      env.diag, env.fatfishSteerGuard, GUARD_KEY, env.turnLogWrites, env.logRouteHits,
      env.collect,
      { resolveProjectKey: () => ({ key: 'proj-b17', scope: 'proj-b17' }) },
      () => ({ projects: { 'proj-b17': { name: 'proj-b17' } } }),
      (task) => { env.enqueued.push(task); return true },
      [], false, () => {},
      () => ({ unref() {} }),
      env.logger, () => true,
      env.cleanup,
    )
    env.disposed = new Function('cleanupSessionTurnState', 'logger',
      `"use strict"; return (session) => ${disposedBody}`,
    )(env.cleanup, env.logger)
    return env
  }

  async function callPreStep(env, { sid, turn, seq = 0, session }) {
    const sess = session ?? { id: sid, seq }
    if (session !== undefined) session.seq = seq
    let nextCalls = 0
    await env.preStep({ agent: { session: sess }, turn, step: 1 }, () => {
      nextCalls++
      return { kind: 'enter' }
    })
    return nextCalls
  }
  async function callTurnStopping(env, { sid, turn, agent }) {
    await env.turnStopping({ agent: agent ?? { session: { id: sid } }, turn })
  }
  async function callTurnEnd(env, { sid, turn, rawTurn, session, seq }) {
    const sess = session ?? {
      id: sid, header: { cwd: 'C:\\b17-proj' }, seq: seq ?? 0, snapshotEvents: () => [],
    }
    const before = env.diags.length
    await env.turnEnd(sess, {
      type: 'turn/end',
      data: { turn: rawTurn !== undefined ? rawTurn : turn },
      seq,
    })
    const checks = env.diags.slice(before).filter((d) => d[0] === 'backfill-check').map((d) => d[1])
    return checks[checks.length - 1] ?? null
  }
  const diagsNamed = (env, name) => env.diags.filter((d) => d[0] === name).map((d) => d[1])
  /** 一轮结束该被清掉的 Map（不含跨轮的 writeFailStreak）。 */
  const TURN_MAPS = ['currentTurn', 'turnLogWrites', 'turnActivity', 'turnStartedAt', 'turnTextSnapshots', 'logRouteHits']
  const clearOf = (env, sid) => TURN_MAPS.every((k) => env[k].has(sid) === false) &&
    env.fatfishSteerGuard.has(`${GUARD_PREFIX}${sid}`) === false
  const leakOf = (env, sid) => TURN_MAPS.filter((k) => env[k].has(sid)) .concat(
    env.fatfishSteerGuard.has(`${GUARD_PREFIX}${sid}`) ? ['fatfishSteerGuard'] : [])

  // ============================================================
  // S1：正常轮次（写过）→ turn/end 清掉本轮键；writeFailStreak 跨轮保留
  // ============================================================
  {
    const env = makeEnv()
    env.writeFailStreak.set(SID_A, 2)
    await callPreStep(env, { sid: SID_A, turn: 3, seq: 10 })
    env.turnStartedAt.set(SID_A, 123) // 模拟 tools/result 打点
    env.turnActivity.set(SID_A, { writes: 2, wroteMemory: false, wroteLog: false }) // 模拟工具调用计数
    env.logRouteHits.set(SID_A, 1)
    env.fatfishSteerGuard.set(`${GUARD_PREFIX}${SID_A}`, 3)
    env.record(SID_A, 3, { via: 'log', count: 1 })
    env.record(SID_A, 3, { via: 'marker', count: 1 })
    eq('S1 记账入口未回归：同轮两通道 → turnLogWrites {3,2}',
      env.turnLogWrites.get(SID_A)?.turn === 3 && env.turnLogWrites.get(SID_A)?.writes === 2,
      JSON.stringify(env.turnLogWrites.get(SID_A) ?? null))
    eq('S1 记账入口未回归：turnActivity.wroteLog=true（统一直写界面）',
      env.turnActivity.get(SID_A)?.wroteLog === true,
      JSON.stringify(env.turnActivity.get(SID_A) ?? null))
    await callTurnStopping(env, { sid: SID_A, turn: 3 })
    eq('S1 turn-stopping：写过 → writeFailStreak 清零',
      env.writeFailStreak.get(SID_A) === 0, JSON.stringify(env.writeFailStreak.get(SID_A)))
    eq('S1 turn-stopping 仍保留 currentTurn / turnLogWrites / turnTextSnapshots 给 turn/end',
      env.currentTurn.get(SID_A) === 3 && env.turnLogWrites.get(SID_A)?.turn === 3 &&
      env.turnTextSnapshots.get(SID_A)?.turn === 3,
      JSON.stringify({
        turn: env.currentTurn.get(SID_A),
        writes: env.turnLogWrites.get(SID_A) ?? null,
        snap: env.turnTextSnapshots.get(SID_A) ?? null,
      }))
    const te = await callTurnEnd(env, { sid: SID_A, turn: 3, seq: 20 })
    eq('S1 turn/end 判定 wroteCount=2（A06 补记判定不回归）',
      te?.wroteCount === 2 && te?.routeHits === 1, JSON.stringify(te))
    eq('S1 写过的轮次不补记（A06：无重复条目）', env.enqueued.length === 0,
      JSON.stringify(env.enqueued.map((t) => t.key)))
    eq('S1 turn/end 后本轮所有按轮 Map 键已清（含 turnTextSnapshots）',
      clearOf(env, SID_A), JSON.stringify(leakOf(env, SID_A)))
    eq('S1 writeFailStreak 是跨轮计数：turn/end 后仍保留（值为 0）',
      env.writeFailStreak.get(SID_A) === 0, JSON.stringify(env.writeFailStreak.get(SID_A) ?? null))
    eq('S1 正常路径无 logger 异常', diagsNamed(env, 'logger-warn').length === 0,
      JSON.stringify(env.diags.filter((d) => d[0] === 'logger-warn')))
  }

  // ============================================================
  // S2：正常轮次（没写，有真实用户文本）→ 仍入队补记，turnTextSnapshots 清
  // ============================================================
  {
    const env = makeEnv()
    env.writeFailStreak.set(SID_B, 1)
    const session = makeSession(SID_B, 10, [
      userEvent(12, 'B17 本轮用户原话'),
      assistantEvent(14, 4, 'B17 本轮回复'),
    ])
    await callPreStep(env, { sid: SID_B, turn: 4, seq: 10, session })
    session.seq = 20
    eq('S2 pre-step 记录本轮快照 {4,10}',
      JSON.stringify(env.turnTextSnapshots.get(SID_B)) === JSON.stringify({ turn: 4, fromSeq: 10 }),
      JSON.stringify(env.turnTextSnapshots.get(SID_B) ?? null))
    const te = await callTurnEnd(env, { sid: SID_B, turn: 4, session, seq: 20 })
    eq('S2 没写 → 补记入队 1 条（B14 文本取自本轮）',
      env.enqueued.length === 1 && env.enqueued[0]?.turn === 4 &&
      env.enqueued[0]?.userText === 'B17 本轮用户原话' &&
      env.enqueued[0]?.assistantText === 'B17 本轮回复',
      JSON.stringify(env.enqueued[0] ?? null))
    eq('S2 backfill-check wroteCount=0', te?.wroteCount === 0, JSON.stringify(te))
    eq('S2 turn/end 后本轮 Map 键已清（含 turnTextSnapshots）',
      clearOf(env, SID_B), JSON.stringify(leakOf(env, SID_B)))
    eq('S2 跨轮 writeFailStreak 仍保留（值 1）', env.writeFailStreak.get(SID_B) === 1,
      JSON.stringify(env.writeFailStreak.get(SID_B) ?? null))
    eq('S2 collectTurnTexts 真实执行 1 次（没被清理提前打断）',
      env.collectCalls === 1, String(env.collectCalls))
  }

  // ============================================================
  // S3：写过但未进 turn-stopping → turn/end 早退分支也必须清快照等键
  // ============================================================
  {
    const env = makeEnv()
    await callPreStep(env, { sid: SID_C, turn: 5, seq: 10 })
    env.record(SID_C, 5, { via: 'marker', count: 1 })
    const te = await callTurnEnd(env, { sid: SID_C, turn: 5, seq: 20 })
    eq('S3 wroteCount>0 早退分支：turn/end 判定=1', te?.wroteCount === 1, JSON.stringify(te))
    eq('S3 wroteCount>0 早退分支也清掉全部本轮键（含 turnTextSnapshots）',
      clearOf(env, SID_C), JSON.stringify(leakOf(env, SID_C)))
    eq('S3 没走到 collectTurnTexts（写了就不补）', env.collectCalls === 0, String(env.collectCalls))
  }

  // ============================================================
  // S4：取消/abort 轮（无 turn-stopping、无 turn/end）→ 下一轮不被污染
  // ============================================================
  {
    const env = makeEnv()
    await callPreStep(env, { sid: SID_C, turn: 5, seq: 10 })
    env.turnStartedAt.set(SID_C, 100)
    env.turnActivity.set(SID_C, { writes: 3, wroteMemory: false, wroteLog: false })
    env.record(SID_C, 5, { via: 'marker', count: 1 })
    env.logRouteHits.set(SID_C, 4)
    // 取消：这里既不调 turn-stopping，也不调 turn/end。
    await callPreStep(env, { sid: SID_C, turn: 6, seq: 20 })
    eq('S4 新轮 pre-step 清掉取消轮的 turnActivity / turnStartedAt / 旧 logRouteHits',
      !env.turnActivity.has(SID_C) && !env.turnStartedAt.has(SID_C) && !env.logRouteHits.has(SID_C),
      JSON.stringify({ act: [...env.turnActivity.keys()], start: [...env.turnStartedAt.keys()], hits: [...env.logRouteHits.keys()] }))
    eq('S4 新轮 pre-step 用新快照覆盖 turnTextSnapshots（不会沿用旧轮）',
      JSON.stringify(env.turnTextSnapshots.get(SID_C)) === JSON.stringify({ turn: 6, fromSeq: 20 }),
      JSON.stringify(env.turnTextSnapshots.get(SID_C) ?? null))
    await callTurnStopping(env, { sid: SID_C, turn: 6 })
    const streakDiag = diagsNamed(env, 'write-streak-check').slice(-1)[0]
    eq('S4 下一轮判定不被旧 wroteLog 污染（hasRecord=false / wroteThisTurn=false）',
      streakDiag?.hasRecord === false && streakDiag?.wroteThisTurn === false,
      JSON.stringify(streakDiag ?? null))
    eq('S4 下一轮没写 → writeFailStreak 1（没被取消轮错误清零）',
      env.writeFailStreak.get(SID_C) === 1, JSON.stringify(env.writeFailStreak.get(SID_C) ?? null))
    eq('S4 下一轮计数从 {6,0} 起（取消轮的 writes 没带过来）',
      env.turnLogWrites.get(SID_C)?.turn === 6 && env.turnLogWrites.get(SID_C)?.writes === 0,
      JSON.stringify(env.turnLogWrites.get(SID_C) ?? null))
  }

  // ============================================================
  // S5：取消轮后根本没有新 pre-step → turn-stopping 兜底分支也清残留
  // ============================================================
  {
    const env = makeEnv()
    await callPreStep(env, { sid: SID_D, turn: 5, seq: 10 })
    env.turnActivity.set(SID_D, { writes: 2, wroteMemory: false, wroteLog: false })
    env.record(SID_D, 5, { via: 'log', count: 1 })
    await callTurnStopping(env, { sid: SID_D, turn: 6 })
    const streakDiag = diagsNamed(env, 'write-streak-check').slice(-1)[0]
    eq('S5 turn-stopping 兜底（prev!==turn）先清残留 → 本轮仍判为没写',
      streakDiag?.hasRecord === false && streakDiag?.wroteThisTurn === false,
      JSON.stringify(streakDiag ?? null))
    eq('S5 兜底分支下 writeFailStreak=1', env.writeFailStreak.get(SID_D) === 1,
      JSON.stringify(env.writeFailStreak.get(SID_D) ?? null))
    eq('S5 兜底分支后 turnActivity 不残留', !env.turnActivity.has(SID_D),
      JSON.stringify([...env.turnActivity.keys()]))
  }

  // ============================================================
  // S6：turn-stopping 自身异常（serial 事件吞错）→ 下一轮仍能正常判定
  // ============================================================
  {
    const env = makeEnv()
    await callPreStep(env, { sid: SID_E, turn: 5, seq: 10 })
    env.record(SID_E, 5, { via: 'log', count: 1 })
    const throwingAgent = { get session() { throw new Error('boom-session') } }
    let threw = false
    try { await env.turnStopping({ agent: throwingAgent, turn: 5 }) } catch { threw = true }
    eq('S6 turn-stopping 异常被外层吞掉（不中断 serial 事件）', threw === false, String(threw))
    eq('S6 异常确实留下残留（证明走的是异常分支，不是正常清理）',
      env.turnActivity.has(SID_E) === true, JSON.stringify([...env.turnActivity.keys()]))
    await callPreStep(env, { sid: SID_E, turn: 6, seq: 20 })
    await callTurnStopping(env, { sid: SID_E, turn: 6 })
    const streakDiag = diagsNamed(env, 'write-streak-check').slice(-1)[0]
    eq('S6 异常轮之后下一轮判定不被污染', streakDiag?.hasRecord === false && streakDiag?.wroteThisTurn === false,
      JSON.stringify(streakDiag ?? null))
    eq('S6 异常轮之后下一轮 writeFailStreak=1', env.writeFailStreak.get(SID_E) === 1,
      JSON.stringify(env.writeFailStreak.get(SID_E) ?? null))
  }

  // ============================================================
  // S7：turnActivity 按 sid 分键：同轮 / 不同会话互不串、不同轮靠清理刷新
  // ============================================================
  {
    const env = makeEnv()
    await callPreStep(env, { sid: SID_A, turn: 1, seq: 10 })
    await callPreStep(env, { sid: SID_B, turn: 1, seq: 10 })
    env.writeFailStreak.set(SID_A, 2)
    env.writeFailStreak.set(SID_B, 2)
    env.record(SID_A, 1, { via: 'marker', count: 1 })
    eq('S7 键口径：turnActivity 仍以裸 sid 为键（不是 sid|turn）',
      env.turnActivity.has(SID_A) === true && env.turnActivity.has(`${SID_A}|1`) === false,
      JSON.stringify([...env.turnActivity.keys()]))
    env.turnActivity.set(SID_B, { writes: 5, wroteMemory: false, wroteLog: false })
    await callTurnStopping(env, { sid: SID_A, turn: 1 })
    eq('S7 会话 A 结算只删 A 的 turnActivity，B 的记录原样保留',
      env.turnActivity.has(SID_A) === false && env.turnActivity.get(SID_B)?.writes === 5,
      JSON.stringify([...env.turnActivity.entries()]))
    await callTurnStopping(env, { sid: SID_B, turn: 1 })
    eq('S7 A 写了（streak 2→0），B 没写（streak 2→3），互不串',
      env.writeFailStreak.get(SID_A) === 0 && env.writeFailStreak.get(SID_B) === 3,
      JSON.stringify({ A: env.writeFailStreak.get(SID_A), B: env.writeFailStreak.get(SID_B) }))
    eq('S7 turn-stopping 后两个会话的 turnActivity 都没了',
      env.turnActivity.has(SID_A) === false && env.turnActivity.has(SID_B) === false,
      JSON.stringify([...env.turnActivity.keys()]))
  }

  // ============================================================
  // S8：非整数 turn 的 turn/end 也清理（不能借畸形收尾泄漏）
  // ============================================================
  {
    const env = makeEnv()
    env.writeFailStreak.set(SID_A, 2)
    await callPreStep(env, { sid: SID_A, turn: 3, seq: 10 })
    env.turnActivity.set(SID_A, { writes: 1, wroteMemory: false, wroteLog: false })
    env.turnStartedAt.set(SID_A, 100)
    await callTurnEnd(env, { sid: SID_A, rawTurn: 'not-int', seq: 20 })
    eq('S8 非整数 turn/end 清掉全部本轮键', clearOf(env, SID_A), JSON.stringify(leakOf(env, SID_A)))
    eq('S8 非整数 turn/end 仍保留 writeFailStreak', env.writeFailStreak.get(SID_A) === 2,
      JSON.stringify(env.writeFailStreak.get(SID_A) ?? null))
  }

  // ============================================================
  // S9：session/disposed 会话级全清（含 writeFailStreak），其它会话不动
  // ============================================================
  {
    const env = makeEnv()
    for (const sid of [SID_A, SID_B]) {
      env.currentTurn.set(sid, 2)
      env.turnLogWrites.set(sid, { turn: 2, writes: 1 })
      env.turnActivity.set(sid, { writes: 1, wroteMemory: false, wroteLog: true })
      env.turnStartedAt.set(sid, 100)
      env.turnTextSnapshots.set(sid, { turn: 2, fromSeq: 10 })
      env.logRouteHits.set(sid, 1)
      env.writeFailStreak.set(sid, 1)
      env.fatfishSteerGuard.set(`${GUARD_PREFIX}${sid}`, 2)
    }
    env.disposed({ id: SID_A })
    eq('S9 session/disposed 清掉 A 的全部 8 个 Map 键（含 writeFailStreak）',
      MAP_NAMES.every((k) => env[k].has(SID_A) === false &&
        (k !== 'fatfishSteerGuard' || env[k].has(SID_A) === false)),
      JSON.stringify(MAP_NAMES.filter((k) => env[k].has(SID_A))))
    eq('S9 session/disposed 不动其它会话 B',
      env.currentTurn.get(SID_B) === 2 && env.writeFailStreak.get(SID_B) === 1 &&
      env.turnActivity.get(SID_B)?.wroteLog === true &&
      env.fatfishSteerGuard.get(`${GUARD_PREFIX}${SID_B}`) === 2,
      JSON.stringify({ B: env.currentTurn.get(SID_B), streak: env.writeFailStreak.get(SID_B) }))
    // 直接验证 keepFailStreak / keepRouteHits 选项语义
    env.cleanup(SID_B, { keepFailStreak: true, keepRouteHits: true })
    eq('S9 cleanup keepFailStreak+keepRouteHits：只留 writeFailStreak / logRouteHits',
      env.writeFailStreak.has(SID_B) === true && env.logRouteHits.has(SID_B) === true &&
      !env.currentTurn.has(SID_B) && !env.turnLogWrites.has(SID_B) && !env.turnActivity.has(SID_B) &&
      !env.turnStartedAt.has(SID_B) && !env.turnTextSnapshots.has(SID_B) &&
      !env.fatfishSteerGuard.has(`${GUARD_PREFIX}${SID_B}`),
      JSON.stringify(MAP_NAMES.filter((k) => env[k].has(SID_B))))
  }

  // ============================================================
  // S10：长驻进程有界：pre-step 的上界对新会话/已膨胀的 Map 都生效
  // ============================================================
  {
    const env = makeEnv()
    for (let i = 0; i < SESSION_STATE_LIMIT + 100; i++) {
      const k = `old-${i}`
      env.currentTurn.set(k, 1)
      env.turnLogWrites.set(k, { turn: 1, writes: 0 })
      env.turnActivity.set(k, { writes: 0, wroteMemory: false, wroteLog: false })
      env.turnStartedAt.set(k, 1)
      env.turnTextSnapshots.set(k, { turn: 1, fromSeq: 0 })
      env.logRouteHits.set(k, 1)
      env.writeFailStreak.set(k, 1)
    }
    await callPreStep(env, { sid: SID_A, turn: 1, seq: 0 })
    const bounded = ['currentTurn', 'turnLogWrites', 'turnActivity', 'turnStartedAt', 'turnTextSnapshots', 'logRouteHits', 'writeFailStreak']
    eq('S10 膨胀的按会话 Map 在 pre-step 后被压回上界（每个 ≤ 1024）',
      bounded.every((k) => env[k].size <= SESSION_STATE_LIMIT),
      JSON.stringify(Object.fromEntries(bounded.map((k) => [k, env[k].size]))))
    eq('S10 新会话键在上界内仍保留（cap 淘汰最旧，不淘汰刚建的）',
      env.currentTurn.get(SID_A) === 1 && env.turnLogWrites.get(SID_A)?.turn === 1 &&
      env.turnTextSnapshots.get(SID_A)?.turn === 1, '')
    // 很多不同会话：一轮一个，Map 也不许超过上界
    for (let i = 0; i < SESSION_STATE_LIMIT + 300; i++) {
      await callPreStep(env, { sid: `session-churn-${i}`, turn: 1, seq: 0 })
    }
    eq('S10 1300+ 会话轮转后各 Map 仍 ≤ 上界',
      bounded.every((k) => env[k].size <= SESSION_STATE_LIMIT),
      JSON.stringify(Object.fromEntries(bounded.map((k) => [k, env[k].size]))))
  }

  // ============================================================
  // S11：同一会话多轮循环（正常结算）→ Map 不随轮次数增长
  // ============================================================
  {
    const env = makeEnv()
    let grew = []
    for (let t = 1; t <= 60; t++) {
      const seq = t * 10
      await callPreStep(env, { sid: SID_A, turn: t, seq })
      env.turnStartedAt.set(SID_A, 100 + t)
      if (t % 2 === 0) env.record(SID_A, t, { via: 'marker', count: 1 })
      await callTurnStopping(env, { sid: SID_A, turn: t })
      await callTurnEnd(env, {
        sid: SID_A, turn: t, seq: seq + 5,
        session: makeSession(SID_A, seq, []),
      })
      for (const k of TURN_MAPS) {
        if (env[k].size > 1) grew.push(`t${t}:${k}=${env[k].size}`)
      }
      if (env.writeFailStreak.size > 1) grew.push(`t${t}:writeFailStreak=${env.writeFailStreak.size}`)
    }
    eq('S11 60 轮同会话：轮内/轮末任何 Map 的键数都不随轮次数增长（≤1）',
      grew.length === 0, grew.slice(0, 6).join(', '))
    eq('S11 60 轮后本轮键全清，writeFailStreak 只留本会话 1 个键',
      clearOf(env, SID_A) && env.writeFailStreak.size === 1,
      JSON.stringify({ leak: leakOf(env, SID_A), streak: [...env.writeFailStreak.keys()] }))
    eq('S11 60 轮全程无 logger 异常', diagsNamed(env, 'logger-warn').length === 0,
      JSON.stringify(diagsNamed(env, 'logger-warn').slice(0, 2)))
  }

  return results
}

// ============================================================
const realResults = await runSuite(SRC).catch((e) => {
  check('真实源码套件完整跑完（无异常）', false, String(e?.message ?? e))
  return []
})
for (const r of realResults) check(r.name, r.ok, r.detail)
if (realResults.length > 0) {
  console.log(`  真实源码：${realResults.length} 条断言，红 ${realResults.filter((r) => !r.ok).length} 条`)
}

// ============================================================
console.log('\n=== 变异自证：临时目录副本注入，每个变异必须至少红 1 条 ===\n')

const MUTANTS = [
  {
    id: 'M1',
    label: 'turnActivity 不再被 cleanup 清理（取消轮记录污染下一轮）',
    from: '      [turnActivity, sid],\n      [turnStartedAt, sid],',
    to: '      [turnStartedAt, sid],',
  },
  {
    id: 'M2',
    label: 'pre-step 新一轮不先 cleanup（取消轮残留带入下一轮）',
    from: '          cleanupSessionTurnState(agentId, { keepFailStreak: true })\n',
    to: '',
  },
  {
    id: 'M3',
    label: 'turn/end 写过分支直接 return 不清（早退泄漏）',
    from: '        cleanupSessionTurnState(sid, { keepFailStreak: true })\n        return\n      }\n\n      // 没有 user 文本的轮次不补',
    to: '        return\n      }\n\n      // 没有 user 文本的轮次不补',
  },
  {
    id: 'M4',
    label: 'turn/end 读完快照后不清本轮键（没写的轮次泄漏）',
    from: '      cleanupSessionTurnState(sid, { keepFailStreak: true })\n\n      if (userText.trim() === \'\') {',
    to: '      if (userText.trim() === \'\') {',
  },
  {
    id: 'M5',
    label: 'session/disposed 不清会话状态（会话销毁泄漏）',
    from: '      if (sid !== null) cleanupSessionTurnState(sid)',
    to: '      if (sid !== null) void sid',
  },
  {
    id: 'M6',
    label: '去掉按会话 Map 的上界 cap（Map 无限增长）',
    from: '    for (const map of [currentTurn, turnLogWrites, turnActivity, turnStartedAt, turnTextSnapshots, logRouteHits, writeFailStreak]) {\n      capSessionMap(map, SESSION_STATE_LIMIT)\n    }',
    to: '    void 0',
  },
  {
    id: 'M7',
    label: 'cleanup 不再清 turnTextSnapshots（B14 残留键泄漏）',
    from: '      [turnTextSnapshots, sid],\n',
    to: '',
  },
  {
    id: 'M8',
    label: 'cleanup 无视 keepFailStreak（turn/end 误清跨轮 streak）',
    from: '    if (!keepFailStreak) entries.push([writeFailStreak, sid])',
    to: '    entries.push([writeFailStreak, sid])',
  },
  {
    id: 'M9',
    label: 'cleanup 永远不清 writeFailStreak（会话销毁后残留）',
    from: '    if (!keepFailStreak) entries.push([writeFailStreak, sid])',
    to: '    if (false) entries.push([writeFailStreak, sid])',
  },
  {
    id: 'M10',
    label: 'turn-stopping 兜底分支不先 cleanup（无 pre-step 的取消轮污染）',
    from: '          cleanupSessionTurnState(sessionKey, { keepFailStreak: true, keepRouteHits: true })\n',
    to: '',
  },
  {
    id: 'M11',
    label: '记账入口不再置 wroteLog（A06 语义回归）',
    from: '    rec.wroteLog = true\n    turnActivity.set(sid, rec)',
    to: '    rec.wroteLog = false\n    turnActivity.set(sid, rec)',
  },
]

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b17-map-cleanup-'))
try {
  let m = 0
  for (const mu of MUTANTS) {
    m++
    const n = SRC.split(mu.from).length - 1
    check(`${mu.id} 变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
    if (n !== 1) continue
    const mutated = SRC.replace(mu.from, mu.to)
    check(`${mu.id} 变异真的改到了源码`, mutated !== SRC, '')
    const copy = path.join(tmpRoot, `${mu.id}.index.mutated.mjs`)
    fs.writeFileSync(copy, mutated, 'utf8')
    const chk = runCaptured(['--check', copy], { cwd: tmpRoot, timeout: 60000 })
    check(`${mu.id} 变异副本 node --check 通过`, chk.status === 0,
      chk.status === null ? 'node 没跑起来' : `${chk.stdout}${chk.stderr}`.split('\n')[0].slice(0, 160))
    let mResults = null
    let mErr = null
    try { mResults = await runSuite(fs.readFileSync(copy, 'utf8')) } catch (e) { mErr = e }
    if (mErr !== null || mResults === null) {
      check(`${mu.id}（${mu.label}）：套件在变异副本上能跑（注入未验证）`, false,
        String(mErr?.message ?? mErr))
      continue
    }
    const red = mResults.filter((r) => !r.ok)
    console.log(`  ${mu.id}（${mu.label}）：红 ${red.length}/${mResults.length} 条 —— ${red.slice(0, 2).map((r) => r.name).join('；')}`)
    check(`${mu.id}（${mu.label}）：断言红 ≥1`, red.length >= 1,
      red.length === 0 ? '(全绿 = 断言恒真，注入无效)' : `红 ${red.length} 条：${red.slice(0, 3).map((r) => r.name).join('；')}`)
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
check('临时目录已清理（无 .mutbak 残留）', !fs.existsSync(tmpRoot), tmpRoot)
check('生产 index.js 未被变异改动', fs.readFileSync(INDEX, 'utf8') === SRC, '')

// ============================================================
console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
