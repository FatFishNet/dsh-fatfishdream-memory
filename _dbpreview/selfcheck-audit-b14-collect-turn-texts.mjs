/**
 * B14 回归：补记取文本必须限定在本 turn，且只把真实用户来源当用户说。
 *
 * ## 守的缺口（2026-12-28 代码审计 B14）
 *
 * 旧 `collectTurnTexts` 扫整个会话的 `user/message`：
 *   - 只排除 `runtime-context`，其余合成来源（`skill-invocation` /
 *     `working-directory` / `todo-reminder` / `schedule` / `goal` /
 *     `agent-message` / `webhook` …）都会被当成用户说；
 *   - 取「全 session 最后一条 user 消息」，本轮没说话时会拿上一轮用户原话去补记；
 *   - `user/message` 的 data 没有 turn 字段，只能靠 seq 区间归属本轮。
 *
 * 现在：
 *   - `agent/pre-step` 在本轮 step/start、user/message 落库前记下
 *     `{ turn, fromSeq }`；`turn/end` 把 `event.seq` 当上界传给
 *     `collectTurnTexts(session, turn, event.seq)`，只读
 *     `snapshotEvents(fromSeq, toSeqExclusive)` 的本轮区间；
 *   - user/message 只认 `source.kind === 'user'`；
 *   - 本 turn 无可用快照/无真实 user → 返回空，调用方按既有契约跳过补记。
 *
 * ## user-rpc 口径（依据真实 DSH 契约，不猜）
 *
 * 本机 `@deepseek-ai/dsh-llm` 的 `MessageSourceMap` 里：
 *     'user-rpc': { kind: 'user'; rpcId: SessionRequestId; … }
 * —— `user-rpc` 是**接口键**，它产出的运行时 `source.kind` 仍是 `'user'`。
 * 因此只认 `kind === 'user'`：浏览器/远程用户输入（user-rpc 键）自然包含；
 * 字面量 `kind: 'user-rpc'` 不是 DSH 契约里的 kind，不认。
 *
 * ## 做法
 *
 * 从真实 `dsh-fatfishdream-memory/index.js` 抽出 `collectTurnTexts`、
 * `agent/pre-step` 回调、`turn/end` 回调的真实函数体装配执行（不抄逻辑）；
 * 用假 session 的 `snapshotEvents` 直接跑行为断言。
 * 变异自证：把变异写到系统临时目录的 `index.js` 副本上重跑同一套断言，
 * 每个变异至少红 1 条；finally 清理，不产生 .mutbak，不碰生产文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SRC_PATH = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}`)
  if (!ok && detail) console.log('   ' + detail)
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
      if (ch === '\\' && i + 1 < src.length) { out += blank(src[i + 1]); i += 2; continue }
      if (ch === quote) { state = 'code'; lastCodeChar = quote }
      i++
      continue
    }
    if (state === 'line') {
      if (ch === '\n') { state = 'code'; out += ch } else out += ' '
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
    if (ch === '\\' && i + 1 < src.length) { out += blank(src[i + 1]); i += 2; continue }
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

/** 抽出 `const NAME = <expr> { ... }` 的表达式文本（含箭头/async 前缀）。 */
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

/** 抽出 `safeOn('agent/pre-step', async (payload, next) => { ... })` 的函数体文本。 */
function extractPreStepBody(masked, src) {
  const at = src.indexOf("safeOn('agent/pre-step'")
  if (at < 0) throw new Error("源码里找不到 safeOn('agent/pre-step'")
  const arrow = masked.indexOf('=>', at)
  if (arrow < 0) throw new Error('pre-step 回调找不到箭头')
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('pre-step 回调括号没配对')
  return src.slice(open, end + 1)
}

/** 抽出 `safeOn('session/event', async (session, event) => { ... })` 的 turn/end 监听体。 */
function extractTurnEndBody(masked, src) {
  const anchor = src.indexOf("diag('backfill-check', { turn, wroteCount, routeHits")
  if (anchor < 0) throw new Error('找不到 turn/end 补记段')
  const at = src.lastIndexOf("safeOn('session/event'", anchor)
  if (at < 0) throw new Error("源码里找不到 turn/end 的 safeOn('session/event'")
  const arrow = masked.indexOf('=>', at)
  if (arrow < 0) throw new Error('session/event 监听器找不到箭头')
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('session/event 监听器括号没配对')
  return src.slice(open, end + 1)
}

/** 剥掉注释（只用于源码锚点断言）。 */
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

const USER_KIND = 'user'

function textContent(text) {
  return [{ type: 'text', text }]
}

