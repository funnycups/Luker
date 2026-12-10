// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test fixture: registers the settings declarations the four built-in plugins hand the Workbench
// (`registerSettings`). The Workbench no longer knows any plugin's setting keys or tier logic; it
// only sees these declarations, so tests of Simple-edition tiers, AI slots, backups or preset packs
// register them first.
//
// Every declaration is the plugin's own, not a copy:
//   - memory-graph: `MEMORY_SETTINGS_DEF` (memory-graph/settings-def.js);
//   - orchestrator: `ORCHESTRATOR_SETTINGS_DEF` (orchestrator/settings-def.js);
//   - stable-diffusion: captured from `initSettingsUi` (stable-diffusion/illustration/settings-ui.js);
//   - search-tools: captured from `createSearchToolsSettingsUi` (search-tools/settings-ui.js).
// Only UI-only imports that drag in the whole app (the orchestrator / image workspaces, the core
// popup module) are replaced with stubs; none of them takes part in settings, tiers or hooks.

import { fileURLToPath } from 'node:url';
import { jest } from '@jest/globals';

let loaded = null;
let bootstrapping = false;

const WI_POSITION = Object.freeze({ before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 });
const PROMPT_ROLES = Object.freeze({ SYSTEM: 0, USER: 1, ASSISTANT: 2 });

const liveCtx = () => (bootstrapping ? null : (globalThis.Luker?.getContext?.() ?? null));
const saveLive = () => liveCtx()?.saveSettingsDebounced?.();

// Plugins capture `getContext().extensionSettings` when they load; hand them a live view of whatever
// context the running test serves so the captured object always reflects the current test.
const liveExtensionSettings = new Proxy({}, {
    get: (_t, key) => liveCtx()?.extensionSettings?.[key],
    set: (_t, key, value) => { const root = liveCtx()?.extensionSettings; if (root) root[key] = value; return true; },
    deleteProperty: (_t, key) => { const root = liveCtx()?.extensionSettings; if (root) delete root[key]; return true; },
    has: (_t, key) => key in (liveCtx()?.extensionSettings || {}),
    ownKeys: () => Reflect.ownKeys(liveCtx()?.extensionSettings || {}),
    getOwnPropertyDescriptor: (_t, key) => {
        const root = liveCtx()?.extensionSettings || {};
        return key in root ? { enumerable: true, configurable: true, writable: true, value: root[key] } : undefined;
    },
});

// Extension APIs the plugins publish with `registerExtensionApi` while loading (e.g. memory-graph's).
const pluginApis = new Map();

// Some plugins keep context functions from import time on: forward them to the running test's context.
const forwardFn = (name) => (...args) => liveCtx()?.[name]?.(...args);

const bootstrapCtx = () => ({
    extensionSettings: liveExtensionSettings,
    eventTypes: {},
    eventSource: { on() {}, removeListener() {}, emit() {} },
    translate: (s) => String(s ?? ''),
    getCurrentLocale: () => 'en',
    addLocaleData() {},
    saveSettings: forwardFn('saveSettings'),
    saveSettingsDebounced: forwardFn('saveSettingsDebounced'),
    getExtensionApi: (name) => pluginApis.get(name) ?? null,
    registerExtensionApi: (name, api) => { pluginApis.set(name, api); },
    constants: { promptRoles: PROMPT_ROLES, wiPosition: WI_POSITION },
    worldInfoEntry: {
        template: {},
        setGlobalSelection: (...args) => liveCtx()?.worldInfoEntry?.setGlobalSelection?.(...args),
    },
    lib: { yaml: {} },
    skills: {},
});

/**
 * Serves the plugins' own extension APIs (memory-graph's `isEnabled`, `setManagedByOrchestration`, ...)
 * through `ctx.getExtensionApi`, as Luker does once the plugins are loaded. Names the test already
 * serves keep the test's object.
 */
export function servePluginApis(ctx) {
    const inner = ctx.getExtensionApi;
    ctx.getExtensionApi = (name, ...rest) => {
        const own = typeof inner === 'function' ? inner(name, ...rest) : null;
        return own ?? pluginApis.get(name) ?? null;
    };
    return ctx;
}

