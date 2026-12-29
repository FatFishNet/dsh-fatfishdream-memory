/**
 * 工作区清理（scope 物理删除）的**纯逻辑层**（2026-12-12 新增）。
 *
 * ## 为什么单独一个模块
 *
 * 「删掉一个工作区的全部记忆」是本插件里**唯一能物理删除 archive 原文**的入口，
 * 也是不可逆操作。它的正确性几乎全部依赖一批**纯判断**：
 *   - 哪些 scope 不允许删（空 / `__global__` / `all`）
 *   - 行数指纹怎么算（防 TOCTOU）
 *   - 双确认（名字 + 合计行数）怎么校验
 *   - 一次性令牌怎么签发 / 过期 / 作废
 *   - state.json 里哪些项目挂在同一个 scope 上（共用要标红）
 *
 * 这些逻辑如果散落在 `apply` 闭包里，回归脚本只能比对字符串 ——
 * 那种断言在真正该失败时不会红（本项目反复踩过）。抽成纯函数后，
 * `selfcheck-scope-delete.mjs` 可以直接 import 真实实现来跑，
 * 而不是抄一份逻辑。
 *
 * ## 这里**不碰数据库**
 *
 * 真正的删除（备份 → removeFts 逐行删 → 事务 → VACUUM）在 `db-store.mjs`
 * 的 `deleteScope()` 里。本模块只负责「该不该删、删的是不是那个东西」。
 */

import { createHash } from 'node:crypto'

/** 只有设成 `1` 才注册删除路由（平时攻击面为零）。 */
export const SCOPE_DELETE_ENV = 'DSH_MEMORY_ALLOW_SCOPE_DELETE'

/** 武装窗口：从「武装」到「真正删除」的时限。 */
export const SCOPE_DELETE_TTL_MS = 5 * 60 * 1000

/**
 * 解锁窗口：GUI 点【开启删除功能】后，删除路由可用的时限（2026-12-12）。
 * 超时自动回到「关闭」状态，防止忘关后一直敞开。
 */
export const SCOPE_DELETE_UNLOCK_TTL_MS = 10 * 60 * 1000

const GLOBAL_SCOPE = '__global__'

/**
 * 功能开关。默认关（未设 / 设成别的值都算关）。
 * @param {Record<string, string|undefined>} [env]
 */
export function isScopeDeleteEnabled(env = process.env) {
  return String(env?.[SCOPE_DELETE_ENV] ?? '').trim() === '1'
}

/**
 * 不允许删除的 scope。
 *
 * - 空：多半是前端漏传，删空串在 SQL 里会匹配到空 scope 的行
 * - 精确等于 `__global__`：全局规则/偏好是跨项目的，删它会打断所有项目
 *
 * ## 为什么**必须精确匹配、区分大小写**（2026-12-12 用户纠正）
 *
 * `slugify` 只把 `\/:*?"<>|` 与空白换成 `-`，**大小写、点号、括号、各国文字、
 * emoji 都会原样保留**。所以 `All` / `ALL` / `__GLOBAL__` 都可能是**真实工作区名**。
 * 早先为了「安全」把 `all` 和大小写变体一并当保留值，会误伤这些真实工作区 ——
 * 已改回「只认精确的 `__global__`」。删除时真正防误删靠的是双确认（名称 + 合计）
 * 与行数指纹，不靠字符串黑名单。
 *
 * @returns {{forbidden: boolean, reason: string|null}}
 */
export function isForbiddenScope(scope) {
  const s = String(scope ?? '')
  if (s.trim() === '') return { forbidden: true, reason: 'empty' }
  if (s === GLOBAL_SCOPE) return { forbidden: true, reason: 'global' }
  return { forbidden: false, reason: null }
}

/**
 * 避免「真实工作区恰好叫 `__global__`」与保留值撞名（2026-12-12 用户定的方案）。
 *
 * 保留值只认**精确小写** `__global__`；如果某磁盘目录名正好也叫 `__global__`，
 * 注册时把**记忆名（scope）锁成大写 `__GLOBAL__`**，目录名（key/dir）保持不动。
 * 这样两者是不同 scope：全局规则仍在 `__global__`，该工作区在 `__GLOBAL__`，
 * 互不干扰，也不会被「保留值」规则挡住管理。
 */
export function avoidReservedScope(scope) {
  const s = String(scope ?? '')
  return s === GLOBAL_SCOPE ? GLOBAL_SCOPE.toUpperCase() : s
}

