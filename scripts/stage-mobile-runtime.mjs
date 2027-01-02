#!/usr/bin/env node

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveGitBuildMeta, writeBuildMetaFile } from './build-meta.mjs';
import {
    ASSET_MANIFEST_FILENAME,
    LEGACY_VENDOR_FILES,
    resolveLatestBundleOutputDir,
    validateBundleOutputDir,
} from '../src/frontend-bundles/prebuilt.js';
import {
    getRequiredExternalRuntimePackages,
    isJitlessTarget,
    normalizeMobileTarget,
} from './bundle-mobile-server.mjs';

export const RUNTIME_TREE_VERSION_FILE = '.runtime-tree-version';
export const PACKAGED_RUNTIME_TREE_VERSION_FILE = 'runtime-tree-version.txt';
export const PACKAGED_RUNTIME_BUNDLE_SIZE_FILE = 'runtime-bundle-size.txt';

const BUNDLE_MOBILE_SERVER_SCRIPT = fileURLToPath(new URL('./bundle-mobile-server.mjs', import.meta.url));

const TOP_LEVEL_ITEMS = [
    'server.js',
    'webpack.config.js',
    'package.json',
    'package-lock.json',
    'plugins.js',
    'src',
];

const BUNDLED_SERVER_TOP_LEVEL_ITEMS = [
    'webpack.config.js',
    'package.json',
    'package-lock.json',
];

const GIT_DERIVED_SHIPPABLE_ROOTS = ['public', 'default', 'plugins'];
const SHIPPED_CHANGELOG_FILES = [
    'docs/changelog.md',
    'docs/zh-CN/changelog.md',
    'docs/zh-TW/changelog.md',
];
const EXCLUDED_DOC_DIRS = new Set(['.vitepress', 'node_modules', 'dist', 'cache', 'superpowers']);

export function isShippableDocMarkdown(relativePath) {
    const normalized = String(relativePath || '').replaceAll(path.sep, '/');
    if (!normalized.startsWith('docs/') || !normalized.toLowerCase().endsWith('.md')) {
        return false;
    }
    const segments = normalized.split('/').slice(1);
    return !segments.some(seg => EXCLUDED_DOC_DIRS.has(seg) || seg.startsWith('.'));
}

function resolvePrebuiltBundlesDir(repoRoot) {
    const distRoot = path.join(repoRoot, 'dist');
    const prebuiltRoot = path.join(distRoot, '_prebuilt-bundles');
    if (fs.existsSync(prebuiltRoot)) {
        const prebuiltValidation = validateBundleOutputDir(prebuiltRoot);
        if (prebuiltValidation.valid) {
            return prebuiltRoot;
        }
        throw new Error(
            `Invalid prebuilt frontend bundles under ${prebuiltRoot}; expected ${ASSET_MANIFEST_FILENAME}, ${LEGACY_VENDOR_FILES.join(', ')}, and all manifest files. ${prebuiltValidation.error}`,
        );
    }
    const webpackRoot = path.join(distRoot, '_webpack');
    const { dir, errors } = resolveLatestBundleOutputDir(webpackRoot);
    if (dir) {
        return dir;
    }
    const rootValidation = validateBundleOutputDir(distRoot);
    if (rootValidation.valid) {
        return distRoot;
    }
    if (errors.length === 0) {
        errors.push(rootValidation.error);
    }
    throw new Error(
        `Missing valid prebuilt frontend bundles under ${distRoot}; expected ${ASSET_MANIFEST_FILENAME}, ${LEGACY_VENDOR_FILES.join(', ')}, and all manifest files. ${errors.join(' | ')}`,
    );
}

const PRUNED_NODE_MODULES_DIR_NAMES = new Set([
    '__tests__',
    '__mocks__',
    '__image_snapshots__',
    'test',
    'tests',
    'example',
    'examples',
    'fixtures',
    'benchmark',
    'benchmarks',
    'coverage',
    '.github',
    '.git',
    '.vscode',
    '.idea',
]);

const PRUNED_NODE_MODULES_FILE_EXTENSIONS = [
    '.d.ts.map',
    '.d.mts.map',
    '.d.cts.map',
    '.d.ts',
    '.d.mts',
    '.d.cts',
    '.js.map',
    '.mjs.map',
    '.cjs.map',
    '.ts.map',
    '.css.map',
    '.map',
    '.md',
    '.markdown',
    '.mkd',
    '.c',
    '.cc',
    '.cpp',
    '.cxx',
    '.h',
    '.hh',
    '.hpp',
    '.hxx',
    '.gyp',
    '.gypi',
    '.o',
    '.obj',
    '.a',
    '.lib',
    '.pdb',
    '.exp',
    '.flow',
];

const PRUNED_NODE_MODULES_EXACT_NAMES = new Set([
    'binding.gyp',
    'tsconfig.json',
    'jsconfig.json',
    'makefile',
    'cmakelists.txt',
    '.eslintrc',
    '.eslintrc.js',
    '.eslintrc.json',
    '.eslintrc.yml',
    '.prettierrc',
    '.prettierrc.js',
    '.prettierrc.json',
    '.npmignore',
    '.travis.yml',
    '.editorconfig',
    '.jshintrc',
    'gulpfile.js',
    'gruntfile.js',
    'rollup.config.js',
    'karma.conf.js',
]);

const PRUNED_NODE_MODULES_PREFIXES = [
    'readme',
    'changelog',
    'history',
    'authors',
    'contributors',
    'maintainers',
    'security',
    'code_of_conduct',
    'contributing',
];

