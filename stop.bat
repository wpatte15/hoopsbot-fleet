@echo off
REM One-click pause for the fleet. Nothing is lost: records.log,
REM best-lineups.md, and screenshots all persist on disk, and the record
REM baseline is re-read from records.log on restart.
REM Resume with:  start.bat 24
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*run.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Start-Sleep 2; Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*\.cache\puppeteer\*' } | Stop-Process -Force"
echo.
echo Fleet stopped. Records and leaderboard are safe.
echo Resume any time with:  start.bat 24
pause
