/**
 * R03 回归（A07 × A05）：流水 scope 守卫 —— 五个 appendLog 写入点逐个验，state 损坏时标记不落 __global__。
 *
 * ## 守的缺陷（修复前必红）
 *
 *   state.json 损坏 → assistant 标记兜底的 projectKey=null → `dbStore.appendLog(null, ...)`
 *   经 `projectName || GLOBAL` 落进 `__global__`，并且 `recordTurnLogWrite` 把本轮记成「已写」，
 *   导致补记不触发：既污染全局 scope，又丢掉本该由补记生成的摘要。
 *
 * ## 判据：全部从源码抽真实代码执行，不抄逻辑
 *
 *   A. db-store.mjs 的 `requireLogScope` / `appendLog` 守卫 + `LEGACY_LOG_SCOPE` 内部能力；
 *   B. 真实 `/log` handler：写库前守卫（A05 入口漏网时纵深防御）；
 *   C. 真实 assistant/message 监听器：state 损坏 → archive 仍写、appendLog 跳过、
 *      `mem-write-skipped{reason:'scope-unavailable'}`、`recordTurnLogWrite` 未调用；
 *   D. 真实 `/memory append` 分支：rj.scope 无效 → `{kind:'error', text:'无法确定项目 scope，未追加'}`；
 *   E. 真实 `replayMigrateItems`：journal 重放仍可写历史 `__global__`；
 *   F. 真实 `__testWindow.writeLog`：迁移测试钩子仍可写历史 `__global__`；
 *   G. 源码契约：archive 的 `scope: null` 允许规则未动。
 *
 * ## 变异自证（临时目录副本，finally 清理，0 .mutbak）
 *
 *   M1 `requireLogScope` 改成恒真 → 必须红；
 *   M2 标记通道的 skip 分支改成恒真（删掉跳过）→ 必须红；
 *   M3 `allowLegacyScope` 改成普通 `true` 放行（公开后门）→ 必须红。
 *
 * 安全边界：全程临时目录与临时库，不访问 `D:\dsh-fatfishdream-memory`、不写 memory.db、
 * 不动 policy.md、不注册任何工具。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN = path.join(REPO, 'dsh-fatfishdream-memory')
const INDEX = path.join(PLUGIN, 'index.js')
const DBSTORE = path.join(PLUGIN, 'db-store.mjs')
const SRC = fs.readFileSync(INDEX, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok === true) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}  ← ${detail}`)
  }
}

// ============================================================
// 源码抽取工具（maskCode + 括号配对，与 a05/a07 同源）
// ============================================================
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
  const mAsync = /async\s+$/.exec(src.slice(Math.max(0, at - 8), at))
  return src.slice(mAsync ? at - mAsync[0].length : at, end + 1)
}

function extractConstExpr(masked, src, name) {
  const head = `const ${name} = `
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到 const ${name}`)
  const open = masked.indexOf('{', at + head.length)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${name} 括号没配对`)
  return src.slice(at + head.length, end + 1)
}

function extractLogHandlerExpr(masked, src) {
  const routeAt = src.indexOf("path: '/api/dsh-memory/log'")
  if (routeAt < 0) throw new Error("源码里找不到 /log 路由")
  const head = 'handler: '
  const at = masked.indexOf(head, routeAt)
  const open = masked.indexOf('{', at + head.length)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('/log handler 括号没配对')
  return src.slice(at + head.length, end + 1)
}

function extractIfBlock(masked, src, head) {
  const at = src.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到分支：${head}`)
  // head 已含 '{'，从它本身开始找，避免误落到下一行对象字面量的 '{'
  const open = masked.indexOf('{', at + head.length - 1)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`分支括号没配对：${head}`)
  return src.slice(at, end + 1)
}

function extractSafeOnBody(masked, src, anchor) {
  const atAnchor = src.indexOf(anchor)
  if (atAnchor < 0) throw new Error(`找不到监听器锚点：${anchor}`)
  const at = src.lastIndexOf("safeOn('session/event'", atAnchor)
  const arrow = masked.indexOf('=>', at)
  const open = masked.indexOf('{', arrow)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('监听器括号没配对')
  return src.slice(open, end + 1)
}

function extractRegexConst(src, name) {
  const head = `const ${name} = `
  const at = src.indexOf(head)
  if (at < 0) throw new Error(`找不到 const ${name}`)
  const end = src.indexOf('\n', at)
  return new Function(`return (${src.slice(at + head.length, end).trim()})`)()
}

function extractArrayConst(masked, src, name) {
  const head = `const ${name} = `
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`找不到 const ${name}`)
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

// ============================================================
// 主套件：传入（可能被变异的）index.js 源码与 db-store.mjs 模块
// ============================================================
async function runSuite(indexSrc, storeMod, pluginDir = PLUGIN) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(indexSrc)
  const TOPIC_WHITELIST = extractArrayConst(masked, indexSrc, 'TOPIC_WHITELIST')
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r03-guard-'))
  const oldUserProfile = process.env.USERPROFILE
  const oldHome = process.env.HOME
  const home = path.join(TMP, 'home')
  fs.mkdirSync(home, { recursive: true })
  process.env.USERPROFILE = home
  process.env.HOME = home

  let dbStore = null
  try {
    const dbFile = path.join(TMP, 'memory.db')
    dbStore = storeMod.createDbStore(
      dbFile,
      { factsBytes: 8000, projectBytes: 4096, policyBytes: 8000 },
      () => {},
    )
    dbStore.open()
    const requireLogScope = storeMod.requireLogScope
    const LEGACY = storeMod.LEGACY_LOG_SCOPE

    // ============================================================
    // A. db-store.mjs：共享纯函数 + appendLog 守卫 + 内部 legacy 能力
    // ============================================================
    {
      eq('A1 requireLogScope 是导出的函数', typeof requireLogScope === 'function', String(typeof requireLogScope))
      if (typeof requireLogScope === 'function') {
        let threwCount = 0
        for (const badScope of [null, undefined, '', '   ', 123, {}, '__global__']) {
          try { requireLogScope(badScope) } catch { threwCount++ }
        }
        eq('A2 requireLogScope 拒空/非字符串/__global__（7 例）', threwCount === 7, `threw=${threwCount}`)
        eq('A3 requireLogScope 放行合法项目 scope', requireLogScope('r03-proj') === 'r03-proj')
      } else {
        eq('A2 requireLogScope 拒空/非字符串/__global__（7 例）', false, '函数缺失')
        eq('A3 requireLogScope 放行合法项目 scope', false, '函数缺失')
      }

      const countLog = (scope) => dbStore.listEntries('logs', { scope, limit: 100 }).total
      for (const [label, badScope] of [
        ['null', null], ['undefined', undefined], ['空串', ''], ['数字', 42], ['__global__', '__global__'],
      ]) {
        let threw = null
        try { dbStore.appendLog(badScope, `R03 非法 ${label}`) } catch (e) { threw = e }
        eq(`A4 appendLog 拒 ${label}`, threw !== null, String(threw?.message ?? threw))
      }
      eq('A5 appendLog 未把非法 scope 写进 __global__', countLog('__global__') === 0, String(countLog('__global__')))
      let backdoorThrew = null
      try {
        dbStore.appendLog('__global__', 'R03 普通调用方伪绕过', { allowLegacyScope: true })
      } catch (e) { backdoorThrew = e }
      eq('A6 allowLegacyScope:true 不是公开后门', backdoorThrew !== null, String(backdoorThrew?.message ?? backdoorThrew))
      let hadSymbol = false
      try {
        dbStore.appendLog('r03-valid', 'R03 正常流水', { topic: '开发日志' })
        hadSymbol = typeof LEGACY === 'symbol'
        if (hadSymbol) {
          const r = dbStore.appendLog('__global__', 'R03 legacy 重放行', { allowLegacyScope: LEGACY })
          eq('A7 内部 Symbol 允许 legacy 写 __global__', r.project === '__global__' && countLog('__global__') === 1, JSON.stringify(r))
          const r2 = dbStore.appendLog(null, 'R03 legacy 空 scope 行', { allowLegacyScope: LEGACY })
          eq('A8 内部 Symbol 允许 legacy 空 scope 回落 __global__', r2.project === '__global__' && countLog('__global__') === 2, JSON.stringify(r2))
        }
      } catch (e) {
        eq('A7 内部 Symbol 允许 legacy 写 __global__', false, String(e?.message ?? e))
        eq('A8 内部 Symbol 允许 legacy 空 scope 回落 __global__', false, String(e?.message ?? e))
      }
      eq('A9 导出 LEGACY_LOG_SCOPE 内部能力', hadSymbol, String(typeof LEGACY))
      eq('A10 正常合法 scope 仍可写', countLog('r03-valid') === 1, String(countLog('r03-valid')))
    }

    // ============================================================
    // B. /log：写库前守卫（真实 handler + 真实 classify/validate/recordTurnLogWrite）
    // ============================================================
    {
      const classifyLogRouteError = new Function(`return (${extractFunctionDecl(masked, indexSrc, 'classifyLogRouteError')})`)()
      const validateLogScopeName = new Function(`return (${extractFunctionDecl(masked, indexSrc, 'validateLogScopeName')})`)()
      const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(masked)?.[1] ?? NaN)
      const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN)
      const BACKFILL_AUTH_HEADER = /const BACKFILL_AUTH_HEADER = '([^']+)'/.exec(masked)?.[1] ?? ''
      const isValidSessionId = new Function('SESSION_ID_MAX_LEN',
        `return (${extractFunctionDecl(masked, indexSrc, 'isValidSessionId')})`)(SESSION_ID_MAX_LEN)
      const capSessionMap = new Function(`return (${extractFunctionDecl(masked, indexSrc, 'capSessionMap')})`)()
      const isInternalBackfillRequest = new Function('BACKFILL_AUTH_HEADER', 'timingSafeEqual',
        `return (${extractFunctionDecl(masked, indexSrc, 'isInternalBackfillRequest')})`)(BACKFILL_AUTH_HEADER, (a, b) => a === b)
      const isDirectoryPath = new Function('stat', `return (${extractFunctionDecl(masked, indexSrc, 'isDirectoryPath')})`)(fs.promises.stat)
      const countHeartbeat = new Function(`return (${extractFunctionDecl(masked, indexSrc, 'countHeartbeat')})`)()
      const isHeartbeatLast = new Function(`return (${extractFunctionDecl(masked, indexSrc, 'isHeartbeatLast')})`)()
      const helpers = new Function('TOPIC_WHITELIST', `
        const SUMMARY_MAX = 35
        const KEYWORDS_MAX = 8
        ${extractFunctionDecl(masked, indexSrc, 'stripParamTail')}
        ${extractFunctionDecl(masked, indexSrc, 'sanitizeTopic')}
        ${extractFunctionDecl(masked, indexSrc, 'sanitizeSummary')}
        ${extractFunctionDecl(masked, indexSrc, 'sanitizeKeywords')}
        return { sanitizeTopic, sanitizeSummary, sanitizeKeywords }
      `)(TOPIC_WHITELIST)
      const recordTurnLogWriteExpr = extractFunctionDecl(masked, indexSrc, 'recordTurnLogWrite')
      const logHandlerExpr = extractLogHandlerExpr(masked, indexSrc)
      const HANDLER_PARAMS = [
        'diag', 'json', 'dbStoreExists', 'readBody', 'sanitizeTopic', 'TOPIC_WHITELIST',
        'sanitizeSummary', 'sanitizeKeywords', 'isDirectoryPath', 'validateLogScopeName',
        'store', 'readStateSync', 'noteMigrateWindowWrite', 'dbStore', 'turnActivity',
        'logRouteHits', 'turnLogWrites', 'currentTurn', 'readHeartbeat', 'countHeartbeat',
        'isHeartbeatLast', 'classifyLogRouteError', 'isValidSessionId', 'isInternalBackfillRequest',
        'capSessionMap', 'SESSION_STATE_LIMIT', 'BACKFILL_NONCE',
      ]
      const makeLogHandler = new Function(...HANDLER_PARAMS,
        `"use strict";\n${recordTurnLogWriteExpr}\nreturn (${logHandlerExpr})`)
      const callLog = async (body, resolvedScope) => {
        const diags = []
        const out = { status: null, payload: null }
        const json = (_res, status, payload) => { out.status = status; out.payload = payload }
        const appendCalls = []
        // 真实 db-store 的守卫挂在 mock 上，另一半 appendLog 记录调用并写真实库
        const mockStore = {
          requireLogScope,
          appendLog: (scope, text, opts) => {
            appendCalls.push({ scope, text, opts })
            return dbStore.appendLog(scope, text, opts)
          },
        }
        const state = { projects: { r03proj: { name: 'r03proj' } } }
        const handler = makeLogHandler(
          (stage, detail) => diags.push([stage, detail]),
          json, () => true, async () => body,
          helpers.sanitizeTopic, TOPIC_WHITELIST,
          helpers.sanitizeSummary, helpers.sanitizeKeywords,
          isDirectoryPath, validateLogScopeName,
          { resolveProjectKey: () => ({ key: 'r03proj', scope: resolvedScope }) },
          () => state, () => {}, mockStore,
          new Map(), new Map(), new Map(), new Map(),
          () => '', countHeartbeat, isHeartbeatLast,
          classifyLogRouteError, isValidSessionId, isInternalBackfillRequest,
          capSessionMap, SESSION_STATE_LIMIT, 'r03-nonce',
        )
        await handler({ method: 'POST', headers: {} }, {})
        return { ...out, diags, appendCalls }
      }
      const cwd = home // 存在的目录
      const rBad = await callLog({ text: 'R03 /log 纵深防御', cwd, sessionId: 'session-r03-log' }, '__global__')
      eq('B1 /log 写库前 requireLogScope 拒绝 __global__（appendLog 未调用）',
        rBad.appendCalls.length === 0 && rBad.status >= 400,
        `status=${rBad.status} calls=${rBad.appendCalls.length}`)
      const rOk = await callLog({ text: 'R03 /log 正常写入', cwd, sessionId: 'session-r03-log' }, 'r03-http')
      eq('B2 /log 合法 scope 正常写入（不误伤 A05 路径）',
        rOk.status === 200 && rOk.appendCalls.length === 1 && rOk.appendCalls[0].scope === 'r03-http',
        `status=${rOk.status} calls=${JSON.stringify(rOk.appendCalls)}`)
    }

    // ============================================================
    // C. 标记通道：state 损坏 → archive 仍写 / appendLog 跳过 / 不记账
    // ============================================================
    {
      const statePath = path.join(home, 'state.json')
      const policyPath = path.join(home, 'policy.md')
      const projCwd = path.join(TMP, 'R03Proj')
      fs.mkdirSync(projCwd, { recursive: true })
      fs.writeFileSync(policyPath, '## 给模型的规则\n- 规则样例\n', 'utf8')
      const healthyState = {
        version: 2, lastConsolidate: null,
        projects: { R03Proj: { name: 'R03Proj', dir: projCwd, cwd: projCwd, scope: 'R03ResolvedScope' } },
      }
      fs.writeFileSync(statePath, '{ bad json', 'utf8')

      const parseJson = extractFunctionDecl(masked, indexSrc, 'parseJson')
      const readCached = extractFunctionDecl(masked, indexSrc, 'readCached')
      const readStateSync = extractFunctionDecl(masked, indexSrc, 'readStateSync')
      const projectNameOf = extractFunctionDecl(masked, indexSrc, 'projectNameOf')
      const slugify = extractFunctionDecl(masked, indexSrc, 'slugify')
      const shortHash = extractFunctionDecl(masked, indexSrc, 'shortHash')
      const resolveProjectKey = extractFunctionDecl(masked, indexSrc, 'resolveProjectKey')
      const recordTurnLogWrite = extractFunctionDecl(masked, indexSrc, 'recordTurnLogWrite')
      const assistantBody = extractSafeOnBody(masked, indexSrc, 'messageId = makeMessageKey(session, payload)')
      const MEM_MARKER_RE = extractRegexConst(indexSrc, 'MEM_MARKER_RE')
      const markerHelpers = new Function('TOPIC_WHITELIST', `
        const SUMMARY_MAX = 35
        const KEYWORDS_MAX = 8
        ${extractFunctionDecl(masked, indexSrc, 'stripParamTail')}
        ${extractFunctionDecl(masked, indexSrc, 'sanitizeTopic')}
        ${extractFunctionDecl(masked, indexSrc, 'sanitizeSummary')}
        ${extractFunctionDecl(masked, indexSrc, 'sanitizeKeywords')}
        return { sanitizeTopic, sanitizeSummary, sanitizeKeywords, stripParamTail }
      `)(TOPIC_WHITELIST)
      const attachmentArchivePlaceholder = new Function(
        `${extractFunctionDecl(masked, indexSrc, 'attachmentArchivePlaceholder')}\nreturn attachmentArchivePlaceholder`,
      )()
      const { avoidReservedScope } = await import(pathToFileURL(path.join(pluginDir, 'scope-delete.mjs')).href)

      const buildAssistant = (diags) => {
        const core = new Function(
          'statSync', 'readFileSync', 'resolve', 'basename', 'createHash',
          'join', 'defaultProjectDir', 'projectDir', 'avoidReservedScope', 'pointerLog',
          `const syncCache = new Map()\n${parseJson}\n${readCached}\n${readStateSync}\n${projectNameOf}\n${slugify}\n${shortHash}\n${resolveProjectKey}\nreturn { readStateSync, resolveProjectKey }`,
        )(
          fs.statSync, fs.readFileSync, path.resolve, path.basename, createHash, path.join,
          (key) => path.join(TMP, key), (key, st) => st?.projects?.[key]?.dir ?? path.join(TMP, key),
          avoidReservedScope, () => {},
        )
        const store = {
          root: TMP, paths: { state: statePath, policy: policyPath },
          readStateSync: (s) => core.readStateSync(s ?? store),
          resolveProjectKey: (cwd, st) => core.resolveProjectKey(cwd, st),
        }
        const archives = []
        const markerLogs = []
        const turnLogWrites = new Map()
        const currentTurn = new Map([['sess-r03', 3]])
        const db = {
          appendArchive: (p) => { archives.push(p); return { written: true, id: archives.length } },
          appendLog: (scope, text, opts) => {
            markerLogs.push({ scope, text, opts })
            return { id: markerLogs.length, project: scope, bytes: text.length, summary: 'R03 摘要' }
          },
          requireLogScope,
        }
        const handler = new Function(
          'diag', 'logger', 'c1ProbeDone', 'makeMessageKey', 'handledMessageIds',
          'readStateSync', 'store', 'dbStoreExists', 'dbStore',
          'readHeartbeat', 'FATFISH_STEER_GUARD_KEY', 'fatfishSteerGuard',
          'stripHeartbeatFromToolStep', 'noteMigrateWindowWrite', 'Buffer',
          'countHeartbeat', 'isHeartbeatLast', 'turnHeartbeats', 'turnHeartbeatKey',
          'MEM_MARKER_RE', 'sanitizeTopic', 'sanitizeSummary', 'sanitizeKeywords', 'stripParamTail',
          'turnActivity', 'turnLogWrites', 'currentTurn', 'attachmentArchivePlaceholder',
          `${recordTurnLogWrite}\nreturn async (session, event) => ${assistantBody}`,
        )(
          (stage, detail) => diags.push([stage, detail]), { info() {}, warn() {} },
          { value: true }, (session, payload) => `${session?.id}:${payload?.turn}:${payload?.step}`,
          new Set(), store.readStateSync, store, () => true, db,
          () => '', 'FATFISH_STEER_GUARD_KEY', new Map(), (t) => t, () => {},
          Buffer, () => 0, () => false, new Map(), (sid, turn) => `${sid}:${turn}`,
          MEM_MARKER_RE, markerHelpers.sanitizeTopic, markerHelpers.sanitizeSummary,
          markerHelpers.sanitizeKeywords, markerHelpers.stripParamTail,
          new Map(), turnLogWrites, currentTurn, attachmentArchivePlaceholder,
        )
        return { handler, archives, markerLogs, turnLogWrites }
      }

      const markerText = [
        '<!--mem-log topic=开发日志 summary=R03 标记通道 keywords=R03',
        'R03 标记通道正文',
        '-->',
      ].join('\n')
      const session = { id: 'sess-r03', header: { cwd: projCwd } }
      const event = {
        type: 'assistant/message',
        data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: markerText }] } },
      }

      // ① 损坏 state.json
      const d1 = []
      const env1 = buildAssistant(d1)
      await env1.handler(session, event)
      const diagNamed = (list, name) => list.filter(([n]) => n === name).map(([, d]) => d)
      eq('C1 损坏 state：archive 仍写且 scope=null',
        env1.archives.length === 1 && env1.archives[0].scope === null && env1.archives[0].text === markerText,
        JSON.stringify(env1.archives))
      eq('C2 损坏 state：标记通道跳过 appendLog（不写 logs）',
        env1.markerLogs.length === 0, `logs=${JSON.stringify(env1.markerLogs)}`)
      eq('C3 损坏 state：打 mem-write-skipped{reason:scope-unavailable}',
        diagNamed(d1, 'mem-write-skipped').some((d) => d?.reason === 'scope-unavailable'),
        JSON.stringify(diagNamed(d1, 'mem-write-skipped')))
      eq('C4 损坏 state：未调用 recordTurnLogWrite（补记可触发）',
        env1.turnLogWrites.size === 0, JSON.stringify([...env1.turnLogWrites]))
      eq('C5 损坏 state：archive 的 scope:null 允许规则未动',
        /scope:\s*projectKey \|\| null/.test(assistantBody))

      // ② 健康 state（不误伤正常标记写入与记账）
      fs.writeFileSync(statePath, JSON.stringify(healthyState), 'utf8')
      const d2 = []
      const env2 = buildAssistant(d2)
      await env2.handler(session, event)
      eq('C6 健康 state：标记通道正常写 1 条且 scope 为解析值',
        env2.markerLogs.length === 1 && env2.markerLogs[0].scope === 'R03ResolvedScope',
        JSON.stringify(env2.markerLogs))
      eq('C7 健康 state：recordTurnLogWrite 正常记账',
        env2.turnLogWrites.get('sess-r03')?.writes === 1,
        JSON.stringify([...env2.turnLogWrites]))
      fs.writeFileSync(statePath, '{ bad json', 'utf8')
    }

    // ============================================================
    // D. /memory append：rj.scope 无效 → 明确 error 且不写库
    // ============================================================
    {
      const appendBlock = extractIfBlock(masked, indexSrc, "if (action === 'append') {")
      const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(masked)?.[1] ?? NaN)
      const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN)
      const isValidSessionId = new Function(
        'SESSION_ID_MAX_LEN',
        `${extractFunctionDecl(masked, indexSrc, 'isValidSessionId')}\nreturn isValidSessionId`,
      )(SESSION_ID_MAX_LEN)
      const capSessionMap = new Function(
        `${extractFunctionDecl(masked, indexSrc, 'capSessionMap')}\nreturn capSessionMap`,
      )()
      const recordTurnLogWrite = extractFunctionDecl(masked, indexSrc, 'recordTurnLogWrite')
      const makeAppend = new Function(
        'diag', 'dbStoreExists', 'dbStore', 'store', 'noteMigrateWindowWrite',
        'currentTurn', 'turnActivity', 'turnLogWrites',
        'isValidSessionId', 'capSessionMap', 'SESSION_STATE_LIMIT',
        `"use strict";\n${recordTurnLogWrite}\nreturn (words, invocation, cwd) => (async (action) => { ${appendBlock} })('append')`,
      )
      const callAppend = (resolvedScope) => {
        const appendCalls = []
        const mock = {
          appendLog: (scope, text, opts) => {
            appendCalls.push({ scope, text, opts })
            return { id: 1, project: scope, bytes: text.length, summary: null }
          },
        }
        const fn = makeAppend(
          () => {}, () => true, mock,
          { readState: async () => ({}), resolveProjectKey: () => ({ key: 'r03', scope: resolvedScope }) },
          () => {},
          new Map(), new Map(), new Map(),
          isValidSessionId, capSessionMap, SESSION_STATE_LIMIT,
        )
        return fn(['R03-APPEND-正文'], { agent: { session: { header: { cwd: home } } } }, home)
          .then((r) => ({ r, appendCalls }))
      }
      for (const [label, badScope] of [
        ['undefined', undefined], ['空串', ''], ['__global__', '__global__'],
      ]) {
        const { r, appendCalls } = await callAppend(badScope)
        eq(`D /memory append 拒 ${label}（不写库 + 指定文案）`,
          r?.kind === 'error' && r?.text === '无法确定项目 scope，未追加' && appendCalls.length === 0,
          `${JSON.stringify(r)} calls=${appendCalls.length}`)
      }
      const ok = await callAppend('r03-append-ok')
      eq('D /memory append 合法 scope 仍追加成功',
        ok.r?.kind === 'success' && ok.appendCalls.length === 1 && ok.appendCalls[0].scope === 'r03-append-ok',
        JSON.stringify(ok))
    }

    // ============================================================
    // E. journal 重放：历史 __global__ 行仍可写（legacy 通道）
    // ============================================================
    {
      const replayDecl = extractFunctionDecl(masked, indexSrc, 'replayMigrateItems')
      const replay = new Function('migrateWindowLog', 'LEGACY_LOG_SCOPE',
        `${replayDecl}\nreturn replayMigrateItems`)(() => {}, LEGACY)
      const optsSeen = []
      const spyDb = {
        appendLog: (scope, text, opts) => {
          optsSeen.push({ scope, text, opts })
          return dbStore.appendLog(scope, text, opts)
        },
      }
      const res = replay(spyDb, [
        { kind: 'log', payload: { scope: '__global__', text: 'R03 journal 历史全局行', opts: {} } },
        { kind: 'log', payload: { scope: '', text: 'R03 journal 历史空 scope 行', opts: {} } },
        { kind: 'log', payload: { scope: 'r03-journal-ok', text: 'R03 journal 正常行', opts: {} } },
      ])
      const legacyCount = optsSeen.filter((x) => x.scope === '__global__' || x.scope === '').length
      const allHaveCapability = typeof LEGACY === 'symbol' &&
        legacyCount === 2 &&
        optsSeen.slice(0, 2).every((x) => x.opts?.allowLegacyScope === LEGACY)
      eq('E1 journal 重放 3 条全部成功', res.replayed === 3 && res.failed === 0, JSON.stringify(res))
      eq('E2 journal 重放历史 __global__/空 scope 显式带内部 legacy 能力',
        allHaveCapability, `legacy=${legacyCount} opts=${JSON.stringify(optsSeen.map((x) => x.opts))}`)
      eq('E3 真实库里存在历史 __global__ 重放行',
        dbStore.listEntries('logs', { scope: '__global__', limit: 100 }).total >= 3,
        String(dbStore.listEntries('logs', { scope: '__global__', limit: 100 }).total))
    }

    // ============================================================
    // F. __testWindow.writeLog：测试钩子仍可写历史 __global__
    // ============================================================
    {
      const { createStore } = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href)
      const root = path.join(TMP, 'memory-root')
      fs.mkdirSync(root, { recursive: true })
      fs.writeFileSync(path.join(root, 'policy.md'), '## 规则\n- 测试\n', 'utf8')
      fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({
        version: 2, lastConsolidate: null, projects: {},
      }), 'utf8')
      const testDbFile = path.join(root, 'memory.db')
      const realDb = storeMod.createDbStore(
        testDbFile, { factsBytes: 8000, projectBytes: 4096, policyBytes: 8000 }, () => {},
      )
      realDb.open()
      try {
        const seen = []
        const spyDb = {
          appendLog: (scope, text, opts) => {
            seen.push({ scope, text, opts })
            return realDb.appendLog(scope, text, opts)
          },
        }
        const store = createStore({ root })
        store.__testWindow.writeLog(spyDb, '__global__', 'R03 testWindow 历史全局行')
        eq('F1 __testWindow.writeLog 仍能写历史 __global__',
          seen.length === 1 && seen[0].scope === '__global__' &&
          realDb.listEntries('logs', { scope: '__global__', limit: 100 }).total === 1,
          JSON.stringify(seen))
        eq('F2 __testWindow.writeLog 显式带内部 legacy 能力',
          typeof LEGACY === 'symbol' && seen[0]?.opts?.allowLegacyScope === LEGACY,
          JSON.stringify(seen.map((x) => x.opts)))
      } finally {
        realDb.close()
      }
    }
  } finally {
    try { dbStore?.close() } catch {}
    process.env.USERPROFILE = oldUserProfile
    process.env.HOME = oldHome
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  return results
}

// ============================================================ ① 真实源码行为
console.log('=== ① 真实源码行为级断言 ===\n')
const baseMod = await import(pathToFileURL(DBSTORE).href)
const base = await runSuite(SRC, baseMod)
for (const r of base) check(r.name, r.ok, r.detail)
console.log(`\n主套件：${base.length} 条，PASS=${base.filter((r) => r.ok).length} FAIL=${base.filter((r) => !r.ok).length}`)

// ============================================================ ② 变异自证
console.log('\n=== ② 变异自证（临时目录源码副本，finally 清理，0 .mutbak）===\n')
const MUT = [
  {
    id: 'M1', file: 'db-store.mjs',
    label: 'requireLogScope 恒真（守卫形同虚设）',
    from: `export function requireLogScope(scope) {
  if (typeof scope !== 'string' || scope.trim() === '' || scope === GLOBAL) {
    throw new Error('流水 scope 不合法：不能为空、非字符串或等于保留值 __global__')
  }
  return scope
}`,
    to: `export function requireLogScope(scope) {
  return scope
}`,
  },
  {
    id: 'M2', file: 'index.js',
    label: '标记通道 skip 分支恒真（删掉跳过，恢复落 __global__）',
    from: `          if (typeof projectKey !== 'string' || projectKey.trim() === '' || projectKey === '__global__') {
            diag('mem-write-skipped', { kind, reason: 'scope-unavailable' })
            markerDropped.push({ reason: 'scope-unavailable' })
            continue
          }`,
    to: `          if (false) {
            diag('mem-write-skipped', { kind, reason: 'scope-unavailable' })
            markerDropped.push({ reason: 'scope-unavailable' })
            continue
          }`,
  },
  {
    id: 'M3', file: 'db-store.mjs',
    label: 'allowLegacyScope 改成普通 true 放行（公开后门）',
    from: `    const isLegacy = o.allowLegacyScope === LEGACY_LOG_SCOPE`,
    to: `    const isLegacy = o.allowLegacyScope === true || o.allowLegacyScope === LEGACY_LOG_SCOPE`,
  },
]

const MUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r03-mut-'))
try {
  for (const m of MUT) {
    const srcText = fs.readFileSync(m.file === 'index.js' ? INDEX : DBSTORE, 'utf8')
    const n = srcText.split(m.from).length - 1
    if (n !== 1) {
      check(`${m.id} 变异锚点唯一`, false, `实际匹配 ${n} 处`)
      continue
    }
    const dir = path.join(MUT_DIR, m.id)
    fs.mkdirSync(dir, { recursive: true })
    for (const f of fs.readdirSync(PLUGIN)) {
      if (!f.endsWith('.mjs') && f !== 'package.json' && f !== 'index.js') continue
      fs.copyFileSync(path.join(PLUGIN, f), path.join(dir, f))
    }
    fs.writeFileSync(path.join(dir, m.file), srcText.replace(m.from, m.to), 'utf8')
    let red = -1
    let detail = ''
    try {
      const mod = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
      const idxSrc = fs.readFileSync(path.join(dir, 'index.js'), 'utf8')
      const out = await runSuite(idxSrc, mod, dir)
      const failed = out.filter((r) => !r.ok)
      red = failed.length
      detail = failed.slice(0, 3).map((r) => r.name).join(' / ')
    } catch (e) {
      red = 1
      detail = `suite threw: ${e?.message ?? e}\n${String(e?.stack ?? '').split('\n').slice(0, 6).join('\n')}`
    }
    check(`${m.id} 变异必须红（≥1）`, red >= 1, `${m.label} → 红 ${red}；${detail}`)
    console.log(`  ${m.id} ${m.label} → 红 ${red}${detail ? '（' + detail + '）' : ''}`)
  }
  const mutbak = fs.readdirSync(MUT_DIR, { recursive: true }).filter((f) => String(f).endsWith('.mutbak'))
  check('变异目录 0 .mutbak', mutbak.length === 0, mutbak.join(','))
} finally {
  fs.rmSync(MUT_DIR, { recursive: true, force: true })
}

console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`)
if (bad.length) {
  console.log('\n失败明细：')
  for (const b of bad) console.log('  - ' + b)
}
process.exitCode = fail === 0 ? 0 : 1
