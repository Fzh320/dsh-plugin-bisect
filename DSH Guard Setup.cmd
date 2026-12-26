@echo off
chcp 65001 >nul
node "%~dp0bin\dsh-plugin-bisect.mjs" --setup
if errorlevel 1 pause
