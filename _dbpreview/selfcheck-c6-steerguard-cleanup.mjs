#!/usr/bin/env node
/**
 * C6：fatfishSteerGuard 会话键必须在 turn/end 清理（批 4 / C6，2026-12-14 新增）。
 *
 * ## 守的是什么
 *
 * 防无限循环闸门 `fatfishSteerGuard` 以会话为键（`FATFISH_STEER_GUARD_KEY:<sessionId>`）
 * set「上次提醒的 turn 号」。修复前全文件**无 delete** —— 长驻进程里每个会话永久留一条。
 * 修复：补记 turn/end 监听器（`// ---- 接线：turn/end 触发 ----`）内、sid 判空之后加
 * `fatfishSteerGuard.delete(\`${FATFISH_STEER_GUARD_KEY}:${sid}\`)`。
 *
 * ## 生命周期核实（2026-12-14，修复依据）
 *
 * 两个读点的判据都是「与**当前** turn 严格相等」，所以跨轮旧值永远命中不了：
 *
 * | 读点 | 判据 | 跨轮旧值 |
 * |---|---|---|
 * | `agent/turn-stopping` 防循环闸门（`alreadyNudgedThisTurn`） | `fatfishSteerGuard.get(guardKey) === bpTurn` | 必不命中（新轮 turn 号不同） |
 * | `session/event` 归档剥离（C1-A 判「补记步骤」） | `remindedTurn === payload.turn` | 必不命中（同上） |
 *
 * 时序依据：DSH 契约（源码 turn-stopping 注释引原文）—— steer 让本轮**不关闭**、多跑一步，
 * 所以补记步的消息事件必然先于本轮 turn/end 到达；「turn/end 删、下轮 set 重建」
 * 不会丢任何一次同轮读。值是单整数、被 set 覆盖，无跨轮累积状态。
 *
 * ## 断言分层
 *
 * ① 源码级（符号锚点，不认行号）：`fatfishSteerGuard.delete(` 全文件唯一、键模板与 set 侧
 *    同构（同一前缀常量 + 会话标识）、清理位于补记 turn/end 监听器体内
 *    （turn/end 判定 → sid 判空 → 清理 → turnIsInt 之前）、带 C6 注释锚点。
 * ② 行为级：真实源码切片（PLUGIN_SOURCE_KIND / 键前缀常量 / 防循环闸门 / set 行 /
 *    turn/end 清理行 / 归档剥离判据）注入**假 Map 容器**跑两轮 ——
 *    第 1 轮 set → 同轮读命中 → turn/end 后键消失 → 第 2 轮重新 set 正常 + 同轮判重仍生效；
 *    并断言「删 vs 残留」对下一轮闸门/归档判定结果逐点一致（删除不改变任何对外行为）。
 * ③ 故障注入（自带，系统临时目录拷贝，**不碰仓库源码**）：M1 拆掉清理调用、
 *    M2 set 值偏移 +1 —— 各自子进程重跑自身，指定断言必须红、指定断言必须仍绿。
 *    ⚠️ 子进程输出走临时文件 fd，不用 stdio:'pipe'（本机沙箱 EPERM，TESTING.md 有案）。
 *
 * 用法：node _dbpreview/selfcheck-c6-steerguard-cleanup.mjs
 */

