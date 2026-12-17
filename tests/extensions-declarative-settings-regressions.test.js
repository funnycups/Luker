/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeAll, beforeEach, describe, expect, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_REFS,
    clearBuiltinPresetCache,
} from '../public/scripts/lib/builtin-presets.js';
import { attachWorkbench } from './_wb-ctx.js';

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function realRegexFromString(input) {
    try {
        const m = String(input).match(/(\/?)(.+)\1([a-z]*)/i);
        if (m[3] && !/^(?!.*?(.).*?\1)[gmixXsuUAJ]+$/.test(m[3])) {
            return RegExp(input);
        }
        return new RegExp(m[2], m[3]);
    } catch {
        return undefined;
    }
}

function installTestJQuery(onReadyQueue = []) {
    function wrap(elements) {
        const list = Array.from(elements || []).filter(Boolean);
        const api = Object.assign(list, {
            first() { return wrap(list[0] ? [list[0]] : []); },
            find(selector) {
                const found = [];
                for (const el of list) {
                    if (el.querySelectorAll) {
                        for (const match of el.querySelectorAll(selector)) {
                            if (!found.includes(match)) found.push(match);
                        }
                    }
                }
                return wrap(found);
            },
            html(value) {
                if (value === undefined) return list[0]?.innerHTML ?? '';
                for (const el of list) el.innerHTML = String(value);
                return api;
            },
            append(value) {
                for (const el of list) {
                    if (typeof value === 'string') el.insertAdjacentHTML('beforeend', value);
                    else if (value) el.appendChild(value);
                }
                return api;
            },
            text(value) {
                if (value === undefined) return list[0]?.textContent ?? '';
                for (const el of list) el.textContent = String(value);
                return api;
            },
            val(value) {
                if (value === undefined) return list[0]?.value ?? '';
                for (const el of list) el.value = String(value ?? '');
                return api;
            },
            prop(name, value) {
                if (value === undefined) return list[0]?.[name];
                for (const el of list) el[name] = value;
                return api;
            },
            attr(name, value) {
                if (value === undefined) return list[0]?.getAttribute(name);
                for (const el of list) el.setAttribute(name, String(value));
                return api;
            },
            toggle(show) {
                for (const el of list) el.style.display = show ? '' : 'none';
                return api;
            },
            toggleClass(name, force) {
                for (const el of list) el.classList?.toggle?.(name, force);
                return api;
            },
            hasClass(name) {
                return Boolean(list[0]?.classList?.contains?.(name));
            },
            closest(selector) {
                return wrap(list.map(el => el.closest?.(selector)).filter(Boolean));
            },
            data(key) {
                return list[0]?.dataset?.[key];
            },
            map(fn) {
                return wrap(list.map((el, idx) => fn(idx, el)));
            },
            get() {
                return [...list];
            },
            off(namespace) {
                const ns = String(namespace || '').replace(/^\./, '');
                for (const el of list) {
                    if (!el.__jqHandlers) continue;
                    el.__jqHandlers = el.__jqHandlers.filter((entry) => {
                        if (!ns || entry.ns === ns) {
                            el.removeEventListener(entry.type, entry.listener);
                            return false;
                        }
                        return true;
                    });
                }
                return api;
            },
            on(events, selectorOrHandler, maybeHandler) {
                const selector = typeof selectorOrHandler === 'string' ? selectorOrHandler : null;
                const handler = selector ? maybeHandler : selectorOrHandler;
                const eventNames = String(events).split(/\s+/).filter(Boolean);
                for (const el of list) {
                    if (!el.__jqHandlers) el.__jqHandlers = [];
                    for (const rawName of eventNames) {
                        const [type, ns = ''] = rawName.split('.');
                        const listener = (event) => {
                            if (selector) {
                                const target = event.target instanceof Element ? event.target.closest(selector) : null;
                                if (!target || !el.contains(target)) return;
                                handler.call(target, event);
                            } else {
                                handler.call(el, event);
                            }
                        };
                        el.addEventListener(type, listener);
                        el.__jqHandlers.push({ type, ns, listener });
                    }
                }
                return api;
            },
        });
        return api;
    }

    const jq = (input) => {
        if (typeof input === 'function') {
            onReadyQueue.push(input);
            return;
        }
        if (!input) return wrap([]);
        if (typeof input === 'string') return wrap(document.querySelectorAll(input));
        if (input instanceof Element || input === document || input === window) return wrap([input]);
        return wrap([]);
    };
    globalThis.jQuery = jq;
    globalThis.$ = jq;
    return jq;
}

