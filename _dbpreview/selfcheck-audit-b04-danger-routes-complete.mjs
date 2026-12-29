/**
 * B04 回归：DANGER_ROUTES 清单完整 —— 所有非 /log 的写方法路由必须入列。
 *
 * ## 守的缺口（2026-12-28 审计 B04）
 *
 * `DANGER_ROUTES` 的判据此前写的是「不可逆或改变归属」，于是
 * `/entry/update`、`/entry/status`、`/entry/topic`、`/heartbeat` 这几条
 * 会写记忆 / 写用户 policy.md 的 POST 路由一直漏在清单外 —— 任何同源页面
 * 都能不带 `x-dsh-memory-intent` 直接调它们改数据。
 * 同一判据下还漏了 `/entry/create`（新增条目）与 `/enhancements`
 * （POST 写 enhancements.json）。
 *
 * `/log` 继续排除：它是**设计内的主写入通道**（模型经 log.ps1 / 直接 POST
 * 写流水），加闸门会让没带头的写流水静默 403，直接触及硬约束 15。
 *
 * ## 怎么测（真实源码）
 *
 * 1. 从真实 `index.js` 抽出 `DANGER_ROUTES` 字面量并求值成 Set；
 * 2. 从真实源码抽出全部 `path: '/api/dsh-memory/...'` 及其 handler 片段
 *    （先剥注释：注释里出现的方法检查不算代码）；
 * 3. 按 handler 里的 `req.method` 白名单把路由分为「写方法路由」与只读路由；
 * 4. 断言：
 *      · 六个写路由在集合里，且它们被真实路由表/方法白名单识别为写路由
 *        （防空转：路由改名后「在集合里」不能只是碰巧）；
 *      · 所有非 `/log` 写路由 ⊆ DANGER_ROUTES（漏登记即红）；
 *      · `/log` 不在集合里，且 `/log` 路由真实存在并确实是写路由；
 *      · DANGER_ROUTES 每一项都能在真实路由表里找到（防改名/拼错挂空）；
 *      · 没有方法白名单的路由必须全部在只读允许清单里
 *        （新路由必须显式分类，防止写路由绕过方法白名单检测）。
 *      · R12：从真实 index.js 抽出 checkDangerIntent / withSourceCheck，
 *        验证 GET/HEAD/OPTIONS 对 DANGER_ROUTES 内所有路由缺头也放行（不 403），
 *        写方法（POST/PUT/PATCH/DELETE）缺头仍 403，且 403 文案去掉「不可逆」；
 *      · R12：`/scope/delete/status` 补了只读方法白名单（GET/HEAD/OPTIONS，
 *        写方法 405），且仍在只读允许清单覆盖范围内。
 *      · 2026-12-29 审计修复（复查记录 §3.1「恒真/空过断言」）：只读允许清单
 *        逐条对回真实路由表 —— 每条都必须真实注册且不被识别为写路由。
 *        原「清单.has('/scope/delete/status')」查的是测试自己的常量，恒真，已替换。
 *
 * 注意：`DANGER_ROUTES` 仍包含 `/scope/delete/status`（锁态可见性的一部分，
 * 写方法仍受闸门约束），只读检查只做
 * 「写路由 ⊆ 集合」单向覆盖 + 「集合每项都是真实路由」反向存在性检查。
 *
 * ## 变异自证
 *
 * 在系统临时目录的副本上逐个做变异（M1…）：把六条新入列路由逐条剥掉、
 * 把 `/log` 误加进集合、新增未登记的 POST 写路由、新增无方法白名单的路由、
 * 把集合里的路径写错一字、把被保护路由改名、把 checkDangerIntent 改回按 path
 * 全方法要求意图头、改回「不可逆」403 文案、撤掉 `/scope/delete/status` 方法白名单。
 * 把 `/scope/delete/status` 改成接受 POST（只读分类与真实源码漂移）。
 * 每个变异必须至少让一条断言变红，
 * 且红的是预期断言。结束时清理临时目录、校验生产文件哈希未变、无 `.mutbak`。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let pass = 0
let fail = 0
const bad = []

function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INDEX_PATH = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')

const LOG_PATH = '/api/dsh-memory/log'
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * B04 点名四条 + 同判据（写方法路由）下补上的两条。
 * 断言分三层：在真实路由表里 / 被识别为写路由 / 在 DANGER_ROUTES 里。
 */
