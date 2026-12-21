/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
} from '../util/browser-module-context.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SD_SETTINGS_HTML = readFileSync(resolve(REPO_ROOT, 'public/scripts/extensions/stable-diffusion/settings.html'), 'utf8');

// Load real jQuery 3.5.1 into jsdom for stable-diffusion/index.js & illustration/index.js
const jquerySource = readFileSync(resolve(REPO_ROOT, 'public/lib/jquery-3.5.1.min.js'), 'utf8');
const jQueryModule = { exports: {} };
new Function('window', 'document', 'module', 'exports', jquerySource)(window, document, jQueryModule, jQueryModule.exports);
const jq = typeof jQueryModule.exports === 'function' ? jQueryModule.exports : window.jQuery;
window.$ = jq;
window.jQuery = jq;
globalThis.$ = jq;
globalThis.jQuery = jq;

const hostListeners = new Map();
const hostEventSource = {
    on(evt, fn) {
        if (!hostListeners.has(evt)) hostListeners.set(evt, new Set());
        hostListeners.get(evt).add(fn);
    },
    off(evt, fn) { hostListeners.get(evt)?.delete(fn); },
    removeListener(evt, fn) { hostListeners.get(evt)?.delete(fn); },
    emit(evt, ...args) {
        for (const fn of [...(hostListeners.get(evt) || [])]) fn(...args);
    },
};

const hostEventTypes = {
    APP_READY: 'app_ready',
    SETTINGS_UPDATED: 'settings_updated',
    CHAT_CHANGED: 'chat_changed',
    CHAT_DELETED: 'chat_deleted',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_EDITED: 'message_edited',
    IMAGE_SWIPED: 'image_swiped',
    CHARACTER_EDITED: 'character_edited',
    CHARACTER_PAGE_LOADED: 'character_page_loaded',
    MAIN_API_CHANGED: 'main_api_changed',
    CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
    CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
    CHATCOMPLETION_MODEL_LIST_LOADED: 'chatcompletion_model_list_loaded',
    OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    PRESET_CHANGED: 'preset_changed',
    PRESET_RENAMED: 'preset_renamed',
    PRESET_DELETED: 'preset_deleted',
    PRESET_GROUPS_CHANGED: 'preset_groups_changed',
    CONNECTION_PROFILE_CREATED: 'connection_profile_created',
    CONNECTION_PROFILE_UPDATED: 'connection_profile_updated',
    CONNECTION_PROFILE_DELETED: 'connection_profile_deleted',
    CONNECTION_PROFILE_LOADED: 'connection_profile_loaded',
    SECRET_WRITTEN: 'secret_written',
    SECRET_DELETED: 'secret_deleted',
    SECRET_ROTATED: 'secret_rotated',
};

const hostState = {
    extensionSettings: {
        workbench: { uiMode: 'advanced' },
        memory_graph: { enabled: true, nodeTypeSchema: [] },
        memory_lens: {},
        orchestrator: { enabled: false, executionMode: 'spec' },
        sd: {},
    },
    saveSettingsDebounced: jest.fn(),
    saveSettings: jest.fn(async () => ({ ok: true, status: 'saved' })),
    this_chid: undefined,
    selected_group: null,
    characters: [],
    chat: [],
    chatMetadata: {},
    connectionProfiles: [],
    activeWbRegistry: null,
};

const extApis = createExtensionRegistry();

let liveCtx = {
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    get extensionSettings() { return hostState.extensionSettings; },
    get characters() { return hostState.characters; },
    get characterId() { return hostState.this_chid ?? -1; },
    get groupId() { return hostState.selected_group; },
    get chat() { return hostState.chat; },
    get chatMetadata() { return hostState.chatMetadata; },
    getCurrentChatId: () => 'chat_reg_1',
    resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'alice.png', file_name: 'chat_reg_1' }),
    saveSettings: (...args) => hostState.saveSettings(...args),
    saveSettingsDebounced: (...args) => hostState.saveSettingsDebounced(...args),
    eventSource: hostEventSource,
    eventTypes: hostEventTypes,
    translate: (k) => String(k ?? ''),
    getCurrentLocale: () => 'en',
    addLocaleData: () => {},
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    escapeHtml: (s) => String(s ?? ''),
    secrets: { state: {} },
    getChatState: async () => null,
    loadWorldInfo: async () => ({ entries: {} }),
    setExtensionPrompt: jest.fn(),
    worldInfoEntry: {
        template: () => ({}),
        setGlobalSelection: async () => false,
    },
    regex: {
        SCRIPT_TYPES: {},
        placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        registerManagedRegexProvider: () => ({ setScripts: () => {}, unregister: () => {} }),
        registerRegexProvider: () => ({ refresh: () => {}, unregister: () => {} }),
        getScripts: () => [],
        getScriptsByType: () => [],
    },
    connectionProfiles: {
        list: () => hostState.connectionProfiles,
        embedding: { list: () => [], upsert: () => null },
        rerank: { list: () => [], upsert: () => null },
    },
    presets: {
        builtins: { resolvePluginPreset: (v) => String(v || '') },
        getLive: () => null,
        list: () => [],
    },
    getPresetManager: () => ({ getAllPresets: () => [] }),
    runPanel: {
        attachDock: jest.fn(),
        getRunRecorder: () => ({ history: () => [], currents: () => [], subscribe: () => () => {} }),
    },
    registerExtensionApi: (name, api) => extApis.registerExtensionApi(name, api),
    Popup: { show: { confirm: async () => true, input: async () => null } },
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
    getExtensionApi: (name) => {
        if (name === 'workbench' && hostState.activeWbRegistry) {
            const reg = hostState.activeWbRegistry;
            return {
                apiVersion: 1,
                registerSettings: (def) => reg.registerSettings(def),
                registerWorkspace: (def) => reg.registerWorkspace(def),
                registerIterateTarget: (def) => reg.registerIterateTarget(def),
                registerAskProvider: (def) => reg.registerAskProvider(def),
                registerSuggestRuleProvider: (def) => reg.registerSuggestRuleProvider(def),
                getWorkspaces: (opts) => reg.getWorkspaces(opts),
                getIterateTargets: (opts) => reg.getIterateTargets(opts),
                getUiMode: () => reg.getUiMode(liveCtx),
                notify: () => reg.notify(),
                open: (opts) => reg.open(opts),
            };
        }
        return extApis.getExtensionApi(name);
    },
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
        yaml: {},
    },
};

