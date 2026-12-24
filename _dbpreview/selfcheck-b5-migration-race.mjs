/**
 * 自检：B5 迁移窗口增强配置并发写 409、队列内检查在写盘之前与迁移前等待在途写的回归
 */

/**
 * 2026-12-24 P3（B5 迁移窗口 409 与在途写等待）：补行为级测试防线与顺序断言自证。
 *
 * 背景：B5 有三层防线——
 *   ① `/enhancements` POST 入口 `if (migratingWindow)` 409 预检查；
 *   ② `writeEnhancementConfig` 串行队列任务开头的 `if (migratingWindow === true)` →
 *      抛 `ENHANCEMENT_MIGRATING` → POST catch 映射 409；
 *   ③ `migrateRoot` 复制根级文件（含 `enhancements.json`）之前
 *      `await awaitEnhancementWrites()`。
 * 旧源码正则只查②与 `atomicWrite` 相距 200 字符，守不住「检查在写盘之前」的执行顺序，
 * 也守不住「迁移先等在途写再复制」的先后；本脚本补齐行为与顺序两层断言。
 *
 * 覆盖：
 *   A（行为）：窗口打开时真实 POST `/enhancements` → HTTP 409、不落盘、GET 仍为保存值；
 *      入口预检查先于 body 校验（窗口内坏 body 也 409）；反向对照：关窗后同一 POST → 200 落盘。
 *   B（行为）：post1 冻结在 `atomicWrite` 的「临时文件已写、尚未 rename」窗口内；
 *      此时发出 post2（入口检查已过、真实排在队列队尾）再触发 `/root/move` 开窗；
 *      断言 post1=200、post2=409（队列内拦截）、/root/move=200，新根带 post1 成果
 *      `batchToolCalls=true` 且 post2 的 `disableWaitAgent` 未落旧根/新根。
 *   C（源码顺序）：`b5SourceChecks(indexSrc)` 切出完整语法块（括号配对 + 长度非空守卫），
 *      比较非零索引：队列内检查块结束 < `await atomicWrite(`；二者在 `.then(` 后、队列赋值前；
 *      `await awaitEnhancementWrites()` < 根级文件复制循环；POST 入口 409 预检查 < 写队列调用。
 *   D（自证）：干净源码 C 全绿；4 个内存字符串变异的源码顺序断言各自变红（锚点先验唯一、
 *      变异非空且确实改动源码）；3 个临时目录副本行为变异（只改临时副本，绝不碰仓库文件）：
 *      撤掉队列检查看 B 组变红、只撤入口检查看入口隔离断言变红、同时撤两层看 A 组变红。
 *
 * 同步手段：测试进程在 import 插件之前用 `syncBuiltinESMExports()` 给 `node:fs/promises`
 * 的 `writeFile` 加一个「门闩」——只拦 `enhancements.json.*.tmp`；写完后暂停在 `atomicWrite`
 * 的 rename 之前，等测试完成「排 post2 → 触发 /root/move 开窗」后再放行。这样不依赖 1ms 轮询
 * 碰运气，也不改仓库源码。第②层是否真的被测到由 B 组前置断言（窗口打开后 post2 仍未决、
 * 窗口当时关闭）保证，而不是只看 409 状态码（入口 409 与队列 409 状态码相同）。
 *
 * ⚠️ 在 import 插件前把 USERPROFILE / HOME 指到临时目录（否则 `apply()` 会覆盖真实记忆根指针）；
 * 所有根与副本都在 `os.tmpdir()` 下，结束清理。绝不触碰真实 `D:\dsh-fatfishdream-memory`。
 * 不写仓库文件（副本变异只写临时目录）。
 *
 * 用法：node _dbpreview/selfcheck-b5-migration-race.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire, syncBuiltinESMExports } from 'node:module'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b5-race-'))
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO_ROOT, 'dsh-fatfishdream-memory')

// ======================================================================
// 写盘门闩：只冻结增强配置 atomicWrite 的「临时文件写完后、rename 前」一步
// 2026-12-24：让 B 组在「post1 已越过队列检查、尚未落盘」的确定时刻排入 post2 并开窗，
// 避免靠大 body 写盘速度碰运气（会 flaky）。
// ======================================================================
const requireCjs = createRequire(import.meta.url)
const fsp = requireCjs('node:fs/promises')
const origWriteFile = fsp.writeFile
const gate = { armed: false, prefix: '', hit: null, ready: false, release: null }
function gateArm(prefix) {
  gate.armed = true
  gate.prefix = prefix
  gate.hit = null
  gate.ready = false
  gate.release = null
}
function releaseGate() {
  gate.armed = false
  const r = gate.release
  gate.release = null
  if (typeof r === 'function') r()
}
fsp.writeFile = async function patchedWriteFile(file, ...rest) {
  const p = typeof file === 'string' ? file : String(file)
  if (gate.armed && gate.prefix && p.startsWith(gate.prefix) && p.endsWith('.tmp')) {
    gate.armed = false
    gate.hit = p
    const result = await origWriteFile.call(this, file, ...rest)
    // 临时文件已完整写好；暂停在这里，等调用方放行后才让 atomicWrite 去 replaceFile
    gate.ready = true
    await new Promise((resolve) => { gate.release = resolve })
    return result
  }
  return origWriteFile.call(this, file, ...rest)
}
syncBuiltinESMExports()

const cleanMod = await import(pathToFileURL(path.join(PKG_DIR, 'index.js')).href)
const cleanIndexSrc = fs.readFileSync(path.join(PKG_DIR, 'index.js'), 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(label + (detail ? ' — ' + detail : ''))
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}
const noop = () => {}

let rootCounter = 0
function tmpRoot(tag) {
  rootCounter++
  const d = path.join(TMP, `${tag}-${rootCounter}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}

function makeFakeCtx() {
  const routes = []
  const sections = []
  const contexts = []
  const events = []
  const handlers = {}
  const injectCalls = []
  const systemPrompt = {
    context: (c) => { contexts.push(c); return noop },
    section: (s) => { sections.push(s); return noop },
  }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name, handler) => { events.push(name); handlers[name] = handler; return noop },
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
      injectCalls.push(names)
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger, get: ctx.get }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (r) => { routes.push(r); return noop },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      if (names.includes('agents')) injected.agents = { list: () => [] }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: undefined,
  }
  return { ctx, routes, sections, contexts, events, handlers, injectCalls }
}

function makeReq({ method = 'GET', headers = {}, body = undefined, urlPath = '/', onBodyConsumed = null } = {}) {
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
      // 2026-12-24：B 组用它证明 post2 确实走过了 POST 入口检查（被入口 409 早退则不会读 body）
      if (typeof onBodyConsumed === 'function') onBodyConsumed()
    },
  }
}
function makeRes() {
  const out = { status: null, payload: null }
  return {
    out,
    res: {
      writeHead(status) { out.status = status },
      end(text) {
        try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } }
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
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
async function waitFor(cond, ms = 8000, step = 2) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    let v = false
    try { v = Boolean(cond()) } catch { v = false }
    if (v) return true
    await new Promise((r) => setTimeout(r, step))
  }
  try { return Boolean(cond()) } catch { return false }
}
function withTimeout(promise, ms, label = '') {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __timeout: true, label }), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const ENH_PATH = '/api/dsh-memory/enhancements'
const INITIAL_ENH = JSON.stringify({ version: 1, batchToolCalls: false, disableWaitAgent: false }, null, 2) + '\n'

// ======================================================================
// 组 A：窗口打开时真实 POST /enhancements 返回 409 且不落盘；关窗后 200
// ======================================================================
async function scenarioB5Window(mod, t) {
  const root = tmpRoot('b5-window')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, INITIAL_ENH)
  const f = makeFakeCtx()
  mod.apply(f.ctx, { root })
  const wStore = mod.createStore({ root })

  wStore.__testWindow.begin()
  try {
    t('B5-A0 前置：迁移窗口已打开', wStore.__testWindow.isOpen() === true)
    const r = await call(f.routes, ENH_PATH, { method: 'POST', body: { batchToolCalls: true } })
    t('B5-A1 窗口打开时 POST /enhancements 返回 HTTP 409 且 ok:false',
      r.status === 409 && r.payload?.ok === false,
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 160)}`)
    t('B5-A2 被拒 POST 未改写 enhancements.json（逐字节相同）',
      fs.readFileSync(enhFile, 'utf8') === INITIAL_ENH)
    const g = await call(f.routes, ENH_PATH, { method: 'GET' })
    t('B5-A3 窗口打开时 GET 仍显示保存值 batchToolCalls.enabled=false（effective 也不变）',
      g.status === 200 && g.payload?.batchToolCalls?.enabled === false &&
        g.payload?.batchToolCalls?.effective === false,
      JSON.stringify(g.payload?.batchToolCalls))
    const badBody = await call(f.routes, ENH_PATH, { method: 'POST', body: {} })
    t('B5-A4 窗口打开时空请求体也先被入口预检查拦成 409（入口检查早于 body 校验，不落 400）',
      badBody.status === 409 && badBody.payload?.ok === false,
      `status=${badBody.status} body=${JSON.stringify(badBody.payload)?.slice(0, 160)}`)
    t('B5-A5 入口预检查拦截后文件仍未变',
      fs.readFileSync(enhFile, 'utf8') === INITIAL_ENH)
  } finally {
    wStore.__testWindow.discard()
  }

  t('B5-A6 反向对照前置：discard 后窗口已关闭', wStore.__testWindow.isOpen() === false)
  const ok = await call(f.routes, ENH_PATH, { method: 'POST', body: { batchToolCalls: true } })
  t('B5-A7 关窗后同一 POST 返回 HTTP 200 且文件已落盘 batchToolCalls=true（证明不是恒 409）',
    ok.status === 200 && readJson(enhFile).batchToolCalls === true,
    `status=${ok.status} batch=${readJson(enhFile).batchToolCalls}`)
}

// ======================================================================
// 组 B：队列中尚未轮到的写在窗口打开后被队列内检查拦成 409；先发写随迁移到新根
// ======================================================================
async function scenarioB5Race(mod, t) {
  const root = tmpRoot('b5-race')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, INITIAL_ENH)
  const f = makeFakeCtx()
  mod.apply(f.ctx, { root })
  const wStore = mod.createStore({ root })
  const destRoot = path.join(TMP, `b5-race-dest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  let post1 = null
  let post2 = null
  let rootMove = null
  let post2Settled = false
  try {
    t('B5-B0 前置：迁移窗口初始关闭', wStore.__testWindow.isOpen() === false)
    // 2026-12-24：先在增强配置临时文件路径上布门闩，post1 会冻在 atomicWrite 里
    gateArm(enhFile + '.')
    const bigPad = 'x'.repeat(5 * 1024 * 1024)
    post1 = call(f.routes, ENH_PATH, { method: 'POST', body: { batchToolCalls: true, bigPad } })
    const hit = await waitFor(() => gate.ready === true, 10000)
    t('B5-B1 前置：post1 已越过队列开头检查并进入 atomicWrite（临时文件写好、尚未 rename）',
      hit === true, `armed=${gate.armed} hit=${gate.hit} ready=${gate.ready}`)
    if (!hit) {
      releaseGate()
      await withTimeout(post1, 5000, 'post1')
      return
    }
    const tmps = fs.readdirSync(root).filter((n) => n.startsWith('enhancements.json.') && n.endsWith('.tmp'))
    t('B5-B2 前置：root 下确有 enhancements.json.*.tmp 且目标仍是旧内容（冻结在 rename 之前）',
      tmps.length >= 1 && fs.readFileSync(enhFile, 'utf8') === INITIAL_ENH,
      `tmp=${tmps.join(',')}`)

    // 窗口仍关闭时先发 post2（它同步执行入口检查并排入队列队尾），再触发 /root/move 开窗
    let post2BodyConsumed = false
    post2 = call(f.routes, ENH_PATH, {
      method: 'POST',
      body: { disableWaitAgent: true },
      onBodyConsumed: () => { post2BodyConsumed = true },
    })
      .then(
        (r) => { post2Settled = true; return r },
        (e) => { post2Settled = true; throw e },
      )
    await new Promise((r) => setImmediate(r))
    t('B5-B3 前置：post2 发出后、/root/move 前窗口仍关闭且 post2 请求体已被读完（入口 409 预检查已通过）',
      wStore.__testWindow.isOpen() === false && post2BodyConsumed === true,
      `window=${wStore.__testWindow.isOpen()} bodyConsumed=${post2BodyConsumed}`)
    rootMove = call(f.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: destRoot } })
    const opened = await waitFor(() => wStore.__testWindow.isOpen() === true, 10000)
    t('B5-B4 前置：/root/move 已打开迁移窗口', opened === true)
    // 关键：窗口已开但门闩未放，post2 必须仍未决 —— 证明它不是被入口预检查早退，
    // 而是真的排在 post1 后面等队列轮到（否则「409」可能是入口 409 的假绿）。
    await new Promise((r) => setImmediate(r))
    t('B5-B5 前置：窗口已开、post1 未完成时 post2 仍未决（真实排在队列里，不是入口 409 早退）',
      post2Settled === false, `post2Settled=${post2Settled}`)
    releaseGate()

    const all = await withTimeout(Promise.all([post1, post2, rootMove]), 20000, 'race')
    if (all?.__timeout) {
      t('B5-B6 前置：post1/post2/rootMove 在超时前全部完成', false, `timeout=${all.label}`)
      return
    }
    const [r1, r2, rMove] = all
    t('B5-B7 post1（已越过队列检查、已开始的写）正常完成：HTTP 200',
      r1.status === 200, `status=${r1.status}`)
    t('B5-B8 post2（窗口打开前已入队、尚未轮到的写）被队列内检查拦成 HTTP 409 且 ok:false',
      r2.status === 409 && r2.payload?.ok === false,
      `status=${r2.status} body=${JSON.stringify(r2.payload)?.slice(0, 160)}`)
    t('B5-B9 /root/move 成功：HTTP 200 且 ok:true',
      rMove.status === 200 && rMove.payload?.ok === true,
      `status=${rMove.status} body=${JSON.stringify(rMove.payload)?.slice(0, 200)}`)
    const newRoot = rMove.payload?.root
    const newEnh = newRoot ? path.join(newRoot, 'enhancements.json') : ''
    const newState = newEnh && fs.existsSync(newEnh) ? readJson(newEnh) : {}
    t('B5-B10 新根 enhancements.json：post1 成果 batchToolCalls=true 随迁移带到新根',
      newState.batchToolCalls === true,
      JSON.stringify({ batchToolCalls: newState.batchToolCalls, root: newRoot }))
    t('B5-B11 新根 enhancements.json：post2 的 disableWaitAgent 未被写入（仍为 false）',
      newState.disableWaitAgent === false,
      JSON.stringify({ disableWaitAgent: newState.disableWaitAgent }))
    const oldState = readJson(enhFile)
    t('B5-B12 旧根 enhancements.json：post2 也没写进旧根（disableWaitAgent=false）',
      oldState.disableWaitAgent === false,
      JSON.stringify({ disableWaitAgent: oldState.disableWaitAgent }))
    const g = await call(f.routes, ENH_PATH, { method: 'GET' })
    t('B5-B13 迁移后 GET /enhancements 反映新根状态（batchToolCalls.enabled=true、disableWaitAgent.enabled=false）',
      g.status === 200 && g.payload?.batchToolCalls?.enabled === true &&
        g.payload?.disableWaitAgent?.enabled === false,
      JSON.stringify({ batch: g.payload?.batchToolCalls, wait: g.payload?.disableWaitAgent }))
  } finally {
    if (gate.armed || gate.release) releaseGate()
    try { wStore.__testWindow.discard() } catch { /* 清理失败不影响判定 */ }
    for (const p of [post1, post2, rootMove]) {
      if (p) {
        try { await withTimeout(p, 3000, 'settle') } catch { /* 悬空 promise 不阻塞退出 */ }
      }
    }
  }
}

