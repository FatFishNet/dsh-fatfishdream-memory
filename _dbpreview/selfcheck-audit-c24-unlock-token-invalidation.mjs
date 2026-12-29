/**
 * C24 回归（真实 apply + 真实四路由 + 变异自证）：
 * 任何关锁跃迁（手动 lock / 超时自动锁）都必须作废旧令牌；
 * 重新 unlock 后，旧令牌不得再可用。
 *
 * ## 守的缺陷（C24）
 *
 * `createUnlockGate` 原来 `isUnlocked()` 只判 `now() < until`，超时自动锁没有
 * 回调/代数/清 token 动作；`/unlock` 只有 `lock` 分支调 `scopeDeleteTokens.clear()`。
 * 于是「unlock → arm（在窗口末段）→ 超时自动锁 → re-unlock（不发新 arm）→
 * /delete 带旧令牌」在旧令牌 5 分钟 TTL 尚未到时会被接受并真删，违背
 * `dsh-fatfishdream-memory/README.md`「超时自动锁回，关锁时一并作废已签发的令牌」。
 *
 * ## 怎么测
 *
 * 子进程用假 ctx 真调 `index.js` 的 `apply()`，并真调
 * `/scope/delete/{unlock,status,arm,delete}` 四条路由：
 *   - 真实 `createUnlockGate` + `createTokenStore` 的单元级断言：
 *     手动 lock 清 token、超时自动锁清 token（不依赖 re-unlock）、
 *     onLock 异常/重入不破坏关锁、initial:true（Infinity）永不误锁/误清；
 *   - 路由级：正常 unlock→arm→delete、一次性、跨 scope 指纹不符、
 *     手动 lock→re-unlock 旧令牌被拒、未超时 re-unlock 旧令牌被拒、
 *     ★ unlock→arm（窗口末段）→超时→re-unlock→旧令牌 /delete 被拒且一行未删、
 *     ★ 超时后不查 status 直接 re-unlock 旧令牌也被拒、
 *     全部关锁折腾后正常流程仍能走通。
 *
 * 时间控制：子进程在 `apply()` 完成后仅覆写 `Date.now`（gate 与 token store 的
 * 默认 `now` 都读它），按「窗口末段 arm」推进时钟，保证超时时**旧令牌自身
 * 5 分钟 TTL 尚未过期**（否则测试会因 TTL 过期假绿，测不到 C24）。
 *
 * R08（C24 续）：`syncExpiry` 是懒结算，两条路由原来只在 `readBody` 之前查
 * `isUnlocked()`。新增段 C 用延迟 `readBody` 钩子（在流式读取时推进假时钟）
 * 复现「检查时解锁、body 读完已到期」：断言 `/arm` 与 `/delete` 均 403
 * `reason:'locked'`、`arm` / `deleteScope` 未被调用、令牌未被 consume，
 * 且 `scopeDeleteBusy` 的 `finally` 复位后正常流程不回归。
 *
 * 父进程拿同一套断言在系统临时目录的源码副本上做 5 个变异（M1…M5），
 * 每个变异必须让至少一条行为断言变红；生产源码从头到尾不被变异触碰。
 *
 * 安全边界：进 `apply` 前把 USERPROFILE / HOME / DSH_HOME 指到临时目录；
 * 全部使用临时根与临时库，不碰真实 memory.db 与任何用户数据。
 *
 * 用法：node _dbpreview/selfcheck-audit-c24-unlock-token-invalidation.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const SELF = fileURLToPath(import.meta.url)
const HERE = path.dirname(SELF)
const WORKSPACE = path.resolve(HERE, '..')
const REPO = path.join(WORKSPACE, 'dsh-fatfishdream-memory')
const INDEX = path.join(REPO, 'index.js')
const SCOPE_DELETE = path.join(REPO, 'scope-delete.mjs')
const COPY_FILES = fs
  .readdirSync(REPO)
  .filter((f) => f.endsWith('.mjs') || f === 'index.js' || f === 'package.json')
const SRC = {
  'index.js': fs.readFileSync(INDEX, 'utf8'),
  'scope-delete.mjs': fs.readFileSync(SCOPE_DELETE, 'utf8'),
}
const SRC_SHA = {
  'index.js': createHash('sha256').update(SRC['index.js']).digest('hex'),
  'scope-delete.mjs': createHash('sha256').update(SRC['scope-delete.mjs']).digest('hex'),
}
const RESULT_MARKER = '__C24_RESULT__'
const noop = () => {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeFakeCtx() {
  const routes = []
  const systemPrompt = { context: () => noop, section: () => noop }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => {
      if (typeof factory === 'function') factory()
      return noop
    },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (route) => {
            routes.push(route)
            return noop
          },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) injected.commands = { register: () => noop }
      if (names.includes('agents')) injected.agents = { list: () => [] }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: undefined,
  }
  return { ctx, routes }
}

function makeReq({ method = 'GET', headers = {}, body = undefined, onRead } = {}) {
  const buf = body === undefined
    ? Buffer.alloc(0)
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return {
    method,
    headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1', ...headers },
    async *[Symbol.asyncIterator]() {
      // 供 R08 复现「readBody 期间解锁到期」：钩子在路由 await readBody 的流式读取里执行
      if (onRead) await onRead()
      if (buf.length) yield buf
    },
  }
}

function makeRes() {
  const out = { status: null, headers: null, payload: null }
  return {
    out,
    res: {
      writeHead(status, headers) {
        out.status = status
        out.headers = headers
      },
      end(text) {
        try {
          out.payload = JSON.parse(text)
        } catch {
          out.payload = { raw: String(text) }
        }
      },
    },
  }
}

async function callRoute(route, reqOpts) {
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}

async function waitFor(cond, ms = 10000, step = 25) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (cond()) return true
    await sleep(step)
  }
  return cond()
}

/**
 * 对给定源码路径跑整套 C24 行为断言（真实源码与变异副本共用）。
 * 数据全部种在临时 root 下；reader 用同一份源码副本的 db-store。
 */
