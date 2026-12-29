/**
 * A12 回归：`/scope/rename` 的 state.json 同步必须按**有效 scope** 枚举所有项目。
 *
 * 背景（2026-12-27 代码审计 A12）：
 *   旧实现按键名优先找**一个**命中（`projects[from]` → `projects[to]` → 第一个
 *   `.scope === from` 就 `break`），cleanup 还按 `other === from` / `o.scope === to`
 *   删条目。三个真实故障：
 *     ① 多个目录共用同一 scope 时只改一个，其余仍指旧 scope；
 *     ② `key === from` 是另一个真实占用者时被优先改写/误删；
 *     ③ 改名到已有 scope（合并）时把目标项目登记删掉。
 *   现改为复用真实 `collectProjectsForScope(projects, from)` 枚举全部命中逐个改；
 *   键保持目录名不动；仅 `key === to` 时删冗余 `.scope`；不删任何有效登记。
 *
 * 本脚本行为级验证（真实 apply() + 真实 `/scope/rename` handler + 真实
 * `collectProjectsForScope`；临时内存/临时目录 DB，绝不碰真实记忆根）：
 *   ① 多项目共用同一 scope；② 键名撞 scope；③ 改名到已有 scope（合并）；
 *   ④ key===to 删冗余 `.scope`；⑤ cleanup 不误删有效登记；
 *   ⑥ stateSynced 兼容（key/scope + keys）；⑦ 无关联项目时 state 不变。
 *   变异自证：临时目录源码副本注入 4 种旧缺陷，每个红 ≥1，finally 清理且 0 `.mutbak`。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a12-scope-rename-state-'))
// 与 selfcheck-scope-rename-state-sync.mjs 同口径：apply() 选址不碰真实 USERPROFILE
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.join(path.resolve(HERE, '..'), 'dsh-fatfishdream-memory')
const PROD_INDEX = path.join(PKG_DIR, 'index.js')
const RENAME_PATH = '/api/dsh-memory/scope/rename'
const LOG_PATH = '/api/dsh-memory/log'

let pass = 0
let fail = 0
const failed = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    failed.push(label)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}
function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
const noop = () => {}

function makeFakeCtx() {
  const routes = []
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
          register: (r) => { routes.push(r); return noop },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      cb(injected)
      return noop
    },
    systemPrompt: { context: () => noop, section: () => noop },
    fiber: undefined,
  }
  return { ctx, routes }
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

/** 临时目录源码副本（含真实 db-store.mjs / scope-delete.mjs），仅变异自证用。 */
const VARIANT_ROOT = path.join(TMP, 'variants')
fs.mkdirSync(VARIANT_ROOT, { recursive: true })
let variantSeq = 0
function makeVariant(mutate, label) {
  const dir = path.join(VARIANT_ROOT, `v${++variantSeq}-${label}`)
  fs.cpSync(PKG_DIR, dir, { recursive: true })
  if (mutate) {
    const p = path.join(dir, 'index.js')
    const src = fs.readFileSync(p, 'utf8')
    const next = mutate(src)
    if (next === src) throw new Error('变异锚点未命中：' + label)
    fs.writeFileSync(p, next, 'utf8')
  }
  return dir
}

const SYNC_START = '                // 有效 scope === from 的全部条目（含缺省跟随键、键===to 的反向映射）'
const SYNC_END = '              })\n            } catch (error) {\n              // 2026-12-24 修（P1-2）'
function replaceSync(src, replacement) {
  const a = src.indexOf(SYNC_START)
  const b = src.indexOf(SYNC_END, a)
  if (a < 0 || b < 0) throw new Error('A12 state 同步块锚点未命中')
  return src.slice(0, a) + replacement + '\n' + src.slice(b)
}

