/**
 * 增强功能（第 9 页签 + 工具并发调用提示段 + 隐藏 wait_agent）的运行时回归（2026-12-22 并入，源自 12-18 临时验证脚本）。
 * 2026-12-24 扩第二个开关 disableWaitAgent（隐藏 wait_agent）；同日补冲突审计回归
 * （A1 失败 sticky / A2 restartRequired 按装载值 / A3 agent.ctx.effect 清理与健康 13 项 /
 * B6 读盘错误不覆盖 / 新增 J、K 两个场景）。
 * 2026-12-24 P3 补 M 场景：registrationErrors 运行时故障注入与全文件 agent/disposed 禁用守卫
 * （M1 整事件注册失败 / M2 同一事件部分 handler 失败 / M3 全文件扫描 + PROBE 12 变异自证）。
 *
 * 与 `selfcheck-enhancements.mjs` 分工：那个是纯逻辑 + 源码级 + 故障注入；本脚本用假 ctx
 * **真调 `apply()` 与真实路由 handler**，覆盖 A–M 十三个场景：
 *   A 开启 / B 关闭 / C 缺文件 / D 坏 JSON / E 缺 systemPrompt.section / F section 注册抛错；
 *   G 第二个开关开启：装载时给已有 agent 挂限制、agent/created 给新 agent 挂、
 *     卸载释放、GET 的 agentsRestricted 计数、agent 自己的 ctx.effect 清理（a.dispose()）；
 *   H 第二个开关关闭：零 restrict / 不 inject，POST 契约
 *     （disableWaitAgent / batchToolCalls / enabled 旧别名 / 非法输入 400）；
 *   I restrict 抛错：apply 与 agent/created 监听器都不抛，GET effective=false + error，
 *     health ok=false（failed 含 enhancement:disableWaitAgent）；
 *   J 失败后成功 sticky：restrict 失败后新 agent 仍能挂上 mask，但 effective 保持 false、
 *     error 不消失、health 仍报告失败；
 *   K B6 读盘错误不覆盖：enhancements.json 是目录时 apply 不抛、GET/POST 500、目录不被写；
 *   L P1-3 缓存回滚防线（2026-12-24）：等长配置改写后强制 mtime 不变，GET 立即反映新值，
 *     随后只改另一字段的 POST 不会把前一次补丁静默回滚；
 *   M registrationErrors 运行时故障注入 + 全文件 agent/disposed 禁用守卫（2026-12-24 P3）：
 *     M1 tools/result 整事件注册失败（attached=false + regErr）/ M2 session/event 第 2 个 handler
 *     失败但事件仍 attached（健康按 regErr 紧判失败）/ M3 全文件剥注释扫描（findAgentDisposedRegistrations）
 *     + PROBE 12 内存变异自证（在旧 waitMountSegment 切片之外加回 safeOn('agent/disposed')）
 *     + 临时源码副本真跑 apply() 确认运行时 events 出现 agent/disposed；
 * 每个场景都断言「记忆注入 context 仍注册」与 `/state` health（总项数 13），
 * 防止增强功能影响记忆插件。
 *
 * ⚠️ 在 import 插件前把 USERPROFILE / HOME 指到临时目录（否则 `apply()` 会覆盖真实记忆根指针）；
 * 所有场景都在临时根里跑，不碰真实 `D:\dsh-fatfishdream-memory`。
 * 不需要 DSH 在跑。
 *
 * 用法：node _dbpreview/selfcheck-enhancements-runtime.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-enhance-verify-'))
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../dsh-fatfishdream-memory')
const { apply } = await import(pathToFileURL(path.join(REPO, 'index.js')).href)
const { BATCH_TOOL_CALLS_TEXT } = await import(pathToFileURL(path.join(REPO, 'enhancements.mjs')).href)

let pass = 0, fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else { fail++; bad.push(label + (detail ? ' — ' + detail : '')); console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`) }
}
function tmpRoot(tag) {
  const d = path.join(TMP, tag)
  fs.mkdirSync(d, { recursive: true })
  return d
}
const noop = () => {}

function makeFakeCtx(opts = {}) {
  const routes = []
  const sections = []
  const contexts = []
  const lifeDisposers = []
  const sectionDisposed = { count: 0 }
  const contextDisposed = { count: 0 }
  const events = []
  const handlers = {}
  const injectCalls = []
  // 2026-12-24 P3：新增 handlersAll（成功注册的完整列表）与 onCalls（按事件名计数，从 1 开始），
  // 供 registrationErrors 故障注入测试使用；旧字段 events/handlers 语义保持不变。
  const handlersAll = []
  const onCalls = {}
  const systemPrompt = {
    context: (c) => {
      contexts.push(c)
      return () => { contextDisposed.count++ }
    },
  }
  if (!opts.noSection) {
    systemPrompt.section = (s) => {
      if (opts.sectionThrows) throw new Error('boom-section')
      sections.push(s)
      return () => { sectionDisposed.count++ }
    }
  }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name, handler) => {
      const callNo = (onCalls[name] = (onCalls[name] || 0) + 1)
      // 2026-12-24 P3：可按事件名注入注册失败（模拟 DSH 升级后 ctx.on 抛错）。
      // 默认未配置 throwOnEvent/onThrow 时行为与旧版逐字等价（不抛、照常记录）。
      if (opts.throwOnEvent === name) throw new Error('boom-on-' + name)
      if (typeof opts.onThrow === 'function') {
        const err = opts.onThrow(name, handler, callNo)
        if (err) throw err instanceof Error ? err : new Error(String(err))
      }
      events.push(name)
      handlers[name] = handler
      handlersAll.push({ event: name, handler })
      return noop
    },
    effect: (factory) => {
      const d = typeof factory === 'function' ? factory() : undefined
      if (typeof d === 'function') lifeDisposers.push(d)
      return noop
    },
    get: () => undefined,
    inject: (names, cb) => {
      injectCalls.push(names)
      const injected = {
        effect: ctx.effect,
        on: ctx.on,
        logger: ctx.logger,
      }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (route) => { routes.push(route); return noop },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) {
        injected.commands = { register: () => noop }
      }
      if (names.includes('agents')) {
        injected.agents = { list: () => (opts.agents ?? []) }
      }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: undefined,
  }
  return {
    ctx,
    routes,
    sections,
    contexts,
    lifeDisposers,
    sectionDisposed,
    contextDisposed,
    events,
    handlers,
    handlersAll,
    onCalls,
    injectCalls,
  }
}

/** 假 agent：记录 restrict 调用与释放次数；可配置成 restrict 抛错。 */
function makeFakeAgent(tag, { throwOnRestrict = false } = {}) {
  const calls = []
  let offCalls = 0
  const effectCleanups = []
  let disposed = false
  const agent = {
    id: 'agent-' + tag,
    calls,
    get offCalls() { return offCalls },
    get disposed() { return disposed },
    /** 模拟 agent scope 释放：执行 agent.ctx.effect 登记的清理函数（不替宿主调 restrict 的 off）。 */
    dispose() {
      if (disposed) return
      disposed = true
      for (const cleanup of effectCleanups.splice(0)) {
        try { cleanup() } catch { /* 清理失败不影响测试 */ }
      }
    },
    ctx: {
      effect: (factory) => {
        const cleanup = typeof factory === 'function' ? factory() : undefined
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
        return noop
      },
      get: (name) =>
        name === 'tools'
          ? {
              restrict: (filter) => {
                if (throwOnRestrict) throw new Error('boom-restrict')
                calls.push(filter)
                return () => { offCalls++ }
              },
            }
          : undefined,
    },
  }
  return agent
}

