/**
 * 记忆目录 / 数据库文件的权限收窄（2026-12-04）。
 *
 * ## 为什么需要它
 *
 * 记忆库里存着**全部对话原文**（`archive` 表），而目录的默认权限是
 * Windows 继承出来的：
 *
 *     BUILTIN\Users            : ReadAndExecute   ← 本机任何用户都能读
 *     Authenticated Users      : Modify           ← 本机任何用户都能改
 *
 * 2026-12-04 实测本机 `<记忆根>` 就是这样。
 * 也就是说：**同一台电脑上的其他用户账号可以直接读走全部记忆**。
 *
 * ## 它挡不住什么（写清楚，免得下一个人以为是万能的）
 *
 * NTFS 的 ACL 认的是**用户身份，不是程序身份**（微软文档
 * `mandatory-integrity-control` 写得很直白）。所以以**当前用户身份**运行的
 * 任何程序 —— 恶意 npm 依赖、被投毒的插件、用户自己跑的脚本 ——
 * 仍然能读能改。**这一层只能挡住「同机的其他用户」和「低权限进程」。**
 *
 * 要连「同用户的其他进程」一起挡，只能上条件 ACL / WDAC / AppLocker，
 * 那些要么要管理员权限，要么要原生扩展 —— 与本项目「零依赖、开箱即用」
 * 冲突，明确不做。
 *
 * ## 设计纪律：失败一律降级，绝不阻断
 *
 * 硬约束级别的判据（见 `index.js` 的 `ensureLayout`）：**权限收窄是加固，
 * 不是启动前提**。任何一步失败都只记日志并放行 —— 宁可不加固，
 * 绝不能让插件起不来。这个取舍抄自同生态 `dsh-shiori` 的
 * `degradeOnMkdirFailure: true`（它的注释写明：mkdir 失败不让 apply 失败）。
 *
 * 还有一条更硬的：**改错权限会让插件自己都读不了库**。所以每次都
 * 先记下原 ACL，验证不通过就还原。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const execFileAsync = promisify(execFile)

/** 加固结果，供诊断日志与回归脚本读取。 */
export const PERMS_RESULT = {
  APPLIED: 'applied', // 已收窄
  ALREADY: 'already', // 本来就够严
  SKIPPED: 'skipped', // 平台不支持 / 找不到当前用户
  DEGRADED: 'degraded', // 尝试了但失败，已回滚或维持原状
}

/**
 * 当前用户名（Windows 上给 icacls 用）。
 * 取不到返回 null —— 调用方据此判 DEGRADED，而不是拿一个猜的名字去授权。
 */
function currentUserName() {
  const u = process.env.USERNAME || process.env.USER || ''
  return u.trim() === '' ? null : u.trim()
}

/**
 * 跑一条 icacls，返回 stdout；失败返回 null（**不抛**）。
 * 为什么吞异常：权限操作失败必须降级，不能冒泡打断启动链。
 */
async function runIcacls(args) {
  try {
    const { stdout } = await execFileAsync('icacls', args, {
      windowsHide: true,
      timeout: 10_000,
    })
    return stdout ?? ''
  } catch {
    return null
  }
}

/**
 * 探测「这个路径现在能不能读」。
 *
 * 用作改权限**之后**的验收，也用作改之前的基线。
 * 判据故意选「真的打开并读到一个字节 / 真的列出目录」而不是「exists」或
 * 「statSync」—— 存在但读不了，正是改错权限后的典型形态。
 * 实测（Windows）：`icacls <file> /deny <user>:(RD)` 之后 `statSync` 仍成功，
 * 而 open/read 报 EPERM；目录同理（stat 通过、readdir 报 EPERM）。
 * 拿 stat 当判据等于没验收（B07）。
 *
 * 文件：open → 读 1 字节 → finally 里必定 close；失败一律返回 false、绝不抛出。
 * 目录：readdirSync（能列出条目才算「能读这个目录」）。
 *
 * 导出供回归脚本直接验证（`selfcheck-audit-b07-dir-perms-verify.mjs`）。
 *
 * @param {string} target 文件或目录路径
 * @returns {boolean}
 */