installBrowserModuleContext(() => liveCtx);

// Host boundary mocks needed only by stable-diffusion/index.js & illustration/index.js
jest.unstable_mockModule('fflate', () => ({
    gzipSync: () => new Uint8Array(),
    gzip: () => {},
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    Generate: jest.fn(),
    animation_duration: 0,
    appendMediaToMessage: jest.fn(),
    ensureSwipes: jest.fn(),
    eventSource: hostEventSource,
    event_types: hostEventTypes,
    extractJsonFromData: () => null,
    extractMessageFromData: () => '',
    formatCharacterAvatar: () => '',
    generateQuietPrompt: jest.fn(async () => ''),
    getCharacterAvatar: () => '',
    getCharacterDescription: () => '',
    getCharacterScenario: () => '',
    getCurrentChatId: () => 'chat_reg_1',
    getGenerateUrl: () => '/api/backends/chat-completions/generate',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getUserAvatar: () => '',
    name1: 'User',
    name2: 'Assistant',
    saveSettingsDebounced: (...args) => hostState.saveSettingsDebounced(...args),
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    systemUserName: 'System',
    get this_chid() { return hostState.this_chid; },
    user_avatar: 'user.png',
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    get extension_settings() { return hostState.extensionSettings; },
    getContext: () => liveCtx,
    renderExtensionTemplateAsync: jest.fn(async (_ext, tpl) => {
        if (tpl === 'settings') return SD_SETTINGS_HTML;
        if (tpl === 'button') return '<div id="sd_gen"></div>';
        if (tpl === 'dropdown') return '<div id="sd_dropdown"></div>';
        if (tpl === 'activity-menu') return '<div id="sd_activity_panel"></div>';
        if (tpl === 'illustration-menu') return '<div id="sd_illustration_open_studio"></div><div id="sd_illustration_generate_last"></div>';
        return '';
    }),
    writeExtensionField: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../../public/scripts/group-chats.js', () => ({
    get selected_group() { return hostState.selected_group; },
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    clamp: (v, min, max) => Math.max(min, Math.min(max, v)),
    deepMerge: (a, b) => ({ ...a, ...b }),
    delay: async () => {},
    escapeHtml: (s) => String(s ?? ''),
    getBase64Async: async () => '',
    getCharaFilename: () => '',
    initScrollHeight: jest.fn(),
    isFalseBoolean: (v) => v === false || v === 'false',
    isTrueBoolean: (v) => v === true || v === 'true',
    resetScrollHeight: jest.fn(async () => {}),
    saveBase64AsFile: async () => '',
    stringFormat: (s, ...args) => String(s ?? '').replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? '')),
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    getMessageTimeStamp: () => '',
    humanizedDateTime: () => '',
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: {},
    secret_state: {},
}));
jest.unstable_mockModule('../../public/scripts/nai-settings.js', () => ({
    getNovelAnlas: async () => 0,
    getNovelUnlimitedImageGeneration: () => false,
    loadNovelSubscriptionData: async () => ({}),
}));
jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    getMultimodalCaption: async () => '',
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (p) => p },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number' },
    SlashCommandArgument: class { static fromProps(p) { return p; } },
    SlashCommandNamedArgument: class { static fromProps(p) { return p; } },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: { boolean: () => () => [] },
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: { show: { confirm: async () => true, input: async () => null } },
    callGenericPopup: jest.fn(async () => null),
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001, CUSTOM2: 1002 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
}));
jest.unstable_mockModule('../../public/scripts/tool-calling.js', () => ({
    ToolManager: { registerFunctionTool: jest.fn(), unregisterFunctionTool: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/macros/macro-system.js', () => ({
    macros: { register: jest.fn() },
    MacroCategory: { PROMPTS: 'prompts' },
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    oai_settings: {},
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    power_user: { experimental_macro_engine: true },
}));
jest.unstable_mockModule('../../public/scripts/macros.js', () => ({
    MacrosParser: { registerMacro: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/chats.js', () => ({
    deleteMediaFromServer: jest.fn(async () => {}),
}));
jest.unstable_mockModule('../../public/scripts/image-generation/registry.js', () => ({
    setImageGenerationProvider: jest.fn(),
}));

const { createWorkbenchRegistry } = await import('../../public/scripts/extensions/workbench/registry.js');
const { mountWorkbench } = await import('../../public/scripts/extensions/workbench/app.js');
const { createIteratePage } = await import('../../public/scripts/extensions/workbench/pages/iterate.js');
const { openWorkspaceInPopup, closeAllWorkspacePopups } = await import('../../public/scripts/lens-shared/workspace-popup.js');
const { initSdLens, getSdWorkspace } = await import('../../public/scripts/extensions/stable-diffusion/lens/index.js');
const { createSdSuggestRuleProvider } = await import('../../public/scripts/extensions/stable-diffusion/lens/providers.js');
const { initOrchestraLens } = await import('../../public/scripts/extensions/orchestrator/lens/index.js');
const { notifyMemorySettingsChanged } = await import('../../public/scripts/extensions/memory-graph/settings-events.js');
const { FILTER_CHANGED_EVENT } = await import('../../public/scripts/extensions/memory-graph/lens/filter/filter-runtime.js');
const { createLukerSource } = await import('../../public/scripts/extensions/memory-graph/lens/source-luker.js');
const sdMainMod = await import('../../public/scripts/extensions/stable-diffusion/index.js');

const flush = () => new Promise(r => setTimeout(r, 15));

beforeAll(() => {
    globalThis.structuredClone ??= v => JSON.parse(JSON.stringify(v));
    if (!globalThis.CSS) globalThis.CSS = {};
    globalThis.CSS.supports ??= () => true;
    globalThis.CSS.escape ??= s => String(s).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, c => `\\${c}`);
    globalThis.requestAnimationFrame ??= cb => setTimeout(cb, 0);
    globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
    globalThis.matchMedia ??= () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
});

beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    hostListeners.clear();
    hostState.saveSettingsDebounced.mockClear();
    hostState.saveSettings.mockClear();
    hostState.extensionSettings.workbench = { uiMode: 'advanced' };
    hostState.extensionSettings.orchestrator = { enabled: false, executionMode: 'spec' };
    hostState.extensionSettings.memory_graph = { enabled: true, nodeTypeSchema: [] };
    hostState.extensionSettings.memory_lens = {};
    hostState.extensionSettings.sd = {};
    hostState.activeWbRegistry = null;
    globalThis.toastr = { success: jest.fn(), warning: jest.fn(), error: jest.fn(), clear: jest.fn() };
});

