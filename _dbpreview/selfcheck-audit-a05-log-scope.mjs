/**
 * A05 回归（行为级 + 变异自证）：`/log` 必须有「已登记项目的 cwd」或「显式合法 scope」，
 * 补记 `scope=null` 不入队；删掉 `process.cwd()` 回落，杜绝凭空造出假 scope（硬约束 15）。
 *
 * ## 测什么（全部执行从源码抽出的真实代码，不抄逻辑）
 *
 *   A. 真实 `/log` handler：cwd 缺失/非字符串/空串/纯空白/根目录/不存在/文件/未登记目录 → 400；
 *      注册检查必须拦住 resolveProjectKey 对未登记目录算出的 basename scope。
 *   B. 真实 `/log` handler：已登记 cwd（含改名项目 scope ≠ 目录名）→ 200 且用 projects[key].scope；
 *      显式合法 scope（未登记项目）→ 200 且跳过 cwd 分支；正常写入仍 200。
 *   C. 真实 `/log` handler：显式非法 scope（空/纯空白/超长/控制字符/`__global__`）→ 400；
 *      128 字符边界合法 → 200。
 *   D. 子进程 `process.chdir()` 到未登记临时目录 + 已登记临时目录，body 都不传 cwd/scope → 均 400
 *      （守「绝不回落 process.cwd()」；后者能真正杀死「恢复回落」的变异体）。
 *   E. 真实 `session/event` 的 `turn/end` 处理器片段：scope=null → `backfill-skip-no-scope`
 *      诊断且 enqueue 调用数 0；有合法 scope → 正常入队且 task 带固化 scope/cwd。
 *   F. 真实 `runBackfillTask`：task.scope 非法 → 不 POST、`backfill-skip-no-scope`、
 *      `{ ok:false, retryable:false }`；合法 → POST body 带固化 scope/cwd。
 *
 * ## 变异自证
 *
 * 在系统临时目录的 `index.js` 副本上分别改回旧行为（恢复 process.cwd 回落、
 * 删掉 state.projects[key] 存在检查、删掉 scope=null 不入队守卫、
 * 放宽非法 scope 校验、删掉 runBackfillTask 的 scope 守卫），断言每次必须红 ≥1 条。
 * 用完即删临时目录。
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

/** 抽出 `/api/dsh-memory/log` 路由的 `handler: ...` 表达式文本。 */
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

