/**
 * B08 回归：初始记忆根目录配置只接受 auto / 绝对路径 / 精确 `~`、`~/...`、`~\...`。
 *
 * ## 为什么需要它
 *
 * `resolveRoot`（index.js）此前对显式 root 的校验有两条绕过「记忆不能在工作区」
 * 安全边界（硬约束 14）的路径：
 *   ① Windows 上 `dsh-memory` 这类相对路径直接 `expandRoot → resolve()` 落进 cwd；
 *   ② POSIX 上 `~foo` 因 `startsWith('~')` 放行，但 `expandRoot` 只展开 `~` 与
 *      `~/`/`~\`，于是 `resolve('~foo')` 同样落进 cwd。
 *
 * ## 怎么测
 *
 * 与 `selfcheck-posix-paths.mjs` 同手法：从真实 `index.js` 按大括号配对抽出
 * `resolveRoot` 及其依赖函数，在两个**模拟平台**沙箱里求值（POSIX 用 `path.posix`，
 * Windows 用 `path.win32`），注入假 `homedir`、假 cwd、假指针/盘符探测。
 * 全程不碰真实记忆根、不写 `memory.db`、不改 `process.cwd()`。
 *
 * 判据：每条都必须能变红 —— 若去掉 B08 守卫，Windows `dsh-memory` 与
 * POSIX `~foo` 会被 `resolve()` 拼进假 cwd，对应断言立刻失败。
 */
import fs from 'node:fs'
import path from 'node:path'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INDEX = process.env.B08_INDEX
  ? path.resolve(process.env.B08_INDEX)
  : path.join(REPO, 'dsh-fatfishdream-memory/index.js')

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

const SRC = fs.readFileSync(INDEX, 'utf8')

/** 按大括号配对从源码抽出函数定义文本（函数体内有嵌套花括号）。 */
function extractFunction(name) {
  const re = new RegExp(`function\\s+${name}\\s*\\([^)]*\\)\\s*\\{`)
  const m = SRC.match(re)
  if (!m) throw new Error(`无法从 index.js 抽出函数 ${name}`)
  const start = m.index + m[0].length - 1
  let depth = 0
  for (let i = start; i < SRC.length; i++) {
    const ch = SRC[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return SRC.slice(m.index, i + 1)
    }
  }
  throw new Error(`函数 ${name} 的大括号未闭合`)
}

const FN_NAMES = [
  'systemDriveLetter', 'isSystemDriveTarget', 'posixFallbackRoot',
  'expandRoot', 'listCandidateDrives', 'systemFallbackRoot', 'resolveRoot',
]
const BODIES = Object.fromEntries(FN_NAMES.map((n) => [n, extractFunction(n)]))

/**
 * 构造一个模拟平台的 resolveRoot 环境。
 * @param {'posix'|'win32'} kind
 * @param {{pointerRoot?: string, existingPaths?: string[]}} opts
 */