/** 造一条 user/message 事件；source 为 undefined 时用真实用户来源。 */
function userEvent(seq, text, source = { kind: USER_KIND }, shape = 'direct') {
  const msg = {
    id: `m-${String(seq)}`,
    role: 'user',
    content: textContent(text),
    ...(source === undefined ? {} : { source }),
  }
  if (shape === 'nested') return { type: 'user/message', seq, data: { message: msg } }
  return { type: 'user/message', seq, data: msg }
}

function userEventNoSource(seq, text) {
  return {
    type: 'user/message',
    seq,
    data: { id: `m-${String(seq)}`, role: 'user', content: textContent(text) },
  }
}

function assistantEvent(seq, turn, text) {
  return {
    type: 'assistant/message',
    seq,
    data: {
      turn,
      step: 1,
      message: { id: `a-${String(seq)}`, role: 'assistant', content: textContent(text) },
    },
  }
}

/**
 * 假 session。默认 `snapshotEvents` **忽略区间参数、返回全量事件**（模拟旧实现/乱序），
 * 强制暴露「是否靠 collectTurnTexts 自己的 seq 过滤兜底」；同时记录调用参数。
 */
function makeSession(id, seq, events, opts = {}) {
  const calls = []
  const session = {
    id,
    seq,
    calls,
    snapshotEvents(from, to) {
      calls.push([from, to])
      if (opts.throwOnSnapshot) throw new Error('snapshot boom')
      return events
    },
  }
  return session
}

