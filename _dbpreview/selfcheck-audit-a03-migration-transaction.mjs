/**
 * A03 迁移事务化回归（2026-12-28 新增）。
 *
 * 守 4 个缺口（2026-12-27 审计 A03）：
 *   ① migrateRoot 的 state 读改写不在 serialize 内 → 并发 registerProject /
 *      scope 改名写回会被迁移的旧 state 快照覆盖；
 *   ② 窗口重放在 setRoot + writePointer 之后 → 切指针后崩溃丢 pendingReplay；
 *   ③ 窗口只缓冲 DB 三类写：标记通道 log、/memory append、writeHeartbeat 不缓冲；
 *   ④ 其他写路由（scope delete/rename、purge、entry/*、enhancements）窗口内不拦。
 *
 * 覆盖（clean 源码阶段）：
 *   1 正常 /root/move 不回归：200、/state、指针、目标库、源目录逐字节未变、
 *     迁移中途 /log 被 flush 进新库、journal 清掉；
 *   2 窗口缓冲完整性（写发生在快照之后，前置断言目标库**没有**这些写）：
 *     /log、标记通道 log、/memory append 被重放进新库；窗口内 /heartbeat、
 *     /scope/rename、/scope/delete/delete、/entry/status、/purge 返回 409，
 *     /memory review 返回迁移中错误；
 *   3 并发 registerProject + serialize 状态写不丢（迁移期间排队，不覆盖新根 state）；
 *   4 指针切换后崩溃（子进程写完 journal + 指针直接退出）→ 重启从 journal 补齐；
 *     恢复两次（中间把 journal 放回去）不产生重复行；
 *   5 rebind 失败（提交钩子返回 false）→ 旧根、旧指针、旧库保持可用；
 *   6 源码纪律：journal 只在切指针前落盘、rebind 与重放之间没有 await。
 *
 * 变异自证 M1–M8：在临时目录副本上改 index.js，每个变异至少让一条断言变红。
 * 结束清理临时目录；不残留 .mutbak；不改生产文件；不碰真实记忆根。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const SELF = fileURLToPath(import.meta.url)
const HERE = path.dirname(SELF)
const REPO = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const INDEX_FILE = path.join(PKG_DIR, 'index.js')

const JOURNAL_NAME = '.dsh-migrate-journal.json'
const SEED_TEXT = 'a03seedrootlog'
const MID_LOG = 'a03midmigrationlog'
const LOG_TEXT = 'a03windowlog'
const MARKER_TEXT = 'a03markerchannellog'
const APPEND_TEXT = 'a03memoryappend'
const CRASH_LOG = 'a03crashlog'
const CRASH_ARCHIVE = 'a03crasharchive'
const CRASH_EMOTION = 'a03crashemotion'
const CONCURRENT_ROOT = 'a03concurrentroot'
const MARKER_STATE_KEY = '__a03_marker_state__'
const SLOW_FILES = 500
const SLOW_BYTES = 32 * 1024

const ROLE = process.env.A03_ROLE || ''
let dbMod = null

// ======================================================================
// 通用小工具
// ======================================================================
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function failNow(message) {
  console.error(message)
  process.exit(2)
}

function setupHome(home) {
  process.env.USERPROFILE = home
  process.env.HOME = home
  fs.mkdirSync(home, { recursive: true })
  process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'
}

function readPointerAt(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, '.dsh', 'memory-root.json'), 'utf8')).root ?? null
  } catch {
    return null
  }
}

function readStateAt(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
}

function countRows(dbFile, sql, ...params) {
  const db = new DatabaseSync(dbFile)
  try {
    return Number(db.prepare(sql).get(...params)?.c ?? 0)
  } finally {
    db.close()
  }
}

const countLog = (file, text) => countRows(file, 'SELECT COUNT(*) c FROM logs WHERE text=?', text)
const countArchive = (file, text) => countRows(file, 'SELECT COUNT(*) c FROM archive WHERE text=?', text)
const countArchiveLike = (file, text) =>
  countRows(file, 'SELECT COUNT(*) c FROM archive WHERE text LIKE ?', `%${text}%`)
const countEmotion = (file, quote) => countRows(file, 'SELECT COUNT(*) c FROM emotion WHERE quote=?', quote)

function seedRoot(dir, projects = {}) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'policy.md'), '## 给模型的规则\n- a03 测试用规则\n', 'utf8')
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects }, null, 2) + '\n',
    'utf8',
  )
  const s = dbMod.createDbStore(path.join(dir, 'memory.db'), {}, () => {})
  s.appendLog('seed', SEED_TEXT, { topic: '开发日志', summary: 'a03 种子' })
  s.close()
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'logs', '2026-12-28.log'), '[a03] old root log\n', 'utf8')
}

/** 往根下塞一个「最后才复制」的大目录，保证快照之后还有足够时间做窗口内写入。 */
function addSlowDir(root) {
  const d = path.join(root, 'zzslow-a03')
  fs.mkdirSync(d, { recursive: true })
  const buf = Buffer.alloc(SLOW_BYTES, 0x78)
  for (let i = 0; i < SLOW_FILES; i++) {
    fs.writeFileSync(path.join(d, `f${i}.dat`), buf)
  }
  return path.join(d, 'f0.dat')
}

async function waitForFile(file, ms = 20000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (fs.existsSync(file)) return true
    await sleep(2)
  }
  return fs.existsSync(file)
}

function openStore(dbFile) {
  const s = dbMod.createDbStore(dbFile, {}, () => {})
  s.open()
  return s
}

const noop = () => {}

function makeFakeCtx(opts = {}) {
  const routes = []
  const events = {}
  const sections = []
  const contexts = []
  let commandsCfg = null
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
    on: (name, handler) => {
      ;(events[name] ||= []).push(handler)
      return noop
    },
    effect: (factory) => {
      try {
        const d = typeof factory === 'function' ? factory() : undefined
        return typeof d === 'function' ? d : noop
      } catch {
        return noop
      }
    },
    get: (name) => (name === 'configEditor' && opts.configEditor ? opts.configEditor : undefined),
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
      if (names.includes('commands')) {
        injected.commands = {
          register: (cfg) => {
            commandsCfg = cfg
            return noop
          },
        }
      }
      if (names.includes('agents')) injected.agents = { list: () => [] }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: opts.configEditor ? { entry: { id: 'a03-test-entry' } } : undefined,
  }
  return { ctx, routes, events, sections, contexts, getCommand: () => commandsCfg }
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

