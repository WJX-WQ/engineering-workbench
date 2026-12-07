@echo off
setlocal
cd /d "%~dp0"
set "WB_TASK=%~1"
if /i "%WB_TASK%"=="-Task" set "WB_TASK=%~2"
if "%WB_TASK%"=="" set "WB_TASK=desktop:start"
set "WB_VALID="
for %%T in (install dev build start seed test test:e2e verify desktop:prepare desktop:start desktop:dev desktop:pack desktop:dist test:desktop verify:desktop) do if "%WB_TASK%"=="%%T" set "WB_VALID=1"
if not defined WB_VALID (
  echo Usage: workbench.cmd -Task desktop:start^|desktop:dev^|desktop:pack^|desktop:dist^|test:desktop^|verify:desktop^|install^|dev^|build^|start^|seed^|test^|test:e2e^|verify
  exit /b 1
)
set "WB_NODE=node"
where node >nul 2>nul
if errorlevel 1 goto bundled_node
goto find_pnpm
:bundled_node
set "WB_NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%WB_NODE%" (
  echo Node.js was not found. Install Node.js 22.12 or later.
  exit /b 1
)
set "PATH=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin;%PATH%"
:find_pnpm
where pnpm >nul 2>nul
if not errorlevel 1 goto system_pnpm
set "WB_PNPM=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs"
if not exist "%WB_PNPM%" (
  echo pnpm was not found. Install pnpm 11 before continuing.
  exit /b 1
)
if "%WB_TASK%"=="install" (
  "%WB_NODE%" "%WB_PNPM%" install --frozen-lockfile
) else (
  "%WB_NODE%" "%WB_PNPM%" run "%WB_TASK%"
)
exit /b %errorlevel%
:system_pnpm
if "%WB_TASK%"=="install" (
  call pnpm install --frozen-lockfile
) else (
  call pnpm run "%WB_TASK%"
)
exit /b %errorlevel%
