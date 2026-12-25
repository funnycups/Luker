/**
 * @jest-environment jsdom
 */

import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';
import { getConfigFields } from '../public/scripts/admin-config-metadata.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));
const realLibStub = await import('./util/lib-stub.js');
jest.unstable_mockModule('../public/lib.js', () => ({
    ...realLibStub,
    gzip: (input, cb) => {
        zlib.gzip(Buffer.from(input), (err, buf) => cb(err, buf ? new Uint8Array(buf) : undefined));
        return () => {};
    },
}));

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

function installJQuery() {
    function jQuery(target) {
        if (typeof target === 'function') return undefined;
        const api = {
            length: 0,
            on: () => api,
            off: () => api,
            prop: () => api,
            toggle: () => api,
            toggleClass: () => api,
            children: () => ({ filter: () => ({ length: 0 }) }),
        };
        return api;
    }
    jQuery.escapeSelector = (s) => String(s ?? '');
    globalThis.$ = jQuery;
    globalThis.jQuery = jQuery;
}
installJQuery();

const origFetch = globalThis.fetch;
const mockFetchStructuredConfig = jest.fn();
const mockRequestSaveStructuredConfig = jest.fn();
const mockFetchRuntimeConfig = jest.fn();
const mockRequestSaveRuntimeConfig = jest.fn();

await jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [],
    chat: [],
    chat_metadata: {},
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, once: () => {}, emit: async () => {}, makeFirst: () => {} },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    main_api: 'openai',
    max_context: 4096,
    online_status: 'no_connection',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: () => {},
}));

let AdminConfigCenter;
let LukerWindow;
let mountLukerWindow;
let compressRequest;
let setRequestCompressionConfig;

function buildBaseValues(overrides = {}) {
    /** @type {Record<string, unknown>} */
    const values = {};
    for (const field of getConfigFields()) {
        values[field.key] = Array.isArray(field.defaultValue)
            ? [...field.defaultValue]
            : field.defaultValue;
    }
    return { ...values, ...overrides };
}

function buildState(overrides = {}) {
    const values = buildBaseValues(overrides.values || {});
    return {
        path: '/abs/path/config.yaml',
        values,
        effectiveValues: { ...values, ...(overrides.effectiveValues || {}) },
        envOverrides: overrides.envOverrides || {},
        cliOverrides: overrides.cliOverrides || {},
        pendingRestart: overrides.pendingRestart || [],
        safetyContext: { securityOverride: false, ...(overrides.safetyContext || {}) },
    };
}

