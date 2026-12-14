/**
 * 守卫：变异的「注入值」里**不许出现写死的盘符绝对路径**。
 *
 * ## 这个守卫要挡的那次事故（2026-12-12 现场）
 *
 * `meta-mutation-test.mjs` 里有个变异 `pointer-path-ignores-homedir`，
 * 它把 `pointerPath()` 的 `homedir()` 换成写死的 `'C:/fixed'`：
 *
 *     from: "    return join(homedir(), '.dsh', POINTER_BASENAME)",
 *     to:   "    return join('C:/fixed', '.dsh', POINTER_BASENAME)",
 *
 * 单看这一行毫无问题 —— 它只在跑变异的那几秒里存在。
 * **但变异期间跑的是全量回归**，而回归里 `selfcheck-migrate-root` /
 * `selfcheck-migrate-window` 会**真调** `migrateRoot()` → `writePointer()`，
 * 指针路径由 `pointerPath()` **现算**。于是：
 *
 *     每跑一次 meta-mutation-test → 在 C:\fixed\.dsh\ 落一个 memory-root.json
 *
 * 实测残留（2026-11-29T12:43:03Z）内容是：
 *     {"root": "...\\Temp\\dsh-migroot-mfUnHE\\ok-dst", ...}
 * 那个临时目录早被删了 —— 指针成了孤儿。
 *
 * ## 为什么这个坑特别难发现
 *
 * 1. **没有任何一条断言在看它** —— 它污染的不是被测代码，是**测试自己**的副作用。
 * 2. `run-all` 全绿、`meta-mutation-test` 全 KILLED，两个都**不会红**。
 * 3. 落点是 `C:\` 根目录，用户平时不会翻到；`mkdirSync(..., {recursive:true})`
 *    还会**主动把目录建出来**，连「目录不存在所以写失败」这种兜底都没有。
 * 4. 判据错位：变异想证明的是「不听 homedir」，而**落在哪个盘与判据无关** ——
 *    写成 `C:/fixed` 只是随手挑了个显眼的值。
 *
 * ## 判据（① + ①-b 两道静态，② + ③ 两道例外纪律，缺一不可）
 *
 * **① 静态：`to:` 值里不许有盘符字面量。**
 * 允许动态值（`${MUT_SANDBOX}` 这种），因为它走 `os.tmpdir()`；
 * 只禁**写字面量**，那正是「随手挑个显眼路径」的形状。
 *
 * **①-b 静态：`to:` 值里也不许有**相对路径字面量**（`'./x'` / `'../x'`）。**
 * 2026-12-14 E2 补：盘符判据抓不到 `'./fixed'` —— 但相对路径会按进程 cwd 解析，
 * 变异期间 cwd 是**工作区**，等于把测试的注入值落进工作区（LLM 可随意改写的地盘）。
 * 判据收窄在「引号后紧跟 `./` 或 `../`」的字面量形态：`'.dsh'` 这类点开头的
 * **目录名**后面不是 `/`，不算相对路径，不许误报（守卫自带反向自证）。
 *
 * **② 例外必须自证「注入到这里不可能落盘」。**
 * 光有白名单等于「加一行注释就绕过」。所以每个例外都要指名它作用的脚本，
 * 而本守卫会去**读那个脚本的源码**，断言它里面没有任何写盘点
 * （`writeFileSync` / `mkdirSync` / `writePointer` / `migrateRoot` / `createStore`）。
 * 例：`faultinject-posix-paths` 的 `C:\\` 例外指向 `selfcheck-posix-paths`，
 * 那个脚本全程 `new Function` 沙箱 + 假 fs，一条写语句都没有 —— 可验。
 *
 * **③ 例外不许腐烂。** 白名单条目若已匹配不到任何 `to:` 值，算失败 ——
 * 否则今天豁免的洞，明天代码变了它还挂在那儿。
 *
 * 用法：node _dbpreview/verify-mutation-no-drive-path.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DB = HERE

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}  ← ${detail}`)
  }
}

/**
 * 例外清单。
 *
 * `script` 是「这条 `to:` 值的注入会作用到哪个脚本」，守卫会去读它、证明它不落盘。
 * `contains` 用来判断这条例外是否已腐烂（匹配不到 → 说明代码变了，例外该删）。
 */
const ALLOWLIST = [
  {
    file: 'faultinject-posix-paths.mjs',
    id: 'Windows 默认根改成 C 盘',
    contains: 'C:\\\\',
    script: 'selfcheck-posix-paths.mjs',
    why:
      '注入的是 expandRoot 的 Windows 分支默认值，只是**一个字符串**。' +
      '消费方 selfcheck-posix-paths 全程在 new Function 沙箱里跑，' +
      '它把 writePointer 换成「只记录调用」的假实现，从不碰真实文件系统。' +
      '而且这条守的是「Windows 分支不许被改坏」，必须真的写出一个盘符路径才有意义。',
  },
]

