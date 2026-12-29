/**
 * B01 回归（真实 `apply()` 行为级 + 变异自证）：健康检查漏报 / 误报全绿。
 *
 * ## 守的三个缺陷
 *
 *   ① db 不可用时 `db:readable` 根本不 push → 其余项全绿还报「12 项全部就位」；
 *   ② `registeredCommand = true` 写在 `commands.register()` 之前（抛错仍 OK）；
 *   ③ `routes` 只要求 `>= 3` → 部分路由注册失败仍全绿。
 *
 * ## 怎么测（全部执行生产代码，不抄逻辑）
 *
 *   每个场景在子进程里用假 ctx 真调 `index.js` 的 `apply()`，等启动健康自检落盘后
 *   从真实 `/state` 路由读 `health`。场景：
 *     A 正常环境：13 项全部就位（db:readable / command:memory / routes 都在）；
 *     B 库不可用（memory.db 被占成目录）→ health 仍含 db:readable 且 ok:false，
 *       总数仍 13（不是 12 项全绿）；
 *     C `commands.register` 抛错 → command:memory 不通过 + registrationErrors 有记录；
 *     D 单条 route（/api/dsh-memory/log）注册抛错 → routes 不通过；
 *       其余路由仍成功注册且数量 > 3（证明旧 `>= 3` 判据会放过它）；
 *     E 显式 root 非法被忽略（R16 复查修复，2026-12-29）：rootIgnoredReason 非空时
 *       必须出现条件性健康项 config:root-ignored（ok:false，总数 13+1=14），原因
 *       文案进 detail（面板/状态行可见）；正常环境（A–D）不多项。
 *       预写指针指向临时根：resolveRoot 丢弃非法显式 root 后走指针分支，
 *       避免盘符探测碰到真实 D:\dsh-fatfishdream-memory。
 *
 * 父进程拿同一份套件在系统临时目录的源码副本上做 9 个变异（M1…M9），
 * 每个变异必须让至少一条**行为**断言变红；用完清理临时目录与副本，不留 .mutbak。
 *
 * 安全边界：进 `apply` 前把 USERPROFILE / HOME / DSH_HOME 指到临时目录
 * （否则会覆盖用户真实记忆根指针）；全部使用临时根，不碰 D:\dsh-fatfishdream-memory
 * 与任何真实 memory.db；不运行 meta-mutation-test.mjs（它会真改生产文件）。
 *
 * 用法：node _dbpreview/selfcheck-audit-b01-health-check-completeness.mjs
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
const SRC = fs.readFileSync(INDEX, 'utf8')
const SRC_SHA = createHash('sha256').update(SRC).digest('hex')
const RESULT_MARKER = '__B01_RESULT__'
const noop = () => {}

/**
 * R18-B01：独立预期路由清单（与 index.js 的 routes 表/EXPECTED_ROUTE_PATHS 不共用数据源）。
 * 交叉校验「实际注册集合」与这份清单：routes 表少一条/多一条都必须变红。
 */
const INDEPENDENT_EXPECTED_ROUTES = [
  '/api/dsh-memory/state',
  '/api/dsh-memory/entries',
  '/api/dsh-memory/entry',
  '/api/dsh-memory/archive',
  '/api/dsh-memory/stats-breakdown',
  '/api/dsh-memory/entry/update',
  '/api/dsh-memory/entry/create',
  '/api/dsh-memory/log',
  '/api/dsh-memory/purge',
  '/api/dsh-memory/vacuum',
  '/api/dsh-memory/heartbeat',
  '/api/dsh-memory/entry/delete',
  '/api/dsh-memory/entry/topic',
  '/api/dsh-memory/entry/status',
  '/api/dsh-memory/entry/upgrade-global',
  '/api/dsh-memory/persona-check',
  '/api/dsh-memory/client-report',
  '/api/dsh-memory/search',
  '/api/dsh-memory/root/move',
  '/api/dsh-memory/project/move',
  '/api/dsh-memory/scope/rename',
  '/api/dsh-memory/scope/list',
  '/api/dsh-memory/enhancements',
  '/api/dsh-memory/scope/delete/unlock',
  '/api/dsh-memory/scope/delete/status',
  '/api/dsh-memory/scope/delete/arm',
  '/api/dsh-memory/scope/delete/delete',
]

