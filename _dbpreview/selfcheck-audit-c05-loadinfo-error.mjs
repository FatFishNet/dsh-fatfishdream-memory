/**
 * 回归：C05 `/state` 读取失败静默 / 头部三态（2026-12-28 新增）。
 *
 * 旧实现 `loadInfo` 只有空 catch，`/state` 失败后头部永远显示
 * 「健康自检尚未运行」，分不清「加载中 / 失败 / 未运行」。
 * 用**真实 client.js 源码**在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/服务、
 * 不碰真实记忆根），直接渲染真实 `MemoryPanel`，行为断言：
 *   ① 初始 loading 显示「正在读取状态…」，不显示「健康自检尚未运行」；
 *   ② `/state` HTTP 500 + `{ok:false,error:'boom'}` → 失败态且原因含 boom；
 *   ③ HTTP 500 且 body 非 JSON → 失败态含 HTTP 500；
 *   ④ 网络错误（fetch reject）→ 失败态含原因；
 *   ⑤ HTTP 200 但 JSON 解析失败 → 失败态；
 *   ⑥ HTTP 200 但 `{ok:false,error:'denied'}` → 失败态含 denied；
 *   ⑦ 成功但 `health.checked=false` → 「健康自检尚未运行」；
 *   ⑧ 成功且 `health.ok=true` → 「运行正常 · N 项检查全部就位」；
 *   ⑨ 成功且 `health.ok=false` → 「⚠ N 项异常…」+ 异常横幅；
 *   ⑩ 失败后下一次成功刷新 → 清掉失败态恢复正常；
 *   ⑪ 已有成功结果时刷新：请求中不闪回「尚未运行」、失败时明确覆盖为失败、
 *      再成功恢复；⑫ 既有 rootDraft / heartbeatDraft 回填行为不回归。
 *
 * 变异自证：系统临时目录源码副本，分别去掉加载中分支、吞掉网络 catch、
 * 忽略 HTTP 非 2xx 分支、失败不读 body 原因、忽略 payload ok:false、
 * 刷新时清空已有 info，每个变异至少红 1 条；finally 清理副本，不留 `.mutbak`。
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

const sameDeps = (a, b) =>
  Array.isArray(a) &&
  Array.isArray(b) &&
  a.length === b.length &&
  a.every((v, i) => Object.is(v, b[i]))

function mkJsonResp(payload, { ok = true, status = 200, jsonError = null } = {}) {
  return {
    ok,
    status,
    async json() {
      if (jsonError) throw jsonError
      return payload
    },
  }
}

function mkState(overrides = {}) {
  return {
    ok: true,
    versions: { plugin: '0.0.0-c05-test' },
    db: { ok: true, path: '<test>', total: 0 },
    health: { checked: false, ok: false, total: 0, failed: [] },
    projects: [],
    root: '',
    heartbeat: '',
    ...overrides,
  }
}

/**
 * 在 VM 里装载真实 client.js；/state 请求进入 pending 队列由用例决定
 * resolve(响应) / reject(网络错误)，/entries 立即返回一条当前表的条目
 * （这样刷新入口 onChanged 可用，且列表逻辑不被阻塞）。
 */
function createHarness(src) {
  let captured = null
  let current = null
  const pendingState = []

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u === API_STATE) {
      return await new Promise((resolve, reject) => {
        pendingState.push({ resolve, reject })
      })
    }
    if (u === '/api/dsh-memory/scope/list') {
      return mkJsonResp({ ok: true, scopes: [] })
    }
    if (u === '/api/dsh-memory/enhancements') {
      return mkJsonResp({
        ok: true,
        batchToolCalls: { enabled: false, effective: false, restartRequired: false },
        disableWaitAgent: { enabled: false, effective: false, restartRequired: false },
      })
    }
    if (u.startsWith('/api/dsh-memory/entries?')) {
      const params = new URL(u, 'http://c05.test').searchParams
      const table = params.get('table')
      return mkJsonResp({
        ok: true,
        table,
        entries: [
          {
            id: 1,
            text: `${table}-row`,
            summary: 'summary',
            kind: table === 'rules' ? 'pref' : table === 'emotion' ? 'emotion' : 'log',
            scope: '__global__',
            status: 'active',
          },
        ],
        total: 1,
        scopes: [{ scope: '__global__', n: 1 }],
      })
    }
    if (opts && opts.method === 'POST') {
      return mkJsonResp({ ok: true, text: '' })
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
    pendingState,
    makeRuntime,
  }
}

