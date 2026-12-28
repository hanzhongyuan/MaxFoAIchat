@echo off
setlocal
cd /d "%~dp0" || exit /b 1
chcp 65001 >nul
title MaxFoAIchat Server Maintenance
set "NODE=node.exe"
if exist "%~dp0runtime\node.exe" set "NODE=%~dp0runtime\node.exe"
"%NODE%" -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major===24 && minor>=15?0:1)" >nul 2>&1
if errorlevel 1 (
  echo Node.js 24.15 to 24.x is required. See ops\cloud\MAINTENANCE.md
  pause
  exit /b 1
)
if not exist "node_modules\pg\package.json" (
  echo Please run npm ci --omit=dev --ignore-scripts in this folder first.
  pause
  exit /b 1
)
"%NODE%" src\cloud\maintenance\main.ts --open
if errorlevel 1 (
  pause
  exit /b 1
)
