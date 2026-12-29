/**
 * B19 回归：user 侧 archive 行必须带上本轮 turn（2026-12-28 代码审计）。
 *
 * ## 守的缺陷
 *
 * `user/message` 的 data 没有 turn/step（见 index.js 的 collectTurnTexts 注释），
 * 所以 user handler 归档时 `message?.turn ?? null` 恒为 null；assistant 侧
 * （assistant/message 的 data 带 turn/step）却有值。按 turn 回放时 user 行丢位置，
 * 与 assistant 行配不上对。
 *
 * ## 本次实现的口径
 *
 *   · user archive 写入时，从 `currentTurn`（`agent/pre-step` 记下的本轮 turn）
 *     按 sessionId 取本轮 turn 填入；取不到（无当前 turn / 无会话）保持 null，不编造；
 *   · 事件 data 若自带 turn（真实 DSH 不会带）只在 currentTurn 取不到时沿用；
 *   · step 仍按原逻辑（实时 user/message 的 step 恒 null），不报错；
 *   · 其它归档字段、scope 解析、C33 占位占位文本、去重语义不变。
 *
 * ## 做法
 *
 * 从真实 `dsh-fatfishdream-memory/index.js` 抽出 user / assistant 两个
 * `session/event` 监听器与 `agent/pre-step` 回调体，装配真实 `createDbStore`
 * + 临时 SQLite 库跑行为断言（不碰真实 memory.db）。变异自证只写到系统
 * 临时目录的源码副本上，每个变异至少红 1 条；finally 清理，不留 .mutbak，
 * 不改生产文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SRC_PATH = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')
const SRC = fs.readFileSync(SRC_PATH, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok === true) {
    pass++
  } else {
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

function extractFunctionDecl(masked, src, name) {
  const head = `function ${name}(`
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到 function ${name}`)
  const open = masked.indexOf('{', at)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${name} 括号没配对`)
  return src.slice(at, end + 1)
}

/** 从 safeOn('session/event', async (session, event) => { ... }) 抽函数体。 */
function extractSafeOnBody(masked, src, anchor) {
  const atAnchor = src.indexOf(anchor)
  if (atAnchor < 0) throw new Error(`找不到监听器锚点：${anchor}`)
  const at = src.lastIndexOf("safeOn('session/event'", atAnchor)
  if (at < 0) throw new Error(`找不到 safeOn('session/event'（锚点 ${anchor}）`)
  const arrow = masked.indexOf('=>', at)
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`监听器括号没配对（锚点 ${anchor}）`)
  return src.slice(open, end + 1)
}

