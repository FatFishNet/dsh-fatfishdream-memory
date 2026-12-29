/**
 * 回归：A11 全局规则 kind 统一为 pref（D01 决策 A，2026-12-27 新增）。
 *
 * ## 守的缺口
 *
 * GUI 切到全局后隐藏 kind 选择，但旧 AddRuleForm 的 payload 仍带上次选的
 * redline/state；服务端 createEntry 与 upgradeToGlobal 又只改 scope 不改 kind；
 * 而 factsTextSync 只注入 `scope=__global__ AND kind='pref'`。
 * 结果：「新建/升级为全局」后的规则永远不进入每轮注入，静默失效。
 *
 * 修法（服务端权威 + 客户端表态）：
 *   · createEntry：rules 分支 scope=__global__ 时一律落库 kind='pref'，返回最终 kind；
 *   · upgradeToGlobal：同一条 UPDATE 置 scope=__global__, kind='pref'（全局非 pref 历史坏行顺手归一，
 *     已是 global+pref 仍 changed:false，幂等）；
 *   · AddRuleForm.submit：scope==='__global__' 时 payload.kind='pref'，本地 kind 状态不动；
 *   · factsTextSync 查询不动（依赖 D01 A 与服务端强制）；
 *   · /entry/create 的 diag('entry-created') 记实际落库 kind（r.kind ?? kind），
 *     另留 requestedKind 供区分客户端原始请求。
 *
 * ## 四段断言
 *
 *   ① 行为级（:memory: 库 + 真实 createDbStore / createEntry / upgradeToGlobal /
 *      factsTextSync / projectTextSync）：全局新建 redline/state 落库 pref 且注入可见；
 *      项目 redline/state 升级后 scope=__global__ + kind=pref、注入可见、项目段不再含；
 *      幂等 changed:false；项目规则 kind 不受影响；历史全局非 pref 坏行防御。
 *   ② 客户端行为级：从 client.js 源码抽取真实 AddRuleForm.submit 函数体并注入桩执行，
 *      校验 payload.kind（全局 pref、项目保留、画像不受影响），不是字符串存在弱断言。
 *   ③ 路由行为级：从 index.js 抽取真实 /api/dsh-memory/entry/create handler + 真实 createDbStore，
 *      断言全局 redline/state 创建时 diag 的 kind='pref'、requestedKind 保留原值；
 *      项目规则与画像不受影响。
 *   ④ 变异自证（系统临时目录副本，不碰真实源码/真实记忆根）：
 *      M1 createEntry 不强制 pref；M2 upgradeToGlobal 不置 pref；M3 客户端全局仍带旧 kind；
 *      M4 /entry/create diag 仍记原始 kind；M5 去掉打开时归一；M6 去掉查重命中归一；
 *      M7 去掉 index.js 启动期归一调用/diag。每次必须红 ≥1，用完清理临时目录。
 *   R10-1–R10-3（A11 × B13 历史全局非 pref 死行自动归一）：见 r10Assertions。
 *
 * 不碰真实 memory.db / policy.md / 记忆根目录；不需要 DSH 在跑。失败非零退出。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDbStore as realCreateDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const GLOBAL = '__global__'

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}

const rowOf = (store, id) =>
  store.open().prepare('SELECT scope, kind, text, status FROM rules WHERE id=?').get(id)

/**
 * 行为级核心断言：① 与 M1/M2 共用同一份代码，保证变异体必红。
 * 返回 [{ name, ok, detail }]，由调用方决定怎么记账。
 */
