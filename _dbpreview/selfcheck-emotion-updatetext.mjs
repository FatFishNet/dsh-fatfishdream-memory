/**
 * 回归：updateText 对 emotion 表可写（A1，2026-12-13 新增）。
 *
 * ## 守的缺口
 *
 * `updateText` 的非 logs 分支原来硬查 `SELECT text,topic FROM ${table}`，
 * 而 emotion 表**没有 topic 列**（db-schema 的 CREATE_EMOTION 只有
 * cls/quote/evidence/confidence/score 等情绪专属列）→ SQLite 抛
 * `no such column: topic` → 路由层 catch 返 400 —— GUI 里编辑情绪正文
 * **每次必失败**。修法：emotion 分支只 SELECT text（照 setTopic
 * 「按表实际列查」的写法）。
 *
 * ## 三段断言
 *
 *   ① 正向：真实源码 + `:memory:` 库 —— recordEmotion 写入 → updateText
 *      改正文成功、review='edited'、FTS 旧词移除/新词可命中（旧值反查
 *      删除的 topic 口径必须与 insert 路径一致，否则 contentless FTS 的
 *      'delete' 静默失败）、profile（有 topic 列、走通用分支）不被误伤。
 *   ② 前提自证：emotion 无 topic 列、profile/rules 有 —— 防 schema 漂移
 *      后本脚本空转（若 emotion 将来真有了 topic 列，① 的前提就变了）。
 *   ③ 故障注入（**系统临时目录拷贝**，不碰真实源码，也不碰真实库）：
 *      M1 撤掉 emotion 分支（= 修复前的代码）→ updateText 必抛
 *      `no such column: topic`，且 ① 的核心断言必须红 —— 证明本脚本
 *      真的能抓住这个 bug，不是恒真；
 *      M2 只对 emotion 跳过 syncFts → ① 的 FTS 断言必须红 —— 证明
 *      FTS 那几条也不是恒真。
 *
 * ① 与 ③ 共用同一份 coreAssertions —— 断言代码只有一份，
 * 「变异体下它会红」才谈得上是 ① 的证明。
 *
 * 不碰真实库（`:memory:`）；不需要 DSH 在跑。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'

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

/** 某表 FTS 里按词命中的行数。emotion 不进 /search 池（v5），只能直查 FTS 表。 */
const ftsHit = (store, table, word) =>
  store.open().prepare(`SELECT COUNT(*) c FROM ${table}_fts WHERE ${table}_fts MATCH ?`).get(word).c

/**
 * 核心断言组：①（真实源码，期望全绿）与 ③（变异体，期望至少一条红）共用。
 * 返回 [{ name, ok, detail }]，由调用方决定怎么记账。
 */
function coreAssertions(store) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name, ok, detail })

  // recordEmotion 的返回值不带 id（只有 { written: true }），取最新一行
  const rec = store.recordEmotion({ kind: '夸赞', evidence: 'evidence-a1', text: '旧情绪正文 OldTokenA1 原始记录', confidence: 'high' })
  eq('emotion 写入成功', rec?.written === true, JSON.stringify(rec))
  const emId = store.open().prepare('SELECT id FROM emotion ORDER BY id DESC LIMIT 1').get()?.id
  eq('拿到刚写入的 emotion 行 id', Number.isInteger(emId), String(emId))
  eq('写入后旧词可从 emotion_fts 命中', ftsHit(store, 'emotion', 'OldTokenA1') === 1, String(ftsHit(store, 'emotion', 'OldTokenA1')))

  let upd = null
  let threw = null
  try { upd = store.updateText('emotion', emId, '改后的情绪正文 NewTokenA1 已编辑') } catch (e) { threw = e }
  eq('updateText(emotion) 不抛错（修复前必抛 no such column: topic）', threw === null, threw ? String(threw?.message ?? threw) : '')
  if (threw === null) {
    eq('返回 { ok: true, id }', upd?.ok === true && upd?.id === emId, JSON.stringify(upd))
    const row = store.getById('emotion', emId)
    eq('正文已更新', row?.text === '改后的情绪正文 NewTokenA1 已编辑', String(row?.text))
    eq("review 被标 'edited'（emotion 有 review 列）", row?.review === 'edited', String(row?.review))
    eq('FTS 旧词已移除（旧值反查删除成功 → topic 口径与 insert 路径一致）',
      ftsHit(store, 'emotion', 'OldTokenA1') === 0, String(ftsHit(store, 'emotion', 'OldTokenA1')))
    eq('FTS 新词可命中', ftsHit(store, 'emotion', 'NewTokenA1') === 1, String(ftsHit(store, 'emotion', 'NewTokenA1')))
  }

  // 反向守卫：profile 有 topic 列、走通用分支 —— 修复不许误伤它
  const p = store.createEntry({ kind: 'profile', text: 'ProfileTokenA1 画像条目' })
  let pThrew = null
  try { store.updateText('profile', p.id, 'ProfileTokenA2 改后的画像条目') } catch (e) { pThrew = e }
  eq('profile（通用分支）不抛错', pThrew === null, pThrew ? String(pThrew?.message ?? pThrew) : '')
  if (pThrew === null) {
    eq('profile 正文已更新', store.getById('profile', p.id)?.text === 'ProfileTokenA2 改后的画像条目')
    eq('profile FTS 旧词已移除', ftsHit(store, 'profile', 'ProfileTokenA1') === 0, String(ftsHit(store, 'profile', 'ProfileTokenA1')))
    eq('profile FTS 新词可命中', ftsHit(store, 'profile', 'ProfileTokenA2') === 1, String(ftsHit(store, 'profile', 'ProfileTokenA2')))
  }
  return results
}

