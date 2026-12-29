/**
 * B07 回归：`dir-perms.mjs` 的三处权限加固缺陷（2026-12-28）。
 *
 * ## 守的三个点（审计清单 B07，前三点）
 *
 *   ① `securePathPerms` 在 `verify === null`（icacls 校验失败/超时）时曾被当成功
 *      报 `APPLIED` → 必须报 `DEGRADED`（与 `promoteIntegrityLevel` 在 verify
 *      读不到时返回 DEGRADED 的契约一致）。
 *   ② `canRead` 只 `statSync`，不证明能读内容 → 改为真正打开读 1 字节（文件）
 *      或 `readdirSync`（目录）并在 finally 里关闭句柄。
 *   ③ 内置组名（BUILTIN\Users / Authenticated Users / Everyone / SYSTEM /
 *      Administrators）用英文字面量传给 icacls，非英文 Windows 可能静默不生效
 *      → 参数改用 well-known SID（`*S-1-5-32-545` 等）；宽松 ACL 检测也改用
 *      `icacls /save` 的 SDDL（`;;;BU)` 等，语言无关），不再匹配英文 stdout。
 *
 * ⚠️ **不在本项范围**：B07 清单行第 4 点「`icacls` 非 0 退出要回读确认是否部分
 * 生效」是 C35 的范围，本脚本只守既有 `icacls-apply-failed` 语义没被本项改坏。
 *
 * ## 怎么测（加载真实源码）
 *
 *   · `canRead` 直接 import 真实模块按行为断言；不可读夹具用
 *     `icacls /deny <user>:(RD)`（Windows）或 `chmod 000`（POSIX），
 *     并先证明基线 `statSync` 成功 —— 旧 stat-only 实现确实会误判成可读。
 *   · `securePathPerms` 的 icacls 失败/超时/正常路径：在**真实源码**上把
 *     `child_process.execFile` 打桩（`syncBuiltinESMExports` 后按新 URL 导入），
 *     精确控制 `/save` 的 SDDL、apply 退出、普通读取；不碰真实 ACL。
 *   · 正常成功路径另用**真实 icacls** 在临时目录跑一遍，确认加固仍生效且幂等。
 *   · 变异自证 M1–M5：把真实源码复制到临时目录改坏再导入，每个变异至少让一条
 *     断言变红（临时副本，不动生产文件、不产生 `.mutbak`）。
 *
 * ## 只碰临时目录
 *
 * 全程只在 `os.tmpdir()` 下建临时目录，绝不碰真实记忆目录、不碰 `memory.db`。
 * 结束校验：临时目录已清理、生产文件 SHA256 前后一致、无新增 `.mutbak`。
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

/** 去掉注释但保留字符串/正则文本（静态检查「代码里是否还有英文组名」用）。 */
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

/** 扫描花括号配对（跳过注释与字符串），用于替换整个函数体。 */
function bracePairs(src) {
  const stack = []
  const pairs = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      if (nl < 0) break
      i = nl
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) break
      i = end + 2
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      const q = c
      i++
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === q) {
          i++
          break
        }
        i++
      }
      continue
    }
    if (c === '{') stack.push(i)
    else if (c === '}') {
      const open = stack.pop()
      if (open !== undefined) pairs.push({ open, close: i })
    }
    i++
  }
  return pairs
}

function replaceOnce(src, from, to) {
  return { src: src.split(from).join(to), n: src.split(from).length - 1 }
}