async function raceCall(routes, routePath, reqOpts = {}, ms = 30000) {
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
    await sleep(40)
  }
}

// ======================================================================
// 场景 1：正常 /root/move 不回归 + 迁移中途 /log 被 flush 进新库
// ======================================================================
async function scenarioNormalRoute(m, t, env) {
  const source = env.freshDir('normal-src')
  const work = env.freshDir('normal-work')
  const projDir = path.join(source, 'proj')
  fs.mkdirSync(projDir, { recursive: true })
  seedRoot(source, {
    proj: { name: 'proj', dir: projDir, cwd: work, createdAt: '2026-01-01T00:00:00.000Z' },
  })
  addSlowDir(source)
  const target = env.tmpPath('normal-dst')
  const editor = {
    calls: 0,
    next: null,
    async edit(_entry, updater) {
      this.calls++
      this.next = updater({ root: source })
      return {}
    },
  }
  const f = makeFakeCtx({ configEditor: editor })
  const appliedAt = Date.now()
  m.apply(f.ctx, { root: source })
  await waitReady(f, appliedAt)
  const stateBefore = fs.readFileSync(path.join(source, 'state.json'), 'utf8')
  const policyBefore = fs.readFileSync(path.join(source, 'policy.md'), 'utf8')

  const probe = m.createStore({ root: source })
  const migrating = raceCall(
    f.routes,
    '/api/dsh-memory/root/move',
    { method: 'POST', body: { root: target } },
    60000,
  )
  const snap = path.join(target, 'memory.db')
  t('1 前置：目标库快照在迁移中生成', await waitForFile(snap))
  t(
    '1 前置：/log 发出前迁移窗口仍打开（写会被缓冲）',
    probe.__testWindow.isOpen() === true,
    '迁移太快，窗口已关 —— 下面的中途写不能证明 flush',
  )
  const wr = await call(f.routes, '/api/dsh-memory/log', {
    method: 'POST',
    body: { text: MID_LOG, scope: 'seed', topic: '开发日志', summary: 'a03 mid', keywords: 'A03' },
  })
  t('1 中途 /log 成功写旧库', wr.status === 200 && wr.payload?.ok === true, `status=${wr.status}`)

  const r = await migrating
  const p = r.payload ?? {}
  t(
    '1 /root/move 正常返回 200 + ok + root=目标 + dbRebound + saved',
    r.status === 200 && p.ok === true && p.root === target && p.dbRebound === true && p.saved === true &&
      editor.calls === 1 && editor.next?.root === target,
    `status=${r.status} body=${JSON.stringify(p).slice(0, 200)}`,
  )
  const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
  t(
    '1 迁移后 /state.root 与 db.path 指向新根',
    st.payload?.root === target && st.payload?.db?.path === path.join(target, 'memory.db'),
    JSON.stringify({ root: st.payload?.root, db: st.payload?.db?.path }),
  )
  t('1 指针指向新根', env.readPointer() === target, `pointer=${env.readPointer()}`)
  const targetDb = path.join(target, 'memory.db')
  t('1 新库有种子流水', countLog(targetDb, SEED_TEXT) === 1)
  t('1 迁移中途的 /log 已进新库（flush/重放生效）', countLog(targetDb, MID_LOG) === 1,
    `rows=${countLog(targetDb, MID_LOG)}`)
  t('1 旧库仍保留中途那条（写穿）', countLog(path.join(source, 'memory.db'), MID_LOG) === 1)
  t('1 新根 state 含项目且 dir 已重定位到目标根',
    (() => {
      const s = readStateAt(target)
      const dir = s.projects?.proj?.dir ?? ''
      return Boolean(s.projects?.proj) && path.resolve(dir).toLowerCase().startsWith(path.resolve(target).toLowerCase())
    })(),
    JSON.stringify(readStateAt(target).projects))
  t('1 源根 state.json / policy.md 逐字节未变',
    fs.readFileSync(path.join(source, 'state.json'), 'utf8') === stateBefore &&
      fs.readFileSync(path.join(source, 'policy.md'), 'utf8') === policyBefore)
  t('1 迁移后目标根无 journal 残留', !fs.existsSync(path.join(target, JOURNAL_NAME)))
  t('1 迁移后窗口已关', probe.__testWindow.isOpen() === false)
}

