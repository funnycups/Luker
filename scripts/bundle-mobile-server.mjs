#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @type {Promise<typeof import('esbuild')> | null} */
let esbuildPromise = null;
/** @type {Promise<typeof import('acorn')> | null} */
let acornPromise = null;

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

async function loadAcorn() {
    if (!acornPromise) {
        acornPromise = import('acorn')
            .catch((error) => {
                acornPromise = null;
                throw new Error(
                    `Cannot load "acorn" required for mobile server bundle path auditing (${error?.message ?? error}). Install devDependencies (e.g. npm ci) before staging a mobile target.`,
                    { cause: error },
                );
            });
    }
    return acornPromise;
}

export const MOBILE_TARGETS = Object.freeze(['android', 'ios', 'harmony']);
export const JITLESS_MOBILE_TARGETS = new Set(['ios', 'harmony']);

/**
 * Packages kept external on every mobile target because they either serve
 * static assets directly from `node_modules/` (`katex`, `tiktoken`,
 * `@agnai/*`), load runtime data files via `createRequire` / `__dirname`
 * (`tiktoken`, `js-tiktoken`, `gpt-3-encoder`, `yargs`, `write-file-atomic`),
 * or are build/native packages never executed on mobile (`better-sqlite3`,
 * `webpack`, `terser`, etc.).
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
    'quickjs-wasi',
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
        // On jitless targets, `sillytavern-transformers` and `quickjs-wasi` are
        // intercepted by the explicit unavailable-error virtual module so static
        // imports cannot crash server boot while calls still fail loudly.
        if (jitless && (pkg === 'sillytavern-transformers' || pkg === 'quickjs-wasi')) {
            continue;
        }
        patterns.add(pkg);
        patterns.add(`${pkg}/*`);
    }
    patterns.add('@jsquash/*');
    return [...patterns];
}

const ALLOWED_IMPORT_META_PATH_FILES = new Set([
    'src/server-directory.js',
]);

function isSafeCreateRequireImportMetaUrl(node, parent, grandParent, createRequireIds, moduleNamespaces) {
    if (
        !parent
        || parent.type !== 'MemberExpression'
        || parent.computed
        || parent.object !== node
        || parent.property?.type !== 'Identifier'
        || parent.property.name !== 'url'
    ) {
        return false;
    }
    if (
        !grandParent
        || grandParent.type !== 'CallExpression'
        || grandParent.arguments.length !== 1
        || grandParent.arguments[0] !== parent
    ) {
        return false;
    }
    const { callee } = grandParent;
    if (callee?.type === 'Identifier') {
        return createRequireIds.has(callee.name);
    }
    if (
        callee?.type === 'MemberExpression'
        && !callee.computed
        && callee.object?.type === 'Identifier'
        && moduleNamespaces.has(callee.object.name)
        && callee.property?.type === 'Identifier'
        && callee.property.name === 'createRequire'
    ) {
        return true;
    }
    return false;
}

function isRelativePathLiteral(node) {
    if (!node) return false;
    if (node.type === 'Literal' && typeof node.value === 'string') {
        return node.value.startsWith('./') || node.value.startsWith('../') || node.value === '.' || node.value === '..';
    }
    if (node.type === 'TemplateLiteral' && node.quasis.length > 0) {
        const head = node.quasis[0]?.value?.cooked ?? '';
        return head.startsWith('./') || head.startsWith('../');
    }
    return false;
}

/**
 * Rejects module-relative `import.meta` path lookups in repository source files
 * bundled flat under `<outputDir>/src/`. Only `src/server-directory.js` may
 * compute the repository root from its own module location; other modules may
 * use `createRequire(import.meta.url)` for package or absolute-path requires
 * (never relative `./` or `../` specifiers) and must anchor repository paths on
 * `serverDirectory`.
 *
 * @param {string} source
 * @param {string} relPath
 * @param {typeof import('acorn')} acorn
 */
