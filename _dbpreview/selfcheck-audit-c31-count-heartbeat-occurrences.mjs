#!/usr/bin/env node
/**
 * C31 回归：`countHeartbeat` 统计「出现次数」而非「含收尾语的行数」。
 *
 * ## 守的是什么
 *   `countHeartbeat`（index.js）JSDoc 明确 `@returns 出现次数`，但实现原先是
 *   `if (t.includes(heartbeat)) count += 1` —— 同一行出现两次收尾语只算 1 次。
 *   下游 B18 `heartbeat-turn-verdict` 把 `duplicated` 漏报成 `ok`，
 *   `/log` 的 `log-heartbeat-in-text.hits` 也少算。
 *
 *   修复口径：保留既有跳过空行 / `|` 行 / `>` 行、未配置返回 null 的规则，
 *   每行按 `t.split(heartbeat).length - 1` 统计非重叠出现次数。
 *   不改 `isHeartbeatLast` 的 `endsWith` 语义；裸引用计入仍是已知局限。
 *
 * ## 做法
 *   从真实 `index.js` 抽 `countHeartbeat` / `isHeartbeatLast`、assistant /
 *   turn-end 监听器函数体，以及 `/log` 路由里 `log-heartbeat-in-text` 诊断块，
 *   用桩驱动跑行为断言；不抄逻辑副本、不碰 `policy.md` / `memory.db`。
 *   变异只写到系统临时目录的源码副本上，finally 清理，绝不改生产源码。
 *
 * 用法：node _dbpreview/selfcheck-audit-c31-count-heartbeat-occurrences.mjs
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

/** 抽 /log 路由里包着 log-heartbeat-in-text 的 try 块源码（含原始文本）。 */
function extractLogHeartbeatTryBlock(masked, src) {
  const diagAt = src.indexOf("diag('log-heartbeat-in-text'")
  if (diagAt < 0) throw new Error(`找不到 diag('log-heartbeat-in-text')`)
  const tryHead = 'try {'
  const at = masked.lastIndexOf(tryHead, diagAt)
  if (at < 0) throw new Error('找不到 log-heartbeat-in-text 外层的 try {')
  const open = masked.indexOf('{', at)
  const close = braceEnd(masked, open)
  if (close < 0 || close < diagAt) throw new Error('log-heartbeat-in-text try 块括号没配对')
  const catchAt = masked.indexOf('catch', close)
  const catchOpen = catchAt >= 0 ? masked.indexOf('{', catchAt) : -1
  const catchClose = catchOpen >= 0 ? braceEnd(masked, catchOpen) : -1
  if (catchClose < 0) throw new Error('log-heartbeat-in-text 缺少 catch 块')
  return src.slice(at, catchClose + 1)
}

