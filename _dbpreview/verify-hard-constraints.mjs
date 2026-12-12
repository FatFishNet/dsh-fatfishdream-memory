/**
 * 回归守卫：硬约束 #1–#5 的**程序化静态校验**（批 4，2026-12-13）。
 *
 * ## 为什么要有它
 *
 * 方案 §4.1 把 21 条硬约束分了命运：#1–#5 是「能机器判、现在纯散文」的第一批。
 * 在此之前它们**只有 AGENTS.md 里的一句话**——违反了没有任何脚本会红。
 * 本项目反复记过的判据：「『测试全绿』和『有测试守着』是两件事，报告里长得一样。」
 * 这份脚本把 #1–#5 从「唯一防线（散文）」变成「第二道防线（可执行）」。
 * ⚠️ **AGENTS.md 里 #1–#5 的条文仍然保留**（编号被全仓引用），本脚本只是再加一道。
 *
 * ## 五条判据 + 明确不判的边界
 *
 * | # | 判据（静态扫描，已剥注释） | 明确不判的边界 |
 * |---|---|---|
 * | 1 | index.js 不得出现 `tools: [ … ]` 数组字面量，或 `api/ctx/agent.tools(` / `registerTool(` 注册调用 | 字符串/日志里的 `tools`（如 `diag('…',{ tools:'none' })`）、注释里的 `tools` 数组字样 —— 一律放行 |
 * | 2 | 不得绕过 `safePushMessage`，直接 `agent/session.(steer|inject|pushMessage)(` | 定义体内 `agent?.steer` 取引用（无调用括号）、`ctx.inject(...)`（那是 DSH 服务注入，不是插消息） |
 * | 3 | `source: { … }` 字面量的 `kind` 必须是 `PLUGIN_SOURCE_KIND`，或形如 `'plugin:…'` | 动态构造/变量间接引用的 source（非字面量对象）不判 |
 * | 4 | 同一行出现 `JSON.parse(` 且涉及 `policy`/`state`/`config` → 必须走 `parseJson` | 包内 `package.json`、URL 参数、跨行「上一行读文件」等写法不判（避免误报） |
 * | 5 | 同行「写操作 + `memory.db`」只允许在 `db-store.mjs` / `db-schema.mjs` | 变量拼出的库路径、`backupDbFile(...)` 这类封装、文档里的 memory.db 不判 |
 *
 * ## 剥注释：只删注释，保留字符串
 *
 * 用一个字符级状态机：块注释 `/* *\/`、行注释 `//` 删除；但 `'…'` `"…"` `` `…` ``
 * 里的 `//` 不当注释（否则 `'http://…'` 会被误切）。**字符串内容保留**，
 * 这样 `kind: 'plugin'` 仍能被 `#3` 看见。
 *
 * ## 可注入：`DSH_HC_ROOT`
 *
 * 源目录默认取仓库根的 `dsh-fatfishdream-memory/`；设了 `DSH_HC_ROOT` 就改读该目录。
 * 这是给 `faultinject-hard-constraints.mjs` 用的 —— 它把源文件拷进临时目录再注入，
 * **从不改真实的 index.js**（避免变异中途被 kill 留下坏源码）。
 *
 * 用法：node _dbpreview/verify-hard-constraints.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const ROOT = process.env.DSH_HC_ROOT || REPO
const SRC = path.join(ROOT, 'dsh-fatfishdream-memory')

let pass = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fails.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`)
  }
}

/** 剥注释，保留字符串内容（字符串里的 // 不当注释）。 */
function stripComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  let state = 'code'
  while (i < n) {
    const c = src[i]
    const c2 = src[i + 1]
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && c2 === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'sq'; out += c; i++; continue }
      if (c === '"') { state = 'dq'; out += c; i++; continue }
      if (c === '`') { state = 'tpl'; out += c; i++; continue }
      out += c; i++; continue
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c } i++; continue }
    if (state === 'block') {
      if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue }
      if (c === '\n') out += c
      i++; continue
    }
    if (state === 'sq') { out += c; if (c === '\\') { out += c2; i += 2; continue } if (c === "'") state = 'code'; i++; continue }
    if (state === 'dq') { out += c; if (c === '\\') { out += c2; i += 2; continue } if (c === '"') state = 'code'; i++; continue }
    if (state === 'tpl') { out += c; if (c === '\\') { out += c2; i += 2; continue } if (c === '`') state = 'code'; i++; continue }
  }
  return out
}

function readSrc(rel) {
  const p = path.join(SRC, rel)
  if (!fs.existsSync(p)) {
    fails.push(`源文件缺失：${rel}`)
    console.log(`  ❌ 源文件缺失：${rel}`)
    return null
  }
  return fs.readFileSync(p, 'utf8')
}

