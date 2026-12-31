@echo off
rem ---------------------------------------------------------------
rem  Agent Relay Console launcher
rem
rem  ASCII only inside this .bat: cmd reads batch files with the OEM
rem  codepage, so UTF-8 Chinese here breaks the parser
rem  (full-width brackets get mistaken for line syntax).
rem  All Chinese messages are printed by serve.js instead.
rem
rem  Why the node.exe hunt: node is NOT on the persistent Windows PATH
rem  on this machine (it lives inside WorkBuddy's bundled binaries), so
rem  a plain "node serve.js" fails when launched from Explorer.
rem  Order: cache file -> PATH -> known install dirs -> WorkBuddy bundle.
rem ---------------------------------------------------------------
chcp 65001 >nul
cd /d "%~dp0"
title Agent Relay Console - local service (close this window to stop auto-save)
setlocal EnableDelayedExpansion
set "NODE="
set "CACHE=%~dp0node-path.txt"

rem --- 1. remembered path from a previous successful launch ---
if exist "%CACHE%" (
  set /p NODE=<"%CACHE%"
  if not exist "!NODE!" set "NODE="
)
if defined NODE goto RUN

rem --- 2. PATH ---
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE set "NODE=%%I"
if defined NODE goto SAVE

rem --- 3. usual install locations ---
call :TRY "%ProgramFiles%\nodejs\node.exe"
call :TRY "%ProgramFiles(x86)%\nodejs\node.exe"
call :TRY "%LOCALAPPDATA%\Programs\nodejs\node.exe"
call :TRY "%APPDATA%\nvm\node.exe"
call :TRY "%USERPROFILE%\scoop\apps\nodejs\current\node.exe"
call :TRY "D:\Program Files\nodejs\node.exe"
call :TRY "D:\nodejs\node.exe"
if defined NODE goto SAVE

rem --- 4. WorkBuddy bundled node (versioned folders, newest first) ---
for /f "delims=" %%D in ('dir /b /ad /o-n "%USERPROFILE%\.workbuddy\binaries\node\versions" 2^>nul') do (
  if not defined NODE call :TRY "%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe"
)
if defined NODE goto SAVE

echo.
echo   [ERROR] node.exe not found. Looked in:
echo     - PATH
echo     - %%ProgramFiles%%\nodejs
echo     - %%LOCALAPPDATA%%\Programs\nodejs
echo     - %%USERPROFILE%%\.workbuddy\binaries\node\versions\*
echo.
echo   Fix: install Node.js, or create node-path.txt next to this file
echo        and put the full path to node.exe on its own line.
echo.
pause
exit /b 1

:TRY
if not defined NODE if exist "%~1" set "NODE=%~1"
exit /b 0

:SAVE
>"%CACHE%" echo !NODE!

:RUN
echo.
echo   node = !NODE!
"!NODE!" "%~dp0serve.js"
if errorlevel 1 (
  echo.
  echo   Service exited with an error.
  pause
)
exit /b 0
