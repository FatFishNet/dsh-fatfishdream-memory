/**
 * 2026-12-15 三项修复 + 2026-12-27 `/search` 拒绝 `topic` 的**行为级**回归（真实路由）。
 *
 * ## 为什么必须真跑（而不是查源码文本）
 *
 * 这三处都属于「不跑一遍就看不出来」的形态：
 *   ① `ensurePolicyFile()` 返回 true/false 的判据混着两个独立条件
 *      （state 在不在 × 有没有隔离产物），字符串断言只能证明条件被写出来了，
 *      证明不了「全新空根会不会误报重建」；
 *   ② 删除令牌的**检查时机**决定了错误码：把前置检查挪回去，重放旧令牌会先撞
 *      `confirmCount` 校验，用户看到「当前 0 行」而不是「令牌已使用」——
 *      只有真发一次重复请求才看得见；
 *   ③ UNC 拒收在 `looksAbsolute` 之前还是之后，决定了会不会把
 *      `\\\\server\\share` 送进 `migrateRoot` 去 mkdir。源码里两行都在，
 *      顺序错了照样「看起来有守卫」。
 *
 * 所以本脚本分三段，**全部执行生产代码**：
 *   A. 直接 `createStore`（临时根）跑 `ensurePolicyFile()` 的五种根状态；
 *   B. 用假 ctx 真调 `apply()` 捕获**真实路由 handler**，发真请求测令牌顺序；
 *   C. 同一条链路测 `/root/move` 的 UNC 拒收；
 *   E. 同一条链路测 `/api/dsh-memory/search` 传 `topic`（含空值）必须 400、
 *      不带 `topic` 的正常 q+scope 仍是 200。
 *
 * ## 安全边界（这一条最要紧）
 *
 *   · 全部临时目录（`os.tmpdir()`），不碰用户真实记忆根；
 *   · 进 `apply` **之前**把 `USERPROFILE` / `HOME` 指到临时目录 ——
 *     `apply` 会调 `writePointer()` 把记忆根写进 `~/.dsh/memory-root.json`，
 *     不改环境变量就会**覆盖用户真实指针**（本项目 2026-11-28 记过这种灾难）；
 *   · UNC 目标固定是 `\\\\127.0.0.1\\<不存在的共享名>\\...`：即使被测代码
 *     真的走到 `mkdir` 也必然失败（实测 7ms），**不会**碰到任何网络共享；
 *     另加 15s 超时兜底，防止变异体真的挂住。
 *   · 合法路径（`~` / 绝对路径）**不做真迁移**：先把目标目录造成「非空」，
 *     让 `migrateRoot` 在 `mkdir` 之前就抛「目标目录非空」—— 既证明它过了
 *     校验层，又保证不写任何东西。
 *
 * ## 配套故障注入
 *
 * `faultinject-route-hardening.mjs` 逐个撤掉这三处修复，本脚本必须变红。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INDEX_PATH = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')
const INDEX = fs.readFileSync(INDEX_PATH, 'utf8')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-route-hardening-${process.pid}-`))

/**
 * 顺手清掉**上一次**留下的临时根。
 *
 * ## 为什么会留下
 *
 * `apply()` 在进程内一直持有 `memory.db` / `-wal` / `-shm` 的 SQLite 句柄
 * （闭在它自己的 `dbStore` 里，从测试这边关不掉），所以本脚本末尾的
 * `rmSync` 在 Windows 上必然失败。句柄只在进程退出时释放 ——
 * 也就是说「收尾只能由**下一个进程**做」。
 *
 * ## 判据：目录名里带 PID，只清「那个 PID 已经不在」的
 *
 * 不能按 mtime 定阈值：`faultinject-route-hardening` 会**连着跑 8 次**本脚本，
 * 每次约 4 秒，任何「N 秒之前」的阈值都会在短时间内堆一批；
 * 也不能无脑清，那会删掉**同时并发跑的另一个实例**的现场。
 * PID 存活是唯一准确判据（`process.kill(pid, 0)` 不存在时抛 ESRCH）。
 */
for (const name of fs.readdirSync(os.tmpdir())) {
  const m = name.match(/^dsh-route-hardening-(\d+)-/)
  if (!m) continue
  const pid = Number(m[1])
  if (pid === process.pid) continue
  let alive = true
  try {
    process.kill(pid, 0)
  } catch (e) {
    alive = e?.code !== 'ESRCH'
  }
  if (alive) continue // 可能是另一个并发实例，别动它的现场
  try {
    fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch { /* 仍被别的进程占着就下轮再说 */ }
}

// ⚠️ 必须在 import 插件之前：`pointerPath()` 用 `homedir()` 现算，
// 而 `apply()` 一进来就会 `writePointer()`。不重定向 = 覆盖用户真实指针。
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })
// 删除路由默认锁定；env 设 1 = 本进程启动即解锁（scope-delete.mjs 的既定用法）。
// 这里用它拿到「已解锁」基线，后面再用 unlock 路由反证「锁定仍 403」。
process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '1'

const { createStore } = await import('../dsh-fatfishdream-memory/index.js')
const { apply } = await import('../dsh-fatfishdream-memory/index.js')
const { createDbStore } = await import('../dsh-fatfishdream-memory/db-store.mjs')

function tmpDir(tag) {
  const d = path.join(TMP, tag)
  fs.mkdirSync(d, { recursive: true })
  return d
}

// ============================================================
// 段 A：ensurePolicyFile 的「重建 vs 首次安装」判据（J2 × J3）
// ============================================================
console.log('\n=== 段 A：ensurePolicyFile 判据（J2×J3）===\n')

const POLICY_MARK = '## 给模型的规则' // POLICY_TEMPLATE 的第一行；模板内容不导出，按内容认

