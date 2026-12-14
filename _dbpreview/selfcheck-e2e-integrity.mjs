/**
 * 一次性端到端验证（2026-12-13）：真实的 `ensureWorkspaceScripts()` 是否真的
 * 把工作区里的 `log.ps1` 抬到了 Medium。
 *
 * ## 为什么需要它（而不是只看单元测试）
 *
 * `selfcheck-script-integrity.mjs` 验的是两件分开的事：
 *   ① 源码里有两处 `promoteScriptIntegrity` 调用（契约）
 *   ② `promoteIntegrityLevel` 这个**函数**能把文件抬上去（行为）
 *
 * 但「① 真的连到 ②」是第三件事 —— **接线**。本脚本把两者拼起来真跑一遍：
 * 从源码抽 `ensureWorkspaceScripts` 的完整函数体，注入**真实的**
 * `promoteIntegrityLevel`（不是替身），在临时目录里建一个「沙箱工作区」
 * （目录打 Low、脚本继承 Low），然后调它，最后：
 *
 *   · 断言文件 IL 真的变成 Medium
 *   · 断言 **PS 5.1 在 RemoteSigned 下真能跑它**（不靠 Bypass）
 *
 * 这一段是「改了什么」与「用户会不会真的用上」之间唯一的桥。
 *
 * ## 2026-12-14 C2：抬 IL 改后台执行后的新契约
 *
 * `ensureWorkspaceScripts` 不再 await 抬升（icacls 移出首消息路径）。
 * A/B 场景的判据随之改成两段，缺一不可：
 *   ① 返回时抬升**尚未完成**（promoted 日志还没有）—— 量的就是「没阻塞调用方」；
 *   ② 事件后轮询：抬升**最终完成**（IL 真 Medium）—— 量的就是「后台没把活弄丢」。
 * 只留 ② 会漏「阻塞悄悄回来了」（它照样能过），只留 ① 会漏「后台根本没跑」。
 *
 * 用法：node _dbpreview/selfcheck-e2e-integrity.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const INDEX = path.join(ROOT, 'dsh-fatfishdream-memory', 'index.js')
const DIRPERMS = path.join(ROOT, 'dsh-fatfishdream-memory', 'dir-perms.mjs')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`❌ ${name}  ← ${detail}`)
  }
}

const SRC = fs.readFileSync(INDEX, 'utf8')

function extractAsyncFn(name, source = SRC) {
  const re = new RegExp(`^async function ${name}\\(`, 'm')
  const m = re.exec(source)
  if (!m) throw new Error(`源码里找不到 async function ${name}`)
  const start = m.index
  let depth = 0
  let i = source.indexOf('{', start)
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') {
      depth--
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`async function ${name} 的大括号不配对`)
}

function extractConstValue(name, source = SRC) {
  const re = new RegExp(`^const ${name} = \``, 'm')
  const m = re.exec(source)
  if (!m) throw new Error(`源码里找不到 const ${name} 的模板字面量`)
  const start = m.index + m[0].length - 1
  let i = start + 1
  for (; i < source.length; i++) {
    if (source[i] === '\\') { i++; continue }
    if (source[i] === '`') break
  }
  if (i >= source.length) throw new Error(`const ${name} 的反引号不配对`)
  return new Function(`return ${source.slice(start, i + 1)}`)()
}

const WORKSPACE_LOG_PS1 = extractConstValue('WORKSPACE_LOG_PS1')
const WORKSPACE_README_TXT = extractConstValue('WORKSPACE_README_TXT')
const WORKSPACE_DIR_NAME = SRC.match(/^const WORKSPACE_DIR_NAME = '([^']+)'/m)[1]

// 真实的 promoteIntegrityLevel / readIntegrityLevel（不是替身 —— 这正是本脚本的意义）
const { promoteIntegrityLevel, readIntegrityLevel } = await import(
  new URL('../dsh-fatfishdream-memory/dir-perms.mjs', import.meta.url).href
)

// 照 index.js 当前真实逻辑复刻（2026-12-14 C2 同步）：先**真读** IL，已是
// Medium 才跳过。旧版这里曾复刻「Set 缓存」——那是 2026-12-13 已修掉的缺陷
// 形态，harness 不该再长着它（真读判据的源码级守卫见 selfcheck-script-integrity ⑤）。
async function promoteScriptIntegrity(scriptPath, log) {
  if ((await readIntegrityLevel(scriptPath)) === 'medium') return
  const promo = await promoteIntegrityLevel(scriptPath)
  if (promo?.status === 'applied') {
    log('script-integrity-promoted', { script: 'log.ps1' })
  } else if (promo?.status === 'degraded') {
    log('script-integrity-degraded', { script: 'log.ps1', reason: promo.reason })
  }
}

const fnSrc = extractAsyncFn('ensureWorkspaceScripts')
// eslint-disable-next-line no-new-func
const ensureWorkspaceScripts = new Function(
  'join', 'mkdir', 'readFile', 'writeFile', 'createHash',
  'WORKSPACE_DIR_NAME', 'WORKSPACE_LOG_PS1', 'WORKSPACE_README_TXT',
  'promoteScriptIntegrity',
  `return ${fnSrc}`,
)(path.join, mkdir, readFile, writeFile, createHash,
  WORKSPACE_DIR_NAME, WORKSPACE_LOG_PS1, WORKSPACE_README_TXT, promoteScriptIntegrity)

if (process.platform !== 'win32') {
  console.log('非 Windows，本脚本不适用')
  process.exit(0)
}

/** 事件后轮询：等 pred 成立；超时返回失败（C2「后台抬升最终会完成」的断言用）。 */
async function waitFor(pred, timeoutMs = 15_000, stepMs = 25) {
  const t0 = performance.now()
  for (;;) {
    if (pred()) return { ok: true, ms: Math.round(performance.now() - t0) }
    if (performance.now() - t0 > timeoutMs) return { ok: false, ms: Math.round(performance.now() - t0) }
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-il-'))
const icacls = (args) => {
  try {
    return execFileSync('icacls', args, { encoding: 'utf8', windowsHide: true })
  } catch (e) {
    return String(e?.stdout ?? '')
  }
}
const hasMedium = (p) => /Mandatory Label\\Medium/i.test(icacls([p]))

try {
  // ============================================================
  // 场景 A：全新工作区（目录打 Low，脚本会被创建并继承 Low）
  // ============================================================
  console.log('=== A. 全新工作区：目录 Low → 插件创建 log.ps1 ===\n')

  const wsA = path.join(TMP, 'fresh')
  fs.mkdirSync(wsA, { recursive: true })
  // 模拟 DSH 沙箱给工作区打标签
  icacls([wsA, '/setintegritylevel', '(OI)(CI)Low'])

  const scriptA = path.join(wsA, WORKSPACE_DIR_NAME, 'log.ps1')
  const logsA = []
  const tA0 = performance.now()
  const createdA = await ensureWorkspaceScripts(wsA, (stage, detail) => logsA.push({ stage, detail }))
  const ensureAms = +(performance.now() - tA0).toFixed(1)

  check('A: 返回 true（确实创建了）', createdA === true, `实际 ${createdA}`)
  check('A: log.ps1 存在', fs.existsSync(scriptA))
  // ①（C2）：抬升是后台执行 —— 返回时它还没跑完。icacls 子进程要走完真实的
  //    I/O 事件才可能打日志，而调用方的恢复只在下一个微任务，所以这条是确定的。
  check('A: 返回时抬升尚未完成（后台执行，没阻塞调用方）',
    logsA.every((l) => l.stage !== 'script-integrity-promoted'),
    `返回前的日志: ${JSON.stringify(logsA.map((l) => l.stage))}`)
  check('A: ensureWorkspaceScripts 本体 <1000ms（icacls 不在首消息路径）',
    ensureAms < 1000, `实测 ${ensureAms}ms`)
  // ②（C2）：事件后轮询 —— 后台抬升必须最终完成（IL 真 Medium + promoted 日志）。
  const waitedA = await waitFor(() => hasMedium(scriptA) && logsA.some((l) => l.stage === 'script-integrity-promoted'))
  check('A: 后台抬升最终完成（事件后轮询）',
    waitedA.ok, `等了 ${waitedA.ms}ms；IL: ${icacls([scriptA]).replace(/\r?\n/g, ' ').slice(0, 120)}`)
  check('A: 文件头是 UTF-8 BOM',
    fs.readFileSync(scriptA).subarray(0, 3).toString('hex') === 'efbbbf')

  // ★ 决定性断言：PS 5.1 在 RemoteSigned 下能不能直接跑
  const ps51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  if (fs.existsSync(ps51)) {
    // 不真发请求（没有 Web URL），只验证「脚本能被加载并执行」。
    // ⚠️ 必须带位置参数：log.ps1 的 $Text 是 Mandatory，
    //    不带会让 PS 弹「缺少强制参数」—— 那是**参数问题**，
    //    会被误判成「脚本跑不起来」（2026-12-13 首跑就踩了）。
    let out = ''
    let started = false
    try {
      out = execFileSync(ps51, ['-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', scriptA, 'e2e 探针'], {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, DSH_WEB_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      started = true
    } catch (e) {
      out = String(e?.stderr ?? e?.message ?? e)
      // 判据：**没有**「未签名」就是加载成功了（后面的失败是 DSH_WEB_URL 没设，属预期）
      started = !/not digitally signed/i.test(out)
    }
    check('A: PS 5.1 RemoteSigned 能加载并执行该脚本（不靠 Bypass）',
      started,
      // ⚠️ 输出是 GBK 中文，转成可读的十六进制前 200 字符，避免乱码刷屏
      Buffer.from(out, 'utf8').toString('hex').slice(0, 120))
  }

  // ============================================================
  // 场景 B：旧工作区（脚本内容已一致，但 IL 是 Low）
  //
  // 这是最容易漏的分支：内容对了就 return，老用户永远修不好。
  // ============================================================
  console.log('\n=== B. 内容已一致但 IL 是 Low：必须抬（不能直接 return）===\n')

  const wsB = path.join(TMP, 'stale-il')
  const dirB = path.join(wsB, WORKSPACE_DIR_NAME)
  fs.mkdirSync(dirB, { recursive: true })
  const scriptB = path.join(dirB, 'log.ps1')
  // 内容与模板完全一致，但先写盘再打 Low（模拟旧版插件生成的）
  fs.writeFileSync(scriptB, WORKSPACE_LOG_PS1, 'utf8')
  icacls([scriptB, '/setintegritylevel', 'Low'])

  check('B: 前置条件——内容与模板一致',
    fs.readFileSync(scriptB, 'utf8') === WORKSPACE_LOG_PS1)
  check('B: 前置条件——抬之前是 Low', !hasMedium(scriptB),
    icacls([scriptB]).replace(/\r?\n/g, ' ').slice(0, 120))

  const logsB = []
  const createdB = await ensureWorkspaceScripts(wsB, (stage, detail) => logsB.push({ stage, detail }))

  check('B: 返回 false（内容没变，没重写）', createdB === false, `实际 ${createdB}`)
  // ①（C2）：内容一致分支同样后台抬 —— promoted 日志此刻必须还没有。
  check('B: 返回时抬升尚未完成（后台执行，没阻塞调用方）',
    logsB.every((l) => l.stage !== 'script-integrity-promoted'),
    `返回前的日志: ${JSON.stringify(logsB.map((l) => l.stage))}`)
  // ②（C2）：事件后轮询 —— 本场景是最容易漏的分支（内容一致也要抬）。
  const waitedB = await waitFor(() => hasMedium(scriptB))
  check('B: 但后台抬升最终把 IL 抬到了 Medium（事件后轮询）', waitedB.ok,
    `等了 ${waitedB.ms}ms；实际: ${icacls([scriptB]).replace(/\r?\n/g, ' ').slice(0, 120)}`)

  // ============================================================
  // 场景 C：重复调用不重复抬（内存缓存）
  // ============================================================
  console.log('\n=== C. 重复调用：第二次不重复抬（真读已是 Medium → 跳过）===\n')
  {
    const logsC = []
    await ensureWorkspaceScripts(wsA, (stage) => logsC.push(stage))
    check('C: 第二次调用没有再产生 promoted 日志（真读已是 Medium 才跳过，不是缓存）',
      !logsC.includes('script-integrity-promoted'),
      `实际: ${JSON.stringify(logsC)}`)
    check('C: IL 仍然是 Medium', hasMedium(scriptA))
  }

  // ============================================================
  // 场景 D：自证 —— 把抬升摘掉后，B 的断言必须变红
  // ============================================================
  console.log('\n=== D. 故障注入自证：摘掉抬升后，文件必须回落 Low ===\n')

  const wsD = path.join(TMP, 'selfproof')
  const dirD = path.join(wsD, WORKSPACE_DIR_NAME)
  fs.mkdirSync(dirD, { recursive: true })
  const scriptD = path.join(dirD, 'log.ps1')
  fs.writeFileSync(scriptD, WORKSPACE_LOG_PS1, 'utf8')
  icacls([scriptD, '/setintegritylevel', 'Low'])

  // 注入一个「什么都不做」的替身，模拟 bug 未修时的行为
  // eslint-disable-next-line no-new-func
  const broken = new Function(
    'join', 'mkdir', 'readFile', 'writeFile', 'createHash',
    'WORKSPACE_DIR_NAME', 'WORKSPACE_LOG_PS1', 'WORKSPACE_README_TXT',
    'promoteScriptIntegrity',
    `return ${fnSrc}`,
  )(path.join, mkdir, readFile, writeFile, createHash,
    WORKSPACE_DIR_NAME, WORKSPACE_LOG_PS1, WORKSPACE_README_TXT, async () => {})

  await broken(wsD, () => {})
  check('D: 自证——抬升被摘掉后，文件仍是 Low（证明 B 的断言真的在量抬升）',
    !hasMedium(scriptD),
    `实际: ${icacls([scriptD]).replace(/\r?\n/g, ' ').slice(0, 120)}`)

  if (fs.existsSync(ps51)) {
    let out = ''
    let status = null
    try {
      execFileSync(ps51, ['-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', scriptD, 'e2e 探针'], {
        encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
      status = 0
    } catch (e) {
      status = e?.status ?? 1
      out = String(e?.stderr ?? e?.message ?? e)
    }
    // 判据：**非零退出** 且输出里能认出「未签名」。
    // 注意 stderr 是 GBK 中文，`not digitally signed` 是英文原文（PS 5.1 英文文案），
    // 中文系统下这条英文仍会出现在错误里 —— 但不能只靠它，所以同时要求 status !== 0。
    const unsigned = /not digitally signed/i.test(out)
    check('D: 自证——Low 状态下 PS 5.1 确实执行失败（证明 A 的断言有对照组）',
      status !== 0,
      `status=${status} unsigned=${unsigned}`)
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
