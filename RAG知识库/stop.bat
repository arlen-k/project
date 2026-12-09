@echo off
rem Stop RAG services. Logic is in scripts\stop.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\stop.ps1"
ping -n 3 127.0.0.1 >nul
