/**
 * 纯逻辑单测：验证剥离正则的行为。
 *
 * 重点验证：
 *   1. 完整标记能被删掉（多行、含引号、含斜杠）
 *   2. 讲解格式时写的行内代码片段**不被误删**（实测踩过的 bug）
 *   3. 未闭合的标记（流式中途）能被整段擦掉
 *   4. 普通正文不受影响
 */

// ⚠️ 2026-11-28 修（待办 S）：只改了 `MEM_STRIP_RE` —— `[^`]*?` → `[\s\S]*?`
//   （能跨行，但仍禁止反引号）。
// ⚠️ `MEM_PARTIAL_RE` **刻意保持原样**：待办原提的「尾巴改 `[^\n]*$`」实测是错的 ——
//   未闭合标记后面那些行本来就在标记正文里，改了会把它们露到界面上。
//   现有用例「未闭合标记整段擦除」当场变红。修好上游那条，这条不需要动。
// ⚠️ 2026-12-27 A14/C16 唯一标记规范（D02=A、D03=A，与 client.js 同源一致性断言）：
//   · 行首严格 `^<!--mem-log` + 后缀「参数或换行/`-->`」判据（R15，不认 mem-log-topic= 类畸形后缀）；
//   · STRIP 与 server `MEM_MARKER_RE` 完整标记区间一致（含开标签自带 `-->` 后正文再收盘 `-->` 的整段），
//     单 `-->` 紧凑单行服务端不解析 → 客户端也不擦；多行完整标记不吞收尾 `-->` 后同行正文；
//   · PARTIAL /gm + tempered：流式未闭合整段擦（含文末未带 `=` 的部分参数名中间态、CRLF），遇下一条行首标记即停，
//     且前置断言保证已闭合标记不被它碰（避免吞后文）。
//   · 剥除顺序改为 PARTIAL → STRIP → COMMENT_LIKE（见 client.js 注释）。
const MEM_STRIP_RE = /^<!--mem-log(?=[ \t]*(?:\r?\n|-->|$)|[ \t]+(?:topic|summary|keywords)=|[ \t]+(?:t(?:o(?:p(?:i(?:c)?)?)?)?|s(?:u(?:m(?:m(?:a(?:r(?:y)?)?)?)?)?)?|k(?:e(?:y(?:w(?:o(?:r(?:d(?:s)?)?)?)?)?)?)?)(?![\s\S]))(?:[ \t]+topic=[^\n]*?)?(?:[ \t]+summary=[^\n]*?)?(?:[ \t]+keywords=[^\n]*?)?[ \t]*(?:\r?\n|-->)(?:(?!^<!--mem-log)[\s\S])*?-->/gm
const MEM_PARTIAL_RE = /^<!--mem-log(?=[ \t]*(?:\r?\n|-->|$)|[ \t]+(?:topic|summary|keywords)=|[ \t]+(?:t(?:o(?:p(?:i(?:c)?)?)?)?|s(?:u(?:m(?:m(?:a(?:r(?:y)?)?)?)?)?)?|k(?:e(?:y(?:w(?:o(?:r(?:d(?:s)?)?)?)?)?)?)?)(?![\s\S]))(?!(?:(?!^<!--mem-log)[\s\S])*?-->)(?:(?!^<!--mem-log)[\s\S])*/gm

/**
 * 「假装是标记的命令式注释」—— 2026-11-21 用户实报后新增。
 *
 * 现场：另一个工作区把写记忆写成 `<!-- 记忆写入命令：…log.ps1 "正文" -->`，
 * 既没进库（解析正则不认）也没被擦掉（擦除正则只认 `mem-*`），原样露在界面上。
 */
