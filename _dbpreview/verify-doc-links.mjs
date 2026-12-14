/**
 * 核对文档里引用的文件路径是否真实存在 —— 防止开源后断链。
 *
 * 只查「仓库内相对路径」，跳过 HTTP、绝对路径、代码块里的注释性引用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 从脚本自身位置推仓库根，别写死绝对路径（2026-11-13 工作区改名踩过）
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const DOCS = [
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'docs/项目地图.md',
  'docs/维护手册.md',
  'docs/TESTING.md',
  'docs/DECISIONS.md',
  'docs/TODO.md',
  // ★ 2026-11-28 补漏：`docs/踩坑清单.md` 是 11-26 精简 AGENTS.md 时新建的
  //   **正文落点**（39 KB，39 条教训的完整正文），全仓引用它最多的一份文档，
  //   却**从来不在这个清单里** —— 上游写得再严，它断了也没人报警。
  //   判据同 L53-60 那条盲区：一份不覆盖被测物的绿，比红更危险。
  //   本次与「73→75」修正一起做：先让它被查，才谈得上数字准。
  'docs/踩坑清单.md',
  // ★ 2026-12-12 拆出：清单 44.8KB「大到没法看」→ 判据进清单、完整案例进详录。
  //   详录同样是「正文落点」，必须一起被查（同 11-28 那条盲区判据）。
  'docs/踩坑详录.md',
  // ★ 2026-12-01 补登记：`docs/项目文档与Agent指令整理规范.md`。
  //   它就是「怎么组织文档」的那份规矩，**自己不在核对范围里**说不过去。
  //   判据与上面 11-28 那条完全相同：一份不覆盖被测物的绿，比红更危险。
  //   ⚠️ 同一个坑在 5 天里出现两次，说明「新增文档要顺手加进 DOCS」这件事
  //      靠记性不靠谱 —— 已在规范 §10 里列为待补的自动化检查。
  'docs/项目文档与Agent指令整理规范.md',
  // ★ 2026-12-14 补登记：测试机用例（0.3.0-rc.1 宿主）。它是「换宿主版本后怎么回归」的
  //   唯一落点，正文里引用了 docs-dsh-api 与源码路径 —— 不查它，链接断了没人报警。
  //   判据与 11-28 / 12-01 那两次补登记完全相同：一份不覆盖被测物的绿，比红更危险。
  'docs/测试用例-0.3.0-rc.1.md',
  // ★ 2026-12-14 补登记：攻击测试用例（与功能用例配套，专测「防线真的存在吗」）。
  //   与上面同一判据：正文里引用了源码路径与 `_dbpreview/` 脚本名，不查它，
  //   一旦源码改名链接断开，没有任何报警。
  'docs/攻击测试用例-0.3.0-rc.1.md',
  // 包内文档（2026-11-14 重写）：随 npm 分发，所以**链接只能指向包内文件**，
  // 不能引用 docs/ —— 那个目录不在 package.json 的 files 里，装了看不到。
  'dsh-fatfishdream-memory/README.md',
  'dsh-fatfishdream-memory/STORAGE.md',
]

/** 从 markdown 里抽反引号路径与 markdown 链接目标 */
function extractRefs(text) {
  const refs = new Set()

  // 1. 反引号里的仓库相对路径：`_dbpreview/xxx.mjs`、`docs/xxx.md`、`dsh-fatfishdream-memory/xxx.js`
  for (const m of text.matchAll(/`([A-Za-z0-9_.\-\/]+\.(?:mjs|js|md|json|yml|yaml|svg|db))`/g)) {
    refs.add(m[1])
  }

  // 2. markdown 链接 [text](path) —— 只取仓库相对路径
  for (const m of text.matchAll(/\]\(([^)]+)\)/g)) {
    const target = m[1].split('#')[0].trim()
    if (target === '') continue
    if (/^(https?:|mailto:|data:)/.test(target)) continue
    refs.add(target)
  }

  return [...refs]
}

