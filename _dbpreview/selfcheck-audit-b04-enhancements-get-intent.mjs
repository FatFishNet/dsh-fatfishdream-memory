/**
 * 回归：B04 把 `/api/dsh-memory/enhancements` 纳入 DANGER_ROUTES 后，
 * 客户端「增强功能」页的 GET 读配置漏带 `x-dsh-memory-intent: 1`。
 *
 * 服务端 `checkDangerIntent` 是按**路由**判的（不看 HTTP 方法），所以 GET 也会
 * 被要求意图头。客户端原来 `fetch(API_ENHANCEMENTS)` 不带任何头 → 403
 * (`missing-intent-header`) → `renderEnhance` 走 `enhanceDisabled` 早退，
 * 页签只剩错误提示、两个开关都看不到（`enhanceData` 实际已启用）。
 *
 * 修法：给增强页 GET 也加 `headers: { 'x-dsh-memory-intent': '1' }`
 * （与 `/scope/delete/status` 的 GET 同一处理）。
 *
 * 本脚本用真实 `client.js` 在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/
 * 服务、不碰真实记忆根），假 fetch 按服务端规则校验意图头：
 *   ① 切到「增强功能」页签确实发起 GET /enhancements；
 *   ② 该 GET 带 `x-dsh-memory-intent: 1`（大小写无关）；
 *   ③ 带对头时成功渲染两个开关（不再显示「需要请求头」/「接口不可用」）；
 *   ④ 开关状态按服务端 payload 渲染（开/关两类文案都在）；
 *   ⑤ 写开关仍走 `post()`，POST 也带意图头（写路径不回归）；
 *   ⑥ 静态扫描：client 里所有 `fetch(API_*)` 若路径在 DANGER_ROUTES 中，
 *      调用附近必须有 `x-dsh-memory-intent: '1'`（当前是 enhancements +
 *      scope/delete/status 的 GET），并自证扫描确实检查到了这些调用。
 *
 * 变异自证（系统临时目录源码副本，禁止改生产源码）：
 *   M1 去掉增强页 GET 的 headers（恢复旧实现）；
 *   M2 头值改成 '0'；
 *   M3 头名拼错；
 *   M4 去掉 scope/delete/status 第一处 GET 的头（验证静态扫描不是空转）。
 * 每个变异须让基线至少红 1 条并报红数；finally 清理副本，无 .mutbak；
 * 末尾断言生产 client.js SHA256 前后一致。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'client.js')
const INDEX_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'index.js')
const REAL_SRC = fs.readFileSync(CLIENT_PATH, 'utf8')
const INDEX_SRC = fs.readFileSync(INDEX_PATH, 'utf8')
const REAL_SHA_BEFORE = crypto.createHash('sha256').update(REAL_SRC).digest('hex')

const API_STATE = '/api/dsh-memory/state'
const API_ENTRIES = '/api/dsh-memory/entries'
const API_ENHANCE = '/api/dsh-memory/enhancements'
const API_SCOPE_LIST = '/api/dsh-memory/scope/list'
const API_CLEANUP_STATUS = '/api/dsh-memory/scope/delete/status'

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

function findLabelCheckbox(rt, text) {
  const label = collect(rt.getTree()).find(
    (e) => e.type === 'label' && textOf(e).includes(text),
  )
  if (!label) return null
  return collect(label).find((e) => e.type === 'input' && e.props.type === 'checkbox') || null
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

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined
  const target = String(name).toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v
    }
  }
  return undefined
}

const ENHANCE_PAYLOAD = (overrides = {}) => ({
  ok: true,
  batchToolCalls: {
    enabled: true,
    effective: true,
    restartRequired: false,
    bytes: 440,
    textTokensEst: 147,
  },
  disableWaitAgent: {
    enabled: false,
    effective: false,
    restartRequired: false,
    error: null,
    agentsRestricted: 0,
    agentsScopeReady: true,
  },
  corrupt: false,
  sectionError: null,
  ...overrides,
})

/**
 * 静态扫描：client.js 里所有 `fetch(API_*)` 若目标路径在 index.js 的
 * DANGER_ROUTES 中，调用附近必须存在 `x-dsh-memory-intent: '1'`。
 * 同时返回被检查的调用数 / 危险路径，供测试自证扫描不是空转。
 */
