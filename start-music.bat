@echo off
setlocal
cd /d "%~dp0" || exit /b 1
where node.exe >nul 2>&1
if errorlevel 1 (
    echo Node.js is required. Install Node.js 24 LTS or newer.
    exit /b 1
)
node scripts\start-with-music.js
if errorlevel 1 pause