// ======================================================================
// 组 C：确定性源码顺序断言（纯函数，可喂内存变异字符串）
// ======================================================================

/**
 * 2026-12-24：从 openIdx 起做括号配对，返回匹配的 `}` 下标；跳注释与字符串/模板字面量，
 * 避免注释里的括号干扰。找不到返回 -1。调用方必须检查返回值 > 0。
 */
function findMatchingBrace(src, openIdx) {
  if (typeof src !== 'string' || openIdx < 0 || src[openIdx] !== '{') return -1
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      const nl = src.indexOf('\n', i + 2)
      if (nl < 0) return -1
      i = nl
      continue
    }
    if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) return -1
      i = end + 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      let closed = false
      for (let j = i + 1; j < src.length; j++) {
        const c = src[j]
        if (c === '\\') { j++; continue }
        if (c === quote) { i = j; closed = true; break }
      }
      if (!closed) return -1
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * 2026-12-24：按唯一锚点切出完整 `{...}` 语法块。
 * 锚点必须唯一（split 计数=1）、括号必须配对；返回 block 长度供调用方做非空守卫。
 */
function locateBalanced(src, anchor) {
  if (typeof src !== 'string' || src.length === 0) return { found: false, reason: '源码为空' }
  const n = src.split(anchor).length - 1
  if (n !== 1) return { found: false, reason: `锚点出现 ${n} 处` }
  const at = src.indexOf(anchor)
  const openAt = src.indexOf('{', at + anchor.length - 1)
  if (openAt < 0) return { found: false, reason: '找不到块起始 {' }
  const closeAt = findMatchingBrace(src, openAt)
  if (closeAt < 0) return { found: false, reason: '大括号不配对' }
  return { found: true, at, openAt, closeAt, block: src.slice(openAt, closeAt + 1) }
}

