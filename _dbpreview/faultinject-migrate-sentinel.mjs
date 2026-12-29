/**
 * 故障注入：确认 `selfcheck-migrate-root.mjs` 的哨兵/重试断言真的会变红（2026-12-27，待办 B2）。
 *
 * ## 为什么必须有
 *
 * B2 的断言守的是**失败路径收尾**与**放行边界**，恰好是「看起来对」的重灾区：
 *   · 哨兵放行逻辑删掉 → 正常迁移（目标为空）照样成功，只有「修好源库后重试
 *     同一目标」才看得见；
 *   · 只放行「只含哨兵」的目录 → 单元测试里一个干净目录能通过，但真实失败后
 *     目标里已经有 policy.md / state.json，重试仍会被拒；
 *   · 不校验 source → 别的源留下的残骸会被误当成本次的半成品覆盖；
 *   · 不删哨兵 / 不写哨兵 → 正常成功看起来没区别，下一次重试才出问题；
 *   · 成功清理改成递归 `rm` / 删掉 try/catch → 源码级守卫必须抓住。
 *
 * 每条变异都**先自证锚点唯一**（匹配数必须 === 1），否则「0 处匹配也算注入成功」
 * 会让整个脚本空转。跑完按 sha256 逐字节还原。
 *
 * ## 变异清单（每个都必须让 selfcheck 变红）
 *
 *   M1  `if (!resumable)` → `if (true)`：删掉哨兵放行（≈ 修复前行为）
 *       → 重试段必红；「非空无哨兵仍被拒」保持绿
 *   M2  放行条件退化成「目录里只有哨兵」（`entries.length === 1`）
 *       → 重试段必红（真实失败后目标里已有 policy.md / state.json）
 *   M3  source 行比较删掉（只有有 source 行就放行）
 *       → 「哨兵标识别的源 root 仍被拒」必红
 *   M4  删掉成功后的 `await unlink(sentinelPath)`（不删哨兵）
 *       → 成功/重试「哨兵已删」必红 + 源码守卫必红
 *   M5  单文件 unlink 换成 `rm(sentinelPath, { recursive: true })`（递归删除）
 *       → 源码守卫「禁止 rm/rmSync/rmdir/递归删除」必红
 *   M6  删掉哨兵写入整块（不写哨兵）
 *       → 「失败后目标留有哨兵」必红 + 重试段必红
 *   M7  把哨兵写入整块挪到 `await awaitEnhancementWrites()` 之前
 *       → 源码级时序断言必红（B5 时序）
 *   M8  去掉 unlink 外的 try/catch
 *       → 源码级「包在 try/catch 里」必红；行为段保持绿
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
const SELFCHECK = path.join(HERE, 'selfcheck-migrate-root.mjs')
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

/** 跑一次 selfcheck，返回 { exit, out, ran } */
function runSelfcheck() {
  const r = runCaptured([SELFCHECK], { cwd: REPO, timeout: 180000 })
  return { exit: r.status, out: String(r.stdout ?? '') + String(r.stderr ?? ''), ran: r.status !== null }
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

    const r = runSelfcheck()
    check(`${label} 子进程真的跑起来了`, r.ran, 'status=null —— 环境问题，不是测试失败')
    const reds = redLabels(r.out)

    check(`${label} → 期望红，实际 exit=${r.exit}`, r.exit !== 0,
      r.exit === 0 ? '变异存活（断言没测到它）' : '')
    check(`${label} → 命中了预期的那条断言 ${expectRed}`,
      reds.some((l) => expectRed.test(l)),
      `变红的是：${reds.length ? reds.join(' | ') : '（一条都没红）'}`)
    if (reds.length) {
      console.log(`      ↳ 变红 ${reds.length} 条：${reds.slice(0, 6).join(' / ')}${reds.length > 6 ? ' …' : ''}`)
    }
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

console.log('=== 改坏迁移哨兵逻辑，selfcheck-migrate-root 必须变红 ===\n')

// 基线：不改任何东西时必须绿（否则后面的「红」不说明任何事）
{
  const base = runSelfcheck()
  check('基线：未注入时 selfcheck exit=0', base.exit === 0, `exit=${base.exit}`)
  const reds = (base.out.match(/^\s*❌/gm) ?? []).length
  check('基线：没有任何红项', reds === 0, `红 ${reds} 条`)
  const m = base.out.match(/(\d+) 通过 \/ (\d+) 失败/)
  check('基线：断言数 > 0（不是 0 断言 0 失败的空转）',
    m !== null && Number(m[1]) >= 50, m ? `通过 ${m[1]} / 失败 ${m[2]}` : '输出里没有汇总行')
  console.log(`      ↳ ${m ? `${m[1]} 通过 / ${m[2]} 失败` : ''}`)
}

const GATE = '        if (!resumable) {\n          throw new Error('

console.log('\n--- M1：删掉哨兵放行（if (true) ≈ 修复前）---')
trial(
  'M1 哨兵放行逻辑删除',
  GATE,
  '        if (true) {\n          throw new Error(',
  {
    expectRed: /修好源库后对同一目标重试成功/,
    expectGreen: /非空目标被拒绝/,
  },
)

console.log('\n--- M2：只放行「目录里只有哨兵」（真实半成品仍被拒）---')
trial(
  'M2 退化成只放行只含哨兵的目录',
  GATE,
  "        if (!(entries.length === 1 && entries[0] === MIGRATE_SENTINEL)) {\n          throw new Error(",
  {
    expectRed: /修好源库后对同一目标重试成功/,
    expectGreen: /非空目标被拒绝/,
  },
)

console.log('\n--- M3：不校验哨兵的 source（别的源残骸被误放行）---')
trial(
  'M3 删掉 source 行比较',
  "              resumable = sourceLine !== undefined && sourceLine.slice('source='.length) === root",
  '              resumable = sourceLine !== undefined',
  {
    expectRed: /哨兵标识的是别的源 root/,
    expectGreen: /非空目标被拒绝/,
  },
)

console.log('\n--- M4：成功后不删哨兵 ---')
trial(
  'M4 删掉成功后的哨兵 unlink',
  '      await unlink(sentinelPath)\n',
  '      // mutated: 不删哨兵\n',
  {
    expectRed: /哨兵已删/,
    expectGreen: /失败后目标留有哨兵/,
  },
)

console.log('\n--- M5：成功清理改成递归删除（rm + recursive）---')
trial(
  'M5 单文件 unlink 换成递归 rm',
  '      await unlink(sentinelPath)\n',
  '      await rm(sentinelPath, { recursive: true, force: true })\n',
  {
    expectRed: /禁止 rm \/ rmSync \/ rmdir \/ 递归删除/,
    expectGreen: /成功路径哨兵已删/,
  },
)

console.log('\n--- M6：根本不写哨兵 ---')
{
  const SENTINEL_WRITE = [
    '    await atomicWrite(',
    '      sentinelPath,',
    '      `source=${root}\\nstartedAt=${new Date().toISOString()}\\n`,',
    '    )',
  ].join('\n')
  trial(
    'M6 删掉哨兵写入',
    SENTINEL_WRITE,
    '    // mutated: 不写哨兵',
    {
      expectRed: /失败后目标留有哨兵/,
      expectGreen: /成功路径哨兵已删/,
    },
  )
}

console.log('\n--- M7：哨兵写入挪到 awaitEnhancementWrites() 之前（B5 时序）---')
{
  const WAIT_THEN_WRITE = [
    '    await awaitEnhancementWrites()',
    '',
    '    // 哨兵：标记「这个目标目录正在被本次迁移写入」。',
    '    // 必须放在 awaitEnhancementWrites() 之后（B5 时序：等在途增强配置写入落盘）、',
    '    // 复制根级文件之前 —— 从这里往后的任何一步失败，目标都会留下半成品 +',
    '    // 这个哨兵，下一次对同一源 root 重试才放行（见上方非空闸）。',
    '    // 内容固定两行；重试时只校验 source 行是否等于当前源 root。',
    '    await atomicWrite(',
    '      sentinelPath,',
    '      `source=${root}\\nstartedAt=${new Date().toISOString()}\\n`,',
    '    )',
  ].join('\n')
  const WRITE_THEN_WAIT = [
    '    // 哨兵：标记「这个目标目录正在被本次迁移写入」。',
    '    // 必须放在 awaitEnhancementWrites() 之后（B5 时序：等在途增强配置写入落盘）、',
    '    // 复制根级文件之前 —— 从这里往后的任何一步失败，目标都会留下半成品 +',
    '    // 这个哨兵，下一次对同一源 root 重试才放行（见上方非空闸）。',
    '    // 内容固定两行；重试时只校验 source 行是否等于当前源 root。',
    '    await atomicWrite(',
    '      sentinelPath,',
    '      `source=${root}\\nstartedAt=${new Date().toISOString()}\\n`,',
    '    )',
    '',
    '    await awaitEnhancementWrites()',
  ].join('\n')
  trial(
    'M7 哨兵写入挪到等待在途写之前',
    WAIT_THEN_WRITE,
    WRITE_THEN_WAIT,
    {
      expectRed: /哨兵写入晚于 awaitEnhancementWrites\(\)/,
      expectGreen: /修好源库后对同一目标重试成功/,
    },
  )
}

console.log('\n--- M8：去掉 unlink 外的 try/catch ---')
{
  const TRY_UNLINK = [
    '    try {',
    '      await unlink(sentinelPath)',
    '    } catch {',
    '      // 哨兵删不掉（被占用 / 权限）不影响迁移结果',
    '    }',
  ].join('\n')
  trial(
    'M8 去掉 try/catch',
    TRY_UNLINK,
    '    await unlink(sentinelPath)',
    {
      expectRed: /哨兵的 unlink 包在 try\/catch 里/,
      expectGreen: /修好源库后对同一目标重试成功/,
    },
  )
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
