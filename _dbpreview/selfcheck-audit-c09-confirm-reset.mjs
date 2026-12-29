/**
 * 回归：C09 二次确认态不随输入/preview/armed 失效而重置（2026-12-28 新增）。
 *
 * 旧实现里「开始迁移/合并」与「删除…」后的二次确认态 `wsConfirming` /
 * `cleanupConfirming` 只被少数路径清除：改输入、取消预览、取消武装、武装过期
 * 后确认卡片仍可能挂在页面上，甚至对已经失效的 preview / token 仍可点「确认」。
 *
 * 修法（本次只改 client.js）：
 *   - 输入/源变化、取消预览、取消武装、武装过期、解锁超时（换 scope / 锁定原本已清）
 *     同步清对应 `*Confirming`；重新预览 / 重新武装开头也退出旧确认态；
 *   - 确认卡片只在 `wsConfirming && wsPreview && wsPreview.canRename` 且
 *     `wsPreview.from/to` 仍等于当前 `wsFrom` / `wsTo.trim()` 时渲染；
 *     清理确认卡片只在 `cleanupConfirming && cleanupArmed && sc` 时渲染；
 *   - `doRename` / `doCleanup` 在 preview / armed 失效时早退，不发请求。
 *
 * 用**真实 client.js 源码**在 VM 里加载（假 React hooks + 假 fetch + 假时钟/计时器，
 * 不启浏览器/服务、不碰真实记忆根），直接渲染真实 `MemoryPanel`，行为断言：
 *   工作区：
 *     W1 预览 → 开始迁移 → 确认卡片 → 确认迁移（正常流程仍可执行一次 POST）；
 *     W2 确认中改 wsTo：confirming 清、卡片消失、不发 POST；重新预览不自动
 *        弹确认；再次点开始迁移后可确认，POST 的 to 是新名字；
 *     W3 确认中改 wsFrom：同上，重新确认 POST 的 from 是新源；
 *     W4 点「取消」清预览同时清 confirming；重新预览不自动确认，仍可正常确认；
 *     W5 预览 `canRename:false`：开始按钮 disabled，即使强触发 onClick 也不渲染
 *        确认卡片、不发 POST；
 *     W6 preview 缺失（取消后强触发旧「开始迁移」onClick）或 preview 的
 *        from/to 与当前输入不对应时，不渲染确认卡片、不发 POST。
 *     W7（R14-A12）真改名成功且响应带 `stateSynced.keys` 时，提示列出全部
 *        同步过的目录（不只显示 `stateSynced.key`）。
 *   工作区清理：
 *     C1 解锁 → 选 scope → 输入 name/count → 武装 → 删除… → 确认卡片 →
 *        取消武装清 armed+confirming、卡片消失；重新武装不自动确认；再确认可删；
 *     C2 确认中改 cleanupName / cleanupCount：armed+confirming 清、卡片消失、
 *        不发 POST；重新武装不自动确认；
 *     C3 换 scope 清 confirming/armed/name/count，卡片消失、不发 POST；
 *     C4 锁定清 armed+confirming，卡片消失；
 *     C5 武装过期（假时钟推进）清 armed+confirming，卡片消失；重新武装不自动确认，
 *        再确认可删；
 *     C6 解锁超时（假时钟推进）清 armed+confirming，卡片消失回到锁定态；
 *        重新解锁/武装不自动确认；
 *     C7 `cleanupArmed` 为空（取消武装后强触发旧「删除…」onClick）或当前 `sc`
 *        不存在（切走页签后刷新成空列表）时，绝不渲染确认卡片、不发删除 POST。
 *
 * 变异自证：系统临时目录源码副本（禁止改生产源码），分别恢复
 *   M1 输入变化不重置（并去掉重新预览/重新武装开头的清除）；
 *   M2 取消预览/取消武装不重置（并去掉重新预览/重新武装开头的清除）；
 *   M3 确认卡片不看 preview/armed；
 *   M4 武装过期/解锁超时不清 confirming（并去掉重新武装开头的清除）；
 *   M5（R14-A12）改名成功提示只显示 key、不列 stateSynced.keys；
 * 每个变异须让基线至少红 1 条并打印红数；finally 清理副本，不留 `.mutbak`。
 * 末尾断言生产 client.js 哈希前后一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'client.js')
const REAL_SRC = fs.readFileSync(CLIENT_PATH, 'utf8')
const REAL_SHA_BEFORE = crypto.createHash('sha256').update(REAL_SRC).digest('hex')

const API_STATE = '/api/dsh-memory/state'
const API_SCOPE_LIST = '/api/dsh-memory/scope/list'
const API_RENAME = '/api/dsh-memory/scope/rename'
const API_CLEANUP_STATUS = '/api/dsh-memory/scope/delete/status'
const API_CLEANUP_UNLOCK = '/api/dsh-memory/scope/delete/unlock'
const API_CLEANUP_ARM = '/api/dsh-memory/scope/delete/arm'
const API_CLEANUP_DO = '/api/dsh-memory/scope/delete/delete'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function createElement(type, props, ...children) {
  const p = { ...(props || {}) }
  if (children.length === 1) p.children = children[0]
  else if (children.length > 1) p.children = children
  return { type, props: p }
}

function collect(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const n of node) collect(n, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  if (node.props) collect(node.props.children, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node === 'object' && node.props) return textOf(node.props.children)
  return ''
}

function findButton(rt, label) {
  const btn = collect(rt.getTree()).find((e) => e.type === 'button' && textOf(e) === label)
  if (!btn) throw new Error(`找不到按钮：${label}`)
  return btn
}

function hasButton(rt, label) {
  return collect(rt.getTree()).some((e) => e.type === 'button' && textOf(e) === label)
}

function clickButton(rt, label) {
  findButton(rt, label).props.onClick()
  rt.flush()
}

function findInput(rt, match) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'input' &&
      typeof e.props?.placeholder === 'string' &&
      match(e.props.placeholder),
  )
}

function setInputValue(rt, match, value) {
  const inp = findInput(rt, match)
  if (!inp) throw new Error('找不到目标输入框')
  inp.props.onChange({ target: { value } })
  rt.flush()
}

const isWsToInput = (ph) => ph === '新名字（不是路径）'
const isCleanupNameInput = (ph) => ph === '完整 scope 名'
const isCleanupCountInput = (ph) => ph.startsWith('合计行数')

function workspaceSelect(rt) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'select' &&
      collect(e).some((o) => o.type === 'option' && o.props.value === 'proj-old'),
  )
}

function setWorkspaceFrom(rt, scope) {
  const sel = workspaceSelect(rt)
  if (!sel) throw new Error('找不到工作区下拉')
  sel.props.onChange({ target: { value: scope } })
  rt.flush()
}

function scopeRow(rt, scope) {
  return collect(rt.getTree()).find(
    (e) => e.props && e.props.key === scope && typeof e.props.onClick === 'function',
  )
}

function clickScopeRow(rt, scope) {
  const row = scopeRow(rt, scope)
  if (!row) throw new Error(`找不到 scope 行：${scope}`)
  row.props.onClick()
  rt.flush()
}

const sameDeps = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((v, i) => Object.is(v, b[i]))

function mkJsonResp(payload, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async json() {
      return payload
    },
  }
}

/** 假时钟 + 假定时器：client.js 的两个倒计时 effect 真跑，时间由用例推进。 */
function createClock(start) {
  let now = start
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(now)
      else super(...args)
    }
    static now() {
      return now
    }
  }
  const timers = new Map()
  let nextId = 1
  function schedule(interval) {
    return (fn, ms = 0, ...args) => {
      const id = nextId++
      timers.set(id, {
        fn,
        args,
        interval,
        ms: Math.max(1, Number(ms) || 0),
        due: now + Math.max(0, Number(ms) || 0),
      })
      return id
    }
  }
  return {
    Date: FakeDate,
    setTimeout: schedule(false),
    setInterval: schedule(true),
    clearTimeout(id) {
      timers.delete(id)
    },
    clearInterval(id) {
      timers.delete(id)
    },
    now: () => now,
    advance(ms) {
      const target = now + ms
      let guard = 0
      for (;;) {
        let bestId = null
        let best = null
        for (const [id, t] of timers) {
          if (t.due <= target && (best === null || t.due < best.due)) {
            best = t
            bestId = id
          }
        }
        if (!best) break
        if (guard++ > 100000) throw new Error('假定时器推进超过 100000 次')
        now = best.due
        if (best.interval) best.due = now + best.ms
        else timers.delete(bestId)
        best.fn(...best.args)
      }
      now = target
    },
  }
}