async function runSuite(indexPath, workRoot) {
  const results = []
  const eq = (name, ok, detail = '') => {
    results.push({
      name,
      ok: ok === true,
      detail: typeof detail === 'string' ? detail : String(detail ?? ''),
    })
  }
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const dir = path.dirname(indexPath)
  const root = path.join(workRoot, 'root')
  fs.mkdirSync(root, { recursive: true })
  const dbPath = path.join(root, 'memory.db')

  const { createDbStore } = await import(
    `${pathToFileURL(path.join(dir, 'db-store.mjs')).href}?c24db=${tag}`
  )
  const { createUnlockGate, createTokenStore } = await import(
    `${pathToFileURL(path.join(dir, 'scope-delete.mjs')).href}?c24sd=${tag}`
  )

  // ============================================================
  // 段 A：真实 createUnlockGate + createTokenStore 单元级
  // ============================================================
  const MIN = 60 * 1000
  const TTL_GATE = 10 * MIN
  const TTL_TOKEN = 5 * MIN
  let seq = 0
  const nextToken = () => `c24-tok-${++seq}`

  {
    const t = { now: 1_000_000 }
    const reasons = []
    const tokens = createTokenStore({ ttlMs: TTL_TOKEN, now: () => t.now, random: nextToken })
    const gate = createUnlockGate({
      ttlMs: TTL_GATE,
      now: () => t.now,
      onLock: (info) => {
        reasons.push(info.reason)
        tokens.clear()
      },
    })

    // A1 initial:true（Infinity）不误锁、不误清
    const tInit = { now: 1_000_000 }
    const initReasons = []
    // 令牌 TTL 设 Infinity，把「一年后令牌是否还在」完全归因于 gate 有没有误清
    const initTokens = createTokenStore({ ttlMs: Infinity, now: () => tInit.now, random: nextToken })
    const initGate = createUnlockGate({
      initial: true,
      now: () => tInit.now,
      onLock: (info) => {
        initReasons.push(info.reason)
        initTokens.clear()
      },
    })
    const initFp = 'fp-init'
    const initArm = initTokens.arm(initFp)
    tInit.now += 365 * 24 * 60 * MIN // 一年后
    eq(
      'A1: initial:true 一年后仍解锁且 expiresAt=Infinity（不误锁）',
      initGate.isUnlocked() === true && initGate.expiresAt() === Infinity && initGate.remainingMs() > 0,
      `unlocked=${initGate.isUnlocked()} expiresAt=${initGate.expiresAt()}`,
    )
    eq(
      'A2: initial:true 不误触发 onLock、不误清令牌',
      initReasons.length === 0 && initTokens.check(initArm.token, initFp).ok === true,
      `reasons=${JSON.stringify(initReasons)} size=${initTokens.size()}`,
    )

    // A3 手动 lock 作废旧令牌
    gate.unlock()
    const fp = 'fp-A'
    const armedManual = tokens.arm(fp)
    eq('A3: 前置：手动 lock 前令牌可用', tokens.check(armedManual.token, fp).ok === true)
    gate.lock()
    eq(
      'A4: ★ 手动 lock 立即清 token（onLock("manual")）',
      reasons.includes('manual') && tokens.size() === 0 && tokens.check(armedManual.token, fp).reason === 'no-token',
      `reasons=${JSON.stringify(reasons)} size=${tokens.size()}`,
    )

    // A5 超时自动锁作废旧令牌（不依赖 re-unlock / status）
    const t0 = t.now
    gate.unlock()
    t.now = t0 + 9 * MIN // 窗口末段武装：令牌 TTL 到 t0+14min，晚于窗口到期 t0+10min
    const armedTimeout = tokens.arm(fp)
    t.now = t0 + 11 * MIN // 门已超时，令牌自身 TTL 仍有 3 分钟
    const tokenStillFresh = armedTimeout.expiresAt > t.now
    eq('A5: 前置：超时瞬间令牌自身 TTL 未过期（防止 TTL 过期造成的假绿）', tokenStillFresh,
      `tokenExpiresAt=${armedTimeout.expiresAt} now=${t.now}`)
    eq(
      'A6: ★ 超时自动锁在 isUnlocked() 判定时即清 token（无需 re-unlock）',
      gate.isUnlocked() === false &&
        reasons.includes('timeout') &&
        tokens.size() === 0 &&
        tokens.check(armedTimeout.token, fp).reason === 'no-token',
      `unlocked=${gate.isUnlocked()} reasons=${JSON.stringify(reasons)} size=${tokens.size()}`,
    )
    const timeoutCount = reasons.filter((r) => r === 'timeout').length
    gate.isUnlocked()
    gate.expiresAt()
    gate.remainingMs()
    eq(
      'A7: 超时关锁只结算一次 onLock，重复读状态不重入',
      reasons.filter((r) => r === 'timeout').length === timeoutCount,
      `before=${timeoutCount} after=${reasons.filter((r) => r === 'timeout').length}`,
    )
  }

  {
    const t = { now: 5_000_000 }
    const tokens = createTokenStore({ ttlMs: TTL_TOKEN, now: () => t.now, random: nextToken })
    let hits = 0
    // 回调同时抛错与递归访问 gate：关锁仍必须生效，且不死循环
    const gate = createUnlockGate({
      ttlMs: TTL_GATE,
      now: () => t.now,
      onLock: () => {
        hits++
        gate.isUnlocked()
        gate.lock()
        throw new Error('故意的 onLock 异常')
      },
    })
    gate.unlock()
    const fp = 'fp-throw'
    const armed = tokens.arm(fp)
    gate.lock()
    eq(
      'A8: onLock 抛错/重入不影响手动关锁，也不把异常透出',
      gate.isUnlocked() === false && hits === 1 && armed.expiresAt > t.now,
      `unlocked=${gate.isUnlocked()} hits=${hits}`,
    )
  }

  // ============================================================
  // 段 B：真实 apply + 真实 /scope/delete 四路由
  // ============================================================
  const S_MAIN = 'C24Main'
  const S_MANUAL = 'C24Manual'
  const S_EXTEND = 'C24Extend'
  const S_TIMEOUT = 'C24Timeout'
  const S_DIRECT = 'C24Direct'
  const S_FP = 'C24Fingerprint'
  const S_OTHER = 'C24OtherScope'
  const S_FINAL = 'C24Final'
  const S_ARM_EXPIRE = 'C24ArmExpire'
  const S_DEL_EXPIRE = 'C24DelExpire'
  const ALL_SCOPES = [
    S_MAIN, S_MANUAL, S_EXTEND, S_TIMEOUT, S_DIRECT, S_FP, S_OTHER, S_FINAL,
    S_ARM_EXPIRE, S_DEL_EXPIRE,
  ]
  const COUNT_EACH = 2 // 1 rule + 1 log

  // 诊断日志在 root/logs/<localDay>.log；用于证明 arm / deleteScope 没被调用
  const diagLines = () => {
    const dir = path.join(root, 'logs')
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.log'))
      .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/))
      .filter(Boolean)
  }
  const hasDiagAfter = (before, stage, needle) =>
    diagLines().slice(before).some((l) => l.includes(`[${stage}]`) && (!needle || l.includes(needle)))

  const seed = createDbStore(dbPath, {}, () => {})
  try {
    for (const s of ALL_SCOPES) {
      seed.appendProjectNote(s, `rule-${s}`, 'pref')
      seed.appendLog(s, `log-${s}`, { topic: '开发日志' })
    }
  } finally {
    seed.close()
  }
  const snapOf = (scope) => {
    const r = createDbStore(dbPath, {}, () => {})
    try {
      return r.snapshotScope(scope)
    } finally {
      r.close()
    }
  }

  const mod = await import(`${pathToFileURL(indexPath).href}?c24=${tag}`)
  const f = makeFakeCtx()
  let threw = null
  try {
    mod.apply(f.ctx, { root })
  } catch (e) {
    threw = e
  }
  eq('B0: apply 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
  if (threw) return results

  const laid = await waitFor(
    () => fs.existsSync(path.join(root, 'policy.md')) && fs.existsSync(path.join(root, 'state.json')),
  )
  eq('B0: apply 布局初始化完成', laid, fs.readdirSync(root).join(', '))
  if (!laid) return results

  const unlockRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/unlock')
  const statusRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/status')
  const armRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/arm')
  const delRoute = f.routes.find((r) => r.path === '/api/dsh-memory/scope/delete/delete')
  eq(
    'B0: 捕获到真实 unlock / status / arm / delete 四条路由',
    Boolean(unlockRoute && statusRoute && armRoute && delRoute),
    f.routes.map((r) => r.path).join(','),
  )
  if (!unlockRoute || !statusRoute || !armRoute || !delRoute) return results

  const unlock = (body = {}) => callRoute(unlockRoute, { method: 'POST', body })
  const status = () => callRoute(statusRoute, { method: 'GET', body: {} })
  const arm = (scope) => callRoute(armRoute, {
    method: 'POST', body: { scope, confirmName: scope, confirmCount: COUNT_EACH },
  })
  const del = (scope, token) => callRoute(delRoute, {
    method: 'POST', body: { scope, confirmName: scope, confirmCount: COUNT_EACH, token },
  })
  // 延迟 readBody：在路由 await readBody 的流式读取阶段推进假时钟，制造
  // 「前置 isUnlocked() 通过、body 读完时解锁已到期」的跨窗口竞态
  const delayed = (route, body, shiftMs) => callRoute(route, {
    method: 'POST',
    body,
    onRead: async () => {
      await sleep(1)
      shift(shiftMs)
    },
  })

  // 仅覆写 Date.now（gate 与 token store 的默认 now 都读它）；apply 已完成，
  // 后续全是读与 scope 删除，不会被时钟偏移干扰。
  const REAL_NOW = Date.now.bind(Date)
  let clockOffset = 0
  Date.now = () => REAL_NOW() + clockOffset
  const shift = (ms) => { clockOffset += ms }
  try {
    const st0 = await status()
    eq(
      // JSON.stringify 把 Infinity 序列化为 null，因此这里用 locked:false + 列出 scopes 判解锁态；
      // expiresAt===Infinity 由 A1 在真实 gate 对象上直接断言
      'B1: initial:true 启动即解锁（Infinity），未误锁',
      st0.status === 200 &&
        st0.payload?.locked === false &&
        Array.isArray(st0.payload?.scopes) &&
        st0.payload.scopes.length === ALL_SCOPES.length,
      JSON.stringify(st0.payload).slice(0, 200),
    )

    // B2 正常流程 unlock → arm → delete；期间多次 status 不误清令牌
    const main0 = (st0.payload?.scopes ?? []).find((x) => x.scope === S_MAIN)
    const armMain = await arm(S_MAIN)
    await status()
    await status()
    const delMain = await del(S_MAIN, armMain.payload?.token)
    eq(
      'B2: ★ 正常 unlock→arm→delete 在窗口内成功（status 不误清）',
      armMain.status === 200 &&
        typeof armMain.payload?.token === 'string' &&
        delMain.status === 200 &&
        delMain.payload?.ok === true &&
        delMain.payload?.deleted?.rules === 1 &&
        delMain.payload?.deleted?.logs === 1 &&
        snapOf(S_MAIN).total.all === 0,
      `arm=${JSON.stringify(armMain.payload).slice(0, 120)} del=${JSON.stringify(delMain.payload).slice(0, 160)}`,
    )
    eq('B2: 主流程基线 status/arm 指纹同源', Boolean(main0?.fingerprint) && main0.fingerprint === armMain.payload?.fingerprint,
      `status=${main0?.fingerprint} arm=${armMain.payload?.fingerprint}`)
    const replayMain = await del(S_MAIN, armMain.payload?.token)
    eq(
      'B3: 令牌一次性（重放 → 400 no-token）',
      replayMain.status === 400 && replayMain.payload?.reason === 'no-token',
      `status=${replayMain.status} reason=${replayMain.payload?.reason}`,
    )

    // B4 跨 scope 指纹不符仍拒
    const armFp = await arm(S_FP)
    const delOther = await del(S_OTHER, armFp.payload?.token)
    eq(
      'B4: 跨 scope 指纹不符 → 409 fingerprint-mismatch，且一行未删',
      delOther.status === 409 &&
        delOther.payload?.reason === 'fingerprint-mismatch' &&
        snapOf(S_FP).total.all === COUNT_EACH &&
        snapOf(S_OTHER).total.all === COUNT_EACH,
      `status=${delOther.status} reason=${delOther.payload?.reason}`,
    )

    // 把 initial:true 的 Infinity 门切到有限 TTL 模式，便于后续超时测试
    const lock0 = await unlock({ lock: true })
    eq('B5: 前置：手动 lock 成功', lock0.status === 200 && lock0.payload?.locked === true,
      JSON.stringify(lock0.payload))
    const finite = await unlock({})
    eq(
      'B5: 前置：re-unlock 转为有限 TTL（10 分钟）',
      finite.status === 200 &&
        finite.payload?.locked === false &&
        Number.isFinite(finite.payload?.expiresAt) &&
        finite.payload?.ttlMs === 10 * 60 * 1000,
      JSON.stringify(finite.payload),
    )

    // B6 手动 lock → re-unlock → 旧令牌被拒且无删除（M3 守卫）
    const armManual = await arm(S_MANUAL)
    const tManual = armManual.payload?.token
    await unlock({ action: 'lock' })
    const stLocked = await status()
    eq('B6: 前置：lock 后 status 为 locked:true', stLocked.payload?.locked === true,
      JSON.stringify(stLocked.payload))
    const reManual = await unlock({})
    const delManual = await del(S_MANUAL, tManual)
    eq(
      'B6: ★ 手动 lock → re-unlock → 旧令牌 /delete 被拒且无删除',
      reManual.payload?.locked === false &&
        delManual.status === 400 &&
        delManual.payload?.reason === 'no-token' &&
        snapOf(S_MANUAL).total.all === COUNT_EACH,
      `status=${delManual.status} reason=${delManual.payload?.reason} rows=${snapOf(S_MANUAL).total.all}`,
    )

    // B7 未超时的 re-unlock（延长窗口）→ 旧令牌被拒（M2 守卫）
    const armExtend = await arm(S_EXTEND)
    const tExtend = armExtend.payload?.token
    const reExtend = await unlock({})
    const delExtend = await del(S_EXTEND, tExtend)
    eq(
      'B7: ★ 未超时 re-unlock → 旧令牌 /delete 被拒且无删除',
      reExtend.payload?.locked === false &&
        delExtend.status === 400 &&
        delExtend.payload?.reason === 'no-token' &&
        snapOf(S_EXTEND).total.all === COUNT_EACH,
      `status=${delExtend.status} reason=${delExtend.payload?.reason} rows=${snapOf(S_EXTEND).total.all}`,
    )

    // B8 ★ 核心复现：unlock → arm（窗口末段）→ 超时自动锁 → re-unlock → 旧令牌被拒
    const startTimeout = await unlock({})
    shift(9 * MIN) // 仍在 10 分钟窗口内
    const armTimeout = await arm(S_TIMEOUT)
    const tTimeout = armTimeout.payload?.token
    const timeoutExpiresAt = armTimeout.payload?.expiresAt
    shift(2 * MIN) // t0+11min：门超时，令牌自身 TTL 尚有 ~3 分钟
    const stTimeout = await status()
    const reTimeout = await unlock({})
    const freshToken = timeoutExpiresAt > REAL_NOW()
    eq(
      'B8: 前置：超时后旧令牌自身 TTL 仍未过期（防止 TTL 假绿）',
      typeof timeoutExpiresAt === 'number' && freshToken,
      `tokenExpiresAt=${timeoutExpiresAt} now=${REAL_NOW()}`,
    )
    eq('B8: 前置：超时自动锁后 status 报告 locked:true', stTimeout.payload?.locked === true,
      JSON.stringify(stTimeout.payload))
    const delTimeout = await del(S_TIMEOUT, tTimeout)
    eq(
      'B8: ★ unlock→arm→超时→re-unlock→旧令牌 /delete 被拒且无删除',
      reTimeout.payload?.locked === false &&
        delTimeout.status === 400 &&
        delTimeout.payload?.reason === 'no-token' &&
        snapOf(S_TIMEOUT).total.all === COUNT_EACH,
      `status=${delTimeout.status} reason=${delTimeout.payload?.reason} rows=${snapOf(S_TIMEOUT).total.all}`,
    )

    // B9 ★ 超时后不查 status，直接 re-unlock → 旧令牌同样被拒
    const startDirect = await unlock({})
    shift(9 * MIN)
    const armDirect = await arm(S_DIRECT)
    const tDirect = armDirect.payload?.token
    const directExpiresAt = armDirect.payload?.expiresAt
    shift(2 * MIN)
    const reDirect = await unlock({}) // 中间没有 status / arm / delete
    const delDirect = await del(S_DIRECT, tDirect)
    eq(
      'B9: ★ 超时后直接 re-unlock（无 status）→ 旧令牌 /delete 被拒且无删除',
      typeof directExpiresAt === 'number' &&
        directExpiresAt > REAL_NOW() &&
        reDirect.payload?.locked === false &&
        delDirect.status === 400 &&
        delDirect.payload?.reason === 'no-token' &&
        snapOf(S_DIRECT).total.all === COUNT_EACH,
      `status=${delDirect.status} reason=${delDirect.payload?.reason} rows=${snapOf(S_DIRECT).total.all}`,
      )
    void startTimeout
    void startDirect

    // B10 所有关锁折腾后，正常流程仍可完成
    const armFinal = await arm(S_FINAL)
    const delFinal = await del(S_FINAL, armFinal.payload?.token)
    eq(
      'B10: 关锁折腾后正常 unlock→arm→delete 仍成功（无回归）',
      armFinal.status === 200 &&
        delFinal.status === 200 &&
        delFinal.payload?.ok === true &&
        snapOf(S_FINAL).total.all === 0,
      `arm=${armFinal.status} del=${JSON.stringify(delFinal.payload).slice(0, 160)}`,
    )

    // ============================================================
    // 段 C：R08 —— 延迟 readBody 跨解锁到期窗口（两条路由）
    // ============================================================
    // C1 /arm：前置检查时解锁（9min），readBody 期间跳到 11min（门已超时）
    await unlock({})
    shift(9 * MIN)
    const diagBeforeArm = diagLines().length
    const armLate = await delayed(armRoute, {
      scope: S_ARM_EXPIRE, confirmName: S_ARM_EXPIRE, confirmCount: COUNT_EACH,
    }, 2 * MIN)
    eq(
      'C1: ★ /arm 检查时解锁、body 读完已到期 → 403 locked',
      armLate.status === 403 &&
        armLate.payload?.ok === false &&
        armLate.payload?.reason === 'locked',
      `status=${armLate.status} reason=${armLate.payload?.reason}`,
    )
    eq(
      'C2: ★ /arm 403 后未调用 arm（无 scope-delete-armed 诊断）且一行未变',
      !hasDiagAfter(diagBeforeArm, 'scope-delete-armed', S_ARM_EXPIRE) &&
        snapOf(S_ARM_EXPIRE).total.all === COUNT_EACH,
      `rows=${snapOf(S_ARM_EXPIRE).total.all}`,
    )
    eq(
      'C3: ★ /arm 后置 isUnlocked 触发懒结算 onLock("timeout") 清令牌',
      hasDiagAfter(diagBeforeArm, 'scope-delete-tokens-cleared', '"reason":"timeout"'),
      `diagTail=${diagLines().slice(diagBeforeArm).join(' | ').slice(-240)}`,
    )

    // C4 /delete：窗口末段武装（令牌 TTL 5min 尚未到），延迟 readBody 跨过 10min 门
    await unlock({})
    shift(9 * MIN)
    const armDel = await arm(S_DEL_EXPIRE)
    const tokenDel = armDel.payload?.token
    eq('C4: 前置：窗口末段武装成功、令牌自身 TTL 长于即将跨越的到期点',
      armDel.status === 200 &&
        typeof tokenDel === 'string' &&
        armDel.payload?.expiresAt > REAL_NOW() + 2 * MIN,
      `arm=${armDel.status} tokenExpiresAt=${armDel.payload?.expiresAt} now=${REAL_NOW()}`)
    const diagBeforeDel = diagLines().length
    const delLate = await delayed(delRoute, {
      scope: S_DEL_EXPIRE, confirmName: S_DEL_EXPIRE, confirmCount: COUNT_EACH, token: tokenDel,
    }, 2 * MIN)
    eq(
      'C5: ★ /delete 检查时解锁、body 读完已到期 → 403 locked（未落进 consume 的 no-token）',
      delLate.status === 403 &&
        delLate.payload?.ok === false &&
        delLate.payload?.reason === 'locked',
      `status=${delLate.status} reason=${delLate.payload?.reason}`,
    )
    eq(
      'C6: ★ /delete 403 后未调用 deleteScope（无 scope-deleted 诊断）且令牌未被 consume、一行未删',
      !hasDiagAfter(diagBeforeDel, 'scope-deleted', S_DEL_EXPIRE) &&
        snapOf(S_DEL_EXPIRE).total.all === COUNT_EACH,
      `rows=${snapOf(S_DEL_EXPIRE).total.all}`,
    )
    eq(
      'C7: ★ /delete 后置 isUnlocked 触发懒结算 onLock("timeout") 清令牌',
      hasDiagAfter(diagBeforeDel, 'scope-delete-tokens-cleared', '"reason":"timeout"'),
      `diagTail=${diagLines().slice(diagBeforeDel).join(' | ').slice(-240)}`,
    )

    // C8 /delete 的 scopeDeleteBusy 占位在 403 分支后由 finally 复位，正常流程不回归
    await unlock({})
    const armRecoverDel = await arm(S_DEL_EXPIRE)
    const delRecover = await del(S_DEL_EXPIRE, armRecoverDel.payload?.token)
    const armRecoverArm = await arm(S_ARM_EXPIRE)
    const delRecoverArm = await del(S_ARM_EXPIRE, armRecoverArm.payload?.token)
    eq(
      'C8: ★ 403 分支后 finally 复位 busy，两条路由正常流程均不回归',
      armRecoverDel.status === 200 &&
        delRecover.status === 200 &&
        delRecover.payload?.ok === true &&
        armRecoverArm.status === 200 &&
        delRecoverArm.status === 200 &&
        delRecoverArm.payload?.ok === true &&
        snapOf(S_DEL_EXPIRE).total.all === 0 &&
        snapOf(S_ARM_EXPIRE).total.all === 0,
      `del=${JSON.stringify(delRecover.payload).slice(0, 100)} delArm=${JSON.stringify(delRecoverArm.payload).slice(0, 100)}`,
    )
  } finally {
    Date.now = REAL_NOW
  }

  return results
}

