/**
 * 回归：FTS 更新路径保护历史脏行（A09，2026-12-27 新增）。
 *
 * ## 守的缺口
 *
 * `syncFts` 的 oldRow 分支裸执行 contentless FTS5 的 `'delete'` 指令。
 * 历史脏行（主表有、FTS 无该 rowid；syncFts 曾在 2026-11-28 之前静默失败过）
 * 被 `updateText` / `setTopic` 更新时，实测 SQLite 行为：
 *   · 该表 FTS 为空 → `'delete'` 必抛 `database disk image is malformed`；
 *   · 该表 FTS 已有其他行 → `'delete'` 静默 no-op（仍缺索引，搜不到新值）。
 * 前者让整个事务回滚，用户改不了这条记忆，报错还把人引向「库坏了」死路。
 *
 * 修法：把「先查 FTS 里有没有该 rowid」下沉到 `syncFts` 的 oldRow 分支，
 * 不存在就跳过 'delete'，直接插入新值自愈脏行；正常行仍保持 delete-insert。
 * 删除路径原有的 `removeFtsRowSafe` / selfcheck-fts-safe-delete 语义不动。
 *
 * ## A09 自愈留痕（R17 A09，2026-12-29 补）
 *
 * `syncFts` 跳过 delete 自愈时原先静默无日志，而 `removeFtsRowSafe` 跳过孤儿
 * rowid 时会发 `fts-orphan-skipped` diag（`{ table, id, scope }`）。现要求两处
 * 同事件名、同字段口径；本脚本先从 `hardDeleteOne` → `removeFtsRowSafe` 取参照
 * 口径，再断言 `syncFts` 自愈发出同款 diag，且干净行更新不发该 diag。
 *
 * ## 三段断言
 *
 *   ① 正向：真实源码 + `:memory:` 库 —— 覆盖 5 列表 logs 与 3 列表 rules /
 *      emotion。构造方法：直接 SQL 插主表、绕过 syncFts（= 历史脏行的形成方式）。
 *      · A 组「FTS 表空 + 单条脏行」：updateText / setTopic 不抛错、新词可搜、
 *        FTS 行自愈（修复前必抛 malformed）、发 fts-orphan-skipped 同口径 diag；
 *      · B 组「脏行与干净行共存」：脏行自愈，干净行仍正常 delete-insert，
 *        主表与 FTS 一致，旧词不再命中、新词可命中；干净行不产生该 diag；
 *      · C 组「仅干净行」：updateText / setTopic 均不发 fts-orphan-skipped。
 *   ② 前提自证：脏行确实缺 FTS rowid、干净行确实有 —— 防造行方式漂移后空转。
 *      另取 `removeFtsRowSafe` 的真实 diag 作为同口径参照，并断言其既有行为不回归。
 *   ③ 故障注入（系统临时目录拷贝，不碰真实源码，也不碰真实库）：
 *      M1 把 `syncFts` 的 oldRow 分支还原成修复前的裸 'delete' →
 *      对 A 组脏行 updateText / setTopic 必抛 `database disk image is malformed`，
 *      且 ① 的同一份核心断言必须红 —— 自证修复前必红、断言不是恒真。
 *   ④ fix-a09-log（2026-12-29 审计复查）：removeFtsRowSafe 里的
 *      `log('fts-orphan-skipped', …)` 未包 try/catch —— 传入会抛错的 log 回调时，
 *      三条删除路径（hardDeleteOne / purgeByStatus / deleteScope）都会被
 *      日志回调异常打断（旧代码必红）。修后：回调异常就地吞掉但回调确实被调过，
 *      删除照常完成、返回形状不变；SQL 异常（removeFts 内部）不得被这个兜底吞掉。
 *
 * 不碰真实库（`:memory:`）；不需要 DSH 在跑。失败非零退出。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDbStore as realCreateDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'
import { syncFts } from '../dsh-fatfishdream-memory/db-schema.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_DIR = path.join(REPO, 'dsh-fatfishdream-memory')

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}

/** 某表 FTS 里按词命中的行数（直查 FTS 表，绕开 /search 的表池与状态过滤） */
const ftsHit = (db, table, word) =>
  db.prepare(`SELECT COUNT(*) c FROM ${table}_fts WHERE ${table}_fts MATCH ?`).get(word).c

