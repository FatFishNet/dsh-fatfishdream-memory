/**
 * 回归：C12 卸载时清理未触发的 DOMContentLoaded 监听 + disposed/start 幂等。
 *
 * 真实加载当前 `dsh-fatfishdream-memory/client.js`（VM，假 document / body /
 * MutationObserver / timer / console），通过 `apply(ctx)` 捕获擦除器 effect 的
 * cleanup，覆盖：
 *   A. body 为 null：只注册 1 个 once 监听，不 strip、不建 observer；
 *      cleanup 用同一回调引用 removeEventListener；之后手动触发旧回调
 *      （即使 body 已出现）也不 strip、不建 observer（disposed 守卫）。
 *   B. body 已存在：不注册监听，立即 start 并 observe；cleanup 清 timer +
 *      disconnect，二次 cleanup 幂等；重新 apply 建新 observer 且旧已断开。
 *   C. DOMContentLoaded 先触发再卸载：observer 建立，cleanup 断开；不会出现
 *      第二个 observer；监听不残留，事件触发后再次 cleanup 不抛错。
 *   D. 模拟 removeEventListener 未生效（监听仍残留）但 cleanup 已置 disposed：
 *      即使监听被触发，start 也不 strip、不建 observer（两层防线分别可测）。
 *   E. 卸载后重新装载：新生命周期正常注册/启动，不复用旧 disposed/旧回调。
 *
 * 变异自证：在系统临时目录副本上做 6 个变异，禁止改生产源码；每个变异必须让
 * 基线断言变红并打印红数；finally 清理临时目录，检查无 .mutbak 且生产哈希不变。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const CLIENT_PATH = path.join(REPO, 'dsh-fatfishdream-memory', 'client.js')
const REAL_SRC = fs.readFileSync(CLIENT_PATH, 'utf8')

const sha256File = (p) =>
  crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase()

const REACT_STUB = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props || {}), children } }
  },
  useState: (v) => [v, () => {}],
  useRef: (v) => ({ current: v }),
  useCallback: (f) => f,
  useMemo: (f) => f(),
  useEffect() {},
  useLayoutEffect() {},
  useReducer: (r, init) => [init, () => {}],
  Fragment: 'fragment',
  memo: (c) => c,
  forwardRef: (f) => f,
}

const getCapture = (arg) =>
  typeof arg === 'object' && arg !== null ? !!arg.capture : !!arg
const isOnce = (arg) =>
  typeof arg === 'object' && arg !== null && !!arg.once

function makeBodyElement() {
  return {
    isConnected: true,
    nodeType: 1,
    tagName: 'BODY',
    textContent: '',
    children: [],
    hasAttribute: () => false,
    setAttribute: () => {},
    closest: () => null,
  }
}

function createHarness(src, { withBody = true, removeNoop = false } = {}) {
  const stats = {
    addCalls: [],
    removeCalls: [],
    listeners: [],
    observers: [],
    activeObservers: new Set(),
    observeCalls: 0,
    walkerCalls: 0,
    timers: new Map(),
    clearedTimers: [],
    logs: [],
  }

  let body = null
  let textNode = null

  const attachBody = () => {
    body = makeBodyElement()
    textNode = {
      nodeType: 3,
      isConnected: true,
      parentElement: body,
      nodeValue: '前文\n<!--mem-log topic=开发日志 summary=C12\n- 正文\n-->\n后文',
    }
    body.textContent = textNode.nodeValue
    return body
  }
  if (withBody) attachBody()

  const document = {
    get body() {
      return body
    },
    set body(v) {
      body = v
    },
    addEventListener(type, fn, opts) {
      stats.addCalls.push({ type, fn, opts })
      stats.listeners.push({
        type,
        fn,
        capture: getCapture(opts),
        once: isOnce(opts),
      })
    },
    removeEventListener(type, fn, captureArg) {
      const capture = getCapture(captureArg)
      stats.removeCalls.push({ type, fn, capture })
      if (removeNoop) return
      const idx = stats.listeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === capture,
      )
      if (idx >= 0) stats.listeners.splice(idx, 1)
    },
    createTreeWalker(root, what, filter) {
      stats.walkerCalls++
      if (root !== body) return { nextNode: () => null }
      let yielded = false
      return {
        nextNode() {
          if (!textNode || yielded) return null
          const decision =
            filter && typeof filter.acceptNode === 'function'
              ? filter.acceptNode(textNode)
              : 1
          if (decision !== 1) return null
          yielded = true
          return textNode
        },
      }
    },
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.target = null
      this.options = null
      this.disconnected = false
      this.disconnectCalls = 0
      stats.observers.push(this)
      stats.activeObservers.add(this)
    }
    observe(target, options) {
      this.target = target
      this.options = options
      stats.observeCalls++
    }
    disconnect() {
      this.disconnectCalls++
      this.disconnected = true
      stats.activeObservers.delete(this)
    }
    takeRecords() {
      return []
    }
  }

  let nextTimerId = 1
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          sandbox.__capturedDef = def
        },
      },
    },
    document,
    console: {
      log: (...a) => stats.logs.push(a.map(String).join(' ')),
      warn() {},
      error() {},
      info() {},
    },
    MutationObserver: FakeMutationObserver,
    NodeFilter: { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      stats.timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      stats.clearedTimers.push(id)
      stats.timers.delete(id)
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    URL,
    URLSearchParams,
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
  const captured = sandbox.__capturedDef
  if (!captured) throw new Error('client.js 未调用 window.__ModuleLoader__.load')
  const mod = captured.factory((name) => {
    if (name === 'react') return REACT_STUB
    throw new Error(`未知依赖：${name}`)
  })

  const dispatch = (type) => {
    const snapshot = stats.listeners.filter((l) => l.type === type)
    for (const l of snapshot) {
      if (l.once) {
        const idx = stats.listeners.indexOf(l)
        if (idx >= 0) stats.listeners.splice(idx, 1)
      }
      l.fn()
    }
    return snapshot.length
  }

  return {
    mod,
    document,
    stats,
    attachBody,
    dispatch,
    activeListeners: (type) =>
      stats.listeners.filter((l) => l.type === type).length,
    nodeValue: () => (textNode ? textNode.nodeValue : null),
  }
}

function applyClient(mod) {
  let cleanup = null
  let scrubberInstalls = 0
  mod.apply({
    effect(fn, label) {
      if (typeof label === 'string' && label.includes('scrubber')) {
        scrubberInstalls++
        cleanup = fn()
      }
      return () => {}
    },
    slots: {
      inject() {
        return () => {}
      },
      register() {
        return () => {}
      },
    },
  })
  if (typeof cleanup !== 'function') {
    throw new Error('擦除器 effect 未返回 cleanup 函数')
  }
  return { cleanup, scrubberInstalls }
}

/** 在给定源码上跑全部行为断言，返回结果数组（供基线与变异共用）。 */
function runCore(src) {
  const results = []
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail })
  }
  const scenario = (name, fn) => {
    try {
      fn()
    } catch (e) {
      check(`${name} 场景无异常`, false, String(e?.message ?? e))
    }
  }

  // ---------- A. body 为 null：未触发监听器的卸载 ----------
  scenario('A', () => {
    const h = createHarness(src, { withBody: false })
    const eff = applyClient(h.mod)
    const add = h.stats.addCalls[0]
    const cb = add?.fn
    check(
      'A1 body=null 时注册 1 个 DOMContentLoaded 监听',
      h.stats.addCalls.length === 1 && add?.type === 'DOMContentLoaded',
      `add=${h.stats.addCalls.length}`,
    )
    check(
      'A2 监听使用 once:true 且回调是函数',
      typeof cb === 'function' && isOnce(add?.opts) && getCapture(add?.opts) === false,
    )
    check(
      'A3 注册时未 strip、未创建 observer',
      h.stats.walkerCalls === 0 && h.stats.observers.length === 0,
      `walker=${h.stats.walkerCalls} observer=${h.stats.observers.length}`,
    )
    check('A4 注册后监听处于活跃状态', h.activeListeners('DOMContentLoaded') === 1)

    eff.cleanup()
    const rem = h.stats.removeCalls.filter((c) => c.type === 'DOMContentLoaded')
    check(
      'A5 cleanup 用同一回调引用 + capture=false 移除监听',
      rem.length === 1 && rem[0].fn === cb && rem[0].capture === false,
      `remove=${rem.length} sameRef=${rem[0]?.fn === cb} capture=${rem[0]?.capture}`,
    )
    check(
      'A6 cleanup 后活跃监听数为 0',
      h.activeListeners('DOMContentLoaded') === 0 && rem.length === 1,
    )
    check(
      'A7 未触发即卸载：不 strip、不创建 observer',
      h.stats.walkerCalls === 0 && h.stats.observers.length === 0,
    )

    h.attachBody()
    const walkerBefore = h.stats.walkerCalls
    let threw = false
    try {
      cb()
    } catch {
      threw = true
    }
    check(
      'A8 卸载后手动触发旧回调（body 已出现）不抛错、不 strip、不建 observer（disposed 守卫）',
      !threw &&
        h.stats.walkerCalls === walkerBefore &&
        h.stats.observers.length === 0,
      `threw=${threw} walker=${h.stats.walkerCalls} observer=${h.stats.observers.length}`,
    )

    let threw2 = false
    try {
      eff.cleanup()
    } catch {
      threw2 = true
    }
    check(
      'A9 cleanup 二次调用幂等：不抛错且不重复 removeEventListener',
      !threw2 && h.stats.removeCalls.length === 1,
      `threw=${threw2} remove=${h.stats.removeCalls.length}`,
    )
  })

  // ---------- B. body 已存在：立即 start、cleanup、重载 ----------
  scenario('B', () => {
    const h = createHarness(src, { withBody: true })
    const eff = applyClient(h.mod)
    check('B1 body 已存在时不注册 DOMContentLoaded 监听', h.stats.addCalls.length === 0)
    check(
      'B2 立即 start：全量 strip 一次并擦掉完整标记',
      h.stats.walkerCalls === 1 &&
        typeof h.nodeValue() === 'string' &&
        !h.nodeValue().includes('<!--mem-log'),
      `walker=${h.stats.walkerCalls} node=${JSON.stringify(h.nodeValue())}`,
    )
    const obs1 = h.stats.observers[0]
    check(
      'B3 创建 1 个 observer 并 observe document.body（subtree/childList/characterData）',
      h.stats.observers.length === 1 &&
        h.stats.observeCalls === 1 &&
        obs1?.target === h.document.body &&
        obs1?.options?.subtree === true &&
        obs1?.options?.childList === true &&
        obs1?.options?.characterData === true,
      `obs=${h.stats.observers.length} observe=${h.stats.observeCalls}`,
    )

    obs1.cb([
      {
        type: 'childList',
        addedNodes: [{ nodeType: 3, nodeValue: '<!--mem-log topic=开发日志\n- 流式' }],
      },
    ])
    check(
      'B4 observer 回调发现未闭合标记后排队 timer',
      h.stats.timers.size === 1,
      `timers=${h.stats.timers.size}`,
    )

    eff.cleanup()
    check(
      'B5 cleanup 清除 timer',
      h.stats.clearedTimers.length === 1 && h.stats.timers.size === 0,
      `cleared=${h.stats.clearedTimers.length} timers=${h.stats.timers.size}`,
    )
    check(
      'B6 cleanup disconnect observer',
      obs1.disconnectCalls === 1 &&
        obs1.disconnected === true &&
        h.stats.activeObservers.size === 0,
    )

    let threw = false
    try {
      eff.cleanup()
    } catch {
      threw = true
    }
    check(
      'B7 再次 cleanup 幂等：不抛错、不重复 disconnect',
      !threw && obs1.disconnectCalls === 1,
      `threw=${threw} disconnect=${obs1.disconnectCalls}`,
    )

    const eff2 = applyClient(h.mod)
    const obs2 = h.stats.observers[1]
    check(
      'B8 重载 apply 创建新 observer，旧 observer 保持断开',
      h.stats.observers.length === 2 &&
        obs1.disconnected === true &&
        h.stats.activeObservers.size === 1 &&
        h.stats.activeObservers.has(obs2),
      `obs=${h.stats.observers.length} active=${h.stats.activeObservers.size}`,
    )
    eff2.cleanup()
    check(
      'B9 重载后的 cleanup 断开新 observer',
      obs2.disconnectCalls === 1 &&
        obs2.disconnected === true &&
        h.stats.activeObservers.size === 0,
    )
  })

  // ---------- C. DOMContentLoaded 先触发，再卸载 ----------
  scenario('C', () => {
    const h = createHarness(src, { withBody: false })
    const eff = applyClient(h.mod)
    const cb = h.stats.addCalls[0]?.fn
    check('C1 监听触发前不创建 observer', h.stats.observers.length === 0)

    h.attachBody()
    const fired = h.dispatch('DOMContentLoaded')
    const obs = h.stats.observers[0]
    check(
      'C2 监听触发后建立 1 个 observer 并 observe body',
      fired === 1 &&
        h.stats.observers.length === 1 &&
        h.stats.observeCalls === 1 &&
        obs?.target === h.document.body,
      `fired=${fired} obs=${h.stats.observers.length}`,
    )
    check(
      'C3 once 监听触发后不残留',
      h.activeListeners('DOMContentLoaded') === 0,
      `active=${h.activeListeners('DOMContentLoaded')}`,
    )

    let threw = false
    try {
      cb()
    } catch {
      threw = true
    }
    check(
      'C4 start 已执行过：再次调用旧回调不会创建第二个 observer',
      !threw &&
        h.stats.observers.length === 1 &&
        h.stats.observeCalls === 1,
      `threw=${threw} obs=${h.stats.observers.length} observe=${h.stats.observeCalls}`,
    )

    eff.cleanup()
    check(
      'C5 触发后卸载：observer 断开，不重复 removeEventListener、不抛错',
      obs.disconnectCalls === 1 &&
        h.stats.activeObservers.size === 0 &&
        h.stats.removeCalls.length === 0,
      `disconnect=${obs.disconnectCalls} remove=${h.stats.removeCalls.length}`,
    )
    let threw2 = false
    try {
      eff.cleanup()
    } catch {
      threw2 = true
    }
    check(
      'C6 触发后再次 cleanup 仍幂等不抛错、不重复 disconnect',
      !threw2 && obs.disconnectCalls === 1,
      `threw=${threw2} disconnect=${obs.disconnectCalls}`,
    )
  })

  // ---------- D. 第二层防线：监听移除失效时 disposed 仍挡住 start ----------
  scenario('D', () => {
    const h = createHarness(src, { withBody: false, removeNoop: true })
    const eff = applyClient(h.mod)
    const remBefore = h.stats.removeCalls.length
    eff.cleanup()
    check(
      'D1 模拟 removeEventListener 未生效：remove 被调用但监听仍在活跃列表',
      h.stats.removeCalls.length === remBefore + 1 &&
        h.activeListeners('DOMContentLoaded') === 1,
      `remove=${h.stats.removeCalls.length} active=${h.activeListeners('DOMContentLoaded')}`,
    )

    h.attachBody()
    const fired = h.dispatch('DOMContentLoaded')
    check(
      'D2 cleanup 已置 disposed：即使残留监听被触发，start 也不 strip、不建 observer',
      fired === 1 &&
        h.stats.walkerCalls === 0 &&
        h.stats.observers.length === 0,
      `fired=${fired} walker=${h.stats.walkerCalls} obs=${h.stats.observers.length}`,
    )
  })

  // ---------- E. 卸载后重新装载：新生命周期不被旧状态污染 ----------
  scenario('E', () => {
    const h = createHarness(src, { withBody: false })
    const eff1 = applyClient(h.mod)
    const cb1 = h.stats.addCalls[0]?.fn
    eff1.cleanup()

    const eff2 = applyClient(h.mod)
    const add2 = h.stats.addCalls[1]
    check(
      'E1 重新装载注册新的 DOMContentLoaded 回调（新引用），仅 1 个活跃监听',
      h.stats.addCalls.length === 2 &&
        typeof add2?.fn === 'function' &&
        add2.fn !== cb1 &&
        h.activeListeners('DOMContentLoaded') === 1,
      `add=${h.stats.addCalls.length} newRef=${add2?.fn !== cb1} active=${h.activeListeners('DOMContentLoaded')}`,
    )

    h.attachBody()
    let threw = false
    try {
      cb1()
    } catch {
      threw = true
    }
    check(
      'E2 旧生命周期回调不启动新生命周期（仍 0 observer、未 strip）',
      !threw && h.stats.observers.length === 0 && h.stats.walkerCalls === 0,
      `threw=${threw} obs=${h.stats.observers.length} walker=${h.stats.walkerCalls}`,
    )

    const fired = h.dispatch('DOMContentLoaded')
    check(
      'E3 新监听触发后正常 start 创建新 observer',
      fired === 1 &&
        h.stats.observers.length === 1 &&
        h.stats.activeObservers.size === 1 &&
        h.stats.walkerCalls === 1,
      `fired=${fired} obs=${h.stats.observers.length} active=${h.stats.activeObservers.size}`,
    )
    eff2.cleanup()
    check(
      'E4 新生命周期 cleanup 正常断开 observer',
      h.stats.observers[0]?.disconnectCalls === 1 &&
        h.stats.activeObservers.size === 0,
    )
  })

  return results
}