export function canRead(target) {
  let fd = -1
  try {
    const st = statSync(target)
    if (st.isDirectory()) {
      readdirSync(target)
      return true
    }
    fd = openSync(target, 'r')
    readSync(fd, Buffer.alloc(1), 0, 1, 0)
    return true
  } catch {
    return false
  } finally {
    // 成功与失败都要关句柄；关闭失败不改变「能否读」的结论，也不许抛出去
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 「宽松 ACL」的 SDDL 判据（语言无关）。
 *
 * `icacls <target> /save <file>` 写出的 DACL 用 SDDL 表示，well-known 组固化成
 * 两字母缩写（BU = BUILTIN\Users、AU = Authenticated Users、WD = Everyone），
 * **不随 Windows 显示语言变化**；名字解析失败时还可能回落成原始 SID，
 * 所以缩写与原始 SID 两种都认。
 *
 * 为什么不再直接对 `icacls <target>` 的 stdout 匹配英文组名：德/法等本地化系统
 * 会把组名显示成 `VORDEFINIERT\Benutzer` 之类，英文正则匹配不上 →
 * 误判「本来就够严」直接 ALREADY，静默不生效（B07）。
 */
const LOOSE_ACL_SDDL = /;;;(?:BU|S-1-5-32-545|AU|S-1-5-11|WD|S-1-1-0)\)/i

/**
 * 临时 ACL 快照目录清理。失败不影响判定，也不许抛出。
 */
function cleanupAclDir(dir) {
  if (typeof dir !== 'string' || dir === '') return
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败不影响判定，也不许抛 */
  }
}

/** 去掉 BOM / 统一换行 —— 比较「ACL 有没有变」时不让格式差异变成假变化。 */
function normalizeAclText(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
}

/**
 * 用 `icacls <target> /save <file>` 把目标当前 DACL 存成快照。
 *
 * C35：快照不只是拿来判「宽松不宽松」，apply 之前那份还要留到失败时
 * 比较与回滚（`/restore`）。所以本函数**不清理**临时目录 —— 调用方用完
 * 必须调 `cleanupAclSnapshot`，成功/失败路径都要清。
 *
 * @param {string} target 目录或文件
 * @returns {Promise<{ok:true, dir:string, file:string, sddl:string, acl:string, loose:boolean}|{ok:false, stage:string}>}
 */
async function saveAclSnapshot(target) {
  let dir = ''
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-dirperms-acl-'))
  } catch {
    return { ok: false, stage: 'mkdtemp' }
  }
  const file = path.join(dir, 'acl.sddl')
  try {
    const done = await runIcacls([target, '/save', file])
    if (done === null) {
      cleanupAclDir(dir)
      return { ok: false, stage: 'icacls' }
    }
    let sddl = ''
    try {
      // /save 写出的是 UTF-16LE（带 BOM），Node 的 utf16le 解码能正确识别
      sddl = readFileSync(file, 'utf16le')
    } catch {
      cleanupAclDir(dir)
      return { ok: false, stage: 'read' }
    }
    return {
      ok: true,
      dir,
      file,
      sddl,
      acl: normalizeAclText(sddl),
      loose: LOOSE_ACL_SDDL.test(sddl),
    }
  } catch {
    cleanupAclDir(dir)
    return { ok: false, stage: 'unexpected' }
  }
}

/** 清理 `saveAclSnapshot` 建的临时目录；对象形状不对也安静跳过。 */
function cleanupAclSnapshot(snapshot) {
  if (snapshot && typeof snapshot === 'object') cleanupAclDir(snapshot.dir)
}

/**
 * 读一次目标当前 ACL（供失败恢复路径回读用）。
 * @returns {Promise<{ok:true, acl:string, loose:boolean}|{ok:false, stage:string}>}
 */
async function readAclState(target) {
  const snap = await saveAclSnapshot(target)
  if (!snap.ok) return { ok: false, stage: snap.stage }
  const out = { ok: true, acl: snap.acl, loose: snap.loose }
  cleanupAclSnapshot(snap)
  return out
}

/**
 * 用 `icacls <target> /save <file>` 读目标 DACL，判断是否含普通用户组。
 *
 * @param {string} target 目录或文件
 * @returns {Promise<boolean|null>} null = icacls 失败/超时/结果读不到 —— 调用方必须降级
 */
async function hasLooseAcl(target) {
  const snap = await saveAclSnapshot(target)
  if (!snap.ok) return null
  try {
    return snap.loose
  } finally {
    cleanupAclSnapshot(snap)
  }
}

// 紧急恢复可读性的授权（不是回滚到原 ACL —— 目的是别把插件自己锁在门外）。
// R19：只授**当前用户** F。旧实现授 `*S-1-5-11`（Authenticated Users）Modify，
// 在「apply 已收紧、canRead 因外部共享锁短暂失败」时会把普通用户组加回去，
// 反而比调用前更宽松（2026-12-28 实测）。不授 AU/BU/WD。
// 目录用 (OI)(CI)；文件**不能**带 (OI)(CI)：实测文件上带继承标志会产出空 DACL。
const EMERGENCY_GRANT_DIR = (user) => `${user}:(OI)(CI)F`
const EMERGENCY_GRANT_FILE = (user) => `${user}:F`
function emergencyGrantArgs(target, isDir, user) {
  return [target, '/grant', isDir ? EMERGENCY_GRANT_DIR(user) : EMERGENCY_GRANT_FILE(user)]
}

