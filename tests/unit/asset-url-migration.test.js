/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const originalToastr = globalThis.toastr;
const originalJquery = globalThis.$;
const originalScrollTo = HTMLElement.prototype.scrollTo;

let assetUrlMod;
let libAssetUrlMod;
let templatesMod;
let i18nMod;
let SettingsUi;
let QuickReply;
let QuickReplySettings;
let QuickReplyConfig;
let QuickReplySet;

function createStubJquery() {
    const jq = (selector) => {
        const el = typeof selector === 'string'
            ? (document.querySelector(selector) || document.createElement('div'))
            : selector;
        const wrapper = {
            0: el,
            length: el ? 1 : 0,
            append: jest.fn(() => wrapper),
            val: jest.fn(() => wrapper),
            on: jest.fn(() => wrapper),
            each: jest.fn(() => wrapper),
            find: jest.fn(() => wrapper),
            get: jest.fn(() => el),
            sortable: jest.fn(() => wrapper),
        };
        return wrapper;
    };
    return jq;
}

function collectJsFiles(dir) {
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
        if (entry.isDirectory()) {
            if (rel === 'public/scripts/extensions/third-party') continue;
            if (rel === 'public/lib') continue;
            if (rel === 'public/scripts/extensions/tts/lib') continue;
            results.push(...collectJsFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            results.push(full);
        }
    }
    return results;
}

