// eslint-rules/plugin-boundary-policy.cjs
//
// Single source of truth for Luker plugin/platform/core import boundary rules,
// shared between the `luker/no-plugin-boundary-import` ESLint rule and
// `scripts/check-plugin-imports.js`.

const path = require('node:path');

const LUKER_PLUGIN_DIRS = new Set([
    'card-app',
    'memory-graph',
    'orchestrator',
    'search-tools',
    'workbench',
]);

const BANNED_EXTENSION_PEERS = new Set([
    ...LUKER_PLUGIN_DIRS,
    'regex',
]);

const LUKER_PLATFORM_DIRS = new Set([
    'ai-bridge',
    'iteration-library',
    'lens-shared',
    'run-panel',
    'skills',
    'lib',
    'vendor',
]);

const PLATFORM_REVERSE_SCAN_DIRS = [
    'ai-bridge',
    'iteration-library',
    'lens-shared',
    'lib',
    'run-panel',
    'skills',
    'vendor',
];

const STRICT_PLATFORM_DIRS = new Set(PLATFORM_REVERSE_SCAN_DIRS);

// Top-level files in `public/scripts/extensions/*.js` that directly import
// core modules (`script.js`, `openai.js`, `utils.js`, `i18n.js`). Plugins,
// platform directories (`lib/`, etc.), core subdirectories, and `src/**`
// must never route through them.
const CORE_COUPLED_EXTENSION_TOP_FILES = new Set([
    'shared.js',
]);

// Build-time bundler packages whose JS module graphs and WASM linear memory
// must never be loaded into the long-lived Luker server process.
const BUNDLER_RUNTIME_PACKAGES = new Set([
    'webpack',
    '@rollup/wasm-node',
    'terser',
    'esbuild',
]);

const BUNDLER_RUNTIME_ALLOWLIST = new Set([
    'src/frontend-bundles/index.js',
    'src/frontend-bundles/rollup-builder.js',
    'src/frontend-bundles/build-worker.js',
]);

// Modules inside src/frontend-bundles/ that load heavy bundler runtimes.
// Server code must invoke compilation through subprocess-runner.js instead.
const IN_PROCESS_BUILDER_MODULES = new Set([
    'src/frontend-bundles/index.js',
    'src/frontend-bundles/rollup-builder.js',
]);

const IN_PROCESS_BUILDER_CALLER_ALLOWLIST = new Set([
    'src/frontend-bundles/index.js',
    'src/frontend-bundles/rollup-builder.js',
    'src/frontend-bundles/build-worker.js',
    'src/frontend-bundles/subprocess-runner.js',
]);

/**
 * Return the matched build-time bundler package name when `specifier` loads a
 * bundler runtime (ignoring lightweight `.../package.json` metadata reads).
 *
 * @param {string} specifier
 * @returns {string | null}
 */
