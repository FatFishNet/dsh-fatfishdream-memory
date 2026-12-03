/**
 * HTTP 路由准入检查的回归（2026-12-04，对应市场安全提示）。
 *
 * ## 为什么需要它
 *
 * 市场维护者合并 PR 后往描述里加了一句：
 *   「Its HTTP routes have no DSH access check, so a web page open in your
 *     browser could call them.」
 * 那句话是真的，而且 2026-12-04 实测确认：伪造 Origin 的请求返回 **200**。
 *
 * ## 这个脚本守什么
 *
 * 判据分两类，**都必须有**：
 *
 *   A. **该挡的挡住** —— 跨站网页请求必须 403
 *   B. **不该挡的不能挡** —— 写流水、查记忆、GUI 必须照常 200
 *
 * ⚠️ B 类比 A 类更要紧。本项目用户明确要求过「写流水和查记忆完全不受影响」；
 * 而这两条路径的真实形态是：
 *   · 写流水：`Invoke-RestMethod` → **没有 Origin、没有 Sec-Fetch-Site**
 *   · 查记忆：同上
 *   · GUI：有 Origin（同源）、无 cross-site 标记
 *
 * ## 为什么测纯函数而不是起服务
 *
 * 判断逻辑是纯的（只读 `req.headers`）。抽出来直接喂 headers 表，
 * 比起 HTTP 服务可靠 —— 不起服务就不会占端口、不会引入 flaky、
 * 也不会因为「端口每次启动都变」而让断言随机失败（本项目记过这个坑）。
 *
 * ## 反向验证
 *
 * 第 5 段会故意把判断逻辑改坏，断言**必须变红**。没有这一段，
 * 前面全绿也可能什么都没测到（本项目 2026-12-03 在迁移窗口测试上栽过）。
 */
import fs from 'node:fs'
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
const INDEX_PATH = path.join(REPO, 'dsh-fatfishdream-memory/index.js')
const INDEX = fs.readFileSync(INDEX_PATH, 'utf8')

// ============================================================
// 从源码里抽出纯函数（不 import 整个插件 —— 它需要 DSH 运行时）
// ============================================================
//
// 抽三个：hostnameOf / isLoopbackHostname / checkRequestSource。
// 手法与 verify-copytree-failure.mjs 抽 copyTree 一致：大括号配对。
function extractFn(src, pattern) {
  const m = src.match(pattern)
  if (!m) return null
  const start = m.index + m[0].length - 1
  let depth = 0
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(m.index, i + 1)
    }
  }
  return null
}