function buildEnv(kind, opts = {}) {
  const isPosix = kind === 'posix'
  const P = isPosix ? posix : path.win32
  const FAKE_CWD = isPosix ? '/workspace/project' : 'D:\\workspace\\project'
  const fakeHome = isPosix ? '/Users/sampleuser' : 'C:\\Users\\sampleuser'
  const fakeDshHome = isPosix ? '/Users/sampleuser/.dsh' : 'C:\\Users\\sampleuser\\.dsh'
  const fakeDocs = isPosix ? '/Users/sampleuser/Documents' : 'C:\\Users\\sampleuser\\Documents'
  const existingPaths = new Set(opts.existingPaths ?? [])

  // 关键：用假 cwd 包一层 resolve —— 任何相对路径一旦漏过守卫，结果必然含 FAKE_CWD，
  // 断言就能精确抓到「被解析进工作区」，而不依赖测试进程真实的 cwd。
  const fakeResolve = (...args) => P.resolve(FAKE_CWD, ...args)

  const written = []
  const logs = []
  const sandbox = {
    MEMORY_DIR_NAME: 'dsh-fatfishdream-memory',
    PREFERRED_DRIVE: 'D',
    IS_WINDOWS: !isPosix,
    DEFAULT_CONFIG: { root: '' },
    isAbsolute: P.isAbsolute,
    process: {
      platform: isPosix ? 'darwin' : 'win32',
      env: isPosix ? { DSH_HOME: fakeDshHome } : { SystemDrive: 'C:' },
    },
    join: P.join,
    resolve: fakeResolve,
    homedir: () => fakeHome,
    statSync: (p) => {
      if (!isPosix && /^[A-Z]:\\$/.test(p)) return { isDirectory: () => true }
      if (existingPaths.has(p)) return { isDirectory: () => true }
      throw new Error('ENOENT')
    },
    statfsSync: () => ({ bavail: 1000, bsize: 4096 }),
    writePointer: (p) => written.push(p),
    readPointer: () => (opts.pointerRoot ? { root: opts.pointerRoot, savedAt: '2026-12-27' } : undefined),
    syncPathExists: (p) => existingPaths.has(p),
  }

  const code = `${FN_NAMES.map((n) => BODIES[n]).join('\n')}\nreturn { ${FN_NAMES.join(', ')} }`
  // eslint-disable-next-line no-new-func
  const factory = new Function(...Object.keys(sandbox), code)
  const env = Object.assign(factory(...Object.values(sandbox)), { FAKE_CWD, fakeHome, fakeDshHome, fakeDocs, written, logs })
  env.run = (raw) => env.resolveRoot(raw, (m) => logs.push(m))
  env.isOutsideWorkspace = (root) =>
    typeof root === 'string' && P.isAbsolute(root) && !root.startsWith(FAKE_CWD + P.sep) && root !== FAKE_CWD
  return env
}

function expectRejected(env, raw, label) {
  const before = env.written.length
  const r = env.run(raw)
  const warned = env.logs.some((l) => l.includes('已忽略它并改用自动选址'))
  check(`${label}：拒绝 ${JSON.stringify(raw)}，不走 configured`, r.reason !== 'configured', `实际 reason=${r.reason} root=${r.root}`)
  check(`${label}：拒绝 ${JSON.stringify(raw)} 时有明确告警`, warned, `日志=${JSON.stringify(env.logs)}`)
  check(`${label}：拒绝 ${JSON.stringify(raw)} 时 rootIgnoredReason 非空且说明原因`,
    typeof r.rootIgnoredReason === 'string' && r.rootIgnoredReason.length > 0 &&
      (r.rootIgnoredReason.includes('已忽略') || r.rootIgnoredReason.includes('自动选址')),
    `实际 rootIgnoredReason=${JSON.stringify(r.rootIgnoredReason)}`)
  check(`${label}：拒绝 ${JSON.stringify(raw)} 后不把 cwd 写进指针`,
    env.written.length === before || env.written.slice(before).every((p) => env.isOutsideWorkspace(p)),
    `新写指针=${JSON.stringify(env.written.slice(before))}`)
  check(`${label}：拒绝 ${JSON.stringify(raw)} 后的根在工作区外`, env.isOutsideWorkspace(r.root), `实际 root=${r.root}`)
}

function expectConfigured(env, raw, expectedRoot, label) {
  const r = env.run(raw)
  check(`${label}：放行 ${JSON.stringify(raw)} → configured`, r.reason === 'configured', `实际 reason=${r.reason} root=${r.root}`)
  check(`${label}：${JSON.stringify(raw)} 解析结果正确`, r.root === expectedRoot, `期望 ${expectedRoot} 实际 ${r.root}`)
  check(`${label}：${JSON.stringify(raw)} 在工作区外`, env.isOutsideWorkspace(r.root), `实际 root=${r.root}`)
  check(`${label}：合法显式 root 的 rootIgnoredReason 为 null`,
    r.rootIgnoredReason === null, `实际 rootIgnoredReason=${JSON.stringify(r.rootIgnoredReason)}`)
}

