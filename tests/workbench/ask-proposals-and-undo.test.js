/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
} from '../util/browser-module-context.js';
import { detectFacet, detectQuickTier } from '../../public/scripts/lens-shared/settings-schema/core.js';

installDomReadyJQuery();

const EXT = fileURLToPath(new URL('../../public/scripts/extensions/', import.meta.url));
const POPUP_MOD = fileURLToPath(new URL('../../public/scripts/popup.js', import.meta.url));
const WORKBENCH_MOD = fileURLToPath(new URL('../../public/scripts/extensions/workbench/', import.meta.url));

jest.unstable_mockModule(`${EXT}orchestrator/lens/index.js`, () => ({
    createOrchWorkspace: () => ({ id: 'orch', title: 'Orchestration', mount: () => ({ destroy() {} }) }),
}));
jest.unstable_mockModule(`${EXT}connection-manager/profile-resolver.js`, () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule(POPUP_MOD, () => ({
    Popup: class {},
    callGenericPopup: async () => null,
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));

const extensionRegistry = createExtensionRegistry();
const eventListeners = new Map();

const state = {
    extensionSettings: {},
    chatCompletionSettings: {},
    powerUserSettings: { luker_onboarding_completed: [] },
    characters: [],
    characterId: -1,
    groupId: null,
    chat: [],
    chatMetadata: {},
    chatState: new Map(),
    secretsState: {},
    worldBooks: new Map(),
    globalPresets: new Map(),
    coldGlobalPresets: new Map(),
    selectedPresetRef: null,
    apiState: {
        selectedProfileId: 'chat-1',
        auxiliaryProfile: 'Fast Aux',
        auxiliaryPreset: '',
        profiles: [],
        embedProfiles: [],
        rerankProfiles: [],
    },
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    saveSettingsDebounced: jest.fn(),
    writeExtensionField: null,
    loadWorldInfo: null,
    saveWorldInfo: null,
    savePreset: null,
    ensurePresetHydrated: null,
    readPresetExtensions: null,
    setAuxiliaryConfig: null,
    requestToolTurn: null,
};

let activeWbRegistry = null;

function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function defaultWriteExtensionField(charIndex, key, updater) {
    const character = state.characters[charIndex];
    if (!character) return false;
    character.data ||= {};
    character.data.extensions ||= {};
    const prev = clone(character.data.extensions[key] ?? {});
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (next === activeCtx.constants.unset) {
        delete character.data.extensions[key];
    } else {
        character.data.extensions[key] = clone(next);
    }
    return true;
}

const REGEX_SCRIPT_TYPES = Object.freeze({ GLOBAL: 0, SCOPED: 1, PRESET: 2 });

function readLivePresetSnapshot() {
    const ref = state.selectedPresetRef;
    if (!ref || !ref.name) return null;
    if (ref.origin?.kind === 'character') {
        const ch = state.characters.find(c => c?.avatar === ref.origin.avatar);
        const list = ch?.data?.extensions?.luker?.presets?.openai?.presets || [];
        const body = list.find(p => p?.name === ref.name);
        if (!body) return null;
        return {
            ref: clone(ref),
            body: clone(body),
            source: 'character',
            selected: true,
            stored: true,
        };
    }
    const body = state.globalPresets.get(ref.name);
    if (!body) return null;
    return {
        ref: { collection: 'openai', name: ref.name, origin: { kind: 'global' } },
        body: clone(body),
        source: 'live',
        selected: true,
        stored: true,
    };
}

function readStoredPresetSnapshot(ref) {
    if (!ref || !ref.name) return null;
    if (ref.origin?.kind === 'character') {
        const ch = state.characters.find(c => c?.avatar === ref.origin.avatar);
        const list = ch?.data?.extensions?.luker?.presets?.openai?.presets || [];
        const body = list.find(p => p?.name === ref.name);
        if (!body) return null;
        return { ref: clone(ref), body: clone(body), source: 'character', stored: true };
    }
    const body = state.globalPresets.get(ref.name);
    if (!body) return null;
    return { ref: { collection: 'openai', name: ref.name, origin: { kind: 'global' } }, body: clone(body), source: 'stored', stored: true };
}

async function defaultSavePreset(ref, body) {
    if (!ref?.name) return { ok: false };
    if (body?._summary === true) {
        throw new Error(`Cannot save preset "${ref.name}": received unhydrated summary stub`);
    }
    if (ref.origin?.kind === 'character') {
        const ch = state.characters.find(c => c?.avatar === ref.origin.avatar);
        if (!ch) return { ok: false };
        ch.data ||= {};
        ch.data.extensions ||= {};
        ch.data.extensions.luker ||= {};
        ch.data.extensions.luker.presets ||= {};
        ch.data.extensions.luker.presets.openai ||= { presets: [] };
        const arr = ch.data.extensions.luker.presets.openai.presets;
        const idx = arr.findIndex(p => p?.name === ref.name);
        const stored = { ...clone(body), name: ref.name };
        if (idx >= 0) arr[idx] = stored;
        else arr.push(stored);
        return { ok: true, ref: clone(ref), mode: 'character', body: clone(stored) };
    }
    const stored = clone(body);
    state.globalPresets.set(ref.name, stored);
    return { ok: true, ref: { collection: 'openai', name: ref.name, origin: { kind: 'global' } }, mode: 'global', body: clone(stored) };
}

const activeCtx = {
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    get extensionSettings() { return state.extensionSettings; },
    get chatCompletionSettings() { return state.chatCompletionSettings; },
    get powerUserSettings() { return state.powerUserSettings; },
    get characters() { return state.characters; },
    get characterId() { return state.characterId; },
    get groupId() { return state.groupId; },
    get chat() { return state.chat; },
    get chatMetadata() { return state.chatMetadata; },
    currentUser: { handle: 'default-user' },
    settingsReady: true,
    accountsEnabled: false,
    getCurrentChatId: () => 'chat-1',
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat-1' }),
    getChatState: async (ns, opts = {}) => {
        const key = `${JSON.stringify(opts?.target ?? 'active')}::${ns}`;
        return { ok: true, state: clone(state.chatState.get(key) ?? null) };
    },
    setChatState: async () => ({ ok: true }),
    patchChatState: async () => ({ ok: true }),
    updateChatState: async (ns, updater, opts = {}) => {
        const key = `${JSON.stringify(opts?.target ?? 'active')}::${ns}`;
        const cur = state.chatState.get(key) ?? null;
        const base = cur && typeof cur === 'object' && !Array.isArray(cur) ? clone(cur) : {};
        const next = await updater(base);
        if (next == null) return { ok: true, state: base, updated: false };
        state.chatState.set(key, clone(next));
        return { ok: true, state: clone(next), updated: true };
    },
    deleteChatState: async (ns, opts = {}) => {
        const key = `${JSON.stringify(opts?.target ?? 'active')}::${ns}`;
        state.chatState.delete(key);
        return { ok: true };
    },
    get iterationLibrary() {
        return state.requestToolTurn ? { runner: { requestToolTurn: state.requestToolTurn } } : undefined;
    },
    saveSettings: (...args) => state.saveSettings(...args),
    saveSettingsDebounced: (...args) => state.saveSettingsDebounced(...args),
    writeExtensionField: (...args) => (state.writeExtensionField || defaultWriteExtensionField)(...args),
    loadWorldInfo: async (book) => {
        if (state.loadWorldInfo) return state.loadWorldInfo(book);
        const found = state.worldBooks.get(book);
        return found ? clone(found) : null;
    },
    saveWorldInfo: async (book, data, immediately) => {
        if (state.saveWorldInfo) return state.saveWorldInfo(book, data, immediately);
        state.worldBooks.set(book, clone(data));
    },
    getWorldInfoNames: () => [...state.worldBooks.keys()],
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
    secrets: { get state() { return state.secretsState; } },
    worldInfoEntry: {
        template: () => ({}),
        setGlobalSelection: async () => false,
    },
    regex: {
        SCRIPT_TYPES: REGEX_SCRIPT_TYPES,
        placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        registerManagedRegexProvider: () => ({ setScripts: () => {}, unregister: () => {} }),
        registerRegexProvider: () => ({ refresh: () => {}, unregister: () => {} }),
        getScriptsByType: (type, { allowedOnly = false } = {}) => {
            if (type === REGEX_SCRIPT_TYPES.GLOBAL) {
                return clone(state.extensionSettings.regex || []);
            }
            if (type === REGEX_SCRIPT_TYPES.SCOPED) {
                const ch = !state.groupId ? state.characters[state.characterId] : null;
                if (!ch) return [];
                if (allowedOnly && !state.extensionSettings.character_allowed_regex?.includes(ch.avatar)) return [];
                return clone(ch.data?.extensions?.regex_scripts || []);
            }
            if (type === REGEX_SCRIPT_TYPES.PRESET) {
                const live = readLivePresetSnapshot();
                if (!live) return [];
                if (allowedOnly && !state.extensionSettings.preset_allowed_regex?.openai?.includes(live.ref.name)) return [];
                return clone(live.body?.extensions?.regex_scripts || []);
            }
            return [];
        },
        getScripts: () => [],
    },
    connectionProfiles: {
        list: () => state.apiState.profiles,
        embedding: { upsert: () => null },
        rerank: { upsert: () => null },
    },
    presets: {
        builtins: {
            list: () => [
                { id: 'plugin-only', ref: 'luker:builtin:plugin-only', titleKey: 'Built-in plugin-only' },
                { id: 'agent-director', ref: 'luker:builtin:agent-director', titleKey: 'Built-in agent-director' },
            ],
            resolvePluginPreset: (v) => String(v || ''),
        },
        list: (col) => (col === 'openai'
            ? [...state.globalPresets.keys()].map(name => ({ collection: 'openai', name, origin: { kind: 'global' } }))
            : []),
        getLive: (col) => (col === 'openai' ? readLivePresetSnapshot() : null),
        getStored: (ref) => readStoredPresetSnapshot(ref),
        readExtensions: (ref, path) => {
            if (state.readPresetExtensions) return state.readPresetExtensions(ref, path);
            // Simulate preset-manager readPresetExtensionField dropping origin and reading global library
            const preset = state.globalPresets.get(ref?.name);
            if (!preset || preset._summary === true) return null;
            const ext = preset.extensions || {};
            return path ? (clone(ext[path]) ?? null) : clone(ext);
        },
        save: (ref, body) => (state.savePreset ? state.savePreset(ref, body) : defaultSavePreset(ref, body)),
    },
    ensurePresetHydrated: async (apiId, name) => {
        if (state.ensurePresetHydrated) return await state.ensurePresetHydrated(apiId, name);
        if (apiId !== 'openai' || !name) return null;
        if (state.coldGlobalPresets.has(name)) {
            const hydrated = clone(state.coldGlobalPresets.get(name));
            state.globalPresets.set(name, clone(hydrated));
            return hydrated;
        }
        const cur = state.globalPresets.get(name);
        return cur && cur._summary !== true ? clone(cur) : null;
    },
    getPresetManager: () => ({ getAllPresets: () => [...state.globalPresets.keys()] }),
    skills: { list: async () => [] },
    addLocaleData: () => {},
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en',
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    getExtensionApi: (name) => {
        if (name === 'workbench') {
            return activeWbRegistry
                ? {
                    apiVersion: 1,
                    registerSettings: (def) => activeWbRegistry.registerSettings(def),
                    registerWorkspace: (def) => activeWbRegistry.registerWorkspace(def),
                    registerIterateTarget: (def) => activeWbRegistry.registerIterateTarget(def),
                    registerAskProvider: (def) => activeWbRegistry.registerAskProvider(def),
                    registerSuggestRuleProvider: (def) => activeWbRegistry.registerSuggestRuleProvider(def),
                    notify: () => activeWbRegistry.notify(),
                    open: (opts) => activeWbRegistry.open(opts),
                }
                : null;
        }
        if (name === 'connection-manager') {
            return {
                getState: () => state.apiState,
                setAuxiliaryConfig: async (cfg) => {
                    if (state.setAuxiliaryConfig) return state.setAuxiliaryConfig(cfg);
                    const prevProf = state.apiState.auxiliaryProfile;
                    const prevPres = state.apiState.auxiliaryPreset;
                    if (Object.hasOwn(cfg, 'profileName') && cfg.profileName !== undefined) {
                        state.apiState.auxiliaryProfile = String(cfg.profileName ?? '').trim();
                    }
                    if (Object.hasOwn(cfg, 'presetName') && cfg.presetName !== undefined) {
                        state.apiState.auxiliaryPreset = String(cfg.presetName ?? '').trim();
                    }
                    try {
                        const saved = await state.saveSettings();
                        if (saved && saved.ok === false) {
                            state.apiState.auxiliaryProfile = prevProf;
                            state.apiState.auxiliaryPreset = prevPres;
                            return saved;
                        }
                        return { ok: true };
                    } catch (err) {
                        state.apiState.auxiliaryProfile = prevProf;
                        state.apiState.auxiliaryPreset = prevPres;
                        return { ok: false, error: String(err?.message || err) };
                    }
                },
            };
        }
        return extensionRegistry.getExtensionApi(name);
    },
    eventSource: {
        on(evt, fn) {
            if (!eventListeners.has(evt)) eventListeners.set(evt, new Set());
            eventListeners.get(evt).add(fn);
        },
        off(evt, fn) { eventListeners.get(evt)?.delete(fn); },
        removeListener(evt, fn) { eventListeners.get(evt)?.delete(fn); },
        emit(evt, ...args) { for (const fn of [...(eventListeners.get(evt) || [])]) fn(...args); },
    },
    eventTypes: {
        APP_READY: 'app_ready',
        SETTINGS_UPDATED: 'settings_updated',
        CHAT_CHANGED: 'chat_changed',
        CHARACTER_PAGE_LOADED: 'character_page_loaded',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    },
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: {},
    },
};

installBrowserModuleContext(() => activeCtx);

const { createWorkbenchRegistry, defaultRegistry } = await import(`${WORKBENCH_MOD}registry.js`);
const { createHistory } = await import(`${WORKBENCH_MOD}model/history.js`);
const {
    ASK_PROPOSAL_TOOL_NAMES,
    buildAskProposalTools,
    validateAndStageProposal,
    proposalDedupeKey,
    describeProposal,
    readRegexScopeScripts,
    readRegexScopeScriptsAsync,
} = await import(`${WORKBENCH_MOD}model/ask-proposals.js`);
const {
    ASK_ACTIONS_UNDO_KIND,
    preflightValidateProposals,
    executeAskProposals,
    undoAskProposals,
} = await import(`${WORKBENCH_MOD}model/ask-executors.js`);
const {
    askTools,
    askSystemPrompt,
    runAsk,
    readLabel,
} = await import(`${WORKBENCH_MOD}model/ask.js`);
const { createAskPage } = await import(`${WORKBENCH_MOD}pages/ask.js`);
const { mountWorkbench } = await import(`${WORKBENCH_MOD}app.js`);
const { createLukerSource } = await import(`${WORKBENCH_MOD}source-luker.js`);

const mgMainMod = await import(`${EXT}memory-graph/main.js`);
const mgSettingsDefMod = await import(`${EXT}memory-graph/settings-def.js`);
const orchDefaultsMod = await import(`${EXT}orchestrator/defaults.js`);
const orchPresetLibMod = await import(`${EXT}orchestrator/preset-library.js`);
const { ORCHESTRATOR_SETTINGS_DEF } = await import(`${EXT}orchestrator/settings-def.js`);
const searchProvidersMod = await import(`${EXT}search-tools/providers.js`);
const { createSearchToolsSettingsUi } = await import(`${EXT}search-tools/settings-ui.js`);
const { initSettingsUi: initSdSettingsUi } = await import(`${EXT}stable-diffusion/illustration/settings-ui.js`);

const { defaultSettings: mgDefaults, getDefaultNodeTypeSchema } = mgMainMod;
const { MEMORY_SETTINGS_DEF } = mgSettingsDefMod;
const { defaultSettings: orchDefaults } = orchDefaultsMod;
const { migrateGlobalLegacyToLibraries } = orchPresetLibMod;
const { SEARCH_PROVIDERS, getSearchProviderDefinition, normalizeFieldValue, normalizeProviderConfig } = searchProvidersMod;

function replaceInPlace(target, next) {
    for (const k of Object.keys(target)) delete target[k];
    Object.assign(target, next);
}

function registerAllQuickExtensions(registry) {
    activeWbRegistry = registry;
    const hMg = registry.registerSettings(MEMORY_SETTINGS_DEF);
    const hOrch = registry.registerSettings(ORCHESTRATOR_SETTINGS_DEF);

    const searchUi = createSearchToolsSettingsUi({
        DEFAULT_SETTINGS: state.extensionSettings.search_tools,
        MODULE_NAME: 'search_tools',
        STATUS_ID: 'search_tools_status',
        STYLE_ID: 'search_tools_style',
        UI_BLOCK_ID: 'search_tools_settings',
        clampInteger: (v, min, max, fb) => {
            const n = Number.parseInt(String(v ?? ''), 10);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
        },
        ensureSharedLorebook: async () => null,
        escapeHtml: (x) => String(x ?? ''),
        extension_prompt_roles: activeCtx.constants.promptRoles,
        getAvailableSearchProviders: () => SEARCH_PROVIDERS,
        getConnectionProfileOptions: () => '',
        getContext: () => activeCtx,
        getOpenAIPresetOptions: () => '',
        getProviderDefinition: getSearchProviderDefinition,
        getProviderSettings: (st, id) => normalizeProviderConfig(id || st.provider, st.providers?.[id || st.provider]),
        getSettings: () => state.extensionSettings.search_tools,
        hasConfiguredSecret: (key) => Boolean(state.secretsState?.[key]?.length || state.secretsState?.[key]),
        i18n: (x) => String(x ?? ''),
        i18nFormat: (k, ...vals) => String(k ?? '').replace(/\$\{(\d+)\}/g, (_, i) => String(vals[Number(i)] ?? '')),
        listManagedEntries: () => [],
        manuallyDeleteManagedEntries: async () => {},
        manuallyResetManagedEntries: async () => {},
        getManagedEntriesSnapshot: () => [],
        POPUP_TYPE: { DISPLAY: 1 },
        Popup: { show: { confirm: async () => true } },
        normalizeFieldValue,
        normalizeLorebookPosition: (v) => Number(v),
        normalizeLorebookRole: (v) => Number(v),
        normalizeProvider: (v) => getSearchProviderDefinition(v).id,
        normalizeWhitespace: (x) => String(x ?? '').trim(),
        runSettingsBatch: (fn) => fn(),
        saveSettingsDebounced: (...args) => activeCtx.saveSettingsDebounced?.(...args),
        showRunPanel: () => {},
        syncSharedLorebookForCurrentChat: async () => {},
        syncSharedLorebookForLoadedChat: async () => {},
        world_info_position: activeCtx.constants.wiPosition,
    });
    searchUi.ensureUi();

    const sdUi = initSdSettingsUi({
        context: () => activeCtx,
        settings: state.extensionSettings.sd.illustration,
        sdSettings: () => state.extensionSettings.sd,
        saveSettings: () => activeCtx.saveSettingsDebounced?.(),
        currentPreset: () => state.extensionSettings.sd.illustration.presets[0] || null,
        onEnabledChange: () => {},
        onFunctionToolChanged: () => {},
    });

    return () => {
        hMg?.unregister?.();
        hOrch?.unregister?.();
        searchUi.destroy?.();
        sdUi?.destroy?.();
    };
}

let cleanupRegistry = null;
let testRegistry = null;
const mountedWorkbenches = [];
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
    globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));
    if (!globalThis.CSS) globalThis.CSS = {};
    if (typeof globalThis.CSS.escape !== 'function') {
        globalThis.CSS.escape = (s) => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, c => `\\${c}`);
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    }
    localStorage.clear();
    globalThis.toastr = { success: jest.fn(), warning: jest.fn(), error: jest.fn() };
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    eventListeners.clear();
    defaultRegistry.reset();
    testRegistry = createWorkbenchRegistry();

    state.saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
    state.saveSettingsDebounced = jest.fn();
    state.writeExtensionField = null;
    state.loadWorldInfo = null;
    state.saveWorldInfo = null;
    state.savePreset = null;
    state.ensurePresetHydrated = null;
    state.readPresetExtensions = null;
    state.setAuxiliaryConfig = null;
    state.requestToolTurn = null;
    state.chatState.clear();
    state.coldGlobalPresets.clear();
    state.groupId = null;

    replaceInPlace(state.powerUserSettings, { luker_onboarding_completed: [] });
    replaceInPlace(state.chatCompletionSettings, {
        chat_completion_source: 'openai',
        preset_settings_openai: 'Default',
        temp_openai: 1.0,
        openai_max_tokens: 1024,
        openai_max_context: 8192,
        stream_openai: true,
        show_thoughts: true,
        function_calling: false,
    });
    replaceInPlace(state.secretsState, {});

    const orch = clone(orchDefaults);
    migrateGlobalLegacyToLibraries(orch);

    replaceInPlace(state.extensionSettings, {
        disabledExtensions: [],
        regex: [
            { id: 'g-1', scriptName: 'Global Clean', findRegex: '/foo/g', replaceString: 'bar', disabled: false },
            { id: 'g-shared', scriptName: 'Shared Name', findRegex: '/a/g', replaceString: 'b', disabled: false },
            { id: 'g-dup-1', scriptName: 'Dup Script', findRegex: '/1/g', replaceString: 'x', disabled: false },
            { id: 'g-dup-2', scriptName: 'Dup Script', findRegex: '/2/g', replaceString: 'y', disabled: true },
        ],
        character_allowed_regex: [],
        preset_allowed_regex: { openai: [] },
        memory_graph: {
            ...clone(mgDefaults),
            nodeTypeSchema: getDefaultNodeTypeSchema(),
            enabled: false,
        },
        memory_lens: {},
        orchestrator: {
            ...orch,
            enabled: false,
        },
        search_tools: {
            enabled: false,
            preRequestEnabled: false,
            provider: 'ddg',
            providers: {},
        },
        sd: {
            wand_visible: true,
            command_visible: true,
            interactive_mode: false,
            function_tool: false,
            illustration: {
                enabled: false,
                autoGenerate: false,
                activePresetId: 'default',
                presets: [{ id: 'default', name: 'Default Style' }],
            },
        },
        workbench: {
            uiMode: 'simple',
            ai: { default: { connection: '', preset: '' }, ask: { connection: '', preset: '' } },
        },
    });

    state.characters = [
        {
            name: 'Alice',
            avatar: 'alice.png',
            data: {
                name: 'Alice',
                extensions: {
                    regex_scripts: [
                        { id: 'c-1', scriptName: 'Card Status Strip', findRegex: '/s/g', replaceString: '', disabled: true },
                        { id: 'c-shared', scriptName: 'Shared Name', findRegex: '/c/g', replaceString: 'd', disabled: false },
                    ],
                },
            },
        },
    ];
    state.characterId = 0;

    state.worldBooks = new Map([
        ['Alice Lore', {
            entries: {
                '0': { uid: 0, comment: 'Dragon Lore', key: ['dragon', 'wyrm'], content: 'Fire breath', disable: true },
                '1': { uid: 1, comment: 'Castle', key: ['citadel'], content: 'Stone walls', disable: false },
            },
        }],
    ]);

    state.globalPresets = new Map([
        ['Default', {
            name: 'Default',
            prompts: [
                { identifier: 'main', name: 'Main Prompt', role: 'system', content: 'Base' },
                { identifier: 'nsfw', name: 'NSFW Toggle', role: 'system', content: 'Adult' },
                { identifier: 'orphan', name: 'Orphan Entry', role: 'system', content: 'Unused' },
            ],
            prompt_order: [
                { character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'nsfw', enabled: true }] },
                { character_id: 100000, order: [{ identifier: 'main', enabled: true }, { identifier: 'nsfw', enabled: false }] },
            ],
            extensions: {
                regex_scripts: [
                    { id: 'p-1', scriptName: 'Preset Trim', findRegex: '/p/g', replaceString: '', disabled: false },
                ],
            },
        }],
        ['CleanHelper', { name: 'CleanHelper', prompts: [], prompt_order: [] }],
    ]);
    state.selectedPresetRef = { collection: 'openai', name: 'Default', origin: { kind: 'global' } };

    state.apiState = {
        selectedProfileId: 'chat-1',
        auxiliaryProfile: 'Fast Aux',
        auxiliaryPreset: '',
        profiles: [
            { id: 'chat-1', name: 'Main Claude', mode: 'cc', api: 'claude', model: 'claude-sonnet-4' },
            { id: 'chat-2', name: 'Fast Aux', mode: 'cc', api: 'openai', model: 'gpt-4o-mini' },
        ],
        embedProfiles: [
            { id: 'emb-1', name: 'Local Embed', mode: 'embed', api: 'ollama', model: 'mxbai-embed-large' },
            { id: 'emb-dup-a', name: 'Shared Embed', mode: 'embed', api: 'openai', model: 'text-embedding-3-small' },
            { id: 'emb-dup-b', name: 'Shared Embed', mode: 'embed', api: 'custom', model: 'bge-m3' },
        ],
        rerankProfiles: [
            { id: 'rr-1', name: 'Cohere Rerank', mode: 'rerank', api: 'cohere', model: 'rerank-v3.5' },
            { id: 'rr-dup-a', name: 'Shared Rerank', mode: 'rerank', api: 'cohere', model: 'rerank-v3.5' },
            { id: 'rr-dup-b', name: 'Shared Rerank', mode: 'rerank', api: 'custom', model: 'bge-reranker' },
        ],
    };

    cleanupRegistry = registerAllQuickExtensions(testRegistry);
});