/** 抽出 `safeOn('session/event', async (session, event) => { ... })` 的函数体文本。 */
function extractTurnEndBody(masked, src) {
  // 文件里有多个 session/event 监听器，必须用 turn/end 补记段做锚点往前找它自己的监听器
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

/** 剥掉注释（只用于源码锚点断言，防止注释里的旧写法造成假红/假绿）。 */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => { const i = l.indexOf('//'); return i >= 0 ? l.slice(0, i) : l })
    .join('\n')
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
// 子进程模式：跑 A + B + C + D + E + F + G 全部断言，输出 RESULT_JSON
// ============================================================
async function runChild(config) {
  const { pluginDir, root, label } = config
  const src = fs.readFileSync(path.join(pluginDir, 'index.js'), 'utf8')
  const masked = maskCode(src)
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })

  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  process.env.USERPROFILE = home
  process.env.HOME = home

  // ---- 从源码抽出真实纯函数 / handler / 处理器片段 ----
  const classifyLogRouteError = new Function(`return (${extractFunctionDecl(masked, src, 'classifyLogRouteError')})`)()
  const validateLogScopeName = new Function(`return (${extractFunctionDecl(masked, src, 'validateLogScopeName')})`)()
  // C26：/log 的 sid 校验 / 内部补记凭据（抽真实函数与常量）。
  const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(masked)?.[1] ?? NaN)
  const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN)
  const BACKFILL_AUTH_HEADER = /const BACKFILL_AUTH_HEADER = '([^']+)'/.exec(masked)?.[1] ?? ''
  const isValidSessionId = new Function('SESSION_ID_MAX_LEN',
    `return (${extractFunctionDecl(masked, src, 'isValidSessionId')})`)(SESSION_ID_MAX_LEN)
  const capSessionMap = new Function(`return (${extractFunctionDecl(masked, src, 'capSessionMap')})`)()
  const isInternalBackfillRequest = new Function('BACKFILL_AUTH_HEADER', 'timingSafeEqual',
    `return (${extractFunctionDecl(masked, src, 'isInternalBackfillRequest')})`)(BACKFILL_AUTH_HEADER, timingSafeEqual)
  const A05_TEST_NONCE = 'a05-test-nonce-0123456789abcdef'
  const isDirectoryPath = new Function('stat', `return (${extractFunctionDecl(masked, src, 'isDirectoryPath')})`)(fs.promises.stat)
  const countHeartbeat = new Function(`return (${extractFunctionDecl(masked, src, 'countHeartbeat')})`)()
  const isHeartbeatLast = new Function(`return (${extractFunctionDecl(masked, src, 'isHeartbeatLast')})`)()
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
  const logHandlerExpr = extractLogHandlerExpr(masked, src)
  const backfillExpr = extractConstExpr(masked, src, 'runBackfillTask')
  const turnEndBody = extractTurnEndBody(masked, src)
  // A06：/log 记账收口到 apply 内的 recordTurnLogWrite，随 handler 一起注入同一闭包
  const recordTurnLogWriteExpr = extractFunctionDecl(masked, src, 'recordTurnLogWrite')

  const HANDLER_PARAMS = [
    'diag', 'json', 'dbStoreExists', 'readBody', 'sanitizeTopic', 'TOPIC_WHITELIST',
    'sanitizeSummary', 'sanitizeKeywords', 'isDirectoryPath', 'validateLogScopeName',
    'store', 'readStateSync', 'noteMigrateWindowWrite', 'dbStore', 'turnActivity',
    'logRouteHits', 'turnLogWrites', 'currentTurn', 'readHeartbeat', 'countHeartbeat',
    'isHeartbeatLast', 'classifyLogRouteError', 'isValidSessionId', 'isInternalBackfillRequest',
    'capSessionMap', 'SESSION_STATE_LIMIT', 'BACKFILL_NONCE',
  ]
  const makeLogHandler = new Function(...HANDLER_PARAMS, `"use strict";\n${recordTurnLogWriteExpr}\nreturn (${logHandlerExpr})`)
  const makeBackfill = new Function(
    'diag', 'generateBackfillText', 'resolveLocalBaseUrl', 'fetch', 'AbortSignal',
    'BACKFILL_POST_TIMEOUT_MS', 'Date', 'validateLogScopeName',
    'BACKFILL_AUTH_HEADER', 'BACKFILL_NONCE',
    `"use strict";\nreturn (${backfillExpr})`,
  )
  const makeTurnEnd = new Function(
    'diag', 'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'turnLogWrites', 'logRouteHits',
    'collectTurnTexts', 'store', 'readStateSync', 'enqueueBackfill', 'backfillQueue',
    'backfillBusy', 'pumpBackfill', 'setTimeout', 'logger', 'validateLogScopeName',
    'cleanupSessionTurnState',
    `"use strict";\nreturn async (session, event) => ${turnEndBody}`,
  )

  const registeredDir = path.join(root, 'proj-registered')
  const renamedDir = path.join(root, 'proj-renamed')
  const unregisteredDir = path.join(root, 'proj-unregistered')
  for (const d of [registeredDir, renamedDir, unregisteredDir]) fs.mkdirSync(d, { recursive: true })
  const filePath = path.join(root, 'a-file.txt')
  fs.writeFileSync(filePath, 'not a directory', 'utf8')
  const rootDir = path.parse(root).root

  function makeState() {
    return {
      projects: {
        'proj-registered': { name: 'proj-registered', cwd: registeredDir },
        'proj-renamed': { name: 'proj-renamed', cwd: renamedDir, scope: 'renamed-scope' },
      },
    }
  }

  /** 造一个「对任何存在的目录都会算 basename」的假 store，用来验证注册检查真的拦住了假 scope。 */
  function makeStore(state) {
    const resolveCalls = []
    return {
      resolveCalls,
      resolveProjectKey(cwd, st) {
        resolveCalls.push(cwd ?? null)
        if (typeof cwd !== 'string' || cwd.trim() === '') return undefined
        const key = path.basename(cwd)
        if (key === '' || path.parse(cwd).root === cwd) return undefined
        return { key, scope: st?.projects?.[key]?.scope ?? key }
      },
    }
  }

  function callLog(opts = {}) {
    const {
      body = {},
      state = makeState(),
      appendLog = (scope, text) => ({ id: 77, project: scope, bytes: text.length, summary: '摘要' }),
    } = opts
    const diags = []
    const out = { status: null, payload: null }
    const json = (res, status, payload) => { out.status = status; out.payload = payload }
    const store = makeStore(state)
    const dbStore = { appendLog }
    const appendCalls = []
    const wrappedAppend = (scope, text, extra) => {
      appendCalls.push({ scope, text, extra })
      return appendLog(scope, text, extra)
    }
    const handler = makeLogHandler(
      (stage, detail) => diags.push({ stage, detail }),
      json,
      () => true,
      async () => body,
      helpers.sanitizeTopic,
      TOPIC_WHITELIST,
      helpers.sanitizeSummary,
      helpers.sanitizeKeywords,
      isDirectoryPath,
      validateLogScopeName,
      store,
      () => state,
      () => {},
      { appendLog: wrappedAppend },
      new Map(), new Map(), new Map(), new Map(),
      () => '',
      countHeartbeat, isHeartbeatLast,
      classifyLogRouteError,
      isValidSessionId,
      isInternalBackfillRequest,
      capSessionMap,
      SESSION_STATE_LIMIT,
      A05_TEST_NONCE,
    )
    return handler({
      method: 'POST',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body), 'utf8') },
    }, {}).then(() => ({ ...out, diags, appendCalls, resolveCalls: store.resolveCalls, state }))
  }

  function callTurnEnd(opts = {}) {
    const {
      cwd = null,
      state = makeState(),
      enqueueImpl = null,
    } = opts
    const diags = []
    const enqueued = []
    const timers = []
    const store = makeStore(state)
    const queue = []
    const enqueueBackfill = (task) => {
      enqueued.push(task)
      if (enqueueImpl) return enqueueImpl(task)
      queue.push(task)
      return true
    }
    const fn = makeTurnEnd(
      (stage, detail) => diags.push({ stage, detail }),
      new Map(), 'FATFISH_STEER_GUARD:',
      new Map(), new Map(),
      () => ({ userText: '本轮用户正文', assistantText: '本轮助手回复' }),
      store,
      () => state,
      enqueueBackfill,
      queue,
      false,
      async () => {},
      (cb, ms) => { timers.push({ cb, ms }); return { unref() {} } },
      { warn() {} },
      validateLogScopeName,
      () => {},
    )
    return fn(
      { id: 'sid-a05-001', header: cwd === undefined ? {} : { cwd } },
      { type: 'turn/end', data: { turn: 7 }, seq: 3 },
    ).then(() => ({ diags, enqueued, queue, timers }))
  }

  function callBackfill(task) {
    const diags = []
    const posts = []
    const fn = makeBackfill(
      (stage, detail) => diags.push({ stage, detail }),
      async () => ({ ok: true, text: 'A05 补记正文' }),
      () => ({ ok: true, base: 'http://127.0.0.1:9', from: 'fake' }),
      async (url, init) => {
        posts.push({ url, body: JSON.parse(init.body), headers: init.headers ?? {} })
        return { ok: true, status: 200, json: async () => ({ ok: true, id: 88 }) }
      },
      { timeout: (ms) => ({ ms }) },
      15000,
      Date,
      validateLogScopeName,
      BACKFILL_AUTH_HEADER,
      A05_TEST_NONCE,
    )
    return fn(task).then((out) => ({ out, diags, posts }))
  }

  // ============================================================
  // A：scope 缺失 + cwd 缺失 / 非字符串 / 空串 / 根目录 / 不存在 / 文件 / 未登记
  // ============================================================
  console.log(`=== A：/log 缺 cwd 拒绝（${label}）===`)
  {
    const cases = [
      ['A1 cwd 缺失', {}],
      ['A2 cwd 非字符串（数字）', { cwd: 123 }],
      ['A2 cwd 非字符串（对象）', { cwd: { path: registeredDir } }],
      ['A2 cwd 为 null', { cwd: null }],
      ['A3 cwd 空串', { cwd: '' }],
      ['A4 cwd 纯空白', { cwd: '   \t ' }],
      ['A5 cwd 根目录', { cwd: rootDir }],
      ['A6 cwd 不存在的目录', { cwd: path.join(root, 'no-such-dir') }],
      ['A7 cwd 是文件路径', { cwd: filePath }],
    ]
    for (const [name, body] of cases) {
      const r = await callLog({ body: { text: 'A05 行为级正文', ...body } })
      eq(`${name} → 400 且未写入`, r.status === 400 && r.appendCalls.length === 0,
        `status=${r.status} writes=${r.appendCalls.length}`)
    }
    // ★ 核心：已存在但未登记的项目目录 → 400，resolveProjectKey 算出的 basename 不能变成 scope
    const r = await callLog({ body: { text: 'A05 行为级正文', cwd: unregisteredDir } })
    eq('A8 存在但未登记的 cwd → 400（注册检查拦住假 scope）',
      r.status === 400 && r.appendCalls.length === 0,
      `status=${r.status} writes=${r.appendCalls.length} payload=${JSON.stringify(r.payload)}`)
    eq('A8 未登记目录的错误文案指向「未登记」',
      String(r.payload?.error ?? '').includes('未登记'), String(r.payload?.error))
  }

  // ============================================================
  // B：已登记 cwd / 改名项目 / 显式合法 scope / 正常写入
  // ============================================================
  console.log(`\n=== B：/log 合法写入（${label}）===`)
  {
    const r = await callLog({ body: { text: 'B1 已登记 cwd', cwd: registeredDir } })
    eq('B1 已登记 cwd → 200', r.status === 200 && r.payload?.ok === true,
      `status=${r.status} payload=${JSON.stringify(r.payload)}`)
    eq('B1 scope 来自 state.projects[key].scope（非 process.cwd）',
      r.payload?.scope === 'proj-registered' && r.appendCalls[0]?.scope === 'proj-registered',
      `scope=${r.payload?.scope} append=${r.appendCalls[0]?.scope}`)
    eq('B1 scopeFrom=cwd', r.payload?.scopeFrom === 'cwd', String(r.payload?.scopeFrom))

    const r2 = await callLog({ body: { text: 'B2 改名项目', cwd: renamedDir } })
    eq('B2 改名项目（scope ≠ 目录名）→ 200 且用登记的 scope',
      r2.status === 200 && r2.payload?.scope === 'renamed-scope' &&
        r2.appendCalls[0]?.scope === 'renamed-scope',
      `status=${r2.status} payload=${JSON.stringify(r2.payload)}`)

    const r3 = await callLog({ body: { text: 'B3 显式 scope', scope: 'manual-scope' } })
    eq('B3 显式合法 scope（未登记项目）→ 200',
      r3.status === 200 && r3.payload?.scope === 'manual-scope' && r3.payload?.scopeFrom === 'body',
      `status=${r3.status} payload=${JSON.stringify(r3.payload)}`)
    eq('B3 显式 scope 跳过 cwd 分支（resolveProjectKey 未被调用）',
      r3.resolveCalls.length === 0, `calls=${r3.resolveCalls.length}`)

    const r4 = await callLog({ body: { text: 'B4 显式 scope 优先于坏 cwd', scope: 'manual-scope', cwd: '不存在' } })
    eq('B4 有显式 scope 时跳过坏 cwd（既有语义保留）',
      r4.status === 200 && r4.payload?.scope === 'manual-scope',
      `status=${r4.status} payload=${JSON.stringify(r4.payload)}`)

    const r5 = await callLog({ body: { text: 'B5 防回归：正常写入', scope: 'manual-scope', topic: '开发日志', sessionId: 's-a05' } })
    eq('B5 合法正常写入仍 200 且落库一次',
      r5.status === 200 && r5.appendCalls.length === 1 && r5.payload?.ok === true,
      `status=${r5.status} writes=${r5.appendCalls.length}`)
  }

  // ============================================================
  // C：显式非法 scope → 400；128 字符边界 → 200
  // ============================================================
  console.log(`\n=== C：显式 scope 合法性（${label}）===`)
  {
    const badScopes = [
      ['空串', ''],
      ['纯空白', '   '],
      ['超长 129 字符', 'x'.repeat(129)],
      ['换行控制字符', 'proj\nname'],
      ['NUL 控制字符', 'proj\x00name'],
      ['DEL 控制字符', 'proj\x7fname'],
      ['保留值 __global__', '__global__'],
      ['trim 后等于 __global__', ' __global__ '],
    ]
    for (const [name, scope] of badScopes) {
      const r = await callLog({ body: { text: 'C 非法 scope 正文', scope } })
      eq(`C 显式非法 scope（${name}）→ 400 且未写入`,
        r.status === 400 && r.appendCalls.length === 0,
        `status=${r.status} writes=${r.appendCalls.length}`)
    }
    const ok = await callLog({ body: { text: 'C 边界正文', scope: 's'.repeat(128) } })
    eq('C 128 字符显式 scope → 200（边界不误杀）',
      ok.status === 200 && ok.payload?.scope === 's'.repeat(128), `status=${ok.status}`)
  }

  // ============================================================
  // D：process.cwd() 回落守卫（当前进程 chdir 到临时目录）
  // ============================================================
  console.log(`\n=== D：不回落 process.cwd()（${label}）===`)
  {
    const origCwd = process.cwd()
    try {
      process.chdir(unregisteredDir)
      const r1 = await callLog({ body: { text: 'D1 未登记 cwd 作为 process.cwd' } })
      eq('D1 process.cwd() 为未登记临时目录、body 无 cwd/scope → 400',
        process.cwd() === unregisteredDir && r1.status === 400 && r1.appendCalls.length === 0,
        `cwd=${process.cwd()} status=${r1.status} writes=${r1.appendCalls.length}`)

      process.chdir(registeredDir)
      const r2 = await callLog({ body: { text: 'D2 已登记 cwd 作为 process.cwd' } })
      eq('D2 process.cwd() 为已登记临时目录、body 无 cwd/scope → 仍 400（绝不回落）',
        process.cwd() === registeredDir && r2.status === 400 && r2.appendCalls.length === 0,
        `cwd=${process.cwd()} status=${r2.status} writes=${r2.appendCalls.length}`)
    } finally {
      process.chdir(origCwd)
    }
  }

  // ============================================================
  // E：真实 turn/end 处理器片段
  // ============================================================
  console.log(`\n=== E：turn/end 补记入队（${label}）===`)
  {
    const r1 = await callTurnEnd({ cwd: null })
    eq('E1 scope=null → 输出 backfill-skip-no-scope 诊断',
      r1.diags.some((d) => d.stage === 'backfill-skip-no-scope' &&
        d.detail?.turn === 7 && typeof d.detail?.sid === 'string'),
      JSON.stringify(r1.diags.map((d) => d.stage)))
    eq('E1 scope=null → enqueue 调用数为 0',
      r1.enqueued.length === 0 && r1.timers.length === 0, `enqueued=${r1.enqueued.length}`)

    const r2 = await callTurnEnd({ cwd: registeredDir })
    eq('E2 合法 scope → 正常入队 1 次',
      r2.enqueued.length === 1 && r2.diags.some((d) => d.stage === 'backfill-enqueued'),
      `enqueued=${r2.enqueued.length} diags=${JSON.stringify(r2.diags.map((d) => d.stage))}`)
    eq('E2 task 固化 scope 与 cwd',
      r2.enqueued[0]?.scope === 'proj-registered' && r2.enqueued[0]?.cwd === registeredDir,
      JSON.stringify({ scope: r2.enqueued[0]?.scope, cwd: r2.enqueued[0]?.cwd }))

    const r3 = await callTurnEnd({ cwd: renamedDir })
    eq('E3 改名项目入队时固化 state.projects[key].scope',
      r3.enqueued[0]?.scope === 'renamed-scope' && r3.enqueued[0]?.cwd === renamedDir,
      JSON.stringify({ scope: r3.enqueued[0]?.scope, cwd: r3.enqueued[0]?.cwd }))

    // ★ 补记侧「已登记」同口径：未登记 / 不存在 / 非法 scope 均不入队
    const r4 = await callTurnEnd({ cwd: unregisteredDir })
    eq('E4 cwd 存在但未登记 → enqueue 0 + backfill-skip-no-scope(unregistered-cwd)',
      r4.enqueued.length === 0 && r4.diags.some((d) => d.stage === 'backfill-skip-no-scope' &&
        d.detail?.reason === 'unregistered-cwd'),
      `enqueued=${r4.enqueued.length} diags=${JSON.stringify(r4.diags.map((d) => d.stage))}`)

    const r5 = await callTurnEnd({ cwd: path.join(root, 'no-such-dir') })
    eq('E5 cwd 不存在 → enqueue 0 + backfill-skip-no-scope',
      r5.enqueued.length === 0 && r5.diags.some((d) => d.stage === 'backfill-skip-no-scope' &&
        d.detail?.reason === 'unregistered-cwd'),
      `enqueued=${r5.enqueued.length} diags=${JSON.stringify(r5.diags.map((d) => d.stage))}`)

    for (const [name, badScope] of [['保留值 __global__', '__global__'], ['控制字符', 'bad\nscope']]) {
      const badState = makeState()
      badState.projects['proj-registered'].scope = badScope
      const r6 = await callTurnEnd({ cwd: registeredDir, state: badState })
      eq(`E6 已登记但 scope 非法（${name}）→ enqueue 0 + backfill-skip-no-scope`,
        r6.enqueued.length === 0 && r6.diags.some((d) => d.stage === 'backfill-skip-no-scope' &&
          d.detail?.reason === 'invalid-scope'),
        `enqueued=${r6.enqueued.length} diags=${JSON.stringify(r6.diags.map((d) => d.stage))}`)
    }
  }

  // ============================================================
  // F：真实 runBackfillTask 的 scope 守卫
  // ============================================================
  console.log(`\n=== F：runBackfillTask scope 守卫（${label}）===`)
  function makeBackfillTask(scope) {
    return {
      key: 'sid-a05-001:7', sessionId: 'sid-a05-001', turn: 7, scope, cwd: registeredDir,
      topic: '开发日志', userText: '用户', assistantText: '助手', enqueuedAt: 1,
    }
  }
  {
    for (const [name, badScope] of [['null', null], ['空串', ''], ['保留值 __global__', '__global__']]) {
      const r = await callBackfill(makeBackfillTask(badScope))
      eq(`F task.scope=${name} → 不 POST、留痕、retryable:false`,
        r.posts.length === 0 && r.out?.ok === false && r.out?.retryable === false &&
          r.diags.some((d) => d.stage === 'backfill-skip-no-scope'),
        `posts=${r.posts.length} out=${JSON.stringify(r.out)} diags=${JSON.stringify(r.diags.map((d) => d.stage))}`)
    }
    const r = await callBackfill(makeBackfillTask('proj-registered'))
    eq('F task.scope 合法 → POST 带固化 scope/cwd，补记凭据走 nonce 请求头（请求体不自证）',
      r.posts.length === 1 && r.posts[0].body.scope === 'proj-registered' &&
        r.posts[0].body.cwd === registeredDir && r.posts[0].body.backfill === undefined &&
        r.posts[0].headers[BACKFILL_AUTH_HEADER] === A05_TEST_NONCE && r.out?.ok === true,
      `posts=${JSON.stringify(r.posts[0]?.body ?? null)} out=${JSON.stringify(r.out)}`)
  }

  // ============================================================
  // G：源码防回归锚点
  // ============================================================
  console.log(`\n=== G：源码锚点（${label}）===`)
  {
    const routeSeg = src.slice(src.indexOf("path: '/api/dsh-memory/log'"))
    eq('G1 /log handler 里没有 process.cwd()',
      !/process\.cwd\(\)/.test(stripComments(logHandlerExpr)), '存在回落 = A05 未修')
    eq('G2 /log cwd 分支单独检查 state.projects[resolved.key]',
      /state\?\.projects\?\.\[resolved\.key\]/.test(logHandlerExpr), '缺它 = 未登记目录会造出假 scope')
    eq('G3 turn/end 有 scope=null 不入队守卫',
      /if \(!registered \|\| !validateLogScopeName\(scope\)\)/.test(turnEndBody), '')
    eq('G4 路由切片非空', routeSeg.length > 1000, String(routeSeg.length))
    eq('G5 turn/end 单独检查 state.projects[resolved.key]',
      /state\?\.projects\?\.\[resolved\.key\]/.test(turnEndBody), '缺它 = 补记侧仍会造出假 scope')
  }

  return results
}

