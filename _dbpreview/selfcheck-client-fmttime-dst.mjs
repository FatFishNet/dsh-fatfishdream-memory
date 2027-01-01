/**
 * 回归：client.js 的 fmtTime 在夏令时切换日仍按本地日历日显示「昨天/前天」。
 *
 * 2027-01-02 修复：原先用两个本地午夜 Date 直接相减再 Math.floor，
 * 在有夏令时的时区，春季切换日后差 23 小时：
 *   - 昨天 → diffDays=0 → 显示「今天」
 *   - 前天 → diffDays=1 → 显示「昨天」
 * 改为用本地日历年月日构造 UTC 午夜相减（UTC 午夜差必为整数天），
 * 同时消除 client.js 的 TS2362/TS2363 两条类型诊断。
 *
 * 做法：从 client.js 源码抽取真实 fmtTime 函数体（不抄一份逻辑），
 * 在子进程里显式设 TZ 并用 FakeDate 固定「现在」后执行。
 * 覆盖：America/New_York 春/秋切换、Asia/Hong_Kong 无 DST 对照、空/非法输入。
 *
 * 故障注入：可用环境变量 FMTTIME_CLIENT 指向 client.js 的临时副本，
 * 对副本做变异后跑本脚本，应得到 exit=1（不改仓库文件）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = process.env.FMTTIME_CLIENT
  ? path.resolve(process.env.FMTTIME_CLIENT)
  : path.join(HERE, '..', 'dsh-fatfishdream-memory', 'client.js')

/** 按大括号配对抽出 `const fmtTime = (...) => { ... }` 右侧的箭头函数表达式。 */
function extractFmtTime(src) {
  const marker = 'const fmtTime = '
  const at = src.indexOf(marker)
  if (at < 0) throw new Error('源码里找不到 `const fmtTime = `')
  const braceStart = src.indexOf('{', at + marker.length)
  if (braceStart < 0) throw new Error('fmtTime 缺少函数体')
  let depth = 0
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(at + marker.length, i + 1)
    }
  }
  throw new Error('fmtTime 大括号未配对')
}

/** 把无参的 `new Date()` 固定到 fixedNow，其余 Date 行为保持原样。 */
function makeFakeDate(fixedNow) {
  const fixedMs = fixedNow instanceof Date ? fixedNow.getTime() : new Date(fixedNow).getTime()
  return class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fixedMs)
      else super(...args)
    }
  }
}

const CASES = [
  // ---- America/New_York：2027 春季切换（3-14 02:00 → 03:00） ----
  {
    tz: 'America/New_York',
    name: '春季切换后：昨天不能显示成今天',
    now: '2027-03-15T12:00:00-04:00',
    iso: '2027-03-14T12:00:00-04:00',
    expect: '昨天 12:00',
  },
  {
    tz: 'America/New_York',
    name: '春季切换后：前天显示绝对日期',
    now: '2027-03-15T12:00:00-04:00',
    iso: '2027-03-13T09:00:00-05:00',
    expect: '03-13 09:00',
  },
  {
    tz: 'America/New_York',
    name: '春季切换后：当天仍显示今天',
    now: '2027-03-15T12:00:00-04:00',
    iso: '2027-03-15T08:00:00-04:00',
    expect: '今天 08:00',
  },
  {
    tz: 'America/New_York',
    name: '春季切换后：昨天 23:59 仍算昨天（跨日边界）',
    now: '2027-03-15T00:30:00-04:00',
    iso: '2027-03-14T23:59:00-04:00',
    expect: '昨天 23:59',
  },
  {
    tz: 'America/New_York',
    name: '跨年：不同年份显示完整日期',
    now: '2027-03-15T12:00:00-04:00',
    iso: '2026-12-31T23:00:00-05:00',
    expect: '2026-12-31 23:00',
  },
  // ---- America/New_York：2027 秋季切换（11-7 02:00 → 01:00） ----
  {
    tz: 'America/New_York',
    name: '秋季切换后：昨天仍显示昨天',
    now: '2027-11-08T12:00:00-05:00',
    iso: '2027-11-07T12:00:00-05:00',
    expect: '昨天 12:00',
  },
  {
    tz: 'America/New_York',
    name: '秋季切换后：前天显示绝对日期',
    now: '2027-11-08T12:00:00-05:00',
    iso: '2027-11-06T12:00:00-04:00',
    expect: '11-06 12:00',
  },
  // ---- Asia/Hong_Kong：无 DST 对照 ----
  {
    tz: 'Asia/Hong_Kong',
    name: '无 DST：当天显示今天',
    now: '2027-03-15T12:00:00+08:00',
    iso: '2027-03-15T08:00:00+08:00',
    expect: '今天 08:00',
  },
  {
    tz: 'Asia/Hong_Kong',
    name: '无 DST：昨天显示昨天',
    now: '2027-03-15T12:00:00+08:00',
    iso: '2027-03-14T12:00:00+08:00',
    expect: '昨天 12:00',
  },
  {
    tz: 'Asia/Hong_Kong',
    name: '无 DST：前天显示绝对日期',
    now: '2027-03-15T12:00:00+08:00',
    iso: '2027-03-13T09:00:00+08:00',
    expect: '03-13 09:00',
  },
  {
    tz: 'Asia/Hong_Kong',
    name: '空输入返回空串',
    now: '2027-03-15T12:00:00+08:00',
    iso: '',
    expect: '',
  },
  {
    tz: 'Asia/Hong_Kong',
    name: '非法日期返回空串',
    now: '2027-03-15T12:00:00+08:00',
    iso: 'not-a-date',
    expect: '',
  },
]

