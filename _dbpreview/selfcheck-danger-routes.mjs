/**
 * 危险路由「有意调用」闸门的回归（2026-12-04）。
 *
 * ## 它守的是什么
 *
 * `index.js` 里新加了一道校验：一组**不可逆**的路由（物理删库 / 搬根目录 /
 * 搬项目目录 / 重命名 scope / 删单条 / vacuum）除了来源检查，还要求请求头
 * `x-dsh-memory-intent: 1`。
 *
 * 有效性不来自我们的自觉，而来自**浏览器行为**：跨站 `fetch` 带自定义头会触发
 * CORS 预检，而本插件**不返回任何 `Access-Control-Allow-*`** → 预检失败 →
 * 恶意网页那条请求根本发不出去。同源 GUI 不经预检，照常工作。
 *
 * ## 两类判据，都必须有
 *
 *   A. **该挡的挡住** —— 危险路由缺头必须 403
 *   B. **不该挡的不能挡** —— `/log` / `/search` 加头像往常一样通
 *
 * ⚠️ B 类比 A 类更要紧。`/log` 是模型经 pwsh 写流水的主链路，硬约束 15 把
 * 「影响写入」定为**数据丢失**级别：一旦有人「顺手把校验扩到全部路由」，
 * 后果不是报错，而是**某条该进库的记忆静默没进库**（写流水失败后模型往往
 * 只是重试一次，没人会去看为什么）。
 *
 * ## 为什么从源码文本里抽纯函数，而不是起 HTTP 服务
 *
 * 1. 判断逻辑是纯的（只读 `req.headers` + `path`），抽出来喂表就够 ——
 *    不起服务就不会占端口、不会 flaky（本项目记过「端口每次启动都变」的坑）。
 * 2. 本项目的既有做法，见 `selfcheck-route-guard.mjs`；两边抽函数的手法保持一致，
 *    免得同一件事维护两套抽取逻辑、改了一边另一边静默失效。
 *
 * ## 反向验证（第 5 段，本项目硬性要求）
 *
 * 每次变异**先自证「目标真的变了」**再断言结果（`docs/审查判据.md` §1 ②-b：
 * 变异没生效时，测试全绿的含义是「没测」，而人会读成「没问题」）。
 *
 * 本段的关键手法：**同一个谓词函数**，第 2/3/4 段喂真源码、第 5 段喂变异源码，
 * 期望结果相反。谓词只有一个，所以不存在「两套逻辑互相掩护」。
 *
 * ## 批 2 扩展（2026-12-14，B2：/entry/upgrade-global 入列）
 *
 * upgrade-global 两条准入标准全中（不可逆：全局无降级；改归属：影响所有项目注入）
 * 却一直不在清单里 —— 任何同源页面都能直接调它把项目规则升成全局。本次扩展：
 *   · 第 1/2 段：upgrade-global 的入列断言 + 闸门对它真的开火（缺头拒 / 带头放）；
 *   · 第 4 段：调用点走 post()（意图头的统一入口）+ 两端路径一致 + GUI 二次确认；
 *   · 第 5 段：5.7/5.8/5.9 三个变异的谓词级反证；
 *   · 第 6 段：磁盘级注入（照 selfcheck-backfill-hidden-bugs.mjs ⑨ 段的批 1 先例）——
 *     仓库两文件拷到系统临时目录、变异副本后用本脚本自己对副本树重跑，
 *     基线必须 exit=0、注入后必须 exit=1；仓库文件从头到尾不为验证而改。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { runCaptured } from './lib-spawn-capture.mjs'

let pass = 0
let fail = 0
const bad = []
function check(label, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${label}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${label}${detail ? '  ← ' + detail : ''}`)
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 子进程模式（第 6 段）：父进程把「变异后的仓库副本树」放进系统临时目录，
// 用本环境变量把仓库根指过去，让第 1-5 段的全部断言打在副本上。
// 子进程不跑第 6 段（防无限递归）；不设该变量 = 正常模式，读真实仓库。
const OVERRIDE_ROOT = process.env.DSH_DANGER_ROUTES_TEST_ROOT || ''
const CHILD_MODE = OVERRIDE_ROOT !== ''
const REPO = CHILD_MODE ? path.resolve(OVERRIDE_ROOT) : path.resolve(HERE, '..')
const INDEX_PATH = path.join(REPO, 'dsh-fatfishdream-memory/index.js')
const CLIENT_PATH = path.join(REPO, 'dsh-fatfishdream-memory/client.js')
// B2 第 ④ 件（2026-12-14）：两份 README 的危险路由行都要同步（根 + 包内）。
const ROOT_README_PATH = path.join(REPO, 'README.md')
const PKG_README_PATH = path.join(REPO, 'dsh-fatfishdream-memory/README.md')
const INDEX = fs.readFileSync(INDEX_PATH, 'utf8')
const CLIENT = fs.readFileSync(CLIENT_PATH, 'utf8')
const ROOT_README = fs.readFileSync(ROOT_README_PATH, 'utf8')
const PKG_README = fs.readFileSync(PKG_README_PATH, 'utf8')

/** 转义成正则字面量（断言里要拿路由路径去源码里找注册点） */
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ============================================================
// 抽取工具
// ============================================================

/**
 * 从源码里抽出一个函数的完整文本（大括号配对）。
 * 与 `selfcheck-route-guard.mjs` 的 extractFn 同形。
 */
function extractFn(src, pattern) {
  const m = src.match(pattern)
  if (!m) return null
  const start = m.index + m[0].length - 1
  let depth = 0
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(m.index, i + 1)
    }
  }
  return null
}

/**
 * 去掉行注释（两个斜杠）与块注释（斜杠星号开、星号斜杠收）。
 *
 * ## 为什么必须去注释（`docs/审查判据.md` §1 ①，实测过）
 *
 * 源码级断言是**找字符串**。如果某段代码被注释掉了、而注释里恰好还写着函数名，
 * 断言会照样绿 —— 测到的是注释，不是代码。本项目栽过一次：「把真正的代码行
 * 改成 `if (false) fastStrip(n)` → 断言照样绿」。
 *
 * 所以：**凡是对源码文本下断言，先剥注释再断言。**
 *
 * ⚠️ 已知边界：不认识正则字面量里的 `//`（`/\/\/+/` 这种会被误当注释起点）。
 *    当前被测的两段函数体（`checkDangerIntent` / `withSourceCheck`）里没有正则字面量；
 *    将来若往里塞了正则，这里要换成真正的解析器 —— 别默默假设它还能用。
 */
