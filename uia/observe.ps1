param(
  [string]$TitleLike = "",
  [int]$Max = 300,
  [string]$Action = "observe",
  [string]$NameLike = ""
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

function Out-Json($obj) {
  $obj | ConvertTo-Json -Depth 6 -Compress
}

$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Window)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)

$target = $null
foreach ($w in $wins) {
  try {
    if ($TitleLike -eq "" -or $w.Current.Name -like "*$TitleLike*") { $target = $w; break }
  } catch { }
}
if (-not $target) {
  Out-Json @{ ok = $false; code = "NO_WINDOW"; message = "no window matching '$TitleLike'" }
  exit 0
}

$info = @{
  name = $target.Current.Name
  pid = $target.Current.ProcessId
  offscreen = $target.Current.IsOffscreen
  rect = $target.Current.BoundingRectangle
}
if ($info.offscreen) {
  Out-Json @{ ok = $false; code = "WINDOW_NOT_VISIBLE"; message = "window is minimized/offscreen"; window = $info }
  exit 0
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$all = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants,
  [System.Windows.Automation.Condition]::TrueCondition)
$sw.Stop()

$items = New-Object System.Collections.ArrayList
$named = 0
$i = 0
foreach ($e in $all) {
  if ($i -ge $Max) { break }
  try {
    $cur = $e.Current
    $name = $cur.Name
    if ($name -and $name.Trim().Length -gt 0) { $named++ }
    $invokable = $false
    try { $p = $null; $invokable = $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p) } catch { }
    $editable = $false
    try { $p2 = $null; $editable = $e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p2) } catch { }
    $r = $cur.BoundingRectangle
    [void]$items.Add(@{
      type = ($cur.ControlType.ProgrammaticName -replace '^ControlType\.', '')
      name = $name
      autoId = $cur.AutomationId
      enabled = $cur.IsEnabled
      offscreen = $cur.IsOffscreen
      invokable = $invokable
      editable = $editable
      x = [int]$r.X
      y = [int]$r.Y
      w = [int]$r.Width
      h = [int]$r.Height
    })
  } catch { }
  $i++
}

$result = @{
  ok = $true
  action = $Action
  window = $info
  readMs = [int]$sw.ElapsedMilliseconds
  total = $all.Count
  named = $named
  returned = $items.Count
  items = $items
}

if ($Action -eq "find") {
  $hit = $items | Where-Object { $_.name -like "*$NameLike*" } | Select-Object -First 5
  $result.found = @($hit)
}

Out-Json $result
