/**
 * 代码审计修复清单 B09 回归：`locateRulesSection` 在 policy.md 无尾随换行时，
 * 新插入的收尾语粘到最后一条规则上（`- 最后一条- 脚本执行成功后…`）。
 *
 * 覆盖真实实现（从 index.js 按符号抽函数体，不抄一份）：
 *   locateRulesSection / buildHeartbeatLine / parseHeartbeatFromPolicy / hasHeartbeatLine
 * 并核对两处调用点（restoreHeartbeat / writeHeartbeat）都应用了 `seg.leadingEol`。
 *
 * 只用纯字符串与内存计算：不访问真实记忆根、policy.md、memory.db。
 * 任何断言失败都以非 0 退出。
 */
import fs from 'node:fs'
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
function extractFn(name) {
  const re = new RegExp(`^[ \\t]*(?:async )?function ${name}\\(`, 'm')
  const m = re.exec(SRC)
  if (!m) throw new Error(`源码里找不到 function ${name}`)
  const open = SRC.indexOf('{', m.index)
  let depth = 0
  let started = false
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === '{') {
      depth++
      started = true
    } else if (SRC[i] === '}') {
      depth--
      if (started && depth === 0) return SRC.slice(m.index, i + 1)
    }
  }
  throw new Error(`function ${name} 的大括号不配对`)
}

/** 从真实源码抽一行顶层 const 定义。 */
function extractConst(name) {
  const m = new RegExp(`^const ${name} = .*$`, 'm').exec(SRC)
  if (!m) throw new Error(`源码里找不到 const ${name}`)
  return m[0]
}

const SANDBOX = [
  extractConst('HEARTBEAT_START'),
  extractConst('HEARTBEAT_END'),
  extractConst('HEARTBEAT_LEGACY_RE'),
  extractFn('buildHeartbeatLine'),
  extractFn('parseHeartbeatFromPolicy'),
  extractFn('hasHeartbeatLine'),
  extractFn('locateRulesSection'),
  'return { buildHeartbeatLine, parseHeartbeatFromPolicy, hasHeartbeatLine, locateRulesSection }',
].join('\n')

// eslint-disable-next-line no-new-func
const api = new Function(SANDBOX)()
const NEW_LINE = api.buildHeartbeatLine('大肥鱼真可爱！')
const BOM = '\uFEFF'

/** 按两处调用点的真实拼接公式模拟插入。 */
function insert(text, useLeadingEol = true) {
  const seg = api.locateRulesSection(text)
  if (!seg) return null
  const before = text.slice(0, seg.insertAt)
  const after = text.slice(seg.insertAt)
  const lead = useLeadingEol ? seg.leadingEol : ''
  return { seg, sim: `${before}${lead}${NEW_LINE}${seg.eol}${after}` }
}

/** 按原始行尾切行（保留 BOM 与空行，便于逐行核对）。 */
function splitKeepEolKind(text) {
  return text.split(/\r\n|\n|\r/)
}

