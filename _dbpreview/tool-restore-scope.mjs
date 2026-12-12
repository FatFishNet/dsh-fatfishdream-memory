/**
 * 从备份**恢复单个工作区（scope）**（2026-12-12 新增）。
 *
 * ## 为什么需要它
 *
 * `db-store.mjs` 的 `deleteScope()` 会给每个被删的 scope 留一份完整库快照
 * （`<记忆根>/_scope-delete-backups/<时间戳>-<scope>-<hex>.db`，`VACUUM INTO` 产物）。
 * 但在本脚本出现之前，**全仓没有任何恢复流程** —— 备份只有「留」，没有「取」。
 * 而 `STORAGE.md` 当时的恢复建议是「关 DSH → 用备份整库覆盖 memory.db」。
 * 那条建议对「只想恢复一个工作区」是**灾难**：备份是删之前那一刻的**整库快照**，
 * 覆盖回去会把备份之后**所有 scope** 的新数据一起退回。
 *
 * 所以这里做的不是「还原备份」，而是**把备份里某一个 scope 的行搬回目标库**。
 *
 * ## 为什么不能「裸 SQL 灌主表」
 *
 * 硬约束 5：不许直写 `memory.db`。这不是格式洁癖 —— 五张业务表各挂一个
 * **contentless FTS5** 虚表（`content=''`），主表与索引是两份独立数据。
 * 只 INSERT 主表不写索引，结果是：按 id 查得到、**永远搜不到**；
 * 反过来若手工往索引里塞，又会留下「搜得到但主表没有」的鬼行。
 * 两种都是**静默**的（删索引项失败还可能抛 `database disk image is malformed`,
 * 把人引向「库坏了」的死路）。
 *
 * 所以本脚本只走生产模块的写入/索引路径：`syncFts(db, table, newId, row)`。
 *
 * ## 为什么 id 要重新自增
 *
 * 备份里的 id 是**删之前**那一批 id。目标是「现在的库」，那批 id 早被别的 scope
 * 的新数据占用了（`INTEGER PRIMARY KEY` 是自增的，删行不重置计数器）。
 * 原样复制 id 有两种后果：撞主键直接失败，或（若 id 空出来）把别的行挤掉。
 * 所以 `id` 一律交给目标库分配，其余业务列（ts / scope / topic / summary /
 * keywords / kind / status / writer / review …）**原样保留**。
 * 代价是恢复出来的行 id 与当初不同 —— 本仓库靠 `scope + ts` 关联，
 * 功能上无影响，但**以前日志里记过的 id 会指向别的行**，这点写进 RESTORE.md。
 *
 * ## 幂等
 *
 * 判据是「同 scope + 同 text + 同 ts 已存在就跳过」。重复跑不会翻倍 ——
 * 恢复到一半失败、再跑一次是正常使用路径，不能一跑就出双份。
 *
 * ## 失败语义
 *
 * 整段写入包在**一个事务**里（`BEGIN IMMEDIATE`），任何一步抛错都 ROLLBACK，
 * 目标库回到恢复前的样子。自检（重数行数）也在**提交前**做，
 * 数不对就回滚 —— 不留「写了一半」的状态。
 *
 * ## 用法
 *
 * ```
 * node _dbpreview/tool-restore-scope.mjs --backup <备份.db> --scope <名字> [--db <目标库>] [--apply] [--json]
 * ```
 *
 * 默认 **dry-run**：只报「备份里有多少行、目标库现在有多少行、会插多少」，不写任何东西。
 * 加 `--apply` 才真写，且写之前会**再走一遍 dry-run 并打印摘要**。
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
// 生产模块自己的 schema / FTS 同步实现 —— 不抄一份，避免两边漂移
import { openMemoryDb, syncFts, FTS_TABLE } from '../dsh-fatfishdream-memory/db-schema.mjs'

/** 默认目标库（`--db` 省略时用它）。 */
const DEFAULT_DB = 'D:\\dsh-fatfishdream-memory\\memory.db'

