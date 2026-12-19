/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

process.env.SILLYTAVERN_GIT_BACKEND = 'auto';
process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'true';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const originalCwd = process.cwd();

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeJsonResponse(body, status = 200, statusText = 'OK') {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText,
        json: async () => body,
    };
}

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                try {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    resolve({ status: res.statusCode, body });
                } catch (err) {
                    reject(err);
                }
            });
        }).on('error', reject);
    });
}

describe('GET /api/extensions/discover includeManifests', () => {
    /** @type {import('node:http').Server} */
    let server;
    let baseUrl;
    let userExtensionsDir;
    let globalExtensionsDir;
    let originalGlobalExtensionsDir;
    let warnSpy;

    beforeAll(async () => {
        process.chdir(REPO_ROOT);
        userExtensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-user-'));
        globalExtensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-ext-global-'));

        fs.mkdirSync(path.join(userExtensionsDir, 'Valid-Local'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Valid-Local', 'manifest.json'),
            JSON.stringify({ display_name: 'Valid Local', loading_order: 5, js: 'index.js' }),
        );

        fs.mkdirSync(path.join(userExtensionsDir, 'Broken-Json'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Broken-Json', 'manifest.json'),
            '{ invalid json',
        );

        fs.mkdirSync(path.join(userExtensionsDir, 'Array-Manifest'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Array-Manifest', 'manifest.json'),
            '[]',
        );

        fs.mkdirSync(path.join(userExtensionsDir, 'Shared-Name'));
        fs.writeFileSync(
            path.join(userExtensionsDir, 'Shared-Name', 'manifest.json'),
            JSON.stringify({ display_name: 'From Local' }),
        );

        fs.mkdirSync(path.join(globalExtensionsDir, 'Shared-Name'));
        fs.writeFileSync(
            path.join(globalExtensionsDir, 'Shared-Name', 'manifest.json'),
            JSON.stringify({ display_name: 'From Global' }),
        );

        fs.mkdirSync(path.join(globalExtensionsDir, 'Valid-Global'));
        fs.writeFileSync(
            path.join(globalExtensionsDir, 'Valid-Global', 'manifest.json'),
            JSON.stringify({ display_name: 'Valid Global' }),
        );

        const constants = await import('../../src/constants.js');
        originalGlobalExtensionsDir = constants.PUBLIC_DIRECTORIES.globalExtensions;
        constants.setGlobalExtensionsDirectory(globalExtensionsDir);

        const { default: express } = await import('express');
        const { router } = await import('../../src/endpoints/extensions.js');
        const app = express();
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'test-user' },
                directories: { extensions: userExtensionsDir },
            };
            next();
        });
        app.use(router);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    afterAll(async () => {
        if (server) {
            server.closeAllConnections?.();
            await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
        }
        const constants = await import('../../src/constants.js');
        constants.setGlobalExtensionsDirectory(originalGlobalExtensionsDir);
        fs.rmSync(userExtensionsDir, { recursive: true, force: true });
        fs.rmSync(globalExtensionsDir, { recursive: true, force: true });
        process.chdir(originalCwd);
    });

    test('returns legacy [{ type, name }] without manifest key when query param is omitted', async () => {
        const response = await httpGetJson(`${baseUrl}/discover`);
        expect(response.status).toBe(200);
        const extensions = response.body;
        const local = extensions.find(x => x.name === 'third-party/Valid-Local');
        expect(local).toEqual({ type: 'local', name: 'third-party/Valid-Local' });
        for (const entry of extensions) {
            expect(Object.hasOwn(entry, 'manifest')).toBe(false);
        }
    });

    test('inlines parsed manifests, prioritizes local over global, and returns null with warning for malformed JSON or non-objects', async () => {
        const response = await httpGetJson(`${baseUrl}/discover?includeManifests=true`);
        expect(response.status).toBe(200);
        const extensions = response.body;

        const local = extensions.find(x => x.name === 'third-party/Valid-Local');
        expect(local).toEqual({
            type: 'local',
            name: 'third-party/Valid-Local',
            manifest: { display_name: 'Valid Local', loading_order: 5, js: 'index.js' },
        });

        const globalExt = extensions.find(x => x.name === 'third-party/Valid-Global');
        expect(globalExt).toEqual({
            type: 'global',
            name: 'third-party/Valid-Global',
            manifest: { display_name: 'Valid Global' },
        });

        const overridden = extensions.filter(x => x.name === 'third-party/Shared-Name');
        expect(overridden).toEqual([
            {
                type: 'local',
                name: 'third-party/Shared-Name',
                manifest: { display_name: 'From Local' },
            },
        ]);

        const broken = extensions.find(x => x.name === 'third-party/Broken-Json');
        expect(broken).toEqual({
            type: 'local',
            name: 'third-party/Broken-Json',
            manifest: null,
        });

        const arrayManifest = extensions.find(x => x.name === 'third-party/Array-Manifest');
        expect(arrayManifest).toEqual({
            type: 'local',
            name: 'third-party/Array-Manifest',
            manifest: null,
        });

        expect(warnSpy).toHaveBeenCalled();
    });
});

async function loadExtensionsModuleInVm({ dynamicImportHandler, locale = 'zh-cn' }) {
    const extensionLoadingCode = fs.readFileSync(
        path.join(REPO_ROOT, 'public/scripts/lib/extension-loading.js'),
        'utf8',
    );
    const concurrentMapCode = fs.readFileSync(
        path.join(REPO_ROOT, 'public/scripts/util/concurrent-map.js'),
        'utf8',
    );
    const extensionsCode = fs.readFileSync(
        path.join(REPO_ROOT, 'public/scripts/extensions.js'),
        'utf8',
    );

    const localeCalls = [];
    const diagnostics = {
        discovery: null,
        started: [],
        done: [],
        skipped: [],
        failed: [],
    };
    const trackedIntervals = [];
    const fakeJQuery = () => ({
        children: () => ({ filter: () => ({ length: 0 }) }),
        toggle: () => fakeJQuery(),
        prop: () => fakeJQuery(),
        toggleClass: () => fakeJQuery(),
    });

    const vmContext = vm.createContext({
        window,
        document,
        location: window.location,
        console,
        AbortController,
        fetch: (...args) => globalThis.fetch(...args),
        URL,
        CSS: { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_') },
        Element: window.Element,
        Event: window.Event,
        Promise,
        Map,
        Set,
        Object,
        Array,
        String,
        Number,
        Boolean,
        JSON,
        RegExp,
        Error,
        setTimeout,
        clearTimeout,
        setInterval: (...args) => {
            const handle = setInterval(...args);
            trackedIntervals.push(handle);
            return handle;
        },
        clearInterval,
        structuredClone: (value) => JSON.parse(JSON.stringify(value)),
        $: fakeJQuery,
        jQuery: fakeJQuery,
        get __LUKER_ASSET_BASE__() {
            return window.__LUKER_ASSET_BASE__;
        },
        get __LUKER_EXT_BUNDLES__() {
            return window.__LUKER_EXT_BUNDLES__;
        },
    });

    const moduleCache = new Map();
    const createSynthetic = (identifier, exportsMap) => {
        const keys = Object.keys(exportsMap);
        const mod = new vm.SyntheticModule(
            keys,
            function () {
                for (const key of keys) {
                    this.setExport(key, exportsMap[key]);
                }
            },
            { context: vmContext, identifier },
        );
        moduleCache.set(identifier, mod);
        return mod;
    };

    const syntheticExports = {
        '../lib.js': { Popper: { createPopper: () => ({ update: () => {} }) } },
        '../script.js': {
            eventSource: { emit: async () => {}, on: () => {} },
            event_types: {
                EXTENSIONS_FIRST_LOAD: 'extensions_first_load',
                EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
            },
            saveSettings: async () => ({ ok: true }),
            saveSettingsDebounced: () => {},
            getRequestHeaders: () => ({}),
            animation_duration: 0,
            EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
            buildObjectPatchOperationsAsync: async () => [],
            buildObjectPatchOperations: () => [],
            cloneAsJsonWire: (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v))),
        },
        './popup.js': {
            POPUP_RESULT: {},
            POPUP_TYPE: {},
            Popup: class {},
            callGenericPopup: async () => null,
        },
        './templates.js': {
            renderTemplate: () => '',
            renderTemplateAsync: async () => '',
        },
        './utils.js': {
            delay: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
            deleteValueByPath: () => {},
            equalsIgnoreCaseAndAccents: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
            escapeHtml: (s) => String(s),
            isSubsetOf: (superset, subset) => subset.every(item => superset.includes(item)),
            sanitizeSelector: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_'),
            setValueByPath: () => {},
            versionCompare: (current, required) => {
                const parse = (v) => String(v).split('.').map(n => Number.parseInt(n, 10) || 0);
                const a = parse(current);
                const b = parse(required);
                for (let i = 0; i < Math.max(a.length, b.length); i++) {
                    if ((a[i] || 0) !== (b[i] || 0)) {
                        return (a[i] || 0) > (b[i] || 0);
                    }
                }
                return true;
            },
        },
        './st-context.js': { getContext: () => ({}) },
        './user.js': { isAdmin: () => true },
        './i18n.js': {
            addLocaleData: (loc, data) => localeCalls.push({ loc, data }),
            getCurrentLocale: () => locale,
            t: (strings, ...values) => strings.reduce((acc, str, i) => acc + str + (values[i] ?? ''), ''),
        },
        './constants.js': { debounce_timeout: { relaxed: 0 } },
        './util/AccountStorage.js': { accountStorage: {} },
        './util/SimpleMutex.js': { SimpleMutex: class {} },
        './lib/state-errors.js': {
            STATE_ERROR_REASONS: {},
            makeStateError: () => ({}),
            makeStateOk: () => ({}),
        },
        './state-resource.js': {
            invalidateStateResources: () => {},
            readStateEnvelope: async () => ({}),
        },
        './lib/transient-session.js': { transientSessionHeaders: () => ({}) },
        './lib/state-errors-format.js': {
            formatHttpErrorHint: () => '',
            formatTransportErrorHint: () => '',
            formatConflictHint: () => '',
            formatValidationArgsHint: () => '',
        },
        './lib/extension-field-writer.js': {
            UNSET_VALUE: Symbol('unset'),
            createExtensionFieldWriter: () => ({
                writeExtensionField: async () => true,
                writeExtensionFieldBulk: async () => true,
            }),
        },
        './lib/startup-diagnostics.js': {
            startupDiagnostics: {
                recordExtensionDiscovery: (info) => { diagnostics.discovery = info; },
                setExtensionAutoUpdateStatus: () => {},
                extensionStart: (name, order) => diagnostics.started.push({ name, order }),
                extensionStep: () => {},
                extensionDone: (name) => diagnostics.done.push(name),
                extensionSkipped: (name, order, reason) => diagnostics.skipped.push({ name, order, reason }),
                extensionFailed: (name, err) => diagnostics.failed.push({ name, err }),
                markExtensionsActivated: () => {},
                markExtensionSettingsLoaded: () => {},
            },
        },
    };

    const sourceModules = {
        './lib/extension-loading.js': extensionLoadingCode,
        './util/concurrent-map.js': concurrentMapCode,
    };

    const importModuleDynamically = async (specifier) => {
        const exportsObj = await dynamicImportHandler(specifier);
        const mod = createSynthetic(`dynamic:${specifier}:${Math.random()}`, exportsObj || {});
        await mod.link(() => {
            throw new Error('Unexpected link in dynamic module');
        });
        await mod.evaluate();
        return mod;
    };

    const extensionsModule = new vm.SourceTextModule(extensionsCode, {
        context: vmContext,
        identifier: 'public/scripts/extensions.js',
        importModuleDynamically,
    });

    await extensionsModule.link(async (specifier) => {
        if (moduleCache.has(specifier)) {
            return moduleCache.get(specifier);
        }
        if (Object.hasOwn(sourceModules, specifier)) {
            const mod = new vm.SourceTextModule(sourceModules[specifier], {
                context: vmContext,
                identifier: specifier,
            });
            moduleCache.set(specifier, mod);
            return mod;
        }
        if (Object.hasOwn(syntheticExports, specifier)) {
            return createSynthetic(specifier, syntheticExports[specifier]);
        }
        throw new Error(`Unhandled specifier in test linker: ${specifier}`);
    });

    await extensionsModule.evaluate();

    return {
        namespace: extensionsModule.namespace,
        localeCalls,
        diagnostics,
        cleanup() {
            for (const handle of trackedIntervals) {
                clearInterval(handle);
            }
        },
    };
}

