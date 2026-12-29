/**
 * B05/R01 回归：`/root/move` 在 migrateRoot / rebindDbStore 成功、仅配置没写成时
 * **不回滚**，继续运行在新根，并如实返回「部分成功」（D-R01 / D-R01b）。
 *
 * ## 修法（2026-12-29，R01 不回滚）
 *
 * 迁移成功后数据、内存 root、数据库连接、根目录指针与日志落点都已切到新根。
 * 若配置写失败时回滚，窗口内落在新根的写入会对当前运行不可见；旧文案还诱导
 * 用户清理目标副本（照做才会真丢数据）。因此两条配置失败路径
 * （`editor === undefined || entry === undefined`、`editor.edit` 抛错）统一返回
 * `200 + ok:true + configWritten:false + needsRestart:true + warning`，
 * warning 必须含「当前运行继续使用新根」「重启会回旧根」「请手动改 root」
 * 「不要删除目标目录」四要素；不出现 `sourceIntact` 与「迁移失败 / 你的记忆没有动」。
 *
 * ## 覆盖
 *
 * A（editor.edit 失败）：
 *   A0 前置：editor.edit 真的被调用，且 updater 收到 root=目标；
 *   A1 失败前确实已切到新根（/state.root / db.path / 指针都指向目标）；
 *   A2 失败前 /log 可将目标库独有流水写入新库（证明库已切新根）；
 *   A3 失败响应 200 + ok:true + configWritten:false + needsRestart:true + root=新根
 *      + sourceRoot=旧根 + dbRebound:true + moved/logsCopied/skippedEntries；
 *   A4 warning 四要素齐全且明确禁止删除目标目录；
 *   A5 响应不含 sourceIntact、不含「迁移失败 / 你的记忆没有动 / 回滚」字段或文案；
 *   A6 失败后 /state.root=新根、db.path=新库且 db.ok；指针仍指向新根；
 *   A7 editor.edit 期间写入的目标库独有流水在**新根**可检索（/search 命中 ≥ 1，
 *      目标库行数 = 1）；种子流水在新根仍可检索；
 *   A8 源根 state.json / policy.md 逐字节未变、目标库存在；
 *   A9 失败后继续 /log 写入落新根并可检索（目标库行数 = 1、旧库 = 0）；
 *   A10 日志落点仍在新根：root-move-config-failed 写在新根、不在旧根；
 *   A11 模拟重启（无 root 配置，走指针）：解析出的根目录与数据库是新根；
 *   A12 editor 失败后 rootMoveInFlight 已复位（后续请求不再 409）。
 * B（正常无故障迁移）：200 + ok:true + saved:true + configWritten !== false + root=新根；
 *    /state、db.path、指针都指向新根；种子可见；editor 收到的 root=新根。
 * C（C27 守卫仍在迁移之前）：目标落在已登记工作区内 → 400 +
 *    TARGET_IN_REGISTERED_WORKSPACE，editor 0 次调用、指针/源根不变、目标不产生
 *    文件；随后合法目标仍能正常迁移（守卫没把路由弄坏）。
 * D（editor/entry 缺失路径）：与 A 返回同一形状（configWritten:false + 四要素），
 *    /state、指针、/log 写入均在新根；模拟重启仍解析到新根。
 * 变异自证 M1–M7：改临时副本 index.js，每个变异必须至少让 1 条断言变红。
 *
 * ⚠️ 先改 USERPROFILE/HOME 再 import 插件（指针文件在 ~/.dsh/memory-root.json）。
 *    全部根与副本都在系统临时目录；父子进程分离，退出后由父进程清理。
 *    不碰仓库生产文件、不碰真实 memory.db、不留 .mutbak。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const INDEX = path.join(PKG_DIR, 'index.js')

if (process.env.B05_WORKER !== '1') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b05-root-move-'))
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
    stdio: 'inherit',
    env: { ...process.env, B05_WORKER: '1', B05_TMP: tmp },
  })
  const code = await new Promise((resolve) => {
    child.on('error', () => resolve(1))
    child.on('exit', (c) => resolve(c ?? 1))
  })
  let cleanupOk = true
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  } catch (e) {
    cleanupOk = false
    console.log(`❌ 临时目录清理失败：${String(e?.message ?? e)}\n   ${tmp}`)
  }
  if (cleanupOk && fs.existsSync(tmp)) {
    cleanupOk = false
    console.log(`❌ 临时目录仍存在：${tmp}`)
  }
  process.exit(cleanupOk ? code : 1)
}

const TMP = process.env.B05_TMP
if (!TMP || !fs.existsSync(TMP)) {
  console.error('B05 worker: 缺少 B05_TMP（应由父进程创建并传入）')
  process.exit(1)
}
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

const cleanMod = await import(pathToFileURL(INDEX).href)
const { createDbStore } = await import(pathToFileURL(path.join(PKG_DIR, 'db-store.mjs')).href)
const { DatabaseSync } = await import('node:sqlite')
const realSrc = fs.readFileSync(INDEX, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}

const SEED_TEXT = 'b05seedoldroot'
const TARGET_MARKER = 'b05targetonly'
const AFTER_MARKER = 'b05afterrollback'
const POINTER_FILE = path.join(TMP, 'home', '.dsh', 'memory-root.json')

let seq = 0
function tmpPath(tag) {
  seq++
  return path.join(TMP, `${tag}-${seq}`)
}
function freshDir(tag) {
  const d = tmpPath(tag)
  fs.mkdirSync(d, { recursive: true })
  return d
}
function readPointerRoot() {
  try {
    return JSON.parse(fs.readFileSync(POINTER_FILE, 'utf8')).root ?? null
  } catch {
    return null
  }
}
function logFileText(dir) {
  const ld = path.join(dir, 'logs')
  if (!fs.existsSync(ld)) return ''
  return fs
    .readdirSync(ld)
    .filter((f) => f.endsWith('.log'))
    .map((f) => fs.readFileSync(path.join(ld, f), 'utf8'))
    .join('\n')
}
function countRows(file, text) {
  if (!fs.existsSync(file)) return -1
  const db = new DatabaseSync(file)
  try {
    const row = db.prepare('SELECT COUNT(*) AS c FROM logs WHERE text = ?').get(text)
    return Number(row?.c ?? 0)
  } finally {
    db.close()
  }
}
/** 建一个像真的记忆根：state/policy + 真库（含一条 FTS 索引的种子流水）+ logs。 */
function seedRoot(dir, projects = {}) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'policy.md'), '## 给模型的规则\n- b05 测试用规则\n', 'utf8')
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects }, null, 2) + '\n',
    'utf8',
  )
  const s = createDbStore(path.join(dir, 'memory.db'), {}, () => {})
  s.appendLog('seed', SEED_TEXT, { topic: '开发日志', summary: 'b05 种子' })
  s.close()
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'logs', '2026-12-28.log'), '[seed] old root log\n', 'utf8')
  return dir
}