function coreAssertions(createStore) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })

  // ① + ② createEntry 全局 redline/state → pref，且全局注入可见
  for (const inputKind of ['redline', 'state']) {
    const store = createStore()
    const text = `A11CreateGlobal${inputKind}必须注入`
    const r = store.createEntry({ table: 'rules', scope: GLOBAL, kind: inputKind, text })
    eq(`① createEntry(global,${inputKind}) 写入成功`,
      r.ok === true && r.duplicate === false && r.table === 'rules', JSON.stringify(r))
    const row = rowOf(store, r.id)
    eq(`① createEntry(global,${inputKind}) 落库 kind='pref'`,
      row?.kind === 'pref' && row?.scope === GLOBAL, JSON.stringify(row))
    eq(`① createEntry(global,${inputKind}) 返回最终 kind='pref'`,
      r.kind === 'pref', String(r.kind))
    eq(`② factsTextSync 含 ${inputKind} 新建的全局规则`,
      store.factsTextSync().text.includes(text), store.factsTextSync().text)
  }

  // ③ 项目 redline/state 升级为全局 → pref + 全局注入可见 + 项目段不再含
  for (const inputKind of ['redline', 'state']) {
    const store = createStore()
    const text = `A11Upgrade${inputKind}全局后可见`
    const r = store.createEntry({ table: 'rules', scope: 'a11-proj', kind: inputKind, text })
    const before = rowOf(store, r.id)
    eq(`⑤ 项目规则 kind=${inputKind} 创建时不被改`,
      before?.kind === inputKind && before?.scope === 'a11-proj', JSON.stringify(before))
    eq(`③ 升级前全局注入不含该条`, !store.factsTextSync().text.includes(text))
    eq(`③ 升级前项目段含该条`, store.projectTextSync('a11-proj').text.includes(text))

    const up = store.upgradeToGlobal(r.id)
    eq(`③ upgradeToGlobal(${inputKind}) 返回 changed:true`,
      up.ok === true && up.changed === true, JSON.stringify(up))
    const after = rowOf(store, r.id)
    eq(`③ 升级后 scope=__global__ 且 kind='pref'`,
      after?.scope === GLOBAL && after?.kind === 'pref', JSON.stringify(after))
    eq(`③ 升级后 factsTextSync 可见`, store.factsTextSync().text.includes(text), store.factsTextSync().text)
    eq(`③ 升级后项目段不再含`, !store.projectTextSync('a11-proj').text.includes(text))
  }

  // ④ 幂等：已是 global+pref 再升级 → changed:false（保持既有语义）
  {
    const store = createStore()
    const r = store.createEntry({ table: 'rules', scope: GLOBAL, kind: 'pref', text: 'A11AlreadyGlobalPref' })
    const up = store.upgradeToGlobal(r.id)
    eq(`④ 已是 global+pref 再升级 changed:false`,
      up.ok === true && up.changed === false, JSON.stringify(up))
    eq(`④ 幂等后仍为 pref`, rowOf(store, r.id)?.kind === 'pref', JSON.stringify(rowOf(store, r.id)))
  }

  // 防御：历史全局非 pref 坏行（例如升级前遗留）经 upgradeToGlobal 顺手归一
  {
    const store = createStore()
    const d = store.open()
    const text = 'A11LegacyGlobalRedline'
    d.prepare(`INSERT INTO rules (scope,kind,text,status) VALUES (?,?,?,?)`)
      .run(GLOBAL, 'redline', text, 'active')
    const id = d.prepare(`SELECT id FROM rules WHERE text=?`).get(text).id
    eq(`防御前提：历史全局非 pref 坏行不被 factsTextSync 注入`,
      !store.factsTextSync().text.includes(text))
    const up = store.upgradeToGlobal(id)
    eq(`防御：升级全局非 pref 坏行归一为 pref（changed:true）`,
      up.ok === true && up.changed === true && rowOf(store, id)?.kind === 'pref', JSON.stringify(up))
    eq(`防御：归一后全局注入可见`, store.factsTextSync().text.includes(text))
  }

  // ⑤ 全局写入 / 升级不得影响项目规则原 kind、profile 表
  {
    const store = createStore()
    const a = store.createEntry({ table: 'rules', scope: 'a11-proj', kind: 'redline', text: 'A11KeepRedline' })
    const b = store.createEntry({ table: 'rules', scope: 'a11-proj', kind: 'state', text: 'A11KeepState' })
    store.upgradeToGlobal(a.id)
    eq(`⑤ 升级同项目另一条后，redline 已升级为 global+pref`,
      rowOf(store, a.id)?.scope === GLOBAL && rowOf(store, a.id)?.kind === 'pref', JSON.stringify(rowOf(store, a.id)))
    eq(`⑤ 项目 state 规则仍为 state 且归属不变`,
      rowOf(store, b.id)?.kind === 'state' && rowOf(store, b.id)?.scope === 'a11-proj', JSON.stringify(rowOf(store, b.id)))
    const dup = store.createEntry({ table: 'rules', scope: 'a11-proj', kind: 'state', text: 'A11KeepState' })
    eq(`⑤ 项目规则重复检测仍返回原 kind`, dup.ok === true && dup.duplicate === true && dup.kind === 'state',
      JSON.stringify(dup))
    const p = store.createEntry({ table: 'profile', text: 'A11ProfileUnaffected' })
    eq(`⑤ profile 表写入不受影响`, p.ok === true && p.table === 'profile')
  }

  return results
}

