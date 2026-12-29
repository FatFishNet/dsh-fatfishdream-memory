/**
 * C33 回归：archive 只存 text block，只含图片/附件的消息完全不进 archive（D05 选 A）。
 *
 * ## 守的是什么
 *   - user/assistant 消息没有「可归档文本」但含 image / file / attachment 块时，
 *     仍向 archive 写一条带正确 role 的占位记录；
 *   - 占位只读 block.type 计数，**绝不**把附件本体 / base64 / 附件 id / 文件名写进 text；
 *   - 普通文本路径行为不变：文本原样归档、不附加占位、混合（文本+附件）只归档一次且仍是原文；
 *   - user 侧补与 assistant 侧同款 `/^[\p{P}\s]+$/u` 纯标点判据：纯标点无线程附件不归档，
 *     纯标点+附件归档为带 role=user 的占位（不把纯标点文本当正文），\p{S}（emoji）不误拦；
 *   - assistant 原有去重键、scope、turn/step、state 损坏降级与「纯标点不归档」都保持；
 *   - 占位不进入 emotion 分析输入，也不计入 assistant 的按轮心跳快照。
 *
 * ## 做法
 *   从真实 index.js 抽 attachmentArchivePlaceholder / makeMessageKey 与
 *   assistant、user 两个 session/event 监听器函数体，用临时 SQLite 库（真实
 *   createDbStore + appendArchive 落盘）跑行为断言，不抄逻辑副本、不碰真实
 *   memory.db。变异只写到系统临时目录的源码副本上，finally 清理，不留 .mutbak。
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
 * 对给定 index.js 源码文本跑整套 C33 行为断言。
 * 变异自证与真实源码共用这一份套件。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)

  let attachmentArchivePlaceholder = null
  let makeMessageKey = null
  let assistantBody = ''
  let userBody = ''
  try {
    attachmentArchivePlaceholder = new Function(
      `${extractFunctionDecl(masked, sourceText, 'attachmentArchivePlaceholder')}\nreturn attachmentArchivePlaceholder`,
    )()
    makeMessageKey = new Function(
      `${extractFunctionDecl(masked, sourceText, 'makeMessageKey')}\nreturn makeMessageKey`,
    )()
    assistantBody = extractSafeOnBody(masked, sourceText, 'messageId = makeMessageKey(session, payload)')
    userBody = extractSafeOnBody(masked, sourceText, "diag('emotion-analysis', {")
  } catch (e) {
    eq('抽取前提：从真实源码抽到 helper / makeMessageKey / 两个监听器', false, String(e?.message ?? e))
    return results
  }
  eq(
    '抽取前提：从真实源码抽到 helper / makeMessageKey / 两个监听器',
    typeof attachmentArchivePlaceholder === 'function' && typeof makeMessageKey === 'function' &&
      assistantBody.length > 2000 && userBody.length > 2000,
    `类型 ${typeof attachmentArchivePlaceholder}/${typeof makeMessageKey}，长度 ${assistantBody.length}/${userBody.length}`,
  )

  const IMG_SECRET = 'SECRET_C33_IMAGE_BASE64_PAYLOAD'
  const FILE_SECRET = 'SECRET_C33_FILE_BASE64_PAYLOAD'
  const USER_IMG_SECRET = 'SECRET_C33_USER_IMAGE_PAYLOAD'
  const secretNeedles = [
    'SECRET_C33_', 'att-secret', 'secret-image.png', 'secret-doc.pdf',
  ]
  const imgBlock = (secret) => ({
    type: 'image',
    attachment: {
      attachmentId: 'att-secret-img',
      mediaType: 'image/png',
      bytes: 2048,
      width: 10,
      height: 10,
      name: 'secret-image.png',
    },
    // 夹具故意多带一个 data 字段，证明占位不读/不抄附件本体
    data: secret,
    mimeType: 'image/png',
  })
  const fileBlock = (secret) => ({
    type: 'file',
    attachment: {
      attachmentId: 'att-secret-file',
      mediaType: 'application/pdf',
      bytes: 4096,
      name: 'secret-doc.pdf',
    },
    data: secret,
    mimeType: 'application/pdf',
  })
  const isPlaceholderText = (text) =>
    typeof text === 'string' &&
    text.startsWith('[非文本消息占位：') &&
    text.includes('未保存附件本体')
  const diagNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])

  // ------------------------------------------------------------ helper 纯函数
  {
    const imgOnly = attachmentArchivePlaceholder([imgBlock(IMG_SECRET)])
    eq('helper：仅图片块 → 占位含「图片×1」并声明未保存附件本体',
      isPlaceholderText(imgOnly) && imgOnly.includes('图片×1'), String(imgOnly))
    const fileOnly = attachmentArchivePlaceholder([fileBlock(FILE_SECRET)])
    eq('helper：仅文件块 → 占位含「文件×1」',
      isPlaceholderText(fileOnly) && fileOnly.includes('文件×1'), String(fileOnly))
    const both = attachmentArchivePlaceholder([imgBlock(IMG_SECRET), fileBlock(FILE_SECRET)])
    eq('helper：图片+文件混排 → 计数都出现（图片×1、文件×1）',
      isPlaceholderText(both) && both.includes('图片×1') && both.includes('文件×1'), String(both))
    eq('helper：仅文本 / 空数组 / 非数组 → null（不改变原有空文本不归档）',
      attachmentArchivePlaceholder([{ type: 'text', text: '普通文本' }]) === null &&
        attachmentArchivePlaceholder([]) === null &&
        attachmentArchivePlaceholder(null) === null &&
        attachmentArchivePlaceholder(undefined) === null,
      JSON.stringify([
        attachmentArchivePlaceholder([{ type: 'text', text: '普通文本' }]),
        attachmentArchivePlaceholder([]),
        attachmentArchivePlaceholder(null),
      ]))
    eq('helper：reasoning / tool-call 等非附件块不产生占位',
      attachmentArchivePlaceholder([
        { type: 'reasoning', thinking: '内部推理' },
        { type: 'tool-call', name: 'x', arguments: '{}' },
      ]) === null)
    eq('helper：通用 attachment 块也覆盖（附件占位）',
      isPlaceholderText(attachmentArchivePlaceholder([{ type: 'attachment', attachment: {} }])))
  }

  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c33-'))
  tempDirs.push(TMP)
  const dbPath = path.join(TMP, 'c33.db')
  const store = createDbStore(dbPath, {}, () => {})
  store.open()

  try {
    const allRows = () => store.listArchive({ limit: 500 }).rows
    const rowsOf = (sid) => allRows().filter((r) => r.session_id === sid)
    const aSession = (id) => ({ id, header: { cwd: 'C:\\c33-workspace' } })
    const aEvent = (turn, step, content) => ({
      type: 'assistant/message',
      data: { turn, step, message: { content } },
    })
    const uEvent = (turn, step, content) => ({
      type: 'user/message',
      data: { source: { kind: 'user' }, content, turn, step },
    })

    function makeEnv(opts = {}) {
      const st = { diags: [], windowNotes: [], analyzed: [] }
      const diag = (stage, detail) => { st.diags.push([stage, detail ?? null]) }
      const logger = { info() {}, warn() {} }
      const handledMessageIds = new Set()
      const turnHeartbeats = new Map()
      const turnLogWrites = new Map()
      const turnActivity = new Map()
      const currentTurn = new Map()
      const failState = opts.failState === true
      const readStateSync = () => {
        if (failState) throw new Error('state.json 损坏（C33 夹具）')
        return { version: 2, projects: {} }
      }
      const storeView = {
        resolveProjectKey: () => ({ scope: 'C33Scope' }),
        stripPolicyPhrases: (t) => t,
      }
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
        (kind, payload) => st.windowNotes.push([kind, payload]), Buffer,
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
        (kind, payload) => st.windowNotes.push([kind, payload]),
        (input) => {
          st.analyzed.push(input)
          return { hits: [], weak: false, ironic: false }
        },
        0.7, attachmentArchivePlaceholder, Buffer, currentTurn,
      )
      return { st, handledMessageIds, turnHeartbeats, assistant, user }
    }

    // ================================================================ assistant
    let env, sid, rows, row
    {
      env = makeEnv()
      sid = 'c33-assistant-image'
      await env.assistant(aSession(sid), aEvent(1, 1, [imgBlock(IMG_SECRET)]))
      rows = rowsOf(sid)
      row = rows[0]
      eq('assistant 仅图片：archive 写入 1 条占位', rows.length === 1 && isPlaceholderText(row?.text),
        JSON.stringify(rows.map((r) => r.text)))
      eq('assistant 仅图片：role=assistant、含「图片×1」、scope/session/turn/step 保留',
        row?.role === 'assistant' && row?.text.includes('图片×1') &&
          row?.scope === 'C33Scope' && row?.session_id === sid && row?.turn === 1 && row?.step === 1,
        JSON.stringify(row))
      eq('assistant 仅图片：占位不含附件本体/base64/附件 id/文件名',
        row !== undefined && secretNeedles.every((n) => !String(row.text).includes(n)),
        String(row?.text))
      const d = diagNamed(env.st, 'archive-assistant')
      eq('assistant 仅图片：diagnostic 标 placeholder=true',
        d.length === 1 && d[0]?.placeholder === true, JSON.stringify(d))
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-file'
      await env.assistant(aSession(sid), aEvent(1, 2, [fileBlock(FILE_SECRET)]))
      rows = rowsOf(sid)
      eq('assistant 仅文件：archive 写入 1 条占位且含「文件×1」、role=assistant',
        rows.length === 1 && rows[0]?.role === 'assistant' &&
          isPlaceholderText(rows[0]?.text) && rows[0].text.includes('文件×1') &&
          secretNeedles.every((n) => !String(rows[0].text).includes(n)),
        JSON.stringify(rows))
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-text'
      const normalText = '普通回复：没有附件，文本照旧归档'
      await env.assistant(aSession(sid), aEvent(2, 1, [{ type: 'text', text: normalText }]))
      rows = rowsOf(sid)
      eq('assistant 普通文本：原样归档、不附加占位',
        rows.length === 1 && rows[0]?.text === normalText && rows[0]?.role === 'assistant' &&
          !isPlaceholderText(rows[0]?.text),
        JSON.stringify(rows.map((r) => r.text)))
      const d = diagNamed(env.st, 'archive-assistant')
      eq('assistant 普通文本：diagnostic placeholder=false，且按轮心跳快照照常记录',
        d.length === 1 && d[0]?.placeholder === false && env.turnHeartbeats.size === 1,
        `d=${JSON.stringify(d)} hb=${env.turnHeartbeats.size}`)
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-mixed'
      await env.assistant(
        aSession(sid),
        aEvent(2, 2, [{ type: 'text', text: '看图说明' }, imgBlock(IMG_SECRET)]),
      )
      rows = rowsOf(sid)
      eq('assistant 文本+附件混排：只写 1 条、内容仍是原文、不混入占位',
        rows.length === 1 && rows[0]?.text === '看图说明' && !isPlaceholderText(rows[0]?.text),
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-punct'
      await env.assistant(aSession(sid), aEvent(3, 1, [{ type: 'text', text: '。' }]))
      rows = rowsOf(sid)
      eq('assistant 纯标点无线程附件：仍不归档（原有填充物闸门不回归）',
        rows.length === 0 && env.handledMessageIds.size === 0, JSON.stringify(rows))
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-punct-image'
      await env.assistant(
        aSession(sid),
        aEvent(3, 2, [{ type: 'text', text: '。' }, imgBlock(IMG_SECRET)]),
      )
      rows = rowsOf(sid)
      eq('assistant 纯标点+图片：按附件消息归档占位（不归档孤立句号）',
        rows.length === 1 && isPlaceholderText(rows[0]?.text) && rows[0]?.text !== '。',
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-reasoning'
      await env.assistant(
        aSession(sid),
        aEvent(4, 1, [{ type: 'reasoning', thinking: '只有内部推理，没有可见文本' }]),
      )
      rows = rowsOf(sid)
      eq('assistant 仅 reasoning 块：不误当附件占位归档', rows.length === 0,
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-assistant-dedup'
      const ev = aEvent(5, 1, [imgBlock(IMG_SECRET)])
      await env.assistant(aSession(sid), ev)
      await env.assistant(aSession(sid), ev)
      rows = rowsOf(sid)
      const d = diagNamed(env.st, 'archive-assistant')
      eq('assistant 仅图片重放：去重键仍生效（同一条只写 1 次）',
        rows.length === 1 && env.handledMessageIds.size === 1 && d.length === 1,
        `rows=${rows.length} set=${env.handledMessageIds.size} diag=${d.length}`)
      eq('assistant 仅图片占位：不计入按轮心跳快照',
        env.turnHeartbeats.size === 0, `size=${env.turnHeartbeats.size}`)
    }
    {
      env = makeEnv({ failState: true })
      sid = 'c33-assistant-statefail'
      await env.assistant(aSession(sid), aEvent(6, 1, [imgBlock(IMG_SECRET)]))
      rows = rowsOf(sid)
      eq('assistant 占位路径：state 损坏仍降级归档到安全 scope 并 diag',
        rows.length === 1 && rows[0]?.role === 'assistant' &&
          isPlaceholderText(rows[0]?.text) && rows[0]?.scope === '__global__' &&
          diagNamed(env.st, 'assistant-state-FAILED').length === 1,
        JSON.stringify({ rows, diags: env.st.diags.map((d) => d[0]) }))
    }

    // ================================================================ user
    {
      env = makeEnv()
      sid = 'c33-user-image'
      await env.user(aSession(sid), uEvent(1, 1, [imgBlock(USER_IMG_SECRET)]))
      rows = rowsOf(sid)
      row = rows[0]
      eq('user 仅图片：archive 写入 1 条占位且含「图片×1」、role=user',
        rows.length === 1 && row?.role === 'user' && isPlaceholderText(row?.text) &&
          row?.text.includes('图片×1') && row?.scope === 'C33Scope' &&
          row?.session_id === sid && row?.turn === 1 && row?.step === 1 &&
          secretNeedles.every((n) => !String(row.text).includes(n)),
        JSON.stringify(rows))
      eq('user 仅图片：占位不进入情绪分析输入（analyzed 仍是空文本）',
        env.st.analyzed.length === 1 && env.st.analyzed[0] === '',
        JSON.stringify(env.st.analyzed))
      const d = diagNamed(env.st, 'archive-user')
      eq('user 仅图片：diagnostic 标 placeholder=true',
        d.length === 1 && d[0]?.placeholder === true, JSON.stringify(d))
    }
    {
      env = makeEnv()
      sid = 'c33-user-file'
      await env.user(aSession(sid), uEvent(1, 2, [fileBlock(FILE_SECRET)]))
      rows = rowsOf(sid)
      eq('user 仅文件：archive 写入 1 条占位且含「文件×1」、role=user、无本体泄漏',
        rows.length === 1 && rows[0]?.role === 'user' &&
          isPlaceholderText(rows[0]?.text) && rows[0].text.includes('文件×1') &&
          secretNeedles.every((n) => !String(rows[0].text).includes(n)),
        JSON.stringify(rows))
    }
    {
      env = makeEnv()
      sid = 'c33-user-text'
      const normalText = '普通用户消息：原文照旧归档'
      await env.user(aSession(sid), uEvent(2, 1, [{ type: 'text', text: normalText }]))
      rows = rowsOf(sid)
      eq('user 普通文本：原样归档、不附加占位、情绪输入仍是原文',
        rows.length === 1 && rows[0]?.text === normalText && rows[0]?.role === 'user' &&
          !isPlaceholderText(rows[0]?.text) &&
          env.st.analyzed.length === 1 && env.st.analyzed[0] === normalText,
        JSON.stringify({ text: rows.map((r) => r.text), analyzed: env.st.analyzed }))
    }
    {
      env = makeEnv()
      sid = 'c33-user-mixed'
      await env.user(
        aSession(sid),
        uEvent(2, 2, [{ type: 'text', text: '这张图说明问题' }, imgBlock(USER_IMG_SECRET)]),
      )
      rows = rowsOf(sid)
      eq('user 文本+附件混排：只写 1 条、内容仍是原文、不混入占位',
        rows.length === 1 && rows[0]?.text === '这张图说明问题' &&
          !isPlaceholderText(rows[0]?.text),
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-user-blank'
      await env.user(aSession(sid), uEvent(3, 1, [{ type: 'text', text: '   ' }]))
      rows = rowsOf(sid)
      eq('user 纯空白无线程附件：仍不归档（原有空文本规则不变）', rows.length === 0,
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-user-blank-image'
      await env.user(
        aSession(sid),
        uEvent(3, 2, [{ type: 'text', text: '   ' }, imgBlock(USER_IMG_SECRET)]),
      )
      rows = rowsOf(sid)
      eq('user 纯空白+图片：按附件消息归档占位',
        rows.length === 1 && isPlaceholderText(rows[0]?.text), JSON.stringify(rows))
    }
    {
      env = makeEnv()
      sid = 'c33-user-punct'
      await env.user(aSession(sid), uEvent(4, 1, [{ type: 'text', text: '。' }]))
      rows = rowsOf(sid)
      eq('user 纯标点无线程附件：不归档（与 assistant 侧同款判据）',
        rows.length === 0,
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-user-punct-image'
      await env.user(
        aSession(sid),
        uEvent(4, 2, [{ type: 'text', text: '。！？' }, imgBlock(USER_IMG_SECRET)]),
      )
      rows = rowsOf(sid)
      row = rows[0]
      eq('user 纯标点+图片：归档为带 role=user 的占位（不把纯标点当正文）',
        rows.length === 1 && row?.role === 'user' &&
          isPlaceholderText(row?.text) && row?.text.includes('图片×1') &&
          !String(row?.text).includes('。！？') &&
          secretNeedles.every((n) => !String(row.text).includes(n)),
        JSON.stringify(rows.map((r) => r.text)))
      const d = diagNamed(env.st, 'archive-user')
      eq('user 纯标点+图片：diagnostic 标 placeholder=true，情绪输入仍是原文标点',
        d.length === 1 && d[0]?.placeholder === true &&
          env.st.analyzed.length === 1 && env.st.analyzed[0] === '。！？',
        `d=${JSON.stringify(d)} analyzed=${JSON.stringify(env.st.analyzed)}`)
    }
    {
      env = makeEnv()
      sid = 'c33-user-punct-file'
      await env.user(
        aSession(sid),
        uEvent(4, 3, [{ type: 'text', text: '  ……！！？？、；：\n' }, fileBlock(FILE_SECRET)]),
      )
      rows = rowsOf(sid)
      eq('user 标点/符号串+文件：归档占位且含「文件×1」、不带标点正文与附件本体',
        rows.length === 1 && rows[0]?.role === 'user' &&
          isPlaceholderText(rows[0]?.text) && rows[0].text.includes('文件×1') &&
          !String(rows[0].text).includes('……！！？？、；：') &&
          secretNeedles.every((n) => !String(rows[0].text).includes(n)),
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv()
      sid = 'c33-user-symbol-emoji'
      await env.user(aSession(sid), uEvent(4, 4, [{ type: 'text', text: '😀😀' }]))
      rows = rowsOf(sid)
      eq('user 纯 emoji（\\p{S}，assistant 侧刻意不拦）：仍按原文归档',
        rows.length === 1 && rows[0]?.text === '😀😀',
        JSON.stringify(rows.map((r) => r.text)))
    }
    {
      env = makeEnv({ failState: true })
      sid = 'c33-user-statefail'
      await env.user(aSession(sid), uEvent(5, 1, [imgBlock(USER_IMG_SECRET)]))
      rows = rowsOf(sid)
      eq('user 占位路径：state 损坏仍降级归档到安全 scope 并 diag',
        rows.length === 1 && rows[0]?.role === 'user' &&
          isPlaceholderText(rows[0]?.text) && rows[0]?.scope === '__global__' &&
          diagNamed(env.st, 'user-state-FAILED').length === 1,
        JSON.stringify({ rows, diags: env.st.diags.map((d) => d[0]) }))
    }

    // ================================================================ 全局泄漏检查
    const leaks = allRows().filter((r) =>
      secretNeedles.some((n) => String(r.text).includes(n)))
    eq('archive 全表没有任何附件本体/base64/附件 id/文件名泄漏',
      leaks.length === 0, JSON.stringify(leaks.map((r) => r.text)))
  } finally {
    try { store.close() } catch {}
    try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }
  return results
}

// ============================================================ ① 真实源码行为
console.log('=== C33 archive 附件占位（真实 index.js 监听器 + 临时 SQLite）===')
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
    label: 'assistant 仅附件恢复直接 return（不写占位）',
    from: `      if (archivePlaceholder === null) {
        if (text.trim() === '' || /^[\\p{P}\\s]+$/u.test(text)) return
      }`,
    to: `      if (text.trim() === '' || /^[\\p{P}\\s]+$/u.test(text)) return`,
  },
  {
    id: 'M2',
    label: 'user 仅附件被归档条件拒绝（退回 text.trim() !== \'\'）',
    from: `if (dbStoreExists() && archiveText !== null) {`,
    to: `if (dbStoreExists() && text.trim() !== '') {`,
  },
  {
    id: 'M3',
    label: '占位里泄漏附件块内容（JSON.stringify(content)）',
    from: "  return `[非文本消息占位：仅含${parts.join('、')}，未保存附件本体]`",
    to: "  return `[非文本消息占位：仅含${parts.join('、')}，未保存附件本体] ${JSON.stringify(content)}`",
  },
  {
    id: 'M4',
    label: 'assistant 混排把占位附加到原文（破坏文本路径不变）',
    from: `let archiveText = textIsArchivable ? text : archivePlaceholder`,
    to: `let archiveText = textIsArchivable ? text + (archivePlaceholder ? '\\n' + archivePlaceholder : '') : archivePlaceholder`,
  },
  {
    id: 'M5',
    label: 'user 混排把占位附加到原文（同一条混排出现占位）',
    from: `const archiveText = textIsArchivable ? text : archivePlaceholder`,
    to: `const archiveText = textIsArchivable ? text + (archivePlaceholder ? '\\n' + archivePlaceholder : '') : archivePlaceholder`,
  },
  {
    id: 'M6',
    label: 'assistant 去重检查失效（同一条占位重复写入）',
    from: `if (handledMessageIds.has(messageId)) return`,
    to: `if (false) return`,
  },
  {
    id: 'M7',
    label: '占位重新计入按轮心跳快照（凭空多出 withoutHeartbeat）',
    from: `            !archiveIsPlaceholder &&
            session !== undefined && session !== null && Number.isInteger(payload.turn)`,
    to: `            session !== undefined && session !== null && Number.isInteger(payload.turn)`,
  },
  {
    id: 'M8',
    label: '没有附件块也返回占位（纯标点/空白被误归档）',
    from: `  if (counts.size === 0) return null`,
    to: `  if (counts.size === 0) return '[非文本消息占位：仅含附件×1，未保存附件本体]'`,
  },
  {
    id: 'M9',
    label: 'file 类型被忽略（只认 image）',
    from: `if (type !== 'image' && type !== 'file' && type !== 'attachment') continue`,
    to: `if (type !== 'image') continue`,
  },
  {
    id: 'M10',
    label: 'user 侧恢复旧判据（只判 trim 为空）→ 纯标点不再走占位/拦截',
    from: `      const textIsArchivable = text.trim() !== '' && !/^[\\p{P}\\s]+$/u.test(text)
      const archiveText = textIsArchivable ? text : archivePlaceholder`,
    to: `      const textIsArchivable = text.trim() !== ''
      const archiveText = textIsArchivable ? text : archivePlaceholder`,
  },
]

const MUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c33-mut-'))
tempDirs.push(MUT_DIR)
try {
  for (const m of MUTATIONS) {
    if (!SRC.includes(m.from)) {
      check(`${m.id} 变异锚点命中`, false, '源码里找不到 from 片段')
      continue
    }
    const copy = path.join(MUT_DIR, `index.${m.id}.js`)
    const mutated = SRC.replace(m.from, m.to)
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

console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`)
if (bad.length) {
  console.log('\n失败明细：')
  for (const b of bad) console.log('  - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
