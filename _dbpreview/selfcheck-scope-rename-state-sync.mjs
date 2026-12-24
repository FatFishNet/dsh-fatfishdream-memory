/**
 * 自检：/scope/rename 的 state.json 同步失败必须显式报错（HTTP 500 partial），不许 200 假成功
 */

/**
 * 背景（2026-12-24 P1-2，审计实证）：
 *   `/scope/rename` 先在 SQLite 事务里 `renameScope` 提交，再 `store.serialize` 同步 `state.json`。
 *   原实现在 state 同步 catch 里只 `logger.warn`，随后照常返回 `200 { ok:true, stateSynced:null }`；
 *   GUI（client.js doRename）看到 `r.ok` 就显示「已改名 / 已合并」，且「stateSynced 为空时不提示」，
 *   继续打印「下一条消息就会读到新名字」。结果库里 scope 已是新名、state.json 还指旧 scope，
 *   表现成「项目记忆静默消失」。
 *
 * 本脚本锁定：
 *   ① 正常改名：200 ok:true，state.json 映射同步更新（stateSynced 非空）；
 *   ② state.json 变成目录导致读写失败：返回 HTTP 500、`ok:false`、`partial:true`、`renamed:true`、
 *      `stateSynced:null`、`stateSyncError` 非空、error 提到 state.json，且库里确实已改名；
 *   ③ client.js doRename 对 `r.partial === true` 走独立红字分支（不 set 成功 wsResult、刷新列表），
 *      且成功卡片里的「下一条消息就会读到新名字」保证语只在 stateSynced 非空时出现；
 *   ④ 自证：内存里把新判据改坏后，③ 的谓词必须变红。
 *
 * ⚠️ 在 import 插件前把 USERPROFILE / HOME 指到临时目录，避免 apply() 改真实记忆根指针；
 * 所有库与 state.json 都在系统临时目录，绝不碰真实记忆目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rename-state-sync-'))
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO_ROOT, 'dsh-fatfishdream-memory')
const { apply, createStore } = await import(pathToFileURL(path.join(PKG_DIR, 'index.js')).href)

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else { fail++; bad.push(label); console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`) }
}
const noop = () => {}

function makeFakeCtx() {
  const routes = []
  const sections = []
  const contexts = []
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => { try { const d = typeof factory === 'function' ? factory() : undefined; return typeof d === 'function' ? d : noop } catch { return noop } },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger, get: ctx.get }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (r) => { routes.push(r); return noop },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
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

function makeReq({ method = 'GET', headers = {}, body = undefined, urlPath = '' } = {}) {
  const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return {
    method,
    url: urlPath || '/',
    headers: { host: '127.0.0.1:7859', origin: 'http://127.0.0.1:7859', 'x-dsh-memory-intent': '1', ...headers },
    async *[Symbol.asyncIterator]() { if (buf.length) yield buf },
  }
}
function makeRes() {
  const out = { status: null, payload: null }
  return {
    out,
    res: {
      writeHead(status) { out.status = status },
      end(text) { try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } } },
    },
  }
}
async function call(routes, routePath, opts = {}) {
  const route = routes.find((r) => r.path === routePath)
  if (!route) throw new Error('route not captured: ' + routePath)
  const { out, res } = makeRes()
  await route.handler(makeReq(opts), res)
  return out
}

/** client.js 对 partial 响应的 UI 分支是否守住了「红字 + 清掉旧成功卡 + 刷新列表」。 */
function checkClientPartialHandling(clientSrc) {
  const failures = []
  const doAt = clientSrc.indexOf('const doRename = async () => {')
  if (doAt < 0) { failures.push('找不到 doRename'); return failures }
  const nextFn = clientSrc.indexOf('const armCleanup = async () => {', doAt)
  const seg = nextFn > doAt ? clientSrc.slice(doAt, nextFn) : clientSrc.slice(doAt, doAt + 4000)
  const branchAt = seg.indexOf('r.partial === true')
  if (branchAt < 0) { failures.push('doRename 缺 r.partial === true 分支'); return failures }
  const branchSeg = seg.slice(branchAt)
  if (!/kind:\s*'err'/.test(branchSeg)) failures.push('partial 分支未设置 err 提示')
  if (!/setWsResult\(null\)/.test(branchSeg)) failures.push('partial 分支未清空 wsResult（避免显示成功卡片）')
  if (!/void load\(\)/.test(branchSeg) || !/setWsScopes/.test(branchSeg)) failures.push('partial 分支未刷新列表/下拉')
  // 成功卡片里「下一条消息就会读到新名字」必须条件化（stateSynced 非空才敢说）
  const okCardAt = clientSrc.indexOf('wsResult.stateSynced')
  const promiseText = '注入层每轮都重新解析 scope（无会话级缓存），所以这个会话的下一条消息就会读到新名字下的记忆'
  if (okCardAt < 0) failures.push('找不到 wsResult.stateSynced 卡片')
  const promiseAt = clientSrc.indexOf(promiseText)
  if (promiseAt < 0) failures.push('找不到 stateSynced 条件保证语')
  else {
    const beforePromise = clientSrc.slice(promiseAt - 80, promiseAt)
    if (!beforePromise.includes('wsResult.stateSynced')) failures.push('保证语没有受 stateSynced 条件约束')
  }
  return failures
}

const root = path.join(TMP, 'mem-root')
fs.mkdirSync(root, { recursive: true })
const stateFile = path.join(root, 'state.json')

