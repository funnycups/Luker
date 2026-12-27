import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import isDocker from 'is-docker';
import { getHashedVendorLibConfig, getWebpackRoot, pruneWebpackCache } from '../../webpack.config.js';
import { serverDirectory } from '../server-directory.js';
import { swapDirectoryInto } from '../sync/staging.js';
import { getVersion } from '../util.js';
import {
    ASSET_MANIFEST_FILENAME,
    validateBundleOutputDir,
} from './prebuilt.js';
import {
    VENDOR_SOURCE_FILES,
    buildFrontendGraph,
    isExcludedPublicRelativePath,
    scanModuleExports,
    toPosixPath,
} from './scanner.js';
import {
    buildRollupBundles,
    buildVendorWrapperSource,
} from './rollup-builder.js';
import { buildCssBundles } from './css-bundler.js';

const require = createRequire(import.meta.url);
// Read bundler versions from package.json instead of importing them eagerly so
// server boot on prebuilt runtimes never drags webpack or Rollup into memory.
const webpackVersion = require('webpack/package.json').version;
const rollupWasmVersion = require('@rollup/wasm-node/package.json').version;
const appVersion = await getVersion();

const BUILDER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BUILDER_SOURCE_FILES = Object.freeze([
    path.join(serverDirectory, 'package.json'),
    path.join(serverDirectory, 'package-lock.json'),
    path.join(serverDirectory, 'webpack.config.js'),
    path.join(BUILDER_DIR, 'prebuilt.js'),
    path.join(BUILDER_DIR, 'facades.js'),
    path.join(BUILDER_DIR, 'scanner.js'),
    path.join(BUILDER_DIR, 'rollup-builder.js'),
    path.join(BUILDER_DIR, 'css-bundler.js'),
    path.join(BUILDER_DIR, 'index-html-renderer.js'),
    path.join(BUILDER_DIR, 'index.js'),
]);

const HASH_STREAM_BUFFER = Buffer.allocUnsafe(64 * 1024);

/**
 * Streams a file's exact byte length and SHA-256 content digest into `targetHash`
 * using a reusable buffer so cache keys stay deterministic across filesystem `mtime`
 * truncation (such as OCI archive layers, `git clone`, and file copies).
 * @param {import('node:crypto').Hash} targetHash
 * @param {string} filePath
 */
function updateHashWithFileContent(targetHash, filePath) {
    const fd = fs.openSync(filePath, 'r');
    const contentHash = crypto.createHash('sha256');
    let totalBytes = 0;
    try {
        while (true) {
            const bytesRead = fs.readSync(fd, HASH_STREAM_BUFFER, 0, HASH_STREAM_BUFFER.length, null);
            if (bytesRead <= 0) {
                break;
            }
            contentHash.update(
                bytesRead === HASH_STREAM_BUFFER.length
                    ? HASH_STREAM_BUFFER
                    : HASH_STREAM_BUFFER.subarray(0, bytesRead),
            );
            totalBytes += bytesRead;
        }
    } finally {
        fs.closeSync(fd);
    }
    targetHash.update(`\0${totalBytes}\0`);
    targetHash.update(contentHash.digest());
}

/**
 * Recursively collects POSIX relative paths for all non-ignored files under `publicDir`.
 * @param {string} rootDir
 * @param {string} currentDir
 * @param {Array<string>} out
 */
function collectPublicRelativeFiles(rootDir, currentDir, out) {
    for (const dirent of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const absPath = path.join(currentDir, dirent.name);
        const relPath = toPosixPath(path.relative(rootDir, absPath));
        if (isExcludedPublicRelativePath(relPath)) {
            continue;
        }
        if (dirent.isDirectory()) {
            collectPublicRelativeFiles(rootDir, absPath, out);
        } else if (dirent.isFile()) {
            out.push(relPath);
        }
    }
}

/**
 * Computes a deterministic 16-char SHA-256 build cache key incorporating app version,
 * git revision, bundler versions, builder source contents, and non-ignored `public/`
 * file contents (independent of filesystem modification timestamps).
 * @param {{ publicDir?: string, minify?: boolean, builderSourceFiles?: readonly string[], baseDir?: string }} [options]
 * @returns {string}
 */
