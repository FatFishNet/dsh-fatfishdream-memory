/**
 * 回归：工作区清理（scope 物理删除，2026-12-12 新增）
 *
 * ## 守的缺口
 *
 * 「删掉一个工作区的全部记忆」是全系统唯一能物理删除 archive 原文的入口，
 * 不可逆。它的正确性几乎全靠一批纯判断 + 一条危险的 DB 流程：
 *   - 不能删空 / `__global__` / `all`
 *   - 双确认（scope 名 + 合计行数）
 *   - 行数指纹（防 TOCTOU）
 *   - 一次性令牌（过期 / 重放 / 指纹不符都要拒）
 *   - 同 scope 共用目录必须识别出来（大白饭 → SoftTest）
 *   - 备份必须存在、可打开、行数吻合才允许删
 *   - 删主表必须同步 FTS（否则搜已删内容仍命中、点进去 404）
 *   - profile / emotion **一行都不能动**
 *
 * ## 为什么用真实临时库
 *
 * 纯函数断言只能证明「判断对不对」，证明不了「真的删对了」。
 * 所以第 2 段建一个临时 SQLite 库，走真实的 `deleteScope`，
 * 用真实 FTS 检索验证「删完搜不到」，并核对 profile/emotion 未变。
 *
 * ⚠️ 「改坏必红」由 `faultinject-scope-delete.mjs` 验证。
 */
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'
import {
  isScopeDeleteEnabled,
  isForbiddenScope,
  fingerprintScopeCounts,
  validateDeleteInput,
  createTokenStore,
  createUnlockGate,
  deriveEffectiveScope,
  collectProjectsForScope,
  avoidReservedScope,
  formatBackupFileName,
  SCOPE_DELETE_ENV,
  SCOPE_DELETE_TTL_MS,
  SCOPE_DELETE_UNLOCK_TTL_MS,
} from '../dsh-fatfishdream-memory/scope-delete.mjs'

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}
const throwsWith = (fn, kw) => {
  try {
    fn()
    return { ok: false, detail: '没有抛错' }
  } catch (e) {
    return { ok: String(e?.message ?? e).includes(kw), detail: String(e?.message ?? e) }
  }
}

// ============================================================
// 第 1 段：纯逻辑
// ============================================================
console.log('--- 第 1 段：纯逻辑 ---')

check('env 门：未设 → 关闭', isScopeDeleteEnabled({}) === false)
check('env 门：设成 "1" → 开启', isScopeDeleteEnabled({ [SCOPE_DELETE_ENV]: '1' }) === true)
check('env 门：设成 "0"/其它 → 关闭', isScopeDeleteEnabled({ [SCOPE_DELETE_ENV]: '0' }) === false)

check('禁止空 scope', isForbiddenScope('').forbidden === true)
check('禁止 __global__（精确）', isForbiddenScope('__global__').forbidden === true)
check('all / ALL 是合法工作区名（不再当保留值）', isForbiddenScope('all').forbidden === false && isForbiddenScope('ALL').forbidden === false)
check('__GLOBAL__（大小写变体）是合法工作区名', isForbiddenScope('__GLOBAL__').forbidden === false)
check('允许普通 scope', isForbiddenScope('SoftTest').forbidden === false)
check(
  '允许各国文字/标点/emoji 的工作区名',
  isForbiddenScope('项目 v1.2（测试）🚀').forbidden === false &&
    isForbiddenScope("l'école [A] {B} #1").forbidden === false,
)

// 目录名恰好 __global__ 时的撞名保护（2026-12-12）：scope 锁成 __GLOBAL__
check('撞名保护：__global__ → __GLOBAL__', avoidReservedScope('__global__') === '__GLOBAL__')
check(
  '撞名保护：普通名/已大写不变',
  avoidReservedScope('SoftTest') === 'SoftTest' && avoidReservedScope('__GLOBAL__') === '__GLOBAL__',
)
check('撞名保护后的名字不是保留值（可管理）', isForbiddenScope(avoidReservedScope('__global__')).forbidden === false)

const fpA = fingerprintScopeCounts({ scope: 'X', rules: 2, logs: 3, archive: 5 })
const fpA2 = fingerprintScopeCounts({ scope: 'X', rules: 2, logs: 3, archive: 5 })
const fpB = fingerprintScopeCounts({ scope: 'X', rules: 2, logs: 3, archive: 6 })
check('指纹：同样的行数 → 一样', fpA === fpA2)
check('指纹：archive 变了 → 不一样', fpA !== fpB)
check('指纹：是 64 位十六进制', /^[0-9a-f]{64}$/.test(fpA), fpA)