const noop = () => {}
function makeFakeCtx(opts = {}) {
  const routes = []
  const sections = []
  const contexts = []
  const systemPrompt = {
    context: (c) => {
      contexts.push(c)
      return noop
    },
    section: (s) => {
      sections.push(s)
      return noop
    },
  }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => {
      try {
        const d = typeof factory === 'function' ? factory() : undefined
        return typeof d === 'function' ? d : noop
      } catch {
        return noop
      }
    },
    get: (name) =>
      name === 'configEditor' && opts.configEditor ? opts.configEditor : undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger, get: ctx.get }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (r) => {
            routes.push(r)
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
    fiber: opts.configEditor ? { entry: { id: 'b05-test-entry' } } : undefined,
  }
  return { ctx, routes, sections, contexts }
}

function makeReq({ method = 'GET', headers = {}, body = undefined, urlPath = '/' } = {}) {
  let buf
  if (body === undefined) buf = Buffer.alloc(0)
  else if (Buffer.isBuffer(body)) buf = body
  else if (typeof body === 'string') buf = Buffer.from(body, 'utf8')
  else buf = Buffer.from(JSON.stringify(body), 'utf8')
  return {
    method,
    url: urlPath,
    headers: {
      host: '127.0.0.1:7859',
      origin: 'http://127.0.0.1:7859',
      'x-dsh-memory-intent': '1',
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      if (buf.length) yield buf
    },
  }
}
function makeRes() {
  const out = { status: null, payload: null }
  return {
    out,
    res: {
      writeHead(s) {
        out.status = s
      },
      end(t) {
        try {
          out.payload = JSON.parse(t)
        } catch {
          out.payload = { raw: String(t) }
        }
      },
    },
  }
}
async function call(routes, routePath, reqOpts = {}) {
  const route = routes.find((r) => r.path === routePath)
  if (!route) throw new Error('route not captured: ' + routePath)
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}
async function raceCall(routes, routePath, reqOpts = {}, ms = 15000) {
  let timer
  try {
    return await Promise.race([
      call(routes, routePath, reqOpts),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: -1, timeout: true, payload: null }), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
async function waitReady(f, appliedAt) {
  const until = Date.now() + 15000
  for (;;) {
    const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
    const at = Date.parse(st.payload?.health?.checkedAt ?? '')
    if (st.payload?.health?.checked === true && Number.isFinite(at) && at >= appliedAt) return st
    if (Date.now() > until) throw new Error('waitReady timeout (health.checkedAt 未更新)')
    await new Promise((r) => setTimeout(r, 50))
  }
}
function searchPath(q, scope = 'seed') {
  return `/api/dsh-memory/search?q=${encodeURIComponent(q)}&scope=${encodeURIComponent(scope)}`
}
function searchHits(payload) {
  return Array.isArray(payload?.hits) ? payload.hits.length : -1
}
/** 模拟重启：不带 root 配置重新 apply，根目录应完全由指针决定。 */
async function restartRoot(mod) {
  const f2 = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f2.ctx, {})
  const st = await waitReady(f2, appliedAt)
  return { root: st.payload?.root ?? null, dbPath: st.payload?.db?.path ?? null }
}
/** 配置未写入的响应形状与 warning 四要素（A / D 共用）。 */
function assertConfigFailedShape(t, prefix, r, source, target) {
  const p = r.payload ?? {}
  t(`${prefix}1 配置失败响应 200 + ok:true + configWritten:false + needsRestart:true + root=新根`,
    r.status === 200 && p.ok === true && p.configWritten === false &&
      p.needsRestart === true && p.root === target && p.sourceRoot === source &&
      p.dbRebound === true && typeof p.moved === 'number' &&
      typeof p.logsCopied === 'number' && Array.isArray(p.skippedEntries),
    `status=${r.status} body=${JSON.stringify(p).slice(0, 320)}`)
  const w = String(p.warning ?? '')
  t(`${prefix}2 warning 含四要素且明确禁止删除目标目录`,
    w.includes('当前运行继续使用新根') && w.includes('重启会回旧根') &&
      w.includes('请手动改 root') && w.includes('不要删除目标目录') &&
      w.includes(target),
    w.slice(0, 320))
  t(`${prefix}3 响应不含 sourceIntact / 旧文案 / 回滚字段`,
    !('sourceIntact' in p) && !('rolledBack' in p) && !('code' in p) && !('error' in p) &&
      !w.includes('迁移失败') && !w.includes('你的记忆没有动') && !w.includes('回滚'),
    JSON.stringify(Object.keys(p)))
}

// ======================================================================
// 场景函数（干净源码与变异副本共用）
// ======================================================================

/** A：editor.edit 失败 → 不回滚、继续用新根，如实报「部分成功」。 */
async function scenarioA(mod, t) {
  const source = freshDir('a-src')
  seedRoot(source)
  const target = tmpPath('a-dst')

  let f = null
  const obs = {
    calls: 0,
    updaterNext: null,
    midRoot: null,
    midDbPath: null,
    midPointer: null,
    midLogStatus: null,
    midLogOk: false,
  }
  const configEditor = {
    async edit(_entry, updater) {
      obs.calls++
      obs.updaterNext = updater({ root: source, id: 'b05-test-entry' })
      // 此刻迁移已完成、配置尚未写入 —— 先确认「确实切到了新根」，
      // 这样后面的「不回滚」断言才不是恒真。
      const mid = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
      obs.midRoot = mid.payload?.root ?? null
      obs.midDbPath = mid.payload?.db?.path ?? null
      obs.midPointer = readPointerRoot()
      const w = await call(f.routes, '/api/dsh-memory/log', {
        method: 'POST',
        body: { text: TARGET_MARKER, scope: 'seed', topic: '开发日志', summary: '目标库独有' },
      })
      obs.midLogStatus = w.status
      obs.midLogOk = w.payload?.ok === true
      throw new Error('simulated editor.edit failure')
    },
  }
  f = makeFakeCtx({ configEditor })
  const config = { root: source }
  const appliedAt = Date.now()
  mod.apply(f.ctx, config)
  await waitReady(f, appliedAt)
  // 快照必须在 apply 初始化（policy 同步等）之后取，否则会被启动写入误判成改了源根。
  const stateBefore = fs.readFileSync(path.join(source, 'state.json'), 'utf8')
  const policyBefore = fs.readFileSync(path.join(source, 'policy.md'), 'utf8')

  const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: target },
  })
  const p = r.payload ?? {}

  t('A0 前置：editor.edit 真的被调用，且 updater 收到 root=目标', obs.calls === 1 &&
    obs.updaterNext?.root === target, JSON.stringify(obs.updaterNext))
  t('A1 失败前确实已切到新根（/state.root / db.path / 指针都指向目标）',
    obs.midRoot === target && obs.midDbPath === path.join(target, 'memory.db') &&
      obs.midPointer === target,
    JSON.stringify({ root: obs.midRoot, db: obs.midDbPath, pointer: obs.midPointer }))
  t('A2 editor.edit 失败前 /log 可将目标库独有流水写入新库（证明库已切新根）',
    obs.midLogOk === true && obs.midLogStatus === 200, `status=${obs.midLogStatus}`)

  assertConfigFailedShape(t, 'A3', r, source, target)

  // 失败后的运行时状态：不回滚，仍在新根
  const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
  t('A4 失败后 /state.root=新根、db.path=新库且 db.ok；指针仍指向新根',
    st.payload?.root === target &&
      st.payload?.db?.path === path.join(target, 'memory.db') &&
      st.payload?.db?.ok === true && readPointerRoot() === target,
    JSON.stringify({ root: st.payload?.root, db: st.payload?.db?.path,
      ok: st.payload?.db?.ok, pointer: readPointerRoot() }))

  const sOld = await call(f.routes, '/api/dsh-memory/search', {
    method: 'GET',
    urlPath: searchPath(SEED_TEXT),
  })
  const sMarker = await call(f.routes, '/api/dsh-memory/search', {
    method: 'GET',
    urlPath: searchPath(TARGET_MARKER),
  })
  t('A5 新根可见：种子流水与 editor.edit 期间写入的目标库独有流水都可检索（落在新根）',
    sOld.status === 200 && searchHits(sOld.payload) >= 1 &&
      sMarker.status === 200 && searchHits(sMarker.payload) >= 1 &&
      countRows(path.join(target, 'memory.db'), TARGET_MARKER) === 1,
    `seed=${searchHits(sOld.payload)} marker=${searchHits(sMarker.payload)} ` +
      `tgtRows=${countRows(path.join(target, 'memory.db'), TARGET_MARKER)}`)

  t('A6 源根 state.json / policy.md 逐字节未变、目标库存在',
    fs.readFileSync(path.join(source, 'state.json'), 'utf8') === stateBefore &&
      fs.readFileSync(path.join(source, 'policy.md'), 'utf8') === policyBefore &&
      fs.existsSync(path.join(target, 'memory.db')))

  // 失败后继续写：必须落新根
  const w2 = await call(f.routes, '/api/dsh-memory/log', {
    method: 'POST',
    body: { text: AFTER_MARKER, scope: 'seed', topic: '开发日志', summary: '配置失败后写入' },
  })
  const sAfter = await call(f.routes, '/api/dsh-memory/search', {
    method: 'GET',
    urlPath: searchPath(AFTER_MARKER),
  })
  t('A7 失败后 /log 写入成功、新根可检索，且确实落在新库（不在旧库）',
    w2.status === 200 && w2.payload?.ok === true && searchHits(sAfter.payload) >= 1 &&
      countRows(path.join(target, 'memory.db'), AFTER_MARKER) === 1 &&
      countRows(path.join(source, 'memory.db'), AFTER_MARKER) === 0,
    `status=${w2.status} hits=${searchHits(sAfter.payload)} ` +
      `tgtRows=${countRows(path.join(target, 'memory.db'), AFTER_MARKER)} ` +
      `srcRows=${countRows(path.join(source, 'memory.db'), AFTER_MARKER)}`)

  t('A8 日志落点仍在新根：root-move-config-failed 写在新根、不在旧根',
    logFileText(target).includes('root-move-config-failed') &&
      !logFileText(source).includes('root-move-config-failed'),
    `src=${logFileText(source).includes('root-move-config-failed')} tgt=${logFileText(target).includes('root-move-config-failed')}`)

  const restarted = await restartRoot(mod)
  t('A9 模拟重启（无 root 配置，走指针）：解析出的根目录与数据库仍是新根',
    restarted.root === target && restarted.dbPath === path.join(target, 'memory.db'),
    JSON.stringify(restarted))

  const afterFail = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: 'relative-not-absolute' },
  })
  t('A10 editor 失败后 rootMoveInFlight 已复位（后续请求不再 409 ROOT_MOVE_IN_PROGRESS）',
    afterFail.status === 400 && afterFail.payload?.code !== 'ROOT_MOVE_IN_PROGRESS',
    `status=${afterFail.status} code=${afterFail.payload?.code}`)
}

