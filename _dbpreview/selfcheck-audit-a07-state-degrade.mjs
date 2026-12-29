/**
 * A07 回归：state 读取/解析降级、注入失败声明段、resolveProjectKey 防 null、情绪分支（2026-12-27）。
 *
 * ## 守的缺陷
 *
 *   1. assistant handler 先消耗去重键再读 state；state.json 损坏 → archive + 标记全丢且无 diag，
 *      去重键已占导致重放也不会再处理；
 *   2. 注入回调外层 catch 直接 return '' → 整段记忆静默消失；
 *   3. db 不可用时注入仍留 .md 时代文案、情绪分支调用不存在的 store.recordEmotion；
 *   4. resolveProjectKey 遇到 null / 非字符串 cwd 或 state.projects[*].cwd 会抛错；
 *   5. readStateSync 把坏 JSON 吞成 fallback，调用方无法区分「没有」与「坏了」。
 *
 * ## 判据：全部从源码抽真实代码执行，不抄逻辑
 *
 *   · readCached / parseJson / readStateSync / resolveProjectKey（及 projectNameOf/slugify/shortHash）
 *   · assistant/message 的完整 safeOn 监听器（含去重键、state try、archive、MEM_MARKER_RE 标记通道）
 *   · systemPrompt.context 的 text 回调 + renderFromDb + finishInjection
 *   · user/message（情绪分支）的完整 safeOn 监听器
 *
 * 第 ② 段在系统临时目录的 index.js 副本上做变异自证（7 个变异全红：M2 恢复
 * 原「注入 catch 退回 return ''」形态，M7 只删 usageLines 指引），finally 清理，
 * 不产生 .mutbak；全程不访问 `D:\dsh-fatfishdream-memory`、不写 memory.db、
 * 不动 policy.md、不注册任何工具。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { avoidReservedScope } from '../dsh-fatfishdream-memory/scope-delete.mjs'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
)
const INDEX = path.join(ROOT, 'dsh-fatfishdream-memory', 'index.js')
const SRC = fs.readFileSync(INDEX, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok === true) pass++
  else {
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
  const mAsync = /async\s+$/.exec(src.slice(Math.max(0, at - 8), at))
  return src.slice(mAsync ? at - mAsync[0].length : at, end + 1)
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

/** 从 ctx.systemPrompt.context({ ... text: (assembleCtx) => { ... } }) 抽 text 回调体。 */
function extractInjectBody(masked, src) {
  const atCtx = src.indexOf('ctx.systemPrompt.context({')
  if (atCtx < 0) throw new Error('找不到 ctx.systemPrompt.context')
  const head = 'text: (assembleCtx) =>'
  const at = masked.indexOf(head, atCtx)
  if (at < 0) throw new Error('找不到注入 text 回调')
  const open = masked.indexOf('{', at + head.length)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('注入回调括号没配对')
  return src.slice(open, end + 1)
}

/** 抽 `const MEM_MARKER_RE = ...` 这一行的右值并求值。 */
function extractRegexConst(src, name) {
  const head = `const ${name} = `
  const at = src.indexOf(head)
  if (at < 0) throw new Error(`找不到 const ${name}`)
  const end = src.indexOf('\n', at)
  return new Function(`return (${src.slice(at + head.length, end).trim()})`)()
}

/** 抽 `const NAME = [ ... ]` 数组并求值（支持多行字面量）。 */
function extractArrayConst(masked, src, name) {
  const head = `const ${name} = `
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`找不到 const ${name}`)
  const open = masked.indexOf('[', at + head.length)
  let depth = 0
  let end = -1
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '[') depth++
    else if (masked[i] === ']') {
      depth--
      if (depth === 0) { end = i; break }
    }
  }
  if (end < 0) throw new Error(`${name} 括号没配对`)
  return new Function(`return (${src.slice(open, end + 1)})`)()
}