// C35：同一目标的权限操作在进程内串行化。并发的两次 securePathPerms 各自
// 持快照，若交错 apply/重试/回滚会互相覆盖；按解析后的路径排队即可。
const permsLocks = new Map()
function withTargetPermsLock(target, fn) {
  let key = String(target)
  try {
    key = path.resolve(key).toLowerCase()
  } catch {
    /* 解析不了就用原串作 key，至少同串调用仍能串行 */
  }
  const prev = permsLocks.get(key) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  const tail = run.then(() => {}, () => {})
  permsLocks.set(key, tail)
  tail.then(() => {
    if (permsLocks.get(key) === tail) permsLocks.delete(key)
  })
  return run
}

/**
 * 收窄一个路径的权限到「只有当前用户 + 系统」。
 *
 * Windows：`icacls /inheritance:r /grant:r <user>:(OI)(CI)F`
 *   - `/inheritance:r` 去掉所有**继承来的** ACE（这是关键：默认的
 *     `Users` / `Authenticated Users` 就是继承来的）
 *   - `/grant:r` 是「替换」而不是「追加」，避免越加越多
 *
 * POSIX：`chmod 0700`（目录）/ `0600`（文件）
 *   —— 等价于「只有属主可读写」，是 Unix 上最接近 Windows 那套的语义。
 *
 * @param {string} target 目录或文件
 * @param {{ log?: (msg: string, detail?: object) => void }} [opts]
 * @returns {Promise<{status: string, reason?: string}>} 永不同步抛出
 */
export async function securePathPerms(target, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {}

  if (typeof target !== 'string' || target.trim() === '') {
    return { status: PERMS_RESULT.SKIPPED, reason: 'no-target' }
  }

  // ---- POSIX：chmod ----
  if (process.platform !== 'win32') {
    try {
      const st = statSync(target)
      const wantMode = st.isDirectory() ? 0o700 : 0o600
      // 已经是「属主独占」就不动 —— 反复 chmod 没有意义，也少一次写盘
      if ((st.mode & 0o077) === 0) {
        return { status: PERMS_RESULT.ALREADY }
      }
      chmodSync(target, wantMode)
      const after = statSync(target)
      if ((after.mode & 0o077) !== 0) {
        return { status: PERMS_RESULT.DEGRADED, reason: 'chmod-ineffective' }
      }
      log('dir-perms-applied', { platform: 'posix', mode: `0o${wantMode.toString(8)}` })
      return { status: PERMS_RESULT.APPLIED }
    } catch (error) {
      return { status: PERMS_RESULT.DEGRADED, reason: `chmod-failed: ${error?.message ?? error}` }
    }
  }

  // ---- Windows：icacls ----
  const user = currentUserName()
  if (user === null) {
    return { status: PERMS_RESULT.SKIPPED, reason: 'no-current-user' }
  }

  // 同一目标的并发调用在进程内串行化（见 withTargetPermsLock）。
  return withTargetPermsLock(target, () => securePathPermsOnWindows(target, user, log))
}

/**
 * Windows 分支入口：先取调用前 ACL 快照，保证 `finally` 里无论
 * 成功/异常都清理临时快照目录（C35）。
 */
async function securePathPermsOnWindows(target, user, log) {
  const snapshot = await saveAclSnapshot(target)
  if (!snapshot.ok) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-unavailable' }
  }
  try {
    return await securePathPermsWithSnapshot(target, user, log, snapshot)
  } finally {
    cleanupAclSnapshot(snapshot)
  }
}

/**
 * Windows 分支本体（snapshot 由外层持有并在返回后清理）。
 *
 * 保留原有注释与判断顺序（B07 的 verify===null / SID / SDDL 判据均不动），
 * 仅把「读原 ACL」从临时读改成保留快照（C35 失败恢复需要调用前 ACL）。
 */
