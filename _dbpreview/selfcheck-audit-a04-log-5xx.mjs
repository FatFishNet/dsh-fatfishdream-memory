/**
 * A04 回归（行为级 + 变异自证）：`/api/dsh-memory/log` 内部错误不许再返回 400，
 * 补记不许把「库忙 / 磁盘满 / 库不可用」当成不可重试的请求错而永久丢弃（硬约束 15）。
 *
 * ## 测什么
 *
 *   A. 从源码抽出的**真实 `/log` handler**（注入假 dbStore / diag / json）：
 *      · 记忆库不可用 → 503 + `{ ok:false, error:'记忆库不可用', retryable:true }`
 *      · appendLog 抛 SQLITE_BUSY / FULL / IOERR / CANTOPEN / READONLY → 503 + retryable:true
 *      · 未预期内部异常 → 500 + retryable 布尔值（不再 400）
 *      · 输入错误（空正文 / 非法 topic / cwd 不是目录 / 坏 JSON / 超大 body）→ 400（413），不可重试
 *      · 全部内部错误都有 diag 留痕（不静默）
 *   B. 从源码抽出的**真实 `runBackfillTask`**：
 *      · 503 / 500 / 429 → 可重试；400 且未标 retryable → 不可重试
 *      · 4xx 但响应体 `retryable:true` → 可重试
 *      · 200 + `ok:false` + `retryable:true` → 可重试；200 + `ok:false` → 不重试
 *      · 网络异常 / 15 秒级 POST 超时（假 fetch + 假 AbortSignal.timeout）→ 可重试
 *      · `backfill-post-failed` diag 带 retryable 字段
 *   C. 真实 `apply()` 注册的 `/log` 路由（临时根 + 假 ctx）：
 *      · 库不可用（`memory.db` 造成目录）→ 503 + retryable:true
 *      · 输入校验 → 400；正常写入 → 200
 *
 * ## 为什么用子进程跑每一套
 *
 * 真实 `apply()` 持有 SQLite 句柄，Windows 上要等进程退出才释放（见
 * `selfcheck-route-hardening.mjs` 的注释）。把 A/B/C 整套放进子进程执行，
 * 子进程退出后父进程就能干净删掉系统临时目录，不残留文件、不碰真实记忆根。
 *
 * ## 变异自证
 *
 * 在系统临时目录的 `index.js` 副本上把关键改动改回旧行为（内部错误回 400、
 * 库不可用回 400、补记不再读响应体 retryable、200+ok:false 恒不重试），
 * 断言必须至少红 ≥1 条，证明断言不是恒真。临时目录用完即删。
 *
 * 安全边界：全程临时目录，不访问 `D:\dsh-fatfishdream-memory`、不写 memory.db、
 * 不动 policy.md、不启动真实服务、不注册工具。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const SCRIPT = fileURLToPath(import.meta.url)

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}  ← ${detail}`)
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
    // regex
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

/** 抽出 `function NAME(...) { ... }` 的声明文本。 */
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

/** 抽出路由 `path: '/api/dsh-memory/log'` 的 `handler: ...` 表达式文本。 */
function extractLogHandlerExpr(masked, src) {
  const routeAt = src.indexOf("path: '/api/dsh-memory/log'")
  if (routeAt < 0) throw new Error("源码里找不到 /log 路由")
  const head = 'handler: '
  const at = masked.indexOf(head, routeAt)
  if (at < 0) throw new Error('/log 路由找不到 handler')
  const open = masked.indexOf('{', at + head.length)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('/log handler 括号没配对')
  return src.slice(at + head.length, end + 1)
}

/** 抽出 `const TOPIC_WHITELIST = [ ... ]` 的数组字面量并求值。 */
function extractTopicWhitelist(masked, src) {
  const head = 'const TOPIC_WHITELIST = '
  const at = masked.indexOf(head)
  if (at < 0) throw new Error('找不到 TOPIC_WHITELIST')
  const open = masked.indexOf('[', at + head.length)
  let depth = 0
  let end = -1
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '[') depth++
    else if (masked[i] === ']') { depth--; if (depth === 0) { end = i; break } }
  }
  if (end < 0) throw new Error('TOPIC_WHITELIST 括号没配对')
  return new Function(`return (${src.slice(open, end + 1)})`)()
}

