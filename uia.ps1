#Requires -Version 5.1
<#
.SYNOPSIS
    UI Automation 命令行工具（纯 PowerShell 5.1 + 系统自带 UI Automation，无第三方依赖）。

.DESCRIPTION
    给调度器（orchestrator.js）用来驱动只有 GUI 的 agent 软件：
    list-apps / tree / click / set / type / send-key / wait / launch，
    全部支持 -Json。退出码：0 成功，1 业务失败，2 参数错误。

.NOTES
    元素序号的有效性
    -----------------
    tree 输出的序号（1 开始、深度优先前序）只在"同一次枚举参数"下稳定。
    序号 = 本次枚举时该元素在快照中的位置，因此 click / set / type 会用
    与 tree 相同的 -MaxDepth / -MaxNodes 重新枚举一遍，靠位置对齐。
    如果把 tree 的 -MaxNodes 调大后再用默认 400 调 click，序号会错位 ——
    调用方必须沿用同一组限值。任何一次重新枚举都重新分配序号，
    序号不能跨调用缓存，也不能用来标识"同一个元素"（元素可能被重建）。
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string] $Command,

    [string] $Process,

    [int] $Index = 0,

    [string] $Text,

    # 不用 ValidateSet/ValidateRange：参数绑定失败时 PowerShell 自己退出码是 1，
    # 会跟"业务失败"混淆，所以这些约束都在命令里手工校验，统一走 invalid_argument + 退出码 2。
    [string] $Key,

    [string] $Path,

    [int] $MaxDepth = 8,

    [int] $MaxNodes = 400,

    [int] $Timeout = 30000,

    [switch] $Json
)

$ErrorActionPreference = 'Continue'

# 调度器按 UTF-8 读取 stdout/stderr；不设置的话中文在 GBK 控制台下会被拆成乱码。
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$script:ExitOk = 0
$script:ExitFail = 1
$script:ExitArg = 2
$script:PollIntervalMs = 300
$script:SendKeysAvailable = $false

# 这四类控件永远不会提供 Value/Invoke/SelectionItem/Toggle 模式，探不探结果都一样，
# 但探测本身是跨进程调用，大窗口里几千个 Text 节点足以拖慢一倍。
$script:PatternlessControlTypes = @(
    'ControlType.Text', 'ControlType.Image', 'ControlType.ScrollBar', 'ControlType.TitleBar',
    'ControlType.MenuBar', 'ControlType.ToolBar', 'ControlType.Separator', 'ControlType.StatusBar',
    'ControlType.Thumb', 'ControlType.ProgressBar', 'ControlType.Group', 'ControlType.Header'
)

# ---------------------------------------------------------------- 输出 / 失败

function Stop-WithError {
    param(
        [Parameter(Mandatory)][string] $Code,
        [Parameter(Mandatory)][string] $Message,
        [int] $ExitCode = 1
    )
    $line = 'error: ' + $Code + ' — ' + $Message
    if ($Json) {
        Write-Output (ConvertTo-Json -InputObject ([ordered]@{ ok = $false; error = $Code; message = $Message }) -Compress)
    }
    [Console]::Error.WriteLine($line)
    exit $ExitCode
}

function Out-JsonObject {
    param([Parameter(Mandatory)] $Value, [int] $Depth = 8)
    Write-Output (ConvertTo-Json -InputObject $Value -Depth $Depth -Compress)
}

# PS 5.1 的 ConvertTo-Json 会把单元素数组降级成标量，调度器那边就拿到对象而不是数组，
# 所以数组一律自己拼，保证 [] 恒定。
function Out-JsonArray {
    param([object[]] $Items, [int] $Depth = 8)
    if ($null -eq $Items -or $Items.Count -eq 0) { Write-Output '[]'; return }
    $parts = foreach ($item in $Items) {
        ConvertTo-Json -InputObject $item -Depth $Depth -Compress
    }
    Write-Output ('[' + ($parts -join ',') + ']')
}

function Write-Usage {
    $usage = @'
usage: uia.ps1 <command> [options]

  list-apps                       列出有顶层窗口的进程
  tree        -Process <名字|PID>  打印可访问性树（带元素序号）
  click       -Process <名字> -Index <n>
  set         -Process <名字> -Index <n> -Text <文本>
  type        -Process <名字> -Index <n> -Text <文本>
  send-key    -Process <名字> -Key <Enter|Tab|Escape|...>
  wait        -Process <名字> -Text <文本> [-Timeout 毫秒]
  launch      -Path <exe 或 URI>

  公共：[-Json] [-MaxDepth 8] [-MaxNodes 400]
'@
    [Console]::Error.WriteLine($usage)
}

