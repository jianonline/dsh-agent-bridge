@echo off
rem Portable Agent Bridge relay launcher (idempotent). Binds 127.0.0.1:9231 only.
setlocal
cd /d "%~dp0"

set "PY="
for %%P in (
  "%LOCALAPPDATA%\Programs\Python\Python312\pythonw.exe"
  "%LOCALAPPDATA%\Programs\Python\Python311\pythonw.exe"
  "%LOCALAPPDATA%\Programs\Python\Python310\pythonw.exe"
) do if not defined PY if exist "%%~P" set "PY=%%~P"
if not defined PY for %%C in (pythonw.exe) do set "PY=%%~$PATH:C"
if not defined PY (
  echo Python 3 was not found. Install Python 3.8+ and retry.
  exit /b 1
)

"%SystemRoot%\System32\curl.exe" -s -m 2 http://127.0.0.1:9231/health | findstr /c:"\"ok\": true" >nul 2>&1
if not errorlevel 1 exit /b 0

netstat -ano | findstr /c:":9231 " | findstr /i "LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo Port 9231 is occupied by a relay from another location; stop it first.
  exit /b 2
)

start "" /b "%PY%" "%~dp0server.py"
"%SystemRoot%\System32\ping.exe" -n 3 127.0.0.1 >nul 2>&1
"%SystemRoot%\System32\curl.exe" -s -m 2 http://127.0.0.1:9231/health | findstr /c:"\"ok\": true" >nul 2>&1
if errorlevel 1 (
  echo The relay did not start successfully.
  exit /b 3
)
echo Agent Bridge is running on http://127.0.0.1:9231
exit /b 0