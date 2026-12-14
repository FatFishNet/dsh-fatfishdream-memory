#!/usr/bin/env node
/**
 * C3：`readHeartbeat` 必须走 `readCached`（mtime+size 双校验缓存），不许裸 `readFileSync`（批 3 / C3，2026-12-14 新增）。
 *
 * ## 守的是什么
 *
 * `readHeartbeat()` 在 apply 的消息管线里**每条 assistant 消息都跑**，2026-12-14 之前
 * 体内是裸 `readFileSync(store.paths.policy, 'utf8')` —— 审计实测 187µs/次；同文件
 * 现成的 `readCached()`（`statSync` + mtimeMs/size 双校验缓存，`policyTextSync` 已在用）
 * 实测 6µs。修复 = 换用 `readCached`，并在替换处显式处理它的 ENOENT 语义差异。
 *
 * ## 语义等价核对（2026-12-14，换之前逐条比对过两边实现）
 *
 * | 场景 | 裸 readFileSync（旧） | readCached（新） | 处理 |
 * |---|---|---|---|
 * | 文件在 | 返回文本 | 返回文本（stat 未变走缓存） | 直接换 |
 * | ENOENT（policy.md 消失） | **抛错** → catch → diag('heartbeat-parse-failed') + '' | **返回 undefined**，不抛 | 替换处 `if (text === undefined) throw`，走回原 catch：返回值不变、诊断不丢 |
 * | 其他读错误（EACCES 等） | 抛错 → 同上 | **原样重抛** → 同上 | 行为一致，无需处理 |
 *
 * 返回值对外完全一致；差异只在 ENOENT 的诊断留痕，已用显式抛回补齐 ——
 * 「policy.md 消失」不允许静默成 ''。
 *
 * ## 断言分层
 *
 * ① 源码级：从真实源码按**符号锚点**切出 `readHeartbeat` 函数体（不认行号），
 *    体内必须调 `readCached(store.paths.policy)`、不得再有裸 `readFileSync(`、
 *    ENOENT 等价处理必须在位、共享解析器没被碰。
 * ② 行为级：把 `syncCache` / `readCached` / 三个 HEARTBEAT 常量 / `parseHeartbeatFromPolicy` /
 *    `readHeartbeat` 按**真实源码**切片拼进 `new Function`，注入假 fs ——
 *    首读真读盘、二读走缓存（假 fs 的读计数不再增长）、stat 未变时信缓存、
 *    mtime 单独变 / size 单独变各自失效重读、ENOENT 诊断留痕、其他错误仍走 catch、
 *    解析行为（无行 / 格式坏）不回归。
 * ③ 故障注入（自带，系统临时目录拷贝，不碰仓库源码）：把本脚本 + **把修复回滚成
 *    裸 readFileSync** 的 index.js 按仓库布局拷进临时目录，子进程重跑自身
 *    —— 源码级与缓存断言必须变红，且红的必须是那几条（不是无关崩溃）。
 *    ⚠️ 子进程输出走临时文件 fd，不用 `stdio:'pipe'`（本机沙箱 EPERM，TESTING.md 有案）。
 *
 * 用法：node _dbpreview/selfcheck-heartbeat-readcached.mjs
 */

import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, copyFileSync, rmSync, openSync, closeSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const SRC_PATH = join(REPO, 'dsh-fatfishdream-memory/index.js')
const SRC = readFileSync(SRC_PATH, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`❌ ${name}  ← ${detail}`)
  }
}

/** 缩进容忍版函数切片（readHeartbeat 在 apply 闭包内，前面有 2 空格）。 */
function sliceFunction(src, name) {
  const m = new RegExp(`^[ \\t]*function ${name}\\(`, 'm').exec(src)
  if (!m) throw new Error(`源码里找不到 function ${name}`)
  let i = src.indexOf('{', m.index)
  let depth = 0
  let end = -1
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  if (end < 0) throw new Error(`function ${name} 的大括号不配对`)
  return src.slice(m.index, end)
}

/** 顶层单行 const 切片（`syncCache` / 三个 HEARTBEAT 常量都在模块顶层）。 */
function sliceConst(src, name) {
  const m = new RegExp(`^const ${name}\\b.*$`, 'm').exec(src)
  if (!m) throw new Error(`源码里找不到 const ${name}`)
  return m[0]
}

// ============================================================ ① 源码级

console.log('=== ① 源码级：readHeartbeat 体内必须用 readCached，不许裸 readFileSync ===\n')

