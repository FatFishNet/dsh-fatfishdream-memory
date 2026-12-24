/**
 * 自检：增强功能页两组开关状态行的真实渲染表达式行为矩阵（含故障注入自证）
 *
 * 2026-12-24 P3（只读 client.js 源码文本，不启动 DSH、不引 DOM 库）：
 * 从 client.js 的 `renderEnhance()` 里分别定位 `key: 'state'`（第一组 batchToolCalls）与
 * `key: 'wait-state'`（第二组 disableWaitAgent）的 `enhanceData === null` 三元式，切到叶分支
 * 字符串字面量结束（尾部必须紧跟逗号），再用 `new Function(...names, 'return (' + expr + ')')`
 * 在给定输入下求值。断言对象就是用户真实看到的这段状态行表达式，不另抄一份逻辑。
 *
 * 矩阵同时喂生产 `enhancementPayload` 形状的 `enhanceData`（含 batchToolCalls /
 * disableWaitAgent 的 enabled/effective/restartRequired/agentsRestricted/agentsScopeReady 等字段），
 * 第一组重点覆盖：加载中 / 配置损坏（运行中仍开启与否）/ enabled=false 时 sectionError 不得抢占
 * restartRequired 或关闭分支 / enabled && sectionError 优先于 restartRequired / restartRequired
 * 开启关闭两向 / tokens 动态插值 / 关闭文案逐字一致。
 * 第二组覆盖：加载中 / 配置损坏优先 / 挂载失败优先于 restartRequired / 默认关闭 / 部分挂载失败后
 * 关闭时仍有 N 个 agent 保持限制 / 未确认生效 / 开启 / 重启提示两向。
 *
 * 自证：提取器反例（不存在 key、改坏 leafText、叶分支后不是逗号）必须抛错而不是悄悄返回空串；
 * 4 组故障注入只在内存字符串上变异表达式（不碰仓库文件、不写盘），要求同一判定函数
 * `statusMatrixFailures()` 按预期把对应断言打红 —— 矩阵坏了会红，不是恒绿。
 *
 * 用法：node _dbpreview/selfcheck-enhance-tab-status.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const CLIENT = fs.readFileSync(path.join(REPO, 'dsh-fatfishdream-memory', 'client.js'), 'utf8')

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

// renderEnhance() 中两组状态行三元式实际读取的变量（以 2026-12-24 的 client.js 为准）。
// 注意：locals 由 `renderEnhance()` 里 `info` / `waitInfo` 的字段派生，这里按生产 payload 形状还原。
const BATCH_NAMES = ['enhanceData', 'corrupt', 'enabled', 'effective', 'sectionError', 'restartRequired', 'tokens']
const WAIT_NAMES = [
  'enhanceData',
  'corrupt',
  'waitInfo',
  'waitEnabled',
  'waitEffective',
  'waitRestartRequired',
  'waitError',
  'agentsRestricted',
]
const ALL_NAMES = [...new Set([...BATCH_NAMES, ...WAIT_NAMES])]

const BATCH_KEY = 'state'
const BATCH_LEAF = "'已关闭（零注入）'"
const WAIT_KEY = 'wait-state'
const WAIT_LEAF = "'已关闭（模型仍可使用 wait_agent）'"

/**
 * 从 client.js 切出完整的三元表达式。
 * 切失败必须抛错（调用方会 exit(1)）—— 绝不能返回空串让后续矩阵空转。
 */
