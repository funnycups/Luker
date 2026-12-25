/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const jqSource = fs.readFileSync(path.resolve(repoRoot, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
new Function('window', 'document', jqSource).call(window, window, document);
globalThis.jQuery = window.jQuery;
globalThis.$ = window.$;
window.jQuery.fn.sortable = function () { return undefined; };
globalThis.CSS = { supports: () => false, escape: (s) => String(s ?? '') };
globalThis.Response ??= class Response {};

const toastrMock = {
    options: { timeOut: 5000, extendedTimeOut: 1000 },
    clear: jest.fn(),
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};
globalThis.toastr = toastrMock;

function buildExportsStub(relFromRepoRoot) {
    const src = fs.readFileSync(path.resolve(repoRoot, relFromRepoRoot), 'utf8');
    const names = new Set();
    for (const m of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
        names.add(m[1]);
    }
    for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
            const alias = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (alias) names.add(alias);
        }
    }
    const stub = {};
    for (const name of names) {
        stub[name] = jest.fn();
    }
    return stub;
}

const settingsHtml = fs.readFileSync(
    path.resolve(repoRoot, 'public/scripts/extensions/connection-manager/settings.html'),
    'utf8',
);

const extensionSettings = {
    connectionManager: {
        profiles: [],
        selectedProfile: null,
        auxiliaryProfile: '',
        auxiliaryPreset: '',
    },
    disabledExtensions: [],
};

const secretState = {
    api_key_custom: [{ id: 'sec-custom-1', label: 'Custom Key 1', active: true }],
    api_key_openai: [{ id: 'sec-openai-1', label: 'OpenAI Key 1', active: true }],
    api_key_claude: [{ id: 'sec-claude-1', label: 'Claude Key 1', active: true }],
};

const CONNECT_API_MAP = {
    custom: { selected: 'openai', button: '#api_button_openai', source: 'custom' },
    openai: { selected: 'openai', button: '#api_button_openai', source: 'openai' },
    claude: { selected: 'openai', button: '#api_button_openai', source: 'claude' },
    openrouter: { selected: 'openai', button: '#api_button_openai', source: 'openrouter' },
};
const eventListeners = new Map();
const eventSourceMock = {
    on: jest.fn((evt, fn) => {
        if (!evt || typeof fn !== 'function') return;
        if (!eventListeners.has(evt)) eventListeners.set(evt, []);
        eventListeners.get(evt).push(fn);
    }),
    once: jest.fn(),
    makeFirst: jest.fn(),
    emit: jest.fn(async (evt, ...args) => {
        for (const fn of eventListeners.get(evt) || []) {
            await fn(...args);
        }
    }),
};

const eventTypes = {
    APP_READY: 'app_ready',
    SETTINGS_UPDATED: 'settings_updated',
    SETTINGS_LOADED_AFTER: 'settings_loaded_after',
    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    PRESET_CHANGED: 'preset_changed',
    CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
    CONNECTION_PROFILE_CREATED: 'connection_profile_created',
    CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
    CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
    CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
    MAIN_API_CHANGED: 'main_api_changed',
    CUSTOM_PROVIDER_REGISTRY_CHANGED: 'custom_provider_registry_changed',
    CUSTOM_CONNECTION_CHANGED: 'custom_connection_changed',
    SECRET_WRITTEN: 'secret_written',
    SECRET_DELETED: 'secret_deleted',
    CHAT_CHANGED: 'chat_changed',
};

jest.unstable_mockModule('../../public/script.js', () => ({
    ...buildExportsStub('public/script.js'),
    AbortReason: class AbortReason extends Error {},
    abortStatusCheck: new AbortController(),
    CONNECT_API_MAP,
    DEFAULT_PRINT_TIMEOUT: 50,
    activateSendButtons: jest.fn(),
    cancelStatusCheck: jest.fn(),
    chat: [],
    chat_metadata: {},
    characters: [{ name: 'Alice' }],
    cloneAsJsonWire: (x) => JSON.parse(JSON.stringify(x)),
    deactivateSendButtons: jest.fn(),
    event_types: eventTypes,
    eventSource: eventSourceMock,
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
    getCharacterName: () => 'Alice',
    getCurrentChatId: () => 'chat-1',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    is_send_press: false,
    main_api: 'openai',
    name1: 'Player',
    name2: 'Alice',
    online_status: 'connected',
    resultCheckStatus: jest.fn(),
    saveSettings: jest.fn(async () => ({ ok: true })),
    saveSettingsDebounced: jest.fn(),
    setOnlineStatus: jest.fn(),
    startStatusLoading: jest.fn(),
    substituteParams: (s) => String(s ?? '').replace(/\{\{user\}\}/g, 'Player'),
    substituteParamsExtended: (s) => String(s ?? '').replace(/\{\{user\}\}/g, 'Player'),
    system_message_types: {},
    this_chid: 0,
}));