const PRESERVED_COMPLIANCE_PREFIXES = [
    'license',
    'licence',
    'copying',
    'notice',
    'patents',
];

function isPackageRootSegment(segments, index) {
    let pkgStart = 0;
    for (let i = 0; i < index; i++) {
        if (segments[i] === 'node_modules') {
            pkgStart = i + 1;
        }
    }
    if (segments[index] === 'node_modules') {
        return true;
    }
    if (index === pkgStart) {
        return true;
    }
    if (index === pkgStart + 1 && segments[pkgStart].startsWith('@')) {
        return true;
    }
    return false;
}

const PRUNED_TIKTOKEN_ROOT_FILES = new Set([
    'tiktoken_bg.wasm',
    'tiktoken_bg.js',
    'tiktoken_bg.cjs',
    'tiktoken.js',
    'tiktoken.cjs',
    'init.js',
    'init.cjs',
    'load.js',
    'load.cjs',
]);

const PRUNED_JS_TIKTOKEN_DIST_FILES = new Set([
    'index.js',
    'index.cjs',
]);

const MOBILE_PRUNED_PACKAGES = new Set([
    'better-sqlite3',
    'fsevents',
    'terser',
    'esbuild',
    '@esbuild',
    'node-gyp',
    'typescript',
    'run',
    'sql.js',
    '@mongodb-js/zstd',
    'node-liblzma',
]);

const MOBILE_PACKAGE_JSON_ONLY_PACKAGES = new Set([
    'webpack',
    '@rollup/wasm-node',
]);

const JITLESS_PRUNED_PACKAGES = new Set([
    'sillytavern-transformers',
    'onnxruntime-web',
    'quickjs-wasi',
    'onnx-proto',
    'protobufjs',
    'jimp',
    '@jimp/wasm-webp',
    '@jimp/wasm-png',
    '@jimp/wasm-jpeg',
    '@jimp/wasm-avif',
    '@jsquash',
    'sql.js',
]);

// Browser-only UMD/ES5/WebGL bundles inside `onnxruntime-web/dist/` that Node's
// `dist/ort-web.node.js` entry never loads.
const PRUNED_ONNXRUNTIME_BROWSER_DIST_FILES = new Set([
    'ort.js',
    'ort.min.js',
    'ort.es5.min.js',
    'ort.es6.min.js',
    'ort-web.js',
    'ort-web.min.js',
    'ort-web.es5.min.js',
    'ort-web.es6.min.js',
    'ort.webgl.min.js',
    'ort.wasm.min.js',
    'ort.wasm-core.min.js',
]);

// Browser-only webpack bundles inside `sillytavern-transformers/dist/`; Node
// loads `main: "./src/transformers.js"` and only reads `dist/ort-wasm*.wasm`.
const PRUNED_TRANSFORMERS_BROWSER_DIST_FILES = new Set([
    'transformers.js',
    'transformers.min.js',
]);

function isComplianceFilename(lowerBase) {
    for (const prefix of PRESERVED_COMPLIANCE_PREFIXES) {
        if (
            lowerBase === prefix ||
            lowerBase.startsWith(`${prefix}.`) ||
            lowerBase.startsWith(`${prefix}-`) ||
            lowerBase.startsWith(`${prefix}_`)
        ) {
            return true;
        }
    }
    return false;
}

function getTopLevelPackageKey(segments) {
    if (segments.length === 0) {
        return '';
    }
    if (segments[0].startsWith('@')) {
        return segments.length >= 2 ? `${segments[0]}/${segments[1]}` : segments[0];
    }
    return segments[0];
}

function getPackageInnerSegments(segments) {
    if (segments.length === 0) {
        return [];
    }
    if (segments[0].startsWith('@')) {
        return segments.slice(2);
    }
    return segments.slice(1);
}

/**
 * Target-aware pruning rules inside `node_modules/` for mobile platforms.
 * Desktop / untargeted invocations (`target === null`) skip these rules so
 * host native addons and full desktop toolchains stay untouched.
 *
 * @param {string[]} segments
 * @param {boolean} isDirectory
 * @param {'android' | 'ios' | 'harmony' | null} target
 * @returns {boolean}
 */