console.log('=== 1. Windows：相对路径与 ~foo 必须拒绝 ===\n')
{
  const env = buildEnv('win32')
  for (const v of ['dsh-memory', '.\\dsh-memory', '..\\mem', '~foo', '~sampleuser/x', 'D:mem', 'mem/sub']) {
    expectRejected(env, v, 'Windows')
  }
  // 拒绝时不能出现任何指向假 cwd 的指针写入
  check('Windows：全程没有把相对路径解析进模拟工作区',
    !env.written.some((p) => !env.isOutsideWorkspace(p)), `写过的指针=${JSON.stringify(env.written)}`)
}

console.log('\n=== 2. POSIX：~foo 与相对路径必须拒绝 ===\n')
{
  const env = buildEnv('posix')
  for (const v of ['~foo', '~sampleuser/x', 'dsh-memory', '../mem', 'D:\\dsh-fatfishdream-memory', 'D:', '\\\\server\\share\\mem']) {
    expectRejected(env, v, 'POSIX')
  }
  check('POSIX：全程没有把非法值解析进模拟工作区',
    !env.written.some((p) => !env.isOutsideWorkspace(p)), `写过的指针=${JSON.stringify(env.written)}`)
}

console.log('\n=== 3. 合法绝对路径、auto 与精确 ~ 形态仍正常 ===\n')
{
  const win = buildEnv('win32')
  expectConfigured(win, 'D:\\dsh-fatfishdream-memory', 'D:\\dsh-fatfishdream-memory', 'Windows')
  expectConfigured(win, 'C:\\Users\\sampleuser\\mem', 'C:\\Users\\sampleuser\\mem', 'Windows')
  expectConfigured(win, '\\\\server\\share\\mem', '\\\\server\\share\\mem', 'Windows')
  expectConfigured(win, '~', 'C:\\Users\\sampleuser', 'Windows')
  expectConfigured(win, '~/x', 'C:\\Users\\sampleuser\\x', 'Windows')
  expectConfigured(win, '~\\x', 'C:\\Users\\sampleuser\\x', 'Windows')
  for (const v of ['auto', 'AUTO', '']) {
    const r = win.run(v)
    check(`Windows：${JSON.stringify(v)} 仍走自动选址（D 盘探测）`, r.reason === 'first-install-on-D', `实际 reason=${r.reason}`)
    check(`Windows：${JSON.stringify(v)} 落点 D:\\dsh-fatfishdream-memory`, r.root === 'D:\\dsh-fatfishdream-memory', `实际 root=${r.root}`)
    check(`Windows：${JSON.stringify(v)} 自动选址的 rootIgnoredReason 为 null`, r.rootIgnoredReason === null,
      `实际 rootIgnoredReason=${JSON.stringify(r.rootIgnoredReason)}`)
  }

  const pos = buildEnv('posix')
  expectConfigured(pos, '/Users/sampleuser/mem', '/Users/sampleuser/mem', 'POSIX')
  expectConfigured(pos, '~', '/Users/sampleuser', 'POSIX')
  expectConfigured(pos, '~/x', '/Users/sampleuser/x', 'POSIX')
  expectConfigured(pos, '~\\x', '/Users/sampleuser/x', 'POSIX')
  for (const v of ['auto', 'AUTO', '']) {
    const r = pos.run(v)
    check(`POSIX：${JSON.stringify(v)} 仍走自动选址`, r.reason === 'first-install-system-fallback', `实际 reason=${r.reason}`)
    check(`POSIX：${JSON.stringify(v)} 落 ~/.dsh`, r.root === '/Users/sampleuser/.dsh/dsh-fatfishdream-memory', `实际 root=${r.root}`)
    check(`POSIX：${JSON.stringify(v)} 自动选址的 rootIgnoredReason 为 null`, r.rootIgnoredReason === null,
      `实际 rootIgnoredReason=${JSON.stringify(r.rootIgnoredReason)}`)
  }
}

