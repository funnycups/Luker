@echo off
pushd %~dp0
node --version > nul 2>&1
if %errorlevel% neq 0 (
    echo [91mNode.js is not installed on this system.[0m
    echo Install it from https://nodejs.org/
    goto end
)
git --version > nul 2>&1
if %errorlevel% neq 0 (
    echo [91mGit is not installed on this system.[0m
    echo Install it from https://git-scm.com/downloads
    goto end
)
if not exist .git (
    echo [91mNot running from a Git repository. Reinstall using an officially supported method to get updates.[0m
    echo See: https://luker.cups.moe
    goto end
)
set NODE_ENV=production
if not exist node_modules call npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts
if %errorlevel% neq 0 (
    echo [91mThere were errors while installing dependencies.[0m
    echo See the documentation at https://luker.cups.moe
    goto end
)
node scripts/update-cli.mjs --ignore-unknown-args %*
if %errorlevel% neq 0 (
    echo [91mThere were errors while updating.[0m
    echo See the documentation at https://luker.cups.moe
    goto end
)
call npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts
if not exist "node_modules\better-sqlite3\build\Release\better_sqlite3.node" call npm run storage:install-sqlite
node server.js %*
:end
pause
popd