function extractStatusExpr(clientSrc, keyLiteral, leafText) {
  const keyMarker = `key: '${keyLiteral}'`
  const keyHits = clientSrc.split(keyMarker).length - 1
  if (keyHits !== 1) throw new Error(`${keyMarker} 应恰好出现 1 次，实际 ${keyHits} 次`)
  const keyAt = clientSrc.indexOf(keyMarker)
  const startMarker = 'enhanceData === null'
  const startAt = clientSrc.indexOf(startMarker, keyAt)
  if (startAt < 0) throw new Error(`${keyMarker} 之后找不到起点 ${startMarker}`)
  const leafAt = clientSrc.indexOf(leafText, startAt)
  if (leafAt <= startAt) throw new Error(`${keyMarker} 起点之后找不到叶分支 ${leafText}`)
  const end = leafAt + leafText.length
  const expr = clientSrc.slice(startAt, end)
  if (expr.length <= 80) throw new Error(`切出的表达式过短（${expr.length} 字符）`)
  // 尾边界：叶分支字符串之后下一个非空白字符必须是分隔逗号，证明切到的是完整语法单元。
  const tail = clientSrc.slice(end).match(/^\s*(.)/s)
  if (!tail || tail[1] !== ',') throw new Error(`叶分支后下一个非空白字符不是逗号：${JSON.stringify(tail ? tail[1] : null)}`)
  // 编译即解析：表达式若被截断/括号不配对，这里就会抛错，不靠肉眼。
  try {
    new Function(...ALL_NAMES, `return (${expr})`)
  } catch (error) {
    throw new Error(`表达式无法编译：${error?.message ?? error}`)
  }
  return expr
}

let batchExpr
let waitExpr
try {
  batchExpr = extractStatusExpr(CLIENT, BATCH_KEY, BATCH_LEAF)
  waitExpr = extractStatusExpr(CLIENT, WAIT_KEY, WAIT_LEAF)
} catch (error) {
  console.log(`❌ 从 client.js 提取状态行表达式失败：${error?.message ?? error}`)
  process.exit(1)
}

// 生产 enhancementPayload 形状：batchToolCalls / disableWaitAgent 字段一个不少，agentsScopeReady 为布尔。
function makeEnhanceData({ batch = {}, wait = {}, corrupt = false, sectionError = null } = {}) {
  return {
    ok: true,
    batchToolCalls: {
      enabled: false,
      effective: false,
      restartRequired: false,
      bytes: 918,
      textTokensEst: 137,
      ...batch,
    },
    disableWaitAgent: {
      enabled: false,
      effective: false,
      restartRequired: false,
      error: null,
      agentsRestricted: 0,
      agentsScopeReady: false,
      ...wait,
    },
    corrupt,
    sectionError,
  }
}

// 与 renderEnhance() 的 const 声明同口径，把 payload 投影成表达式变量。
function batchEnv(enhanceData) {
  const info = enhanceData?.batchToolCalls
  return {
    enhanceData,
    corrupt: enhanceData?.corrupt === true,
    enabled: info?.enabled === true,
    effective: info?.effective === true,
    sectionError: enhanceData?.sectionError,
    restartRequired: info?.restartRequired === true,
    tokens: Number(info?.textTokensEst) || 0,
  }
}
function waitEnv(enhanceData) {
  const waitInfo = enhanceData?.disableWaitAgent
  return {
    enhanceData,
    corrupt: enhanceData?.corrupt === true,
    waitInfo,
    waitEnabled: waitInfo?.enabled === true,
    waitEffective: waitInfo?.effective === true,
    waitRestartRequired: waitInfo?.restartRequired === true,
    waitError: waitInfo?.error,
    agentsRestricted: waitInfo?.agentsRestricted ?? 0,
  }
}

const compiled = new Map()
function evalStatus(expr, names, env) {
  const cacheKey = `${names.join(',')}\u0000${expr}`
  let fn = compiled.get(cacheKey)
  if (!fn) {
    fn = new Function(...names, `return (${expr})`)
    compiled.set(cacheKey, fn)
  }
  return fn(...names.map((name) => env[name]))
}

const BATCH_CORRUPT_OFF = '配置文件损坏，已按关闭处理。重新勾选会写入一份干净配置。'
const BATCH_CORRUPT_RUNNING = '配置文件损坏，已按关闭处理；当前运行中仍开启，重启后按关闭处理。重新勾选会写入一份干净配置。'
const WAIT_CORRUPT = '配置文件损坏，已按关闭处理；重新勾选会写入一份干净配置。'
const WAIT_NOT_READY = '尚未确认生效（宿主 agents 服务尚未就绪；以健康自检 enhancement:disableWaitAgent 为准）'

