/**
 * A14 + C16：唯一标记规范（D02=A、D03=A）的同一语料双端一致性 + 变异自证。
 *
 * ## 规范（client.js 擦除器 / index.js 解析器同一口径）
 *   1. 行首严格 `^<!--mem-log` + 后缀「参数 / 部分参数名（文末未带 =）/ 换行（含 CRLF）/`-->`」判据（R15 复查修复）：
 *      无缩进、只认 `mem-log`（旧 fact/note/fix 两端都不处理），
 *      `mem-log-topic=` 类畸形后缀两端都不认（可见但不入库）；
 *   2. 完整标记区间与 server `MEM_MARKER_RE` 完全一致（含开标签自带 `-->` + 正文 + 收盘 `-->`
 *      整段剥除、参数固定顺序）；单行紧凑只有一个 `-->`（服务端不解析）不剥、不判完整、不入库，
 *      不吞完整标记收尾 `-->` 后的同行正文；
 *   3. 未闭合标记保持流式整段擦除语义，但遇到下一条行首标记即停，且不跨过已闭合标记；
 *      同一节点多条未闭合标记必须由 stripMemMarkers 循环逐条擦净（R15）；
 *      标记体长度与服务端一致、不设 5000 字上限（R15）；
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
  // R15：stripMemMarkers 必须循环处理同一节点的多条未闭合标记。
  // 从源码检测，保证「去掉循环」的变异会让本 harness 一起退回单次 exec。
  const partialLoop = /for \(;;\)\s*\{\s*MEM_PARTIAL_RE\.lastIndex = 0\s*const partial = MEM_PARTIAL_RE\.exec\(after\)\s*if \(!partial\) break/.test(src)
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
    'partialLoop',
    `${hasMarkerSrc}
     ${hasCompleteMarkerSrc}
     function strip(text, opts = {}) {
       let after = text
       if (opts.skipPartial !== true) {
         if (partialLoop) {
           for (;;) {
             MEM_PARTIAL_RE.lastIndex = 0
             const partial = MEM_PARTIAL_RE.exec(after)
             if (!partial) break
             after = after.slice(0, partial.index) + after.slice(partial.index + partial[0].length)
           }
         } else {
           MEM_PARTIAL_RE.lastIndex = 0
           const partial = MEM_PARTIAL_RE.exec(after)
           if (partial) after = after.slice(0, partial.index) + after.slice(partial.index + partial[0].length)
         }
       }
       after = after.replace(MEM_STRIP_RE, '')
       after = after.replace(MEM_COMMENT_LIKE_RE, '')
       return after
     }
     return { hasMarker, hasCompleteMarker, strip }`,
  )
  return {
    ...factory(MEM_STRIP_RE, MEM_PARTIAL_RE, MEM_COMMENT_LIKE_RE, MARKER_HINT_RE, COMPLETE_MARKER_HINT, partialLoop),
    partialLoop,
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
    // 2026-12-29 R15 复查修复：只有一个 `-->` 的紧凑单行服务端不解析 → 客户端也不得擦掉（D03）。
    id: 'C04b-紧凑闭合+同行正文',
    text: '<!--mem-log topic=开发日志 --> 后文',
    strip: '<!--mem-log topic=开发日志 --> 后文',
    stripFast: '<!--mem-log topic=开发日志 --> 后文',
    hasMarker: true,
    hasCompleteMarker: false,
    partialStandalone: false,
    server: [],
    dualReject: true,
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
    // 开标签自带 `-->` 后正文再收盘 `-->`：服务端把整段（含第二个 `-->`）解析为一条流水，
    // 客户端必须整段擦除，而不是只擦开标签留下裸正文与孤儿 `-->`。
    id: 'C12-开标签自带箭头',
    text: '<!--mem-log topic=测试 -->\n这是一条正文\n-->',
    strip: '',
    stripFast: '',
    hasMarker: true,
    hasCompleteMarker: true,
    partialStandalone: false,
    server: [{ kind: 'mem-log', topic: '测试', summary: undefined, keywords: undefined, body: '\n这是一条正文\n' }],
    expectDualRecognized: true,
  },
  {
    // R15 畸形后缀：旧 \b 会擦、服务端不认（擦掉即永不入库）；对齐后可见但不入库。
    id: 'C13-畸形后缀mem-log-topic',
    text: '前文\n<!--mem-log-topic=开发日志\n畸形正文\n-->\n后文',
    strip: '前文\n<!--mem-log-topic=开发日志\n畸形正文\n-->\n后文',
    stripFast: '前文\n<!--mem-log-topic=开发日志\n畸形正文\n-->\n后文',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
    dualReject: true,
  },
  {
    id: 'C13b-畸形后缀流式未闭合',
    text: '前文\n<!--mem-log-topic=开发日志\n还在写',
    strip: '前文\n<!--mem-log-topic=开发日志\n还在写',
    stripFast: '前文\n<!--mem-log-topic=开发日志\n还在写',
    hasMarker: false,
    hasCompleteMarker: false,
    server: [],
    dualReject: true,
  },
  {
    // R15 同一节点多条未闭合标记：stripMemMarkers 必须循环逐条擦净。
    id: 'C14-同节点多条未闭合标记',
    text: '结论\n<!--mem-log topic=第一条\n正文一\n<!--mem-log topic=第二条\n正文二',
    strip: '结论\n',
    stripFast: '结论\n<!--mem-log topic=第一条\n正文一\n<!--mem-log topic=第二条\n正文二',
    hasMarker: true,
    hasCompleteMarker: false,
    server: [],
  },
  {
    // R15 超长标记体：旧 5000 字上限漏擦，服务端无上限照常入库 → 两端对齐。
    id: 'C15-超长标记体两端一致',
    text: '<!--mem-log topic=开发日志 summary=超长\n' + '很长的正文。'.repeat(1000) + '\n--> 后文',
    strip: ' 后文',
    stripFast: ' 后文',
    hasMarker: true,
    hasCompleteMarker: true,
    server: [{
      kind: 'mem-log', topic: '开发日志', summary: '超长',
      keywords: undefined, body: '很长的正文。'.repeat(1000) + '\n',
    }],
    expectDualRecognized: true,
  },
  // 2026-12-29 R15 §2.5 / §5 第 4 条：流式写到参数名、还没出现 `=` 的中间态
  // （topic / summary / keywords 的全部非空前缀，含完整参数名尚未敲出 `=` 的时刻）
  // 在节点文本末尾必须被隐藏/擦除；hasMarker=true（要排队扫描）、hasCompleteMarker=false（不走快擦）、server 不认。
  ...['topic', 'summary', 'keywords'].flatMap((word) =>
    Array.from({ length: word.length }, (_, i) => word.slice(0, i + 1)).map((prefix) => ({
      id: `C16-流式参数名-${word}-${prefix}`,
      text: '前文\n<!--mem-log ' + prefix,
      strip: '前文\n',
      stripFast: '前文\n<!--mem-log ' + prefix,
      hasMarker: true,
      hasCompleteMarker: false,
      server: [],
    }))),
  {
    // CRLF 标准标记：`\r?\n` 显式收尾，topic/summary/keywords 不得把 `\r` 吞进捕获组。
    id: 'C17-CRLF标准标记',
    text: '前文\r\n<!--mem-log topic=开发日志 summary=CRLF摘要 keywords=KW1｜KW2\r\n正文第一行\r\n正文第二行\r\n-->\r\n后文',
    strip: '前文\r\n\r\n后文',
    stripFast: '前文\r\n\r\n后文',
    hasMarker: true,
    hasCompleteMarker: true,
    partialStandalone: false,
    server: [{
      kind: 'mem-log', topic: '开发日志', summary: 'CRLF摘要',
      keywords: 'KW1｜KW2', body: '正文第一行\r\n正文第二行\r\n',
    }],
    expectDualRecognized: true,
  },
  {
    // CRLF 无参数标记：开标签直接 CRLF 换行，服务端与客户端都必须认。
    id: 'C18-CRLF无参数标记',
    text: '<!--mem-log\r\n正文\r\n-->',
    strip: '',
    stripFast: '',
    hasMarker: true,
    hasCompleteMarker: true,
    partialStandalone: false,
    server: [{ kind: 'mem-log', topic: undefined, summary: undefined, keywords: undefined, body: '正文\r\n' }],
    expectDualRecognized: true,
  },
  {
    id: 'C19-CRLF双箭头整段擦',
    text: '<!--mem-log topic=测试 -->\r\n这是一条正文\r\n-->',
    strip: '',
    stripFast: '',
    hasMarker: true,
    hasCompleteMarker: true,
    partialStandalone: false,
    server: [{ kind: 'mem-log', topic: '测试', summary: undefined, keywords: undefined, body: '\r\n这是一条正文\r\n' }],
    expectDualRecognized: true,
  },
  {
    id: 'C20-CRLF流式部分参数名',
    text: '前文\r\n<!--mem-log top',
    strip: '前文\r\n',
    stripFast: '前文\r\n<!--mem-log top',
    hasMarker: true,
    hasCompleteMarker: false,
    server: [],
  },
  {
    id: 'C21-CRLF紧凑单箭头不擦不入库',
    text: '<!--mem-log topic=开发日志 --> 后文\r\n下一行',
    strip: '<!--mem-log topic=开发日志 --> 后文\r\n下一行',
    stripFast: '<!--mem-log topic=开发日志 --> 后文\r\n下一行',
    hasMarker: true,
    hasCompleteMarker: false,
    partialStandalone: false,
    server: [],
    dualReject: true,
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
  eq('client stripMemMarkers 循环处理多条未闭合标记', client.partialLoop, true)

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

    server.MEM_MARKER_RE.lastIndex = 0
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
    if (c.dualReject) {
      eq(`${p} 双端都不认（可见但不入库）`, c.server.length === 0 && !c.hasCompleteMarker, true)
    }
    // 2026-12-29 R15 复查修复：客户端完整擦除区间必须与服务端解析区间逐字一致 ——
    // 防止「客户端擦掉但服务端不入库」或「服务端入库整段、客户端只擦开标签」。
    client.regexes.MEM_STRIP_RE.lastIndex = 0
    const clientFullMatches = [...c.text.matchAll(client.regexes.MEM_STRIP_RE)].map((m) => m[0])
    const serverFullMatches = hits.map((m) => m[0])
    eq(`${p} 完整标记区间双端一致（STRIP == MEM_MARKER_RE match[0]）`,
      JSON.stringify(clientFullMatches), JSON.stringify(serverFullMatches))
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
const SUFFIX_NEW = '[ \\t]*(?:\\r?\\n|-->|$)|[ \\t]+(?:topic|summary|keywords)=|[ \\t]+(?:t(?:o(?:p(?:i(?:c)?)?)?)?|s(?:u(?:m(?:m(?:a(?:r(?:y)?)?)?)?)?)?|k(?:e(?:y(?:w(?:o(?:r(?:d(?:s)?)?)?)?)?)?)?)(?![\\s\\S])'
const SUFFIX_R15 = '[ \\t]*(?:\\n|-->|$)|[ \\t]+(?:topic|summary|keywords)='
const CLIENT_PARAMS_BODY = '(?:[ \\t]+topic=[^\\n]*?)?(?:[ \\t]+summary=[^\\n]*?)?(?:[ \\t]+keywords=[^\\n]*?)?[ \\t]*(?:\\r?\\n|-->)(?:(?!^<!--mem-log)[\\s\\S])*?-->'
const STRIP_LINE = `const MEM_STRIP_RE = /^<!--mem-log(?=${SUFFIX_NEW})${CLIENT_PARAMS_BODY}/gm`
const PARTIAL_LINE = `const MEM_PARTIAL_RE = /^<!--mem-log(?=${SUFFIX_NEW})(?!(?:(?!^<!--mem-log)[\\s\\S])*?-->)(?:(?!^<!--mem-log)[\\s\\S])*/gm`
const HINT_LINE = `const MARKER_HINT_RE = /^<!--mem-log(?=${SUFFIX_NEW})|<!--[ \\t]/m`
const COMPLETE_LINE = `const COMPLETE_MARKER_HINT = /(?:^<!--mem-log${CLIENT_PARAMS_BODY}|<!--[ \\t][\\s\\S]*?-->)/m`
const MUTATIONS = [
  {
    name: 'M1 恢复 MEM_STRIP_RE 缩进匹配',
    file: 'client.js',
    from: 'const MEM_STRIP_RE = /^<!--mem-log(?=',
    to: 'const MEM_STRIP_RE = /^[ \\t]*<!--mem-log(?=',
  },
  {
    name: 'M2 恢复 MEM_STRIP_RE 旧 kind',
    file: 'client.js',
    from: 'const MEM_STRIP_RE = /^<!--mem-log(?=',
    to: 'const MEM_STRIP_RE = /^<!--mem-(?:log|fact|note|fix)(?=',
  },
  {
    name: 'M3 恢复 PARTIAL 吞后文（旧正则）',
    file: 'client.js',
    from: PARTIAL_LINE,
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
    from: HINT_LINE,
    to: HINT_LINE.replace('<!--[ \\t]', '<!-- '),
  },
  {
    name: 'M6 COMPLETE_MARKER_HINT 不认 Tab',
    file: 'client.js',
    from: COMPLETE_LINE,
    to: COMPLETE_LINE.replace('<!--[ \\t]', '<!-- '),
  },
  {
    name: 'M7 MEM_STRIP_RE 退回行尾约束（吞/漏同行后文）',
    file: 'client.js',
    from: STRIP_LINE,
    to: `const MEM_STRIP_RE = /^<!--mem-log(?=${SUFFIX_NEW})${CLIENT_PARAMS_BODY}[ \\t]*$/gm`,
  },
  {
    // R15 三项变异自证：恢复 \\b / 去掉循环 / 恢复 5000 上限 → 新增断言必须红
    name: 'M8 R15 恢复 \\b 后缀（畸形后缀被擦）',
    file: 'client.js',
    all: true,
    expectRedPrefixes: ['C13-'],
    from: '<!--mem-log(?=' + SUFFIX_NEW + ')',
    to: '<!--mem-log\\b',
  },
  {
    name: 'M9 R15 去掉 PARTIAL 循环（只擦首条未闭合）',
    file: 'client.js',
    expectRedPrefixes: ['C14-'],
    from: 'for (;;) {\n            MEM_PARTIAL_RE.lastIndex = 0\n            const partial = MEM_PARTIAL_RE.exec(after)\n            if (!partial) break',
    to: 'if (true) {\n            MEM_PARTIAL_RE.lastIndex = 0\n            const partial = MEM_PARTIAL_RE.exec(after)\n            if (!partial) break',
  },
  {
    name: 'M10 R15 恢复 5000 字上限（超长标记体漏擦）',
    file: 'client.js',
    expectRedPrefixes: ['C15-'],
    from: '(?:(?!^<!--mem-log)[\\s\\S])*?-->/gm',
    to: '(?:(?!^<!--mem-log)[\\s\\S]){0,5000}?-->/gm',
  },
  {
    // 去掉「部分参数名（文末未带 =）」后缀分支，退回 R15 原后缀 → 流式参数名中间态全部露出。
    name: 'M11 R15修复前后缀（去掉部分参数名分支）',
    file: 'client.js',
    all: true,
    expectRedPrefixes: ['C16-', 'C20-'],
    from: SUFFIX_NEW,
    to: SUFFIX_R15,
  },
  {
    // 客户端退回只擦到第一个 `-->`：双 `-->` 只擦开标签，且单 `-->` 紧凑行被静默擦掉。
    name: 'M12 恢复客户端只擦开标签到第一个箭头',
    file: 'client.js',
    expectRedPrefixes: ['C12-', 'C04b-'],
    from: STRIP_LINE,
    to: `const MEM_STRIP_RE = /^<!--mem-log(?=${SUFFIX_NEW})(?:(?!^<!--mem-log)[\\s\\S])*?-->/gm`,
  },
  {
    // 客户端四个正则去掉 `\\r?` → 无参数 CRLF 开标签等无法识别。
    name: 'M13 client 去掉 CRLF 换行支持',
    file: 'client.js',
    all: true,
    expectRedPrefixes: ['C18-'],
    from: '\\r?\\n',
    to: '\\n',
  },
  {
    // 服务端开标签换行退回只认 `\\n` → CRLF 无参数标记不入库，CRLF keywords 混入 `\\r`。
    name: 'M14 server 去掉 CRLF 换行支持',
    file: 'index.js',
    from: '[ \\t]*(?:\\r?\\n|-->)',
    to: '[ \\t]*(?:\\n|-->)',
    expectRedPrefixes: ['C17-', 'C18-'],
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
    const targetSrc = mut.file === 'client.js' ? c : i
    const anchorCount = targetSrc.split(mut.from).length - 1
    // 非 all 变异必须锚点唯一，防止子串误改别处造成假 KILLED；all 变异必须真的命中多处。
    if (mut.all ? anchorCount < 2 : anchorCount !== 1) {
      throw new Error(`${mut.name}: 变异锚点匹配数异常 = ${anchorCount}（all=${!!mut.all}）`)
    }
    if (mut.file === 'client.js') {
      c = mut.all ? c.replaceAll(mut.from, mut.to) : c.replace(mut.from, mut.to)
    } else {
      i = mut.all ? i.replaceAll(mut.from, mut.to) : i.replace(mut.from, mut.to)
    }
    fs.writeFileSync(mutClient, c, 'utf8')
    fs.writeFileSync(mutIndex, i, 'utf8')
    const res = coreAssertions(fs.readFileSync(mutClient, 'utf8'), fs.readFileSync(mutIndex, 'utf8'))
    const red = res.failures.length
    console.log(`${red >= 1 ? '✅' : '❌'} ${mut.name}: 红 ${red} 条 / ${res.checks} 条断言` +
      (red > 0 ? `（例：${res.failures[0].split(':')[0]}）` : ' ← 变异存活'))
    check(`${mut.name} 至少红 1 条`, red >= 1)
    const prefixes = mut.expectRedPrefixes ?? (mut.expectRedPrefix ? [mut.expectRedPrefix] : [])
    for (const prefix of prefixes) {
      const hitNew = res.failures.some((f) => f.startsWith(prefix))
      check(`${mut.name} 目标断言（${prefix}）变红`, hitNew)
    }
  }
  const leftovers = fs.readdirSync(tmp).filter((f) => f.endsWith('.mutbak'))
  check('临时目录无 .mutbak 残留', leftovers.length === 0)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
check('临时目录已清理', !fs.existsSync(tmp))

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
