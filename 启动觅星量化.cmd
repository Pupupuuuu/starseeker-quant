@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0StarSeeker.ps1" start
if errorlevel 1 (
  echo.
  pause
  exit /b 1
)
