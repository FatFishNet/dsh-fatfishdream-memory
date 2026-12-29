/**
 * 回归：db-store 全部 BEGIN 站点走统一事务标记（fix-txn-nesting，2026-12-29 审计复查）。
 *
 * ## 守的缺口
 *
 * 审计复查记录 §3.1「事务嵌套隐患」：`withReadSnapshot` / `withFtsTransaction`
 * 只用 `inTransaction` 标记判重入，但 db-store 里 5 处直接 `d.exec('BEGIN')`
 * （purgeByStatus / hardDeleteOne / deleteScope / renameScope / removeGlobalByRegex）
 * **没有设该标记**。当前这 5 个区间不调用 withReadSnapshot，所以现在不炸；
 * 将来任何人在这些事务内调用 withReadSnapshot，就会拿到
 * `cannot start a transaction within a transaction` —— 而且那时没有任何测试守着。
 *
 * ## 三段断言
 *
 *   ① 结构断言（真实源码，旧代码必红）：全部 BEGIN/COMMIT/ROLLBACK 必须收敛到
 *      `beginTransaction` / `commitTransaction` / `rollbackTransaction` 三个 helper
 *      —— 原始 `d.exec('BEGIN…'` 只许出现在 beginTransaction 一处。
 *      修前 db-store 有 7 处裸 BEGIN → 必红；每个开事务的函数都必须配对
 *      rollbackTransaction（异常路径清标记由此保证）。
 *   ② 真实执行（旧代码必红）：把「将来的调用形态」注入到临时拷贝里 ——
 *      在 hardDeleteOne 的事务体内调用 withReadSnapshot（读一次再继续删）。
 *      旧代码：嵌套 BEGIN 抛错、删除失败、行还在；
 *      新代码：withReadSnapshot 识别到重入标记 → 直接执行 → 删除照常完成。
 *   ③ 真实执行（回归护栏，新旧都应绿）：hardDeleteOne 事务中途失败
 *      （BEFORE DELETE 触发器 RAISE(ABORT)）→ 抛错回滚之后，
 *      withReadSnapshot（snapshotScope）与 withFtsTransaction（updateText）
 *      必须照常可用、且写入真的落库 —— 守「异常路径标记必须清干净」，
 *      防止修 fix-txn-nesting 时漏掉 finally 清标记导致后续写全部静默不提交。
 *
 * 不碰真实源码（② 在系统临时目录拷贝上注入）；不碰真实库（`:memory:`）；失败非零退出。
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

/** 按函数名从源码里抽出函数体（顶级 `  function` / `  async function` 到下一个为止） */
function functionBody(src, name) {
  const start = src.search(new RegExp(`^  (async )?function ${name}\\b`, 'm'))
  if (start < 0) return null
  const next = src.slice(start + 1).search(/^  (async )?function \w/m)
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next)
}

// ------------------------------------------- ① 结构断言（真实源码）
console.log('=== ① 结构断言：BEGIN/COMMIT/ROLLBACK 全部经过统一 helper（旧代码必红） ===\n')
{
  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'db-store.mjs'), 'utf8')

  // BEGIN 的 exec 只许出现在 beginTransaction helper 内（helper 用三元拼 mode，
  // 所以按「exec 调用里带 BEGIN」找，不按裸字面量找）
  const beginExecLines = src.split('\n').filter((l) => /\.exec\(/.test(l) && l.includes('BEGIN'))
  const helperBody = functionBody(src, 'beginTransaction')
  check('BEGIN 的 exec 全文件只有 1 行，且就在 beginTransaction 函数体内',
    beginExecLines.length === 1 && helperBody !== null && helperBody.includes(beginExecLines[0]),
    `实际 ${beginExecLines.length} 行：${beginExecLines.join(' | ')}`)
  const rawCommit = src.split("d.exec('COMMIT')").length - 1
  check('裸 COMMIT 只许出现在 commitTransaction helper 内（1 处）',
    rawCommit === 1, `实际 ${rawCommit} 处`)
  const rawRollback = src.split("d.exec('ROLLBACK')").length - 1
  check('裸 ROLLBACK 只许出现在 rollbackTransaction helper 内（1 处）',
    rawRollback === 1, `实际 ${rawRollback} 处`)

  // 全部 7 个开事务的函数（2 个 with* + 5 个直接 BEGIN 站点）都必须
  // 经过 beginTransaction 开启、rollbackTransaction 兜底（异常路径清标记）。
  for (const fn of ['withFtsTransaction', 'withReadSnapshot', 'purgeByStatus', 'hardDeleteOne',
    'deleteScope', 'renameScope', 'removeGlobalByRegex']) {
    const body = functionBody(src, fn)
    check(`fn:${fn} 开事务走 beginTransaction 且兜底走 rollbackTransaction`,
      body !== null && body.includes('beginTransaction(') && body.includes('rollbackTransaction('),
      body === null ? '(函数没找到)' : `beginTransaction=${body.includes('beginTransaction(')} rollback=${body.includes('rollbackTransaction(')}`)
  }
}