function makeFakeCtx(opts = {}) {
  const routes = []
  const events = []
  const handlers = {}
  const lifeDisposers = []
  const systemPrompt = {
    context: () => noop,
    section: () => noop,
  }
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    on: (name, handler) => {
      events.push(name)
      handlers[name] = handler
      return noop
    },
    effect: (factory) => {
      const d = typeof factory === 'function' ? factory() : undefined
      if (typeof d === 'function') lifeDisposers.push(d)
      return noop
    },
    get: () => undefined,
    inject: (names, cb) => {
      const injected = { effect: ctx.effect, on: ctx.on, logger: ctx.logger }
      if (names.includes('webServer')) {
        injected.webServer = {
          register: (route) => {
            if (opts.routeThrows && opts.routeThrows.path === route.path) {
              throw new Error(opts.routeThrows.message ?? 'boom-route')
            }
            routes.push(route)
            return noop
          },
          getOrigin: () => 'http://127.0.0.1:7859',
        }
      }
      if (names.includes('commands')) {
        injected.commands = {
          register: () => {
            if (opts.commandThrows) {
              throw opts.commandThrows instanceof Error
                ? opts.commandThrows
                : new Error(String(opts.commandThrows))
            }
            return noop
          },
        }
      }
      if (names.includes('agents')) injected.agents = { list: () => [] }
      cb(injected)
      return noop
    },
    systemPrompt,
    fiber: undefined,
  }
  return { ctx, routes, events, handlers, lifeDisposers }
}

