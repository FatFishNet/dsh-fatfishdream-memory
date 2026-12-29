/**
 * C30：stripNoise 的引号配对缺陷回归 + 变异自证。
 *
 * ## 守的是什么
 *   旧实现按引号类型跑 `(open)([^\n]{1,40})(close)` 贪婪正则：
 *   - 长引文（>40 字）自己配不上对时，它的**收尾引号**会被下一轮正则当成
 *     下一对的开头（同形引号 `"`），把夹在中间的真实情绪词一起当
 *     「被讨论的词」删掉：长引文 + `"好开心"嗯"` 实测只剩长引文，`好开心` 丢失。
 *   - 异形引号（`“”`/`「」` 等）贪婪内网会跨过相邻的引号对：
 *     `“第一段”他说“嗯”` 旧实现输出 `第一段”他说“嗯`。
 *   现在改为线性扫描配对：每类引号一次只配「开引号 → 紧接着的闭引号」，
 *   同形引号按出现顺序两两成对，异形引号用栈处理嵌套；改写规则保持旧语义：
 *   紧跟元指称标记（文案/这个词/这句话…）或很短（≤6 字）且纯词语 → 剥离；
 *   单行 1..40 字的其他内容保留；长引文 / 含换行 / 空引号 / 未闭合引号原样保留。
 *
 * ## 做法
 *   从真实 index.js 抽出 stripNoise 与 analyzeEmotion（及其依赖）装配执行，
 *   不抄逻辑副本。变异只写到系统临时目录的源码副本上跑同一套断言，
 *   finally 清理、不留 .mutbak、不碰生产文件。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SRC_PATH = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}`)
  if (!ok && detail) console.log('   ' + detail)
}

function sliceFunction(src, signature) {
  const start = src.indexOf(signature)
  if (start < 0) throw new Error(`源码里找不到 ${signature}`)
  let i = src.indexOf('{', start)
  let depth = 0
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`${signature} 的大括号不配对`)
}

/** 截取 `const NAME = <字面量>`（数组/对象按同名括号配平，普通值到行尾）。 */
function sliceConst(src, name) {
  const re = new RegExp(`const ${name} = `)
  const m = re.exec(src)
  if (!m) throw new Error(`源码里找不到 const ${name}`)
  let i = m.index + m[0].length
  const first = src[i]
  if (first === '[' || first === '{') {
    const open = first
    const close = first === '[' ? ']' : '}'
    let depth = 0
    for (; i < src.length; i += 1) {
      if (src[i] === open) depth += 1
      else if (src[i] === close) {
        depth -= 1
        if (depth === 0) {
          i += 1
          break
        }
      }
    }
  } else {
    while (i < src.length && src[i] !== '\n') i += 1
  }
  return src.slice(m.index, i).trim()
}

const NEEDED_CONSTS = [
  'STRONG_THRESHOLD', 'WEAK_THRESHOLD', 'LEXICON', 'LEXICON_EN', 'EMOJI',
  'NEGATIONS', 'NON_NEGATION_PHRASES', 'DIMINISHERS', 'INTENSIFIERS',
  'POST_LIMITERS', 'ADVERSATIVES', 'MENTION_MARKERS',
  'META_DISCUSSION_MARKERS', 'WEAK_CUES', 'NON_EMOTION_COMPOUNDS',
  'IRONY_MARKERS', 'NEGATIVE_CONTEXT', 'POSITIVE_SURFACE',
  'POLITE_SARCASM_WORDS', 'RESOLUTION_MARKERS',
]
const NEEDED_FNS = [
  'modifierBefore', 'limiterAfter', 'capScore', 'negatedBefore',
  'occurrencesOf', 'inNonEmotionCompound', 'looksIronic', 'stripNoise',
  'splitByAdversative',
]

function buildStripNoise(src) {
  const code = [
    sliceConst(src, 'MENTION_MARKERS'),
    sliceFunction(src, 'function stripNoise('),
    'return stripNoise',
  ].join('\n\n')
  // eslint-disable-next-line no-new-func
  return new Function(code)()
}

function buildAnalyzer(src) {
  const parts = []
  for (const name of NEEDED_CONSTS) parts.push(sliceConst(src, name))
  for (const name of NEEDED_FNS) parts.push(sliceFunction(src, `function ${name}(`))
  parts.push(sliceFunction(src, 'function analyzeEmotion('))
  const code = `${parts.join('\n\n')}\nreturn analyzeEmotion`
  // eslint-disable-next-line no-new-func
  return new Function(code)()
}