function shouldPruneMobileTargetEntry(segments, isDirectory, target) {
    if (!target || segments.length === 0) {
        return false;
    }

    const scopeOrPkg = segments[0];
    const pkgKey = getTopLevelPackageKey(segments);
    const inner = getPackageInnerSegments(segments);
    const lowerBase = segments[segments.length - 1].toLowerCase();

    // Never ship desktop/host-compiled native `.node` binaries or prebuilt desktop
    // native packages into mobile runtimes (mobile hosts statically/independently
    // link `luker_native` via `process._linkedBinding`).
    if (!isDirectory && lowerBase.endsWith('.node')) {
        return true;
    }

    if (pkgKey.startsWith('@funnycups/luker-native-')) {
        return true;
    }

    if (MOBILE_PRUNED_PACKAGES.has(scopeOrPkg) || MOBILE_PRUNED_PACKAGES.has(pkgKey)) {
        return true;
    }

    // Mobile apps ship prebuilt frontend bundles, so webpack and @rollup/wasm-node
    // code/WASM are never executed; keep only `package.json` (+ compliance files)
    // because `src/frontend-bundles/index.js` reads their versions at module init.
    if (MOBILE_PACKAGE_JSON_ONLY_PACKAGES.has(pkgKey)) {
        if (inner.length === 0) {
            return false;
        }
        if (isDirectory) {
            return true;
        }
        return inner.length !== 1 || (inner[0] !== 'package.json' && !isComplianceFilename(inner[0].toLowerCase()));
    }

    // KaTeX static route (`/lib/katex`) serves only `katex/dist/**`.
    if (pkgKey === 'katex' && inner.length > 0) {
        const first = inner[0];
        if (first !== 'dist' && first !== 'package.json' && !isComplianceFilename(first.toLowerCase())) {
            return true;
        }
    }

    // `@agnai/web-tokenizers` static route serves `lib/**`; `@agnai/sentencepiece-js` serves `dist/index.js`.
    if (pkgKey === '@agnai/web-tokenizers' && inner.length > 0) {
        const first = inner[0];
        if (first !== 'lib' && first !== 'package.json' && !isComplianceFilename(first.toLowerCase())) {
            return true;
        }
    }
    if (pkgKey === '@agnai/sentencepiece-js' && inner.length > 0) {
        const first = inner[0];
        if (first !== 'dist' && first !== 'package.json' && !isComplianceFilename(first.toLowerCase())) {
            return true;
        }
    }

    // Luker never launches the `just-bash` CLI bin or browser bundle, and only
    // ships the CPython Emscripten WASM bundle on JIT-capable mobile targets.
    if (pkgKey === 'just-bash' && inner.length > 0) {
        if (inner[0] === 'dist' && inner[1] === 'bin') {
            return true;
        }
        if (inner[0] === 'vendor' && isJitlessTarget(target)) {
            return true;
        }
        if (inner[0] === 'dist' && inner[1] === 'bundle' && !isDirectory && inner[2] === 'browser.js') {
            return true;
        }
    }

    // `onnx-proto` only imports `protobufjs/minimal`; `protobufjs/cli` and `bin`
    // ship >2,000 codegen CLI files (including its own eslint/uglify-js tree).
    if (pkgKey === 'protobufjs' && inner.length > 0) {
        if (inner[0] === 'cli' || inner[0] === 'bin') {
            return true;
        }
    }

    // Prune browser-only UMD/WebGL bundles inside onnxruntime-web and transformers
    // on JIT mobile targets (`android`); Node uses `ort-web.node.js` and `src/transformers.js`.
    if (pkgKey === 'onnxruntime-web' && !isDirectory && inner.length === 2 && inner[0] === 'dist') {
        if (PRUNED_ONNXRUNTIME_BROWSER_DIST_FILES.has(inner[1])) {
            return true;
        }
    }
    if (pkgKey === 'sillytavern-transformers' && !isDirectory && inner.length === 2 && inner[0] === 'dist') {
        if (PRUNED_TRANSFORMERS_BROWSER_DIST_FILES.has(inner[1])) {
            return true;
        }
    }

    if (isJitlessTarget(target)) {
        if (JITLESS_PRUNED_PACKAGES.has(scopeOrPkg) || JITLESS_PRUNED_PACKAGES.has(pkgKey)) {
            return true;
        }
    }

    return false;
}

/**
 * Prunes duplicate tiktoken / js-tiktoken bundles from mobile runtimes.
 * Both server WASM (`tiktoken/lite`), browser Worker WASM, and `--jitless`
 * (`js-tiktoken/lite`) share `tiktoken/encoders/*.json` + `tiktoken/lite/*` +
 * `js-tiktoken/dist/{lite.*,chunk-*.js}`, cutting ~38 MB of duplicate BPE tables
 * and the unused 5.3 MB full WASM binary.
 *
 * @param {string[]} segments Path segments relative to `node_modules/`
 * @param {boolean} isDirectory
 * @returns {boolean}
 */
function shouldPruneRedundantTiktokenEntry(segments, isDirectory) {
    if (segments[0] === 'tiktoken') {
        if (!isDirectory && segments.length === 2 && PRUNED_TIKTOKEN_ROOT_FILES.has(segments[1])) {
            return true;
        }
        if (!isDirectory && segments.length === 3 && segments[1] === 'encoders') {
            const name = segments[2].toLowerCase();
            return name.endsWith('.js') || name.endsWith('.cjs');
        }
        return false;
    }

    if (segments[0] === 'js-tiktoken' && segments[1] === 'dist') {
        if (segments.length === 3 && segments[2] === 'ranks') {
            return true;
        }
        if (segments.length > 3 && segments[2] === 'ranks') {
            return true;
        }
        if (!isDirectory && segments.length === 3 && PRUNED_JS_TIKTOKEN_DIST_FILES.has(segments[2])) {
            return true;
        }
        return false;
    }

    return false;
}

/**
 * Determine whether an entry inside `node_modules/` (given its path relative to `node_modules/`)
 * should be pruned from mobile runtime bundles.
 *
 * @param {string} relativePath Relative path inside `node_modules` using forward slashes
 * @param {boolean} isDirectory Whether the entry is a directory
 * @param {{ target?: 'android' | 'ios' | 'harmony' | null }} [options]
 * @returns {boolean}
 */
