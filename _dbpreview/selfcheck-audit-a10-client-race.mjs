/**
 * 回归：A10 客户端页签/筛选竞态（2026-12-28 新增）。
 *
 * 四页签共用 entries：旧实现切 tab 后旧行立刻按新 `TAB_TABLE[tab]` 渲染，
 * 加载中按钮仍可点；旧请求晚到还能覆盖新结果。这里用**真实 client.js 源码**
 * 在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/服务、不碰真实记忆根），
 * 直接点击真实页签按钮与真实 EntryRow 按钮，断言行为：
 *   ① 慢查询 A → 切 tab B，B 先回、A 后回：最终是 B 的数据；
 *   ② A 响应先回但当前 tab 已变（新 load 尚未发）：按当前视图丢弃；
 *   ③ 新请求失败：旧 tab 的行被清掉、错误可见；切回旧 tab 加载中不重现旧行；
 *   ④ payload.table 与请求表不一致：不写 entries/scopes/total；
 *   ⑤ 行操作：跨 tab 加载中旧行仍带自己的 table（不贴新表），按钮 disabled
 *      且不发请求；EntryRow 自己的修改/停用/删除 payload 始终带自己的 table；
 *   ⑥ 正常 tab 切换、分页、筛选、onChanged 重载仍工作；旧筛选响应不覆盖新筛选。
 *
 * 变异自证：系统临时目录源码副本，分别去掉请求号、去掉 payload.table 校验、
 * 恢复用 `TAB_TABLE[tab]` 给行贴表、不传 busy、EntryRow 忽略外层 busy，
 * 每个变异至少红 1 条；finally 清理副本，不留 `.mutbak`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'client.js')
const REAL_SRC = fs.readFileSync(CLIENT_PATH, 'utf8')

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

const sameDeps = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((v, i) => Object.is(v, b[i]))

/**
 * 在 VM 里装载真实 client.js，返回真实 MemoryPanel / EntryRow 所需的运行环境。
 * - React 是共享的 hook 调度器（current 指向当前渲染的组件实例）
 * - fetch 只回放测试数据；/entries 请求进入 deferred 队列，由用例决定响应顺序
 */
function createHarness(src) {
  let captured = null
  let current = null
  const requests = { entries: [], posts: [] }

  const jsonResp = (payload) => ({
    ok: true,
    status: 200,
    async json() {
      return payload
    },
  })
  const statePayload = {
    ok: true,
    versions: { plugin: '0.0.0-a10-test' },
    db: { ok: true, path: '<test>', total: 0 },
    health: { checked: true, ok: true, total: 1, failed: [] },
    projects: [],
    root: '',
    heartbeat: '',
  }

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u === '/api/dsh-memory/state') return jsonResp(statePayload)
    if (u === '/api/dsh-memory/scope/list') return jsonResp({ ok: true, scopes: [] })
    if (u === '/api/dsh-memory/enhancements') {
      return jsonResp({
        ok: true,
        batchToolCalls: { enabled: false, effective: false, restartRequired: false },
        disableWaitAgent: { enabled: false, effective: false, restartRequired: false },
      })
    }
    if (u.startsWith('/api/dsh-memory/entries?')) {
      const params = new URL(u, 'http://a10.test').searchParams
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
      let body = null
      try {
        body = JSON.parse(opts.body)
      } catch {
        body = null
      }
      requests.posts.push({ url: u, body, headers: opts.headers || {} })
      return jsonResp({ ok: true, hard: false, text: '' })
    }
    if (u === '/api/dsh-memory/persona-check') return jsonResp({ ok: true, issues: [], count: 0 })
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
      // 擦除器会碰 DOM，用例不安装；只执行槽位注册等纯注册 effect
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
  }
}

const mkRules = (entries, extra = {}) => ({
  ok: true,
  table: 'rules',
  entries,
  total: extra.total ?? entries.length,
  scopes: extra.scopes ?? [{ scope: '__global__', n: entries.length }],
})
const mkProfile = (entries, extra = {}) => ({
  ok: true,
  table: 'profile',
  entries,
  total: extra.total ?? entries.length,
  scopes: extra.scopes ?? [{ scope: '__global__', n: entries.length }],
})
const mkLogs = (entries, extra = {}) => ({
  ok: true,
  table: 'logs',
  entries,
  total: extra.total ?? entries.length,
  scopes: extra.scopes ?? [{ scope: 'proj-A', n: entries.length }],
})

