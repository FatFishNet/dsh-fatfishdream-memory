#!/usr/bin/env node
/**
 * 增强功能（第 9 页签 + 工具并发调用提示段）回归（2026-12-18 新增）。
 *
 * ## 守的是什么
 *
 * - 纯逻辑模块 `enhancements.mjs`：默认关闭、非布尔回落、未知键保留、
 *   文件缺失 / 坏 JSON 回落关闭且不改写用户文件、文案逐字节稳定；
 * - `index.js`：只在**装载时**读一次配置，且只在 `batchToolCallsAtMount` 为真时
 *   注册 `systemPrompt.section`（关闭时零注入）；读用户 JSON 必须走 `parseJson`；
 *   GET/POST 路由存在，写盘走 `atomicWrite` + 串行队列；迁移根目录会搬 `enhancements.json`；
 * - `client.js`：第 9 个页签 `enhance`、API 常量、重启后生效的提示；
 * - `package.json`：`enhancements.mjs` 在 `files` 白名单（硬约束 19）。
 *
 * ## 故障注入（自带，不碰仓库源码）
 *
 * ① 把 `if (batchToolCallsAtMount) {` 改成 `if (true) {` → 「关闭时不注册 section」
 *    的断言必须变红；② 从 `files` 去掉 `enhancements.mjs` → 打包断言必须变红。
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
  normalizeEnhancements,
  isBatchToolCallsEnabled,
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

// ============================================================ ① 纯逻辑
console.log('\n=== ① 纯逻辑：归一化 / 文案 / 读文本语义 ===\n')

check('默认配置：version=1、batchToolCalls=false',
  DEFAULT_ENHANCEMENTS.version === 1 && DEFAULT_ENHANCEMENTS.batchToolCalls === false)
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
const normUnknown = normalizeEnhancements({ version: 2, batchToolCalls: true, future: { x: 1 } })
check('未知键保留', normUnknown.future?.x === 1 && normUnknown.version === 2)
check('version 非整数回落 1', normalizeEnhancements({ version: '2' }).version === 1)
check('isBatchToolCallsEnabled 只认布尔 true',
  isBatchToolCallsEnabled({ batchToolCalls: true }) === true &&
    isBatchToolCallsEnabled({ batchToolCalls: 'yes' }) === false)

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
    missing.config.batchToolCalls === false)
  check('文件缺失时不创建文件', fs.existsSync(file) === false)

  fs.writeFileSync(file, '{"batchToolCalls":true}')
  const on = readEnhancementsState(read, parseJsonLikeIndex)
  check('{"batchToolCalls":true} → 开启', on.config.batchToolCalls === true)
  check('开启时文案 ≥ 100 字', buildBatchSectionText().length >= 100)

  fs.writeFileSync(file, '\uFEFF{"batchToolCalls":true}')
  const bom = readEnhancementsState(read, parseJsonLikeIndex)
  check('带 BOM 的 JSON 仍能读出（parseJson 语义）', bom.config.batchToolCalls === true)

  fs.writeFileSync(file, '{bad')
  const beforeBad = fs.readFileSync(file, 'utf8')
  const corrupt = readEnhancementsState(read, parseJsonLikeIndex)
  check('坏 JSON → 回落关闭、corrupt=true', corrupt.corrupt === true &&
    corrupt.config.batchToolCalls === false)
  check('坏 JSON 不被改写（不隔离不改名）', fs.readFileSync(file, 'utf8') === beforeBad)

  const readError = readEnhancementsState(() => { throw new Error('EACCES') }, parseJsonLikeIndex)
  check('读盘抛错 → 回落关闭并带 error', readError.config.batchToolCalls === false &&
    String(readError.error).includes('EACCES'))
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

  add('index.js 从 ./enhancements.mjs 导入', /from ['"]\.\/enhancements\.mjs['"]/.test(index))
  add('section 名称 fatfish:batch-tool-calls', index.includes("name: 'fatfish:batch-tool-calls'"))
  add('section order=9500', /order:\s*9500/.test(index))
  add('section text 使用固定常量', /text:\s*BATCH_TOOL_CALLS_TEXT/.test(index))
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
  return results
}

const real = sourceChecks(INDEX, CLIENT, PKG, MODULE_SRC)
for (const r of real) check(r.label, r.ok)

// ============================================================ ③ 故障注入
console.log('\n=== ③ 故障注入：撤掉修复后断言必须变红 ===\n')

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

console.log('\n──────────────────────────────────────────────────────────────────────')
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
  process.exit(0)
} else {
  console.log(`❌ 失败：${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log(`  - ${b}`)
  process.exit(1)
}
