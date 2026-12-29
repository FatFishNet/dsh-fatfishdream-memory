/**
 * C06 回归：收尾语输入按 UTF-8 字节校验、上限由服务端 /state 派生（2026-12-28 新增）。
 *
 * ## 守的是什么
 *   - 旧实现输入框 `maxLength: 30`（UTF-16 码元）+ 客户端无字节校验，服务端按
 *     `HEARTBEAT_MAX_BYTES = 80` 字节拒绝：27–30 个汉字能输入但保存必失败，
 *     emoji 计数再打对折（HTML 一个 emoji 占 2 码元、实际 4 字节）。
 *   - 现在输入框不设 maxLength；计数与保存前校验都用 UTF-8 字节，上限来自
 *     `/state` 的 `heartbeatMaxBytes`（与 index.js 的 HEARTBEAT_MAX_BYTES 同源），
 *     不写死 80 / 30。超限或上限未就绪时不发 POST；空串（清除）始终放行。
 *
 * ## 做法
 *   用真实 `client.js` 在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/服务、
 *   不碰真实记忆根）；输入与保存都走真实渲染出的 input / button 事件。
 *   index.js 侧验证 /state 响应字段与常量一致，并**从源码抽出真实 writeHeartbeat**
 *   用桩执行 80 字节拒绝边界（不碰真实 policy.md）。
 *   变异自证只写系统临时目录副本，finally 清理，不修改生产源码、不留 .mutbak。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'client.js')
const INDEX_PATH = path.join(HERE, '..', 'dsh-fatfishdream-memory', 'index.js')
const REAL_CLIENT = fs.readFileSync(CLIENT_PATH, 'utf8')
const REAL_INDEX = fs.readFileSync(INDEX_PATH, 'utf8')

const API_STATE = '/api/dsh-memory/state'
const API_HEARTBEAT = '/api/dsh-memory/heartbeat'
const tick = () => new Promise((resolve) => setImmediate(resolve))

const utf8Bytes = (s) => Buffer.byteLength(String(s), 'utf8')

/**
 * R14-C06：与 index.js `writeHeartbeat` 完全一致的归一规则。
 * 客户端必须先按同规则归一草稿再计 UTF-8 字节，否则会把服务端会放行的
 * 多行/空白草稿误拒，或把归一后超限的草稿误放行。
 */
const normalizeHeartbeat = (s) =>
  String(s ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' ')
    .trim()

const NORM_CASES = [
  {
    id: 'C16',
    // 原始 >80 字节，但归一后 26 汉字 + 1 空格 = 79 字节 → 应放行
    raw: '  ' + '汉'.repeat(13) + '   \r\n\r\n   ' + '汉'.repeat(13) + '   \r\n',
    normBytes: 79,
    allowed: true,
  },
  {
    id: 'C17',
    // 归一后 27 汉字 + 1 空格 = 82 字节 → 必须拒绝，不能误放行
    raw: '  ' + '汉'.repeat(14) + '   \r\n\r\n   ' + '汉'.repeat(13) + '   \r\n',
    normBytes: 82,
    allowed: false,
  },
  {
    id: 'C18',
    // 含 \r\n 的 80 字节边界：归一后 20 emoji = 80 字节 → 应放行
    raw: '  \r\n  ' + '😀'.repeat(20) + '  \r\n',
    normBytes: 80,
    allowed: true,
  },
  {
    id: 'C19',
    // 含 \r\n 的两行 20 emoji：归一后 40+1+40 = 81 字节 → 必须拒绝
    raw: '  ' + '😀'.repeat(10) + ' \r\n  ' + '😀'.repeat(10) + ' \r\n',
    normBytes: 81,
    allowed: false,
  },
]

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

function mkState(overrides = {}) {
  return {
    ok: true,
    versions: { plugin: '0.0.0-c06-test' },
    db: { ok: true, path: '<test>', total: 0 },
    health: { checked: false, ok: false, total: 0, failed: [] },
    projects: [],
    root: '',
    heartbeat: '',
    heartbeatMaxBytes: 80,
    ...overrides,
  }
}