{
  // A-1 全新空根：state 不在、也没有隔离产物 → 这是**首次安装**的预建，不是重建
  const root = tmpDir('fresh')
  const store = createStore({ root })
  const rebuilt = await store.ensurePolicyFile()
  const text = fs.readFileSync(path.join(root, 'policy.md'), 'utf8')
  check('A1 全新空根：ensurePolicyFile() 返回 false（预建不算重建）', rebuilt === false, String(rebuilt))
  check('A1 全新空根：policyRebuilt() === false', store.policyRebuilt() === false, String(store.policyRebuilt()))
  check('A1 全新空根：policy.md 已按模板写出', text.includes(POLICY_MARK), text.slice(0, 60))
  check('A1 全新空根：state.json 并未被本函数创建（判据依赖它不在）',
    !fs.existsSync(path.join(root, 'state.json')))

  // 第二次调用：文件已在 → 幂等，仍然是 false
  const again = await store.ensurePolicyFile()
  check('A1 二次调用幂等：policy 已在 → false', again === false, String(again))
}

let templateText = ''
{
  // A-2 只缺 policy（state 在 = 这个根早就初始化过）→ 这是「用户删了」，必须报重建
  const root = tmpDir('only-policy-missing')
  fs.writeFileSync(path.join(root, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects: {} }, null, 2))
  const store = createStore({ root })
  const rebuilt = await store.ensurePolicyFile()
  templateText = fs.readFileSync(path.join(root, 'policy.md'), 'utf8')
  check('A2 只缺 policy：返回 true（重建）', rebuilt === true, String(rebuilt))
  check('A2 只缺 policy：policyRebuilt() === true', store.policyRebuilt() === true)
  check('A2 只缺 policy：policy.md 被模板重建', templateText.includes(POLICY_MARK))
}

{
  // A-3 坏 state 但**还没被隔离**（文件在、内容坏）→ state 文件在 → 不是全新根
  const root = tmpDir('corrupt-not-quarantined')
  fs.writeFileSync(path.join(root, 'state.json'), '{ 这不是合法 JSON ')
  const store = createStore({ root })
  const rebuilt = await store.ensurePolicyFile()
  check('A3 坏 state 未隔离：返回 true（不是全新根）', rebuilt === true, String(rebuilt))
  check('A3 坏 state 未隔离：坏文件没有被本函数动过（留底交给 readState）',
    fs.readFileSync(path.join(root, 'state.json'), 'utf8') === '{ 这不是合法 JSON ')
}

{
  // A-4 ★ 修复点：坏 state 已被 readState 隔离改名 → 原文件不在，但根里留有
  //     `state.json.corrupt-<ts>`。只看 state 在不在会误判成「全新空根」，
  //     于是模板重建**不留日志** —— 这正是 J2×J3 叠加出来的那个洞。
  const root = tmpDir('corrupt-quarantined')
  fs.writeFileSync(path.join(root, 'state.json'), '{ 这不是合法 JSON ')
  const store = createStore({ root })

  // 真调 readState 触发隔离（不手工 rename —— 手工改名测不到「生产代码会改名」）
  const st = await store.readState()
  const entries = fs.readdirSync(root)
  const quarantined = entries.filter((n) => n.startsWith('state.json.corrupt-'))
  check('A4 前置：readState 已把坏 state 改名隔离', quarantined.length === 1, entries.join(', '))
  check('A4 前置：state.json 原文件已不存在', !fs.existsSync(path.join(root, 'state.json')))
  check('A4 前置：readState 仍按契约返回 fallback', st && typeof st === 'object' && Array.isArray(Object.keys(st)))

  const rebuilt = await store.ensurePolicyFile()
  const text = fs.readFileSync(path.join(root, 'policy.md'), 'utf8')
  check('A4 ★ 坏 state 已被隔离后缺 policy：返回 true（必须报重建）', rebuilt === true, String(rebuilt))
  check('A4 ★ policyRebuilt() === true（apply 侧据此记 policy-recreated-from-template）',
    store.policyRebuilt() === true, String(store.policyRebuilt()))
  check('A4 policy.md 被模板重建', text.includes(POLICY_MARK))
  check('A4 重建出来的就是 POLICY_TEMPLATE（与 A2 逐字节一致）',
    templateText !== '' && text === templateText,
    `A2=${Buffer.byteLength(templateText)}B A4=${Buffer.byteLength(text)}B`)
  check('A4 隔离产物仍在（原稿留底没被删）',
    fs.existsSync(path.join(root, quarantined[0])))
}

{
  // A-5 反向对照：**没有** state、也**没有**隔离产物的空根，不许因为
  //     「读不到 state」就一律报重建 —— 那是把首次安装变成告警噪音。
  //     （这条就是变异 M1 的靶子：判据退回 `freshRoot = stateMissing` 时，
  //       A4 变红；反过来若改成「只要缺 policy 就 true」，A1 会变红。）
  const root = tmpDir('fresh-2')
  // 只放一个无关文件，确认「有其他文件」不会被误当成隔离产物
  fs.writeFileSync(path.join(root, 'README-probe.txt'), 'x')
  const store = createStore({ root })
  const rebuilt = await store.ensurePolicyFile()
  check('A5 空根 + 无关文件：仍判为全新根 → false', rebuilt === false, String(rebuilt))
  check('A5 空根 + 无关文件：policyRebuilt() === false', store.policyRebuilt() === false)
}

