@echo off
setlocal
rem Uses a separate Cargo target directory, including when Meridian is running.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0package-release.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo Release packaging failed with exit code %EXITCODE%.
  pause
)
exit /b %EXITCODE%
