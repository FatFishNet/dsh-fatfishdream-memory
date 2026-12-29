/**
 * 故障注入：确认 `selfcheck-route-hardening.mjs` 的行为断言真的会变红（2026-12-15；2026-12-27 增补 /search topic）。
 *
 * ## 为什么必须有
 *
 * 那三段断言守的是**顺序**与**判据的边界**，而这两类恰好是「看起来对」的重灾区：
 *   · `freshRoot = stateMissing && !hasQuarantinedState` —— 把后半截删掉，
 *     源码里那句注释还在、字段名还在，读代码根本看不出来；
 *   · 令牌前置检查 —— 把整段删掉，删除功能照样能用（只是错误文案变了），
 *     没有任何「功能坏了」的迹象，只有重放旧令牌的人才看得见；
 *   · UNC 守卫 —— 删掉之后普通路径全照旧，只有拿 UNC 去迁的人才会踩。
 *
 * 所以必须真的改坏源码跑一遍，确认对应断言红。每条变异都**先自证锚点唯一**，
 * 否则「0 处匹配也算注入成功」会让整个脚本空转。
 *
 * ## 变异清单（每个都必须让 selfcheck 变红）
 *
 *   M1 J2×J3 判据退回只看 state 在不在（`freshRoot = stateMissing`）
 *       → A4 三条必红（坏 state 已隔离后缺 policy 会被误判成全新根）
 *       → 反向：A1「全新空根 = false」必须保持**绿**（证明没误伤对照）
 *   M2 删除令牌的前置检查整段删掉（≈ 修复前实现）
 *       → B2/B3 必红（重放旧令牌得到「条数不一致」而不是 no-token）
 *   M2b 前置检查挪到 `validateDeleteInput` **之后**（只错顺序，代码还在）
 *       → 同样是 B2/B3 必红 —— 证明这条断言守的是**时机**，不是「有没有这段代码」
 *   M3 UNC 守卫整段删掉
 *       → C1/C2 必红（文案变成「迁移失败」= 真的走进了 migrateRoot）
 *   M4 隔离产物前缀永远匹配不上（只剩 `stateMissing` 那一半在起作用）
 *       → A4 必红，A1 保持绿
 *   M5 前置检查把 `fingerprint-mismatch` 也提前返回（400）
 *       → B4 必红（TOCTOU 的状态码从 409 变成 400）
 *   M6 `/search` 的 topic 拒收整段删掉（≈ 修复前静默忽略 topic）
 *       → E1/E2/E2b/E4/E5 必红（又变回 200 或落到「需要 q 参数」）
 *       → 反向：E3「不带 topic 的正常 q+scope 仍 200」必须保持**绿**（证明没误伤正常请求）
 *   M7 把 `dbStoreExists()` 提前到 topic 检查之前（只错顺序，代码还在 ≈ 旧顺序）
 *       → E5 必红（库不可用时带 topic 又落回 200「记忆库不可用」）
 *       → 反向：E1（库可用时带 topic → 400）保持**绿**（证明 E5 守的确实是顺序）
 *
 * ## 安全
 *
 *   · 只改 `dsh-fatfishdream-memory/index.js`，跑完按 sha256 逐字节还原；
 *   · UNC 变异**不会真的连网络共享**：selfcheck 用的目标是
 *     `\\\\127.0.0.1\\<不存在的共享名>\\mem`，`mkdir` 在本机回环上必然失败
 *     （实测约 7ms、不超时），且本脚本给每次 selfcheck 都设了 180s 上限；
 *   · mutation 中途被 kill 会留下改坏的源码 —— 所以每次都在 `finally` 里还原，
 *     并在文件里记下原始 sha256，还原后核对。
 *
 * ⚠️ 与所有 `faultinject-*` 一样：**跑的时候不要并行改代码**。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INDEX = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')
const SELFCHECK = path.join(HERE, 'selfcheck-route-hardening.mjs')
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(name)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

/** 跑一次 selfcheck，返回 { exit, out } */
function runSelfcheck() {
  const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 180000 })
  return { exit: r.status, out: String(r.stdout ?? ''), ran: r.status !== null }
}

