@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "NODE=node.exe"
if exist "%~dp0dependencies\nodejs-win-x64\node.exe" set "NODE=%~dp0dependencies\nodejs-win-x64\node.exe"
"%NODE%" --version >nul 2>&1
if errorlevel 1 (
    echo Node.js is required. Install Node.js 24 LTS or newer.
    exit /b 1
)
"%NODE%" scripts\start-with-music.js
if errorlevel 1 pause