function beforeSnapshot() {
  return {
    total: { all: 3, active: 3 },
    tables: {
      rules: { all: 1, active: 1, minId: 1, maxId: 1 },
      logs: { all: 1, active: 1, minId: 2, maxId: 2 },
      archive: { all: 1, active: 1, minId: 3, maxId: 3 },
    },
  }
}

function createHarness(src) {
  let captured = null
  let current = null
  const clock = createClock(1767000000000)
  const posts = []
  const mock = {
    scopes: [
      { scope: 'proj-old', total: 3 },
      { scope: 'proj-old2', total: 3 },
    ],
    cleanupScopes: [
      {
        scope: 'proj-old',
        total: 3,
        tables: { rules: 1, logs: 1, archive: 1 },
        dirs: ['D:\\work'],
        forbidden: false,
      },
      {
        scope: 'proj-old2',
        total: 3,
        tables: { rules: 1, logs: 1, archive: 1 },
        dirs: ['D:\\work2'],
        forbidden: false,
      },
    ],
    renameCanRename: true,
    renamePreviewFrom: null,
    renamePreviewTo: null,
    stateSynced: null,
    unlocked: false,
    unlockExpiresAt: 0,
    unlockTtlMs: 600000,
    armTtlMs: 300000,
    tokenSeq: 0,
  }

  const statePayload = {
    ok: true,
    versions: { plugin: '0.0.0-c09-test' },
    db: { ok: true, path: 'D:\\root\\memory.db', total: 0 },
    health: { checked: true, ok: true, total: 1, failed: [] },
    projects: [],
    root: 'D:\\root',
    heartbeat: '',
    heartbeatMaxBytes: 80,
    dirName: 'dsh-fatfishdream-memory',
  }

  const cleanupStatus = () => {
    const unlockedNow = mock.unlocked && clock.now() < mock.unlockExpiresAt
    return {
      ok: true,
      locked: !unlockedNow,
      expiresAt: unlockedNow ? mock.unlockExpiresAt : 0,
      scopes: unlockedNow ? mock.cleanupScopes : [],
    }
  }

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    const method = String(opts.method || 'GET').toUpperCase()
    if (method === 'POST') {
      const body = opts.body ? JSON.parse(opts.body) : {}
      posts.push({ url: u, body })
      if (u === API_RENAME) {
        if (body.dryRun === true) {
          return mkJsonResp({
            ok: true,
            dryRun: true,
            from: mock.renamePreviewFrom ?? body.from,
            to: mock.renamePreviewTo ?? body.to,
            canRename: mock.renameCanRename,
            willMerge: false,
            before: beforeSnapshot(),
            targetBefore: { total: { all: 0 }, tables: beforeSnapshot().tables },
            expectAfter: { total: 3 },
            scopes: mock.scopes,
          })
        }
        return mkJsonResp({
          ok: true,
          from: body.from,
          to: body.to,
          total: 3,
          merged: false,
          before: beforeSnapshot(),
          after: { to: beforeSnapshot() },
          verify: {
            ok: true,
            checks: [{ check: 'old-empty', table: 'archive', ok: true, want: 3, got: 3 }],
          },
          stateSynced: mock.stateSynced,
        })
      }
      if (u === API_CLEANUP_UNLOCK) {
        if (body.lock === true) {
          mock.unlocked = false
          mock.unlockExpiresAt = 0
          return mkJsonResp({ ok: true, locked: true })
        }
        mock.unlocked = true
        mock.unlockExpiresAt = clock.now() + mock.unlockTtlMs
        return mkJsonResp({
          ok: true,
          ttlMs: mock.unlockTtlMs,
          expiresAt: mock.unlockExpiresAt,
        })
      }
      if (u === API_CLEANUP_ARM) {
        const expiresAt = clock.now() + mock.armTtlMs
        return mkJsonResp({
          ok: true,
          scope: body.scope,
          token: `tok-${++mock.tokenSeq}`,
          expiresAt,
          ttlMs: mock.armTtlMs,
        })
      }
      if (u === API_CLEANUP_DO) {
        return mkJsonResp({
          ok: true,
          scope: body.scope,
          total: 3,
          deleted: { rules: 1, logs: 1, archive: 1 },
          backupPath: '_scope-delete-backups/x',
          vacuum: { ok: true },
        })
      }
      return mkJsonResp({ ok: true })
    }
    if (u === API_STATE) return mkJsonResp(statePayload)
    if (u === API_SCOPE_LIST) return mkJsonResp({ ok: true, scopes: mock.scopes })
    if (u === API_CLEANUP_STATUS) return mkJsonResp(cleanupStatus())
    if (u.startsWith('/api/dsh-memory/entries')) {
      const params = new URL(u, 'http://c09.test').searchParams
      return mkJsonResp({ ok: true, table: params.get('table'), entries: [], total: 0, scopes: [] })
    }
    if (u === '/api/dsh-memory/enhancements') {
      return mkJsonResp({
        ok: true,
        batchToolCalls: { enabled: false, effective: false, restartRequired: false },
        disableWaitAgent: { enabled: false, effective: false, restartRequired: false },
      })
    }
    if (u === '/api/dsh-memory/stats-breakdown') {
      return mkJsonResp({ ok: true, total: 0, unavailable: false })
    }
    return mkJsonResp({ ok: true })
  }

  const React = {
    createElement,
    useState(init) {
      return current.useState(init)
    },
    useRef(init) {
      return current.useRef(init)
    },
    useCallback(fn, deps) {
      return current.useCallback(fn, deps)
    },
    useMemo(fn, deps) {
      return current.useMemo(fn, deps)
    },
    useEffect(fn, deps) {
      return current.useEffect(fn, deps)
    },
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          captured = def
        },
      },
    },
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL,
    URLSearchParams,
    fetch,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Date: clock.Date,
    Math,
    JSON,
    Promise,
    Set,
    Map,
    Object,
    Array,
    Number,
    String,
    Error,
    RegExp,
  }
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox, { filename: 'client.js' })
  if (!captured) throw new Error('client.js 未调用 window.__ModuleLoader__.load')
  const mod = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`未知依赖：${name}`)
  })
  const registered = {}
  mod.apply({
    effect(fn, label) {
      if (typeof label === 'string' && label.includes('scrubber')) return undefined
      return fn()
    },
    slots: {
      inject(name, fn) {
        fn()
      },
      register(meta, component) {
        registered[meta.name] = component
      },
    },
  })
  if (typeof registered.main !== 'function') throw new Error('未注册 main 面板')

  function makeRuntime(fn) {
    const slots = []
    let cursor = 0
    let dirty = false
    let rendered = false
    let tree
    let pending = []
    const held = []

    function runJobs(jobs) {
      for (const job of jobs) {
        const slot = slots[job.i]
        if (!job.first && typeof slot.cleanup === 'function') {
          try {
            slot.cleanup()
          } catch {
            /* 清理失败不影响用例 */
          }
        }
        const cleanup = job.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    }

    function renderOnce(holdEffects) {
      cursor = 0
      pending = []
      dirty = false
      const prev = current
      current = rt
      try {
        tree = fn()
      } finally {
        current = prev
      }
      rendered = true
      if (holdEffects) held.push(...pending)
      else runJobs(pending)
    }

    const rt = {
      useState(init) {
        const i = cursor++
        if (!slots[i]) {
          slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init }
        }
        const slot = slots[i]
        return [
          slot.value,
          (next) => {
            const v = typeof next === 'function' ? next(slot.value) : next
            if (!Object.is(v, slot.value)) {
              slot.value = v
              dirty = true
            }
          },
        ]
      },
      useRef(init) {
        const i = cursor++
        if (!slots[i]) slots[i] = { kind: 'ref', current: init }
        return slots[i]
      },
      useCallback(fnIn, deps) {
        const i = cursor++
        const slot = slots[i]
        if (!slot || !sameDeps(slot.deps, deps)) slots[i] = { kind: 'callback', fn: fnIn, deps }
        return slots[i].fn
      },
      useMemo(factory, deps) {
        const i = cursor++
        const slot = slots[i]
        if (!slot || !sameDeps(slot.deps, deps)) {
          slots[i] = { kind: 'memo', value: factory(), deps }
        }
        return slots[i].value
      },
      useEffect(effect, deps) {
        const i = cursor++
        const slot = slots[i]
        if (!slot) {
          slots[i] = { kind: 'effect', deps, cleanup: null }
          pending.push({ i, fn: effect, first: true })
        } else if (!sameDeps(slot.deps, deps)) {
          slot.deps = deps
          pending.push({ i, fn: effect, first: false })
        }
      },
      renderOnly() {
        renderOnce(true)
      },
      flush() {
        let guard = 0
        for (;;) {
          if (held.length > 0) {
            runJobs(held.splice(0))
            continue
          }
          if (!rendered || dirty) {
            if (guard++ > 200) throw new Error('渲染循环超过 200 次（疑似无限 setState）')
            renderOnce(false)
            continue
          }
          break
        }
      },
      getTree: () => tree,
    }
    return rt
  }

  return { MemoryPanel: registered.main, makeRuntime, mock, clock, posts }
}