export function assertNoUnsafeImportMeta(source, relPath, acorn) {
    if (ALLOWED_IMPORT_META_PATH_FILES.has(relPath) || !source.includes('import.meta')) {
        return;
    }
    const ast = acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        locations: true,
    });

    const createRequireIds = new Set();
    const moduleNamespaces = new Set();
    for (const stmt of ast.body) {
        if (stmt.type !== 'ImportDeclaration') continue;
        const spec = stmt.source?.value;
        if (spec !== 'node:module' && spec !== 'module') continue;
        for (const item of stmt.specifiers) {
            if (item.type === 'ImportSpecifier' && item.imported?.name === 'createRequire') {
                createRequireIds.add(item.local.name);
            } else if (item.type === 'ImportDefaultSpecifier' || item.type === 'ImportNamespaceSpecifier') {
                moduleNamespaces.add(item.local.name);
            }
        }
    }

    const unsafeLines = [];
    const relativeRequireLines = [];
    const boundCreateRequireFns = new Set();

    const visit = (node, parent, grandParent, greatGrandParent) => {
        if (!node || typeof node !== 'object') return;
        if (
            node.type === 'MetaProperty'
            && node.meta?.name === 'import'
            && node.property?.name === 'meta'
        ) {
            if (!isSafeCreateRequireImportMetaUrl(node, parent, grandParent, createRequireIds, moduleNamespaces)) {
                unsafeLines.push(node.loc?.start?.line ?? '?');
                return;
            }
            // Track `const req = createRequire(import.meta.url)` bindings and
            // reject immediate relative calls like `createRequire(import.meta.url)('../package.json')`.
            if (greatGrandParent?.type === 'VariableDeclarator' && greatGrandParent.id?.type === 'Identifier' && greatGrandParent.init === grandParent) {
                boundCreateRequireFns.add(greatGrandParent.id.name);
            } else if (greatGrandParent?.type === 'CallExpression' && greatGrandParent.callee === grandParent) {
                if (isRelativePathLiteral(greatGrandParent.arguments[0])) {
                    relativeRequireLines.push(greatGrandParent.loc?.start?.line ?? '?');
                }
            }
            return;
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
            if (Array.isArray(value)) {
                for (const child of value) {
                    if (child && typeof child.type === 'string') {
                        visit(child, node, parent, grandParent);
                    }
                }
            } else if (value && typeof value.type === 'string') {
                visit(value, node, parent, grandParent);
            }
        }
    };
    visit(ast, null, null, null);

    if (boundCreateRequireFns.size > 0) {
        const visitRequires = (node) => {
            if (!node || typeof node !== 'object') return;
            if (
                node.type === 'CallExpression'
                && (
                    (node.callee?.type === 'Identifier' && boundCreateRequireFns.has(node.callee.name))
                    || (
                        node.callee?.type === 'MemberExpression'
                        && !node.callee.computed
                        && node.callee.object?.type === 'Identifier'
                        && boundCreateRequireFns.has(node.callee.object.name)
                        && node.callee.property?.type === 'Identifier'
                        && node.callee.property.name === 'resolve'
                    )
                )
                && isRelativePathLiteral(node.arguments[0])
            ) {
                relativeRequireLines.push(node.loc?.start?.line ?? '?');
            }
            for (const [key, value] of Object.entries(node)) {
                if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
                if (Array.isArray(value)) {
                    for (const child of value) {
                        if (child && typeof child.type === 'string') visitRequires(child);
                    }
                } else if (value && typeof value.type === 'string') {
                    visitRequires(value);
                }
            }
        };
        visitRequires(ast);
    }

    if (unsafeLines.length > 0) {
        const lineList = [...new Set(unsafeLines)].join(', ');
        throw new Error(
            `Mobile server bundle rejected module-relative import.meta usage in ${relPath} (line ${lineList}). `
            + 'Bundled server chunks are flattened under src/, so relative import.meta paths break at runtime. '
            + 'Anchor paths on serverDirectory from src/server-directory.js (or reuse packageJson from src/util/version-detect.js).',
        );
    }

    if (relativeRequireLines.length > 0) {
        const lineList = [...new Set(relativeRequireLines)].join(', ');
        throw new Error(
            `Mobile server bundle rejected relative createRequire(import.meta.url) path in ${relPath} (line ${lineList}). `
            + 'Bundled server chunks are flattened under src/, so relative require paths break at runtime. '
            + 'Anchor paths on serverDirectory from src/server-directory.js (or reuse packageJson from src/util/version-detect.js).',
        );
    }
}

/**
 * Create the esbuild plugin that audits bundled repository modules against
 * module-relative `import.meta` path resolution, collapses `just-bash` to its
 * single-file CJS bundle (avoiding ~200 tiny command chunks), provides local
 * `__filename`/`__dirname` bindings to the 3 CJS files inside `@npmcli`, and
 * guards `better-sqlite3` / `sillytavern-transformers` on mobile/jitless targets.
 *
 * @param {string} repoRoot
 * @param {'android' | 'ios' | 'harmony' | null} target
 * @param {typeof import('acorn')} acorn
 * @returns {import('esbuild').Plugin}
 */
