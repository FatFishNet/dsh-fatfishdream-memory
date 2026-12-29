/**
 * 回归：B06 —— 注入示例的 scope 编码、Markdown 显示转义，以及改名 / `/log`
 * 显式 scope 的统一名校验。
 *
 * ## 测什么（全部跑真实源码，不抄逻辑）
 *
 *   A. 真实 apply() + 真实 systemPrompt.context：为多个特殊 scope 注入项目规则，
 *      验证两处 search 示例与 archive 示例都用 encodeURIComponent(scope)；
 *      `R&D`、`#`/`+`、反引号、`-->`、控制字符、超长名字、中文名字都覆盖；
 *      项目标题里的反引号 / `<`/`>` / 控制字符被转义（不破坏 Markdown 注释与标题）。
 *   B. 后端 `validateScopeName` / `validateLogScopeName`：合法名通过；空/空白、
 *      超长（129）、控制字符、`__global__` 拒绝；A05 既有拒绝口径不回归。
 *   C. 真实 `/scope/rename` handler：from/to 的控制字符、超长、保留值一律 400；
 *      合法特殊字符目标、128 字符边界、正常改名仍 200。
 *   D. 真实 `/log` handler：显式 scope 的同样拒绝口径；合法特殊字符 / 128 边界通过；
 *      无 scope 无 cwd、未登记 cwd 仍 400，已登记 cwd 仍按项目 scope 写入（A05）。
 *   E. 前端 `client.js` 的 `validateScopeName`（从源码抽出执行）：与后端同一组
 *      规则与同一 128 上限（修掉旧的 60 上限漂移）。
 *
 * ## 变异自证
 *
 * 在系统临时目录的插件副本上做 M1–M11 变异（去掉 URL 编码、去掉 Markdown 转义、
 * 关掉改名 / `/log` 校验、放宽长度、前端上限退回 60、前端去掉 __global__ 检查等），
 * 每个变异必须让至少一条断言变红。全程不写生产文件、不碰真实记忆库；结束清理临时目录。
 *
 * 用法：node _dbpreview/selfcheck-audit-b06-scope-encoding-validation.mjs
 * 失败非零退出。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PKG_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const INDEX_PATH = path.join(PKG_DIR, 'index.js')
const CLIENT_PATH = path.join(PKG_DIR, 'client.js')

// 子进程里 apply() 会一直持有 SQLite 句柄；Windows 上父进程在子进程退出前删不掉
// memory.db。所以父进程只负责建/删临时目录，全部断言在子进程里跑，等子进程
// 退出（句柄随之关闭）后再清理 —— 保证结束后不残留任何临时文件。
if (process.argv[2] !== '--child') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b06-scope-encoding-'))
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', tmp], {
    stdio: 'inherit',
    env: process.env,
  })
  let code = typeof child.status === 'number' ? child.status : 1
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch (e) {
    console.error(`清理临时目录失败：${tmp}（${e?.message ?? e}）`)
    if (code === 0) code = 1
  }
  process.exit(code)
}

const TMP = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-b06-scope-encoding-'))
// 与 A12 / state-sync 同口径：apply() 选址不碰真实 USERPROFILE。
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
  } else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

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

/** 抽出 `function NAME(...) { ... }` 的声明文本（允许 `export ` 前缀）。 */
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

const noop = () => {}

function makeFakeCtx() {
  const routes = []
  const contexts = []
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
    systemPrompt: {
      context: (c) => { contexts.push(c); return noop },
      section: () => noop,
    },
    fiber: undefined,
  }
  return { ctx, routes, contexts }
}

function makeReq({ method = 'GET', headers = {}, body = undefined, urlPath = '' } = {}) {
  const buf = body === undefined
    ? Buffer.alloc(0)
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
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
      end(text) {
        try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } }
      },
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