/**
 * 有 `scope` 列、可以按工作区恢复的三张表。
 *
 * 为什么不含 `profile` / `emotion`：它们没有 `scope` 列，是「用户这个人」的信息，
 * 与工作区无关（与 `deleteScope` 的边界一致 —— 那边也不删它们）。
 */
const SCOPE_TABLES = ['rules', 'logs', 'archive']

// ---------------------------------------------------------------- 参数

/**
 * 解析 `--key value` / `--flag`。
 *
 * 不用第三方参数库：这是零依赖项目，一个 20 行的循环比多一个依赖划算。
 * 值为空（`--scope` 后跟另一个 `--xxx`）时按缺失处理，让调用方报错，
 * 而不是把 `--apply` 当成 scope 名。
 */
function parseArgs(argv) {
  const out = { apply: false, json: false, backup: null, scope: null, db: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') { out.apply = true; continue }
    if (a === '--json') { out.json = true; continue }
    if (a === '--backup' || a === '--scope' || a === '--db') {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) {
        throw new Error(`${a} 缺少值`)
      }
      out[a.slice(2)] = v
      i++
      continue
    }
    throw new Error(`未知参数：${a}`)
  }
  return out
}

// ---------------------------------------------------------------- 小工具

const isObject = (v) => v !== null && typeof v === 'object'

/** 幂等判据用的键：同 scope + 同 text + 同 ts。 */
const rowKey = (ts, text) => `${ts ?? ''}\u0000${text ?? ''}`

/** 表名白名单（`table` 会拼进 SQL —— 与 db-store 的 assertTable 同理）。 */
function assertScopeTable(t) {
  if (!SCOPE_TABLES.includes(t)) throw new Error(`只支持 ${SCOPE_TABLES.join(' / ')}，收到：${t}`)
  return t
}

/** 目标表实际存在的列名（`PRAGMA table_info`）。 */
function tableColumns(d, table) {
  return d.prepare(`PRAGMA table_info(${assertScopeTable(table)})`).all().map((c) => c.name)
}

/** 按 scope 数行数。 */
function countScope(d, table, scope) {
  return Number(d.prepare(`SELECT COUNT(*) c FROM ${assertScopeTable(table)} WHERE scope=?`).get(scope)?.c ?? 0)
}

/** 目标库里该 scope 已有行的 (ts,text) 键集合。 */
function existingKeys(d, table, scope) {
  const rows = d.prepare(`SELECT ts, text FROM ${assertScopeTable(table)} WHERE scope=?`).all(scope)
  const set = new Set()
  for (const r of rows) set.add(rowKey(r.ts, r.text))
  return set
}

/** 打开目标库做只读观察（dry-run 用）。 */
function openTargetReadOnly(dbPath) {
  // 只读打开在 WAL 库上要求 -shm 可读；个别环境会失败。
  // 失败就退回普通打开 —— dry-run 本来一行都不写，两个连接行为相同。
  try {
    return { d: new DatabaseSync(dbPath, { readOnly: true }), readOnly: true }
  } catch {
    return { d: new DatabaseSync(dbPath), readOnly: false }
  }
}

// ---------------------------------------------------------------- 计划

/**
 * 算一份恢复计划（**只读**，不写目标库）。
 *
 * @returns {{planned: object, skipped: object, insertable: object, rows: object,
 *            before: object, droppedColumns: string[]}}
 */