/**
 * 变异清单：每个 from/to 在对应文件源码里必须唯一匹配。
 * 全部是行为级变异（不破坏语法），锚点唯一性在父进程先断言。
 */
const MUTANTS = [
  {
    id: 'M1',
    file: 'scope-delete.mjs',
    label: '超时自动锁不触发 onLock 清 token',
    replacements: [
      {
        from:
          '  const syncExpiry = () => {\n' +
          '    const unlocked = now() < until\n' +
          '    if (wasUnlocked && !unlocked) {\n' +
          '      wasUnlocked = false\n' +
          '      fireOnLock(\'timeout\')\n' +
          '    }\n' +
          '    return unlocked\n' +
          '  }\n',
        to: '  const syncExpiry = () => now() < until\n',
      },
    ],
  },
  {
    id: 'M2',
    file: 'index.js',
    label: '重新 unlock 分支不清旧 token',
    replacements: [
      {
        from:
          '            // C24：每次 unlock 都从干净的令牌库起步 —— 即使旧解锁窗口尚未超时\n' +
          '            // （延长窗口式 re-unlock），之前签发的令牌也不能继续可用。\n' +
          '            scopeDeleteTokens.clear()\n' +
          '            const expiresAt = scopeDeleteGate.unlock()\n',
        to: '            const expiresAt = scopeDeleteGate.unlock()\n',
      },
    ],
  },
  {
    id: 'M3',
    file: 'scope-delete.mjs',
    label: '手动 lock() 不触发 onLock 清 token',
    replacements: [
      {
        from:
          "    lock() {\n" +
          '      until = 0\n' +
          '      wasUnlocked = false\n' +
          "      fireOnLock('manual')\n" +
          '    },\n',
        to:
          "    lock() {\n" +
          '      until = 0\n' +
          '      wasUnlocked = false\n' +
          '    },\n',
      },
    ],
  },
  {
    id: 'M4',
    file: 'index.js',
    label: 'R08：/arm 去掉 readBody 后的 isUnlocked 复查',
    replacements: [
      {
        from:
          '            const body = await readBody(req)\n' +
          '            // R08（C24）：syncExpiry 是懒结算，前置 isUnlocked() 与 readBody 之间\n' +
          '            // 解锁可能已到期。在 arm 之前再查一次：锁定则 403 且不签发令牌。\n' +
          '            if (!scopeDeleteGate.isUnlocked()) {\n' +
          "              return json(res, 403, { ok: false, error: '删除功能未开启，请先在页签点【开启删除功能】', reason: 'locked' })\n" +
          '            }\n',
        to: '            const body = await readBody(req)\n',
      },
    ],
  },
  {
    id: 'M5',
    file: 'index.js',
    label: 'R08：/delete 去掉 readBody 后的 isUnlocked 复查',
    replacements: [
      {
        from:
          '            // readBody 期间窗口可能才打开 —— 在真正的库写之前再查一次（同步段）。\n' +
          '            if (rejectWhileMigrating(res)) return\n' +
          '            // R08（C24）：readBody 期间解锁也可能已到期（syncExpiry 懒结算）。\n' +
          '            // 在令牌检查 / consume / deleteScope 之前再查一次 gate：锁定则 403、\n' +
          '            // 不消耗令牌（这次检查会触发 onLock(\'timeout\') 顺手清令牌）。\n' +
          '            // scopeDeleteBusy 已占位，外层 finally 照常复位。\n' +
          '            if (!scopeDeleteGate.isUnlocked()) {\n' +
          "              return json(res, 403, { ok: false, error: '删除功能未开启，请先在页签点【开启删除功能】', reason: 'locked' })\n" +
          '            }\n',
        to:
          '            // readBody 期间窗口可能才打开 —— 在真正的库写之前再查一次（同步段）。\n' +
          '            if (rejectWhileMigrating(res)) return\n',
      },
    ],
  },
]

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function findMutbaks(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'back') continue
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) findMutbaks(p, out)
    else if (ent.name.includes('.mutbak')) out.push(p)
  }
  return out
}

