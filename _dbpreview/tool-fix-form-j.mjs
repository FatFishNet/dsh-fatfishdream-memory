/**
 * 一次性修复工具（2026-12-13）：按符号名重算「形态 J」的行号。
 *
 * ## 为什么需要它
 *
 * `tool-recalc-map.mjs` 只修它认识的那些形态，AGENTS.md 明确记着
 * 「§3.3 的 26 处形态 J 不自动修」。所以每次 index.js 行数变化后，
 * 这 25~26 处都要人工重算 —— 本次 IL 提升改动 +48 行，全部偏移。
 *
 * ## 形态 J 长这样
 *
 *     L4237  fn:apply                   apply 定义
 *     L4459  decl:dbPath                dbPath 声明
 *     L4675  call:systemPrompt.context  注入层
 *     L5362  lit:'session/event'        标记写入监听
 *
 * 第一列是行号，第二列是 `类型:符号名`，后面是说明。
 *
 * ## 怎么算真实行号
 *
 * 按类型分别找：
 *   - `fn:X`   → `function X(` / `async function X(` / `const X = (` / `const X = async`
 *   - `decl:X` → `const X` / `let X`
 *   - `lit:'X'`→ 源码里该字符串字面量**第一次出现**的行
 *   - `call:X` → 该调用点**第一次出现**的行
 *
 * ⚠️ 这是**辅助工具**，改完必须跑 verify-map-forms 复验。
 *    工具算错的情况（同名符号多处定义）由复验脚本抓出来。
 *
 * 用法：
 *   node _dbpreview/tool-fix-form-j.mjs          # 只报告，不写
 *   node _dbpreview/tool-fix-form-j.mjs --write  # 写回
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const MAP = path.join(REPO, 'docs/项目地图.md')
const INDEX = path.join(REPO, 'dsh-fatfishdream-memory/index.js')

const WRITE = process.argv.includes('--write')

const srcLines = fs.readFileSync(INDEX, 'utf8').split('\n')

/** 去掉行首行尾空白后的源码行，用于判「这行是不是注释」。 */
const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line)

/**
 * 找 `fn:name` 的定义行（1-based）。
 *
 * 为什么同时认 `function` 和 `const X =`：本项目两种写法都有
 * （模块级工具函数多是后者，export 的多是前者）。
 * 跳过注释行 —— 注释里提到函数名不算定义。
 */
function findFn(name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pats = [
    new RegExp(`^\\s*(?:export\\s+)?async\\s+function\\s+${esc}\\s*\\(`),
    new RegExp(`^\\s*(?:export\\s+)?function\\s+${esc}\\s*\\(`),
    new RegExp(`^\\s*(?:export\\s+)?const\\s+${esc}\\s*=\\s*(?:async\\s*)?\\(`),
    new RegExp(`^\\s*(?:export\\s+)?const\\s+${esc}\\s*=\\s*(?:async\\s*)?function`),
  ]
  for (let i = 0; i < srcLines.length; i++) {
    const line = srcLines[i]
    if (isComment(line)) continue
    for (const p of pats) if (p.test(line)) return i + 1
  }
  return null
}