/** B：正常无故障迁移路径不变。 */
async function scenarioB(mod, t) {
  const source = freshDir('b-src')
  seedRoot(source)
  const target = tmpPath('b-dst')

  const obs = { calls: 0, updaterNext: null }
  const configEditor = {
    async edit(_entry, updater) {
      obs.calls++
      obs.updaterNext = updater({ root: source, id: 'b05-test-entry' })
      return {}
    },
  }
  const f = makeFakeCtx({ configEditor })
  const config = { root: source }
  const appliedAt = Date.now()
  mod.apply(f.ctx, config)
  await waitReady(f, appliedAt)

  const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: target },
  })
  const p = r.payload ?? {}
  t('B1 正常迁移仍 200 + ok:true + saved:true + configWritten !== false + root=目标 + dbRebound:true',
    r.status === 200 && p.ok === true && p.saved === true && p.configWritten !== false &&
      p.root === target && p.dbRebound === true,
    `status=${r.status} body=${JSON.stringify(p).slice(0, 240)}`)
  t('B2 正常迁移 editor.edit 被调用一次且 root=目标',
    obs.calls === 1 && obs.updaterNext?.root === target,
    JSON.stringify(obs.updaterNext))

  const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
  t('B3 正常迁移后 /state.root、db.path、指针都指向新根',
    st.payload?.root === target &&
      st.payload?.db?.path === path.join(target, 'memory.db') &&
      readPointerRoot() === target,
    JSON.stringify({
      root: st.payload?.root,
      db: st.payload?.db?.path,
      pointer: readPointerRoot(),
    }))
  const s = await call(f.routes, '/api/dsh-memory/search', {
    method: 'GET',
    urlPath: searchPath(SEED_TEXT),
  })
  t('B4 新根可检索到种子流水', s.status === 200 && searchHits(s.payload) >= 1,
    `status=${s.status} hits=${searchHits(s.payload)}`)
  t('B5 源目录没有被删除（迁移只复制）',
    fs.existsSync(path.join(source, 'state.json')) &&
      fs.existsSync(path.join(source, 'memory.db')))
  const restarted = await restartRoot(mod)
  t('B6 模拟重启（无 root 配置，走指针）：解析出的根目录与数据库是新根',
    restarted.root === target && restarted.dbPath === path.join(target, 'memory.db'),
    JSON.stringify(restarted))
}

