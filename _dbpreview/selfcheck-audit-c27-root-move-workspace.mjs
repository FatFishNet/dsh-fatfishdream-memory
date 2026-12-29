/**
 * C27 回归：`/root/move` 目标落在**已登记工作区**内部必须直接拒绝。
 *
 * ## 守的是什么（硬约束 14 / D04 选 A）
 *
 * 记忆根目录必须留在工作区之外。`/root/move`（以及它背后的 `migrateRoot`）
 * 原来只拦「目标在**当前记忆根**内部」与链接路径，**没拦目标落在
 * `state.projects[*].cwd` 登记的任何一个工作区内部**。后果：用户可以把整个
 * 记忆库搬进工作区（含目标就是工作区本身、工作区子目录），拆掉沙箱边界。
 * 按 D04 决策 A：直接拒绝，不留确认口子；拒绝必须发生在任何迁移写操作之前。
 *
 * ## 怎么测
 *
 * 1. 真实路由：用假 ctx 调真实 `apply()`，拿到真实 `/api/dsh-memory/root/move`
 *    路由后发请求，断言 400 + `ok:false` + `code: TARGET_IN_REGISTERED_WORKSPACE`
 *    + 可读消息；并逐字节确认源根 state/policy/memory.db 未变、目标未产生文件。
 * 2. 真实 `migrateRoot`：直接 createStore 调用，验证错误码、拒绝早于 mkdir、
 *    工作区外合法目标仍能迁移。
 * 3. realpath 绕过：工作区外 junction 指向工作区、工作区登记路径本身是 junction
 *    别名、目标经 junction 下不存在的深层路径；dir symlink 若本机无权限创建
 *    则打印说明（同场景由 junction 覆盖，二者都经过 `resolveRealPath`）。
 * 4. 脏 state：`cwd` 为 null / 数字 / 空白 / 缺失 / 相对路径的条目不误拒合法目标。
 * 5. 变异自证：M1–M7 各自改临时副本源码，跑同一套场景，每个变异必须至少让
 *    1 条断言变红；不碰仓库生产文件、不留 .mutbak。
 *
 * ⚠️ 先改 USERPROFILE/HOME 到临时目录再 import 插件，避免 `writePointer` 写真实
 *    `~/.dsh/memory-root.json`。全部迁移都只发生在系统临时目录。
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

// 父进程只负责「起子进程 → 子进程退出后删临时目录」。
// 为什么必须这样：真实 apply() 会一直持有 memory.db / -wal / -shm 的 SQLite
// 句柄（闭在它自己的 dbStore 里，测试这边够不到），Windows 上本进程内 rmSync
// 必然 EPERM。句柄只在进程退出时释放 —— 所以收尾只能由**父进程**在子进程
// 退出后做（同 selfcheck-route-hardening 的 PID 判据结论）。
if (process.env.C27_WORKER !== '1') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c27-root-move-ws-'))
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
    stdio: 'inherit',
    env: { ...process.env, C27_WORKER: '1', C27_TMP: tmp },
  })
  const code = await new Promise((resolve) => {
    child.on('error', () => resolve(1))
    child.on('exit', (c) => resolve(c ?? 1))
  })
  let cleanupOk = true
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  } catch (e) {
    cleanupOk = false
    console.log(`❌ 临时目录清理失败：${String(e?.message ?? e)}\n   ${tmp}`)
  }
  if (cleanupOk && fs.existsSync(tmp)) {
    cleanupOk = false
    console.log(`❌ 临时目录仍存在：${tmp}`)
  }
  process.exit(cleanupOk ? code : 1)
}

const TMP = process.env.C27_TMP
if (!TMP || !fs.existsSync(TMP)) {
  console.error('C27 worker: 缺少 C27_TMP（应由父进程创建并传入）')
  process.exit(1)
}
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })

const cleanMod = await import(pathToFileURL(INDEX).href)
const realSrc = fs.readFileSync(INDEX, 'utf8')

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

const links = []
let seq = 0
function tmpPath(tag) {
  seq++
  return path.join(TMP, `${tag}-${seq}`)
}
function freshDir(tag) {
  const d = tmpPath(tag)
  fs.mkdirSync(d, { recursive: true })
  return d
}

function makeFakeCtx() {
  const routes = []
  const noop = () => {}
  const systemPrompt = {
    context: () => noop,
    section: () => noop,
  }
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
    systemPrompt,
  }
  return { ctx, routes }
}

function makeReq({ method = 'GET', headers = {}, body = undefined, urlPath = '/' } = {}) {
  let buf
  if (body === undefined) buf = Buffer.alloc(0)
  else if (Buffer.isBuffer(body)) buf = body
  else if (typeof body === 'string') buf = Buffer.from(body, 'utf8')
  else buf = Buffer.from(JSON.stringify(body), 'utf8')
  return {
    method,
    url: urlPath,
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
      writeHead(s) {
        out.status = s
      },
      end(t) {
        try {
          out.payload = JSON.parse(t)
        } catch {
          out.payload = { raw: String(t) }
        }
      },
    },
  }
}
async function call(routes, routePath, reqOpts = {}) {
  const route = routes.find((r) => r.path === routePath)
  if (!route) throw new Error('route not captured: ' + routePath)
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}
/** 变异体可能让本应早退的迁移真的跑起来；加超时防止挂死。 */
async function raceCall(routes, routePath, reqOpts = {}, ms = 15000) {
  let timer
  try {
    return await Promise.race([
      call(routes, routePath, reqOpts),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: -1, timeout: true, payload: null }), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 等真实 `apply()` 的 ensureLayout + 健康检查完成。
 * 不能只看 `health.checked === true`：healthState 是模块级共享的，同一模块
 * 跑多个场景时上一次的 checked 还是 true。必须等到 checkedAt 晚于本次 apply。
 */
async function waitReady(f, appliedAt) {
  const until = Date.now() + 15000
  for (;;) {
    const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
    const at = Date.parse(st.payload?.health?.checkedAt ?? '')
    if (st.payload?.health?.checked === true && Number.isFinite(at) && at >= appliedAt) return st
    if (Date.now() > until) throw new Error('waitReady timeout (health.checkedAt 未更新)')
    await new Promise((r) => setTimeout(r, 50))
  }
}

function seedState(root, projects) {
  fs.writeFileSync(
    path.join(root, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects }, null, 2) + '\n',
    'utf8',
  )
}
function projectEntry(root, key, cwd) {
  return {
    name: key,
    dir: path.join(root, key),
    cwd,
    createdAt: '2026-01-01T00:00:00.000Z',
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

// ======================================================================
// 场景函数（干净源码与变异副本共用）
// ======================================================================

/** A：真实路由拒绝（相等 / 嵌套已存在 / 嵌套不存在）+ 不写入 + 合法目标仍可迁移。 */
async function scenarioA(mod, t) {
  const ws = freshDir('a-ws')
  fs.mkdirSync(path.join(ws, 'nested'), { recursive: true })
  const root = freshDir('a-root')
  seedState(root, { Ws: projectEntry(root, 'Ws', ws) })

  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root })
  const st0 = await waitReady(f, appliedAt)
  t(
    'A0 准备：state 里登记的工作区 cwd 就是 ws',
    st0.payload?.projects?.some((p) => p.key === 'Ws' && p.cwd === ws),
    JSON.stringify(st0.payload?.projects),
  )

  const watched = [
    path.join(root, 'state.json'),
    path.join(root, 'policy.md'),
    path.join(root, 'memory.db'),
    path.join(TMP, 'home', '.dsh', 'memory-root.json'),
  ]
  const hashBefore = hashFiles(watched)
  const wsEntriesBefore = fs.readdirSync(ws).sort().join('|')

  const rejectCases = [
    ['A1 目标等于已登记工作区', ws],
    ['A2 目标在工作区已存在子目录内（嵌套）', path.join(ws, 'nested')],
    ['A3 目标在工作区不存在深层子目录内', path.join(ws, 'absent', 'deep')],
  ]
  for (const [label, target] of rejectCases) {
    const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
      method: 'POST',
      body: { root: target },
    })
    t(
      `${label} → 400 + ok:false + code TARGET_IN_REGISTERED_WORKSPACE`,
      r.status === 400 && r.payload?.ok === false &&
        r.payload?.code === 'TARGET_IN_REGISTERED_WORKSPACE',
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 240)}`,
    )
    t(
      `${label} → 可读消息明确说工作区边界（C27 直拒，不走外层「迁移失败」兜底）`,
      typeof r.payload?.error === 'string' && r.payload.error.includes('工作区') &&
        r.payload.error.includes('硬约束 14') && !r.payload.error.includes('迁移失败'),
      `error=${String(r.payload?.error ?? '').slice(0, 200)}`,
    )
    t(
      `${label} → 目标位置没有产生任何记忆文件 / 哨兵`,
      !fs.existsSync(path.join(target, 'memory.db')) &&
        !fs.existsSync(path.join(target, 'policy.md')) &&
        !fs.existsSync(path.join(target, 'state.json')) &&
        !fs.existsSync(path.join(target, '.dsh-migrate-in-progress')),
    )
  }
  t(
    'A4 拒绝后工作区目录清单未被改动（没有写进任何东西）',
    fs.readdirSync(ws).sort().join('|') === wsEntriesBefore,
    `before=${wsEntriesBefore} after=${fs.readdirSync(ws).sort().join('|')}`,
  )
  t('A5 拒绝后工作区里的不存在子目录没有被创建', !fs.existsSync(path.join(ws, 'absent')))
  t(
    'A6 拒绝后源根 state/policy/memory.db 与指针逐字节未变',
    hashFiles(watched) === hashBefore,
  )
  const stAfterReject = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
  t(
    'A7 拒绝后 /state 的 root 仍是源根（未切换）',
    stAfterReject.payload?.root === root,
    `root=${stAfterReject.payload?.root}`,
  )

  // 合法目标：不在任何已登记工作区内 → 原有迁移行为不变；同时验证拒绝没有留下
  // 卡死的占位 / 窗口（紧接拒绝请求后直接迁移即可成功）。
  const dst = tmpPath('a-dst')
  const rOk = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: dst },
  })
  t(
    'A8 合法（工作区外）目标仍可迁移：200 + ok:true + root=dst',
    rOk.status === 200 && rOk.payload?.ok === true && rOk.payload?.root === dst,
    `status=${rOk.status} body=${JSON.stringify(rOk.payload)?.slice(0, 240)}`,
  )
  t(
    'A9 合法迁移后新根有 memory.db / state.json',
    fs.existsSync(path.join(dst, 'memory.db')) && fs.existsSync(path.join(dst, 'state.json')),
  )
  t(
    'A10 合法迁移没有删除源根（policy.md / state.json 仍在）',
    fs.existsSync(path.join(root, 'policy.md')) && fs.existsSync(path.join(root, 'state.json')),
  )
}

/** B：直接调用 migrateRoot（不经过路由）也必须拒绝，且早于 mkdir；合法目标仍可迁移。 */
async function scenarioB(mod, t) {
  const ws = freshDir('b-ws')
  const root = freshDir('b-root')
  seedState(root, { Ws: projectEntry(root, 'Ws', ws) })

  const store = mod.createStore({ root })
  const stateBefore = fs.readFileSync(path.join(root, 'state.json'), 'utf8')
  const wsEntriesBefore = fs.readdirSync(ws).sort().join('|')
  const target = path.join(ws, 'deep', 'new')

  let err = null
  try {
    await store.migrateRoot(target, () => {})
  } catch (e) {
    err = e
  }
  t('B1 直接调用 migrateRoot：目标在工作区内部必须抛错', err !== null, '未抛错')
  t(
    'B2 错误 code = TARGET_IN_REGISTERED_WORKSPACE',
    err?.code === 'TARGET_IN_REGISTERED_WORKSPACE',
    `code=${err?.code} msg=${err?.message}`,
  )
  t(
    'B3 错误消息可读（提到工作区 + 硬约束 14）',
    typeof err?.message === 'string' && err.message.includes('工作区') &&
      err.message.includes('硬约束 14'),
  )
  t(
    'B4 拒绝早于 mkdir：目标目录完全没有被创建',
    !fs.existsSync(path.join(ws, 'deep')),
  )
  t(
    'B5 拒绝时工作区与源 state 毫发未动',
    fs.readdirSync(ws).sort().join('|') === wsEntriesBefore &&
      fs.readFileSync(path.join(root, 'state.json'), 'utf8') === stateBefore,
  )
  t('B6 拒绝时 store.root 未切换', store.root === root, `store.root=${store.root}`)

  const dst = tmpPath('b-dst')
  let moved = null
  let moveErr = null
  try {
    moved = await store.migrateRoot(dst, () => {})
  } catch (e) {
    moveErr = e
  }
  t(
    'B7 合法（工作区外）目标仍可迁移成功',
    moveErr === null && moved?.root === dst && store.root === dst &&
      fs.existsSync(path.join(dst, 'state.json')),
    `err=${moveErr?.message ?? ''} root=${moved?.root}`,
  )
}

/** C：realpath 绕过——junction 解析后才落入工作区；登记路径本身是 junction 别名。 */
async function scenarioC(mod, t) {
  const wsReal = freshDir('c-ws')
  fs.mkdirSync(path.join(wsReal, 'sub'), { recursive: true })

  const alias = tmpPath('c-alias')
  fs.symlinkSync(wsReal, alias, 'junction')
  links.push(alias)
  const jToWs = tmpPath('c-j')
  fs.symlinkSync(wsReal, jToWs, 'junction')
  links.push(jToWs)

  const root = freshDir('c-root')
  seedState(root, { Ws: projectEntry(root, 'Ws', alias) })

  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root })
  const st0 = await waitReady(f, appliedAt)
  t(
    'C0 准备：登记的工作区 cwd 是 junction 别名（不是真实路径）',
    st0.payload?.projects?.some((p) => p.key === 'Ws' && p.cwd === alias),
    JSON.stringify(st0.payload?.projects),
  )

  const cases = [
    ['C1 目标 = 工作区外 junction 本身（解析后等于工作区）', jToWs],
    ['C2 目标 = 工作区外 junction 下不存在的深层路径', path.join(jToWs, 'newdeep')],
    ['C3 目标 = 工作区真实路径子目录（登记的 cwd 是 junction 别名）', path.join(wsReal, 'sub')],
    ['C4 目标 = 登记别名下的子路径', path.join(alias, 'sub')],
  ]
  for (const [label, target] of cases) {
    const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
      method: 'POST',
      body: { root: target },
    })
    t(
      `${label} → 400 + code TARGET_IN_REGISTERED_WORKSPACE`,
      r.status === 400 && r.payload?.code === 'TARGET_IN_REGISTERED_WORKSPACE',
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 240)}`,
    )
  }
  t(
    'C5 拒绝后真实工作区里没有写入任何记忆文件 / 哨兵',
    fs.readdirSync(wsReal).sort().join('|') === 'sub' &&
      !fs.existsSync(path.join(wsReal, '.dsh-migrate-in-progress')),
    `entries=${fs.readdirSync(wsReal).sort().join('|')}`,
  )

  // dir symlink：Windows 无开发者模式时可能 EPERM；此时同场景由 junction 覆盖
  // （二者都经过 resolveRealPath，且 M3 变异专门证明 realpath 比较不是摆设）。
  const sToWs = tmpPath('c-sym')
  let hasDirSymlink = false
  try {
    fs.symlinkSync(wsReal, sToWs, 'dir')
    links.push(sToWs)
    hasDirSymlink = true
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      console.log(
        `  ⚠️ 本机无权限创建 dir symlink（${error.code}），同场景由 junction 用例覆盖；` +
          'realpath 规则由 C1–C4 + M3 变异守护',
      )
    } else {
      throw error
    }
  }
  if (hasDirSymlink) {
    const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
      method: 'POST',
      body: { root: path.join(sToWs, 'newdeep') },
    })
    t(
      'C6 dir symlink 指向工作区（不存在的子路径）→ 400 + code TARGET_IN_REGISTERED_WORKSPACE',
      r.status === 400 && r.payload?.code === 'TARGET_IN_REGISTERED_WORKSPACE',
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 240)}`,
    )
  }
}

/** D：state 里的坏 cwd（null/数字/空白/缺失/相对）不能把合法目标误拒。 */
async function scenarioD(mod, t) {
  const ws = freshDir('d-ws')
  const root = freshDir('d-root')
  seedState(root, {
    NullCwd: { name: 'NullCwd', dir: path.join(root, 'NullCwd'), cwd: null },
    NumCwd: { name: 'NumCwd', dir: path.join(root, 'NumCwd'), cwd: 123 },
    EmptyCwd: { name: 'EmptyCwd', dir: path.join(root, 'EmptyCwd'), cwd: '   ' },
    NoCwd: { name: 'NoCwd', dir: path.join(root, 'NoCwd') },
    RelCwd: { name: 'RelCwd', dir: path.join(root, 'RelCwd'), cwd: 'relative-project' },
    Ws: projectEntry(root, 'Ws', ws),
  })

  const f = makeFakeCtx()
  const appliedAt = Date.now()
  mod.apply(f.ctx, { root })
  await waitReady(f, appliedAt)

  const dst = tmpPath('d-dst')
  const r = await raceCall(f.routes, '/api/dsh-memory/root/move', {
    method: 'POST',
    body: { root: dst },
  })
  t(
    'D1 坏 cwd 条目存在时合法（工作区外）目标仍能迁移：200 + ok:true + root=dst',
    r.status === 200 && r.payload?.ok === true && r.payload?.root === dst,
    `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 240)}`,
  )
  t(
    'D2 合法迁移后新根有 state.json / memory.db',
    fs.existsSync(path.join(dst, 'state.json')) && fs.existsSync(path.join(dst, 'memory.db')),
  )
}

/** 从真实源码按大括号配对抽出函数定义（跳过参数列表里的默认值对象）。 */
function sliceFunction(src, signature) {
  const start = src.indexOf(signature)
  if (start < 0) throw new Error(`源码里找不到 ${signature}`)
  // 先找到参数列表的右括号：签名里可能有 `options = {}`，直接从第一个 `{`
  // 起数会把默认值对象当成函数体（migrateRoot 实测抽出 `options = {}` 就结束）。
  let p = src.indexOf('(', start)
  let parens = 0
  for (; p < src.length; p += 1) {
    if (src[p] === '(') parens += 1
    else if (src[p] === ')') {
      parens -= 1
      if (parens === 0) break
    }
  }
  let i = src.indexOf('{', p)
  let depth = 0
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`${signature} 的大括号不配对`)
}

function sourceAssertions(src, t) {
  let findSrc = ''
  let assertSrc = ''
  let migrateSrc = ''
  try {
    findSrc = sliceFunction(src, 'function findRegisteredWorkspaceContaining(')
  } catch {}
  try {
    assertSrc = sliceFunction(src, 'async function assertRootTargetOutsideWorkspaces(')
  } catch {}
  try {
    migrateSrc = sliceFunction(src, 'async function migrateRoot(')
  } catch {}

  t('S1 源码：C27 两个守卫函数存在', findSrc !== '' && assertSrc !== '')
  t(
    'S2 源码：登记口径是 state.projects[...].cwd（不是 dir）',
    /entry\?\.cwd/.test(findSrc) && !/entry\?\.dir/.test(findSrc),
  )
  t(
    'S3 源码：词法 + realpath 两侧比较（cwd 与 target 都过 resolveRealPath）',
    /isInside\(cwd, target\)/.test(findSrc) &&
      /isInside\(resolveRealPath\(cwd\), targetReal\)/.test(findSrc) &&
      /resolveRealPath\(target\)/.test(findSrc),
  )
  t(
    'S4 源码：坏 cwd（非字符串 / 空 / 非绝对）被跳过，不误拒',
    /typeof entry\?\.cwd === 'string'/.test(findSrc) && /!isAbsolute\(cwd\)/.test(findSrc),
  )
  t(
    'S5 源码：拒绝错误带 code TARGET_IN_REGISTERED_WORKSPACE',
    assertSrc.includes("error.code = 'TARGET_IN_REGISTERED_WORKSPACE'"),
  )

  const migGuardAt = migrateSrc.indexOf('await assertRootTargetOutsideWorkspaces(nextRoot)')
  const migExistsAt = migrateSrc.indexOf('if (await exists(nextRoot))')
  const migMkdirAt = migrateSrc.indexOf('await mkdir(nextRoot, { recursive: true })')
  const migSentinelAt = migrateSrc.indexOf('await atomicWrite(\n      sentinelPath,')
  t(
    'S6 源码：migrateRoot 的 C27 守卫早于非空闸 / mkdir / 哨兵写入',
    migGuardAt > 0 && migGuardAt < migExistsAt && migGuardAt < migMkdirAt &&
      migGuardAt < migSentinelAt,
    `guard=${migGuardAt} exists=${migExistsAt} mkdir=${migMkdirAt} sentinel=${migSentinelAt}`,
  )

  const routeAt = src.indexOf("path: '/api/dsh-memory/root/move'")
  const routeSlice = routeAt >= 0 ? src.slice(routeAt, routeAt + 12000) : ''
  const guardAt = routeSlice.indexOf('await store.assertRootTargetOutsideWorkspaces(target)')
  const lockAt = routeSlice.indexOf('\n            rootMoveInFlight = true\n')
  const windowAt = routeSlice.indexOf('\n            beginMigrateWindow()\n')
  const callAt = routeSlice.indexOf('store.migrateRoot(target')
  t(
    'S7 源码：/root/move 的 C27 检查在加锁 / 开窗 / migrateRoot 之前',
    routeAt >= 0 && guardAt > 0 && guardAt < lockAt && guardAt < windowAt && guardAt < callAt,
    `guard=${guardAt} lock=${lockAt} window=${windowAt} call=${callAt}`,
  )
  t(
    'S8 源码：/root/move 对 C27 错误直接返回 400 + code（不弹确认）',
    routeSlice.includes("error?.code === 'TARGET_IN_REGISTERED_WORKSPACE'") &&
      routeSlice.includes(
        'json(res, 400, { ok: false, code: error.code, error: error.message })',
      ),
  )
  t(
    'S9 源码：migrateRoot 不吞 C27 错误（直接 await 守卫）',
    migrateSrc.includes('await assertRootTargetOutsideWorkspaces(nextRoot)') &&
      !/catch[^]*assertRootTargetOutsideWorkspaces/.test(migrateSrc),
  )
}

// ======================================================================
// 正式运行：干净源码
// ======================================================================
console.log('=== C27 /root/move 目标落在已登记工作区内部必须拒绝（硬约束 14 / D04 A）===')
for (const scenario of [scenarioA, scenarioB, scenarioC, scenarioD]) {
  try {
    await scenario(cleanMod, check)
  } catch (e) {
    check(`场景 ${scenario.name} 执行异常`, false, String(e?.stack ?? e))
  }
}
sourceAssertions(realSrc, check)
console.log(`  （干净源码阶段：${pass} 通过 / ${fail} 失败）`)

// ======================================================================
// 变异自证（临时目录源码副本，每个变异必须至少让 1 条断言变红）
// ======================================================================
const MUTATIONS = [
  {
    name: 'M1',
    desc: '去掉 /root/move 路由的 C27 预检查 → 场景 A 变红',
    scenario: scenarioA,
    edits: [
      {
        from: '              await store.assertRootTargetOutsideWorkspaces(target)\n',
        to: '              void 0\n',
      },
    ],
  },
  {
    name: 'M2',
    desc: '去掉 migrateRoot 里的 C27 守卫 → 场景 B 变红',
    scenario: scenarioB,
    edits: [
      {
        from: '    await assertRootTargetOutsideWorkspaces(nextRoot)\n',
        to: '    void 0\n',
      },
    ],
  },
  {
    name: 'M3',
    desc: '去掉 helper 的 realpath 比较（只留词法）→ 场景 C（junction 绕过）变红',
    scenario: scenarioC,
    edits: [
      {
        from:
          '      if (isInside(cwd, target) || isInside(resolveRealPath(cwd), targetReal)) {\n',
        to: '      if (isInside(cwd, target)) {\n',
      },
    ],
  },
  {
    name: 'M4',
    desc: 'helper 误读 entry.dir 而不是 entry.cwd → 场景 B 变红',
    scenario: scenarioB,
    edits: [
      {
        from: "      const cwd = typeof entry?.cwd === 'string' ? entry.cwd.trim() : ''\n",
        to: "      const cwd = typeof entry?.dir === 'string' ? entry.dir.trim() : ''\n",
      },
    ],
  },
  {
    name: 'M5',
    desc: '把 migrateRoot 的 C27 守卫挪到 mkdir 之后 → 场景 B 的「拒绝早于 mkdir」变红',
    scenario: scenarioB,
    edits: [
      {
        from: '    await assertRootTargetOutsideWorkspaces(nextRoot)\n',
        to: '',
      },
      {
        from:
          '    await mkdir(nextRoot, { recursive: true })\n\n    const state = await readState()\n',
        to:
          '    await mkdir(nextRoot, { recursive: true })\n\n' +
          '    await assertRootTargetOutsideWorkspaces(nextRoot)\n\n' +
          '    const state = await readState()\n',
      },
    ],
  },
  {
    name: 'M6',
    desc: '去掉 cwd 类型 / 空值 / 绝对路径过滤 → 场景 D（脏 state 误拒）变红',
    scenario: scenarioD,
    edits: [
      {
        from:
          "      const cwd = typeof entry?.cwd === 'string' ? entry.cwd.trim() : ''\n" +
          "      if (cwd === '' || !isAbsolute(cwd)) continue\n",
        to: '      const cwd = entry?.cwd\n',
      },
    ],
  },
  {
    name: 'M7',
    desc: 'helper 放过目标等于工作区（相等）→ 场景 A 的相等用例变红',
    scenario: scenarioA,
    edits: [
      {
        from:
          '      if (isInside(cwd, target) || isInside(resolveRealPath(cwd), targetReal)) {\n',
        to:
          '      if (target !== cwd && (isInside(cwd, target) || isInside(resolveRealPath(cwd), targetReal))) {\n',
      },
    ],
  },
]

let mutCounter = 0
async function makeMutantMod(edits) {
  mutCounter++
  const pkgMut = path.join(TMP, `mut-pkg-${mutCounter}`)
  fs.mkdirSync(pkgMut, { recursive: true })
  for (const f of fs.readdirSync(PKG_DIR)) {
    if (/\.(mjs|js|json)$/.test(f)) {
      fs.copyFileSync(path.join(PKG_DIR, f), path.join(pkgMut, f))
    }
  }
  const indexPath = path.join(pkgMut, 'index.js')
  let src = fs.readFileSync(indexPath, 'utf8')
  for (const edit of edits) {
    const n = src.split(edit.from).length - 1
    if (n !== 1) {
      throw new Error(`变异锚点出现 ${n} 次（需且仅需 1 次）：${edit.from.slice(0, 90)}`)
    }
    src = src.replace(edit.from, edit.to)
  }
  fs.writeFileSync(indexPath, src, 'utf8')
  return import(pathToFileURL(indexPath).href + `?mut=${mutCounter}`)
}

console.log('\n=== 变异自证（临时副本源码，每个变异至少让 1 条断言变红）===')
for (const mut of MUTATIONS) {
  const errs = []
  let built = true
  try {
    const mMod = await makeMutantMod(mut.edits)
    const record = (label, ok, detail = '') => {
      if (!ok) errs.push(`${label}${detail ? ' — ' + detail : ''}`)
    }
    try {
      await mut.scenario(mMod, record)
    } catch (e) {
      errs.push('场景异常：' + String(e?.message ?? e))
    }
  } catch (e) {
    built = false
    errs.push('变异构建失败：' + String(e?.message ?? e))
  }
  const caught = built && errs.length >= 1
  check(
    `${mut.name} ${mut.desc} → 红 ${errs.length} 条` +
      (errs.length > 0 ? `（例：${errs[0].slice(0, 120)}）` : ' ← 变异存活'),
    caught,
    built ? '' : errs[0],
  )
  if (caught) {
    console.log(`  ✅ ${mut.name} 已杀死：红 ${errs.length} 条（例：${errs[0].slice(0, 110)}）`)
  }
}

check('生产 index.js 未被本次变异改动', fs.readFileSync(INDEX, 'utf8') === realSrc)

const leftovers = fs.readdirSync(TMP).filter((f) => f.endsWith('.mutbak'))
check('临时目录无 .mutbak 残留', leftovers.length === 0, JSON.stringify(leftovers))

// 链接先只删链接本身（父进程随后 rmSync 临时目录；句柄由子进程退出释放）
for (const linkPath of links) {
  try {
    fs.unlinkSync(linkPath)
  } catch {
    /* 已不存在 */
  }
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：\n' + bad.map((b) => '  - ' + b).join('\n'))
}
process.exit(fail === 0 ? 0 : 1)