async function settle(rt, rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await tick()
    rt.flush()
  }
}

const renameDry = (env) =>
  env.posts.filter((p) => p.url === API_RENAME && p.body.dryRun === true)
const renameReal = (env) =>
  env.posts.filter((p) => p.url === API_RENAME && p.body.dryRun !== true)
const deletePosts = (env) => env.posts.filter((p) => p.url === API_CLEANUP_DO)
const armPosts = (env) => env.posts.filter((p) => p.url === API_CLEANUP_ARM)

async function openWorkspace(src) {
  const env = createHarness(src)
  const rt = env.makeRuntime(() => env.MemoryPanel({}))
  rt.flush()
  await settle(rt)
  clickButton(rt, '工作区改名')
  await settle(rt)
  return { env, rt }
}

async function fillWorkspace(rt, from = 'proj-old', to = 'proj-new') {
  setWorkspaceFrom(rt, from)
  await settle(rt)
  setInputValue(rt, isWsToInput, to)
  await settle(rt)
}

async function previewWorkspace(rt) {
  clickButton(rt, '预览影响')
  await settle(rt)
}

async function startWorkspaceConfirm(rt) {
  clickButton(rt, '开始迁移')
  await settle(rt)
}

async function openCleanup(src, setup) {
  const env = createHarness(src)
  if (setup) setup(env)
  const rt = env.makeRuntime(() => env.MemoryPanel({}))
  rt.flush()
  await settle(rt)
  clickButton(rt, '工作区清理')
  await settle(rt)
  return { env, rt }
}

