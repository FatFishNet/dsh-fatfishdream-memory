/**
 * C20 回归：`joinWithBudget` 码点预算 + `updateText` summary 口径。
 *
 * ## 守的两个缺口（审计 C20）
 *
 *   ① `joinWithBudget`（db-store.mjs）
 *      - 预算截断用 UTF-16 `slice`，可能切开 emoji 代理对（产生孤立 surrogate / U+FFFD）
 *      - 省略标记（`…（省略 N 条）…` 与单条超预算分支的 marker/换行/尾部省略号）
 *        的字节完全没计入预算 → 输出可能超过 maxBytes
 *      - 单条超预算分支原来靠 `while` 退 10% 再回退续接字节，既慢又可能截在字符中间
 *
 *   ② `updateText`（db-store.mjs）的 summary 兜底
 *      - 旧兜底有两种历史口径：SQLite `substr(text,1,40)`（按码点）
 *        与旧 JS `slice(0,40)`（按 UTF-16 码元）
 *      - 新兜底必须按码点取前 40 字符，与 `substr` 同口径，emoji 不切开
 *      - 判定旧兜底要同时兼容**两种**口径，否则历史摘要认不出来、永不刷新
 *      - 手写 summary 不动；更新后 FTS 必须仍可检索
 *
 * ## 测试方式
 *
 * - **真实源码** `createDbStore` + 系统临时目录里的临时库（`os.tmpdir()`，不碰真实
 *   `D:\dsh-fatfishdream-memory\memory.db`）
 * - 通过真实 `factsTextSync` / `projectTextSync` 走 `joinWithBudget`（它不导出）
 * - 变异自证：只把 db-store.mjs 文本复制到系统临时目录再改，**绝不改生产源码**；
 *   每个变异都用**与基线完全相同**的断言组，必须出现红断言；最后核对生产文件
 *   SHA256 前后一致、无 `.mutbak`、临时目录已清理
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createDbStore } from '../dsh-fatfishdream-memory/db-store.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const STORE_SRC = path.join(PLUGIN_DIR, 'db-store.mjs')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

const bLen = (s) => Buffer.byteLength(String(s ?? ''), 'utf8')
// 孤立高代理 / 孤立低代理
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const noBadChars = (s) => typeof s === 'string' && !LONE_SURROGATE.test(s) && !s.includes('\uFFFD')
const cpPrefix = (text, n) => {
  let out = ''
  let i = 0
  for (const ch of String(text ?? '')) {
    if (i >= n) break
    out += ch
    i++
  }
  return out
}
const markerOops = (n) => `…（省略 ${n} 条）…`
const fallbackMarker = (n) => `…（超预算，已截断，共 ${n} 条）…\n`
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase()

/**
 * 预算核心断言组：基线与变异共用同一份代码（只换 store / tag）。
 * 返回 [{ name, ok, detail }]。
 */