{
  // A-6 / A-7 端到端：断言 `ensureLayout()` 这条真实调用链把标记传到了
  //     `policyRebuilt()`（只测 `ensurePolicyFile()` 单独调用，测不出
  //     「ensureLayout 里真的调了它 / 标记有没有被后面的步骤冲掉」）。
  //
  // A-6：已初始化的根 + 用户删掉 policy.md → ensureLayout 之后标记必须是 true。
  {
    const root = tmpDir('layout-policy-deleted')
    fs.writeFileSync(path.join(root, 'policy.md'), '## 给模型的规则\n\n- 用户自己写的一条\n')
    fs.writeFileSync(path.join(root, 'state.json'),
      JSON.stringify({ version: 2, lastConsolidate: null, projects: {} }, null, 2))
    const store = createStore({ root })
    check('A6 前置：调用前 policyRebuilt() 是 undefined（还没跑过）',
      store.policyRebuilt() === undefined, String(store.policyRebuilt()))
    fs.rmSync(path.join(root, 'policy.md'))
    await store.ensureLayout()
    check('A6 端到端：ensureLayout 之后 policyRebuilt() === true', store.policyRebuilt() === true,
      String(store.policyRebuilt()))
    check('A6 端到端：policy.md 已回来', fs.existsSync(path.join(root, 'policy.md')))
  }

  // A-7：全新空根跑 ensureLayout → 不许误报「重建」（那是首次安装的预建）
  {
    const root = tmpDir('layout-fresh')
    const store = createStore({ root })
    await store.ensureLayout()
    check('A7 端到端：全新空根 ensureLayout 之后 policyRebuilt() === false',
      store.policyRebuilt() === false, String(store.policyRebuilt()))
    check('A7 端到端：policy.md 仍被预建出来', fs.existsSync(path.join(root, 'policy.md')))
  }
}

// ============================================================
// 段 B/C 的公共部分：假 ctx 捕获真实路由 handler
// ============================================================
//
// `apply()` 闭包里注册的路由只有 `webServer.register` 这一个入口，所以给一个
// 假的 webServer 就能拿到**真的 handler**（不是复刻一份逻辑）。
// ctx 只用到 5 个能力：logger / on / effect / get / inject / systemPrompt.context。
function makeFakeContext() {
  const routes = []
  const disposers = []
  const noop = () => {}
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: () => noop,
    effect: (factory) => {
      try {
        const d = typeof factory === 'function' ? factory() : undefined
        if (typeof d === 'function') disposers.push(d)
      } catch { /* 注册期异常不应影响断言（真实 ctx 会自己兜） */ }
      return noop
    },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (route) => { routes.push(route); return noop },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) {
        injected.commands = { register: () => noop }
      }
      try {
        cb(injected)
      } catch { /* 让 apply 的其它部分继续 */ }
      return noop
    },
    systemPrompt: { context: () => noop },
    fiber: undefined,
  }
  return { ctx, routes }
}

/** 造一个可被 `for await (const c of req)` 读取的请求（带本机 Host + 意图头） */
function makeReq({ method = 'POST', headers = {}, body = {}, urlPath = '/' } = {}) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return {
    method,
    url: urlPath,
    headers: {
      host: '127.0.0.1:7859',
      // 删除四件套与 /root/move 都是危险路由，必须带意图头（withSourceCheck 会先查）
      'x-dsh-memory-intent': '1',
      ...headers,
    },
    async *[Symbol.asyncIterator]() {
      yield buf
    },
  }
}

/** 捕获 status + JSON body 的假 res */
function makeRes() {
  const out = { status: null, headers: null, payload: null }
  return {
    out,
    res: {
      writeHead(status, headers) { out.status = status; out.headers = headers },
      end(text) {
        try { out.payload = JSON.parse(text) } catch { out.payload = { raw: String(text) } }
      },
    },
  }
}

async function callRoute(route, reqOpts) {
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}

/**
 * 轮询等一个条件成立（`apply` 里的 `ensureLayout()` 是**异步**的，
 * 它建 policy.md / state.json 不保证在几个 tick 内完成 ——
 * 实测 sync 返回后立刻查是「只有 logs + memory.db」，约 150ms 后才有 policy.md。
 * 固定 `setTimeout(80)` 会变成靠 timings 的 flaky 断言）。
 */
async function waitFor(cond, ms = 5000, step = 50) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, step))
  }
  return cond()
}

/** 给可能挂住的调用加超时（变异体可能真的走进 migrateRoot） */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true, label }), ms)),
  ])
}

const routeMap = new Map()

// ============================================================
// 段 B：删除令牌的「检查时机」与一次性语义（真实路由）
// ============================================================
console.log('\n=== 段 B：scope/delete 令牌顺序 / 重放 / TOCTOU（真实路由）===\n')

const APPLY_ROOT = tmpDir('apply-root')

/** 往（apply 将要打开的）临时库种子数据；返回该 scope 的合计行数 */
function seedScope(scope, { rules = 1, logs = 1, archive = 2 } = {}) {
  const db = createDbStore(path.join(APPLY_ROOT, 'memory.db'), {}, () => {})
  try {
    for (let i = 0; i < rules; i++) db.appendProjectNote(scope, `规则-${scope}-${i}`, 'pref')
    for (let i = 0; i < logs; i++) db.appendLog(scope, `流水-${scope}-${i}`, { topic: '开发日志' })
    for (let i = 0; i < archive; i++) {
      db.appendArchive({
        scope, role: 'user', text: `原文-${scope}-${i}`, sessionId: 'hardening', turn: 1, step: i + 1,
      })
    }
    return db.snapshotScope(scope).total.all
  } finally {
    db.close()
  }
}

/** 从库文件里读回某 scope 的三表行数（另开一条只读连接） */
function readBack(scope) {
  const db = createDbStore(path.join(APPLY_ROOT, 'memory.db'), {}, () => {})
  try {
    return db.snapshotScope(scope)
  } finally {
    db.close()
  }
}

