import process from 'node:process';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import isDocker from 'is-docker';
import { serverDirectory } from './src/server-directory.js';
import { getVersion, color } from './src/util.js';

// Read webpack's version straight from its package.json instead of `import webpack`
// so this module — statically imported via the request path — never drags the
// ~7 MB webpack runtime into Node startup. The actual compiler is loaded on
// demand inside webpack-serve.js's runWebpackCompiler.
const webpackVersion = createRequire(import.meta.url)('webpack/package.json').version;

export const VENDOR_ENTRY_NAMES = Object.freeze([
    'lib.core',
    'lib.optional',
    'codemirror',
]);

/**
 * Generate a deterministic cache version string based on the application version,
 * Git revision, Webpack version, and vendor entry file contents.
 * @param {{ publicDir?: string }} [options]
 * @returns {string} The cache version string.
 */
export function getWebpackCacheVersion({
    publicDir = path.join(serverDirectory, 'public'),
} = {}) {
    const resolvedPublicDir = path.resolve(publicDir);
    const vendorDigests = ['lib-bundle-core.js', 'lib-bundle-optional.js', 'lib-bundle-codemirror.js'].map((file) => {
        try {
            const content = fs.readFileSync(path.join(resolvedPublicDir, file));
            const digest = crypto.createHash('sha256').update(content).digest('hex');
            return [file, content.length, digest];
        } catch {
            return [file, null, null];
        }
    });
    return crypto.createHash('sha256')
        .update(JSON.stringify([appVersion.lukerVersion, appVersion.gitRevision, webpackVersion, vendorDigests]))
        .digest('hex')
        .slice(0, 16);
}

/**
 * Resolve the root directory where frontend bundle caches and outputs are stored.
 * @param {{ forceDist?: boolean, isDockerRuntime?: boolean | (() => boolean) }} [options]
 * @returns {string}
 * @throws {Error} If the DATA_ROOT variable is not set when not targeting dist.
 */
export function getWebpackRoot({ forceDist = false, isDockerRuntime = isDocker } = {}) {
    const inDocker = typeof isDockerRuntime === 'function'
        ? Boolean(isDockerRuntime())
        : Boolean(isDockerRuntime);
    if (forceDist || inDocker) {
        return path.resolve(process.cwd(), 'dist', '_webpack');
    }

    if (typeof globalThis.DATA_ROOT === 'string') {
        return path.resolve(globalThis.DATA_ROOT, '_webpack');
    }

    throw new Error('DATA_ROOT variable is not set.');
}

/**
 * Checks whether a candidate cache directory under `webpackRoot` matches or encloses
 * an active pre-built bundle directory so cache pruning cannot delete live outputs.
 * @param {string} entryPath
 * @param {string | null | undefined} rawProtectedDir
 * @returns {boolean}
 */
