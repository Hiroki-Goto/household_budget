@echo off
cd /d "%~dp0"
start "Household Server" /D "%~dp0" cmd /c py -3 py\server.py
exit /b 0
