/**
 * B02 回归（真实 apply + 真实路由行为级 + 变异自证）：
 * scope 删除的 status / arm / delete 三处行数指纹必须同源。
 *
 * ## 守的缺陷（B02）
 *
 * `buildScopeDeleteStatus` 原来把 `listScopesWithData()` 的 `tables`（计数对象
 * `{rules:n, logs:n, archive:n}`）直接当 `ranges` 传给 `fingerprintScopeCounts`，
 * 而 arm / delete 传的是 `snapshotScope()` 的三表快照（含 `minId/maxId`）。
 * `span()` 读 `r.minId` / `r.maxId` 全是 undefined → `[null, null]`，
 * 于是同一时刻 `status.fingerprint !== arm.fingerprint`，前端拿 status 的指纹
 * 去比对永远对不上。
 *
 * ## 怎么测
 *
 * 在子进程里用假 ctx 真调 `index.js` 的 `apply()`，再调真实路由：
 *   - status 返回的 `tables` 仍是计数形状（GUI 契约不变），`total` 仍是数字；
 *   - status 的 fingerprint 等于用 `snapshotScope()` 快照形状算出的值，
 *     且不等于「计数对象当 ranges」的旧形状（证明真的改了形状）；
 *   - 同一时刻 `status.fingerprint === arm.fingerprint`；
 *   - arm → delete 正常走通，删后 scope 归零且 status 不再列出；
 *   - 武装后行数不变但 id 范围变了（删一行 + 加一行）→ delete 409 指纹不符，
 *     一行都没删（同时守住 M-2 的 minId/maxId 保护）；
 *   - 武装后总行数变化 → delete 409 指纹不符，一行都没删；
 *   - 边界：全是停用条目的 scope 仍在 status 列表；`__global__` 不列、不能武装；
 *     无数据 scope 武装返回 400「没有任何数据」。
 *
 * 父进程拿同一份套件在系统临时目录的源码副本上做 5 个变异（M1…M5），
 * 每个变异必须让至少一条**行为**断言变红；用完清理临时目录与副本，不留 .mutbak。
 *
 * 安全边界：进 `apply` 前把 USERPROFILE / HOME / DSH_HOME 指到临时目录；
 * 全部使用临时根，不碰 D:\dsh-fatfishdream-memory 与任何真实 memory.db；
 * 不运行 meta-mutation-test.mjs（它会真改生产文件）。
 *
 * 用法：node _dbpreview/selfcheck-audit-b02-scope-delete-fingerprint.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const SELF = fileURLToPath(import.meta.url)
const HERE = path.dirname(SELF)
const WORKSPACE = path.resolve(HERE, '..')
const REPO = path.join(WORKSPACE, 'dsh-fatfishdream-memory')
const INDEX = path.join(REPO, 'index.js')
const SCOPE_DELETE = path.join(REPO, 'scope-delete.mjs')
const SRC = {
  'index.js': fs.readFileSync(INDEX, 'utf8'),
  'db-store.mjs': fs.readFileSync(path.join(REPO, 'db-store.mjs'), 'utf8'),
  'scope-delete.mjs': fs.readFileSync(SCOPE_DELETE, 'utf8'),
}
const SRC_SHA = {
  'index.js': createHash('sha256').update(SRC['index.js']).digest('hex'),
  'db-store.mjs': createHash('sha256').update(SRC['db-store.mjs']).digest('hex'),
  'scope-delete.mjs': createHash('sha256').update(SRC['scope-delete.mjs']).digest('hex'),
}
const RESULT_MARKER = '__B02_RESULT__'
const noop = () => {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * R17-B02 并发注入夹具：只在子进程测试里 patch `DatabaseSync.prototype.prepare`，
 * 在生产连接完成**第一条 scope 读取 SELECT** 之后，用第二条连接提交一次真实写入。
 *
 * ## 为什么这样注入
 *
 * - 不需要碰生产代码，也不需要等真实时钟碰运气：写入精确发生在「scope 列表读取」
 *   与「逐 scope 快照读取」之间（旧实现），或「单查询读事务」内部（新实现）。
 * - WAL 模式下，一次 `BEGIN`（只读事务）内的后续 SELECT 仍看旧快照，所以新实现
 *   能保持同快照；而 autocommit 的每一次 SELECT 都会看到新提交 → 跨快照混用。
 * - 覆盖 arm 路径：在 `snapshotScope` 的三条 SELECT 之间注入，检验三表计数与
 *   minId/maxId 指纹是否来自同一个快照（arm 与 status 同口径）。
 */
const tearHook = {
  armed: false,
  mode: null,
  reads: 0,
  injections: 0,
  writer: null,
  writeSql: null,
  error: null,
}

