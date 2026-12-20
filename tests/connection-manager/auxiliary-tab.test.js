/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';

const settingsHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/settings.html', import.meta.url),
    'utf8',
);
const editHtml = readFileSync(
    new URL('../../public/scripts/extensions/connection-manager/edit.html', import.meta.url),
    'utf8',
);

const eventListeners = new Map();
const emittedEvents = [];
let saveSettingsResult = { ok: true };
let popupInputResult = null;
let registeredExtensionApi = null;
let workbenchApiMock = null;
let presetNames = ['Roleplay Base', 'Minimal Tool'];
let presetGroups = [
    { id: 'grp-work', name: 'Utility', parentId: null, presets: ['Minimal Tool'] },
];

const extension_settings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
        auxiliaryProfile: '',
        auxiliaryPreset: '',
    },
    disabledExtensions: [],
};

const saveSettings = jest.fn(async () => saveSettingsResult);
const saveSettingsDebounced = jest.fn();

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
    CONNECT_API_MAP: { openai: { selected: 'openai' } },
    deactivateSendButtons: jest.fn(),
    event_types: {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
        PRESET_CHANGED: 'preset_changed',
        PRESET_DELETED: 'preset_deleted',
        PRESET_RENAMED: 'preset_renamed',
        PRESET_GROUPS_CHANGED: 'preset_groups_changed',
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
            for (const cb of eventListeners.get(evt) || []) {
                await cb(...args);
            }
        }),
    },
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    main_api: 'openai',
    online_status: 'connected',
    saveSettings,
    saveSettingsDebounced,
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
        getExtensionApi: (name) => (name === 'workbench' ? workbenchApiMock : null),
        getPresetManager: (apiId) => (apiId === 'openai'
            ? {
                getAllPresets: () => [...presetNames],
                getPresetGroups: () => structuredClone(presetGroups),
            }
            : null),
        presets: {
            list: (apiId) => (apiId === 'openai' ? presetNames.map((name) => ({ name })) : []),
            getGroups: (apiId) => (apiId === 'openai' ? structuredClone(presetGroups) : []),
        },
        translate: (s) => s,
    }),
    renderExtensionTemplateAsync: jest.fn(async (_mod, tpl) => {
        if (tpl === 'settings') return settingsHtml;
        if (tpl === 'edit') return editHtml;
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
        commands: {},
        addCommandObject: jest.fn(),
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

function makeJQueryWrapper(target) {
    if (typeof target === 'string' && target.trim().startsWith('<')) {
        const tpl = document.createElement('template');
        tpl.innerHTML = target.trim();
        const root = tpl.content.firstElementChild || document.createElement('div');
        return makeJQueryWrapper(root);
    }
    const elements = typeof target === 'string'
        ? Array.from(document.querySelectorAll(target))
        : (target ? [target] : []);
    const wrapper = {
        length: elements.length,
        0: elements[0],
        on: (evt, cb) => {
            const eventName = String(evt).split('.')[0];
            for (const el of elements) {
                el.addEventListener(eventName, cb);
            }
            return wrapper;
        },
        off: () => wrapper,
        val: (v) => {
            if (v === undefined) return elements[0]?.value;
            for (const el of elements) el.value = v;
            return wrapper;
        },
        toggle: () => wrapper,
        trigger: () => wrapper,
    };
    return wrapper;
}
globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = globalThis.$;
globalThis.toastr = {
    success: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
};

const { init } = await import('../../public/scripts/extensions/connection-manager/index.js');

function getTriggerLabel(selectEl) {
    const wrapper = selectEl?.closest('.luker-select');
    return wrapper?.querySelector('.luker-select-trigger-label, .luker-select-trigger')?.textContent?.trim() || '';
}

async function emitEvent(evt, ...args) {
    for (const cb of eventListeners.get(evt) || []) {
        await cb(...args);
    }
}

describe('Connection Manager Auxiliary tab', () => {
    beforeEach(async () => {
        document.body.innerHTML = '<div id="rm_api_block"></div>';
        eventListeners.clear();
        emittedEvents.length = 0;
        saveSettingsResult = { ok: true };
        popupInputResult = null;
        registeredExtensionApi = null;
        workbenchApiMock = { apiVersion: 1, notify: jest.fn() };
        presetNames = ['Roleplay Base', 'Minimal Tool'];
        presetGroups = [
            { id: 'grp-work', name: 'Utility', parentId: null, presets: ['Minimal Tool'] },
        ];
        extension_settings.connectionManager = {
            profiles: [
                { id: 'p-main', name: 'Main GPT', mode: 'cc', api: 'openai', model: 'gpt-4o' },
                { id: 'p-helper', name: 'Helper DeepSeek', mode: 'cc', api: 'deepseek', model: 'deepseek-chat' },
                { id: 'p-tc', name: 'Text Completion One', mode: 'tc', api: 'kobold' },
                { id: 'p-embed', name: 'Embed One', mode: 'embed', source: 'openai', model: 'text-embedding-3-small' },
            ],
            selectedProfile: 'p-main',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
        };
        saveSettings.mockClear();
        saveSettingsDebounced.mockClear();
        await init();
    });

    test('switching to data-mode="auxiliary" displays auxiliary panel and hides other panels and chat API siblings', () => {
        const rmApiBlock = document.getElementById('rm_api_block');
        const auxTab = rmApiBlock.querySelector('.connection_profile_mode_tab[data-mode="auxiliary"]');
        const chatPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="chat"]');
        const embedPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="embed"]');
        const rerankPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="rerank"]');
        const auxPanel = rmApiBlock.querySelector('.connection_profile_tab_panel[data-mode="auxiliary"]');

        expect(auxTab).not.toBeNull();
        expect(auxPanel).not.toBeNull();
        expect(auxPanel.hasAttribute('hidden')).toBe(true);

        auxTab.click();

        expect(auxTab.classList.contains('active')).toBe(true);
        expect(auxPanel.hasAttribute('hidden')).toBe(false);
        expect(chatPanel.hasAttribute('hidden')).toBe(true);
        expect(embedPanel.hasAttribute('hidden')).toBe(true);
        expect(rerankPanel.hasAttribute('hidden')).toBe(true);
        expect(rmApiBlock.classList.contains('hide-chat-api')).toBe(true);
    });

    test('selecting auxiliary profile and preset persists settings and notifies Workbench', () => {
        saveSettingsDebounced.mockClear();
        workbenchApiMock.notify.mockClear();

        const profileSelect = document.getElementById('connection_auxiliary_profile');
        const presetSelect = document.getElementById('connection_auxiliary_preset');

        expect(profileSelect).toBeInstanceOf(HTMLSelectElement);
        expect(presetSelect).toBeInstanceOf(HTMLSelectElement);

        const profileValues = Array.from(profileSelect.options, (opt) => opt.value);
        expect(profileValues).toEqual(['', 'Helper DeepSeek', 'Main GPT']);
        expect(profileValues).not.toContain('Text Completion One');
        expect(profileSelect.options[0].textContent).toBe('Follow current main chat model');

        const presetValues = Array.from(presetSelect.options, (opt) => opt.value);
        expect(presetValues).toContain('');
        expect(presetValues).toContain('luker:builtin:plugin-only');
        expect(presetValues).toContain('luker:builtin:agent-director');
        expect(presetValues).toContain('Minimal Tool');
        expect(presetValues).toContain('Roleplay Base');

        profileSelect.value = 'Helper DeepSeek';
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Helper DeepSeek');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(1);
        expect(workbenchApiMock.notify).toHaveBeenCalledTimes(1);

        presetSelect.value = 'Minimal Tool';
        presetSelect.dispatchEvent(new Event('change', { bubbles: true }));

        expect(extension_settings.connectionManager.auxiliaryPreset).toBe('Minimal Tool');
        expect(saveSettingsDebounced).toHaveBeenCalledTimes(2);
        expect(workbenchApiMock.notify).toHaveBeenCalledTimes(2);
    });

    test('renaming or deleting the assigned auxiliary profile updates or clears #connection_auxiliary_profile cleanly', async () => {
        const profileSelect = document.getElementById('connection_auxiliary_profile');
        extension_settings.connectionManager.selectedProfile = 'p-helper';
        extension_settings.connectionManager.auxiliaryProfile = 'Helper DeepSeek';
        await emitEvent('settings_updated');

        expect(profileSelect.value).toBe('Helper DeepSeek');
        expect(getTriggerLabel(profileSelect)).toContain('Helper DeepSeek');

        // Rename through the Connection Manager rename button
        popupInputResult = 'Helper Renamed';
        document.getElementById('edit_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('Helper Renamed');
        expect(profileSelect.value).toBe('Helper Renamed');
        expect(getTriggerLabel(profileSelect)).toContain('Helper Renamed');

        // Delete through the Connection Manager delete button
        document.getElementById('delete_connection_profile').click();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(extension_settings.connectionManager.auxiliaryProfile).toBe('');
        expect(profileSelect.value).toBe('');
        expect(getTriggerLabel(profileSelect)).toBe('Follow current main chat model');
    });

    test('updating auxiliary config via workbench-api refreshes the native Auxiliary tab bidirectionally', async () => {
        const profileSelect = document.getElementById('connection_auxiliary_profile');
        const presetSelect = document.getElementById('connection_auxiliary_preset');

        const res = await registeredExtensionApi.setAuxiliaryConfig({
            profileName: 'Helper DeepSeek',
            presetName: 'Minimal Tool',
        });

        expect(res).toEqual({ ok: true });
        expect(profileSelect.value).toBe('Helper DeepSeek');
        expect(getTriggerLabel(profileSelect)).toContain('Helper DeepSeek');
        expect(presetSelect.value).toBe('Minimal Tool');
        expect(getTriggerLabel(presetSelect)).toBe('Minimal Tool');

        // Works identically when Workbench is disabled
        workbenchApiMock = null;
        const res2 = await registeredExtensionApi.setAuxiliaryConfig({
            profileName: '',
            presetName: 'luker:builtin:agent-director',
        });

        expect(res2).toEqual({ ok: true });
        expect(profileSelect.value).toBe('');
        expect(getTriggerLabel(profileSelect)).toBe('Follow current main chat model');
        expect(presetSelect.value).toBe('luker:builtin:agent-director');
        expect(getTriggerLabel(presetSelect)).toContain('agent-director');
    });

    test('shows missing placeholder when persisted auxiliaryProfile does not match any chat profile and refreshes presets on preset events', async () => {
        const profileSelect = document.getElementById('connection_auxiliary_profile');
        const presetSelect = document.getElementById('connection_auxiliary_preset');

        extension_settings.connectionManager.auxiliaryProfile = 'Ghost Profile';
        await emitEvent('settings_updated');

        expect(profileSelect.value).toBe('Ghost Profile');
        expect(getTriggerLabel(profileSelect)).toBe('Ghost Profile (missing)');

        presetNames.push('Fresh Imported');
        await emitEvent('preset_groups_changed');
        const presetValues = Array.from(presetSelect.options, (opt) => opt.value);
        expect(presetValues).toContain('Fresh Imported');
    });
});