async function securePathPermsWithSnapshot(target, user, log, snapshot) {
  // 先读原 ACL（`/save` → SDDL，语言无关）并保留快照。读不到就没法安全地改
  // —— 降级（外层已处理）；也拿不到失败时可回滚的基线。
  // 已经是「只有自己 + 系统/管理员」的形态就不必动。
  // 判据见 LOOSE_ACL_SDDL：只认 well-known SID/缩写，不依赖 icacls 的
  // 本地化显示名（B07）。
  if (!snapshot.loose) {
    return { status: PERMS_RESULT.ALREADY }
  }

  const isDir = (() => {
    try {
      return statSync(target).isDirectory()
    } catch {
      return false
    }
  })()

  const inherit = isDir ? '(OI)(CI)' : ''
  const grantArg = `${user}:${inherit}F`
  // ⚠️ `/inheritance:r` 会把**所有**继承来的 ACE 一起去掉，**包括 SYSTEM 和
  //    Administrators**（2026-12-04 实测：收窄后 `Get-Acl` 里只剩当前用户一条）。
  //
  //    这在直觉上像是「更安全」，实际是个隐患：
  //      · 系统备份 / 卷影复制 / 部分杀软与恢复工具以 SYSTEM 身份运作，
  //        没有 SYSTEM 的 ACE 时它们**读不到这个目录** —— 用户的记忆库
  //        可能因此被漏出备份，而**不会有任何报错**；
  //      · 管理员被彻底挡在外面，出问题时连修复都得先夺回所有权。
  //
  //    所以收窄的目标是「去掉**普通用户**」，不是「去掉所有人」：
  //    当前用户 + SYSTEM + Administrators 三条保留。管理员本来就能夺权，
  //    把他们留着的成本是零，收益是「系统工具照常工作」。
  // 参数一律用 well-known SID（`*S-...`）：组名在非英文 Windows 上是本地化的，
  // 写英文组名可能解析失败、静默不生效（B07）。
  const grantSystem = `*S-1-5-18:${inherit}F` // NT AUTHORITY\SYSTEM
  const grantAdmins = `*S-1-5-32-544:${inherit}F` // BUILTIN\Administrators

  // ⚠️ **`/inheritance:r` 只删「继承来的」ACE，删不掉「显式 grant 的」。**
  //
  //    这条是交叉测试实测出来的（2026-12-04）：
  //    给目标目录显式 `icacls /grant "Authenticated Users:(OI)(CI)M"` 之后，
  //    再跑本函数 —— `Users` 与 `Authenticated Users` **仍然留在 ACL 上**。
  //    因为 `/inheritance:r` 改的只是继承标志，显式 ACE 是「本对象的」。
  //
  //    真实场景就长这样：`D:\` 根上那些 `Authenticated Users:(M)` 是**继承**的
  //    （`/inheritance:r` 能删）；但用户若在别处手工授权过目标目录，
  //    或是从某个已授权的父目录移动过来，ACE 就变成显式的那一份 —— 删不掉。
  //
  //    怎么办：**显式 `/remove:g` 把这三类普通用户组逐个摘掉**，
  //    再 `/grant:r` 重设。顺序无所谓（icacls 一次调用里按序执行），
  //    但「删」与「加」必须在**同一次调用**里 —— 分两次的话，中间那一刻
  //    目录是「谁都进不去」的状态，若此时进程被杀，用户就真打不开了。
  const removeGroups = [
    '/remove:g',
    '*S-1-5-32-545', // BUILTIN\Users
    '/remove:g',
    '*S-1-5-11', // NT AUTHORITY\Authenticated Users
    '/remove:g',
    '*S-1-1-0', // Everyone
  ]
  const applyArgs = [
    target,
    '/inheritance:r',
    ...removeGroups,
    '/grant:r',
    grantArg,
    '/grant',
    grantSystem,
    '/grant',
    grantAdmins,
  ]
  const done = await runIcacls(applyArgs)

  if (done === null) {
    // ⚠️ C35：icacls 非 0 退出/超时**不等于**「原 ACL 未改动」—— 它可能已
    //    部分应用了前面的操作。必须回读当前 ACL 再决定（见
    //    recoverAfterApplyFailure）：未变才报 icacls-apply-failed，
    //    已变则重试/回滚，并把实际状态与尝试写进 detail。
    return await recoverAfterApplyFailure(target, snapshot, applyArgs, isDir, log, user)
  }

  // 验收 ①：改完必须仍能读。读不了说明把自己锁在外面了。
  if (!canRead(target)) {
    // 紧急授权：只把当前用户 F 授回去，至少保证能用（R19：不再授 AU/BU/WD）。
    // ⚠️ 这里只在「彻底读不了」时才走，且尽量宽松 —— 目的是**恢复可用**，
    //    不是恢复成原始形态（原始形态的具体 ACE 我们没法逐条重建）。
    //    授权对象是当前用户（用户名本地化不适用，保持与 apply 同一写法）；
    //    文件不能带 (OI)(CI)（会产生空 DACL），见 emergencyGrantArgs。
    await runIcacls(emergencyGrantArgs(target, isDir, user))
    return { status: PERMS_RESULT.DEGRADED, reason: 'read-back-failed-rolled-back' }
  }

  // 验收 ②：**必须复查**普通用户组真的没了，复查同样走 `/save` 的 SDDL
  //   （语言无关，见 hasLooseAcl）。
  //   为什么不能只靠「icacls 没报错」：上面那个显式 ACE 的坑就是这样漏过去的 ——
  //   icacls 返回 0，用户组还在，一切看起来成功。这正是本项目反复记的
  //   「不报错但行为错」。复查一次的成本是一次进程调用，值。
  //   ⚠️ verify === null（icacls 失败/超时/读不到 SDDL）**不等于**「组已经没了」：
  //      判不出来就必须报 DEGRADED，不能静默当成功（B07；与 promoteIntegrityLevel
  //      在 verify === null 时返回 DEGRADED 的契约一致）。
  const verify = await hasLooseAcl(target)
  if (verify === null) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-verify-failed' }
  }
  if (verify) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'groups-still-present-after-apply' }
  }

  log('dir-perms-applied', { platform: 'win32', target: isDir ? 'dir' : 'file' })
  return { status: PERMS_RESULT.APPLIED }
}

