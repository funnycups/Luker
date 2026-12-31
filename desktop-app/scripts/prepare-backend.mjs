// Stage the backend tree the packaged shell runs, so electron-builder only
// has to copy a single directory into the app's resources.
//
// The staged tree is `.staging/luker/` next to this script's package:
//   - the backend entry point and the assets git considers shippable,
//   - the full dependency tree,
//   - the pre-compiled frontend bundles under `_prebuilt-bundles/`, which the
//     server picks up through LUKER_PREBUILT_BUNDLES_DIR and then skips its
//     in-process compile entirely.
//
// `prepareBackend()` is exported for the build script; running this file
// directly stages the tree on its own.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveGitBuildMeta, writeBuildMetaFile } from '../../scripts/build-meta.mjs';
import {
    collectDevOnlyNodeModulePrefixes,
    collectDuplicateOnnxWasmEntries,
    shouldPruneNodeModulesEntry,
} from '../../scripts/stage-mobile-runtime.mjs';
import {
    ASSET_MANIFEST_FILENAME,
    LEGACY_VENDOR_FILES,
    resolveLatestBundleOutputDir,
    validateBundleOutputDir,
} from '../../src/frontend-bundles/prebuilt.js';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const STAGING_BACKEND = path.resolve(SCRIPT_DIR, '..', '.staging', 'luker');
const BUNDLE_DIR = path.join(STAGING_BACKEND, '_prebuilt-bundles');

// The backend tree, as whole directories: entry point, frontend build config,
// manifest, and the source tree. The dependency tree is gitignored by design,
// so it ships as a directory. The server's config file is deliberately absent:
// the shell seeds the user's copy from `default/`, and the checkout's own
// config.yaml is local runtime state that must not ship.
const BACKEND_ENTRIES = [
    'server.js',
    'webpack.config.js',
    'package.json',
    'package-lock.json',
    'plugins.js',
    'src',
];

// `public/`, `default/` and `plugins/` mix the shipped application with
// per-install runtime state that .gitignore marks as local — settings,
// characters, chats, themes, user css, caches, installed server plugins and
// scaffold content. Copying the directories would put the build machine's
// state into every installer, so each staged subtree is exactly what git
// reports as shippable: the tracked files plus the checkout's
// new-but-not-ignored ones.
const GIT_DERIVED_ENTRIES = ['public', 'default', 'plugins'];
const SHIPPED_CHANGELOG_FILES = [
    'docs/changelog.md',
    'docs/zh-CN/changelog.md',
    'docs/zh-TW/changelog.md',
];
const EXCLUDED_DOC_DIRS = new Set(['.vitepress', 'node_modules', 'dist', 'cache', 'superpowers']);

function isShippableDocMarkdown(relativePath) {
    const normalized = String(relativePath || '').replaceAll(path.sep, '/');
    if (!normalized.startsWith('docs/') || !normalized.toLowerCase().endsWith('.md')) return false;
    const segments = normalized.split('/').slice(1);
    return !segments.some(seg => EXCLUDED_DOC_DIRS.has(seg) || seg.startsWith('.'));
}

// Runtime state, other platforms' sources, and debug artifacts stay out of
// the top level of each copied entry. A directory with one of these names
// deeper inside a copied entry belongs to that entry and ships with it — the
// dependency tree carries runtime `data/` directories of its own.
const EXCLUDED_NAMES = new Set([
    '.git', '.github', 'backups', 'data', 'tests', 'docs',
    'android-app', 'harmony-app', 'desktop-app', '.DS_Store',
]);

function keep(entryPath, entryRoot) {
    const name = path.basename(entryPath);
    if (name.endsWith('.map')) return false;
    return !(path.dirname(entryPath) === entryRoot && EXCLUDED_NAMES.has(name));
}