const MEM_COMMENT_LIKE_RE = /^[ \t]*<!--[ \t]+[^`\n]{2,}?-->[ \t]*$/gm

/** 与 client.js stripMemMarkers 同序的等价 harness */
function strip(src, opts = {}) {
  let after = src
  // ★ 2026-12-27 A14/C16：未闭合尾巴先于完整标记处理（保留后续完整标记的尾段）
  // ★ 2026-11-28：补 `skipPartial` —— 原来本脚本**根本没有这个分支**，
  //   于是 client.js 里两条路径（延迟全量擦 / 切会话快擦）只有一条被测，
  //   另一条走 `skipPartial:true` 的缺陷永远看不见。与 client.js 保持同序同构。
  if (opts.skipPartial !== true) {
    for (;;) {
      MEM_PARTIAL_RE.lastIndex = 0
      const partial = MEM_PARTIAL_RE.exec(after)
      if (!partial) break
      after = after.slice(0, partial.index) + after.slice(partial.index + partial[0].length)
    }
  }
  after = after.replace(MEM_STRIP_RE, '')
  // ★ 2026-11-21：命令式注释在完整标记之后处理
  after = after.replace(MEM_COMMENT_LIKE_RE, '')
  return after
}

let pass = 0
let fail = 0
function check(name, actual, expected) {
  const ok = actual === expected
  if (ok) pass++
  else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}`)
  if (!ok) {
    console.log(`   期望: ${JSON.stringify(expected)}`)
    console.log(`   实际: ${JSON.stringify(actual)}`)
  }
}

console.log('=== 1. 完整标记剥离 ===\n')

check(
  '单行流水被完全删除',
  strip('正文\n<!--mem-log topic=开发日志\n- 一行\n-->\n结尾'),
  '正文\n\n结尾',
)

check(
  '多行含引号斜杠加粗',
  strip('A\n<!--mem-log topic=注入/预算\n- 含"引号"和**加粗**\n- 第二行\n-->\nB'),
  'A\n\nB',
)

check(
  '一条回复里有两个标记',
  strip('X\n<!--mem-log topic=a\n- 1\n-->\nY\n<!--mem-log topic=b\n- 2\n-->\nZ'),
  'X\n\nY\n\nZ',
)

check(
  '只认 mem-log，旧 kind fact/note/fix 不擦（D02=A）；R15 后畸形后缀 <!--mem-log a 也不擦不入库',
  strip('<!--mem-log a\n1\n-->\n<!--mem-fact b\n2\n-->\n<!--mem-note c\n3\n-->\n<!--mem-fix d\n4\n-->'),
  '<!--mem-log a\n1\n-->\n<!--mem-fact b\n2\n-->\n<!--mem-note c\n3\n-->\n<!--mem-fix d\n4\n-->',
)

check(
  '闭合标记后同行正文保留，只剥标记（A14）',
  strip('<!--mem-log topic=开发日志 summary=摘要\n正文\n--> 后文'),
  ' 后文',
)
check(
  '单行紧凑只有一个 -->（服务端不解析）→ 客户端也不擦（R15 复查修复）',
  strip('<!--mem-log topic=开发日志 summary=摘要 --> 后文'),
  '<!--mem-log topic=开发日志 summary=摘要 --> 后文',
)
check(
  '开标签自带 --> + 正文 + 收盘 --> → 与服务端同口径整段擦除（R15 复查修复）',
  strip('前\n<!--mem-log topic=测试 -->\n这是一条正文\n-->\n后'),
  '前\n\n后',
)
check(
  'CRLF 标准标记 → 整段擦除（R15 复查修复）',
  strip('前\r\n<!--mem-log topic=开发日志 summary=CRLF\r\n正文\r\n-->\r\n后'),
  '前\r\n\r\n后',
)
check(
  '流式部分参数名 <!--mem-log topic（未带 =）→ 延迟路径擦除、快擦不碰',
  strip('结论\n<!--mem-log topic'),
  '结论\n',
)
check(
  '流式部分参数名快擦路径（skipPartial:true）不碰',
  strip('结论\n<!--mem-log topic', { skipPartial: true }),
  '结论\n<!--mem-log topic',
)

