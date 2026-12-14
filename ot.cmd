@echo off
setlocal
set "PYTHONPATH=%~dp0;%PYTHONPATH%"
set "PYTHONUTF8=1"
if not exist "%~dp0venv\Scripts\python.exe" goto system
"%~dp0venv\Scripts\python.exe" -B -m scripts.ot %*
exit /b %errorlevel%
:system
python -B -m scripts.ot %*
exit /b %errorlevel%