const FIXED_CORE = `                const syncedKeys = []
                for (const key of collectProjectsForScope(projects, from).keys) {
                  const entry = projects[key]
                  if (!entry || typeof entry !== 'object') continue
                  if (key === to) {
                    delete entry.scope
                  } else {
                    entry.scope = to
                  }
                  syncedKeys.push(key)
                }
                if (syncedKeys.length === 0) return
                await store.writeState(st)
                const primary = syncedKeys.find((k) => k !== to) ?? syncedKeys[0]
                stateSynced = { key: primary, scope: primary === to ? null : to, keys: syncedKeys }`

function mutateSingleKeyBreak(src) {
  return replaceSync(src, `                const keys = collectProjectsForScope(projects, from).keys
                if (keys.length === 0) return
                const key = keys[0]
                const entry = projects[key]
                if (key === to) delete entry.scope
                else entry.scope = to
                await store.writeState(st)
                stateSynced = { key, scope: key === to ? null : to, keys: [key] }`)
}
function mutateFromPriority(src) {
  return replaceSync(src, `                const found = collectProjectsForScope(projects, from).keys
                const syncedKeys = projects[from] !== undefined
                  ? [from, ...found.filter((k) => k !== from)]
                  : found
                for (const key of syncedKeys) {
                  const entry = projects[key]
                  if (!entry || typeof entry !== 'object') continue
                  if (key === to) delete entry.scope
                  else entry.scope = to
                }
                if (syncedKeys.length === 0) return
                await store.writeState(st)
                const primary = syncedKeys.find((k) => k !== to) ?? syncedKeys[0]
                stateSynced = { key: primary, scope: primary === to ? null : to, keys: syncedKeys }`)
}
function mutateCleanupMisdelete(src) {
  return replaceSync(src, FIXED_CORE.replace('                await store.writeState(st)', `                for (const other of new Set([from, to])) {
                  if (projects[other] !== undefined) {
                    const o = projects[other]
                    if (o && (o.scope === from || o.scope === to || other === from)) delete projects[other]
                  }
                }
                await store.writeState(st)`))
}
function mutateKeepRedundantScope(src) {
  return replaceSync(src, FIXED_CORE.replace('delete entry.scope', 'entry.scope = to'))
}

// ── 场景定义 ────────────────────────────────────────────────────────────────
const P = (name, scope, extra = {}) => ({
  name,
  dir: `D:\\ws\\${name}`,
  cwd: `D:\\ws\\${name}`,
  ...(scope !== undefined ? { scope } : {}),
  ...extra,
})

const SCENARIOS = [
  {
    id: 'shared-scope',
    label: '① 多项目共用同一 scope',
    seedScopes: ['OldScope'],
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      dirA: P('dirA', 'OldScope', { createdAt: 't1' }),
      dirB: P('dirB', 'OldScope', { createdAt: 't2' }),
      other: P('other', 'Unrelated', { createdAt: 't3' }),
      plain: P('plain', undefined, { createdAt: 't4' }),
    } },
  },
  {
    id: 'key-collides-with-from',
    label: '② 键名撞 scope（key===from 是真实占用者）',
    seedScopes: ['OldScope'],
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      OldScope: P('OldScope', 'CompletelyDifferent', { createdAt: 't0' }),
      dirB: P('dirB', 'OldScope', { createdAt: 't2' }),
      NewScope: P('NewScope', 'NewScope', { createdAt: 't3' }),
    } },
  },
  {
    id: 'rename-to-existing-scope',
    label: '③ 改名到已有 scope（合并）',
    seedScopes: ['OldScope', 'NewScope'],
    allowMerge: true,
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      dirA: P('dirA', 'OldScope', { createdAt: 't1' }),
      dirB: P('dirB', 'OldScope', { createdAt: 't2' }),
      NewScope: P('NewScope', undefined, { createdAt: 't3' }),
      other: P('other', 'Else', { createdAt: 't4' }),
    } },
  },
  {
    id: 'key-equals-to',
    label: '④ key===to 删除冗余 .scope，其它 key 保留映射',
    seedScopes: ['OldScope'],
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      NewScope: P('NewScope', 'OldScope', { createdAt: 't4' }),
      dirB: P('dirB', 'OldScope', { createdAt: 't5' }),
    } },
  },
  {
    id: 'cleanup-no-misdelete',
    label: '⑤ cleanup 不误删有效登记（scope===to / other===from）',
    seedScopes: ['OldScope'],
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      dirA: P('dirA', 'OldScope', { createdAt: 't1' }),
      OldScope: P('OldScope', 'NewScope', { createdAt: 't2' }),
      NewScope: P('NewScope', 'NewScope', { createdAt: 't3' }),
      KeepMe: P('KeepMe', undefined, { createdAt: 't4' }),
    } },
  },
  {
    id: 'single-key-equals-to-synced',
    label: '⑥ stateSynced 兼容（key===to 时 scope=null；多 key 带 keys）',
    seedScopes: ['OldScope'],
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      NewScope: P('NewScope', 'OldScope', { createdAt: 't6' }),
    } },
  },
  {
    id: 'no-associated-projects',
    label: '⑦ 无关联项目时 state 不变',
    seedScopes: ['OldScope'],
    from: 'OldScope', to: 'NewScope',
    state: { projects: {
      dirA: P('dirA', 'Unrelated', { createdAt: 't1' }),
      plain: P('plain', undefined, { createdAt: 't2' }),
    } },
  },
]

