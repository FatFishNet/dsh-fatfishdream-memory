/**
 * 回归：B10 —— 注入兜底长命令发 UTF-8 字节；usageLines 与 /log 契约一致。
 *
 * 为什么要有这条防线：
 *   1. 两处兜底长命令（POLICY_TEMPLATE 的「脚本不存在时」powershell 代码块、
 *      finishInjection/usageLines 的兜底命令）原来都把 `ConvertTo-Json` 的
 *      字符串结果直接传给 `-Body`。Windows PowerShell 5.1 会按 ANSI 编码字符串，
 *      中文变 `?`，中文 topic 还会被白名单 400 拒收（见 WORKSPACE_LOG_PS1 的注释）。
 *      修法与主脚本一致：`-Body ([System.Text.Encoding]::UTF8.GetBytes(...))`。
 *   2. `usageLines` 自己写「summary、topic 必带」，与相邻的「由脚本和服务端补」、
 *      `/log` 路由的 `topic ?? '开发日志'` / `summary-derived`、
 *      生成的 `log.ps1`（只有 text + 可选 topic）三处同时矛盾，
 *      会把模型推向「先想 topic/summary 再拼参数」的高决策成本老路。
 *
 * 判据：从真实 index.js 源码抽取并求值 POLICY_TEMPLATE / usageLines，
 * 对抽出的命令本体做断言（**不**对整份源码做正则，避免命中注释里的旧文案）；
 * 并在本机有 PowerShell 时，用 stub 过的 Invoke-RestMethod 真跑两处命令，
 * 验证 5.1 / 7 下 `-Body` 拿到的是 System.Byte[] 且中文 UTF-8 不丢。
 *
 * 用法：node _dbpreview/selfcheck-audit-b10-fallback-utf8.mjs
 * 失败非零退出。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IDX = path.join(REPO, 'dsh-fatfishdream-memory', 'index.js')
const SRC = fs.readFileSync(IDX, 'utf8')

let pass = 0
let fail = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ✅ ${name}`)
  } else {
    fail++
    failures.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`)
  }
}

/** 从源码抽出顶层模板字符串常量并求值（模板体内无 ${} 插值）。 */
function extractTemplate(name) {
  const marker = `const ${name} = `
  const at = SRC.indexOf(marker)
  if (at < 0) throw new Error(`找不到 ${marker}`)
  const start = at + marker.length
  let i = start + 1
  while (i < SRC.length) {
    if (SRC[i] === '\\') { i += 2; continue }
    if (SRC[i] === '`') return eval(SRC.slice(start, i + 1))
    i++
  }
  throw new Error(`找不到 ${name} 的收尾反引号`)
}

console.log('=== ① 从真实源码抽取两处兜底长命令 ===\n')

let tpl = ''
let tplCmd = ''
let usageText = ''
let usageCmd = ''
try {
  tpl = extractTemplate('POLICY_TEMPLATE')
  const fencePos = tpl.indexOf('**脚本不存在时**')
  const m = tpl.slice(fencePos).match(/```powershell\r?\n([\s\S]*?)```/)
  tplCmd = m ? m[1].trim() : ''
  check('POLICY_TEMPLATE 中能定位「脚本不存在时」powershell 代码块', tplCmd.length > 0)
} catch (e) {
  check('POLICY_TEMPLATE 抽取成功', false, String(e?.message ?? e))
}