/**
 * icacls apply 非 0 退出/超时后的恢复（C35）。
 *
 * 旧实现直接返回 `icacls-apply-failed` 并注释「原 ACL 未被改动（icacls 是
 * 原子应用）」—— 这是错的：icacls 一次带多个操作时可能已经执行了一部分
 * 才失败/被杀掉。所以这里必须先回读当前 ACL，按实际状态处理：
 *
 *   1. 回读失败 → `icacls-apply-failed-acl-unknown`（不知道有没有变，绝不
 *      谎称「未改动」）。
 *   2. 回读与调用前快照一致 → `icacls-apply-failed`（这次是**核实过**未变）。
 *   3. 已变且已经达到目标形态（无宽松组且仍可读）→ APPLIED（如实带 detail）。
 *   4. 已变但未达标 → 重试同一 apply 命令一次；重试后仍不达标 → 用调用前
 *      快照 `icacls <父目录> /restore <快照文件> /C` 尽力回滚。
 *      ⚠️ `/restore` 需要 SeRestorePrivilege，非提升进程会 exit 1300 ——
 *      回滚失败时如实报 `icacls-apply-failed-partial` / `...rollback-unverified`，
 *      不谎称已还原。
 *
 * 任何一步「读不了」→ 紧急授权保证可用，沿用既有的
 * `read-back-failed-rolled-back` 语义；每个返回都带可审计的 detail
 * （是否变化、是否重试、回滚结果）。
 */
async function recoverAfterApplyFailure(target, snapshot, applyArgs, isDir, log, user) {
  const detail = {
    targetType: isDir ? 'dir' : 'file',
    applyArgs: [...applyArgs],
    applyExit: 'non-zero-or-timeout',
    aclChanged: null,
    retried: false,
    retryApplied: false,
    rollback: 'not-needed',
    restored: false,
  }
  const finish = (status, reason, extra) => ({
    status,
    ...(reason ? { reason } : {}),
    detail: { ...detail, ...(extra ?? {}) },
  })

  const first = await readAclState(target)
  if (!first.ok) {
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed-acl-unknown', {
      stage: 'readback-after-apply',
      readback: first.stage,
    })
  }
  detail.aclChanged = first.acl !== snapshot.acl
  if (!detail.aclChanged) {
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed', { readback: 'unchanged' })
  }

  // 虽然退出非 0，但回读显示已经是目标形态（无宽松组且可读）——按实际状态报
  if (!first.loose && canRead(target)) {
    log('dir-perms-applied', {
      platform: 'win32',
      target: isDir ? 'dir' : 'file',
      recovered: 'readback',
    })
    return finish(PERMS_RESULT.APPLIED, '', { readback: 'tight' })
  }

  // 已部分生效：重试一次同一 apply 命令
  detail.retried = true
  const retry = await runIcacls(applyArgs)
  detail.retryApplied = retry !== null

  if (!canRead(target)) {
    await runIcacls(emergencyGrantArgs(target, isDir, user))
    return finish(PERMS_RESULT.DEGRADED, 'read-back-failed-rolled-back', {
      stage: 'after-retry',
      canRead: false,
    })
  }

  const second = await readAclState(target)
  if (!second.ok) {
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed-acl-unknown', {
      stage: 'readback-after-retry',
      readback: second.stage,
    })
  }
  if (second.acl === snapshot.acl) {
    detail.restored = true
    detail.rollback = 'retry-restored'
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed', { readback: 'restored' })
  }
  if (!second.loose) {
    log('dir-perms-applied', { platform: 'win32', target: isDir ? 'dir' : 'file', recovered: 'retry' })
    return finish(PERMS_RESULT.APPLIED, '', { readback: 'tight' })
  }

  // 重试后仍未达标：用调用前快照尽力回滚到「调用前 ACL」。
  // `/restore` 的目录参数是**目标的父目录**（快照文件里记的是相对名）。
  // 非提升进程没有 SeRestorePrivilege 时该命令恒失败 —— 所以必须回读确认。
  const restoreRoot = path.dirname(path.resolve(target))
  const restore = await runIcacls([restoreRoot, '/restore', snapshot.file, '/C'])
  detail.rollback = restore === null ? 'failed' : 'ok'

  if (!canRead(target)) {
    await runIcacls(emergencyGrantArgs(target, isDir, user))
    return finish(PERMS_RESULT.DEGRADED, 'read-back-failed-rolled-back', {
      stage: 'after-rollback',
      canRead: false,
    })
  }

  const third = await readAclState(target)
  if (!third.ok) {
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed-rollback-unverified', {
      stage: 'readback-after-rollback',
      readback: third.stage,
    })
  }
  if (third.acl === snapshot.acl) {
    detail.restored = true
    return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed-rolled-back', { readback: 'restored' })
  }
  return finish(PERMS_RESULT.DEGRADED, 'icacls-apply-failed-partial', {
    readback: 'changed',
    restored: false,
  })
}