/**
 * 核心断言：对给定 index.js 源码装配真实 stripNoise/analyzeEmotion 后跑行为。
 * 返回全部断言；正式运行逐条打印，变异自证只看失败条数。
 */
function coreAssertions(src) {
  const assertions = []
  const eq = (name, ok, detail = '') => assertions.push({ name, ok: Boolean(ok), detail })
  const stripNoise = buildStripNoise(src)
  const analyzeEmotion = buildAnalyzer(src)
  const hitOf = (result, cls) => result.hits.find((h) => h.cls === cls)
  const show = (result) => `strong=${result.strong} ironic=${result.ironic} hits=${JSON.stringify(result.hits)}`

  // ---- ① C30 主症：长引文 + 后续短引号，真实情绪词不能被删 ----
  // 49 字（按码点）长引文，超过旧正则的 1..40 窗口
  const LONG = '今天下午我们一起去公园散步看见了很多五颜六色的花然后又在湖边坐了一会儿聊了很多关于工作的事情'
  const longAscii = `他说"${LONG}"好开心"嗯"`
  const outLongAscii = stripNoise(longAscii)
  eq('C30 长 ASCII 引文后的真实情绪词「好开心」保留',
    outLongAscii.includes('好开心'), `out=${JSON.stringify(outLongAscii)}`)
  eq('C30 长引文成对保留（收尾引号没被当成下一对开头）',
    outLongAscii.includes(`"${LONG}"`), `out=${JSON.stringify(outLongAscii)}`)
  eq('C30 长引文后的短引号「嗯」仍按被讨论词剥离',
    !outLongAscii.includes('嗯'), `out=${JSON.stringify(outLongAscii)}`)
  eq('C30 长引文场景输出稳定',
    outLongAscii === `他说"${LONG}"好开心`, `out=${JSON.stringify(outLongAscii)}`)
  const rLong = analyzeEmotion(longAscii)
  const joyLong = hitOf(rLong, '喜悦')
  eq('C30 端到端：长引文后仍识别出 strong 喜悦（好开心）',
    rLong.strong === true && joyLong !== undefined && joyLong.evidence === '好开心',
    show(rLong))

  // 中文双引号的同一场景（修复不能只照顾 ASCII "）
  const longCurly = `他说“${LONG}”好开心“嗯”`
  const outLongCurly = stripNoise(longCurly)
  eq('C30 长中文引文后的「好开心」保留、短引号「嗯」仍剥离',
    outLongCurly.includes('好开心') && outLongCurly.includes(`“${LONG}”`) && !outLongCurly.includes('嗯'),
    `out=${JSON.stringify(outLongCurly)}`)

  // ---- ② 普通引号内内容仍按原语义处理 ----
  const shortPairs = [
    ['"开心"', 'ASCII 双引号'],
    ['“开心”', '中文弯双引号'],
    ['「开心」', '直角引号'],
    ['《开心》', '书名号'],
    ['‘开心’', '中文弯单引号'],
  ]
  for (const [input, label] of shortPairs) {
    const out = stripNoise(input)
    eq(`短引号（${label}）内「开心」被剥离`, out === '', `out=${JSON.stringify(out)}`)
  }
  const rShort = analyzeEmotion('"开心"')
  eq('短引号内「开心」不产生情绪命中',
    rShort.hits.length === 0 && rShort.strong === false, show(rShort))

  eq('6 字短引号按术语剥离', stripNoise('"一二三四五六"') === '',
    `out=${JSON.stringify(stripNoise('"一二三四五六"'))}`)
  eq('7 字引号保留内容、只去掉引号',
    stripNoise('"一二三四五六七"') === '一二三四五六七',
    `out=${JSON.stringify(stripNoise('"一二三四五六七"'))}`)

  const A40 = '一'.repeat(40)
  const A41 = '一'.repeat(41)
  eq('恰好 40 字的引号仍按旧语义改写（保留内容、去引号）',
    stripNoise(`"${A40}"`) === A40, `out=${JSON.stringify(stripNoise(`"${A40}"`))}`)
  eq('41 字长引号原样保留（旧正则窗口跨不进去）',
    stripNoise(`"${A41}"`) === `"${A41}"`, `out=${JSON.stringify(stripNoise(`"${A41}"`))}`)

  const sent = '她发来"今天天气特别好我们一起去公园散步吧"然后就走了'
  const outSent = stripNoise(sent)
  eq('普通长内容（≤40 字）保留内容、去引号',
    outSent.includes('今天天气特别好我们一起去公园散步吧') && !outSent.includes('"'),
    `out=${JSON.stringify(outSent)}`)

  const mention = '把"我们什么时候出发去吃饭呢"这句话改一下'
  const outMention = stripNoise(mention)
  eq('紧跟元指称标记「这句话」的引号内容仍被剥离',
    outMention === '把 这句话改一下' && !outMention.includes('我们什么时候'),
    `out=${JSON.stringify(outMention)}`)

  // ---- ③ 未闭合引号原样保留 ----
  const unclosed = [
    '她说"今天好开心',
    '她说“今天好开心',
    '她说「今天好开心',
    '她说《今天好开心',
    '她说‘今天好开心',
  ]
  for (const input of unclosed) {
    eq(`未闭合引号原样保留：${input}`,
      stripNoise(input) === input, `out=${JSON.stringify(stripNoise(input))}`)
  }
  eq('奇数引号：前面的配对正常剥离，末尾未闭合引号保留',
    stripNoise('"开心"他说"') === '他说"',
    `out=${JSON.stringify(stripNoise('"开心"他说"'))}`)

  // ---- ③b C30 补（R18）：前导未闭合引号不做同类奇偶配对 ----
  // 首个字符是未闭合引号（其后是长叙述文本而非短引号对），
  // 纯奇偶配对会把真正的「"嗯"」错位成「叙述 + 嗯"」；
  // 应从第一个能配对的引号（第 2 个引号）开始配对。
  const leadUnclosed = '"今天天气不错，好开心"嗯"'
  const outLead = stripNoise(leadUnclosed)
  eq('前导未闭合引号：从第一个能配对的引号开始，「嗯」仍按被讨论词剥离',
    outLead === '"今天天气不错，好开心', `out=${JSON.stringify(outLead)}`)
  eq('前导未闭合引号：前导引号原样保留、末尾闭合引号不被误留',
    outLead.startsWith('"') && !outLead.includes('嗯') && !outLead.endsWith('"'),
    `out=${JSON.stringify(outLead)}`)

  // ---- ③c R18-C30 复查：偶数引号、两组长引文中间夹短词不能错位配对 ----
  const evenMixed = '他说"今天天气特别好"好开心"明天一起去公园"'
  const outEvenMixed = stripNoise(evenMixed)
  eq('偶数引号：两段长引文之间的真实情绪词「好开心」保留',
    outEvenMixed.includes('好开心'), `out=${JSON.stringify(outEvenMixed)}`)
  eq('偶数引号：两段长引文内容都保留且正常配对（引号去掉）',
    outEvenMixed.includes('今天天气特别好') &&
      outEvenMixed.includes('明天一起去公园') &&
      !outEvenMixed.includes('"'),
    `out=${JSON.stringify(outEvenMixed)}`)
  eq('偶数引号：输出稳定为「他说 今天天气特别好 好开心 明天一起去公园」',
    outEvenMixed === '他说 今天天气特别好 好开心 明天一起去公园',
    `out=${JSON.stringify(outEvenMixed)}`)
  // 端到端用例换一段不带否定字边界的长引文：「特别好」末尾的「别」
  // 会被 negatedBefore 的 3 字窗口当成否定词，那是另一个既有口径，不是 C30。
  const evenMixed2 = '他说"今天天气真晴朗"好开心"明天一起去公园"'
  const rEvenMixed = analyzeEmotion(evenMixed2)
  const joyEvenMixed = hitOf(rEvenMixed, '喜悦')
  eq('偶数引号端到端：仍识别出 strong 喜悦（好开心）',
    rEvenMixed.strong === true && joyEvenMixed !== undefined && joyEvenMixed.evidence === '好开心',
    show(rEvenMixed))

  const evenLong = `他说"${LONG}"好开心"${LONG}"`
  const outEvenLong = stripNoise(evenLong)
  eq('偶数引号 + 两段 >40 字长引文：中间「好开心」保留',
    outEvenLong.includes('好开心'), `out=${JSON.stringify(outEvenLong)}`)
  eq('偶数引号 + 两段 >40 字长引文：长引文原样保留',
    outEvenLong === `他说"${LONG}"好开心"${LONG}"`,
    `out=${JSON.stringify(outEvenLong)}`)

  // ---- ④ 引号不跨对乱配对（相邻多对） ----
  eq('相邻 ASCII 引号不跨对配对（"A"他说"B" → 他说）',
    stripNoise('"A"他说"B"') === '他说', `out=${JSON.stringify(stripNoise('"A"他说"B"'))}`)
  eq('相邻中文双引号不跨对配对（“第一段”他说“嗯” → 他说）',
    stripNoise('“第一段”他说“嗯”') === '他说',
    `out=${JSON.stringify(stripNoise('“第一段”他说“嗯”'))}`)
  eq('相邻直角引号不跨对配对（「第一段」他说「嗯」 → 他说）',
    stripNoise('「第一段」他说「嗯」') === '他说',
    `out=${JSON.stringify(stripNoise('「第一段」他说「嗯」'))}`)

  // ---- ⑤ 边界 ----
  eq('引号在句首/句尾（开头"开心"结尾）',
    stripNoise('开头"开心"结尾') === '开头 结尾',
    `out=${JSON.stringify(stripNoise('开头"开心"结尾'))}`)
  eq('混合引号类型各自剥离（她说“好开心”和「嗯」）',
    stripNoise('她说“好开心”和「嗯」') === '她说 和',
    `out=${JSON.stringify(stripNoise('她说“好开心”和「嗯」'))}`)
  eq('含换行的引号不改写（与旧正则 [^\\n] 同口径）',
    stripNoise('"第一行\n第二行"') === '"第一行\n第二行"',
    `out=${JSON.stringify(stripNoise('"第一行\n第二行"'))}`)
  eq('空引号原样保留（""）', stripNoise('""') === '""',
    `out=${JSON.stringify(stripNoise('""'))}`)
  eq('空中文引号原样保留（“”）', stripNoise('“”') === '“”',
    `out=${JSON.stringify(stripNoise('“”'))}`)
  eq('ASCII 单引号不属于现有支持的引号类型，原样保留',
    stripNoise("他说'好开心'") === "他说'好开心'",
    `out=${JSON.stringify(stripNoise("他说'好开心'"))}`)
  eq('非引号文本不受影响（今天好开心）',
    stripNoise('今天好开心') === '今天好开心',
    `out=${JSON.stringify(stripNoise('今天好开心'))}`)
  const rPlain = analyzeEmotion('今天好开心')
  const joyPlain = hitOf(rPlain, '喜悦')
  eq('非引号文本的情绪词照常命中',
    joyPlain !== undefined && joyPlain.evidence === '好开心', show(rPlain))

  return { checks: assertions.length, assertions, failures: assertions.filter((a) => !a.ok) }
}

