@echo off
rem 以允许未签名扩展 service 的环境变量启动 WorkBuddy。
rem 仅当 WorkBuddy 未运行时才会启动；已在运行则直接退出，不重启、不打断现有会话。
setlocal
tasklist /FI "IMAGENAME eq WorkBuddy.exe" 2>nul | find /I "WorkBuddy.exe" >nul
if not errorlevel 1 (
  echo WorkBuddy is running. Close it yourself first, then run this again.
  exit /b 2
)
set WB_ALLOW_UNSIGNED_EXTENSION_SERVICE=1
start "" "F:\Workbuddy\WorkBuddy.exe"
endlocal