# ---------------------------------------------------------------- UIA 装载

function Initialize-AutomationAssemblies {
    try {
        Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
        Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    }
    catch {
        Stop-WithError 'uia_unavailable' ('UI Automation 程序集加载失败：' + $_.Exception.Message) $script:ExitFail
    }
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        $script:SendKeysAvailable = $true
    }
    catch {
        # SendKeys 只是 type / send-key 的兜底路径，缺了不影响 tree/click/set，
        # 留给真正用到它的命令报 sendkeys_unavailable。
        $script:SendKeysAvailable = $false
    }
}

# ---------------------------------------------------------------- 目标进程

function Resolve-TargetProcesses {
    param([string] $Spec)

    if ([string]::IsNullOrWhiteSpace($Spec)) {
        Stop-WithError 'invalid_argument' '-Process 必填（进程名或 PID，可用 list-apps 查看）' $script:ExitArg
    }

    $procs = @()
    if ($Spec -match '^\d+$') {
        $procs = @(Get-Process -Id ([int]$Spec) -ErrorAction SilentlyContinue)
    }
    else {
        $name = $Spec -replace '\.exe$', ''
        $procs = @(Get-Process -Name $name -ErrorAction SilentlyContinue)
    }

    $procs = @($procs | Where-Object { $null -ne $_ })
    if ($procs.Count -eq 0) {
        Stop-WithError 'app_not_found' ("找不到进程 '" + $Spec + "'") $script:ExitFail
    }
    return $procs
}

# 用 RootElement 的子节点枚举顶层窗口，比 Process.MainWindowHandle 更可靠：
# 有些应用（Electron/WebView、多进程浏览器）主窗口句柄在子进程上或为 0。
function Get-WindowsForProcesses {
    param([int[]] $ProcessIds)

    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children,
                         [System.Windows.Automation.Condition]::TrueCondition)

    $result = New-Object System.Collections.Generic.List[object]
    foreach ($window in $all) {
        $procId = -1
        try { $procId = $window.Current.ProcessId } catch { continue }
        if ($ProcessIds -contains $procId) { $result.Add($window) }
    }
    return $result.ToArray()
}

function Get-TargetWindows {
    param([string] $Spec)

    $procs = Resolve-TargetProcesses -Spec $Spec
    $ids = @($procs | ForEach-Object { $_.Id })
    $windows = @(Get-WindowsForProcesses -ProcessIds $ids)
    if ($windows.Count -eq 0) {
        $names = ($procs | ForEach-Object { $_.ProcessName }) -join ','
        Stop-WithError 'no_window_found' ("进程 '" + $names + "' 没有可见的顶层窗口") $script:ExitFail
    }
    return [pscustomobject]@{
        ProcessName = $procs[0].ProcessName
        ProcessIds  = $ids
        Windows     = $windows
    }
}

# ---------------------------------------------------------------- 快照

function Get-ChildElements {
    param($Element)
    try {
        $found = $Element.FindAll([System.Windows.Automation.TreeScope]::Children,
                                  [System.Windows.Automation.Condition]::TrueCondition)
    }
    catch {
        # 元素在枚举过程中被销毁是常态（列表刷新、窗口关闭），当作叶子节点。
        return @()
    }
    return @($found)
}

function Get-ElementPatternInfo {
    param($Element, [string] $ControlTypeName)

    $info = [ordered]@{ Value = $null; Invoke = $null; Select = $null; Toggle = $null }

    # Electron/Chromium 的 UIA 是逐次跨进程请求，TryGetCurrentPattern 一次约几毫秒。
    # 纯展示类控件不可能提供这四种模式，跳过探测能省下近一半的枚举时间（千节点级差别明显）。
    if ($script:PatternlessControlTypes -contains $ControlTypeName) { return $info }

    $patternTypes = @(
        @{ Key = 'Value'; Pattern = [System.Windows.Automation.ValuePattern]::Pattern },
        @{ Key = 'Invoke'; Pattern = [System.Windows.Automation.InvokePattern]::Pattern },
        @{ Key = 'Select'; Pattern = [System.Windows.Automation.SelectionItemPattern]::Pattern },
        @{ Key = 'Toggle'; Pattern = [System.Windows.Automation.TogglePattern]::Pattern }
    )
    foreach ($entry in $patternTypes) {
        $obj = $null
        try {
            if ($Element.TryGetCurrentPattern($entry.Pattern, [ref]$obj)) { $info[$entry.Key] = $obj }
        }
        catch { }
    }
    return $info
}