/** C：C27 守卫仍先于迁移生效，且不会破坏之后的合法迁移。 */
async function scenarioC(mod, t) {
  const ws = freshDir('c-ws')
  fs.mkdirSync(path.join(ws, 'nested'), { recursive: true })
  const source = freshDir('c-src')
  seedRoot(source, {
    Ws: {
      name: 'Ws',
      dir: path.join(source, 'Ws'),
      cwd: ws,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  })
  const obs = { calls: 0 }
  const configEditor = {
    async edit(_entry, updater) {
      obs.calls++
      return {}
    },
  }
  const f = makeFakeCtx({ configEditor })
  const config = { root: source }
  const appliedAt = Date.now()
  mod.apply(f.ctx, config)
  await waitReady(f, appliedAt)

  const wsBefore = fs.readdirSync(ws).sort().join('|')
  const target = path.join(ws, 'nested', 'root')
  const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: target },
  })
  const p = r.payload ?? {}
  t('C1 目标落在已登记工作区内仍被 C27 直接拒绝（400 + code + 不套迁移失败文案）',
    r.status === 400 && p.ok === false && p.code === 'TARGET_IN_REGISTERED_WORKSPACE' &&
      String(p.error ?? '').includes('工作区') && String(p.error ?? '').includes('硬约束 14') &&
      !String(p.error ?? '').includes('迁移失败'),
    `status=${r.status} code=${p.code} error=${String(p.error ?? '').slice(0, 160)}`)
  t('C2 被拒时 editor.edit 一次都没调用、指针仍指旧根、/state.root 仍旧根',
    obs.calls === 0 && readPointerRoot() === source &&
      (await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })).payload?.root === source,
    `calls=${obs.calls} pointer=${readPointerRoot()}`)
  t('C3 被拒时目标目录没有产生记忆文件 / 哨兵、工作区清单未变',
    !fs.existsSync(path.join(target, 'memory.db')) &&
      !fs.existsSync(path.join(target, 'policy.md')) &&
      !fs.existsSync(path.join(target, '.dsh-migrate-in-progress')) &&
      fs.readdirSync(ws).sort().join('|') === wsBefore)

  // 守卫不能把路由弄坏：同一实例紧接着的合法目标仍能迁移成功
  const dst = tmpPath('c-dst')
  const rOk = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: dst },
  })
  t('C4 C27 拒绝后合法目标仍可迁移：200 + ok:true + root=目标 + editor 被调用',
    rOk.status === 200 && rOk.payload?.ok === true && rOk.payload?.root === dst &&
      obs.calls === 1,
    `status=${rOk.status} body=${JSON.stringify(rOk.payload)?.slice(0, 200)} calls=${obs.calls}`)
}

