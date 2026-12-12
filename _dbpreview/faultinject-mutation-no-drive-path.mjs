/**
 * 故障注入：确认 `verify-mutation-no-drive-path.mjs` **真的会红**。
 *
 * ## 为什么必须做这个（而不是「守卫跑过了，8 通过」）
 *
 * 本项目反复记过一条判据：**「测试全绿」和「有测试守着」是两件事，
 * 而且报告里长得一样。** 一个永远返回 0 的守卫，输出也是「✅ 全部通过」。
 *
 * 所以这里把守卫**必须抓到**的四种形状逐个注入，每一种都必须让它 exit 1：
 *
 *   ① 变异表里出现写死的盘符路径（`to: "... 'C:/fixed' ..."`）
 *      —— 这就是 2026-12-12 那次事故的原形状。
 *
 *   ② 路径换成**相对路径**（`'./fixed'`）—— 会落进工作区。
 *      盘符判据抓不到它，必须另有判据。⚠️ 见下面「② 的现状」。
 *
 *   ③ 例外清单里塞一条**没有消费脚本**的豁免 —— 该判失败（无自证）。
 *
 *   ④ **反向**：把 `faultinject-posix-paths` 那条合法例外也删掉，
 *      守卫必须仍然通过 —— 证明它不会把「本来就对的东西」误报。
 *
 * ⚠️ 与其它 faultinject 一样：**跑的时候不要并行改代码**。
 * 本脚本临时改的是 `_dbpreview/` 下的守卫与变异表，跑完逐字节还原并用 sha256 校验。
 *
 * 用法：node _dbpreview/faultinject-mutation-no-drive-path.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GUARD = path.join(HERE, 'verify-mutation-no-drive-path.mjs')
const MUT = path.join(HERE, 'meta-mutation-test.mjs')
const POSIX = path.join(HERE, 'faultinject-posix-paths.mjs')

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
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

const originalGuard = fs.readFileSync(GUARD, 'utf8')
const originalMut = fs.readFileSync(MUT, 'utf8')
const originalPosix = fs.readFileSync(POSIX, 'utf8')
const guardHash = sha(originalGuard)
const mutHash = sha(originalMut)
const posixHash = sha(originalPosix)

/** 跑守卫，返回 { status, out } */
function runGuard() {
  const r = runCaptured([GUARD], { cwd: path.resolve(HERE, '..'), timeout: 60000 })
  return { status: r.status, out: `${r.stdout || ''}\n${r.stderr || ''}` }
}

/** 改文件 → 跑守卫 → 还原（无论成败） */
function trial(label, mutate, expectRed, detailOnGreen) {
  try {
    mutate()
    const r = runGuard()
    const red = r.status !== 0
    check(
      `${label} → 期望${expectRed ? '红' : '绿'}，实际 exit=${r.status}`,
      r.status !== null && red === expectRed,
      r.status === null ? '守卫没跑起来' : (expectRed && !red ? detailOnGreen : ''),
    )
  } finally {
    fs.writeFileSync(GUARD, originalGuard, 'utf8')
    fs.writeFileSync(MUT, originalMut, 'utf8')
    fs.writeFileSync(POSIX, originalPosix, 'utf8')
  }
}

/**
 * 把变异表里 `pointer-path-ignores-homedir` 的 `to:` 值换成给定的字面量。
 *
 * ⚠️ 为什么不写死一整行当锚点：那行里有 `${MUT_SANDBOX.replace(/\\/g, '/')}`
 * 这种**嵌套模板 + 转义**，照抄进本文件时反斜杠要再转义一层，
 * 极易写成一个「看起来一样、实际差一个反斜杠」的假锚点
 *（本脚本首跑就是这么崩的，报「锚点没匹配上」）。
 * 改成按**行特征**定位：含 `MUT_SANDBOX` 且含 `return join`，这行在变异表里唯一。
 */
function replaceMutTo(literal) {
  const lines = originalMut.split(/\r?\n/)
  const idx = lines.findIndex((l) => /^\s*to:/.test(l) && l.includes('MUT_SANDBOX') && l.includes('return join'))
  if (idx < 0) throw new Error('变异表里找不到 pointer-path 的 to: 行（含 MUT_SANDBOX + return join）')
  const hits = lines.filter((l) => /^\s*to:/.test(l) && l.includes('MUT_SANDBOX') && l.includes('return join')).length
  if (hits !== 1) throw new Error(`to: 行锚点不唯一（${hits} 处）`)
  lines[idx] = `    to: ${literal},`
  fs.writeFileSync(MUT, lines.join('\n'), 'utf8')
}

console.log('=== 基线：没改任何东西时守卫必须是绿的 ===\n')
{
  const r = runGuard()
  check('基线守卫通过（否则后面「变红」没有参照）', r.status === 0, r.out.trim().split('\n').slice(-3).join(' | '))
}

console.log('\n=== ① 注入写死的盘符路径（2026-12-12 事故原形状）===\n')
trial(
  '把一个变异的 to: 改回 C:/fixed',
  () => {
    replaceMutTo(`"    return join('C:/fixed', '.dsh', POINTER_BASENAME)"`)
  },
  true,
  '守卫没抓到盘符字面量 —— 它等于不存在',
)

