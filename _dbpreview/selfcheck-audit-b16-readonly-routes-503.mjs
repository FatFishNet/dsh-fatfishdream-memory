/**
 * B16 回归（行为级 + 变异自证）：库不可用时 7 个只读接口必须明确 503。
 *
 * ## 问题
 *
 * `/entries`、`/entry`、`/archive`、`/persona-check`、`/search`、`/stats-breakdown`
 * 在 dbStore 不可用时返回 200 `{ok:false}`，`/scope/list` 更返回 200 `{ok:true,scopes:[]}`。
 * 调用方只看 HTTP 状态或只看空列表，就会误判成「没有这段记忆」。
 *
 * ## 修法（本脚本守的契约）
 *
 *   · dbStore 不可用时上述 7 个只读接口统一返回 **503** + `{ok:false,error}`，
 *     error 以「记忆库不可用」开头（除 `/stats-breakdown` 外带上 dbStoreError 原因）；
 *   · `/scope/list` 不再伪装 `ok:true` / 空列表；
 *   · `/search` 的 topic 400 检查保持在 dbStoreExists() 之前（请求参数本身非法仍 400）；
 *   · dbStore 正常时各路由的状态码、响应形状与原有 400 校验保持不变。
 *
 * ## 怎么跑
 *
 * 父进程在系统临时目录复制 index.js 做变异，并把整套行为断言放进子进程；
 * 子进程退出后父进程才能干净删除临时目录（Windows 上 SQLite 句柄随进程释放）。
 * 每个变异 M1…M9 都必须让至少一条断言变红（并命中预期断言），否则失败。
 *
 * ## 安全边界
 *
 *   · 全程临时目录 / 临时库，不访问 `D:\dsh-fatfishdream-memory`、不碰真实 memory.db；
 *   · 进 apply 之前把 USERPROFILE / HOME 指到临时目录（apply 会写 memory-root.json）；
 *   · 改坏的是临时副本，生产 index.js 只读；脚本结束核对生产文件 sha256 未变；
 *   · 不创建 .mutbak，临时目录用完即删。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_SRC = path.join(REPO, 'dsh-fatfishdream-memory')
const PROD_INDEX = path.join(PLUGIN_SRC, 'index.js')
const SCRIPT = fileURLToPath(import.meta.url)
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')

const ROUTES = [
  '/api/dsh-memory/entries',
  '/api/dsh-memory/entry',
  '/api/dsh-memory/archive',
  '/api/dsh-memory/persona-check',
  '/api/dsh-memory/search',
  '/api/dsh-memory/scope/list',
  '/api/dsh-memory/stats-breakdown',
]

/** 公共文本：6 个带 dbStoreError 原因的只读路由里统一的 503 分支（各路由缩进相同） */
const BLOCK_503 = [
  '            if (!dbStoreExists()) {',
  '              return json(res, 503, {',
  '                ok: false,',
  "                error: dbStoreError ? `记忆库不可用：${dbStoreError}` : '记忆库不可用',",
  '              })',
  '            }',
].join('\n')

const BLOCK_503_NO_DETAIL = [
  '            if (!dbStoreExists()) {',
  '              return json(res, 503, {',
  '                ok: false,',
  "                error: '记忆库不可用',",
  '              })',
  '            }',
].join('\n')

const TOPIC_BLOCK = [
  "            if (url.searchParams.has('topic')) {",
  '              return json(res, 400, {',
  '                ok: false,',
  "                error: 'search 不支持 topic 过滤（结果里的 topic 字段仅用于展示）；请去掉 topic 参数',",
  '              })',
  '            }',
].join('\n')

const OLD_200 = (error) =>
  `            if (!dbStoreExists()) return json(res, 200, { ok: false, error: '${error}' })`

const SEARCH_Q_LINE = "            const q = (url.searchParams.get('q') || '').trim()"
const STATS_503 = "            if (!dbStoreExists()) return json(res, 503, { ok: false, error: '记忆库不可用' })"
const STATS_200 = "            if (!dbStoreExists()) return json(res, 200, { ok: false, error: '记忆库不可用' })"