/** 从 selfcheck 输出里抽「哪几条变红了」 */
function redLabels(out) {
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('❌'))
    .map((l) => l.replace(/^❌\s*/, '').replace(/←.*$/, '').trim())
    .map((l) => l.slice(0, 90))
}

/**
 * 注入一个变异并跑 selfcheck。
 * @param {string} label 变异名
 * @param {string} from  原文锚点（必须**唯一**）
 * @param {string} to    变异后文本
 * @param {{ expectRed: RegExp, expectGreen?: RegExp }} opts
 */
function trial(label, from, to, { expectRed, expectGreen = null }) {
  const original = fs.readFileSync(INDEX, 'utf8')
  const originalHash = sha(original)
  const n = original.split(from).length - 1
  if (n !== 1) {
    check(`${label} 锚点唯一`, false, `实际匹配 ${n} 处 —— 找不到唯一锚点时无法注入，视为失败`)
    return
  }
  let mutated = ''
  try {
    mutated = original.replace(from, to)
    check(`${label} 注入确实改变了源码`, mutated !== original, '替换后与原文一致（空操作）')
    fs.writeFileSync(INDEX, mutated, 'utf8')

    const boot0 = runSelfcheck()
    check(`${label} 子进程真的跑起来了`, boot0.ran, 'status=null —— 环境问题，不是测试失败')
    const reds = redLabels(boot0.out)

    check(`${label} → 期望红，实际 exit=${boot0.exit}`, boot0.exit !== 0,
      boot0.exit === 0 ? '变异存活（断言没测到它）' : '')
    check(`${label} → 命中了预期的那条断言 ${expectRed}`,
      reds.some((l) => expectRed.test(l)),
      `变红的是：${reds.length ? reds.join(' | ') : '（一条都没红）'}`)
    // 打印证据，便于人核「红的是不是该红的那条」
    if (reds.length) console.log(`      ↳ 变红 ${reds.length} 条：${reds.slice(0, 6).join(' / ')}${reds.length > 6 ? ' …' : ''}`)
    if (expectGreen) {
      check(`${label} → 对照组 ${expectGreen} 必须仍然绿（不许误杀）`,
        !reds.some((l) => expectGreen.test(l)),
        `被误杀的红项里出现了对照组：${reds.filter((l) => expectGreen.test(l)).join(' | ')}`)
    }
  } finally {
    fs.writeFileSync(INDEX, original, 'utf8')
    check(`${label} 还原后 sha256 与注入前一致`, sha(fs.readFileSync(INDEX, 'utf8')) === originalHash)
  }
}

console.log('=== 撤掉修复，selfcheck-route-hardening 必须变红 ===\n')

// 基线：不改任何东西时必须绿（否则后面的「红」不说明任何事）
{
  const base = runSelfcheck()
  check('基线：未注入时 selfcheck exit=0', base.exit === 0, `exit=${base.exit}`)
  const greens = (base.out.match(/^\s*❌/gm) ?? []).length
  check('基线：没有任何红项', greens === 0, `红 ${greens} 条`)
  const m = base.out.match(/(\d+) 通过 \/ (\d+) 失败/)
  check('基线：断言数 > 0（不是 0 断言 0 失败的空转）',
    m !== null && Number(m[1]) > 60, m ? `通过 ${m[1]} / 失败 ${m[2]}` : '输出里没有汇总行')
  console.log(`      ↳ ${m ? `${m[1]} 通过 / ${m[2]} 失败` : ''}`)
}

console.log('\n--- M1：J2×J3 判据退回「只看 state 在不在」---')
trial(
  'M1 freshRoot 忽略隔离产物',
  '    const freshRoot = stateMissing && !hasQuarantinedState\n',
  '    const freshRoot = stateMissing // mutation: 丢掉隔离产物判断\n',
  {
    // 修复点：坏 state 已被隔离 → 必须 still 报重建
    expectRed: /A4.*(返回 true|policyRebuilt)/,
    // 对照组：全新空根仍然 false（这条不该因为变异变红，否则是在测别的东西）
    expectGreen: /A1 全新空根/,
  },
)

