#!/usr/bin/env node
/**
 * 增强功能（第 9 页签 + 工具并发调用提示段 + 隐藏 wait_agent）回归（2026-12-18 新增）。
 * 2026-12-24 扩第二个开关 disableWaitAgent（隐藏 wait_agent）；同日补冲突审计回归：
 * A1 失败 sticky / A2 restartRequired 统一按装载值 / A3 清理改 agent.ctx.effect + 健康自检
 * 11→13 / B5 迁移前等待在途写 + 窗口内 409 / B6 读盘错误不覆盖用户配置 / 客户端状态行分层。
 *
 * ## 守的是什么
 *
 * - 纯逻辑模块 `enhancements.mjs`：两个开关（`batchToolCalls` / `disableWaitAgent`）
 *   默认关闭、非布尔回落、未知键保留、文件缺失 / 坏 JSON 回落关闭且不改写用户文件、
 *   文案逐字节稳定；
 * - `index.js`：只在**装载时**读一次配置，且只在 `batchToolCallsAtMount` 为真时
 *   注册 `systemPrompt.section`（关闭时零注入）；读用户 JSON 必须走 `parseJson`；
 *   GET/POST 路由存在，写盘走 `atomicWrite` + 串行队列；迁移根目录会搬 `enhancements.json`；
 * - **第二个开关 `disableWaitAgent`**：装载时只在 `disableWaitAgentAtMount` 为真时
 *   给在线 agent `ctx.inject(['agents'])` 补挂、调
 *   `tools.restrict({ deny: ['wait_agent'] })` 隐藏工具（不注册任何工具）；
 *   `agent/created` 同步挂；**清理改用 agent 自己的 `agent.ctx.effect`**
 *   （不再监听 `agent/disposed`）；GET 返回 `disableWaitAgent` 块（含 `agentsRestricted`）；
 *   POST 校验 `disableWaitAgent` 并保留 `enabled` 旧别名；
 * - **A1**：`restrictWaitAgent` 成功路径不重置 `disableWaitAgentEffective` /
 *   `disableWaitAgentError`，失败是进程级 sticky；**A2**：`restartRequired` 比较保存值
 *   与装载值（`*AtMount`），不比较 `effective`；**A3**：health 13 项，新增
 *   `enhancement:batchToolCalls` / `enhancement:disableWaitAgent`，事件检查结合
 *   `registrationErrors`，`healthState.registrationErrors` 暴露在 `/state`；
 * - **B5**：模块级 `awaitEnhancementWrites`，`migrateRoot` 复制根级文件前等待写队列，
 *   写队列任务内 `migratingWindow` 检查抛 `ENHANCEMENT_MIGRATING`，POST catch 映射 409；
 * - **B6**：写队列遇到读盘错误（非损坏）直接抛错，不拿默认配置覆盖用户文件；
 * - `client.js`：第 9 个页签 `enhance`、API 常量、重启后生效的提示、
 *   第二组「禁止等待子代理（wait_agent）」与复选框「不向模型提供 wait_agent」；
 *   状态行分层：第一组 `enabled && sectionError`，第二组 `corrupt` 优先 + `waitEnabled && waitError`；
 * - `package.json`：`enhancements.mjs` 在 `files` 白名单（硬约束 19）。
 *
 * ## 故障注入（自带，不碰仓库源码）
 *
 * ① 把 `if (batchToolCallsAtMount) {` 改成 `if (true) {` → 「关闭时不注册 section」
 *    的断言必须变红；② 从 `files` 去掉 `enhancements.mjs` → 打包断言必须变红；
 * ③ 把 `if (disableWaitAgentAtMount) {` 改成 `if (true) {` → 新闸门断言必须变红；
 * ④ 把 `deny: ['wait_agent']` 改成 `deny: ['wait_agentX']` → deny 断言必须变红；
 * ⑤ 把 client.js 的 `enhanceData?.sectionError` 退回 `info?.sectionError` →
 *    sectionError 层级断言必须变红；
 * ⑥ 成功路径重新加回 `disableWaitAgentError = null` → A1 sticky 断言必须变红；
 * ⑦ 把 B6 闸门 `current.error && current.corrupt !== true` 改成恒假 → B6 断言必须变红；
 * ⑧ 删掉 `migrateRoot` 里的 `await awaitEnhancementWrites()` → B5 断言必须变红；
 * ⑨ payload 的 batch `restartRequired` 改回比较 `batchToolCallsEffective` → A2 断言必须变红；
 * ⑩ health 的 `enhancement:batchToolCalls` 改成恒 ok → A3 健康断言必须变红；
 * ⑪ payload 的 disableWaitAgent `restartRequired` 退回比较 `disableWaitAgentEffective`
 *    → A2 断言必须变红（2026-12-24 补）。锚点唯一性另计 1 条断言。
 *
 * 共 108 条断言（含 12 个故障注入；2027-01-01 加 PTC 过滤与当前 preset 投影读取）。
 *
 * 用法：node _dbpreview/selfcheck-enhancements.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_ENHANCEMENTS,
  BATCH_TOOL_CALLS_TEXT,
  buildBatchSectionText,
  buildBatchSectionTextForPreset,
  shouldInjectBatchToolCalls,
  resolveAgentPreset,
  PTC_PRESET_ID,
  normalizeEnhancements,
  isBatchToolCallsEnabled,
  isDisableWaitAgentEnabled,
  readEnhancementsState,
  estimateTextTokens,
} from '../dsh-fatfishdream-memory/enhancements.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INDEX = fs.readFileSync(path.join(REPO, 'dsh-fatfishdream-memory', 'index.js'), 'utf8')
const CLIENT = fs.readFileSync(path.join(REPO, 'dsh-fatfishdream-memory', 'client.js'), 'utf8')
const MODULE_SRC = fs.readFileSync(path.join(REPO, 'dsh-fatfishdream-memory', 'enhancements.mjs'), 'utf8')
const PKG = JSON.parse(fs.readFileSync(path.join(REPO, 'dsh-fatfishdream-memory', 'package.json'), 'utf8'))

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

/** 与 index.js 的 parseJson 同口径：只处理 U+FEFF BOM（源码级检查另守接线）。 */
function parseJsonLikeIndex(text) {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
}