/**
 * 把 icacls 的输出文本解析成完整性级别（纯函数，2026-12-14 从
 * `readIntegrityLevel` 与 `promoteIntegrityLevel` 的复查路径里抽出）。
 *
 * 返回三态：
 *   `'medium'` —— 判定当前是 Medium 完整性级别
 *   `'low'`    —— 判定当前是 Low 完整性级别
 *   `null`     —— 判定不出（空串 / 非字符串 / 其他级别 / 形态认不出）
 *
 * ## 双判据：同时认两种形态（先英文文案、后完整性 SID）
 *
 *   ① 英文文案：`Mandatory Label\Medium Mandatory Level` 这一行。
 *      2026-12-14 实测：本机 zh-CN（SystemLocale = zh-CN）下 icacls 输出
 *      **仍是这份英文** —— 完整性级别的显示文案在 Windows 各语言版本上
 *      都不本地化。这是现状判据，本机今天走的就是它。
 *   ② 完整性 SID 兜底：`S-1-16-8192` = Medium、`S-1-16-4096` = Low。
 *      兜的是「标签名解析失败时 icacls 直接显示原始 SID」的真实形态 ——
 *      同日实测真实输出里就有一行无主 ACE（`S-1-4-886224157-...`）以 SID
 *      显示。SID 是完整性级别的权威形式，将来文案形态无论怎么变都兜得住。
 *
 * ## 语义红线（与抽出前的实现一字不差，不许变）
 *
 *   · Medium 先判、Low 后判（抽出前就是这个顺序）；
 *   · 认不出的形态（例如假想中的纯本地化文案「强制标签\中完整性级别」）
 *     一律返回 `null` —— 宁可让复查走 DEGRADED、多跑一次 set（写入不受
 *     影响，`/setintegritylevel` 无条件幂等），**绝不把认不出的输出误判成
 *     medium**；
 *   · SID 匹配带 `\b` 边界：`S-1-16-8192` 不许命中 `S-1-16-12288`
 *     （High）之类的相邻串。
 *
 * 合成样本单测与故障注入见 `_dbpreview/selfcheck-script-integrity.mjs` ⑦⑧ 段。
 *
 * @param {string} text icacls `<target>` 的 stdout（或任何待判定文本）
 * @returns {'medium'|'low'|null}
 */
export function parseIntegrityOutput(text) {
  if (typeof text !== 'string' || text === '') return null
  if (/Mandatory Label\\Medium/i.test(text) || /\bS-1-16-8192\b/i.test(text)) return 'medium'
  if (/Mandatory Label\\Low/i.test(text) || /\bS-1-16-4096\b/i.test(text)) return 'low'
  return null
}