async function main() {
  let pass = 0
  let fail = 0
  const bad = []
  const check = (name, ok, detail = '') => {
    if (ok) pass++
    else {
      fail++
      bad.push(`${name}${detail ? ' — ' + detail : ''}`)
      console.log(`❌ ${name}${detail ? '  ← ' + detail : ''}`)
    }
  }
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c24-unlock-token-'))
  const cleanup = (target) => {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      /* 父进程不持有库句柄，正常情况下不会失败 */
    }
  }
  const runCase = (indexPath, sessionDir) => {
    fs.mkdirSync(sessionDir, { recursive: true })
    const r = runCaptured([SELF, '--suite', indexPath, sessionDir], {
      cwd: TMP,
      timeout: 180000,
    })
    let results = null
    let err = null
    if (r.status !== 0) {
      err = `child exit=${r.status} ${String(r.stderr || r.stdout || '').slice(0, 500)}`
    } else {
      const line = String(r.stdout)
        .split(/\r?\n/)
        .find((l) => l.startsWith(RESULT_MARKER))
      if (!line) {
        err = `child 未输出结果标记：${String(r.stdout || r.stderr || '').slice(0, 300)}`
      } else {
        try {
          results = JSON.parse(line.slice(RESULT_MARKER.length))
        } catch (e) {
          err = `结果 JSON 解析失败：${String(e?.message ?? e)}`
        }
      }
    }
    cleanup(sessionDir)
    return { results, err }
  }
  const isSetup = (name) =>
    name.includes('apply 不抛错') ||
    name.includes('apply 布局初始化完成') ||
    name.includes('捕获到真实') ||
    name.includes('前置：')

  // ---- ⓪ 真实源码 ----
  console.log('=== ⓪ 真实源码行为断言（真实 apply + 真实四路由） ===\n')
  const real = runCase(INDEX, path.join(TMP, 'real-session'))
  if (real.err) {
    check('真实源码：子进程套件执行成功', false, real.err)
  } else {
    check(
      '真实源码：套件产出全部断言（没有空套件假绿）',
      Array.isArray(real.results) && real.results.length >= 25,
      `断言数=${real.results?.length}`,
    )
    for (const r of real.results ?? []) check(`真实源码：${r.name}`, r.ok, r.detail)
    console.log(
      `  真实源码：${real.results?.length ?? 0} 条断言，红 ${
        (real.results ?? []).filter((r) => !r.ok).length
      } 条`,
    )
  }

  // ---- ① 变异自证 ----
  console.log('\n=== ① 变异自证：临时副本改回错误行为，每次必须红 >= 1 条行为断言 ===\n')
  for (const mu of MUTANTS) {
    let mutated = SRC[mu.file]
    let anchorsOk = true
    for (const rep of mu.replacements) {
      const n = mutated.split(rep.from).length - 1
      check(`${mu.id}：变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
      if (n !== 1) {
        anchorsOk = false
        continue
      }
      mutated = mutated.replace(rep.from, rep.to)
    }
    if (!anchorsOk || mutated === SRC[mu.file]) {
      check(`${mu.id}：变异已生效`, false, anchorsOk ? '字符串未改变' : '锚点不唯一')
      continue
    }

    const copyDir = path.join(TMP, `${mu.id}-plugin`)
    fs.mkdirSync(copyDir, { recursive: true })
    for (const name of COPY_FILES) {
      fs.copyFileSync(path.join(REPO, name), path.join(copyDir, name))
    }
    const copyFile = path.join(copyDir, mu.file)
    const copyIndex = path.join(copyDir, 'index.js')
    fs.writeFileSync(copyFile, mutated, 'utf8')
    const chk = runCaptured(['--check', copyFile], { cwd: TMP, timeout: 60000 })
    check(
      `${mu.id}：变异副本 node --check 通过`,
      chk.status === 0,
      chk.status === null
        ? 'node 没跑起来'
        : `${String(chk.stdout || '')}${String(chk.stderr || '')}`.split('\n')[0].slice(0, 160),
    )
    const m = runCase(copyIndex, path.join(TMP, `${mu.id}-session`))
    cleanup(copyDir)
    if (m.err) {
      check(`${mu.id}：变异副本子进程执行成功`, false, m.err)
      continue
    }
    const results = m.results ?? []
    const red = results.filter((r) => !r.ok)
    const redBehavior = red.filter((r) => !isSetup(r.name))
    console.log(
      `  ${mu.id}（${mu.label}）：红 ${red.length}/${results.length} 条` +
        (red.length ? ` —— ${red.slice(0, 4).map((r) => r.name).join('；')}` : ''),
    )
    check(
      `${mu.id}：改回「${mu.label}」后至少一条行为断言变红`,
      redBehavior.length >= 1,
      red.length === 0 ? '(全绿 = 断言恒真，注入无效)' : `红 ${redBehavior.length} 条行为断言`,
    )
  }

  // ---- ② 收尾守卫 ----
  cleanup(TMP)
  check('临时目录已清理', !fs.existsSync(TMP), TMP)
  const leftovers = fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith('c24-unlock-token-'))
  check('系统临时目录无 C24 残留', leftovers.length === 0, JSON.stringify(leftovers))
  check(
    '生产 index.js 未被变异改动（SHA256 前后一致）',
    sha256File(INDEX) === SRC_SHA['index.js'],
    sha256File(INDEX),
  )
  check(
    '生产 scope-delete.mjs 未被变异改动（SHA256 前后一致）',
    sha256File(SCOPE_DELETE) === SRC_SHA['scope-delete.mjs'],
    sha256File(SCOPE_DELETE),
  )
  const mutbaks = findMutbaks(WORKSPACE)
  check('工作区无 .mutbak 残留', mutbaks.length === 0, JSON.stringify(mutbaks))

  console.log('\n' + '─'.repeat(66))
  if (fail === 0) {
    console.log(`\n✅ 全部通过：PASS=${pass} FAIL=${fail}`)
  } else {
    console.log(`\n❌ PASS=${pass} FAIL=${fail}`)
    for (const b of bad) console.log('  - ' + b)
  }
  process.exit(fail === 0 ? 0 : 1)
}

// ============================================================
// 入口：子进程跑套件，父进程跑断言与变异自证
// ============================================================
if (process.argv[2] === '--suite') {
  const indexPath = process.argv[3]
  const workRoot = process.argv[4]
  const home = path.join(workRoot, 'home')
  fs.mkdirSync(home, { recursive: true })
  // 必须在 import index.js 之前改：apply 会写 ~/.dsh/memory-root.json 指针
  process.env.USERPROFILE = home
  process.env.HOME = home
  process.env.DSH_HOME = path.join(home, '.dsh')
  // 本进程启动即解锁删除功能（initial:true / Infinity），用来验证该语义不回归
  process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '1'
  const results = await runSuite(indexPath, workRoot)
  process.stdout.write('\n' + RESULT_MARKER + JSON.stringify(results) + '\n')
  process.exit(0)
} else {
  await main()
}