const MATRIX = []
function batchCase(id, desc, data, expect) {
  MATRIX.push({ id, group: 'batch', label: desc, data, expect })
}
function waitCase(id, desc, data, expect) {
  MATRIX.push({ id, group: 'wait', label: desc, data, expect })
}

// ---- 第一组：batchToolCalls 状态行 ----
batchCase('B1', 'enhanceData === null → 加载中…', null,
  (s) => s === '加载中…')
batchCase('B2', 'corrupt=true 且 effective=false → 配置损坏且不谎称运行中仍开启',
  makeEnhanceData({ corrupt: true, batch: { enabled: false, effective: false, restartRequired: false } }),
  (s) => s === BATCH_CORRUPT_OFF && !s.includes('当前运行中仍开启'))
batchCase('B3', 'corrupt=true 且 effective=true → 配置损坏且说明当前运行中仍开启',
  makeEnhanceData({ corrupt: true, batch: { enabled: false, effective: true, restartRequired: true } }),
  (s) => s === BATCH_CORRUPT_RUNNING && s.includes('当前运行中仍开启，重启后按关闭处理'))
batchCase('B4', 'enabled=false、sectionError 非空、restartRequired=true → 走重启提示、不显示提示段错误',
  makeEnhanceData({ sectionError: 'boom-register', batch: { enabled: false, effective: false, restartRequired: true } }),
  (s) => s === '已保存为「关闭」，重启 DSH 后生效（当前运行中：关闭）。' && !s.includes('提示段未能注册'))
batchCase('B5', 'enabled=true 且 sectionError 非空 → 提示段错误，且优先于 restartRequired=true',
  makeEnhanceData({ sectionError: 'boom-register', batch: { enabled: true, effective: false, restartRequired: true } }),
  (s) => s === '提示段未能注册：boom-register（重启也不会生效）')
batchCase('B6', 'enabled=true、restartRequired=true → 已保存为开启，重启后生效（当前运行中：关闭）',
  makeEnhanceData({ batch: { enabled: true, effective: false, restartRequired: true } }),
  (s) => s === '已保存为「开启」，重启 DSH 后生效（当前运行中：关闭）。')
batchCase('B7', 'enabled=true、restartRequired=false → 已开启（注入约 137 token/步），tokens 真的被用上',
  makeEnhanceData({ batch: { enabled: true, effective: true, restartRequired: false, textTokensEst: 137 } }),
  (s) => s === '已开启（注入约 137 token/步）')
batchCase('B8', 'enabled=false、restartRequired=false、corrupt=false → 精确「已关闭（零注入）」',
  makeEnhanceData({ batch: { enabled: false, effective: false, restartRequired: false } }),
  (s) => s === '已关闭（零注入）')
batchCase('B9', 'enabled=false、effective=true、restartRequired=true → 已保存为关闭（当前运行中：开启）',
  makeEnhanceData({ batch: { enabled: false, effective: true, restartRequired: true } }),
  (s) => s === '已保存为「关闭」，重启 DSH 后生效（当前运行中：开启）。')
batchCase('B10', 'corrupt=true 且 sectionError 非空、enabled=false → corrupt 优先，不显示提示段错误',
  makeEnhanceData({ corrupt: true, sectionError: 'boom-register', batch: { enabled: false, effective: false, restartRequired: true } }),
  (s) => s === BATCH_CORRUPT_OFF && !s.includes('提示段未能注册'))

// ---- 第二组：disableWaitAgent 状态行 ----
waitCase('W1', 'enhanceData === null → 加载中…', null,
  (s) => s === '加载中…')
waitCase('W2', 'corrupt=true → 配置损坏',
  makeEnhanceData({ corrupt: true }),
  (s) => s === WAIT_CORRUPT)
