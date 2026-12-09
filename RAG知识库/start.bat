@echo off
rem Start RAG server (8000) + web (3000). Logic is in scripts\start.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1" %*
if errorlevel 1 pause