beforeAll(async () => {
    globalThis.$ = createStubJquery();
    if (typeof HTMLElement.prototype.scrollTo !== 'function') {
        HTMLElement.prototype.scrollTo = jest.fn();
    }
    globalThis.toastr = {
        error: jest.fn(),
        warning: jest.fn(),
        info: jest.fn(),
        success: jest.fn(),
    };
    localStorage.setItem('language', 'zh-cn');

    jest.unstable_mockModule('../../public/lib.js', () => ({
        default: {},
        lodash: {},
        Fuse: class {},
        DOMPurify: { sanitize: (html) => html },
        hljs: {},
        localforage: {},
        Handlebars: { compile: (src) => () => src },
        css: {},
        Bowser: { parse: () => ({ browser: {}, os: {}, platform: {} }) },
        DiffMatchPatch: class {},
        SVGInject: () => {},
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        moment: () => ({}),
        seedrandom: () => Math.random,
        Popper: {},
        droll: {},
        morphdom: jest.fn(),
        slideToggle: () => {},
        chalk: {},
        yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        chevrotain: {},
        gzipSync: () => new Uint8Array(),
        gzip: (_d, cb) => cb(null, new Uint8Array()),
        sha256: () => '',
        getReadability: async () => ({ Readability: null, isProbablyReaderable: () => false }),
        getDiff2Html: async () => () => '',
        initLibraryShims: () => {},
    }));
    jest.unstable_mockModule('../../public/script.js', () => ({
        chat_metadata: {},
        getRequestHeaders: () => ({}),
        saveSettingsDebounced: jest.fn(),
        substituteParams: (s) => s,
    }));
    jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
        extension_settings: {},
        saveMetadataDebounced: jest.fn(),
    }));
    jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
        registerDebugFunction: jest.fn(),
    }));
    jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
        updateSecretDisplay: jest.fn(),
    }));
    jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
        POPUP_RESULT: { AFFIRMATIVE: 1 },
        POPUP_TYPE: { TEXT: 1 },
        Popup: class {
            constructor() {}
            show() { return Promise.resolve(1); }
        },
    }));
    jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
        debounce: (fn) => fn,
        delay: async () => {},
        getSortableDelay: () => 0,
        showFontAwesomePicker: async () => null,
    }));
    jest.unstable_mockModule('../../public/scripts/extensions/quick-reply/index.js', () => ({
        log: jest.fn(),
        warn: jest.fn(),
        debounceAsync: (fn) => fn,
        quickReplyApi: {},
    }));
    jest.unstable_mockModule('../../public/scripts/lens-shared/behavior-summary.js', () => ({
        mountBehaviorSummary: () => ({ update: () => {}, destroy: () => {} }),
    }));
    jest.unstable_mockModule('../../public/scripts/extensions/quick-reply/src/behavior-summary-models.js', () => ({
        buildQuickReplyGlobalSummary: () => ({ rows: [], warnings: [] }),
        buildQuickReplySetSummary: () => ({ rows: [], warnings: [] }),
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands.js', () => ({
        executeSlashCommandsOnChatInput: jest.fn(async () => ''),
        executeSlashCommandsWithOptions: jest.fn(async () => ''),
        setSlashCommandAutoComplete: jest.fn(),
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandAbortController.js', () => ({
        SlashCommandAbortController: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandBreakPoint.js', () => ({
        SlashCommandBreakPoint: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
        SlashCommandClosure: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosureResult.js', () => ({
        SlashCommandClosureResult: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandDebugController.js', () => ({
        SlashCommandDebugController: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandExecutor.js', () => ({
        SlashCommandExecutor: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
        SlashCommandParser: class { static addCommandObject() {} },
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParserError.js', () => ({
        SlashCommandParserError: class extends Error {},
    }));
    jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandScope.js', () => ({
        SlashCommandScope: class {},
    }));
    jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => ({
        accountStorage: { getItem: () => null, setItem: () => {} },
    }));
    jest.unstable_mockModule('../../public/scripts/extensions/quick-reply/src/QuickReplyContextLink.js', () => ({
        QuickReplyContextLink: { from: (it) => it },
    }));
    jest.unstable_mockModule('../../public/scripts/extensions/quick-reply/src/ui/ctx/ContextMenu.js', () => ({
        ContextMenu: class {},
    }));

    assetUrlMod = await import('../../public/scripts/util/asset-url.js');
    libAssetUrlMod = await import('../../public/scripts/lib/asset-url.js');
    templatesMod = await import('../../public/scripts/templates.js');
    i18nMod = await import('../../public/scripts/i18n.js');
    ({ SettingsUi } = await import('../../public/scripts/extensions/quick-reply/src/ui/SettingsUi.js'));
    ({ QuickReply } = await import('../../public/scripts/extensions/quick-reply/src/QuickReply.js'));
    ({ QuickReplySettings } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySettings.js'));
    ({ QuickReplyConfig } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplyConfig.js'));
    ({ QuickReplySet } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySet.js'));
});

beforeEach(() => {
    delete globalThis.__LUKER_ASSET_BASE__;
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    jest.clearAllMocks();
});

afterEach(() => {
    delete globalThis.__LUKER_ASSET_BASE__;
    globalThis.fetch = originalFetch;
    globalThis.XMLHttpRequest = originalXhr;
});

afterAll(() => {
    globalThis.toastr = originalToastr;
    globalThis.$ = originalJquery;
    if (originalScrollTo === undefined) {
        delete HTMLElement.prototype.scrollTo;
    } else {
        HTMLElement.prototype.scrollTo = originalScrollTo;
    }
});

describe('asset-url helper', () => {
    test('util/asset-url.js re-exports the platform leaf module lib/asset-url.js', () => {
        expect(assetUrlMod.resolvePublicAssetUrl).toBe(libAssetUrlMod.resolvePublicAssetUrl);
        expect(assetUrlMod.isBuiltInImmutablePath).toBe(libAssetUrlMod.isBuiltInImmutablePath);
    });

    test('resolvePublicAssetUrl prefixes built-in paths only when __LUKER_ASSET_BASE__ is set', () => {
        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/scripts/workers/object-patch-worker.js');
        expect(assetUrlMod.resolvePublicAssetUrl('./scripts/workers/object-patch-worker.js'))
            .toBe('/scripts/workers/object-patch-worker.js');
        expect(assetUrlMod.resolvePublicAssetUrl('/scripts/workers/object-patch-worker.js'))
            .toBe('/scripts/workers/object-patch-worker.js');

        globalThis.__LUKER_ASSET_BASE__ = '/_v/abc123def456';
        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/_v/abc123def456/scripts/workers/object-patch-worker.js');
        expect(assetUrlMod.resolvePublicAssetUrl('/scripts/lens-shared/tokens.css?v=1#top'))
            .toBe('/_v/abc123def456/scripts/lens-shared/tokens.css?v=1#top');
        expect(assetUrlMod.resolvePublicAssetUrl('/_v/abc123def456/scripts/lens-shared/tokens.css'))
            .toBe('/_v/abc123def456/scripts/lens-shared/tokens.css');

        globalThis.__LUKER_ASSET_BASE__ = '/_v/abc123def456/';
        expect(assetUrlMod.resolvePublicAssetUrl('locales/lang.json'))
            .toBe('/_v/abc123def456/locales/lang.json');
    });

    test('resolvePublicAssetUrl honors document baseURI subpath when __LUKER_ASSET_BASE__ is unset', () => {
        const baseEl = document.createElement('base');
        baseEl.href = 'http://localhost/luker/';
        document.head.appendChild(baseEl);

        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/luker/scripts/workers/object-patch-worker.js');

        globalThis.__LUKER_ASSET_BASE__ = '/_v/abc123def456';
        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/_v/abc123def456/scripts/workers/object-patch-worker.js');
    });

    test('resolvePublicAssetUrl handles opaque document.baseURI values without throwing', () => {
        const originalDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'baseURI')
            ?? Object.getOwnPropertyDescriptor(document, 'baseURI');
        const ownsDescriptor = Object.prototype.hasOwnProperty.call(document, 'baseURI');
        try {
            for (const opaqueBase of ['about:blank', 'about:srcdoc', 'data:text/html,hi']) {
                Object.defineProperty(document, 'baseURI', {
                    configurable: true,
                    get: () => opaqueBase,
                });
                expect(assetUrlMod.resolvePublicAssetUrl('scripts/foo.css')).toBe('/scripts/foo.css');
            }
        } finally {
            if (ownsDescriptor && originalDescriptor) {
                Object.defineProperty(document, 'baseURI', originalDescriptor);
            } else {
                delete document.baseURI;
            }
        }
    });

    test('isBuiltInImmutablePath and resolvePublicAssetUrl never prefix third-party extensions, user.css, or external URLs', () => {
        globalThis.__LUKER_ASSET_BASE__ = '/_v/deadbeef0123';

        const excluded = [
            'scripts/extensions/third-party/my-ext/settings.html',
            '/scripts/extensions/third-party/my-ext/settings.html',
            'scripts/extensions/quick-reply/../third-party/my-ext/settings.html',
            '/scripts/extensions/third-party',
            '/scripts/extensions/Third-Party/my-ext/style.css',
            '/scripts/extensions/%74hird-party/my-ext/index.js',
            'css/user.css',
            '/css/user.css',
            '/css/user.css?rev=1',
            '/css/./user.css',
            '/css/%75ser.css',
            '/api/settings/get',
            '/user/images/avatar.png',
        ];
        for (const p of excluded) {
            expect(assetUrlMod.isBuiltInImmutablePath(p)).toBe(false);
            expect(assetUrlMod.resolvePublicAssetUrl(p).startsWith('/_v/')).toBe(false);
        }

        expect(assetUrlMod.resolvePublicAssetUrl('https://cdn.example.com/scripts/a.js'))
            .toBe('https://cdn.example.com/scripts/a.js');
        expect(assetUrlMod.resolvePublicAssetUrl('//cdn.example.com/css/a.css'))
            .toBe('//cdn.example.com/css/a.css');
        expect(assetUrlMod.isBuiltInImmutablePath('https://cdn.example.com/scripts/a.js')).toBe(false);
        expect(assetUrlMod.isBuiltInImmutablePath('')).toBe(false);

        const included = [
            '/scripts/templates/wandButton.html',
            'scripts/extensions/quick-reply/html/settings.html',
            '/scripts/extensions/third-party-helper/index.js',
            '/locales/lang.json',
            '/css/whats-new.css',
            '/css/user-settings.css',
            '/webfonts/fa-solid-900.woff2',
            '/lib/purify.min.js',
            '/img/ai4.png',
        ];
        for (const p of included) {
            expect(assetUrlMod.isBuiltInImmutablePath(p)).toBe(true);
        }
    });
});

