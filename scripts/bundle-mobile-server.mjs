#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {Promise<typeof import('esbuild')> | null} */
let esbuildPromise = null;

async function loadEsbuild() {
    if (!esbuildPromise) {
        esbuildPromise = import('esbuild')
            .then((mod) => mod.default ?? mod)
            .catch((error) => {
                esbuildPromise = null;
                throw new Error(
                    `Cannot load "esbuild" required for mobile server bundling (${error?.message ?? error}). Install devDependencies (e.g. npm ci) before staging a mobile target.`,
                    { cause: error },
                );
            });
    }
    return esbuildPromise;
}

export const MOBILE_TARGETS = Object.freeze(['android', 'ios', 'harmony']);
export const JITLESS_MOBILE_TARGETS = new Set(['ios', 'harmony']);

/**
 * Packages kept external on every mobile target because they either serve
 * static assets directly from `node_modules/` (`katex`, `tiktoken`,
 * `@agnai/*`), load runtime data files via `createRequire` / `__dirname`
 * (`tiktoken`, `js-tiktoken`, `gpt-3-encoder`, `yargs`, `write-file-atomic`,
 * `@tootallnate/quickjs-emscripten`), or are build/native packages never
 * executed on mobile (`better-sqlite3`, `webpack`, `terser`, etc.).
 */
export const ALWAYS_EXTERNAL_PACKAGES = Object.freeze([
    'tiktoken',
    'js-tiktoken',
    '@agnai/web-tokenizers',
    '@agnai/sentencepiece-js',
    'katex',
    'write-file-atomic',
    'gpt-3-encoder',
    'yargs',
    '@tootallnate/quickjs-emscripten',
]);

/**
 * Packages marked external in esbuild and pruned from mobile `node_modules/`
 * because they are desktop-only native addons, frontend build toolchains, or
 * disabled optional dependencies.
 */
export const MOBILE_EXCLUDED_EXTERNAL_PACKAGES = Object.freeze([
    'better-sqlite3',
    'fsevents',
    'webpack',
    '@rollup/wasm-node',
    'terser',
    'esbuild',
    '@esbuild/*',
    'sql.js',
    'typescript',
    'run',
    '@mongodb-js/zstd',
    'node-liblzma',
    'node-gyp',
    'pg-native',
    'bufferutil',
    'utf-8-validate',
]);

/**
 * WASM packages kept external and shipped on JIT-capable mobile targets
 * (`android`), and pruned completely on `--jitless` targets (`ios`, `harmony`).
 */
export const WASM_RUNTIME_EXTERNAL_PACKAGES = Object.freeze([
    'sillytavern-transformers',
    'onnxruntime-web',
    '@jimp/wasm-webp',
    '@jimp/wasm-png',
    '@jimp/wasm-jpeg',
    '@jimp/wasm-avif',
    '@jsquash/avif',
    '@jsquash/jpeg',
    '@jsquash/oxipng',
    '@jsquash/png',
    '@jsquash/webp',
]);

const BUNDLE_BANNER = [
    'import { createRequire as __lukerCreateRequire } from "node:module";',
    'import { fileURLToPath as __lukerFileURLToPath } from "node:url";',
    'import { dirname as __lukerDirname } from "node:path";',
    'const require = __lukerCreateRequire(import.meta.url);',
    'const __lukerBundleFilename = __lukerFileURLToPath(import.meta.url);',
    'const __lukerBundleDirname = __lukerDirname(__lukerBundleFilename);',
].join('\n');

const CJS_SHIM_RELATIVE_PATHS = new Set([
    'node_modules/@npmcli/arborist/lib/debug.js',
    'node_modules/@npmcli/run-script/lib/set-path.js',
    'node_modules/bin-links/node_modules/write-file-atomic/lib/index.js',
]);

/**
 * Validate and normalize an optional mobile build target.
 *
 * @param {string | null | undefined} target
 * @returns {'android' | 'ios' | 'harmony' | null}
 */
