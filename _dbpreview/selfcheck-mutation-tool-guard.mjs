/**
 * 自检：变异测试脚本的主入口守卫、单实例锁与中断恢复保护（不触发真实变异）
 *
 * 2026-12-24（P0 事故后）：今天 19:24 另一个代理只执行了
 *   node -e "import('./_dbpreview/meta-mutation-test.mjs')..."
 * 想读 MUTATIONS；但当时脚本顶层直接跑变异循环、**没有 main 守卫**，
 * 结果生产源码被改坏、.mutbak 残留。
 *
 * 本脚本守的就是「import 不应该有副作用」以及配套的三道保护：
 *   ① 静态：有 isMainModule() 守卫，MUTATIONS 非空表（防空表恒真）；
 *   ② 行为：`import()` 只拿到导出，目标文件 sha256 逐字节不变、无 .mutbak 残留；
 *   ③ --dry-run 全匹配且退出码 0；
 *   ④ 锁被活进程占用时无参运行必须快速拒绝（exit 1）且不碰文件；
 *   ⑤ restoreFileFromBackup 真能把假目标恢复回原文并删掉备份；
 *   ⑥ 故障注入自证：把仓库脚本拷到临时目录、把守卫换成 if (true)，
 *      它必须被预置的 .mutbak 哨兵拦下（没有 IMPORTED_OK）——
 *      证明第 ② 步在「守卫被拆掉」时真的会变红。
 *
 * ⚠️ 本脚本绝不触发真实变异循环：子进程只跑 import / --dry-run / 活锁拒跑 / 隔离副本。
 * 所有写入都在系统临时目录里，跑完删除。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const META = path.join(HERE, 'meta-mutation-test.mjs')
const PLUGIN_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mutguard-'))

// 临时目录兜底清理：即使中途抛错也不在系统盘留垃圾（正常路径末尾也会显式清）
process.on('exit', () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true })
  } catch {
    // 清不掉只能留在临时目录，系统会回收
  }
})

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${label}`)
  } else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}  ← ${detail}`)
  }
}

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function listMutbak() {
  if (!fs.existsSync(PLUGIN_DIR)) return []
  return fs
    .readdirSync(PLUGIN_DIR)
    .filter((n) => n.includes('.mutbak'))
    .sort()
}

const metaSrc = fs.readFileSync(META, 'utf8')

// 从 MUTATIONS 静态提取目标文件（不 import 脚本，避免在守卫失效时把测试进程拖进变异循环）
const targetRel = [...new Set([...metaSrc.matchAll(/^\s*file:\s*'([^']+)'/gm)].map((m) => m[1]))]
const targetAbs = targetRel.map((f) => path.resolve(REPO, f))

// 基线：目标文件必须都在；有 .mutbak 残留就立刻报错退出，不跑任何子进程（原脚本拒跑语义）
const baseline = new Map()
for (const p of targetAbs) {
  if (!fs.existsSync(p)) {
    console.log(`❌ 目标文件不存在：${p}`)
    process.exit(1)
  }
  baseline.set(p, sha256File(p))
}
const baselineLeftovers = listMutbak()
if (baselineLeftovers.length > 0) {
  console.log('❌ 基线已有 .mutbak 残留，拒绝继续自检（先按 meta-mutation-test 的提示处理）：')
  for (const f of baselineLeftovers) console.log(`   - dsh-fatfishdream-memory/${f}`)
  process.exit(1)
}

function hashesUnchanged() {
  const changed = []
  for (const [p, hash] of baseline) {
    const now = fs.existsSync(p) ? sha256File(p) : '(文件消失)'
    if (now !== hash) changed.push(`${path.relative(REPO, p)} ${hash.slice(0, 8)}→${String(now).slice(0, 8)}`)
  }
  return changed
}

function lockEnv(lockFile) {
  return { ...process.env, DSH_MUTATION_LOCK_PATH: lockFile }
}

console.log('=== ① 静态：主入口守卫与变异表非空 ===\n')
{
  const guardCount = metaSrc.split('if (isMainModule())').length - 1
  check('meta-mutation-test.mjs 含 isMainModule() 调用守卫（且只出现 1 处）', guardCount === 1, `count=${guardCount}`)
  check('脚本导出 isMainModule（供守卫与自检调用）', /export function isMainModule\s*\(/.test(metaSrc))
  check('脚本导出 scanLeftovers / restoreActiveMutation / restoreFileFromBackup',
    /export function scanLeftovers\s*\(/.test(metaSrc) &&
    /export function restoreActiveMutation\s*\(/.test(metaSrc) &&
    /export function restoreFileFromBackup\s*\(/.test(metaSrc))

  const start = metaSrc.indexOf('MUTATIONS = [')
  const end = start < 0 ? -1 : metaSrc.indexOf('\n]\n', start)
  const region = start >= 0 && end > start ? metaSrc.slice(start, end) : ''
  const idCount = (region.match(/^\s{4}id:\s*'/gm) || []).length
  check('MUTATIONS 条目数 > 20（防空表恒真）', idCount > 20, `idCount=${idCount}`)
  check('目标文件从 MUTATIONS 解析出 > 0 个', targetAbs.length > 0, `count=${targetAbs.length}`)
}

console.log('\n=== ② 行为：import 只拿导出，不产生任何副作用 ===\n')
{
  const lockFile = path.join(TMP, 'lock-import.lock')
  const r = runCaptured(
    ['-e', "import('./_dbpreview/meta-mutation-test.mjs').then(m=>console.log('MUT_COUNT=' + m.MUTATIONS.length))"],
    { cwd: REPO, timeout: 15000, env: lockEnv(lockFile) },
  )
  const out = `${r.stdout || ''}\n${r.stderr || ''}`
  check('import 子进程正常退出（exit 0）', r.status === 0,
    `status=${r.status} error=${r.error ? `${r.error.code || ''} ${r.error.message}` : 'none'}`)
  const m = out.match(/MUT_COUNT=(\d+)/)
  check('stdout 含 MUT_COUNT= 且条目数 > 20', !!m && Number(m[1]) > 20, `out=${out.trim().slice(0, 120)}`)
  check('import 没有抢占变异锁（未进入 main）', !fs.existsSync(lockFile))
  const changed = hashesUnchanged()
  check('所有目标文件 sha256 完全不变', changed.length === 0, changed.join(' | '))
  const left = listMutbak()
  check('import 后仍无 .mutbak* 残留', left.length === 0, left.join(', '))
}

console.log('\n=== ③ --dry-run：全匹配且 exit 0 ===\n')
{
  const lockFile = path.join(TMP, 'lock-dryrun.lock')
  const r = runCaptured(['_dbpreview/meta-mutation-test.mjs', '--dry-run'], {
    cwd: REPO,
    timeout: 30000,
    env: lockEnv(lockFile),
  })
  const out = `${r.stdout || ''}\n${r.stderr || ''}`
  check('dry-run exit 0', r.status === 0,
    `status=${r.status} error=${r.error ? `${r.error.code || ''} ${r.error.message}` : 'none'}`)
  check('输出含「个变异点已匹配」', out.includes('个变异点已匹配'))
  check('输出含「去掉 --dry-run 才会真的改文件。」', out.includes('去掉 --dry-run 才会真的改文件。'))
  const unmatchedLines = out.split(/\r?\n/).filter((l) => l.includes('未匹配')).length
  check('未匹配警告行数为 0', unmatchedLines === 0, `lines=${unmatchedLines}`)
  check('dry-run 结束后释放了自己的锁', !fs.existsSync(lockFile))
  const changed = hashesUnchanged()
  check('dry-run 后目标文件 sha256 不变', changed.length === 0, changed.join(' | '))
}

console.log('\n=== ④ 活锁拒跑：锁被本测试进程持有 → 必须快速拒绝 ===\n')
{
  const lockFile = path.join(TMP, 'lock-live.lock')
  fs.writeFileSync(lockFile, `${process.pid}\n`, 'utf8')
  const startedAt = Date.now()
  const r = runCaptured(['_dbpreview/meta-mutation-test.mjs'], {
    cwd: REPO,
    timeout: 15000,
    env: lockEnv(lockFile),
  })
  const elapsed = Date.now() - startedAt
  const out = `${r.stdout || ''}\n${r.stderr || ''}`
  check('15 秒内结束（非超时）', r.status !== null && r.error?.code !== 'ETIMEDOUT',
    `elapsed=${elapsed}ms status=${r.status} error=${r.error ? `${r.error.code || ''} ${r.error.message}` : 'none'}`)
  check('exit 1', r.status === 1, `status=${r.status}`)
  check('输出提到已有实例在运行 / 锁', out.includes('已有变异测试实例在运行') || out.includes('锁'),
    `out=${out.trim().slice(0, 160)}`)
  check('活锁没有被拒跑实例误删（仍指向本测试进程）',
    fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8').trim() === String(process.pid))
  const changed = hashesUnchanged()
  check('拒跑后目标文件 sha256 不变', changed.length === 0, changed.join(' | '))
  const left = listMutbak()
  check('拒跑后无 .mutbak* 残留', left.length === 0, left.join(', '))
  try { fs.unlinkSync(lockFile) } catch { /* 已删 */ }
}

