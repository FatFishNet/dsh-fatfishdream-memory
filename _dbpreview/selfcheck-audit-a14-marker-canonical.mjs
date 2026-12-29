/**
 * A14 + C16：唯一标记规范（D02=A、D03=A）的同一语料双端一致性 + 变异自证。
 *
 * ## 规范（client.js 擦除器 / index.js 解析器同一口径）
 *   1. 行首严格 `^<!--mem-log\b`：无缩进、只认 `mem-log`（旧 fact/note/fix 两端都不处理）；
 *   2. 只剥标记，不吞 `-->` 后的同行正文；
 *   3. 未闭合标记保持流式整段擦除语义，但遇到下一条行首标记即停，且不跨过已闭合标记；
 *   4. 命令式注释 `<!--` 后空白含 Tab，`hasMarker` / `hasCompleteMarker` 与擦除谓词同口径；
 *   5. C16：解析器正文 tempered，第一条缺 `-->` 不吞掉第二条完整标记的参数与正文；
 *      保持 5 个捕获组 `[1]=kind [2]=topic [3]=summary [4]=keywords [5]=正文`、参数顺序不变。
 *
 * ## 做法
 *   从 client.js / index.js 源码抽取真实正则与 `hasMarker` / `hasCompleteMarker` 函数，
 *   按 client.js `stripMemMarkers` 的三步顺序搭等价行为 harness（并断言接线锚点），
 *   两端跑**同一份语料**断言规范。变异自证在系统临时目录写源码副本，
 *   至少 5 个变异必须各红 ≥1 条断言，finally 清理，不留 .mutbak，不碰真实记忆根。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const PLUGIN = path.join(REPO, 'dsh-fatfishdream-memory')

/** 从源码抽一条 `const NAME = /.../flags` 并返回真 RegExp。 */
function extractRegex(src, name) {
  const m = src.match(new RegExp(`^\\s*const ${name} = (/.*?/[gimsuy]*)\\s*$`, 'm'))
  if (!m) throw new Error(`抽取 ${name} 失败`)
  return new Function(`return ${m[1]}`)()
}

/** 从源码抽 `const NAME = (node) => { ... }` 原文（installMarkerScrubber 内 6 空格缩进）。 */
function extractArrow(src, name) {
  const at = src.indexOf(`const ${name} = `)
  if (at < 0) throw new Error(`抽取 ${name} 失败：找不到起点`)
  const end = src.indexOf('\n      }\n', at)
  if (end < 0) throw new Error(`抽取 ${name} 失败：找不到终点`)
  return src.slice(at, end + '\n      }'.length)
}

/** 构建 client 端真实正则 + 真实闸门函数 + 与 stripMemMarkers 同序的 harness。 */
function buildClient(src) {
  for (const anchor of [
    'MEM_PARTIAL_RE.lastIndex = 0', 'MEM_PARTIAL_RE.exec(after)',
    'after.replace(MEM_STRIP_RE', 'afterStrip.replace(MEM_COMMENT_LIKE_RE',
    'opts.skipPartial !== true',
  ]) {
    if (!src.includes(anchor)) throw new Error(`client.js 接线锚点缺失：${anchor}`)
  }
  const MEM_STRIP_RE = extractRegex(src, 'MEM_STRIP_RE')
  const MEM_PARTIAL_RE = extractRegex(src, 'MEM_PARTIAL_RE')
  const MEM_COMMENT_LIKE_RE = extractRegex(src, 'MEM_COMMENT_LIKE_RE')
  const MARKER_HINT_RE = extractRegex(src, 'MARKER_HINT_RE')
  const COMPLETE_MARKER_HINT = extractRegex(src, 'COMPLETE_MARKER_HINT')
  const hasMarkerSrc = extractArrow(src, 'hasMarker')
  const hasCompleteMarkerSrc = extractArrow(src, 'hasCompleteMarker')
  if (!hasMarkerSrc.includes('MARKER_HINT_RE')) throw new Error('hasMarker 未用 MARKER_HINT_RE')
  if (!hasCompleteMarkerSrc.includes('COMPLETE_MARKER_HINT')) {
    throw new Error('hasCompleteMarker 未用 COMPLETE_MARKER_HINT')
  }
  const factory = new Function(
    'MEM_STRIP_RE', 'MEM_PARTIAL_RE', 'MEM_COMMENT_LIKE_RE', 'MARKER_HINT_RE', 'COMPLETE_MARKER_HINT',
    `${hasMarkerSrc}
     ${hasCompleteMarkerSrc}
     function strip(text, opts = {}) {
       let after = text
       if (opts.skipPartial !== true) {
         MEM_PARTIAL_RE.lastIndex = 0
         const partial = MEM_PARTIAL_RE.exec(after)
         if (partial) after = after.slice(0, partial.index) + after.slice(partial.index + partial[0].length)
       }
       after = after.replace(MEM_STRIP_RE, '')
       after = after.replace(MEM_COMMENT_LIKE_RE, '')
       return after
     }
     return { hasMarker, hasCompleteMarker, strip }`,
  )
  return {
    ...factory(MEM_STRIP_RE, MEM_PARTIAL_RE, MEM_COMMENT_LIKE_RE, MARKER_HINT_RE, COMPLETE_MARKER_HINT),
    regexes: { MEM_STRIP_RE, MEM_PARTIAL_RE, MEM_COMMENT_LIKE_RE, MARKER_HINT_RE, COMPLETE_MARKER_HINT },
  }
}

