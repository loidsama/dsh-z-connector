@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found in PATH.
    echo Please install Node.js 22 LTS ^>= 22.13.0 from https://nodejs.org/ and run install.bat again.
    pause
    exit /b 1
)
node "%~dp0scripts\install-wizard.mjs" %*
set EXIT_CODE=%errorlevel%
echo.
if not "%~1"=="--no-pause" pause
exit /b %EXIT_CODE%
