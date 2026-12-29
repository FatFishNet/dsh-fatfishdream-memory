/**
 * A13：情绪判定三处误判的回归 + 变异自证。
 *
 * ## 守的三件事
 *   1. 「不太」不是非否定：`我不太喜欢…` 曾因 NON_NEGATION_PHRASES 收「不太」
 *      且 modifierBefore 把「太」当加强词，判成 爱意 1.00 strong。
 *      现在：`不太` 从 NON_NEGATION_PHRASES 移除，并作为弱化词进 DIMINISHERS。
 *   2. 常规礼貌语不是反讽：`谢谢啊` / `真贴心` / `辛苦了` 等曾被 IRONY_MARKERS
 *      单独判反讽（吐槽 0.8）；且 NEGATIVE_CONTEXT + POSITIVE_SURFACE 里的
 *      「谢谢」会让「报错修好了，谢谢」误判反讽。现在常规礼貌语不再单独触发，
 *      `报错修好了，谢谢` 这类真诚道谢不判吐槽；明确反讽仍要能识别。
 *   3. 转折加成必须在 capScore 之前：弱信号词（基础强度 < STRONG_THRESHOLD）
 *      无论怎么修饰都封顶在 0.61。「不行，但是很有意思」曾因 ×1.4 在
 *      capScore 之后执行，变成 strong 0.854。
 *
 * ## 做法
 *   像 selfcheck-emotion-limiter.mjs 一样，从真实 index.js 抽 REAL analyzeEmotion
 *   及其依赖的常量/函数装配执行（不抄逻辑副本）。变异一律写到系统临时目录的
 *   源码副本上跑同一套 coreAssertions，finally 清理、不留 .mutbak、不碰生产文件。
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
]
const NEEDED_FNS = [
  'modifierBefore', 'limiterAfter', 'capScore', 'negatedBefore',
  'occurrencesOf', 'inNonEmotionCompound', 'looksIronic', 'stripNoise',
  'splitByAdversative',
]

function buildAnalyzer(src) {
  const parts = []
  for (const name of NEEDED_CONSTS) parts.push(sliceConst(src, name))
  for (const name of NEEDED_FNS) parts.push(sliceFunction(src, `function ${name}(`))
  parts.push(sliceFunction(src, 'function analyzeEmotion('))
  const code = `${parts.join('\n\n')}\nreturn analyzeEmotion`
  // eslint-disable-next-line no-new-func
  return new Function(code)()
}

function extractConstValue(src, name) {
  const code = `${sliceConst(src, name)}\nreturn ${name}`
  // eslint-disable-next-line no-new-func
  return new Function(code)()
}

/**
 * 核心断言：对给定 index.js 源码装配真实 analyzeEmotion 后跑行为 + 词表结构。
 * 返回全部断言（正式运行逐条打印，变异自证只看失败条数）。
 */
