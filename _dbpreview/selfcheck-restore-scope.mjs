/**
 * 回归：从备份恢复单个工作区（`tool-restore-scope.mjs`，2026-12-12 新增）
 *
 * ## 守的缺口
 *
 * 数据安全审计指出：删除功能有备份，但**全仓没有一处写「怎么把某个 scope 捞回来」**，
 * 也没有任何脚本执行过恢复逻辑。于是「备份文件生成了」这件事看起来像退路，
 * 实际上退路从未被验证过 —— 按本项目判据（「一项能力的证据如果只来自一次手工实测，
 * 它就是零覆盖」），这属于**零覆盖**。
 *
 * 本脚本把「删 → 恢复 → FTS 同步 → 幂等」固化成回归，改坏恢复逻辑会立刻红。
 *
 * ## 为什么走 CLI 子进程而不是 import
 *
 * `tool-restore-scope.mjs` 是**命令行工具**（末尾有 `process.exit`），
 * import 它会直接终止测试进程。所以这里跑真实子进程 + 真实参数，
 * 与用户手敲的命令**完全同一条路径**（也顺带覆盖了参数解析与退出码）。
 *
 * ## 断言清单
 *
 * 样本库**本脚本现造**（`createDbStore` 在临时目录建 schema v6，见下方常量处注释），
 * 不再依赖本机那份真实备份 —— 换机器 / CI 也能跑。
 *
 *   A. 删除后该 scope 归零（基线可信）
 *   B. dry-run 报「将插入 N」且**不写库**
 *   C. `--apply` 后行数 = N，且 FTS 里也有 N 条（不是只写主表）
 *   D. 三表无孤立索引（rules/logs/archive）
 *   E. 幂等：再跑一次全部跳过，行数不变
 *   F. 恢复的行 `id` 是新分配的（不复制备份里的 id，否则会撞）
 *   G. 错误路径：缺参数 / 不存在的 scope / 目标库与备份同一文件 → 非 0 退出
 *
 * ⚠️ 「改坏必红」由 `faultinject-restore-scope.mjs` 验证。
 */
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'
import { runCaptured } from './lib-spawn-capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const TOOL = path.join(HERE, 'tool-restore-scope.mjs')

/**
 * 备份样本：**本脚本自己现造**（2026-12-14 起），不再依赖本机那份真实备份。
 *
 * 旧写法写死了本机记忆根下 `_scope-delete-backups/` 里某一份**真实备份的文件名**，
 * 两处硬伤：① 路径里带着**真实记忆根 + 真实备份名**；② 换机器 / CI 上那个目录可能是空的，
 * 脚本直接红。现在走生产写入路径 `createDbStore`（打开即升到 schema v6）在临时目录现造。
 *
 * 样本构成照原样本：`desktop` **4 条 logs**（原备份里 desktop 就是 4 行 logs），
 * 外加另一个 scope 若干行 —— 后者**不能省**：断言 F 要求「恢复出来的 id 与备份里的
 * 不同」，库里得有比 desktop 更高的 id，才能把「复制 id」和「新分配 id」区分开。
 *
 * 造不出来或造出来不合要求就**明确判失败**，不要静默跳过 ——
 * 跳过等于 0 断言 0 失败，那是假绿。
 */
const SCOPE = 'desktop'
/** 样本里 desktop 应有的 logs 行数（原备份实测就是 4）。 */
const FIXTURE_LOGS = 4

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-restore-check-'))
const fixture = path.join(tmp, 'fixture.db')
const backupCopy = path.join(tmp, 'backup.db')
const targetCopy = path.join(tmp, 'target.db')

/** 用生产写入路径现造样本库（自动建 v6 schema、同步 FTS）。 */
function buildFixture(dbPath) {
  const store = createDbStore(dbPath, {}, () => {})
  try {
    for (let i = 1; i <= FIXTURE_LOGS; i++) {
      store.appendLog(SCOPE, `样本流水 ${i}：用来验证恢复`, { topic: '开发日志' })
    }
    // 别的 scope：制造更高的 id（断言 F 需要），也是真实快照的常态
    for (let i = 1; i <= 6; i++) store.appendLog('otherscope', `别的项目流水 ${i}`, { topic: '开发日志' })
    store.appendProjectNote('otherscope', '别的项目规则', 'pref')
    store.appendArchive({ scope: 'otherscope', role: 'user', text: '别的项目原文', sessionId: 's1', turn: 1, step: 1 })
  } finally {
    try { store.close() } catch { /* 关不掉不影响样本本身 */ }
  }
}

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}

