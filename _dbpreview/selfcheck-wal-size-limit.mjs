/**
 * 回归：WAL 文件大小上限（`journal_size_limit`）—— 2026-12-11 新增。
 *
 * ## 守的缺口
 *
 * SQLite 的 autocheckpoint 是 **PASSIVE** 模式：每涨满 1000 页（约 4 MB）
 * 就把数据写回主库，但**文件本身不缩**。而本插件**从不在退出时 close**
 * （全仓只有 `rebindDbStore` 调 close），所以 SQLite 那条
 * 「最后一个连接关闭时 checkpoint 并删除 WAL」永远不会执行。
 *
 * 结果：WAL 文件永久停在**历史峰值**。2026-12-11 实测真实库：
 *
 *     37,957,592 字节里只有 686 帧有效（2.68 MB），
 *     其余 8,527 帧是上一代残留的废弃帧（33.50 MB）—— 纯占磁盘。
 *
 * 修法是在 `openMemoryDb()` 里设 `PRAGMA journal_size_limit`：
 * 让 SQLite 在**后续 checkpoint 完成后**把文件截到上限以内。
 * 不依赖关闭、不依赖重启 —— 全在运行中完成。
 *
 * ## 两个必须写进注释的实测细节（2026-12-11）
 *
 * ① **小事务写入不会让 WAL 超过 4 MB** —— 因为 autocheckpoint 每 1000 页
 *    就 PASSIVE 一次，文件被循环复用。所以「造 2000 行小事务」测不出
 *    limit 的作用（设不设都是 4.18 MB）。**必须用大事务才能撑高峰值**。
 *
 * ② **limit 不是立即截断** —— 大事务提交那一刻 WAL 仍是峰值（实测 19.70 MB），
 *    要等**下一次** checkpoint 才截（再写 1000 行后落回 4.00 MB）。
 *    也就是说它是「延迟回收」，不是「提交即缩」。
 *
 * ## 三段断言
 *
 *   ① 配置：`openMemoryDb()` 打开后 `journal_size_limit` == 4 MB
 *   ② 行为：大事务撑到约 20 MB + 后续小事务触发 checkpoint → WAL 落回 ≤ 4 MB 余量内
 *   ③ 反向验证：把 limit 改回 -1（等同「代码里没这行」）后，同样的写入
 *      让 WAL 停在 > 10 MB —— 证明 ② 测的是真东西，不是恒真断言
 *
 * ⚠️ 第 ③ 段是整个脚本的价值所在。没有它，② 可能因为任何原因变绿。
 *
 * 不需要 DSH 在跑；用临时库，不碰真实库。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openMemoryDb } from '../dsh-fatfishdream-memory/db-schema.mjs'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
)
const TMP = path.join(ROOT, '_dbpreview', 'tmp')
fs.mkdirSync(TMP, { recursive: true })

let pass = 0
let fail = 0
const check = (name, ok, detail) => {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${ok || !detail ? '' : '  ← ' + detail}`)
}

/** 期望上限：4 MB（与 SQLite 默认 autocheckpoint 阈值 1000 页同量级） */
const EXPECTED_LIMIT = 4194304
/** 大事务行数：5000 × 4 KB ≈ 20 MB 峰值（事务内不能 checkpoint） */
const BIG_ROWS = 5000
/** 后续小事务：20 批 × 50 行，用来触发「下一次」checkpoint，让 limit 生效 */
const SMALL_BATCH = 20
const SMALL_ROWS = 50

const MB = 1024 * 1024
const walSize = (dbPath) => {
  try {
    return fs.statSync(dbPath + '-wal').size
  } catch {
    return 0
  }
}

function freshDb(name) {
  const p = path.join(TMP, name)
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(p + suffix)
    } catch {
      /* 不存在就算了 */
    }
  }
  return p
}

/**
 * 制造一次「大事务把 WAL 撑高 + 后续小事务触发回收」的完整序列。
 *
 * 为什么必须是这个大事务：小事务下 autocheckpoint 会把 WAL 稳定在 1000 页，
 * 设不设 limit 都一样（实测都是 4.18 MB），根本测不出差异。
 * 只有大事务能在事务内绕过 checkpoint，把峰值顶到 20 MB。
 *
 * 返回 { peak, final }：峰值 = 大事务提交那一刻；final = 后续小事务跑完。
 */