function auditDangerFetchHeaders(clientSrc, indexSrc) {
  const start = indexSrc.indexOf('const DANGER_ROUTES = new Set([')
  const end = start >= 0 ? indexSrc.indexOf('])', start) : -1
  if (start < 0 || end < 0) {
    return { problems: ['index.js 里找不到 DANGER_ROUTES'], dangerousPaths: new Set(), checkedCalls: 0 }
  }
  const block = indexSrc.slice(start, end)
  const dangerousPaths = new Set(
    [...block.matchAll(/'(\/api\/dsh-memory\/[^']+)'/g)].map((m) => m[1]),
  )
  const constMap = new Map()
  for (const m of clientSrc.matchAll(
    /const (API_[A-Z0-9_]+) = '(\/api\/dsh-memory\/[^']+)'/g,
  )) {
    constMap.set(m[1], m[2])
  }
  const problems = []
  let checkedCalls = 0
  for (const [name, urlPath] of constMap) {
    if (!dangerousPaths.has(urlPath)) continue
    const needle = `fetch(${name}`
    let from = 0
    for (;;) {
      const at = clientSrc.indexOf(needle, from)
      if (at < 0) break
      from = at + needle.length
      checkedCalls++
      const slice = clientSrc.slice(at, at + 500)
      if (!/'x-dsh-memory-intent'\s*:\s*'1'/.test(slice)) {
        problems.push(`${urlPath}@${at}`)
      }
    }
  }
  return { problems, dangerousPaths, checkedCalls }
}

function createHarness(src) {
  let captured = null
  let current = null
  const fetchCalls = []

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    const method = String(opts.method || 'GET').toUpperCase()
    fetchCalls.push({ url: u, method, headers: opts.headers || {}, body: opts.body })
    if (u === API_STATE) {
      return mkJsonResp({
        ok: true,
        versions: { plugin: '0.0.0-b04-test' },
        db: { ok: true, path: '<test>', total: 0 },
        health: { checked: true, ok: true, total: 13, failed: [] },
        projects: [],
        root: '',
        heartbeat: '',
        dirName: 'dsh-fatfishdream-memory',
        heartbeatMaxBytes: 80,
      })
    }
    if (u === API_SCOPE_LIST) return mkJsonResp({ ok: true, scopes: [] })
    if (u === API_CLEANUP_STATUS) return mkJsonResp({ ok: true, locked: true, scopes: [] })
    if (u === API_ENHANCE) {
      // 模拟真实服务端 checkDangerIntent：按路由要求意图头（GET 也不例外）
      if (headerValue(opts.headers, 'x-dsh-memory-intent') !== '1') {
        return mkJsonResp(
          {
            ok: false,
            error: '该操作不可逆，需要请求头 x-dsh-memory-intent: 1',
            reason: 'missing-intent-header',
          },
          { ok: false, status: 403 },
        )
      }
      if (method === 'POST') {
        let body = {}
        try {
          body = JSON.parse(String(opts.body ?? '{}'))
        } catch {
          body = {}
        }
        return mkJsonResp(
          ENHANCE_PAYLOAD({
            disableWaitAgent: {
              enabled: body.disableWaitAgent === true,
              effective: body.disableWaitAgent === true,
              restartRequired: true,
              error: null,
              agentsRestricted: 0,
              agentsScopeReady: true,
            },
          }),
        )
      }
      return mkJsonResp(ENHANCE_PAYLOAD())
    }
    if (u.startsWith(`${API_ENTRIES}?`)) {
      const params = new URL(u, 'http://b04.test').searchParams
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
    if (method === 'POST') return mkJsonResp({ ok: true, text: '' })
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
    TextEncoder,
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

  return { MemoryPanel: registered.main, fetchCalls, makeRuntime }
}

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

  const env = createHarness(src)
  const rt = env.makeRuntime(() => env.MemoryPanel({}))
  rt.flush()
  await settle(rt)

  clickButton(rt, '增强功能')
  await settle(rt)

  const enhanceGet = env.fetchCalls.find(
    (c) => c.url === API_ENHANCE && c.method === 'GET',
  )
  check('① 切到「增强功能」页签确实发起 GET /enhancements', !!enhanceGet)
  check(
    '② 增强页 GET 带 x-dsh-memory-intent: 1',
    !!enhanceGet && headerValue(enhanceGet.headers, 'x-dsh-memory-intent') === '1',
    enhanceGet ? `实际 headers=${JSON.stringify(enhanceGet.headers)}` : '未找到 GET 请求',
  )

  const t0 = textOf(rt.getTree())
  check(
    '③ 成功响应后渲染两个开关（不显示意图头错误）',
    t0.includes('一步内并发互不依赖的工具调用') &&
      t0.includes('不向模型提供 wait_agent') &&
      !t0.includes('需要请求头') &&
      !t0.includes('接口不可用'),
    t0.slice(0, 300),
  )
  check(
    '④ 开关状态按服务端 payload 渲染（开启/关闭文案都在）',
    t0.includes('已开启（注入约 147 token/步）') &&
      t0.includes('已关闭（模型仍可使用 wait_agent）'),
  )

  const waitToggle = findLabelCheckbox(rt, '不向模型提供 wait_agent')
  check('⑤ 找到第二组开关的 checkbox', !!waitToggle)
  if (waitToggle) {
    waitToggle.props.onChange({ target: { checked: true } })
    rt.flush()
    await settle(rt)
  }
  const enhancePost = env.fetchCalls.find(
    (c) => c.url === API_ENHANCE && c.method === 'POST',
  )
  check(
    '⑤ 切换开关仍走 post() 且 POST 带意图头',
    !!enhancePost && headerValue(enhancePost.headers, 'x-dsh-memory-intent') === '1',
  )

  const audit = auditDangerFetchHeaders(src, INDEX_SRC)
  check(
    '⑥ 静态扫描：DANGER_ROUTES 里的客户端 GET 调用都带意图头',
    audit.problems.length === 0,
    audit.problems.join(', '),
  )
  check(
    '⑥ 静态扫描不是空转（确实检查了 enhancements 与 scope/delete/status）',
    audit.dangerousPaths.has(API_ENHANCE) &&
      audit.dangerousPaths.has(API_CLEANUP_STATUS) &&
      audit.checkedCalls >= 3,
    `checkedCalls=${audit.checkedCalls}`,
  )

  return results
}

