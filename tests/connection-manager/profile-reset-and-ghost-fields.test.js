/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import {
    CC_COMMANDS,
    CC_PROFILE_DEFAULTS,
    normalizeConnectionProfile,
    resolveProfileCommandExecution,
} from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

const settingsHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/settings.html', import.meta.url),
    'utf8',
);

const slashCommands = {};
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
    chat_completion_source: 'openai',
    custom_url: 'https://stale-custom.example/v1',
    responses_url: 'https://stale-responses.example/v1',
    zai_endpoint: 'coding',
    siliconflow_endpoint: 'cn',
    minimax_endpoint: 'cn',
    vertexai_region: 'asia-east1',
    pollinations_endpoint: 'anonymous',
    reverse_proxy: '',
    base_url: '',
    proxy_password: '',
};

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
        openai_responses: { selected: 'openai', button: '#api_button_openai', source: 'openai_responses' },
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
        on: jest.fn(),
        once: jest.fn(),
        emit: jest.fn(async () => {}),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    main_api: 'openai',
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
    chat_completion_sources: { OPENAI: 'openai', CUSTOM: 'custom', OPENAI_RESPONSES: 'openai_responses' },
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
function makeJQueryWrapper(target) {
    if (typeof target === 'string' && target.trim().startsWith('<')) {
        const tpl = document.createElement('template');
        tpl.innerHTML = target.trim();
        const root = tpl.content.firstElementChild || document.createElement('div');
        return makeJQueryWrapper(root);
    }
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
        trigger() { return this; },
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

describe('ghost api-url cleanup and default resets on profile switch (1.3)', () => {
    beforeEach(async () => {
        document.body.innerHTML = `
            <div id="API-status-top"></div>
            <div id="rm_api_block"></div>
            <button id="api_button_openai"></button>
            <input id="custom_api_url_text" />
            <input id="responses_url_text" />
            <input id="zai_endpoint" />
            <input id="siliconflow_endpoint" />
            <input id="minimax_endpoint" />
            <input id="vertexai_region" />
            <input id="pollinations_endpoint" />
        `;
        for (const key of Object.keys(slashCommands)) {
            delete slashCommands[key];
        }
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = { callback: jest.fn(async () => '') };
        }
        oai_settings.chat_completion_source = 'openai';
        oai_settings.custom_url = 'https://stale-custom.example/v1';
        oai_settings.responses_url = 'https://stale-responses.example/v1';
        oai_settings.zai_endpoint = 'coding';
        oai_settings.siliconflow_endpoint = 'cn';
        oai_settings.minimax_endpoint = 'cn';
        oai_settings.vertexai_region = 'asia-east1';
        oai_settings.pollinations_endpoint = 'anonymous';
        oai_settings.base_url = '';

        extension_settings.connectionManager = {
            profiles: [
                {
                    id: 'prof-custom-to-openai',
                    name: 'Migrated Profile',
                    mode: 'cc',
                    api: 'custom',
                    'api-url': 'https://old-custom-relay.example/v1',
                    'secret-id': 'sec-old',
                    model: 'old-model',
                },
                {
                    id: 'prof-clean-responses',
                    name: 'Clean Official Responses',
                    mode: 'cc',
                    api: 'openai_responses',
                    model: 'gpt-5',
                },
            ],
            selectedProfile: 'prof-custom-to-openai',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };

        await init();
    });

    test('CC_PROFILE_DEFAULTS provides reset defaults for stop-strings, start-reply-with, reasoning-template, and api-url', () => {
        expect(CC_PROFILE_DEFAULTS['stop-strings']).toBe('[]');
        expect(CC_PROFILE_DEFAULTS['start-reply-with']).toBe('');
        expect(CC_PROFILE_DEFAULTS['reasoning-template']).toBe('');
        expect(CC_PROFILE_DEFAULTS['api-url']).toBe('');

        const bareProfile = {
            id: 'bare',
            mode: 'cc',
            api: 'openai_responses',
            model: 'gpt-5',
        };
        normalizeConnectionProfile(bareProfile);

        expect(resolveProfileCommandExecution(bareProfile, 'stop-strings')).toEqual({
            skip: false,
            argument: '[]',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(bareProfile, 'start-reply-with')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(bareProfile, 'reasoning-template')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(bareProfile, 'api-url')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
    });

    test('normalizeConnectionProfile clears ghost api-url on cc sources that do not support api-url', () => {
        const ghostProfile = {
            id: 'ghost-openai',
            mode: 'cc',
            api: 'openai',
            'api-url': 'https://ghost-custom.example/v1',
            model: 'gpt-5',
        };
        const mutated = normalizeConnectionProfile(ghostProfile);
        expect(mutated).toBe(true);
        expect(ghostProfile['api-url']).toBe('');
    });

    test('updating a custom profile after switching to openai deletes stale api-url and empty non-allow-empty fields', async () => {
        oai_settings.chat_completion_source = 'openai';
        slashCommands.api.callback = jest.fn(async () => 'openai');
        slashCommands['api-url'].callback = jest.fn(async () => '');
        slashCommands['secret-id'].callback = jest.fn(async () => '');
        slashCommands.model.callback = jest.fn(async () => 'gpt-5');

        document.getElementById('update_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const updated = extension_settings.connectionManager.profiles.find(p => p.id === 'prof-custom-to-openai');
        expect(updated.api).toBe('openai');
        expect(updated.model).toBe('gpt-5');
        expect(updated['api-url']).toBeUndefined();
        expect(updated['secret-id']).toBeUndefined();
    });

    test('switching to a bare profile explicitly resets stop-strings, start-reply-with, reasoning-template, and api-url fields', async () => {
        const calls = new Map();
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = {
                callback: jest.fn(async (args, val) => {
                    calls.set(cmd, { args: { force: args?.force, connect: args?.connect }, val });
                    return '';
                }),
            };
        }

        const selectEl = document.getElementById('connection_profiles');
        selectEl.value = 'prof-clean-responses';
        await changeHandlers.get(selectEl).call(selectEl);

        expect(calls.get('stop-strings')).toEqual({ args: { force: 'true', connect: undefined }, val: '[]' });
        expect(calls.get('start-reply-with')).toEqual({ args: { force: 'true', connect: undefined }, val: '' });
        expect(calls.get('reasoning-template')).toEqual({ args: { force: 'true', connect: undefined }, val: '' });
        expect(calls.get('api-url')).toEqual({ args: { force: 'true', connect: 'false' }, val: '' });
        expect(oai_settings.custom_url).toBe('');
        expect(oai_settings.responses_url).toBe('');
        expect(oai_settings.zai_endpoint).toBe('common');
        expect(oai_settings.vertexai_region).toBe('us-central1');
    });
});
