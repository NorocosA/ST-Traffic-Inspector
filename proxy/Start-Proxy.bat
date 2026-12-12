@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0"
echo Starting ST-Traffic-Inspector Local HTTP Reverse Proxy...
echo.
echo [TIP] Pass --lan to allow phone / LAN access (Luker / TauriTavern / Mobile ST).
echo       Example: Start-Proxy.bat --lan
echo.
node server.mjs %*
pause
popd
