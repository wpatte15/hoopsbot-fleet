@echo off
REM HoopsMatic 73-9 fleet launcher (Windows).
REM Usage:  start.bat [tabs]     e.g.  start.bat 16
REM First run only: installs deps + downloads Chromium (~150MB).

cd /d "%~dp0"

if not exist "node_modules\puppeteer" (
  echo First run: installing dependencies and Chromium ^(one-time, ~150MB^)...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo npm install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

set TABS=%1
node run.js %TABS%
pause
