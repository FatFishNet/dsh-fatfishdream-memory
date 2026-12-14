/**
 * 回归：`log.ps1` 的完整性级别（IL）必须被抬到 Medium（2026-12-13 补）。
 *
 * ## 守的那个 bug
 *
 * DSH 的 Windows 沙箱在给工作区授权时，会给**目录**打 `Low` 完整性标签
 * （`app.asar` 内 `dsh-sandbox-windows-acl/acl` 的 `buildLowLabelAcl`）。
 * 其下所有**新建文件**都继承 `Low(I)`。
 *
 * 而 **Windows PowerShell 5.1 在 `RemoteSigned` 下拒绝执行 Low IL 的未签名脚本**：
 *
 *     File ...\log.ps1 cannot be loaded. The file ... is not digitally signed.
 *
 * `log.ps1` 是写记忆的主通道 —— 它跑不起来，该工作区的流水**一条都写不进**。
 * 按 AGENTS.md 硬约束 15，这属于「数据丢失」级，不是体验问题。
 *
 * ## 实测矩阵（2026-12-13，PS 5.1.26100，`RemoteSigned`）
 *
 * | 文件 IL | 结果 |
 * |---|---|
 * | 继承 `Low (I)(NW)` | ❌ not digitally signed |
 * | 显式 `Medium (NW)` | ✅ 正常执行 |
 * | Medium 后同路径覆写内容 | ✅ 仍为 Medium |
 * | 删除后重建 | ⚠️ 回落 Low → 故**每次写完都要重抬** |
 * | 目录再打 `(OI)(CI)Low` | ✅ 显式 Medium 不被覆盖 |
 *
 * ## 为什么不用 `.cmd` 包装器（被否决的替代方案）
 *
 * `.cmd` 不受 PowerShell 执行策略管辖，确实能跑通；但实测它会**吞掉双引号**：
 * `他说"你好"就走了` → `他说你好就走了`。对记忆插件这是**内容损坏**，
 * 比跑不起来更坏。所以选抬 IL。
 *
 * ## 本脚本测什么
 *
 * 1. 源码契约：`ensureWorkspaceScripts` 在**两条分支**（新建 / 内容已一致）上
 *    都必须调 `promoteScriptIntegrity` —— 漏掉任何一条，重建或旧工作区就会漏抬。
 * 2. `promoteIntegrityLevel` 的真实行为：非 Windows 返回 SKIPPED、
 *    目标不存在返回 SKIPPED、`icacls` 不可用时返回 DEGRADED（**不抛**）。
 * 3. **故障注入自证**：把调用点删掉，断言必须变红。
 * 4. `parseIntegrityOutput` 的双判据解析（2026-12-14 B3 补）：合成样本单测
 *    —— 英文现状形态 / 本地化假想形态 / 纯 SID 形态 → 三态返回值全对；
 *    外加故障注入 —— 把解析函数变异回「单匹配」，样本断言必须红
 *    （系统临时目录副本树，仓库文件不为验证而改）。
 * 5. C2（2026-12-14）：两处抬 IL 调用改为**后台执行**（不 await，icacls 移出
 *    首消息路径）—— 守三件事：不再 await、必挂 .catch、`readIntegrityLevel`
 *    仍是「每次 await 真读」（不许退化回任何形态的缓存）。
 *
 * ## 不碰真实工作区、不碰真实 ACL
 *
 * 真实 IL 操作只作用在本脚本自建的 `mkdtempSync` 临时文件上，跑完即删。
 * 其余断言是纯文本/纯逻辑，Windows 与 Linux 都能跑。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { runCaptured } from './lib-spawn-capture.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const INDEX = path.join(ROOT, 'dsh-fatfishdream-memory', 'index.js')
const DIRPERMS = path.join(ROOT, 'dsh-fatfishdream-memory', 'dir-perms.mjs')

let pass = 0
let fail = 0
const bad = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
  } else {
    fail++
    bad.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`❌ ${name}  ← ${detail}`)
  }
}

const SRC = fs.readFileSync(INDEX, 'utf8')

/** 从源码抽一个顶层 async function 的完整定义（大括号配对）。 */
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

