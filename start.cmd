@echo off
rem Keeps Agent Chat running: starts it again after an update (exit code 75) or a crash.
rem "start.cmd quiet" doesn't open the browser; that's what runs when you sign in to Windows.
title Agent Chat
cd /d "%~dp0"
set AGENT_CHAT_LOOP=1
if not "%~1"=="quiet" start "" http://127.0.0.1:4317
:run
node server.js
if %errorlevel%==0 exit /b
if not %errorlevel%==75 ping -n 6 127.0.0.1 >nul
goto run
