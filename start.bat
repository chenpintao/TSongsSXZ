@echo off
setlocal
cd /d "%~dp0" || exit /b 1

set "NODE=node.exe"
if exist "%~dp0dependencies\nodejs-win-x64\node.exe" set "NODE=%~dp0dependencies\nodejs-win-x64\node.exe"
"%NODE%" --version >nul 2>&1
if errorlevel 1 (
    echo Node.js is not installed or is not on PATH. Install Node.js 24 LTS.
    goto fail
)
"%NODE%" -e "require('node:sqlite')" >nul 2>&1
if errorlevel 1 (
    echo This Node.js version does not support node:sqlite. Install Node.js 24 LTS.
    goto fail
)

"%NODE%" -e "require.resolve('express')" >nul 2>&1
if errorlevel 1 (
    echo Installing dependencies...
    call npm.cmd ci
    if errorlevel 1 goto fail
)

if /i "%~1"=="dev" set "DEV_MODE=1"
echo Starting TSongsSXZ. Press Ctrl+C to stop.
"%NODE%" server\index.js
if errorlevel 1 goto fail
exit /b 0

:fail
echo Startup failed. See the message above.
pause
exit /b 1