export function shouldPruneNodeModulesEntry(relativePath, isDirectory, options = {}) {
    const normalized = relativePath.replaceAll(path.sep, '/');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0) {
        return false;
    }

    const target = normalizeMobileTarget(options?.target);
    if (shouldPruneMobileTargetEntry(segments, isDirectory, target)) {
        return true;
    }

    if (shouldPruneRedundantTiktokenEntry(segments, isDirectory)) {
        return true;
    }

    for (let i = 0; i < segments.length - 1; i++) {
        if (!isPackageRootSegment(segments, i) && PRUNED_NODE_MODULES_DIR_NAMES.has(segments[i].toLowerCase())) {
            return true;
        }
    }

    const lastIndex = segments.length - 1;
    const baseName = segments[lastIndex];
    const lowerBase = baseName.toLowerCase();

    if (isDirectory) {
        return !isPackageRootSegment(segments, lastIndex) && PRUNED_NODE_MODULES_DIR_NAMES.has(lowerBase);
    }

    if (isComplianceFilename(lowerBase)) {
        return false;
    }

    if (PRUNED_NODE_MODULES_EXACT_NAMES.has(lowerBase)) {
        return true;
    }

    for (const prefix of PRUNED_NODE_MODULES_PREFIXES) {
        if (
            lowerBase === prefix ||
            lowerBase.startsWith(`${prefix}.`) ||
            lowerBase.startsWith(`${prefix}-`) ||
            lowerBase.startsWith(`${prefix}_`)
        ) {
            return true;
        }
    }

    for (const ext of PRUNED_NODE_MODULES_FILE_EXTENSIONS) {
        if (lowerBase.endsWith(ext)) {
            return true;
        }
    }

    return false;
}

/**
 * Return the set of dev-only package prefixes under `node_modules/` from `package-lock.json`.
 *
 * @param {string} repoRoot
 * @returns {Set<string>} Set of relative paths under `node_modules` (e.g. `eslint`, `@types/node`)
 */
export function collectDevOnlyNodeModulePrefixes(repoRoot) {
    const lockPath = path.join(repoRoot, 'package-lock.json');
    if (!fs.existsSync(lockPath)) {
        return new Set();
    }

    const lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const packages = lockData?.packages;
    if (!packages || typeof packages !== 'object') {
        return new Set();
    }

    const devPrefixes = new Set();
    for (const [pkgPath, meta] of Object.entries(packages)) {
        if (!pkgPath.startsWith('node_modules/') || !meta || typeof meta !== 'object') {
            continue;
        }
        if (meta.dev === true) {
            devPrefixes.add(pkgPath.slice('node_modules/'.length));
        }
    }
    return devPrefixes;
}

/**
 * Collect duplicate `ort-wasm*.wasm` paths under `node_modules/onnxruntime-web/dist/`
 * when byte-identical copies already exist under `node_modules/sillytavern-transformers/dist/`
 * (the directory configured as `env.backends.onnx.wasm.wasmPaths` in `src/transformers.js`).
 *
 * @param {string} nodeModulesSrc
 * @returns {Set<string>} Relative paths under `node_modules/` safe to skip
 */
export function collectDuplicateOnnxWasmEntries(nodeModulesSrc) {
    const duplicates = new Set();
    const transformersDist = path.join(nodeModulesSrc, 'sillytavern-transformers', 'dist');
    const onnxDist = path.join(nodeModulesSrc, 'onnxruntime-web', 'dist');
    if (!fs.existsSync(transformersDist) || !fs.existsSync(onnxDist)) {
        return duplicates;
    }

    for (const entry of fs.readdirSync(onnxDist, { withFileTypes: true })) {
        if (!/^ort-wasm.*\.wasm$/i.test(entry.name)) {
            continue;
        }
        const onnxFile = path.join(onnxDist, entry.name);
        const transformersFile = path.join(transformersDist, entry.name);
        if (!fs.existsSync(transformersFile)) {
            continue;
        }
        let onnxStat;
        let transformersStat;
        try {
            onnxStat = fs.statSync(onnxFile);
            transformersStat = fs.statSync(transformersFile);
        } catch (err) {
            if (err?.code === 'ENOENT') continue;
            throw err;
        }
        if (!onnxStat.isFile() || !transformersStat.isFile() || onnxStat.size !== transformersStat.size) {
            continue;
        }
        if (Buffer.compare(fs.readFileSync(onnxFile), fs.readFileSync(transformersFile)) === 0) {
            duplicates.add(`onnxruntime-web/dist/${entry.name}`);
        }
    }
    return duplicates;
}

function isUnderDevOnlyPackage(relToNodeModules, devPrefixes) {
    if (devPrefixes.size === 0) {
        return false;
    }
    const normalized = relToNodeModules.replaceAll(path.sep, '/');
    return devPrefixes.has(normalized);
}

/**
 * Resolve a dependency `dep` from a lockfile package key `current` following
 * Node's ancestor `node_modules` resolution walk.
 *
 * @param {string} current
 * @param {string} dep
 * @param {Map<string, Set<string>>} adj
 * @returns {string | null}
 */
function resolveLockfileDepKey(current, dep, adj) {
    const ownNested = `${current}/node_modules/${dep}`;
    if (adj.has(ownNested)) {
        return ownNested;
    }
    const parts = current.split('/node_modules/');
    for (let i = parts.length - 1; i >= 1; i--) {
        const ancestor = `${parts.slice(0, i).join('/node_modules/')}/node_modules/${dep}`;
        if (adj.has(ancestor)) {
            return ancestor;
        }
    }
    if (adj.has(dep)) {
        return dep;
    }
    return null;
}

/**
 * Compute the transitive set of `node_modules/` package keys that must stay
 * on disk when the server has been bundled with esbuild (externalized runtime
 * packages + static asset packages + `webpack`/`@rollup/wasm-node` version
 * markers).
 *
 * @param {string} repoRoot
 * @param {'android' | 'ios' | 'harmony' | null} target
 * @returns {Set<string>}
 */