/** 去掉 JS 注释（保留字符串），用于「代码行」断言，避免注释里的旧词造成假绿/假红。 */
function stripJsComments(src) {
  let out = ''
  let state = 'code'
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line'
        i += 2
        continue
      }
      if (ch === '/' && next === '*') {
        state = 'block'
        i += 2
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        state = ch === "'" ? 'single' : ch === '"' ? 'double' : 'template'
        out += ch
        i++
        continue
      }
      out += ch
      i++
      continue
    }
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code'
        out += ch
      }
      i++
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        i += 2
        continue
      }
      if (ch === '\n') out += ch
      i++
      continue
    }
    if (ch === '\\') {
      out += ch + (next ?? '')
      i += 2
      continue
    }
    out += ch
    if (
      (state === 'single' && ch === "'") ||
      (state === 'double' && ch === '"') ||
      (state === 'template' && ch === '`')
    ) {
      state = 'code'
    }
    i++
  }
  return out
}

// ============================================================ ① 纯逻辑
console.log('\n=== ① 纯逻辑：归一化 / 文案 / 读文本语义 ===\n')

check('默认配置：version=1、batchToolCalls=false、disableWaitAgent=false',
  DEFAULT_ENHANCEMENTS.version === 1 && DEFAULT_ENHANCEMENTS.batchToolCalls === false &&
    DEFAULT_ENHANCEMENTS.disableWaitAgent === false)
check('默认配置被冻结（防止运行中被改写）', Object.isFrozen(DEFAULT_ENHANCEMENTS))

const normMissing = normalizeEnhancements(undefined)
check('normalize(undefined) → 默认关闭',
  normMissing.batchToolCalls === false && normMissing.version === 1)
const normArray = normalizeEnhancements([])
check('normalize(数组) → 默认关闭', normArray.batchToolCalls === false)
const normNonBool = normalizeEnhancements({ batchToolCalls: 'true' })
check('非布尔值 "true" 回落 false', normNonBool.batchToolCalls === false)
const normTruthy = normalizeEnhancements({ batchToolCalls: 1 })
check('非布尔值 1 回落 false', normTruthy.batchToolCalls === false)
const normWaitNonBool = normalizeEnhancements({ disableWaitAgent: 'true' })
check('disableWaitAgent 非布尔 "true" 回落 false', normWaitNonBool.disableWaitAgent === false)
const normWaitNum = normalizeEnhancements({ disableWaitAgent: 1 })
check('disableWaitAgent 非布尔 1 回落 false', normWaitNum.disableWaitAgent === false)
const normWaitTrue = normalizeEnhancements({ disableWaitAgent: true })
check('disableWaitAgent=true 保留 true', normWaitTrue.disableWaitAgent === true)
const normUnknown = normalizeEnhancements({
  version: 2,
  batchToolCalls: true,
  disableWaitAgent: true,
  future: { x: 1 },
})
check('未知键保留', normUnknown.future?.x === 1 && normUnknown.version === 2 &&
  normUnknown.disableWaitAgent === true)