function makeReq({ method = 'GET', headers = {}, body = undefined } = {}) {
  const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return {
    method,
    headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1', ...headers },
    async *[Symbol.asyncIterator]() { if (buf.length) yield buf },
  }
}
function makeRes() {
  const out = { status: null, headers: null, payload: null }
  return { out, res: {
    writeHead(status, headers) { out.status = status; out.headers = headers },
    end(text) { try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } } },
  } }
}
async function call(routes, routePath, reqOpts) {
  const route = routes.find((r) => r.path === routePath)
  if (!route) throw new Error('route not captured: ' + routePath)
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}
async function waitFor(cond, ms = 5000, step = 50) {
  const until = Date.now() + ms
  while (Date.now() < until) { if (cond()) return true; await new Promise((r) => setTimeout(r, step)) }
  return cond()
}
/**
 * 等「本次 apply 触发的」健康自检结果。
 *
 * healthState 是模块级的，同一进程里上一个场景的结果会一直留着；自检在 apply 后
 * 600ms 才跑。直接等 `checked===true` 会读到**上一个场景的陈旧结果**（E/F 曾因此
 * 假绿）。这里先等过 650ms（此时之前的自检都已跑完），再按本场景期望轮询。
 */
async function waitHealth(f, appliedAt, predicate, ms = 6000, step = 50) {
  const floor = appliedAt + 650
  while (Date.now() < floor) await new Promise((r) => setTimeout(r, 25))
  const until = Date.now() + ms
  let st
  while (Date.now() < until) {
    st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
    if (st.payload?.health?.checked === true && predicate(st.payload.health)) return st
    await new Promise((r) => setTimeout(r, step))
  }
  return st ?? await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }

/** 健康自检里的「核心项」（记忆插件自身能力）；增强项失败不算核心失败。 */
const CORE_HEALTH_RE = /^(event:|inject:|command:|routes$|db:|root:)/
function coreFailed(health) {
  return Array.isArray(health?.failed) ? health.failed.filter((n) => CORE_HEALTH_RE.test(n)) : []
}

/**
 * 2026-12-24 P3：扫描出 JS 源码里的注释区间 [start, end)。
 * 跳过字符串 / 模板串 / 正则字面量，避免把注释标记误认成 JS 注释，
 * 也避免正则字符类里的引号（如 /^["'`\s]+/）把后续源码当成字符串。
 */
function collectJsCommentSpans(src) {
  const spans = []
  const n = src.length
  let i = 0
  // 足够覆盖本仓库写法的 `/` 正则判定：回溯上一个有效字符/关键字。
  const isRegexStart = (at) => {
    let j = at - 1
    while (j >= 0 && /\s/.test(src[j])) j--
    if (j < 0) return true
    const c = src[j]
    if ('([{,;:!&|?=+-*%~^<>'.includes(c)) return true
    if (/[A-Za-z_$]/.test(c)) {
      let k = j
      while (k >= 0 && /[\w$]/.test(src[k])) k--
      const word = src.slice(k + 1, j + 1)
      return /^(return|case|throw|typeof|void|delete|in|instanceof|new|do|else|yield|await)$/.test(word)
    }
    return false
  }
  const skipQuoted = (quote) => {
    i++
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue }
      if (src[i] === quote) { i++; break }
      i++
    }
  }
  while (i < n) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      const start = i
      i += 2
      while (i < n && src[i] !== '\n') i++
      spans.push([start, i])
      continue
    }
    if (ch === '/' && next === '*') {
      const start = i
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      if (i < n) i += 2
      spans.push([start, i])
      continue
    }
    if (ch === "'" || ch === '"') { skipQuoted(ch); continue }
    if (ch === '`') {
      // 模板串整体跳过（含换行）；本仓库没有「在模板里注册事件」的写法。
      i++
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === '`') { i++; break }
        i++
      }
      continue
    }
    if (ch === '/' && isRegexStart(i)) {
      // 正则字面量：跳过，避免字符类里的引号被当成字符串起点。
      i++
      let inClass = false
      while (i < n) {
        const c = src[i]
        if (c === '\\') { i += 2; continue }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) { i++; break }
        else if (c === '\n') break // 非法正则，放弃本行
        i++
      }
      while (i < n && /[a-z]/i.test(src[i])) i++ // flags
      continue
    }
    i++
  }
  return spans
}

/**
 * 2026-12-24 P3：找出源码里把 'agent/disposed' 作为监听名注册的调用。
 * 纯函数、不碰文件；注释里的调用（含旧 waitMountSegment 里的说明）不算。
 * 返回 [{ index, line, match }]，用来同时断言「干净源码 0 处」与「变异源码 ≥1 处」。
 */