/** 2026-12-24：从 fromIndex 起取第一个锚点的完整块（用于路由 handler，唯一性由路由锚点保证）。 */
function locateBalancedAfter(src, anchor, fromIndex) {
  const at = src.indexOf(anchor, fromIndex)
  if (at < 0) return { found: false, reason: '锚点未找到' }
  const openAt = src.indexOf('{', at + anchor.length - 1)
  if (openAt < 0) return { found: false, reason: '找不到块起始 {' }
  const closeAt = findMatchingBrace(src, openAt)
  if (closeAt < 0) return { found: false, reason: '大括号不配对' }
  return { found: true, at, openAt, closeAt, block: src.slice(openAt, closeAt + 1) }
}

/**
 * 2026-12-24 P3：B5 三项源码顺序判据。
 * 返回 `{ name, ok, detail }[]`；所有位置比较都带 `> 0` 非零检查，切片先验长度非空。
 */
function b5SourceChecks(indexSrc) {
  const out = []
  const add = (name, ok, detail) => out.push({ name, ok: Boolean(ok), detail: String(detail ?? '') })
  const src = typeof indexSrc === 'string' ? indexSrc : ''

  // ---- a) 增强配置串行队列任务：ENHANCEMENT_MIGRATING 检查在 atomicWrite 之前 ----
  const func = locateBalanced(src, 'const writeEnhancementConfig = (patch) => {')
  add('B5-C-a0 writeEnhancementConfig 函数体可完整切出（长度 > 300，防空切片）',
    func.found && func.block.length > 300,
    func.found ? `len=${func.block.length}` : func.reason)
  const task = func.found
    ? locateBalanced(func.block, 'const run = enhancementWriteQueue.then(async () => {')
    : { found: false, reason: '函数体未切出' }
  add('B5-C-a1 队列任务函数体可完整切出（长度 > 200，防空切片）',
    task.found && task.block.length > 200,
    task.found ? `len=${task.block.length}` : task.reason)
  if (task.found) {
    const tb = task.block
    const ifLoc = locateBalanced(tb, 'if (migratingWindow === true) {')
    const ifBlock = ifLoc.found ? tb.slice(ifLoc.at, ifLoc.closeAt + 1) : null
    // 2026-12-24：位置统一换算到 writeEnhancementConfig 函数体内，才能与 `.then(` / 队列赋值比较；
    // 任务块 `{...}` 从 `.then(async () => {` 之后才开始，故 `.then(` 本身不在任务块内。
    const posThen = func.block.indexOf('enhancementWriteQueue.then(')
    const posCheck = ifLoc.found ? task.openAt + ifLoc.at : -1
    const posCheckEnd = ifLoc.found ? task.openAt + ifLoc.closeAt : -1
    const posWriteLocal = tb.indexOf('await atomicWrite(')
    const posWrite = posWriteLocal > 0 ? task.openAt + posWriteLocal : -1
    const posAssign = func.block.indexOf('enhancementWriteQueue = run.then(')
    const throwsMigrating = ifBlock !== null &&
      ifBlock.includes("error.code = 'ENHANCEMENT_MIGRATING'") && ifBlock.includes('throw error')
    const a2 = ifLoc.found && posCheck > 0 && posCheckEnd > posCheck && posWrite > 0 &&
      posCheckEnd < posWrite && throwsMigrating
    const a3 = posThen > 0 && posAssign > posThen && posCheck > posThen && posCheckEnd > 0 &&
      posCheckEnd < posAssign && posWrite > posThen && posWrite < posAssign
    add('B5-C-a2 队列内 ENHANCEMENT_MIGRATING 检查块完整，且块结束位置早于 await atomicWrite（位置均 > 0）',
      a2, `check=[${posCheck},${posCheckEnd}] write=${posWrite} throws=${throwsMigrating}`)
    add('B5-C-a3 队列内检查块与写盘均位于 enhancementWriteQueue.then( 之后、队列赋值之前',
      a3, `then=${posThen} check=[${posCheck},${posCheckEnd}] write=${posWrite} assign=${posAssign}`)
  } else {
    add('B5-C-a2 队列内 ENHANCEMENT_MIGRATING 检查块完整，且块结束位置早于 await atomicWrite（位置均 > 0）',
      false, '队列任务未切出')
    add('B5-C-a3 队列内检查块与写盘均位于 enhancementWriteQueue.then( 之后、队列赋值之前',
      false, '队列任务未切出')
  }

  // ---- b) migrateRoot：等待在途写早于根级文件复制循环 ----
  const mig = locateBalanced(src, 'async function migrateRoot(nextRootRaw, onRootMoved, options = {}) {')
  add('B5-C-b0 migrateRoot 函数体可完整切出（长度 > 500，防空切片）',
    mig.found && mig.block.length > 500,
    mig.found ? `len=${mig.block.length}` : mig.reason)
  {
    let ok = false
    let detail = ''
    if (mig.found) {
      const mb = mig.block
      const posWait = mb.indexOf('await awaitEnhancementWrites()')
      const loopLoc = locateBalanced(mb, "for (const file of ['policy.md', 'state.json', 'enhancements.json']) {")
      const posLoop = loopLoc.found ? loopLoc.at : -1
      const loopHasWrite = loopLoc.found && loopLoc.block.includes('await atomicWrite(join(nextRoot, file), text)')
      ok = posWait > 0 && posLoop > 0 && posWait < posLoop && loopHasWrite
      detail = `wait=${posWait} loop=${posLoop} loopWrite=${loopHasWrite}`
    } else detail = mig.reason
    add('B5-C-b1 migrateRoot 内 await awaitEnhancementWrites() 早于复制 enhancements.json 的根级文件循环（位置均 > 0）',
      ok, detail)
  }

  // ---- c) enhancements POST handler：入口 409 预检查早于写队列调用 ----
  {
    const routeMarker = "path: '/api/dsh-memory/enhancements',"
    const routeCount = src.split(routeMarker).length - 1
    const routeAt = routeCount === 1 ? src.indexOf(routeMarker) : -1
    const handler = routeAt >= 0
      ? locateBalancedAfter(src, 'handler: async (req, res) => {', routeAt)
      : { found: false, reason: `路由锚点 ${routeCount} 处` }
    add('B5-C-c0 /api/dsh-memory/enhancements 路由 handler 可完整切出（长度 > 500，防空切片）',
      handler.found && handler.block.length > 500,
      handler.found ? `len=${handler.block.length}` : handler.reason)
    let ok = false
    let detail = ''
    if (handler.found) {
      const hb = handler.block
      const entry = locateBalanced(hb, 'if (migratingWindow) {')
      const posEntry = entry.found ? entry.at : -1
      const posCall = hb.indexOf('await writeEnhancementConfig(patch)')
      const has409 = entry.found && entry.block.includes('json(res, 409') && entry.block.includes('ok: false')
      ok = posEntry > 0 && posCall > 0 && posEntry < posCall && has409
      detail = `entry=${posEntry} call=${posCall} has409=${has409}`
    } else detail = handler.reason
    add('B5-C-c1 POST 入口 if (migratingWindow) 409 预检查早于 await writeEnhancementConfig(patch) 调用（位置均 > 0）',
      ok, detail)
  }
  return out
}