// ======================================================================
// 场景 2：窗口缓冲完整性 + 写路由 409（全部写在快照之后）
// ======================================================================
async function scenarioWindowBuffering(m, t, env) {
  const source = env.freshDir('win-src')
  const work = env.freshDir('win-work')
  const projDir = path.join(source, 'proj')
  fs.mkdirSync(projDir, { recursive: true })
  seedRoot(source, {
    proj: { name: 'proj', dir: projDir, cwd: work, createdAt: '2026-01-01T00:00:00.000Z' },
  })
  addSlowDir(source)
  const target = env.tmpPath('win-dst')
  const f = makeFakeCtx()
  const appliedAt = Date.now()
  m.apply(f.ctx, { root: source })
  await waitReady(f, appliedAt)

  const storeW = m.createStore({ root: source })
  const w = storeW.__testWindow
  w.begin()
  const snap = path.join(target, 'memory.db')
  const migrating = storeW.migrateRoot(target, () => {})
  t('2 前置：快照已生成', await waitForFile(snap))
  t('2 前置：迁移窗口打开', w.isOpen() === true, '迁移太快，窗口已关')
  try {
    // ---- 缓冲路径：/log ----
    const rLog = await call(f.routes, '/api/dsh-memory/log', {
      method: 'POST',
      body: { text: LOG_TEXT, scope: 'proj', topic: '开发日志', summary: 'a03 win', keywords: 'A03' },
    })
    t('2 /log 窗口内成功（写旧库 + 记账）', rLog.status === 200 && rLog.payload?.ok === true)

    // ---- 缓冲路径：标记通道 log（assistant/message 事件）----
    const markerBody = `a03 正文\n<!--mem-log topic=开发日志 summary=A03标记 keywords=A03\n${MARKER_TEXT}\n-->`
    const session = { id: 'session-a03-window', header: { cwd: work } }
    const event = {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: markerBody }] }, turn: 1, step: 1 },
    }
    for (const handler of f.events['session/event'] ?? []) {
      try {
        await handler(session, event)
      } catch {
        /* 其它监听器失败不影响本场景 */
      }
    }
    t(
      '2 标记通道 log 窗口内已写旧库',
      countLog(path.join(source, 'memory.db'), MARKER_TEXT) === 1,
      `rows=${countLog(path.join(source, 'memory.db'), MARKER_TEXT)}`,
    )

    // ---- 缓冲路径：/memory append ----
    const cmd = f.getCommand()
    t('2 捕获到 /memory 命令处理器', typeof cmd?.handler === 'function')
    let appendRes = null
    if (typeof cmd?.handler === 'function') {
      appendRes = await cmd.handler({
        rawInput: `append ${APPEND_TEXT}`,
        agent: { session: { header: { cwd: work } } },
      })
    }
    t('2 /memory append 窗口内成功', appendRes?.kind === 'success', JSON.stringify(appendRes))
    t(
      '2 /memory append 已写旧库',
      countLog(path.join(source, 'memory.db'), APPEND_TEXT) === 1,
      `rows=${countLog(path.join(source, 'memory.db'), APPEND_TEXT)}`,
    )

    // ---- 拒绝路径：窗口内会直接改库/配置的写必须 409 ----
    const hbBefore = fs.readFileSync(path.join(source, 'policy.md'), 'utf8')
    const hb = await call(f.routes, '/api/dsh-memory/heartbeat', {
      method: 'POST',
      body: { text: '大肥鱼真可爱！' },
    })
    t('2 窗口内 /heartbeat 返回 409 且 policy.md 未变',
      hb.status === 409 && hb.payload?.code === 'ROOT_MOVE_IN_PROGRESS' &&
        fs.readFileSync(path.join(source, 'policy.md'), 'utf8') === hbBefore,
      `status=${hb.status} body=${JSON.stringify(hb.payload).slice(0, 120)}`)

    const rename = await call(f.routes, '/api/dsh-memory/scope/rename', {
      method: 'POST',
      body: { from: 'seed', to: 'renamed-a03' },
    })
    t('2 窗口内 /scope/rename 返回 409', rename.status === 409 && rename.payload?.code === 'ROOT_MOVE_IN_PROGRESS',
      `status=${rename.status}`)

    const del = await call(f.routes, '/api/dsh-memory/scope/delete/delete', {
      method: 'POST',
      body: { scope: 'seed' },
    })
    t('2 窗口内 /scope/delete/delete 返回 409', del.status === 409 && del.payload?.code === 'ROOT_MOVE_IN_PROGRESS',
      `status=${del.status} body=${JSON.stringify(del.payload).slice(0, 100)}`)

    const entry = await call(f.routes, '/api/dsh-memory/entry/status', {
      method: 'POST',
      body: { id: 1, table: 'rules', status: 'stale' },
    })
    t('2 窗口内 /entry/status 返回 409', entry.status === 409 && entry.payload?.code === 'ROOT_MOVE_IN_PROGRESS',
      `status=${entry.status}`)

    const purge = await call(f.routes, '/api/dsh-memory/purge', {
      method: 'POST',
      body: { table: 'logs', statuses: ['deleted'], confirm: true },
    })
    t('2 窗口内 /purge 返回 409', purge.status === 409 && purge.payload?.code === 'ROOT_MOVE_IN_PROGRESS',
      `status=${purge.status}`)

    let reviewRes = null
    if (typeof cmd?.handler === 'function') {
      reviewRes = await cmd.handler({ rawInput: 'review emotion:1 retract', agent: { session: { header: { cwd: work } } } })
    }
    t('2 窗口内 /memory review 被拒（提示迁移中）',
      reviewRes?.kind === 'error' && String(reviewRes?.text ?? '').includes('迁移'),
      JSON.stringify(reviewRes))

    t('2 窗口缓冲账本已累计（log/标记/append/archive）', w.pending() >= 3, `pending=${w.pending()}`)

    await migrating
    const targetDb = path.join(target, 'memory.db')
    // ★ 前置：这些写确实不在快照里（否则后面的「新库里有」不能证明重放）
    t(
      '2 前置：快照里没有窗口内的 /log、标记 log、append（证明测的是重放）',
      countLog(targetDb, LOG_TEXT) === 0 && countLog(targetDb, MARKER_TEXT) === 0 &&
        countLog(targetDb, APPEND_TEXT) === 0,
      JSON.stringify({
        log: countLog(targetDb, LOG_TEXT),
        marker: countLog(targetDb, MARKER_TEXT),
        append: countLog(targetDb, APPEND_TEXT),
      }),
    )
    t('2 指针已切到新根', env.readPointer() === target, `pointer=${env.readPointer()}`)
    t('2 切指针后 journal 已落盘', fs.existsSync(path.join(target, JOURNAL_NAME)))

    const newDb = openStore(targetDb)
    const rep = w.end(newDb, true)
    newDb.close()
    t('2 关窗重放无失败', rep.failed === 0, JSON.stringify(rep))
    t('2 重放账已清空', w.pending() === 0)
    t('2 新库有窗口内 /log', countLog(targetDb, LOG_TEXT) === 1)
    t('2 新库有标记通道 log', countLog(targetDb, MARKER_TEXT) === 1,
      `rows=${countLog(targetDb, MARKER_TEXT)}`)
    t('2 新库有 /memory append', countLog(targetDb, APPEND_TEXT) === 1)
    t('2 新库有窗口内 assistant 原文', countArchiveLike(targetDb, MARKER_TEXT) >= 1)
    t('2 旧库也保留窗口内的写（写穿）',
      countLog(path.join(source, 'memory.db'), LOG_TEXT) === 1 &&
        countLog(path.join(source, 'memory.db'), MARKER_TEXT) === 1 &&
        countLog(path.join(source, 'memory.db'), APPEND_TEXT) === 1)
    t('2 重放成功后 journal 已删除', !fs.existsSync(path.join(target, JOURNAL_NAME)))
  } finally {
    try {
      if (w.isOpen()) w.discard()
    } catch {
      /* 清理失败不影响判定 */
    }
  }
}