const resolveState = (env, response) => {
  for (const p of env.pendingState.splice(0)) p.resolve(response)
}
const rejectState = (env, error) => {
  for (const p of env.pendingState.splice(0)) p.reject(error)
}

async function runSuite(src) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail })
    return !!ok
  }
  const settle = async (rt) => {
    for (let i = 0; i < 8; i++) {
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
  const text = (rt) => textOf(rt.getTree())
  const refresh = async (env, rt) => {
    const rows = entryRows(rt)
    if (rows.length === 0) throw new Error('刷新入口：没有 EntryRow')
    rows[0].props.onChanged()
    rt.flush()
    await settle(rt)
  }

  // ① 初始加载中
  {
    const { rt } = await boot()
    const t0 = text(rt)
    check('① 初始渲染即显示「正在读取状态…」', t0.includes('正在读取状态'))
    check('① 初始加载中不显示「健康自检尚未运行」', !t0.includes('健康自检尚未运行'))
    const t1 = text(rt)
    check(
      '① /state 未返回期间仍为加载中（不误显示未运行）',
      t1.includes('正在读取状态') && !t1.includes('健康自检尚未运行'),
    )
  }

  // ② HTTP 500 + body {ok:false,error:'boom'}
  {
    const { env, rt } = await boot()
    resolveState(env, mkJsonResp({ ok: false, error: 'boom' }, { ok: false, status: 500 }))
    await settle(rt)
    const t = text(rt)
    check('② HTTP 500 进入失败态', t.includes('状态读取失败'))
    check('② 失败态展示后端原因 boom', t.includes('boom'))
    check('② 失败态不显示「健康自检尚未运行」', !t.includes('健康自检尚未运行'))
    check('② 失败态不卡在「正在读取状态」', !t.includes('正在读取状态'))
  }

  // ③ HTTP 500 且 body 非 JSON
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(null, { ok: false, status: 500, jsonError: new SyntaxError('not json') }),
    )
    await settle(rt)
    const t = text(rt)
    check(
      '③ HTTP 500 非 JSON body 仍进入失败态并显示 HTTP 500',
      t.includes('状态读取失败') && t.includes('HTTP 500') && !t.includes('健康自检尚未运行'),
    )
  }

  // ④ 网络断连（fetch reject）
  {
    const { env, rt } = await boot()
    rejectState(env, new Error('ECONNREFUSED'))
    await settle(rt)
    const t = text(rt)
    check(
      '④ 网络错误进入失败态并显示原因',
      t.includes('状态读取失败') && t.includes('ECONNREFUSED') && !t.includes('健康自检尚未运行'),
    )
  }

  // ⑤ HTTP 200 但 JSON 解析失败
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(null, { ok: true, status: 200, jsonError: new SyntaxError('Unexpected token <') }),
    )
    await settle(rt)
    const t = text(rt)
    check(
      '⑤ JSON 解析失败进入失败态并给出原因',
      t.includes('状态读取失败') && t.includes('JSON') && !t.includes('健康自检尚未运行'),
    )
  }

  // ⑥ HTTP 200 但 payload ok:false
  {
    const { env, rt } = await boot()
    resolveState(env, mkJsonResp({ ok: false, error: 'denied' }))
    await settle(rt)
    const t = text(rt)
    check(
      '⑥ payload ok:false 进入失败态并显示 denied',
      t.includes('状态读取失败') && t.includes('denied') && !t.includes('健康自检尚未运行'),
    )
  }

  // ⑦ 成功但 health.checked=false
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(mkState({ health: { checked: false, ok: false, total: 0, failed: [] } })),
    )
    await settle(rt)
    const t = text(rt)
    check(
      '⑦ 成功但 health 未 checked → 健康自检尚未运行',
      t.includes('健康自检尚未运行') && !t.includes('正在读取状态') && !t.includes('状态读取失败'),
    )
  }

  // ⑧ 成功且 health.ok=true
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(mkState({ health: { checked: true, ok: true, total: 13, failed: [] } })),
    )
    await settle(rt)
    const t = text(rt)
    check('⑧ 正常自检文案不回归', t.includes('运行正常 · 13 项检查全部就位'))
    check(
      '⑧ 正常时不显示异常横幅 / 未运行 / 失败 / 加载中',
      !t.includes('异常项：') &&
        !t.includes('健康自检尚未运行') &&
        !t.includes('状态读取失败') &&
        !t.includes('正在读取状态'),
    )
  }

  // ⑨ 成功且 health.ok=false
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(
        mkState({
          health: { checked: true, ok: false, total: 13, failed: ['db:readable', 'routes'] },
        }),
      ),
    )
    await settle(rt)
    const t = text(rt)
    check('⑨ 异常自检文案不回归', t.includes('⚠ 2 项异常：db:readable、routes'))
    check(
      '⑨ 异常横幅不回归',
      t.includes('异常项：db:readable、routes。排查看日志里的 [health-check] 明细。'),
    )
    check('⑨ 异常时不显示运行正常', !t.includes('运行正常'))
  }

  // ⑩ 失败后下一次成功刷新 → 清掉失败态
  {
    const { env, rt } = await boot()
    resolveState(env, mkJsonResp({ ok: false, error: 'boom' }, { ok: false, status: 500 }))
    await settle(rt)
    check('⑩ 前置：初始失败态可见', text(rt).includes('状态读取失败') && text(rt).includes('boom'))
    await refresh(env, rt)
    const mid = text(rt)
    check(
      '⑩ 刷新中失败原因已清掉、进入加载中',
      mid.includes('正在读取状态') && !mid.includes('boom') && !mid.includes('状态读取失败'),
    )
    resolveState(
      env,
      mkJsonResp(mkState({ health: { checked: true, ok: true, total: 3, failed: [] } })),
    )
    await settle(rt)
    const t = text(rt)
    check(
      '⑩ 失败后成功刷新恢复正常',
      t.includes('运行正常 · 3 项检查全部就位') &&
        !t.includes('状态读取失败') &&
        !t.includes('boom') &&
        !t.includes('正在读取状态'),
    )
  }

  // ⑪ 已有成功结果时刷新：不闪回未运行；失败明确覆盖；再成功恢复
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(mkState({ health: { checked: true, ok: true, total: 5, failed: [] } })),
    )
    await settle(rt)
    check('⑪ 前置：初始正常', text(rt).includes('运行正常 · 5 项检查全部就位'))
    await refresh(env, rt)
    const mid = text(rt)
    check(
      '⑪ 刷新请求中保留已有 health（不闪回未运行 / 加载中）',
      mid.includes('运行正常 · 5 项检查全部就位') &&
        !mid.includes('正在读取状态') &&
        !mid.includes('健康自检尚未运行'),
    )
    resolveState(env, mkJsonResp({ ok: false, error: 'down' }, { ok: false, status: 503 }))
    await settle(rt)
    const failed = text(rt)
    check(
      '⑪ 已有结果时刷新失败 → 明确显示失败态',
      failed.includes('状态读取失败：down') && !failed.includes('运行正常 · 5 项检查全部就位'),
    )
    await refresh(env, rt)
    check('⑪ 再次刷新中已清掉旧失败文案', !text(rt).includes('状态读取失败'))
    resolveState(
      env,
      mkJsonResp(mkState({ health: { checked: true, ok: true, total: 7, failed: [] } })),
    )
    await settle(rt)
    const t = text(rt)
    check(
      '⑪ 再次成功刷新恢复新结果',
      t.includes('运行正常 · 7 项检查全部就位') && !t.includes('状态读取失败') && !t.includes('down'),
    )
  }

  // ⑫ 既有 rootDraft / heartbeatDraft 回填不回归
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(
        mkState({
          root: 'D:\\c05-root',
          heartbeat: '收尾语-c05',
          health: { checked: false, ok: false, total: 0, failed: [] },
        }),
      ),
    )
    await settle(rt)
    clickButton(rt, '存储设置')
    const rootFilled = collect(rt.getTree()).some(
      (e) => e.type === 'input' && e.props.value === 'D:\\c05-root',
    )
    check('⑫ 成功后 rootDraft 仍回填到记忆根目录输入框', rootFilled)
    clickButton(rt, '收尾语')
    const hbFilled = collect(rt.getTree()).some(
      (e) => e.type === 'input' && e.props.value === '收尾语-c05',
    )
    check('⑫ 成功后 heartbeatDraft 仍回填到收尾语输入框', hbFilled)
  }

  return results
}