// ============================================================
// 子进程模式：跑 A + B + C 全部断言，输出 RESULT_JSON
// ============================================================
async function runChild(config) {
  const { pluginDir, root, label } = config
  const src = fs.readFileSync(path.join(pluginDir, 'index.js'), 'utf8')
  const masked = maskCode(src)
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })

  // 重定向 homedir，防止 apply() 的 writePointer() 覆盖用户真实指针
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  process.env.USERPROFILE = home
  process.env.HOME = home

  // ---- 从源码抽出真实纯函数与 helper ----
  const classifyLogRouteError = new Function(`return (${extractFunctionDecl(masked, src, 'classifyLogRouteError')})`)()
  const TOPIC_WHITELIST = extractTopicWhitelist(masked, src)
  const helpers = new Function('TOPIC_WHITELIST', `
    const SUMMARY_MAX = 35
    const KEYWORDS_MAX = 8
    ${extractFunctionDecl(masked, src, 'stripParamTail')}
    ${extractFunctionDecl(masked, src, 'sanitizeTopic')}
    ${extractFunctionDecl(masked, src, 'sanitizeSummary')}
    ${extractFunctionDecl(masked, src, 'sanitizeKeywords')}
    return { sanitizeTopic, sanitizeSummary, sanitizeKeywords }
  `)(TOPIC_WHITELIST)
  const isDirectoryPath = new Function(`return (${extractFunctionDecl(masked, src, 'isDirectoryPath')})`)()
  const validateLogScopeName = new Function(`return (${extractFunctionDecl(masked, src, 'validateLogScopeName')})`)()
  // C26：/log 的 sid 校验 / 内部补记凭据。从源码抽真实函数与常量，不抄逻辑。
  const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(masked)?.[1] ?? NaN)
  const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN)
  const BACKFILL_AUTH_HEADER = /const BACKFILL_AUTH_HEADER = '([^']+)'/.exec(masked)?.[1] ?? ''
  const isValidSessionId = new Function('SESSION_ID_MAX_LEN',
    `return (${extractFunctionDecl(masked, src, 'isValidSessionId')})`)(SESSION_ID_MAX_LEN)
  const capSessionMap = new Function(`return (${extractFunctionDecl(masked, src, 'capSessionMap')})`)()
  const isInternalBackfillRequest = new Function('BACKFILL_AUTH_HEADER', 'timingSafeEqual',
    `return (${extractFunctionDecl(masked, src, 'isInternalBackfillRequest')})`)(BACKFILL_AUTH_HEADER, timingSafeEqual)
  const A04_TEST_NONCE = 'a04-test-nonce-0123456789abcdef'
  const countHeartbeat = new Function(`return (${extractFunctionDecl(masked, src, 'countHeartbeat')})`)()
  const isHeartbeatLast = new Function(`return (${extractFunctionDecl(masked, src, 'isHeartbeatLast')})`)()
  const logHandlerExpr = extractLogHandlerExpr(masked, src)
  const backfillExpr = extractConstExpr(masked, src, 'runBackfillTask')
  // A06：/log 记账收口到 apply 内的 recordTurnLogWrite，随 handler 一起注入同一闭包
  const recordTurnLogWriteExpr = extractFunctionDecl(masked, src, 'recordTurnLogWrite')

  const HANDLER_PARAMS = [
    'diag', 'json', 'dbStoreExists', 'readBody', 'sanitizeTopic', 'TOPIC_WHITELIST',
    'sanitizeSummary', 'sanitizeKeywords', 'isDirectoryPath', 'store', 'readStateSync',
    'noteMigrateWindowWrite', 'dbStore', 'turnActivity', 'logRouteHits', 'turnLogWrites',
    'currentTurn', 'readHeartbeat', 'countHeartbeat', 'isHeartbeatLast', 'classifyLogRouteError',
    'validateLogScopeName', 'isValidSessionId', 'isInternalBackfillRequest', 'capSessionMap',
    'SESSION_STATE_LIMIT', 'BACKFILL_NONCE',
  ]
  const makeLogHandler = new Function(...HANDLER_PARAMS, `"use strict";\n${recordTurnLogWriteExpr}\nreturn (${logHandlerExpr})`)
  const makeBackfill = new Function(
    'diag', 'generateBackfillText', 'resolveLocalBaseUrl', 'fetch', 'AbortSignal',
    'BACKFILL_POST_TIMEOUT_MS', 'Date', 'validateLogScopeName',
    'BACKFILL_AUTH_HEADER', 'BACKFILL_NONCE',
    `"use strict";\nreturn (${backfillExpr})`,
  )

  function callLog(opts = {}) {
    const {
      body = { text: 'A04 行为级测试正文', scope: 'a04-probe', topic: '开发日志' },
      rawBody = null,
      dbStoreExists = true,
      appendLog = () => ({ id: 42, project: 'a04-probe', bytes: 12, summary: '摘要' }),
      readBodyImpl = null,
    } = opts
    const diags = []
    const out = { status: null, payload: null }
    const json = (res, status, payload) => { out.status = status; out.payload = payload }
    const readBody = readBodyImpl ?? (async () => body)
    const dbStore = { appendLog }
    const handler = makeLogHandler(
      (stage, detail) => diags.push({ stage, detail }),
      json,
      () => dbStoreExists,
      readBody,
      helpers.sanitizeTopic,
      TOPIC_WHITELIST,
      helpers.sanitizeSummary,
      helpers.sanitizeKeywords,
      isDirectoryPath,
      { resolveProjectKey: () => ({ scope: 'a04-probe' }) },
      () => ({}),
      () => {},
      dbStore,
      new Map(), new Map(), new Map(), new Map(),
      () => '',
      countHeartbeat, isHeartbeatLast,
      classifyLogRouteError,
      validateLogScopeName,
      isValidSessionId,
      isInternalBackfillRequest,
      capSessionMap,
      SESSION_STATE_LIMIT,
      A04_TEST_NONCE,
    )
    const req = {
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(rawBody ?? JSON.stringify(body), 'utf8')
      },
    }
    return handler(req, {}).then(() => ({ ...out, diags }))
  }

  function callBackfill(opts = {}) {
    const {
      fetchImpl = async () => ({ ok: false, status: 503, text: async () => '{"ok":false,"error":"记忆库不可用","retryable":true}' }),
      signalImpl = (ms) => ({ ms }),
      timeoutMs = 15000,
    } = opts
    const diags = []
    const fn = makeBackfill(
      (stage, detail) => diags.push({ stage, detail }),
      async () => ({ ok: true, text: 'A04 补记正文' }),
      () => ({ ok: true, base: 'http://127.0.0.1:9', from: 'fake' }),
      fetchImpl,
      { timeout: signalImpl },
      timeoutMs,
      Date,
      validateLogScopeName,
      BACKFILL_AUTH_HEADER,
      A04_TEST_NONCE,
    )
    return fn({
      key: 'a04:1', sessionId: 'a04', turn: 1, scope: 'a04-probe', cwd: null,
      topic: '开发日志', userText: '用户', assistantText: '助手', enqueuedAt: 1,
    }).then((out) => ({ out, diags }))
  }

  // ============================================================
  // A：从源码抽出的真实 /log handler
  // ============================================================
  console.log(`=== A：真实 /log handler（${label}）===`)

  {
    const r = await callLog({ dbStoreExists: false })
    eq('A1 记忆库不可用 → 503（不是 400）', r.status === 503, `status=${r.status}`)
    eq('A1 记忆库不可用 → retryable:true', r.payload?.retryable === true, JSON.stringify(r.payload))
    eq('A1 记忆库不可用 → error 保留「记忆库不可用」', r.payload?.error === '记忆库不可用', String(r.payload?.error))
    eq('A1 记忆库不可用 → 有 diag 留痕', r.diags.some((d) => d.stage === 'log-db-unavailable'), '')
  }

  for (const [tag, err, haystack] of [
    ['SQLITE_BUSY', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }), 'database is locked'],
    ['SQLITE_FULL', Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }), 'full'],
    ['SQLITE_IOERR', Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }), 'I/O error'],
    ['SQLITE_CANTOPEN', Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' }), 'unable to open'],
    ['SQLITE_READONLY', Object.assign(new Error('attempt to write a readonly database'), { code: 'SQLITE_READONLY' }), 'readonly'],
    ['SQLITE_LOCKED', Object.assign(new Error('database table is locked'), { code: 'SQLITE_LOCKED' }), 'locked'],
  ]) {
    const r = await callLog({ appendLog: () => { throw err } })
    eq(`A2 ${tag} → 503 + retryable:true`,
      r.status === 503 && r.payload?.retryable === true && r.payload?.ok === false,
      `status=${r.status} payload=${JSON.stringify(r.payload)}`)
    eq(`A2 ${tag} → error 保留原始文案`, String(r.payload?.error ?? '').includes(haystack), String(r.payload?.error))
    eq(`A2 ${tag} → log-write-FAILED diag 带 status/kind/retryable`,
      r.diags.some((d) => d.stage === 'log-write-FAILED' &&
        d.detail?.status === 503 && d.detail?.retryable === true), JSON.stringify(r.diags))
  }

  {
    const r = await callLog({ appendLog: () => { throw new TypeError('unexpected boom') } })
    eq('A3 未预期内部异常 → 500（不再 400）', r.status === 500, `status=${r.status}`)
    eq('A3 未预期内部异常 → 带布尔 retryable',
      typeof r.payload?.retryable === 'boolean' && r.payload?.ok === false,
      JSON.stringify(r.payload))
    eq('A3 未预期内部异常 → 有 diag 留痕',
      r.diags.some((d) => d.stage === 'log-write-FAILED' && d.detail?.status === 500), '')
  }

  {
    const r = await callLog({ body: { text: '   ', scope: 'a04-probe' } })
    eq('A4 空正文 → 400', r.status === 400, `status=${r.status}`)
    const r2 = await callLog({ body: { text: '正文', topic: '不在白名单', scope: 'a04-probe' } })
    eq('A4 非法 topic → 400', r2.status === 400, `status=${r2.status}`)
    const r3 = await callLog({ body: { text: '正文' }, readBodyImpl: async () => ({ text: '正文', cwd: path.join(root, 'no-such-dir') }) })
    // 走真实 isDirectoryPath 判 cwd 不是目录
    eq('A4 cwd 不是目录 → 400', r3.status === 400, `status=${r3.status}`)
    const badJson = Object.assign(new Error('请求体不是合法 JSON'), { code: 'INVALID_BODY_JSON' })
    const r4 = await callLog({ readBodyImpl: async () => { throw badJson } })
    eq('A4 readBody 的 JSON 解析错误 → 400 且 retryable:false',
      r4.status === 400 && r4.payload?.retryable === false, `status=${r4.status} payload=${JSON.stringify(r4.payload)}`)
    const tooLarge = Object.assign(new Error('请求体过大（上限 8MB）'), { code: 'BODY_TOO_LARGE' })
    const r5 = await callLog({ readBodyImpl: async () => { throw tooLarge } })
    eq('A4 超大 body → 413（4xx，不可重试）',
      r5.status === 413 && r5.payload?.retryable === false, `status=${r5.status} payload=${JSON.stringify(r5.payload)}`)
  }

  {
    const r = await callLog()
    eq('A5 正常写入 → 200 ok:true（无回归）', r.status === 200 && r.payload?.ok === true,
      `status=${r.status} payload=${JSON.stringify(r.payload)}`)
  }

  // ============================================================
  // B：从源码抽出的真实 runBackfillTask
  // ============================================================
  console.log('\n=== B：真实 runBackfillTask（' + label + '）===')

  {
    const body = { ok: false, error: '记忆库不可用', retryable: true }
    const r = await callBackfill({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => JSON.stringify(body) }) })
    eq('B1 503 → retryable:true', r.out.ok === false && r.out.retryable === true, JSON.stringify(r.out))
    eq('B1 backfill-post-failed diag 带 retryable:true',
      r.diags.some((d) => d.stage === 'backfill-post-failed' && d.detail?.status === 503 && d.detail?.retryable === true),
      JSON.stringify(r.diags))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: false, status: 500, text: async () => '{"ok":false}' }) })
    eq('B2 500（无 retryable 字段）→ retryable:true（>=500）', r.out.retryable === true, JSON.stringify(r.out))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: false, status: 429, text: async () => '{"ok":false}' }) })
    eq('B3 429 → retryable:true', r.out.retryable === true, JSON.stringify(r.out))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: false, status: 400, text: async () => '{"ok":false,"error":"正文不能为空"}' }) })
    eq('B4 400 且未标 retryable → retryable:false（仍放弃）', r.out.retryable === false, JSON.stringify(r.out))
    eq('B4 400 diag 带 retryable:false',
      r.diags.some((d) => d.stage === 'backfill-post-failed' && d.detail?.retryable === false), '')
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: false, status: 400, text: async () => '{"ok":false,"error":"记忆库不可用","retryable":true}' }) })
    eq('B5 4xx 但服务端标 retryable:true → retryable:true', r.out.retryable === true, JSON.stringify(r.out))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, retryable: true }) }) })
    eq('B6 200 + ok:false + retryable:true → retryable:true', r.out.ok === false && r.out.retryable === true, JSON.stringify(r.out))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false }) }) })
    eq('B7 200 + ok:false（无 retryable）→ retryable:false', r.out.ok === false && r.out.retryable === false, JSON.stringify(r.out))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, id: 99 }) }) })
    eq('B8 200 + ok:true → ok:true 且 retryable:false', r.out.ok === true && r.out.retryable === false, JSON.stringify(r.out))
  }
  {
    const r = await callBackfill({ fetchImpl: async () => { throw Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' }) } })
    eq('B9 网络异常 → retryable:true', r.out.ok === false && r.out.retryable === true, JSON.stringify(r.out))
  }
  {
    // 15 秒级超时场景：假 AbortSignal.timeout(15000) + 假 fetch 抛 TimeoutError
    let seenMs = null
    const r = await callBackfill({
      timeoutMs: 15000,
      signalImpl: (ms) => { seenMs = ms; return { ms, aborted: true } },
      fetchImpl: async (_url, init) => {
        if (init?.signal?.ms !== 15000) throw new Error('signal 未透传')
        const e = new Error('The operation was aborted due to timeout')
        e.name = 'TimeoutError'
        throw e
      },
    })
    eq('B10 15 秒级 POST 超时 → 假 fetch 模拟 TimeoutError，retryable:true',
      seenMs === 15000 && r.out.ok === false && r.out.retryable === true && r.out.detail?.errorName === 'TimeoutError',
      `seenMs=${seenMs} out=${JSON.stringify(r.out)}`)
  }

  // ============================================================
  // C：真实 apply() 注册的 /log 路由
  // ============================================================
  console.log('\n=== C：真实 apply() 路由（' + label + '）===')

  const { apply } = await import(pathToFileUrl(path.join(pluginDir, 'index.js')) + `?a04=${encodeURIComponent(label)}`)
  function makeFakeContext(routes) {
    const noop = () => {}
    const ctx = {
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      on: () => noop,
      effect: (factory) => {
        try { const d = typeof factory === 'function' ? factory() : undefined; if (typeof d === 'function') d() } catch {}
        return noop
      },
      get: () => undefined,
      inject: (names, cb) => {
        const injected = { effect: ctx.effect }
        if (names.includes('webServer')) {
          injected.webServer = { register: (route) => { routes.push(route); return noop }, getOrigin: () => 'http://127.0.0.1:7859' }
        }
        if (names.includes('commands')) injected.commands = { register: () => noop }
        try { cb(injected) } catch {}
        return noop
      },
      systemPrompt: { context: () => noop },
      fiber: undefined,
    }
    return ctx
  }
  function makeReq(body, rawText = null) {
    return {
      method: 'POST',
      url: '/api/dsh-memory/log',
      headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(rawText ?? JSON.stringify(body), 'utf8')
      },
    }
  }
  async function callRealRoute(route, body, rawText = null) {
    const out = { status: null, payload: null }
    const res = {
      writeHead(status) { out.status = status },
      end(text) { try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } } },
    }
    await route.handler(makeReq(body, rawText), res)
    return out
  }

  const goodRoot = path.join(root, 'good-root')
  fs.mkdirSync(goodRoot, { recursive: true })
  const goodRoutes = []
  apply(makeFakeContext(goodRoutes), { root: goodRoot })
  const logRoute = goodRoutes.find((r) => r.path === '/api/dsh-memory/log')
  eq('C0 捕获到真实 /log 路由', typeof logRoute?.handler === 'function', `${goodRoutes.length} 条`)

  if (logRoute) {
    const ok = await callRealRoute(logRoute, { text: 'A04 正常写入', scope: 'a04-real-route', topic: '开发日志' })
    eq('C1 正常写入 → 200 ok:true', ok.status === 200 && ok.payload?.ok === true, JSON.stringify(ok))
    const empty = await callRealRoute(logRoute, { text: '  ', scope: 'a04-real-route' })
    eq('C2 空正文 → 400', empty.status === 400, `status=${empty.status}`)
    const badTopic = await callRealRoute(logRoute, { text: '正文', scope: 'a04-real-route', topic: '非法主题' })
    eq('C3 非法 topic → 400', badTopic.status === 400, `status=${badTopic.status}`)
    const badCwd = await callRealRoute(logRoute, { text: '正文', cwd: path.join(root, 'no-such-dir') })
    eq('C4 cwd 不是目录 → 400', badCwd.status === 400, `status=${badCwd.status}`)
    const badJson = await callRealRoute(logRoute, null, '{ 这不是 JSON ')
    eq('C5 坏 JSON body → 400', badJson.status === 400, `status=${badJson.status} payload=${JSON.stringify(badJson.payload)}`)
  }

  const badRoot = path.join(root, 'db-unavailable')
  fs.mkdirSync(path.join(badRoot, 'memory.db'), { recursive: true }) // SQLite 打不开目录 → dbStore 不可用
  const badRoutes = []
  apply(makeFakeContext(badRoutes), { root: badRoot })
  const downRoute = badRoutes.find((r) => r.path === '/api/dsh-memory/log')
  if (downRoute) {
    const down = await callRealRoute(downRoute, { text: 'A04 库不可用', scope: 'a04-real-route', topic: '开发日志' })
    eq('C6 真实路由：记忆库不可用 → 503', down.status === 503, `status=${down.status} payload=${JSON.stringify(down.payload)}`)
    eq('C6 真实路由：记忆库不可用 → retryable:true + 文案保留',
      down.payload?.retryable === true && down.payload?.error === '记忆库不可用', JSON.stringify(down.payload))
  } else {
    eq('C6 捕获到库不可用场景的真实 /log 路由', false, '路由未注册')
  }

  return results
}

