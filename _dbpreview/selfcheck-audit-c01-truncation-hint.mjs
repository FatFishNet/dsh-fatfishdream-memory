/**
 * 回归：C01 非流水页截断提示（2026-12-28 新增）。
 *
 * 问题：`MemoryPanel` 的非流水页固定 `limit=300`（见 `load`），但计数只显示
 * `entries.length`，既没有「已加载/共多少」，也没有截断提示。这里用**真实
 * client.js 源码**在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/服务、
 * 不碰真实记忆根），断言真实渲染结果：
 *   ① 非流水页（rules/profile/emotion）请求仍是 `limit=300`（无 cap）；
 *   ② total > entries.length：显示「已加载 N / 共 M」+ 截断提示；
 *   ③ total === entries.length：只显示「共 M 条」，不误报已加载/截断；
 *   ④ 计数取 total（不只是 entries.length）；
 *   ⑤ logs 分页契约不回归：limit=30/offset/cap=100、分页文案、翻页请求参数，
 *      且不显示非流水页的截断文案。
 *   ⑥ 非流水截断提示不承诺 `/memory search`（emotion 故意不进 search，
 *      情绪页指向它等于指向永远搜不到的结果）。
 *
 * 变异自证：系统临时目录源码副本，分别恢复旧计数、删掉截断提示、把条件改成
 * `>=`（未截断也提示）、破坏 logs 分页文案、把提示里的 total 换成 entries.length、
 * 非流水提示重新承诺 `/memory search`；
 * 每个变异至少红 1 条；finally 清理副本，不留 `.mutbak`。
 * 另有生产 `client.js` 哈希前后一致断言（证明测试没写生产源码）。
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

/**
 * 在 VM 里装载真实 client.js，返回真实 MemoryPanel 所需的运行环境。
 * - React 是共享的 hook 调度器（current 指向当前渲染的组件实例）
 * - fetch 只回放测试数据；/entries 请求进入 deferred 队列，由用例决定响应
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
    versions: { plugin: '0.0.0-c01-test' },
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
      const params = new URL(u, 'http://c01.test').searchParams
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
const mkEmotion = (entries, extra = {}) => ({
  ok: true,
  table: 'emotion',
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

function rulesRange(from, to) {
  const rows = []
  for (let i = from; i <= to; i++) {
    rows.push({ id: i, text: `rule-${i}`, kind: 'pref', scope: '__global__', status: 'active' })
  }
  return rows
}
function profileRange(from, to) {
  const rows = []
  for (let i = from; i <= to; i++) {
    rows.push({ id: i, text: `profile-${i}`, kind: 'profile', scope: '__global__', status: 'active' })
  }
  return rows
}
function emotionRange(from, to) {
  const rows = []
  for (let i = from; i <= to; i++) {
    rows.push({ id: i, text: `emotion-${i}`, kind: 'emotion', scope: '__global__', status: 'active' })
  }
  return rows
}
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

  // ============================================================
  // A. 非流水页截断：limit=300，total > entries.length
  // ============================================================
  {
    const { env, rt } = await boot()
    const req = env.requests.entries[0]
    check(
      'A 非流水页请求仍是 limit=300 且不带 cap',
      req.params.get('table') === 'rules' &&
        req.params.get('limit') === '300' &&
        req.params.get('cap') === null,
      req.url,
    )
    req.resolve(mkRules(rulesRange(1, 300), { total: 512 }))
    await settle(rt)
    const text = textOf(rt.getTree())
    check('A 截断时显示「已加载 300 / 共 512 条」', text.includes('已加载 300 / 共 512 条'))
    check(
      'A 截断时显示明确提示（已截断 + 仅加载前 N 条）',
      text.includes('已截断') && text.includes('仅加载前 300 条'),
    )
    check(
      'A 非流水截断提示不承诺 /memory search（emotion 页搜不到）',
      !text.includes('/memory search'),
      text,
    )
    check(
      'A 计数使用 payload.total 而非 entries.length',
      text.includes('共 512 条') && !text.includes('共 300 条'),
    )
    check('A 仍真实列出已加载的 300 行', entryRows(rt).length === 300)
  }

  // ============================================================
  // B. 非流水页未截断：total === entries.length（边界不得误报）
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(mkRules(rulesRange(1, 300), { total: 300 }))
    await settle(rt)
    const text = textOf(rt.getTree())
    check('B 未截断显示「共 300 条」', text.includes('共 300 条'))
    check(
      'B 未截断不显示「已加载」或截断提示',
      !text.includes('已加载') && !text.includes('已截断'),
      text,
    )
  }

  // ============================================================
  // C. profile / emotion 同样走非流水截断提示
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(mkRules(rulesRange(1, 1)))
    await settle(rt)

    clickButton(rt, '用户画像')
    const reqProfile = lastEntry(env)
    check(
      'C profile 请求 limit=300',
      reqProfile.params.get('table') === 'profile' && reqProfile.params.get('limit') === '300',
      reqProfile.url,
    )
    reqProfile.resolve(mkProfile(profileRange(1, 3), { total: 5 }))
    await settle(rt)
    let text = textOf(rt.getTree())
    check(
      'C profile 截断显示已加载/总数与提示',
      text.includes('已加载 3 / 共 5 条') && text.includes('已截断'),
    )
    check('C profile 截断提示不承诺 /memory search', !text.includes('/memory search'), text)

    clickButton(rt, '情绪记录')
    const reqEmotion = lastEntry(env)
    check(
      'C emotion 请求 limit=300',
      reqEmotion.params.get('table') === 'emotion' && reqEmotion.params.get('limit') === '300',
      reqEmotion.url,
    )
    reqEmotion.resolve(mkEmotion(emotionRange(1, 1), { total: 4 }))
    await settle(rt)
    text = textOf(rt.getTree())
    check(
      'C emotion 截断显示已加载/总数与提示',
      text.includes('已加载 1 / 共 4 条') && text.includes('已截断'),
    )
    check('C emotion 截断提示不承诺 /memory search', !text.includes('/memory search'), text)
  }

  // ============================================================
  // D. logs 分页契约不回归（limit=30 / cap=100 / 翻页 / 文案）
  // ============================================================
  {
    const { env, rt } = await boot()
    env.requests.entries[0].resolve(mkRules(rulesRange(1, 2)))
    await settle(rt)

    clickButton(rt, '记忆流水')
    const reqLog0 = lastEntry(env)
    check(
      'D logs 第 1 页请求 table=logs / limit=30 / offset=0 / cap=100',
      reqLog0.params.get('table') === 'logs' &&
        reqLog0.params.get('limit') === '30' &&
        reqLog0.params.get('offset') === '0' &&
        reqLog0.params.get('cap') === '100',
      reqLog0.url,
    )
    reqLog0.resolve(mkLogs(logsRange(1, 30), { total: 65 }))
    await settle(rt)
    let text = textOf(rt.getTree())
    check(
      'D logs 第 1 页保留原分页文案（共 65 条可翻 / 第 1 / 3 页）',
      text.includes('共 65 条可翻') && text.includes('第 1 / 3 页'),
      text,
    )
    check('D logs 页分页控件显示（共 65 条）', text.includes('（共 65 条）'))
    check(
      'D logs 页不误用非流水截断文案',
      !text.includes('已加载') && !text.includes('已截断'),
      text,
    )

    clickButton(rt, '下一页 ›')
    const reqLog1 = lastEntry(env)
    check(
      'D logs 第 2 页请求 offset=30 且 limit/cap 不变',
      reqLog1.params.get('offset') === '30' &&
        reqLog1.params.get('limit') === '30' &&
        reqLog1.params.get('cap') === '100',
      reqLog1.url,
    )
    reqLog1.resolve(mkLogs(logsRange(31, 60), { total: 65 }))
    await settle(rt)
    text = textOf(rt.getTree())
    check(
      'D logs 第 2 页正常（第 2 / 3 页、共 65 条）',
      text.includes('第 2 / 3 页') && text.includes('共 65 条') && !text.includes('已截断'),
      text,
    )
  }

  return results
}

// ============================================================
// 正式运行：基线
// ============================================================
console.log('=== C01 非流水页截断提示：行为回归 ===')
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
const NONLOG_OLD =
  "                      // 非流水页一次最多取 300 条（见 load）；payload.total 是未封顶总数。\n" +
  '                      // 截断时明确显示「已加载 N / 共 M」与提示，未截断时保持原计数。\n' +
  '                      : total > entries.length\n' +
  '                        ? `已加载 ${entries.length} / 共 ${total} 条（已截断：仅加载前 ${entries.length} 条）`\n' +
  '                        : `共 ${total} 条`) +'
const NONLOG_LOADED_LINE =
  '                        ? `已加载 ${entries.length} / 共 ${total} 条（已截断：仅加载前 ${entries.length} 条）`'
const LOG_OLD =
  '                      ? `共 ${total} 条可翻（只显示最近 ${MAX_VIEWABLE} 条，更早的用 /memory search 检索）` +\n' +
  '                        `，当前第 ${page + 1} / ${Math.max(1, Math.ceil(total / PAGE_SIZE))} 页`'

const MUTATIONS = [
  {
    name: 'M1 恢复旧计数（只显示 entries.length、无提示）',
    mutate(src) {
      if (!src.includes(NONLOG_OLD)) throw new Error('M1 锚点不存在')
      return src.replace(NONLOG_OLD, '                      : `共 ${entries.length} 条`) +')
    },
  },
  {
    name: 'M2 删掉截断提示（只留已加载/总数）',
    mutate(src) {
      if (!src.includes(NONLOG_LOADED_LINE)) throw new Error('M2 锚点不存在')
      return src.replace(NONLOG_LOADED_LINE, '                        ? `已加载 ${entries.length} / 共 ${total} 条`')
    },
  },
  {
    name: 'M3 条件改成 >=（未截断也误报已加载/截断）',
    mutate(src) {
      const from = '                      : total > entries.length\n'
      if (!src.includes(from)) throw new Error('M3 锚点不存在')
      return src.replace(from, '                      : total >= entries.length\n')
    },
  },
  {
    name: 'M4 破坏 logs 分页文案（退回共 entries.length 条）',
    mutate(src) {
      if (!src.includes(LOG_OLD)) throw new Error('M4 锚点不存在')
      return src.replace(LOG_OLD, '                      ? `共 ${entries.length} 条`')
    },
  },
  {
    name: 'M5 截断提示里的 total 换成 entries.length（计数不再反映总数）',
    mutate(src) {
      if (!src.includes(NONLOG_LOADED_LINE)) throw new Error('M5 锚点不存在')
      return src.replace(
        NONLOG_LOADED_LINE,
        '                        ? `已加载 ${entries.length} / 共 ${entries.length} 条（已截断：仅加载前 ${entries.length} 条）`',
      )
    },
  },
  {
    name: 'M6 非流水提示重新承诺 /memory search（emotion 搜不到）',
    mutate(src) {
      if (!src.includes(NONLOG_LOADED_LINE)) throw new Error('M6 锚点不存在')
      return src.replace(
        NONLOG_LOADED_LINE,
        '                        ? `已加载 ${entries.length} / 共 ${total} 条（已截断：仅加载前 ${entries.length} 条，更多请用 /memory search 检索）`',
      )
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c01-truncation-hint-'))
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
  const leftovers = fs.readdirSync(tmp).filter((f) => /\.mutbak/.test(f))
  const noBak = leftovers.length === 0
  if (!noBak) mutFail++
  console.log(`  ${noBak ? 'PASS' : 'FAIL'}  临时目录无 .mutbak 残留`)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
const cleaned = !fs.existsSync(tmp)
if (!cleaned) mutFail++
console.log(`  ${cleaned ? 'PASS' : 'FAIL'}  临时目录已清理`)

// 测试只能读生产源码，跑完哈希必须逐字节不变
const REAL_SHA_AFTER = crypto
  .createHash('sha256')
  .update(fs.readFileSync(CLIENT_PATH))
  .digest('hex')
const prodUnchanged = REAL_SHA_BEFORE === REAL_SHA_AFTER
if (!prodUnchanged) mutFail++
console.log(
  `  ${prodUnchanged ? 'PASS' : 'FAIL'}  生产 client.js 哈希测试前后一致（${REAL_SHA_AFTER}）`,
)

console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异）`,
)
process.exit(baseFail === 0 && mutFail === 0 ? 0 : 1)
