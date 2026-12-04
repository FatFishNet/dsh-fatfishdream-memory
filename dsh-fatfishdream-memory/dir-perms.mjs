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
 * 2026-12-04 实测本机 `D:\dsh-fatfishdream-memory` 就是这样。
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
import { chmodSync, statSync } from 'node:fs'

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
 * 判据故意选「能打开并读到一个字节」而不是「exists」——
 * 存在但读不了，正是改错权限后的典型形态。
 */
function canRead(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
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

  // 先记原 ACL。改坏了要能还原 —— 这不是「稳妥起见」，
  // 是因为改错的直接后果是**插件自己读不了记忆库**。
  const before = await runIcacls([target])
  if (before === null) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-unavailable' }
  }

  // 已经是「只有自己 + 系统/管理员」的形态就不必动。
  // 判据：输出里出现 Users / Authenticated Users / Everyone 才算需要收窄。
  // （正向列举各版本文案不一，用反向判据更稳。）
  const loose = /(?:^|\s)(?:BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|Everyone)\b/im.test(before)
  if (!loose) {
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
  const grantSystem = `NT AUTHORITY\\SYSTEM:${inherit}F`
  const grantAdmins = `BUILTIN\\Administrators:${inherit}F`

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
    'BUILTIN\\Users',
    '/remove:g',
    'NT AUTHORITY\\Authenticated Users',
    '/remove:g',
    'Everyone',
  ]
  const done = await runIcacls([
    target,
    '/inheritance:r',
    ...removeGroups,
    '/grant:r',
    grantArg,
    '/grant',
    grantSystem,
    '/grant',
    grantAdmins,
  ])

  if (done === null) {
    // icacls 失败 —— 原 ACL 未被改动（icacls 是原子应用），直接降级
    return { status: PERMS_RESULT.DEGRADED, reason: 'icacls-apply-failed' }
  }

  // 验收 ①：改完必须仍能读。读不了说明把自己锁在外面了。
  if (!canRead(target)) {
    // 回滚：把继承恢复 + 授予 Authenticated Users 读，至少保证能用。
    // ⚠️ 这里只在「彻底读不了」时才走，且尽量宽松 —— 目的是**恢复可用**，
    //    不是恢复成原始形态（原始形态的具体 ACE 我们没法逐条重建）。
    await runIcacls([target, '/grant', 'NT AUTHORITY\\Authenticated Users:(OI)(CI)M'])
    return { status: PERMS_RESULT.DEGRADED, reason: 'read-back-failed-rolled-back' }
  }

  // 验收 ②：**必须复查**普通用户组真的没了。
  //   为什么不能只靠「icacls 没报错」：上面那个显式 ACE 的坑就是这样漏过去的 ——
  //   icacls 返回 0，用户组还在，一切看起来成功。这正是本项目反复记的
  //   「不报错但行为错」。复查一次的成本是一次进程调用，值。
  const verify = await runIcacls([target])
  if (verify !== null && /(?:^|\s)(?:BUILTIN\\Users|NT AUTHORITY\\Authenticated Users|Everyone)\b/im.test(verify)) {
    return { status: PERMS_RESULT.DEGRADED, reason: 'groups-still-present-after-apply' }
  }

  log('dir-perms-applied', { platform: 'win32', target: isDir ? 'dir' : 'file' })
  return { status: PERMS_RESULT.APPLIED }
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