function pathToFileUrl(p) {
  return 'file:///' + p.replace(/\\/g, '/').replace(/^([A-Za-z]:)/, (_, d) => d.toLowerCase())
}

// ============================================================
// 父进程：跑真实源码 + 变异自证 + 清理临时目录
// ============================================================
function runInChild(pluginDir, root, label) {
  const r = runCaptured([SCRIPT, '--child'], {
    env: { ...process.env, A04_CHILD_CONFIG: JSON.stringify({ pluginDir, root, label }) },
    timeout: 90000,
  })
  if (r.status !== 0) {
    return { results: [], error: `子进程 exit=${r.status}：${(r.stdout + r.stderr).slice(-600)}` }
  }
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT_JSON:'))
  if (!line) return { results: [], error: `子进程没有输出 RESULT_JSON：${r.stdout.slice(-600)}${r.stderr.slice(-400)}` }
  try {
    return { results: JSON.parse(line.slice('RESULT_JSON:'.length)), stdout: r.stdout }
  } catch (e) {
    return { results: [], error: `RESULT_JSON 解析失败：${String(e)}` }
  }
}

// 子进程入口必须先于父进程逻辑（父进程末尾会 process.exit）
if (process.argv.includes('--child')) {
  const config = JSON.parse(process.env.A04_CHILD_CONFIG || '{}')
  runChild(config)
    .then((results) => {
      console.log('RESULT_JSON:' + JSON.stringify(results))
      process.exit(0)
    })
    .catch((e) => {
      console.error('A04_CHILD_FAILED', e?.stack ?? e)
      process.exit(2)
    })
} else {
  await runParent()
}

