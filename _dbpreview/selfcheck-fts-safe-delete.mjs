/**
 * 回归：purgeByStatus / hardDeleteOne 复用 removeFtsRowSafe（A2，2026-12-14 新增）。
 *
 * ## 守的缺口
 *
 * contentless FTS5 对「主表有、FTS 无索引」的历史脏行执行 'delete' 会抛
 * `database disk image is malformed`（库本身 quick_check: ok，根因只是
 * 「索引里没这一行」）。修复前 `purgeByStatus` 与 `hardDeleteOne` 裸调
 * `removeFts` —— 待删集合里只要有一条这种脏行，**整批删除失败**，
 * 报错还把人引向「库坏了」这条死路。`deleteScope` 早已用
 * `removeFtsRowSafe`（先查 rowid 在不在索引里，不在就跳过并留痕）防住
 * （审计 H2，2026-12-12）；A2 把另外两个删除入口也换成它。
 *
 * ## 三段断言
 *
 *   ① 正向：真实源码 + `:memory:` 库 —— 造「FTS 缺行」的脏行（直接 SQL
 *      绕过 syncFts 插主表 = 历史脏行的形成方式）+ 干净行（INSERT 后手动
 *      syncFts，等价正常写入路径的最终形态）。两条删除路径都覆盖：
 *      purgeByStatus（只收 rules / logs）与 hardDeleteOne（profile /
 *      rules / emotion / logs）。断言：脏行在场删除仍成功且不抛 malformed、
 *      干净行照常删且 FTS 旧词移除、删后 FTS 无孤立索引、重复删除幂等。
 *   ② 前提自证（内联在每个场景开头）：脏行确实缺 FTS 索引、干净行确实有
 *      —— 防「造行方式漂移后本脚本空转」（前提不成立时先红前提，不红结论）。
 *   ③ 故障注入（**系统临时目录拷贝**，不碰真实源码，也不碰真实库）：
 *      M1 把 purgeByStatus 的 removeFtsRowSafe 换回 removeFts（= 修复前
 *      代码）→ 对脏行 purge 必抛 malformed，① 的核心断言必须红；
 *      M2 同样还原 hardDeleteOne → 对脏行单删必抛 malformed 且断言红。
 *      ① 与 ③ 共用同一份场景函数 —— 断言代码只有一份，
 *      「变异体下它会红」才谈得上是 ① 的证明。
 *
 * 不碰真实库（`:memory:`）；不需要 DSH 在跑。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'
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

/** 某表 FTS 里某 rowid 是否有索引项（removeFtsRowSafe 的同款判据） */
const ftsHasRowid = (db, table, id) =>
  db.prepare(`SELECT rowid FROM ${table}_fts WHERE rowid=?`).get(id) !== undefined

/**
 * 直接 SQL 插主表、**绕过 syncFts** —— 这就是「主表有、FTS 无索引」历史脏行的
 * 形成方式（syncFts 曾在 2026-11-28 之前静默失败过，见 removeFtsRowSafe 注释）。
 * 返回新行 id。四张表的 NOT NULL 列不同：emotion 的 ts/quote 无默认值。
 */
function insertMainRow(db, table, text, status) {
  if (table === 'emotion') {
    db.prepare('INSERT INTO emotion (ts, quote, text, status) VALUES (?,?,?,?)')
      .run('2026-12-14T00:00:00Z', text, text, status ?? 'active')
  } else {
    // profile / rules / logs：text NOT NULL，status 等列全有默认值
    db.prepare(`INSERT INTO ${table} (text, status) VALUES (?,?)`).run(text, status ?? 'active')
  }
  return db.prepare(`SELECT id FROM ${table} ORDER BY id DESC LIMIT 1`).get().id
}

/** 干净行 = 主表 INSERT 后手动 syncFts（等价于正常写入路径的最终形态）。 */
function insertCleanRow(db, table, text, status) {
  const id = insertMainRow(db, table, text, status)
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)
  syncFts(db, table, id, row)
  return id
}

/**
 * purgeByStatus 场景（只收 rules / logs）：脏行 + 干净行各一条（status='deleted'），
 * 一次 purge 全删。返回 { results, threw } —— ① 期望全绿；③ 变异体下期望红。
 */