/**
 * 把**脚本文件**的完整性级别（IL）抬到 Medium（2026-12-13）。
 *
 * ## 守的那个 bug
 *
 * DSH 的 Windows 沙箱在给工作区授权时会顺手给目录打 **Low 完整性标签**
 * （`app.asar` 里 `dsh-sandbox-windows-acl/acl` 的 `buildLowLabelAcl`），
 * 其下所有文件都继承 `Low(I)`。而 **Windows PowerShell 5.1 把 Low IL 的文件
 * 视为不可信位置**：在 `RemoteSigned` 策略下拒绝执行*任何未签名脚本*，
 * 报 `The file ... is not digitally signed`。
 *
 * 后果不是「脚本报个小错」：`log.ps1` 就是写记忆的主通道 ——
 * 它跑不起来 = 该工作区的流水一条都写不进去（硬约束 15：按数据丢失对待）。
 *
 * ## 实测（2026-12-13，PS 5.1.26100 / 5.1 的 `RemoteSigned`）
 *
 * | 文件 IL | 结果 |
 * |---|---|
 * | 继承 Low `(I)(NW)` | ❌ not digitally signed |
 * | 显式 Medium `(NW)` | ✅ 正常执行 |
 * | Medium 后覆写同一路径 | ✅ 仍为 Medium |
 * | 删除后重建 | ⚠️ 回落 Low —— 所以**每次写完都要重新抬** |
 * | 目录再次 `(OI)(CI)Low` | ✅ 显式 Medium **不被覆盖**（只影响新文件/无标签文件） |
 *
 * ## 为什么抬 IL 而不是 `.cmd` 包装器（被否决的方案）
 *
 * 包装器也能绕开（`.cmd` 不受 PowerShell 执行策略管辖），但实测
 * **它会吞掉正文里的双引号**：`他说"你好"就走了` → `他说你好就走了`。
 * 对记忆插件来说这是**内容损坏**，比跑不起来更坏。抬 IL 没有这个副作用，
 * 而且不需要改 `policy.md` 里既有的 `& .\log.ps1` 调用写法。
 *
 * ## 安全性：这不放松沙箱
 *
 * 标签是「对象自身的完整性级别」。抬到 Medium 后：
 *   · Low 进程**仍可读**（read-down 允许），
 *   · Low 进程**更不能写**（write-up 依旧被拒）。
 * 也就是说它把一个「可被低权限进程改写」的文件变成了「低权限进程只能读」，
 * 方向上更严，不是更松。脚本本身也不含任何机密。
 *
 * ## 纪律：失败一律降级，绝不阻断
 *
 * 与 `securePathPerms` 同一条契约：抬不上去只记日志放行 ——
 * 不能因为加固失败就让会话创建失败（调用点在 `agent/created` 里）。
 *
 * @param {string} target 脚本文件绝对路径
 * @param {{ log?: (msg: string, detail?: object) => void }} [opts]
 * @returns {Promise<{status: string, reason?: string}>} 永不抛出
 */
export async function promoteIntegrityLevel(target, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {}

  if (process.platform !== 'win32') {
    return { status: PERMS_RESULT.SKIPPED, reason: 'not-windows' }
  }
  if (typeof target !== 'string' || target.trim() === '') {
    return { status: PERMS_RESULT.SKIPPED, reason: 'no-target' }
  }
  if (!canRead(target)) {
    // 文件不存在（或读不到）就没什么可抬的。这不算失败。
    return { status: PERMS_RESULT.SKIPPED, reason: 'target-missing' }
  }

  // ⚠️ 不做「先读 IL 再决定要不要设」的优化 —— 理由是**调用数**，不是语言：
  //    先读再设 = 读 1 次 +（不是 Medium 时）设 1 次 + 复查 1 次，最多 3 次
  //    icacls；直接设 + 复查恒为 2 次。设置幂等无害，少一次进程调用，
  //    还少一层「读判据漂移 → 跳过设置」的风险面。
  //    （历史：这里原注释写的是「icacls 输出随系统语言变，拿它当判据会在
  //    非英文系统上静默失效」——2026-12-14 实测不成立：zh-CN 下输出仍是
  //    英文，且该文案各语言 Windows 都不本地化。判据可靠性问题已由
  //    parseIntegrityOutput 的双判据（英文文案 + 完整性 SID）解决，
  //    本注释只保留调用数与幂等的理由，不再与实现自相矛盾。）
  await runIcacls([target, '/setintegritylevel', 'Medium'])

  const verify = await runIcacls([target])
  if (verify === null) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-unavailable' }
  }

  // 复查只认「判定出 Medium」，不认「没出现 Low」——
  // 后者在判据认不出输出形态时会恒真，等于没检查。
  // 判据本体在 parseIntegrityOutput（英文文案 + 完整性 SID 双形态）。
  if (parseIntegrityOutput(verify) === 'medium') {
    log('script-integrity-promoted', { })
    return { status: PERMS_RESULT.APPLIED }
  }
  return { status: PERMS_RESULT.DEGRADED, reason: 'integrity-still-not-medium' }
}