check('version 非整数回落 1', normalizeEnhancements({ version: '2' }).version === 1)
check('isBatchToolCallsEnabled 只认布尔 true',
  isBatchToolCallsEnabled({ batchToolCalls: true }) === true &&
    isBatchToolCallsEnabled({ batchToolCalls: 'yes' }) === false)
check('isDisableWaitAgentEnabled 只认布尔 true',
  isDisableWaitAgentEnabled({ disableWaitAgent: true }) === true &&
    isDisableWaitAgentEnabled({ disableWaitAgent: 'yes' }) === false &&
    isDisableWaitAgentEnabled({}) === false)

check('文案 ≥ 100 字', BATCH_TOOL_CALLS_TEXT.length >= 100, `实际 ${BATCH_TOOL_CALLS_TEXT.length}`)
check(
  '文案含「; 或分开调用」与「后一条依赖前一条成功时才用 &&」，且不含旧「失败即停」',
  BATCH_TOOL_CALLS_TEXT.includes('; 或分开调用') &&
    BATCH_TOOL_CALLS_TEXT.includes('只有后一条依赖前一条成功时才用 &&') &&
    !BATCH_TOOL_CALLS_TEXT.includes('失败即停'),
)
check('文案不含旧的「都跑用 a; b」', !BATCH_TOOL_CALLS_TEXT.includes('a; b'))
check('文案逐字节稳定', buildBatchSectionText() === BATCH_TOOL_CALLS_TEXT &&
  buildBatchSectionText() === buildBatchSectionText())
check('PTC 预设不注入 batch 提示段', PTC_PRESET_ID === 'ptc' &&
  shouldInjectBatchToolCalls('ptc') === false &&
  buildBatchSectionTextForPreset('ptc') === '')
check('非 PTC 预设仍注入原文案（standard / undefined）',
  shouldInjectBatchToolCalls('standard') === true &&
    buildBatchSectionTextForPreset('standard') === BATCH_TOOL_CALLS_TEXT &&
    buildBatchSectionTextForPreset(undefined) === BATCH_TOOL_CALLS_TEXT)
check('resolveAgentPreset 优先取 agentPresets 投影（header=standard 但投影=ptc）',
  resolveAgentPreset({
    session: { header: { agentPreset: 'standard' } },
    ctx: { get: (name) => name === 'agentPresets'
      ? { presetForSession: () => 'ptc' }
      : undefined },
  }) === 'ptc')
check('resolveAgentPreset 服务不可用时退回 header',
  resolveAgentPreset({ session: { header: { agentPreset: 'standard' } } }) === 'standard' &&
    resolveAgentPreset(undefined) === undefined)
check('token 估算为正整数', Number.isInteger(estimateTextTokens(BATCH_TOOL_CALLS_TEXT)) &&
  estimateTextTokens(BATCH_TOOL_CALLS_TEXT) > 0)