// ---- 扫描范围 ----
const files = fs
  .readdirSync(DB)
  .filter((f) => f.endsWith('.mjs'))
  .filter((f) => f !== path.basename(fileURLToPath(import.meta.url)))
  .filter((f) => !f.startsWith('lib-')) // 工具库，不含变异
  .sort()

// ---- ① 静态：抓所有 `to:` 行 ----
//
// 只认行首（允许缩进）的 `to:`，这是变异表里唯一会注入生产源码的键。
// `from:` 不用管：它是「要在源码里匹配到什么」，本身不产生路径。
const DRIVE_LITERAL = /[A-Za-z]:[\\/]/
// 相对路径字面量（2026-12-14 E2 补）：**引号后紧跟 `./` 或 `../`**（含 `.\\` 反斜杠写法）。
// ⚠️ 判据刻意收窄在「引号开头」：`'.dsh'` 这种点开头的**目录名**后面不是 `/`，
//    不会命中 —— 相对路径判据不许把合法目录名误报成路径。
//    改前实测全仓 `to:` 行 0 处含 `./`，此判据对现状零误伤（见 ③ 的反向自证）。
const REL_PATH_LITERAL = /(['"`])\.\.?[\\/]/
const found = []
const relFound = []
for (const f of files) {
  const text = fs.readFileSync(path.join(DB, f), 'utf8')
  text.split(/\r?\n/).forEach((line, i) => {
    const m = line.match(/^\s*to:\s*(.+?)\s*$/)
    if (!m) return
    if (DRIVE_LITERAL.test(m[1])) found.push({ file: f, line: i + 1, value: m[1], raw: line.trim() })
    if (REL_PATH_LITERAL.test(m[1])) relFound.push({ file: f, line: i + 1, value: m[1], raw: line.trim() })
  })
}

console.log('=== ① `to:` 值里不许有写死的盘符绝对路径 ===\n')
console.log(`  扫描 ${files.length} 个脚本，命中 ${found.length} 处盘符字面量`)

const allowed = []
const violations = []
for (const hit of found) {
  const entry = ALLOWLIST.find((a) => a.file === hit.file && hit.value.includes(a.contains))
  if (entry) allowed.push({ ...hit, entry })
  else violations.push(hit)
}

check(
  '没有未豁免的盘符字面量',
  violations.length === 0,
  violations.map((v) => `${v.file}:${v.line}  ${v.raw}`).join(' | '),
)

console.log(`\n  豁免 ${allowed.length} 处 / 违规 ${violations.length} 处`)

// ---- ①-b 静态：相对路径字面量（2026-12-14 E2 补）----
//  与 ① 同一套豁免纪律（ALLOWLIST 按 file + contains 匹配），
//  现清单里没有相对路径例外 —— 哪天真需要加，也必须走「自证不落盘」那套。
console.log('\n=== ①-b `to:` 值里不许有相对路径字面量（会落进进程 cwd = 工作区）===\n')
console.log(`  命中 ${relFound.length} 处相对路径字面量`)
const relAllowed = []
const relViolations = []
for (const hit of relFound) {
  const entry = ALLOWLIST.find((a) => a.file === hit.file && hit.value.includes(a.contains))
  if (entry) relAllowed.push({ ...hit, entry })
  else relViolations.push(hit)
}
check(
  '没有未豁免的相对路径字面量',
  relViolations.length === 0,
  relViolations.map((v) => `${v.file}:${v.line}  ${v.raw}`).join(' | '),
)
console.log(`\n  豁免 ${relAllowed.length} 处 / 违规 ${relViolations.length} 处`)

// ---- ② 例外必须自证「注入到这里不可能落盘」 ----
console.log('\n=== ② 每个例外都要证明：注入过去也落不了盘 ===\n')

/**
 * 「真的能把路径变成磁盘上的文件」的两种信号 —— 缺一不可地各自成立。
 *
 * ⚠️ 判据第一版写错过（本脚本首跑就抓到了自己）：
 * 原来只查 `writePointer` / `migrateRoot` / `createStore` 这几个**名字**，
 * 而 `selfcheck-posix-paths` 里 `writePointer` 是**注入进沙箱的假实现**
 * （`writePointer: (p) => written.push(p)`）—— 它只是同名，从不碰文件系统。
 * 那种判据会把「安全的例外」判成违规，等于把守卫变成噪音源。
 *
 * 正确的判据是「它有没有能力真的写」，不是「它提没提到那个词」：
 *
 *   A. 调用了 fs 的**写侧** API（writeFileSync / mkdirSync / ...）
 *      —— 沙箱里的假实现不可能产生这两个调用；
 *   B. 或者 import 了**真插件模块**（index.js / db-store.mjs）
 *      —— 只有拿到真 `writePointer` 才可能落盘。
 *
 * 两条都查，让这条判据与「变量名」解耦：
 * 就算有人把假实现改名叫 `realWrite`，判据也不受影响。
 */
const FS_WRITE_CALLS = [
  'writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync',
  'renameSync', 'unlinkSync', 'copyFileSync', 'createWriteStream',
]
const REAL_MODULE_IMPORT = /(?:import|require)\s*\(?\s*['"][^'"]*dsh-fatfishdream-memory\/(?:index\.js|db-store\.mjs)/

for (const a of ALLOWLIST) {
  const p = path.join(DB, a.script)
  if (!fs.existsSync(p)) {
    check(`例外「${a.id}」指向的脚本存在（${a.script}）`, false, '文件不存在，例外无意义')
    continue
  }
  const src = fs.readFileSync(p, 'utf8')
  // 去掉注释再判：注释里提到 migrateRoot 不算落盘能力
  const code = src
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
    .join('\n')
  const fsHits = FS_WRITE_CALLS.filter((w) => code.includes(w))
  const importsReal = REAL_MODULE_IMPORT.test(code)
  check(
    `例外「${a.id}」的消费脚本 ${a.script} 没有真实落盘能力`,
    fsHits.length === 0 && !importsReal,
    [
      fsHits.length ? `调用了 fs 写侧 API：${fsHits.join(', ')}` : '',
      importsReal ? 'import 了真插件模块（拿得到真 writePointer）' : '',
    ].filter(Boolean).join('；'),
  )
  check(`例外「${a.id}」写了理由`, typeof a.why === 'string' && a.why.length >= 30, `长度 ${(a.why ?? '').length}`)
  check(
    `例外「${a.id}」仍在使用（没腐烂）`,
    allowed.some((x) => x.entry === a),
    '匹配不到任何 to: 值 —— 代码已变，请删除这条豁免',
  )
}

// ---- ③ 反向自证：本守卫真的能抓到那个历史形状 ----
//
// 不真的改文件，只把历史上那条 `to:` 喂给同一套判据，确认它会判违规。
// 没有这一段，上面全是「跑完了，都是 0」，与「守卫不存在」看起来一样。
console.log('\n=== ③ 自证：把 2026-12-12 那个真实写法喂进来，必须判违规 ===\n')
{
  const historical = `    return join('C:/fixed', '.dsh', POINTER_BASENAME)`
  const m = `to: "${historical}"`.match(/^\s*to:\s*(.+?)\s*$/)
  check('自证锚点能解析（否则下面一条是空断言）', m !== null)
  const flagged = m !== null && DRIVE_LITERAL.test(m[1])
  check('自证：`C:/fixed` 会被判为盘符字面量（证明 ① 真的能红）', flagged === true)

  // 再看看「修好之后」的形状不该被误报
  const fixed = 'to: `    return join(\'${MUT_SANDBOX}\', \'.dsh\', POINTER_BASENAME)`'
  const m2 = fixed.match(/^\s*to:\s*(.+?)\s*$/)
  const flagged2 = m2 !== null && DRIVE_LITERAL.test(m2[1])
  check('自证：改用 ${MUT_SANDBOX} 后不再被判违规（证明不会误报合法写法）', flagged2 === false)

  // ①-b 的自证（2026-12-14 E2）：相对路径必须抓到；点开头的目录名必须放过。
  // 没有这两条，①-b 与「判据不存在」在报告里长得一样（本项目的老病）。
  const rel = 'to: "    return join(\'./fixed\', \'.dsh\', POINTER_BASENAME)"'
  const m3 = rel.match(/^\s*to:\s*(.+?)\s*$/)
  check('自证锚点能解析（相对路径）', m3 !== null)
  const flagged3 = m3 !== null && REL_PATH_LITERAL.test(m3[1])
  check('自证：`\'./fixed\'` 会被判为相对路径字面量（证明 ①-b 真的能红）', flagged3 === true)
  const dirName = 'to: "    return join(MUT_SANDBOX, \'.dsh\', POINTER_BASENAME)"'
  const m4 = dirName.match(/^\s*to:\s*(.+?)\s*$/)
  const flagged4 = m4 !== null && REL_PATH_LITERAL.test(m4[1])
  check('自证：点开头的目录名 `.dsh` 不算相对路径（证明 ①-b 不会误报）', flagged4 === false)

  // 例外清单本身不许是空的却假装通过
  check('自证：豁免清单非空且每条都带 script（空清单等于判据失效）',
    ALLOWLIST.length > 0 && ALLOWLIST.every((a) => typeof a.script === 'string' && a.script !== ''))
}

console.log('\n' + '─'.repeat(60))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
