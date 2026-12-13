param(
  [int]$ClientPort = 0,
  [string]$HomeDir = ""
)

# agent-link 托盘：常驻通知区，菜单 打开客户端 / 打开当前实例面板 / 状态 / 退出。
# 由 start.vbs 以 `powershell -WindowStyle Hidden -File tray.ps1` 拉起，全程无控制台窗口。
# 自己不轮询：状态只在菜单展开或点「状态」时查一次（客户端那边也只在请求当下探测实例）。
$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 单实例：计划任务重复触发时不会再起第二个托盘
$mutex = New-Object System.Threading.Mutex($false, "Local\agent-link-tray")
if (-not $mutex.WaitOne(0)) { exit }

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $HomeDir) { $HomeDir = $env:AGENT_LINK_HOME }
if (-not $HomeDir) { $HomeDir = Join-Path $env:USERPROFILE ".agent-link" }

function Read-Port {
  if ($ClientPort -gt 0) { return $ClientPort }
  $dep = Join-Path $HomeDir "deploy.json"
  if (Test-Path $dep) {
    try { $j = Get-Content $dep -Raw | ConvertFrom-Json; if ($j.clientPort) { return [int]$j.clientPort } } catch { }
  }
  $state = Join-Path $HomeDir "client-state.json"
  if (Test-Path $state) {
    try { $j = Get-Content $state -Raw | ConvertFrom-Json; if ($j.port) { return [int]$j.port } } catch { }
  }
  if ($env:CLIENT_PORT) { return [int]$env:CLIENT_PORT }
  return 8780
}

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $cand = Join-Path $env:ProgramFiles "nodejs\node.exe"
  if (Test-Path $cand) { return $cand }
  return "node"
}

function Start-Svc([string]$action, [bool]$wait) {
  try {
    $sh = New-Object -ComObject WScript.Shell
    $node = Find-Node
    $cmd = "`"$node`" `"$scriptDir\service.mjs`" $action"
    $sh.Run($cmd, 0, $wait) | Out-Null
  } catch { }
}

function Test-Client {
  $port = Read-Port
  try {
    Invoke-RestMethod -Uri ("http://127.0.0.1:$port/api/health") -TimeoutSec 2 -UseBasicParsing | Out-Null
    return $true
  } catch { return $false }
}

function Get-Status {
  $port = Read-Port
  try { return Invoke-RestMethod -Uri ("http://127.0.0.1:$port/api/status") -TimeoutSec 4 -UseBasicParsing } catch { return $null }
}

function Ensure-Services {
  if (Test-Client) { return $true }
  Start-Svc "start" $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 400
    if (Test-Client) { return $true }
  }
  return $false
}

function Open-Client {
  if (-not (Ensure-Services)) {
    $icon.ShowBalloonTip(4000, "Agent Link", "客户端服务没起来。看日志：" + (Join-Path $HomeDir "log\client.log"), [System.Windows.Forms.ToolTipIcon]::Warning)
    return
  }
  # 2026-11-28 根因修：改拉应用壳（单实例锁会聚焦已有窗口）；Start-Process URL 每次双击都往浏览器新开标签，是标签堆积源。
  $shellDir = Join-Path (Split-Path -Parent $scriptDir) "agent-link-shell"
  $shellExe = Join-Path $shellDir "node_modules\electron\dist\electron.exe"
  if (Test-Path $shellExe) {
    Start-Process -FilePath $shellExe -ArgumentList ("`"" + $shellDir + "`"") -WorkingDirectory $shellDir
    return
  }
  Start-Process ("http://127.0.0.1:" + (Read-Port) + "/")
}

function Open-CurrentPanel {
  if (-not (Ensure-Services)) {
    $icon.ShowBalloonTip(4000, "Agent Link", "客户端服务没起来。看日志：" + (Join-Path $HomeDir "log\client.log"), [System.Windows.Forms.ToolTipIcon]::Warning)
    return
  }
  Start-Process ("http://127.0.0.1:" + (Read-Port) + "/open")
}

function Get-Summary {
  $st = Get-Status
  if (-not $st) { return "客户端未响应（端口 " + (Read-Port) + "）" }
  $lines = @()
  $lines += "上次选择：" + $st.current
  foreach ($i in $st.instances) {
    $t = ""
    if ($i.transport -eq "ssh" -and $i.tunnel -and $i.tunnel.state) { $t = "（通道 " + $i.tunnel.state + "）" }
    $lines += $i.label + "  " + $i.statusLabel + $t
  }
  return ($lines -join "`n")
}

function Update-Tooltip {
  $st = Get-Status
  if (-not $st) {
    $icon.Text = "Agent Link · 客户端未响应"
    return
  }
  $online = 0
  foreach ($i in $st.instances) { if ($i.status -eq "online") { $online++ } }
  $text = "Agent Link · 在线 " + $online + "/" + $st.instances.Count + " · " + $st.current
  if ($text.Length -gt 60) { $text = $text.Substring(0, 60) }
  $icon.Text = $text
}

$icon = New-Object System.Windows.Forms.NotifyIcon
$icon.Text = "Agent Link"
$icon.Icon = [System.Drawing.SystemIcons]::Application
$icon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen = $menu.Items.Add("打开客户端（实例列表）")
$miPanel = $menu.Items.Add("打开当前实例面板")
$miStatus = $menu.Items.Add("状态")
$menu.Items.Add("-") | Out-Null
$miExit = $menu.Items.Add("退出（停止服务）")

$miOpen.add_Click({ Open-Client })
$miPanel.add_Click({ Open-CurrentPanel })
$miStatus.add_Click({
  $text = Get-Summary
  if ($text.Length -gt 250) { $text = $text.Substring(0, 250) }
  $icon.ShowBalloonTip(6000, "Agent Link 状态", $text, [System.Windows.Forms.ToolTipIcon]::Info)
  Update-Tooltip
})
$miExit.add_Click({
  $icon.Visible = $false
  Start-Svc "stop" $true
  [System.Windows.Forms.Application]::Exit()
})
$menu.add_Opening({ Update-Tooltip })

$icon.ContextMenuStrip = $menu
$icon.add_DoubleClick({ Open-Client })

Update-Tooltip
[System.Windows.Forms.Application]::Run()
try { $mutex.ReleaseMutex() } catch { }
$icon.Dispose()