const MUTATIONS = [
  {
    id: 'M1',
    name: '去掉 removeEventListener',
    find: `        if (domReadyHandler) {
          document.removeEventListener('DOMContentLoaded', domReadyHandler, false)
          domReadyHandler = null
        }`,
    replace: `        if (domReadyHandler) {
          domReadyHandler = null
        }`,
  },
  {
    id: 'M2',
    name: '去掉 disposed 守卫（保留 started 幂等）',
    find: `        if (disposed || started) return
        started = true`,
    replace: `        if (started) return
        started = true`,
  },
  {
    id: 'M3',
    name: 'removeEventListener 用错误的函数引用',
    find: `          document.removeEventListener('DOMContentLoaded', domReadyHandler, false)`,
    replace: `          document.removeEventListener('DOMContentLoaded', () => {}, false)`,
  },
  {
    id: 'M4',
    name: 'cleanup 不置 disposed',
    find: `        if (disposed) return
        disposed = true
        if (domReadyHandler) {`,
    replace: `        if (disposed) return
        if (domReadyHandler) {`,
  },
  {
    id: 'M5',
    name: 'start 不幂等（去掉 started 守卫与置位）',
    find: `        if (disposed || started) return
        started = true
        total += stripMemMarkers(document.body)`,
    replace: `        if (disposed) return
        total += stripMemMarkers(document.body)`,
  },
  {
    id: 'M6',
    name: '监听触发前卸载仍立即 start 创建 observer',
    find: `      return () => {
        if (disposed) return
        disposed = true`,
    replace: `      return () => {
        start()
        if (disposed) return
        disposed = true`,
  },
]