console.log('\n=== 1.1 ★ 标记正文含反引号（2026-11-28 补，原 FOR-A2 零覆盖）===\n')

// 🔴 事故形态（待办 S / A2）：
//
// 合法标记的**正文里**只要出现一个反引号（而 AGENTS.md 恰恰要求给符号加反引号），
// `MEM_STRIP_RE` 的 `[^`]*?` 就一次都命中不了 → 没人擦 → 该节点随后被
// `MEM_PARTIAL_RE` 的尾巴 `[\s\S]*$` 从标记行首**一直吞到文本节点末尾** ——
// 用户看得见的后半段正文一起没了。
//
// ⚠️ 这个用例在修之前**必须是红的**。它红了才说明防线真的对着缺陷。
//    （本项目反复出现的形态：测试全绿，但绿的 38 条里没有一条碰这个输入。）
check(
  '标记正文含反引号 → 标记仍被擦净',
  strip('结论\n<!--mem-log topic=技术讨论 summary=讲符号\n正文提到 `ensureLayout()` 这个函数\n-->\n结论结尾'),
  '结论\n\n结论结尾',
)

check(
  '★ 标记正文含反引号 → 其后正文必须完整保留（这才是被吞掉的东西）',
  strip('结论\n<!--mem-log topic=a\n正文带 `符号` 的标记\n-->\n用户想保留的后半段文字'),
  '结论\n\n用户想保留的后半段文字',
)

check(
  '标记正文含反引号且紧贴文末 → 不得吞掉前面正文',
  strip('这段必须留下\n<!--mem-log topic=a\n正文带 `符号`'),
  '这段必须留下\n',
)

// ★ 反向守卫：放宽 `[^`]` 绝不能把「行内代码里讲解格式」那句一起擦了。
//   那条的安全边界是「独占行首」，不是「不含反引号」。
check(
  '放宽后仍不误伤：行内代码讲解标记格式',
  strip('写法是 `<!--mem-log` 加内容 `-->` 这样'),
  '写法是 `<!--mem-log` 加内容 `-->` 这样',
)

// ★★ 两条路径必须**都**测（待办 S 第二层：症状不同）
//
//   · 延迟全量擦（`skipPartial` 缺省 false）：先擦完整 → 再擦未闭合尾巴
//   · 切会话快擦（`skipPartial: true`）：**只擦完整标记**，不碰未闭合
//
// 同一缺陷在两条路径上症状不同，所以必须分别断言：
//   完整标记 + 正文含反引号 + 其后还有正文
//   → 两条路径都必须擦净标记，且**都必须保留其后正文**。
// 原来本脚本没有 `skipPartial` 分支，这条路径**一次都没跑过**。
check(
  '切会话快擦路径（skipPartial:true）也擦净含反引号的完整标记',
  strip('结论\n<!--mem-log topic=a\n正文带 `符号`\n-->\n后半段', { skipPartial: true }),
  '结论\n\n后半段',
)

check(
  '切会话快擦路径不得吞掉其后正文',
  strip('结论\n<!--mem-log topic=a\n正文带 `符号` 的标记\n-->\n用户想保留的后半段文字', { skipPartial: true }),
  '结论\n\n用户想保留的后半段文字',
)

// ★ 反向守卫：快擦路径**本来就不该**碰未闭合标记（第五代抖动事故的边界，别改）。
//   判据见维护手册 §1 关于 `skipPartial` 默认值的那段。
check(
  '快擦路径（skipPartial:true）不碰未闭合标记',
  strip('正文\n<!--mem-log topic=x\n还在写', { skipPartial: true }),
  '正文\n<!--mem-log topic=x\n还在写',
)

console.log('\n=== 2. 不该被删的（实测踩过的 bug）===\n')

