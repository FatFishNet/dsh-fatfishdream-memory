/**
 * B13 回归：查重看状态 / setReview 校验列与行 / hardDeleteOne 拒绝 archive。
 *
 * ## 守的缺口
 *
 * ① 查重原来只看 scope + text，不区分 status/review：软删或撤回后同内容
 *    再建会命中旧行、返回旧 id（表现为「新建没生效」）。现在只把
 *    `status='active'` 且（有 review 列时）`review IS NOT 'retracted'` 的行
 *    算重复；正常重复的返回值形状保持不变。
 * ② `setReview` 原来对 `logs`（无 review / review_note 列）抛 SQL 错，
 *    对不存在的 id 返回 `{ ok: true }` 谎报成功。现在按各表实际列能力
 *    明确报错，更新前确认行存在。
 * ③ `hardDeleteOne` 原来用 `Object.hasOwn(FTS_TABLE, table)`，而
 *    `FTS_TABLE` 包含 `archive` → 原文层可被物理删除，与注释相反。
 *    现在改为显式四表白名单，明确拒绝 archive，合法调用行为不变。
 *
 * 全程只用系统临时目录里的临时 SQLite 库，真实调用 db-store，
 * 不碰生产 memory.db，不需要 DSH 在跑。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'
import { FTS_TABLE } from '../dsh-fatfishdream-memory/db-schema.mjs'

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}
const call = (fn) => {
  try {
    return { value: fn(), error: null }
  } catch (error) {
    return { value: undefined, error }
  }
}
const msg = (error) => String(error?.message ?? error)

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'b13-store-guards-'))
const dbPath = path.join(tmpRoot, 'b13-temp.db')
const store = createDbStore(dbPath, {}, () => {})

/** 只读取最新匹配行的 id */
const rowId = (table, column, value) =>
  store.open().prepare(`SELECT id FROM ${table} WHERE ${column}=? ORDER BY id DESC LIMIT 1`).get(value)?.id

const ftsHasRowid = (table, id) =>
  store.open().prepare(`SELECT rowid FROM ${FTS_TABLE[table]} WHERE rowid=?`).get(id) !== undefined

