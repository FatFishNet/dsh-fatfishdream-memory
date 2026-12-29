/**
 * B15 回归（行为级 + 变异自证）：`/memory search` 在解析不到已登记项目时
 * 不再传 `projectName=null` 静默退化成跨项目检索。
 *
 * ## 守的缺口
 *
 * 旧实现：`projectName: rj?.scope ?? null`。cwd 缺失 / 盘符根时 `resolveProjectKey`
 * 返回 undefined → 传 null；未登记目录时它仍会算出 basename scope 冒充当前项目。
 * `db-store.search` 收到 null 后 `isolate=false` → 直接跨项目检索且无任何提示。
 *
 * 新契约：默认 `/memory search` 必须落在**已登记项目**的 scope 上；解析不到就
 * 返回 `kind:'error'` 并提示「无法确定当前项目 / 未登记」+ 显式跨项目入口；
 * 跨项目只能通过 `/memory search!`（`crossProject:true`）。
 *
 * ## 怎么测（行为级，不碰真实记忆根）
 *
 * 从真实 `index.js` 源码抽出 `projectNameOf` / `slugify` / `shortHash` /
 * `resolveProjectKey` / `/memory` 命令 handler，注入真实 `createDbStore(':memory:')`
 * 与临时 state（系统临时目录）。不访问 `D:\dsh-fatfishdream-memory`，不写
 * memory.db，不动 policy.md，不启动服务。
 *
 * ## 变异自证
 *
 * 在系统临时目录的 `index.js` 副本上逐个改回旧行为 / 拆掉各道守卫，
 * 断言每个变异至少让一条基线断言变红；finally 清理临时目录，不留 `.mutbak`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { avoidReservedScope } from '../dsh-fatfishdream-memory/scope-delete.mjs'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.join(HERE, '..', 'dsh-fatfishdream-memory')
const INDEX_PATH = path.join(PLUGIN, 'index.js')

/** 把注释、字符串字面量、正则字面量逐字符替换成空格（保留换行与列偏移）。 */
function maskCode(src) {
  let out = ''
  let i = 0
  let state = 'code'
  let quote = ''
  let inClass = false
  let lastCodeChar = ''
  const blank = (ch) => (ch === '\n' ? '\n' : ' ')
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue }
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue }
      if (ch === '"' || ch === "'" || ch === '`') { state = 'str'; quote = ch; out += ' '; i++; continue }
      if (ch === '/' && '=([,!?&|;:+-*%^~<>{}'.includes(lastCodeChar)) {
        state = 'regex'; inClass = false; out += ' '; i++; continue
      }
      out += ch
      if (!/\s/.test(ch)) lastCodeChar = ch
      i++
      continue
    }
    if (state === 'str') {
      out += blank(ch)
      if (ch === '\\' && i + 1 < src.length) { out += blank(src[i + 1]); i += 2; continue }
      if (ch === quote) { state = 'code'; lastCodeChar = quote }
      i++
      continue
    }
    if (state === 'line') {
      if (ch === '\n') { state = 'code'; out += ch } else out += ' '
      i++
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue }
      out += blank(ch)
      i++
      continue
    }
    out += blank(ch)
    if (ch === '\\' && i + 1 < src.length) { out += blank(src[i + 1]); i += 2; continue }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) { state = 'code'; lastCodeChar = '/' }
    i++
  }
  return out
}

