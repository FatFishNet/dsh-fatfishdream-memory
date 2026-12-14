/**
 * 性能守卫：MEM_STRIP_RE 的 O(n²) 回溯修复（2026-12-14 C1，批 4）。
 *
 * 背景：旧惰性体 `[\s\S]*?` 在「未闭合标记起点 × 长正文」下，每个行首
 * `<!--mem-` 起点都要扫到文本末尾才确认失败 —— k 个起点付 k 遍 O(n)。
 * 改前实测（20000 行）：
 *   · 2000 个未闭合起点（每 10 行一个）    125ms
 *   · 极端密度（每行都是起点）            1004ms
 *   · 极端密度·起点带缩进                  923ms
 *   · 单起点长正文                        0.12ms（本就无害）
 * 改后实测见下方断言（阈值给足余量防 flaky，改后实际 <2ms）。
 *
 * 正则从 client.js 源码抽取（不手抄，改了没同步这里就红）。
 * 源码一致性逐字断言在 selfcheck-dom-strip.mjs（三条）；
 * 行为等价锚点也在那里（§3.1）。本脚本守**阈值**：
 *   · 有人把新正则换回旧 O(n²) 形态 → B1/B2/B5 必须红（变异 M1 已验证）；
 *   · 有人为过阈值把正则改坏 → 下面的行为锚点必须红。
 *
 * 纪律：只读源码，不跑 DOM，不碰 memory.db。
 */
import fs from 'node:fs'

const src = fs.readFileSync('dsh-fatfishdream-memory/client.js', 'utf8')

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${!ok && detail ? '  ← ' + detail : ''}`)
}

// ── 抽取真实正则 ──
const m = src.match(/const MEM_STRIP_RE = (\/.*?\/gm)/)
check('能从 client.js 抽取 MEM_STRIP_RE', m !== null)
if (!m) { console.log(`${pass} 通过 / ${fail} 失败`); process.exit(1) }
const RE = new Function(`return ${m[1]}`)()

// ── 样本（与改前基线探针同构，数字可直接对比）──
const ROW = '这是一行普通流水正文，用来撑长度，模拟流式输出的长回复内容。\n'
const N_ROWS = 20000
// B2：每 10 行一个未闭合起点（audit 877ms 对应的形态）
const b2 = ('<!--mem-log topic=开发日志 summary=未闭合\n' + ROW.repeat(9)).repeat(N_ROWS / 10)
// B1：极端密度，每行都是未闭合起点（模型退化循环输出的真实故障形态）
const b1 = '<!--mem-log topic=x\n'.repeat(N_ROWS)
// B5：极端密度·起点带缩进（阻断断言漏 `[ \t]*` 时这条会暴露）
const b5 = '  <!--mem-log topic=x\n'.repeat(N_ROWS)

function bench(text, rounds = 5) {
  for (let i = 0; i < 2; i++) { RE.lastIndex = 0; text.replace(RE, '') }
  const ts = []
  for (let i = 0; i < rounds; i++) {
    const t0 = process.hrtime.bigint()
    RE.lastIndex = 0
    text.replace(RE, '')
    ts.push(Number(process.hrtime.bigint() - t0) / 1e6)
  }
  ts.sort((a, b) => a - b)
  return ts[Math.floor(ts.length / 2)]
}

// 阈值 <50ms：改后实测 ~1-2ms，余量 25 倍以上；旧 O(n²) 形态 125-1004ms，
// 任何一个变异回旧形态都会破 50ms（M1 变异已验证）。
const THRESHOLD_MS = 50
const t2 = bench(b2)
check(`B2 多起点 20000 行（2000 起点）strip replace < ${THRESHOLD_MS}ms（实际 ${t2.toFixed(2)}ms；改前基线 125ms）`, t2 < THRESHOLD_MS)
const t1 = bench(b1)
check(`B1 极端密度 20000 行全起点 strip replace < ${THRESHOLD_MS}ms（实际 ${t1.toFixed(2)}ms；改前基线 1004ms）`, t1 < THRESHOLD_MS)
const t5 = bench(b5)
check(`B5 极端密度·缩进起点 20000 行 strip replace < ${THRESHOLD_MS}ms（实际 ${t5.toFixed(2)}ms；改前基线 923ms）`, t5 < THRESHOLD_MS)

// ── 行为锚点：性能优化不许改坏语义（与 selfcheck-dom-strip §3.1 同源，独立复验）──
// 真实混合：10 条完整标记 + 长正文 → 标记全擦、正文保留
const mixed = (ROW.repeat(500) + '<!--mem-log topic=开发日志 summary=第条\n' + ROW.repeat(3) + '-->\n').repeat(10)
RE.lastIndex = 0
const mixedAfter = mixed.replace(RE, '')
check('行为锚点：真实混合样本的 10 条完整标记全被擦净', !mixedAfter.includes('<!--mem-log'))
check('行为锚点：真实混合样本的流水正文保留（不被吞）', mixedAfter.includes('这是一行普通流水正文'))
// 未闭合长正文 → STRIP 无匹配（旧版同果），正文交给 MEM_PARTIAL_RE 的延迟路径
const unclosed = '<!--mem-log topic=开发日志 summary=流式中\n' + ROW.repeat(N_ROWS)
RE.lastIndex = 0
check('行为锚点：未闭合长正文 STRIP 不擦（与旧版同果）', unclosed.replace(RE, '') === unclosed)
// 无标记文本 → 一字不动
const plain = ROW.repeat(N_ROWS)
RE.lastIndex = 0
check('行为锚点：无标记普通文本一字不动', plain.replace(RE, '') === plain)

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