function Read-ElementValue {
    param($ValuePattern)
    if ($null -eq $ValuePattern) { return $null }
    try { return [string]$ValuePattern.Current.Value } catch { return $null }
}

function New-SnapshotNode {
    param($Element, [int] $Depth, [int] $Index)

    $cur = $null
    try { $cur = $Element.Current } catch { return $null }

    $name = ''
    try { $name = [string]$cur.Name } catch { }
    if ($null -eq $name) { $name = '' }
    $name = ($name -replace '[\r\n\t]+', ' ' -replace '\s{2,}', ' ').Trim()
    if ($name.Length -gt 120) { $name = $name.Substring(0, 117) + '...' }

    $controlTypeName = ''
    try {
        if ($null -ne $cur.ControlType) { $controlTypeName = $cur.ControlType.ProgrammaticName }
    }
    catch { }
    $controlType = $controlTypeName -replace '^ControlType\.', ''

    $automationId = ''
    try { $automationId = [string]$cur.AutomationId } catch { }

    $enabled = $true
    try { $enabled = [bool]$cur.IsEnabled } catch { }
    $offscreen = $false
    try { $offscreen = [bool]$cur.IsOffscreen } catch { }

    $patterns = Get-ElementPatternInfo -Element $Element -ControlTypeName $controlTypeName
    $canSetValue = ($null -ne $patterns.Value)

    return [pscustomobject]@{
        Index        = $Index
        Depth        = $Depth
        Element      = $Element
        ControlType  = $controlType
        Name         = $name
        AutomationId = $automationId
        CanSetValue  = $canSetValue
        CanInvoke    = ($null -ne $patterns.Invoke)
        CanSelect    = ($null -ne $patterns.Select)
        CanToggle    = ($null -ne $patterns.Toggle)
        Enabled      = $enabled
        Offscreen    = $offscreen
        Value        = (Read-ElementValue -ValuePattern $patterns.Value)
        Patterns     = $patterns
    }
}

<#
    深度优先前序遍历，边遍历边计数，超过上限立即停止 —— 真实应用的树可能上千节点，
    先全量收集再截断会把 UIA 调用次数放大一个数量级，界面会明显卡顿。
#>
function New-TreeSnapshot {
    param(
        [object[]] $Roots,
        [int] $DepthLimit,
        [int] $NodeLimit
    )

    $nodes = New-Object System.Collections.Generic.List[object]
    $stack = New-Object System.Collections.Generic.Stack[object]

    for ($i = $Roots.Count - 1; $i -ge 0; $i--) {
        $stack.Push([object[]]@($Roots[$i], 0))
    }

    $overflow = 0
    $depthPruned = 0

    while ($stack.Count -gt 0) {
        if ($nodes.Count -ge $NodeLimit) { $overflow = $stack.Count; break }

        $frame = $stack.Pop()
        $element = $frame[0]
        $depth = [int]$frame[1]

        $node = New-SnapshotNode -Element $element -Depth $depth -Index ($nodes.Count + 1)
        if ($null -eq $node) { continue }
        $nodes.Add($node)

        $children = @(Get-ChildElements -Element $element)
        if ($children.Count -eq 0) { continue }

        if ($depth -ge $DepthLimit) { $depthPruned++; continue }

        for ($i = $children.Count - 1; $i -ge 0; $i--) {
            $stack.Push([object[]]@($children[$i], ($depth + 1)))
        }
    }

    return [pscustomobject]@{
        Nodes         = $nodes.ToArray()
        Overflow      = $overflow
        DepthPruned   = $depthPruned
        Truncated     = (($overflow -gt 0) -or ($depthPruned -gt 0))
        NodeLimit     = $NodeLimit
        DepthLimit    = $DepthLimit
    }
}

function Format-Flags {
    param($Node)
    $flags = @(
        ('canSetValue=' + $Node.CanSetValue.ToString().ToLower())
        ('canInvoke=' + $Node.CanInvoke.ToString().ToLower())
        ('canSelect=' + $Node.CanSelect.ToString().ToLower())
        ('canToggle=' + $Node.CanToggle.ToString().ToLower())
    )
    if ($Node.Offscreen) { $flags += 'offscreen=true' }
    return ($flags -join ' ')
}