// ---------------------------------------------------------------- 正式运行
const realSrc = fs.readFileSync(SRC_PATH, 'utf8')
let base
try {
  base = coreAssertions(realSrc)
} catch (e) {
  console.log(`💥 装配失败：${e.message}`)
  console.log('   index.js 里相关标识符可能被改名 —— 本测试要跟着更新；失败就是失败。')
  process.exit(1)
}
console.log('=== C30 stripNoise 引号线性配对回归（从真实 index.js 装配 stripNoise/analyzeEmotion）===')
for (const a of base.assertions) check(a.name, a.ok, a.detail)

// ---------------------------------------------------------------- 变异自证
const MUTATIONS = [
  {
    name: 'M1 恢复旧同形引号纯奇偶配对（前导未闭合引号错位 / 长引文跨对）',
    edits: [{
      from: `      const startAt =
        positions.length >= 3 && positions.length % 2 === 1 && score(1) > score(0) ? 1 : 0`,
      to: `      const startAt = 0 // M1：恢复纯奇偶配对`,
    }],
  },
  {
    name: 'M2 去掉元指称标记判定（「…」这句话 不再剥离）',
    edits: [{
      from: `      MENTION_MARKERS.some((marker) => after.includes(marker)) ||`,
      to: `      false && MENTION_MARKERS.some((marker) => after.includes(marker)) ||`,
    }],
  },
  {
    name: 'M3 去掉短术语剥离分支（短引号内情绪词不再被剥）',
    edits: [{
      from: `      (trimmed.length <= 6 && !/[\\s，。！？、；：,.!?;:]/u.test(trimmed))`,
      to: `      (false && trimmed.length <= 6 && !/[\\s，。！？、；：,.!?;:]/u.test(trimmed))`,
    }],
  },
  {
    name: 'M4 未闭合引号被当作配对到字符串结尾',
    edits: [{
      from: `      for (let i = startAt; i + 1 < positions.length; i += 2) {
        pairs.push([positions[i], positions[i + 1]])
      }`,
      to: `      for (let i = startAt; i + 1 < positions.length; i += 2) {
        pairs.push([positions[i], positions[i + 1]])
      }
      const consumed = startAt + 2 * Math.floor((positions.length - startAt) / 2)
      if (consumed < positions.length) pairs.push([positions[consumed], out.length])`,
    }],
  },
  {
    name: 'M5 去掉「含换行不改写」判定',
    edits: [{
      from: `      if (spanLength >= 1 && spanLength <= 40 && !inner.includes('\\n')) {`,
      to: `      if (spanLength >= 1 && spanLength <= 40) {`,
    }],
  },
  {
    name: 'M6 异形引号配对改回贪婪跨对（取 40 字窗口内最远的闭引号）',
    edits: [{
      from: `    } else {
      const stack = []
      for (let i = 0; i < out.length; i += 1) {
        if (out[i] === open) stack.push(i)
        else if (out[i] === close && stack.length > 0) {
          const openAt = stack.pop()
          if (stack.length === 0) pairs.push([openAt, i])
        }
      }
    }`,
      to: `    } else {
      for (let i = 0; i < out.length; i += 1) {
        if (out[i] !== open) continue
        let closeAt = -1
        let span = 0
        for (let j = i + open.length; j < out.length; j += 1) {
          if (out[j] === '\\n') break
          if (out[j] === close) closeAt = j
          span += 1
          if (span > 40) break
        }
        if (closeAt !== -1) {
          pairs.push([i, closeAt])
          i = closeAt
        }
      }
    }`,
    }],
  },
  {
    name: 'M7 引号长度上限 40 改小为 39（边界退化）',
    edits: [{
      from: `      if (spanLength >= 1 && spanLength <= 40 && !inner.includes('\\n')) {`,
      to: `      if (spanLength >= 1 && spanLength <= 39 && !inner.includes('\\n')) {`,
    }],
  },
  {
    name: 'M8 短术语阈值 6 改小为 5（边界退化）',
    edits: [{
      from: `      (trimmed.length <= 6 && !/[\\s，。！？、；：,.!?;:]/u.test(trimmed))`,
      to: `      (trimmed.length <= 5 && !/[\\s，。！？、；：,.!?;:]/u.test(trimmed))`,
    }],
  },
  {
    name: 'M9 恢复偶数引号也按 score 偏移的旧启发式（R18-C30 复查回归）',
    edits: [{
      from: `      const startAt =
        positions.length >= 3 && positions.length % 2 === 1 && score(1) > score(0) ? 1 : 0`,
      to: `      const startAt = positions.length >= 3 && score(1) > score(0) ? 1 : 0`,
    }],
  },
]