function makeReq({ method = 'GET', headers = {}, body = undefined } = {}) {
  const buf = body === undefined
    ? Buffer.alloc(0)
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return {
    method,
    headers: { host: '127.0.0.1:7859', 'x-dsh-memory-intent': '1', ...headers },
    async *[Symbol.asyncIterator]() {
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

async function call(routes, routePath, reqOpts) {
  const route = routes.find((r) => r.path === routePath)
  if (!route) throw new Error('route not captured: ' + routePath)
  const { out, res } = makeRes()
  await route.handler(makeReq(reqOpts), res)
  return out
}

/** 等本次 apply 的启动健康自检落盘（每个场景都是全新模块实例，不会有陈旧 healthState）。 */
async function waitHealth(f, ms = 9000, step = 25) {
  const until = Date.now() + ms
  let last
  while (Date.now() < until) {
    try {
      last = await call(f.routes, '/api/dsh-memory/state', { method: 'GET' })
    } catch {
      last = undefined
    }
    if (last?.payload?.health?.checked === true) return last
    await new Promise((r) => setTimeout(r, step))
  }
  return last
}

/**
 * 对给定源码路径跑整套 B01 行为断言（真实源码与变异副本共用）。
 * 每个场景用独立 query 导入 → 独立模块实例（独立 healthState），互不串扰。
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
  const baseUrl = pathToFileURL(indexPath).href
  let seq = 0

  async function scenario(tag, prepare, ctxOpts, assertFn, applyOpts) {
    try {
      const mod = await import(
        `${baseUrl}?b01=${encodeURIComponent(tag)}-${++seq}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`
      )
      const root = path.join(workRoot, `root-${tag}-${seq}`)
      fs.mkdirSync(root, { recursive: true })
      if (prepare) prepare(root)
      const f = makeFakeCtx(ctxOpts ?? {})
      let threw = null
      try {
        // applyOpts：默认用临时根；场景 E 传非法显式 root 触发 rootIgnoredReason
        mod.apply(f.ctx, applyOpts ?? { root })
      } catch (e) {
        threw = e
      }
      eq(`${tag}: apply 不抛错`, threw === null, threw ? String(threw?.message ?? threw) : '')
      const st = await waitHealth(f)
      const h = st?.payload?.health
      assertFn(f, st, h)
    } catch (e) {
      eq(`${tag}: 场景执行异常`, false, String(e?.message ?? e))
    }
  }

  // ---- A 正常环境 ----
  await scenario('A-normal', null, {}, (f, st, h) => {
    eq(
      'A1: /state 200 且 health 契约字段齐全',
      st?.status === 200 &&
        h &&
        typeof h.checked === 'boolean' &&
        typeof h.ok === 'boolean' &&
        typeof h.total === 'number' &&
        Array.isArray(h.failed) &&
        Array.isArray(h.registrationErrors) &&
        Array.isArray(h.detail) &&
        typeof h.checkedAt === 'string',
      JSON.stringify(h),
    )
    eq(
      'A2: 正常环境健康检查通过：13 项全部就位',
      h?.ok === true &&
        h?.total === 13 &&
        Array.isArray(h?.failed) &&
        h.failed.length === 0 &&
        Array.isArray(h?.detail) &&
        h.detail.length === 13,
      JSON.stringify(h),
    )
    eq(
      'A3: 正常环境包含 OK db:readable / command:memory / routes',
      Array.isArray(h?.detail) &&
        h.detail.some((d) => d.startsWith('OK db:readable')) &&
        h.detail.some((d) => d.startsWith('OK command:memory')) &&
        h.detail.some((d) => d.startsWith('OK routes')),
      JSON.stringify(h?.detail),
    )
    eq(
      'A4: registrationErrors 为空',
      Array.isArray(h?.registrationErrors) && h.registrationErrors.length === 0,
      JSON.stringify(h?.registrationErrors),
    )
    eq(
      'A5: 路由实际注册数 > 3（旧 >=3 判据无法区分部分失败）',
      f.routes.length > 3,
      `routes=${f.routes.length}`,
    )
    const got = f.routes.map((r) => r.path)
    const missing = INDEPENDENT_EXPECTED_ROUTES.filter((p) => !got.includes(p))
    const unexpected = got.filter((p) => !INDEPENDENT_EXPECTED_ROUTES.includes(p))
    eq(
      'A6: 实际注册路由与独立预期清单逐条一致（不多不少）',
      missing.length === 0 && unexpected.length === 0 && got.length === INDEPENDENT_EXPECTED_ROUTES.length,
      `registered=${got.length} expected=${INDEPENDENT_EXPECTED_ROUTES.length} ` +
        `missing=${JSON.stringify(missing)} unexpected=${JSON.stringify(unexpected)}`,
    )
  })

  // ---- B db 不可用 ----
  await scenario(
    'B-db-unavailable',
    (root) => fs.mkdirSync(path.join(root, 'memory.db'), { recursive: true }),
    {},
    (f, st, h) => {
      const dbLine = Array.isArray(h?.detail)
        ? h.detail.find((d) => d.startsWith('FAIL db:readable'))
        : undefined
      eq(
        'B1: db 不可用时 db:readable 仍被 push 且 ok:false（不是漏项）',
        Array.isArray(h?.detail) &&
          h.detail.length === 13 &&
          typeof dbLine === 'string' &&
          dbLine.startsWith('FAIL db:readable: ') &&
          dbLine.length > 'FAIL db:readable: '.length,
        JSON.stringify(h?.detail),
      )
      eq(
        'B2: db 不可用时绝不报全绿（ok=false 且 failed 含 db:readable）',
        h?.ok === false && Array.isArray(h?.failed) && h.failed.includes('db:readable'),
        JSON.stringify(h),
      )
      eq(
        'B3: 总数不缩水（仍是 13 项，不是 12 项全绿）',
        h?.total === 13 &&
          Array.isArray(h?.failed) &&
          h.failed.length === 1 &&
          h.failed[0] === 'db:readable',
        JSON.stringify({ total: h?.total, failed: h?.failed }),
      )
    },
  )

  // ---- C commands.register 抛错 ----
  await scenario(
    'C-command-throws',
    null,
    { commandThrows: new Error('boom-command') },
    (f, st, h) => {
      eq(
        'C1: commands.register 抛错 → command:memory 失败、不误报 OK',
        h?.ok === false &&
          Array.isArray(h?.failed) &&
          h.failed.length === 1 &&
          h.failed[0] === 'command:memory',
        JSON.stringify(h),
      )
      eq(
        'C2: register 抛错的原因写入 registrationErrors',
        Array.isArray(h?.registrationErrors) &&
          h.registrationErrors.some(
            (e) => e.startsWith('command:memory: ') && e.includes('boom-command'),
          ),
        JSON.stringify(h?.registrationErrors),
      )
      eq(
        'C3: detail 含 FAIL command:memory: boom-command',
        Array.isArray(h?.detail) &&
          h.detail.some(
            (d) => d.startsWith('FAIL command:memory: ') && d.includes('boom-command'),
          ),
        JSON.stringify(h?.detail),
      )
      eq('C4: 总数仍 13 项', h?.total === 13, String(h?.total))
    },
  )

  // ---- D 单条 route 注册抛错 ----
  await scenario(
    'D-route-throws',
    null,
    { routeThrows: { path: '/api/dsh-memory/log', message: 'boom-route-log' } },
    (f, st, h) => {
      eq(
        'D1: 前置：部分路由注册失败但成功数仍 >3（旧 >=3 会误报绿）',
        f.routes.length > 3 &&
          !f.routes.some((r) => r.path === '/api/dsh-memory/log') &&
          f.routes.some((r) => r.path === '/api/dsh-memory/state'),
        `routes=${f.routes.length}`,
      )
      eq(
        'D2: 单条 route 注册失败 → routes 失败（精确比对，不全绿）',
        h?.ok === false &&
          Array.isArray(h?.failed) &&
          h.failed.length === 1 &&
          h.failed[0] === 'routes',
        JSON.stringify({ ok: h?.ok, failed: h?.failed }),
      )
      eq(
        'D3: 失败路由记入 registrationErrors',
        Array.isArray(h?.registrationErrors) &&
          h.registrationErrors.some(
            (e) => e.startsWith('/api/dsh-memory/log: ') && e.includes('boom-route-log'),
          ),
        JSON.stringify(h?.registrationErrors),
      )
      eq(
        'D4: detail 含 FAIL routes',
        Array.isArray(h?.detail) && h.detail.some((d) => d.startsWith('FAIL routes')),
        JSON.stringify(h?.detail),
      )
      eq('D5: 总数仍 13 项', h?.total === 13, String(h?.total))
    },
  )

  // ---- E 显式 root 非法被忽略（R16 复查修复 2026-12-29：rootIgnoredReason 条件性健康项）----
  // 此前 rootIgnoredReason 只躺在 /state 上没有任何消费方；修复后必须在健康检查里
  // 以条件项 config:root-ignored 露出（ok:false，原因进 detail），正常环境不多项。
  await scenario(
    'E-root-ignored',
    (root) => {
      // 预写指针指向临时根：resolveRoot 丢弃非法显式 root 后走指针分支选址，
      // 记忆根落在临时目录里 —— 避免盘符探测碰到真实 D:\dsh-fatfishdream-memory。
      const pointerRoot = path.join(root, 'pointer-root')
      fs.mkdirSync(pointerRoot, { recursive: true })
      fs.writeFileSync(path.join(pointerRoot, 'state.json'), '{}', 'utf8')
      const home = path.join(path.dirname(root), 'home')
      fs.mkdirSync(path.join(home, '.dsh'), { recursive: true })
      fs.writeFileSync(
        path.join(home, '.dsh', 'memory-root.json'),
        JSON.stringify({ root: pointerRoot, savedAt: new Date().toISOString() }, null, 2) + '\n',
        'utf8',
      )
    },
    {},
    (f, st, h) => {
      eq(
        'E1: 前置：/state 的 rootIgnoredReason 非空（配置确实被安全守卫丢弃）',
        typeof st?.payload?.rootIgnoredReason === 'string' && st.payload.rootIgnoredReason.length > 0,
        JSON.stringify(st?.payload?.rootIgnoredReason),
      )
      eq(
        'E2: rootIgnoredReason 非空 → 条件性健康项 config:root-ignored 出现且是唯一失败项',
        h?.ok === false && Array.isArray(h?.failed) && h.failed.length === 1 &&
          h.failed[0] === 'config:root-ignored',
        JSON.stringify({ ok: h?.ok, total: h?.total, failed: h?.failed }),
      )
      eq(
        'E3: 总数 13+1=14（既有 13 项不删不变形，只条件性追加一项）',
        h?.total === 14 && Array.isArray(h?.detail) && h.detail.length === 14,
        JSON.stringify({ total: h?.total }),
      )
      eq(
        'E4: detail 含 FAIL config:root-ignored: <原因>（面板 / 状态行可见原因）',
        Array.isArray(h?.detail) && h.detail.some(
          (d) => d.startsWith('FAIL config:root-ignored: ') &&
            d.length > 'FAIL config:root-ignored: '.length,
        ),
        JSON.stringify(h?.detail),
      )
    },
    // 非法显式 root（相对路径）：Windows 上 B08 判据丢弃它并改用自动选址
    { root: 'invalid-explicit-root-not-absolute' },
  )

  return results
}

/**
 * 变异清单：每个 from/to 在源码里必须唯一匹配。
 * 全部是行为级变异，锚点唯一性会在父进程里先断言。
 */
const MUTANTS = [
  {
    id: 'M1',
    label: 'db 不可用时恢复「不 push db:readable」',
    replacements: [
      {
        from:
          "      } else {\n" +
          "        // B01：dbStore 未打开（undefined / 打开失败）时也必须 push 一项失败，\n" +
          "        // 不能少一项还报「全部就位」。失败原因来自 initDbStore 的 catch。\n" +
          "        checks.push({\n" +
          "          name: 'db:readable',\n" +
          "          ok: false,\n" +
          "          detail: dbStoreError ?? 'dbStore 未初始化（记忆库不可用）',\n" +
          "        })\n" +
          "      }\n",
        to: '      }\n',
      },
    ],
  },
  {
    id: 'M2',
    label: '恢复旧命令注册行为：flag 提前置位且失败不记 registrationErrors',
    replacements: [
      {
        from:
          '          const disposer = injected.commands.register({\n' +
          "            name: 'memory',\n",
        to:
          '          registeredCommand = true\n' +
          '          const disposer = injected.commands.register({\n' +
          "            name: 'memory',\n",
      },
      {
        from:
          '          // B01：只有 register 成功之后才置位，抛错时不会误报 OK。\n' +
          '          registeredCommand = true\n' +
          "          diag('command-registered')\n" +
          '          return disposer\n',
        to: "          diag('command-registered')\n" + '          return disposer\n',
      },
      {
        from:
          '      const message = String(error?.message ?? error)\n' +
          '      registrationErrors.push(`command:memory: ${message}`)\n' +
          "      diag('command-FAILED', { message })\n",
        to:
          '      const message = String(error?.message ?? error)\n' +
          "      diag('command-FAILED', { message })\n",
      },
    ],
  },
  {
    id: 'M3',
    label: 'routes 退回「>= 3」判据',
    replacements: [
      {
        from:
          '      const missingRoutes = expectedRoutes.filter((p) => !registeredRoutes.includes(p))\n' +
          '      const unexpectedRoutes = registeredRoutes.filter((p) => !expectedRoutes.includes(p))\n' +
          '      checks.push({\n' +
          "        name: 'routes',\n" +
          '        ok:\n' +
          '          routeTableReady === true &&\n' +
          '          expectedRoutes.length > 0 &&\n' +
          '          missingRoutes.length === 0 &&\n' +
          '          unexpectedRoutes.length === 0 &&\n' +
          '          registeredRoutes.length === expectedRoutes.length,\n' +
          '        detail: registeredRoutes,\n' +
          '      })\n',
        to:
          '      checks.push({\n' +
          "        name: 'routes',\n" +
          '        ok: registeredRoutes.length >= 3,\n' +
          '        detail: registeredRoutes,\n' +
          '      })\n',
      },
    ],
  },
  {
    id: 'M4',
    label: '预期清单写死不包含 scope/delete 路由（正常环境误报）',
    replacements: [
      {
        from: '    expectedRoutes = [...EXPECTED_ROUTE_PATHS]\n',
        to:
          '    expectedRoutes = EXPECTED_ROUTE_PATHS.filter(\n' +
          "      (p) => !p.startsWith('/api/dsh-memory/scope/delete/')\n" +
          '    )\n',
      },
    ],
  },
  {
    id: 'M5',
    label: 'routes 只查多出项、不查缺失项（部分失败仍绿）',
    replacements: [
      {
        from:
          '        ok:\n' +
          '          routeTableReady === true &&\n' +
          '          expectedRoutes.length > 0 &&\n' +
          '          missingRoutes.length === 0 &&\n' +
          '          unexpectedRoutes.length === 0 &&\n' +
          '          registeredRoutes.length === expectedRoutes.length,\n',
        to:
          '        ok:\n' +
          '          routeTableReady === true &&\n' +
          '          expectedRoutes.length > 0 &&\n' +
          '          unexpectedRoutes.length === 0,\n',
      },
    ],
  },
  {
    id: 'M6',
    label: '命令注册失败不写 registrationErrors',
    replacements: [
      {
        from:
          '      const message = String(error?.message ?? error)\n' +
          '      registrationErrors.push(`command:memory: ${message}`)\n' +
          "      diag('command-FAILED', { message })\n",
        to:
          '      const message = String(error?.message ?? error)\n' +
          "      diag('command-FAILED', { message })\n",
      },
    ],
  },
  {
    id: 'M7',
    label: 'routes 表少一条路由（删掉 scope/delete/delete）→ 独立预期清单必须抓到',
    replacements: [
      {
        from: '    routes.push(...scopeDeleteRoutes)\n',
        to: '    routes.push(...scopeDeleteRoutes.slice(0, 3))\n',
      },
    ],
  },
  {
    id: 'M8',
    label: 'routes 表多一条路由（注入额外探针路由）→ 独立预期清单必须抓到',
    replacements: [
      {
        from: '    routes.push(...scopeDeleteRoutes)\n',
        to:
          '    routes.push(...scopeDeleteRoutes)\n' +
          "    routes.push({ kind: 'exact', path: '/api/dsh-memory/unexpected-probe', handler: async () => {} })\n",
      },
    ],
  },
  {
    id: 'M9',
    label: 'rootIgnoredReason 条件性健康项整段删除（回到「仅 /state 暴露无消费方」状态）',
    replacements: [
      {
        from:
          '      if (store?.rootIgnoredReason) {\n' +
          "        checks.push({\n" +
          "          name: 'config:root-ignored',\n" +
          '          ok: false,\n' +
          '          detail: String(store.rootIgnoredReason),\n' +
          '        })\n' +
          '      }\n',
        to: '',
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
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-health-check-'))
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

  // ---- ⓪ 真实源码 ----
  console.log('=== ⓪ 真实源码行为断言（真实 apply + 真实 /state） ===\n')
  const real = runCase(INDEX, path.join(TMP, 'real-session'))
  if (real.err) {
    check('真实源码：子进程套件执行成功', false, real.err)
  } else {
    check(
      '真实源码：套件产出全部断言（没有空套件假绿）',
      Array.isArray(real.results) && real.results.length >= 17,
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
  console.log('\n=== ① 变异自证：临时副本改回旧行为，每次必须红 >= 1 条行为断言 ===\n')
  for (const mu of MUTANTS) {
    let mutated = SRC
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
    if (!anchorsOk || mutated === SRC) {
      check(`${mu.id}：变异已生效`, false, anchorsOk ? '字符串未改变' : '锚点不唯一')
      continue
    }

    const copyDir = path.join(TMP, `${mu.id}-plugin`)
    fs.cpSync(REPO, copyDir, { recursive: true })
    const copyIndex = path.join(copyDir, 'index.js')
    fs.writeFileSync(copyIndex, mutated, 'utf8')
    const chk = runCaptured(['--check', copyIndex], { cwd: TMP, timeout: 60000 })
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
    // 只认行为断言变红：子进程崩了 / apply 抛错不算「证明」
    const redBehavior = red.filter(
      (r) => !r.name.endsWith('场景执行异常') && !r.name.endsWith('apply 不抛错'),
    )
    console.log(
      `  ${mu.id}（${mu.label}）：红 ${red.length}/${results.length} 条` +
        (red.length ? ` —— ${red.slice(0, 3).map((r) => r.name).join('；')}` : ''),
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
    .filter((f) => f.startsWith('b01-health-check-'))
  check('系统临时目录无 b01 残留', leftovers.length === 0, JSON.stringify(leftovers))
  check(
    '生产 index.js 未被改动（SHA256 前后一致）',
    sha256File(INDEX) === SRC_SHA,
    sha256File(INDEX),
  )
  const mutbaks = findMutbaks(WORKSPACE)
  check('工作区无 .mutbak 残留', mutbaks.length === 0, JSON.stringify(mutbaks))

  console.log('\n' + '─'.repeat(66))
  if (fail === 0) {
    console.log(`\n✅ 全部通过：${pass} 通过 / 0 失败`)
  } else {
    console.log(`\n❌ ${pass} 通过 / ${fail} 失败`)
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
  process.env.DSH_MEMORY_ALLOW_SCOPE_DELETE = '0'
  const results = await runSuite(indexPath, workRoot)
  process.stdout.write('\n' + RESULT_MARKER + JSON.stringify(results) + '\n')
  process.exit(0)
} else {
  await main()
}