console.log('=== B04 增强页 GET 意图头：行为回归 ===')
const baseResults = await runSuite(REAL_SRC)
for (const r of baseResults) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  ← ' + r.detail : ''}`)
}
const baseFail = baseResults.filter((r) => !r.ok).length
const basePass = baseResults.length - baseFail
console.log(`\n基线：${basePass} 通过 / ${baseFail} 失败`)

const GET_FETCH_BLOCK =
  '            const r = await fetch(API_ENHANCEMENTS, {\n' +
  "              headers: { 'x-dsh-memory-intent': '1' },\n" +
  '            })'
const CLEANUP_STATUS_GET_BLOCK =
  '            const r = await fetch(API_SCOPE_DELETE_STATUS, {\n' +
  "              headers: { 'x-dsh-memory-intent': '1' },\n" +
  '            })'

const MUTATIONS = [
  {
    name: "M1 去掉增强页 GET 的 headers（恢复 fetch(API_ENHANCEMENTS)）",
    mutate(src) {
      if (!src.includes(GET_FETCH_BLOCK)) throw new Error('M1 锚点不存在')
      return src.replace(GET_FETCH_BLOCK, '            const r = await fetch(API_ENHANCEMENTS)')
    },
  },
  {
    name: 'M2 头值改成 0',
    mutate(src) {
      if (!src.includes(GET_FETCH_BLOCK)) throw new Error('M2 锚点不存在')
      return src.replace(
        GET_FETCH_BLOCK,
        GET_FETCH_BLOCK.replace("'x-dsh-memory-intent': '1'", "'x-dsh-memory-intent': '0'"),
      )
    },
  },
  {
    name: 'M3 头名拼错（x-dsh-memory-intents）',
    mutate(src) {
      if (!src.includes(GET_FETCH_BLOCK)) throw new Error('M3 锚点不存在')
      return src.replace(
        GET_FETCH_BLOCK,
        GET_FETCH_BLOCK.replace("'x-dsh-memory-intent'", "'x-dsh-memory-intents'"),
      )
    },
  },
  {
    name: 'M4 去掉 scope/delete/status 第一处 GET 的头',
    mutate(src) {
      if (!src.includes(CLEANUP_STATUS_GET_BLOCK)) throw new Error('M4 锚点不存在')
      return src.replace(
        CLEANUP_STATUS_GET_BLOCK,
        '            const r = await fetch(API_SCOPE_DELETE_STATUS)',
      )
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b04-enhance-get-intent-'))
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

const realShaAfter = crypto
  .createHash('sha256')
  .update(fs.readFileSync(CLIENT_PATH, 'utf8'))
  .digest('hex')
const shaOk = realShaAfter === REAL_SHA_BEFORE
if (!shaOk) mutFail++
console.log(`  ${shaOk ? 'PASS' : 'FAIL'}  生产 client.js 哈希测试前后一致`)

console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异）`,
)
process.exit(baseFail === 0 && mutFail === 0 ? 0 : 1)
