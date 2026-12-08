@echo off
title Joist Mailer - build portable exe
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Download the LTS version from https://nodejs.org , install it, then run this file again.
  pause
  exit /b 1
)

echo [1/2] Installing packages (first time takes a few minutes)...
call npm install
if errorlevel 1 goto fail

echo [2/2] Building the portable exe...
call npm run dist:win
if errorlevel 1 goto fail

echo.
echo Done! Your exe is in the "dist" folder: Joist-Mailer-Portable-1.0.0.exe
start "" "%~dp0dist"
pause
exit /b 0

:fail
echo.
echo Build failed - see the messages above.
pause
exit /b 1