const listeners = new Map();
const eventSourceMock = {
    on(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
    },
    removeListener(evt, fn) {
        const arr = listeners.get(evt) || [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
    },
    off(evt, fn) {
        this.removeListener(evt, fn);
    },
    emit(evt, payload) {
        for (const fn of [...(listeners.get(evt) || [])]) fn(payload);
    },
};

const eventTypesMock = {
    APP_READY: 'APP_READY',
    SETTINGS_UPDATED: 'SETTINGS_UPDATED',
    CHAT_CHANGED: 'CHAT_CHANGED',
    CHARACTER_EDITED: 'CHARACTER_EDITED',
    CHARACTER_REPLACED: 'CHARACTER_REPLACED',
    MAIN_API_CHANGED: 'MAIN_API_CHANGED',
    CHATCOMPLETION_SOURCE_CHANGED: 'CHATCOMPLETION_SOURCE_CHANGED',
    SECRET_WRITTEN: 'SECRET_WRITTEN',
    SECRET_DELETED: 'SECRET_DELETED',
    PRESET_CHANGED: 'PRESET_CHANGED',
    PRESET_RENAMED: 'PRESET_RENAMED',
    PRESET_DELETED: 'PRESET_DELETED',
    PRESET_GROUPS_CHANGED: 'PRESET_GROUPS_CHANGED',
    OAI_PRESET_CHANGED_AFTER: 'OAI_PRESET_CHANGED_AFTER',
    CONNECTION_PROFILE_CREATED: 'CONNECTION_PROFILE_CREATED',
    CONNECTION_PROFILE_UPDATED: 'CONNECTION_PROFILE_UPDATED',
    CONNECTION_PROFILE_DELETED: 'CONNECTION_PROFILE_DELETED',
};

let activeCtx;
let workbenchCollapsedCount = 0;
let workbenchOpenCalls = [];
let openAiPresets = ['CustomPreset', 'AnotherPreset'];
let presetGroups = [{ id: 'g1', name: 'Roleplay', parentId: null, presets: ['CustomPreset'] }];
let registeredDefs = new Map();
let cpaReadyCallbacks = [];

function createMockContext(overrides = {}) {
    const extSettings = {
        orchestrator: {},
        memory_graph: {},
        search_tools: {},
        character_editor_assistant: {},
        completion_preset_assistant: {},
        sd: {},
    };
    const wbApi = {
        apiVersion: 1,
        registerSettings: (def) => {
            registeredDefs.set(def.id, def);
            return {
                id: def.id,
                unregister: () => registeredDefs.delete(def.id),
                refresh: () => {},
                open: async () => null,
            };
        },
        open: async (opts) => {
            workbenchOpenCalls.push(opts);
            return { close: () => {} };
        },
        collapse: () => {
            workbenchCollapsedCount += 1;
            return true;
        },
        openPresetPackModal: jest.fn(),
    };
    const base = {
        groupId: null,
        characters: [
            { avatar: 'alice.png', name: 'Alice', data: { extensions: {} } },
        ],
        characterId: 0,
        chatId: 'chat-1',
        getCurrentChatId: () => 'chat-1',
        mainApi: 'openai',
        chatCompletionSettings: {
            chat_completion_source: 'openai',
            function_calling: true,
            custom_prompt_post_processing: '',
            enable_web_search: false,
        },
        constants: {
            promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
            wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
            unset: Symbol('unset'),
        },
        extensionSettings: extSettings,
        saveSettings: jest.fn(async () => ({ ok: true })),
        saveSettingsDebounced: jest.fn(),
        writeExtensionField: jest.fn(async (charIdx, moduleName, value) => {
            const char = base.characters[charIdx];
            if (!char) return false;
            char.data = char.data || {};
            char.data.extensions = char.data.extensions || {};
            if (value === base.constants.unset) delete char.data.extensions[moduleName];
            else char.data.extensions[moduleName] = structuredClone(value);
            return true;
        }),
        getExtensionApi: (name) => (name === 'workbench' ? wbApi : null),
        workbench: wbApi,
        registerExtensionApi: () => {},
        eventSource: eventSourceMock,
        eventTypes: eventTypesMock,
        translate: (s) => String(s ?? ''),
        addLocaleData: () => {},
        getCurrentLocale: () => 'en',
        createScopedI18n: () => ({
            t: (strings, ...values) => strings.reduce((r, s, i) => r + s + (values[i] !== undefined ? values[i] : ''), ''),
            translate: (s) => String(s ?? ''),
            format: (tpl, ...values) => String(tpl ?? '').replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? '')),
            has: () => false,
        }),
        connectionProfiles: { list: () => [] },
        presets: {
            list: () => openAiPresets.map(name => ({ collection: 'openai', name })),
            getGroups: (api = 'openai') => (api === 'openai' ? structuredClone(presetGroups) : []),
            getSelected: () => ({ collection: 'openai', name: openAiPresets[0] || 'Default' }),
            getLive: () => ({ body: {} }),
            getStored: () => ({ body: {} }),
            save: async () => ({ ok: true, ref: { name: 'Saved' } }),
        },
        getPresetManager: (kind) => (kind === 'openai'
            ? {
                getAllPresets: () => [...openAiPresets],
                findPreset: (name) => (openAiPresets.includes(name) ? { name } : null),
                savePreset: jest.fn(async () => {}),
            }
            : null),
        worldInfoEntry: {
            template: () => ({}),
            setGlobalSelection: async () => false,
        },
        download: () => {},
        getFileText: async () => '',
        getStringHash: (s) => String(s || '').length,
        escapeHtml: (s) => String(s ?? ''),
        runPanel: {
            getRunDockPrefs: () => ({ autoOpen: true, defaultSize: 'small' }),
            subscribeRunDockPrefs: () => () => {},
        },
        lib: {
            yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
        },
        skills: {
            list: async () => [],
        },
        Popup: class {
            async show() { return 1; }
        },
        POPUP_TYPE: { TEXT: 0, INPUT: 1, CONFIRM: 2, DISPLAY: 4 },
        POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0, CUSTOM1: 1001, CUSTOM2: 1002 },
        ...overrides,
    };
    base.Popup.show = { confirm: jest.fn(async () => true), input: jest.fn(async () => '') };
    return attachWorkbench(base);
}

installTestJQuery(cpaReadyCallbacks);
activeCtx = createMockContext();
globalThis.Luker = { getContext: () => activeCtx };
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    clear: jest.fn(),
};
if (!globalThis.CSS) globalThis.CSS = {};
if (typeof globalThis.CSS.escape !== 'function') globalThis.CSS.escape = (s) => String(s);
if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
    };
}
if (!globalThis.requestAnimationFrame) {
    globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
}
if (!globalThis.cancelAnimationFrame) {
    globalThis.cancelAnimationFrame = () => {};
}

