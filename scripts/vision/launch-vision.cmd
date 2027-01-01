@echo off
setlocal

set "LAUNCHER_DIR=%~dp0"
for %%I in ("%LAUNCHER_DIR%.") do set "ROOT=%%~fI"
set "HAS_DESKTOP=0"
set "HAS_SERVER=0"
if exist "%ROOT%\meridian-desktop.exe" set "HAS_DESKTOP=1"
if exist "%ROOT%\meridian-server.exe" set "HAS_SERVER=1"
if "%HAS_DESKTOP%"=="1" goto target_found
if "%HAS_SERVER%"=="1" goto target_found

if /I not "%~nx0"=="launch-vision.cmd" goto no_app
if /I not "%ROOT:~-15%"=="\scripts\vision" goto no_app
for %%I in ("%ROOT%\..\..") do set "PARENT_ROOT=%%~fI"
if not exist "%PARENT_ROOT%\meridian-desktop.exe" if not exist "%PARENT_ROOT%\meridian-server.exe" goto parent_no_app
set "ROOT=%PARENT_ROOT%"
if exist "%ROOT%\meridian-desktop.exe" set "HAS_DESKTOP=1"
if exist "%ROOT%\meridian-server.exe" set "HAS_SERVER=1"
goto target_found

:parent_no_app
set "ROOT=%PARENT_ROOT%"
goto no_app

:target_found
set "LAUNCH_TARGET="
set "PACKAGE_TARGET="
if "%HAS_DESKTOP%"=="1" set "LAUNCH_TARGET=%ROOT%\meridian-desktop.exe"
if "%HAS_DESKTOP%"=="1" set "PACKAGE_TARGET=portable"
if "%HAS_SERVER%"=="1" set "PACKAGE_TARGET=server"
if "%HAS_DESKTOP%"=="1" if "%HAS_SERVER%"=="1" set "PACKAGE_TARGET=portable+server"
if not defined LAUNCH_TARGET if "%HAS_SERVER%"=="1" set "LAUNCH_TARGET=%ROOT%\meridian-server.exe"

set "SETUP_SCRIPT="
if exist "%ROOT%\scripts\vision\setup-env.ps1" set "SETUP_SCRIPT=%ROOT%\scripts\vision\setup-env.ps1"
if exist "%LAUNCHER_DIR%setup-env.ps1" set "SETUP_SCRIPT=%LAUNCHER_DIR%setup-env.ps1"

set "HAS_PYTHON_HELPERS=0"
if defined SETUP_SCRIPT set "HAS_PYTHON_HELPERS=1"
set "VISION_PYTHON="
set "RUNTIME_SOURCE="
set "INVALID_PYTHON_ENV=0"
if "%HAS_PYTHON_HELPERS%"=="0" goto runtime_detected
if not defined MERIDIAN_VISION_PYTHON goto detect_default_runtime
if "%MERIDIAN_VISION_PYTHON:~1,2%"==":\" goto python_env_absolute
if "%MERIDIAN_VISION_PYTHON:~1,2%"==":/" goto python_env_absolute
if "%MERIDIAN_VISION_PYTHON:~0,2%"=="\\" goto python_env_absolute
goto invalid_python_env

:python_env_absolute
if not exist "%MERIDIAN_VISION_PYTHON%" goto invalid_python_env
if exist "%MERIDIAN_VISION_PYTHON%\" goto invalid_python_env
set "VISION_PYTHON=%MERIDIAN_VISION_PYTHON%"
set "RUNTIME_SOURCE=MERIDIAN_VISION_PYTHON"
goto runtime_detected

:invalid_python_env
set "INVALID_PYTHON_ENV=1"

:detect_default_runtime
if not defined LOCALAPPDATA goto runtime_detected
if not "%LOCALAPPDATA:~1,2%"==":\" if not "%LOCALAPPDATA:~1,2%"==":/" if not "%LOCALAPPDATA:~0,2%"=="\\" goto runtime_detected
set "DEFAULT_RUNTIME_DIR=%LOCALAPPDATA%\MeridianVision\runtime"
set "DEFAULT_VISION_PYTHON=%DEFAULT_RUNTIME_DIR%\Scripts\python.exe"
set "DEFAULT_RUNTIME_MARKER=%DEFAULT_RUNTIME_DIR%\.meridian-vision-env.json"
if not exist "%DEFAULT_RUNTIME_MARKER%" goto runtime_detected
if exist "%DEFAULT_RUNTIME_MARKER%\" goto runtime_detected
if not exist "%DEFAULT_VISION_PYTHON%" goto runtime_detected
if exist "%DEFAULT_VISION_PYTHON%\" goto runtime_detected
set "VISION_PYTHON=%DEFAULT_VISION_PYTHON%"
set "RUNTIME_SOURCE=default runtime"

:runtime_detected
if /I "%~1"=="--check" goto check_mode
if not "%~1"=="" goto invalid_arg
goto launch