// 造样本 → 校验它符合「schema v6 + desktop 恰好 FIXTURE_LOGS 条 logs」→ 再复制两份
let fixtureVersion = 0
try {
  buildFixture(fixture)
  {
    const d = new DatabaseSync(fixture, { readOnly: true })
    try {
      fixtureVersion = Number(d.prepare('PRAGMA user_version').get().user_version ?? 0)
      const n = Number(d.prepare('SELECT COUNT(*) c FROM logs WHERE scope=?').get(SCOPE)?.c ?? 0)
      if (n !== FIXTURE_LOGS) throw new Error(`样本的 ${SCOPE} logs 应为 ${FIXTURE_LOGS} 行，实际 ${n}`)
    } finally {
      d.close()
    }
  }
  if (fixtureVersion < 6) throw new Error(`样本 schema 版本应为 v6，实际 v${fixtureVersion}`)
} catch (error) {
  console.log(`❌ 样本库造不出来，后续断言无法建立 —— 本脚本视为失败`)
  console.log(`   原因：${String(error?.message ?? error)}`)
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  process.exit(1)
}

const count = (dbPath, table, scope) => {
  const d = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return Number(d.prepare(`SELECT COUNT(*) c FROM ${table} WHERE scope=?`).get(scope)?.c ?? 0)
  } finally {
    d.close()
  }
}
const orphans = (dbPath, table) => {
  const d = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return Number(
      d.prepare(`SELECT COUNT(*) c FROM ${table}_fts WHERE rowid NOT IN (SELECT id FROM ${table})`).get().c,
    )
  } finally {
    d.close()
  }
}
const ftsHits = (dbPath, table, scope, needle) => {
  const d = new DatabaseSync(dbPath, { readOnly: true })
  try {
    // contentless FTS 没有原值列 → 只能用 rowid 与主表主键对齐来统计
    return Number(
      d.prepare(
        `SELECT COUNT(*) c FROM ${table}_fts WHERE rowid IN (SELECT id FROM ${table} WHERE scope=? AND text LIKE ?)`,
      ).get(scope, `%${needle}%`).c,
    )
  } finally {
    d.close()
  }
}

const runTool = (args) => runCaptured([TOOL, ...args], { cwd: REPO, timeout: 180000 })
const outOf = (r) => `${r.stdout ?? ''}\n${r.stderr ?? ''}`

