/**
 * R11 回归：启动期「指针根 ≠ 配置根」的可观测性（只加诊断，不改选址优先级）。
 *
 * ## 守什么
 *
 * A03 崩溃窗口：writePointer 已落新根、配置编辑尚未写入时进程崩溃。
 * 重启后 resolveRoot 仍按显式旧配置回退旧根，新根 journal 会被判 foreign 忽略。
 * R11 要求这个「指针根 ≠ 配置根」的现场**必须看得见**，而不是静默回退：
 *
 *   ① 启动期出现 diag('root-pointer-config-mismatch', { configRoot, pointerRoot, root })
 *      且 logger.warn 有对应告警；
 *   ② /state 暴露 pointerRoot，反映启动期快照到的指针根（不是被 resolveRoot
 *      回写后的指针 —— 显式配置分支会 writePointer(resolved) 覆盖指针）；
 *   ③ 选址优先级不变：显式配置仍胜出，/state.root === configRoot、rootReason === 'configured'；
 *   ④ 对照组（配置根 == 指针根 / auto 走指针 / 读不到指针）必须**不告警**，
 *      防止「恒真告警」让这条防线失效。
 *
 * ## 怎么测
 *
 * 用临时 HOME / USERPROFILE / DSH_HOME 隔离指针文件（~/.dsh/memory-root.json），
 * 必须在动态 import 插件之前改好环境变量；全程不碰真实记忆根、不写 memory.db、
 * 不注册任何工具。借 makeFakeCtx 捕获 apply 注入的 HTTP 路由，直接调 /state。
 *
 * ## 变异自证（M1–M4，2026-12-29 补）
 *
 * 之前本脚本只有行为断言（复查记录 §3.1「R11 回归没有内嵌变异」）。
 * 现在把整包复制到 os.tmpdir() 临时目录（`mutpkgs/<id>`），**只改副本里的 index.js**：
 *
 *   M1 去掉 mismatch diag（改写 diag tag）            → A5/A6 必须红；
 *   M2 去掉 logger.warn（降级成 logger.debug）        → A7/A8 必须红；
 *   M3 /state.pointerRoot 缺失（getter 返回 null）    → A4 必须红；
 *   M4 sameRootPath 退化成严格比较（仅 win32）
 *      —— Windows 大小写归一失效                     → E1/E2 必须红。
 *
 * 判定沿用 selfcheck-audit-c35 的「预期断言点名变红」：不只看「有红」，
 * 每个变异点名它本该打红的断言名。锚点都是文本锚（不写死行号，其他改动挪行不失配），
 * 锚点失配 / 副本构造失败 / 变异后全绿都按失败计。不碰生产文件、不产生 `*.mutbak`；
 * 副本目录在父进程统一清理（子进程退出后 rmSync，避免句柄 EPERM）。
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

// 父进程建临时目录、子进程跑场景、父进程清理 —— 避免 apply 打开的句柄
// 让子进程退出时的 rmSync 撞 EPERM（同 selfcheck-audit-b05-root-move-edit-failure.mjs）。
if (process.env.R11_WORKER !== '1') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-r11-'))
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
    stdio: 'inherit',
    env: { ...process.env, R11_WORKER: '1', R11_TMP: tmp },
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

const TMP = process.env.R11_TMP
if (!TMP || !fs.existsSync(TMP)) {
  console.error('R11 worker: 缺少 R11_TMP（应由父进程创建并传入）')
  process.exit(1)
}
const FAKE_HOME = path.join(TMP, 'home')
const FAKE_DSH_HOME = path.join(FAKE_HOME, '.dsh')
const POINTER_FILE = path.join(FAKE_DSH_HOME, 'memory-root.json')

// ⚠️ 必须在 import 插件之前改：pointerPath() 由 homedir() 现算，
// 不改就会覆盖真实 <%USERPROFILE%>\.dsh\memory-root.json。
process.env.USERPROFILE = FAKE_HOME
process.env.HOME = FAKE_HOME
process.env.DSH_HOME = FAKE_DSH_HOME
fs.mkdirSync(FAKE_DSH_HOME, { recursive: true })

const noop = () => {}
function localDay(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function makeCtx() {
  const routes = []
  const warns = []
  const ctx = {
    logger: {
      info: noop,
      warn: (m) => warns.push(String(m)),
      error: noop,
      debug: noop,
    },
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
    systemPrompt: {
      context: () => noop,
      section: () => noop,
    },
  }
  return { ctx, routes, warns }
}

function makeReq(urlPath = '/api/dsh-memory/state') {
  return {
    method: 'GET',
    url: urlPath,
    headers: {
      host: '127.0.0.1:7859',
      origin: 'http://127.0.0.1:7859',
      'x-dsh-memory-intent': '1',
    },
    async *[Symbol.asyncIterator]() {
      /* GET 无 body */
    },
  }
}