// Minimal ST core boundaries
jest.unstable_mockModule('fflate', () => ({
    gzipSync: (x) => x,
    gzip: (x, _opts, cb) => (typeof _opts === 'function' ? _opts(null, x) : cb?.(null, x)),
}));
jest.unstable_mockModule('../public/script.js', () => ({
    event_types: eventTypesMock,
    eventSource: eventSourceMock,
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    saveSettings: (...args) => activeCtx.saveSettings(...args),
    saveSettingsDebounced: (...args) => activeCtx.saveSettingsDebounced(...args),
    substituteParams: (s) => s,
    chat_metadata: {},
    this_chid: 0,
    characters: [],
    getRequestHeaders: () => ({}),
    saveCharacterDebounced: () => {},
    menu_type: '',
    getExtensionPromptByName: () => '',
    saveMetadata: async () => {},
    getCurrentChatId: () => activeCtx.getCurrentChatId(),
    create_save: {},
    name1: 'User',
    name2: 'Alice',
    isStreamingEnabled: () => false,
    ensureSwipes: () => {},
    cancelTtsPlay: () => {},
}));
jest.unstable_mockModule('../public/scripts/st-context.js', () => ({
    getContext: () => activeCtx,
}));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    extension_settings: new Proxy({}, {
        get: (_t, k) => activeCtx.extensionSettings[k],
        set: (_t, k, v) => { activeCtx.extensionSettings[k] = v; return true; },
        has: (_t, k) => k in activeCtx.extensionSettings,
        ownKeys: () => Reflect.ownKeys(activeCtx.extensionSettings),
        getOwnPropertyDescriptor: (_t, k) => (
            k in activeCtx.extensionSettings
                ? { enumerable: true, configurable: true, writable: true, value: activeCtx.extensionSettings[k] }
                : undefined
        ),
    }),
    getContext: () => activeCtx,
    renderExtensionTemplateAsync: async () => '',
    ModuleWorkerWrapper: class { update() {} },
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] !== undefined ? values[i] : ''), ''),
    translate: (key) => activeCtx.translate(key),
    applyLocale: (x) => x,
    getCurrentLocale: () => activeCtx.getCurrentLocale(),
}));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    clamp: (v, min, max) => Math.max(min, Math.min(max, v)),
    regexFromString: realRegexFromString,
    delay: async () => {},
    escapeRegex: (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    getBase64Async: async () => '',
    getStringHash: (s) => String(s || '').length,
    onlyUnique: (v, i, a) => a.indexOf(v) === i,
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    Popup: class { async show() { return 1; } },
    callGenericPopup: async () => 1,
    POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0, CUSTOM1: 1001, CUSTOM2: 1002 },
    POPUP_TYPE: { TEXT: 0, INPUT: 1, CONFIRM: 2, DISPLAY: 4 },
}));
jest.unstable_mockModule('../public/scripts/chats.js', () => ({
    deleteMediaFromServer: async () => {},
}));
jest.unstable_mockModule('../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));
jest.unstable_mockModule('../public/scripts/skills/skill-manager-panel.js', () => ({
    openSkillManagerPanel: async () => {},
}));
jest.unstable_mockModule('../public/scripts/iteration-library/simulation-review/i18n/index.js', () => ({
    ensureSimulationReviewLocaleData: () => {},
}));
jest.unstable_mockModule('../public/scripts/extensions/orchestrator/lens/index.js', () => ({
    createOrchWorkspace: () => ({ id: 'orch', title: 'Orchestration', mount: () => ({ destroy() {} }) }),
}));
jest.unstable_mockModule('../public/scripts/extensions/memory-graph/lens/index.js', () => ({
    createMemoryWorkspace: () => ({ id: 'memory', title: 'Memory Graph', mount: () => ({ destroy() {} }) }),
}));
jest.unstable_mockModule('../public/scripts/extensions/stable-diffusion/lens/index.js', () => ({
    getSdWorkspace: () => null,
}));

let renderNativeSettings;
let renderWorkbenchSettings;
let orchDefMod;
let orchDefaultsMod;
let orchPresetLibMod;
let orchCharOverridesMod;
let mgDefMod;
let mgFieldsMod;
let searchUiMod;
let searchProvidersMod;
let ceaUiMod;
let ceaSettingsMod;
let ttsUiMod;
let sdUiMod;
let sdDefaultsMod;

beforeAll(async () => {
    const schemaNative = await import('../public/scripts/lens-shared/settings-schema/native.js');
    const schemaWorkbench = await import('../public/scripts/lens-shared/settings-schema/workbench.js');
    renderNativeSettings = schemaNative.renderNativeSettings;
    renderWorkbenchSettings = schemaWorkbench.renderWorkbenchSettings;

    orchDefaultsMod = await import('../public/scripts/extensions/orchestrator/defaults.js');
    orchPresetLibMod = await import('../public/scripts/extensions/orchestrator/preset-library.js');
    orchCharOverridesMod = await import('../public/scripts/extensions/orchestrator/character-overrides.js');
    orchDefMod = await import('../public/scripts/extensions/orchestrator/settings-def.js');

    mgFieldsMod = await import('../public/scripts/extensions/memory-graph/config-iteration/fields.js');
    mgDefMod = await import('../public/scripts/extensions/memory-graph/settings-def.js');

    searchUiMod = await import('../public/scripts/extensions/search-tools/settings-ui.js');
    searchProvidersMod = await import('../public/scripts/extensions/search-tools/providers.js');

    ceaSettingsMod = await import('../public/scripts/extensions/character-editor-assistant/settings.js');
    ceaUiMod = await import('../public/scripts/extensions/character-editor-assistant/editor-ui.js');

    // Load CPA main so its jQuery ready callback registers; only capture CPA's ready callbacks
    cpaReadyCallbacks.length = 0;
    await import('../public/scripts/extensions/completion-preset-assistant/main.js');
    const capturedCpaCallbacks = cpaReadyCallbacks.splice(0);
    cpaReadyCallbacks.push(...capturedCpaCallbacks);

    ttsUiMod = await import('../public/scripts/extensions/tts/settings-ui.js');

    sdDefaultsMod = await import('../public/scripts/extensions/stable-diffusion/illustration/settings.js');
    sdUiMod = await import('../public/scripts/extensions/stable-diffusion/illustration/settings-ui.js');
});

beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    listeners.clear();
    registeredDefs.clear();
    workbenchCollapsedCount = 0;
    workbenchOpenCalls = [];
    clearBuiltinPresetCache();
    activeCtx = createMockContext();
    globalThis.Luker = { getContext: () => activeCtx };
    jest.clearAllMocks();
});

afterEach(() => {
    document.body.innerHTML = '';
});

