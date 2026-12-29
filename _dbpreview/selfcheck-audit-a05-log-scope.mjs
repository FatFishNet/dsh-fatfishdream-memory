/**
 * A05 回归（行为级 + 变异自证）：`/log` 必须有「已登记项目的 cwd」或「显式合法 scope」，
 * 补记 `scope=null` 不入队；删掉 `process.cwd()` 回落，杜绝凭空造出假 scope（硬约束 15）。
 *
 * R04（A05 写入通道）四点：① `log.ps1` 模板 cwd 取脚本父目录；② `/log` 在 state 不可读时
 * 返回 503 + retryable（可读但未登记仍 400）；③ `registerProject` 对四个 source 都执行并加
 * cwd 闸门；④ state 不可读时补记入队标 `scopePending` 并在执行时延迟解析 scope。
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
 *   H. R04②：真实 `/log` handler 在 `readStateSync` 抛错时 → 503 + retryable + `log-state-FAILED`。
 *   I. R04④：真实 `turn/end` 在 state 不可读时入队 `scopePending:true` + `cwd`；真实
 *      `runBackfillTask` 执行时解析 scope，仍不可读 → `retryable:true`，可读未登记 → 永久跳过；
 *      `scheduleBackfillRetry` 上限 2 / 延迟 60s。
 *   J. R04①：`WORKSPACE_LOG_PS1` 模板 cwd 取 `Split-Path -Parent $PSScriptRoot`，
 *      从子目录真跑 PowerShell 验证请求体 cwd 为工作区根；兜底命令不动。
 *   K. R04③：真实 `agent/created` 处理器对四个 source 都登记项目（cwd 非空字符串 + 是目录
 *      两道闸门，只在未登记时写，隔天整理提醒仍只在 startup），并留 diag 记录命中/跳过。
 *
 * ## 变异自证
 *
 * 在系统临时目录的 `index.js` 副本上分别改回旧行为（恢复 process.cwd 回落、
 * 删掉 state.projects[key] 存在检查、删掉 scope=null 不入队守卫、
 * 放宽非法 scope 校验、删掉 runBackfillTask 的 scope 守卫、R04 四点各一条变异），
 * 断言每次必须红 ≥1 条。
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

/** 抽出 `safeOn('agent/created', async (...) => { ... })` 的函数体文本。 */
function extractAgentCreatedBody(masked, src) {
  const at = src.indexOf("safeOn('agent/created'")
  if (at < 0) throw new Error("源码里找不到 safeOn('agent/created'")
  const arrow = masked.indexOf('=>', at)
  if (arrow < 0) throw new Error('agent/created 监听器找不到箭头')
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('agent/created 监听器括号没配对')
  return src.slice(open, end + 1)
}