/** 从 index.js 抽真实 initDbStore() 函数源码（供 R10 启动期归一行为级断言） */
function extractInitDbStore(indexSrc) {
  const at = indexSrc.indexOf('  function initDbStore() {')
  if (at < 0) throw new Error('找不到 initDbStore 定义')
  const open = indexSrc.indexOf('{', at)
  let depth = 0
  let state = 'code'
  let quote = ''
  let i = open
  for (; i < indexSrc.length; i++) {
    const ch = indexSrc[i]
    const next = indexSrc[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i++; continue }
      if (ch === '/' && next === '*') { state = 'block'; i++; continue }
      if (ch === "'" || ch === '"' || ch === '`') { state = 'str'; quote = ch; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) { i++; break }
      }
    } else if (state === 'line') {
      if (ch === '\n') state = 'code'
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i++ }
    } else if (state === 'str') {
      if (ch === '\\') { i++; continue }
      if (ch === quote) state = 'code'
    }
  }
  return indexSrc.slice(at, i)
}

/** R10 用：系统临时目录里的独立文件库，种历史死行；绝不碰真实 memory.db */
function makeR10FileDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a11-r10-file-'))
  const fileDb = path.join(dir, 'memory.db')
  const seed = (rows) => {
    const s = realCreateDbStore(fileDb, {}, () => {})
    const d = s.open()
    const ins = d.prepare(`INSERT INTO rules (scope,kind,text,status) VALUES (?,?,?,?)`)
    for (const [scope, kind, text, status] of rows) ins.run(scope, kind, text, status)
    s.close()
  }
  return { dir, fileDb, seed }
}

/**
 * R10（A11 × B13）行为级断言：
 *   R10-1 临时库种全局 redline/state（含 stale）→ 打开后 normalizeGlobalRuleKinds() 归一为 pref；
 *   R10-2 同文本 createEntry 命中旧行归一为 pref、不新增重复行；项目级 redline/state 不受影响；
 *   R10-3 index.js 真实 initDbStore() 启动期归一一次并 diag('global-rule-kind-normalized', {count})，
 *      count=0 时静默；factsTextSync 口径不变（仍只取 pref + active）。
 */
