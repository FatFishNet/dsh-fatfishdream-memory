/**
 * B11 回归：`isInside` 只是词法比较，Windows junction / 符号链接可绕过迁移守卫。
 *
 * ## 防线
 *
 * `dsh-fatfishdream-memory/index.js` 新增两个顶层函数：
 *   - `resolveRealPath(input)`：已存在部分 realpath；不存在时对最近已存在祖先
 *     realpath 后拼回剩余路径段（解析 junction / 符号链接）。
 *   - `assertNoPathLinks(input)`：目标本身或任一祖先是 junction / 符号链接即拒绝。
 *
 * `migrateRoot` / `moveProject` 的 B11 守卫先拒链接，再用 realpath 规范化后的
 * 两侧路径跑 `isInside`（保留原词法守卫行与 `isInside` 纯函数体，兼容既有测试）。
 *
 * ## 怎么测（不抄一份实现）
 *
 * 从真实 index.js 按大括号配对抽出 `isInside` / `resolveRealPath` /
 * `assertNoPathLinks`，并抽出两处 `B11-GUARD-START..END` 守卫代码块，
 * 注入真实 `node:fs` / `node:path` 执行。用临时目录真实创建 junction（以及
 * 在有权限时创建 dir symlink），不碰真实记忆根与 memory.db。
 *
 * 清理时先逐条 unlink 链接本身，再删临时根，绝不递归删链接目标。
 * 任何断言失败以非 0 退出。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INDEX = process.env.B11_INDEX
  ? path.resolve(process.env.B11_INDEX)
  : path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')
const SRC = fs.readFileSync(INDEX, 'utf8')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}  ← ${detail}`)
  }
}
function throws(fn) {
  try { fn(); return false } catch { return true }
}
function errorMessage(fn) {
  try { fn(); return '' } catch (error) { return String((error && error.message) || error) }
}

/** 从真实源码按大括号配对抽出函数定义。 */
function extractFn(name) {
  const re = new RegExp(`^[ \\t]*function ${name}\\(`, 'm')
  const m = re.exec(SRC)
  if (!m) throw new Error(`源码里找不到 function ${name}`)
  const open = SRC.indexOf('{', m.index)
  let depth = 0
  let started = false
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === '{') { depth++; started = true }
    else if (SRC[i] === '}') { depth--; if (started && depth === 0) return SRC.slice(m.index, i + 1) }
  }
  throw new Error(`function ${name} 的大括号不配对`)
}

/** 抽出某个函数体内的 B11-GUARD-START..END 守卫代码（真正执行的守卫，不是复刻）。 */
function extractGuard(fnName) {
  const fnAt = SRC.indexOf(`async function ${fnName}(`)
  if (fnAt < 0) throw new Error(`源码里找不到 function ${fnName}`)
  const startTag = '// B11-GUARD-START'
  const endTag = '// B11-GUARD-END'
  const from = SRC.indexOf(startTag, fnAt)
  const to = SRC.indexOf(endTag, from)
  if (from < 0 || to < 0) throw new Error(`${fnName} 里找不到 B11 守卫标记`)
  return SRC.slice(from + startTag.length, to).replace(/^\s*\n/, '')
}

const deps = {
  resolve: path.resolve,
  dirname: path.dirname,
  join: path.join,
  basename: path.basename,
  relativePath: path.relative,
  isAbsolute: path.isAbsolute,
  realpathSync: fs.realpathSync,
  lstatSync: fs.lstatSync,
}
const { isInside, resolveRealPath, assertNoPathLinks } = new Function(
  ...Object.keys(deps),
  [
    extractFn('isInside'),
    extractFn('resolveRealPath'),
    extractFn('assertNoPathLinks'),
    'return { isInside, resolveRealPath, assertNoPathLinks }',
  ].join('\n'),
)(...Object.values(deps))

const migrateGuardSrc = extractGuard('migrateRoot')
const moveGuardSrc = extractGuard('moveProject')
const migrateGuard = new Function(
  'root', 'nextRoot', 'isInside', 'resolveRealPath', 'assertNoPathLinks',
  migrateGuardSrc,
)
const moveGuard = new Function(
  'current', 'nextDir', 'isInside', 'resolveRealPath', 'assertNoPathLinks',
  moveGuardSrc,
)
function runMigrateGuard(root, nextRoot) {
  return migrateGuard(root, nextRoot, isInside, resolveRealPath, assertNoPathLinks)
}
function runMoveGuard(current, nextDir) {
  return moveGuard(current, nextDir, isInside, resolveRealPath, assertNoPathLinks)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b11-is-inside-realpath-'))
const links = []
function makeJunction(target, linkPath) {
  fs.symlinkSync(target, linkPath, 'junction')
  links.push(linkPath)
}
function makeDirSymlink(target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'dir')
    links.push(linkPath)
    return true
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      console.log(`  ⚠️ 本机无权限创建 dir symlink（${error.code}），同场景由 junction 覆盖`)
      return false
    }
    throw error
  }
}