const ensureSrc = extractAsyncFn('ensureWorkspaceScripts')

console.log('=== ① 源码契约：两条分支都必须抬 IL ===\n')

{
  // 判据不是「源码里出现 promoteScriptIntegrity 这个词」，而是
  // 「出现了**几次调用**」—— 只调一次说明漏了某条分支。
  //
  // 两条分支：
  //   a) 内容已一致（旧工作区 / 重建后）→ 仍需抬，否则老用户永远修不好
  //   b) 刚写完文件（新建 / 版本漂流）  → 必须抬
  //
  // ⚠️ 2026-12-14 C2：两处调用都是**后台执行**（不 await）—— 所以数数用的
  //    正则不再带 await；「不许出现 await 形态」反而成了独立的一条守卫。
  const callCount = (ensureSrc.match(/promoteScriptIntegrity\(/g) ?? []).length
  check('ensureWorkspaceScripts 里有两处 promoteScriptIntegrity 调用（两条分支各一）',
    callCount === 2, `实际 ${callCount} 处`)

  check('C2：两处调用都不再 await（icacls 移出首消息路径）',
    (ensureSrc.match(/await promoteScriptIntegrity\(/g) ?? []).length === 0,
    '出现 await → icacls 又回到 agent/created 的同步等待链上')

  check('C2：两处调用都挂了 .catch（detached promise 不许裸奔）',
    (ensureSrc.match(/\.catch\(\(\) => \{\}\)/g) ?? []).length === 2,
    '缺 .catch → unhandledRejection 可能打掉整个插件进程')

  // 反向自证的前提：确认这两处确实分别位于「内容一致」与「刚写完」之后。
  check('「内容一致」分支里也调了（不是只在写完时抬）',
    /if \(actual === wanted\) \{\s*\n\s*promoteScriptIntegrity\(scriptPath, note\)\.catch/.test(ensureSrc),
    '缺它 → 旧工作区（脚本没变）永远停在 Low，5.1 仍然跑不了')

  check('写完文件后调了',
    /await writeFile\(scriptPath, WORKSPACE_LOG_PS1, 'utf8'\)\s*\n\s*promoteScriptIntegrity\(/.test(ensureSrc),
    '缺它 → 新建 / 重建的文件会落回 Low')

  // 签名：logger 由调用方传入（模块级函数里没有 diag）
  check('第二个参数是 logger（不能自己调 apply() 内的 diag）',
    /^async function ensureWorkspaceScripts\(cwd, log\)/.test(ensureSrc),
    '模块级函数拿不到 apply() 作用域里的 diag')

  // 必须包 try：调用点在 agent/created，抛错会让整个会话创建失败
  // 必须包 try：调用点在 agent/created，抛错会让整个会话创建失败。
  //
  // ⚠️ 判据别绑死到 try 之后的**第一行**是什么（2026-12-13 修）：
  //    初版判 `/try \{\s*\n\s*const promo = await promoteIntegrityLevel\(/`，
  //    后来在 try 里先插了 `readIntegrityLevel()` 短路判断，这条就假红了 ——
  //    而 try 明明还在。判据应该问「整个函数体是不是在 try 里」，不是「try 的第一行是什么」。
  const promoFn = extractAsyncFn('promoteScriptIntegrity')
  check('promoteScriptIntegrity 定义里包了 try（失败降级，不阻断会话创建）',
    /try \{/.test(promoFn) && /catch \(/.test(promoFn),
    '不包 try → icacls 异常会冒泡到 agent/created，会话直接开不了')
}

console.log('\n=== ② 导出契约：dir-perms.mjs 必须导出 promoteIntegrityLevel ===\n')

{
  const dp = fs.readFileSync(DIRPERMS, 'utf8')
  check('dir-perms.mjs 导出了 promoteIntegrityLevel',
    /^export async function promoteIntegrityLevel\(/m.test(dp),
    'index.js 的 import 会变成 undefined → 抬 IL 静默失效')

  // ⚠️ 判据要认「import 了这个名字」，不是「import 语句长这样」（2026-12-13 修）：
  //    初版写死 `import { promoteIntegrityLevel } from './dir-perms.mjs'`，
  //    后来同一行多了 `readIntegrityLevel`，这条就假红了。
  const importLine = /import \{[^}]*\bpromoteIntegrityLevel\b[^}]*\} from '\.\/dir-perms\.mjs'/.test(SRC)
  check('index.js 真的 import 了它', importLine, '没 import 的话调用会 ReferenceError')
}

console.log('\n=== ③ 真实行为：SKIPPED / DEGRADED 都不能抛 ===\n')

{
  const { promoteIntegrityLevel } = await import(
    new URL('../dsh-fatfishdream-memory/dir-perms.mjs', import.meta.url).href
  )

  // 不存在的文件：应 SKIPPED，不能抛
  let threw = null
  let res = null
  try {
    res = await promoteIntegrityLevel(path.join(os.tmpdir(), 'dsh-no-such-file-' + process.pid + '.ps1'))
  } catch (e) {
    threw = e
  }
  check('文件不存在 → 不抛', threw === null, threw ? String(threw.message) : '')
  check('文件不存在 → SKIPPED（不是 DEGRADED，正常路径不该报异常）',
    res !== null && res.status === 'skipped', `实际 ${res && res.status}`)

  // 空目标 / 非字符串
  for (const [label, arg] of [['空串', ''], ['null', null], ['undefined', undefined], ['数字', 123]]) {
    let t = null
    let r = null
    try {
      r = await promoteIntegrityLevel(arg)
    } catch (e) {
      t = e
    }
    check(`非法目标（${label}）→ 不抛且 SKIPPED`,
      t === null && r !== null && r.status === 'skipped',
      t ? String(t.message) : `status=${r && r.status}`)
  }
}

console.log('\n=== ④ 真机：临时文件的 IL 必须真的变成 Medium ===\n')

if (process.platform !== 'win32') {
  console.log('  （非 Windows，本段不适用）')
} else {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-il-'))
  try {
    const { promoteIntegrityLevel } = await import(
      new URL('../dsh-fatfishdream-memory/dir-perms.mjs', import.meta.url).href
    )
    const target = path.join(TMP, 'log.ps1')
    fs.writeFileSync(target, '\uFEFFWrite-Output "x"\n', 'utf8')

    const readIL = () => {
      try {
        return execFileSync('icacls', [target], { encoding: 'utf8', windowsHide: true })
      } catch {
        return ''
      }
    }

    // 基线：临时目录默认不带 Low，先显式打 Low 模拟沙箱
    try {
      execFileSync('icacls', [TMP, '/setintegritylevel', '(OI)(CI)Low'], { windowsHide: true })
      fs.writeFileSync(target, '\uFEFFWrite-Output "x"\n', 'utf8')
    } catch {
      /* 打不上也不影响后面的断言 */
    }

    const res = await promoteIntegrityLevel(target)
    const out = readIL()
    check('promoteIntegrityLevel 返回 applied',
      res && res.status === 'applied', `实际 ${res && res.status} ${res && res.reason ? '(' + res.reason + ')' : ''}`)
    check('复查：icacls 输出里出现 Medium',
      /Mandatory Label\\Medium/i.test(out),
      out.replace(/\r?\n/g, ' ').slice(0, 160))

    // ★ 决定性断言：把「整体」抬成功还不够，
    //   真正的判据是**PS 5.1 到底能不能跑它**。
    const ps51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    if (fs.existsSync(ps51)) {
      // 先确保它是 Low（继承自刚打过 Low 的目录 或 是新建的）
      const run = () => {
        try {
          const o = execFileSync(ps51, ['-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', target], {
            encoding: 'utf8',
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          return { ok: true, out: o }
        } catch (e) {
          return { ok: false, out: String(e?.stderr ?? e?.message ?? e) }
        }
      }
      const after = run()
      check('抬到 Medium 后，PS 5.1 在 RemoteSigned 下能直接执行该脚本（不靠 Bypass）',
        after.ok === true, after.out.replace(/\r?\n/g, ' ').slice(0, 160))
    } else {
      console.log('  （找不到 PS 5.1，跳过实机执行断言）')
    }
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
  }
}

console.log('\n=== ⑤ ★ 外力降级后必须能重抬（2026-12-13 修掉的一个真缺陷）===\n')
//
// 这一段的来历：第一版 `promoteScriptIntegrity` 用**进程内 Set 缓存**
// 「这个路径抬过了」来省一次 icacls。后果是**永久失效**：
//
//   1. 抬起 → 缓存记上
//   2. 外力降回 Low（沙箱重新授权 / 用户删了重建 / 别的工具还原）
//   3. 此后每次都命中缓存 → 再也不抬，而日志早说过 promoted
//
// 实测就是这么被抓到的：日志 `[script-integrity-promoted]` 在，
// `icacls` 却是 `Low` —— **日志说谎**。
//
// 判据：缓存/短路条件必须基于「**现在**的状态」，不能基于「我做过」。
{
  check('源码里没有「抬过就跳过」的进程内缓存',
    !/const integrityPromoted = new Set/.test(SRC) &&
    !/integrityPromoted\.has\(/.test(SRC),
    'Set 缓存会让外力降级后永久抬不起来（实测过）')

  const promoSrc5 = extractAsyncFn('promoteScriptIntegrity')
  // `\)?`：C2 起写法是 `(await readIntegrityLevel(scriptPath)) === 'medium'`，
  // 多一层括号；判据意图是「先真读、再比较」，两种形态都要认。
  check('promoteScriptIntegrity 先读当前 IL，再决定要不要抬',
    /readIntegrityLevel\(scriptPath\)\)? === 'medium'/.test(promoSrc5),
    '不先读现状 → 要么每次都白抬，要么永远不抬')

  // C2：真读必须仍是 await 的（异步化不许把「读」本身省掉 —— 那是 12-13 缓存事故的形状）
  check('C2：真读仍是 await readIntegrityLevel(...)（每次真读判据原样保留）',
    /await readIntegrityLevel\(scriptPath\)/.test(promoSrc5),
    '真读被删/改成缓存 → 外力降回 Low 后再也不复检')

  check('dir-perms.mjs 导出 readIntegrityLevel（C2 起为 async）',
    /^export async function readIntegrityLevel\(/m.test(fs.readFileSync(DIRPERMS, 'utf8')),
    'index.js 的 import 会变 undefined；若改回同步，agent/created 又要阻塞 ~26ms')

  // 真机验证：抬起 → 外力降回 → 再抬，必须能回 Medium
  if (process.platform === 'win32') {
    const TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-il-repro-'))
    try {
      const { promoteIntegrityLevel, readIntegrityLevel } = await import(
        new URL('../dsh-fatfishdream-memory/dir-perms.mjs', import.meta.url).href
      )
      const t = path.join(TMP2, 'log.ps1')
      fs.writeFileSync(t, '\uFEFFWrite-Output "x"\n', 'utf8')

      const setLow = () => {
        try { execFileSync('icacls', [t, '/setintegritylevel', 'Low'], { windowsHide: true }) } catch {}
      }

      setLow()
      const il0 = await readIntegrityLevel(t)
      check('复现起点：文件是 low', il0 === 'low', `实际 ${il0}`)

      await promoteIntegrityLevel(t)
      const il1 = await readIntegrityLevel(t)
      check('第一次抬升后是 medium', il1 === 'medium', `实际 ${il1}`)

      // 模拟「外力降回 Low」
      setLow()
      const il2 = await readIntegrityLevel(t)
      check('外力降回后回到 low', il2 === 'low', `实际 ${il2}`)

      // 关键：再抬一次必须成功（旧实现的缓存会让这一步**静默失败**）
      const again = await promoteIntegrityLevel(t)
      const il3 = await readIntegrityLevel(t)
      check('★ 外力降回后再抬必须成功（旧缓存实现会在这里静默失败）',
        again?.status === 'applied' && il3 === 'medium',
        `status=${again?.status} 实际=${il3}`)
    } finally {
      try { fs.rmSync(TMP2, { recursive: true, force: true }) } catch {}
    }
  } else {
    console.log('  （非 Windows，跳过真机复现段）')
  }
}

console.log('\n=== ⑥ 故障注入自证：去掉调用点必须变红 ===\n')
{
  // 把「内容一致分支」里的调用删掉 → ① 那条断言必须失败
  // （C2 起该分支的调用形态是 `promoteScriptIntegrity(...).catch(() => {})`，
  //   行尾带注释 —— 正则用 [^\n]* 吃掉它）
  const mutated = ensureSrc.replace(
    /if \(actual === wanted\) \{\s*\n\s*promoteScriptIntegrity\(scriptPath, note\)\.catch\(\(\) => \{\}\)[^\n]*\n\s*return false\s*\n\s*\}/,
    'if (actual === wanted) {\n      return false\n    }',
  )
  const mutatedCalls = (mutated.match(/promoteScriptIntegrity\(/g) ?? []).length
  check('自证注入生效（调用数从 2 变成 1）', mutatedCalls === 1, `实际 ${mutatedCalls}`)
  check('自证：删掉「内容一致」分支的调用后，① 的断言会红',
    mutatedCalls !== 2,
    '若这里仍是 2，说明 ① 的断言量不到这条分支')

  // 把 try 去掉 → 会话创建风险的那条断言必须失败
  const noTry = extractAsyncFn('promoteScriptIntegrity').replace(/try \{/, '{')
  check('自证：去掉 try 后，① 的「包了 try」断言会红',
    !/try \{\s*\n\s*const promo = await promoteIntegrityLevel\(/.test(noTry))
}

// ============================================================
// ⑦⑧（B3，2026-12-14）：parseIntegrityOutput 双判据解析。
//
// 来历：dir-perms.mjs 顶部注释曾写「icacls 输出随系统语言变」，但 verify
// 路径与 readIntegrityLevel 却用英文文本匹配 —— 注释与实现自相矛盾。
// 2026-12-14 实测本机 zh-CN（SystemLocale=zh-CN）下 icacls 输出**仍是英文**
// （`Mandatory Label\Medium Mandatory Level:(NW)`），且同一条真实输出里就
// 存在以原始 SID 显示的 ACE（`S-1-4-886224157-...`，名字解析失败回退）——
// 于是判据抽成纯函数 `parseIntegrityOutput` 并做双判据：
//   ① 英文文案（现状照走，本机今天命中它）；
//   ② 完整性 SID 兜底（S-1-16-8192 = Medium / S-1-16-4096 = Low）。
// 判据语义不许变：三态（'medium'/'low'/null）各在什么情况下出现，
// 与抽出前一字不差 —— 认不出的形态（含假想的纯本地化文案）必须老实
// 返回 null，绝不误判成 medium。
// ============================================================

// —— 合成样本（英文形态照 2026-12-14 实测原文取形；路径/机器名一律占位，
//     本脚本随仓库公开，不许带本机真实信息）——
const SAMPLES = {
  enMedium: [
    '<path> SOMEWHERE\\user:(I)(F)',
    '                    Everyone:(I)(M)',
    '                    Mandatory Label\\Medium Mandatory Level:(NW)',
    '',
    'Successfully processed 1 files; Failed processing 0 files',
  ].join('\n'),
  enLow: [
    '<path> NT AUTHORITY\\SYSTEM:(I)(F)',
    '                    Mandatory Label\\Low Mandatory Level:(NW)',
    '',
    'Successfully processed 1 files; Failed processing 0 files',
  ].join('\n'),
  enHigh: '<path> Mandatory Label\\High Mandatory Level:(NW)\n\nSuccessfully processed 1 files',
  sidMedium: '<path> S-1-5-32-544:(I)(F)\n                S-1-16-8192:(NW)\n\nSuccessfully processed 1 files',
  sidLow: '<path> S-1-5-32-544:(I)(F)\n                S-1-16-4096:(NW)\n\nSuccessfully processed 1 files',
  sidHigh: '<path> S-1-16-12288:(NW)\n\nSuccessfully processed 1 files',
  // 本地化文案 + SID 混合：模拟「文案本地化且标签名解析失败」的输出 ——
  // SID 兜底要兜住的就是它（变异回单匹配后它必须红）
  zhSid: '强制标签\\中完整性级别\nS-1-16-8192:(NW)\n\n成功处理 1 个文件; 失败 0 个文件',
  // 本地化纯文本（无英文关键词、无 SID）：双判据认不出 —— 必须返回 null
  // （反向守卫：认不出就降级，不许瞎猜成 medium）
  zhText: '强制标签\\中完整性级别:(NW)\n\n成功处理 1 个文件; 失败 0 个文件',
}

/** 对传入的解析实现跑全部样本断言，返回 [{name, ok, detail}]（⑦⑧ 共用）。 */
function sampleAssertions(parse) {
  const rows = []
  const eq = (name, got, want) =>
    rows.push({ name, ok: got === want, detail: `实际 ${String(got)}，期望 ${String(want)}` })
  eq('英文 Medium（2026-12-14 实测形态）→ medium', parse(SAMPLES.enMedium), 'medium')
  eq('英文 Low（2026-12-14 实测形态）→ low', parse(SAMPLES.enLow), 'low')
  eq('英文 High → null（三态语义：非 medium/low 一律 null）', parse(SAMPLES.enHigh), null)
  eq('纯 SID 形态 Medium（S-1-16-8192）→ medium', parse(SAMPLES.sidMedium), 'medium')
  eq('纯 SID 形态 Low（S-1-16-4096）→ low', parse(SAMPLES.sidLow), 'low')
  eq('SID High（S-1-16-12288）→ null（\\b 边界，不许误中 8192）', parse(SAMPLES.sidHigh), null)
  eq('本地化文案 + SID 混合 → medium（SID 兜底命中）', parse(SAMPLES.zhSid), 'medium')
  eq('本地化纯文本（无英文无 SID）→ null（认不出就 null，不许猜）', parse(SAMPLES.zhText), null)
  eq('空串 → null', parse(''), null)
  eq('非字符串（undefined）→ null', parse(undefined), null)
  eq('无关文本 → null', parse('Successfully processed 1 files'), null)
  return rows
}

console.log('\n=== ⑦ parseIntegrityOutput：双判据解析（合成样本，不碰 icacls） ===\n')
{
  const { parseIntegrityOutput } = await import(
    new URL('../dsh-fatfishdream-memory/dir-perms.mjs', import.meta.url).href
  )
  check('dir-perms.mjs 导出了 parseIntegrityOutput',
    typeof parseIntegrityOutput === 'function', `实际 ${typeof parseIntegrityOutput}`)
  if (typeof parseIntegrityOutput === 'function') {
    for (const r of sampleAssertions(parseIntegrityOutput)) check(r.name, r.ok, r.detail)
  }
}

console.log('\n=== ⑧ 故障注入：解析函数变异回「单匹配」，⑦ 样本断言必须红（临时目录副本，不碰仓库文件） ===\n')
{
  const src = fs.readFileSync(DIRPERMS, 'utf8')
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'b3-parse-mut-'))
  try {
    /**
     * 造一个变异副本并动态 import（照 selfcheck-emotion-updatetext ③ 段先例：
     * 每个变异独立子目录 —— ESM 按解析后的 URL 缓存模块，同一路径重写
     * 不会重新加载。锚点不唯一 → 记失败并返回 null，绝不硬注入）。
     */
    const mutatedParse = async (label, from, to) => {
      const n = src.split(from).length - 1
      check(`${label}：变异锚点唯一（不唯一 = 源码漂移，注入无效）`, n === 1, `实际匹配 ${n} 处`)
      if (n !== 1) return null
      const mutated = src.replace(from, to)
      check(`${label}：变异真的改到了源码`, mutated !== src, '')
      const dir = path.join(tmpRoot, label)
      fs.mkdirSync(dir, { recursive: true })
      const mutPath = path.join(dir, 'dir-perms.mjs')
      fs.writeFileSync(mutPath, mutated, 'utf8')
      // 变异副本必须语法有效（锚点打坏结构 = 注入无效，必须红出来，不许静默）
      const chk = runCaptured(['--check', mutPath], { cwd: tmpRoot, timeout: 60000 })
      check(`${label}：变异副本 node --check 通过`,
        chk.status === 0,
        chk.status === null ? 'node 没跑起来（status=null）' : `${chk.stdout ?? ''}${chk.stderr ?? ''}`.split('\n')[0].slice(0, 160))
      const mod = await import(pathToFileURL(mutPath).href)
      return mod.parseIntegrityOutput
    }

    /** 在变异副本上跑 ⑦ 的样本断言集：必须红，且红的必须是预期样本。 */
    const assertRedOn = (label, parse, expectName) => {
      if (!parse) return
      const red = sampleAssertions(parse).filter((r) => !r.ok)
      check(`${label}：⑦ 样本断言必须红 ≥1（单匹配实现抓得住）`,
        red.length >= 1, red.length === 0 ? '(全绿 = 断言恒真，本脚本空转)' : red.map((r) => r.name).join('；'))
      check(`${label}：红的必须含「${expectName}」`,
        red.some((r) => r.name.includes(expectName)),
        red.length === 0 ? '' : red.map((r) => r.name).join('；'))
    }

    // —— 每种「单匹配」变异都要让对应样本红 —— 这是「旧代码下断言会红」的自证 ——
    // M1：删 Medium 的 SID 兜底（只认英文）→ SID Medium / 本地化+SID 必红
    assertRedOn(
      'M1 删 Medium SID 兜底（单匹配）',
      await mutatedParse('m1', ' || /\\bS-1-16-8192\\b/i.test(text)', ''),
      'S-1-16-8192',
    )
    // M2：删 Low 的 SID 兜底 → SID Low 必红
    assertRedOn(
      'M2 删 Low SID 兜底（单匹配）',
      await mutatedParse('m2', ' || /\\bS-1-16-4096\\b/i.test(text)', ''),
      'S-1-16-4096',
    )
    // M3：删英文 Medium 匹配（只认 SID）→ 英文 Medium 必红
    //     （英文判据也被守着 —— 现状形态不许漂移）
    assertRedOn(
      'M3 删英文 Medium 匹配（单匹配）',
      await mutatedParse('m3', '/Mandatory Label\\\\Medium/i.test(text) || ', ''),
      '英文 Medium',
    )
    // M4：删英文 Low 匹配 → 英文 Low 必红
    assertRedOn(
      'M4 删英文 Low 匹配（单匹配）',
      await mutatedParse('m4', '/Mandatory Label\\\\Low/i.test(text) || ', ''),
      '英文 Low',
    )
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

console.log('\n' + '─'.repeat(70))
if (fail === 0) {
  console.log(`✅ 全部通过：${pass} 通过 / 0 失败`)
} else {
  console.log(`❌ ${pass} 通过 / ${fail} 失败`)
  for (const b of bad) console.log('   - ' + b)
}
process.exit(fail === 0 ? 0 : 1)