function installReadTearHook() {
  const origPrepare = DatabaseSync.prototype.prepare
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const stmt = origPrepare.call(this, sql, ...args)
    if (!tearHook.armed || this === tearHook.writer) return stmt
    const text = String(sql ?? '')
    if (!/^\s*SELECT\b/i.test(text) || !/\bFROM\s+(rules|logs|archive)\b/i.test(text)) return stmt
    for (const method of ['all', 'get']) {
      const orig = typeof stmt[method] === 'function' ? stmt[method].bind(stmt) : null
      if (!orig) continue
      stmt[method] = (...a) => {
        const out = orig(...a)
        tearHook.reads += 1
        // 第一条 scope 读取 SELECT 完成后立即提交并发写（每次 hook 只注入一次）
        if (tearHook.reads === 1 && tearHook.writeSql && tearHook.writer) {
          tearHook.injections += 1
          try {
            tearHook.writer.exec('BEGIN IMMEDIATE')
            for (const s of tearHook.writeSql) tearHook.writer.exec(s)
            tearHook.writer.exec('COMMIT')
          } catch (e) {
            tearHook.error = String(e?.message ?? e)
            try {
              tearHook.writer.exec('ROLLBACK')
            } catch { /* 别掩盖原始错误 */ }
          }
        }
        return out
      }
    }
    return stmt
  }
}

function armTearHook(dbPath, mode, writeSql) {
  tearHook.armed = true
  tearHook.mode = mode
  tearHook.reads = 0
  tearHook.injections = 0
  tearHook.error = null
  tearHook.writeSql = writeSql
  tearHook.writer = new DatabaseSync(dbPath)
}

function disarmTearHook() {
  tearHook.armed = false
  tearHook.mode = null
  tearHook.writeSql = null
  try {
    tearHook.writer?.close()
  } catch { /* 测试收尾尽力而为 */ }
  tearHook.writer = null
}

/** 一条 status/arm 记录能否完全匹配某个真实快照（计数 + total + 指纹同源） */
function matchesSnap(entry, snap, fpFn) {
  if (!entry || !snap) return false
  const counts = {
    rules: snap.tables.rules.all,
    logs: snap.tables.logs.all,
    archive: snap.tables.archive.all,
  }
  const fp = fpFn({ scope: entry.scope, ...counts, ranges: snap.tables })
  return (
    entry.tables?.rules === counts.rules &&
    entry.tables?.logs === counts.logs &&
    entry.tables?.archive === counts.archive &&
    entry.total === snap.total.all &&
    entry.fingerprint === fp
  )
}

function makeFakeCtx() {
  const routes = []
  const systemPrompt = {
    context: () => noop,
    section: () => noop,
  }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => {
      const d = typeof factory === 'function' ? factory() : undefined
      return noop
    },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (route) => {
            routes.push(route)
            return noop
          },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      if (names.includes('agents')) injected.agents = { list: () => [] }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: undefined,
  }
  return { ctx, routes }
}

function makeReq({ method = 'GET', headers = {}, body = undefined } = {}) {
  const buf = body === undefined
    ? Buffer.alloc(0)
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return {
    method,
    headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1', ...headers },
    async *[Symbol.asyncIterator]() {
      if (buf.length) yield buf
    },
  }
}

function makeRes() {
  const out = { status: null, headers: null, payload: null }
  return {
    out,
    res: {
      writeHead(status, headers) {
        out.status = status
        out.headers = headers
      },
      end(text) {
        try {
          out.payload = JSON.parse(text)
        } catch {
          out.payload = { raw: String(text) }
        }
      },
    },
  }
}

async function callRoute(route, reqOpts) {
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}

async function waitFor(cond, ms = 10000, step = 25) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (cond()) return true
    await sleep(step)
  }
  return cond()
}

/**
 * 对给定源码路径跑整套 B02 行为断言（真实源码与变异副本共用）。
 * 数据全部种在临时 root 下；reader 用同一份源码副本的 db-store。
 */