export function computeBuildCacheVersion({
    publicDir = path.join(serverDirectory, 'public'),
    minify = false,
    builderSourceFiles = BUILDER_SOURCE_FILES,
    baseDir = serverDirectory,
} = {}) {
    const resolvedPublicDir = path.resolve(publicDir);
    const resolvedBaseDir = path.resolve(baseDir);
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify([
        appVersion.lukerVersion,
        appVersion.gitRevision,
        webpackVersion,
        rollupWasmVersion,
        Boolean(minify),
    ]));

    for (const filePath of builderSourceFiles) {
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            hash.update(`\0B:${toPosixPath(path.relative(resolvedBaseDir, filePath))}`);
            updateHashWithFileContent(hash, filePath);
        }
    }

    const publicFiles = [];
    if (fs.existsSync(resolvedPublicDir)) {
        collectPublicRelativeFiles(resolvedPublicDir, resolvedPublicDir, publicFiles);
    }
    publicFiles.sort();
    for (const relPath of publicFiles) {
        hash.update(`\0P:${relPath}`);
        updateHashWithFileContent(hash, path.join(resolvedPublicDir, relPath));
    }

    return hash.digest('hex').slice(0, 16);
}

/**
 * Runs Webpack vendor compilation and returns exact emitted entry filenames
 * and all flat asset filenames written to `outputDir`.
 * @param {import('webpack').Configuration} config
 * @returns {Promise<{ entryFiles: Record<string, string>, emittedAssets: string[] }>}
 */
async function runStageOneWebpack(config) {
    const { default: webpack } = await import('webpack');
    const compiler = webpack(config);

    return new Promise((resolve, reject) => {
        compiler.run((error, stats) => {
            const output = stats?.toString(config.stats);
            if (output) {
                console.log(`${output}\n`);
            }

            const statsJson = stats?.toJson({ entrypoints: true, assets: true, errors: true }) || null;
            const hasStatsErrors = Boolean(stats?.hasErrors());
            compiler.close((closeError) => {
                if (error) {
                    reject(error);
                    return;
                }
                if (closeError) {
                    reject(closeError);
                    return;
                }
                if (hasStatsErrors) {
                    const details = (statsJson?.errors || [])
                        .map(entry => entry?.message || String(entry))
                        .join('\n');
                    reject(new Error(`Webpack vendor build failed:\n${details}`));
                    return;
                }

                const entryFiles = {};
                for (const [entryName, entrypoint] of Object.entries(statsJson?.entrypoints || {})) {
                    const jsAssets = (entrypoint?.assets || [])
                        .map(asset => (typeof asset === 'string' ? asset : asset?.name))
                        .filter(name => typeof name === 'string' && name.endsWith('.js'));
                    if (jsAssets.length !== 1) {
                        reject(new Error(
                            `Expected exactly 1 JS asset for vendor entry "${entryName}", got: ${JSON.stringify(jsAssets)}`,
                        ));
                        return;
                    }
                    entryFiles[entryName] = jsAssets[0];
                }

                const emittedAssets = (statsJson?.assets || [])
                    .map(asset => asset?.name)
                    .filter(name => typeof name === 'string' && name.length > 0);
                for (const assetName of emittedAssets) {
                    if (assetName.includes('/') || assetName.includes('\\')) {
                        reject(new Error(`Expected flat vendor asset filename, received nested path: ${assetName}`));
                        return;
                    }
                }

                resolve({ entryFiles, emittedAssets });
            });
        });
    });
}

/**
 * Runs the dual-stage frontend build (Webpack vendor bundles + Rollup WASM
 * app/extension bundles + compatibility wrappers + `asset-manifest.json`).
 * Skips compilation when a valid output matching `cacheVersion` already exists on disk.
 * @param {object} [options]
 * @param {boolean} [options.forceDist]
 * @param {boolean} [options.pruneCache=false]
 * @param {boolean} [options.minify]
 * @param {any} [options.cache=null]
 * @param {string} [options.publicDir]
 * @param {string} [options.outputDir]
 * @param {string} [options.cacheDir]
 * @param {boolean} [options.forceRebuild=false]
 * @param {boolean | (() => boolean)} [options.isDockerRuntime]
 */