function findCheck(checks, idPrefix) {
  return checks.find((c) => c.name.startsWith(idPrefix))
}

// ======================================================================
// 组 D 源码变异：在内存字符串上移/删代码块（绝不写生产源码）
// 2026-12-24：先验锚点唯一、变异确实改变了源码，再要求目标断言变红
// ======================================================================

function mutateOnce(label, src, anchor, build) {
  const n = src.split(anchor).length - 1
  check(`自证 ${label} 前置：锚点唯一（split 计数=1）`, n === 1, `实际 ${n} 处`)
  if (n !== 1) return null
  let out = null
  try { out = build(src) } catch { out = null }
  check(`自证 ${label} 前置：变异确实改变了源码（非空且 !== 原串）`,
    typeof out === 'string' && out.length > 0 && out !== src)
  return typeof out === 'string' && out.length > 0 && out !== src ? out : null
}

function runB5SourceMutations(cleanIndexSrc) {
// FI-B5-1：把队列内 ENHANCEMENT_MIGRATING 检查块从原子写之前挪到原子写之后
{
  const cleaned = cleanIndexSrc
  const anchor = 'if (migratingWindow === true) {'
  const mutated = mutateOnce('FI-B5-1 队列内检查挪到 atomicWrite 之后', cleaned, anchor, (s) => {
    const loc = locateBalanced(s, anchor)
    if (!loc.found) return null
    const stmt = s.slice(loc.at, loc.closeAt + 1)
    const without = s.slice(0, loc.at) + s.slice(loc.closeAt + 1)
    const aw = 'await atomicWrite(enhancementsPath(),'
    if (without.split(aw).length - 1 !== 1) return null
    const awAt = without.indexOf(aw)
    const lineEnd = without.indexOf('\n', awAt)
    if (lineEnd < 0) return null
    return without.slice(0, lineEnd) + '\n        ' + stmt + without.slice(lineEnd)
  })
  if (mutated !== null) {
    const checks = b5SourceChecks(mutated)
    const target = findCheck(checks, 'B5-C-a2')
    const a0ok = Boolean(findCheck(checks, 'B5-C-a0')?.ok)
    const a1ok = Boolean(findCheck(checks, 'B5-C-a1')?.ok)
    check('自证 FI-B5-1：检查块还在且切片非空，但挪到 atomicWrite 之后后顺序断言 B5-C-a2 变红',
      target?.ok === false && a0ok && a1ok,
      `a2=${JSON.stringify(target)} a0=${a0ok} a1=${a1ok}`)
  }
}

// FI-B5-2：删掉队列内 ENHANCEMENT_MIGRATING 检查块
{
  const cleaned = cleanIndexSrc
  const anchor = 'if (migratingWindow === true) {'
  const mutated = mutateOnce('FI-B5-2 删除队列内检查块', cleaned, anchor, (s) => {
    const loc = locateBalanced(s, anchor)
    if (!loc.found) return null
    return s.slice(0, loc.at) + s.slice(loc.closeAt + 1)
  })
  if (mutated !== null) {
    const checks = b5SourceChecks(mutated)
    const target = findCheck(checks, 'B5-C-a2')
    const a0ok = Boolean(findCheck(checks, 'B5-C-a0')?.ok)
    const a1ok = Boolean(findCheck(checks, 'B5-C-a1')?.ok)
    check('自证 FI-B5-2：删除队列内检查块后 B5-C-a2 变红（切片本身仍非空）',
      target?.ok === false && a0ok && a1ok,
      `a2=${JSON.stringify(target)} a0=${a0ok} a1=${a1ok}`)
  }
}

// FI-B5-3：把 await awaitEnhancementWrites() 挪到根级文件复制循环之后
{
  const cleaned = cleanIndexSrc
  const anchor = 'await awaitEnhancementWrites()'
  const mutated = mutateOnce('FI-B5-3 awaitEnhancementWrites 挪到复制循环之后', cleaned, anchor, (s) => {
    const at = s.indexOf(anchor)
    const lineStart = s.lastIndexOf('\n', at) + 1
    const lineEnd = s.indexOf('\n', at)
    if (lineEnd < 0) return null
    const without = s.slice(0, lineStart) + s.slice(lineEnd + 1)
    const loop = locateBalanced(without, "for (const file of ['policy.md', 'state.json', 'enhancements.json']) {")
    if (!loop.found) return null
    const insertAt = loop.closeAt + 1
    return without.slice(0, insertAt) + '\n    await awaitEnhancementWrites()' + without.slice(insertAt)
  })
  if (mutated !== null) {
    const checks = b5SourceChecks(mutated)
    const target = findCheck(checks, 'B5-C-b1')
    const b0ok = Boolean(findCheck(checks, 'B5-C-b0')?.ok)
    check('自证 FI-B5-3：等待在途写挪到复制 enhancements.json 循环之后后 B5-C-b1 变红（migrateRoot 切片仍非空）',
      target?.ok === false && b0ok,
      `b1=${JSON.stringify(target)} b0=${b0ok}`)
  }
}

// FI-B5-4：删掉 POST 入口 if (migratingWindow) 409 预检查
{
  const cleaned = cleanIndexSrc
  const anchor = 'if (migratingWindow) {'
  const mutated = mutateOnce('FI-B5-4 删除 POST 入口 409 预检查', cleaned, anchor, (s) => {
    const loc = locateBalanced(s, anchor)
    if (!loc.found) return null
    return s.slice(0, loc.at) + s.slice(loc.closeAt + 1)
  })
  if (mutated !== null) {
    const checks = b5SourceChecks(mutated)
    const target = findCheck(checks, 'B5-C-c1')
    const c0ok = Boolean(findCheck(checks, 'B5-C-c0')?.ok)
    check('自证 FI-B5-4：删除入口预检查后 B5-C-c1 变红（handler 切片仍非空）',
      target?.ok === false && c0ok,
      `c1=${JSON.stringify(target)} c0=${c0ok}`)
  }
}
}