/** 抽出顶层模板字面量常量的运行时真实值（不是源码文本）。 */
function extractConstValue(src, name) {
  const marker = `const ${name} = \``
  const at = src.indexOf(marker)
  if (at < 0) throw new Error(`找不到 ${marker}`)
  let i = at + marker.length
  for (; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue }
    if (src[i] === '`') break
  }
  if (i >= src.length) throw new Error(`找不到 ${name} 的收尾反引号`)
  return new Function(`return ${src.slice(at + `const ${name} = `.length, i + 1)}`)()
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
  const agentCreatedBody = extractAgentCreatedBody(masked, src)
  const enqueueExpr = extractConstExpr(masked, src, 'enqueueBackfill')
  const scheduleRetryExpr = extractConstExpr(masked, src, 'scheduleBackfillRetry')
  const pumpExpr = extractConstExpr(masked, src, 'pumpBackfill')
  const registerProjectDecl = extractFunctionDecl(masked, src, 'registerProject')
  const BACKFILL_RETRY_MAX = Number(/const BACKFILL_RETRY_MAX = (\d+)/.exec(masked)?.[1] ?? NaN)
  const BACKFILL_RETRY_DELAY_MS = Number(/const BACKFILL_RETRY_DELAY_MS = (\d+)/.exec(masked)?.[1] ?? NaN)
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
    'BACKFILL_AUTH_HEADER', 'BACKFILL_NONCE', 'store', 'readStateSync',
    `"use strict";\nreturn (${backfillExpr})`,
  )
  const makeTurnEnd = new Function(
    'diag', 'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'turnLogWrites', 'logRouteHits',
    'collectTurnTexts', 'store', 'readStateSync', 'enqueueBackfill', 'backfillQueue',
    'backfillBusy', 'pumpBackfill', 'setTimeout', 'logger', 'validateLogScopeName',
    'cleanupSessionTurnState',
    `"use strict";\nreturn async (session, event) => ${turnEndBody}`,
  )
  const makeAgentCreated = new Function(
    'restrictWaitAgent', 'ensureWorkspaceScripts', 'diag', 'store', 'isDirectoryPath',
    'config', 'localDay', 'dbStoreExists', 'dbStore', 'logger', 'daysBetween', 'safePushMessage',
    `"use strict";\nreturn async ({ agent, source }) => ${agentCreatedBody}`,
  )
  const makeRetryHarness = new Function(
    'diag', 'Date', 'BACKFILL_RETRY_MAX', 'BACKFILL_RETRY_DELAY_MS',
    'backfillQueue', 'backfillDone', 'BACKFILL_QUEUE_LIMIT', 'backfillBusy',
    'releaseBackfillKey', 'trimBackfillDone', 'pumpBackfill',
    `"use strict";\nconst enqueueBackfill = ${enqueueExpr}\nconst scheduleBackfillRetry = ${scheduleRetryExpr}\nreturn { enqueueBackfill, scheduleBackfillRetry, releaseBackfillKey }`,
  )
  const makeRegisterProject = new Function(
    'serialize', 'readState', 'writeState', 'resolveProjectKey', 'resolve',
    `"use strict";\n${registerProjectDecl}\nreturn registerProject`,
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
      readStateSyncImpl = null,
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
      readStateSyncImpl ?? (() => state),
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
      readStateSyncImpl = null,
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
      readStateSyncImpl ?? (() => state),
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

  function callBackfill(task, opts = {}) {
    const {
      state = makeState(),
      readStateSyncImpl = null,
      store = makeStore(state),
    } = opts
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
      store,
      readStateSyncImpl ?? (() => state),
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
    eq('G3 turn/end state 不可读时标 scopePending 入队、可读但跳过时留痕',
      /scopePending = true/.test(turnEndBody) && /if \(skipReason !== null\)/.test(turnEndBody), '')
    eq('G4 路由切片非空', routeSeg.length > 1000, String(routeSeg.length))
    eq('G5 turn/end 单独检查 state.projects[resolved.key]',
      /state\?\.projects\?\.\[resolved\.key\]/.test(turnEndBody), '缺它 = 补记侧仍会造出假 scope')
    eq('G6 /log 在 readStateSync 抛错时返回 503 + retryable（不是 400）',
      /diag\('log-state-FAILED'/.test(logHandlerExpr) &&
      /return json\(res, 503, \{[\s\S]{0,200}retryable:\s*true/.test(logHandlerExpr), '')
    eq('G7 runBackfillTask 对 scopePending 的任务延迟解析 scope',
      /if \(task\?\.scopePending === true\)/.test(backfillExpr) &&
      /readStateSync\(store\)/.test(backfillExpr), '')
    eq('G8 agent/created 在 source 闸门之前调用 registerProject 且带 isDirectoryPath 闸门',
      agentCreatedBody.indexOf('store.registerProject') < agentCreatedBody.indexOf("source !== 'startup'") &&
      /isDirectoryPath\(headerCwd\)/.test(agentCreatedBody), '')
  }

  // ============================================================
  // H：R04② /log 区分「state 不可读」与「未登记」
  // ============================================================
  console.log(`\n=== H：/log state 不可读 → 503 + retryable（${label}）===`)
  {
    const r = await callLog({
      body: { text: 'H state 损坏', cwd: registeredDir },
      readStateSyncImpl: () => { throw new Error('state.json 损坏(...)') },
    })
    eq('H1 readStateSync 抛错 → 503 + ok:false + retryable:true',
      r.status === 503 && r.payload?.ok === false && r.payload?.retryable === true,
      `status=${r.status} payload=${JSON.stringify(r.payload)}`)
    eq('H1 错误文案为「state.json 暂时不可读，请稍后重试」',
      r.payload?.error === 'state.json 暂时不可读，请稍后重试', String(r.payload?.error))
    eq('H1 保留 log-state-FAILED 诊断且不写入',
      r.diags.some((d) => d.stage === 'log-state-FAILED') && r.appendCalls.length === 0,
      `diags=${JSON.stringify(r.diags.map((d) => d.stage))} writes=${r.appendCalls.length}`)

    const r2 = await callLog({ body: { text: 'H state 可读但未登记', cwd: unregisteredDir } })
    eq('H2 state 可读但 key 未登记 → 仍 400 且不是 retryable',
      r2.status === 400 && r2.payload?.retryable !== true &&
      !r2.diags.some((d) => d.stage === 'log-state-FAILED') && r2.appendCalls.length === 0,
      `status=${r2.status} payload=${JSON.stringify(r2.payload)}`)

    const r3 = await callLog({ body: { text: 'H state 恢复', cwd: registeredDir } })
    eq('H3 state 恢复后已登记 cwd → 200 正常写入',
      r3.status === 200 && r3.appendCalls.length === 1,
      `status=${r3.status} writes=${r3.appendCalls.length}`)
  }

  // ============================================================
  // I：R04④ 补记延迟解析 scope
  // ============================================================
  console.log(`\n=== I：补记延迟解析 scope（${label}）===`)
  {
    const brokenState = () => { throw new Error('state.json 损坏(...)') }

    const r1 = await callTurnEnd({ cwd: registeredDir, readStateSyncImpl: brokenState })
    eq('I1 turn/end state 不可读 → 不丢弃、入队 1 条',
      r1.enqueued.length === 1 &&
      !r1.diags.some((d) => d.stage === 'backfill-skip-no-scope') &&
      r1.diags.some((d) => d.stage === 'backfill-state-FAILED'),
      `enqueued=${r1.enqueued.length} diags=${JSON.stringify(r1.diags.map((d) => d.stage))}`)
    eq('I1 task 标 scopePending:true + cwd、scope 暂为空',
      r1.enqueued[0]?.scopePending === true &&
      r1.enqueued[0]?.cwd === registeredDir &&
      r1.enqueued[0]?.scope === null,
      JSON.stringify(r1.enqueued[0] ?? null))

    const r2 = await callTurnEnd({ cwd: unregisteredDir })
    eq('I2 state 可读但未登记 → 仍永久跳过（不造假 scope）',
      r2.enqueued.length === 0 && r2.diags.some((d) => d.stage === 'backfill-skip-no-scope' &&
        d.detail?.reason === 'unregistered-cwd'),
      `enqueued=${r2.enqueued.length} diags=${JSON.stringify(r2.diags.map((d) => d.stage))}`)

    const pendingTask = {
      key: 'sid-a05-001:7', sessionId: 'sid-a05-001', turn: 7,
      scope: null, scopePending: true, cwd: registeredDir,
      topic: '开发日志', userText: '用户', assistantText: '助手', enqueuedAt: 1,
    }
    const b1 = await callBackfill(pendingTask, { readStateSyncImpl: brokenState })
    eq('I3 runBackfillTask 执行时 state 仍不可读 → 不 POST 且 retryable:true',
      b1.posts.length === 0 && b1.out?.ok === false && b1.out?.retryable === true &&
      b1.diags.some((d) => d.stage === 'backfill-state-FAILED'),
      `posts=${b1.posts.length} out=${JSON.stringify(b1.out)}`)

    const b2 = await callBackfill(pendingTask)
    eq('I4 runBackfillTask 执行时 state 已恢复 → 解析 scope 并 POST',
      b2.posts.length === 1 && b2.out?.ok === true &&
      b2.posts[0].body.scope === 'proj-registered' && b2.posts[0].body.cwd === registeredDir,
      `posts=${JSON.stringify(b2.posts[0]?.body ?? null)} out=${JSON.stringify(b2.out)}`)

    const b3 = await callBackfill({ ...pendingTask, cwd: unregisteredDir })
    eq('I5 runBackfillTask 执行时 state 可读但未登记 → 永久跳过（retryable:false）',
      b3.posts.length === 0 && b3.out?.ok === false && b3.out?.retryable === false &&
      b3.diags.some((d) => d.stage === 'backfill-skip-no-scope' &&
        d.detail?.reason === 'unregistered-cwd'),
      `posts=${b3.posts.length} out=${JSON.stringify(b3.out)}`)

    const b4 = await callBackfill({ ...pendingTask, cwd: renamedDir })
    eq('I6 延迟解析取 state.projects[key].scope（改名项目 scope ≠ 目录名）',
      b4.posts.length === 1 && b4.posts[0].body.scope === 'renamed-scope',
      `posts=${JSON.stringify(b4.posts[0]?.body ?? null)}`)

    eq('I7 重试上限 2 / 延迟 60000ms 与既有常量一致',
      BACKFILL_RETRY_MAX === 2 && BACKFILL_RETRY_DELAY_MS === 60000,
      `max=${BACKFILL_RETRY_MAX} delay=${BACKFILL_RETRY_DELAY_MS}`)
    eq('I8 pumpBackfill 对 retryable:true 调 releaseBackfillKey + scheduleBackfillRetry',
      /if \(!outcome\.ok && outcome\.retryable === true\) \{[\s\S]{0,120}releaseBackfillKey\(task\.key\)[\s\S]{0,120}scheduleBackfillRetry\(task\)/.test(pumpExpr), '')

    // 真跑 scheduleBackfillRetry（假时钟）：验证 attempts 上限与 60s 延迟
    const retryDiags = []
    const retryQueue = []
    const retryDone = new Set()
    let now = 1000000
    const fakeDate = { now: () => now }
    const rh = makeRetryHarness(
      (stage, detail) => retryDiags.push({ stage, detail }),
      fakeDate, BACKFILL_RETRY_MAX, BACKFILL_RETRY_DELAY_MS,
      retryQueue, retryDone, 20, false,
      (key) => retryDone.delete(key), () => {}, async () => {},
    )
    const baseTask = { ...pendingTask, attempts: 0 }
    rh.scheduleBackfillRetry(baseTask)
    eq('I9 首次可重试失败 → 入队 attempts=1 / notBefore=now+60000 / backfill-retry',
      retryQueue.length === 1 && retryQueue[0].attempts === 1 &&
      retryQueue[0].notBefore === now + BACKFILL_RETRY_DELAY_MS &&
      retryDiags.some((d) => d.stage === 'backfill-retry' && d.detail?.delay === 60000),
      JSON.stringify({ queue: retryQueue, diags: retryDiags }))
    const t1 = retryQueue.shift()
    rh.releaseBackfillKey(t1.key)
    rh.scheduleBackfillRetry(t1)
    eq('I10 第二次可重试失败 → 入队 attempts=2',
      retryQueue.length === 1 && retryQueue[0].attempts === 2, JSON.stringify(retryQueue))
    const t2 = retryQueue.shift()
    rh.releaseBackfillKey(t2.key)
    rh.scheduleBackfillRetry(t2)
    eq('I11 达到上限 → backfill-gave-up、不再入队',
      retryQueue.length === 0 && retryDiags.some((d) => d.stage === 'backfill-gave-up'),
      JSON.stringify(retryDiags))
  }

  // ============================================================
  // J：R04① log.ps1 模板从脚本所在目录取 cwd（子目录执行）
  // ============================================================
  console.log(`\n=== J：log.ps1 子目录执行（${label}）===`)
  {
    const ps1 = extractConstValue(src, 'WORKSPACE_LOG_PS1')
    const tpl = extractConstValue(src, 'POLICY_TEMPLATE')
    eq('J1 模板首字符仍是 UTF-8 BOM（\\uFEFF）', ps1.charCodeAt(0) === 0xFEFF,
      `charCode=${ps1.charCodeAt(0)}`)
    eq('J2 模板 cwd 取 (Split-Path -Parent $PSScriptRoot)',
      /\$body = @\{ text = \$Text; cwd = \(Split-Path -Parent \$PSScriptRoot\); sessionId = \$env:DSH_SESSION_ID \}/.test(ps1),
      (ps1.match(/^\$body = .*$/m) ?? ['(missing)'])[0])
    eq('J3 模板不再用 (Get-Location).Path',
      !ps1.includes('(Get-Location).Path'), '')
    eq('J4 POLICY_TEMPLATE 兜底命令未动（b10 契约）',
      /cwd\s*=\s*\(Get-Location\)\.Path/.test(tpl), '')
    eq('J5 usageLines 兜底命令未动（b10 契约）',
      src.includes("cwd=(Get-Location).Path;sessionId=$env:DSH_SESSION_ID"), '')

    const ws = path.join(root, 'r04-ws')
    const scriptDir = path.join(ws, '.dsh-fatfishdream-memory')
    const sub = path.join(ws, 'sub', 'deep')
    fs.mkdirSync(scriptDir, { recursive: true })
    fs.mkdirSync(sub, { recursive: true })
    const scriptPath = path.join(scriptDir, 'log.ps1')
    fs.writeFileSync(scriptPath, ps1, 'utf8')
    const harness = path.join(root, 'r04-run.ps1')
    const capture = path.join(root, 'r04-capture.json')
    const stub = [
      'function Invoke-RestMethod {',
      '  param([string]$Uri, [string]$Method, [string]$ContentType, [object]$Body)',
      '  $b = [byte[]]$Body',
      "  [System.IO.File]::WriteAllText('" + capture.replace(/\\/g, '\\\\') + "', [System.Text.Encoding]::UTF8.GetString($b), [System.Text.UTF8Encoding]::new($false))",
      '}',
      '',
    ].join('\n')
    fs.writeFileSync(harness, '\uFEFF' + stub + `& '${scriptPath}' 'R04子目录写入'\n`, 'utf8')
    let posted = null
    let powerShellErr = 'no powershell.exe'
    for (const shell of ['powershell.exe', 'pwsh']) {
      const r = runCaptured(
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness],
        {
          execPath: shell,
          cwd: sub,
          env: { ...process.env, DSH_WEB_URL: 'http://127.0.0.1:9', DSH_SESSION_ID: 'r04-subdir' },
          timeout: 30000,
        },
      )
      if (r.error) { powerShellErr = `${shell}: ${r.error?.message ?? r.error}`; continue }
      if (fs.existsSync(capture)) {
        try { posted = JSON.parse(fs.readFileSync(capture, 'utf8')) } catch { /* 下面断言给详情 */ }
      }
      powerShellErr = `${shell} exit=${r.status} stdout=${r.stdout.slice(0, 240)} stderr=${r.stderr.slice(0, 160)}`
      if (posted) break
    }
    eq('J6 从子目录真跑 log.ps1：请求体 cwd 为工作区根',
      !!posted && String(posted.cwd ?? '').toLowerCase() === ws.toLowerCase(),
      `cwd=${posted?.cwd} ws=${ws} (${powerShellErr})`)
    eq('J7 请求体 text/sessionId 保持正常（UTF-8 字节）',
      posted?.text === 'R04子目录写入' && posted?.sessionId === 'r04-subdir',
      JSON.stringify(posted))
  }

  // ============================================================
  // K：R04③ agent/created 四个 source 都登记项目（带两道闸门）
  // ============================================================
  console.log(`\n=== K：agent/created 项目登记（${label}）===`)
  {
    function callAgentCreated({ source = 'startup', cwd, stateProjects = {} }) {
      const diags = []
      const regCalls = []
      const pushes = []
      const writes = []
      const stateObj = { version: 2, lastConsolidate: null, projects: stateProjects }
      const registerProject = makeRegisterProject(
        async (fn) => fn(),
        async () => stateObj,
        async (s) => { writes.push(s) },
        (c, st) => {
          if (typeof c !== 'string' || c.trim() === '') return undefined
          const key = path.basename(c)
          if (key === '' || path.parse(c).root === c) return undefined
          return { key, name: key, scope: st?.projects?.[key]?.scope ?? key, dir: key }
        },
        path.resolve,
      )
      const store = {
        async ensurePolicyFile() { return false },
        async readState() { return stateObj },
        async registerProject(c) {
          regCalls.push(c)
          return registerProject(c)
        },
      }
      const fn = makeAgentCreated(
        () => {},
        async () => false,
        (stage, detail) => diags.push({ stage, detail }),
        store,
        isDirectoryPath,
        { consolidateDays: 7 },
        () => '2026-12-29',
        () => false,
        {},
        { warn() {} },
        () => 99,
        (_agent, msg) => pushes.push(msg),
      )
      return fn({
        agent: { id: 'a04', session: { header: cwd === undefined ? {} : { cwd } } },
        source,
      }).then(() => ({ diags, regCalls, pushes, stateProjects, writes }))
    }

    for (const source of ['startup', 'resume', 'clear', 'compact']) {
      const r = await callAgentCreated({ source, cwd: registeredDir })
      eq(`K1 ${source} 触发 registerProject(cwd)`,
        r.regCalls.length === 1 && r.regCalls[0] === registeredDir,
        `calls=${JSON.stringify(r.regCalls)}`)
      eq(`K1 ${source} 留 diag 记录 cwd 命中/跳过`,
        r.diags.some((d) => d.stage === 'agent-created-register-project' &&
          d.detail?.hit === true && d.detail?.cwd === registeredDir),
        JSON.stringify(r.diags))
      eq(`K1 ${source} 隔天整理提醒${source === 'startup' ? '触发' : '不触发'}`,
        r.pushes.length === (source === 'startup' ? 1 : 0),
        `pushes=${r.pushes.length}`)
    }

    for (const [name, cwd] of [
      ['cwd 缺失', undefined],
      ['cwd 空串', ''],
      ['cwd 纯空白', '   '],
      ['cwd 非字符串', 123],
      ['cwd 不存在', path.join(root, 'no-such-dir')],
      ['cwd 是文件路径', filePath],
    ]) {
      const r = await callAgentCreated({ source: 'resume', cwd })
      eq(`K2 闸门跳过（${name}）→ 不调 registerProject 且 diag 标 skipped`,
        r.regCalls.length === 0 &&
        r.diags.some((d) => d.stage === 'agent-created-register-project' && d.detail?.skipped === true),
        `calls=${JSON.stringify(r.regCalls)} diags=${JSON.stringify(r.diags)}`)
    }

    const existing = { 'proj-registered': { name: 'proj-registered', cwd: registeredDir, scope: 'keep-me' } }
    const r3 = await callAgentCreated({ source: 'compact', cwd: registeredDir, stateProjects: existing })
    eq('K3 已登记映射不被覆盖（只在 key === undefined 时写）',
      r3.stateProjects['proj-registered'].scope === 'keep-me' && r3.writes.length === 0,
      `state=${JSON.stringify(r3.stateProjects)} writes=${r3.writes.length}`)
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
          line.startsWith('=== G') || line.startsWith('=== H') || line.startsWith('=== I') ||
          line.startsWith('=== J') || line.startsWith('=== K')) console.log(line)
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
      label: 'M3 删掉 turn/end 的未登记/非法 scope 跳过守卫',
      from: 'if (skipReason !== null) {',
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
      from: "        const registered = resolved?.key !== undefined && state?.projects?.[resolved.key] !== undefined\n        scope = registered ? resolved.scope : null\n        if (!registered) skipReason = 'unregistered-cwd'",
      to: "        scope = resolved?.scope ?? null\n        if (!validateLogScopeName(scope)) skipReason = 'invalid-scope'",
    },
    {
      label: 'M7 R04②：/log 在 readStateSync 抛错时退回 400（不可重试）',
      from: "                return json(res, 503, {\n                  ok: false,\n                  retryable: true,\n                  error: 'state.json 暂时不可读，请稍后重试',\n                  scopeFrom,\n                })",
      to: '                state = { version: 2, lastConsolidate: null, projects: {} }',
    },
    {
      label: 'M8 R04④：turn/end 在 state 不可读时退回直接丢弃',
      from: '      if (stateUnreadable) {\n        scopePending = true\n      } else {',
      to: '      if (stateUnreadable) {\n        scopePending = false\n      } else {',
    },
    {
      label: 'M9 R04①：log.ps1 模板 cwd 改回 Get-Location',
      from: 'cwd = (Split-Path -Parent $PSScriptRoot)',
      to: 'cwd = (Get-Location).Path',
    },
    {
      label: 'M10 R04③：registerProject 退回只在 startup 执行',
      from: "    const headerCwd = agent?.session?.header?.cwd",
      to: "    const headerCwd = source === 'startup' ? agent?.session?.header?.cwd : undefined",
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
