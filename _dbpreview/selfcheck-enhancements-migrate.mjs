/**
 * 增强功能的根目录迁移回归（2026-12-22 并入，源自 12-18 临时验证脚本）。
 *
 * 守 `root/move` 时 `enhancements.json` 随根迁移、迁移后 GET/POST 指向新根、
 * 手工改盘后读盘缓存失效、以及迁移后 `/state` health 仍 ok（M0–M5）。
 * ⚠️ 在 import 插件前把 USERPROFILE / HOME 指到临时目录；全程只用临时根，不碰真实记忆根。
 * 不需要 DSH 在跑。
 *
 * 用法：node _dbpreview/selfcheck-enhancements-migrate.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-enhance-migrate-'))
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../dsh-fatfishdream-memory')
const { apply } = await import(pathToFileURL(path.join(REPO, 'index.js')).href)

let pass = 0, fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else { fail++; bad.push(label + (detail ? ' — ' + detail : '')); console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`) }
}
const noop = () => {}
function makeFakeCtx() {
  const routes = [], sections = [], contexts = []
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => { const d = typeof factory === 'function' ? factory() : undefined; return noop },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger }
      if (names.includes('webServer')) injected.webServer = { register: (r) => { routes.push(r); return noop }, getOrigin: () => 'http://127.0.0.1:7859' }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      cb(injected)
      return noop
    },
    systemPrompt: {
      context: (c) => { contexts.push(c); return noop },
      section: (s) => { sections.push(s); return noop },
    },
    fiber: undefined,
  }
  return { ctx, routes, sections, contexts }
}
function makeReq({ method = 'GET', body = undefined } = {}) {
  const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
  return { method, headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1' }, async *[Symbol.asyncIterator]() { if (buf.length) yield buf } }
}
function makeRes() {
  const out = { status: null, payload: null }
  return { out, res: { writeHead(s, h) { out.status = s }, end(t) { try { out.payload = JSON.parse(t) } catch { out.payload = { raw: String(t) } } } } }
}
async function call(routes, p, opts) {
  const route = routes.find((r) => r.path === p)
  const { out, res } = makeRes()
  await route.handler(makeReq(opts), res)
  return out
}
async function waitFor(cond, ms = 8000, step = 50) { const until = Date.now() + ms; while (Date.now() < until) { if (cond()) return true; await new Promise((r) => setTimeout(r, step)) } return cond() }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }

const root = path.join(TMP, 'old-root')
fs.mkdirSync(root, { recursive: true })
const enhOld = path.join(root, 'enhancements.json')
fs.writeFileSync(enhOld, JSON.stringify({ version: 1, batchToolCalls: true, future: { keep: 42 } }, null, 2) + '\n')
const f = makeFakeCtx()
apply(f.ctx, { root })
const layoutDone = await waitFor(() => fs.existsSync(path.join(root, 'policy.md')) && fs.existsSync(path.join(root, 'state.json')))
check('M0 布局初始化完成', layoutDone)
check('M0 section 已注册', f.sections.length === 1)

// 手动改文件：mtime 失效验证（不重启，section 仍是旧值）
const enhTextBefore = fs.readFileSync(enhOld, 'utf8')
await new Promise((r) => setTimeout(r, 30))
fs.writeFileSync(enhOld, JSON.stringify({ version: 1, batchToolCalls: false, future: { keep: 42 } }, null, 2) + '\n')
const gManual = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
check('M1 手工改 enhancements.json 后 GET 立即反映（读盘缓存失效）',
  gManual.status === 200 && gManual.payload?.batchToolCalls?.enabled === false &&
    gManual.payload?.batchToolCalls?.effective === true && gManual.payload?.batchToolCalls?.restartRequired === true,
  JSON.stringify(gManual.payload))
// 改回 true，作为迁移携带值
fs.writeFileSync(enhOld, enhTextBefore)

const newRoot = path.join(TMP, 'new-root')
const move = await call(f.routes, '/api/dsh-memory/root/move', { method: 'POST', body: { root: newRoot } })
check('M2 root/move 成功', move.status === 200 && move.payload?.ok === true, JSON.stringify(move.payload).slice(0, 200))
check('M2 enhancements.json 已随根迁移到新根', fs.existsSync(path.join(newRoot, 'enhancements.json')))
check('M2 新根 enhancements.json 与旧内容逐字节一致',
  fs.existsSync(path.join(newRoot, 'enhancements.json')) && fs.readFileSync(path.join(newRoot, 'enhancements.json'), 'utf8') === enhTextBefore)
const gAfter = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'GET' })
check('M3 迁移后 GET 仍正常（enabled=true/effective=true/restartRequired=false）',
  gAfter.status === 200 && gAfter.payload?.batchToolCalls?.enabled === true &&
    gAfter.payload?.batchToolCalls?.effective === true && gAfter.payload?.batchToolCalls?.restartRequired === false,
  JSON.stringify(gAfter.payload))
const pAfter = await call(f.routes, '/api/dsh-memory/enhancements', { method: 'POST', body: { enabled: false } })
check('M4 迁移后 POST 写到新根',
  pAfter.status === 200 && readJson(path.join(newRoot, 'enhancements.json')).batchToolCalls === false &&
    readJson(path.join(newRoot, 'enhancements.json')).future?.keep === 42)
check('M4 旧根文件未被继续写入（仍是 true）', readJson(enhOld).batchToolCalls === true)
const st = await (async () => { let s; for (let i = 0; i < 120; i++) { s = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' }); if (s.payload?.health?.checked === true) break; await new Promise((r) => setTimeout(r, 50)) } return s })()
check('M5 迁移后 /state health ok（记忆插件健康）', st.status === 200 && st.payload?.health?.ok === true, JSON.stringify(st.payload?.health))

console.log(`\n──────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) { console.log('失败项：'); for (const b of bad) console.log('  - ' + b) }
try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {}
process.exit(fail === 0 ? 0 : 1)
