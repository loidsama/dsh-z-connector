@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found in PATH.
    pause
    exit /b 1
)
if "%~1"=="" (
    node "%~dp0scripts\uninstall.mjs" --yes
) else (
    node "%~dp0scripts\uninstall.mjs" %*
)
set EXIT_CODE=%errorlevel%
echo.
pause
exit /b %EXIT_CODE%
