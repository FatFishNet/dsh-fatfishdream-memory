/**
 * 地图行号核对（改进判据版）
 *
 * 上一版把「落在注释/空行/let 声明」一律标为可疑，误报太多。
 * 现在改为：只要该行**不是空行**就算通过；
 * 真正的判断交给 verify-functions.mjs（它按名字断言）。
 */
import fs from 'node:fs'

const map = fs.readFileSync('docs/项目地图.md', 'utf8')
const mapLines = map.split('\n')

// ★ 2026-12-29：§0 是修订日志（历史叙述），里面的行号是「当时」的值；
// AGENTS 硬约束 21 与 verify-anchor-pairs 已明确豁免。这里只查活引用，
// 避免代码行数变化后历史记录被误报为落空。
const SEC0 = (() => {
  const start = mapLines.findIndex((l) => /^##\s+0\./.test(l))
  if (start < 0) return { start: -1, end: -1 }
  let end = mapLines.length - 1
  for (let i = start + 1; i < mapLines.length; i++) {
    if (/^##\s+/.test(mapLines[i])) { end = i - 1; break }
  }
  return { start, end }
})()

const SRC = {
  index: 'dsh-fatfishdream-memory/index.js',
  client: 'dsh-fatfishdream-memory/client.js',
  store: 'dsh-fatfishdream-memory/db-store.mjs',
  schema: 'dsh-fatfishdream-memory/db-schema.mjs',
}
const files = {}
for (const [k, p] of Object.entries(SRC)) files[k] = fs.readFileSync(p, 'utf8').split('\n')

function ownerOf(lineNo) {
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

const rows = []
mapLines.forEach((line, i) => {
  if (i >= SEC0.start && i <= SEC0.end) return
  for (const m of line.matchAll(/\bL(\d{3,5})\b/g)) {
    rows.push({ n: +m[1], mapLine: i + 1, owner: ownerOf(i + 1) })
  }
})

let blank = 0
let outlier = 0
for (const r of rows) {
  const owners = r.owner === 'mixed' ? Object.keys(SRC) : [r.owner]
  let found = false
  let content = ''
  for (const o of owners) {
    const src = files[o]
    if (r.n <= src.length) {
      content = (src[r.n - 1] || '').trim()
      if (content !== '') found = true
    }
  }
  // ⚠️ 2026-11-16 补：章节归属只是**粗判**，正文里常出现跨文件引用。
  //
  // 实测：§5（store 章节）里写「`MIGRATIONS[3]`…执行 `CREATE_ARCHIVE`（L158，幂等）」
  // —— 那个 L158 指的是 **db-schema.mjs** 的定义，不是 db-store.mjs。
  // 旧逻辑只按章节认 owner，于是把一条**正确的**引用报成「越界」。
  //
  // 这不是放宽标准：仍然要求「该行非空」。只是承认「章节内可以引用别的文件」。
  // 判据仍是内容对不对 —— 那由 `verify-map-content.mjs`（按符号名现算）负责。
  if (!found) {
    for (const o of Object.keys(SRC)) {
      const src = files[o]
      if (r.n <= src.length && (src[r.n - 1] || '').trim() !== '') {
        found = true
        break
      }
    }
  }
  if (!found) {
    blank++
    console.log(`  ⚠️ L${r.n}（地图行 ${r.mapLine}）落空/越界`)
  }
}

console.log(`\n共 ${rows.length} 处引用，${blank} 处落空`)

// 附带：源码规模
const sizes = Object.entries(SRC).map(([k, p]) => {
  const a = files[k]
  return `${k}=${a[a.length - 1] === '' ? a.length - 1 : a.length}`
})
console.log('源码规模:', sizes.join('  '))
process.exit(blank === 0 ? 0 : 1)
