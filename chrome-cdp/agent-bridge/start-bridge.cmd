@echo off
rem Portable Agent Bridge relay launcher (idempotent). Binds 127.0.0.1 only.
setlocal
cd /d "%~dp0"

set "PORT=%DSH_AGENT_BRIDGE_PORT%"
if not defined PORT set "PORT=9231"

set "PY=%DSH_AGENT_BRIDGE_PYTHON%"
if defined PY if not exist "%PY%" set "PY="
for %%V in (314 313 312 311 310 39 38) do (
  if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\pythonw.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python%%V\pythonw.exe"
  if not defined PY if exist "%ProgramFiles%\Python%%V\pythonw.exe" set "PY=%ProgramFiles%\Python%%V\pythonw.exe"
)
if not defined PY (
  for %%C in (pythonw.exe) do (
    if not defined PY if not "%%~$PATH:C"=="" (
      echo "%%~$PATH:C" | findstr /i /c:"\Microsoft\WindowsApps\" >nul 2>&1
      if errorlevel 1 set "PY=%%~$PATH:C"
    )
  )
)
if not defined PY (
  echo Python 3.8+ was not found. Install Python 3.8+ and retry.
  exit /b 1
)

"%SystemRoot%\System32\curl.exe" -s -m 2 http://127.0.0.1:%PORT%/health | findstr /c:"\"ok\": true" >nul 2>&1
if not errorlevel 1 exit /b 0

netstat -ano | findstr /c:":%PORT% " | findstr /i "LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo Port %PORT% is occupied by a relay from another location; stop it first.
  exit /b 2
)

start "" /b "%PY%" "%~dp0server.py"
"%SystemRoot%\System32\ping.exe" -n 3 127.0.0.1 >nul 2>&1
"%SystemRoot%\System32\curl.exe" -s -m 2 http://127.0.0.1:%PORT%/health | findstr /c:"\"ok\": true" >nul 2>&1
if errorlevel 1 (
  echo The relay did not start successfully.
  exit /b 3
)
echo Agent Bridge is running on http://127.0.0.1:%PORT%
exit /b 0