waitCase('W3', 'waitEnabled=true 且 waitError 非空 → 挂载限制失败，且优先于 waitRestartRequired=true',
  makeEnhanceData({ wait: { enabled: true, effective: false, restartRequired: true, error: 'boom-mount' } }),
  (s) => s === '挂载限制失败：boom-mount')
waitCase('W4', '默认关闭（enabled/effective/restartRequired=false、agentsScopeReady=false）→ 精确「已关闭（模型仍可使用 wait_agent）」',
  makeEnhanceData({ wait: { enabled: false, effective: false, restartRequired: false, error: null, agentsRestricted: 0, agentsScopeReady: false } }),
  (s) => s === '已关闭（模型仍可使用 wait_agent）')
waitCase('W5', '部分挂载失败后关闭（restartRequired=true、error 非空、agentsRestricted=3）→ 仍有 3 个 agent 保持限制至重启',
  makeEnhanceData({ wait: { enabled: false, effective: false, restartRequired: true, error: 'err-partial', agentsRestricted: 3, agentsScopeReady: true } }),
  (s) => s === '已保存为「关闭」，重启 DSH 后生效（当前仍有 3 个 agent 保持限制至重启，并非已关闭）。' &&
    !s.includes('当前运行中：关闭'))
waitCase('W6', 'waitEnabled=true、waitRestartRequired=false、waitEffective=false（agents 未就绪）→ 尚未确认生效',
  makeEnhanceData({ wait: { enabled: true, effective: false, restartRequired: false, error: null, agentsRestricted: 0, agentsScopeReady: false } }),
  (s) => s === WAIT_NOT_READY)
waitCase('W7', 'waitEnabled=true、waitEffective=true、agentsRestricted=4 → 精确「已开启（当前 4 个 agent 已隐藏 wait_agent）」',
  makeEnhanceData({ wait: { enabled: true, effective: true, restartRequired: false, error: null, agentsRestricted: 4, agentsScopeReady: true } }),
  (s) => s === '已开启（当前 4 个 agent 已隐藏 wait_agent）')
waitCase('W8', 'waitEnabled=true、waitRestartRequired=true → 已保存为开启（当前运行中：关闭）',
  makeEnhanceData({ wait: { enabled: true, effective: false, restartRequired: true, error: null, agentsRestricted: 0, agentsScopeReady: false } }),
  (s) => s === '已保存为「开启」，重启 DSH 后生效（当前运行中：关闭）。')
waitCase('W9', 'waitEnabled=false、waitRestartRequired=true、waitEffective=true、无残留 mask → 已保存为关闭（当前运行中：开启）',
  makeEnhanceData({ wait: { enabled: false, effective: true, restartRequired: true, error: null, agentsRestricted: 0, agentsScopeReady: true } }),
  (s) => s === '已保存为「关闭」，重启 DSH 后生效（当前运行中：开启）。')
waitCase('W10', 'corrupt=true 且 waitError 非空、waitEnabled=false → corrupt 优先，不显示挂载限制失败',
  makeEnhanceData({ corrupt: true, wait: { enabled: false, effective: false, restartRequired: true, error: 'err-partial', agentsRestricted: 2, agentsScopeReady: true } }),
  (s) => s === WAIT_CORRUPT && !s.includes('挂载限制失败'))

/**
 * 真实断言与故障注入自证共用这同一个判定函数。
 * 返回失败项数组；任何一条求值抛错也计为失败，不静默跳过。
 */
function statusMatrixFailures(batchExpression, waitExpression) {
  const failures = []
  for (const item of MATRIX) {
    let actual
    try {
      actual = item.group === 'batch'
        ? evalStatus(batchExpression, BATCH_NAMES, batchEnv(item.data))
        : evalStatus(waitExpression, WAIT_NAMES, waitEnv(item.data))
    } catch (error) {
      failures.push({ id: item.id, label: item.label, detail: `求值抛错：${error?.message ?? error}` })
      continue
    }
    let ok = false
    try {
      ok = item.expect(actual) === true
    } catch (error) {
      failures.push({ id: item.id, label: item.label, detail: `期望函数抛错：${error?.message ?? error}` })
      continue
    }
    if (!ok) failures.push({ id: item.id, label: item.label, detail: `实际=${JSON.stringify(actual)}` })
  }
  return failures
}