function flush() {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function createHarness(initialState, initialTab = 'users', initialStack = [{ view: 'adminConfig' }]) {
    const toasts = [];
    const mountedEditors = [];
    let handle;

    class HarnessWindow extends LukerWindow {
        constructor(root) {
            super(root, { tab: initialTab });
            this.stack = {
                profile: [{ view: 'profile' }],
                [initialTab]: initialStack,
            };
            this.admin = {
                w: this,
                res: {
                    structuredConfig: { data: initialState },
                    config: { data: { path: '/abs/path/config.yaml', content: 'port: 8000\n' } },
                    plugins: { data: { enabled: false, pluginsPath: '/plugins', plugins: [] } },
                },
                busy: new Set(),
                stale(...keys) {
                    for (const key of keys) delete this.res[key];
                },
                need(key) {
                    const r = this.res[key] ??= {};
                    if (r.data === undefined && !r.loading && !r.error) void this.load(key);
                    return r;
                },
                async load(key) {
                    const r = this.res[key] ??= {};
                    r.loading = true;
                    r.error = null;
                    try {
                        if (key === 'structuredConfig') r.data = await mockFetchStructuredConfig();
                        if (key === 'config') r.data = await mockFetchRuntimeConfig();
                    } catch (err) {
                        r.error = err?.message || String(err);
                    } finally {
                        r.loading = false;
                        if (this.w.root.isConnected) this.w.rerender();
                    }
                },
                state(key) {
                    const r = this.need(key);
                    if (r.error) return `<div class="dw-banner error" data-err="${key}">${r.error}</div>`;
                    if (r.data === undefined) return `<div class="dw-empty" data-loading="${key}">Loading</div>`;
                    return '';
                },
                mountCodeEditor(slot, key, options) {
                    const host = document.createElement('div');
                    host.dataset.mountedEditor = key;
                    slot.replaceChildren(host);
                    const rec = {
                        key,
                        value: options.value,
                        options,
                        handle: {
                            getValue: () => rec.value,
                            setValue: (next) => {
                                rec.value = next;
                            },
                            requestMeasure: () => {},
                            setTheme: () => {},
                            destroy: () => {},
                        },
                        ready: Promise.resolve(),
                    };
                    mountedEditors.push(rec);
                },
                getCodeEditorRecord(_page, key) {
                    return mountedEditors.findLast(item => item.key === key) || null;
                },
                pruneDetachedCodeEditors() {},
                busyCls(key) {
                    return this.busy.has(key) ? ' busy' : '';
                },
                busyIc(_key, icon) {
                    return `<svg data-icon="${icon}"></svg>`;
                },
                option(view, icon, title, tone = '', extra = '') {
                    return `<button class="dw-option ${tone}" data-act="adm-push" data-view="${view}"><span>${icon}</span><b>${title}</b>${extra}</button>`;
                },
                get top() {
                    return this.w.top;
                },
            };
            this.configCenter = new AdminConfigCenter(this.admin);
            this.admin.configCenter = this.configCenter;
            this.root.addEventListener('input', e => this.configCenter.onInput(e));
            this.root.addEventListener('change', e => this.configCenter.onChange(e));
            this.root.addEventListener('keydown', e => this.configCenter.onKeyDown(e));
        }

        navItems() {
            return [
                { key: 'profile', label: 'Profile', icon: 'user' },
                { key: initialTab, label: 'User management', icon: 'users' },
            ];
        }

        pageTitle() {
            return this.configCenter.title();
        }

        helpLines() {
            return this.configCenter.help();
        }

        headExtra() {
            return this.configCenter.headExtra();
        }

        renderView() {
            return this.configCenter.render();
        }

        afterRender() {
            this.configCenter.afterRender();
        }

        toast(text, error = false) {
            toasts.push({ text, error });
            super.toast(text, error);
        }

        errorLine() {
            return this.top.error ? `<div class="dw-err">${this.top.error}</div>` : '';
        }

        busyIcon(icon) {
            return `<svg data-icon="${icon}"></svg>`;
        }

        async runForm(fn) {
            const tp = this.top;
            tp.busy = true;
            tp.error = null;
            this.rerender();
            try {
                await fn();
            } catch (err) {
                tp.error = err?.message || String(err);
            } finally {
                tp.busy = false;
                if (this.top === tp) this.rerender();
            }
        }

        async beforeLeavePage(reason) {
            return this.configCenter.confirmLeaveIfDirty(reason);
        }

        onAction(act, el) {
            return this.configCenter.onAction(act, el);
        }
    }

    handle = mountLukerWindow({
        label: 'Account',
        create: root => new HarnessWindow(root),
    });

    return {
        ui: handle.ui,
        win: handle.win,
        close: handle.close,
        toasts,
        editors: mountedEditors,
        cc: handle.ui.configCenter,
    };
}

beforeAll(async () => {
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

    const trackedIntervals = [];
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = (...args) => {
        const handle = realSetInterval(...args);
        trackedIntervals.push(handle);
        return handle;
    };

    await import('../public/scripts/RossAscends-mods.js');
    const winMod = await import('../public/scripts/luker-window.js');
    LukerWindow = winMod.LukerWindow;
    mountLukerWindow = winMod.mountLukerWindow;

    const ccMod = await import('../public/scripts/admin-config-center.js');
    AdminConfigCenter = ccMod.AdminConfigCenter;
    const compressionMod = await import('../public/scripts/request-compression.js');
    compressRequest = compressionMod.compressRequest;
    setRequestCompressionConfig = compressionMod.setRequestCompressionConfig;

    globalThis.setInterval = realSetInterval;
    for (const handle of trackedIntervals) {
        handle?.unref?.();
        clearInterval(handle);
    }
});

afterAll(() => {
    globalThis.fetch = origFetch;
});

beforeEach(() => {
    jest.clearAllMocks();
    const fresh = buildState();
    mockFetchStructuredConfig.mockResolvedValue(fresh);
    mockFetchRuntimeConfig.mockResolvedValue({ path: '/abs/path/config.yaml', content: 'port: 8000\n' });
    globalThis.fetch = jest.fn(async (url, init = {}) => {
        const parsed = init.body ? JSON.parse(init.body) : {};
        const wrap = async (fn) => {
            try {
                const payload = await fn();
                return { ok: true, status: 200, json: async () => payload };
            } catch (err) {
                return {
                    ok: false,
                    status: 400,
                    json: async () => ({ error: err?.message || 'Error', ...(err?.data || {}) }),
                };
            }
        };
        if (url === '/api/users/config/structured/save') {
            return wrap(() => mockRequestSaveStructuredConfig(parsed.changes));
        }
        if (url === '/api/users/config/save') {
            return wrap(() => mockRequestSaveRuntimeConfig(parsed.content));
        }
        if (url === '/api/users/config/structured/get') {
            return wrap(() => mockFetchStructuredConfig());
        }
        if (url === '/api/users/config/get') {
            return wrap(() => mockFetchRuntimeConfig());
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
    });
    mockRequestSaveStructuredConfig.mockResolvedValue({
        ok: true,
        appliedKeys: [],
        restartRequired: false,
        restartKeys: [],
        overriddenKeys: [],
        state: fresh,
    });
    mockRequestSaveRuntimeConfig.mockResolvedValue({
        ok: true,
        hotReloadApplied: true,
        restartRecommended: false,
    });
});

afterEach(() => {
    document.querySelectorAll('dialog.dw-layer').forEach(el => el.remove());
});

describe('AdminConfigCenter minimal diff and typed draft state', () => {
    test('submits only modified keys in changes payload and omits reverted keys', async () => {
        const initial = buildState({
            values: {
                enableDownloadableTokenizers: true,
                allowKeysExposure: false,
            },
        });
        const nextState = buildState({
            values: {
                enableDownloadableTokenizers: true,
                allowKeysExposure: true,
            },
        });
        mockRequestSaveStructuredConfig.mockResolvedValue({
            ok: true,
            appliedKeys: ['allowKeysExposure'],
            restartRequired: false,
            restartKeys: [],
            overriddenKeys: [],
            state: nextState,
        });

        const h = createHarness(initial, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'imports' }]);

        // Toggle enableDownloadableTokenizers off and back on -> must not appear in changes.
        const tokBtn = h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="enableDownloadableTokenizers"]');
        tokBtn.click();
        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="enableDownloadableTokenizers"]').click();

        // Toggle allowKeysExposure on -> only this key changes.
        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="allowKeysExposure"]').click();

        h.ui.root.querySelector('[data-act="adm-cfg-save"]').click();
        await flush();

        expect(mockRequestSaveStructuredConfig).toHaveBeenCalledTimes(1);
        expect(mockRequestSaveStructuredConfig).toHaveBeenCalledWith({ allowKeysExposure: true });
        expect(h.toasts.at(-1)).toEqual({
            text: expect.stringMatching(/immediately/i),
            error: false,
        });
        expect(h.ui.admin.res.config).toBeUndefined();
        expect(h.ui.admin.res.plugins).toBeUndefined();
        h.close();
    });

    test('converts tribool and integer select values to typed JS values and validates integers without silent coercion', async () => {
        const initial = buildState({
            values: {
                listen: true,
                'protocol.ipv4': true,
                'protocol.ipv6': true,
                port: 8000,
            },
        });
        const h = createHarness(initial, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'network' }]);

        expect(h.ui.root.querySelector('[data-cfg-field="listenAddress.ipv4"]')).not.toBeNull();

        const ipv4Select = h.ui.root.querySelector('[data-cfg-change="tribool"][data-cfg-key="protocol.ipv4"]');
        ipv4Select.value = 'false';
        ipv4Select.dispatchEvent(new Event('change', { bubbles: true }));

        expect(h.ui.top.draft['protocol.ipv4']).toBe(false);
        expect(h.ui.root.querySelector('[data-cfg-field="listenAddress.ipv4"]')).toBeNull();

        // Reject invalid integer input without coercing draft or enabling save.
        const portInput = h.ui.root.querySelector('[data-cfg-input="number"][data-cfg-key="port"]');
        portInput.value = 'abc';
        portInput.dispatchEvent(new Event('input', { bubbles: true }));

        expect(h.ui.top.draft.port).toBe(8000);
        expect(h.ui.root.querySelector('[data-cfg-error="port"]').textContent.length).toBeGreaterThan(0);
        expect(h.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(true);

        // Reject out-of-range integer.
        portInput.value = '70000';
        portInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(h.ui.root.querySelector('[data-cfg-error="port"]').textContent.length).toBeGreaterThan(0);
        expect(h.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(true);

        // Switch to performance section and verify logging.minLogLevel stores an integer.
        h.ui.push('adminConfigSection', { section: 'performance' });
        const logSelect = h.ui.root.querySelector('[data-cfg-change="select"][data-cfg-key="logging.minLogLevel"]');
        logSelect.value = '2';
        logSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(h.ui.top.draft['logging.minLogLevel']).toBe(2);
        expect(typeof h.ui.top.draft['logging.minLogLevel']).toBe('number');
        h.close();
    });
});

