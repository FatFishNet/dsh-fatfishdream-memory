/**
 * 回归：C11 操作提示不被 load() 成功分支清掉（2026-12-28 新增）。
 *
 * 旧实现里 `message` 是单一状态，`load()` 成功分支无条件 `setMessage(null)`。
 * EntryRow 的操作成功提示先经 `onMessage` 写入，随后 `onChanged → load()` 成功
 * 又把它立刻清空 —— 用户几乎看不到「已修改 / 已删除 / 已停用 / 已升级」。
 *
 * 修法（本次只改 client.js）：
 *   - `message` 仍是单一状态，但 `load()` 自己设的读取失败/异常消息带
 *     `source: 'load'`；EntryRow / 表单 / 各操作调用 `setMessage` 的提示不带 source；
 *   - `load()` 成功时用函数式更新只清 `source === 'load'` 的那条，操作提示保留；
 *   - `load()` 失败/异常仍直接覆盖旧消息（含旧的操作成功提示）；
 *   - 显式 `setMessage(null)`（C09「取消武装」）语义不变。
 *
 * 实现契约（本脚本固定）：
 *   1. 任何操作消息（直接 setMessage）覆盖当前消息；
 *   2. load 失败/异常覆盖任何当前消息（包括操作成功提示），显示加载错误；
 *   3. load 成功只清加载类错误（source === 'load'），操作提示保留；
 *   4. 被 A10 请求号/视图身份判为过期的响应不改 message。
 *
 * 用**真实 client.js 源码**在 VM 里加载（假 React hooks + 假 fetch + 假时钟，
 * 不启浏览器/服务、不碰真实记忆根），直接操作真实 `MemoryPanel` / `EntryRow`：
 *   T1 修改成功 → 重载成功，提示仍在；
 *   T2 停用成功 → 重载成功，提示仍在；
 *   T3 删除成功 → 重载成功，提示仍在；
 *   T4 升级成功 → 重载成功，提示仍在；
 *   T5 EntryRow 操作失败（r.ok=false）提示不被随后 load 成功清掉；
 *   T6 EntryRow 操作失败（网络异常 catch）提示不被随后 load 成功清掉；
 *   T7 load() 返回 ok:false → 显示加载错误；之后一次 load 成功 → 错误被清掉；
 *   T8 load() 请求异常 → 显示加载错误；之后一次 load 成功 → 错误被清掉；
 *   T9 操作成功后 load 失败 → 显示加载错误、不残留成功提示；再下一次成功清除；
 *   T10 load 错误后操作提示覆盖它；随后 load 成功仍保留操作提示；
 *   T11 A10 旧请求（请求号/页签失效）失败不改消息；
 *   T12 A10 视图（筛选）已变的旧请求失败不改消息；
 *   T13 C09 清理确认流程：载荷成功提示在 load 成功后保留、确认卡片不丢，
 *       「取消武装」仍显式清空消息并清确认态。
 *
 * 变异自证（系统临时目录源码副本，禁止改生产源码）：
 *   M1 恢复 load 成功无条件 setMessage(null)；
 *   M2 让 load 永不清理自己的错误（prev => prev）；
 *   M3 加载失败不标 source（全都不标，旧加载错误永不消失）；
 *   M4 把所有 EntryRow 操作消息标成 source:'load'（全标成 load）；
 *   M5 load 失败不再覆盖已有消息（操作成功提示残留）。
 * 每个变异须让基线至少红 1 条并报红数；finally 清理副本，无 .mutbak；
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
const API_ENTRIES = '/api/dsh-memory/entries'
const API_SCOPE_LIST = '/api/dsh-memory/scope/list'
const API_CLEANUP_STATUS = '/api/dsh-memory/scope/delete/status'
const API_CLEANUP_UNLOCK = '/api/dsh-memory/scope/delete/unlock'
const API_CLEANUP_ARM = '/api/dsh-memory/scope/delete/arm'
const API_ENHANCE = '/api/dsh-memory/enhancements'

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

function entryRows(rt) {
  return collect(rt.getTree()).filter(
    (e) => typeof e.type === 'function' && e.type.name === 'EntryRow',
  )
}

function findButton(rt, label) {
  const btn = collect(rt.getTree()).find((e) => e.type === 'button' && textOf(e) === label)
  if (!btn) throw new Error(`找不到按钮：${label}`)
  return btn
}

function clickButton(rt, label) {
  findButton(rt, label).props.onClick()
  rt.flush()
}

function clickRowButton(rowRt, label) {
  const btn = collect(rowRt.getTree()).find((e) => e.type === 'button' && textOf(e) === label)
  if (!btn) throw new Error(`找不到行按钮：${label}`)
  btn.props.onClick()
  rowRt.flush()
}

function queryInput(rt) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'input' &&
      typeof e.props.placeholder === 'string' &&
      e.props.placeholder.includes('检索关键词'),
  )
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

/** 假时钟 + 假定时器：清理页签的倒计时 effect 不靠真实定时器挂住进程。 */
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
  }
}

