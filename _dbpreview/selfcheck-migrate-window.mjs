/**
 * 待办 B 的回归：迁移窗口内的写，切库后必须出现在**新库**（2026-12-03 新增）。
 *
 * ## 这个脚本要守的那个 bug
 *
 * `/api/dsh-memory/root/move` 的真实顺序里有一段窗口：
 *
 *     migrateRoot()    → L3603 VACUUM INTO 把旧库定格成新库快照
 *       … copyTree 各项目 / logs / 根级目录（本机实测 0.35 秒起）
 *     rebindDbStore()  → 在**路由层**，migrateRoot 返回之后才执行
 *
 * 期间 `dbStore` 仍闭着**旧库**路径，于是写只落旧库；切库后新库是旧快照，
 * 那几条**不在新库**。丢得最狠的是 `archive` 原文层 —— 不可再生。
 *
 * ## 为什么不能用「测试全绿」当证据
 *
 * 本项目栽过好几次「测试守着的东西，和我说它守着的东西不是同一个」。
 * 所以本脚本**自带反向验证**（第 4 段）：把重放账清空模拟「修复前」的行为，
 * 断言**必须变红**。如果那一段也绿，说明前面的断言根本没测到点上，
 * 整个脚本就是空转 —— 那会让 FAIL 计数变成 3 而报告里一片绿。
 *
 * ## 覆盖
 *
 *   ① 窗口内写 → 切库 → **新库里有**（主症）
 *   ② 窗口外写 → 照常直写，不进重放账（不能把正常路径也拦了）
 *   ③ 迁移失败 → 丢弃重放账，数据仍在旧库（不能把「可救」变成「丢」）
 *   ④ 反向验证：关掉重放 → ① 必须变红
 *   ⑤ 关窗标志必须复位（否则此后所有写都只记账不重放 = 更糟的静默丢写）
 *
 * ⚠️ 全部在临时目录里跑，不碰真实记忆根。
 * 与 `selfcheck-migrate-root.mjs` 同一手法：先把 USERPROFILE 指到临时目录，
 * 再动态 import 插件 —— 否则 `writePointer` 会覆盖用户真实的记忆根指针。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-migwin-'))

// ⚠️ 必须在 import 插件之前改：指针文件路径由 homedir() 现算。
process.env.USERPROFILE = path.join(TMP, 'home')
process.env.HOME = process.env.USERPROFILE
fs.mkdirSync(process.env.USERPROFILE, { recursive: true })

const { createStore } = await import('../dsh-fatfishdream-memory/index.js')
const { openMemoryDb } = await import('../dsh-fatfishdream-memory/db-schema.mjs')
const { createDbStore } = await import('../dsh-fatfishdream-memory/db-store.mjs')
const { DatabaseSync } = await import('node:sqlite')

/**
 * 建一个**真的** db-store 句柄，指向指定库文件。
 *
 * 为什么不用 mock：本脚本要守的正是「写进去、切库、还在不在」，
 * mock 一个假 store 等于把被测对象替换掉，绿了也说明不了任何事。
 */
function openStore(dbFile) {
  const s = createDbStore(dbFile, { factsBytes: 8000, projectBytes: 4096, policyBytes: 8000 }, () => {})
  s.open()
  return s
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const INDEX = fs.readFileSync(path.join(HERE, '../dsh-fatfishdream-memory/index.js'), 'utf8')

/** 造一个「像真的」记忆根 */
function makeRoot(dir) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'policy.md'), '## 规则\n- 测试\n', 'utf8')
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({ version: 2, lastConsolidate: null, projects: {} }, null, 2) + '\n',
    'utf8',
  )
  const db = openMemoryDb(DatabaseSync, path.join(dir, 'memory.db'))
  db.prepare(`INSERT INTO logs(scope,ts,topic,text,status,writer) VALUES(?,?,?,?,?,?)`).run(
    'seed', '2026-12-03T00:00:00.000Z', '开发日志', '种子流水', 'active', 'model',
  )
  db.close()
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'logs', '2026-12-03.log'), '[x] 一行\n', 'utf8')
  return dir
}