afterEach(() => {
    closeAllWorkspacePopups();
    delete globalThis.toastr;
    jest.restoreAllMocks();
});

describe('Workbench regression sweep: deep links, iterate cross-target guards, SD live sync, popup & MG refresh', () => {
    test('1. Simple mode & disabled-workspace external deep links resolve to target workspace/focused shell and return cleanly', async () => {
        hostState.extensionSettings.workbench = { uiMode: 'simple' };
        hostState.extensionSettings.sd = {
            source: 'google',
            illustration: { enabled: false, autoGenerate: false, currentPresetId: 'p1', presets: [{ id: 'p1', name: 'P1', illustrationPrompt: 'p', studioPrompt: 's' }] },
        };
        hostState.extensionSettings.orchestrator = { enabled: false, executionMode: 'spec' };

        const reg = createWorkbenchRegistry();
        hostState.activeWbRegistry = reg;

        // Register SD & Orch (both currently disabled in Simple mode!)
        const cleanupSd = initSdLens({ getContext: () => liveCtx });
        const orchAttachSpy = jest.fn();
        const prevRunPanel = liveCtx.runPanel;
        liveCtx.runPanel = {
            attachDock: orchAttachSpy,
            getRunRecorder: () => ({ history: () => [], currents: () => [], subscribe: () => () => {} }),
        };
        initOrchestraLens();

        const wb = mountWorkbench({
            registry: reg,
            source: {
                getContext: () => liveCtx,
                readSettings: () => hostState.extensionSettings.workbench,
                writeSettings: (next) => { hostState.extensionSettings.workbench = next; },
                loadSnapshot: async () => ({ chat: null, preset: null, card: null, world: null, budget: null, providers: {} }),
                subscribe: () => () => {},
                historyStorage: () => null,
                listQuickFeatures: () => [],
                describeModules: () => ({}),
                readSimpleControls: () => ({ functionCalling: false, auxiliaryProfile: '', auxiliaryPreset: '' }),
                setFunctionCalling: () => true,
                hasEnabledRunPanelProducer: () => false,
                moduleAlerts: () => [],
            },
            container: document.body,
        });
        reg.setOpenHandler((opts) => wb.open(opts));
        await flush();

        try {
            const layer = document.querySelector('.wbench');
            expect(layer.classList.contains('is-simple-shell')).toBe(true);

            // 1A + 1B: open({ ws: 'sd', subview: 'studio' }) in simple mode with SD disabled (no explicit chrome passed)
            await wb.open({ ws: 'sd', subview: 'studio' });
            await flush();
            expect(layer.querySelector('[data-workspace="sd"]')).not.toBeNull();
            expect(layer.querySelector('[data-sd-view="studio"]')).not.toBeNull();
            expect(layer.classList.contains('is-focused')).toBe(true);
            expect(layer.querySelector('.wb-sh-nav-bar').hidden).toBe(true);
            const backBtn = layer.querySelector('.wb-back-btn');
            expect(backBtn.hidden).toBe(false);
            backBtn.click();
            await flush();
            expect(layer.classList.contains('is-focused')).toBe(false);
            expect(layer.querySelector('.wb-sh-home')).not.toBeNull();

            // Non-simple core pages (ai / plugins / settings) without explicit chrome in simple mode auto-enter focused chrome
            for (const opts of [{ page: 'ai', ws: 'sd' }, { page: 'plugins' }, { page: 'settings' }]) {
                await wb.open(opts);
                await flush();
                expect(layer.classList.contains('is-focused')).toBe(true);
                expect(layer.querySelector('.wb-sh-nav-bar').hidden).toBe(true);
                expect(layer.querySelector('.wb-back-btn').hidden).toBe(false);
                layer.querySelector('.wb-back-btn').click();
                await flush();
                expect(layer.querySelector('.wb-sh-home')).not.toBeNull();
            }

            // Hardened Run Panel onInspect (orchestrator) & SuggestRule Run Traces (sd) work when disabled in simple AND advanced mode
            const orchDockOpts = orchAttachSpy.mock.calls[0]?.[1];
            expect(typeof orchDockOpts?.onInspect).toBe('function');
            orchDockOpts.onInspect('orchestrator:run_hist_1');
            await flush();
            expect(layer.querySelector('[data-workspace="orch"]')).not.toBeNull();
            expect(layer.classList.contains('is-focused')).toBe(true);
            layer.querySelector('.wb-back-btn').click();
            await flush();

            const sdSuggest = createSdSuggestRuleProvider(() => liveCtx);
            const runRule = sdSuggest.rules.find(r => r.id === 'sd.last-run-failed');
            const hit = runRule.check({ sd: { lastRun: { runKey: 'sd:run_1', status: 'error', error: '502' } } });
            hit.actions[0].run();
            await flush();
            expect(layer.querySelector('[data-workspace="sd"]')).not.toBeNull();
            expect(layer.querySelector('[data-sd-view="run"]')).not.toBeNull();

            // Advanced mode + disabled workspace: Run Panel onInspect open({ ws: 'orch', subview: 'run', runKey }) STILL mounts ws:orch
            await reg.setUiMode('advanced', liveCtx);
            await wb.open({ page: 'home' });
            await flush();
            orchDockOpts.onInspect('orchestrator:run_hist_2');
            await flush();
            expect(layer.querySelector('[data-workspace="orch"]')).not.toBeNull();
        } finally {
            liveCtx.runPanel = prevRunPanel;
            wb.close();
            cleanupSd();
        }
    });

    test('2. iterate.js pins registered disabled targets on explicit o.ws and blocks unknown target draft/autoSend leakage', async () => {
        const reg = createWorkbenchRegistry();
        let sdEnabled = false;
        const aiRequestSpy = jest.fn(async () => ({ text: 'ok', calls: [] }));

        reg.registerIterateTarget({
            id: 'preset',
            label: 'Preset',
            tone: 'preset',
            scopes: async () => ({ global: true }),
            load: async () => ({ live: { name: 'Default' }, target: { scope: 'global' }, title: 'Preset' }),
            prompt: async () => 'sys',
            tools: async () => [],
            isRead: () => false,
            runRead: async () => ({}),
            runEdit: async (_c, l) => l,
            units: () => new Map(),
            rebuild: (_b, a) => a,
            commit: async () => ({ applied: [], skipped: [], failure: '' }),
        });
        reg.registerIterateTarget({
            id: 'sd',
            label: 'Image Generation',
            tone: 'sd',
            isEnabled: () => sdEnabled,
            scopes: async () => ({ global: true }),
            load: async () => ({ live: { source: 'google' }, target: { scope: 'global' }, title: 'SD' }),
            prompt: async () => 'sd sys',
            tools: async () => [],
            isRead: () => false,
            runRead: async () => ({}),
            runEdit: async (_c, l) => l,
            units: () => new Map(),
            rebuild: (_b, a) => a,
            commit: async () => ({ applied: [], skipped: [], failure: '' }),
        });

        const toasts = [];
        const app = {
            sessions: { list: async () => [], get: async () => null, create: async (d) => ({ id: 's1', ...d }), update: async (_id, p) => p },
            history: { canUndo: () => false, record: () => 'h1' },
            snapshot: () => ({ chat: { label: 'Chat 1' }, preset: { name: 'Default', ref: { collection: 'openai', name: 'Default' } } }),
            settings: () => ({ builtinPrompt: false, reviewChanges: true }),
            saveSettings: jest.fn(),
            iterateTargets: (opts = {}) => reg.getIterateTargets({ enabledOnly: true, ...opts }),
            allIterateTargets: () => reg.getIterateTargets({ enabledOnly: false }),
            isOpen: () => true,
            isCompact: () => false,
            uiMode: () => 'simple',
            refreshBadges: jest.fn(),
            toast: (msg, opts) => toasts.push({ msg, opts }),
            reload: jest.fn(),
            source: { lastReply: async () => '', aiRequest: aiRequestSpy },
        };

        const page = createIteratePage(app);
        document.body.appendChild(page.el);

        try {
            // 2A: Explicit disabled registered target 'sd' -> pinned, selected, composer visible, draft filled to 'sd'
            await page.show({ page: 'ai', ws: 'sd', scope: 'global', draft: 'Diagnose SD failure sd:run_9' });
            await flush();

            const segBtns = [...page.el.querySelectorAll('.wb-ws-seg .lw-seg-btn')];
            const selectedBtn = segBtns.find(b => b.getAttribute('aria-pressed') === 'true');
            expect(selectedBtn?.textContent).toContain('Image Generation');
            const textarea = page.el.querySelector('textarea.wb-input');
            expect(page.el.querySelector('.wb-composer').hidden).toBe(false);
            expect(textarea.value).toBe('Diagnose SD failure sd:run_9');
            expect(page.el.textContent).not.toContain('This workbench is unavailable');

            // User manually switches to 'preset' -> disabled 'sd' unpins from target segmented control
            const presetBtn = segBtns.find(b => b.textContent.includes('Preset'));
            presetBtn.click();
            await flush();
            expect([...page.el.querySelectorAll('.wb-ws-seg .lw-seg-btn')].map(b => b.textContent)).not.toContain('Image Generation');

            // 2B: Completely unknown target 'missing_ext' -> NEVER leaks draft or autoSend seed into 'preset'!
            textarea.value = 'Existing preset note';
            await page.show({
                page: 'ai',
                ws: 'missing_ext',
                draft: 'SENSITIVE MISSING DRAFT',
                seedPrompt: 'AUTO SEND LEAK',
                autoSend: true,
            });
            await flush();

            expect(textarea.value).toBe('Existing preset note');
            expect(textarea.value).not.toContain('SENSITIVE MISSING DRAFT');
            expect(textarea.value).not.toContain('AUTO SEND LEAK');
            expect(aiRequestSpy).not.toHaveBeenCalled();
            expect(toasts.some(t => t.opts?.error === true)).toBe(true);
        } finally {
            page.destroy();
            page.el.remove();
        }
    });

    test('3. stable-diffusion/index.js syncs native drawer controls on SETTINGS_UPDATED with zero saveSettingsDebounced write-back and guards focused input', async () => {
        document.body.innerHTML = '<div id="sd_container"></div><div id="sd_wand_container"></div><div id="extensionsMenu"></div>';
        hostState.extensionSettings.sd = {
            source: 'google',
            prompt_prefix: 'initial_prefix',
            negative_prompt: 'initial_neg',
            style: 'Default',
            styles: [
                { name: 'Default', prefix: 'initial_prefix', negative: 'initial_neg' },
                { name: 'Anime', prefix: 'anime_prefix', negative: 'anime_neg' },
            ],
            scale: 7,
            steps: 20,
            width: 512,
            height: 768,
            hr_scale: 1.5,
            denoising_strength: 0.5,
            hr_second_pass_steps: 10,
            wand_visible: false,
            command_visible: false,
            interactive_mode: false,
            function_tool: false,
            generationPresets: {
                currentId: 'gp_1',
                presets: [
                    { id: 'gp_1', name: 'GP 1', config: { source: 'google', prompt_prefix: 'initial_prefix', scale: 7 } },
                    { id: 'gp_2', name: 'GP 2', config: { source: 'google', prompt_prefix: 'pack_prefix', scale: 9 } },
                ],
            },
            illustration: {
                enabled: true,
                autoGenerate: false,
                initialized: true,
                currentPresetId: 'p1',
                presets: [{ id: 'p1', name: 'P1', illustrationPrompt: 'ill', studioPrompt: 'stu', llm: {}, explorationLlm: {} }],
            },
        };

        await sdMainMod.init();
        await flush();

        // Clear any init-time save calls
        hostState.saveSettingsDebounced.mockClear();

        // Simulate external preset pack / snapshot restore mutating extension_settings.sd + emitting SETTINGS_UPDATED
        const sd = hostState.extensionSettings.sd;
        sd.prompt_prefix = 'restored_prefix';
        sd.negative_prompt = 'restored_neg';
        sd.style = 'Anime';
        sd.wand_visible = true;
        sd.command_visible = true;
        sd.scale = 9.5;
        sd.steps = 32;
        sd.generationPresets.currentId = 'gp_2';

        hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
        await flush();

        expect(document.getElementById('sd_prompt_prefix').value).toBe('restored_prefix');
        expect(document.getElementById('sd_negative_prompt').value).toBe('restored_neg');
        expect(document.getElementById('sd_style').value).toBe('Anime');
        expect(document.getElementById('sd_wand_visible').checked).toBe(true);
        expect(document.getElementById('sd_command_visible').checked).toBe(true);
        expect(document.getElementById('sd_scale').value).toBe('9.5');
        expect(document.getElementById('sd_scale_value').value).toBe('9.5');
        expect(document.getElementById('sd_generation_preset').value).toBe('gp_2');

        // Zero write amplification & generationPresets not overwritten back to old DOM
        expect(hostState.saveSettingsDebounced).not.toHaveBeenCalled();
        expect(sd.generationPresets.presets.find(p => p.id === 'gp_2').config.prompt_prefix).toBe('pack_prefix');

        // Focus guard: when #sd_prompt_prefix is actively focused, keep its value untouched while syncing all other controls
        const prefixEl = document.getElementById('sd_prompt_prefix');
        prefixEl.focus();
        prefixEl.value = 'user typing right now';
        expect(document.activeElement).toBe(prefixEl);

        sd.prompt_prefix = 'external_overwrite_should_skip_focused';
        sd.negative_prompt = 'external_neg_2';
        sd.wand_visible = false;
        hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
        await flush();

        expect(prefixEl.value).toBe('user typing right now');
        expect(document.getElementById('sd_negative_prompt').value).toBe('external_neg_2');
        expect(document.getElementById('sd_wand_visible').checked).toBe(false);
        expect(hostState.saveSettingsDebounced).not.toHaveBeenCalled();

        // Also verify #sd_open_workbench_studio click handles both Simple mode workbench and popup fallback
        const studioBtn = document.getElementById('sd_open_workbench_studio');
        expect(studioBtn).not.toBeNull();
        const cleanupSd = initSdLens({ getContext: () => liveCtx });
        try {
            const openSpy = jest.fn();
            hostState.activeWbRegistry = {
                registerSettings: jest.fn(() => () => {}),
                registerWorkspace: jest.fn(() => () => {}),
                registerIterateTarget: jest.fn(() => () => {}),
                registerAskProvider: jest.fn(() => () => {}),
                registerSuggestRuleProvider: jest.fn(() => () => {}),
                getWorkspaces: () => [],
                getIterateTargets: () => [],
                getUiMode: () => 'simple',
                notify: jest.fn(),
                open: openSpy,
            };
            studioBtn.click();
            expect(openSpy).toHaveBeenCalledWith({ ws: 'sd', subview: 'studio', chrome: 'focused' });

            // When Workbench is disabled/unavailable, fallback opens standalone Studio popup
            hostState.activeWbRegistry = null;
            studioBtn.click();
            await flush();
            expect(document.querySelector('.lw-ws-popup[data-workspace="sd"]')).not.toBeNull();
        } finally {
            cleanupSd();
        }
    });

    test('4. openWorkspaceInPopup subscribes/unsubscribes SETTINGS_UPDATED -> instance.onSnapshot(), and MG source-luker forwards settings/filter events', async () => {
        // 4A: openWorkspaceInPopup + real SD workspace
        hostState.extensionSettings.sd = {
            source: 'google',
            illustration: {
                enabled: true,
                currentPresetId: 'p1',
                presets: [{ id: 'p1', name: 'P1', illustrationPrompt: 'p', studioPrompt: 's', llm: {}, explorationLlm: {} }],
            },
        };
        const cleanupSd = initSdLens({ getContext: () => liveCtx });
        const sdWorkspace = getSdWorkspace();
        const onSnapshotSpy = jest.fn();
        const wrappedWorkspace = {
            ...sdWorkspace,
            mount(container, mountCtx) {
                const inst = sdWorkspace.mount(container, mountCtx);
                const origSnap = inst.onSnapshot?.bind(inst);
                return {
                    ...inst,
                    onSnapshot() {
                        onSnapshotSpy();
                        return origSnap?.();
                    },
                };
            },
        };

        const popup = openWorkspaceInPopup(wrappedWorkspace, { opts: { subview: 'studio' }, title: 'Image Studio' });
        await flush();

        try {
            hostState.extensionSettings.sd.illustration.presets.push({
                id: 'p_popup_2',
                name: 'Popup Synced Preset',
                illustrationPrompt: 'p2',
                studioPrompt: 's2',
                llm: {},
                explorationLlm: {},
            });
            hostState.extensionSettings.sd.illustration.currentPresetId = 'p_popup_2';
            hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
            await flush();

            expect(onSnapshotSpy).toHaveBeenCalled();
            const popupSelect = document.querySelector('.lw-ws-popup [data-sd-role="studio-preset"]');
            expect(popupSelect?.value).toBe('p_popup_2');

            // Closing popup unsubscribes SETTINGS_UPDATED
            const callsBeforeClose = onSnapshotSpy.mock.calls.length;
            popup.close();
            hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
            await flush();
            expect(onSnapshotSpy.mock.calls.length).toBe(callsBeforeClose);
        } finally {
            popup?.close?.();
            cleanupSd();
        }

        // 4B: memory-graph/lens/source-luker.js subscribe forwards SETTINGS_EVENTS, subscribeMemorySettings, and FILTER_CHANGED_EVENT
        const mgSource = createLukerSource();
        const topReasons = [];
        const settingsReasons = [];
        const unsubTop = mgSource.subscribe((r) => topReasons.push(r));
        const unsubSettings = mgSource.settings.subscribe((r) => settingsReasons.push(r));

        try {
            hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
            notifyMemorySettingsChanged();
            globalThis.dispatchEvent(new CustomEvent(FILTER_CHANGED_EVENT));
            await flush();

            expect(topReasons.length).toBeGreaterThanOrEqual(3);
            expect(settingsReasons.length).toBeGreaterThanOrEqual(3);

            const beforeUnsubTop = topReasons.length;
            const beforeUnsubSettings = settingsReasons.length;
            unsubTop();
            unsubSettings();

            hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
            notifyMemorySettingsChanged();
            globalThis.dispatchEvent(new CustomEvent(FILTER_CHANGED_EVENT));
            await flush();

            expect(topReasons.length).toBe(beforeUnsubTop);
            expect(settingsReasons.length).toBe(beforeUnsubSettings);
        } finally {
            unsubTop();
            unsubSettings();
        }
    });

    test('5. opening SD Studio in Workbench on a non-ComfyUI backend does not trigger sd:capabilities-updated recursion', async () => {
        document.body.innerHTML = '<div id="sd_container"></div><div id="sd_wand_container"></div><div id="extensionsMenu"></div>';
        hostState.extensionSettings.workbench = { uiMode: 'advanced' };
        hostState.extensionSettings.sd = {
            source: 'auto',
            auto_url: 'http://127.0.0.1:7860',
            model: 'checkpoint_a',
            illustration: {
                enabled: true,
                autoGenerate: false,
                initialized: true,
                currentPresetId: 'p1',
                presets: [{ id: 'p1', name: 'P1', illustrationPrompt: 'ill', studioPrompt: 'stu', llm: {}, explorationLlm: {} }],
            },
        };

        const prevFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => [],
            text: async () => '',
        }));

        const reg = createWorkbenchRegistry();
        hostState.activeWbRegistry = reg;
        const wb = mountWorkbench({
            registry: reg,
            source: {
                getContext: () => liveCtx,
                readSettings: () => hostState.extensionSettings.workbench,
                writeSettings: (next) => { hostState.extensionSettings.workbench = next; },
                loadSnapshot: async () => ({ chat: null, preset: null, card: null, world: null, budget: null, providers: {} }),
                subscribe: () => () => {},
                historyStorage: () => null,
                listQuickFeatures: () => [],
                describeModules: () => ({}),
                readSimpleControls: () => ({ functionCalling: false, auxiliaryProfile: '', auxiliaryPreset: '' }),
                setFunctionCalling: () => true,
                hasEnabledRunPanelProducer: () => false,
                moduleAlerts: () => [],
            },
            container: document.body,
        });
        reg.setOpenHandler((opts) => wb.open(opts));

        try {
            await sdMainMod.init();
            await flush();

            const sdContainer = document.getElementById('sd_container');
            let capEventCount = 0;
            const origDispatch = sdContainer.dispatchEvent.bind(sdContainer);
            jest.spyOn(sdContainer, 'dispatchEvent').mockImplementation((event) => {
                if (event?.type === 'sd:capabilities-updated') {
                    capEventCount += 1;
                    if (capEventCount > 20) {
                        throw new Error(`Runaway sd:capabilities-updated loop (${capEventCount} dispatches)`);
                    }
                }
                return origDispatch(event);
            });

            await wb.open({ ws: 'sd', subview: 'studio' });
            await flush();

            expect(capEventCount).toBe(0);
            expect(document.querySelector('.wbench [data-workspace="sd"]')).not.toBeNull();
            expect(document.querySelector('.wbench [data-sd-view="studio"]')).not.toBeNull();

            // External SETTINGS_UPDATED still syncs Studio presets once without re-entering capability broadcasts
            hostState.extensionSettings.sd.illustration.presets.push({
                id: 'p2',
                name: 'Synced Preset',
                illustrationPrompt: 'ill2',
                studioPrompt: 'stu2',
                llm: {},
                explorationLlm: {},
            });
            hostState.extensionSettings.sd.illustration.currentPresetId = 'p2';
            hostEventSource.emit(hostEventTypes.SETTINGS_UPDATED);
            await flush();

            expect(capEventCount).toBe(1);
            expect(document.querySelector('.wbench [data-sd-role="studio-preset"]')?.value).toBe('p2');
        } finally {
            wb.close();
            reg.reset();
            hostState.activeWbRegistry = null;
            if (prevFetch === undefined) delete globalThis.fetch;
            else globalThis.fetch = prevFetch;
        }
    });

    test('6. opening SD Studio on ComfyUI avoids workflow fetch storms and still broadcasts when slot count genuinely changes', async () => {
        document.body.innerHTML = '<div id="sd_container"></div><div id="sd_wand_container"></div><div id="extensionsMenu"></div>';
        hostState.extensionSettings.workbench = { uiMode: 'advanced' };
        hostState.extensionSettings.sd = {
            source: 'comfy',
            comfy_type: 'standard',
            comfy_url: 'http://127.0.0.1:8188',
            comfy_workflow: 'ref-flow.json',
            character_reference_enabled: true,
            character_reference_mode: 'text_and_image',
            illustration: {
                enabled: true,
                autoGenerate: false,
                initialized: true,
                currentPresetId: 'p1',
                presets: [{ id: 'p1', name: 'P1', illustrationPrompt: 'ill', studioPrompt: 'stu', llm: {}, explorationLlm: {} }],
            },
        };

        let workflowJson = JSON.stringify({
            1: { class_type: 'LoadImage', inputs: { image: '%ref_image_1%' } },
            2: { class_type: 'LoadImage', inputs: { image: '%ref_image_2%' } },
        });
        let workflowFetchCount = 0;

        const prevFetch = globalThis.fetch;
        globalThis.fetch = jest.fn(async (url) => {
            if (String(url) === '/api/sd/comfy/workflow') {
                workflowFetchCount += 1;
                if (workflowFetchCount > 20) {
                    throw new Error(`Runaway /api/sd/comfy/workflow fetch loop (${workflowFetchCount} calls)`);
                }
                return {
                    ok: true,
                    json: async () => workflowJson,
                    text: async () => workflowJson,
                };
            }
            return {
                ok: true,
                json: async () => [],
                text: async () => '',
            };
        });

        const reg = createWorkbenchRegistry();
        hostState.activeWbRegistry = reg;
        const wb = mountWorkbench({
            registry: reg,
            source: {
                getContext: () => liveCtx,
                readSettings: () => hostState.extensionSettings.workbench,
                writeSettings: (next) => { hostState.extensionSettings.workbench = next; },
                loadSnapshot: async () => ({ chat: null, preset: null, card: null, world: null, budget: null, providers: {} }),
                subscribe: () => () => {},
                historyStorage: () => null,
                listQuickFeatures: () => [],
                describeModules: () => ({}),
                readSimpleControls: () => ({ functionCalling: false, auxiliaryProfile: '', auxiliaryPreset: '' }),
                setFunctionCalling: () => true,
                hasEnabledRunPanelProducer: () => false,
                moduleAlerts: () => [],
            },
            container: document.body,
        });
        reg.setOpenHandler((opts) => wb.open(opts));

        try {
            await sdMainMod.init();
            await flush();

            expect(document.querySelector('#sd_reference_warnings [data-warning-code="comfy_missing_ref_slots"]')).toBeNull();

            const sdContainer = document.getElementById('sd_container');
            let capEventCount = 0;
            const origDispatch = sdContainer.dispatchEvent.bind(sdContainer);
            jest.spyOn(sdContainer, 'dispatchEvent').mockImplementation((event) => {
                if (event?.type === 'sd:capabilities-updated') {
                    capEventCount += 1;
                    if (capEventCount > 20) {
                        throw new Error(`Runaway sd:capabilities-updated loop (${capEventCount} dispatches)`);
                    }
                }
                return origDispatch(event);
            });

            workflowFetchCount = 0;
            await wb.open({ ws: 'sd', subview: 'studio' });
            await flush();
            await flush();

            expect(capEventCount).toBe(0);
            expect(workflowFetchCount).toBeLessThanOrEqual(2);

            // When the workflow actually loses its reference slots, a single update is broadcast and warnings render
            workflowFetchCount = 0;
            workflowJson = JSON.stringify({
                1: { class_type: 'KSampler', inputs: {} },
            });
            await liveCtx.getExtensionApi('sd').getCapabilities();
            await flush();
            await flush();

            expect(capEventCount).toBe(1);
            expect(workflowFetchCount).toBeLessThanOrEqual(2);
            expect(document.querySelector('#sd_reference_warnings [data-warning-code="comfy_missing_ref_slots"]')).not.toBeNull();
        } finally {
            wb.close();
            reg.reset();
            hostState.activeWbRegistry = null;
            if (prevFetch === undefined) delete globalThis.fetch;
            else globalThis.fetch = prevFetch;
        }
    });

    test('7. Workbench cleans up popup child overlays on page switch, collapse, and close, and guards Escape on IME or child overlay', async () => {
        hostState.extensionSettings.workbench = { uiMode: 'advanced' };
        const reg = createWorkbenchRegistry();
        hostState.activeWbRegistry = reg;
        const pageDiv = (name) => {
            const el = document.createElement('div');
            el.dataset.testPage = name;
            return { el };
        };
        const wb = mountWorkbench({
            registry: reg,
            pages: {
                simple: () => pageDiv('simple'),
                home: () => pageDiv('home'),
                ask: () => pageDiv('ask'),
                ai: () => pageDiv('ai'),
                hist: () => pageDiv('hist'),
                api: () => pageDiv('api'),
                settings: () => pageDiv('settings'),
                plugins: () => pageDiv('plugins'),
            },
            source: {
                getContext: () => liveCtx,
                readSettings: () => hostState.extensionSettings.workbench,
                writeSettings: (next) => { hostState.extensionSettings.workbench = next; },
                loadSnapshot: async () => ({ chat: null, preset: null, card: null, world: null, budget: null, providers: {} }),
                subscribe: () => () => {},
            },
            startCollapsed: false,
        });

        try {
            const layer = document.querySelector('.wbench');
            expect(layer).not.toBeNull();

            const attachOverlay = () => {
                const ov = document.createElement('div');
                ov.className = 'luker-select is-open';
                const dismiss = jest.fn(() => ov.classList.remove('is-open'));
                ov[Symbol.for('luker.overlay.dismiss')] = dismiss;
                layer.appendChild(ov);
                return { ov, dismiss };
            };

            // 1. Escape with IME keyCode 229 does not collapse Workbench
            const focusTarget = layer.querySelector('button') || layer;
            focusTarget.focus();
            const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            Object.defineProperty(imeEsc, 'keyCode', { value: 229 });
            layer.dispatchEvent(imeEsc);
            expect(wb.isCollapsed()).toBe(false);

            // 2. Escape with an open popup child overlay does not collapse Workbench
            const first = attachOverlay();
            layer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            expect(wb.isCollapsed()).toBe(false);

            // 3. Page switch cleans up open child overlays
            wb.open({ page: 'ask' });
            expect(first.dismiss).toHaveBeenCalledTimes(1);
            first.ov.remove();

            // 4. Collapse cleans up open child overlays
            const second = attachOverlay();
            wb.collapse();
            expect(second.dismiss).toHaveBeenCalledTimes(1);
            expect(wb.isCollapsed()).toBe(true);
            second.ov.remove();

            // 5. Close cleans up open child overlays
            wb.expand();
            const third = attachOverlay();
            wb.close();
            expect(third.dismiss).toHaveBeenCalledTimes(1);
        } finally {
            wb.close();
            reg.reset();
            hostState.activeWbRegistry = null;
        }
    });
});