/** 判断这个引用是否「应该存在于仓库里」 */
function shouldCheck(ref) {
  if (/^(https?:|mailto:|data:|\/|[A-Za-z]:)/.test(ref)) return false
  if (ref.startsWith('#')) return false
  // ★ 2026-11-26 修盲区：`docs/` 下的文档用 `../_archive/x.md` 指向归档文件时，
  //   这条引用以 `../` 开头 —— 下面那组前缀**一个都匹配不上**，于是被静默跳过。
  //   实测：归档 5 份文档后新加的 3 处 `../_archive/...` 链接**完全没被核对**，
  //   而脚本照样报「69 处，全部存在」。
  //   这正是本项目反复记的「检测器有盲区，而且它不会告诉你」——
  //   **一份不覆盖被测物的绿，比红更危险。**
  //   判据：只要是相对路径且带目录分隔符（`../` 或 `docs/` 这类），就必须核对。
  if (ref.startsWith('../')) return true
  // 只查带明确目录前缀的引用。
  // 不查裸文件名（`index.js`、`facts.md` 这类）—— 文档正文里常拿它当
  // 「某个文件」的口语指代，真身可能在 dsh-fatfishdream-memory/ 下或根本是已归档的概念，
  // 一律当断链会产生大量误报（2026-11-13 实测 27 处全是误报）。
  const prefixes = ['docs/', 'dsh-fatfishdream-memory/', '_dbpreview/', '_archive/', 'locale/']
  return prefixes.some((p) => ref.startsWith(p))
}

let checked = 0
let missing = []
/**
 * 缺失的文档本体（2026-12-13 批 0 新增）。
 *
 * ## 原来这个变量不存在，于是最坏的情况报的是绿
 *
 * 原逻辑：`if (!fs.existsSync(docPath)) { console.log('⚠️ 文档本身不存在'); continue }`
 * 于是**把 5 份文档全移走**，脚本输出的是：
 *
 *     共核对 0 处引用
 *     ✅ 全部存在，无断链          ← exit 0
 *
 * 「0 处」和「全部存在」放在一起，读者只会看到后半句。
 * 这是本项目记过的「一份不覆盖被测物的绿，比红更危险」的最纯粹形态。
 *
 * 判据：**文档在清单里 = 它必须存在**。清单是我们自己维护的，不是发现出来的 ——
 * 少一份就说明有人搬走/改名却没同步清单，那本身就是一次需要报警的事故。
 */
const absentDocs = []

for (const doc of DOCS) {
  const docPath = path.join(ROOT, doc)
  if (!fs.existsSync(docPath)) {
    console.log(`❌ 文档本身不存在: ${doc}`)
    absentDocs.push(doc)
    continue
  }
  const text = fs.readFileSync(docPath, 'utf8')
  const docDir = path.dirname(docPath)

  for (const ref of extractRefs(text)) {
    if (!shouldCheck(ref)) continue
    checked++
    // 引用可能是相对文档所在目录，也可能相对仓库根
    const a = path.resolve(docDir, ref)
    const b = path.resolve(ROOT, ref)
    if (!fs.existsSync(a) && !fs.existsSync(b)) {
      missing.push({ doc, ref })
    }
  }
}

console.log(`\n共核对 ${checked} 处引用`)
if (missing.length === 0) {
  console.log('✅ 全部存在，无断链')
} else {
  console.log(`❌ ${missing.length} 处断链：\n`)
  for (const m of missing) console.log(`  ${m.doc}  →  ${m.ref}`)
}

// 2026-12-13 批 0：文档本体缺失必须红（原先是 ⚠️ + continue → 全缺时报绿）
if (absentDocs.length > 0) {
  console.log(`\n❌ ${absentDocs.length} 份文档本体缺失，共核对 ${checked} 处引用不是「全部存在」：`)
  for (const d of absentDocs) console.log(`  - ${d}`)
  console.log('  处置：文档被搬走 → 同步更新本脚本的 DOCS 清单；否则把它放回来。')
}

process.exit(missing.length === 0 && absentDocs.length === 0 ? 0 : 1)