function logsRange(from, to) {
  const rows = []
  for (let i = from; i <= to; i++) {
    rows.push({
      id: i,
      text: `log-${i}`,
      summary: `summary-${i}`,
      kind: 'log',
      scope: 'proj-A',
      status: 'active',
    })
  }
  return rows
}

async function runSuite(src) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail })
    return !!ok
  }
  const lastEntry = (env) => env.requests.entries[env.requests.entries.length - 1]
  const settle = async (rt) => {
    for (let i = 0; i < 4; i++) {
      await tick()
      rt.flush()
    }
  }
  const boot = async () => {
    const env = createHarness(src)
    const rt = env.makeRuntime(() => env.MemoryPanel({}))
    rt.flush()
    await settle(rt)
    return { env, rt }
  }
  const renderRow = (env, rowElement, props) => {
    const rowFn = rowElement.type
    const rowRt = env.makeRuntime(() => rowFn(props))
    rowRt.flush()
    return rowRt
  }

  // ============================================================
  // ① 慢查询 A → 切 tab B，B 先回、A 后回
  // ============================================================
  {
    const { env, rt } = await boot()
    const reqA = env.requests.entries[0]
    check('① 初始进入 rules 发起 table=rules 请求', reqA.params.get('table') === 'rules')
    clickButton(rt, '用户画像')
    const reqB = lastEntry(env)
    check(
      '① 切到画像页后发起新请求（table=profile）',
      reqB !== reqA && reqB.params.get('table') === 'profile',
    )
    reqB.resolve(
      mkProfile([
        { id: 7, text: 'profile-B', kind: 'profile', scope: '__global__', status: 'active' },
      ]),
    )
    await settle(rt)
    let rows = entryRows(rt)
    check(
      '① B 先回后列表展示 B 的条目',
      rows.length === 1 &&
        rows[0].props.table === 'profile' &&
        rows[0].props.item.text === 'profile-B' &&
        textOf(rt.getTree()).includes('共 1 条'),
    )
    check('① B 回后解除加载态', !textOf(rt.getTree()).includes('读取中…'))

    reqA.resolve(
      mkRules(
        [{ id: 99, text: 'rules-A-late', kind: 'pref', scope: '__global__', status: 'active' }],
        { total: 99, scopes: [{ scope: '__global__', n: 99 }] },
      ),
    )
    await settle(rt)
    rows = entryRows(rt)
    const treeText = textOf(rt.getTree())
    check(
      '① A 后回不覆盖 B 的 entries',
      rows.length === 1 &&
        rows[0].props.table === 'profile' &&
        rows[0].props.item.text === 'profile-B' &&
        !treeText.includes('rules-A-late'),
    )
    check(
      '① A 后回不覆盖 B 的 total / message / busy',
      treeText.includes('共 1 条') && !treeText.includes('共 99 条') && !treeText.includes('读取中…'),
    )
  }

  // ============================================================
  // ② A 响应先回但当前 tab 已变（新 load 的 effect 尚未执行）
  // ============================================================
  {
    const { env, rt } = await boot()
    const reqA = env.requests.entries[0]
    findButton(rt, '记忆流水').props.onClick() // 只改 tab 状态
    rt.renderOnly() // 渲染出新 tab，但挂起 effect（不执行新 load）
    reqA.resolve(
      mkRules([
        { id: 88, text: 'rules-late-view-changed', kind: 'pref', scope: '__global__', status: 'active' },
      ]),
    )
    await tick()
    rt.renderOnly() // 若旧响应写了状态，这里会把旧行渲染在 log 页签下
    check(
      '② tab 已变时 A 响应被丢弃（未写入 entries）',
      entryRows(rt).length === 0 && !textOf(rt.getTree()).includes('rules-late-view-changed'),
    )
    rt.flush() // 执行挂起的 log load effect
    const reqLog = lastEntry(env)
    check(
      '② 新 tab 仍正常发起自己的请求（table=logs）',
      reqLog !== reqA && reqLog.params.get('table') === 'logs',
    )
    reqLog.resolve(
      mkLogs([{ id: 9, text: 'log-ok', summary: 's', kind: 'log', scope: 'proj-A', status: 'active' }]),
    )
    await settle(rt)
    const rows = entryRows(rt)
    check(
      '② log 响应正常展示',
      rows.length === 1 && rows[0].props.table === 'logs' && rows[0].props.item.text === 'log-ok',
    )
  }

  // ============================================================
  // ③ 同一视图两次重载乱序 + 旧请求失败不写错误
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(
      mkRules([{ id: 1, text: 'v1', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    let row = entryRows(rt)[0]
    check('③ 初始 rules 行展示', !!row && row.props.item.text === 'v1')

    row.props.onChanged()
    rt.flush()
    const r1 = lastEntry(env)
    row.props.onChanged()
    rt.flush()
    const r2 = lastEntry(env)
    check(
      '③ 同视图两次重载发出两个同 URL 请求',
      r1 !== r2 && r1.url === r2.url && r1.params.get('table') === 'rules',
    )
    r2.resolve(
      mkRules([{ id: 2, text: 'v2-new', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '③ 最新请求结果展示',
      entryRows(rt).some((e) => e.props.item.text === 'v2-new'),
    )
    r1.resolve(
      mkRules([{ id: 3, text: 'v1-old', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '③ 旧请求（同 key）晚到不覆盖新结果',
      entryRows(rt).some((e) => e.props.item.text === 'v2-new') &&
        !entryRows(rt).some((e) => e.props.item.text === 'v1-old'),
    )

    const row2 = entryRows(rt)[0]
    row2.props.onChanged()
    rt.flush()
    const r3 = lastEntry(env)
    row2.props.onChanged()
    rt.flush()
    const r4 = lastEntry(env)
    r4.resolve(
      mkRules([{ id: 4, text: 'v4-new', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    r3.reject(new Error('旧请求失败'))
    await settle(rt)
    check(
      '③ 旧请求失败不覆盖新结果、也不弹旧错误',
      entryRows(rt).some((e) => e.props.item.text === 'v4-new') &&
        !textOf(rt.getTree()).includes('旧请求失败'),
    )
  }

  // ============================================================
  // ④ 新请求失败：旧 tab 的条目不再按新 tab 渲染，错误可见；重载成功恢复
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(
      mkRules([{ id: 1, text: 'rules-row', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check('④ 初始 rules 行展示', entryRows(rt).length === 1)

    clickButton(rt, '用户画像')
    const reqProfile = lastEntry(env)
    reqProfile.resolve({ ok: false, error: '画像读取失败' })
    await settle(rt)
    check(
      '④ 失败后旧 tab 行不再渲染',
      entryRows(rt).length === 0 && !textOf(rt.getTree()).includes('rules-row'),
    )
    check('④ 失败错误可见', textOf(rt.getTree()).includes('画像读取失败'))
    check('④ 失败后不处于读取中', !textOf(rt.getTree()).includes('读取中…'))

    clickButton(rt, '规则与偏好')
    check(
      '④ 失败已清空旧 entries（切回旧 tab 加载中不立即重现旧行）',
      entryRows(rt).length === 0,
    )
    const reqBack = lastEntry(env)
    reqBack.resolve(
      mkRules([{ id: 2, text: 'rules-restored', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '④ 重载成功后恢复',
      entryRows(rt).some((e) => e.props.item.text === 'rules-restored'),
    )

    clickButton(rt, '情绪记录')
    const reqEmo = lastEntry(env)
    reqEmo.reject(new Error('网络断了'))
    await settle(rt)
    check(
      '④ 网络失败同样清空旧行并显示错误',
      entryRows(rt).length === 0 && textOf(rt.getTree()).includes('网络断了'),
    )
  }

  // ============================================================
  // ⑤ payload.table 与请求/当前 tab 不一致：不写状态
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(
      mkRules([{ id: 1, text: '合法规则-v1', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    const row = entryRows(rt)[0]
    row.props.onChanged()
    rt.flush()
    const req = lastEntry(env)
    req.resolve({
      ok: true,
      table: 'logs',
      entries: [
        { id: 5, text: '跨表脏数据', summary: 's', kind: 'log', scope: 'proj-A', status: 'active' },
      ],
      total: 1,
      scopes: [{ scope: 'proj-A', n: 1 }],
    })
    await settle(rt)
    const rows = entryRows(rt)
    const treeText = textOf(rt.getTree())
    check(
      '⑤ payload.table 不一致 → 不写 entries',
      rows.length === 1 &&
        rows[0].props.item.text === '合法规则-v1' &&
        !treeText.includes('跨表脏数据'),
    )
    check(
      '⑤ 不一致响应不改行身份、不覆盖 message、不卡在读取中',
      rows[0].props.table === 'rules' && !treeText.includes('读取中…'),
    )
  }

  // ============================================================
  // ⑥ 行操作：跨 tab 加载中旧行带自己的 table + busy 禁用；操作 payload 带自己的 table
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(
      mkRules([
        { id: 11, text: 'rules-row-11', kind: 'pref', scope: '__global__', status: 'active' },
      ]),
    )
    await settle(rt)
    clickButton(rt, '用户画像')
    const reqProfile = lastEntry(env)
    let rows = entryRows(rt)
    check(
      '⑥ 跨页签加载中旧行仍带自己的表（rules，不贴 profile）',
      rows.length === 1 &&
        rows[0].props.table === 'rules' &&
        rows[0].props.key === 'rules-11' &&
        rows[0].props.item.id === 11,
    )
    check('⑥ 跨页签加载中旧行收到 busy=true', rows[0].props.busy === true)
    const staleProps = rows[0].props

    // 用真实 EntryRow 渲染这行（保持 busy=true）：按钮全部 disabled 且点击不发请求
    const gapStart = env.requests.posts.length
    const busyRowRt = renderRow(env, rows[0], staleProps)
    for (const label of ['修改', '停用', '删除']) {
      const btn = collect(busyRowRt.getTree()).find(
        (e) => e.type === 'button' && textOf(e) === label,
      )
      check(`⑥ 加载中「${label}」按钮 disabled`, !!btn && btn.props.disabled === true)
      if (btn) btn.props.onClick()
    }
    busyRowRt.flush()
    await tick()
    check('⑥ 加载中点击旧行按钮不发任何请求', env.requests.posts.length === gapStart)

    // 解除外层 busy 后，用旧行自己的 props 操作：payload 必须仍带 rules
    const opProps = {
      ...staleProps,
      busy: false,
      onChanged: () => {},
      onMessage: () => {},
    }
    // 修改
    let opRt = renderRow(env, rows[0], opProps)
    clickRowButton(opRt, '修改')
    const ta = collect(opRt.getTree()).find((e) => e.type === 'textarea')
    check('⑥ busy=false 时修改可进入编辑', !!ta)
    ta.props.onChange({ target: { value: 'rules-row-11-edited' } })
    opRt.flush()
    clickRowButton(opRt, '保存')
    await settle(opRt)
    let post = env.requests.posts[env.requests.posts.length - 1]
    check(
      '⑥ 修改 payload 带自己的 table=rules',
      !!post &&
        post.url.endsWith('/entry/update') &&
        post.body.id === 11 &&
        post.body.table === 'rules' &&
        post.body.text === 'rules-row-11-edited',
    )
    // 停用
    opRt = renderRow(env, rows[0], opProps)
    clickRowButton(opRt, '停用')
    await settle(opRt)
    post = env.requests.posts[env.requests.posts.length - 1]
    check(
      '⑥ 停用 payload 带自己的 table=rules',
      !!post &&
        post.url.endsWith('/entry/status') &&
        post.body.id === 11 &&
        post.body.table === 'rules' &&
        post.body.status === 'stale',
    )
    // 删除（两步确认）
    opRt = renderRow(env, rows[0], opProps)
    clickRowButton(opRt, '删除')
    clickRowButton(opRt, '确认删除？')
    await settle(opRt)
    post = env.requests.posts[env.requests.posts.length - 1]
    check(
      '⑥ 删除 payload 带自己的 table=rules',
      !!post &&
        post.url.endsWith('/entry/delete') &&
        post.body.id === 11 &&
        post.body.table === 'rules',
    )

    // 收尾：profile 响应回来，新行恢复正常
    reqProfile.resolve(
      mkProfile([
        { id: 21, text: 'profile-ok', kind: 'profile', scope: '__global__', status: 'active' },
      ]),
    )
    await settle(rt)
    rows = entryRows(rt)
    check(
      '⑥ 画像响应后展示新行且不再 busy',
      rows.length === 1 &&
        rows[0].props.table === 'profile' &&
        rows[0].props.busy === false &&
        rows[0].props.item.text === 'profile-ok',
    )
  }

  // ============================================================
  // ⑦ 正常 tab 切换 / 分页 / 筛选 / onChanged 重载
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(
      mkRules([{ id: 1, text: 'rule-1', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '⑦ 初始 rules 行与计数展示',
      entryRows(rt).length === 1 && textOf(rt.getTree()).includes('共 1 条'),
    )

    clickButton(rt, '记忆流水')
    const reqLog0 = lastEntry(env)
    check(
      '⑦ 切到 log 请求分页/封顶参数正确',
      reqLog0.params.get('table') === 'logs' &&
        reqLog0.params.get('limit') === '30' &&
        reqLog0.params.get('offset') === '0' &&
        reqLog0.params.get('cap') === '100',
    )
    reqLog0.resolve(mkLogs(logsRange(1, 30), { total: 65 }))
    await settle(rt)
    check(
      '⑦ log 第 1 页展示 30 行与分页文案',
      entryRows(rt).length === 30 &&
        textOf(rt.getTree()).includes('第 1 / 3 页') &&
        textOf(rt.getTree()).includes('共 65 条'),
    )

    clickButton(rt, '下一页 ›')
    const reqLog1 = lastEntry(env)
    check('⑦ 下一页请求 offset=30', reqLog1.params.get('offset') === '30')
    reqLog1.resolve(mkLogs(logsRange(31, 60), { total: 65 }))
    await settle(rt)
    check(
      '⑦ 第 2 页展示',
      entryRows(rt).some((e) => e.props.item.id === 31) &&
        textOf(rt.getTree()).includes('第 2 / 3 页'),
    )

    clickButton(rt, '‹ 上一页')
    const reqLogBack = lastEntry(env)
    check('⑦ 上一页请求 offset=0', reqLogBack.params.get('offset') === '0')
    reqLogBack.resolve(mkLogs(logsRange(1, 30), { total: 65 }))
    await settle(rt)
    check(
      '⑦ 回到第 1 页',
      entryRows(rt).some((e) => e.props.item.id === 1) &&
        textOf(rt.getTree()).includes('第 1 / 3 页'),
    )

    const select = collect(rt.getTree()).find((e) => e.type === 'select')
    check('⑦ 流水页有项目下拉', !!select)
    select.props.onChange({ target: { value: 'proj-A' } })
    rt.flush()
    const reqScope = lastEntry(env)
    check(
      '⑦ 项目筛选传 scope 且 offset 归零',
      reqScope.params.get('scope') === 'proj-A' && reqScope.params.get('offset') === '0',
    )
    reqScope.resolve(
      mkLogs([
        { id: 70, text: 'log-projA', summary: 's', kind: 'log', scope: 'proj-A', status: 'active' },
      ]),
    )
    await settle(rt)
    check(
      '⑦ 项目筛选结果展示',
      entryRows(rt).length === 1 && entryRows(rt)[0].props.item.text === 'log-projA',
    )

    clickButton(rt, '规则与偏好')
    const reqRules2 = lastEntry(env)
    reqRules2.resolve(
      mkRules([{ id: 1, text: 'rule-1', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    const qInput = collect(rt.getTree()).find(
      (e) =>
        e.type === 'input' &&
        typeof e.props.placeholder === 'string' &&
        e.props.placeholder.includes('检索关键词'),
    )
    check('⑦ rules 页有查询输入框', !!qInput)
    qInput.props.onChange({ target: { value: 'v2' } })
    rt.flush()
    const reqQ = lastEntry(env)
    check('⑦ 改筛选发出 q=v2 请求', reqQ.params.get('q') === 'v2')
    check(
      '⑦ 筛选切换加载中旧行被锁（busy=true）',
      entryRows(rt).length === 1 && entryRows(rt).every((e) => e.props.busy === true),
    )
    reqQ.resolve(
      mkRules([{ id: 2, text: 'rule-v2', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '⑦ 筛选结果展示',
      entryRows(rt).length === 1 && entryRows(rt)[0].props.item.text === 'rule-v2',
    )

    const rowNow = entryRows(rt)[0]
    rowNow.props.onChanged()
    rt.flush()
    const reqReload = lastEntry(env)
    check(
      '⑦ onChanged 触发同筛选重载',
      reqReload.params.get('table') === 'rules' && reqReload.params.get('q') === 'v2',
    )
    reqReload.resolve(
      mkRules([
        { id: 3, text: 'rule-v2-reloaded', kind: 'pref', scope: '__global__', status: 'active' },
      ]),
    )
    await settle(rt)
    check(
      '⑦ 重载后内容更新',
      entryRows(rt).length === 1 &&
        entryRows(rt)[0].props.item.text === 'rule-v2-reloaded',
    )
  }

  // ============================================================
  // ⑧ 改筛选后旧筛选响应乱序不覆盖当前筛选
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(
      mkRules([{ id: 1, text: 'base', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    const getQueryInput = () =>
      collect(rt.getTree()).find(
        (e) =>
          e.type === 'input' &&
          typeof e.props.placeholder === 'string' &&
          e.props.placeholder.includes('检索关键词'),
      )
    getQueryInput().props.onChange({ target: { value: 'x' } })
    rt.flush()
    const reqX = lastEntry(env)
    getQueryInput().props.onChange({ target: { value: 'y' } })
    rt.flush()
    const reqY = lastEntry(env)
    check(
      '⑧ 两次筛选各自发出请求',
      reqX !== reqY && reqX.params.get('q') === 'x' && reqY.params.get('q') === 'y',
    )
    reqX.resolve(
      mkRules([{ id: 2, text: 'x-old-late', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '⑧ 旧筛选响应（x）不覆盖当前筛选（y）',
      !entryRows(rt).some((e) => e.props.item.text === 'x-old-late') &&
        !textOf(rt.getTree()).includes('x-old-late'),
    )
    reqY.resolve(
      mkRules([{ id: 3, text: 'y-new', kind: 'pref', scope: '__global__', status: 'active' }]),
    )
    await settle(rt)
    check(
      '⑧ 当前筛选响应（y）正常展示',
      entryRows(rt).length === 1 && entryRows(rt)[0].props.item.text === 'y-new',
    )
  }

  return results
}

// ============================================================
// 正式运行：基线
// ============================================================
console.log('=== A10 客户端页签/筛选竞态：行为回归 ===')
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
    name: 'M1 去掉请求号（同 key 旧请求可覆盖新结果）',
    mutate(src) {
      let out = src
      const a = 'if (seq !== loadSeq.current || requestKey !== listView.current.key) return'
      const b = 'if (requestKey !== listView.current.key) return'
      const c = 'if (seq === loadSeq.current && requestKey === listView.current.key) setBusy(false)'
      const d = 'if (requestKey === listView.current.key) setBusy(false)'
      if (!out.includes(a)) throw new Error('M1 锚点不存在（成功/失败分支的请求号判断）')
      if (!out.includes(c)) throw new Error('M1 锚点不存在（finally 请求号判断）')
      out = out.split(a).join(b).split(c).join(d)
      return out
    },
  },
  {
    name: 'M2 去掉 payload.table 校验',
    mutate(src) {
      const from = 'if (payload.table !== table || table !== listView.current.table) return'
      if (!src.includes(from)) throw new Error('M2 锚点不存在')
      return src.replace(from, '/* [mutation] payload.table check removed */')
    },
  },
  {
    name: 'M3 恢复用 TAB_TABLE[tab] 给行贴表',
    mutate(src) {
      const from =
        '                      key: `${entriesTable}-${item.id}`,\n' +
        '                      item,\n' +
        '                      table: entriesTable,'
      const to =
        '                      key: `${entriesTable}-${item.id}`,\n' +
        '                      item,\n' +
        '                      table: TAB_TABLE[tab],'
      if (!src.includes(from)) throw new Error('M3 锚点不存在')
      return src.replace(from, to)
    },
  },
  {
    name: 'M4 不传 busy 给 EntryRow',
    mutate(src) {
      const from =
        '                      table: entriesTable,\n' +
        '                      busy: listLoading,\n'
      if (!src.includes(from)) throw new Error('M4 锚点不存在')
      return src.replace(from, '                      table: entriesTable,\n')
    },
  },
  {
    name: 'M5 EntryRow 忽略外层 busy（按钮不禁用/不拦截）',
    mutate(src) {
      const from = 'const rowBusy = busy || panelBusy'
      if (!src.includes(from)) throw new Error('M5 锚点不存在')
      return src.replace(from, 'const rowBusy = busy')
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a10-client-race-'))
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
    const mutSrc = fs.readFileSync(mutPath, 'utf8') // 真实从临时副本读回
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