function createMobileServerBundlePlugin(repoRoot, target, acorn) {
    const resolvedRoot = fs.realpathSync(path.resolve(repoRoot));
    const jitless = isJitlessTarget(target);
    const justBashCjs = path.join(resolvedRoot, 'node_modules', 'just-bash', 'dist', 'bundle', 'index.cjs');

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
                build.onResolve({ filter: /^(?:sillytavern-transformers|pac-proxy-agent|quickjs-wasi)$/ }, (args) => ({
                    path: args.path,
                    namespace: 'luker-jitless-unavailable',
                }));
                build.onLoad({ filter: /.*/, namespace: 'luker-jitless-unavailable' }, (args) => {
                    const msg = `${args.path} requires WebAssembly, which is unavailable on jitless target "${target}".`;
                    return {
                        loader: 'js',
                        contents: [
                            `const fail = () => { throw new Error(${JSON.stringify(msg)}); };`,
                            'export class PacProxyAgent { constructor() { fail(); } }',
                            'export const QuickJS = { createVm: fail };',
                            'export const pipeline = fail;',
                            'export const env = { backends: { onnx: { wasm: {} } } };',
                            'export const RawImage = { fromBlob: fail };',
                            'export default { PacProxyAgent, QuickJS, pipeline, env, RawImage };',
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
                if (CJS_SHIM_RELATIVE_PATHS.has(relPath)) {
                    const source = fs.readFileSync(args.path, 'utf8');
                    return {
                        loader: 'js',
                        contents: `var __filename = __lukerBundleFilename, __dirname = __lukerBundleDirname;\n${source}`,
                    };
                }
                if (relPath && !relPath.startsWith('..') && !relPath.startsWith('node_modules/')) {
                    const source = fs.readFileSync(args.path, 'utf8');
                    assertNoUnsafeImportMeta(source, relPath, acorn);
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
 * plus standalone `plugins.js`, `src/sync/backends/s3/verify-worker.js`, and
 * `src/ai/bash-worker.js`, and copy non-JS runtime assets under `src/`
 * (`migrations/`, `tokenizers/`).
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
    const [esbuild, acorn] = await Promise.all([loadEsbuild(), loadAcorn()]);
    const resolvedRoot = fs.realpathSync(path.resolve(repoRoot));
    const resolvedOut = path.resolve(outputDir);
    const normalizedTarget = normalizeMobileTarget(target);
    const external = buildEsbuildExternalPatterns(normalizedTarget);
    const plugin = createMobileServerBundlePlugin(resolvedRoot, normalizedTarget, acorn);

    const serverMainSrc = path.join(resolvedRoot, 'src', 'server-main.js');
    const commandLineSrc = path.join(resolvedRoot, 'src', 'command-line.js');
    const serverDirectorySrc = path.join(resolvedRoot, 'src', 'server-directory.js');
    const verifyWorkerSrc = path.join(resolvedRoot, 'src', 'sync', 'backends', 's3', 'verify-worker.js');
    const bashWorkerSrc = path.join(resolvedRoot, 'src', 'ai', 'bash-worker.js');
    const pluginsSrc = path.join(resolvedRoot, 'plugins.js');
    const serverEntrySrc = path.join(resolvedRoot, 'server.js');

    for (const requiredFile of [serverEntrySrc, serverMainSrc, commandLineSrc, serverDirectorySrc, verifyWorkerSrc, bashWorkerSrc, pluginsSrc]) {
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

    // 2. Standalone worker_threads entries for S3 pack verification and VFS bash execution.
    const workerOutFile = path.join(srcOutDir, 'sync', 'backends', 's3', 'verify-worker.js');
    fs.mkdirSync(path.dirname(workerOutFile), { recursive: true });
    const workerResult = await esbuild.build({
        ...commonOptions,
        splitting: false,
        entryPoints: [verifyWorkerSrc],
        outfile: workerOutFile,
    });

    const bashWorkerOutFile = path.join(srcOutDir, 'ai', 'bash-worker.js');
    fs.mkdirSync(path.dirname(bashWorkerOutFile), { recursive: true });
    const bashWorkerResult = await esbuild.build({
        ...commonOptions,
        splitting: false,
        entryPoints: [bashWorkerSrc],
        outfile: bashWorkerOutFile,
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
        ...Object.values(bashWorkerResult.metafile.outputs),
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