// 🔴 这就是我回复里讲格式时会写的句子。
// 旧正则 /<!--mem-(?:log|fact|note|fix)[\s\S]*?-->/g 会把它整段吃掉。
check(
  '行内代码里讲解标记格式 → 一字不动',
  strip('写法是 `<!--mem-log` 加内容 `-->` 这样'),
  '写法是 `<!--mem-log` 加内容 `-->` 这样',
)

check(
  '不完整的 <!--mem 不匹配',
  strip('这里不要写 <!--mem 这种'),
  '这里不要写 <!--mem 这种',
)

check(
  // ★ 2026-11-21 用户定案（方案 A）：**正文里的普通 HTML 注释也擦掉。**
  //
  // 原断言（2026-11-13 写的）是「非 mem 的 HTML 注释不动」，
  // 而 proj-other 那种「命令式注释」要擦 —— 两者形态完全一样
  // （`<!--` + 空格 + 中文 + `-->`，独占一行），**光看形态区分不开**。
  //
  // 用户选择「宁可一起擦」。判据：这个项目里**只有模型会写 `<!-- -->`**，
  // 而它写这个只可能是两种意图 ——
  //   ① 想触发标记（写法错了，擦掉正好）
  //   ② 想写给人看的注释（HTML 注释渲染后本来就不显示，等于白写）
  // **两种情况擦掉都不亏。**
  // 代价也写清：从此「看不见的注释」这个概念在本插件里不存在。
  '普通 HTML 注释也擦掉（2026-11-21 用户定案 A）',
  strip('<!-- 普通注释 -->'),
  '',
)

check(
  '正文中间提到标记但不在行首 → 不动',
  strip('前面有内容 <!--mem-log topic=x --> 后面'),
  '前面有内容 <!--mem-log topic=x --> 后面',
)

console.log('\n=== 3. 流式未闭合标记（应整段擦掉）===\n')

check(
  '未闭合标记整段擦除',
  strip('结论写完了\n<!--mem-log topic=技术讨论\n- 第一点'),
  '结论写完了\n',
)

// 只敲到 `<!--mem` 时还没出现 kind，无法判断这是标记还是正文，
// 所以故意不擦（宁可闪一下，也不要误伤正文）。
check(
  '只敲到 <!--mem（还没 kind）→ 不擦',
  strip('正文\n<!--mem'),
  '正文\n<!--mem',
)

check(
  '敲出 <!--mem-log（行首标记开头，未闭合）→ 整段擦',
  strip('正文\n<!--mem-log'),
  '正文\n',
)

check(
  '前缀不完整的 <!--me 不算（不擦）',
  strip('正文\n<!--me'),
  '正文\n<!--me',
)

console.log('\n=== 4. 边界 ===\n')

check(
  '空字符串安全',
  strip(''),
  '',
)

check(
  '只有正常正文 → 完全不变',
  strip('这是一段普通的回复，没有任何标记。'),
  '这是一段普通的回复，没有任何标记。',
)

check(
  '标记在回复最开头',
  strip('<!--mem-log topic=x\n- a\n-->\n正文开始'),
  '\n正文开始',
)

