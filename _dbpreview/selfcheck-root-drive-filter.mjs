/**
 * 回归：非系统盘候选必须排除「0 字节可用的只读盘（光驱）」（2026-12-13 修）。
 *
 * ## 守的那个 bug
 *
 * VirtualBox Win10 只有 C 盘，`D:` 是挂着 Guest Additions ISO 的**光驱**（0 字节可用）。
 * 旧 `listCandidateDrives()` 只判 `statSync('D:\\').isDirectory()` → 把光驱当数据盘 →
 * 首次安装落到 `<记忆根>` → 写不进去 → `[db-FAILED] unable to open
 * database file`，而且**不回落到系统盘**（用户看到「异常项：rootreadable」）。
 *
 * 修法：候选盘必须 `free > 0`（光驱/只读/满盘都是 free<=0）。
 * 过滤后 `drives` 为空 → `resolveRoot` 第 4 级走 `systemFallbackRoot()`（系统盘文档目录）。
 *
 * ## 方法
 *
 * 从 `index.js` 抽取**真实的** `listCandidateDrives()`，用伪造的 `statSync` / `statfsSync`
 * 喂进去跑（不碰真实磁盘）。**不复制一份逻辑** —— 复制品改了源码不会跟着变。
 *
 * ## 自证
 *
 * 把「`if (free > 0)` 过滤」从函数体里去掉再跑同一个场景：0 字节光驱**必须重新出现**。
 * 若去掉后仍然被排除，说明这条断言根本没量到过滤逻辑。
 */
import fs from 'node:fs'

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}

const SRC = fs.readFileSync('dsh-fatfishdream-memory/index.js', 'utf8')

/** 抽取按花括号配平的函数体（跳过字符串 / 模板 / 注释里的花括号）。 */
function extractFunction(src, name) {
  const head = `function ${name}(`
  const at = src.indexOf(head)
  if (at < 0) throw new Error(`找不到函数 ${name}`)
  const open = src.indexOf('{', at)
  if (open < 0) throw new Error(`${name} 没有函数体`)
  let depth = 0
  let state = 'code'
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    const c2 = src[i + 1]
    if (state === 'code') {
      if (c === '{') depth++
      else if (c === '}') { depth--; if (depth === 0) return src.slice(at, i + 1) }
      else if (c === '/') { if (c2 === '/') { state = 'line'; i++ } else if (c2 === '*') { state = 'block'; i++ } }
      else if (c === "'") state = 'sq'
      else if (c === '"') state = 'dq'
      else if (c === '`') state = 'tpl'
    } else if (state === 'line') {
      if (c === '\n') state = 'code'
    } else if (state === 'block') {
      if (c === '*' && c2 === '/') { state = 'code'; i++ }
    } else if (state === 'sq' || state === 'dq') {
      if (c === '\\') i++
      else if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"')) state = 'code'
    } else if (state === 'tpl') {
      if (c === '\\') i++
      else if (c === '`') state = 'code'
    }
  }
  throw new Error(`${name} 花括号不配对`)
}

/** 用伪造的 fs 环境把一段 listCandidateDrives 函数体跑起来，返回被选中的盘符。 */
function runDrives(fnBody, { exists = [], free = {} } = {}) {
  const existsSet = new Set(exists)
  const sandbox = {
    IS_WINDOWS: true,
    PREFERRED_DRIVE: 'D',
    MEMORY_DIR_NAME: 'dsh-fatfishdream-memory',
    systemDriveLetter: () => 'C',
    statSync: (p) => {
      if (existsSet.has(p)) return { isDirectory: () => true }
      throw new Error('ENOENT')
    },
    statfsSync: (p) => {
      const f = free[p]
      if (f === undefined) throw new Error('nofs')
      return { bavail: f.bavail, bsize: f.bsize ?? 4096 }
    },
  }
  const fn = new Function(...Object.keys(sandbox), `${fnBody}\nreturn listCandidateDrives`)(...Object.values(sandbox))
  return fn().map((d) => d.letter)
}

let body
try {
  body = extractFunction(SRC, 'listCandidateDrives')
} catch (e) {
  console.log(`❌ 抽取 listCandidateDrives 失败：${e.message} —— 本脚本视为失败`)
  process.exit(1)
}

console.log('=== 1. 真实函数体 + 假磁盘环境 ===\n')

// 场景 1：D: 是 0 字节可用的光驱 → 必须被排除
check(
  '0 字节可用的 D:（光驱）被排除',
  JSON.stringify(runDrives(body, { exists: ['D:\\'], free: { 'D:\\': { bavail: 0 } } })) === '[]',
)

// 场景 2：D: 是有剩余空间的真数据盘 → 必须入选
check(
  '有剩余空间的 D: 仍入选',
  JSON.stringify(runDrives(body, { exists: ['D:\\'], free: { 'D:\\': { bavail: 1048576 } } })) === '["D"]',
)

// 场景 3：一块非系统盘都没有（只有 C）→ 返回空
check(
  '只有 C 盘时返回空',
  JSON.stringify(runDrives(body, { exists: [], free: {} })) === '[]',
)

// 场景 4：D 光驱(free=0) + E 真盘(free>0) → 只剩 E
check(
  'D 光驱 + E 真盘 → 只剩 E',
  JSON.stringify(runDrives(body, {
    exists: ['D:\\', 'E:\\'],
    free: { 'D:\\': { bavail: 0 }, 'E:\\': { bavail: 2048 } },
  })) === '["E"]',
)

// 场景 5：C 是系统盘，即使存在也不被当候选
check(
  '系统盘 C: 不作为候选',
  JSON.stringify(runDrives(body, {
    exists: ['C:\\', 'D:\\'],
    free: { 'C:\\': { bavail: 1048576 }, 'D:\\': { bavail: 1048576 } },
  })) === '["D"]',
)

// 源码护栏：过滤判据真的在（防止将来被「顺手简化」掉）
check('源码里仍有 `if (free > 0)` 过滤判据', /if \(free > 0\) found\.push/.test(body))

console.log('\n=== 2. 自证：删掉 free>0 过滤后，0 字节光驱必须重新出现 ===\n')
{
  const mutated = body.replace('if (free > 0) found.push({ letter, root, free })', 'found.push({ letter, root, free })')
  check('自证注入锚点存在（函数体里找到过滤语句）', mutated !== body, '锚点没匹配上，注入无效')
  if (mutated !== body) {
    const letters = runDrives(mutated, { exists: ['D:\\'], free: { 'D:\\': { bavail: 0 } } })
    check(
      '去掉过滤后，0 字节光驱会被选进候选（说明本测试真的在量过滤逻辑）',
      JSON.stringify(letters) === '["D"]',
      `实际 = ${JSON.stringify(letters)}`,
    )
  }
}

console.log('\n' + '─'.repeat(60))
console.log(fail === 0 ? `✅ 全部通过：${pass} 通过 / 0 失败` : `❌ ${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)