console.log('\n=== ⑤ restoreFileFromBackup：恢复原文、校验 sha256、删除备份 ===\n')
{
  const original = 'export const v = 1\n'
  const mutated = 'export const v = 2\n'
  const target = path.join(TMP, 'fake-target.js')
  const backup = `${target}.mutbak.test`
  fs.writeFileSync(target, mutated, 'utf8')
  fs.writeFileSync(backup, original, 'utf8')
  const lockFile = path.join(TMP, 'lock-restore.lock')
  const modUrl = pathToFileURL(META).href
  const code = [
    `import(${JSON.stringify(modUrl)}).then((m) => {`,
    `  if (typeof m.restoreFileFromBackup !== 'function') { console.log('NO_EXPORT'); process.exit(2) }`,
    `  m.restoreFileFromBackup(${JSON.stringify(target)}, ${JSON.stringify(original)}, ${JSON.stringify(backup)})`,
    `  console.log('NO_ACTIVE_RESTORE=' + m.restoreActiveMutation())`,
    `})`,
  ].join('\n')
  const r = runCaptured(['-e', code], { cwd: REPO, timeout: 15000, env: lockEnv(lockFile) })
  const out = `${r.stdout || ''}\n${r.stderr || ''}`
  check('恢复入口子进程 exit 0', r.status === 0,
    `status=${r.status} error=${r.error ? `${r.error.code || ''} ${r.error.message}` : 'none'} out=${out.trim().slice(0, 120)}`)
  check('无活动变异时 restoreActiveMutation() 返回 false', out.includes('NO_ACTIVE_RESTORE=false'))
  check('假目标文件已恢复为原文（逐字节）', fs.readFileSync(target, 'utf8') === original,
    `now=${JSON.stringify(fs.readFileSync(target, 'utf8'))}`)
  check('备份文件已删除', !fs.existsSync(backup))
  check('恢复入口没有碰变异锁', !fs.existsSync(lockFile))
}