export function normalizeMobileTarget(target) {
    if (target === undefined || target === null || target === '') {
        return null;
    }
    const normalized = String(target).trim().toLowerCase();
    if (!MOBILE_TARGETS.includes(normalized)) {
        throw new Error(`Invalid mobile target "${target}". Expected one of: ${MOBILE_TARGETS.join(', ')}`);
    }
    return /** @type {'android' | 'ios' | 'harmony'} */ (normalized);
}

/**
 * Return true when `target` runs Node under `--jitless` (no WebAssembly).
 *
 * @param {string | null | undefined} target
 * @returns {boolean}
 */
export function isJitlessTarget(target) {
    const normalized = normalizeMobileTarget(target);
    return normalized !== null && JITLESS_MOBILE_TARGETS.has(normalized);
}

/**
 * Return the list of packages whose runtime files must stay in staged
 * `node_modules/` when the server is bundled with esbuild.
 *
 * @param {'android' | 'ios' | 'harmony' | null} target
 * @returns {string[]}
 */
export function getRequiredExternalRuntimePackages(target) {
    const packages = [...ALWAYS_EXTERNAL_PACKAGES];
    if (!isJitlessTarget(target)) {
        packages.push(...WASM_RUNTIME_EXTERNAL_PACKAGES);
    }
    return packages;
}

function buildEsbuildExternalPatterns(target) {
    const jitless = isJitlessTarget(target);
    const patterns = new Set();
    for (const pkg of ALWAYS_EXTERNAL_PACKAGES) {
        patterns.add(pkg);
        patterns.add(`${pkg}/*`);
    }
    for (const pkg of MOBILE_EXCLUDED_EXTERNAL_PACKAGES) {
        // On mobile targets, `better-sqlite3` is statically imported by
        // `src/storage/engines/sqlite-engine.js` (reached via `users-admin.js`),
        // so it is intercepted by an explicit unavailable-error virtual module
        // rather than failing static ESM link when the desktop addon is pruned.
        if (target && pkg === 'better-sqlite3') {
            continue;
        }
        patterns.add(pkg);
        if (!pkg.includes('*')) {
            patterns.add(`${pkg}/*`);
        }
    }
    for (const pkg of WASM_RUNTIME_EXTERNAL_PACKAGES) {
        // On jitless targets, `sillytavern-transformers` is intercepted by the
        // explicit unavailable-error virtual module so static imports cannot
        // crash server boot while calls still fail loudly.
        if (jitless && pkg === 'sillytavern-transformers') {
            continue;
        }
        patterns.add(pkg);
        patterns.add(`${pkg}/*`);
    }
    patterns.add('@jsquash/*');
    return [...patterns];
}

function replaceExactlyOnce(source, needle, replacement, label) {
    const first = source.indexOf(needle);
    if (first === -1) {
        throw new Error(`Mobile server bundle path alignment failed for ${label}: expected pattern not found: ${needle}`);
    }
    const second = source.indexOf(needle, first + needle.length);
    if (second !== -1) {
        throw new Error(`Mobile server bundle path alignment failed for ${label}: pattern matched multiple times: ${needle}`);
    }
    return `${source.slice(0, first)}${replacement}${source.slice(first + needle.length)}`;
}

/**
 * Create the esbuild plugin that aligns relative `import.meta.url` paths for
 * chunks placed flat under `<outputDir>/src/`, collapses `just-bash` to its
 * single-file CJS bundle (avoiding ~200 tiny command chunks), provides local
 * `__filename`/`__dirname` bindings to the 3 CJS files inside `@npmcli`, and
 * guards `sillytavern-transformers` on `--jitless` targets.
 *
 * @param {string} repoRoot
 * @param {'android' | 'ios' | 'harmony' | null} target
 * @returns {import('esbuild').Plugin}
 */
