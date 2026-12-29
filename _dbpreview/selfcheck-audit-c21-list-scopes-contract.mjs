/**
 * C21 回归（行为级 + 变异自证）：`listScopes` 与 `/entries` 的 scopes 契约。
 *
 * ## 问题
 *
 * `db-store.mjs` 的 `listScopes(table)` 用 `table === 'logs' ? 'logs' : 'rules'`，
 * 对任何非 logs 表都静默查 rules；`/entries?table=profile|emotion` 因此返回
 * 规则表的 scope 列表（这两张表根本没有 scope 列）。未知表名也不报错，
 * 静默返回 rules 的口径。
 *
 * ## 修法（本脚本守的契约）
 *
 *   · `listScopes`：rules / logs 维持 `SELECT scope, COUNT(*) n ... status='active'`
 *     的原查询与返回形状 `[{scope, n}]`（按 scope 排序）；
 *     profile / emotion / archive 返回 `[]`（无 active-scope 口径）；
 *     未知表抛明确错误 `未知的表：<table>`，绝不静默回落 rules。
 *   · `/entries`：仅 rules / logs 调 `listScopes(table)`；其余合法表给
 *     `scopes: []`（保持响应形状，客户端 `payload.scopes ?? []` 兼容）；
 *     非法 table 仍 400。
 *
 * ## 怎么测
 *
 * 父进程在系统临时目录跑子进程（真实 `createDbStore` + 临时库 + 真实 `apply()`
 * 捕获的 `/entries` handler）；先设 USERPROFILE/HOME 到临时目录，绝不碰真实
 * memory.db 或记忆根。随后逐条变异**临时副本源码**（db-store.mjs / index.js），
 * 用同一套断言重跑，每个变异必须至少让 1 条断言变红；绝不改生产源码做变异。
 *
 * 注：路由守卫 `['rules','logs'].includes(table)` 与 store 白名单是纵深防御 ——
 * 单独撤路由守卫在 store 修好时不会变红，所以 M2 同时撤掉两处防线。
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
const SCRIPT = fileURLToPath(import.meta.url)
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')

const STORE_OLD_FALLBACK =
  '    if (table === \'profile\' || table === \'emotion\' || table === \'archive\') return []\n' +
  '    if (table !== \'rules\' && table !== \'logs\') throw new Error(`未知的表：${table}`)\n' +
  '    const d = open()\n' +
  '    return d\n' +
  "      .prepare(`SELECT scope, COUNT(*) n FROM ${table} WHERE status='active' GROUP BY scope`)"

const MUTATIONS = [
  {
    id: 'M1',
    desc: 'store 恢复 table === \'logs\' ? \'logs\' : \'rules\' 静默回落',
    expectRed: /S1 listScopes\('profile'\)/,
    edits: [
      {
        file: 'db-store.mjs',
        from: STORE_OLD_FALLBACK,
        to:
          '    const d = open()\n' +
          '    // mutation: old silent fallback restored\n' +
          "    const t = table === 'logs' ? 'logs' : 'rules'\n" +
          '    return d\n' +
          "      .prepare(`SELECT scope, COUNT(*) n FROM ${t} WHERE status='active' GROUP BY scope`)",
      },
    ],
  },
  {
    id: 'M2',
    desc: '去掉路由与 store 的 scopes 表限制（两处防线同时撤掉）',
    expectRed: /R1 \/entries\?table=profile/,
    edits: [
      {
        file: 'index.js',
        from: "            const scopes = ['rules', 'logs'].includes(table) ? dbStore.listScopes(table) : []",
        to: '            const scopes = dbStore.listScopes(table) // mutation: route guard removed',
      },
      {
        file: 'db-store.mjs',
        from: STORE_OLD_FALLBACK,
        to:
          '    const d = open()\n' +
          '    // mutation: old silent fallback restored\n' +
          "    const t = table === 'logs' ? 'logs' : 'rules'\n" +
          '    return d\n' +
          "      .prepare(`SELECT scope, COUNT(*) n FROM ${t} WHERE status='active' GROUP BY scope`)",
      },
    ],
  },
  {
    id: 'M3',
    desc: '去掉 store 对 profile/emotion/archive 返回 [] 的短路',
    expectRed: /S1 listScopes\('profile'\)/,
    edits: [
      {
        file: 'db-store.mjs',
        from: "    if (table === 'profile' || table === 'emotion' || table === 'archive') return []\n",
        to: '    // mutation: no-scope short-circuit removed\n',
      },
    ],
  },
  {
    id: 'M4',
    desc: '去掉未知表校验（不再抛「未知的表」）',
    expectRed: /U1 listScopes\('sqlite_master'\)/,
    edits: [
      {
        file: 'db-store.mjs',
        from: "    if (table !== 'rules' && table !== 'logs') throw new Error(`未知的表：${table}`)\n",
        to: '    // mutation: unknown-table guard removed\n',
      },
    ],
  },
  {
    id: 'M5',
    desc: '未知表静默回落 rules（旧隐患）',
    expectRed: /U1 listScopes\('sqlite_master'\)/,
    edits: [
      {
        file: 'db-store.mjs',
        from: "    if (table !== 'rules' && table !== 'logs') throw new Error(`未知的表：${table}`)\n",
        to: "    if (table !== 'rules' && table !== 'logs') table = 'rules' // mutation: silent fallback\n",
      },
    ],
  },
  {
    id: 'M6',
    desc: '去掉 /entries 路由的 table 白名单',
    expectRed: /R6 \/entries\?table=archive/,
    edits: [
      {
        file: 'index.js',
        from:
          "            if (!['profile', 'rules', 'emotion', 'logs'].includes(table)) {\n" +
          '              return json(res, 400, { ok: false, error: `未知的表：${table}` })\n' +
          '            }\n' +
          '            // cap：只让最近 N 条参与翻页（0 = 不限）。\n',
        to:
          '            // mutation: /entries table whitelist removed\n' +
          '            // cap：只让最近 N 条参与翻页（0 = 不限）。\n',
      },
    ],
  },
]

if (process.env.C21_CHILD === '1') {
  await runChild()
} else {
  runParent()
}

// ============================================================
// 子进程：真实 createDbStore + 临时库 + 真实 /entries 路由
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

  const TMP = process.env.C21_TMP
  const pluginDir = process.env.C21_PLUGIN_DIR || PLUGIN_SRC
  if (!TMP) {
    console.log('  ❌ C21 子进程缺少 C21_TMP')
    process.exit(1)
  }
  fs.mkdirSync(TMP, { recursive: true })
  // apply() 会写 ~/.dsh/memory-root.json —— 必须先隔离 HOME/USERPROFILE
  process.env.USERPROFILE = path.join(TMP, 'home')
  process.env.HOME = process.env.USERPROFILE
  fs.mkdirSync(process.env.USERPROFILE, { recursive: true })

  const { apply } = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href)
  const { createDbStore } = await import(pathToFileURL(path.join(pluginDir, 'db-store.mjs')).href)

  const ROOT = path.join(TMP, 'root')
  fs.mkdirSync(ROOT, { recursive: true })
  const DB = path.join(ROOT, 'memory.db')

  // ---------- 用真实 createDbStore 播种临时库 ----------
  const store = createDbStore(DB, {}, () => {})
  try {
    store.appendProjectNote('AlphaScope', 'C21 规则 A1', 'pref')
    store.appendProjectNote('AlphaScope', 'C21 规则 A2', 'pref')
    store.appendProjectNote('BetaScope', 'C21 规则 B1', 'pref')
    store.appendFact('C21 全局规则 G1')
    store.appendLog('BetaScope', 'C21 流水 B1', { topic: '技术讨论' })
    store.appendLog('BetaScope', 'C21 流水 B2', { topic: '技术讨论' })
    store.appendLog('GammaScope', 'C21 流水 G1', { topic: '闲聊' })
    store.createEntry({ table: 'profile', text: 'C21 用户画像条目' })
    store.recordEmotion({ kind: '高兴', evidence: 'C21', text: 'C21 情绪条目' })
    store.appendArchive({ scope: 'AlphaScope', role: 'user', text: 'C21 归档原文', sessionId: 'c21' })
  } finally {
    store.close()
  }

  const callScopes = (t) => {
    const s = createDbStore(DB, {}, () => {})
    try {
      return { ok: true, value: t === undefined ? s.listScopes() : s.listScopes(t) }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) }
    } finally {
      s.close()
    }
  }
  const shape = (arr) =>
    Array.isArray(arr)
      ? arr.map((x) => [String(x?.scope), Number(x?.n)]).sort((a, b) => a[0].localeCompare(b[0]))
      : null

  // ---------- S：listScopes 契约 ----------
  console.log('=== S. listScopes（真实 createDbStore + 临时库）===')
  for (const table of ['profile', 'emotion', 'archive']) {
    const r = callScopes(table)
    check(
      `S-${table} listScopes('${table}') → []`,
      r.ok && Array.isArray(r.value) && r.value.length === 0,
      r.ok ? JSON.stringify(r.value) : `抛错：${r.error}`,
    )
  }
  const rulesScopes = shape(callScopes('rules').value)
  check(
    "S1 listScopes('rules') → 正确 scope 计数",
    JSON.stringify(rulesScopes) ===
      JSON.stringify([['__global__', 1], ['AlphaScope', 2], ['BetaScope', 1]]),
    JSON.stringify(rulesScopes),
  )
  const logsScopes = shape(callScopes('logs').value)
  check(
    "S2 listScopes('logs') → 正确 scope 计数",
    JSON.stringify(logsScopes) ===
      JSON.stringify([['BetaScope', 2], ['GammaScope', 1]]),
    JSON.stringify(logsScopes),
  )
  check(
    'S3 listScopes() 默认仍查 rules',
    JSON.stringify(shape(callScopes().value)) === JSON.stringify(rulesScopes),
    JSON.stringify(shape(callScopes().value)),
  )
  // 明确断言标签（供变异自证 expectRed 使用）
  const profileScopes = callScopes('profile')
  check(
    "S1 listScopes('profile') → 空且不含 rules scopes",
    profileScopes.ok &&
      Array.isArray(profileScopes.value) &&
      profileScopes.value.length === 0 &&
      !profileScopes.value.some((x) => x?.scope === 'AlphaScope'),
    profileScopes.ok ? JSON.stringify(profileScopes.value) : `抛错：${profileScopes.error}`,
  )
  for (const unknown of ['sqlite_master', 'nope_table']) {
    const r = callScopes(unknown)
    check(
      `U1 listScopes('${unknown}') 抛明确「未知的表」错误（不静默回落 rules）`,
      !r.ok && r.error.includes(`未知的表：${unknown}`) && !r.error.includes('no such'),
      r.ok ? `未抛错，返回 ${JSON.stringify(r.value)}` : r.error,
    )
  }

  // ---------- R：真实 /entries 路由 ----------
  console.log('\n=== R. 真实 /entries 路由（apply 捕获 handler）===')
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
        if (names.includes('commands')) injected.commands = { register: () => noop }
        try { cb(injected) } catch { /* 让 apply 的其它部分继续 */ }
        return noop
      },
      systemPrompt: { context: () => noop },
      fiber: undefined,
    }
    return { ctx, routes }
  }
  function makeReq(urlPath) {
    return {
      method: 'GET',
      url: urlPath,
      headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1' },
      async *[Symbol.asyncIterator]() { yield Buffer.alloc(0) },
    }
  }
  async function hit(routeMap, urlPath) {
    const base = urlPath.split('?')[0]
    const route = routeMap.get(base)
    if (!route) return { status: null, payload: { error: `未捕获路由 ${base}` } }
    const out = { status: null, payload: null }
    const res = {
      writeHead(status) { out.status = status },
      end(text) {
        try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } }
      },
    }
    await route.handler(makeReq(urlPath), res)
    return out
  }

  const fake = makeFakeContext()
  apply(fake.ctx, { root: ROOT })
  const routes = new Map(fake.routes.map((r) => [r.path, r]))
  check('R0 捕获真实路由 /api/dsh-memory/entries', routes.has('/api/dsh-memory/entries'))

  const noRulesScopes = (p) => {
    const sc = p?.scopes
    return (sc === undefined || (Array.isArray(sc) && sc.length === 0)) &&
      !(sc ?? []).some?.((x) => ['AlphaScope', 'BetaScope', '__global__'].includes(x?.scope))
  }
  const pProfile = await hit(routes, '/api/dsh-memory/entries?table=profile&limit=50')
  check(
    'R1 /entries?table=profile → 200 且 scopes 不含 rules scopes',
    pProfile.status === 200 && pProfile.payload?.ok === true &&
      pProfile.payload?.table === 'profile' && noRulesScopes(pProfile.payload),
    `status=${pProfile.status} scopes=${JSON.stringify(pProfile.payload?.scopes)}`,
  )
  check(
    'R5 /entries?table=profile 条目与响应形状客户端兼容',
    Array.isArray(pProfile.payload?.entries) && pProfile.payload.entries.length >= 1 &&
      typeof pProfile.payload?.total === 'number',
    `total=${pProfile.payload?.total} entries=${pProfile.payload?.entries?.length}`,
  )

  const pEmotion = await hit(routes, '/api/dsh-memory/entries?table=emotion&limit=50')
  check(
    'R2 /entries?table=emotion → 200 且 scopes 不含 rules scopes',
    pEmotion.status === 200 && pEmotion.payload?.ok === true &&
      pEmotion.payload?.table === 'emotion' && noRulesScopes(pEmotion.payload),
    `status=${pEmotion.status} scopes=${JSON.stringify(pEmotion.payload?.scopes)}`,
  )

  const pRules = await hit(routes, '/api/dsh-memory/entries?table=rules&limit=50')
  check(
    'R3 /entries?table=rules → scopes 正确',
    pRules.status === 200 && JSON.stringify(shape(pRules.payload?.scopes)) ===
      JSON.stringify(rulesScopes),
    `status=${pRules.status} scopes=${JSON.stringify(pRules.payload?.scopes)}`,
  )
  const pLogs = await hit(routes, '/api/dsh-memory/entries?table=logs&limit=50')
  check(
    'R4 /entries?table=logs → scopes 正确',
    pLogs.status === 200 && JSON.stringify(shape(pLogs.payload?.scopes)) ===
      JSON.stringify(logsScopes),
    `status=${pLogs.status} scopes=${JSON.stringify(pLogs.payload?.scopes)}`,
  )

  for (const [tag, url] of [
    ['R6 /entries?table=archive', '/api/dsh-memory/entries?table=archive'],
    ['R7 /entries?table=nope_table', '/api/dsh-memory/entries?table=nope_table'],
    ['R8 /entries 缺 table', '/api/dsh-memory/entries'],
  ]) {
    const r = await hit(routes, url)
    check(`${tag} → 400`, r.status === 400 && r.payload?.ok === false,
      `status=${r.status} payload=${JSON.stringify(r.payload)}`)
  }

  // ---------- C：客户端消费面（不变）----------
  const clientSrc = fs.readFileSync(path.join(pluginDir, 'client.js'), 'utf8')
  check('C1 client.js 仍从 entries 响应读 scopes', /setScopes\(payload\.scopes \?\? \[\]\)/.test(clientSrc))
  const c03At = clientSrc.indexOf('profile / emotion 等页签完全不校验')
  const c03Block = c03At >= 0 ? clientSrc.slice(c03At, c03At + 1600) : ''
  check(
    'C2 client.js 只在 rules / log 页校验 scopes',
    c03Block.includes("if (tab === 'rules')") && c03Block.includes("if (tab === 'log')"),
  )

  console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
  if (bad.length) {
    console.log('失败项：')
    for (const b of bad) console.log('  - ' + b)
  }
  process.exit(fail === 0 ? 0 : 1)
}