describe('AdminConfigCenter hidden-child notes and redaction', () => {
    test('renders env, CLI, and pending-restart notes for hidden children while redacting sensitive values', () => {
        const state = buildState({
            values: {
                'requestProxy.enabled': false,
                'requestProxy.url': 'socks5://secret-user:secret-pass@proxy.local:1080',
                whitelistMode: false,
            },
            envOverrides: {
                'requestProxy.url': { envKey: 'HTTPS_PROXY', redacted: true },
                'requestProxy.bypass': { envKey: 'NO_PROXY', value: 'internal.local' },
            },
            cliOverrides: {
                whitelist: { flag: '--whitelist', value: ['10.0.0.1'] },
            },
            pendingRestart: [
                { key: 'requestProxy.url', redacted: true },
                { key: 'enableForwardedWhitelist', runningValue: true, pendingValue: false },
            ],
        });

        const net = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'network' }]);
        const urlNote = net.ui.root.querySelector('[data-hidden-note-for="requestProxy.url"]');
        expect(urlNote).not.toBeNull();
        expect(urlNote.textContent).toContain('HTTPS_PROXY');
        expect(urlNote.textContent).not.toContain('secret-pass');
        expect(urlNote.textContent).not.toContain('secret-user');
        expect(urlNote.textContent).toMatch(/pending restart/i);

        const bypassNote = net.ui.root.querySelector('[data-hidden-note-for="requestProxy.bypass"]');
        expect(bypassNote).not.toBeNull();
        expect(bypassNote.textContent).toContain('NO_PROXY');
        expect(bypassNote.textContent).toContain('internal.local');
        net.close();

        const sec = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'security' }]);
        const wlNote = sec.ui.root.querySelector('[data-hidden-note-for="whitelist"]');
        expect(wlNote).not.toBeNull();
        expect(wlNote.textContent).toContain('launch argument');
        expect(wlNote.textContent).toContain('--whitelist');
        expect(wlNote.textContent).toContain('10.0.0.1');

        const fwdNote = sec.ui.root.querySelector('[data-hidden-note-for="enableForwardedWhitelist"]');
        expect(fwdNote).not.toBeNull();
        expect(fwdNote.textContent).toContain('true');
        expect(fwdNote.textContent).toContain('false');
        sec.close();
    });
});