async function runScenario(variantDir, sc, runId) {
  const root = path.join(TMP, 'roots', `${runId}-${sc.id}`)
  fs.mkdirSync(root, { recursive: true })
  const { ctx, routes } = makeFakeCtx()
  const mod = await import(
    pathToFileURL(path.join(variantDir, 'index.js')).href + '?v=' + encodeURIComponent(`${runId}-${sc.id}`)
  )
  mod.apply(ctx, { root })
  for (const scope of sc.seedScopes) {
    const r = await call(routes, LOG_PATH, {
      method: 'POST',
      body: { text: `A12 种子 ${scope}`, scope, topic: '开发日志' },
    })
    if (r.status !== 200 || r.payload?.ok !== true) {
      throw new Error(`种子写入失败 ${scope}: ${JSON.stringify(r)}`)
    }
  }
  const stateFile = path.join(root, 'state.json')
  const beforeText = JSON.stringify(sc.state, null, 2) + '\n'
  fs.writeFileSync(stateFile, beforeText, 'utf8')
  const out = await call(routes, RENAME_PATH, {
    method: 'POST',
    body: { from: sc.from, to: sc.to, allowMerge: sc.allowMerge === true },
  })
  const afterText = fs.readFileSync(stateFile, 'utf8')
  return { out, state: JSON.parse(afterText), afterText, beforeText }
}