// ============================================================
// 父进程：基线 + 逐项变异（临时副本）+ 清理 + 汇总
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

  const prodHashes = {
    'index.js': sha256(fs.readFileSync(path.join(PLUGIN_SRC, 'index.js'), 'utf8')),
    'db-store.mjs': sha256(fs.readFileSync(path.join(PLUGIN_SRC, 'db-store.mjs'), 'utf8')),
  }
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-audit-c21-'))
  let basePass = 0
  let baseFail = -1
  let mutOk = 0

  try {
    console.log('=== C21 基线（真实生产源码）===')
    const baseDir = path.join(TMP, 'baseline')
    fs.mkdirSync(baseDir, { recursive: true })
    const baseRun = runCaptured([SCRIPT], {
      cwd: REPO,
      timeout: 60000,
      env: {
        ...process.env,
        C21_CHILD: '1',
        C21_PLUGIN_DIR: PLUGIN_SRC,
        C21_TMP: baseDir,
      },
    })
    const baseOut = `${baseRun.stdout ?? ''}${baseRun.stderr ?? ''}`
    process.stdout.write(baseOut)
    const m = baseOut.match(/(\d+) 通过 \/ (\d+) 失败/)
    basePass = m ? Number(m[1]) : 0
    baseFail = m ? Number(m[2]) : -1
    check('基线：未变异时回归 exit=0', baseRun.status === 0, `status=${baseRun.status}`)
    check('基线：汇总行存在且失败数为 0', m !== null && baseFail === 0,
      m ? m[0] : baseOut.slice(-400))
    check('基线：通过断言数 > 0', basePass > 0, `通过 ${basePass}`)

    console.log('\n=== 变异自证（临时副本源码，每个变异至少让 1 条断言变红）===')
    for (const mut of MUTATIONS) {
      const dir = path.join(TMP, mut.id)
      const pluginDir = path.join(dir, 'plugin')
      const runtime = path.join(dir, 'runtime')
      fs.mkdirSync(pluginDir, { recursive: true })
      fs.mkdirSync(runtime, { recursive: true })
      // 复制整套插件目录到临时副本（生产源码只读）
      fs.cpSync(PLUGIN_SRC, pluginDir, { recursive: true })

      let buildOk = true
      for (const edit of mut.edits) {
        const file = path.join(pluginDir, edit.file)
        const src = fs.readFileSync(file, 'utf8')
        const hits = src.split(edit.from).length - 1
        if (hits !== 1) {
          buildOk = false
          check(`${mut.id} 锚点唯一（${edit.file}）`, false, `匹配 ${hits} 处`)
          break
        }
        fs.writeFileSync(file, src.replace(edit.from, edit.to), 'utf8')
      }
      if (!buildOk) continue

      const run = runCaptured([SCRIPT], {
        cwd: REPO,
        timeout: 60000,
        env: {
          ...process.env,
          C21_CHILD: '1',
          C21_PLUGIN_DIR: pluginDir,
          C21_TMP: runtime,
        },
      })
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`
      const reds = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('❌'))
      const hitExpected = reds.some((l) => mut.expectRed.test(l))
      check(
        `${mut.id} ${mut.desc} → 红 ${reds.length} 条且命中 ${mut.expectRed}`,
        run.status !== 0 && reds.length > 0 && hitExpected,
        `exit=${run.status}${reds.length ? ' 首条红：' + reds[0].slice(0, 120) : ' ← 变异存活'}`,
      )
      if (reds.length) {
        console.log(`      ↳ ${mut.id} 红 ${reds.length} 条：${reds.slice(0, 3).join(' / ')}${reds.length > 3 ? ' …' : ''}`)
      }
      if (run.status !== 0 && reds.length > 0 && hitExpected) mutOk++
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }

    for (const [file, expected] of Object.entries(prodHashes)) {
      const now = sha256(fs.readFileSync(path.join(PLUGIN_SRC, file), 'utf8'))
      check(`生产 ${file} 全程未被变异改动（sha256 一致）`, now === expected, expected.slice(0, 16))
    }
  } finally {
    let cleaned = false
    try {
      fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      cleaned = !fs.existsSync(TMP)
    } catch { /* 下面报失败 */ }
    check('临时目录已清理（无临时库 / 副本残留）', cleaned, TMP)
  }

  console.log(
    `\n────────────────\n${pass} 通过 / ${fail} 失败（基线断言 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutOk}/${MUTATIONS.length} 均变红）`,
  )
  if (bad.length) {
    console.log('失败项：')
    for (const b of bad) console.log('  - ' + b)
  }
  process.exit(fail === 0 && baseFail === 0 ? 0 : 1)
}