function Format-NodeLine {
    param($Node)
    $indent = '  ' * $Node.Depth
    return (('{0}  ' -f $Node.Index) + $indent + $Node.ControlType + '  "' + $Node.Name + '"  [' + (Format-Flags -Node $Node) + ']')
}

function New-SnapshotForProcess {
    param([string] $Spec)
    $target = Get-TargetWindows -Spec $Spec
    $snapshot = New-TreeSnapshot -Roots $target.Windows -DepthLimit $MaxDepth -NodeLimit $MaxNodes
    return [pscustomobject]@{ Target = $target; Snapshot = $snapshot }
}

function Get-NodeByIndex {
    param($Snapshot, [int] $Position)

    if ($Position -lt 1) {
        Stop-WithError 'invalid_argument' '-Index 从 1 开始，请先运行 tree 取序号' $script:ExitArg
    }
    $found = $null
    foreach ($node in $Snapshot.Nodes) {
        if ($node.Index -eq $Position) { $found = $node; break }
    }
    if ($null -eq $found) {
        $hint = '本次快照共 ' + $Snapshot.Nodes.Count + ' 个元素'
        if ($Snapshot.Truncated) { $hint += '（已截断，序号请用相同的 -MaxNodes 重新取）' }
        Stop-WithError 'element_not_found' ('序号 ' + $Position + ' 不在可访问性树中；' + $hint) $script:ExitFail
    }
    return $found
}

# ---------------------------------------------------------------- 命令实现

function Invoke-ListApps {
    $apps = New-Object System.Collections.Generic.List[object]
    foreach ($proc in (Get-Process)) {
        if ($proc.MainWindowHandle -eq 0) { continue }
        $title = ''
        try { $title = [string]$proc.MainWindowTitle } catch { }
        if ([string]::IsNullOrWhiteSpace($title)) { continue }
        $apps.Add([pscustomobject]@{
            process          = $proc.ProcessName
            pid              = $proc.Id
            title            = $title
            mainWindowHandle = [int64]$proc.MainWindowHandle
        })
    }

    if ($Json) { Out-JsonArray -Items $apps.ToArray(); exit $script:ExitOk }

    if ($apps.Count -eq 0) { Write-Output '(没有可见窗口的进程)' }
    foreach ($app in $apps) {
        Write-Output ('{0,-7} {1,-24} {2}' -f $app.pid, $app.process, $app.title)
    }
    exit $script:ExitOk
}

function Invoke-TreeCommand {
    if ([string]::IsNullOrWhiteSpace($Process)) {
        Stop-WithError 'invalid_argument' 'tree 需要 -Process <进程名|PID>' $script:ExitArg
    }
    $ctx = New-SnapshotForProcess -Spec $Process
    $snapshot = $ctx.Snapshot

    if ($Json) {
        $rows = foreach ($node in $snapshot.Nodes) {
            [pscustomobject]@{
                index        = $node.Index
                depth        = $node.Depth
                controlType  = $node.ControlType
                name         = $node.Name
                automationId = $node.AutomationId
                canSetValue  = $node.CanSetValue
                canInvoke    = $node.CanInvoke
                canSelect    = $node.CanSelect
                canToggle    = $node.CanToggle
                enabled      = $node.Enabled
                offscreen    = $node.Offscreen
                value        = $node.Value
            }
        }
        Out-JsonObject -Value ([ordered]@{
            ok          = $true
            process     = $ctx.Target.ProcessName
            pid         = $ctx.Target.ProcessIds[0]
            count       = $snapshot.Nodes.Count
            truncated   = $snapshot.Truncated
            nodeLimit   = $snapshot.NodeLimit
            depthLimit  = $snapshot.DepthLimit
            elements    = @($rows)
        })
        exit $script:ExitOk
    }

    Write-Output ('# process=' + $ctx.Target.ProcessName + ' pid=' + $ctx.Target.ProcessIds[0] +
        ' nodes=' + $snapshot.Nodes.Count + ' maxDepth=' + $snapshot.DepthLimit + ' maxNodes=' + $snapshot.NodeLimit)
    foreach ($node in $snapshot.Nodes) { Write-Output (Format-NodeLine -Node $node) }

    if ($snapshot.Overflow -gt 0) {
        Write-Output ('... ' + $snapshot.Overflow + ' more not shown (snapshot limit)')
    }
    if ($snapshot.DepthPruned -gt 0) {
        Write-Output ('... ' + $snapshot.DepthPruned + ' subtrees not expanded (max depth ' + $snapshot.DepthLimit + ')')
    }
    exit $script:ExitOk
}

