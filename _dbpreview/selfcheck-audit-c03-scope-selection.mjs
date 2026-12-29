/**
 * 回归：C03 MemoryPanel 选项集变化后的 scope / logScope 选择校验（2026-12-28 新增）。
 *
 * 问题：改名 / 清理 / 删空后已选 scope（规则页）或 logScope（流水页）不在新选项集里，
 * 下拉显示的是旧值（或空白），请求却仍按旧 scope 筛。修法：选项集就绪后校验当前选择，
 * 失效则回默认（scope → '__global__'，logScope → ''），由既有 load 依赖自动重载。
 *
 * 用**真实 client.js 源码**在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/服务、
 * 不碰真实记忆根），通过真实页签按钮 / 下拉 / 改名与清理 UI 驱动，行为断言：
 *   ① 规则页选中项目 scope，走真实 doRename 后该值从选项消失 → 回 __global__，
 *      下拉值匹配真实选项，后续请求不再带旧 scope；
 *   ② 流水页选中项目 logScope，走真实 doRename 后 → 回 '' 并重载；
 *   ③ 流水页选中项目 logScope，走真实 doCleanup（删除成功路径）→ 回 '' 并重载；
 *   ④ 「删空」某项目：真实 EntryRow 删除最后一条流水，该 scope 从 scopes 消失 → 回 ''；
 *   ⑤ 正向：刷新后当前值仍在选项集 → 保留选择、不额外重载；切页签回来也一样；
 *   ⑥ 边界：profile/emotion 页 scopes 为空不误重置 scope；初始 knownScopes 拉取未完成/
 *      为空时不把空集当权威，剪掉 scopes 里的旧值也不会提前重置，拉取后仍包含则保留；
 *   ⑦ 清理成功路径后（必查）。
 *
 * 变异自证：系统临时目录源码副本，分别去掉规则页重置、去掉流水页重置、
 * 去掉 knownScopes 就绪门、规则页选项去掉 knownScopes 来源，每个变异至少红 1 条；
 * finally 清理副本，不留 `.mutbak`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'client.js')
const REAL_SRC = fs.readFileSync(CLIENT_PATH, 'utf8')

const API_STATE = '/api/dsh-memory/state'
const API_ENTRIES = '/api/dsh-memory/entries'
const API_SCOPE_RENAME = '/api/dsh-memory/scope/rename'
const API_SCOPE_LIST = '/api/dsh-memory/scope/list'
const API_SCOPE_DELETE_STATUS = '/api/dsh-memory/scope/delete/status'
const API_SCOPE_DELETE_UNLOCK = '/api/dsh-memory/scope/delete/unlock'
const API_SCOPE_DELETE_ARM = '/api/dsh-memory/scope/delete/arm'
const API_SCOPE_DELETE_DO = '/api/dsh-memory/scope/delete/delete'
const API_ENHANCEMENTS = '/api/dsh-memory/enhancements'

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

function clickButton(rt, label) {
  findButton(rt, label).props.onClick()
  rt.flush()
}

function findSelectByOptionValue(rt, value) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'select' &&
      collect(e).some((o) => o.type === 'option' && o.props.value === value),
  )
}

function findSelectByOptionText(rt, text) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'select' &&
      collect(e).some((o) => o.type === 'option' && textOf(o) === text),
  )
}

function optionValues(select) {
  return collect(select)
    .filter((o) => o.type === 'option')
    .map((o) => o.props.value)
}

function findInputByPlaceholder(rt, includes) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'input' &&
      typeof e.props.placeholder === 'string' &&
      e.props.placeholder.includes(includes),
  )
}

function entryRows(rt) {
  return collect(rt.getTree()).filter(
    (e) => typeof e.type === 'function' && e.type.name === 'EntryRow',
  )
}

function clickRowButton(rowRt, label) {
  const btn = collect(rowRt.getTree()).find((e) => e.type === 'button' && textOf(e) === label)
  if (!btn) throw new Error(`找不到行按钮：${label}`)
  btn.props.onClick()
  rowRt.flush()
}

const sameDeps = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((v, i) => Object.is(v, b[i]))

/**
 * 在 VM 里装载真实 client.js。React 是共享 hook 调度器；fetch 回放测试数据：
 * - /entries 请求进入 deferred 队列，由用例决定何时回什么（同一 URL 多次重载各自独立）
 * - /state、/scope/list 支持整体“挂起”，用于模拟 knownScopes 初始拉取未完成
 * - /scope/rename、/scope/delete/delete 走测试 server 状态并返回成功
 */