async function callState(routes) {
  const route = routes.find((r) => r.path === '/api/dsh-memory/state')
  if (!route) throw new Error('未捕获 /api/dsh-memory/state 路由')
  const out = { status: null, payload: null }
  await route.handler(makeReq(), {
    writeHead(s) { out.status = s },
    end(t) {
      try { out.payload = JSON.parse(t) } catch { out.payload = { raw: String(t) } }
    },
  })
  return out
}

function setPointer(root) {
  if (root === null) {
    try { fs.unlinkSync(POINTER_FILE) } catch { /* 本来就不存在 */ }
    return
  }
  fs.mkdirSync(FAKE_DSH_HOME, { recursive: true })
  fs.writeFileSync(POINTER_FILE, JSON.stringify({ root, savedAt: '2026-12-29T00:00:00.000Z' }, null, 2) + '\n', 'utf8')
}

/** 造一个可被 resolveRoot 选中的记忆根（只需 state.json / policy.md）。 */
function seedRoot(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'policy.md'), '## 给模型的规则\n- r11 测试用规则\n', 'utf8')
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects: {} }, null, 2) + '\n',
    'utf8',
  )
  return dir
}

function readDiagLines(root) {
  const file = path.join(root, 'logs', `${localDay()}.log`)
  if (!fs.existsSync(file)) return ''
  return fs.readFileSync(file, 'utf8')
}

function parseMismatchDiag(root) {
  const text = readDiagLines(root)
  const line = text.split('\n').find((l) => l.includes('[root-pointer-config-mismatch]'))
  if (!line) return null
  const idx = line.indexOf('{')
  if (idx < 0) return { raw: line }
  try { return JSON.parse(line.slice(idx)) } catch { return { raw: line } }
}

function mismatchWarns(warns) {
  return warns.filter((w) => w.includes('指针') && (w.includes('不一致') || w.includes('配置')))
}

async function boot(mod, rawConfig, pointerRoot) {
  setPointer(pointerRoot)
  const fake = makeCtx()
  mod.apply(fake.ctx, rawConfig)
  const state = await callState(fake.routes)
  return {
    state: state.payload ?? {},
    status: state.status,
    warns: fake.warns,
    mismatch: parseMismatchDiag(state.payload?.root ?? ''),
  }
}

/**
 * 全部行为断言，返回命名行（不打印、不计数）—— 基线与每个变异副本各跑一遍。
 * `seq` 进场景目录名，保证各轮跑在各自的根目录上，互不读残日志。
 */
