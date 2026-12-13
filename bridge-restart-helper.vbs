' bridge-restart-helper.vbs —— 只由 bridge-health.mjs 拉起的一次性重启助手。
' 参数：<exe 全路径> <pid1,pid2,...> <证据文件> <计划 id>
' 职责只有三件：杀指定 PID（精确到计划里那批）→ explorer.exe 拉起同一个 exe → 写证据。
' 不做判定、不读策略、不碰其它进程；判定在 Node 侧的安全闸里。
Option Explicit

Dim exe, pids, evidence, planId, fso, shell, f, arr, i, pid, rc

If WScript.Arguments.Count < 4 Then WScript.Quit 2
exe = WScript.Arguments(0)
pids = WScript.Arguments(1)
evidence = WScript.Arguments(2)
planId = WScript.Arguments(3)

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

Set f = fso.CreateTextFile(evidence, True, False)
f.WriteLine "{""id"":""" & Esc(planId) & """,""phase"":""start"",""at"":""" & IsoNow() & """,""exe"":""" & Esc(exe) & """,""pids"":""" & Esc(pids) & """}"
f.Close

arr = Split(pids, ",")
For i = 0 To UBound(arr)
  pid = Trim(arr(i))
  If Len(pid) > 0 Then
    rc = shell.Run("taskkill /PID " & pid & " /T /F", 0, True)
    Append "{""id"":""" & Esc(planId) & """,""phase"":""kill"",""at"":""" & IsoNow() & """,""pid"":" & pid & ",""exit"":" & rc & "}"
  End If
Next

WScript.Sleep 2500
rc = shell.Run("explorer.exe """ & exe & """", 0, False)
Append "{""id"":""" & Esc(planId) & """,""phase"":""launch"",""at"":""" & IsoNow() & """,""exit"":" & rc & "}"

WScript.Sleep 1500
Append "{""id"":""" & Esc(planId) & """,""phase"":""done"",""at"":""" & IsoNow() & """,""ok"":true}"

Sub Append(line)
  Dim g
  Set g = fso.OpenTextFile(evidence, 8, True)
  g.WriteLine line
  g.Close
End Sub

Function Esc(s)
  Esc = Replace(Replace(s, "\", "\\"), """", "\""")
End Function

Function IsoNow()
  Dim d
  d = Now
  IsoNow = Year(d) & "-" & Pad2(Month(d)) & "-" & Pad2(Day(d)) & "T" & _
           Pad2(Hour(d)) & ":" & Pad2(Minute(d)) & ":" & Pad2(Second(d)) & "+08:00"
End Function

Function Pad2(n)
  Pad2 = Right("0" & CStr(n), 2)
End Function