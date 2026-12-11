@echo off
title ETA Tracker Prototype (Port 3001) - keep this window open
cd /d "%~dp0"
set "PATH=%~dp0runtime\node;%PATH%"
set "PORT=3001"
if not exist node_modules (
  echo Installing for first time...
  set PUPPETEER_SKIP_DOWNLOAD=1
  call npm install --no-audit --no-fund
)
start "" cmd /c "ping -n 4 127.0.0.1 >nul & start http://localhost:3001"
node server.js
pause