const S_DELETE = 'ScopeHardDelete'
const S_TOCTOU = 'ScopeHardToctou'
const totalDelete = seedScope(S_DELETE, { rules: 1, logs: 1, archive: 2 }) // 合计 4
const totalToctou = seedScope(S_TOCTOU, { rules: 1, logs: 1, archive: 0 }) // 合计 2
check('B 前置：临时库种子就位（4 行 / 2 行）', totalDelete === 4 && totalToctou === 2,
  `${totalDelete}/${totalToctou}`)

{
  const { ctx, routes } = makeFakeContext()
  apply(ctx, { root: APPLY_ROOT })
  for (const r of routes) routeMap.set(r.path, r)
  // apply 里 layoutReady 是异步的，让它先落定（会写 state.json / 首次 policy.md）
  const layoutDone = await waitFor(
    () => fs.existsSync(path.join(APPLY_ROOT, 'policy.md')) &&
      fs.existsSync(path.join(APPLY_ROOT, 'state.json')),
  )
  check('B 前置：apply 的布局初始化已完成（policy.md + state.json 都在）', layoutDone,
    fs.readdirSync(APPLY_ROOT).join(', '))
  check('B 前置：捕获到真实路由（含删除四件套与 root/move）',
    routeMap.has('/api/dsh-memory/scope/delete/delete') &&
      routeMap.has('/api/dsh-memory/scope/delete/arm') &&
      routeMap.has('/api/dsh-memory/root/move'),
    [...routeMap.keys()].length + ' 条')
  const lockStatus = await callRoute(routeMap.get('/api/dsh-memory/scope/delete/status'), { method: 'GET', body: {} })
  check('B 前置：env 门确实让删除功能处于解锁态', lockStatus.payload?.locked === false,
    JSON.stringify(lockStatus.payload))
}

const armRoute = routeMap.get('/api/dsh-memory/scope/delete/arm')
const delRoute = routeMap.get('/api/dsh-memory/scope/delete/delete')
const unlockRoute = routeMap.get('/api/dsh-memory/scope/delete/unlock')

let firstToken = null
{
  // B-1 武装 → 真删一次
  const armed = await callRoute(armRoute, {
    body: { scope: S_DELETE, confirmName: S_DELETE, confirmCount: totalDelete },
  })
  firstToken = armed.payload?.token
  check('B1 武装成功并拿到令牌', armed.status === 200 && typeof firstToken === 'string', JSON.stringify(armed.payload).slice(0, 160))

  const del = await callRoute(delRoute, {
    body: { scope: S_DELETE, confirmName: S_DELETE, confirmCount: totalDelete, token: firstToken },
  })
  check('B1 首次删除成功（200 + 三表删除数）',
    del.payload?.ok === true && del.payload?.deleted?.archive === 2,
    JSON.stringify(del.payload).slice(0, 200))
  check('B1 首次删除后该 scope 归零（另开连接读回）', readBack(S_DELETE).total.all === 0)

  // B-2 ★ 修复点：重放旧令牌 → 必须是「令牌已使用」，不是「确认条数不一致」
  //
  // 旧行为：令牌校验在全流程末尾，于是先撞 validateDeleteInput 的 confirmCount
  // 校验，返回「确认条数与当前合计行数不一致（当前 0 行）」—— 用户会以为
  // 自己数错了，而真实原因是令牌已经用掉了。
  const replay = await callRoute(delRoute, {
    body: { scope: S_DELETE, confirmName: S_DELETE, confirmCount: totalDelete, token: firstToken },
  })
  check('B2 ★ 重放旧令牌 → 400', replay.status === 400, String(replay.status))
  check('B2 ★ 重放旧令牌 → reason === no-token', replay.payload?.reason === 'no-token',
    JSON.stringify(replay.payload).slice(0, 200))
  check('B2 ★ 重放旧令牌 → 文案是「令牌无效或已使用」',
    typeof replay.payload?.error === 'string' && replay.payload.error.includes('令牌无效或已使用'),
    String(replay.payload?.error))
  check('B2 ★ 重放时不再出现「确认条数与当前合计行数不一致」（修复前的主症）',
    !String(replay.payload?.error ?? '').includes('确认条数与当前合计行数不一致'),
    String(replay.payload?.error))
  check('B2 重放没有把已删数据再删一遍（仍是 0 行）', readBack(S_DELETE).total.all === 0)

  // B-3 从未签发过的令牌 → 同样 no-token（不走「条数不一致」那条）
  const bogus = await callRoute(delRoute, {
    body: { scope: S_TOCTOU, confirmName: S_TOCTOU, confirmCount: totalToctou, token: 'never-issued-token' },
  })
  check('B3 无效令牌 → 400', bogus.status === 400, String(bogus.status))
  check('B3 无效令牌 → reason === no-token', bogus.payload?.reason === 'no-token',
    JSON.stringify(bogus.payload).slice(0, 200))
  check('B3 无效令牌 → 文案含「令牌无效或已使用」',
    String(bogus.payload?.error ?? '').includes('令牌无效或已使用'), String(bogus.payload?.error))
}