function runInChild(pluginDir, root, label) {
  const r = runCaptured([SCRIPT, '--child'], {
    env: { ...process.env, A05_CHILD_CONFIG: JSON.stringify({ pluginDir, root, label }) },
    timeout: 90000,
  })
  if (r.status !== 0) {
    return { results: [], error: `子进程 exit=${r.status}：${(r.stdout + r.stderr).slice(-800)}` }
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
  const config = JSON.parse(process.env.A05_CHILD_CONFIG || '{}')
  runChild(config)
    .then((results) => {
      console.log('RESULT_JSON:' + JSON.stringify(results))
      process.exit(0)
    })
    .catch((e) => {
      console.error('A05_CHILD_FAILED', e?.stack ?? e)
      process.exit(2)
    })
} else {
  await runParent()
}

async function runParent() {
console.log('=== A05 回归：/log scope/cwd 校验 + 补记无 scope 不入队 ===\n')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'a05-log-scope-'))
try {
  const realRoot = path.join(TMP, 'real-run')
  fs.mkdirSync(realRoot, { recursive: true })
  const real = runInChild(PLUGIN_DIR, realRoot, 'real')
  check('真实源码：子进程完整跑完（无异常）', real.error === undefined, real.error ?? '')
  const realRed = (real.results ?? []).filter((r) => !r.ok)
  if (real.stdout) {
    for (const line of real.stdout.split('\n')) {
      if (line.startsWith('=== A') || line.startsWith('=== B') || line.startsWith('=== C') ||
          line.startsWith('=== D') || line.startsWith('=== E') || line.startsWith('=== F') ||
          line.startsWith('=== G')) console.log(line)
    }
  }
  console.log(`  真实源码行为断言：PASS=${real.results.length - realRed.length} FAIL=${realRed.length}`)
  check(`真实源码：全部断言通过（红 ${realRed.length} / 共 ${real.results.length}）`,
    real.error === undefined && real.results.length >= 40 && realRed.length === 0,
    realRed.slice(0, 8).map((r) => r.name).join('；'))

  console.log('\n=== 变异自证：改回旧行为后断言必须红 ≥1 ===\n')
  const SRC = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8')
  const MUTANTS = [
    {
      label: 'M1 恢复 process.cwd() 回落',
      from: "const cwd = typeof body.cwd === 'string' ? body.cwd : ''",
      to: "const cwd = typeof body.cwd === 'string' ? body.cwd : process.cwd()",
    },
    {
      label: 'M2 删掉 state.projects[key] 存在检查',
      from: 'if (!resolved?.key || !state?.projects?.[resolved.key]) {',
      to: 'if (!resolved?.key) {',
    },
    {
      label: 'M3 删掉 turn/end 的 scope=null 不入队守卫',
      from: 'if (!registered || !validateLogScopeName(scope)) {',
      to: 'if (false) {',
    },
    {
      label: 'M4 放宽非法 scope 校验（放过 __global__）',
      from: "if (name === '__global__') return false",
      to: 'if (false) return false',
    },
    {
      label: 'M5 删掉 runBackfillTask 的 scope 守卫',
      from: 'if (!validateLogScopeName(task?.scope)) {',
      to: 'if (false) {',
    },
    {
      label: 'M6 删掉 turn/end 的已登记检查（退回 resolveProjectKey 造 scope）',
      from: '      const registered = resolved?.key !== undefined && state?.projects?.[resolved.key] !== undefined\n      const scope = registered ? resolved.scope : null\n      if (!registered || !validateLogScopeName(scope)) {',
      to: '      const scope = resolved?.scope ?? null\n      if (!validateLogScopeName(scope)) {',
    },
  ]
  let mutationRedTotal = 0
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
    mutationRedTotal += red.length
    console.log(`  ${mu.label}：红 ${red.length}/${got.results.length} 条 —— 例：${red.slice(0, 3).map((r) => r.name).join(' / ')}`)
    check(`${mu.label}：断言红 ≥1（证明断言不是恒真）`, red.length >= 1,
      red.length === 0 ? '全绿 = 断言恒真，变异无效' : red.slice(0, 3).map((r) => r.name).join('；'))
  }
  console.log(`\n  变异红数合计：${mutationRedTotal}`)
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  } catch (e) {
    console.log(`  （临时目录清理失败：${TMP} — ${String(e?.message ?? e)}）`)
  }
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败（变异红数已逐项自证）`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
}
