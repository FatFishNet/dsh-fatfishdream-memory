/**
 * 回归：记忆目录 / 数据库文件的权限收窄（`dir-perms.mjs`，2026-12-04）。
 *
 * ## 为什么需要它
 *
 * `memory.db` 的 `archive` 表存着**全部对话原文**，而目录的默认权限是 Windows
 * 继承出来的 `BUILTIN\Users:(I)(OI)(CI)(M)` —— **同一台电脑上的其他用户账号
 * 可以直接读走全部记忆**。`dir-perms.mjs` 就是收窄它的那段代码。
 *
 * 这类「安全加固」代码有一个共同特点：**它坏了不会报错**。
 * 收窄失败只是日志里少一行，插件照常启动、记忆照常可读写，谁也不会发现。
 * 按本项目判据，那就等于**零覆盖** —— 所以必须把它钉成断言。
 *
 * ## 这个脚本守什么（四类，缺一类就等于没测）
 *
 * | # | 判据 | 漏了它会怎样 |
 * |---|---|---|
 * | A | **失败必须降级，绝不抛** | 抛了就会打断 `ensureLayout` → 插件起不来。加固变成启动前提 |
 * | B | **改完必须仍可读** | 收窄过头 = 把插件自己锁在门外，比不加固更糟 |
 * | C | **确实收窄了** | 只断言「没抛」的话，一个什么都不做的实现也能全绿 |
 * | D | **发布不漏文件** | `files` 少一项 → npm 包里没有该模块 → 装上去直接 import 失败 |
 *
 * ## ⚠️ 夹具的形态必须与真实记忆目录一致（2026-12-04 实测得出，这是本脚本的关键设计）
 *
 * 第一版夹具用 `icacls <dir> /grant BUILTIN\Users:(OI)(CI)M` **直接给目录授权**，
 * 结果无论 `dir-perms.mjs` 有没有干活，`Users` 都留在 ACL 上 —— 断言恒假红。
 * 实测原因：
 *
 *     显式 ACE   → `/inheritance:r` **去不掉**（它只管继承来的）
 *     继承 ACE   → `/inheritance:r` 能去掉
 *
 * 而真实记忆目录的 `Users` / `Authenticated Users` 恰恰是**从盘根继承来的**
 * （`dsh-fatfishdream-memory` 的默认 ACL 就是这样）。所以夹具必须也做成
 * **「父目录显式授权 → 子目录继承」**：
 *
 *     父目录 icacls /grant BUILTIN\Users:(OI)(CI)M
 *     └─ 子目录 mkdir 出来 → 自动继承 (I) 标记的 Users → 形态与真实目录一致
 *
 * 顺带记一条：`os.tmpdir()` 本身**不含** `Users`（实测只有 SYSTEM /
 * Administrators / 当前用户），所以它**不能**当「宽松目录」的样本。
 * 能当样本的是 `C:\Windows`（第 6 段用它做真·反向验证）。
 *
 * ## 反向验证（第 6 段，本项目硬性要求）
 *
 * 光有正向断言是不够的：一个恒真的判据、一个永远匹配不上的正则、
 * 一段根本走不到的分支，在报告里和「真的守住了」长得一模一样。
 * 所以第 6 段做四件事，每一件都在证明「前面那条绿不是白给的」：
 *
 *   R1 判据本身会红 —— 不存在的路径，「可读」判据必须返回 false
 *   R2 对照组 —— 同一个夹具**不做收窄**时，「无宽松条目」判据必须为真
 *   R3 变异模块 —— 把 `canRead` 改成恒 false，模块必须返回 `DEGRADED`
 *      （证明「改完验收 + 回滚」那条分支真的会被走到，不是死代码）
 *   R4 宽松判据逐项验证 —— SDDL 里的 `BU` / `AU` / `WD`（以及原始 SID 形态）
 *      各自必须能被认出来，且当前用户 / SYSTEM / Administrators 不能被误判
 *
 * ## 只碰临时目录
 *
 * 全程只在 `os.tmpdir()` 下建临时目录，**绝不碰 `D:\dsh-fatfishdream-memory`**。
 * 第 3 段用 `touched[]` 记录每一个传给 `securePathPerms` 的路径，
 * 最后断言它们全都在临时目录里 —— 这条不是形式主义：本脚本自己就是要
 * 修改 ACL 的，走错一步就是真的动了用户的记忆目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// ---- 断言工具（与 selfcheck-route-guard / verify-eol / selfcheck-arrow-detection 同形）----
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

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SRC_DIR = path.join(REPO, 'dsh-fatfishdream-memory')
const MOD_PATH = path.join(SRC_DIR, 'dir-perms.mjs')
const INDEX_PATH = path.join(SRC_DIR, 'index.js')
const PKG_PATH = path.join(SRC_DIR, 'package.json')

const IS_WIN = process.platform === 'win32'
const SENTINEL = 'dsh-dir-perms-sentinel\n'

// ============================================================
// 通用小工具
// ============================================================

/** 跑一条 icacls，返回 stdout；失败返回 null（**不抛** —— 与模块同款纪律） */
async function icaclsOut(args) {
  try {
    const { stdout } = await execFileAsync('icacls', args, { windowsHide: true, timeout: 10_000 })
    return stdout ?? ''
  } catch {
    return null
  }
}

/**
 * 「这个目录现在还能不能用」——独立实现，不借用模块内部的 `canRead`
 * （B07 起模块的 canRead 也已改成真读；测试侧仍保留自己的探针，避免两边同盲）。
 *
 * 为什么测试要更严：`statSync` 在 Windows 上**只要目录项还在就能成功**，
 * 即使你读不了里面的东西。而「锁在门外」的现实形态是
 * 「stat 能过、readdir 报 EACCES」。用 stat 当验收，正是模块头注释里
 * 承认的那个盲区；测试这一侧不该继承同一个盲区。
 */