try {
  const start = SRC.indexOf('const usageLines = dbMode')
  const end = SRC.indexOf('parts.push(`## 记忆使用说明', start)
  if (start < 0 || end < 0 || end <= start) throw new Error('找不到 usageLines 区块')
  const usageLines = new Function(
    'dbMode', 'scopeHint', 'projectName',
    `${SRC.slice(start, end)}; return usageLines`,
  )(true, 'dsh-fatfishdream-memory', 'dsh-fatfishdream-memory')
  usageText = usageLines.join('\n')
  const cm = usageText.match(/`(Invoke-RestMethod[^`]*)`/)
  usageCmd = cm ? cm[1] : ''
  check('usageLines(dbMode=true) 中能抽到反引号包裹的兜底长命令', usageCmd.length > 0)
} catch (e) {
  check('usageLines 求值成功', false, String(e?.message ?? e))
}

console.log('\n=== ② 两处兜底命令必须发 UTF-8 字节（不得把字符串直接给 -Body）===\n')

for (const [label, cmd] of [['POLICY_TEMPLATE 兜底', tplCmd], ['usageLines 兜底', usageCmd]]) {
  const bodyMatches = [...cmd.matchAll(/-Body\b/g)]
  check(`${label}：-Body 只出现一次`, bodyMatches.length === 1, `出现 ${bodyMatches.length} 次`)
  check(`${label}：包含 [System.Text.Encoding]::UTF8.GetBytes`,
    cmd.includes('[System.Text.Encoding]::UTF8.GetBytes'))
  check(`${label}：-Body 直接接 UTF8.GetBytes(`,
    /-Body\s*\(\s*\[System\.Text\.Encoding\]::UTF8\.GetBytes\(/.test(cmd))
  check(`${label}：UTF8.GetBytes 包住 (... | ConvertTo-Json)`,
    /UTF8\.GetBytes\(\([\s\S]*?\|\s*ConvertTo-Json\)\)/.test(cmd))
  check(`${label}：不再是旧形态 -Body (@{...} | ConvertTo-Json)`,
    !/-Body\s*\(\s*@\{/.test(cmd) && !/-Body\s*\(\s*\$body\s*\|/.test(cmd))
  check(`${label}：Content-Type 声明 charset=utf-8`,
    /-ContentType\s+'application\/json;\s*charset=utf-8'/.test(cmd))
  check(`${label}：URL 仍是 DSH_WEB_URL + /api/dsh-memory/log`,
    cmd.includes('$env:DSH_WEB_URL/api/dsh-memory/log'))
  check(`${label}：cwd 仍带 (Get-Location).Path`,
    /cwd\s*=\s*\(Get-Location\)\.Path/.test(cmd))
  check(`${label}：sessionId 仍带 $env:DSH_SESSION_ID`,
    /sessionId\s*=\s*\$env:DSH_SESSION_ID/.test(cmd))
  const open = (cmd.match(/\(/g) || []).length
  const close = (cmd.match(/\)/g) || []).length
  check(`${label}：括号配平（${open} / ${close}）`, open === close)
}

console.log('\n=== ③ usageLines 文案与 /log、log.ps1 契约一致 ===\n')

check('usageLines 不再含「summary、topic 必带」',
  !usageText.includes('summary、topic 必带') && !/summary[、,]\s*topic\s*必带/.test(usageText))
check('usageLines：topic 传了才受 14 类约束',
  /topic\s*传了必须是\s*14\s*类之一（写错会被拒收）/.test(usageText))
check('usageLines：summary、topic 不传由脚本/服务端补',
  /summary、topic\s*不传由脚本\/服务端补/.test(usageText))
check('usageLines：仍明说 topic / summary 由脚本和服务端补',
  usageText.includes('cwd / sessionId / topic / summary 全部由脚本和服务端补'))

// 按实际源码断言「可省」的语义，而不是凭感觉改文案
const logRoute = SRC.slice(SRC.indexOf("'/api/dsh-memory/log'"))
check('/log 路由：topic 缺省补「开发日志」',
  /const topicFinal = topic \?\? '开发日志'/.test(logRoute))
check('/log 路由：summary 缺省从正文截取（summary-derived）',
  /diag\('summary-derived'/.test(logRoute))
const ps1 = extractTemplate('WORKSPACE_LOG_PS1')
const paramBlock = ps1.slice(ps1.indexOf('param('), ps1.indexOf(')\n#', ps1.indexOf('param(')) + 1)
check('log.ps1：只有必填 $Text 与可选 $Topic，没有 $Summary',
  /\[Parameter\(Position = 0, Mandatory = \$true\)\]\[string\]\$Text/.test(paramBlock) &&
  /\[Parameter\(Position = 1\)\]\[string\]\$Topic/.test(paramBlock) &&
  !/\$Summary\b/.test(paramBlock))

console.log('\n=== ④ 保留原有关键文案（不因 B10 误删）===\n')

for (const [name, needle] of [
  ['写流水标题', '## 写流水：一行命令（2026-11-18 起）'],
  ['工作区脚本短命令', '& .\\.dsh-fatfishdream-memory\\log.ps1 "一句话结论"'],
  ['兜底命令触发条件', '**脚本不存在时**（新工作区首次对话可能还没生成）才退回长命令：'],
  ['cwd 必带理由', 'cwd 会写错项目'],
  ['sessionId 必带理由', 'sessionId 会被误判'],
  ['禁止正文写标记', '**不要在回复正文里写标记**'],
  ['标记退化语法', '<!--mem-log topic=… summary=… keywords=…'],
  ['14 类分类约束', '14 类之一'],
  ['只写流水、GUI 维护规则画像', '只写流水 —— 规则与画像由用户在 GUI 维护，**不要写**。'],
  ['不碰 memory.db 禁令', '**绝不能** write / edit / pwsh 碰 memory.db'],
  ['查记忆标题', '## 查记忆：用 pwsh 请求本机接口（注入里没有正文）'],
  ['scope 必带', 'scope 必带（否则 400）'],
  ['摘要字段 excerpt', '摘要字段是 `excerpt`（不是 summary）'],
  ['情绪与流水并行', '情绪与流水**并行记录，互不替代**'],
]) {
  check(`usageLines 保留「${name}」`, usageText.includes(needle))
}
check('POLICY_TEMPLATE 保留一行命令主通道',
  tpl.includes('& .\\.dsh-fatfishdream-memory\\log.ps1 "一句话结论"'))
check('POLICY_TEMPLATE 保留 topic/summary 可省契约',
  tpl.includes('**可省** —— 不传自动补「开发日志」') &&
  tpl.includes('**可省** —— 不传从正文截取'))

console.log('\n=== ⑤ 真实 PowerShell 执行（5.1 / 7 下 -Body 为 UTF-8 字节）===\n')

const SHELLS = ['powershell.exe', 'pwsh'].filter((exe) => {
  const probe = spawnSync(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
    encoding: 'utf8', timeout: 15000,
  })
  return !probe.error && probe.status === 0
})

if (SHELLS.length === 0) {
  console.log('  ⚠️ 本机无可用 PowerShell，跳过实跑（静态断言仍已执行）')
} else {
  // 不发起任何 HTTP 请求：用 stub 拦住 Invoke-RestMethod，把 -Body 的类型与
  // UTF-8 解码后的 JSON 以 base64 打印（避免控制台代码页把中文变成 ? 干扰判据）。
  const stub = [
    'function Invoke-RestMethod {',
    '  param([string]$Uri, [string]$Method, [string]$ContentType, [object]$Body)',
    '  $b = [byte[]]$Body',
    '  $s = [System.Text.Encoding]::UTF8.GetString($b)',
    "  Write-Output ('RESULT|' + $b.GetType().FullName + '|' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($s)))",
    '}',
    '',
  ].join('\n')
  const expect = {
    'POLICY_TEMPLATE 兜底': ['正文', '开发日志', '≤35 字概述', '词A｜词B'],
    'usageLines 兜底': ['本轮正文'],
  }
  const bodies = { 'POLICY_TEMPLATE 兜底': tplCmd, 'usageLines 兜底': usageCmd }
  const tmpFiles = []
  try {
    for (const [label, cmd] of Object.entries(bodies)) {
      if (!cmd) continue
      const file = path.join(os.tmpdir(), `b10-fallback-${label.startsWith('POLICY') ? 'tpl' : 'usage'}-${process.pid}.ps1`)
      // PS 5.1 要求 .ps1 UTF-8 带 BOM，否则中文注释/字面量按 ANSI 解码
      fs.writeFileSync(file, '\uFEFF' + stub + cmd.replace(/`\r?\n/g, '`\n') + '\n', 'utf8')
      tmpFiles.push(file)
      for (const exe of SHELLS) {
        const r = spawnSync(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], {
          encoding: 'utf8', timeout: 30000,
        })
        const line = (r.stdout || '').split(/\r?\n/).find((x) => x.startsWith('RESULT|')) || ''
        const parts = line.trim().split('|')
        const json = parts[2] ? Buffer.from(parts[2], 'base64').toString('utf8') : ''
        const ok = !r.error && r.status === 0 &&
          parts[1] === 'System.Byte[]' &&
          expect[label].every((s) => json.includes(s)) &&
          !json.includes('\uFFFD') && !/"[^"]*\?[^"]*"/.test(json)
        check(`${label} @ ${exe}：byte[] 且中文不丢`, ok,
          ok ? '' : `exit=${r.status} type=${parts[1]} json=${JSON.stringify(json.slice(0, 160))} err=${(r.stderr || '').trim().slice(0, 120)}`)
      }
    }
  } finally {
    for (const f of tmpFiles) fs.rmSync(f, { force: true })
  }
}

console.log('\n' + '─'.repeat(70))
console.log(`结果：PASS=${pass} FAIL=${fail}`)
if (fail > 0) {
  console.log('失败项：')
  for (const f of failures) console.log(`  · ${f}`)
  process.exit(1)
}
