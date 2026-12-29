/**
 * C25 回归：`/api/dsh-memory/project/move` 拒绝 UNC/网络共享路径，且 project 必须与
 * `state.projects` 精确匹配（不再先 `slugify` 改写键）。
 *
 * ## 守的是什么
 *
 *   1. UNC（`\\` 与 `//` 开头）必须在任何文件系统 / state 变更前拒绝：
 *      路由返回 400 + `code: UNC_PATH_UNSUPPORTED` + 清晰错误；`moveProject`
 *      自身也用共享的 `isUncPath` / `assertNotUncPath` 拒绝（纵深防御）。
 *      空项目目录 + UNC 目标绝不会 200 污染 `state.json`。
 *   2. `project` 先与 `state.projects` 精确匹配：不存在的键返回 400 +
 *      `code: PROJECT_NOT_REGISTERED`（store 层同样抛「项目未登记」），
 *      不 `slugify` 改写键，不搬错项目、不静默新建幽灵条目；
 *      中文键 / 连字符键 / 超长 hash 键 / 带空格键（与连字符键共存）均可正常搬家。
 *
 * ## 怎么测
 *
 *   - 父进程起子进程跑真实 `apply()` / 真实 `/api/dsh-memory/project/move` 路由与
 *     真实 `createStore`；先设 USERPROFILE/HOME 到系统临时目录，绝不碰真实记忆根或
 *     memory.db。子进程退出后由父进程删临时目录（释放 SQLite 句柄）。
 *   - 变异自证：把修改后的生产源码复制到临时目录，逐项变异 UNC 守卫（路由 / store /
 *     两种前缀）、精确匹配（路由 / store / 退回 slugify），用同一套场景重跑，每个
 *     变异必须至少让 1 条断言变红；绝不改生产源码做变异。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const INDEX = path.join(PKG_DIR, 'index.js')
const WORKER = fileURLToPath(import.meta.url)
const NODE = process.execPath

// ======================================================================
// 父进程：起 worker → 变异自证 → 清理临时目录
// ======================================================================
if (process.env.C25_WORKER !== '1') {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c25-project-move-'))
  const cleanSrc = fs.readFileSync(INDEX, 'utf8')
  const cleanSha = crypto.createHash('sha256').update(cleanSrc).digest('hex')
  let pass = 0
  let fail = 0
  const bad = []
  function check(label, ok, detail = '') {
    if (ok) pass++
    else {
      fail++
      bad.push(`${label}${detail ? ' — ' + detail : ''}`)
      console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
    }
  }

  async function runWorker(entry, workDir, label) {
    const outPath = path.join(TMP, `out-${label}.log`)
    const fd = fs.openSync(outPath, 'w')
    let code = 1
    try {
      const child = spawn(NODE, [WORKER], {
        stdio: ['ignore', fd, fd],
        env: {
          ...process.env,
          C25_WORKER: '1',
          C25_ENTRY: entry,
          C25_TMP: workDir,
        },
      })
      code = await new Promise((resolve) => {
        child.on('error', () => resolve(1))
        child.on('exit', (c) => resolve(c ?? 1))
      })
    } finally {
      fs.closeSync(fd)
    }
    const text = fs.readFileSync(outPath, 'utf8')
    process.stdout.write(text)
    return { code, text }
  }

  console.log('=== C25 干净源码（真实 index.js + 真实路由 / createStore）===')
  const cleanWork = path.join(TMP, 'work-clean')
  fs.mkdirSync(cleanWork, { recursive: true })
  const cleanRun = await runWorker(INDEX, cleanWork, 'clean')
  check('干净源码：全部断言通过（worker exit=0）', cleanRun.code === 0, `exit=${cleanRun.code}`)

  const MUTATIONS = [
    {
      name: 'M1',
      desc: '去掉 /project/move 路由的 UNC 守卫 → 场景 A 变红',
      edits: [
        {
          from:
            "            if (isUncPath(dir.trim())) {\n" +
            "              return json(res, 400, {\n" +
            "                ok: false,\n" +
            "                code: 'UNC_PATH_UNSUPPORTED',\n" +
            "                error: '不支持 UNC / 网络共享路径（\\\\\\\\ 或 // 开头）',\n" +
            '              })\n' +
            '            }\n',
          to: '            // mutation: route UNC guard removed\n',
        },
      ],
    },
    {
      name: 'M2',
      desc: '去掉 moveProject 的共享 UNC 拒绝 → 场景 B 变红',
      edits: [
        { from: '      assertNotUncPath(rawDir)\n', to: '      // mutation: store UNC guard removed\n' },
      ],
    },
    {
      name: 'M3',
      desc: '同时去掉路由与 moveProject 的 UNC 守卫 → 场景 A/B 变红',
      edits: [
        {
          from:
            "            if (isUncPath(dir.trim())) {\n" +
            "              return json(res, 400, {\n" +
            "                ok: false,\n" +
            "                code: 'UNC_PATH_UNSUPPORTED',\n" +
            "                error: '不支持 UNC / 网络共享路径（\\\\\\\\ 或 // 开头）',\n" +
            '              })\n' +
            '            }\n',
          to: '',
        },
        { from: '      assertNotUncPath(rawDir)\n', to: '' },
      ],
    },
    {
      name: 'M4',
      desc: 'isUncPath 漏掉 "//" 前缀 → 场景 A/B 的 // UNC 用例变红',
      edits: [
        {
          from: "  return typeof value === 'string' && (value.startsWith('\\\\\\\\') || value.startsWith('//'))\n",
          to: "  return typeof value === 'string' && value.startsWith('\\\\\\\\')\n",
        },
      ],
    },
    {
      name: 'M5',
      desc: 'isUncPath 漏掉 "\\\\" 前缀 → 场景 A/B 的 \\\\ UNC 用例变红',
      edits: [
        {
          from: "  return typeof value === 'string' && (value.startsWith('\\\\\\\\') || value.startsWith('//'))\n",
          to: "  return typeof value === 'string' && value.startsWith('//')\n",
        },
      ],
    },
    {
      name: 'M6',
      desc: '路由退回 slugify(project) 并放宽精确匹配 → 场景 C/D 变红',
      edits: [
        {
          from:
            '            if (!Object.hasOwn(state?.projects ?? {}, project)) {\n' +
            '              return json(res, 400, {\n' +
            "                ok: false,\n" +
            "                code: 'PROJECT_NOT_REGISTERED',\n" +
            '                error: `项目未登记：${project}`,\n' +
            '              })\n' +
            '            }\n',
          to: '            // mutation: route exact-match removed\n',
        },
        {
          from: '            const result = await store.moveProject(project, dir.trim())\n',
          to: '            const result = await store.moveProject(slugify(project), dir.trim())\n',
        },
      ],
    },
    {
      name: 'M7',
      desc: '去掉路由的精确键预检查（仅依赖 store 层）→ 场景 D 的 code 断言变红',
      edits: [
        {
          from:
            '            if (!Object.hasOwn(state?.projects ?? {}, project)) {\n' +
            '              return json(res, 400, {\n' +
            "                ok: false,\n" +
            "                code: 'PROJECT_NOT_REGISTERED',\n" +
            '                error: `项目未登记：${project}`,\n' +
            '              })\n' +
            '            }\n',
          to: '            // mutation: route exact-match removed\n',
        },
      ],
    },
    {
      name: 'M8',
      desc: '去掉 moveProject 的精确键检查 → 场景 D 的 store 幽灵条目断言变红',
      edits: [
        {
          from: "      if (!Object.hasOwn(state?.projects ?? {}, key)) throw new Error(`项目未登记：${key}`)\n",
          to: '      // mutation: store exact-match removed\n',
        },
      ],
    },
    {
      name: 'M9',
      desc: '把 UNC 守卫挪到 isAbsolute 之后（只错时机）→ 源码顺序断言 S4 变红',
      edits: [
        {
          from:
            '      assertNotUncPath(rawDir)\n' +
            "      if (rawDir === '' || !isAbsolute(rawDir)) throw new Error('需要绝对路径')\n",
          to:
            "      if (rawDir === '' || !isAbsolute(rawDir)) throw new Error('需要绝对路径')\n" +
            '      assertNotUncPath(rawDir)\n',
        },
      ],
    },
  ]

  console.log('\n=== 变异自证（临时副本源码，每个变异至少让 1 条断言变红）===')
  let mutSeq = 0
  for (const mut of MUTATIONS) {
    mutSeq++
    const mutPkg = path.join(TMP, `mut-pkg-${mutSeq}`)
    const mutWork = path.join(TMP, `mut-work-${mutSeq}`)
    fs.mkdirSync(mutPkg, { recursive: true })
    fs.mkdirSync(mutWork, { recursive: true })
    for (const f of fs.readdirSync(PKG_DIR)) {
      if (/\.(mjs|js|json)$/.test(f)) {
        fs.copyFileSync(path.join(PKG_DIR, f), path.join(mutPkg, f))
      }
    }
    const mutIndex = path.join(mutPkg, 'index.js')
    let src = cleanSrc
    let buildOk = true
    for (const edit of mut.edits) {
      const hits = src.split(edit.from).length - 1
      if (hits !== 1) {
        buildOk = false
        check(`${mut.name} 变异锚点唯一`, false, `出现 ${hits} 次：${edit.from.slice(0, 100)}`)
        break
      }
      src = src.replace(edit.from, edit.to)
    }
    if (!buildOk) continue
    fs.writeFileSync(mutIndex, src, 'utf8')
    const run = await runWorker(mutIndex, mutWork, mut.name)
    const reds = run.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('❌'))
    const caught = run.code !== 0 && reds.length > 0
    check(
      `${mut.name} ${mut.desc} → 红 ${reds.length} 条` +
        (reds.length > 0 ? `（例：${reds[0].slice(0, 110)}）` : ' ← 变异存活'),
      caught,
      `exit=${run.code}`,
    )
    if (caught) console.log(`  ✅ ${mut.name} 已杀死：红 ${reds.length} 条`)
    fs.rmSync(mutPkg, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    fs.rmSync(mutWork, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }

  const finalSha = crypto.createHash('sha256').update(fs.readFileSync(INDEX, 'utf8')).digest('hex')
  check('生产 index.js 未被变异改动（sha256 一致）', finalSha === cleanSha)
  fs.rmSync(cleanWork, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })

  console.log(`\n=== C25 汇总：PASS=${pass} FAIL=${fail} ===`)
  if (fail > 0) {
    console.log('失败项：\n' + bad.map((s) => ' - ' + s).join('\n'))
    process.exit(1)
  }
  let cleanupOk = true
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  } catch (e) {
    cleanupOk = false
    console.log(`❌ 临时目录清理失败：${String(e?.message ?? e)}\n   ${TMP}`)
  }
  if (cleanupOk && fs.existsSync(TMP)) {
    cleanupOk = false
    console.log(`❌ 临时目录仍存在：${TMP}`)
  }
  process.exit(cleanupOk ? 0 : 1)
}

// ======================================================================
// Worker：真实路由 + 真实 createStore
// ======================================================================
const TMP = process.env.C25_TMP
const ENTRY = process.env.C25_ENTRY
if (!TMP || !fs.existsSync(TMP) || !ENTRY || !fs.existsSync(ENTRY)) {
  console.error('C25 worker: 缺少 C25_TMP / C25_ENTRY')
  process.exit(1)
}
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })

const mod = await import(pathToFileURL(ENTRY).href)
const SRC = fs.readFileSync(ENTRY, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}
function sha(file) {
  return fs.existsSync(file)
    ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    : null
}
function hashFiles(files) {
  return JSON.stringify(files.map(sha))
}
let seq = 0
function freshDir(tag) {
  seq++
  const d = path.join(TMP, `${tag}-${seq}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}
function seedState(root, projects) {
  fs.writeFileSync(
    path.join(root, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects }, null, 2) + '\n',
    'utf8',
  )
}
function projectEntry(root, key, cwd, extra = {}) {
  return {
    name: key,
    dir: path.join(root, key),
    cwd,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

function makeFakeCtx() {
  const routes = []
  const noop = () => {}
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => {
      try {
        const d = typeof factory === 'function' ? factory() : undefined
        return typeof d === 'function' ? d : noop
      } catch {
        return noop
      }
    },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger, get: ctx.get }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (r) => {
            routes.push(r)
            return noop
          },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      if (names.includes('agents')) injected.agents = { list: () => [] }
      cb(injected)
      return noop
    },
    systemPrompt: { context: () => noop, section: () => noop },
  }
  return { ctx, routes }
}
function makeReq({ method = 'GET', headers = {}, body = undefined } = {}) {
  let buf
  if (body === undefined) buf = Buffer.alloc(0)
  else if (Buffer.isBuffer(body)) buf = body
  else if (typeof body === 'string') buf = Buffer.from(body, 'utf8')
  else buf = Buffer.from(JSON.stringify(body), 'utf8')
  return {
    method,
    url: '/',
    headers: {
      host: '127.0.0.1:7859',
      origin: 'http://127.0.0.1:7859',
      'x-dsh-memory-intent': '1',
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      if (buf.length) yield buf
    },
  }
}
function makeRes() {
  const out = { status: null, payload: null }
  return {
    out,
    res: {
      writeHead(s) { out.status = s },
      end(t) {
        try { out.payload = JSON.parse(t) } catch { out.payload = { raw: String(t) } }
      },
    },
  }
}
async function callRoute(routes, routePath, opts = {}) {
  const route = routes.find((r) => r.path === routePath)
  if (!route) throw new Error('route not captured: ' + routePath)
  const { out, res } = makeRes()
  await route.handler(makeReq(opts), res)
  return out
}
async function waitReady(routes, appliedAt) {
  const until = Date.now() + 15000
  for (;;) {
    const st = await callRoute(routes, '/api/dsh-memory/state', { method: 'GET' })
    const at = Date.parse(st.payload?.health?.checkedAt ?? '')
    if (st.payload?.health?.checked === true && Number.isFinite(at) && at >= appliedAt) return st
    if (Date.now() > until) throw new Error('waitReady timeout')
    await new Promise((r) => setTimeout(r, 50))
  }
}
async function raceCall(routes, routePath, opts, ms = 15000) {
  let timer
  try {
    return await Promise.race([
      callRoute(routes, routePath, opts),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: -1, timeout: true, payload: null }), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
const ROUTE = '/api/dsh-memory/project/move'
const UNC_BACK = '\\\\server\\share\\x'
const UNC_FWD = '//server/share/x'

// ── 场景 A：真实路由拒 UNC，空项目目录 + UNC 不 200 污染 state ──
{
  console.log('=== 场景 A：/project/move 拒 UNC，空项目目录不污染 state ===\n')
  const root = freshDir('a-root')
  const cwd = freshDir('a-cwd')
  seedState(root, { '大白饭': projectEntry(root, '大白饭', cwd) })
  // 空项目目录（故意不放任何文件）
  fs.mkdirSync(path.join(root, '大白饭'), { recursive: true })

  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root })
  await waitReady(f.routes, appliedAt)
  const watched = [
    path.join(root, 'state.json'),
    path.join(root, 'policy.md'),
    path.join(root, 'memory.db'),
    path.join(TMP, 'home', '.dsh', 'memory-root.json'),
  ]
  const beforeHash = hashFiles(watched)
  const beforeState = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  const beforeWorkEntries = fs.readdirSync(TMP).sort().join('|')

  for (const [label, target] of [
    ['A1 \\\\server\\share\\x', UNC_BACK],
    ['A2 //server/share/x', UNC_FWD],
    ['A3 带首尾空格的 UNC', `  ${UNC_BACK}  `],
  ]) {
    const r = await raceCall(f.routes, ROUTE, {
      method: 'POST',
      body: { project: '大白饭', dir: target },
    })
    check(
      `${label} → 400 + ok:false + code UNC_PATH_UNSUPPORTED`,
      r.status === 400 && r.payload?.ok === false &&
        r.payload?.code === 'UNC_PATH_UNSUPPORTED',
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 220)}`,
    )
    check(
      `${label} → 错误文案含「不支持 UNC」`,
      String(r.payload?.error ?? '').includes('不支持 UNC'),
      String(r.payload?.error ?? '').slice(0, 200),
    )
  }
  const afterState = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  check('A4 空项目目录 + UNC 后 state.json 逐字节未变', hashFiles(watched) === beforeHash)
  check('A5 无幽灵条目 / dir 未被写成 UNC',
    JSON.stringify(afterState) === JSON.stringify(beforeState) &&
      !JSON.stringify(afterState).includes('server\\share') &&
      !JSON.stringify(afterState).includes('server/share'),
    JSON.stringify(afterState.projects))
  check('A6 临时目录清单未新增任何目标目录', fs.readdirSync(TMP).sort().join('|') === beforeWorkEntries)
}

// ── 场景 B：moveProject 自身拒 UNC（纵深防御） ──
{
  console.log('\n=== 场景 B：createStore.moveProject 自身拒 UNC ===\n')
  const root = freshDir('b-root')
  const cwd = freshDir('b-cwd')
  seedState(root, { '大白饭': projectEntry(root, '大白饭', cwd) })
  fs.mkdirSync(path.join(root, '大白饭'), { recursive: true })
  fs.writeFileSync(path.join(root, '大白饭', 'payload.txt'), 'b-payload\n', 'utf8')
  const store = mod.createStore({ root })
  const beforeState = fs.readFileSync(path.join(root, 'state.json'), 'utf8')

  for (const [label, target] of [
    ['B1 \\\\server\\share\\x', UNC_BACK],
    ['B2 //server/share/x', UNC_FWD],
  ]) {
    let err = null
    try { await store.moveProject('大白饭', target) } catch (e) { err = e }
    check(`${label} → 抛「不支持 UNC」`,
      err !== null && String(err?.message ?? '').includes('不支持 UNC'),
      `err=${String(err?.message ?? err)}`)
  }
  check('B3 拒绝后 state.json 逐字节未变', fs.readFileSync(path.join(root, 'state.json'), 'utf8') === beforeState)
  check('B4 拒绝后 store.root 未变', store.root === root)
}

// ── 场景 C：正常目录移动 + 精确键（中文 / 连字符 / 空格 / 超长 hash 键） ──
{
  console.log('\n=== 场景 C：合法键精确定位并正常搬家 ===\n')
  const root = freshDir('c-root')
  const LONG_KEY = 'WorkspaceWithVeryLongNameForC25HashKeyCase-SuperLongBasename-abcdef12' // > 60 字符：slugify 会截断
  const cwdZh = freshDir('c-cwd-zh')
  const cwdHy = freshDir('c-cwd-hy')
  const cwdSp = freshDir('c-cwd-sp')
  const cwdLg = freshDir('c-cwd-lg')
  const projects = {
    '大白饭': projectEntry(root, '大白饭', cwdZh, { scope: 'OldZhScope', customTag: 'keep-zh' }),
    'my-project': projectEntry(root, 'my-project', cwdHy),
    'my project': projectEntry(root, 'my project', cwdSp),
    [LONG_KEY]: projectEntry(root, LONG_KEY, cwdLg),
  }
  check('C0 准备：长 hash 键 > 60 字符（slugify 会截断改写）', LONG_KEY.length > 60,
    `len=${LONG_KEY.length}`)
  seedState(root, projects)
  for (const key of Object.keys(projects)) {
    const d = path.join(root, key)
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'payload.txt'), `payload-${key}\n`, 'utf8')
  }
  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root })
  await waitReady(f.routes, appliedAt)
  const initialKeys = Object.keys(projects).sort().join('|')

  const cases = [
    ['C1 中文键 大白饭', '大白饭', 'chinese.txt'],
    ['C2 连字符键 my-project', 'my-project', 'hyphen.txt'],
    ['C3 带空格键 my project（与 my-project 共存，不许搬错）', 'my project', 'space.txt'],
    ['C4 超长 hash 键', LONG_KEY, 'long.txt'],
  ]
  let hyphenDst = null
  for (const [label, key, outName] of cases) {
    const dst = freshDir(`c-dst-${outName.replace('.txt', '')}`)
    if (key === 'my-project') hyphenDst = dst
    const r = await raceCall(f.routes, ROUTE, { method: 'POST', body: { project: key, dir: dst } })
    check(`${label} → 200 + ok:true + key/dir 正确`,
      r.status === 200 && r.payload?.ok === true &&
        r.payload?.key === key && r.payload?.dir === dst,
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 220)}`)
    const st = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
    check(`${label} → state 精确键 dir 更新、键集合无变化`,
      st.projects?.[key]?.dir === dst &&
        Object.keys(st.projects ?? {}).sort().join('|') === initialKeys,
      JSON.stringify(Object.keys(st.projects ?? {})))
    check(`${label} → 内容真实复制到目标`,
      fs.readFileSync(path.join(dst, 'payload.txt'), 'utf8') === `payload-${key}\n`)
  }
  const stEnd = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
  check('C5 中文键的 .scope / .customTag 等原有字段保留',
    stEnd.projects['大白饭']?.scope === 'OldZhScope' &&
      stEnd.projects['大白饭']?.customTag === 'keep-zh',
    JSON.stringify(stEnd.projects['大白饭']))
  check('C6 搬动 my project 未改写 my-project 的 dir（仍指向 C2 目标）',
    hyphenDst !== null && stEnd.projects['my-project']?.dir === hyphenDst,
    JSON.stringify(stEnd.projects['my-project']))
  check('C7 未生成 slugify 幽灵键（my-project- 等）',
    !Object.hasOwn(stEnd.projects, 'my-project ') &&
      Object.keys(stEnd.projects).sort().join('|') === initialKeys)
}

// ── 场景 D：不存在的键 → 400 且无幽灵条目 ──
{
  console.log('\n=== 场景 D：不存在键精确拒绝，不静默建幽灵条目 ===\n')
  const root = freshDir('d-root')
  const cwd = freshDir('d-cwd')
  seedState(root, { '大白饭': projectEntry(root, '大白饭', cwd), 'my-project': projectEntry(root, 'my-project', cwd) })
  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root })
  await waitReady(f.routes, appliedAt)
  const beforeState = fs.readFileSync(path.join(root, 'state.json'), 'utf8')
  const dst = freshDir('d-dst')

  for (const [label, key] of [
    ['D1 完全未登记键', 'not-registered'],
    ['D2 大小写不一致键', 'My-Project'],
    ['D3 空格改写键（slugify 会指向 my-project）', 'my project'],
  ]) {
    const r = await raceCall(f.routes, ROUTE, { method: 'POST', body: { project: key, dir: dst } })
    check(`${label} → 400 + code PROJECT_NOT_REGISTERED`,
      r.status === 400 && r.payload?.ok === false &&
        r.payload?.code === 'PROJECT_NOT_REGISTERED' &&
        String(r.payload?.error ?? '').includes('项目未登记'),
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 220)}`)
  }
  check('D4 路由拒绝后 state.json 逐字节未变',
    fs.readFileSync(path.join(root, 'state.json'), 'utf8') === beforeState)
  check('D5 未创建幽灵目录 <root>/not-registered', !fs.existsSync(path.join(root, 'not-registered')))

  // store 层直接调用也必须拒绝
  const store = mod.createStore({ root })
  let err = null
  try { await store.moveProject('not-registered', dst) } catch (e) { err = e }
  check('D6 moveProject 直接调不存在键 → 抛「项目未登记」',
    err !== null && String(err?.message ?? '').includes('项目未登记'),
    `err=${String(err?.message ?? err)}`)
  check('D7 store 拒绝后 state.json 逐字节未变且无幽灵条目',
    fs.readFileSync(path.join(root, 'state.json'), 'utf8') === beforeState &&
      !fs.existsSync(path.join(root, 'not-registered')) &&
      fs.readdirSync(dst).length === 0)
}

// ── 源码结构断言（顺序 / 接线 / 无 slugify 改写键） ──
{
  console.log('\n=== 源码结构断言 ===\n')
  const codeOnly = SRC.split('\n')
    .filter((l) => {
      const t = l.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
  const routeAt = codeOnly.indexOf("path: '/api/dsh-memory/project/move'")
  const routeSlice = routeAt >= 0 ? codeOnly.slice(routeAt, routeAt + 3500) : ''
  const moveAt = codeOnly.indexOf('async function moveProject(')
  const moveSlice = moveAt >= 0 ? codeOnly.slice(moveAt, codeOnly.indexOf('\n  }\n', moveAt)) : ''
  const uncAt = codeOnly.indexOf('function isUncPath(')

  check('S1 共享 UNC 判据/拒绝函数存在', uncAt > 0 && /function assertNotUncPath\(/.test(codeOnly))
  const assertUncAt = moveSlice.indexOf('assertNotUncPath(rawDir)')
  const isAbsAt = moveSlice.indexOf("if (rawDir === '' || !isAbsolute(rawDir))")
  const readAt = moveSlice.indexOf('const state = await readState()')
  check('S2 moveProject 的 UNC 拒绝早于 isAbsolute / readState / copyTree',
    assertUncAt > 0 && isAbsAt > assertUncAt && readAt > assertUncAt &&
      moveSlice.indexOf('copyTree(') > assertUncAt,
    `assert=${assertUncAt} isAbs=${isAbsAt} read=${readAt}`)
  const moveKeyAt = moveSlice.indexOf('Object.hasOwn(state?.projects ?? {}, key)')
  const projDirAt = moveSlice.indexOf('const current = projectDir(key, state)')
  check('S3 moveProject 的精确键检查早于 projectDir / copyTree',
    moveKeyAt > 0 && projDirAt > moveKeyAt && moveSlice.indexOf('copyTree(') > moveKeyAt,
    `key=${moveKeyAt} projDir=${projDirAt}`)
  const rUncAt = routeSlice.indexOf('isUncPath(dir.trim())')
  const rReadAt = routeSlice.indexOf('const state = await store.readState()')
  const rKeyAt = routeSlice.indexOf("code: 'PROJECT_NOT_REGISTERED'")
  const rCallAt = routeSlice.indexOf('store.moveProject(project, dir.trim())')
  check('S4 路由 UNC 守卫早于 readState / moveProject',
    rUncAt > 0 && rUncAt < rReadAt && rUncAt < rCallAt,
    `unc=${rUncAt} read=${rReadAt} call=${rCallAt}`)
  check('S5 路由精确键检查早于 moveProject',
    rKeyAt > 0 && rKeyAt > rReadAt && rKeyAt < rCallAt,
    `key=${rKeyAt} read=${rReadAt} call=${rCallAt}`)
  check('S6 /project/move 路由不再调用 slugify(project)',
    !/slugify\(project\)/.test(routeSlice) && rCallAt > 0)
}

console.log(`\n────────────────\nworker 结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：\n' + bad.map((b) => '  - ' + b).join('\n'))
}
process.exit(fail === 0 ? 0 : 1)