console.log('\n=== 4. 回退 / 自动根行为不回归（临时模拟指针与盘符，不碰真实记忆根）===\n')
{
  const pointerRoot = '/tmp/b08-fake-pointer/dsh-fatfishdream-memory'
  const pos = buildEnv('posix', {
    pointerRoot,
    existingPaths: [path.posix.join(pointerRoot, 'state.json')],
  })
  expectRejected(pos, '~foo', 'POSIX-有指针')
  const r = pos.run('auto')
  check('POSIX：指针有效时 auto 仍走 pointer', r.reason === 'pointer' && r.root === pointerRoot, `实际 reason=${r.reason} root=${r.root}`)
  check('POSIX：指针有效时 rootIgnoredReason 为 null', r.rootIgnoredReason === null)

  const winPointer = 'E:\\b08-fake-pointer\\dsh-fatfishdream-memory'
  const winWithPointer = buildEnv('win32', {
    pointerRoot: winPointer,
    existingPaths: [path.win32.join(winPointer, 'memory.db')],
  })
  expectRejected(winWithPointer, 'dsh-memory', 'Windows-有指针')
  const rw = winWithPointer.run('auto')
  check('Windows：指针有效时 auto 仍走 pointer', rw.reason === 'pointer' && rw.root === winPointer, `实际 reason=${rw.reason} root=${rw.root}`)
  check('Windows：指针有效时 rootIgnoredReason 为 null', rw.rootIgnoredReason === null)

  const winDrive = buildEnv('win32', {
    existingPaths: ['D:\\dsh-fatfishdream-memory\\state.json'],
  })
  expectRejected(winDrive, 'dsh-memory', 'Windows-盘符探测')
  const rd = winDrive.run('auto')
  check('Windows：拒绝相对路径后仍能从盘符探测到老安装', rd.reason === 'discovered-on-D' && rd.root === 'D:\\dsh-fatfishdream-memory', `实际 reason=${rd.reason} root=${rd.root}`)
  check('Windows：拒绝相对路径后自动选址的 rootIgnoredReason 为 null（理由只在非法配置分支）', rd.rootIgnoredReason === null)
  check('Windows：listCandidateDrives 仍含 D 盘', winDrive.listCandidateDrives().some((d) => d.letter === 'D'))
  check('POSIX：listCandidateDrives 仍返回空数组', buildEnv('posix').listCandidateDrives().length === 0)
  check('POSIX：systemFallbackRoot 仍落 ~/.dsh', buildEnv('posix').systemFallbackRoot() === '/Users/sampleuser/.dsh/dsh-fatfishdream-memory')
  check('Windows：systemFallbackRoot 仍落 Documents（或 home 兜底）',
    /\\(Documents|dsh-fatfishdream-memory)$/.test(buildEnv('win32').systemFallbackRoot()))
}

console.log('\n=== 5. 源码事实：判据仍由真实 index.js 提供 ===\n')
check('index.js 从 node:path 导入 isAbsolute', /import \{[^}]*\bisAbsolute\b[^}]*\} from 'node:path'/.test(SRC))
check('resolveRoot 保留 isPosixAcceptable 正向判据', /const isPosixAcceptable =/.test(SRC))
check('resolveRoot 保留 rejectOnPosix 分支', /const rejectOnPosix =/.test(SRC))
check('resolveRoot 含精确 ~ 白名单', /const isExactTilde = explicit === '~' \|\| explicit\.startsWith\('~\/'\) \|\| explicit\.startsWith\('~\\\\'\)/.test(SRC))

console.log('\n=== 6. R16：rootIgnoredReason 从 resolveRoot 透传到 /state ===\n')
check('resolveRoot 在忽略非法显式 root 时记录 rootIgnoredReason',
  (BODIES.resolveRoot.match(/rootIgnoredReason/g) ?? []).length >= 3,
  `出现次数=${(BODIES.resolveRoot.match(/rootIgnoredReason/g) ?? []).length}`)
check('apply 把 resolvedRoot.rootIgnoredReason 写入 config', /config\.rootIgnoredReason = resolvedRoot\.rootIgnoredReason/.test(SRC))
check('createStore 暴露 rootIgnoredReason getter', /get rootIgnoredReason\(\) \{\s*\n\s*return rootIgnoredReason/.test(SRC))
check('/state 响应包含 rootIgnoredReason: store.rootIgnoredReason',
  /rootIgnoredReason: store\.rootIgnoredReason/.test(SRC))

console.log(`\n结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
