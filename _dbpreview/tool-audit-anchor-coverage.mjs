/**
 * 只读体检：量化「行号引用加固（方案 A）」上线前的现状。
 *
 * 只输出报告，**不改任何文件**、不进入 `run-all.mjs` 的 SCRIPTS。
 *
 * 输出四块：
 *   A. 各文档 L#### 总数 / 带锚点数 / 裸数字数
 *
 *   ⚠️ 2026-12-12：**A 段的「带锚点」只数形态 J**（行首 `L####  类型:符号`）。
 *   它**不是**权威口径 —— 权威值看 `verify-anchor-pairs.mjs` 的输出
 *   （那个会把 K1/K2/K5/K3/K4/K6b 都算进去，当前 53 锚点 / 71 裸）。
 *   本工具保留形态 J 计数只是为了对比「最严格的那种写法覆盖了多少」，
 *   **不要把这里的「裸=97」当成未加固总数** —— 会多算。
 *   B. 裸数字里，指向注释行或空行的有多少（= verify-map 盲区③ 的实际暴露面）
 *   C. 文件名:行号 形态（盲区②）逐条现算
 *   D. 5 位行号（盲区①）逐条现算
 *
 * 用法：node _dbpreview/tool-audit-anchor-coverage.mjs
 * 退出码恒 0（报告工具，不是断言脚本）。
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
)

const SRC = {
  index: 'dsh-fatfishdream-memory/index.js',
  client: 'dsh-fatfishdream-memory/client.js',
  store: 'dsh-fatfishdream-memory/db-store.mjs',
  schema: 'dsh-fatfishdream-memory/db-schema.mjs',
  scopedel: 'dsh-fatfishdream-memory/scope-delete.mjs',
}
const srcLines = {}
for (const [k, p] of Object.entries(SRC)) {
  const parts = fs.readFileSync(path.join(ROOT, p), 'utf8').split(/\r?\n/)
  srcLines[k] = parts[parts.length - 1] === '' ? parts.slice(0, -1) : parts
}

const DOCS = [
  'docs/项目地图.md',
  'docs/维护手册.md',
  'docs/踩坑详录.md',
  'docs/审查判据.md',
  'docs/TESTING.md',
  'docs/TODO.md',
  'docs/DECISIONS.md',
  'CHANGELOG.md',
  'AGENTS.md',
]

const isComment = (t) => /^\s*(\/\/|\/\*|\*|<!--)/.test(t)
const isBlank = (t) => t.trim() === ''

// 锚点形态：L####  类型:符号名（允许 5 位）
const RE_ANCHORED = /^L(\d{3,5})\s{2,}(fn|decl|call|lit):(\S+?)(?:\s{2,}|\r?$)/

// 地图章节 → 默认文件（沿用 verify-map.mjs 的粗判）
function ownerOfMapLine(mapLines, lineNo) {
  let heading = ''
  for (let i = lineNo - 1; i >= 0; i--) {
    const m = mapLines[i].match(/^##\s+(\S+.*)$/)
    if (m) {
      heading = m[1]
      break
    }
  }
  const h = heading.trim()
  if (h.startsWith('3.')) return 'index'
  if (h.startsWith('4.')) return 'schema'
  if (h.startsWith('5.')) return 'store'
  if (h.startsWith('6.')) return 'client'
  if (/^(7|8|9|10|11|12|13)\b/.test(h)) return 'index'
  return 'mixed'
}

console.log('\n════════ A. 各文档 L#### 分布（「带锚点」只数形态 J，非权威口径）════════\n')
let totalAll = 0
let anchoredAll = 0
const perDoc = []
for (const rel of DOCS) {
  const p = path.join(ROOT, rel)
  if (!fs.existsSync(p)) continue
  const text = fs.readFileSync(p, 'utf8')
  const all = text.match(/\bL\d{3,5}\b/g) ?? []
  const anchored = text.split(/\r?\n/).filter((l) => RE_ANCHORED.test(l)).length
  totalAll += all.length
  anchoredAll += anchored
  perDoc.push({ rel, all: all.length, anchored, bare: all.length - anchored })
  console.log(
    `  ${rel.padEnd(24)} L####=${String(all.length).padStart(4)}  带锚点=${String(anchored).padStart(3)}  裸=${String(all.length - anchored).padStart(4)}`,
  )
}
console.log(`\n  合计 L####=${totalAll}，带锚点=${anchoredAll}，裸=${totalAll - anchoredAll}`)

console.log('\n════════ B. 裸数字指向注释行/空行（verify-map 盲区③ 暴露面）════════\n')
const mapPath = path.join(ROOT, 'docs/项目地图.md')
const mapText = fs.readFileSync(mapPath, 'utf8')
const mapLines = mapText.split(/\r?\n/)
let bareTotal = 0
let atBlank = 0
let atComment = 0
const worst = []
mapLines.forEach((line, i) => {
  if (RE_ANCHORED.test(line)) return
  const owner = ownerOfMapLine(mapLines, i + 1)
  for (const m of line.matchAll(/\bL(\d{3,5})\b/g)) {
    const n = +m[1]
    bareTotal++
    const owners = owner === 'mixed' ? Object.keys(SRC) : [owner]
    let hit = null
    for (const o of owners) {
      if (n <= srcLines[o].length) {
        hit = { o, t: srcLines[o][n - 1] ?? '' }
        break
      }
    }
    if (!hit) continue
    if (isBlank(hit.t)) {
      atBlank++
      worst.push({ mapLine: i + 1, n, file: hit.o, why: '空行' })
    } else if (isComment(hit.t)) {
      atComment++
      worst.push({ mapLine: i + 1, n, file: hit.o, why: '注释行' })
    }
  }
})
console.log(`  地图内裸数字引用：${bareTotal} 处`)
console.log(`  其中指向空行：${atBlank} 处`)
console.log(`  其中指向注释行：${atComment} 处  ← 这类「有内容但可能已错位」，verify-map 判它通过`)
console.log(`  合计可疑：${atBlank + atComment} 处（${((atBlank + atComment) / bareTotal * 100).toFixed(1)}%）`)
for (const w of worst.slice(0, 25)) {
  console.log(`     地图 L${w.mapLine}: L${w.n} → ${w.file} ${w.why}`)
}
if (worst.length > 25) console.log(`     …… 共 ${worst.length} 处，只列前 25`)

console.log('\n════════ C. 文件名:行号 形态（盲区②）逐条现算 ════════\n')
const RE_FILELINE =
  /(index\.js|client\.js|db-store\.mjs|db-schema\.mjs|scope-delete\.mjs)\s*:\s*L?(\d{3,5})(?:\s*[-–—]\s*L?(\d{3,5}))?/g
let fileLineCount = 0
mapLines.forEach((line, i) => {
  for (const m of line.matchAll(RE_FILELINE)) {
    fileLineCount++
    const file = m[1]
    const n = +m[2]
    const src = srcLines[Object.keys(SRC).find((k) => SRC[k].endsWith(file))]
    const t = src && n <= src.length ? src[n - 1] : undefined
    const state = t === undefined ? '越界' : isBlank(t) ? '空行' : isComment(t) ? '注释行' : '代码行'
    console.log(`  地图 L${i + 1}: ${file}:${n} → ${state}${t !== undefined ? '  | ' + t.trim().slice(0, 70) : ''}`)
  }
})
console.log(`\n  合计 ${fileLineCount} 处；三个 verify-map-* 脚本对这一形态**全部 0 命中**。`)

console.log('\n════════ D. 5 位行号（盲区①）════════\n')
let fiveCount = 0
mapLines.forEach((line, i) => {
  for (const m of line.matchAll(/\bL(\d{5})\b/g)) {
    fiveCount++
    console.log(`  地图 L${i + 1}: L${m[1]}`)
  }
  // §3.1 裸数字表里的 5 位数字
  const t = line.match(/^\|\s*(\d{5})\s*\|/)
  if (t) {
    fiveCount++
    console.log(`  地图 L${i + 1}: 表内裸数字 ${t[1]}`)
  }
})
// ⚠️ 本行是**描述性输出**，不是用来匹配的正则 —— 第二段讲的是「当时的校验器口径」。
//    2026-12-14：`verify-map-forms` / `faultinject-form-j` 等 6 个校验器的宽度已由
//    `\d{3,4}` 改为 `\d{3,5}`，5 位引用**不再是盲区**；本工具保留这段说明是因为
//    它统计的正是「当年那批被静默丢弃的引用」，改成 `\d{3,5}` 会让记录失真。
console.log(`\n  合计 ${fiveCount} 处；\`\\d{3,4}\` 这类宽度写死的正则匹配不上 5 位 → **连「无法核对」都不进，被静默丢弃**（2026-12-14 起校验器已放宽到 \`\\d{3,5}\`，本条是历史口径说明）。`)

console.log('\n════════ 汇总 ════════\n')
console.log(`  地图 L#### 总数        : ${(mapText.match(/\bL\d{3,5}\b/g) ?? []).length}`)
console.log(`  其中带锚点 / 裸         : ${anchoredAll} / ${totalAll - anchoredAll}（全文档）`)
console.log(`  裸数字里指向空行/注释行 : ${atBlank + atComment}`)
console.log(`  文件名:行号 形态        : ${fileLineCount}`)
console.log(`  5 位行号                : ${fiveCount}`)
console.log('\n  ⚠️ 本工具只读，未修改任何文件。')
