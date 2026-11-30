@echo off
@setlocal enabledelayedexpansion
pushd %~dp0

echo Checking Git installation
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

REM Checking current branch
FOR /F "tokens=*" %%i IN ('git rev-parse --abbrev-ref HEAD') DO SET CURRENT_BRANCH=%%i
echo Current branch: %CURRENT_BRANCH%

REM Checking for automatic branch switching configuration
set AUTO_SWITCH=
FOR /F "tokens=*" %%j IN ('git config --local script.autoSwitch') DO SET AUTO_SWITCH=%%j

SET TARGET_BRANCH=%CURRENT_BRANCH%

if NOT "!AUTO_SWITCH!"=="" (
    if /i "!AUTO_SWITCH!"=="r" goto autoswitch-release
    if /i "!AUTO_SWITCH!"=="release" goto autoswitch-release
    echo Auto-switching defined to stay on current checkout
    if "!CURRENT_BRANCH!"=="HEAD" goto install
    goto update
)

if "!CURRENT_BRANCH!"=="release" (
    echo Staying on the release branch
    goto update
)

if "!CURRENT_BRANCH!"=="HEAD" goto prompt-detached

echo You are not on 'release'. You are on '!CURRENT_BRANCH!'.
set CHOICE=
set /p "CHOICE=Do you want to switch to 'release' (r), or stay on '!CURRENT_BRANCH!' (any other key)? "
if /i "!CHOICE!"=="r" goto switch-release

echo Staying on the current branch
goto update

:prompt-detached
echo You are currently in detached HEAD state (for example, on a release tag).
set CHOICE=
set /p "CHOICE=Do you want to switch to 'release' (r), or stay on the current detached HEAD (any other key)? "
if /i "!CHOICE!"=="r" goto switch-release
echo Staying on the current detached HEAD
goto install

:autoswitch-release
echo Auto-switching to release branch
goto checkout-release

:switch-release
echo Switching to release branch

:checkout-release
git show-ref --verify --quiet refs/heads/release
if !errorlevel! equ 0 (
    git checkout release
    if !errorlevel! neq 0 goto update-error
) else (
    git fetch origin release && git checkout -B release origin/release
    if !errorlevel! neq 0 goto update-error
)
SET TARGET_BRANCH=release

:update
REM Checking for 'upstream' remote
git remote | findstr /x "upstream" > nul
if %errorlevel% equ 0 (
    echo Updating and rebasing against 'upstream'
    git fetch upstream
    if !errorlevel! neq 0 goto update-error
    git rebase upstream/%TARGET_BRANCH% --autostash
    if !errorlevel! neq 0 goto update-error
    goto install
)

echo Updating and rebasing against 'origin'
git pull --rebase --autostash origin %TARGET_BRANCH%
if %errorlevel% neq 0 goto update-error

:install
echo Installing npm packages and starting server
set NODE_ENV=production
call npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts
if not exist "node_modules\better-sqlite3\build\Release\better_sqlite3.node" call npm run storage:install-sqlite
node server.js %*
goto end

:update-error
echo [91mThere were errors while updating.[0m
echo See the documentation at https://luker.cups.moe

:end
pause
popd