function createMobileServerBundlePlugin(repoRoot, target) {
    const resolvedRoot = fs.realpathSync(path.resolve(repoRoot));
    const jitless = isJitlessTarget(target);
    const justBashCjs = path.join(resolvedRoot, 'node_modules', 'just-bash', 'dist', 'bundle', 'index.cjs');

    const pathAlignmentTransforms = new Map([
        [
            'plugins.js',
            (code) => replaceExactlyOnce(
                code,
                'const __dirname = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));',
                'const __dirname = path.dirname(import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url)));',
                'plugins.js',
            ),
        ],
        [
            'src/storage/engines/sqlite-schema.js',
            (code) => replaceExactlyOnce(
                code,
                'const MIGRATIONS_DIR = path.join(__dirname, \'migrations\');',
                'const MIGRATIONS_DIR = path.join(__dirname, \'storage\', \'engines\', \'migrations\');',
                'src/storage/engines/sqlite-schema.js',
            ),
        ],
        [
            'src/storage/engines/postgres-schema.js',
            (code) => replaceExactlyOnce(
                code,
                'const MIGRATIONS_DIR = path.join(__dirname, \'migrations\');',
                'const MIGRATIONS_DIR = path.join(__dirname, \'storage\', \'engines\', \'migrations\');',
                'src/storage/engines/postgres-schema.js',
            ),
        ],
        [
            'src/storage/engines/mysql-schema.js',
            (code) => replaceExactlyOnce(
                code,
                'const MIGRATIONS_DIR = path.join(__dirname, \'migrations\');',
                'const MIGRATIONS_DIR = path.join(__dirname, \'storage\', \'engines\', \'migrations\');',
                'src/storage/engines/mysql-schema.js',
            ),
        ],
        [
            'src/ai/vfs/index.js',
            (code) => replaceExactlyOnce(
                code,
                'const DEFAULT_REPO_ROOT = path.resolve(MODULE_DIR, \'..\', \'..\', \'..\');',
                'const DEFAULT_REPO_ROOT = path.resolve(MODULE_DIR, \'..\');',
                'src/ai/vfs/index.js',
            ),
        ],
        [
            'src/sync/backends/s3/verify-runner.js',
            (code) => replaceExactlyOnce(
                code,
                'const WORKER_URL = new URL(\'./verify-worker.js\', import.meta.url);',
                'const WORKER_URL = new URL(\'./sync/backends/s3/verify-worker.js\', import.meta.url);',
                'src/sync/backends/s3/verify-runner.js',
            ),
        ],
        [
            'src/frontend-bundles/index.js',
            (code) => replaceExactlyOnce(
                code,
                'const BUILDER_DIR = path.dirname(fileURLToPath(import.meta.url));',
                'const BUILDER_DIR = path.join(serverDirectory, \'src\', \'frontend-bundles\');',
                'src/frontend-bundles/index.js',
            ),
        ],
    ]);

    return {
        name: 'luker-mobile-server-bundle',
        setup(build) {
            // Resolve `just-bash` to its prebuilt single-file CJS bundle so esbuild
            // does not emit ~200 tiny per-command ESM chunk files.
            if (fs.existsSync(justBashCjs)) {
                build.onResolve({ filter: /^just-bash$/ }, () => ({
                    path: justBashCjs,
                }));
            }

            if (target) {
                build.onResolve({ filter: /^better-sqlite3$/ }, () => ({
                    path: 'better-sqlite3',
                    namespace: 'luker-mobile-unavailable',
                }));
                build.onLoad({ filter: /^better-sqlite3$/, namespace: 'luker-mobile-unavailable' }, () => {
                    const msg = `better-sqlite3 native addon is unavailable on mobile target "${target}".`;
                    return {
                        loader: 'js',
                        contents: [
                            'export default class BetterSqlite3Unavailable {',
                            `    constructor() { throw new Error(${JSON.stringify(msg)}); }`,
                            '}',
                        ].join('\n'),
                    };
                });
            }

            if (jitless) {
                build.onResolve({ filter: /^sillytavern-transformers$/ }, () => ({
                    path: 'sillytavern-transformers',
                    namespace: 'luker-jitless-unavailable',
                }));
                build.onLoad({ filter: /.*/, namespace: 'luker-jitless-unavailable' }, (args) => {
                    const msg = `${args.path} requires WebAssembly, which is unavailable on jitless target "${target}".`;
                    return {
                        loader: 'js',
                        contents: [
                            `const fail = () => { throw new Error(${JSON.stringify(msg)}); };`,
                            'export const pipeline = fail;',
                            'export const env = { backends: { onnx: { wasm: {} } } };',
                            'export const RawImage = { fromBlob: fail };',
                            'export default { pipeline, env, RawImage };',
                        ].join('\n'),
                    };
                });
            }

            build.onLoad({ filter: /\.js$/ }, (args) => {
                let realArgPath;
                try {
                    realArgPath = fs.realpathSync(args.path);
                } catch {
                    realArgPath = path.resolve(args.path);
                }
                const relPath = path.relative(resolvedRoot, realArgPath).replaceAll(path.sep, '/');
                const align = pathAlignmentTransforms.get(relPath);
                if (align) {
                    const source = fs.readFileSync(args.path, 'utf8');
                    return {
                        loader: 'js',
                        contents: align(source),
                    };
                }
                if (CJS_SHIM_RELATIVE_PATHS.has(relPath)) {
                    const source = fs.readFileSync(args.path, 'utf8');
                    return {
                        loader: 'js',
                        contents: `var __filename = __lukerBundleFilename, __dirname = __lukerBundleDirname;\n${source}`,
                    };
                }
                return null;
            });
        },
    };
}