// 临时目录：缺失 / 开 / 坏 JSON / BOM
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-enhancements-${process.pid}-`))
try {
  const file = path.join(TMP, 'enhancements.json')
  const read = () => {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  const missing = readEnhancementsState(read, parseJsonLikeIndex)
  check('文件缺失 → 默认关闭、missing=true', missing.missing === true &&
    missing.config.batchToolCalls === false && missing.config.disableWaitAgent === false)
  check('文件缺失时不创建文件', fs.existsSync(file) === false)

  fs.writeFileSync(file, '{"batchToolCalls":true}')
  const on = readEnhancementsState(read, parseJsonLikeIndex)
  check('{"batchToolCalls":true} → 开启', on.config.batchToolCalls === true)
  check('开启时文案 ≥ 100 字', buildBatchSectionText().length >= 100)

  fs.writeFileSync(file, '{"disableWaitAgent":true}')
  const waitOn = readEnhancementsState(read, parseJsonLikeIndex)
  check('{"disableWaitAgent":true} → 开启（且 batchToolCalls 仍为 false）',
    waitOn.config.disableWaitAgent === true && waitOn.config.batchToolCalls === false)

  fs.writeFileSync(file, '\uFEFF{"batchToolCalls":true}')
  const bom = readEnhancementsState(read, parseJsonLikeIndex)
  check('带 BOM 的 JSON 仍能读出（parseJson 语义）', bom.config.batchToolCalls === true)

  fs.writeFileSync(file, '{bad')
  const beforeBad = fs.readFileSync(file, 'utf8')
  const corrupt = readEnhancementsState(read, parseJsonLikeIndex)
  check('坏 JSON → 回落关闭、corrupt=true', corrupt.corrupt === true &&
    corrupt.config.batchToolCalls === false && corrupt.config.disableWaitAgent === false)
  check('坏 JSON 不被改写（不隔离不改名）', fs.readFileSync(file, 'utf8') === beforeBad)

  const readError = readEnhancementsState(() => { throw new Error('EACCES') }, parseJsonLikeIndex)
  check('读盘抛错 → 回落关闭并带 error', readError.config.batchToolCalls === false &&
    readError.config.disableWaitAgent === false && String(readError.error).includes('EACCES'))
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

// ============================================================ ② 源码级
console.log('\n=== ② 源码级：注册点 / 路由 / 打包 / GUI ===\n')

function sourceChecks(index, client, pkg, moduleSrc) {
  const results = []
  const add = (label, ok) => results.push({ label, ok })
  const sectionAt = index.indexOf('ctx.systemPrompt.section(')
  const sectionBefore = sectionAt >= 0
    ? index.slice(Math.max(0, sectionAt - 2000), sectionAt)
    : ''
  // 第二个开关：隐藏 wait_agent 的装载段（从代码常量到 L0 注入层之前）
  const waitMountStart = index.indexOf('const disableWaitAgentAtMount')
  const waitMountEnd = waitMountStart >= 0
    ? index.indexOf('// ---- L0 注入层', waitMountStart)
    : -1
  const waitMountSegment =
    waitMountStart >= 0 && waitMountEnd > waitMountStart
      ? index.slice(waitMountStart, waitMountEnd)
      : ''
  const enhImportAt = index.indexOf("from './enhancements.mjs'")
  const enhImportStart = enhImportAt >= 0 ? index.lastIndexOf('import ', enhImportAt) : -1
  const enhImportBlock =
    enhImportStart >= 0 && enhImportAt > enhImportStart
      ? index.slice(enhImportStart, enhImportAt)
      : ''
  const payloadAt = index.indexOf('const enhancementPayload = (state) => {')
  const payloadEnd = payloadAt >= 0 ? index.indexOf('const routes = [', payloadAt) : -1
  const payloadSegment =
    payloadAt >= 0 && payloadEnd > payloadAt ? index.slice(payloadAt, payloadEnd) : ''
  const enhanceRouteAt = index.indexOf("path: '/api/dsh-memory/enhancements'")
  const enhanceRouteEnd =
    enhanceRouteAt >= 0 ? index.indexOf('routes.push(...scopeDeleteRoutes)', enhanceRouteAt) : -1
  const enhanceRouteSegment =
    enhanceRouteAt >= 0 && enhanceRouteEnd > enhanceRouteAt
      ? index.slice(enhanceRouteAt, enhanceRouteEnd)
      : ''
  // 健康自检 / 写队列 / 迁移 / 保存日志：按代码块切片，避免注释里的词误命中。
  const healthAt = index.indexOf('const runHealthCheck = () => {')
  const healthEnd = healthAt >= 0 ? index.indexOf("diag('health-check-verdict'", healthAt) : -1
  const healthSegment =
    healthAt >= 0 && healthEnd > healthAt ? index.slice(healthAt, healthEnd) : ''
  const writeAt = index.indexOf('const writeEnhancementConfig = (patch) => {')
  const writeEnd = writeAt >= 0 ? index.indexOf('const enhancementPayload = (state) => {', writeAt) : -1
  const writeSegment = writeAt >= 0 && writeEnd > writeAt ? index.slice(writeAt, writeEnd) : ''
  const applyAt = index.indexOf('export function apply(')
  const migrateAt = index.indexOf('async function migrateRoot(')
  const migrateSegment = migrateAt >= 0 && applyAt > migrateAt ? index.slice(migrateAt, applyAt) : ''
  const savedDiagAt = index.indexOf("diag('enhancement-saved'")
  const savedDiagEnd = savedDiagAt >= 0 ? index.indexOf('})', savedDiagAt) : -1
  const savedDiagSegment =
    savedDiagAt >= 0 && savedDiagEnd > savedDiagAt ? index.slice(savedDiagAt, savedDiagEnd) : ''
  // restrictWaitAgent 的成功路径（set 之后到外层 catch 之前），去掉注释再断言。
  const waitSetAt = waitMountSegment.indexOf('waitAgentMasks.set(agent, off)')
  const waitSuccessEnd = waitSetAt >= 0 ? waitMountSegment.indexOf('} catch (error) {', waitSetAt) : -1
  const waitSuccessPath =
    waitSetAt >= 0 && waitSuccessEnd > waitSetAt
      ? stripJsComments(waitMountSegment.slice(waitSetAt, waitSuccessEnd))
      : ''

  add('index.js 从 ./enhancements.mjs 导入', /from ['"]\.\/enhancements\.mjs['"]/.test(index))
  add('section 名称 fatfish:batch-tool-calls', index.includes("name: 'fatfish:batch-tool-calls'"))
  add('section order=9500', /order:\s*9500/.test(index))
  add('section text 按当前生效 preset 过滤（PTC 返回空串）',
    /text:\s*\(assembleCtx\)\s*=>\s*buildBatchSectionTextForPreset\(resolveAgentPreset\(assembleCtx\?\.agent\)\)/.test(index) &&
      /agent\?\.ctx\?\.get\?\.\('agentPresets'\)\?\.presetForSession\?\.\(agent\.session\)/.test(moduleSrc))
  add('section 注册包在 ctx.effect 内', sectionBefore.includes('ctx.effect(() => {'))
  add('section 只在 batchToolCallsAtMount 为真时注册',
    sectionBefore.includes('if (batchToolCallsAtMount) {'))
  add('effective 只在 section 注册成功后置真',
    /let batchToolCallsEffective = false/.test(index) &&
      /batchToolCallsEffective = true/.test(index))
  add('配置读取走 readCached + parseJson',
    /readEnhancementsState\(\(\) => readCached\(enhancementsPath\(\)\), parseJson\)/.test(index))
  add('enhancements 路由存在', index.includes("path: '/api/dsh-memory/enhancements'"))
  add('配置写入走 atomicWrite + 串行队列',
    /enhancementWriteQueue[\s\S]*?atomicWrite\(enhancementsPath\(\)/.test(index))
  add('迁移根目录会搬 enhancements.json',
    /for \(const file of \[[^\]]*'enhancements\.json'[^\]]*\]\)/.test(index))
  add('package.json files 含 enhancements.mjs',
    Array.isArray(pkg.files) && pkg.files.includes('enhancements.mjs'))
  add('enhancements.mjs 无第三方 import', !/^\s*import\s/m.test(moduleSrc))
  add('client.js 第 9 页签', client.includes("tabBtn('enhance', '增强功能')"))
  add('client.js 有 API 常量',
    client.includes("API_ENHANCEMENTS = '/api/dsh-memory/enhancements'"))
  add('client.js 渲染增强功能且组标题为「工具并发调用」',
    client.includes('function renderEnhance()') &&
      client.includes("h('div', { key: 'title', style: S.title }, '工具并发调用')"))
  add('client.js 提示重启后生效', client.includes('重启 DSH 后生效'))
  add('client.js 说明 PTC 模式下不生效', client.includes('PTC 模式（agentPreset=ptc）下不生效'))
  add('client.js 提示段错误读顶层 sectionError（不读 batchToolCalls 里的）',
    /const sectionError = enhanceData\?\.sectionError/.test(client) &&
      !/info\?\.sectionError/.test(client))

  // ---- 第二个开关：隐藏 wait_agent（2026-12-24）----
  add('index.js 从 ./enhancements.mjs 导入 isDisableWaitAgentEnabled',
    enhImportBlock.includes('isDisableWaitAgentEnabled'))
  add('index.js 存在 disableWaitAgentAtMount 装载闸门',
    index.includes('if (disableWaitAgentAtMount) {'))
  add('index.js 通过 agent.ctx?.get?.(\'tools\') 读取 tools',
    /agent\.ctx\?\.get\?\.\('tools'\)/.test(waitMountSegment))
  add('index.js 精确调用 restrict({ deny: [\'wait_agent\'] })',
    /restrict\(\{\s*deny:\s*\['wait_agent'\]\s*\}\)/.test(waitMountSegment))
  add('index.js 装载时 ctx.inject([\'agents\']) 给在线 agent 补挂',
    waitMountSegment.includes("ctx.inject(['agents']"))
  add('index.js 用 agent.ctx.effect 清理 waitAgentMasks（不再监听 agent/disposed）',
    waitMountSegment.includes('agent.ctx.effect') &&
      waitMountSegment.includes('waitAgentMasks.delete(agent)') &&
      !waitMountSegment.includes("safeOn('agent/disposed'"))
  add('restrictWaitAgent 成功路径不重置 effective/error（失败 sticky）',
    waitSuccessPath.length > 0 &&
      !/disableWaitAgentEffective\s*=\s*true/.test(waitSuccessPath) &&
      !/disableWaitAgentError\s*=\s*null/.test(waitSuccessPath))
  add('wait_agent 装载段不注册任何工具',
    waitMountSegment.length > 0 &&
      !/tools\.register\(/.test(waitMountSegment) &&
      !/ctx\.tools\.register\(/.test(waitMountSegment))
  add('enhancementPayload 返回 disableWaitAgent 块',
    payloadSegment.includes('disableWaitAgent:'))
  add('enhancementPayload 含 agentsRestricted 计数',
    /agentsRestricted\s*:/.test(payloadSegment))
  add('POST 路由校验 disableWaitAgent 布尔值',
    enhanceRouteSegment.includes("has('disableWaitAgent')") &&
      enhanceRouteSegment.includes("typeof body.disableWaitAgent !== 'boolean'"))
  add('POST 路由保留 enabled 旧别名',
    enhanceRouteSegment.includes("has('enabled')") &&
      enhanceRouteSegment.includes('patch.batchToolCalls = body.enabled'))
  add('enhancements.mjs 导出 isDisableWaitAgentEnabled',
    /export\s+function\s+isDisableWaitAgentEnabled\b/.test(moduleSrc))
  add('client.js 含 disableWaitAgent 开关字段', client.includes('disableWaitAgent'))
  add('client.js 第二组标题「禁止等待子代理（wait_agent）」',
    client.includes('禁止等待子代理（wait_agent）'))
  add('client.js 复选框文案「不向模型提供 wait_agent」',
    client.includes('不向模型提供 wait_agent'))

  // ---- A2：restartRequired 统一按装载值比较（2026-12-24）----
  add('payload batch restartRequired 比较 batchToolCallsAtMount（不是 effective）',
    /restartRequired:\s*saved !== batchToolCallsAtMount/.test(payloadSegment) &&
      !/restartRequired:\s*saved !== batchToolCallsEffective/.test(payloadSegment))
  add('payload disableWaitAgent restartRequired 比较 disableWaitAgentAtMount',
    /restartRequired:\s*savedWaitAgent !== disableWaitAgentAtMount/.test(payloadSegment))
  add('diag(enhancement-saved) 的 restartRequired 也用 atMount',
    /restartRequired:\s*next\.batchToolCalls !== batchToolCallsAtMount/.test(savedDiagSegment) &&
      /disableWaitAgentRestartRequired:\s*savedWaitAgent !== disableWaitAgentAtMount/.test(savedDiagSegment))

  // ---- A3：健康自检 11 → 13 项（2026-12-24）----
  add('health 含 enhancement:batchToolCalls 项（atMount || effective）',
    /name:\s*'enhancement:batchToolCalls'/.test(healthSegment) &&
      /ok:\s*!batchToolCallsAtMount \|\| batchToolCallsEffective/.test(healthSegment))
  add('health 含 enhancement:disableWaitAgent 项（atMount || (effective && error===null)）',
    /name:\s*'enhancement:disableWaitAgent'/.test(healthSegment) &&
      /!disableWaitAgentAtMount \|\|[\s\S]{0,80}?disableWaitAgentEffective && disableWaitAgentError === null/.test(
        healthSegment,
      ))
  add('health 事件检查结合 registrationErrors（按 `${name}: ` 前缀匹配）',
    /registrationErrors\.find\(\(e\) => e\.startsWith\(`\$\{name\}: `\)\)/.test(healthSegment) &&
      /ok:\s*attached && regErr === undefined/.test(healthSegment))
  add('healthState 初始含 registrationErrors: []',
    /const healthState = \{[\s\S]*?registrationErrors:\s*\[\]/.test(index))
  add('health 把 registrationErrors 写入 healthState 并在 diag 暴露',
    /healthState\.registrationErrors = \[\.\.\.registrationErrors\]/.test(healthSegment) &&
      /registrationErrors: \[\.\.\.registrationErrors\]/.test(healthSegment))

  // ---- B5：迁移窗口 / 等待在途写（2026-12-24）----
  add('B5 模块级 awaitEnhancementWrites 在 apply 之前声明',
    /^let awaitEnhancementWrites = \(\) => Promise\.resolve\(\)$/m.test(index) &&
      index.indexOf('let awaitEnhancementWrites = () => Promise.resolve()') >= 0 &&
      index.indexOf('let awaitEnhancementWrites = () => Promise.resolve()') < applyAt)
  add('B5 migrateRoot 复制根级文件前 await awaitEnhancementWrites()',
    /await awaitEnhancementWrites\(\)[\s\S]*?for \(const file of \[[^\]]*'enhancements\.json'/.test(
      migrateSegment,
    ))
  add('B5 apply 装配 awaitEnhancementWrites = () => enhancementWriteQueue',
    /awaitEnhancementWrites = \(\) => enhancementWriteQueue/.test(index.slice(applyAt)))
  add('B5 写队列任务开头检查 migratingWindow 并抛 ENHANCEMENT_MIGRATING',
    /if \(migratingWindow === true\) \{[\s\S]{0,200}?error\.code = 'ENHANCEMENT_MIGRATING'/.test(
      writeSegment,
    ))
  add('B5 POST 入口在迁移窗口内直接 409',
    /if \(migratingWindow\) \{[\s\S]{0,200}?json\(res, 409/.test(enhanceRouteSegment))
  add('B5 POST catch 把 ENHANCEMENT_MIGRATING 映射为 409',
    /catch \(error\) \{[\s\S]{0,200}?error\?\.code === 'ENHANCEMENT_MIGRATING'[\s\S]{0,200}?json\(res, 409/.test(
      enhanceRouteSegment,
    ))

  // ---- B6：读盘错误不覆盖用户配置（2026-12-24）----
  add('B6 写队列在读盘错误（非损坏）时抛错不写盘',
    /if \(current\.error && current\.corrupt !== true\) \{[\s\S]{0,200}?throw new Error/.test(
      writeSegment,
    ))

  // ---- 客户端状态行分层（2026-12-24）----
  add('client.js 第一组状态行仅 enabled && sectionError 显示错误',
    /:\s*enabled && sectionError\b/.test(client))
  add('client.js 第二组状态行仅 waitEnabled && waitError 显示错误',
    /:\s*waitEnabled && waitError\b/.test(client))
  add('client.js 第二组 corrupt 分支优先于 waitError',
    /corrupt \? '配置文件损坏，已按关闭处理；重新勾选会写入一份干净配置。' : waitEnabled && waitError/.test(
      client,
    ))
  return results
}

const real = sourceChecks(INDEX, CLIENT, PKG, MODULE_SRC)
for (const r of real) check(r.label, r.ok)

// ============================================================ ③ 故障注入
console.log('\n=== ③ 故障注入：撤掉修复后断言必须变红 ===\n')

{
  // ⑫ 去掉 section text 的 preset 过滤，退回固定常量
  const mutated = INDEX.replace(
    /text:\s*\(assembleCtx\)\s*=>\s*\n?\s*buildBatchSectionTextForPreset\(\s*resolveAgentPreset\(\s*assembleCtx\?\.agent\s*\)\s*\),/,
    'text: BATCH_TOOL_CALLS_TEXT,',
  )
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'section text 按当前生效 preset 过滤（PTC 返回空串）')
  check('故障注入⑫：去掉 PTC 过滤 → preset 断言变红', target && target.ok === false)
  check('故障注入⑫：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}

{
  // ① 关闭时仍注册 section：把装载时闸门改成恒真
  const mutated = INDEX.replace('if (batchToolCallsAtMount) {', 'if (true) {')
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'section 只在 batchToolCallsAtMount 为真时注册')
  check('故障注入①：关闭时仍注册 section → 闸门断言变红', target && target.ok === false)
  check('故障注入①：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ② 从 files 去掉模块
  const mutatedPkg = { ...PKG, files: PKG.files.filter((f) => f !== 'enhancements.mjs') }
  const res = sourceChecks(INDEX, CLIENT, mutatedPkg, MODULE_SRC)
  const target = res.find((r) => r.label === 'package.json files 含 enhancements.mjs')
  check('故障注入②：从 files 去掉模块 → 打包断言变红', target && target.ok === false)
}
{
  // ③ 隐藏 wait_agent 的装载闸门被改成恒真
  const mutated = INDEX.replace('if (disableWaitAgentAtMount) {', 'if (true) {')
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'index.js 存在 disableWaitAgentAtMount 装载闸门')
  check('故障注入③：关闭时仍挂 wait_agent 限制 → 新闸门断言变红', target && target.ok === false)
  check('故障注入③：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ④ deny 目标写错
  const mutated = INDEX.replaceAll("deny: ['wait_agent']", "deny: ['wait_agentX']")
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === "index.js 精确调用 restrict({ deny: ['wait_agent'] })")
  check('故障注入④：deny 改成 wait_agentX → deny 断言变红', target && target.ok === false)
  check('故障注入④：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ⑤ sectionError 层级退回 info?.sectionError
  const mutatedClient = CLIENT.replace(
    'const sectionError = enhanceData?.sectionError',
    'const sectionError = info?.sectionError',
  )
  const res = sourceChecks(INDEX, mutatedClient, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'client.js 提示段错误读顶层 sectionError（不读 batchToolCalls 里的）')
  check('故障注入⑤：sectionError 退回 info 层级 → 层级断言变红', target && target.ok === false)
  check('故障注入⑤：改动确实生效（真实客户端与变异不同）', mutatedClient !== CLIENT)
}
{
  // ⑥ A1：成功路径重新加回 disableWaitAgentError = null
  const mutated = INDEX.replace(
    'waitAgentMasks.set(agent, off)',
    'waitAgentMasks.set(agent, off)\n      disableWaitAgentError = null',
  )
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'restrictWaitAgent 成功路径不重置 effective/error（失败 sticky）')
  check('故障注入⑥：成功路径加回 error=null → A1 sticky 断言变红', target && target.ok === false)
  check('故障注入⑥：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ⑦ B6：读盘错误闸门改恒假
  const mutated = INDEX.replace('if (current.error && current.corrupt !== true) {', 'if (false) {')
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'B6 写队列在读盘错误（非损坏）时抛错不写盘')
  check('故障注入⑦：B6 闸门改恒假 → B6 断言变红', target && target.ok === false)
  check('故障注入⑦：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ⑧ B5：删掉 migrateRoot 里的 await awaitEnhancementWrites()
  const mutated = INDEX.replace('    await awaitEnhancementWrites()\n', '')
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'B5 migrateRoot 复制根级文件前 await awaitEnhancementWrites()')
  check('故障注入⑧：删掉迁移前等待 → B5 断言变红', target && target.ok === false)
  check('故障注入⑧：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ⑨ A2：payload 的 batch restartRequired 退回比较 effective
  const mutated = INDEX.replace(
    'restartRequired: saved !== batchToolCallsAtMount,',
    'restartRequired: saved !== batchToolCallsEffective,',
  )
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'payload batch restartRequired 比较 batchToolCallsAtMount（不是 effective）')
  check('故障注入⑨：restartRequired 退回 effective → A2 断言变红', target && target.ok === false)
  check('故障注入⑨：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ⑩ A3：health 的 batch 项改成恒 ok
  const mutated = INDEX.replace('ok: !batchToolCallsAtMount || batchToolCallsEffective,', 'ok: true,')
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'health 含 enhancement:batchToolCalls 项（atMount || effective）')
  check('故障注入⑩：health 项恒 ok → A3 健康断言变红', target && target.ok === false)
  check('故障注入⑩：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
}
{
  // ⑪ A2：payload 的 disableWaitAgent restartRequired 退回比较 effective
  // 锚点带逗号/尾随边界：diag 里的 disableWaitAgentRestartRequired 是另一处字符串，不能误命中。
  const from = 'restartRequired: savedWaitAgent !== disableWaitAgentAtMount,'
  const to = 'restartRequired: savedWaitAgent !== disableWaitAgentEffective,'
  const hits = INDEX.split(from).length - 1
  check('故障注入⑪：锚点唯一（payload disableWaitAgent restartRequired 仅 1 处）',
    hits === 1, `实际 ${hits} 处`)
  const mutated = hits === 1 ? INDEX.replace(from, to) : INDEX
  const res = sourceChecks(mutated, CLIENT, PKG, MODULE_SRC)
  const target = res.find((r) => r.label === 'payload disableWaitAgent restartRequired 比较 disableWaitAgentAtMount')
  check('故障注入⑪：restartRequired 退回 effective → A2 断言变红', target && target.ok === false)
  check('故障注入⑪：改动确实生效（真实源码与变异不同）', mutated !== INDEX)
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