function probeReadable(dir, file) {
  const out = { stat: false, list: false, content: false, why: '' }
  try {
    fs.statSync(dir)
    out.stat = true
  } catch (e) {
    out.why += `stat:${e?.code ?? e} `
  }
  try {
    out.list = fs.readdirSync(dir).includes(path.basename(file))
  } catch (e) {
    out.why += `readdir:${e?.code ?? e} `
  }
  try {
    out.content = fs.readFileSync(file, 'utf8') === SENTINEL
  } catch (e) {
    out.why += `read:${e?.code ?? e} `
  }
  return out
}

/**
 * 扫源码里的花括号配对，**跳过注释与字符串**。
 *
 * ## 为什么不能用裸的字符计数
 *
 * `index.js` 的注释里大量出现 `{ ...st }`、`{ target: 'root' }` 这类片段
 * （它们本身就是真实代码的引用）。裸数 `{` / `}` 会把配对算错，
 * 于是「这条调用在不在 try 里」会给出**看起来成立、实际错误**的结论 ——
 * 正是本项目「检测器本身有盲区」的第 N 种形态。
 *
 * 模板字符串里的 `${}` 被整体当成字符串内容跳过：那里面即使有花括号，
 * 也是内部配平的，跳过不影响**外层**配对结果。
 */
function bracePairs(src) {
  const stack = []
  const pairs = []
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      if (nl < 0) break
      i = nl
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) break
      i = end + 2
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      i = skipString(src, i)
      continue
    }
    if (c === '{') stack.push(i)
    else if (c === '}') {
      const open = stack.pop()
      if (open !== undefined) pairs.push({ open, close: i })
    }
    i++
  }
  return pairs
}

function skipString(src, i) {
  const q = src[i]
  i++
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2
      continue
    }
    if (src[i] === q) return i + 1
    i++
  }
  return i
}

/** 所有 `try { ... }` 的区间（开括号 / 闭括号位置） */
function trySpans(src) {
  const spans = []
  for (const p of bracePairs(src)) {
    if (/\btry\s*$/.test(src.slice(Math.max(0, p.open - 12), p.open))) spans.push(p)
  }
  return spans
}

/** 某个偏移量是否落在任一 try 块内 */
function insideAnyTry(spans, idx) {
  return spans.some((s) => s.open < idx && idx < s.close)
}

const tmpRoots = []
/** 建一个临时目录并登记，供统一清理 */
function makeTmp(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), tag))
  tmpRoots.push(d)
  return d
}

/** 尽力删除并回报是否真的没了 —— 「删不掉」本身就是一条信号 */
function removeTmp(d) {
  try {
    fs.rmSync(d, { recursive: true, force: true })
  } catch {
    /* 删不掉就留给系统，由下面的断言报出来 */
  }
  return !fs.existsSync(d)
}

// ============================================================
console.log('\n=== 1. 模块契约（纯静态，不碰真实目录）===\n')

check('dir-perms.mjs 存在', fs.existsSync(MOD_PATH), MOD_PATH)

let mod = null
let importError = ''
try {
  mod = await import(pathToFileURL(MOD_PATH).href)
} catch (e) {
  importError = `${e?.constructor?.name}: ${e?.message ?? e}`
}
check('dir-perms.mjs 能被 import', mod !== null, importError)

if (mod === null) {
  // 后面每一段都依赖它。**不写 check(..., true) 凑数** —— 直接退出，
  // 免得后面几十条断言因为 `mod` 是 null 而集体变成同一条失败。
  console.log('\n❌ 模块都 import 不了，本测试失效')
  console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
  process.exit(2)
}

const PR = mod.PERMS_RESULT

check('导出 securePathPerms 是函数', typeof mod.securePathPerms === 'function', typeof mod.securePathPerms)
check('导出 securePathPermsMany 是函数', typeof mod.securePathPermsMany === 'function', typeof mod.securePathPermsMany)
check('导出 PERMS_RESULT 是对象', PR !== null && typeof PR === 'object')

const WANT_STATUS = ['APPLIED', 'ALREADY', 'SKIPPED', 'DEGRADED']
for (const k of WANT_STATUS) {
  check(`PERMS_RESULT.${k} 存在且是非空字符串`, typeof PR?.[k] === 'string' && PR[k] !== '')
}
// 值本身也是契约：index.js 里用字面量 'applied' / 'already' 做比较，
// 改了这些字符串会让「失败才记日志」的分支恒真（静默漏日志）。
check("PERMS_RESULT.APPLIED === 'applied'", PR?.APPLIED === 'applied', String(PR?.APPLIED))
check("PERMS_RESULT.ALREADY === 'already'", PR?.ALREADY === 'already', String(PR?.ALREADY))
check("PERMS_RESULT.SKIPPED === 'skipped'", PR?.SKIPPED === 'skipped', String(PR?.SKIPPED))
check("PERMS_RESULT.DEGRADED === 'degraded'", PR?.DEGRADED === 'degraded', String(PR?.DEGRADED))
check('四个状态值互不相同', new Set(WANT_STATUS.map((k) => PR?.[k])).size === 4)
check('没有多余的状态值（新增状态要同步 index.js 与本文档）',
  Object.keys(PR ?? {}).length === 4, Object.keys(PR ?? {}).join(','))