/** 找 `decl:name` 的声明行。 */
function findDecl(name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pats = [
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:export\\s+)?async\\s+function\\s+${esc}\\s*\\(`),
    new RegExp(`^\\s*(?:export\\s+)?function\\s+${esc}\\s*\\(`),
  ]
  for (let i = 0; i < srcLines.length; i++) {
    const line = srcLines[i]
    if (isComment(line)) continue
    for (const p of pats) if (p.test(line)) return i + 1
  }
  return null
}

/**
 * 找字符串字面量 `lit:'xxx'` 第 `nth` 次出现的行。
 *
 * ## 为什么需要 nth（2026-12-13 实踩）
 *
 * `lit:'session/event'` 在本项目里有 **4 个不同监听点**
 * （标记写入 / 情绪录入 / 补记 / 另一处），地图里是 4 行独立条目。
 * 第一版工具只取「第一次出现」，于是两个条目都被算到 L5410 ——
 * 三行地图指向同一行，**看起来修好了，其实把三条独立记录压成了一条**。
 *
 * 判据：同一个字面量在地图里出现几次，就要能按第几次出现分别定位。
 * 这个「第几次」由地图里的**说明词**决定（如「标记写入监听」vs「情绪录入监听」），
 * 因此由调用方先按说明词选出要第几次，再传进来。
 */
function findLitAt(literal, nth = 1) {
  const needle = literal.trim()
  let seen = 0
  for (let i = 0; i < srcLines.length; i++) {
    if (isComment(srcLines[i])) continue
    if (srcLines[i].includes(needle)) {
      seen++
      if (seen === nth) return i + 1
    }
  }
  return null
}

/** 找 `call:xxx` 第一次出现的行。 */
function findCall(name) {
  for (let i = 0; i < srcLines.length; i++) {
    const line = srcLines[i]
    if (isComment(line)) continue
    // ⚠️ 不能只认 `name(` —— 地图里有的条目记的是「被当成参数传给 setTimeout」
    //    这类调用点（`setTimeout(checkWritableRoot, 1500)`），没有紧邻的括号。
    //    两种都算。
    if (line.includes(name + '(') || new RegExp(`\\b${name}\\s*[,)]`).test(line)) return i + 1
  }
  return null
}

/**
 * 说明词 → 该用第几次出现。
 *
 * 只在「同一个符号名/字面量在地图里有多条」时才需要。
 * 键是地图行尾的说明词（能唯一区分那条记录），值是第几次出现。
 * 没列在这里的一律按第 1 次。
 */
const NTH_BY_NOTE = {
  "lit:'session/event'|标记写入监听": 1,
  "lit:'session/event'|情绪录入监听": 2,
}

const mapText = fs.readFileSync(MAP, 'utf8')
const mapLines = mapText.split('\n')

// 形态 J 的行：第一列是裸 `L####`，第二列是 `类型:符号`
const FORM_J = /^L(\d+)(\s+)(fn|decl|lit|call):(.+?)(\s{2,}.*)?$/

let changed = 0
let unresolved = 0
const report = []

for (let i = 0; i < mapLines.length; i++) {
  const line = mapLines[i]
  const m = FORM_J.exec(line.trim())
  if (!m) continue

  const [full, oldNo, , kind, symbolRaw] = m
  let symbol = symbolRaw.trim()
  // 说明列（两空格以上分隔）已在正则里吃掉；但有些行符号名后只有一空格
  // 所以要再按「空白 + 中文/说明」切一次
  const cut = symbol.search(/\s+(?=\S*[\u4e00-\u9fa5（(←])/)
  if (cut > 0) symbol = symbol.slice(0, cut).trim()

  // 说明词（用于消歧）：**直接用正则捕获组里的尾段**，不要对整行再跑 `\s{2,}`。
  //
  // ⚠️ 2026-12-13 实踩：我原来写 `line.match(/\s{2,}([^\s].*)$/)`，
  //    它匹配的是**符号名前面的那两个空格**，于是 note 变成
  //    `lit:'session/event'        标记写入监听…` —— 前缀永远对不上，
  //    消歧规则静默失效、两个条目仍指向同一行。
  //    正则里已经捕获了尾段（第 5 组），直接用。
  const note = (m[5] ?? '').trim()
  // 用说明词前缀匹配（说明词可能带括号补充）
  let nth = 1
  for (const [k, v] of Object.entries(NTH_BY_NOTE)) {
    const [keyPart, notePart] = k.split('|')
    if (keyPart === `${kind}:${symbol}` && note.startsWith(notePart)) { nth = v; break }
  }

  let real = null
  if (kind === 'fn') real = findFn(symbol)
  else if (kind === 'decl') real = findDecl(symbol)
  else if (kind === 'lit') real = findLitAt(symbol, nth)
  else if (kind === 'call') real = findCall(symbol)

  if (real === null) {
    unresolved++
    report.push(`? L${oldNo} ${kind}:${symbol} —— 找不到定义`)
    continue
  }

  if (String(real) === String(oldNo)) continue

  // 只替换行首的那个 L####，其余保持原样
  const oldNum = `L${oldNo}`
  const newNum = `L${real}`
  mapLines[i] = line.replace(oldNum, newNum)
  changed++
  report.push(`  L${oldNo} → L${real}  ${kind}:${symbol}`)
}

console.log(report.join('\n'))
console.log(`\n可改 ${changed} 处，找不到 ${unresolved} 处。`)

if (!WRITE) {
  console.log('（只报告，未写入；加 --write 才写）')
  process.exit(unresolved > 0 ? 1 : 0)
}

if (changed > 0) {
  fs.writeFileSync(MAP, mapLines.join('\n'), 'utf8')
  console.log('已写入 ' + MAP)
}
process.exit(unresolved > 0 ? 1 : 0)