function listShippableFiles(repoRoot, entry) {
    const result = spawnSync(
        'git',
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', entry],
        { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    if (result.error) {
        throw new Error(`could not list the shippable files of ${entry}/: ${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(`git ls-files failed for ${entry}/ (exit ${result.status}): ${String(result.stderr).trim()}`);
    }
    const files = result.stdout.split('\0').filter(Boolean);
    if (files.length === 0) {
        throw new Error(`git reports no shippable files under ${entry}/ in ${repoRoot}`);
    }
    return files;
}

function compileFrontendBundles() {
    const result = spawnSync(process.execPath, ['docker/build-lib.js'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
    });
    if (result.status !== 0) {
        throw new Error(`docker/build-lib.js exited with ${result.status ?? result.signal}`);
    }
}

function copyPrunedNodeModules(repoRoot, destination) {
    const nodeModulesSrc = path.join(repoRoot, 'node_modules');
    if (!fs.existsSync(nodeModulesSrc)) {
        throw new Error('backend entry missing from the checkout: node_modules');
    }

    const devPrefixes = collectDevOnlyNodeModulePrefixes(repoRoot);
    const duplicateOnnxWasmPaths = collectDuplicateOnnxWasmEntries(nodeModulesSrc);
    fs.mkdirSync(destination, { recursive: true });

    function walk(currentSrc, currentDst, relPrefix) {
        for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
            if (relPrefix === '' && (entry.name === '.bin' || entry.name === '.package-lock.json')) {
                continue;
            }

            const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (devPrefixes.has(relPath)) {
                continue;
            }
            // Never leak build-host optional native packages into packaged desktop builds;
            // the target architecture addon is staged explicitly into native-core/build/.
            if (relPath.startsWith('@funnycups/luker-native-')) {
                continue;
            }

            const fullSrc = path.join(currentSrc, entry.name);
            let stat;
            try {
                // Follow symlinks so dereferenced package files stage cleanly.
                stat = fs.statSync(fullSrc);
            } catch (err) {
                if (err?.code === 'ENOENT' || err?.code === 'ELOOP') {
                    continue;
                }
                throw err;
            }

            const isDir = stat.isDirectory();
            if (shouldPruneNodeModulesEntry(relPath, isDir)) {
                continue;
            }
            if (!isDir && duplicateOnnxWasmPaths.has(relPath)) {
                continue;
            }

            const fullDst = path.join(currentDst, entry.name);
            if (isDir) {
                walk(fullSrc, fullDst, relPath);
            } else if (stat.isFile()) {
                fs.mkdirSync(path.dirname(fullDst), { recursive: true });
                fs.copyFileSync(fullSrc, fullDst);
            }
        }
    }

    walk(nodeModulesSrc, destination, '');
}

export function copyBackendTree({
    repoRoot = REPO_ROOT,
    staging = STAGING_BACKEND,
    env = process.env,
    nativeAddonPath = env?.LUKER_DESKTOP_NATIVE_ADDON || null,
} = {}) {
    // Resolved first: an unusable checkout has to fail before anything is
    // written, not after a partial tree has been staged.
    const explicitNativeAddon = nativeAddonPath ? path.resolve(String(nativeAddonPath).trim()) : null;
    if (explicitNativeAddon) {
        if (!fs.existsSync(explicitNativeAddon) || !fs.statSync(explicitNativeAddon).isFile()) {
            throw new Error(`desktop native addon missing or not a file: ${explicitNativeAddon}`);
        }
    }
    const defaultLocalAddon = path.join(repoRoot, 'native-core', 'build', 'luker_native.node');
    const resolvedNativeAddon = explicitNativeAddon
        ?? (fs.existsSync(defaultLocalAddon) && fs.statSync(defaultLocalAddon).isFile() ? defaultLocalAddon : null);
    const shippable = GIT_DERIVED_ENTRIES.map(entry => ({
        entry,
        files: listShippableFiles(repoRoot, entry),
    }));
    const docMarkdownFiles = listShippableFiles(repoRoot, 'docs').filter(isShippableDocMarkdown);
    if (docMarkdownFiles.length === 0) {
        throw new Error(`git reports no shippable markdown files under docs/ in ${repoRoot}`);
    }
    for (const relative of SHIPPED_CHANGELOG_FILES) {
        const source = path.join(repoRoot, relative);
        if (!fs.existsSync(source)) {
            throw new Error(`shipped changelog missing from the checkout: ${relative}`);
        }
    }

    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });

    for (const entry of BACKEND_ENTRIES) {
        const source = path.join(repoRoot, entry);
        if (!fs.existsSync(source)) {
            throw new Error(`backend entry missing from the checkout: ${entry}`);
        }
        fs.cpSync(source, path.join(staging, entry), {
            recursive: true,
            dereference: true,
            filter: entryPath => keep(entryPath, source),
        });
    }

    copyPrunedNodeModules(repoRoot, path.join(staging, 'node_modules'));

    if (resolvedNativeAddon) {
        const destAddon = path.join(staging, 'native-core', 'build', 'luker_native.node');
        fs.mkdirSync(path.dirname(destAddon), { recursive: true });
        fs.copyFileSync(resolvedNativeAddon, destAddon);
    }

    for (const { files } of shippable) {
        for (const relative of files) {
            const destination = path.join(staging, relative);
            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.copyFileSync(path.join(repoRoot, relative), destination);
        }
    }

    const shippedDocs = new Set([...docMarkdownFiles, ...SHIPPED_CHANGELOG_FILES]);
    for (const relative of shippedDocs) {
        const source = path.join(repoRoot, relative);
        const destination = path.join(staging, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(source, destination);
    }

    writeBuildMetaFile(staging, resolveGitBuildMeta(repoRoot, env));
}

function findBundleOutput(repoRoot = REPO_ROOT) {
    const prebuiltDir = path.join(repoRoot, 'dist', '_prebuilt-bundles');
    if (fs.existsSync(prebuiltDir)) {
        const validation = validateBundleOutputDir(prebuiltDir);
        if (validation.valid) {
            return prebuiltDir;
        }
        throw new Error(
            `invalid prebuilt frontend bundle output under ${prebuiltDir}; expected ${ASSET_MANIFEST_FILENAME}, ${LEGACY_VENDOR_FILES.join(', ')}, and all manifest files: ${validation.error}`,
        );
    }
    const webpackRoot = path.join(repoRoot, 'dist', '_webpack');
    const { dir, errors } = resolveLatestBundleOutputDir(webpackRoot);
    if (dir) {
        return dir;
    }
    throw new Error(
        `no complete frontend bundle output under ${webpackRoot}; expected ${ASSET_MANIFEST_FILENAME}, ${LEGACY_VENDOR_FILES.join(', ')}, and all manifest files` +
        (errors.length > 0 ? `: ${errors.join(' | ')}` : ''),
    );
}

export function stageBundles({ repoRoot = REPO_ROOT, bundleDir = BUNDLE_DIR } = {}) {
    const output = findBundleOutput(repoRoot);
    fs.rmSync(bundleDir, { recursive: true, force: true });
    fs.mkdirSync(bundleDir, { recursive: true });
    for (const entry of fs.readdirSync(output, { withFileTypes: true })) {
        const sourcePath = path.join(output, entry.name);
        if (fs.statSync(sourcePath).isFile()) {
            fs.copyFileSync(sourcePath, path.join(bundleDir, entry.name));
        }
    }
}

export async function prepareBackend({ nativeAddonPath = process.env.LUKER_DESKTOP_NATIVE_ADDON || null } = {}) {
    compileFrontendBundles();
    copyBackendTree({ nativeAddonPath });
    stageBundles();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    await prepareBackend();
}
