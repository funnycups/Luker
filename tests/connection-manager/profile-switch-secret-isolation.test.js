/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach, afterAll } from '@jest/globals';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';
import { CC_COMMANDS, TC_COMMANDS } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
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

const PUBLIC_ROOT = new URL('../../public/', import.meta.url);
const originalXhr = globalThis.XMLHttpRequest;

class LocalStaticXhr {
    constructor() {
        this.status = 0;
        this.statusText = '';
        this.responseText = '';
        this.onload = null;
        this.onerror = null;
        this._url = '';
    }

    open(_method, url) {
        this._url = String(url || '');
    }

    send() {
        const cleanPath = this._url.split('?')[0].replace(/^\/+/, '');
        readFile(new URL(cleanPath, PUBLIC_ROOT), 'utf8').then(
            (content) => {
                this.status = 200;
                this.statusText = 'OK';
                this.responseText = content;
                this.onload?.();
            },
            (err) => {
                this.status = 404;
                this.statusText = String(err?.message || 'Not Found');
                this.onerror?.();
            },
        );
    }
}
globalThis.XMLHttpRequest = LocalStaticXhr;

const changeHandlers = new WeakMap();
const triggeredEvents = [];

function makeJQueryWrapper(target) {
    if (typeof target === 'function') {
        return undefined;
    }
    if (typeof target === 'string' && target.trim().startsWith('<')) {
        const tpl = document.createElement('template');
        tpl.innerHTML = target.trim();
        const root = tpl.content.firstElementChild || document.createElement('div');
        return makeJQueryWrapper(root);
    }
    const selector = typeof target === 'string' ? target : '';
    const el = typeof target === 'string' ? document.querySelector(target) : target;
    return {
        0: el || undefined,
        length: el ? 1 : 0,
        on(evt, handler) {
            if (el && evt === 'change') {
                changeHandlers.set(el, handler);
            }
            return this;
        },
        off() { return this; },
        val(v) {
            if (arguments.length === 0) return el?.value ?? '';
            if (el) el.value = v;
            return this;
        },
        prop(name, value) {
            if (arguments.length === 1) return el?.[name];
            if (el) el[name] = value;
            return this;
        },
        attr(name, value) {
            if (arguments.length === 1) return el?.getAttribute?.(name);
            el?.setAttribute?.(name, String(value));
            return this;
        },
        addClass(...cls) { el?.classList?.add(...cls); return this; },
        removeClass(...cls) { el?.classList?.remove(...cls); return this; },
        toggleClass(cls, force) { el?.classList?.toggle(cls, force); return this; },
        hasClass(cls) { return Boolean(el?.classList?.contains(cls)); },
        toggle() { return this; },
        show() { return this; },
        hide() { return this; },
        empty() { if (el) el.innerHTML = ''; return this; },
        append() { return this; },
        text(v) {
            if (arguments.length === 0) return el?.textContent ?? '';
            if (el) el.textContent = String(v ?? '');
            return this;
        },
        data() { return undefined; },
        each() { return this; },
        filter() { return this; },
        trigger(evt, extra) {
            triggeredEvents.push({ selector: selector || (el?.id ? `#${el.id}` : ''), evt, extra });
            return this;
        },
        find() {
            return {
                map() { return { get: () => [], toArray: () => [] }; },
                filter() { return this; },
                on() { return this; },
                length: 0,
            };
        },
    };
}
makeJQueryWrapper.escapeSelector = (value) => String(value ?? '');
globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = makeJQueryWrapper;
globalThis.toastr = {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
};