:check_mode
if not "%~2"=="" goto extra_check_arg
echo [Meridian Vision] Launcher check
echo   Launcher root: "%ROOT%"
echo   Package target: %PACKAGE_TARGET%
echo   Executable: "%LAUNCH_TARGET%"
if /I "%PACKAGE_TARGET%"=="server" echo   Launch mode: local server (--host 127.0.0.1)
if "%HAS_PYTHON_HELPERS%"=="0" goto check_native_only
if "%INVALID_PYTHON_ENV%"=="1" call :print_invalid_env_warning
if not defined VISION_PYTHON goto check_annotation_only
echo   Python runtime: "%VISION_PYTHON%"
echo   Runtime source: %RUNTIME_SOURCE%
echo   Mode: runtime-enabled
exit /b 0

:check_annotation_only
echo   Python runtime: not found
if exist "%ROOT%\vision-runtime\meridian-vision-burn.exe" goto check_companions
if exist "%ROOT%\vision-runtime\onnxruntime.dll" goto check_companions
if defined MERIDIAN_VISION_BURN goto check_companions
if defined MERIDIAN_VISION_ORT_DLL goto check_companions
echo   Mode: annotation-only
call :print_python_guidance
exit /b 0

:check_companions
echo   Mode: local native components configured. Verify availability in Vision.
exit /b 0

:check_native_only
echo   Python runtime: not included by this package
echo   Mode: native runtime (no Python discovery)
exit /b 0

:launch
if "%HAS_PYTHON_HELPERS%"=="0" goto launch_native
if "%INVALID_PYTHON_ENV%"=="1" call :print_invalid_env_warning
if not defined VISION_PYTHON goto launch_annotation_only
set "MERIDIAN_VISION_PYTHON=%VISION_PYTHON%"
echo [Meridian Vision] Python runtime: "%VISION_PYTHON%"
goto launch_target

:launch_native
set "MERIDIAN_VISION_PYTHON="
echo [Meridian Vision] Native runtime package; no Python lookup is performed.
goto launch_target

:launch_annotation_only
set "MERIDIAN_VISION_PYTHON="
if exist "%ROOT%\vision-runtime\meridian-vision-burn.exe" goto launch_target
if exist "%ROOT%\vision-runtime\onnxruntime.dll" goto launch_target
if defined MERIDIAN_VISION_BURN goto launch_target
if defined MERIDIAN_VISION_ORT_DLL goto launch_target
echo [Meridian Vision] Python runtime not found; starting in annotation-only mode.
call :print_python_guidance

:launch_target
if /I "%PACKAGE_TARGET%"=="server" goto launch_server
start "" "%LAUNCH_TARGET%"
if errorlevel 1 goto launch_failed
exit /b 0

:launch_server
echo [Meridian Vision] Starting local server on 127.0.0.1. Open the URL shown in the server window.
start "" "%LAUNCH_TARGET%" --host 127.0.0.1
if errorlevel 1 goto launch_failed
exit /b 0

:launch_failed
>&2 echo ERROR: Failed to start Meridian Vision.
exit /b 1

:invalid_arg
>&2 echo ERROR: unsupported argument: "%~1"
>&2 echo Usage: "%~nx0" [--check]
exit /b 2

:extra_check_arg
>&2 echo ERROR: unexpected argument: "%~2"
>&2 echo Usage: "%~nx0" [--check]
exit /b 2

:no_app
set "HAS_INSTALLER=0"
for %%F in ("%ROOT%\*-setup.exe") do if exist "%%~fF" set "HAS_INSTALLER=1"
if "%HAS_INSTALLER%"=="1" goto installer_only
>&2 echo ERROR: No runnable Meridian Vision executable was found.
>&2 echo Looked for meridian-desktop.exe or meridian-server.exe in:
>&2 echo   "%ROOT%"
>&2 echo Extract the package if you are running this from inside a ZIP archive.
exit /b 1

:installer_only
>&2 echo ERROR: This package contains only the Meridian Vision installer.
>&2 echo Run the *-setup.exe file in "%ROOT%" to install Meridian Vision first.
>&2 echo This launcher only starts loose portable or server packages.
exit /b 1

:print_invalid_env_warning
>&2 echo WARNING: MERIDIAN_VISION_PYTHON must be an absolute path to an existing file: "%MERIDIAN_VISION_PYTHON%"
goto :eof

:print_python_guidance
echo [Meridian Vision] Annotation and dataset export work without Python.
echo [Meridian Vision] Training, OCR and inference need a local runtime; nothing was downloaded.
if not defined SETUP_SCRIPT goto guidance_generic
if not defined DEFAULT_RUNTIME_DIR goto guidance_generic
echo   powershell -NoProfile -ExecutionPolicy Bypass -File "%SETUP_SCRIPT%" -EnvDir "%DEFAULT_RUNTIME_DIR%" -Accelerator cpu
echo   powershell -NoProfile -ExecutionPolicy Bypass -File "%SETUP_SCRIPT%" -EnvDir "%DEFAULT_RUNTIME_DIR%" -Accelerator cuda128
echo   Default runtime path: "%DEFAULT_RUNTIME_DIR%"
echo   Alternatively, set MERIDIAN_VISION_PYTHON to an existing interpreter file.
goto :eof

:guidance_generic
echo   Run scripts\vision\setup-env.ps1 with -EnvDir, -Accelerator cpu or cuda128.
echo   Then set MERIDIAN_VISION_PYTHON to the runtime's Scripts\python.exe.
goto :eof