describe('static repository check for import.meta.url', () => {
    test('zero built-in JS files under public/ contain new URL(..., import.meta.url)', () => {
        const files = collectJsFiles(path.join(REPO_ROOT, 'public'));
        const pattern = /new\s+URL\s*\([\s\S]{0,200}?import\.meta\.url/g;
        const hits = [];

        for (const file of files) {
            const src = fs.readFileSync(file, 'utf8');
            if (pattern.test(src)) {
                hits.push(path.relative(REPO_ROOT, file).replace(/\\/g, '/'));
            }
            pattern.lastIndex = 0;
        }

        expect(hits).toEqual([]);
    });
});

describe('templates, direct HTML fetches, and i18n asset URL routing', () => {
    test('templates.js prefixes built-in templates and leaves third-party templates unprefixed', async () => {
        const requestedUrls = [];
        globalThis.XMLHttpRequest = class MockXhr {
            constructor() {
                this.status = 200;
                this.statusText = 'OK';
                this.responseText = '<div>ok</div>';
                this.onload = null;
                this.onerror = null;
            }
            open(_method, url, asyncFlag) {
                requestedUrls.push({ url, asyncFlag });
            }
            send() {
                if (this.onload) {
                    this.onload();
                }
            }
        };

        globalThis.__LUKER_ASSET_BASE__ = '/_v/112233445566';
        await templatesMod.renderTemplateAsync('wandButtonAsyncTest', {}, false, false);
        await templatesMod.renderTemplateAsync('scripts/extensions/quick-reply/html/asyncTest.html', {}, false, false, true);
        await templatesMod.renderTemplateAsync('scripts/extensions/third-party/custom/asyncTest.html', {}, false, false, true);

        templatesMod.renderTemplate('wandButtonSyncTest', {}, false, false);
        templatesMod.renderTemplate('scripts/extensions/third-party/custom/syncTest.html', {}, false, false, true);

        delete globalThis.__LUKER_ASSET_BASE__;
        await templatesMod.renderTemplateAsync('wandButtonUnbundledTest', {}, false, false);

        expect(requestedUrls).toEqual([
            { url: '/_v/112233445566/scripts/templates/wandButtonAsyncTest.html', asyncFlag: true },
            { url: '/_v/112233445566/scripts/extensions/quick-reply/html/asyncTest.html', asyncFlag: true },
            { url: '/scripts/extensions/third-party/custom/asyncTest.html', asyncFlag: true },
            { url: '/_v/112233445566/scripts/templates/wandButtonSyncTest.html', asyncFlag: false },
            { url: '/scripts/extensions/third-party/custom/syncTest.html', asyncFlag: false },
            { url: '/scripts/templates/wandButtonUnbundledTest.html', asyncFlag: true },
        ]);
    });

    test('SettingsUi.render and QuickReply.showEditor use resolvePublicAssetUrl without cache: no-store', async () => {
        const settingsHtml = fs.readFileSync(
            path.join(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/settings.html'),
            'utf8',
        );
        const editorHtml = fs.readFileSync(
            path.join(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/qrEditor.html'),
            'utf8',
        );
        const fetchCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            fetchCalls.push({ url: String(url), init });
            if (String(url).endsWith('settings.html')) {
                return { ok: true, text: async () => settingsHtml };
            }
            if (String(url).endsWith('qrEditor.html')) {
                return { ok: true, text: async () => editorHtml };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        globalThis.__LUKER_ASSET_BASE__ = '/_v/aabbccddeeff';
        QuickReplySet.list = [];
        const qrSettings = QuickReplySettings.from({
            isEnabled: true,
            isCombined: false,
            config: QuickReplyConfig.from({ setList: [] }),
        });
        const ui = new SettingsUi(qrSettings);
        await ui.render();

        document.body.innerHTML = '<textarea id="send_textarea"></textarea>';
        const qr = QuickReply.from({ id: 1, label: 'Test', message: 'Hi', contextList: [] });
        await qr.showEditor();

        expect(fetchCalls).toEqual([
            { url: '/_v/aabbccddeeff/scripts/extensions/quick-reply/html/settings.html', init: undefined },
            { url: '/_v/aabbccddeeff/scripts/extensions/quick-reply/html/qrEditor.html', init: undefined },
        ]);
    });

    test('i18n.initLocales routes both lang.json and locale JSON fetches through resolvePublicAssetUrl', async () => {
        const requestedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            const urlStr = String(url);
            requestedUrls.push(urlStr);
            if (urlStr.endsWith('/locales/lang.json')) {
                return {
                    ok: true,
                    json: async () => [
                        { lang: 'zh-cn', display: '中文' },
                        { lang: 'zh-tw', display: '繁體中文' },
                    ],
                };
            }
            return {
                ok: true,
                json: async () => ({}),
            };
        });

        globalThis.__LUKER_ASSET_BASE__ = '/_v/ffeeddccbbaa';
        await i18nMod.initLocales();

        expect(requestedUrls).toEqual([
            '/_v/ffeeddccbbaa/locales/lang.json',
            '/_v/ffeeddccbbaa/locales/zh-tw.json',
            '/_v/ffeeddccbbaa/locales/zh-cn.json',
        ]);
    });

    test('stable-diffusion comfyWorkflowEditor.html is routed through resolvePublicAssetUrl', () => {
        const src = fs.readFileSync(
            path.join(REPO_ROOT, 'public/scripts/extensions/stable-diffusion/index.js'),
            'utf8',
        );
        expect(src).toContain("resolvePublicAssetUrl('scripts/extensions/stable-diffusion/comfyWorkflowEditor.html')");
    });
});