function r10Assertions({ createDbStore, indexSrc }) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })
  const make = () => createDbStore(':memory:', {}, () => {})
  const rowsOfText = (store, text) =>
    store.open().prepare('SELECT id,scope,kind,status FROM rules WHERE text=?').all(text)

  // R10-1 打开后一次性归一
  {
    const store = make()
    const d = store.open()
    const ins = d.prepare(`INSERT INTO rules (scope,kind,text,status) VALUES (?,?,?,?)`)
    const redText = 'R10LegacyGlobalRedline'
    const stateText = 'R10LegacyGlobalState'
    const prefText = 'R10LegacyGlobalPref'
    const staleText = 'R10LegacyGlobalStaleRedline'
    ins.run(GLOBAL, 'redline', redText, 'active')
    ins.run(GLOBAL, 'state', stateText, 'active')
    ins.run(GLOBAL, 'pref', prefText, 'active')
    ins.run(GLOBAL, 'redline', staleText, 'stale')
    ins.run('r10-proj', 'redline', 'R10ProjRedline', 'active')
    ins.run('r10-proj', 'state', 'R10ProjState', 'active')

    const before = store.factsTextSync().text
    eq('R10-1 归一前 factsTextSync 只取全局 pref（不含 redline/state/stale）',
      before.includes(prefText) && !before.includes(redText) &&
      !before.includes(stateText) && !before.includes(staleText), before)

    store.open()
    const count = typeof store.normalizeGlobalRuleKinds === 'function'
      ? store.normalizeGlobalRuleKinds() : null
    eq('R10-1 normalizeGlobalRuleKinds() 返回受影响行数 3', count === 3, String(count))
    for (const [text, label] of [[redText, 'redline'], [stateText, 'state'], [staleText, 'stale redline']]) {
      const rows = rowsOfText(store, text)
      eq(`R10-1 历史全局 ${label} 归一为 pref`, rows.length === 1 && rows[0].kind === 'pref', JSON.stringify(rows))
    }
    eq('R10-1 已有全局 pref 行不受影响', rowsOfText(store, prefText)[0]?.kind === 'pref')
    const projRows = [...rowsOfText(store, 'R10ProjRedline'), ...rowsOfText(store, 'R10ProjState')]
    eq('R10-1 项目级 redline/state 不受影响',
      projRows.length === 2 && projRows[0].kind === 'redline' && projRows[1].kind === 'state',
      JSON.stringify(projRows))
    const after = store.factsTextSync().text
    eq('R10-1 归一后全局注入含原 redline/state、仍不含 stale（口径不变）',
      after.includes(prefText) && after.includes(redText) &&
      after.includes(stateText) && !after.includes(staleText), after)
    const again = typeof store.normalizeGlobalRuleKinds === 'function'
      ? store.normalizeGlobalRuleKinds() : null
    eq('R10-1 再次归一幂等返回 0', again === 0, String(again))
  }

  // R10-2 createEntry 全局查重命中非 pref 旧行 → 归一为 pref，不新增重复行
  for (const kind of ['redline', 'state']) {
    const store = make()
    const text = `R10DupGlobal${kind}同文本归一`
    const d = store.open()
    d.prepare(`INSERT INTO rules (scope,kind,text,status) VALUES (?,?,?,?)`)
      .run(GLOBAL, kind, text, 'active')
    const seedId = d.prepare(`SELECT id FROM rules WHERE text=?`).get(text).id
    const r = store.createEntry({ table: 'rules', scope: GLOBAL, kind: 'pref', text })
    eq(`R10-2 createEntry(global,${kind} 重复) 返回 kind='pref' 且 duplicate:true`,
      r.ok === true && r.duplicate === true && r.kind === 'pref' && r.id === seedId, JSON.stringify(r))
    const rows = rowsOfText(store, text)
    eq(`R10-2 createEntry(global,${kind} 重复) 不新增重复行且落库 pref`,
      rows.length === 1 && rows[0].kind === 'pref' && rows[0].id === seedId, JSON.stringify(rows))
    eq(`R10-2 createEntry(global,${kind} 重复) 归一后 factsTextSync 可见`,
      store.factsTextSync().text.includes(text), store.factsTextSync().text)
  }
  {
    const store = make()
    store.createEntry({ table: 'rules', scope: 'r10-proj', kind: 'redline', text: 'R10ProjDupRedline' })
    store.createEntry({ table: 'rules', scope: 'r10-proj', kind: 'state', text: 'R10ProjDupState' })
    const da = store.createEntry({ table: 'rules', scope: 'r10-proj', kind: 'pref', text: 'R10ProjDupRedline' })
    const db = store.createEntry({ table: 'rules', scope: 'r10-proj', kind: 'pref', text: 'R10ProjDupState' })
    eq('R10-2 项目级 redline 查重命中不归一',
      da.duplicate === true && da.kind === 'redline' && rowsOfText(store, 'R10ProjDupRedline')[0].kind === 'redline',
      JSON.stringify(da))
    eq('R10-2 项目级 state 查重命中不归一',
      db.duplicate === true && db.kind === 'state' && rowsOfText(store, 'R10ProjDupState')[0].kind === 'state',
      JSON.stringify(db))
  }

  // R10-3 index.js 真实 initDbStore() 启动期归一 + diag
  {
    const fnSrc = extractInitDbStore(indexSrc)
    const makeCtx = (sink) => {
      const factory = new Function(
        'createDbStore', 'diag', 'logger', 'config', 'join',
        `let dbStore, dbPath, dbStoreError;\n${fnSrc}\nreturn { get dbStore() { return dbStore }, get dbPath() { return dbPath }, get dbStoreError() { return dbStoreError }, initDbStore };`,
      )
      return factory(
        createDbStore,
        (event, payload) => sink.push({ event, ...payload }),
        {},
        { root: path.dirname(fileDb) },
        path.join,
      )
    }
    const { dir, fileDb, seed } = makeR10FileDb()
    try {
      seed([
        [GLOBAL, 'redline', 'R10InitRedline', 'active'],
        [GLOBAL, 'state', 'R10InitState', 'active'],
        ['r10-proj', 'redline', 'R10InitProjRedline', 'active'],
      ])
      const diags = []
      const ctx = makeCtx(diags)
      ctx.initDbStore()
      eq('R10-3 initDbStore() 成功且 db-ready',
        ctx.dbStore !== undefined && diags.some((x) => x.event === 'db-ready'),
        JSON.stringify({ error: ctx.dbStoreError, diags }))
      const d = diags.find((x) => x.event === 'global-rule-kind-normalized')
      eq('R10-3 initDbStore() 发出 diag(global-rule-kind-normalized, {count:2})',
        d?.count === 2, JSON.stringify(diags))
      const rows = ctx.dbStore
        ? ctx.dbStore.open().prepare(`SELECT scope,kind,text FROM rules ORDER BY id`).all()
        : []
      eq('R10-3 启动后全局 redline/state 归一、项目级未动',
        rows.find((x) => x.text === 'R10InitRedline')?.kind === 'pref' &&
        rows.find((x) => x.text === 'R10InitState')?.kind === 'pref' &&
        rows.find((x) => x.text === 'R10InitProjRedline')?.kind === 'redline',
        JSON.stringify(rows))
      eq('R10-3 启动后 factsTextSync 含归一后的全局规则',
        !!ctx.dbStore && ctx.dbStore.factsTextSync().text.includes('R10InitRedline') &&
        ctx.dbStore.factsTextSync().text.includes('R10InitState'))
      ctx.dbStore?.close()

      const diags2 = []
      const ctx2 = makeCtx(diags2)
      ctx2.initDbStore()
      eq('R10-3 无死行时再次启动不刷 global-rule-kind-normalized 日志（count=0 静默）',
        !diags2.some((x) => x.event === 'global-rule-kind-normalized'), JSON.stringify(diags2))
      ctx2.dbStore?.close()
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
      } catch (e) {
        eq('R10-3 临时库清理失败（不应发生）', false, `${e.code}: ${fs.readdirSync(dir).join(',')}`)
      }
    }
  }

  // R10-4 启动期归一失败隔离：不得否定已打开的库；open 失败要先 close（R10 复查）
  {
    const fnSrc = extractInitDbStore(indexSrc)
    const makeCtx = (create, sink, warnings, root) => {
      const factory = new Function(
        'createDbStore', 'diag', 'logger', 'config', 'join',
        `let dbStore, dbPath, dbStoreError;\n${fnSrc}\nreturn { get dbStore() { return dbStore }, get dbPath() { return dbPath }, get dbStoreError() { return dbStoreError }, initDbStore };`,
      )
      return factory(
        create,
        (event, payload) => sink.push({ event, ...payload }),
        { warn: (...args) => warnings.push(args.join(' ')) },
        { root },
        path.join,
      )
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a11-r10-normalize-'))
    try {
      const diags = []
      const warnings = []
      const store = createDbStore(':memory:', {}, () => {})
      store.normalizeGlobalRuleKinds = () => { throw new Error('R10 normalize boom') }
      const ctx = makeCtx(() => store, diags, warnings, dir)
      const ok = ctx.initDbStore()
      eq('R10-4 归一抛错时 initDbStore() 仍返回 true 且保留 dbStore',
        ok === true && ctx.dbStore === store,
        JSON.stringify({ ok, hasStore: ctx.dbStore !== undefined, error: ctx.dbStoreError }))
      eq('R10-4 归一抛错时记录失败 diag、不写 db-FAILED、仍写 db-ready',
        diags.some((x) => x.event === 'global-rule-kind-normalize-FAILED') &&
        !diags.some((x) => x.event === 'db-FAILED') &&
        diags.some((x) => x.event === 'db-ready'),
        JSON.stringify(diags))
      eq('R10-4 归一抛错时库仍可读（open 不抛）',
        (() => { try { ctx.dbStore.open(); return true } catch { return false } })(),
        'dbStore.open 失败')
      eq('R10-4 归一抛错时告警可见', warnings.some((w) => w.includes('归一失败')), JSON.stringify(warnings))
      ctx.dbStore?.close()
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch {}
    }

    const diags = []
    const warnings = []
    let closed = 0
    const failing = {
      open() { throw new Error('R10 open boom') },
      close() { closed += 1; return { ok: true } },
    }
    const ctx = makeCtx(() => failing, diags, warnings, os.tmpdir())
    const ok = ctx.initDbStore()
    eq('R10-4 open 失败时 initDbStore() 返回 false 且清空 dbStore',
      ok === false && ctx.dbStore === undefined, JSON.stringify({ ok, hasStore: ctx.dbStore !== undefined }))
    eq('R10-4 open 失败时先 close 已打开的句柄', closed === 1, `closed=${closed}`)
    eq('R10-4 open 失败时写 db-FAILED', diags.some((x) => x.event === 'db-FAILED'), JSON.stringify(diags))
  }

  return results
}

