/**
 * C35 回归：`icacls` 非 0 退出/超时后必须回读 ACL，判断是否已部分生效（2026-12-28）。
 *
 * ## 守的那个缺陷（审计清单 C35）
 *
 * `securePathPerms` 曾在 apply 返回 null 时直接报 `DEGRADED / icacls-apply-failed`，
 * 并假设「icacls 是原子应用，原 ACL 未被改动」。这是错的：一次带多个操作的
 * icacls 调用可能已执行了一部分才失败/被杀掉。后果是**已经改动的 ACL 被报告成
 * 「原 ACL 未改动」**，调用方以为没有副作用。
 *
 * B07 已完成的三点（verify===null→DEGRADED、canRead 真读、well-known SID）
 * 全部保留，本脚本另做静态守卫防止回退。
 *
 * ## 实现后的契约（本脚本守的行为）
 *
 *   · 保留调用前 ACL 快照（`/save` 的 SDDL）；apply 非 0 / 超时后先回读：
 *       回读失败        → DEGRADED / icacls-apply-failed-acl-unknown（detail.stage + readback）
 *       回读与调用前一致 → DEGRADED / icacls-apply-failed（detail.aclChanged=false，
 *                         这次是**核实过**未变，不重试、不 /restore）
 *       已变且已是目标态 → APPLIED（detail.aclChanged=true，如实记录）
 *       已变但未达标    → 重试同一 apply 一次；仍不达标 → 用调用前快照
 *                         `icacls <父目录> /restore <快照文件> /C` 尽力回滚：
 *                           回滚确认成功 → DEGRADED / icacls-apply-failed-rolled-back
 *                           回滚后回读失败 → DEGRADED / icacls-apply-failed-rollback-unverified
 *                           回滚失败仍部分 → DEGRADED / icacls-apply-failed-partial
 *   · `/restore` 在非提升进程里因缺少 SeRestorePrivilege 恒失败（exit 1300）——
 *     所以失败必须如实报告，不能谎称已还原。
 *   · 快照临时目录（`dsh-dirperms-acl-*`）在所有路径都清理，失败/回滚也要清。
 *   · 文件与目录：apply 参数区分 `(OI)(CI)`；紧急授权文件不带 `(OI)(CI)`
 *     （实测文件带继承标志会产出空 DACL）。
 *   · 同目标并发调用串行化（进程内锁），不会交错 apply/回滚。
 *
 * ## 怎么测（加载真实源码 + 注入 icacls 桩，绝不碰真实 ACL）
 *
 * 在**真实源码**上把 `child_process.execFile` 打桩（`syncBuiltinESMExports` 后按
 * 新 URL 导入），用一个有状态的假 icacls 维护「当前 ACL」：
 *   · `/save` 把当前状态写成 UTF-16LE（与真实 icacls 同格式：首行相对名）；
 *   · apply 命令可按计划「部分生效后抛错」「完整生效后抛错」「完整生效返回 0」；
 *   · `/restore` 读取快照文件把状态还原（或按计划模拟 exit 1300 失败）；
 *   · 所有 apply/grant/restore 的目标断言都在 `os.tmpdir()` 的夹具目录内。
 * 因此测试**不会**对真实记忆根或任何系统目录做 ACL 变更；另外用真实 icacls
 * `/save`（只读）对比前后 ACL 文本，证明夹具 ACL 确实没被动过。
 *
 * 变异自证 M1–M7：把真实源码复制到临时目录改坏再导入，每个变异至少让一条
 * 断言变红（临时副本，不碰生产文件、不产生 `.mutbak`）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import childProcDefault from 'node:child_process'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SRC_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const MOD_PATH = path.join(SRC_DIR, 'dir-perms.mjs')
const IS_WIN = process.platform === 'win32'
const USER = process.env.USERNAME || process.env.USER || ''

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const BEFORE_HASH = sha256(fs.readFileSync(MOD_PATH))
const SRC = fs.readFileSync(MOD_PATH, 'utf8')

/** 去掉注释但保留字符串/正则文本（静态检查用，避免注释里的词造成假绿）。 */
function stripComments(src) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && n === '*') {
      const e = src.indexOf('*/', i + 2)
      i = e < 0 ? src.length : e + 2
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const q = c
      out += c
      i++
      while (i < src.length) {
        if (src[i] === '\\') {
          out += src[i] + (src[i + 1] ?? '')
          i += 2
          continue
        }
        out += src[i]
        if (src[i] === q) {
          i++
          break
        }
        i++
      }
      continue
    }
    out += c
    i++
  }
  return out
}
const CODE = stripComments(SRC)

function replaceOnce(src, from, to) {
  const parts = src.split(from)
  return { src: parts.join(to), n: parts.length - 1 }
}