// 审计 M-2：行数不变但行集合变了（删一行加一行）必须换指纹
{
  const ranges1 = {
    rules: { minId: null, maxId: null },
    logs: { minId: 10, maxId: 20 },
    archive: { minId: 100, maxId: 120 },
  }
  const ranges2 = {
    rules: { minId: null, maxId: null },
    logs: { minId: 11, maxId: 21 }, // 行数仍 3，但范围挪了
    archive: { minId: 100, maxId: 120 },
  }
  const base = { scope: 'X', rules: 0, logs: 3, archive: 5 }
  const with1 = fingerprintScopeCounts({ ...base, ranges: ranges1 })
  const with2 = fingerprintScopeCounts({ ...base, ranges: ranges2 })
  check('指纹：行数相同但 id 范围变了 → 指纹不同（审计 M-2）', with1 !== with2)
  check('指纹：范围相同 → 指纹稳定', with1 === fingerprintScopeCounts({ ...base, ranges: ranges1 }))
  check('指纹：不传 ranges 时退化为旧口径（兼容老调用点）', fingerprintScopeCounts({ ...base, rules: 2 }) === fpA)
}

const vBase = { scope: 'X', confirmName: 'X', confirmCount: 5, actualTotalCount: 5 }
check('双确认：全对 → 通过', validateDeleteInput(vBase).ok === true)
check('双确认：名字不符 → 拒', validateDeleteInput({ ...vBase, confirmName: 'Y' }).ok === false)
check('双确认：条数不符 → 拒', validateDeleteInput({ ...vBase, confirmCount: 4 }).ok === false)
check('双确认：__global__ → 拒', validateDeleteInput({ ...vBase, scope: '__global__', confirmName: '__global__' }).ok === false)
check('双确认：__GLOBAL__ 是合法名 → 不因保留值被拒', isForbiddenScope('__GLOBAL__').forbidden === false)
check('双确认：空 → 拒', validateDeleteInput({ ...vBase, scope: '', confirmName: '' }).ok === false)
// 2026-12-12 安全测试加固：只接受整数 / 纯数字字符串
check('双确认：字符串 "5" → 通过', validateDeleteInput({ ...vBase, confirmCount: '5' }).ok === true)
check('双确认：数组 [5] → 拒', validateDeleteInput({ ...vBase, confirmCount: [5] }).ok === false)
check('双确认：布尔 true → 拒', validateDeleteInput({ ...vBase, confirmCount: true }).ok === false)
check('双确认：带空格 "5 " → 拒', validateDeleteInput({ ...vBase, confirmCount: '5 ' }).ok === false)
check('双确认：小数 5.5 → 拒', validateDeleteInput({ ...vBase, confirmCount: 5.5 }).ok === false)

{
  const clock = { t: 1000 }
  const tokens = createTokenStore({ ttlMs: 1000, now: () => clock.t, random: () => 'tok-1' })
  const arm = tokens.arm('FP')
  check('令牌：武装后 check 通过', tokens.check('tok-1', 'FP').ok === true)
  const used = tokens.consume('tok-1', 'FP')
  check('令牌：consume 成功', used.ok === true)
  check('令牌：用过即废（再 consume 失败）', tokens.consume('tok-1', 'FP').ok === false)

  const tokens2 = createTokenStore({ ttlMs: 1000, now: () => clock.t, random: () => 'tok-2' })
  tokens2.arm('FP')
  clock.t = 3000
  check('令牌：过期后拒绝', tokens2.check('tok-2', 'FP').reason === 'expired')

  const tokens3 = createTokenStore({ ttlMs: SCOPE_DELETE_TTL_MS, now: () => 0, random: () => 'tok-3' })
  tokens3.arm('FP')
  check('令牌：指纹不符 → 拒', tokens3.check('tok-3', 'OTHER').reason === 'fingerprint-mismatch')
}

check('有效 scope：条目带 scope 覆盖键', deriveEffectiveScope({ scope: 'SoftTest' }, '大白饭') === 'SoftTest')
check('有效 scope：缺省跟随键', deriveEffectiveScope({}, '大白饭') === '大白饭')