function replaceOnce(src, find, replace) {
  const first = src.indexOf(find)
  if (first < 0) return { ok: false, reason: '未找到锚点' }
  if (src.indexOf(find, first + 1) >= 0) return { ok: false, reason: '锚点不唯一' }
  return { ok: true, src: src.replace(find, () => replace) }
}

function findMutbak(dir) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) out.push(...findMutbak(p))
    else if (ent.name.includes('.mutbak')) out.push(p)
  }
  return out
}

let pass = 0
let fail = 0
function report(label, ok, detail = '') {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '  OK  ' : '  FAIL'} ${label}${detail ? ' — ' + detail : ''}`)
}

console.log('=== C12 基线：真实 client.js ===\n')
const baseline = runCore(REAL_SRC)
for (const r of baseline) report(r.name, r.ok, r.detail)
const baselineFail = baseline.filter((r) => !r.ok).length
console.log(
  `\n基线：${baseline.filter((r) => r.ok).length} 通过 / ${baselineFail} 失败\n`,
)

if (baselineFail === 0) {
  console.log('=== 变异自证（临时目录副本，不改生产源码）===\n')
  const hashBefore = sha256File(CLIENT_PATH)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c12-'))
  let leftoverMutbak = false
  try {
    for (const mut of MUTATIONS) {
      const replaced = replaceOnce(REAL_SRC, mut.find, mut.replace)
      if (!replaced.ok) {
        report(`${mut.id} ${mut.name}：变异锚点可用`, false, replaced.reason)
        continue
      }
      const tmpFile = path.join(tmpRoot, `${mut.id}.client.js`)
      fs.writeFileSync(tmpFile, replaced.src, 'utf8')
      const mutatedSrc = fs.readFileSync(tmpFile, 'utf8')
      const res = runCore(mutatedSrc)
      const red = res.filter((r) => !r.ok)
      if (red.length > 0) {
        console.log(`  ${mut.id} ${mut.name}：红 ${red.length} 条`)
        for (const r of red.slice(0, 6)) console.log(`      - ${r.name}`)
        if (red.length > 6) console.log(`      - …另有 ${red.length - 6} 条`)
      }
      report(
        `${mut.id} ${mut.name}：基线变红（红 ${red.length} 条）`,
        red.length > 0,
      )
      if (findMutbak(tmpRoot).length > 0) leftoverMutbak = true
    }
    report(
      '变异临时目录内无 .mutbak',
      !leftoverMutbak,
      leftoverMutbak ? findMutbak(tmpRoot).join(', ') : '',
    )
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
  report('变异临时目录已清理', !fs.existsSync(tmpRoot), tmpRoot)
  const hashAfter = sha256File(CLIENT_PATH)
  report(
    '生产 client.js 哈希未变（变异未触碰生产源码）',
    hashBefore === hashAfter,
    hashAfter,
  )
  const repoMutbaks = findMutbak(REPO)
  report('仓库内无 .mutbak', repoMutbaks.length === 0, repoMutbaks.join(', '))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