/** 抽 `safeOn('agent/pre-step', async (payload, next) => { ... })` 的函数体。 */
function extractPreStepBody(masked, src) {
  const at = src.indexOf("safeOn('agent/pre-step'")
  if (at < 0) throw new Error("找不到 safeOn('agent/pre-step'")
  const arrow = masked.indexOf('=>', at)
  if (arrow < 0) throw new Error('pre-step 回调找不到箭头')
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('pre-step 回调括号没配对')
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

const tempDirs = []

/**
 * 对给定 index.js 源码文本跑整套 B19 行为断言。
 * 变异自证与真实源码共用这一份套件。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)

  let attachmentArchivePlaceholder = null
  let makeMessageKey = null
  let userBody = ''
  let assistantBody = ''
  let preStepBody = ''
  try {
    attachmentArchivePlaceholder = new Function(
      `${extractFunctionDecl(masked, sourceText, 'attachmentArchivePlaceholder')}\nreturn attachmentArchivePlaceholder`,
    )()
    makeMessageKey = new Function(
      `${extractFunctionDecl(masked, sourceText, 'makeMessageKey')}\nreturn makeMessageKey`,
    )()
    assistantBody = extractSafeOnBody(masked, sourceText, 'messageId = makeMessageKey(session, payload)')
    userBody = extractSafeOnBody(masked, sourceText, "diag('emotion-analysis', {")
    preStepBody = extractPreStepBody(masked, sourceText)
  } catch (e) {
    eq('抽取前提：从真实源码抽到 helper / makeMessageKey / user+assistant+pre-step', false, String(e?.message ?? e))
    return results
  }
  eq(
    '抽取前提：从真实源码抽到 helper / makeMessageKey / user+assistant+pre-step',
    typeof attachmentArchivePlaceholder === 'function' && typeof makeMessageKey === 'function' &&
      assistantBody.length > 2000 && userBody.length > 2000 && preStepBody.length > 1000,
    `类型 ${typeof attachmentArchivePlaceholder}/${typeof makeMessageKey}，长度 ${assistantBody.length}/${userBody.length}/${preStepBody.length}`,
  )

  const userCode = stripComments(userBody)
  eq('源码：user archive 从 currentTurn 按 sessionId 取本轮 turn',
    /const knownTurn = sid === null \? undefined : currentTurn\.get\(sid\)/.test(userCode) &&
      /Number\.isInteger\(knownTurn\)/.test(userCode),
    '源码里缺少 currentTurn 取 turn 的实现')
  eq('源码：user archive 取不到时保持 null（不编造 0 等值）',
    /: \(message\?\.turn \?\? null\)/.test(userCode),
    '源码里没有 null 兜底')
  eq('源码：appendArchive 与迁移窗口 note 都写入 archiveTurn',
    (userCode.match(/turn: archiveTurn/g) ?? []).length === 2,
    `出现 ${(userCode.match(/turn: archiveTurn/g) ?? []).length} 次`)

  const imgBlock = {
    type: 'image',
    attachment: {
      attachmentId: 'att-secret-b19',
      mediaType: 'image/png',
      bytes: 2048,
      width: 10,
      height: 10,
      name: 'secret-b19.png',
    },
    data: 'SECRET_B19_IMAGE_BASE64_PAYLOAD',
    mimeType: 'image/png',
  }
  const isPlaceholderText = (text) =>
    typeof text === 'string' &&
    text.startsWith('[非文本消息占位：') &&
    text.includes('未保存附件本体')
  const diagNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])

  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b19-'))
  tempDirs.push(TMP)
  const dbPath = path.join(TMP, 'b19.db')
  const store = createDbStore(dbPath, {}, () => {})
  store.open()

  const allRows = () => store.listArchive({ limit: 500 }).rows
  const rowsOf = (sid) => allRows().filter((r) => r.session_id === sid)

  try {
    const sessionOf = (id, seq = 10) => ({ id, seq, header: { cwd: 'C:\\b19-workspace' } })
    const userEvent = (content, extra = {}) => ({
      type: 'user/message',
      data: { source: { kind: 'user' }, content, ...extra },
    })
    const assistantEvent = (turn, step, text) => ({
      type: 'assistant/message',
      seq: 100 + turn,
      data: { turn, step, message: { content: [{ type: 'text', text }] } },
    })

    function makeEnv() {
      const st = { diags: [], windowNotes: [], analyzed: [] }
      const diag = (stage, detail) => { st.diags.push([stage, detail ?? null]) }
      const logger = { info() {}, warn() {} }
      const handledMessageIds = new Set()
      const turnHeartbeats = new Map()
      const currentTurn = new Map()
      const turnLogWrites = new Map()
      const turnActivity = new Map()
      const turnStartedAt = new Map()
      const turnTextSnapshots = new Map()
      const logRouteHits = new Map()
      const readStateSync = () => ({ version: 2, projects: {} })
      const storeView = {
        resolveProjectKey: () => ({ scope: 'B19Scope' }),
        stripPolicyPhrases: (t) => t,
      }
      const noteMigrateWindowWrite = (kind, payload) => st.windowNotes.push([kind, payload])
      const assistant = new Function(
        'diag', 'logger', 'c1ProbeDone', 'makeMessageKey', 'handledMessageIds',
        'readStateSync', 'store', 'dbStoreExists', 'dbStore', 'readHeartbeat',
        'FATFISH_STEER_GUARD_KEY', 'fatfishSteerGuard', 'stripHeartbeatFromToolStep',
        'noteMigrateWindowWrite', 'Buffer', 'countHeartbeat', 'isHeartbeatLast',
        'turnHeartbeats', 'turnHeartbeatKey', 'MEM_MARKER_RE', 'sanitizeTopic',
        'sanitizeSummary', 'sanitizeKeywords', 'stripParamTail', 'turnActivity',
        'turnLogWrites', 'currentTurn', 'attachmentArchivePlaceholder',
        `return async (session, event) => ${assistantBody}`,
      )(
        diag, logger, true, makeMessageKey, handledMessageIds,
        readStateSync, storeView, () => true, store, () => '',
        'fatfish-steer-guard', new Map(), (text) => text,
        noteMigrateWindowWrite, Buffer,
        () => 0, () => false,
        turnHeartbeats, (sid, turn) => `${sid}:${turn}`, /(?!)/g,
        () => null, () => null, () => null, (raw) => String(raw ?? '').trim(),
        turnActivity, turnLogWrites, currentTurn, attachmentArchivePlaceholder,
      )
      const user = new Function(
        'diag', 'logger', 'dbStoreExists', 'dbStore', 'store', 'readStateSync',
        'noteMigrateWindowWrite', 'analyzeEmotion', 'STRONG_THRESHOLD',
        'attachmentArchivePlaceholder', 'Buffer', 'currentTurn',
        `return async (session, event) => ${userBody}`,
      )(
        diag, logger, () => true, store, storeView, readStateSync,
        noteMigrateWindowWrite,
        (input) => {
          st.analyzed.push(input)
          return { hits: [], weak: false, ironic: false }
        },
        0.7, attachmentArchivePlaceholder, Buffer, currentTurn,
      )
      const cleanupSessionTurnState = (sid, opts) => {
        currentTurn.delete(sid)
        turnLogWrites.delete(sid)
        turnActivity.delete(sid)
        turnStartedAt.delete(sid)
        turnTextSnapshots.delete(sid)
        if (!opts?.keepRouteHits) logRouteHits.delete(sid)
      }
      const preStep = new Function(
        'diag', 'currentTurn', 'turnLogWrites', 'turnTextSnapshots', 'logger',
        'cleanupSessionTurnState', 'capSessionTurnMaps',
        `return async (payload, next) => ${preStepBody}`,
      )(
        diag, currentTurn, turnLogWrites, turnTextSnapshots, logger,
        cleanupSessionTurnState, () => {},
      )
      return {
        st, currentTurn, turnLogWrites, turnTextSnapshots, cleanupSessionTurnState,
        user, assistant, preStep,
      }
    }

    // ============================================================ 1. 配对
    {
      const env = makeEnv()
      const sid = 'b19-pair'
      const session = sessionOf(sid, 10)
      await env.preStep({ agent: { session }, turn: 7, step: 1 }, () => ({}))
      await env.user(session, userEvent([{ type: 'text', text: 'pair-user' }]))
      await env.assistant(session, assistantEvent(7, 1, 'pair-assistant'))
      const rows = rowsOf(sid)
      const u = rows.find((r) => r.role === 'user')
      const a = rows.find((r) => r.role === 'assistant')
      eq('配对：同一轮 user/assistant archive turn 值一致（7=7）',
        u?.turn === 7 && a?.turn === 7 && u?.turn === a?.turn, JSON.stringify(rows))
      eq('配对：user 行 step=null 不报错，assistant 行 step 仍保留',
        u?.step === null && a?.step === 1 &&
          diagNamed(env.st, 'archive-write-failed').length === 0,
        JSON.stringify({ user: u, assistant: a, diags: env.st.diags.map((d) => d[0]) }))
      eq('配对：user 原文/role/scope/session 不回归',
        u?.text === 'pair-user' && u?.role === 'user' && u?.scope === 'B19Scope' &&
          u?.session_id === sid,
        JSON.stringify(u))
      const notes = env.st.windowNotes.filter(([k]) => k === 'archive').map(([, p]) => p)
      const userNote = notes.find((p) => p.role === 'user')
      eq('配对：迁移窗口 note 里的 user turn 与 archive 行一致',
        userNote?.turn === 7 && userNote?.step === null, JSON.stringify(userNote))
    }

    // ============================================================ 2. 无 currentTurn
    {
      const env = makeEnv()
      const sid = 'b19-noturn'
      const session = sessionOf(sid, 10)
      await env.user(session, userEvent([{ type: 'text', text: 'no-turn-user' }]))
      const rows = rowsOf(sid)
      eq('无 currentTurn：user archive turn=null（不编造）',
        rows.length === 1 && rows[0].turn === null && rows[0].step === null,
        JSON.stringify(rows))
      eq('无 currentTurn：step=null 不抛错、无 archive-write-failed',
        rows.length === 1 && diagNamed(env.st, 'archive-write-failed').length === 0,
        JSON.stringify(env.st.diags.map((d) => d[0])))
    }
    {
      const env = makeEnv()
      const otherSid = 'b19-other'
      await env.preStep(
        { agent: { session: sessionOf(otherSid, 10) }, turn: 3, step: 1 },
        () => ({}),
      )
      const noIdSession = { header: { cwd: 'C:\\b19-workspace' } }
      await env.user(noIdSession, userEvent([{ type: 'text', text: 'no-session-id-user' }]))
      const rows = allRows().filter((r) => r.role === 'user' && r.session_id === null)
      const row = rows.find((r) => r.text === 'no-session-id-user')
      eq('无会话 id：不借用其它会话的 currentTurn，turn=null',
        row !== undefined && row.turn === null && row.step === null, JSON.stringify(rows))
    }

    // ============================================================ 3. 多轮
    {
      const env = makeEnv()
      const sid = 'b19-multi'
      const session = sessionOf(sid, 10)
      for (const t of [1, 2, 3]) {
        session.seq += 2
        await env.preStep({ agent: { session }, turn: t, step: 1 }, () => ({}))
        await env.user(session, userEvent([{ type: 'text', text: `multi-user-${t}` }]))
        await env.assistant(session, assistantEvent(t, 1, `multi-assistant-${t}`))
        // 模拟 B17：turn/end 清理本轮状态（下一轮 pre-step 重建）
        env.cleanupSessionTurnState(sid, { keepFailStreak: true })
      }
      const rows = rowsOf(sid)
      const userByText = Object.fromEntries(
        rows.filter((r) => r.role === 'user').map((r) => [r.text, r]),
      )
      const assistantByText = Object.fromEntries(
        rows.filter((r) => r.role === 'assistant').map((r) => [r.text, r]),
      )
      eq('多轮：每轮 user 行 turn 正确（1/2/3）',
        userByText['multi-user-1']?.turn === 1 &&
          userByText['multi-user-2']?.turn === 2 &&
          userByText['multi-user-3']?.turn === 3,
        JSON.stringify(rows.map((r) => [r.role, r.text, r.turn])))
      eq('多轮：每轮 user/assistant turn 配对一致',
        [1, 2, 3].every((t) =>
          userByText[`multi-user-${t}`]?.turn === assistantByText[`multi-assistant-${t}`]?.turn),
        JSON.stringify(rows.map((r) => [r.role, r.turn])))
    }

    // ============================================================ 4. C33 占位
    {
      const env = makeEnv()
      const sid = 'b19-placeholder'
      const session = sessionOf(sid, 10)
      await env.preStep({ agent: { session }, turn: 12, step: 1 }, () => ({}))
      await env.user(session, userEvent([imgBlock]))
      const rows = rowsOf(sid)
      eq('C33 占位：附件消息的 user 行 turn 正确（12），step=null',
        rows.length === 1 && rows[0].role === 'user' && rows[0].turn === 12 &&
          rows[0].step === null && isPlaceholderText(rows[0].text) &&
          rows[0].text.includes('图片×1'),
        JSON.stringify(rows))
      eq('C33 占位：turn 填入不影响占位文本，不含附件本体',
        rows.length === 1 && !JSON.stringify(rows).includes('SECRET_B19_'),
        JSON.stringify(rows))
    }

    // ============================================================ 5. 正常文本
    {
      const env = makeEnv()
      const sid = 'b19-text'
      const session = sessionOf(sid, 10)
      const text = '普通用户文本：原文照旧归档'
      await env.preStep({ agent: { session }, turn: 4, step: 1 }, () => ({}))
      await env.user(session, userEvent([{ type: 'text', text }]))
      const rows = rowsOf(sid)
      eq('正常文本：原文/role/scope/turn/step 不回归',
        rows.length === 1 && rows[0].text === text && rows[0].role === 'user' &&
          rows[0].scope === 'B19Scope' && rows[0].session_id === sid &&
          rows[0].turn === 4 && rows[0].step === null,
        JSON.stringify(rows))
      const d = diagNamed(env.st, 'archive-user')
      eq('正常文本：诊断 placeholder=false，情绪输入仍为原文',
        d.length === 1 && d[0]?.placeholder === false &&
          env.st.analyzed.length === 1 && env.st.analyzed[0] === text,
        JSON.stringify({ d, analyzed: env.st.analyzed }))
    }

    // ============================================================ 6. currentTurn 优先
    {
      const env = makeEnv()
      const sid = 'b19-priority'
      const session = sessionOf(sid, 10)
      await env.preStep({ agent: { session }, turn: 9, step: 1 }, () => ({}))
      // 事件 data 遗留旧 turn/step：本轮 turn 必须以 currentTurn 为准
      await env.user(session, userEvent(
        [{ type: 'text', text: 'priority-user' }],
        { turn: 8, step: 99 },
      ))
      const rows = rowsOf(sid)
      eq('优先级：currentTurn 优先于事件 data 遗留的 turn（取 9 而非 8）',
        rows.length === 1 && rows[0].turn === 9,
        JSON.stringify(rows))
      eq('优先级：step 仍按事件 data（原语义不变）',
        rows.length === 1 && rows[0].step === 99, JSON.stringify(rows))
    }
    {
      const env = makeEnv()
      const sid = 'b19-datafallback'
      const session = sessionOf(sid, 10)
      await env.user(session, userEvent(
        [{ type: 'text', text: 'data-fallback-user' }],
        { turn: 6, step: 2 },
      ))
      const rows = rowsOf(sid)
      eq('回退：无 currentTurn 时沿用事件自带 turn（旧语义不回归）',
        rows.length === 1 && rows[0].turn === 6 && rows[0].step === 2,
        JSON.stringify(rows))
    }

    // ============================================================ 7. 并发会话键
    {
      const env = makeEnv()
      const sidA = 'b19-sess-a'
      const sidB = 'b19-sess-b'
      const sessionA = sessionOf(sidA, 10)
      const sessionB = sessionOf(sidB, 20)
      await env.preStep({ agent: { session: sessionA }, turn: 5, step: 1 }, () => ({}))
      await env.preStep({ agent: { session: sessionB }, turn: 9, step: 1 }, () => ({}))
      await env.user(sessionA, userEvent([{ type: 'text', text: 'concurrent-a' }]))
      await env.user(sessionB, userEvent([{ type: 'text', text: 'concurrent-b' }]))
      const rowA = rowsOf(sidA).find((r) => r.text === 'concurrent-a')
      const rowB = rowsOf(sidB).find((r) => r.text === 'concurrent-b')
      eq('并发会话：user turn 按 sessionId 各取各的（A=5, B=9）',
        rowA?.turn === 5 && rowB?.turn === 9, JSON.stringify({ rowA, rowB }))
    }
  } finally {
    try { store.close() } catch {}
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
  return results
}

// ============================================================ ① 真实源码行为
console.log('=== B19 user archive turn（真实 index.js 监听器 + 临时 SQLite）===')
let base
try {
  base = await runSuite(SRC)
} catch (e) {
  console.log(`💥 装配/运行失败：${e?.message ?? e}`)
  process.exit(1)
}
for (const r of base) check(r.name, r.ok, r.detail)
console.log(`\n主套件：${base.length} 条，PASS=${base.filter((r) => r.ok).length} FAIL=${base.filter((r) => !r.ok).length}`)

// ============================================================ ② 变异自证
console.log('\n=== 变异自证（临时目录源码副本，finally 清理，0 .mutbak）===')
const MUTATIONS = [
  {
    id: 'M1',
    label: '退回旧写法：user turn 只取 message.turn（有 currentTurn 也丢）',
    edits: [{
      from: `          const knownTurn = sid === null ? undefined : currentTurn.get(sid)
          const archiveTurn = Number.isInteger(knownTurn)
            ? knownTurn
            : (message?.turn ?? null)`,
      to: `          const archiveTurn = message?.turn ?? null`,
    }],
  },
  {
    id: 'M2',
    label: '无 currentTurn 时编造 turn=0（应为 null）',
    edits: [{
      from: '            : (message?.turn ?? null)',
      to: '            : (message?.turn ?? 0)',
    }],
  },
  {
    id: 'M3',
    label: 'turn 取自 currentTurn 但错一轮（knownTurn + 1）',
    edits: [{
      from: `          const archiveTurn = Number.isInteger(knownTurn)
            ? knownTurn`,
      to: `          const archiveTurn = Number.isInteger(knownTurn)
            ? knownTurn + 1`,
    }],
  },
  {
    id: 'M4',
    label: 'step 不做 null 兜底（直接用 message.step 当数字）',
    edits: [{
      from: `            sessionId: sid,
            turn: archiveTurn,
            step: message?.step ?? null,
          })
          // 待办 B`,
      to: `            sessionId: sid,
            turn: archiveTurn,
            step: message?.step.toFixed(0) ?? null,
          })
          // 待办 B`,
    }],
  },
  {
    id: 'M5',
    label: 'C33 占位消息的 turn 被置 null',
    edits: [{
      from: `          const archived = dbStore.appendArchive({
            scope: projKey || null,
            role: 'user',
            text: archiveText,
            sessionId: sid,
            turn: archiveTurn,`,
      to: `          const archived = dbStore.appendArchive({
            scope: projKey || null,
            role: 'user',
            text: archiveText,
            sessionId: sid,
            turn: archiveText !== text ? null : archiveTurn,`,
    }],
  },
  {
    id: 'M6',
    label: '事件 data 自带 turn 反过来覆盖 currentTurn（优先级反了）',
    edits: [{
      from: `          const archiveTurn = Number.isInteger(knownTurn)
            ? knownTurn
            : (message?.turn ?? null)`,
      to: `          const archiveTurn = Number.isInteger(knownTurn) && message?.turn == null
            ? knownTurn
            : (message?.turn ?? null)`,
    }],
  },
  {
    id: 'M7',
    label: '正常文本归档被改写（text 尾部多出字符）',
    edits: [{
      from: `          const archived = dbStore.appendArchive({
            scope: projKey || null,
            role: 'user',
            text: archiveText,
            sessionId: sid,`,
      to: `          const archived = dbStore.appendArchive({
            scope: projKey || null,
            role: 'user',
            text: archiveText + '!',
            sessionId: sid,`,
    }],
  },
  {
    id: 'M8',
    label: '忽略 sessionId 键，取 currentTurn 的第一个值',
    edits: [{
      from: '          const knownTurn = sid === null ? undefined : currentTurn.get(sid)',
      to: '          const knownTurn = currentTurn.size === 0 ? undefined : currentTurn.values().next().value',
    }],
  },
]

const MUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b19-mut-'))
tempDirs.push(MUT_DIR)
try {
  for (const m of MUTATIONS) {
    let mutated = SRC
    let anchorBad = false
    for (const edit of m.edits) {
      const count = mutated.split(edit.from).length - 1
      if (count !== 1) {
        check(`${m.id} 变异锚点命中`, false, `from 片段出现 ${count} 次（需且仅需 1 次）`)
        anchorBad = true
        break
      }
      mutated = mutated.replace(edit.from, edit.to)
    }
    if (anchorBad) continue
    const copy = path.join(MUT_DIR, `index.${m.id}.js`)
    fs.writeFileSync(copy, mutated, 'utf8')
    let red = -1
    let detail = ''
    try {
      const out = await runSuite(fs.readFileSync(copy, 'utf8'))
      const failed = out.filter((r) => !r.ok)
      red = failed.length
      detail = failed.slice(0, 3).map((r) => r.name).join(' / ')
    } catch (e) {
      red = 1
      detail = `suite threw: ${e?.message ?? e}`
    }
    check(`${m.id} 变异必须红（≥1）`, red >= 1, `${m.label} → 红 ${red}；${detail}`)
    console.log(`  ${m.id} ${m.label} → 红 ${red}${detail ? '（' + detail + '）' : ''}`)
  }
  const mutbak = fs.readdirSync(MUT_DIR).filter((f) => f.endsWith('.mutbak'))
  check('变异目录 0 .mutbak', mutbak.length === 0, mutbak.join(','))
} finally {
  fs.rmSync(MUT_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

// ============================================================ ③ 清理确认
check(
  '临时目录全部清理（无残留）',
  tempDirs.every((d) => !fs.existsSync(d)),
  tempDirs.filter((d) => fs.existsSync(d)).join(','),
)
check(
  '生产 index.js 未被本次运行改动',
  fs.readFileSync(SRC_PATH, 'utf8') === SRC,
  '运行期间 index.js 内容发生变化',
)

console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`)
if (bad.length) {
  console.log('\n失败明细：')
  for (const b of bad) console.log('  - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
