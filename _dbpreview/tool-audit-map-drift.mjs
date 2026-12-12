/**
 * 一次性只读工具：清点 `docs/项目地图.md` 与当前代码的偏差（第 0 步体检）。
 *
 * 目的：在「重建文档」之前先知道**缺多少**。只输出报告，不改任何文件。
 *
 * 覆盖三类：
 *   A. §2 文件清单 —— 行数比对 + 磁盘上存在但清单没收录的文件
 *   B. 硬统计量 —— §0 代码规模、§11 路由条数、§12 自检项数、表数量
 *   C. 行号引用覆盖 —— L#### 总数、其中带「符号名+L####」配对（可内容校验）的比例
 *
 * 用法：node _dbpreview/tool-audit-map-drift.mjs
 * 退出码恒 0（这是报告工具，不是断言脚本）。
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
)
const MAP = path.join(ROOT, 'docs', '项目地图.md')
const PKG = path.join(ROOT, 'dsh-fatfishdream-memory')

const mapText = fs.readFileSync(MAP, 'utf8')
const mapLines = mapText.split(/\r?\n/)
// ⚠️ 文件末尾的换行会被 split 算成一个空元素 → 必须减掉，否则每份文件都多算 1 行
// （2026-12-11 首跑就因此把 §0 刚校准的几个数又报成「差 1」）。
const lineCount = (p) => {
  const parts = fs.readFileSync(p, 'utf8').split(/\r?\n/)
  return parts[parts.length - 1] === '' ? parts.length - 1 : parts.length
}
const fileCount = (p) => fs.readFileSync(p).length

let drift = 0
const ok = (m) => console.log(`  ✅ ${m}`)
const bad = (m) => {
  drift++
  console.log(`  ❌ ${m}`)
}
const warn = (m) => console.log(`  ⚠️  ${m}`)

console.log('════════ A. §2 文件清单 ════════\n')
// 只解析 §2 与 §3 之间的表格 —— 否则 §5 的函数签名表（同样 `| \`xxx\` | 数字 |`）
// 会被当成文件清单，产生几十条假「文件不存在」。2026-12-11 首跑就踩了这个。
const sec2Start = mapLines.findIndex((l) => /^## 2\./.test(l))
const sec3Start = mapLines.findIndex((l) => /^## 3\./.test(l))
const sec2Lines =
  sec2Start >= 0 && sec3Start > sec2Start ? mapLines.slice(sec2Start, sec3Start) : mapLines
const listedFiles = []
for (const ln of sec2Lines) {
  const m = ln.match(/^\|\s*`([^`]+)`\s*\|\s*(\d+|—)\s*\|/)
  if (m) listedFiles.push({ p: m[1], lines: m[2] === '—' ? null : Number(m[2]) })
}
for (const f of listedFiles) {
  // `a/{x,y}.json` 这种展开写法不是真实路径，跳过
  if (f.p.includes('{')) {
    warn(`花括号展开写法，跳过: ${f.p}`)
    continue
  }
  const abs = path.join(ROOT, f.p)
  if (!fs.existsSync(abs)) {
    bad(`清单写了但磁盘不存在: ${f.p}`)
    continue
  }
  if (f.lines === null) {
    ok(`${f.p}（无行数字段，跳过行数比对）`)
    continue
  }
  const actual = lineCount(abs)
  if (actual === f.lines) ok(`${f.p}  行数 ${actual} = 文档`)
  else bad(`${f.p}  文档 ${f.lines} 行 → 实际 ${actual} 行（差 ${actual - f.lines}）`)
}

// 磁盘上存在但清单没提的 pkg 文件
const pkgFiles = fs
  .readdirSync(PKG)
  .filter((n) => /\.(m?js|yml)$/.test(n) && !n.startsWith('.'))
const listedPkg = new Set(
  listedFiles.map((f) => f.p.replace(/^dsh-fatfishdream-memory\//, '')),
)
for (const n of pkgFiles) {
  if (!listedPkg.has(n)) bad(`磁盘有、§2 清单漏收: dsh-fatfishdream-memory/${n}`)
}

console.log('\n════════ B. 硬统计量 ════════\n')
// §0 代码规模：| 代码规模 | `index.js` N 行 / 约 X KB，client.js M 行 / 约 Y KB |
// ⚠️ 必须行首锚定：版本说明里也有「代码规模」字样（v21 那条），includes 会取错行。
const sizeLine = mapLines.find((l) => /^\|\s*代码规模\s*\|/.test(l))
if (sizeLine) {
  const grab = (name) => {
    const re = new RegExp(name + '[^0-9]*?(\\d+)\\s*行[^0-9]*?(\\d+)\\s*KB')
    const m = sizeLine.match(re)
    return m ? { lines: Number(m[1]), kb: Number(m[2]) } : null
  }
  for (const [name, file] of [
    ['index\\.js', 'index.js'],
    ['client\\.js', 'client.js'],
  ]) {
    const d = grab(name)
    const abs = path.join(PKG, file)
    if (!d) {
      warn(`${file} 在 §0 代码规模里解析不到，跳过`)
      continue
    }
    const al = lineCount(abs)
    const akb = Math.round(fileCount(abs) / 1024)
    if (al === d.lines && Math.abs(akb - d.kb) <= 2) ok(`${file}  ${al} 行 / ${akb}KB = 文档`)
    else bad(`${file}  文档 ${d.lines} 行/${d.kb}KB → 实际 ${al} 行/${akb}KB`)
  }
}
// 存储模块行数（§0 存储模块行）
const modLine = mapLines.find((l) => /^\|\s*存储模块\s*\|/.test(l))
if (modLine) {
  for (const [label, file] of [
    ['db-schema\\.mjs', 'db-schema.mjs'],
    ['db-store\\.mjs', 'db-store.mjs'],
  ]) {
    const re = new RegExp(label + '`?（(\\d+) 行')
    const m = modLine.match(re)
    if (!m) {
      warn(`${file} 在 §0 存储模块里解析不到`)
      continue
    }
    const al = lineCount(path.join(PKG, file))
    if (al === Number(m[1])) ok(`${file}  ${al} 行 = 文档`)
    else bad(`${file}  文档 ${m[1]} 行 → 实际 ${al} 行`)
  }
}

// §11 路由条数：文档标题写「共 N 条」；实际数 routes 数组里的 path:
const routeTitle = mapLines.find((l) => /^## 11\./.test(l) && /共\s*\d+\s*条/.test(l))
if (routeTitle) {
  const docN = Number(routeTitle.match(/共\s*(\d+)\s*条/)[1])
  const js = fs.readFileSync(path.join(PKG, 'index.js'), 'utf8')
  const start = js.indexOf('const routes = [')
  // 从起点做方括号配对，截出数组体
  let depth = 0
  let end = -1
  for (let i = js.indexOf('[', start); i < js.length; i++) {
    if (js[i] === '[') depth++
    else if (js[i] === ']') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const body = end > 0 ? js.slice(start, end) : ''
  const actualN = (body.match(/\bpath:\s*'/g) ?? []).length
  if (actualN === docN) ok(`§11 路由 ${actualN} 条 = 文档「共 ${docN} 条」`)
  else bad(`§11 路由  文档「共 ${docN} 条」→ 实际 routes 数组 ${actualN} 个 path`)
}

// §12 自检项数：文档标题写「N 项」；实际 = expectedEvents 长度 + 固定 checks.push 数
const healthTitle = mapLines.find((l) => /^## 12\./.test(l) && /(\d+)\s*项/.test(l))
if (healthTitle) {
  const docN = Number(healthTitle.match(/(\d+)\s*项/)[1])
  const js = fs.readFileSync(path.join(PKG, 'index.js'), 'utf8')
  const evM = js.match(/const expectedEvents = \[([\s\S]*?)\]/)
  const evN = evM ? (evM[1].match(/'[^']+'/g) ?? []).length : 0
  // runHealthCheck 内除事件循环外的固定 push：inject / command / routes / db / root
  const fixedN = 5
  const actualN = evN + fixedN
  if (actualN === docN) ok(`§12 自检 ${actualN} 项（${evN} 事件 + ${fixedN} 固定）= 文档`)
  else bad(`§12 自检  文档 ${docN} 项 → 实际 ${evN} 事件 + ${fixedN} 固定 = ${actualN}`)
}

// 表数量：文档说「四张业务表 + archive」
const tblLine = mapLines.find((l) => l.includes('四张业务表'))
if (tblLine) {
  const schema = fs.readFileSync(path.join(PKG, 'db-schema.mjs'), 'utf8')
  const tables = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map((m) => m[1])
  const biz = tables.filter((t) => ['profile', 'rules', 'emotion', 'logs'].includes(t))
  ok(`业务表实际 ${biz.length} 张（${biz.join('/')}），另有 archive=${tables.includes('archive')}`)
}

console.log('\n════════ C. 行号引用覆盖 ════════\n')
const allL = mapText.match(/L\d{3,5}/g) ?? []
// 带「符号名 + L####」配对：`symbol`…（L123 / `symbol` L123
const paired = mapText.match(/`[^`\n]+`[^L\n]{0,12}（?L\d{3,5}/g) ?? []
console.log(`  L#### 引用总数        : ${allL.length}`)
console.log(`  带「符号名+L####」配对 : ${paired.length}（这些可做内容级校验）`)
console.log(`  其余（仅行号/表格/代码块）: ${allL.length - paired.length}（多数只判「该行非空」）`)
warn('这是静态粗计，不是精确分类；精确分类由 verify-map 系列各自报告。')

console.log('\n════════ 汇总 ════════\n')
console.log(`  发现偏差 ${drift} 处（A/B 两类的硬缺口；C 类只统计不判对错）`)
console.log('  ⚠️ 本工具只读，未修改任何文件。')
process.exit(0)