// 变异 M1–M3 需要把路由头部的 URL 解析行原样留在 from/to 里；抽成常量，
// 避免 `http://` 出现在以 `to:` 开头的行上（verify-mutation-no-drive-path 的盘符判据会把它误读成 `p:/`）。
const URL_LOCAL_LINE = "            const url = new URL(req.url, 'http://localhost')"
const ENTRIES_HEAD = `${URL_LOCAL_LINE}\n            const q = url.searchParams`
const ENTRY_HEAD = `${URL_LOCAL_LINE}\n            const table = url.searchParams.get('table')\n            const rawId = url.searchParams.get('id')`
const ARCHIVE_HEAD = `${URL_LOCAL_LINE}\n            const scope = url.searchParams.get('scope') || undefined\n            const role = url.searchParams.get('role') || undefined`

const MUTATIONS = [
  {
    id: 'M1',
    label: '/entries 退回 200 ok:false',
    from: `${BLOCK_503}\n${ENTRIES_HEAD}`,
    to: `${OLD_200('记忆库不可用，无条目接口')}\n${ENTRIES_HEAD}`,
    expectRed: /D1 \/entries 库不可用 → 503/,
  },
  {
    id: 'M2',
    label: '/entry 退回 200 ok:false',
    from: `${BLOCK_503}\n${ENTRY_HEAD}`,
    to: `${OLD_200('记忆库不可用')}\n${ENTRY_HEAD}`,
    expectRed: /D2 \/entry 库不可用 → 503/,
  },
  {
    id: 'M3',
    label: '/archive 退回 200 ok:false',
    from: `${BLOCK_503}\n${ARCHIVE_HEAD}`,
    to: `${OLD_200('记忆库不可用')}\n${ARCHIVE_HEAD}`,
    expectRed: /D3 \/archive 库不可用 → 503/,
  },
  {
    id: 'M4',
    label: '/persona-check 退回 200 ok:false',
    from: `${BLOCK_503}\n            const issues = dbStore.scanPersona()`,
    to: `${OLD_200('记忆库不可用')}\n            const issues = dbStore.scanPersona()`,
    expectRed: /D4 \/persona-check 库不可用 → 503/,
  },
  {
    id: 'M5',
    label: '/search 退回 200 ok:false',
    from: `${BLOCK_503}\n${SEARCH_Q_LINE}`,
    to: `${OLD_200('记忆库不可用')}\n${SEARCH_Q_LINE}`,
    expectRed: /D6 \/search 库不可用 → 503/,
  },
  {
    id: 'M6',
    label: '/scope/list 退回 200 ok:true scopes:[]',
    from: `${BLOCK_503}\n            json(res, 200, { ok: true, scopes: dbStore.listScopesWithData() })`,
    to: `            if (!dbStoreExists()) return json(res, 200, { ok: true, scopes: [] })\n            json(res, 200, { ok: true, scopes: dbStore.listScopesWithData() })`,
    expectRed: /D5 \/scope\/list 库不可用 → 503/,
  },
  {
    id: 'M7',
    label: '/search 的 dbStoreExists 抢到 topic 400 之前（旧顺序）',
    from: `${TOPIC_BLOCK}\n${BLOCK_503}`,
    to: `${BLOCK_503}\n${TOPIC_BLOCK}`,
    expectRed: /D7 \/search 库不可用 \+ topic=闲聊 → 400/,
  },
  {
    id: 'M8',
    label: '/search 503 丢掉 dbStoreError 原因',
    from: `${BLOCK_503}\n${SEARCH_Q_LINE}`,
    to: `${BLOCK_503_NO_DETAIL}\n${SEARCH_Q_LINE}`,
    expectRed: /D6 \/search 库不可用 → error 带 dbStoreError 原因/,
  },
  {
    id: 'M9',
    label: '/stats-breakdown 退回 200 ok:false（R07）',
    from: STATS_503,
    to: STATS_200,
    expectRed: /D10 \/stats-breakdown 库不可用 → 503/,
  },
]

if (process.env.B16_CHILD === '1') {
  await runChild()
} else {
  runParent()
}