async function unlockCleanupUi(rt) {
  clickButton(rt, '开启删除功能（10 分钟）')
  await settle(rt)
}

async function chooseCleanupScope(rt, scope) {
  clickScopeRow(rt, scope)
  await settle(rt)
}

async function fillCleanupInputs(rt, name, count) {
  setInputValue(rt, isCleanupNameInput, name)
  await settle(rt)
  setInputValue(rt, isCleanupCountInput, String(count))
  await settle(rt)
}

async function armCleanupUi(rt) {
  clickButton(rt, '武装删除')
  await settle(rt)
}

async function openCleanupConfirm(rt) {
  clickButton(rt, '删除…')
  await settle(rt)
}

/** 解锁 → 选 proj-old → 输入 proj-old/3 → 武装 → 点「删除…」露出确认卡片 */
async function readyCleanupConfirm(src, setup) {
  const { env, rt } = await openCleanup(src, setup)
  await unlockCleanupUi(rt)
  await chooseCleanupScope(rt, 'proj-old')
  await fillCleanupInputs(rt, 'proj-old', 3)
  await armCleanupUi(rt)
  await openCleanupConfirm(rt)
  return { env, rt }
}

async function runSuite(src) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail })
    return !!ok
  }
  const runCase = async (name, fn) => {
    try {
      await fn()
    } catch (error) {
      check(`${name} · 用例异常`, false, String(error?.message ?? error))
    }
  }

  // ---------------- 工作区改名 ----------------

  await runCase('W1 预览→开始迁移→确认卡片→确认迁移（正常流程）', async () => {
    const { env, rt } = await openWorkspace(src)
    check('W1 初始不渲染确认卡片', !hasButton(rt, '确认迁移'))
    await fillWorkspace(rt)
    await previewWorkspace(rt)
    check('W1 预览成功后出现「开始迁移」按钮', hasButton(rt, '开始迁移'))
    check('W1 确认前不渲染确认卡片', !hasButton(rt, '确认迁移'))
    await startWorkspaceConfirm(rt)
    check('W1 点开始迁移后出现确认卡片', hasButton(rt, '确认迁移'))
    check('W1 确认卡片渲染时尚未发真改名 POST', renameReal(env).length === 0)
    clickButton(rt, '确认迁移')
    await settle(rt)
    const real = renameReal(env)
    check('W1 点确认迁移后发出 1 次真改名 POST', real.length === 1, `实际=${real.length}`)
    check(
      'W1 真改名 payload 为 from=proj-old,to=proj-new,allowMerge=false',
      real.length === 1 &&
        real[0].body.from === 'proj-old' &&
        real[0].body.to === 'proj-new' &&
        real[0].body.allowMerge === false,
    )
  })

  await runCase('W2 确认中改 wsTo：清确认态、卡片消失、不发 POST；重新预览可再确认', async () => {
    const { env, rt } = await openWorkspace(src)
    await fillWorkspace(rt, 'proj-old', 'proj-new')
    await previewWorkspace(rt)
    await startWorkspaceConfirm(rt)
    check('W2 前置：确认卡片已出现', hasButton(rt, '确认迁移'))
    setInputValue(rt, isWsToInput, 'proj-new2')
    await settle(rt)
    check('W2 改 wsTo 后确认卡片消失', !hasButton(rt, '确认迁移'))
    check('W2 改 wsTo 后预览卡片消失（无「开始迁移」）', !hasButton(rt, '开始迁移'))
    check('W2 改 wsTo 后没有发出真改名 POST', renameReal(env).length === 0)
    await previewWorkspace(rt)
    check('W2 重新预览后出现「开始迁移」', hasButton(rt, '开始迁移'))
    check('W2 重新预览后不会自动弹出旧确认卡片', !hasButton(rt, '确认迁移'))
    check('W2 重新预览后仍未发真改名 POST', renameReal(env).length === 0)
    await startWorkspaceConfirm(rt)
    check('W2 重新点开始迁移后确认卡片再次出现', hasButton(rt, '确认迁移'))
    clickButton(rt, '确认迁移')
    await settle(rt)
    const real = renameReal(env)
    check(
      'W2 再次确认后真改名 payload 的 to 是新名字 proj-new2',
      real.length === 1 && real[0].body.to === 'proj-new2',
      real.length === 1 ? `实际 to=${real[0].body.to}` : `POST数=${real.length}`,
    )
  })

  await runCase('W3 确认中改 wsFrom：清确认态、不发 POST；重新预览可再确认', async () => {
    const { env, rt } = await openWorkspace(src)
    await fillWorkspace(rt, 'proj-old', 'proj-new')
    await previewWorkspace(rt)
    await startWorkspaceConfirm(rt)
    check('W3 前置：确认卡片已出现', hasButton(rt, '确认迁移'))
    setWorkspaceFrom(rt, 'proj-old2')
    await settle(rt)
    check('W3 改 wsFrom 后确认卡片消失', !hasButton(rt, '确认迁移'))
    check('W3 改 wsFrom 后预览卡片消失', !hasButton(rt, '开始迁移'))
    check('W3 改 wsFrom 后没有发出真改名 POST', renameReal(env).length === 0)
    await previewWorkspace(rt)
    check('W3 重新预览后出现「开始迁移」', hasButton(rt, '开始迁移'))
    check('W3 重新预览后不自动弹出旧确认卡片', !hasButton(rt, '确认迁移'))
    await startWorkspaceConfirm(rt)
    check('W3 重新点开始迁移后确认卡片再次出现', hasButton(rt, '确认迁移'))
    clickButton(rt, '确认迁移')
    await settle(rt)
    const real = renameReal(env)
    check(
      'W3 再次确认后真改名 payload 的 from 是新源 proj-old2',
      real.length === 1 && real[0].body.from === 'proj-old2',
      real.length === 1 ? `实际 from=${real[0].body.from}` : `POST数=${real.length}`,
    )
  })

  await runCase('W4 取消预览清确认态；重新预览不自动确认，仍可正常确认', async () => {
    const { env, rt } = await openWorkspace(src)
    await fillWorkspace(rt)
    await previewWorkspace(rt)
    await startWorkspaceConfirm(rt)
    check('W4 前置：确认卡片已出现', hasButton(rt, '确认迁移'))
    clickButton(rt, '取消')
    await settle(rt)
    check('W4 点取消后预览卡片消失', !hasButton(rt, '开始迁移'))
    check('W4 点取消后确认卡片消失', !hasButton(rt, '确认迁移'))
    check('W4 点取消后没有发出真改名 POST', renameReal(env).length === 0)
    await previewWorkspace(rt)
    check('W4 重新预览后出现「开始迁移」', hasButton(rt, '开始迁移'))
    check('W4 重新预览后不自动弹出旧确认卡片', !hasButton(rt, '确认迁移'))
    await startWorkspaceConfirm(rt)
    check('W4 重新点开始迁移后确认卡片再次出现', hasButton(rt, '确认迁移'))
    clickButton(rt, '确认迁移')
    await settle(rt)
    const real = renameReal(env)
    check(
      'W4 再次确认后发出 1 次真改名 POST 且目标正确',
      real.length === 1 && real[0].body.from === 'proj-old' && real[0].body.to === 'proj-new',
      `POST数=${real.length}`,
    )
  })

  await runCase('W5 预览 canRename:false 时不渲染确认卡片、不发 POST', async () => {
    const { env, rt } = await openWorkspace(src)
    env.mock.renameCanRename = false
    await fillWorkspace(rt)
    await previewWorkspace(rt)
    const startBtn = findButton(rt, '开始迁移')
    check('W5 canRename:false 时「开始迁移」按钮 disabled', startBtn.props.disabled === true)
    // 假设按钮被强触发（绕过 disabled），确认卡片仍以 canRename=true 为前提
    startBtn.props.onClick()
    rt.flush()
    await settle(rt)
    check('W5 canRename:false 时强触发 onClick 后仍不渲染确认卡片', !hasButton(rt, '确认迁移'))
    check('W5 canRename:false 时没有发出真改名 POST', renameReal(env).length === 0)
  })

  await runCase('W6 preview 缺失 / 与当前输入不对应时不渲染确认卡片、不发 POST', async () => {
    // 6a. preview 缺失：取消后强触发上一轮「开始迁移」的旧 onClick，只会把 wsConfirming 置 true
    {
      const { env, rt } = await openWorkspace(src)
      await fillWorkspace(rt)
      await previewWorkspace(rt)
      const staleStartOnClick = findButton(rt, '开始迁移').props.onClick
      await startWorkspaceConfirm(rt)
      check('W6a 前置：确认卡片已出现', hasButton(rt, '确认迁移'))
      clickButton(rt, '取消')
      await settle(rt)
      staleStartOnClick()
      rt.flush()
      await settle(rt)
      check('W6a preview 缺失时确认卡片不渲染', !hasButton(rt, '确认迁移'))
      check('W6a preview 缺失时没有发出真改名 POST', renameReal(env).length === 0)
    }
    // 6b. preview.from 与当前 wsFrom 不对应
    {
      const { env, rt } = await openWorkspace(src)
      env.mock.renamePreviewFrom = 'some-other-scope'
      await fillWorkspace(rt, 'proj-old', 'proj-new')
      await previewWorkspace(rt)
      check('W6b 前置：预览卡片仍在（按钮存在）', hasButton(rt, '开始迁移'))
      await startWorkspaceConfirm(rt)
      check('W6b preview.from 不对应时确认卡片不渲染', !hasButton(rt, '确认迁移'))
      check('W6b preview.from 不对应时没有发出真改名 POST', renameReal(env).length === 0)
    }
    // 6c. preview.to 与当前 wsTo.trim() 不对应
    {
      const { env, rt } = await openWorkspace(src)
      env.mock.renamePreviewTo = 'some-other-target'
      await fillWorkspace(rt, 'proj-old', 'proj-new')
      await previewWorkspace(rt)
      check('W6c 前置：预览卡片仍在（按钮存在）', hasButton(rt, '开始迁移'))
      await startWorkspaceConfirm(rt)
      check('W6c preview.to 不对应时确认卡片不渲染', !hasButton(rt, '确认迁移'))
      check('W6c preview.to 不对应时没有发出真改名 POST', renameReal(env).length === 0)
    }
  })

  await runCase('W7（R14-A12）改名成功提示展示 stateSynced.keys 全部同步目录', async () => {
    const keys = ['proj-old', 'proj-old2', 'D-work']
    const { env, rt } = await openWorkspace(src)
    env.mock.stateSynced = { key: 'proj-old', scope: 'proj-new', keys }
    await fillWorkspace(rt)
    await previewWorkspace(rt)
    await startWorkspaceConfirm(rt)
    clickButton(rt, '确认迁移')
    await settle(rt)
    const card = textOf(rt.getTree())
    check('W7 前置：真改名 POST 发出', renameReal(env).length === 1)
    check('W7 成功提示包含同步过的目录汇总文案', card.includes('同步过的目录（3 个）'), card.slice(-400))
    for (const k of keys) {
      check(`W7 成功提示列出 stateSynced.keys 中的「${k}」`, card.includes(k))
    }
  })

  // ---------------- 工作区清理 ----------------

  await runCase('C1 正常清理流程 + 取消武装清确认态 + 重新武装可再确认', async () => {
    const { env, rt } = await openCleanup(src)
    await unlockCleanupUi(rt)
    check('C1 解锁后进入解锁态（无「确认删除」）', !hasButton(rt, '确认删除'))
    check('C1 解锁后出现「关闭删除功能」', hasButton(rt, '关闭删除功能'))
    await chooseCleanupScope(rt, 'proj-old')
    await fillCleanupInputs(rt, 'proj-old', 3)
    await armCleanupUi(rt)
    check('C1 武装后发出 1 次 arm POST', armPosts(env).length === 1, `实际=${armPosts(env).length}`)
    check('C1 武装后出现「删除…」与「取消武装」', hasButton(rt, '删除…') && hasButton(rt, '取消武装'))
    check('C1 武装后未点删除前不渲染确认卡片', !hasButton(rt, '确认删除'))
    check('C1 武装后尚无删除 POST', deletePosts(env).length === 0)
    await openCleanupConfirm(rt)
    check('C1 点「删除…」后确认卡片出现', hasButton(rt, '确认删除'))
    check('C1 确认前尚无删除 POST', deletePosts(env).length === 0)
    clickButton(rt, '取消武装')
    await settle(rt)
    check('C1 取消武装后「删除…」/「取消武装」消失', !hasButton(rt, '删除…') && !hasButton(rt, '取消武装'))
    check('C1 取消武装后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C1 取消武装后尚无删除 POST', deletePosts(env).length === 0)
    await armCleanupUi(rt)
    check('C1 重新武装成功（arm POST 2 次）', armPosts(env).length === 2)
    check('C1 重新武装后不自动弹出旧确认卡片', !hasButton(rt, '确认删除'))
    await openCleanupConfirm(rt)
    check('C1 重新武装后点「删除…」确认卡片再次出现', hasButton(rt, '确认删除'))
    clickButton(rt, '确认删除')
    await settle(rt)
    const del = deletePosts(env)
    check('C1 确认删除后只发 1 次删除 POST', del.length === 1, `实际=${del.length}`)
    check(
      'C1 删除 payload 为 scope=proj-old,name=proj-old,count=3,新令牌 tok-2',
      del.length === 1 &&
        del[0].body.scope === 'proj-old' &&
        del[0].body.confirmName === 'proj-old' &&
        del[0].body.confirmCount === 3 &&
        del[0].body.token === 'tok-2',
      del.length === 1 ? JSON.stringify(del[0].body) : `POST数=${del.length}`,
    )
  })

  await runCase('C2 确认中改 cleanupName / cleanupCount：清确认、清 armed、卡片消失、不发 POST', async () => {
    const { env, rt } = await readyCleanupConfirm(src)
    check('C2 前置：确认卡片已出现', hasButton(rt, '确认删除'))
    setInputValue(rt, isCleanupNameInput, 'proj-old-typo')
    await settle(rt)
    check('C2 改 cleanupName 后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C2 改 cleanupName 后「删除…」消失（armed 已清）', !hasButton(rt, '删除…'))
    check('C2 改 cleanupName 后「武装删除」disabled', findButton(rt, '武装删除').props.disabled === true)
    check('C2 改 cleanupName 后没有发出删除 POST', deletePosts(env).length === 0)
    setInputValue(rt, isCleanupNameInput, 'proj-old')
    await settle(rt)
    await armCleanupUi(rt)
    check('C2 名称改回后重新武装成功', armPosts(env).length === 2)
    check('C2 重新武装后不自动弹出旧确认卡片', !hasButton(rt, '确认删除'))
    await openCleanupConfirm(rt)
    check('C2 重新点「删除…」后确认卡片出现', hasButton(rt, '确认删除'))
    clickButton(rt, '再想想')
    await settle(rt)
    check('C2 点「再想想」后确认卡片消失', !hasButton(rt, '确认删除'))
    setInputValue(rt, isCleanupCountInput, '999')
    await settle(rt)
    check('C2 改 cleanupCount 后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C2 改 cleanupCount 后「删除…」消失（armed 已清）', !hasButton(rt, '删除…'))
    check('C2 改 cleanupCount 后「武装删除」disabled', findButton(rt, '武装删除').props.disabled === true)
    check('C2 改 cleanupCount 后没有发出删除 POST', deletePosts(env).length === 0)
    setInputValue(rt, isCleanupCountInput, '3')
    await settle(rt)
    await armCleanupUi(rt)
    check('C2 行数改回后重新武装成功', armPosts(env).length === 3)
    check('C2 重新武装后不自动弹出旧确认卡片（count 路径）', !hasButton(rt, '确认删除'))
    await openCleanupConfirm(rt)
    check('C2 行数路径重新点「删除…」后确认卡片出现', hasButton(rt, '确认删除'))
    check('C2 全程未发删除 POST', deletePosts(env).length === 0)
  })

  await runCase('C3 换 scope 清确认/armed/输入，卡片消失、不发 POST', async () => {
    const { env, rt } = await readyCleanupConfirm(src)
    check('C3 前置：确认卡片已出现', hasButton(rt, '确认删除'))
    clickScopeRow(rt, 'proj-old2')
    await settle(rt)
    check('C3 换 scope 后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C3 换 scope 后「删除…」消失（armed 已清）', !hasButton(rt, '删除…'))
    check(
      'C3 换 scope 后 form 标题是新的 proj-old2',
      collect(rt.getTree()).some((e) => e.props?.key === 'form' && textOf(e).includes('删除「proj-old2」')),
    )
    const nameInput = findInput(rt, isCleanupNameInput)
    const countInput = findInput(rt, isCleanupCountInput)
    check(
      'C3 换 scope 后名称/行数输入已清空',
      !!nameInput && nameInput.props.value === '' && !!countInput && countInput.props.value === '',
    )
    check('C3 换 scope 后没有发出删除 POST', deletePosts(env).length === 0)
    await fillCleanupInputs(rt, 'proj-old2', 3)
    await armCleanupUi(rt)
    check('C3 新 scope 重新武装成功', armPosts(env).length === 2)
    check('C3 新 scope 重新武装后不自动弹出旧确认卡片', !hasButton(rt, '确认删除'))
  })

  await runCase('C4 关闭删除功能（锁定）清确认，卡片消失', async () => {
    const { env, rt } = await readyCleanupConfirm(src)
    check('C4 前置：确认卡片已出现', hasButton(rt, '确认删除'))
    clickButton(rt, '关闭删除功能')
    await settle(rt)
    check('C4 锁定后回到锁定态（出现开启按钮）', hasButton(rt, '开启删除功能（10 分钟）'))
    check('C4 锁定后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C4 锁定后没有发出删除 POST', deletePosts(env).length === 0)
  })

  await runCase('C5 武装过期清确认、卡片消失；重新武装不自动确认、仍可确认', async () => {
    const { env, rt } = await readyCleanupConfirm(src, (e) => {
      e.mock.armTtlMs = 3000
    })
    check('C5 前置：确认卡片已出现', hasButton(rt, '确认删除'))
    env.clock.advance(3000)
    await settle(rt)
    check('C5 武装过期后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C5 武装过期后「删除…」消失（armed 已清）', !hasButton(rt, '删除…'))
    check('C5 武装过期后没有发出删除 POST', deletePosts(env).length === 0)
    await armCleanupUi(rt)
    check('C5 过期后重新武装成功', armPosts(env).length === 2)
    check('C5 过期后重新武装不自动弹出旧确认卡片', !hasButton(rt, '确认删除'))
    await openCleanupConfirm(rt)
    check('C5 过期后重新点「删除…」确认卡片出现', hasButton(rt, '确认删除'))
    clickButton(rt, '确认删除')
    await settle(rt)
    check('C5 过期后重新确认可发出 1 次删除 POST', deletePosts(env).length === 1)
  })

  await runCase('C6 解锁超时清确认、卡片消失回锁定；重新解锁/武装不自动确认', async () => {
    const { env, rt } = await readyCleanupConfirm(src, (e) => {
      e.mock.unlockTtlMs = 3000
      e.mock.armTtlMs = 300000
    })
    check('C6 前置：确认卡片已出现', hasButton(rt, '确认删除'))
    env.clock.advance(3000)
    await settle(rt)
    check('C6 解锁超时后回到锁定态', hasButton(rt, '开启删除功能（10 分钟）'))
    check('C6 解锁超时后确认卡片消失', !hasButton(rt, '确认删除'))
    check('C6 解锁超时后「删除…」消失（armed 已清）', !hasButton(rt, '删除…'))
    check('C6 解锁超时后没有发出删除 POST', deletePosts(env).length === 0)
    await unlockCleanupUi(rt)
    check('C6 重新解锁后出现「关闭删除功能」', hasButton(rt, '关闭删除功能'))
    await chooseCleanupScope(rt, 'proj-old')
    await fillCleanupInputs(rt, 'proj-old', 3)
    await armCleanupUi(rt)
    check('C6 重新解锁/武装成功', armPosts(env).length === 2)
    check('C6 重新解锁/武装后不自动弹出旧确认卡片', !hasButton(rt, '确认删除'))
    check('C6 重新武装后仍无删除 POST', deletePosts(env).length === 0)
  })

  await runCase('C7 armed 为空 / 当前 sc 不存在时绝不渲染确认卡片、不发删除', async () => {
    // 7a. armed 为空：取消武装后强触发上一轮「删除…」的旧 onClick，只会把 cleanupConfirming 置 true
    {
      const { env, rt } = await readyCleanupConfirm(src)
      check('C7a 前置：确认卡片已出现', hasButton(rt, '确认删除'))
      const staleMoreOnClick = findButton(rt, '删除…').props.onClick
      clickButton(rt, '取消武装')
      await settle(rt)
      staleMoreOnClick()
      rt.flush()
      await settle(rt)
      check('C7a armed 为空时确认卡片不渲染', !hasButton(rt, '确认删除'))
      check('C7a armed 为空时没有发出删除 POST', deletePosts(env).length === 0)
    }
    // 7b. 当前 scope 不存在：确认中切走页签，刷新后 scopes 为空，sc 为 null
    {
      const { env, rt } = await readyCleanupConfirm(src)
      check('C7b 前置：确认卡片已出现', hasButton(rt, '确认删除'))
      clickButton(rt, '工作区改名')
      await settle(rt)
      env.mock.cleanupScopes = []
      clickButton(rt, '工作区清理')
      await settle(rt)
      check('C7b sc 不存在时列表显示空', collect(rt.getTree()).some((e) => textOf(e).includes('没有可删除的工作区')))
      check('C7b sc 不存在时确认卡片不渲染', !hasButton(rt, '确认删除'))
      check('C7b sc 不存在时「删除…」不渲染', !hasButton(rt, '删除…'))
      check('C7b sc 不存在时没有发出删除 POST', deletePosts(env).length === 0)
    }
  })

  return results
}

