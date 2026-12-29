/**
 * 自检：增强与迁移边界的五项隐匿缺陷修复（2026-12-24 P2-1～P2-5）
 */

/**
 * 覆盖五项（全部真调生产函数 / apply 路由 / 提取的真实 client 表达式）：
 *   P2-1 `/root/move` 并发互斥：已有迁移窗口（`migratingWindow=true`）或已有 `/root/move` 在跑时，
 *        新请求返回 HTTP 409 `ROOT_MOVE_IN_PROGRESS`，绝不再调第二次 `beginMigrateWindow` 清 `pendingReplay`；
 *        路由结束后（含抛错路径）`rootMoveInFlight` 必须复位，后续迁移不被卡死。
 *   P2-2 `disableWaitAgent` 健康与 `effective` 诚实：`effective` 初值 false，只在 `ctx.inject(['agents'])`
 *        回调成功读到 `agents.list()` 且本轮零失败后才置 true（失败仍 sticky）；`agents` 服务永不注入回调、
 *        `scope.agents` 缺失时，`effective=false` 且 health `enhancement:disableWaitAgent` 失败并说明原因。
 *   P2-3 `/enhancements` 请求体错误码：坏 JSON / 数组 / null / 标量 → HTTP 400（不再 500），
 *        超大 body（>8MB）→ HTTP 413；`interpretRequestBody` 抛错带对应 `code`。
 *   P2-4 client 第二组状态行：部分 agent 挂载失败后用户关闭开关（`agentsRestricted>0` 且
 *        `restartRequired=true`、`enabled=false`）时，显示「仍有 N 个 agent 保持限制至重启」，不谎称「当前运行中：关闭」；
 *        `agentsScopeReady=false` 时不显示「已开启」。直接提取 client.js 里的真实三元式执行。
 *   P2-5 `enhancements.json` 为合法 JSON 但非对象（`null`/`[]`/`123`/`"s"`）→ `corrupt:true`、默认关闭；
 *        POST 与坏 JSON 一样可写入干净配置恢复（B6 读盘错误仍 500 不覆盖，不受混淆）。
 *
 * 自证：所有服务端场景在「干净源码」与「临时目录中的变异源码」上跑**同一个场景函数**，
 * 要求干净 0 失败、变异按预期出现失败项。变异文件只写系统临时目录，绝不改仓库文件。
 * 在 import 插件前把 USERPROFILE / HOME 指到临时目录，避免 apply 覆盖真实记忆根指针。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-enh-edge-'))
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO_ROOT, 'dsh-fatfishdream-memory')

const cleanMod = await import(pathToFileURL(path.join(PKG_DIR, 'index.js')).href)
const { readEnhancementsState, DEFAULT_ENHANCEMENTS } = await import(pathToFileURL(path.join(PKG_DIR, 'enhancements.mjs')).href)
const { parseJsonForTest } = { parseJsonForTest: (text) => JSON.parse(text.replace(/^﻿/, '')) }

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else { fail++; bad.push(label); console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`) }
}
const noop = () => {}

let rootCounter = 0
function tmpRoot(tag) {
  rootCounter++
  const d = path.join(TMP, `${tag}-${rootCounter}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}

function makeFakeCtx(opts = {}) {
  const routes = []
  const sections = []
  const contexts = []
  const events = []
  const handlers = {}
  const injectCalls = []
  const systemPrompt = {
    context: (c) => { contexts.push(c); return noop },
    ...(opts.noSection ? {} : { section: (s) => { sections.push(s); return noop } }),
  }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name, handler) => { events.push(name); handlers[name] = handler; return noop },
    effect: (factory) => { try { const d = typeof factory === 'function' ? factory() : undefined; return typeof d === 'function' ? d : noop } catch { return noop } },
    get: (name) => (name === 'configEditor' && opts.configEditor ? opts.configEditor : undefined),
    inject: (names, cb) => {
      injectCalls.push(names)
      // P2-2 测试：模拟宿主 agents 服务迟迟不就绪，ctx.inject 注册了但回调一直不执行
      if (names.includes('agents') && opts.skipAgentsInjectCallback) return noop
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger, get: ctx.get }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (r) => { routes.push(r); return noop },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      if (names.includes('agents') && !opts.agentsServiceMissing) {
        injected.agents = { list: () => (opts.agents ?? []) }
      }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: opts.configEditor ? { entry: { id: 'test-entry' } } : undefined,
  }
  return { ctx, routes, sections, contexts, events, handlers, injectCalls }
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
    headers: { host: '127.0.0.1:7859', origin: 'http://127.0.0.1:7859', 'x-dsh-memory-intent': '1', ...headers },
    async *[Symbol.asyncIterator]() { if (buf.length) yield buf },
  }
}
function makeRes() {
  const out = { status: null, payload: null }
  return {
    out,
    res: {
      writeHead(s) { out.status = s },
      end(t) { try { out.payload = JSON.parse(t) } catch { out.payload = { raw: String(t) } } },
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
async function waitHealth(f, appliedAt, predicate, ms = 6000) {
  const floor = appliedAt + 700
  await new Promise((r) => setTimeout(r, Math.max(0, floor - Date.now())))
  const until = Date.now() + ms
  while (true) {
    const st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
    const h = st.payload?.health
    if (h?.checked === true && predicate(h)) return h
    if (Date.now() >= until) return h
    await new Promise((r) => setTimeout(r, 50))
  }
}
async function waitUntil(cond, ms = 8000) {
  const until = Date.now() + ms
  while (!cond()) {
    if (Date.now() >= until) throw new Error('waitUntil timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function makeFakeAgent(tag) {
  const calls = []
  const ctxEffects = []
  const tools = {
    restrict: (spec) => { calls.push(spec); return () => {} },
    get: () => undefined, // 让 P2-2 的「工具名未出现」提示分支真实走到（不判失败）
  }
  const agent = {
    id: tag,
    ctx: {
      get: (name) => (name === 'tools' ? tools : undefined),
      effect: (factory, label) => { ctxEffects.push(label); return noop },
    },
    calls,
    ctxEffects,
  }
  return agent
}

// ======================================================================
// 场景函数：clean 与 mutant 共用（记录器 t(label, ok, detail) 收集失败）
// ======================================================================

async function scenarioP21(mod, t) {
  const root = tmpRoot('p21')
  fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, batchToolCalls: false, disableWaitAgent: false }) + '\n')
  const f = makeFakeCtx()
  mod.apply(f.ctx, { root })
  const enhPath = path.join(root, 'enhancements.json')

  // A. 迁移窗口已被外部（store.__testWindow.begin）打开，且此刻 rootMoveInFlight 还是 false：
  //    单凭 rootMoveInFlight 检查抓不到，必须同时查 migratingWindow === true。
  const wStore = mod.createStore({ root })
  wStore.__testWindow.begin()
  try {
    // Promise.race 兜底：变异体撤掉互斥后会真去迁移，绝不允许因此把测试进程挂死
    const r = await Promise.race([
      call(f.routes, '/api/dsh-memory/root/move', {
        method: 'POST',
        body: { root: path.join(TMP, 'p21-dst-blocked-' + Date.now()) },
      }),
      new Promise((resolve) => setTimeout(() => resolve({ status: -1, timeout: true }), 5000)),
    ])
    t('P2-1a 已开迁移窗口时 /root/move 返回 409 ROOT_MOVE_IN_PROGRESS（不开第二次窗）',
      r.status === 409 && r.payload?.code === 'ROOT_MOVE_IN_PROGRESS' && r.payload?.ok === false,
      `status=${r.status} body=${JSON.stringify(r.payload)?.slice(0, 160)}`)
    t('P2-1b 窗口保持打开、未被第二次 begin 清账或关窗',
      wStore.__testWindow.isOpen() === true)
    t('P2-1c 被拦请求未改动配置/根目录文件',
      fs.existsSync(enhPath) && JSON.parse(fs.readFileSync(enhPath, 'utf8')).batchToolCalls === false)
  } finally {
    wStore.__testWindow.discard()
  }

  // B. 失败迁移后占位必须复位（finally）：先触发一个会失败的真实 /root/move（目标在源内部），
  //    再触发一个不冲突但会校验失败/成功的请求，确认都不再返回 ROOT_MOVE_IN_PROGRESS。
  const failMove = await Promise.race([
    call(f.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: path.join(root, 'nested-subdir') } }),
    new Promise((resolve) => setTimeout(() => resolve({ status: -1 }), 5000)),
  ])
  t('P2-1d 非窗口期的失败迁移返回原有 400（且不是 409 互斥码）',
    failMove.status === 400 && !(failMove.status === 409 && failMove.payload?.code === 'ROOT_MOVE_IN_PROGRESS'),
    `status=${failMove.status}`)
  // 注意：P2-1e 必须发「能通过 409 检查、绝对路径合法、会在 migrateRoot 内部失败」的路径！
  // 若发 'relative-not-absolute'，在到达 409 检查之前就 400 早退了，测不到 rootMoveInFlight 复位（恒绿陷阱，复核 🟡4）。
  const afterFailMove = await Promise.race([
    call(f.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: path.join(root, 'nested-subdir-again') } }),
    new Promise((resolve) => setTimeout(() => resolve({ status: -1 }), 5000)),
  ])
  t('P2-1e 失败迁移后 rootMoveInFlight 已复位（后续过得了 409 闸、在 migrateRoot 内失败返回 400）',
    afterFailMove.status === 400 && afterFailMove.payload?.code !== 'ROOT_MOVE_IN_PROGRESS',
    `status=${afterFailMove.status}`)

  // C. 专攻 rootMoveInFlight 单独成立的那一段（窗口已关、handler 仍在 await editor.edit）：
  //    A 完成关窗后卡在 configEditor.edit 的 gate 上 → B 发 405/400/409 早退 → C 到达仍必须 409！
  {
    const rootA = tmpRoot('p21-rootA')
    let releaseEditor
    const editorGate = new Promise((r) => { releaseEditor = r })
    let editorCalls = 0
    const configEditor = {
      edit: async (_entry, _fn) => {
        editorCalls++
        // 只阻塞第一个调用（请求 A 在途态）；变异体里多进来的请求立即放行，
        // 这样能直接观察到「C 闯进来了」的坏结果并判红，而不是全员互锁死等。
        if (editorCalls === 1) await editorGate
        return {}
      },
    }
    const fa = makeFakeCtx({ configEditor })
    mod.apply(fa.ctx, { root: rootA })
    const destA = path.join(TMP, `p21-destA-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const destC = path.join(TMP, `p21-destC-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const pA = call(fa.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: destA } })
    await waitUntil(() => editorCalls === 1)

    // 此时 migratingWindow 已关、rootMoveInFlight 应为 true（A 认领）。
    // 先发纯早退（405/400）——它们自身绝不会持锁，可精确检验「未认领却清锁」。
    const b405 = await call(fa.routes, '/api/dsh-memory/root/move', { method: 'GET' })
    const b400 = await call(fa.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: 'rel-bad' } })
    t('P2-1f1 前置干扰请求 405/400 均未被误放成迁移', b405.status === 405 && b400.status === 400, `${b405.status}/${b400.status}`)

    // C 不能 await（若互斥失效它会真实迁移），观察 80ms 内它的结果
    let cResult = null
    const pC = call(fa.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: destC } })
      .then((r) => { cResult = r })
    await new Promise((r) => setTimeout(r, 80))
    t('P2-1g 关键交错：A 关窗未结束时，B 的早退不能把 A 占位清掉导致 C 闯入（C 必须 409）',
      cResult !== null && cResult.status === 409 && cResult.payload?.code === 'ROOT_MOVE_IN_PROGRESS',
      `cResult=${JSON.stringify(cResult)} editorCalls=${editorCalls}`)

    // 再测并发业务请求 B409 自身也必须 409、不得闯入迁移
    let b409Result = null
    const pB = call(fa.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: path.join(TMP, `p21-dstB-${Date.now()}`) } })
      .then((r) => { b409Result = r })
    await new Promise((r) => setTimeout(r, 60))
    t('P2-1f2 在途期间并发业务请求 B409 必须返回 409（不得闯入真实迁移）',
      b409Result !== null && b409Result.status === 409, JSON.stringify(b409Result?.status))
    releaseEditor()
    await Promise.race([
      Promise.all([pA, pB, pC]),
      new Promise((r) => setTimeout(r, 4000)),
    ])
  }
}

async function scenarioP22(mod, t) {
  // A. agents 服务一直不注入回调：effective 必须为 false，health 必须报失败
  {
    const root = tmpRoot('p22-no-cb')
    fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
    const f = makeFakeCtx({ skipAgentsInjectCallback: true })
    const appliedAt = Date.now()
    mod.apply(f.ctx, { root })
    const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
    const w = g.payload?.disableWaitAgent
    t('P2-2a ctx.inject 未回调时 effective=false 且 agentsScopeReady=false',
      g.status === 200 && w?.enabled === true && w?.effective === false && w?.agentsScopeReady === false && w?.error === null,
      JSON.stringify(w))
    const h = await waitHealth(f, appliedAt, (x) => x.total === 13 && x.checked === true)
    t('P2-2b ctx.inject 未回调时 health 不谎报 OK（enhancement:disableWaitAgent 在 failed 且 detail 有原因）',
      h?.ok === false && Array.isArray(h?.failed) && h.failed.includes('enhancement:disableWaitAgent') &&
        h.detail.some((s) => String(s).includes('FAIL enhancement:disableWaitAgent') && String(s).includes('agents 服务注入未就绪')),
      JSON.stringify({ ok: h?.ok, failed: h?.failed }))
  }

  // B. inject 回调执行但 scope.agents 服务缺失：同样失败并带 error
  {
    const root = tmpRoot('p22-missing-svc')
    fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
    const f = makeFakeCtx({ agentsServiceMissing: true })
    const appliedAt = Date.now()
    mod.apply(f.ctx, { root })
    const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
    const w = g.payload?.disableWaitAgent
    t('P2-2c scope.agents 缺失时 effective=false、error 非空、agentsScopeReady=false',
      w?.effective === false && typeof w?.error === 'string' && w.error.length > 0 && w?.agentsScopeReady === false,
      JSON.stringify(w))
    const h = await waitHealth(f, appliedAt, (x) => x.total === 13 && x.checked === true)
    t('P2-2d scope.agents 缺失时 health.ok=false 且 failed 含该项',
      h?.ok === false && h.failed.includes('enhancement:disableWaitAgent') &&
        h.detail.some((s) => String(s).includes('FAIL enhancement:disableWaitAgent')))
  }

  // C. 正常路径：有 agents 且 restrict 成功 → effective=true、scopeReady=true、health OK（防恒 false）
  //    工具名 get('wait_agent') 返回 undefined 只记提示，不误判失败。
  {
    const root = tmpRoot('p22-ok')
    fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
    const a1 = makeFakeAgent('ok-a1')
    const f = makeFakeCtx({ agents: [a1] })
    const appliedAt = Date.now()
    mod.apply(f.ctx, { root })
    const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
    const w = g.payload?.disableWaitAgent
    t('P2-2e 正常挂载成功时 effective=true、agentsScopeReady=true、agentsRestricted=1',
      w?.effective === true && w?.agentsScopeReady === true && w?.agentsRestricted === 1 && w?.error === null,
      JSON.stringify(w))
    t('P2-2f 成功挂载确实调用了 restrict({deny:[wait_agent]})',
      a1.calls.length === 1 && Array.isArray(a1.calls[0]?.deny) && a1.calls[0].deny.includes('wait_agent'))
    const h = await waitHealth(f, appliedAt, (x) => x.total === 13 && x.checked === true)
    t('P2-2g 正常挂载成功时 health.ok=true（工具名提示不影响健康判定）',
      h?.ok === true, JSON.stringify(h?.failed))
    const logFile = path.join(root, 'logs', `${new Date().toISOString().slice(0, 10)}.log`)
    // 本地日期文件名（diag 按本地日期命名）
    const now = new Date()
    const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const localLog = path.join(root, 'logs', `${localDay}.log`)
    const logText = fs.existsSync(localLog) ? fs.readFileSync(localLog, 'utf8') : (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '')
    t('P2-2h 工具注册表查不到 wait_agent 时记录了 tool-absent 提示日志（不判 FAIL）',
      logText.includes('enhancement-wait-agent-tool-absent'), '日志未含 enhancement-wait-agent-tool-absent')
  }

  // D. 在线 agent 为 0 但服务正常：effective 仍为 true（scope 就绪即生效，新建 agent 走 agent/created）
  {
    const root = tmpRoot('p22-empty')
    fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
    const f = makeFakeCtx({ agents: [] })
    mod.apply(f.ctx, { root })
    const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
    const w = g.payload?.disableWaitAgent
    t('P2-2i 在线 agent 为 0 但服务就绪时 effective=true、agentsScopeReady=true',
      w?.effective === true && w?.agentsScopeReady === true && w?.agentsRestricted === 0, JSON.stringify(w))
  }
}

async function scenarioP23(mod, t) {
  const root = tmpRoot('p23')
  fs.writeFileSync(path.join(root, 'enhancements.json'), `${JSON.stringify({ version: 1, batchToolCalls: true, disableWaitAgent: false }, null, 2)}\n`)
  const f = makeFakeCtx()
  mod.apply(f.ctx, { root })
  const ep = '/api/dsh-memory/enhancements'
  const before = fs.readFileSync(path.join(root, 'enhancements.json'), 'utf8')

  const badJson = await call(f.routes, ep, { method: 'POST', body: '{bad' })
  t('P2-3a POST 坏 JSON → HTTP 400（不再 500）', badJson.status === 400 && badJson.payload?.ok === false, `status=${badJson.status}`)

  for (const [name, raw] of [['数组', '[]'], ['null', 'null'], ['数字', '123'], ['字符串', '"abc"'], ['布尔', 'true']]) {
    const r = await call(f.routes, ep, { method: 'POST', body: raw })
    t(`P2-3b POST 非对象 JSON（${name}）→ HTTP 400`, r.status === 400 && r.payload?.ok === false, `status=${r.status}`)
  }
  t('P2-3c 所有非法请求体均未改写 enhancements.json', fs.readFileSync(path.join(root, 'enhancements.json'), 'utf8') === before)

  // 超大 body（>8MB）：readBody 流式早停抛 BODY_TOO_LARGE → 413
  const big = Buffer.alloc(mod.MAX_REQUEST_BODY_BYTES + 1024, 0x61)
  const tooBig = await call(f.routes, ep, { method: 'POST', body: big })
  t('P2-3d POST 超大 body（>8MB）→ HTTP 413', tooBig.status === 413, `status=${tooBig.status}`)

  // 纯函数错误码核对
  const codes = {}
  try { mod.interpretRequestBody(Buffer.from('{bad')) } catch (e) { codes.json = e.code }
  try { mod.interpretRequestBody(Buffer.from('[]')) } catch (e) { codes.arr = e.code }
  try { mod.interpretRequestBody(Buffer.alloc(64), 10) } catch (e) { codes.big = e.code }
  t('P2-3e interpretRequestBody 抛出带 code 的错误（INVALID_BODY_JSON / INVALID_BODY_TYPE / BODY_TOO_LARGE）',
    codes.json === 'INVALID_BODY_JSON' && codes.arr === 'INVALID_BODY_TYPE' && codes.big === 'BODY_TOO_LARGE',
    JSON.stringify(codes))

  // P2-3f：流式早停 —— 第一块已超限时立刻抛 413，绝不去拉第二块（防把超大 body 读进内存）
  const pulled = []
  const streamRoute = f.routes.find((r) => r.path === ep)
  const customReq = {
    method: 'POST',
    headers: {
      host: '127.0.0.1:7859',
      origin: 'http://127.0.0.1:7859',
      // B04：/enhancements 的 POST 已入 DANGER_ROUTES，真实 GUI 的 post() 会带这个头
      'x-dsh-memory-intent': '1',
    },
    async *[Symbol.asyncIterator]() {
      pulled.push(1)
      yield Buffer.alloc(mod.MAX_REQUEST_BODY_BYTES + 32, 0x62)
      pulled.push(2)
      yield Buffer.from('{"batchToolCalls":false}')
    },
  }
  const { out, res } = makeRes()
  await streamRoute.handler(customReq, res)
  t('P2-3f 超限流式 body 早停：返回 413 且未消费第二块数据',
    out.status === 413 && pulled.length === 1, `status=${out.status} pulled=${pulled.join(',')}`)
}

// client.js 状态行表达式：从源码提取真实三元式并在给定输入下求值（不另抄逻辑）。
function extractClientWaitStatusExpr(clientSrc) {
  const keyAt = clientSrc.indexOf("key: 'wait-state'")
  if (keyAt < 0) return ''
  const startMarker = "enhanceData === null"
  const startAt = clientSrc.indexOf(startMarker, keyAt)
  // 三元式最后一个叶分支是该固定字符串；紧跟它的下一个非空白字符必须是分隔逗号，
  // 用它确认切到的是完整语法单元，而不是多截进下一层 `),`。
  const leaf = "'已关闭（模型仍可使用 wait_agent）'"
  const leafAt = clientSrc.indexOf(leaf, startAt)
  if (startAt < 0 || leafAt < 0) return ''
  const end = leafAt + leaf.length
  const tail = clientSrc.slice(end)
  if (!/^\s*,/.test(tail)) return ''
  return clientSrc.slice(startAt, end)
}
function evalWaitStatus(expr, overrides = {}) {
  const base = {
    enhanceData: { disableWaitAgent: {} },
    corrupt: false,
    waitInfo: null,
    waitEnabled: false,
    waitEffective: false,
    waitRestartRequired: false,
    waitError: null,
    agentsRestricted: 0,
  }
  const env = { ...base, ...overrides }
  if (env.waitInfo === null) {
    env.waitInfo = {
      enabled: env.waitEnabled,
      effective: env.waitEffective,
      restartRequired: env.waitRestartRequired,
      error: env.waitError,
      agentsRestricted: env.agentsRestricted,
      agentsScopeReady: env.agentsScopeReady ?? false,
    }
  } else {
    // 真实 enhancementPayload 总是返回布尔 agentsScopeReady，测试 fixture 与生产保持同形
    env.waitInfo = { agentsScopeReady: false, ...env.waitInfo }
  }
  const names = ['enhanceData', 'corrupt', 'waitInfo', 'waitEnabled', 'waitEffective', 'waitRestartRequired', 'waitError', 'agentsRestricted']
  const fn = new Function(...names, `return (${expr})`)
  return fn(...names.map((k) => env[k]))
}

function runP24ExpressionChecks(clientSrc, t) {
  const expr = extractClientWaitStatusExpr(clientSrc)
  if (expr.length < 30) { t('P2-4 前置：能提取 client wait-state 完整表达式', false, '提取为空'); return }

  // 场景：装载开启 → 部分 agent 挂 mask 成功（3 个）后一个失败（error 非空、masks=3）→ 用户 GUI 关闭开关。
  // 服务端此时：enabled=false, restartRequired=true（saved false != atMount true），masks 到重启前仍在！
  const s1 = evalWaitStatus(expr, {
    waitInfo: { enabled: false, effective: false, restartRequired: true, error: 'boom-restrict', agentsRestricted: 3 },
    waitEnabled: false, waitEffective: false, waitRestartRequired: true, waitError: 'boom-restrict', agentsRestricted: 3,
  })
  t('P2-4a 部分挂载失败后关闭开关：显示仍有 3 个 agent 保持限制至重启',
    typeof s1 === 'string' && s1.includes('仍有 3 个 agent 保持限制至重启'), String(s1))
  t('P2-4b 该场景不再谎称「当前运行中：关闭」', !String(s1).includes('当前运行中：关闭'), String(s1))

  // 对照：无残留 mask 的关闭重启提示仍保留原简洁文案（不误伤正常分支）
  const s2 = evalWaitStatus(expr, {
    waitInfo: { enabled: false, effective: false, restartRequired: true, error: null, agentsRestricted: 0 },
    waitEnabled: false, waitEffective: false, waitRestartRequired: true, waitError: null, agentsRestricted: 0,
  })
  t('P2-4c 无残留 mask 时正常显示重启提示', String(s2).includes('已保存为「关闭」，重启 DSH 后生效'), String(s2))

  // agents 服务未就绪（未开启 inject 回调）：不能显示「已开启」
  const s3 = evalWaitStatus(expr, {
    waitInfo: { enabled: true, effective: false, restartRequired: false, error: null, agentsRestricted: 0, agentsScopeReady: false },
    waitEnabled: true, waitEffective: false, waitRestartRequired: false, waitError: null, agentsRestricted: 0, agentsScopeReady: false,
  })
  t('P2-4d agentsScopeReady=false 时显示「尚未确认生效」而不是「已开启」',
    String(s3).includes('尚未确认生效') && !String(s3).startsWith('已开启'), String(s3))

  // 默认关闭场景（复核 🔴2）：装载关闭 → agentsScopeReady 恒 false，必须显示已关闭而非服务未就绪
  const s0 = evalWaitStatus(expr, {
    waitInfo: { enabled: false, effective: false, restartRequired: false, error: null, agentsRestricted: 0, agentsScopeReady: false },
    waitEnabled: false, waitEffective: false, waitRestartRequired: false, waitError: null, agentsRestricted: 0, agentsScopeReady: false,
  })
  t('P2-4e 默认关闭（agentsScopeReady=false）仍显示「已关闭」，不误报 agents 服务未就绪',
    s0 === '已关闭（模型仍可使用 wait_agent）', String(s0))
}

// ======================================================================
// ① 干净源码：跑全部真实断言
// ======================================================================
console.log('=== ① 干净源码行为断言 ===\n')
const cleanFailures = []
const tClean = (label, ok, detail = '') => { if (!ok) cleanFailures.push(label + (detail ? ' — ' + detail : '')); check(label, ok, detail) }

await scenarioP21(cleanMod, tClean)
await scenarioP22(cleanMod, tClean)
await scenarioP23(cleanMod, tClean)
runP24ExpressionChecks(fs.readFileSync(path.join(PKG_DIR, 'client.js'), 'utf8'), tClean)

// P2-5 纯逻辑 + 运行态读写恢复
{
  for (const raw of ['null', '123', '[]', '"abc"', 'true']) {
    const st = readEnhancementsState(() => raw, parseJsonForTest)
    check(`P2-5a 非对象 JSON（${raw}）→ corrupt:true 且默认关闭`,
      st.corrupt === true && st.config.batchToolCalls === false && st.config.disableWaitAgent === false && typeof st.error === 'string',
      JSON.stringify(st))
  }
  const objSt = readEnhancementsState(() => '{"batchToolCalls":true}', parseJsonForTest)
  check('P2-5b 普通对象 JSON 仍 corrupt:false（不误伤）', objSt.corrupt === false && objSt.config.batchToolCalls === true)

  const root = tmpRoot('p25-route')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, 'null')
  const f = makeFakeCtx()
  cleanMod.apply(f.ctx, { root })
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('P2-5c 运行态 GET 对非对象 JSON 返回 corrupt:true', g.status === 200 && g.payload?.corrupt === true, JSON.stringify(g.payload))
  check('P2-5e 装载遇非对象 corrupt 配置时不注册增强段、不注入 agents',
    f.sections.length === 0 && !f.injectCalls.some((names) => names.includes('agents')),
    JSON.stringify({ sections: f.sections.length, inject: f.injectCalls }))
  {
    const now = new Date()
    const localDay = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const logFile = path.join(root, 'logs', `${localDay}.log`)
    const txt = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''
    check('P2-5f 装载遇非对象 corrupt 配置写入 enhancement-config-corrupt 日志',
      txt.includes('enhancement-config-corrupt'), '日志未含 enhancement-config-corrupt')
  }
  const post = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { batchToolCalls: true } })
  const after = JSON.parse(fs.readFileSync(enhFile, 'utf8'))
  check('P2-5d 非对象 corrupt 配置仍可按坏 JSON 规则由 POST 写回干净配置恢复',
    post.status === 200 && post.payload?.corrupt === false && after.batchToolCalls === true, `status=${post.status}`)
}

// ======================================================================
// ② 变异自证：在临时目录源码副本上撤防线，同一场景函数必须报红
// ======================================================================
// 附带：scopeDeleteBusy 认领标志（与 rootMoveInFlight 同构缺陷的顺手修复，防止未认领 409 请求清锁）
{
  const checkClaimed = (src) => {
    const errs = []
    if (!/scopeDeleteBusy = true\s*\n\s*claimedScopeDelete = true/.test(src)) errs.push('scopeDeleteBusy=true 后未紧跟 claimedScopeDelete=true')
    if (!/if \(claimedScopeDelete\) scopeDeleteBusy = false/.test(src)) errs.push('finally 未用 claimedScopeDelete 条件复位')
    if (src.includes('finally {\n            // 无论成功 / 校验失败 / readBody 抛错，都必须复位，否则删除功能永久卡在 409。\n            scopeDeleteBusy = false')) {
      errs.push('仍存在无条件复位 scopeDeleteBusy 的旧形态')
    }
    return errs
  }
  const src = fs.readFileSync(path.join(PKG_DIR, 'index.js'), 'utf8')
  const cleanErrs = checkClaimed(src)
  check('附带 认领锁：scopeDeleteBusy 只有认领请求才在 finally 复位（不误清并发 409 请求的锁）',
    cleanErrs.length === 0, cleanErrs.join(' | '))
  const mSrc = src.replace('if (claimedScopeDelete) scopeDeleteBusy = false', 'scopeDeleteBusy = false')
  check('自证 认领锁：内存中退回无条件复位 scopeDeleteBusy 后谓词变红',
    mSrc !== src && checkClaimed(mSrc).length > 0)
}

console.log('\n=== ② 副本变异自证（不碰仓库文件）===\n')

const cleanIndexSrc = fs.readFileSync(path.join(PKG_DIR, 'index.js'), 'utf8')
const cleanClientSrc = fs.readFileSync(path.join(PKG_DIR, 'client.js'), 'utf8')

let mutCounter = 0
async function makeMutantMod(mutateIndex) {
  mutCounter++
  const pkgMut = path.join(TMP, `mut-pkg-${mutCounter}`)
  fs.mkdirSync(pkgMut, { recursive: true })
  for (const f of fs.readdirSync(PKG_DIR)) {
    if (/\.(mjs|js)$/.test(f)) fs.copyFileSync(path.join(PKG_DIR, f), path.join(pkgMut, f))
  }
  const src = fs.readFileSync(path.join(pkgMut, 'index.js'), 'utf8')
  const out = mutateIndex(src)
  fs.writeFileSync(path.join(pkgMut, 'index.js'), out, 'utf8')
  // query 参数使每次 import 都是独立 ESM 模块实例（模块级 migratingWindow 互不串扰）
  return import(pathToFileURL(path.join(pkgMut, 'index.js')).href + `?mut=${mutCounter}`)
}
function replaceOnce(label, src, from, to) {
  const n = src.split(from).length - 1
  check(`${label} 变异锚点唯一`, n === 1, `实际 ${n} 处`)
  if (n !== 1) throw new Error(`${label} 锚点数=${n}`)
  return src.replace(from, to)
}

// 变异 M1（P2-1）：去掉路由 409 互斥检查 → scenarioP21 的 P2-1a 必须失败
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M1 去掉 /root/move 互斥',
      s,
      "            if (migratingWindow === true || rootMoveInFlight === true) {\n",
      "            if (false) {\n"),
  )
  const errs = []
  try { await scenarioP21(mMod, (label, ok, detail) => { if (!ok) errs.push({ label, detail }) }) } catch (e) { errs.push({ label: 'THREW:' + e.message }) }
  const hitA = errs.find((e) => e.label.startsWith('P2-1a '))
  check('自证 M1（P2-1）：撤掉互斥检查后 P2-1a 变红（已开窗口不再 409）', Boolean(hitA), JSON.stringify(errs.map((e) => e.label)))
}

// 变异 M1b（P2-1）：占位移除后永不复位 → P2-1e（失败后仍被卡）变红
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M1b 移除 rootMoveInFlight 复位',
      s,
      '            if (claimedRootMove) rootMoveInFlight = false\n',
      '            if (false) rootMoveInFlight = false\n'),
  )
  const errs = []
  try { await scenarioP21(mMod, (label, ok) => { if (!ok) errs.push(label) }) } catch (e) { errs.push('THREW:' + e.message) }
  check('自证 M1b（P2-1 复位）：不复位 rootMoveInFlight 后 P2-1e 变红',
    errs.some((l) => l.startsWith('P2-1e ')), JSON.stringify(errs))
}

// 变异 M1c（复核 🔴1）：finally 无条件复位（谁进请求都把别人的锁清掉）→ 关键交错 P2-1g 变红
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M1c 退回无条件 finally 复位',
      s,
      '            if (claimedRootMove) rootMoveInFlight = false\n',
      '            rootMoveInFlight = false\n'),
  )
  const errs = []
  try { await scenarioP21(mMod, (label, ok) => { if (!ok) errs.push(label) }) } catch (e) { errs.push('THREW:' + e.message) }
  check('自证 M1c（复核 🔴1 交错）：无条件复位后，B 早退清锁导致 C 闯入、P2-1g 变红',
    errs.some((l) => l.startsWith('P2-1g ')), JSON.stringify(errs))
}

// 变异 M2（P2-2）：effective 初值退回 disableWaitAgentAtMount → P2-2a/P2-2b 失败
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M2 effective 初值退回装载值',
      s,
      '  let disableWaitAgentEffective = false\n  let waitAgentScopeReady = false\n',
      '  let disableWaitAgentEffective = disableWaitAgentAtMount\n  let waitAgentScopeReady = false\n'),
  )
  const errs = []
  await scenarioP22(mMod, (label, ok, detail) => { if (!ok) errs.push(label) })
  // 注意：初值退回后健康检查里 detail 的 waitAgentScopeReady=false 分支还在，但 ok 判据是 effective && error===null →
  // 若初值 true 且 inject 未回调，effective 仍为 true → P2-2a 与 P2-2b 都应变红
  check('自证 M2（P2-2）：effective 初值退回装载值后，未注入回调误报场景变红',
    errs.some((l) => l.startsWith('P2-2a')) && errs.some((l) => l.startsWith('P2-2b')), JSON.stringify(errs))
}

// 变异 M2b（P2-2 detail）：健康 detail 退回不带「agents 服务注入未就绪」原因 → P2-2b 变红
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M2b health detail 退回无原因',
      s,
      "        detail:\n          disableWaitAgentError ??\n          (disableWaitAgentAtMount && !waitAgentScopeReady\n            ? 'agents 服务注入未就绪（ctx.inject 回调未执行或 agents 不可用）'\n            : ''),",
      "        detail: disableWaitAgentError ?? '',"),
  )
  const errs = []
  await scenarioP22(mMod, (label, ok) => { if (!ok) errs.push(label) })
  check('自证 M2b（P2-2 detail）：去掉未就绪原因文案后 P2-2b 变红',
    errs.some((l) => l.startsWith('P2-2b ')), JSON.stringify(errs))
}

// 变异 M3（P2-3）：POST catch 不再把 INVALID_BODY_* 映射 400（退回 500） → P2-3a/b 失败
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M3 移除 4xx 错误码映射',
      s,
      "            if (error?.code === 'INVALID_BODY_JSON' || error?.code === 'INVALID_BODY_TYPE') {\n",
      "            if (false) {\n"),
  )
  const errs = []
  await scenarioP23(mMod, (label, ok, detail) => { if (!ok) errs.push(label) })
  check('自证 M3（P2-3）：撤掉 400 映射后坏 JSON / 非对象断言变红',
    errs.some((l) => l.startsWith('P2-3a')) && errs.some((l) => l.startsWith('P2-3b')), JSON.stringify(errs))
}

// 变异 M3b（P2-3 413 映射）：撤掉 BODY_TOO_LARGE → 413 映射 → P2-3d/P2-3f 变红
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M3b 移除 413 映射',
      s,
      "            if (error?.code === 'BODY_TOO_LARGE') {\n",
      "            if (false) {\n"),
  )
  const errs = []
  await scenarioP23(mMod, (label, ok) => { if (!ok) errs.push(label) })
  check('自证 M3b（P2-3 413 映射）：撤掉 413 映射后 P2-3d 变红',
    errs.some((l) => l.startsWith('P2-3d ')), JSON.stringify(errs))
}

// 变异 M3c（P2-3 流式早停）：把 readBody 早停条件改 false（读完整个流再靠 interpretRequestBody 拒）→ P2-3f 变红
{
  const mMod = await makeMutantMod((s) =>
    replaceOnce('M3c 关闭 readBody 流式早停',
      s,
      '        if (total > MAX_REQUEST_BODY_BYTES) {\n',
      '        if (false) {\n'),
  )
  const errs = []
  await scenarioP23(mMod, (label, ok) => { if (!ok) errs.push(label) })
  check('自证 M3c（P2-3 早停）：关掉流式早停后「未消费第二块」断言变红（413 本身仍绿）',
    errs.some((l) => l.startsWith('P2-3f ')) && !errs.some((l) => l.startsWith('P2-3d ')), JSON.stringify(errs))
}

// 变异 M4（P2-4）：在内存中把 client 新分支退回旧的「当前运行中」判断 → P2-4a/P2-4b 失败
{
  const mClient = cleanClientSrc.replace(
    /!waitEnabled && agentsRestricted > 0\s*\?\s*`[^`]*`\s*:\s*/s,
    '',
  )
  check('M4 内存变异确实改变了 client 源码', mClient !== cleanClientSrc)
  const errs = []
  runP24ExpressionChecks(mClient, (label, ok, detail) => { if (!ok) errs.push(label) })
  check('自证 M4（P2-4）：退回旧状态行判断后，「仍有 N 个保持限制」断言变红',
    errs.some((l) => l.startsWith('P2-4a')) && errs.some((l) => l.startsWith('P2-4b')), JSON.stringify(errs))
}