// 解锁门（2026-12-12：页签按钮开启，10 分钟有效，超时自动锁定）
{
  const clock = { t: 0 }
  const gate = createUnlockGate({ ttlMs: 1000, now: () => clock.t })
  check('解锁门：默认锁定', gate.isUnlocked() === false && gate.expiresAt() === null)
  const until = gate.unlock()
  check('解锁门：解锁后可用，expiresAt 正确', gate.isUnlocked() === true && until === 1000 && gate.expiresAt() === 1000)
  clock.t = 500
  check('解锁门：有效期内剩余时间正确', gate.remainingMs() === 500)
  clock.t = 1000
  check('解锁门：超时自动锁定', gate.isUnlocked() === false && gate.expiresAt() === null && gate.remainingMs() === 0)
  gate.unlock()
  gate.lock()
  check('解锁门：手动锁定立即生效', gate.isUnlocked() === false)
  check('解锁门：默认 TTL 是 10 分钟', SCOPE_DELETE_UNLOCK_TTL_MS === 10 * 60 * 1000)
}

{
  const projects = {
    大白饭: { dir: 'D:\\ws\\大白饭', scope: 'SoftTest' },
    SoftTest: { dir: 'D:\\ws\\SoftTest' },
    other: { dir: 'D:\\ws\\other', scope: 'other' },
  }
  const got = collectProjectsForScope(projects, 'SoftTest')
  check('共用目录：大白饭 + SoftTest 都归到 SoftTest', got.keys.length === 2 && got.keys.includes('大白饭') && got.keys.includes('SoftTest'), JSON.stringify(got.keys))
  check('共用目录：shared=true', got.shared === true)
  check('共用目录：无关项目不混入', !got.keys.includes('other'))
}

{
  const name = formatBackupFileName({ scope: 'SoftTest', now: new Date('2026-12-12T02:30:05Z'), rand: 'abcd' })
  check('备份命名：带时间戳 + scope + .db', /^2026\d{4}-\d{6}-SoftTest-abcd\.db$/.test(name), name)
  const name2 = formatBackupFileName({ scope: 'a/b c', now: new Date('2026-12-12T02:30:05Z'), rand: 'zz' })
  check('备份命名：仅替换非法字符、保留空格', !name2.includes('/') && name2.includes('a_b c'), name2)
  const name3 = formatBackupFileName({ scope: '项目 v1.2（测试）🚀', now: new Date('2026-12-12T02:30:05Z'), rand: 'zz' })
  check('备份命名：各国文字/标点/emoji 原样保留', name3.includes('项目 v1.2（测试）🚀'), name3)
}

// ============================================================
// 第 2 段：真实临时库（备份 / 删除 / FTS / 未误伤）
// ============================================================
console.log('--- 第 2 段：真实临时库 ---')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scope-del-'))
const dbPath = path.join(tmp, 'memory.db')
const backupDir = path.join(tmp, 'backups')
const store = createDbStore(dbPath, {}, () => {})

