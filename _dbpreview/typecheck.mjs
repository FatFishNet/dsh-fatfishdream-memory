/**
 * 类型检查基线对比（手动跑，不参与 run-all）。
 *
 * 用法：
 *   node _dbpreview/typecheck.mjs                    # 与基线比较；新增诊断 → exit 1
 *   node _dbpreview/typecheck.mjs --file client.js   # 只检查路径包含该子串的文件
 *   node _dbpreview/typecheck.mjs --file client.js --show  # 顺带打印当前诊断
 *   node _dbpreview/typecheck.mjs --show             # 打印当前全部诊断（受 --file 过滤）
 *   node _dbpreview/typecheck.mjs --update-baseline  # 用当前结果重写基线
 *
 * 引擎来源（取第一个存在的）：
 *   1) --engine <path> 或 $env:DSH_TYPECHECK_ENGINE（指向 typescript.js 的路径）
 *   2) $DSH_HOME/tools/lsp-ts/node_modules/typescript/lib/typescript.js（DSH LSP 用的 TS 5.9.3）
 *   3) VS2026 自带 TSServer（经 vswhere 找到的 installationPath）
 *   4) 本仓库可解析到的 typescript 包
 *
 * 基线按「文件 + TS 编号 + 严重级 + 消息」分组计数，不存行号：代码上下移动只改行号，
 * 不该被当成「新诊断」；同一组有多条时按条数比较。
 * 只写 --update-baseline 指定的基线文件；不碰 memory.db，不联网。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BASELINE = path.join(HERE, 'typecheck-baseline.json')
const CONFIG = path.join(REPO, 'jsconfig.json')

function usage() {
  console.log(
    [
      '用法：node _dbpreview/typecheck.mjs [选项]',
      '  --file <子串>        只检查路径包含该子串的文件（可重复或逗号分隔）',
      '  --show               打印当前全部诊断（受 --file 过滤）',
      '  --update-baseline    用当前结果重写 typecheck-baseline.json',
      '  --engine <路径>      指定 typescript.js（默认自动寻找）',
      '  -h, --help           显示本说明',
      '退出码：0 与基线一致/只有减少；1 有新增诊断；2 配置/引擎/参数错误',
    ].join('\n'),
  )
}

function parseArgs(argv) {
  const out = { files: [], show: false, updateBaseline: false, engine: '', help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--file') {
      const v = argv[++i]
      if (!v) { console.error('--file 需要一个值'); process.exit(2) }
      out.files.push(...v.split(',').map((s) => s.trim()).filter(Boolean))
    } else if (a === '--engine') {
      const v = argv[++i]
      if (!v) { console.error('--engine 需要一个值'); process.exit(2) }
      out.engine = v
    } else if (a === '--show') {
      out.show = true
    } else if (a === '--update-baseline') {
      out.updateBaseline = true
    } else if (a === '-h' || a === '--help') {
      out.help = true
    } else {
      console.error('未知参数：' + a)
      process.exit(2)
    }
  }
  if (out.updateBaseline && out.files.length > 0) {
    console.error('--update-baseline 不能和 --file 一起用（基线必须是全项目的）')
    process.exit(2)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  usage()
  process.exit(0)
}

function vsInstallPaths() {
  const out = []
  if (process.platform !== 'win32') return out
  const vswhere = path.join(
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  )
  if (!fs.existsSync(vswhere)) return out
  try {
    const text = execFileSync(vswhere, ['-all', '-products', '*', '-property', 'installationPath'], {
      encoding: 'utf8',
      timeout: 10000,
    })
    for (const raw of text.split(/\r?\n/)) {
      const install = raw.trim()
      if (!install) continue
      out.push(
        path.join(install, 'Common7', 'IDE', 'CommonExtensions', 'Microsoft', 'TSServer', 'typescript.js'),
      )
    }
  } catch {
    // vswhere 不可用就继续尝试其他来源
  }
  return out
}

function findEngine() {
  const explicit = args.engine || process.env.DSH_TYPECHECK_ENGINE || ''
  if (explicit) {
    const p = path.resolve(explicit)
    if (!fs.existsSync(p)) {
      console.error('找不到指定的 TypeScript 引擎：' + p)
      process.exit(2)
    }
    return p
  }
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const candidates = [
    path.join(dshHome, 'tools', 'lsp-ts', 'node_modules', 'typescript', 'lib', 'typescript.js'),
    ...vsInstallPaths(),
  ]
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return path.resolve(p)
  }
  try {
    return createRequire(import.meta.url).resolve('typescript/lib/typescript.js')
  } catch {
    console.error('找不到 TypeScript 引擎。可用 --engine <typescript.js 路径> 或环境变量 DSH_TYPECHECK_ENGINE 指定。')
    process.exit(2)
  }
}

function flatten(ts, messageText) {
  return ts.flattenDiagnosticMessageText(messageText, ' ').replace(/\s+/g, ' ').trim()
}

function toRecords(ts, diagnostics) {
  const records = []
  for (const d of diagnostics) {
    let file = '(global)'
    let line = 0
    let column = 0
    if (d.file) {
      file = path.relative(REPO, d.file.fileName).split(path.sep).join('/')
      if (d.start !== undefined) {
        const pos = d.file.getLineAndCharacterOfPosition(d.start)
        line = pos.line + 1
        column = pos.character + 1
      }
    }
    const category = String(ts.DiagnosticCategory[d.category] || 'unknown').toLowerCase()
    records.push({
      file,
      line,
      column,
      code: d.code,
      category,
      message: flatten(ts, d.messageText),
    })
  }
  return records.sort(compareRecords)
}

function compareRecords(a, b) {
  const keys = ['file', 'line', 'column', 'code', 'category', 'message']
  for (const k of keys) {
    if (a[k] < b[k]) return -1
    if (a[k] > b[k]) return 1
  }
  return 0
}

function groupKey(r) {
  return [r.file, r.category, r.code, r.message].join('\u0000')
}

function groupRecords(records) {
  const map = new Map()
  for (const r of records) {
    const k = groupKey(r)
    const g = map.get(k)
    if (g) g.count++
    else map.set(k, { file: r.file, category: r.category, code: r.code, message: r.message, count: 1 })
  }
  return [...map.values()].sort((a, b) => {
    for (const k of ['file', 'category', 'code', 'message']) {
      if (a[k] < b[k]) return -1
      if (a[k] > b[k]) return 1
    }
    return 0
  })
}

function formatRecord(r) {
  return `${r.file}:${r.line}:${r.column}  [${r.category}] TS${r.code}: ${r.message}`
}

const enginePath = findEngine()
const require = createRequire(import.meta.url)
let ts
try {
  ts = require(enginePath)
} catch (e) {
  console.error('加载 TypeScript 引擎失败：' + (e?.message || e))
  process.exit(2)
}

if (!fs.existsSync(CONFIG)) {
  console.error('找不到 jsconfig.json：' + CONFIG)
  process.exit(2)
}
const read = ts.readConfigFile(CONFIG, ts.sys.readFile)
if (read.error) {
  console.error('jsconfig.json 读取失败：' + flatten(ts, read.error.messageText))
  process.exit(2)
}
const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO)
if (parsed.errors.length > 0) {
  console.error('jsconfig.json 解析有错误：')
  for (const d of parsed.errors) console.error('  ' + flatten(ts, d.messageText))
  process.exit(2)
}

const normalizedFiles = parsed.fileNames.map((f) => path.relative(REPO, f).split(path.sep).join('/'))
const filters = args.files.map((f) => f.replace(/\\/g, '/'))
if (filters.length > 0 && !normalizedFiles.some((f) => filters.some((x) => f.includes(x)))) {
  console.error('--file 没有匹配到项目里的任何文件：' + filters.join(', '))
  process.exit(2)
}
const matches = (file) => filters.length === 0 || filters.some((x) => file.includes(x))

const program = ts.createProgram(parsed.fileNames, parsed.options)
const allRecords = toRecords(ts, ts.getPreEmitDiagnostics(program))
const records = allRecords.filter((r) => matches(r.file))

console.log(`引擎：TypeScript ${ts.version}（${enginePath}）`)
console.log(`范围：${filters.length ? filters.join(', ') : '全项目'} · 项目文件 ${parsed.fileNames.length} 个 · 诊断 ${records.length} 条`)

if (args.show) {
  console.log('\n当前诊断：')
  if (records.length === 0) console.log('  （无）')
  else for (const r of records) console.log('  ' + formatRecord(r))
}

if (args.updateBaseline) {
  const baseline = {
    version: 1,
    typescript: ts.version,
    generatedAt: new Date().toISOString(),
    total: records.length,
    diagnostics: groupRecords(records),
  }
  fs.writeFileSync(BASELINE, JSON.stringify(baseline, null, 2) + '\n', 'utf8')
  console.log(`\n已写入基线：${records.length} 条 → ${BASELINE}`)
  process.exit(0)
}

if (!fs.existsSync(BASELINE)) {
  console.error('基线不存在：' + BASELINE + '（首次请先运行 --update-baseline）')
  process.exit(2)
}
let baseline
try {
  baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8').replace(/^\uFEFF/, ''))
} catch (e) {
  console.error('基线不是合法 JSON：' + (e?.message || e))
  process.exit(2)
}
if (!baseline || !Array.isArray(baseline.diagnostics)) {
  console.error('基线格式不对：缺少 diagnostics 数组')
  process.exit(2)
}

const baseGroups = baseline.diagnostics.filter((g) => matches(g.file))
const baseMap = new Map(baseGroups.map((g) => [groupKey(g), g.count]))
const baseTotal = baseGroups.reduce((n, g) => n + (Number(g.count) || 0), 0)
const curMap = new Map(groupRecords(records).map((g) => [groupKey(g), g.count]))

const newRecords = []
const seen = new Map()
for (const r of records) {
  const k = groupKey(r)
  const allowed = baseMap.get(k) || 0
  const n = seen.get(k) || 0
  if (n >= allowed) newRecords.push(r)
  seen.set(k, n + 1)
}

const resolved = []
for (const [k, oldCount] of baseMap) {
  const nowCount = curMap.get(k) || 0
  if (oldCount > nowCount) {
    const g = baseGroups.find((x) => groupKey(x) === k)
    resolved.push({ file: g.file, code: g.code, message: g.message, oldCount, nowCount })
  }
}

if (newRecords.length > 0) {
  console.log(`\n新增诊断（${newRecords.length} 条，基线 TS ${baseline.typescript ?? '?'}）：`)
  for (const r of newRecords) console.log('  ' + formatRecord(r))
}
if (resolved.length > 0) {
  const resolvedCount = resolved.reduce((n, x) => n + (x.oldCount - x.nowCount), 0)
  console.log(`\n比基线减少 ${resolvedCount} 条：`)
  for (const x of resolved) console.log(`  ${x.file} TS${x.code}（基线 ${x.oldCount} → 现在 ${x.nowCount}）：${x.message}`)
}

console.log(
  `\n当前 ${records.length} 条 / 基线 ${baseTotal} 条 / 新增 ${newRecords.length} 条 / 减少 ${
    resolved.reduce((n, x) => n + (x.oldCount - x.nowCount), 0)
  } 条`,
)
if (newRecords.length > 0) {
  console.log('FAIL: 出现基线外的新诊断；确认要接受它们后再跑 --update-baseline')
  process.exit(1)
}
console.log('PASS: 没有基线外的新诊断')
process.exit(0)