console.log('=== C05 /state 失败静默与头部三态：行为回归 ===')
const baseResults = await runSuite(REAL_SRC)
for (const r of baseResults) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  ← ' + r.detail : ''}`)
}
const baseFail = baseResults.filter((r) => !r.ok).length
const basePass = baseResults.length - baseFail
console.log(`\n基线：${basePass} 通过 / ${baseFail} 失败`)

const MUTATIONS = [
  {
    name: 'M1 去掉加载中分支（初始误显示尚未运行）',
    mutate(src) {
      const from = "infoStatus === 'loading' && !info"
      if (!src.includes(from)) throw new Error('M1 锚点不存在')
      return src.replace(from, "infoStatus === 'loading' && false")
    },
  },
  {
    name: 'M2 loadInfo catch 静默（网络失败不进入失败态）',
    mutate(src) {
      const from =
        '        } catch (e) {\n' +
        '          if (seq !== infoSeq.current) return\n' +
        "          setInfoError(String(e?.message ?? e) || '无法连接状态接口')\n" +
        "          setInfoStatus('error')\n" +
        '        }'
      const to =
        '        } catch (e) {\n' +
        '          if (seq !== infoSeq.current) return\n' +
        '          /* [mutation] 静默吞掉失败 */\n' +
        '        }'
      if (!src.includes(from)) throw new Error('M2 锚点不存在')
      return src.replace(from, to)
    },
  },
  {
    name: 'M3 忽略 HTTP 非 2xx 分支',
    mutate(src) {
      const from = '          if (!r.ok) {\n            const msg ='
      if (!src.includes(from)) throw new Error('M3 锚点不存在')
      return src.replace(from, '          if (false) {\n            const msg =')
    },
  },
  {
    name: 'M4 失败不读 body 里的 error 原因',
    mutate(src) {
      const from =
        '          if (!r.ok) {\n' +
        '            const msg =\n' +
        "              p && typeof p === 'object' && typeof p.error === 'string' && p.error.trim()\n" +
        '                ? p.error.trim()\n' +
        "                : `HTTP ${r.status ?? '错误'}`"
      const to =
        '          if (!r.ok) {\n' +
        "            const msg = `HTTP ${r.status ?? '错误'}`"
      if (!src.includes(from)) throw new Error('M4 锚点不存在')
      return src.replace(from, to)
    },
  },
  {
    name: 'M5 忽略 payload ok:false（200 也当成功）',
    mutate(src) {
      const from = "          if (!p || typeof p !== 'object' || p.ok !== true) {"
      if (!src.includes(from)) throw new Error('M5 锚点不存在')
      return src.replace(from, "          if (!p || typeof p !== 'object') {")
    },
  },
  {
    name: 'M6 刷新开始时清空已有 info（闪回加载中）',
    mutate(src) {
      const from =
        '        const seq = ++infoSeq.current\n' +
        "        setInfoStatus('loading')\n" +
        "        setInfoError('')"
      const to =
        '        const seq = ++infoSeq.current\n' +
        "        setInfoStatus('loading')\n" +
        "        setInfoError('')\n" +
        '        setInfo(null)'
      if (!src.includes(from)) throw new Error('M6 锚点不存在')
      return src.replace(from, to)
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c05-loadinfo-error-'))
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