export async function runFrontendBuild({
    forceDist,
    pruneCache = false,
    minify,
    cache = null,
    publicDir = path.join(serverDirectory, 'public'),
    outputDir,
    cacheDir,
    forceRebuild = false,
    isDockerRuntime = isDocker,
} = {}) {
    const inDocker = typeof isDockerRuntime === 'function'
        ? Boolean(isDockerRuntime())
        : Boolean(isDockerRuntime);
    const useDefaultRoot = !outputDir || !cacheDir;
    const resolvedForceDist = typeof forceDist === 'boolean'
        ? forceDist
        : (useDefaultRoot && inDocker);
    const resolvedMinify = typeof minify === 'boolean'
        ? minify
        : resolvedForceDist;
    const resolvedPublicDir = path.resolve(publicDir);
    const cacheVersion = computeBuildCacheVersion({
        publicDir: resolvedPublicDir,
        minify: resolvedMinify,
    });

    const webpackRoot = useDefaultRoot
        ? getWebpackRoot({ forceDist: resolvedForceDist, isDockerRuntime: inDocker })
        : null;
    const resolvedOutputDir = outputDir
        ? path.resolve(outputDir)
        : path.join(webpackRoot, cacheVersion, 'output');
    const resolvedCacheDir = cacheDir
        ? path.resolve(cacheDir)
        : path.join(webpackRoot, cacheVersion, 'cache');

    if (!forceRebuild) {
        const cached = validateBundleOutputDir(resolvedOutputDir);
        if (cached.valid && cached.manifest?.cacheVersion === cacheVersion) {
            if (pruneCache && webpackRoot) {
                pruneWebpackCache(webpackRoot, cacheVersion);
            }
            return {
                outputDir: resolvedOutputDir,
                manifest: cached.manifest,
                rollupCache: cache,
                cacheVersion,
                skipped: true,
                warnings: [],
            };
        }
    }

    const stagingOutputDir = `${resolvedOutputDir}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.mkdirSync(path.dirname(stagingOutputDir), { recursive: true });
    try {
        const webpackConfig = getHashedVendorLibConfig({
            forceDist: resolvedForceDist,
            pruneCache: false,
            cacheVersion,
            outputDir: stagingOutputDir,
            cacheDir: resolvedCacheDir,
            publicDir: resolvedPublicDir,
        });
        const stageOne = await runStageOneWebpack(webpackConfig);
        const vendorBundles = {
            libCore: stageOne.entryFiles['lib.core'],
            libOptional: stageOne.entryFiles['lib.optional'],
            codemirror: stageOne.entryFiles.codemirror,
        };
        for (const [key, filename] of Object.entries(vendorBundles)) {
            if (!filename) {
                throw new Error(`Webpack vendor build did not emit required vendor entry: ${key}`);
            }
        }

        const { parseAst } = await import('@rollup/wasm-node/parseAst');
        const graph = buildFrontendGraph({ publicDir: resolvedPublicDir, parseAst });
        const rollupResult = await buildRollupBundles({
            publicDir: resolvedPublicDir,
            outputDir: stagingOutputDir,
            graph,
            vendorBundles,
            minify: resolvedMinify,
            cache,
        });

        const wrapperMap = [
            ['libCore', 'lib.core.bundle.js'],
            ['libOptional', 'lib.optional.bundle.js'],
            ['codemirror', 'codemirror.bundle.js'],
        ];
        for (const [vendorKey, legacyFilename] of wrapperMap) {
            const sourcePath = path.join(resolvedPublicDir, VENDOR_SOURCE_FILES[vendorKey]);
            const exportInfo = scanModuleExports(sourcePath, { parseAst });
            const wrapperSource = buildVendorWrapperSource({
                hashedFilename: vendorBundles[vendorKey],
                hasDefault: exportInfo.hasDefault,
            });
            fs.writeFileSync(path.join(stagingOutputDir, legacyFilename), wrapperSource, 'utf8');
        }

        const cssResult = buildCssBundles({
            publicDir: resolvedPublicDir,
            outputDir: stagingOutputDir,
            staticTreeHash: rollupResult.manifest.staticTreeHash,
        });

        const allFiles = new Set([
            ...stageOne.emittedAssets,
            ...rollupResult.emittedFiles,
            ...cssResult.emittedFiles,
        ]);
        const manifest = {
            ...rollupResult.manifest,
            bundles: {
                ...rollupResult.manifest.bundles,
                styles: cssResult.styles,
            },
            cacheVersion,
            files: [...allFiles].sort(),
        };

        const manifestPath = path.join(stagingOutputDir, ASSET_MANIFEST_FILENAME);
        const tempManifestPath = `${manifestPath}.tmp.${process.pid}`;
        fs.writeFileSync(tempManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        fs.renameSync(tempManifestPath, manifestPath);

        const validation = validateBundleOutputDir(stagingOutputDir);
        if (!validation.valid) {
            throw new Error(`Built frontend bundle output failed validation: ${validation.error}`);
        }

        await swapDirectoryInto(stagingOutputDir, resolvedOutputDir);
        if (pruneCache && webpackRoot) {
            pruneWebpackCache(webpackRoot, cacheVersion);
        }

        return {
            outputDir: resolvedOutputDir,
            manifest,
            rollupCache: rollupResult.rollupCache,
            cacheVersion,
            skipped: false,
            warnings: rollupResult.warnings,
        };
    } catch (error) {
        fs.rmSync(stagingOutputDir, { recursive: true, force: true });
        throw error;
    }
}
