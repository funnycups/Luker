// eslint-rules/plugin-boundary-policy.cjs
//
// Single source of truth for Luker plugin/platform/core import boundary rules,
// shared between the `luker/no-plugin-boundary-import` ESLint rule and
// `scripts/check-plugin-imports.js`.

const path = require('node:path');

const LUKER_PLUGIN_DIRS = new Set([
    'card-app',
    'character-editor-assistant',
    'completion-preset-assistant',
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
    'iteration-library',
    'lens-shared',
    'run-panel',
    'skills',
    'lib',
    'vendor',
]);

const PLATFORM_REVERSE_SCAN_DIRS = [
    'lens-shared',
    'run-panel',
];

const STRICT_PLATFORM_DIRS = new Set(PLATFORM_REVERSE_SCAN_DIRS);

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
    if (specifier.startsWith('.')) {
        return path.resolve(fromFile, '..', specifier);
    }
    if (specifier.startsWith('/scripts/') || specifier === '/script.js') {
        return path.resolve(repoRoot, 'public', specifier.slice(1));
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

    if (BANNED_EXTENSION_PEERS.has(relFromExt[0])) {
        return {
            kind: 'plugin',
            target: toPosixPath(path.relative(repoRoot, resolved)),
            peer: relFromExt[0],
        };
    }

    return null;
}

/**
 * Classify any import specifier from any repository file against all four
 * boundary directions: plugin→core, plugin→plugin, platform→plugin, core→plugin.
 *
 * @param {string} specifier
 * @param {string} fromFile
 * @param {string} repoRoot
 * @returns {{ kind: 'pluginToCore' | 'pluginToPlugin' | 'platformToPlugin' | 'coreToPlugin', target: string, peer?: string } | null}
 */
function classifyImportBoundary(specifier, fromFile, repoRoot) {
    const absFile = path.resolve(fromFile);
    const relPosix = toPosixPath(path.relative(repoRoot, absFile));
    if (!relPosix || relPosix.startsWith('..')) return null;

    const parts = relPosix.split('/');

    // 1. Luker-new plugin files: public/scripts/extensions/<plugin>/**
    if (parts[0] === 'public' && parts[1] === 'scripts' && parts[2] === 'extensions' && parts.length >= 5) {
        const pluginDir = parts[3];
        if (!LUKER_PLUGIN_DIRS.has(pluginDir)) return null;
        const verdict = classifyForPlugin(specifier, absFile, pluginDir, repoRoot);
        if (!verdict) return null;
        if (verdict.kind === 'core') {
            return { kind: 'pluginToCore', target: verdict.target };
        }
        return { kind: 'pluginToPlugin', target: verdict.target, peer: verdict.peer };
    }

    const resolved = resolveSpecifier(specifier, absFile, repoRoot);
    if (!resolved) return null;

    const extDir = path.resolve(repoRoot, 'public/scripts/extensions');
    const relFromExt = path.relative(extDir, resolved).split(path.sep);
    if (relFromExt[0] === '..' || relFromExt[0] === '') return null;

    const target = toPosixPath(path.relative(repoRoot, resolved));

    // 2. Luker platform-layer files: public/scripts/<platform>/**
    if (parts[0] === 'public' && parts[1] === 'scripts' && parts.length >= 4 && LUKER_PLATFORM_DIRS.has(parts[2])) {
        const banAllExtensions = STRICT_PLATFORM_DIRS.has(parts[2]);
        if (banAllExtensions || LUKER_PLUGIN_DIRS.has(relFromExt[0])) {
            return { kind: 'platformToPlugin', target };
        }
        return null;
    }

    // 3. Core files: public/script.js, public/scripts/<non-ext, non-platform>, src/**
    const isCoreFile = relPosix === 'public/script.js'
        || parts[0] === 'src'
        || (parts[0] === 'public' && parts[1] === 'scripts' && parts[2] !== 'extensions');

    if (isCoreFile && LUKER_PLUGIN_DIRS.has(relFromExt[0])) {
        return { kind: 'coreToPlugin', target };
    }

    return null;
}

module.exports = {
    LUKER_PLUGIN_DIRS,
    BANNED_EXTENSION_PEERS,
    LUKER_PLATFORM_DIRS,
    PLATFORM_REVERSE_SCAN_DIRS,
    resolveSpecifier,
    classifyForPlugin,
    classifyImportBoundary,
};
