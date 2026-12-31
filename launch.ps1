# launch.ps1 -- headless launcher for the Agent Relay Console
#
# Why this file exists:
#   serve.js must keep running to write files into the project folder, but a
#   console window sitting on the taskbar all day is annoying. The desktop
#   shortcut starts this script with -WindowStyle Hidden, so:
#     * the PowerShell host never shows a window
#     * node is started with -WindowStyle Hidden -> no console either
#     * the browser is opened by us, so the page always comes up
#   To stop the service use the "停止服务" button in the page footer
#   (or just close the page; the server exits by itself after 30 idle minutes).
#
# Debug by hand:  powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 -Echo
#
# NOTE: this file must be saved as UTF-8 **with BOM** -- Windows PowerShell 5.1
#       reads BOM-less .ps1 files as ANSI and would mangle every Chinese string.

param([switch]$Echo)

$ErrorActionPreference = 'Continue'
$tool  = Split-Path -Parent $MyInvocation.MyCommand.Path
$log   = Join-Path $tool 'launch-log.txt'
$port  = if ($env:RELAY_PORT) { $env:RELAY_PORT } else { 8777 }
$url   = "http://127.0.0.1:$port/agent-relay-console.html"
$cache = Join-Path $tool 'node-path.txt'
$bat   = Join-Path $tool '打开接力台.bat'

function Write-Log([string]$msg) {
    $line = "{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    try {
        [IO.File]::AppendAllText($log, $line + "`r`n", (New-Object Text.UTF8Encoding($false)))
    } catch { }
    if ($Echo) { Write-Host $line }
}

function Test-OurService {
    try {
        $r = Invoke-RestMethod -Uri "http://127.0.0.1:$port/__ping" -TimeoutSec 2
        return ($r.app -eq 'agent-relay-console')
    } catch { return $false }
}

function Find-Node {
    # 1) remembered path
    if (Test-Path $cache) {
        $p = (Get-Content $cache -TotalCount 1)
        if ($p) { $p = $p.Trim() }
        if ($p -and (Test-Path $p)) { return $p }
    }
    # 2) PATH
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    # 3) usual install dirs
    $cands = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
        (Join-Path $env:APPDATA 'nvm\node.exe'),
        (Join-Path $env:USERPROFILE 'scoop\apps\nodejs\current\node.exe'),
        'D:\Program Files\nodejs\node.exe',
        'D:\nodejs\node.exe'
    )
    foreach ($x in $cands) { if ($x -and (Test-Path $x)) { return $x } }
    # 4) WorkBuddy bundled node (versioned folders; newest name first)
    $vb = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
    if (Test-Path $vb) {
        $hit = Get-ChildItem $vb -Directory -ErrorAction SilentlyContinue |
               Sort-Object Name -Descending |
               ForEach-Object { Join-Path $_.FullName 'node.exe' } |
               Where-Object { Test-Path $_ } |
               Select-Object -First 1
        if ($hit) { return $hit }
    }
    return $null
}

# 失败时才把控制台露出来：直接跑那个有提示、会 pause 的 bat
function Show-Failure {
    try { Start-Process -FilePath $bat } catch {
        try { Start-Process notepad.exe -ArgumentList "`"$log`"" } catch { }
    }
}

Write-Log '--- launch requested ---'

# 已经有一份在跑：不再起第二个实例，直接开浏览器
if (Test-OurService) {
    Write-Log "service already running on port $port, just opening browser"
    Start-Process $url
    exit 0
}

$node = Find-Node
if (-not $node) {
    Write-Log 'ERROR node.exe not found (cache / PATH / Program Files / LOCALAPPDATA / nvm / scoop / D:\nodejs / .workbuddy bundle)'
    Show-Failure
    exit 1
}

Write-Log "node = $node"
try { Set-Content -Path $cache -Value $node -Encoding UTF8 } catch { }

$serve = Join-Path $tool 'serve.js'
Write-Log "starting hidden: $node `"$serve`" --no-open"
try {
    Start-Process -FilePath $node `
                  -ArgumentList @("`"$serve`"", '--no-open') `
                  -WorkingDirectory $tool `
                  -WindowStyle Hidden
} catch {
    Write-Log ("ERROR failed to start node: " + $_.Exception.Message)
    Show-Failure
    exit 1
}

# 等它真能应答再开浏览器，免得开出个"服务未就绪"的页面
$ok = $false
for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-OurService) { $ok = $true; break }
}

if ($ok) {
    Write-Log 'service is up, opening browser'
    Start-Process $url
    exit 0
}

Write-Log 'ERROR service did not answer /__ping within 15 seconds'
Show-Failure
exit 1