function findAgentDisposedRegistrations(src) {
  const text = String(src)
  const commentSpans = collectJsCommentSpans(text)
  const inComment = (idx) => commentSpans.some(([s, e]) => idx >= s && idx < e)
  const re = /\b(?:safeOn|ctx\s*(?:\.|\?\.)?\s*on)\s*(?:\?\.)?\s*\(\s*(['"])agent\/disposed\1/g
  const hits = []
  let m
  while ((m = re.exec(text)) !== null) {
    if (inComment(m.index)) continue
    hits.push({
      index: m.index,
      line: text.slice(0, m.index).split('\n').length,
      match: m[0],
    })
  }
  return hits
}

// ================= A. enabled=true =================
console.log('\n=== A. 装载时 enabled=true（含未知键） ===')
{
  const root = tmpRoot('A')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, JSON.stringify({ version: 1, batchToolCalls: true, future: { x: 1 } }, null, 2) + '\n')
  const f = makeFakeCtx()
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('A apply 不抛错', threw === null, String(threw && threw.message))
  check('A 注册了 1 个 section', f.sections.length === 1, String(f.sections.length))
  const sec = f.sections[0] || {}
  check('A section name=order 正确，text 为按 preset 过滤的函数',
    sec.name === 'fatfish:batch-tool-calls' && sec.order === 9500 &&
      typeof sec.text === 'function')
  check('A section 在非 PTC preset 下返回原文案',
    typeof sec.text === 'function' &&
      sec.text({ agent: { session: { header: { agentPreset: 'standard' } } } }) === BATCH_TOOL_CALLS_TEXT)
  check('A section 在 PTC 投影下返回空字符串（header=standard 也必须按投影=ptc 跳过）',
    typeof sec.text === 'function' &&
      sec.text({ agent: {
        session: { header: { agentPreset: 'standard' } },
        ctx: { get: (name) => name === 'agentPresets'
          ? { presetForSession: () => 'ptc' }
          : undefined },
      } }) === '')
  check('A section 在缺失 preset 时仍返回原文案',
    typeof sec.text === 'function' && sec.text({}) === BATCH_TOOL_CALLS_TEXT)
  check('A section 文本不含 mem-log 标记',
    !String(typeof sec.text === 'function'
      ? sec.text({ agent: { session: { header: { agentPreset: 'standard' } } } })
      : sec.text || '').includes('mem-log'))
  check('A 记忆注入 context 仍注册', f.contexts.length === 1 && f.contexts[0].name === 'plugin:dsh-fatfishdream-memory')
  check('A section 与 context 名称不冲突', sec.name !== (f.contexts[0] || {}).name)
  check('A 路由已捕获 enhancements 与 state',
    f.routes.some((r) => r.path === '/api/dsh-memory/enhancements') &&
      f.routes.some((r) => r.path === '/api/dsh-memory/state'))
  const layoutDone = await waitFor(() => fs.existsSync(path.join(root, 'policy.md')) && fs.existsSync(path.join(root, 'state.json')))
  check('A 布局初始化完成（policy/state 都在）', layoutDone, fs.readdirSync(root).join(','))
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('A GET 200 + payload 正确',
    g.status === 200 && g.payload?.ok === true &&
      g.payload?.batchToolCalls?.enabled === true &&
      g.payload?.batchToolCalls?.effective === true &&
      g.payload?.batchToolCalls?.restartRequired === false &&
      g.payload?.batchToolCalls?.bytes === 440 &&
      g.payload?.batchToolCalls?.textTokensEst === 147 &&
      g.payload?.corrupt === false && g.payload?.sectionError === null,
    JSON.stringify(g.payload))
  const st = await waitHealth(f, appliedAt, (h) => h.ok === true && h.total === 13)
  check('A /state health ok（记忆插件健康，总项数 13，registrationErrors 为空）',
    st.status === 200 && st.payload?.health?.ok === true && Array.isArray(st.payload?.health?.failed) && st.payload.health.failed.length === 0 &&
      st.payload?.health?.total === 13 &&
      Array.isArray(st.payload?.health?.registrationErrors) && st.payload.health.registrationErrors.length === 0,
    JSON.stringify(st.payload?.health))
  // 记忆注入回调可调用
  try {
    const out = f.contexts[0]?.text ? f.contexts[0].text({ agent: { session: { header: { cwd: root } } } }) : null
    check('A 记忆注入回调返回字符串（与 section 共存）', typeof out === 'string' && out.length > 0, typeof out + '/' + (out || '').length)
  } catch (e) { check('A 记忆注入回调返回字符串（与 section 共存）', false, String(e && e.message)) }

  const before = fs.readFileSync(enhFile, 'utf8')
  const put = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'PUT', body: {} })
  check('A PUT → 405', put.status === 405)
  const badBody1 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: 'yes' } })
  const badBody2 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: {} })
  const badBody3 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: '' })
  check('A POST 非布尔 / 缺字段 / 空体 → 400', badBody1.status === 400 && badBody2.status === 400 && badBody3.status === 400,
    [badBody1.status, badBody2.status, badBody3.status].join(','))
  check('A 非法 POST 未改文件', fs.readFileSync(enhFile, 'utf8') === before)

  const off = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: false } })
  check('A POST false → 200 且 enabled=false/effective=true/restartRequired=true',
    off.status === 200 && off.payload?.batchToolCalls?.enabled === false &&
      off.payload?.batchToolCalls?.effective === true && off.payload?.batchToolCalls?.restartRequired === true,
    JSON.stringify(off.payload))
  const fileOff = readJson(enhFile)
  check('A 落盘保留未知键且值为 false', fileOff.batchToolCalls === false && fileOff.future?.x === 1 && fileOff.version === 1,
    JSON.stringify(fileOff))
  const g2 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('A POST 后 GET 反映保存值（enabled=false/restartRequired=true）',
    g2.payload?.batchToolCalls?.enabled === false && g2.payload?.batchToolCalls?.effective === true &&
      g2.payload?.batchToolCalls?.restartRequired === true)
  const on = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: true } })
  check('A POST true → enabled=true/effective=true/restartRequired=false',
    on.status === 200 && on.payload?.batchToolCalls?.enabled === true &&
      on.payload?.batchToolCalls?.effective === true && on.payload?.batchToolCalls?.restartRequired === false)
  check('A 未重启时运行中的 section 仍在（POST 不改运行态）', f.sections.length === 1)

  // 并发 POST 不撕裂
  const ps = []
  for (const v of [false, true, false, true]) ps.push(call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: v } }))
  const rs = await Promise.all(ps)
  let parseOk = true
  try { readJson(enhFile) } catch { parseOk = false }
  check('A 并发 POST 全部 200 且文件仍合法 JSON',
    rs.every((r) => r.status === 200) && parseOk, rs.map((r) => r.status).join(','))
  const finalVal = readJson(enhFile).batchToolCalls
  check('A 并发 POST 最终值等于最后一次入队值', finalVal === true, String(finalVal))

  // 卸载 disposer
  for (const d of f.lifeDisposers) d()
  check('A 卸载时 section disposer 被调用一次', f.sectionDisposed.count === 1, String(f.sectionDisposed.count))
  check('A 卸载时 context disposer 被调用一次', f.contextDisposed.count === 1, String(f.contextDisposed.count))
}

// ================= B. enabled=false =================
console.log('\n=== B. 装载时 enabled=false ===')
{
  const root = tmpRoot('B')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, JSON.stringify({ version: 1, batchToolCalls: false }) + '\n')
  const f = makeFakeCtx()
  apply(f.ctx, { root })
  check('B 不注册 section', f.sections.length === 0, String(f.sections.length))
  check('B 记忆 context 仍注册', f.contexts.length === 1)
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('B GET enabled=false/effective=false/restartRequired=false',
    g.status === 200 && g.payload?.batchToolCalls?.enabled === false &&
      g.payload?.batchToolCalls?.effective === false && g.payload?.batchToolCalls?.restartRequired === false,
    JSON.stringify(g.payload))
  const on = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: true } })
  check('B 关闭态 POST true → 写盘 enabled=true/effective=false/restartRequired=true',
    on.status === 200 && on.payload?.batchToolCalls?.enabled === true &&
      on.payload?.batchToolCalls?.effective === false && on.payload?.batchToolCalls?.restartRequired === true)
}

// ================= C. 缺文件 =================
console.log('\n=== C. 装载时缺 enhancements.json ===')
{
  const root = tmpRoot('C')
  const enhFile = path.join(root, 'enhancements.json')
  const f = makeFakeCtx()
  apply(f.ctx, { root })
  check('C 缺文件 → 不注册 section', f.sections.length === 0)
  await new Promise((r) => setTimeout(r, 300))
  check('C 缺文件不被自动创建', !fs.existsSync(enhFile))
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('C GET 缺文件 → enabled=false/effective=false/corrupt=false',
    g.status === 200 && g.payload?.batchToolCalls?.enabled === false &&
      g.payload?.batchToolCalls?.effective === false && g.payload?.corrupt === false,
    JSON.stringify(g.payload))
  const on = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: true } })
  check('C POST 才创建文件', on.status === 200 && fs.existsSync(enhFile) && readJson(enhFile).batchToolCalls === true)
}