/**
 * 在 VM 里装载真实 client.js；/state 请求进入 pending 队列由用例决定何时 resolve。
 * 所有 POST 都记录到 posts，供断言「超限时没有发出 POST」。
 */
function createHarness(src) {
  let captured = null
  let current = null
  const pendingState = []
  const posts = []

  const fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u === API_STATE) {
      return await new Promise((resolve, reject) => {
        pendingState.push({ resolve, reject })
      })
    }
    if (u === '/api/dsh-memory/scope/list') return mkJsonResp({ ok: true, scopes: [] })
    if (u === '/api/dsh-memory/enhancements') {
      return mkJsonResp({
        ok: true,
        batchToolCalls: { enabled: false, effective: false, restartRequired: false },
        disableWaitAgent: { enabled: false, effective: false, restartRequired: false },
      })
    }
    if (u.startsWith('/api/dsh-memory/entries?')) {
      const table = new URL(u, 'http://c06.test').searchParams.get('table')
      return mkJsonResp({ ok: true, table, entries: [], total: 0, scopes: [] })
    }
    if (opts && opts.method === 'POST') {
      let body = null
      try {
        body = JSON.parse(String(opts.body ?? ''))
      } catch {
        body = null
      }
      posts.push({ url: u, body, raw: String(opts.body ?? '') })
      if (u === API_HEARTBEAT) {
        return mkJsonResp({ ok: true, text: body && typeof body.text === 'string' ? body.text : '' })
      }
      return mkJsonResp({ ok: true })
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
    TextEncoder,
    TextDecoder,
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

  return { MemoryPanel: registered.main, pendingState, posts, makeRuntime }
}

const resolveState = (env, payload) => {
  for (const p of env.pendingState.splice(0)) p.resolve(mkJsonResp(payload))
}

/** 从 index.js 源码抽真实 writeHeartbeat 函数（括号配对，注释/字符串已掩码）。 */
function maskCode(src) {
  let out = ''
  let i = 0
  let state = 'code'
  let quote = ''
  let inClass = false
  let lastCodeChar = ''
  const blank = (ch) => (ch === '\n' ? '\n' : ' ')
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '*') {
        state = 'block'
        out += '  '
        i += 2
        continue
      }
      if (ch === '/' && next === '/') {
        state = 'line'
        out += '  '
        i += 2
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        state = 'str'
        quote = ch
        out += ' '
        i++
        continue
      }
      if (ch === '/' && '=([,!?&|;:+-*%^~<>{}'.includes(lastCodeChar)) {
        state = 'regex'
        inClass = false
        out += ' '
        i++
        continue
      }
      out += ch
      if (!/\s/.test(ch)) lastCodeChar = ch
      i++
      continue
    }
    if (state === 'str') {
      out += blank(ch)
      if (ch === '\\' && next !== undefined) {
        out += blank(next)
        i += 2
        continue
      }
      if (ch === quote) {
        state = 'code'
        lastCodeChar = quote
      }
      i++
      continue
    }
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code'
        out += '\n'
      } else out += ' '
      i++
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        out += '  '
        i += 2
        continue
      }
      out += blank(ch)
      i++
      continue
    }
    out += blank(ch)
    if (ch === '\\' && next !== undefined) {
      out += blank(next)
      i += 2
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      state = 'code'
      lastCodeChar = '/'
    }
    i++
  }
  return out
}