console.log('\n--- M4：隔离产物前缀永远匹配不上（判据的一半失效）---')
trial(
  'M4 corrupt 前缀永不匹配',
  '      hasQuarantinedState = rootEntries.some((name) => String(name).startsWith(corruptPrefix))\n',
  '      hasQuarantinedState = rootEntries.some(() => false) // mutation: 永不匹配\n',
  {
    expectRed: /A4.*(返回 true|policyRebuilt)/,
    expectGreen: /A1 全新空根/,
  },
)

console.log('\n--- M2：删除令牌前置检查整段删掉（≈ 修复前实现）---')
trial(
  'M2 删掉令牌前置检查',
  `            const preTok = scopeDeleteTokens.check(body.token, fingerprint)
            if (preTok.reason === 'no-token' || preTok.reason === 'expired') {
              const preMap = {
                'no-token': '令牌无效或已使用，请重新武装',
                expired: '武装令牌已过期，请重新武装',
              }
              return json(res, 400, {
                ok: false,
                error: preMap[preTok.reason],
                reason: preTok.reason,
              })
            }
`,
  '            // mutation: 令牌前置检查整段删除\n',
  {
    expectRed: /B2 ★ 重放旧令牌 → (reason === no-token|文案是)/,
    // 对照组：TOCTOU 的指纹校验是另一条路径，不该被这条变异误杀
    expectGreen: /B4 TOCTOU：返回 409/,
  },
)

console.log('\n--- M2b：前置检查挪到 validate 结果判断之后（只错顺序）---')
//
// ⚠️ 第一条版本的变异写成「把 check 块挪到 `validateDeleteInput({...})` 调用之后、
//    但仍在 `if (!verdict.ok)` 之前」—— 那**行为完全等价于前置检查**（因为
//    validate 只是算出一个对象），于是 B2 照样绿，只有 D2 顺序断言红。
//    那不是断言的漏洞，是**变异不够狠**。真正的旧行为是令牌校验在
//    `if (!verdict.ok)` **之后**，重放旧令牌才会先撞 confirmCount。
trial(
  'M2b 前置检查挪到 validate 结果判断之后',
  `            const preTok = scopeDeleteTokens.check(body.token, fingerprint)
            if (preTok.reason === 'no-token' || preTok.reason === 'expired') {
              const preMap = {
                'no-token': '令牌无效或已使用，请重新武装',
                expired: '武装令牌已过期，请重新武装',
              }
              return json(res, 400, {
                ok: false,
                error: preMap[preTok.reason],
                reason: preTok.reason,
              })
            }
            const verdict = validateDeleteInput({
              scope,
              confirmName: body.confirmName,
              confirmCount: body.confirmCount,
              actualTotalCount: before.total.all,
            })
            if (!verdict.ok) return json(res, 400, { ok: false, error: verdict.reason })
`,
  `            const verdict = validateDeleteInput({
              scope,
              confirmName: body.confirmName,
              confirmCount: body.confirmCount,
              actualTotalCount: before.total.all,
            })
            if (!verdict.ok) return json(res, 400, { ok: false, error: verdict.reason })
            // mutation: 令牌前置检查被挪到这里（≈ 修复前的时机）
            const preTok = scopeDeleteTokens.check(body.token, fingerprint)
            if (preTok.reason === 'no-token' || preTok.reason === 'expired') {
              const preMap = {
                'no-token': '令牌无效或已使用，请重新武装',
                expired: '武装令牌已过期，请重新武装',
              }
              return json(res, 400, {
                ok: false,
                error: preMap[preTok.reason],
                reason: preTok.reason,
              })
            }
`,
  {
    expectRed: /B2 ★ 重放旧令牌 → (reason === no-token|文案是|重放时不再出现)/,
    expectGreen: /B1 首次删除成功/,
  },
)