function createHarness(src) {
  let captured = null
  let current = null
  const clock = createClock(1767000000000)
  const requests = { entries: [], posts: [] }
  let plannedPosts = []
  const mock = {
    unlocked: false,
    unlockExpiresAt: 0,
    tokenSeq: 0,
    cleanupScopes: [
      {
        scope: 'proj-A',
        total: 3,
        tables: { rules: 1, logs: 1, archive: 1 },
        dirs: ['D:\\work'],
        forbidden: false,
      },
    ],
  }

  const statePayload = {
    ok: true,
    versions: { plugin: '0.0.0-c11-test' },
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

  const defaultPost = (u, body) => {
    if (u === API_CLEANUP_UNLOCK) {
      if (body.lock === true) {
        mock.unlocked = false
        mock.unlockExpiresAt = 0
        return { ok: true, locked: true }
      }
      mock.unlocked = true
      mock.unlockExpiresAt = clock.now() + 600000
      return { ok: true, ttlMs: 600000, expiresAt: mock.unlockExpiresAt }
    }
    if (u === API_CLEANUP_ARM) {
      return {
        ok: true,
        scope: body.scope,
        token: `tok-${++mock.tokenSeq}`,
        expiresAt: clock.now() + 300000,
        ttlMs: 300000,
      }
    }
    return { ok: true, hard: false, text: '' }
  }

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    const method = String(opts.method || 'GET').toUpperCase()
    if (method === 'POST') {
      let body = null
      try {
        body = JSON.parse(opts.body)
      } catch {
        body = null
      }
      requests.posts.push({ url: u, body, headers: opts.headers || {} })
      const planned = plannedPosts.length > 0 ? plannedPosts.shift() : undefined
      const payload =
        planned === undefined
          ? defaultPost(u, body)
          : typeof planned === 'function'
            ? planned(u, body)
            : planned
      if (payload && payload.__throw) throw new Error(payload.__throw)
      return mkJsonResp(payload ?? { ok: true })
    }
    if (u === API_STATE) return mkJsonResp(statePayload)
    if (u === API_SCOPE_LIST) return mkJsonResp({ ok: true, scopes: [] })
    if (u === API_CLEANUP_STATUS) return mkJsonResp(cleanupStatus())
    if (u === API_ENHANCE) {
      return mkJsonResp({
        ok: true,
        batchToolCalls: { enabled: false, effective: false, restartRequired: false },
        disableWaitAgent: { enabled: false, effective: false, restartRequired: false },
      })
    }
    if (u.startsWith(`${API_ENTRIES}?`)) {
      const params = new URL(u, 'http://c11.test').searchParams
      return await new Promise((resolve, reject) => {
        requests.entries.push({
          url: u,
          params,
          resolve: (payload) => resolve(mkJsonResp(payload)),
          reject: (err) => reject(err),
        })
      })
    }
    if (u === '/api/dsh-memory/persona-check') return mkJsonResp({ ok: true, issues: [], count: 0 })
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

  return {
    MemoryPanel: registered.main,
    requests,
    makeRuntime,
    setPost(payload) {
      plannedPosts.push(payload)
    },
  }
}

const mkRules = (entries, extra = {}) => ({
  ok: true,
  table: 'rules',
  entries,
  total: extra.total ?? entries.length,
  scopes: extra.scopes ?? [{ scope: 'proj-A', n: entries.length }],
})
const mkProfile = (entries, extra = {}) => ({
  ok: true,
  table: 'profile',
  entries,
  total: extra.total ?? entries.length,
  scopes: extra.scopes ?? [{ scope: '__global__', n: entries.length }],
})

const ROW = { id: 1, text: 'rules-row-1', kind: 'pref', scope: 'proj-A', status: 'active' }
const OP_STOPPED = '#1 已停用（不再注入）'
const OP_MODIFIED = '#1 已修改'
const OP_DELETED = '#1 已删除（可恢复）'
const OP_UPGRADED = '#1 已升级为全局规则'
const LOAD_ERR = '加载失败的测试文案'
const LOAD_THROW = '加载异常的测试文案'
const STALE_ERR = '旧请求的加载错误'
const VIEW_STALE_ERR = '旧筛选的加载错误'
const RELOAD_ERR = '重载失败的测试文案'

async function runSuite(src) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail })
    return !!ok
  }
  const settle = async (rt) => {
    for (let i = 0; i < 5; i++) {
      await tick()
      rt.flush()
    }
  }
  const lastEntry = (env) => env.requests.entries[env.requests.entries.length - 1]
  const rowFor = (rt) => entryRows(rt)[0]
  const viewText = (rt) => textOf(rt.getTree())

  const boot = async () => {
    const env = createHarness(src)
    const rt = env.makeRuntime(() => env.MemoryPanel({}))
    rt.flush()
    await settle(rt)
    return { env, rt }
  }
  const initialRulesRow = async () => {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(mkRules([{ ...ROW }]))
    await settle(rt)
    return { env, rt, rowEl: rowFor(rt) }
  }
  const renderRow = (env, rowEl) => {
    const props = { ...rowEl.props, busy: false }
    const rowRt = env.makeRuntime(() => rowEl.type(props))
    rowRt.flush()
    return { rowRt, props }
  }

  // ============================================================
  // T1 修改成功 → 重载成功，提示仍在
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    check('T1 前置：初始 rules 行可渲染', !!rowEl && rowEl.props.table === 'rules')
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '修改')
    const ta = collect(rowRt.getTree()).find((e) => e.type === 'textarea')
    check('T1 修改进入编辑态', !!ta)
    if (ta) {
      ta.props.onChange({ target: { value: 'rules-row-1-edited' } })
      rowRt.flush()
    }
    const beforeReload = env.requests.entries.length
    clickRowButton(rowRt, '保存')
    await settle(rowRt)
    const post = env.requests.posts[env.requests.posts.length - 1]
    check(
      'T1 成功发出修改请求',
      !!post && post.url.endsWith('/entry/update') && post.body.text === 'rules-row-1-edited',
    )
    check('T1 修改成功后触发列表重载', env.requests.entries.length === beforeReload + 1)
    rt.flush()
    check('T1 修改成功提示在重载完成前可见', viewText(rt).includes(OP_MODIFIED))
    lastEntry(env).resolve(
      mkRules([{ ...ROW, text: 'rules-row-1-edited' }]),
    )
    await settle(rt)
    check(
      'T1 ★ 随后 load() 成功不清掉操作成功提示（修改）',
      viewText(rt).includes(OP_MODIFIED),
    )
  }

  // ============================================================
  // T2 停用成功 → 重载成功，提示仍在
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '停用')
    await settle(rowRt)
    const post = env.requests.posts[env.requests.posts.length - 1]
    check(
      'T2 停用请求带 table/status',
      !!post &&
        post.url.endsWith('/entry/status') &&
        post.body.table === 'rules' &&
        post.body.status === 'stale',
    )
    rt.flush()
    check('T2 停用成功提示在重载完成前可见', viewText(rt).includes(OP_STOPPED))
    lastEntry(env).resolve(mkRules([{ ...ROW, status: 'stale' }]))
    await settle(rt)
    check('T2 ★ 随后 load() 成功不清掉操作成功提示（停用）', viewText(rt).includes(OP_STOPPED))
  }

  // ============================================================
  // T3 删除成功 → 重载成功，提示仍在
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '删除')
    clickRowButton(rowRt, '确认删除？')
    await settle(rowRt)
    const post = env.requests.posts[env.requests.posts.length - 1]
    check(
      'T3 删除请求带 table',
      !!post && post.url.endsWith('/entry/delete') && post.body.table === 'rules',
    )
    rt.flush()
    check('T3 删除成功提示在重载完成前可见', viewText(rt).includes(OP_DELETED))
    lastEntry(env).resolve(mkRules([]))
    await settle(rt)
    check('T3 ★ 随后 load() 成功不清掉操作成功提示（删除）', viewText(rt).includes(OP_DELETED))
  }

  // ============================================================
  // T4 升级成功 → 重载成功，提示仍在
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '升级为全局规则')
    clickRowButton(rowRt, '影响所有项目且不可逆，确认升级？')
    await settle(rowRt)
    const post = env.requests.posts[env.requests.posts.length - 1]
    check(
      'T4 升级请求指向全局升级路由',
      !!post && post.url.endsWith('/entry/upgrade-global') && post.body.id === 1,
    )
    rt.flush()
    check('T4 升级成功提示在重载完成前可见', viewText(rt).includes(OP_UPGRADED))
    lastEntry(env).resolve(mkRules([{ ...ROW, scope: '__global__' }]))
    await settle(rt)
    check(
      'T4 ★ 随后 load() 成功不清掉操作成功提示（升级）',
      viewText(rt).includes(OP_UPGRADED),
    )
  }

  // ============================================================
  // T5 操作失败（r.ok=false）提示不被随后 load 成功清掉
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    env.setPost({ ok: false, error: '停用失败的测试文案' })
    clickRowButton(rowRt, '停用')
    await settle(rowRt)
    rt.flush()
    check('T5 操作失败提示显示', viewText(rt).includes('停用失败的测试文案'))
    const beforeReload = env.requests.entries.length
    rowEl.props.onChanged()
    rt.flush()
    check('T5 失败后可触发重载', env.requests.entries.length === beforeReload + 1)
    lastEntry(env).resolve(mkRules([{ ...ROW }]))
    await settle(rt)
    check(
      'T5 ★ 随后 load() 成功不清掉操作失败提示（r.ok=false）',
      viewText(rt).includes('停用失败的测试文案'),
    )
  }

  // ============================================================
  // T6 操作失败（网络异常 catch）提示不被随后 load 成功清掉
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    env.setPost({ __throw: '网络异常的测试文案' })
    clickRowButton(rowRt, '停用')
    await settle(rowRt)
    rt.flush()
    check('T6 操作异常提示显示', viewText(rt).includes('网络异常的测试文案'))
    const beforeReload = env.requests.entries.length
    rowEl.props.onChanged()
    rt.flush()
    check('T6 异常后可触发重载', env.requests.entries.length === beforeReload + 1)
    lastEntry(env).resolve(mkRules([{ ...ROW }]))
    await settle(rt)
    check(
      'T6 ★ 随后 load() 成功不清掉操作异常提示（catch）',
      viewText(rt).includes('网络异常的测试文案'),
    )
  }

  // ============================================================
  // T7 load() 返回 ok:false → 显示加载错误；之后一次成功 → 清掉
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve({ ok: false, error: LOAD_ERR })
    await settle(rt)
    check('T7 load 失败显示加载错误', viewText(rt).includes(LOAD_ERR))
    check('T7 load 失败清空旧列表', entryRows(rt).length === 0)
    clickButton(rt, '用户画像')
    const req = lastEntry(env)
    check('T7 再次加载走新页签', req.params.get('table') === 'profile')
    req.resolve(
      mkProfile([{ id: 7, text: 'profile-ok', kind: 'profile', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check('T7 ★ 之后一次 load 成功清掉自己的加载错误', !viewText(rt).includes(LOAD_ERR))
    check('T7 成功加载后内容正常', entryRows(rt).some((e) => e.props.item.id === 7))
  }

  // ============================================================
  // T8 load() 请求异常 → 显示加载错误；之后一次成功 → 清掉
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].reject(new Error(LOAD_THROW))
    await settle(rt)
    check('T8 load 异常显示加载错误', viewText(rt).includes(LOAD_THROW))
    clickButton(rt, '用户画像')
    lastEntry(env).resolve(
      mkProfile([{ id: 8, text: 'profile-ok-2', kind: 'profile', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check('T8 ★ 之后一次 load 成功清掉异常加载错误', !viewText(rt).includes(LOAD_THROW))
  }

  // ============================================================
  // T9 操作成功后 load 失败 → 显示加载错误、不残留成功提示；再成功清除
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '停用')
    await settle(rowRt)
    rt.flush()
    check('T9 前置：停用成功提示可见', viewText(rt).includes(OP_STOPPED))
    lastEntry(env).resolve({ ok: false, error: RELOAD_ERR })
    await settle(rt)
    check('T9 ★ 操作成功后加载失败显示加载错误', viewText(rt).includes(RELOAD_ERR))
    check('T9 ★ 操作成功提示不残留', !viewText(rt).includes(OP_STOPPED))
    clickButton(rt, '用户画像')
    lastEntry(env).resolve(
      mkProfile([{ id: 9, text: 'profile-ok-3', kind: 'profile', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check('T9 新的 load 成功清掉该加载错误', !viewText(rt).includes(RELOAD_ERR))
  }

  // ============================================================
  // T10 load 错误后操作提示覆盖它；随后 load 成功仍保留操作提示
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve({ ok: false, error: LOAD_ERR })
    await settle(rt)
    clickButton(rt, '＋ 新增规则')
    // AddRuleForm 是子组件元素，面板树里只出现元素本身；单独渲染它再点「添加」
    const formEl = collect(rt.getTree()).find(
      (e) => typeof e.type === 'function' && e.type.name === 'AddRuleForm',
    )
    check('T10 新增规则表单已渲染', !!formEl)
    if (formEl) {
      const formRt = env.makeRuntime(() => formEl.type(formEl.props))
      formRt.flush()
      clickButton(formRt, '添加') // 空内容 → 表单校验操作提示
      await settle(formRt)
    }
    rt.flush()
    check(
      'T10 操作提示覆盖加载错误',
      viewText(rt).includes('内容不能为空') && !viewText(rt).includes(LOAD_ERR),
    )
    clickButton(rt, '用户画像')
    lastEntry(env).resolve(
      mkProfile([{ id: 10, text: 'profile-ok-4', kind: 'profile', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check('T10 ★ 操作提示后的 load 成功仍保留操作错误提示', viewText(rt).includes('内容不能为空'))
  }

  // ============================================================
  // T11 A10：旧请求（请求号/页签失效）失败不改消息
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '停用')
    await settle(rowRt)
    rt.flush()
    const oldReq = lastEntry(env)
    check(
      'T11 前置：停用成功提示与在途重载',
      viewText(rt).includes(OP_STOPPED) && oldReq.params.get('table') === 'rules',
    )
    clickButton(rt, '用户画像')
    const newReq = lastEntry(env)
    check('T11 切换页签发起新 load', newReq !== oldReq && newReq.params.get('table') === 'profile')
    oldReq.resolve({ ok: false, error: STALE_ERR })
    await settle(rt)
    check(
      'T11 ★ 旧的 load 失败不覆盖消息',
      viewText(rt).includes(OP_STOPPED) && !viewText(rt).includes(STALE_ERR),
    )
    newReq.resolve(
      mkProfile([{ id: 11, text: 'profile-ok-5', kind: 'profile', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check('T11 新 load 成功仍保留操作提示', viewText(rt).includes(OP_STOPPED))
  }

  // ============================================================
  // T12 A10：视图（筛选）已变的旧请求失败不改消息
  // ============================================================
  {
    const { env, rt, rowEl } = await initialRulesRow()
    const { rowRt } = renderRow(env, rowEl)
    clickRowButton(rowRt, '停用')
    await settle(rowRt)
    rt.flush()
    const oldReq = lastEntry(env)
    const qInput = queryInput(rt)
    check('T12 找到查询输入框', !!qInput)
    if (qInput) {
      qInput.props.onChange({ target: { value: 'x' } })
      rt.flush()
    }
    const newReq = lastEntry(env)
    check('T12 改筛选后发出新请求', newReq !== oldReq && newReq.params.get('q') === 'x')
    oldReq.resolve({ ok: false, error: VIEW_STALE_ERR })
    await settle(rt)
    check(
      'T12 ★ 视图已变的旧 load 不改消息',
      viewText(rt).includes(OP_STOPPED) && !viewText(rt).includes(VIEW_STALE_ERR),
    )
    newReq.resolve(mkRules([{ ...ROW }]))
    await settle(rt)
    check('T12 新筛选 load 成功仍保留操作提示', viewText(rt).includes(OP_STOPPED))
  }

  // ============================================================
  // T13 C09 清理确认流程与显式清空消息不回归
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(mkRules([{ ...ROW }]))
    await settle(rt)
    clickButton(rt, '工作区清理')
    await settle(rt)
    check('T13 进入清理页签（锁定态）', viewText(rt).includes('删除功能目前是关闭的'))
    clickButton(rt, '开启删除功能（10 分钟）')
    await settle(rt)
    check(
      'T13 解锁后列出可清理工作区',
      viewText(rt).includes('可清理的工作区') && viewText(rt).includes('proj-A'),
    )
    const scopeEl = collect(rt.getTree()).find(
      (e) => e.props && e.props.key === 'proj-A' && typeof e.props.onClick === 'function',
    )
    check('T13 清理 scope 行存在', !!scopeEl)
    if (scopeEl) {
      scopeEl.props.onClick()
      rt.flush()
    }
    let nameInp = collect(rt.getTree()).find(
      (e) => e.type === 'input' && e.props.placeholder === '完整 scope 名',
    )
    let countInp = collect(rt.getTree()).find(
      (e) =>
        e.type === 'input' &&
        typeof e.props.placeholder === 'string' &&
        e.props.placeholder.startsWith('合计行数'),
    )
    check('T13 清理表单输入框存在', !!nameInp && !!countInp)
    if (nameInp) {
      nameInp.props.onChange({ target: { value: 'proj-A' } })
      rt.flush()
    }
    countInp = collect(rt.getTree()).find(
      (e) =>
        e.type === 'input' &&
        typeof e.props.placeholder === 'string' &&
        e.props.placeholder.startsWith('合计行数'),
    )
    if (countInp) {
      countInp.props.onChange({ target: { value: '3' } })
      rt.flush()
    }
    clickButton(rt, '武装删除')
    await settle(rt)
    check('T13 武装成功提示可见', viewText(rt).includes('已武装：'))
    clickButton(rt, '删除…')
    check('T13 C09 确认卡片出现', viewText(rt).includes('确认彻底删除？'))
    clickButton(rt, '规则与偏好')
    lastEntry(env).resolve(mkRules([{ ...ROW }]))
    await settle(rt)
    check('T13 ★ 清理页签的操作提示在 load 成功后保留', viewText(rt).includes('已武装：'))
    clickButton(rt, '工作区清理')
    await settle(rt)
    check(
      'T13 切回清理页签确认卡片与提示仍在',
      viewText(rt).includes('确认彻底删除？') && viewText(rt).includes('已武装：'),
    )
    clickButton(rt, '取消武装')
    rt.flush()
    check(
      'T13 ★ C09 取消武装仍显式清空消息并清确认态',
      !viewText(rt).includes('已武装：') && !viewText(rt).includes('确认彻底删除？'),
    )
  }

  return results
}

// ============================================================
// 正式运行：基线
// ============================================================
console.log('=== C11 操作提示不被 load() 成功清掉：行为回归 ===')
const baseResults = await runSuite(REAL_SRC)
for (const r of baseResults) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  ← ' + r.detail : ''}`)
}
const baseFail = baseResults.filter((r) => !r.ok).length
const basePass = baseResults.length - baseFail
console.log(`\n基线：${basePass} 通过 / ${baseFail} 失败`)

// ============================================================
// 变异自证（系统临时目录源码副本，finally 清理，0 .mutbak）
// ============================================================
const CLEAR_LINE =
  "            setMessage((prev) => (prev && prev.source === 'load' ? null : prev))"
const FAIL_JSON_LINE =
  "            setMessage({ kind: 'err', text: payload.error ?? '读取失败', source: 'load' })"
const FAIL_CATCH_LINE =
  "          setMessage({ kind: 'err', text: String(e?.message ?? e), source: 'load' })"

const MUTATIONS = [
  {
    name: "M1 恢复 load 成功无条件 setMessage(null)",
    mutate(src) {
      if (!src.includes(CLEAR_LINE)) throw new Error('M1 锚点不存在（load 成功清消息行）')
      return src.replace(CLEAR_LINE, '            setMessage(null)')
    },
  },
  {
    name: 'M2 让 load 永不清理自己的错误',
    mutate(src) {
      if (!src.includes(CLEAR_LINE)) throw new Error('M2 锚点不存在（load 成功清消息行）')
      return src.replace(CLEAR_LINE, '            setMessage((prev) => prev)')
    },
  },
  {
    name: 'M3 加载失败不标 source（全都不标）',
    mutate(src) {
      if (!src.includes(FAIL_JSON_LINE) || !src.includes(FAIL_CATCH_LINE)) {
        throw new Error('M3 锚点不存在（两条加载失败分支）')
      }
      return src
        .split(FAIL_JSON_LINE)
        .join("            setMessage({ kind: 'err', text: payload.error ?? '读取失败' })")
        .split(FAIL_CATCH_LINE)
        .join("          setMessage({ kind: 'err', text: String(e?.message ?? e) })")
    },
  },
  {
    name: "M4 所有 EntryRow 操作消息都标成 source:'load'",
    mutate(src) {
      const from = '                      onMessage: setMessage,'
      if (!src.includes(from)) throw new Error('M4 锚点不存在（EntryRow onMessage 接线）')
      return src
        .split(from)
        .join(
          "                      onMessage: (m) => setMessage({ ...m, source: 'load' }),",
        )
    },
  },
  {
    name: 'M5 load 失败不再覆盖已有消息（操作成功残留）',
    mutate(src) {
      if (!src.includes(FAIL_JSON_LINE)) throw new Error('M5 锚点不存在（加载失败分支）')
      return src.replace(
        FAIL_JSON_LINE,
        "            setMessage((prev) => (prev && prev.kind === 'ok' ? prev : { kind: 'err', text: payload.error ?? '读取失败', source: 'load' }))",
      )
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c11-action-message-'))
let mutPass = 0
let mutFail = 0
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
    const results = await runSuite(mutSrc)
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

const realAfter = fs.readFileSync(CLIENT_PATH, 'utf8')
const realShaAfter = crypto.createHash('sha256').update(realAfter).digest('hex')
const prodSame = realShaAfter === REAL_SHA_BEFORE
if (!prodSame) mutFail++
console.log(
  `  ${prodSame ? 'PASS' : 'FAIL'}  生产 client.js 测试前后哈希一致（${realShaAfter}）`,
)

console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异）`,
)
process.exit(baseFail === 0 && mutFail === 0 ? 0 : 1)