{
  // B-4 TOCTOU：武装之后库被改（多一行）→ 指纹不一致必须 409，且**不删任何东西**
  //
  // ⚠️ confirmCount 传的是**变化后的**合计（3）：这样 validateDeleteInput 会先通过，
  //    请求才真正走到 consume() → 指纹比对那一步。若传旧值 2，会先被条数校验拦下，
  //    测到的是「条数校验」而不是「指纹校验」（两者要分开守）。
  const armed = await callRoute(armRoute, {
    body: { scope: S_TOCTOU, confirmName: S_TOCTOU, confirmCount: totalToctou },
  })
  const tok = armed.payload?.token
  check('B4 武装成功（TOCTOU 组）', armed.status === 200 && typeof tok === 'string',
    JSON.stringify(armed.payload).slice(0, 160))

  // 武装之后写一行 —— 真实并发写库的形态
  {
    const db = createDbStore(path.join(APPLY_ROOT, 'memory.db'), {}, () => {})
    try {
      db.appendLog(S_TOCTOU, '武装之后新写入的一行', { topic: '开发日志' })
    } finally {
      db.close()
    }
  }
  const afterTotal = readBack(S_TOCTOU).total.all
  check('B4 前置：武装后合计真的变了（2 → 3）', afterTotal === 3, String(afterTotal))

  const del = await callRoute(delRoute, {
    body: { scope: S_TOCTOU, confirmName: S_TOCTOU, confirmCount: afterTotal, token: tok },
  })
  check('B4 TOCTOU：返回 409', del.status === 409, String(del.status))
  check('B4 TOCTOU：reason === fingerprint-mismatch', del.payload?.reason === 'fingerprint-mismatch',
    JSON.stringify(del.payload).slice(0, 200))
  check('B4 TOCTOU：文案指向「数据在武装后发生变化」',
    String(del.payload?.error ?? '').includes('数据在武装后发生变化'), String(del.payload?.error))
  check('B4 TOCTOU：一行都没被删', readBack(S_TOCTOU).total.all === 3,
    String(readBack(S_TOCTOU).total.all))
}

{
  // B-5 缺意图头：必须由 withSourceCheck 先拦（403 missing-intent-header），
  //     不能被令牌前置检查「抢答」成 400 —— 那会让「谁在调」这件事失去信号。
  const noIntent = await callRoute(delRoute, {
    headers: { 'x-dsh-memory-intent': undefined },
    body: { scope: S_TOCTOU, confirmName: S_TOCTOU, confirmCount: 3, token: 'x' },
  })
  check('B5 缺意图头 → 403', noIntent.status === 403, String(noIntent.status))
  check('B5 缺意图头 → reason === missing-intent-header',
    noIntent.payload?.reason === 'missing-intent-header', JSON.stringify(noIntent.payload).slice(0, 200))

  // B-6 锁定态：仍按原状态码 403 locked（解锁路由的 {lock:true} 分支）
  const lock = await callRoute(unlockRoute, { body: { lock: true } })
  check('B6 前置：unlock 路由的锁定分支生效', lock.payload?.locked === true,
    JSON.stringify(lock.payload))
  const locked = await callRoute(delRoute, {
    body: { scope: S_TOCTOU, confirmName: S_TOCTOU, confirmCount: 3, token: 'x' },
  })
  check('B6 锁定态 → 403', locked.status === 403, String(locked.status))
  check('B6 锁定态 → reason === locked', locked.payload?.reason === 'locked',
    JSON.stringify(locked.payload).slice(0, 200))
  // 复位解锁，避免影响后面可能新增的断言
  const unlock = await callRoute(unlockRoute, { body: {} })
  check('B6 复位：重新解锁成功', unlock.payload?.locked === false)
}

// ============================================================
// 段 C：/root/move 拒收 UNC / 网络共享路径（真实路由）
// ============================================================
console.log('\n=== 段 C：root/move 拒收 UNC（真实路由）===\n')

const moveRoute = routeMap.get('/api/dsh-memory/root/move')

// ⚠️ 目标固定是「本机回环 + 不存在的共享名」：
//   · 即使变异体把守卫整段删掉、真的走到 migrateRoot，`mkdir` 也必然失败（实测约 7ms）；
//   · 绝不会碰到任何真实网络共享（回环上不存在该共享）。
// 不要换成可写的 UNC —— 那会让故障注入真的把记忆搬走。
const UNC_PROBE_SHARE = `dsh-probe-nonexistent-${Date.now().toString(36)}`
const UNC_BACKSLASH = `\\\\127.0.0.1\\${UNC_PROBE_SHARE}\\mem`
const UNC_FORWARD = `//127.0.0.1/${UNC_PROBE_SHARE}/mem`

{
  const r1 = await withTimeout(
    callRoute(moveRoute, { body: { root: UNC_BACKSLASH } }), 15000, 'UNC backslash')
  check('C1 UNC（\\\\ 开头）→ 400', r1.status === 400, String(r1.status))
  check('C1 UNC 文案含「不支持 UNC」',
    String(r1.payload?.error ?? '').includes('不支持 UNC'), String(r1.payload?.error).slice(0, 200))
  check('C1 没有走到 migrateRoot（错误不是「迁移失败/目标目录非空」）',
    !/迁移失败|目标目录非空/.test(String(r1.payload?.error ?? '')),
    String(r1.payload?.error).slice(0, 200))
  check('C1 未超时（没有真的去连网络共享）', r1.timedOut !== true, JSON.stringify(r1).slice(0, 120))

  const r2 = await withTimeout(
    callRoute(moveRoute, { body: { root: UNC_FORWARD } }), 15000, 'UNC forward')
  check('C2 UNC（// 开头）→ 400', r2.status === 400, String(r2.status))
  check('C2 UNC 文案含「不支持 UNC」',
    String(r2.payload?.error ?? '').includes('不支持 UNC'), String(r2.payload?.error).slice(0, 200))
  check('C2 没有走到 migrateRoot', !/迁移失败|目标目录非空/.test(String(r2.payload?.error ?? '')),
    String(r2.payload?.error).slice(0, 200))
  check('C2 未超时', r2.timedOut !== true, JSON.stringify(r2).slice(0, 120))

  // 源目录一行没动（UNC 分支必须在任何写操作之前返回）
  check('C3 拒收后当前记忆根仍可用（policy.md 未被动过）',
    fs.existsSync(path.join(APPLY_ROOT, 'policy.md')))
}