function buildPlan(src, target, scope) {
  const planned = {}
  const skipped = {}
  const insertable = {}
  const rows = {}
  const before = {}
  const droppedColumns = new Set()

  for (const t of SCOPE_TABLES) {
    const srcRows = src.prepare(`SELECT * FROM ${assertScopeTable(t)} WHERE scope=? ORDER BY id ASC`).all(scope)
    rows[t] = srcRows
    planned[t] = srcRows.length
    before[t] = countScope(target, t, scope)

    const cols = new Set(tableColumns(target, t))
    // 源里有、目标没有的列：不传（否则 INSERT 直接报 no such column），
    // 但要记下来 —— 静默丢一列是「看起来恢复成功、实际少了内容」。
    for (const k of Object.keys(srcRows[0] ?? {})) {
      if (k !== 'id' && !cols.has(k)) droppedColumns.add(`${t}.${k}`)
    }

    const seen = existingKeys(target, t, scope)
    let skip = 0
    for (const r of srcRows) {
      const k = rowKey(r.ts, r.text)
      if (seen.has(k)) {
        // 已存在完全相同的行（或备份内部自己重复）→ 跳过，保证幂等
        skip += 1
        continue
      }
      // 会插入的行也要记进 seen：备份里若有两条一模一样的行，
      // 不加这步会把两条都插进去，重复跑一次还会再多两条。
      seen.add(k)
    }
    skipped[t] = skip
    insertable[t] = planned[t] - skip
  }

  return { planned, skipped, insertable, rows, before, droppedColumns: [...droppedColumns] }
}

/** 计划 + 自检用的合计值。 */
function summarize(plan) {
  const sum = (o) => SCOPE_TABLES.reduce((a, t) => a + Number(o[t] ?? 0), 0)
  return { planned: sum(plan.planned), skipped: sum(plan.skipped), insertable: sum(plan.insertable) }
}

// ---------------------------------------------------------------- 写入

/**
 * 把计划里的行真正写进目标库（一个事务，失败整体回滚）。
 *
 * ## 为什么 `begin immediate`
 *
 * 与 `db-store` 的 `withFtsTransaction` 一致：deferred 事务要到第一次写才拿锁，
 * 而这里一进事务就要写，提前拿锁能少一轮 busy 重试。
 *
 * ## 为什么自检放在 COMMIT 之前
 *
 * 「行数对不上」就是失败。提交后再发现，数据已经在库里了 ——
 * 那时只能报错给用户，留一个半状态。放在事务内就能 ROLLBACK，目标库干净如初。
 */
function applyPlan(target, plan, scope) {
  const inserted = {}
  for (const t of SCOPE_TABLES) inserted[t] = 0

  target.exec('BEGIN IMMEDIATE')
  try {
    for (const t of SCOPE_TABLES) {
      assertScopeTable(t)
      const cols = tableColumns(target, t)
      for (const row of plan.rows[t]) {
        // 计划阶段已判过重，这里按同样的判据再查一次：
        // 计划与写入之间若有别的进程写进来，也不会插出双份。
        if (target.prepare(`SELECT 1 x FROM ${t} WHERE scope=? AND ts IS ? AND text=? LIMIT 1`).get(scope, row.ts, row.text)) {
          continue
        }
        // 保留全部业务列，**丢掉 id** 让目标库自增
        const use = cols.filter((c) => c !== 'id' && Object.hasOwn(row, c))
        if (!use.includes('text')) {
          throw new Error(`${t} 的一行缺少 text 列，无法恢复（ts=${row.ts}）`)
        }
        const ph = use.map(() => '?').join(',')
        const r = target
          .prepare(`INSERT INTO ${t}(${use.join(',')}) VALUES(${ph})`)
          .run(...use.map((c) => row[c]))
        const newId = Number(r.lastInsertRowid)
        if (!Number.isFinite(newId) || newId <= 0) {
          throw new Error(`${t} 插入后拿不到新 id（lastInsertRowid=${String(r.lastInsertRowid)}）`)
        }
        // ⚠️ 关键一步：主表写完必须同步 FTS。漏掉 =「按 id 查得到、永远搜不到」，
        //    而且是静默的（见本文件顶部与 db-schema 的 syncFts 注释）。
        if (Object.hasOwn(FTS_TABLE, t)) syncFts(target, t, newId, row)
        inserted[t] += 1
        // 记一笔，供 debug 时对照「备份里的 id → 新的 id」
        if (process.env.DSH_RESTORE_TRACE === '1') {
          process.stderr.write(`[restore] ${t}: id ${row.id} -> ${newId}\n`)
        }
      }
    }

    // ---- 提交前自检：按 scope 再数一遍 ----
    // 期望 = 原有 + 新增（= 原有 + planned - skipped，两种写法等价）
    for (const t of SCOPE_TABLES) {
      const expected = plan.before[t] + inserted[t]
      const actual = countScope(target, t, scope)
      if (actual !== expected) {
        throw new Error(
          `自检失败（${t}）：原有 ${plan.before[t]} + 新增 ${inserted[t]} = ${expected}，实际 ${actual}。已回滚，未写入任何数据。`,
        )
      }
    }

    target.exec('COMMIT')
  } catch (error) {
    try {
      target.exec('ROLLBACK')
    } catch {
      /* 回滚失败也别掩盖原始错误 */
    }
    throw error
  }

  return inserted
}

