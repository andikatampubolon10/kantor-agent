@echo off
rem Pindahkan Joko dari laptop ke VPS (sekali jalan). Pakai: pindah-ke-vps.bat [IP-VPS]
cd /d "%~dp0"
set VPS=%1
if "%VPS%"=="" set /p VPS=IP VPS:
"C:\Program Files\Git\bin\bash.exe" deploy/pindah-ke-vps.sh %VPS%
echo.
pause