/** 某表 FTS 里某 rowid 是否有索引项（与 removeFtsRowSafe 同款判据） */
const ftsHasRowid = (db, table, id) =>
  db.prepare(`SELECT rowid FROM ${table}_fts WHERE rowid=?`).get(id) !== undefined

const ftsCount = (db, table) =>
  db.prepare(`SELECT COUNT(*) c FROM ${table}_fts`).get().c

const mainCount = (db, table) =>
  db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c

/** A09 自愈与 removeFtsRowSafe 统一使用的 diag 事件名 */
const ORPHAN_EVENT = 'fts-orphan-skipped'
const orphanDiags = (logs) => logs.filter((x) => x.level === ORPHAN_EVENT)
const detailKeys = (detail) => Object.keys(detail ?? {}).sort().join(',')

/**
 * 直接 SQL 插主表、**绕过 syncFts** —— 这就是「主表有、FTS 无索引」历史脏行的
 * 形成方式（syncFts 曾在 2026-11-28 之前静默失败过，见 removeFtsRowSafe 注释）。
 * 返回新行 id。emotion 的 ts/quote NOT NULL 且无 topic 列；logs 有 summary/keywords。
 */
function insertMainRow(db, table, text, topic = null) {
  if (table === 'emotion') {
    db.prepare('INSERT INTO emotion (ts, quote, text, status) VALUES (?,?,?,?)')
      .run('2026-12-27T00:00:00Z', text, text, 'active')
  } else if (table === 'logs') {
    db.prepare(
      'INSERT INTO logs (scope, topic, summary, keywords, text, status) VALUES (?,?,?,?,?,?)',
    ).run('a09-scope', topic, text, '', text, 'active')
  } else {
    db.prepare('INSERT INTO rules (scope, kind, topic, text, status) VALUES (?,?,?,?,?)')
      .run('a09-scope', 'pref', topic, text, 'active')
  }
  return db.prepare(`SELECT id FROM ${table} ORDER BY id DESC LIMIT 1`).get().id
}

/** 干净行 = 主表 INSERT 后手动 syncFts（等价正常写入路径的最终形态）。 */
function insertCleanRow(db, table, text, topic = null) {
  const id = insertMainRow(db, table, text, topic)
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)
  syncFts(db, table, id, row)
  return id
}

/**
 * 核心断言组：①（真实源码，期望全绿）与 ③（变异体，期望红）共用同一份代码。
 * 每个子场景用独立的 `:memory:` 库，保证「FTS 表空」这一前提真实成立。
 * `createStore(logs)` 接收 diag 收集数组，由调用方注入到 createDbStore 的 log。
 * 返回 [{ name, ok, detail }]，由调用方决定怎么记账。
 */