describe('1. orchestrator/settings-def.js regressions', () => {
    test('lazy-seeds preset dropdowns on cold start for director/agenda/spec/loop, supports card overrides, dynamic builtin, capsule gating, and prompt resets', async () => {
        // Cold start: orchestrator settings exist only with defaults, no prior workspace visit
        activeCtx.extensionSettings.orchestrator = structuredClone(orchDefaultsMod.defaultSettings);

        const def = orchDefMod.ORCHESTRATOR_SETTINGS_DEF;
        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = renderWorkbenchSettings(def, host, { toast: () => {} });

        // Cold start: switching to director, agenda, spec, loop immediately populates non-empty preset dropdown
        for (const mode of ['director', 'agenda', 'spec', 'loop']) {
            await def.store.set('executionMode', mode);
            const presetSelect = host.querySelector(`[data-field-key="activePresetIds.${mode}"] select`);
            expect(presetSelect).not.toBeNull();
            expect(presetSelect.options.length).toBeGreaterThan(0);
            expect(def.store.get(`activePresetIds.${mode}`)).toBeTruthy();
        }

        // Dynamic builtin: llmNodePresetName switches between plugin-only and agent-director
        await def.store.set('executionMode', 'loop');
        const llmTrigger = host.querySelector('[data-field-key="llmNodePresetName"] .luker-gpselect-trigger');
        expect(llmTrigger.textContent).toContain('plugin-only');

        // Capsule group visible in non-director modes
        const capsuleGroup = host.querySelector('[data-group-id="capsule"]');
        expect(capsuleGroup.hidden).toBe(false);

        await def.store.set('executionMode', 'director');
        expect(llmTrigger.textContent).toContain('agent-director');
        // Director mode does NOT inject capsule -> capsule group hidden
        expect(capsuleGroup.hidden).toBe(true);

        // Character card override awareness: card with own loop preset library shows card preset and updates card active slot / clears to global
        activeCtx.characters[0].data.extensions.orchestrator = {
            presetLibraries: {
                loop: {
                    card_p1: { name: 'Card Loop Alpha', system_prompt: 'Alpha prompt' },
                    card_p2: { name: 'Card Loop Beta', system_prompt: 'Beta prompt' },
                },
            },
            activePresetIds: { loop: 'card_p1' },
        };
        await def.store.set('executionMode', 'loop');
        const loopPresetSelect = host.querySelector('[data-field-key="activePresetIds.loop"] select');
        const loopValues = [...loopPresetSelect.options].map(o => o.value);
        expect(loopValues.some(v => v.includes('card_p1'))).toBe(true);
        expect(loopValues.some(v => v.includes('card_p2'))).toBe(true);
        expect(loopValues.some(v => v.includes('default'))).toBe(true);
        expect(def.store.get('activePresetIds.loop')).toContain('card_p1');

        // Switching to another card preset updates character card slot and calls writeExtensionField
        const cardBetaValue = loopValues.find(v => v.includes('card_p2'));
        await def.store.set('activePresetIds.loop', cardBetaValue);
        expect(orchCharOverridesMod.getCharacterActivePresetId(activeCtx, 'alice.png', 'loop')).toBe('card_p2');
        expect(activeCtx.writeExtensionField).toHaveBeenCalled();

        // Switching back to global preset clears character active slot and activates global preset
        const globalDefaultValue = loopValues.find(v => v.includes('global:') && v.includes('default'));
        expect(globalDefaultValue).toBeTruthy();
        await def.store.set('activePresetIds.loop', globalDefaultValue);
        expect(orchCharOverridesMod.getCharacterActivePresetId(activeCtx, 'alice.png', 'loop')).toBe('');
        expect(orchPresetLibMod.getActivePresetId(activeCtx.extensionSettings.orchestrator, 'loop')).toBe('default');

        // Prompt reset buttons next to capsuleCustomInstruction, singleAgentSystemPrompt, singleAgentUserPromptTemplate, requestSystemPrompt
        const clickResetAfter = async (fieldKey) => {
            const row = host.querySelector(`[data-field-key="${fieldKey}"]`);
            expect(row).not.toBeNull();
            const nextBtnRow = row.nextElementSibling;
            expect(nextBtnRow?.classList.contains('lss-type-button')).toBe(true);
            const btn = nextBtnRow.querySelector('button');
            expect(btn).not.toBeNull();
            btn.click();
            await flush();
        };

        await def.store.set('capsuleCustomInstruction', 'CUSTOM CAPSULE');
        await clickResetAfter('capsuleCustomInstruction');
        expect(def.store.get('capsuleCustomInstruction')).toBe(orchDefaultsMod.DEFAULT_CAPSULE_CUSTOM_INSTRUCTION);

        await def.store.set('requestSystemPrompt', 'CUSTOM REQ');
        await clickResetAfter('requestSystemPrompt');
        expect(def.store.get('requestSystemPrompt')).toBe(orchDefaultsMod.getDefaultRequestSystemPrompt());

        await def.store.set('executionMode', 'single');
        await def.store.set('singleAgentSystemPrompt', 'CUSTOM SINGLE SYS');
        await clickResetAfter('singleAgentSystemPrompt');
        expect(def.store.get('singleAgentSystemPrompt')).toBe(orchDefaultsMod.DEFAULT_SINGLE_AGENT_SYSTEM_PROMPT);

        await def.store.set('singleAgentUserPromptTemplate', 'CUSTOM SINGLE USER');
        await clickResetAfter('singleAgentUserPromptTemplate');
        expect(def.store.get('singleAgentUserPromptTemplate')).toBe(orchDefaultsMod.DEFAULT_SINGLE_AGENT_USER_PROMPT_TEMPLATE);

        const orchSubListener = jest.fn();
        const orchUnsub = def.store.subscribe(orchSubListener);
        eventSourceMock.emit(eventTypesMock.CHAT_CHANGED);
        expect(orchSubListener).toHaveBeenCalled();
        orchUnsub();

        view.destroy();

        // Unmigrated legacy character card override (`override.loop` without `presetLibraries.loop`):
        // very first read of store.get('activePresetIds.loop') must migrate and include `character:` prefix matching options
        activeCtx.characters[0].data.extensions.orchestrator = {
            override: {
                loop: {
                    name: 'Legacy Card Loop',
                    systemPrompt: 'Legacy loop system prompt',
                },
            },
        };
        await def.store.set('executionMode', 'loop');
        const firstReadVal = def.store.get('activePresetIds.loop');
        expect(firstReadVal.startsWith('character:')).toBe(true);
        const legacyHost = document.createElement('div');
        document.body.appendChild(legacyHost);
        const legacyView = renderWorkbenchSettings(def, legacyHost, { toast: () => {} });
        const legacySelect = legacyHost.querySelector('[data-field-key="activePresetIds.loop"] select');
        expect([...legacySelect.options].map(o => o.value)).toContain(firstReadVal);
        expect(legacySelect.value).toBe(firstReadVal);
        legacyView.destroy();
    });
});