/** 从 masked 的 `{` 起按括号配对找闭合 `}`，返回原下标。 */
function braceEnd(masked, openAt) {
  let depth = 0
  for (let i = openAt; i < masked.length; i++) {
    if (masked[i] === '{') depth++
    else if (masked[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** 抽出 `function NAME(...) { ... }` 的声明文本（允许 `async ` 前缀）。 */
function extractFunctionDecl(masked, src, name) {
  const head = `function ${name}(`
  const at = masked.indexOf(head)
  if (at < 0) throw new Error(`源码里找不到 function ${name}`)
  const open = masked.indexOf('{', at)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error(`${name} 括号没配对`)
  const mAsync = /async\s+$/.exec(src.slice(Math.max(0, at - 8), at))
  return src.slice(mAsync ? at - mAsync[0].length : at, end + 1)
}

/** 抽出 `/memory` 命令的 `async handler(invocation) { ... }` 表达式文本。 */
function extractCommandHandlerExpr(masked, src) {
  const at = src.indexOf("name: 'memory'")
  if (at < 0) throw new Error("源码里找不到 name: 'memory'")
  const handlerAt = src.indexOf('async handler(invocation) {', at)
  if (handlerAt < 0) throw new Error('找不到 /memory 命令 handler')
  const open = src.indexOf('{', handlerAt)
  const end = braceEnd(masked, open)
  if (end < 0) throw new Error('/memory handler 括号没配对')
  return `async (invocation) => ${src.slice(open, end + 1)}`
}

/**
 * 用真实源码构建运行时：真实 resolveProjectKey + 真实命令 handler，
 * 注入内存库与临时 state。返回逐条结果。
 */
async function runSuite(sourceText) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const masked = maskCode(sourceText)

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b15-suite-'))
  let realStore = null
  try {
    const projectNameOf = extractFunctionDecl(masked, sourceText, 'projectNameOf')
    const slugify = extractFunctionDecl(masked, sourceText, 'slugify')
    const shortHash = extractFunctionDecl(masked, sourceText, 'shortHash')
    const resolveProjectKeyDecl = extractFunctionDecl(masked, sourceText, 'resolveProjectKey')
    const resolveProjectKey = new Function(
      'basename', 'resolve', 'createHash', 'defaultProjectDir', 'avoidReservedScope',
      `${projectNameOf}\n${slugify}\n${shortHash}\n${resolveProjectKeyDecl}\nreturn resolveProjectKey`,
    )(
      path.basename, path.resolve, createHash,
      (key) => path.join(tmpRoot, 'mem', key), avoidReservedScope,
    )
    const cmdExpr = extractCommandHandlerExpr(masked, sourceText)
    // R17/A06：/memory append 统一记账入口所需的夹具参数
    const SESSION_ID_MAX_LEN = Number(/const SESSION_ID_MAX_LEN = (\d+)/.exec(masked)?.[1] ?? NaN)
    const SESSION_STATE_LIMIT = Number(/const SESSION_STATE_LIMIT = (\d+)/.exec(masked)?.[1] ?? NaN)
    const isValidSessionId = new Function(
      'SESSION_ID_MAX_LEN',
      `${extractFunctionDecl(masked, sourceText, 'isValidSessionId')}\nreturn isValidSessionId`,
    )(SESSION_ID_MAX_LEN)
    const capSessionMap = new Function(
      `${extractFunctionDecl(masked, sourceText, 'capSessionMap')}\nreturn capSessionMap`,
    )()
    const recordTurnLogWriteDecl = extractFunctionDecl(masked, sourceText, 'recordTurnLogWrite')

    eq('抽取前提：真实 handler 与 resolveProjectKey 都在',
      cmdExpr.length > 3000 && resolveProjectKeyDecl.length > 300,
      `handler=${cmdExpr.length} resolveProjectKey=${resolveProjectKeyDecl.length}`)

    const regDir = path.join(tmpRoot, 'proj-b15')
    const renamedDir = path.join(tmpRoot, 'proj-b15-renamed')
    const unregDir = path.join(tmpRoot, 'proj-b15-unregistered')
    for (const d of [regDir, renamedDir, unregDir]) fs.mkdirSync(d, { recursive: true })
    const rootDir = path.parse(tmpRoot).root

    const state = {
      version: 2,
      lastConsolidate: null,
      projects: {
        'proj-b15': { name: 'proj-b15', cwd: regDir, dir: path.join(tmpRoot, 'mem', 'proj-b15') },
        'proj-b15-renamed': {
          name: 'proj-b15-renamed', cwd: renamedDir, dir: path.join(tmpRoot, 'mem', 'renamed'),
          scope: 'B15RenamedScope',
        },
      },
    }
    const store = {
      readState: async () => state,
      resolveProjectKey: (cwd, st) => resolveProjectKey(cwd, st ?? state),
    }

    realStore = createDbStore(':memory:', {}, () => {})
    realStore.createEntry({ table: 'profile', text: 'B15PROFILE 用户画像关键词' })
    realStore.appendFact('B15GLOBAL 全局规则关键词')
    realStore.appendProjectNote('proj-b15', 'B15REGRULE 本项目规则关键词')
    realStore.appendLog('proj-b15', 'B15ONLYREG 本项目流水正文', {
      topic: '技术讨论', summary: 'B15ONLYREG', keywords: 'B15ONLYREG',
    })
    realStore.appendLog('B15OtherScope', 'B15ONLYOTHER 别的项目流水正文', {
      topic: '技术讨论', summary: 'B15ONLYOTHER', keywords: 'B15ONLYOTHER',
    })
    realStore.appendLog('B15RenamedScope', 'B15ONLYRENAMED 改名项目流水正文', {
      topic: '技术讨论', summary: 'B15ONLYRENAMED', keywords: 'B15ONLYRENAMED',
    })

    let searchCalls = []
    const dbStore = {
      search(query, opts) {
        searchCalls.push({ query, opts: { ...opts } })
        return realStore.search(query, opts)
      },
    }
    const command = new Function(
      'dbStoreExists', 'dbStore', 'store',
      'currentTurn', 'turnActivity', 'turnLogWrites',
      'isValidSessionId', 'capSessionMap', 'SESSION_STATE_LIMIT',
      `"use strict";\n${recordTurnLogWriteDecl}\nreturn (${cmdExpr})`,
    )(
      () => true, dbStore, store,
      new Map(), new Map(), new Map(),
      isValidSessionId, capSessionMap, SESSION_STATE_LIMIT,
    )

    const call = async (rawInput, invocation = {}) => {
      searchCalls = []
      let r
      try {
        r = await command({ rawInput, ...invocation })
      } catch (error) {
        r = { kind: 'error', text: 'THROW:' + String(error?.message ?? error) }
      }
      return { r, calls: searchCalls.slice() }
    }
    const cwdInv = (cwd) => ({ agent: { session: { header: { cwd } } } })

    // ---------- 1. cwd 缺失：明确报错，不静默跨项目 ----------
    {
      const { r, calls } = await call('search B15ONLYOTHER', { agent: {} })
      eq('cwd 缺失：返回 error（不静默跨项目）', r.kind === 'error', `${r.kind} / ${r.text}`)
      eq('cwd 缺失：提示无法确定当前项目且说明 cwd 缺失',
        /无法确定当前项目/.test(r.text) && /cwd 缺失/.test(r.text), r.text)
      eq('cwd 缺失：给出显式跨项目入口 /memory search!',
        r.text.includes('/memory search! B15ONLYOTHER'), r.text)
      eq('cwd 缺失：未调用 dbStore.search', calls.length === 0, JSON.stringify(calls))
      eq('cwd 缺失：不返回命中内容', !r.text.includes('命中') && !r.text.includes('别的项目流水正文'), r.text)
    }

    // ---------- 2. cwd 空串：同样报错 ----------
    {
      const { r, calls } = await call('search B15ONLYOTHER', cwdInv(''))
      eq('cwd 空串：返回 error', r.kind === 'error', `${r.kind} / ${r.text}`)
      eq('cwd 空串：未调用 dbStore.search', calls.length === 0, JSON.stringify(calls))
    }

    // ---------- 3. 盘符根：同样报错 ----------
    {
      const { r, calls } = await call('search B15ONLYOTHER', cwdInv(rootDir))
      eq(`盘符根（${rootDir}）：返回 error`, r.kind === 'error', `${r.kind} / ${r.text}`)
      eq('盘符根：提示未登记为项目', /未登记为项目/.test(r.text), r.text)
      eq('盘符根：未调用 dbStore.search', calls.length === 0, JSON.stringify(calls))
    }

    // ---------- 4. 未登记目录：明确报错，不拿 basename 冒充 ----------
    {
      const { r, calls } = await call('search B15ONLYOTHER', cwdInv(unregDir))
      eq('未登记目录：返回 error', r.kind === 'error', `${r.kind} / ${r.text}`)
      eq('未登记目录：提示当前工作区未登记为项目', /未登记为项目/.test(r.text) && r.text.includes(unregDir), r.text)
      eq('未登记目录：未调用 dbStore.search', calls.length === 0, JSON.stringify(calls))
      eq('未登记目录：给出显式跨项目入口 /memory search!',
        r.text.includes('/memory search! B15ONLYOTHER'), r.text)
    }

    // ---------- 5. 已登记项目：正常搜索不回归 ----------
    {
      const { r, calls } = await call('search B15ONLYREG', cwdInv(regDir))
      eq('已登记项目：返回 success 且命中本项目流水',
        r.kind === 'success' && r.text.includes('命中') && r.text.includes('B15ONLYREG 本项目流水正文'), r.text)
      eq('已登记项目：scopeHint 显示仅本项目',
        r.text.includes('仅本项目「proj-b15」+ 全局规则'), r.text)
      eq('已登记项目：传 projectName=proj-b15、crossProject=false',
        calls.length === 1 && calls[0].query === 'B15ONLYREG' &&
          calls[0].opts.projectName === 'proj-b15' && calls[0].opts.crossProject === false &&
          calls[0].opts.limit === 15,
        JSON.stringify(calls))
      eq('已登记项目：保留既有输出格式（全文/跨项目提示）',
        r.text.includes('要看全文：/memory show <id>') && r.text.includes('要跨项目找：/memory search! <词>'), r.text)
    }

    // ---------- 6. 已登记项目搜别的项目词：隔离不回归 ----------
    {
      const { r, calls } = await call('search B15ONLYOTHER', cwdInv(regDir))
      eq('已登记项目搜别的项目词：未命中且不带出别的项目正文',
        r.kind === 'success' && r.text.includes('未命中') && !r.text.includes('别的项目流水正文'), r.text)
      eq('已登记项目搜别的项目词：仍传 projectName=proj-b15、crossProject=false',
        calls.length === 1 && calls[0].opts.projectName === 'proj-b15' && calls[0].opts.crossProject === false,
        JSON.stringify(calls))
    }

    // ---------- 7. 已登记项目搜全局规则：全局规则仍可见 ----------
    {
      const { r } = await call('search B15GLOBAL', cwdInv(regDir))
      eq('已登记项目搜全局规则：命中全局规则',
        r.kind === 'success' && r.text.includes('B15GLOBAL 全局规则关键词'), r.text)
    }

    // ---------- 8. 改名项目：用 state.projects[key].scope，而不是目录名 ----------
    {
      const { r, calls } = await call('search B15ONLYRENAMED', cwdInv(renamedDir))
      eq('改名项目：按映射 scope 命中改名项目流水',
        r.kind === 'success' && r.text.includes('B15ONLYRENAMED 改名项目流水正文'), r.text)
      eq('改名项目：scopeHint 显示改名后的 scope',
        r.text.includes('仅本项目「B15RenamedScope」+ 全局规则'), r.text)
      eq('改名项目：传 projectName=B15RenamedScope（不是目录名 key）',
        calls.length === 1 && calls[0].opts.projectName === 'B15RenamedScope' &&
          calls[0].opts.crossProject === false,
        JSON.stringify(calls))
    }

    // ---------- 9. 显式 search!：跨项目必须显式，且无 cwd 也允许 ----------
    {
      const { r, calls } = await call('search! B15ONLYOTHER', { agent: {} })
      eq('显式 search!（cwd 缺失）：返回 success 且命中别的项目流水',
        r.kind === 'success' && r.text.includes('别的项目流水正文'), `${r.kind} / ${r.text}`)
      eq('显式 search!：传 crossProject=true、projectName=null',
        calls.length === 1 && calls[0].opts.crossProject === true && calls[0].opts.projectName === null,
        JSON.stringify(calls))
      eq('显式 search!：scopeHint 显示跨全部项目',
        r.text.includes('跨全部项目') && !r.text.includes('未命中'), r.text)
    }

    // ---------- 10. 显式 search! + 未登记目录：同样允许 ----------
    {
      const { r, calls } = await call('search! B15ONLYOTHER', cwdInv(unregDir))
      eq('显式 search!（未登记目录）：返回 success 且命中别的项目流水',
        r.kind === 'success' && r.text.includes('别的项目流水正文'), `${r.kind} / ${r.text}`)
      eq('显式 search!（未登记目录）：crossProject=true（不被登记检查拦住）',
        calls.length === 1 && calls[0].opts.crossProject === true,
        JSON.stringify(calls))
    }

    // ---------- 11. 显式合法 scope（store 级）：正常隔离检索 ----------
    {
      const hit = realStore.search('B15ONLYREG', { projectName: 'proj-b15' })
      const miss = realStore.search('B15ONLYOTHER', { projectName: 'proj-b15' })
      eq('显式合法 scope（store 级）：命中本项目流水',
        hit.some((x) => x.table === 'logs' && x.scope === 'proj-b15'), JSON.stringify(hit))
      eq('显式合法 scope（store 级）：不串别的项目',
        miss.length === 0, JSON.stringify(miss))
    }

    // ---------- 12. 空查询仍提示用法 ----------
    {
      const { r } = await call('search', cwdInv(regDir))
      eq('空查询：仍返回用法提示', r.kind === 'error' && r.text.includes('用法：/memory search <关键词>'), r.text)
    }

    return results
  } finally {
    try { realStore?.close() } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
  }
}

// ============================================================
// 基线：真实源码
// ============================================================
const realIndexSrc = fs.readFileSync(INDEX_PATH, 'utf8')

let pass = 0
let fail = 0
const report = (label, results) => {
  for (const r of results) {
    if (r.ok) pass++
    else fail++
    if (!r.ok) console.log(`  ❌ [${label}] ${r.name}${r.detail ? '  ← ' + r.detail : ''}`)
  }
  const reds = results.filter((r) => !r.ok)
  console.log(`  ${label}：PASS=${results.length - reds.length} / FAIL=${reds.length} / TOTAL=${results.length}`)
  return reds
}

console.log('\n=== B15 行为级回归（真实源码 + 内存 SQLite + 临时 state） ===\n')
const baseline = await runSuite(realIndexSrc)
report('基线', baseline)

// ============================================================
// 变异自证：系统临时目录源码副本，finally 清理，无 .mutbak 残留
// ============================================================
const MUTATIONS = [
  {
    id: 'M1',
    label: '删掉 B15 登记守卫，回退到 projectName: rj?.scope ?? null',
    apply: (src) => {
      const startAnchor = '                // ★ B15：默认搜索必须落在「已登记项目」的 scope 上。'
      const start = src.indexOf(startAnchor)
      const callAnchor = '                const rows = dbStore.search(query, {'
      const end = src.indexOf(callAnchor)
      if (start < 0 || end < 0 || end <= start) throw new Error('M1 未命中守卫锚点')
      let out = src.slice(0, start) + src.slice(end)
      if (!out.includes('projectName: registered ? rj.scope : null,')) throw new Error('M1 未命中 projectName 锚点')
      out = out.replace('projectName: registered ? rj.scope : null,', 'projectName: rj?.scope ?? null,')
      const hintAnchor = '                  : registered\n                    ? `· 仅本项目「${rj.scope}」+ 全局规则`'
      if (!out.includes(hintAnchor)) throw new Error('M1 未命中 scopeHint 锚点')
      out = out.replace(hintAnchor,
        '                  : rj?.scope\n                    ? `· 仅本项目「${rj.scope}」+ 全局规则`')
      return out
    },
  },
  {
    id: 'M2',
    label: '登记检查退化为只看 resolveProjectKey 是否返回 scope',
    apply: (src) => {
      const from = 'const registered = !!(rj?.key && st?.projects?.[rj.key])'
      if (!src.includes(from)) throw new Error('M2 未命中锚点')
      return src.replace(from, 'const registered = !!rj?.scope')
    },
  },
  {
    id: 'M3',
    label: '显式 search! 失效（crossProject 恒 false）',
    apply: (src) => {
      const from = "const crossProject = action === 'search!'"
      if (!src.includes(from)) throw new Error('M3 未命中锚点')
      return src.replace(from, 'const crossProject = false')
    },
  },
  {
    id: 'M4',
    label: '已登记项目用目录名 key 当 projectName，丢掉 scope 映射',
    apply: (src) => {
      const from = 'projectName: registered ? rj.scope : null,'
      if (!src.includes(from)) throw new Error('M4 未命中锚点')
      return src.replace(from, 'projectName: registered ? rj.key : null,')
    },
  },
  {
    id: 'M5',
    label: '普通搜索也强制 crossProject:true（隔离失效）',
    apply: (src) => {
      const from = '                  projectName: registered ? rj.scope : null,\n                  crossProject,'
      if (!src.includes(from)) throw new Error('M5 未命中锚点')
      return src.replace(from,
        '                  projectName: registered ? rj.scope : null,\n                  crossProject: true,')
    },
  },
  {
    id: 'M6',
    label: '未登记错误返回 kind:success（状态降级为成功）',
    apply: (src) => {
      const at = src.indexOf('无法确定当前项目：${where}。')
      if (at < 0) throw new Error('M6 未命中错误文本锚点')
      const k = src.lastIndexOf("kind: 'error'", at)
      if (k < 0) throw new Error('M6 未命中 kind:error 锚点')
      return src.slice(0, k) + "kind: 'success'" + src.slice(k + "kind: 'error'".length)
    },
  },
  {
    id: 'M7',
    label: '错误提示里删掉 /memory search! 显式跨项目入口',
    apply: (src) => {
      const from = '要跨全部项目查找，请显式使用：/memory search! ${query}'
      if (!src.includes(from)) throw new Error('M7 未命中锚点')
      return src.replace(from, '请换个工作区再试')
    },
  },
]

console.log('\n=== 变异自证（每个变异必须红 ≥1 条） ===\n')
let mutationFail = 0
for (const mu of MUTATIONS) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b15-mutation-'))
  try {
    // 变异只落在临时副本上；生产文件不碰，也不生成 .mutbak
    const target = path.join(tmpDir, 'index.js')
    fs.copyFileSync(INDEX_PATH, target)
    const mutated = mu.apply(fs.readFileSync(target, 'utf8'))
    fs.writeFileSync(target, mutated, 'utf8')
    const results = await runSuite(fs.readFileSync(target, 'utf8'))
    const reds = results.filter((r) => !r.ok)
    const ok = reds.length >= 1
    if (!ok) mutationFail++
    console.log(`  ${ok ? '✅' : '❌'} ${mu.id} ${mu.label}：红 ${reds.length}/${baseline.length}` +
      (reds.length ? ` —— ${reds.slice(0, 4).map((r) => r.name).join('；')}` : '（全绿 = 断言恒真，变异无效）'))
    if (reds.length) console.log(`      首条红详情：${reds[0].name} ← ${reds[0].detail}`)
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

console.log(`\nB15 汇总：${pass} 通过 / ${fail} 失败；变异 ${MUTATIONS.length - mutationFail}/${MUTATIONS.length} 被杀死\n`)
if (fail > 0 || mutationFail > 0 || baseline.length === 0) process.exit(1)