{
  // C-4 合法路径不能被这道守卫误伤：**绝对路径**必须过了校验层。
  //
  // 安全性：预先把目标目录造成「非空」，让 migrateRoot 在 mkdir 之前就抛
  // 「目标目录非空」—— 于是既证明它通过了校验，又保证没有真的复制任何东西。
  const dst = tmpDir('legit-dst-with-content')
  fs.writeFileSync(path.join(dst, 'keep-me.txt'), 'keep')
  const r = await callRoute(moveRoute, { body: { root: dst } })
  check('C4 合法绝对路径不被 UNC 守卫误伤（走到 migrateRoot → 目标非空）',
    r.status === 400 && /目标目录非空/.test(String(r.payload?.error ?? '')),
    String(r.payload?.error).slice(0, 200))
  check('C4 拒绝时没有把 policy.md 搬进目标目录',
    !fs.existsSync(path.join(dst, 'policy.md')))
  check('C4 用户原有文件未被碰', fs.readFileSync(path.join(dst, 'keep-me.txt'), 'utf8') === 'keep')
}

{
  // C-5 `~` 简写仍然放行（同样用「目标非空」让它止步于 mkdir 之前）
  const tildeTarget = `~/${path.basename(tmpDir('legit-tilde-target'))}`
  const realDir = path.join(process.env.USERPROFILE, tildeTarget.slice(2))
  fs.mkdirSync(realDir, { recursive: true })
  fs.writeFileSync(path.join(realDir, 'keep-me.txt'), 'keep')
  const r = await callRoute(moveRoute, { body: { root: tildeTarget } })
  check('C5 `~/...` 仍被放行（错误是「目标目录非空」，不是「需要绝对路径」）',
    r.status === 400 && /目标目录非空/.test(String(r.payload?.error ?? '')) &&
      !/需要绝对路径/.test(String(r.payload?.error ?? '')),
    String(r.payload?.error).slice(0, 200))
  check('C5 `~` 分支没有真的迁移（源根 policy.md 仍在）',
    fs.existsSync(path.join(APPLY_ROOT, 'policy.md')))

  // C-6 相对路径 / 空路径：仍按原行为 400「需要绝对路径」（不进入迁移）
  for (const [label, value] of [['相对路径', 'not-an-absolute-path'], ['空路径', '']]) {
    const r2 = await callRoute(moveRoute, { body: { root: value } })
    check(`C6 ${label} → 400 需要绝对路径`,
      r2.status === 400 && /需要绝对路径/.test(String(r2.payload?.error ?? '')),
      String(r2.payload?.error).slice(0, 200))
  }
}

// ============================================================
// 段 D：源码级补充断言（行为级测不到的「顺序」与「不是同名单字」）
// ============================================================
//
// 行为级已经证明「UNC 被拒」「重放得 no-token」。这里再钉两条结构，因为
// 它们测的是**顺序**：同一段代码顺序错了，行为断言可能仍绿（例如把守卫挪到
// migrateRoot 之前一点，UNC 照样被拒，但合法 UNC 的拒绝时机就变了）。
// 断言前必须剥注释 —— 本项目的教训：注释里出现的同名字符串会让断言恒真/假红。
console.log('\n=== 段 D：源码级顺序/形态补充 ===\n')

function stripComments(src) {
  // 块注释先剥（保换行，保住行号与顺序），再剥行注释（**不剥字符串里的 `//`**）
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  return noBlock
    .split('\n')
    .map((line) => {
      let inS = null
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (inS !== null) {
          if (ch === '\\') { i++; continue }
          if (ch === inS) inS = null
          continue
        }
        if (ch === '"' || ch === "'" || ch === '`') { inS = ch; continue }
        if (ch === '/' && line[i + 1] === '/') return line.slice(0, i)
      }
      return line
    })
    .join('\n')
}

const CODE = stripComments(INDEX)

