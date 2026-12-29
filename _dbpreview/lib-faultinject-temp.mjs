/**
 * 故障注入临时副本沙箱 —— 供 `faultinject-*.mjs` 共用（2026-12-29）。
 *
 * ## 为什么要有这个模块
 *
 * 旧的 faultinject 脚本直接在仓库里 `writeFileSync` 改生产源码/文档，
 * 再在 `finally` 写回原内容。子进程被 kill / Ctrl+C / 超时 / 宿主崩溃时
 * `finally` 不会执行，仓库就会留下**被改坏的源码**（见 2026-12-29 代码审计复查 §3.3
 * 记录的 06:52:24 `index.js` `56D77AF4…` 变异残留事故）。
 *
 * 本模块统一改成「**复制最小仓库到 `os.tmpdir()` → 只改副本 → 在副本里跑被测脚本 → 清理**」，
 * 从根上消除原地变异风险：**无论怎么中断，仓库文件一个字节都不会动**。
 *
 * ## 为什么复制整个目录树（而不是只复制被改的那个文件）
 *
 * 被测的 `selfcheck-*` / `verify-*` 脚本多数用 `path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')`
 * 定位仓库根，再读 `<REPO>/dsh-fatfishdream-memory/index.js`、`<REPO>/docs/项目地图.md` 等。
 * 把「`_dbpreview/` + `dsh-fatfishdream-memory/` + `docs/` + 根文件 + `types/`」
 * 按同样结构复制进临时目录，并从临时目录运行副本里的被测脚本，
 * 它们解析出的 `REPO` 就是临时目录 —— **不需要改任何被测脚本**，也无需环境变量。
 *
 * 刻意**不复制** `back/`、`_archive/`、`fatfishpic/`、`.dsh-fatfishdream-memory/`、
 * `docs-dsh-api/`（体积大且含真实数据/备份，与故障注入无关）。
 *
 * ## 用法
 *
 * ```js
 * import { createSandbox, watchRepo } from './lib-faultinject-temp.mjs'
 * const watch = watchRepo()
 * const box = createSandbox('archive-collision')
 * try {
 *   box.write('dsh-fatfishdream-memory/index.js', mutated)
 *   const r = box.run('_dbpreview/selfcheck-archive-collision.mjs', 120000)
 *   ...
 * } finally {
 *   box.cleanup()
 *   // watch.check() 返回 { ok, diffs }，可断言真实仓库未被改动
 * }
 * ```
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

export const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO = path.resolve(HERE, '..')

const COPY_DIRS = ['_dbpreview', 'dsh-fatfishdream-memory', 'docs', 'types']

/** 关注的生产/文档/工具文件（用于运行前后哈希守卫） */
export const WATCHED_FILES = [
  'dsh-fatfishdream-memory/index.js',
  'dsh-fatfishdream-memory/client.js',
  'dsh-fatfishdream-memory/db-store.mjs',
  'dsh-fatfishdream-memory/db-schema.mjs',
  'dsh-fatfishdream-memory/dir-perms.mjs',
  'dsh-fatfishdream-memory/scope-delete.mjs',
  'docs/项目地图.md',
  '_dbpreview/tool-restore-scope.mjs',
  '_dbpreview/verify-functions.mjs',
  '_dbpreview/verify-mutation-no-drive-path.mjs',
  '_dbpreview/meta-mutation-test.mjs',
]

export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const shaFile = (p) => sha(fs.readFileSync(p, 'utf8'))

/**
 * 记录真实仓库关键文件哈希；用于脚本收尾断言「真实仓库零改动」。
 * @param {string[]} [files] 相对仓库根的路径，默认 WATCHED_FILES
 */
export function watchRepo(files = WATCHED_FILES) {
  const before = new Map()
  for (const rel of files) {
    const p = path.join(REPO, rel)
    if (fs.existsSync(p)) before.set(rel, shaFile(p))
  }
  return {
    before,
    check() {
      const diffs = []
      for (const [rel, hash] of before) {
        const p = path.join(REPO, rel)
        const now = fs.existsSync(p) ? shaFile(p) : '(缺失)'
        if (now !== hash) diffs.push(`${rel}: ${hash.slice(0, 12)} → ${now.slice(0, 12)}`)
      }
      return { ok: diffs.length === 0, diffs, count: before.size }
    },
  }
}

/**
 * 建一份最小仓库副本到系统临时目录。
 * @param {string} tag 前缀标识（便于残留排查，`dsh-fi-<tag>-`）
 */
export function createSandbox(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-fi-${tag}-`))
  for (const dir of COPY_DIRS) {
    const src = path.join(REPO, dir)
    if (fs.existsSync(src)) fs.cpSync(src, path.join(root, dir), { recursive: true })
  }
  // 根文件（AGENTS.md / README.md 等被个别脚本按清单读取；只读复制，不改）
  for (const ent of fs.readdirSync(REPO, { withFileTypes: true })) {
    if (ent.isFile()) fs.copyFileSync(path.join(REPO, ent.name), path.join(root, ent.name))
  }

  const abs = (rel) => path.join(root, rel)
  return {
    root,
    abs,
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    write: (rel, text) => fs.writeFileSync(abs(rel), text, 'utf8'),
    sha: (rel) => shaFile(abs(rel)),
    exists: (rel) => fs.existsSync(abs(rel)),
    /** 跑副本里的脚本，cwd 与 REPO 都指向副本 */
    run: (relScript, timeout = 180000, extraEnv = {}) =>
      runCaptured([abs(relScript)], {
        cwd: root,
        timeout,
        env: { ...process.env, ...extraEnv },
      }),
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      } catch {
        /* 句柄占用时留给系统清理，真实仓库不受影响 */
      }
    },
  }
}

/** 检查系统临时目录里是否残留本类沙箱（收尾断言用） */
export function leftoverSandboxes(tag) {
  return fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(`dsh-fi-${tag}-`))
}