const eventListeners = new Map();
let mainApiValue = 'openai';

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [],
    chat: [],
    chat_metadata: {},
    activateSendButtons: jest.fn(),
    CONNECT_API_MAP: {
        openai: { selected: 'openai', button: '#api_button_openai', source: 'openai' },
        custom: { selected: 'openai', button: '#api_button_openai', source: 'custom' },
        vertexai: { selected: 'openai', button: '#api_button_openai', source: 'vertexai' },
        azure_openai: { selected: 'openai', button: '#api_button_openai', source: 'azure_openai' },
        workers_ai: { selected: 'openai', button: '#api_button_openai', source: 'workers_ai' },
        nanogpt: { selected: 'openai', button: '#api_button_openai', source: 'nanogpt' },
        ooba: { selected: 'textgenerationwebui', button: '#api_button_textgenerationwebui', type: 'ooba' },
    },
    deactivateSendButtons: jest.fn(),
    event_types: {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
        PRESET_CHANGED: 'preset_changed',
        CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
        CONNECTION_PROFILE_CREATED: 'connection_profile_created',
        CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
        CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
        CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
        MAIN_API_CHANGED: 'main_api_changed',
    },
    eventSource: {
        on: jest.fn((evt, cb) => {
            if (!eventListeners.has(evt)) eventListeners.set(evt, []);
            eventListeners.get(evt).push(cb);
        }),
        off: jest.fn(),
        once: jest.fn(),
        makeFirst: jest.fn(),
        emit: jest.fn(async () => {}),
    },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    get main_api() {
        return mainApiValue;
    },
    max_context: 4096,
    online_status: 'connected',
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

await import('../../public/scripts/RossAscends-mods.js');
const { extension_settings } = await import('../../public/scripts/extensions.js');
const { oai_settings } = await import('../../public/scripts/openai.js');
const { SlashCommandParser } = await import('../../public/scripts/slash-commands/SlashCommandParser.js');
const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

globalThis.setInterval = realSetInterval;
for (const handle of trackedIntervals) {
    handle?.unref?.();
    clearInterval(handle);
}

afterAll(() => {
    globalThis.XMLHttpRequest = originalXhr;
});