describe('2. memory-graph/settings-def.js regressions', () => {
    test('extractMode enum uses readable localized labels and every prompt field has a Reset to default button', async () => {
        activeCtx.extensionSettings.memory_graph = {
            enabled: true,
            extractMode: 'oneshot',
            extractTemplate: 'Custom template',
            recallRouteSystemPrompt: 'Custom route',
        };

        const def = mgDefMod.MEMORY_SETTINGS_DEF;
        const host = document.createElement('div');
        document.body.appendChild(host);
        const view = renderWorkbenchSettings(def, host, { toast: () => {} });

        const extractModeSelect = host.querySelector('[data-field-key="extractMode"] select');
        expect(extractModeSelect).not.toBeNull();
        const optionLabels = [...extractModeSelect.options].map(o => o.textContent);
        expect(optionLabels).toEqual([
            'One-shot (full graph input)',
            'Crawl (LLM-explored local slice)',
        ]);
        expect(optionLabels).not.toContain('oneshot');
        expect(optionLabels).not.toContain('crawl');

        // Prompts group has reset buttons immediately following each text prompt field
        const promptsGroup = host.querySelector('[data-group-id="prompts"]');
        expect(promptsGroup).not.toBeNull();

        const promptDefs = Object.values(mgFieldsMod.CONFIG_FIELDS).filter(f => f.kind === 'text');
        expect(promptDefs.length).toBeGreaterThan(0);

        for (const pDef of promptDefs) {
            const row = promptsGroup.querySelector(`[data-field-key="${pDef.key}"]`);
            expect(row).not.toBeNull();
            const btnRow = row.nextElementSibling;
            expect(btnRow?.classList.contains('lss-type-button')).toBe(true);
            const resetBtn = btnRow.querySelector('button');
            expect(resetBtn).not.toBeNull();

            await def.store.set(pDef.key, 'MODIFIED PROMPT');
            expect(def.store.get(pDef.key)).toBe('MODIFIED PROMPT');
            resetBtn.click();
            await flush();
            expect(def.store.get(pDef.key)).toBe(pDef.defaultValue);
        }

        const orchSubListener = jest.fn();
        const orchUnsub = def.store.subscribe(orchSubListener);
        eventSourceMock.emit(eventTypesMock.CHAT_CHANGED);
        expect(orchSubListener).toHaveBeenCalled();
        orchUnsub();

        view.destroy();
    });
});

