/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder, TextEncoder } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
}
if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
    };
}
if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
}

const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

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

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const originalToastr = globalThis.toastr;
const originalJquery = globalThis.$;
const originalJqueryAlias = globalThis.jQuery;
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
    function jq(selector) {
        if (typeof selector === 'function') {
            return undefined;
        }
        const el = typeof selector === 'string'
            ? (document.querySelector(selector) || document.createElement('div'))
            : selector;
        const wrapper = {
            0: el,
            length: el ? 1 : 0,
            append: jest.fn(() => wrapper),
            attr: jest.fn(function (name, val) {
                if (arguments.length === 1) return el?.getAttribute?.(name) ?? '';
                el?.setAttribute?.(name, String(val ?? ''));
                return wrapper;
            }),
            prop: jest.fn(() => wrapper),
            addClass: jest.fn(() => wrapper),
            removeClass: jest.fn(() => wrapper),
            toggleClass: jest.fn(() => wrapper),
            val: jest.fn(() => wrapper),
            text: jest.fn(() => wrapper),
            empty: jest.fn(() => wrapper),
            show: jest.fn(() => wrapper),
            hide: jest.fn(() => wrapper),
            on: jest.fn(() => wrapper),
            off: jest.fn(() => wrapper),
            each: jest.fn(() => wrapper),
            find: jest.fn(() => wrapper),
            get: jest.fn(() => el),
            sortable: jest.fn(() => wrapper),
        };
        return wrapper;
    }
    jq.escapeSelector = (value) => String(value ?? '');
    return jq;
}

const POPUP_TEMPLATE_HTML = `
    <template id="popup_template" popup-button-save="Save" popup-button-yes="Yes" popup-button-no="No" popup-button-cancel="Cancel" popup-button-import="Import" popup-button-crop="Crop">
        <dialog class="popup">
            <div class="popup-body">
                <div class="popup-content"><h3 class="popup-header">text</h3></div>
                <div class="popup-crop-wrap"><img class="popup-crop-image" src=""></div>
                <textarea class="popup-input text_pole result-control auto-select" rows="1" data-result="1" data-result-event="submit"></textarea>
                <div class="popup-inputs"></div>
                <div class="popup-controls">
                    <div class="popup-button-ok menu_button result-control" data-result="1">OK</div>
                    <div class="popup-button-cancel menu_button result-control" data-result="0">Cancel</div>
                </div>
            </div>
            <div class="popup-button-close right_menu_button" data-result="0"></div>
        </dialog>
    </template>
`;

beforeAll(async () => {
    const jq = createStubJquery();
    globalThis.$ = jq;
    globalThis.jQuery = jq;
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

    jest.unstable_mockModule('../../public/script.js', () => ({
        ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
        EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
        animation_duration: 0,
        characters: [],
        chat: [],
        chat_metadata: {},
        CONNECT_API_MAP: {},
        event_types: {},
        eventSource: { on: () => {}, off: () => {}, once: () => {}, emit: async () => {}, makeFirst: () => {} },
        extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        extension_prompts: {},
        getRequestHeaders: () => ({}),
        main_api: 'openai',
        max_context: 4096,
        online_status: 'no_connection',
        saveSettings: async () => ({ ok: true }),
        saveSettingsDebounced: jest.fn(),
        substituteParams: (s) => s,
    }));

    const trackedIntervals = [];
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...args) => {
        const handle = realSetInterval(...args);
        trackedIntervals.push(handle);
        return handle;
    };

    await import('../../public/scripts/RossAscends-mods.js');
    assetUrlMod = await import('../../public/scripts/util/asset-url.js');
    libAssetUrlMod = await import('../../public/scripts/lib/asset-url.js');
    templatesMod = await import('../../public/scripts/templates.js');
    i18nMod = await import('../../public/scripts/i18n.js');
    ({ SettingsUi } = await import('../../public/scripts/extensions/quick-reply/src/ui/SettingsUi.js'));
    ({ QuickReply } = await import('../../public/scripts/extensions/quick-reply/src/QuickReply.js'));
    ({ QuickReplySettings } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySettings.js'));
    ({ QuickReplyConfig } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplyConfig.js'));
    ({ QuickReplySet } = await import('../../public/scripts/extensions/quick-reply/src/QuickReplySet.js'));

    globalThis.setInterval = realSetInterval;
    for (const handle of trackedIntervals) {
        handle?.unref?.();
        clearInterval(handle);
    }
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
    globalThis.jQuery = originalJqueryAlias;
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
            'scripts/extensions/stable-diffusion/comfyWorkflowEditor.html',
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
        const [settingsHtml, editorHtml] = await Promise.all([
            readFile(path.join(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/settings.html'), 'utf8'),
            readFile(path.join(REPO_ROOT, 'public/scripts/extensions/quick-reply/html/qrEditor.html'), 'utf8'),
        ]);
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

        document.body.innerHTML = `${POPUP_TEMPLATE_HTML}<textarea id="send_textarea"></textarea>`;
        const qr = QuickReply.from({ id: 1, label: 'Test', message: 'Hi', contextList: [] });
        const showEditorPromise = qr.showEditor();
        for (let i = 0; i < 30; i++) {
            const dlg = document.querySelector('dialog.popup[open]');
            if (dlg) {
                dlg.querySelector('.popup-button-ok').click();
                await new Promise((resolve) => setTimeout(resolve, 0));
                dlg.dispatchEvent(new Event('animationend'));
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await showEditorPromise;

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
});
