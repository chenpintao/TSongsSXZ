@echo off
setlocal
cd /d "%~dp0" || exit /b 1

where node.exe >nul 2>&1
if errorlevel 1 (
    echo Node.js is not installed or is not on PATH. Install Node.js 24 LTS.
    goto fail
)
node -e "require('node:sqlite')" >nul 2>&1
if errorlevel 1 (
    echo This Node.js version does not support node:sqlite. Install Node.js 24 LTS.
    goto fail
)

node -e "require.resolve('express')" >nul 2>&1
if errorlevel 1 (
    echo Installing dependencies...
    call npm.cmd ci
    if errorlevel 1 goto fail
)

if /i "%~1"=="dev" set "DEV_MODE=1"
echo Starting TSongsSXZ. Press Ctrl+C to stop.
node server\index.js
if errorlevel 1 goto fail
exit /b 0

:fail
echo Startup failed. See the message above.
pause
exit /b 1