// ================= D. 损坏配置 =================
console.log('\n=== D. 装载时坏 JSON ===')
{
  const root = tmpRoot('D')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, '{bad json')
  const f = makeFakeCtx()
  let threw = null
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('D 坏配置不抛错', threw === null, String(threw && threw.message))
  check('D 坏配置 → 不注册 section', f.sections.length === 0)
  check('D 坏配置未被改写', fs.readFileSync(enhFile, 'utf8') === '{bad json')
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('D GET corrupt=true/enabled=false/effective=false',
    g.status === 200 && g.payload?.corrupt === true &&
      g.payload?.batchToolCalls?.enabled === false && g.payload?.batchToolCalls?.effective === false,
    JSON.stringify(g.payload))
  const fix = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: true } })
  check('D POST 修复坏文件为干净配置',
    fix.status === 200 && fix.payload?.corrupt === false && readJson(enhFile).batchToolCalls === true)
}

// ================= E. 老宿主无 section =================
console.log('\n=== E. enabled=true 但老宿主无 systemPrompt.section ===')
{
  const root = tmpRoot('E')
  fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, batchToolCalls: true }) + '\n')
  const f = makeFakeCtx({ noSection: true })
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('E 不抛错', threw === null, String(threw && threw.message))
  check('E 未注册 section', f.sections.length === 0)
  check('E 记忆 context 仍注册（不影响记忆插件）', f.contexts.length === 1)
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('E GET enabled=true/effective=false/restartRequired=false/sectionError 非空',
    g.status === 200 && g.payload?.batchToolCalls?.enabled === true &&
      g.payload?.batchToolCalls?.effective === false &&
      g.payload?.batchToolCalls?.restartRequired === false &&
      typeof g.payload?.sectionError === 'string' && g.payload.sectionError.length > 0,
    JSON.stringify(g.payload))
  const st = await waitHealth(f, appliedAt, (h) => Array.isArray(h.failed) && h.failed.includes('enhancement:batchToolCalls'))
  check('E /state health ok=false，failed 含 enhancement:batchToolCalls 且无核心项失败',
    st.status === 200 && st.payload?.health?.checked === true &&
      st.payload?.health?.ok === false &&
      st.payload?.health?.total === 13 &&
      Array.isArray(st.payload?.health?.failed) &&
      st.payload.health.failed.includes('enhancement:batchToolCalls') &&
      coreFailed(st.payload.health).length === 0,
    JSON.stringify(st.payload?.health))
}

// ================= F. section 注册抛错 =================
console.log('\n=== F. enabled=true 但 section 注册抛错 ===')
{
  const root = tmpRoot('F')
  fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, batchToolCalls: true }) + '\n')
  const f = makeFakeCtx({ sectionThrows: true })
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('F 注册抛错不外溢（apply 不抛）', threw === null, String(threw && threw.message))
  check('F 记忆 context 仍注册', f.contexts.length === 1)
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('F GET effective=false/restartRequired=false/sectionError 含 boom',
    g.status === 200 && g.payload?.batchToolCalls?.effective === false &&
      g.payload?.batchToolCalls?.restartRequired === false &&
      String(g.payload?.sectionError).includes('boom-section'),
    JSON.stringify(g.payload))
  const st = await waitHealth(f, appliedAt, (h) => Array.isArray(h.failed) && h.failed.includes('enhancement:batchToolCalls'))
  check('F /state health ok=false，failed 含 enhancement:batchToolCalls 且无核心项失败',
    st.status === 200 && st.payload?.health?.checked === true &&
      st.payload?.health?.ok === false &&
      st.payload?.health?.total === 13 &&
      Array.isArray(st.payload?.health?.failed) &&
      st.payload.health.failed.includes('enhancement:batchToolCalls') &&
      coreFailed(st.payload.health).length === 0,
    JSON.stringify(st.payload?.health))
}

// ================= G. 第二个开关开启 =================
console.log('\n=== G. 装载时 disableWaitAgent=true（已有 agent / 新 agent / 卸载） ===')
{
  const root = tmpRoot('G')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
  const a1 = makeFakeAgent('g1')
  const a2 = makeFakeAgent('g2')
  const f = makeFakeCtx({ agents: [a1] })
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('G apply 不抛错', threw === null, String(threw && threw.message))
  check('G 已有 agent 被 restrict 一次且 deny wait_agent',
    a1.calls.length === 1 && JSON.stringify(a1.calls[0]) === JSON.stringify({ deny: ['wait_agent'] }),
    JSON.stringify(a1.calls))
  check('G 不注册 section（batchToolCalls 未开）', f.sections.length === 0, String(f.sections.length))
  check('G 记忆 context 仍注册', f.contexts.length === 1, String(f.contexts.length))
  check('G 开启 disableWaitAgent 时也不注册 agent/disposed（清理走 agent.ctx.effect）',
    f.handlers['agent/disposed'] === undefined && !f.events.includes('agent/disposed'))
  check('G 装载时 ctx.inject([\'agents\']) 给在线 agent 补挂',
    f.injectCalls.some((names) => names.includes('agents')), JSON.stringify(f.injectCalls))
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('G GET disableWaitAgent enabled/effective/restartRequired/error/agentsRestricted 正确',
    g.status === 200 && g.payload?.disableWaitAgent?.enabled === true &&
      g.payload?.disableWaitAgent?.effective === true &&
      g.payload?.disableWaitAgent?.restartRequired === false &&
      g.payload?.disableWaitAgent?.error === null &&
      g.payload?.disableWaitAgent?.agentsRestricted === 1,
    JSON.stringify(g.payload?.disableWaitAgent))
  let createdThrew = null
  try { await f.handlers['agent/created']({ agent: a2, source: 'resume' }) } catch (e) { createdThrew = e }
  check('G agent/created 不抛错', createdThrew === null, String(createdThrew && createdThrew.message))
  check('G 新 agent 被 restrict 一次', a2.calls.length === 1, JSON.stringify(a2.calls))
  const g2 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('G 新 agent 后 GET agentsRestricted=2',
    g2.payload?.disableWaitAgent?.agentsRestricted === 2, JSON.stringify(g2.payload?.disableWaitAgent))
  // A3：清理不再走插件级 agent/disposed，而是 agent 自己的 ctx.effect（dispose 时执行）。
  a2.dispose()
  const g3 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('G a2.dispose() 后 GET agentsRestricted=1',
    g3.payload?.disableWaitAgent?.agentsRestricted === 1, JSON.stringify(g3.payload?.disableWaitAgent))
  // 注意：健康自检的 600ms 定时器由卸载 effect 清理，必须在卸载前等自检结果。
  const st = await waitHealth(f, appliedAt, (h) => h.ok === true && h.total === 13)
  check('G /state health ok（总项数 13）',
    st.status === 200 && st.payload?.health?.ok === true && st.payload?.health?.total === 13,
    JSON.stringify(st.payload?.health))
  for (const d of f.lifeDisposers) d()
  check('G 卸载释放剩余在线 agent 的限制且不释放已销毁 agent',
    a1.offCalls === 1 && a2.offCalls === 0, `a1=${a1.offCalls} a2=${a2.offCalls}`)
}