console.log('\n--- M5：前置检查把 fingerprint-mismatch 也提前返回（400）---')
trial(
  'M5 前置检查拦下指纹不符',
  "            if (preTok.reason === 'no-token' || preTok.reason === 'expired') {\n",
  "            if (preTok.reason === 'no-token' || preTok.reason === 'expired' || preTok.reason === 'fingerprint-mismatch') {\n",
  {
    expectRed: /B4 TOCTOU：返回 409|D2 前置 check 只对 no-token/,
    expectGreen: /B2 ★ 重放旧令牌 → reason === no-token/,
  },
)

console.log('\n--- M6：/search 的 topic 拒收整段删掉（≈ 修复前静默忽略 topic）---')
trial(
  'M6 删掉 search 的 topic 拒收',
  `            if (url.searchParams.has('topic')) {
              return json(res, 400, {
                ok: false,
                error: 'search 不支持 topic 过滤（结果里的 topic 字段仅用于展示）；请去掉 topic 参数',
              })
            }
`,
  '            // mutation: topic 拒收整段删除（≈ 修复前静默忽略 topic）\n',
  {
    expectRed: /E1 带 topic=闲聊 → (400|文案)|E2 带 topic=（空值）→ 400|E4 缺 q 但带 topic → 400|E5 库不可用 \+ 带 topic=闲聊 → 400/,
    // 对照组：不带 topic 的正常请求不该因为这条变异变红
    expectGreen: /E3 不带 topic 的正常 q\+scope → 200/,
  },
)

console.log('\n--- M7：把 dbStoreExists() 提前到 topic 检查之前（只错顺序 ≈ 旧顺序）---')
trial(
  'M7 dbStoreExists 抢在 topic 检查之前',
  "            if (url.searchParams.has('topic')) {\n",
  "            if (!dbStoreExists()) return json(res, 200, { ok: false, error: '记忆库不可用' })\n            if (url.searchParams.has('topic')) {\n",
  {
    expectRed: /E5 库不可用 \+ 带 topic=闲聊 → 400|E5b 库不可用 \+ 带空值 topic= → 400/,
    // 对照组：库可用时带 topic 仍 400 —— 证明 E5 守的是「检查时机」而不是「有没有这段代码」
    expectGreen: /E1 带 topic=闲聊 → 400/,
  },
)

console.log('\n--- M3：UNC 守卫整段删掉（会真的走进 migrateRoot）---')
trial(
  'M3 删掉 UNC 拒收',
  `            if (rawTarget.startsWith('\\\\\\\\') || rawTarget.startsWith('//')) {
              return json(res, 400, {
                ok: false,
                error: '不支持 UNC / 网络共享路径（\\\\\\\\ 或 // 开头）',
              })
            }
`,
  '            // mutation: UNC 守卫删除\n',
  {
    expectRed: /C1 (UNC 文案含|没有走到 migrateRoot)|D1 源码里存在 UNC 守卫/,
    // 对照：合法路径的断言不该变红
    expectGreen: /C6 (相对路径|空路径)/,
  },
)

// 还原后必须回绿（证明前面变红不是文件损坏造成的）
console.log('\n--- 全部还原后再跑一次 ---')
{
  const final = runSelfcheck()
  check('全部还原后 selfcheck 回绿（exit=0）', final.exit === 0, `exit=${final.exit}`)
  const reds = redLabels(final.out)
  check('还原后没有任何红项', reds.length === 0, reds.join(' | '))
}

const h = sha(fs.readFileSync(INDEX, 'utf8'))
console.log(`\n本脚本跑完后 index.js sha256 = ${h}`)

console.log(`\n────────────────\nPASS=${pass} FAIL=${fail}`)
if (fail > 0) console.log('失败项: ' + bad.join(' / '))
process.exit(fail === 0 ? 0 : 1)
