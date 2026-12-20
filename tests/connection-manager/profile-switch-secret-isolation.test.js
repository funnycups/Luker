/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { CC_COMMANDS, TC_COMMANDS } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

const settingsHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/settings.html', import.meta.url),
    'utf8',
);

const slashCommands = {};
const eventListeners = new Map();
const extension_settings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
        auxiliaryProfile: '',
        auxiliaryPreset: '',
    },
    disabledExtensions: [],
};
const oai_settings = {
    chat_completion_source: 'custom',
    reverse_proxy: '',
    base_url: '',
    proxy_password: '',
    custom_include_headers: '',
};
let mainApiValue = 'openai';

jest.unstable_mockModule('../../public/lib.js', () => ({
    default: {},
    lodash: {},
    Fuse: class {},
    DOMPurify: { sanitize: (val) => String(val ?? '') },
    hljs: { highlightElement: () => {}, highlightAuto: () => ({ language: 'plaintext', value: '' }) },
    localforage: {},
    Handlebars: {},
    css: {},
    Bowser: { parse: () => ({}) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({ format: () => '2026-12-20' }),
    seedrandom: () => () => 0,
    Popper: {},
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: (x) => x,
    gzip: (x, cb) => cb?.(null, x),
    sha256: () => '00',
}));

jest.unstable_mockModule('../../public/script.js', () => ({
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
        once: jest.fn(),
        emit: jest.fn(async () => {}),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    get main_api() {
        return mainApiValue;
    },
    online_status: 'connected',
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings,
    getContext: () => ({
        extensionSettings: extension_settings,
        registerExtensionApi: jest.fn(),
        getExtensionApi: () => null,
    }),
    renderExtensionTemplateAsync: jest.fn(async (_mod, tpl) => (tpl === 'settings' ? settingsHtml : '<div></div>')),
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(async () => null),
    Popup: { show: { confirm: jest.fn(async () => true) } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { INPUT: 2, TEXT: 1 },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: class { static fromProps(props) { return props; } },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    SlashCommandAbortController: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number', CLOSURE: 'closure' },
    SlashCommandArgument: class { static fromProps(props) { return props; } },
    SlashCommandNamedArgument: class { static fromProps(props) { return props; } },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: new Proxy({}, { get: () => () => () => [] }),
    enumIcons: {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandDebugController.js', () => ({
    SlashCommandDebugController: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    enumTypes: {},
    SlashCommandEnumValue: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
    SlashCommandClosure: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: {
        commands: slashCommands,
        addCommandObject: jest.fn((cmd) => {
            slashCommands[cmd.name] = cmd;
        }),
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandScope.js', () => ({
    SlashCommandScope: class {},
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    collapseSpaces: (s) => String(s ?? '').trim(),
    getUniqueName: (name) => name,
    isFalseBoolean: (v) => v === 'false',
    isTrueBoolean: (v) => v === 'true',
    uuidv4: () => 'uuid-mock',
    waitUntilCondition: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/embed-rerank.js', () => ({
    createEmbeddingProfileStub: jest.fn(),
    deleteEmbeddingProfile: jest.fn(),
    createRerankProfileStub: jest.fn(),
    deleteRerankProfile: jest.fn(),
    listEmbeddingProfiles: () => [],
    listRerankProfiles: () => [],
    mountInlineProfileEditor: jest.fn(),
    renderProfileSelect: jest.fn(),
    EMBEDDING_MODE_NAME: 'embed',
    RERANK_MODE_NAME: 'rerank',
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
    translate: (s) => s,
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    getSecretLabelById: () => '',
    SECRET_KEYS: { OPENAI: 'api_key_openai', CUSTOM: 'api_key_custom' },
    writeSecret: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    applyProxyProfileEntry: jest.fn(),
    chat_completion_sources: { OPENAI: 'openai', CUSTOM: 'custom', CLAUDE: 'claude', OPENROUTER: 'openrouter' },
    getCurrentProxyProfileEntry: () => ({ name: '', url: '', password: '' }),
    oai_settings,
    proxies: [],
    updateReverseProxyConflictWarning: jest.fn(),
    whenChatCompletionModelListReady: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../../public/scripts/select2-actionable-single.js', () => ({
    initActionableSingleSelect: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/select2-multiselect.js', () => ({
    buildBulkDeleteConfirmBody: () => '',
}));
jest.unstable_mockModule('../../public/scripts/undo-toast.js', () => ({
    showUndoToast: jest.fn(),
}));
jest.unstable_mockModule('/scripts/power-user.js', () => ({
    performFuzzySearch: () => [],
}));
jest.unstable_mockModule('/scripts/streaming-display.js', () => ({
    StreamingDisplay: class {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ConnectionManagerRequestService: {},
}));
jest.unstable_mockModule('/scripts/reasoning.js', () => ({
    formatReasoning: (v) => v,
}));
jest.unstable_mockModule('../../public/scripts/lens-shared/behavior-summary.js', () => ({
    createExternalFieldFocuser: () => () => {},
    mountBehaviorSummary: () => ({ refresh: () => {}, destroy: () => {} }),
}));

const changeHandlers = new WeakMap();
const triggeredEvents = [];

function makeJQueryWrapper(target) {
    if (typeof target === 'string' && target.trim().startsWith('<')) {
        const tpl = document.createElement('template');
        tpl.innerHTML = target.trim();
        const root = tpl.content.firstElementChild || document.createElement('div');
        return makeJQueryWrapper(root);
    }
    const selector = typeof target === 'string' ? target : '';
    const el = typeof target === 'string' ? document.querySelector(target) : target;
    return {
        length: el ? 1 : 0,
        on(evt, handler) {
            if (el && evt === 'change') {
                changeHandlers.set(el, handler);
            }
            return this;
        },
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
        toggle() { return this; },
        data() { return undefined; },
        trigger(evt, extra) {
            triggeredEvents.push({ selector: selector || (el?.id ? `#${el.id}` : ''), evt, extra });
            return this;
        },
        find() {
            return { map() { return { get: () => [] }; } };
        },
    };
}

globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = makeJQueryWrapper;
globalThis.toastr = {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
};

const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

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

        for (const key of Object.keys(slashCommands)) {
            delete slashCommands[key];
        }
        for (const cmd of new Set([...CC_COMMANDS, ...TC_COMMANDS])) {
            slashCommands[cmd] = { callback: jest.fn(async () => '') };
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
            slashCommands[cmd] = {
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
            slashCommands[cmd] = {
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