async function runParent() {
console.log('=== A04 回归：/log 内部错误 5xx + 补记 retryable ===\n')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'a04-log-5xx-'))
try {
  // ① 真实源码（直接跑生产插件目录，root 隔离在系统临时目录）
  const realRoot = path.join(TMP, 'real-run')
  fs.mkdirSync(realRoot, { recursive: true })
  const real = runInChild(PLUGIN_DIR, realRoot, 'real')
  check('真实源码：子进程完整跑完（无异常）', real.error === undefined, real.error ?? '')
  const realRed = (real.results ?? []).filter((r) => !r.ok)
  if (real.stdout) {
    for (const line of real.stdout.split('\n')) {
      if (line.startsWith('=== A') || line.startsWith('=== B') || line.startsWith('=== C')) console.log(line)
    }
  }
  console.log(`  真实源码行为断言：PASS=${real.results.length - realRed.length} FAIL=${realRed.length}`)
  check(`真实源码：全部断言通过（红 ${realRed.length} / 共 ${real.results.length}）`,
    real.error === undefined && real.results.length >= 40 && realRed.length === 0,
    realRed.slice(0, 6).map((r) => r.name).join('；'))

  // ② 变异自证：系统临时目录的 index.js 副本改回旧行为
  console.log('\n=== 变异自证：改回旧行为后断言必须红 ≥1 ===\n')
  const SRC = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8')
  const MUTANTS = [
    {
      label: 'M1 /log catch 回 400',
      from: '            json(res, classified.status, {\n              ok: false,\n              error: String(error?.message ?? error),\n              retryable: classified.retryable,\n            })',
      to: '            json(res, 400, { ok: false, error: String(error?.message ?? error) })',
    },
    {
      label: 'M2 记忆库不可用回 400',
      from: "return json(res, 503, { ok: false, error: '记忆库不可用', retryable: true })",
      to: "return json(res, 400, { ok: false, error: '记忆库不可用' })",
    },
    {
      label: 'M3 补记不再读响应体 retryable',
      from: 'const retryable = bodyRetryable === true || res.status >= 500 || res.status === 429',
      to: 'const retryable = res.status >= 500 || res.status === 429',
    },
    {
      label: 'M4 补记 200+ok:false 恒不重试',
      from: 'retryable: json?.ok !== true && json?.retryable === true,',
      to: 'retryable: false,',
    },
  ]
  for (let i = 0; i < MUTANTS.length; i++) {
    const mu = MUTANTS[i]
    const n = SRC.split(mu.from).length - 1
    check(`${mu.label}：变异锚点唯一`, n === 1, `实际 ${n} 处`)
    if (n !== 1) continue
    const mutated = SRC.replace(mu.from, mu.to)
    check(`${mu.label}：变异确实改到了源码`, mutated !== SRC, '')
    const mutPlugin = path.join(TMP, `mut-${i}`, 'plugin')
    fs.cpSync(PLUGIN_DIR, mutPlugin, { recursive: true })
    fs.writeFileSync(path.join(mutPlugin, 'index.js'), mutated, 'utf8')
    const mutRoot = path.join(TMP, `mut-${i}`, 'root')
    fs.mkdirSync(mutRoot, { recursive: true })
    const got = runInChild(mutPlugin, mutRoot, mu.label)
    check(`${mu.label}：变异副本子进程完整跑完`, got.error === undefined, got.error ?? '')
    const red = (got.results ?? []).filter((r) => !r.ok)
    console.log(`  ${mu.label}：红 ${red.length}/${got.results.length} 条 —— 例：${red.slice(0, 3).map((r) => r.name).join(' / ')}`)
    check(`${mu.label}：断言红 ≥1（证明断言不是恒真）`, red.length >= 1,
      red.length === 0 ? '全绿 = 断言恒真，变异无效' : red.slice(0, 3).map((r) => r.name).join('；'))
  }
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  } catch (e) {
    console.log(`  （临时目录清理失败：${TMP} — ${String(e?.message ?? e)}）`)
  }
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
}
