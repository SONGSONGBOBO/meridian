@echo off
setlocal
rem Meridian release packaging wrapper: stop running Meridian apps, then build and package.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0package-release.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo Release packaging failed with exit code %EXITCODE%.
  pause
)
exit /b %EXITCODE%