function stripComments(src) {
  let out = ''
  let i = 0
  let state = 'code' // code | line | block | sq | dq | tpl
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; i += 2; continue }
      if (c === '/' && n === '*') { state = 'block'; i += 2; continue }
      if (c === "'") { state = 'sq'; out += c; i++; continue }
      if (c === '"') { state = 'dq'; out += c; i++; continue }
      if (c === '`') { state = 'tpl'; out += c; i++; continue }
      out += c
      i++
      continue
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c }
      i++
      continue
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; i += 2; continue }
      if (c === '\n') out += c // 保留换行，行号/可读性不变形
      i++
      continue
    }
    // 字符串内部：只管转义与闭合，注释符号一律当普通字符
    if (c === '\\') { out += c + (n ?? ''); i += 2; continue }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) {
      state = 'code'
      out += c
      i++
      continue
    }
    out += c
    i++
  }
  return out
}

// ============================================================
// 五个「被测谓词」：断言与第 5/6 段的反向验证共用**同一个函数**
//
// ⚠️ 这是本脚本最重要的结构约束。若反向验证里重新写一份等价逻辑，
// 它证明的只是「我新写的那份会红」，而不是「第 2/3/4 段那条断言会红」。
// 本项目记过这一点：断言的对象必须和你要守的对象是同一个。
// （`docs/审查判据.md` §1 ①）
// ============================================================

/**
 * 受保护路由有没有被误列进 DANGER_ROUTES。
 *
 * `/log` 是模型写流水的主链路，`/search` 是查询链路 —— 两条都不能加闸。
 * 混进清单的后果：`/log` → 数据丢失（硬约束 15）；`/search` → 查记忆全 403。
 *
 * @param {Set<string>} routes
 * @returns {boolean} true = 清单有问题
 */
function violatesProtectedRoute(routes) {
  return routes.has('/api/dsh-memory/log') || routes.has('/api/dsh-memory/search')
}

/**
 * 危险校验是否发生在 `original(req, res)` **之前**。
 *
 * 顺序错了等于没做：handler 已经把东西删了，再补一个 403 也救不回来。
 * 先用 stripComments 剥注释，避免注释里的 `checkDangerIntent(` 抢走锚点
 * （「注释里的代码不算代码」，本项目实测栽过）。
 *
 * @param {string} fnText withSourceCheck 的函数文本
 * @returns {boolean} true = 顺序正确；false = 在后、缺失、或根本抽不出
 */
function dangerBeforeOriginal(fnText) {
  const text = stripComments(fnText)
  const iDanger = text.indexOf('checkDangerIntent(')
  const iOriginal = text.indexOf('original(req, res)')
  if (iDanger < 0 || iOriginal < 0) return false
  return iDanger < iOriginal
}

/**
 * client.js 的 `post()` 里 `x-dsh-memory-intent` 头带的值；没带则 null。
 *
 * 「一个跨前后端的约定，只改一端等于没改」：后端要头、前端不发 →
 * GUI 里每个删改按钮都 403，报错还写着「该操作不可逆」，
 * 看着像权限问题，实际是漏了一个头。
 *
 * @param {string} src client.js 源码
 * @returns {string|null}
 */
function intentHeaderInPost(src) {
  const fn = extractFn(src, /async function post\s*\([^)]*\)\s*\{/)
  if (fn === null) return null
  const m =
    fn.match(/'x-dsh-memory-intent'\s*:\s*'([^']*)'/) ||
    fn.match(/"x-dsh-memory-intent"\s*:\s*"([^"]*)"/)
  return m ? m[1] : null
}

/**
 * client.js 的 upgrade 调用是否走 post()（意图头 2026-12-04 起统一在 post() 里带）。
 *
 * 「B2 不需要在调用点重复加头」的依据就是这条链：调用点走 post()（本谓词）
 * + post() 带正确的头（intentHeaderInPost）。两条缺一 = upgrade 的意图头断了：
 * 后端 403，GUI 自己被闸门拦住。所以绕开 post() 直接 fetch 必须能被抓到。
 *
 * @param {string} src client.js 源码
 * @returns {boolean}
 */