const NAMED_WRITE_ROUTES = [
  '/api/dsh-memory/entry/update',
  '/api/dsh-memory/entry/status',
  '/api/dsh-memory/entry/topic',
  '/api/dsh-memory/heartbeat',
  '/api/dsh-memory/entry/create',
  '/api/dsh-memory/enhancements',
]

/**
 * 没有 `req.method` 白名单的只读路由（或只写诊断日志、不写用户数据的路由）。
 * 它们不需要 DANGER_ROUTES 闸门；任何**新**的无白名单路由若不在此清单里，
 * 分类断言会红 —— 迫使新增路由显式说明自己是只读还是写路由。
 *
 * `/scope/delete/status` 也在 DANGER_ROUTES 里（锁态可见性要求），但它是只读的，
 * 所以这里同时列入只读允许清单（R12 给它补了方法白名单后仍保留在清单里，
 * 作为「只读允许路由」的显式分类证据）。
 */
const READ_ONLY_ROUTES = new Set([
  '/api/dsh-memory/state',
  '/api/dsh-memory/entries',
  '/api/dsh-memory/entry',
  '/api/dsh-memory/archive',
  '/api/dsh-memory/stats-breakdown',
  '/api/dsh-memory/persona-check',
  '/api/dsh-memory/client-report', // 只把擦除器诊断写进日志，不写记忆/配置；GET 形态
  '/api/dsh-memory/search',
  '/api/dsh-memory/scope/list',
  '/api/dsh-memory/scope/delete/status',
])

/**
 * 剥掉行注释与块注释（字符串内的 `//` / `/*` 不当注释）。
 * 与 `selfcheck-danger-routes.mjs` 的 stripComments 同形。
 * 已知边界：不识别正则字面量里的 `//`（当前 index.js 路由段内没有这种写法）。
 */