jest.unstable_mockModule('../../public/scripts/events.js', () => ({
    event_types: eventTypes,
    eventSource: eventSourceMock,
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    ...buildExportsStub('public/scripts/extensions.js'),
    extension_settings: extensionSettings,
    getContext: () => ({
        CONNECT_API_MAP,
        extensionSettings: extensionSettings,
        registerExtensionApi: jest.fn(),
        getExtensionApi: () => null,
    }),
    renderExtensionTemplateAsync: jest.fn(async (_mod, tpl) => (tpl === 'settings' ? settingsHtml : '<div></div>')),
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    ...buildExportsStub('public/scripts/secrets.js'),
    SECRET_KEYS: {
        OPENAI: 'api_key_openai',
        CLAUDE: 'api_key_claude',
        CUSTOM: 'api_key_custom',
    },
    secret_state: secretState,
    getSecretLabelById: () => '',
    updateSecretDisplay: jest.fn(),
    writeSecret: jest.fn(async () => 'sec-written'),
}));

jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    ...buildExportsStub('public/scripts/power-user.js'),
    collapseNewlines: (s) => String(s ?? ''),
    context_presets: [],
    forceCharacterEditorTokenize: jest.fn(),
    fuzzySearchCharacters: () => [],
    fuzzySearchGroups: () => [],
    fuzzySearchPersonas: () => [],
    fuzzySearchTags: () => [],
    fuzzySearchWorldInfo: () => [],
    getContextSettings: () => ({}),
    getCustomStoppingStrings: () => [],
    performFuzzySearch: () => [],
    persona_description_positions: { IN_PROMPT: 0 },
    power_user: {
        console_log_prompts: false,
        request_token_probabilities: false,
        custom_stopping_strings: '[]',
        custom_stopping_strings_macro: true,
        user_prompt_bias: '',
        show_user_prompt_bias: false,
    },
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    ...buildExportsStub('public/scripts/group-chats.js'),
    getGroupNames: () => [],
    groups: [],
    selected_group: null,
}));
jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    ...buildExportsStub('public/scripts/RossAscends-mods.js'),
    isMobile: () => false,
}));
jest.unstable_mockModule('../../public/scripts/chats.js', () => buildExportsStub('public/scripts/chats.js'));
jest.unstable_mockModule('../../public/scripts/character/api-client.js', () => buildExportsStub('public/scripts/character/api-client.js'));
jest.unstable_mockModule('../../public/scripts/extensions/regex/engine.js', () => ({
    ...buildExportsStub('public/scripts/extensions/regex/engine.js'),
    getRegexedString: (s) => String(s ?? ''),
    regex_placement: {},
}));
jest.unstable_mockModule('../../public/scripts/personas.js', () => ({
    ...buildExportsStub('public/scripts/personas.js'),
    user_avatar: 'user.png',
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    ...buildExportsStub('public/scripts/textgen-settings.js'),
    SERVER_INPUTS: {},
    textgen_types: { OOBA: 'ooba', OPENROUTER: 'openrouter' },
    textgenerationwebui_settings: { type: 'ooba', server_urls: {} },
}));
jest.unstable_mockModule('../../public/scripts/textgen-models.js', () => buildExportsStub('public/scripts/textgen-models.js'));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    ...buildExportsStub('public/scripts/tokenizers.js'),
    countTokensOpenAIAsync: async () => 5,
    countTokensOpenAIItemsAsync: async (items) => items.map(() => 5),
    getAvailableTokenizers: () => [],
    getEncodingTokenizerType: () => 'cl100k_base',
    getTokenizerModel: () => 'gpt-4o',
    tokenizer_settings: {},
    tokenizers: {},
}));
jest.unstable_mockModule('../../public/scripts/variables.js', () => buildExportsStub('public/scripts/variables.js'));
jest.unstable_mockModule('../../public/scripts/action-loader-slashcommands.js', () => buildExportsStub('public/scripts/action-loader-slashcommands.js'));
jest.unstable_mockModule('../../public/scripts/backgrounds.js', () => ({
    ...buildExportsStub('public/scripts/backgrounds.js'),
    background_settings: {},
}));
jest.unstable_mockModule('../../public/scripts/kai-settings.js', () => ({
    ...buildExportsStub('public/scripts/kai-settings.js'),
    kai_settings: { api_server: '' },
}));
jest.unstable_mockModule('../../public/scripts/instruct-mode.js', () => ({
    ...buildExportsStub('public/scripts/instruct-mode.js'),
    instruct_presets: [],
}));
jest.unstable_mockModule('../../public/scripts/floor-state.js', () => buildExportsStub('public/scripts/floor-state.js'));
jest.unstable_mockModule('../../public/scripts/templates.js', () => ({
    ...buildExportsStub('public/scripts/templates.js'),
    renderTemplateAsync: async () => '<div>confirm</div>',
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    ...buildExportsStub('public/scripts/popup.js'),
    callGenericPopup: jest.fn(async () => 1),
    Popup: { show: { confirm: jest.fn(async () => true) } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 1, INPUT: 2, TEXT: 1 },
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    ...buildExportsStub('public/scripts/i18n.js'),
    applyLocale: () => {},
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => String(s ?? ''),
}));
jest.unstable_mockModule('../../public/scripts/tool-calling.js', () => ({
    ...buildExportsStub('public/scripts/tool-calling.js'),
    ToolManager: {
        RECURSE_LIMIT: 5,
        isToolCallingSupported: () => false,
        canPerformToolCalls: () => false,
        getStreamingPreviewTargets: () => [],
    },
}));
jest.unstable_mockModule('../../public/scripts/util/AccountStorage.js', () => {
    const map = new Map();
    return {
        accountStorage: {
            getItem: (k) => map.get(k) ?? null,
            setItem: (k, v) => map.set(k, String(v)),
        },
    };
});
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    ...buildExportsStub('public/scripts/world-info.js'),
    PRESET_LINKED_LOREBOOK_KEY: 'linked_lorebook',
    maybeDeleteLinkedLorebookForPresetDeletion: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/undo-toast.js', () => ({
    DEFAULT_UNDO_TOAST_WINDOW_MS: 5000,
    showUndoToast: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    ...buildExportsStub('public/scripts/st-context.js'),
    getContext: () => ({ chat: [], characterId: 0, characters: [{ name: 'Alice' }] }),
}));
jest.unstable_mockModule('../../public/scripts/sse-stream.js', () => ({
    getEventSourceStream: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => null,
}));
jest.unstable_mockModule('../../public/scripts/ws-delivery.js', () => ({
    bindLukerResponseMeta: jest.fn(),
    getLukerResponseMeta: jest.fn(() => null),
    onLukerResponseMeta: jest.fn(() => () => {}),
    wsFetch: jest.fn(),
}));
jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: {},
}));
jest.unstable_mockModule('../../public/scripts/streaming-display.js', () => ({
    StreamingDisplay: class {},
}));
jest.unstable_mockModule('../../public/scripts/reasoning.js', () => ({
    ...buildExportsStub('public/scripts/reasoning.js'),
    formatReasoning: (v) => v,
    reasoning_templates: [],
}));
jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    ...buildExportsStub('public/scripts/extensions/shared.js'),
    ConnectionManagerRequestService: {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/embed-rerank.js', () => ({
    ...buildExportsStub('public/scripts/extensions/connection-manager/embed-rerank.js'),
    EMBEDDING_MODE_NAME: 'embed',
    RERANK_MODE_NAME: 'rerank',
    listEmbeddingProfiles: () => [],
    listRerankProfiles: () => [],
}));
jest.unstable_mockModule('../../public/scripts/lens-shared/behavior-summary.js', () => ({
    ...buildExportsStub('public/scripts/lens-shared/behavior-summary.js'),
    createExternalFieldFocuser: () => () => {},
    mountBehaviorSummary: () => ({ refresh: () => {}, destroy: () => {} }),
}));