export function collectBundledRuntimeExternalPackages(repoRoot, target) {
    const roots = [
        ...getRequiredExternalRuntimePackages(target),
        ...MOBILE_PACKAGE_JSON_ONLY_PACKAGES,
    ];
    const allowed = new Set(roots);

    const lockPath = path.join(repoRoot, 'package-lock.json');
    if (!fs.existsSync(lockPath)) {
        return allowed;
    }

    const lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const packages = lockData?.packages;
    if (!packages || typeof packages !== 'object') {
        return allowed;
    }

    const adj = new Map();
    for (const [pkgPath, meta] of Object.entries(packages)) {
        if (!pkgPath.startsWith('node_modules/') || !meta || typeof meta !== 'object') {
            continue;
        }
        const key = pkgPath.slice('node_modules/'.length);
        const deps = new Set([
            ...Object.keys(meta.dependencies || {}),
            ...Object.keys(meta.optionalDependencies || {}),
        ]);
        adj.set(key, deps);
    }

    // Do not walk dependencies of package.json-only markers (webpack, @rollup/wasm-node).
    const queue = getRequiredExternalRuntimePackages(target).filter((pkg) => adj.has(pkg));
    const visited = new Set();
    while (queue.length > 0) {
        const current = queue.shift();
        if (visited.has(current)) {
            continue;
        }
        visited.add(current);
        allowed.add(current);
        const topKey = getTopLevelPackageKey(current.split('/'));
        if (topKey) {
            allowed.add(topKey);
        }

        for (const dep of adj.get(current) || []) {
            const resolved = resolveLockfileDepKey(current, dep, adj);
            if (resolved && !visited.has(resolved)) {
                queue.push(resolved);
            }
        }
    }

    return allowed;
}

function defaultRunBundleMobileServer({ repoRoot, outputDir, target }) {
    const args = [
        BUNDLE_MOBILE_SERVER_SCRIPT,
        '--repo-root',
        repoRoot,
        '--output-dir',
        outputDir,
    ];
    if (target) {
        args.push('--target', target);
    }
    const stdout = execFileSync(process.execPath, args, {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
    });
    const lines = stdout.trim().split('\n').filter(Boolean);
    const lastLine = lines[lines.length - 1];
    return JSON.parse(lastLine);
}

export function listGitShippableFiles(repoRoot, relativeRoot, execFileSyncImpl = execFileSync) {
    const output = execFileSyncImpl(
        'git',
        ['-C', repoRoot, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', relativeRoot],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );

    return output
        .split('\0')
        .map(entry => entry.trim())
        .filter(Boolean);
}

/**
 * Deterministically hash the staged runtime directory contents.
 *
 * @param {string} rootDir
 * @returns {string}
 */
export function computeRuntimeTreeVersion(rootDir) {
    const hash = crypto.createHash('sha256');
    hash.update('luker-runtime-tree-v2\n');

    function walk(currentDir, relativePrefix) {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true })
            .filter(entry => !(relativePrefix === ''
                && (entry.name === RUNTIME_TREE_VERSION_FILE
                    || entry.name === PACKAGED_RUNTIME_TREE_VERSION_FILE
                    || entry.name === PACKAGED_RUNTIME_BUNDLE_SIZE_FILE)))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        for (const entry of entries) {
            const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
            const fullPath = path.join(currentDir, entry.name);
            const lstat = fs.lstatSync(fullPath);

            if (lstat.isSymbolicLink()) {
                const linkTarget = fs.readlinkSync(fullPath);
                hash.update(`L:${relPath}->${linkTarget}\n`);
            } else if (lstat.isDirectory()) {
                hash.update(`D:${relPath}\n`);
                walk(fullPath, relPath);
            } else if (lstat.isFile()) {
                hash.update(`F:${relPath}:${lstat.size}:`);
                hash.update(fs.readFileSync(fullPath));
                hash.update('\n');
            }
        }
    }

    walk(rootDir, '');
    return `sha256-${hash.digest('hex')}`;
}

export function writeRuntimeTreeVersionFile(rootDir, explicitFilePath = null) {
    const version = computeRuntimeTreeVersion(rootDir);
    const targetPath = path.join(rootDir, RUNTIME_TREE_VERSION_FILE);
    fs.writeFileSync(targetPath, `${version}\n`, 'utf8');
    if (explicitFilePath && path.resolve(explicitFilePath) !== path.resolve(targetPath)) {
        fs.mkdirSync(path.dirname(explicitFilePath), { recursive: true });
        fs.writeFileSync(explicitFilePath, `${version}\n`, 'utf8');
    }
    return version;
}

function encodeOctalField(value, length) {
    const octal = Math.max(0, Math.floor(value)).toString(8);
    const padded = octal.padStart(length - 1, '0');
    return `${padded}\0`;
}

function writeStringField(buffer, offset, length, str) {
    buffer.fill(0, offset, offset + length);
    buffer.write(str, offset, Math.min(length, Buffer.byteLength(str, 'utf8')), 'utf8');
}

