@echo off
setlocal enabledelayedexpansion

set "SCRIPT_DIR=%~dp0"
set "JAR=%SCRIPT_DIR%om-client-updater.jar"

if not exist "%JAR%" (
  echo [O-Machine Updater] Missing om-client-updater.jar beside this launcher.
  pause
  exit /b 1
)

set "JAVA_BIN="

rem 1. Prefer JAVA_HOME if Java 21+
if defined JAVA_HOME (
  if exist "%JAVA_HOME%\bin\javaw.exe" (
    call :check_java "%JAVA_HOME%\bin\java.exe" "%JAVA_HOME%\bin\javaw.exe"
  )
)

rem 2. Check javaw/java on PATH
if not defined JAVA_BIN (
  for /f "delims=" %%J in ('where javaw.exe 2^>nul') do (
    if not defined JAVA_BIN (
      set "CAND_DIR=%%~dpJ"
      call :check_java "!CAND_DIR!java.exe" "%%J"
    )
  )
)

rem 3. Auto-discover Java 21 bundled by Prism Launcher, Modrinth App, HMCL, PCL2, or Adoptium/Oracle
if not defined JAVA_BIN (
  for %%R in (
    "%APPDATA%\PrismLauncher\java"
    "%APPDATA%\ModrinthApp\meta\java_versions"
    "%USERPROFILE%\.hmcl\java"
    "%APPDATA%\.minecraft\runtime"
    "%ProgramFiles%\Eclipse Adoptium"
    "%ProgramFiles%\Java"
    "%ProgramFiles%\Microsoft"
  ) do (
    if exist %%R (
      for /d %%D in ("%%~R\*") do (
        if not defined JAVA_BIN (
          if exist "%%~D\bin\javaw.exe" call :check_java "%%~D\bin\java.exe" "%%~D\bin\javaw.exe"
          if exist "%%~D\jre\bin\javaw.exe" call :check_java "%%~D\jre\bin\java.exe" "%%~D\jre\bin\javaw.exe"
        )
      )
    )
  )
)

if not defined JAVA_BIN (
  echo [O-Machine Updater] Java 21 was not found automatically.
  echo Please install Java 21 (Temurin / Adoptium) or run:
  echo   java -jar "%JAR%"
  pause
  exit /b 1
)

start "" "%JAVA_BIN%" -jar "%JAR%" %*
exit /b 0

:check_java
set "TEST_JAVA=%~1"
set "TARGET_JAVAW=%~2"
if not exist "%TEST_JAVA%" exit /b 0
for /f "tokens=3" %%V in ('"%TEST_JAVA%" -version 2^>^&1 ^| findstr /i "version"') do (
  set "VER=%%~V"
  for /f "tokens=1 delims=." %%M in ("!VER!") do (
    if %%M GEQ 21 (
      set "JAVA_BIN=%TARGET_JAVAW%"
    )
  )
)
exit /b 0
