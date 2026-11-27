@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 or newer to run the dashboard.
  pause
  exit /b 1
)
node server.mjs --open
pause