function listMutbak(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.mutbak'))
  } catch {
    return []
  }
}
const MUTBAK_BEFORE = [
  ...listMutbak(REPO),
  ...listMutbak(SRC_DIR),
  ...listMutbak(HERE),
].sort()

function listAclTemps() {
  try {
    return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dsh-dirperms-acl-'))
  } catch {
    return []
  }
}
function cleanupAclTempsAdded(before) {
  for (const n of listAclTemps()) {
    if (!before.includes(n)) {
      try {
        fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

// ============================================================
// 真实 icacls（只读 /save，用来证明夹具 ACL 前后未变）
// ============================================================
const REAL_EXEC_FILE = childProcDefault.execFile
const realExecFileAsync = promisify(REAL_EXEC_FILE)
async function realIcaclsSave(target, file) {
  try {
    await realExecFileAsync('icacls', [target, '/save', file], {
      windowsHide: true,
      timeout: 10_000,
    })
    return fs.readFileSync(file, 'utf16le')
  } catch {
    return null
  }
}

// ============================================================
// 有状态的假 icacls（注入到 child_process.execFile）
// ============================================================
const LOOSE_SDDL =
  'D:AI(A;OICIID;0x1301bf;;;BU)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;ID;FA;;;S-1-5-21-1-2-3-1001)'
// 只摘掉了一部分（BU 没了但 AU 还在）—— 宽松判据仍为 true，代表「部分生效」
const PARTIAL_SDDL =
  'D:AI(A;ID;FA;;;SY)(A;ID;FA;;;AU)(A;ID;FA;;;S-1-5-21-1-2-3-1001)'
const TIGHT_SDDL = 'D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;S-1-5-21-1-2-3-1001)'

const fakeState = {
  plan: null,
  targetPath: '',
  targetName: '',
  currentAcl: '',
  applyCalls: 0,
  saveCalls: 0,
  calls: [],
  restoreCalls: [],
  grantCalls: [],
}
function setPlan(plan, target) {
  fakeState.plan = plan
  fakeState.targetPath = target
  fakeState.targetName = path.basename(target)
  fakeState.currentAcl = plan.initial ?? LOOSE_SDDL
  fakeState.applyCalls = 0
  fakeState.saveCalls = 0
  fakeState.calls = []
  fakeState.restoreCalls = []
  fakeState.grantCalls = []
}
function fakeError(code = 'ETIMEDOUT') {
  const e = new Error(`fake icacls failed: ${code}`)
  e.code = code
  e.killed = code === 'ETIMEDOUT'
  return e
}
async function fakeIcaclsImpl(file, args) {
  fakeState.calls.push({ file, args: [...args] })
  const plan = fakeState.plan ?? {}

  const saveAt = args.indexOf('/save')
  if (saveAt >= 0) {
    fakeState.saveCalls++
    if ((plan.saveFailAt ?? []).includes(fakeState.saveCalls)) throw fakeError('ETIMEDOUT')
    fs.writeFileSync(args[saveAt + 1], `${fakeState.targetName}\r\n${fakeState.currentAcl}`, 'utf16le')
    return { stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' }
  }

  const restoreAt = args.indexOf('/restore')
  if (restoreAt >= 0) {
    const restoreFile = args[restoreAt + 1]
    let exists = false
    let text = ''
    try {
      exists = fs.existsSync(restoreFile)
      text = exists ? fs.readFileSync(restoreFile, 'utf16le') : ''
    } catch {
      /* 留空 → 后面按 0 文件失败 */
    }
    const rec = { args: [...args], file: restoreFile, exists, text, root: args[0] }
    fakeState.restoreCalls.push(rec)
    if (plan.restore === 'fail') throw fakeError('1300')
    // 模拟真实 icacls：/restore 的目录参数必须是目标父目录，且快照里有该相对名
    if (args[0] !== path.dirname(path.resolve(fakeState.targetPath))) throw fakeError('1300')
    const nl = text.indexOf('\n')
    const name = (nl >= 0 ? text.slice(0, nl) : text).replace(/\r$/, '')
    if (name !== fakeState.targetName) throw fakeError('1300')
    const dacl = (nl >= 0 ? text.slice(nl + 1) : '').replace(/\r/g, '').trim()
    fakeState.currentAcl = dacl
    return { stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' }
  }

  if (args.includes('/inheritance:r')) {
    const step = (plan.applySteps ?? [])[fakeState.applyCalls] ?? { effect: 'none', result: 'fail' }
    fakeState.applyCalls++
    if (step.effect === 'partial') fakeState.currentAcl = PARTIAL_SDDL
    else if (step.effect === 'tight') fakeState.currentAcl = TIGHT_SDDL
    if (step.result === 'fail') throw fakeError('5')
    return { stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' }
  }

  if (args.includes('/grant')) {
    fakeState.grantCalls.push({ args: [...args] })
    if (plan.grant === 'fail') throw fakeError('5')
    return { stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' }
  }

  // 普通 `icacls <target>`（当前 securePathPerms 不走它；promoteIntegrityLevel 会走）
  return { stdout: 'Successfully processed 1 files; Failed processing 0 files', stderr: '' }
}
const fakeExecFile = function () {
  throw new Error('c35 fake: 不支持回调形态（生产实现走 promisify.custom）')
}
fakeExecFile[promisify.custom] = (file, args) => fakeIcaclsImpl(file, args)

let importSeq = 0
async function importWithFake(absPath) {
  childProcDefault.execFile = fakeExecFile
  syncBuiltinESMExports()
  try {
    return await import(pathToFileURL(absPath).href + `?c35fake=${++importSeq}`)
  } finally {
    childProcDefault.execFile = REAL_EXEC_FILE
    syncBuiltinESMExports()
  }
}

async function runScenario(mod, plan, target) {
  setPlan(plan, target)
  let threw = null
  let r = null
  try {
    r = await mod.securePathPerms(target)
  } catch (e) {
    threw = e
  }
  return {
    r,
    threw,
    applyCalls: fakeState.applyCalls,
    saveCalls: fakeState.saveCalls,
    calls: fakeState.calls.map((c) => ({ ...c, args: [...c.args] })),
    restoreCalls: fakeState.restoreCalls.map((c) => ({ ...c, args: [...c.args] })),
    grantCalls: fakeState.grantCalls.map((c) => ({ ...c, args: [...c.args] })),
    finalAcl: fakeState.currentAcl,
  }
}

// ============================================================
// 行为矩阵（真实桩模块与变异模块共用）
// ============================================================
async function behaviorRows(mod, fix) {
  const rows = []
  const add = (name, ok, detail = '') => rows.push({ name, ok, detail })
  const run = (plan, target = fix.dir) => runScenario(mod, plan, target)
  const tempsBefore = listAclTemps()

  // A. apply 非 0 退出、ACL 未变：核实未变，不重试、不回滚
  {
    const a = await run({
      initial: LOOSE_SDDL,
      applySteps: [{ effect: 'none', result: 'fail' }],
    })
    add('A1 apply 失败且回读未变：不抛', a.threw === null,
      a.threw ? String(a.threw?.message ?? a.threw) : '')
    add('A2 apply 失败且回读未变：DEGRADED / icacls-apply-failed',
      a.r?.status === 'degraded' && a.r?.reason === 'icacls-apply-failed', JSON.stringify(a.r))
    add('A3 apply 失败且回读未变：detail.aclChanged=false、readback=unchanged',
      a.r?.detail?.aclChanged === false && a.r?.detail?.readback === 'unchanged',
      JSON.stringify(a.r?.detail))
    add('A4 apply 失败且回读未变：不重试（apply=1）、不调用 /restore',
      a.applyCalls === 1 && a.restoreCalls.length === 0,
      `apply=${a.applyCalls} restore=${a.restoreCalls.length} save=${a.saveCalls}`)
    add('A5 apply 失败且回读未变：最终 ACL 与初始一致',
      a.finalAcl === LOOSE_SDDL, a.finalAcl)
  }

  // B. apply 非 0、部分变化（仍宽松）→ 重试成功
  {
    const b = await run({
      initial: LOOSE_SDDL,
      applySteps: [
        { effect: 'partial', result: 'fail' },
        { effect: 'tight', result: 'ok' },
      ],
    })
    add('B1 部分生效+重试成功：APPLIED（不再报 apply-failed）',
      b.r?.status === 'applied' && b.r?.reason !== 'icacls-apply-failed',
      JSON.stringify(b.r))
    add('B2 部分生效+重试成功：detail 记录 aclChanged/retried/retryApplied',
      b.r?.detail?.aclChanged === true && b.r?.detail?.retried === true &&
        b.r?.detail?.retryApplied === true && b.r?.detail?.readback === 'tight',
      JSON.stringify(b.r?.detail))
    add('B3 部分生效+重试成功：apply=2、无 /restore、最终 ACL=目标',
      b.applyCalls === 2 && b.restoreCalls.length === 0 && b.finalAcl === TIGHT_SDDL,
      `apply=${b.applyCalls} restore=${b.restoreCalls.length} acl=${b.finalAcl}`)
  }

  // C. apply 非 0，但回读发现其实已经完整生效（exit 非 0 不代表没改）
  {
    const c = await run({
      initial: LOOSE_SDDL,
      applySteps: [{ effect: 'tight', result: 'fail' }],
    })
    add('C1 非 0 退出但回读已是目标态：APPLIED + detail.aclChanged=true/retried=false',
      c.r?.status === 'applied' && c.r?.detail?.aclChanged === true &&
        c.r?.detail?.retried === false && c.r?.detail?.readback === 'tight' &&
        c.applyCalls === 1,
      JSON.stringify(c.r))
  }

  // D. 部分变化 → 重试失败 → /restore 快照回滚成功
  {
    const d = await run({
      initial: LOOSE_SDDL,
      applySteps: [
        { effect: 'partial', result: 'fail' },
        { effect: 'partial', result: 'fail' },
      ],
      restore: 'ok',
    })
    add('D1 部分生效+重试失败+回滚成功：DEGRADED / icacls-apply-failed-rolled-back',
      d.r?.status === 'degraded' && d.r?.reason === 'icacls-apply-failed-rolled-back',
      JSON.stringify(d.r))
    add('D2 回滚成功：detail 记录 aclChanged/retried/rollback=ok/restored=true',
      d.r?.detail?.aclChanged === true && d.r?.detail?.retried === true &&
        d.r?.detail?.rollback === 'ok' && d.r?.detail?.restored === true &&
        d.r?.detail?.readback === 'restored',
      JSON.stringify(d.r?.detail))
    const rc = d.restoreCalls[0]
    add('D3 回滚时调用前快照文件仍在且内容为原 ACL，调用后已清理',
      rc !== undefined && rc.exists === true && rc.text.includes(LOOSE_SDDL) &&
        !fs.existsSync(rc.file),
      rc === undefined ? '(没调用 /restore)' : `exists=${rc.exists} hasLoose=${rc.text.includes(LOOSE_SDDL)}`)
    add('D4 /restore 参数为父目录+快照文件',
      rc !== undefined && rc.args[1] === '/restore' &&
        rc.args[0] === path.dirname(path.resolve(fix.dir)) &&
        typeof rc.file === 'string' && rc.file.endsWith('acl.sddl'),
      rc === undefined ? '(没调用 /restore)' : rc.args.join(' '))
    add('D5 回滚后最终 ACL 与调用前一致', d.finalAcl === LOOSE_SDDL, d.finalAcl)
  }

  // E. 部分变化 → 重试失败 → /restore 失败（模拟非提升 token 的 exit 1300）
  {
    const e = await run({
      initial: LOOSE_SDDL,
      applySteps: [
        { effect: 'partial', result: 'fail' },
        { effect: 'partial', result: 'fail' },
      ],
      restore: 'fail',
    })
    add('E1 部分生效+重试失败+回滚失败：DEGRADED / icacls-apply-failed-partial',
      e.r?.status === 'degraded' && e.r?.reason === 'icacls-apply-failed-partial',
      JSON.stringify(e.r))
    add('E2 回滚失败：detail.rollback=failed/restored=false，不谎称未改动',
      e.r?.detail?.rollback === 'failed' && e.r?.detail?.restored === false &&
        e.r?.detail?.aclChanged === true && e.r?.detail?.readback === 'changed',
      JSON.stringify(e.r?.detail))
    add('E3 回滚失败后状态保留部分生效（非原 ACL）',
      e.finalAcl === PARTIAL_SDDL && e.finalAcl !== LOOSE_SDDL, e.finalAcl)
  }

  // F. apply 非 0 且回读失败 → 明确 acl-unknown，不重试不回滚
  {
    const f = await run({
      initial: LOOSE_SDDL,
      applySteps: [{ effect: 'none', result: 'fail' }],
      saveFailAt: [2],
    })
    add('F1 apply 失败且回读失败：DEGRADED / icacls-apply-failed-acl-unknown',
      f.r?.status === 'degraded' && f.r?.reason === 'icacls-apply-failed-acl-unknown',
      JSON.stringify(f.r))
    add('F2 回读失败：detail.aclChanged=null、stage=readback-after-apply，不重试不回滚',
      f.r?.detail?.aclChanged === null &&
        f.r?.detail?.stage === 'readback-after-apply' &&
        f.r?.detail?.readback === 'icacls' &&
        f.applyCalls === 1 && f.restoreCalls.length === 0 &&
        f.r?.detail?.retried === false,
      JSON.stringify(f.r?.detail))
  }
  // F3. 重试后回读失败
  {
    const f3 = await run({
      initial: LOOSE_SDDL,
      applySteps: [
        { effect: 'partial', result: 'fail' },
        { effect: 'partial', result: 'fail' },
      ],
      saveFailAt: [3],
    })
    add('F3 重试后回读失败：DEGRADED / icacls-apply-failed-acl-unknown（stage=readback-after-retry）',
      f3.r?.status === 'degraded' && f3.r?.reason === 'icacls-apply-failed-acl-unknown' &&
        f3.r?.detail?.stage === 'readback-after-retry' &&
        f3.restoreCalls.length === 0,
      JSON.stringify(f3.r))
  }

  // G. 回滚后回读失败 → rollback-unverified（不能当已回滚）
  {
    const g = await run({
      initial: LOOSE_SDDL,
      applySteps: [
        { effect: 'partial', result: 'fail' },
        { effect: 'partial', result: 'fail' },
      ],
      restore: 'ok',
      saveFailAt: [4],
    })
    add('G1 回滚后回读失败：DEGRADED / icacls-apply-failed-rollback-unverified',
      g.r?.status === 'degraded' &&
        g.r?.reason === 'icacls-apply-failed-rollback-unverified',
      JSON.stringify(g.r))
    add('G2 回滚后回读失败：detail.rollback=ok 但 restored=false',
      g.r?.detail?.rollback === 'ok' && g.r?.detail?.restored === false &&
        g.r?.detail?.stage === 'readback-after-rollback',
      JSON.stringify(g.r?.detail))
  }

  // H. 正常成功路径不回归
  {
    const h = await run({
      initial: LOOSE_SDDL,
      applySteps: [{ effect: 'tight', result: 'ok' }],
    })
    add('H1 正常成功路径：APPLIED（不回归）',
      h.r?.status === 'applied' && h.r?.detail === undefined, JSON.stringify(h.r))
    add('H2 正常成功路径：apply=1、/save=2、无 /restore',
      h.applyCalls === 1 && h.saveCalls === 2 && h.restoreCalls.length === 0,
      `apply=${h.applyCalls} save=${h.saveCalls} restore=${h.restoreCalls.length}`)
  }

  // I. 已经是目标 ACL → ALREADY
  {
    const i = await run({ initial: TIGHT_SDDL, applySteps: [] })
    add('I1 初始即收窄：ALREADY，不 apply',
      i.r?.status === 'already' && i.applyCalls === 0 && i.saveCalls === 1,
      JSON.stringify(i.r))
  }

  // J. 初始 ACL 读不到 → icacls-unavailable（既有降级语义）
  {
    const j = await run({ initial: LOOSE_SDDL, saveFailAt: [1] })
    add('J1 初始读取失败：DEGRADED / icacls-unavailable',
      j.r?.status === 'degraded' && j.r?.reason === 'icacls-unavailable' &&
        j.applyCalls === 0,
      JSON.stringify(j.r))
  }

  // K. apply 成功但 verify 失败 → B07 契约
  {
    const k = await run({
      initial: LOOSE_SDDL,
      applySteps: [{ effect: 'tight', result: 'ok' }],
      saveFailAt: [2],
    })
    add('K1 apply 成功但 verify 失败：DEGRADED / icacls-verify-failed（B07 契约）',
      k.r?.status === 'degraded' && k.r?.reason === 'icacls-verify-failed',
      JSON.stringify(k.r))
  }

  // L. 文件目标：apply 参数不带 (OI)(CI)；/restore 用父目录
  {
    const l1 = await run({
      initial: LOOSE_SDDL,
      applySteps: [{ effect: 'none', result: 'fail' }],
    }, fix.file)
    const applyCall = l1.calls.find((c) => c.args.includes('/inheritance:r'))
    const applyArgsStr = applyCall ? applyCall.args.join(' ') : ''
    add('L1 文件目标 apply 参数不带 (OI)(CI)',
      applyCall !== undefined && applyCall.args.includes(`${USER}:F`) &&
        !applyArgsStr.includes('(OI)(CI)'),
      applyArgsStr)
    add('L2 文件目标失败判定：DEGRADED / icacls-apply-failed + detail.targetType=file',
      l1.r?.status === 'degraded' && l1.r?.reason === 'icacls-apply-failed' &&
        l1.r?.detail?.targetType === 'file',
      JSON.stringify(l1.r))
    const l3 = await run({
      initial: LOOSE_SDDL,
      applySteps: [
        { effect: 'partial', result: 'fail' },
        { effect: 'partial', result: 'fail' },
      ],
      restore: 'ok',
    }, fix.file)
    add('L3 文件目标回滚成功：/restore 用父目录，最终 ACL 与调用前一致',
      l3.r?.reason === 'icacls-apply-failed-rolled-back' &&
        l3.r?.detail?.targetType === 'file' &&
        l3.restoreCalls[0]?.root === path.dirname(path.resolve(fix.file)) &&
        l3.finalAcl === LOOSE_SDDL,
      JSON.stringify(l3.r))
  }

  // N. 同目标并发调用：进程内锁必须串行化（第二次应看到已收窄→ALREADY）
  {
    setPlan({ initial: LOOSE_SDDL, applySteps: [{ effect: 'tight', result: 'ok' }] }, fix.dir)
    let c1 = null
    let c2 = null
    let cThrew = null
    try {
      ;[c1, c2] = await Promise.all([
        mod.securePathPerms(fix.dir),
        mod.securePathPerms(fix.dir),
      ])
    } catch (e) {
      cThrew = e
    }
    const statuses = [c1?.status, c2?.status].sort()
    add('N-CONC 同目标并发调用串行化：apply 只发生 1 次，结果 applied+already',
      cThrew === null && fakeState.applyCalls === 1 &&
        statuses[0] === 'already' && statuses[1] === 'applied' &&
        fakeState.currentAcl === TIGHT_SDDL,
      `apply=${fakeState.applyCalls} acl=${fakeState.currentAcl} statuses=${statuses.join(',')}`)
  }

  // 快照临时目录不残留
  {
    const newTemps = listAclTemps().filter((n) => !tempsBefore.includes(n))
    add('N-CLEAN 快照临时目录全部清理（无 dsh-dirperms-acl-* 残留）',
      newTemps.length === 0, newTemps.join(', '))
  }

  return rows
}

// ============================================================
// 主流程
// ============================================================
let TMP = ''
let MUT_ROOT = ''
let FIX = null
let stubMod = null

function cleanup() {
  for (const d of [TMP, MUT_ROOT]) {
    if (typeof d === 'string' && d !== '') {
      try {
        fs.rmSync(d, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

async function main() {
  console.log('\n=== 1. 源码契约与静态守卫（真实 dir-perms.mjs）===\n')

  let realMod = null
  try {
    realMod = await import(pathToFileURL(MOD_PATH).href)
  } catch (e) {
    check('dir-perms.mjs 能被 import', false, `${e?.constructor?.name}: ${e?.message ?? e}`)
    throw e
  }
  check('dir-perms.mjs 能被 import', realMod !== null)
  check('导出 securePathPerms', typeof realMod.securePathPerms === 'function')
  check('导出 canRead（B07 保留）', typeof realMod.canRead === 'function')

  // C35：失败后回读/恢复的标识都在源码（去注释）里
  for (const sym of ['saveAclSnapshot', 'cleanupAclSnapshot', 'readAclState', 'detail', 'readback']) {
    check(`源码含 C35 符号 ${sym}`, CODE.includes(sym))
  }
  for (const reason of [
    'icacls-apply-failed-acl-unknown',
    'icacls-apply-failed-rolled-back',
    'icacls-apply-failed-rollback-unverified',
    'icacls-apply-failed-partial',
  ]) {
    check(`源码含 reason ${reason}`, CODE.includes(reason))
  }
  check('回滚走 /restore 且用目标父目录作参数',
    CODE.includes("'/restore'") && CODE.includes('path.dirname(path.resolve(target))'))
  check('快照在 finally 中清理（成功/失败都不残留）',
    /finally\s*\{\s*cleanupAclSnapshot\(snapshot\)\s*\}/.test(CODE))
  check('同目标并发锁存在且被 securePathPerms 调用',
    CODE.includes('withTargetPermsLock') &&
      /return withTargetPermsLock\(target, \(\) => securePathPermsOnWindows/.test(CODE))
  check('文件/目录紧急授权参数分开（文件不带 (OI)(CI)）',
    CODE.includes('EMERGENCY_GRANT_DIR') && CODE.includes('EMERGENCY_GRANT_FILE') &&
      CODE.includes("'*S-1-5-11:M'"))

  // B07 三点契约回退守卫
  check('B07：宽松判据仍是 SDDL（LOOSE_ACL_SDDL）',
    /const\s+LOOSE_ACL_SDDL\s*=\s*\/;;;\(\?:BU\|S-1-5-32-545/.test(CODE))
  check('B07：verify===null 仍返回 DEGRADED / icacls-verify-failed',
    /if \(verify === null\) \{\s*return \{ status: PERMS_RESULT\.DEGRADED, reason: 'icacls-verify-failed' \}\s*\}/.test(CODE))
  check('B07：仍在用 well-known SID 参数',
    ['*S-1-5-32-545', '*S-1-5-11', '*S-1-1-0', '*S-1-5-18', '*S-1-5-32-544']
      .every((s) => CODE.includes(s)))
  check('B07：canRead 仍真读（openSync+readSync+readdirSync）',
    CODE.includes('openSync') && CODE.includes('readSync') && CODE.includes('readdirSync'))

  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c35-dirperms-'))
  MUT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'c35-mutations-'))
  const targetDir = path.join(TMP, 'mem')
  const targetFile = path.join(TMP, 'mem.db')
  fs.mkdirSync(targetDir)
  fs.writeFileSync(path.join(targetDir, 'sentinel.txt'), 'c35-sentinel\n', 'utf8')
  fs.writeFileSync(targetFile, 'c35-db\n', 'utf8')
  FIX = { dir: targetDir, file: targetFile }

  // 真实 ACL 基线（只读 /save）—— 证明本测试确实没动夹具的真实 ACL
  let realAclBeforeDir = null
  let realAclBeforeFile = null
  let realAclAvailable = false
  if (IS_WIN) {
    realAclBeforeDir = await realIcaclsSave(targetDir, path.join(TMP, 'real-dir-before.sddl'))
    realAclBeforeFile = await realIcaclsSave(targetFile, path.join(TMP, 'real-file-before.sddl'))
    realAclAvailable = realAclBeforeDir !== null && realAclBeforeFile !== null
    check('真实 icacls 可读夹具 ACL（只读 /save）', realAclAvailable)
  } else {
    console.log('  ℹ️ 非 Windows：跳过真实 icacls ACL 前后对比')
  }

  console.log('\n=== 2. 行为矩阵：非 0 退出后的回读 / 重试 / 回滚 / 清理 ===\n')
  stubMod = await importWithFake(MOD_PATH)
  check('打桩模块能被 import（真实源码 + fake execFile）',
    typeof stubMod.securePathPerms === 'function')
  for (const row of await behaviorRows(stubMod, FIX)) check(row.name, row.ok, row.detail)

  // 所有交给假 icacls 的目标参数都必须在临时夹具目录内（不碰真实目录）
  {
    const allCalls = fakeState.calls
    // 注意 fakeState 只保留最后一个场景；用一条独立记录验证全文见下（独立运行一次 A）
    setPlan({ initial: LOOSE_SDDL, applySteps: [{ effect: 'none', result: 'fail' }] }, targetDir)
    await stubMod.securePathPerms(targetDir)
    const targets = fakeState.calls.map((c) => c.args[0])
    const rootTmp = path.resolve(TMP)
    const allInTmp = targets.length > 0 && targets.every((t) =>
      path.resolve(String(t)).toLowerCase().startsWith(rootTmp.toLowerCase()))
    check('本次调用所有 icacls 目标都在临时夹具目录内（未碰真实目录）',
      allInTmp, targets.join(' | '))
  }

  if (IS_WIN && realAclAvailable) {
    const afterDir = await realIcaclsSave(targetDir, path.join(TMP, 'real-dir-after.sddl'))
    const afterFile = await realIcaclsSave(targetFile, path.join(TMP, 'real-file-after.sddl'))
    check('夹具真实 ACL 前后完全一致（本测试未对真实 ACL 做任何变更）',
      afterDir !== null && afterFile !== null &&
        afterDir === realAclBeforeDir && afterFile === realAclBeforeFile,
      afterDir === realAclBeforeDir && afterFile === realAclBeforeFile ? '' : '真实 ACL 文本变了')
  }

  console.log('\n=== 3. 变异自证 M1–M7（临时副本，不碰生产文件）===\n')
  {
    const cases = [
      {
        id: 'M1',
        desc: '删「ACL 未变」核实分支（把未变也当已变去重试）',
        mutate: (src) => replaceOnce(src,
          `  detail.aclChanged = first.acl !== snapshot.acl
  if (!detail.aclChanged) {
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed', { readback: 'unchanged' })
  }
`, ''),
        expect: 'A3 apply 失败且回读未变：detail.aclChanged=false、readback=unchanged',
      },
      {
        id: 'M2',
        desc: 'apply 非 0 直接报 icacls-apply-failed（恢复旧的原子假设）',
        mutate: (src) => replaceOnce(src,
          `    return await recoverAfterApplyFailure(target, snapshot, applyArgs, isDir, log)`,
          `    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-apply-failed' }`),
        expect: 'B1 部分生效+重试成功：APPLIED（不再报 apply-failed）',
      },
      {
        id: 'M3',
        desc: '部分生效后不重试（retry 恒为 null）',
        mutate: (src) => replaceOnce(src,
          `  const retry = await runIcacls(applyArgs)`,
          `  const retry = null`),
        expect: 'B1 部分生效+重试成功：APPLIED（不再报 apply-failed）',
      },
      {
        id: 'M4',
        desc: '重试失败后不做 /restore 回滚（restore 恒为 null）',
        mutate: (src) => replaceOnce(src,
          `  const restore = await runIcacls([restoreRoot, '/restore', snapshot.file, '/C'])`,
          `  const restore = null`),
        expect: 'D1 部分生效+重试失败+回滚成功：DEGRADED / icacls-apply-failed-rolled-back',
      },
      {
        id: 'M5',
        desc: '删「回读失败 → acl-unknown」分支',
        mutate: (src) => replaceOnce(src,
          `  const first = await readAclState(target)
  if (!first.ok) {
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed-acl-unknown', {
      stage: 'readback-after-apply',
      readback: first.stage,
    })
  }
`, `  const first = await readAclState(target)
`),
        expect: 'F1 apply 失败且回读失败：DEGRADED / icacls-apply-failed-acl-unknown',
      },
      {
        id: 'M6',
        desc: '快照清理变成空操作（临时目录残留）',
        mutate: (src) => replaceOnce(src,
          `function cleanupAclSnapshot(snapshot) {
  if (snapshot && typeof snapshot === 'object') cleanupAclDir(snapshot.dir)
}`,
          `function cleanupAclSnapshot(snapshot) {
  void snapshot
}`),
        expect: 'N-CLEAN 快照临时目录全部清理（无 dsh-dirperms-acl-* 残留）',
      },
      {
        id: 'M7',
        desc: 'securePathPerms 不再走同目标串行锁',
        mutate: (src) => replaceOnce(src,
          `  return withTargetPermsLock(target, () => securePathPermsOnWindows(target, user, log))`,
          `  return securePathPermsOnWindows(target, user, log)`),
        expect: 'N-CONC 同目标并发调用串行化：apply 只发生 1 次，结果 applied+already',
      },
    ]

    for (const c of cases) {
      const m = c.mutate(SRC)
      const anchorOk = m.n === 1 && m.src !== SRC
      check(`${c.id} 变异锚点唯一且生效（${c.desc}）`, anchorOk, `锚点匹配 ${m.n} 处`)
      if (!anchorOk) continue

      const dir = path.join(MUT_ROOT, c.id)
      fs.mkdirSync(dir, { recursive: true })
      const mutPath = path.join(dir, 'dir-perms.mjs')
      fs.writeFileSync(mutPath, m.src, 'utf8')
      const chk = runCaptured(['--check', mutPath], { cwd: dir, timeout: 60_000 })
      check(`${c.id} 变异副本 node --check 通过`, chk.status === 0,
        chk.status === null
          ? 'node 没跑起来（status=null）'
          : `${chk.stdout ?? ''}${chk.stderr ?? ''}`.split('\n')[0].slice(0, 160))
      if (chk.status !== 0) continue

      let mut = null
      try {
        mut = await importWithFake(mutPath)
      } catch (e) {
        check(`${c.id} 变异副本能被 import`, false, String(e?.message ?? e))
        continue
      }
      const tempsBefore = listAclTemps()
      let rows = []
      try {
        rows = await behaviorRows(mut, FIX)
      } finally {
        // 变异版可能故意不清理快照目录；跑完必须清掉，避免污染后续/主校验
        cleanupAclTempsAdded(tempsBefore)
      }
      const red = rows.filter((r) => !r.ok)
      check(`${c.id} 至少一条断言变红（${c.desc}）`, red.length >= 1,
        red.length === 0 ? '全绿 = 断言没守住这个变异' : '')
      check(`${c.id} 红的含预期「${c.expect}」`, red.some((r) => r.name === c.expect),
        red.length === 0 ? '(没有红)' : red.map((r) => r.name).join('；'))
    }
  }
}

// ============================================================
// 运行 + 清理 + 收尾校验
// ============================================================
let fatal = null
try {
  await main()
} catch (e) {
  fatal = e
  console.log(`  ❌ 测试自身异常：${e?.stack ?? e}`)
} finally {
  // 如果 M6 之类的变异（或异常）遗留了快照目录，这里一并清掉
  try {
    for (const n of listAclTemps()) {
      fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true })
    }
  } catch {
    /* ignore */
  }
  cleanup()
}

check('临时工作目录已清理（无残留）', TMP === '' || !fs.existsSync(TMP))
check('变异临时目录已清理（无残留）', MUT_ROOT === '' || !fs.existsSync(MUT_ROOT))
check('生产文件 dir-perms.mjs 跑前跑后 SHA256 一致（未被改动）',
  sha256(fs.readFileSync(MOD_PATH)) === BEFORE_HASH, BEFORE_HASH.slice(0, 16))
const mutbakAfter = [
  ...listMutbak(REPO),
  ...listMutbak(SRC_DIR),
  ...listMutbak(HERE),
].sort()
check('没有新增 .mutbak', JSON.stringify(mutbakAfter) === JSON.stringify(MUTBAK_BEFORE),
  `新增=${JSON.stringify(mutbakAfter.filter((x) => !MUTBAK_BEFORE.includes(x)))}`)

console.log('\n────────────────')
if (fatal !== null || fail > 0) {
  console.log(`❌ ${pass} 通过 / ${fail} 失败${fatal !== null ? '（含测试自身异常）' : ''}`)
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
console.log(`✅ 全部通过：${pass} 通过 / 0 失败（M1–M7 变异全红）`)
process.exit(0)