// 变异 M4b（复核 🔴2）：去掉 waitEnabled 前提退回 `!waitEffective && agentsScopeReady===false` → 默认关闭 P2-4e 变红
{
  const mClient = cleanClientSrc.replace(
    ': waitEnabled && !waitEffective\n',
    ': !waitEffective && waitInfo?.agentsScopeReady === false\n',
  )
  check('M4b 内存变异确实改变了 client 源码', mClient !== cleanClientSrc)
  const errs = []
  runP24ExpressionChecks(mClient, (label, ok) => { if (!ok) errs.push(label) })
  check('自证 M4b（复核 🔴2）：缺 waitEnabled 前提时默认关闭误报服务未就绪、P2-4e 变红',
    errs.some((l) => l.startsWith('P2-4e ')), JSON.stringify(errs))
}

// 变异 M4c（P2-4d 自证）：把「尚未确认生效」分支条件改恒 false → P2-4d 变红
{
  const mClient = cleanClientSrc.replace(
    ': waitEnabled && !waitEffective\n',
    ': false\n',
  )
  check('M4c 内存变异确实改变了 client 源码', mClient !== cleanClientSrc)
  const errs = []
  runP24ExpressionChecks(mClient, (label, ok) => { if (!ok) errs.push(label) })
  check('自证 M4c（P2-4d）：关掉未就绪提示分支后 P2-4d 变红',
    errs.some((l) => l.startsWith('P2-4d ')), JSON.stringify(errs))
}

// 变异 M5（P2-5）：非对象 JSON 标回 corrupt:false → P2-5a 失败
{
  const enhPath = path.join(TMP, `mut-enh-${Date.now()}.mjs`)
  const enhSrc = fs.readFileSync(path.join(PKG_DIR, 'enhancements.mjs'), 'utf8')
  const from = '    if (parsed === null || typeof parsed !== \'object\' || Array.isArray(parsed)) {'
  const to = "    if (false) {"
  check('M5 变异锚点唯一', enhSrc.split(from).length - 1 === 1)
  fs.writeFileSync(enhPath, enhSrc.replace(from, to), 'utf8')
  const mEnh = await import(pathToFileURL(enhPath).href)
  const st = mEnh.readEnhancementsState(() => 'null', parseJsonForTest)
  check('自证 M5（P2-5）：撤掉非对象判 corrupt 后，null 又退回 corrupt:false（断言能抓到）',
    st.corrupt === false)
}

try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch {}
console.log(`\n──────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) { console.log('失败项：\n  - ' + bad.join('\n  - ')) }
process.exit(fail === 0 ? 0 : 1)
