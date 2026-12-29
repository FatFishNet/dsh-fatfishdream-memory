/**
 * B12 + C18 回归：`openMemoryDb` 错误路径 close / WAL 返回值校验 / VACUUM 失败留痕。
 *
 * 全部使用 `os.tmpdir()` 下的临时 SQLite 文件，绝不碰生产 `memory.db`。
 * 不需要 DSH 在跑。失败必须非零退出。
 *
 * 守的三条：
 *   ① PRAGMA / 版本查询 / BEGIN 任一步失败，都必须 `db.close()` 后再抛，
 *      不能在 Windows 上锁住 memory.db / -wal / -shm（B12）。
 *   ② `PRAGMA journal_mode = WAL` 必须用 `.get()` 读回实际值；无法切到 wal
 *      时不能静默当作成功，至少留明确警告（B12）。
 *   ③ 迁移后 VACUUM 失败不能空 catch 吞掉：保持「不阻止启动」但通过
 *      onWarn 留可观测痕迹（C18）。
 *
 * 注入方式：`openMemoryDb(DatabaseSync, dbPath, onWarn)` 的第一参是构造器，
 * 用 Proxy 包一层真实 DatabaseSync 即可精确拦截单条 SQL，生产代码无需测试钩子。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openMemoryDb, SCHEMA_VERSION, MIGRATIONS } from '../dsh-fatfishdream-memory/db-schema.mjs'

let pass = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-B12-'))
let seq = 0
const freshPath = (tag = 'db') => path.join(tmp, `${tag}-${++seq}.db`)

/** 清掉临时库及 WAL/SHM；若句柄仍被占用，Windows 上 unlink 会失败 */
function removeDbFiles(p) {
  const errs = []
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(p + suffix)
    } catch (e) {
      if (e.code !== 'ENOENT') errs.push(`${p + suffix}: ${e.code ?? e.message}`)
    }
  }
  return errs
}

/** 判据：抛错后连接确实已关闭 —— 可写重开 + WAL/SHM 文件可删 */
function assertReleased(p, label) {
  let reopenErr = null
  try {
    const again = new DatabaseSync(p)
    again.exec('BEGIN IMMEDIATE')
    again.exec('ROLLBACK')
    again.close()
  } catch (e) {
    reopenErr = String(e?.message ?? e)
  }
  check(`${label}：抛错后能立刻可写重开`, reopenErr === null, reopenErr ?? '')

  const unlinkErrs = removeDbFiles(p)
  check(`${label}：主库/-wal/-shm 无残留占用（可删）`, unlinkErrs.length === 0, unlinkErrs.join('; '))
}

/**
 * 生成可拦截单条 SQL 的 DatabaseSync 构造器。
 * hook.exec(target, sql) 或 hook.prepare(target, sql) 抛错即模拟该步失败；
 * hook.prepare 返回非 undefined 值即替代该prepare 的结果（自定义 .get()）。
 */