/** 从 client.js 源码中抽取 AddRuleForm.submit 的真实函数体 */
function extractSubmitBody(clientSrc) {
  const fnIdx = clientSrc.indexOf('function AddRuleForm(')
  if (fnIdx < 0) throw new Error('找不到 AddRuleForm 定义')
  const start = clientSrc.indexOf('      const submit = async () => {', fnIdx)
  const endMarker = '\n      }\n\n      return h('
  const end = clientSrc.indexOf(endMarker, start)
  if (start < 0 || end < 0) throw new Error('找不到 AddRuleForm.submit 边界（源码漂移）')
  return clientSrc.slice(start, end + '\n      }'.length)
}

/** 用桩把真实 submit 函数体跑起来，返回它实际发给 post(API_CREATE, payload) 的 payload */
async function runSubmit(clientSrc, { text, scope, kind, isProfile = false }) {
  const factory = new Function(
    'text', 'scope', 'kind', 'isProfile', 'post', 'API_CREATE',
    'setBusy', 'setText', 'onAdded', 'onMessage',
    `${extractSubmitBody(clientSrc)}\nreturn submit;`,
  )
  let captured = null
  const submit = factory(
    text, scope, kind, isProfile,
    async (url, payload) => { captured = { url, payload }; return { ok: true } },
    '/api/dsh-memory/entry/create',
    () => {}, () => {}, () => {}, () => {},
  )
  await submit()
  return captured
}

