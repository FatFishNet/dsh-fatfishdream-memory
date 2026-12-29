/**
 * B18 回归：未配置收尾语时不再每轮误报 `missing`；补齐「count===1 但不在末条」的
 * `misplaced` 判据（用 `isHeartbeatLast`）。
 *
 * ## 守的是什么
 *   - 空 / 未配置 heartbeat（`readHeartbeat()` 返回 ''）→ `countHeartbeat` 返回 null，
 *     旧逻辑把 null 当 0 → `turn/end` 每轮报 `missing`。现在跳过判定（不写
 *     `heartbeat-turn-verdict`），`archive-assistant` 仍保留 `heartbeat: null`。
 *   - 已配置且全轮 0 处 → 仍然报 `missing`（不能把真实缺失也吞掉）。
 *   - count===1 但收尾语不在最后一条消息的末行 → `misplaced`（互斥优先于 ok）。
 *   - count>1 → `duplicated`（保留既有语义）。
 *   - 正常配置且末条以收尾语结尾 → `ok`，字段保持原样兼容。
 *
 * ## 做法
 *   从真实 `index.js` 抽 `countHeartbeat` / `isHeartbeatLast` /
 *   `attachmentArchivePlaceholder` / `makeMessageKey` 与 assistant、turn/end 两个
 *   `session/event` 监听器函数体，用桩驱动 `readHeartbeat` 跑行为断言；不抄逻辑副本、
 *   不碰真实 `policy.md` / `memory.db`。变异只写到系统临时目录的源码副本上，
 *   finally 清理，不留 .mutbak。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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

/** 把注释、字符串、正则逐字符换成空格（保留换行与列偏移），用于括号配对。 */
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

const tempDirs = []

