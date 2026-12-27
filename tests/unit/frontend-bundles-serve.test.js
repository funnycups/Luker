import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { ASSET_MANIFEST_FILENAME, LEGACY_VENDOR_FILES } from '../../src/frontend-bundles/prebuilt.js';
import { extractHeadStylesheetGroups } from '../../src/frontend-bundles/css-bundler.js';
import { synthesizeFacadeSource } from '../../src/frontend-bundles/facades.js';
import { renderBundledIndexHtml } from '../../src/frontend-bundles/index-html-renderer.js';
import { computeFacadeHash } from '../../src/frontend-bundles/rollup-builder.js';
import getWebpackServeMiddleware from '../../src/middleware/webpack-serve.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REAL_INDEX_HTML = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** @type {string[]} */
const tempDirs = [];
/** @type {Array<{ server: http.Server, middleware: ReturnType<typeof getWebpackServeMiddleware> }>} */
const activeServers = [];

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

function createFixture() {
    const publicDir = makeTempDir('luker-serve-pub-');
    const bundleDir = makeTempDir('luker-serve-bundles-');
    const treeHash = '0123456789ab';

    writeFiles(publicDir, {
        'index.html': REAL_INDEX_HTML,
        'style.css': 'body { color: #111; }\n',
        'webfonts/NotoSans/stylesheet.css': '@font-face { font-family: "NotoSans"; }\n',
        'locales/lang.json': '{"en":"English"}\n',
        'css/user.css': 'body { color: #f00; }\n',
        'script.js': 'export let rawSource = true;\n',
        'lib.js': 'export const rawLib = true;\n',
        'scripts/side-effect.js': 'export const rawSideEffect = true;\n',
        'scripts/extensions/third-party/any/index.js': 'export const tp = true;\n',
    });

    const appCoreFile = 'app.core.111111111111.js';
    const appInitFile = 'app.init.222222222222.js';
    const faviconFile = 'favicon-theme.333333333333.js';
    const libCoreFile = 'lib.core.444444444444.js';
    const libOptionalFile = 'lib.optional.555555555555.js';
    const codemirrorFile = 'codemirror.666666666666.js';
    const extAlphaFile = 'ext.alpha.777777777777.js';
    const stylesMainFile = 'app.styles.888888888888.css';
    const stylesPostFile = 'app.styles-post.999999999999.css';

    const realHeadHtml = REAL_INDEX_HTML.slice(0, REAL_INDEX_HTML.indexOf('</head>'));
    const realStyleGroups = extractHeadStylesheetGroups(realHeadHtml);
    const stylesBundles = [
        { name: realStyleGroups[0].name, url: `/_assets/${stylesMainFile}`, sources: realStyleGroups[0].sources },
        { name: realStyleGroups[1].name, url: `/_assets/${stylesPostFile}`, sources: realStyleGroups[1].sources },
    ];

    const scriptFacadeBase = {
        chunk: `/_assets/${appCoreFile}`,
        exports: [['__m0_chat', 'chat'], ['__m0_this_chid', 'this_chid']],
    };
    const scriptFacadeHash = computeFacadeHash(synthesizeFacadeSource(scriptFacadeBase));

    const libFacadeBase = {
        chunk: `/_assets/${appCoreFile}`,
        exports: [['__m1_lodash', 'lodash']],
    };
    const libFacadeHash = computeFacadeHash(synthesizeFacadeSource(libFacadeBase));

    const sideEffectFacadeBase = {
        chunk: `/_assets/${appCoreFile}`,
        exports: [],
        sideEffectOnly: true,
    };
    const sideEffectFacadeHash = computeFacadeHash(synthesizeFacadeSource(sideEffectFacadeBase));

    const manifest = {
        schemaVersion: 1,
        staticTreeHash: treeHash,
        bundles: {
            libCore: `/_assets/${libCoreFile}`,
            libOptional: `/_assets/${libOptionalFile}`,
            codemirror: `/_assets/${codemirrorFile}`,
            appInit: `/_assets/${appInitFile}`,
            appCore: `/_assets/${appCoreFile}`,
            faviconTheme: `/_assets/${faviconFile}`,
            extensions: {
                alpha: `/_assets/${extAlphaFile}`,
            },
            styles: stylesBundles,
        },
        facades: {
            '/script.js': { hash: scriptFacadeHash, ...scriptFacadeBase },
            '/lib.js': { hash: libFacadeHash, ...libFacadeBase },
            '/scripts/side-effect.js': { hash: sideEffectFacadeHash, ...sideEffectFacadeBase },
        },
        files: [
            appCoreFile,
            appInitFile,
            stylesMainFile,
            stylesPostFile,
            codemirrorFile,
            extAlphaFile,
            faviconFile,
            libCoreFile,
            libOptionalFile,
        ].sort(),
    };

    writeFiles(bundleDir, {
        [ASSET_MANIFEST_FILENAME]: JSON.stringify(manifest, null, 2),
        [appCoreFile]: 'export let __m0_chat = []; export let __m0_this_chid = 0; export const __m1_lodash = {};\n',
        [appInitFile]: `import '/_assets/${appCoreFile}';\n`,
        [stylesMainFile]: '@charset "UTF-8";\nbody { color: #111; }\n',
        [stylesPostFile]: '@charset "UTF-8";\n.post { color: #222; }\n',
        [faviconFile]: 'export const faviconReady = true;\n',
        [libCoreFile]: 'export const libCore = true; export default libCore;\n',
        [libOptionalFile]: 'export const libOptional = true; export default libOptional;\n',
        [codemirrorFile]: 'export const EditorView = {};\n',
        [extAlphaFile]: 'export const alpha = true;\n',
        'lib.core.bundle.js': `export * from '/_assets/${libCoreFile}';\nexport { default } from '/_assets/${libCoreFile}';\n`,
        'lib.optional.bundle.js': `export * from '/_assets/${libOptionalFile}';\nexport { default } from '/_assets/${libOptionalFile}';\n`,
        'codemirror.bundle.js': `export * from '/_assets/${codemirrorFile}';\n`,
    });

    return { publicDir, bundleDir, manifest, treeHash };
}