/** D：editor / entry 缺失的配置失败路径，与 A 返回同一形状。 */
async function scenarioD(mod, t) {
  const source = freshDir('d-src')
  seedRoot(source)
  const target = tmpPath('d-dst')

  // 不传 configEditor → ctx.get('configEditor') === undefined、ctx.fiber === undefined
  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root: source })
  await waitReady(f, appliedAt)

  const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: target },
  })
  assertConfigFailedShape(t, 'D', r, source, target)

  const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
  t('D4 editor/entry 缺失后 /state.root、db.path、指针都指向新根',
    st.payload?.root === target &&
      st.payload?.db?.path === path.join(target, 'memory.db') &&
      st.payload?.db?.ok === true && readPointerRoot() === target,
    JSON.stringify({ root: st.payload?.root, db: st.payload?.db?.path,
      ok: st.payload?.db?.ok, pointer: readPointerRoot() }))

  const w = await call(f.routes, '/api/dsh-memory/log', {
    method: 'POST',
    body: { text: AFTER_MARKER, scope: 'seed', topic: '开发日志', summary: 'editor 缺失后写入' },
  })
  const s = await call(f.routes, '/api/dsh-memory/search', {
    method: 'GET',
    urlPath: searchPath(AFTER_MARKER),
  })
  t('D5 editor/entry 缺失后继续 /log 写入落新根并可检索',
    w.status === 200 && w.payload?.ok === true && searchHits(s.payload) >= 1 &&
      countRows(path.join(target, 'memory.db'), AFTER_MARKER) === 1 &&
      countRows(path.join(source, 'memory.db'), AFTER_MARKER) === 0,
    `status=${w.status} hits=${searchHits(s.payload)}`)

  const restarted = await restartRoot(mod)
  t('D6 模拟重启（走指针）：解析出的根目录与数据库是新根',
    restarted.root === target && restarted.dbPath === path.join(target, 'memory.db'),
    JSON.stringify(restarted))
}