function matchBundlerRuntimePackage(specifier) {
    if (typeof specifier !== 'string') return null;
    const clean = specifier.replace(/[?#].*$/, '');
    if (!clean || clean.startsWith('.') || clean.startsWith('/')) return null;
    if (clean.endsWith('/package.json')) return null;
    for (const pkg of BUNDLER_RUNTIME_PACKAGES) {
        if (clean === pkg || clean.startsWith(`${pkg}/`)) {
            return pkg;
        }
    }
    return null;
}

function toPosixPath(filePath) {
    return filePath.split(path.sep).join('/');
}

/**
 * Resolve an import specifier to an absolute filesystem path, or null when
 * the specifier is out of scope (bare package, non-`/scripts/` absolute).
 *
 * @param {string} specifier
 * @param {string} fromFile
 * @param {string} repoRoot
 * @returns {string | null}
 */
function resolveSpecifier(specifier, fromFile, repoRoot) {
    if (typeof specifier !== 'string') return null;
    const clean = specifier.replace(/[?#].*$/, '');
    if (clean.startsWith('.')) {
        return path.resolve(fromFile, '..', clean);
    }
    if (clean.startsWith('/scripts/') || clean === '/script.js') {
        return path.resolve(repoRoot, 'public', clean.slice(1));
    }
    return null;
}

/**
 * Classify an import originating from a Luker-new plugin directory.
 *
 * @param {string} specifier
 * @param {string} fromFile
 * @param {string} pluginDir
 * @param {string} repoRoot
 * @returns {{ kind: 'core', target: string } | { kind: 'plugin', target: string, peer: string } | null}
 */
function classifyForPlugin(specifier, fromFile, pluginDir, repoRoot) {
    const resolved = resolveSpecifier(specifier, fromFile, repoRoot);
    if (!resolved) return null;

    const extDir = path.resolve(repoRoot, 'public/scripts/extensions');
    const relFromExt = path.relative(extDir, resolved).split(path.sep);

    if (relFromExt[0] === '..') {
        const relFromScripts = path.relative(path.resolve(extDir, '..'), resolved).split(path.sep);
        if (relFromScripts[0] === '..') {
            return { kind: 'core', target: toPosixPath(path.relative(repoRoot, resolved)) };
        }
        if (LUKER_PLATFORM_DIRS.has(relFromScripts[0])) {
            return null;
        }
        return { kind: 'core', target: toPosixPath(path.relative(repoRoot, resolved)) };
    }

    if (relFromExt[0] === pluginDir) return null;

    const target = toPosixPath(path.relative(repoRoot, resolved));

    if (relFromExt.length >= 2 || BANNED_EXTENSION_PEERS.has(relFromExt[0])) {
        return {
            kind: 'plugin',
            target,
            peer: relFromExt[0],
        };
    }

    if (relFromExt.length === 1 && CORE_COUPLED_EXTENSION_TOP_FILES.has(relFromExt[0])) {
        return { kind: 'core', target };
    }

    return null;
}

/**
 * Classify any import specifier from any repository file against all boundary
 * directions: plugin→core, plugin→plugin, platform→plugin, core→plugin, and
 * server→bundler.
 *
 * @param {string} specifier
 * @param {string} fromFile
 * @param {string} repoRoot
 * @returns {{ kind: 'pluginToCore' | 'pluginToPlugin' | 'platformToPlugin' | 'coreToPlugin' | 'serverToBundler', target: string, peer?: string, pluginDir?: string } | null}
 */
function classifyImportBoundary(specifier, fromFile, repoRoot) {
    const absFile = path.resolve(fromFile);
    const relPosix = toPosixPath(path.relative(repoRoot, absFile));
    if (!relPosix || relPosix.startsWith('..')) return null;

    const parts = relPosix.split('/');

    // 0. Server runtime isolation: prevent main-process server modules under `src/**`
    //    from directly importing build-time bundler packages or in-process builder entries.
    if (parts[0] === 'src') {
        const bundlerPkg = matchBundlerRuntimePackage(specifier);
        if (bundlerPkg && !BUNDLER_RUNTIME_ALLOWLIST.has(relPosix)) {
            return { kind: 'serverToBundler', target: bundlerPkg };
        }
        const resolvedServerTarget = resolveSpecifier(specifier, absFile, repoRoot);
        if (resolvedServerTarget && !IN_PROCESS_BUILDER_CALLER_ALLOWLIST.has(relPosix)) {
            const targetRelPosix = toPosixPath(path.relative(repoRoot, resolvedServerTarget));
            if (IN_PROCESS_BUILDER_MODULES.has(targetRelPosix)) {
                return { kind: 'serverToBundler', target: targetRelPosix };
            }
        }
    }

    // 1. Luker-new plugin files: public/scripts/extensions/<plugin>/**
    if (
        parts[0] === 'public'
        && parts[1] === 'scripts'
        && parts[2] === 'extensions'
        && parts.length >= 5
        && LUKER_PLUGIN_DIRS.has(parts[3])
    ) {
        const pluginDir = parts[3];
        const verdict = classifyForPlugin(specifier, absFile, pluginDir, repoRoot);
        if (!verdict) return null;
        if (verdict.kind === 'core') {
            return { kind: 'pluginToCore', target: verdict.target, pluginDir };
        }
        return { kind: 'pluginToPlugin', target: verdict.target, peer: verdict.peer, pluginDir };
    }

    const resolved = resolveSpecifier(specifier, absFile, repoRoot);
    if (!resolved) return null;

    const extDir = path.resolve(repoRoot, 'public/scripts/extensions');
    const relFromExt = path.relative(extDir, resolved).split(path.sep);
    if (relFromExt[0] === '..' || relFromExt[0] === '') return null;

    const target = toPosixPath(path.relative(repoRoot, resolved));
    const isExtensionTopFileTarget = relFromExt.length === 1;
    const isExtensionSubdirTarget = relFromExt.length >= 2;

    // 2. Luker platform-layer files: public/scripts/<platform>/**
    if (parts[0] === 'public' && parts[1] === 'scripts' && parts.length >= 4 && LUKER_PLATFORM_DIRS.has(parts[2])) {
        const banAllExtensions = STRICT_PLATFORM_DIRS.has(parts[2]);
        if (
            banAllExtensions
            || isExtensionSubdirTarget
            || (isExtensionTopFileTarget && CORE_COUPLED_EXTENSION_TOP_FILES.has(relFromExt[0]))
        ) {
            return { kind: 'platformToPlugin', target };
        }
        return null;
    }

    // 3. Top-level `public/scripts/extensions/*.js` (`parts.length === 4`) and
    //    built-in non-Luker extensions (`public/scripts/extensions/<legacy>/**`):
    //    never reverse-import Luker-new plugins.
    if (parts[0] === 'public' && parts[1] === 'scripts' && parts[2] === 'extensions') {
        if (LUKER_PLUGIN_DIRS.has(relFromExt[0])) {
            return { kind: 'coreToPlugin', target };
        }
        return null;
    }

    // 4. Core subdirectories (`public/scripts/<core-subdir>/**`):
    //    ban importing Luker-new plugins as well as top-level `extensions/*.js`.
    const isCoreSubdirFile = parts[0] === 'public'
        && parts[1] === 'scripts'
        && parts.length >= 4
        && parts[2] !== 'extensions'
        && !LUKER_PLATFORM_DIRS.has(parts[2]);
    if (isCoreSubdirFile) {
        if (LUKER_PLUGIN_DIRS.has(relFromExt[0]) || isExtensionTopFileTarget) {
            return { kind: 'coreToPlugin', target };
        }
        return null;
    }

    // 5. Server core (`src/**`):
    //    ban importing any extension top-level file or subdirectory.
    if (parts[0] === 'src') {
        if (isExtensionTopFileTarget || isExtensionSubdirTarget) {
            return { kind: 'coreToPlugin', target };
        }
        return null;
    }

    // 6. Frontend top-level core (`public/script.js` and `public/scripts/*.js`):
    //    ban importing any Luker-new plugin.
    const isTopLevelFrontendCore = relPosix === 'public/script.js'
        || (parts[0] === 'public' && parts[1] === 'scripts' && parts.length === 3);
    if (isTopLevelFrontendCore && LUKER_PLUGIN_DIRS.has(relFromExt[0])) {
        return { kind: 'coreToPlugin', target };
    }

    return null;
}

module.exports = {
    LUKER_PLUGIN_DIRS,
    BANNED_EXTENSION_PEERS,
    LUKER_PLATFORM_DIRS,
    PLATFORM_REVERSE_SCAN_DIRS,
    CORE_COUPLED_EXTENSION_TOP_FILES,
    BUNDLER_RUNTIME_PACKAGES,
    BUNDLER_RUNTIME_ALLOWLIST,
    IN_PROCESS_BUILDER_MODULES,
    IN_PROCESS_BUILDER_CALLER_ALLOWLIST,
    toPosixPath,
    resolveSpecifier,
    matchBundlerRuntimePackage,
    classifyForPlugin,
    classifyImportBoundary,
};