console.log('=== C09 二次确认态随输入/preview/armed 失效重置：行为回归 ===')
const baseResults = await runSuite(REAL_SRC)
for (const r of baseResults) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  ← ' + r.detail : ''}`)
}
const baseFail = baseResults.filter((r) => !r.ok).length
const basePass = baseResults.length - baseFail
console.log(`\n基线：${basePass} 通过 / ${baseFail} 失败`)

function replaceAllChecked(src, from, to) {
  if (!src.includes(from)) throw new Error(`锚点不存在：${from.slice(0, 70).replace(/\n/g, '⏎')}`)
  const next = src.split(from).join(to)
  if (next === src) throw new Error('替换后源码无变化')
  return next
}

const MUTATIONS = [
  {
    name: 'M1 输入变化不重置确认（含重新预览/重新武装不退出旧确认）',
    mutate(src) {
      let s = src
      s = replaceAllChecked(
        s,
        `                  setWsFrom(e.target.value)
                  // 换了源工作区，旧的预览结果就失效了 —— 留着会误导
                  setWsPreview(null)
                  setWsResult(null)
                  setWsConfirming(false)
`,
        `                  setWsFrom(e.target.value)
                  // 换了源工作区，旧的预览结果就失效了 —— 留着会误导
                  setWsPreview(null)
                  setWsResult(null)
`,
      )
      s = replaceAllChecked(
        s,
        `                setWsTo(e.target.value)
                setWsPreview(null)
                setWsResult(null)
                setWsConfirming(false)
`,
        `                setWsTo(e.target.value)
                setWsPreview(null)
                setWsResult(null)
`,
      )
      s = replaceAllChecked(
        s,
        `      const previewRename = async () => {
        // C09：重新预览前先退出旧确认态，旧确认不得挂在新预览上
        setWsConfirming(false)
`,
        `      const previewRename = async () => {
`,
      )
      s = replaceAllChecked(
        s,
        `      const armCleanup = async () => {
        // C09：重新武装前先退出旧确认态，旧确认不得挂到新令牌上
        setCleanupConfirming(false)
`,
        `      const armCleanup = async () => {
`,
      )
      s = replaceAllChecked(
        s,
        `                    setCleanupName(e.target.value)
                    setCleanupArmed(null)
                    setCleanupConfirming(false)
`,
        `                    setCleanupName(e.target.value)
                    setCleanupArmed(null)
`,
      )
      s = replaceAllChecked(
        s,
        `                    setCleanupCount(e.target.value)
                    setCleanupArmed(null)
                    setCleanupConfirming(false)
`,
        `                    setCleanupCount(e.target.value)
                    setCleanupArmed(null)
`,
      )
      return s
    },
  },
  {
    name: 'M2 取消预览/取消武装不重置确认（含重新预览/重新武装不退出旧确认）',
    mutate(src) {
      let s = src
      s = replaceAllChecked(
        s,
        `        // C09：重新预览前先退出旧确认态，旧确认不得挂在新预览上
        setWsConfirming(false)
        const err = validateScopeName(wsTo, wsFrom)
`,
        `        const err = validateScopeName(wsTo, wsFrom)
`,
      )
      s = replaceAllChecked(
        s,
        `                  { style: S.btn, onClick: () => { setWsPreview(null); setWsConfirming(false) } },
`,
        `                  { style: S.btn, onClick: () => setWsPreview(null) },
`,
      )
      s = replaceAllChecked(
        s,
        `      const armCleanup = async () => {
        // C09：重新武装前先退出旧确认态，旧确认不得挂到新令牌上
        setCleanupConfirming(false)
`,
        `      const armCleanup = async () => {
`,
      )
      s = replaceAllChecked(
        s,
        `                    h('button', { style: S.btn, onClick: () => { setCleanupArmed(null); setCleanupConfirming(false); setMessage(null) } }, '取消武装'),
`,
        `                    h('button', { style: S.btn, onClick: () => { setCleanupArmed(null); setMessage(null) } }, '取消武装'),
`,
      )
      return s
    },
  },
  {
    name: 'M3 确认卡片不看 preview/armed（只按 *Confirming 渲染）',
    mutate(src) {
      let s = src
      s = replaceAllChecked(
        s,
        `        // C09：确认卡片只认「仍处于确认态 + 可改名的预览 + 预览仍对应当前输入」
        if (
          wsConfirming &&
          wsPreview &&
          wsPreview.canRename === true &&
          wsPreview.from === wsFrom &&
          wsPreview.to === wsTo.trim()
        ) {
          const willMerge = wsPreview.willMerge === true
`,
        `        if (wsConfirming) {
          const willMerge = wsPreview?.willMerge === true
`,
      )
      s = replaceAllChecked(
        s,
        `        // C09：确认卡片只认「仍处于确认态 + 当前武装令牌有效 + 当前 scope 仍存在」
        if (cleanupConfirming && cleanupArmed && sc) {
`,
        `        if (cleanupConfirming) {
`,
      )
      return s
    },
  },
  {
    name: 'M4 武装过期/解锁超时不清确认（含重新武装不退出旧确认）',
    mutate(src) {
      let s = src
      s = replaceAllChecked(
        s,
        `          if (left <= 0) {
            setCleanupArmed(null)
            // C09：武装过期 = 二次确认态一并失效
            setCleanupConfirming(false)
          }
`,
        `          if (left <= 0) setCleanupArmed(null)
`,
      )
      s = replaceAllChecked(
        s,
        `          if (left <= 0) {
            setCleanupArmed(null)
            setCleanupConfirming(false)
            void refreshCleanup()
          }
`,
        `          if (left <= 0) {
            setCleanupArmed(null)
            void refreshCleanup()
          }
`,
      )
      s = replaceAllChecked(
        s,
        `      const armCleanup = async () => {
        // C09：重新武装前先退出旧确认态，旧确认不得挂到新令牌上
        setCleanupConfirming(false)
`,
        `      const armCleanup = async () => {
`,
      )
      return s
    },
  },
  {
    name: 'M5（R14-A12）改名成功提示只显示 key，不列 stateSynced.keys',
    mutate(src) {
      return replaceAllChecked(
        src,
        `                      (Array.isArray(wsResult.stateSynced.keys) && wsResult.stateSynced.keys.length
                        ? \`；同步过的目录（\${wsResult.stateSynced.keys.length} 个）：\${wsResult.stateSynced.keys.join('、')}\`
                        : '') +
`,
        `                      '' +
`,
      )
    },
  },
]