describe('3. search-tools/settings-ui.js regressions', () => {
    function makeSearchUi(settings, opts = {}) {
        const confirmFn = opts.confirm || jest.fn(async () => true);
        return searchUiMod.createSearchToolsSettingsUi({
            DEFAULT_SETTINGS: {
                enabled: true,
                preRequestEnabled: false,
                provider: 'ddg',
                defaultMaxResults: 8,
                defaultVisitMaxChars: 4000,
                agentApiPresetName: '',
                agentPresetName: '',
                includeWorldInfoWithPreset: true,
                toolCallRetryMax: 2,
                lorebookPosition: 6,
                lorebookDepth: 9999,
                lorebookRole: 0,
                lorebookEntryOrder: 9800,
                agentSystemPrompt: 'Default search prompt',
                ...opts.defaultOverrides,
            },
            MODULE_NAME: 'search_tools',
            UI_BLOCK_ID: 'search_tools_settings',
            clampInteger: (v, min, max, fb) => {
                const n = Number.parseInt(String(v ?? ''), 10);
                return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
            },
            ensureSharedLorebook: async () => null,
            escapeHtml: (s) => String(s ?? ''),
            getAvailableSearchProviders: () => searchProvidersMod.SEARCH_PROVIDERS,
            getProviderDefinition: searchProvidersMod.getSearchProviderDefinition,
            getContext: () => activeCtx,
            getSettings: () => settings,
            hasConfiguredSecret: () => false,
            i18n: (s) => String(s ?? ''),
            listManagedEntries: () => [],
            manuallyDeleteManagedEntries: async () => {},
            manuallyResetManagedEntries: async () => {},
            getManagedEntriesSnapshot: () => [],
            POPUP_TYPE: activeCtx.POPUP_TYPE,
            Popup: { show: { confirm: confirmFn } },
            normalizeFieldValue: searchProvidersMod.normalizeFieldValue,
            normalizeLorebookPosition: (v) => Number(v),
            normalizeLorebookRole: (v) => Number(v),
            normalizeProvider: (v) => searchProvidersMod.getSearchProviderDefinition(v).id,
            normalizeWhitespace: (s) => String(s ?? '').trim(),
            saveSettingsDebounced: activeCtx.saveSettingsDebounced,
            showRunPanel: () => {},
            syncSharedLorebookForCurrentChat: async () => {},
            syncSharedLorebookForLoadedChat: async () => {},
            world_info_position: activeCtx.constants.wiPosition,
        });
    }

    test('restores inline BehaviorSummary with auto-expanding jump tokens, preset derivation, reset toast, post-processing drawer jump, DOM listeners + cleanup, and keyboard apiKeyField', async () => {
        // Put external controls on page to test Open prompt post-processing + live DOM sync
        document.body.innerHTML = `
            <div id="ai-config-button" class="drawer">
                <div class="drawer-toggle"><div class="drawer-icon"></div></div>
                <div id="rm_api_block" class="drawer-content closedDrawer">
                    <input id="openai_function_calling" type="checkbox" checked />
                    <select id="custom_prompt_post_processing"><option value="">None</option><option value="single">Single</option></select>
                    <input id="openai_enable_web_search" type="checkbox" />
                </div>
            </div>
            <div id="extensions_settings2"></div>
        `;
        const aiDrawerToggle = document.querySelector('#ai-config-button > .drawer-toggle > .drawer-icon');
        const rmApiBlock = document.getElementById('rm_api_block');
        aiDrawerToggle.addEventListener('click', () => {
            rmApiBlock.classList.remove('closedDrawer');
            rmApiBlock.classList.add('openDrawer');
        });

        const settings = {
            enabled: true,
            preRequestEnabled: true,
            provider: 'searxng',
            providers: { searxng: { baseUrl: '' } },
            defaultMaxResults: 8,
            defaultVisitMaxChars: 4000,
            agentApiPresetName: '',
            agentPresetName: '',
            includeWorldInfoWithPreset: true,
            toolCallRetryMax: 2,
            lorebookPosition: 6,
            lorebookDepth: 9999,
            lorebookRole: 0,
            lorebookEntryOrder: 9800,
            agentSystemPrompt: '',
        };
        activeCtx.extensionSettings.search_tools = settings;

        // First test Workbench path: capture definition via registerSettings and mount with renderWorkbenchSettings
        const ui = makeSearchUi(settings);
        ui.ensureUi();
        const def = registeredDefs.get('search-tools');
        expect(def).toBeTruthy();

        const wbHost = document.createElement('div');
        document.body.appendChild(wbHost);
        const wbView = renderWorkbenchSettings(def, wbHost, { toast: () => {} });

        // BehaviorSummary main + lorebook cards mounted
        const mainSummary = wbHost.querySelector('[data-bsum-id="search-tools-main"]');
        const lorebookSummary = wbHost.querySelector('[data-bsum-id="search-tools-lorebook"]');
        expect(mainSummary).not.toBeNull();
        expect(lorebookSummary).not.toBeNull();
        expect(mainSummary.classList.contains('is-danger')).toBe(true);

        // Clicking a token for a field inside a collapsed group (providers.searxng.baseUrl or agentSystemPrompt) expands it and focuses
        const engineGroup = wbHost.querySelector('[data-group-id="engine"]');
        expect(engineGroup.open).toBe(false);
        const searxTok = [...mainSummary.querySelectorAll('button.luker-bsum-tok')].find(b => b.dataset.bsumFields === 'searxngBaseUrl');
        expect(searxTok).toBeTruthy();
        searxTok.click();
        expect(engineGroup.open).toBe(true);
        const baseUrlInput = wbHost.querySelector('[data-field-key="providers.searxng.baseUrl"] input');
        expect(document.activeElement).toBe(baseUrlInput);

        // Derive from an existing preset button exists under agentPresetName
        const deriveBtn = [...wbHost.querySelectorAll('[data-group-id="agent"] button')].find(b => b.textContent.includes('Derive from an existing preset'));
        expect(deriveBtn).toBeTruthy();
        deriveBtn.click();
        await flush();
        expect(workbenchOpenCalls).toContainEqual({
            page: 'ai',
            ws: 'preset',
            launch: { presetMode: 'jailbreak-only', referencePreset: BUILTIN_PRESET_REFS.pluginOnly },
        });

        // Reset agent prompt shows success toast
        const resetBtn = [...wbHost.querySelectorAll('[data-group-id="agent"] button')].find(b => b.textContent.includes('Reset agent prompt'));
        expect(resetBtn).toBeTruthy();
        resetBtn.click();
        await flush();
        expect(settings.agentSystemPrompt).toBe('Default search prompt');
        expect(globalThis.toastr.success).toHaveBeenCalledWith('Reset agent prompt');

        // Live DOM change on #custom_prompt_post_processing triggers refresh & updates summary / fix button visibility
        const postProcEl = document.getElementById('custom_prompt_post_processing');
        activeCtx.chatCompletionSettings.custom_prompt_post_processing = 'single';
        postProcEl.value = 'single';
        postProcEl.dispatchEvent(new Event('change', { bubbles: true }));
        await flush();
        expect(mainSummary.textContent).toContain('Single user message');

        const openPostBtn = [...wbHost.querySelectorAll('[data-group-id="basic"] button')].find(b => b.textContent.includes('Open prompt post-processing setting'));
        expect(openPostBtn).toBeTruthy();
        const focusSpy = jest.spyOn(postProcEl, 'focus');
        openPostBtn.click();
        await flush();
        expect(workbenchCollapsedCount).toBeGreaterThan(0);
        expect(rmApiBlock.classList.contains('closedDrawer')).toBe(false);
        expect(focusSpy).toHaveBeenCalled();

        // Destroy cleans up DOM listeners (switching DOM afterward should not throw or refresh destroyed view)
        wbView.destroy();
        ui.destroy();
        const prevCalls = globalThis.toastr.success.mock.calls.length;
        postProcEl.dispatchEvent(new Event('change', { bubbles: true }));
        expect(globalThis.toastr.success.mock.calls.length).toBe(prevCalls);

        // Native rendering: apiKeyField button triggers click on Enter / Space without recursion
        activeCtx.getExtensionApi = () => null;
        settings.provider = 'brave';
        const nativeUi = makeSearchUi(settings);
        nativeUi.ensureUi();
        const apiKeyBtn = document.querySelector('#search_tools_settings .manage-api-keys');
        expect(apiKeyBtn).not.toBeNull();
        let clickCount = 0;
        apiKeyBtn.addEventListener('click', () => { clickCount += 1; });
        apiKeyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        apiKeyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        expect(clickCount).toBe(2);
        apiKeyBtn.click();
        expect(clickCount).toBe(3);
        nativeUi.destroy();
    });
});