// ======================================================================
// 正式运行：干净源码
// ======================================================================
console.log('=== B05/R01 /root/move：配置写失败不回滚、继续用新根并如实警告 ===')
for (const scenario of [scenarioA, scenarioB, scenarioC, scenarioD]) {
  try {
    await scenario(cleanMod, check)
  } catch (e) {
    check(`场景 ${scenario.name} 执行异常`, false, String(e?.stack ?? e))
  }
}
console.log(`  （干净源码阶段：${pass} 通过 / ${fail} 失败）`)

// ======================================================================
// 变异自证（临时目录源码副本，每个变异至少让 1 条断言变红）
// ======================================================================
const MUTATIONS = [
  {
    name: 'M1',
    desc: 'editor.edit 失败抛进外层 catch（回到旧 bug：400 + sourceIntact:true）→ 场景 A 变红',
    scenario: scenarioA,
    edits: [
      {
        from: '            } catch (configError) {\n',
        to: '            } catch (configError) {\n              throw configError\n',
      },
    ],
  },
  {
    name: 'M2',
    desc: 'warning 删掉「不要删除目标目录」→ 场景 A/D 的四要素断言变红',
    scenario: scenarioA,
    edits: [
      {
        from: '              `⚠️ 不要删除目标目录，里面有迁移后写入的数据。`,\n',
        to: "              '',\n",
      },
    ],
  },
  {
    name: 'M3',
    desc: '配置失败时把根目录指针写回旧根（半截回滚）→ 场景 A 的指针 / 重启断言变红',
    scenario: scenarioA,
    edits: [
      {
        from: '            } catch (configError) {\n',
        to: '            } catch (configError) {\n              writePointer(sourceRoot)\n',
      },
    ],
  },
  {
    name: 'M4',
    desc: 'configWritten 误报为 true → 场景 A/D 的响应形状断言变红',
    scenario: scenarioA,
    edits: [
      {
        from: '                configWritten: false,\n',
        to: '                configWritten: true,\n',
      },
    ],
  },
  {
    name: 'M5',
    desc: '去掉 /root/move 的 C27 预检查 → 场景 C 的 code / 直拒文案断言变红',
    scenario: scenarioC,
    edits: [
      {
        from: '              await store.assertRootTargetOutsideWorkspaces(target)\n',
        to: '              void 0\n',
      },
    ],
  },
  {
    name: 'M6',
    desc: '正常路径跳过 editor.edit 调用 → 场景 B 的 editor 调用断言变红',
    scenario: scenarioB,
    edits: [
      {
        from: '              await editor.edit(entry, (current) => ({ ...current, root: target }))\n',
        to: '              void 0\n',
      },
    ],
  },
  {
    name: 'M7',
    desc: '配置失败诊断改名（丢 root-move-config-failed）→ 场景 A 的日志落点断言变红',
    scenario: scenarioA,
    edits: [
      {
        from: "              diag('root-move-config-failed', {\n",
        to: "              diag('root-move-config-renamed', {\n",
      },
    ],
  },
]

