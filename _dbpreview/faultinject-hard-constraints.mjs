/**
 * 故障注入：确认 `verify-hard-constraints.mjs` 的五条判据**真的会红**（批 4，2026-12-13）。
 *
 * ## 为什么必须有这一份
 *
 * 本项目判据：「『测试全绿』和『有测试守着』是两件事，报告里长得一样。」
 * 一个永远 exit=0 的校验器也输出「✅ 全部通过」。所以必须证明：**改坏源码时它会红**。
 *
 * ## 安全做法：注入临时副本，不碰真实 index.js
 *
 * 这是吸取 `docs/踩坑清单.md` 那条教训（变异中途被 kill → 留下被改坏的源码 + `.mutbak`，
 * `node --check` 照样通过）。所以本脚本：
 *   ① 把 4 个源文件拷进 `os.tmpdir()` 下的临时目录；
 *   ② 只在**副本**上注入；
 *   ③ 用 `DSH_HC_ROOT` 让校验器去读副本；
 *   ④ 跑完 `rmSync` 整个临时目录。
 * **真实 `dsh-fatfishdream-memory/*.js` 一个字节都不动。**
 *
 * ## 每个注入都要证明两件事
 *
 *   ① 校验器整体 exit≠0（抓到了）；
 *   ② 变红的**正是对应的 `#n`**（输出里有 `❌ #n`）——
 *      否则「别的判据顺手抓到」会让人以为这条有效，其实它可能是哑的。
 *
 * 用法：node _dbpreview/faultinject-hard-constraints.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const VERIFIER = path.join(HERE, 'verify-hard-constraints.mjs')
const SRC = path.join(REPO, 'dsh-fatfishdream-memory')
const FILES = ['index.js', 'client.js', 'db-store.mjs', 'db-schema.mjs']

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
const tail = (s) => s.trim().split('\n').slice(-2).join(' | ')

function runVerifier(root) {
  const r = runCaptured([VERIFIER], { cwd: REPO, timeout: 120000, env: { ...process.env, DSH_HC_ROOT: root } })
  return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
}

function withTempCopy() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-fi-'))
  const dir = path.join(tmp, 'dsh-fatfishdream-memory')
  fs.mkdirSync(dir, { recursive: true })
  for (const f of FILES) fs.copyFileSync(path.join(SRC, f), path.join(dir, f))
  return { tmp, dir }
}

/** 注入一处 → 跑校验器 → 断言整体红且变红的是 #n → 清理临时目录。 */
function trial(label, n, mutate) {
  const { tmp, dir } = withTempCopy()
  try {
    const idx = path.join(dir, 'index.js')
    const before = fs.readFileSync(idx, 'utf8')
    let after
    try {
      after = mutate(before)
    } catch (e) {
      check(`${label}：注入锚点存在`, false, e.message)
      return
    }
    check(`${label}：注入确实改动了源码`, after !== before)
    if (after === before) return
    fs.writeFileSync(idx, after, 'utf8')

    const r = runVerifier(tmp)
    check(`${label} → 期望校验器变红，实际 exit=${r.status}`, r.status !== null && r.status !== 0,
      r.status === null ? '校验器没跑起来' : tail(r.out))
    check(`${label} → 变红的确实是 #${n}`, r.out.includes(`❌ #${n}`),
      '对应的判据没红，说明这条注入没打到点上')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ── 基线：真实仓库必须绿 ──
console.log('=== 基线：真实源码下校验器必须是绿的 ===\n')
{
  const r = runVerifier(REPO)
  check('基线校验器通过（真实源码 exit=0；否则后面「变红」没有参照）', r.status === 0, tail(r.out))
}

console.log('\n=== #1 注入一行真工具注册 → 必红 ===\n')
trial('#1 注入 tools 数组', 1, (s) => `${s}\nconst __fi_tools = { tools: [{ name: 'evil' }] }\n`)

console.log('\n=== #2 注入一处绕过 safePushMessage 的直调 → 必红 ===\n')
trial('#2 注入 agent.steer 直调', 2,
  (s) => `${s}\nfunction __fi_bypass(agent) { agent.steer({ role: 'user', content: [] }) }\n`)

console.log('\n=== #3 把 source.kind 改成裸 \'plugin\' → 必红 ===\n')
trial('#3 换掉 source.kind', 3, (s) => {
  const from = 'source: { kind: PLUGIN_SOURCE_KIND }'
  if (!s.includes(from)) throw new Error(`锚点不存在：${from}`)
  return s.replace(from, "source: { kind: 'plugin' }")
})

console.log('\n=== #4 注入裸 JSON.parse 读 policy → 必红 ===\n')
trial('#4 注入裸 JSON.parse(policy)', 4,
  (s) => `${s}\nconst __fi_p = JSON.parse(readFileSync(paths.policy, 'utf8'))\n`)

console.log('\n=== #5 在 index.js 注入直写 memory.db → 必红 ===\n')
trial('#5 越权直写 memory.db', 5,
  (s) => `${s}\nwriteFileSync(join(root, 'memory.db'), 'x')\n`)

console.log('\n' + '─'.repeat(64))
console.log(`结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