function copyDirFiles(srcDir, dstDir) {
    let copied = 0;
    if (!fs.existsSync(srcDir)) {
        return copied;
    }
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const src = path.join(srcDir, entry.name);
        const dst = path.join(dstDir, entry.name);
        const stat = fs.statSync(src);
        if (stat.isDirectory()) {
            copied += copyDirFiles(src, dst);
        } else if (stat.isFile()) {
            fs.copyFileSync(src, dst);
            copied += 1;
        }
    }
    return copied;
}

/**
 * Bundle Luker's Node server code into flat ESM chunks under `<outputDir>/src/`
 * plus standalone `plugins.js` and `src/sync/backends/s3/verify-worker.js`, and
 * copy non-JS runtime assets under `src/` (`migrations/`, `tokenizers/`).
 *
 * @param {object} options
 * @param {string} options.repoRoot
 * @param {string} options.outputDir
 * @param {'android' | 'ios' | 'harmony' | null} [options.target=null]
 * @returns {Promise<{
 *   fileCount: number,
 *   bundleBytes: number,
 *   chunkCount: number,
 *   copiedAssetCount: number,
 * }>}
 */
export async function bundleMobileServer({ repoRoot, outputDir, target = null }) {
    if (!repoRoot || !outputDir) {
        throw new Error('bundleMobileServer requires repoRoot and outputDir');
    }
    const esbuild = await loadEsbuild();
    const resolvedRoot = fs.realpathSync(path.resolve(repoRoot));
    const resolvedOut = path.resolve(outputDir);
    const normalizedTarget = normalizeMobileTarget(target);
    const external = buildEsbuildExternalPatterns(normalizedTarget);
    const plugin = createMobileServerBundlePlugin(resolvedRoot, normalizedTarget);

    const serverMainSrc = path.join(resolvedRoot, 'src', 'server-main.js');
    const commandLineSrc = path.join(resolvedRoot, 'src', 'command-line.js');
    const serverDirectorySrc = path.join(resolvedRoot, 'src', 'server-directory.js');
    const verifyWorkerSrc = path.join(resolvedRoot, 'src', 'sync', 'backends', 's3', 'verify-worker.js');
    const pluginsSrc = path.join(resolvedRoot, 'plugins.js');
    const serverEntrySrc = path.join(resolvedRoot, 'server.js');

    for (const requiredFile of [serverEntrySrc, serverMainSrc, commandLineSrc, serverDirectorySrc, verifyWorkerSrc, pluginsSrc]) {
        if (!fs.existsSync(requiredFile)) {
            throw new Error(`Missing required server bundle entry: ${requiredFile}`);
        }
    }

    const srcOutDir = path.join(resolvedOut, 'src');
    fs.rmSync(srcOutDir, { recursive: true, force: true });
    fs.mkdirSync(srcOutDir, { recursive: true });

    const commonOptions = {
        absWorkingDir: resolvedRoot,
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        minify: true,
        keepNames: true,
        metafile: true,
        external,
        banner: { js: BUNDLE_BANNER },
        plugins: [plugin],
        logLevel: 'warning',
    };

    // 1. Main server + plugins CLI graph — all entries and split chunks sit flat
    // under `<outputDir>/src/` so `src/server-directory.js` always resolves
    // `<outputDir>` cleanly via one parent step and `plugins-cli` shares chunks.
    const mainResult = await esbuild.build({
        ...commonOptions,
        splitting: true,
        entryPoints: {
            'server-main': serverMainSrc,
            'command-line': commandLineSrc,
            'server-directory': serverDirectorySrc,
            'plugins-cli': pluginsSrc,
        },
        outdir: srcOutDir,
        chunkNames: '_chunk-[name]-[hash]',
    });

    // 2. Standalone worker_threads entry for S3 pack verification.
    const workerOutFile = path.join(srcOutDir, 'sync', 'backends', 's3', 'verify-worker.js');
    fs.mkdirSync(path.dirname(workerOutFile), { recursive: true });
    const workerResult = await esbuild.build({
        ...commonOptions,
        splitting: false,
        entryPoints: [verifyWorkerSrc],
        outfile: workerOutFile,
    });

    // 3. Thin root `plugins.js` wrapper delegating to `./src/plugins-cli.js`.
    const pluginsWrapperPath = path.join(resolvedOut, 'plugins.js');
    const pluginsWrapperSource = 'import \'./src/plugins-cli.js\';\n';
    fs.writeFileSync(pluginsWrapperPath, pluginsWrapperSource, 'utf8');

    // 4. Copy the thin root `server.js` entry (imports `./src/command-line.js`,
    // `./src/server-directory.js`, and `./src/server-main.js`).
    fs.copyFileSync(serverEntrySrc, path.join(resolvedOut, 'server.js'));

    // 5. Copy non-JS runtime assets under `src/` (`migrations/`, `tokenizers/`, `skills/.gitkeep`).
    let copiedAssetCount = 0;
    copiedAssetCount += copyDirFiles(
        path.join(resolvedRoot, 'src', 'storage', 'engines', 'migrations'),
        path.join(srcOutDir, 'storage', 'engines', 'migrations'),
    );
    copiedAssetCount += copyDirFiles(
        path.join(resolvedRoot, 'src', 'tokenizers'),
        path.join(srcOutDir, 'tokenizers'),
    );
    const skillsGitkeep = path.join(resolvedRoot, 'src', 'skills', '.gitkeep');
    if (fs.existsSync(skillsGitkeep)) {
        const dstGitkeep = path.join(srcOutDir, 'skills', '.gitkeep');
        fs.mkdirSync(path.dirname(dstGitkeep), { recursive: true });
        fs.copyFileSync(skillsGitkeep, dstGitkeep);
        copiedAssetCount += 1;
    }

    const allOutputs = [
        ...Object.values(mainResult.metafile.outputs),
        ...Object.values(workerResult.metafile.outputs),
    ];
    const bundleBytes = allOutputs.reduce((sum, item) => sum + item.bytes, 0)
        + fs.statSync(serverEntrySrc).size
        + Buffer.byteLength(pluginsWrapperSource, 'utf8');
    const chunkCount = allOutputs.length;
    // +2 for root `server.js` and root `plugins.js` wrapper
    const fileCount = chunkCount + 2 + copiedAssetCount;

    return {
        fileCount,
        bundleBytes,
        chunkCount,
        copiedAssetCount,
    };
}

function parseCliArgs(argv) {
    const parsed = {
        repoRoot: null,
        outputDir: null,
        target: null,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--repo-root') {
            parsed.repoRoot = argv[++i];
        } else if (arg === '--output-dir') {
            parsed.outputDir = argv[++i];
        } else if (arg === '--target') {
            parsed.target = argv[++i];
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return parsed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
    const cli = parseCliArgs(process.argv.slice(2));
    const repoRoot = path.resolve(cli.repoRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
    if (!cli.outputDir) {
        console.error('Usage: node scripts/bundle-mobile-server.mjs --output-dir <dir> [--repo-root <dir>] [--target android|ios|harmony]');
        process.exit(1);
    }
    const stats = await bundleMobileServer({
        repoRoot,
        outputDir: path.resolve(cli.outputDir),
        target: cli.target,
    });
    console.log(JSON.stringify(stats));
}
