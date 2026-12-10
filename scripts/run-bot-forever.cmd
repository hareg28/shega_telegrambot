@echo off
setlocal
cd /d "%~dp0.."
set "NODE_OPTIONS=--use-system-ca"

:restart
echo [%date% %time%] Starting Shega bot polling service...
call npm run bot:polling
echo [%date% %time%] Bot polling service stopped. Restarting in 10 seconds...
timeout /t 10 /nobreak >nul
goto restart