// 先用 createStore 建布局，并注册一个目录名 key='OldScope' 的项目映射
const s0 = createStore({ root })
await s0.ensureLayout()
const projCwd = path.join(TMP, 'OldScope')
fs.mkdirSync(projCwd, { recursive: true })
await s0.registerProject(projCwd)
check('准备：registerProject 写入 state.json 项目 OldScope',
  fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).projects?.OldScope !== undefined)

const f = makeFakeCtx()
apply(f.ctx, { root })
const renamePath = '/api/dsh-memory/scope/rename'
const logPath = '/api/dsh-memory/log'

// 种 1 条 OldScope 流水，确保 renameScope 有真实行可迁
const seed1 = await call(f.routes, logPath, { method: 'POST', body: { text: '改名同步种子一', scope: 'OldScope', topic: '开发日志' } })
check('准备：/log 种入 OldScope 流水成功', seed1.status === 200 && seed1.payload?.ok === true, JSON.stringify(seed1))

// ── ① 正常路径：200 + state.json 同步更新 ──
const okRename = await call(f.routes, renamePath, { method: 'POST', body: { from: 'OldScope', to: 'NewScope' } })
const stAfterOk = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
check('正常改名返回 200 ok:true', okRename.status === 200 && okRename.payload?.ok === true, JSON.stringify(okRename.payload?.error ?? okRename.status))
check('正常改名返回 stateSynced 且 state.json 已指向 NewScope',
  okRename.payload?.stateSynced?.key === 'OldScope' &&
    okRename.payload?.stateSynced?.scope === 'NewScope' &&
    stAfterOk.projects?.OldScope?.scope === 'NewScope',
  JSON.stringify({ stateSynced: okRename.payload?.stateSynced, entry: stAfterOk.projects?.OldScope }))

// ── ② 失败路径：state.json 变成目录（真实 EISDIR）→ 500 partial ──
// 先种一条 SecondOld 流水，并把 state.json 里的映射改成指向 SecondOld
const seed2 = await call(f.routes, logPath, { method: 'POST', body: { text: '改名同步种子二', scope: 'SecondOld', topic: '开发日志' } })
check('准备：/log 种入 SecondOld 流水成功', seed2.status === 200 && seed2.payload?.ok === true)
const rawState = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
rawState.projects.OldScope.scope = 'SecondOld'
fs.writeFileSync(stateFile, JSON.stringify(rawState, null, 2) + '\n', 'utf8')
fs.unlinkSync(stateFile)
fs.mkdirSync(stateFile) // 目录路径：readState 会抛 EISDIR，不会被当坏 JSON 隔离

const failRename = await call(f.routes, renamePath, { method: 'POST', body: { from: 'SecondOld', to: 'SecondNew' } })
check('P1-2 核心：state 同步失败返回 HTTP 500（不再是 200 假成功）',
  failRename.status === 500, `实际 status=${failRename.status} body=${JSON.stringify(failRename.payload)?.slice(0, 200)}`)
check('P1-2 核心：响应带 partial:true / renamed:true / ok:false',
  failRename.payload?.ok === false && failRename.payload?.partial === true && failRename.payload?.renamed === true,
  JSON.stringify(failRename.payload))
check('P1-2 核心：stateSynced 为 null、stateSyncError 非空、error 提到 state.json',
  failRename.payload?.stateSynced === null &&
    typeof failRename.payload?.stateSyncError === 'string' &&
    failRename.payload.stateSyncError.length > 0 &&
    String(failRename.payload?.error ?? '').includes('state.json'),
  JSON.stringify({ stateSynced: failRename.payload?.stateSynced, error: failRename.payload?.error }))

// 直接查库验证「数据库已改名」与响应 renamed:true 一致
const qNew = await call(f.routes, '/api/dsh-memory/entries', { method: 'GET', urlPath: '/api/dsh-memory/entries?table=logs&scope=SecondNew', headers: {} })
const qOld = await call(f.routes, '/api/dsh-memory/entries', { method: 'GET', urlPath: '/api/dsh-memory/entries?table=logs&scope=SecondOld', headers: {} })
check('P1-2 核对：库里 SecondNew 有数据、SecondOld 已归零（partial 语义真实）',
  (qNew.payload?.total ?? qNew.payload?.rows?.length ?? 0) >= 1 && (qOld.payload?.total ?? qOld.payload?.rows?.length ?? 1) === 0,
  JSON.stringify({ new: qNew.payload?.total, old: qOld.payload?.total, s1: qNew.status, s2: qOld.status }))

// ── ③ 客户端源码判据 ──
const clientSrc = fs.readFileSync(path.join(PKG_DIR, 'client.js'), 'utf8')
const clientErrs = checkClientPartialHandling(clientSrc)
check('client.js doRename partial 分支与成功卡片条件保证语齐备', clientErrs.length === 0, clientErrs.join(' | '))

// ── ④ 自证：内存中改坏 client 源码，谓词必须抓出失败 ──
const mutClient = clientSrc.replace('r.partial === true', 'r.partial === false')
check('自证锚点（client r.partial 分支）替换前后确实不同', mutClient !== clientSrc)
const mutErrs = checkClientPartialHandling(mutClient)
check('自证：把 r.partial 分支改坏后谓词变红', mutErrs.length > 0, '变异未被抓到')

try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
console.log(`\n──────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) { console.log('失败项：' + bad.join(' / ')) }
process.exit(fail === 0 ? 0 : 1)
