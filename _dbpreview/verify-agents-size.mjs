/**
 * 回归守卫：`AGENTS.md` 的体积预算。
 *
 * ## 为什么需要它（2026-11-26）
 *
 * `AGENTS.md` 是**会话启动时读一次**的文件，有 65536 字节的硬上限。
 * 2026-11-26 实测它长到 **65470 字节**，而系统**实际只读到 65141** ——
 * 尾部 330 字节被**静默截断**，被吞掉的恰好是「关于下一个会话的我」整节。
 *
 * **最要命的是：没有任何脚本发现这件事。**
 * 当时 `grep 65536 _dbpreview/` 是 **0 命中** —— 全套 78 个脚本，
 * 没有一个看这个文件的大小。它溢出是「用户偶然发现」，不是「回归报红」。
 *
 * 这正是本项目记过的：「检测器本身有盲区，而且它不会告诉你」。
 *
 * ## 判据（两条阈值，分工不同）
 *
 * | 阈值 | 含义 | 超了怎么办 |
 * |---|---|---|
 * | **30000 B**（硬失败） | 距系统截断点还有一半余量。到这里说明该搬内容了 | 必须先搬再提交 |
 * | **24000 B**（警告） | 接近上限，下次加东西就会顶到 | 想办法压，或先搬一节 |
 *
 * 当前基线 19410 B（2026-11-26 精简后，从 65470 降下来）。
 *
 * ⚠️ **不要把它设成 65141。** 那是系统截断点，等它报红时文件**已经损坏**了
 * （模型读到的版本少了尾巴，而磁盘上看不出任何异常）。守卫要设在**真出事之前**。
 *
 * ## 覆盖边界（必须写出来）
 *
 *   - 只管 `AGENTS.md` 一个文件；`docs/` 下的文档没有启动读取，不受这条限制
 *   - 只按**字节**算，不按行数、不按词数 —— 系统上限就是字节
 *   - 不做「自动删内容」：它只报告，改什么由人决定
 *
 * ## 故障注入
 *
 * `--self-test` 会用伪造的字节数跑一遍，证明两条阈值**确实会红**。
 * 不加参数时只校验真实文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DOC = path.join(ROOT, 'AGENTS.md')

const SELF_TEST = process.argv.includes('--self-test')

/** 系统实际读取上限（2026-11-26 实测：磁盘 65470 / 实读 65141） */
const SYSTEM_READ_LIMIT = 65141
/** 硬失败阈值：到这个数就该搬内容了 */
const HARD_LIMIT = 30000
/** 警告阈值 */
const WARN_LIMIT = 24000
/**
 * 体积下限（2026-12-13 批 0 新增）。
 *
 * ## 为什么「只设上限」是半个守卫
 *
 * 本脚本的唯一判据是「不大于 N 字节」。于是**把内容删光**永远是合规的 ——
 * 删得越多越绿。这正是 2026-12-12 那次实测发现的：删掉 8927 字节后仍「3 通过」。
 *
 * 下限取 **5000**，不是照着当前体积拍的，而是「再怎么瘦身也不该低于」的兜底：
 *   - 现在 22241 B，方案目标 ≈13500 B，都远在线上；
 *   - 若有一天真砍到 5000 以下，那已经不是瘦身，是把指令文件删空了。
 *
 * ⚠️ 但下限只是兜底。**真正防「删空」的是下面 `REQUIRED_SECTIONS` 的内容检查** ——
 *    字节数只能说明「多少」，说明不了「还剩什么」。
 */
const MIN_LIMIT = 5000
/**
 * 必须存在的结构锚点（批 0 新增）。
 *
 * 判据不是「文档该有多大」，而是「文档该有哪些部分」。
 * 这些字符串是**别的文件靠字面引用它的地方**：
 *   - `## 硬约束`：21 条编号被全仓引用 168 处；
 *   - `## 按需加载`：AGENTS.md 自称「这份表就是本次整理的全部价值」；
 *   - `log.ps1`：写记忆的唯一入口，删了模型就不知道往哪写。
 * 删掉任一项 → 那 168 处引用与「下一个会话的我」全部失去落点 → 必须红。
 */
const REQUIRED_SECTIONS = [
  { needle: '## 按需加载', why: '按需加载表是这份文件的导航入口' },
  { needle: '## 硬约束', why: '硬约束编号被全仓引用 168 处，删了引用就悬空' },
  { needle: 'log.ps1', why: '写记忆的唯一入口，删了模型不知道往哪写' },
]