const EXT = fileURLToPath(new URL('../../public/scripts/extensions/', import.meta.url));
const POPUP_MOD = fileURLToPath(new URL('../../public/scripts/popup.js', import.meta.url));

async function loadModules() {
    if (loaded) return loaded;
    // UI-only modules that pull in the whole app; the declarations only keep a reference to them
    jest.unstable_mockModule(`${EXT}orchestrator/lens/index.js`, () => ({
        createOrchWorkspace: () => ({ id: 'orch', title: 'Orchestration', mount: () => ({ destroy() {} }) }),
    }));
    jest.unstable_mockModule(`${EXT}stable-diffusion/lens/index.js`, () => ({ getSdWorkspace: () => null }));
    jest.unstable_mockModule(POPUP_MOD, () => ({
        Popup: class {},
        callGenericPopup: async () => null,
        POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 100 },
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 },
    }));

    const prev = { Luker: globalThis.Luker, jQuery: globalThis.jQuery, $: globalThis.$ };
    const base = bootstrapCtx();
    // plugins keep this object from import time on: forward to whatever context the running test serves
    const forwarding = new Proxy(base, {
        get: (t, key) => { const live = bootstrapping ? null : globalThis.Luker?.getContext?.(); return live && live !== forwarding && key in live ? live[key] : t[key]; },
    });
    globalThis.Luker = { getContext: () => forwarding };
    bootstrapping = true;
    if (!globalThis.jQuery) {
        globalThis.jQuery = globalThis.$ = (fn) => (typeof fn === 'function' ? undefined : { length: 0, on() { return this; }, off() { return this; }, find() { return this; } });
    }
    if (typeof globalThis.localStorage?.getItem !== 'function') {
        const mem = new Map();
        Object.defineProperty(globalThis, 'localStorage', {
            configurable: true,
            writable: true,
            value: {
                getItem: (k) => (mem.has(String(k)) ? mem.get(String(k)) : null),
                setItem: (k, v) => { mem.set(String(k), String(v)); },
                removeItem: (k) => { mem.delete(String(k)); },
                clear: () => { mem.clear(); },
            },
        });
    }
    try {
        const names = ['memory-graph/api.js', 'memory-graph/settings-def.js', 'orchestrator/settings-def.js', 'stable-diffusion/illustration/settings-ui.js', 'search-tools/settings-ui.js', 'search-tools/providers.js'];
        const mods = [];
        for (const name of names) {
            try {
                mods.push(await import(`${EXT}${name}`));
            } catch (err) {
                throw new Error(`_plugin-defs: could not load ${name}: ${err?.message || err}`);
            }
        }
        const [, memoryDef, orchDef, sdUi, searchUi, searchProviders] = mods;
        // the settings UI factories register their declaration only where a DOM exists
        const JSDOM = typeof globalThis.document === 'undefined' ? (await import('jsdom')).JSDOM : null;
        loaded = { memoryDef, orchDef, sdUi, searchUi, searchProviders, JSDOM };
    } finally {
        bootstrapping = false;
        if (prev.Luker === undefined) delete globalThis.Luker; else globalThis.Luker = prev.Luker;
        if (prev.jQuery === undefined) { delete globalThis.jQuery; delete globalThis.$; }
    }
    return loaded;
}

/**
 * Runs a plugin's settings UI factory with a recording Workbench API and returns the declaration
 * it registers.
 */
async function captureDeclaration(m, id, factory) {
    let captured = null;
    const prevLuker = globalThis.Luker;
    const recorder = {
        apiVersion: 1,
        registerSettings: (def) => { captured = def; return { id: def.id, unregister() {}, refresh() {}, open: async () => null }; },
    };
    globalThis.Luker = {
        getContext: () => ({
            ...(prevLuker?.getContext?.() || {}),
            getExtensionApi: (name) => (name === 'workbench' ? recorder : null),
        }),
    };
    const borrowDocument = typeof globalThis.document === 'undefined';
    if (borrowDocument) globalThis.document = new m.JSDOM('<!doctype html><html><body></body></html>').window.document;
    try {
        await factory();
    } finally {
        globalThis.Luker = prevLuker;
        if (borrowDocument) delete globalThis.document;
    }
    if (!captured) throw new Error(`${id} declaration was not captured`);
    return captured;
}

