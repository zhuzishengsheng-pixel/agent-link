$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WbGwEnv {
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int c, ref PBI p, int l, out int rl);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(int a, bool inh, int pid);
  [DllImport("kernel32.dll")] public static extern bool ReadProcessMemory(IntPtr h, IntPtr b, byte[] buf, int size, out int read);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct PBI { public IntPtr R1; public IntPtr PebBaseAddress; public IntPtr R2a; public IntPtr R2b; public IntPtr UniqueProcessId; public IntPtr R3; }
}
'@
function Read-EnvBlock([int]$procId) {
  $h = [WbGwEnv]::OpenProcess(0x0410, $false, $procId)
  if ($h -eq [IntPtr]::Zero) { return $null }
  try {
    $pbi = New-Object WbGwEnv+PBI; $rl = 0
    $st = [WbGwEnv]::NtQueryInformationProcess($h, 0, [ref]$pbi, [System.Runtime.InteropServices.Marshal]::SizeOf($pbi), [ref]$rl)
    if ($st -ne 0) { return $null }
    $b = New-Object byte[] 8; $rd = 0
    [WbGwEnv]::ReadProcessMemory($h, [IntPtr]::Add($pbi.PebBaseAddress, 0x20), $b, 8, [ref]$rd) | Out-Null
    $pp = [IntPtr][System.BitConverter]::ToInt64($b, 0)
    [WbGwEnv]::ReadProcessMemory($h, [IntPtr]::Add($pp, 0x80), $b, 8, [ref]$rd) | Out-Null
    $ep = [IntPtr][System.BitConverter]::ToInt64($b, 0)
    [WbGwEnv]::ReadProcessMemory($h, [IntPtr]::Add($pp, 0x3F0), $b, 8, [ref]$rd) | Out-Null
    $envSize = [System.BitConverter]::ToInt64($b, 0)
    $want = [int][Math]::Min([Math]::Max($envSize, 4096), 262144)
    $buf = New-Object byte[] $want
    $ok = [WbGwEnv]::ReadProcessMemory($h, $ep, $buf, $want, [ref]$rd)
    if (-not $ok -or $rd -le 0) { return $null }
    $txt = [System.Text.Encoding]::Unicode.GetString($buf, 0, $rd)
    $map = @{}
    foreach ($item in ($txt -split "`0")) {
      $kv = $item -split '=', 2
      if ($kv.Count -eq 2 -and $kv[0]) { $map[$kv[0]] = $kv[1] }
    }
    return $map
  } finally { [WbGwEnv]::CloseHandle($h) | Out-Null }
}
$cands = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'codebuddy.*--prewarm' }
foreach ($c in $cands) {
  $map = Read-EnvBlock ([int]$c.ProcessId)
  if ($map -and $map['SERVER__PORT'] -and $map['CODEBUDDY_GATEWAY_PASSWORD']) {
    $obj = @{ host = $map['SERVER__HOST']; port = [int]$map['SERVER__PORT']; password = $map['CODEBUDDY_GATEWAY_PASSWORD']; pid = [int]$c.ProcessId }
    Write-Output ($obj | ConvertTo-Json -Compress)
    exit 0
  }
}
Write-Output '{"error":"NO_PREWARM"}'