describe('4. CEA & CPA BehaviorSummary card regressions', () => {
    test('character-editor-assistant mounts inline BehaviorSummary at top and locates fields on token click', async () => {
        activeCtx.extensionSettings.character_editor_assistant = {
            requestApiPresetName: '',
            requestLlmPresetName: '',
            toolCallRetryMax: 2,
            editorIterationSystemPrompt: 'Ed',
            cardAppStudioSystemPrompt: 'Studio',
        };
        document.body.innerHTML = '<div id="extensions_settings2"></div>';
        // Force native mount by making workbench unavailable
        const origGetApi = activeCtx.getExtensionApi;
        activeCtx.getExtensionApi = () => null;

        const ui = ceaUiMod.createCharacterEditorUi({
            UI_BLOCK_ID: 'character_editor_assistant_settings',
            defaultSettings: ceaSettingsMod.defaultSettings,
            getContext: () => activeCtx,
            getSettings: ceaSettingsMod.getSettings,
            i18n: (s) => String(s ?? ''),
            openCharacterEditorPopup: async () => {},
            saveSettingsDebounced: activeCtx.saveSettingsDebounced,
        });
        ui.ensureUi();

        const ceaRoot = document.getElementById('character_editor_assistant_settings');
        const summaryEl = ceaRoot.querySelector('[data-bsum-id="cea-settings-summary"]');
        expect(summaryEl).not.toBeNull();
        expect(summaryEl.textContent).toContain('Default (Built-in plugin-only)');

        const retryTok = [...summaryEl.querySelectorAll('button.luker-bsum-tok')].find(b => b.dataset.bsumFields === 'toolCallRetryMax');
        expect(retryTok).toBeTruthy();
        retryTok.click();
        const retryInput = ceaRoot.querySelector('[data-field-key="toolCallRetryMax"] input');
        expect(document.activeElement).toBe(retryInput);

        // Also verify Workbench rendering on a fresh instance
        activeCtx.getExtensionApi = origGetApi;
        const wbUi = ceaUiMod.createCharacterEditorUi({
            UI_BLOCK_ID: 'character_editor_assistant_settings_wb',
            defaultSettings: ceaSettingsMod.defaultSettings,
            getContext: () => activeCtx,
            getSettings: ceaSettingsMod.getSettings,
            i18n: (s) => String(s ?? ''),
            openCharacterEditorPopup: async () => {},
            saveSettingsDebounced: activeCtx.saveSettingsDebounced,
        });
        wbUi.ensureUi();
        const wbDef = registeredDefs.get('character-editor-assistant');
        expect(wbDef).toBeTruthy();
        const wbHost = document.createElement('div');
        document.body.appendChild(wbHost);
        const wbView = renderWorkbenchSettings(wbDef, wbHost, { toast: () => {} });
        expect(wbHost.querySelector('[data-bsum-id="cea-settings-summary"]')).not.toBeNull();
        wbView.destroy();
    });

    test('completion-preset-assistant mounts visible inline BehaviorSummary at top and expands collapsed prompts on token click', async () => {
        document.body.innerHTML = '<div id="extensions_settings2"></div>';
        for (const cb of cpaReadyCallbacks) await cb();

        const cpaDef = registeredDefs.get('completion-preset-assistant');
        expect(cpaDef).toBeTruthy();

        const wbHost = document.createElement('div');
        document.body.appendChild(wbHost);
        const wbView = renderWorkbenchSettings(cpaDef, wbHost, { toast: () => {} });

        const summaryEl = wbHost.querySelector('[data-bsum-id="cpa-settings-summary"]');
        expect(summaryEl).not.toBeNull();
        // Summary card is visible at top (not trapped inside collapsed prompts group)
        expect(summaryEl.closest('details[data-group-id="prompts"]')).toBeNull();
        expect(summaryEl.textContent).toContain('All 3 iteration prompts');

        const promptsDetails = wbHost.querySelector('details[data-group-id="prompts"]');
        expect(promptsDetails.open).toBe(false);
        const promptTok = summaryEl.querySelector('button.luker-bsum-tok');
        expect(promptTok).toBeTruthy();
        promptTok.click();
        expect(promptsDetails.open).toBe(true);
        const firstTextarea = promptsDetails.querySelector('[data-field-key="iterBaseSystemPrompt"] textarea');
        expect(document.activeElement).toBe(firstTextarea);

        wbView.destroy();

        const nativeHost = document.createElement('div');
        document.body.appendChild(nativeHost);
        const nativeView = renderNativeSettings(cpaDef, nativeHost, { open: true });
        const nativeSummary = nativeHost.querySelector('[data-bsum-id="cpa-settings-summary"]');
        expect(nativeSummary).not.toBeNull();
        expect(nativeSummary.closest('[data-group-id="prompts"]')).toBeNull();
        nativeView.destroy();
    });
});