/**
 * 对给定 index.js 源码文本跑整套 B18 行为断言。
 * 变异自证与真实源码共用这一份套件。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)

  let countHeartbeat = null
  let isHeartbeatLast = null
  let attachmentArchivePlaceholder = null
  let makeMessageKey = null
  let assistantBody = ''
  let turnEndBody = ''
  try {
    countHeartbeat = new Function(
      `${extractFunctionDecl(masked, sourceText, 'countHeartbeat')}\nreturn countHeartbeat`,
    )()
    isHeartbeatLast = new Function(
      `${extractFunctionDecl(masked, sourceText, 'isHeartbeatLast')}\nreturn isHeartbeatLast`,
    )()
    attachmentArchivePlaceholder = new Function(
      `${extractFunctionDecl(masked, sourceText, 'attachmentArchivePlaceholder')}\nreturn attachmentArchivePlaceholder`,
    )()
    makeMessageKey = new Function(
      `${extractFunctionDecl(masked, sourceText, 'makeMessageKey')}\nreturn makeMessageKey`,
    )()
    assistantBody = extractSafeOnBody(masked, sourceText, 'messageId = makeMessageKey(session, payload)')
    turnEndBody = extractSafeOnBody(masked, sourceText, "diag('turn-end-hit'")
  } catch (e) {
    eq('抽取前提：从源码抽到 helper 与 assistant / turn-end 监听器', false, String(e?.message ?? e))
    return results
  }
  eq(
    '抽取前提：从源码抽到 countHeartbeat / isHeartbeatLast / assistant / turn-end',
    typeof countHeartbeat === 'function' && typeof isHeartbeatLast === 'function' &&
      typeof attachmentArchivePlaceholder === 'function' && typeof makeMessageKey === 'function' &&
      assistantBody.length > 2000 && turnEndBody.length > 200,
    `类型 ${typeof countHeartbeat}/${typeof isHeartbeatLast}/${typeof attachmentArchivePlaceholder}/${typeof makeMessageKey}，长度 ${assistantBody.length}/${turnEndBody.length}`,
  )

  const HB = '你可爱的大肥鱼一直都在，等待下一轮任务！'

  function makeEnv(opts = {}) {
    const st = { diags: [], archived: [], windowNotes: [] }
    const diag = (stage, detail) => { st.diags.push([stage, detail ?? null]) }
    const logger = { info() {}, warn() {} }
    const handledMessageIds = new Set()
    const turnHeartbeats = new Map()
    const turnHeartbeatKey = (sessionKey, turn) => `${sessionKey}|${turn}`
    const turnLogWrites = new Map()
    const turnActivity = new Map()
    const currentTurn = new Map()
    const readStateSync = () => ({ version: 2, projects: {} })
    const storeView = {
      resolveProjectKey: () => ({ scope: 'B18Scope' }),
      stripPolicyPhrases: (t) => t,
    }
    const dbStore = {
      appendArchive: (row) => { st.archived.push(row); return { written: true } },
    }
    const heartbeatValue = opts.heartbeat ?? ''
    const readHeartbeat = () => heartbeatValue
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
      readStateSync, storeView, () => true, dbStore, readHeartbeat,
      'fatfish-steer-guard', new Map(), (text) => text,
      (kind, payload) => st.windowNotes.push([kind, payload]), Buffer,
      countHeartbeat, isHeartbeatLast,
      turnHeartbeats, turnHeartbeatKey, /(?!)/g,
      () => null, () => null, () => null, (raw) => String(raw ?? '').trim(),
      turnActivity, turnLogWrites, currentTurn, attachmentArchivePlaceholder,
    )
    const turnEnd = new Function(
      'diag', 'logger', 'turnHeartbeats', 'turnHeartbeatKey',
      `return async (session, event) => ${turnEndBody}`,
    )(diag, logger, turnHeartbeats, turnHeartbeatKey)
    return { st, turnHeartbeats, assistant, turnEnd }
  }

  const aSession = (id) => ({ id, header: { cwd: 'C:\\b18-workspace' } })
  const aEvent = (turn, step, text) => ({
    type: 'assistant/message',
    data: { turn, step, message: { content: [{ type: 'text', text }] } },
  })
  const endEvent = (turn) => ({ type: 'turn/end', data: { turn }, seq: 1 })
  const diagNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])

  async function runTurn({ heartbeat, sid, messages }) {
    const env = makeEnv({ heartbeat })
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      await env.assistant(aSession(sid), aEvent(1, m.step ?? i + 1, m.text))
    }
    const snap = env.turnHeartbeats.get(`${sid}|1`) ?? null
    await env.turnEnd(aSession(sid), endEvent(1))
    return { env, snap, verdicts: diagNamed(env.st, 'heartbeat-turn-verdict') }
  }

  // ------------------------------------------------ 1. 未配置收尾语：不得误报 missing
  {
    const r = await runTurn({
      heartbeat: '',
      sid: 'b18-unconfigured',
      messages: [{ step: 1, text: `结论。\n\n${HB}` }],
    })
    eq('未配置 heartbeat（空串）：不写 heartbeat-turn-verdict（跳过判定）',
      r.verdicts.length === 0, JSON.stringify(r.verdicts))
    eq('未配置 heartbeat：绝不出现 verdict=missing',
      r.verdicts.every((v) => v?.verdict !== 'missing'), JSON.stringify(r.verdicts))
    eq('未配置 heartbeat：快照 configured=false（不把 countHeartbeat 的 null 当 0）',
      r.snap?.configured === false, JSON.stringify(r.snap))
    const arch = diagNamed(r.env.st, 'archive-assistant')
    eq('未配置 heartbeat：archive-assistant 仍记 heartbeat=null / heartbeatLast=null（兼容）',
      arch.length === 1 && arch[0]?.heartbeat === null && arch[0]?.heartbeatLast === null,
      JSON.stringify(arch))
  }

  // ------------------------------------------------ 2. 正常配置且末条结尾 → ok
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-ok',
      messages: [{ step: 1, text: `分析完了。\n\n${HB}` }],
    })
    const v = r.verdicts[0]
    eq('已配置、末条带收尾语：verdict=ok',
      r.verdicts.length === 1 && v?.verdict === 'ok', JSON.stringify(r.verdicts))
    eq('heartbeat-turn-verdict 既有字段保持兼容（turn/verdict/count/messages/withoutHeartbeat）',
      v !== undefined && v.turn === 1 && v.verdict === 'ok' && v.count === 1 &&
        v.messages === 1 && v.withoutHeartbeat === 0, JSON.stringify(v))
    eq('正常轮快照 configured=true / lastHeartbeatLast=true',
      r.snap?.configured === true && r.snap?.lastHeartbeatLast === true, JSON.stringify(r.snap))
    const arch = diagNamed(r.env.st, 'archive-assistant')
    eq('archive-assistant 字段兼容：heartbeat=1 / heartbeatLast=true',
      arch.length === 1 && arch[0]?.heartbeat === 1 && arch[0]?.heartbeatLast === true,
      JSON.stringify(arch))
  }

  // ------------------------------------------------ 3. 单处但在同一消息中间 → misplaced
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-middle',
      messages: [{ step: 1, text: `开头\n\n${HB}\n\n后面还有内容` }],
    })
    const v = r.verdicts[0]
    eq('count===1、收尾语不在末行 → verdict=misplaced（不是 ok）',
      r.verdicts.length === 1 && v?.verdict === 'misplaced' && v?.count === 1 &&
        v?.messages === 1, JSON.stringify(r.verdicts))
    eq('中间收尾语快照：lastHeartbeatLast=false（用了 isHeartbeatLast）',
      r.snap?.lastHeartbeatLast === false, JSON.stringify(r.snap))
  }

  // ------------------------------------------------ 4. 单处在前面消息、后面还有消息 → misplaced
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-not-last-message',
      messages: [
        { step: 1, text: `结论。\n\n${HB}` },
        { step: 2, text: '已补记：id=1' },
      ],
    })
    const v = r.verdicts[0]
    eq('count===1 但不在最后一条消息 → verdict=misplaced',
      r.verdicts.length === 1 && v?.verdict === 'misplaced' && v?.count === 1 &&
        v?.messages === 2 && v?.withoutHeartbeat === 1, JSON.stringify(r.verdicts))
  }

  // ------------------------------------------------ 5. 两处 → duplicated（保留既有语义）
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-duplicated-one-message',
      messages: [{ step: 1, text: `段一\n\n${HB}\n\n段二\n\n${HB}` }],
    })
    const v = r.verdicts[0]
    eq('单条消息两处（count>1）→ verdict=duplicated / count=2',
      r.verdicts.length === 1 && v?.verdict === 'duplicated' && v?.count === 2,
      JSON.stringify(r.verdicts))
  }
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-duplicated-two-messages',
      messages: [
        { step: 1, text: `第一段\n\n${HB}` },
        { step: 2, text: `第二段\n\n${HB}` },
      ],
    })
    const v = r.verdicts[0]
    eq('两条消息各一处 → verdict=duplicated / count=2 / messages=2',
      r.verdicts.length === 1 && v?.verdict === 'duplicated' && v?.count === 2 &&
        v?.messages === 2, JSON.stringify(r.verdicts))
  }

  // ------------------------------------------------ 6. 已配置但全轮 0 处 → 仍报 missing
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-real-missing',
      messages: [{ step: 1, text: '忘了收尾语的一段正文。' }],
    })
    const v = r.verdicts[0]
    eq('已配置但全轮 0 处：仍报 verdict=missing（不是被跳过）',
      r.verdicts.length === 1 && v?.verdict === 'missing' && v?.count === 0 &&
        v?.withoutHeartbeat === 1, JSON.stringify(r.verdicts))
  }

  // ------------------------------------------------ 7. 互斥优先：missing 与 misplaced 不并存
  {
    const r = await runTurn({
      heartbeat: HB,
      sid: 'b18-priority',
      messages: [
        { step: 1, text: `第一段\n\n${HB}\n\n尾巴` },
        { step: 2, text: `第二段\n\n${HB}` },
      ],
    })
    const v = r.verdicts[0]
    eq('count>1 时按 duplicated 优先（不误判 misplaced/ok）',
      r.verdicts.length === 1 && v?.verdict === 'duplicated' && v?.count === 2,
      JSON.stringify(r.verdicts))
  }

  return results
}

// ============================================================ ① 真实源码行为
console.log('=== B18 收尾语判定（真实 index.js 监听器行为）===')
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
    label: '去掉 turn/end 的 configured 守卫（未配置重新误报 missing）',
    from: 'if (rec !== undefined && rec.messages > 0 && rec.configured === true) {',
    to: 'if (rec !== undefined && rec.messages > 0) {',
  },
  {
    id: 'M2',
    label: '快照不再记录 configured=true（已配置轮次被整体跳过）',
    from: 'rec.configured = true',
    to: '/* mutated: configured 不再置 true */',
  },
  {
    id: 'M3',
    label: 'misplaced 分支退化成 ok（单处不在末条不再报错位）',
    from: ": 'misplaced'",
    to: ": 'ok'",
  },
  {
    id: 'M4',
    label: 'lastHeartbeatLast 恒 true（不调用 isHeartbeatLast 判末行）',
    from: 'rec.lastHeartbeatLast = isHeartbeatLast(archiveText, hbText)',
    to: 'rec.lastHeartbeatLast = true',
  },
  {
    id: 'M5',
    label: 'duplicated 分支退化成 ok',
    from: "? 'duplicated'",
    to: "? 'ok'",
  },
  {
    id: 'M6',
    label: '已配置且 0 处不再报 missing（真实缺失被吞）',
    from: "? 'missing'",
    to: "? 'ok'",
  },
  {
    id: 'M7',
    label: '快照把 countHeartbeat 的 null 当已配置(0)（未配置重新报 missing）',
    from: 'if (strippedCount !== null) {',
    to: 'if (true) {',
  },
]

const MUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b18-mut-'))
tempDirs.push(MUT_DIR)
try {
  for (const m of MUTATIONS) {
    const n = SRC.split(m.from).length - 1
    if (n !== 1) {
      check(`${m.id} 变异锚点唯一`, false, `命中 ${n} 处：${m.from}`)
      continue
    }
    const copy = path.join(MUT_DIR, `index.${m.id}.js`)
    fs.writeFileSync(copy, SRC.replace(m.from, m.to), 'utf8')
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

console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`)
if (bad.length) {
  console.log('\n失败明细：')
  for (const b of bad) console.log('  - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