function stripComments(src) {
  let out = ''
  let i = 0
  let state = 'code'
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && n === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'sq'; out += c; i++; continue }
      if (c === '"') { state = 'dq'; out += c; i++; continue }
      if (c === '`') { state = 'tpl'; out += c; i++; continue }
      out += c
      i++
      continue
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c }
      i++
      continue
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; i += 2; continue }
      if (c === '\n') out += c
      i++
      continue
    }
    if (c === '\\') { out += c + (n ?? ''); i += 2; continue }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) {
      state = 'code'
      out += c
      i++
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * 抽 DANGER_ROUTES 字面量并求值成 Set。抽不出返回 null。
 * 与 `selfcheck-danger-routes.mjs` 使用同一字面量匹配方式。
 */
function extractDangerRoutes(indexSrc) {
  const m = indexSrc.match(/const DANGER_ROUTES = new Set\(\[[\s\S]*?\]\)/)
  if (!m) return null
  try {
    // eslint-disable-next-line no-new-func
    const value = new Function(`${m[0]}\nreturn DANGER_ROUTES`)()
    return value instanceof Set ? value : null
  } catch {
    return null
  }
}

/**
 * 按开括号配对抽出 `const name = (...) => { ... }` 完整函数文本。
 * 与 `selfcheck-danger-routes.mjs` 的 extractFn 同形。
 */
function extractFn(indexSrc, pattern) {
  const m = indexSrc.match(pattern)
  if (!m) return null
  const start = m.index + m[0].length - 1
  let depth = 0
  for (let i = start; i < indexSrc.length; i++) {
    if (indexSrc[i] === '{') depth++
    else if (indexSrc[i] === '}') {
      depth--
      if (depth === 0) return indexSrc.slice(m.index, i + 1)
    }
  }
  return null
}

/**
 * 从真实 index.js 抽出可执行的 checkDangerIntent（与 selfcheck-danger-routes.mjs
 * 的 makeFactory 同一手法：清单字面量 + 两个头常量 + 函数体）。
 * 抽不出返回 null（红出来，不让断言空转）。
 */
function extractCheckDangerIntent(indexSrc) {
  const routes = indexSrc.match(/const DANGER_ROUTES = new Set\(\[[\s\S]*?\]\)/)
  const header = indexSrc.match(/const DANGER_HEADER = '[^']*'/)
  const value = indexSrc.match(/const DANGER_HEADER_VALUE = '[^']*'/)
  const fn = extractFn(indexSrc, /const checkDangerIntent = \([^)]*\) => \{/)
  if (!routes || !header || !value || !fn) return null
  try {
    // eslint-disable-next-line no-new-func
    return new Function(
      `${routes[0]}\n${header[0]}\n${value[0]}\n${fn}\nreturn checkDangerIntent`,
    )()
  } catch {
    return null
  }
}

/**
 * 从剥过注释的源码里抽路由表：每个 `path: '/api/dsh-memory/...'` 到下一个
 * 路由 path 之前的文本，视为该路由的对象片段（含 handler）。
 */
function extractRouteEntries(indexSrc) {
  const clean = stripComments(indexSrc)
  const hits = [...clean.matchAll(/path:\s*'(\/api\/dsh-memory\/[^']+)'/g)]
  return hits.map((m, i) => {
    const end = i + 1 < hits.length ? hits[i + 1].index : clean.length
    return { path: m[1], text: clean.slice(m.index, end) }
  })
}

/**
 * 该路由片段是否接受写方法（POST/PUT/PATCH/DELETE）。
 *
 * 判据来自真实源码的写法：
 *   - `if (req.method !== 'POST') return 405` → 只接受 POST（写）；
 *   - `if (req.method === 'GET') ...` + `if (req.method !== 'POST') return 405`
 *     → GET 只读 + POST 写（heartbeat / enhancements）。
 * 只要 handler 里出现对写方法的 `req.method` 比较，就视为写方法路由。
 * 没有任何 `req.method` 比较的交给 `READ_ONLY_ROUTES` 分类断言兜底。
 */
function acceptsWriteMethod(routeText) {
  const checks = [...routeText.matchAll(/req\.method\s*(===|!==)\s*'([A-Z]+)'/g)]
  for (const [, op, method] of checks) {
    if (WRITE_METHODS.has(method)) return true
    if (op === '!==' && method === 'GET') return true
  }
  return false
}

/**
 * 评测一段 index.js 文本（真实源码或临时副本的变异源码）。
 * 所有断言通过 emit(label, ok, detail) 输出，便于主流程与变异段共用同一套判据。
 */
function evaluate(indexSrc, emit) {
  const set = extractDangerRoutes(indexSrc)
  emit('能从源码抽出 DANGER_ROUTES 清单', set !== null, '源码结构变了？')
  if (set === null) return

  const entries = extractRouteEntries(indexSrc)
  const routePaths = entries.map((e) => e.path)
  const allPaths = new Set(routePaths)
  emit(
    '能从源码抽出真实路由表（27 条附近）',
    routePaths.length >= 20,
    `只抽出 ${routePaths.length} 条 —— 路由结构变了？`,
  )

  for (const p of NAMED_WRITE_ROUTES) {
    const entry = entries.find((e) => e.path === p)
    emit(`点名写路由 ${p} 在真实路由表里`, entry !== undefined)
    emit(
      `点名写路由 ${p} 被方法白名单识别为写路由`,
      entry !== undefined && acceptsWriteMethod(entry.text),
      entry === undefined ? '路由不存在' : 'handler 里没看到写方法的 req.method 检查',
    )
    emit(
      `★ ${p} 在 DANGER_ROUTES 里`,
      set.has(p),
      `当前清单：${[...set].join(', ')}`,
    )
  }

  const logEntry = entries.find((e) => e.path === LOG_PATH)
  emit('/log 路由确实注册着', logEntry !== undefined)
  emit(
    '/log 被识别为写路由（否则「/log 排除」断言会空转）',
    logEntry !== undefined && acceptsWriteMethod(logEntry.text),
  )
  emit(
    '★★ /log 不在 DANGER_ROUTES 里（设计内主写入通道，加闸门会断写流水）',
    !set.has(LOG_PATH),
    `当前清单：${[...set].join(', ')}`,
  )

  const writePaths = [...new Set(entries.filter((e) => acceptsWriteMethod(e.text)).map((e) => e.path))]
  emit(
    '识别出的写路由数量 ≥ 16（防止识别器失效后覆盖断言空转）',
    writePaths.length >= 16,
    `只识别出 ${writePaths.length} 条：${writePaths.join(', ')}`,
  )

  const uncovered = writePaths.filter((p) => p !== LOG_PATH && !set.has(p))
  emit(
    '★ 所有非 /log 写路由都在 DANGER_ROUTES 里（漏登记即红）',
    uncovered.length === 0,
    `漏登记：${uncovered.join(', ')}`,
  )

  const ghosts = [...set].filter((p) => !allPaths.has(p))
  emit(
    '★ DANGER_ROUTES 每一项都是真实注册的路由（防改名/拼错后闸门挂空）',
    ghosts.length === 0,
    `源码里找不到：${ghosts.join(', ')}`,
  )

  const unguarded = [
    ...new Set(
      entries
        .filter((e) => !/req\.method\s*!==?\s*'[A-Z]+'/.test(e.text))
        .map((e) => e.path),
    ),
  ]
  const unknownUnguarded = unguarded.filter((p) => !READ_ONLY_ROUTES.has(p))
  emit(
    '★ 无方法白名单的路由必须全部在只读允许清单里（新路由必须显式分类）',
    unknownUnguarded.length === 0,
    `未分类的无白名单路由：${unknownUnguarded.join(', ')}`,
  )
  // 2026-12-29 审计修复（复查记录 §3.1「恒真/空过断言」）：这里原来写的是
  // `READ_ONLY_ROUTES.has('/api/dsh-memory/scope/delete/status')` —— 断言对象是
  // 测试自己的常量，恒真。现在把整份只读允许清单逐条对回真实路由表：每条都
  // 必须真实注册，且不被识别为写路由 —— 清单与生产源码漂移即红（M15 自证）。
  const readOnlyProblems = []
  for (const p of READ_ONLY_ROUTES) {
    const e = entries.find((x) => x.path === p)
    if (!e) {
      readOnlyProblems.push(`${p}：真实路由表里找不到`)
      continue
    }
    if (acceptsWriteMethod(e.text)) {
      readOnlyProblems.push(`${p}：真实 handler 被识别为写路由，不该归入只读清单`)
    }
  }
  emit(
    '★ 只读允许清单逐条对得上真实源码（都真实注册且都不接受写方法）',
    readOnlyProblems.length === 0,
    readOnlyProblems.join(' | '),
  )

  // ---- R12：方法级意图头 + /scope/delete/status 方法白名单 + 403 文案 ----
  const statusEntry = entries.find((e) => e.path === '/api/dsh-memory/scope/delete/status')
  const statusText = statusEntry ? stripComments(statusEntry.text) : ''
  emit(
    '★ /scope/delete/status 有只读方法白名单（GET/HEAD/OPTIONS，写方法 405）',
    statusEntry !== undefined &&
      /req\.method/.test(statusText) &&
      /'GET'/.test(statusText) &&
      /'HEAD'/.test(statusText) &&
      /'OPTIONS'/.test(statusText) &&
      /json\(res,\s*405/.test(statusText),
    statusEntry === undefined ? '路由不存在' : 'handler 里没看到 GET/HEAD/OPTIONS 白名单与 405',
  )

  const check = extractCheckDangerIntent(indexSrc)
  emit('能从真实源码抽出可执行的 checkDangerIntent', typeof check === 'function')
  if (typeof check === 'function') {
    for (const p of set) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const verdict = check({ method, headers: {} }, p)
        emit(
          `★ ${method} 无意图头放行（不 403）：${p}`,
          verdict.ok === true,
          JSON.stringify(verdict),
        )
      }
      const denied = check({ method: 'POST', headers: {} }, p)
      emit(
        `★ POST 无意图头拒绝（403）：${p}`,
        denied.ok === false && denied.status === 403 && denied.reason === 'missing-intent-header',
        JSON.stringify(denied),
      )
      const allowed = check({ method: 'POST', headers: { 'x-dsh-memory-intent': '1' } }, p)
      emit(
        `POST 带意图头放行：${p}`,
        allowed.ok === true,
        JSON.stringify(allowed),
      )
    }
  }

  const withSource = extractFn(indexSrc, /const withSourceCheck = \([^)]*\) => \{/)
  const withSourceText = withSource ? stripComments(withSource) : ''
  emit(
    '★ 403 文案为「该接口要求请求头」且不含「不可逆」',
    withSourceText.includes('该接口要求请求头') &&
      withSourceText.includes('DANGER_HEADER') &&
      !withSourceText.includes('不可逆'),
    withSource === null ? '抽不出 withSourceCheck' : '',
  )
}