function isProtectedCacheEntry(entryPath, rawProtectedDir) {
    if (typeof rawProtectedDir !== 'string' || rawProtectedDir.trim().length === 0) {
        return false;
    }
    const trimmed = rawProtectedDir.trim();
    const protectedCandidates = [path.resolve(trimmed)];
    const entryCandidates = [path.resolve(entryPath)];
    try {
        if (fs.existsSync(trimmed)) {
            protectedCandidates.push(fs.realpathSync(trimmed));
        }
    } catch {
        // Keep lexical path comparison when target cannot be dereferenced.
    }
    try {
        if (fs.existsSync(entryPath)) {
            entryCandidates.push(fs.realpathSync(entryPath));
        }
    } catch {
        // Entry disappeared concurrently.
    }
    for (const entryCandidate of entryCandidates) {
        const prefix = entryCandidate.endsWith(path.sep) ? entryCandidate : `${entryCandidate}${path.sep}`;
        for (const protectedCandidate of protectedCandidates) {
            if (protectedCandidate === entryCandidate || protectedCandidate.startsWith(prefix)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Prune old Webpack cache directories that do not match the current cache version,
 * preserving any directory backing an active `LUKER_PREBUILT_BUNDLES_DIR`.
 * @param {string} webpackRoot The root directory where Webpack caches are stored.
 * @param {string} currentCacheVersion The current cache version to keep.
 * @param {{ protectedDir?: string | null }} [options]
 */
export function pruneWebpackCache(
    webpackRoot,
    currentCacheVersion,
    { protectedDir = process.env.LUKER_PREBUILT_BUNDLES_DIR } = {},
) {
    try {
        if (!fs.existsSync(webpackRoot)) {
            return;
        }

        const cacheDirectories = fs.readdirSync(webpackRoot, { withFileTypes: true })
            .filter(dirent => dirent.isDirectory())
            .map(dirent => dirent.name);

        for (const dir of cacheDirectories) {
            const dirPath = path.join(webpackRoot, dir);
            if (dir !== currentCacheVersion && !isProtectedCacheEntry(dirPath, protectedDir)) {
                try {
                    fs.rmSync(dirPath, { recursive: true, force: true });
                    console.debug(`Removed outdated cache directory: ${color.yellow(dir)}`);
                } catch (error) {
                    console.error(`Failed to remove Webpack cache directory: ${color.red(dir)}`, error);
                }
            }
        }
    } catch (error) {
        console.error('Failed to read Webpack cache directories for pruning.', error);
    }
}

const appVersion = await getVersion();

/**
 * Get the Webpack configuration for the bundled frontend library chunks.
 * 1. Docker has got cache and the output file pre-baked.
 * 2. Non-Docker environments use the global DATA_ROOT variable to determine the cache and output directories.
 * @param {object} options Configuration options.
 * @param {boolean} [options.forceDist=false] Whether to force the use the /dist folder.
 * @param {boolean} [options.pruneCache=false] Whether to prune old cache directories.
 * @param {boolean} [options.hashed=false] Whether to emit content-hashed vendor filenames for the dual-stage builder.
 * @param {string} [options.cacheVersion] Optional shared cache version override.
 * @param {string} [options.outputDir] Optional explicit output directory override.
 * @param {string} [options.cacheDir] Optional explicit cache directory override.
 * @param {string} [options.publicDir] Optional explicit public directory override.
 * @returns {import('webpack').Configuration}
 * @throws {Error} If the DATA_ROOT variable is not set.
 * */
export default function getPublicLibConfig({
    forceDist = false,
    pruneCache = false,
    hashed = false,
    cacheVersion,
    outputDir,
    cacheDir,
    publicDir = path.join(serverDirectory, 'public'),
} = {}) {
    const resolvedCacheVersion = cacheVersion || getWebpackCacheVersion({ publicDir });
    const webpackRoot = (!outputDir || !cacheDir) ? getWebpackRoot({ forceDist }) : null;
    const cacheDirectory = cacheDir || path.join(webpackRoot, resolvedCacheVersion, 'cache');
    const outputDirectory = outputDir || path.join(webpackRoot, resolvedCacheVersion, 'output');

    if (pruneCache && webpackRoot) {
        pruneWebpackCache(webpackRoot, resolvedCacheVersion);
    }

    const entry = hashed
        ? {
            'lib.core': path.join(publicDir, 'lib-bundle-core.js'),
            'lib.optional': path.join(publicDir, 'lib-bundle-optional.js'),
            'codemirror': path.join(publicDir, 'lib-bundle-codemirror.js'),
        }
        : {
            'lib.core.bundle': path.join(publicDir, 'lib-bundle-core.js'),
            'lib.optional.bundle': path.join(publicDir, 'lib-bundle-optional.js'),
            'codemirror.bundle': path.join(publicDir, 'lib-bundle-codemirror.js'),
        };

    const filenamePattern = hashed ? '[name].[contenthash:12].js' : '[name].js';

    return {
        mode: 'production',
        entry,
        cache: {
            type: 'filesystem',
            cacheDirectory: cacheDirectory,
            store: 'pack',
            compression: 'gzip',
        },
        devtool: false,
        watch: false,
        module: {},
        stats: {
            preset: 'minimal',
            assets: false,
            modules: false,
            colors: true,
            timings: true,
        },
        experiments: {
            outputModule: true,
        },
        performance: {
            hints: false,
        },
        output: {
            path: outputDirectory,
            filename: filenamePattern,
            chunkFilename: filenamePattern,
            clean: true,
            libraryTarget: 'module',
        },
    };
}

/**
 * Returns the Webpack configuration emitting flat content-hashed vendor chunks
 * consumed by the dual-stage frontend builder.
 * @param {Omit<Parameters<typeof getPublicLibConfig>[0], 'hashed'>} [options]
 * @returns {import('webpack').Configuration}
 */
export function getHashedVendorLibConfig(options = {}) {
    return getPublicLibConfig({ ...options, hashed: true });
}