/**
 * 对给定 index.js 源码文本跑整套 A07 行为断言。
 * 返回 `{ results }`，变异自证与真实源码共用这一份套件。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)
  const step = (label, fn) => {
    try { return fn() } catch (e) { throw new Error(`${label}: ${e?.message ?? e}`) }
  }

  // ---- 从源码抽出真实代码 ----
  const decl = (name) => step(`抽 ${name}`, () => extractFunctionDecl(masked, sourceText, name))
  const parseJson = decl('parseJson')
  const readCached = decl('readCached')
  const readStateSync = decl('readStateSync')
  const projectNameOf = decl('projectNameOf')
  const slugify = decl('slugify')
  const shortHash = decl('shortHash')
  const resolveProjectKey = decl('resolveProjectKey')
  const recordTurnLogWrite = decl('recordTurnLogWrite')
  const renderFromDb = decl('renderFromDb')
  const finishInjection = decl('finishInjection')
  const attachmentArchivePlaceholder = step('抽 attachmentArchivePlaceholder', () =>
    new Function(`${decl('attachmentArchivePlaceholder')}\nreturn attachmentArchivePlaceholder`)())
  const policyHelpers = [
    decl('byteLength'), decl('truncateBytes'), decl('activeLines'), decl('policyTextSync'),
  ].join('\n')
  const assistantBody = step('抽 assistant/message 监听器', () =>
    extractSafeOnBody(masked, sourceText, 'messageId = makeMessageKey(session, payload)'))
  const emotionBody = step('抽 user/message（情绪）监听器', () =>
    extractSafeOnBody(masked, sourceText, "diag('emotion-analysis', {"))
  const injectBody = step('抽注入 text 回调', () => extractInjectBody(masked, sourceText))
  const MEM_MARKER_RE = step('抽 MEM_MARKER_RE', () => extractRegexConst(sourceText, 'MEM_MARKER_RE'))
  const markerSanitizers = [
    'const TOPIC_WHITELIST = ' + JSON.stringify(extractArrayConst(masked, sourceText, 'TOPIC_WHITELIST')),
    ...['SUMMARY_MAX', 'KEYWORDS_MAX'].map((k) => {
      const m = new RegExp(`const ${k} = (\\d+)`).exec(sourceText)
      if (!m) throw new Error(`找不到 const ${k}`)
      return `const ${k} = ${m[1]}`
    }),
    decl('stripParamTail'), decl('sanitizeTopic'), decl('sanitizeSummary'), decl('sanitizeKeywords'),
  ].join('\n')

  eq('抽取前提：真实 assistant / 注入 / 情绪监听器都在',
    assistantBody.length > 2000 && injectBody.length > 600 && emotionBody.length > 2000 &&
      resolveProjectKey.length > 300 && finishInjection.length > 1000,
    `长度 ${assistantBody.length}/${injectBody.length}/${emotionBody.length}/${resolveProjectKey.length}/${finishInjection.length}`)

  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a07-state-degrade-'))
  try {
    const statePath = path.join(TMP, 'state.json')
    const policyPath = path.join(TMP, 'policy.md')
    const projCwd = path.join(TMP, 'A07Proj')
    fs.mkdirSync(projCwd, { recursive: true })
    fs.writeFileSync(policyPath, '## 给模型的规则\n- 规则样例\n', 'utf8')
    const writeState = (obj) => fs.writeFileSync(statePath, JSON.stringify(obj), 'utf8')
    const healthyState = {
      version: 2,
      lastConsolidate: null,
      projects: {
        A07Proj: { name: 'A07Proj', dir: projCwd, cwd: projCwd, scope: 'RenamedA07Scope' },
      },
    }
    writeState(healthyState)

    const stateOf = () => ({ diags: [], calls: [], writes: [], windowNotes: [] })
    const makeDiag = (st) => (stage, detail) => { st.diags.push([stage, detail ?? null]) }
    const namesOf = (st) => st.diags.map((d) => d[0])
    const diagNamed = (st, name) => st.diags.filter((d) => d[0] === name).map((d) => d[1])
    const logger = { info() {}, warn() {} }

    // ---- 共享底层真实函数（readCached / readStateSync / resolveProjectKey）----
    function buildCore(st, override = {}) {
      const paths = { state: statePath, policy: policyPath }
      const code = [
        'const syncCache = new Map()',
        parseJson, readCached, readStateSync,
        projectNameOf, slugify, shortHash,
        resolveProjectKey,
        'return { readCached, readStateSync, resolveProjectKey, projectNameOf, slugify, shortHash, syncCache }',
      ].join('\n')
      const api = new Function(
        'statSync', 'readFileSync', 'resolve', 'basename', 'createHash',
        'join', 'defaultProjectDir', 'projectDir', 'avoidReservedScope', 'pointerLog',
        code,
      )(
        override.statSync ?? fs.statSync,
        override.readFileSync ?? fs.readFileSync,
        path.resolve, path.basename,
        createHash,
        path.join,
        (key) => path.join(TMP, key),
        (key, state) => state?.projects?.[key]?.dir ?? path.join(TMP, key),
        avoidReservedScope,
        makeDiag(st),
      )
      const store = {
        root: TMP,
        paths,
        readStateSync: (s) => api.readStateSync(s ?? store),
        resolveProjectKey: (cwd, state) => api.resolveProjectKey(cwd, state),
      }
      return { api, store }
    }

    const { api: coreApi } = buildCore(stateOf())

    // ================================================================
    // ⑤ readCached / readStateSync：BOM 容忍 + 坏 JSON / 不可读文件可见信号
    // ================================================================
    {
      const st = stateOf()
      const { api, store } = buildCore(st)
      fs.writeFileSync(statePath, '\uFEFF' + JSON.stringify(healthyState), 'utf8')
      const txt = api.readCached(statePath)
      eq('⑤ readCached 保留 A08 的 BOM 容忍（硬约束 4）',
        !txt.startsWith('\uFEFF') && txt.includes('RenamedA07Scope'),
        String(txt).slice(0, 40))
      const parsed = api.readStateSync(store)
      eq('⑤ readStateSync 带 BOM 的 state.json 正常解析',
        parsed?.projects?.A07Proj?.scope === 'RenamedA07Scope', JSON.stringify(parsed))

      fs.writeFileSync(statePath, '{ bad json', 'utf8')
      let threw = null
      try { api.readStateSync(store) } catch (e) { threw = e }
      eq('⑤ 损坏 state.json：readStateSync 抛错（不静默当无数据）',
        threw !== null && String(threw?.message ?? '').includes('state.json 损坏'),
        String(threw?.message ?? threw))
      eq('⑤ 损坏 state.json：pointerLog 留 state-sync-CORRUPT 痕迹',
        namesOf(st).includes('state-sync-CORRUPT'), namesOf(st).join(','))

      // 不可读 state：指向目录 → statSync 成功，readFileSync 抛 EISDIR
      const dirAsState = path.join(TMP, 'state-is-a-dir')
      fs.mkdirSync(dirAsState, { recursive: true })
      const st2 = stateOf()
      const { api: api2 } = buildCore(st2)
      let readThrew = null
      try { api2.readCached(dirAsState) } catch (e) { readThrew = e }
      eq('⑤ readCached 非 ENOENT 读错误原样抛给上层（不当「无数据」）',
        readThrew !== null, String(readThrew?.code ?? readThrew?.message ?? readThrew))
    }

    // ================================================================
    // ② resolveProjectKey：null / 非字符串 / 坏 cwd 防错 + 改名映射不变
    // ================================================================
    {
      const st = stateOf()
      const { api } = buildCore(st)
      let threw = null
      let r1, r2, r3, ok
      try {
        r1 = api.resolveProjectKey(null, healthyState)
        r2 = api.resolveProjectKey(12345, healthyState)
        r3 = api.resolveProjectKey({ path: projCwd }, healthyState)
        const badState = {
          version: 2, lastConsolidate: null,
          projects: {
            A07Proj: { name: 'A07Proj', dir: null, cwd: null, scope: 'RenamedA07Scope' },
            NumCwd: { name: 'NumCwd', dir: 42, cwd: 99 },
          },
        }
        ok = api.resolveProjectKey(projCwd, badState)
      } catch (e) { threw = e }
      eq('② resolveProjectKey 对 cwd=null/数字/对象不抛错',
        threw === null && r1 === undefined && r2 === undefined && r3 === undefined,
        `${threw?.message ?? threw} · ${JSON.stringify([r1, r2, r3])}`)
      eq('② state.projects[*].cwd 为 null 时不炸 resolve(null)，改名 scope 映射仍生效',
        threw === null && ok?.scope === 'RenamedA07Scope' && ok?.key === 'A07Proj',
        JSON.stringify(ok))
      writeState(healthyState)
      const normal = api.resolveProjectKey(projCwd, healthyState)
      eq('② 正常 state 下改名 scope 映射不变',
        normal?.scope === 'RenamedA07Scope' && normal?.dir === projCwd, JSON.stringify(normal))
    }

    // ================================================================
    // 构造 assistant handler 沙箱
    // ================================================================
    function buildAssistant(st, opts = {}) {
      const handledMessageIds = opts.handledMessageIds ?? new Set()
      const turnActivity = new Map()
      const turnLogWrites = new Map()
      const currentTurn = new Map()
      currentTurn.set('sess-a07', 3)
      const turnHeartbeats = new Map()
      const archives = []
      const markerLogs = []
      const { store } = buildCore(st)
      const dbStore = opts.dbStore ?? {
        appendArchive: (p) => { archives.push(p); return { written: true } },
        appendLog: (scope, text, meta) => {
          markerLogs.push({ scope, text, meta })
          return { id: markerLogs.length, project: scope, bytes: text.length, summary: 'A07 摘要' }
        },
      }
      const markerHelpers = new Function(`
        ${markerSanitizers}
        return { sanitizeTopic, sanitizeSummary, sanitizeKeywords, stripParamTail }
      `)()
      const code = [
        recordTurnLogWrite,
        `return async (session, event) => ${assistantBody}`,
      ].join('\n')
      const handler = new Function(
        'diag', 'logger', 'c1ProbeDone', 'makeMessageKey', 'handledMessageIds',
        'readStateSync', 'store', 'dbStoreExists', 'dbStore',
        'readHeartbeat', 'FATFISH_STEER_GUARD_KEY', 'fatfishSteerGuard',
        'stripHeartbeatFromToolStep', 'noteMigrateWindowWrite', 'Buffer',
        'countHeartbeat', 'isHeartbeatLast', 'turnHeartbeats', 'turnHeartbeatKey',
        'MEM_MARKER_RE', 'sanitizeTopic', 'sanitizeSummary', 'sanitizeKeywords', 'stripParamTail',
        'turnActivity', 'turnLogWrites', 'currentTurn', 'attachmentArchivePlaceholder',
        code,
      )(
        makeDiag(st), logger,
        { value: true }, // c1ProbeDone（真值，跳过 C1 探针噪声）
        (session, payload) => `${session?.id}:${payload?.turn}:${payload?.step}`,
        handledMessageIds,
        store.readStateSync, store, () => true, dbStore,
        () => '',
        'FATFISH_STEER_GUARD_KEY', new Map(),
        (text) => text,
        (kind, payload) => st.windowNotes.push([kind, payload]),
        Buffer,
        () => 0, () => false, turnHeartbeats,
        (sid, turn) => `${sid}:${turn}`,
        MEM_MARKER_RE,
        markerHelpers.sanitizeTopic, markerHelpers.sanitizeSummary,
        markerHelpers.sanitizeKeywords, markerHelpers.stripParamTail,
        turnActivity, turnLogWrites, currentTurn, attachmentArchivePlaceholder,
      )
      return { handler, handledMessageIds, archives, markerLogs, turnLogWrites, store }
    }
    const assistantEvent = (text) => ({
      type: 'assistant/message',
      data: {
        turn: 3, step: 1,
        message: { content: [{ type: 'text', text }] },
      },
    })
    const assistantSession = { id: 'sess-a07', header: { cwd: projCwd } }
    const markerText = [
      '<!--mem-log topic=开发日志 summary=A07 标记通道 keywords=A07',
      'A07 标记通道正文',
      '-->',
    ].join('\n')

    // ① 损坏 state.json：archive 仍写(scope=null)；★ D-R03：标记跳过 appendLog、不记账、交补记
    {
      fs.writeFileSync(statePath, '{ bad json', 'utf8')
      const st = stateOf()
      const env = buildAssistant(st)
      await env.handler(assistantSession, assistantEvent(markerText))
      eq('① 损坏 state.json：有 assistant-state-FAILED + state-sync-CORRUPT diag',
        namesOf(st).includes('assistant-state-FAILED') && namesOf(st).includes('state-sync-CORRUPT'),
        namesOf(st).join(','))
      eq('① 损坏 state.json：archive 仍写入且 scope=null',
        env.archives.length === 1 && env.archives[0].scope === null &&
          env.archives[0].text === markerText,
        JSON.stringify(env.archives))
      eq('① 损坏 state.json：标记通道跳过 appendLog 且打 scope-unavailable',
        env.markerLogs.length === 0 &&
          diagNamed(st, 'mem-write-skipped').some((d) => d?.reason === 'scope-unavailable'),
        `logs=${env.markerLogs.length} skipped=${JSON.stringify(diagNamed(st, 'mem-write-skipped'))} err=${JSON.stringify(diagNamed(st, 'assistant-handler-FAILED'))}`)
      eq('① 处理完成后去重键留在集合里且未记账（本轮交补记）',
        env.handledMessageIds.size === 1 && env.turnLogWrites.get('sess-a07') === undefined,
        `size=${env.handledMessageIds.size} writes=${JSON.stringify([...env.turnLogWrites])}`)
    }

    // ① 不可读 state（指向目录）：同样降级处理
    {
      writeState(healthyState)
      const dirAsState = path.join(TMP, 'state-dir-2')
      fs.mkdirSync(dirAsState, { recursive: true })
      const st = stateOf()
      const env = buildAssistant(st)
      // 用自定义 readCached 替换到真实 readStateSync 的闭包里不可行，
      // 改为直接把 store.paths.state 指到目录（真实 readCached 会抛 EISDIR）
      env.store.paths.state = dirAsState
      await env.handler(assistantSession, assistantEvent('A07 不可读 state 的回复'))
      eq('① 不可读 state：assistant-state-FAILED diag + archive 到 scope=null',
        namesOf(st).includes('assistant-state-FAILED') &&
          env.archives.length === 1 && env.archives[0].scope === null,
        `diags=${namesOf(st).join(',')} archives=${JSON.stringify(env.archives)}`)
    }

    // ① 去重键可回滚：handler 中途抛错 → diag + 键未被占 → 重放能再次处理
    {
      writeState(healthyState)
      const st = stateOf()
      const handled = new Set()
      const breakingDb = {
        appendArchive: (p) => ({ written: true, p }),
        appendLog: () => ({ id: 1, project: 'x', bytes: 1 }),
      }
      const env1 = buildAssistant(st, { handledMessageIds: handled, dbStore: breakingDb })
      // 直接替换 turnLogWrites Map 的 set 来在标记处理末端触发异常（模拟未预期故障）
      const origSet = env1.turnLogWrites.set.bind(env1.turnLogWrites)
      let boom = true
      env1.turnLogWrites.set = (k, v) => {
        if (boom) { boom = false; throw new Error('A07 注入的记账故障') }
        return origSet(k, v)
      }
      await env1.handler(assistantSession, assistantEvent(markerText))
      eq('① handler 抛错时有 assistant-handler-FAILED diag',
        namesOf(st).includes('assistant-handler-FAILED'), namesOf(st).join(','))
      eq('① handler 抛错后去重键未被提前消耗（可重放）',
        handled.size === 0, `size=${handled.size}`)
      // 重放：同一条消息、同一个 handled Set，健康路径应再次走 archive + 标记
      const st2 = stateOf()
      const env2 = buildAssistant(st2, { handledMessageIds: handled })
      await env2.handler(assistantSession, assistantEvent(markerText))
      eq('① 重放同一消息：archive 与标记通道都再次处理成功',
        env2.archives.length === 1 && env2.markerLogs.length === 1 &&
          diagNamed(st2, 'mem-写流水').length === 1,
        `archives=${env2.archives.length} logs=${env2.markerLogs.length}`)
    }

    // ================================================================
    // 构造注入回调沙箱（真实 text 回调 + renderFromDb + finishInjection）
    // ================================================================
    function buildInject(st, opts = {}) {
      const dbStoreExists = opts.dbStoreExists ?? (() => true)
      const getDbStore = opts.getDbStore ?? (() => dbStore)
      const dbStore = opts.dbStore ?? {
        factsTextSync: () => ({ text: '- 全局结论 A07', truncated: false }),
        projectTextSync: () => ({ text: '- 项目结论 A07', truncated: false }),
        routeTable: () => '按主题分布（不含正文）',
      }
      const store = {
        root: TMP,
        paths: { state: statePath, policy: policyPath },
        policyTextSync: (maxBytes) => {
          const text = fs.readFileSync(policyPath, 'utf8')
          return { text, truncated: false, bytes: maxBytes }
        },
        readStateSync: () => coreApi.readStateSync(store),
        resolveProjectKey: (cwd, state) => coreApi.resolveProjectKey(cwd, state),
      }
      const code = [
        'const syncCache = new Map()',
        'let lastInjectionBytes = null',
        'let lastInjectionHasWriteRule = null',
        'let policyInjectSeq = 0',
        'const POLICY_INJECT_SEQ = false',
        parseJson, readCached, readStateSync,
        projectNameOf, slugify, shortHash, policyHelpers,
        renderFromDb, finishInjection,
        `return { injectText: (assembleCtx) => ${injectBody}, readCached, readStateSync, finishInjection, get lastInjectionBytes() { return lastInjectionBytes } }`,
      ].join('\n')
      const api = new Function(
        'statSync', 'readFileSync', 'resolve', 'basename', 'createHash', 'join',
        'diag', 'logger', 'store', 'getDbStore', 'dbStoreExists',
        'defaultProjectDir', 'projectDir', 'avoidReservedScope', 'pointerLog',
        'nextInjectSeq', 'injectSeqEnabled', 'appendInjectSeq',
        'name', 'config',
        code,
      )(
        fs.statSync, fs.readFileSync, path.resolve, path.basename, createHash, path.join,
        makeDiag(st), logger, store, getDbStore, dbStoreExists,
        (key) => path.join(TMP, key),
        (key, state) => state?.projects?.[key]?.dir ?? path.join(TMP, key),
        avoidReservedScope, makeDiag(st),
        () => 1, () => false, (t) => t,
        'dsh-fatfishdream-memory',
        { factsBytes: 8000, policyBytes: 8000, projectBytes: 4096 },
      )
      return api
    }
    const assembleCtx = { agent: { session: { header: { cwd: projCwd } } } }

    // ③ 正常路径与基线一致
    {
      writeState(healthyState)
      const st = stateOf()
      const api = buildInject(st)
      const out = api.injectText(assembleCtx)
      for (const kw of [
        '# 记忆（dsh-fatfishdream-memory）', '## 全局结论', '## 全局规则',
        '## 项目结论（RenamedA07Scope）', '## 记忆索引',
        '## 记忆使用说明', '写流水：一行命令', '情绪与流水',
        '本段由插件注入。记忆存于 SQLite',
      ]) {
        eq(`③ 正常注入基线含「${kw}」`, typeof out === 'string' && out.includes(kw))
      }
      eq('③ 正常注入无失败声明段 / 无 diag',
        !out.includes('记忆注入失败') && namesOf(st).length === 0, namesOf(st).join(','))
      eq('③ finishInjection 记下注入字节数',
        typeof api.lastInjectionBytes === 'number' && api.lastInjectionBytes > 0,
        String(api.lastInjectionBytes))
    }

    // ③ state 读取抛错 → 最小声明段 + diag('inject-FAILED')
    {
      fs.writeFileSync(statePath, '{ bad json', 'utf8')
      const st = stateOf()
      const api = buildInject(st)
      const out = api.injectText(assembleCtx)
      eq('③ 坏 state：diag(inject-FAILED) 且返回非空最小声明段',
        diagNamed(st, 'inject-FAILED').length === 1 &&
          typeof out === 'string' && out.trim() !== '' &&
          out.includes('## ⚠️ 记忆注入失败') && out.includes('本轮没有注入任何记忆结论') &&
          out.includes('state.json 损坏'),
        `diags=${namesOf(st).join(',')} out=${String(out).slice(0, 120)}`)
      eq('③ 坏 state：降级最小声明段含 usageLines 写流水指引（不失去操作指引）',
        typeof out === 'string' &&
          out.includes('写流水') && out.includes('log.ps1') &&
          out.includes('cwd 必须是**已登记**项目的目录') && out.includes('memory.db'),
        `out=${String(out).slice(0, 260)}`)
    }

    // ③ render 抛错：renderFromDb 内层 catch → inject-db-FAILED + 明确「记忆库读取失败」段
    {
      writeState(healthyState)
      const st = stateOf()
      const api = buildInject(st, {
        dbStore: { factsTextSync: () => { throw new Error('A07 模拟渲染失败') } },
      })
      const out = api.injectText(assembleCtx)
      eq('③ render 抛错：inject-db-FAILED + 明确「记忆库读取失败」段（不静默）',
        namesOf(st).includes('inject-db-FAILED') &&
          typeof out === 'string' && out.includes('## ⚠️ 记忆库读取失败') &&
          out.includes('本轮没有注入记忆') && out.includes('A07 模拟渲染失败'),
        `diags=${namesOf(st).join(',')}`)
    }

    // ③ 注入回调外层异常（getDbStore 抛错）→ inject-FAILED + 最小声明段
    {
      writeState(healthyState)
      const st = stateOf()
      const api = buildInject(st, { getDbStore: () => { throw new Error('A07 模拟 store 故障') } })
      const out = api.injectText(assembleCtx)
      eq('③ 外层异常：inject-FAILED + 非空最小声明段',
        diagNamed(st, 'inject-FAILED').length === 1 &&
          typeof out === 'string' && out.includes('## ⚠️ 记忆注入失败') &&
          out.includes('本轮没有注入任何记忆结论') && out.includes('A07 模拟 store 故障'),
        `diags=${namesOf(st).join(',')} out=${String(out).slice(0, 120)}`)
    }

    // ③ db 不可用：SQLite / memory.db 文案、不含 .md 时代误导、不抛
    {
      writeState(healthyState)
      const st = stateOf()
      const api = buildInject(st, { dbStoreExists: () => false, dbStore: undefined })
      let out = null
      let threw = null
      try { out = api.injectText(assembleCtx) } catch (e) { threw = e }
      const noMdEra = !out?.includes('.md') &&
        !out?.includes('只能用回复正文里的标记') &&
        !out?.includes('write / read / grep / edit') &&
        !out?.includes(`记忆根目录：${TMP}`)
      eq('③ db 不可用：不抛错且写明 SQLite / memory.db 不可用',
        threw === null && typeof out === 'string' &&
          out.includes('记忆库不可用') && out.includes('SQLite') && out.includes('memory.db') &&
          out.includes('本轮没有注入任何记忆结论'),
        `threw=${threw?.message ?? threw}`)
      eq('③ db 不可用：无 .md 时代误导文案', noMdEra, String(out).slice(0, 240))
    }

    // ================================================================
    // ④ 情绪分支（真实 user/message 监听器）
    // ================================================================
    function buildEmotion(st, opts = {}) {
      const dbStoreExists = opts.dbStoreExists ?? (() => true)
      const emotionCalls = []
      const archiveCalls = []
      const storeCalls = []
      const dbStore = opts.dbStore ?? {
        appendArchive: (p) => { archiveCalls.push(p); return { written: true } },
        recordEmotion: (p) => {
          emotionCalls.push(p)
          return { written: true }
        },
      }
      const store = {
        root: TMP,
        paths: { state: statePath, policy: policyPath },
        readStateSync: () => coreApi.readStateSync(store),
        resolveProjectKey: (cwd, state) => coreApi.resolveProjectKey(cwd, state),
        stripPolicyPhrases: (t) => t,
        recordEmotion: (p) => {
          storeCalls.push(p)
          throw new Error('A07: store 上不该有 recordEmotion 调用')
        },
      }
      // B19：user handler 现在从 currentTurn 取本轮 turn（事件自带 turn 时仍回退到它）。
      const currentTurn = new Map([['sess-a07', 4]])
      const handler = new Function(
        'diag', 'logger', 'dbStoreExists', 'dbStore', 'store',
        'readStateSync', 'noteMigrateWindowWrite', 'analyzeEmotion', 'STRONG_THRESHOLD',
        'attachmentArchivePlaceholder', 'currentTurn',
        `return async (session, event) => ${emotionBody}`,
      )(
        makeDiag(st), logger, dbStoreExists, dbStore, store,
        store.readStateSync,
        (kind, payload) => st.windowNotes.push([kind, payload]),
        () => ({ hits: [{ cls: '爱意', evidence: '喜欢', score: 0.9 }], weak: false, ironic: false }),
        0.7,
        attachmentArchivePlaceholder,
        currentTurn,
      )
      return { handler, emotionCalls, archiveCalls, storeCalls }
    }
    const userEvent = (text) => ({
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }], turn: 4, step: 1 },
    })

    // db 不可用：不调 store.recordEmotion、不抛、有 diag
    {
      writeState(healthyState)
      const st = stateOf()
      const env = buildEmotion(st, { dbStoreExists: () => false })
      let threw = null
      try { await env.handler(assistantSession, userEvent('大肥鱼我喜欢你')) } catch (e) { threw = e }
      eq('④ db 不可用：不抛错、不调用 store.recordEmotion、有 emotion-write-skipped diag',
        threw === null && env.storeCalls.length === 0 && env.emotionCalls.length === 0 &&
          diagNamed(st, 'emotion-write-skipped').some((d) => d.reason === 'db-unavailable'),
        `threw=${threw?.message ?? threw} storeCalls=${env.storeCalls.length} diags=${namesOf(st).join(',')}`)
    }

    // db 可用：仍调 dbStore.recordEmotion，保留迁移窗口 note 与诊断
    {
      writeState(healthyState)
      const st = stateOf()
      const env = buildEmotion(st, { dbStoreExists: () => true })
      await env.handler(assistantSession, userEvent('大肥鱼我喜欢你'))
      eq('④ db 可用：调用 dbStore.recordEmotion + emotion-recorded + 迁移窗口 note',
        env.emotionCalls.length === 1 && env.storeCalls.length === 0 &&
          namesOf(st).includes('emotion-recorded') &&
          st.windowNotes.some(([k]) => k === 'emotion'),
        `calls=${env.emotionCalls.length} diags=${namesOf(st).join(',')} notes=${JSON.stringify(st.windowNotes.map(([k]) => k))}`)
    }

    //  Bonus：user/message 在坏 state 下仍归档（scope=null）
    {
      fs.writeFileSync(statePath, '{ bad json', 'utf8')
      const st = stateOf()
      const env = buildEmotion(st, { dbStoreExists: () => true })
      await env.handler(assistantSession, userEvent('坏 state 下的用户原文'))
      eq(' bonus 坏 state：user 原文仍归档到 scope=null 且 diag(user-state-FAILED)',
        env.archiveCalls.length === 1 && env.archiveCalls[0].scope === null &&
          namesOf(st).includes('user-state-FAILED'),
        `archives=${JSON.stringify(env.archiveCalls)} diags=${namesOf(st).join(',')}`)
    }
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true })
  }
  return results
}

// ============================================================ ① 真实源码行为
console.log('=== ① 真实源码行为级断言 ===\n')
const base = await runSuite(SRC)
for (const r of base) check(r.name, r.ok, r.detail)
console.log(`\n主套件：${base.length} 条，PASS=${base.filter((r) => r.ok).length} FAIL=${base.filter((r) => !r.ok).length}`)

// ============================================================ ② 变异自证
console.log('\n=== ② 变异自证（临时目录源码副本，finally 清理，0 .mutbak）===\n')
const MUTATIONS = [
  {
    id: 'M1',
    label: '恢复「去重键提前消耗」（删掉外层 catch 的回滚）',
    from: "handledMessageIds.delete(messageId)\n      diag('assistant-handler-FAILED'",
    to: "diag('assistant-handler-FAILED'",
  },
  {
    id: 'M2',
    label: '恢复原 M2（2026-12-27 形态）：注入 catch 退回 return \'\'（删 diag 与整个最小声明段，含 usageLines 指引）',
    from:
      "          diag('inject-FAILED', { message })\n" +
      '          logger.warn?.(`[dsh-memory] 注入失败：${message}`)\n' +
      '          return (\n' +
      '            `## ⚠️ 记忆注入失败\\n` +\n' +
      '            `${message}\\n` +\n' +
      '            `本轮没有注入任何记忆结论 —— 这不代表记忆丢了，是本次注入路径异常。\\n` +\n' +
      '            `请检查 DSH 日志里的 [inject-FAILED]。\\n\\n` +\n' +
      '            // R18-A07：损坏态也要留下 usageLines 的写流水指引，\n' +
      '            // 否则当轮模型完全不知道怎么把这一轮记进库（硬约束 15）。\n' +
      '            `## 写流水（降级指引，来自 usageLines）\\n` +\n' +
      '            `回复前执行 \\`& .\\\\.dsh-fatfishdream-memory\\\\log.ps1 "一句话结论"\\`；` +\n' +
      '            `cwd 必须是**已登记**项目的目录；` +\n' +
      '            `脚本不存在时才退回 POST $env:DSH_WEB_URL/api/dsh-memory/log（cwd / sessionId 必带）；` +\n' +
      '            `**绝不能** write / edit / pwsh 碰 memory.db。`\n' +
      '          )',
    to:
      '          logger.warn?.(`[dsh-memory] 注入失败：${message}`)\n' +
      "          return ''",
  },
  {
    id: 'M3',
    label: '恢复 .md 时代 store.recordEmotion 死分支',
    from: `        if (!dbStoreExists() || typeof dbStore?.recordEmotion !== 'function') {
          diag('emotion-write-skipped', {
            cls: hit.cls,
            reason: 'db-unavailable',
            note: '本插件只使用 SQLite（memory.db），库不可用时跳过情绪录入',
          })
          continue
        }`,
    to: `        if (dbStoreExists()) {
          // 变异：保留 db 分支，进入下面假 else
        } else {
          await store.recordEmotion({ kind: hit.cls, evidence: hit.evidence, text, confidence, score: hit.score })
          continue
        }`,
  },
  {
    id: 'M4',
    label: 'resolveProjectKey 不防 null cwd（退回裸 resolve(claimed.cwd)）',
    from: `    const claimedCwd = typeof claimed?.cwd === 'string' && claimed.cwd.trim() !== '' ? claimed.cwd : null
    const key =
      claimedCwd !== null && resolve(claimedCwd) !== resolve(cwd)`,
    to: `    const key =
      claimed !== undefined && claimed.cwd !== undefined && resolve(claimed.cwd) !== resolve(cwd)`,
  },
  {
    id: 'M5',
    label: 'assistant 的 state 异常不降级（改回穿透外层 catch）',
    from: `        diag('assistant-state-FAILED', {
          message: String(error?.message ?? error),
          note: 'state.json 读取/解析失败；归档到安全 scope=null，标记处理继续',
        })`,
    to: `        throw error`,
  },
  {
    id: 'M6',
    label: 'finishInjection db 不可用恢复 .md 时代文案',
    from: `      : [
          \`## ⚠️ 记忆库不可用\`,
          \`本插件只使用 SQLite（<root>/memory.db）。\`,
          \`本轮没有注入任何记忆结论 —— 这不代表记忆丢了，是数据库没打开。\`,
          \`请检查 <root> 下的 memory.db 是否存在、以及 DSH 日志里的 [db-FAILED]。\`,
        ]`,
    to: `      : [
          \`记忆根目录：\${store.root}\`,
          '',
          '写记忆：只能用回复正文里的标记，不要用 write / edit 写记忆目录。',
          '\`<!--mem-log topic=开发日志\` 正文 \`-->\` → 流水',
        ]`,
  },
  {
    id: 'M7',
    label: '只删注入降级段的 usageLines 写流水指引（R18-A07 变异；diag 与最小声明段保留）',
    from:
      "            `## 写流水（降级指引，来自 usageLines）\\n` +\n" +
      '            `回复前执行 \\`& .\\\\.dsh-fatfishdream-memory\\\\log.ps1 "一句话结论"\\`；` +\n' +
      '            `cwd 必须是**已登记**项目的目录；` +\n' +
      '            `脚本不存在时才退回 POST $env:DSH_WEB_URL/api/dsh-memory/log（cwd / sessionId 必带）；` +\n' +
      '            `**绝不能** write / edit / pwsh 碰 memory.db。`',
    to: "            ''",
  },
]

const MUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a07-mut-'))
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
  fs.rmSync(MUT_DIR, { recursive: true, force: true })
}

console.log(`\n=== 汇总：${pass} 通过 / ${fail} 失败 ===`)
if (bad.length) {
  console.log('\n失败明细：')
  for (const b of bad) console.log('  - ' + b)
}
process.exitCode = fail === 0 ? 0 : 1