function evaluateCollect(indexSrc) {
  const failures = []
  let passed = 0
  evaluate(indexSrc, (label, ok, detail = '') => {
    if (ok) passed++
    else failures.push(detail ? `${label} — ${detail}` : label)
  })
  return { passed, failures }
}

/** 递归找 .mutbak 残留（跳过依赖/备份目录）。 */
function findMutbak(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'back') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) findMutbak(p, out)
    else if (e.name.endsWith('.mutbak')) out.push(p)
  }
  return out
}

// ============================================================
const ORIGINAL = fs.readFileSync(INDEX_PATH, 'utf8')
const ORIGINAL_HASH = crypto.createHash('sha256').update(ORIGINAL).digest('hex')

console.log('\n=== 1. B04 主断言：真实源码上的 DANGER_ROUTES 完整性 ===\n')
evaluate(ORIGINAL, (label, ok, detail = '') => check(label, ok, detail))

// ============================================================
console.log('\n=== 2. 变异自证：临时副本上改坏，断言必须变红 ===\n')
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b04-danger-routes-'))
  const tmpIndex = path.join(tmpDir, 'index.js')

  const ROUTE_INSERT_ANCHOR =
    '\n    ]\n\n    // ★ 2026-12-12：工作区清理四条路由**始终注册**'
  const probeWriteRoute = [
    '      {',
    "        kind: 'exact',",
    "        path: '/api/dsh-memory/b04-probe-write',",
    '        handler: async (req, res) => {',
    "          if (req.method !== 'POST') return json(res, 405, { ok: false })",
    '          json(res, 200, { ok: true })',
    '        },',
    '      },',
    '',
  ].join('\n')
  const probeUnguardedRoute = [
    '      {',
    "        kind: 'exact',",
    "        path: '/api/dsh-memory/b04-probe-unguarded',",
    '        handler: async (_req, res) => {',
    '          json(res, 200, { ok: true })',
    '        },',
    '      },',
    '',
  ].join('\n')

  const MUTATIONS = [
    {
      label: 'M1 从 DANGER_ROUTES 剥掉 entry/update（= 修复前）',
      edits: [{ from: "      '/api/dsh-memory/entry/update', // 改正文 / review\n", to: '' }],
      expect: '★ /api/dsh-memory/entry/update 在 DANGER_ROUTES 里',
    },
    {
      label: 'M2 从 DANGER_ROUTES 剥掉 entry/status（= 修复前）',
      edits: [{ from: "      '/api/dsh-memory/entry/status', // 停用 / 恢复 / 软删\n", to: '' }],
      expect: '★ /api/dsh-memory/entry/status 在 DANGER_ROUTES 里',
    },
    {
      label: 'M3 从 DANGER_ROUTES 剥掉 entry/topic（= 修复前）',
      edits: [{ from: "      '/api/dsh-memory/entry/topic', // 改 topic（单条与批量 items 同路径）\n", to: '' }],
      expect: '★ /api/dsh-memory/entry/topic 在 DANGER_ROUTES 里',
    },
    {
      label: 'M4 从 DANGER_ROUTES 剥掉 heartbeat（= 修复前）',
      edits: [{ from: "      '/api/dsh-memory/heartbeat', // POST 写用户 policy.md 的收尾语\n", to: '' }],
      expect: '★ /api/dsh-memory/heartbeat 在 DANGER_ROUTES 里',
    },
    {
      label: 'M5 从 DANGER_ROUTES 剥掉 entry/create（同判据漏项）',
      edits: [{ from: "      '/api/dsh-memory/entry/create', // 新增条目\n", to: '' }],
      expect: '★ /api/dsh-memory/entry/create 在 DANGER_ROUTES 里',
    },
    {
      label: 'M6 从 DANGER_ROUTES 剥掉 enhancements（同判据漏项）',
      edits: [{ from: "      '/api/dsh-memory/enhancements', // POST 写 enhancements.json\n", to: '' }],
      expect: '★ /api/dsh-memory/enhancements 在 DANGER_ROUTES 里',
    },
    {
      label: 'M7 把 /log 误加进 DANGER_ROUTES',
      edits: [
        {
          from: '    const DANGER_ROUTES = new Set([\n',
          to: "    const DANGER_ROUTES = new Set([\n      '/api/dsh-memory/log', // ← 变异：误加主写入通道\n",
        },
      ],
      expect: '★★ /log 不在 DANGER_ROUTES 里',
    },
    {
      label: 'M8 新增 POST 写路由但漏登记 DANGER_ROUTES',
      edits: [
        {
          from: ROUTE_INSERT_ANCHOR,
          to: `\n${probeWriteRoute}    ]\n\n    // ★ 2026-12-12：工作区清理四条路由**始终注册**`,
        },
      ],
      expect: '★ 所有非 /log 写路由都在 DANGER_ROUTES 里',
    },
    {
      label: 'M9 新增没有方法白名单的路由（分类断言兜底）',
      edits: [
        {
          from: ROUTE_INSERT_ANCHOR,
          to: `\n${probeUnguardedRoute}    ]\n\n    // ★ 2026-12-12：工作区清理四条路由**始终注册**`,
        },
      ],
      expect: '★ 无方法白名单的路由必须全部在只读允许清单里',
    },
    {
      label: 'M10 把清单里的 entry/update 写错一字（闸门挂空）',
      edits: [
        {
          from: "      '/api/dsh-memory/entry/update', // 改正文 / review\n",
          to: "      '/api/dsh-memory/entry/updat', // 改正文 / review\n",
        },
      ],
      expect: '★ DANGER_ROUTES 每一项都是真实注册的路由',
    },
    {
      label: 'M11 把被保护路由 heartbeat 改名（清单与路由脱节）',
      edits: [
        {
          from: "        path: '/api/dsh-memory/heartbeat',",
          to: "        path: '/api/dsh-memory/heartbeat-renamed',",
        },
      ],
      expect: '★ DANGER_ROUTES 每一项都是真实注册的路由',
    },
    {
      label: 'M12 checkDangerIntent 去掉方法判定（GET 也要求意图头 = 修复前）',
      edits: [
        {
          from: "      const method = String(req?.method ?? '').toUpperCase()\n      if (READ_METHODS.has(method)) return { ok: true }\n",
          to: '',
        },
      ],
      expect: '★ GET 无意图头放行（不 403）：/api/dsh-memory/enhancements',
    },
    {
      label: 'M13 403 文案改回「该操作不可逆」',
      edits: [
        {
          from: 'error: `该接口要求请求头 ${DANGER_HEADER}: ${DANGER_HEADER_VALUE}`',
          to: 'error: `该操作不可逆，需要请求头 ${DANGER_HEADER}: ${DANGER_HEADER_VALUE}`',
        },
      ],
      expect: '★ 403 文案为「该接口要求请求头」且不含「不可逆」',
    },
    {
      label: 'M14 撤掉 /scope/delete/status 的只读方法白名单（= 修复前）',
      edits: [
        {
          from: "            if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {\n              return json(res, 405, { ok: false, error: '只接受 GET / HEAD / OPTIONS（只读查询删除状态）' })\n            }\n",
          to: '',
        },
      ],
      expect: '★ /scope/delete/status 有只读方法白名单（GET/HEAD/OPTIONS，写方法 405）',
    },
    {
      label: 'M15 /scope/delete/status 改成接受 POST（只读分类与真实源码漂移）',
      edits: [
        {
          from: "            if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {\n              return json(res, 405, { ok: false, error: '只接受 GET / HEAD / OPTIONS（只读查询删除状态）' })\n            }\n",
          to: "            if (!['GET', 'HEAD', 'OPTIONS', 'POST'].includes(req.method)) {\n              return json(res, 405, { ok: false, error: '只接受 GET / HEAD / OPTIONS（只读查询删除状态）' })\n            }\n            if (req.method !== 'POST') return json(res, 405, { ok: false })\n",
        },
      ],
      expect: '★ 只读允许清单逐条对得上真实源码',
    },
  ]

  try {
    // 基线自证：未变异的临时副本必须 0 失败（harness 本身是好的）
    fs.writeFileSync(tmpIndex, ORIGINAL, 'utf8')
    const base = evaluateCollect(fs.readFileSync(tmpIndex, 'utf8'))
    check(
      '基线：未变异副本上评测 0 失败（harness 自证）',
      base.failures.length === 0,
      base.failures.slice(0, 3).join(' | '),
    )

    for (const mu of MUTATIONS) {
      let mutated = ORIGINAL
      let anchorsOk = true
      for (const ed of mu.edits) {
        const n = mutated.split(ed.from).length - 1
        check(`${mu.label}：变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
        if (n !== 1) {
          anchorsOk = false
          break
        }
        mutated = mutated.replace(ed.from, ed.to)
      }
      if (!anchorsOk) continue
      check(`${mu.label}：变异真的改到了源码`, mutated !== ORIGINAL)

      // 只写到系统临时目录的副本，生产文件不动
      fs.writeFileSync(tmpIndex, mutated, 'utf8')
      const res = evaluateCollect(fs.readFileSync(tmpIndex, 'utf8'))
      check(
        `${mu.label}：变异后至少一条断言变红`,
        res.failures.length >= 1,
        `失败数 ${res.failures.length} —— 变异没被任何断言抓到`,
      )
      check(
        `${mu.label}：红的是预期断言（${mu.expect}）`,
        res.failures.some((f) => f.includes(mu.expect)),
        `实际红：${res.failures.slice(0, 2).join(' | ')}`,
      )
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  check('临时变异目录已清理干净', !fs.existsSync(tmpDir))
  const afterHash = crypto.createHash('sha256').update(fs.readFileSync(INDEX_PATH, 'utf8')).digest('hex')
  check('生产文件 index.js 未被验证过程改动（SHA256 一致）', afterHash === ORIGINAL_HASH)
  const mutbaks = findMutbak(REPO)
  check('没有 .mutbak 残留', mutbaks.length === 0, mutbaks.join(', '))
}

// ============================================================
console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