async function runScenarios(mod, seq) {
  const rows = []
  const row = (sec, name, ok, detail = '') => rows.push({ sec, name, ok, detail })

  {
    const sec = '=== 1. 场景 A：显式配置根 ≠ 指针根（A03 崩溃窗口）==='
    const configRoot = seedRoot(path.join(TMP, `a-config-old-${seq}`))
    const pointerRoot = seedRoot(path.join(TMP, `a-pointer-new-${seq}`))
    const r = await boot(mod, { root: configRoot }, pointerRoot)

    row(sec, 'A1 /state 返回 200', r.status === 200, `status=${r.status}`)
    row(sec, 'A2 选址优先级不变：/state.root 仍是显式配置根', r.state.root === configRoot,
      `期望 ${configRoot} 实际 ${r.state.root}`)
    row(sec, 'A3 rootReason 仍为 configured', r.state.rootReason === 'configured',
      `实际 ${r.state.rootReason}`)
    row(sec, 'A4 /state 暴露 pointerRoot 且等于启动期指针根', r.state.pointerRoot === pointerRoot,
      `期望 ${pointerRoot} 实际 ${r.state.pointerRoot}`)
    row(sec, 'A5 启动期出现 diag(root-pointer-config-mismatch)', r.mismatch !== null,
      `日志=${JSON.stringify(readDiagLines(configRoot).slice(-600))}`)
    row(sec, 'A6 mismatch diag 字段 configRoot / pointerRoot / root 全部正确',
      r.mismatch?.configRoot === configRoot &&
        r.mismatch?.pointerRoot === pointerRoot &&
        r.mismatch?.root === configRoot,
      `实际=${JSON.stringify(r.mismatch)}`)
    row(sec, 'A7 logger.warn 有「指针 ≠ 配置」告警', mismatchWarns(r.warns).length > 0,
      `warns=${JSON.stringify(r.warns).slice(0, 400)}`)
    row(sec, 'A8 告警如实说明指针已回写（引用启动前快照）',
      r.warns.some((w) => w.includes('指针已回写为实际使用根') && w.includes('启动前快照')),
      `warns=${JSON.stringify(r.warns).slice(0, 400)}`)
  }

  {
    const sec = '=== 2. 对照组：配置根 == 指针根（必须静默）==='
    const sameRoot = seedRoot(path.join(TMP, `b-same-${seq}`))
    const r = await boot(mod, { root: sameRoot }, sameRoot)
    row(sec, 'B1 /state.pointerRoot 正确', r.state.pointerRoot === sameRoot,
      `期望 ${sameRoot} 实际 ${r.state.pointerRoot}`)
    row(sec, 'B2 一致时不写 root-pointer-config-mismatch diag', r.mismatch === null,
      `实际=${JSON.stringify(r.mismatch)}`)
    row(sec, 'B3 一致时不打 mismatch 告警', mismatchWarns(r.warns).length === 0,
      `warns=${JSON.stringify(r.warns).slice(0, 400)}`)
  }

  {
    const sec = '=== 3. 对照组：无显式配置，走指针（必须静默）==='
    const ptrRoot = seedRoot(path.join(TMP, `c-pointer-only-${seq}`))
    const r = await boot(mod, {}, ptrRoot)
    row(sec, 'C1 root 仍由指针决定', r.state.root === ptrRoot && r.state.rootReason === 'pointer',
      `root=${r.state.root} reason=${r.state.rootReason}`)
    row(sec, 'C2 /state.pointerRoot 正确', r.state.pointerRoot === ptrRoot,
      `期望 ${ptrRoot} 实际 ${r.state.pointerRoot}`)
    row(sec, 'C3 无 mismatch diag', r.mismatch === null, `实际=${JSON.stringify(r.mismatch)}`)
    row(sec, 'C4 无 mismatch 告警', mismatchWarns(r.warns).length === 0,
      `warns=${JSON.stringify(r.warns).slice(0, 400)}`)
  }

  {
    const sec = '=== 4. 对照组：读不到指针（/state.pointerRoot 为 null，不告警）==='
    const cfgRoot = seedRoot(path.join(TMP, `d-no-pointer-${seq}`))
    const r = await boot(mod, { root: cfgRoot }, null)
    row(sec, 'D1 读不到指针时 /state.pointerRoot === null', r.state.pointerRoot === null,
      `实际=${JSON.stringify(r.state.pointerRoot)}`)
    row(sec, 'D2 无 mismatch diag', r.mismatch === null, `实际=${JSON.stringify(r.mismatch)}`)
    row(sec, 'D3 无 mismatch 告警', mismatchWarns(r.warns).length === 0,
      `warns=${JSON.stringify(r.warns).slice(0, 400)}`)
  }

  {
    const sec = '=== 5. 对照组：仅大小写不同的同一根（Windows 不误报）==='
    if (process.platform === 'win32') {
      const lower = seedRoot(path.join(TMP, `e-case-${seq}`))
      const upper = lower.toUpperCase()
      const r = await boot(mod, { root: upper }, lower)
      row(sec, 'E1 仅大小写不同不写 mismatch diag', r.mismatch === null,
        `实际=${JSON.stringify(r.mismatch)}`)
      row(sec, 'E2 仅大小写不同不打 mismatch 告警', mismatchWarns(r.warns).length === 0,
        `warns=${JSON.stringify(r.warns).slice(0, 400)}`)
    } else {
      rows.push({ sec, name: null, note: '（非 Windows，跳过大小写对照组）' })
    }
  }

  return rows
}

function replaceOnce(src, from, to) {
  const parts = src.split(from)
  const n = parts.length - 1
  if (n !== 1) throw new Error(`锚点命中 ${n} 次（应恰 1 次）：${from.slice(0, 60)}`)
  return parts.join(to)
}

/** 整包复制到临时目录，只改副本里的 index.js；生产文件只读。 */
function makeCopiedPkg(name, mutate) {
  const pkg = path.join(TMP, 'mutpkgs', name)
  fs.cpSync(PKG_DIR, pkg, { recursive: true })
  if (mutate) {
    const idx = path.join(pkg, 'index.js')
    fs.writeFileSync(idx, mutate(fs.readFileSync(idx, 'utf8')), 'utf8')
  }
  return pkg
}

/** 遍历临时目录，收集残留文件路径（查 *.mutbak* 用）。 */
function walkFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}

const REAL_SHA_BEFORE = sha256(fs.readFileSync(INDEX, 'utf8'))

// —— 行为断言（生产 index.js，基线）——
console.log('=== R11 行为断言（生产 index.js，临时 HOME 隔离）===\n')
const mod = await import(pathToFileURL(INDEX).href)
const baseRows = await runScenarios(mod, 'base')
let basePass = 0
let baseFail = 0
const baseBad = []
let lastSec = ''
for (const r of baseRows) {
  if (r.sec !== lastSec) {
    lastSec = r.sec
    console.log(`\n${r.sec}\n`)
  }
  if (r.note) {
    console.log(r.note)
    continue
  }
  if (r.ok) basePass++
  else {
    baseFail++
    baseBad.push(`${r.name}${r.detail ? ' — ' + r.detail : ''}`)
    console.log(`  ❌ ${r.name}  ← ${r.detail}`)
  }
}
console.log(`\n基线结果：PASS=${basePass} FAIL=${baseFail}`)
if (baseFail > 0) {
  console.log('失败项：')
  for (const b of baseBad) console.log('  - ' + b)
}