try {
  // 准备：刚造好的样本复制两份（一份当恢复源，一份当目标库）
  fs.copyFileSync(fixture, backupCopy)
  fs.copyFileSync(fixture, targetCopy)

  // ---- A. 先把目标库里的 desktop 删掉（走生产 deleteScope，与真实场景一致）----
  {
    const store = createDbStore(targetCopy, {}, () => {})
    const before = store.snapshotScope(SCOPE).total.all
    try {
      const r = await store.deleteScope(SCOPE, { backupDir: path.join(tmp, 'del-backups') })
      check('A. 基线：删除前有数据', before > 0, String(before))
      check('A. 基线：删除成功', r.total > 0, JSON.stringify(r.deleted))
    } finally {
      try { store.close() } catch {}
    }
    check('A. 基线：删除后该 scope 归零', store.snapshotScope === undefined || count(targetCopy, 'logs', SCOPE) === 0, String(count(targetCopy, 'logs', SCOPE)))
  }

  const expectLogs = count(backupCopy, 'logs', SCOPE)
  check('A. 备份里确实有该 scope 的行', expectLogs > 0, String(expectLogs))

  // ---- B. dry-run：只报数，不写库 ----
  {
    const r = runTool(['--backup', backupCopy, '--scope', SCOPE, '--db', targetCopy])
    const out = outOf(r)
    check('B. dry-run 退出码 0', r.status === 0, `exit=${r.status} ${out.slice(-200)}`)
    check(
      'B. dry-run 报出「将插入 N」',
      new RegExp(`logs\\s+${expectLogs}\\s+0\\s+${expectLogs}\\s+0`).test(out),
      out.split('\n').filter((l) => l.includes('logs')).join(' | '),
    )
    check('B. dry-run 没写库', count(targetCopy, 'logs', SCOPE) === 0, String(count(targetCopy, 'logs', SCOPE)))
  }

  // ---- C/D. apply：写入 + FTS 同步 ----
  {
    const r = runTool(['--backup', backupCopy, '--scope', SCOPE, '--db', targetCopy, '--apply'])
    const out = outOf(r)
    check('C. apply 退出码 0', r.status === 0, `exit=${r.status} ${out.slice(-300)}`)
    check('C. 恢复后行数正确', count(targetCopy, 'logs', SCOPE) === expectLogs, `${count(targetCopy, 'logs', SCOPE)} vs ${expectLogs}`)
    // 恢复的内容必须真的进了 FTS（只写主表 = 搜不到，是本项目反复踩过的坑）
    const hits = ftsHits(targetCopy, 'logs', SCOPE, '')
    check('C. 恢复的行已进 FTS（不是只写主表）', hits === expectLogs, `${hits} vs ${expectLogs}`)
    check(
      'D. 三表无孤立索引',
      orphans(targetCopy, 'rules') === 0 && orphans(targetCopy, 'logs') === 0 && orphans(targetCopy, 'archive') === 0,
      `rules=${orphans(targetCopy, 'rules')} logs=${orphans(targetCopy, 'logs')} archive=${orphans(targetCopy, 'archive')}`,
    )
  }

  // ---- F. id 必须是新分配的 ----
  {
    const idsOf = (dbPath) => {
      const d = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return d.prepare(`SELECT id FROM logs WHERE scope=? ORDER BY id`).all(SCOPE).map((x) => x.id)
      } finally {
        d.close()
      }
    }
    const backupIds = idsOf(backupCopy)
    const targetIds = idsOf(targetCopy)
    check(
      'F. 恢复后的 id 与备份里的不同（不复制 id，避免撞主键）',
      targetIds.length === expectLogs && JSON.stringify(targetIds) !== JSON.stringify(backupIds),
      `backup=${backupIds.join(',')} target=${targetIds.join(',')}`,
    )
  }

  // ---- E. 幂等：再跑一次全部跳过 ----
  {
    const r = runTool(['--backup', backupCopy, '--scope', SCOPE, '--db', targetCopy, '--apply'])
    const out = outOf(r)
    check('E. 幂等：第二次 apply 退出码 0', r.status === 0, `exit=${r.status}`)
    check('E. 幂等：行数没有翻倍', count(targetCopy, 'logs', SCOPE) === expectLogs, String(count(targetCopy, 'logs', SCOPE)))
    check('E. 幂等：输出说明「没有写入任何东西」', /幂等|没有写入任何东西|跳过/.test(out), out.slice(-200))
  }

  // ---- G. 错误路径：三种都必须非 0 退出 ----
  {
    const missing = runTool(['--backup', backupCopy])
    check('G. 缺 --scope → 非 0 退出', missing.status !== 0 && /scope/.test(outOf(missing)), `exit=${missing.status}`)

    const noScope = runTool(['--backup', backupCopy, '--scope', 'NoSuchScopeXYZ', '--db', targetCopy])
    check('G. 不存在的 scope → 非 0 退出', noScope.status !== 0, `exit=${noScope.status}`)

    const sameFile = runTool(['--backup', targetCopy, '--scope', SCOPE, '--db', targetCopy])
    check(
      'G. 目标库与备份同一文件 → 拒绝执行（保护唯一退路）',
      sameFile.status !== 0 && /同一个文件/.test(outOf(sameFile)),
      `exit=${sameFile.status} ${outOf(sameFile).slice(-160)}`,
    )
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