function purgeScenario(store, table) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })
  const db = store.open()
  const dirtyId = insertMainRow(db, table, `A2Dirty${table} 历史脏行`, 'deleted')
  const cleanId = insertCleanRow(db, table, `A2Clean${table} 正常行`, 'deleted')

  // ② 前提自证：造行方式漂移后这里先红，别让结论断言空转
  eq(`${table} 脏行确实缺 FTS 索引（前提）`, !ftsHasRowid(db, table, dirtyId),
    `rowid=${dirtyId} 在 ${table}_fts 里有索引（脏行没造出来）`)
  eq(`${table} 干净行确实有 FTS 索引（前提）`, ftsHasRowid(db, table, cleanId),
    `rowid=${cleanId} 不在 ${table}_fts 里（干净行没造出来）`)

  let res = null
  let threw = null
  try { res = store.purgeByStatus(table, ['deleted']) } catch (e) { threw = e }
  eq(`${table} purgeByStatus 脏行在场不抛错（修复前必抛 malformed）`,
    threw === null, threw ? String(threw?.message ?? threw) : '')
  if (threw === null) {
    eq(`${table} purge 返回 ok 且 deleted=2（脏行+干净行都删掉）`,
      res?.ok === true && res?.deleted === 2, JSON.stringify(res))
    eq(`${table} 主表两行都没了`,
      db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c === 0,
      String(db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c))
    eq(`${table} 删后 FTS 无孤立索引（干净行的索引项随删移除）`,
      db.prepare(`SELECT COUNT(*) c FROM ${table}_fts`).get().c === 0,
      String(db.prepare(`SELECT COUNT(*) c FROM ${table}_fts`).get().c))
    eq(`${table} 干净行旧词已搜不到`, ftsHit(db, table, `A2Clean${table}`) === 0,
      String(ftsHit(db, table, `A2Clean${table}`)))
  }
  return { results, threw }
}

/**
 * hardDeleteOne 场景（profile / rules / emotion / logs）：脏行单删 +
 * 干净行单删 + 幂等重删。返回 { results, threw } —— ① 期望全绿；③ 期望红。
 */
function hardDeleteScenario(store, table) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })
  const db = store.open()
  const dirtyId = insertMainRow(db, table, `A2Dirty${table} 历史脏行`)
  const cleanId = insertCleanRow(db, table, `A2Clean${table} 正常行`)

  eq(`${table} 脏行确实缺 FTS 索引（前提）`, !ftsHasRowid(db, table, dirtyId),
    `rowid=${dirtyId} 在 ${table}_fts 里有索引（脏行没造出来）`)
  eq(`${table} 干净行确实有 FTS 索引（前提）`, ftsHasRowid(db, table, cleanId),
    `rowid=${cleanId} 不在 ${table}_fts 里（干净行没造出来）`)

  let res = null
  let threw = null
  try { res = store.hardDeleteOne(table, dirtyId) } catch (e) { threw = e }
  eq(`${table} hardDeleteOne(脏行) 不抛错（修复前必抛 malformed）`,
    threw === null, threw ? String(threw?.message ?? threw) : '')
  if (threw === null) {
    eq(`${table} 脏行返回 ok/existed:true`,
      res?.ok === true && res?.existed === true, JSON.stringify(res))
    eq(`${table} 脏行主表已删`,
      db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(dirtyId) === undefined,
      `id=${dirtyId} 还在 ${table} 里`)
  }

  let threw2 = null
  try { res = store.hardDeleteOne(table, cleanId) } catch (e) { threw2 = e }
  eq(`${table} hardDeleteOne(干净行) 不抛错`, threw2 === null,
    threw2 ? String(threw2?.message ?? threw2) : '')
  if (threw2 === null) {
    eq(`${table} 干净行 FTS 旧词已移除`, ftsHit(db, table, `A2Clean${table}`) === 0,
      String(ftsHit(db, table, `A2Clean${table}`)))
    eq(`${table} 删后 FTS 无孤立索引`,
      db.prepare(`SELECT COUNT(*) c FROM ${table}_fts`).get().c === 0,
      String(db.prepare(`SELECT COUNT(*) c FROM ${table}_fts`).get().c))
  }

  let threw3 = null
  try { res = store.hardDeleteOne(table, cleanId) } catch (e) { threw3 = e }
  eq(`${table} 重复删除幂等（不抛错且 existed:false）`,
    threw3 === null && res?.existed === false,
    threw3 ? String(threw3?.message ?? threw3) : JSON.stringify(res))
  return { results, threw: threw ?? threw2 ?? threw3 }
}