import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, copyFileSync, rmSync, openSync, closeSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const SRC_PATH = join(REPO, 'dsh-fatfishdream-memory/index.js')
const SRC = readFileSync(SRC_PATH, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  OK   ${name}`) }
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`❌ ${name}  ← ${detail}`)
  }
}

const isCodeLine = (l) => {
  const t = l.trim()
  return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
}

/** 找唯一含 anchor 的可执行行（跳过纯注释行），返回去首尾空白的整行。0 或 >1 处都抛。 */
function sliceLine(src, anchor) {
  const hits = src.split('\n').filter((l) => l.includes(anchor)).filter(isCodeLine)
  if (hits.length !== 1) throw new Error(`锚点命中 ${hits.length} 处（要恰好 1）：${anchor}`)
  return hits[0].trim()
}

// ============================================================ 切片收集（每条锚点必须唯一命中）

const ANCHORS = {
  pluginKind: 'const PLUGIN_SOURCE_KIND = ',
  keyPrefix: 'const FATFISH_STEER_GUARD_KEY = ',
  decl: 'const fatfishSteerGuard = new Map()',
  tsGuardKey: 'FATFISH_STEER_GUARD_KEY}:${sessionKey}',
  gateDef: 'const alreadyNudgedThisTurn',
  gateCond: '!alreadyNudgedThisTurn) {',
  setLine: 'fatfishSteerGuard.set(',
  delLine: 'fatfishSteerGuard.delete(',
  archCond: "hbForArchive !== '' && Number.isInteger(payload.turn)",
  archKey: 'FATFISH_STEER_GUARD_KEY}:${session?.id',
  archGet: 'const remindedTurn = fatfishSteerGuard.get(guardKey)',
  archIsToolStep: 'const isToolStep = Number.isInteger(remindedTurn)',
}

let slices = null
{
  const s = {}
  const missing = []
  for (const [key, anchor] of Object.entries(ANCHORS)) {
    // 缺失锚点归一成空串（而不是 undefined）：下游断言照常判红，不会因 undefined.includes 崩溃
    // —— M1 变异体里清理行不存在，子进程必须活着跑到行为段，A3 才能红在「该红」的断言上。
    try { s[key] = sliceLine(SRC, anchor) } catch { missing.push(key); s[key] = '' }
  }
  slices = s
  check(
    'C6 切片管线完整（12 个符号锚点各自唯一命中）',
    missing.length === 0,
    missing.length ? `这些锚点没命中或不唯一：${missing.join(', ')}` : '',
  )
}

// ============================================================ ① 源码级

console.log('\n=== ① 源码级：turn/end 监听器内的清理调用（符号锚点，不认行号）===\n')

check(
  '闸门容器声明仍在（const fatfishSteerGuard = new Map()）',
  slices.decl === 'const fatfishSteerGuard = new Map()',
  slices.decl || '声明切片缺失',
)

const delCount = SRC.split('\n').filter((l) => l.includes('fatfishSteerGuard.delete(')).filter(isCodeLine).length
check(
  'turn/end 含闸门键清理调用（fatfishSteerGuard.delete，全文件唯一）',
  delCount === 1,
  `实际 ${delCount} 处（0 = 清理被拆；>1 = 多处删除）`,
)

check(
  '清理键模板与实现逐字一致（${FATFISH_STEER_GUARD_KEY}:${sid}）',
  slices.delLine === 'fatfishSteerGuard.delete(`${FATFISH_STEER_GUARD_KEY}:${sid}`)',
  slices.delLine || '清理切片缺失',
)

check(
  'set 行是真实源码切片（if (Number.isInteger(bpTurn)) fatfishSteerGuard.set(guardKey, bpTurn)）',
  slices.setLine === 'if (Number.isInteger(bpTurn)) fatfishSteerGuard.set(guardKey, bpTurn)',
  slices.setLine || 'set 切片缺失',
)

// 清理必须挂在补记 turn/end 监听器体内：接线注释锚点 → turn/end 判定 → sid 判空 → 清理 → turnIsInt
const WIRE = '// ---- 接线：turn/end 触发 ----'
const wireIdx = SRC.indexOf(WIRE)
const wireUnique = wireIdx >= 0 && SRC.indexOf(WIRE, wireIdx + 1) < 0
let placementOk = false
let placementDetail = ''
if (!wireUnique) {
  placementDetail = '接线注释锚点缺失或不唯一'
} else {
  const seg = SRC.slice(wireIdx)
  const pGuard = seg.indexOf("if (event?.type !== 'turn/end') return")
  const pSid = seg.indexOf('const sid = session?.id === undefined ? null : String(session.id)')
  const pDel = slices.delLine ? seg.indexOf(slices.delLine) : -1
  const pTurnIsInt = seg.indexOf('if (!turnIsInt) {')
  placementOk = pGuard > 0 && pSid > pGuard && pDel > pSid && pTurnIsInt > pDel
  placementDetail = `turn/end判定@${pGuard} sid判空@${pSid} 清理@${pDel} turnIsInt@${pTurnIsInt}（应严格递增）`
}
check(
  '清理位于补记 turn/end 监听器体内（turn/end 判定 → sid 判空 → 清理 → turnIsInt 之前）',
  placementOk,
  placementDetail,
)

{
  const lines = SRC.split('\n')
  const delAt = slices.delLine ? lines.findIndex((l) => l.trim() === slices.delLine) : -1
  const prev = delAt > 0 ? lines[delAt - 1].trim() : ''
  check(
    '清理处带 C6 注释锚点（注释紧邻其上，后人 grep 得到出处）',
    delAt > 0 && prev.startsWith('//') && prev.includes('C6'),
    `清理行上一行：${prev.slice(0, 50)}`,
  )
}

check(
  '清理键与 set 键同构（同一前缀常量 FATFISH_STEER_GUARD_KEY + 会话标识）',
  slices.tsGuardKey.includes('FATFISH_STEER_GUARD_KEY') &&
    slices.tsGuardKey.includes(':${sessionKey}') &&
    slices.delLine.includes('FATFISH_STEER_GUARD_KEY') &&
    slices.delLine.includes(':${sid}'),
  `set 键行：${slices.tsGuardKey.slice(0, 60)}｜清理行：${slices.delLine.slice(0, 60)}`,
)

// ============================================================ ② 行为级（真实源码切片 + 假 Map 容器）

console.log('\n=== ② 行为级：真实源码切片 + 假 Map 容器，模拟两轮（set → turn/end 清 → 下轮重建）===\n')

let turnStoppingStep = null
let gateProbe = null
let turnEndCleanup = null
let archiveToolStep = null
let sandboxOk = false
try {
  // 键前缀常量按真实源码求值：PREFIX = 'plugin:dsh-fatfishdream-memory:steer'
  const PREFIX = new Function(
    [slices.pluginKind, slices.keyPrefix, 'return FATFISH_STEER_GUARD_KEY'].join('\n'),
  )()
  sandboxOk = PREFIX.length > 0
  turnStoppingStep = new Function(
    'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'sessionKey', 'bpTurn', 'failStreak',
    'WRITE_FAIL_NUDGE_ENABLED', 'WRITE_FAIL_STREAK_LIMIT',
    [slices.tsGuardKey, slices.gateDef, slices.gateCond, slices.setLine, '}', 'return { guardKey, alreadyNudgedThisTurn }'].join('\n'),
  )
  gateProbe = new Function(
    'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'sessionKey', 'bpTurn',
    [slices.tsGuardKey, slices.gateDef, 'return alreadyNudgedThisTurn'].join('\n'),
  )
  archiveToolStep = new Function(
    'fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'session', 'payload', 'hbForArchive',
    [slices.archCond, slices.archKey, slices.archGet, slices.archIsToolStep, 'return isToolStep', '}', 'return false'].join('\n'),
  )
  if (slices.delLine) {
    turnEndCleanup = new Function('fatfishSteerGuard', 'FATFISH_STEER_GUARD_KEY', 'sid', slices.delLine)
  }
} catch (e) {
  sandboxOk = false
  check('行为沙箱构建成功（真实源码切片可执行）', false, String(e?.message ?? e))
}
if (sandboxOk) check('行为沙箱构建成功（真实源码切片可执行）', true)

if (sandboxOk) {
  const PREFIX = new Function(
    [slices.pluginKind, slices.keyPrefix, 'return FATFISH_STEER_GUARD_KEY'].join('\n'),
  )()
  const K = PREFIX + ':s1'
  const K2 = PREFIX + ':s2'
  // 生产里 WRITE_FAIL_NUDGE_ENABLED 当前是 false（用户 2026-11-18 关闭兜底）；
  // 行为测试以启用态喂参，才能走到 set → 清理 → 重建 的完整路径。
  // 条件式本身是源码切片，这里只是提供外部输入，不是复刻判据。
  const ENABLED = true
  const LIMIT = 1

  // —— 第 1 轮（turn=1）：failStreak 达阈值 → 提醒 fires → 闸门 set ——
  const mainMap = new Map() // 假容器：真实 Map，观测点就是容器本身
  const t1 = turnStoppingStep(mainMap, PREFIX, 's1', 1, LIMIT, ENABLED, LIMIT)
  check(
    '第 1 轮提醒后闸门键入容器（set 落盘）',
    t1.alreadyNudgedThisTurn === false && mainMap.get(K) === 1,
    `get=${String(mainMap.get(K))} alreadyNudged=${t1.alreadyNudgedThisTurn}`,
  )
  check(
    '同轮补记步消息判为 toolStep（set → 同轮读，归档剥离判据成立）',
    archiveToolStep(mainMap, PREFIX, { id: 's1' }, { turn: 1 }, 'hb') === true,
  )

  // —— turn/end（本修复新增的清理）——
  if (turnEndCleanup) {
    // 清理行在真实代码里也只用副作用（Map.delete 的返回值没人接）—— 这里同样只断言副作用。
    turnEndCleanup(mainMap, PREFIX, 's1')
    check(
      'turn/end 清掉本会话闸门键（Map 里该键消失）',
      mainMap.size === 0 && mainMap.get(K) === undefined,
      `size=${mainMap.size} get=${String(mainMap.get(K))}`,
    )
  } else {
    check('turn/end 清掉本会话闸门键（Map 里该键消失）', false, '清理切片缺失 —— 无法构建清理函数')
  }

  // —— 跨轮等价：删 vs 残留（「turn/end 删除安全」的行为级证据）——
  const staleMap = new Map() // 模拟修复前：第 1 轮 set 后没有 turn/end 清理
  turnStoppingStep(staleMap, PREFIX, 's1', 1, LIMIT, ENABLED, LIMIT)
  const gateClean = gateProbe(mainMap, PREFIX, 's1', 2)
  const gateStale = gateProbe(staleMap, PREFIX, 's1', 2)
  check(
    '跨轮等价（防循环闸门）：删 vs 残留对下一轮判重结果一致',
    gateClean === false && gateStale === false && gateClean === gateStale,
    `clean=${gateClean} stale=${gateStale}`,
  )
  const archClean = archiveToolStep(mainMap, PREFIX, { id: 's1' }, { turn: 2 }, 'hb')
  const archStale = archiveToolStep(staleMap, PREFIX, { id: 's1' }, { turn: 2 }, 'hb')
  check(
    '跨轮等价（归档剥离）：删 vs 残留对下一轮判定结果一致',
    archClean === false && archStale === false && archClean === archStale,
    `clean=${archClean} stale=${archStale}`,
  )

  // —— 第 2 轮（turn=2）：重新 set 正常 ——
  const t2 = turnStoppingStep(mainMap, PREFIX, 's1', 2, LIMIT, ENABLED, LIMIT)
  check(
    '第 2 轮重新 set 正常（键重建、值 = 新 turn 号）',
    t2.alreadyNudgedThisTurn === false && mainMap.get(K) === 2,
    `get=${String(mainMap.get(K))} alreadyNudged=${t2.alreadyNudgedThisTurn}`,
  )
  const t2b = turnStoppingStep(mainMap, PREFIX, 's1', 2, LIMIT, ENABLED, LIMIT)
  check(
    '重建后防循环闸门仍生效（同轮第二次判重命中）',
    t2b.alreadyNudgedThisTurn === true,
    `alreadyNudged=${t2b.alreadyNudgedThisTurn}`,
  )
  check(
    '第 2 轮同轮读仍成立（重建值可被归档剥离读点使用）',
    archiveToolStep(mainMap, PREFIX, { id: 's1' }, { turn: 2 }, 'hb') === true,
  )

  // —— 清理只作用于本会话 ——
  const isoMap = new Map()
  turnStoppingStep(isoMap, PREFIX, 's1', 1, LIMIT, ENABLED, LIMIT)
  turnStoppingStep(isoMap, PREFIX, 's2', 1, LIMIT, ENABLED, LIMIT)
  if (turnEndCleanup) turnEndCleanup(isoMap, PREFIX, 's1')
  check(
    '清理只作用于本会话键（不误删其他会话的闸门）',
    turnEndCleanup !== null && isoMap.get(K2) === 1 && isoMap.get(K) === undefined,
    `s2=${String(isoMap.get(K2))} s1=${String(isoMap.get(K))}`,
  )
}

// ============================================================ ③ 故障注入

console.log('\n=== ③ 故障注入：系统临时目录拷贝副本（不碰仓库源码），子进程重跑自身 ===\n')

// 与 index.js 清理块逐字对应（2 行）。动了 index.js 那两行必须同步改这里，找不到会判红。
const DEL_BLOCK = [
  '      // C6（2026-12-14）：闸门读点都是「与当前 turn ===」比较、跨轮必不命中 —— turn/end 清掉本会话键，下轮 set 重建；置于 turnIsInt 之前，非整数 turn 收尾也清。',
  '      fatfishSteerGuard.delete(`${FATFISH_STEER_GUARD_KEY}:${sid}`)',
].join('\n')
const M2_FROM = 'fatfishSteerGuard.set(guardKey, bpTurn)'
const M2_TO = 'fatfishSteerGuard.set(guardKey, bpTurn + 1)'

function runMutationChild(label, mutated, mustRed, mustStayGreen) {
  let tmp = null
  try {
    tmp = mkdtempSync(join(tmpdir(), 'c6-steerguard-mut-'))
    const tmpPlugin = join(tmp, 'dsh-fatfishdream-memory')
    const tmpPreview = join(tmp, '_dbpreview')
    mkdirSync(tmpPlugin)
    mkdirSync(tmpPreview)
    writeFileSync(join(tmpPlugin, 'index.js'), mutated, 'utf8')
    copyFileSync(fileURLToPath(import.meta.url), join(tmpPreview, 'selfcheck-c6-steerguard-cleanup.mjs'))

    // 输出走临时文件 fd（本机沙箱对 child_process 的 stdio:'pipe' 会 EPERM，TESTING.md 有案）。
    const outPath = join(tmp, 'child-output.txt')
    const fd = openSync(outPath, 'a')
    let r
    try {
      r = spawnSync(process.execPath, [join(tmpPreview, 'selfcheck-c6-steerguard-cleanup.mjs')], {
        cwd: tmp,
        env: { ...process.env, FATFISH_C6_MUTATION_CHILD: '1' },
        stdio: ['ignore', fd, fd],
        timeout: 60000,
      })
    } finally {
      closeSync(fd)
    }
    const out = readFileSync(outPath, 'utf8')
    check(
      `${label}：子进程退出码 ≠ 0（断言真的会红）`,
      r.status !== null && r.status !== 0,
      `status=${r.status} error=${r.error ? r.error.message : ''}\n--- 子进程输出末尾 ---\n${out.split('\n').slice(-6).join('\n')}`,
    )
    const missed = mustRed.filter((n) => !out.includes(`❌ ${n}`))
    check(
      `${label}：红的是该红的（${mustRed.length} 条指定断言变红）`,
      missed.length === 0,
      missed.length ? `这些断言在变异体下没红：${missed.join(' ; ')}` : '',
    )
    const wronglyRed = mustStayGreen.filter((n) => !out.includes(`  OK   ${n}`) || out.includes(`❌ ${n}`))
    check(
      `${label}：该绿的仍绿（${mustStayGreen.length} 条不误伤）`,
      wronglyRed.length === 0,
      wronglyRed.length ? `这些断言在变异体下被误伤：${wronglyRed.join(' ; ')}` : '',
    )
  } catch (e) {
    check(`${label}：注入段未异常中断`, false, String(e?.stack ?? e))
  } finally {
    if (tmp) {
      try { rmSync(tmp, { recursive: true, force: true }) } catch {}
    }
  }
}

const MUTATION_CHILD = process.env.FATFISH_C6_MUTATION_CHILD === '1'
if (MUTATION_CHILD) {
  console.log('（变异体子进程：跳过故障注入段，防止无限递归）')
} else {
  check(
    'M1 锚点在位（DEL_BLOCK 与 index.js 清理块逐字一致）',
    SRC.includes(DEL_BLOCK),
    'index.js 的清理块被改过却没同步本脚本的 DEL_BLOCK —— M1 变异无法构造，先对齐再跑',
  )
  const m2Hits = SRC.split('\n').filter((l) => l.includes(M2_FROM)).filter(isCodeLine).length
  check('M2 锚点在位（set 行唯一）', m2Hits === 1, `实际 ${m2Hits} 处`)

  if (SRC.includes(DEL_BLOCK)) {
    runMutationChild(
      'M1 清理调用被拆',
      SRC.replace(DEL_BLOCK, '      // （C6-M1 故障注入：turn/end 清理调用已拆掉 —— 闸门键就此长住）'),
      [
        'turn/end 含闸门键清理调用（fatfishSteerGuard.delete，全文件唯一）',
        'turn/end 清掉本会话闸门键（Map 里该键消失）',
      ],
      ['第 1 轮提醒后闸门键入容器（set 落盘）'],
    )
  }
  if (m2Hits === 1) {
    runMutationChild(
      'M2 set 值偏移',
      SRC.replace(M2_FROM, M2_TO),
      [
        '第 1 轮提醒后闸门键入容器（set 落盘）',
        '第 2 轮重新 set 正常（键重建、值 = 新 turn 号）',
      ],
      ['turn/end 清掉本会话闸门键（Map 里该键消失）'],
    )
  }
}

console.log('\n=== 汇总 ===')
console.log(`${pass} 通过 / ${fail} 失败`)
if (bad.length > 0) {
  console.log('失败明细：')
  for (const b of bad) console.log(`  - ${b}`)
}
process.exit(fail === 0 ? 0 : 1)