// ================= H. 第二个开关关闭 + POST 契约 =================
console.log('\n=== H. 装载时 disableWaitAgent=false（零操作 + POST 契约） ===')
{
  const root = tmpRoot('H')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, JSON.stringify({ version: 1 }) + '\n')
  const a1 = makeFakeAgent('h1')
  const a2 = makeFakeAgent('h2')
  const f = makeFakeCtx({ agents: [a1] })
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('H apply 不抛错', threw === null, String(threw && threw.message))
  check('H 关闭时已有 agent 不被 restrict', a1.calls.length === 0, JSON.stringify(a1.calls))
  check('H 关闭时不注册 section', f.sections.length === 0)
  check('H 记忆 context 仍注册', f.contexts.length === 1)
  check('H 关闭时不 inject agents', !f.injectCalls.some((names) => names.includes('agents')),
    JSON.stringify(f.injectCalls))
  check('H 关闭时不注册 agent/disposed', f.handlers['agent/disposed'] === undefined &&
    !f.events.includes('agent/disposed'))
  let createdThrew = null
  try { await f.handlers['agent/created']({ agent: a2, source: 'resume' }) } catch (e) { createdThrew = e }
  check('H 关闭时 agent/created 不抛错', createdThrew === null, String(createdThrew && createdThrew.message))
  check('H 关闭时触发 agent/created 也不 restrict', a2.calls.length === 0, JSON.stringify(a2.calls))
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('H GET disableWaitAgent enabled=false/effective=false/restartRequired=false/agentsRestricted=0',
    g.status === 200 && g.payload?.disableWaitAgent?.enabled === false &&
      g.payload?.disableWaitAgent?.effective === false &&
      g.payload?.disableWaitAgent?.restartRequired === false &&
      g.payload?.disableWaitAgent?.agentsRestricted === 0,
    JSON.stringify(g.payload?.disableWaitAgent))

  const post = (body) => call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body })
  const onWait = await post({ disableWaitAgent: true })
  check('H POST disableWaitAgent=true → 200、落盘 true、enabled/effective/restartRequired 正确',
    onWait.status === 200 && readJson(enhFile).disableWaitAgent === true &&
      onWait.payload?.disableWaitAgent?.enabled === true &&
      onWait.payload?.disableWaitAgent?.effective === false &&
      onWait.payload?.disableWaitAgent?.restartRequired === true,
    JSON.stringify(onWait.payload?.disableWaitAgent))
  check('H POST 只落盘不改运行态（仍无 restrict 调用）',
    a1.calls.length === 0 && a2.calls.length === 0)

  const onBatch = await post({ batchToolCalls: true })
  check('H POST batchToolCalls=true → 200 且落盘',
    onBatch.status === 200 && readJson(enhFile).batchToolCalls === true,
    JSON.stringify(readJson(enhFile)))
  const offBatch = await post({ batchToolCalls: false })
  check('H POST batchToolCalls=false → 200 且落盘 false',
    offBatch.status === 200 && readJson(enhFile).batchToolCalls === false,
    JSON.stringify(readJson(enhFile)))
  const onAlias = await post({ enabled: true })
  check('H POST enabled=true（旧别名）→ 200 且落盘 batchToolCalls=true',
    onAlias.status === 200 && readJson(enhFile).batchToolCalls === true,
    JSON.stringify(readJson(enhFile)))

  const beforeBad = fs.readFileSync(enhFile, 'utf8')
  const empty = await post({})
  const badType = await post({ disableWaitAgent: 'yes' })
  check('H POST {} 与 disableWaitAgent=yes → 400',
    empty.status === 400 && badType.status === 400, `${empty.status}/${badType.status}`)
  check('H 非法 POST 未改文件', fs.readFileSync(enhFile, 'utf8') === beforeBad)

  const both = await post({ disableWaitAgent: true, enabled: false })
  check('H POST disableWaitAgent=true + enabled=false → 200 且两者都落盘',
    both.status === 200 && readJson(enhFile).disableWaitAgent === true &&
      readJson(enhFile).batchToolCalls === false,
    JSON.stringify(readJson(enhFile)))

  const st = await waitHealth(f, appliedAt, (h) => h.ok === true && h.total === 13)
  check('H /state health ok（总项数 13）',
    st.status === 200 && st.payload?.health?.ok === true && st.payload?.health?.total === 13,
    JSON.stringify(st.payload?.health))
}

