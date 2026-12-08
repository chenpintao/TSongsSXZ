@echo off
setlocal
cd /d "%~dp0"
echo TSongsSXZ Windows deployment package
echo.
set /p "SERVER_IP=Server address (for example 192.168.1.50:3000): "
if not defined SERVER_IP (
  echo Server address is required. Packaging cancelled.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\package-windows.ps1" -ServerIp "%SERVER_IP%"
set "RESULT=%ERRORLEVEL%"
echo.
if not "%RESULT%"=="0" (
  echo Packaging failed. See the error above.
) else (
  echo Packaging completed. See the dist folder.
)
pause
exit /b %RESULT%