let hbBody = ''
try {
  hbBody = sliceFunction(SRC, 'readHeartbeat')
  check('readHeartbeat 函数体切片成功（符号锚点，不认行号）', hbBody.includes('function readHeartbeat('))
  check(
    'readHeartbeat 体内调用 readCached(store.paths.policy)',
    /readCached\(store\.paths\.policy\)/.test(hbBody),
    '若退回裸读，每条 assistant 消息又会多一次真读盘（审计实测 187µs vs 6µs）'
  )
  check(
    'readHeartbeat 体内不再有裸 readFileSync(',
    !/\breadFileSync\s*\(/.test(hbBody),
    hbBody.includes('readFileSync') ? '体内出现 readFileSync 字样 —— 先看是不是注释里的提法，真调用必红' : ''
  )
  check(
    'readHeartbeat 仍走共享解析器 parseHeartbeatFromPolicy（本次改动没碰解析）',
    hbBody.includes('parseHeartbeatFromPolicy(text)')
  )
  check(
    'ENOENT 等价处理在位（text === undefined 显式抛回，诊断不丢）',
    /if \(text === undefined\) throw new Error\('ENOENT: '/.test(hbBody),
    'readCached 对 ENOENT 返回 undefined 不抛 —— 没有这条，「policy.md 消失」会静默成空串'
  )
} catch (e) {
  check('readHeartbeat 函数体切片成功（符号锚点，不认行号）', false, String(e?.message ?? e))
}

// ============================================================ ② 行为级（真实源码切片 + 假 fs）

console.log('\n=== ② 行为级：首读真读、二读走缓存、mtime/size 变化失效重读（真实源码 + 假 fs）===\n')

// 收尾语行按 buildHeartbeatLine 的句式造（新句式锚点）。
const HB_SENTENCE = '大肥鱼真可爱！' // 7 字
const HB_ALT = '大肥鱼最棒了！' // 7 字 —— 与上一句等字节长（模拟「同长度改写」）
const HB_LONG = '大肥鱼真可爱呀！' // 8 字 —— 字节更长（模拟「size 变化」）
const hbLine = (s) =>
  `- 脚本执行成功**之后**，才允许在回复最后一行输出：${s} 这句是**执行回执**，不是执行本身；没先跑脚本就不许输出它。`
const POLICY_V1 = `# 全局规则\n\n${hbLine(HB_SENTENCE)}\n\n- 与收尾语无关的普通规则行\n`
const POLICY_V2 = `# 全局规则\n\n${hbLine(HB_ALT)}\n\n- 与收尾语无关的普通规则行\n`
const POLICY_V3 = `# 全局规则\n\n${hbLine(HB_LONG)}\n\n- 与收尾语无关的普通规则行\n`

/** 假 fs：stat 可自由摆布，读计数可查 —— 这是「走没走缓存」的唯一可信观测点。 */
function makeFakeFs(initialText) {
  const state = {
    exists: true,
    text: initialText,
    mtimeMs: 1000,
    size: Buffer.byteLength(initialText, 'utf8'),
    readError: null,
    reads: 0,
    stats: 0,
  }
  const enoent = () => Object.assign(new Error(`ENOENT: no such file or directory, open 'x'`), { code: 'ENOENT' })
  return {
    state,
    statSync() {
      state.stats++
      if (!state.exists) throw enoent()
      return { mtimeMs: state.mtimeMs, size: state.size }
    },
    readFileSync() {
      state.reads++
      if (!state.exists) throw enoent()
      if (state.readError) throw state.readError
      return state.text
    },
    /** 模拟一次写盘：bumpMtime/bumpSize 可分别关掉，用来隔离「只变其一」的失效条件。 */
    rewrite(text, { bumpMtime = true, bumpSize = true } = {}) {
      state.text = text
      if (bumpMtime) state.mtimeMs += 1
      if (bumpSize) state.size = Buffer.byteLength(text, 'utf8')
    },
  }
}

let sandboxSource = null
try {
  sandboxSource = [
    sliceConst(SRC, 'syncCache'),
    sliceFunction(SRC, 'readCached'),
    sliceConst(SRC, 'HEARTBEAT_START'),
    sliceConst(SRC, 'HEARTBEAT_END'),
    sliceConst(SRC, 'HEARTBEAT_LEGACY_RE'),
    sliceFunction(SRC, 'parseHeartbeatFromPolicy'),
    sliceFunction(SRC, 'readHeartbeat'),
    'return { readHeartbeat }',
  ].join('\n')
} catch (e) {
  check('行为级沙箱源码切片成功（跑的是真实源码，不是复刻）', false, String(e?.message ?? e))
}

function buildSandbox(fs) {
  const diags = []
  const store = { paths: { policy: 'X:\\c3-fake\\policy.md' } }
  const factory = new Function('statSync', 'readFileSync', 'store', 'diag', sandboxSource)
  const api = factory(fs.statSync, fs.readFileSync, store, (stage, detail) => diags.push({ stage, detail }))
  return { readHeartbeat: api.readHeartbeat, diags }
}

if (sandboxSource !== null) {
  // --- 2.1 缓存主路径 ---
  {
    const fs = makeFakeFs(POLICY_V1)
    const sb = buildSandbox(fs)
    const v1 = sb.readHeartbeat()
    check(
      '首读真读盘并解析出收尾语（reads=1）',
      v1 === HB_SENTENCE && fs.state.reads === 1,
      `value=${JSON.stringify(v1)} reads=${fs.state.reads}`
    )
    const v2 = sb.readHeartbeat()
    check(
      '二读命中缓存：不再真读盘、返回值一致',
      v2 === HB_SENTENCE && fs.state.reads === 1,
      `reads=${fs.state.reads} value=${JSON.stringify(v2)}`
    )
    fs.rewrite(POLICY_V2, { bumpMtime: false, bumpSize: false })
    const v3 = sb.readHeartbeat()
    check(
      'stat 双校验未变 → 信缓存（盘上内容已变也不重读，reads 仍 =1）',
      v3 === HB_SENTENCE && fs.state.reads === 1,
      `reads=${fs.state.reads} value=${JSON.stringify(v3)}`
    )
    fs.rewrite(POLICY_V2, { bumpMtime: true, bumpSize: false })
    const v4 = sb.readHeartbeat()
    check(
      'mtime 单独变化 → 失效重读并拿到新值（reads=2）',
      v4 === HB_ALT && fs.state.reads === 2,
      `reads=${fs.state.reads} value=${JSON.stringify(v4)}`
    )
    fs.rewrite(POLICY_V3, { bumpMtime: false, bumpSize: true })
    const v5 = sb.readHeartbeat()
    check(
      'size 单独变化 → 失效重读并拿到新值（reads=3）',
      v5 === HB_LONG && fs.state.reads === 3,
      `reads=${fs.state.reads} value=${JSON.stringify(v5)}`
    )
  }

  // --- 2.2 ENOENT 等价处理 ---
  console.log('\n=== ③ 行为级：ENOENT 等价处理（policy.md 消失不许静默）===\n')
  {
    const fs = makeFakeFs(POLICY_V1)
    fs.state.exists = false
    const sb = buildSandbox(fs)
    const v = sb.readHeartbeat()
    check(
      'policy.md 消失仍返回空串（对外返回值不变）',
      v === '',
      `value=${JSON.stringify(v)}`
    )
    check(
      'policy.md 消失必须留 heartbeat-parse-failed 诊断（reason 带 ENOENT）',
      sb.diags.length === 1 &&
        sb.diags[0].stage === 'heartbeat-parse-failed' &&
        String(sb.diags[0].detail?.reason ?? '').includes('ENOENT'),
      JSON.stringify(sb.diags)
    )
  }

  // --- 2.3 其他读错误仍走 catch ---
  console.log('\n=== ④ 行为级：非 ENOENT 读错误（readCached 原样重抛 → 原 catch）===\n')
  {
    const fs = makeFakeFs(POLICY_V1)
    fs.state.readError = Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' })
    const sb = buildSandbox(fs)
    const v = sb.readHeartbeat()
    check(
      'EACCES：返回空串 + 诊断留痕（重抛路径没被吞）',
      v === '' && sb.diags.length === 1 && sb.diags[0].stage === 'heartbeat-parse-failed',
      `value=${JSON.stringify(v)} diags=${JSON.stringify(sb.diags)}`
    )
  }

  // --- 2.4 解析行为不回归 ---
  console.log('\n=== ⑤ 行为级：解析行为不回归（无行 / 格式坏）===\n')
  {
    const fs = makeFakeFs('# 全局规则\n\n- 与收尾语无关的普通规则行\n')
    const sb = buildSandbox(fs)
    const v = sb.readHeartbeat()
    check(
      '无收尾语行 → 空串且不留 parse-failed 诊断（!found 是常规路径）',
      v === '' && sb.diags.length === 0,
      `value=${JSON.stringify(v)} diags=${sb.diags.length}`
    )
  }
  {
    const fs = makeFakeFs('- 脚本执行成功**之后**，才允许在回复最后一行输出（后面没有冒号）\n')
    const sb = buildSandbox(fs)
    const v = sb.readHeartbeat()
    check(
      '行在但截不出句子 → line-found-but-empty 诊断 + 空串（行为不回归）',
      v === '' && sb.diags.length === 1 && sb.diags[0].detail?.reason === 'line-found-but-empty',
      `value=${JSON.stringify(v)} diags=${JSON.stringify(sb.diags)}`
    )
  }
}

// ============================================================ ⑥ 故障注入

console.log('\n=== ⑥ 故障注入：临时目录拷贝副本，把 readCached 换回 readFileSync，断言必须红 ===\n')

// 与 index.js 替换块逐字对应（4 行）。动了 index.js 那 4 行必须同步改这里，找不到会判红。
const NEW_BLOCK = [
  '      const text = readCached(store.paths.policy)',
  '      // readCached 对 ENOENT 返回 undefined 而非抛错（裸 readFileSync 会抛）；',
  "      // 显式抛回走下面的 catch —— 「policy.md 消失」必须留诊断，不许静默成 ''。",
  "      if (text === undefined) throw new Error('ENOENT: ' + store.paths.policy)",
].join('\n')
const OLD_LINE = "      const text = readFileSync(store.paths.policy, 'utf8')"

const MUTATION_CHILD = process.env.FATFISH_C3_MUTATION_CHILD === '1'
if (MUTATION_CHILD) {
  console.log('（变异体子进程：跳过故障注入段，防止无限递归）')
} else {
  let tmp = null
  try {
    check(
      '变异锚点在位（NEW_BLOCK 与 index.js 替换块逐字一致）',
      SRC.includes(NEW_BLOCK),
      'index.js 的替换块被改过却没同步本脚本的 NEW_BLOCK —— 回滚变异无法构造，先对齐再跑'
    )
    if (SRC.includes(NEW_BLOCK)) {
      const mutated = SRC.replace(NEW_BLOCK, OLD_LINE)
      const mutatedBody = sliceFunction(mutated, 'readHeartbeat')
      check(
        '变异体 readHeartbeat 体内确实回到裸 readFileSync（不是没改上）',
        mutatedBody.includes(`readFileSync(store.paths.policy, 'utf8')`) && !mutatedBody.includes('readCached(')
      )

      tmp = mkdtempSync(join(tmpdir(), 'c3-readcached-mut-'))
      const tmpPlugin = join(tmp, 'dsh-fatfishdream-memory')
      const tmpPreview = join(tmp, '_dbpreview')
      mkdirSync(tmpPlugin)
      mkdirSync(tmpPreview)
      writeFileSync(join(tmpPlugin, 'index.js'), mutated, 'utf8')
      copyFileSync(fileURLToPath(import.meta.url), join(tmpPreview, 'selfcheck-heartbeat-readcached.mjs'))

      // 输出走临时文件 fd（本机沙箱对 child_process 的 stdio:'pipe' 会 EPERM，TESTING.md 有案）。
      const outPath = join(tmp, 'child-output.txt')
      const fd = openSync(outPath, 'a')
      let r
      try {
        r = spawnSync(process.execPath, [join(tmpPreview, 'selfcheck-heartbeat-readcached.mjs')], {
          cwd: tmp,
          env: { ...process.env, FATFISH_C3_MUTATION_CHILD: '1' },
          stdio: ['ignore', fd, fd],
          timeout: 60000,
        })
      } finally {
        closeSync(fd)
      }
      const out = readFileSync(outPath, 'utf8')
      check(
        '变异体子进程退出码 ≠ 0（断言真的会红）',
        r.status !== null && r.status !== 0,
        `status=${r.status} error=${r.error ? r.error.message : ''}\n--- 子进程输出末尾 ---\n${out.split('\n').slice(-6).join('\n')}`
      )

      const MUST_BE_RED = [
        'readHeartbeat 体内调用 readCached(store.paths.policy)',
        'readHeartbeat 体内不再有裸 readFileSync(',
        '二读命中缓存：不再真读盘、返回值一致',
      ]
      const missed = MUST_BE_RED.filter((n) => !out.includes(`❌ ${n}`))
      check(
        '红的是该红的：源码级 + 缓存断言变红（不是无关崩溃）',
        missed.length === 0,
        missed.length ? `这些断言在变异体下没红：${missed.join(' ; ')}` : '三条关键断言在变异体下全部变红'
      )
    }
  } catch (e) {
    check('故障注入段未异常中断', false, String(e?.stack ?? e))
  } finally {
    if (tmp) {
      try {
        rmSync(tmp, { recursive: true, force: true })
      } catch {}
    }
  }
}

console.log(`\n=== 汇总 ===`)
console.log(`${pass} 通过 / ${fail} 失败`)
if (bad.length > 0) {
  console.log('失败明细：')
  for (const b of bad) console.log(`  - ${b}`)
}
process.exit(fail === 0 ? 0 : 1)
