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
 * Generate a cache version string based on the application version, Git revision, and Webpack version.
 * @returns {string} The cache version string.
 */
export function getWebpackCacheVersion() {
    const publicDir = path.resolve(process.cwd(), 'public');
    const vendorStats = ['lib-bundle-core.js', 'lib-bundle-optional.js', 'lib-bundle-codemirror.js'].map((file) => {
        try {
            const st = fs.statSync(path.join(publicDir, file));
            return [file, st.size, st.mtimeMs];
        } catch {
            return [file, null, null];
        }
    });
    return crypto.createHash('sha256')
        .update(JSON.stringify([appVersion.lukerVersion, appVersion.gitRevision, webpackVersion, vendorStats]))
        .digest('hex')
        .slice(0, 16);
}

/**
 * Resolve the root directory where frontend bundle caches and outputs are stored.
 * @param {{ forceDist?: boolean }} [options]
 * @returns {string}
 * @throws {Error} If the DATA_ROOT variable is not set when not targeting dist.
 */
export function getWebpackRoot({ forceDist = false } = {}) {
    if (forceDist || isDocker()) {
        return path.resolve(process.cwd(), 'dist', '_webpack');
    }

    if (typeof globalThis.DATA_ROOT === 'string') {
        return path.resolve(globalThis.DATA_ROOT, '_webpack');
    }

    throw new Error('DATA_ROOT variable is not set.');
}

/**
 * Prune old Webpack cache directories that do not match the current cache version.
 * @param {string} webpackRoot The root directory where Webpack caches are stored.
 * @param {string} currentCacheVersion The current cache version to keep.
 */
export function pruneWebpackCache(webpackRoot, currentCacheVersion) {
    try {
        if (!fs.existsSync(webpackRoot)) {
            return;
        }

        const cacheDirectories = fs.readdirSync(webpackRoot, { withFileTypes: true })
            .filter(dirent => dirent.isDirectory())
            .map(dirent => dirent.name);

        for (const dir of cacheDirectories) {
            const dirPath = path.join(webpackRoot, dir);
            if (dir !== currentCacheVersion) {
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
    const resolvedCacheVersion = cacheVersion || getWebpackCacheVersion();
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