// ---------------------------------------------------------------- ① 正向
console.log('=== ① 真实源码 + :memory: 库：purgeByStatus（rules / logs） ===\n')
for (const table of ['rules', 'logs']) {
  const store = createDbStore(':memory:', {}, () => {})
  for (const r of purgeScenario(store, table).results) check(r.name, r.ok, r.detail)
}

console.log('\n=== ① 续：hardDeleteOne（profile / rules / emotion / logs） ===\n')
for (const table of ['profile', 'rules', 'emotion', 'logs']) {
  const store = createDbStore(':memory:', {}, () => {})
  for (const r of hardDeleteScenario(store, table).results) check(r.name, r.ok, r.detail)
}

// ---------------------------------------------------------------- ③ 故障注入
console.log('\n=== ③ 故障注入（系统临时目录拷贝，不碰真实源码） ===\n')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a2-fts-safe-delete-'))
try {
  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'db-store.mjs'), 'utf8')

  /**
   * 造一个变异副本并动态 import。
   * 每个变异独立子目录 —— ESM 按解析后的 URL 缓存模块，
   * 同一路径重写文件不会重新加载，必须换目录。
   * 锚点不唯一 → 记失败并返回 null（源码已漂移，注入无效，不许静默跳过）。
   * ⚠️ 锚点必须带 `if (ftsTable) ` 前缀与精确缩进：`removeFtsRowSafe(d, table, id, row)`
   *    也是函数定义行的子串，裸写函数调用会匹配 2 处。
   */
  async function mutatedStore(label, from, to) {
    const n = src.split(from).length - 1
    check(`${label} 变异锚点唯一（不唯一 = 源码漂移，注入无效）`, n === 1, `实际匹配 ${n} 处`)
    if (n !== 1) return null
    const dir = path.join(tmpRoot, label)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'db-store.mjs'), src.replace(from, to), 'utf8')
    // db-store.mjs 的相对 import（./db-schema.mjs / ./scope-delete.mjs）
    // 解析到变异目录里的同名拷贝，与真实源码完全隔离
    for (const f of ['db-schema.mjs', 'scope-delete.mjs']) {
      fs.copyFileSync(path.join(PLUGIN_DIR, f), path.join(dir, f))
    }
    const mod = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    return mod.createDbStore(':memory:', {}, () => {})
  }

  // M1：purgeByStatus 还原修复前 —— removeFtsRowSafe 换回 removeFts
  const M1_FROM = '        if (ftsTable) removeFtsRowSafe(d, table, row.id, row)'
  const M1_TO = '        if (ftsTable) removeFts(d, table, row.id, row)'
  const m1 = await mutatedStore('m1', M1_FROM, M1_TO)
  if (m1) {
    const { results, threw } = purgeScenario(m1, 'rules')
    check('M1（purge 还原 removeFts = 修复前）对脏行必抛 malformed',
      threw !== null && String(threw?.message ?? threw).includes('malformed'),
      threw ? String(threw?.message ?? threw) : '(没抛)')
    const red = results.filter((x) => !x.ok)
    check('M1 下 ① 的核心断言必须红 ≥1（证明本脚本能抓住修复前的 bug）',
      red.length >= 1, red.length === 0 ? '(全绿 = 断言恒真，本脚本空转)' : red.map((x) => x.name).join('；'))
  }

  // M2：hardDeleteOne 还原修复前 —— removeFtsRowSafe 换回 removeFts
  const M2_FROM = '      if (ftsTable) removeFtsRowSafe(d, table, id, row)'
  const M2_TO = '      if (ftsTable) removeFts(d, table, id, row)'
  const m2 = await mutatedStore('m2', M2_FROM, M2_TO)
  if (m2) {
    const { results, threw } = hardDeleteScenario(m2, 'profile')
    check('M2（hardDelete 还原 removeFts = 修复前）对脏行必抛 malformed',
      threw !== null && String(threw?.message ?? threw).includes('malformed'),
      threw ? String(threw?.message ?? threw) : '(没抛)')
    const red = results.filter((x) => !x.ok)
    check('M2 下 ① 的核心断言必须红 ≥1', red.length >= 1,
      red.length === 0 ? '(全绿 = 断言恒真)' : red.map((x) => x.name).join('；'))
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