function braceEnd(masked, openAt) {
  let depth = 0
  for (let i = openAt; i < masked.length; i++) {
    if (masked[i] === '{') depth++
    else if (masked[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function extractFunctionDecl(masked, src, name) {
  const head = `function ${name}(`
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到 function ${name}`)
  // async 函数要连同 `async ` 一起抽出来，否则 `await` 在 new Function 里是语法错。
  const asyncMatch = src.slice(Math.max(0, at - 12), at).match(/async\s+$/)
  const start = asyncMatch ? at - asyncMatch[0].length : at
  const open = masked.indexOf('{', at)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${name} 括号没配对`)
  return src.slice(start, end + 1)
}

/**
 * 统一套件：clientSrc 用于 VM 行为断言，indexSrc 用于服务端静态 / 真实函数断言。
 * 变异自证对其中之一替换后复用整套断言。
 */
async function runSuite(clientSrc, indexSrc) {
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
  const boot = async ({ state = mkState(), resolve = true } = {}) => {
    const env = createHarness(clientSrc)
    const rt = env.makeRuntime(() => env.MemoryPanel({}))
    rt.flush()
    await settle(rt)
    if (resolve) {
      resolveState(env, state)
      await settle(rt)
    }
    findButton(rt, '收尾语').props.onClick()
    rt.flush()
    await settle(rt)
    return { env, rt }
  }
  const text = (rt) => textOf(rt.getTree())
  const heartbeatInput = (rt) => {
    const input = collect(rt.getTree()).find(
      (e) =>
        e.type === 'input' &&
        e.props &&
        typeof e.props.placeholder === 'string' &&
        e.props.placeholder.startsWith('例如'),
    )
    if (!input) throw new Error('找不到收尾语输入框')
    return input
  }
  const type = (rt, value) => {
    heartbeatInput(rt).props.onChange({ target: { value } })
    rt.flush()
  }
  const save = async (rt) => {
    findButton(rt, '保存').props.onClick()
    rt.flush()
    await settle(rt)
  }
  const clear = async (rt) => {
    findButton(rt, '清除').props.onClick()
    rt.flush()
    await settle(rt)
  }
  const hbPosts = (env) => env.posts.filter((p) => p.url === API_HEARTBEAT)
  const lastPostText = (env) => {
    const posts = hbPosts(env)
    return posts.length ? posts[posts.length - 1].body?.text : null
  }

  // ---------- 服务端 ----------
  {
    const m = indexSrc.match(/const\s+HEARTBEAT_MAX_BYTES\s*=\s*(\d+)/)
    const limit = m ? Number(m[1]) : null
    check('S1 index.js 常量 HEARTBEAT_MAX_BYTES 存在且为 80', limit === 80, `实际 ${m?.[1]}`)

    const stateAt = indexSrc.indexOf("path: '/api/dsh-memory/state'")
    const nextAt = indexSrc.indexOf("path: '/api/dsh-memory/", stateAt + 10)
    const routeSegment = stateAt >= 0 ? indexSrc.slice(stateAt, nextAt > 0 ? nextAt : stateAt + 6000) : ''
    check(
      'S2 /state 路由段响应含 heartbeatMaxBytes: HEARTBEAT_MAX_BYTES',
      /heartbeatMaxBytes:\s*HEARTBEAT_MAX_BYTES\b/.test(routeSegment),
    )
    check(
      'S3 heartbeatMaxBytes 不写死数字（由同一常量派生）',
      !/heartbeatMaxBytes:\s*\d/.test(indexSrc),
    )
  }

  let writeHeartbeat = null
  try {
    const masked = maskCode(indexSrc)
    const decl = extractFunctionDecl(masked, indexSrc, 'writeHeartbeat')
    const factory = new Function(
      'HEARTBEAT_MAX_BYTES',
      'store',
      'readFileSync',
      `${decl}\nreturn writeHeartbeat`,
    )
    writeHeartbeat = factory(
      80,
      { paths: { policy: 'X-policy.md' } },
      () => {
        const error = new Error('SENTINEL_REACHED_IO')
        error.code = 'SENTINEL'
        throw error
      },
    )
    check('S4 能从 index.js 抽取真实 writeHeartbeat', typeof writeHeartbeat === 'function')
  } catch (e) {
    check('S4 能从 index.js 抽取真实 writeHeartbeat', false, String(e?.message ?? e))
  }

  if (typeof writeHeartbeat === 'function') {
    const call = async (value) => {
      try {
        await writeHeartbeat(value)
        return { kind: 'ok' }
      } catch (error) {
        const message = String(error?.message ?? error)
        // 桩 readFileSync 抛的 SENTINEL 会被 writeHeartbeat 包成「读取 policy.md 失败（SENTINEL）」
        // —— 能走到这一步说明字节闸门已放行（闸门拒绝时抛的是「收尾语太长…」）。
        if (message.includes('读取 policy.md 失败（SENTINEL')) return { kind: 'reached-io' }
        if (message === 'SENTINEL_REACHED_IO') return { kind: 'reached-io' }
        return { kind: 'rejected', message }
      }
    }
    const r81 = await call('汉'.repeat(27))
    check(
      'S5 writeHeartbeat：27 个汉字（81 字节）仍拒绝且提示上限 80',
      r81.kind === 'rejected' && r81.message.includes('81 字节，上限 80'),
      r81.kind === 'rejected' ? r81.message : r81.kind,
    )
    const rE20 = await call('😀'.repeat(20))
    check(
      'S6 writeHeartbeat：20 个 emoji（80 字节）通过字节闸门',
      rE20.kind === 'reached-io',
      rE20.kind === 'rejected' ? rE20.message : rE20.kind,
    )
    const rE21 = await call('😀'.repeat(21))
    check(
      'S7 writeHeartbeat：21 个 emoji（84 字节）拒绝',
      rE21.kind === 'rejected' && rE21.message.includes('84 字节，上限 80'),
      rE21.kind === 'rejected' ? rE21.message : rE21.kind,
    )
    const rH26 = await call('汉'.repeat(26))
    check(
      'S8 writeHeartbeat：26 个汉字（78 字节）通过字节闸门',
      rH26.kind === 'reached-io',
      rH26.kind === 'rejected' ? rH26.message : rH26.kind,
    )
    const rEmpty = await call('')
    check(
      'S9 writeHeartbeat：空串（清除）不受字节闸门限制',
      rEmpty.kind === 'reached-io',
      rEmpty.kind === 'rejected' ? rEmpty.message : rEmpty.kind,
    )
    for (const c of NORM_CASES) {
      const r = await call(c.raw)
      check(
        `S10-${c.id} writeHeartbeat 归一后 ${c.normBytes} 字节${c.allowed ? '放行' : '拒绝'}（对照客户端同规则）`,
        c.allowed
          ? r.kind === 'reached-io'
          : r.kind === 'rejected' && r.message.includes(`${c.normBytes} 字节`),
        r.kind === 'rejected' ? r.message : r.kind,
      )
    }
  }

  // ---------- 客户端：80 字节默认上限 ----------
  {
    const { env, rt } = await boot()
    const initial = heartbeatInput(rt)
    check(
      'C1 输入框不再有 maxLength 30（按 UTF-16 截断）',
      initial.props.maxLength === undefined && initial.props.maxLength !== 30,
      `maxLength=${String(initial.props.maxLength)}`,
    )
    check(
      'C2 未输入计数显示服务端上限 80 字节（约 26 个汉字）',
      text(rt).includes('已输入 0 / 上限 80 字节（约 26 个汉字）'),
    )

    // 26 个汉字 = 78 字节：可保存
    type(rt, '汉'.repeat(26))
    check('C3 26 个汉字计数为 78 字节且未超限', text(rt).includes('已输入 78 / 上限 80 字节'))
    check('C3 26 个汉字输入值未被截断', heartbeatInput(rt).props.value === '汉'.repeat(26))
    await save(rt)
    check('C3 26 个汉字可以保存并发出 POST', hbPosts(env).length === 1 && lastPostText(env) === '汉'.repeat(26))
    check('C3 保存成功后提示', text(rt).includes('收尾语已保存，下一轮生效'))
  }
  {
    const { env, rt } = await boot()
    const h27 = '汉'.repeat(27)
    type(rt, h27)
    check(
      'C4 27 个汉字（81 字节）计数超限并给出与服务端一致的原因',
      text(rt).includes('已输入 81 / 上限 80 字节（约 26 个汉字）') &&
        text(rt).includes('超出上限 1 字节，无法保存'),
    )
    check('C4 27 个汉字输入值完整保留（不被截断）', heartbeatInput(rt).props.value === h27)
    await save(rt)
    check('C4 27 个汉字不能保存且不发 POST', hbPosts(env).length === 0)
    check(
      'C4 保存被拒提示含 81 字节 / 上限 80 字节',
      text(rt).includes('收尾语太长（81 字节，上限 80 字节）') && !text(rt).includes('收尾语已保存'),
    )
  }
  {
    const { env, rt } = await boot()
    const e20 = '😀'.repeat(20) // 80 字节 / 40 个 UTF-16 码元
    check('C5 20 个 emoji 的 UTF-8 字节数确为 80', utf8Bytes(e20) === 80)
    type(rt, e20)
    check('C5 20 个 emoji 计数为 80 字节', text(rt).includes('已输入 80 / 上限 80 字节'))
    check('C5 20 个 emoji 输入值完整保留（不切断代理对）', heartbeatInput(rt).props.value === e20)
    await save(rt)
    check('C5 20 个 emoji 可以保存并发出 POST', hbPosts(env).length === 1 && lastPostText(env) === e20)
  }
  {
    const { env, rt } = await boot()
    const e21 = '😀'.repeat(21) // 84 字节 / 42 个 UTF-16 码元
    type(rt, e21)
    check(
      'C6 21 个 emoji（84 字节）计数超限',
      text(rt).includes('已输入 84 / 上限 80 字节') && text(rt).includes('超出上限 4 字节，无法保存'),
    )
    check('C6 21 个 emoji 输入值未被 30 码元截断', heartbeatInput(rt).props.value === e21)
    await save(rt)
    check('C6 21 个 emoji 不能保存且不发 POST', hbPosts(env).length === 0)
    check(
      'C6 21 个 emoji 被拒提示含 84 字节 / 上限 80 字节',
      text(rt).includes('收尾语太长（84 字节，上限 80 字节）'),
    )
  }
  {
    const { env, rt } = await boot()
    const mixed80 =
      'a'.repeat(10) + '汉'.repeat(20) + '😀'.repeat(2) + 'b'.repeat(2) // 10+60+8+2=80
    const mixed81 = mixed80 + 'z'
    check('C7 混合文本夹具字节数 80 / 81', utf8Bytes(mixed80) === 80 && utf8Bytes(mixed81) === 81)
    type(rt, mixed80)
    check('C7 混合文本 80 字节计数正确', text(rt).includes('已输入 80 / 上限 80 字节'))
    await save(rt)
    check('C7 混合文本 80 字节可保存', hbPosts(env).length === 1 && lastPostText(env) === mixed80)
  }
  {
    const { env, rt } = await boot()
    const mixed81 = 'a'.repeat(10) + '汉'.repeat(20) + '😀'.repeat(2) + 'b'.repeat(2) + 'z'
    type(rt, mixed81)
    check('C8 混合文本 81 字节计数超限', text(rt).includes('已输入 81 / 上限 80 字节'))
    await save(rt)
    check('C8 混合文本 81 字节不发 POST', hbPosts(env).length === 0)
  }

  // ---------- 客户端：上限随 /state 变化（非写死 80 / 30） ----------
  {
    const { env, rt } = await boot({ state: mkState({ heartbeatMaxBytes: 40 }) })
    check(
      'C9 /state=40 时计数按 40 派生（约 13 个汉字）',
      text(rt).includes('已输入 0 / 上限 40 字节（约 13 个汉字）') &&
        !text(rt).includes('上限 80'),
    )
    type(rt, '汉'.repeat(13)) // 39 字节
    check('C9 40 上限下 13 个汉字（39 字节）不超限', text(rt).includes('已输入 39 / 上限 40 字节'))
    await save(rt)
    check('C9 40 上限下 13 个汉字可保存', hbPosts(env).length === 1)
  }
  {
    const { env, rt } = await boot({ state: mkState({ heartbeatMaxBytes: 40 }) })
    type(rt, '汉'.repeat(14)) // 42 字节
    check(
      'C10 40 上限下 14 个汉字（42 字节）超限',
      text(rt).includes('已输入 42 / 上限 40 字节') && text(rt).includes('超出上限 2 字节'),
    )
    await save(rt)
    check('C10 40 上限下 14 个汉字不发 POST', hbPosts(env).length === 0)
    check(
      'C10 拒绝提示引用的是 40 不是 80 / 30',
      text(rt).includes('收尾语太长（42 字节，上限 40 字节）') &&
        !text(rt).includes('上限 80 字节）'),
    )
  }
  {
    const { env, rt } = await boot({ state: mkState({ heartbeatMaxBytes: 42 }) })
    type(rt, '汉'.repeat(14)) // 42 字节
    await save(rt)
    check('C11 /state=42 时 14 个汉字（42 字节）可保存', hbPosts(env).length === 1)
  }
  {
    const { env, rt } = await boot({ state: mkState({ heartbeatMaxBytes: 42 }) })
    type(rt, '汉'.repeat(15)) // 45 字节
    await save(rt)
    check('C11 /state=42 时 15 个汉字（45 字节）不发 POST', hbPosts(env).length === 0)
  }

  // ---------- 客户端：上限未就绪 / 非法 ----------
  {
    const { env, rt } = await boot({ resolve: false })
    type(rt, 'abc')
    check(
      'C12 /state 未返回时显示上限未就绪，不退回写死的 30/80',
      text(rt).includes('已输入 3 字节 · 服务端上限尚未就绪（保存已暂停）') &&
        !text(rt).includes('上限 80') &&
        !text(rt).includes('上限 30'),
    )
    await save(rt)
    check('C12 未就绪时保存不发 POST', hbPosts(env).length === 0)
    check(
      'C12 未就绪时保存提示原因',
      text(rt).includes('收尾语上限尚未从服务端读取（/state 尚未就绪）'),
    )
    resolveState(env, mkState())
    await settle(rt)
    await save(rt)
    check('C12 /state 到达后同一草稿可保存', hbPosts(env).length === 1 && lastPostText(env) === 'abc')
  }
  {
    const stateNoField = mkState({ heartbeat: '旧句' })
    delete stateNoField.heartbeatMaxBytes
    const { env, rt } = await boot({ state: stateNoField })
    type(rt, 'abc')
    await save(rt)
    check(
      'C13 旧版服务端（缺 heartbeatMaxBytes）不写死上限、不发 POST',
      hbPosts(env).length === 0 && text(rt).includes('上限尚未从服务端读取'),
    )
    await clear(rt)
    check(
      'C13 上限缺失时清除空串仍工作',
      hbPosts(env).length === 1 && lastPostText(env) === '',
    )
    check('C13 清除后提示', text(rt).includes('收尾语已清除'))
  }
  {
    const { env, rt } = await boot({ state: mkState({ heartbeatMaxBytes: 0 }) })
    type(rt, 'abc')
    await save(rt)
    check('C14 非法上限（0）按未就绪处理，不发 POST', hbPosts(env).length === 0)
    check('C14 非法上限显示未就绪', text(rt).includes('服务端上限尚未就绪'))
  }

  // ---------- 客户端：清除在正常与超限草稿下都工作 ----------
  {
    const { env, rt } = await boot({ state: mkState({ heartbeat: '旧句' }) })
    type(rt, '汉'.repeat(27)) // 超限草稿
    await save(rt)
    check('C15 前置：超限草稿不能保存', hbPosts(env).length === 0)
    await clear(rt)
    check(
      'C15 超限草稿点「清除」仍发空串 POST',
      hbPosts(env).length === 1 && lastPostText(env) === '',
    )
    check('C15 清除后草稿为空且提示已清除', heartbeatInput(rt).props.value === '' && text(rt).includes('收尾语已清除'))
  }

  // ---------- R14-C06：客户端按服务端同规则归一后再计字节 ----------
  for (const c of NORM_CASES) {
    check(
      `C16-${c.id} 夹具归一后字节数为 ${c.normBytes}（原始 ${utf8Bytes(c.raw)} 字节）`,
      utf8Bytes(normalizeHeartbeat(c.raw)) === c.normBytes,
    )
    const { env, rt } = await boot()
    type(rt, c.raw)
    check(
      `C16-${c.id} 客户端计数显示归一后 ${c.normBytes} / 上限 80 字节`,
      text(rt).includes(`已输入 ${c.normBytes} / 上限 80 字节`),
    )
    await save(rt)
    if (c.allowed) {
      check(
        `C16-${c.id} 归一后 ${c.normBytes} 字节可保存且发出 POST`,
        hbPosts(env).length === 1 && lastPostText(env) === c.raw,
      )
    } else {
      check(`C16-${c.id} 归一后 ${c.normBytes} 字节不能保存且不发 POST`, hbPosts(env).length === 0)
      check(
        `C16-${c.id} 拒绝提示按归一后 ${c.normBytes} 字节 / 上限 80 字节`,
        text(rt).includes(`收尾语太长（${c.normBytes} 字节，上限 80 字节）`),
      )
    }
  }

  return results
}

console.log('=== C06 收尾语 UTF-8 字节校验与 /state 上限派生：行为回归 ===')
const baseResults = await runSuite(REAL_CLIENT, REAL_INDEX)
for (const r of baseResults) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  ← ' + r.detail : ''}`)
}
const baseFail = baseResults.filter((r) => !r.ok).length
const basePass = baseResults.length - baseFail
console.log(`\n基线：${basePass} 通过 / ${baseFail} 失败`)

const MUTATIONS = [
  {
    name: 'M1 client 去掉 saveHeartbeat 的字节拒绝（超限也 POST）',
    target: 'client',
    mutate(src) {
      const from =
        '          const bytes = utf8ByteLength(normalized)\n' +
        '          if (bytes > maxBytes) {\n' +
        '            setMessage({\n' +
        "              kind: 'err',\n" +
        '              text: `收尾语太长（${bytes} 字节，上限 ${maxBytes} 字节），无法保存。请精简到上限以内。`,\n' +
        '            })\n' +
        '            return\n' +
        '          }'
      if (!src.includes(from)) throw new Error('M1 锚点不存在')
      return src.replace(from, '          /* [mutation] 去掉字节校验 */')
    },
  },
  {
    name: 'M2 client 退回 String.length（UTF-16 计数）',
    target: 'client',
    mutate(src) {
      const from = "      if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length"
      if (!src.includes(from)) throw new Error('M2 锚点不存在')
      return src.replace(from, '      return s.length /* [mutation] UTF-16 计数 */')
    },
  },
  {
    name: 'M3 client 重新加回 maxLength: 30',
    target: 'client',
    mutate(src) {
      const from = '                  value: heartbeatDraft,\n                  spellCheck: false,'
      if (!src.includes(from)) throw new Error('M3 锚点不存在')
      return src.replace(
        from,
        '                  value: heartbeatDraft,\n                  spellCheck: false,\n                  maxLength: 30, /* [mutation] */',
      )
    },
  },
  {
    name: 'M4 client 写死上限 80（不取 /state）',
    target: 'client',
    mutate(src) {
      const from =
        '    function heartbeatLimit(info) {\n' +
        '      return info && Number.isFinite(info.heartbeatMaxBytes) && info.heartbeatMaxBytes > 0\n' +
        '        ? info.heartbeatMaxBytes\n' +
        '        : null\n' +
        '    }'
      if (!src.includes(from)) throw new Error('M4 锚点不存在')
      return src.replace(
        from,
        '    function heartbeatLimit(info) {\n' +
          '      return 80 /* [mutation] 写死，不取 /state */\n' +
          '    }',
      )
    },
  },
  {
    name: 'M5 index /state 响应删掉 heartbeatMaxBytes',
    target: 'index',
    mutate(src) {
      const from = '              heartbeatMaxBytes: HEARTBEAT_MAX_BYTES,\n'
      if (!src.includes(from)) throw new Error('M5 锚点不存在')
      return src.replace(from, '')
    },
  },
  {
    name: 'M6 index /state 把 heartbeatMaxBytes 写死成数字 80',
    target: 'index',
    mutate(src) {
      const from = '              heartbeatMaxBytes: HEARTBEAT_MAX_BYTES,'
      if (!src.includes(from)) throw new Error('M6 锚点不存在')
      return src.replace(from, '              heartbeatMaxBytes: 80,')
    },
  },
  {
    name: 'M7 index writeHeartbeat 去掉 80 字节校验',
    target: 'index',
    mutate(src) {
      const from = '      if (bytes > HEARTBEAT_MAX_BYTES) {'
      if (!src.includes(from)) throw new Error('M7 锚点不存在')
      return src.replace(from, '      if (false) { /* [mutation] 去掉字节校验 */')
    },
  },
  {
    name: 'M8 index writeHeartbeat 边界改成 >=（80 字节也拒绝）',
    target: 'index',
    mutate(src) {
      const from = '      if (bytes > HEARTBEAT_MAX_BYTES) {'
      if (!src.includes(from)) throw new Error('M8 锚点不存在')
      return src.replace(from, '      if (bytes >= HEARTBEAT_MAX_BYTES) {')
    },
  },
  {
    name: 'M9 client 去掉 C06 归一（改回按原始草稿计字节）',
    target: 'client',
    mutate(src) {
      const from1 = 'utf8ByteLength(normalizeHeartbeat(heartbeatDraft))'
      const from2 = 'const normalized = normalizeHeartbeat(value)'
      if (!src.includes(from1) || !src.includes(from2)) throw new Error('M9 锚点不存在')
      return src
        .replace(from1, 'utf8ByteLength(heartbeatDraft)')
        .replace(from2, 'const normalized = value')
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
let mutPass = 0
let mutFail = 0
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c06-heartbeat-bytes-'))
  try {
  for (const m of MUTATIONS) {
    let mutated
    try {
      mutated = m.mutate(m.target === 'client' ? REAL_CLIENT : REAL_INDEX)
    } catch (error) {
      mutFail++
      console.log(`  FAIL  ${m.name}  ← ${error?.message ?? error}`)
      continue
    }
    if (mutated === (m.target === 'client' ? REAL_CLIENT : REAL_INDEX)) {
      mutFail++
      console.log(`  FAIL  ${m.name}  ← 变异后源码无变化`)
      continue
    }
    // 临时副本：客户端变异写 client.js，服务端变异写 index.js；只读回副本再跑。
    const mutPath = path.join(tmp, m.target === 'client' ? 'client.js' : 'index.js')
    fs.writeFileSync(mutPath, mutated, 'utf8')
    const mutSrc = fs.readFileSync(mutPath, 'utf8')
    let results
    try {
      results =
        m.target === 'client'
          ? await runSuite(mutSrc, REAL_INDEX)
          : await runSuite(REAL_CLIENT, mutSrc)
    } catch (error) {
      mutFail++
      console.log(`  FAIL  ${m.name}  ← 套件执行异常：${error?.message ?? error}`)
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

console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异）`,
)
process.exit(baseFail === 0 && mutFail === 0 ? 0 : 1)
