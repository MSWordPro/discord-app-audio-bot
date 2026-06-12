@echo off
echo Discord App Audio Bot -- Installer
echo ====================================
echo.
echo This will install Node.js (if needed) and all npm packages.
echo Administrator rights are required.
echo.
pause

powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File ""%~dp0install.ps1""' -Verb RunAs -Wait"
echo.
echo Done. Check the window above for any errors.
pause