function createHarness(src, initial = {}) {
  let captured = null
  let current = null
  const requests = { entries: [], posts: [], states: [], scopeLists: [] }

  const server = {
    state: {
      ok: true,
      versions: { plugin: '0.0.0-c03-test' },
      db: { ok: true, path: '<test>', total: 0 },
      health: { checked: true, ok: true, total: 1, failed: [] },
      projects: [],
      root: '',
      heartbeat: '',
      ...(initial.state || {}),
    },
    scopeList: initial.scopeList ?? [],
    cleanup: initial.cleanup ?? { ok: true, locked: false, scopes: [] },
    holdKnown: initial.holdKnown === true,
    renameScope(from, to) {
      this.state.projects = (this.state.projects || []).map((p) =>
        p && p.scope === from ? { ...p, scope: to } : p,
      )
      this.scopeList = (this.scopeList || []).map((s) =>
        s && s.scope === from ? { ...s, scope: to } : s,
      )
      if (this.cleanup && Array.isArray(this.cleanup.scopes)) {
        this.cleanup.scopes = this.cleanup.scopes.map((s) =>
          s && s.scope === from ? { ...s, scope: to } : s,
        )
      }
    },
    removeScope(scope) {
      this.state.projects = (this.state.projects || []).filter(
        (p) => !(p && p.scope === scope),
      )
      this.scopeList = (this.scopeList || []).filter((s) => !(s && s.scope === scope))
      if (this.cleanup && Array.isArray(this.cleanup.scopes)) {
        this.cleanup.scopes = this.cleanup.scopes.filter((s) => !(s && s.scope === scope))
      }
    },
  }
  const pendingState = []
  const pendingScope = []

  const jsonResp = (payload) => ({
    ok: true,
    status: 200,
    async json() {
      return payload
    },
  })
  const clone = (v) => JSON.parse(JSON.stringify(v))
  const parseBody = (opts) => {
    try {
      return JSON.parse(opts?.body ?? 'null')
    } catch {
      return null
    }
  }

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u === API_STATE) {
      requests.states.push(u)
      if (server.holdKnown) {
        return await new Promise((resolve) => {
          pendingState.push(() => resolve(jsonResp(clone(server.state))))
        })
      }
      return jsonResp(clone(server.state))
    }
    if (u === API_SCOPE_LIST) {
      requests.scopeLists.push(u)
      if (server.holdKnown) {
        return await new Promise((resolve) => {
          pendingScope.push(() => resolve(jsonResp({ ok: true, scopes: clone(server.scopeList) })))
        })
      }
      return jsonResp({ ok: true, scopes: clone(server.scopeList) })
    }
    if (u === API_SCOPE_DELETE_STATUS) {
      return jsonResp(clone(server.cleanup))
    }
    if (u === API_ENHANCEMENTS) {
      return jsonResp({
        ok: true,
        batchToolCalls: { enabled: false, effective: false, restartRequired: false },
        disableWaitAgent: { enabled: false, effective: false, restartRequired: false },
      })
    }
    if (u.startsWith(`${API_ENTRIES}?`)) {
      const params = new URL(u, 'http://c03.test').searchParams
      return await new Promise((resolve, reject) => {
        requests.entries.push({
          url: u,
          params,
          resolve: (payload) => resolve(jsonResp(payload)),
          reject: (err) => reject(err),
        })
      })
    }
    if (opts && opts.method === 'POST') {
      const body = parseBody(opts)
      requests.posts.push({ url: u, body, headers: opts.headers || {} })
      if (u === API_SCOPE_RENAME) {
        if (body && body.dryRun === true) {
          return jsonResp({
            ok: true,
            canRename: true,
            willMerge: false,
            from: body.from,
            to: body.to,
            before: {
              total: { all: 3, active: 3 },
              tables: {
                rules: { all: 1, active: 1, minId: 1, maxId: 1 },
                logs: { all: 1, active: 1, minId: 1, maxId: 1 },
                archive: { all: 1, active: 1, minId: 1, maxId: 1 },
              },
            },
            targetBefore: { total: { all: 0, active: 0 }, tables: {} },
            expectAfter: { total: 3 },
          })
        }
        server.renameScope(body?.from, body?.to)
        return jsonResp({
          ok: true,
          from: body?.from,
          to: body?.to,
          merged: false,
          total: 3,
          verify: {
            ok: true,
            checks: [
              { check: 'old-empty', table: 'rules', ok: true, want: 0, got: 0 },
              { check: 'counts', table: 'logs', ok: true, want: 3, got: 3 },
            ],
          },
          before: {
            total: { all: 3, active: 3 },
            tables: {
              rules: { all: 1, active: 1, minId: 1, maxId: 1 },
              logs: { all: 1, active: 1, minId: 1, maxId: 1 },
              archive: { all: 1, active: 1, minId: 1, maxId: 1 },
            },
          },
          targetBefore: null,
          after: {
            to: {
              total: { all: 3, active: 3 },
              tables: {
                rules: { all: 1, active: 1, minId: 1, maxId: 1 },
                logs: { all: 1, active: 1, minId: 1, maxId: 1 },
                archive: { all: 1, active: 1, minId: 1, maxId: 1 },
              },
            },
          },
          stateSynced: null,
        })
      }
      if (u === API_SCOPE_DELETE_UNLOCK) {
        return jsonResp({
          ok: true,
          ttlMs: 600000,
          expiresAt: Date.now() + 600000,
        })
      }
      if (u === API_SCOPE_DELETE_ARM) {
        return jsonResp({
          ok: true,
          token: 'tok-c03',
          ttlMs: 300000,
          expiresAt: Date.now() + 300000,
        })
      }
      if (u === API_SCOPE_DELETE_DO) {
        server.removeScope(body?.scope)
        return jsonResp({
          ok: true,
          scope: body?.scope,
          total: 3,
          deleted: { rules: 1, logs: 1, archive: 1 },
          backupPath: '<test-backup>',
          vacuum: { ok: true },
        })
      }
      return jsonResp({ ok: true, hard: false, text: '' })
    }
    if (u === '/api/dsh-memory/persona-check') {
      return jsonResp({ ok: true, issues: [], count: 0 })
    }
    return jsonResp({ ok: true })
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
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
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
    server,
    releaseKnownScopes() {
      server.holdKnown = false
      const states = pendingState.splice(0)
      const lists = pendingScope.splice(0)
      for (const resolve of states) resolve()
      for (const resolve of lists) resolve()
    },
    makeRuntime,
  }
}