// ============================================================
// 子进程：加载真实源码（生产文件或临时变异副本），跑行为断言
// ============================================================
async function runChild() {
  let pass = 0
  let fail = 0
  const bad = []
  function check(name, ok, detail = '') {
    if (ok) pass++
    else {
      fail++
      bad.push(`${name}${detail ? ' — ' + detail : ''}`)
      console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
    }
  }

  const TMP = process.env.B16_TMP
  const pluginDir = process.env.B16_PLUGIN_DIR || PLUGIN_SRC
  if (!TMP) {
    console.log('  ❌ B16 子进程缺少 B16_TMP')
    process.exit(1)
  }
  fs.mkdirSync(TMP, { recursive: true })
  process.env.USERPROFILE = path.join(TMP, 'home')
  process.env.HOME = process.env.USERPROFILE
  fs.mkdirSync(process.env.USERPROFILE, { recursive: true })

  const { apply } = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href)
  const { createDbStore } = await import(pathToFileURL(path.join(pluginDir, 'db-store.mjs')).href)

  function makeFakeContext() {
    const routes = []
    const noop = () => {}
    const ctx = {
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      on: () => noop,
      effect: (factory) => {
        try {
          const d = typeof factory === 'function' ? factory() : undefined
          if (typeof d === 'function') d()
        } catch { /* 注册期异常不影响断言 */ }
        return noop
      },
      get: () => undefined,
      inject: (names, cb) => {
        const injected = { effect: ctx.effect }
        if (names.includes('webServer')) {
          injected.webServer = {
            register: (route) => { routes.push(route); return noop },
            getOrigin: () => 'http://127.0.0.1:7859',
          }
        }
        if (names.includes('commands')) {
          injected.commands = { register: () => noop }
        }
        try {
          cb(injected)
        } catch { /* 让 apply 的其它部分继续 */ }
        return noop
      },
      systemPrompt: { context: () => noop },
      fiber: undefined,
    }
    return { ctx, routes }
  }

  function makeReq({ method = 'GET', headers = {}, urlPath = '/' } = {}) {
    const buf = Buffer.from('', 'utf8')
    return {
      method,
      url: urlPath,
      headers: {
        host: '127.0.0.1:7859',
        'x-dsh-memory-intent': '1',
        ...headers,
      },
      async *[Symbol.asyncIterator]() {
        yield buf
      },
    }
  }

  function makeRes() {
    const out = { status: null, headers: null, payload: null }
    return {
      out,
      res: {
        writeHead(status, headers) { out.status = status; out.headers = headers },
        end(text) {
          try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } }
        },
      },
    }
  }

  async function callRoute(route, reqOpts) {
    const { out, res } = makeRes()
    await route.handler(makeReq(reqOpts), res)
    return out
  }

  async function hit(routeMap, urlPath) {
    const base = urlPath.split('?')[0]
    const route = routeMap.get(base)
    if (!route) return { status: null, payload: { error: `未捕获路由 ${base}` } }
    return callRoute(route, { method: 'GET', urlPath })
  }

  // ---------- 正常 dbStore：各路由原行为保持不变 ----------
  const S = 'ScopeB16'
  const TERM = '话题检索'
  const NORMAL_ROOT = path.join(TMP, 'normal-root')
  fs.mkdirSync(NORMAL_ROOT, { recursive: true })
  let logId = null
  {
    const seed = createDbStore(path.join(NORMAL_ROOT, 'memory.db'), {}, () => {})
    try {
      const r = seed.appendLog(S, `B16 ${TERM} 正常路径种子流水`, {
        topic: '闲聊',
        summary: 'B16 种子',
        keywords: TERM,
      })
      logId = r.id
      seed.appendProjectNote(S, '我觉得 B16 规则种子', 'pref')
      seed.appendArchive({
        scope: S,
        role: 'user',
        text: 'B16 archive 原文种子',
        sessionId: 'b16',
        turn: 1,
        step: 1,
      })
    } finally {
      seed.close()
    }
  }
  const normal = makeFakeContext()
  apply(normal.ctx, { root: NORMAL_ROOT })
  const normalRoutes = new Map(normal.routes.map((r) => [r.path, r]))
  for (const p of ROUTES) check(`N0 正常库捕获到真实路由 ${p}`, normalRoutes.has(p))

  const qs = `scope=${encodeURIComponent(S)}`
  const entriesRes = await hit(normalRoutes, `/api/dsh-memory/entries?table=logs&${qs}&limit=50`)
  const entriesP = entriesRes.payload ?? {}
  check('N1 /entries 正常库 → 200', entriesRes.status === 200, `status=${entriesRes.status}`)
  check('N1 /entries 正常库 → ok:true/table/entries 形状保持',
    entriesP.ok === true && entriesP.table === 'logs' && Array.isArray(entriesP.entries),
    JSON.stringify(entriesP).slice(0, 200))
  check('N1 /entries 正常库 → 含种子流水',
    entriesP.entries?.some((e) => e?.id === logId))
  const entryScopeNames = (entriesP.scopes ?? []).map((x) =>
    typeof x === 'string' ? x : x?.scope,
  )
  check('N1 /entries 正常库 → total/scopes 形状保持',
    typeof entriesP.total === 'number' && entriesP.total >= 1 &&
      Array.isArray(entriesP.scopes) && entryScopeNames.includes(S),
    JSON.stringify({ total: entriesP.total, scopes: entriesP.scopes }))

  const entryRes = await hit(normalRoutes, `/api/dsh-memory/entry?table=logs&id=${logId}`)
  const entryP = entryRes.payload ?? {}
  check('N2 /entry 正常库 → 200 ok:true 且取回同一条',
    entryRes.status === 200 && entryP.ok === true && entryP.table === 'logs' &&
      entryP.entry?.id === logId && String(entryP.entry?.text ?? '').includes(TERM),
    JSON.stringify(entryP).slice(0, 200))

  const archiveRes = await hit(normalRoutes, `/api/dsh-memory/archive?${qs}`)
  const archiveP = archiveRes.payload ?? {}
  check('N3 /archive 正常库 → 200 ok:true rows/total 形状保持',
    archiveRes.status === 200 && archiveP.ok === true &&
      Array.isArray(archiveP.rows) && archiveP.rows.length >= 1 &&
      typeof archiveP.total === 'number' && archiveP.scope === S,
    JSON.stringify(archiveP).slice(0, 200))
  check('N3 /archive 正常库 → rows 含种子原文',
    archiveP.rows?.some((r) => String(r?.text ?? '').includes('B16 archive')))

  const scopeRes = await hit(normalRoutes, '/api/dsh-memory/scope/list')
  const scopeP = scopeRes.payload ?? {}
  const scopeNames = (scopeP.scopes ?? []).map((x) => (typeof x === 'string' ? x : x?.scope))
  check('N4 /scope/list 正常库 → 200 ok:true 且含种子 scope',
    scopeRes.status === 200 && scopeP.ok === true &&
      Array.isArray(scopeP.scopes) && scopeNames.includes(S),
    JSON.stringify(scopeP).slice(0, 200))

  const personaRes = await hit(normalRoutes, '/api/dsh-memory/persona-check')
  const personaP = personaRes.payload ?? {}
  check('N5 /persona-check 正常库 → 200 ok:true issues/count/forbidden 形状保持',
    personaRes.status === 200 && personaP.ok === true &&
      Array.isArray(personaP.issues) && personaP.count === personaP.issues.length &&
      Array.isArray(personaP.forbidden),
    JSON.stringify(personaP).slice(0, 200))
  check('N5 /persona-check 正常库 → 能扫到含「我」的种子规则',
    personaP.issues?.some((it) => it?.table === 'rules' && String(it?.text ?? '').includes('我觉得')))

  const searchQs = `q=${encodeURIComponent(TERM)}&${qs}`
  const searchRes = await hit(normalRoutes, `/api/dsh-memory/search?${searchQs}`)
  const searchP = searchRes.payload ?? {}
  check('N6 /search 正常库 → 200 ok:true hits 形状保持',
    searchRes.status === 200 && searchP.ok === true && Array.isArray(searchP.hits) &&
      searchP.query === TERM && searchP.scopedTo === S,
    JSON.stringify(searchP).slice(0, 200))
  check('N6 /search 正常库 → 命中种子流水',
    searchP.hits?.some((h) => h?.id === logId))

  const sumRes = await hit(normalRoutes, `/api/dsh-memory/search?${searchQs}&summary=1`)
  const sumP = sumRes.payload ?? {}
  check('N6b /search summary=1 正常形态仍 200',
    sumRes.status === 200 && sumP.ok === true && sumP.summary === true &&
      Array.isArray(sumP.hits) && sumP.hits.length >= 1 && typeof sumP.hits[0]?.excerpt === 'string',
    JSON.stringify(sumP).slice(0, 200))

  const normalTopic = await hit(normalRoutes, `/api/dsh-memory/search?${searchQs}&topic=${encodeURIComponent('闲聊')}`)
  check('N7 /search 正常库 + topic → 400 且仍是 topic 文案',
    normalTopic.status === 400 && /search 不支持 topic 过滤/.test(String(normalTopic.payload?.error ?? '')),
    `status=${normalTopic.status} error=${normalTopic.payload?.error}`)

  const normalNoQ = await hit(normalRoutes, `/api/dsh-memory/search?${qs}`)
  check('N8 /search 正常库缺 q → 400 需要 q 参数',
    normalNoQ.status === 400 && String(normalNoQ.payload?.error ?? '').includes('需要 q 参数'),
    `status=${normalNoQ.status} error=${normalNoQ.payload?.error}`)

  const normalNoTable = await hit(normalRoutes, '/api/dsh-memory/entries')
  check('N9 /entries 正常库缺 table → 400',
    normalNoTable.status === 400 && String(normalNoTable.payload?.error ?? '').includes('需要 table 参数'),
    `status=${normalNoTable.status} error=${normalNoTable.payload?.error}`)

  const normalEntryNoTable = await hit(normalRoutes, '/api/dsh-memory/entry?id=1')
  check('N10 /entry 正常库缺 table → 400',
    normalEntryNoTable.status === 400 &&
      String(normalEntryNoTable.payload?.error ?? '').includes('需要 table 参数'),
    `status=${normalEntryNoTable.status} error=${normalEntryNoTable.payload?.error}`)

  const normalBadRole = await hit(normalRoutes, '/api/dsh-memory/archive?role=x')
  check('N11 /archive 正常库非法 role → 400',
    normalBadRole.status === 400 && String(normalBadRole.payload?.error ?? '').includes('role 只能是'),
    `status=${normalBadRole.status} error=${normalBadRole.payload?.error}`)

  const statsNormal = await hit(normalRoutes, '/api/dsh-memory/stats-breakdown')
  const statsNP = statsNormal.payload ?? {}
  check('N12 /stats-breakdown 正常库 → 200 ok:true total 形状保持',
    statsNormal.status === 200 && statsNP.ok === true && typeof statsNP.total === 'number',
    JSON.stringify(statsNP).slice(0, 200))

  // ---------- dbStore 不可用：7 个路由统一 503 + {ok:false,error} ----------
  const DOWN_ROOT = path.join(TMP, 'down-root')
  fs.mkdirSync(DOWN_ROOT, { recursive: true })
  fs.mkdirSync(path.join(DOWN_ROOT, 'memory.db')) // 让 SQLite 打不开 → dbStore 保持 undefined
  const down = makeFakeContext()
  apply(down.ctx, { root: DOWN_ROOT })
  const downRoutes = new Map(down.routes.map((r) => [r.path, r]))
  for (const p of ROUTES) check(`D0 库不可用场景捕获到真实路由 ${p}`, downRoutes.has(p))

  async function checkDown(id, label, urlPath, opts = {}) {
    const r = await hit(downRoutes, urlPath)
    const p = r.payload ?? {}
    const err = String(p.error ?? '')
    check(`${id} ${label} 库不可用 → 503`,
      r.status === 503,
      `status=${r.status} body=${JSON.stringify(p).slice(0, 200)}`)
    check(`${id} ${label} 库不可用 → ok:false 且有可读 error`,
      p.ok === false && err.includes('记忆库不可用'),
      JSON.stringify(p).slice(0, 200))
    check(`${id} ${label} 库不可用 → error 带 dbStoreError 原因`,
      err.length > '记忆库不可用'.length && err.includes('：'),
      `error=${err}`)
    if (opts.noScopes) {
      check(`${id} ${label} 库不可用 → 不伪装 ok:true / 不返回 scopes:[]`,
        p.ok !== true && !Object.prototype.hasOwnProperty.call(p, 'scopes'),
        JSON.stringify(p).slice(0, 200))
    }
  }

  await checkDown('D1', '/entries', `/api/dsh-memory/entries?table=logs&${qs}`)
  await checkDown('D2', '/entry', `/api/dsh-memory/entry?table=logs&id=1`)
  await checkDown('D3', '/archive', `/api/dsh-memory/archive?${qs}`)
  await checkDown('D4', '/persona-check', '/api/dsh-memory/persona-check')
  await checkDown('D5', '/scope/list', '/api/dsh-memory/scope/list', { noScopes: true })
  await checkDown('D6', '/search', `/api/dsh-memory/search?${searchQs}`)

  // /stats-breakdown 的 503 分支不带 dbStoreError 原因，单独按 R07 口径断言
  const statsDown = await hit(downRoutes, '/api/dsh-memory/stats-breakdown')
  const statsP = statsDown.payload ?? {}
  check('D10 /stats-breakdown 库不可用 → 503',
    statsDown.status === 503,
    `status=${statsDown.status} body=${JSON.stringify(statsP).slice(0, 200)}`)
  check('D10 /stats-breakdown 库不可用 → ok:false 且有可读 error',
    statsP.ok === false && String(statsP.error ?? '') === '记忆库不可用',
    JSON.stringify(statsP).slice(0, 200))

  // /search 的 topic 400 检查必须在最前（库不可用时仍先 400，且不返回 hits）
  const downTopic = await hit(
    downRoutes,
    `/api/dsh-memory/search?${searchQs}&topic=${encodeURIComponent('闲聊')}`,
  )
  check('D7 /search 库不可用 + topic=闲聊 → 400',
    downTopic.status === 400,
    `status=${downTopic.status} body=${JSON.stringify(downTopic.payload).slice(0, 200)}`)
  check('D7 /search 库不可用 + topic → 文案是 topic 不支持、不是「记忆库不可用」且无 hits',
    /search 不支持 topic 过滤/.test(String(downTopic.payload?.error ?? '')) &&
      !String(downTopic.payload?.error ?? '').includes('记忆库不可用') &&
      downTopic.payload?.hits === undefined,
    `error=${downTopic.payload?.error}`)

  const downTopicEmpty = await hit(downRoutes, `/api/dsh-memory/search?${searchQs}&topic=`)
  check('D8 /search 库不可用 + topic= → 400',
    downTopicEmpty.status === 400 &&
      /search 不支持 topic 过滤/.test(String(downTopicEmpty.payload?.error ?? '')),
    `status=${downTopicEmpty.status} error=${downTopicEmpty.payload?.error}`)

  const downEarly = await hit(
    downRoutes,
    `/api/dsh-memory/search?${qs}&topic=${encodeURIComponent('闲聊')}`,
  )
  check('D9 /search 库不可用 + 缺 q 带 topic → 400 且是 topic 文案',
    downEarly.status === 400 &&
      /search 不支持 topic 过滤/.test(String(downEarly.payload?.error ?? '')) &&
      !String(downEarly.payload?.error ?? '').includes('需要 q 参数'),
    `status=${downEarly.status} error=${downEarly.payload?.error}`)

  console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
  if (bad.length) {
    console.log('失败项：')
    for (const b of bad) console.log('  - ' + b)
  }
  process.exit(fail === 0 ? 0 : 1)
}