function instrument(hook = {}) {
  return class InstrumentedDatabaseSync {
    constructor(dbPath, ...args) {
      const inner = new DatabaseSync(dbPath, ...args)
      return new Proxy(inner, {
        get(target, prop) {
          if (prop === 'exec') {
            return (sql, ...rest) => {
              hook.exec?.(target, sql)
              return target.exec(sql, ...rest)
            }
          }
          if (prop === 'prepare') {
            return (sql, ...rest) => {
              const override = hook.prepare?.(target, sql)
              if (override !== undefined) return override
              return target.prepare(sql, ...rest)
            }
          }
          if (prop === 'close') {
            return (...args) => {
              const r = target.close(...args)
              hook.onClose?.()
              return r
            }
          }
          const v = Reflect.get(target, prop, target)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
    }
  }
}

const norm = (sql) => String(sql).trim().replace(/\s+/g, ' ').toUpperCase()

/** 造一个 user_version=4 的旧库，使 openMemoryDb 跑 v5(drops:true) + v6 迁移 */
function makeV4Db(p) {
  const db = openMemoryDb(DatabaseSync, p)
  db.exec('CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY, text TEXT)')
  db.exec("INSERT INTO entries(text) VALUES('old')")
  db.exec('PRAGMA user_version = 4')
  db.close()
}

try {
  console.log(`\n=== 0. 前提：schema 版本与迁移顺序未变（硬约束 7）===`)
  check('SCHEMA_VERSION = 6', SCHEMA_VERSION === 6, `实际 ${SCHEMA_VERSION}`)
  check(
    'MIGRATIONS 版本号顺序仍为 1..6',
    JSON.stringify(MIGRATIONS.map((m) => m.version)) === '[1,2,3,4,5,6]',
    JSON.stringify(MIGRATIONS.map((m) => m.version)),
  )
  check(
    'v5 迁移仍带 drops: true（VACUUM 路径存在）',
    MIGRATIONS.find((m) => m.version === 5)?.drops === true,
  )

  console.log(`\n=== 1. 正常打开：返回 WAL 且所有 PRAGMA 生效（B12）===`)
  {
    const p = freshPath('normal')
    const warns = []
    const db = openMemoryDb(DatabaseSync, p, (level, detail) => warns.push({ level, detail }))
    check('返回连接', !!db)
    check('无警告', warns.length === 0, JSON.stringify(warns))
    check(
      'PRAGMA journal_mode = wal',
      String(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toLowerCase() === 'wal',
      String(db.prepare('PRAGMA journal_mode').get()?.journal_mode),
    )
    check('PRAGMA user_version 已到最新', db.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION)
    check('PRAGMA synchronous = NORMAL(1)', Number(db.prepare('PRAGMA synchronous').get().synchronous) === 1)
    check('PRAGMA busy_timeout = 5000', Number(db.prepare('PRAGMA busy_timeout').get().timeout) === 5000)
    check(
      'PRAGMA journal_size_limit = 4194304',
      Number(db.prepare('PRAGMA journal_size_limit').get().journal_size_limit) === 4194304,
    )
    db.close()
    check('正常路径清理临时库无残留', removeDbFiles(p).length === 0)
  }

  console.log(`\n=== 2. 开库/初始化中途失败：每一步都必须 close（B12）===`)
  const failSteps = [
    {
      label: 'PRAGMA journal_mode = WAL 抛错',
      hook: { prepare: (_, sql) => { if (norm(sql) === 'PRAGMA JOURNAL_MODE = WAL') throw new Error('injected wal error') } },
    },
    {
      label: 'PRAGMA synchronous 抛错',
      hook: { exec: (_, sql) => { if (norm(sql) === 'PRAGMA SYNCHRONOUS = NORMAL;') throw new Error('injected synchronous error') } },
    },
    {
      label: 'PRAGMA busy_timeout 抛错',
      hook: { exec: (_, sql) => { if (norm(sql) === 'PRAGMA BUSY_TIMEOUT = 5000;') throw new Error('injected busy_timeout error') } },
    },
    {
      label: 'PRAGMA journal_size_limit 抛错',
      hook: { exec: (_, sql) => { if (norm(sql) === 'PRAGMA JOURNAL_SIZE_LIMIT = 4194304;') throw new Error('injected journal_size_limit error') } },
    },
    {
      label: 'PRAGMA user_version 查询抛错',
      hook: { prepare: (_, sql) => { if (norm(sql) === 'PRAGMA USER_VERSION') throw new Error('injected user_version error') } },
    },
    {
      label: '迁移 BEGIN 抛错',
      v4: true,
      hook: { exec: (_, sql) => { if (norm(sql) === 'BEGIN') throw new Error('injected begin error') } },
    },
  ]
  for (const step of failSteps) {
    const p = freshPath('fail')
    if (step.v4) makeV4Db(p)
    let err = null
    let closes = 0
    const hook = {
      ...step.hook,
      onClose: () => { closes++ },
    }
    try {
      openMemoryDb(instrument(hook), p, () => {})
    } catch (e) {
      err = e
    }
    check(`${step.label}：向上抛错`, err !== null, err ? '' : '未抛错')
    // 平台无关的硬判据：确实调用了 db.close()（同一进程重开在 Windows 以外
    // 也可能成功，光靠「能重开」会漏掉句柄泄漏）。
    check(`${step.label}：失败路径调用了 db.close()`, closes === 1, `实际 ${closes} 次`)
    assertReleased(p, step.label)
  }

  console.log(`\n=== 3. WAL 切不过去：不静默当成功，必须有明确警告（B12）===`)
  {
    const fakeMode = {
      get: () => ({ journal_mode: 'delete' }),
    }
    const hook = {
      prepare: (_, sql) => {
        if (norm(sql) === 'PRAGMA JOURNAL_MODE = WAL') return fakeMode
      },
    }
    const p1 = freshPath('no-wal-warn')
    const warns = []
    const db = openMemoryDb(instrument(hook), p1, (level, detail) => warns.push({ level, detail }))
    check('WAL 切换失败时不阻断启动（降级但可读可写）', !!db)
    check(
      'onWarn 收到 journal-mode-NOT-WAL',
      warns.some((w) => w.level === 'journal-mode-NOT-WAL' && w.detail?.journalMode === 'delete'),
      JSON.stringify(warns),
    )
    check('连接可用', db.prepare('SELECT 1 AS ok').get().ok === 1)
    db.close()
    check('清理临时库无残留', removeDbFiles(p1).length === 0)

    // 不传 onWarn 时也必须有控制台留痕，不能静默
    const p2 = freshPath('no-wal-console')
    const origWarn = console.warn
    const calls = []
    console.warn = (...args) => calls.push(args.join(' '))
    let db2
    try {
      db2 = openMemoryDb(instrument(hook), p2)
    } finally {
      console.warn = origWarn
    }
    check(
      '无 onWarn 回调时退到 console.warn 留痕',
      calls.some((c) => c.includes('journal-mode-NOT-WAL')),
      JSON.stringify(calls),
    )
    db2.close()
    check('清理临时库无残留', removeDbFiles(p2).length === 0)
  }

  console.log(`\n=== 4. C18：迁移后 VACUUM 失败留痕且不阻止启动 ===`)
  {
    // 4a) 注入 VACUUM 失败：必须留 diag 级警告，且迁移已提交、连接可用
    const p1 = freshPath('vacuum-fail')
    makeV4Db(p1)
    const warns = []
    let vacuumAttempts = 0
    const hook = {
      exec: (_, sql) => {
        if (norm(sql) === 'VACUUM') {
          vacuumAttempts++
          throw new Error('injected vacuum error: disk full')
        }
      },
    }
    let db = null
    let threw = null
    try {
      db = openMemoryDb(instrument(hook), p1, (level, detail) => warns.push({ level, detail }))
    } catch (e) {
      threw = e
    }
    check('VACUUM 失败不阻止启动（不抛错）', threw === null, String(threw?.message ?? threw ?? ''))
    check('VACUUM 确实被尝试过（不是空转测试）', vacuumAttempts === 1, `实际 ${vacuumAttempts} 次`)
    const vWarn = warns.find((w) => w.level === 'vacuum-FAILED')
    check('onWarn 收到 vacuum-FAILED', !!vWarn, JSON.stringify(warns))
    check(
      'vacuum-FAILED 带原始错误与说明',
      !!vWarn && /injected vacuum error: disk full/.test(vWarn.detail?.message ?? '') &&
        /不阻止启动/.test(vWarn.detail?.note ?? ''),
      JSON.stringify(vWarn?.detail ?? null),
    )
    check(
      // C18 复查修复（2026-12-29）：/api/dsh-memory/vacuum 在 DANGER_ROUTES，
      // POST 除了 confirm:true 还必须带请求头 x-dsh-memory-intent: 1 ——
      // 提示只写前者会让照做的人仍然 403，断言两条要求都必须在 note 里。
      'vacuum-FAILED 告警文案提示可手动调用 /api/dsh-memory/vacuum（POST confirm:true + x-dsh-memory-intent: 1）回收（D-R17）',
      !!vWarn &&
        /可手动调用\s*`?\/api\/dsh-memory\/vacuum`?\s*（\s*POST\s+`?confirm:true`?/.test(JSON.stringify(vWarn.detail ?? {})) &&
        /x-dsh-memory-intent:\s*`?1`?\s*）\s*回收/.test(JSON.stringify(vWarn.detail ?? {})),
      JSON.stringify(vWarn?.detail ?? null),
    )
    check(
      'VACUUM 失败不自动重试（仅尝试 1 次）',
      vacuumAttempts === 1,
      `实际 ${vacuumAttempts} 次`,
    )
    if (db) {
      check('迁移已提交（user_version 到最新）', db.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION)
      check('v5 删表迁移生效（entries 已不存在）', db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name='entries'").get().c === 0)
      check('连接仍可正常查询', db.prepare('SELECT 1 AS ok').get().ok === 1)
      db.close()
    }
    check('清理临时库无残留', removeDbFiles(p1).length === 0)

    // 4b) 反向对照：VACUUM 成功时不得误报 vacuum-FAILED
    const p2 = freshPath('vacuum-ok')
    makeV4Db(p2)
    const warns2 = []
    let okAttempts = 0
    const db2 = openMemoryDb(
      instrument({ exec: (_, sql) => { if (norm(sql) === 'VACUUM') okAttempts++ } }),
      p2,
      (level, detail) => warns2.push({ level, detail }),
    )
    check('对照：VACUUM 确实执行过', okAttempts === 1, `实际 ${okAttempts} 次`)
    check('对照：VACUUM 成功时没有 vacuum-FAILED 警告', !warns2.some((w) => w.level === 'vacuum-FAILED'), JSON.stringify(warns2))
    db2.close()
    check('对照：清理临时库无残留', removeDbFiles(p2).length === 0)
  }

  console.log(`\n=== 5. 真实故障形态：锁库 / 坏库 / 只读库（不靠注入）===`)
  {
    // 5a) 真实锁库：另一连接持有 EXCLUSIVE 事务，openMemoryDb 拿不到锁抛错后不能留句柄
    const pLock = freshPath('locked')
    const holder = new DatabaseSync(pLock)
    holder.exec('BEGIN EXCLUSIVE')
    let lockErr = null
    let lockCloses = 0
    try {
      openMemoryDb(instrument({ onClose: () => { lockCloses++ } }), pLock, () => {})
    } catch (e) {
      lockErr = e
    }
    check('锁库时 openMemoryDb 抛错', lockErr !== null, lockErr ? '' : '未抛错')
    check('真实锁库失败路径调用了 db.close()', lockCloses === 1, `实际 ${lockCloses} 次`)
    if (lockErr) console.log(`    错误信息: ${String(lockErr.message ?? lockErr).slice(0, 120)}`)
    try {
      holder.exec('ROLLBACK')
    } catch (e) {
      console.log(`    (holder ROLLBACK 失败: ${String(e?.message ?? e).slice(0, 100)})`)
    }
    holder.close()
    assertReleased(pLock, '真实锁库')

    // 5b) 坏库：文件头损坏，openMemoryDb 抛错后文件句柄不能泄漏（文件可删）
    const pBad = freshPath('corrupt')
    fs.writeFileSync(pBad, Buffer.alloc(4096, 0x41))
    let badErr = null
    try {
      openMemoryDb(DatabaseSync, pBad, () => {})
    } catch (e) {
      badErr = e
    }
    check('坏库时 openMemoryDb 抛错', badErr !== null, badErr ? '' : '未抛错')
    check('坏库文件可立刻删除（无句柄泄漏）', removeDbFiles(pBad).length === 0)

    // 5c) 只读库：通过 readOnly 打开的构造器模拟（Windows chmod 行为不稳定）
    const pRo = freshPath('readonly')
    {
      const seed = openMemoryDb(DatabaseSync, pRo)
      seed.close()
    }
    const warnsRo = []
    let roErr = null
    let roDb = null
    try {
      roDb = openMemoryDb(
        class ReadOnlyDb {
          constructor(p) { return new DatabaseSync(p, { readOnly: true }) }
        },
        pRo,
        (level, detail) => warnsRo.push({ level, detail }),
      )
    } catch (e) {
      roErr = e
    }
    console.log(`    只读库结果: ${roErr ? '抛错 ' + String(roErr.message ?? roErr).slice(0, 100) : '打开成功'}`)
    if (roErr) {
      // 只读库且 user_version=6 时 SQLite 仍可能只读打开；抛错本身不算连接泄漏
      // （泄漏只发生在 new DatabaseSync 成功之后），检查文件可删即可。
      check('只读库抛错后文件可删（无句柄泄漏）', removeDbFiles(pRo).length === 0)
    } else {
      check('只读库若未切换 WAL 则有明确警告', warnsRo.length === 0 || warnsRo.some((w) => w.level === 'journal-mode-NOT-WAL'), JSON.stringify(warnsRo))
      roDb.close()
      check('只读库清理临时库无残留', removeDbFiles(pRo).length === 0)
    }
  }

  console.log(`\n=== 6. R17-B12：onWarn 抛错绝不能关掉健康库 ===`)
  {
    // 6a) WAL 降级告警路径上 onWarn 抛错：外层 try 绝不能因此 close 健康库
    const fakeMode = { get: () => ({ journal_mode: 'delete' }) }
    const walHook = {
      prepare: (_, sql) => {
        if (norm(sql) === 'PRAGMA JOURNAL_MODE = WAL') return fakeMode
      },
    }
    const p1 = freshPath('warn-throw-wal')
    let closes = 0
    let calls = 0
    let threw = null
    let db = null
    try {
      db = openMemoryDb(
        instrument({ ...walHook, onClose: () => { closes++ } }),
        p1,
        () => { calls++; throw new Error('injected onWarn crash') },
      )
    } catch (e) {
      threw = e
    }
    check('onWarn 抛错时 openMemoryDb 不抛错（WAL 降级路径）', threw === null, String(threw?.message ?? threw ?? ''))
    check('onWarn 确实被调用过（不是空转测试）', calls >= 1, `实际 ${calls} 次`)
    check('onWarn 抛错未触发 db.close()', closes === 0, `实际 ${closes} 次`)
    if (db) {
      check('返回的库仍可用：建表/写入/读回', (() => {
        db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
        db.exec("INSERT INTO t(v) VALUES('alive')")
        return db.prepare('SELECT v FROM t').get()?.v === 'alive'
      })())
      db.close()
      check('可正常 close 并清理临时库', removeDbFiles(p1).length === 0)
    } else {
      removeDbFiles(p1)
    }

    // 6b) VACUUM 失败告警路径上 onWarn 抛错：迁移已提交，健康库同样不能被关掉
    const p2 = freshPath('warn-throw-vacuum')
    makeV4Db(p2)
    let vCloses = 0
    let vCalls = 0
    let vacuumAttempts = 0
    let vThrew = null
    let vDb = null
    try {
      vDb = openMemoryDb(
        instrument({
          exec: (_, sql) => {
            if (norm(sql) === 'VACUUM') {
              vacuumAttempts++
              throw new Error('injected vacuum error')
            }
          },
          onClose: () => { vCloses++ },
        }),
        p2,
        () => { vCalls++; throw new Error('injected onWarn crash') },
      )
    } catch (e) {
      vThrew = e
    }
    check('onWarn 抛错时 openMemoryDb 不抛错（VACUUM 失败路径）', vThrew === null, String(vThrew?.message ?? vThrew ?? ''))
    check('VACUUM 路径确实触发了告警（不是空转测试）', vacuumAttempts === 1 && vCalls >= 1, `VACUUM ${vacuumAttempts} 次 / onWarn ${vCalls} 次`)
    check('VACUUM 路径 onWarn 抛错未触发 db.close()', vCloses === 0, `实际 ${vCloses} 次`)
    if (vDb) {
      check('迁移已提交且连接可用', vDb.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION)
      vDb.close()
      check('VACUUM 路径清理临时库无残留', removeDbFiles(p2).length === 0)
    } else {
      removeDbFiles(p2)
    }

    // 6c) 反向对照：不抛错的 onWarn 行为不变
    const p3 = freshPath('warn-ok')
    const okWarns = []
    let okCloses = 0
    const db3 = openMemoryDb(
      instrument({ ...walHook, onClose: () => { okCloses++ } }),
      p3,
      (level, detail) => okWarns.push({ level, detail }),
    )
    check('对照：不抛错的 onWarn 仍收到 journal-mode-NOT-WAL', okWarns.some((w) => w.level === 'journal-mode-NOT-WAL'), JSON.stringify(okWarns))
    check('对照：不抛错的 onWarn 路径不 close', okCloses === 0, `实际 ${okCloses} 次`)
    db3.close()
    check('对照：清理临时库无残留', removeDbFiles(p3).length === 0)
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

console.log(`\n────────────────\n${pass} 通过 / ${bad.length} 失败`)
if (bad.length) {
  for (const b of bad) console.log('  - ' + b)
}
process.exit(bad.length === 0 ? 0 : 1)