// ======================================================================
// 运行区（按 ① A/B 行为 → ② C 源码 → ③ D 自证 顺序）
// ======================================================================
console.log('=== ① 干净源码行为断言 ===\n')
await scenarioB5Window(cleanMod, check)
await scenarioB5Race(cleanMod, check)

console.log('\n=== ② 干净源码顺序断言（b5SourceChecks） ===\n')
for (const c of b5SourceChecks(cleanIndexSrc)) check(c.name, c.ok, c.detail)

console.log('\n=== ③ 内存源码变异自证（不碰生产文件） ===\n')
runB5SourceMutations(cleanIndexSrc)

// ----------------------------------------------------------------------
// ④ 行为级故障注入自证：系统临时目录副本改坏，同一场景函数必须变红
// 2026-12-24：绝不在仓库 index.js 上做变异；只写 os.tmpdir() 副本。
// ----------------------------------------------------------------------
let mutCounter = 0
async function makeMutantMod(mutateIndex, tag) {
  mutCounter++
  const pkgMut = path.join(TMP, `mut-pkg-${tag || mutCounter}-${mutCounter}`)
  fs.mkdirSync(pkgMut, { recursive: true })
  for (const file of fs.readdirSync(PKG_DIR)) {
    if (/\.(mjs|js)$/.test(file)) {
      fs.copyFileSync(path.join(PKG_DIR, file), path.join(pkgMut, file))
    }
  }
  const src = fs.readFileSync(path.join(pkgMut, 'index.js'), 'utf8')
  const out = mutateIndex(src)
  fs.writeFileSync(path.join(pkgMut, 'index.js'), out, 'utf8')
  const mod = await import(pathToFileURL(path.join(pkgMut, 'index.js')).href + `?mut=${mutCounter}`)
  return mod
}
function replaceOnceChecked(label, src, from, to) {
  const n = src.split(from).length - 1
  check(`自证 ${label} 前置：副本变异锚点唯一`, n === 1, `实际 ${n} 处`)
  if (n !== 1) throw new Error(`${label} 锚点数=${n}`)
  return src.replace(from, to)
}
async function runScenarioCollect(scenario, mod) {
  const errs = []
  try {
    await scenario(mod, (label, ok, detail = '') => { if (!ok) errs.push({ label, detail }) })
  } catch (e) {
    errs.push({ label: 'THREW:' + (e?.message ?? e), detail: '' })
  }
  return errs
}

