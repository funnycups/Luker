#!/usr/bin/env bash

# Make sure pwd is the directory of the script
cd "$(dirname "$0")"

if ! command -v npm &> /dev/null
then
    echo -e "\033[0;31mnpm could not be found in PATH. If the startup fails, please install Node.js from https://nodejs.org/\033[0m"
fi

echo "Installing Node Modules..."
export NODE_ENV=production
npm install --no-save --no-audit --no-fund --loglevel=error --no-progress --omit=dev --ignore-scripts

# When a prebuilt or local native-core SQLite engine is active, no local
# better-sqlite3 compilation is needed. Fall back to building better-sqlite3
# only on non-Android platforms without native-core SQLite.
HAS_NATIVE_SQLITE="$(node --input-type=module -e "import { hasNativeCapability } from './src/native/binding.js'; process.stdout.write(hasNativeCapability('sqlite') ? '1' : '0');")"
if [ $? -ne 0 ]; then
    echo "Failed to probe Luker native-core SQLite capability." >&2
    exit 1
fi
if [ "${HAS_NATIVE_SQLITE}" != "1" ] \
    && [ ! -f "node_modules/better-sqlite3/build/Release/better_sqlite3.node" ] \
    && [ "$(node -p 'process.platform')" != "android" ]; then
    echo "Installing the SQLite storage dependency..."
    npm run storage:install-sqlite
fi

echo "Entering SillyTavern..."
node "server.js" "$@"
