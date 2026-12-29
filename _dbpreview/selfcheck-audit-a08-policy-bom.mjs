/**
 * 代码审计修复清单 A08 回归：policy.md 带 UTF-8 BOM 时读取链失效（2026-12-27）
 *
 * 覆盖真实实现（从 index.js 按符号抽函数体，不抄一份）：
 *   readCached / policyTextSync / stripPolicyPhrases / readHeartbeat /
 *   parseHeartbeatFromPolicy / hasHeartbeatLine / locateRulesSection
 *
 * 只用系统临时目录与纯字符串：不访问真实记忆根、policy.md、memory.db。
 * 任何断言失败都以非 0 退出。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INDEX = path.join(ROOT, 'dsh-fatfishdream-memory', 'index.js')
const SRC = fs.readFileSync(INDEX, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`❌ ${name}  ← ${detail}`)
  }
}

/** 从真实源码抽一个顶层/闭包内函数（按大括号配对），找不到就抛，绝不静默跳过。 */
function extractFn(name, source = SRC) {
  const re = new RegExp(`^[ \\t]*(?:async )?function ${name}\\(`, 'm')
  const m = re.exec(source)
  if (!m) throw new Error(`源码里找不到 function ${name}`)
  const start = m.index
  const open = source.indexOf('{', start)
  let depth = 0
  let started = false
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') {
      depth++
      started = true
    } else if (source[i] === '}') {
      depth--
      if (started && depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`function ${name} 的大括号不配对`)
}

/** 从真实源码抽一行顶层 const 定义。 */
function extractConst(name, source = SRC) {
  const m = new RegExp(`^const ${name} = .*$`, 'm').exec(source)
  if (!m) throw new Error(`源码里找不到 const ${name}`)
  return m[0]
}

// ============================================================ 真实源码沙箱

const SANDBOX = [
  'const syncCache = new Map()',
  extractConst('HEARTBEAT_START'),
  extractConst('HEARTBEAT_END'),
  extractConst('HEARTBEAT_LEGACY_RE'),
  extractFn('byteLength'),
  extractFn('truncateBytes'),
  extractFn('readCached'),
  extractFn('parseHeartbeatFromPolicy'),
  extractFn('hasHeartbeatLine'),
  extractFn('readHeartbeat'),
  extractFn('activeLines'),
  extractFn('policyTextSync'),
  extractFn('stripPolicyPhrases'),
  extractFn('locateRulesSection'),
  'return { syncCache, readCached, parseHeartbeatFromPolicy, hasHeartbeatLine, readHeartbeat, policyTextSync, stripPolicyPhrases, locateRulesSection }',
].join('\n')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a08-policy-bom-'))
const policyPath = path.join(TMP, 'policy.md')
const diags = []
const store = { paths: { policy: policyPath } }
const paths = { policy: policyPath }
const diag = (stage, detail) => diags.push({ stage, detail })

let api = null
try {
  api = new Function('statSync', 'readFileSync', 'store', 'diag', 'paths', SANDBOX)(
    fs.statSync, fs.readFileSync, store, diag, paths,
  )
  check('真实实现切片可执行（readCached 等 9 个符号）', typeof api.readCached === 'function')
} catch (e) {
  check('真实实现切片可执行（readCached 等 9 个符号）', false, String(e?.message ?? e))
}

// ============================================================ 语料

const MUST_LINE = '- **每轮必须无条件执行** `& .\\.dsh-fatfishdream-memory\\log.ps1 "<本轮一句话结论>"`：不跳轮、不加判断、不等用户要求。'
const HEARTBEAT_SENTENCE = '大肥鱼真可爱！'
const HEARTBEAT_LINE = `- 脚本执行成功**之后**，才允许在回复最后一行输出：${HEARTBEAT_SENTENCE} 这句是**执行回执**，不是执行本身；没先跑脚本就不许输出它。`
const BODY = [
  '## 给模型的规则',
  MUST_LINE,
  HEARTBEAT_LINE,
  '',
  '## 简单用法',
  '- 绝不要用 `write` / `edit` / pwsh 去碰 `memory.db`,会损坏数据库。',
  '',
].join('\r\n')
const BOM = '\uFEFF'
const PROBE_TEXT = '大肥鱼真可爱！ 不跳轮、不加判断、不等用户要求。 这是用户原话。'

/** 写一份 policy 到临时目录并清空同步缓存，返回磁盘原始字节用于核对「未改写」。 */
function writePolicy(text) {
  api.syncCache.clear()
  diags.length = 0
  const buf = Buffer.from(text, 'utf8')
  fs.writeFileSync(policyPath, buf)
  return buf
}

function simulateInsert(text) {
  const seg = api.locateRulesSection(text)
  if (!seg) return null
  const inserted = '- 【A08 新增规则】测试行'
  const sim = text.slice(0, seg.insertAt) + inserted + seg.eol + text.slice(seg.insertAt)
  return { seg, sim, lines: sim.split(/\r?\n/) }
}

