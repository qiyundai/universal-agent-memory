@echo off
setlocal
set "UAM_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%UAM_POWERSHELL%" -NoLogo -NoProfile -Sta -ExecutionPolicy Bypass -File "%~dp0UAM-Onboarding.ps1" %*
if errorlevel 1 pause