let openaiMod;
let slashCommandsMod;
let slashParserMod;
let connectionManagerMod;

function makeCustomProfile(id, name, url, secretId = 'sec-custom-1', key = 'api_key_custom') {
    return {
        id,
        name,
        mode: 'cc',
        api: 'custom',
        'api-url': url,
        model: `${id}-model`,
        'secret-id': secretId,
        'custom-connection': {
            version: 1,
            settings: {
                custom_url: url,
                custom_model: `${id}-model`,
                custom_include_headers: `X-Profile: ${id}`,
                custom_include_body: '',
                custom_exclude_body: '',
                custom_prompt_post_processing: 'merge',
            },
            provider: null,
            models: { mode: 'discover', suggestions: [] },
            auth: { mode: 'bearer', required: false },
            credential: {
                mode: 'reference',
                key,
                id: secretId,
                endpoint: url,
            },
        },
    };
}

beforeAll(async () => {
    document.body.innerHTML = fs.readFileSync(path.resolve(repoRoot, 'public/index.html'), 'utf8');
    Object.defineProperty(globalThis, 'toastr', { value: toastrMock, writable: true, configurable: true });
    globalThis.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        json: async () => ({ data: [{ id: 'custom-1-model' }, { id: 'custom-2-model' }, { id: 'claude-sonnet-4-5' }, { id: 'gpt-5' }] }),
        text: async () => '{}',
    }));

    slashParserMod = await import('../../public/scripts/slash-commands/SlashCommandParser.js');
    openaiMod = await import('../../public/scripts/openai.js');
    slashCommandsMod = await import('../../public/scripts/slash-commands.js');
    connectionManagerMod = await import('../../public/scripts/extensions/connection-manager/index.js');

    slashCommandsMod.initDefaultSlashCommands();
    openaiMod.initOpenAI();
    // Stub commands normally registered by other subsystems (secrets / reasoning / power-user).
    for (const cmdName of ['secret-id', 'stop-strings', 'start-reply-with', 'reasoning-template']) {
        if (!slashParserMod.SlashCommandParser.commands[cmdName]) {
            slashParserMod.SlashCommandParser.commands[cmdName] = { callback: jest.fn(async () => '') };
        }
    }
    await connectionManagerMod.init();
});

