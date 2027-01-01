@echo off
setlocal
if not "%~1"=="" goto arguments
node "%~dp0package-release.mjs" --interactive
set "EXITCODE=%ERRORLEVEL%"
pause
exit /b %EXITCODE%

:arguments
node "%~dp0package-release.mjs" %*
exit /b %ERRORLEVEL%