console.log('\n=== 变异自证（系统临时目录源码副本，每个变异须红 ≥1）===')
let mutPass = 0
let mutFail = 0
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c09-confirm-reset-'))
  try {
  for (const m of MUTATIONS) {
    let mutated
    try {
      mutated = m.mutate(REAL_SRC)
    } catch (error) {
      mutFail++
      console.log(`  FAIL  ${m.name}  ← ${error?.message ?? error}`)
      continue
    }
    if (mutated === REAL_SRC) {
      mutFail++
      console.log(`  FAIL  ${m.name}  ← 变异后源码无变化`)
      continue
    }
    const mutPath = path.join(tmp, 'client.js')
    fs.writeFileSync(mutPath, mutated, 'utf8')
    const mutSrc = fs.readFileSync(mutPath, 'utf8')
    let results
    try {
      results = await runSuite(mutSrc)
    } catch (error) {
      mutFail++
      console.log(`  FAIL  ${m.name}  ← 用例运行崩溃：${error?.message ?? error}`)
      continue
    }
    const red = results.filter((r) => !r.ok)
    const ok = red.length >= 1
    if (ok) mutPass++
    else mutFail++
    console.log(
      `  ${ok ? 'PASS' : 'FAIL'}  ${m.name}：红 ${red.length} 条 / ${results.length} 条断言` +
        (red.length ? `（例：${red[0].name}）` : '  ← 变异存活'),
    )
  }
    const leftovers = fs.readdirSync(tmp).filter((f) => f.endsWith('.mutbak'))
    const noBak = leftovers.length === 0
    if (!noBak) mutFail++
    console.log(`  ${noBak ? 'PASS' : 'FAIL'}  临时目录无 .mutbak 残留`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  const cleaned = !fs.existsSync(tmp)
  if (!cleaned) mutFail++
  console.log(`  ${cleaned ? 'PASS' : 'FAIL'}  临时目录已清理`)
}

const REAL_SHA_AFTER = crypto
  .createHash('sha256')
  .update(fs.readFileSync(CLIENT_PATH, 'utf8'))
  .digest('hex')
const hashOk = REAL_SHA_AFTER === REAL_SHA_BEFORE
if (!hashOk) mutFail++
console.log(`  ${hashOk ? 'PASS' : 'FAIL'}  生产 client.js 哈希前后一致`)

console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异）`,
)
process.exit(baseFail === 0 && mutFail === 0 && hashOk ? 0 : 1)