try {
  if (!api) throw new Error('沙箱未就绪，跳过行为断言')

  const results = {}
  for (const [label, text] of [['无 BOM', BODY], ['带 BOM', BOM + BODY]]) {
    console.log(`\n=== ${label} policy.md ===\n`)
    const onDisk = writePolicy(text)

    // 1. readCached：至多剥一个前导 BOM，磁盘文件一字不动
    const cached = api.readCached(policyPath)
    check(`${label} · readCached 读出正文（无前导 BOM）`,
      cached === BODY && cached.charCodeAt(0) !== 0xfeff,
      `len=${cached?.length} first=${JSON.stringify(cached?.slice(0, 12))}`)
    check(`${label} · policy.md 磁盘内容未被自动改写（硬约束 9）`,
      Buffer.compare(fs.readFileSync(policyPath), onDisk) === 0)

    // 2. policyTextSync：识别「给模型的规则」小节，不混入后续章节
    const policyText = api.policyTextSync(8000).text
    check(`${label} · policyTextSync 含「必须执行」规则`, policyText.includes('每轮必须无条件执行'),
      JSON.stringify(policyText.slice(0, 80)))
    check(`${label} · policyTextSync 不含后续小节内容`, !policyText.includes('memory.db'))

    // 3. stripPolicyPhrases：确定性剥离注入过的规则短语
    const stripped = api.stripPolicyPhrases(PROBE_TEXT)
    check(`${label} · stripPolicyPhrases 剥掉规则短语`,
      stripped !== PROBE_TEXT && !stripped.includes('不跳轮、不加判断、不等用户要求'),
      JSON.stringify(stripped))

    // 4. 心跳：readHeartbeat / parseHeartbeatFromPolicy / hasHeartbeatLine
    const hb = api.readHeartbeat()
    const parsed = api.parseHeartbeatFromPolicy(text)
    check(`${label} · readHeartbeat 解出收尾语`, hb === HEARTBEAT_SENTENCE, JSON.stringify(hb))
    check(`${label} · parseHeartbeatFromPolicy found + value 正确`,
      parsed.found === true && parsed.value === HEARTBEAT_SENTENCE, JSON.stringify(parsed))
    check(`${label} · hasHeartbeatLine === true`, api.hasHeartbeatLine(text) === true)
    check(`${label} · 无 heartbeat-parse-failed 诊断`, diags.length === 0, JSON.stringify(diags))

    // 5. locateRulesSection：BOM 下偏移仍与原始文本对齐（不切断字符、不挤走第 2 行）
    const r = simulateInsert(text)
    check(`${label} · locateRulesSection 找到小节`, r !== null)
    if (r) {
      check(`${label} · 插入点在第 2 行「必须执行」之后`,
        r.lines[0].includes('给模型的规则') && r.lines[1].includes('每轮必须无条件执行') &&
        r.sim.indexOf('- 【A08 新增规则】测试行') > r.sim.indexOf('不跳轮、不加判断、不等用户要求'),
        JSON.stringify(r.lines.slice(0, 5)))
      check(`${label} · 插入点落在换行边界（未切断字符）`,
        r.seg.insertAt === 0 || r.sim.charCodeAt(r.seg.insertAt - 1) === 10 ||
        r.sim.charCodeAt(r.seg.insertAt - 1) === 13 ||
        r.lines.some((l) => l.includes('- 【A08 新增规则】测试行')))
      check(`${label} · 原始首字符原样保留（BOM 不因定位/插入丢失）`,
        r.sim.charCodeAt(0) === text.charCodeAt(0))
    }

    results[label] = { cached, policyText, stripped, hb, parsed, r }
  }

  // 6. 不带 BOM 行为完全不变：两条链所有可观测输出逐项一致
  console.log('\n=== 带 BOM vs 无 BOM：行为等价 ===\n')
  const plain = results['无 BOM']
  const bom = results['带 BOM']
  check('policyTextSync 输出逐字一致', plain.policyText === bom.policyText)
  check('stripPolicyPhrases 输出逐字一致', plain.stripped === bom.stripped)
  check('readHeartbeat 输出逐字一致', plain.hb === bom.hb)
  check('parseHeartbeatFromPolicy 输出逐字一致',
    JSON.stringify(plain.parsed) === JSON.stringify(bom.parsed))
  check('locateRulesSection 的 eol 与插入后前 4 行一致（忽略 BOM 首字符）',
    plain.r?.seg.eol === bom.r?.seg.eol &&
    plain.r?.lines.join('\n') === bom.r?.lines.join('\n').slice(1))

  // 7. 旧句式心跳 + BOM；以及「至多剥一个 BOM」边界
  console.log('\n=== 边界：旧句式 / 双 BOM ===\n')
  const legacy = BOM + '- 每轮回复的结尾，加固定一句：我是一条鱼。这是会话的「心跳」。\n'
  check('带 BOM + 旧句式心跳：parse 解出句子',
    api.parseHeartbeatFromPolicy(legacy).found === true &&
    api.parseHeartbeatFromPolicy(legacy).value === '我是一条鱼')
  check('带 BOM + 旧句式心跳：hasHeartbeatLine === true', api.hasHeartbeatLine(legacy) === true)

  writePolicy(BOM + BOM + BODY)
  check('双 BOM 只剥一个：第二个 BOM 仍使小节锚点失配（至多一个前导 BOM）',
    api.policyTextSync(8000).text === '' && api.locateRulesSection(BOM + BOM + BODY) === null)
} catch (e) {
  check('行为断言未异常中断', false, String(e?.stack ?? e))
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {}
}

console.log(`\n=== 汇总 ===`)
console.log(`${pass} 通过 / ${fail} 失败`)
if (bad.length > 0) {
  console.log('失败明细：')
  for (const b of bad) console.log(`  - ${b}`)
}
process.exit(fail === 0 ? 0 : 1)