console.log('\n=== ⑥ 故障注入自证：拆掉主守卫的隔离副本必须无法 import 成功 ===\n')
{
  // 把仓库脚本拷到临时目录；改三处：
  //   a) 主守卫 if (isMainModule()) → if (true)（assume: 拆掉守卫）
  //   b) REPO 指到临时假仓库（里面有 .leftover.mutbak 哨兵）
  //   c) './lib-spawn-capture.mjs' → 绝对 file URL（副本不在 _dbpreview 下）
  // 预期：它真的进入 main()，立刻被哨兵残留拦下 exit 1，**打印不出 IMPORTED_OK**。
  const tmpRepo = path.join(TMP, 'fakerepo')
  const fakePluginDir = path.join(tmpRepo, 'dsh-fatfishdream-memory')
  fs.mkdirSync(fakePluginDir, { recursive: true })
  fs.writeFileSync(path.join(fakePluginDir, '.leftover.mutbak'), 'sentinel\n', 'utf8')

  const GUARD = 'if (isMainModule())'
  const REPO_LINE = "const REPO = path.resolve(HERE, '..')"
  const LIB_IMPORT = "'./lib-spawn-capture.mjs'"
  const count = (s, needle) => s.split(needle).length - 1
  check('自证锚点：主守卫出现且仅出现 1 次', count(metaSrc, GUARD) === 1, `count=${count(metaSrc, GUARD)}`)
  check('自证锚点：REPO 声明出现且仅出现 1 次', count(metaSrc, REPO_LINE) === 1, `count=${count(metaSrc, REPO_LINE)}`)
  check('自证锚点：lib-spawn-capture import 出现且仅出现 1 次', count(metaSrc, LIB_IMPORT) === 1,
    `count=${count(metaSrc, LIB_IMPORT)}`)

  let mutant = metaSrc
  if (count(mutant, GUARD) === 1) mutant = mutant.replace(GUARD, 'if (true)')
  if (count(mutant, REPO_LINE) === 1) mutant = mutant.replace(REPO_LINE, `const REPO = ${JSON.stringify(tmpRepo)}`)
  if (count(mutant, LIB_IMPORT) === 1) {
    const libUrl = pathToFileURL(path.join(HERE, 'lib-spawn-capture.mjs')).href
    mutant = mutant.replace(LIB_IMPORT, JSON.stringify(libUrl))
  }
  const mutantFile = path.join(TMP, 'meta-mutant.mjs')
  fs.writeFileSync(mutantFile, mutant, 'utf8')
  const mutantUrl = pathToFileURL(mutantFile).href
  const lockFile = path.join(TMP, 'lock-mutant.lock')
  const r = runCaptured(
    ['-e', `import(${JSON.stringify(mutantUrl)}).then(()=>console.log('IMPORTED_OK'))`],
    { cwd: TMP, timeout: 15000, env: lockEnv(lockFile) },
  )
  const out = `${r.stdout || ''}\n${r.stderr || ''}`
  check('未守卫副本真的进入 main（被残留哨兵拦下，exit 1）',
    r.status === 1 && out.includes('检测到上一轮残留的备份文件'),
    `status=${r.status} out=${out.trim().slice(0, 160)}`)
  check('未守卫副本输出里不含 IMPORTED_OK（证明第 ② 步会变红）', !out.includes('IMPORTED_OK'),
    `out=${out.trim().slice(0, 160)}`)
  check('未守卫副本没有碰真实仓库文件（sha256 不变）', hashesUnchanged().length === 0,
    hashesUnchanged().join(' | '))
  check('未守卫副本没有在真实仓库留下 .mutbak',
    listMutbak().length === 0, listMutbak().join(', '))
  check('未守卫副本释放了临时锁', !fs.existsSync(lockFile))
}

console.log('\n' + '─'.repeat(60))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}

// 显式清理（exit 钩子兜底）；只有全部通过才 exit 0
try {
  fs.rmSync(TMP, { recursive: true, force: true })
} catch { /* 退出钩子再试一次 */ }
process.exit(fail === 0 ? 0 : 1)
