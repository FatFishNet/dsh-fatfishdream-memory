/**
 * A02 回归：`moveProject` 重写 `state.projects[key]` 时必须保留原条目全部字段（尤其 `.scope`）。
 *
 * 背景（2026-12-27 代码审计 A02）：
 *   `state.projects` 的键是目录名（key），`scope` 是记忆名；用户在工作区改名后
 *   `scope !== key`，靠 `state.projects[key].scope` 持久化映射。
 *   原 `moveProject` 重建条目时只拷 name/dir/cwd/createdAt/movedAt，丢掉 `.scope` ——
 *   改过名的项目搬家后按 key 解析出目录名 scope，数据留在旧 scope，表现为「记忆全没了」。
 *
 * 本脚本真实调用 `createStore` / `ensureLayout` / `registerProject` / `moveProject` /
 * `resolveProjectKey`，全程只在系统临时目录里读写 state.json 与临时项目文件，
 * 绝不碰真实记忆根或 memory.db；任何断言失败非零退出。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a02-moveproject-scope-'))
// 与 selfcheck-scope-rename-state-sync.mjs 同口径：避免 apply/选址逻辑碰真实 USERPROFILE
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.join(path.resolve(HERE, '..'), 'dsh-fatfishdream-memory')
// 供变异自证使用：可指向一份临时拷贝的 index.js；默认永远测生产文件。
const INDEX_PATH = process.env.A02_INDEX_OVERRIDE
  ? path.resolve(process.env.A02_INDEX_OVERRIDE)
  : path.join(PKG_DIR, 'index.js')
const { createStore } = await import(pathToFileURL(INDEX_PATH).href)

let pass = 0
let fail = 0
const failed = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    failed.push(label)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}
function isIso(s) {
  return typeof s === 'string' && s !== '' && !Number.isNaN(Date.parse(s))
}
async function assertRejects(fn, expectText) {
  try {
    await fn()
    return false
  } catch (error) {
    return String(error?.message ?? error).includes(expectText)
  }
}

const root = path.join(TMP, 'mem-root')
const stateFile = path.join(root, 'state.json')

try {
  fs.mkdirSync(root, { recursive: true })
  check('安全边界：临时根在 os.tmpdir() 下且不是真实记忆根',
    root.startsWith(os.tmpdir()) && root !== 'D:\\dsh-fatfishdream-memory')

  const store = createStore({ root })
  await store.ensureLayout()
  check('准备：ensureLayout 写出临时 state.json', fs.existsSync(stateFile))

  // ── 1. 改名项目（scope ≠ key）：先设非默认 scope，再 moveProject ──
  console.log('=== 1. 改名项目（scope ≠ key）搬家：.scope 映射必须保留 ===\n')
  const projCwd = path.join(TMP, 'OldDir')
  fs.mkdirSync(projCwd, { recursive: true })
  await store.registerProject(projCwd)
  const initialDir = path.join(root, 'OldDir')
  fs.mkdirSync(initialDir, { recursive: true })
  fs.writeFileSync(path.join(initialDir, 'sample.txt'), 'A02-move-payload\n', 'utf8')

  const st0 = await store.readState()
  const oldEntry = st0.projects?.OldDir
  check('准备：registerProject 写入 OldDir 条目', oldEntry !== undefined, JSON.stringify(oldEntry))
  st0.projects.OldDir.scope = 'OldScopeName'
  st0.projects.OldDir.customTag = 'keep-me'
  await store.writeState(st0)

  const before = (await store.readState()).projects.OldDir
  const resolvedBefore = store.resolveProjectKey(projCwd, await store.readState())
  check('准备：resolveProjectKey 初始指向旧 scope（OldScopeName）',
    resolvedBefore?.key === 'OldDir' && resolvedBefore?.scope === 'OldScopeName',
    JSON.stringify(resolvedBefore))

  const nextDir = path.join(TMP, 'moved-OldDir')
  const result = await store.moveProject('OldDir', nextDir)
  const stAfter = await store.readState()
  const entry = stAfter.projects.OldDir

  check('A02 核心：moveProject 后 state.projects.OldDir.scope 仍在',
    entry?.scope === 'OldScopeName', JSON.stringify(entry))
  check('A02 核心：resolveProjectKey 仍返回旧 scope（OldScopeName）',
    store.resolveProjectKey(projCwd, stAfter)?.scope === 'OldScopeName',
    JSON.stringify(store.resolveProjectKey(projCwd, stAfter)))
  check('dir 更新为新路径', entry?.dir === nextDir, JSON.stringify(entry?.dir))
  check('movedAt 更新为新的 ISO 时间',
    isIso(entry?.movedAt) && entry.movedAt !== before.movedAt,
    JSON.stringify({ before: before.movedAt, after: entry?.movedAt }))
  check('name / cwd / createdAt 原样保留',
    entry?.name === before.name && entry?.cwd === before.cwd && entry?.createdAt === before.createdAt,
    JSON.stringify({ before, after: entry }))
  check('原有自定义字段（customTag）保留',
    entry?.customTag === 'keep-me', JSON.stringify(entry))
  const onSystemDrive = /^[A-Za-z]:[\\/]/.test(nextDir) && nextDir[0].toUpperCase() === 'C'
  check('返回值语义未变（key/dir/moved/skippedEntries/warning）',
    result?.key === 'OldDir' && result?.dir === nextDir && result?.moved === 1 &&
      Array.isArray(result?.skippedEntries) &&
      (onSystemDrive ? String(result?.warning ?? '').includes('系统盘') : result?.warning === undefined),
    JSON.stringify(result))
  check('项目目录内容真实复制到新位置',
    fs.existsSync(path.join(nextDir, 'sample.txt')) &&
      fs.readFileSync(path.join(nextDir, 'sample.txt'), 'utf8') === 'A02-move-payload\n')

  // ── 2. 原有无 scope 条目的 moveProject 不回归 ──
  console.log('\n=== 2. 无 scope 条目搬家：行为不回归 ===\n')
  const plainCwd = path.join(TMP, 'PlainDir')
  fs.mkdirSync(plainCwd, { recursive: true })
  await store.registerProject(plainCwd)
  const plainDir = path.join(root, 'PlainDir')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(path.join(plainDir, 'plain.txt'), 'plain-payload\n', 'utf8')

  const plainBefore = (await store.readState()).projects.PlainDir
  check('准备：PlainDir 无 scope 字段',
    plainBefore !== undefined && !Object.hasOwn(plainBefore, 'scope'), JSON.stringify(plainBefore))
  const plainNext = path.join(TMP, 'moved-PlainDir')
  const plainRes = await store.moveProject('PlainDir', plainNext)
  const plainAfter = (await store.readState()).projects.PlainDir
  check('无 scope 条目搬家后仍无 scope 字段',
    plainAfter !== undefined && !Object.hasOwn(plainAfter, 'scope'), JSON.stringify(plainAfter))
  check('无 scope 条目 resolveProjectKey 仍返回 key',
    store.resolveProjectKey(plainCwd, await store.readState())?.scope === 'PlainDir',
    JSON.stringify(store.resolveProjectKey(plainCwd, await store.readState())))
  check('无 scope 条目 dir/movedAt/name/cwd/createdAt 正确',
    plainAfter?.dir === plainNext && isIso(plainAfter?.movedAt) &&
      plainAfter?.name === plainBefore.name && plainAfter?.cwd === plainBefore.cwd &&
      plainAfter?.createdAt === plainBefore.createdAt,
    JSON.stringify({ before: plainBefore, after: plainAfter }))
  check('无 scope 条目返回值与文件复制正常',
    plainRes?.key === 'PlainDir' && plainRes?.dir === plainNext && plainRes?.moved === 1 &&
      fs.readFileSync(path.join(plainNext, 'plain.txt'), 'utf8') === 'plain-payload\n',
    JSON.stringify(plainRes))

  // ── 3. 缺失字段才补默认值 ──
  console.log('\n=== 3. 缺失字段补默认值 ===\n')
  const minimalDir = path.join(root, 'MinimalDir')
  fs.mkdirSync(minimalDir, { recursive: true })
  fs.writeFileSync(path.join(minimalDir, 'min.txt'), 'min\n', 'utf8')
  const stMin = await store.readState()
  stMin.projects.MinimalDir = { dir: minimalDir }
  await store.writeState(stMin)
  const minNext = path.join(TMP, 'moved-MinimalDir')
  await store.moveProject('MinimalDir', minNext)
  const minAfter = (await store.readState()).projects.MinimalDir
  check('缺失 name / createdAt 补齐，cwd 保持 undefined、不引入 scope',
    minAfter?.name === 'MinimalDir' && isIso(minAfter?.createdAt) &&
      minAfter?.cwd === undefined && !Object.hasOwn(minAfter, 'scope') &&
      minAfter?.dir === minNext && isIso(minAfter?.movedAt),
    JSON.stringify(minAfter))

  // ── 4. 路径/参数校验未受影响 ──
  console.log('\n=== 4. 路径与参数校验未回归 ===\n')
  check('相对路径仍被拒绝', await assertRejects(() => store.moveProject('OldDir', 'relative/dir'), '需要绝对路径'))
  check('非法 slug 仍被拒绝', await assertRejects(() => store.moveProject('../evil', path.join(TMP, 'evil')), '项目标识非法'))
  check('目标在当前项目目录内部仍被拒绝',
    await assertRejects(() => store.moveProject('OldDir', path.join(nextDir, 'sub')), '新位置不能是当前项目文件夹的子目录'))
  check('未触碰真实记忆库（临时根内没有 memory.db）', !fs.existsSync(path.join(root, 'memory.db')))
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

console.log(`\n=== 汇总：PASS=${pass} FAIL=${fail} ===`)
if (fail > 0) {
  console.log('失败项：\n' + failed.map((s) => ' - ' + s).join('\n'))
  process.exitCode = 1
}