function checkCase(label, text, opts = {}) {
  const { wantEol, wantLeadingEol, lastRule = '- 最后一条', wantInsertAt = null, wantLine2 = null } = opts
  console.log(`\n=== ${label} ===`)
  const r = insert(text)
  check(`[${label}] locateRulesSection 命中`, r !== null)
  if (!r) return
  const { seg, sim } = r
  check(`[${label}] eol = ${JSON.stringify(wantEol)}`, seg.eol === wantEol, JSON.stringify(seg.eol))
  check(`[${label}] leadingEol = ${JSON.stringify(wantLeadingEol)}`,
    seg.leadingEol === wantLeadingEol, JSON.stringify(seg.leadingEol))
  if (wantInsertAt !== null) {
    check(`[${label}] insertAt 精确对齐原始文本（CRLF/BOM 语义不破）`,
      seg.insertAt === wantInsertAt, `实际 ${seg.insertAt}，期望 ${wantInsertAt}`)
  }

  // ★ 核心：插入后原有规则行必须独占一行，绝不被拼接
  const lines = splitKeepEolKind(sim)
  if (lastRule) {
    const at = lines.indexOf(lastRule)
    check(`[${label}] 原「${lastRule}」独占一行（未被拼接）`,
      at >= 0, JSON.stringify(lines))
    if (at >= 0) {
      check(`[${label}] 新收尾语紧跟在该规则之后且独占一行`,
        lines[at + 1] === NEW_LINE, JSON.stringify(lines.slice(at, at + 2)))
    }
    check(`[${label}] 原有规则顺序保持（前两条规则均完整存在）`,
      sim.includes('- 第一条') && sim.indexOf('- 第一条') < sim.indexOf(lastRule))
  }
  if (wantLine2 !== null) {
    check(`[${label}] 第 2 行保持「必须执行」规则`,
      lines[1] === wantLine2, JSON.stringify(lines[1]))
  }
  check(`[${label}] 新行能被 parseHeartbeatFromPolicy 解出`,
    api.parseHeartbeatFromPolicy(sim).value === '大肥鱼真可爱！',
    JSON.stringify(api.parseHeartbeatFromPolicy(sim)))
  check(`[${label}] hasHeartbeatLine === true`, api.hasHeartbeatLine(sim) === true)
  check(`[${label}] 首字符（BOM / 标题）未被改写`, sim.charCodeAt(0) === text.charCodeAt(0))
  // 不引入混合换行：要求 CRLF 输入仍全 CRLF，LF 输入仍全 LF
  if (wantEol === '\r\n') {
    check(`[${label}] 无孤立 LF / 孤立 CR（未破坏 CRLF）`,
      !/(?<!\r)\n/.test(sim) && !/\r(?!\n)/.test(sim))
  } else {
    check(`[${label}] 无 CR（未破坏 LF）`, !/\r/.test(sim))
  }
  return r
}

console.log('=== ① 两处调用点都应用了 seg.leadingEol ===\n')
{
  const formula = '${before}${seg.leadingEol}${newLine}${seg.eol}${after}'
  const uses = SRC.split(formula).length - 1
  check('源码里两处插入公式都补了 seg.leadingEol', uses === 2, `实际 ${uses} 处`)
  const oldUses = (SRC.match(/\$\{before\}\$\{newLine\}\$\{seg\.eol\}\$\{after\}/g) ?? []).length
  check('源码里已无「不补前导换行」的旧拼接公式', oldUses === 0, `实际 ${oldUses} 处`)
  check('可执行代码里仍恰好两处调用 locateRulesSection(current)',
    (SRC.match(/locateRulesSection\(current\)/g) ?? []).length === 2)
}

console.log('\n=== ② 无尾随换行：纯 LF / CRLF / 带 BOM ===\n')
{
  const MUST = '- **每轮必须无条件执行** `& .\\.dsh-fatfishdream-memory\\log.ps1 "<本轮一句话结论>"`：不跳轮'
  const lf = '## 给模型的规则\n- 第一条\n- 最后一条'
  checkCase('无尾随换行 · 纯 LF（审计清单原例）', lf, {
    wantEol: '\n', wantLeadingEol: '\n', wantInsertAt: lf.length, wantLine2: '- 第一条',
  })

  const crlf = `## 给模型的规则\r\n${MUST}\r\n- 第一条\r\n- 最后一条`
  checkCase('无尾随换行 · CRLF', crlf, {
    wantEol: '\r\n', wantLeadingEol: '\r\n', wantInsertAt: crlf.length, wantLine2: MUST,
  })

  const bomLf = `${BOM}## 给模型的规则\n- 第一条\n- 最后一条`
  checkCase('无尾随换行 · 带 BOM + LF', bomLf, {
    wantEol: '\n', wantLeadingEol: '\n', wantInsertAt: bomLf.length,
  })

  const bomCrlf = `${BOM}## 给模型的规则\r\n${MUST}\r\n- 第一条\r\n- 最后一条`
  checkCase('无尾随换行 · 带 BOM + CRLF', bomCrlf, {
    wantEol: '\r\n', wantLeadingEol: '\r\n', wantInsertAt: bomCrlf.length, wantLine2: MUST,
  })
}

