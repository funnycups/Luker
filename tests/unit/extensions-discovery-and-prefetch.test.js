/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { TextDecoder, TextEncoder } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };

process.env.SILLYTAVERN_GIT_BACKEND = 'auto';
process.env.SILLYTAVERN_EXTENSIONS_ENABLED = 'true';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const originalCwd = process.cwd();

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'handleBeforeUnload',
    'isChatTransitionInProgress',
    'isRunningInLukerAndroidApp',
    'isRunningInLukerHarmonyApp',
    'listPresetDocuments',
    'maybeApplyCharacterBoundPreset',
    'readPresetDocument',
    'registerStartupOnboardingPrompt',
    'shouldWarnBeforeUnload',
    'syncAfterBatchLorebooksMutated',
    'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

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

async function loadRealExtensionsRuntime({ virtualModules = {}, locale = 'zh-cn', saveSettings = undefined } = {}) {
    jest.resetModules();
    localStorage.setItem('language', locale);

    function fakeJQuery(target) {
        if (typeof target === 'function') {
            return undefined;
        }
        const api = {
            length: 0,
            children: () => ({ filter: () => ({ length: 0 }) }),
            toggle: () => api,
            prop: () => api,
            attr: () => '',
            toggleClass: () => api,
            addClass: () => api,
            removeClass: () => api,
            val: () => api,
            text: () => api,
            empty: () => api,
            append: () => api,
            show: () => api,
            hide: () => api,
            on: () => api,
            off: () => api,
            each: () => api,
            find: () => api,
        };
        return api;
    }
    fakeJQuery.fn = {};
    fakeJQuery.escapeSelector = (s) => String(s ?? '');
    globalThis.$ = fakeJQuery;
    globalThis.jQuery = fakeJQuery;

    jest.unstable_mockModule('fflate', () => require('fflate'));
    jest.unstable_mockModule('../../public/script.js', () => ({
        ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
        eventSource: { emit: async () => {}, on: () => {}, off: () => {}, once: () => {}, makeFirst: () => {} },
        event_types: {
            EXTENSIONS_FIRST_LOAD: 'extensions_first_load',
            EXTENSION_SETTINGS_LOADED: 'extension_settings_loaded',
        },
        saveSettings: saveSettings ?? (async () => ({ ok: true })),
        saveSettingsDebounced: () => {},
        getRequestHeaders: () => ({}),
        animation_duration: 0,
        EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
        CONNECT_API_MAP: {},
        characters: [],
        chat: [],
        chat_metadata: {},
        extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        extension_prompts: {},
        main_api: 'openai',
        max_context: 4096,
        online_status: 'no_connection',
        buildObjectPatchOperationsAsync: async () => [],
        buildObjectPatchOperations: () => [],
        cloneAsJsonWire: (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v))),
    }));

    for (const [specifier, factory] of Object.entries(virtualModules)) {
        let cachedPromise = null;
        const memoizedFactory = () => {
            if (!cachedPromise) {
                cachedPromise = Promise.resolve().then(() => factory());
            }
            return cachedPromise;
        };
        const aliases = new Set([specifier]);
        try {
            const parsed = new URL(specifier);
            aliases.add(path.join(REPO_ROOT, 'public', parsed.pathname));
            if (!parsed.pathname.startsWith('/scripts/')) {
                aliases.add(parsed.pathname);
            }
        } catch {
            // Non-URL specifier
        }
        for (const alias of aliases) {
            jest.mock(alias, () => ({}), { virtual: true });
            jest.unstable_mockModule(alias, memoizedFactory, { virtual: true });
        }
    }

    const trackedIntervals = [];
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...args) => {
        const handle = realSetInterval(...args);
        trackedIntervals.push(handle);
        return handle;
    };

    await import('../../public/scripts/RossAscends-mods.js');
    const i18nMod = await import('../../public/scripts/i18n.js');
    const { startupDiagnostics } = await import('../../public/scripts/lib/startup-diagnostics.js');
    const extensionsMod = await import('../../public/scripts/extensions.js');

    globalThis.setInterval = realSetInterval;

    return {
        namespace: extensionsMod,
        i18nMod,
        startupDiagnostics,
        jQuery: fakeJQuery,
        cleanup() {
            for (const handle of trackedIntervals) {
                handle?.unref?.();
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
        instance = await loadRealExtensionsRuntime();

        await instance.namespace.bootstrapExtensions({ enableAutoUpdate: false, versionChanged: false });

        expect(fetchedUrls).toEqual([
            '/api/extensions/discover?includeManifests=true',
            '/scripts/extensions/third-party/omitted/manifest.json',
        ]);
        expect(instance.namespace.extensionNames).toEqual(['alpha', 'third-party/omitted']);
        expect(instance.startupDiagnostics.getSnapshot().extensions).toMatchObject({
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

        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'log').mockImplementation(() => {});

        instance = await loadRealExtensionsRuntime({
            virtualModules: {
                'http://localhost/scripts/extensions/regex/index.js': async () => {
                    events.push('import:http://localhost/scripts/extensions/regex/index.js');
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
                },
                'http://localhost/scripts/extensions/quick-reply/index.js': async () => {
                    events.push('import:http://localhost/scripts/extensions/quick-reply/index.js');
                    return {
                        onActivate: () => {
                            events.push('activate:wave1');
                        },
                    };
                },
            },
        });

        // Prime real i18n locale table so addLocaleData records translations sequentially
        globalThis.fetch = jest.fn(async (url) => {
            const u = String(url);
            if (u.endsWith('/locales/lang.json')) {
                return makeJsonResponse([{ lang: 'zh-cn', display: '中文' }]);
            }
            return makeJsonResponse({});
        });
        await instance.i18nMod.initLocales();

        globalThis.fetch = jest.fn(async (url) => {
            const urlStr = String(url);
            fetchedUrls.push(urlStr);
            if (urlStr === '/api/extensions/discover?includeManifests=true') {
                return makeJsonResponse([
                    {
                        type: 'system',
                        name: 'regex',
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
                        name: 'quick-reply',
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
            if (urlStr === '/scripts/extensions/regex/i18n/zh-cn.json') {
                events.push('fetch-locale:wave0');
                return makeJsonResponse({ wave0_key: '你好0' });
            }
            if (urlStr === '/scripts/extensions/quick-reply/i18n/zh-cn.json') {
                events.push('fetch-locale:wave1');
                return wave1LocaleDeferred.promise;
            }
            throw new Error(`Unexpected fetch: ${urlStr}`);
        });

        const originalAppendHead = document.head.appendChild.bind(document.head);
        jest.spyOn(document.head, 'appendChild').mockImplementation((el) => {
            const appended = originalAppendHead(el);
            if (el.tagName === 'LINK' && el.rel === 'stylesheet') {
                events.push(`stylesheet:${el.getAttribute('href')}`);
                queueMicrotask(() => el.onload?.({ target: el }));
            }
            return appended;
        });

        instance.namespace.extension_settings.disabledExtensions = ['disabled-ext'];
        const bootstrapPromise = instance.namespace.bootstrapExtensions({
            enableAutoUpdate: false,
            versionChanged: false,
        });

        try {
            await wave0ImportStarted.promise;

            const modulePreloads = [...document.head.querySelectorAll('link[rel="modulepreload"]')]
                .map(el => el.getAttribute('href'));
            const stylePreloads = [...document.head.querySelectorAll('link[rel="preload"][as="style"]')]
                .map(el => el.getAttribute('href'));

            expect(modulePreloads).toEqual([
                '/scripts/extensions/regex/index.js',
                '/scripts/extensions/quick-reply/index.js',
            ]);
            expect(stylePreloads).toEqual([
                '/scripts/extensions/regex/style.css',
                '/scripts/extensions/quick-reply/style.css',
            ]);
            expect(fetchedUrls).toContain('/scripts/extensions/regex/i18n/zh-cn.json');
            expect(fetchedUrls).toContain('/scripts/extensions/quick-reply/i18n/zh-cn.json');

            for (const skipped of ['disabled-ext', 'missing-dep-ext', 'disabled-dep-ext', 'too-new-ext']) {
                expect(modulePreloads.some(href => href.includes(skipped))).toBe(false);
                expect(stylePreloads.some(href => href.includes(skipped))).toBe(false);
                expect(fetchedUrls.some(url => url.includes(skipped))).toBe(false);
            }

            for (const el of document.head.querySelectorAll('link[rel="preload"]')) {
                expect(el.dataset.extensionSrc).toBeUndefined();
            }

            expect(events).toContain('fetch-locale:wave0');
            expect(events).toContain('fetch-locale:wave1');
            expect(events.some(e => e.includes('quick-reply') && e.startsWith('import:'))).toBe(false);
            expect(events.some(e => e.includes('quick-reply') && e.startsWith('stylesheet:'))).toBe(false);
            expect(instance.i18nMod.translate('wave0_key')).toBe('你好0');
            expect(instance.i18nMod.translate('wave1_key')).toBe('wave1_key');

            wave0ImportDeferred.resolve();
            await wave0HookStarted.promise;
            expect(events).toContain('activate:wave0:start');
            expect(events.some(e => e.includes('quick-reply') && e.startsWith('import:'))).toBe(false);

            wave0HookDeferred.resolve();
            wave1LocaleDeferred.resolve(makeJsonResponse({ wave1_key: '你好1' }));
            await bootstrapPromise;
        } finally {
            wave0ImportDeferred.resolve();
            wave0HookDeferred.resolve();
            wave1LocaleDeferred.resolve(makeJsonResponse({ wave1_key: '你好1' }));
            await bootstrapPromise;
        }

        const wave0ActivateEndIdx = events.indexOf('activate:wave0:end');
        const wave1StylesheetIdx = events.findIndex(e => e.startsWith('stylesheet:') && e.includes('quick-reply'));
        const wave1ImportIdx = events.findIndex(e => e.startsWith('import:') && e.includes('quick-reply'));
        const wave1ActivateIdx = events.indexOf('activate:wave1');

        expect(wave0ActivateEndIdx).toBeGreaterThan(-1);
        expect(wave1StylesheetIdx).toBeGreaterThan(wave0ActivateEndIdx);
        expect(wave1ImportIdx).toBeGreaterThan(wave0ActivateEndIdx);
        expect(wave1ActivateIdx).toBeGreaterThan(wave1ImportIdx);
        expect(instance.i18nMod.translate('wave0_key')).toBe('你好0');
        expect(instance.i18nMod.translate('wave1_key')).toBe('你好1');
        expect(fetchedUrls.filter(u => u === '/scripts/extensions/quick-reply/i18n/zh-cn.json')).toHaveLength(1);
    });

    test('uses bundled JS and asset base prefix for built-in extensions while keeping third-party URLs untouched', async () => {
        window.__LUKER_ASSET_BASE__ = '/_v/0123456789ab';
        window.__LUKER_EXT_BUNDLES__ = {
            'builtin-bundled': '/_assets/ext.builtin-bundled.abcdef123456.js',
            'third-party/my-plugin': '/_assets/ext.should-never-be-used.000000000000.js',
        };

        const fetchedUrls = [];
        const importedUrls = [];

        jest.spyOn(console, 'warn').mockImplementation(() => {});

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
        const originalAppendBody = document.body.appendChild.bind(document.body);
        jest.spyOn(document.body, 'appendChild').mockImplementation((el) => {
            const appended = originalAppendBody(el);
            if (el.tagName === 'SCRIPT' && el.id?.startsWith('luker-legacy-select2-')) {
                queueMicrotask(() => el.dispatchEvent(new Event('load')));
            }
            return appended;
        });

        instance = await loadRealExtensionsRuntime({
            virtualModules: {
                'http://localhost/_assets/ext.builtin-bundled.abcdef123456.js': () => {
                    importedUrls.push('http://localhost/_assets/ext.builtin-bundled.abcdef123456.js');
                    return { onActivate: () => {} };
                },
                'http://localhost/scripts/extensions/builtin-unbundled/main.js': () => {
                    importedUrls.push('http://localhost/scripts/extensions/builtin-unbundled/main.js');
                    return { onActivate: () => {} };
                },
                'http://localhost/scripts/extensions/third-party/my-plugin/index.js': () => {
                    importedUrls.push('http://localhost/scripts/extensions/third-party/my-plugin/index.js');
                    return { onActivate: () => {} };
                },
                'http://localhost/_assets/ext.should-never-be-used.000000000000.js': () => {
                    importedUrls.push('http://localhost/_assets/ext.should-never-be-used.000000000000.js');
                    return { onActivate: () => {} };
                },
            },
        });

        await instance.namespace.bootstrapExtensions({ enableAutoUpdate: false, versionChanged: false });

        const modulePreloads = [...document.head.querySelectorAll('link[rel="modulepreload"]')]
            .map(el => el.getAttribute('href'));
        const stylePreloads = [...document.head.querySelectorAll('link[rel="preload"][as="style"]')]
            .map(el => el.getAttribute('href'));
        const stylesheets = [...document.head.querySelectorAll('link[rel="stylesheet"]')]
            .filter(el => !el.id?.startsWith('luker-legacy-select2-'))
            .map(el => el.getAttribute('href'));
        const markers = [...document.body.querySelectorAll('script[type="application/x-luker-extension-marker"]')].map(el => ({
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

    test('skips Select2 loading when only built-in extensions are active and awaits ensureLegacySelect2Loaded before evaluating any third-party extension', async () => {
        // Case 1: Only built-in extensions enabled (third-party disabled) -> 0 Select2 script/stylesheet tags injected
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/extensions/discover?includeManifests=true') {
                return makeJsonResponse([
                    {
                        type: 'system',
                        name: 'memory',
                        manifest: { display_name: 'Memory', loading_order: 1, js: 'index.js' },
                    },
                    {
                        type: 'local',
                        name: 'third-party/disabled-plugin',
                        manifest: { display_name: 'Disabled Plugin', loading_order: 2, js: 'index.js' },
                    },
                ]);
            }
            return makeJsonResponse({});
        });

        instance = await loadRealExtensionsRuntime({
            virtualModules: {
                'http://localhost/scripts/extensions/memory/index.js': async () => ({}),
            },
        });
        expect(typeof instance.jQuery.fn.select2).toBe('function');
        expect(instance.jQuery.fn.select2.__lukerLazySelect2Stub).toBe(true);
        instance.namespace.extension_settings.disabledExtensions.push('third-party/disabled-plugin');
        await instance.namespace.bootstrapExtensions({ enableAutoUpdate: false, versionChanged: false });
        expect(document.getElementById('luker-legacy-select2-js')).toBeNull();
        expect(document.getElementById('luker-legacy-select2-css')).toBeNull();
        instance.cleanup();
        instance = null;

        // Case 2: Enabled third-party extension -> real Select2 classic scripts finish loading BEFORE third-party import() evaluates
        document.head.innerHTML = '';
        document.body.innerHTML = '';
        const select2Gate = createDeferred();
        const sequence = [];

        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/extensions/discover?includeManifests=true') {
                return makeJsonResponse([
                    {
                        type: 'local',
                        name: 'third-party/active-plugin',
                        manifest: {
                            display_name: 'Active Plugin',
                            loading_order: 5,
                            js: 'index.js',
                            hooks: { enable: 'onEnable' },
                        },
                    },
                ]);
            }
            return makeJsonResponse({});
        });

        const originalAppendBody = document.body.appendChild.bind(document.body);
        jest.spyOn(document.body, 'appendChild').mockImplementation((el) => {
            const appended = originalAppendBody(el);
            if (el.tagName === 'SCRIPT' && el.id === 'luker-legacy-select2-js') {
                sequence.push('select2:start');
                select2Gate.promise.then(() => {
                    el.dispatchEvent(new Event('load'));
                });
            } else if (el.tagName === 'SCRIPT' && el.id === 'luker-legacy-select2-placeholder-js') {
                queueMicrotask(() => {
                    sequence.push('select2:ready');
                    el.dispatchEvent(new Event('load'));
                });
            }
            return appended;
        });

        instance = await loadRealExtensionsRuntime({
            virtualModules: {
                'http://localhost/scripts/extensions/third-party/active-plugin/index.js': async () => {
                    sequence.push('import:http://localhost/scripts/extensions/third-party/active-plugin/index.js');
                    return { onEnable: () => { sequence.push('hook:enable'); } };
                },
            },
        });

        const bootPromise = instance.namespace.bootstrapExtensions({ enableAutoUpdate: false, versionChanged: false });
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(sequence).toEqual(['select2:start']);

        select2Gate.resolve();
        await bootPromise;
        expect(sequence).toEqual([
            'select2:start',
            'select2:ready',
            'import:http://localhost/scripts/extensions/third-party/active-plugin/index.js',
        ]);
    });

    test('disableExtension and enableExtension deduplicate disabledExtensions and roll back on saveSettings failure', async () => {
        let saveOk = false;
        instance = await loadRealExtensionsRuntime({
            saveSettings: async () => ({ ok: saveOk }),
        });

        instance.namespace.extension_settings.disabledExtensions = [];

        // Failed save rolls back disabledExtensions mutation
        await instance.namespace.disableExtension('memory-graph', false);
        expect(instance.namespace.extension_settings.disabledExtensions).toEqual([]);

        // Successful save deduplicates repeated disableExtension calls
        saveOk = true;
        await instance.namespace.disableExtension('memory-graph', false);
        await instance.namespace.disableExtension('memory-graph', false);
        expect(instance.namespace.extension_settings.disabledExtensions).toEqual(['memory-graph']);

        // Failed enable save rolls back removal from disabledExtensions
        saveOk = false;
        await instance.namespace.enableExtension('memory-graph', false);
        expect(instance.namespace.extension_settings.disabledExtensions).toEqual(['memory-graph']);
    });
});