// ---------------------------------------------------------------- ① 正向
console.log('=== ① 真实源码 + :memory: 库：updateText(emotion) 全链路 ===\n')
const real = createDbStore(':memory:', {}, () => {})
for (const r of coreAssertions(real)) check(r.name, r.ok, r.detail)

// ---------------------------------------------------------------- ② 前提自证
console.log('\n=== ② 前提自证：列结构（防 schema 漂移后本脚本空转） ===\n')
const colsOf = (t) => real.open().prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)
check('emotion 表没有 topic 列（本修复的前提）', !colsOf('emotion').includes('topic'), colsOf('emotion').join(','))
check('profile / rules 有 topic 列（通用分支的正当性；丢了说明 schema 变了）',
  colsOf('profile').includes('topic') && colsOf('rules').includes('topic'),
  `profile: ${colsOf('profile').includes('topic')} rules: ${colsOf('rules').includes('topic')}`)

// ---------------------------------------------------------------- ③ 故障注入
console.log('\n=== ③ 故障注入（系统临时目录拷贝，不碰真实源码） ===\n')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'a1-emotion-400-'))
try {
  const src = fs.readFileSync(path.join(PLUGIN_DIR, 'db-store.mjs'), 'utf8')

  /**
   * 造一个变异副本并动态 import。
   * 每个变异独立子目录 —— ESM 按解析后的 URL 缓存模块，
   * 同一路径重写文件不会重新加载，必须换目录。
   * 锚点不唯一 → 记失败并返回 null（源码已漂移，注入无效，不许静默跳过）。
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

  // M1：撤掉 emotion 分支 —— 精确还原修复前的代码
  const M1_FROM =
    "      : table === 'emotion'\n" +
    '        ? d.prepare(`SELECT text FROM emotion WHERE id=?`).get(id)\n' +
    '        : d.prepare(`SELECT text,topic FROM ${table} WHERE id=?`).get(id)'
  const M1_TO = '      : d.prepare(`SELECT text,topic FROM ${table} WHERE id=?`).get(id)'
  const m1 = await mutatedStore('m1', M1_FROM, M1_TO)
  if (m1) {
    m1.recordEmotion({ kind: '夸赞', evidence: 'probe', text: 'M1 探针行 M1Token 旧正文', confidence: 'high' })
    const probeId = m1.open().prepare('SELECT id FROM emotion ORDER BY id DESC LIMIT 1').get()?.id
    let msg = null
    try { m1.updateText('emotion', probeId, 'M1 新正文') } catch (e) { msg = String(e?.message ?? e) }
    check('M1（撤掉 emotion 分支 = 修复前）updateText 必抛 no such column: topic',
      msg !== null && msg.includes('no such column: topic'), msg ?? '(没抛)')
    const r = coreAssertions(m1)
    const red = r.filter((x) => !x.ok)
    check('M1 下 ① 的核心断言必须红 ≥1（证明本脚本能抓住修复前的 bug）',
      red.length >= 1, red.length === 0 ? '(全绿 = 断言恒真，本脚本空转)' : red.map((x) => x.name).join('；'))
  }

  // M2：只对 emotion 跳过 FTS 同步 —— 证明 ① 的 FTS 断言不恒真
  const M2_FROM =
    '      syncFts(dd, table, id,\n' +
    '        { text, topic: row.topic, summary: nextSummary, keywords: row.keywords }, row, log)'
  const M2_TO =
    "      if (table !== 'emotion') syncFts(dd, table, id,\n" +
    '        { text, topic: row.topic, summary: nextSummary, keywords: row.keywords }, row, log)'
  const m2 = await mutatedStore('m2', M2_FROM, M2_TO)
  if (m2) {
    const r = coreAssertions(m2)
    const red = r.filter((x) => !x.ok)
    check('M2（emotion 跳过 syncFts）核心断言必须红 ≥1', red.length >= 1,
      red.length === 0 ? '(全绿 = FTS 断言恒真)' : red.map((x) => x.name).join('；'))
    check('M2 红的必须包含 FTS 断言（旧词移除/新词命中真的在测）',
      red.some((x) => x.name.includes('FTS')), red.map((x) => x.name).join('；'))
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