describe('5. tts/settings-ui.js regressions', () => {
    test('error status tones, live regex validation, live slider commit + 2-decimal format, Voice map group + guide, and keyboard provider buttons', async () => {
        const ttsSettings = {
            enabled: true,
            currentProvider: 'OpenAI',
            auto_generation: true,
            narrate_user: false,
            periodic_auto_generation: false,
            narrate_by_paragraphs: false,
            narrate_quoted_only: false,
            narrate_dialogues_only: false,
            narrate_translated_only: false,
            skip_codeblocks: true,
            skip_tags: false,
            pass_asterisks: false,
            multi_voice_enabled: false,
            apply_regex: true,
            regex_pattern: '',
            playback_rate: 1,
            npcAttributionEnabled: false,
            npcAttributionApiPresetName: '',
            npcAttributionPresetName: '',
            npcAttributionRetryMax: 2,
        };
        const saveSpy = jest.fn();
        const reloadSpy = jest.fn();
        const showVoicesSpy = jest.fn();
        const manageVoicesSpy = jest.fn();

        const ui = ttsUiMod.createTtsSettingsUi({
            getSettings: () => ttsSettings,
            getContext: () => activeCtx,
            saveSettings: saveSpy,
            providerNames: () => ['OpenAI', 'System'],
            onProviderChange: () => {},
            onEnabledChange: () => {},
            onMultiVoiceChange: () => {},
            onReload: reloadSpy,
            onShowVoices: showVoicesSpy,
            onManageVoices: manageVoicesSpy,
        });

        // Native mount (without workbench)
        const origGetApi = activeCtx.getExtensionApi;
        activeCtx.getExtensionApi = () => null;
        document.body.innerHTML = '<div id="tts_container"></div>';
        const mounted = ui.mount('#tts_container');
        const root = document.getElementById('tts_settings');
        expect(root).not.toBeNull();

        // 1. Provider error status sets .is-error on header status and provider description
        ui.setStatus('HTTP 502 Bad Gateway from upstream TTS backend', false);
        const headerStatus = root.querySelector('.lns-status');
        const providerDesc = root.querySelector('[data-field-key="currentProvider"] .lns-desc');
        expect(headerStatus.classList.contains('is-error')).toBe(true);
        expect(providerDesc.classList.contains('is-error')).toBe(true);
        expect(providerDesc.textContent).toContain('502 Bad Gateway');

        ui.setStatus('TTS Provider Loaded', true);
        expect(headerStatus.classList.contains('is-error')).toBe(false);
        expect(providerDesc.classList.contains('is-error')).toBe(false);

        // 2. Regex live input validation
        const regexInput = root.querySelector('[data-field-key="regex_pattern"] input[type="text"]');
        const regexDesc = root.querySelector('[data-field-key="regex_pattern"] .lns-desc');
        regexInput.focus();
        regexInput.value = '[unclosed';
        regexInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(regexDesc.textContent).toBe('Invalid regex pattern.');
        expect(regexDesc.classList.contains('is-error')).toBe(true);

        regexInput.value = '/[a-z]+/g';
        regexInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(regexDesc.textContent).toBe('');
        expect(regexDesc.classList.contains('is-error')).toBe(false);

        // 3. Playback rate slider: initial 1.00 and live commit on input
        const rateNum = root.querySelector('[data-field-key="playback_rate"] input[type="number"]');
        const rateRange = root.querySelector('[data-field-key="playback_rate"] input[type="range"]');
        expect(rateNum.value).toBe('1.00');
        rateRange.value = '1.25';
        rateRange.dispatchEvent(new Event('input', { bubbles: true }));
        await flush();
        expect(ttsSettings.playback_rate).toBe(1.25);
        expect(saveSpy).toHaveBeenCalled();
        expect(rateNum.value).toBe('1.25');

        // 4. Dedicated Voice map group with hint text & Manage voices button
        const voiceMapGroup = root.querySelector('[data-group-id="voicemap"]');
        expect(voiceMapGroup).not.toBeNull();
        expect(voiceMapGroup.textContent).toContain('Assign a voice to each name. Names the AI discovers while attributing quoted dialogue are added here automatically.');
        const voiceMapBtn = voiceMapGroup.querySelector('.lns-button');
        expect(voiceMapBtn?.textContent).toContain('Manage voices');
        voiceMapBtn.click();
        expect(manageVoicesSpy).toHaveBeenCalledTimes(1);

        // 5. Native providerField buttons support Enter and Space keyboard activation
        const providerBtns = [...root.querySelectorAll('.tts_provider_panel .tts_buttons .menu_button')];
        expect(providerBtns.length).toBeGreaterThanOrEqual(2);
        providerBtns[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        providerBtns[1].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        expect(reloadSpy).toHaveBeenCalledTimes(1);
        expect(showVoicesSpy).toHaveBeenCalledTimes(1);

        mounted.destroy();
        activeCtx.getExtensionApi = origGetApi;
    });
});

describe('6. stable-diffusion/illustration/settings-ui.js regressions', () => {
    test('open-studio includes chrome: focused, subscribes to PRESET_GROUPS_CHANGED, and native presetActions buttons support keyboard', async () => {
        const settings = sdDefaultsMod.normalizeIllustrationSettings({
            enabled: true,
            autoGenerate: true,
            presets: [{ id: 'p1', name: 'Default', illustrationPrompt: 'illu', studioPrompt: 'studio', explorationPrompt: 'exp', llm: {} }],
            currentPresetId: 'p1',
        });
        activeCtx.extensionSettings.sd = { illustration: settings };

        // Workbench registration
        await sdUiMod.initSettingsUi({
            settings,
            saveSettings: activeCtx.saveSettingsDebounced,
            context: activeCtx,
        });
        const def = registeredDefs.get('stable-diffusion');
        expect(def).toBeTruthy();

        const studioLink = def.links.find(l => l.id === 'open-studio');
        expect(studioLink?.open).toEqual({ subview: 'studio', chrome: 'focused' });

        // PRESET_GROUPS_CHANGED triggers store listener
        const listener = jest.fn();
        const unsub = def.store.subscribe(listener);
        eventSourceMock.emit(eventTypesMock.PRESET_GROUPS_CHANGED);
        expect(listener).toHaveBeenCalled();
        unsub();

        // Native presetActions buttons respond to Enter and Space
        const origGetApi = activeCtx.getExtensionApi;
        activeCtx.getExtensionApi = () => null;
        document.body.innerHTML = '<div id="sd_container"></div>';
        const nativeSettings = sdDefaultsMod.normalizeIllustrationSettings({
            enabled: true,
            autoGenerate: true,
            presets: [{ id: 'p1', name: 'Default', illustrationPrompt: 'illu', studioPrompt: 'studio', explorationPrompt: 'exp', llm: {} }],
            currentPresetId: 'p1',
        });
        const mounted = await sdUiMod.initSettingsUi({
            settings: nativeSettings,
            saveSettings: activeCtx.saveSettingsDebounced,
            context: activeCtx,
        });
        const actionBtns = [...document.querySelectorAll('#sd_container .sd_illustration_button_row .menu_button')];
        expect(actionBtns.length).toBe(3); // New, Rename, Delete
        expect(actionBtns[0].getAttribute('role')).toBe('button');
        expect(actionBtns[0].tabIndex).toBe(0);
        const beforeCount = nativeSettings.presets.length;
        actionBtns[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await flush();
        expect(nativeSettings.presets.length).toBe(beforeCount + 1);
        actionBtns[0].dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        await flush();
        expect(nativeSettings.presets.length).toBe(beforeCount + 2);
        mounted.destroy();
        activeCtx.getExtensionApi = origGetApi;
    });
});