function replaceFunctionBody(src, name, newBody) {
  const m = src.match(new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`))
  if (!m) return { src, why: `找不到 function ${name}(...) {` }
  const open = m.index + m[0].length - 1
  const p = bracePairs(src).find((x) => x.open === open)
  if (!p) return { src, why: `${name} 的括号配不上` }
  return { src: src.slice(0, open + 1) + newBody + src.slice(p.close), why: '' }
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

// ============================================================
// 真实 icacls 助手（打桩前捕获真实 execFile，生产模块的 real 实例也用它）
// ============================================================
const REAL_EXEC_FILE = childProcDefault.execFile
const realExecFileAsync = promisify(REAL_EXEC_FILE)
async function realIcacls(args) {
  try {
    const { stdout } = await realExecFileAsync('icacls', args, { windowsHide: true, timeout: 10_000 })
    return stdout ?? ''
  } catch {
    return null
  }
}

// ============================================================
// icacls 打桩（通过 child_process 内置 ESM 导出同步，真实源码不改一个字节）
// ============================================================
const LOOSE_SDDL = 'b07\r\nD:AI(A;OICIIO;0x1301bf;;;BU)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;S-1-5-21-1-2-3-1001)'
const TIGHT_SDDL = 'b07\r\nD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;S-1-5-21-1-2-3-1001)'
const LOCALIZED_OUT = [
  'C:\\Temp\\mem VORDEFINIERT\\Benutzer:(I)(OI)(CI)(M)',
  '                    NT-AUTORITÄT\\Authentifizierte Benutzer:(I)(M)',
  '                    Jeder:(I)(OI)(CI)(RX)',
  '',
  'Erfolgreich verarbeitet 1 Dateien; Fehler beim Verarbeiten von 0 Dateien',
].join('\r\n')

const fakeState = { plan: null, saves: 0, plains: 0, calls: [] }
function fakeError(code = 'ETIMEDOUT') {
  const e = new Error(`fake icacls failed: ${code}`)
  e.code = code
  e.killed = code === 'ETIMEDOUT'
  return e
}
async function fakeIcaclsImpl(file, args) {
  fakeState.calls.push({ file, args: [...args] })
  const plan = fakeState.plan ?? {}
  const stdout = plan.stdout ?? 'Successfully processed 1 files; Failed processing 0 files'
  const saveAt = args.indexOf('/save')
  if (saveAt >= 0) {
    const spec = plan.saves?.[fakeState.saves++]
    if (spec === 'fail') throw fakeError('ETIMEDOUT')
    if (spec === 'loose') fs.writeFileSync(args[saveAt + 1], LOOSE_SDDL, 'utf16le')
    else if (spec === 'tight') fs.writeFileSync(args[saveAt + 1], TIGHT_SDDL, 'utf16le')
    else if (typeof spec === 'string') fs.writeFileSync(args[saveAt + 1], spec, 'utf16le')
    else throw new Error('fake plan 缺少 saves 配置')
    return { stdout, stderr: '' }
  }
  if (args.includes('/setintegritylevel')) {
    if (plan.integrityApply === 'fail') throw fakeError()
    return { stdout, stderr: '' }
  }
  if (args.includes('/inheritance:r') || args.includes('/remove:g') || args.includes('/grant:r')) {
    if (plan.apply === 'fail') throw fakeError()
    return { stdout, stderr: '' }
  }
  if (args.includes('/grant')) {
    if (plan.rollback === 'fail') throw fakeError()
    return { stdout, stderr: '' }
  }
  // 普通读取 `icacls <target>`
  const plain = plan.plain?.[fakeState.plains++]
  if (plain === 'fail') throw fakeError()
  return { stdout: plain ?? stdout, stderr: '' }
}
const fakeExecFile = function () {
  throw new Error('b07 fake: 不支持回调形态（生产实现走 promisify.custom）')
}
fakeExecFile[promisify.custom] = (file, args) => fakeIcaclsImpl(file, args)

let importSeq = 0
async function importWithFake(absPath) {
  childProcDefault.execFile = fakeExecFile
  syncBuiltinESMExports()
  try {
    return await import(pathToFileURL(absPath).href + `?b07fake=${++importSeq}`)
  } finally {
    childProcDefault.execFile = REAL_EXEC_FILE
    syncBuiltinESMExports()
  }
}

function setPlan(plan) {
  fakeState.plan = plan
  fakeState.saves = 0
  fakeState.plains = 0
  fakeState.calls = []
}

// ============================================================
// 行为矩阵（真实模块与变异模块共用）
// ============================================================
let FIX = null
let TARGET_DIR = ''

async function secureRows(mod, target) {
  const rows = []
  const add = (name, ok, detail = '') => rows.push({ name, ok, detail })
  const run = async (plan) => {
    setPlan(plan)
    let threw = null
    let r = null
    try {
      r = await mod.securePathPerms(target)
    } catch (e) {
      threw = e
    }
    return { r, threw }
  }

  {
    const { r, threw } = await run({ saves: ['loose', 'fail'] })
    add('verify 超时：不抛', threw === null, threw ? String(threw?.message ?? threw) : '')
    add('verify 超时：status = DEGRADED', r?.status === 'degraded', JSON.stringify(r))
    add('verify 超时：不是 APPLIED', r?.status !== 'applied', JSON.stringify(r))
    add('verify 超时：reason = icacls-verify-failed', r?.reason === 'icacls-verify-failed', String(r?.reason))
  }
  {
    const { r } = await run({ saves: ['loose', 'fail'] })
    add('verify 失败：status = DEGRADED', r?.status === 'degraded', JSON.stringify(r))
  }
  {
    const { r } = await run({ saves: ['fail'] })
    add('读取原 ACL 失败：DEGRADED / icacls-unavailable',
      r?.status === 'degraded' && r?.reason === 'icacls-unavailable', JSON.stringify(r))
  }
  {
    // C35 起 apply 失败后会回读 ACL；第二次 /save 仍返回 loose = 核实 ACL 未变
    const { r } = await run({ saves: ['loose', 'loose'], apply: 'fail' })
    add('apply 失败且回读未变：DEGRADED / icacls-apply-failed（C35 既有语义不动）',
      r?.status === 'degraded' && r?.reason === 'icacls-apply-failed', JSON.stringify(r))
  }
  {
    const { r } = await run({ saves: ['loose', 'loose'] })
    add('verify 仍含宽松组：DEGRADED / groups-still-present-after-apply',
      r?.status === 'degraded' && r?.reason === 'groups-still-present-after-apply', JSON.stringify(r))
  }
  {
    const { r } = await run({ saves: ['loose', 'tight'] })
    add('正常路径：APPLIED', r?.status === 'applied', JSON.stringify(r))
    const applyCall = fakeState.calls.find((c) => c.args.includes('/inheritance:r'))
    const applyArgs = applyCall ? applyCall.args.join(' ') : ''
    add('apply 调用存在', applyCall !== undefined, 'apply 调用没发生')
    add('apply 参数含 *S-1-5-32-545（Users）', applyArgs.includes('*S-1-5-32-545'), applyArgs)
    add('apply 参数含 *S-1-5-11（Authenticated Users）', applyArgs.includes('*S-1-5-11'), applyArgs)
    add('apply 参数含 *S-1-1-0（Everyone）', applyArgs.includes('*S-1-1-0'), applyArgs)
    add('apply 参数含 *S-1-5-18（SYSTEM）', applyArgs.includes('*S-1-5-18'), applyArgs)
    add('apply 参数含 *S-1-5-32-544（Administrators）', applyArgs.includes('*S-1-5-32-544'), applyArgs)
    add('apply 参数不含英文组名',
      !/BUILTIN\\+Users|Authenticated Users|Everyone|BUILTIN\\+Administrators|NT AUTHORITY\\+SYSTEM/i.test(applyArgs),
      applyArgs)
    add('每次调用对象都是 icacls',
      fakeState.calls.every((c) => c.file === 'icacls'),
      fakeState.calls.map((c) => c.file).join(','))
  }
  {
    // 非英文 locale：stdout 是德文组名；检测走 /save 的 SDDL，不能受其影响
    const { r } = await run({
      saves: ['loose', 'tight'],
      stdout: LOCALIZED_OUT,
      plain: [LOCALIZED_OUT, LOCALIZED_OUT],
    })
    add('本地化 stdout 下仍 APPLIED', r?.status === 'applied', JSON.stringify(r))
  }
  {
    const { r } = await run({ saves: ['tight'] })
    add('已收窄（tight SDDL）→ ALREADY', r?.status === 'already', JSON.stringify(r))
  }
  return rows
}

function canReadRows(mod) {
  const rows = []
  const add = (name, ok, detail = '') => rows.push({ name, ok, detail })
  const f = FIX
  add('canRead 正常文件 → true', mod.canRead(f.normalFile) === true, '')
  add('canRead 空文件 → true', mod.canRead(f.emptyFile) === true, '')
  add('canRead 正常目录 → true', mod.canRead(f.normalDir) === true, '')
  add('canRead 不存在的文件 → false', mod.canRead(f.missingFile) === false, '')
  add('canRead 不存在的目录 → false', mod.canRead(f.missingDir) === false, '')
  if (f.unreadableAvailable) {
    add('canRead 不可读文件 → false（stat 能过）', mod.canRead(f.unreadFile) === false, '')
    add('canRead 不可读目录 → false（stat 能过）', mod.canRead(f.unreadDir) === false, '')
  }
  return rows
}

// ============================================================
// 主流程
// ============================================================
let TMP = ''
let MUT_ROOT = ''
const restoreFns = []
let realMod = null
let stubMod = null

async function cleanup() {
  for (const fn of restoreFns.splice(0)) {
    try {
      await fn()
    } catch {
      /* ignore */
    }
  }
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

  try {
    realMod = await import(pathToFileURL(MOD_PATH).href)
  } catch (e) {
    check('dir-perms.mjs 能被 import', false, `${e?.constructor?.name}: ${e?.message ?? e}`)
    throw e
  }
  check('dir-perms.mjs 能被 import', realMod !== null)
  check('导出 securePathPerms', typeof realMod.securePathPerms === 'function')
  check('导出 canRead（供本回归直接验行为）', typeof realMod.canRead === 'function', typeof realMod.canRead)
  check('导出 promoteIntegrityLevel（契约对照）', typeof realMod.promoteIntegrityLevel === 'function')

  // ③ SID：代码（去注释）里不再出现英文组名
  const enGroupRe = /BUILTIN\\+Users|BUILTIN\\+Administrators|NT AUTHORITY\\+Authenticated Users|NT AUTHORITY\\+SYSTEM|(?:^|[^A-Za-z])Everyone(?:[^A-Za-z]|$)/i
  check('代码（去注释）不含英文组名字面量', !enGroupRe.test(CODE),
    (CODE.match(enGroupRe) ?? []).join(', '))
  for (const sid of ['*S-1-5-32-545', '*S-1-5-11', '*S-1-1-0', '*S-1-5-18', '*S-1-5-32-544']) {
    check(`代码使用 well-known SID ${sid}`, CODE.includes(sid))
  }
  // R19：紧急授权只授当前用户 F，不再把 Authenticated Users / Users / Everyone
  // 加回（外部共享锁导致读失败时，旧实现会反向放宽 ACL）。
  const emergencyBlock = (() => {
    const m = CODE.match(
      /const\s+EMERGENCY_GRANT_DIR\s*=[\s\S]*?function\s+emergencyGrantArgs\s*\([^)]*\)\s*\{[\s\S]*?\n\}/,
    )
    return m ? m[0] : ''
  })()
  check('紧急授权只授当前用户 F（目录 (OI)(CI)F / 文件 F），不含 AU/BU/WD SID',
    emergencyBlock !== '' &&
      emergencyBlock.includes('(OI)(CI)F') &&
      emergencyBlock.includes('${user}:F') &&
      !/(?:S-1-5-11|S-1-5-32-545|S-1-1-0)/.test(emergencyBlock) &&
      !/:M\b/.test(emergencyBlock),
    emergencyBlock === '' ? '(紧急授权代码块未定位到)' : emergencyBlock.slice(0, 300))
  check('宽松判据是 SDDL（语言无关），不再对 stdout 匹配英文组名',
    /const\s+LOOSE_ACL_SDDL\s*=\s*\/;;;\(\?:BU\|S-1-5-32-545/.test(CODE))

  // ② canRead 源码：必须有关闭句柄、实读/列目录
  const crBody = (() => {
    const m = SRC.match(/function\s+canRead\s*\([^)]*\)\s*\{/)
    if (!m) return ''
    const open = m.index + m[0].length - 1
    const p = bracePairs(SRC).find((x) => x.open === open)
    return p ? SRC.slice(open, p.close + 1) : ''
  })()
  check('canRead 源码可定位', crBody !== '')
  check('canRead 使用 openSync + readSync（真读1字节）',
    /\bopenSync\s*\(/.test(crBody) && /\breadSync\s*\(/.test(crBody))
  check('canRead 对目录使用 readdirSync', /\breaddirSync\s*\(/.test(crBody))
  check('canRead 在 finally 里 closeSync（不泄漏句柄）',
    /\bfinally\s*\{/.test(crBody) && /\bcloseSync\s*\(/.test(crBody))

  console.log('\n=== 2. canRead 行为：正常可读 / 不可读必须分辨 ===\n')

  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'b07-dirperms-'))
  MUT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'b07-mutations-'))

  check('当前用户名可取（Windows 夹具需要）', !IS_WIN || USER.trim() !== '', USER)

  const normalFile = path.join(TMP, 'normal.txt')
  fs.writeFileSync(normalFile, 'hello b07\n', 'utf8')
  const emptyFile = path.join(TMP, 'empty.txt')
  fs.writeFileSync(emptyFile, '', 'utf8')
  const normalDir = path.join(TMP, 'normal-dir')
  fs.mkdirSync(normalDir)
  const missingFile = path.join(TMP, 'missing.txt')
  const missingDir = path.join(TMP, 'missing-dir')
  const unreadFile = path.join(TMP, 'unread.txt')
  const unreadDir = path.join(TMP, 'unread-dir')
  TARGET_DIR = normalDir

  let unreadableAvailable = false
  if (IS_WIN) {
    fs.writeFileSync(unreadFile, 'secret b07\n', 'utf8')
    fs.mkdirSync(unreadDir)
    fs.writeFileSync(path.join(unreadDir, 'inner.txt'), 'inner\n', 'utf8')
    const a = await realIcacls([unreadFile, '/deny', `${USER}:(RD)`])
    const b = await realIcacls([unreadDir, '/deny', `${USER}:(RD)`])
    restoreFns.push(async () => {
      await realIcacls([unreadFile, '/remove:d', USER])
      await realIcacls([unreadDir, '/remove:d', USER])
    })
    unreadableAvailable = a !== null && b !== null
  } else if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.writeFileSync(unreadFile, 'secret b07\n', 'utf8')
    fs.mkdirSync(unreadDir)
    fs.writeFileSync(path.join(unreadDir, 'inner.txt'), 'inner\n', 'utf8')
    fs.chmodSync(unreadFile, 0o000)
    fs.chmodSync(unreadDir, 0o000)
    restoreFns.push(async () => {
      try {
        fs.chmodSync(unreadFile, 0o644)
      } catch {
        /* ignore */
      }
      try {
        fs.chmodSync(unreadDir, 0o755)
      } catch {
        /* ignore */
      }
    })
    unreadableAvailable = true
  }
  check('能造出不可读夹具（deny RD / chmod 000）', unreadableAvailable, '权限拒绝夹具建不起来')

  if (unreadableAvailable) {
    let statFileOk = true
    let statDirOk = true
    let openThrew = false
    let listThrew = false
    try {
      fs.statSync(unreadFile)
    } catch {
      statFileOk = false
    }
    try {
      fs.statSync(unreadDir)
    } catch {
      statDirOk = false
    }
    try {
      const fd = fs.openSync(unreadFile, 'r')
      fs.closeSync(fd)
    } catch {
      openThrew = true
    }
    try {
      fs.readdirSync(unreadDir)
    } catch {
      listThrew = true
    }
    check('夹具基线：不可读文件 stat 仍成功（旧 statSync 判据会误判可读）', statFileOk)
    check('夹具基线：不可读目录 stat 仍成功', statDirOk)
    check('夹具基线：不可读文件 open 失败', openThrew)
    check('夹具基线：不可读目录 readdir 失败', listThrew)
  }

  FIX = {
    normalFile,
    emptyFile,
    normalDir,
    missingFile,
    missingDir,
    unreadFile,
    unreadDir,
    unreadableAvailable,
  }

  for (const row of canReadRows(realMod)) check(row.name, row.ok, row.detail)
  {
    let threw = null
    let falseOnWeird = false
    try {
      falseOnWeird = realMod.canRead(null) === false && realMod.canRead(undefined) === false
    } catch (e) {
      threw = e
    }
    check('canRead 对 null/undefined 返回 false 且不抛', threw === null && falseOnWeird,
      threw ? String(threw?.message ?? threw) : '')
  }

  console.log('\n=== 3. promoteIntegrityLevel 契约（真实模块）===\n')
  {
    const r = await realMod.promoteIntegrityLevel(missingFile)
    check('promoteIntegrityLevel(缺失目标) → SKIPPED/target-missing（不抛）',
      r?.status === 'skipped' && r?.reason === 'target-missing', JSON.stringify(r))
    if (unreadableAvailable) {
      const r2 = await realMod.promoteIntegrityLevel(unreadFile)
      check('promoteIntegrityLevel(不可读目标) → SKIPPED/target-missing（canRead 收紧后仍一致）',
        r2?.status === 'skipped' && r2?.reason === 'target-missing', JSON.stringify(r2))
    }
  }

  console.log('\n=== 4. securePathPerms 打桩：verify 失败 / SID 参数 / 本地化输出 ===\n')
  if (!IS_WIN) {
    console.log('  ℹ️ 非 Windows：securePathPerms 走 POSIX 分支，icacls 打桩场景不适用')
  } else {
    stubMod = await importWithFake(MOD_PATH)
    check('打桩模块能被 import（真实源码 + fake execFile）', typeof stubMod.securePathPerms === 'function')

    for (const row of await secureRows(stubMod, TARGET_DIR)) check(row.name, row.ok, row.detail)

    // R19：读失败后的紧急授权只授当前用户 F，不得把普通用户组（AU/BU/WD）加回
    if (FIX.unreadableAvailable) {
      setPlan({ saves: ['loose'] })
      let rb = null
      let rbThrew = null
      try {
        rb = await stubMod.securePathPerms(FIX.unreadDir)
      } catch (e) {
        rbThrew = e
      }
      const grants = fakeState.calls.filter((c) => c.args.length === 3 && c.args[1] === '/grant')
      const grantArg = grants.length > 0 ? grants[grants.length - 1].args[2] : ''
      check('R19 读不了 → DEGRADED / read-back-failed-rolled-back',
        rbThrew === null && rb?.status === 'degraded' &&
          rb?.reason === 'read-back-failed-rolled-back',
        rbThrew ? String(rbThrew?.message ?? rbThrew) : JSON.stringify(rb))
      check('R19 紧急授权只授当前用户 F（目录 (OI)(CI)F），不含 AU/BU/WD',
        grants.length === 1 && grantArg === `${USER}:(OI)(CI)F` &&
          !/(?:S-1-5-11|S-1-5-32-545|S-1-1-0)/i.test(grantArg),
        `grants=${JSON.stringify(grants.map((g) => g.args))}`)
    }

    // promoteIntegrityLevel 在 verify 读不到时的契约
    setPlan({ integrityApply: 'ok', plain: ['fail'] })
    let threw = null
    let pr = null
    try {
      pr = await stubMod.promoteIntegrityLevel(normalFile)
    } catch (e) {
      threw = e
    }
    check('stub：promoteIntegrityLevel verify 读不到不抛', threw === null,
      threw ? String(threw?.message ?? threw) : '')
    check('stub：promoteIntegrityLevel verify 读不到 → DEGRADED',
      pr?.status === 'degraded', JSON.stringify(pr))
    check('stub：promoteIntegrityLevel 返回 {status, reason} 且 reason 非空',
      typeof pr?.reason === 'string' && pr.reason !== '', JSON.stringify(pr))
    const setCall = fakeState.calls.find((c) => c.args.includes('/setintegritylevel'))
    check('stub：promoteIntegrityLevel 先设 Medium',
      setCall !== undefined && setCall.args.includes('Medium'),
      setCall ? setCall.args.join(' ') : '(没调用)')

    // 与 securePathPerms 的 verify===null 契约对齐
    setPlan({ saves: ['loose', 'fail'] })
    const secR = await stubMod.securePathPerms(TARGET_DIR)
    setPlan({ integrityApply: 'ok', plain: ['fail'] })
    const promoR = await stubMod.promoteIntegrityLevel(normalFile)
    check('verify 读不到时两者契约一致：均 DEGRADED 且 reason 非空',
      secR?.status === 'degraded' && promoR?.status === 'degraded' &&
        typeof secR?.reason === 'string' && secR.reason !== '' &&
        typeof promoR?.reason === 'string' && promoR.reason !== '',
      `secure=${JSON.stringify(secR)} promote=${JSON.stringify(promoR)}`)
  }

  console.log('\n=== 5. 真实 icacls 正常成功路径（只碰临时目录）===\n')
  if (!IS_WIN) {
    console.log('  ℹ️ 非 Windows：icacls 正常路径不适用')
  } else {
    const base = path.join(TMP, 'real-fixture')
    fs.mkdirSync(base)
    const granted = await realIcacls([base, '/grant', '*S-1-5-32-545:(OI)(CI)M'])
    const child = path.join(base, 'mem')
    fs.mkdirSync(child)
    fs.writeFileSync(path.join(child, 'sentinel.txt'), 'sentinel-b07\n', 'utf8')
    check('真实夹具：父目录授权成功', granted !== null)
    let beforeLoose = false
    if (granted !== null) {
      const saveFile = path.join(TMP, 'real-before.sddl')
      await realIcacls([child, '/save', saveFile])
      try {
        beforeLoose = /;;;(?:BU|S-1-5-32-545)\)/i.test(fs.readFileSync(saveFile, 'utf16le'))
      } catch {
        beforeLoose = false
      }
    }
    check('真实夹具基线：子目录继承 Users（SDDL 含 BU）', beforeLoose)

    let r = null
    let threw = null
    try {
      r = await realMod.securePathPerms(child)
    } catch (e) {
      threw = e
    }
    check('真实 icacls：securePathPerms 不抛', threw === null,
      threw ? String(threw?.message ?? threw) : '')
    check('真实 icacls：正常路径 APPLIED（不是 DEGRADED）', r?.status === 'applied', JSON.stringify(r))
    let canList = false
    let canReadFile = false
    try {
      canList = fs.readdirSync(child).includes('sentinel.txt')
      canReadFile = fs.readFileSync(path.join(child, 'sentinel.txt'), 'utf8') === 'sentinel-b07\n'
    } catch {
      /* 读不了就是失败 */
    }
    check('真实收窄后目录仍可列、文件仍可读', canList && canReadFile)

    const r2 = await realMod.securePathPerms(child)
    check('真实 icacls：第二次调用 → ALREADY（幂等）', r2?.status === 'already', JSON.stringify(r2))

    // 文件目标（memory.db 等）：/save 对文件同样输出 SDDL，成功路径不受影响
    const looseFile = path.join(base, 'mem.db')
    fs.writeFileSync(looseFile, 'db-b07\n', 'utf8')
    let fileLoose = false
    {
      const saveFile = path.join(TMP, 'real-before-file.sddl')
      await realIcacls([looseFile, '/save', saveFile])
      try {
        fileLoose = /;;;(?:BU|S-1-5-32-545)\)/i.test(fs.readFileSync(saveFile, 'utf16le'))
      } catch {
        fileLoose = false
      }
    }
    check('真实夹具基线：文件继承 Users（SDDL 含 BU）', fileLoose)

    let rf1 = null
    let rfThrew = null
    try {
      rf1 = await realMod.securePathPerms(looseFile)
    } catch (e) {
      rfThrew = e
    }
    check('真实 icacls：文件目标不抛', rfThrew === null,
      rfThrew ? String(rfThrew?.message ?? rfThrew) : '')
    check('真实 icacls：文件目标 APPLIED', rf1?.status === 'applied', JSON.stringify(rf1))
    let fileReadable = false
    try {
      fileReadable = fs.readFileSync(looseFile, 'utf8') === 'db-b07\n' && realMod.canRead(looseFile) === true
    } catch {
      /* ignore */
    }
    check('真实收窄后文件仍可读', fileReadable)
    const rf2 = await realMod.securePathPerms(looseFile)
    check('真实 icacls：文件二次调用 → ALREADY（幂等）', rf2?.status === 'already', JSON.stringify(rf2))
  }

  console.log('\n=== 6. 变异自证 M1–M5（临时副本，不碰生产文件）===\n')
  {
    const M3_ANCHORS = [
      [String.raw`    '*S-1-5-32-545', // BUILTIN\Users`, String.raw`    'BUILTIN\\Users',`],
      [String.raw`    '*S-1-5-11', // NT AUTHORITY\Authenticated Users`, String.raw`    'NT AUTHORITY\\Authenticated Users',`],
      [String.raw`    '*S-1-1-0', // Everyone`, String.raw`    'Everyone',`],
    ]

    const cases = [
      {
        id: 'M1',
        needsWin: true,
        desc: 'verify===null 分支被删（恢复「判不出来也当成功」）',
        mutate: (src) =>
          (() => {
            const r = replaceOnce(
              src,
              String.raw`  if (verify === null) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-verify-failed' }
  }
`,
              '',
            )
            return { src: r.src, why: r.n === 1 ? '' : `锚点匹配 ${r.n} 处` }
          })(),
        rows: async (mod) => await secureRows(mod, TARGET_DIR),
        expect: 'verify 超时：status = DEGRADED',
      },
      {
        id: 'M2',
        needsWin: false,
        needsUnreadable: true,
        desc: 'canRead 退回仅 statSync（不读内容/不列目录）',
        mutate: (src) =>
          replaceFunctionBody(
            src,
            'canRead',
            String.raw`
  try {
    statSync(target)
    return true
  } catch {
    return false
  }
`,
          ),
        rows: async (mod) => canReadRows(mod),
        expect: 'canRead 不可读文件 → false（stat 能过）',
      },
      {
        id: 'M3',
        needsWin: true,
        desc: '普通用户组参数从 SID 改回英文组名',
        mutate: (src) => {
          let cur = src
          for (const [from, to] of M3_ANCHORS) {
            const r = replaceOnce(cur, from, to)
            if (r.n !== 1) return { src, why: `锚点匹配 ${r.n} 处：${from.trim()}` }
            cur = r.src
          }
          return { src: cur, why: '' }
        },
        rows: async (mod) => await secureRows(mod, TARGET_DIR),
        expect: 'apply 参数含 *S-1-5-32-545（Users）',
      },
      {
        id: 'M4',
        needsWin: true,
        desc: '宽松检测退回对 icacls stdout 匹配英文组名',
        mutate: (src) =>
          replaceFunctionBody(
            src,
            'hasLooseAcl',
            String.raw`
  const out = await runIcacls([target])
  if (out === null) return null
  return /(?:^|\s)(?:BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|Everyone)\b/im.test(out)
`,
          ),
        rows: async (mod) => await secureRows(mod, TARGET_DIR),
        // 初始宽松检测现在走快照 /save（仍受「本地化 stdout 下仍 APPLIED」守），
        // 本变异把回读检测退回英文 stdout，必须让 verify 路径变红
        expect: 'verify 超时：reason = icacls-verify-failed',
      },
      {
        id: 'M5',
        needsWin: true,
        desc: 'SDDL 判据去掉 BU/AU/WD 缩写（只认原始 SID）',
        mutate: (src) => {
          const r = replaceOnce(
            src,
            String.raw`const LOOSE_ACL_SDDL = /;;;(?:BU|S-1-5-32-545|AU|S-1-5-11|WD|S-1-1-0)\)/i`,
            String.raw`const LOOSE_ACL_SDDL = /;;;(?:S-1-5-32-545|S-1-5-11|S-1-1-0)\)/i`,
          )
          return { src: r.src, why: r.n === 1 ? '' : `锚点匹配 ${r.n} 处` }
        },
        rows: async (mod) => await secureRows(mod, TARGET_DIR),
        expect: '正常路径：APPLIED',
      },
    ]

    for (const c of cases) {
      if (c.needsWin && !IS_WIN) {
        console.log(`  ℹ️ ${c.id} 不适用：非 Windows`)
        continue
      }
      if (c.needsUnreadable && !FIX.unreadableAvailable) {
        console.log(`  ℹ️ ${c.id} 不适用：造不出不可读夹具`)
        continue
      }
      const m = c.mutate(SRC)
      const anchorOk = m.why === '' && m.src !== SRC
      check(`${c.id} 变异锚点唯一且生效（${c.desc}）`, anchorOk, m.why || '变异后源码未变化')
      if (!anchorOk) continue

      const dir = path.join(MUT_ROOT, c.id)
      fs.mkdirSync(dir, { recursive: true })
      const mutPath = path.join(dir, 'dir-perms.mjs')
      fs.writeFileSync(mutPath, m.src, 'utf8')
      const chk = runCaptured(['--check', mutPath], { cwd: dir, timeout: 60000 })
      check(`${c.id} 变异副本 node --check 通过`, chk.status === 0,
        chk.status === null ? 'node 没跑起来（status=null）' : `${chk.stdout ?? ''}${chk.stderr ?? ''}`.split('\n')[0].slice(0, 160))
      if (chk.status !== 0) continue

      let mut = null
      try {
        mut = await importWithFake(mutPath)
      } catch (e) {
        check(`${c.id} 变异副本能被 import`, false, String(e?.message ?? e))
        continue
      }
      const rows = await c.rows(mut)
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
  await cleanup()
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
console.log(`✅ 全部通过：${pass} 通过 / 0 失败（M1–M5 变异全红）`)
process.exit(0)
