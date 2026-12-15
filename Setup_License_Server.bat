@echo off
setlocal
cd /d "%~dp0license_server" || exit /b 1
where node >nul 2>nul || goto missing
where npm >nul 2>nul || goto missing
echo AeroOpt - update aeroopt-license-server in Cloudflare
call npm install --no-audit --no-fund || goto fail
call node_modules\.bin\wrangler.cmd login || goto fail
node setup-server.mjs || goto fail
echo Server verified.
echo Existing build: copy Start_AeroOpt.cmd next to AeroOpt.exe and run the CMD.
echo New build: run python build_exe.py in the AeroOpt folder.
pause
exit /b 0
:missing
echo Please install Node.js LTS with npm from https://nodejs.org/
:fail
echo Setup incomplete. Check the message above.
pause
exit /b 1