function createUstarHeader({ name, mode, size, mtimeSec, typeflag, prefix = '' }) {
    const header = Buffer.alloc(512, 0);
    writeStringField(header, 0, 100, name);
    writeStringField(header, 100, 8, encodeOctalField(mode & 0o7777, 8));
    writeStringField(header, 108, 8, encodeOctalField(0, 8));
    writeStringField(header, 116, 8, encodeOctalField(0, 8));
    writeStringField(header, 124, 12, encodeOctalField(size, 12));
    writeStringField(header, 136, 12, encodeOctalField(mtimeSec, 12));
    // Checksum placeholder: 8 spaces
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    writeStringField(header, 257, 6, 'ustar\0');
    writeStringField(header, 263, 2, '00');
    writeStringField(header, 345, 155, prefix);

    let checksum = 0;
    for (let i = 0; i < 512; i++) {
        checksum += header[i];
    }
    const checksumOctal = Math.max(0, checksum).toString(8).padStart(6, '0');
    header.write(checksumOctal, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;
    return header;
}

function createPaxRecord(key, value) {
    const body = `${key}=${value}\n`;
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    let totalLen = bodyBytes + 3;
    while (true) {
        const lenStr = `${totalLen} `;
        const actual = Buffer.byteLength(lenStr, 'utf8') + bodyBytes;
        if (actual === totalLen) {
            return Buffer.from(`${lenStr}${body}`, 'utf8');
        }
        totalLen = actual;
    }
}

/**
 * Write a deterministic uncompressed POSIX USTAR/PAX `.tar` archive of `sourceDir`.
 *
 * @param {string} sourceDir
 * @param {string} tarFilePath
 * @returns {{ entryCount: number, totalBytes: number }}
 */
export function writeDeterministicTar(sourceDir, tarFilePath) {
    fs.mkdirSync(path.dirname(tarFilePath), { recursive: true });
    const fd = fs.openSync(tarFilePath, 'w');
    let entryCount = 0;
    let totalBytes = 0;

    function writeBlockPadded(buffer) {
        fs.writeSync(fd, buffer);
        totalBytes += buffer.length;
        const remainder = buffer.length % 512;
        if (remainder !== 0) {
            const pad = Buffer.alloc(512 - remainder, 0);
            fs.writeSync(fd, pad);
            totalBytes += pad.length;
        }
    }

    function emitEntry(relPath, fullPath, stat) {
        const isDir = stat.isDirectory();
        const tarPath = isDir ? `${relPath}/` : relPath;
        const pathBytes = Buffer.byteLength(tarPath, 'utf8');
        const mtimeSec = 1700000000;
        const mode = isDir ? 0o755 : (stat.mode & 0o111 ? 0o755 : 0o644);
        const size = isDir ? 0 : stat.size;
        const typeflag = isDir ? '5' : '0';

        if (pathBytes > 100) {
            const paxPayload = createPaxRecord('path', tarPath);
            const paxHeader = createUstarHeader({
                name: `PaxHeader/${path.basename(relPath).slice(0, 80)}`,
                mode: 0o644,
                size: paxPayload.length,
                mtimeSec,
                typeflag: 'x',
            });
            fs.writeSync(fd, paxHeader);
            totalBytes += 512;
            writeBlockPadded(paxPayload);
        }

        const header = createUstarHeader({
            name: pathBytes > 100 ? tarPath.slice(0, 100) : tarPath,
            mode,
            size,
            mtimeSec,
            typeflag,
        });
        fs.writeSync(fd, header);
        totalBytes += 512;

        if (!isDir && size > 0) {
            const content = fs.readFileSync(fullPath);
            writeBlockPadded(content);
        }
        entryCount += 1;
    }

    try {
        function walk(currentDir, relativePrefix) {
            const entries = fs.readdirSync(currentDir, { withFileTypes: true })
                .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

            for (const entry of entries) {
                const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
                const fullPath = path.join(currentDir, entry.name);
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    emitEntry(relPath, fullPath, stat);
                    walk(fullPath, relPath);
                } else if (stat.isFile()) {
                    emitEntry(relPath, fullPath, stat);
                }
            }
        }

        walk(sourceDir, '');
        // End-of-archive marker: two 512-byte zero blocks
        const eofBlocks = Buffer.alloc(1024, 0);
        fs.writeSync(fd, eofBlocks);
        totalBytes += eofBlocks.length;
    } finally {
        fs.closeSync(fd);
    }

    return { entryCount, totalBytes };
}

/**
 * Stage the mobile Node.js runtime into `outputDir` (and optionally create `tarPath`).
 *
 * @param {object} options
 * @param {string} options.repoRoot
 * @param {string} options.outputDir
 * @param {string} [options.bootstrapPath]
 * @param {string} [options.tarPath]
 * @param {string} [options.tarSizeFilePath]
 * @param {string} [options.versionFilePath]
 * @param {'android' | 'ios' | 'harmony' | null} [options.target]
 * @param {boolean} [options.bundleServer]
 * @param {Function} [options.bundleServerImpl]
 * @param {Function} [options.execFileSyncImpl]
 * @param {NodeJS.ProcessEnv} [options.env]
 */