afterEach(() => {
    while (mountedWorkbenches.length > 0) {
        mountedWorkbenches.pop()?.close?.();
    }
    cleanupRegistry?.();
    cleanupRegistry = null;
    activeWbRegistry = null;
    defaultRegistry.reset();
});

describe('Ask domain-split proposal tools & transactional undo', () => {
    test('1. Privacy gating hides plugin and content proposal tools by sources and quick module availability', () => {
        const all = buildAskProposalTools({ sources: {}, registry: testRegistry, ctx: activeCtx });
        expect(all.map(t => t.function.name)).toEqual(ASK_PROPOSAL_TOOL_NAMES);

        // Gemini schema sanitization keeps anyOf and strips oneOf: verify wb_propose_chat_setting uses anyOf
        const chatTool = all.find(t => t.function.name === 'wb_propose_chat_setting');
        const valueProp = chatTool.function.parameters.properties.value;
        expect(valueProp.anyOf).toEqual([{ type: 'boolean' }, { type: 'number' }]);
        expect(valueProp.oneOf).toBeUndefined();

        const noPlugins = buildAskProposalTools({
            sources: { plugins: false, content: true },
            registry: testRegistry,
            ctx: activeCtx,
        });
        expect(noPlugins.map(t => t.function.name)).toEqual([
            'wb_propose_chat_setting',
            'wb_propose_toggle_item',
        ]);

        const noContent = buildAskProposalTools({
            sources: { plugins: true, content: false },
            registry: testRegistry,
            ctx: activeCtx,
        });
        expect(noContent.map(t => t.function.name)).toEqual([
            'wb_propose_bundle',
            'wb_propose_feature_setting',
            'wb_propose_model_assignment',
        ]);

        const emptyReg = createWorkbenchRegistry();
        const noModules = buildAskProposalTools({ sources: {}, registry: emptyReg, ctx: activeCtx });
        expect(noModules.map(t => t.function.name)).toEqual([
            'wb_propose_chat_setting',
            'wb_propose_model_assignment',
            'wb_propose_toggle_item',
        ]);
    });

    test('2. Structured validation rejects invalid arguments without silent clamping or dropping', async () => {
        // Invalid bundle & missing module requirement
        const badBundle = await validateAndStageProposal(
            'wb_propose_bundle',
            { bundle_id: 'does-not-exist', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badBundle.ok).toBe(false);
        expect(badBundle.code).toBe('unknown_bundle');
        expect(badBundle.valid_options).toContain('long-story-memory');

        state.extensionSettings.disabledExtensions = ['memory-graph'];
        const disabledBundle = await validateAndStageProposal(
            'wb_propose_bundle',
            { bundle_id: 'long-story-memory', reason: 'need memory' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(disabledBundle.ok).toBe(false);
        expect(disabledBundle.code).toBe('bundle_unavailable');
        state.extensionSettings.disabledExtensions = [];

        // Invalid feature / tier / option / action
        const badFeature = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'nonexistent-plugin', tier: 'balanced', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badFeature.ok).toBe(false);
        expect(badFeature.code).toBe('unknown_feature');
        expect(badFeature.valid_options).toContain('memory-graph');

        const badTier = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'memory-graph', tier: 'managed', reason: 'cannot directly set hidden tier' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badTier.ok).toBe(false);
        expect(badTier.code).toBe('invalid_tier');
        expect(badTier.valid_options).toEqual(['off', 'light', 'balanced', 'fine']);

        const badOpt = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'memory-graph', option: 'filter', option_value: 'bogus', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badOpt.ok).toBe(false);
        expect(badOpt.code).toBe('invalid_option_value');
        expect(badOpt.valid_options).toEqual(['think-only', 'think-and-ui', 'off']);

        const badAction = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'memory-graph', action: 'ignore-tags', action_value: '   ', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badAction.ok).toBe(false);
        expect(badAction.code).toBe('invalid_action_value');

        // Chat setting bounds & strict types
        const negTemp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'temperature', value: -0.2, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(negTemp.ok).toBe(false);
        expect(negTemp.code).toBe('out_of_range');

        const tempSlider = document.createElement('input');
        tempSlider.id = 'temp_openai';
        tempSlider.type = 'range';
        tempSlider.min = '0';
        tempSlider.max = '2.0';
        document.body.appendChild(tempSlider);

        const hotTemp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'temperature', value: 2.5, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(hotTemp.ok).toBe(false);
        expect(hotTemp.code).toBe('out_of_range');
        expect(hotTemp.valid_options).toEqual({ min: 0, max: 2 });

        const badTokens = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'openai_max_tokens', value: 0, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badTokens.ok).toBe(false);
        expect(badTokens.code).toBe('out_of_range');

        const badStream = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'stream_openai', value: 1, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badStream.ok).toBe(false);
        expect(badStream.code).toBe('invalid_type');

        // Model assignment validation
        const badProfile = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'memoryEmbedding', profile_name: 'Missing Embed', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badProfile.ok).toBe(false);
        expect(badProfile.code).toBe('unknown_profile');

        const ambigEmbed = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'memoryEmbedding', profile_name: 'Shared Embed', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(ambigEmbed.ok).toBe(false);
        expect(ambigEmbed.code).toBe('ambiguous_profile');
        expect(ambigEmbed.valid_options).toHaveLength(2);

        const badPreset = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'auxiliary', preset_name: 'NoSuchPreset', reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(badPreset.ok).toBe(false);
        expect(badPreset.code).toBe('unknown_preset');
        expect(badPreset.valid_options).toContain('luker:current-preset');

        // Ambiguous regex across scopes and duplicate within same scope
        const ambigCrossScope = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', script_name: 'Shared Name', enabled: false, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(ambigCrossScope.ok).toBe(false);
        expect(ambigCrossScope.code).toBe('ambiguous_script');
        expect(ambigCrossScope.valid_options.map(o => o.scope).sort()).toEqual(['character', 'global']);

        const ambigSameScope = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'global', script_name: 'Dup Script', enabled: true, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(ambigSameScope.ok).toBe(false);
        expect(ambigSameScope.code).toBe('ambiguous_script');
        expect(ambigSameScope.valid_options.map(o => o.id).sort()).toEqual(['g-dup-1', 'g-dup-2']);

        // Preset entry absent from prompt_order
        const orphanPresetEntry = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', identifier: 'orphan', enabled: true, reason: 'test' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(orphanPresetEntry.ok).toBe(false);
        expect(orphanPresetEntry.code).toBe('not_in_prompt_order');
    });

    test('3. Review Focus #5: avoids range-slider clamping on openai_max_context and preserves card-bound preset targeting', async () => {
        // Range slider whose input listener writes $(el).val() back to oai_settings (clamping to max=4095 if input fired)
        const range = document.createElement('input');
        range.id = 'openai_max_context';
        range.type = 'range';
        range.min = '512';
        range.max = '4095';
        range.value = '4095';
        const counter = document.createElement('input');
        counter.id = 'openai_max_context_counter';
        counter.type = 'number';
        counter.value = '4095';
        const streamToggle = document.createElement('input');
        streamToggle.id = 'stream_toggle';
        streamToggle.type = 'checkbox';
        streamToggle.checked = true;
        let streamChangeFired = 0;
        streamToggle.addEventListener('change', () => {
            streamChangeFired++;
            state.chatCompletionSettings.stream_openai = Boolean(streamToggle.checked);
        });
        range.addEventListener('input', () => {
            state.chatCompletionSettings.openai_max_context = Number(range.value);
            counter.value = String(range.value);
        });
        document.body.append(range, counter, streamToggle);

        state.chatCompletionSettings.openai_max_context = 4095;

        // Card-bound preset setup (with same name as a global preset to prove zero leakage to global library)
        state.characters[0].data.extensions.luker = {
            presets: {
                openai: {
                    presets: [
                        {
                            name: 'Default',
                            prompts: [
                                { identifier: 'nsfw', name: 'NSFW Toggle', role: 'system', content: 'Card adult' },
                            ],
                            prompt_order: [
                                { character_id: 100001, order: [{ identifier: 'nsfw', enabled: true }] },
                                { character_id: 100000, order: [{ identifier: 'nsfw', enabled: false }] },
                            ],
                        },
                    ],
                },
            },
        };
        state.selectedPresetRef = { collection: 'openai', name: 'Default', origin: { kind: 'character', avatar: 'alice.png' } };

        const saveSpy = jest.fn(defaultSavePreset);
        state.savePreset = saveSpy;

        const ctxProp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'openai_max_context', value: 128000, reason: 'allow full model context' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const streamProp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'stream_openai', value: false, reason: 'disable streaming for debugging' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const presetProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', entry_name: 'NSFW Toggle', enabled: true, reason: 'enable across all prompt_order groups' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(ctxProp.ok && streamProp.ok && presetProp.ok).toBe(true);

        const execRes = await executeAskProposals(
            [ctxProp.proposal, streamProp.proposal, presetProp.proposal],
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(execRes.ok).toBe(true);
        expect(execRes.undoKind).toBe(ASK_ACTIONS_UNDO_KIND);

        // Must NOT be clamped to 4095
        expect(state.chatCompletionSettings.openai_max_context).toBe(128000);
        expect(counter.value).toBe('128000');
        expect(state.chatCompletionSettings.stream_openai).toBe(false);
        expect(streamToggle.checked).toBe(false);
        expect(streamChangeFired).toBe(1);

        // Card-bound preset saved without mutating global preset library
        expect(saveSpy).toHaveBeenCalledTimes(1);
        expect(saveSpy.mock.calls[0][0]).toEqual({ collection: 'openai', name: 'Default', origin: { kind: 'character', avatar: 'alice.png' } });
        const cardPreset = state.characters[0].data.extensions.luker.presets.openai.presets[0];
        expect(cardPreset.prompt_order[0].order[0].enabled).toBe(true);
        expect(cardPreset.prompt_order[1].order[0].enabled).toBe(true);
        // Global Default preset untouched (nsfw is at index 1 in group 100000 and stays enabled: false)
        expect(state.globalPresets.get('Default').prompt_order[1].order[1].enabled).toBe(false);

        // Cross-reload JSON-serialized undo restores exact values and per-group booleans
        const serializedUndo = JSON.parse(JSON.stringify(execRes.undoData));
        await undoAskProposals(serializedUndo, { ctx: activeCtx, registry: testRegistry });

        expect(state.chatCompletionSettings.openai_max_context).toBe(4095);
        expect(counter.value).toBe('4095');
        expect(state.chatCompletionSettings.stream_openai).toBe(true);
        expect(streamToggle.checked).toBe(true);
        const restoredCardPreset = state.characters[0].data.extensions.luker.presets.openai.presets[0];
        expect(restoredCardPreset.prompt_order[0].order[0].enabled).toBe(true);
        expect(restoredCardPreset.prompt_order[1].order[0].enabled).toBe(false);
    });

    test('4. Model assignment writes ID for embedding/rerank, name for chat, handles auxiliary + workbench_default + luker:current-preset', async () => {
        const embedProp = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'memoryEmbedding', profile_name: 'Local Embed', reason: 'enable vector embedding' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const rerankProp = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'memoryRerank', profile_id: 'rr-dup-b', reason: 'pick specific duplicate-named rerank profile' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const chatSlotProp = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'memoryExtract', profile_name: 'Main Claude', preset_name: 'luker:current-preset', reason: 'follow main preset' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const wbProp = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'workbench_default', profile_name: 'Fast Aux', preset_name: 'luker:builtin:plugin-only', reason: 'use fast aux for workbench' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const auxProp = await validateAndStageProposal(
            'wb_propose_model_assignment',
            { target: 'auxiliary', profile_name: 'Main Claude', preset_name: 'luker:current-preset', reason: 'route auxiliary to main model' },
            { ctx: activeCtx, registry: testRegistry },
        );

        expect(embedProp.ok && rerankProp.ok && chatSlotProp.ok && wbProp.ok && auxProp.ok).toBe(true);

        const embedDesc = describeProposal(embedProp.proposal, { ctx: activeCtx, registry: testRegistry });
        expect(embedDesc.after).toContain('Local Embed');

        const res = await executeAskProposals(
            [embedProp.proposal, rerankProp.proposal, chatSlotProp.proposal, wbProp.proposal, auxProp.proposal],
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(res.ok).toBe(true);

        expect(state.extensionSettings.memory_graph.embeddingProfileId).toBe('emb-1');
        expect(state.extensionSettings.memory_graph.rerankProfileId).toBe('rr-dup-b');
        expect(state.extensionSettings.memory_graph.extractApiPresetName).toBe('Main Claude');
        expect(state.extensionSettings.memory_graph.extractPresetName).toBe('luker:current-preset');
        expect(state.extensionSettings.workbench.ai.default).toEqual({
            connection: 'Fast Aux',
            preset: 'luker:builtin:plugin-only',
        });
        expect(state.apiState.auxiliaryProfile).toBe('Main Claude');
        expect(state.apiState.auxiliaryPreset).toBe('luker:current-preset');

        await undoAskProposals(JSON.parse(JSON.stringify(res.undoData)), { ctx: activeCtx, registry: testRegistry });

        expect(state.extensionSettings.memory_graph.embeddingProfileId).toBe('');
        expect(state.extensionSettings.memory_graph.rerankProfileId).toBe('');
        expect(state.extensionSettings.memory_graph.extractApiPresetName).toBe('');
        expect(state.extensionSettings.memory_graph.extractPresetName).toBe('');
        expect(state.extensionSettings.workbench.ai.default).toEqual({ connection: '', preset: '' });
        expect(state.apiState.auxiliaryProfile).toBe('Fast Aux');
        expect(state.apiState.auxiliaryPreset).toBe('');
    });

    test('5. Regex & World entry toggles, allowlist note, and dedupe keys', async () => {
        // Regex across global / character / preset (with character & preset allowlists off)
        const globalRx = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'global', script_name: 'Global Clean', enabled: false, reason: 'stop stripping text' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const charRx = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'character', script_name: 'Card Status Strip', enabled: true, reason: 'enable card script' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const presetRx = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'preset', script_id: 'p-1', enabled: false, reason: 'disable preset script' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const wiProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            {
                domain: 'world_entry',
                book: 'Alice Lore',
                uid: 0,
                enabled: true,
                add_keys: ['dragon', 'drake', 'drake', 'fire-scale'],
                reason: 'enable lore entry and add missing triggers',
            },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(globalRx.ok && charRx.ok && presetRx.ok && wiProp.ok).toBe(true);

        // World entry preview preserves book & entry title across describeProposal calls
        const wiDesc = describeProposal(wiProp.proposal, { ctx: activeCtx, registry: testRegistry });
        expect(wiDesc.title).toContain('Alice Lore');
        expect(wiDesc.title).toContain('Dragon Lore');

        // Allowlist off note in describeProposal (character & preset scopes)
        const charDesc = describeProposal(charRx.proposal, { ctx: activeCtx, registry: testRegistry });
        expect(charDesc.note).toBeTruthy();
        const presetDesc = describeProposal(presetRx.proposal, { ctx: activeCtx, registry: testRegistry });
        expect(presetDesc.note).toBeTruthy();

        // Dedupe key equivalence across name vs id lookups
        const charRxById = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', script_id: 'c-1', enabled: false, reason: 'override' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(proposalDedupeKey(charRx.proposal)).toBe(proposalDedupeKey(charRxById.proposal));

        const res = await executeAskProposals(
            [globalRx.proposal, charRx.proposal, presetRx.proposal, wiProp.proposal],
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(res.ok).toBe(true);

        expect(state.extensionSettings.regex[0].disabled).toBe(true);
        expect(state.characters[0].data.extensions.regex_scripts[0].disabled).toBe(false);
        expect(state.globalPresets.get('Default').extensions.regex_scripts[0].disabled).toBe(true);
        // Never mutate allowlists!
        expect(state.extensionSettings.character_allowed_regex).toEqual([]);
        expect(state.extensionSettings.preset_allowed_regex).toEqual({ openai: [] });

        // World entry toggled + deduplicated keys appended
        const updatedBook = state.worldBooks.get('Alice Lore');
        expect(updatedBook.entries['0'].disable).toBe(false);
        expect(updatedBook.entries['0'].key).toEqual(['dragon', 'wyrm', 'drake', 'fire-scale']);

        // Cross-reload undo restores disable and removes ONLY newly added keys
        await undoAskProposals(JSON.parse(JSON.stringify(res.undoData)), { ctx: activeCtx, registry: testRegistry });

        expect(state.extensionSettings.regex[0].disabled).toBe(false);
        expect(state.characters[0].data.extensions.regex_scripts[0].disabled).toBe(true);
        expect(state.globalPresets.get('Default').extensions.regex_scripts[0].disabled).toBe(false);
        const restoredBook = state.worldBooks.get('Alice Lore');
        expect(restoredBook.entries['0'].disable).toBe(true);
        expect(restoredBook.entries['0'].key).toEqual(['dragon', 'wyrm']);
    });

    test('6a. Review Focus #4: bidirectional Orchestrator <-> Memory Graph undo restores managedByOrchestration and standalone auto-tasks across reload', async () => {
        // Start in director-memory (Orchestrator managing Memory Graph)
        const startProp = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'orchestrator', tier: 'director-memory', reason: 'enable director with memory' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(startProp.ok).toBe(true);
        await executeAskProposals([startProp.proposal], { ctx: activeCtx, registry: testRegistry });

        expect(detectQuickTier(testRegistry.getSettingsDef('orchestrator'))).toBe('director-memory');
        expect(detectQuickTier(testRegistry.getSettingsDef('memory-graph'))).toBe('managed');
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(true);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.autoCompressionEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.recallEnabled).toBe(false);

        // Now turn Orchestrator off via Ask proposal
        const offProp = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'orchestrator', tier: 'off', reason: 'disable orchestration' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(offProp.ok).toBe(true);
        const offRes = await executeAskProposals([offProp.proposal], { ctx: activeCtx, registry: testRegistry });

        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(true);
        expect(state.extensionSettings.memory_graph.autoCompressionEnabled).toBe(true);
        expect(state.extensionSettings.memory_graph.recallEnabled).toBe(true);

        // Simulate page reload + history persistence
        const memStore = new Map();
        const storage = {
            getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
            setItem: (k, v) => memStore.set(k, String(v)),
        };
        const history1 = createHistory(storage);
        const hid = history1.record({
            ws: 'ask',
            title: 'Turn off orchestration',
            lines: offRes.appliedLines,
            undoKind: offRes.undoKind,
            undoData: offRes.undoData,
        });
        history1.destroy();

        const history2 = createHistory(storage, {
            undoHandlers: {
                [ASK_ACTIONS_UNDO_KIND]: (data) => undoAskProposals(data, { ctx: activeCtx, registry: testRegistry }),
            },
        });
        expect(history2.canUndo(hid)).toBe(true);
        await history2.undo(hid);
        history2.destroy();

        // Both Orchestrator AND Memory Graph managed state + 3 standalone auto-tasks off are restored!
        expect(detectQuickTier(testRegistry.getSettingsDef('orchestrator'))).toBe('director-memory');
        expect(detectQuickTier(testRegistry.getSettingsDef('memory-graph'))).toBe('managed');
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(true);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.autoCompressionEnabled).toBe(false);
        expect(state.extensionSettings.memory_graph.recallEnabled).toBe(false);
    });

    test('6b. Mid-batch failure rolls back earlier proposals atomically in reverse order and rethrows primary error', async () => {
        // Setup director-memory active
        const setup = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'orchestrator', tier: 'director-memory', reason: 'setup' },
            { ctx: activeCtx, registry: testRegistry },
        );
        await executeAskProposals([setup.proposal], { ctx: activeCtx, registry: testRegistry });

        const p1 = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'orchestrator', tier: 'off', reason: 'step 1' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const p2 = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'world_entry', book: 'Alice Lore', uid: 0, enabled: true, reason: 'step 2 fails on save' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(p1.ok && p2.ok).toBe(true);

        state.saveWorldInfo = jest.fn(async () => {
            throw new Error('Disk write rejected');
        });

        await expect(
            executeAskProposals([p1.proposal, p2.proposal], { ctx: activeCtx, registry: testRegistry }),
        ).rejects.toThrow('Disk write rejected');

        // Step 1 must be completely rolled back (zero partial state!)
        expect(detectQuickTier(testRegistry.getSettingsDef('orchestrator'))).toBe('director-memory');
        expect(detectQuickTier(testRegistry.getSettingsDef('memory-graph'))).toBe('managed');
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(true);
        expect(state.extensionSettings.memory_graph.autoExtractionEnabled).toBe(false);
        expect(state.worldBooks.get('Alice Lore').entries['0'].disable).toBe(true);
    });

    test('6c. Preflight detects drift and custom registry is honored everywhere without reading defaultRegistry', async () => {
        const customReg = createWorkbenchRegistry();
        let customMode = 'off';
        customReg.registerSettings({
            apiVersion: 1,
            id: 'custom-mod',
            title: 'Custom Module',
            store: {
                get: () => customMode,
                set: (_k, v) => { customMode = v; },
            },
            groups: [],
            quickTiers: {
                label: 'Custom Module',
                offTier: 'off',
                tiers: [
                    { id: 'off', label: 'Off', apply: (s) => s.set('mode', 'off') },
                    { id: 'turbo', label: 'Turbo Tier', apply: (s) => s.set('mode', 'turbo') },
                ],
                detect: (s) => s.get('mode'),
                capture: (s) => ({ mode: s.get('mode') }),
                restore: (s, patch) => { s.set('mode', patch.mode); },
            },
            hooks: {
                aiSlots: [
                    {
                        id: 'customSlot',
                        label: 'Custom AI Slot',
                        connection: { kind: 'chat', key: 'conn' },
                        preset: { key: 'pre' },
                    },
                ],
            },
        });

        // defaultRegistry has ZERO modules
        expect(defaultRegistry.getSettingsDefs()).toHaveLength(0);

        const tools = buildAskProposalTools({ sources: {}, registry: customReg, ctx: activeCtx });
        expect(tools.map(t => t.function.name)).toEqual(ASK_PROPOSAL_TOOL_NAMES);

        const modProp = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'custom-mod', tier: 'turbo', reason: 'use custom registry' },
            { ctx: activeCtx, registry: customReg },
        );
        expect(modProp.ok).toBe(true);
        const desc = describeProposal(modProp.proposal, { ctx: activeCtx, registry: customReg });
        expect(desc.title).toContain('Custom Module');
        expect(desc.after).toContain('Turbo Tier');

        const execRes = await executeAskProposals([modProp.proposal], { ctx: activeCtx, registry: customReg });
        expect(customMode).toBe('turbo');
        await undoAskProposals(JSON.parse(JSON.stringify(execRes.undoData)), { ctx: activeCtx, registry: customReg });
        expect(customMode).toBe('off');

        // Preflight drift detection
        const rxProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'global', script_name: 'Global Clean', enabled: false, reason: 'disable' },
            { ctx: activeCtx, registry: customReg },
        );
        expect(rxProp.ok).toBe(true);
        // Script disappears before user clicks Apply
        state.extensionSettings.regex = [];
        const pre = await preflightValidateProposals([modProp.proposal, rxProp.proposal], { ctx: activeCtx, registry: customReg });
        expect(pre.ok).toBe(false);
        expect(pre.errors).toHaveLength(1);
        expect(pre.errors[0].index).toBe(1);
        expect(pre.errors[0].code).toBe('not_found');

        await expect(
            executeAskProposals([modProp.proposal, rxProp.proposal], { ctx: activeCtx, registry: customReg }),
        ).rejects.toThrow();
        // Proposal 0 must not have run when preflight failed
        expect(customMode).toBe('off');

        // Deleted regex script_id must never silently fall back to matching a different script with same scriptName
        state.extensionSettings.regex = [
            { id: 'rx-del', scriptName: 'SameName', disabled: false },
        ];
        const rxByIdProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'global', script_id: 'rx-del', enabled: true, reason: 'toggle specific id' },
            { ctx: activeCtx, registry: customReg },
        );
        expect(rxByIdProp.ok).toBe(true);
        state.extensionSettings.regex = [
            { id: 'rx-other', scriptName: 'SameName', disabled: false },
        ];
        await expect(
            executeAskProposals([rxByIdProp.proposal], { ctx: activeCtx, registry: customReg }),
        ).rejects.toThrow();
        expect(state.extensionSettings.regex[0].disabled).toBe(false);

        // Preset drift: preset_entry preflight rejects when active OpenAI preset changes away from staged ref
        const peProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', identifier: 'nsfw', enabled: true, reason: 'enable nsfw' },
            { ctx: activeCtx, registry: customReg },
        );
        expect(peProp.ok).toBe(true);
        state.selectedPresetRef = { collection: 'openai', name: 'CleanHelper', origin: { kind: 'global' } };
        const driftedPre = await preflightValidateProposals([peProp.proposal], { ctx: activeCtx, registry: customReg });
        expect(driftedPre.ok).toBe(false);
        expect(driftedPre.errors[0].code).toBe('preset_changed');
    });

    test('7. Bundle, feature facet/action (ignore-tags), and remaining chat settings (temperature, tokens, thoughts, function_calling) execute and undo cleanly', async () => {
        const tempEl = document.createElement('input');
        tempEl.id = 'temp_openai';
        tempEl.type = 'range';
        tempEl.min = '0';
        tempEl.max = '2';
        tempEl.value = '1';
        const tempCounter = document.createElement('input');
        tempCounter.id = 'temp_counter_openai';
        tempCounter.type = 'number';
        tempCounter.value = '1.00';
        const maxTokEl = document.createElement('input');
        maxTokEl.id = 'openai_max_tokens';
        maxTokEl.type = 'number';
        maxTokEl.value = '1024';
        const thoughtsEl = document.createElement('input');
        thoughtsEl.id = 'openai_show_thoughts';
        thoughtsEl.type = 'checkbox';
        thoughtsEl.checked = true;
        const fcEl = document.createElement('input');
        fcEl.id = 'openai_function_calling';
        fcEl.type = 'checkbox';
        fcEl.checked = false;
        // Listener checks that range slider input event is NEVER dispatched for temperature
        let tempInputFired = 0;
        tempEl.addEventListener('input', () => { tempInputFired++; });
        document.body.append(tempEl, tempCounter, maxTokEl, thoughtsEl, fcEl);

        const bundleProp = await validateAndStageProposal(
            'wb_propose_bundle',
            { bundle_id: 'all-in-director', reason: 'enable full director suite' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const facetProp = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'memory-graph', option: 'filter', option_value: 'think-and-ui', reason: 'strip status bars' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const actionProp = await validateAndStageProposal(
            'wb_propose_feature_setting',
            { feature: 'memory-graph', action: 'ignore-tags', action_value: 'status, hud', reason: 'ignore UI tags' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const tempProp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'temperature', value: 0.65, reason: 'reduce randomness' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const tokensProp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'openai_max_tokens', value: 4096, reason: 'allow longer replies' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const thoughtsProp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'show_thoughts', value: false, reason: 'hide reasoning' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const fcProp = await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'function_calling', value: true, reason: 'enable tool calling' },
            { ctx: activeCtx, registry: testRegistry },
        );

        expect(
            bundleProp.ok && facetProp.ok && actionProp.ok && tempProp.ok && tokensProp.ok && thoughtsProp.ok && fcProp.ok,
        ).toBe(true);

        // Dedupe keys: tier vs option vs action on same feature do NOT collide
        expect(proposalDedupeKey(facetProp.proposal)).not.toBe(proposalDedupeKey(actionProp.proposal));

        const res = await executeAskProposals(
            [bundleProp.proposal, facetProp.proposal, actionProp.proposal, tempProp.proposal, tokensProp.proposal, thoughtsProp.proposal, fcProp.proposal],
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(res.ok).toBe(true);
        expect(tempInputFired).toBe(0);
        expect(detectQuickTier(testRegistry.getSettingsDef('orchestrator'))).toBe('director-memory');
        expect(detectQuickTier(testRegistry.getSettingsDef('memory-graph'))).toBe('managed');
        expect(state.extensionSettings.memory_lens.tagFilter.enabled).toBe(true);
        expect(state.extensionSettings.memory_lens.tagFilter.presets[0].black).toContain('details');
        expect(state.extensionSettings.memory_lens.tagFilter.presets[0].black).toContain('status');
        expect(state.extensionSettings.memory_lens.tagFilter.presets[0].black).toContain('hud');
        expect(state.chatCompletionSettings.temp_openai).toBe(0.65);
        expect(tempCounter.value).toBe('0.65');
        expect(state.chatCompletionSettings.openai_max_tokens).toBe(4096);
        expect(state.chatCompletionSettings.show_thoughts).toBe(false);
        expect(thoughtsEl.checked).toBe(false);
        expect(state.chatCompletionSettings.function_calling).toBe(true);
        expect(fcEl.checked).toBe(true);

        await undoAskProposals(JSON.parse(JSON.stringify(res.undoData)), { ctx: activeCtx, registry: testRegistry });

        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(state.extensionSettings.memory_graph.enabled).toBe(false);
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
        expect(state.extensionSettings.memory_lens.tagFilter).toBeUndefined();
        expect(state.chatCompletionSettings.temp_openai).toBe(1.0);
        expect(tempCounter.value).toBe('1.00');
        expect(state.chatCompletionSettings.openai_max_tokens).toBe(1024);
        expect(state.chatCompletionSettings.show_thoughts).toBe(true);
        expect(thoughtsEl.checked).toBe(true);
        expect(state.chatCompletionSettings.function_calling).toBe(false);
        expect(fcEl.checked).toBe(false);

        // Also verify facet option standalone round-trip detects exact option ID
        const facetOnlyRes = await executeAskProposals([facetProp.proposal], { ctx: activeCtx, registry: testRegistry });
        expect(detectFacet(testRegistry.getSettingsDef('memory-graph'), 'filter')).toBe('think-and-ui');
        await undoAskProposals(JSON.parse(JSON.stringify(facetOnlyRes.undoData)), { ctx: activeCtx, registry: testRegistry });
        expect(state.extensionSettings.memory_lens.tagFilter).toBeUndefined();
    });

    test('8. Empty-name and whitespace-padded regex and preset_entry targets pass validate -> preflight -> execute -> undo cleanly', async () => {
        state.extensionSettings.regex.push(
            { id: 'rx-empty-name', scriptName: '', findRegex: '/x/g', replaceString: '', disabled: true },
            { id: 'rx-padded', scriptName: '  Padded Script  ', findRegex: '/y/g', replaceString: '', disabled: false },
        );
        state.globalPresets.set('Default', {
            name: 'Default',
            prompts: [
                { identifier: 'empty-name-entry', name: '', role: 'system', content: 'Unnamed prompt' },
                { identifier: 'padded-entry', name: '  Padded Prompt  ', role: 'system', content: 'Whitespace prompt' },
            ],
            prompt_order: [
                {
                    character_id: 100001,
                    order: [
                        { identifier: 'empty-name-entry', enabled: false },
                        { identifier: 'padded-entry', enabled: true },
                    ],
                },
            ],
            extensions: { regex_scripts: [] },
        });

        const emptyRx = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'global', script_id: 'rx-empty-name', enabled: true, reason: 'enable unnamed regex' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const paddedRx = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'global', script_name: 'Padded Script', enabled: false, reason: 'disable padded regex' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const emptyPe = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', identifier: 'empty-name-entry', enabled: true, reason: 'enable unnamed prompt' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const paddedPeByName = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', entry_name: 'Padded Prompt', enabled: false, reason: 'disable padded prompt by name' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const paddedPeById = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', identifier: 'padded-entry', enabled: false, reason: 'disable padded prompt by id' },
            { ctx: activeCtx, registry: testRegistry },
        );

        expect(emptyRx.ok && paddedRx.ok && emptyPe.ok && paddedPeByName.ok && paddedPeById.ok).toBe(true);
        // Must NOT store synthetic ID in params.script_name or params.entry_name, and trims stored names
        expect(emptyRx.proposal.params.script_name).toBe('');
        expect(paddedRx.proposal.params.script_name).toBe('Padded Script');
        expect(emptyPe.proposal.params.entry_name).toBe('');
        expect(paddedPeByName.proposal.params.entry_name).toBe('Padded Prompt');
        expect(paddedPeById.proposal.params.entry_name).toBe('Padded Prompt');

        // Display fallbacks still render human-readable titles in describeProposal
        expect(describeProposal(emptyRx.proposal, { ctx: activeCtx, registry: testRegistry }).title).toContain('rx-empty-name');
        expect(describeProposal(emptyPe.proposal, { ctx: activeCtx, registry: testRegistry }).title).toContain('empty-name-entry');

        const pre = await preflightValidateProposals(
            [emptyRx.proposal, paddedRx.proposal, emptyPe.proposal, paddedPeByName.proposal],
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(pre.ok).toBe(true);

        const execRes = await executeAskProposals(
            [emptyRx.proposal, paddedRx.proposal, emptyPe.proposal, paddedPeByName.proposal],
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(execRes.ok).toBe(true);

        expect(state.extensionSettings.regex.find(r => r.id === 'rx-empty-name').disabled).toBe(false);
        expect(state.extensionSettings.regex.find(r => r.id === 'rx-padded').disabled).toBe(true);
        const orderAfter = state.globalPresets.get('Default').prompt_order[0].order;
        expect(orderAfter[0].enabled).toBe(true);
        expect(orderAfter[1].enabled).toBe(false);

        await undoAskProposals(JSON.parse(JSON.stringify(execRes.undoData)), { ctx: activeCtx, registry: testRegistry });
        expect(state.extensionSettings.regex.find(r => r.id === 'rx-empty-name').disabled).toBe(true);
        expect(state.extensionSettings.regex.find(r => r.id === 'rx-padded').disabled).toBe(false);
        const orderRestored = state.globalPresets.get('Default').prompt_order[0].order;
        expect(orderRestored[0].enabled).toBe(false);
        expect(orderRestored[1].enabled).toBe(true);
    });

    test('9. Lazy _summary:true global presets hydrate on undo, and card-bound presets never leak from global readExtensions', async () => {
        // Part A: Non-active global preset becomes _summary:true after reload and must hydrate cleanly on undo
        const fullLazyBody = {
            name: 'LazyPreset',
            prompts: [
                { identifier: 'main', name: 'Main Prompt', role: 'system', content: 'Lazy system' },
            ],
            prompt_order: [
                { character_id: 100001, order: [{ identifier: 'main', enabled: true }] },
            ],
            extensions: {
                regex_scripts: [
                    { id: 'lazy-rx', scriptName: 'Lazy Script', findRegex: '/z/g', replaceString: '', disabled: false },
                ],
            },
        };
        state.globalPresets.set('LazyPreset', clone(fullLazyBody));
        state.selectedPresetRef = { collection: 'openai', name: 'LazyPreset', origin: { kind: 'global' } };

        const peProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'preset_entry', identifier: 'main', enabled: false, reason: 'turn off lazy preset entry' },
            { ctx: activeCtx, registry: testRegistry },
        );
        const rxProp = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'preset', script_id: 'lazy-rx', enabled: false, reason: 'turn off lazy preset script' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(peProp.ok && rxProp.ok).toBe(true);

        const execRes = await executeAskProposals([peProp.proposal, rxProp.proposal], { ctx: activeCtx, registry: testRegistry });
        expect(state.globalPresets.get('LazyPreset').prompt_order[0].order[0].enabled).toBe(false);
        expect(state.globalPresets.get('LazyPreset').extensions.regex_scripts[0].disabled).toBe(true);

        // Simulate reload: switch active preset to 'Default' and dehydrate 'LazyPreset' to a _summary:true stub
        const mutatedHydrated = clone(state.globalPresets.get('LazyPreset'));
        state.coldGlobalPresets.set('LazyPreset', mutatedHydrated);
        state.globalPresets.set('LazyPreset', { _summary: true, name: 'LazyPreset', apiId: 'openai' });
        state.selectedPresetRef = { collection: 'openai', name: 'Default', origin: { kind: 'global' } };

        const hydrateSpy = jest.fn(async (_apiId, name) => {
            const hydrated = clone(state.coldGlobalPresets.get(name));
            state.globalPresets.set(name, clone(hydrated));
            return hydrated;
        });
        state.ensurePresetHydrated = hydrateSpy;

        // Sync describeProposal must safely tolerate _summary:true without exposing stub noise
        const dehydratedDesc = describeProposal(peProp.proposal, { ctx: activeCtx, registry: testRegistry });
        expect(dehydratedDesc.title).toContain('Main Prompt');

        // Undo must hydrate 'LazyPreset' before reading/saving (defaultSavePreset throws on _summary:true)
        await undoAskProposals(JSON.parse(JSON.stringify(execRes.undoData)), { ctx: activeCtx, registry: testRegistry });
        expect(hydrateSpy).toHaveBeenCalledWith('openai', 'LazyPreset');
        const restoredLazy = state.globalPresets.get('LazyPreset');
        expect(restoredLazy._summary).toBeUndefined();
        expect(restoredLazy.prompt_order[0].order[0].enabled).toBe(true);
        expect(restoredLazy.extensions.regex_scripts[0].disabled).toBe(false);

        // Part B: Card-bound preset without extensions.regex_scripts must NEVER fall back to global readExtensions
        state.characters[0].data.extensions.luker = {
            presets: {
                openai: {
                    presets: [
                        {
                            name: 'Default',
                            prompts: [{ identifier: 'main', name: 'Card Main', role: 'system', content: 'Card' }],
                            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
                            extensions: {},
                        },
                    ],
                },
            },
        };
        const readExtSpy = jest.fn((ref, path) => {
            const preset = state.globalPresets.get(ref?.name);
            return preset?.extensions?.[path] ? clone(preset.extensions[path]) : null;
        });
        state.readPresetExtensions = readExtSpy;

        // Non-selected card-bound preset lookup while global 'Default' IS active & has 'p-1' ('Preset Trim')
        const cardRef = { collection: 'openai', name: 'Default', origin: { kind: 'character', avatar: 'alice.png' } };
        const syncCardRx = readRegexScopeScripts(activeCtx, 'preset', { presetRef: cardRef });
        const asyncCardRx = await readRegexScopeScriptsAsync(activeCtx, 'preset', { presetRef: cardRef });
        expect(syncCardRx.scripts).toEqual([]);
        expect(asyncCardRx.scripts).toEqual([]);
        expect(readExtSpy).not.toHaveBeenCalled();

        // Even when card-bound 'Default' IS selected, wb_propose_toggle_item must NOT see global 'Default' script 'Preset Trim'
        state.selectedPresetRef = cardRef;
        const leakCheck = await validateAndStageProposal(
            'wb_propose_toggle_item',
            { domain: 'regex', scope: 'preset', script_name: 'Preset Trim', enabled: false, reason: 'should not see global script' },
            { ctx: activeCtx, registry: testRegistry },
        );
        expect(leakCheck.ok).toBe(false);
        expect(leakCheck.code).toBe('not_found');
        expect(readExtSpy).not.toHaveBeenCalled();
    });

    test('10. runAsk exposes all 5 wb_propose_* tools (no allowEdits gate), self-corrects invalid args, stages without mutating disk, and maps readLabel', async () => {
        const tools = askTools({}, [], [], { registry: testRegistry, context: activeCtx });
        const toolNames = tools.map(t => t.function.name);
        for (const name of ASK_PROPOSAL_TOOL_NAMES) {
            expect(toolNames).toContain(name);
            const label = readLabel(name);
            expect(typeof label).toBe('string');
            expect(label.length).toBeGreaterThan(0);
            expect(label).not.toBe(name);
        }

        const prompt = askSystemPrompt();
        expect(prompt).toContain('wb_propose_');
        expect(prompt).toContain('在用户点击应用前不会写入任何设置');
        expect(prompt).toContain('valid_options');

        const seenMessages = [];
        const turns = [
            {
                text: '',
                calls: [{
                    id: 'p_bad',
                    name: 'wb_propose_feature_setting',
                    args: { feature: 'memory-graph', tier: 'bogus_tier', reason: 'enable balanced memory' },
                }],
            },
            {
                text: '',
                calls: [
                    {
                        id: 'p_good',
                        name: 'wb_propose_feature_setting',
                        args: { feature: 'memory-graph', tier: 'balanced', reason: 'enable balanced memory' },
                    },
                    {
                        id: 'ans_early',
                        name: 'wb_answer',
                        args: { text: 'Too early' },
                    },
                ],
            },
            {
                text: '',
                calls: [{
                    id: 'ans_final',
                    name: 'wb_answer',
                    args: { text: 'Staged balanced Memory Graph proposal for your approval.', request_ids: ['req-7'] },
                }],
            },
        ];

        const res = await runAsk({
            question: 'Please turn on balanced Memory Graph.',
            overview: { chat: 'Alice' },
            readers: {},
            context: activeCtx,
            registry: testRegistry,
            request: async (messages) => {
                seenMessages.push(clone(messages));
                return turns.shift();
            },
        });

        expect(seenMessages).toHaveLength(3);
        const turn2ToolMsgs = seenMessages[1].filter(m => m.role === 'tool');
        expect(turn2ToolMsgs).toHaveLength(1);
        const errPayload = JSON.parse(turn2ToolMsgs[0].content);
        expect(errPayload.ok).toBe(false);
        expect(errPayload.code).toBe('invalid_tier');
        expect(errPayload.valid_options).toEqual(['off', 'light', 'balanced', 'fine']);

        const turn3ToolMsgs = seenMessages[2].filter(m => m.role === 'tool').slice(-2);
        expect(turn3ToolMsgs).toHaveLength(2);
        const okPayload = JSON.parse(turn3ToolMsgs[0].content);
        expect(okPayload.ok).toBe(true);
        expect(okPayload.proposal_id).toBeTruthy();
        expect(okPayload.summary).toContain('Memory Graph');
        expect(okPayload.before).toBeTruthy();
        expect(okPayload.after).toBeTruthy();
        expect(JSON.parse(turn3ToolMsgs[1].content).deferred).toBe(true);

        // Zero disk mutations during runAsk
        expect(state.extensionSettings.memory_graph.enabled).toBe(false);
        expect(state.saveSettings).not.toHaveBeenCalled();

        expect(res.answer).toBe('Staged balanced Memory Graph proposal for your approval.');
        expect(res.requestIds).toEqual(['req-7']);
        expect(res.proposedActions).toHaveLength(1);
        expect(res.proposedActions[0].domain).toBe('feature_setting');
        expect(res.proposedActions[0].params).toEqual({ feature: 'memory-graph', tier: 'balanced' });
        expect(res.reads.map(r => r.name)).toEqual([
            'wb_propose_feature_setting',
            'wb_propose_feature_setting',
        ]);
    });

    test('11. runAsk deduplicates repeated wb_propose_* calls with identical proposalDedupeKey by keeping latest', async () => {
        const turns = [
            {
                text: '',
                calls: [
                    { id: 'c1', name: 'wb_propose_chat_setting', args: { key: 'temperature', value: 0.9, reason: 'initial temp' } },
                    { id: 'c2', name: 'wb_propose_toggle_item', args: { domain: 'world_entry', book: 'Alice Lore', uid: 0, enabled: true, reason: 'enable lore' } },
                    { id: 'c3', name: 'wb_propose_feature_setting', args: { feature: 'memory-graph', tier: 'light', reason: 'initial mg' } },
                ],
            },
            {
                text: '',
                calls: [
                    { id: 'c4', name: 'wb_propose_chat_setting', args: { key: 'temperature', value: 0.65, reason: 'tighter temp' } },
                    { id: 'c5', name: 'wb_propose_feature_setting', args: { feature: 'memory-graph', tier: 'fine', reason: 'upgraded mg' } },
                ],
            },
            {
                text: '',
                calls: [{ id: 'c6', name: 'wb_answer', args: { text: 'Updated your proposals.' } }],
            },
        ];

        const res = await runAsk({
            question: 'Tune temperature, lorebook, and memory graph.',
            overview: {},
            readers: {},
            context: activeCtx,
            registry: testRegistry,
            request: async () => turns.shift(),
        });

        expect(res.proposedActions).toHaveLength(3);
        const tempProp = res.proposedActions.find(p => p.domain === 'chat_setting');
        const mgProp = res.proposedActions.find(p => p.domain === 'feature_setting');
        const wiProp = res.proposedActions.find(p => p.domain === 'toggle_item');
        expect(tempProp.params.value).toBe(0.65);
        expect(tempProp.reason).toBe('tighter temp');
        expect(mgProp.params.tier).toBe('fine');
        expect(mgProp.reason).toBe('upgraded mg');
        expect(wiProp.params.uid).toBe(0);
    });

    test('12. Approval card renders diffs/notes, applies checked subset under runExclusiveWrite, preserves checkboxes on busy/error, and persists cross-reload undo', async () => {
        // Part A: Full mountWorkbench flow with real createSessionStore, real createHistory, and simulated reload
        const llmTurns = [
            {
                assistantText: '',
                toolCalls: [
                    {
                        id: 't1',
                        name: 'wb_propose_feature_setting',
                        args: { feature: 'orchestrator', tier: 'director-memory', reason: 'delegate memory to Director' },
                    },
                    {
                        id: 't2',
                        name: 'wb_propose_chat_setting',
                        args: { key: 'temperature', value: 0.65, reason: 'stabilize output' },
                    },
                    {
                        id: 't3',
                        name: 'wb_propose_toggle_item',
                        args: { domain: 'regex', scope: 'character', script_id: 'c-1', enabled: true, reason: 'strip card status' },
                    },
                ],
            },
            {
                assistantText: '',
                toolCalls: [{
                    id: 't4',
                    name: 'wb_answer',
                    args: { text: 'Proposed 3 adjustments for your confirmation.' },
                }],
            },
        ];
        state.requestToolTurn = jest.fn(async () => llmTurns.shift());

        const wb1 = mountWorkbench({
            registry: testRegistry,
            source: createLukerSource(testRegistry),
            container: document.body,
        });
        mountedWorkbenches.push(wb1);
        await flush();

        // Switch to Ask tab in Simple mode
        const layer1 = document.querySelector('.wbench');
        layer1.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="ask"]').click();
        await flush();

        const askInput = layer1.querySelector('.wb-input');
        const sendBtn = layer1.querySelector('.wb-send');
        askInput.value = 'Set up director memory, lower temp, and turn on strip script.';
        sendBtn.click();
        await new Promise(r => setTimeout(r, 30));

        // Card renders all 3 checked proposals with before -> after diffs, allowlist note, and reason; nothing written yet
        const card = layer1.querySelector('.wb-ask-prop-card');
        expect(card).not.toBeNull();
        const rows = [...card.querySelectorAll('.wb-ask-prop-row')];
        expect(rows).toHaveLength(3);
        const checkboxes = rows.map(r => r.querySelector('input[type="checkbox"]'));
        expect(checkboxes.every(cb => cb && cb.checked === true)).toBe(true);
        expect(card.querySelectorAll('.wb-ask-prop-before').length).toBe(3);
        expect(card.querySelectorAll('.wb-ask-prop-after').length).toBe(3);
        expect(card.querySelector('.wb-ask-prop-note')?.textContent).toContain('allowlist');
        expect(rows[0].querySelector('.wb-ask-prop-reason')?.textContent).toBe('delegate memory to Director');

        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(state.chatCompletionSettings.temp_openai).toBe(1.0);
        expect(state.characters[0].data.extensions.regex_scripts[0].disabled).toBe(true);

        // Unchecking all 3 disables Apply selected; leaving item 1 checked keeps Apply selected (1) enabled
        checkboxes[1].click();
        checkboxes[2].click();
        const applyBtn = card.querySelector('.wb-ask-prop-apply-btn');
        expect(applyBtn.disabled).toBe(false);
        expect(applyBtn.textContent).toContain('Apply selected (1)');
        checkboxes[0].click();
        expect(applyBtn.disabled).toBe(true);
        checkboxes[0].click();
        expect(applyBtn.disabled).toBe(false);

        // Executor failure: shows error banner, rolls back partial writes, does NOT mark Applied, preserves checkbox selection
        state.saveSettings.mockRejectedValueOnce(new Error('Disk write failure'));
        applyBtn.click();
        await new Promise(r => setTimeout(r, 30));

        const cardAfterErr = layer1.querySelector('.wb-ask-prop-card');
        expect(cardAfterErr).not.toBeNull();
        expect(layer1.querySelector('.wb-ask-prop-applied')).toBeNull();
        expect(cardAfterErr.querySelector('.wb-ask-prop-error')?.textContent).toContain('Disk write failure');
        const cbsAfterErr = [...cardAfterErr.querySelectorAll('input[type="checkbox"]')];
        expect(cbsAfterErr.map(cb => cb.checked)).toEqual([true, false, false]);
        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(Boolean(state.extensionSettings.memory_graph.managedByOrchestration)).toBe(false);
        expect(wb1.history.list()).toHaveLength(0);

        // Retry Apply selected (1): applies ONLY item 1 (orchestrator director-memory), persists appliedHistoryId & appliedLines
        cardAfterErr.querySelector('.wb-ask-prop-apply-btn').click();
        await new Promise(r => setTimeout(r, 30));

        expect(state.extensionSettings.orchestrator.enabled).toBe(true);
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(true);
        expect(state.chatCompletionSettings.temp_openai).toBe(1.0);
        expect(state.characters[0].data.extensions.regex_scripts[0].disabled).toBe(true);

        const histEntries = wb1.history.list();
        expect(histEntries).toHaveLength(1);
        expect(histEntries[0].undoKind).toBe(ASK_ACTIONS_UNDO_KIND);

        const appliedCard = layer1.querySelector('.wb-ask-prop-applied');
        expect(appliedCard).not.toBeNull();
        expect(appliedCard.textContent).toContain('Applied');
        const inlineUndoBtn = appliedCard.querySelector('.wb-ask-prop-undo-btn');
        expect(inlineUndoBtn).not.toBeNull();
        expect(inlineUndoBtn.disabled).toBe(false);

        // Simulate page reload: close wb1, mount fresh wb2 with fresh registry & fresh createHistory from localStorage + persisted Ask session
        wb1.close();
        mountedWorkbenches.pop();
        cleanupRegistry();
        const reloadRegistry = createWorkbenchRegistry();
        cleanupRegistry = registerAllQuickExtensions(reloadRegistry);

        const wb2 = mountWorkbench({
            registry: reloadRegistry,
            source: createLukerSource(reloadRegistry),
            container: document.body,
        });
        mountedWorkbenches.push(wb2);
        await flush();

        const layer2 = document.querySelector('.wbench');
        layer2.querySelector('.wb-sh-nav-seg .lw-seg-btn[data-simple-tab="ask"]').click();
        await flush();

        const histSelect = layer2.querySelector('select.wb-chat-hist');
        expect(histSelect.options.length).toBeGreaterThan(1);
        histSelect.value = histSelect.options[1].value;
        histSelect.dispatchEvent(new window.Event('change'));
        await new Promise(r => setTimeout(r, 30));

        const reloadedApplied = layer2.querySelector('.wb-ask-prop-applied');
        expect(reloadedApplied).not.toBeNull();
        expect(reloadedApplied.textContent).toContain('Applied');
        expect(reloadedApplied.querySelector('.wb-ask-prop-applied-lines')?.textContent?.trim().length).toBeGreaterThan(0);

        const reloadedUndoBtn = reloadedApplied.querySelector('.wb-ask-prop-undo-btn');
        expect(reloadedUndoBtn).not.toBeNull();
        expect(reloadedUndoBtn.disabled).toBe(false);

        // Clicking inline Undo after reload restores both Orchestrator AND Memory Graph cleanly
        reloadedUndoBtn.click();
        await new Promise(r => setTimeout(r, 30));

        expect(state.extensionSettings.orchestrator.enabled).toBe(false);
        expect(state.extensionSettings.memory_graph.managedByOrchestration).toBe(false);
        expect(wb2.history.list()[0].undone).toBe(true);
        expect(wb2.history.canUndo(wb2.history.list()[0].id)).toBe(false);
        const undoneCard = layer2.querySelector('.wb-ask-prop-applied');
        expect(undoneCard?.classList.contains('is-undone')).toBe(true);
        expect(undoneCard?.textContent).toContain('Undone');
        expect(undoneCard?.querySelector('.wb-ask-prop-undo-btn')).toBeNull();

        wb2.close();
        mountedWorkbenches.pop();

        // Part B: Busy lock `{ ok: false, busy: true }` displays error banner, keeps checkboxes intact, does NOT mark Applied
        const propA = (await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'temperature', value: 0.5, reason: 'cool temp' },
            { ctx: activeCtx, registry: reloadRegistry },
        )).proposal;
        const propB = (await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'stream_openai', value: false, reason: 'disable stream' },
            { ctx: activeCtx, registry: reloadRegistry },
        )).proposal;
        const busySession = {
            id: 'busy_sess',
            kind: 'ask',
            title: 'Busy test',
            updatedAt: Date.now(),
            turns: [
                { role: 'user', text: 'Adjust chat', at: 1 },
                { role: 'ai', answer: 'Ready.', proposedActions: [propA, propB], reads: [], at: 2 },
            ],
        };
        const busyHistory = createHistory(null);
        const busyApp = {
            registry: reloadRegistry,
            history: busyHistory,
            sessions: {
                list: async () => [clone(busySession)],
                get: async () => clone(busySession),
                create: async () => clone(busySession),
                update: async () => clone(busySession),
            },
            runExclusiveWrite: jest.fn(async () => ({ ok: false, busy: true, error: 'Write lock held elsewhere' })),
            source: {
                listRequests: async () => [],
                frontendLogCount: () => 0,
                debugLoggingOn: () => true,
            },
            snapshot: () => ({ chat: { label: 'Alice', floors: 1 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' }, connection: 'Main' }),
            settings: () => ({ ask: { sources: {} } }),
            suggestions: () => [],
            askProviders: () => [],
            iterateTargets: () => [],
            go: jest.fn(),
            toast: jest.fn(),
            saveSettings: jest.fn(),
        };
        const busyPage = createAskPage(busyApp);
        document.body.appendChild(busyPage.el);
        await busyPage.show();
        const busyHist = busyPage.el.querySelector('select.wb-chat-hist');
        busyHist.value = 'busy_sess';
        busyHist.dispatchEvent(new window.Event('change'));
        await new Promise(r => setTimeout(r, 20));

        const busyChecks = [...busyPage.el.querySelectorAll('.wb-ask-prop-card input[type="checkbox"]')];
        busyChecks[1].click();
        busyPage.el.querySelector('.wb-ask-prop-apply-btn').click();
        await new Promise(r => setTimeout(r, 20));

        expect(busyApp.runExclusiveWrite).toHaveBeenCalledTimes(1);
        expect(busyPage.el.querySelector('.wb-ask-prop-error')?.textContent).toContain('Write lock held elsewhere');
        expect(busyPage.el.querySelector('.wb-ask-prop-applied')).toBeNull();
        expect([...busyPage.el.querySelectorAll('.wb-ask-prop-card input[type="checkbox"]')].map(c => c.checked)).toEqual([true, false]);
        expect(state.chatCompletionSettings.temp_openai).toBe(1.0);
        expect(busyHistory.list()).toHaveLength(0);
        busyPage.destroy();
    });

    test('13. Inline Undo button stays visible and disabled during async undo, and readRegexScopeScripts skips active-only fallback when activeTarget is null', async () => {
        // Part A: Inline Undo stays rendered & disabled while undo promise is in flight
        let releaseUndo;
        const undoGate = new Promise((resolve) => { releaseUndo = resolve; });
        const pendingHistory = createHistory(null, {
            undoHandlers: {
                'test-async-undo': async () => {
                    await undoGate;
                    return { restored: 1, skipped: 0 };
                },
            },
        });
        const histId = pendingHistory.record({
            ws: 'ask',
            title: 'Lower temperature',
            undoKind: 'test-async-undo',
            undoData: { records: [{ kind: 'chat_setting' }] },
        });
        const prop = (await validateAndStageProposal(
            'wb_propose_chat_setting',
            { key: 'temperature', value: 0.7, reason: 'steady output' },
            { ctx: activeCtx, registry: testRegistry },
        )).proposal;
        const appliedSession = {
            id: 'async_undo_sess',
            kind: 'ask',
            title: 'Async undo test',
            updatedAt: Date.now(),
            turns: [
                { role: 'user', text: 'Lower temp', at: 1 },
                {
                    role: 'ai',
                    answer: 'Done.',
                    proposedActions: [prop],
                    appliedHistoryId: histId,
                    appliedLines: ['Temperature: 1 -> 0.7'],
                    appliedAt: Date.now(),
                    reads: [],
                    at: 2,
                },
            ],
        };
        const page = createAskPage({
            registry: testRegistry,
            history: pendingHistory,
            sessions: {
                list: async () => [clone(appliedSession)],
                get: async () => clone(appliedSession),
                create: async () => clone(appliedSession),
                update: async () => clone(appliedSession),
            },
            runExclusiveWrite: async (fn) => ({ busy: false, value: await fn() }),
            source: {
                listRequests: async () => [],
                frontendLogCount: () => 0,
                debugLoggingOn: () => true,
            },
            snapshot: () => ({ chat: { label: 'Alice', floors: 1 }, card: { name: 'Alice', books: [] }, preset: { name: 'Default' }, connection: 'Main' }),
            settings: () => ({ ask: { sources: {} } }),
            suggestions: () => [],
            askProviders: () => [],
            iterateTargets: () => [],
            go: jest.fn(),
            toast: jest.fn(),
            saveSettings: jest.fn(),
        });
        document.body.appendChild(page.el);
        await page.show();
        const histSelect = page.el.querySelector('select.wb-chat-hist');
        histSelect.value = 'async_undo_sess';
        histSelect.dispatchEvent(new window.Event('change'));
        await flush();

        const undoBtn = page.el.querySelector('.wb-ask-prop-undo-btn');
        expect(undoBtn).not.toBeNull();
        expect(undoBtn.disabled).toBe(false);

        undoBtn.click();
        await Promise.resolve();

        const pendingUndoBtn = page.el.querySelector('.wb-ask-prop-undo-btn');
        expect(pendingUndoBtn).not.toBeNull();
        expect(pendingUndoBtn.disabled).toBe(true);

        releaseUndo();
        await flush();

        const appliedAfter = page.el.querySelector('.wb-ask-prop-applied');
        expect(appliedAfter?.classList.contains('is-undone')).toBe(true);
        expect(appliedAfter?.querySelector('.wb-ask-prop-undo-btn')).toBeNull();
        page.destroy();
        pendingHistory.destroy();

        // Part B: readRegexScopeScripts does not fall back to ctx.regex.getScriptsByType when activeTarget is null
        state.groupId = 'group-1';
        delete state.characters[0].data.extensions.regex_scripts;
        delete state.extensionSettings.character_allowed_regex;
        const getScriptsSpy = jest.spyOn(activeCtx.regex, 'getScriptsByType');
        const scopedRes = readRegexScopeScripts(activeCtx, 'character', { avatar: 'alice.png' });
        expect(getScriptsSpy).not.toHaveBeenCalled();
        expect(scopedRes).toMatchObject({ exists: true, scripts: [], allowed: false });
    });
});
