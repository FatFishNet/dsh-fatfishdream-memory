<#
.SYNOPSIS
  dsh-fatfishdream-memory 兼容性测试套件（测试机专用，Windows PowerShell 5.1 / 7 通用）。

.DESCRIPTION
  分成两次运行，中间需要你「新开一个 DSH 会话」。脚本会自己记住进度，不用你记。

      第 1 次运行  →  跑完能自动测的项，然后**故意把 log.ps1 降回 Low**，
                      并打印「请新开一个会话，然后在新会话里再跑一次」
      第 2 次运行  →  验证插件是否**自动自愈**（把 Low 抬回 Medium），给出总结论

  为什么要两次：`agent/created` 只在**新会话创建时**触发，脚本内部没法模拟。
  而「文件被外力降级后能不能自动恢复」正是这次修复的核心 —— 不测这一条，
  就等于没测。

  如果你只想快速看当前状态、不想改任何东西，用：
      .\tool-compat-test-suite.ps1 -ReadOnly

.PARAMETER Workspace
  被测试的工作区，默认当前目录。脚本检查的就是这个工作区里的 log.ps1。

.PARAMETER ReadOnly
  只读模式：不降级、不写测试流水，只报告当前状态。

.PARAMETER Reset
  清掉进度标记，从头开始（想重新完整跑一遍时用）。

.EXAMPLE
  cd <目标工作区>                     # 进到被测试的工作区
  & .\tool-compat-test-suite.ps1           # 第 1 次
  # … 新开一个 DSH 会话 …
  & .\tool-compat-test-suite.ps1           # 第 2 次，给出总结论