function churn(db, dbPath) {
  const stmt = db.prepare('INSERT INTO archive(ts, scope, role, text) VALUES(?,?,?,?)')
  const ts = new Date().toISOString()
  const pad = 'x'.repeat(4000)

  // 大事务：一次性提交，期间无法 checkpoint → 峰值冲高
  db.exec('BEGIN')
  for (let i = 0; i < BIG_ROWS; i++) {
    stmt.run(ts, 'wal-bench', 'user', pad + 'big' + i)
  }
  db.exec('COMMIT')
  const peak = walSize(dbPath)

  // 后续小事务：触发 autocheckpoint，给 limit 一次生效机会
  for (let b = 0; b < SMALL_BATCH; b++) {
    db.exec('BEGIN')
    for (let i = 0; i < SMALL_ROWS; i++) {
      stmt.run(ts, 'wal-bench', 'user', pad + 'small' + b + '_' + i)
    }
    db.exec('COMMIT')
  }
  const final = walSize(dbPath)
  const rows = BIG_ROWS + SMALL_BATCH * SMALL_ROWS
  return { peak, final, rows }
}

console.log('=== ① openMemoryDb 打开后 journal_size_limit 必须是 4 MB ===\n')
const dbA = freshDb('wal-limit-a.db')
const a = openMemoryDb(DatabaseSync, dbA)
const gotLimit = a.prepare('PRAGMA journal_size_limit').get().journal_size_limit
check(
  `journal_size_limit = ${EXPECTED_LIMIT}（4 MB）`,
  Number(gotLimit) === EXPECTED_LIMIT,
  `实际 ${gotLimit}`,
)
// 前提：autocheckpoint 必须是默认的 1000 页，否则上限的量级没有依据
const autoCkpt = a.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint
check('wal_autocheckpoint = 1000（默认，未被意外改动）', Number(autoCkpt) === 1000, `实际 ${autoCkpt}`)

console.log('\n=== ② 大事务撑高 + 后续写入后，WAL 应落回 4 MB ===\n')
const ra = churn(a, dbA)
console.log(`  ${ra.rows} 行 · 大事务后峰值 ${(ra.peak / MB).toFixed(2)} MB · 后续写入后 ${(ra.final / MB).toFixed(2)} MB`)
check('峰值确实超过 10 MB（否则说明大事务没撑起来，本段无意义）', ra.peak > 10 * MB, `${(ra.peak / MB).toFixed(2)} MB`)
check('后续 checkpoint 后 WAL ≤ 4 MB + 1 MB 余量', ra.final <= EXPECTED_LIMIT + 1 * MB, `${(ra.final / MB).toFixed(2)} MB`)
check(
  '数据完整（行数对得上，说明「缩」不是靠丢数据换来的）',
  a.prepare('SELECT COUNT(*) c FROM archive').get().c === ra.rows,
  String(a.prepare('SELECT COUNT(*) c FROM archive').get().c),
)
a.close()

console.log('\n=== ③ 反向验证：去掉上限后必须停在峰值 ===\n')
console.log('  （若这一段也「很小」，说明 ② 是恒真断言，整个脚本空转）')
const dbB = freshDb('wal-limit-b.db')
const b = openMemoryDb(DatabaseSync, dbB)
// 覆盖掉 openMemoryDb 设的上限 —— 等价于「代码里没那行」
b.exec('PRAGMA journal_size_limit = -1;')
const overridden = b.prepare('PRAGMA journal_size_limit').get().journal_size_limit
check('已把 limit 改回 -1（自证变异生效）', Number(overridden) === -1, `实际 ${overridden}`)
const rb = churn(b, dbB)
console.log(`  ${rb.rows} 行 · 大事务后峰值 ${(rb.peak / MB).toFixed(2)} MB · 后续写入后 ${(rb.final / MB).toFixed(2)} MB`)
check(
  '无上限时 WAL 停在 > 10 MB（不会被收回）',
  rb.final > 10 * MB,
  `${(rb.final / MB).toFixed(2)} MB`,
)
check(
  '无上限时数据同样完整（膨胀不是丢数据造成的）',
  b.prepare('SELECT COUNT(*) c FROM archive').get().c === rb.rows,
  String(b.prepare('SELECT COUNT(*) c FROM archive').get().c),
)
b.close()

// 清理临时库
for (const name of ['wal-limit-a.db', 'wal-limit-b.db']) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(path.join(TMP, name + suffix))
    } catch {
      /* 忽略 */
    }
  }
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