/** ② 客户端行为级断言：全局 payload.kind='pref'，项目保留原 kind，画像不变 */
async function clientAssertions(clientSrc) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })

  for (const k of ['redline', 'state', 'pref']) {
    const c = await runSubmit(clientSrc, {
      text: '  A11 全局规则正文  ', scope: GLOBAL, kind: k,
    })
    eq(`② 客户端全局 kind=${k} → payload.kind='pref'`,
      c?.url === '/api/dsh-memory/entry/create' &&
      c.payload.kind === 'pref' && c.payload.scope === GLOBAL &&
      c.payload.text === 'A11 全局规则正文' && !('table' in c.payload),
      JSON.stringify(c?.payload))
  }
  for (const k of ['redline', 'state', 'pref']) {
    const c = await runSubmit(clientSrc, {
      text: 'A11 项目规则正文', scope: 'a11-proj', kind: k,
    })
    eq(`② 客户端项目 kind=${k} → payload.kind 保留`,
      c?.payload.kind === k && c.payload.scope === 'a11-proj',
      JSON.stringify(c?.payload))
  }
  const p = await runSubmit(clientSrc, {
    text: 'A11 画像正文', scope: GLOBAL, kind: 'redline', isProfile: true,
  })
  eq(`② 客户端画像 payload 仍为 {text,table:'profile'}`,
    p?.payload.table === 'profile' && !('kind' in p.payload) && !('scope' in p.payload),
    JSON.stringify(p?.payload))

  // 渲染层：全局分支仍隐藏 kind 选择（只显示「全局规则统一记为「偏好」」）
  const formStart = clientSrc.indexOf('function AddRuleForm(')
  const returnH = clientSrc.indexOf('      return h(', formStart)
  const renderStart = clientSrc.indexOf("scope === '__global__'", returnH)
  const renderEnd = clientSrc.indexOf('\n              : h(', renderStart)
  const globalRender = clientSrc.slice(renderStart, renderEnd)
  eq(`② 渲染层全局分支隐藏 kind 选择`,
    globalRender.includes('全局规则统一记为「偏好」') && !globalRender.includes('setKind'),
    globalRender.slice(0, 200).replace(/\n/g, ' '))

  return results
}

/** 从 index.js 抽出 /api/dsh-memory/entry/create 路由的真实 handler 表达式 */
function extractCreateHandlerExpr(src) {
  const routeAt = src.indexOf("path: '/api/dsh-memory/entry/create'")
  if (routeAt < 0) throw new Error('找不到 /entry/create 路由')
  const at = src.indexOf('async (req, res) => {', routeAt)
  if (at < 0) throw new Error('找不到 /entry/create handler')
  const open = src.indexOf('{', at)
  let depth = 0
  let state = 'code'
  let quote = ''
  let i = open
  for (; i < src.length; i++) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i++; continue }
      if (ch === '/' && next === '*') { state = 'block'; i++; continue }
      if (ch === "'" || ch === '"' || ch === '`') { state = 'str'; quote = ch; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) { i++; break }
      }
    } else if (state === 'line') {
      if (ch === '\n') state = 'code'
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i++ }
    } else if (state === 'str') {
      if (ch === '\\') { i++; continue }
      if (ch === quote) state = 'code'
    }
  }
  return src.slice(at, i)
}

/** ③ 路由行为级：真实 /entry/create handler + 真实 createDbStore，验 diag 记实际落库 kind */
async function diagAssertions(indexSrc) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })
  const handlerExpr = extractCreateHandlerExpr(indexSrc)

  const call = async (body, diags) => {
    const store = realCreateDbStore(':memory:', {}, () => {})
    const handler = new Function(
      'readBody', 'assertTable', 'diag', 'json', 'dbStore', 'dbStoreExists',
      'rejectWhileMigrating',
      `return (${handlerExpr})`,
    )(
      async () => body,
      (t) => t,
      (event, payload) => diags.push({ event, ...payload }),
      (res, status, payload) => { res.status = status; res.body = payload },
      store,
      () => true,
      () => false, // A03：窗口闸在沙箱里恒关（不测迁移窗口）
    )
    const res = { method: 'POST' }
    await handler(res, res)
    return { res, store }
  }

  for (const kind of ['redline', 'state']) {
    const diags = []
    const { res, store } = await call({ text: `A11DiagGlobal${kind}`, scope: GLOBAL, kind }, diags)
    const d = diags.find((x) => x.event === 'entry-created')
    const row = typeof res.body?.id === 'number' ? rowOf(store, res.body.id) : null
    eq(`③ diag(global,${kind}) kind 记实际落库 pref、requestedKind 保留原值`,
      res.body?.ok === true && d?.kind === 'pref' && d?.requestedKind === kind &&
      row?.kind === 'pref' && res.body?.entry?.kind === 'pref',
      JSON.stringify({ body: res.body, diag: d, row }))
  }
  for (const kind of ['redline', 'state', 'pref']) {
    const diags = []
    const { res } = await call({ text: `A11DiagProj${kind}`, scope: 'a11-proj', kind }, diags)
    const d = diags.find((x) => x.event === 'entry-created')
    eq(`③ diag(project,${kind}) kind 保持 ${kind}`,
      res.body?.ok === true && d?.kind === kind && d?.requestedKind === kind, JSON.stringify(d))
  }
  {
    const diags = []
    const { res } = await call({ text: 'A11DiagProfile', table: 'profile' }, diags)
    const d = diags.find((x) => x.event === 'entry-created')
    eq(`③ diag(profile) kind 为默认 pref`,
      res.body?.ok === true && d?.kind === 'pref' && d?.requestedKind === 'pref', JSON.stringify(d))
  }
  return results
}

