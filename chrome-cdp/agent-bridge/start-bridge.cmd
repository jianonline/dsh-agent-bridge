@echo off
rem Canonical Agent Bridge relay launcher; only starts this Program Files copy.
cd /d "%~dp0"
set "DSH_AGENT_BRIDGE_DEPLOYMENT=program-files"
curl -s -m 2 http://127.0.0.1:9231/health | findstr /c:"program-files" >nul 2>&1
if not errorlevel 1 exit /b 0
netstat -ano | findstr /c:":9231 " | findstr /i "LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo Port 9231 is occupied by a different relay; stop it before starting this copy.
  exit /b 2
)
start "" /b "C:\Users\HERMIT\AppData\Local\Programs\Python\Python312\pythonw.exe" "%~dp0server.py"
"%SystemRoot%\System32\ping.exe" -n 3 127.0.0.1 >nul 2>&1
curl -s -m 2 http://127.0.0.1:9231/health | findstr /c:"program-files" >nul 2>&1
if errorlevel 1 (
  echo The Program Files relay did not start successfully.
  exit /b 3
)
echo Program Files Agent Bridge is running on http://127.0.0.1:9231
exit /b 0