console.log('\n=== 变异自证（系统临时目录源码副本，每个变异须红 >= 1 条）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-c30-strip-noise-'))
let leftovers = []
try {
  const mutSrcPath = path.join(tmp, 'index.js')
  for (const mut of MUTATIONS) {
    let mutated = realSrc
    for (const edit of mut.edits) {
      const count = mutated.split(edit.from).length - 1
      if (count !== 1) {
        check(`${mut.name}: 至少红 1 条`, false, `变异锚点出现 ${count} 次（需且仅需 1 次）`)
        mutated = null
        break
      }
      mutated = mutated.replace(edit.from, edit.to)
    }
    if (mutated === null) continue
    fs.writeFileSync(mutSrcPath, mutated, 'utf8')
    let red = 0
    let total = 0
    let firstRed = ''
    try {
      const res = coreAssertions(fs.readFileSync(mutSrcPath, 'utf8'))
      red = res.failures.length
      total = res.checks
      firstRed = res.failures[0]?.name ?? ''
    } catch (e) {
      check(`${mut.name}: 至少红 1 条`, false, `装配/执行异常：${e.message}`)
      continue
    }
    check(`${mut.name}: 红 ${red} 条 / ${total} 条断言` + (red > 0 ? `（例：${firstRed}）` : ' ← 变异存活'),
      red >= 1)
  }
  leftovers = fs.readdirSync(tmp).filter((f) => f.endsWith('.mutbak'))
} catch (e) {
  check('变异自证执行无异常', false, String(e?.message ?? e))
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
check('临时目录无 .mutbak 残留', leftovers.length === 0, JSON.stringify(leftovers))
check('临时目录已清理', !fs.existsSync(tmp), tmp)
check('生产 index.js 未被本次变异改动',
  fs.readFileSync(SRC_PATH, 'utf8') === realSrc)

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