// ======================================================================
// 场景 3：并发 registerProject + serialize 状态写不丢
// ======================================================================
async function scenarioConcurrentState(m, t, env) {
  const source = env.freshDir('conc-src')
  const slowProjDir = path.join(source, 'slowproj')
  fs.mkdirSync(slowProjDir, { recursive: true })
  seedRoot(source, {
    slowproj: { name: 'slowproj', dir: slowProjDir, cwd: 'C:\\fake-a03', createdAt: '2026-01-01T00:00:00.000Z' },
  })
  addSlowDir(source)
  const target = env.tmpPath('conc-dst')
  const store = m.createStore({ root: source })
  const migrating = store.migrateRoot(target, () => {})
  t('3 前置：快照已生成', await waitForFile(path.join(target, 'memory.db')))
  const cwd = env.freshDir('conc-work-a03')
  const regP = store.registerProject(cwd)
  const markerP = store.serialize(async () => {
    const st = await store.readState()
    st.projects[MARKER_STATE_KEY] = {
      name: MARKER_STATE_KEY,
      dir: path.join(store.root, MARKER_STATE_KEY),
      cwd: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    }
    await store.writeState(st)
    return 'marker-written'
  })
  let migrateResult = null
  try {
    migrateResult = await migrating
  } catch (e) {
    t('3 迁移完成（不抛错）', false, String(e?.message ?? e))
  }
  const reg = await regP
  await markerP
  t('3 迁移成功切根', migrateResult?.root === target)
  const state = readStateAt(target)
  t('3 并发的 registerProject 没被旧 state 快照覆盖',
    Boolean(reg?.key) && Boolean(state.projects?.[reg.key]),
    JSON.stringify({ key: reg?.key, keys: Object.keys(state.projects ?? {}) }))
  t('3 并发的 serialize 状态写没被覆盖', Boolean(state.projects?.[MARKER_STATE_KEY]),
    JSON.stringify(Object.keys(state.projects ?? {})))
}

// ======================================================================
// 场景 4：指针切换后崩溃 → journal 恢复（含幂等：恢复两次不重复）
// ======================================================================
function phaseEnv(base, pkgDir, home, extra = {}) {
  return {
    ...process.env,
    A03_ROLE: extra.role ?? '',
    A03_PKG: pkgDir,
    A03_HOME: home,
    A03_SRC: extra.src ?? '',
    A03_DST: extra.dst ?? '',
  }
}