function upgradeCallUsesPost(src) {
  const fn = extractFn(src, /const upgrade = async \(\) => \{/)
  if (fn === null) return false
  return /post\(\s*API_UPGRADE\b/.test(fn) && !/\bfetch\(/.test(fn)
}

/**
 * 升级为全局的按钮是否带「按钮自身二次态」确认（照 confirmingDelete 模式），
 * 且确认文案说清两条伤害：影响所有项目注入 + 不可逆。
 *
 * 只对 EntryRow 的函数体做判断（先抽函数再剥注释 —— 不对整文件剥，避开
 * stripComments「不认正则字面量里的 //」的已知边界）。四个条件刻意都绑在
 * 真实代码结构上：删状态、把 onClick 改回一键直发、删确认文案、文案里删掉
 * 伤害说明 —— 任何一条被人改回去，这里都变 false。
 *
 * @param {string} src client.js 源码
 * @returns {boolean}
 */
function upgradeConfirmArmed(src) {
  // ⚠️ 锚点必须以**函数体的开括号**结尾：extractFn 从匹配末尾的 `{` 开始配对。
  //    第一版写成 /function EntryRow\(/ —— 它后面第一个 `{` 是**参数解构**，
  //    抽出来的是 `function EntryRow({ ... })` 空壳，谓词恒 false，
  //    第 4 段在真代码上就红了（基线自证抓到），变异 5.9 也跟着假绿。
  const fn = extractFn(src, /function EntryRow\(\{[^}]*\}\) \{/)
  if (fn === null) return false
  const text = stripComments(fn)
  const hasState = /const \[confirmingUpgrade, setConfirmingUpgrade\] = React\.useState\(false\)/.test(text)
  const hasArm = /if \(!confirmingUpgrade\) \{[\s\S]{0,200}?setConfirmingUpgrade\(true\)/.test(text)
  const fires = /void upgrade\(\)/.test(text)
  const m = text.match(/confirmingUpgrade\s*\?\s*'([^']*)'\s*:\s*'升级为全局规则'/)
  return (
    hasState &&
    hasArm &&
    fires &&
    m !== null &&
    m[1].includes('影响所有项目') &&
    m[1].includes('不可逆')
  )
}

/**
 * README 的危险路由行是否已把 upgrade-global 补进清单（B2 第 ④ 件，2026-12-14）。
 *
 * 工单教训：上一轮只改了根 README 的表格行，包内 README（随 npm 分发的那份，
 * 硬约束 19）L398 的同一张表漏改，且当时没有任何断言守着 → lead 复核才发现。
 * 判据：取「以 | 开头且含『不可逆操作』」的表格行，要求**恰好 1 行**且该行同时含
 * `/entry/upgrade-global` 与 `x-dsh-memory-intent`。行数不是 1 也判 false ——
 * 将来再加同类表格行时这里显式红，而不是静默测错行。
 *
 * @param {string} readmeSrc README 全文
 * @returns {boolean}
 */
function dangerRowHasUpgrade(readmeSrc) {
  const rows = readmeSrc
    .split('\n')
    .filter((l) => l.trimStart().startsWith('|') && l.includes('不可逆操作'))
  if (rows.length !== 1) return false
  return rows[0].includes('/entry/upgrade-global') && rows[0].includes('x-dsh-memory-intent')
}

// ---- 抽三块源码（DANGER_ROUTES 字面量 / 头常量 / 校验函数）----
const srcRoutes = INDEX.match(/const DANGER_ROUTES = new Set\(\[[\s\S]*?\]\)/)
const srcHeader = INDEX.match(/const DANGER_HEADER = '[^']*'/)
const srcHeaderValue = INDEX.match(/const DANGER_HEADER_VALUE = '[^']*'/)
const fnCheckDanger = extractFn(INDEX, /const checkDangerIntent = \([^)]*\) => \{/)
const fnWithSource = extractFn(INDEX, /const withSourceCheck = \([^)]*\) => \{/)

check('能从源码抽出 DANGER_ROUTES 清单', srcRoutes !== null, '源码结构变了？')
check('能从源码抽出 DANGER_HEADER 常量', srcHeader !== null)
check('能从源码抽出 DANGER_HEADER_VALUE 常量', srcHeaderValue !== null)
check('能从源码抽出 checkDangerIntent', fnCheckDanger !== null)
check('能从源码抽出 withSourceCheck', fnWithSource !== null)

if (!srcRoutes || !srcHeader || !srcHeaderValue || !fnCheckDanger || !fnWithSource) {
  console.log('\n❌ 抽不出被测代码 —— 本测试失效（源码结构已变）')
  process.exit(2)
}

/**
 * 把抽出的三段拼成一个可执行函数，返回 `checkDangerIntent` 与它依赖的常量。
 *
 * 注意：每个片段后**必须补换行**再接下一个 —— 本项目踩过：两个函数体直接相连
 * 拼出 `}const xxx = ...` 这种非法代码（`selfcheck-route-guard.mjs` 第 4 段注释）。
 *
 * @param {string} [routesText] 覆盖清单字面量（第 5 段变异用）
 * @param {string} [fnText]     覆盖校验函数（第 5 段变异用）
 */
function makeFactory(routesText = srcRoutes[0], fnText = fnCheckDanger) {
  // eslint-disable-next-line no-new-func
  return new Function(
    `${routesText}\n${srcHeader[0]}\n${srcHeaderValue[0]}\n${fnText}\n` +
      'return { check: checkDangerIntent, routes: DANGER_ROUTES, header: DANGER_HEADER, value: DANGER_HEADER_VALUE }',
  )()
}

const api = makeFactory()
const { check: checkDangerIntent, routes: DANGER_ROUTES } = api

/** 造一个最小 req（被测函数只读 req.headers） */
const req = (headers) => ({ headers })

/** B2 新入列的危险路由（2026-12-14）：升级为全局规则，不可逆且影响所有项目注入 */
const UPGRADE_PATH = '/api/dsh-memory/entry/upgrade-global'

// ============================================================
console.log('\n=== 1. 纯函数层：checkDangerIntent 的判定 ===\n')
{
  const PURGE = '/api/dsh-memory/purge'
  const LOG = '/api/dsh-memory/log'

  // ① 危险路由 + 正确头 → 放行。这是 GUI 的真实形态（client.js 的 post() 带了这个头）
  const r1 = checkDangerIntent(req({ 'x-dsh-memory-intent': '1' }), PURGE)
  check('★ 危险路由 + 正确头 → 放行', r1.ok === true, JSON.stringify(r1))

  // ② 危险路由 + 完全没有头 → 必须 403。这是恶意网页会撞上的那条分支
  //    （它的请求在浏览器侧就被预检掐死了，这里是服务端兜底）
  const r2 = checkDangerIntent(req({}), PURGE)
  check(
    '★ 危险路由 + 缺头 → 拒绝（reason = missing-intent-header）',
    r2.ok === false && r2.reason === 'missing-intent-header' && r2.status === 403,
    JSON.stringify(r2),
  )

  // ③ 值错也要拒：'0' / 空串 / 纯空白。空值最容易被写成「有头就放行」的漏洞
  for (const v of ['0', '', '   ', 'true', 'yes', '1 1']) {
    const r = checkDangerIntent(req({ 'x-dsh-memory-intent': v }), PURGE)
    check(`危险路由 + 值 ${JSON.stringify(v)} → 拒绝`, r.ok === false, JSON.stringify(r))
  }

  // ④ ★ 非危险路由 + 缺头 → 必须放行。
  //    这条是**整条闸门的刹车**：清单一扩，写流水立刻断，且表现为「静默没记上」。
  const r4 = checkDangerIntent(req({}), LOG)
  check('★★ /log 缺头 → 放行（绝不能误伤写流水）', r4.ok === true, JSON.stringify(r4))
  const r5 = checkDangerIntent(req({}), '/api/dsh-memory/search')
  check('★ /search 缺头 → 放行（只读接口不该加闸）', r5.ok === true, JSON.stringify(r5))
  const r6 = checkDangerIntent(req({}), '/api/dsh-memory/state')
  check('普通路由 /state 缺头 → 放行', r6.ok === true, JSON.stringify(r6))

  // ⑤ 头名大小写：Node 生产环境会把头名统一小写，所以主键命中的是
  //    `req?.headers?.[DANGER_HEADER]`；源码另外写了一个 `X-DSH-Memory-Intent`
  //    的回退分支。这里断言的是**回退分支真的存在且生效** —— 否则它就是一句
  //    「写了却没人读」的死代码（本项目把这种叫「恒假分支」）。
  const r7 = checkDangerIntent(req({ 'X-DSH-Memory-Intent': '1' }), PURGE)
  check('头名写成 X-DSH-Memory-Intent → 仍认（回退分支没写死）', r7.ok === true, JSON.stringify(r7))

  // ⑥ 重复头会被 Node 聚成数组。取**第一个**。
  //    两个方向都验，才能证明是「取第 0 个」而不是「数组里有一个合法就过」。
  const r8 = checkDangerIntent(req({ 'x-dsh-memory-intent': ['1', '0'] }), PURGE)
  check('头值是数组 ["1","0"] → 取第一个，放行', r8.ok === true, JSON.stringify(r8))
  const r9 = checkDangerIntent(req({ 'x-dsh-memory-intent': ['0', '1'] }), PURGE)
  check(
    '★ 头值是数组 ["0","1"] → 取第一个，拒绝（不是「有一个合法就过」）',
    r9.ok === false,
    JSON.stringify(r9),
  )

  // ⑦ 兜底畸形输入：没有 headers 对象也不能崩（崩了就是 500，比 403 更难查）
  const r10 = checkDangerIntent({}, PURGE)
  check('req 没有 headers → 拒绝而不是抛异常', r10.ok === false, JSON.stringify(r10))
  const r11 = checkDangerIntent({}, LOG)
  check('req 没有 headers + 非危险路由 → 放行', r11.ok === true, JSON.stringify(r11))

  // ⑧ ★ 2026-12-14（B2）：upgrade-global 入列后，闸门必须真的为它开火。
  //    只断言「清单里有它」不够 —— path 手滑拼错一个字，清单断言照样绿
  //    （闸门挂在一个不存在的 path 上）。所以用真实 path 双向打一遍闸门。
  const ru = checkDangerIntent(req({}), UPGRADE_PATH)
  check(
    '★ upgrade-global 缺头 → 拒绝（闸门真的管到这条路由）',
    ru.ok === false && ru.reason === 'missing-intent-header' && ru.status === 403,
    JSON.stringify(ru),
  )
  const ruOk = checkDangerIntent(req({ 'x-dsh-memory-intent': '1' }), UPGRADE_PATH)
  check(
    '★ upgrade-global 带正确头 → 放行（GUI 真实形态）',
    ruOk.ok === true,
    JSON.stringify(ruOk),
  )
}

// ============================================================
console.log('\n=== 2. DANGER_ROUTES 清单本身 ===\n')
{
  // 这 7 条都是**不可逆**操作：物理删、搬目录、改归属、删单条、重写整库、
  // 项目规则升全局（2026-12-14 B2 补入列）。
  // 少一条 = 那个操作没有闸门；写错一个字 = 闸门挂在一个不存在的 path 上，
  // 看着有保护，实际一次都不会触发（「恒真/恒假分支」的另一种形态）。
  const MUST = [
    '/api/dsh-memory/purge',
    '/api/dsh-memory/root/move',
    '/api/dsh-memory/project/move',
    '/api/dsh-memory/scope/rename',
    '/api/dsh-memory/entry/delete',
    '/api/dsh-memory/vacuum',
    // ★ 2026-12-14（B2）：此前漏网 —— 两条准入标准全中（不可逆 + 改归属）却不在列，
    //   任何同源页面都能直接调它把项目规则升成全局（影响所有项目的注入）。
    '/api/dsh-memory/entry/upgrade-global',
  ]
  for (const p of MUST) {
    check(`清单含 ${p}`, DANGER_ROUTES.has(p), `当前清单：${[...DANGER_ROUTES].join(', ')}`)
  }

  console.log(`  ℹ️ 清单实际 ${DANGER_ROUTES.size} 条`)

  // ------------------------------------------------------------------
  // ★★ 本脚本存在的核心理由：这两条**必须不在**清单里。
  //    `/log` 缺失 = 数据丢失（硬约束 15）；`/search` 缺失 = 查记忆变复杂。
  //    未来任何人「顺手把校验扩到全部路由」，这两条会立刻变红。
  // ------------------------------------------------------------------
  check(
    '★★ /log 不在清单里（否则写流水全断 = 数据丢失）',
    !violatesProtectedRoute(DANGER_ROUTES),
    `当前清单：${[...DANGER_ROUTES].join(', ')}`,
  )
  check(
    '★★ /search 不在清单里',
    !DANGER_ROUTES.has('/api/dsh-memory/search'),
    `当前清单：${[...DANGER_ROUTES].join(', ')}`,
  )

  // 清单里每条都得是 `/api/dsh-memory/` 开头 —— 防手写路径拼错（拼错=闸门永不触发）
  const wrongPrefix = [...DANGER_ROUTES].filter((p) => !p.startsWith('/api/dsh-memory/'))
  check('清单里每条都以 /api/dsh-memory/ 开头', wrongPrefix.length === 0, wrongPrefix.join(', '))

  // 清单里每条都必须**真的有一条对应路由**注册着。
  // 反过来说：若某条路由改了名而清单没跟着改，闸门就挂空了 —— 这条能抓到。
  const notRegistered = [...DANGER_ROUTES].filter(
    (p) => !new RegExp(`path:\\s*'${reEsc(p)}'`).test(INDEX),
  )
  check(
    '清单里每条都对应一条真实注册的路由（防改名后闸门挂空）',
    notRegistered.length === 0,
    `源码里找不到：${notRegistered.join(', ')}`,
  )

  // 同时反向确认 /log、/search 两条路由**确实存在**。
  // 没有这一条，「不在清单里」可能是空转：路由都改名了，当然不在清单里。
  check(
    '/api/dsh-memory/log 路由确实注册着（否则上一条是空转）',
    new RegExp(`path:\\s*'${reEsc('/api/dsh-memory/log')}'`).test(INDEX),
  )
  check(
    '/api/dsh-memory/search 路由确实注册着',
    new RegExp(`path:\\s*'${reEsc('/api/dsh-memory/search')}'`).test(INDEX),
  )
}

// ============================================================
console.log('\n=== 3. 源码级：withSourceCheck 里真的调了，且在原 handler 之前 ===\n')
{
  // ⚠️ 必须先剥注释再断言：注释里写 `checkDangerIntent(...)` 不算代码
  //    （`docs/审查判据.md` §1 ①，「注释里的代码不算代码」）。
  const body = stripComments(fnWithSource)

  check(
    '★ withSourceCheck 的 handler 里调用了 checkDangerIntent',
    /checkDangerIntent\s*\(/.test(body),
    '若只是定义了函数没调用，闸门等于不存在',
  )

  /**
   * 顺序断言用共享的 dangerBeforeOriginal（见文件头「三个被测谓词」）。
   * 第 5 段喂的是同一个函数，所以那里变红 = 这里这条会红。
   */
  check(
    '★★ 危险校验在 original(req, res) 之前（顺序反了等于没做）',
    dangerBeforeOriginal(fnWithSource) === true,
    'checkDangerIntent 出现在 original(req, res) 之后或缺失',
  )

  // 失败分支必须中止：只 `json(res, 403, ...)` 而不 return，会继续往下执行 original ——
  // 结果是「响应已经写了 403，但东西照样删了」。这是最难看出来的一种错。
  check(
    '★ 危险校验失败分支里有 return（否则会继续执行 original）',
    /if \(danger\.ok !== true\)[\s\S]{0,400}?return\b/.test(body),
    '失败分支没有 return —— 会先 403 再照常执行',
  )

  // 闸门只有包在注册点才不可能漏。若哪天改成「各 handler 里自己调一次」，
  // 22 条路由漏一条就是一个后门，而漏了哪条 review 时看不出来。
  check(
    '注册点用 withSourceCheck 包了每条路由（结构上不可能漏）',
    /webServer\.register\(withSourceCheck\(route\)\)/.test(INDEX),
    '若注册点没包，任何一条路由都可能没闸门',
  )

  // 被拒请求必须留痕。静默拒绝 = 排查时完全看不到（本项目「不报错」类问题的典型）
  check(
    '危险校验被拒时留痕 diag(route-rejected)',
    /diag\('route-rejected'/.test(INDEX),
  )
}

// ============================================================
console.log('\n=== 4. client.js 侧：post() 有没有带上这个头 ===\n')
{
  // 「一个跨前后端的约定，只改一端等于没改」（本项目记过这条）：
  // 后端加了要求、前端没带头 → GUI 里每个删改按钮都 403，报错还写着「该操作不可逆」，
  // 看起来像权限问题，实际是漏了一个头。

  /**
   * 头是否带上用共享的 intentHeaderInPost（见文件头「三个被测谓词」）。
   */
  const got = intentHeaderInPost(CLIENT)
  check('能从 client.js 抽出 post()', /async function post/.test(CLIENT), '函数改名了？')

  // ⚠️ 这里刻意**不写** `check(..., true)` / `check(..., false)`。
  // 本项目明确禁止字面量布尔断言（等价于「没有表达式可失败」），
  // 而且 `if (got===null) check(false) else check(true)` 这种写法是
  // 「同一条断言写两遍」—— 分支看起来都在，实际只是把 null 判定抄了一次。
  // 直接让表达式本身承载判断：`got !== null`，一句话说完。
  check(
    '★ client.js 的 post() 带上了 x-dsh-memory-intent 头',
    got !== null,
    'post() 里没有这个头 —— GUI 的所有写操作会被 403',
  )

  if (got !== null) {
    // 头名与值都要和 index.js 对上：对不上等于没改（一个要 '1'、一个发 'x'）
    check(
      '头的值 = index.js 的 DANGER_HEADER_VALUE（两端一致）',
      got === api.value,
      `client 发 ${JSON.stringify(got)}，服务端要 ${JSON.stringify(api.value)}`,
    )
    check(
      '头的名 = index.js 的 DANGER_HEADER（两端一致）',
      'x-dsh-memory-intent' === String(api.header).toLowerCase(),
      `服务端认 ${JSON.stringify(api.header)}`,
    )
  }

  // ★ 2026-12-14（B2）：upgrade-global 的调用点。
  // 意图头统一在 post() 里带（2026-12-04 的结构决定：post() 是 GUI 所有写操作的
  // 唯一入口，「加在这里，新增的危险路由不会漏」）。所以这条防线的断言链 =
  // 调用点走 post()（下一条）+ post() 带正确的头（上面那条）；调用点绕开 post()
  // 直接 fetch = 丢头 = 后端 403，GUI 自己被闸门拦住。
  check(
    '★ upgrade 调用点走 post()（绕开 = 丢意图头 → 后端 403）',
    upgradeCallUsesPost(CLIENT),
    'upgrade() 没走 post()，或绕开它直接 fetch',
  )

  // 两端路径一致性：client.js 发的 path 必须和服务端清单里的是同一个字 ——
  // 一边改名另一边没改 = 闸门挂在错误的 path 上，带什么头都救不回来。
  check(
    'client.js 的 API_UPGRADE 与清单路径一致（防两端漂移）',
    CLIENT.includes(`const API_UPGRADE = '${UPGRADE_PATH}'`) && DANGER_ROUTES.has(UPGRADE_PATH),
    '两端路径对不上 —— 闸门挡的是 GUI 自己，或谁都不挡',
  )

  // ★ GUI 确认：升级按钮必须是「按钮自身二次态」确认（照 confirmingDelete 模式），
  //   且文案说清两条伤害。意图头闸门挡跨站，二次确认挡同源误点 —— 两层各管各的。
  check(
    '★★ 升级按钮带二次确认 + 文案说清「影响所有项目且不可逆」',
    upgradeConfirmArmed(CLIENT),
    '按钮被改回一键直发，或确认文案丢了伤害说明',
  )

  // ★ 2026-12-14（B2 补）：README 危险路由行（工单第 ④ 件）。两份都要落盘：
  //   根 README（仓库主页）+ 包内 README（随 npm 分发，硬约束 19）。漏改任何一份
  //   = 用户看到的危险清单少了 upgrade-global，而没人抓得住 —— 本次就是教训。
  check(
    '★★ 根 README 危险路由行含 /entry/upgrade-global 与 x-dsh-memory-intent',
    dangerRowHasUpgrade(ROOT_README),
    '表格行没补 upgrade-global，或「不可逆操作」表格行数 ≠ 1',
  )
  check(
    '★★ 包内 README 危险路由行含 /entry/upgrade-global 与 x-dsh-memory-intent',
    dangerRowHasUpgrade(PKG_README),
    '表格行没补 upgrade-global，或「不可逆操作」表格行数 ≠ 1',
  )
}

// ============================================================
console.log('\n=== 5. 反向验证：把东西改坏，前面的断言必须会红 ===\n')
//
// 手法：**同一个谓词**喂变异源码，期望结果与第 2/3/4 段相反。
// 每个变异都先自证「目标真的变了」（`docs/审查判据.md` §1 ②-b）——
// 变异没生效时，测试全绿的含义是「没测」，而人会读成「没问题」。
{
  // —— 5.1 清单被误加 /log ——
  const mutatedRoutes = srcRoutes[0].replace(
    "const DANGER_ROUTES = new Set([",
    "const DANGER_ROUTES = new Set([\n      '/api/dsh-memory/log', // ← 变异：误加保护路由",
  )
  check(
    '变异 5.1 已生效（清单文本真的被改过）',
    mutatedRoutes !== srcRoutes[0] && mutatedRoutes.includes("'/api/dsh-memory/log'"),
    '正则没匹配上 —— 源码结构变了，本段失效',
  )

  if (mutatedRoutes !== srcRoutes[0]) {
    const mut = makeFactory(mutatedRoutes)
    // ① 运行时清单确实多了一条（变异版自证）
    check('变异 5.1 后清单真的含 /log（变异版自证）', mut.routes.has('/api/dsh-memory/log'))
    // ② 同一个谓词现在必须给出**相反**结论 —— 这证明第 2 段那条断言不是恒真
    check(
      '★ 变异 5.1 后 violatesProtectedRoute() 变 true（证明第 2 段断言有效）',
      violatesProtectedRoute(mut.routes) === true,
      '若仍是 false，第 2 段那条断言是恒真的 —— 它什么都没测',
    )
    // ③ 后果也要如实发生：/log 缺头会真的被拒 → 写流水断掉
    const r = mut.check(req({}), '/api/dsh-memory/log')
    check(
      '★ 变异 5.1 的后果：/log 缺头被 403（这就是误加会造成的真实伤害）',
      r.ok === false,
      `期望被拒，实际 ${JSON.stringify(r)}`,
    )
  }

  // —— 5.2 校验函数被架空（永远放行）——
  const bypass = fnCheckDanger.replace(
    'if (!DANGER_ROUTES.has(path)) return { ok: true }',
    'return { ok: true } // ← 变异：整道闸门架空',
  )
  check(
    '变异 5.2 已生效（校验函数的提前返回被改掉）',
    bypass !== fnCheckDanger && !bypass.includes('if (!DANGER_ROUTES.has(path)) return { ok: true }'),
    '正则没匹配上 —— 源码结构变了，本段失效',
  )

  if (bypass !== fnCheckDanger) {
    const mut = makeFactory(srcRoutes[0], bypass)
    const r = mut.check(req({}), '/api/dsh-memory/purge')
    check(
      '★ 变异 5.2 后危险路由缺头被**放行**（证明第 1 段的拒绝断言有效）',
      r.ok === true,
      `期望变异版放行，实际 ${JSON.stringify(r)}`,
    )
  }

  // —— 5.3 顺序被改反：把校验**挪到** handler 之后（真移，不是复制）——
  //
  // ⚠️ 第一版写错了，记在这里免得下次再犯：当时的做法是「在 original 后面**追加**
  //    一次 checkDangerIntent」，而原位置那次没删。于是 dangerBeforeOriginal() 用
  //    indexOf 取第一个命中，仍然取到原位置那次 → 返回 true → 变异 5.3 没红。
  //
  //    两个层面都有价值：
  //      · 变异本身错了（不是「移到最后」，是「复制到最后」）；
  //      · 而它恰好证明了 dangerBeforeOriginal() 的语义是「**存在**一次在前的调用」，
  //        不是「最后一次调用在哪」—— 知道这条语义，才不会误以为它守住了
  //        「把调用挪走」这种改法。所以真正的移动必须**先删再放后面**。
  //
  //     第二步也有一个坑：插入点必须落在 `original(req, res)` 的**后面**。
  //     第一版把 danger 行插在 `return original(...)` 的**前面**，
  //     虽然「挪动了」，文本顺序还是 danger 在前 → 断言的语义没被破坏，测试不红
  //     （而且它本来就该不红 —— 那种改法在行为上仍然是「先校验」）。
  //     所以这里把 danger 行接在 `return original(req, res)` **之后**，
  //     让文本顺序真的反了。
  const afterCall = fnWithSource.replace(/\n\s*const danger = checkDangerIntent\(req, route\.path\)/, '')
  const reordered = afterCall.replace(
    'return original(req, res)',
    'return original(req, res)\n          const danger = checkDangerIntent(req, route.path) // ← 变异：挪到最后',
  )
  check(
    '变异 5.3 第一步已生效（原位置的调用被删掉）',
    afterCall !== fnWithSource && !/const danger = checkDangerIntent/.test(stripComments(afterCall)),
    '第一步没删掉 —— 那样就是「复制」不是「移动」，本段失效',
  )
  check(
    '变异 5.3 已生效（校验调用真的落在 original(req, res) 之后）',
    reordered !== afterCall &&
      reordered.indexOf('original(req, res)') < reordered.indexOf('const danger = checkDangerIntent'),
    '文本顺序没真的反过来 —— 本段失效',
  )
  if (reordered !== afterCall) {
    // 共享谓词：这里用的是第 3 段那条断言用的**同一个函数**
    check(
      '★ 变异 5.3 后 dangerBeforeOriginal() 变 false（证明第 3 段顺序断言有效）',
      dangerBeforeOriginal(reordered) === false,
      '若仍是 true，说明顺序断言其实没看顺序',
    )
  }

  // —— 5.4 校验被删干净（连调用都不剩）——
  //     与 5.3 不同点：这是「彻底没做」，5.3 是「做了但太晚」。
  //     两种坏法都得让同一条断言红，否则那条断言只守了一半。
  const removed = fnWithSource.replace(
    /\n\s*const danger = checkDangerIntent\(req, route\.path\)/,
    '',
  )
  check('变异 5.4 已生效（调用行被删掉）', removed !== fnWithSource, '锚点没匹配上')
  if (removed !== fnWithSource) {
    check(
      '★ 变异 5.4 后 dangerBeforeOriginal() 变 false（删掉调用也能被抓到）',
      dangerBeforeOriginal(removed) === false,
    )
  }

  // —— 5.5 client.js 那边把头删掉 ——
  const clientBroken = CLIENT.replace(/\n\s*'x-dsh-memory-intent': '1',\n/, '\n')
  check(
    '变异 5.5 已生效（client.js 的 post() 里那个头被删掉）',
    clientBroken !== CLIENT,
    '锚点没匹配上 —— client.js 的 post() 结构变了，本段失效',
  )
  if (clientBroken !== CLIENT) {
    check(
      '★ 变异 5.5 后 intentHeaderInPost() 变 null（证明第 4 段断言有效）',
      intentHeaderInPost(clientBroken) === null,
    )
  }

  // —— 5.7（B2）从 DANGER_ROUTES 剥掉 upgrade-global（= 修复前）——
  const strippedRoutes = srcRoutes[0].replace("      '/api/dsh-memory/entry/upgrade-global',\n", '')
  check(
    '变异 5.7 已生效（upgrade-global 从清单文本里剥掉）',
    strippedRoutes !== srcRoutes[0] && !strippedRoutes.includes("'/api/dsh-memory/entry/upgrade-global'"),
    '锚点没匹配上 —— 清单结构变了，本段失效',
  )
  if (strippedRoutes !== srcRoutes[0]) {
    const mut = makeFactory(strippedRoutes)
    // ① 变异版自证：清单里真的没有它了
    check('变异 5.7 后清单真的不含 upgrade-global（变异版自证）', !mut.routes.has(UPGRADE_PATH))
    // ② 后果如实发生：缺头请求被放行 —— 这就是修复前的洞
    const r = mut.check(req({}), UPGRADE_PATH)
    check(
      '★ 变异 5.7 后 upgrade-global 缺头被放行（证明第 1/2 段断言有效）',
      r.ok === true,
      `期望放行（洞重现），实际 ${JSON.stringify(r)}`,
    )
  }

  // —— 5.8（B2）调用点绕开 post()（丢意图头的另一种形态）——
  //     与 5.5 的分工：5.5 是「post() 不带头」（所有写操作一起断），
  //     5.8 是「这一处调用绕开 post()」—— 只有 upgradeCallUsesPost 能抓到。
  const bypassPost = CLIENT.replace(
    'const r = await post(API_UPGRADE, { id: item.id })',
    "const r = await fetch(API_UPGRADE, { method: 'POST', body: JSON.stringify({ id: item.id }) }) // ← 变异：绕开 post()",
  )
  check(
    '变异 5.8 已生效（upgrade 的调用点不再走 post()）',
    bypassPost !== CLIENT && !upgradeCallUsesPost(bypassPost),
    '锚点没匹配上 —— client.js 结构变了，本段失效',
  )

  // —— 5.9（B2）升级按钮改回一键直发（GUI 二次确认消失）——
  //     删状态 + 按钮文本退回一元，模拟「把确认整个拆掉」的回归。
  const confirmGone = CLIENT.replace(
    'const [confirmingUpgrade, setConfirmingUpgrade] = React.useState(false)\n',
    '',
  ).replace(
    "confirmingUpgrade ? '影响所有项目且不可逆，确认升级？' : '升级为全局规则'",
    "'升级为全局规则'",
  )
  check(
    '变异 5.9 已生效（二次确认状态与确认文案被拆掉）',
    confirmGone !== CLIENT && !upgradeConfirmArmed(confirmGone),
    '锚点没匹配上 —— client.js 结构变了，本段失效',
  )

  // —— 5.6 剥注释这件事本身也要自证 ——
  //     若 stripComments 是坏的（比如什么都不剥），第 3 段的「找字符串」就可能
  //     命中的是注释而不是代码。这里直接验它能把注释里的函数名剥掉。
  const fakeWithComment = 'const x = () => {\n  // checkDangerIntent(req, path)\n  return original(req, res)\n}'
  check(
    '★ 反向：stripComments 能剥掉注释里的 checkDangerIntent',
    /checkDangerIntent/.test(fakeWithComment) && !/checkDangerIntent/.test(stripComments(fakeWithComment)),
    '若剥不掉，第 3 段可能测到注释 —— 那是「断言对象错」',
  )
  check(
    '★ 反向：只有注释里的调用时，dangerBeforeOriginal() 判 false',
    dangerBeforeOriginal(fakeWithComment) === false,
  )
  // 正面方向：字符串字面量里的 `//` 不能被当成注释起点（否则会把代码吃掉）
  check(
    'stripComments 不把字符串里的 // 当注释',
    stripComments("const u = 'http://x'; const v = 1").includes('const v = 1'),
    '若把 // 之后的代码吃了，后续断言会静默失效',
  )
}

// ============================================================
// 第 6 段（B2，2026-12-14）：磁盘级故障注入 —— 系统临时目录拷贝，整脚本对
// 变异副本必须红；仓库文件从头到尾不为验证而改。
//
// 手法照 selfcheck-backfill-hidden-bugs.mjs ⑨ 段（2026-12-14 批 1 先例）：
// 锚点唯一性自证 → 变异落盘到系统临时目录 → node --check 证副本结构有效
// → 用本脚本自己对副本树重跑。与批 1 的差别：要证明的不是「某个谓词会翻」，
// 而是**整套回归**在旧代码上真的会红（exit=1）。
// 顺序纪律：基线先 exit=0 → 注入后 exit=1 → 红的必须是预期那条断言。
// ============================================================
if (!CHILD_MODE) {
  console.log('\n=== 6. B2 磁盘级故障注入：系统临时目录拷贝，整脚本对变异副本必须红（不碰仓库文件） ===\n')
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'b2-danger-route-'))
  try {
    const projDir = path.join(tmpRoot, 'dsh-fatfishdream-memory')
    fs.mkdirSync(projDir, { recursive: true })
    const realIndex = fs.readFileSync(INDEX_PATH, 'utf8')
    const realClient = fs.readFileSync(CLIENT_PATH, 'utf8')
    const SELF = path.join(HERE, 'selfcheck-danger-routes.mjs')
    // 副本树要带上 package.json（"type": "module"）—— 否则 node --check 会把
    // .js 副本按 CJS 解析、import 语法直接报错，「红了」就成了假红
    fs.copyFileSync(path.join(path.dirname(INDEX_PATH), 'package.json'), path.join(projDir, 'package.json'))
    // 两份 README 也进副本树：第 4 段的 README 断言在子进程里同样要跑
    // （基线 exit=0 的前提是子进程断言集与父进程完全一致，缺文件 = 假红）
    fs.copyFileSync(path.join(REPO, 'README.md'), path.join(tmpRoot, 'README.md'))
    fs.copyFileSync(path.join(path.dirname(INDEX_PATH), 'README.md'), path.join(projDir, 'README.md'))

    /** 把一份 index/client 文本写进副本树，用本脚本自己对它重跑一遍 */
    const runChildOn = (indexText, clientText) => {
      fs.writeFileSync(path.join(projDir, 'index.js'), indexText, 'utf8')
      fs.writeFileSync(path.join(projDir, 'client.js'), clientText, 'utf8')
      return runCaptured([SELF], {
        cwd: REPO,
        timeout: 120000,
        env: { ...process.env, DSH_DANGER_ROUTES_TEST_ROOT: tmpRoot },
      })
    }

    // —— 基线：未变异的完整副本，整脚本必须 exit=0 ——
    // 基线不是 0 = harness 自己是坏的，后面所有「红了」都无效
    const base = runChildOn(realIndex, realClient)
    check(
      '基线：未变异副本上整脚本 exit=0（harness 自证）',
      base.status === 0,
      base.status === null
        ? 'node 没跑起来（status=null）'
        : `exit=${base.status}；失败行：${String(base.stdout ?? '').split('\n').filter((l) => l.includes('❌')).slice(0, 3).join(' | ').slice(0, 220)}`,
    )

    if (base.status === 0) {
      const MUTANTS = [
        {
          label: 'M1 从 DANGER_ROUTES 剥掉 upgrade-global（= 修复前）',
          file: 'index',
          edits: [{ from: "      '/api/dsh-memory/entry/upgrade-global',\n", to: '' }],
          expectRed: '清单含 /api/dsh-memory/entry/upgrade-global',
        },
        {
          label: 'M2 从 client.js 的 post() 剥掉意图头',
          file: 'client',
          edits: [{ from: "          'x-dsh-memory-intent': '1',\n", to: '' }],
          expectRed: 'post() 带上了 x-dsh-memory-intent 头',
        },
        {
          label: 'M3 升级按钮改回一键直发（GUI 二次确认消失）',
          file: 'client',
          edits: [
            { from: 'const [confirmingUpgrade, setConfirmingUpgrade] = React.useState(false)\n', to: '' },
            {
              from: "confirmingUpgrade ? '影响所有项目且不可逆，确认升级？' : '升级为全局规则'",
              to: "'升级为全局规则'",
            },
          ],
          expectRed: '升级按钮带二次确认',
        },
      ]
      for (const mu of MUTANTS) {
        const original = mu.file === 'index' ? realIndex : realClient
        let mutated = original
        let anchorsOk = true
        for (const ed of mu.edits) {
          // 锚点不唯一 = 源码漂移，注入无效 —— 记失败并跳过，绝不硬注入
          const n = mutated.split(ed.from).length - 1
          check(`${mu.label}：变异锚点唯一`, n === 1, `实际匹配 ${n} 处`)
          if (n !== 1) {
            anchorsOk = false
            break
          }
          mutated = mutated.replace(ed.from, ed.to)
        }
        if (!anchorsOk) continue
        check(`${mu.label}：变异真的改到了源码`, mutated !== original, '')
        // 落盘到系统临时目录（本脚本从头到尾不写仓库里的 index.js / client.js）
        const mutPath = path.join(projDir, mu.file === 'index' ? 'index.js' : 'client.js')
        fs.writeFileSync(mutPath, mutated, 'utf8')
        // 变异副本必须整体语法有效（锚点打坏结构 = 注入无效，必须红出来，不许静默）
        const chk = runCaptured(['--check', mutPath], { cwd: tmpRoot, timeout: 60000 })
        check(
          `${mu.label}：变异副本 node --check 通过`,
          chk.status === 0,
          chk.status === null ? 'node 没跑起来（status=null）' : `${chk.stdout}${chk.stderr}`.split('\n')[0].slice(0, 160),
        )
        const r = runChildOn(mu.file === 'index' ? mutated : realIndex, mu.file === 'client' ? mutated : realClient)
        check(
          `${mu.label}：整脚本对变异副本真的红（exit=1）`,
          r.status === 1,
          r.status === null
            ? 'node 没跑起来（status=null）—— 注入未验证，不算抓到'
            : `exit=${r.status}；尾部输出：${String(r.stdout ?? '').split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 200)}`,
        )
        // 红的必须是**预期那条断言**，不是别的环节崩了
        const out = `${String(r.stdout ?? '')}${String(r.stderr ?? '')}`
        check(
          `${mu.label}：红的是预期断言（${mu.expectRed}）`,
          out.includes(mu.expectRed),
          '失败清单里没找到预期断言',
        )
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
} else {
  console.log('  （子进程模式：第 6 段跳过，防止无限递归）')
}

// ============================================================
console.log(`\n────────────────\n${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log('失败项：')
  for (const b of bad) console.log('  - ' + b)
  process.exit(1)
}