function Assert-IndexSupplied {
    if ($Index -lt 1) {
        Stop-WithError 'invalid_argument' '需要 -Index <n>（从 tree 的输出里取序号）' $script:ExitArg
    }
}

function Invoke-ClickCommand {
    if ([string]::IsNullOrWhiteSpace($Process)) {
        Stop-WithError 'invalid_argument' 'click 需要 -Process <进程名>' $script:ExitArg
    }
    Assert-IndexSupplied

    $ctx = New-SnapshotForProcess -Spec $Process
    $node = Get-NodeByIndex -Snapshot $ctx.Snapshot -Position $Index

    # 只用 UIA 语义动作，不用鼠标坐标：坐标点击在窗口被遮挡/缩放时会点错地方。
    $how = ''
    try {
        if ($null -ne $node.Patterns.Invoke) {
            $node.Patterns.Invoke.Invoke()
            $how = 'invoke'
        }
        elseif ($null -ne $node.Patterns.Select) {
            $node.Patterns.Select.Select()
            $how = 'select'
        }
        elseif ($null -ne $node.Patterns.Toggle) {
            $node.Patterns.Toggle.Toggle()
            $how = 'toggle'
        }
        else {
            Stop-WithError 'element_not_clickable' ('元素 #' + $node.Index + ' "' + $node.Name + '" (' + $node.ControlType +
                ') 不支持 Invoke/SelectionItem/Toggle，无法用 UIA 点击') $script:ExitFail
        }
    }
    catch {
        Stop-WithError 'action_failed' ('点击元素 #' + $node.Index + ' 失败：' + $_.Exception.Message) $script:ExitFail
    }

    if ($Json) {
        Out-JsonObject -Value ([ordered]@{ ok = $true; action = $how; index = $node.Index; controlType = $node.ControlType; name = $node.Name })
    }
    else { Write-Output ('clicked #' + $node.Index + ' ' + $node.ControlType + ' "' + $node.Name + '" via ' + $how) }
    exit $script:ExitOk
}

function Invoke-SetCommand {
    if ([string]::IsNullOrWhiteSpace($Process)) {
        Stop-WithError 'invalid_argument' 'set 需要 -Process <进程名>' $script:ExitArg
    }
    Assert-IndexSupplied
    if ($null -eq $Text) {
        Stop-WithError 'invalid_argument' 'set 需要 -Text <文本>' $script:ExitArg
    }

    $ctx = New-SnapshotForProcess -Spec $Process
    $node = Get-NodeByIndex -Snapshot $ctx.Snapshot -Position $Index

    if ($null -eq $node.Patterns.Value) {
        Stop-WithError 'value_not_settable' ('元素 #' + $node.Index + ' "' + $node.Name + '" (' + $node.ControlType +
            ') 不支持 ValuePattern，无法写入文本') $script:ExitFail
    }
    try {
        if ($node.Patterns.Value.Current.IsReadOnly) {
            Stop-WithError 'value_not_settable' ('元素 #' + $node.Index + ' "' + $node.Name + '" 是只读的（IsReadOnly=true）') $script:ExitFail
        }
        $node.Patterns.Value.SetValue($Text)
    }
    catch {
        Stop-WithError 'action_failed' ('写入元素 #' + $node.Index + ' 失败：' + $_.Exception.Message) $script:ExitFail
    }

    # SetValue 在部分提供程序上会"调用成功但不生效"，回读重试一次才能确认真的写进去了。
    if (-not (Test-ValueWritten -ValuePattern $node.Patterns.Value -Expected $Text)) {
        Stop-WithError 'value_write_failed' ('元素 #' + $node.Index + ' 写入后回读不一致：写入 ' + $Text.Length + ' 字符，回读为空或不符') $script:ExitFail
    }

    if ($Json) {
        Out-JsonObject -Value ([ordered]@{ ok = $true; action = 'set_value'; index = $node.Index; controlType = $node.ControlType; name = $node.Name; text = $Text })
    }
    else { Write-Output ('set #' + $node.Index + ' ' + $node.ControlType + ' "' + $node.Name + '" <- ' + $Text.Length + ' chars') }
    exit $script:ExitOk
}