function coreAssertions(createStore) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })

  // ② 口径参照：removeFtsRowSafe 跳过孤儿 rowid 时发的 diag（事件名 + 字段集）
  // 同时守它既有行为不回归（不抛错、主表行确实被删掉）。
  const refLogs = []
  const refDiag = (() => {
    const store = createStore(refLogs)
    const db = store.open()
    const id = insertMainRow(db, 'logs', 'A09RefOrphanToken', 'A09RefOrphanTopic')
    let threw = null
    try { store.hardDeleteOne('logs', id) } catch (e) { threw = e }
    eq('前提：removeFtsRowSafe 孤儿删除不抛错且主表行已删',
      threw === null && db.prepare('SELECT id FROM logs WHERE id=?').get(id) === undefined,
      threw ? String(threw?.message ?? threw) : '')
    const hits = orphanDiags(refLogs)
    eq('前提：removeFtsRowSafe 发 fts-orphan-skipped 且字段为 id,scope,table',
      hits.length === 1 && hits[0].detail?.table === 'logs' && hits[0].detail?.id === id &&
        hits[0].detail?.scope === 'a09-scope' && detailKeys(hits[0].detail) === 'id,scope,table',
      JSON.stringify(hits))
    return hits[0]?.detail ?? null
  })()

  for (const table of ['logs', 'rules', 'emotion']) {
    const hasTopic = table !== 'emotion'

    // ---- A 组：FTS 表为空 + 单条脏行（修复前必抛 malformed）----
    {
      const logs = []
      const store = createStore(logs)
      const db = store.open()
      const oldText = `A09EmptyOld${table}Token`
      const newText = `A09EmptyNew${table}Token`
      const oldTopic = `A09EmptyOldTopic${table}`
      const newTopic = `A09EmptyNewTopic${table}`
      const dirtyId = insertMainRow(db, table, oldText, hasTopic ? oldTopic : null)

      // ② 前提自证
      eq(`${table}[空FTS] 前提：脏行无索引且 FTS 表为空`,
        !ftsHasRowid(db, table, dirtyId) && ftsCount(db, table) === 0,
        `ftsCount=${ftsCount(db, table)} hasRowid=${ftsHasRowid(db, table, dirtyId)}`)

      let threw = null
      try { store.updateText(table, dirtyId, newText) } catch (e) { threw = e }
      eq(`${table}[空FTS] updateText(脏行) 不抛错（修复前必抛 malformed）`,
        threw === null, threw ? String(threw?.message ?? threw) : '')
      if (threw === null) {
        eq(`${table}[空FTS] 脏行 FTS 自愈：rowid 已存在`, ftsHasRowid(db, table, dirtyId))
        eq(`${table}[空FTS] 新词可命中`, ftsHit(db, table, newText) === 1,
          String(ftsHit(db, table, newText)))
        eq(`${table}[空FTS] 旧词不命中`, ftsHit(db, table, oldText) === 0,
          String(ftsHit(db, table, oldText)))
        eq(`${table}[空FTS] FTS 与主表条数一致`,
          ftsCount(db, table) === mainCount(db, table),
          `fts=${ftsCount(db, table)} main=${mainCount(db, table)}`)
        const hits = orphanDiags(logs)
        eq(`${table}[空FTS] updateText 自愈发 fts-orphan-skipped，与 removeFtsRowSafe 同口径`,
          refDiag !== null && hits.length === 1 &&
            hits[0].detail?.table === table && hits[0].detail?.id === dirtyId &&
            hits[0].detail?.scope === (hasTopic ? 'a09-scope' : null) &&
            detailKeys(hits[0].detail) === detailKeys(refDiag),
          JSON.stringify(hits))
      }
    }
    if (hasTopic) {
      const logs = []
      const store = createStore(logs)
      const db = store.open()
      const oldTopic = `A09EmptyTopicOld${table}`
      const newTopic = `A09EmptyTopicNew${table}`
      const dirtyId = insertMainRow(db, table, `A09EmptyTopicBody${table}`, oldTopic)

      eq(`${table}[空FTS] 前提：setTopic 脏行无索引且 FTS 表为空`,
        !ftsHasRowid(db, table, dirtyId) && ftsCount(db, table) === 0)

      let threw = null
      try { store.setTopic(table, dirtyId, newTopic) } catch (e) { threw = e }
      eq(`${table}[空FTS] setTopic(脏行) 不抛错（修复前必抛 malformed）`,
        threw === null, threw ? String(threw?.message ?? threw) : '')
      if (threw === null) {
        eq(`${table}[空FTS] setTopic 脏行 FTS 自愈：rowid 已存在`, ftsHasRowid(db, table, dirtyId))
        eq(`${table}[空FTS] setTopic 新 topic 可命中`, ftsHit(db, table, newTopic) === 1,
          String(ftsHit(db, table, newTopic)))
        eq(`${table}[空FTS] setTopic 旧 topic 不命中`, ftsHit(db, table, oldTopic) === 0,
          String(ftsHit(db, table, oldTopic)))
        eq(`${table}[空FTS] setTopic 后 FTS 与主表条数一致`,
          ftsCount(db, table) === mainCount(db, table))
        const hits = orphanDiags(logs)
        eq(`${table}[空FTS] setTopic 自愈发 fts-orphan-skipped，与 removeFtsRowSafe 同口径`,
          refDiag !== null && hits.length === 1 &&
            hits[0].detail?.table === table && hits[0].detail?.id === dirtyId &&
            hits[0].detail?.scope === 'a09-scope' &&
            detailKeys(hits[0].detail) === detailKeys(refDiag),
          JSON.stringify(hits))
      }
    }

    // ---- B 组：脏行与干净行共存，正常 delete-insert 不变 ----
    {
      const logs = []
      const store = createStore(logs)
      const db = store.open()
      const oldDirty = `A09DirtyOld${table}Token`
      const newDirty = `A09DirtyNew${table}Token`
      const oldClean = `A09CleanOld${table}Token`
      const newClean = `A09CleanNew${table}Token`
      const oldDirtyTopic = `A09DirtyTopicOld${table}`
      const newDirtyTopic = `A09DirtyTopicNew${table}`
      const oldCleanTopic = `A09CleanTopicOld${table}`
      const newCleanTopic = `A09CleanTopicNew${table}`

      const dirtyId = insertMainRow(db, table, oldDirty, hasTopic ? `A09DirtyBodyTopicOld${table}` : null)
      const dirtyTopicId = hasTopic
        ? insertMainRow(db, table, `A09DirtyTopicBody${table}`, oldDirtyTopic)
        : null
      const cleanId = insertCleanRow(db, table, oldClean, hasTopic ? `A09CleanBodyTopicOld${table}` : null)
      const cleanTopicId = hasTopic
        ? insertCleanRow(db, table, `A09CleanTopicBody${table}`, oldCleanTopic)
        : null

      // ② 前提自证
      eq(`${table}[混合] 脏行确实缺 FTS 索引（前提）`, !ftsHasRowid(db, table, dirtyId))
      eq(`${table}[混合] 干净行确实有 FTS 索引（前提）`, ftsHasRowid(db, table, cleanId))
      if (hasTopic) {
        eq(`${table}[混合] setTopic 脏行缺索引 / 干净行有索引（前提）`,
          !ftsHasRowid(db, table, dirtyTopicId) && ftsHasRowid(db, table, cleanTopicId))
      }

      let threw = null
      try { store.updateText(table, dirtyId, newDirty) } catch (e) { threw = e }
      eq(`${table}[混合] updateText(脏行) 不抛错`, threw === null,
        threw ? String(threw?.message ?? threw) : '')
      if (threw === null) {
        eq(`${table}[混合] 脏行主表正文已更新`,
          db.prepare(`SELECT text FROM ${table} WHERE id=?`).get(dirtyId)?.text === newDirty)
        eq(`${table}[混合] 脏行 FTS 自愈：rowid 已存在`, ftsHasRowid(db, table, dirtyId))
        eq(`${table}[混合] 脏行新词可命中`, ftsHit(db, table, newDirty) === 1,
          String(ftsHit(db, table, newDirty)))
        eq(`${table}[混合] 脏行旧词不命中`, ftsHit(db, table, oldDirty) === 0,
          String(ftsHit(db, table, oldDirty)))
        const hits = orphanDiags(logs)
        eq(`${table}[混合] updateText 脏行自愈发 fts-orphan-skipped，与 removeFtsRowSafe 同口径`,
          refDiag !== null && hits.length === 1 &&
            hits[0].detail?.table === table && hits[0].detail?.id === dirtyId &&
            hits[0].detail?.scope === (hasTopic ? 'a09-scope' : null) &&
            detailKeys(hits[0].detail) === detailKeys(refDiag),
          JSON.stringify(hits))
      }

      if (hasTopic) {
        let tThrew = null
        try { store.setTopic(table, dirtyTopicId, newDirtyTopic) } catch (e) { tThrew = e }
        eq(`${table}[混合] setTopic(脏行) 不抛错`, tThrew === null,
          tThrew ? String(tThrew?.message ?? tThrew) : '')
        if (tThrew === null) {
          eq(`${table}[混合] setTopic 脏行主表 topic 已更新`,
            db.prepare(`SELECT topic FROM ${table} WHERE id=?`).get(dirtyTopicId)?.topic === newDirtyTopic)
          eq(`${table}[混合] setTopic 脏行 FTS 自愈`, ftsHasRowid(db, table, dirtyTopicId))
          eq(`${table}[混合] setTopic 脏行新 topic 可命中`, ftsHit(db, table, newDirtyTopic) === 1)
          eq(`${table}[混合] setTopic 脏行旧 topic 不命中`, ftsHit(db, table, oldDirtyTopic) === 0)
          const hits = orphanDiags(logs)
          eq(`${table}[混合] setTopic 脏行自愈发 fts-orphan-skipped，与 removeFtsRowSafe 同口径`,
            refDiag !== null && hits.length === 2 &&
              hits[1].detail?.table === table && hits[1].detail?.id === dirtyTopicId &&
              hits[1].detail?.scope === 'a09-scope' &&
              detailKeys(hits[1].detail) === detailKeys(refDiag),
            JSON.stringify(hits))
        }
      }

      // 干净行：delete-insert 行为不变（旧词移除 + 新词命中）
      const orphansBeforeClean = orphanDiags(logs).length
      let cThrew = null
      try { store.updateText(table, cleanId, newClean) } catch (e) { cThrew = e }
      eq(`${table}[混合] updateText(干净行) 不抛错`, cThrew === null,
        cThrew ? String(cThrew?.message ?? cThrew) : '')
      if (cThrew === null) {
        eq(`${table}[混合] 干净行 FTS 旧词已移除（delete-insert 正常）`,
          ftsHit(db, table, oldClean) === 0, String(ftsHit(db, table, oldClean)))
        eq(`${table}[混合] 干净行 FTS 新词可命中`, ftsHit(db, table, newClean) === 1)
        eq(`${table}[混合] 干净行主表正文已更新`,
          db.prepare(`SELECT text FROM ${table} WHERE id=?`).get(cleanId)?.text === newClean)
        eq(`${table}[混合] updateText(干净行) 不发 fts-orphan-skipped`,
          orphanDiags(logs).length === orphansBeforeClean,
          JSON.stringify(orphanDiags(logs).slice(orphansBeforeClean)))
      }
      if (hasTopic) {
        const before = orphanDiags(logs).length
        let ctThrew = null
        try { store.setTopic(table, cleanTopicId, newCleanTopic) } catch (e) { ctThrew = e }
        eq(`${table}[混合] setTopic(干净行) 不抛错`, ctThrew === null,
          ctThrew ? String(ctThrew?.message ?? ctThrew) : '')
        if (ctThrew === null) {
          eq(`${table}[混合] setTopic 干净行新 topic 可命中`, ftsHit(db, table, newCleanTopic) === 1)
          eq(`${table}[混合] setTopic 干净行旧 topic 不命中`, ftsHit(db, table, oldCleanTopic) === 0)
          eq(`${table}[混合] setTopic 干净行主表 topic 已更新`,
            db.prepare(`SELECT topic FROM ${table} WHERE id=?`).get(cleanTopicId)?.topic === newCleanTopic)
          eq(`${table}[混合] setTopic(干净行) 不发 fts-orphan-skipped`,
            orphanDiags(logs).length === before,
            JSON.stringify(orphanDiags(logs).slice(before)))
        }
      }

      eq(`${table}[混合] 更新后 FTS 行数 === 主表行数`,
        ftsCount(db, table) === mainCount(db, table),
        `fts=${ftsCount(db, table)} main=${mainCount(db, table)}`)
    }

    // ---- C 组：完全无脏行（仅干净行）时 updateText / setTopic 都不打该 diag ----
    {
      const logs = []
      const store = createStore(logs)
      const db = store.open()
      const cleanId = insertCleanRow(db, table, `A09OnlyCleanOld${table}Token`,
        hasTopic ? `A09OnlyCleanOldTopic${table}` : null)
      store.updateText(table, cleanId, `A09OnlyCleanNew${table}Token`)
      if (hasTopic) store.setTopic(table, cleanId, `A09OnlyCleanNewTopic${table}`)
      eq(`${table}[仅干净行] updateText/setTopic 均不发 fts-orphan-skipped`,
        orphanDiags(logs).length === 0, JSON.stringify(orphanDiags(logs)))
    }
  }
  return results
}