// ---------------------------------------------------------------- 主流程

function main(argv) {
  const args = parseArgs(argv)

  if (!args.backup) throw new Error('缺少 --backup <备份.db>')
  if (!args.scope || String(args.scope).trim() === '') throw new Error('缺少 --scope <名字>')

  const scope = String(args.scope).trim()
  const backupPath = resolve(args.backup)
  const targetPath = resolve(args.db ?? DEFAULT_DB)

  if (!existsSync(backupPath)) throw new Error(`备份文件不存在：${backupPath}`)
  if (!existsSync(targetPath)) throw new Error(`目标库不存在：${targetPath}`)
  if (backupPath === targetPath) throw new Error('目标库与备份是同一个文件：这会删掉唯一的退路，拒绝执行')
  if (statSync(backupPath).size === 0) throw new Error(`备份文件是空的：${backupPath}`)

  // ---- ① 只读打开备份 ----
  const src = new DatabaseSync(backupPath, { readOnly: true })
  let target = null
  try {
    // 备份里必须有那三张表，否则「打开的不是记忆库」
    const tables = new Set(
      src.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name),
    )
    for (const t of SCOPE_TABLES) {
      if (!tables.has(t)) {
        throw new Error(`备份里没有 ${t} 表 —— 这不是本插件生成的内存库备份：${backupPath}`)
      }
    }

    // ---- ② 打开目标库（apply 走生产打开路径，dry-run 只读） ----
    let targetReadOnly = true
    if (args.apply) {
      // openMemoryDb 会确保 schema 已升到最新（迁移走生产同一份代码）
      target = openMemoryDb(DatabaseSync, targetPath)
      targetReadOnly = false
    } else {
      const opened = openTargetReadOnly(targetPath)
      target = opened.d
      targetReadOnly = opened.readOnly
    }

    // ---- ③ 算计划（这就是「dry-run」：不写任何东西） ----
    const plan = buildPlan(src, target, scope)
    const totals = summarize(plan)

    if (totals.planned === 0) {
      throw new Error(`备份里 scope「${scope}」一行都没有 —— 备份文件或 scope 名可能写错了：${backupPath}`)
    }

    // ---- ④ 打印摘要（--apply 时这就是「写之前的 dry-run」） ----
    if (!args.json) {
      console.log(`模式：${args.apply ? 'APPLY（会真写）' : 'dry-run（不写任何东西）'}`)
      console.log(`备份：${backupPath}`)
      console.log(`目标：${targetPath}${targetReadOnly ? '（只读打开）' : ''}`)
      console.log(`scope：${scope}`)
      console.log('')
      console.log('表        备份行数   目标现有   将插入   跳过')
      for (const t of SCOPE_TABLES) {
        console.log(
          `${t.padEnd(9)} ${String(plan.planned[t]).padStart(8)} ${String(plan.before[t]).padStart(10)} ` +
            `${String(plan.insertable[t]).padStart(8)} ${String(plan.skipped[t]).padStart(6)}`,
        )
      }
      console.log(
        `${'合计'.padEnd(7)} ${String(totals.planned).padStart(9)} ` +
          `${String(SCOPE_TABLES.reduce((a, t) => a + plan.before[t], 0)).padStart(10)} ` +
          `${String(totals.insertable).padStart(8)} ${String(totals.skipped).padStart(6)}`,
      )
      if (plan.droppedColumns.length > 0) {
        console.log('')
        console.log(`⚠️ 这些列目标库没有，将不会恢复：${plan.droppedColumns.join(', ')}`)
      }
      console.log('')
    }

    if (totals.insertable === 0) {
      // 全跳过：幂等路径。不写、也不报错。
      const result = {
        ok: true,
        mode: args.apply ? 'apply' : 'dry-run',
        noop: true,
        scope,
        backup: backupPath,
        target: targetPath,
        planned: plan.planned,
        inserted: Object.fromEntries(SCOPE_TABLES.map((t) => [t, 0])),
        skipped: plan.skipped,
        verified: { before: plan.before, after: plan.before },
        droppedColumns: plan.droppedColumns,
      }
      if (args.json) console.log(JSON.stringify(result, null, 2))
      else console.log('✅ 该 scope 的行在目标库里都已存在（幂等），没有写入任何东西。')
      return result
    }

    if (!args.apply) {
      const result = {
        ok: true,
        mode: 'dry-run',
        scope,
        backup: backupPath,
        target: targetPath,
        planned: plan.planned,
        inserted: Object.fromEntries(SCOPE_TABLES.map((t) => [t, 0])),
        skipped: plan.skipped,
        verified: { before: plan.before, after: plan.before },
        droppedColumns: plan.droppedColumns,
      }
      if (args.json) console.log(JSON.stringify(result, null, 2))
      else console.log('（dry-run：以上是计划。确认无误后加 --apply 实际写入。）')
      return result
    }

    // ---- ⑤ 真写：一个事务，失败整体回滚 ----
    const inserted = applyPlan(target, plan, scope)

    // ---- ⑥ 提交后再数一遍（外部并发写的可见性） ----
    const after = {}
    for (const t of SCOPE_TABLES) after[t] = countScope(target, t, scope)

    const result = {
      ok: true,
      mode: 'apply',
      scope,
      backup: backupPath,
      target: targetPath,
      planned: plan.planned,
      inserted,
      skipped: plan.skipped,
      verified: { before: plan.before, after },
      droppedColumns: plan.droppedColumns,
    }
    if (args.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log('✅ 已写入：')
      for (const t of SCOPE_TABLES) {
        console.log(`  ${t}：插入 ${inserted[t]}，跳过 ${plan.skipped[t]}，现有 ${after[t]}（原 ${plan.before[t]}）`)
      }
      console.log('')
      console.log('注：恢复出来的行 id 与删除前不同（目标库自增分配的）。')
      console.log('    state.json 的项目登记不会自动补回 —— 目录还在的话，重开一次会话会自动重新登记。')
    }
    return result
  } finally {
    try { src.close() } catch { /* 关不掉也没别的办法 */ }
    if (target) {
      // 写入后做一次 checkpoint，让 -wal 里的内容落进主库
      // （失败不影响结论：WAL 会在下次打开时重放）
      try { target.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* 尽力而为 */ }
      try { target.close() } catch { /* 同上 */ }
    }
  }
}

try {
  const result = main(process.argv.slice(2))
  // dry-run 没写东西，但「有会插入的行」也算成功 → 退出码 0
  process.exit(result.ok ? 0 : 1)
} catch (error) {
  const args = { json: process.argv.includes('--json') }
  const message = String(error?.message ?? error)
  if (args.json) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2))
  } else {
    console.error(`\n❌ ${message}`)
  }
  process.exit(1)
}
