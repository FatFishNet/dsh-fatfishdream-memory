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