// ---------------------------------------------------------------- ① 正向
console.log('=== ① 真实源码 + :memory: 库：脏行/干净行 updateText 与 setTopic ===\n')
for (const r of coreAssertions((logs) =>
  realCreateDbStore(':memory:', {}, (level, detail) => logs.push({ level, detail })))) {
  check(r.name, r.ok, r.detail)
}

// ---------------------------------------------------------------- ③ 故障注入
console.log('\n=== ③ 故障注入（系统临时目录拷贝，不碰真实源码） ===\n')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a09-fts-dirty-update-'))
try {
  const schemaSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'db-schema.mjs'), 'utf8')

  // M1: 把 syncFts 的 oldRow 分支还原成修复前的裸 'delete'（= A09 修复前代码）
  const M1_FROM =
    "  if (oldRow !== null && oldRow !== undefined) {\n" +
    '    // 历史脏行（主表有、FTS 无该 rowid）没有索引项可删；裸发 contentless\n' +
    "    // 'delete' 会抛 database disk image is malformed（FTS 表为空时必现，\n" +
    '    // 非空时静默 no-op）。先确认 rowid 在不在，不在就跳过 delete，\n' +
    '    // 直接插新值自愈（正常行仍是 delete-insert）。\n' +
    '    // 跳过时留 fts-orphan-skipped 诊断，与 db-store 的 removeFtsRowSafe\n' +
    '    // 同事件、同字段口径（table / id / scope）。\n' +
    '    const exists = db.prepare(`SELECT rowid FROM ${fts} WHERE rowid=?`).get(id) !== undefined\n' +
    '    if (exists) {\n' +
    '      db.prepare(\n' +
    "        `INSERT INTO ${fts}(${fts}, rowid, ${cols.join(',')}) VALUES('delete', ${ph})`,\n" +
    '      ).run(id, ...ftsValues(table, asRow(oldRow)))\n' +
    '    } else {\n' +
    '      let scope = asRow(oldRow)?.scope ?? null\n' +
    '      // updateText / setTopic 传给 syncFts 的 oldRow 是列投影（不含 scope），\n' +
    '      // 而 removeFtsRowSafe 的 diag 带主表 scope；补查一次保证同口径。\n' +
    '      // 只在自愈跳过 delete 时发生，且查询失败绝不中断自愈。\n' +
    "      if (scope === null && ['logs', 'rules', 'archive'].includes(table)) {\n" +
    '        try {\n' +
    '          scope = db.prepare(`SELECT scope FROM ${table} WHERE id=?`).get(id)?.scope ?? null\n' +
    '        } catch {\n' +
    '          // 查不到就保持 null\n' +
    '        }\n' +
    '      }\n' +
    '      const detail = { table, id, scope }\n' +
    '      try {\n' +
    "        if (typeof log === 'function') log('fts-orphan-skipped', detail)\n" +
    '      } catch {\n' +
    '        // 诊断回调异常绝不能中断自愈\n' +
    '      }\n' +
    '    }\n' +
    '  }'
  const M1_TO =
    '  if (oldRow !== null && oldRow !== undefined) {\n' +
    '    db.prepare(\n' +
    "      `INSERT INTO ${fts}(${fts}, rowid, ${cols.join(',')}) VALUES('delete', ${ph})`,\n" +
    '    ).run(id, ...ftsValues(table, asRow(oldRow)))\n' +
    '  }'

  const n = schemaSrc.split(M1_FROM).length - 1
  check('M1 变异锚点唯一（不唯一 = 源码漂移，注入无效）', n === 1, `实际匹配 ${n} 处`)
  if (n === 1) {
    const dir = path.join(tmpRoot, 'm1')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'db-schema.mjs'), schemaSrc.replace(M1_FROM, M1_TO), 'utf8')
    // db-store.mjs 的相对 import 解析到变异目录里的同名拷贝，与真实源码隔离
    for (const f of ['db-store.mjs', 'scope-delete.mjs']) {
      fs.copyFileSync(path.join(PLUGIN_DIR, f), path.join(dir, f))
    }
    const mut = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    const m1CreateStore = (logs = []) =>
      mut.createDbStore(':memory:', {}, (level, detail) => logs.push({ level, detail }))

    // 直接验证修复前必抛 malformed（脏行 updateText / setTopic 两条路径，FTS 为空）
    const s1 = m1CreateStore()
    const id1 = insertMainRow(s1.open(), 'logs', 'A09M1ProbeOldToken', 'A09M1ProbeOldTopic')
    const s2 = m1CreateStore()
    const id2 = insertMainRow(s2.open(), 'rules', 'A09M1ProbeBody', 'A09M1ProbeOldTopic')
    let updMsg = null
    let topicMsg = null
    try { s1.updateText('logs', id1, 'A09M1ProbeNewToken') } catch (e) { updMsg = String(e?.message ?? e) }
    try { s2.setTopic('rules', id2, 'A09M1ProbeNewTopic') } catch (e) { topicMsg = String(e?.message ?? e) }
    check('M1（还原修复前 syncFts）updateText(脏行) 必抛 database disk image is malformed',
      updMsg !== null && updMsg.includes('database disk image is malformed'), updMsg ?? '(没抛)')
    check('M1（还原修复前 syncFts）setTopic(脏行) 必抛 database disk image is malformed',
      topicMsg !== null && topicMsg.includes('database disk image is malformed'), topicMsg ?? '(没抛)')

    // 同一份核心断言跑在变异体上，必须至少一条红 —— 证明 ① 不是恒真
    const r = coreAssertions(m1CreateStore)
    const red = r.filter((x) => !x.ok)
    check('M1 下 ① 的核心断言必须红 ≥1（证明本脚本能抓住修复前的 bug）',
      red.length >= 1, red.length === 0 ? '(全绿 = 断言恒真，本脚本空转)' : red.map((x) => x.name).join('；'))
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