const TZ_OFFSETS = {
  'America/New_York': 240, // 2027-03-15 12:00 EDT = UTC-4
  'Asia/Hong_Kong': -480, // UTC+8
}

if (process.argv.includes('--child')) {
  const cases = JSON.parse(process.env.FMTTIME_CASES || '[]')
  const src = fs.readFileSync(CLIENT, 'utf8')
  let expr
  try {
    expr = extractFmtTime(src)
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message || e) }))
    process.exit(0)
  }
  const values = []
  const errors = []
  for (const c of cases) {
    try {
      const FakeDate = makeFakeDate(c.now)
      // eslint-disable-next-line no-new-func
      const fn = new Function('Date', `return (${expr})`)(FakeDate)
      values.push(fn(c.iso))
    } catch (e) {
      values.push(null)
      errors.push(String(e?.message || e))
    }
  }
  const tzOffset = cases.length > 0 ? new Date(cases[0].now).getTimezoneOffset() : null
  process.stdout.write(JSON.stringify({ ok: true, values, errors, tzOffset }))
  process.exit(0)
}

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

// ============================================================
console.log('=== ① 源码抽取与结构 ===\n')

let SRC = ''
try {
  SRC = fs.readFileSync(CLIENT, 'utf8')
  const expr = extractFmtTime(SRC)
  check('从 client.js 成功抽取 fmtTime 真函数体', expr.includes('fmtTime') === false && expr.includes('return `今天'), expr.slice(0, 80))
} catch (e) {
  console.error(`❌ 抽取 fmtTime 失败：${e?.message || e}`)
  process.exit(1)
}

check('fmtTime 仍在 factory(require) 内部',
  SRC.indexOf('const fmtTime =') > SRC.indexOf('factory(require)'),
  '若跑到 factory 外面会拿不到作用域')

// ============================================================
console.log('\n=== ② 行为：子进程按 TZ 执行真函数体 ===\n')

for (const tz of Object.keys(TZ_OFFSETS)) {
  const cases = CASES.filter((c) => c.tz === tz)
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child'], {
    env: {
      ...process.env,
      TZ: tz,
      FMTTIME_CASES: JSON.stringify(cases),
      FMTTIME_CLIENT: CLIENT,
    },
    encoding: 'utf8',
    timeout: 30000,
  })

  check(`子进程 TZ=${tz} 正常退出`,
    r.status === 0,
    `status=${r.status} signal=${r.signal} stderr=${String(r.stderr || '').slice(0, 200)}`)

  let parsed = null
  try {
    parsed = JSON.parse(String(r.stdout || '').trim())
  } catch {
    parsed = null
  }
  if (!parsed || parsed.ok !== true) {
    check(`子进程 TZ=${tz} 返回合法结果`, false, parsed?.error || String(r.stdout || '').slice(0, 200))
    continue
  }

  check(`前提：TZ=${tz} 在子进程生效（offset=${TZ_OFFSETS[tz]}）`,
    parsed.tzOffset === TZ_OFFSETS[tz],
    `实际 offset=${parsed.tzOffset}`)

  cases.forEach((c, i) => {
    check(`${tz} · ${c.name}`,
      parsed.values[i] === c.expect,
      `期望 ${JSON.stringify(c.expect)}，实际 ${JSON.stringify(parsed.values[i])}${parsed.errors[i] ? '（' + parsed.errors[i] + '）' : ''}`)
  })
}

// ============================================================
console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
