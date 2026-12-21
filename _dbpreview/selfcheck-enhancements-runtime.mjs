/**
 * 增强功能（第 9 页签 + 工具并发调用提示段）的运行时回归（2026-12-22 并入，源自 12-18 临时验证脚本）。
 *
 * 与 `selfcheck-enhancements.mjs` 分工：那个是纯逻辑 + 源码级 + 故障注入；本脚本用假 ctx
 * **真调 `apply()` 与真实路由 handler**，覆盖 A–F 六个场景：
 *   A 开启 / B 关闭 / C 缺文件 / D 坏 JSON / E 缺 systemPrompt.section / F section 注册抛错；
 * 每个场景都断言「记忆注入 context 仍注册」与 `/state` health，防止增强功能影响记忆插件。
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
    on: (name, handler) => { events.push(name); return noop },
    effect: (factory) => {
      const d = typeof factory === 'function' ? factory() : undefined
      if (typeof d === 'function') lifeDisposers.push(d)
      return noop
    },
    get: () => undefined,
    inject: (names, cb) => {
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
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: undefined,
  }
  return { ctx, routes, sections, contexts, lifeDisposers, sectionDisposed, contextDisposed, events }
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
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }

// ================= A. enabled=true =================
console.log('\n=== A. 装载时 enabled=true（含未知键） ===')
{
  const root = tmpRoot('A')
  const enhFile = path.join(root, 'enhancements.json')
  fs.writeFileSync(enhFile, JSON.stringify({ version: 1, batchToolCalls: true, future: { x: 1 } }, null, 2) + '\n')
  const f = makeFakeCtx()
  let threw = null
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('A apply 不抛错', threw === null, String(threw && threw.message))
  check('A 注册了 1 个 section', f.sections.length === 1, String(f.sections.length))
  const sec = f.sections[0] || {}
  check('A section name=order=text 正确',
    sec.name === 'fatfish:batch-tool-calls' && sec.order === 9500 && sec.text === BATCH_TOOL_CALLS_TEXT)
  check('A section 文本不含 mem-log 标记', !String(sec.text || '').includes('mem-log'))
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
  let st
  for (let i = 0; i < 120; i++) { st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' }); if (st.payload?.health?.checked === true) break; await new Promise((r) => setTimeout(r, 50)) }
  check('A /state health ok（记忆插件健康）',
    st.status === 200 && st.payload?.health?.ok === true && Array.isArray(st.payload?.health?.failed) && st.payload.health.failed.length === 0,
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
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('E 不抛错', threw === null, String(threw && threw.message))
  check('E 未注册 section', f.sections.length === 0)
  check('E 记忆 context 仍注册（不影响记忆插件）', f.contexts.length === 1)
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('E GET enabled=true/effective=false/restartRequired=true/sectionError 非空',
    g.status === 200 && g.payload?.batchToolCalls?.enabled === true &&
      g.payload?.batchToolCalls?.effective === false &&
      g.payload?.batchToolCalls?.restartRequired === true &&
      typeof g.payload?.sectionError === 'string' && g.payload.sectionError.length > 0,
    JSON.stringify(g.payload))
  let st
  for (let i = 0; i < 120; i++) { st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' }); if (st.payload?.health?.checked === true) break; await new Promise((r) => setTimeout(r, 50)) }
  check('E /state health 仍 ok（记忆插件健康）', st.status === 200 && st.payload?.health?.ok === true,
    JSON.stringify(st.payload?.health))
}

// ================= F. section 注册抛错 =================
console.log('\n=== F. enabled=true 但 section 注册抛错 ===')
{
  const root = tmpRoot('F')
  fs.writeFileSync(path.join(root, 'enhancements.json'), JSON.stringify({ version: 1, batchToolCalls: true }) + '\n')
  const f = makeFakeCtx({ sectionThrows: true })
  let threw = null
  try { apply(f.ctx, { root }) } catch (e) { threw = e }
  check('F 注册抛错不外溢（apply 不抛）', threw === null, String(threw && threw.message))
  check('F 记忆 context 仍注册', f.contexts.length === 1)
  const g = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
  check('F GET effective=false/restartRequired=true/sectionError 含 boom',
    g.status === 200 && g.payload?.batchToolCalls?.effective === false &&
      g.payload?.batchToolCalls?.restartRequired === true &&
      String(g.payload?.sectionError).includes('boom-section'),
    JSON.stringify(g.payload))
  let st
  for (let i = 0; i < 120; i++) { st = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' }); if (st.payload?.health?.checked === true) break; await new Promise((r) => setTimeout(r, 50)) }
  check('F /state health 仍 ok', st.status === 200 && st.payload?.health?.ok === true,
    JSON.stringify(st.payload?.health))
}

console.log(`\n──────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) { console.log('失败项：'); for (const b of bad) console.log('  - ' + b) }
try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
process.exit(fail === 0 ? 0 : 1)