/** The real image-generation declaration, captured from `initSettingsUi`. */
async function sdDef(m) {
    const settings = () => liveCtx()?.extensionSettings?.sd?.illustration || {};
    // live views: the test's context (and its sd.illustration object) can change after registration
    const liveContext = new Proxy({}, { get: (_t, key) => liveCtx()?.[key], has: (_t, key) => key in (liveCtx() || {}) });
    const liveSettings = new Proxy({}, {
        get: (_t, key) => settings()[key],
        set: (_t, key, value) => { settings()[key] = value; return true; },
        has: (_t, key) => key in settings(),
        ownKeys: () => Reflect.ownKeys(settings()),
        getOwnPropertyDescriptor: (_t, key) => (key in settings() ? { enumerable: true, configurable: true, writable: true, value: settings()[key] } : undefined),
    });
    // the UI stays alive, as in the app: its store is what the image tiers write through
    return captureDeclaration(m, 'stable-diffusion', async () => {
        await m.sdUi.initSettingsUi({ settings: liveSettings, saveSettings: saveLive, context: liveContext, onEnabledChange: () => {} });
    });
}

/** The real search-tools declaration, captured from its settings UI factory. */
async function searchDef(m) {
    const { createSearchToolsSettingsUi } = m.searchUi;
    const { SEARCH_PROVIDERS, getSearchProviderDefinition, normalizeFieldValue, normalizeProviderConfig } = m.searchProviders;
    const settings = () => liveCtx()?.extensionSettings?.search_tools;
    return captureDeclaration(m, 'search-tools', () => {
        const ui = createSearchToolsSettingsUi({
            DEFAULT_SETTINGS: { agentSystemPrompt: 'Default search instructions', agentPresetName: '' },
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
            extension_prompt_roles: PROMPT_ROLES,
            getAvailableSearchProviders: () => SEARCH_PROVIDERS,
            getConnectionProfileOptions: () => '',
            getContext: () => liveCtx() || {},
            getOpenAIPresetOptions: () => '',
            getProviderDefinition: getSearchProviderDefinition,
            getProviderSettings: (st, id) => normalizeProviderConfig(id || st.provider, st.providers?.[id || st.provider]),
            getSettings: () => settings() || {},
            hasConfiguredSecret: (key) => Boolean(liveCtx()?.secrets?.state?.[key]),
            i18n: (x) => String(x ?? ''),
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
            saveSettingsDebounced: () => saveLive(),
            showRunPanel: () => {},
            syncSharedLorebookForCurrentChat: async () => {},
            syncSharedLorebookForLoadedChat: async () => {},
            world_info_position: WI_POSITION,
        });
        ui.ensureUi();
        ui.destroy?.();
    });
}

/**
 * Registers the four built-in plugin declarations with a Workbench registry.
 * @param {{ registerSettings: (def: object) => any }} registry
 * @param {{ only?: string[] | null }} [options]
 * @returns {Promise<Record<string, any>>} Handles by declaration id.
 */
export async function registerStandardPlugins(registry, { only = null } = {}) {
    const m = await loadModules();
    m.captured ||= { search: await searchDef(m), sd: await sdDef(m) };
    const defs = [m.memoryDef.MEMORY_SETTINGS_DEF, m.captured.search, m.captured.sd, m.orchDef.ORCHESTRATOR_SETTINGS_DEF];
    const handles = {};
    for (const def of defs) {
        if (only && !only.includes(def.id)) continue;
        handles[def.id] = registry.registerSettings(def);
    }
    return handles;
}

/** Removes what `registerStandardPlugins` registered. */
export function unregisterStandardPlugins(handles) {
    for (const handle of Object.values(handles || {})) handle?.unregister?.();
}