// ────────────────────────────────────────────────────────────
// #1 不注册任何工具
// ────────────────────────────────────────────────────────────
console.log('\n=== #1 不注册任何工具（index.js）===\n')
{
  const raw = readSrc('index.js')
  if (raw !== null) {
    const src = stripComments(raw)
    const lines = src.split('\n')
    const hits = []
    lines.forEach((line, i) => {
      if (/\btools\s*:\s*\[/.test(line)) hits.push(`${i + 1}: tools 数组字面量`)
      if (/\b(?:api|ctx|agent)\.tools\s*\(/.test(line)) hits.push(`${i + 1}: .tools( 注册调用`)
      if (/\bregisterTool\s*\(/.test(line)) hits.push(`${i + 1}: registerTool(`)
    })
    check(`#1 index.js 无工具注册（扫描 ${lines.length} 行，命中 ${hits.length} 处）`,
      hits.length === 0, hits.slice(0, 5).join(' | '))
    // 反向护栏：确认「日志里的 tools:'none'」确实存在且没被误判（证明判据不是把 tools 一刀切）
    check('#1 未误报「日志里的 tools 字符串」（若这行已不存在，判据需复核）',
      /tools\s*:\s*'none'/.test(src))
  }
}

// ────────────────────────────────────────────────────────────
// #2 绕过 safePushMessage 直调
// ────────────────────────────────────────────────────────────
console.log('\n=== #2 不得绕过 safePushMessage 直调 agent/session ===\n')
{
  const raw = readSrc('index.js')
  if (raw !== null) {
    const src = stripComments(raw)
    const lines = src.split('\n')
    const hits = []
    const re = /(?:agent|session)\s*\??\.\s*(?:steer|inject|pushMessage)\s*\(/
    lines.forEach((line, i) => { if (re.test(line)) hits.push(`${i + 1}: ${line.trim().slice(0, 60)}`) })
    check(`#2 index.js 无直调绕过（命中 ${hits.length} 处）`, hits.length === 0, hits.slice(0, 5).join(' | '))
    // 反向护栏：safePushMessage 定义必须存在（否则「没人绕」是因为根本没有这条通道）
    check('#2 safePushMessage 定义仍在（否则本判据没有意义）', /function\s+safePushMessage\s*\(/.test(src))
  }
}

// ────────────────────────────────────────────────────────────
// #3 source.kind 必须是 plugin:<包名>
// ────────────────────────────────────────────────────────────
console.log('\n=== #3 消息 source.kind 必须是 plugin:<包名> ===\n')
{
  const raw = readSrc('index.js')
  if (raw !== null) {
    const src = stripComments(raw)
    // 常量本身必须以 plugin: 开头
    check("#3 PLUGIN_SOURCE_KIND 常量以 'plugin:' 开头",
      /const\s+PLUGIN_SOURCE_KIND\s*=\s*['"]plugin:/.test(src))
    // 每个 source: { … } 字面量的 kind 必须合规
    const literals = [...src.matchAll(/source\s*:\s*\{([^}]*)\}/gs)]
    const bad = []
    for (const m of literals) {
      const inner = m[1]
      const ok = /kind\s*:\s*(PLUGIN_SOURCE_KIND|['"]plugin:)/.test(inner)
      if (!ok) bad.push(inner.replace(/\s+/g, ' ').trim().slice(0, 60))
    }
    check(`#3 source 字面量 kind 合规（共 ${literals.length} 处，违规 ${bad.length} 处）`,
      literals.length >= 1 && bad.length === 0, bad.join(' | '))
  }
}

// ────────────────────────────────────────────────────────────
// #4 读用户可编辑 JSON 必须走 parseJson
// ────────────────────────────────────────────────────────────
console.log('\n=== #4 用户可编辑 JSON 必须走 parseJson（不裸 JSON.parse）===\n')
{
  const raw = readSrc('index.js')
  if (raw !== null) {
    const src = stripComments(raw)
    const lines = src.split('\n')
    const hits = []
    const userFile = /(paths\.(policy|state)|policy\.md|state\.json|readState|readPolicy|readConfig)/i
    lines.forEach((line, i) => {
      if (/JSON\.parse\s*\(/.test(line) && userFile.test(line)) hits.push(`${i + 1}: ${line.trim().slice(0, 70)}`)
    })
    check(`#4 无「JSON.parse 直读 policy/state/config」（命中 ${hits.length} 处）`, hits.length === 0, hits.slice(0, 5).join(' | '))
    // 反向护栏：parseJson 存在且自己用的是 JSON.parse（证明它是唯一合法入口）
    check('#4 parseJson 工具函数仍在', /function\s+parseJson\s*\(/.test(src))
  }
}

// ────────────────────────────────────────────────────────────
// #5 不得直写 memory.db（只许 db-store / db-schema）
// ────────────────────────────────────────────────────────────
console.log('\n=== #5 不得直写 memory.db（只许 db-store/db-schema）===\n')
{
  const ALLOWED = new Set(['db-store.mjs', 'db-schema.mjs'])
  const files = ['index.js', 'client.js', 'db-store.mjs', 'db-schema.mjs']
  const writeRe = /\b(?:writeFileSync|appendFileSync|openSync|createWriteStream|writeFile|appendFile)\s*\(/
  const hits = []
  let scanned = 0
  for (const f of files) {
    const raw = readSrc(f)
    if (raw === null) continue
    const lines = stripComments(raw).split('\n')
    scanned += lines.length
    lines.forEach((line, i) => {
      if (writeRe.test(line) && /memory\.db/.test(line) && !ALLOWED.has(f)) {
        hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 60)}`)
      }
    })
  }
  check(`#5 无越权直写 memory.db（扫 ${files.length} 文件/${scanned} 行，违规 ${hits.length} 处）`,
    hits.length === 0, hits.slice(0, 5).join(' | '))
}

// ────────────────────────────────────────────────────────────
console.log('\n' + '─'.repeat(64))
console.log(fails.length === 0 ? `✅ 全部通过：${pass} 通过 / 0 失败` : `❌ ${pass} 通过 / ${fails.length} 失败`)
if (fails.length > 0) {
  console.log('失败项：')
  for (const f of fails) console.log('  - ' + f)
}
process.exit(fails.length === 0 ? 0 : 1)