/** 构建 server 端真 MEM_MARKER_RE。 */
function buildServer(src) {
  return { MEM_MARKER_RE: extractRegex(src, 'MEM_MARKER_RE') }
}

/** 同一份规范语料 —— client 与 server 都吃这里的 text。 */
const CORPUS = [
  {
    id: 'C01-完整行首标记',
    text: '结论前\n<!--mem-log topic=开发日志 summary=对齐标记规范 keywords=A14｜C16\n正文第一行\n正文第二行\n-->\n结论后',
    strip: '结论前\n\n结论后',
    stripFast: '结论前\n\n结论后',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [{
      kind: 'mem-log', topic: '开发日志', summary: '对齐标记规范',
      keywords: 'A14｜C16', body: '正文第一行\n正文第二行\n',
    }],
    expectDualRecognized: true,
  },
  {
    id: 'C02-缩进标记不擦不认',
    text: '前文\n  <!--mem-log topic=开发日志\n缩进正文\n-->\n后文',
    strip: '前文\n  <!--mem-log topic=开发日志\n缩进正文\n-->\n后文',
    stripFast: '前文\n  <!--mem-log topic=开发日志\n缩进正文\n-->\n后文',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C02b-Tab缩进标记不擦不认',
    text: '前文\n\t<!--mem-log topic=开发日志\n缩进正文\n-->\n后文',
    strip: '前文\n\t<!--mem-log topic=开发日志\n缩进正文\n-->\n后文',
    stripFast: '前文\n\t<!--mem-log topic=开发日志\n缩进正文\n-->\n后文',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C03-旧kind不擦不认',
    text: '<!--mem-fact topic=开发日志\n旧正文F\n-->\n<!--mem-note topic=开发日志\n旧正文N\n-->\n<!--mem-fix topic=开发日志\n旧正文X\n-->',
    strip: '<!--mem-fact topic=开发日志\n旧正文F\n-->\n<!--mem-note topic=开发日志\n旧正文N\n-->\n<!--mem-fix topic=开发日志\n旧正文X\n-->',
    stripFast: '<!--mem-fact topic=开发日志\n旧正文F\n-->\n<!--mem-note topic=开发日志\n旧正文N\n-->\n<!--mem-fix topic=开发日志\n旧正文X\n-->',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C04-闭合后同行正文保留',
    text: '<!--mem-log topic=开发日志 summary=摘要 keywords=KW\n正文\n--> 后文',
    strip: ' 后文',
    stripFast: ' 后文',
    hasMarker: true,
    hasCompleteMarker: true,
    partialStandalone: false, // PARTIAL 不得碰已闭合标记
    server: [{ kind: 'mem-log', topic: '开发日志', summary: '摘要', keywords: 'KW', body: '正文\n' }],
    expectDualRecognized: true,
  },
  {
    id: 'C04b-紧凑闭合+同行正文',
    text: '<!--mem-log topic=开发日志 --> 后文',
    strip: ' 后文',
    stripFast: ' 后文',
    hasMarker: true,
    hasCompleteMarker: true,
    partialStandalone: false,
    server: [],
  },
  {
    id: 'C05-Tab命令式注释',
    text: '前\n<!--\t记忆写入命令：log.ps1 "正文"\t-->\n后',
    strip: '前\n\n后',
    stripFast: '前\n\n后',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [],
  },
  {
    id: 'C05b-空格命令式注释',
    text: '前\n<!-- 记忆写入命令：log.ps1 "正文" -->\n后',
    strip: '前\n\n后',
    stripFast: '前\n\n后',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [],
  },
  {
    id: 'C06-C16首条缺箭头次条完整',
    text: '<!--mem-log topic=开发日志 summary=第一条 keywords=K1\n第一条正文\n<!--mem-log topic=插件/装载 summary=第二条 keywords=K2\n第二条正文\n-->\n尾段\n',
    strip: '\n尾段\n',
    stripFast: '<!--mem-log topic=开发日志 summary=第一条 keywords=K1\n第一条正文\n\n尾段\n',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [{
      kind: 'mem-log', topic: '插件/装载', summary: '第二条', keywords: 'K2', body: '第二条正文\n',
    }],
    expectDualRecognized: true,
  },
  {
    id: 'C07-流式未闭合整段擦',
    text: '结论\n<!--mem-log topic=开发日志\n- 第一点\n- 第二点',
    strip: '结论\n',
    stripFast: '结论\n<!--mem-log topic=开发日志\n- 第一点\n- 第二点',
    hasMarker: true,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C08-半截kind不认',
    text: '正文\n<!--mem-l',
    strip: '正文\n<!--mem-l',
    stripFast: '正文\n<!--mem-l',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C09-行内提到标记不动',
    text: '写法是 `<!--mem-log topic=x` 加 `-->` 这样',
    strip: '写法是 `<!--mem-log topic=x` 加 `-->` 这样',
    stripFast: '写法是 `<!--mem-log topic=x` 加 `-->` 这样',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C10-正文含反引号',
    text: '结论\n<!--mem-log topic=技术讨论 summary=讲符号\n正文含 `ensureLayout()`\n-->\n尾段',
    strip: '结论\n\n尾段',
    stripFast: '结论\n\n尾段',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [{
      kind: 'mem-log', topic: '技术讨论', summary: '讲符号',
      keywords: undefined, body: '正文含 `ensureLayout()`\n',
    }],
    expectDualRecognized: true,
  },
  {
    id: 'C11-参数顺序写反',
    text: '<!--mem-log topic=开发日志 keywords=a｜b summary=测试摘要\n正文\n-->',
    strip: '',
    stripFast: '',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [{
      kind: 'mem-log', topic: '开发日志', summary: undefined,
      keywords: 'a｜b summary=测试摘要', body: '正文\n',
    }],
    expectDualRecognized: true,
  },
  {
    id: 'C12-开标签自带箭头',
    text: '<!--mem-log topic=测试 -->\n这是一条正文\n-->',
    strip: '\n这是一条正文\n-->',
    stripFast: '\n这是一条正文\n-->',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [{ kind: 'mem-log', topic: '测试', summary: undefined, keywords: undefined, body: '\n这是一条正文\n' }],
    expectDualRecognized: true,
  },
]

