/**
 * 回归：C07 记忆根目录占位符不得硬编码旧目录名（2026-12-28 新增）。
 *
 * 旧实现设置页输入框 `placeholder: 'D:\\FatFishDream-memory'` 写死旧目录名，
 * 与当前默认目录名不一致，`overview().dirName`（`/state` 的 `dirName`）没被使用。
 * 现在占位符只由 `/state` 派生（R14-C07 去掉写死盘符 `D:\`）：
 *   - `dirName` 与非系统盘候选 `drives` 都存在：`例如：<drives[0].root><dirName>`；
 *   - `/state` 未就绪 / `dirName` 缺失或空白 / 无候选盘（`drives` 为空，
 *     例如只有系统盘 `onSystemDrive:true`）：通用提示 `请输入记忆根目录的绝对路径`，
 *     不写死盘符、不退回旧名或客户端写死的新名字。
 *
 * 用**真实 client.js 源码**在 VM 里加载（假 React hooks + 假 fetch，不启浏览器/服务、
 * 不碰真实记忆根），行为断言：
 *   ① 默认规则页不渲染根目录输入框，切到「存储设置」才渲染；
 *   ② `/state` 返回 `dirName='custom-dir', drives=[{root:'E:\\'}]` → 占位符为 `例如：E:\custom-dir`，
 *      不含旧名 `FatFishDream-memory` / 硬编码默认名 `dsh-fatfishdream-memory`；
 *   ③ `rootDraft` 回填 `/state` 的 `root`，用户输入后再次刷新 `/state`
 *      不覆盖现有草稿，且 `dirName` 变化时占位符同步更新；
 *   ④ `/state` 未就绪（pending）→ 占位符为通用文案；
 *   ⑤ `/state` 缺 `dirName` / `dirName` 为空白 → 占位符为通用文案，不回落硬编码名；
 *   ⑥ 源码不含写死盘符 `D:\\`（也不含旧/新硬编码目录名），且 placeholder 由
 *      `rootPlaceholder(info)` 接线。
 *
 * 变异自证：系统临时目录源码副本，分别恢复硬编码旧占位符、忽略 info.dirName、
 * dirName 缺失时退回硬编码新目录名、不渲染 placeholder；每个变异至少红 1 条；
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

const API_STATE = '/api/dsh-memory/state'
const OLD_LITERAL = 'D:\\\\FatFishDream-memory'
const HARDCODED_NEW_LITERAL = 'D:\\\\dsh-fatfishdream-memory'
const HARDCODED_DRIVE_LITERAL = 'D:\\\\'
const FALLBACK_PLACEHOLDER = '请输入记忆根目录的绝对路径'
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

function rootInput(rt) {
  return collect(rt.getTree()).find(
    (e) =>
      e.type === 'input' &&
      e.props &&
      e.props.spellCheck === false &&
      typeof e.props.placeholder === 'string' &&
      (e.props.placeholder === FALLBACK_PLACEHOLDER ||
        e.props.placeholder.startsWith('例如：')),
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
    versions: { plugin: '0.0.0-c07-test' },
    db: { ok: true, path: '<test>', total: 0 },
    health: { checked: false, ok: false, total: 0, failed: [] },
    projects: [],
    root: '',
    heartbeat: '',
    drives: [{ letter: 'E', root: 'E:\\', free: 100000 }],
    onSystemDrive: false,
    ...overrides,
  }
}

/**
 * 在 VM 里装载真实 client.js；/state 请求进入 pending 队列由用例决定何时 resolve。
 * /entries 立即返回一条当前表的条目，供 EntryRow.onChanged 触发刷新。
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
    if (u === '/api/dsh-memory/scope/list') return mkJsonResp({ ok: true, scopes: [] })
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
    if (u.startsWith('/api/dsh-memory/entries?')) {
      const params = new URL(u, 'http://c07.test').searchParams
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

  // ⑥ 源码级断言
  check(
    '⑥ client.js 不再包含硬编码 D:\\\\FatFishDream-memory 字面量',
    !src.includes(OLD_LITERAL),
  )
  check(
    '⑥ client.js 不写死 D:\\\\dsh-fatfishdream-memory 目录名',
    !src.includes(HARDCODED_NEW_LITERAL),
  )
  check(
    '⑥ R14-C07 client.js 不写死盘符 D:\\\\',
    !src.includes(HARDCODED_DRIVE_LITERAL),
    src.includes(HARDCODED_DRIVE_LITERAL) ? '仍含写死盘符' : '',
  )
  check(
    '⑥ placeholder 由 rootPlaceholder(info) 接线',
    src.includes('placeholder: rootPlaceholder(info),'),
  )

  // ① / ② dirName 存在：设置页才渲染输入框 + 占位符含 custom-dir
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(mkState({ dirName: 'custom-dir', root: 'D:\\existing-root' })),
    )
    await settle(rt)
    check('① 默认规则页不渲染记忆根目录输入框', !rootInput(rt))
    clickButton(rt, '存储设置')
    const inp = rootInput(rt)
    check('① 切到存储设置后才渲染根目录输入框', !!inp)
    check(
      '② placeholder 含 /state 的 dirName',
      !!inp && inp.props.placeholder.includes('custom-dir'),
    )
    check(
      '② placeholder 使用 /state.drives 的动态盘符：例如：E:\\custom-dir（不写死 D:）',
      !!inp && inp.props.placeholder === '例如：E:\\custom-dir',
      inp ? `实际=${inp.props.placeholder}` : '无输入框',
    )
    check(
      '② placeholder 不含旧目录名 FatFishDream-memory',
      !!inp && !inp.props.placeholder.includes('FatFishDream-memory'),
    )
    check(
      '② placeholder 不含硬编码默认目录名 dsh-fatfishdream-memory',
      !!inp && !inp.props.placeholder.includes('dsh-fatfishdream-memory'),
    )
    check(
      '② R14-C07 placeholder 不含写死盘符 D:\\',
      !!inp && !inp.props.placeholder.includes('D:\\'),
      inp ? `实际=${inp.props.placeholder}` : '无输入框',
    )
    check(
      '② rootDraft 由 /state 的 root 回填',
      !!inp && inp.props.value === 'D:\\existing-root',
      inp ? `实际=${String(inp.props.value)}` : '无输入框',
    )
  }

  // ③ 用户已输入 rootDraft 后刷新 /state 不覆盖；dirName 变化时占位符同步更新
  {
    const { env, rt } = await boot()
    resolveState(
      env,
      mkJsonResp(mkState({ dirName: 'custom-dir', root: 'D:\\existing-root' })),
    )
    await settle(rt)
    clickButton(rt, '存储设置')
    const inp = rootInput(rt)
    if (!inp) {
      check('③ 前置：找到根目录输入框', false, '输入框缺失（检查 placeholder 渲染）')
      check('③ 刷新 /state 后 rootDraft 现有值不被覆盖', false, '无输入框')
      check('③ dirName 变化后 placeholder 同步更新为 renamed-dir', false, '无输入框')
    } else {
      inp.props.onChange({ target: { value: 'D:\\typed-by-user' } })
      rt.flush()
      await settle(rt)
      clickButton(rt, '规则与偏好')
      const rows = entryRows(rt)
      if (rows.length === 0) {
        check('③ 前置：找到 EntryRow 刷新入口', false, '没有 EntryRow')
        check('③ 刷新 /state 后 rootDraft 现有值不被覆盖', false, '无可用的 /state 刷新入口')
        check('③ dirName 变化后 placeholder 同步更新为 renamed-dir', false, '无可用的 /state 刷新入口')
      } else {
        rows[0].props.onChanged()
        rt.flush()
        await settle(rt)
        const refreshed = env.pendingState.length > 0
        check('③ EntryRow 刷新确实重新请求了 /state', refreshed)
        resolveState(
          env,
          mkJsonResp(
            mkState({
              dirName: 'renamed-dir',
              root: 'D:\\server-new-root',
              drives: [{ letter: 'F', root: 'F:\\', free: 200000 }],
            }),
          ),
        )
        await settle(rt)
        clickButton(rt, '存储设置')
        const inp2 = rootInput(rt)
        check(
          '③ 刷新 /state 后 rootDraft 现有值不被覆盖',
          !!inp2 && inp2.props.value === 'D:\\typed-by-user',
          inp2 ? `实际=${String(inp2.props.value)}` : '无输入框',
        )
        check(
          '③ dirName 与 drives 变化后 placeholder 同步更新为例如：F:\\renamed-dir',
          !!inp2 && inp2.props.placeholder === '例如：F:\\renamed-dir',
          inp2 ? `实际=${inp2.props.placeholder}` : '无输入框',
        )
      }
    }
  }

  // ④ /state 未就绪（请求 pending）→ 通用占位符
  {
    const { rt } = await boot()
    clickButton(rt, '存储设置')
    const inp = rootInput(rt)
    check('④ /state 未就绪仍渲染根目录输入框', !!inp)
    check(
      '④ /state 未就绪 placeholder 为通用文案',
      !!inp && inp.props.placeholder === FALLBACK_PLACEHOLDER,
      inp ? `实际=${inp.props.placeholder}` : '无输入框',
    )
    check(
      '④ /state 未就绪 placeholder 不含旧/新硬编码目录名',
      !!inp &&
        !inp.props.placeholder.includes('FatFishDream-memory') &&
        !inp.props.placeholder.includes('dsh-fatfishdream-memory'),
    )
  }

  // ⑤ /state 成功但无 dirName → 通用占位符，不退回硬编码名
  {
    const { env, rt } = await boot()
    resolveState(env, mkJsonResp(mkState({ root: 'D:\\no-dir-root' })))
    await settle(rt)
    clickButton(rt, '存储设置')
    const inp = rootInput(rt)
    check(
      '⑤ 无 dirName 时 placeholder 为通用文案',
      !!inp && inp.props.placeholder === FALLBACK_PLACEHOLDER,
      inp ? `实际=${inp.props.placeholder}` : '无输入框',
    )
    check(
      '⑤ 无 dirName 时 placeholder 不退回旧/新硬编码目录名',
      !!inp &&
        !inp.props.placeholder.includes('FatFishDream-memory') &&
        !inp.props.placeholder.includes('dsh-fatfishdream-memory'),
    )
  }

  // ⑤-b dirName 为空白 → 同样通用占位符
  {
    const { env, rt } = await boot()
    resolveState(env, mkJsonResp(mkState({ dirName: '   ', root: 'D:\\blank-dir' })))
    await settle(rt)
    clickButton(rt, '存储设置')
    const inp = rootInput(rt)
    check(
      '⑤-b dirName 为空白时 placeholder 也退回通用文案',
      !!inp && inp.props.placeholder === FALLBACK_PLACEHOLDER,
      inp ? `实际=${inp.props.placeholder}` : '无输入框',
    )
  }

  // ⑦ R14-C07：只有系统盘 / 无候选盘 → 通用文案，不写死任何盘符
  for (const [label, overrides] of [
    ['drives 为空且 onSystemDrive=true', { drives: [], onSystemDrive: true }],
    ['drives 字段缺失', { deleteDrives: true }],
    ['drives 无合法盘符', { drives: [{ letter: '?', root: 'invalid' }] }],
  ]) {
    const patch = { dirName: 'custom-dir', ...overrides }
    const deleteDrives = patch.deleteDrives === true
    delete patch.deleteDrives
    const payload = mkState(patch)
    if (deleteDrives) delete payload.drives
    const { env, rt } = await boot()
    resolveState(env, mkJsonResp(payload))
    await settle(rt)
    clickButton(rt, '存储设置')
    const inp = rootInput(rt)
    check(
      `⑦ ${label} 时 placeholder 退回通用文案且不含盘符`,
      !!inp && inp.props.placeholder === FALLBACK_PLACEHOLDER,
      inp ? `实际=${inp.props.placeholder}` : '无输入框',
    )
  }

  return results
}

console.log('=== C07 记忆根目录占位符动态 dirName：行为回归 ===')
const baseResults = await runSuite(REAL_SRC)
for (const r of baseResults) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? '  ← ' + r.detail : ''}`)
}
const baseFail = baseResults.filter((r) => !r.ok).length
const basePass = baseResults.length - baseFail
console.log(`\n基线：${basePass} 通过 / ${baseFail} 失败`)

const MUTATIONS = [
  {
    name: 'M1 恢复硬编码占位符 D:\\FatFishDream-memory',
    mutate(src) {
      const from = 'placeholder: rootPlaceholder(info),'
      if (!src.includes(from)) throw new Error('M1 锚点不存在')
      return src.replace(from, "placeholder: 'D:\\\\FatFishDream-memory',")
    },
  },
  {
    name: 'M2 写死盘符 D: 而非 /state.drives',
    mutate(src) {
      const from = 'return `例如：${drive}${name}`'
      if (!src.includes(from)) throw new Error('M2 锚点不存在')
      return src.replace(from, 'return `例如：D:\\\\${name}`')
    },
  },
  {
    name: 'M3 dirName 缺失时退回硬编码默认目录名',
    mutate(src) {
      const from = "if (!name || !drive) return '请输入记忆根目录的绝对路径'"
      if (!src.includes(from)) throw new Error('M3 锚点不存在')
      return src.replace(
        from,
        "if (!name) return '例如：D:\\\\dsh-fatfishdream-memory'",
      )
    },
  },
  {
    name: 'M4 不渲染 placeholder',
    mutate(src) {
      const from = 'placeholder: rootPlaceholder(info),'
      if (!src.includes(from)) throw new Error('M4 锚点不存在')
      return src.replace(from, 'placeholder: undefined,')
    },
  },
]

console.log('\n=== 变异自证（系统临时目录副本，每个变异须红 ≥1）===')
let mutPass = 0
let mutFail = 0
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c07-dirname-placeholder-'))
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