export function stageMobileRuntime({
    repoRoot,
    outputDir,
    bootstrapPath = null,
    tarPath = null,
    tarSizeFilePath = null,
    versionFilePath = null,
    target = null,
    bundleServer = undefined,
    bundleServerImpl = defaultRunBundleMobileServer,
    execFileSyncImpl = execFileSync,
    env = process.env,
}) {
    if (!repoRoot || !outputDir) {
        throw new Error('stageMobileRuntime requires repoRoot and outputDir');
    }

    const normalizedTarget = normalizeMobileTarget(target);
    const shouldBundleServer = bundleServer === undefined
        ? normalizedTarget !== null
        : Boolean(bundleServer);

    fs.rmSync(outputDir, { recursive: true, force: true });
    fs.mkdirSync(outputDir, { recursive: true });

    let fileCount = 0;
    let prunedCount = 0;
    let serverBundleStats = null;

    function copyFileCounted(src, dest) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        fileCount += 1;
    }

    function copyDirRecursive(srcDir, destDir) {
        fs.mkdirSync(destDir, { recursive: true });
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
            const srcPath = path.join(srcDir, entry.name);
            const destPath = path.join(destDir, entry.name);
            const stat = fs.statSync(srcPath);
            if (stat.isDirectory()) {
                copyDirRecursive(srcPath, destPath);
            } else if (stat.isFile()) {
                copyFileCounted(srcPath, destPath);
            }
        }
    }

    const topLevelItems = shouldBundleServer ? BUNDLED_SERVER_TOP_LEVEL_ITEMS : TOP_LEVEL_ITEMS;
    for (const item of topLevelItems) {
        const src = path.join(repoRoot, item);
        if (!fs.existsSync(src)) {
            throw new Error(`Missing required runtime item: ${src}`);
        }
        const dst = path.join(outputDir, item);
        const stat = fs.statSync(src);
        if (stat.isDirectory()) {
            copyDirRecursive(src, dst);
        } else {
            copyFileCounted(src, dst);
        }
    }

    if (shouldBundleServer) {
        serverBundleStats = bundleServerImpl({
            repoRoot,
            outputDir,
            target: normalizedTarget,
        });
        fileCount += serverBundleStats.fileCount;
    }

    for (const relativeRoot of GIT_DERIVED_SHIPPABLE_ROOTS) {
        const rootSrc = path.join(repoRoot, relativeRoot);
        if (!fs.existsSync(rootSrc)) {
            throw new Error(`Missing required runtime directory: ${rootSrc}`);
        }
        const trackedFiles = listGitShippableFiles(repoRoot, relativeRoot, execFileSyncImpl);
        if (trackedFiles.length === 0) {
            throw new Error(`No git-shippable files found under ${relativeRoot}`);
        }
        for (const relFile of trackedFiles) {
            const srcFile = path.join(repoRoot, relFile);
            let stat;
            try {
                stat = fs.statSync(srcFile);
            } catch (err) {
                if (err?.code === 'ENOENT') continue;
                throw err;
            }
            if (!stat.isFile()) {
                continue;
            }
            copyFileCounted(srcFile, path.join(outputDir, relFile));
        }
    }

    const docsRoot = path.join(repoRoot, 'docs');
    if (!fs.existsSync(docsRoot)) {
        throw new Error(`Missing required runtime directory: ${docsRoot}`);
    }
    const docMarkdownFiles = listGitShippableFiles(repoRoot, 'docs', execFileSyncImpl).filter(isShippableDocMarkdown);
    if (docMarkdownFiles.length === 0) {
        throw new Error('No git-shippable markdown docs found under docs');
    }
    const stagedDocFiles = new Set();
    for (const relFile of docMarkdownFiles) {
        const srcFile = path.join(repoRoot, relFile);
        let stat;
        try {
            stat = fs.statSync(srcFile);
        } catch (err) {
            if (err?.code === 'ENOENT') continue;
            throw err;
        }
        if (!stat.isFile()) {
            continue;
        }
        copyFileCounted(srcFile, path.join(outputDir, relFile));
        stagedDocFiles.add(relFile.replaceAll(path.sep, '/'));
    }

    for (const relFile of SHIPPED_CHANGELOG_FILES) {
        const srcFile = path.join(repoRoot, relFile);
        if (!fs.existsSync(srcFile)) {
            throw new Error(`Missing required changelog file: ${srcFile}`);
        }
        if (!stagedDocFiles.has(relFile)) {
            copyFileCounted(srcFile, path.join(outputDir, relFile));
        }
    }

    const defaultConfigPath = path.join(repoRoot, 'default', 'config.yaml');
    if (fs.existsSync(defaultConfigPath)) {
        copyFileCounted(defaultConfigPath, path.join(outputDir, 'config.yaml'));
    }

    const distBundleDir = resolvePrebuiltBundlesDir(repoRoot);
    const prebuiltRoot = path.join(outputDir, '_prebuilt-bundles');
    fs.mkdirSync(prebuiltRoot, { recursive: true });
    for (const entry of fs.readdirSync(distBundleDir, { withFileTypes: true })) {
        const srcPath = path.join(distBundleDir, entry.name);
        if (fs.statSync(srcPath).isFile()) {
            copyFileCounted(srcPath, path.join(prebuiltRoot, entry.name));
        }
    }

    if (bootstrapPath) {
        if (!fs.existsSync(bootstrapPath)) {
            throw new Error(`Missing bootstrap script: ${bootstrapPath}`);
        }
        copyFileCounted(bootstrapPath, path.join(outputDir, 'bootstrap.js'));
    }

    const nodeModulesSrc = path.join(repoRoot, 'node_modules');
    if (!fs.existsSync(nodeModulesSrc)) {
        throw new Error(`Missing node_modules directory: ${nodeModulesSrc}`);
    }
    const devPrefixes = collectDevOnlyNodeModulePrefixes(repoRoot);
    const duplicateOnnxWasmPaths = collectDuplicateOnnxWasmEntries(nodeModulesSrc);
    const allowedExternalPackages = shouldBundleServer
        ? collectBundledRuntimeExternalPackages(repoRoot, normalizedTarget)
        : null;
    const allowedExternalScopes = allowedExternalPackages
        ? new Set(
            [...allowedExternalPackages]
                .filter((pkg) => pkg.startsWith('@') && pkg.includes('/'))
                .map((pkg) => pkg.split('/')[0]),
        )
        : null;
    const nodeModulesDst = path.join(outputDir, 'node_modules');

    function copyPrunedNodeModules(currentSrc, currentDst, relPrefix) {
        for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
            if (relPrefix === '' && entry.name === '.bin') {
                prunedCount += 1;
                continue;
            }
            if (relPrefix === '' && entry.name === '.package-lock.json') {
                prunedCount += 1;
                continue;
            }

            const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (allowedExternalPackages) {
                if (relPrefix === '') {
                    if (entry.name.startsWith('@')) {
                        if (!allowedExternalScopes.has(entry.name)) {
                            prunedCount += 1;
                            continue;
                        }
                    } else if (!allowedExternalPackages.has(entry.name)) {
                        prunedCount += 1;
                        continue;
                    }
                } else if (relPrefix.startsWith('@') && !relPrefix.includes('/')) {
                    if (!allowedExternalPackages.has(relPath)) {
                        prunedCount += 1;
                        continue;
                    }
                }
            }

            if (isUnderDevOnlyPackage(relPath, devPrefixes)) {
                prunedCount += 1;
                continue;
            }

            const fullSrc = path.join(currentSrc, entry.name);
            let stat;
            try {
                // Follow symlinks (`statSync`) so dereferenced files/dirs are staged cleanly
                stat = fs.statSync(fullSrc);
            } catch (err) {
                if (err?.code === 'ENOENT' || err?.code === 'ELOOP') {
                    // Broken or cyclic symlink inside node_modules: skip
                    prunedCount += 1;
                    continue;
                }
                throw err;
            }

            const isDir = stat.isDirectory();
            if (shouldPruneNodeModulesEntry(relPath, isDir, { target: normalizedTarget })) {
                prunedCount += 1;
                continue;
            }

            if (!isDir && duplicateOnnxWasmPaths.has(relPath)) {
                prunedCount += 1;
                continue;
            }

            const fullDst = path.join(currentDst, entry.name);
            if (isDir) {
                copyPrunedNodeModules(fullSrc, fullDst, relPath);
            } else if (stat.isFile()) {
                copyFileCounted(fullSrc, fullDst);
            }
        }
    }

    copyPrunedNodeModules(nodeModulesSrc, nodeModulesDst, '');

    writeBuildMetaFile(outputDir, resolveGitBuildMeta(repoRoot, env, execFileSyncImpl));
    fileCount += 1;

    const treeVersion = writeRuntimeTreeVersionFile(outputDir, versionFilePath);
    let tarBytes = 0;
    if (tarPath) {
        const tarStats = writeDeterministicTar(outputDir, tarPath);
        tarBytes = tarStats.totalBytes;
        if (tarSizeFilePath) {
            fs.mkdirSync(path.dirname(tarSizeFilePath), { recursive: true });
            fs.writeFileSync(tarSizeFilePath, `${tarBytes}\n`, 'utf8');
        }
    }

    return {
        fileCount,
        prunedCount,
        treeVersion,
        tarBytes,
        target: normalizedTarget,
        bundledServer: shouldBundleServer,
        serverBundleStats,
    };
}