const fnHostnameOf = extractFn(INDEX, /const hostnameOf = \(hostHeader\) => \{/)
const fnIsLoopback = extractFn(INDEX, /const isLoopbackHostname = \(hostname\) => \{/)
const fnCheckSource = extractFn(INDEX, /const checkRequestSource = \(req\) => \{/)

check('能从源码抽出 hostnameOf', fnHostnameOf !== null, '源码结构变了？')
check('能从源码抽出 isLoopbackHostname', fnIsLoopback !== null)
check('能从源码抽出 checkRequestSource', fnCheckSource !== null)

if (fnHostnameOf === null || fnIsLoopback === null || fnCheckSource === null) {
  console.log('\n❌ 抽不出判断函数 —— 本测试失效（源码结构已变）')
  process.exit(2)
}

// eslint-disable-next-line no-new-func
const factory = new Function(
  `${fnHostnameOf}\n${fnIsLoopback}\n${fnCheckSource}\nreturn checkRequestSource`,
)
const checkRequestSource = factory()

const req = (headers) => ({ headers })

// ============================================================
console.log('\n=== 1. 不该挡的：写流水 / 查记忆 / GUI 必须放行 ===\n')
{
  // ① 模型的 Invoke-RestMethod：没有 Origin，没有 Sec-Fetch-Site
  const r1 = checkRequestSource(req({ host: '127.0.0.1:14260' }))
  check('★ 无 Origin、无 Sec-Fetch-Site（模型写流水）→ 放行', r1.ok === true, JSON.stringify(r1))

  // ② 查记忆同样形态
  const r2 = checkRequestSource(req({ host: '127.0.0.1:14260', connection: 'keep-alive' }))
  check('★ 查记忆同形态 → 放行', r2.ok === true, JSON.stringify(r2))

  // ③ GUI 同源请求
  const r3 = checkRequestSource(req({
    host: '127.0.0.1:14260',
    origin: 'http://127.0.0.1:14260',
    'sec-fetch-site': 'same-origin',
  }))
  check('GUI 同源（Origin 匹配）→ 放行', r3.ok === true, JSON.stringify(r3))

  // ④ localhost 写法（浏览器有时用这个）
  const r4 = checkRequestSource(req({
    host: 'localhost:14260',
    origin: 'http://localhost:14260',
    'sec-fetch-site': 'same-origin',
  }))
  check('localhost 同源 → 放行', r4.ok === true, JSON.stringify(r4))

  // ⑤ same-site（不是 cross-site）应放行
  const r5 = checkRequestSource(req({
    host: '127.0.0.1:14260',
    origin: 'http://127.0.0.1:14260',
    'sec-fetch-site': 'same-site',
  }))
  check('same-site 非 cross-site → 放行', r5.ok === true, JSON.stringify(r5))

  // ⑥ 没有 Sec-Fetch-Site 但有同源 Origin（部分客户端）
  const r6 = checkRequestSource(req({
    host: '127.0.0.1:14260',
    origin: 'http://127.0.0.1:14260',
  }))
  check('无 Sec-Fetch-Site 但 Origin 同源 → 放行', r6.ok === true, JSON.stringify(r6))
}

// ============================================================
console.log('\n=== 2. 该挡的：跨站网页请求必须 403 ===\n')
{
  // ① 跨站 Origin + cross-site 标记（最典型的恶意网页）
  const a = checkRequestSource(req({
    host: '127.0.0.1:14260',
    origin: 'https://evil.example.com',
    'sec-fetch-site': 'cross-site',
  }))
  check('★ 跨站 Origin + cross-site → 403', a.ok === false && a.status === 403, JSON.stringify(a))

  // ② 只有 Origin 跨站（没有 Sec-Fetch-Site）
  const b = checkRequestSource(req({
    host: '127.0.0.1:14260',
    origin: 'https://evil.example.com',
  }))
  check('★ 仅跨站 Origin（无 Sec-Fetch-Site）→ 403', b.ok === false && b.status === 403, JSON.stringify(b))

  // ③ 只有 cross-site 标记（Origin 被剥掉）
  const c = checkRequestSource(req({
    host: '127.0.0.1:14260',
    'sec-fetch-site': 'cross-site',
  }))
  check('★ 仅 cross-site 标记 → 403', c.ok === false && c.status === 403, JSON.stringify(c))

  // ④ DNS rebinding：Host 是外部域名
  const d = checkRequestSource(req({
    host: 'evil.example.com:14260',
    origin: 'http://evil.example.com:14260',
    'sec-fetch-site': 'same-origin',
  }))
  check('★ Host 非 loopback（DNS rebinding）→ 403',
    d.ok === false && d.reason === 'host-not-loopback', JSON.stringify(d))

  // ⑤ Host 缺失
  const e = checkRequestSource(req({}))
  check('Host 缺失 → 403', e.ok === false && e.status === 403, JSON.stringify(e))

  // ⑥ Origin 不是合法 URL
  const f = checkRequestSource(req({ host: '127.0.0.1:1', origin: 'not-a-url' }))
  check('Origin 非法 → 403', f.ok === false && f.status === 403, JSON.stringify(f))

  // ⑦ Origin 是 null（沙箱 iframe / file://）
  const g = checkRequestSource(req({ host: '127.0.0.1:1', origin: 'null' }))
  check('Origin 为 null（沙箱 iframe）→ 403', g.ok === false && g.status === 403, JSON.stringify(g))
}

// ============================================================
console.log('\n=== 3. hostnameOf 的边界（IPv6 / 端口 / 大小写）===\n')
{
  check('127.0.0.1:3000 → 127.0.0.1', hostname('127.0.0.1:3000') === '127.0.0.1')
  check('[::1]:3000 → [::1]', hostname('[::1]:3000') === '[::1]')
  check('[::1] → [::1]', hostname('[::1]') === '[::1]')
  check('LOCALHOST:80 → localhost（小写归一）', hostname('LOCALHOST:80') === 'localhost')
  check('无端口 127.0.0.1 → 127.0.0.1', hostname('127.0.0.1') === '127.0.0.1')
  check('空字符串 → null', hostname('') === null)
  check('undefined → null', hostname(undefined) === null)
}
function hostname(h) {
  // 复用被测函数：用一次合法请求反推 hostname 的解析结果太绕，
  // 这里直接从源码工厂里多取一个函数。
  // eslint-disable-next-line no-new-func
  const f = new Function(`${fnHostnameOf}\nreturn hostnameOf`)()
  return f(h)
}

// ============================================================
console.log('\n=== 4. isLoopbackHostname 的边界 ===\n')
{
  // isLoopbackHostname 不依赖 hostnameOf，单独构造即可。
  // ⚠️ 第一版误写成 `${fnIsLoopback}${fnHostnameOf}` 再接 return —— 两个函数
  //    体直接相连、中间没有换行，拼出了 `}const hostnameOf = ...` 这种非法代码。
  //    （2026-12-04 实撞；教训：抽函数拼接时每个片段后面必须补换行。）
  // eslint-disable-next-line no-new-func
  const g = new Function(`${fnIsLoopback}\nreturn isLoopbackHostname`)()
  check('localhost 是 loopback', g('localhost') === true)
  check('127.0.0.1 是 loopback', g('127.0.0.1') === true)
  check('127.1.2.3 是 loopback', g('127.1.2.3') === true)
  check('[::1] 是 loopback', g('[::1]') === true)
  check('::1 是 loopback', g('::1') === true)
  check('127.0.0.256 不是 loopback（超范围）', g('127.0.0.256') === false)
  check('192.168.1.1 不是 loopback', g('192.168.1.1') === false)
  check('evil.com 不是 loopback', g('evil.com') === false)
  check('null 不是 loopback', g(null) === false)
}

// ============================================================
console.log('\n=== 5. 反向验证：把判断改坏，第 2 段必须变红 ===\n')
//
// 这一段是整个脚本的价值所在。做法：把 checkRequestSource 里
// 「cross-site → 403」那条删掉，断言此时恶意请求**会**被放行。
// 如果这里仍然是「被挡住」，说明第 2 段的绿是假的。
{
  const broken = fnCheckSource.replace(
    /if \(site === 'cross-site'\) \{[\s\S]*?\n      \}/,
    "if (false) {\n        return { ok: false, status: 403, reason: 'cross-site' }\n      }",
  )
  check('能构造出「去掉了 cross-site 判断」的变异版', broken !== fnCheckSource,
    '正则没匹配上 —— 源码结构变了，本段失效')

  if (broken !== fnCheckSource) {
    // eslint-disable-next-line no-new-func
    const brokenFn = new Function(
      `${fnHostnameOf}\n${fnIsLoopback}\n${broken}\nreturn checkRequestSource`,
    )()
    // 去掉 cross-site 判断后，只带 cross-site 标记、无 Origin 的请求会被放行
    const r = brokenFn(req({ host: '127.0.0.1:14260', 'sec-fetch-site': 'cross-site' }))
    check(
      '★ 反向：去掉 cross-site 判断后，该请求**被放行**（证明第 2 段测的是真东西）',
      r.ok === true,
      `期望变异版放行，实际 ${JSON.stringify(r)}`,
    )
  }
}

// ============================================================
console.log('\n=== 6. 源码级：检查必须包在注册点，不能只在某几条 handler 里 ===\n')
{
  // 判据：`webServer.register(withSourceCheck(route))` —— 注册时包，
  // 结构上不可能漏。若改成在 handler 内部各调一次，这里会变红。
  check('注册点调用了 withSourceCheck',
    /webServer\.register\(withSourceCheck\(route\)\)/.test(INDEX),
    '若注册点没包，说明有路由没被保护')

  // 反向：确认没有「直接注册原始 route」的残留
  const directRegisters = (INDEX.match(/webServer\.register\((?!withSourceCheck)/g) ?? []).length
  check('没有绕过检查的直接注册', directRegisters === 0,
    `发现 ${directRegisters} 处 webServer.register( 没走 withSourceCheck`)

  check('被拒请求会留痕（route-rejected）', /diag\('route-rejected'/.test(INDEX))

  // ★ 最关键的一条：不能引用 connection.admit / requestRejection
  //   否则无 Cookie 的写流水请求会被 401（详见 index.js 里的长注释）
  check('★ 没有直接调用 connection.admit（会 401 掉写流水）',
    !/connection\??\.admit\s*\(/.test(INDEX))
  check('★ 没有直接调用 connection.requestRejection（同上）',
    !/connection\??\.requestRejection\s*\(/.test(INDEX))
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