const mkRules = (entries, scopes) => ({
  ok: true,
  table: 'rules',
  entries,
  total: entries.length,
  scopes,
})
const mkProfile = (entries, scopes) => ({
  ok: true,
  table: 'profile',
  entries,
  total: entries.length,
  scopes,
})
const mkEmotion = (entries, scopes) => ({
  ok: true,
  table: 'emotion',
  entries,
  total: entries.length,
  scopes,
})
const mkLogs = (entries, scopes) => ({
  ok: true,
  table: 'logs',
  entries,
  total: entries.length,
  scopes,
})

const rulesScopeSelect = (rt) => findSelectByOptionValue(rt, '__global__')
const logScopeSelect = (rt) => findSelectByOptionText(rt, '全部项目')

async function runSuite(src) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail })
    return !!ok
  }
  const settle = async (rt) => {
    for (let i = 0; i < 10; i++) {
      await tick()
      rt.flush()
    }
  }
  const lastEntry = (env) => env.requests.entries[env.requests.entries.length - 1]
  const boot = async (initial) => {
    const env = createHarness(src, initial)
    const rt = env.makeRuntime(() => env.MemoryPanel({}))
    rt.flush()
    await settle(rt)
    return { env, rt }
  }

  const selectLogScope = async (env, rt, value, scopes) => {
    const sel = logScopeSelect(rt)
    check(`流水页有项目下拉（准备选 ${value}）`, !!sel)
    if (!sel) return
    sel.props.onChange({ target: { value } })
    rt.flush()
    const req = lastEntry(env)
    req.resolve(
      mkLogs(
        [{ id: 1, text: 'log-1', summary: 's', kind: 'log', scope: value, status: 'active' }],
        scopes,
      ),
    )
    await settle(rt)
  }

  const performRenameUi = async (env, rt, from, to) => {
    clickButton(rt, '工作区改名')
    await settle(rt)
    const wsSelect = findSelectByOptionValue(rt, from)
    if (!wsSelect) throw new Error(`改名页找不到源工作区选项：${from}`)
    wsSelect.props.onChange({ target: { value: from } })
    rt.flush()
    const toInput = findInputByPlaceholder(rt, '新名字（不是路径）')
    if (!toInput) throw new Error('改名页找不到新名字输入框')
    toInput.props.onChange({ target: { value: to } })
    rt.flush()
    clickButton(rt, '预览影响')
    await settle(rt)
    clickButton(rt, '开始迁移')
    rt.flush()
    clickButton(rt, '确认迁移')
    await settle(rt)
  }

  // ============================================================
  // ① 规则页：真实 doRename 后旧 scope 从选项消失 → 回 __global__ 并重载
  // ============================================================
  {
    const envOpts = {
      state: { projects: [{ scope: 'projA' }, { scope: 'projB' }] },
      scopeList: [
        { scope: 'projA', total: 3, tables: { rules: 1, logs: 1, archive: 1 } },
        { scope: 'projB', total: 2, tables: { rules: 1, logs: 0, archive: 1 } },
      ],
    }
    const { env, rt } = await boot(envOpts)
    const initial = env.requests.entries[0]
    initial.resolve(
      mkRules(
        [{ id: 1, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
          { scope: 'projB', n: 1 },
        ],
      ),
    )
    await settle(rt)
    const sel0 = rulesScopeSelect(rt)
    check(
      '① 初始规则页 scope 选项含 projA/projB（来自 knownScopes）',
      !!sel0 && optionValues(sel0).includes('projA') && optionValues(sel0).includes('projB'),
    )
    sel0.props.onChange({ target: { value: 'projA' } })
    rt.flush()
    const reqA = lastEntry(env)
    reqA.resolve(
      mkRules(
        [{ id: 1, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
          { scope: 'projB', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check(
      '① 选中 projA 后下拉值 = projA、请求带 scope=projA',
      rulesScopeSelect(rt)?.props.value === 'projA' &&
        reqA.params.get('scope') === 'projA' &&
        lastEntry(env).params.get('scope') === 'projA',
    )

    await performRenameUi(env, rt, 'projA', 'projC')
    const renamePost = env.requests.posts.find(
      (p) => p.url === API_SCOPE_RENAME && p.body && p.body.dryRun !== true,
    )
    check(
      '① 真实改名 POST 已发出（projA → projC）',
      !!renamePost && renamePost.body.from === 'projA' && renamePost.body.to === 'projC',
    )

    clickButton(rt, '规则与偏好')
    await settle(rt)
    const reqOld = lastEntry(env)
    check(
      '① 回到规则页先按旧选择发请求（scope=projA，随后由校验纠正）',
      reqOld.params.get('table') === 'rules' && reqOld.params.get('scope') === 'projA',
    )
    const resetStartIndex = env.requests.entries.indexOf(reqOld) + 1
    reqOld.resolve(
      mkRules(
        [{ id: 2, text: 'rule-c', kind: 'pref', scope: 'projC', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projB', n: 1 },
          { scope: 'projC', n: 1 },
        ],
      ),
    )
    await settle(rt)
    const reqReset = env.requests.entries[resetStartIndex]
    const selAfter = rulesScopeSelect(rt)
    check(
      '① 旧值消失后自动回 __global__ 且触发重载（请求带 scope=__global__）',
      !!reqReset &&
        reqReset.params.get('scope') === '__global__' &&
        selAfter?.props.value === '__global__',
    )
    check(
      '① 下拉选项不再含 projA、含 projC（值与真实选项一致）',
      !!selAfter &&
        !optionValues(selAfter).includes('projA') &&
        optionValues(selAfter).includes('projC') &&
        optionValues(selAfter).includes('projB'),
    )
    if (reqReset) {
      reqReset.resolve(
        mkRules(
          [{ id: 2, text: 'rule-c', kind: 'pref', scope: 'projC', status: 'active' }],
          [
            { scope: '__global__', n: 0 },
            { scope: 'projB', n: 1 },
            { scope: 'projC', n: 1 },
          ],
        ),
      )
      await settle(rt)
    }
    const afterReqs = env.requests.entries.slice(resetStartIndex)
    check(
      '① 重置后的请求不再带旧 scope=projA',
      afterReqs.length > 0 && afterReqs.every((r) => r.params.get('scope') !== 'projA'),
    )
    check(
      '① 重置后下拉仍为 __global__（未回弹）',
      rulesScopeSelect(rt)?.props.value === '__global__',
    )
  }

  // ============================================================
  // ② 流水页：真实 doRename 后 logScope 消失 → 回 '' 并重载
  // ============================================================
  {
    const envOpts = {
      state: { projects: [{ scope: 'projA' }, { scope: 'projB' }] },
      scopeList: [
        { scope: 'projA', total: 3, tables: { rules: 1, logs: 1, archive: 1 } },
        { scope: 'projB', total: 2, tables: { rules: 0, logs: 1, archive: 1 } },
      ],
    }
    const { env, rt } = await boot(envOpts)
    env.requests.entries[0].resolve(
      mkRules(
        [],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
          { scope: 'projB', n: 1 },
        ],
      ),
    )
    await settle(rt)
    clickButton(rt, '记忆流水')
    await settle(rt)
    const logReq0 = lastEntry(env)
    logReq0.resolve(
      mkLogs(
        [{ id: 9, text: 'log-9', summary: 's', kind: 'log', scope: 'projA', status: 'active' }],
        [{ scope: 'projA', n: 1 }],
      ),
    )
    await settle(rt)
    check(
      '② 流水页初始下拉可选 projA',
      !!logScopeSelect(rt) && optionValues(logScopeSelect(rt)).includes('projA'),
    )
    logScopeSelect(rt).props.onChange({ target: { value: 'projA' } })
    rt.flush()
    const reqFiltered = lastEntry(env)
    reqFiltered.resolve(
      mkLogs(
        [{ id: 9, text: 'log-9', summary: 's', kind: 'log', scope: 'projA', status: 'active' }],
        [
          { scope: 'projA', n: 1 },
          { scope: 'projB', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check(
      '② 选中 logScope=projA 后请求带 scope=projA',
      reqFiltered.params.get('scope') === 'projA' &&
        logScopeSelect(rt)?.props.value === 'projA',
    )

    await performRenameUi(env, rt, 'projA', 'projC')
    clickButton(rt, '记忆流水')
    await settle(rt)
    const reqOld = lastEntry(env)
    check(
      '② 改名后回流水页先按旧 logScope 发请求（scope=projA）',
      reqOld.params.get('table') === 'logs' && reqOld.params.get('scope') === 'projA',
    )
    const resetStartIndex = env.requests.entries.indexOf(reqOld) + 1
    reqOld.resolve(
      mkLogs([], [
        { scope: 'projB', n: 1 },
        { scope: 'projC', n: 0 },
      ]),
    )
    await settle(rt)
    const reqReset = env.requests.entries[resetStartIndex]
    const selAfter = logScopeSelect(rt)
    check(
      '② 旧 logScope 消失后回空并重载（新请求不带 scope）',
      !!reqReset &&
        reqReset.params.get('scope') === null &&
        selAfter?.props.value === '',
    )
    check(
      '② 流水页下拉不再含 projA',
      !!selAfter && !optionValues(selAfter).includes('projA'),
    )
    if (reqReset) {
      reqReset.resolve(
        mkLogs([], [
          { scope: 'projB', n: 1 },
          { scope: 'projC', n: 0 },
        ]),
      )
      await settle(rt)
    }
    const afterReqs = env.requests.entries.slice(resetStartIndex)
    check(
      '② 重置后的请求不再带旧 scope=projA',
      afterReqs.length > 0 && afterReqs.every((r) => r.params.get('scope') !== 'projA'),
    )
  }

  // ============================================================
  // ③ 流水页：真实 doCleanup（删除成功路径）后 logScope 消失 → 回 ''
  // ============================================================
  {
    const cleanupScopes = [
      {
        scope: 'projX',
        forbidden: false,
        shared: false,
        dirs: [],
        tables: { rules: 1, logs: 1, archive: 1 },
        total: 3,
      },
      {
        scope: 'projY',
        forbidden: false,
        shared: false,
        dirs: [],
        tables: { rules: 1, logs: 1, archive: 1 },
        total: 3,
      },
    ]
    const envOpts = {
      state: { projects: [{ scope: 'projX' }, { scope: 'projY' }] },
      scopeList: [
        { scope: 'projX', total: 3, tables: { rules: 1, logs: 1, archive: 1 } },
        { scope: 'projY', total: 3, tables: { rules: 1, logs: 1, archive: 1 } },
      ],
      cleanup: { ok: true, locked: false, expiresAt: Date.now() + 600000, scopes: cleanupScopes },
    }
    const { env, rt } = await boot(envOpts)
    env.requests.entries[0].resolve(
      mkRules([], [
        { scope: 'projX', n: 1 },
        { scope: 'projY', n: 1 },
      ]),
    )
    await settle(rt)
    clickButton(rt, '记忆流水')
    await settle(rt)
    const logReq0 = lastEntry(env)
    logReq0.resolve(
      mkLogs(
        [{ id: 5, text: 'log-x', summary: 's', kind: 'log', scope: 'projX', status: 'active' }],
        [
          { scope: 'projX', n: 1 },
          { scope: 'projY', n: 1 },
        ],
      ),
    )
    await settle(rt)
    await selectLogScope(env, rt, 'projX', [
      { scope: 'projX', n: 1 },
      { scope: 'projY', n: 1 },
    ])
    check('③ 清理前 logScope 选中 projX', logScopeSelect(rt)?.props.value === 'projX')

    clickButton(rt, '工作区清理')
    await settle(rt)
    const cleanupRow = collect(rt.getTree()).find(
      (e) =>
        e.type === 'div' &&
        typeof e.props.onClick === 'function' &&
        textOf(e).includes('规则 1 · 流水 1') &&
        textOf(e).includes('projX'),
    )
    check('③ 清理页能点选 projX', !!cleanupRow)
    if (cleanupRow) cleanupRow.props.onClick()
    rt.flush()
    const nameInput = findInputByPlaceholder(rt, '完整 scope 名')
    const countInput = findInputByPlaceholder(rt, '合计行数')
    check('③ 清理双确认输入框存在', !!nameInput && !!countInput)
    if (nameInput && countInput) {
      nameInput.props.onChange({ target: { value: 'projX' } })
      countInput.props.onChange({ target: { value: '3' } })
      rt.flush()
    }
    clickButton(rt, '武装删除')
    await settle(rt)
    check('③ 武装成功出现「删除…」', !!collect(rt.getTree()).find((e) => e.type === 'button' && textOf(e) === '删除…'))
    clickButton(rt, '删除…')
    rt.flush()
    clickButton(rt, '确认删除')
    await settle(rt)
    const deletePost = env.requests.posts.find((p) => p.url === API_SCOPE_DELETE_DO)
    check(
      '③ 真实 doCleanup 删除 POST 已发出（projX）',
      !!deletePost && deletePost.body.scope === 'projX',
    )
    check(
      '③ 清理成功后服务端/页面数据已不含 projX',
      !env.server.state.projects.some((p) => p.scope === 'projX') &&
        env.server.cleanup.scopes.every((s) => s.scope !== 'projX'),
    )

    clickButton(rt, '记忆流水')
    await settle(rt)
    const reqOld = lastEntry(env)
    const resetStartIndex = env.requests.entries.indexOf(reqOld) + 1
    reqOld.resolve(
      mkLogs([], [
        { scope: 'projY', n: 1 },
      ]),
    )
    await settle(rt)
    const reqReset = env.requests.entries[resetStartIndex]
    check(
      '③ 清理后回流水页：旧 logScope 消失 → 回空并重载',
      !!reqReset &&
        reqReset.params.get('scope') === null &&
        logScopeSelect(rt)?.props.value === '',
    )
    if (reqReset) {
      reqReset.resolve(
        mkLogs([], [
          { scope: 'projY', n: 1 },
        ]),
      )
      await settle(rt)
    }
    const afterReqs = env.requests.entries.slice(resetStartIndex)
    check(
      '③ 清理重置后不再带旧 scope=projX',
      afterReqs.length > 0 && afterReqs.every((r) => r.params.get('scope') !== 'projX'),
    )
  }

  // ============================================================
  // ④ 删空：真实 EntryRow 删除最后一条流水，scopes 里 projZ 消失 → 回 ''
  // ============================================================
  {
    const envOpts = {
      state: { projects: [{ scope: 'projZ' }, { scope: 'projW' }] },
      scopeList: [
        { scope: 'projZ', total: 1, tables: { rules: 0, logs: 1, archive: 0 } },
        { scope: 'projW', total: 1, tables: { rules: 0, logs: 1, archive: 0 } },
      ],
    }
    const { env, rt } = await boot(envOpts)
    env.requests.entries[0].resolve(
      mkRules([], [
        { scope: 'projZ', n: 1 },
        { scope: 'projW', n: 1 },
      ]),
    )
    await settle(rt)
    clickButton(rt, '记忆流水')
    await settle(rt)
    const logReq0 = lastEntry(env)
    logReq0.resolve(
      mkLogs(
        [{ id: 31, text: 'log-z', summary: 's', kind: 'log', scope: 'projZ', status: 'active' }],
        [
          { scope: 'projZ', n: 1 },
          { scope: 'projW', n: 1 },
        ],
      ),
    )
    await settle(rt)
    await selectLogScope(env, rt, 'projZ', [
      { scope: 'projZ', n: 1 },
      { scope: 'projW', n: 1 },
    ])
    const rowEl = entryRows(rt).find((e) => e.props.item && e.props.item.scope === 'projZ')
    check('④ 删空前流水行存在且带 projZ', !!rowEl)
    let reqAfterDelete = null
    if (rowEl) {
      const rowRt = env.makeRuntime(() => rowEl.type(rowEl.props))
      rowRt.flush()
      clickRowButton(rowRt, '删除')
      clickRowButton(rowRt, '确认删除？')
      await settle(rowRt)
      await settle(rt)
      reqAfterDelete = lastEntry(env)
      check(
        '④ 删除后触发按旧 logScope 重载（scope=projZ）',
        reqAfterDelete.params.get('table') === 'logs' &&
          reqAfterDelete.params.get('scope') === 'projZ',
      )
      const resetStartIndex = env.requests.entries.indexOf(reqAfterDelete) + 1
      reqAfterDelete.resolve(
        mkLogs([], [
          { scope: 'projW', n: 1 },
        ]),
      )
      await settle(rt)
      const reqReset = env.requests.entries[resetStartIndex]
      check(
        '④ 最后一条删空后 projZ 从 scopes 消失 → logScope 回空并重载',
        !!reqReset &&
          reqReset.params.get('scope') === null &&
          logScopeSelect(rt)?.props.value === '',
      )
      if (reqReset) {
        reqReset.resolve(
          mkLogs([], [
            { scope: 'projW', n: 1 },
          ]),
        )
        await settle(rt)
      }
      const afterReqs = env.requests.entries.slice(resetStartIndex)
      check(
        '④ 重置后的请求不再带 scope=projZ',
        afterReqs.length > 0 && afterReqs.every((r) => r.params.get('scope') !== 'projZ'),
      )
    }
  }

  // ============================================================
  // ⑤ 正向：刷新后当前值仍在新选项集 → 保留选择、不额外重载
  // ============================================================
  {
    const envOpts = {
      state: { projects: [{ scope: 'projA' }] },
      scopeList: [{ scope: 'projA', total: 3, tables: { rules: 1, logs: 1, archive: 1 } }],
    }
    const { env, rt } = await boot(envOpts)
    env.requests.entries[0].resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    rulesScopeSelect(rt).props.onChange({ target: { value: 'projA' } })
    rt.flush()
    const reqSel = lastEntry(env)
    reqSel.resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check('⑤ 前置：规则页 scope=projA', rulesScopeSelect(rt)?.props.value === 'projA')

    const countBefore = env.requests.entries.length
    const rowEl = entryRows(rt).find((e) => e.props.item && e.props.item.scope === 'projA')
    check('⑤ 规则行存在（用于触发刷新）', !!rowEl)
    if (rowEl) {
      rowEl.props.onChanged()
      rt.flush()
      const reqRefresh = lastEntry(env)
      check(
        '⑤ 刷新请求带 scope=projA',
        env.requests.entries.length === countBefore + 1 &&
          reqRefresh.params.get('scope') === 'projA',
      )
      reqRefresh.resolve(
        mkRules(
          [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
          [
            { scope: '__global__', n: 0 },
            { scope: 'projA', n: 1 },
          ],
        ),
      )
      await settle(rt)
      check(
        '⑤ 选项刷新后仍含 projA：保留选择、无额外重载',
        rulesScopeSelect(rt)?.props.value === 'projA' &&
          env.requests.entries.length === countBefore + 1,
      )
    }

    // 切去 profile 再回来：knownScopes 重新拉取仍含 projA → 保留
    const beforeReturnCount = env.requests.entries.length
    clickButton(rt, '用户画像')
    await settle(rt)
    lastEntry(env).resolve(mkProfile([], []))
    await settle(rt)
    clickButton(rt, '规则与偏好')
    await settle(rt)
    const reqBack = lastEntry(env)
    check('⑤ 回到规则页：load 依赖仍是 projA', reqBack.params.get('scope') === 'projA')
    reqBack.resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check(
      '⑤ 切页签回来 knownScopes 仍含 projA：保留选择、无 __global__ 回退请求',
      rulesScopeSelect(rt)?.props.value === 'projA' &&
        env.requests.entries
          .slice(beforeReturnCount)
          .every((r) => r.params.get('scope') !== '__global__'),
    )
  }

  // ============================================================
  // ⑥ 边界：profile / emotion 页 scopes 为空，不误重置规则页 scope
  // ============================================================
  {
    const envOpts = {
      state: { projects: [{ scope: 'projA' }] },
      scopeList: [{ scope: 'projA', total: 3, tables: { rules: 1, logs: 1, archive: 1 } }],
    }
    const { env, rt } = await boot(envOpts)
    env.requests.entries[0].resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    rulesScopeSelect(rt).props.onChange({ target: { value: 'projA' } })
    rt.flush()
    lastEntry(env).resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check('⑥ 前置：规则页 scope=projA', rulesScopeSelect(rt)?.props.value === 'projA')
    const beforeLeave = env.requests.entries.length

    clickButton(rt, '用户画像')
    await settle(rt)
    const reqProfile = lastEntry(env)
    reqProfile.resolve(mkProfile([], []))
    await settle(rt)
    check(
      '⑥ profile 页 scopes=[] 不触发任何回退请求（当前页签不校验）',
      env.requests.entries.length === beforeLeave + 1 &&
        lastEntry(env) === reqProfile,
    )

    clickButton(rt, '情绪记录')
    await settle(rt)
    const reqEmo = lastEntry(env)
    reqEmo.resolve(mkEmotion([], []))
    await settle(rt)
    check(
      '⑥ emotion 页 scopes=[] 不触发任何回退请求',
      env.requests.entries.length === beforeLeave + 2 && lastEntry(env) === reqEmo,
    )

    clickButton(rt, '规则与偏好')
    await settle(rt)
    const reqBack = lastEntry(env)
    check(
      '⑥ 回规则页仍按 scope=projA 请求（scope 未被 profile/emotion 误重置）',
      reqBack.params.get('scope') === 'projA',
    )
    reqBack.resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check(
      '⑥ 规则页下拉仍为 projA',
      rulesScopeSelect(rt)?.props.value === 'projA',
    )
  }

  // ============================================================
  // ⑦ 边界：初始 knownScopes 拉取未完成/为空不误重置；拉取后仍包含则保留
  // ============================================================
  {
    const envOpts = {
      state: { projects: [{ scope: 'projA' }] },
      scopeList: [{ scope: 'projA', total: 3, tables: { rules: 1, logs: 1, archive: 1 } }],
      holdKnown: true,
    }
    const { env, rt } = await boot(envOpts)
    // knownScopes 的 /state 与 /scope/list 仍挂起（knownScopes 仍是初始 []）
    env.requests.entries[0].resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check(
      '⑦ knownScopes 挂起中：规则页仍可用 entries.scopes 里的 projA',
      optionValues(rulesScopeSelect(rt)).includes('projA'),
    )
    rulesScopeSelect(rt).props.onChange({ target: { value: 'projA' } })
    rt.flush()
    const reqSel = lastEntry(env)
    reqSel.resolve(
      mkRules(
        [{ id: 2, text: 'rule-a', kind: 'pref', scope: 'projA', status: 'active' }],
        [
          { scope: '__global__', n: 0 },
          { scope: 'projA', n: 1 },
        ],
      ),
    )
    await settle(rt)
    check('⑦ 前置：scope=projA', rulesScopeSelect(rt)?.props.value === 'projA')
    const beforeRefresh = env.requests.entries.length

    // knownScopes 仍未就绪；此刻 scopes 里 projA 消失，也不能把“空的已知工作区”当权威
    const rowEl = entryRows(rt).find((e) => e.props.item && e.props.item.scope === 'projA')
    if (!rowEl) throw new Error('⑦ 找不到 projA 规则行')
    rowEl.props.onChanged()
    rt.flush()
    const reqRefresh = lastEntry(env)
    reqRefresh.resolve(mkRules([], []))
    await settle(rt)
    check(
      '⑦ knownScopes 拉取未完成时 scopes=[] 不重置 scope（不把空集当权威）',
      rulesScopeSelect(rt)?.props.value === 'projA' &&
        env.requests.entries.length === beforeRefresh + 1,
    )

    // 放行 knownScopes 拉取：/state 与 /scope/list 都仍列出 projA
    env.releaseKnownScopes()
    await settle(rt)
    check(
      '⑦ knownScopes 拉取完成且仍含 projA：保留选择、无额外重载',
      rulesScopeSelect(rt)?.props.value === 'projA' &&
        env.requests.entries.length === beforeRefresh + 1,
    )
    check(
      '⑦ knownScopes 就绪后下拉仍含 projA（来源正确）',
      optionValues(rulesScopeSelect(rt)).includes('projA'),
    )
  }

  return results
}

// ============================================================
// 正式运行：基线
// ============================================================
console.log('=== C03 MemoryPanel scope/logScope 选择校验：行为回归 ===')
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
const MUTATIONS = [
  {
    name: 'M1 去掉规则页失效重置（scope 不回 __global__）',
    mutate(src) {
      const from = "          if (!options.has(scope)) setScope('__global__')"
      if (!src.includes(from)) throw new Error('M1 锚点不存在')
      return src.replace(from, '          /* [mutation] rules scope check removed */')
    },
  },
  {
    name: 'M2 去掉流水页失效重置（logScope 不回空）',
    mutate(src) {
      const from = "          if (!options.has(logScope)) setLogScope('')"
      if (!src.includes(from)) throw new Error('M2 锚点不存在')
      return src.replace(from, '          /* [mutation] logScope check removed */')
    },
  },
  {
    name: 'M3 去掉 knownScopes 就绪门（未拉完就拿空集当权威）',
    mutate(src) {
      const from =
        "          if (!entriesReady || entriesTable !== 'rules' || !knownScopesReady.current) return"
      const to = "          if (!entriesReady || entriesTable !== 'rules') return"
      if (!src.includes(from)) throw new Error('M3 锚点不存在')
      return src.replace(from, to)
    },
  },
  {
    name: 'M4 规则页选项去掉 knownScopes 来源（只信 entries.scopes）',
    mutate(src) {
      const from = "          const options = new Set(['__global__', '', ...knownScopes])"
      const to = "          const options = new Set(['__global__', ''])"
      if (!src.includes(from)) throw new Error('M4 锚点不存在')
      return src.replace(from, to)
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c03-scope-selection-'))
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

console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异）`,
)
process.exit(baseFail === 0 && mutFail === 0 ? 0 : 1)