// —— 变异自证（临时副本 index.js，预期断言点名变红）——
const MUTATIONS = [
  {
    id: 'M1',
    desc: '去掉 mismatch diag（改写 diag tag）',
    mutate: (src) => replaceOnce(src,
      "diag('root-pointer-config-mismatch', {",
      "diag('root-pointer-config-mismatch-REMOVED', {"),
    expect: [
      'A5 启动期出现 diag(root-pointer-config-mismatch)',
      'A6 mismatch diag 字段 configRoot / pointerRoot / root 全部正确',
    ],
  },
  {
    id: 'M2',
    desc: '去掉 logger.warn（降级成 logger.debug）',
    mutate: (src) => replaceOnce(src,
      'logger.warn?.(\n      `[dsh-memory] 启动期发现记忆根指针与配置不一致：` +',
      'logger.debug?.(\n      `[dsh-memory] 启动期发现记忆根指针与配置不一致：` +'),
    expect: [
      'A7 logger.warn 有「指针 ≠ 配置」告警',
      'A8 告警如实说明指针已回写（引用启动前快照）',
    ],
  },
  {
    id: 'M3',
    desc: '/state.pointerRoot 缺失（store getter 返回 null）',
    mutate: (src) => replaceOnce(src,
      'get pointerRoot() {\n      return pointerRoot\n    },',
      'get pointerRoot() {\n      return null\n    },'),
    expect: ['A4 /state 暴露 pointerRoot 且等于启动期指针根'],
  },
]
if (process.platform === 'win32') {
  MUTATIONS.push({
    id: 'M4',
    desc: 'sameRootPath 退化成严格比较（Windows 大小写不再归一）',
    mutate: (src) => replaceOnce(src,
      'return norm(a) === norm(b)',
      'return String(a) === String(b)'),
    expect: ['E1 仅大小写不同不写 mismatch diag', 'E2 仅大小写不同不打 mismatch 告警'],
  })
}

console.log('\n=== 6. 变异自证（整包临时副本，只改副本 index.js，预期断言点名变红）===\n')
let mutPass = 0
let mutFail = 0
const mutBad = []
function checkMut(name, ok, detail = '') {
  if (ok) {
    mutPass++
    console.log(`  ✅ ${name}${detail ? '  ← ' + detail : ''}`)
  } else {
    mutFail++
    mutBad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}  ← ${detail}`)
  }
}
for (const m of MUTATIONS) {
  let pkg = null
  let rows = []
  let err = ''
  try {
    pkg = makeCopiedPkg(m.id, m.mutate)
    const mutMod = await import(pathToFileURL(path.join(pkg, 'index.js')).href + `?r11mut=${m.id}`)
    rows = await runScenarios(mutMod, m.id)
  } catch (e) {
    err = String(e?.message ?? e)
  }
  const red = rows.filter((r) => !r.ok).map((r) => r.name)
  checkMut(`${m.id} 锚点唯一且副本可构造、可跑（${m.desc}）`, err === '', err)
  for (const exp of m.expect) {
    checkMut(`${m.id} 预期断言「${exp}」变红`, red.includes(exp),
      red.length === 0 ? '(全绿 = 变异存活)' : `该变异共打红 ${red.length} 条：${red.join('；')}`)
  }
}

// 自洁检查：只改临时副本，不碰生产文件、不留 *.mutbak
const mutbaks = walkFiles(TMP).filter((p) => p.toLowerCase().includes('.mutbak'))
checkMut('变异自证无 .mutbak 残留', mutbaks.length === 0, JSON.stringify(mutbaks))
const REAL_SHA_AFTER = sha256(fs.readFileSync(INDEX, 'utf8'))
checkMut('生产 index.js 哈希前后一致（测试只改临时副本）', REAL_SHA_AFTER === REAL_SHA_BEFORE,
  REAL_SHA_AFTER.slice(0, 16))

const expectCount = MUTATIONS.reduce((n, m) => n + m.expect.length, 0)
console.log(
  `\n汇总：基线 ${basePass} 通过 / ${baseFail} 失败；` +
    `变异 ${mutPass} 通过 / ${mutFail} 失败（共 ${MUTATIONS.length} 个变异、${expectCount} 个预期红点）`,
)
if (mutFail > 0) {
  console.log('变异失败项：')
  for (const b of mutBad) console.log('  - ' + b)
}
process.exit(baseFail === 0 && mutFail === 0 ? 0 : 1)