describe('extensions.js inline discovery, parallel prefetch, wave order, and bundle URLs', () => {
    let origFetch;
    let instance;

    beforeEach(() => {
        origFetch = globalThis.fetch;
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        delete window.__LUKER_ASSET_BASE__;
        delete window.__LUKER_EXT_BUNDLES__;
    });

    afterEach(() => {
        instance?.cleanup();
        instance = null;
        globalThis.fetch = origFetch;
        delete window.__LUKER_ASSET_BASE__;
        delete window.__LUKER_EXT_BUNDLES__;
        jest.restoreAllMocks();
    });

    test('hydrates inline manifests, falls back only when omitted, and skips redundant fetches for manifest: null', async () => {
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            if (url === '/api/extensions/discover?includeManifests=true') {
                return makeJsonResponse([
                    {
                        type: 'system',
                        name: 'alpha',
                        manifest: { display_name: 'Alpha' },
                    },
                    {
                        type: 'local',
                        name: 'third-party/omitted',
                    },
                    {
                        type: 'local',
                        name: 'third-party/broken',
                        manifest: null,
                    },
                ]);
            }
            if (url === '/scripts/extensions/third-party/omitted/manifest.json') {
                return makeJsonResponse({ display_name: 'Omitted' });
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        jest.spyOn(console, 'warn').mockImplementation(() => {});
        instance = await loadExtensionsModuleInVm({
            dynamicImportHandler: async () => ({}),
        });

        await instance.namespace.bootstrapExtensions({ enableAutoUpdate: false, versionChanged: false });

        expect(fetchedUrls).toEqual([
            '/api/extensions/discover?includeManifests=true',
            '/scripts/extensions/third-party/omitted/manifest.json',
        ]);
        expect(instance.namespace.extensionNames).toEqual(['alpha', 'third-party/omitted']);
        expect(instance.diagnostics.discovery).toEqual({
            discoveredCount: 3,
            manifestCount: 2,
            missingManifests: ['third-party/broken'],
        });
    });

    test('prefetches all eligible extensions before wave 0 finishes while executing waves strictly in loading_order and skipping ineligible ones', async () => {
        const wave0ImportStarted = createDeferred();
        const wave0ImportDeferred = createDeferred();
        const wave0HookStarted = createDeferred();
        const wave0HookDeferred = createDeferred();
        const wave1LocaleDeferred = createDeferred();
        const events = [];
        const fetchedUrls = [];

        globalThis.fetch = jest.fn(async (url) => {
            const urlStr = String(url);
            fetchedUrls.push(urlStr);
            if (urlStr === '/api/extensions/discover?includeManifests=true') {
                return makeJsonResponse([
                    {
                        type: 'system',
                        name: 'wave0',
                        manifest: {
                            display_name: 'Wave 0',
                            loading_order: 1,
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                            hooks: { activate: 'onActivate' },
                        },
                    },
                    {
                        type: 'system',
                        name: 'wave1',
                        manifest: {
                            display_name: 'Wave 1',
                            loading_order: 10,
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                            hooks: { activate: 'onActivate' },
                        },
                    },
                    {
                        type: 'system',
                        name: 'disabled-ext',
                        manifest: {
                            display_name: 'Disabled',
                            loading_order: 20,
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                        },
                    },
                    {
                        type: 'system',
                        name: 'missing-dep-ext',
                        manifest: {
                            display_name: 'Missing Dep',
                            loading_order: 20,
                            dependencies: ['nonexistent-ext'],
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                        },
                    },
                    {
                        type: 'system',
                        name: 'disabled-dep-ext',
                        manifest: {
                            display_name: 'Disabled Dep',
                            loading_order: 20,
                            dependencies: ['disabled-ext'],
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                        },
                    },
                    {
                        type: 'system',
                        name: 'too-new-ext',
                        manifest: {
                            display_name: 'Too New',
                            loading_order: 20,
                            minimum_client_version: '9.0.0',
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                        },
                    },
                ]);
            }
            if (urlStr === '/scripts/extensions/wave0/i18n/zh-cn.json') {
                events.push('fetch-locale:wave0');
                return makeJsonResponse({ hello: '你好0' });
            }
            if (urlStr === '/scripts/extensions/wave1/i18n/zh-cn.json') {
                events.push('fetch-locale:wave1');
                return wave1LocaleDeferred.promise;
            }
            throw new Error(`Unexpected fetch: ${urlStr}`);
        });

        jest.spyOn(console, 'warn').mockImplementation(() => {});

        const originalAppendHead = document.head.appendChild.bind(document.head);
        jest.spyOn(document.head, 'appendChild').mockImplementation((el) => {
            const appended = originalAppendHead(el);
            if (el.tagName === 'LINK' && el.rel === 'stylesheet') {
                events.push(`stylesheet:${el.getAttribute('href')}`);
                queueMicrotask(() => el.onload?.({ target: el }));
            }
            return appended;
        });

        instance = await loadExtensionsModuleInVm({
            dynamicImportHandler: async (specifier) => {
                events.push(`import:${specifier}`);
                if (specifier.endsWith('/scripts/extensions/wave0/index.js')) {
                    wave0ImportStarted.resolve();
                    await wave0ImportDeferred.promise;
                    return {
                        onActivate: () => {
                            events.push('activate:wave0:start');
                            wave0HookStarted.resolve();
                            return wave0HookDeferred.promise.then(() => {
                                events.push('activate:wave0:end');
                            });
                        },
                    };
                }
                if (specifier.endsWith('/scripts/extensions/wave1/index.js')) {
                    return {
                        onActivate: () => {
                            events.push('activate:wave1');
                        },
                    };
                }
                throw new Error(`Unexpected import: ${specifier}`);
            },
        });

        instance.namespace.extension_settings.disabledExtensions = ['disabled-ext'];
        const bootstrapPromise = instance.namespace.bootstrapExtensions({
            enableAutoUpdate: false,
            versionChanged: false,
        });

        try {
            // Deterministically wait until wave 0 has entered its dynamic import
            await wave0ImportStarted.promise;

            const modulePreloads = [...document.head.querySelectorAll('link[rel="modulepreload"]')]
                .map(el => el.getAttribute('href'));
            const stylePreloads = [...document.head.querySelectorAll('link[rel="preload"][as="style"]')]
                .map(el => el.getAttribute('href'));

            // All eligible extensions (wave0 + wave1) are prefetched before wave0 finishes
            expect(modulePreloads).toEqual([
                '/scripts/extensions/wave0/index.js',
                '/scripts/extensions/wave1/index.js',
            ]);
            expect(stylePreloads).toEqual([
                '/scripts/extensions/wave0/style.css',
                '/scripts/extensions/wave1/style.css',
            ]);
            expect(fetchedUrls).toContain('/scripts/extensions/wave0/i18n/zh-cn.json');
            expect(fetchedUrls).toContain('/scripts/extensions/wave1/i18n/zh-cn.json');

            // Disabled and unsatisfied extensions are excluded from prefetch
            for (const skipped of ['disabled-ext', 'missing-dep-ext', 'disabled-dep-ext', 'too-new-ext']) {
                expect(modulePreloads.some(href => href.includes(skipped))).toBe(false);
                expect(stylePreloads.some(href => href.includes(skipped))).toBe(false);
                expect(fetchedUrls.some(url => url.includes(skipped))).toBe(false);
            }

            // Preload links must not carry data-extension-src so stylesheet loading is not skipped
            for (const el of document.head.querySelectorAll('link[rel="preload"]')) {
                expect(el.dataset.extensionSrc).toBeUndefined();
            }

            // Wave 1 side effects must NOT run before wave 0 settles
            expect(events).toContain('fetch-locale:wave0');
            expect(events).toContain('fetch-locale:wave1');
            expect(events.some(e => e.includes('wave1') && e.startsWith('import:'))).toBe(false);
            expect(events.some(e => e.includes('wave1') && e.startsWith('stylesheet:'))).toBe(false);
            expect(instance.localeCalls.map(c => c.data.hello)).toEqual(['你好0']);

            // Finish wave 0 import, keep wave 0 activate hook pending -> wave 1 still waits
            wave0ImportDeferred.resolve();
            await wave0HookStarted.promise;
            expect(events).toContain('activate:wave0:start');
            expect(events.some(e => e.includes('wave1') && e.startsWith('import:'))).toBe(false);

            // Now resolve wave 0 hook and wave 1 locale -> wave 1 finishes strictly afterwards
            wave0HookDeferred.resolve();
            wave1LocaleDeferred.resolve(makeJsonResponse({ hello: '你好1' }));
            await bootstrapPromise;
        } finally {
            wave0ImportDeferred.resolve();
            wave0HookDeferred.resolve();
            wave1LocaleDeferred.resolve(makeJsonResponse({ hello: '你好1' }));
            await bootstrapPromise;
        }

        const wave0ActivateEndIdx = events.indexOf('activate:wave0:end');
        const wave1StylesheetIdx = events.findIndex(e => e.startsWith('stylesheet:') && e.includes('wave1'));
        const wave1ImportIdx = events.findIndex(e => e.startsWith('import:') && e.includes('wave1'));
        const wave1ActivateIdx = events.indexOf('activate:wave1');

        expect(wave0ActivateEndIdx).toBeGreaterThan(-1);
        expect(wave1StylesheetIdx).toBeGreaterThan(wave0ActivateEndIdx);
        expect(wave1ImportIdx).toBeGreaterThan(wave0ActivateEndIdx);
        expect(wave1ActivateIdx).toBeGreaterThan(wave1ImportIdx);
        expect(instance.localeCalls.map(c => c.data.hello)).toEqual(['你好0', '你好1']);
        // Each locale file fetched exactly once (reused from prefetch map)
        expect(fetchedUrls.filter(u => u === '/scripts/extensions/wave1/i18n/zh-cn.json')).toHaveLength(1);
    });

    test('uses bundled JS and asset base prefix for built-in extensions while keeping third-party URLs untouched', async () => {
        window.__LUKER_ASSET_BASE__ = '/_v/0123456789ab';
        window.__LUKER_EXT_BUNDLES__ = {
            'builtin-bundled': '/_assets/ext.builtin-bundled.abcdef123456.js',
            'third-party/my-plugin': '/_assets/ext.should-never-be-used.000000000000.js',
        };

        const fetchedUrls = [];
        const importedUrls = [];

        globalThis.fetch = jest.fn(async (url) => {
            const urlStr = String(url);
            fetchedUrls.push(urlStr);
            if (urlStr === '/api/extensions/discover?includeManifests=true') {
                return makeJsonResponse([
                    {
                        type: 'system',
                        name: 'builtin-bundled',
                        manifest: {
                            display_name: 'Builtin Bundled',
                            loading_order: 1,
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                            hooks: { activate: 'onActivate' },
                        },
                    },
                    {
                        type: 'system',
                        name: 'builtin-unbundled',
                        manifest: {
                            display_name: 'Builtin Unbundled',
                            loading_order: 1,
                            js: 'main.js',
                        },
                    },
                    {
                        type: 'local',
                        name: 'third-party/my-plugin',
                        manifest: {
                            display_name: 'My Plugin',
                            loading_order: 1,
                            js: 'index.js',
                            css: 'style.css',
                            i18n: { 'zh-cn': 'i18n/zh-cn.json' },
                            hooks: { activate: 'onActivate' },
                        },
                    },
                ]);
            }
            return makeJsonResponse({ ok: true });
        });

        const originalAppendHead = document.head.appendChild.bind(document.head);
        jest.spyOn(document.head, 'appendChild').mockImplementation((el) => {
            const appended = originalAppendHead(el);
            if (el.tagName === 'LINK' && el.rel === 'stylesheet') {
                queueMicrotask(() => el.onload?.({ target: el }));
            }
            return appended;
        });

        instance = await loadExtensionsModuleInVm({
            dynamicImportHandler: async (specifier) => {
                importedUrls.push(specifier);
                return { onActivate: () => {} };
            },
        });

        await instance.namespace.bootstrapExtensions({ enableAutoUpdate: false, versionChanged: false });

        const modulePreloads = [...document.head.querySelectorAll('link[rel="modulepreload"]')]
            .map(el => el.getAttribute('href'));
        const stylePreloads = [...document.head.querySelectorAll('link[rel="preload"][as="style"]')]
            .map(el => el.getAttribute('href'));
        const stylesheets = [...document.head.querySelectorAll('link[rel="stylesheet"]')]
            .map(el => el.getAttribute('href'));
        const markers = [...document.body.querySelectorAll('script[type="module"]')].map(el => ({
            src: el.getAttribute('src'),
            extensionSrc: el.dataset.extensionSrc,
        }));

        expect(modulePreloads).toEqual([
            '/_assets/ext.builtin-bundled.abcdef123456.js',
            '/scripts/extensions/builtin-unbundled/main.js',
            '/scripts/extensions/third-party/my-plugin/index.js',
        ]);
        expect(stylePreloads).toEqual([
            '/_v/0123456789ab/scripts/extensions/builtin-bundled/style.css',
            '/scripts/extensions/third-party/my-plugin/style.css',
        ]);
        expect(stylesheets).toEqual([
            '/_v/0123456789ab/scripts/extensions/builtin-bundled/style.css',
            '/scripts/extensions/third-party/my-plugin/style.css',
        ]);
        expect(fetchedUrls).toContain('/_v/0123456789ab/scripts/extensions/builtin-bundled/i18n/zh-cn.json');
        expect(fetchedUrls).toContain('/scripts/extensions/third-party/my-plugin/i18n/zh-cn.json');
        expect(markers).toHaveLength(3);
        expect(markers).toEqual(expect.arrayContaining([
            {
                src: '/_assets/ext.builtin-bundled.abcdef123456.js',
                extensionSrc: '/scripts/extensions/builtin-bundled/index.js',
            },
            {
                src: '/scripts/extensions/builtin-unbundled/main.js',
                extensionSrc: '/scripts/extensions/builtin-unbundled/main.js',
            },
            {
                src: '/scripts/extensions/third-party/my-plugin/index.js',
                extensionSrc: '/scripts/extensions/third-party/my-plugin/index.js',
            },
        ]));
        expect(importedUrls).toContain('http://localhost/_assets/ext.builtin-bundled.abcdef123456.js');
        expect(importedUrls).toContain('http://localhost/scripts/extensions/builtin-unbundled/main.js');
        expect(importedUrls).toContain('http://localhost/scripts/extensions/third-party/my-plugin/index.js');
        expect(importedUrls.some(u => u.includes('should-never-be-used'))).toBe(false);
    });
});