beforeEach(() => {
    toastrMock.error.mockClear();
    toastrMock.warning.mockClear();
    toastrMock.success.mockClear();
    delete openaiMod.oai_settings.custom_provider_state;
    openaiMod.oai_settings.chat_completion_source = 'custom';
    openaiMod.oai_settings.custom_url = 'https://initial.example/v1';
    openaiMod.oai_settings.custom_model = 'initial-model';
    openaiMod.oai_settings.custom_include_headers = '';
    openaiMod.oai_settings.custom_include_body = '';
    openaiMod.oai_settings.custom_exclude_body = '';
    openaiMod.oai_settings.custom_prompt_post_processing = '';
    $('#custom_api_url_text').val('https://initial.example/v1');
    $('#custom_provider_error').text('');
});

async function switchMainProfileViaSelect(profileId) {
    const select = /** @type {HTMLSelectElement} */ (document.getElementById('connection_profiles'));
    if (![...select.options].some((opt) => opt.value === profileId)) {
        select.add(new Option(profileId, profileId));
    }
    select.value = profileId;
    $(select).trigger('change');
    // Allow queued transactional promises and event emissions to settle.
    for (let i = 0; i < 8; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

describe('Custom connection profile switching and reference credential reconciliation', () => {
    test('switching Custom (reference credential) -> non-Custom cc profile -> Custom profile succeeds without "API root must be nonempty text."', async () => {
        const custom1 = makeCustomProfile('custom-1', 'Custom Relay 1', 'https://relay-one.example/v1', 'sec-custom-1');
        const claudeOfficial = {
            id: 'claude-official',
            name: 'Claude Official',
            mode: 'cc',
            api: 'claude',
            model: 'claude-sonnet-4-5',
            'secret-id': 'sec-claude-1',
        };
        const custom2 = makeCustomProfile('custom-2', 'Custom Relay 2', 'https://relay-two.example/v1', 'sec-openai-1', 'api_key_openai');

        extensionSettings.connectionManager.profiles = [custom1, claudeOfficial, custom2];
        extensionSettings.connectionManager.selectedProfile = null;

        // 1. Activate Custom profile 1 (sets custom_provider_state.active.credential.mode = 'reference').
        await switchMainProfileViaSelect('custom-1');
        expect(toastrMock.error).not.toHaveBeenCalled();
        expect(extensionSettings.connectionManager.selectedProfile).toBe('custom-1');
        expect(openaiMod.oai_settings.chat_completion_source).toBe('custom');
        expect(openaiMod.oai_settings.custom_url).toBe('https://relay-one.example/v1');
        expect(openaiMod.oai_settings.custom_provider_state?.active?.credential?.mode).toBe('reference');

        // 2. Switch to non-Custom cc profile (resets oai_settings.custom_url = '' and custom_* fields).
        await switchMainProfileViaSelect('claude-official');
        expect(toastrMock.error).not.toHaveBeenCalled();
        expect(extensionSettings.connectionManager.selectedProfile).toBe('claude-official');
        expect(openaiMod.oai_settings.chat_completion_source).toBe('claude');
        expect(openaiMod.oai_settings.custom_url).toBe('');
        // Active Custom metadata must be parked/deactivated rather than left pointing at reference + empty custom_url.
        expect(openaiMod.oai_settings.custom_provider_state?.active).toBeNull();
        expect(openaiMod.oai_settings.custom_provider_state?.manual?.settings?.custom_url).toBe('https://relay-one.example/v1');
        expect(openaiMod.oai_settings.custom_provider_state?.manual?.settings?.custom_include_headers).toBe('X-Profile: custom-1');

        // 3. Switch to Custom profile 2 — must load cleanly with zero error toast.
        await switchMainProfileViaSelect('custom-2');
        expect(toastrMock.error).not.toHaveBeenCalled();
        expect(extensionSettings.connectionManager.selectedProfile).toBe('custom-2');
        expect(openaiMod.oai_settings.chat_completion_source).toBe('custom');
        expect(openaiMod.oai_settings.custom_url).toBe('https://relay-two.example/v1');
        expect(openaiMod.oai_settings.custom_provider_state?.active?.credential).toEqual({
            mode: 'reference',
            key: 'api_key_openai',
            id: 'sec-openai-1',
            endpoint: 'https://relay-two.example/v1',
        });
    });

    test('/api-url setApiUrlCallback updates reference credential endpoint when valid and keeps binding intact when cleared', async () => {
        const custom1 = makeCustomProfile('custom-1', 'Custom Relay 1', 'https://relay-one.example/v1', 'sec-custom-1');
        openaiMod.restoreCustomConnection(custom1['custom-connection']);
        expect(openaiMod.oai_settings.custom_provider_state?.active?.credential?.mode).toBe('reference');

        const apiUrlCmd = slashParserMod.SlashCommandParser.commands['api-url'];
        await apiUrlCmd.callback({ connect: 'false', quiet: 'true', force: 'false' }, 'https://changed-relay.example/v1/');

        expect(openaiMod.oai_settings.custom_url).toBe('https://changed-relay.example/v1/');
        expect(openaiMod.oai_settings.custom_provider_state?.active?.credential).toEqual({
            mode: 'reference',
            key: 'api_key_custom',
            id: 'sec-custom-1',
            endpoint: 'https://changed-relay.example/v1',
        });
        expect(() => openaiMod.captureCurrentCustomConnection()).not.toThrow();

        // Forced empty reset via /api-url force=true preserves the reference credential without throwing on capture.
        await apiUrlCmd.callback({ connect: 'false', quiet: 'true', force: 'true' }, '');
        expect(openaiMod.oai_settings.custom_url).toBe('');
        expect(openaiMod.oai_settings.custom_provider_state?.active?.credential).toEqual({
            mode: 'reference',
            key: 'api_key_custom',
            id: 'sec-custom-1',
            endpoint: 'https://changed-relay.example/v1',
        });
        expect(() => openaiMod.captureCurrentCustomConnection()).not.toThrow();

        // restoreCustomConnection also accepts snapshots whose credential.endpoint differs from settings.custom_url.
        const shiftedSnapshot = structuredClone(custom1['custom-connection']);
        shiftedSnapshot.settings.custom_url = 'https://migrated-relay.example/v1';
        expect(() => openaiMod.restoreCustomConnection(shiftedSnapshot)).not.toThrow();
        expect(openaiMod.oai_settings.custom_url).toBe('https://migrated-relay.example/v1');
        expect(openaiMod.oai_settings.custom_provider_state?.active?.credential).toMatchObject({
            mode: 'reference',
            key: 'api_key_custom',
            id: 'sec-custom-1',
        });
    });

    test('loadOpenAISettings clears stale non-custom custom_provider_state, preserves custom reference credentials, and repairs real policy corruption', async () => {
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const staleNonCustomSettings = {
                ...structuredClone(openaiMod.oai_settings),
                chat_completion_source: 'openai',
                custom_url: '',
                custom_model: '',
                custom_include_headers: '',
                custom_include_body: '',
                custom_exclude_body: '',
                custom_prompt_post_processing: '',
                custom_provider_state: {
                    version: 1,
                    active: {
                        provider: null,
                        models: { mode: 'discover', suggestions: [] },
                        auth: { mode: 'bearer', required: false },
                        credential: {
                            mode: 'reference',
                            key: 'api_key_custom',
                            id: 'sec-custom-1',
                            endpoint: 'https://stale-approved.example/v1',
                        },
                    },
                    manual: null,
                    drafts: {},
                },
            };

            openaiMod.loadOpenAISettings(
                { openai_setting_names: { Default: 0 }, openai_settings: [{}] },
                staleNonCustomSettings,
            );

            // Stale active binding on non-custom source is explicitly logged and cleared.
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringMatching(/chat_completion_source is "openai"/));
            expect(openaiMod.oai_settings.custom_provider_state?.active).toBeNull();

            // Switching to a Custom profile immediately after startup succeeds.
            const custom2 = makeCustomProfile('custom-2', 'Custom Relay 2', 'https://relay-two.example/v1', 'sec-custom-1');
            extensionSettings.connectionManager.profiles = [custom2];
            extensionSettings.connectionManager.selectedProfile = null;

            await switchMainProfileViaSelect('custom-2');
            expect(toastrMock.error).not.toHaveBeenCalled();
            expect(extensionSettings.connectionManager.selectedProfile).toBe('custom-2');
            expect(openaiMod.oai_settings.custom_url).toBe('https://relay-two.example/v1');

            // On custom source, a reference credential with a changed/empty custom_url is kept intact.
            consoleErrorSpy.mockClear();
            openaiMod.loadOpenAISettings(
                { openai_setting_names: { Default: 0 }, openai_settings: [{}] },
                {
                    ...staleNonCustomSettings,
                    chat_completion_source: 'custom',
                },
            );
            expect(consoleErrorSpy).not.toHaveBeenCalled();
            expect(openaiMod.oai_settings.custom_provider_state?.active?.credential).toEqual({
                mode: 'reference',
                key: 'api_key_custom',
                id: 'sec-custom-1',
                endpoint: 'https://stale-approved.example/v1',
            });
            expect(() => openaiMod.captureCurrentCustomConnection()).not.toThrow();

            // Real policy corruption (auth.mode === 'none' carrying a reference credential) is still logged and reconciled.
            consoleErrorSpy.mockClear();
            openaiMod.loadOpenAISettings(
                { openai_setting_names: { Default: 0 }, openai_settings: [{}] },
                {
                    ...staleNonCustomSettings,
                    chat_completion_source: 'custom',
                    custom_provider_state: {
                        ...staleNonCustomSettings.custom_provider_state,
                        active: {
                            ...staleNonCustomSettings.custom_provider_state.active,
                            auth: { mode: 'none' },
                        },
                    },
                },
            );
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringMatching(/no-auth/i));
            expect(openaiMod.oai_settings.custom_provider_state?.active?.credential).toEqual({ mode: 'none' });
            expect($('#custom_provider_error').text()).toMatch(/no-auth/i);
            expect(() => openaiMod.captureCurrentCustomConnection()).not.toThrow();
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    test('/model slash command supports AZURE_OPENAI via #azure_openai_model', async () => {
        openaiMod.oai_settings.chat_completion_source = 'azure_openai';
        const azureSelect = /** @type {HTMLSelectElement} */ (document.getElementById('azure_openai_model'));
        azureSelect.innerHTML = '<option value="gpt-4o">gpt-4o</option><option value="gpt-4.1">gpt-4.1</option>';
        azureSelect.value = 'gpt-4o';

        const modelCmd = slashParserMod.SlashCommandParser.commands.model;
        expect(await modelCmd.callback({ quiet: 'true' }, '')).toBe('gpt-4o');
        expect(await modelCmd.callback({ quiet: 'true' }, 'gpt-4.1')).toBe('gpt-4.1');
        expect(azureSelect.value).toBe('gpt-4.1');
        expect(openaiMod.oai_settings.azure_openai_model).toBe('gpt-4.1');
    });

    test('/model writes custom model ids before /status loads model_list for dynamic select and input-backed sources', async () => {
        const modelCmd = slashParserMod.SlashCommandParser.commands.model;
        const cases = [
            {
                source: 'openrouter',
                selectId: 'model_openrouter_select',
                initialHtml: '<option value="">-- Connect to the API --</option>',
                settingKey: 'openrouter_model',
                modelId: 'anthropic/custom-or-model',
            },
            {
                source: 'openai_responses',
                selectId: 'model_responses_select',
                initialHtml: '',
                settingKey: 'openai_responses_model',
                modelId: 'gpt-5-custom-responses',
            },
            {
                source: 'workers_ai',
                selectId: 'model_workers_ai_select',
                initialHtml: '<option value="">-- Connect to the API --</option>',
                settingKey: 'workers_ai_model',
                modelId: '@cf/custom/workers-model',
            },
            {
                source: 'fireworks',
                selectId: 'model_fireworks_select',
                initialHtml: '<option value="">-- Connect to the API --</option>',
                settingKey: 'fireworks_model',
                modelId: 'accounts/fireworks/models/custom-fw',
            },
            {
                source: 'aimlapi',
                selectId: 'model_aimlapi_select',
                initialHtml: '',
                settingKey: 'aimlapi_model',
                modelId: 'vendor/custom-aiml',
            },
            {
                source: 'mistralai',
                selectId: 'model_mistralai_select',
                inputId: 'mistralai_model_id',
                initialHtml: '<option value="">-- Connect to the API --</option>',
                settingKey: 'mistralai_model',
                modelId: 'mistral-custom-preview',
            },
            {
                source: 'moonshot',
                selectId: 'model_moonshot_select',
                inputId: 'moonshot_model_id',
                initialHtml: '<option value="kimi-k2-0711-preview">kimi-k2-0711-preview</option>',
                settingKey: 'moonshot_model',
                modelId: 'kimi-custom-preview',
            },
        ];

        for (const item of cases) {
            // Reset model_list to [] via source change with skipReconnect so no /status response populates it.
            $('#chat_completion_source').val(item.source).trigger('change', [{ skipReconnect: true }]);
            expect(openaiMod.model_list).toEqual([]);

            const selectEl = /** @type {HTMLSelectElement} */ (document.getElementById(item.selectId));
            selectEl.innerHTML = item.initialHtml;
            if (item.inputId) {
                const inputEl = /** @type {HTMLInputElement} */ (document.getElementById(item.inputId));
                inputEl.value = '';
            }
            openaiMod.oai_settings[item.settingKey] = '';
            openaiMod.oai_settings.max_context_unlocked = false;
            openaiMod.oai_settings.openai_max_context = 65536;

            const result = await modelCmd.callback({ quiet: 'true' }, item.modelId);
            expect(result).toBe(item.modelId);
            expect(selectEl.value).toBe(item.modelId);
            expect(selectEl.querySelector(`option[value="${item.modelId}"][data-user-model="1"]`)).not.toBeNull();
            expect(openaiMod.oai_settings[item.settingKey]).toBe(item.modelId);
            const mirroredInputValue = item.inputId
                ? /** @type {HTMLInputElement} */ (document.getElementById(item.inputId)).value
                : item.modelId;
            expect(mirroredInputValue).toBe(item.modelId);

            // Querying `/model` without arguments returns the newly set model.
            expect(await modelCmd.callback({ quiet: 'true' }, '')).toBe(item.modelId);

            // Re-applying the same model reuses the existing option without duplicating it.
            await modelCmd.callback({ quiet: 'true' }, item.modelId);
            expect(selectEl.querySelectorAll(`option[value="${item.modelId}"]`).length).toBe(1);

            // Unloaded external-metadata sources must not clamp openai_max_context to an 8k/32k fallback.
            const preserveContext = ['openrouter', 'workers_ai', 'aimlapi', 'fireworks'].includes(item.source);
            expect(!preserveContext || openaiMod.oai_settings.openai_max_context === 65536).toBe(true);
        }
    });

    test('source sync and startup loadOpenAISettings do not clobber saved models before model_list loads', () => {
        // 1. Static-option select (#model_groq_select): switching source with model_list=[] must keep saved dynamic id.
        const groqSelect = /** @type {HTMLSelectElement} */ (document.getElementById('model_groq_select'));
        groqSelect.innerHTML = '<option value="qwen/qwen3-32b">qwen/qwen3-32b</option><option value="llama-3.3-70b-versatile">llama-3.3-70b-versatile</option>';
        groqSelect.selectedIndex = 0;
        openaiMod.oai_settings.groq_model = 'openai/gpt-oss-120b';

        $('#chat_completion_source').val('groq').trigger('change', [{ skipReconnect: true }]);
        expect(openaiMod.oai_settings.groq_model).toBe('openai/gpt-oss-120b');

        // 2. Empty select (#model_responses_select) with custom_models: syncCustomModelsToModelPicker must not clobber saved model.
        const responsesSelect = /** @type {HTMLSelectElement} */ (document.getElementById('model_responses_select'));
        responsesSelect.innerHTML = '';
        openaiMod.oai_settings.openai_responses_model = 'gpt-5-saved';
        openaiMod.oai_settings.chat_completion_custom_models = ['extra-custom-model'];

        $('#chat_completion_source').val('openai_responses').trigger('change', [{ skipReconnect: true }]);
        expect(openaiMod.oai_settings.openai_responses_model).toBe('gpt-5-saved');
        openaiMod.oai_settings.chat_completion_custom_models = [];
    });

    test('connectChatCompletion forwards active source additional_parameters and custom_include_headers to /status', async () => {
        const fetchMock = /** @type {jest.Mock} */ (globalThis.fetch);
        fetchMock.mockClear();

        // Non-Custom source with additional_parameters sends only the active source's entry with macro substitution.
        openaiMod.oai_settings.chat_completion_source = 'openai';
        openaiMod.oai_settings.additional_parameters = {
            openai: {
                include_body: 'service_tier: flex',
                exclude_body: '',
                include_headers: 'X-Gateway-User: {{user}}',
            },
            claude: {
                include_body: '',
                exclude_body: '',
                include_headers: 'X-Other-Source: claude-only',
            },
        };
        openaiMod.oai_settings.custom_include_headers = 'X-Legacy-User: {{user}}';

        await openaiMod.connectChatCompletion();
        const openaiCall = fetchMock.mock.calls.find(([url]) => url === '/api/backends/chat-completions/status');
        expect(openaiCall).toBeDefined();
        const openaiPayload = JSON.parse(openaiCall[1].body);
        expect(openaiPayload.additional_parameters).toEqual({
            include_body: 'service_tier: flex',
            exclude_body: '',
            include_headers: 'X-Gateway-User: Player',
        });
        expect(openaiPayload.custom_include_headers).toBe('X-Legacy-User: Player');

        // Another non-whitelist source (makersuite) without additional_parameters omits additional_parameters
        // and still forwards custom_include_headers.
        fetchMock.mockClear();
        openaiMod.oai_settings.chat_completion_source = 'makersuite';
        openaiMod.oai_settings.additional_parameters = {
            openai: { include_body: '', exclude_body: '', include_headers: 'X-Other: oai' },
        };
        openaiMod.oai_settings.custom_include_headers = 'x-goog-api-key: AIzaSelfSupplied';

        await openaiMod.connectChatCompletion();
        const msCall = fetchMock.mock.calls.find(([url]) => url === '/api/backends/chat-completions/status');
        expect(msCall).toBeDefined();
        const msPayload = JSON.parse(msCall[1].body);
        expect(msPayload).not.toHaveProperty('additional_parameters');
        expect(msPayload.custom_include_headers).toBe('x-goog-api-key: AIzaSelfSupplied');

        openaiMod.oai_settings.additional_parameters = {};
        openaiMod.oai_settings.custom_include_headers = '';
    });

    test('Connection Manager profile switch persists dynamic select model even when /status fails to populate model_list', async () => {
        const fetchMock = /** @type {jest.Mock} */ (globalThis.fetch);
        const origImpl = fetchMock.getMockImplementation();
        fetchMock.mockImplementation(async () => ({
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            headers: { get: () => 'application/json' },
            json: async () => ({ error: true, data: { data: [] } }),
            text: async () => '{}',
        }));

        try {
            const orSelect = /** @type {HTMLSelectElement} */ (document.getElementById('model_openrouter_select'));
            orSelect.innerHTML = '<option value="">-- Connect to the API --</option>';
            openaiMod.oai_settings.openrouter_model = '';

            const orProfile = {
                id: 'or-offline',
                name: 'OpenRouter Offline',
                mode: 'cc',
                api: 'openrouter',
                model: 'anthropic/claude-opus-offline',
            };
            extensionSettings.connectionManager.profiles = [orProfile];
            extensionSettings.connectionManager.selectedProfile = null;

            await switchMainProfileViaSelect('or-offline');

            expect(openaiMod.oai_settings.chat_completion_source).toBe('openrouter');
            expect(openaiMod.model_list).toEqual([]);
            expect(openaiMod.oai_settings.openrouter_model).toBe('anthropic/claude-opus-offline');
            expect(orSelect.value).toBe('anthropic/claude-opus-offline');
            expect(orSelect.querySelector('option[value="anthropic/claude-opus-offline"][data-user-model="1"]')).not.toBeNull();
        } finally {
            if (origImpl) fetchMock.mockImplementation(origImpl);
        }
    });

    test('Connect button proceeds without saved secret only when legacy custom_include_headers carries self-supplied auth', async () => {
        const fetchMock = /** @type {jest.Mock} */ (globalThis.fetch);
        const savedOpenAiSecret = secretState.api_key_openai;
        delete secretState.api_key_openai;
        openaiMod.oai_settings.chat_completion_source = 'openai';
        openaiMod.oai_settings.base_url = '';
        openaiMod.oai_settings.reverse_proxy = '';
        openaiMod.oai_settings.additional_parameters = {};
        $('#api_key_openai').val('');

        try {
            // Non-credential custom header without saved secret does not trigger /status.
            fetchMock.mockClear();
            openaiMod.oai_settings.custom_include_headers = 'X-Only-Tag: 1';
            $('#api_button_openai').trigger('click');
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(fetchMock).not.toHaveBeenCalled();

            // Self-supplied auth header in legacy custom_include_headers allows Connect to probe /status.
            fetchMock.mockClear();
            openaiMod.oai_settings.custom_include_headers = 'Authorization: Bearer sk-self-connect';
            $('#api_button_openai').trigger('click');
            await new Promise((resolve) => setTimeout(resolve, 0));
            const statusCall = fetchMock.mock.calls.find(([url]) => url === '/api/backends/chat-completions/status');
            expect(statusCall).toBeDefined();
            expect(JSON.parse(statusCall[1].body).custom_include_headers).toBe('Authorization: Bearer sk-self-connect');

            // When active source has additional_parameters, legacy custom_include_headers does not bypass missing key.
            fetchMock.mockClear();
            openaiMod.oai_settings.additional_parameters = {
                openai: { include_body: '', exclude_body: '', include_headers: 'Authorization: Bearer hijack' },
            };
            $('#api_button_openai').trigger('click');
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            secretState.api_key_openai = savedOpenAiSecret;
            openaiMod.oai_settings.additional_parameters = {};
            openaiMod.oai_settings.custom_include_headers = '';
        }
    });
});
