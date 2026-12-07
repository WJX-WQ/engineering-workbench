@echo off
setlocal
set "WB_NODE=%~dp0release\win-unpacked\resources\runtime\node.exe"
if not exist "%WB_NODE%" (
  echo Desktop build not found. Run: workbench.cmd -Task desktop:pack
  echo Expected runtime: "%WB_NODE%"
  pause
  exit /b 1
)
"%WB_NODE%" "%~dp0scripts\launch-desktop.mjs"
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