// ============================================================ ① 提取结果与变量集合
console.log('\n=== ① 提取 client.js 状态行表达式 ===\n')

check('已从 client.js 提取第一组 batchToolCalls 状态行完整三元式（>80 字符、尾随逗号、可编译）',
  batchExpr.length > 80 && batchExpr.startsWith('enhanceData === null') && batchExpr.endsWith(BATCH_LEAF),
  `长度 ${batchExpr.length}`)
check('已从 client.js 提取第二组 disableWaitAgent 状态行完整三元式（>80 字符、尾随逗号、可编译）',
  waitExpr.length > 80 && waitExpr.startsWith('enhanceData === null') && waitExpr.endsWith(WAIT_LEAF),
  `长度 ${waitExpr.length}`)

{
  const renderAt = CLIENT.indexOf('function renderEnhance()')
  const renderEnd = CLIENT.indexOf('function renderCleanup()', renderAt)
  const renderSrc = renderAt >= 0 && renderEnd > renderAt ? CLIENT.slice(renderAt, renderEnd) : ''
  const localNames = [...new Set([...BATCH_NAMES, ...WAIT_NAMES])].filter((n) => n !== 'enhanceData')
  const missing = localNames.filter((n) => !new RegExp(`(?:const|let)\\s+${n}\\b`).test(renderSrc))
  check('表达式引用的局部变量都在 renderEnhance() 中声明（变量名集合与源码一致）',
    renderSrc.length > 0 && missing.length === 0, missing.join(','))
}

// ============================================================ ② 行为矩阵
console.log('\n=== ② 行为矩阵：真实三元式 × 生产 payload 形状输入 ===\n')

const cleanFailures = statusMatrixFailures(batchExpr, waitExpr)
for (const item of MATRIX) {
  const hit = cleanFailures.find((f) => f.id === item.id)
  check(`${item.id}：${item.label}`, !hit, hit?.detail ?? '')
}
console.log(`（矩阵 ${MATRIX.length} 条场景，干净源码失败 ${cleanFailures.length} 条）`)

// ============================================================ ③ 提取器反向自证
console.log('\n=== ③ 提取器反向自证：坏输入必须抛错，不能悄悄空转 ===\n')

{
  let error = null
  try {
    extractStatusExpr(CLIENT, 'no-such-key-20261224', BATCH_LEAF)
  } catch (e) {
    error = e
  }
  check('提取器自证：不存在的 keyLiteral 必须抛错（不会返回空串）', error instanceof Error, String(error))
}
{
  let error = null
  try {
    extractStatusExpr(CLIENT, BATCH_KEY, "'叶文案被改坏'")
  } catch (e) {
    error = e
  }
  check('提取器自证：改掉 leafText 必须抛错', error instanceof Error, String(error))
}
{
  const leafWithComma = `${BATCH_LEAF},`
  const leafCount = CLIENT.split(leafWithComma).length - 1
  const broken = leafCount === 1 ? CLIENT.replace(leafWithComma, `${BATCH_LEAF})`) : CLIENT
  let error = null
  try {
    extractStatusExpr(broken, BATCH_KEY, BATCH_LEAF)
  } catch (e) {
    error = e
  }
  check('提取器自证：叶分支后不是逗号（切片尾部被破坏）必须抛错（尾字符边界断言生效）',
    leafCount === 1 && error instanceof Error, `leafCount=${leafCount} error=${error}`)
}

// ============================================================ ④ 故障注入自证
console.log('\n=== ④ 故障注入自证：只在内存表达式上变异，同一判定函数必须变红 ===\n')