async function scenarioCrashRecovery(m, t, env, pkgDir) {
  const base = env.freshDir('crash-base')
  const home = path.join(base, 'home')
  fs.mkdirSync(home, { recursive: true })
  const src = path.join(base, 'src')
  const dst = path.join(base, 'dst')
  seedRoot(src, {})
  addSlowDir(src)
  const n = spawnSync(process.execPath, [SELF], {
    encoding: 'utf8',
    env: phaseEnv(base, pkgDir, home, { role: 'phase-crash', src, dst }),
  })
  t('4 phase-crash 退出码 0', n.status === 0, `status=${n.status}\n${(n.stderr || '').slice(-500)}`)
  let crashOut = null
  try {
    crashOut = JSON.parse(String(n.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}')
  } catch {
    crashOut = {}
  }
  t('4 崩溃前：窗口内有 3 条待重放写', crashOut.pending === 3, JSON.stringify(crashOut))
  t('4 崩溃前：指针已切到新根', readPointerAt(home) === dst, `pointer=${readPointerAt(home)}`)
  const dstDb = path.join(dst, 'memory.db')
  t('4 崩溃前：journal 已落盘', fs.existsSync(path.join(dst, JOURNAL_NAME)))
  t(
    '4 前置：崩溃时窗口内的写不在新库快照里',
    countLog(dstDb, CRASH_LOG) === 0 && countArchive(dstDb, CRASH_ARCHIVE) === 0 &&
      countEmotion(dstDb, CRASH_EMOTION) === 0,
    JSON.stringify({
      log: countLog(dstDb, CRASH_LOG),
      archive: countArchive(dstDb, CRASH_ARCHIVE),
      emotion: countEmotion(dstDb, CRASH_EMOTION),
    }),
  )
  const journalFile = path.join(dst, JOURNAL_NAME)
  const journalBytes = fs.readFileSync(journalFile)

  // 第一次重启：apply 以指针选出新根 → 启动恢复从 journal 补齐
  const r1 = spawnSync(process.execPath, [SELF], {
    encoding: 'utf8',
    env: phaseEnv(base, pkgDir, home, { role: 'phase-recover', src, dst }),
  })
  t('4 phase-recover#1 退出码 0', r1.status === 0, `status=${r1.status}\n${(r1.stderr || '').slice(-500)}`)
  let out1 = {}
  try {
    out1 = JSON.parse(String(r1.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}')
  } catch {
    out1 = {}
  }
  t(
    '4 重启恢复：journal 里的 log/archive/emotion 各补进新库 1 条',
    out1.counts?.log === 1 && out1.counts?.archive === 1 && out1.counts?.emotion === 1,
    JSON.stringify(out1),
  )
  t('4 重启恢复后 journal 被删除', out1.journal === false && !fs.existsSync(journalFile), JSON.stringify(out1))
  t('4 重启后根仍是新根', out1.pointer === dst, JSON.stringify(out1))
  t(
    '4 旧库同样保留这 3 条（写穿，丢弃账本也不丢数据）',
    countLog(path.join(src, 'memory.db'), CRASH_LOG) === 1 &&
      countArchive(path.join(src, 'memory.db'), CRASH_ARCHIVE) === 1 &&
      countEmotion(path.join(src, 'memory.db'), CRASH_EMOTION) === 1,
  )

  // 模拟「重放完成但 journal 还没删就崩」：把 journal 放回去再启动一次
  fs.writeFileSync(journalFile, journalBytes)
  const r2 = spawnSync(process.execPath, [SELF], {
    encoding: 'utf8',
    env: phaseEnv(base, pkgDir, home, { role: 'phase-recover', src, dst }),
  })
  t('4 phase-recover#2 退出码 0', r2.status === 0, `status=${r2.status}\n${(r2.stderr || '').slice(-500)}`)
  let out2 = {}
  try {
    out2 = JSON.parse(String(r2.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}')
  } catch {
    out2 = {}
  }
  t(
    '4 幂等：第二次恢复不产生重复行（三表仍各 1 条）',
    out2.counts?.log === 1 && out2.counts?.archive === 1 && out2.counts?.emotion === 1,
    JSON.stringify(out2),
  )
  t('4 幂等：第二次恢复后 journal 也被删除', out2.journal === false, JSON.stringify(out2))
}

// ======================================================================
// 场景 5：rebind 失败 → 旧根/旧指针保留，journal 清掉
// ======================================================================
async function scenarioRebindFailure(m, t, env) {
  const source = env.freshDir('rebind-src')
  seedRoot(source, {})
  const target = env.tmpPath('rebind-dst')
  // 先把指针稳定指到 source（前面的场景可能已把指针改到别处）
  m.apply(makeFakeCtx().ctx, { root: source })
  t('5 前置：指针已指向旧根', env.readPointer() === source, `pointer=${env.readPointer()}`)
  const store = m.createStore({ root: source })
  const w = store.__testWindow
  const oldDb = openStore(path.join(source, 'memory.db'))
  w.begin()
  w.writeLog(oldDb, 'seed', 'a03rebindfailure', { topic: '开发日志', summary: 'a03 rebind' })
  let threw = null
  try {
    await store.migrateRoot(target, () => {}, {
      rebind: () => false,
      flushWindow: true,
      getDbStore: () => oldDb,
    })
  } catch (e) {
    threw = e
  }
  t('5 rebind 返回 false 时 migrateRoot 抛错', threw !== null && /数据库打不开/.test(String(threw?.message ?? '')),
    String(threw?.message ?? ''))
  t('5 指针仍指旧根', env.readPointer() === source, `pointer=${env.readPointer()}`)
  t('5 store.root 仍是旧根', store.root === source, store.root)
  t('5 旧库仍含窗口内那条（写穿）', countLog(path.join(source, 'memory.db'), 'a03rebindfailure') === 1)
  t('5 失败提交清掉了目标根的 journal', !fs.existsSync(path.join(target, JOURNAL_NAME)))
  // 关窗丢弃重放账（旧库本来就有数据）
  const rep = w.end(oldDb, false)
  oldDb.close()
  t('5 失败路径关窗丢弃账本且不报失败', rep.failed === 0 && rep.discarded >= 1, JSON.stringify(rep))
  t('5 关窗后窗口已关', w.isOpen() === false)
}

// ======================================================================
// 源码纪律（clean 源码静态断言）
// ======================================================================
function sourceAssertions(t, src = fs.readFileSync(INDEX_FILE, 'utf8')) {
  const migAt = src.indexOf('async function migrateRoot(')
  const migBlock = src.slice(migAt, migAt + 40000)
  t('S1 migrateRoot 自带 serialize 锁（递归打标避开重入）',
    /if \(options\.__stateLockHeld !== true\) \{[\s\S]{0,200}?serialize\(/.test(migBlock))
  const persistAt = migBlock.indexOf('await persistMigrateJournal(root, nextRoot)')
  const rebindAt = migBlock.indexOf('options.rebind(nextRoot)')
  const flushAt = migBlock.indexOf('flushMigrateWindowWrites(')
  const stateWriteAt = migBlock.indexOf("join(nextRoot, 'state.json')")
  const pointerAt = migBlock.indexOf('writePointer(nextRoot)')
  t('S2 journal 落盘早于 rebind/重放/state/pointer',
    persistAt > 0 && persistAt < rebindAt && persistAt < flushAt && persistAt < stateWriteAt && persistAt < pointerAt,
    JSON.stringify({ persistAt, rebindAt, flushAt, stateWriteAt, pointerAt }))
  t('S3 提交顺序：rebind → 重放 → state → pointer → setRoot',
    rebindAt > 0 && rebindAt < flushAt && flushAt < stateWriteAt && stateWriteAt < pointerAt &&
      pointerAt < migBlock.indexOf('setRoot(nextRoot)'),
    JSON.stringify({ rebindAt, flushAt, stateWriteAt, pointerAt }))
  t('S4 rebind 与重放之间没有 await（防止新库先分配出相同 id）',
    /const rebound = options\.rebind\(nextRoot\)[\s\S]{0,900}?flushMigrateWindowWrites\(/.test(migBlock) &&
      !/const rebound = options\.rebind\(nextRoot\)[\s\S]{0,900}?await[\s\S]{0,200}?flushMigrateWindowWrites\(/.test(migBlock))
  // S5（2026-12-29 恢复 apply 范围内的判序/判距；复查记录 §3.1「A03 S5 被放宽」）：
  // 旧写法对全文件做 indexOf 顺序比较 —— 把启动 recover 调用挪出 apply（只要文本上
  // 仍晚于 root-resolved）也能通过，正是审计指出的洞。
  // 现在：先配对 `export function apply(...)` 的参数括号与大括号定位函数体起止
  //（apply 的第一个 `{` 是参数默认值 `= {}`，不能直接从头部找大括号），
  // 再要求 recover 调用落在这个体内、唯一、晚于 root-resolved、间距有界。
  const applyHeadAt = src.indexOf('export function apply(')
  let applyBodyStart = -1
  let applyBodyEnd = -1
  if (applyHeadAt > 0) {
    const pOpen = src.indexOf('(', applyHeadAt)
    let pd = 0
    let pClose = -1
    for (let i = pOpen; i < src.length; i++) {
      if (src[i] === '(') pd++
      else if (src[i] === ')') { pd--; if (pd === 0) { pClose = i; break } }
    }
    const bOpen = src.indexOf('{', pClose)
    let bd = 0
    for (let i = bOpen; i < src.length; i++) {
      if (src[i] === '{') bd++
      else if (src[i] === '}') { bd--; if (bd === 0) { applyBodyEnd = i; break } }
    }
    if (applyBodyEnd > 0) applyBodyStart = bOpen
  }
  t('S5a 能配对定位 export function apply 的函数体（参数括号 + 大括号）',
    applyBodyStart > 0 && applyBodyEnd > applyBodyStart,
    JSON.stringify({ applyBodyStart, applyBodyEnd }))
  const resolvedAt = src.indexOf("diag('root-resolved'")
  const callText = 'recoverMigrateJournal(store.root, dbStore'
  const callCount = src.split(callText).length - 1
  const journalAt = src.indexOf(callText)
  const callInsideApply = journalAt > applyBodyStart && journalAt < applyBodyEnd
  t('S5b 启动 recoverMigrateJournal 在 apply 体内、唯一，且晚于 root-resolved 诊断',
    applyBodyStart > 0 && callCount === 1 && callInsideApply &&
      resolvedAt > applyBodyStart && resolvedAt < applyBodyEnd && resolvedAt < journalAt,
    JSON.stringify({ applyBodyStart, applyBodyEnd, resolvedAt, journalAt, callCount }))
  // 判距阈值 1500 字符的由来：clean 源码实测 root-resolved → recover 调用间距
  // 798 字符（中间是 R11 的启动期指针不一致诊断块）。1500 ≈ 2 倍实测值，给
  // 注释/文案修改留余量；但 apply 体全长 32 万字符 —— 把调用挪到 apply 内任何
  // 其他位置或挪出 apply，间距都会远超 1500，必红（M9 自证）。
  const S5_MAX_GAP = 1500
  t(`S5c recover 调用紧随 root-resolved（间距 ≤${S5_MAX_GAP} 字符，不被挪离启动诊断序列）`,
    callInsideApply && resolvedAt > 0 && journalAt - resolvedAt <= S5_MAX_GAP,
    `实测间距 ${journalAt - resolvedAt}`)
  const failedDiagAt = src.indexOf("diag('migrate-journal-recover-FAILED'")
  t('S5d recover 失败会留下 migrate-journal-recover-FAILED 诊断（≤250 字符内，不静默吞错）',
    callInsideApply && failedDiagAt > journalAt && failedDiagAt - journalAt <= 250,
    `实测间距 ${failedDiagAt - journalAt}`)
  t('S6 窗口写路由用可重放缓冲：/log + 标记通道 + /memory append 都带 sourceId',
    /noteMigrateWindowWrite\([\s\S]{0,400}?r\.id\)/.test(src) &&
      /noteMigrateWindowWrite\('log', \{[\s\S]{0,400}?\}, r\.id\)/.test(src))
  const hbWaitAt = migBlock.indexOf('await awaitHeartbeatWrites()')
  const hbCopyAt = migBlock.indexOf("for (const file of ['policy.md', 'state.json', 'enhancements.json'])")
  t('S7 迁移复制 policy.md 之前等待在途收尾语写（writeHeartbeat 排队等写完）',
    hbWaitAt > 0 && hbCopyAt > 0 && hbWaitAt < hbCopyAt,
    JSON.stringify({ hbWaitAt, hbCopyAt }))
  t('S8 收尾语写串行队列自带窗口检查，路由改用串行入口',
    /const writeHeartbeatSerialized = \(next\) => \{[\s\S]{0,300}?migratingWindow/.test(src) &&
      /await writeHeartbeatSerialized\(text\)/.test(src))
}

// ======================================================================
// worker：clean 场景 + 变异自证
// ======================================================================
async function runWorker() {
  const TMP = process.env.A03_TMP
  if (!TMP || !fs.existsSync(TMP)) failNow('worker: 缺少 A03_TMP')
  setupHome(path.join(TMP, 'home'))
  const cleanMod = await import(pathToFileURL(INDEX_FILE).href)
  dbMod = await import(pathToFileURL(path.join(PKG_DIR, 'db-store.mjs')).href)
  const realIndex = fs.readFileSync(INDEX_FILE, 'utf8')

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

  let seq = 0
  const env = {
    tmpPath(tag) {
      seq++
      return path.join(TMP, `${tag}-${seq}`)
    },
    freshDir(tag) {
      seq++
      const d = path.join(TMP, `${tag}-${seq}`)
      fs.mkdirSync(d, { recursive: true })
      return d
    },
    readPointer() {
      return readPointerAt(path.join(TMP, 'home'))
    },
  }

  console.log('=== A03 clean 源码：正常迁移 / 窗口缓冲 / 并发 state / 崩溃恢复 / rebind 失败 ===')
  await scenarioNormalRoute(cleanMod, check, env)
  await scenarioWindowBuffering(cleanMod, check, env)
  await scenarioConcurrentState(cleanMod, check, env)
  await scenarioCrashRecovery(cleanMod, check, env, PKG_DIR)
  await scenarioRebindFailure(cleanMod, check, env)
  sourceAssertions(check)
  console.log(`  （clean 阶段：${pass} 通过 / ${fail} 失败）`)

  // ---- 变异自证：临时副本上改 index.js，每个变异至少让一条断言变红 ----
  const MUTATIONS = [
    {
      name: 'M1',
      desc: 'migrateRoot 不再拿 serialize 锁 → 并发 registerProject / state 写被旧快照覆盖',
      scenario: scenarioConcurrentState,
      edits: [{ from: '    if (options.__stateLockHeld !== true) {\n', to: '    if (false) {\n' }],
    },
    {
      name: 'M2',
      desc: '切指针前不落 journal → 指针切换后崩溃，重启补不回窗口写',
      scenario: scenarioCrashRecovery,
      edits: [{ from: '      journalPath = await persistMigrateJournal(root, nextRoot)\n', to: '      journalPath = null\n' }],
    },
    {
      name: 'M3',
      desc: '窗口写路由 409 守卫失效 → scope/entry/purge 在迁移中仍被改',
      scenario: scenarioWindowBuffering,
      edits: [
        {
          from: '    const rejectWhileMigrating = (res) => {\n      if (migratingWindow !== true) return false\n',
          to: '    const rejectWhileMigrating = (res) => {\n      if (true) return false\n',
        },
      ],
    },
    {
      name: 'M4',
      desc: '标记通道 log 不记重放账 → 窗口内标记流水切库后丢失',
      scenario: scenarioWindowBuffering,
      edits: [
        {
          from:
            "          noteMigrateWindowWrite(\n            'log',\n            { scope: r.project, text: finalText, opts: { topic, summary, keywords } },\n            r.id,\n          )\n",
          to: '          void 0\n',
        },
      ],
    },
    {
      name: 'M5',
      desc: 'log 重放去掉「按 sourceId 跳过已存在」→ 二次恢复撞主键，journal 删不掉',
      scenario: scenarioCrashRecovery,
      edits: [{ from: "        if (sid !== null && dbStore.getById?.('logs', sid)) {\n", to: '        if (false) {\n' }],
    },
    {
      name: 'M6',
      desc: 'rebind 返回 false 时仍继续提交 → 失败迁移切到打不开的新库',
      scenario: scenarioRebindFailure,
      edits: [{ from: '        if (rebound === false) {\n', to: '        if (false) {\n' }],
    },
    {
      name: 'M7',
      desc: '收尾语两层窗口闸都失效 → 窗口内 /heartbeat 仍改写 policy.md',
      scenario: scenarioWindowBuffering,
      edits: [
        {
          from:
            '            // A03：收尾语写在 policy.md（会被迁移复制）。窗口内直接拒绝；\n            // 已排队的写由 writeHeartbeatSerialized 在任务开头再查一次。\n            if (rejectWhileMigrating(res)) return\n',
          to: '            void 0\n',
        },
        { from: '      const windowOpen = migratingWindow === true\n', to: '      const windowOpen = false\n' },
      ],
    },
    {
      name: 'M8',
      desc: '/root/move 的提交钩子不真的 rebind 新库 → 迁移后仍用旧库/旧路径',
      scenario: scenarioNormalRoute,
      edits: [{ from: '                  dbOk = rebindDbStore(nextRoot)\n', to: '                  dbOk = true\n' }],
    },
    {
      name: 'M9',
      desc: '启动 recover 调用挪出 apply（模块级死函数）→ 旧的「全文件 indexOf 顺序」S5 也能通过，新 S5 必须红',
      scenario: scenarioSourceAssertions,
      edits: [
        {
          from:
            '  // A03（2026-12-28）：上次迁移若在切指针后、关窗前崩溃，把目标根里的 journal\n' +
            '  // 补进当前库。幂等键（旧库行 id）保证重复启动不会重复写入；没有 journal 时什么都不做。\n' +
            '  try {\n' +
            '    recoverMigrateJournal(store.root, dbStore, (stage, detail) => diag(stage, detail))\n' +
            '  } catch (error) {\n' +
            "    diag('migrate-journal-recover-FAILED', { message: String(error?.message ?? error) })\n" +
            '  }\n',
          to: '',
        },
        {
          from: '}\n\n/**\n * 把 `dbStore.close()` 的返回值翻译成「要不要留痕、留哪一条」。',
          to:
            '}\n\n' +
            '// 变异 M9：启动 recover 被挪出 apply —— 模块级死函数模拟「调用在 apply 之外」\n' +
            'function mutM9RecoveredOutsideApply(store, dbStore, diag) {\n' +
            '  try {\n' +
            '    recoverMigrateJournal(store.root, dbStore, (stage, detail) => diag(stage, detail))\n' +
            '  } catch (error) {\n' +
            "    diag('migrate-journal-recover-FAILED', { message: String(error?.message ?? error) })\n" +
            '  }\n' +
            '}\n\n' +
            '/**\n * 把 `dbStore.close()` 的返回值翻译成「要不要留痕、留哪一条」。',
        },
      ],
    },
    {
      name: 'M10',
      desc: '启动 recover 调用挪到 root-resolved 诊断之前（启动顺序颠倒）→ S5b/S5c 判序红',
      scenario: scenarioSourceAssertions,
      edits: [
        {
          from:
            '  // A03（2026-12-28）：上次迁移若在切指针后、关窗前崩溃，把目标根里的 journal\n' +
            '  // 补进当前库。幂等键（旧库行 id）保证重复启动不会重复写入；没有 journal 时什么都不做。\n' +
            '  try {\n' +
            '    recoverMigrateJournal(store.root, dbStore, (stage, detail) => diag(stage, detail))\n' +
            '  } catch (error) {\n' +
            "    diag('migrate-journal-recover-FAILED', { message: String(error?.message ?? error) })\n" +
            '  }\n',
          to: '',
        },
        {
          from: "  diag('root-resolved', { root: resolvedRoot.root, reason: resolvedRoot.reason, logDir })",
          to:
            '  // 变异 M10：启动 recover 被挪到 root-resolved 之前（启动顺序颠倒）\n' +
            '  try {\n' +
            '    recoverMigrateJournal(store.root, dbStore, (stage, detail) => diag(stage, detail))\n' +
            '  } catch (error) {\n' +
            "    diag('migrate-journal-recover-FAILED', { message: String(error?.message ?? error) })\n" +
            '  }\n\n' +
            "  diag('root-resolved', { root: resolvedRoot.root, reason: resolvedRoot.reason, logDir })",
        },
      ],
    },
    {
      name: 'M11',
      desc: 'recover 失败的 migrate-journal-recover-FAILED 诊断被删（静默吞错）→ S5d 红',
      scenario: scenarioSourceAssertions,
      edits: [
        {
          from: "  } catch (error) {\n    diag('migrate-journal-recover-FAILED', { message: String(error?.message ?? error) })\n  }\n",
          to: '  } catch (error) {\n    // 变异 M11：恢复失败静默吞掉，不留诊断\n  }\n',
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
      if (/\.(mjs|js|json)$/.test(f)) fs.copyFileSync(path.join(PKG_DIR, f), path.join(pkgMut, f))
    }
    const indexPath = path.join(pkgMut, 'index.js')
    let src = fs.readFileSync(indexPath, 'utf8')
    for (const edit of edits) {
      const n = src.split(edit.from).length - 1
      if (n !== 1) throw new Error(`变异锚点出现 ${n} 次（需且仅需 1 次）：${edit.from.slice(0, 100)}`)
      src = src.replace(edit.from, edit.to)
    }
    fs.writeFileSync(indexPath, src, 'utf8')
    return { mod: await import(pathToFileURL(indexPath).href + `?mut=${mutCounter}`), pkgDir: pkgMut }
  }

  /** 对变异副本的源码跑 S1–S8 静态断言（M9–M11 用：它们破坏的是源码纪律而非行为）。 */
  function scenarioSourceAssertions(_mod, record, _env, pkgMut) {
    const mutSrc = fs.readFileSync(path.join(pkgMut, 'index.js'), 'utf8')
    sourceAssertions(record, mutSrc)
  }

  console.log('\n=== 变异自证（临时副本源码，每个变异至少让 1 条断言变红）===')
  for (const mut of MUTATIONS) {
    const errs = []
    let built = true
    let pkgMut = PKG_DIR
    try {
      const builtMut = await makeMutantMod(mut.edits)
      pkgMut = builtMut.pkgDir
      const record = (label, ok, detail = '') => {
        if (!ok) errs.push(`${label}${detail ? ' — ' + detail : ''}`)
      }
      try {
        await mut.scenario(builtMut.mod, record, env, pkgMut)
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
        (errs.length > 0 ? `（例：${errs[0].slice(0, 130)}）` : ' ← 变异存活'),
      caught,
      built ? '' : errs[0],
    )
    if (caught) console.log(`  ✅ ${mut.name} 已杀死：红 ${errs.length} 条（例：${errs[0].slice(0, 110)}）`)
  }

  check('生产 index.js 未被本次变异改动', fs.readFileSync(INDEX_FILE, 'utf8') === realIndex)
  const leftovers = fs.readdirSync(TMP).filter((f) => f.endsWith('.mutbak'))
  check('临时目录无 .mutbak 残留', leftovers.length === 0, JSON.stringify(leftovers))

  console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
  if (fail > 0) {
    console.log('失败项：\n' + bad.map((b) => '  - ' + b).join('\n'))
  }
  return fail === 0 ? 0 : 1
}

// ======================================================================
// phase：崩溃 / 恢复子进程
// ======================================================================
async function runPhase(role) {
  const pkgDir = process.env.A03_PKG
  const home = process.env.A03_HOME
  const src = process.env.A03_SRC
  const dst = process.env.A03_DST
  if (!pkgDir || !home || !src || !dst) failNow('phase: 缺少 A03_PKG / A03_HOME / A03_SRC / A03_DST')
  setupHome(home)
  dbMod = await import(pathToFileURL(path.join(pkgDir, 'db-store.mjs')).href)
  const mod = await import(pathToFileURL(path.join(pkgDir, 'index.js')).href)

  if (role === 'phase-crash') {
    const store = mod.createStore({ root: src })
    const oldDb = openStore(path.join(src, 'memory.db'))
    const w = store.__testWindow
    w.begin()
    const migrating = store.migrateRoot(dst, () => {})
    const ok = await waitForFile(path.join(dst, 'memory.db'))
    if (!ok) failNow('phase-crash: 目标库快照未生成')
    if (w.isOpen() !== true) failNow('phase-crash: 快照后窗口已关（迁移太快，无法注入窗口写）')
    // 快照之后、提交之前写入（模拟窗口内写入），写穿到旧库并记重放账
    w.writeLog(oldDb, 'crashscope', CRASH_LOG, { topic: '开发日志', summary: 'a03 crash' })
    w.writeArchive(oldDb, { scope: 'crashscope', role: 'user', text: CRASH_ARCHIVE })
    w.writeEmotion(oldDb, { kind: '开心', evidence: 'a03', text: CRASH_EMOTION, confidence: 'high', score: 1 })
    await migrating
    const pointer = readPointerAt(home)
    const journal = fs.existsSync(path.join(dst, JOURNAL_NAME))
    // 模拟「切指针后崩溃」：不调用 endMigrateWindow、不写配置，直接退出进程
    console.log(JSON.stringify({ ok: pointer === dst && journal, pointer, journal, pending: w.pending() }))
    process.exit(0)
  }

  if (role === 'phase-recover') {
    // 空白配置 → resolveRoot 走指针（崩溃前已切到新根）
    const f = makeFakeCtx()
    mod.apply(f.ctx, {})
    const dbFile = path.join(dst, 'memory.db')
    const out = {
      pointer: readPointerAt(home),
      journal: fs.existsSync(path.join(dst, JOURNAL_NAME)),
      counts: {
        log: countLog(dbFile, CRASH_LOG),
        archive: countArchive(dbFile, CRASH_ARCHIVE),
        emotion: countEmotion(dbFile, CRASH_EMOTION),
      },
    }
    console.log(JSON.stringify(out))
    process.exit(0)
  }
}

// ======================================================================
// 顶层分流（放在文件末尾：确保上面的 const 工具都已初始化）：
// parent（清理）→ worker（断言）→ phase（崩溃/恢复子进程）
// ======================================================================
if (ROLE === '') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a03-migration-'))
  const child = spawn(process.execPath, [SELF], {
    stdio: 'inherit',
    env: { ...process.env, A03_ROLE: 'worker', A03_TMP: tmp },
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
} else if (ROLE === 'phase-crash' || ROLE === 'phase-recover') {
  await runPhase(ROLE)
  process.exit(0)
} else {
  const code = await runWorker()
  process.exit(code)
}