/**
 * 行数指纹：sha256(scope, rules, logs, archive[, 行集合范围])。
 *
 * 作用：arm 时算一次、delete 时再算一次。两次不等说明「武装之后库被人动过」
 * （别的会话写了新数据），必须拒绝 —— 否则用户确认的是 100 行，实际删掉 101 行。
 * 这是 TOCTOU（check 与 use 之间数据变了）的防线。
 *
 * ## 为什么把 minId/maxId 也纳入（2026-12-12，审计 M-2）
 *
 * 只算行数时，「删掉 1 行旧数据 + 写入 1 行新数据」总行数不变 → 指纹相同 →
 * 校验通过，而用户看到的范围已经不是他确认的那个了。审计实测可复现。
 *
 * 加上每表的 `minId`/`maxId` 之后，自增 id 一变指纹就变，这类「一进一出」
 * 会被抓住。**代价很小**：这两个值 `snapshotScope` 本来就算好了，不需要额外扫描。
 *
 * 仍然抓不到的：同一范围内「换掉中间某一行、头尾 id 不变」。
 * 那种情况要么加全量内容哈希（每次 arm/delete 各扫一遍，40MB 库不划算），
 * 要么接受 —— 这里选**接受**，因为删除范围仍然**限定在这个 scope 内**，
 * 且有备份，不会波及别的 scope。**这条边界必须写进文档，不要假装它是完美的。**
 *
 * @param {{scope: string, rules: number, logs: number, archive: number,
 *          ranges?: Record<string,{minId:number|null,maxId:number|null}>}} p
 * @returns {string} 64 位十六进制
 */