let mutCounter = 0
async function makeMutantMod(edits) {
  mutCounter++
  const pkgMut = path.join(TMP, `mut-pkg-${mutCounter}`)
  fs.mkdirSync(pkgMut, { recursive: true })
  for (const f of fs.readdirSync(PKG_DIR)) {
    if (/\.(mjs|js|json)$/.test(f)) {
      fs.copyFileSync(path.join(PKG_DIR, f), path.join(pkgMut, f))
    }
  }
  const indexPath = path.join(pkgMut, 'index.js')
  let src = fs.readFileSync(indexPath, 'utf8')
  for (const edit of edits) {
    const n = src.split(edit.from).length - 1
    if (n !== 1) {
      throw new Error(`变异锚点出现 ${n} 次（需且仅需 1 次）：${edit.from.slice(0, 90)}`)
    }
    src = src.replace(edit.from, edit.to)
  }
  fs.writeFileSync(indexPath, src, 'utf8')
  return import(pathToFileURL(indexPath).href + `?mut=${mutCounter}`)
}

console.log('\n=== 变异自证（临时副本源码，每个变异至少让 1 条断言变红）===')
for (const mut of MUTATIONS) {
  const errs = []
  let built = true
  try {
    const mMod = await makeMutantMod(mut.edits)
    const record = (label, ok, detail = '') => {
      if (!ok) errs.push(`${label}${detail ? ' — ' + detail : ''}`)
    }
    try {
      await mut.scenario(mMod, record)
    } catch (e) {
      errs.push('场景异常：' + String(e?.message ?? e))
    }
  } catch (e) {
    built = false
    errs.push('变异构建失败：' + String(e?.message ?? e))
  }
  const caught = built && errs.length >= 1
  check(
    `${mut.name} ${mut.desc} → 红 ${errs.length} 条` +
      (errs.length > 0 ? `（例：${errs[0].slice(0, 120)}）` : ' ← 变异存活'),
    caught,
    built ? '' : errs[0],
  )
  if (caught) {
    console.log(`  ✅ ${mut.name} 已杀死：红 ${errs.length} 条（例：${errs[0].slice(0, 110)}）`)
  }
}

check('生产 index.js 未被本次变异改动', fs.readFileSync(INDEX, 'utf8') === realSrc)

const leftovers = fs.readdirSync(TMP).filter((f) => f.endsWith('.mutbak'))
check('临时目录无 .mutbak 残留', leftovers.length === 0, JSON.stringify(leftovers))

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：\n' + bad.map((b) => '  - ' + b).join('\n'))
}
process.exit(fail === 0 ? 0 : 1)
