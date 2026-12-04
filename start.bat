@echo off
rem Starts the bot and opens its app window. This console stays minimized;
rem use "Quit bot" in the app window (or close this console) to stop it.
cd /d "%~dp0"
if "%1"=="min" goto run
start "Discord App Audio Bot" /min "%~f0" min
exit /b
:run
call npm start
if errorlevel 1 pause
