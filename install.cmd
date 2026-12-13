@echo off
rem 兼容旧入口：install.cmd 现在只是 deploy.mjs 的转发壳（install / --remove / status）。
rem 真正的跨平台自启逻辑只在 deploy.mjs 里，别在这儿另写一套。
setlocal
set "DIR=%~dp0"
if "%~1"=="--remove" (
  node "%DIR%ops\deploy.mjs" uninstall
  goto :eof
)
if "%~1"=="" (
  node "%DIR%ops\deploy.mjs" install
  goto :eof
)
node "%DIR%ops\deploy.mjs" %*