/** 对单次运行结果逐条断言，返回 [{ok,label}] 供主套件与变异共用。 */
function assertions(sc, r) {
  const a = []
  const put = (label, ok, detail = '') => a.push({ label, ok, detail })
  const projects = r.state.projects ?? {}
  const synced = r.out.payload?.stateSynced
  const okHttp = r.out.status === 200 && r.out.payload?.ok === true

  switch (sc.id) {
    case 'shared-scope':
      put('① HTTP 200 ok', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      for (const k of ['dirA', 'dirB']) {
        put(`① ${k}.scope 改为 NewScope`, projects[k]?.scope === sc.to, JSON.stringify(projects[k]))
        put(`① ${k} 保留 name/dir/cwd/createdAt`,
          projects[k]?.name === sc.state.projects[k].name &&
          projects[k]?.dir === sc.state.projects[k].dir &&
          projects[k]?.cwd === sc.state.projects[k].cwd &&
          projects[k]?.createdAt === sc.state.projects[k].createdAt)
      }
      for (const k of ['other', 'plain']) {
        put(`① 无关项目 ${k} 不受影响`, eq(projects[k], sc.state.projects[k]), JSON.stringify(projects[k]))
      }
      put('① stateSynced 覆盖两个 key',
        synced?.scope === sc.to &&
        Array.isArray(synced?.keys) &&
        synced.keys.includes('dirA') && synced.keys.includes('dirB'),
        JSON.stringify(synced))
      break

    case 'key-collides-with-from':
      put('② HTTP 200 ok', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      put('② key===from 真实占用者不被覆盖/误删',
        eq(projects.OldScope, sc.state.projects.OldScope), JSON.stringify(projects.OldScope))
      put('② 真正指向 from 的 dirB 改为 NewScope 且保留字段',
        projects.dirB?.scope === sc.to &&
        projects.dirB?.name === sc.state.projects.dirB.name &&
        projects.dirB?.dir === sc.state.projects.dirB.dir &&
        projects.dirB?.cwd === sc.state.projects.dirB.cwd,
        JSON.stringify(projects.dirB))
      put('② 目标项目 NewScope 不受影响',
        eq(projects.NewScope, sc.state.projects.NewScope), JSON.stringify(projects.NewScope))
      put('② stateSynced.key=dirB, scope=NewScope',
        synced?.key === 'dirB' && synced?.scope === sc.to, JSON.stringify(synced))
      break

    case 'rename-to-existing-scope':
      put('③ HTTP 200 ok（allowMerge）', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      for (const k of ['dirA', 'dirB']) {
        put(`③ 源项目 ${k} 映射改为 NewScope`, projects[k]?.scope === sc.to, JSON.stringify(projects[k]))
      }
      put('③ 目标项目 NewScope 保留且字段不动',
        eq(projects.NewScope, sc.state.projects.NewScope), JSON.stringify(projects.NewScope))
      put('③ 无关项目 other 保留', eq(projects.other, sc.state.projects.other))
      put('③ 没有项目残留指向 from',
        Object.values(projects).every((v) => (v?.scope ?? '') !== sc.from),
        JSON.stringify(projects))
      put('③ stateSynced 指向 NewScope',
        synced?.scope === sc.to && Array.isArray(synced?.keys) && synced.keys.includes('dirA') && synced.keys.includes('dirB'),
        JSON.stringify(synced))
      break

    case 'key-equals-to':
      put('④ HTTP 200 ok', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      put('④ key===to 删除冗余 .scope',
        projects.NewScope !== undefined && !Object.prototype.hasOwnProperty.call(projects.NewScope, 'scope'),
        JSON.stringify(projects.NewScope))
      put('④ key===to 条目保留 name/dir/cwd/createdAt',
        projects.NewScope?.name === sc.state.projects.NewScope.name &&
        projects.NewScope?.dir === sc.state.projects.NewScope.dir &&
        projects.NewScope?.cwd === sc.state.projects.NewScope.cwd &&
        projects.NewScope?.createdAt === sc.state.projects.NewScope.createdAt)
      put('④ 其它 key 保留 scope=NewScope 映射', projects.dirB?.scope === sc.to, JSON.stringify(projects.dirB))
      put('④ stateSynced 覆盖两个 key',
        synced?.key === 'dirB' && synced?.scope === sc.to &&
        Array.isArray(synced?.keys) && synced.keys.includes('NewScope'),
        JSON.stringify(synced))
      break

    case 'cleanup-no-misdelete':
      put('⑤ HTTP 200 ok', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      for (const k of ['dirA', 'OldScope', 'NewScope', 'KeepMe']) {
        put(`⑤ 有效登记 ${k} 未被误删`, projects[k] !== undefined, JSON.stringify(Object.keys(projects)))
      }
      put('⑤ dirA.scope 改为 NewScope', projects.dirA?.scope === sc.to)
      for (const k of ['OldScope', 'NewScope', 'KeepMe']) {
        put(`⑤ ${k} 保持原字段不动`, eq(projects[k], sc.state.projects[k]), JSON.stringify(projects[k]))
      }
      break

    case 'single-key-equals-to-synced':
      put('⑥ HTTP 200 ok', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      put('⑥ stateSynced 保持既有 key/scope 结构且 keys 可用',
        synced?.key === 'NewScope' && synced?.scope === null &&
        Array.isArray(synced?.keys) && eq(synced.keys, ['NewScope']),
        JSON.stringify(synced))
      put('⑥ 冗余 .scope 已删除',
        projects.NewScope !== undefined && !Object.prototype.hasOwnProperty.call(projects.NewScope, 'scope'))
      break

    case 'no-associated-projects':
      put('⑦ HTTP 200 ok', okHttp, JSON.stringify(r.out.payload?.error ?? r.out.status))
      put('⑦ stateSynced 为 null', synced === null, JSON.stringify(synced))
      put('⑦ state.json 逐字节不变', r.afterText === r.beforeText)
      break
  }
  return a
}

const MUTATIONS = [
  { id: 'M1-single-key-break', label: 'single-key-break', mutate: mutateSingleKeyBreak },
  { id: 'M2-from-priority', label: 'from-priority', mutate: mutateFromPriority },
  { id: 'M3-cleanup-misdelete', label: 'cleanup-misdelete', mutate: mutateCleanupMisdelete },
  { id: 'M4-keep-redundant-scope', label: 'keep-redundant-scope', mutate: mutateKeepRedundantScope },
]

try {
  const prodSrc = fs.readFileSync(PROD_INDEX, 'utf8')
  const baselineSha = crypto.createHash('sha256').update(prodSrc).digest('hex').toUpperCase()
  const baseline = makeVariant(null, 'baseline')
  const bSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(baseline, 'index.js'))).digest('hex').toUpperCase()
  check('安全边界：临时根在 os.tmpdir() 下且不是真实记忆根',
    TMP.startsWith(os.tmpdir()) && !TMP.toLowerCase().includes('dsh-fatfishdream-memory\\memory'))
  check('基线自证：临时副本 index.js 与生产文件逐字一致', baselineSha === bSha,
    `${baselineSha} vs ${bSha}`)
  check('基线锚点：真实 sync 源码含 collectProjectsForScope(projects, from)',
    /collectProjectsForScope\(projects,\s*from\)/.test(prodSrc) &&
    /delete entry\.scope/.test(prodSrc))
  check('兼容性锚点：client.js 仍读 stateSynced.key / .scope',
    /wsResult\.stateSynced\.key/.test(fs.readFileSync(path.join(PKG_DIR, 'client.js'), 'utf8')))

  console.log('=== 主套件：真实 /scope/rename handler（7 场景）===\n')
  for (const sc of SCENARIOS) {
    console.log(`--- ${sc.label} ---`)
    const r = await runScenario(baseline, sc, 'base')
    for (const item of assertions(sc, r)) check(`${sc.label} · ${item.label}`, item.ok, item.detail)
  }

  console.log('\n=== 变异自证：临时目录源码副本，4 种旧缺陷每个必须红 ≥1 ===\n')
  for (const m of MUTATIONS) {
    const dir = makeVariant(m.mutate, m.label)
    let red = 0
    const redLabels = []
    for (const sc of SCENARIOS) {
      const r = await runScenario(dir, sc, m.id)
      for (const item of assertions(sc, r)) {
        if (!item.ok) { red++; redLabels.push(`${sc.id}:${item.label}`) }
      }
    }
    check(`变异 ${m.id} 被抓到（红 ≥1）`, red >= 1, `红=${red}`)
    console.log(`  ${m.id}: 红 ${red} / 触发点 ${redLabels.slice(0, 4).join('; ')}${redLabels.length > 4 ? ' …' : ''}`)
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
}

console.log(`\n${'─'.repeat(40)}`)
console.log(fail === 0
  ? `✅ 全部通过：${pass} 通过 / 0 失败`
  : `❌ ${pass} 通过 / ${fail} 失败\n${failed.map((x) => '   ' + x).join('\n')}`)
process.exit(fail === 0 ? 0 : 1)