/**
 * 数某张表里某个 scope 的行数。
 *
 * ⚠️ `emotion` 表**没有 scope 列**（实测 schema：
 * `id, ts, cls, quote, evidence, confidence, score, text, status, review, review_note, writer`）。
 * 第一版这里无条件拼 `WHERE scope=?`，跑起来直接
 * `no such column: scope`（2026-12-03 实撞）。
 * 情绪是全局的，不按项目隔离 —— 所以按 `quote` 精确匹配。
 */
function countRows(dbFile, table, match) {
  const db = openMemoryDb(DatabaseSync, dbFile)
  try {
    if (table === 'emotion') {
      return db.prepare(`SELECT COUNT(*) c FROM emotion WHERE quote=?`).get(match).c
    }
    return db.prepare(`SELECT COUNT(*) c FROM ${table} WHERE scope=?`).get(match).c
  } finally {
    db.close()
  }
}

/** 取某张表里某个 scope 的所有 text */
function textsOf(dbFile, table, scope) {
  const db = openMemoryDb(DatabaseSync, dbFile)
  try {
    return db.prepare(`SELECT text FROM ${table} WHERE scope=? ORDER BY id`).all(scope).map((r) => r.text)
  } finally {
    db.close()
  }
}

try {
  // ============================================================
  console.log('\n=== 1. 窗口内的写，切库后必须出现在新库 ===\n')
  {
    const src = makeRoot(path.join(TMP, 'win-src'))
    const dst = path.join(TMP, 'win-dst')
    const store = createStore({ root: src })

    // 窗口内 dbStore 仍指向**旧库**（这正是不一致来源）。
    const oldDb = openStore(path.join(src, 'memory.db'))

    await store.migrateRoot(dst, () => {})

    check('createStore 暴露了窗口测试钩子', typeof store.__testWindow === 'object', String(typeof store.__testWindow))

    const w = store.__testWindow
    w.begin()
    w.writeLog(oldDb, 'proj-x', '窗口内的一条流水')
    w.writeArchive(oldDb, { scope: 'proj-x', role: 'user', text: '窗口内的一条原文' })
    w.writeEmotion(oldDb, { kind: '开心', evidence: '测试', text: '窗口内的一条情绪' })
    check('窗口内记了 3 条重放账', w.pending() === 3, `实际 ${w.pending()}`)

    // 切库：真实代码里 rebindDbStore 会 close 旧句柄并新建新句柄
    oldDb.close()
    const newDb = openStore(path.join(dst, 'memory.db'))
    const rep = w.end(newDb, true)
    check('重放成功 3 条', rep.replayed === 3, JSON.stringify(rep))
    check('重放失败 0 条', rep.failed === 0, JSON.stringify(rep))
    check('重放账已清空', w.pending() === 0, `实际 ${w.pending()}`)
    newDb.close()

    // ★ 主症断言：新库里必须有这三条
    const nd = path.join(dst, 'memory.db')
    check('新库里有那条流水', textsOf(nd, 'logs', 'proj-x').includes('窗口内的一条流水'),
      JSON.stringify(textsOf(nd, 'logs', 'proj-x')))
    check('新库里有那条原文', textsOf(nd, 'archive', 'proj-x').includes('窗口内的一条原文'),
      JSON.stringify(textsOf(nd, 'archive', 'proj-x')))
    check('新库里有那条情绪', countRows(nd, 'emotion', '窗口内的一条情绪') === 1,
      `匹配行数 ${countRows(nd, 'emotion', '窗口内的一条情绪')}`)

    // 旧库也还在（写穿策略：窗口内那条先落旧库）
    check('旧库里同样有那条流水（写穿，崩溃也不丢）',
      textsOf(path.join(src, 'memory.db'), 'logs', 'proj-x').includes('窗口内的一条流水'))
  }

  // ============================================================
  console.log('\n=== 2. 窗口外的写不受影响（不能把正常路径也拦了）===\n')
  {
    const src = makeRoot(path.join(TMP, 'nowin-src'))
    const store = createStore({ root: src })
    const w = store.__testWindow
    check('未开窗时 pending 为 0', w.pending() === 0, `实际 ${w.pending()}`)
    check('未开窗时 note 返回 false', w.note('log', { scope: 'p', text: 'x', opts: {} }) === false)
    check('未开窗时不记账', w.pending() === 0, `实际 ${w.pending()}`)
    check('未开窗时 end 不抛错且 discard 为 0', w.end(undefined, true).discarded === 0)
  }

  // ============================================================
  console.log('\n=== 3. 迁移失败：丢弃重放账，数据仍在旧库（不是丢数据）===\n')
  {
    const src = makeRoot(path.join(TMP, 'fail-src'))
    const store = createStore({ root: src })
    const db = openStore(path.join(src, 'memory.db'))
    const w = store.__testWindow
    w.begin()
    w.writeLog(db, 'proj-y', '失败前的一条流水')
    check('窗口内记了 1 条', w.pending() === 1, `实际 ${w.pending()}`)

    const rep = w.end(db, false) // false = 迁移失败
    check('失败路径丢弃 1 条', rep.discarded === 1, JSON.stringify(rep))
    check('失败路径不重放', rep.replayed === 0, JSON.stringify(rep))
    check('重放账已清空', w.pending() === 0)
    db.close()

    // ★ 关键：数据不能因为「丢弃重放账」而消失 —— 它在旧库里
    check('旧库里仍有那条流水（丢弃重放账 ≠ 丢数据）',
      textsOf(path.join(src, 'memory.db'), 'logs', 'proj-y').includes('失败前的一条流水'),
      JSON.stringify(textsOf(path.join(src, 'memory.db'), 'logs', 'proj-y')))
  }

  // ============================================================
  console.log('\n=== 4. 反向验证：关掉重放，第 1 段必须变红 ===\n')
  //
  // 这一段是**整个脚本的价值所在**。没有它，前面三段绿了也可能什么都没测到。
  // 做法：走同一条路径，但把重放关掉（模拟修复前），断言新库里**没有**那几条。
  // 如果这里出现「有」，说明 ① 的绿是假的。
  {
    const src = makeRoot(path.join(TMP, 'rev-src'))
    const dst = path.join(TMP, 'rev-dst')
    const store = createStore({ root: src })
    const oldDb = openStore(path.join(src, 'memory.db'))
    await store.migrateRoot(dst, () => {})

    const w = store.__testWindow
    w.begin()
    w.writeLog(oldDb, 'proj-z', '模拟修复前：这条不该出现在新库')
    // 不走 end()，直接丢弃重放账 —— 这正是修复前的行为
    w.discard()
    oldDb.close()

    const nd = path.join(dst, 'memory.db')
    const inNew = textsOf(nd, 'logs', 'proj-z')
    check(
      '★ 反向：不重放时新库里确实没有这条（证明第 1 段测的是真东西）',
      !inNew.includes('模拟修复前：这条不该出现在新库'),
      `新库内容：${JSON.stringify(inNew)}`,
    )
    check(
      '★ 反向：但它仍在旧库里 —— 这就是修复前那个 bug 的真实形状',
      textsOf(path.join(src, 'memory.db'), 'logs', 'proj-z').includes('模拟修复前：这条不该出现在新库'),
    )
  }

  // ============================================================
  console.log('\n=== 5. 关窗后标志必须复位（否则是更糟的静默丢写）===\n')
  {
    const src = makeRoot(path.join(TMP, 'reset-src'))
    const store = createStore({ root: src })
    const db = openStore(path.join(src, 'memory.db'))
    const w = store.__testWindow
    w.begin()
    check('开窗后标志为 true', w.isOpen() === true)
    w.end(db, true)
    check('关窗后标志回到 false', w.isOpen() === false,
      '若仍为 true，此后所有写都只记账不重放 —— 比原 bug 更糟')
    check('关窗后再 note 返回 false', w.note('log', { scope: 'p', text: 'y', opts: {} }) === false)

    // 重复关窗不能抛错（catch 走过两次是可能的）
    let threw = null
    try { w.end(db, true) } catch (e) { threw = e }
    check('重复关窗不抛错（必须有 migrate-window-close-without-open 留痕）', threw === null,
      String(threw?.message ?? ''))
    db.close()
  }

  // ============================================================
  console.log('\n=== 6. 源码级：四个写入点都挂了 note，路由用了 finally ===\n')
  {
    const lines = INDEX.split('\n')
    // ⚠️ 数的是**生产代码里的调用**，不是所有出现。
    // 第一版直接数 `noteMigrateWindowWrite(`，得出 9 —— 因为还有：
    //   1 个函数定义 + 测试钩子里的 3 个 + 钩子里的 note 转发 1 个。
    // 只看**缩进 ≥4 且不在 `__testWindow` 段内**的调用，才不会把钩子算进来。
    const testStart = lines.findIndex((l) => /__testWindow:\s*\{/.test(l))
    const testEnd = testStart < 0 ? -1 : lines.findIndex((l, i) => i > testStart && /^\s{4}\},?\s*$/.test(l))
    const prodCalls = lines
      .map((l, i) => ({ l, no: i + 1 }))
      .filter((x) => /^\s{10,}noteMigrateWindowWrite\(/.test(x.l))
      .filter((x) => !(testStart >= 0 && x.no - 1 >= testStart && (testEnd < 0 || x.no - 1 <= testEnd)))
    // A03 起多两个缓冲写点：标记通道 log、/memory append（共 6 个）。
    check('六个生产写入点都调用了 noteMigrateWindowWrite', prodCalls.length === 6,
      `实际 ${prodCalls.length}：${prodCalls.map((x) => 'L' + x.no).join(', ')}`)

    check('路由里有 beginMigrateWindow', /beginMigrateWindow\(\)/.test(INDEX))
    check('路由里关窗在 finally 中', /finally\s*\{[\s\S]{0,600}?endMigrateWindow\(/.test(INDEX),
      '否则抛错时窗口永不关闭 → 此后所有写只记账不重放')

    // ⚠️ 这条第一版写成 `rebindDbStore(...) [\s\S]{0,300}? endMigrateWindow(`，
    // 实测失败 —— 不是因为顺序错，而是中间隔着一整段注释（约 400+ 字符）。
    // 放宽到 1200 并**逐行**判位置差，比放宽模糊匹配更能说明问题。
    // A03：rebind 移进 migrateRoot 的提交段钩子（`rebind: (nextRoot) => …`），
    // 不再是路由里 `rebindDbStore(migrateResult.root)` 那一行。
    const rebindLine = lines.findIndex((l) => /rebindDbStore\(nextRoot\)/.test(l))
    // ⚠️ 这个锚点被抢了三次，全记下来免得下一个人重踩：
    //   ① 找 `endMigrateWindow(`        → 命中模块级**定义**行（形参也叫 dbStore）
    //   ② 加「非 function 行」过滤      → 命中测试钩子的 `end: (db, success) => …`
    //   ③ 只要 `endMigrateWindow(dbStore,` → **又命中定义行**，因为它的
    //      形参正是 `(dbStore, success)`。三次都报「顺序反了」，而代码是对的。
    //
    // 判据改成**从 rebind 之后开始找**（本断言问的本来就是「后面有没有」），
    // 这样根本不需要区分定义与调用 —— 前 519 行压根不参与。
    const endLine = rebindLine < 0
      ? -1
      : lines.findIndex((l, i) => i > rebindLine && /endMigrateWindow\(dbStore\s*,/.test(l))
    check('能定位 rebind 与关窗两行', rebindLine >= 0 && endLine >= 0,
      `rebind=${rebindLine + 1}, end=${endLine + 1}`)
    check(
      '关窗在 rebind 之后（replay 必须往新库写）',
      rebindLine >= 0 && endLine > rebindLine,
      `rebind L${rebindLine + 1} → 关窗 L${endLine + 1}；顺序反了会把窗口内的写重放进旧库，等于没修`,
    )
    check('replay 失败逐条留痕（不是只报总数）', /migrate-window-replay-FAILED/.test(INDEX))
    check('关窗无开窗有留痕', /migrate-window-close-without-open/.test(INDEX))
    // 顺带锁住「定义只有一份」—— 上面锚点被抢的根因就是有多处同名文本。
    check('endMigrateWindow 只有一处定义',
      lines.filter((l) => /^function endMigrateWindow\(/.test(l)).length === 1,
      `实际 ${lines.filter((l) => /^function endMigrateWindow\(/.test(l)).length} 处`)
  }
  // ============================================================
  console.log('\n=== 7. ★ 真并发：迁移**进行中**写，不是迁移完再写 ===\n')
  //
  // ## 为什么必须单独测这一段（2026-12-03 用户点出）
  //
  // 前 1–3 段都是「migrateRoot 跑完 → 再写 → 再切库」，那是把时序简化过了。
  // 真实事故的形状是 **`await migrateRoot()` 还没 resolve 时**，
  // `session/event` 把一个 `appendArchive` 插了进来。
  //
  // ## ⚠️ 第一版写错了 —— 它写着「真并发」却什么都没测到（2026-12-03 实撞）
  //
  // 第一版是：
  //
  //     const migrating = store.migrateRoot(dst, () => {})
  //     w.writeArchive(oldDb, ...)      // ← 立刻写
  //     await migrating
  //
  // 看起来是「迁移中途」，**实际上写发生在 `VACUUM INTO` 之前**：
  // `migrateRoot` 调用后会在第一个 `await` 处挂起，那时它连快照都还没做。
  // 于是这条 archive 被**快照本身**带进了新库 —— 就算重放代码完全不执行，
  // 新库里也有它。**断言绿，但测的是快照，不是重放。**
  //
  // 怎么发现的：做变异 M5（把 archive 的重放删掉）时，这一段的断言**没有红**，
  // 只有第 1 段红了。那一刻才意识到两段的时序不同。
  //
  // ## 正确做法：等快照**完成之后**再写
  //
  // `migrateRoot` 内部顺序是：校验 → mkdir → 根级文件 → **VACUUM INTO（快照）**
  // → 项目目录 → logs → 根级其余目录。所以「目标库文件出现」= 快照已完成。
  // 以它为判据再写，写就确定落在快照之后，只有重放能让它进新库。
  {
    const src = makeRoot(path.join(TMP, 'conc-src'))
    // 造一个**大**的项目目录：让「快照之后」那一段真的持续一段时间，
    // 否则等快照一完成，migrateRoot 可能几乎同时就结束了，写会又跑到切换之后。
    const projDir = path.join(src, 'slowproj')
    fs.mkdirSync(projDir, { recursive: true })
    for (let i = 0; i < 300; i++) {
      fs.writeFileSync(path.join(projDir, `f${i}.txt`), 'x'.repeat(4000), 'utf8')
    }
    fs.writeFileSync(
      path.join(src, 'state.json'),
      JSON.stringify({
        version: 2,
        lastConsolidate: null,
        projects: { slowproj: { name: 'slowproj', dir: projDir, cwd: 'C:\\fake' } },
      }, null, 2) + '\n',
      'utf8',
    )

    const dst = path.join(TMP, 'conc-dst')
    const store = createStore({ root: src })
    const w = store.__testWindow
    const oldDb = openStore(path.join(src, 'memory.db'))

    // 真实顺序：开窗 → migrateRoot（长）→ 窗口内写 → rebind → 关窗
    w.begin()

    const migrating = store.migrateRoot(dst, () => {})

    // ★ 等「目标库出现」= VACUUM INTO 已完成 → 此后写必不在快照里
    const snapshotAt = path.join(dst, 'memory.db')
    let waited = 0
    while (!fs.existsSync(snapshotAt) && waited < 5000) {
      await new Promise((r) => setTimeout(r, 5))
      waited += 5
    }
    check('等到快照生成（否则本段测不到重放）', fs.existsSync(snapshotAt),
      `等了 ${waited}ms；若为 false，本段所有断言都失去意义`)

    // 此刻：快照已完成、copyTree 正在搬 300 个文件、窗口未关。
    w.writeArchive(oldDb, { scope: 'conc', role: 'user', text: '并发：快照之后写的一条原文' })
    w.writeLog(oldDb, 'conc', '并发：快照之后写的一条流水')

    await migrating

    // ★ 前置证明：这两条**确实不在**快照里。
    // 没有这条，下面的「新库里有」无法区分「重放起作用」与「快照自带」。
    const snapTexts = textsOf(snapshotAt, 'logs', 'conc')
    check(
      '★ 前提：并发写的那条流水确实不在快照里（证明后面测的是重放）',
      !snapTexts.includes('并发：快照之后写的一条流水'),
      `快照里的 conc 流水：${JSON.stringify(snapTexts)}`,
    )
    const snapArch = textsOf(snapshotAt, 'archive', 'conc')
    check(
      '★ 前提：并发写的那条原文确实不在快照里',
      !snapArch.includes('并发：快照之后写的一条原文'),
      `快照里的 conc 原文：${JSON.stringify(snapArch)}`,
    )

    oldDb.close()
    const newDb = openStore(snapshotAt)
    const rep = w.end(newDb, true)
    newDb.close()

    check('并发写被记录为 2 条重放账', rep.replayed === 2, JSON.stringify(rep))
    check('并发场景无重放失败', rep.failed === 0, JSON.stringify(rep))

    check(
      '★ 并发：迁移中途写的原文出现在新库（只能来自重放）',
      textsOf(snapshotAt, 'archive', 'conc').includes('并发：快照之后写的一条原文'),
      JSON.stringify(textsOf(snapshotAt, 'archive', 'conc')),
    )
    check(
      '★ 并发：迁移中途写的流水出现在新库（只能来自重放）',
      textsOf(snapshotAt, 'logs', 'conc').includes('并发：快照之后写的一条流水'),
      JSON.stringify(textsOf(snapshotAt, 'logs', 'conc')),
    )
  }

  // ============================================================
  console.log('\n=== 8. 迁移后的普通写不受影响（窗口已关）===\n')
  {
    const src = makeRoot(path.join(TMP, 'after-src'))
    const dst = path.join(TMP, 'after-dst')
    const store = createStore({ root: src })
    const w = store.__testWindow
    const oldDb = openStore(path.join(src, 'memory.db'))
    w.begin()
    await store.migrateRoot(dst, () => {})
    oldDb.close()
    const newDb = openStore(path.join(dst, 'memory.db'))
    w.end(newDb, true)
    check('迁移后窗口已关闭', w.isOpen() === false)

    // 关窗后的写必须直写，不再记账
    newDb.appendLog('after', '迁移后正常的一条')
    check('迁移后的写不进重放账', w.pending() === 0, `实际 ${w.pending()}`)
    newDb.close()
    check('迁移后的写直接落新库',
      textsOf(path.join(dst, 'memory.db'), 'logs', 'after').includes('迁移后正常的一条'))
  }
} finally {
  try {
    fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    console.log(`\n（临时目录清理失败，可手动删：${TMP}）`)
  }
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