describe('AdminConfigCenter save toast messages', () => {
    const cases = [
        {
            name: 'restartKeys without address/auth keys',
            result: {
                appliedKeys: ['enableServerPlugins'],
                restartRequired: true,
                restartKeys: ['enableServerPlugins'],
                overriddenKeys: [],
            },
            expectPattern: /^(?!.*(?:new address|sign in again)).*restart luker/is,
        },
        {
            name: 'restartKeys including port/listen/auth keys',
            result: {
                appliedKeys: ['port'],
                restartRequired: true,
                restartKeys: ['port'],
                overriddenKeys: [],
            },
            expectPattern: /new address|sign in again/i,
        },
        {
            name: 'overriddenKeys only',
            result: {
                appliedKeys: ['port'],
                restartRequired: false,
                restartKeys: [],
                overriddenKeys: ['port'],
            },
            expectPattern: /^(?!.*applied immediately).*(?:overridden by environment|launch arguments)/is,
        },
        {
            name: 'live changes only',
            result: {
                appliedKeys: ['allowKeysExposure'],
                restartRequired: false,
                restartKeys: [],
                overriddenKeys: [],
            },
            expectPattern: /^(?!.*overridden).*applied immediately/is,
        },
        {
            name: 'live changes combined with overriddenKeys',
            result: {
                appliedKeys: ['allowKeysExposure', 'port'],
                restartRequired: false,
                restartKeys: [],
                overriddenKeys: ['port'],
            },
            expectPattern: /applied immediately.*overridden/is,
        },
    ];

    test.each(cases)('formats toast for $name', async ({ result, expectPattern }) => {
        const initial = buildState();
        mockRequestSaveStructuredConfig.mockResolvedValue({
            ok: true,
            ...result,
            state: initial,
        });
        const h = createHarness(initial, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'imports' }]);
        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="allowKeysExposure"]').click();
        h.ui.root.querySelector('[data-act="adm-cfg-save"]').click();
        await flush();

        const toast = h.toasts.at(-1);
        expect(toast.error).toBe(false);
        expect(toast.text).toMatch(expectPattern);
        h.close();
    });
});

describe('AdminConfigCenter chip-list editor and URL extraction', () => {
    test('extracts canonical hosts from pasted URLs, handles Enter and batch paste, removes chips, and keeps invalid input with error', () => {
        const initial = buildState({
            values: {
                whitelistImportDomains: ['localhost'],
            },
        });
        const h = createHarness(initial, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'imports' }]);
        const input = () => h.ui.root.querySelector('[data-cfg-input="list-add"][data-cfg-key="whitelistImportDomains"]');

        // Batch paste with URL + duplicate + bare host via Enter key.
        input().value = 'https://Chub.AI/characters/123, localhost\nhttp://Example.Org/card.png';
        input().dispatchEvent(new Event('input', { bubbles: true }));
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

        expect(h.ui.top.draft.whitelistImportDomains).toEqual(['localhost', 'chub.ai', 'example.org']);
        expect(input().value).toBe('');

        // Invalid URL with explicit port stays in input and surfaces inline error.
        input().value = 'https://bad.example:8443/card.png';
        input().dispatchEvent(new Event('input', { bubbles: true }));
        h.ui.root.querySelector('[data-act="adm-cfg-list-add"][data-cfg-key="whitelistImportDomains"]').click();

        expect(h.ui.top.draft.whitelistImportDomains).toEqual(['localhost', 'chub.ai', 'example.org']);
        expect(input().value).toBe('https://bad.example:8443/card.png');
        expect(h.ui.root.querySelector('[data-cfg-error="whitelistImportDomains"]').textContent.length).toBeGreaterThan(0);

        // Remove chip.
        h.ui.root.querySelector('[data-act="adm-cfg-list-remove"][data-cfg-key="whitelistImportDomains"][data-index="1"]').click();
        expect(h.ui.top.draft.whitelistImportDomains).toEqual(['localhost', 'example.org']);
        h.close();
    });
});