let pass = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fails.push({ name, detail })
    console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`)
  }
}

/**
 * 对一份「字节数」做判定，返回 { hard, warn }。
 *
 * 抽成函数是为了让 `--self-test` 能复用**同一份**判定逻辑 ——
 * 自证里复刻一份的话，判定逻辑改了自证不会跟着变，两边一起错还报「通过」。
 */
function judge(bytes) {
  return {
    hard: bytes <= HARD_LIMIT,
    warn: bytes <= WARN_LIMIT,
  }
}

function runOn(bytes, label) {
  console.log(`\n=== ${label} ===\n`)
  console.log(`  AGENTS.md = ${bytes} 字节`)
  console.log(`  硬失败阈值 ${HARD_LIMIT} / 警告阈值 ${WARN_LIMIT} / 系统实读上限 ${SYSTEM_READ_LIMIT}\n`)

  const v = judge(bytes)

  check(
    `体积未超硬上限（${HARD_LIMIT} 字节）`,
    v.hard,
    v.hard ? '' : `超了 ${bytes - HARD_LIMIT} 字节 —— 必须先把内容搬进 docs/ 再提交`,
  )
  check(
    `体积在警戒线内（${WARN_LIMIT} 字节）`,
    v.warn,
    v.warn ? '' : `超了 ${bytes - WARN_LIMIT} 字节 —— 下次再加东西就会顶到硬上限`,
  )
  // 这条永远该成立：硬上限必须远低于系统截断点，否则守卫等于没有
  check(
    '硬上限远低于系统截断点（留足余量）',
    HARD_LIMIT < SYSTEM_READ_LIMIT - 20000,
    `HARD_LIMIT=${HARD_LIMIT} / SYSTEM_READ_LIMIT=${SYSTEM_READ_LIMIT}`,
  )
  // 2026-12-13 批 0：下限兜底，防「删空即绿」
  check(
    `体积不低于下限（${MIN_LIMIT} 字节）`,
    bytes >= MIN_LIMIT,
    bytes >= MIN_LIMIT ? '' : `只剩 ${bytes} 字节 —— 已经低于「再怎么瘦身也不该到」的下限，疑似内容被删空`,
  )
}

/**
 * 内容检查：判「还剩什么」，而不只是「有多少」。
 *
 * `runOn` 只看字节数；本函数补上「关键锚点还在不在」。
 * 两者必须一起用 —— 只量字节的守卫会把「删空」判成「合规」。
 */
function checkSections(text) {
  for (const { needle, why } of REQUIRED_SECTIONS) {
    check(
      `必备锚点仍在：\`${needle}\``,
      text.includes(needle),
      text.includes(needle) ? '' : `找不到 —— ${why}`,
    )
  }
}

// ---- 主流程 ----
//
// ⚠️ 2026-12-13 修（批 0）：文件不存在时**必须红**。
//
// 原来的写法是「ℹ️ 本段不适用 → exit 0」，理由写的是「换机器/只检出部分文件时
// 本来就可能没有」。这个理由对**可选**文件成立，但 `AGENTS.md` 是**被测物本体**：
//   ① 它不存在时，这条守卫 100% 什么都没查；
//   ② 而它报的是绿色 —— 调用方会得出「体积合规」的结论。
// 这正是本项目反复记的「一份不覆盖被测物的绿，比红更危险」。
//
// 更糟的是它和本次批量修复的另 4 个脚本**互相掩盖**：搬走 AGENTS.md 内容后，
// `verify-agents-size` 只量字节（越小越绿）、`verify-l-ranges` 缺文件就 continue、
// `verify-doc-links` 缺文件就 continue —— 三个一起绿，没人知道文档已经空了。
if (!fs.existsSync(DOC)) {
  console.log(`\n  ❌ 被测物缺失：${DOC} 不存在`)
  console.log('  AGENTS.md 是每次会话启动时读取的指令文件，它不在就没有任何东西可校验。')
  console.log('  这不是「不适用」，是「测不了」—— 不许报绿。')
  process.exit(1)
}

const realBytes = fs.statSync(DOC).size
runOn(realBytes, '真实文件校验')
checkSections(fs.readFileSync(DOC, 'utf8'))

if (SELF_TEST) {
  console.log('\n\n########## 故障注入（--self-test）##########')
  console.log('\n  证明：阈值确实会红 —— 否则上面的「通过」没有意义。')

  // ① 超硬上限必须红
  {
    const p0 = pass
    const f0 = fails.length
    runOn(HARD_LIMIT + 1, `注入 1：${HARD_LIMIT + 1} 字节（超硬上限 1 字节）`)
    check(
      '注入 1 必须让硬上限断言变红',
      fails.length > f0,
      `实际新增失败 ${fails.length - f0} 条`,
    )
    pass = p0
    fails.length = f0
  }

  // ② 在硬上限与警告线之间：只该警告项红
  {
    const p0 = pass
    const f0 = fails.length
    runOn(WARN_LIMIT + 1, `注入 2：${WARN_LIMIT + 1} 字节（只超警告线）`)
    check(
      '注入 2 必须让警告断言变红',
      fails.length > f0,
      `实际新增失败 ${fails.length - f0} 条`,
    )
    pass = p0
    fails.length = f0
  }

  // ③ 远超系统截断点（就是 2026-11-26 那次的现场）必须红
  {
    const p0 = pass
    const f0 = fails.length
    runOn(65470, '注入 3：65470 字节（2026-11-26 溢出时的真实值）')
    check(
      '注入 3 必须变红（复现当初那次溢出）',
      fails.length > f0,
      `实际新增失败 ${fails.length - f0} 条`,
    )
    pass = p0
    fails.length = f0
  }

  // ④ 基线（当前真实值）必须绿 —— 证明它不会对正常状态乱报
  {
    const p0 = pass
    const f0 = fails.length
    runOn(realBytes, `注入 4：当前真实值 ${realBytes} 字节（必须绿）`)
    check(
      '注入 4 当前真实值必须全绿',
      fails.length === f0,
      `误报 ${fails.length - f0} 条`,
    )
    pass = p0
    fails.length = f0
  }
}

console.log('\n──────────────────────────────────────────────────────────────────────')
console.log(
  fails.length === 0
    ? `✅ 全部通过：${pass} 通过 / 0 失败`
    : `❌ ${pass} 通过 / ${fails.length} 失败`,
)
if (fails.length > 0) {
  console.log('失败项：')
  for (const f of fails) console.log(`  - ${f.name}${f.detail ? ' — ' + f.detail : ''}`)
}
process.exit(fails.length === 0 ? 0 : 1)