console.log('\n=== ④ 副本行为变异自证（不碰仓库文件） ===\n')

// 行为变异①：只撤队列内检查 → B 组的 post2 必须不再是 409、且会写进旧根再被带到新根
{
  const label = '行为变异①（撤队列内检查）'
  const mMod = await makeMutantMod(
    (s) => replaceOnceChecked(label, s, 'if (migratingWindow === true) {', 'if (false) {'),
    'queue',
  )
  const errs = await runScenarioCollect(scenarioB5Race, mMod)
  const hitPost2 = errs.some((e) => e.label.startsWith('B5-B8'))
  const hitNewRoot = errs.some((e) => e.label.startsWith('B5-B11'))
  check('自证 行为变异①：撤掉队列内检查后 B 组 post2-409 断言 B5-B8 变红（拿到 200）',
    hitPost2, JSON.stringify(errs.map((e) => e.label)))
  check('自证 行为变异①：post2 的 disableWaitAgent 被写进迁移后的新根，B5-B11 也变红',
    hitNewRoot, JSON.stringify(errs.map((e) => e.label)))
  // 2026-12-24：单独撤队列层时，窗口内 POST 仍被入口层拦成 409 —— 说明不能按原计划
  // 「撤队列层后跑组 A」来自证，必须用 B 组（post2 已过入口检查后才开窗）才能让队列层变红。
  const errsWindow = await runScenarioCollect(scenarioB5Window, mMod)
  check('自证 行为变异①补充：只撤队列层时组 A 仍全绿（窗口内 POST 由入口层拦成 409），队列层须由 B 组自证',
    errsWindow.length === 0, JSON.stringify(errsWindow.map((e) => e.label)))
}