// ---------------------------------------------------------------- ① ② ③ 正向
const clientSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'client.js'), 'utf8')
const indexSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'index.js'), 'utf8')
console.log('=== ① 真实源码 + :memory: 库：全局规则 kind 与注入 ===\n')
for (const r of coreAssertions(() => realCreateDbStore(':memory:', {}, () => {}))) {
  check(r.name, r.ok, r.detail)
}
console.log('\n=== ② 客户端 AddRuleForm.submit 真实函数体行为 ===\n')
for (const r of await clientAssertions(clientSrc)) {
  check(r.name, r.ok, r.detail)
}
console.log('\n=== ③ /entry/create 真实路由 handler 的 diag 落库 kind ===\n')
for (const r of await diagAssertions(indexSrc)) {
  check(r.name, r.ok, r.detail)
}
console.log('\n=== R10-1–R10-3 历史全局非 pref 死行归一 ===\n')
for (const r of r10Assertions({ createDbStore: realCreateDbStore, indexSrc })) {
  check(r.name, r.ok, r.detail)
}

// ---------------------------------------------------------------- ④ 变异自证
console.log('\n=== ④ 变异自证（系统临时目录副本，不碰真实源码/真实库） ===\n')
const storeSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'db-store.mjs'), 'utf8')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a11-global-rule-kind-'))
let mutRed = 0
const MUT_TOTAL = 7
try {
  const copyDeps = (dir) => {
    fs.mkdirSync(dir, { recursive: true })
    for (const f of ['db-store.mjs', 'db-schema.mjs', 'scope-delete.mjs', 'client.js']) {
      fs.copyFileSync(path.join(PLUGIN_DIR, f), path.join(dir, f))
    }
  }

  // M1：createEntry 不强制全局 pref（还原旧行为）
  const M1_FROM =
    "      const finalKind = s === GLOBAL ? 'pref' : kind; const d = open() // A11 / D01 A：全局统一 pref（服务端权威，项目规则不变）\n"
  const M1_TO = "      const finalKind = kind; const d = open() // M1：还原修复前\n"
  check('M1 变异锚点唯一', storeSrc.split(M1_FROM).length - 1 === 1)
  {
    const dir = path.join(tmpRoot, 'm1')
    copyDeps(dir)
    fs.writeFileSync(path.join(dir, 'db-store.mjs'), storeSrc.replace(M1_FROM, M1_TO), 'utf8')
    const mut = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    const red = coreAssertions(() => mut.createDbStore(':memory:', {}, () => {})).filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M1（createEntry 不强制 pref）核心断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }

  // M2：upgradeToGlobal 只改 scope 不改 kind（还原旧行为）
  const M2_FROM = [
    '    const row = d.prepare(`SELECT scope, kind FROM rules WHERE id=?`).get(id) // A11 / D01 A：全局统一 pref',
    "    if (!row) throw new Error('规则不存在')",
    "    if (row.scope === GLOBAL && row.kind === 'pref') return { ok: true, changed: false } // 幂等：保持原语义",
    "    d.prepare(`UPDATE rules SET scope=?, kind='pref' WHERE id=?`).run(GLOBAL, id)",
    "    return { ok: true, changed: true, from: row.scope, kind: 'pref' } // 顺手归一全局非 pref 历史坏行",
  ].join('\n')
  const M2_TO = [
    '    const row = d.prepare(`SELECT scope FROM rules WHERE id=?`).get(id)',
    "    if (!row) throw new Error('规则不存在')",
    '    if (row.scope === GLOBAL) return { ok: true, changed: false }',
    '    d.prepare(`UPDATE rules SET scope=? WHERE id=?`).run(GLOBAL, id)',
    '    return { ok: true, changed: true, from: row.scope }',
  ].join('\n')
  check('M2 变异锚点唯一', storeSrc.split(M2_FROM).length - 1 === 1)
  {
    const dir = path.join(tmpRoot, 'm2')
    copyDeps(dir)
    fs.writeFileSync(path.join(dir, 'db-store.mjs'), storeSrc.replace(M2_FROM, M2_TO), 'utf8')
    const mut = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    const red = coreAssertions(() => mut.createDbStore(':memory:', {}, () => {})).filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M2（upgradeToGlobal 不置 pref）核心断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }

  // M3：客户端全局 payload 仍带旧 kind（还原旧行为）
  const M3_FROM = ": { text: body, scope, kind: scope === '__global__' ? 'pref' : kind }"
  const M3_TO = ': { text: body, scope, kind } // M3：还原修复前'
  check('M3 变异锚点唯一', clientSrc.split(M3_FROM).length - 1 === 1)
  {
    const mutSrc = clientSrc.replace(M3_FROM, M3_TO)
    const red = (await clientAssertions(mutSrc)).filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M3（客户端全局仍带旧 kind）客户端断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }

  // M4：/entry/create diag 仍记客户端传入 kind（还原旧行为）
  const M4_FROM =
    "diag('entry-created', { id: r.id, table: r.table, scope, kind: r.kind ?? kind, requestedKind: kind, duplicate: r.duplicate })"
  const M4_TO = "diag('entry-created', { id: r.id, table: r.table, scope, kind, duplicate: r.duplicate })"
  check('M4 变异锚点唯一', indexSrc.split(M4_FROM).length - 1 === 1)
  {
    const mutSrc = indexSrc.replace(M4_FROM, M4_TO)
    const red = (await diagAssertions(mutSrc)).filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M4（diag 仍记原始 kind）路由 diag 断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }

  // M5：去掉打开时的一次性归一
  const M5_FROM =
    "    const info = d.prepare(`UPDATE rules SET kind='pref' WHERE scope=? AND kind<>'pref'`).run(GLOBAL)\n    return info.changes"
  const M5_TO = '    return 0 // M5：去掉打开时归一'
  check('M5 变异锚点唯一', storeSrc.split(M5_FROM).length - 1 === 1)
  {
    const dir = path.join(tmpRoot, 'm5')
    copyDeps(dir)
    fs.writeFileSync(path.join(dir, 'db-store.mjs'), storeSrc.replace(M5_FROM, M5_TO), 'utf8')
    const mut = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    const red = r10Assertions({ createDbStore: mut.createDbStore, indexSrc }).filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M5（去掉打开时归一）R10 断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }

  // M6：去掉 createEntry 查重命中时的归一
  const M6_FROM = [
    "          if (s === GLOBAL && dup.kind !== 'pref') {",
    "            tx.prepare(`UPDATE rules SET kind='pref' WHERE id=?`).run(dup.id)",
    "            return { ok: true, id: dup.id, duplicate: true, table: 'rules', persona, kind: 'pref' }",
    '          }',
  ].join('\n')
  const M6_TO = '          // M6：去掉查重命中时的归一'
  check('M6 变异锚点唯一', storeSrc.split(M6_FROM).length - 1 === 1)
  {
    const dir = path.join(tmpRoot, 'm6')
    copyDeps(dir)
    fs.writeFileSync(path.join(dir, 'db-store.mjs'), storeSrc.replace(M6_FROM, M6_TO), 'utf8')
    const mut = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    const red = r10Assertions({ createDbStore: mut.createDbStore, indexSrc }).filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M6（去掉查重命中归一）R10 断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }

  // M7：去掉 index.js 启动期归一调用与 diag
  const M7_FROM = [
    '      const normalized = dbStore.normalizeGlobalRuleKinds?.() ?? 0',
    "      if (normalized > 0) diag('global-rule-kind-normalized', { count: normalized })",
  ].join('\n')
  const M7_TO = '      // M7：去掉启动期归一调用'
  check('M7 变异锚点唯一', indexSrc.split(M7_FROM).length - 1 === 1)
  {
    const red = r10Assertions({ createDbStore: realCreateDbStore, indexSrc: indexSrc.replace(M7_FROM, M7_TO) })
      .filter((x) => !x.ok)
    const ok = red.length >= 1
    if (!ok) mutRed++
    check(`M7（去掉启动期归一调用/diag）R10 断言必红 ≥1`, ok,
      ok ? red.map((x) => x.name).join('；') : '(全绿 = 断言恒真)')
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
}

console.log(`\n变异红数：${MUT_TOTAL - mutRed}/${MUT_TOTAL}（每台变异 ≥1 条断言变红）`)
console.log(`────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 && mutRed === 0 ? 0 : 1)