async function runSuite(indexPath, workRoot) {
  const results = []
  const eq = (name, ok, detail = '') => {
    results.push({
      name,
      ok: ok === true,
      detail: typeof detail === 'string' ? detail : String(detail ?? ''),
    })
  }
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const dir = path.dirname(indexPath)
  const root = path.join(workRoot, 'root')
  fs.mkdirSync(root, { recursive: true })
  const dbPath = path.join(root, 'memory.db')

  const { createDbStore } = await import(
    `${pathToFileURL(path.join(dir, 'db-store.mjs')).href}?b02db=${tag}`
  )
  const { fingerprintScopeCounts } = await import(
    `${pathToFileURL(path.join(dir, 'scope-delete.mjs')).href}?b02sd=${tag}`
  )

  const S_ALPHA = 'ScopeAlpha'
  const S_BETA = 'ScopeBeta'
  const S_GAMMA = 'ScopeGamma'
  const S_STALE = 'ScopeStaleOnly'
  const S_GLOBAL = '__global__'
  const S_EMPTY = 'ScopeEmptyNever'
  const S_H1 = 'ScopeConcurrentH1'
  const S_H2 = 'ScopeConcurrentH2'
  const S_INJECTED = 'ScopeConcurrentInjected'

  // ---- 种数据（在 apply 之前；apply 会打开同一个临时库）----
  const seed = createDbStore(dbPath, {}, () => {})
  try {
    seed.appendProjectNote(S_ALPHA, 'alpha-rule-1', 'pref')
    seed.appendProjectNote(S_ALPHA, 'alpha-rule-2', 'pref')
    for (let i = 1; i <= 3; i++) seed.appendLog(S_ALPHA, `alpha-log-${i}`, { topic: '开发日志' })
    seed.appendArchive({ scope: S_ALPHA, role: 'user', text: 'alpha-archive-1', sessionId: 'b02', turn: 1, step: 1 })
    seed.appendArchive({ scope: S_ALPHA, role: 'assistant', text: 'alpha-archive-2', sessionId: 'b02', turn: 1, step: 2 })

    for (let i = 1; i <= 3; i++) seed.appendLog(S_BETA, `beta-log-${i}`, { topic: '开发日志' })

    seed.appendProjectNote(S_GAMMA, 'gamma-rule-1', 'pref')
    seed.appendLog(S_GAMMA, 'gamma-log-1', { topic: '开发日志' })
    seed.appendLog(S_GAMMA, 'gamma-log-2', { topic: '开发日志' })
    seed.appendArchive({ scope: S_GAMMA, role: 'user', text: 'gamma-archive-1', sessionId: 'b02', turn: 1, step: 1 })

    seed.appendProjectNote(S_STALE, 'stale-rule-1', 'pref')
    const staleRow = seed
      .open()
      .prepare('SELECT id FROM rules WHERE scope=? AND text=?')
      .get(S_STALE, 'stale-rule-1')
    seed.setStatus('rules', staleRow.id, 'stale')

    // 全局规则：不能出现在 status 列表里，也不能被武装删除
    seed.appendFact('全局偏好-b02-不能删')

    // H/I 并发快照夹具专用 scope（不干扰 A–G 的既有断言）
    for (let i = 1; i <= 3; i++) seed.appendLog(S_H1, `h1-log-${i}`, { topic: '开发日志' })
    seed.appendProjectNote(S_H2, 'h2-rule-1', 'pref')
    seed.appendLog(S_H2, 'h2-log-1', { topic: '开发日志' })
    seed.appendLog(S_H2, 'h2-log-2', { topic: '开发日志' })
    seed.appendArchive({ scope: S_H2, role: 'user', text: 'h2-archive-1', sessionId: 'b02', turn: 1, step: 1 })
  } finally {
    seed.close()
  }

  const snapOf = (scope) => {
    const r = createDbStore(dbPath, {}, () => {})
    try {
      return r.snapshotScope(scope)
    } finally {
      r.close()
    }
  }

  // ---- 真调 apply ----
  const mod = await import(`${pathToFileURL(indexPath).href}?b02=${tag}`)
  const f = makeFakeCtx()
  let threw = null
  try {
    mod.apply(f.ctx, { root })
  } catch (e) {
    threw = e
  }
  eq('apply 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
  if (threw) return results

  const laid = await waitFor(
    () => fs.existsSync(path.join(root, 'policy.md')) && fs.existsSync(path.join(root, 'state.json')),
  )
  eq('前置：apply 布局初始化完成（policy.md + state.json 都在）', laid, fs.readdirSync(root).join(', '))
  if (!laid) return results

  const statusRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/status')
  const armRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/arm')
  const delRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/delete')
  eq(
    '前置：捕获到 status / arm / delete 三条真实路由',
    Boolean(statusRoute && armRoute && delRoute),
    f.routes.map((r) => r.path).join(','),
  )
  if (!statusRoute || !armRoute || !delRoute) return results

  const getStatus = () => callRoute(statusRoute, { method: 'GET', body: {} })
  const arm = (body) => callRoute(armRoute, { method: 'POST', body })
  const del = (body) => callRoute(delRoute, { method: 'POST', body })

  // ---- A. status 形状 / 指纹口径 ----
  const st1 = await getStatus()
  const p1 = st1.payload
  const scopes1 = Array.isArray(p1?.scopes) ? p1.scopes : []
  eq(
    'A1: status 200 且删除功能处于解锁态',
    st1.status === 200 && p1?.ok === true && p1?.locked === false,
    JSON.stringify(p1).slice(0, 200),
  )
  const a1 = scopes1.find((x) => x.scope === S_ALPHA)
  eq(
    'A2: status 的 tables 仍是计数形状、total 是数字（GUI 契约不变）',
    Boolean(a1) &&
      typeof a1.tables?.rules === 'number' &&
      typeof a1.tables?.logs === 'number' &&
      typeof a1.tables?.archive === 'number' &&
      a1.tables.rules === 2 &&
      a1.tables.logs === 3 &&
      a1.tables.archive === 2 &&
      a1.total === 7,
    JSON.stringify(a1),
  )

  const snapAlpha = snapOf(S_ALPHA)
  eq(
    'A3: 快照基线：Alpha 三表都有数字 minId/maxId',
    [snapAlpha.tables.rules, snapAlpha.tables.logs, snapAlpha.tables.archive].every(
      (t) => Number.isFinite(t.minId) && Number.isFinite(t.maxId) && t.minId <= t.maxId,
    ),
    JSON.stringify(snapAlpha.tables),
  )
  const expectedAlpha = fingerprintScopeCounts({
    scope: S_ALPHA,
    rules: snapAlpha.tables.rules.all,
    logs: snapAlpha.tables.logs.all,
    archive: snapAlpha.tables.archive.all,
    ranges: snapAlpha.tables,
  })
  const countsOnlyAlpha = fingerprintScopeCounts({
    scope: S_ALPHA,
    rules: a1?.tables?.rules ?? 0,
    logs: a1?.tables?.logs ?? 0,
    archive: a1?.tables?.archive ?? 0,
    // 旧 bug 的形状：把计数对象直接当 ranges
    ranges: a1?.tables ?? null,
  })
  eq(
    'A4: status 的 fingerprint 等于「snapshot 形状 ranges」算出的指纹',
    a1?.fingerprint === expectedAlpha,
    `status=${a1?.fingerprint} expected=${expectedAlpha}`,
  )
  eq(
    'A5: status 的 fingerprint 不等于「计数对象当 ranges」的旧指纹（形状确实换了）',
    a1?.fingerprint !== countsOnlyAlpha,
    `status=${a1?.fingerprint} oldShape=${countsOnlyAlpha}`,
  )
  eq(
    'A6: 探针：snapshot 形状与计数对象形状的指纹确实不同（防断言恒真）',
    expectedAlpha !== countsOnlyAlpha,
    `${expectedAlpha} vs ${countsOnlyAlpha}`,
  )

  // ---- B. 边界：停用条目 scope / 排除 __global__ 与空 scope ----
  const stale1 = scopes1.find((x) => x.scope === S_STALE)
  eq(
    'B1: 全是停用条目的 scope 仍在 status 列表里（按全部行数，不按 active）',
    stale1?.tables?.rules === 1 && stale1?.total === 1,
    JSON.stringify(stale1),
  )
  const snapStale = snapOf(S_STALE)
  const expectedStale = fingerprintScopeCounts({
    scope: S_STALE,
    rules: snapStale.tables.rules.all,
    logs: snapStale.tables.logs.all,
    archive: snapStale.tables.archive.all,
    ranges: snapStale.tables,
  })
  eq(
    'B2: 停用条目 scope 的 status 指纹同样按 snapshot 形状计算',
    stale1?.fingerprint === expectedStale,
    `status=${stale1?.fingerprint} expected=${expectedStale}`,
  )
  const globalSnap = snapOf(S_GLOBAL)
  eq(
    'B3: status 不列 __global__（全局规则另有页面管理）',
    globalSnap.total.all >= 1 && !scopes1.some((x) => x.scope === S_GLOBAL),
    JSON.stringify({ globalRows: globalSnap.total.all, listed: scopes1.map((x) => x.scope) }),
  )
  eq(
    'B4: status 不列没有任何数据的 scope',
    !scopes1.some((x) => x.scope === S_EMPTY),
    scopes1.map((x) => x.scope).join(','),
  )

  // ---- C. 同一时刻 status.fingerprint === arm.fingerprint ----
  const st2 = await getStatus()
  const a2 = (st2.payload?.scopes ?? []).find((x) => x.scope === S_ALPHA)
  eq(
    'C1: 无写入时连续两次 status 的 fingerprint 稳定',
    a1?.fingerprint === a2?.fingerprint,
    `${a1?.fingerprint} vs ${a2?.fingerprint}`,
  )
  const armA = await arm({ scope: S_ALPHA, confirmName: S_ALPHA, confirmCount: a2?.total })
  eq(
    'C2: ★ 同一时刻 status.fingerprint === arm.fingerprint',
    Boolean(a2?.fingerprint) && a2.fingerprint === armA.payload?.fingerprint,
    `status=${a2?.fingerprint} arm=${armA.payload?.fingerprint}`,
  )
  eq(
    'C3: 同一时刻 status.tables 与 arm.counts 三表一致',
    a2?.tables?.rules === armA.payload?.counts?.rules &&
      a2?.tables?.logs === armA.payload?.counts?.logs &&
      a2?.tables?.archive === armA.payload?.counts?.archive,
    `status=${JSON.stringify(a2?.tables)} arm=${JSON.stringify(armA.payload?.counts)}`,
  )

  // ---- D. arm → delete 走通 ----
  const delA = await del({
    scope: S_ALPHA,
    confirmName: S_ALPHA,
    confirmCount: a2?.total,
    token: armA.payload?.token,
  })
  eq(
    'D1: arm → delete 成功（200）且三表删除数正确',
    delA.status === 200 &&
      delA.payload?.ok === true &&
      delA.payload?.deleted?.rules === 2 &&
      delA.payload?.deleted?.logs === 3 &&
      delA.payload?.deleted?.archive === 2,
    JSON.stringify(delA.payload).slice(0, 220),
  )
  eq('D2: 删除后该 scope 三表归零', snapOf(S_ALPHA).total.all === 0, String(snapOf(S_ALPHA).total.all))
  const st3 = await getStatus()
  eq(
    'D3: 删除后 status 不再列出该 scope',
    !(st3.payload?.scopes ?? []).some((x) => x.scope === S_ALPHA),
    (st3.payload?.scopes ?? []).map((x) => x.scope).join(','),
  )

  // ---- E. 武装后行数不变、id 范围变了 → 指纹不符必须拒绝（M-2 守卫）----
  const stB = await getStatus()
  const b1 = (stB.payload?.scopes ?? []).find((x) => x.scope === S_BETA)
  const armB = await arm({ scope: S_BETA, confirmName: S_BETA, confirmCount: b1?.total })
  eq(
    'E1: Beta 武装成功（拿到令牌）',
    armB.status === 200 && typeof armB.payload?.token === 'string',
    JSON.stringify(armB.payload).slice(0, 160),
  )
  {
    const r = createDbStore(dbPath, {}, () => {})
    try {
      const beforeB = r.snapshotScope(S_BETA)
      const minId = beforeB.tables.logs.minId
      r.hardDeleteOne('logs', minId)
      r.appendLog(S_BETA, 'beta-log-new-after-arm', { topic: '开发日志' })
      const afterB = r.snapshotScope(S_BETA)
      eq(
        'E2: 前置：Beta 行数逐表不变，只有 logs 的 minId/maxId 挪动了',
        beforeB.total.all === 3 &&
          afterB.total.all === 3 &&
          afterB.tables.logs.all === 3 &&
          afterB.tables.logs.minId !== beforeB.tables.logs.minId &&
          afterB.tables.logs.maxId !== beforeB.tables.logs.maxId,
        `${JSON.stringify(beforeB.tables.logs)} -> ${JSON.stringify(afterB.tables.logs)}`,
      )
    } finally {
      r.close()
    }
  }
  const delB = await del({
    scope: S_BETA,
    confirmName: S_BETA,
    confirmCount: b1?.total,
    token: armB.payload?.token,
  })
  eq(
    'E3: 行数不变但 id 范围变了 → delete 409 指纹不符（minId/maxId 真的进了指纹）',
    delB.status === 409 && delB.payload?.reason === 'fingerprint-mismatch',
    `status=${delB.status} reason=${delB.payload?.reason}`,
  )
  const betaAfter = snapOf(S_BETA)
  eq(
    'E4: 行数不变但 id 范围变了 → 一行都没删（仍是 3 行）',
    betaAfter.total.all === 3,
    String(betaAfter.total.all),
  )

  // ---- F. 武装后总行数变化 → 指纹不符必须拒绝 ----
  const stG = await getStatus()
  const g1 = (stG.payload?.scopes ?? []).find((x) => x.scope === S_GAMMA)
  const armG = await arm({ scope: S_GAMMA, confirmName: S_GAMMA, confirmCount: g1?.total })
  eq(
    'F1: Gamma 武装成功（拿到令牌）',
    armG.status === 200 && typeof armG.payload?.token === 'string',
    JSON.stringify(armG.payload).slice(0, 160),
  )
  {
    const w = createDbStore(dbPath, {}, () => {})
    try {
      w.appendLog(S_GAMMA, 'gamma-log-after-arm', { topic: '开发日志' })
    } finally {
      w.close()
    }
  }
  const gammaTotalAfter = snapOf(S_GAMMA).total.all
  eq('F2: 前置：Gamma 总行数确实变了（4 → 5）', gammaTotalAfter === 5, String(gammaTotalAfter))
  const delG = await del({
    scope: S_GAMMA,
    confirmName: S_GAMMA,
    // confirmCount 传变化后的总数：让条数校验通过，真正走到指纹比对
    confirmCount: gammaTotalAfter,
    token: armG.payload?.token,
  })
  eq(
    'F3: 武装后总行数变化 → delete 409 指纹不符',
    delG.status === 409 && delG.payload?.reason === 'fingerprint-mismatch',
    `status=${delG.status} reason=${delG.payload?.reason}`,
  )
  const gammaAfter = snapOf(S_GAMMA)
  eq(
    'F4: 武装后总行数变化 → 一行都没删（仍是 5 行）',
    gammaAfter.total.all === 5,
    String(gammaAfter.total.all),
  )

  // ---- G. 空 scope / __global__ 边界 ----
  const armEmpty = await arm({ scope: S_EMPTY, confirmName: S_EMPTY, confirmCount: 0 })
  eq(
    'G1: 无数据 scope 武装被拒（400 且提示没有任何数据）',
    armEmpty.status === 400 && String(armEmpty.payload?.error ?? '').includes('没有任何数据'),
    `status=${armEmpty.status} error=${armEmpty.payload?.error}`,
  )
  const armGlobal = await arm({ scope: S_GLOBAL, confirmName: S_GLOBAL, confirmCount: 1 })
  eq(
    'G2: __global__ 武装被拒（不允许删除该 scope）',
    armGlobal.status === 400 && String(armGlobal.payload?.error ?? '').includes('不允许删除该 scope'),
    `status=${armGlobal.status} error=${armGlobal.payload?.error}`,
  )

  // ---- H. 并发写入下 status 的 scope 列表与逐 scope 快照必须同一快照 ----
  const hPreScopes = [S_ALPHA, S_BETA, S_GAMMA, S_STALE, S_H1, S_H2]
  const hPreSnaps = new Map(hPreScopes.map((s) => [s, snapOf(s)]))
  armTearHook(dbPath, 'status', [
    `DELETE FROM logs WHERE scope='${S_H1}'`,
    `INSERT INTO logs(scope, ts, text, status, writer) VALUES('${S_INJECTED}','2026-12-29T00:00:00.000Z','injected-status-1','active','test')`,
    `INSERT INTO logs(scope, ts, text, status, writer) VALUES('${S_INJECTED}','2026-12-29T00:00:00.001Z','injected-status-2','active','test')`,
  ])
  const stH = await getStatus()
  const hInjections = tearHook.injections
  const hReads = tearHook.reads
  const hHookError = tearHook.error
  disarmTearHook()

  const hPostSnaps = new Map([S_H1, S_H2, S_INJECTED].map((s) => [s, snapOf(s)]))
  const hScopes = stH.payload?.scopes ?? []
  const hSet = hScopes.map((x) => x.scope).sort()
  const preExpected = hPreScopes.filter((s) => hPreSnaps.get(s).total.all > 0).sort()
  const postExpected = [...new Set([...hPreScopes, S_INJECTED])]
    .filter((s) => (hPostSnaps.get(s) ?? hPreSnaps.get(s))?.total.all > 0)
    .sort()
  const hMatchPre = hScopes.every((x) => matchesSnap(x, hPreSnaps.get(x.scope), fingerprintScopeCounts))
  const hMatchPost = hScopes.every((x) =>
    matchesSnap(x, hPostSnaps.get(x.scope) ?? hPreSnaps.get(x.scope), fingerprintScopeCounts),
  )
  const hSetIsPre = JSON.stringify(hSet) === JSON.stringify(preExpected)
  const hSetIsPost = JSON.stringify(hSet) === JSON.stringify(postExpected)
  eq(
    'H1: 前置：并发写入确实在 status 读取期间提交',
    hInjections === 1 && hHookError === null && hReads >= 1,
    `injections=${hInjections} reads=${hReads} error=${hHookError}`,
  )
  eq(
    'H2: ★ status 的 scope 列表、tables、total 与指纹全部来自同一个快照（无跨快照混用）',
    (hMatchPre && hSetIsPre) || (hMatchPost && hSetIsPost),
    `matchPre=${hMatchPre} setPre=${hSetIsPre} matchPost=${hMatchPost} setPost=${hSetIsPost} ` +
      `got=${JSON.stringify(hScopes.map((x) => ({ scope: x.scope, tables: x.tables, total: x.total, fp: x.fingerprint?.slice(0, 10) })))} ` +
      `pre=${JSON.stringify(preExpected)} post=${JSON.stringify(postExpected)}`,
  )
  eq(
    'H3: 并发写入下 status 不列出 0 行的 scope',
    hScopes.every((x) => x.total > 0),
    JSON.stringify(hScopes.filter((x) => x.total === 0).map((x) => x.scope)),
  )

  // ---- I. arm 路径同样使用单一快照（status 与 arm 指纹同口径同快照）----
  const iPre = snapOf(S_H2)
  armTearHook(dbPath, 'arm', [
    `DELETE FROM rules WHERE scope='${S_H2}'`,
    `INSERT INTO logs(scope, ts, text, status, writer) VALUES('${S_H2}','2026-12-29T00:00:00.002Z','injected-arm-log','active','test')`,
  ])
  const armI = await arm({ scope: S_H2, confirmName: S_H2, confirmCount: iPre.total.all })
  const iInjections = tearHook.injections
  const iHookError = tearHook.error
  const iReads = tearHook.reads
  disarmTearHook()
  const iPost = snapOf(S_H2)
  const iCounts = armI.payload?.counts
  const iRow = {
    scope: S_H2,
    tables: iCounts,
    total: iCounts ? iCounts.rules + iCounts.logs + iCounts.archive : null,
    fingerprint: armI.payload?.fingerprint,
  }
  eq(
    'I1: 前置：并发写入确实在 arm 读取期间提交',
    iInjections === 1 && iHookError === null && iReads >= 1,
    `injections=${iInjections} reads=${iReads} error=${iHookError}`,
  )
  eq(
    'I2: ★ arm 的 counts/total/fingerprint 来自单一快照（三表不跨快照混用）',
    armI.status === 200 &&
      (matchesSnap(iRow, iPre, fingerprintScopeCounts) || matchesSnap(iRow, iPost, fingerprintScopeCounts)),
    `status=${armI.status} arm=${JSON.stringify(iRow)} pre=${JSON.stringify(iPre.tables)} post=${JSON.stringify(iPost.tables)}`,
  )
  const h2FromStatus = hScopes.find((x) => x.scope === S_H2)
  eq(
    'I3: ★ 并发写入下 arm 指纹仍与 status 指纹一致（同一快照口径）',
    armI.status === 200 &&
      Boolean(h2FromStatus?.fingerprint) &&
      h2FromStatus.fingerprint === armI.payload?.fingerprint,
    `status=${h2FromStatus?.fingerprint?.slice(0, 12)} arm=${armI.payload?.fingerprint?.slice(0, 12)}`,
  )

  return results
}

/**
 * 变异清单：每个 from/to 在对应文件源码里必须唯一匹配。
 * 全部是行为级变异（都不破坏语法，只改行为），锚点唯一性会在父进程里先断言。
 */
const MUTANTS = [
  {
    id: 'M1',
    file: 'index.js',
    label: 'status 把计数对象当 ranges（= B02 修复前形状）',
    replacements: [
      {
        from: '            ranges: sc.snapshot.tables,\n',
        to: '            ranges: counts,\n',
      },
    ],
  },
  {
    id: 'M2',
    file: 'index.js',
    label: 'arm 算指纹时不带 ranges（只算行数）',
    replacements: [
      {
        from:
          '              archive,\n' +
          '              // 审计 M-2：把行集合范围也纳入指纹，「删一行加一行」不再同指纹\n' +
          '              ranges: before.tables,\n',
        to: '              archive,\n',
      },
    ],
  },
  {
    id: 'M3',
    file: 'index.js',
    label: 'delete 算指纹时不带 ranges（与 arm 不同源）',
    replacements: [
      {
        from:
          '              archive,\n' +
          '              ranges: before.tables,\n',
        to: '              archive,\n',
      },
    ],
  },
  {
    id: 'M4',
    file: 'scope-delete.mjs',
    label: 'span() 永远返回 [null, null]（minId/maxId 不进指纹）',
    replacements: [
      {
        from:
          '    const lo = r.minId === null || r.minId === undefined ? null : num(r.minId)\n' +
          '    const hi = r.maxId === null || r.maxId === undefined ? null : num(r.maxId)\n' +
          '    return [lo, hi]\n',
        to: '    return [null, null]\n',
      },
    ],
  },
  {
    id: 'M5',
    file: 'index.js',
    label: 'status 的 tables 换成快照对象（破坏 GUI 计数契约）',
    replacements: [
      {
        from:
          '          tables: counts,\n' +
          '          total: snap.total.all,\n',
        to:
          '          tables: snap.tables,\n' +
          '          total: snap.total.all,\n',
      },
    ],
  },
  {
    id: 'M6',
    file: 'db-store.mjs',
    label: '读快照事务去掉 BEGIN（退回 autocommit 多次读 → 跨快照混用）',
    replacements: [
      {
        from:
          "  function withReadSnapshot(fn) {\n" +
          "    const d = open()\n" +
          "    if (inTransaction) return fn(d)\n" +
          "    beginTransaction(d)\n" +
          "    try {\n" +
          "      const result = fn(d)\n" +
          "      commitTransaction(d)\n" +
          "      return result\n" +
          "    } catch (error) {\n" +
          "      rollbackTransaction(d)\n" +
          "      throw error\n" +
          "    }\n" +
          "  }\n",
        to:
          "  function withReadSnapshot(fn) {\n" +
          "    const d = open()\n" +
          "    return fn(d)\n" +
          "  }\n",
      },
    ],
  },
  {
    id: 'M7',
    file: 'index.js',
    label: 'status 退回 1+3N 两次独立读取（= B02 原缺陷）',
    replacements: [
      {
        from: '      const scopes = dbStore.listScopesWithSnapshot()\n',
        to:
          '      const scopes = dbStore.listScopesWithData().map((sc) => ({\n' +
          '        ...sc,\n' +
          '        snapshot: dbStore.snapshotScope(sc.scope),\n' +
          '      }))\n',
      },
    ],
  },
]

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function findMutbaks(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'back') continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) findMutbaks(p, out)
    else if (ent.name.includes('.mutbak')) out.push(p)
  }
  return out
}