/**
 * 读一个文件当前的完整性级别，返回 `'medium'` / `'low'` / `null`（读不到）。
 * 输出文本 → 级别的判据统一在 `parseIntegrityOutput`（英文文案 + 完整性
 * SID 双形态，2026-12-14 抽出），本函数只负责跑 icacls 与异常降级。
 *
 * ## 为什么要单独做这一步（2026-12-13 实踩，修复一个我自己引入的缺陷）
 *
 * 第一版用**进程内 Set 缓存**「这个路径抬过了」，命中就跳过 `icacls`。
 * 看起来能省一次进程调用，实际是一个**永久失效**的陷阱：
 *
 *   1. 插件抬起 `log.ps1` → 缓存记上 `promoted.add(path)`
 *   2. 外力把它降回 Low（沙箱重新授权 / 用户删了重建 / 别的工具还原）
 *   3. 本进程此后每次 `agent/created` 都命中缓存 → **再也不抬**
 *
 * 实测复现：抬起 → 外力降回 → 第二次调用命中缓存 → IL 仍是 Low，
 * 而日志里那行 `script-integrity-promoted` 早在第 1 步就打过了 ——
 * **日志说谎**，这正是本项目反复记的「不报错但行为错」。
 *
 * 正确判据不是「我抬过」，而是「**现在是不是 Medium**」。
 * 于是改成本函数每次真读一次 IL；只有真在 Medium 时才跳过。
 *
 * 代价是一次 `icacls` 调用（几十毫秒）—— 相比「修复永久失效」可以忽略，
 * 而且只在 `agent/created` 时发生，不是每轮。
 *
 * ## 2026-12-14 C2：execFileSync → execFileAsync（真异步）
 *
 * 本函数在 `agent/created` 路径上**每个会话重启都跑一次**（startup/resume/
 * clear/compact 都触发），而宿主契约会**等完 agent/created 全部监听器才放行
 * 首条消息** —— 同步版等于把一次 icacls 子进程（本机实测 ~26ms）原封不动
 * 加进每个会话的首消息延迟。改异步后 wall time 不变（实测 26.0–27.1ms），
 * 只是**不再阻塞事件循环与监听器**；「每次真读、绝不缓存」的判据一字未动
 * —— 上面那场事故错在「跳过读」，与「怎么等读」无关。
 * 调用方（index.js 的 `promoteScriptIntegrity`）已同步改为 `await`。
 *
 * @returns {Promise<'medium'|'low'|null>} 认不出 / 读不到一律 resolve null，永不 reject
 */
export async function readIntegrityLevel(target) {
  if (process.platform !== 'win32') return null
  if (typeof target !== 'string' || target.trim() === '') return null
  try {
    // 异步跑 icacls（理由见上方 doc）。失败照旧 resolve null，绝不 reject ——
    // 调用方拿 null 会走「宁可多抬一次」的保守路径。
    const { stdout: out } = await execFileAsync('icacls', [target], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    })
    // 解析判据统一在 parseIntegrityOutput（英文文案 + 完整性 SID 双形态）：
    // 三态语义与抽出前一字不差 —— medium 先判、low 后判、认不出 null。
    return parseIntegrityOutput(out)
  } catch {
    return null
  }
}

/**
 * 批量收窄，逐项独立降级。
 *
 * 为什么逐项 try：`memory.db` 收窄失败不应该连累 `-wal` / `-shm`。
 *
 * ⚠️ 入参不是数组时**返回空数组，不抛**（2026-12-04 修）。
 * 原实现直接 `for (const t of targets)`，传 `undefined` / `null` / 数字会抛
 * `TypeError: targets is not iterable`；传**字符串**更隐蔽 —— 字符串可迭代，
 * 于是它被逐字符当成路径去收权限，产出 3 条无意义的 degraded 记录。
 * 这违反本模块的纪律「任何失败都降级，绝不抛出」，也违反了调用点的语义
 *（一次收一批路径）。判据：**契约缺口要在契约层堵住，不要指望调用方永远传对。**
 * 这条有回归守着：`selfcheck-dir-perms.mjs` 第 2/4 段。
 *
 * @param {string[]} targets
 * @param {{ log?: Function }} [opts]
 * @returns {Promise<Array<{target: string, status: string, reason?: string}>>}
 */
export async function securePathPermsMany(targets, opts = {}) {
  // 只接受真数组。字符串/类数组/TypedArray 一律拒 —— 逐字符收权限比抛错更坏。
  if (!Array.isArray(targets)) return []
  const out = []
  for (const t of targets) {
    if (typeof t !== 'string' || t.trim() === '') continue
    try {
      out.push({ target: t, ...(await securePathPerms(t, opts)) })
    } catch (error) {
      // securePathPerms 内部已经全吞了，这里是最后一道 —— 理论上进不来
      out.push({ target: t, status: PERMS_RESULT.DEGRADED, reason: String(error?.message ?? error) })
    }
  }
  return out
}
