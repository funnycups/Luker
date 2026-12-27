import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, jest, test, afterEach } from '@jest/globals';
import { parseAst } from '@rollup/wasm-node/parseAst';

import {
    ASSET_MANIFEST_FILENAME,
    LEGACY_VENDOR_FILES,
    stagePrebuiltBundlesDir,
    validateBundleOutputDir,
} from '../../src/frontend-bundles/prebuilt.js';
import getWebpackServeMiddleware from '../../src/middleware/webpack-serve.js';
import {
    buildFrontendGraph,
    isExternalImportSpecifier,
    scanModuleExports,
    toPosixPath,
} from '../../src/frontend-bundles/scanner.js';
import {
    buildRollupBundles,
    buildVendorWrapperSource,
    resolvePublicModuleId,
    synthesizeFacadeSource,
} from '../../src/frontend-bundles/rollup-builder.js';
import {
    BUILDER_SOURCE_FILES,
    computeBuildCacheVersion,
    runFrontendBuild,
} from '../../src/frontend-bundles/index.js';
import {
    buildCssBundles,
    extractHeadStylesheetGroups,
} from '../../src/frontend-bundles/css-bundler.js';
import getPublicLibConfig, {
    getHashedVendorLibConfig,
    getWebpackCacheVersion,
    pruneWebpackCache,
} from '../../webpack.config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REAL_PUBLIC_DIR = path.join(REPO_ROOT, 'public');

const BUNDLED_EXTENSION_FRAME_RE = /\/_assets\/(?:lazy\.)?ext\.([a-z0-9_-]+)\.[a-z0-9_.-]+\.js(?=$|[:?#)\s])/;

/** @type {string[]} */
const tempDirs = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function writeFiles(rootDir, files) {
    for (const [relPath, content] of Object.entries(files)) {
        const absPath = path.join(rootDir, relPath);
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, content, 'utf8');
    }
}

function collectTransitiveChunks(outputDir, initialChunkUrls) {
    const visited = new Set();
    const resolveChunkFile = (spec) => {
        if (typeof spec !== 'string') return null;
        if (spec.startsWith('/_assets/')) {
            return spec.slice('/_assets/'.length);
        }
        if (spec.startsWith('./')) {
            return spec.slice('./'.length);
        }
        return null;
    };
    const walkAstDynamicImports = (node, onSpec) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) walkAstDynamicImports(item, onSpec);
            return;
        }
        if (node.type === 'ImportExpression' && node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            onSpec(node.source.value);
        }
        for (const [key, val] of Object.entries(node)) {
            if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
            if (val && typeof val === 'object') walkAstDynamicImports(val, onSpec);
        }
    };
    const visit = (chunkUrlOrFile) => {
        const fileName = resolveChunkFile(chunkUrlOrFile) ?? chunkUrlOrFile;
        if (!fileName || visited.has(fileName)) return;
        const absPath = path.join(outputDir, fileName);
        if (!fs.existsSync(absPath)) return;
        visited.add(fileName);
        const ast = parseAst(fs.readFileSync(absPath, 'utf8'));
        for (const stmt of ast.body || []) {
            if ((stmt.type === 'ImportDeclaration' || stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') && stmt.source?.value) {
                const next = resolveChunkFile(stmt.source.value);
                if (next) visit(next);
            }
        }
        walkAstDynamicImports(ast, (spec) => {
            const next = resolveChunkFile(spec);
            if (next) visit(next);
        });
    };
    for (const url of initialChunkUrls) {
        visit(url);
    }
    return visited;
}