describe('AdminConfigCenter safety banner and pending banner redaction', () => {
    test('displays cross-section safety banner and disables save when listen is enabled without auth', () => {
        const state = buildState({
            values: {
                listen: false,
                whitelistMode: false,
                basicAuthMode: false,
                enableUserAccounts: false,
            },
            safetyContext: { securityOverride: false },
        });
        const h = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'network' }]);
        expect(h.ui.root.querySelector('[data-role="cfg-safety-banner"]')).toBeNull();

        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="listen"]').click();
        expect(h.ui.root.querySelector('[data-role="cfg-safety-banner"]')).not.toBeNull();
        expect(h.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(true);
        h.close();
    });

    test('expands pending-restart banner with running -> pending values and redacts sensitive entries', () => {
        const state = buildState({
            pendingRestart: [
                { key: 'enableServerPlugins', runningValue: false, pendingValue: true },
                { key: 'requestProxy.url', redacted: true },
            ],
        });
        const h = createHarness(state, 'users', [{ view: 'adminConfig' }]);
        h.ui.root.querySelector('[data-act="adm-cfg-pending-toggle"]').click();

        const pluginsItem = h.ui.root.querySelector('[data-pending-key="enableServerPlugins"]');
        expect(pluginsItem.textContent).toContain('false → true');
        const proxyItem = h.ui.root.querySelector('[data-pending-key="requestProxy.url"]');
        expect(proxyItem.textContent).toMatch(/modified/i);
        expect(proxyItem.textContent).not.toContain('socks5://');
        expect(h.ui.root.querySelector('[data-slot="cfg-restart-action"]')).not.toBeNull();
        h.close();
    });
});

describe('AdminConfigCenter search and hidden-ancestor jump', () => {
    test('updates search results in place without replacing search input and jumps to controlling parent with guidance note', () => {
        const state = buildState({
            values: {
                enableUserAccounts: false,
            },
            pendingRestart: [
                { key: 'enableServerPlugins', runningValue: false, pendingValue: true },
            ],
        });
        const h = createHarness(state, 'users', [{ view: 'adminConfig' }]);

        expect(h.ui.root.querySelector('[data-role="cfg-pending-restart-banner"]')).not.toBeNull();
        expect(h.ui.root.querySelector('[data-act="adm-cfg-raw"]')).not.toBeNull();
        expect(h.ui.root.querySelectorAll('[data-act="adm-cfg-section"]')).toHaveLength(6);

        const searchInput = h.ui.root.querySelector('[data-adm-input="cfg-search"]');
        searchInput.focus();
        searchInput.value = 'Discreet login';
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));

        // Search input element identity and focus remain intact.
        expect(h.ui.root.querySelector('[data-adm-input="cfg-search"]')).toBe(searchInput);
        expect(document.activeElement).toBe(searchInput);

        const hitBtn = h.ui.root.querySelector('[data-region="adm-cfg-search-results"] [data-act="adm-cfg-jump"][data-focus="enableUserAccounts"]');
        expect(hitBtn).not.toBeNull();
        expect(hitBtn.dataset.hiddenTarget).toBe('enableDiscreetLogin');
        hitBtn.click();

        expect(h.ui.top.view).toBe('adminConfigSection');
        expect(h.ui.top.section).toBe('security');
        expect(h.ui.root.querySelector('[data-cfg-field="enableUserAccounts"]')).not.toBeNull();
        const guide = h.ui.root.querySelector('[data-role="cfg-hidden-guide"]');
        expect(guide).not.toBeNull();
        expect(guide.textContent).toContain('Discreet login');
        h.close();
    });
});

