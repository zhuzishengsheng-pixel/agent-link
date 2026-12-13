' agent-link 无黑窗启动器（Windows 专用，供计划任务/快捷方式调用）。
' 只调用 service.mjs start —— 幂等，重复运行不会起第二套；启动逻辑只在 service.mjs 里有一份。
' 可选 --tray：额外起托盘图标（tray.ps1，纯便利件，不是服务）。
Option Explicit
Dim sh, fso, dir, node, cmd, i, wantTray

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir

wantTray = False
For i = 0 To WScript.Arguments.Count - 1
  If LCase(WScript.Arguments(i)) = "--tray" Then wantTray = True
Next

' 优先用 PATH 里的 node；没有就退回 %ProgramFiles%\nodejs\node.exe（用环境变量展开，不写死盘符）
node = "node"
On Error Resume Next
Err.Clear
sh.Run node & " --version", 0, True
If Err.Number <> 0 Then
  Err.Clear
  Dim fallback
  fallback = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
  If fso.FileExists(fallback) Then node = """" & fallback & """"
End If
On Error GoTo 0

' Long-lived authorization: user always approves directly; keep L3 approvals valid 7 days instead of 10 min.
sh.Environment("PROCESS")("AGENT_LINK_APPROVAL_TTL_MS") = "604800000"
' Wake pointer: one short [COORD] per unread batch into the live session; message bodies live in the mailbox.
sh.Environment("PROCESS")("AGENT_LINK_WB_NOTIFY") = "1"

cmd = node & " """ & dir & "\service.mjs"" start"
sh.Run cmd, 0, False

If wantTray Then
  sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\tray.ps1""", 0, False
End If