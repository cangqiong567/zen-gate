@echo off
title Zen Proxy for Cline
cd /d "%~dp0"
echo Starting Zen proxy...
echo (Close this window or press Ctrl+C to stop)
echo.
node proxy.js
echo.
echo Proxy stopped. Press any key to exit.
pause >nul