/**
 * 核心断言：纯函数，同一份语料对给定源码跑两端。
 * 返回失败清单，既用于正式运行，也用于变异自证。
 */
function coreAssertions(clientSrc, indexSrc) {
  const failures = []
  let checks = 0
  const eq = (name, actual, expected) => {
    checks++
    if (actual !== expected) {
      failures.push(`${name}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
    }
  }
  const client = buildClient(clientSrc)
  const server = buildServer(indexSrc)
  const textNode = (text) => ({ nodeType: 3, nodeValue: text })
  const elemNode = (text) => ({ nodeType: 1, textContent: text })

  // 5 捕获组纪律（含 C16 tempered 断言不得被算成捕获组）
  const literal = indexSrc.match(/^\s*const MEM_MARKER_RE = (\/.*?\/gms?)\s*$/m)?.[1] ?? ''
  const groupCount = (literal.match(/\((?!\?[:=!])/g) || []).length
  eq('server MEM_MARKER_RE 恰好 5 个捕获组', groupCount, 5)
  eq('client 与 server 都认行首严格 ^<!--mem-log',
    client.regexes.MEM_STRIP_RE.source.startsWith('^<!--mem-log')
    && server.MEM_MARKER_RE.source.startsWith('^<!--(mem-log)'), true)

  for (const c of CORPUS) {
    const p = c.id
    eq(`${p} client strip 延迟路径`, client.strip(c.text), c.strip)
    eq(`${p} client strip 快擦路径`, client.strip(c.text, { skipPartial: true }), c.stripFast)
    eq(`${p} hasMarker（文本节点）`, client.hasMarker(textNode(c.text)), c.hasMarker)
    eq(`${p} hasMarker（元素节点）`, client.hasMarker(elemNode(c.text)), c.hasMarker)
    eq(`${p} hasCompleteMarker`, client.hasCompleteMarker(textNode(c.text)), c.hasCompleteMarker)

    if ('partialStandalone' in c) {
      eq(`${p} MEM_PARTIAL_RE 不碰已闭合标记`,
        client.regexes.MEM_PARTIAL_RE.test(c.text), c.partialStandalone)
    }

    const hits = [...c.text.matchAll(server.MEM_MARKER_RE)]
    eq(`${p} server 匹配条数`, hits.length, c.server.length)
    if (c.server.length > 0 && hits.length === c.server.length) {
      hits.forEach((h, i) => {
        const want = c.server[i]
        for (const [idx, key] of [[1, 'kind'], [2, 'topic'], [3, 'summary'], [4, 'keywords'], [5, 'body']]) {
          eq(`${p} server 第 ${i + 1} 条 [${idx}]=${key}`, h[idx], want[key])
        }
      })
    }
    // 两端一致性：规范内的 mem-log 标记两端都认；其余形态两端都不按 mem-log 写
    eq(`${p} 双端一致：规范标记两端都认（否则都不认）`,
      c.server.length > 0 && c.hasCompleteMarker, c.expectDualRecognized === true)
  }

  // Tab 注释闸门与空格形式一致（元素节点同样触发）
  eq('Tab 注释与空格注释 hasMarker 一致',
    client.hasMarker(elemNode('<!--\t命令\t-->')), client.hasMarker(elemNode('<!-- 命令 -->')))
  eq('Tab 注释与空格注释 hasCompleteMarker 一致',
    client.hasCompleteMarker(elemNode('<!--\t命令\t-->')),
    client.hasCompleteMarker(elemNode('<!-- 命令 -->')), true)

  return { checks, failures }
}

// ── 正式运行 ──
const realClientSrc = fs.readFileSync(path.join(PLUGIN, 'client.js'), 'utf8')
const realIndexSrc = fs.readFileSync(path.join(PLUGIN, 'index.js'), 'utf8')
const base = coreAssertions(realClientSrc, realIndexSrc)
let pass = base.checks - base.failures.length
let fail = base.failures.length
const check = (name, okValue, detail = '') => {
  if (okValue) pass++
  else fail++
  console.log(`${okValue ? '✅' : '❌'} ${name}${okValue || !detail ? '' : '  ← ' + detail}`)
}
console.log(`=== ① 同一语料双端规范断言（${CORPUS.length} 条语料）===`)
console.log(`${pass} 通过 / ${fail} 失败（共 ${base.checks} 条断言）`)
for (const f of base.failures) console.log(`  ❌ ${f}`)

// ── 变异自证：系统临时目录源码副本，finally 清理，无 .mutbak ──
const MUTATIONS = [
  {
    name: 'M1 恢复 MEM_STRIP_RE 缩进匹配',
    file: 'client.js',
    from: 'const MEM_STRIP_RE = /^<!--mem-log\\b',
    to: 'const MEM_STRIP_RE = /^[ \\t]*<!--mem-log\\b',
  },
  {
    name: 'M2 恢复 MEM_STRIP_RE 旧 kind',
    file: 'client.js',
    from: 'const MEM_STRIP_RE = /^<!--mem-log\\b',
    to: 'const MEM_STRIP_RE = /^<!--mem-(?:log|fact|note|fix)\\b',
  },
  {
    name: 'M3 恢复 PARTIAL 吞后文（旧正则）',
    file: 'client.js',
    from: 'const MEM_PARTIAL_RE = /^<!--mem-log\\b(?!(?:(?!^<!--mem-log)[\\s\\S])*?-->)(?:(?!^<!--mem-log)[\\s\\S])*/gm',
    to: 'const MEM_PARTIAL_RE = /^[ \\t]*<!--mem-(?:l(?:og)?|f(?:act|ix)?|n(?:ote)?)?[\\s\\S]*$/m',
  },
  {
    name: 'M4 C16 去掉 MEM_MARKER_RE tempered 保护',
    file: 'index.js',
    from: '((?:(?!^<!--mem-log)[\\s\\S])*?)',
    to: '([\\s\\S]*?)',
  },
  {
    name: 'M5 hasMarker 不认 Tab',
    file: 'client.js',
    from: 'const MARKER_HINT_RE = /^<!--mem-log\\b|<!--[ \\t]/m',
    to: 'const MARKER_HINT_RE = /^<!--mem-log\\b|<!-- /m',
  },
  {
    name: 'M6 COMPLETE_MARKER_HINT 不认 Tab',
    file: 'client.js',
    from: 'const COMPLETE_MARKER_HINT = /(?:^<!--mem-log\\b|<!--[ \\t])[\\s\\S]*?-->/m',
    to: 'const COMPLETE_MARKER_HINT = /(?:^<!--mem-log\\b|<!-- )[\\s\\S]*?-->/m',
  },
  {
    name: 'M7 MEM_STRIP_RE 退回行尾约束（吞/漏同行后文）',
    file: 'client.js',
    from: 'const MEM_STRIP_RE = /^<!--mem-log\\b(?:(?!^<!--mem-log)[\\s\\S]){0,5000}?-->/gm',
    to: 'const MEM_STRIP_RE = /^<!--mem-log\\b(?:(?!^<!--mem-log)[\\s\\S]){0,5000}?-->[ \\t]*$/gm',
  },
]

console.log('\n=== ② 变异自证（系统临时目录副本，每次须红 ≥1）===')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-a14-c16-'))
try {
  for (const mut of MUTATIONS) {
    const mutClient = path.join(tmp, 'client.js')
    const mutIndex = path.join(tmp, 'index.js')
    let c = realClientSrc
    let i = realIndexSrc
    if (mut.file === 'client.js') {
      if (!c.includes(mut.from)) throw new Error(`${mut.name}: 变异锚点不存在`)
      c = c.replace(mut.from, mut.to)
    } else {
      if (!i.includes(mut.from)) throw new Error(`${mut.name}: 变异锚点不存在`)
      i = i.replace(mut.from, mut.to)
    }
    fs.writeFileSync(mutClient, c, 'utf8')
    fs.writeFileSync(mutIndex, i, 'utf8')
    const res = coreAssertions(fs.readFileSync(mutClient, 'utf8'), fs.readFileSync(mutIndex, 'utf8'))
    const red = res.failures.length
    console.log(`${red >= 1 ? '✅' : '❌'} ${mut.name}: 红 ${red} 条 / ${res.checks} 条断言` +
      (red > 0 ? `（例：${res.failures[0].split(':')[0]}）` : ' ← 变异存活'))
    check(`${mut.name} 至少红 1 条`, red >= 1)
  }
  const leftovers = fs.readdirSync(tmp).filter((f) => f.endsWith('.mutbak'))
  check('临时目录无 .mutbak 残留', leftovers.length === 0)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
check('临时目录已清理', !fs.existsSync(tmp))

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