// ============================================================
// 父进程：跑基线、逐条变异（临时副本）、清理并汇总
// ============================================================
function runParent() {
  let pass = 0
  let fail = 0
  const bad = []
  function check(name, ok, detail = '') {
    if (ok) pass++
    else {
      fail++
      bad.push(`${name}${detail ? ' — ' + detail : ''}`)
      console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
    }
  }

  const prodHash = sha256(fs.readFileSync(PROD_INDEX, 'utf8'))
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-audit-b16-'))
  let basePass = 0
  let baseFail = -1
  let mutOk = 0

  try {
    // 基线：不改源码时整套行为断言必须全绿
    const baseDir = path.join(TMP, 'baseline')
    fs.mkdirSync(baseDir, { recursive: true })
    const baseRun = runCaptured([SCRIPT], {
      cwd: REPO,
      timeout: 60000,
      env: {
        ...process.env,
        B16_CHILD: '1',
        B16_PLUGIN_DIR: PLUGIN_SRC,
        B16_TMP: baseDir,
      },
    })
    const baseOut = `${baseRun.stdout ?? ''}${baseRun.stderr ?? ''}`
    const sm = baseOut.match(/(\d+) 通过 \/ (\d+) 失败/)
    basePass = sm ? Number(sm[1]) : 0
    baseFail = sm ? Number(sm[2]) : -1
    check('基线：未变异时回归 exit=0', baseRun.status === 0, `status=${baseRun.status}`)
    check('基线：汇总行存在且失败数为 0', sm !== null && baseFail === 0,
      sm ? sm[0] : baseOut.slice(-400))
    check('基线：通过断言数 > 0', basePass > 0, `通过 ${basePass}`)
    if (baseRun.status !== 0) console.log(baseOut)

    // 变异：在临时副本上注入，子进程必须因断言变红而非 0 退出
    for (const m of MUTATIONS) {
      const original = fs.readFileSync(PROD_INDEX, 'utf8')
      const n = original.split(m.from).length - 1
      check(`${m.id} 锚点唯一（${m.label}）`, n === 1, `匹配 ${n} 处`)
      if (n !== 1) continue
      const mutated = original.replace(m.from, m.to)
      check(`${m.id} 注入确实改变了源码`, mutated !== original)
      if (mutated === original) continue

      const dir = path.join(TMP, m.id)
      const pluginDir = path.join(dir, 'plugin')
      const runtime = path.join(dir, 'runtime')
      fs.mkdirSync(dir, { recursive: true })
      fs.cpSync(PLUGIN_SRC, pluginDir, { recursive: true })
      fs.writeFileSync(path.join(pluginDir, 'index.js'), mutated, 'utf8')
      fs.mkdirSync(runtime, { recursive: true })

      const run = runCaptured([SCRIPT], {
        cwd: REPO,
        timeout: 60000,
        env: {
          ...process.env,
          B16_CHILD: '1',
          B16_PLUGIN_DIR: pluginDir,
          B16_TMP: runtime,
        },
      })
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`
      const reds = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('❌'))
      check(`${m.id} 子进程真的跑起来了`, run.status !== null,
        run.error ? String(run.error) : 'status=null')
      check(`${m.id} 变异使回归变红（exit≠0）`, run.status !== 0, `status=${run.status}`)
      check(`${m.id} 至少一条断言变红`, reds.length > 0, `红 ${reds.length} 条`)
      const hitExpected = reds.some((l) => m.expectRed.test(l))
      check(`${m.id} 命中预期断言 ${m.expectRed}`, hitExpected,
        reds.length ? `变红：${reds.slice(0, 3).join(' | ')}` : '（无红项）')
      if (reds.length) {
        console.log(`      ↳ ${m.id} 红 ${reds.length} 条：${reds.slice(0, 4).join(' / ')}${reds.length > 4 ? ' …' : ''}`)
      }
      if (run.status !== 0 && reds.length > 0 && hitExpected) mutOk++
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 最终统一清理 */ }
    }
  } finally {
    const unchanged = sha256(fs.readFileSync(PROD_INDEX, 'utf8')) === prodHash
    check('生产 index.js 全程未被改动（sha256 一致）', unchanged, prodHash)
    let cleaned = false
    try {
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      cleaned = !fs.existsSync(TMP)
    } catch {
      cleaned = false
    }
    check('临时目录已清理（无副本 / .mutbak 残留）', cleaned, TMP)
  }

  console.log('\n────────────────')
  console.log(
    `${pass} 通过 / ${fail} 失败（基线断言 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutOk}/${MUTATIONS.length} 均变红）`,
  )
  console.log(`生产 index.js sha256=${prodHash.slice(0, 16)}`)
  if (bad.length) {
    console.log('失败项：')
    for (const b of bad) console.log('  - ' + b)
  }
  process.exit(fail === 0 && baseFail === 0 ? 0 : 1)
}
