@echo off
call "%~dp0chrome-cdp\agent-bridge\start-bridge.cmd"
exit /b %errorlevel%