/** 注入测试用的 scope 表：key 是目录名，scope 是记忆名。 */
const INJECT_SPECS = [
  { key: 'b06amp', scope: 'R&D', encoded: 'R%26D', header: 'R&amp;D' },
  { key: 'b06hash', scope: 'x#y+z', encoded: 'x%23y%2Bz', header: 'x#y+z' },
  { key: 'b06tick', scope: 'a`b', encoded: 'a%60b', header: 'a&#96;b', noRawTick: true },
  { key: 'b06arrow', scope: 'a-->b', encoded: 'a--%3Eb', header: 'a--&gt;b', noRawArrow: true },
  { key: 'b06ctl', scope: 'ctl\x01scope', encoded: 'ctl%01scope', header: 'ctl scope', noCtl: true },
  { key: 'b06long', scope: 'L'.repeat(129), encoded: 'L'.repeat(129), header: 'L'.repeat(129) },
  { key: 'b06zh', scope: 'B06合法项目', encoded: encodeURIComponent('B06合法项目'), header: 'B06合法项目' },
]
const CWD_SPEC = { key: 'b06cwd', scope: 'B06CwdScope' }

let runSeq = 0

/** 跑一整套断言；返回结果数组（供主套件与变异自证共用）。 */
async function runSuite({ variantDir, indexSrc, clientSrc, label }) {
  const results = []
  const ck = (name, ok, detail = '') => results.push({ name, ok: ok === true, detail })
  const root = path.join(TMP, 'roots', `${label}-${++runSeq}`)
  const wsRoot = path.join(root, 'ws')
  fs.mkdirSync(wsRoot, { recursive: true })

  const allProjects = [...INJECT_SPECS, CWD_SPEC]
  const cwdOf = {}
  for (const p of allProjects) {
    const cwd = path.join(wsRoot, p.key)
    fs.mkdirSync(cwd, { recursive: true })
    cwdOf[p.key] = cwd
  }

  const state = { version: 2, lastConsolidate: null, projects: {} }
  for (const p of allProjects) {
    state.projects[p.key] = {
      name: p.key,
      dir: cwdOf[p.key],
      cwd: cwdOf[p.key],
      scope: p.scope,
      createdAt: '2026-12-28T00:00:00.000Z',
    }
  }
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state, null, 2) + '\n', 'utf8')

  const { createDbStore } = await import(pathToFileURL(path.join(variantDir, 'db-store.mjs')).href)
  const seed = createDbStore(path.join(root, 'memory.db'), {}, noop)
  try {
    for (const p of INJECT_SPECS) {
      seed.appendProjectNote(p.scope, `B06 项目规则 ${p.key}`, 'pref')
      // 记忆索引段只在 routeTable 非空时渲染；给它一个带 topic 的流水，
      // 这样两处 search 示例（renderFromDb 与 finishInjection）都会出现。
      seed.appendLog(p.scope, `B06 索引流水 ${p.key}`, { topic: '开发日志', summary: 'B06', keywords: 'B06' })
    }
    seed.appendLog('B06RenameSrc', 'B06 改名源数据一')
    seed.appendLog('B06RenameSrc2', 'B06 改名源数据二')
  } finally {
    seed.close()
  }

  const mod = await import(
    pathToFileURL(path.join(variantDir, 'index.js')).href + '?b06=' + encodeURIComponent(`${label}-${runSeq}`)
  )
  const { ctx, routes, contexts } = makeFakeCtx()
  mod.apply(ctx, { root })
  // apply 是同步函数，ensureLayout 在后台跑；等它把 policy.md / state 落稳再断言。
  await new Promise((r) => setTimeout(r, 80))

  // ---------------------------------------------------------------- A. 注入
  const spec = contexts.find((c) => c && c.name === 'plugin:dsh-fatfishdream-memory') ?? contexts[0]
  ck('注入 context 已注册且可调用', !!spec && typeof spec.text === 'function', String(contexts.length))
  const inject = (cwd) => spec.text({ agent: { session: { header: { cwd } } } })

  for (const p of INJECT_SPECS) {
    const text = inject(cwdOf[p.key])
    ck(`注入[${p.key}] 返回完整文本`, typeof text === 'string' && text.includes('## 记忆使用说明'), '')
    if (typeof text !== 'string') continue
    const headerLine = text.split('\n').find((l) => l.startsWith('## 项目结论（')) ?? ''
    ck(
      `注入[${p.key}] 项目标题含转义后的 scope 名`,
      headerLine.includes(`## 项目结论（${p.header}）`),
      headerLine.slice(0, 140),
    )
    const searchNeedle = 'search?q=<关键词>&scope=' + p.encoded
    const searchCount = text.split(searchNeedle).length - 1
    ck(`注入[${p.key}] 两处 search 示例都 URL 编码 scope`, searchCount === 2, `出现 ${searchCount} 次`)
    ck(
      `注入[${p.key}] archive 示例 URL 编码 scope`,
      text.includes('archive?scope=' + p.encoded + '&q=<关键词>'),
      '',
    )
    if (p.encoded !== p.scope) {
      ck(
        `注入[${p.key}] 查询示例不残留未编码 scope`,
        !text.includes('scope=' + p.scope + '`') &&
          !text.includes('archive?scope=' + p.scope + '&q='),
        '',
      )
    }
    if (p.noRawTick) {
      ck(`注入[${p.key}] 项目标题不残留裸反引号`, !headerLine.includes('`'), headerLine.slice(0, 140))
    }
    if (p.noRawArrow) {
      ck(
        `注入[${p.key}] 项目标题不残留 -->`,
        !headerLine.split('<!--')[0].includes('-->'),
        headerLine.slice(0, 140),
      )
    }
    if (p.noCtl) {
      ck(`注入[${p.key}] 全文不残留控制字符`, !text.includes('\x01'), '')
    }
  }

  // ---------------------------------------------------------------- B. 后端校验函数
  const validScopes = [
    ['合法中文', 'B06合法_scope-1'],
    ['R&D', 'R&D'],
    ['# 与 +', 'x#y+z'],
    ['反引号', 'a`b'],
    ['-->', 'a-->b'],
    ['128 边界', 'a'.repeat(128)],
  ]
  const invalidScopes = [
    ['空串', ''],
    ['纯空白', '   '],
    ['129 超长', 'a'.repeat(129)],
    ['控制字符 0x01', 'bad\x01scope'],
    ['换行', 'bad\nscope'],
    ['DEL 0x7f', 'bad\x7fscope'],
    ['保留值 __global__', '__global__'],
  ]
  for (const [name, v] of validScopes) {
    ck(`后端 validateScopeName 接受 ${name}`, mod.validateScopeName(v) === true, JSON.stringify(v))
    ck(`后端 validateLogScopeName 接受 ${name}`, mod.validateLogScopeName(v) === true, JSON.stringify(v))
  }
  for (const [name, v] of invalidScopes) {
    ck(`后端 validateScopeName 拒绝 ${name}`, mod.validateScopeName(v) === false, JSON.stringify(v))
    ck(`后端 validateLogScopeName 拒绝 ${name}`, mod.validateLogScopeName(v) === false, JSON.stringify(v))
  }
  ck(
    '两个后端校验函数同口径（A05 口径不回归）',
    validScopes.every(([, v]) => mod.validateScopeName(v) === mod.validateLogScopeName(v)) &&
      invalidScopes.every(([, v]) => mod.validateScopeName(v) === mod.validateLogScopeName(v)),
    '',
  )
  ck('非字符串输入被拒绝', mod.validateScopeName(null) === false && mod.validateScopeName(123) === false, '')

  // ---------------------------------------------------------------- C. 前端校验（client.js）
  const clientDecl = extractFunctionDecl(maskCode(clientSrc), clientSrc, 'validateScopeName')
  const clientValidate = new Function(`${clientDecl}\nreturn validateScopeName`)()
  for (const [name, v] of validScopes) {
    ck(`前端 validateScopeName 接受 ${name}`, clientValidate(v, 'B06Current') === '', String(clientValidate(v, 'B06Current')))
  }
  const clientInvalid = [
    ...invalidScopes,
    ['与当前相同', 'B06Current'],
  ]
  for (const [name, v] of clientInvalid) {
    ck(`前端 validateScopeName 拒绝 ${name}`, clientValidate(v, 'B06Current') !== '', JSON.stringify(v))
  }
  ck(
    '前后端长度上限同源（均 128）',
    /name\.length > 128/.test(indexSrc) && /v\.length > 128/.test(clientSrc),
    '',
  )

  // ---------------------------------------------------------------- D. 改名路由
  const rename = (body) => call(routes, '/api/dsh-memory/scope/rename', { method: 'POST', body })
  const renameInvalid = [
    ['to 控制字符', { from: 'B06RenameSrc', to: 'bad\x01name', dryRun: true }],
    ['to 超长', { from: 'B06RenameSrc', to: 'x'.repeat(129), dryRun: true }],
    ['to 保留值 __global__', { from: 'B06RenameSrc', to: '__global__', dryRun: true }],
    ['from 控制字符', { from: 'bad\x01src', to: 'B06RenameDst', dryRun: true }],
    ['from 超长', { from: 's'.repeat(129), to: 'B06RenameDst', dryRun: true }],
    ['from 保留值 __global__', { from: '__global__', to: 'B06RenameDst', dryRun: true }],
  ]
  for (const [name, body] of renameInvalid) {
    const r = await rename(body)
    ck(
      `改名拒绝 ${name}（400）`,
      r.status === 400 && r.payload?.ok === false && String(r.payload?.error ?? '').includes('scope'),
      JSON.stringify({ status: r.status, payload: r.payload }),
    )
  }
  {
    const r = await rename({ from: 'B06RenameSrc', to: 'R&D#1', dryRun: true })
    ck(
      '改名接受合法特殊字符目标（dryRun 200）',
      r.status === 200 && r.payload?.ok === true && r.payload?.canRename === true,
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const r = await rename({ from: 'B06RenameSrc', to: 'y'.repeat(128), dryRun: true })
    ck(
      '改名接受 128 字符边界目标',
      r.status === 200 && r.payload?.ok === true,
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const r = await rename({ from: 'B06RenameSrc2', to: 'B06RenameDst2' })
    ck(
      '改名合法源/目标真实执行成功',
      r.status === 200 && r.payload?.ok === true && r.payload?.from === 'B06RenameSrc2' && r.payload?.to === 'B06RenameDst2',
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }

  // ---------------------------------------------------------------- E. /log 路由
  const log = (body) => call(routes, '/api/dsh-memory/log', { method: 'POST', body })
  {
    const r = await log({ text: 'B06 显式特殊 scope 流水', scope: 'R&D#1' })
    ck(
      '/log 接受合法特殊字符显式 scope',
      r.status === 200 && r.payload?.ok === true && r.payload?.scope === 'R&D#1',
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const r = await log({ text: 'B06 128 边界流水', scope: 'z'.repeat(128) })
    ck(
      '/log 接受 128 字符边界显式 scope',
      r.status === 200 && r.payload?.ok === true,
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  const logInvalid = [
    ['控制字符', 'bad\x01scope'],
    ['超长 129', 'x'.repeat(129)],
    ['保留值 __global__', '__global__'],
  ]
  for (const [name, scope] of logInvalid) {
    const r = await log({ text: 'B06 非法 scope 流水', scope })
    ck(
      `/log 拒绝显式 scope ${name}（400）`,
      r.status === 400 && r.payload?.ok === false && String(r.payload?.error ?? '').includes('scope'),
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const r = await log({ text: 'B06 无 scope 无 cwd' })
    ck(
      '/log 无 scope 且无 cwd → 400（无 process.cwd 回落）',
      r.status === 400 && r.payload?.ok === false,
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const r = await log({ text: 'B06 空白 scope 无 cwd', scope: '   ' })
    ck(
      '/log 空白 scope 且无 cwd → 400',
      r.status === 400 && r.payload?.ok === false,
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const unregistered = path.join(root, 'unregistered-dir')
    fs.mkdirSync(unregistered, { recursive: true })
    const r = await log({ text: 'B06 未登记 cwd', cwd: unregistered })
    ck(
      '/log 未登记 cwd → 400',
      r.status === 400 && r.payload?.ok === false,
      JSON.stringify({ status: r.status, error: r.payload?.error }),
    )
  }
  {
    const r = await log({ text: 'B06 已登记 cwd', cwd: cwdOf[CWD_SPEC.key] })
    ck(
      '/log 已登记 cwd → 200 且使用项目 scope',
      r.status === 200 && r.payload?.ok === true && r.payload?.scope === CWD_SPEC.scope,
      JSON.stringify({ status: r.status, scope: r.payload?.scope, error: r.payload?.error }),
    )
  }

  return results
}

const MUTATIONS = [
  {
    id: 'M1',
    label: 'renderFromDb 查询示例去掉 encodeURIComponent',
    file: 'index',
    apply: (s) => s.replace(
      'const scopeQuery = encodeURIComponent(projectName)',
      'const scopeQuery = String(projectName)',
    ),
  },
  {
    id: 'M2',
    label: 'finishInjection search 示例去掉 encodeURIComponent',
    file: 'index',
    apply: (s) => s.replace('encodeURIComponent(scopeHint)', 'scopeHint'),
  },
  {
    id: 'M3',
    label: 'finishInjection archive 示例去掉 encodeURIComponent',
    file: 'index',
    apply: (s) => s.replace(
      'archive?scope=${encodeURIComponent(scopeHint)}',
      'archive?scope=${scopeHint}',
    ),
  },
  {
    id: 'M4',
    label: '项目标题去掉反引号实体转义',
    file: 'index',
    apply: (s) => s.replace("        .replace(/\\u0060/g, '&#96;')\n", ''),
  },
  {
    id: 'M5',
    label: '项目标题去掉 < > 实体转义',
    file: 'index',
    apply: (s) => s
      .replace("        .replace(/</g, '&lt;')\n", '')
      .replace("        .replace(/>/g, '&gt;')\n", ''),
  },
  {
    id: 'M6',
    label: '项目标题去掉控制字符替换',
    file: 'index',
    apply: (s) => s.replace("        .replace(/[\\x00-\\x1f\\x7f]/g, ' ')\n", ''),
  },
  {
    id: 'M7',
    label: '改名路由关掉 validateScopeName 校验',
    file: 'index',
    apply: (s) => s.replace(
      'if (!validateScopeName(from) || !validateScopeName(to)) {',
      'if (false) {',
    ),
  },
  {
    id: 'M8',
    label: '/log 关掉显式 scope 校验',
    file: 'index',
    apply: (s) => s.replace(
      "if (scope !== '' && !validateLogScopeName(scope)) {",
      'if (false) {',
    ),
  },
  {
    id: 'M9',
    label: 'validateLogScopeName 放宽 128 长度上限',
    file: 'index',
    apply: (s) => s.replace(
      "if (name === '' || name.length > 128) return false",
      "if (name === '') return false",
    ),
  },
  {
    id: 'M10',
    label: '前端 validateScopeName 上限退回 60',
    file: 'client',
    apply: (s) => s.replace(
      "if (v.length > 128) return '名字太长了（上限 128 字符）'",
      "if (v.length > 60) return '名字太长了（上限 60 字符）'",
    ),
  },
  {
    id: 'M11',
    label: '前端 validateScopeName 去掉 __global__ 保留值检查',
    file: 'client',
    apply: (s) => s.replace(
      "if (v === '__global__') return '__global__ 是保留值，不能作为工作区名'",
      "if (false) return ''",
    ),
  },
]

const mutationResults = []

try {
  const baseIndex = fs.readFileSync(INDEX_PATH, 'utf8')
  const baseClient = fs.readFileSync(CLIENT_PATH, 'utf8')
  console.log('=== 主套件：真实源码行为 ===\n')
  const base = await runSuite({
    variantDir: PKG_DIR,
    indexSrc: baseIndex,
    clientSrc: baseClient,
    label: 'BASE',
  })
  for (const r of base) {
    if (r.ok) pass++
    else {
      fail++
      bad.push(`${r.name}${r.detail ? ' — ' + r.detail : ''}`)
      console.log(`  ❌ ${r.name}${r.detail ? '  ← ' + r.detail : ''}`)
    }
  }
  console.log(`主套件：${base.filter((r) => r.ok).length} 通过 / ${base.filter((r) => !r.ok).length} 失败`)

  console.log('\n=== 变异自证（临时副本，M1–M11）===\n')
  for (const mut of MUTATIONS) {
    const dir = path.join(TMP, 'variants', `${mut.id}-${mut.label.replace(/[^a-zA-Z0-9_-]+/g, '_')}`)
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    fs.cpSync(PKG_DIR, dir, { recursive: true })
    const idxPath = path.join(dir, 'index.js')
    const cliPath = path.join(dir, 'client.js')
    let idxSrc = fs.readFileSync(idxPath, 'utf8')
    let cliSrc = fs.readFileSync(cliPath, 'utf8')
    let next = mut.file === 'index' ? mut.apply(idxSrc) : mut.apply(cliSrc)
    if (mut.file === 'index') {
      if (next === idxSrc) {
        mutationResults.push({ id: mut.id, label: mut.label, red: -1, error: '变异锚点未命中' })
        check(`${mut.id} 变异自证：${mut.label}`, false, '变异锚点未命中（源码结构变了？）')
        continue
      }
      idxSrc = next
      fs.writeFileSync(idxPath, idxSrc, 'utf8')
    } else {
      if (next === cliSrc) {
        mutationResults.push({ id: mut.id, label: mut.label, red: -1, error: '变异锚点未命中' })
        check(`${mut.id} 变异自证：${mut.label}`, false, '变异锚点未命中（源码结构变了？）')
        continue
      }
      cliSrc = next
      fs.writeFileSync(cliPath, cliSrc, 'utf8')
    }

    try {
      const res = await runSuite({ variantDir: dir, indexSrc: idxSrc, clientSrc: cliSrc, label: mut.id })
      const red = res.filter((r) => !r.ok).length
      mutationResults.push({ id: mut.id, label: mut.label, red })
      check(`${mut.id} 变异自证：${mut.label}（红 ${red} 条）`, red > 0, red === 0 ? '变异未被任何断言抓住' : '')
    } catch (e) {
      mutationResults.push({ id: mut.id, label: mut.label, red: -1, error: String(e?.message ?? e) })
      check(`${mut.id} 变异自证：${mut.label}`, false, `变异套件运行抛错：${e?.message ?? e}`)
    }
  }
} catch (e) {
  fail++
  bad.push(`脚本异常：${e?.stack ?? e}`)
  console.error(`脚本异常：${e?.stack ?? e}`)
}

console.log('\n=== 变异结果 ===')
for (const r of mutationResults) {
  console.log(
    r.red > 0
      ? `  ✅ ${r.id} ${r.label}：红 ${r.red} 条`
      : `  ❌ ${r.id} ${r.label}：${r.error ?? '红 0 条（SURVIVED）'}`,
  )
}
console.log('\n' + '─'.repeat(44))
if (fail === 0) {
  console.log(`✅ B06 全部通过：${pass} 通过 / 0 失败（含 ${mutationResults.length} 个变异全部被抓住）`)
  process.exit(0)
}
console.log(`❌ B06 失败：${pass} 通过 / ${fail} 失败`)
for (const b of bad) console.log('   ' + b)
process.exit(1)