{
  // FI-UI-1：第一组 `enabled && sectionError` 退化成裸 `sectionError`
  const anchor = 'enabled && sectionError'
  const hits = batchExpr.split(anchor).length - 1
  check('FI-UI-1 锚点在提取出的第一组表达式里唯一', hits === 1, `实际 ${hits} 处`)
  const mutated = hits === 1 ? batchExpr.replace(anchor, 'sectionError') : batchExpr
  check('FI-UI-1 内存变异确实改变了表达式', mutated !== batchExpr)
  const failures = statusMatrixFailures(mutated, waitExpr)
  console.log(`  FI-UI-1 变红项：${failures.map((f) => f.id).join(', ') || '(无)'}`)
  const hit = failures.find((f) => f.id === 'B4')
  check('FI-UI-1 第一组裸错误（enabled=false 仍显示提示段错误）被矩阵抓到：B4 变红',
    Boolean(hit), hit?.detail ?? `仅红=${failures.map((f) => f.id).join(',') || '(无)'}`)
}
{
  // FI-UI-2：第二组 `waitEnabled && waitError` 退化成裸 `waitError`
  const anchor = 'waitEnabled && waitError'
  const hits = waitExpr.split(anchor).length - 1
  check('FI-UI-2 锚点在提取出的第二组表达式里唯一', hits === 1, `实际 ${hits} 处`)
  const mutated = hits === 1 ? waitExpr.replace(anchor, 'waitError') : waitExpr
  check('FI-UI-2 内存变异确实改变了表达式', mutated !== waitExpr)
  const failures = statusMatrixFailures(batchExpr, mutated)
  console.log(`  FI-UI-2 变红项：${failures.map((f) => f.id).join(', ') || '(无)'}`)
  const hit = failures.find((f) => f.id === 'W5')
  check('FI-UI-2 第二组裸错误（关闭后仍谎报挂载失败）被矩阵抓到：W5 变红',
    Boolean(hit), hit?.detail ?? `仅红=${failures.map((f) => f.id).join(',') || '(无)'}`)
}
{
  // FI-UI-3：第一组状态行恒返回「已关闭（零注入）」常量
  const constant = "'已关闭（零注入）'"
  check('FI-UI-3 常量变异确实替换了整个第一组表达式', constant !== batchExpr)
  const failures = statusMatrixFailures(constant, waitExpr)
  console.log(`  FI-UI-3 变红项：${failures.map((f) => f.id).join(', ') || '(无)'}`)
  const ids = new Set(failures.map((f) => f.id))
  const directions = ['B1', 'B2', 'B4', 'B5', 'B7'].filter((id) => ids.has(id))
  check('FI-UI-3 恒返回关闭文案 → 多条不同方向断言同时变红（加载/损坏/重启/错误/开启）',
    directions.length === 5 && failures.length >= 8,
    `命中=${directions.join(',')} 失败数=${failures.length} ids=${[...ids].join(',')}`)
}
{
  // FI-UI-4：第一组 tokens 写死为 99999（动态值没被用上）
  const anchor = '${tokens}'
  const hits = batchExpr.split(anchor).length - 1
  check('FI-UI-4 锚点 ${tokens} 在第一组表达式里唯一', hits === 1, `实际 ${hits} 处`)
  const mutated = hits === 1 ? batchExpr.replace(anchor, '${99999}') : batchExpr
  check('FI-UI-4 内存变异确实改变了表达式', mutated !== batchExpr)
  const failures = statusMatrixFailures(mutated, waitExpr)
  console.log(`  FI-UI-4 变红项：${failures.map((f) => f.id).join(', ') || '(无)'}`)
  const hit = failures.find((f) => f.id === 'B7')
  check('FI-UI-4 tokens 写死为 99999 →「注入约 137 token/步」断言变红：B7 变红',
    Boolean(hit), hit?.detail ?? `仅红=${failures.map((f) => f.id).join(',') || '(无)'}`)
}

console.log('\n──────────────────────────────────────────────────────────────────────')
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
  process.exit(0)
} else {
  console.log(`❌ 失败：${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log(`  - ${b}`)
  process.exit(1)
}