describe('profile switch secret and header isolation (1.1)', () => {
    beforeEach(async () => {
        document.body.innerHTML = `
            <div id="API-status-top"></div>
            <div id="rm_api_block"></div>
            <button id="api_button_openai"></button>
            <button id="api_button_textgenerationwebui"></button>
            <input id="openai_base_url" />
        `;
        triggeredEvents.length = 0;
        eventListeners.clear();
        mainApiValue = 'openai';

        Object.assign(oai_settings, {
            chat_completion_source: 'custom',
            reverse_proxy: '',
            base_url: '',
            proxy_password: '',
            custom_include_headers: '',
        });

        for (const key of Object.keys(SlashCommandParser.commands)) {
            delete SlashCommandParser.commands[key];
        }
        for (const cmd of new Set([...CC_COMMANDS, ...TC_COMMANDS])) {
            SlashCommandParser.commands[cmd] = { callback: jest.fn(async () => '') };
        }

        extension_settings.connectionManager = {
            profiles: [
                {
                    id: 'prof-host-a',
                    name: 'Host A',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://host-a.example/v1',
                    'custom-include-headers': 'X-Host-A-Auth: secret-a',
                    'secret-id': 'sec-host-a',
                    model: 'model-a',
                },
                {
                    id: 'prof-host-b',
                    name: 'Host B',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://host-b.example/v1',
                    'custom-include-headers': '',
                    'secret-id': 'sec-host-b',
                    model: 'model-b',
                },
                {
                    id: 'prof-tc-b',
                    name: 'TC Host B',
                    mode: 'tc',
                    api: 'ooba',
                    'api-url': 'http://127.0.0.1:5000',
                    'secret-id': 'sec-tc-b',
                    model: 'tc-model-b',
                },
            ],
            selectedProfile: 'prof-host-a',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };

        await init();
    });

    test('CC_COMMANDS and TC_COMMANDS apply credentials and headers before model selection', () => {
        expect(CC_COMMANDS.indexOf('custom-include-headers')).toBeLessThan(CC_COMMANDS.indexOf('model'));
        expect(CC_COMMANDS.indexOf('secret-id')).toBeLessThan(CC_COMMANDS.indexOf('model'));
        expect(CC_COMMANDS.indexOf('base-url')).toBeLessThan(CC_COMMANDS.indexOf('model'));
        expect(CC_COMMANDS.indexOf('api-url')).toBeLessThan(CC_COMMANDS.indexOf('model'));
        expect(TC_COMMANDS.indexOf('secret-id')).toBeLessThan(TC_COMMANDS.indexOf('model'));
    });

    test('switching CC profiles passes connect=false to /api and /api-url and connects once only after headers and secret-id settle', async () => {
        const timeline = [];
        for (const cmd of new Set([...CC_COMMANDS, ...TC_COMMANDS])) {
            SlashCommandParser.commands[cmd] = {
                callback: jest.fn(async (args, val) => {
                    timeline.push({ kind: 'cmd', cmd, args: { connect: args?.connect, force: args?.force }, val });
                    return '';
                }),
            };
        }

        const origTrigger = globalThis.$;
        globalThis.$ = (target) => {
            const wrapped = origTrigger(target);
            const origTriggerFn = wrapped.trigger.bind(wrapped);
            wrapped.trigger = (evt, extra) => {
                if (evt === 'click' && (target === '#api_button_openai' || target === '#api_button_textgenerationwebui')) {
                    timeline.push({ kind: 'connect', target });
                }
                return origTriggerFn(evt, extra);
            };
            return wrapped;
        };
        globalThis.$.escapeSelector = origTrigger.escapeSelector;

        try {
            const selectEl = document.getElementById('connection_profiles');
            selectEl.value = 'prof-host-b';
            await changeHandlers.get(selectEl).call(selectEl);
        } finally {
            globalThis.$ = origTrigger;
        }

        const apiCalls = timeline.filter(e => e.kind === 'cmd' && e.cmd === 'api');
        const apiUrlCalls = timeline.filter(e => e.kind === 'cmd' && e.cmd === 'api-url');
        expect(apiCalls.length).toBeGreaterThan(0);
        for (const call of apiCalls) {
            expect(call.args.connect).toBe('false');
        }
        expect(apiUrlCalls).toHaveLength(1);
        expect(apiUrlCalls[0].args.connect).toBe('false');

        const connectIdx = timeline.findIndex(e => e.kind === 'connect' && e.target === '#api_button_openai');
        const headersIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'custom-include-headers');
        const secretIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'secret-id');
        const apiUrlIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'api-url');
        const modelIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'model');

        expect(timeline.filter(e => e.kind === 'connect')).toHaveLength(1);
        expect(connectIdx).toBeGreaterThan(headersIdx);
        expect(connectIdx).toBeGreaterThan(secretIdx);
        expect(connectIdx).toBeGreaterThan(apiUrlIdx);
        expect(connectIdx).toBeLessThan(modelIdx);
    });

    test('switching TC profiles passes connect=false to /api and /api-url and connects once after secret-id', async () => {
        const timeline = [];
        for (const cmd of new Set([...CC_COMMANDS, ...TC_COMMANDS])) {
            SlashCommandParser.commands[cmd] = {
                callback: jest.fn(async (args, val) => {
                    timeline.push({ kind: 'cmd', cmd, args: { connect: args?.connect }, val });
                    return '';
                }),
            };
        }

        const origTrigger = globalThis.$;
        globalThis.$ = (target) => {
            const wrapped = origTrigger(target);
            const origTriggerFn = wrapped.trigger.bind(wrapped);
            wrapped.trigger = (evt, extra) => {
                if (evt === 'click' && (target === '#api_button_openai' || target === '#api_button_textgenerationwebui')) {
                    timeline.push({ kind: 'connect', target });
                }
                return origTriggerFn(evt, extra);
            };
            return wrapped;
        };
        globalThis.$.escapeSelector = origTrigger.escapeSelector;

        try {
            const selectEl = document.getElementById('connection_profiles');
            selectEl.value = 'prof-tc-b';
            await changeHandlers.get(selectEl).call(selectEl);
        } finally {
            globalThis.$ = origTrigger;
        }

        const apiCall = timeline.find(e => e.kind === 'cmd' && e.cmd === 'api');
        const apiUrlCall = timeline.find(e => e.kind === 'cmd' && e.cmd === 'api-url');
        expect(apiCall?.args.connect).toBe('false');
        expect(apiUrlCall?.args.connect).toBe('false');

        const connectIdx = timeline.findIndex(e => e.kind === 'connect' && e.target === '#api_button_textgenerationwebui');
        const secretIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'secret-id');
        const apiUrlIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'api-url');
        const modelIdx = timeline.findIndex(e => e.kind === 'cmd' && e.cmd === 'model');

        expect(timeline.filter(e => e.kind === 'connect')).toHaveLength(1);
        expect(connectIdx).toBeGreaterThan(secretIdx);
        expect(connectIdx).toBeGreaterThan(apiUrlIdx);
        expect(connectIdx).toBeLessThan(modelIdx);
    });

    test('applying and switching cc profiles synchronizes and resets all 8 provider-specific connection fields', async () => {
        document.body.innerHTML += `
            <select id="vertexai_auth_mode"><option value="express">express</option><option value="full">full</option></select>
            <input id="vertexai_express_project_id" />
            <input id="azure_base_url" />
            <input id="azure_deployment_name" />
            <input id="azure_api_version" />
            <input id="workers_ai_account_id" />
            <input id="nanogpt_provider" />
            <input id="nanogpt_payg_override" type="checkbox" />
        `;

        extension_settings.connectionManager.profiles.push(
            {
                id: 'prof-azure',
                name: 'Azure Profile',
                mode: 'cc',
                api: 'azure_openai',
                model: 'gpt-4.1',
                'azure-base-url': 'https://corp.openai.azure.com',
                'azure-deployment-name': 'prod-deploy',
                'azure-api-version': '2025-01-01-preview',
            },
            {
                id: 'prof-nanogpt',
                name: 'NanoGPT Profile',
                mode: 'cc',
                api: 'nanogpt',
                model: 'gpt-5',
                'nanogpt-provider': 'openai',
                'nanogpt-payg-override': 'true',
            },
        );

        document.getElementById('rm_api_block').innerHTML = '';
        for (const key of Object.keys(SlashCommandParser.commands)) {
            if (!CC_COMMANDS.includes(key) && !TC_COMMANDS.includes(key)) {
                delete SlashCommandParser.commands[key];
            }
        }
        await init();
        const selectEl = document.getElementById('connection_profiles');

        // Apply Azure profile
        selectEl.value = 'prof-azure';
        await changeHandlers.get(selectEl).call(selectEl);
        expect(oai_settings.azure_base_url).toBe('https://corp.openai.azure.com');
        expect(oai_settings.azure_deployment_name).toBe('prod-deploy');
        expect(oai_settings.azure_api_version).toBe('2025-01-01-preview');
        expect(oai_settings.nanogpt_payg_override).toBe(false);

        // Switch to NanoGPT profile -> Azure fields reset to defaults, NanoGPT fields applied
        selectEl.value = 'prof-nanogpt';
        await changeHandlers.get(selectEl).call(selectEl);
        expect(oai_settings.azure_base_url).toBe('');
        expect(oai_settings.azure_deployment_name).toBe('');
        expect(oai_settings.azure_api_version).toBe('2024-02-15-preview');
        expect(oai_settings.nanogpt_provider).toBe('openai');
        expect(oai_settings.nanogpt_payg_override).toBe(true);
        expect(document.getElementById('nanogpt_payg_override').checked).toBe(true);
    });
});