/** 对给定 index.js 源码装配真实函数体并跑全部断言（异步：pre-step 是 async）。 */
async function coreAssertions(src) {
  const assertions = []
  const eq = (name, ok, detail = '') => assertions.push({ name, ok: Boolean(ok), detail })

  const masked = maskCode(src)
  const collectExpr = extractConstExpr(masked, src, 'collectTurnTexts')
  const preStepBody = extractPreStepBody(masked, src)
  const turnEndBody = extractTurnEndBody(masked, src)
  const collectCode = stripComments(collectExpr)
  const preStepCode = stripComments(preStepBody)

  const makeCollect = new Function(
    'turnTextSnapshots',
    `"use strict";\nreturn (${collectExpr})`,
  )
  const makePreStep = new Function(
    'diag', 'currentTurn', 'turnLogWrites', 'turnTextSnapshots', 'logger',
    'cleanupSessionTurnState', 'capSessionTurnMaps',
    `"use strict";\nreturn async (payload, next) => ${preStepBody}`,
  )
  const makeTurnEnd = new Function(
    'diag', 'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'turnLogWrites', 'logRouteHits',
    'collectTurnTexts', 'store', 'readStateSync', 'enqueueBackfill', 'backfillQueue',
    'backfillBusy', 'pumpBackfill', 'setTimeout', 'logger', 'validateLogScopeName',
    'cleanupSessionTurnState',
    `"use strict";\nreturn async (session, event) => ${turnEndBody}`,
  )

  const collectOne = ({ session, turn, endSeq, snapshot }) => {
    const map = new Map()
    if (snapshot !== undefined) {
      const key = session?.id === undefined || session?.id === null ? null : String(session.id)
      if (key !== null) map.set(key, snapshot)
    }
    const collect = makeCollect(map)
    const out = collect(session, turn, endSeq)
    return { out, map }
  }

  // ---------------- 源码级 ----------------
  eq('源码：user/message 只认 kind === user，不再只排除 runtime-context',
    /kind !== 'user'/.test(collectCode) && !/runtime-context/.test(collectCode))
  eq('源码：collectTurnTexts 用带区间的 snapshotEvents(fromSeq, toSeqExclusive)',
    /snapshotEvents\(fromSeq,\s*toSeqExclusive\)/.test(collectCode)
      && !/snapshotEvents\(\s*\)/.test(collectCode))
  eq('源码：pre-step 记录本轮快照 { turn, fromSeq }（来自 session.seq）',
    /turnTextSnapshots\.set\(agentId,/.test(preStepCode)
      && /const turnStartSeq = agent\?\.session\?\.seq/.test(preStepCode)
      && /fromSeq:\s*Number\.isInteger\(turnStartSeq\)/.test(preStepCode))
  eq('源码：turn/end 把 event.seq 传给 collectTurnTexts',
    /collectTurnTexts\(session,\s*turn,\s*event\?\.seq\)/.test(stripComments(turnEndBody)))
  {
    const collectAt = src.indexOf('const collectTurnTexts = ')
    const collectDoc = collectAt >= 0 ? src.slice(Math.max(0, collectAt - 2500), collectAt) : ''
    eq('源码：注释写明 user-rpc 口径（接口键、运行时 kind 仍是 user）',
      /user-rpc/.test(collectDoc) && /MessageSourceMap/.test(collectDoc))
  }

  // ---------------- S1：单一真实 user 正常 + 仅取本轮区间 ----------------
  {
    const session = makeSession('s-single', 30, [
      userEvent(2, 'old-turn0-user'),
      userEvent(11, 'hello-b14'),
      assistantEvent(15, 1, 'reply-1'),
      userEvent(22, 'future-turn2-user'),
    ])
    const { out, map } = collectOne({
      session, turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S1 单一真实 user（source.kind=user）正常取到', out.userText === 'hello-b14', JSON.stringify(out))
    eq('S1 assistant 只取本轮 turn 且在区间内', out.assistantText === 'reply-1', JSON.stringify(out))
    eq('S1 snapshotEvents 以 (fromSeq, toSeqExclusive) 调用一次',
      JSON.stringify(session.calls) === JSON.stringify([[10, 20]]), JSON.stringify(session.calls))
    eq('S1 快照消费后删除', map.has('s-single') === false, JSON.stringify([...map.keys()]))
  }

  // ---------------- S2：多轮会话只取本 turn 的 user 消息 ----------------
  {
    // 乱序给事件：验证按 seq 排序后取本轮最后一条，而不是按数组顺序取最后一条。
    const session = makeSession('s-multi', 40, [
      userEvent(31, 'turn3-user'),
      assistantEvent(12, 1, 'turn1-assistant'),
      userEvent(11, 'turn1-user'),
      userEvent(21, 'turn2-user'),
      assistantEvent(25, 2, 'turn2-assistant-a'),
      assistantEvent(22, 2, 'turn2-assistant-b'),
      assistantEvent(6, 1, 'turn1-old-assistant'),
    ])
    const { out } = collectOne({
      session, turn: 2, endSeq: 30, snapshot: { turn: 2, fromSeq: 20 },
    })
    eq('S2 多轮会话只取本 turn 的 user 消息（取 turn2 最高 seq）',
      out.userText === 'turn2-user', JSON.stringify(out))
    eq('S2 assistant 按 seq 升序只拼本轮（乱序输入也稳定）',
      out.assistantText === 'turn2-assistant-b\nturn2-assistant-a', JSON.stringify(out))
  }

  // ---------------- S3：本 turn 无用户输入 → 空，不回退全 session ----------------
  {
    const session = makeSession('s-empty', 30, [
      userEvent(5, 'old-user-must-not-leak'),
      userEvent(12, 'runtime-context-text', { kind: 'runtime-context' }),
      assistantEvent(13, 1, 'assistant-only'),
      userEvent(25, 'future-user-must-not-leak'),
    ])
    const withSnap = collectOne({
      session, turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S3 本 turn 只有合成来源/assistant → userText 为空',
      withSnap.out.userText === '', JSON.stringify(withSnap.out))
    eq('S3 本 turn 无用户输入时 assistantText 仍可正常取到',
      withSnap.out.assistantText === 'assistant-only', JSON.stringify(withSnap.out))

    const noSnap = collectOne({ session, turn: 1, endSeq: 20 })
    eq('S3 没有 pre-step 快照（本 turn 取不到）→ 返回空，不回退上一轮 user',
      noSnap.out.userText === '' && noSnap.out.assistantText === '',
      JSON.stringify(noSnap.out))

    const wrongTurn = collectOne({
      session, turn: 1, endSeq: 20, snapshot: { turn: 2, fromSeq: 10 },
    })
    eq('S3 快照 turn 不匹配（过期的上一轮快照）→ 返回空',
      wrongTurn.out.userText === '', JSON.stringify(wrongTurn.out))

    const nullSeq = collectOne({
      session, turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: null },
    })
    const negSeq = collectOne({
      session, turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: -1 },
    })
    const strSeq = collectOne({
      session, turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: '10' },
    })
    eq('S3 快照 fromSeq 缺失/负数/非整数 → 返回空（不猜 0）',
      nullSeq.out.userText === '' && negSeq.out.userText === ''
        && strSeq.out.userText === '',
      JSON.stringify([nullSeq.out, negSeq.out, strSeq.out]))

    const equalBounds = collectOne({
      session, turn: 1, endSeq: 10, snapshot: { turn: 1, fromSeq: 10 },
    })
    const reversedBounds = collectOne({
      session, turn: 1, endSeq: 5, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S3 区间为空/反向（fromSeq >= toSeqExclusive）→ 返回空',
      equalBounds.out.userText === '' && reversedBounds.out.userText === '',
      JSON.stringify([equalBounds.out, reversedBounds.out]))

    const fallbackEndSession = makeSession('s-fallback-end', 20, [
      userEvent(11, 'fallback-end-user'),
    ], {})
    const noEnd = collectOne({
      session: fallbackEndSession, turn: 1, endSeq: undefined,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S3 endSeq 缺失时用 session.seq 作上界（仍在本轮区间内）',
      noEnd.out.userText === 'fallback-end-user', JSON.stringify(noEnd.out))

    const noSeqSession = makeSession('s-noseq', undefined, [userEvent(11, 'no-seq-session')])
    const noBounds = collectOne({
      session: noSeqSession, turn: 1, endSeq: undefined,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S3 endSeq 与 session.seq 都缺失 → 返回空',
      noBounds.out.userText === '', JSON.stringify(noBounds.out))
  }

  // ---------------- S4：各类 synthetic source 不被当成用户 ----------------
  {
    const syntheticKinds = [
      'runtime-context', 'skill-invocation', 'working-directory', 'todo-reminder',
      'schedule', 'goal', 'agent-message', 'webhook',
    ]
    for (const kind of syntheticKinds) {
      const session = makeSession(`s-synth-${kind}`, 20, [
        userEvent(12, `SYNTH:${kind}`, { kind }),
      ])
      const { out } = collectOne({
        session, turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
      })
      eq(`S4 synthetic source ${kind} 不被当成用户`, out.userText === '', JSON.stringify(out))
    }
    const noSource = collectOne({
      session: makeSession('s-nosrc', 20, [
        userEventNoSource(12, 'no-source-text'),
        userEvent(13, 'empty-kind', {}),
        userEvent(14, 'plugin-kind', { kind: 'plugin:other' }),
      ]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S4 无 source / 空 kind / 非 user 的 plugin kind 都不算用户',
      noSource.out.userText === '', JSON.stringify(noSource.out))

    const synthAfter = collectOne({
      session: makeSession('s-mix-a', 20, [
        userEvent(15, 'real-user', { kind: 'user' }),
        userEvent(16, 'synth-after', { kind: 'skill-invocation' }),
      ]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S4 真实 user 之后跟 synthetic → 仍取真实 user',
      synthAfter.out.userText === 'real-user', JSON.stringify(synthAfter.out))

    const realAfter = collectOne({
      session: makeSession('s-mix-b', 20, [
        userEvent(15, 'synth-before', { kind: 'goal' }),
        userEvent(16, 'real-user-2', { kind: 'user' }),
      ]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S4 synthetic 之后跟真实 user → 取真实 user',
      realAfter.out.userText === 'real-user-2', JSON.stringify(realAfter.out))

    const nested = collectOne({
      session: makeSession('s-nested', 20, [
        userEvent(12, 'nested-user', { kind: 'user' }, 'nested'),
      ]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S4 data.message 包装的 user 也能读出（保持旧形态兼容）',
      nested.out.userText === 'nested-user', JSON.stringify(nested.out))
  }

  // ---------------- S5：user-rpc 口径 ----------------
  {
    const rpcKindUser = collectOne({
      session: makeSession('s-rpc-a', 20, [
        userEvent(12, 'rpc-user-text', {
          kind: 'user', rpcId: 'rpc-1', clientTimeZone: 'Asia/Shanghai',
        }),
      ]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq("S5 user-rpc 接口键的运行时 kind='user' → 接受（契约口径）",
      rpcKindUser.out.userText === 'rpc-user-text', JSON.stringify(rpcKindUser.out))

    const literalRpcKind = collectOne({
      session: makeSession('s-rpc-b', 20, [
        userEvent(12, 'literal-user-rpc-text', { kind: 'user-rpc', rpcId: 'rpc-2' }),
      ]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    })
    eq("S5 字面量 kind='user-rpc' 不是 DSH 契约 kind → 不接受",
      literalRpcKind.out.userText === '', JSON.stringify(literalRpcKind.out))
  }

  // ---------------- S6：seq 边界 ----------------
  {
    const allBoundsSession = makeSession('s-bounds-all', 30, [
      userEvent(9, 'before-range'),
      userEvent(10, 'at-from'),
      userEvent(19, 'at-end-minus-1'),
      userEvent(20, 'at-end'),
      userEvent(21, 'after-range'),
    ])
    const all = collectOne({
      session: allBoundsSession, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S6 半开区间 [fromSeq, endSeq)：seq=10 收、seq=19 收、seq=20 不收、seq=9 不收',
      all.out.userText === 'at-end-minus-1', JSON.stringify(all.out))

    const one = (seq, text) => collectOne({
      session: makeSession(`s-bound-${seq}-${text}`, 30, [userEvent(seq, text)]),
      turn: 1, endSeq: 20, snapshot: { turn: 1, fromSeq: 10 },
    }).out.userText
    eq('S6 下界 seq=10 本身在区间内', one(10, 'from') === 'from')
    eq('S6 下界前一条 seq=9 在区间外', one(9, 'before') === '')
    eq('S6 上界前一条 seq=19 在区间内', one(19, 'last') === 'last')
    eq('S6 上界 seq=20 本身在区间外', one(20, 'end') === '')
  }

  // ---------------- S7：乱序 / 缺失 seq / 异常防御 ----------------
  {
    const shuffled = makeSession('s-shuffled', 30, [
      userEvent(19, 'last-in-range'),
      userEvent(undefined, 'no-seq-real'),
      userEvent(11, 'first-in-range'),
      userEvent('13', 'string-seq-real'),
      userEvent(NaN, 'nan-seq-real'),
      userEvent(12, 'synthetic-in-range', { kind: 'runtime-context' }),
      userEvent(21, 'after-range'),
    ])
    const shuffledOne = collectOne({
      session: shuffled, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S7 乱序 + 缺失/非法 seq 的事件混入时，仍只取合法区间内最高 seq 的真实 user',
      shuffledOne.out.userText === 'last-in-range', JSON.stringify(shuffledOne.out))

    const invalidOnly = makeSession('s-invalid-seq', 30, [
      userEvent(undefined, 'no-seq-real'),
      userEvent('13', 'string-seq-real'),
      userEvent(NaN, 'nan-seq-real'),
      userEvent(Infinity, 'inf-seq-real'),
    ])
    const invalidOut = collectOne({
      session: invalidOnly, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S7 seq 缺失/非整数的真实 user 也不采信 → 返回空（不按数组顺序兜底）',
      invalidOut.out.userText === '', JSON.stringify(invalidOut.out))

    const nullData = makeSession('s-nulldata', 30, [
      { type: 'user/message', seq: 12, data: null },
      { type: 'assistant/message', seq: 13, data: null },
      userEvent(14, 'valid-after-null'),
    ])
    const nullOut = collectOne({
      session: nullData, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S7 data 为 null 的事件不抛错，后续合法 user 仍取到',
      nullOut.out.userText === 'valid-after-null', JSON.stringify(nullOut.out))

    const boom = makeSession('s-boom', 30, [], { throwOnSnapshot: true })
    const boomOut = collectOne({
      session: boom, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S7 snapshotEvents 抛异常 → 返回空（补记链路不因取文本崩溃）',
      boomOut.out.userText === '', JSON.stringify(boomOut.out))

    const noSnapFn = { id: 's-nofn', seq: 30 }
    const noFnOut = collectOne({
      session: noSnapFn, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S7 session 没有 snapshotEvents → 返回空',
      noFnOut.out.userText === '', JSON.stringify(noFnOut.out))

    const noId = makeSession(undefined, 30, [userEvent(11, 'no-id-user')])
    const noIdOut = collectOne({
      session: noId, turn: 1, endSeq: 20,
      snapshot: { turn: 1, fromSeq: 10 },
    })
    eq('S7 session.id 缺失 → 返回空（不建悬空快照）',
      noIdOut.out.userText === '', JSON.stringify(noIdOut.out))
  }

  // ---------------- S8：pre-step 记边界 → collect 使用同一快照 ----------------
  {
    const map = new Map()
    const currentTurn = new Map()
    const turnLogWrites = new Map()
    const diags = []
    const logger = { warn: (m) => diags.push(['warn', m]) }
    const preStep = makePreStep(
      (stage, detail) => diags.push([stage, detail]),
      currentTurn, turnLogWrites, map, logger,
      () => {}, () => {},
    )
    const events = [
      userEvent(5, 'old-turn-user'),
      userEvent(12, 'first-step-user'),
      userEvent(13, 'synth', { kind: 'schedule' }),
      assistantEvent(14, 2, 'turn2-reply'),
      userEvent(21, 'second-step-user'),
      userEvent(31, 'future-turn3-user'),
    ]
    const session = makeSession('s-chain', 10, events)
    let nextCalls = 0
    const next = () => { nextCalls++; return { kind: 'enter' } }
    await preStep({ agent: { session }, turn: 2, step: 1 }, next)
    eq('S8 首次 pre-step 仍调用一次 next()', nextCalls === 1, String(nextCalls))
    eq('S8 pre-step 记录本轮快照 { turn:2, fromSeq:10 }',
      JSON.stringify(map.get('s-chain')) === JSON.stringify({ turn: 2, fromSeq: 10 }),
      JSON.stringify(map.get('s-chain')))
    eq('S8 pre-step 保留既有 currentTurn / turnLogWrites 记账',
      currentTurn.get('s-chain') === 2 && turnLogWrites.get('s-chain')?.turn === 2
        && turnLogWrites.get('s-chain')?.writes === 0,
      JSON.stringify([...currentTurn], ) + ' / ' + JSON.stringify(turnLogWrites.get('s-chain')))

    // 同一 turn 的第二步：session.seq 前进了，但 fromSeq 仍应是最早的起点。
    session.seq = 20
    await preStep({ agent: { session }, turn: 2, step: 2 }, next)
    eq('S8 同一 turn 多步不重置快照起点（steering 仍在本轮区间）',
      JSON.stringify(map.get('s-chain')) === JSON.stringify({ turn: 2, fromSeq: 10 }),
      JSON.stringify(map.get('s-chain')))
    eq('S8 同 turn 第二步仍调用 next()（waterfall 只放行一次）',
      nextCalls === 2, String(nextCalls))

    session.seq = 30
    const collect = makeCollect(map)
    const out = collect(session, 2, 30)
    eq('S8 pre-step 起点 + turn/end 上界：取到本 turn 最高 seq 真实 user（不是旧轮/未来轮）',
      out.userText === 'second-step-user', JSON.stringify(out))
    eq('S8 assistant 仍按 turn 过滤（同 turn 回复）',
      out.assistantText === 'turn2-reply', JSON.stringify(out))
    eq('S8 collect 消费后快照删除', map.has('s-chain') === false, JSON.stringify([...map.keys()]))

    // 新 turn：pre-step 用新的 session.seq 重设边界。
    session.seq = 40
    await preStep({ agent: { session }, turn: 3, step: 1 }, next)
    eq('S8 新 turn 的 pre-step 用新的 session.seq 重设 fromSeq',
      JSON.stringify(map.get('s-chain')) === JSON.stringify({ turn: 3, fromSeq: 40 }),
      JSON.stringify(map.get('s-chain')))

    // 非整数 turn / 无 session id：不放行失败、不写快照（保持放行）。
    const badMap = new Map()
    const badPre = makePreStep(
      (stage, detail) => diags.push([stage, detail]),
      new Map(), new Map(), badMap, logger,
      () => {}, () => {},
    )
    let badNext = 0
    await badPre({ agent: { session: { id: 's-bad' } }, turn: 'x', step: 1 },
      () => { badNext++; return { kind: 'enter' } })
    await badPre({ agent: { session: null }, turn: 1, step: 1 },
      () => { badNext++; return { kind: 'enter' } })
    eq('S8 pre-step 非整数 turn / 缺 session 仍放行且不写快照',
      badNext === 2 && badMap.size === 0, JSON.stringify({ badNext, map: [...badMap] }))
  }

  // ---------------- S9：turn/end 集成（无 user 时真的跳过补记） ----------------
  const runTurnEnd = async ({
    session, turn, eventSeq, snapshotViaPreStep, afterPreStepSeq, turnLogWrites, state,
  }) => {
    const map = new Map()
    const diags = []
    const enqueued = []
    const collectCalls = []
    const collect = makeCollect(map)
    const wrappedCollect = (...args) => {
      collectCalls.push(args)
      return collect(...args)
    }
    const preStep = snapshotViaPreStep
      ? makePreStep(
        (stage, detail) => diags.push([stage, detail]),
        new Map(), new Map(), map, { warn: () => {} },
        () => {}, () => {},
      )
      : null
    if (snapshotViaPreStep) {
      const turnNo = snapshotViaPreStep.turn
      await preStep({ agent: { session }, turn: turnNo, step: 1 },
        () => ({ kind: 'enter' }))
    }
    if (afterPreStepSeq !== undefined) session.seq = afterPreStepSeq
    const turnEnd = makeTurnEnd(
      (stage, detail) => diags.push([stage, detail]),
      new Map(), 'FATFISH_STEER_GUARD_KEY',
      turnLogWrites ?? new Map(), new Map(),
      wrappedCollect,
      { resolveProjectKey: () => ({ key: 'proj-b14', scope: 'proj-b14' }) },
      () => state ?? { projects: { 'proj-b14': { name: 'proj-b14' } } },
      (task) => { enqueued.push(task); return true },
      [], false, () => {}, () => ({ unref() {} }),
      { warn: (m) => diags.push(['warn', m]) }, () => true,
      () => {},
    )
    await turnEnd(session, { type: 'turn/end', data: { turn }, seq: eventSeq })
    return { diags, enqueued, collectCalls, map }
  }

  {
    // T1：无 pre-step 快照 + 日志里只有上一轮真实 user → 必须跳过补记
    const session = makeSession('s-te-nosnap', 22, [
      userEvent(5, 'old-turn-user'),
      assistantEvent(6, 1, 'old-assistant'),
    ], {})
    session.header = { cwd: '/fake/proj-b14' }
    const r = await runTurnEnd({ session, turn: 3, eventSeq: 20 })
    eq('T1 本 turn 无快照且日志有旧 user → 不补记（enqueued=0）',
      r.enqueued.length === 0, JSON.stringify(r.enqueued))
    eq('T1 输出 backfill-skip reason=no user text',
      r.diags.some(([stage, detail]) =>
        stage === 'backfill-skip' && detail?.reason === 'no user text'),
      JSON.stringify(r.diags.map((d) => d[0])))
    eq('T1 collectTurnTexts 收到 event.seq 作上界',
      r.collectCalls.length === 1 && r.collectCalls[0][2] === 20,
      JSON.stringify(r.collectCalls.map((c) => [c[1], c[2]])))
  }

  {
    // T2：pre-step 快照 + 本轮真实 user → 正常入队，task.userText 是本轮原话
    const session = makeSession('s-te-ok', 10, [
      userEvent(12, 'this-turn-user'),
      userEvent(13, 'synthetic', { kind: 'working-directory' }),
      assistantEvent(14, 3, 'this-turn-assistant'),
    ], {})
    session.header = { cwd: '/fake/proj-b14' }
    const r = await runTurnEnd({
      session, turn: 3, eventSeq: 20, snapshotViaPreStep: { turn: 3 },
    })
    eq('T2 本轮有真实 user → 入队 1 条', r.enqueued.length === 1, JSON.stringify(r.enqueued))
    eq('T2 入队 task 的 userText 是本轮真实 user（不是 synthetic/旧轮）',
      r.enqueued[0]?.userText === 'this-turn-user', JSON.stringify(r.enqueued[0] ?? null))
    eq('T2 入队 task 的 assistantText 是本轮回复',
      r.enqueued[0]?.assistantText === 'this-turn-assistant', JSON.stringify(r.enqueued[0] ?? null))
    eq('T2 输出 backfill-enqueued', r.diags.some(([stage]) => stage === 'backfill-enqueued'),
      JSON.stringify(r.diags.map((d) => d[0])))
  }

  {
    // T3：本轮只有 synthetic，旧轮有真实 user → 必须跳过（下界不能漏）
    const session = makeSession('s-te-synth', 10, [
      userEvent(5, 'old-turn-user'),
      userEvent(12, 'synthetic-only', { kind: 'todo-reminder' }),
      assistantEvent(14, 3, 'reply'),
    ], {})
    session.header = { cwd: '/fake/proj-b14' }
    const r = await runTurnEnd({
      session, turn: 3, eventSeq: 20, snapshotViaPreStep: { turn: 3 },
    })
    eq('T3 本轮只有 synthetic（旧轮有真实 user）→ 不补记',
      r.enqueued.length === 0
        && r.diags.some(([stage, detail]) =>
          stage === 'backfill-skip' && detail?.reason === 'no user text'),
      JSON.stringify({ enqueued: r.enqueued, diags: r.diags.map((d) => d[0]) }))
  }

  {
    // T4：上界来自 event.seq；即使 session.seq 更大（模拟同时可能有后续事件），也不收未来 user
    const session = makeSession('s-te-upper', 10, [
      userEvent(12, 'this-turn-user'),
      userEvent(31, 'future-turn-user'),
    ], {})
    session.header = { cwd: '/fake/proj-b14' }
    const r = await runTurnEnd({
      session, turn: 3, eventSeq: 20,
      snapshotViaPreStep: { turn: 3 }, afterPreStepSeq: 40,
    })
    eq('T4 turn/end 的 event.seq 作上界（session.seq 更大也不收未来 user）',
      r.enqueued.length === 1 && r.enqueued[0]?.userText === 'this-turn-user',
      JSON.stringify(r.enqueued[0] ?? null))
  }

  return {
    checks: assertions.length,
    assertions,
    failures: assertions.filter((a) => !a.ok),
  }
}

// ---------------------------------------------------------------- 正式运行
const realSrc = fs.readFileSync(SRC_PATH, 'utf8')
let base
try {
  base = await coreAssertions(realSrc)
} catch (e) {
  console.log(`💥 装配失败：${e.message}`)
  console.log('   index.js 里相关标识符可能被改名 —— 本测试要跟着更新；失败就是失败。')
  process.exit(1)
}
console.log('=== B14 补记取文本回归（真实 index.js 装配：collectTurnTexts / pre-step / turn-end）===')
for (const a of base.assertions) check(a.name, a.ok, a.detail)

// ---------------------------------------------------------------- 变异自证
const MUTATIONS = [
  {
    name: 'M1 恢复只排除 runtime-context（合成来源被当用户）',
    edits: [{
      from: "          if (kind !== 'user') continue",
      to: "          if (kind === 'runtime-context') continue",
    }],
  },
  {
    name: 'M2 丢掉下界过滤（把区间外的上一轮 user 也收进来）',
    edits: [{
      from: '        if (!Number.isInteger(seq) || seq < fromSeq || seq >= toSeqExclusive) continue',
      to: '        if (!Number.isInteger(seq) || seq >= toSeqExclusive) continue',
    }],
  },
  {
    name: 'M3 缺席快照时回退成全 session（fromSeq=0）',
    edits: [{
      from: `      const snap = turnTextSnapshots.get(sid)
      turnTextSnapshots.delete(sid)
      if (snap === undefined || snap.turn !== turn) {
        return { userText: '', assistantText: '' }
      }
      const fromSeq = snap.fromSeq`,
      to: `      const snap = turnTextSnapshots.get(sid)
      turnTextSnapshots.delete(sid)
      const fromSeq = snap !== undefined && snap.turn === turn ? snap.fromSeq : 0`,
    }],
  },
  {
    name: 'M4 pre-step 不再从 session.seq 记起点（固定 0）',
    edits: [{
      from: '            fromSeq: Number.isInteger(turnStartSeq) && turnStartSeq >= 0 ? turnStartSeq : null,',
      to: '            fromSeq: 0,',
    }],
  },
  {
    name: 'M5 退回全量 snapshotEvents()（不传本轮区间）',
    edits: [{
      from: '      for (const ev of session.snapshotEvents(fromSeq, toSeqExclusive) ?? []) {',
      to: '      for (const ev of session.snapshotEvents() ?? []) {',
    }],
  },
  {
    name: "M6 误把字面量 kind='user-rpc' 也当用户",
    edits: [{
      from: "          if (kind !== 'user') continue",
      to: "          if (kind !== 'user' && kind !== 'user-rpc') continue",
    }],
  },
  {
    name: 'M7 去掉 seq 合法性过滤（缺失/非法 seq 被采信）',
    edits: [{
      from: '        if (!Number.isInteger(seq) || seq < fromSeq || seq >= toSeqExclusive) continue',
      to: '        if (seq >= toSeqExclusive) continue',
    }],
  },
  {
    name: 'M8 turn/end 不传 event.seq（上界退回 session.seq）',
    edits: [{
      from: '      const { userText, assistantText } = collectTurnTexts(session, turn, event?.seq)',
      to: '      const { userText, assistantText } = collectTurnTexts(session, turn)',
    }],
  },
]

console.log('\n=== 变异自证（临时目录 index.js 副本，每个变异至少红 1 条）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b14-collect-turn-'))
let leftovers = []
try {
  const mutSrcPath = path.join(tmp, 'index.js')
  for (const mut of MUTATIONS) {
    let mutated = realSrc
    let anchorBad = false
    for (const edit of mut.edits) {
      const count = mutated.split(edit.from).length - 1
      if (count !== 1) {
        check(`${mut.name}: 至少红 1 条`, false, `变异锚点出现 ${count} 次（需且仅需 1 次）`)
        anchorBad = true
        break
      }
      mutated = mutated.replace(edit.from, edit.to)
    }
    if (anchorBad) continue
    fs.writeFileSync(mutSrcPath, mutated, 'utf8')
    let red = 0
    let total = 0
    let firstRed = ''
    try {
      const res = await coreAssertions(fs.readFileSync(mutSrcPath, 'utf8'))
      red = res.failures.length
      total = res.checks
      firstRed = res.failures[0]?.name ?? ''
    } catch (e) {
      check(`${mut.name}: 至少红 1 条`, false, `装配/执行异常：${e.message}`)
      continue
    }
    check(`${mut.name}: 红 ${red} 条 / ${total} 条断言` + (red > 0 ? `（例：${firstRed}）` : ' ← 变异存活'),
      red >= 1)
  }
  leftovers = fs.readdirSync(tmp).filter((f) => f.endsWith('.mutbak'))
} catch (e) {
  check('变异自证执行无异常', false, String(e?.message ?? e))
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
check('临时目录无 .mutbak 残留', leftovers.length === 0, JSON.stringify(leftovers))
check('临时目录已清理', !fs.existsSync(tmp), tmp)
check('生产 index.js 未被本次变异改动', fs.readFileSync(SRC_PATH, 'utf8') === realSrc)

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