function ConvertTo-SendKeysLiteral {
    param([string] $Value)
    # SendKeys 把 + ^ % ~ ( ) { } 当控制字符，逐字加花括号转义；换行没有直接写法。
    $builder = New-Object System.Text.StringBuilder
    foreach ($ch in $Value.ToCharArray()) {
        if ('+^%~(){}[]'.Contains([string]$ch)) { [void]$builder.Append('{' + $ch + '}') }
        elseif ($ch -eq "`r") { }
        elseif ($ch -eq "`n") { [void]$builder.Append('{ENTER}') }
        else { [void]$builder.Append($ch) }
    }
    return $builder.ToString()
}

function Test-IsFocusedWithin {
    param($Element)
    $focused = $null
    try { $focused = [System.Windows.Automation.AutomationElement]::FocusedElement } catch { return $false }
    if ($null -eq $focused) { return $false }
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $cur = $focused
    while ($null -ne $cur) {
        if ($cur.Equals($Element)) { return $true }
        try { $cur = $walker.GetParent($cur) } catch { break }
    }
    return $false
}

# SendKeys 是发给"前台窗口"的，无法指定收件人。所以发之前必须确认焦点确实落在目标元素上，
# 否则按键会飘到用户当前正在用的窗口里，那比失败严重得多。
function Set-FocusOrFail {
    param($Element, [string] $Label)
    try { $Element.SetFocus() }
    catch { Stop-WithError 'focus_failed' ('无法把焦点设到' + $Label + '：' + $_.Exception.Message) $script:ExitFail }
    Start-Sleep -Milliseconds 150
    if (-not (Test-IsFocusedWithin -Element $Element)) {
        Stop-WithError 'focus_failed' ($Label + ' 未获得焦点，已放弃键盘输入（避免把按键发到其他窗口）') $script:ExitFail
    }
}

function Send-KeysToElement {
    param($Node, [string] $Literal)
    if (-not $script:SendKeysAvailable) {
        Stop-WithError 'sendkeys_unavailable' 'System.Windows.Forms 未加载，无法用 SendKeys 兜底' $script:ExitFail
    }
    Set-FocusOrFail -Element $Node.Element -Label ('元素 #' + $Node.Index)
    try { [System.Windows.Forms.SendKeys]::SendWait($Literal) }
    catch { Stop-WithError 'action_failed' ('SendKeys 发送失败：' + $_.Exception.Message) $script:ExitFail }
}

# 部分提供程序写完之后短时间内回读的是旧值（缓存/延迟刷新），所以校验要重试而不是只看一次。
function Test-ValueWritten {
    param($ValuePattern, [string] $Expected, [int] $Attempts = 4)
    for ($i = 0; $i -lt $Attempts; $i++) {
        $actual = Read-ElementValue -ValuePattern $ValuePattern
        if ($null -ne $actual) {
            $left = ($actual -replace '[\r\n]', '').Trim()
            $right = ($Expected -replace '[\r\n]', '').Trim()
            if ($left -eq $right) { return $true }
        }
        Start-Sleep -Milliseconds 150
    }
    return $false
}

function Invoke-TypeCommand {
    if ([string]::IsNullOrWhiteSpace($Process)) {
        Stop-WithError 'invalid_argument' 'type 需要 -Process <进程名>' $script:ExitArg
    }
    Assert-IndexSupplied
    if ([string]::IsNullOrWhiteSpace($Text)) {
        Stop-WithError 'invalid_argument' 'type 需要 -Text <文本>' $script:ExitArg
    }

    $ctx = New-SnapshotForProcess -Spec $Process
    $node = Get-NodeByIndex -Snapshot $ctx.Snapshot -Position $Index

    $how = ''
    if ($null -ne $node.Patterns.Value) {
        try {
            # 不先 SetFocus：SetValue 不需要焦点，而对最小化窗口 SetFocus 会把窗口拽到前台。
            $before = Read-ElementValue -ValuePattern $node.Patterns.Value
            if ($null -eq $before) { $before = '' }
            $target = $before + $Text
            $node.Patterns.Value.SetValue($target)
            # 某些提供程序读值会污染后续写入（SetValue 不报错但值没变），只能靠回读判定成败。
            if (Test-ValueWritten -ValuePattern $node.Patterns.Value -Expected $target) { $how = 'value_append' }
        }
        catch {
            $how = ''
        }
    }

    if ($how -eq '') {
        # ValuePattern 写不进去（自绘输入框、富文本编辑器）时退回键盘输入；
        # 先按 End 把光标移到末尾，否则会在光标处插入而不是追加。
        Send-KeysToElement -Node $node -Literal ('{END}' + (ConvertTo-SendKeysLiteral -Value $Text))
        $how = 'sendkeys'
        # 键盘输入同样要回读确认：SendKeys 的落点取决于前台窗口，可能一发出去就没影了。
        if ($null -ne $node.Patterns.Value) {
            $now = Read-ElementValue -ValuePattern $node.Patterns.Value
            if ($null -eq $now -or $now.IndexOf($Text, [System.StringComparison]::Ordinal) -lt 0) {
                Stop-WithError 'type_failed' ('元素 #' + $node.Index + ' 的键盘输入没有生效（回读中找不到刚输入的文字）') $script:ExitFail
            }
        }
    }

    if ($Json) {
        Out-JsonObject -Value ([ordered]@{ ok = $true; action = $how; index = $node.Index; controlType = $node.ControlType; name = $node.Name; chars = $Text.Length })
    }
    else { Write-Output ('typed #' + $node.Index + ' ' + $node.ControlType + ' "' + $node.Name + '" via ' + $how) }
    exit $script:ExitOk
}