try {
  const mem = path.join(tmp, 'mem')
  const memSub = path.join(mem, 'sub')
  const memProj = path.join(mem, 'proj')
  const memProjInner = path.join(memProj, 'inner')
  const memDotBackup = path.join(mem, '..backup')
  const mem2 = path.join(tmp, 'mem2')
  const outside = path.join(tmp, 'outside')
  const outsideReal = path.join(outside, 'realSub')
  for (const dir of [mem, memSub, memProj, memProjInner, memDotBackup, mem2, outside, outsideReal]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(path.join(memProj, 'data.txt'), 'b11')

  const realMem = fs.realpathSync(mem)
  const realMemSub = fs.realpathSync(memSub)
  const realOutside = fs.realpathSync(outside)

  // root 外 junction → root / root 内子目录 / 项目目录
  const jToMem = path.join(outside, 'jToMem')
  const jToMemSub = path.join(outside, 'jToMemSub')
  const jParentToMem = path.join(outside, 'jParentToMem')
  const jToProj = path.join(outside, 'jToProj')
  const jParentToProj = path.join(outside, 'jParentToProj')
  // 指向 root 之外的 junction（只可能被链接守卫拒绝）
  const jToOutside = path.join(outside, 'jToOutside')
  // root 内 junction → root 外（反向）
  const jInsideToOutside = path.join(mem, 'jToOutside')
  makeJunction(mem, jToMem)
  makeJunction(memSub, jToMemSub)
  makeJunction(mem, jParentToMem)
  makeJunction(memProj, jToProj)
  makeJunction(memProj, jParentToProj)
  makeJunction(outsideReal, jToOutside)
  makeJunction(outsideReal, jInsideToOutside)
  const sToMemSub = path.join(outside, 'sToMemSub')
  const hasSymlink = makeDirSymlink(memSub, sToMemSub)

  console.log('=== 1. isInside 词法边界（非链接普通路径）===')
  check('子目录 → true', isInside(mem, memSub) === true)
  check('自身 → true', isInside(mem, mem) === true)
  check('父目录 → false', isInside(mem, tmp) === false)
  check('兄弟目录 mem2 → false（D:\\Mem2 类边界）', isInside(mem, mem2) === false)
  check('前缀相同但非子目录（mem2 vs mem）→ false', isInside(mem2, mem) === false)
  check('..backup 正常子目录 → true', isInside(mem, memDotBackup) === true)
  check('..backup 下的子路径 → true', isInside(mem, path.join(memDotBackup, 'a')) === true)
  check('..backups 前缀陷阱 → true', isInside(mem, path.join(mem, '..backups')) === true)
  check('容器/内容反序（子目录 vs root）→ false', isInside(memSub, mem) === false)
  check('不存在的根内路径 → true', isInside(mem, path.join(mem, 'not', 'there')) === true)
  check('不存在的根外路径 → false', isInside(mem, path.join(outside, 'fresh', 'deep')) === false)
  check('普通外部目录 → false', isInside(mem, outside) === false)

  console.log('\n=== 2. resolveRealPath：realpath + 最近已存在祖先拼回剩余段 ===')
  check('junction 本身解析为 root', resolveRealPath(jToMem) === realMem)
  check('junction 内不存在的子路径解析为 root 内子路径',
    resolveRealPath(path.join(jToMemSub, 'fresh', 'deep')) === path.join(realMemSub, 'fresh', 'deep'))
  check('父目录是 junction 的不存在目标解析为 root 内路径',
    resolveRealPath(path.join(jParentToMem, 'fresh', 'deep')) === path.join(realMem, 'fresh', 'deep'))
  check('普通不存在目标按最近已存在祖先解析（root 内）',
    resolveRealPath(path.join(mem, 'absent', 'a', 'b')) === path.join(realMem, 'absent', 'a', 'b'))
  check('普通不存在目标按最近已存在祖先解析（root 外）',
    resolveRealPath(path.join(outside, 'fresh', 'deep')) === path.join(realOutside, 'fresh', 'deep'))
  check('root 外 junction 解析后 isInside(realRoot, realTarget) === true',
    isInside(resolveRealPath(mem), resolveRealPath(jToMem)) === true)
  check('root 外 junction 的不存在子路径解析后落入 root',
    isInside(resolveRealPath(mem), resolveRealPath(path.join(jParentToMem, 'fresh', 'deep'))) === true)
  check('反向：以 junction 为容器、真实 root 内路径为目标 → true',
    isInside(resolveRealPath(jToMem), resolveRealPath(path.join(mem, 'sub', 'x'))) === true)
  check('反向：root 内 junction 指向外部，容器为外部目录 → true',
    isInside(resolveRealPath(outside), resolveRealPath(path.join(jInsideToOutside, 'x'))) === true)
  check('junction 解析后不属于外部目录',
    isInside(resolveRealPath(outside), resolveRealPath(jToMem)) === false)
  check('盲区自证：纯词法 isInside(mem, jToMem) 会漏判（false）',
    isInside(mem, jToMem) === false)
  if (hasSymlink) {
    check('dir symlink 解析后落在 root 内',
      isInside(resolveRealPath(mem), resolveRealPath(path.join(sToMemSub, 'fresh'))) === true)
  }

  console.log('\n=== 3. assertNoPathLinks：目标或祖先含链接即拒绝 ===')
  check('普通已存在目录放行', !throws(() => assertNoPathLinks(outsideReal)))
  check('普通不存在的后代放行', !throws(() => assertNoPathLinks(path.join(outside, 'fresh', 'deep'))))
  check('..backup 普通路径放行', !throws(() => assertNoPathLinks(path.join(memDotBackup, 'new'))))
  check('目标是 junction 拒绝', throws(() => assertNoPathLinks(jToMem)))
  check('目标是 junction 的不存在后代拒绝', throws(() => assertNoPathLinks(path.join(jToMemSub, 'fresh'))))
  check('父目录是 junction 的不存在目标拒绝', throws(() => assertNoPathLinks(path.join(jParentToMem, 'fresh', 'deep'))))
  check('指向外部的 junction 也拒绝', throws(() => assertNoPathLinks(jToOutside)))
  check('root 内指向外部的 junction 拒绝', throws(() => assertNoPathLinks(jInsideToOutside)))
  if (hasSymlink) {
    check('目标是 dir symlink 拒绝', throws(() => assertNoPathLinks(sToMemSub)))
  }
  check('lstatSync 确实把 Windows junction 识别为符号链接', fs.lstatSync(jToMem).isSymbolicLink() === true)

  console.log('\n=== 3b. assertNoPathLinks 错误文案（R13：指明链接祖先 + 可操作提示，不放松判定）===')
  const HINT = '请改用不含 junction / 符号链接的真实路径'
  const ancestorMsg = errorMessage(() => assertNoPathLinks(path.join(jParentToMem, 'fresh', 'deep')))
  check('祖先是链接时错误消息标出具体链接祖先路径（而非目标路径）',
    ancestorMsg.includes('链接祖先路径') && ancestorMsg.includes(jParentToMem) && !ancestorMsg.includes('fresh'),
    ancestorMsg)
  check('祖先是链接时错误消息带可操作提示', ancestorMsg.includes(HINT), ancestorMsg)
  const targetMsg = errorMessage(() => assertNoPathLinks(jToMem))
  check('目标本身是 junction 时错误消息指明该链接路径',
    targetMsg.includes('链接祖先路径') && targetMsg.includes(jToMem), targetMsg)
  check('目标本身是 junction 时错误消息带可操作提示', targetMsg.includes(HINT), targetMsg)
  const outsideMsg = errorMessage(() => assertNoPathLinks(jToOutside))
  check('指向外部的 junction 拒绝消息指明链接路径并带提示',
    outsideMsg.includes('链接祖先路径') && outsideMsg.includes(jToOutside) && outsideMsg.includes(HINT),
    outsideMsg)
  if (hasSymlink) {
    const symMsg = errorMessage(() => assertNoPathLinks(sToMemSub))
    check('dir symlink 拒绝消息指明链接路径并带提示',
      symMsg.includes('链接祖先路径') && symMsg.includes(sToMemSub) && symMsg.includes(HINT), symMsg)
  }

  console.log('\n=== 4. migrateRoot 守卫（真实源码 B11-GUARD 块）===')
  check('拒绝 root 外 junction → root', throws(() => runMigrateGuard(mem, jToMem)))
  check('拒绝 root 外 junction → root 子目录 + 不存在后代',
    throws(() => runMigrateGuard(mem, path.join(jToMemSub, 'fresh', 'deep'))))
  check('拒绝父目录是 junction、解析后落回 root 的不存在目标',
    throws(() => runMigrateGuard(mem, path.join(jParentToMem, 'fresh', 'deep'))))
  check('拒绝 root 的子目录（既有行为）', throws(() => runMigrateGuard(mem, memSub)))
  check('拒绝 ..backup 子目录（既有词法边界不回归）', throws(() => runMigrateGuard(mem, memDotBackup)))
  check('拒绝指向 root 外的 junction（仅链接守卫能拦）',
    throws(() => runMigrateGuard(mem, jToOutside)))
  check('放行普通兄弟目录 mem2（D:\\Mem2 类边界）',
    !throws(() => runMigrateGuard(mem, mem2)))
  check('放行普通不存在的外部目标',
    !throws(() => runMigrateGuard(mem, path.join(outside, 'fresh', 'deep'))))
  check('放行普通已存在的外部目标',
    !throws(() => runMigrateGuard(mem, outsideReal)))
  if (hasSymlink) {
    check('拒绝 root 外 dir symlink → root 子目录',
      throws(() => runMigrateGuard(mem, path.join(sToMemSub, 'fresh'))))
  }
  // 盲区自证：指向外部的 junction 在 realpath 比较中是 false，全靠 assertNoPathLinks 拒绝
  check('自证：指向外部的 junction 不落入 root，链接守卫是唯一防线',
    isInside(resolveRealPath(mem), resolveRealPath(jToOutside)) === false &&
    throws(() => assertNoPathLinks(jToOutside)))

  console.log('\n=== 5. moveProject 守卫（真实源码 B11-GUARD 块）===')
  check('拒绝项目目录外 junction → 当前项目目录', throws(() => runMoveGuard(memProj, jToProj)))
  check('拒绝父目录是 junction、落入当前项目目录的不存在目标',
    throws(() => runMoveGuard(memProj, path.join(jParentToProj, 'fresh', 'deep'))))
  check('拒绝当前项目目录的子目录（既有行为）', throws(() => runMoveGuard(memProj, memProjInner)))
  check('拒绝指向外部的 junction', throws(() => runMoveGuard(memProj, jToOutside)))
  check('放行普通外部已存在目录', !throws(() => runMoveGuard(memProj, outsideReal)))
  check('放行普通外部不存在目录', !throws(() => runMoveGuard(memProj, path.join(outside, 'newproj', 'deep'))))
  // 目标等于当前目录由 moveProject 在守卫之前提前 return moved:0，不在本守卫块职责内

  console.log('\n=== 6. 源码事实（守卫确实接线）===')
  const fnBody = (name, after) => {
    const at = SRC.indexOf(`async function ${name}(`, after)
    return at < 0 ? '' : SRC.slice(at, SRC.indexOf('\n  }\n', at))
  }
  const migrateSrc = fnBody('migrateRoot', 0)
  const moveSrc = fnBody('moveProject', 0)
  check('migrateRoot 调用 assertNoPathLinks(nextRoot)', /assertNoPathLinks\(nextRoot\)/.test(migrateSrc))
  check('migrateRoot 用 realpath 规范化两侧再 isInside',
    /isInside\(resolveRealPath\(root\), resolveRealPath\(nextRoot\)\)/.test(migrateSrc))
  check('migrateRoot 的项目 dir 归属判断也 realpath 规范化',
    /const alreadyInside = isInside\(resolveRealPath\(root\), resolveRealPath\(dir\)\)/.test(migrateSrc))
  check('moveProject 调用 assertNoPathLinks(nextDir)', /assertNoPathLinks\(nextDir\)/.test(moveSrc))
  check('moveProject 用 realpath 规范化两侧再 isInside',
    /isInside\(resolveRealPath\(current\), resolveRealPath\(nextDir\)\)/.test(moveSrc))
  check('isInside 纯函数体保持原样（兼容 selfcheck-pure-utils / meta-mutation-test）',
    extractFn('isInside').includes(
      "return rel === '' || (!/^\\.\\.($|[\\\\/])/.test(rel) && !isAbsolute(rel))",
    ))
} finally {
  // 先只删链接本身，避免 rmSync 递归穿过 junction / symlink 删到目标
  for (const linkPath of links) {
    try { fs.unlinkSync(linkPath) } catch { /* 已不存在 */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：\n' + bad.map((b) => '  - ' + b).join('\n'))
  process.exitCode = 1
}