// ------------------------------------------- ④ fix-a09-log：log 回调抛错不破坏删除路径
console.log('\n=== ④ fix-a09-log：log 回调抛错时 removeFtsRowSafe 删除路径仍完成 ===\n')
{
  const seen = []
  const store = realCreateDbStore(':memory:', {}, (level, detail) => {
    seen.push(level)
    throw new Error('injected log callback error')
  })
  const db = store.open()
  const id1 = insertMainRow(db, 'logs', 'A09LogThrowHdToken', 'A09LogThrowHdTopic')
  let hdThrew = null
  try { store.hardDeleteOne('logs', id1) } catch (e) { hdThrew = e }
  check('A09-log: hardDeleteOne(孤儿行) 在 log 抛错时不抛错且行已删（旧代码必红）',
    hdThrew === null && db.prepare('SELECT id FROM logs WHERE id=?').get(id1) === undefined,
    hdThrew ? String(hdThrew?.message ?? hdThrew) : '(行还在)')
  check('A09-log: hardDeleteOne 路径 log 回调确实被调过（不是静默跳过）',
    seen.includes('fts-orphan-skipped'), JSON.stringify(seen))
}
{
  const seen = []
  const store = realCreateDbStore(':memory:', {},
    (level) => { seen.push(level); throw new Error('injected log callback error') })
  const db = store.open()
  db.prepare(
    "INSERT INTO logs (scope, topic, summary, keywords, text, status) VALUES" +
    " ('a09-scope', 'A09LogThrowPurgeTopic', 'A09LogThrowPurgeBody', '', 'A09LogThrowPurgeBody', 'stale')",
  ).run()
  let threw = null
  try { store.purgeByStatus('logs', ['stale']) } catch (e) { threw = e }
  check('A09-log: purgeByStatus 在 log 抛错时不抛错且行已删（旧代码必红）',
    threw === null && mainCount(db, 'logs') === 0,
    threw ? String(threw?.message ?? threw) : `(还在 ${mainCount(db, 'logs')} 行)`)
  check('A09-log: purgeByStatus 路径 log 回调确实被调过',
    seen.includes('fts-orphan-skipped'), JSON.stringify(seen))
}
{
  const tmpScope = fs.mkdtempSync(path.join(os.tmpdir(), 'a09-log-throw-scope-'))
  try {
    const store = realCreateDbStore(':memory:', {},
      () => { throw new Error('injected log callback error') })
    const db = store.open()
    db.prepare(
      "INSERT INTO logs (scope, topic, summary, keywords, text, status) VALUES" +
      " ('a09-del-scope', 'A09LogThrowScopeTopic', 'A09LogThrowScopeBody', '', 'A09LogThrowScopeBody', 'stale')",
    ).run()
    db.prepare(
      "INSERT INTO rules (scope, kind, topic, text, status) VALUES" +
      " ('a09-del-scope', 'pref', 'A09LogThrowScopeRuleTopic', 'A09LogThrowScopeRuleBody', 'active')",
    ).run()
    let threw = null
    let res = null
    try { res = await store.deleteScope('a09-del-scope', { backupDir: tmpScope }) } catch (e) { threw = e }
    check('A09-log: deleteScope 在 log 抛错时不抛错且三表行已删（旧代码必红）',
      threw === null && mainCount(db, 'logs') === 0 && mainCount(db, 'rules') === 0,
      threw ? String(threw?.message ?? threw) : `(logs ${mainCount(db, 'logs')} / rules ${mainCount(db, 'rules')} 行还在)`)
    check('A09-log: deleteScope 返回形状不变（ok:true 且 deleted 为按表计数）',
      res !== null && res.ok === true && typeof res.deleted === 'object', JSON.stringify(res ?? null))
  } finally {
    fs.rmSync(tmpScope, { recursive: true, force: true })
  }
}
{
  // 对照组：SQL 异常绝不能被 log 兜底吞掉 —— FTS 表没了时 removeFtsRowSafe
  // 的 exists 查询失败 → 交 removeFts 抛原始错误，这必须照样抛出。
  // 旧代码同样绿（本来就没吞），这是防「修 log 时顺手吞掉一切」的回归护栏。
  const store = realCreateDbStore(':memory:', {}, () => {})
  const db = store.open()
  const id = insertCleanRow(db, 'logs', 'A09SqlErrToken', 'A09SqlErrTopic')
  db.exec('DROP TABLE logs_fts')
  let threw = null
  try { store.hardDeleteOne('logs', id) } catch (e) { threw = e }
  check('A09-log: SQL 异常（FTS 表缺失）必须照常抛出，不得被 log 兜底吞掉',
    threw !== null, threw ? '(照常抛出)' : '(没抛 —— 兜底把 SQL 异常也吞了！)')
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
