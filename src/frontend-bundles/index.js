import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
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

const require = createRequire(import.meta.url);
// Read bundler versions from package.json instead of importing them eagerly so
// server boot on prebuilt runtimes never drags webpack or Rollup into memory.
const webpackVersion = require('webpack/package.json').version;
const rollupWasmVersion = require('@rollup/wasm-node/package.json').version;
const appVersion = await getVersion();

const BUILDER_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILDER_SOURCE_FILES = Object.freeze([
    path.join(serverDirectory, 'package.json'),
    path.join(serverDirectory, 'package-lock.json'),
    path.join(serverDirectory, 'webpack.config.js'),
    path.join(BUILDER_DIR, 'prebuilt.js'),
    path.join(BUILDER_DIR, 'facades.js'),
    path.join(BUILDER_DIR, 'scanner.js'),
    path.join(BUILDER_DIR, 'rollup-builder.js'),
    path.join(BUILDER_DIR, 'index.js'),
]);

/**
 * Recursively feeds `(relativePath, size, mtimeMs)` for all non-ignored files under `publicDir`
 * into `hash`.
 * @param {string} rootDir
 * @param {string} currentDir
 * @param {Array<string>} out
 */
function collectPublicStatEntries(rootDir, currentDir, out) {
    for (const dirent of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const absPath = path.join(currentDir, dirent.name);
        const relPath = toPosixPath(path.relative(rootDir, absPath));
        if (isExcludedPublicRelativePath(relPath)) {
            continue;
        }
        if (dirent.isDirectory()) {
            collectPublicStatEntries(rootDir, absPath, out);
        } else if (dirent.isFile()) {
            const stat = fs.statSync(absPath);
            out.push(`${relPath}\0${stat.size}\0${stat.mtimeMs}`);
        }
    }
}

/**
 * Computes a deterministic 16-char SHA-256 build cache key incorporating app version,
 * git revision, bundler versions, builder sources, and non-ignored `public/` file stats.
 * @param {{ publicDir?: string, minify?: boolean }} [options]
 * @returns {string}
 */
export function computeBuildCacheVersion({
    publicDir = path.join(serverDirectory, 'public'),
    minify = false,
} = {}) {
    const resolvedPublicDir = path.resolve(publicDir);
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify([
        appVersion.lukerVersion,
        appVersion.gitRevision,
        webpackVersion,
        rollupWasmVersion,
        Boolean(minify),
    ]));

    for (const filePath of BUILDER_SOURCE_FILES) {
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            const stat = fs.statSync(filePath);
            hash.update(`\0B:${toPosixPath(path.relative(serverDirectory, filePath))}\0${stat.size}\0${stat.mtimeMs}`);
        }
    }

    const statEntries = [];
    if (fs.existsSync(resolvedPublicDir)) {
        collectPublicStatEntries(resolvedPublicDir, resolvedPublicDir, statEntries);
    }
    statEntries.sort();
    for (const entry of statEntries) {
        hash.update(`\0P:${entry}`);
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
 * @param {boolean} [options.forceDist=false]
 * @param {boolean} [options.pruneCache=false]
 * @param {boolean} [options.minify]
 * @param {any} [options.cache=null]
 * @param {string} [options.publicDir]
 * @param {string} [options.outputDir]
 * @param {string} [options.cacheDir]
 * @param {boolean} [options.forceRebuild=false]
 */
export async function runFrontendBuild({
    forceDist = false,
    pruneCache = false,
    minify = Boolean(forceDist),
    cache = null,
    publicDir = path.join(serverDirectory, 'public'),
    outputDir,
    cacheDir,
    forceRebuild = false,
} = {}) {
    const resolvedPublicDir = path.resolve(publicDir);
    const cacheVersion = computeBuildCacheVersion({ publicDir: resolvedPublicDir, minify });

    const useDefaultRoot = !outputDir || !cacheDir;
    const webpackRoot = useDefaultRoot ? getWebpackRoot({ forceDist }) : null;
    const resolvedOutputDir = outputDir
        ? path.resolve(outputDir)
        : path.join(webpackRoot, cacheVersion, 'output');
    const resolvedCacheDir = cacheDir
        ? path.resolve(cacheDir)
        : path.join(webpackRoot, cacheVersion, 'cache');

    if (pruneCache && webpackRoot) {
        pruneWebpackCache(webpackRoot, cacheVersion);
    }

    if (!forceRebuild) {
        const cached = validateBundleOutputDir(resolvedOutputDir);
        if (cached.valid && cached.manifest?.cacheVersion === cacheVersion) {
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
            forceDist,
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
            minify,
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

        const allFiles = new Set([
            ...stageOne.emittedAssets,
            ...rollupResult.emittedFiles,
        ]);
        const manifest = {
            ...rollupResult.manifest,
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