// ================= I. restrict 抛错 =================
console.log('\n=== I. disableWaitAgent=true 但 restrict 抛错 ===')
{
  const root = tmpRoot('I')
  fs.writeFileSync(path.join(root, 'enhancements.json'),
    JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
  const a1 = makeFakeAgent('i1', { throwOnRestrict: true })
  const a2 = makeFakeAgent('i2', { throwOnRestrict: true })
  const f = makeFakeCtx({ agents: [a1] })
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('I restrict 抛错不外溢（apply 不抛）', threw === null, String(threw && threw.message))
  check('I 记忆 context 仍注册', f.contexts.length === 1)
  let createdThrew = null
  try { await f.handlers['agent/created']({ agent: a2, source: 'resume' }) } catch (e) { createdThrew = e }
  check('I agent/created 中 restrict 抛错不外溢（handler 正常 resolve）',
    createdThrew === null, String(createdThrew && createdThrew.message))
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('I GET enabled=true/effective=false/error 含 boom-restrict/restartRequired=false/agentsRestricted=0',
    g.status === 200 && g.payload?.disableWaitAgent?.enabled === true &&
      g.payload?.disableWaitAgent?.effective === false &&
      g.payload?.disableWaitAgent?.restartRequired === false &&
      String(g.payload?.disableWaitAgent?.error).includes('boom-restrict') &&
      g.payload?.disableWaitAgent?.agentsRestricted === 0,
    JSON.stringify(g.payload?.disableWaitAgent))
  const st = await waitHealth(f, appliedAt, (h) => Array.isArray(h.failed) && h.failed.includes('enhancement:disableWaitAgent'))
  check('I /state health ok=false，failed 含 enhancement:disableWaitAgent 且无核心项失败',
    st.status === 200 && st.payload?.health?.checked === true &&
      st.payload?.health?.ok === false &&
      st.payload?.health?.total === 13 &&
      Array.isArray(st.payload?.health?.failed) &&
      st.payload.health.failed.includes('enhancement:disableWaitAgent') &&
      coreFailed(st.payload.health).length === 0,
    JSON.stringify(st.payload?.health))
}

// ================= J. 失败后成功 sticky =================
console.log('\n=== J. restrict 失败后新 agent 成功仍保持 sticky ===')
{
  const root = tmpRoot('J')
  fs.writeFileSync(path.join(root, 'enhancements.json'),
    JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
  const aFail = makeFakeAgent('j-fail', { throwOnRestrict: true })
  const aGood = makeFakeAgent('j-good')
  const f = makeFakeCtx({ agents: [aFail, aGood] })
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('J apply 不抛错', threw === null, String(threw && threw.message))
  check('J 失败 agent 未挂上 mask、成功 agent 挂上 1 次',
    aFail.calls.length === 0 && aGood.calls.length === 1, `${aFail.calls.length}/${aGood.calls.length}`)
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('J 失败后 GET effective=false/error 含 boom/restartRequired=false/agentsRestricted=1',
    g.status === 200 && g.payload?.disableWaitAgent?.enabled === true &&
      g.payload?.disableWaitAgent?.effective === false &&
      g.payload?.disableWaitAgent?.restartRequired === false &&
      String(g.payload?.disableWaitAgent?.error).includes('boom-restrict') &&
      g.payload?.disableWaitAgent?.agentsRestricted === 1,
    JSON.stringify(g.payload?.disableWaitAgent))
  const aGood2 = makeFakeAgent('j-good2')
  let createdThrew = null
  try { await f.handlers['agent/created']({ agent: aGood2, source: 'resume' }) } catch (e) { createdThrew = e }
  check('J 后续 agent/created 不抛错且新 agent 挂上',
    createdThrew === null && aGood2.calls.length === 1, String(createdThrew && createdThrew.message))
  const g2 = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('J 成功不抹掉失败：effective 仍 false/error 仍在/agentsRestricted=2',
    g2.status === 200 && g2.payload?.disableWaitAgent?.effective === false &&
      String(g2.payload?.disableWaitAgent?.error).includes('boom-restrict') &&
      g2.payload?.disableWaitAgent?.agentsRestricted === 2,
    JSON.stringify(g2.payload?.disableWaitAgent))
  const st = await waitHealth(f, appliedAt, (h) => Array.isArray(h.failed) && h.failed.includes('enhancement:disableWaitAgent'))
  check('J /state health ok=false，failed 含 enhancement:disableWaitAgent 且无核心项失败',
    st.status === 200 && st.payload?.health?.ok === false &&
      st.payload?.health?.total === 13 &&
      Array.isArray(st.payload?.health?.failed) &&
      st.payload.health.failed.includes('enhancement:disableWaitAgent') &&
      coreFailed(st.payload.health).length === 0,
    JSON.stringify(st.payload?.health))
}

// ================= K. B6 读盘错误不覆盖 =================
console.log('\n=== K. enhancements.json 读盘错误（目录）不覆盖 ===')
{
  const root = tmpRoot('K')
  const enhFile = path.join(root, 'enhancements.json')
  fs.mkdirSync(enhFile, { recursive: true })
  const f = makeFakeCtx()
  let threw = null
  const appliedAt = Date.now()
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('K 读盘错误时 apply 不抛错', threw === null, String(threw && threw.message))
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('K 读盘错误 GET → 500',
    g.status === 500 && typeof g.payload?.error === 'string' && g.payload.error.length > 0,
    JSON.stringify(g.payload))
  const post = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { disableWaitAgent: true } })
  check('K B6：读盘错误 POST → 500（不拿默认配置覆盖）', post.status === 500, JSON.stringify(post.payload))
  check('K B6：enhancements.json 目录仍在且未被写',
    fs.existsSync(enhFile) && fs.statSync(enhFile).isDirectory())
  const st = await waitHealth(f, appliedAt, (h) => h.total === 13)
  check('K /state health 仍能跑完（checked=true，total=13）',
    st.status === 200 && st.payload?.health?.checked === true && st.payload?.health?.total === 13,
    JSON.stringify(st.payload?.health))
}

// ================= L. P1-3 atomicWrite 清 syncCache，等长写不回滚 =================
console.log('\n=== L. P1-3 等长 JSON + 同 mtime 下后续补丁不回滚前一个补丁 ===')
{
  const root = tmpRoot('L')
  const enhFile = path.join(root, 'enhancements.json')
  // 初始 true/false，任务 A 改成 false/true —— JSON.stringify 后字节数完全相等。
  fs.writeFileSync(enhFile, `${JSON.stringify({ version: 1, batchToolCalls: true, disableWaitAgent: false }, null, 2)}\n`)
  const initialSize = fs.statSync(enhFile).size
  const f = makeFakeCtx()
  const appliedAt = Date.now()
  apply(f.ctx, { root })
  const ep = '/api/dsh-memory/enhancements'
  // 把初始文件 mtime 固定为一个整秒（整数秒在 NTFS 100ns tick 与 float64 下都精确无舍入），
  // 再 GET 预热 syncCache，确保缓存里记的 mtimeMs 就是这个整秒对应的整毫秒。
  const FIXED_SEC = 1798000000
  fs.utimesSync(enhFile, FIXED_SEC, FIXED_SEC)
  const g0 = await call(f.routes, ep, { method: 'GET' })
  check('L 初始 GET 为 true/false', g0.status === 200 && g0.payload?.batchToolCalls?.enabled === true && g0.payload?.disableWaitAgent?.enabled === false, JSON.stringify(g0.payload))
  const cachedMtimeMs = fs.statSync(enhFile).mtimeMs
  check('L 前置条件：缓存记录的是精确整秒 mtimeMs',
    cachedMtimeMs === FIXED_SEC * 1000, `实际 mtimeMs=${cachedMtimeMs}`)

  const postA = await call(f.routes, ep, { method: 'POST', body: { batchToolCalls: false, disableWaitAgent: true } })
  const sizeAfterA = fs.statSync(enhFile).size
  // 强制把 mtime 设回同一个整秒，制造「同 size + 精确同 mtimeMs」的最恶劣缓存命中条件。
  // （注意：直接用带小数的原 mtimeMs 会因浮点舍入差几百纳秒，使测试靠 mtime 自然过期假绿，已实测 SURVIVED。）
  fs.utimesSync(enhFile, FIXED_SEC, FIXED_SEC)
  const mtimeMsAfter = fs.statSync(enhFile).mtimeMs
  check('L 前置条件：任务 A 后文件 mtimeMs 与 size 均和缓存完全一致',
    mtimeMsAfter === cachedMtimeMs && sizeAfterA === initialSize,
    `mtimeMs=${mtimeMsAfter} (want ${cachedMtimeMs}) size=${sizeAfterA}/${initialSize}`)
  check('L 任务 A 写出与初始字节数相同的 JSON',
    postA.status === 200 && sizeAfterA === initialSize && readJson(enhFile).disableWaitAgent === true && readJson(enhFile).batchToolCalls === false,
    `size ${initialSize}→${sizeAfterA}`)

  // 关键断言 1：同 size 同 mtime 下 GET 必须读到刚写的新值，而不是 syncCache 里的旧值
  const g1 = await call(f.routes, ep, { method: 'GET' })
  check('L 同 size+同 mtime 下 GET 立即反映任务 A（syncCache 已失效）',
    g1.status === 200 && g1.payload?.batchToolCalls?.enabled === false && g1.payload?.disableWaitAgent?.enabled === true,
    JSON.stringify(g1.payload))

  // 关键断言 2：只补丁 batchToolCalls:true，绝不能把任务 A 的 disableWaitAgent:true 洗回 false
  const postB = await call(f.routes, ep, { method: 'POST', body: { batchToolCalls: true } })
  const disk = readJson(enhFile)
  check('L 任务 B 单字段补丁不覆盖任务 A 的另一字段（不落旧缓存快照）',
    postB.status === 200 && disk.batchToolCalls === true && disk.disableWaitAgent === true,
    JSON.stringify(disk))

  const st = await waitHealth(f, appliedAt, (h) => h.total === 13)
  check('L /state health 正常（total=13）', st.status === 200 && st.payload?.health?.total === 13)
}