// 行为变异②：只撤 POST 入口预检查 → A4（窗口内坏 body 也 409）必须变红为 400（A1 仍被队列层拦成 409）
{
  const label = '行为变异②（只撤入口预检查）'
  const mMod = await makeMutantMod(
    (s) => replaceOnceChecked(label, s, 'if (migratingWindow) {', 'if (false) {'),
    'entry',
  )
  const errs = await runScenarioCollect(scenarioB5Window, mMod)
  const hitA4 = errs.some((e) => e.label.startsWith('B5-A4'))
  const hitA1 = errs.some((e) => e.label.startsWith('B5-A1 '))
  check('自证 行为变异②：只撤入口检查后 A4 变红（坏 body 落 400），证明 A4 守的是入口层',
    hitA4, JSON.stringify(errs))
  check('自证 行为变异②：入口层被撤后 A1 仍被队列层拦成 409（两层互补，A1 不单独证明入口层）',
    hitA1 === false, JSON.stringify(errs.map((e) => e.label)))
}

// 行为变异③：入口 + 队列两层同时撤掉 → A 组窗口打开 POST 变红（返回 200 并写盘）
{
  const label = '行为变异③（入口与队列两层全撤）'
  const mMod = await makeMutantMod(
    (s) => {
      let out = replaceOnceChecked(label + '-入口', s, 'if (migratingWindow) {', 'if (false) {')
      out = replaceOnceChecked(label + '-队列', out, 'if (migratingWindow === true) {', 'if (false) {')
      return out
    },
    'both',
  )
  const errs = await runScenarioCollect(scenarioB5Window, mMod)
  const hitA1 = errs.some((e) => e.label.startsWith('B5-A1 '))
  const hitA2 = errs.some((e) => e.label.startsWith('B5-A2'))
  check('自证 行为变异③：两层全撤后 A 组窗口打开 POST 的 409 断言 B5-A1 变红（返回 200）',
    hitA1, JSON.stringify(errs.map((e) => e.label)))
  check('自证 行为变异③：两层全撤后被拒 POST 实际写盘，B5-A2 也变红',
    hitA2, JSON.stringify(errs.map((e) => e.label)))
}

// 清理：还原 fs/promises，再删临时目录。
// 2026-12-24：apply 打开的 SQLite 句柄在进程退出时才释放，本进程内 rmSync 会删不掉；
// 主进程先尽力删，仍残留则起一个 detached 一次性 helper，等本进程退出后补删（不留临时目录）。
fsp.writeFile = origWriteFile
try { syncBuiltinESMExports() } catch { /* 忽略还原失败 */ }
try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* 句柄占用留给 helper */ }
if (fs.existsSync(TMP)) {
  try {
    const { spawn } = requireCjs('node:child_process')
    const cleanupCode =
      `setTimeout(() => { try { require('fs').rmSync(${JSON.stringify(TMP)}, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) } catch {} }, 600)`
    const helper = spawn(process.execPath, ['-e', cleanupCode], { detached: true, stdio: 'ignore', windowsHide: true })
    helper.unref()
  } catch { /* helper 起不来也不影响判定；temp 残留由操作系统清理 */ }
}
console.log(`\n──────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