export function fingerprintScopeCounts({ scope, rules, logs, archive, ranges = null }) {
  const num = (x) => {
    const n = Number(x)
    return Number.isFinite(n) ? n : 0
  }
  // 行数 + 每表 id 范围。ranges 缺省时退化为旧的「只算行数」
  // （老调用点不传也不会炸，但会少一层保护 —— 新代码都应传）。
  const span = (t) => {
    const r = ranges?.[t]
    if (r === null || r === undefined) return null
    const lo = r.minId === null || r.minId === undefined ? null : num(r.minId)
    const hi = r.maxId === null || r.maxId === undefined ? null : num(r.maxId)
    return [lo, hi]
  }
  const canonical = JSON.stringify([
    String(scope ?? ''),
    num(rules),
    num(logs),
    num(archive),
    span('rules'),
    span('logs'),
    span('archive'),
  ])
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * 双确认校验：手输的 scope 名 + **当前合计行数**都要对。
 *
 * 为什么用「合计」而不是「archive」：GUI 卡片上最显眼的是「合计 N 行」，
 * 用户自然会输这个数。早先要用户输 archive 行数（原文层，常为 0），
 * 与看到的总数对不上，实测被用户当成「检测坏了」（2026-12-12 改）。
 *
 * 为什么还要再校验一次名字：GUI 的输入框可能被复用/自动填充，
 * 后端**不信任客户端**，必须按收到的值再判一遍。
 *
 * @param {{scope: string, confirmName: any, confirmCount: any, actualTotalCount: number}} p
 * @returns {{ok: boolean, reason: string|null}}
 */
export function validateDeleteInput({ scope, confirmName, confirmCount, actualTotalCount }) {
  const s = String(scope ?? '').trim()
  const forbidden = isForbiddenScope(s)
  if (forbidden.forbidden) return { ok: false, reason: `不允许删除该 scope：${forbidden.reason}` }
  if (String(confirmName ?? '').trim() !== s) {
    return { ok: false, reason: '确认名称与 scope 不一致' }
  }
  // 只接受「整数」或「纯数字字符串」：
  //   `Number([4])` → 4、`Number(true)` → 1、`Number('4 ')` → 4 这类隐式转换
  //   都不该被当成合法确认（2026-12-12 安全测试发现并加固）。
  let c
  if (typeof confirmCount === 'number') {
    c = confirmCount
  } else if (typeof confirmCount === 'string' && /^[0-9]+$/.test(confirmCount)) {
    c = Number(confirmCount)
  } else {
    return { ok: false, reason: '确认条数必须是整数（不接受数组/布尔/带空格/小数）' }
  }
  if (!Number.isInteger(c) || c < 0) {
    return { ok: false, reason: '确认条数必须是非负整数' }
  }
  if (c !== Number(actualTotalCount)) {
    return { ok: false, reason: `确认条数与当前合计行数不一致（当前 ${actualTotalCount} 行）` }
  }
  return { ok: true, reason: null }
}

/**
 * state.json 里一条项目登记的**有效 scope**。
 *
 * `projects` 的键是**目录名**，条目可带 `.scope`（记忆名）。
 * 缺省 = 跟随键（见 index.js 的 `resolveProjectKey`）。
 *
 * @param {any} entry
 * @param {string} key
 */
export function deriveEffectiveScope(entry, key) {
  const s = entry && typeof entry.scope === 'string' ? entry.scope.trim() : ''
  return s !== '' ? s : String(key ?? '')
}

/**
 * 找出所有「有效 scope === target」的项目登记。
 *
 * 为什么需要：实测 `proj-cn` 的 scope 是 `proj-new`，而 `proj-new` 自己也是
 * `proj-new` —— 两个目录共用同一个 scope。按项目名删会误删两个项目，
 * 所以 GUI 必须按 scope 操作，并把「共用」标红。
 *
 * @param {Record<string, any>} projects
 * @param {string} scope
 * @returns {{keys: string[], dirs: string[], shared: boolean}}
 */
export function collectProjectsForScope(projects, scope) {
  const target = String(scope ?? '')
  const keys = []
  const dirs = []
  for (const [key, entry] of Object.entries(projects ?? {})) {
    if (deriveEffectiveScope(entry, key) !== target) continue
    keys.push(key)
    const dir = entry && typeof entry.dir === 'string' && entry.dir !== '' ? entry.dir : null
    dirs.push(dir ?? key)
  }
  return { keys, dirs, shared: keys.length > 1 }
}

/**
 * 备份文件名：`<YYYYMMDD-HHMMSS>-<scope>-<4位hex>.db`。
 *
 * 时间戳防「同一天删两次覆盖」，随机后缀防「同一秒删两次覆盖」。
 * scope 里**只替换操作系统不允许的字符**（`<>:"/\|?*` 与控制字符），
 * 其余（各国文字、空格、点号、括号、emoji）原样保留，方便在备份目录里认出来；
 * 末尾的点/空格会去掉（Windows 不允许文件名以它们结尾）。
 *
 * @param {{scope: string, now?: Date, rand?: string}} p
 */
export function formatBackupFileName({ scope, now = new Date(), rand }) {
  const p = (n) => String(n).padStart(2, '0')
  const d = now instanceof Date ? now : new Date(now)
  const stamp =
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  const r = String(
    rand ?? Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0'),
  ).slice(0, 8)
  const safe =
    String(scope ?? 'scope')
      .replace(/[<>:"\/\\|?*\u0000-\u001f\u007f]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 80) || 'scope'
  return `${stamp}-${safe}-${r}.db`
}

/**
 * 一次性令牌库（内存态，进程内）。
 *
 * ## 三条纪律
 *   ① **绑定指纹**：arm 时记下当时的三表行数指纹，delete 时要求一致
 *   ② **一次性**：`consume()` 校验通过后立即删除，重放必然失败
 *   ③ **会过期**：超过 TTL 即视为无效（懒过期：check 时才判）
 *
 * @param {{ttlMs?: number, now?: () => number, random?: () => string}} [opts]
 */
export function createTokenStore({ ttlMs = SCOPE_DELETE_TTL_MS, now = () => Date.now(), random } = {}) {
  const tokens = new Map()
  /** 同时在册的令牌上限。正常情况下一个人最多 1~2 个，64 已经极宽。 */
  const MAX_TOKENS = 64

  const gen = () =>
    typeof random === 'function'
      ? String(random())
      : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)

  const check = (token, fingerprint) => {
    const key = String(token ?? '')
    const rec = tokens.get(key)
    if (!rec) return { ok: false, reason: 'no-token' }
    if (now() > rec.expiresAt) {
      tokens.delete(key)
      return { ok: false, reason: 'expired' }
    }
    if (rec.fingerprint !== String(fingerprint ?? '')) {
      return { ok: false, reason: 'fingerprint-mismatch' }
    }
    return { ok: true, reason: null }
  }

  return {
    /** 签发一个绑定指纹的令牌 */
    arm(fingerprint) {
      // 2026-12-12 修（审计 L-2）：先清扫过期项，再限制总量。
      // 原实现只在 check/consume 命中同一 key 时才懒删过期项，
      // 「只 arm 不 consume」会让 Map 无上限增长（审计实测 20 万条常驻）。
      for (const [k, rec] of tokens) {
        if (now() > rec.expiresAt) tokens.delete(k)
      }
      while (tokens.size >= MAX_TOKENS) {
        // Map 按插入顺序迭代 → 第一个就是最旧的
        const oldest = tokens.keys().next().value
        tokens.delete(oldest)
      }
      const token = gen()
      const expiresAt = now() + ttlMs
      tokens.set(token, { fingerprint: String(fingerprint ?? ''), expiresAt })
      return { token, expiresAt, ttlMs }
    },
    /** 只校验、不消耗（供排查用） */
    check,
    /** 校验并在成功时消耗（删除路径必须用它） */
    consume(token, fingerprint) {
      const r = check(token, fingerprint)
      if (r.ok) tokens.delete(String(token ?? ''))
      return r
    },
    size() {
      return tokens.size
    },
    /**
     * 清空全部令牌（2026-12-12 修，审计 L-3）。
     *
     * 关闭删除功能时必须一起清 —— 否则「关闭 → 再开启」之后，
     * 之前签发的令牌在 5 分钟 TTL 内**不用重新武装**就能直接删，
     * 与「每次开启都要重新确认」的安全语义冲突。
     */
    clear() {
      tokens.clear()
    },
  }
}

/**
 * 删除功能的「解锁门」（2026-12-12，用户要求改成页签按钮）。
 *
 * ## 为什么不再强制环境变量
 *
 * 原设计是 `DSH_MEMORY_ALLOW_SCOPE_DELETE=1` 才注册路由——安全，但要改环境变量
 * 再重启，用户实评「太绕」。现在改成：路由**始终注册**，但默认处于「锁定」态，
 * GUI 页签点【开启删除功能】后解锁 **10 分钟**，超时自动回到锁定。
 *
 * ## 安全边界（如实记录）
 *
 * 锁定态下 `arm` / `delete` 直接 403，`status` 只返回 `{locked:true}`。
 * 解锁接口本身是危险路由（要求 `x-dsh-memory-intent: 1`），和 `/purge` 同级：
 * **挡不住本机任意进程**，只防「同源页面误触」。这是便利换来的取舍，已告知用户。
 *
 * 环境变量 `DSH_MEMORY_ALLOW_SCOPE_DELETE=1` 仍可作「启动即解锁」的高级用法。
 *
 * @param {{ttlMs?: number, now?: () => number, initial?: boolean, onLock?: (info: {reason: 'manual'|'timeout'}) => void}} [opts]
 */
export function createUnlockGate({
  ttlMs = SCOPE_DELETE_UNLOCK_TTL_MS,
  now = () => Date.now(),
  initial = false,
  onLock,
} = {}) {
  // Infinity 表示「本进程启动即解锁」（环境变量用法），不会过期
  let until = initial ? Infinity : 0
  let wasUnlocked = Boolean(initial)
  let firingOnLock = false

  /**
   * 关锁跃迁回调（手动 lock / 超时自动锁，审计 C24）。
   * 包 try/catch + 重入保护：回调抛错或回调里再碰 gate，都不能让关锁失效。
   */
  const fireOnLock = (reason) => {
    if (typeof onLock !== 'function' || firingOnLock) return
    firingOnLock = true
    try {
      onLock({ reason })
    } catch {
      // 回调只负责作废旧令牌等善后，异常不得向上抛
    } finally {
      firingOnLock = false
    }
  }

  /**
   * 懒检测「解锁 → 超时自动锁」跃迁：只触发一次 onLock('timeout')。
   * isUnlocked / expiresAt / remainingMs / unlock 都会经过这里，
   * 所以哪怕超时后没有任何请求来查 status，直接 re-unlock 也会先结算这次关锁。
   */
  const syncExpiry = () => {
    const unlocked = now() < until
    if (wasUnlocked && !unlocked) {
      wasUnlocked = false
      fireOnLock('timeout')
    }
    return unlocked
  }

  const isUnlocked = () => syncExpiry()

  return {
    isUnlocked,
    /** 解锁 ttlMs 毫秒，返回到期时间戳（先结算可能已发生的超时关锁） */
    unlock() {
      syncExpiry()
      until = now() + ttlMs
      wasUnlocked = true
      return until
    },
    /** 立即锁定（手动关锁，同步触发 onLock('manual')） */
    lock() {
      until = 0
      wasUnlocked = false
      fireOnLock('manual')
    },
    /** 解锁中返回到期时间戳，否则 null */
    expiresAt() {
      return isUnlocked() ? until : null
    },
    /** 剩余毫秒，锁定中为 0 */
    remainingMs() {
      return isUnlocked() ? Math.max(0, until - now()) : 0
    },
    ttlMs,
  }
}