function parseCliArgs(argv) {
    const parsed = {
        repoRoot: null,
        outputDir: null,
        bootstrapPath: null,
        tarPath: null,
        tarSizeFilePath: null,
        versionFilePath: null,
        target: null,
        bundleServer: undefined,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--repo-root') {
            parsed.repoRoot = argv[++i];
        } else if (arg === '--output-dir') {
            parsed.outputDir = argv[++i];
        } else if (arg === '--bootstrap') {
            parsed.bootstrapPath = argv[++i];
        } else if (arg === '--tar') {
            parsed.tarPath = argv[++i];
        } else if (arg === '--tar-size-file') {
            parsed.tarSizeFilePath = argv[++i];
        } else if (arg === '--version-file') {
            parsed.versionFilePath = argv[++i];
        } else if (arg === '--target') {
            parsed.target = argv[++i];
        } else if (arg === '--bundle-server') {
            parsed.bundleServer = true;
        } else if (arg === '--no-bundle-server') {
            parsed.bundleServer = false;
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
        console.error(
            'Usage: node scripts/stage-mobile-runtime.mjs --output-dir <dir> [--repo-root <dir>] [--target android|ios|harmony] [--bundle-server|--no-bundle-server] [--bootstrap <file>] [--tar <file>] [--tar-size-file <file>] [--version-file <file>]',
        );
        process.exit(1);
    }
    const stats = stageMobileRuntime({
        repoRoot,
        outputDir: path.resolve(cli.outputDir),
        bootstrapPath: cli.bootstrapPath ? path.resolve(cli.bootstrapPath) : null,
        tarPath: cli.tarPath ? path.resolve(cli.tarPath) : null,
        tarSizeFilePath: cli.tarSizeFilePath ? path.resolve(cli.tarSizeFilePath) : null,
        versionFilePath: cli.versionFilePath ? path.resolve(cli.versionFilePath) : null,
        target: cli.target,
        bundleServer: cli.bundleServer,
    });
    console.log(
        `Staged mobile runtime: target=${stats.target || 'default'} bundledServer=${stats.bundledServer} files=${stats.fileCount} pruned=${stats.prunedCount} version=${stats.treeVersion}` +
            (stats.tarBytes ? ` tarBytes=${stats.tarBytes}` : ''),
    );
}
