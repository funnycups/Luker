// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { HAS_WASM } from '../runtime-capabilities.js';
import { serverDirectory } from '../server-directory.js';

const requireFromModule = createRequire(import.meta.url);

const REQUIRED_CPYTHON_FILES = Object.freeze([
    ['dist', 'bundle', 'chunks', 'worker.js'],
    ['vendor', 'cpython-emscripten', 'python.cjs'],
    ['vendor', 'cpython-emscripten', 'python.wasm'],
    ['vendor', 'cpython-emscripten', 'python313.zip'],
]);

/**
 * Resolve the installed `just-bash` package root on disk.
 * Prefers `serverDirectory/node_modules/just-bash` (standard installs, Docker,
 * Termux, and staged Android bundles) and falls back to Node package resolution
 * for hoisted workspace layouts.
 *
 * @returns {string | null}
 */
function resolveJustBashRoot() {
    const localRoot = path.join(serverDirectory, 'node_modules', 'just-bash');
    if (fs.existsSync(path.join(localRoot, 'package.json'))) {
        return localRoot;
    }

    try {
        const entryPath = requireFromModule.resolve('just-bash');
        let dir = path.dirname(entryPath);
        for (let depth = 0; depth < 6; depth += 1) {
            if (fs.existsSync(path.join(dir, 'package.json'))) {
                return dir;
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    } catch {
        return null;
    }
    return null;
}

/** @type {boolean | null} */
let cachedPythonAvailable = null;

/**
 * Returns true when the current runtime can execute `just-bash`'s sandboxed
 * CPython Emscripten `python3` command (requires WebAssembly support plus the
 * bundled CPython WASM and worker assets on disk).
 *
 * Automatically returns false on `--jitless` runtimes (iOS / HarmonyOS NEXT)
 * and stripped installations without the CPython vendor bundle.
 *
 * @param {{ bypassCache?: boolean }} [options]
 * @returns {boolean}
 */
export function isVfsBashPythonAvailable({ bypassCache = false } = {}) {
    if (!bypassCache && cachedPythonAvailable !== null) {
        return cachedPythonAvailable;
    }
    if (!HAS_WASM) {
        cachedPythonAvailable = false;
        return false;
    }
    const root = resolveJustBashRoot();
    const available = Boolean(
        root && REQUIRED_CPYTHON_FILES.every((parts) => fs.existsSync(path.join(root, ...parts))),
    );
    cachedPythonAvailable = available;
    return available;
}