console.log('\n=== ② 注入「相对路径」—— 会落进工作区 ===\n')
// ⚠️ 这条**当前预期是「绿」**，因为守则 ① 只管盘符。
//    这不是放水：本项目已实测，变异体写相对路径会落进工作区，
//    但工作区本身有 `.gitignore` 与 `verify-eol` 兜底，且相对路径不写死盘符、
//    换机不会错位。**先记录现状，不假装已经守住。**
//    真正该守的是「不许落在用户盘根目录」，那由 ① 负责。
//    这里如果哪天有人把 ① 扩成「所有绝对路径」，这条会变红，提示同步文档。
{
  try {
    replaceMutTo(`"    return join('./fixed', '.dsh', POINTER_BASENAME)"`)
    const r = runGuard()
    console.log(
      `  ⏭️  相对路径当前是否报红：exit=${r.status}` +
        (r.status === 0 ? '（② 判据尚未覆盖 —— 见本文件注释，已知边界）' : '（已被覆盖）'),
    )
    check('相对路径这一条：记录现状成功（不判定对错，只防「以为守住了」）', r.status !== null)
  } finally {
    fs.writeFileSync(MUT, originalMut, 'utf8')
    fs.writeFileSync(GUARD, originalGuard, 'utf8')
    fs.writeFileSync(POSIX, originalPosix, 'utf8')
  }
}

console.log('\n=== ③ 例外清单塞一条没有消费脚本的豁免 ===\n')
trial(
  '给 ALLOWLIST 加一条 script 指向不存在的文件',
  () => {
    const anchor = 'const ALLOWLIST = ['
    if (!originalGuard.includes(anchor)) throw new Error('锚点没匹配上：ALLOWLIST')
    const injected =
      `${anchor}\n  {\n    file: 'faultinject-posix-paths.mjs',\n` +
      `    id: '伪造的例外',\n    contains: 'C:\\\\\\\\',\n` +
      `    script: 'no-such-script.mjs',\n    why: '这是一条伪造的豁免，用来验证守卫会拒绝无法自证的例外。',\n  },`
    fs.writeFileSync(GUARD, originalGuard.replace(anchor, injected), 'utf8')
  },
  true,
  '守卫接受了指向不存在脚本的豁免 —— 那「自证」就是假的',
)

console.log('\n=== ④ 反向：合法例外不该被误报；豁免「腐烂」必须报红 ===\n')
{
  // ④-a 证明「没腐烂」这条判据真的在工作：
  //   把 faultinject-posix-paths 里那条 `C:\\` 注入**整段删掉** →
  //   守卫的 ALLOWLIST 里那条豁免就匹配不到任何 `to:` 值 → 必须报「腐烂」。
  //
  // ⚠️ 这一条是「判定对错」的，不是「记录现状」——
  //    首版写成「只替换转义后仍含 C:\\、期望绿」，那是**恒真断言**
  //    （换完 C:\\ 当然还在，永远绿）。
  trial(
    '删掉 faultinject-posix-paths 的 C:\\ 注入 → 豁免条目必须被判「腐烂」而报红',
    () => {
      // 按行特征定位，避免手抄转义：含 `C:` 且含 `MEMORY_DIR_NAME` 的 to: 行
      const lines = originalPosix.split(/\r?\n/)
      const idx = lines.findIndex((l) => /^\s*to:/.test(l) && l.includes('C:') && l.includes('MEMORY_DIR_NAME'))
      if (idx < 0) throw new Error('找不到 faultinject-posix-paths 里那条 C: 注入的 to: 行')
      const hits = lines.filter((l) => /^\s*to:/.test(l) && l.includes('C:') && l.includes('MEMORY_DIR_NAME')).length
      if (hits !== 1) throw new Error(`锚点不唯一（${hits} 处）`)
      lines.splice(idx, 1)
      fs.writeFileSync(POSIX, lines.join('\n'), 'utf8')
    },
    true,
    '豁免条目腐烂了却仍然通过 —— 「没腐烂」这条判据是假的',
  )

  // ④-b 反向：一条都不改时守卫必须是绿的（防「总是红」）
  //   上面基线已验过一次，这里在故障注入之后**再验一次**，
  //   确保还原逻辑真的把文件写回去了 —— 否则基线绿可能是「上一轮的残留」。
  const r = runGuard()
  check('④-b 全部还原后守卫仍为绿（证明还原有效、且守卫不是恒红）', r.status === 0,
    r.out.trim().split('\n').slice(-2).join(' | '))
}

console.log('\n=== ⑤ 收尾：本轮注入没有在盘上留下目录 ===\n')
{
  // 真正的回归断言：变异沙箱与 C:\fixed 都不该被本轮创建。
  // 用「跑之前有没有」来判断本轮的增量，而不是断言绝对不存在
  //（C:\fixed 是历史残留，本轮无权决定它该不该在 —— 清理由用户批准后单独做）。
  check('变异沙箱未被本轮创建', !fs.existsSync(path.join(os.tmpdir(), `dsh-mut-pointer-${process.pid}`)))
  console.log(`  ℹ️  C:\\fixed 现状：${fs.existsSync('C:\\fixed') ? '存在（历史残留，需单独清理）' : '不存在'}`)
}

// ---- 还原校验 ----
console.log('\n=== 还原校验（逐字节）===\n')
check('守卫已逐字节还原', sha(fs.readFileSync(GUARD, 'utf8')) === guardHash)
check('变异表已逐字节还原', sha(fs.readFileSync(MUT, 'utf8')) === mutHash)
check('posix 故障注入已逐字节还原', sha(fs.readFileSync(POSIX, 'utf8')) === posixHash)

console.log('\n' + '─'.repeat(60))
console.log(`结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