{
  // D-1 UNC 守卫必须在 looksAbsolute 之前，且复用平台感知的 isUncPath（R16）
  const guardRe = /if \(isUncPath\(rawTarget\)\)/
  const guard = CODE.match(guardRe)
  const looks = CODE.indexOf('const looksAbsolute = isAbsolute(rawTarget)')
  check('D1 源码里存在 UNC 守卫（复用平台感知 isUncPath）', guard !== null)
  check('D1 守卫位置在 looksAbsolute 之前',
    guard !== null && looks > 0 && guard.index < looks,
    `guard=${guard?.index} looksAbsolute=${looks}`)
  check('D1 守卫不写死 startsWith 前缀判据（改由 isUncPath 按平台分叉）',
    guard !== null && !guard[0].includes('startsWith'),
    guard?.[0])
  check('D1 isUncPath 按平台分叉（win32 拒 //，POSIX 放行 //）',
    /function isUncPath\(value,\s*platform = process\.platform\)\s*\{\s*\n\s*if \(platform === 'win32'\)/.test(CODE))
  const uncBody = INDEX.match(/function isUncPath\(value, platform = process\.platform\) \{[\s\S]*?\n\}/)?.[0]
  if (uncBody) {
    // eslint-disable-next-line no-new-func
    const isUncPath = new Function(`${uncBody}\nreturn isUncPath`)()
    check('D1 行为：POSIX isUncPath("//server/share") === false（路由放行）',
      isUncPath('//server/share', 'darwin') === false)
    check('D1 行为：Windows isUncPath("//server/share") === true（C2 拒）',
      isUncPath('//server/share', 'win32') === true)
    check('D1 行为：Windows isUncPath("\\\\server\\share") === true（C1 拒）',
      isUncPath('\\\\server\\share', 'win32') === true)
  } else {
    check('D1 isUncPath 函数体可抽出作行为断言', false)
  }
  // 反向：`~` 仍在校验白名单里（防止有人「顺手把 ~ 也删了」）
  check('D1 `~` 三种写法仍在校验白名单里',
    /rawTarget === '~'[\s\S]{0,160}rawTarget\.startsWith\('~\/'\)/.test(CODE),
    '~ 被误删会让「迁到用户主目录」这种合法用法变成 400')
}

{
  // D-2 删除路由里三步的顺序：前置 check → validateDeleteInput → consume
  const start = CODE.indexOf("path: '/api/dsh-memory/scope/delete/delete'")
  const end = CODE.indexOf("path: '/api/dsh-memory/", start + 10)
  const region = start >= 0 && end > start ? CODE.slice(start, end) : ''
  const iCheck = region.indexOf('scopeDeleteTokens.check(body.token, fingerprint)')
  const iValidate = region.indexOf('validateDeleteInput({')
  const iConsume = region.indexOf('scopeDeleteTokens.consume(body.token, fingerprint)')
  check('D2 能定位删除路由代码段', region.length > 200, `len=${region.length}`)
  check('D2 前置 check 在 validateDeleteInput 之前',
    iCheck > 0 && iValidate > 0 && iCheck < iValidate, `check=${iCheck} validate=${iValidate}`)
  check('D2 validateDeleteInput 在 consume 之前（保持一次性消费）',
    iValidate > 0 && iConsume > 0 && iValidate < iConsume, `validate=${iValidate} consume=${iConsume}`)
  check('D2 前置 check 只对 no-token / expired 提前返回（不拦指纹不符）',
    /preTok\.reason === 'no-token' \|\| preTok\.reason === 'expired'/.test(region),
    '若把 fingerprint-mismatch 也提前返回，TOCTOU 的错误码会从 409 变成 400')
}

// ============================================================
// 段 E：/api/dsh-memory/search 显式拒绝 topic（真实路由）
// ============================================================
//
// 2026-12-27：`dbStore.search` 本来就没有 topic 过滤，旧行为是「传了 topic 静默忽略」
// （`topic=闲聊` 与不带 topic 返回同样的 hits）。现在要求：
//   · 只要传了 topic（含空值 `topic=`、无值 `topic`）→ HTTP 400，文案说明
//     「search 不支持 topic 过滤」，且不返回 hits；
//   · 不带 topic 的 q+scope 正常请求仍然 200，结果里的 `topic` 字段照常展示；
//   · 参数检查在 q 校验**之前**（尽早拒绝）：缺 q 但带 topic 时，错误应是 topic 文案。
//   · 参数检查也在 dbStoreExists() **之前**（库不可用时带 topic 仍先 400，
//     不落回 503「记忆库不可用」）；不带 topic 时库不可用按 B16 走 503。
console.log('\n=== 段 E：/search 显式拒绝 topic（真实路由）===\n')

const searchRoute = routeMap.get('/api/dsh-memory/search')
const S_SEARCH = 'ScopeSearchTopic'
const SEARCH_TERM = '话题检索'
{
  // 种一条带 topic 的流水：既保证正常请求有 hits，也证明 topic 仍作为展示字段返回
  const db = createDbStore(path.join(APPLY_ROOT, 'memory.db'), {}, () => {})
  try {
    db.appendLog(S_SEARCH, `${SEARCH_TERM} 的种子流水：搜索样例`, {
      topic: '闲聊', summary: '话题检索种子', keywords: '话题检索',
    })
  } finally {
    db.close()
  }
  check('E0 前置：捕获到 /search 真实路由', typeof searchRoute?.handler === 'function')
}

const SEARCH_BASE = `/api/dsh-memory/search?q=${encodeURIComponent(SEARCH_TERM)}&scope=${encodeURIComponent(S_SEARCH)}`
const TOPIC_ERR_RE = /search 不支持 topic 过滤/
const TOPIC_DISPLAY_RE = /仅用于展示/

{
  // E-1 带 topic=闲聊 → 400（修复前是 200 且 hits 与不带 topic 相同）
  const r = await callRoute(searchRoute, {
    method: 'GET', urlPath: `${SEARCH_BASE}&topic=${encodeURIComponent('闲聊')}`,
  })
  check('E1 带 topic=闲聊 → 400', r.status === 400, String(r.status))
  check('E1 带 topic=闲聊 → ok:false', r.payload?.ok === false, JSON.stringify(r.payload).slice(0, 200))
  check('E1 带 topic=闲聊 → 文案说明 search 不支持 topic 过滤',
    TOPIC_ERR_RE.test(String(r.payload?.error ?? '')), String(r.payload?.error))
  check('E1 带 topic=闲聊 → 文案说明 topic 字段仅用于展示',
    TOPIC_DISPLAY_RE.test(String(r.payload?.error ?? '')), String(r.payload?.error))
  check('E1 带 topic=闲聊 → 不返回 hits', r.payload?.hits === undefined,
    JSON.stringify(r.payload).slice(0, 200))

  // E-2 空值 topic= → 同样 400（口径统一，不把空值当「没传」）
  const r2 = await callRoute(searchRoute, { method: 'GET', urlPath: `${SEARCH_BASE}&topic=` })
  check('E2 带 topic=（空值）→ 400', r2.status === 400, String(r2.status))
  check('E2 带 topic=（空值）→ 文案含「不支持 topic 过滤」',
    TOPIC_ERR_RE.test(String(r2.payload?.error ?? '')), String(r2.payload?.error))
  check('E2 带 topic=（空值）→ 不返回 hits', r2.payload?.hits === undefined)

  // E-2b 无值 topic（没有等号）→ 通过 has() 同样命中
  const r2b = await callRoute(searchRoute, { method: 'GET', urlPath: `${SEARCH_BASE}&topic` })
  check('E2b 带 topic（无值）→ 400', r2b.status === 400, String(r2b.status))
  check('E2b 带 topic（无值）→ 文案含「不支持 topic 过滤」',
    TOPIC_ERR_RE.test(String(r2b.payload?.error ?? '')), String(r2b.payload?.error))

  // E-3 反向对照：不带 topic 的正常 q+scope 必须仍然 200，且结果里 topic 照常展示
  const ok = await callRoute(searchRoute, { method: 'GET', urlPath: SEARCH_BASE })
  check('E3 不带 topic 的正常 q+scope → 200', ok.status === 200, String(ok.status))
  check('E3 带回 ok:true 与 hits 数组',
    ok.payload?.ok === true && Array.isArray(ok.payload?.hits), JSON.stringify(ok.payload).slice(0, 200))
  const hits = Array.isArray(ok.payload?.hits) ? ok.payload.hits : []
  check('E3 种子流水能被检索到（hits 非空）', hits.length > 0, `hits=${hits.length}`)
  check('E3 结果里的 topic 字段仍用于展示（=闲聊）',
    hits.some((h) => h?.topic === '闲聊'), hits.slice(0, 2).map((h) => h?.topic).join(','))
  // 带 summary=1 的另一种正常形态也不受影响
  const sum = await callRoute(searchRoute, { method: 'GET', urlPath: `${SEARCH_BASE}&summary=1` })
  check('E3b 不带 topic 的 summary=1 正常形态仍 200',
    sum.status === 200 && sum.payload?.summary === true && Array.isArray(sum.payload?.hits),
    JSON.stringify(sum.payload).slice(0, 200))

  // E-4 尽早拒绝：缺 q 但带 topic 时，先报 topic 不支持，而不是「需要 q 参数」
  const early = await callRoute(searchRoute, {
    method: 'GET',
    urlPath: `/api/dsh-memory/search?scope=${encodeURIComponent(S_SEARCH)}&topic=${encodeURIComponent('闲聊')}`,
  })
  check('E4 缺 q 但带 topic → 400', early.status === 400, String(early.status))
  check('E4 缺 q 但带 topic → 报的是 topic 文案（检查在 q 校验之前）',
    TOPIC_ERR_RE.test(String(early.payload?.error ?? '')) && !String(early.payload?.error ?? '').includes('需要 q 参数'),
    String(early.payload?.error))
}

{
  // E-5 库不可用（dbStoreExists() === false）时，带 topic 仍必须先 400。
  //     `dbStoreExists` 是 apply 闭包里的 `dbStore !== undefined`，外部改不了；
  //     把临时根的 `memory.db` 造成**目录**，`initDbStore()` 必失败（SQLite 打不开目录）
  //     → dbStore 保持 undefined，路由照常注册。真实路由、临时根、不碰真实库。
  const badRoot = tmpDir('db-unavailable')
  fs.mkdirSync(path.join(badRoot, 'memory.db'))
  const bad = makeFakeContext()
  apply(bad.ctx, { root: badRoot })
  const badSearch = bad.routes.find((r) => r.path === '/api/dsh-memory/search')
  check('E5 前置：库不可用场景捕获到 /search 真实路由', typeof badSearch?.handler === 'function')

  // 先把「库确实不可用」钉死：不带 topic 的请求必须走 B16 的 503「记忆库不可用」分支
  const downPlain = await callRoute(badSearch, { method: 'GET', urlPath: SEARCH_BASE })
  check('E5 前置：dbStoreExists() 确实为 false（不带 topic 仍 503「记忆库不可用」）',
    downPlain.status === 503 &&
      downPlain.payload?.ok === false &&
      String(downPlain.payload?.error ?? '').includes('记忆库不可用'),
    `status=${downPlain.status} error=${downPlain.payload?.error}`)

  const downWithTopic = await callRoute(badSearch, {
    method: 'GET', urlPath: `${SEARCH_BASE}&topic=${encodeURIComponent('闲聊')}`,
  })
  check('E5 库不可用 + 带 topic=闲聊 → 400', downWithTopic.status === 400, String(downWithTopic.status))
  check('E5 库不可用 + 带 topic → 文案是「不支持 topic 过滤」，不是「记忆库不可用」',
    TOPIC_ERR_RE.test(String(downWithTopic.payload?.error ?? '')) &&
      !String(downWithTopic.payload?.error ?? '').includes('记忆库不可用'),
    String(downWithTopic.payload?.error))
  check('E5 库不可用 + 带 topic → 不返回 hits', downWithTopic.payload?.hits === undefined)

  const downEmpty = await callRoute(badSearch, { method: 'GET', urlPath: `${SEARCH_BASE}&topic=` })
  check('E5b 库不可用 + 带空值 topic= → 400', downEmpty.status === 400, String(downEmpty.status))
  check('E5b 库不可用 + 带空值 topic= → 文案是 topic 不支持',
    TOPIC_ERR_RE.test(String(downEmpty.payload?.error ?? '')), String(downEmpty.payload?.error))
}

// ============================================================
console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (bad.length) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
}

// 清理临时根（Windows 上库句柄可能还没释放，重试几次）
try {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
} catch {
  console.log(`（临时目录清理失败，可手动删：${TMP}）`)
}

process.exit(fail === 0 ? 0 : 1)