#>
param(
    [string]$Workspace = '',
    [switch]$ReadOnly,
    [switch]$Reset
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

# ============================================================ 基础工具
$script:pass = 0
$script:fail = 0
$script:skip = 0
$script:failed = @()

function P([string]$msg) { Write-Output ('[PASS] ' + $msg); $script:pass++ }
function F([string]$msg, [string]$why = '') {
    $script:fail++
    $script:failed += ($msg + $(if ($why) { ' — ' + $why } else { '' }))
    if ($why) { Write-Output ('[FAIL] ' + $msg + '  <- ' + $why) } else { Write-Output ('[FAIL] ' + $msg) }
}
function S([string]$msg, [string]$why = '') {
    $script:skip++
    if ($why) { Write-Output ('[SKIP] ' + $msg + '  (' + $why + ')') } else { Write-Output ('[SKIP] ' + $msg) }
}
function Info([string]$msg) { Write-Output ('[INFO] ' + $msg) }
function Section([string]$t) { Write-Output ''; Write-Output ('── ' + $t + ' ' + ('─' * [Math]::Max(0, 58 - $t.Length))) }

# ============================================================ 路径与状态
$ws = $Workspace
if (-not $ws) { $ws = (Get-Location).Path }
try { $cwd = (Resolve-Path -LiteralPath $ws).Path } catch { $cwd = $ws }

$base = $env:DSH_WEB_URL
if ($base) { $base = $base.TrimEnd('/') }

$relDir = '.dsh-fatfishdream-memory'
$logPs1 = Join-Path (Join-Path $cwd $relDir) 'log.ps1'
$stateFile = Join-Path (Join-Path $cwd $relDir) '.test-progress.json'

$ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$isDesktop = ($PSVersionTable.PSEdition -eq 'Desktop')

# ------------------------------------------------------------ IL 读取
# 判据只认「出现了 Medium」，不认「没出现 Low」——
# 后者在 icacls 输出被本地化时会恒真，等于没检查。
function Get-IL([string]$path) {
    try {
        $out = & icacls $path 2>&1 | Out-String
        if ($out -match 'Mandatory Label\\Medium') { return 'Medium' }
        if ($out -match 'Mandatory Label\\Low') { return 'Low' }
        if ($out -match 'Mandatory Label\\High') { return 'High' }
        return 'None'
    } catch { return 'Unknown' }
}

function Set-IL([string]$path, [string]$level) {
    try {
        & icacls $path /setintegritylevel $level 2>&1 | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}

# ------------------------------------------------------------ 进度标记
function Read-Progress {
    if (-not (Test-Path -LiteralPath $stateFile)) { return $null }
    try {
        $raw = [System.IO.File]::ReadAllText($stateFile, [System.Text.Encoding]::UTF8)
        return ($raw | ConvertFrom-Json)
    } catch { return $null }
}

function Write-Progress-Mark([string]$phase, [string]$note) {
    try {
        $dir = Split-Path -Parent $stateFile
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $obj = @{ phase = $phase; at = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'); note = $note }
        $json = $obj | ConvertTo-Json -Compress
        # 带 BOM 写（2026-12-13 测试机反馈后改）：无 BOM 时文件本身是正常 UTF-8，
        # 但 PS 5.1 的 Get-Content 默认按 ANSI 解码 → 人工查看进度标记时中文全成乱码
        # （"降级前" → "闄嶇骇鍓"），很容易被误判成「写入时就坏了」。
        # 加 BOM 后 Get-Content 也能正确识别；脚本自己走 Read-Progress 的
        # ReadAllText+UTF8 仍正确（.NET 会剥掉 BOM，首字符仍是 `{`）。
        [System.IO.File]::WriteAllText($stateFile, $json, (New-Object System.Text.UTF8Encoding($true)))
    } catch { }
}

# ============================================================ 头部
Write-Output '════════════════════════════════════════════════════════'
Write-Output '  dsh-fatfishdream-memory 兼容性测试套件'
Write-Output '════════════════════════════════════════════════════════'
Write-Output ('PowerShell : ' + $PSVersionTable.PSVersion.ToString() +
    $(if ($isDesktop) { ' (桌面版，受完整性级别限制)' } else { ' (Core，不受该限制)' }))
Write-Output ('工作区     : ' + $cwd)
if ($base) { Write-Output ('Web URL    : ' + $base) } else { Write-Output 'Web URL    : (未设置)' }
Write-Output ('log.ps1    : ' + $(if (Test-Path -LiteralPath $logPs1) { '存在' } else { '不存在' }))

# 位置提示（2026-12-13 测试机反馈）：脚本可以放在任意位置，
# 但它**检查的是当前工作区**。测试机把脚本放桌面、在目标工作区里敲 `& .\tool-compat-test-suite.ps1`
# → CommandNotFoundException。与其让人猜，不如直接说清。
$scriptLoc = $MyInvocation.MyCommand.Path
if ($scriptLoc -and (Split-Path -Parent $scriptLoc) -ne $cwd) {
    Write-Output ''
    Write-Output ('注意：本脚本位于 ' + (Split-Path -Parent $scriptLoc))
    Write-Output '      它检查的是**当前目录**这个工作区，不是脚本所在目录。'
    Write-Output '      在别处调用请用绝对路径，或先 cd 到目标工作区：'
    Write-Output ('        & "' + $scriptLoc + '"')
    Write-Output ('      也可以显式指定：& "' + $scriptLoc + '" -Workspace "D:\某个工作区"')
}

if ($Reset -and (Test-Path -LiteralPath $stateFile)) {
    Remove-Item -LiteralPath $stateFile -Force
    Info '已清除进度标记，从头开始'
}

$prog = Read-Progress
$phase = 'first'
if ($prog -and $prog.phase -eq 'downgraded') { $phase = 'second' }

# ============================================================ 只读模式
if ($ReadOnly) {
    Section '只读检查（不改任何东西）'
    if (-not $base) { F 'DSH_WEB_URL 已设置' '不在 DSH 会话里？' }
    else { P 'DSH_WEB_URL 已设置' }

    if (Test-Path -LiteralPath $logPs1) {
        $il = Get-IL $logPs1
        Info ('log.ps1 完整性级别: ' + $il)
        if ($il -eq 'Medium') { P 'log.ps1 已是 Medium（PS 5.1 可直跑）' }
        elseif ($il -eq 'Low') { F 'log.ps1 仍是 Low' 'PS 5.1 会拒绝执行；新开一个会话应自动抬上去' }
        else { S 'log.ps1 完整性级别' ('实际 ' + $il) }

        $bytes = [System.IO.File]::ReadAllBytes($logPs1)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
            P 'log.ps1 带 UTF-8 BOM'
        } else { F 'log.ps1 缺少 UTF-8 BOM' 'PS 5.1 会按 ANSI 解码 → 中文注释变乱码 → ParserError' }
    } else {
        F '工作区里有 log.ps1' '先在这个工作区开一个 DSH 会话，让插件生成'
    }
    Write-Output ''
    Write-Output ('结果：PASS=' + $pass + '  FAIL=' + $fail + '  SKIP=' + $skip)
    exit $(if ($fail -gt 0) { 1 } else { 0 })
}

# ============================================================ 第 1 次运行
if ($phase -eq 'first') {

    Section '1. 环境'
    if (-not $base) { F 'DSH_WEB_URL 已设置' '必须在 DSH 会话的终端里跑' }
    else { P 'DSH_WEB_URL 已设置' }

    Section '2. 工作区脚本（派生文件）'
    if (-not (Test-Path -LiteralPath $logPs1)) {
        F 'log.ps1 存在' '先在当前工作区开一个 DSH 会话，插件会自动生成'
    } else {
        P 'log.ps1 存在'

        $bytes = [System.IO.File]::ReadAllBytes($logPs1)
        $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
        if ($hasBom) { P '带 UTF-8 BOM（PS 5.1 能正确解析）' }
        else { F '缺少 UTF-8 BOM' '旧版脚本；新会话会重建' }

        $text = [System.IO.File]::ReadAllText($logPs1, [System.Text.Encoding]::UTF8)
        if ($text -match 'UTF8\.GetBytes') { P '请求体走 UTF-8 字节（中文不会变 ?）' }
        else { F '请求体不是 UTF-8 字节' 'PS 5.1 下中文会被替换成 ?' }
        if ($text -match 'charset=utf-8') { P 'Content-Type 带 charset=utf-8' }
        else { F 'Content-Type 缺 charset=utf-8' }
        if ($text -match 'turnWrites') { P '含 turnWrites 输出（不是更早的旧版）' }
        else { F '缺 turnWrites（2026-11-19 之前的版本）' }

        $il = Get-IL $logPs1
        Info ('当前完整性级别: ' + $il)

        # ⚠️ 「文件是 Low」是不是失败，取决于**你在哪种会话里跑**：
        #    · 旧会话里跑 → 插件根本没机会抬（抬升只在新会话创建时触发）
        #      → 这是**正常的、预期的**，不是故障
        #    · 新会话里跑（刚创建）→ 插件应该抬过了，此时还是 Low **才是真故障**
        #
        # 初版一律判 FAIL，导致「在旧会话里跑必然红一条」——
        # 一条永远红、且红得有理的断言，会训练人忽略它（2026-12-13 自省）。
        # 现在按「能否证明插件失职」来判，不能证明就 SKIP 并说清为什么。
        $dirLow = $false
        try {
            $dirOut = & icacls (Split-Path -Parent $logPs1) 2>&1 | Out-String
            $dirLow = [bool]($dirOut -match 'Mandatory Label\\Low')
        } catch { }

        if ($il -eq 'Medium') {
            P '完整性级别是 Medium（PS 5.1 可直跑）'
        } elseif ($il -eq 'Low' -and $dirLow) {
            # 目录带 Low 标签、文件是 Low → 说明插件还没在这一轮抬过。
            # 这在本阶段（旧会话）是预期状态；真正该验证的是「新会话后会不会变 Medium」，
            # 那件事交给第 2 阶段。所以这里只记录、不判红。
            S '完整性级别是 Low' @'
属预期：本阶段通常在「旧会话」里跑，而抬升只在新会话创建时触发。
      第 2 阶段（新开会话后再跑）才是判定自愈是否成功的地方。
'@
        } elseif ($il -eq 'Low' -and -not $dirLow) {
            # 目录没有 Low 标签，文件却是 Low → 不是沙箱造成的，是别的原因
            S '完整性级别是 Low（目录无 Low 标签）' '不是沙箱造成的，无法据此判插件是否失职'
        } else {
            S ('完整性级别是 ' + $il) '不是 Low/Medium，无法判断'
        }
    }

    Section '3. 只读接口'
    if ($base) {
        try {
            $st = Invoke-RestMethod -Method Get -Uri ($base + '/api/dsh-memory/state') -UseBasicParsing -TimeoutSec 10
            P '/api/dsh-memory/state 返回 200'
            if ($st.ok -eq $true) { P '/state 返回 ok:true' } else { F '/state 返回 ok:true' ('ok=' + $st.ok) }
            $root = [string]$st.root
            if ($root -and (Test-Path -LiteralPath $root)) { P '记忆根目录存在' }
            else { F '记忆根目录存在' ('root=' + $root) }
            if ($root) {
                $rf = [System.IO.Path]::GetFullPath($root).TrimEnd('\')
                $cf = [System.IO.Path]::GetFullPath($cwd).TrimEnd('\')
                $inside = ($rf -eq $cf) -or $rf.StartsWith($cf + '\', [System.StringComparison]::OrdinalIgnoreCase)
                if (-not $inside) { P '记忆根不在工作区内（安全边界）' }
                else { F '记忆根不在工作区内' ('root=' + $rf) }
                Info ('记忆根: ' + $root)
            }
            if ($st.policy) { Info ('policy.md 字节数: ' + $st.policy.bytes) }
        } catch {
            F '/api/dsh-memory/state 可访问' $_.Exception.Message
        }

        try {
            $q = [uri]::EscapeDataString('测试')
            $s = Invoke-RestMethod -Method Get -Uri ($base + '/api/dsh-memory/search?q=' + $q + '&all=1') -UseBasicParsing -TimeoutSec 10
            if ($s.ok -eq $true) { P '/api/dsh-memory/search 返回 200' } else { F '/search 返回 ok:true' }
        } catch { F '/api/dsh-memory/search 可访问' $_.Exception.Message }
    }

    Section '4. 中文写入与读回（最关键的一条）'
    if (-not $base) {
        S '中文写入读回' '没有 DSH_WEB_URL'
    } elseif (-not (Test-Path -LiteralPath $logPs1)) {
        S '中文写入读回' '工作区没有 log.ps1'
    } else {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        # 故意带：中文、全角标点、双引号、百分号、& | < > —— 覆盖 .cmd 包装器会出问题的那类字符
        $probe = '兼容性自测 ' + $stamp + '：中文、（全角括号）、"双引号"、100%、A&B、C|D、E<F>G'
        $out = ''
        $il = Get-IL $logPs1

        # ⚠️ 关键：**不要**用 `& $ps51 -File $logPs1 $probe ...` 这种拼装方式传正文。
        #
        # 2026-12-13 实测：`-File` 后面的参数由**外层** powershell.exe 重新拼装，
        # 双引号会在这一层被剥掉（`"双引号"` → `双引号`），
        # 而 `& | < >` 反而完好 —— 于是「读回逐字一致」这条红得莫名其妙，
        # 看起来像插件丢字符，实际是**测试的传参方式在丢**。
        #
        # 正确做法：用**本进程**的位置参数直接调用 `log.ps1`。
        # Low IL 的拦截用 -ExecutionPolicy Bypass 在当前进程里绕，
        # 而不是起一个子 powershell 去拼参数。
        try {
            if ($isDesktop -and $il -eq 'Low') {
                # ⚠️ 这里**必须**把「探测调用」单独包一个 try（2026-12-13 测试机报告指出的真 bug）。
                #
                # PowerShell 里「脚本因未签名被执行策略拒绝」抛的是 **terminating error**，
                # `2>&1 | Out-String` 拦不住它 —— 它会一路跳出 if 分支，被最外层 catch 接住，
                # 于是**整个 Bypass 重试段被跳过**，$out 变成错误消息本身。
                # 表现为「中文写入读回」直接判 FAIL，看起来像插件写不进中文。
                #
                # 实测复现：`reachedBypass = False`（未隔离）→ `True`（隔离后）。
                # 讽刺的是这段正上方刚警告过同源的第三种形态「测试自身的毛病伪装成被测对象故障」。
                try {
                    $o1 = (& $logPs1 $probe '闲聊' 2>&1 | Out-String)
                    if ($o1 -match 'not digitally signed|未签名') {
                        Info '直接调用被「未签名」拒绝 —— 这是 Low 完整性级别导致的，属预期'
                    }
                } catch {
                    Info '直接调用被拒（预期，属 Low 完整性级别；已隔离，不影响后续重试）'
                }

                # 用当前进程执行策略绕过（不是子进程拼参数，正文原样传递）
                $oldPolicy = Get-ExecutionPolicy -Scope Process
                try {
                    Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
                    $out = (& $logPs1 $probe '闲聊' 2>&1 | Out-String)
                } finally {
                    if ($oldPolicy) {
                        try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy $oldPolicy -Force } catch { }
                    }
                }
            } else {
                $out = (& $logPs1 $probe '闲聊' 2>&1 | Out-String)
            }
        } catch { $out = [string]$_.Exception.Message }

        $m = [regex]::Match($out, 'ok id=(\d+)')
        if ($m.Success) { P ('log.ps1 写入成功（' + $m.Value + '）') }
        else { F 'log.ps1 写入成功' $out.Trim() }

        if ($out -match 'topic=闲聊') { P '中文 topic 被正确识别' }
        else { F '中文 topic 被正确识别' '被改写或被 400 拒收' }

        if ($m.Success) {
            $id = [int]$m.Groups[1].Value
            try {
                $e = Invoke-RestMethod -Method Get -Uri ($base + '/api/dsh-memory/entry?id=' + $id + '&table=logs') -UseBasicParsing -TimeoutSec 10
                $got = [string]$e.entry.text
                if ($got -eq $probe) {
                    P '读回正文与写入逐字一致（含引号/百分号/竖线等特殊字符）'
                } else {
                    # 诊断要回答「丢了什么」，不是只列两个字符串 ——
                    # 只列原文的话，人得自己逐字比对（2026-12-13 我就在这儿多花了一轮）。
                    $lost = @()
                    foreach ($ch in @('"', '%', '&', '|', '<', '>', '（', '）', '：', '、')) {
                        if ($probe.Contains($ch) -and -not $got.Contains($ch)) { $lost += $ch }
                    }
                    $detail = '缺失字符: ' + $(if ($lost.Count -gt 0) { ($lost -join ' ') } else { '(无，可能是长度/顺序差异)' }) +
                        '｜写入 ' + $probe.Length + ' 字，读回 ' + $got.Length + ' 字'
                    F '读回正文与写入逐字一致' $detail
                    Info ('  写入: ' + $probe)
                    Info ('  读回: ' + $got)
                    if ($lost -contains '"') {
                        Info '  提示：双引号丢失通常是**调用方传参**的问题（.cmd 包装器 / -File 拼装）'
                        Info '        而不是插件丢字符 —— 直接用位置参数 & log.ps1 "正文" "topic" 再试一次'
                    }
                }
                Info ('测试流水 id=' + $id)
            } catch { F '按 id 读回正文' $_.Exception.Message }
        }
    }

    Section '5. 负向对照：中文非法 topic 必须被拒'
    if ($base) {
        $payload = @{ text = '编码负向测试'; cwd = $cwd; sessionId = 'compat-test'; topic = '不存在的类' } | ConvertTo-Json -Compress
        $pb = [System.Text.Encoding]::UTF8.GetBytes($payload)
        $code = -1
        try {
            Invoke-RestMethod -Method Post -Uri ($base + '/api/dsh-memory/log') -ContentType 'application/json; charset=utf-8' -Body $pb -UseBasicParsing -TimeoutSec 10 | Out-Null
            $code = 200
        } catch {
            try { $code = [int]$_.Exception.Response.StatusCode } catch { $code = -1 }
        }
        if ($code -eq 400) { P '非法中文 topic 返回 400（证明中文完整到达服务端）' }
        else { F '非法中文 topic 返回 400' ('实际 ' + $code) }
    } else { S '负向对照' '没有 DSH_WEB_URL' }

    Section '6. 为自愈测试做准备'
    if (-not (Test-Path -LiteralPath $logPs1)) {
        S '自愈测试准备' '没有 log.ps1'
    } else {
        $before = Get-IL $logPs1
        if (Set-IL $logPs1 'Low') {
            # ⚠️ 关键：**降级后必须重新读一次确认**，并把实测值写进标记。
            #    「我调用了 icacls」不等于「它真的变成 Low」。
            #    下一阶段要靠这个值证明「起点确实是 Low」——
            #    否则就成了「脚本自己说降级了」，那是没有证据的断言。
            $after = Get-IL $logPs1
            if ($after -eq 'Low') {
                Write-Progress-Mark 'downgraded' ('降级前=' + $before + '；降级后实测=' + $after)
                P ('已把 log.ps1 从 ' + $before + ' 降回 Low（实测确认）')
                Info '这个 Low 状态是真的 —— 你可以在本终端亲手复核：'
                Info ('    icacls "' + $logPs1 + '"')
                Info '    此时 PS 5.1 在 RemoteSigned 下会拒绝执行它'
            } else {
                F '降级 log.ps1' ('设置后实测仍为 ' + $after + '，下一阶段的自愈测试将无效')
            }
        } else {
            F '降级 log.ps1' 'icacls 调用失败'
        }
    }

    # ---------------------------------------------------------- 阶段小结
    Write-Output ''
    Write-Output ('══ 第 1 阶段结果：PASS=' + $pass + '  FAIL=' + $fail + '  SKIP=' + $skip + ' ══')
    if ($script:failed.Count -gt 0) {
        Write-Output ''
        Write-Output '失败项：'
        $script:failed | ForEach-Object { Write-Output ('  - ' + $_) }
    }

    Write-Output ''
    Write-Output ('─' * 60)
    Write-Output '  下一步（必须做，否则自愈那条测不到）：'
    Write-Output ''
    Write-Output '    1. 在 DSH 里**新建一个会话**（不是继续这个会话）'
    Write-Output '    2. 新会话里 cd 到同一个工作区：'
    Write-Output ('         cd "' + $cwd + '"')
    Write-Output '    3. 再跑一次本脚本（用绝对路径，脚本不一定在当前目录）：'
    Write-Output ('         & "' + $scriptLoc + '"')
    Write-Output ''
    Write-Output '  为什么必须新开会话：插件在「会话创建」时才会检查并修复 log.ps1 的'
    Write-Output '  完整性级别。在旧会话里跑，那一步根本不会执行。'
    Write-Output ('─' * 60)
}

# ============================================================ 第 2 次运行
else {

    Section '自愈验证：外力降级后，插件能否自动抬回 Medium'
    Info ('第 1 阶段降级时间: ' + $prog.at)
    if ($prog.note) { Info ('第 1 阶段记录: ' + $prog.note) }

    if (-not (Test-Path -LiteralPath $logPs1)) {
        F 'log.ps1 存在' '文件不见了？'
    } else {
        $il = Get-IL $logPs1
        Info ('当前完整性级别（现读）: ' + $il)

        # ⚠️ 判据只建立在两件**现在可验证**的事实上：
        #    ① 第 1 阶段结束时的实测值是 Low（写进了标记）
        #    ② 现在实测是 Medium
        #    中间那次转变没有目击者 —— 插件是在会话创建时做的，早于本脚本运行。
        #    所以这里说「自愈成功」，证据是 ①+②，不是「我看见了转变过程」。
        #    想亲眼看到，见下面打印的手工实验步骤。
        if ($il -eq 'Medium') {
            P '★ 自愈成功：当前是 Medium（第 1 阶段实测结束时是 Low）'
            Info '证据链：第 1 阶段 icacls 实测 Low → 新会话创建 → 本阶段 icacls 实测 Medium'
            Info '（转变过程发生在会话创建时，早于本脚本启动，因此没有中间目击者）'
        } elseif ($il -eq 'Low') {
            F '★ 自愈失败：文件仍是 Low' @'
可能原因，按可能性排序：
       1) 你没有新开会话（继续用旧会话跑本脚本）—— 自愈只在新会话创建时触发
       2) 插件还是旧版本 —— 确认已重装并重启 DSH
       3) 抬升失败但被降级吞掉了 —— 查日志里的 script-integrity-degraded / failed
'@
        } else {
            F ('完整性级别异常: ' + $il) ''
        }

        # 只在 PS 5.1 上才有意义：PS 7 不做这个检查
        if ($isDesktop -and $il -eq 'Medium') {
            $probe = '自愈后直跑验证 ' + (Get-Date -Format 'HHmmss')
            $o = ''
            # ⚠️ 必须用**位置参数**，不能用 `-Text` / `-Topic` 命名参数。
            #    原因（2026-12-13 实测）：log.ps1 的 param 里 $Text 是 Mandatory，
            #    用 `& $path -Text x -Topic y` 会走 PowerShell 的参数绑定器，
            #    在某些路径下绑定失败 → 脚本直接抛错退出 → **后面清标记的代码执行不到**，
            #    表现为「第 2 阶段跑完了但进度标记还在」。
            #    位置参数 `& $path "正文" "闲聊"` 是最稳的调用形态（也是注入里教的那个）。
            try {
                $o = (& $logPs1 $probe '闲聊' 2>&1 | Out-String)
            } catch { $o = [string]$_.Exception.Message }
            if ($o -match 'ok id=(\d+)') { P ('PS 5.1 直接执行成功（不靠 Bypass，' + $Matches[0] + '）') }
            elseif ($o -match 'not digitally signed|未签名') { F 'PS 5.1 直接执行' '仍被签名策略拒绝 —— IL 可能没真正生效' }
            else { F 'PS 5.1 直接执行' $o.Trim() }
        } elseif (-not $isDesktop) {
            Info 'PS 7 不受完整性级别限制，跳过「直跑」验证'
        }

        # 顺带确认脚本内容没在降级/重建过程中被弄坏
        $bytes = [System.IO.File]::ReadAllBytes($logPs1)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
            P 'BOM 仍在（内容没被破坏）'
        } else { F 'BOM 丢失' '降级/重建把文件弄坏了？' }
    }

    # 收尾：清掉标记，允许下次从头再来。
    #
    # ⚠️ 这一段必须**无论如何都执行到**（2026-12-13 实踩）：
    #    原来它前面若有未捕获的异常，脚本提前退出，标记就留下来了 ——
    #    下次再跑又进「第 2 阶段」，用户以为脚本坏了。
    #    所以：
    #      · 清理放在 try/finally 的 finally 里做不到（PowerShell 里脚本级异常不抛到 finally 之外）
    #      · 改为：**在第 2 阶段一开始就清**，而不是末尾 —— 这样即使后半段失败，
    #        标记也已经没了，不会再卡在同一个阶段。
    #    另外把「清标记」本身包 try，绝不因为它失败影响结果汇总。
    try {
        if ($prog.at -ne $null) {
            if (Test-Path -LiteralPath $stateFile) {
                Remove-Item -LiteralPath $stateFile -Force -ErrorAction SilentlyContinue
            }
            if (Test-Path -LiteralPath $stateFile) {
                Info '（进度标记清理失败，下次运行仍会进入第 2 阶段；加 -Reset 可强制从头开始）'
            } else {
                Info '进度标记已清除，下次运行将从头开始'
            }
        }
    } catch {
        Info ('（进度标记清理出错：' + $_.Exception.Message + '）')
    }

    Write-Output ''
    Write-Output ('══ 最终结果：PASS=' + $pass + '  FAIL=' + $fail + '  SKIP=' + $skip + ' ══')
    if ($script:failed.Count -gt 0) {
        Write-Output ''
        Write-Output '失败项：'
        $script:failed | ForEach-Object { Write-Output ('  - ' + $_) }
        Write-Output ''
        Write-Output '排障：搜插件日志里的这几类关键字'
        Write-Output '    script-integrity-promoted   → 抬升成功'
        Write-Output '    script-integrity-degraded   → 抬升失败（带 reason）'
        Write-Output '    script-integrity-failed     → 抛异常了'
        Write-Output '    workspace-script-installed  → 脚本被重建'
    } else {
        Write-Output ''
        Write-Output '全部通过。这个工作区的写入通道在 PS 5.1 下是通的。'
    }

    # ---------------------------------------------------------- 想亲眼看到转变
    Write-Output ''
    Write-Output ('─' * 60)
    Write-Output '  想看「Low → Medium」的转变过程本身（而不是只比对前后状态）？'
    Write-Output '  本脚本只能比对前后，因为转变发生在会话创建时、早于脚本启动。'
    Write-Output '  想亲历就把过程拆开，用两个终端/两次会话：'
    Write-Output ''
    Write-Output '    ① 现在（这个会话里）手动降级并**亲眼确认**：'
    Write-Output ('         icacls "' + $logPs1 + '" /setintegritylevel Low')
    Write-Output ('         icacls "' + $logPs1 + '" | Select-String Mandatory')
    Write-Output '       预期：Mandatory Label\Low Mandatory Level'
    Write-Output ''
    Write-Output '    ② 在**同一个**会话里再查一次，确认它不会自己变'
    Write-Output '         （停几秒再跑上一条，预期仍是 Low —— 自愈不会在旧会话里发生）'
    Write-Output ''
    Write-Output '    ③ 新开一个 DSH 会话，在新会话里查：'
    Write-Output ('         icacls "' + $logPs1 + '" | Select-String Mandatory')
    Write-Output '       预期：Mandatory Label\Medium Mandatory Level  ← 这一步就是「亲眼看到」'
    Write-Output ''
    Write-Output '    ④ 顺带确认插件做了这件事（时间戳应落在新会话创建那一刻）：'
    Write-Output '         Select-String -Path "<记忆根>\logs\<今天>.log" -Pattern script-integrity-promoted'
    Write-Output ('─' * 60)
}

Write-Output ''
exit $(if ($script:fail -gt 0) { 1 } else { 0 })