function runBudgetCore(store, tag) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name: `[${tag}] ${name}`, ok: !!ok, detail })
  const addRule = (scope, text) => store.createEntry({ table: 'rules', scope, kind: 'pref', text })

  // ---------------------------------------------------------------- 放得下
  {
    const scope = `${tag}-fit`
    const texts = ['第一条结论 alpha', '第二条 🎯 emoji', '第三条 汉字 beta']
    for (const t of texts) addRule(scope, t)
    const r = store.projectTextSync(scope, 100000)
    eq(
      '放得下原样完整 truncated:false',
      r.truncated === false && r.count === 3 && r.text === texts.map((t) => `- ${t}`).join('\n'),
      JSON.stringify({ truncated: r.truncated, count: r.count }),
    )
    eq('放得下时字节 ≤ 预算', bLen(r.text) <= 100000)
  }

  // ---------------------------------------------------------------- 多条超预算（等字节行）
  {
    const scope = `${tag}-sweep`
    const texts = []
    for (let i = 0; i < 12; i++) {
      const t = `L${String(i).padStart(2, '0')}-${'汉'.repeat(20)}😀`
      texts.push(t)
      addRule(scope, t)
    }
    const lineTexts = texts.map((t) => `- ${t}`)
    eq(
      '前提：12 条规则行等字节（70 字节/行）',
      new Set(lineTexts.map(bLen)).size === 1 && bLen(lineTexts[0]) === 70,
      lineTexts.map(bLen).join(','),
    )

    // B=300 → 头 1 条（40% 预算）+ 尾 2 条（60% 预算）= 省略 9 条
    const r300 = store.projectTextSync(scope, 300)
    const lines300 = r300.text.split('\n')
    const mi300 = lines300.findIndex((l) => /^…（省略 \d+ 条）…$/.test(l))
    const lead300 = mi300 >= 0 ? lines300.slice(0, mi300) : []
    const tail300 = mi300 >= 0 ? lines300.slice(mi300 + 1) : []
    eq(
      'B=300 保留头 1 条 + 尾 2 条（头 40% / 尾 60%）',
      r300.truncated === true && lead300.length === 1 && tail300.length === 2,
      JSON.stringify({ lead: lead300.length, tail: tail300.length, mi: mi300 }),
    )
    eq('B=300 省略标记 = 「省略 9 条」', mi300 >= 0 && lines300[mi300] === markerOops(9), String(lines300[mi300]))
    eq('B=300 最新一条在末尾', r300.text.endsWith(lineTexts[11]))
    eq('B=300 字节 ≤ 预算', bLen(r300.text) <= 300, String(bLen(r300.text)))
    eq('B=300 无孤立 surrogate / U+FFFD', noBadChars(r300.text))

    // B=224 → 头 1 + 尾 1 = 省略 10 条（两位数省略标记）
    const r224 = store.projectTextSync(scope, 224)
    eq(
      'B=224 省略 10 条（两位数）且字节 ≤ 预算',
      bLen(r224.text) <= 224 && r224.text.includes(markerOops(10)),
      JSON.stringify({ bytes: bLen(r224.text), text: r224.text.slice(0, 80) }),
    )

    // 预算扫描：0 / 1 / 10 / 标记长度边界 / 紧预算 / 接近全量
    const markerReserve12 = bLen(markerOops(12))
    let allFit = true
    let allNoBad = true
    let countOk = true
    let markerOnlyAllowed = true
    let firstOver = ''
    const overBudgetDetail = []
    for (const B of [0, 1, 2, 3, 10, 20, 24, 25, 26, 40, 71, 72, 100, 150, 199, 200, 224, 300, 400, 500, 850]) {
      const r = store.projectTextSync(scope, B)
      if (bLen(r.text) > B) {
        allFit = false
        if (!firstOver) firstOver = `B=${B} 实际 ${bLen(r.text)}`
        overBudgetDetail.push(`B=${B}:${bLen(r.text)}`)
      }
      if (!noBadChars(r.text)) allNoBad = false
      if (r.count !== 12) countOk = false
      if (B < markerReserve12 && r.text.includes('省略')) markerOnlyAllowed = false
      // 解析省略条数：头 + 尾 + 省略 = 总条数；省略标记只在正常分支出现
      const m = r.text.match(/…（省略 (\d+) 条）…/)
      if (m) {
        const bodyLines = r.text.split('\n').filter((l) => !/^…（省略 \d+ 条）…$/.test(l))
        if (Number(m[1]) !== 12 - bodyLines.length) allFit = false
      }
    }
    eq('预算扫描：所有输出字节 ≤ 预算', allFit, firstOver || overBudgetDetail.join(' '))
    eq('预算扫描：所有输出无孤立 surrogate / U+FFFD', allNoBad)
    eq('预算扫描：count 始终 12', countOk)
    eq('预算小于省略标记字节时不出现「省略」标记', markerOnlyAllowed, `标记长度=${markerReserve12}`)
  }

  // ---------------------------------------------------------------- 精确预留：按实际省略条数，不按 lines.length
  {
    // R17-C20：旧实现按 byteLen(markerFor(lines.length)) 保守预留。
    // 当实际 omitted 与 lines.length 的位数不同（9→10、99→100）时，
    // 预留比实际标记多 1~2 字节，head/tail 因此提前截断、少保留整行。
    const parseOops = (text) => {
      const lines = text.split('\n')
      const mi = lines.findIndex((l) => /^…（省略 \d+ 条）…$/.test(l))
      return {
        mi,
        marker: mi >= 0 ? lines[mi] : '',
        lead: mi >= 0 ? lines.slice(0, mi) : [],
        tail: mi >= 0 ? lines.slice(mi + 1) : [],
      }
    }

    // ① N=12，markerFor(12)=25B，实际 omitted=9 → 24B；B=378
    //    精确预留：body=354 → headBudget=141(1 行) / tailBudget=213(3 行)，省略 8 条
    //    保守预留：body=353 → tailBudget=212(2 行)，省略 9 条（提前截断 1 行）
    {
      const scope = `${tag}-reserve12`
      const texts = []
      for (let i = 0; i < 12; i++) texts.push(`L${String(i).padStart(2, '0')}-${'汉'.repeat(20)}😀`)
      for (const t of texts) addRule(scope, t)
      const step = bLen(`- ${texts[0]}`) + 1
      eq('前提：精确预留-12 条规则行等字节（70B/行，含换行计 71）', step === 71, String(step))
      const r = store.projectTextSync(scope, 378)
      const p = parseOops(r.text)
      eq(
        'B=378 精确预留：头 1 + 尾 3 + 省略 8（不提前截断）',
        r.truncated === true && r.count === 12 && p.marker === markerOops(8) &&
          p.lead.length === 1 && p.tail.length === 3,
        JSON.stringify({ lead: p.lead.length, tail: p.tail.length, marker: p.marker, bytes: bLen(r.text) }),
      )
      eq('B=378 精确预留：不超预算且无坏字符', bLen(r.text) <= 378 && noBadChars(r.text), String(bLen(r.text)))
    }

    // ② N=10 跨 9→10 位数边界，markerFor(10)=25B，实际 omitted=5 → 24B；B=379
    //    精确预留：body=355 → headBudget=142(2 行) / tailBudget=213(3 行)，输出恰好 379B
    //    保守预留：body=354 → headBudget=141(1 行)，少保留 1 行
    {
      const scope = `${tag}-reserve10`
      const texts = []
      for (let i = 0; i < 10; i++) texts.push(`M${String(i).padStart(2, '0')}-${'汉'.repeat(20)}😀`)
      for (const t of texts) addRule(scope, t)
      const step = bLen(`- ${texts[0]}`) + 1
      eq('前提：精确预留-10 条规则行等字节（71B/行含换行）', step === 71, String(step))
      const r = store.projectTextSync(scope, 379)
      const p = parseOops(r.text)
      eq(
        'B=379 精确预留：头 2 + 尾 3 + 省略 5（位数边界不提前截断）',
        r.truncated === true && r.count === 10 && p.marker === markerOops(5) &&
          p.lead.length === 2 && p.tail.length === 3,
        JSON.stringify({ lead: p.lead.length, tail: p.tail.length, marker: p.marker, bytes: bLen(r.text) }),
      )
      eq('B=379 精确预留：不超预算且恰好用满预算', bLen(r.text) <= 379 && bLen(r.text) === 379 && noBadChars(r.text),
        String(bLen(r.text)))
    }

    // ③ N=100 跨 99→100 位数边界，markerFor(100)=26B，实际 omitted=65 → 25B；B=235
    //    精确预留：body=210 → headBudget=84(14 行) / tailBudget=126(21 行)，输出恰好 235B
    //    保守预留：body=209 → headBudget=83(13 行)，少保留 1 行
    {
      const scope = `${tag}-reserve100`
      const texts = []
      for (let i = 0; i < 100; i++) texts.push(String(i).padStart(3, '0'))
      for (const t of texts) addRule(scope, t)
      const step = bLen(`- ${texts[0]}`) + 1
      eq('前提：精确预留-100 条规则行等字节（6B/行含换行）', step === 6, String(step))
      const r = store.projectTextSync(scope, 235)
      const p = parseOops(r.text)
      eq(
        'B=235 精确预留：头 14 + 尾 21 + 省略 65（三位数边界不提前截断）',
        r.truncated === true && r.count === 100 && p.marker === markerOops(65) &&
          p.lead.length === 14 && p.tail.length === 21,
        JSON.stringify({ lead: p.lead.length, tail: p.tail.length, marker: p.marker, bytes: bLen(r.text) }),
      )
      eq('B=235 精确预留：不超预算且恰好用满预算', bLen(r.text) <= 235 && bLen(r.text) === 235 && noBadChars(r.text),
        String(bLen(r.text)))

      // 位数边界附近预算扫描：始终不超预算、省略条数自洽、无坏字符
      let scanOk = true
      let detail = ''
      for (const B of [24, 25, 26, 100, 209, 210, 234, 235, 236, 240, 300, 600]) {
        const s = store.projectTextSync(scope, B)
        const q = parseOops(s.text)
        if (bLen(s.text) > B || !noBadChars(s.text) || s.count !== 100) {
          scanOk = false
          if (!detail) detail = `B=${B} bytes=${bLen(s.text)}`
        }
        if (q.marker && Number(q.marker.match(/\d+/)[0]) !== 100 - q.lead.length - q.tail.length) {
          scanOk = false
          if (!detail) detail = `B=${B} omitted 不自洽`
        }
      }
      eq('精确预留-100 位数边界预算扫描：不超预算 / 省略条数自洽 / 无坏字符', scanOk, detail)
    }
  }

  // ---------------------------------------------------------------- 省略标记字节必须计入预算
  {
    // 3 条 ASCII 规则：line1=79B、middle=8B、line3=119B。B=200 时：
    //   - 若省略标记不计预算（旧逻辑）：headBudget=80 / tailBudget=120，
    //     头尾恰好各收 1 条（79+1 与 119+1），再拼 24B 标记 → 200+24=224 > 200
    //   - 计入预算：标记预留 24B 后头尾都装不下，走兜底且输出 ≤ 200
    const scope = `${tag}-boundary`
    const texts = ['a'.repeat(77), 'MIDDLE', 'b'.repeat(117)]
    for (const t of texts) addRule(scope, t)
    const sizes = texts.map((t) => bLen(`- ${t}`))
    eq(
      '前提：头行 79 字节 / 尾行 119 字节',
      sizes[0] === 79 && sizes[2] === 119,
      sizes.join(','),
    )
    const r = store.projectTextSync(scope, 200)
    eq(
      'B=200 含省略标记的边界场景输出字节 ≤ 预算（标记字节必须计入）',
      bLen(r.text) <= 200,
      `实际 ${bLen(r.text)}：${JSON.stringify(r.text.slice(0, 80))}`,
    )
    eq('B=200 边界场景无孤立 surrogate / U+FFFD', noBadChars(r.text))

    // 对照：预算等于全量字节时应原样完整返回
    const fullText = texts.map((t) => `- ${t}`).join('\n')
    const rFull = store.projectTextSync(scope, bLen(fullText))
    eq(
      `B=${bLen(fullText)}（全量字节）放得下时 truncated:false 且原样完整`,
      rFull.truncated === false && rFull.text === fullText,
      JSON.stringify({ truncated: rFull.truncated, bytes: bLen(rFull.text) }),
    )
  }

  // ---------------------------------------------------------------- 省略条数 9 / 10 / 100 级别
  for (const n of [9, 10, 100]) {
    const scope = `${tag}-n${n}`
    for (let i = 0; i < n; i++) {
      addRule(scope, `N${n}-${String(i).padStart(3, '0')}-${'汉'.repeat(20)}😀`)
    }
    let allFit = true
    let allNoBad = true
    let countOk = true
    let badDetail = ''
    for (const B of [0, 1, 10, 20, 30, 50, 80, 120, 200, 300, 500, 800, 1000]) {
      const r = store.projectTextSync(scope, B)
      if (bLen(r.text) > B) {
        allFit = false
        if (!badDetail) badDetail = `B=${B} 实际 ${bLen(r.text)}`
      }
      if (!noBadChars(r.text)) allNoBad = false
      if (r.count !== n) countOk = false
    }
    eq(`省略条数 n=${n} 级：扫描输出均不超预算`, allFit, badDetail)
    eq(`省略条数 n=${n} 级：无孤立 surrogate / U+FFFD`, allNoBad)
    eq(`省略条数 n=${n} 级：count 保持 ${n}`, countOk)
  }

  // ---------------------------------------------------------------- factsTextSync 同样走预算
  {
    for (let i = 0; i < 5; i++) {
      store.createEntry({ table: 'profile', text: `画像C20-${tag}-${i} ` + (i % 2 ? '😀' : '汉').repeat(20) })
    }
    for (let i = 0; i < 4; i++) {
      store.appendFact(`全局C20-${tag}-${i} ` + (i % 2 ? '🎯' : '字').repeat(20))
    }
    const full = store.factsTextSync(100000)
    eq(
      'factsTextSync 放得下原样完整 truncated:false（9 条）',
      full.truncated === false && full.count === 9,
      JSON.stringify({ truncated: full.truncated, count: full.count }),
    )
    let allFit = true
    let allNoBad = true
    for (const B of [0, 1, 10, 40, 100, 200, 400, 800, 1600]) {
      const r = store.factsTextSync(B)
      if (bLen(r.text) > B) allFit = false
      if (!noBadChars(r.text)) allNoBad = false
    }
    eq('factsTextSync 预算扫描输出字节 ≤ 预算', allFit)
    eq('factsTextSync 预算扫描无孤立 surrogate / U+FFFD', allNoBad)
  }

  // ---------------------------------------------------------------- 单条超长（emoji + 汉字）
  {
    const scope = `${tag}-long`
    const longText = '😀汉字'.repeat(500) // 5000 字节 + "- " = 5002 字节
    addRule(scope, longText)
    const r = store.projectTextSync(scope, 4096)
    const line = `- ${longText}`
    const fm = fallbackMarker(1)
    let body = r.text
    if (body.startsWith(fm)) body = body.slice(fm.length)
    else if (body.startsWith(`…（超预算`)) {
      const nl = body.indexOf('\n')
      if (nl >= 0) body = body.slice(nl + 1)
    }
    if (body.endsWith('…')) body = body.slice(0, -1)

    eq('单条超长：truncated:true / emptied:true / count:1',
      r.truncated === true && r.emptied === true && r.count === 1,
      JSON.stringify({ truncated: r.truncated, emptied: r.emptied, count: r.count }))
    eq('单条超长：文本非空', r.text.length > 0, `长度 ${r.text.length}`)
    eq('单条超长：输出字节 ≤ 4096', bLen(r.text) <= 4096, String(bLen(r.text)))
    eq('单条超长：无孤立 surrogate / U+FFFD', noBadChars(r.text))
    eq('单条超长：含超预算标记', r.text.startsWith(fm), JSON.stringify(r.text.slice(0, 60)))
    eq(
      '单条超长：截断内容是原行的前缀（按完整码点截断）',
      body.length > 0 && line.startsWith(body),
      `body 长度 ${body.length}，line 前缀匹配=${line.startsWith(body)}`,
    )
  }

  // ---------------------------------------------------------------- 多条都超预算：取最长条
  {
    const scope = `${tag}-longest`
    addRule(scope, '乙'.repeat(2000))
    addRule(scope, '甲'.repeat(4000))
    const r = store.projectTextSync(scope, 4096)
    eq('多条超预算：取最长的那条（含「甲」不含「乙」）', r.text.includes('甲') && !r.text.includes('乙'),
      JSON.stringify({ hasJia: r.text.includes('甲'), hasYi: r.text.includes('乙'), head: r.text.slice(0, 40) }))
    eq('多条超预算：emptied:true / count:2', r.emptied === true && r.count === 2,
      JSON.stringify({ emptied: r.emptied, count: r.count }))
    eq('多条超预算：输出字节 ≤ 4096', bLen(r.text) <= 4096, String(bLen(r.text)))
    eq('多条超预算：无孤立 surrogate / U+FFFD', noBadChars(r.text))
  }

  // ---------------------------------------------------------------- 极端小预算 0/1/10/标记长度±1
  {
    const scope = `${tag}-tiny`
    addRule(scope, '😀汉字'.repeat(200))
    const fm = fallbackMarker(1)
    const fmLen = bLen(fm)
    let safe = true
    let noBad = true
    let metaOk = true
    let detail = ''
    for (const B of [0, 1, 2, 3, 4, 10, fmLen - 1, fmLen, fmLen + 1, fmLen + 2, fmLen + 4, 100]) {
      let r
      try {
        r = store.projectTextSync(scope, B)
      } catch (e) {
        safe = false
        detail = `B=${B} 抛错: ${String(e?.message ?? e)}`
        continue
      }
      if (bLen(r.text) > B) {
        safe = false
        if (!detail) detail = `B=${B} 实际 ${bLen(r.text)}`
      }
      if (!noBadChars(r.text)) noBad = false
      if (!(r.truncated === true && r.emptied === true && r.count === 1)) metaOk = false
      // 预算不够放 marker 时，marker 不许出现
      if (B < fmLen && r.text.includes('（超预算')) {
        safe = false
        if (!detail) detail = `B=${B} 标记放不下却出现`
      }
      if (B === fmLen && (!r.text.includes('（超预算') || bLen(r.text) !== fmLen)) {
        safe = false
        if (!detail) detail = `B=${B} 标记边界: bytes=${bLen(r.text)}`
      }
    }
    eq('小预算 0/1/10/标记长度±1：不崩溃、不超预算、标记只在允许时出现', safe, detail)
    eq('小预算：无孤立 surrogate / U+FFFD', noBad)
    eq('小预算：truncated/emptied/count 保留', metaOk)
  }

  return results
}