// ================= M. registrationErrors 故障注入 + agent/disposed 全文件守卫（2026-12-24 P3） =================
console.log('\n=== M. registrationErrors 运行时故障注入 + agent/disposed 全文件守卫 ===')
{
  // ---- M1：整个事件注册失败（attached=false 且 regErr 非空） ----
  const root1 = tmpRoot('M1')
  fs.writeFileSync(path.join(root1, 'enhancements.json'), JSON.stringify({ version: 1 }) + '\n')
  const f1 = makeFakeCtx({
    onThrow: (name) => (name === 'tools/result' ? new Error('boom-tools-result') : null),
  })
  let threw1 = null
  const appliedAt1 = Date.now()
  try { apply(f1.ctx, { root: root1 }) } catch (e) { threw1 = e }
  check('M1 tools/result 注册抛错不外溢（apply 不抛）', threw1 === null, String(threw1 && threw1.message))
  check('M1 记忆 context 仍注册', f1.contexts.length === 1, String(f1.contexts.length))
  check('M1 tools/result 未挂上 handler（attached=false）',
    f1.handlers['tools/result'] === undefined &&
      !f1.handlersAll.some((h) => h.event === 'tools/result'))
  const st1 = await waitHealth(f1, appliedAt1,
    (h) => h.checked === true && h.total === 13 && h.ok === false &&
      Array.isArray(h.failed) && h.failed.includes('event:tools/result'))
  const h1 = st1.payload?.health
  check('M1 /state health 200、checked、total=13、ok=false',
    st1.status === 200 && h1?.checked === true && h1.total === 13 && h1.ok === false,
    JSON.stringify(h1))
  check('M1 failed 恰含 event:tools/result，不误伤其它项',
    Array.isArray(h1?.failed) && h1.failed.length === 1 && h1.failed[0] === 'event:tools/result' &&
      !h1.failed.includes('event:session/event') &&
      !h1.failed.includes('event:agent/turn-stopping') &&
      !h1.failed.includes('event:agent/created') &&
      !h1.failed.includes('event:agent/pre-step') &&
      !h1.failed.includes('db:readable') &&
      !h1.failed.includes('enhancement:batchToolCalls') &&
      !h1.failed.includes('enhancement:disableWaitAgent'),
    JSON.stringify(h1?.failed))
  check('M1 registrationErrors 恰有一条 tools/result: boom-tools-result（成功事件未污染）',
    Array.isArray(h1?.registrationErrors) && h1.registrationErrors.length === 1 &&
      h1.registrationErrors[0] === 'tools/result: boom-tools-result',
    JSON.stringify(h1?.registrationErrors))
  check('M1 detail 含 FAIL event:tools/result: 原因',
    Array.isArray(h1?.detail) &&
      h1.detail.some((d) => typeof d === 'string' &&
        d.startsWith('FAIL event:tools/result: ') && d.includes('boom-tools-result')),
    JSON.stringify(h1?.detail))

  // ---- M2：同一事件部分 handler 注册失败（attached=true 但 regErr 非空 → 仍判失败） ----
  const root2 = tmpRoot('M2')
  fs.writeFileSync(path.join(root2, 'enhancements.json'), JSON.stringify({ version: 1 }) + '\n')
  const f2 = makeFakeCtx({
    onThrow: (name, _handler, callNo) => {
      if (name === 'session/event' && callNo === 2) return new Error('boom-partial-session-event')
      return null
    },
  })
  let threw2 = null
  const appliedAt2 = Date.now()
  try { apply(f2.ctx, { root: root2 }) } catch (e) { threw2 = e }
  check('M2 部分 handler 注册抛错不外溢（apply 不抛）', threw2 === null, String(threw2 && threw2.message))
  check('M2 记忆 context 仍注册', f2.contexts.length === 1, String(f2.contexts.length))
  const sessionOk2 = f2.events.filter((n) => n === 'session/event').length
  const sessionCalls2 = f2.onCalls['session/event'] || 0
  check('M2 前置：session/event 确实注册了多个 handler（>1），不许退化成 M1 的整事件缺失',
    sessionOk2 > 1,
    `成功=${sessionOk2} 尝试=${sessionCalls2}`)
  check('M2 session/event 仍 attached（仅第 2 次失败，其余成功）',
    f2.handlers['session/event'] !== undefined && sessionOk2 === sessionCalls2 - 1,
    `成功=${sessionOk2} 尝试=${sessionCalls2}`)
  const st2 = await waitHealth(f2, appliedAt2,
    (h) => h.checked === true && h.total === 13 && h.ok === false &&
      Array.isArray(h.failed) && h.failed.includes('event:session/event'))
  const h2 = st2.payload?.health
  check('M2 /state health 200、checked、total=13、ok=false',
    st2.status === 200 && h2?.checked === true && h2.total === 13 && h2.ok === false,
    JSON.stringify(h2))
  check('M2 failed 恰含 event:session/event（attached=true 但 regErr 非空仍判失败）',
    Array.isArray(h2?.failed) && h2.failed.length === 1 && h2.failed[0] === 'event:session/event',
    JSON.stringify(h2?.failed))
  check('M2 registrationErrors 恰有 session/event: boom-partial-session-event',
    Array.isArray(h2?.registrationErrors) && h2.registrationErrors.length === 1 &&
      h2.registrationErrors[0] === 'session/event: boom-partial-session-event',
    JSON.stringify(h2?.registrationErrors))
  check('M2 detail 含 FAIL event:session/event: 原因',
    Array.isArray(h2?.detail) &&
      h2.detail.some((d) => typeof d === 'string' &&
        d.startsWith('FAIL event:session/event: ') && d.includes('boom-partial-session-event')),
    JSON.stringify(h2?.detail))

  // ---- M3：全文件 agent/disposed 禁用守卫 + PROBE 12 内存变异自证 ----
  const indexSrc = fs.readFileSync(path.join(REPO, 'index.js'), 'utf8')

  // 扫描器自证：注释里的假调用不许命中；真实调用（含正则里带引号的干扰）必须命中。
  check('M3 扫描器自证：safeOn 注册能命中（不是恒返回 []）',
    findAgentDisposedRegistrations("safeOn('agent/disposed', () => {})").length === 1)
  check('M3 扫描器自证：ctx.on / ctx?.on?. 与双引号变体能命中',
    findAgentDisposedRegistrations('ctx.on("agent/disposed", h)').length === 1 &&
      findAgentDisposedRegistrations("ctx?.on?.('agent/disposed', h)").length === 1)
  check('M3 扫描器自证：注释里的文本不误报（行注释 / 块注释）',
    findAgentDisposedRegistrations("// safeOn('agent/disposed', () => {})\n/* ctx.on('agent/disposed', h) */").length === 0)
  check('M3 扫描器自证：正则字符类里的引号不干扰后续真实注册识别',
    findAgentDisposedRegistrations("replace(/^[\"'`\\s]+$/g, '')\nsafeOn('agent/disposed', () => {})").length === 1)

  const cleanHits = findAgentDisposedRegistrations(indexSrc)
  check('M3 全文件扫描 index.js：agent/disposed 注册数为 0（不止 waitMountSegment）',
    cleanHits.length === 0, JSON.stringify(cleanHits))

  // 按 selfcheck-enhancements.mjs 的方式切旧段，复现它的盲区。
  const waitMountStart = indexSrc.indexOf('const disableWaitAgentAtMount')
  const waitMountEnd = waitMountStart >= 0 ? indexSrc.indexOf('// ---- L0 注入层', waitMountStart) : -1
  const waitMountSegment = waitMountStart >= 0 && waitMountEnd > waitMountStart
    ? indexSrc.slice(waitMountStart, waitMountEnd) : ''
  check('M3 前置：旧 waitMountSegment 切片非空',
    waitMountSegment.length > 0, `start=${waitMountStart} end=${waitMountEnd}`)

  // 变异锚点：放在 L0 注入层（= 旧切片终点）之后、原 apply 后半段，能引用 disableWaitAgentAtMount。
  const probeAnchor = "  ctx.effect(() => {\n    const dispose = ctx.systemPrompt.context({"
  const anchorCount = indexSrc.split(probeAnchor).length - 1
  check('M3 变异锚点唯一（避免改错位置）', anchorCount === 1, `匹配 ${anchorCount} 处`)
  const insertAt = anchorCount === 1 ? indexSrc.indexOf(probeAnchor) : -1
  check('M3 变异位置明确在旧 waitMountSegment 之外（> 切片终点）',
    insertAt > waitMountEnd && waitMountEnd > waitMountStart,
    `insertAt=${insertAt} waitMountEnd=${waitMountEnd}`)
  let mutatedSrc = ''
  if (anchorCount === 1 && insertAt > waitMountEnd) {
    const probeLine =
      "  // PROBE 12（测试内内存变异）：模拟在旧切片之外把 agent/disposed 监听加回来\n" +
      "  if (disableWaitAgentAtMount) { safeOn('agent/disposed', () => {}) }\n"
    mutatedSrc = indexSrc.slice(0, insertAt) + probeLine + indexSrc.slice(insertAt)
    check('M3 变异：字符串确实改变', mutatedSrc !== indexSrc && mutatedSrc.length > indexSrc.length)

    // 旧判据（selfcheck-enhancements.mjs 的 waitMountSegment + !includes("safeOn('agent/disposed'")）仍抓不到。
    // 注意：干净源码的旧切片里本来就有一处 `agent/disposed` 字样（第 5190 行注释），
    // 所以旧判据查的是 `safeOn('agent/disposed'` 而非裸词；这里复刻同一判据，避免把注释误当注册。
    const mutWaitMountStart = mutatedSrc.indexOf('const disableWaitAgentAtMount')
    const mutWaitMountEnd = mutWaitMountStart >= 0 ? mutatedSrc.indexOf('// ---- L0 注入层', mutWaitMountStart) : -1
    const mutWaitMountSegment = mutWaitMountStart >= 0 && mutWaitMountEnd > mutWaitMountStart
      ? mutatedSrc.slice(mutWaitMountStart, mutWaitMountEnd) : ''
    check('M3 PROBE 12：旧 waitMountSegment 切片判据在变异源码上仍绿（盲区真实存在）',
      mutWaitMountSegment.length > 0 &&
        !mutWaitMountSegment.includes("safeOn('agent/disposed'") &&
        findAgentDisposedRegistrations(mutWaitMountSegment).length === 0,
      `切片长度=${mutWaitMountSegment.length}`)
    const waitMountEndLine = indexSrc.slice(0, waitMountEnd).split('\n').length
    const mutatedHits = findAgentDisposedRegistrations(mutatedSrc)
    check('M3 PROBE 12：新全文件扫描抓红（命中 ≥ 1 且在旧切片之后）',
      mutatedHits.length >= 1 && mutatedHits.every((h) => h.line > waitMountEndLine),
      JSON.stringify(mutatedHits))

    // 运行时行为自证：把变异源码复制到临时目录（不碰仓库文件），真调 apply()，
    // 开启 disableWaitAgent 时假 ctx 的 events 必须出现 'agent/disposed'。
    const copyDir = tmpRoot('M3-copy')
    for (const ent of fs.readdirSync(REPO)) {
      if (ent === 'index.js') continue
      if (ent.endsWith('.mjs') || ent === 'package.json') {
        fs.copyFileSync(path.join(REPO, ent), path.join(copyDir, ent))
      }
    }
    fs.writeFileSync(path.join(copyDir, 'index.js'), mutatedSrc, 'utf8')
    const probeRoot = tmpRoot('M3-probe-root')
    fs.writeFileSync(path.join(probeRoot, 'enhancements.json'),
      JSON.stringify({ version: 1, disableWaitAgent: true }) + '\n')
    let probeThrew = null
    const pf = makeFakeCtx({ agents: [] })
    try {
      const probeMod = await import(
        pathToFileURL(path.join(copyDir, 'index.js')).href + '?probe12=' + Date.now()
      )
      probeMod.apply(pf.ctx, { root: probeRoot })
    } catch (e) { probeThrew = e }
    check('M3 PROBE 12 运行时副本：apply 不抛、开启 disableWaitAgent 时 events 出现 agent/disposed',
      probeThrew === null &&
        pf.events.includes('agent/disposed') &&
        typeof pf.handlers['agent/disposed'] === 'function',
      `threw=${String(probeThrew && probeThrew.message)} events=${JSON.stringify(pf.events.filter((n) => n === 'agent/disposed'))}`)
  } else {
    check('M3 PROBE 12：无法唯一锚定变异位置，后续变异自证不执行', false,
      `anchorCount=${anchorCount} insertAt=${insertAt} waitMountEnd=${waitMountEnd}`)
  }
}

console.log(`\n──────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) { console.log('失败项：'); for (const b of bad) console.log('  - ' + b) }
try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
process.exit(fail === 0 ? 0 : 1)