/**
 * 对给定 index.js 源码文本跑整套 C31 行为断言。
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
  let logHeartbeatTry = ''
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
    logHeartbeatTry = extractLogHeartbeatTryBlock(masked, sourceText)
  } catch (e) {
    eq('抽取前提：从源码抽到 helper、监听器与 /log 诊断块', false, String(e?.message ?? e))
    return results
  }
  eq(
    '抽取前提：从源码抽到 countHeartbeat / isHeartbeatLast / assistant / turn-end / /log 块',
    typeof countHeartbeat === 'function' && typeof isHeartbeatLast === 'function' &&
      typeof attachmentArchivePlaceholder === 'function' && typeof makeMessageKey === 'function' &&
      assistantBody.length > 2000 && turnEndBody.length > 200 && logHeartbeatTry.length > 100,
    `类型 ${typeof countHeartbeat}/${typeof isHeartbeatLast}，长度 ${assistantBody.length}/${turnEndBody.length}/${logHeartbeatTry.length}`,
  )

  const HB = '你可爱的大肥鱼一直都在，等待下一轮任务！'

  // ------------------------------------------------ 1. countHeartbeat 口径：出现次数
  eq('普通一行一处 = 1', countHeartbeat('结论。\n' + HB, HB) === 1,
    String(countHeartbeat('结论。\n' + HB, HB)))
  eq('收尾语独占一行 = 1', countHeartbeat(HB, HB) === 1, String(countHeartbeat(HB, HB)))
  eq('同一行两处 = 2', countHeartbeat(`${HB} ${HB}`, HB) === 2,
    String(countHeartbeat(`${HB} ${HB}`, HB)))
  eq('同一行三处 = 3', countHeartbeat(`${HB}${HB}${HB}`, HB) === 3,
    String(countHeartbeat(`${HB}${HB}${HB}`, HB)))
  eq('两行各一处 = 2', countHeartbeat(`结论一。\n${HB}\n结论二。\n${HB}`, HB) === 2,
    String(countHeartbeat(`结论一。\n${HB}\n结论二。\n${HB}`, HB)))
  eq('一行两处 + 另一行一处 = 3', countHeartbeat(`${HB} ${HB}\n${HB}`, HB) === 3,
    String(countHeartbeat(`${HB} ${HB}\n${HB}`, HB)))
  eq('没有收尾语 = 0', countHeartbeat('一段没有收尾语的正文。', HB) === 0,
    String(countHeartbeat('一段没有收尾语的正文。', HB)))

  // ------------------------------------------------ 2. 未配置 / 非法输入边界语义不变
  eq('空 heartbeat → null', countHeartbeat('随便什么', '') === null)
  eq('undefined heartbeat → null', countHeartbeat('随便什么', undefined) === null)
  eq('null heartbeat → null', countHeartbeat('随便什么', null) === null)
  eq('非字符串 heartbeat → null', countHeartbeat('随便什么', 123) === null)
  eq('非字符串 text → 0', countHeartbeat(undefined, HB) === 0)
  eq('null text → 0', countHeartbeat(null, HB) === 0)

  // ------------------------------------------------ 3. 跳过空行 / `|` 行 / `>` 行
  eq('空行 / 空白行不计', countHeartbeat(['', '  ', '', HB, ''].join('\n'), HB) === 1,
    String(countHeartbeat(['', '  ', '', HB, ''].join('\n'), HB)))
  eq('表格行 | 与引用行 > 不计（即使一行两处也不计）',
    countHeartbeat(['| a | b |', `| ${HB} ${HB} |`, `> ${HB} ${HB}`, '', `${HB} ${HB}`].join('\n'), HB) === 2,
    String(countHeartbeat(['| a | b |', `| ${HB} ${HB} |`, `> ${HB} ${HB}`, '', `${HB} ${HB}`].join('\n'), HB)))
  eq('只有被跳过的行 = 0',
    countHeartbeat(['', `| ${HB} |`, `> ${HB}`].join('\n'), HB) === 0,
    String(countHeartbeat(['', `| ${HB} |`, `> ${HB}`].join('\n'), HB)))

  // ------------------------------------------------ 4. isHeartbeatLast 语义不变
  eq('同一行两处且在末行：count=2 / isHeartbeatLast=true',
    countHeartbeat(`正文。\n${HB} ${HB}`, HB) === 2 &&
      isHeartbeatLast(`正文。\n${HB} ${HB}`, HB) === true)
  eq('同一行两处但不在末行：count=2 / isHeartbeatLast=false',
    countHeartbeat(`${HB} ${HB}\n后面还有内容`, HB) === 2 &&
      isHeartbeatLast(`${HB} ${HB}\n后面还有内容`, HB) === false)
  eq('isHeartbeatLast：未配置仍返回 null', isHeartbeatLast(HB, '') === null)
  eq('isHeartbeatLast：引用行仍按 endsWith 判（语义不变）',
    isHeartbeatLast('> ' + HB, HB) === true)

  // ------------------------------------------------ 5. 非重叠计数正确
  eq('非重叠：heartbeat=aa / text=aaaa → 2', countHeartbeat('aaaa', 'aa') === 2,
    String(countHeartbeat('aaaa', 'aa')))
  eq('非重叠：heartbeat=aba / text=ababa → 1', countHeartbeat('ababa', 'aba') === 1,
    String(countHeartbeat('ababa', 'aba')))
  eq('非重叠：heartbeat=ab / text=ababab → 3', countHeartbeat('ababab', 'ab') === 3,
    String(countHeartbeat('ababab', 'ab')))
  eq('非重叠：跳过行里也不计', countHeartbeat('| aaaa |\n> aaaa\n\n aaaa ', 'aa') === 2,
    String(countHeartbeat('| aaaa |\n> aaaa\n\n aaaa ', 'aa')))

  // ------------------------------------------------ 6. 真实 B18 assistant / turn-end 行为
  function makeEnv() {
    const st = { diags: [], archived: [], windowNotes: [] }
    const diag = (stage, detail) => { st.diags.push([stage, detail ?? null]) }
    const logger = { info() {}, warn() {} }
    const handledMessageIds = new Set()
    const turnHeartbeats = new Map()
    const turnHeartbeatKey = (sessionKey, turn) => `${sessionKey}|${turn}`
    const readStateSync = () => ({ version: 2, projects: {} })
    const storeView = { resolveProjectKey: () => ({ scope: 'C31Scope' }), stripPolicyPhrases: (t) => t }
    const dbStore = { appendArchive: () => ({ written: true }) }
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
      readStateSync, storeView, () => true, dbStore, () => HB,
      'fatfish-steer-guard', new Map(), (text) => text,
      (kind, payload) => st.windowNotes.push([kind, payload]), Buffer,
      countHeartbeat, isHeartbeatLast,
      turnHeartbeats, turnHeartbeatKey, /(?!)/g,
      () => null, () => null, () => null, (raw) => String(raw ?? '').trim(),
      new Map(), new Map(), new Map(), attachmentArchivePlaceholder,
    )
    const turnEnd = new Function(
      'diag', 'logger', 'turnHeartbeats', 'turnHeartbeatKey',
      `return async (session, event) => ${turnEndBody}`,
    )(diag, logger, turnHeartbeats, turnHeartbeatKey)
    return { st, turnHeartbeats, assistant, turnEnd }
  }

  const aSession = (id) => ({ id, header: { cwd: 'C:\\c31-workspace' } })
  const aEvent = (turn, step, text) => ({
    type: 'assistant/message',
    data: { turn, step, message: { content: [{ type: 'text', text }] } },
  })
  const endEvent = (turn) => ({ type: 'turn/end', data: { turn }, seq: 1 })
  const diagNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])

  async function runTurn(sid, text) {
    const env = makeEnv()
    await env.assistant(aSession(sid), aEvent(1, 1, text))
    const snap = env.turnHeartbeats.get(`${sid}|1`) ?? null
    await env.turnEnd(aSession(sid), endEvent(1))
    return {
      snap,
      verdicts: diagNamed(env.st, 'heartbeat-turn-verdict'),
      arch: diagNamed(env.st, 'archive-assistant'),
    }
  }

  {
    const r = await runTurn('c31-same-line-2', `分析完毕。\n${HB} ${HB}`)
    const v = r.verdicts[0]
    eq('B18：同一行两处（末行）→ verdict=duplicated / count=2（不再 ok）',
      r.verdicts.length === 1 && v?.verdict === 'duplicated' && v?.count === 2,
      JSON.stringify(r.verdicts))
    eq('archive-assistant：同一行两处 → heartbeat=2 / heartbeatLast=true',
      r.arch.length === 1 && r.arch[0]?.heartbeat === 2 && r.arch[0]?.heartbeatLast === true,
      JSON.stringify(r.arch))
    eq('按轮快照：同一行两处 → count=2 / lastHeartbeatLast=true',
      r.snap?.count === 2 && r.snap?.lastHeartbeatLast === true,
      JSON.stringify(r.snap))
  }
  {
    const r = await runTurn('c31-same-line-2-not-last', `${HB} ${HB}\n后面还有内容`)
    eq('B18：同一行两处但不在末行 → verdict=duplicated / count=2 / lastHeartbeatLast=false',
      r.verdicts.length === 1 && r.verdicts[0]?.verdict === 'duplicated' &&
        r.verdicts[0]?.count === 2 && r.snap?.lastHeartbeatLast === false,
      JSON.stringify({ verdicts: r.verdicts, snap: r.snap }))
  }
  {
    const r = await runTurn('c31-normal', `分析完毕。\n${HB}`)
    eq('B18：正常一行一处仍为 verdict=ok / count=1（兼容）',
      r.verdicts.length === 1 && r.verdicts[0]?.verdict === 'ok' && r.verdicts[0]?.count === 1,
      JSON.stringify(r.verdicts))
  }

  // ------------------------------------------------ 7. /log 的 log-heartbeat-in-text.hits
  try {
    const diags = []
    const runLogCheck = new Function(
      'diag', 'readHeartbeat', 'countHeartbeat', 'isHeartbeatLast', 'text', 'r', 'sid',
      logHeartbeatTry,
    )
    runLogCheck(
      (stage, detail) => diags.push([stage, detail]),
      () => HB,
      countHeartbeat,
      isHeartbeatLast,
      `流水正文。\n${HB} ${HB}`,
      { id: 31, project: 'c31-scope' },
      'c31-sid',
    )
    const hit = diags.find((d) => d[0] === 'log-heartbeat-in-text')?.[1]
    eq('/log：同一行两处 → log-heartbeat-in-text.hits=2 / last=true',
      hit !== undefined && hit.hits === 2 && hit.last === true && hit.id === 31,
      JSON.stringify(hit))
  } catch (e) {
    eq('/log 诊断块可执行', false, String(e?.message ?? e))
  }

  return results
}

// ============================================================ ① 真实源码行为
console.log('=== C31 收尾语出现次数（真实 index.js 源码）===')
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
const FIX_LINE = 'count += t.split(heartbeat).length - 1'
const MUTATIONS = [
  {
    id: 'M1',
    label: '退回按行 +1（C31 原 bug，同一行两处漏报）',
    from: FIX_LINE,
    to: 'if (t.includes(heartbeat)) count += 1',
  },
  {
    id: 'M2',
    label: 'split 计数写错：漏减 1（每行多算一次）',
    from: FIX_LINE,
    to: 'count += t.split(heartbeat).length',
  },
  {
    id: 'M3',
    label: 'split 计数写错：多减 1（单行一处漏报）',
    from: FIX_LINE,
    to: 'count += Math.max(0, t.split(heartbeat).length - 2)',
  },
  {
    id: 'M4',
    label: '只统计第一行（多行形态全漏）',
    from: "for (const line of text.split('\\n')) {",
    to: "for (const line of text.split('\\n').slice(0, 1)) {",
  },
]

const MUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c31-mut-'))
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
check('临时目录已清理（无残留）', !fs.existsSync(MUT_DIR), MUT_DIR)

console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`)
if (bad.length) {
  console.log('\n失败明细：')
  for (const b of bad) console.log('  - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