async function startTestServer(middleware, publicDir) {
    const app = express();
    app.get('/', (req, res) => middleware.renderIndexHtml(req, res));
    app.use(middleware);
    app.get('/login', (_req, res) => res.status(200).type('text/html').send('<html>login</html>'));
    app.get('/api/health', (_req, res) => res.status(200).json({ ok: true }));
    app.use(express.static(publicDir, {}));
    app.use((req, res) => res.status(404).send('not found'));

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
        throw new Error('Failed to bind test HTTP server.');
    }
    activeServers.push({ server, middleware });
    return { server, port: address.port };
}

function rawHttpGet(port, rawPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            method: 'GET',
            path: rawPath,
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

afterEach(async () => {
    while (activeServers.length > 0) {
        const entry = activeServers.pop();
        entry.middleware.dispose();
        entry.server.closeAllConnections?.();
        await new Promise((resolve) => entry.server.close(resolve));
    }
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('frontend bundle serving, virtual thin facades, and index.html renderer', () => {
    test('synthesizeFacadeSource memoizes by facade hash and emits live-binding re-exports or side-effect import', () => {
        const entry = {
            hash: 'aaaa1111bbbb',
            chunk: '/_assets/app.core.111111111111.js',
            exports: [['__m0_chat', 'chat'], ['sameName', 'sameName']],
        };
        const first = synthesizeFacadeSource(entry);
        const second = synthesizeFacadeSource({ ...entry, exports: [['shouldUseCache', 'nope']] });
        expect(first).toBe('export { __m0_chat as chat, sameName } from \'/_assets/app.core.111111111111.js\';\n');
        expect(second).toBe(first);

        const sideEffect = synthesizeFacadeSource({
            hash: 'cccc2222dddd',
            chunk: '/_assets/app.core.111111111111.js',
            exports: [],
            sideEffectOnly: true,
        });
        expect(sideEffect).toBe('import \'/_assets/app.core.111111111111.js\';\n');
    });

    test('renderBundledIndexHtml injects importmap, globals, modulepreload, rewrites built-in links/lib scripts, keeps user.css, and replaces favicon + 7 boot module tags', () => {
        const { manifest, treeHash } = createFixture();
        manifest.bundles.extensions['evil</script>'] = '/_assets/ext.evil.999999999999.js';

        const { html, etag } = renderBundledIndexHtml({ rawHtml: REAL_INDEX_HTML, manifest });

        expect(etag).toMatch(/^W\/"[0-9a-f]{64}"$/);

        const importMapMatch = html.match(/<script type="importmap">([\s\S]*?)<\/script>/);
        expect(importMapMatch).not.toBeNull();
        const importMap = JSON.parse(importMapMatch[1]);
        expect(importMap.imports['/script.js']).toBe(`/_assets/f/${manifest.facades['/script.js'].hash}/script.js`);
        expect(importMap.imports['/lib.js']).toBe(`/_assets/f/${manifest.facades['/lib.js'].hash}/lib.js`);
        expect(importMap.imports['/scripts/side-effect.js']).toBe(`/_assets/f/${manifest.facades['/scripts/side-effect.js'].hash}/scripts/side-effect.js`);
        expect(importMap.imports['/lib.core.bundle.js']).toBe(manifest.bundles.libCore);
        expect(importMap.imports['/lib.optional.bundle.js']).toBe(manifest.bundles.libOptional);
        expect(importMap.imports['/codemirror.bundle.js']).toBe(manifest.bundles.codemirror);

        // Importmap must strictly precede any module script or modulepreload
        const importMapIdx = html.indexOf('<script type="importmap">');
        const firstModuleIdx = html.indexOf('<script type="module"');
        const libCorePreloadIdx = html.indexOf(`<link rel="modulepreload" href="${manifest.bundles.libCore}">`);
        const appCorePreloadIdx = html.indexOf(`<link rel="modulepreload" href="${manifest.bundles.appCore}">`);
        expect(importMapIdx).toBeGreaterThan(-1);
        expect(firstModuleIdx).toBeGreaterThan(importMapIdx);
        expect(libCorePreloadIdx).toBeGreaterThan(importMapIdx);
        expect(appCorePreloadIdx).toBeGreaterThan(importMapIdx);

        // Globals script escapes </script> safely
        expect(html).toContain(`window.__LUKER_ASSET_BASE__ = "/_v/${treeHash}"`);
        expect(html).toContain('window.__LUKER_EXT_BUNDLES__ = ');
        expect(html).not.toContain('evil</script>');
        expect(html).toContain('\\u003c/script\\u003e');

        // user.css and manifest.json remain unrewritten; built-in stylesheets collapse into bundled /_assets/*.css while preserving cascade order
        expect(html).toContain('<link rel="stylesheet" type="text/css" href="css/user.css">');
        expect(html).not.toContain(`/_v/${treeHash}/css/user.css`);
        expect(html).toContain('<link rel="manifest" crossorigin="use-credentials" href="manifest.json">');
        expect(html).not.toContain(`/_v/${treeHash}/manifest.json`);

        const headHtml = html.slice(0, html.indexOf('</head>'));
        const mainStyleUrl = manifest.bundles.styles[0].url;
        const postStyleUrl = manifest.bundles.styles[1].url;

        // Preload hint targets the merged primary CSS bundle instead of an unused style.css
        expect(headHtml).toContain(`<link rel="preload" as="style" href="${mainStyleUrl}">`);
        expect(headHtml).not.toContain(`/_v/${treeHash}/style.css`);

        // Exactly 4 stylesheet links remain in strict cascade order: primary bundle -> user.css -> post bundle -> #theme-overrides-style
        const stylesheetLinks = [...headHtml.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gi)].map(m => m[0]);
        expect(stylesheetLinks).toEqual([
            `<link rel="stylesheet" type="text/css" href="${mainStyleUrl}" data-luker-bundled-styles="${manifest.bundles.styles[0].sources.join(' ')}">`,
            '<link rel="stylesheet" type="text/css" href="css/user.css">',
            `<link rel="stylesheet" type="text/css" href="${postStyleUrl}" data-luker-bundled-styles="${manifest.bundles.styles[1].sources.join(' ')}">`,
            `<link id="theme-overrides-style" rel="stylesheet" type="text/css" href="/_v/${treeHash}/css/theme-overrides.css">`,
        ]);

        // Non-stylesheet head links (icons, manifest, preload, modulepreload) remain intact and properly rewritten
        const linkMatches = [...headHtml.matchAll(/<link\b[^>]*\bhref="([^"]+)"[^>]*>/gi)];
        expect(linkMatches.length).toBeGreaterThanOrEqual(14);
        for (const [, href] of linkMatches) {
            if (href === 'css/user.css' || href === 'manifest.json' || href.startsWith('/_assets/')) {
                continue;
            }
            expect(href.startsWith(`/_v/${treeHash}/`)).toBe(true);
        }

        // Legacy manifests without bundles.styles keep per-link /_v/ rewriting without throwing
        const legacyManifest = {
            ...manifest,
            bundles: { ...manifest.bundles },
        };
        delete legacyManifest.bundles.styles;
        const legacyRendered = renderBundledIndexHtml({ rawHtml: REAL_INDEX_HTML, manifest: legacyManifest });
        expect(legacyRendered.html).toContain(`/_v/${treeHash}/style.css`);
        expect(legacyRendered.html).toContain('<link rel="stylesheet" type="text/css" href="css/user.css">');

        // Stale or mismatched bundles.styles fails fast instead of silently dropping stylesheets
        expect(() => renderBundledIndexHtml({
            rawHtml: REAL_INDEX_HTML,
            manifest: {
                ...manifest,
                bundles: {
                    ...manifest.bundles,
                    styles: [manifest.bundles.styles[0]],
                },
            },
        })).toThrow(/bundles\.styles count/i);

        // favicon-theme.js replaced with standalone hashed bundle
        expect(html).toContain(`<script type="module" src="${manifest.bundles.faviconTheme}"></script>`);
        expect(html).not.toContain('src="scripts/favicon-theme.js"');

        // All classic lib scripts rewritten to /_v/<treeHash>/lib/... (legacy Select2 is lazy-loaded on demand)
        const bodyHtml = html.slice(html.indexOf('</head>'));
        const classicLibMatches = [...bodyHtml.matchAll(/<script\s+src="([^"]+)"><\/script>/gi)];
        expect(classicLibMatches.length).toBeGreaterThanOrEqual(11);
        for (const [, src] of classicLibMatches) {
            expect(src.startsWith(`/_v/${treeHash}/lib/`)).toBe(true);
            expect(src).not.toContain('select2');
        }

        // All 7 body-end module script tags replaced with single app.init bundle
        const bodyModuleMatches = [...bodyHtml.matchAll(/<script\b[^>]*type="module"[^>]*>/gi)];
        expect(bodyModuleMatches).toHaveLength(1);
        expect(bodyHtml).toContain(`<script type="module" src="${manifest.bundles.appInit}"></script>`);
        for (const removed of [
            'lib/structured-clone/monkey-patch.js',
            'lib/swiped-events.js',
            'lib/eventemitter.js',
            'scripts/luker-toast.js',
            'scripts/i18n.js',
            'scripts/request-inspector.js',
            'src="init.js"',
        ]) {
            expect(bodyHtml).not.toContain(removed);
        }
    });

    test('serves /_assets/* and /_assets/f/:hash/* with immutable headers and rejects invalid hashes or traversal', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: bundleDir,
            isBundlingEnabled: () => true,
            enableWatcher: false,
        });
        const { port } = await startTestServer(middleware, publicDir);

        const assetRes = await rawHttpGet(port, manifest.bundles.appCore);
        expect(assetRes.status).toBe(200);
        expect(assetRes.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
        expect(assetRes.headers['content-type']).toMatch(/text\/javascript|application\/javascript/i);
        expect(assetRes.body).toContain('__m0_chat');

        const cssRes = await rawHttpGet(port, manifest.bundles.styles[0].url);
        expect(cssRes.status).toBe(200);
        expect(cssRes.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
        expect(cssRes.headers['content-type']).toMatch(/^text\/css;\s*charset=utf-8$/i);
        expect(cssRes.body).toContain('body { color: #111; }');

        // manifest itself, unhashed legacy wrappers, and traversal/missing files must return 404
        for (const badAssetPath of [
            '/_assets/asset-manifest.json',
            ...LEGACY_VENDOR_FILES.map(file => `/_assets/${file}`),
            '/_assets/missing.js',
            '/_assets/../package.json',
            '/_assets/%2e%2e/package.json',
            '/_assets/a%5cb.js',
            '/_assets/%ZZ',
            '/_assets/sub/app.core.111111111111.js',
        ]) {
            const badRes = await rawHttpGet(port, badAssetPath);
            expect(badRes.status).toBe(404);
        }

        const scriptFacade = manifest.facades['/script.js'];
        const facadeUrl = `/_assets/f/${scriptFacade.hash}/script.js`;
        const facadeRes = await rawHttpGet(port, facadeUrl);
        expect(facadeRes.status).toBe(200);
        expect(facadeRes.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
        expect(facadeRes.headers['content-type']).toMatch(/^text\/javascript/i);
        expect(facadeRes.body).toBe(synthesizeFacadeSource(scriptFacade));

        const notModifiedRes = await rawHttpGet(port, facadeUrl, {
            'if-none-match': facadeRes.headers.etag,
        });
        expect(notModifiedRes.status).toBe(304);

        for (const badFacadePath of [
            '/_assets/f/000000000000/script.js',
            `/_assets/f/${scriptFacade.hash}/missing.js`,
            `/_assets/f/${scriptFacade.hash}/../script.js`,
            `/_assets/f/${scriptFacade.hash}/%2e%2e/script.js`,
            `/_assets/f/${scriptFacade.hash}/%ZZ`,
            `/_assets/f/${scriptFacade.hash}/__proto__`,
            '/_assets/f/',
        ]) {
            const badRes = await rawHttpGet(port, badFacadePath);
            expect(badRes.status).toBe(404);
        }
    });

    test('serves built-in static files under /_v/:treeHash/* with immutable headers and rejects wrong hash, traversal, user.css, and third-party', async () => {
        const { publicDir, bundleDir, treeHash } = createFixture();
        const outsideDir = makeTempDir('luker-serve-outside-');
        const secretPath = path.join(outsideDir, 'secret.txt');
        fs.writeFileSync(secretPath, 'top-secret', 'utf8');
        fs.symlinkSync(secretPath, path.join(publicDir, 'escape-link.txt'));

        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: bundleDir,
            isBundlingEnabled: () => true,
            enableWatcher: false,
        });
        const { port } = await startTestServer(middleware, publicDir);

        for (const [relPath, snippet] of [
            ['style.css', 'color: #111'],
            ['webfonts/NotoSans/stylesheet.css', 'NotoSans'],
            ['locales/lang.json', '"English"'],
        ]) {
            const res = await rawHttpGet(port, `/_v/${treeHash}/${relPath}`);
            expect(res.status).toBe(200);
            expect(res.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
            expect(res.body).toContain(snippet);
        }

        for (const forbiddenPath of [
            '/_v/ffffffffffff/style.css',
            `/_v/${treeHash}/../package.json`,
            `/_v/${treeHash}/css/../css/user.css`,
            `/_v/${treeHash}/%2e%2e/package.json`,
            `/_v/${treeHash}/css%5cuser.css`,
            `/_v/${treeHash}/%ZZ`,
            `/_v/${treeHash}/css/user.css`,
            `/_v/${treeHash}/css/USER.CSS`,
            `/_v/${treeHash}/css/%75ser.css`,
            `/_v/${treeHash}/scripts/extensions/third-party/any/index.js`,
            `/_v/${treeHash}/scripts/extensions/THIRD-PARTY/any/index.js`,
            `/_v/${treeHash}/escape-link.txt`,
        ]) {
            const res = await rawHttpGet(port, forbiddenPath);
            expect(res.status).toBe(404);
        }
    });

    test('serves thin re-export facade at original /script.js and /lib.js paths to prevent singleton split', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: bundleDir,
            isBundlingEnabled: () => true,
            enableWatcher: false,
        });
        const { port } = await startTestServer(middleware, publicDir);

        const scriptRes = await rawHttpGet(port, '/script.js');
        expect(scriptRes.status).toBe(200);
        expect(scriptRes.headers['cache-control']).toBe('public, no-cache');
        expect(scriptRes.headers['content-type']).toMatch(/^text\/javascript/i);
        expect(scriptRes.headers.etag).toBe(`W/"${manifest.facades['/script.js'].hash}"`);
        expect(scriptRes.body).toBe(synthesizeFacadeSource(manifest.facades['/script.js']));
        expect(scriptRes.body).toContain(manifest.bundles.appCore);

        const revalRes = await rawHttpGet(port, '/script.js', {
            'if-none-match': scriptRes.headers.etag,
        });
        expect(revalRes.status).toBe(304);

        const libRes = await rawHttpGet(port, '/lib.js');
        expect(libRes.status).toBe(200);
        expect(libRes.body).toBe(synthesizeFacadeSource(manifest.facades['/lib.js']));

        // Percent-encoded and unnormalized paths must resolve to the facade instead of raw static source
        for (const variantPath of ['/%73cript.js', '//script.js']) {
            const variantRes = await rawHttpGet(port, variantPath);
            expect(variantRes.status).toBe(200);
            expect(variantRes.headers['cache-control']).toBe('public, no-cache');
            expect(variantRes.body).toBe(synthesizeFacadeSource(manifest.facades['/script.js']));
        }
        for (const variantPath of ['/scripts/./side-effect.js', '/scripts/sub/../side-effect.js']) {
            const variantRes = await rawHttpGet(port, variantPath);
            expect(variantRes.status).toBe(200);
            expect(variantRes.headers['cache-control']).toBe('public, no-cache');
            expect(variantRes.body).toBe(synthesizeFacadeSource(manifest.facades['/scripts/side-effect.js']));
        }
        if (process.platform === 'darwin' || process.platform === 'win32') {
            const upperRes = await rawHttpGet(port, '/SCRIPT.JS');
            expect(upperRes.status).toBe(200);
            expect(upperRes.headers['cache-control']).toBe('public, no-cache');
            expect(upperRes.body).toBe(synthesizeFacadeSource(manifest.facades['/script.js']));
        }

        // Malformed percent-encoding, NUL/control bytes, and backslashes fail closed with 404
        for (const badPath of ['/%ZZ', '/script%00.js', '/scripts%5cside-effect.js']) {
            const badRes = await rawHttpGet(port, badPath);
            expect(badRes.status).toBe(404);
        }
    });

    test('propagates valid positive integer ?retry=N on /codemirror.bundle.js and sanitizes invalid retry values', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: bundleDir,
            isBundlingEnabled: () => true,
            enableWatcher: false,
        });
        const { port } = await startTestServer(middleware, publicDir);

        const retryRes = await rawHttpGet(port, '/codemirror.bundle.js?retry=2');
        expect(retryRes.status).toBe(200);
        expect(retryRes.headers['cache-control']).toBe('no-store');
        expect(retryRes.headers['content-type']).toMatch(/^text\/javascript/i);
        expect(retryRes.body).toBe(`export * from '${manifest.bundles.codemirror}?retry=2';\n`);

        for (const badQuery of ['?retry=evil', '?retry=0', '?retry=-3', '?retry=1.5', '?retry=2&retry=3', '?retry=1%27;alert(1)//']) {
            const badRes = await rawHttpGet(port, `/codemirror.bundle.js${badQuery}`);
            expect(badRes.status).toBe(200);
            expect(badRes.body).toBe(`export * from '${manifest.bundles.codemirror}';\n`);
            expect(badRes.body).not.toContain('evil');
            expect(badRes.body).not.toContain('alert');
            expect(badRes.body).not.toContain('?retry=');
        }

        const directRetryAsset = await rawHttpGet(port, `${manifest.bundles.codemirror}?retry=2`);
        expect(directRetryAsset.status).toBe(200);
        expect(directRetryAsset.headers['cache-control']).toBe(IMMUTABLE_CACHE_CONTROL);
        expect(directRetryAsset.body).toContain('EditorView');
    });

    test('serves unbundled index.html and static /script.js when performance.bundleFrontend is false', async () => {
        const { publicDir, bundleDir, treeHash, manifest } = createFixture();
        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: bundleDir,
            isBundlingEnabled: () => false,
            enableWatcher: false,
        });
        const { port } = await startTestServer(middleware, publicDir);

        const indexRes = await rawHttpGet(port, '/');
        expect(indexRes.status).toBe(200);
        expect(indexRes.body).not.toContain('<script type="importmap">');
        expect(indexRes.body).toContain('src="scripts/favicon-theme.js"');
        expect(indexRes.body).toContain('src="init.js"');

        const scriptRes = await rawHttpGet(port, '/script.js');
        expect(scriptRes.status).toBe(200);
        expect(scriptRes.body).toContain('export let rawSource = true;');

        const staticPrefixRes = await rawHttpGet(port, `/_v/${treeHash}/style.css`);
        expect(staticPrefixRes.status).toBe(404);

        const facadePrefixRes = await rawHttpGet(port, `/_assets/f/${manifest.facades['/script.js'].hash}/script.js`);
        expect(facadePrefixRes.status).toBe(404);
    });

    test('runs incremental rebuild on GET / after built-in file edits while ignoring user.css and third-party, and cleans up watcher on dispose', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        const buildFrontend = jest.fn(async ({ cache }) => ({
            outputDir: bundleDir,
            manifest: {
                ...manifest,
                staticTreeHash: cache ? 'fedcba987654' : manifest.staticTreeHash,
            },
            rollupCache: { step: cache ? 2 : 1 },
        }));

        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: null,
            isBundlingEnabled: () => true,
            buildFrontend,
            enableWatcher: true,
        });
        await middleware.runWebpackCompiler({ pruneCache: false });
        expect(buildFrontend).toHaveBeenCalledTimes(1);

        const { port } = await startTestServer(middleware, publicDir);

        // Ignored files must not trigger a rebuild
        fs.writeFileSync(path.join(publicDir, 'css/user.css'), 'body { color: #0f0; }\n', 'utf8');
        fs.writeFileSync(path.join(publicDir, 'scripts/extensions/third-party/any/index.js'), 'export const tp = false;\n', 'utf8');
        await new Promise((resolve) => setTimeout(resolve, 150));
        const firstIndex = await rawHttpGet(port, '/');
        expect(firstIndex.status).toBe(200);
        expect(firstIndex.body).toContain(`window.__LUKER_ASSET_BASE__ = "/_v/${manifest.staticTreeHash}"`);
        expect(buildFrontend).toHaveBeenCalledTimes(1);

        // Built-in edit triggers incremental rebuild with previous rollupCache before serving index.html
        fs.writeFileSync(path.join(publicDir, 'style.css'), 'body { color: #222; }\n', 'utf8');
        await new Promise((resolve) => setTimeout(resolve, 150));
        const rebuiltIndex = await rawHttpGet(port, '/');
        expect(rebuiltIndex.status).toBe(200);
        expect(buildFrontend).toHaveBeenCalledTimes(2);
        expect(buildFrontend.mock.calls[1][0]).toMatchObject({
            cache: { step: 1 },
            forceRebuild: true,
        });
        expect(rebuiltIndex.body).toContain('window.__LUKER_ASSET_BASE__ = "/_v/fedcba987654"');
    });

    test('plumbs explicit minify option through runWebpackCompiler independently of forceDist', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        const buildFrontend = jest.fn(async () => ({
            outputDir: bundleDir,
            manifest,
            rollupCache: null,
        }));

        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: null,
            isBundlingEnabled: () => true,
            buildFrontend,
            enableWatcher: false,
        });

        await middleware.runWebpackCompiler({ forceDist: false, minify: true });
        await middleware.runWebpackCompiler({ forceDist: true, minify: false });
        await middleware.runWebpackCompiler({ forceDist: true });
        await middleware.runWebpackCompiler({ forceDist: false });

        expect(buildFrontend.mock.calls.map(([opts]) => ({ forceDist: opts.forceDist, minify: opts.minify }))).toEqual([
            { forceDist: false, minify: true },
            { forceDist: true, minify: false },
            { forceDist: true, minify: true },
            { forceDist: false, minify: false },
        ]);
    });

    test('skips compilation with prebuilt bundles in Docker runtime and aligns forceDist/minify defaults when prebuilt is disabled', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        const prebuiltBuildSpy = jest.fn();

        // 1. Standard Docker runtime path with LUKER_PREBUILT_BUNDLES_DIR set: zero compiler calls on lifecycle startup.
        const savedEnv = process.env.LUKER_PREBUILT_BUNDLES_DIR;
        let prebuiltMiddleware;
        try {
            process.env.LUKER_PREBUILT_BUNDLES_DIR = bundleDir;
            prebuiltMiddleware = getWebpackServeMiddleware({
                publicDir,
                isBundlingEnabled: () => true,
                buildFrontend: prebuiltBuildSpy,
                enableWatcher: true,
                isDockerRuntime: () => true,
            });
        } finally {
            if (savedEnv === undefined) {
                delete process.env.LUKER_PREBUILT_BUNDLES_DIR;
            } else {
                process.env.LUKER_PREBUILT_BUNDLES_DIR = savedEnv;
            }
        }

        await prebuiltMiddleware.runWebpackCompiler({ pruneCache: true });
        expect(prebuiltBuildSpy).not.toHaveBeenCalled();

        const { port } = await startTestServer(prebuiltMiddleware, publicDir);
        const indexRes = await rawHttpGet(port, '/');
        expect(indexRes.status).toBe(200);
        expect(indexRes.body).toContain(manifest.bundles.appInit);

        // 2. Docker runtime with prebuilt explicitly opted out: lifecycle's `{ pruneCache: true }` defaults to `forceDist: true, minify: true` and does not start dev watcher.
        const fallbackBuildSpy = jest.fn(async () => ({
            outputDir: bundleDir,
            manifest,
            rollupCache: null,
        }));
        const nonPrebuiltDockerMiddleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: null,
            isBundlingEnabled: () => true,
            buildFrontend: fallbackBuildSpy,
            enableWatcher: true,
            isDockerRuntime: () => true,
        });
        await nonPrebuiltDockerMiddleware.runWebpackCompiler({ pruneCache: true });
        expect(fallbackBuildSpy).toHaveBeenCalledTimes(1);
        expect(fallbackBuildSpy.mock.calls[0][0]).toMatchObject({
            forceDist: true,
            pruneCache: true,
            minify: true,
        });

        const { port: nonPrebuiltPort } = await startTestServer(nonPrebuiltDockerMiddleware, publicDir);
        fs.writeFileSync(path.join(publicDir, 'style.css'), 'body { color: #999; }\n', 'utf8');
        await new Promise((resolve) => setTimeout(resolve, 150));
        const afterEditRes = await rawHttpGet(nonPrebuiltPort, '/');
        expect(afterEditRes.status).toBe(200);
        expect(fallbackBuildSpy).toHaveBeenCalledTimes(1);
    });

    test('throws descriptive error instead of silently falling back when explicit prebuiltBundleDir or LUKER_PREBUILT_BUNDLES_DIR is invalid', () => {
        const { publicDir, bundleDir } = createFixture();
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const savedEnv = process.env.LUKER_PREBUILT_BUNDLES_DIR;
        try {
            const missingDir = path.join(publicDir, 'nonexistent-prebuilt-dir');
            expect(() => getWebpackServeMiddleware({
                publicDir,
                prebuiltBundleDir: missingDir,
                isBundlingEnabled: () => true,
                enableWatcher: false,
            })).toThrow(/does not exist/i);

            // Missing required chunk file in prebuilt directory
            fs.unlinkSync(path.join(bundleDir, 'app.core.111111111111.js'));
            expect(() => getWebpackServeMiddleware({
                publicDir,
                prebuiltBundleDir: bundleDir,
                isBundlingEnabled: () => true,
                enableWatcher: false,
            })).toThrow(/Incomplete bundle directory.*app\.core\.111111111111\.js/i);

            // Corrupted asset-manifest.json via LUKER_PREBUILT_BUNDLES_DIR env var
            const corruptDir = makeTempDir('luker-corrupt-prebuilt-');
            fs.writeFileSync(path.join(corruptDir, ASSET_MANIFEST_FILENAME), '{broken-json', 'utf8');
            process.env.LUKER_PREBUILT_BUNDLES_DIR = corruptDir;
            expect(() => getWebpackServeMiddleware({
                publicDir,
                isBundlingEnabled: () => true,
                enableWatcher: false,
            })).toThrow(/Invalid asset-manifest\.json/i);

            expect(warnSpy).not.toHaveBeenCalled();

            // Unspecified (null / whitespace-only) legitimately takes the non-prebuilt path without throwing
            process.env.LUKER_PREBUILT_BUNDLES_DIR = '   ';
            expect(() => getWebpackServeMiddleware({
                publicDir,
                isBundlingEnabled: () => true,
                enableWatcher: false,
            })).not.toThrow();
        } finally {
            if (savedEnv === undefined) {
                delete process.env.LUKER_PREBUILT_BUNDLES_DIR;
            } else {
                process.env.LUKER_PREBUILT_BUNDLES_DIR = savedEnv;
            }
            warnSpy.mockRestore();
        }
    });

    test('awaits incremental rebuild when dirty dev state receives virtual facade, bundle asset, or /login requests', async () => {
        const { publicDir, bundleDir, manifest } = createFixture();
        let buildStep = 0;

        const nextCoreV2 = 'app.core.999999999999.js';
        const nextCoreV3 = 'app.core.aaaaaaaaaaaa.js';
        fs.writeFileSync(path.join(bundleDir, nextCoreV2), 'export let __m0_chat = ["v2"]; export const __m0_added = 2;\n', 'utf8');
        fs.writeFileSync(path.join(bundleDir, nextCoreV3), 'export let __m0_chat = ["v3"];\n', 'utf8');

        const buildManifestForCore = (coreFile, extraExport = false, treeHash = manifest.staticTreeHash) => {
            const exportsList = extraExport
                ? [['__m0_chat', 'chat'], ['__m0_added', 'added']]
                : [['__m0_chat', 'chat']];
            const facadeBase = {
                chunk: `/_assets/${coreFile}`,
                exports: exportsList,
            };
            const hash = computeFacadeHash(synthesizeFacadeSource(facadeBase));
            const newModFacadeBase = {
                chunk: `/_assets/${coreFile}`,
                exports: [['__m9_fresh', 'fresh']],
            };
            const newModHash = computeFacadeHash(synthesizeFacadeSource(newModFacadeBase));
            return {
                ...manifest,
                staticTreeHash: treeHash,
                bundles: {
                    ...manifest.bundles,
                    appCore: `/_assets/${coreFile}`,
                },
                facades: {
                    ...manifest.facades,
                    '/script.js': { hash, ...facadeBase },
                    ...(extraExport ? { '/scripts/newly-added.js': { hash: newModHash, ...newModFacadeBase } } : {}),
                },
                files: [...new Set([...manifest.files, coreFile])].sort(),
            };
        };

        const buildFrontend = jest.fn(async () => {
            buildStep += 1;
            if (buildStep === 1) {
                return { outputDir: bundleDir, manifest, rollupCache: { step: 1 } };
            }
            if (buildStep === 2) {
                return { outputDir: bundleDir, manifest: buildManifestForCore(nextCoreV2, true, '222222222222'), rollupCache: { step: 2 } };
            }
            return { outputDir: bundleDir, manifest: buildManifestForCore(nextCoreV3, true, '333333333333'), rollupCache: { step: 3 } };
        });

        const middleware = getWebpackServeMiddleware({
            publicDir,
            prebuiltBundleDir: null,
            isBundlingEnabled: () => true,
            buildFrontend,
            enableWatcher: true,
        });
        await middleware.runWebpackCompiler({ pruneCache: false });
        expect(buildFrontend).toHaveBeenCalledTimes(1);

        const { port } = await startTestServer(middleware, publicDir);

        // 1. Edit built-in JS (including adding a new module) and request virtual facade directly WITHOUT visiting GET /
        fs.writeFileSync(path.join(publicDir, 'scripts/newly-added.js'), 'export const fresh = 1;\n', 'utf8');
        await new Promise((resolve) => setTimeout(resolve, 150));

        // Unrelated API request must not trigger frontend rebuild
        const apiRes = await rawHttpGet(port, '/api/health');
        expect(apiRes.status).toBe(200);
        expect(buildFrontend).toHaveBeenCalledTimes(1);

        // Newly added facade path rebuilds first and serves the fresh virtual facade instead of raw static source
        const newFacadeRes = await rawHttpGet(port, '/scripts/newly-added.js');
        expect(newFacadeRes.status).toBe(200);
        expect(buildFrontend).toHaveBeenCalledTimes(2);
        expect(newFacadeRes.body).toContain(nextCoreV2);
        expect(newFacadeRes.body).toContain('__m9_fresh as fresh');

        const updatedScriptFacade = await rawHttpGet(port, '/script.js');
        expect(updatedScriptFacade.status).toBe(200);
        expect(updatedScriptFacade.body).toContain(nextCoreV2);
        expect(updatedScriptFacade.body).toContain('__m0_added as added');
        expect(buildFrontend).toHaveBeenCalledTimes(2);

        // 2. Edit again and hit /login directly WITHOUT visiting GET / — must refresh active manifest
        fs.writeFileSync(path.join(publicDir, 'style.css'), 'body { color: #333; }\n', 'utf8');
        await new Promise((resolve) => setTimeout(resolve, 150));

        const loginRes = await rawHttpGet(port, '/login');
        expect(loginRes.status).toBe(200);
        expect(buildFrontend).toHaveBeenCalledTimes(3);

        // New bundle chunk from step 3 is immediately available in allowedAssetFiles
        const chunkV3Res = await rawHttpGet(port, `/_assets/${nextCoreV3}`);
        expect(chunkV3Res.status).toBe(200);
        expect(chunkV3Res.body).toContain('["v3"]');
    });
});
