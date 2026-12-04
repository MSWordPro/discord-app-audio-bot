@echo off
rem Starts the bot with no console and opens its app window.
rem To stop it: Quit bot in the window, or right-click the tray icon > Quit bot.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Run install.bat first. & pause & exit /b 1)
if not exist node_modules (echo Dependencies are missing. Run install.bat first. & pause & exit /b 1)
wscript "%~dp0start-hidden.vbs"