// 零依赖纪律：模块只能 import node: 内置或同目录相对路径
const modSrc = fs.readFileSync(MOD_PATH, 'utf8')
const modImports = [...modSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
check('模块只 import 内置 / 相对路径（零依赖纪律）',
  modImports.length > 0 && modImports.every((s) => s.startsWith('node:') || s.startsWith('./')),
  modImports.join(', ') || '一个 import 都没有？')

// ============================================================
console.log('\n=== 2. 非法输入必须 SKIPPED，且绝不抛（设计约束 1/2）===\n')

// 每一条都用 try/catch 包住并单独断言「确实没抛」。
// 为什么不能只断言 status：抛异常时根本走不到断言，而外层 catch 会把
// 「抛了」渲染成「这条没通过」—— 看不出是哪一种，等于没测出根因。
const BAD_INPUTS = [
  ['无参 securePathPerms()', () => mod.securePathPerms()],
  ["空串 ''", () => mod.securePathPerms('')],
  ['纯空白 "   "', () => mod.securePathPerms('   ')],
  ['null', () => mod.securePathPerms(null)],
  ['undefined', () => mod.securePathPerms(undefined)],
  ['数字 123', () => mod.securePathPerms(123)],
  ['布尔 false', () => mod.securePathPerms(false)],
  ['对象 {}', () => mod.securePathPerms({})],
  ['数组 []', () => mod.securePathPerms([])],
]

for (const [name, call] of BAD_INPUTS) {
  let threw = null
  let r = null
  try {
    r = await call()
  } catch (e) {
    threw = e
  }
  check(`${name} → 不抛`, threw === null,
    threw === null ? '' : `${threw?.constructor?.name}: ${threw?.message ?? threw}`)
  check(`${name} → status = SKIPPED`, r?.status === PR.SKIPPED, JSON.stringify(r))
}

// 返回形状：必须是 { status, reason? }，不能是 undefined / 字符串
{
  const r = await mod.securePathPerms('')
  check('返回对象带 status 字段', r !== null && typeof r === 'object' && 'status' in r, JSON.stringify(r))
  check('SKIPPED 时带 reason（方便排查为什么没做）',
    typeof r?.reason === 'string' && r.reason !== '', JSON.stringify(r))
  // reason 必须是简短标签，不能把整条栈/长路径塞进来
  check('reason 是标签风格（≤40 字符，不含换行）',
    typeof r?.reason === 'string' && r.reason.length <= 40 && !r.reason.includes('\n'),
    String(r?.reason))
}

// ============================================================
console.log('\n=== 3. 真实目录：收窄后必须仍可读（只用临时目录）===\n')

const touched = []
/** 包一层，记录每一个真正传给模块的路径 —— 用来证明没碰真实记忆目录 */
async function secureTracked(target, opts) {
  touched.push(target)
  return mod.securePathPerms(target, opts)
}

// ① 造夹具：父目录显式授权 → 子目录继承（形态与真实记忆目录一致，见文件头）
const base = makeTmp('dsh-dirperms-')
let child = null
let fixtureOk = true
let fixtureWhy = ''

if (IS_WIN) {
  const g = await icaclsOut([base, '/grant', '*S-1-5-32-545:(OI)(CI)M'])
  if (g === null) {
    fixtureOk = false
    fixtureWhy = 'icacls 授权失败（沙箱限制？）'
  }
}
if (fixtureOk) {
  child = path.join(base, 'mem')
  try {
    fs.mkdirSync(child) // Windows 上会继承父目录刚授的 Users；POSIX 上按 umask
    fs.writeFileSync(path.join(child, 'sentinel.txt'), SENTINEL, 'utf8')
  } catch (e) {
    fixtureOk = false
    fixtureWhy = `建子目录失败: ${e?.message ?? e}`
  }
}

check('能造出临时夹具（父目录授权 → 子目录继承）', fixtureOk, fixtureWhy)

if (!fixtureOk) {
  console.log('  ⚠️ 夹具建不起来 —— 第 3 段后面的断言无从谈起，直接记为失败')
  fail++
  bad.push('第 3 段夹具建不起来（见上面的原因）')
} else {
  // ② 基线：夹具必须**真的是宽松的**。
  //    这一步不是形式主义：如果夹具本来就不宽松，模块直接返回 ALREADY，
  //    后面「改完之后不含宽松条目」会**恒真通过**，等于什么都没测。
  let looseBefore = false
  if (IS_WIN) {
    const b = await icaclsOut([child])
    looseBefore = typeof b === 'string' && /BUILTIN\\Users/i.test(b)
    check('基线：夹具改之前确实含 BUILTIN\\Users（继承来的）', looseBefore,
      typeof b === 'string' ? b.split('\n').slice(1, 3).join(' | ') : 'icacls 读不到')
  } else {
    looseBefore = (fs.statSync(child).mode & 0o077) !== 0
    check('基线：夹具改之前的 group/other 权限位不为 0', looseBefore,
      `mode=0o${(fs.statSync(child).mode & 0o777).toString(8)}`)
  }

  // ③ 调一次
  let threw = null
  let r1 = null
  try {
    r1 = await secureTracked(child)
  } catch (e) {
    threw = e
  }
  check('securePathPerms(真实目录) 不抛', threw === null,
    threw === null ? '' : `${threw?.constructor?.name}: ${threw?.message ?? threw}`)
  check('status 是 APPLIED 或 ALREADY（不是 DEGRADED/SKIPPED）',
    r1?.status === PR.APPLIED || r1?.status === PR.ALREADY,
    JSON.stringify(r1) + (r1?.reason ? ` reason=${r1.reason}` : ''))

  // ④ ★ 最重要的一条：不能把自己锁在外面
  const read1 = probeReadable(child, path.join(child, 'sentinel.txt'))
  check('★ 收窄后目录仍可 stat', read1.stat === true, read1.why)
  check('★ 收窄后目录仍可 readdir（还看得见里面的文件）', read1.list === true, read1.why)
  check('★ 收窄后目录里的文件仍能读出原内容', read1.content === true, read1.why)

  // ⑤ 确实收窄了（而不是「什么都没做也算过」）
  if (IS_WIN) {
    const after = await icaclsOut([child])
    if (after === null) {
      check('收窄后能读到 icacls 输出（否则第 ⑤ 组断言无从谈起）', false, 'icacls 失败')
    } else if (r1?.status === PR.ALREADY && looseBefore) {
      // 「改之前是宽松的」+「模块说本来就够严」= 自相矛盾，必须报出来
      check('★ 基线宽松却说 ALREADY → 违规', false, '模块的判定与基线矛盾，不是幂等而是漏改')
    } else {
      check('★ 收窄后不再含 BUILTIN\\Users', !/BUILTIN\\Users/i.test(after), after.split('\n')[0])
      check('★ 收窄后不再含 Authenticated Users', !/Authenticated Users/i.test(after), after.split('\n')[0])
      check('★ 收窄后不再含 Everyone', !/(?:^|\s)Everyone\b/i.test(after), after.split('\n')[0])
      check('收窄后当前用户仍在 ACL 上（不是把所有人都删光）',
        new RegExp(String(process.env.USERNAME ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(after) ||
        /NT AUTHORITY\\SYSTEM/i.test(after),
        after.split('\n')[0])
      // ★★ 2026-12-04 补：SYSTEM 与 Administrators 必须**保留**。
      //
      //   这是实测发现的坑：`icacls /inheritance:r` 会把**所有**继承 ACE 一起去掉，
      //   包括 SYSTEM 和 Administrators。收窄后 `Get-Acl` 里只剩当前用户一条，
      //   看着像「更安全」，实际是隐患：
      //     · 系统备份 / 卷影复制 / 部分杀软与恢复工具以 SYSTEM 身份运作，
      //       没有 SYSTEM 的 ACE 时它们**读不到**这个目录 —— 用户的记忆库会被
      //       漏出备份，而且**没有任何报错**；
      //     · 管理员被彻底挡在外面，出问题时连修复都得先夺回所有权。
      //   收窄的目标是「去掉普通用户」，不是「去掉所有人」。
      //   ⚠️ 这两条断言如果变红，说明有人把 grantSystem/grantAdmins 删了。
      check('★ 收窄后 SYSTEM 仍保留（否则系统备份/杀软读不到，且不报错）',
        /NT AUTHORITY\\SYSTEM/i.test(after), after.split('\n')[0])
      check('★ 收窄后 Administrators 仍保留（否则出问题时无法修复）',
        /BUILTIN\\Administrators/i.test(after), after.split('\n')[0])
    }
  } else {
    const m = fs.statSync(child).mode & 0o777
    check('收窄后 group/other 权限位为 0（等价于 0700）', (m & 0o077) === 0, `mode=0o${m.toString(8)}`)
  }

  // ⑥ 幂等：再调一次必须是 ALREADY，不重复改
  let threw2 = null
  let r2 = null
  try {
    r2 = await secureTracked(child)
  } catch (e) {
    threw2 = e
  }
  check('第二次调用不抛', threw2 === null, threw2 ? String(threw2?.message ?? threw2) : '')
  check('第二次调用 → ALREADY（幂等，不重复改权限）', r2?.status === PR.ALREADY, JSON.stringify(r2))

  const read2 = probeReadable(child, path.join(child, 'sentinel.txt'))
  check('第二次调用后仍可读（幂等没把权限越改越窄）',
    read2.stat === true && read2.list === true && read2.content === true, read2.why)

  // ⑦ 安全边界：以上调用过的每一个路径都必须在临时目录里
  check('★ 全程只对临时目录动过 ACL（没碰真实记忆目录）',
    touched.length > 0 && touched.every((t) => typeof t === 'string' && t.startsWith(base)),
    touched.filter((t) => !(typeof t === 'string' && t.startsWith(base))).join(', '))
}

// ⑧ 清理（第 3 段自己的根）
if (child !== null) {
  const gone = removeTmp(base)
  check('第 3 段临时目录已清理干净', gone,
    gone ? '' : '删不掉 —— 若此时刚做过收窄，说明收窄把自己锁在门外了')
}

// ============================================================
console.log('\n=== 4. securePathPermsMany：逐项独立降级 ===\n')

const base2 = makeTmp('dsh-dirperms-many-')
const dA = path.join(base2, 'a')
const dB = path.join(base2, 'b')
fs.mkdirSync(dA)
fs.mkdirSync(dB)
fs.writeFileSync(path.join(dA, 'sentinel.txt'), SENTINEL, 'utf8')
fs.writeFileSync(path.join(dB, 'sentinel.txt'), SENTINEL, 'utf8')

{
  // 混合：2 个有效 + 5 个非法
  let threw = null
  let many = null
  try {
    many = await mod.securePathPermsMany([dA, '', null, dB, undefined, 123, '   '])
  } catch (e) {
    threw = e
  }
  check('securePathPermsMany(含空串/null/undefined/数字/空白) 不抛', threw === null,
    threw === null ? '' : `${threw?.constructor?.name}: ${threw?.message ?? threw}`)
  check('返回数组长度 = 有效输入数（2）', Array.isArray(many) && many.length === 2,
    `实际 ${Array.isArray(many) ? many.length : typeof many}：${JSON.stringify(many)}`)
  check('返回顺序与有效输入一致', many?.[0]?.target === dA && many?.[1]?.target === dB,
    JSON.stringify(many?.map((x) => x?.target)))
  check('每一项都带 target 与 status',
    Array.isArray(many) && many.every((x) => typeof x?.target === 'string' && typeof x?.status === 'string'))
  check('每一项的 status 都是四个合法值之一',
    Array.isArray(many) && many.every((x) => WANT_STATUS.map((k) => PR[k]).includes(x?.status)),
    JSON.stringify(many?.map((x) => x?.status)))
  check('每一项都真的处理了（不是原样返回 SKIPPED 充数）',
    Array.isArray(many) && many.every((x) => x.status === PR.APPLIED || x.status === PR.ALREADY),
    JSON.stringify(many?.map((x) => x.status)))

  // 逐项独立：一个失败不能连累另一个（这里两个都是好路径，只验证形状不串味）
  const rdA = probeReadable(dA, path.join(dA, 'sentinel.txt'))
  const rdB = probeReadable(dB, path.join(dB, 'sentinel.txt'))
  check('批量收窄后 A 仍可读', rdA.stat === true && rdA.list === true && rdA.content === true, rdA.why)
  check('批量收窄后 B 仍可读', rdB.stat === true && rdB.list === true && rdB.content === true, rdB.why)
}

{
  // 全非法 → 空数组，且不抛
  let threw = null
  let r = null
  try {
    r = await mod.securePathPermsMany(['', null, undefined])
  } catch (e) {
    threw = e
  }
  check('全非法输入 → 不抛', threw === null, threw ? String(threw?.message ?? threw) : '')
  check('全非法输入 → 返回空数组', Array.isArray(r) && r.length === 0, JSON.stringify(r))
}

{
  let threw = null
  let r = null
  try {
    r = await mod.securePathPermsMany([])
  } catch (e) {
    threw = e
  }
  check('空数组 → 不抛', threw === null, threw ? String(threw?.message ?? threw) : '')
  check('空数组 → 返回空数组', Array.isArray(r) && r.length === 0, JSON.stringify(r))
}

// ---- 2026-12-04 补：入参**不是数组**时也必须降级 ----
//
// 这是子代理跑测试时实测出的真实契约缺口（原实现直接 `for (const t of targets)`）：
//   · undefined / null / 123 → 抛 `TypeError: targets is not iterable`
//   · 'str'                  → **字符串可迭代**，于是被逐字符当路径去收权限，
//                              产出 3 条无意义的 degraded 记录（比抛错更隐蔽）
// 违背本模块「任何失败都降级、绝不抛出」的纪律。已修（非数组一律返回 []），
// 这几条断言守着它别再退化。
for (const bad of [undefined, null, 123, 'str', { a: 1 }]) {
  let threw = null
  let r = null
  try {
    r = await mod.securePathPermsMany(bad)
  } catch (e) {
    threw = e
  }
  const label = bad === null ? 'null' : typeof bad === 'string' ? `'${bad}'` : String(bad)
  check(`非数组入参 ${label} → 不抛`, threw === null, threw ? `${threw.constructor.name}: ${threw.message}` : '')
  check(
    `非数组入参 ${label} → 返回空数组（不是逐字符当成路径）`,
    Array.isArray(r) && r.length === 0,
    JSON.stringify(r),
  )
}

{
  const gone = removeTmp(base2)
  check('第 4 段临时目录已清理干净', gone, gone ? '' : '删不掉')
}

// ============================================================
console.log('\n=== 5. 源码级断言（防未来改坏）===\n')

let indexSrc = ''
try {
  indexSrc = fs.readFileSync(INDEX_PATH, 'utf8')
} catch (e) {
  check('能读到 index.js', false, String(e?.message ?? e))
}

if (indexSrc !== '') {
  const fnPair = (() => {
    const m = indexSrc.match(/async\s+function\s+ensureLayout\s*\(\s*\)\s*\{/)
    if (!m) return null
    const open = m.index + m[0].length - 1
    const p = bracePairs(indexSrc).find((x) => x.open === open)
    return p ? { open, close: p.close, body: indexSrc.slice(open, p.close + 1) } : null
  })()

  check('能从 index.js 抽出 ensureLayout 函数体', fnPair !== null,
    '找不到 `async function ensureLayout() {` 或其配对括号 —— 源码结构变了')

  if (fnPair !== null) {
    // 导入
    check("index.js 从 './dir-perms.mjs' 导入 securePathPerms",
      /import\s*\{[^}]*\bsecurePathPerms\b[^}]*\}\s*from\s*['"]\.\/dir-perms\.mjs['"]/.test(indexSrc))

    // 调用
    const callRels = [...fnPair.body.matchAll(/\bsecurePathPerms\s*\(/g)].map((m) => m.index)
    check('ensureLayout 里确实调用了 securePathPerms（不是只 import 不用）',
      callRels.length > 0, '只有 import 没有调用 = 加固根本没生效')

    // 被 try 包住 —— 设计约束 1：失败不能阻断启动
    const spans = trySpans(indexSrc)
    check('能定位 index.js 里的 try 块', spans.length > 0, `trySpans=${spans.length}`)
    if (callRels.length > 0 && spans.length > 0) {
      const outside = callRels
        .map((rel) => fnPair.open + rel)
        .filter((abs) => !insideAnyTry(spans, abs))
      check('★ ensureLayout 里每一处 securePathPerms 调用都被 try 包住（失败不能阻断启动）',
        outside.length === 0,
        `${outside.length} 处调用裸奔在 try 外 —— 权限收窄失败会直接打断 ensureLayout，插件起不来`)
    }

    // try 后面必须有 catch（`try {` 而没 catch 是语法错误，但 `try {} finally {}`
    // 不算「降级」—— finally 不会吞掉异常。所以要单独确认 catch 存在。）
    if (callRels.length > 0) {
      const catchSpans = [...fnPair.body.matchAll(/\}\s*catch\s*(?:\([^)]*\))?\s*\{/g)]
      check('★ ensureLayout 里收窄段带 catch（只有 finally 不算降级）',
        catchSpans.length > 0, '没找到 `} catch` —— 异常不会被吞，加固就成了启动前提')
    }

    // 顺序：mkdir 必须在收窄之前（icacls 对不存在的路径直接失败）
    const mkdirRel = fnPair.body.search(/await\s+mkdir\s*\(/)
    const firstCallRel = callRels.length > 0 ? Math.min(...callRels) : -1
    check('mkdir 在权限收窄之前（目录还不存在时 icacls 会报找不到路径）',
      mkdirRel >= 0 && firstCallRel > mkdirRel,
      `mkdir@${mkdirRel} firstCall@${firstCallRel}`)

    // R09：每一条 permsReport.push 都必须带 detail（含兜底分支，保持字段形状一致）
    const pushes = [...fnPair.body.matchAll(/permsReport\.push\(\{/g)]
    const pushesWithDetail = [...fnPair.body.matchAll(/permsReport\.push\(\{[^}]*\bdetail:/g)]
    check('★ R09 ensureLayout 的每条 permsReport.push 都带 detail（root/逐文件/兜底）',
      pushes.length >= 2 && pushes.length === pushesWithDetail.length,
      `push=${pushes.length} 带detail=${pushesWithDetail.length}`)
  }

  // ============================================================
  // ★★ 2026-12-04 交叉测试发现：**migrateRoot 必须也收窄**。
  //
  // ## 为什么这条是必须的（真实缺口，不是理论）
  //
  // 上面那组断言只守 `ensureLayout` —— 它覆盖的是「启动时的那个 root」。
  // 而 `migrateRoot` 会把 root **换到另一个目录**（`setRoot(nextRoot)`），
  // 新目录带的是**它自己原有的 ACL**：目标若是用户手建的、或从 D 盘根继承的，
  // 就又是 `Authenticated Users:(M)` + `BUILTIN\Users:(R)` 那一套。
  //
  // 也就是说：**迁移一次，加固就丢了**，而且不报错 —— 用户界面显示迁移成功，
  // 只有去 `icacls` 才会发现保护没了。这正是本项目最怕的「静默失效」形态。
  //
  // 判据：凡是**改变 root 的地方**都必须重新收窄。目前是两处
  //（ensureLayout 的首次布局、migrateRoot 的换根），断言逐处点名。
  // 将来若新增第三处换根，这里应同步加一条 —— 别让它悄悄漏掉。
  // ============================================================
  const migratePair = (() => {
    const m = indexSrc.match(/async\s+function\s+migrateRoot\s*\([^)]*\)\s*\{/)
    if (!m) return null
    const open = m.index + m[0].length - 1
    const p = bracePairs(indexSrc).find((x) => x.open === open)
    return p ? { open, close: p.close, body: indexSrc.slice(open, p.close + 1) } : null
  })()

  check('能从 index.js 抽出 migrateRoot 函数体', migratePair !== null,
    '找不到 `async function migrateRoot(...) {` —— 源码结构变了')

  if (migratePair !== null) {
    const mgCalls = [...migratePair.body.matchAll(/\bsecurePathPerms\s*\(/g)].map((m) => m.index)
    check('★★ migrateRoot 里也调用了 securePathPerms（换根后必须重新收窄，否则迁移一次加固就丢了）',
      mgCalls.length > 0,
      '只有 ensureLayout 收窄 = 迁移到新目录后又是默认宽松权限，且不报错')

    // 必须在 setRoot 之后 —— setRoot 之前 root 还是旧值，收窄会搞错对象
    if (mgCalls.length > 0) {
      const setRootRel = migratePair.body.search(/\bsetRoot\s*\(\s*nextRoot\s*\)/)
      check('★ migrateRoot 里的收窄在 setRoot(nextRoot) 之后（之前收窄会作用在旧 root 上）',
        setRootRel >= 0 && Math.min(...mgCalls) > setRootRel,
        `setRoot@${setRootRel} firstCall@${mgCalls.length > 0 ? Math.min(...mgCalls) : -1}`)
    }

    // 同样必须被 try 包住：收权限失败不能让一次成功的迁移失败
    const mgSpans = trySpans(indexSrc)
    if (mgCalls.length > 0 && mgSpans.length > 0) {
      const mgOutside = mgCalls
        .map((rel) => migratePair.open + rel)
        .filter((abs) => !insideAnyTry(mgSpans, abs))
      check('★ migrateRoot 里的收窄也被 try 包住（权限失败不能让迁移失败）',
        mgOutside.length === 0,
        `${mgOutside.length} 处裸奔 —— 收权限失败会把一次成功的迁移变成失败`)
    }

    // R09：migratedPermsNote 的每个赋值分支都带 detail
    const notes = [...migratePair.body.matchAll(/migratedPermsNote\s*=\s*\{/g)]
    const notesWithDetail = [...migratePair.body.matchAll(/migratedPermsNote\s*=\s*\{[^}]*\bdetail:/g)]
    check('★ R09 migrateRoot 的每条 migratedPermsNote 都带 detail（root/逐文件/兜底）',
      notes.length >= 2 && notes.length === notesWithDetail.length,
      `note=${notes.length} 带detail=${notesWithDetail.length}`)
  }

  // R09：两条 diag 原样带上含 detail 的对象（不在调用点剥离字段）
  check("★ R09 diag('dir-perms-degraded') 原样传 permIssues（带 detail）",
    /diag\('dir-perms-degraded',\s*\{\s*items:\s*permIssues\s*\}\s*\)/.test(indexSrc))
  check("★ R09 diag('root-migrate-perms-degraded') 原样传 result.permsNote（带 detail）",
    /diag\('root-migrate-perms-degraded',\s*result\.permsNote\s*\)/.test(indexSrc))
}

// package.json files —— 这是真实踩过的坑：漏一项 = npm 发布包里没这个文件
{
  let pkg = null
  let pkgErr = ''
  try {
    pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'))
  } catch (e) {
    pkgErr = String(e?.message ?? e)
  }
  check('能读到并解析 package.json', pkg !== null, pkgErr)

  if (pkg !== null) {
    check("★ package.json 的 files 数组含 'dir-perms.mjs'（漏了 npm 发布会少文件）",
      Array.isArray(pkg.files) && pkg.files.includes('dir-perms.mjs'),
      Array.isArray(pkg.files) ? pkg.files.join(', ') : `files 不是数组：${typeof pkg.files}`)

    // 泛化：index.js 相对导入的每个模块都必须在 files 里。
    // 只盯 dir-perms 的话，下一个新增的 .mjs 会从同一个坑里掉下去。
    if (indexSrc !== '') {
      const localMods = [...new Set(
        [...indexSrc.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map((m) => m[1]),
      )]
      const missing = Array.isArray(pkg.files) ? localMods.filter((m) => !pkg.files.includes(m)) : localMods
      check('★ index.js 相对导入的每个模块都在 files 数组里（同类漏文件的通治）',
        missing.length === 0, missing.join(', ') || '（files 不是数组）')
    }
  }
}

// ============================================================
console.log('\n=== 6. 反向验证：证明前面的绿不是白给的 ===\n')

// ---- R1 判据本身会红：不存在的路径，「可读」必须返回 false ----
{
  const ghostDir = path.join(os.tmpdir(), `dsh-not-here-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const ghostFile = path.join(ghostDir, 'sentinel.txt')
  const g = probeReadable(ghostDir, ghostFile)
  check('★ R1 不存在的路径：stat 判据为 false（判据不是恒真）', g.stat === false, JSON.stringify(g))
  check('★ R1 不存在的路径：readdir 判据为 false', g.list === false, JSON.stringify(g))
  check('★ R1 不存在的路径：读文件判据为 false', g.content === false, JSON.stringify(g))
  check('★ R1 而且给得出原因（不是静默 false）', g.why.trim() !== '', JSON.stringify(g.why))
}

// ---- R2 对照组：同一个夹具不做收窄时，「无宽松条目」判据必须为真 ----
{
  const ctrlBase = makeTmp('dsh-dirperms-ctrl-')
  let ctrl = null
  let ready = true
  if (IS_WIN) {
    const g = await icaclsOut([ctrlBase, '/grant', '*S-1-5-32-545:(OI)(CI)M'])
    if (g === null) ready = false
  }
  if (ready) {
    ctrl = path.join(ctrlBase, 'control')
    fs.mkdirSync(ctrl)
  }
  check('R2 能造出对照组（不调用 securePathPerms 的同形夹具）', ready && ctrl !== null)

  if (ready && ctrl !== null) {
    // R2-a：同一判据在「**没**收窄」的夹具上必须为真。
    // 如果这里也是 false，说明第 3 段 ⑤ 组（那三条「不含 X」）是恒真断言 —— 白测。
    if (IS_WIN) {
      const o = await icaclsOut([ctrl])
      check('★ R2-a 未收窄的同形夹具，「仍含 BUILTIN\\Users」判据为 true',
        typeof o === 'string' && /BUILTIN\\Users/i.test(o),
        typeof o === 'string' ? o.split('\n')[0] : 'icacls 读不到')
    } else {
      const m = fs.statSync(ctrl).mode & 0o777
      check('★ R2-a 未收窄的同形夹具，group/other 位不为 0', (m & 0o077) !== 0, `mode=0o${m.toString(8)}`)
    }

    // R2-b：**「仍可读」这条判据单独看是不充分的。**
    // 未收窄的对照组当然也可读 —— 所以「可读」通过**并不能**证明收窄成功。
    // 这条断言把这件事明写出来：它证明第 3 段里
    // 「仍可读」（守 B：别锁死自己）与「无宽松条目」（守 C：确实收窄了）
    // 是**两条各自独立的判据**，谁也替代不了谁。
    // ⚠️ 第一版这里写成了 `!(A===false && B===false)`，化简后就是 `A || B` ——
    //    一条同义反复，永远为真。本项目「断言里不许写字面量 true/false」说的就是它。
    const cfile = path.join(ctrl, 'sentinel.txt')
    fs.writeFileSync(cfile, SENTINEL, 'utf8')
    const rd = probeReadable(ctrl, cfile)
    check('★ R2-b 未收窄的对照组同样「可读」→ 证明「可读」不能单独证明收窄成功',
      rd.stat === true && rd.list === true && rd.content === true, rd.why)
  }
  removeTmp(ctrlBase)
}

// ---- R3 真·反向：变异模块，把 canRead 改成恒 false，必须降级并回滚 ----
//
// 为什么这条最有价值：`dir-perms.mjs` 里那段「改完必须仍能读，读不了就回滚」
// 是**正常路径永远走不到**的分支。不把它逼出来，它在报告里就等于不存在
// （本项目记过：「测不到的防御 = 不存在」「变异 SKIP 必须算失败」）。
// 做法是把模块**复制到临时目录**改坏再 import —— 真实源码一个字节都不动，
// 也就不存在「变异测试跑的时候改坏别的测试」那个坑。
{
  let ok = true
  let why = ''
  const mutDir = makeTmp('dsh-dirperms-mut-')

  // 从源码里定位 canRead 的函数体（小文件、结构简单，用同一套 bracePairs 即可）
  const crMatch = modSrc.match(/function\s+canRead\s*\(\s*\w+\s*\)\s*\{/)
  let mutated = modSrc
  if (!crMatch) {
    ok = false
    why = '找不到 `function canRead(...) {` —— 源码结构变了，本段失效'
  } else {
    const open = crMatch.index + crMatch[0].length - 1
    const p = bracePairs(modSrc).find((x) => x.open === open)
    if (!p) {
      ok = false
      why = 'canRead 的括号配不上'
    } else {
      mutated = modSrc.slice(0, open + 1) + '\n  return false\n' + modSrc.slice(p.close)
    }
  }
  check('R3 能构造出「canRead 恒 false」的变异版', ok && mutated !== modSrc, why)

  if (ok && mutated !== modSrc) {
    fs.writeFileSync(path.join(mutDir, 'dir-perms.mjs'), mutated, 'utf8')
    // 夹具：父目录授权 → 子目录继承，保证模块一定会走到「apply → canRead」那段
    const mutBase = path.join(mutDir, 'fixture')
    fs.mkdirSync(mutBase)
    if (IS_WIN) await icaclsOut([mutBase, '/grant', '*S-1-5-32-545:(OI)(CI)M'])
    const mutChild = path.join(mutBase, 'mem')
    fs.mkdirSync(mutChild)

    let mut = null
    let mutErr = ''
    try {
      mut = await import(pathToFileURL(path.join(mutDir, 'dir-perms.mjs')).href)
    } catch (e) {
      mutErr = String(e?.message ?? e)
    }
    check('R3 变异模块能被 import', mut !== null, mutErr)

    if (mut !== null) {
      let rr = null
      let threw = null
      try {
        rr = await mut.securePathPerms(mutChild)
      } catch (e) {
        threw = e
      }
      check('R3 变异模块也不抛（降级纪律对内部异常同样成立）', threw === null,
        threw ? String(threw?.message ?? threw) : '')
      check('★ R3 canRead 恒假 → status = DEGRADED',
        rr?.status === PR.DEGRADED, JSON.stringify(rr))
      check("★ R3 且 reason 指向回滚（read-back-failed-rolled-back）",
        typeof rr?.reason === 'string' && /read-back/i.test(rr.reason), String(rr?.reason))
      if (IS_WIN) {
        const sddlFile = path.join(mutDir, 'after-emergency.sddl')
        await icaclsOut([mutChild, '/save', sddlFile])
        let sddl = ''
        try {
          sddl = fs.readFileSync(sddlFile, 'utf16le')
        } catch {
          sddl = ''
        }
        check('★ R3 降级后的 ACL 不含 AU/BU/WD（紧急授权不再授普通用户组）',
          sddl !== '' && !/;;;(?:BU|S-1-5-32-545|AU|S-1-5-11|WD|S-1-1-0)\)/i.test(sddl),
          sddl.replace(/\r?\n/g, ' ').slice(0, 300))
      }
    }
  }
  removeTmp(mutDir)
}

// ---- R4 宽松判据逐项验证：SDDL 的 BU/AU/WD（与原始 SID）都要认得出来，
//      当前用户 / SYSTEM / Administrators 不能误判 ----
//
// 为什么必须单独验：第 3 段 ⑤ 组用的是「不含 X」这种**否定**断言。
// 如果正则根本匹配不上任何东西，那些否定断言会**全部恒真通过** ——
// 这正是「断言恒真」的经典形态，光看全绿永远发现不了。
{
  const m = modSrc.match(/const\s+LOOSE_ACL_SDDL\s*=\s*\/(.+?)\/([gimsuy]*)/)
  check('R4 能从源码里取出「宽松判据」正则（取不出说明结构变了，本段失效）',
    m !== null, String(m?.[0] ?? ''))

  if (m !== null) {
    // 直接从源码取正则，不在这里抄一份 —— 抄一份就等于允许两边静默漂移
    let re = null
    let reErr = ''
    try {
      re = new RegExp(m[1], m[2].replace('g', ''))
    } catch (e) {
      reErr = String(e?.message ?? e)
    }
    check('R4 取出的正则能构造成功', re !== null, reErr)

    if (re !== null) {
      const MUST_HIT = [
        ['BU 缩写（BUILTIN\\Users）', '(A;OICIIO;0x1301bf;;;BU)'],
        ['AU 缩写（Authenticated Users）', '(A;OICIIO;0x1301bf;;;AU)'],
        ['WD 缩写（Everyone）', '(A;OICIIO;0x1301bf;;;WD)'],
        ['原始 SID（Users）', '(A;OICIIO;0x1301bf;;;S-1-5-32-545)'],
        ['继承 ACE 形态（ID 标志）', '(A;ID;0x1301bf;;;BU)'],
      ]
      for (const [name, text] of MUST_HIT) {
        check(`★ R4 认得出来：${name}`, re.test(text) === true, `没匹配上：${text}`)
      }
      const MUST_MISS = [
        ['当前用户独占 ACE', '(A;OICIIO;FA;;;S-1-5-21-1-2-3-1001)'],
        ['SYSTEM ACE', '(A;OICIIO;FA;;;SY)'],
        ['Administrators ACE', '(A;OICIIO;FA;;;BA)'],
      ]
      for (const [name, text] of MUST_MISS) {
        check(`★ R4 不误判：${name}`, re.test(text) === false, `误匹配了：${text}`)
      }
    }
  }
}

// ---- R5 真实世界样本：C:\Windows 的 ACL 确实宽松，判据必须认出来 ----
{
  if (IS_WIN) {
    const w = await icaclsOut(['C:\\Windows'])
    if (w === null) {
      // 「没问到」不是「没问题」。不产生通过结论，也不算失败 —— 只说明。
      console.log('  ℹ️ R5 本段不适用：读不到 C:\\Windows 的 ACL（沙箱限制），跳过真实样本验证')
    } else {
      check('★ R5 真实系统目录 C:\\Windows 的 ACL 被判据识别为宽松（判据在真环境里有效）',
        /BUILTIN\\Users/i.test(w) || /Authenticated Users/i.test(w) || /(?:^|\s)Everyone\b/i.test(w),
        w.split('\n').slice(0, 2).join(' | '))
    }
  } else {
    console.log('  ℹ️ R5 本段不适用：非 Windows 平台没有 icacls')
  }
}

// ============================================================
console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