console.log('\n=== 5. 源码纪律：不许删 React 管的节点（2026-11-14 闪烁事故）===\n')
{
  const fs = await import('node:fs')
  const src = fs.readFileSync('dsh-fatfishdream-memory/client.js', 'utf8')
  // 事故：擦完变空的元素用 el.remove() 删掉，React 发现节点没了会重插，
  // 擦除器下一帧再删 → 每轮回复结尾一直闪烁才停。
  // 正确做法：只改文本 + 打 data 标记 + CSS 隐藏。
  const codeOnly = src
    .split('\n')
    .filter((l) => {
      const t = l.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
  const hasElRemove = /\.remove\(\)/.test(codeOnly)
  if (!hasElRemove) pass++
  else fail++
  console.log(`${hasElRemove ? '❌' : '✅'} 擦除器不调用 .remove() 删节点` +
    (hasElRemove ? '  ← React 会重插，导致闪烁' : ''))

  const usesBlankAttr = /data-dsh-mem-blank/.test(codeOnly)
  if (usesBlankAttr) pass++
  else fail++
  console.log(`${usesBlankAttr ? '✅' : '❌'} 用 data 标记 + CSS 收掉空段落`)
}

console.log('\n=== 6. 收窄「打标记」的范围（2026-11-15 滚动条事故）===\n')
{
  // 事故：用户报「每次改动功能，全局 skills 的滚动条都失效」。
  //
  // 根因：打标记的判据只有 `el !== document.body`，而配套 CSS 是
  //   `[data-dsh-mem-blank] { display: none !important }` —— 全局、无法覆盖。
  // 于是滚动容器里的某个子元素被擦空 → 打标记 → display:none
  //   → 父容器 scrollHeight 塌成 0 → 滚动条消失。
  //
  // 这三条断言锁住修复：**不能再退回「除 body 外全都可以隐藏」**。
  const fs = await import('node:fs')
  const src = fs.readFileSync('dsh-fatfishdream-memory/client.js', 'utf8')
  const codeOnly = src
    .split('\n')
    .filter((l) => {
      const t = l.trim()
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')

  // ① 必须存在「安全折叠判断」这个函数，且在打标记前被调用
  const hasGuardFn = /function isSafeToCollapse\s*\(/.test(codeOnly)
  if (hasGuardFn) pass++
  else fail++
  console.log(`${hasGuardFn ? '✅' : '❌'} 存在 isSafeToCollapse 守卫` +
    (hasGuardFn ? '' : '  ← 没有它就会退化成「除 body 外全能隐藏」'))

  // ⚠️ 这条断言必须精确到「调用发生在 if 条件里」。
  //
  // 2026-11-15 变异测试抓到：第一版写的是
  //     /isSafeToCollapse\s*\(\s*el\s*\)/
  // 而函数定义本身是 `function isSafeToCollapse(el) {` —— **也匹配**。
  // 于是把 if 条件里的调用删掉（改成 `true`），断言仍然通过，变异存活。
  //
  // 正确判据：`setAttribute('data-dsh-mem-blank'` 之前**紧邻**的条件块里
  // 必须出现 isSafeToCollapse。用「打标记语句前 400 字符内」做窗口。
  const markIdx = codeOnly.indexOf("setAttribute('data-dsh-mem-blank'")
  const guardBeforeMark = markIdx > 0 &&
    codeOnly.slice(Math.max(0, markIdx - 400), markIdx).includes('isSafeToCollapse(el)')
  if (guardBeforeMark) pass++
  else fail++
  console.log(`${guardBeforeMark ? '✅' : '❌'} 守卫真的挡在打标记之前（不只是定义存在）` +
    (guardBeforeMark ? '' : '  ← 只查「函数存在」会被「删掉调用点」骗过'))

  // ② 守卫必须检查滚动祖先 —— 这是本次事故的直接防线
  const checksScrollAncestor =
    /overflowY\s*===\s*'auto'/.test(codeOnly) && /overflowY\s*===\s*'scroll'/.test(codeOnly)
  if (checksScrollAncestor) pass++
  else fail++
  console.log(`${checksScrollAncestor ? '✅' : '❌'} 守卫排除「祖先里有滚动容器」的元素` +
    (checksScrollAncestor ? '' : '  ← 这正是滚动条消失的直接原因'))

  // ③ 必须有 tag 白名单（黑名单永远列不全，白名单漏掉只是「少隐藏一个」）
  const hasTagWhitelist = /SAFE_TAGS/.test(codeOnly)
  if (hasTagWhitelist) pass++
  else fail++
  console.log(`${hasTagWhitelist ? '✅' : '❌'} 只对白名单内的行内元素打标记`)

  // ④ style 注入必须去重（禁用→启用会重置模块变量，但标签还在 head 里）
  const dedupesStyle =
    /style\[data-dsh-memory="blank-collapse"\]/.test(codeOnly) ||
    /querySelector\(['"]style\[data-dsh-memory/.test(codeOnly)
  if (dedupesStyle) pass++
  else fail++
  console.log(`${dedupesStyle ? '✅' : '❌'} 注入样式前先查重（避免重载后堆积）`)
}

console.log('\n=== 5. 「命令式注释」擦除（2026-11-21 用户实报）===\n')

// 现场原文（proj-other 工作区里实际露出来的那一行）
const FIELD_CASE =
  '<!-- 记忆写入命令：& .\\.dsh-fatfishdream-memory\\log.ps1 "用户撒娇捏小屁股" "闲聊" -->'

check('现场形态：被擦掉', strip(FIELD_CASE), '')
check(
  '现场形态：前后正文保留',
  strip('前一句\n' + FIELD_CASE + '\n后一句'),
  '前一句\n\n后一句',
)

// 同类变体 —— 按**形态**判断，不绑死在 log.ps1 上
check('变体：POST 接口写法', strip('<!-- 记忆：POST /api/dsh-memory/log -->'), '')
check('变体：带制表符缩进', strip('\t<!-- 记一条流水 -->'), '')

// ★ 四条反向守卫：宁可漏，不可误伤
check(
  '不误伤：讲解格式时写的行内代码',
  strip('写法是 `<!-- 某某 -->` 这样'),
  '写法是 `<!-- 某某 -->` 这样',
)
check('不误伤：普通正文', strip('这是一段普通的话，没有注释'), '这是一段普通的话，没有注释')
check('不误伤：空壳注释', strip('<!---->'), '<!---->')
check(
  '不误伤：跨行的注释块（多行不在此规则内）',
  strip('<!--\n记忆写入\n-->'),
  '<!--\n记忆写入\n-->',
)
check(
  '不误伤：真实 mem-log 标记仍由 MEM_STRIP_RE 处理',
  strip('<!--mem-log topic=开发日志 summary=测试\n正文\n-->'),
  '',
)

// ★ 2026-12-14 C1 修（O(n²) 回溯）后的行为锚点。
//   惰性体 = `(?!^<!--mem-log)` 阻断；R15 去掉 `{0,5000}?` 上界与服务端对齐。
//   下面几条守的是「优化没有改变合法标记的匹配结果」（与旧版逐字节一致）——
//   24 形态 corpus 比对的**落库版本**，阻断方案（不限 mem- 的写法）会在这里红。
console.log('\n=== 3.1 ★ C1 锚点：新惰性体的等价边界（2026-12-14）===\n')

// 等价性最脆弱的形态：正文里嵌行首 `<!-- 讲解 -->`（带空格，非 mem-）。
// 阻断断言只挡 `^[ \t]*<!--mem-`，这条必须照旧擦到第一个「--> 行尾」
// —— 与解析器（index.js MEM_MARKER_RE 第一个 `-->` 截断）同位。
check(
  'C1 锚点：正文里嵌行首 <!-- 讲解 --> 仍擦到第一个箭头（不因 <!-- 漏擦）',
  strip('结论\n<!--mem-log topic=开发日志 summary=R1\n正文一行\n<!-- 讲解 -->\n正文二行\n-->\n结论结尾'),
  '结论\n\n正文二行\n-->\n结论结尾',
)
check(
  'C1 锚点：正文里行首 <!-- 无箭头 → 不阻断，擦到标记自己的收尾',
  strip('<!--mem-log topic=开发日志 summary=残缺\n正文A\n<!-- 没写完\n正文B\n-->'),
  '',
)
check(
  'D03=A：起点行带缩进 → 两端都不认，不擦',
  strip('前文\n\t<!--mem-log topic=闲聊\n缩进标记正文\n-->\n后文'),
  '前文\n\t<!--mem-log topic=闲聊\n缩进标记正文\n-->\n后文',
)
// R15 去掉 5000 字上限后的行为锚点：正文 2580 字符（纪律 ≤150 字的 17 倍）完整标记仍整段擦。
check(
  'C1 锚点：超长正文（2580 字符）完整标记仍整段擦、尾段保留',
  strip('<!--mem-log topic=开发日志 summary=超长\n' + '很长的正文。'.repeat(430) + '\n-->\n尾段'),
  '\n尾段',
)
check(
  'A14/C16：未闭合 x + 完整 y 连写 → x 在 y 行首停、y 独立擦、尾段保留',
  strip('<!--mem-log topic=x\n正文A\n正文B\n<!--mem-log topic=y\ny正文\n-->\n尾段\n'),
  '\n尾段\n',
)

// ★ 源码一致性：本脚本复刻了三条正则，必须与 client.js 逐字一致。
//   不加这条的话，改了 client.js 它会静默测着旧规则
//   （这正是 AGENTS.md 记的「断言在，被测的差异不在」）。
{
  const fs = await import('node:fs')
  const path = await import('node:path')
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
  const CLIENT = path.join(ROOT, 'dsh-fatfishdream-memory', 'client.js')
  const src = fs.readFileSync(CLIENT, 'utf8')

  check(
    '源码一致性：client.js 里的 MEM_STRIP_RE 与本脚本相同',
    src.includes('const MEM_STRIP_RE = ' + MEM_STRIP_RE.toString()),
    true,
  )
  check(
    '源码一致性：client.js 里的 MEM_COMMENT_LIKE_RE 与本脚本相同',
    src.includes('const MEM_COMMENT_LIKE_RE = /^[ \\t]*<!--[ \\t]+[^`\\n]{2,}?-->[ \\t]*$/gm'),
    true,
  )
  // ★ 2026-12-14 E1 补：MEM_PARTIAL_RE 第三条（照上面两条的同一模式）。
  //   此前 client.js 的 MEM_PARTIAL_RE 被改没有任何校验器报警 ——
  //   本脚本复刻它的用例（「未闭合标记整段擦除」等）会静默测着旧规则。
  //   同口径纪律：client.js 改它，这里必须同步；两边不同步这条就红。
  check(
    '源码一致性：client.js 里的 MEM_PARTIAL_RE 与本脚本相同',
    src.includes('const MEM_PARTIAL_RE = ' + MEM_PARTIAL_RE.toString()),
    true,
  )
  // 接线核对：新正则必须**真的被用上**，不能只是定义了
  check(
    '接线：MEM_COMMENT_LIKE_RE 在 stripMemMarkers 里被 replace 调用',
    /afterStrip\.replace\(MEM_COMMENT_LIKE_RE/.test(src),
    true,
  )
  check(
    '接线：PARTIAL 先于 STRIP、且先重置 lastIndex',
    /MEM_PARTIAL_RE\.lastIndex = 0[\s\S]{0,400}?MEM_PARTIAL_RE\.exec\(after\)[\s\S]{0,800}?after\.replace\(MEM_STRIP_RE/.test(src),
    true,
  )

  // ★★ 2026-11-21 血的教训：**「要不要处理」的判据也必须认注释形态。**
  //
  // 我第一版只改了 `acceptNode` 和擦除正则，**漏了 `hasMarker` / `COMPLETE_MARKER_HINT`**。
  // 用户实测（DevTools）：擦除器装了、`首屏擦除 0 处`，而
  // 正文里的 `<!-- 测试 -->` 照样露着 —— 因为 MutationObserver 收到新消息时
  // **先问 `hasCompleteMarker(n)`**，它只认 `<!--mem-` → false → 根本不进擦除。
  //
  // 判据：这**四个**地方必须同时认两种形态，少一处就是「改了一端、另一端没接上」：
  //   ① acceptNode 的候选筛  ② MEM_STRIP_RE  ③ MEM_COMMENT_LIKE_RE
  //   ④ hasMarker  ⑤ COMPLETE_MARKER_HINT（这两个决定「要不要处理」）
  {
    // hasMarker 必须认 `<!--` 后空格或 Tab（与 MEM_COMMENT_LIKE_RE 谓语一致）
    const hasMarkerSrc = (() => {
      const at = src.indexOf('const hasMarker = (node) =>')
      return at < 0 ? '' : src.slice(at, at + 900)
    })()
    const markerHintM = src.match(/const MARKER_HINT_RE = (\/.*?\/[a-z]*)/)
    check('hasMarker 用 MARKER_HINT_RE 闸门', hasMarkerSrc.includes('MARKER_HINT_RE.test'), true)
    check('hasMarker 认「命令式注释」形态（<!-- 带空格或 Tab）',
      markerHintM !== null && markerHintM[1].includes('<!--[ \\t]'),
      true)

    // COMPLETE_MARKER_HINT 必须同时认行首 mem-log 与 `<!--` + 空白
    const m = src.match(/const COMPLETE_MARKER_HINT = \/(.+?)\/([a-z]*)/)
    check('能解析 COMPLETE_MARKER_HINT 正则', m !== null, true)
    if (m) {
      const body = m[1]
      check('COMPLETE_MARKER_HINT 含行首 mem-log 分支', body.includes('^<!--mem-log'), true)
      check('COMPLETE_MARKER_HINT 含「<!-- 后空白」分支', body.includes('<!--[ \\t]'), true)

      // ★★ 2026-11-28：闸门必须与 MEM_STRIP_RE 同口径。
      //
      // 这是同日修的 S 缺陷的**另一半**，差点漏掉：
      // 擦除正则放开了反引号，但这条闸门还排除着 —— 于是
      //   `hasCompleteMarker(node)` → false → **fastStrip 根本不被调用**
      //   → 切会话（快擦主路径）时整个标记连同其后正文原样露出。
      // 症状和延迟路径不同，根因同一个：**改了筛选条件，闸门没跟上**。
      //
      // 判据：拿「正文含反引号的完整标记」实测闸门必须为真；
      //   同时「未闭合标记」必须仍为假（否则快擦会去碰还在长的标记 → 第四代抖动）。
      // ⚠️ 这里用**行为**断言，不是 `body.includes` 这种字面量比对 ——
      //   后者改成正则的等价写法就会误报。
      let hintRe = null
      try {
        hintRe = new RegExp(body, m[2])
      } catch {
        hintRe = null
      }
      const HINT_PROBE = (text) => (hintRe ? hintRe.test(text) : null)
      check(
        '闸门（COMPLETE_MARKER_HINT）认：正文含反引号的完整标记',
        HINT_PROBE('结论\n<!--mem-log topic=a\n正文带 `符号`\n-->\n后半段'),
        true,
      )
      check(
        '闸门（COMPLETE_MARKER_HINT）认：「命令式注释」',
        HINT_PROBE('<!-- 记忆写入命令：x -->'),
        true,
      )
      check(
        '闸门（COMPLETE_MARKER_HINT）认：Tab 命令式注释',
        HINT_PROBE('<!--\t记忆写入命令：x -->'),
        true,
      )
      check(
        '闸门（COMPLETE_MARKER_HINT）不认：缩进标记与旧 kind',
        !HINT_PROBE('  <!--mem-log topic=a\n正文\n-->') && !HINT_PROBE('<!--mem-note topic=a\n正文\n-->'),
        true,
      )
      check(
        '闸门（COMPLETE_MARKER_HINT）不认：未闭合标记（否则快擦会碰还在长的标记）',
        HINT_PROBE('正文\n<!--mem-log topic=a\n还在写'),
        false,
      )
    }
  }
}

console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
