@echo off
pushd %~dp0
set NODE_ENV=production
call npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts
set HAS_NATIVE_SQLITE=0
for /f %%i in ('node --input-type^=module -e "import { hasNativeCapability } from './src/native/binding.js'; process.stdout.write(hasNativeCapability('sqlite') ? '1' : '0');"') do set HAS_NATIVE_SQLITE=%%i
if errorlevel 1 exit /b 1
if not "%HAS_NATIVE_SQLITE%"=="1" if not exist "node_modules\better-sqlite3\build\Release\better_sqlite3.node" call npm run storage:install-sqlite
node server.js %*
pause
popd