console.log('\n=== ③ 有尾随换行：行为不变（leadingEol 为空）===\n')
{
  const lf = '## 给模型的规则\n- 第一条\n- 最后一条\n'
  checkCase('有尾随换行 · 纯 LF', lf, {
    wantEol: '\n', wantLeadingEol: '', wantInsertAt: lf.length, wantLine2: '- 第一条',
  })

  const crlf = `${BOM}## 给模型的规则\r\n- 第一条\r\n- 最后一条\r\n\r\n## 简单用法\r\n- 别的\r\n`
  checkCase('有尾随换行 · 带 BOM + CRLF + 后续小节', crlf, {
    wantEol: '\r\n', wantLeadingEol: '', wantLine2: '- 第一条',
  })
  const r = insert(crlf)
  check('后续小节内容与位置未被破坏', r && r.sim.includes('\r\n## 简单用法\r\n- 别的\r\n'))
}

console.log('\n=== ④ 空规则区 / 标题在末尾 ===\n')
{
  const titleOnly = '## 给模型的规则'
  const r = checkCase('标题在末尾 · 无尾随换行', titleOnly, {
    wantEol: '\n', wantLeadingEol: '\n', wantInsertAt: titleOnly.length, lastRule: null,
  })
  if (r) {
    const lines = splitKeepEolKind(r.sim)
    check('收尾语没有粘到标题上', lines[0] === '## 给模型的规则' && lines[1] === NEW_LINE,
      JSON.stringify(lines))
  }

  const emptyCrlf = `${BOM}## 给模型的规则\r\n`
  const r2 = checkCase('空规则区 · 带 BOM + CRLF 且有尾随换行', emptyCrlf, {
    wantEol: '\r\n', wantLeadingEol: '', lastRule: null,
  })
  if (r2) {
    const lines = splitKeepEolKind(r2.sim)
    check('标题独占第 1 行、新行在第 2 行',
      lines[0] === `${BOM}## 给模型的规则` && lines[1] === NEW_LINE, JSON.stringify(lines))
  }

  const emptyNext = '## 给模型的规则\n\n## 简单用法\n'
  const r3 = checkCase('空规则区 · 下一节紧跟', emptyNext, {
    wantEol: '\n', wantLeadingEol: '', lastRule: null,
  })
  if (r3) check('下一节标题仍存在', r3.sim.includes('## 简单用法'))
}

console.log('\n=== ⑤ 边界：缩进续行 / 小节末尾仍有下一节标题 ===\n')
{
  const cont = '## 给模型的规则\n- 第一条\n  缩进续行\n- 最后一条'
  checkCase('最后一条规则前有缩进续行 · 无尾随换行', cont, {
    wantEol: '\n', wantLeadingEol: '\n', wantInsertAt: cont.length,
  })

  const nextHead = '## 给模型的规则\n- 第一条\n- 最后一条\n\n## 简单用法'
  const r = checkCase('规则区后还有下一节标题 · 文件无尾随换行', nextHead, {
    wantEol: '\n', wantLeadingEol: '', wantLine2: '- 第一条',
  })
  if (r) check('下一节标题未被破坏', r.sim.includes('\n## 简单用法'))
}

console.log('\n=== ⑥ 自证：旧公式（不补 leadingEol）会把新行粘到最后一条规则上 ===\n')
{
  const lf = '## 给模型的规则\n- 第一条\n- 最后一条'
  const broken = insert(lf, false)
  check('自证：旧公式下「- 最后一条」不再独占一行（证明②的断言能红）',
    broken !== null && !splitKeepEolKind(broken.sim).includes('- 最后一条'),
    JSON.stringify(broken && splitKeepEolKind(broken.sim)))
  check('自证：旧公式下新行被拼在最后一条规则末尾',
    broken !== null && broken.sim.includes(`- 最后一条${NEW_LINE}`))
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