function ConvertTo-SendKeysKey {
    param([string] $Name)
    switch ($Name) {
        'Enter' { return '{ENTER}' }
        'Tab' { return '{TAB}' }
        'Escape' { return '{ESC}' }
        'Space' { return ' ' }
        'Backspace' { return '{BACKSPACE}' }
        'Delete' { return '{DELETE}' }
        'Up' { return '{UP}' }
        'Down' { return '{DOWN}' }
        'Left' { return '{LEFT}' }
        'Right' { return '{RIGHT}' }
    }
    return $null
}

function Invoke-SendKeyCommand {
    if ([string]::IsNullOrWhiteSpace($Process)) {
        Stop-WithError 'invalid_argument' 'send-key 需要 -Process <进程名>' $script:ExitArg
    }
    if ([string]::IsNullOrWhiteSpace($Key)) {
        Stop-WithError 'invalid_argument' 'send-key 需要 -Key <Enter|Tab|Escape>' $script:ExitArg
    }
    $literal = ConvertTo-SendKeysKey -Name $Key
    if ($null -eq $literal) { Stop-WithError 'invalid_argument' ('不支持的按键：' + $Key) $script:ExitArg }

    $target = Get-TargetWindows -Spec $Process
    $window = $target.Windows[0]
    Set-FocusOrFail -Element $window -Label '窗口'
    try { [System.Windows.Forms.SendKeys]::SendWait($literal) }
    catch { Stop-WithError 'action_failed' ('SendKeys 发送失败：' + $_.Exception.Message) $script:ExitFail }

    if ($Json) {
        Out-JsonObject -Value ([ordered]@{ ok = $true; action = 'send_key'; key = $Key; process = $target.ProcessName; pid = $target.ProcessIds[0] })
    }
    else { Write-Output ('sent ' + $Key + ' to ' + $target.ProcessName) }
    exit $script:ExitOk
}