function createSyntheticPublicDir(extraFiles = {}) {
    const publicDir = makeTempDir('luker-builder-pub-');
    writeFiles(publicDir, {
        'lib/structured-clone/monkey-patch.js': 'globalThis.__monkeyPatched = true;\n',
        'lib/swiped-events.js': 'globalThis.__swipedLoaded = true;\n',
        'lib/eventemitter.js': 'export class EventEmitter {}\n',
        'lib.js': 'export const LIB_MARKER = "lib";\n',
        'scripts/luker-toast.js': 'globalThis.__toastLoaded = true;\n',
        'scripts/i18n.js': 'export function t(s) { return s; }\n',
        'scripts/request-inspector.js': 'import { count } from "../script.js";\nexport const seenInitialCount = count;\n',
        'scripts/favicon-theme.js': 'export const FAVICON_STANDALONE = true;\n',
        'init.js': [
            'function startSelfProfilerAtEarliestPoint() {',
            '    globalThis.__profilerStarted = true;',
            '}',
            'startSelfProfilerAtEarliestPoint();',
            'function safePerfMark(name) {',
            '    globalThis.__perfMarks = globalThis.__perfMarks || [];',
            '    globalThis.__perfMarks.push(name);',
            '}',
            'function safePerfMeasure() {}',
            'async function initializeApplication() {',
            '    await import("./script.js");',
            '}',
            'initializeApplication();',
            '',
        ].join('\n'),
        'script.js': [
            'import { getLabel, bumpFromB, fromStar } from "./scripts/b.js";',
            'import "./scripts/side-effect.js";',
            'export let count = 1;',
            'export function increment() { count += 1; return count; }',
            'export function readBLabel() { return getLabel(); }',
            'export function triggerBumpFromB() { return bumpFromB(); }',
            'export { fromStar };',
            'export * from "./scripts/star-source.js";',
            'export default function defaultFn() { return `default:${count}`; }',
            'export async function loadLazy() { return import("./scripts/lazy-mod.js"); }',
            '',
        ].join('\n'),
        'scripts/b.js': [
            'import { count, increment } from "../script.js";',
            'export function getLabel() { return `b:${count}`; }',
            'export function bumpFromB() { return increment(); }',
            'export { starValue as fromStar } from "./star-source.js";',
            '',
        ].join('\n'),
        'scripts/star-source.js': [
            'export let starValue = 10;',
            'export function bumpStar() { starValue += 5; return starValue; }',
            'export default "star-default-must-not-leak";',
            '',
        ].join('\n'),
        'scripts/side-effect.js': 'globalThis.__sideEffectRuns = (globalThis.__sideEffectRuns || 0) + 1;\n',
        'scripts/lazy-mod.js': 'export const lazyAnswer = 42;\n',
        'scripts/extensions/alpha/manifest.json': JSON.stringify({ display_name: 'Alpha', js: 'index.js', loading_order: 1 }),
        'scripts/extensions/alpha/index.js': [
            'export const alphaName = "alpha";',
            'export async function loadAlphaLazy() { return import("./lazy-panel.js"); }',
            '',
        ].join('\n'),
        'scripts/extensions/alpha/lazy-panel.js': 'export const alphaPanel = "ready";\n',
        'scripts/extensions/third-party/custom/index.js': 'export const thirdParty = true;\n',
        'css/style.css': 'body { color: black; }\n',
        'css/user.css': 'body { color: red; }\n',
        ...extraFiles,
    });
    return publicDir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('dual-stage frontend bundle builder', () => {
    test('preserves live ESM bindings across circular dependencies, export *, default, side-effect-only, and lazy chunks', async () => {
        const publicDir = createSyntheticPublicDir();
        const outputDir = makeTempDir('luker-builder-out-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const { manifest } = await buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        });

        expect(manifest.schemaVersion).toBe(1);
        expect(manifest.staticTreeHash).toMatch(/^[0-9a-f]{12}$/);
        expect(manifest.bundles.appCore).toMatch(/^\/_assets\/app\.core\.[0-9a-f]+\.js$/);
        expect(manifest.bundles.appInit).toMatch(/^\/_assets\/app\.init\.[0-9a-f]+\.js$/);
        expect(manifest.bundles.faviconTheme).toMatch(/^\/_assets\/favicon-theme\.[0-9a-f]+\.js$/);
        expect(manifest.bundles.extensions.alpha).toMatch(/^\/_assets\/ext\.alpha\.[0-9a-f]+\.js$/);

        // Flat output directory with no subdirectories
        for (const file of manifest.files) {
            expect(file).not.toContain('/');
            expect(fs.existsSync(path.join(outputDir, file))).toBe(true);
        }

        // favicon-theme is completely standalone from app.core
        const faviconFile = path.basename(manifest.bundles.faviconTheme);
        const faviconCode = fs.readFileSync(path.join(outputDir, faviconFile), 'utf8');
        expect(faviconCode).not.toContain(path.basename(manifest.bundles.appCore));

        // app.init dynamically imports app.core and never statically imports it
        const appInitFile = path.basename(manifest.bundles.appInit);
        const appInitCode = fs.readFileSync(path.join(outputDir, appInitFile), 'utf8');
        const appCoreFile = path.basename(manifest.bundles.appCore);
        expect(appInitCode).toContain(`import('/_assets/${appCoreFile}')`);
        expect(appInitCode).not.toMatch(new RegExp(`from\\s+['"]/_assets/${appCoreFile.replace(/\./g, '\\.')}['"]`));
        expect(appInitCode).toContain('startSelfProfilerAtEarliestPoint');

        // Side-effect-only module facade metadata
        expect(manifest.facades['/scripts/side-effect.js']).toBeDefined();
        expect(manifest.facades['/scripts/side-effect.js'].sideEffectOnly).toBe(true);
        expect(manifest.facades['/scripts/side-effect.js'].exports).toEqual([]);
        expect(synthesizeFacadeSource(manifest.facades['/scripts/side-effect.js'])).toBe(
            `import '${manifest.bundles.appCore}';\n`,
        );

        // Dynamic lazy chunks appear in facades with matching extension naming convention
        expect(manifest.facades['/scripts/lazy-mod.js']).toBeDefined();
        expect(manifest.facades['/scripts/lazy-mod.js'].chunk).toMatch(/^\/_assets\/lazy\.[a-z0-9_.-]+\.js$/);
        expect(manifest.facades['/scripts/extensions/alpha/lazy-panel.js']).toBeDefined();
        const alphaLazyChunk = manifest.facades['/scripts/extensions/alpha/lazy-panel.js'].chunk;
        expect(alphaLazyChunk).toMatch(/^\/_assets\/lazy\.ext\.alpha\.[a-z0-9_.-]+\.js$/);
        expect(alphaLazyChunk.match(BUNDLED_EXTENSION_FRAME_RE)?.[1]).toBe('alpha');

        // Execute the synthesized thin facade against the real emitted Rollup chunk
        const scriptFacadeEntry = manifest.facades['/script.js'];
        expect(scriptFacadeEntry).toBeDefined();
        const exportedLocalNames = scriptFacadeEntry.exports.map(([, exportedName]) => exportedName);
        expect(exportedLocalNames).toContain('count');
        expect(exportedLocalNames).toContain('increment');
        expect(exportedLocalNames).toContain('starValue');
        expect(exportedLocalNames).toContain('bumpStar');
        expect(exportedLocalNames).toContain('default');

        const starSourceFacade = manifest.facades['/scripts/star-source.js'];
        expect(starSourceFacade.exports.map(([, name]) => name)).toContain('default');
        // export * from './star-source.js' must not shadow script.js's own default
        expect(scriptFacadeEntry.exports.filter(([, name]) => name === 'default')).toHaveLength(1);

        // app.core is emitted as a single merged chunk (no entry -> duplicate manual chunk hop)
        const appCoreChunks = manifest.files.filter(file => /^app\.core\.[0-9a-f]+\.js$/.test(file));
        expect(appCoreChunks).toHaveLength(1);

        // Rewrite '/_assets/' -> './' only in a temp test runner copy so Node executes the real emitted chunk bytes
        fs.writeFileSync(path.join(outputDir, 'package.json'), JSON.stringify({ type: 'module' }));
        const runnerFacadePath = path.join(outputDir, '__test_script_facade.mjs');
        const facadeSource = synthesizeFacadeSource(scriptFacadeEntry).replaceAll('/_assets/', './');
        fs.writeFileSync(runnerFacadePath, facadeSource, 'utf8');

        const probeCode = [
            `import * as mod from ${JSON.stringify(pathToFileURL(runnerFacadePath).href)};`,
            'const before = { count: mod.count, label: mod.readBLabel(), def: mod.default(), star: mod.starValue, sideEffects: globalThis.__sideEffectRuns };',
            'const incResult = mod.increment();',
            'const after = { count: mod.count, label: mod.readBLabel(), def: mod.default(), incResult };',
            'const fromB = mod.triggerBumpFromB();',
            'const starAfter = mod.bumpStar();',
            'console.log(JSON.stringify({ before, after, fromB, countAfterB: mod.count, starAfter, starBinding: mod.starValue, sideEffectsAfter: globalThis.__sideEffectRuns }));',
        ].join('\n');
        const observed = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probeCode], { encoding: 'utf8' }));
        expect(observed).toEqual({
            before: { count: 1, label: 'b:1', def: 'default:1', star: 10, sideEffects: 1 },
            after: { count: 2, label: 'b:2', def: 'default:2', incResult: 2 },
            fromB: 3,
            countAfterB: 3,
            starAfter: 15,
            starBinding: 15,
            sideEffectsAfter: 1,
        });
    });

    test('fails fast when any bundled built-in module contains new URL(..., import.meta.url)', async () => {
        const publicDir = createSyntheticPublicDir({
            'scripts/bad-asset-url.js': 'export const badUrl = new URL("./foo.css", import.meta.url);\n',
            'script.js': 'export { badUrl } from "./scripts/bad-asset-url.js";\n',
        });
        const outputDir = makeTempDir('luker-builder-guard-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const scan = scanModuleExports(path.join(publicDir, 'scripts/bad-asset-url.js'), { parseAst });
        expect(scan.hasImportMetaUrl).toBe(true);

        await expect(buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        })).rejects.toThrow(/scripts\/bad-asset-url\.js/);
    });

    test('generates vendor compatibility wrappers with absolute /_assets/ specifiers and omits default export for named-only bundles', () => {
        const coreWrapper = buildVendorWrapperSource({
            hashedFilename: 'lib.core.abc123def456.js',
            hasDefault: true,
        });
        expect(coreWrapper).toContain('export * from \'/_assets/lib.core.abc123def456.js\';');
        expect(coreWrapper).toContain('export { default } from \'/_assets/lib.core.abc123def456.js\';');
        expect(coreWrapper).not.toContain('./lib.core.');

        const optionalWrapper = buildVendorWrapperSource({
            hashedFilename: 'lib.optional.111222333444.js',
            hasDefault: true,
        });
        expect(optionalWrapper).toContain('export * from \'/_assets/lib.optional.111222333444.js\';');
        expect(optionalWrapper).toContain('export { default } from \'/_assets/lib.optional.111222333444.js\';');

        const cmWrapper = buildVendorWrapperSource({
            hashedFilename: 'codemirror.999888777666.js',
            hasDefault: false,
        });
        expect(cmWrapper).toContain('export * from \'/_assets/codemirror.999888777666.js\';');
        expect(cmWrapper).not.toContain('export { default }');
    });

    test('staticTreeHash changes for built-in CSS/template edits and ignores third-party and user.css', () => {
        const publicDir = createSyntheticPublicDir({
            'scripts/templates/dialog.html': '<div>hello</div>\n',
        });

        const baseHash = buildFrontendGraph({ publicDir, parseAst }).staticTreeHash;

        // Ignore third-party edits
        writeFiles(publicDir, {
            'scripts/extensions/third-party/custom/index.js': 'export const thirdParty = false;\n',
            'scripts/extensions/third-party/custom/style.css': '.x { display: block; }\n',
        });
        expect(buildFrontendGraph({ publicDir, parseAst }).staticTreeHash).toBe(baseHash);

        // Ignore user.css edits
        writeFiles(publicDir, {
            'css/user.css': 'body { color: green; }\n',
        });
        expect(buildFrontendGraph({ publicDir, parseAst }).staticTreeHash).toBe(baseHash);

        // Reflect built-in CSS edits
        writeFiles(publicDir, {
            'css/style.css': 'body { color: blue; }\n',
        });
        const afterCssHash = buildFrontendGraph({ publicDir, parseAst }).staticTreeHash;
        expect(afterCssHash).not.toBe(baseHash);

        // Reflect built-in template edits
        writeFiles(publicDir, {
            'scripts/templates/dialog.html': '<div>updated</div>\n',
        });
        const afterTemplateHash = buildFrontendGraph({ publicDir, parseAst }).staticTreeHash;
        expect(afterTemplateHash).not.toBe(afterCssHash);
    });

    test('validateBundleOutputDir rejects missing manifest, missing legacy wrapper, or missing chunk file', () => {
        const dir = makeTempDir('luker-validate-');
        expect(validateBundleOutputDir(path.join(dir, 'does-not-exist')).valid).toBe(false);

        // Missing manifest
        for (const legacy of LEGACY_VENDOR_FILES) {
            fs.writeFileSync(path.join(dir, legacy), 'export {};\n');
        }
        const noManifest = validateBundleOutputDir(dir);
        expect(noManifest.valid).toBe(false);
        expect(noManifest.missing).toContain(ASSET_MANIFEST_FILENAME);

        // Missing legacy wrapper
        const manifest = {
            schemaVersion: 1,
            staticTreeHash: '0123456789ab',
            bundles: {
                libCore: '/_assets/lib.core.000000000001.js',
                libOptional: '/_assets/lib.optional.000000000002.js',
                codemirror: '/_assets/codemirror.000000000003.js',
                appInit: '/_assets/app.init.000000000004.js',
                appCore: '/_assets/app.core.000000000005.js',
                faviconTheme: '/_assets/favicon-theme.000000000006.js',
                extensions: {},
            },
            facades: {},
            files: [
                'app.core.000000000005.js',
            ],
        };
        fs.writeFileSync(path.join(dir, 'lib.core.000000000001.js'), 'export {};\n');
        fs.writeFileSync(path.join(dir, 'lib.optional.000000000002.js'), 'export {};\n');
        fs.writeFileSync(path.join(dir, 'codemirror.000000000003.js'), 'export {};\n');
        fs.writeFileSync(path.join(dir, 'app.init.000000000004.js'), 'export {};\n');
        fs.writeFileSync(path.join(dir, 'app.core.000000000005.js'), 'export {};\n');
        fs.writeFileSync(path.join(dir, 'favicon-theme.000000000006.js'), 'export {};\n');
        fs.writeFileSync(path.join(dir, ASSET_MANIFEST_FILENAME), JSON.stringify(manifest));
        fs.unlinkSync(path.join(dir, 'codemirror.bundle.js'));
        const missingLegacy = validateBundleOutputDir(dir);
        expect(missingLegacy.valid).toBe(false);
        expect(missingLegacy.missing).toContain('codemirror.bundle.js');

        // Missing chunk file
        fs.writeFileSync(path.join(dir, 'codemirror.bundle.js'), 'export {};\n');
        fs.unlinkSync(path.join(dir, 'app.core.000000000005.js'));
        const missingChunk = validateBundleOutputDir(dir);
        expect(missingChunk.valid).toBe(false);
        expect(missingChunk.missing).toContain('app.core.000000000005.js');

        // Missing file referenced by bundles map
        fs.writeFileSync(path.join(dir, 'app.core.000000000005.js'), 'export {};\n');
        fs.unlinkSync(path.join(dir, 'favicon-theme.000000000006.js'));
        const missingBundleRef = validateBundleOutputDir(dir);
        expect(missingBundleRef.valid).toBe(false);
        expect(missingBundleRef.missing).toContain('favicon-theme.000000000006.js');

        // Complete valid directory
        fs.writeFileSync(path.join(dir, 'favicon-theme.000000000006.js'), 'export {};\n');
        const valid = validateBundleOutputDir(dir);
        expect(valid.valid).toBe(true);
        expect(valid.manifest.schemaVersion).toBe(1);

        // Non-plain-object or invalid bundles.extensions entries must fail closed
        for (const badExtensions of [[], 'broken', null, { alpha: 'ext.alpha.000000000007.js' }, { alpha: '/_assets/ext.unlisted.000000000007.js' }]) {
            fs.writeFileSync(path.join(dir, 'ext.alpha.000000000007.js'), 'export {};\n');
            fs.writeFileSync(path.join(dir, 'ext.unlisted.000000000007.js'), 'export {};\n');
            fs.writeFileSync(path.join(dir, ASSET_MANIFEST_FILENAME), JSON.stringify({
                ...manifest,
                bundles: {
                    ...manifest.bundles,
                    extensions: badExtensions,
                },
            }));
            expect(validateBundleOutputDir(dir).valid).toBe(false);
        }

        // Valid extensions entry pointing to an /_assets/ file listed in manifest.files succeeds
        fs.writeFileSync(path.join(dir, ASSET_MANIFEST_FILENAME), JSON.stringify({
            ...manifest,
            bundles: {
                ...manifest.bundles,
                extensions: { alpha: '/_assets/ext.alpha.000000000007.js' },
            },
            files: [...manifest.files, 'ext.alpha.000000000007.js'],
        }));
        expect(validateBundleOutputDir(dir).valid).toBe(true);

        // Non-array or invalid bundles.styles entries must fail closed
        fs.writeFileSync(path.join(dir, 'app.styles.000000000008.css'), 'body{}\n');
        for (const badStyles of [
            {},
            'broken',
            null,
            [null],
            [{ name: '', url: '/_assets/app.styles.000000000008.css', sources: ['style.css'] }],
            [{ name: 'app.styles', url: '/_assets/app.styles.000000000008.js', sources: ['style.css'] }],
            [{ name: 'app.styles', url: 'app.styles.000000000008.css', sources: ['style.css'] }],
            [{ name: 'app.styles', url: '/_assets/app.styles.unlisted.css', sources: ['style.css'] }],
            [{ name: 'app.styles', url: '/_assets/app.styles.000000000008.css', sources: [] }],
            [{ name: 'app.styles', url: '/_assets/app.styles.000000000008.css', sources: ['../escape.css'] }],
            [{ name: 'app.styles', url: '/_assets/app.styles.000000000008.css', sources: ['/abs.css'] }],
        ]) {
            fs.writeFileSync(path.join(dir, ASSET_MANIFEST_FILENAME), JSON.stringify({
                ...manifest,
                bundles: {
                    ...manifest.bundles,
                    styles: badStyles,
                },
                files: [...manifest.files, 'app.styles.000000000008.css'],
            }));
            expect(validateBundleOutputDir(dir).valid).toBe(false);
        }

        // Valid bundles.styles entry succeeds when CSS file exists and fails when removed from disk
        fs.writeFileSync(path.join(dir, ASSET_MANIFEST_FILENAME), JSON.stringify({
            ...manifest,
            bundles: {
                ...manifest.bundles,
                styles: [
                    { name: 'app.styles', url: '/_assets/app.styles.000000000008.css', sources: ['style.css'] },
                ],
            },
            files: [...manifest.files, 'app.styles.000000000008.css'],
        }));
        expect(validateBundleOutputDir(dir).valid).toBe(true);

        fs.unlinkSync(path.join(dir, 'app.styles.000000000008.css'));
        const missingCss = validateBundleOutputDir(dir);
        expect(missingCss.valid).toBe(false);
        expect(missingCss.missing).toContain('app.styles.000000000008.css');
    });

    test('smoke-builds real Luker public/ tree into a flat validated bundle output with manifest facades', async () => {
        const tempRoot = makeTempDir('luker-real-build-');
        const outputDir = path.join(tempRoot, 'output');
        const cacheDir = path.join(tempRoot, 'cache');

        const result = await runFrontendBuild({
            publicDir: REAL_PUBLIC_DIR,
            outputDir,
            cacheDir,
            minify: false,
            pruneCache: false,
        });

        expect(result.outputDir).toBe(outputDir);
        const validation = validateBundleOutputDir(outputDir);
        expect(validation.valid).toBe(true);

        const { manifest } = result;
        expect(manifest.schemaVersion).toBe(1);
        expect(manifest.staticTreeHash).toMatch(/^[0-9a-f]{12}$/);

        // All emitted entries on disk are flat files (no subdirectories)
        const diskEntries = fs.readdirSync(outputDir, { withFileTypes: true });
        expect(diskEntries.every(entry => entry.isFile())).toBe(true);

        // Unhashed legacy compatibility wrappers must never appear in immutable manifest.files
        for (const legacyFile of LEGACY_VENDOR_FILES) {
            expect(fs.existsSync(path.join(outputDir, legacyFile))).toBe(true);
            expect(manifest.files).not.toContain(legacyFile);
        }

        // Vendor wrappers use absolute /_assets/ URLs and omit default for codemirror
        const libCoreWrapper = fs.readFileSync(path.join(outputDir, 'lib.core.bundle.js'), 'utf8');
        expect(libCoreWrapper).toContain(`export * from '${manifest.bundles.libCore}';`);
        expect(libCoreWrapper).toContain(`export { default } from '${manifest.bundles.libCore}';`);

        const libOptionalWrapper = fs.readFileSync(path.join(outputDir, 'lib.optional.bundle.js'), 'utf8');
        expect(libOptionalWrapper).toContain(`export * from '${manifest.bundles.libOptional}';`);
        expect(libOptionalWrapper).toContain(`export { default } from '${manifest.bundles.libOptional}';`);

        const codemirrorWrapper = fs.readFileSync(path.join(outputDir, 'codemirror.bundle.js'), 'utf8');
        expect(codemirrorWrapper).toContain(`export * from '${manifest.bundles.codemirror}';`);
        expect(codemirrorWrapper).not.toContain('export { default }');

        // favicon-theme and login page module graph (/scripts/login.js, /scripts/a11y.js) are strictly isolated from app.core
        const faviconFile = path.basename(manifest.bundles.faviconTheme);
        const appCoreFile = path.basename(manifest.bundles.appCore);
        const appInitFile = path.basename(manifest.bundles.appInit);
        expect(fs.readFileSync(path.join(outputDir, faviconFile), 'utf8')).not.toContain(appCoreFile);

        const loginHtml = fs.readFileSync(path.join(REAL_PUBLIC_DIR, 'login.html'), 'utf8');
        const loginModulePaths = [...loginHtml.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>|<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*\btype=["']module["'][^>]*>/gi)]
            .map(m => `/${(m[1] || m[2]).replace(/^(?:\.\/|\/)+/, '')}`);
        expect(loginModulePaths).toEqual(expect.arrayContaining(['/scripts/favicon-theme.js', '/scripts/login.js']));

        for (const loginEntryPath of [...loginModulePaths, '/scripts/a11y.js']) {
            expect(manifest.facades[loginEntryPath]).toBeDefined();
            const closure = collectTransitiveChunks(outputDir, [manifest.facades[loginEntryPath].chunk]);
            expect([...closure]).not.toContain(appCoreFile);
            expect([...closure]).not.toContain(appInitFile);
            for (const chunkFile of closure) {
                expect(chunkFile).not.toMatch(/^(?:lazy\.)?ext\./);
            }
        }

        // app.init dynamically imports app.core
        const appInitCode = fs.readFileSync(path.join(outputDir, appInitFile), 'utf8');
        expect(appInitCode).toContain(`import('${manifest.bundles.appCore}')`);
        expect(appInitCode).not.toMatch(new RegExp(`from\\s+['"]${manifest.bundles.appCore.replace(/\./g, '\\.')}['"]`));

        // Single chunk per entry (no duplicate entry -> manualChunk hop)
        expect(manifest.files.filter(f => /^app\.core\.[0-9a-f]+\.js$/.test(f))).toHaveLength(1);
        expect(manifest.files.filter(f => /^ext\.shared\.[0-9a-f]+\.js$/.test(f))).toHaveLength(1);

        // Vendor imports use absolute /_assets/ URLs (never relative ../../../../_assets/)
        const appCoreCode = fs.readFileSync(path.join(outputDir, appCoreFile), 'utf8');
        expect(appCoreCode).toContain(manifest.bundles.libCore);
        expect(appCoreCode).not.toMatch(/\.\.\/.*_assets\//);
        expect(appCoreCode).toContain(manifest.bundles.libOptional);
        expect(appCoreCode).not.toContain('./scripts/st-context.js');

        // All 19 built-in extensions present as single chunks matching EventEmitter stack regex
        const extNames = Object.keys(manifest.bundles.extensions).sort();
        expect(extNames).toHaveLength(19);
        for (const extName of extNames) {
            const extUrl = manifest.bundles.extensions[extName];
            expect(extUrl.match(BUNDLED_EXTENSION_FRAME_RE)?.[1]).toBe(extName);
            expect(manifest.files.filter(f => new RegExp(`^ext\\.${extName}\\.[0-9a-f]+\\.js$`).test(f))).toHaveLength(1);
        }

        // Core, regex/engine.js, and extension lazy facades present with expected naming/exports
        const scriptFacade = manifest.facades['/script.js'];
        expect(scriptFacade).toBeDefined();
        expect(scriptFacade.chunk).toBe(manifest.bundles.appCore);
        const scriptExports = scriptFacade.exports.map(([, name]) => name);
        expect(scriptExports).toEqual(expect.arrayContaining(['chat', 'this_chid', 'characters', 'saveSettingsDebounced']));

        const regexEngineFacade = manifest.facades['/scripts/extensions/regex/engine.js'];
        expect(regexEngineFacade).toBeDefined();
        const regexExports = regexEngineFacade.exports.map(([, name]) => name);
        expect(regexExports).toEqual(expect.arrayContaining(['getRegexedString', 'runRegexScript', 'getRegexScripts']));

        const mgLensFacade = manifest.facades['/scripts/extensions/memory-graph/lens/index.js'];
        expect(mgLensFacade).toBeDefined();
        expect(mgLensFacade.chunk).toMatch(/^\/_assets\/lazy\.ext\.memory-graph\.index\.[0-9a-f]{12}\.js$/);
        expect(mgLensFacade.chunk.match(BUNDLED_EXTENSION_FRAME_RE)?.[1]).toBe('memory-graph');

        // Every bundled module across core, extensions, login, favicon, and transitive lazy subtrees must have a validated facade
        const realGraph = buildFrontendGraph({ publicDir: REAL_PUBLIC_DIR, parseAst });
        const allBundledAbsPaths = new Set([
            ...realGraph.coreModules,
            ...realGraph.sharedExtensionModules,
            ...realGraph.lazyModules.keys(),
            ...realGraph.faviconModules,
            ...realGraph.loginSharedModules,
            ...realGraph.loginExclusiveModules,
        ]);
        for (const extSet of Object.values(realGraph.extensionModulesByName)) {
            for (const modPath of extSet) {
                allBundledAbsPaths.add(modPath);
            }
        }
        const missingFacades = [];
        for (const absPath of allBundledAbsPaths) {
            const pubUrl = `/${path.relative(REAL_PUBLIC_DIR, absPath).split(path.sep).join('/')}`;
            if (!Object.hasOwn(manifest.facades, pubUrl)) {
                missingFacades.push(pubUrl);
            }
        }
        expect(missingFacades).toEqual([]);

        for (const requiredLazySubmodule of [
            '/scripts/lan-sync.js',
            '/scripts/sync-s3.js',
            '/scripts/data-window-sync.js',
            '/scripts/account-admin.js',
            '/scripts/admin-config-center.js',
            '/scripts/skills/skill-chips.js',
        ]) {
            expect(manifest.facades[requiredLazySubmodule]).toBeDefined();
        }

        // Every emitted JS chunk must have zero static bare ImportDeclaration/re-export specifiers
        const invalidStaticSpecifiers = [];
        for (const file of manifest.files) {
            if (!file.endsWith('.js')) continue;
            const ast = parseAst(fs.readFileSync(path.join(outputDir, file), 'utf8'));
            for (const stmt of ast.body) {
                if ((stmt.type === 'ImportDeclaration' || stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') && stmt.source) {
                    const spec = stmt.source.value;
                    if (!spec.startsWith('/_assets/') && !spec.startsWith('./')) {
                        invalidStaticSpecifiers.push(`${file}: ${stmt.type} -> ${spec}`);
                    }
                }
            }
        }
        expect(invalidStaticSpecifiers).toEqual([]);

        // Built-in static CSS bundles: two contiguous segments around css/user.css, keeping #theme-overrides-style outside
        expect(Array.isArray(manifest.bundles.styles)).toBe(true);
        expect(manifest.bundles.styles).toHaveLength(2);
        const [primaryStyleBundle, postStyleBundle] = manifest.bundles.styles;
        expect(primaryStyleBundle.name).toBe('app.styles');
        expect(primaryStyleBundle.url).toMatch(/^\/_assets\/app\.styles\.[0-9a-f]{12}\.css$/);
        expect(primaryStyleBundle.sources).toContain('style.css');
        expect(primaryStyleBundle.sources).toContain('webfonts/NotoSans/stylesheet.css');
        expect(primaryStyleBundle.sources).toContain('lib/katex/katex.min.css');
        expect(primaryStyleBundle.sources).not.toContain('css/user.css');
        expect(primaryStyleBundle.sources).not.toContain('css/theme-overrides.css');

        expect(postStyleBundle.name).toBe('app.styles-post');
        expect(postStyleBundle.url).toMatch(/^\/_assets\/app\.styles-post\.[0-9a-f]{12}\.css$/);
        expect(postStyleBundle.sources).toContain('css/request-inspector.css');
        expect(postStyleBundle.sources).toContain('css/image-lightbox.css');
        expect(postStyleBundle.sources).not.toContain('css/user.css');
        expect(postStyleBundle.sources).not.toContain('css/theme-overrides.css');

        const primaryCssFile = path.basename(primaryStyleBundle.url);
        const postCssFile = path.basename(postStyleBundle.url);
        expect(manifest.files).toContain(primaryCssFile);
        expect(manifest.files).toContain(postCssFile);

        const primaryCssCode = fs.readFileSync(path.join(outputDir, primaryCssFile), 'utf8');
        expect(primaryCssCode.match(/@charset\s+[^;]+;/gi)).toHaveLength(1);
        expect(primaryCssCode.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/@import\b/i);
        expect(primaryCssCode).toContain(`/_v/${manifest.staticTreeHash}/webfonts/NotoSans/NotoSans-Regular.woff2`);
        expect(primaryCssCode).toContain(`/_v/${manifest.staticTreeHash}/webfonts/fa-solid-900.woff2`);
        // KaTeX fonts are served by mountKatexAssets under /lib/katex/, never under /_v/<hash>/lib/katex/
        expect(primaryCssCode).toContain('/lib/katex/fonts/KaTeX_Main-Regular.woff2');
        expect(primaryCssCode).not.toContain(`/_v/${manifest.staticTreeHash}/lib/katex/`);

        // Cache version is deterministic and warm repeat skips compilation
        const v1 = computeBuildCacheVersion({ publicDir: REAL_PUBLIC_DIR });
        const v2 = computeBuildCacheVersion({ publicDir: REAL_PUBLIC_DIR });
        expect(v1).toBe(v2);
        expect(v1).toMatch(/^[0-9a-f]{16}$/);

        const warmResult = await runFrontendBuild({
            publicDir: REAL_PUBLIC_DIR,
            outputDir,
            cacheDir,
            minify: false,
            pruneCache: false,
        });
        expect(warmResult.skipped).toBe(true);
        expect(warmResult.cacheVersion).toBe(result.cacheVersion);

        // Stage prebuilt bundles and truncate fractional mtimes (simulating OCI tar layer extraction)
        const prebuiltDir = path.join(tempRoot, 'dist', '_prebuilt-bundles');
        stagePrebuiltBundlesDir(outputDir, prebuiltDir);
        expect(validateBundleOutputDir(prebuiltDir)).toMatchObject({ valid: true });
        for (const entry of fs.readdirSync(prebuiltDir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            const fullPath = path.join(prebuiltDir, entry.name);
            const wholeSec = Math.floor(fs.statSync(fullPath).mtimeMs / 1000);
            fs.utimesSync(fullPath, wholeSec, wholeSec);
        }

        // Docker runtime boot via prebuiltBundleDir skips buildFrontend completely
        const buildSpy = jest.fn();
        const middleware = getWebpackServeMiddleware({
            publicDir: REAL_PUBLIC_DIR,
            prebuiltBundleDir: prebuiltDir,
            isBundlingEnabled: () => true,
            buildFrontend: buildSpy,
            isDockerRuntime: () => true,
        });
        await middleware.runWebpackCompiler({ pruneCache: true });
        expect(buildSpy).not.toHaveBeenCalled();
        expect(validateBundleOutputDir(prebuiltDir).valid).toBe(true);
        middleware.dispose();
    }, 120000);

    test('propagates secondary extension owners across shared transitive lazy modules and names chunks neutrally', async () => {
        const publicDir = createSyntheticPublicDir({
            'scripts/extensions/alpha/index.js': [
                'export async function loadShared() { return import("../../shared-lazy.js"); }',
                '',
            ].join('\n'),
            'scripts/extensions/beta/manifest.json': JSON.stringify({ display_name: 'Beta', js: 'index.js', loading_order: 2 }),
            'scripts/extensions/beta/index.js': [
                'export async function loadShared() { return import("../../shared-lazy.js"); }',
                'export async function loadMixed() { return import("../../mixed-dep.js"); }',
                '',
            ].join('\n'),
            'scripts/shared-lazy.js': [
                'import { mixedValue } from "./mixed-dep.js";',
                'export const sharedFromLazy = () => mixedValue;',
                'export async function loadNested() { return import("./nested-lazy.js"); }',
                '',
            ].join('\n'),
            'scripts/mixed-dep.js': 'export const mixedValue = "mixed";\n',
            'scripts/nested-lazy.js': 'export const nestedValue = "nested";\n',
        });
        const outputDir = makeTempDir('luker-builder-shared-lazy-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const sharedPath = path.join(publicDir, 'scripts/shared-lazy.js');
        const nestedPath = path.join(publicDir, 'scripts/nested-lazy.js');
        const mixedPath = path.join(publicDir, 'scripts/mixed-dep.js');

        expect([...graph.lazyModules.get(sharedPath)].sort()).toEqual(['alpha', 'beta']);
        expect([...graph.lazyModules.get(nestedPath)].sort()).toEqual(['alpha', 'beta']);
        expect([...graph.lazyModules.get(mixedPath)].sort()).toEqual(['alpha', 'beta']);

        const { manifest } = await buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        });

        expect(manifest.facades['/scripts/shared-lazy.js'].chunk).toMatch(/^\/_assets\/lazy\.shared-lazy\.[0-9a-f]{12}\.js$/);
        expect(manifest.facades['/scripts/nested-lazy.js'].chunk).toMatch(/^\/_assets\/lazy\.nested-lazy\.[0-9a-f]{12}\.js$/);
        expect(manifest.facades['/scripts/mixed-dep.js'].chunk).toMatch(/^\/_assets\/lazy\.mixed-dep\.[0-9a-f]{12}\.js$/);
    });

    test('fails fast when an emitted chunk contains a static bare unresolved import specifier', async () => {
        const publicDir = createSyntheticPublicDir({
            'scripts/bare-import.js': 'import fs from "fs";\nexport const read = fs?.readFileSync;\n',
            'script.js': 'export let count = 1;\nexport { read } from "./scripts/bare-import.js";\n',
        });
        const outputDir = makeTempDir('luker-builder-bare-guard-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        await expect(buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        })).rejects.toThrow(/bare.*import|"fs"|fs/i);
    });

    test('exposes canonical extension entry exports directly on ext.<name> chunks for manifest hooks', async () => {
        const publicDir = createSyntheticPublicDir({
            'scripts/extensions/hooked/manifest.json': JSON.stringify({
                display_name: 'Hooked',
                js: 'index.js',
                loading_order: 1,
                hooks: { activate: 'activate' },
            }),
            'scripts/extensions/hooked/index.js': [
                'import { helperActivate } from "./helper.js";',
                'export function activate() { return "entry:" + helperActivate(); }',
                'export default "hooked-default";',
                '',
            ].join('\n'),
            'scripts/extensions/hooked/helper.js': [
                'export function activate() { return "sibling"; }',
                'export function helperActivate() { return "ok"; }',
                '',
            ].join('\n'),
            'scripts/extensions/core-owned/manifest.json': JSON.stringify({
                display_name: 'CoreOwned',
                js: 'index.js',
                loading_order: 2,
                hooks: { activate: 'init' },
            }),
            'scripts/extensions/core-owned/index.js': 'export function init() { return "core-owned-init"; }\n',
            'script.js': [
                'import { init as coreOwnedInit } from "./scripts/extensions/core-owned/index.js";',
                'export let count = 1;',
                'export { coreOwnedInit };',
                '',
            ].join('\n'),
        });
        const outputDir = makeTempDir('luker-builder-ext-hooks-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const { manifest } = await buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        });

        const hookedFile = path.basename(manifest.bundles.extensions.hooked);
        const coreOwnedFile = path.basename(manifest.bundles.extensions['core-owned']);
        // Core-owned extension entry must keep app.core as its canonical facade owner.
        expect(manifest.facades['/scripts/extensions/core-owned/index.js'].chunk).toBe(manifest.bundles.appCore);

        fs.writeFileSync(path.join(outputDir, 'package.json'), JSON.stringify({ type: 'module' }));
        const probeCode = [
            `const hooked = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, hookedFile)).href)});`,
            `const coreOwned = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, coreOwnedFile)).href)});`,
            'console.log(JSON.stringify({',
            '  hookedActivateType: typeof hooked.activate,',
            '  hookedActivateResult: typeof hooked.activate === "function" ? hooked.activate() : null,',
            '  hookedDefault: hooked.default ?? null,',
            '  coreOwnedInitType: typeof coreOwned.init,',
            '  coreOwnedInitResult: typeof coreOwned.init === "function" ? coreOwned.init() : null,',
            '}));',
        ].join('\n');
        const observed = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probeCode], { encoding: 'utf8' }));
        expect(observed).toEqual({
            hookedActivateType: 'function',
            hookedActivateResult: 'entry:ok',
            hookedDefault: 'hooked-default',
            coreOwnedInitType: 'function',
            coreOwnedInitResult: 'core-owned-init',
        });
    });

    test('computeBuildCacheVersion and getWebpackCacheVersion hash file contents and stay invariant under OCI mtime truncation', () => {
        expect(BUILDER_SOURCE_FILES).toContain(path.join(REPO_ROOT, 'package-lock.json'));
        expect(BUILDER_SOURCE_FILES).toContain(path.join(REPO_ROOT, 'src', 'frontend-bundles', 'css-bundler.js'));

        const fakeRoot = makeTempDir('luker-cache-key-root-');
        const publicDir = path.join(fakeRoot, 'public');
        const lockFile = path.join(fakeRoot, 'package-lock.json');
        const pkgFile = path.join(fakeRoot, 'package.json');
        writeFiles(fakeRoot, {
            'package.json': '{"name":"@funnycups/luker","version":"2.11.0"}\n',
            'package-lock.json': '{"name":"@funnycups/luker","lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.0"}}}\n',
            'public/script.js': 'export const answer = 42;\n',
            'public/style.css': 'body { color: #111; }\n',
            'public/lib-bundle-core.js': 'export const core = 1;\n',
            'public/lib-bundle-optional.js': 'export const optional = 1;\n',
            'public/lib-bundle-codemirror.js': 'export const cm = 1;\n',
            'public/css/user.css': 'body { color: #f00; }\n',
            'public/scripts/extensions/third-party/demo/index.js': 'export const tp = 1;\n',
        });

        const builderSourceFiles = [pkgFile, lockFile];

        // Stamp sub-millisecond / fractional timestamps first, then truncate to whole seconds like OCI tar layers.
        const subSecond = 1766500123.789;
        const truncatedWholeSecond = 1766500123.0;
        const allTrackedFiles = [
            pkgFile,
            lockFile,
            path.join(publicDir, 'script.js'),
            path.join(publicDir, 'style.css'),
            path.join(publicDir, 'lib-bundle-core.js'),
            path.join(publicDir, 'lib-bundle-optional.js'),
            path.join(publicDir, 'lib-bundle-codemirror.js'),
        ];
        for (const file of allTrackedFiles) {
            fs.utimesSync(file, subSecond, subSecond);
        }

        const baselineMinified = computeBuildCacheVersion({
            publicDir,
            minify: true,
            builderSourceFiles,
            baseDir: fakeRoot,
        });
        const baselineUnminified = computeBuildCacheVersion({
            publicDir,
            minify: false,
            builderSourceFiles,
            baseDir: fakeRoot,
        });
        const baselineVendorKey = getWebpackCacheVersion({ publicDir });
        expect(baselineMinified).not.toBe(baselineUnminified);

        // Truncate all timestamps to integer seconds (and also shift by +3600s to simulate fresh checkout).
        for (const file of allTrackedFiles) {
            fs.utimesSync(file, truncatedWholeSecond, truncatedWholeSecond);
        }
        expect(computeBuildCacheVersion({
            publicDir,
            minify: true,
            builderSourceFiles,
            baseDir: fakeRoot,
        })).toBe(baselineMinified);
        expect(getWebpackCacheVersion({ publicDir })).toBe(baselineVendorKey);

        for (const file of allTrackedFiles) {
            fs.utimesSync(file, truncatedWholeSecond + 3600, truncatedWholeSecond + 3600);
        }
        expect(computeBuildCacheVersion({
            publicDir,
            minify: true,
            builderSourceFiles,
            baseDir: fakeRoot,
        })).toBe(baselineMinified);

        // Ignored user/third-party mutations must not alter cacheVersion.
        writeFiles(publicDir, {
            'css/user.css': 'body { color: #0f0; }\n',
            'scripts/extensions/third-party/demo/index.js': 'export const tp = 2;\n',
        });
        expect(computeBuildCacheVersion({
            publicDir,
            minify: true,
            builderSourceFiles,
            baseDir: fakeRoot,
        })).toBe(baselineMinified);

        // Same-length byte edit in package-lock.json with preserved whole-second mtime MUST change cacheVersion.
        fs.writeFileSync(
            lockFile,
            '{"name":"@funnycups/luker","lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.1"}}}\n',
            'utf8',
        );
        fs.utimesSync(lockFile, truncatedWholeSecond, truncatedWholeSecond);
        const afterLockEdit = computeBuildCacheVersion({
            publicDir,
            minify: true,
            builderSourceFiles,
            baseDir: fakeRoot,
        });
        expect(afterLockEdit).not.toBe(baselineMinified);

        // Same-length byte edit in public/script.js MUST change cacheVersion.
        fs.writeFileSync(path.join(publicDir, 'script.js'), 'export const answer = 43;\n', 'utf8');
        fs.utimesSync(path.join(publicDir, 'script.js'), truncatedWholeSecond, truncatedWholeSecond);
        const afterPublicEdit = computeBuildCacheVersion({
            publicDir,
            minify: true,
            builderSourceFiles,
            baseDir: fakeRoot,
        });
        expect(afterPublicEdit).not.toBe(afterLockEdit);

        // Vendor entry content edit MUST change getWebpackCacheVersion.
        fs.writeFileSync(path.join(publicDir, 'lib-bundle-core.js'), 'export const core = 2;\n', 'utf8');
        fs.utimesSync(path.join(publicDir, 'lib-bundle-core.js'), truncatedWholeSecond, truncatedWholeSecond);
        expect(getWebpackCacheVersion({ publicDir })).not.toBe(baselineVendorKey);
    });

    test('pruneWebpackCache preserves active prebuilt bundle directories and stagePrebuiltBundlesDir stages valid hard-linked outputs', () => {
        const root = makeTempDir('luker-prune-guard-');
        const webpackRoot = path.join(root, 'dist', '_webpack');
        const activePrebuiltParent = path.join(webpackRoot, '1111aaaa2222bbbb');
        const activePrebuiltOutput = path.join(activePrebuiltParent, 'output');
        const staleDir = path.join(webpackRoot, '0000stale0000000');
        const currentDir = path.join(webpackRoot, '9999current99999');

        for (const dir of [activePrebuiltOutput, path.join(staleDir, 'output'), path.join(currentDir, 'output')]) {
            fs.mkdirSync(dir, { recursive: true });
        }

        const manifest = {
            schemaVersion: 1,
            staticTreeHash: '0123456789ab',
            cacheVersion: '1111aaaa2222bbbb',
            bundles: {
                libCore: '/_assets/lib.core.000000000001.js',
                libOptional: '/_assets/lib.optional.000000000002.js',
                codemirror: '/_assets/codemirror.000000000003.js',
                appInit: '/_assets/app.init.000000000004.js',
                appCore: '/_assets/app.core.000000000005.js',
                faviconTheme: '/_assets/favicon-theme.000000000006.js',
                extensions: {},
            },
            facades: {},
            files: [
                'app.core.000000000005.js',
                'app.init.000000000004.js',
                'codemirror.000000000003.js',
                'favicon-theme.000000000006.js',
                'lib.core.000000000001.js',
                'lib.optional.000000000002.js',
            ],
        };
        for (const file of [...manifest.files, ...LEGACY_VENDOR_FILES]) {
            fs.writeFileSync(path.join(activePrebuiltOutput, file), `export const f = ${JSON.stringify(file)};\n`, 'utf8');
        }
        fs.writeFileSync(path.join(activePrebuiltOutput, ASSET_MANIFEST_FILENAME), JSON.stringify(manifest), 'utf8');

        // Even if currentCacheVersion differs, pruneWebpackCache must NOT delete the directory enclosing protectedDir.
        pruneWebpackCache(webpackRoot, '9999current99999', { protectedDir: activePrebuiltOutput });
        expect(fs.existsSync(staleDir)).toBe(false);
        expect(fs.existsSync(currentDir)).toBe(true);
        expect(validateBundleOutputDir(activePrebuiltOutput).valid).toBe(true);

        // stagePrebuiltBundlesDir stages a validated flat bundle directory outside _webpack.
        const stagedPrebuilt = path.join(root, 'dist', '_prebuilt-bundles');
        const staged = stagePrebuiltBundlesDir(activePrebuiltOutput, stagedPrebuilt);
        expect(staged.dir).toBe(stagedPrebuilt);
        expect(validateBundleOutputDir(stagedPrebuilt).valid).toBe(true);
        expect(
            fs.statSync(path.join(stagedPrebuilt, 'app.core.000000000005.js')).ino,
        ).toBe(
            fs.statSync(path.join(activePrebuiltOutput, 'app.core.000000000005.js')).ino,
        );
    });

    test('auto-split shared chunk named ext.helper.js does not emit an ext.<name> filename matching extension frame regex', async () => {
        const publicDir = createSyntheticPublicDir({
            'script.js': [
                'export let count = 1;',
                'export async function loadFirst() { return import("./scripts/lazy-one.js"); }',
                'export async function loadSecond() { return import("./scripts/lazy-two.js"); }',
                '',
            ].join('\n'),
            'scripts/lazy-one.js': [
                'import { helperValue } from "./ext.helper.js";',
                'export function readOne() { return "one:" + helperValue; }',
                '',
            ].join('\n'),
            'scripts/lazy-two.js': [
                'import { helperValue } from "./ext.helper.js";',
                'export function readTwo() { return "two:" + helperValue; }',
                '',
            ].join('\n'),
            'scripts/ext.helper.js': 'export const helperValue = "shared-helper";\n',
        });
        const outputDir = makeTempDir('luker-builder-ext-collision-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const { manifest } = await buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        });

        const helperChunks = manifest.files.filter(file => file.includes('helper'));
        expect(helperChunks.length).toBeGreaterThanOrEqual(1);
        for (const chunkFile of helperChunks) {
            expect(chunkFile).not.toMatch(/^ext\./);
            expect(`/_assets/${chunkFile}`).not.toMatch(BUNDLED_EXTENSION_FRAME_RE);
        }
    });

    test('keeps default getPublicLibConfig backward-compatible and exposes getHashedVendorLibConfig', () => {
        const tempRoot = makeTempDir('luker-wp-cfg-');
        const outputDir = path.join(tempRoot, 'output');
        const cacheDir = path.join(tempRoot, 'cache');

        const legacyConfig = getPublicLibConfig({ outputDir, cacheDir });
        expect(Object.keys(legacyConfig.entry)).toEqual([
            'lib.core.bundle',
            'lib.optional.bundle',
            'codemirror.bundle',
        ]);
        expect(legacyConfig.output?.filename).toBe('[name].js');

        const hashedConfig = getHashedVendorLibConfig({ outputDir, cacheDir });
        expect(Object.keys(hashedConfig.entry)).toEqual([
            'lib.core',
            'lib.optional',
            'codemirror',
        ]);
        expect(hashedConfig.output?.filename).toBe('[name].[contenthash:12].js');
        expect(hashedConfig.output?.chunkFilename).toBe('[name].[contenthash:12].js');
    });

    test('isolates login page module graph from app.core while preserving shared a11y singleton and rejecting core imports', async () => {
        const publicDir = createSyntheticPublicDir({
            'login.html': [
                '<!DOCTYPE html><html><head>',
                '<script type="module" src="scripts/favicon-theme.js"></script>',
                '</head><body>',
                '<script src="scripts/login.js" type="module"></script>',
                '</body></html>',
                '',
            ].join('\n'),
            'scripts/a11y.js': [
                'export let a11yInitCount = 0;',
                'export function initAccessibility() { a11yInitCount += 1; return a11yInitCount; }',
                '',
            ].join('\n'),
            'scripts/login.js': [
                'import { initAccessibility } from "./a11y.js";',
                'globalThis.__loginBootRuns = (globalThis.__loginBootRuns || 0) + 1;',
                'initAccessibility();',
                '',
            ].join('\n'),
            'script.js': [
                'import { initAccessibility, a11yInitCount } from "./scripts/a11y.js";',
                'globalThis.__appCoreBootRuns = (globalThis.__appCoreBootRuns || 0) + 1;',
                'export let count = 1;',
                'export function runMainA11y() { return initAccessibility(); }',
                'export function readMainA11yCount() { return a11yInitCount; }',
                '',
            ].join('\n'),
        });
        const outputDir = makeTempDir('luker-builder-login-isolation-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const { manifest } = await buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        });

        const appCoreFile = path.basename(manifest.bundles.appCore);
        expect(manifest.facades['/scripts/login.js']).toBeDefined();
        expect(manifest.facades['/scripts/a11y.js']).toBeDefined();

        const loginClosure = collectTransitiveChunks(outputDir, [
            manifest.facades['/scripts/login.js'].chunk,
            manifest.facades['/scripts/a11y.js'].chunk,
            manifest.facades['/scripts/favicon-theme.js'].chunk,
        ]);
        expect([...loginClosure]).not.toContain(appCoreFile);

        fs.writeFileSync(path.join(outputDir, 'package.json'), JSON.stringify({ type: 'module' }));
        for (const [key, name] of [
            ['/scripts/login.js', '__facade_login.mjs'],
            ['/scripts/a11y.js', '__facade_a11y.mjs'],
            ['/script.js', '__facade_script.mjs'],
        ]) {
            const src = synthesizeFacadeSource(manifest.facades[key]).replaceAll('/_assets/', './');
            fs.writeFileSync(path.join(outputDir, name), src, 'utf8');
        }

        // 1. Login page execution must never load or evaluate app.core
        const loginProbe = [
            `await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_login.mjs')).href)});`,
            `const a11y = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_a11y.mjs')).href)});`,
            'console.log(JSON.stringify({',
            '  loginBootRuns: globalThis.__loginBootRuns ?? 0,',
            '  appCoreBootRuns: globalThis.__appCoreBootRuns ?? 0,',
            '  a11yInitCount: a11y.a11yInitCount,',
            '}));',
        ].join('\n');
        const loginObserved = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', loginProbe], { encoding: 'utf8' }));
        expect(loginObserved).toEqual({
            loginBootRuns: 1,
            appCoreBootRuns: 0,
            a11yInitCount: 1,
        });

        // 2. Main app execution shares the exact same a11y singleton and never evaluates login.js
        const appProbe = [
            `const appMod = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_script.mjs')).href)});`,
            `const a11y = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_a11y.mjs')).href)});`,
            'const afterFirst = appMod.runMainA11y();',
            'const afterSecond = a11y.initAccessibility();',
            'console.log(JSON.stringify({',
            '  loginBootRuns: globalThis.__loginBootRuns ?? 0,',
            '  appCoreBootRuns: globalThis.__appCoreBootRuns ?? 0,',
            '  afterFirst,',
            '  afterSecond,',
            '  seenFromMain: appMod.readMainA11yCount(),',
            '  seenFromFacade: a11y.a11yInitCount,',
            '}));',
        ].join('\n');
        const appObserved = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', appProbe], { encoding: 'utf8' }));
        expect(appObserved).toEqual({
            loginBootRuns: 0,
            appCoreBootRuns: 1,
            afterFirst: 1,
            afterSecond: 2,
            seenFromMain: 2,
            seenFromFacade: 2,
        });

        // 3. Guardrail: login dependency chain importing app.core boot modules must fail fast
        const brokenPublicDir = createSyntheticPublicDir({
            'scripts/a11y.js': 'import { count } from "../script.js";\nexport function initAccessibility() { return count; }\n',
            'scripts/login.js': 'import { initAccessibility } from "./a11y.js";\ninitAccessibility();\n',
            'script.js': 'export let count = 1;\n',
        });
        expect(() => buildFrontendGraph({ publicDir: brokenPublicDir, parseAst })).toThrow(/login/i);
    });

    test('emits conflict-free virtual facades for all transitive and shared lazy modules without singleton split', async () => {
        const publicDir = createSyntheticPublicDir({
            'script.js': [
                'export let count = 1;',
                'export async function loadRoot() { return import("./scripts/lazy-root.js"); }',
                'export async function loadPeer() { return import("./scripts/lazy-peer.js"); }',
                '',
            ].join('\n'),
            'scripts/lazy-root.js': [
                'import childADef, { sharedName as nameA, mutateState, readState } from "./lazy-child-a.js";',
                'import childBDef, { sharedName as nameB } from "./lazy-child-b.js";',
                'import { bumpCommon } from "./lazy-common.js";',
                'import "./lazy-side-effect.js";',
                'export function triggerRootMutations() {',
                '  return { a: mutateState(), common: bumpCommon(), summary: `${childADef}:${nameA}/${childBDef}:${nameB}:${readState()}` };',
                '}',
                '',
            ].join('\n'),
            'scripts/lazy-child-a.js': [
                'export const sharedName = "from-a";',
                'export let liveState = 10;',
                'export function mutateState() { liveState += 5; return liveState; }',
                'export function readState() { return liveState; }',
                'export function unusedInRoot() { return "preserved-unused"; }',
                'export default "default-a";',
                '',
            ].join('\n'),
            'scripts/lazy-child-b.js': [
                'export const sharedName = "from-b";',
                'export default "default-b";',
                '',
            ].join('\n'),
            'scripts/lazy-side-effect.js': 'globalThis.__lazySideEffects = (globalThis.__lazySideEffects || 0) + 1;\n',
            'scripts/lazy-peer.js': [
                'import { bumpCommon, commonCount } from "./lazy-common.js";',
                'export function bumpFromPeer() { return bumpCommon(); }',
                'export function readCommonFromPeer() { return commonCount; }',
                '',
            ].join('\n'),
            'scripts/lazy-common.js': [
                'export let commonCount = 0;',
                'export function bumpCommon() { commonCount += 1; return commonCount; }',
                'export const commonUnused = "kept-common";',
                'export default "common-default";',
                '',
            ].join('\n'),
            'scripts/extensions/alpha/index.js': [
                'export const alphaName = "alpha";',
                'export async function openOne() { return import("./panel-one.js"); }',
                'export async function openTwo() { return import("./panel-two.js"); }',
                '',
            ].join('\n'),
            'scripts/extensions/alpha/panel-one.js': [
                'import { bumpPanelShared } from "./panel-shared.js";',
                'globalThis.__panelOneEvaluated = (globalThis.__panelOneEvaluated || 0) + 1;',
                'export function clickOne() { return bumpPanelShared(); }',
                '',
            ].join('\n'),
            'scripts/extensions/alpha/panel-two.js': [
                'import { bumpPanelShared } from "./panel-shared.js";',
                'globalThis.__panelTwoEvaluated = (globalThis.__panelTwoEvaluated || 0) + 1;',
                'export function clickTwo() { return bumpPanelShared(); }',
                '',
            ].join('\n'),
            'scripts/extensions/alpha/panel-shared.js': [
                'export let panelSharedCount = 0;',
                'export function bumpPanelShared() { panelSharedCount += 1; return panelSharedCount; }',
                'export function panelSharedUnused() { return "panel-unused-ok"; }',
                '',
            ].join('\n'),
        });
        const outputDir = makeTempDir('luker-builder-lazy-submodules-');
        const graph = buildFrontendGraph({ publicDir, parseAst });

        const { manifest } = await buildRollupBundles({
            publicDir,
            outputDir,
            graph,
            vendorBundles: {
                libCore: 'lib.core.000000000001.js',
                libOptional: 'lib.optional.000000000002.js',
                codemirror: 'codemirror.000000000003.js',
            },
            minify: false,
        });

        for (const expectedFacade of [
            '/scripts/lazy-root.js',
            '/scripts/lazy-child-a.js',
            '/scripts/lazy-child-b.js',
            '/scripts/lazy-side-effect.js',
            '/scripts/lazy-peer.js',
            '/scripts/lazy-common.js',
            '/scripts/extensions/alpha/panel-one.js',
            '/scripts/extensions/alpha/panel-two.js',
            '/scripts/extensions/alpha/panel-shared.js',
        ]) {
            expect(manifest.facades[expectedFacade]).toBeDefined();
        }

        // Single-extension shared lazy chunk preserves extension attribution in EventEmitter stack regex
        const panelSharedChunk = manifest.facades['/scripts/extensions/alpha/panel-shared.js'].chunk;
        expect(panelSharedChunk).toMatch(/^\/_assets\/lazy\.ext\.alpha\.[a-z0-9_.-]+\.js$/);
        expect(panelSharedChunk.match(BUNDLED_EXTENSION_FRAME_RE)?.[1]).toBe('alpha');

        fs.writeFileSync(path.join(outputDir, 'package.json'), JSON.stringify({ type: 'module' }));
        const facadeFiles = {
            script: ['/script.js', '__facade_script.mjs'],
            childA: ['/scripts/lazy-child-a.js', '__facade_child_a.mjs'],
            childB: ['/scripts/lazy-child-b.js', '__facade_child_b.mjs'],
            sideEffect: ['/scripts/lazy-side-effect.js', '__facade_lazy_se.mjs'],
            common: ['/scripts/lazy-common.js', '__facade_common.mjs'],
            panelShared: ['/scripts/extensions/alpha/panel-shared.js', '__facade_panel_shared.mjs'],
        };
        for (const [origUrl, fileName] of Object.values(facadeFiles)) {
            const code = synthesizeFacadeSource(manifest.facades[origUrl]).replaceAll('/_assets/', './');
            fs.writeFileSync(path.join(outputDir, fileName), code, 'utf8');
        }

        // Importing shared extension lazy facade alone must not evaluate either parent lazy entry
        const isolatedSharedProbe = [
            `const ps = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_panel_shared.mjs')).href)});`,
            'ps.bumpPanelShared();',
            'console.log(JSON.stringify({',
            '  count: ps.panelSharedCount,',
            '  unused: ps.panelSharedUnused(),',
            '  oneEval: globalThis.__panelOneEvaluated ?? 0,',
            '  twoEval: globalThis.__panelTwoEvaluated ?? 0,',
            '}));',
        ].join('\n');
        const isolatedObserved = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', isolatedSharedProbe], { encoding: 'utf8' }));
        expect(isolatedObserved).toEqual({
            count: 1,
            unused: 'panel-unused-ok',
            oneEval: 0,
            twoEval: 0,
        });

        // Dynamic import + external facade imports share exact singletons and live bindings
        const singletonProbe = [
            `const app = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_script.mjs')).href)});`,
            'const rootMod = await app.loadRoot();',
            'const peerMod = await app.loadPeer();',
            `const childA = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_child_a.mjs')).href)});`,
            `const childB = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_child_b.mjs')).href)});`,
            `await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_lazy_se.mjs')).href)});`,
            `const common = await import(${JSON.stringify(pathToFileURL(path.join(outputDir, '__facade_common.mjs')).href)});`,
            'const rootRes = rootMod.triggerRootMutations();',
            'const peerRes = peerMod.bumpFromPeer();',
            'console.log(JSON.stringify({',
            '  rootKeys: Object.keys(rootMod).sort(),',
            '  rootRes,',
            '  peerRes,',
            '  childALive: childA.liveState,',
            '  childAUnused: childA.unusedInRoot(),',
            '  childAName: childA.sharedName,',
            '  childADef: childA.default,',
            '  childBName: childB.sharedName,',
            '  childBDef: childB.default,',
            '  commonLive: common.commonCount,',
            '  commonPeerRead: peerMod.readCommonFromPeer(),',
            '  commonUnused: common.commonUnused,',
            '  commonDef: common.default,',
            '  sideEffects: globalThis.__lazySideEffects,',
            '}));',
        ].join('\n');
        const observed = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', singletonProbe], { encoding: 'utf8' }));
        expect(observed).toEqual({
            rootKeys: ['triggerRootMutations'],
            rootRes: { a: 15, common: 1, summary: 'default-a:from-a/default-b:from-b:15' },
            peerRes: 2,
            childALive: 15,
            childAUnused: 'preserved-unused',
            childAName: 'from-a',
            childADef: 'default-a',
            childBName: 'from-b',
            childBDef: 'default-b',
            commonLive: 2,
            commonPeerRead: 2,
            commonUnused: 'kept-common',
            commonDef: 'common-default',
            sideEffects: 1,
        });
    });

    test('treats Windows drive-letter absolute paths inside publicDir as local modules rather than external URI schemes', () => {
        expect(toPosixPath('D:\\a\\Luker\\Luker\\public\\lib\\structured-clone\\monkey-patch.js'))
            .toBe('D:/a/Luker/Luker/public/lib/structured-clone/monkey-patch.js');

        expect(isExternalImportSpecifier('https://cdn.example.com/app.js')).toBe(true);
        expect(isExternalImportSpecifier('data:text/javascript,export default 1')).toBe(true);
        expect(isExternalImportSpecifier('//cdn.example.com/app.js')).toBe(true);
        expect(isExternalImportSpecifier('D:\\a\\Luker\\Luker\\public\\lib\\structured-clone\\monkey-patch.js')).toBe(false);
        expect(isExternalImportSpecifier('C:/Luker/public/script.js')).toBe(false);

        const winPublicDir = 'D:\\a\\Luker\\Luker\\public';
        const winEntry = 'D:\\a\\Luker\\Luker\\public\\lib\\structured-clone\\monkey-patch.js';
        const vendorExternalIds = {
            libCore: 'luker-vendor:libCore',
            libOptional: 'luker-vendor:libOptional',
            codemirror: 'luker-vendor:codemirror',
        };

        expect(resolvePublicModuleId({
            source: winEntry,
            importer: '\0luker-entry:app.core',
            resolvedPublicDir: winPublicDir,
            publicDirWithSep: `${winPublicDir}\\`,
            vendorExternalIds,
        })).toBe(winEntry);

        expect(resolvePublicModuleId({
            source: 'https://cdn.example.com/app.js',
            importer: winEntry,
            resolvedPublicDir: winPublicDir,
            publicDirWithSep: `${winPublicDir}\\`,
            vendorExternalIds,
        })).toEqual({ id: 'https://cdn.example.com/app.js', external: true });
    });

    test('bundles head CSS groups across barriers, inlines nested local @import, strips duplicate @charset, and rewrites relative url()', () => {
        const publicDir = makeTempDir('luker-css-pub-');
        const outputDir = makeTempDir('luker-css-out-');
        const katexDir = makeTempDir('luker-css-katex-');
        const treeHash = 'abcdef012345';

        writeFiles(katexDir, {
            'katex.min.css': '@font-face{src:url(fonts/KaTeX_Main-Regular.woff2) format("woff2");}\n',
            'fonts/KaTeX_Main-Regular.woff2': 'katex-font',
        });

        writeFiles(publicDir, {
            'index.html': [
                '<!DOCTYPE html><html><head>',
                '<link rel="preload" as="style" href="style.css">',
                '<!-- <link rel="stylesheet" href="css/commented-out.css"> -->',
                '<link rel="stylesheet" href="webfonts/Noto/font.css" media="screen">',
                '<link rel="stylesheet" href="lib/katex/katex.min.css">',
                '<link rel="apple-touch-icon" href="img/icon.png">',
                '<link rel="stylesheet" type="text/css" href="style.css" media="all">',
                '<link rel="stylesheet" href="css/user.css">',
                '<link rel="stylesheet" href="css/post-a.css">',
                '<link rel="stylesheet" href="css/print.css" media="print">',
                '<link rel="stylesheet" href="css/after-print.css">',
                '<link rel="stylesheet" href="css/disabled.css" disabled>',
                '<link rel="stylesheet" href="css/cors.css" crossorigin="anonymous">',
                '<link rel="stylesheet" href="https://cdn.example.com/ext.css">',
                '<link rel="stylesheet" href="scripts/extensions/third-party/demo/style.css">',
                '<link id="theme-overrides-style" rel="stylesheet" href="css/theme-overrides.css">',
                '</head><body></body></html>',
                '',
            ].join('\n'),
            'webfonts/Noto/font.css': [
                '@charset "UTF-8";',
                '/* url(comment-should-stay.woff2) @import "ignored.css"; */',
                '@font-face {',
                '  src: url(\'Noto.woff2?v=2#main\') format(\'woff2\'), url("sub/../Noto.woff") format("woff");',
                '}',
                '.quote { content: "url(string-should-stay.png)"; }',
                '.custom { background: my-url(custom.png); }',
                '',
            ].join('\n'),
            'style.css': [
                '@charset "utf-8";',
                '@import url(css/nested.css);',
                '.hero {',
                '  background: url(img/bg.png), url(/img/abs.png), url(data:image/png;base64,AA==), url(https://example.com/a.png), url(//cdn.example.com/b.png), url(#svg-filter);',
                '}',
                '',
            ].join('\n'),
            'css/nested.css': [
                '@charset "UTF-8";',
                '@import "/lib/root-import.css";',
                '@import url(\'./leaf.css\');',
                '.icon { background: url(../webfonts/fa.woff2); }',
                '',
            ].join('\n'),
            'lib/root-import.css': '.root-import { color: green; }\n',
            'css/leaf.css': '.leaf { background: url("leaf.svg#icon"); }\n',
            'css/post-a.css': '.post-a { color: blue; }\n',
            'css/after-print.css': '.after-print { color: purple; }\n',
            'css/print.css': '.print-only { display: none; }\n',
            'css/theme-overrides.css': '.override { color: white; }\n',
        });

        const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
        const headHtml = html.slice(0, html.indexOf('</head>'));
        const groups = extractHeadStylesheetGroups(headHtml);
        expect(groups.map(g => ({ name: g.name, sources: g.sources }))).toEqual([
            { name: 'app.styles', sources: ['webfonts/Noto/font.css', 'lib/katex/katex.min.css', 'style.css'] },
            { name: 'app.styles-post', sources: ['css/post-a.css'] },
            { name: 'app.styles-part3', sources: ['css/after-print.css'] },
        ]);

        const built = buildCssBundles({
            publicDir,
            outputDir,
            staticTreeHash: treeHash,
            katexDistDir: katexDir,
        });
        expect(built.styles).toHaveLength(3);
        expect(built.emittedFiles).toHaveLength(3);
        expect(built.stats.mergedLinkCount).toBe(5);
        expect(built.stats.inlinedFileCount).toBe(8);

        const mainCss = fs.readFileSync(path.join(outputDir, path.basename(built.styles[0].url)), 'utf8');
        expect(mainCss.startsWith('@charset "UTF-8";\n')).toBe(true);
        expect(mainCss.match(/@charset\s+[^;]+;/gi)).toHaveLength(1);
        expect(mainCss.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/@import\b/i);

        // Relative URL rewriting across quotes, query/hash, parent dirs, and KaTeX root-relative mount
        expect(mainCss).toContain(`url('/_v/${treeHash}/webfonts/Noto/Noto.woff2?v=2#main')`);
        expect(mainCss).toContain(`url("/_v/${treeHash}/webfonts/Noto/Noto.woff")`);
        expect(mainCss).toContain('url(/lib/katex/fonts/KaTeX_Main-Regular.woff2)');
        expect(mainCss).toContain(`url(/_v/${treeHash}/webfonts/fa.woff2)`);
        expect(mainCss).toContain(`url("/_v/${treeHash}/css/leaf.svg#icon")`);
        expect(mainCss).toContain(`url(/_v/${treeHash}/img/bg.png)`);
        expect(mainCss).toContain('.root-import { color: green; }');

        // Untouched URLs, comments, strings, and non-url functions
        expect(mainCss).toContain('/* url(comment-should-stay.woff2) @import "ignored.css"; */');
        expect(mainCss).toContain('content: "url(string-should-stay.png)"');
        expect(mainCss).toContain('my-url(custom.png)');
        expect(mainCss).toContain('url(/img/abs.png)');
        expect(mainCss).toContain('url(data:image/png;base64,AA==)');
        expect(mainCss).toContain('url(https://example.com/a.png)');
        expect(mainCss).toContain('url(//cdn.example.com/b.png)');
        expect(mainCss).toContain('url(#svg-filter)');
    });

    test('fails fast on missing CSS sources, circular @import, external/conditional @import, and non-UTF-8 @charset', () => {
        const treeHash = 'abcdef012345';

        const runWithFiles = (files) => {
            const publicDir = makeTempDir('luker-css-err-pub-');
            const outputDir = makeTempDir('luker-css-err-out-');
            writeFiles(publicDir, files);
            return buildCssBundles({
                publicDir,
                outputDir,
                staticTreeHash: treeHash,
                katexDistDir: null,
            });
        };

        expect(() => runWithFiles({
            'index.html': '<html><head><link rel="stylesheet" href="missing.css"></head><body></body></html>',
        })).toThrow(/Missing CSS source file.*missing\.css/i);

        expect(() => runWithFiles({
            'index.html': '<html><head><link rel="stylesheet" href="a.css"></head><body></body></html>',
            'a.css': '@import "b.css";\n',
            'b.css': '@import "a.css";\n',
        })).toThrow(/Circular CSS @import.*a\.css -> b\.css -> a\.css/i);

        expect(() => runWithFiles({
            'index.html': '<html><head><link rel="stylesheet" href="a.css"></head><body></body></html>',
            'a.css': '@import url("https://cdn.example.com/font.css");\n',
        })).toThrow(/Unsupported external CSS @import/i);

        expect(() => runWithFiles({
            'index.html': '<html><head><link rel="stylesheet" href="a.css"></head><body></body></html>',
            'a.css': '@import "b.css" screen and (min-width: 600px);\n',
            'b.css': '.b {}\n',
        })).toThrow(/Unsupported conditional CSS @import/i);

        expect(() => runWithFiles({
            'index.html': '<html><head><link rel="stylesheet" href="a.css"></head><body></body></html>',
            'a.css': '@charset "ISO-8859-1";\n.a {}\n',
        })).toThrow(/Unsupported CSS @charset/i);
    });
});