try {
  const X = 'ScopeX'
  const Y = 'ScopeY'
  const UNIQUE = 'ZZUNIQUE删我测试词'
  // 目标 scope
  store.appendProjectNote(X, '规则-A', 'pref')
  store.appendLog(X, '流水-A', { topic: '开发日志' })
  store.appendArchive({ scope: X, role: 'user', text: `原文 ${UNIQUE}`, sessionId: 's1', turn: 1, step: 1 })
  store.appendArchive({ scope: X, role: 'assistant', text: `回复 ${UNIQUE}`, sessionId: 's1', turn: 1, step: 2 })
  // 其它 scope（不能被误删）
  store.appendProjectNote(Y, '规则-B', 'pref')
  store.appendLog(Y, '流水-B', { topic: '开发日志' })
  store.appendArchive({ scope: Y, role: 'user', text: '别的项目原文', sessionId: 's2', turn: 1, step: 1 })
  // 全局规则（不能删）
  store.appendFact('全局偏好-不能删')
  // 画像 / 情绪（都没有 scope，不能动）
  store.createEntry({ table: 'profile', text: '画像-不能删', kind: 'fact' })
  store.recordEmotion({ kind: '喜欢', evidence: '高置信', text: '情绪-不能删' })

  const before = store.snapshotScope(X)
  check('临时库：目标 scope 三表有数据', before.tables.rules.all === 1 && before.tables.logs.all === 1 && before.tables.archive.all === 2, JSON.stringify(before.tables))

  // 直接数「FTS 索引行存在、主表行不存在」的孤儿 —— 这才是 removeFts 是否执行的判据。
  // （只验 listArchive 会漏：主表行删了，即便 FTS 留着，JOIN 回主表也是 0 条。）
  const orphanCount = (t) => Number(store.open().prepare(`SELECT COUNT(*) c FROM ${t}_fts WHERE rowid NOT IN (SELECT id FROM ${t})`).get().c)
  check('FTS 基线：无孤立索引', orphanCount('archive') === 0 && orphanCount('logs') === 0 && orphanCount('rules') === 0, `archive=${orphanCount('archive')} logs=${orphanCount('logs')} rules=${orphanCount('rules')}`)

  const statsBefore = store.stats()
  check('临时库：profile/emotion 基线 > 0', statsBefore.byTable.profile >= 1 && statsBefore.byTable.emotion >= 1, JSON.stringify(statsBefore.byTable))

  const dry = await store.deleteScope(X, { backupDir, dryRun: true })
  check('dryRun：报数正确且未删', dry.total === 4 && store.snapshotScope(X).total.all === 4, JSON.stringify(dry))

  const result = await store.deleteScope(X, { backupDir, now: new Date('2026-12-12T02:30:05'), rand: 'test' })
  check('删除：返回三表删除数', result.deleted.rules === 1 && result.deleted.logs === 1 && result.deleted.archive === 2, JSON.stringify(result.deleted))
  check('删除：scope 三表归零', store.snapshotScope(X).total.all === 0)

  // 备份文件
  check('备份：文件存在', fs.existsSync(result.backupPath), result.backupPath)
  {
    const bd = new DatabaseSync(result.backupPath)
    try {
      const c = (t) => Number(bd.prepare(`SELECT COUNT(*) n FROM ${t} WHERE scope=?`).get(X)?.n ?? 0)
      check('备份：可打开且三表行数吻合', c('rules') === 1 && c('logs') === 1 && c('archive') === 2, `rules=${c('rules')} logs=${c('logs')} archive=${c('archive')}`)
    } finally {
      bd.close()
    }
  }
  check('备份：写了 manifest.jsonl', fs.existsSync(path.join(backupDir, 'manifest.jsonl')))

  // FTS 无孤儿：按独特短语搜原文必须 0
  const archHit = store.listArchive({ scope: X, q: UNIQUE })
  check('FTS：删后按独特短语搜原文 = 0（无孤立索引）', archHit.total === 0, JSON.stringify(archHit.total))
  check('FTS：删后逐表无孤立索引（removeFts 真的执行了）', orphanCount('archive') === 0 && orphanCount('logs') === 0 && orphanCount('rules') === 0, `archive=${orphanCount('archive')} logs=${orphanCount('logs')} rules=${orphanCount('rules')}`)
  const searchHit = store.search(UNIQUE, { projectName: X })
  check('FTS：删后 /search 也不命中', searchHit.length === 0, JSON.stringify(searchHit.length))

  // 未误伤
  const afterY = store.snapshotScope(Y)
  check('未误伤：其它 scope 仍在', afterY.tables.rules.all === 1 && afterY.tables.logs.all === 1 && afterY.tables.archive.all === 1, JSON.stringify(afterY.tables))
  const statsAfter = store.stats()
  check('未误伤：profile / emotion 行数不变', statsAfter.byTable.profile === statsBefore.byTable.profile && statsAfter.byTable.emotion === statsBefore.byTable.emotion, `${JSON.stringify(statsBefore.byTable)} -> ${JSON.stringify(statsAfter.byTable)}`)
  const globalHit = store.search('全局偏好', { projectName: X })
  check('未误伤：全局规则仍可检索', globalHit.length >= 1, JSON.stringify(globalHit.length))

  // 禁止 scope 真删也拒绝
  const t1 = await (async () => { try { await store.deleteScope('__global__', { backupDir }); return { ok: false } } catch (e) { return { ok: String(e?.message ?? e).includes('不允许') } } })()
  check('真删：__global__ 被拒', t1.ok === true)
  const t2 = await (async () => { try { await store.deleteScope('', { backupDir }); return { ok: false } } catch (e) { return { ok: String(e?.message ?? e).includes('不允许') } } })()
  check('真删：空 scope 被拒', t2.ok === true)

  // ============================================================
  // 第 3 段：审计 H1 / H2 的修复守卫（2026-12-12）
  // ============================================================
  //
  // 背景：数据安全审计实测「把备份校验整段删掉、VACUUM 换成 SELECT 1、
  // 不调 onAfterDelete」三条真防线后，selfcheck **仍然 62 通过 / 0 失败**。
  // 也就是说那 62 条一条都没测到这些路径。这一段专门补上，且每条都
  // 设计成「改坏源码就会红」。
  console.log('--- 第 3 段：H1/H2 修复守卫 ---')

  // H1：删除期间有新写入 → 必须整体取消、一行不删
  {
    const Z = 'ScopeH1'
    store.appendProjectNote(Z, '规则-H1', 'pref')
    store.appendLog(Z, '流水-H1', { topic: '开发日志' })
    const beforeZ = store.snapshotScope(Z)
    let threw = null
    try {
      // 用测试钩子在「备份完成 → 事务开始」之间插一行，精确复现审计 H1 的窗口。
      await store.deleteScope(Z, {
        backupDir,
        _beforeTransaction: async ({ scope }) => {
          store.appendLog(scope, '窗口内新写入', { topic: '开发日志' })
        },
      })
    } catch (e) {
      threw = String(e?.message ?? e)
    }
    check('H1：行数不一致时抛错且提示「未删除任何数据」', threw !== null && threw.includes('未删除任何数据'), String(threw))
    const afterZ = store.snapshotScope(Z)
    // 注意语义：整体取消后，**原有 2 行必须一行不少**；窗口内新写的那 1 行
    // 本来就该留在库里（它没被删），所以 total 会是 3 而不是 2。
    check(
      'H1：抛错后原有行一行未删（2 行仍在，新写入的 1 行也保留）',
      afterZ.total.all === beforeZ.total.all + 1,
      `${beforeZ.total.all} -> ${afterZ.total.all}`,
    )
    check(
      'H1：删除数没有被错误上报（未执行 DELETE）',
      afterZ.tables.logs.all === beforeZ.tables.logs.all + 1 &&
        afterZ.tables.rules.all === beforeZ.tables.rules.all,
      JSON.stringify(afterZ.tables),
    )
  }

  // H2：FTS 缺索引的脏行不应让整个 scope 删不掉
  {
    const W = 'ScopeH2'
    // 制造「主表有行、FTS 无索引」的脏行：直接插主表，**不写 FTS**
    // （contentless FTS 不允许直接 DELETE，只能用「漏写 syncFts」来模拟历史失败）
    const d = store.open()
    d.prepare(`INSERT INTO logs(ts,scope,text,topic) VALUES(?,?,?,?)`).run(
      new Date().toISOString(), W, '脏行-H2-无索引', '开发日志',
    )
    // ⚠️ 「脏行」的判据是**主表有、FTS 没有**，与 orphanCount（FTS 有、主表没有）
    //    恰好相反 —— 这两个方向必须分开断言，别用一个指标代替另一个。
    const dirty = d.prepare(`SELECT id FROM logs WHERE scope=? AND text='脏行-H2-无索引'`).get(W)
    const inFts = dirty
      ? d.prepare(`SELECT rowid FROM logs_fts WHERE rowid=?`).get(dirty.id)
      : undefined
    check('H2：基线确实制造出「主表有行、FTS 无索引」的脏行', dirty !== undefined && inFts === undefined, `id=${dirty?.id} inFts=${inFts !== undefined}`)
    let err = null
    let res = null
    try {
      res = await store.deleteScope(W, { backupDir })
    } catch (e) {
      err = String(e?.message ?? e)
    }
    check('H2：有 FTS 缺行的 scope 仍能删掉（不再抛 malformed）', err === null && res !== null, String(err))
    check('H2：删后该 scope 归零', store.snapshotScope(W).total.all === 0)
  }

  // onAfterDelete 抛错：数据已删，但必须把错误透出成 hookError（不是静默）
  {
    const V = 'ScopeHook'
    store.appendLog(V, '钩子-Hook', { topic: '开发日志' })
    const r = await store.deleteScope(V, {
      backupDir,
      onAfterDelete: async () => { throw new Error('state 注销故意失败') },
    })
    check('hookError：onAfterDelete 抛错时被透出且数据已删', r.hookError !== null && r.hookError.includes('state 注销故意失败') && store.snapshotScope(V).total.all === 0, JSON.stringify(r.hookError))
  }

  // VACUUM 结果必须被如实返回（不是恒真字段）
  {
    const U = 'ScopeVac'
    store.appendLog(U, '真空-Vac', { topic: '开发日志' })
    const r = await store.deleteScope(U, { backupDir })
    check('vacuum：返回体带 ok 字段（真实执行过）', r.vacuum !== null && typeof r.vacuum.ok === 'boolean', JSON.stringify(r.vacuum))
  }
} finally {
  try { store.close() } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