// ------------------------------------------- ② 真实执行：直接事务内调 withReadSnapshot
console.log('\n=== ② 真实执行：hardDeleteOne 事务体内注入 withReadSnapshot（旧代码必红） ===\n')
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'txn-nesting-'))
  try {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, 'db-store.mjs'), 'utf8')
    // 锚点不依赖 BEGIN 写法（① 修后 BEGIN 行会变），只钉 hardDeleteOne 的事务体开头。
    // purgeByStatus 的循环体形态不同（for + row.id），此锚点唯一。
    const FROM = "    try {\n      if (ftsTable) removeFtsRowSafe(d, table, id, row)"
    const TO = "    try {\n" +
      "      // 注入「将来的调用形态」：在直接 BEGIN 的事务体内取只读快照\n" +
      "      withReadSnapshot((wd) => { void wd.prepare('SELECT COUNT(*) c FROM logs').get() })\n" +
      "      if (ftsTable) removeFtsRowSafe(d, table, id, row)"
    const n = src.split(FROM).length - 1
    check('② 注入锚点唯一（不唯一 = 源码漂移，注入无效）', n === 1, `实际匹配 ${n} 处`)
    if (n === 1) {
      const dir = path.join(tmpRoot, 'm')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'db-store.mjs'), src.replace(FROM, TO), 'utf8')
      for (const f of ['db-schema.mjs', 'scope-delete.mjs']) {
        fs.copyFileSync(path.join(PLUGIN_DIR, f), path.join(dir, f))
      }
      const mut = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
      const store = mut.createDbStore(':memory:', {}, () => {})
      const db = store.open()
      db.prepare(
        "INSERT INTO logs (scope, topic, summary, keywords, text, status) VALUES" +
        " ('txn-nest', 'TxnNestTopic', 'TxnNestBody', '', 'TxnNestBody', 'stale')",
      ).run()
      const id = db.prepare('SELECT id FROM logs ORDER BY id DESC LIMIT 1').get().id
      let threw = null
      try { store.hardDeleteOne('logs', id) } catch (e) { threw = e }
      const msg = String(threw?.message ?? threw)
      check('② 注入后 hardDeleteOne 不抛错且行已删（旧代码：嵌套 BEGIN 必抛）',
        threw === null && db.prepare('SELECT id FROM logs WHERE id=?').get(id) === undefined,
        threw ? `抛错：${msg}` : '(行还在)')
      if (threw !== null) {
        check('② 旧代码抛的正是嵌套事务错误（证明红的原因就是本缺口）',
          msg.includes('within a transaction'), msg)
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

// ------------------------------------------- ③ 真实执行：事务失败后标记必须清干净
console.log('\n=== ③ 真实执行：事务中途失败回滚后，快照读与写事务照常可用 ===\n')
{
  const store = realCreateDbStore(':memory:', {}, () => {})
  const db = store.open()
  // 干净行（有 FTS 索引）→ hardDeleteOne 会真走到 removeFts + DELETE
  db.prepare(
    "INSERT INTO logs (scope, topic, summary, keywords, text, status) VALUES" +
    " ('txn-fail', 'TxnFailTopic', 'TxnFailBody', '', 'TxnFailBody', 'stale')",
  ).run()
  {
    const id = db.prepare('SELECT id FROM logs ORDER BY id DESC LIMIT 1').get().id
    syncFts(db, 'logs', id, db.prepare('SELECT * FROM logs WHERE id=?').get(id))
  }
  db.prepare(
    "INSERT INTO rules (scope, kind, topic, text, status) VALUES" +
    " ('txn-fail', 'pref', 'TxnFailRuleTopic', 'TxnFailRuleBody', 'active')",
  ).run()
  const ruleId = db.prepare('SELECT id FROM rules ORDER BY id DESC LIMIT 1').get().id

  // BEFORE DELETE 触发器让 hardDeleteOne 的事务在 DELETE 一步必炸
  db.exec(
    "CREATE TRIGGER txn_fail_guard BEFORE DELETE ON logs BEGIN" +
    " SELECT RAISE(ABORT, 'injected-delete-abort'); END",
  )
  const failId = db.prepare("SELECT id FROM logs WHERE status='stale'").get().id
  let threw = null
  try { store.hardDeleteOne('logs', failId) } catch (e) { threw = e }
  check('③ 前提：触发器让 hardDeleteOne 事务中途失败且已回滚',
    threw !== null && String(threw?.message ?? threw).includes('injected-delete-abort') &&
      db.prepare('SELECT id FROM logs WHERE id=?').get(failId) !== undefined,
    threw ? String(threw?.message ?? threw) : '(没抛 —— 触发器没生效，本段空转)')
  db.exec('DROP TRIGGER txn_fail_guard')

  // 回滚之后：withReadSnapshot 必须还能自己开 BEGIN（标记没被失败路径弄脏）
  let snap = null
  let snapThrew = null
  try { snap = store.snapshotScope('txn-fail') } catch (e) { snapThrew = e }
  check('③ 失败回滚后 withReadSnapshot 照常可用（旧/新代码都须绿）',
    snapThrew === null && snap?.scope === 'txn-fail' && snap.total.all === 2,
    snapThrew ? String(snapThrew?.message ?? snapThrew) : JSON.stringify(snap ?? null))

  // 更关键：withFtsTransaction 必须还能自己开 BEGIN 并真正提交 ——
  // 若异常路径漏清 inTransaction，这里会静默跳过 BEGIN/COMMIT，更新丢失。
  let upd = null
  let updThrew = null
  try { upd = store.updateText('rules', ruleId, 'TxnFailRuleBodyUpdated') } catch (e) { updThrew = e }
  const updated = db.prepare('SELECT text FROM rules WHERE id=?').get(ruleId)?.text
  check('③ 失败回滚后写事务照常可用且更新真的落库（防静默不提交）',
    updThrew === null && updated === 'TxnFailRuleBodyUpdated',
    updThrew ? String(updThrew?.message ?? updThrew) : `text=${JSON.stringify(updated)}`)
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