function coreAssertions(src) {
  const assertions = []
  const eq = (name, ok, detail = '') => assertions.push({ name, ok: Boolean(ok), detail })
  const analyzeEmotion = buildAnalyzer(src)
  const hitOf = (result, cls) => result.hits.find((h) => h.cls === cls)
  const show = (result) => `strong=${result.strong} ironic=${result.ironic} hits=${JSON.stringify(result.hits)}`

  // ---- ① 「不太」= 否定 × 弱化 ----
  const rNotLike = analyzeEmotion('我不太喜欢这个方案')
  const notLikeLove = hitOf(rNotLike, '爱意')
  eq('「我不太喜欢…」不判 strong', rNotLike.strong === false, show(rNotLike))
  eq('「我不太喜欢…」爱意分低于弱阈值（否定 × 弱化）',
    notLikeLove !== undefined && notLikeLove.score < 0.3,
    notLikeLove ? `score=${notLikeLove.score}` : show(rNotLike))
  eq('「我不太喜欢…」证据为否定形式（不是正向「喜欢」）',
    notLikeLove !== undefined && notLikeLove.evidence.startsWith('不'),
    notLikeLove ? `evidence=${notLikeLove.evidence}` : show(rNotLike))

  const rLike = analyzeEmotion('我喜欢这个方案')
  const like = hitOf(rLike, '爱意')
  eq('对照「我喜欢…」仍是 strong 爱意（没误伤正向表达）',
    rLike.strong === true && like !== undefined && like.score >= 0.62, show(rLike))

  const nonNegPhrases = extractConstValue(src, 'NON_NEGATION_PHRASES')
  eq('NON_NEGATION_PHRASES 不再收「不太」',
    !nonNegPhrases.includes('不太'), JSON.stringify(nonNegPhrases))
  const diminishers = extractConstValue(src, 'DIMINISHERS')
  eq('DIMINISHERS 收「不太」且因子 < 1（弱化而非被「太」加强）',
    diminishers.some((g) => Array.isArray(g.words) && g.words.includes('不太') && g.factor < 1),
    JSON.stringify(diminishers))

  // ---- ② 常规礼貌语不是反讽 ----
  const rThanks = analyzeEmotion('谢谢啊')
  eq('「谢谢啊」不判反讽', rThanks.ironic === false, show(rThanks))
  eq('「谢谢啊」不记成吐槽', !rThanks.hits.some((h) => h.cls === '吐槽'), show(rThanks))

  const rThanksYou = analyzeEmotion('谢谢你啊')
  const friendly = hitOf(rThanksYou, '友善')
  eq('「谢谢你啊」真诚道谢记为 strong 友善',
    rThanksYou.ironic === false && rThanksYou.strong === true && friendly !== undefined,
    show(rThanksYou))

  const rFixed = analyzeEmotion('报错修好了，谢谢')
  eq('「报错修好了，谢谢」不判反讽（负面语境 + 礼貌谢谢不误伤）',
    rFixed.ironic === false, show(rFixed))
  eq('「报错修好了，谢谢」不记成吐槽',
    !rFixed.hits.some((h) => h.cls === '吐槽'), show(rFixed))

  const rOvertime = analyzeEmotion('今天加班到半夜，辛苦了')
  eq('「加班到半夜，辛苦了」不判反讽', rOvertime.ironic === false, show(rOvertime))
  eq('「加班到半夜，辛苦了」保留友善且不记吐槽',
    hitOf(rOvertime, '友善') !== undefined && !rOvertime.hits.some((h) => h.cls === '吐槽'),
    show(rOvertime))

  const rIronic = analyzeEmotion('你可真会安排，周六开会最让人开心了')
  eq('明确反讽标记「可真」仍判反讽', rIronic.ironic === true, show(rIronic))
  eq('明确反讽句型仍记成吐槽（strong）',
    hitOf(rIronic, '吐槽') !== undefined && hitOf(rIronic, '吐槽').score >= 0.62, show(rIronic))

  const rIronic2 = analyzeEmotion('又崩了，真棒')
  eq('负面语境 + 非礼貌正面字面词仍判反讽', rIronic2.ironic === true, show(rIronic2))

  const ironyMarkers = extractConstValue(src, 'IRONY_MARKERS')
  eq('IRONY_MARKERS 不含常规礼貌语',
    !['谢谢啊', '谢了啊', '真贴心', '真周到', '辛苦了呢', '真是辛苦']
      .some((marker) => ironyMarkers.includes(marker)),
    JSON.stringify(ironyMarkers))
  eq('IRONY_MARKERS 保留明确反讽信号（可真/倒是/呵呵/好得很）',
    ['可真', '倒是', '呵呵', '好得很'].every((marker) => ironyMarkers.includes(marker)),
    JSON.stringify(ironyMarkers))
  const positiveSurface = extractConstValue(src, 'POSITIVE_SURFACE')
  eq('POSITIVE_SURFACE 不含谢谢/感谢/辛苦/贴心/周到（礼貌语不作反讽证据）',
    !['谢谢', '感谢', '辛苦', '贴心', '周到'].some((word) => positiveSurface.includes(word)),
    JSON.stringify(positiveSurface))

  // ---- ③ 转折加成在 capScore 之前 ----
  const rAdv = analyzeEmotion('不行，但是很有意思')
  const praiseAdv = hitOf(rAdv, '夸赞')
  eq('「不行，但是很有意思」不再判 strong', rAdv.strong === false, show(rAdv))
  eq('「不行，但是很有意思」分数封顶在强阈值之下（<= 0.61）',
    praiseAdv !== undefined && praiseAdv.score <= 0.62 - 0.01 + 1e-9 && praiseAdv.score < 0.62,
    praiseAdv ? `score=${praiseAdv.score}` : show(rAdv))

  const rAdvPlain = analyzeEmotion('不行，但是有意思')
  const praiseAdvPlain = hitOf(rAdvPlain, '夸赞')
  eq('弱词在转折后仍获得加成（0.55 -> 0.61）但被上限钳住',
    praiseAdvPlain !== undefined && praiseAdvPlain.score > 0.55 &&
      praiseAdvPlain.score <= 0.62 - 0.01 + 1e-9,
    praiseAdvPlain ? `score=${praiseAdvPlain.score}` : show(rAdvPlain))

  const rStrongAdv = analyzeEmotion('不行，但是太好了')
  const joyAdv = hitOf(rStrongAdv, '喜悦')
  eq('强词在转折后仍判 strong',
    rStrongAdv.strong === true && joyAdv !== undefined && joyAdv.score >= 0.9,
    show(rStrongAdv))

  const rBeforeAdv = analyzeEmotion('太好了，但是不行')
  eq('转折前的强词不受影响仍判 strong', rBeforeAdv.strong === true, show(rBeforeAdv))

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
console.log('=== A13 情绪误判回归（从真实 index.js 装配 analyzeEmotion）===')
for (const a of base.assertions) check(a.name, a.ok, a.detail)

// ---------------------------------------------------------------- 变异自证
const MUTATIONS = [
  {
    name: 'M1 把「不太」放回 NON_NEGATION_PHRASES',
    edits: [{
      from: "  '非常', '不错', '不好意思', '没关系', '没事', '不错过',",
      to: "  '非常', '不错', '不太', '不好意思', '没关系', '没事', '不错过',",
    }],
  },
  {
    name: 'M2 从 DIMINISHERS 删掉「不太」',
    edits: [{
      from: "  { words: ['不太'], factor: 0.5 },\n",
      to: '',
    }],
  },
  {
    name: 'M3 IRONY_MARKERS 重新收「谢谢啊」「真贴心」',
    edits: [{
      from: "const IRONY_MARKERS = [\n  '可真', '倒是', '真好意思', '真会', '真行', '呵呵', '真棒呢', '厉害了呢',\n  '好得很',\n]",
      to: "const IRONY_MARKERS = [\n  '可真', '倒是', '真好意思', '真会', '真行', '呵呵', '真棒呢', '厉害了呢',\n  '好得很', '谢谢啊', '谢了啊', '真贴心', '真周到', '辛苦了呢', '真是辛苦',\n]",
    }],
  },
  {
    name: 'M4 POSITIVE_SURFACE 重新收「谢谢/感谢/辛苦/贴心/周到」',
    edits: [{
      from: "const POSITIVE_SURFACE = [\n  '开心', '高兴', '棒', '好得', '厉害', '优秀', '完美', '满意', '舒坦',\n  '会安排', '真行', '真好',\n]",
      to: "const POSITIVE_SURFACE = [\n  '开心', '高兴', '棒', '好得', '厉害', '优秀', '完美', '满意', '舒坦',\n  '谢谢', '感谢', '辛苦', '贴心', '周到', '会安排', '真行', '真好',\n]",
    }],
  },
  {
    name: 'M5 词条打分不再乘转折权重（只删不加回）',
    edits: [{
      from: '        const modifier = modifierBefore(text, at) * weightAt(at)',
      to: '        const modifier = modifierBefore(text, at)',
    }],
  },
  {
    name: 'M6 去掉 capScore 的弱词封顶',
    edits: [{
      from: '  if (baseIntensity < STRONG_THRESHOLD) {\n    // 留一点余量，确保严格低于强阈值，不会因浮点误差越界\n    return Math.min(scored, STRONG_THRESHOLD - 0.01)\n  }',
      to: '  if (false && baseIntensity < STRONG_THRESHOLD) {\n    return Math.min(scored, STRONG_THRESHOLD - 0.01)\n  }',
    }],
  },
  {
    name: 'M7 恢复旧 bug：转折 ×1.4 改回 capScore 之后执行',
    edits: [
      {
        from: '        const modifier = modifierBefore(text, at) * weightAt(at)',
        to: '        const modifier = modifierBefore(text, at)',
      },
      {
        from: '  const hits = [...best.values()].sort((left, right) => right.score - left.score)',
        to: `  if (segments.length > 1) {
    for (const [cls, hit] of best) {
      const plain = hit.evidence.replace(/^不/, '')
      for (let i = 1; i < segments.length; i += 1) {
        if (segments[i].text.includes(plain)) {
          best.set(cls, { ...hit, score: Math.min(1, hit.score * segments[i].weight) })
        }
      }
    }
  }

  const hits = [...best.values()].sort((left, right) => right.score - left.score)`,
      },
    ],
  },
]

console.log('\n=== 变异自证（系统临时目录源码副本，每个变异须红 >= 1 条）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a13-emotion-'))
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