describe('AdminConfigCenter dirty-leave guard and raw YAML continuity', () => {
    test('prompts only when unsaved edits exist in section or raw YAML views', async () => {
        const state = buildState();
        const h = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'imports' }]);

        // Clean section leaves without opening a modal.
        expect(await h.cc.confirmLeaveIfDirty()).toBe(true);
        expect(h.ui.root.querySelectorAll('.dw-modal')).toHaveLength(0);

        // Dirty section prompts via LukerWindow navigation guard.
        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="allowKeysExposure"]').click();
        h.ui.root.querySelector('[data-act="back"]').click();
        await flush();
        expect(h.ui.root.querySelectorAll('.dw-modal')).toHaveLength(1);
        expect(h.ui.top.view).toBe('adminConfigSection');

        // Cancel stays on section.
        h.ui.root.querySelector('.dw-modal [data-r="0"]').click();
        await flush();
        expect(h.ui.top.view).toBe('adminConfigSection');

        // Confirm leaves section.
        h.ui.root.querySelector('[data-act="back"]').click();
        await flush();
        h.ui.root.querySelector('.dw-modal [data-r="1"]').click();
        await flush();
        expect(h.ui.top.view).toBe('adminConfig');

        // Enter Raw YAML view and confirm selector continuity and dirty save invalidation.
        h.ui.root.querySelector('[data-act="adm-cfg-raw"]').click();
        await flush();
        expect(h.ui.top.view).toBe('adminConfigRaw');
        expect(h.ui.root.querySelector('[data-view="adminConfigRaw"]')).not.toBeNull();
        expect(h.ui.root.querySelector('[data-region="adm-config-editor"]')).not.toBeNull();
        expect(h.ui.root.querySelector('[data-act="adm-config-reload"]')).not.toBeNull();
        expect(h.ui.root.querySelector('[data-act="adm-config-save"]')).not.toBeNull();

        const rec = h.editors.at(-1);
        rec.value = 'port: 9090\n';
        expect(h.cc.hasUnsavedChanges()).toBe(true);

        h.ui.root.querySelector('[data-act="adm-config-save"]').click();
        await flush();
        expect(mockRequestSaveRuntimeConfig).toHaveBeenCalledWith('port: 9090\n');
        expect(mockFetchStructuredConfig).toHaveBeenCalled();
        expect(h.cc.hasUnsavedChanges()).toBe(false);
        h.close();
    });

    test('toggles sensitive password visibility without mutating dotted paths on top', () => {
        const state = buildState({
            values: {
                'requestProxy.enabled': true,
                'requestProxy.url': 'socks5://demo:pass@127.0.0.1:1080',
            },
        });
        const h = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'network' }]);
        const pwInput = () => h.ui.root.querySelector('[data-cfg-input="password"][data-cfg-key="requestProxy.url"]');
        expect(pwInput().type).toBe('password');

        h.ui.root.querySelector('[data-act="adm-cfg-pw-eye"][data-cfg-key="requestProxy.url"]').click();
        expect(pwInput().type).toBe('text');
        pwInput().value = 'http://127.0.0.1:7890';
        pwInput().dispatchEvent(new Event('input', { bubbles: true }));

        expect(h.ui.top.draft['requestProxy.url']).toBe('http://127.0.0.1:7890');
        expect(h.ui.top.requestProxy).toBeUndefined();

        // Re-rendering keeps the shown state via w.shownPw.
        h.ui.rerender();
        expect(pwInput().type).toBe('text');
        h.close();
    });

    test('clears hidden-child errors and reverts broken hidden drafts when parent controls hide them', async () => {
        const perfState = buildState({
            values: {
                'thumbnails.enabled': true,
                'thumbnails.format': 'jpg',
                'thumbnails.quality': 95,
            },
        });
        const perf = createHarness(perfState, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'performance' }]);

        const qualityInput = perf.ui.root.querySelector('[data-cfg-input="number"][data-cfg-key="thumbnails.quality"]');
        qualityInput.value = '999';
        qualityInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(perf.ui.top.fieldErrors['thumbnails.quality']).toBeTruthy();
        expect(perf.ui.top.rawInputs['thumbnails.quality']).toBe('999');
        expect(perf.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(true);

        // Switching format to png hides thumbnails.quality and clears its stale error and raw input.
        const formatSelect = perf.ui.root.querySelector('[data-cfg-change="select"][data-cfg-key="thumbnails.format"]');
        formatSelect.value = 'png';
        formatSelect.dispatchEvent(new Event('change', { bubbles: true }));
        expect(perf.ui.top.fieldErrors['thumbnails.quality']).toBeUndefined();
        expect(perf.ui.top.rawInputs['thumbnails.quality']).toBeUndefined();
        expect(perf.ui.top.draft['thumbnails.quality']).toBe(95);
        expect(perf.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(false);
        perf.close();

        // Server field error on a visible child is cleared and its broken draft reverted when parent toggle disables it.
        const proxyState = buildState({
            values: {
                'requestProxy.enabled': true,
                'requestProxy.url': 'http://127.0.0.1:7890',
            },
        });
        const serverErr = Object.assign(new Error('Validation failed'), {
            data: { fieldErrors: { 'requestProxy.url': 'Invalid proxy URL.' } },
        });
        mockRequestSaveStructuredConfig.mockRejectedValueOnce(serverErr);

        const net = createHarness(proxyState, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'network' }]);
        const urlInput = net.ui.root.querySelector('[data-cfg-input="password"][data-cfg-key="requestProxy.url"]');
        urlInput.value = 'ftp://bad';
        urlInput.dispatchEvent(new Event('input', { bubbles: true }));
        net.ui.root.querySelector('[data-act="adm-cfg-save"]').click();
        await flush();

        expect(net.ui.top.fieldErrors['requestProxy.url']).toBe('Invalid proxy URL.');
        expect(net.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(true);

        // Disable parent toggle -> hides requestProxy.url, clears its error, reverts broken URL, and submits only enabled:false.
        mockRequestSaveStructuredConfig.mockResolvedValueOnce({
            ok: true,
            appliedKeys: ['requestProxy.enabled'],
            restartRequired: true,
            restartKeys: ['requestProxy.enabled'],
            overriddenKeys: [],
            state: buildState({
                values: {
                    'requestProxy.enabled': false,
                    'requestProxy.url': 'http://127.0.0.1:7890',
                },
            }),
        });
        net.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="requestProxy.enabled"]').click();
        expect(net.ui.top.fieldErrors['requestProxy.url']).toBeUndefined();
        expect(net.ui.top.draft['requestProxy.url']).toBe('http://127.0.0.1:7890');
        expect(net.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(false);

        net.ui.root.querySelector('[data-act="adm-cfg-save"]').click();
        await flush();
        expect(mockRequestSaveStructuredConfig).toHaveBeenLastCalledWith({ 'requestProxy.enabled': false });
        net.close();
    });

    test('surfaces off-section and hidden server fieldErrors in errorLine without locking Save', async () => {
        const state = buildState({ values: { allowKeysExposure: false } });
        const serverErr = Object.assign(new Error('Validation failed'), {
            data: {
                fieldErrors: {
                    'requestProxy.url': 'requestProxy.url is required when requestProxy.enabled is true.',
                },
            },
        });
        mockRequestSaveStructuredConfig.mockRejectedValueOnce(serverErr);

        const h = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'imports' }]);
        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="allowKeysExposure"]').click();
        h.ui.root.querySelector('[data-act="adm-cfg-save"]').click();
        await flush();

        expect(h.ui.top.fieldErrors['requestProxy.url']).toBeUndefined();
        expect(h.ui.root.querySelector('.dw-err')?.textContent).toContain('requestProxy.url is required');
        expect(h.ui.root.querySelector('[data-act="adm-cfg-save"]').disabled).toBe(false);
        h.close();
    });

    test('retains pendingFocusKey while structuredConfig loads asynchronously and highlights/scrolls once loaded', async () => {
        let resolveConfig;
        mockFetchStructuredConfig.mockImplementation(() => new Promise((resolve) => {
            resolveConfig = resolve;
        }));

        const h = createHarness(undefined, 'users', [{ view: 'adminConfig' }]);
        delete h.ui.admin.res.structuredConfig;

        h.ui.push('adminConfigSection', {
            section: 'extensions',
            focusKey: 'enableServerPlugins',
            pendingFocusKey: 'enableServerPlugins',
        });

        // Still loading: pendingFocusKey must not be dropped prematurely.
        expect(h.ui.root.querySelector('[data-loading="structuredConfig"]')).not.toBeNull();
        expect(h.ui.top.pendingFocusKey).toBe('enableServerPlugins');

        const scrollSpy = jest.fn();
        const origScrollIntoView = Element.prototype.scrollIntoView;
        Element.prototype.scrollIntoView = scrollSpy;
        try {
            resolveConfig(buildState());
            await flush();

            const target = h.ui.root.querySelector('[data-cfg-field="enableServerPlugins"]');
            expect(target).not.toBeNull();
            expect(target.classList.contains('is-highlight')).toBe(true);
            expect(scrollSpy).toHaveBeenCalledTimes(1);
            expect(h.ui.top.pendingFocusKey).toBeNull();
        } finally {
            Element.prototype.scrollIntoView = origScrollIntoView;
        }
        h.close();
    });

    test('ignores Enter during CJK IME composition, refocuses chip input on invalid add, and enables Reset for listErrors', () => {
        const initial = buildState({
            values: {
                whitelistImportDomains: ['localhost'],
            },
        });
        const h = createHarness(initial, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'imports' }]);
        const input = () => h.ui.root.querySelector('[data-cfg-input="list-add"][data-cfg-key="whitelistImportDomains"]');

        input().value = 'example.org';
        input().dispatchEvent(new Event('input', { bubbles: true }));

        // IME composing Enter (isComposing and legacy keyCode 229) must not submit.
        const composingEvent = new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true });
        input().dispatchEvent(composingEvent);
        expect(composingEvent.defaultPrevented).toBe(false);
        expect(h.ui.top.draft.whitelistImportDomains).toEqual(['localhost']);

        const ime229Event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(ime229Event, 'keyCode', { value: 229 });
        input().dispatchEvent(ime229Event);
        expect(ime229Event.defaultPrevented).toBe(false);
        expect(h.ui.top.draft.whitelistImportDomains).toEqual(['localhost']);

        // Invalid chip add keeps typo, refocuses input, and enables Reset changes.
        input().value = 'https://bad.example:8443/card.png';
        input().dispatchEvent(new Event('input', { bubbles: true }));
        h.ui.root.querySelector('[data-act="adm-cfg-list-add"][data-cfg-key="whitelistImportDomains"]').click();

        expect(document.activeElement).toBe(input());
        expect(h.ui.top.listErrors.whitelistImportDomains).toBeTruthy();
        const resetBtn = h.ui.root.querySelector('[data-act="adm-cfg-reset"]');
        expect(resetBtn.disabled).toBe(false);

        resetBtn.click();
        expect(h.ui.top.listErrors.whitelistImportDomains).toBeUndefined();
        expect(input().value).toBe('');
        h.close();
    });

    test('hides sessionTimeout approximate duration hint while input is invalid and restores it when valid', () => {
        const state = buildState({
            values: {
                sessionTimeout: 3600,
            },
        });
        const h = createHarness(state, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'security' }]);
        const hint = () => h.ui.root.querySelector('[data-cfg-hint="sessionTimeout"]');
        const input = () => h.ui.root.querySelector('[data-cfg-input="mode-number"][data-cfg-key="sessionTimeout"]');

        expect(hint().hidden).toBe(false);
        expect(hint().textContent).toContain('1 h');

        input().value = '0';
        input().dispatchEvent(new Event('input', { bubbles: true }));
        expect(hint().hidden).toBe(true);
        expect(hint().textContent).toBe('');

        input().value = '7200';
        input().dispatchEvent(new Event('input', { bubbles: true }));
        expect(hint().hidden).toBe(false);
        expect(hint().textContent).toContain('2 h');
        h.close();
    });

    test('refreshes client requestCompression cache immediately after structured save and raw YAML save', async () => {
        setRequestCompressionConfig({
            enabled: false,
            minPayloadSize: 262144,
            maxPayloadSize: 8388608,
            timeout: 4000,
        });
        const samplePayload = 'a'.repeat(512);
        const beforeReq = await compressRequest({ body: samplePayload });
        expect(beforeReq.headers).toBeUndefined();

        const initial = buildState({
            values: {
                'performance.requestCompression.enabled': false,
                'performance.requestCompression.minPayloadSize': '256kb',
                'performance.requestCompression.maxPayloadSize': '8mb',
                'performance.requestCompression.timeout': 4000,
            },
        });
        const enabledState = buildState({
            values: {
                'performance.requestCompression.enabled': true,
                'performance.requestCompression.minPayloadSize': '64b',
                'performance.requestCompression.maxPayloadSize': '8mb',
                'performance.requestCompression.timeout': 4000,
            },
        });
        mockRequestSaveStructuredConfig.mockResolvedValue({
            ok: true,
            appliedKeys: ['performance.requestCompression.enabled', 'performance.requestCompression.minPayloadSize'],
            restartRequired: false,
            restartKeys: [],
            overriddenKeys: [],
            state: enabledState,
        });

        const h = createHarness(initial, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigSection', section: 'performance' }]);
        h.ui.root.querySelector('[data-act="adm-cfg-toggle"][data-cfg-key="performance.requestCompression.enabled"]').click();
        const minInput = h.ui.root.querySelector('[data-cfg-input="text"][data-cfg-key="performance.requestCompression.minPayloadSize"]');
        minInput.value = '64b';
        minInput.dispatchEvent(new Event('input', { bubbles: true }));

        h.ui.root.querySelector('[data-act="adm-cfg-save"]').click();
        await flush();

        const afterStructuredReq = await compressRequest({ body: samplePayload });
        expect(afterStructuredReq.headers?.get('Content-Encoding')).toBe('gzip');
        h.close();

        // Raw YAML save reloads structuredConfig and refreshes requestCompression cache back to disabled.
        const disabledState = buildState({
            values: {
                'performance.requestCompression.enabled': false,
                'performance.requestCompression.minPayloadSize': '256kb',
                'performance.requestCompression.maxPayloadSize': '8mb',
                'performance.requestCompression.timeout': 4000,
            },
        });
        mockFetchStructuredConfig.mockResolvedValue(disabledState);
        mockRequestSaveRuntimeConfig.mockResolvedValue({
            ok: true,
            hotReloadApplied: true,
            restartRecommended: false,
            pendingRestartCount: 0,
        });

        const rawHarness = createHarness(enabledState, 'users', [{ view: 'adminConfig' }, { view: 'adminConfigRaw' }]);
        rawHarness.ui.root.querySelector('[data-act="adm-config-save"]').click();
        await flush();

        const afterRawReq = await compressRequest({ body: samplePayload });
        expect(afterRawReq.headers).toBeUndefined();
        rawHarness.close();
    });
});
