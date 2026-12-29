/**
 * 回归：C02 MemoryPanel 越界页码回收（2026-12-28 新增）。
 *
 * 问题：删除后 `page` 不回收，`total` 恰好降到 `PAGE_SIZE` 时分页控件按旧条件
 * （只看 `total > PAGE_SIZE`）整体消失，界面卡在空页。
 * 这里用**真实 client.js 源码**在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/
 * 服务、不碰真实记忆根），断言真实行为：
 *   ① page=1（第二页）删除唯一一条后 total 由 PAGE_SIZE+1 降到 PAGE_SIZE：
 *      自动回到 page=0、重新请求 offset=0、展示第一页，不卡空页；
 *   ② total > PAGE_SIZE 时正常翻页 / 上一页 / 下一页 / 回到最新不回归；
 *   ③ total === PAGE_SIZE 且 page=0 时控件隐藏（现行行为）；page > 0 时控件必须可用
 *      （即使 total <= PAGE_SIZE，也能点「上一页 / 回到最新」）；
 *   ④ 越界跨多页时钳到**非零最后一页**（page=3,total 91→90 应回 page=2，不是 0）；
 *   ⑤ 越界 page 不会无限重载：每轮钳制只触发一次重载，total 不变时收敛。
 *
 * 变异自证：系统临时目录源码副本，分别恢复旧控件条件、去掉钳制、lastPage 少 -1、
 * 钳到固定 0、钳制条件多 +1（off-by-one）；每个变异至少红 1 条；
 * finally 清理副本，不留 `.mutbak`。另有生产 client.js 哈希前后一致断言。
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

// 按实际源码取 PAGE_SIZE / MAX_VIEWABLE，不写死 30 / 100
const PAGE_SIZE = Number((REAL_SRC.match(/^\s*const PAGE_SIZE = (\d+)\s*$/m) || [])[1])
const MAX_VIEWABLE = Number((REAL_SRC.match(/^\s*const MAX_VIEWABLE = (\d+)\s*$/m) || [])[1])
if (!Number.isInteger(PAGE_SIZE) || PAGE_SIZE < 2) {
  console.error('无法从 client.js 读取合法 PAGE_SIZE')
  process.exit(1)
}
if (!Number.isInteger(MAX_VIEWABLE) || MAX_VIEWABLE <= 0) {
  console.error('无法从 client.js 读取合法 MAX_VIEWABLE')
  process.exit(1)
}

const T_EQ = PAGE_SIZE // total 恰好等于 PAGE_SIZE
const T_ONE_MORE = PAGE_SIZE + 1 // total 比 PAGE_SIZE 多 1（第二页只有 1 条）
const T_65 = PAGE_SIZE * 2 + 5
const T_91 = PAGE_SIZE * 3 + 1 // 第 4 页只有 1 条
const T_90 = PAGE_SIZE * 3 // 删掉那条后最后一页变成第 3 页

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

function buttonOpt(rt, label) {
  return collect(rt.getTree()).find((e) => e.type === 'button' && textOf(e) === label)
}

function findButton(rt, label) {
  const btn = buttonOpt(rt, label)
  if (!btn) throw new Error(`找不到按钮：${label}`)
  return btn
}

function clickButton(rt, label) {
  findButton(rt, label).props.onClick()
  rt.flush()
}

function clickRowButton(rowRt, label) {
  const btn = collect(rowRt.getTree()).find(
    (e) => e.type === 'button' && textOf(e) === label,
  )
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
 * VM 装载真实 client.js，假 React hooks + 假 fetch。/entries 请求进入 deferred 队列，
 * 由用例决定响应顺序；POST 直接返回成功。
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
    versions: { plugin: '0.0.0-c02-test' },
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
      const params = new URL(u, 'http://c02.test').searchParams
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
  const logReqs = (env) =>
    env.requests.entries.filter((r) => r.params.get('table') === 'logs')
  const lastLogReq = (env) => {
    const arr = logReqs(env)
    return arr[arr.length - 1]
  }
  const settle = async (rt) => {
    for (let i = 0; i < 5; i++) {
      await tick()
      rt.flush()
    }
  }
  const boot = async () => {
    const env = createHarness(src)
    const rt = env.makeRuntime(() => env.MemoryPanel({}))
    rt.flush()
    await settle(rt)
    // 让初始 rules 请求正常落地，后续用例只关心 logs 请求
    env.requests.entries[0].resolve(mkRules([], { total: 0 }))
    await settle(rt)
    return { env, rt }
  }
  // 用真实 EntryRow 完成两步删除（软删除），成功后会触发面板 onChanged → load(page)
  const deleteRow = async (env, rt, row) => {
    const rowRt = env.makeRuntime(() => row.type(row.props))
    rowRt.flush()
    clickRowButton(rowRt, '删除')
    clickRowButton(rowRt, '确认删除？')
    for (let i = 0; i < 6; i++) {
      await tick()
      rowRt.flush()
      rt.flush()
    }
  }
  const resolveOffset = async (req, total) => {
    const off = Number(req.params.get('offset')) || 0
    req.resolve(mkLogs(logsRange(off + 1, Math.min(off + PAGE_SIZE, total)), { total }))
  }

  try {
    // ============================================================
    // A. page=1 删除到 total === PAGE_SIZE：自动回收 page=0 并重载
    // ============================================================
    {
      const { env, rt } = await boot()
      clickButton(rt, '记忆流水')
      const req0 = lastLogReq(env)
      check(
        'A logs 首页请求 limit=PAGE_SIZE / offset=0 / cap=MAX_VIEWABLE',
        req0.params.get('limit') === String(PAGE_SIZE) &&
          req0.params.get('offset') === '0' &&
          req0.params.get('cap') === String(MAX_VIEWABLE),
        req0.url,
      )
      req0.resolve(mkLogs(logsRange(1, PAGE_SIZE), { total: T_ONE_MORE }))
      await settle(rt)
      check(
        'A 初始第 1 页展示',
        entryRows(rt).length === PAGE_SIZE &&
          textOf(rt.getTree()).includes(`第 1 / ${Math.ceil(T_ONE_MORE / PAGE_SIZE)} 页`),
      )

      clickButton(rt, '下一页 ›')
      const req1 = lastLogReq(env)
      check(
        'A 第 2 页请求 offset=PAGE_SIZE',
        req1.params.get('offset') === String(PAGE_SIZE),
        req1.url,
      )
      req1.resolve(mkLogs(logsRange(PAGE_SIZE + 1, T_ONE_MORE), { total: T_ONE_MORE }))
      await settle(rt)
      const page1Rows = entryRows(rt)
      check(
        'A 第 2 页展示唯一一条（id=PAGE_SIZE+1）',
        page1Rows.length === 1 && page1Rows[0].props.item.id === T_ONE_MORE,
      )

      // 删除这条 → EntryRow 成功回调触发 onChanged → 面板以 page=1 重载
      const beforeDeleteCount = logReqs(env).length
      await deleteRow(env, rt, page1Rows[0])
      const afterDeleteNew = logReqs(env).slice(beforeDeleteCount)
      check(
        'A 删除后恰好发出一次 page=1 重载（offset=PAGE_SIZE）',
        afterDeleteNew.length === 1 &&
          afterDeleteNew[0].params.get('offset') === String(PAGE_SIZE),
        afterDeleteNew.map((r) => r.url).join(' | ') || '无新请求',
      )
      const reload = afterDeleteNew[0]
      if (!reload) throw new Error('A 未观察到删除后的 page=1 重载请求')
      // 服务端此时 total 恰好降到 PAGE_SIZE，page=1 已越界，返回空页
      reload.resolve(mkLogs([], { total: T_EQ }))
      await tick()
      rt.renderOnly() // 挂起 effect：先看越界页在 clamp 前这一帧的控件

      const prevEdge = buttonOpt(rt, '‹ 上一页')
      const nextEdge = buttonOpt(rt, '下一页 ›')
      const latestEdge = buttonOpt(rt, '回到最新')
      check(
        'A page>0 且 total===PAGE_SIZE 时分页控件仍出现（不是只看 total>PAGE_SIZE）',
        !!prevEdge && !!nextEdge && !!latestEdge,
      )
      check(
        'A 越界页「上一页」可用',
        !!prevEdge && prevEdge.props.disabled === false,
      )
      check(
        'A 越界页「回到最新」可用',
        !!latestEdge && latestEdge.props.disabled === false,
      )
      check(
        'A 越界页「下一页」禁用（已是最后一页）',
        !!nextEdge && nextEdge.props.disabled === true,
      )

      const beforeClampCount = logReqs(env).length
      rt.flush() // 运行钳制 effect → setPage(0) → 触发重载
      const clampNew = logReqs(env).slice(beforeClampCount)
      check(
        'E 越界钳制只触发一次重载（total 不变时不重复触发）',
        clampNew.length === 1,
        clampNew.map((r) => r.url).join(' | ') || '无新请求',
      )
      const clampReq = clampNew[0]
      check(
        'A 自动重新请求 offset=0（回到第一页）',
        !!clampReq && clampReq.params.get('offset') === '0',
        clampReq ? clampReq.url : '无新请求',
      )
      if (clampReq) {
        await resolveOffset(clampReq, T_EQ)
        await settle(rt)
      }

      const finalText = textOf(rt.getTree())
      const finalRows = entryRows(rt)
      check(
        'A 最终展示第一页 PAGE_SIZE 行（id=1 开头）',
        finalRows.length === PAGE_SIZE &&
          finalRows[0].props.item.id === 1 &&
          finalRows[finalRows.length - 1].props.item.id === T_EQ,
      )
      check(
        'A 最终页码文案 1 / 1 且总数=total',
        finalText.includes(`第 1 / 1 页`) && finalText.includes(`共 ${T_EQ} 条可翻`),
        finalText,
      )
      check('A 不卡在空页（没有「没有匹配的条目」）', !finalText.includes('没有匹配的条目'))
      check(
        'A 回到 page=0 后 total===PAGE_SIZE 时控件隐藏（现行行为）',
        !buttonOpt(rt, '‹ 上一页') &&
          !buttonOpt(rt, '下一页 ›') &&
          !buttonOpt(rt, '回到最新'),
      )
      const convergedCount = logReqs(env).length
      await settle(rt)
      await settle(rt)
      check(
        'E 收敛：total 不变后不再追加 logs 请求',
        logReqs(env).length === convergedCount,
        `${convergedCount} → ${logReqs(env).length}`,
      )
    }

    // ============================================================
    // B. total > PAGE_SIZE：正常翻页 / 上一页 / 下一页 / 回到最新
    // ============================================================
    {
      const { env, rt } = await boot()
      clickButton(rt, '记忆流水')
      const pages = Math.ceil(T_65 / PAGE_SIZE)
      const req0 = lastLogReq(env)
      req0.resolve(mkLogs(logsRange(1, PAGE_SIZE), { total: T_65 }))
      await settle(rt)
      let text = textOf(rt.getTree())
      let prev = buttonOpt(rt, '‹ 上一页')
      let next = buttonOpt(rt, '下一页 ›')
      check(
        `B 第 1 页文案 1 / ${pages}、上一页禁用、下一页可用、无回到最新`,
        text.includes(`第 1 / ${pages} 页`) &&
          !!prev &&
          prev.props.disabled === true &&
          !!next &&
          next.props.disabled === false &&
          !buttonOpt(rt, '回到最新'),
        text,
      )

      clickButton(rt, '下一页 ›')
      let req = lastLogReq(env)
      check('B 下一页请求 offset=PAGE_SIZE', req.params.get('offset') === String(PAGE_SIZE))
      req.resolve(mkLogs(logsRange(PAGE_SIZE + 1, PAGE_SIZE * 2), { total: T_65 }))
      await settle(rt)
      text = textOf(rt.getTree())
      prev = buttonOpt(rt, '‹ 上一页')
      next = buttonOpt(rt, '下一页 ›')
      check(
        'B 第 2 页文案/按钮正常（上一页、下一页、回到最新都可用）',
        text.includes(`第 2 / ${pages} 页`) &&
          !!prev &&
          prev.props.disabled === false &&
          !!next &&
          next.props.disabled === false &&
          !!buttonOpt(rt, '回到最新'),
        text,
      )

      clickButton(rt, '下一页 ›')
      req = lastLogReq(env)
      check('B 第 3 页请求 offset=2*PAGE_SIZE', req.params.get('offset') === String(PAGE_SIZE * 2))
      req.resolve(mkLogs(logsRange(PAGE_SIZE * 2 + 1, T_65), { total: T_65 }))
      await settle(rt)
      text = textOf(rt.getTree())
      next = buttonOpt(rt, '下一页 ›')
      check(
        `B 最后一页（第 ${pages} / ${pages} 页）下一页禁用`,
        text.includes(`第 ${pages} / ${pages} 页`) &&
          !!next &&
          next.props.disabled === true &&
          entryRows(rt).length === T_65 - PAGE_SIZE * 2,
        text,
      )

      clickButton(rt, '‹ 上一页')
      req = lastLogReq(env)
      check('B 上一页请求 offset=PAGE_SIZE', req.params.get('offset') === String(PAGE_SIZE))
      req.resolve(mkLogs(logsRange(PAGE_SIZE + 1, PAGE_SIZE * 2), { total: T_65 }))
      await settle(rt)
      check('B 上一页回到第 2 页', textOf(rt.getTree()).includes(`第 2 / ${pages} 页`))

      clickButton(rt, '回到最新')
      req = lastLogReq(env)
      check('B 回到最新请求 offset=0', req.params.get('offset') === '0')
      req.resolve(mkLogs(logsRange(1, PAGE_SIZE), { total: T_65 }))
      await settle(rt)
      check(
        'B 回到最新回第 1 页且不误触发钳制',
        textOf(rt.getTree()).includes(`第 1 / ${pages} 页`) &&
          entryRows(rt)[0].props.item.id === 1,
      )
      check(
        'B 正常翻页请求序列无多余重载',
        logReqs(env)
          .map((r) => r.params.get('offset'))
          .join(',') === ['0', PAGE_SIZE, PAGE_SIZE * 2, PAGE_SIZE, 0].join(','),
        logReqs(env)
          .map((r) => r.params.get('offset'))
          .join(','),
      )
    }

    // ============================================================
    // C. total === PAGE_SIZE 且 page=0：控件隐藏（现行行为可测）
    // ============================================================
    {
      const { env, rt } = await boot()
      clickButton(rt, '记忆流水')
      const req = lastLogReq(env)
      req.resolve(mkLogs(logsRange(1, T_EQ), { total: T_EQ }))
      await settle(rt)
      const text = textOf(rt.getTree())
      check(
        'C total===PAGE_SIZE、page=0 时控件隐藏且页码 1 / 1',
        text.includes('第 1 / 1 页') &&
          !buttonOpt(rt, '‹ 上一页') &&
          !buttonOpt(rt, '下一页 ›') &&
          !buttonOpt(rt, '回到最新'),
        text,
      )
      check(
        'C 仍正常展示第一页全部 PAGE_SIZE 行',
        entryRows(rt).length === PAGE_SIZE && entryRows(rt)[0].props.item.id === 1,
      )
    }

    // ============================================================
    // D. 越界跨多页：删到 total=90 时从 page=3 钳到非零最后一页 page=2
    // ============================================================
    {
      const { env, rt } = await boot()
      clickButton(rt, '记忆流水')
      const req0 = lastLogReq(env)
      req0.resolve(mkLogs(logsRange(1, PAGE_SIZE), { total: T_91 }))
      await settle(rt)
      for (let p = 1; p <= 3; p++) {
        clickButton(rt, '下一页 ›')
        const req = lastLogReq(env)
        check(
          `D 第 ${p + 1} 页请求 offset=${p * PAGE_SIZE}`,
          req.params.get('offset') === String(p * PAGE_SIZE),
          req.url,
        )
        if (p < 3) {
          req.resolve(
            mkLogs(logsRange(p * PAGE_SIZE + 1, (p + 1) * PAGE_SIZE), { total: T_91 }),
          )
        } else {
          req.resolve(mkLogs(logsRange(T_91, T_91), { total: T_91 }))
        }
        await settle(rt)
      }
      const page3Rows = entryRows(rt)
      check(
        'D 最后一页只展示唯一一条 id=T_91',
        page3Rows.length === 1 &&
          page3Rows[0].props.item.id === T_91 &&
          textOf(rt.getTree()).includes(`第 4 / 4 页`),
      )
      const beforeDeleteCount = logReqs(env).length
      await deleteRow(env, rt, page3Rows[0])
      const afterDeleteNew = logReqs(env).slice(beforeDeleteCount)
      check(
        'D 删除最后一页条目的重载仍是 old page=3（offset=3*PAGE_SIZE）',
        afterDeleteNew.length === 1 &&
          afterDeleteNew[0].params.get('offset') === String(PAGE_SIZE * 3),
        afterDeleteNew.map((r) => r.url).join(' | ') || '无新请求',
      )
      const reload = afterDeleteNew[0]
      if (!reload) throw new Error('D 未观察到删除后的 page=3 重载请求')
      reload.resolve(mkLogs([], { total: T_90 }))
      await tick()
      rt.renderOnly()
      const prevEdge = buttonOpt(rt, '‹ 上一页')
      check(
        'D 越界页（page=3,total=90）分页控件仍可用',
        !!prevEdge && prevEdge.props.disabled === false,
      )
      const beforeClampCount = logReqs(env).length
      rt.flush()
      const clampNew = logReqs(env).slice(beforeClampCount)
      const clampReq = clampNew[0]
      check(
        'D 越界钳制只触发一次重载并钳到非零最后一页（offset=2*PAGE_SIZE）',
        clampNew.length === 1 &&
          !!clampReq &&
          clampReq.params.get('offset') === String(PAGE_SIZE * 2),
        clampNew.map((r) => r.url).join(' | ') || '无新请求',
      )
      if (clampReq) {
        await resolveOffset(clampReq, T_90)
        await settle(rt)
      }
      const finalText = textOf(rt.getTree())
      const finalRows = entryRows(rt)
      const finalPages = Math.ceil(T_90 / PAGE_SIZE)
      check(
        `D 最终回到第 ${finalPages} / ${finalPages} 页并展示该页 61..90`,
        finalText.includes(`第 ${finalPages} / ${finalPages} 页`) &&
          finalRows.length === PAGE_SIZE &&
          finalRows[0].props.item.id === PAGE_SIZE * 2 + 1 &&
          finalRows[finalRows.length - 1].props.item.id === T_90,
        finalText,
      )
      check(
        'D 回到合法页后控件仍可用（上一页可用、下一页禁用、有回到最新）',
        !!buttonOpt(rt, '‹ 上一页') &&
          buttonOpt(rt, '‹ 上一页').props.disabled === false &&
          !!buttonOpt(rt, '下一页 ›') &&
          buttonOpt(rt, '下一页 ›').props.disabled === true &&
          !!buttonOpt(rt, '回到最新'),
      )
      const convergedCount = logReqs(env).length
      await settle(rt)
      await settle(rt)
      check(
        'E 收敛（多页钳制）：total 不变后不再追加 logs 请求',
        logReqs(env).length === convergedCount,
        `${convergedCount} → ${logReqs(env).length}`,
      )
    }
  } catch (error) {
    results.push({ name: '（套件中断）', ok: false, detail: String(error?.message ?? error) })
  }

  return results
}

// ============================================================
// 正式运行：基线
// ============================================================
console.log('=== C02 MemoryPanel 越界页码回收：行为回归 ===')
console.log(`（源码 PAGE_SIZE=${PAGE_SIZE} / MAX_VIEWABLE=${MAX_VIEWABLE}）`)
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
const OLD_CONDITION = 'tab === \'log\' && (total > PAGE_SIZE || page > 0)'
const CLAMP_IF = 'if (page > lastPage) setPage(lastPage)'
const LAST_PAGE_LINE = 'const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1)'

const MUTATIONS = [
  {
    name: 'M1 恢复旧控件条件（只看 total > PAGE_SIZE）',
    mutate(src) {
      if (!src.includes(OLD_CONDITION)) throw new Error('M1 锚点不存在')
      return src.replace(OLD_CONDITION, "tab === 'log' && total > PAGE_SIZE")
    },
  },
  {
    name: 'M2 去掉页码钳制（page 越界不再回收）',
    mutate(src) {
      if (!src.includes(CLAMP_IF)) throw new Error('M2 锚点不存在')
      return src.replace(CLAMP_IF, 'if (false) setPage(lastPage)')
    },
  },
  {
    name: 'M3 lastPage 公式少 -1（total 恰为 PAGE_SIZE 时不钳制）',
    mutate(src) {
      if (!src.includes(LAST_PAGE_LINE)) throw new Error('M3 锚点不存在')
      return src.replace(
        LAST_PAGE_LINE,
        'const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE))',
      )
    },
  },
  {
    name: 'M4 一律钳到固定第 0 页（多页时丢最后一页）',
    mutate(src) {
      if (!src.includes(CLAMP_IF)) throw new Error('M4 锚点不存在')
      return src.replace(CLAMP_IF, 'if (page > lastPage) setPage(0)')
    },
  },
  {
    name: 'M5 钳制条件 off-by-one（page > lastPage + 1）',
    mutate(src) {
      if (!src.includes(CLAMP_IF)) throw new Error('M5 锚点不存在')
      return src.replace(CLAMP_IF, 'if (page > lastPage + 1) setPage(lastPage)')
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c02-page-clamp-'))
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