async function main() {
  let pass = 0
  let fail = 0
  const bad = []
  const check = (name, ok, detail = '') => {
    if (ok) pass++
    else {
      fail++
      bad.push(`${name}${detail ? ' — ' + detail : ''}`)
      console.log(`❌ ${name}${detail ? '  ← ' + detail : ''}`)
    }
  }
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'b02-scope-delete-fp-'))
  const cleanup = (target) => {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      /* 父进程不持有库句柄，正常情况下不会失败 */
    }
  }
  const runCase = (indexPath, sessionDir) => {
    fs.mkdirSync(sessionDir, { recursive: true })
    const r = runCaptured([SELF, '--suite', indexPath, sessionDir], {
      cwd: TMP,
      timeout: 180000,
    })
    let results = null
    let err = null
    if (r.status !== 0) {
      err = `child exit=${r.status} ${String(r.stderr || r.stdout || '').slice(0, 500)}`
    } else {
      const line = String(r.stdout)
        .split(/\r?\n/)
        .find((l) => l.startsWith(RESULT_MARKER))
      if (!line) {
        err = `child 未输出结果标记：${String(r.stdout || r.stderr || '').slice(0, 300)}`
      } else {
        try {
          results = JSON.parse(line.slice(RESULT_MARKER.length))
        } catch (e) {
          err = `结果 JSON 解析失败：${String(e?.message ?? e)}`
        }
      }
    }
    cleanup(sessionDir)
    return { results, err }
  }

  // ---- ⓪ 真实源码 ----
  console.log('=== ⓪ 真实源码行为断言（真实 apply + 真实 status/arm/delete 路由） ===\n')
  const real = runCase(INDEX, path.join(TMP, 'real-session'))
  if (real.err) {
    check('真实源码：子进程套件执行成功', false, real.err)
  } else {
    check(
      '真实源码：套件产出全部断言（没有空套件假绿）',
      Array.isArray(real.results) && real.results.length >= 34,
      `断言数=${real.results?.length}`,
    )
    for (const r of real.results ?? []) check(`真实源码：${r.name}`, r.ok, r.detail)
    console.log(
      `  真实源码：${real.results?.length ?? 0} 条断言，红 ${
        (real.results ?? []).filter((r) => !r.ok).length
      } 条`,
    )
  }

  // ---- ① 变异自证 ----
  console.log('\n=== ① 变异自证：临时副本改回错误行为，每次必须红 >= 1 条行为断言 ===\n')
  for (const mu of MUTANTS) {
    let mutated = SRC[mu.file]
    let anchorsOk = true
    for (const rep of mu.replacements) {
      const n = mutated.split(rep.from).length - 1
      check(`${mu.id}：变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
      if (n !== 1) {
        anchorsOk = false
        continue
      }
      mutated = mutated.replace(rep.from, rep.to)
    }
    if (!anchorsOk || mutated === SRC[mu.file]) {
      check(`${mu.id}：变异已生效`, false, anchorsOk ? '字符串未改变' : '锚点不唯一')
      continue
    }

    const copyDir = path.join(TMP, `${mu.id}-plugin`)
    fs.cpSync(REPO, copyDir, { recursive: true })
    const copyFile = path.join(copyDir, mu.file)
    const copyIndex = path.join(copyDir, 'index.js')
    fs.writeFileSync(copyFile, mutated, 'utf8')
    const chk = runCaptured(['--check', copyFile], { cwd: TMP, timeout: 60000 })
    check(
      `${mu.id}：变异副本 node --check 通过`,
      chk.status === 0,
      chk.status === null
        ? 'node 没跑起来'
        : `${String(chk.stdout || '')}${String(chk.stderr || '')}`.split('\n')[0].slice(0, 160),
    )
    const m = runCase(copyIndex, path.join(TMP, `${mu.id}-session`))
    cleanup(copyDir)
    if (m.err) {
      check(`${mu.id}：变异副本子进程执行成功`, false, m.err)
      continue
    }
    const results = m.results ?? []
    const red = results.filter((r) => !r.ok)
    // 只认行为断言变红：setup 的「apply 不抛错」「布局初始化」不算
    const redBehavior = red.filter(
      (r) => !r.name.includes('apply 不抛错') && !r.name.includes('布局初始化'),
    )
    console.log(
      `  ${mu.id}（${mu.label}）：红 ${red.length}/${results.length} 条` +
        (red.length ? ` —— ${red.slice(0, 3).map((r) => r.name).join('；')}` : ''),
    )
    check(
      `${mu.id}：改回「${mu.label}」后至少一条行为断言变红`,
      redBehavior.length >= 1,
      red.length === 0 ? '(全绿 = 断言恒真，注入无效)' : `红 ${redBehavior.length} 条行为断言`,
    )
  }

  // ---- ② 收尾守卫 ----
  cleanup(TMP)
  check('临时目录已清理', !fs.existsSync(TMP), TMP)
  const leftovers = fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith('b02-scope-delete-fp-'))
  check('系统临时目录无 b02 残留', leftovers.length === 0, JSON.stringify(leftovers))
  check(
    '生产 index.js 未被改动（SHA256 前后一致）',
    sha256File(INDEX) === SRC_SHA['index.js'],
    sha256File(INDEX),
  )
  check(
    '生产 db-store.mjs 未被改动（SHA256 前后一致）',
    sha256File(path.join(REPO, 'db-store.mjs')) === SRC_SHA['db-store.mjs'],
    sha256File(path.join(REPO, 'db-store.mjs')),
  )
  check(
    '生产 scope-delete.mjs 未被改动（SHA256 前后一致）',
    sha256File(SCOPE_DELETE) === SRC_SHA['scope-delete.mjs'],
    sha256File(SCOPE_DELETE),
  )
  const mutbaks = findMutbaks(WORKSPACE)
  check('工作区无 .mutbak 残留', mutbaks.length === 0, JSON.stringify(mutbaks))

  console.log('\n' + '─'.repeat(66))
  if (fail === 0) {
    console.log(`\n✅ 全部通过：${pass} 通过 / 0 失败`)
  } else {
    console.log(`\n❌ ${pass} 通过 / ${fail} 失败`)
    for (const b of bad) console.log('  - ' + b)
  }
  process.exit(fail === 0 ? 0 : 1)
}

// ============================================================
// 入口：子进程跑套件，父进程跑断言与变异自证
// ============================================================
if (process.argv[2] === '--suite') {
  const indexPath = process.argv[3]
  const workRoot = process.argv[4]
  const home = path.join(workRoot, 'home')
  fs.mkdirSync(home, { recursive: true })
  // 必须在 import index.js 之前改：apply 会写 ~/.dsh/memory-root.json 指针
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = path.join(home, '.dsh')
  // 本进程启动即解锁删除功能（scope-delete.mjs 的既定用法），方便走真实路由
  process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '1'
  installReadTearHook()
  const results = await runSuite(indexPath, workRoot)
  process.stdout.write('\n' + RESULT_MARKER + JSON.stringify(results) + '\n')
  process.exit(0)
} else {
  await main()
}