try {
  // ============================================================
  console.log('\n=== ① 查重只认当前有效行（软删/撤回后可重建，正常重复形状不变） ===\n')

  // appendFact（全局 rules）
  {
    const text = 'B13-appendFact-dedup'
    const a = store.appendFact(text)
    check('appendFact 首次写入', a.written === true && a.added === 1)
    const id1 = rowId('rules', 'text', text)
    const dup = store.appendFact(text)
    check('appendFact 正常重复形状不变（written:false/reason:duplicate/added:0/usage）',
      dup.written === false && dup.reason === 'duplicate' && dup.added === 0 && dup.usage != null,
      JSON.stringify(dup))
    store.softDelete('rules', id1)
    const b = store.appendFact(text)
    const id2 = rowId('rules', 'text', text)
    check('appendFact 软删后同内容可新建（新 id）',
      b.written === true && b.added === 1 && id2 > id1, `id1=${id1} id2=${id2}`)
    store.setReview('rules', id2, 'retracted')
    const c = store.appendFact(text)
    const id3 = rowId('rules', 'text', text)
    check('appendFact 撤回后同内容可新建（新 id）',
      c.written === true && c.added === 1 && id3 > id2, `id2=${id2} id3=${id3}`)
    const dupAgain = store.appendFact(text)
    check('appendFact 重建后再次重复仍判重',
      dupAgain.written === false && dupAgain.reason === 'duplicate')
  }

  // appendProjectNote（项目 rules）
  {
    const text = 'B13-appendProjectNote-dedup'
    const scope = 'b13-proj'
    const a = store.appendProjectNote(scope, text)
    check('appendProjectNote 首次写入', a.written === true && a.added === 1 && a.project === scope)
    const id1 = rowId('rules', 'text', text)
    const dup = store.appendProjectNote(scope, text)
    check('appendProjectNote 正常重复形状不变',
      dup.written === false && dup.reason === 'duplicate' && dup.project === scope
        && dup.added === 0 && dup.usage != null, JSON.stringify(dup))
    store.softDelete('rules', id1)
    const b = store.appendProjectNote(scope, text)
    const id2 = rowId('rules', 'text', text)
    check('appendProjectNote 软删后同内容可新建',
      b.written === true && b.added === 1 && id2 > id1, `id1=${id1} id2=${id2}`)
    store.setReview('rules', id2, 'retracted')
    const c = store.appendProjectNote(scope, text)
    const id3 = rowId('rules', 'text', text)
    check('appendProjectNote 撤回后同内容可新建',
      c.written === true && c.added === 1 && id3 > id2, `id2=${id2} id3=${id3}`)
  }

  // recordEmotion
  {
    const text = 'B13-recordEmotion-dedup'
    const args = { kind: '夸赞', evidence: 'B13证据', text, confidence: 'high', score: 0.9 }
    const a = store.recordEmotion(args)
    check('recordEmotion 首次写入', a.written === true)
    const id1 = rowId('emotion', 'quote', text)
    const dup = store.recordEmotion(args)
    check('recordEmotion 正常重复返回 { written:false, reason:duplicate, id }（A03 起带 id 供迁移窗口幂等）',
      dup.written === false && dup.reason === 'duplicate'
        && dup.id === id1
        && Object.keys(dup).sort().join(',') === 'id,reason,written', JSON.stringify(dup))
    store.softDelete('emotion', id1)
    const b = store.recordEmotion(args)
    const id2 = rowId('emotion', 'quote', text)
    check('recordEmotion 软删后同内容可新建', b.written === true && id2 > id1, `id1=${id1} id2=${id2}`)
    store.setReview('emotion', id2, 'retracted')
    const c = store.recordEmotion(args)
    const id3 = rowId('emotion', 'quote', text)
    check('recordEmotion 撤回后同内容可新建', c.written === true && id3 > id2, `id2=${id2} id3=${id3}`)
  }

  // createEntry（profile）
  {
    const text = 'B13-createEntry-profile-dedup'
    const a = store.createEntry({ table: 'profile', text })
    check('createEntry(profile) 首次写入', a.ok === true && a.duplicate === false && a.table === 'profile')
    const dup = store.createEntry({ table: 'profile', text })
    check('createEntry(profile) 正常重复形状不变（返回旧 id）',
      dup.ok === true && dup.duplicate === true && dup.id === a.id && dup.table === 'profile',
      JSON.stringify(dup))
    store.softDelete('profile', a.id)
    const b = store.createEntry({ table: 'profile', text })
    check('createEntry(profile) 软删后同内容可新建',
      b.ok === true && b.duplicate === false && b.id > a.id, `old=${a.id} new=${b.id}`)
    store.setReview('profile', b.id, 'retracted')
    const c = store.createEntry({ table: 'profile', text })
    check('createEntry(profile) 撤回后同内容可新建',
      c.ok === true && c.duplicate === false && c.id > b.id, `old=${b.id} new=${c.id}`)
  }

  // createEntry（rules）
  {
    const text = 'B13-createEntry-rules-dedup'
    const args = { table: 'rules', scope: 'b13-proj', kind: 'pref', text }
    const a = store.createEntry(args)
    check('createEntry(rules) 首次写入', a.ok === true && a.duplicate === false && a.table === 'rules')
    const dup = store.createEntry(args)
    check('createEntry(rules) 正常重复形状不变（返回旧 id）',
      dup.ok === true && dup.duplicate === true && dup.id === a.id && dup.table === 'rules',
      JSON.stringify(dup))
    store.softDelete('rules', a.id)
    const b = store.createEntry(args)
    check('createEntry(rules) 软删后同内容可新建',
      b.ok === true && b.duplicate === false && b.id > a.id, `old=${a.id} new=${b.id}`)
    store.setReview('rules', b.id, 'retracted')
    const c = store.createEntry(args)
    check('createEntry(rules) 撤回后同内容可新建',
      c.ok === true && c.duplicate === false && c.id > b.id, `old=${b.id} new=${c.id}`)
  }

  // ============================================================
  console.log('\n=== ② setReview：按实际列能力拒绝 + 行不存在不谎报成功 ===\n')

  const logAdded = store.appendLog('b13-proj', 'B13-setReview-log')
  const logId = logAdded.id
  const logsReview = call(() => store.setReview('logs', logId, 'retracted'))
  check('setReview(logs) 明确拒绝（不是 SQL 错）',
    logsReview.error !== null && /不支持 setReview/.test(msg(logsReview.error))
      && !/no such column/i.test(msg(logsReview.error)),
    logsReview.error ? msg(logsReview.error) : '(未抛错)')
  check('setReview(logs) 拒绝后日志行仍在',
    store.getById('logs', logId)?.text === 'B13-setReview-log')

  const missing = call(() => store.setReview('rules', 99999999, 'retracted'))
  check('setReview 不存在的 id 明确报「未找到/未更新」，不静默成功',
    missing.error !== null && /不存在|未找到/.test(msg(missing.error))
      && /未更新/.test(msg(missing.error)),
    missing.error ? msg(missing.error) : JSON.stringify(missing.value))

  const missingProfile = call(() => store.setReview('profile', 99999999, null))
  check('setReview(profile) 不存在的 id 同样不谎报成功',
    missingProfile.error !== null && /不存在|未找到/.test(msg(missingProfile.error)))

  // 合法 setReview 行为保持（含 note 与清除）
  const valid = store.createEntry({ table: 'rules', scope: 'b13-proj', kind: 'pref', text: 'B13-setReview-valid' })
  const r = store.setReview('rules', valid.id, 'retracted', 'B13 备注')
  const after = store.getById('rules', valid.id)
  check('setReview(合法表+存在行) 正常写入 review / review_note',
    r.ok === true && r.id === valid.id && after.review === 'retracted' && after.review_note === 'B13 备注')
  store.setReview('rules', valid.id, null)
  const cleared = store.getById('rules', valid.id)
  check('setReview 传 null 照常清空 review / review_note',
    cleared.review === null && cleared.review_note === null)

  // ============================================================
  console.log('\n=== ③ hardDeleteOne：显式四表白名单，拒绝 archive，合法表照常硬删 ===\n')

  const archive = store.appendArchive({
    scope: 'b13-proj', role: 'user', text: 'B13-archive-must-not-hard-delete', sessionId: 'b13-s1',
  })
  const archiveId = rowId('archive', 'text', 'B13-archive-must-not-hard-delete')
  check('appendArchive 成功建行', archiveId != null)
  const archiveDel = call(() => store.hardDeleteOne('archive', archiveId))
  check('hardDeleteOne(archive) 被明确拒绝',
    archiveDel.error !== null && /不支持物理删除|archive/.test(msg(archiveDel.error)),
    archiveDel.error ? msg(archiveDel.error) : '(未抛错)')
  check('archive 行拒绝后仍在', store.getById('archive', archiveId)?.text === 'B13-archive-must-not-hard-delete')

  const injection = call(() => store.hardDeleteOne('sqlite_master', 1))
  check('hardDeleteOne 对非白名单表名拒绝', injection.error !== null,
    injection.error ? msg(injection.error) : '(未抛错)')

  const cases = [
    ['profile', () => {
      const e = store.createEntry({ table: 'profile', text: 'B13-hard-delete-profile' })
      return e.id
    }],
    ['rules', () => {
      const e = store.createEntry({ table: 'rules', scope: 'b13-proj', kind: 'pref', text: 'B13-hard-delete-rules' })
      return e.id
    }],
    ['emotion', () => {
      store.recordEmotion({ kind: '夸赞', evidence: 'B13', text: 'B13-hard-delete-emotion' })
      return rowId('emotion', 'quote', 'B13-hard-delete-emotion')
    }],
    ['logs', () => store.appendLog('b13-proj', 'B13-hard-delete-logs').id],
  ]
  for (const [table, make] of cases) {
    const id = make()
    const d = call(() => store.hardDeleteOne(table, id))
    const gone = store.getById(table, id) === undefined
    const ftsGone = !ftsHasRowid(table, id)
    check(`hardDeleteOne(${table}) 合法硬删成功且 FTS 同步清除`,
      d.error === null && d.value?.ok === true && d.value?.existed === true
        && d.value?.status === 'active' && gone && ftsGone,
      d.error ? msg(d.error) : JSON.stringify({ value: d.value, gone, ftsGone }))
    const again = call(() => store.hardDeleteOne(table, id))
    check(`hardDeleteOne(${table}) 重复删除幂等（existed:false）`,
      again.error === null && again.value?.ok === true && again.value?.existed === false)
  }
} finally {
  store.close()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