function Test-NodeContainsText {
    param($Node, [string] $Needle)
    if ($null -ne $Node.Name -and $Node.Name.IndexOf($Needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    if ($null -ne $Node.AutomationId -and $Node.AutomationId.IndexOf($Needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    if ($Node.CanSetValue -and $null -ne $Node.Value -and $Node.Value.IndexOf($Needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    return $false
}

function Invoke-WaitCommand {
    if ([string]::IsNullOrWhiteSpace($Process)) {
        Stop-WithError 'invalid_argument' 'wait 需要 -Process <进程名>' $script:ExitArg
    }
    if ([string]::IsNullOrWhiteSpace($Text)) {
        Stop-WithError 'invalid_argument' 'wait 需要 -Text <要找的文字>' $script:ExitArg
    }

    $deadline = (Get-Date).AddMilliseconds($Timeout)
    $lastCount = 0
    $attempt = 0

    while ($true) {
        $attempt++
        $ctx = $null
        try { $ctx = New-SnapshotForProcess -Spec $Process } catch { $ctx = $null }

        if ($null -ne $ctx) {
            $lastCount = $ctx.Snapshot.Nodes.Count
            foreach ($node in $ctx.Snapshot.Nodes) {
                if (Test-NodeContainsText -Node $node -Needle $Text) {
                    if ($Json) {
                        Out-JsonObject -Value ([ordered]@{
                            ok          = $true
                            process     = $ctx.Target.ProcessName
                            pid         = $ctx.Target.ProcessIds[0]
                            index       = $node.Index
                            controlType = $node.ControlType
                            name        = $node.Name
                            text        = $node.Value
                            attempts    = $attempt
                            elapsedMs   = [int]($Timeout - [Math]::Max(0, ($deadline - (Get-Date)).TotalMilliseconds))
                        })
                    }
                    else {
                        Write-Output (Format-NodeLine -Node $node)
                    }
                    exit $script:ExitOk
                }
            }
        }

        if ((Get-Date) -ge $deadline) { break }
        Start-Sleep -Milliseconds $script:PollIntervalMs
    }

    Stop-WithError 'wait_timeout' ('等待 ' + $Timeout + 'ms 仍未在 ' + $Process + ' 中找到包含 "' + $Text + '" 的元素（最后快照 ' + $lastCount + ' 个元素）') $script:ExitFail
}

function Invoke-LaunchCommand {
    if ([string]::IsNullOrWhiteSpace($Path)) {
        Stop-WithError 'invalid_argument' 'launch 需要 -Path <exe 路径或 URI>' $script:ExitArg
    }

    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    # URI 交给 shell 解析；但 "D:\app.exe" 也长得像 "scheme:"，所以先排除盘符。
    # scheme 至少两个字符（RFC 里几乎没有单字母 scheme），避免把盘符误判成 URI。
    $looksLikeUri = ($Path -match '^[a-zA-Z][a-zA-Z0-9+.\-]+:') -and ($Path -notmatch '^[a-zA-Z]:[\\/]')
    if ($looksLikeUri) {
        $startInfo.FileName = $Path
        $startInfo.UseShellExecute = $true
    }
    else {
        if (-not (Test-Path -LiteralPath $Path)) {
            Stop-WithError 'path_not_found' ('路径不存在：' + $Path) $script:ExitFail
        }
        $startInfo.FileName = (Resolve-Path -LiteralPath $Path).Path
        $startInfo.UseShellExecute = $true
    }
    # 最小化启动，避免把前台焦点从用户/调度器手里抢走。
    $startInfo.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Minimized

    try {
        $proc = [System.Diagnostics.Process]::Start($startInfo)
    }
    catch {
        Stop-WithError 'launch_failed' ('启动失败：' + $_.Exception.Message) $script:ExitFail
    }

    $procId = 0
    if ($null -ne $proc) { try { $procId = $proc.Id } catch { } }

    if ($Json) {
        Out-JsonObject -Value ([ordered]@{ ok = $true; action = 'launch'; path = $Path; pid = $procId })
    }
    else { Write-Output ('launched pid=' + $procId + ' ' + $Path) }
    exit $script:ExitOk
}

# ---------------------------------------------------------------- 入口

if ([string]::IsNullOrWhiteSpace($Command)) {
    Write-Usage
    Stop-WithError 'invalid_argument' '缺少子命令' $script:ExitArg
}

$known = @('list-apps', 'tree', 'click', 'set', 'type', 'send-key', 'wait', 'launch')
if ($known -notcontains $Command.ToLower()) {
    Write-Usage
    Stop-WithError 'invalid_argument' ('未知子命令：' + $Command) $script:ExitArg
}

if ($MaxDepth -lt 1 -or $MaxDepth -gt 64) {
    Stop-WithError 'invalid_argument' '-MaxDepth 需在 1..64 之间' $script:ExitArg
}
if ($MaxNodes -lt 1 -or $MaxNodes -gt 20000) {
    Stop-WithError 'invalid_argument' '-MaxNodes 需在 1..20000 之间（一次遍历全部元素会拖死界面）' $script:ExitArg
}
if ($Timeout -lt 100 -or $Timeout -gt 600000) {
    Stop-WithError 'invalid_argument' '-Timeout 需在 100..600000 毫秒之间' $script:ExitArg
}

Initialize-AutomationAssemblies

switch ($Command.ToLower()) {
    'list-apps' { Invoke-ListApps }
    'tree' { Invoke-TreeCommand }
    'click' { Invoke-ClickCommand }
    'set' { Invoke-SetCommand }
    'type' { Invoke-TypeCommand }
    'send-key' { Invoke-SendKeyCommand }
    'wait' { Invoke-WaitCommand }
    'launch' { Invoke-LaunchCommand }
}

exit $script:ExitOk