/**
 * updateText 核心断言组：基线与变异共用。
 * 临时库中 logs 含大量 emoji；构造 SQLite substr 口径与旧 JS slice 口径两种历史兜底。
 */
function runUpdateTextCore(store, tag) {
  const results = []
  const eq = (name, ok, detail = '') => results.push({ name: `[${tag}] ${name}`, ok: !!ok, detail })
  const scope = `${tag}-logs`
  const db = store.open()
  const sqlSubstr = (id) => db.prepare('SELECT substr(text,1,40) AS s FROM logs WHERE id=?').get(id).s
  const rowOf = (id) => store.getById('logs', id)

  // ---------------------------------------------------------------- SQLite substr 口径的旧兜底
  {
    const oldText = '😀'.repeat(26) + '旧流水' + '汉'.repeat(30) + ' OldTokenC20A'
    const probe = store.appendLog(scope, oldText + ' probeA')
    const sqlPrefix = sqlSubstr(probe.id)
    const jsPrefix = oldText.slice(0, 40)
    eq('前提：emoji 在前时 SQLite substr 与 JS slice 口径不同', sqlPrefix !== jsPrefix,
      JSON.stringify({ sql: sqlPrefix.slice(0, 20), js: jsPrefix.slice(0, 20) }))

    const newText = '新摘要😀' + '😀'.repeat(24) + '汉'.repeat(30) + ' NewTokenC20A'
    const row = store.appendLog(scope, oldText, { summary: sqlPrefix })
    let threw = null
    try {
      store.updateText('logs', row.id, newText)
    } catch (e) {
      threw = e
    }
    eq('SQLite 旧兜底：updateText 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
    const after = rowOf(row.id)
    eq('SQLite 旧兜底：被识别并刷新为新正文前 40 码点',
      after?.summary === cpPrefix(newText, 40), JSON.stringify({ got: after?.summary, want: cpPrefix(newText, 40) }))
    eq('SQLite 旧兜底：新 summary 与 SQLite substr(text,1,40) 一致',
      after?.summary === sqlSubstr(row.id) && after?.summary === cpPrefix(newText, 40))
    eq('SQLite 旧兜底：新 summary 无孤立 surrogate / U+FFFD', noBadChars(after?.summary ?? ''))
    eq('SQLite 旧兜底：更新后 FTS 可检索新词',
      store.search('NewTokenC20A', { projectName: scope }).length >= 1)
  }

  // ---------------------------------------------------------------- 旧 JS slice 口径的旧兜底
  {
    const oldText = '🎈'.repeat(30) + '旧JS流水' + '汉'.repeat(20) + ' OldJsTokenC20'
    const probe = store.appendLog(scope, oldText + ' probeB')
    const sqlPrefix = sqlSubstr(probe.id)
    const jsPrefix = oldText.slice(0, 40)
    eq('前提：旧 JS slice 前缀与 SQLite substr 前缀不同', sqlPrefix !== jsPrefix,
      JSON.stringify({ sql: sqlPrefix.slice(0, 20), js: jsPrefix.slice(0, 20) }))

    const newText = '新摘要B🎈' + '🎈'.repeat(22) + '汉'.repeat(30) + ' NewTokenC20B'
    const row = store.appendLog(scope, oldText, { summary: jsPrefix })
    let threw = null
    try {
      store.updateText('logs', row.id, newText)
    } catch (e) {
      threw = e
    }
    eq('旧 JS slice 旧兜底：updateText 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
    const after = rowOf(row.id)
    eq('旧 JS slice 旧兜底：被识别并刷新为新正文前 40 码点',
      after?.summary === cpPrefix(newText, 40), JSON.stringify({ got: after?.summary, want: cpPrefix(newText, 40) }))
    eq('旧 JS slice 旧兜底：新 summary 与 SQLite substr(text,1,40) 一致',
      after?.summary === sqlSubstr(row.id) && after?.summary === cpPrefix(newText, 40))
    eq('旧 JS slice 旧兜底：新 summary 无孤立 surrogate / U+FFFD', noBadChars(after?.summary ?? ''))
    eq('旧 JS slice 旧兜底：更新后 FTS 可检索新词',
      store.search('NewTokenC20B', { projectName: scope }).length >= 1)
  }

  // ---------------------------------------------------------------- 手写 summary 不被覆盖
  {
    const oldText = '手写历史正文 🧭 手写摘要测试 OldTokenC20C'
    const summary = '手写摘要C20保留'
    const newText = '手写正文已更新 🧭 手写摘要测试 NewTokenC20C'
    const row = store.appendLog(scope, oldText, { summary })
    let threw = null
    try {
      store.updateText('logs', row.id, newText)
    } catch (e) {
      threw = e
    }
    eq('手写 summary：updateText 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
    const after = rowOf(row.id)
    eq('手写 summary：保持不动', after?.summary === summary, String(after?.summary))
    eq('手写 summary：正文已更新', after?.text === newText)
    eq('手写 summary：更新后 FTS 可检索新词',
      store.search('NewTokenC20C', { projectName: scope }).length >= 1)
  }

  // ---------------------------------------------------------------- null / 空串兜底刷新
  {
    const oldText = '无摘要旧正文' + '😀'.repeat(25)
    const newText = '无摘要新正文' + '😀'.repeat(25) + ' NewTokenC20D'
    const row = store.appendLog(scope, oldText)
    let threw = null
    try {
      store.updateText('logs', row.id, newText)
    } catch (e) {
      threw = e
    }
    eq('null 摘要：updateText 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
    const after = rowOf(row.id)
    eq('null 摘要：补上正文前 40 码点',
      after?.summary === cpPrefix(newText, 40) && after?.summary === sqlSubstr(row.id))
    eq('null 摘要：无孤立 surrogate / U+FFFD', noBadChars(after?.summary ?? ''))
  }

  {
    const oldText = '空串摘要旧正文' + '🎯'.repeat(25)
    const newText = '空串摘要新正文' + '🎯'.repeat(25) + ' NewTokenC20E'
    const row = store.appendLog(scope, oldText, { summary: '' })
    let threw = null
    try {
      store.updateText('logs', row.id, newText)
    } catch (e) {
      threw = e
    }
    eq('空串摘要：updateText 不抛错', threw === null, threw ? String(threw?.message ?? threw) : '')
    const after = rowOf(row.id)
    eq('空串摘要：补上正文前 40 码点',
      after?.summary === cpPrefix(newText, 40) && after?.summary === sqlSubstr(row.id))
    eq('空串摘要：更新后 FTS 可检索新词',
      store.search('NewTokenC20E', { projectName: scope }).length >= 1)
  }

  return results
}

/** 递归找 .mutbak 残留（跳过 node_modules / .git / back）。 */
function findMutbak(dir, depth = 0) {
  const out = []
  if (depth > 3) return out
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name.includes('.mutbak')) out.push(path.join(dir, e.name))
    else if (e.isDirectory() && !['node_modules', '.git', 'back'].includes(e.name)) {
      out.push(...findMutbak(path.join(dir, e.name), depth + 1))
    }
  }
  return out
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'c20-codepoint-'))
let storeSource = ''
let hashBefore = ''

try {
  hashBefore = sha256(STORE_SRC)
  storeSource = fs.readFileSync(STORE_SRC, 'utf8')
  console.log(`临时根：${tmpRoot}\n生产 db-store.mjs SHA256：${hashBefore}\n`)

  // ================================================================ ① joinWithBudget
  console.log('=== ① joinWithBudget 码点预算（真实源码 + 系统临时库）===\n')
  const basePath = path.join(tmpRoot, 'c20-base.db')
  const base = createDbStore(basePath, {}, () => {})
  check('临时库位于系统临时目录内（不碰真实 memory.db）',
    typeof base.path === 'string' && base.path.startsWith(tmpRoot), String(base.path))
  base.open()

  for (const r of runBudgetCore(base, 'base')) check(r.name, r.ok, r.detail)

  // ================================================================ ② updateText summary
  console.log('\n=== ② updateText summary 兜底口径 ===\n')
  for (const r of runUpdateTextCore(base, 'base')) check(r.name, r.ok, r.detail)
  base.close()

  // ================================================================ ③ 变异自证
  console.log('\n=== ③ 变异自证（系统临时副本，不改生产源码）===\n')

  async function mutatedStore(label, from, to) {
    const count = storeSource.split(from).length - 1
    check(`变异 ${label}：锚点在源码中唯一`, count === 1, `实际匹配 ${count} 处`)
    if (count !== 1) return null
    const dir = path.join(tmpRoot, `mut-${label}`)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'db-store.mjs'), storeSource.replace(from, to), 'utf8')
    // db-store 的相对依赖一并复制，与真实源码完全隔离
    for (const f of ['db-schema.mjs', 'scope-delete.mjs']) {
      fs.copyFileSync(path.join(PLUGIN_DIR, f), path.join(dir, f))
    }
    const mod = await import(pathToFileURL(path.join(dir, 'db-store.mjs')).href)
    return mod.createDbStore(':memory:', {}, () => {})
  }

  const OLD_FALLBACK_BLOCK =
    '        || nextSummary === sliceCodePoints(oldText, 40)\n' +
    '        || nextSummary === oldText.slice(0, 40)'

  const mutations = [
    {
      label: 'M1-marker-not-reserved',
      suite: 'budget',
      describe: '省略标记不计预算（bodyBudget 不扣 markerReserve）',
      from: '      bodyBudget = Math.max(0, limit - markerReserve)',
      to: '      bodyBudget = limit',
    },
    {
      label: 'M7-conservative-lines-length-reserve',
      suite: 'budget',
      describe: 'R17-C20 回退：按 lines.length 保守预留，不按实际省略条数收敛',
      from:
        '      omitted = lines.length - head.length - tail.length\n' +
        '      if (omitted <= 0 || byteLen(markerFor(omitted)) === markerReserve) break\n' +
        '      reserveCount = omitted',
      to:
        '      omitted = lines.length - head.length - tail.length\n' +
        '      break',
    },
    {
      label: 'M2-fallback-marker-unconditional',
      suite: 'budget',
      describe: '单条超预算分支 marker 不看预算直接拼',
      from: "    const marker = byteLen(fallbackMarker) <= limit ? fallbackMarker : ''",
      to: '    const marker = fallbackMarker',
    },
    {
      label: 'M3-utf16-slice-cut',
      suite: 'budget',
      describe: '单条超预算截断退回 UTF-16 slice',
      from: '    let cut = truncateUtf8Bytes(longest, room)',
      to: '    let cut = String(longest).slice(0, room)',
    },
    {
      label: 'M4-drop-sqlite-fallback-compat',
      suite: 'update',
      describe: '去掉 SQLite substr 口径旧兜底识别',
      from: OLD_FALLBACK_BLOCK,
      to: '        || nextSummary === oldText.slice(0, 40)',
    },
    {
      label: 'M5-drop-legacy-slice-compat',
      suite: 'update',
      describe: '去掉旧 JS slice 口径旧兜底识别',
      from: OLD_FALLBACK_BLOCK,
      to: '        || nextSummary === sliceCodePoints(oldText, 40)',
    },
    {
      label: 'M6-summary-utf16-slice',
      suite: 'update',
      describe: '新 summary 退回 UTF-16 slice(0,40)',
      from: '        nextSummary = sliceCodePoints(text, 40)',
      to: '        nextSummary = String(text).slice(0, 40)',
    },
  ]

  for (const m of mutations) {
    console.log(`\n-- ${m.label}：${m.describe}`)
    const s = await mutatedStore(m.label, m.from, m.to)
    if (!s) continue
    let results = []
    let crashed = null
    try {
      s.open()
      results = m.suite === 'budget'
        ? runBudgetCore(s, m.label)
        : runUpdateTextCore(s, m.label)
    } catch (e) {
      crashed = e
    }
    check(`${m.label}：变异体执行不抛错`, crashed === null,
      crashed ? String(crashed?.stack ?? crashed).slice(0, 300) : '')
    const red = results.filter((r) => !r.ok)
    check(`${m.label}：必须让基线断言变红（红 ${red.length} 条）`, red.length >= 1,
      red.length === 0 ? '全绿 = 断言恒真，本脚本空转' : red.slice(0, 4).map((r) => r.name).join('；'))
    if (red.length > 0) console.log(`    红数=${red.length}（示例：${red[0].name}）`)
    try {
      s.close()
    } catch {
      /* ignore */
    }
  }

  // ================================================================ ④ 生产源码与清理
  console.log('\n=== ④ 生产源码未被改动 / 清理 ===\n')
  const hashAfter = sha256(STORE_SRC)
  check('生产 db-store.mjs SHA256 前后一致', hashAfter === hashBefore, `${hashBefore} → ${hashAfter}`)
  const mutbaks = findMutbak(REPO)
  check('无 .mutbak 残留', mutbaks.length === 0, mutbaks.join(', '))
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

check('系统临时目录已清理', !fs.existsSync(tmpRoot), tmpRoot)

console.log(`\n${'─'.repeat(50)}`)
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('  - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
