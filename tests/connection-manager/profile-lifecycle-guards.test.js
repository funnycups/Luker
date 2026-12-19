/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { CC_COMMANDS, normalizeConnectionProfile } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';
import { readFileSync } from 'node:fs';

const settingsHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/settings.html', import.meta.url),
    'utf8',
);
const profileHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/profile.html', import.meta.url),
    'utf8',
);
const editHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/edit.html', import.meta.url),
    'utf8',
);
const viewHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/view.html', import.meta.url),
    'utf8',
);

const eventListeners = new Map();
const emittedEvents = [];
let saveSettingsResult = { ok: true };
let popupInputResult = null;
let registeredExtensionApi = null;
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
    moment: () => ({ format: () => '2026-12-10' }),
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
    CONNECT_API_MAP: { openai: { selected: 'openai' } },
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
        emit: jest.fn(async (evt, ...args) => {
            emittedEvents.push([evt, ...args]);
        }),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    main_api: 'openai',
    online_status: 'connected',
    saveSettings: jest.fn(async () => saveSettingsResult),
    saveSettingsDebounced: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings,
    getContext: () => ({
        extensionSettings: extension_settings,
        registerExtensionApi: jest.fn((name, api) => {
            if (name === 'connection-manager') {
                registeredExtensionApi = api;
            }
        }),
        getExtensionApi: () => null,
    }),
    renderExtensionTemplateAsync: jest.fn(async (_mod, tpl) => {
        if (tpl === 'settings') return settingsHtml;
        return '<div></div>';
    }),
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(async () => popupInputResult),
    Popup: { show: { confirm: jest.fn(async () => true) } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { INPUT: 2, TEXT: 1 },
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: class {
        static fromProps(props) { return props; }
    },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandAbortController.js', () => ({
    SlashCommandAbortController: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number', CLOSURE: 'closure' },
    SlashCommandArgument: class {
        static fromProps(props) { return props; }
    },
    SlashCommandNamedArgument: class {
        static fromProps(props) { return props; }
    },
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
    oai_settings: { chat_completion_source: 'openai', reverse_proxy: '', base_url: '', proxy_password: '' },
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
        toggle() {
            return this;
        },
        data() {
            return undefined;
        },
        trigger() {
            return this;
        },
        find() {
            return {
                map() {
                    return { get: () => [] };
                },
            };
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

const { callGenericPopup, Popup } = await import('../../public/scripts/popup.js');
const { renderExtensionTemplateAsync } = await import('../../public/scripts/extensions.js');
const { saveSettings } = await import('../../public/script.js');
const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

describe('connection-manager extension API surface and rollback guards', () => {
    beforeEach(async () => {
        document.body.innerHTML = '<div id="API-status-top"></div><div id="rm_api_block"></div>';
        emittedEvents.length = 0;
        eventListeners.clear();
        registeredExtensionApi = null;
        saveSettingsResult = { ok: true };
        popupInputResult = null;

        for (const key of Object.keys(slashCommands)) {
            delete slashCommands[key];
        }
        for (const cmd of new Set(CC_COMMANDS)) {
            slashCommands[cmd] = { callback: jest.fn(async () => '') };
        }

        extension_settings.connectionManager = {
            _proxyToBaseUrlMigrated: true,
            profiles: [
                {
                    id: 'prof-main',
                    name: 'Main Profile',
                    mode: 'cc',
                    api: 'openai',
                    model: 'gpt-5',
                },
                {
                    id: 'prof-aux',
                    name: 'Aux Worker',
                    mode: 'cc',
                    api: 'openai',
                    model: 'gpt-5-mini',
                },
                {
                    id: 'prof-third',
                    name: 'Third Profile',
                    mode: 'cc',
                    api: 'openai',
                    model: 'gpt-4.1',
                },
            ],
            selectedProfile: 'prof-aux',
            auxiliaryProfile: 'Aux Worker',
            auxiliaryPreset: '',
        };

        await init();
    });

    test('registers full workbench connection API surface on connection-manager extension API', () => {
        expect(registeredExtensionApi).toBeTruthy();
        expect(Object.keys(registeredExtensionApi).sort()).toEqual([
            'createQuickProfile',
            'deleteProfile',
            'getQuickProviderCatalog',
            'getState',
            'listModelsForDraft',
            'openPlugDrawer',
            'selectMainProfile',
            'setAuxiliaryConfig',
            'updateQuickProfile',
        ]);
        const state = registeredExtensionApi.getState();
        expect(state.selectedProfileId).toBe('prof-aux');
        expect(state.auxiliaryProfile).toBe('Aux Worker');
        expect(state.profiles.map((p) => p.name)).toEqual(['Aux Worker', 'Main Profile', 'Third Profile']);
        expect(state.profiles[0]).toMatchObject({
            plainTextFunctionCalling: false,
            plainTextErrorRetry: false,
            plainTextRetryMaxAttempts: 3,
            rpmLimit: 0,
            maxRequestRetries: 0,
            requestTimeout: 0,
            networkProxy: '',
        });
        expect(state.profiles[0]).not.toHaveProperty('secret-id');
        expect(state.profiles[0]).not.toHaveProperty('proxy-password');
    });

    test('rolls back profile.name and auxiliaryProfile when saveSettings fails on rename', async () => {
        popupInputResult = 'Aux Renamed';
        saveSettingsResult = { ok: false };
        emittedEvents.length = 0;

        document.getElementById('edit_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const auxProfile = extension_settings.connectionManager.profiles.find((p) => p.id === 'prof-aux');
        expect(auxProfile.name).toBe('Aux Worker');
        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Aux Worker');
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_updated')).toBe(false);
        expect(emittedEvents.some(([evt]) => evt === 'settings_updated')).toBe(false);
    });

    test('updates auxiliaryProfile and emits SETTINGS_UPDATED when rename succeeds', async () => {
        popupInputResult = 'Aux Renamed';
        saveSettingsResult = { ok: true };
        emittedEvents.length = 0;

        document.getElementById('edit_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const auxProfile = extension_settings.connectionManager.profiles.find((p) => p.id === 'prof-aux');
        expect(auxProfile.name).toBe('Aux Renamed');
        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Aux Renamed');
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_updated')).toBe(true);
        expect(emittedEvents.some(([evt]) => evt === 'settings_updated')).toBe(true);
    });

    test('rolls back selectedProfile when applyConnectionProfile command execution fails', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        slashCommands.model.callback = jest.fn(async () => {
            throw new Error('model switch exploded');
        });
        emittedEvents.length = 0;

        const selectEl = document.getElementById('connection_profiles');
        selectEl.value = 'prof-main';
        const onChange = changeHandlers.get(selectEl);
        await onChange.call(selectEl);

        expect(extension_settings.connectionManager.selectedProfile).toBe('prof-aux');
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_loaded')).toBe(false);
        consoleErrorSpy.mockRestore();
    });

    test('/profile slash command resolves to empty string without hanging and rolls back when apply fails', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        slashCommands.model.callback = jest.fn(async () => {
            throw new Error('model command failed');
        });
        emittedEvents.length = 0;

        const result = await slashCommands.profile.callback({ await: 'true', timeout: '0' }, 'Main Profile');

        expect(result).toBe('');
        expect(extension_settings.connectionManager.selectedProfile).toBe('prof-aux');
        expect(document.getElementById('connection_profiles').value).toBe('prof-aux');
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_loaded')).toBe(false);
        consoleErrorSpy.mockRestore();
    });

    test('concurrent switches neither roll back newer same-target switch nor lose initial stable baseline', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        let releaseFirstModelGate;
        const firstModelGate = new Promise((resolve) => {
            releaseFirstModelGate = resolve;
        });
        let modelCalls = 0;
        slashCommands.model.callback = jest.fn(async () => {
            modelCalls += 1;
            if (modelCalls === 1) {
                await firstModelGate;
            }
            return '';
        });

        const selectEl = document.getElementById('connection_profiles');
        const onChange = changeHandlers.get(selectEl);

        // Case 1: switch 1 -> prof-main is aborted by switch 2 -> prof-main (same target)
        selectEl.value = 'prof-main';
        const firstSwitch = onChange.call(selectEl);
        await new Promise((resolve) => setTimeout(resolve, 10));

        selectEl.value = 'prof-main';
        const secondSwitch = onChange.call(selectEl);
        releaseFirstModelGate();
        await Promise.all([firstSwitch, secondSwitch]);

        expect(extension_settings.connectionManager.selectedProfile).toBe('prof-main');

        // Case 2: from stable prof-main, switch A -> prof-aux is aborted by switch B -> prof-third which fails;
        // rollback must restore stable prof-main (not half-applied prof-aux).
        let releaseAbortedGate;
        const abortedGate = new Promise((resolve) => {
            releaseAbortedGate = resolve;
        });
        let phase2Calls = 0;
        slashCommands.model.callback = jest.fn(async () => {
            phase2Calls += 1;
            if (phase2Calls === 1) {
                await abortedGate;
                return '';
            }
            throw new Error('second concurrent target failed');
        });

        selectEl.value = 'prof-aux';
        const abortedSwitch = onChange.call(selectEl);
        await new Promise((resolve) => setTimeout(resolve, 10));

        selectEl.value = 'prof-third';
        const failingSwitch = onChange.call(selectEl);
        releaseAbortedGate();
        await Promise.all([abortedSwitch, failingSwitch]);

        expect(extension_settings.connectionManager.selectedProfile).toBe('prof-main');
        consoleErrorSpy.mockRestore();
    });

    test('registered deleteProfile skips internal confirm and rolls back chat profile deletion on saveSettings failure', async () => {
        Popup.show.confirm.mockClear();
        saveSettingsResult = { ok: false };
        emittedEvents.length = 0;

        const failed = await registeredExtensionApi.deleteProfile({ mode: 'chat', id: 'prof-aux' });
        expect(failed.ok).toBe(false);
        expect(Popup.show.confirm).not.toHaveBeenCalled();
        expect(extension_settings.connectionManager.profiles.some((p) => p.id === 'prof-aux')).toBe(true);
        expect(extension_settings.connectionManager.selectedProfile).toBe('prof-aux');
        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Aux Worker');
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_deleted')).toBe(false);

        saveSettingsResult = { ok: true };
        const deleted = await registeredExtensionApi.deleteProfile({ mode: 'chat', id: 'prof-aux' });
        expect(deleted).toEqual({ ok: true, deletedId: 'prof-aux', deletedName: 'Aux Worker' });
        expect(Popup.show.confirm).not.toHaveBeenCalled();
        expect(extension_settings.connectionManager.profiles.some((p) => p.id === 'prof-aux')).toBe(false);
        expect(extension_settings.connectionManager.selectedProfile).toBeNull();
        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('');
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_deleted')).toBe(true);
        expect(emittedEvents.some(([evt]) => evt === 'connection_profile_loaded')).toBe(true);
        expect(emittedEvents.some(([evt]) => evt === 'settings_updated')).toBe(true);
    });

    test('profile templates and toolbar tooltips contain no field-exclusion checkboxes or omitted-settings UI', () => {
        expect(profileHtml).not.toMatch(/type=["']checkbox["']/i);
        expect(profileHtml).not.toMatch(/name=["']exclude["']/i);
        expect(editHtml).not.toMatch(/type=["']checkbox["']/i);
        expect(editHtml).not.toMatch(/name=["']exclude["']/i);
        expect(viewHtml).not.toMatch(/Omitted Settings/i);

        expect(document.getElementById('update_connection_profile').title).toBe('Save current settings to this profile');
        expect(document.getElementById('edit_connection_profile').title).toBe('Rename connection profile');
        expect(document.getElementById('reload_connection_profile').title).toBe('Restore saved settings from this profile');
    });

    test('create dialog creates a full normalized cc profile without exclude property', async () => {
        slashCommands.api.callback = jest.fn(async () => 'openai');
        slashCommands.model.callback = jest.fn(async () => 'gpt-5-mini');
        popupInputResult = 'Fresh Profile';
        saveSettingsResult = { ok: true };
        renderExtensionTemplateAsync.mockClear();
        callGenericPopup.mockClear();

        document.getElementById('create_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        const profileRenderCall = renderExtensionTemplateAsync.mock.calls.find(([, tpl]) => tpl === 'profile');
        expect(profileRenderCall).toBeTruthy();
        expect(profileRenderCall[2]).toEqual({
            summary: [
                { key: 'api', labelKey: 'API', value: 'OpenAI' },
                { key: 'model', labelKey: 'Model', value: 'gpt-5-mini', mono: true },
            ],
            details: [],
        });

        const [, , suggestedName] = callGenericPopup.mock.calls[0];
        expect(suggestedName).toBe('openai gpt-5-mini');

        const created = extension_settings.connectionManager.profiles.find((p) => p.name === 'Fresh Profile');
        expect(created).toBeTruthy();
        expect(Object.hasOwn(created, 'exclude')).toBe(false);
        expect(created['function-calling-plain-text']).toBe('false');
        expect(created['prompt-post-processing']).toBe('none');
    });

    test('rename dialog is pure rename with no Save and Update button and no-ops when name is unchanged', async () => {
        callGenericPopup.mockClear();
        saveSettings.mockClear();
        emittedEvents.length = 0;
        popupInputResult = 'Aux Worker';

        document.getElementById('edit_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(callGenericPopup).toHaveBeenCalledTimes(1);
        const [, , defaultVal, popupOpts] = callGenericPopup.mock.calls[0];
        expect(defaultVal).toBe('Aux Worker');
        expect(popupOpts?.customButtons).toBeUndefined();
        expect(saveSettings).not.toHaveBeenCalled();
        expect(emittedEvents).toEqual([]);
    });

    test('normalizeConnectionProfile preserves legacy cc proxy fields while stripping foreign embed fields', () => {
        const legacyProfile = {
            mode: 'cc',
            api: 'openai',
            proxy: 'Legacy',
            'proxy-url': 'https://p.example',
            'proxy-password': 'pw',
            'jina-late-chunking': 'true',
        };

        const mutated = normalizeConnectionProfile(legacyProfile);

        expect(mutated).toBe(true);
        expect(legacyProfile.proxy).toBe('Legacy');
        expect(legacyProfile['proxy-url']).toBe('https://p.example');
        expect(legacyProfile['proxy-password']).toBe('pw');
        expect(legacyProfile).not.toHaveProperty('jina-late-chunking');
    });
});
