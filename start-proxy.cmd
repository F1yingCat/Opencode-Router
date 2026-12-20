@echo off
setlocal
cd /d "%~dp0"
node proxy.mjs
set "code=%errorlevel%"
if not "%code%"=="0" pause
exit /b %code%
