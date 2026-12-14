/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { validateSettingsDef } from '../../public/scripts/lens-shared/settings-schema/core.js';
import { validateWorkbenchHooks } from '../../public/scripts/extensions/workbench/model/settings-registry.js';
import { createSearchToolsSettingsUi } from '../../public/scripts/extensions/search-tools/settings-ui.js';
import {
    SEARCH_PROVIDERS,
    getSearchProviderDefinition,
    normalizeFieldValue,
    normalizeProviderConfig,
} from '../../public/scripts/extensions/search-tools/providers.js';

const POSITIONS = Object.freeze({
    before: 0,
    after: 1,
    ANTop: 2,
    ANBottom: 3,
    atDepth: 4,
    EMTop: 5,
    EMBottom: 6,
});

const ROLES = Object.freeze({
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
});

function mountSearchHarness(initial = {}) {
    document.body.innerHTML = '<div id="extensions_settings2"></div>';
    let registeredDef = null;
    const openPresetPackModal = jest.fn();
    const settings = {
        enabled: false,
        preRequestEnabled: false,
        provider: 'ddg',
        providers: {
            ddg: { safeSearch: 'moderate' },
            searxng: { baseUrl: 'http://local-searx:8080', safeSearch: 'moderate' },
            brave: { safeSearch: 'moderate' },
            tavily: { searchDepth: 'basic', topic: 'general', includeAnswer: 'off', safeSearch: 'moderate' },
        },
        defaultMaxResults: 8,
        defaultVisitMaxChars: 4000,
        safeSearch: 'moderate',
        agentApiPresetName: 'Local Search API',
        agentPresetName: 'Search Organizer Prompt',
        includeWorldInfoWithPreset: true,
        agentSystemPrompt: 'Organize web results cleanly.',
        toolCallRetryMax: 2,
        lorebookPosition: POSITIONS.atDepth,
        lorebookDepth: 9999,
        lorebookRole: ROLES.SYSTEM,
        lorebookEntryOrder: 9800,
        ...initial,
    };
    const saveSettings = jest.fn(async () => ({ ok: true, status: 'saved' }));
    const syncSharedLorebookForCurrentChat = jest.fn(async () => {});
    const ctx = {
        extensionSettings: { search_tools: settings },
        chatCompletionSettings: { function_calling: false },
        constants: { wiPosition: POSITIONS, promptRoles: ROLES },
        secrets: { state: {} },
        saveSettings,
        saveSettingsDebounced: jest.fn(),
        eventSource: { on() {}, removeListener() {}, emit() {} },
        eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        translate: (s) => String(s ?? ''),
        getCurrentLocale: () => 'en',
        getExtensionApi: (name) => {
            if (name !== 'workbench') return null;
            return {
                apiVersion: 1,
                registerSettings(def) {
                    registeredDef = def;
                    return { id: def.id, unregister() {}, refresh() {} };
                },
                openPresetPackModal,
                notify() {},
            };
        },
    };
    globalThis.Luker = { getContext: () => ctx };

    const ui = createSearchToolsSettingsUi({
        DEFAULT_SETTINGS: { ...settings },
        MODULE_NAME: 'search_tools',
        UI_BLOCK_ID: 'search_tools_settings',
        clampInteger: (v, min, max, fb) => {
            const n = Number.parseInt(String(v ?? ''), 10);
            return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
        },
        ensureSharedLorebook: async () => null,
        escapeHtml: (x) => String(x ?? ''),
        getAvailableSearchProviders: () => SEARCH_PROVIDERS,
        getContext: () => ctx,
        getSettings: () => settings,
        normalizeProvider: (raw) => {
            const id = String(raw || '').trim().toLowerCase();
            return SEARCH_PROVIDERS.some(p => p.id === id) ? id : 'ddg';
        },
        getProviderDefinition: getSearchProviderDefinition,
        normalizeProviderConfig,
        normalizeFieldValue,
        normalizeLorebookPosition: (v) => Number(v),
        normalizeLorebookRole: (v) => Number(v),
        normalizeWhitespace: (x) => String(x ?? '').trim(),
        hasConfiguredSecret: () => false,
        i18n: (x) => String(x ?? ''),
        listManagedEntries: () => [],
        manuallyDeleteManagedEntries: async () => {},
        manuallyResetManagedEntries: async () => {},
        getManagedEntriesSnapshot: () => [],
        POPUP_TYPE: { DISPLAY: 1 },
        Popup: { show: { confirm: async () => true } },
        saveSettingsDebounced: ctx.saveSettingsDebounced,
        syncSharedLorebookForCurrentChat,
        syncSharedLorebookForLoadedChat: jest.fn(async () => {}),
        showRunPanel: jest.fn(),
        world_info_position: POSITIONS,
    });
    ui.ensureUi();

    return {
        def: registeredDef,
        settings,
        ctx,
        openPresetPackModal,
        syncSharedLorebookForCurrentChat,
        cleanup() {
            ui.destroy();
            delete globalThis.Luker;
            document.body.innerHTML = '';
        },
    };
}

afterEach(() => {
    delete globalThis.Luker;
    document.body.innerHTML = '';
});

describe('Search Tools hooks.backup and hooks.presetPack', () => {
    test('1. passes validateSettingsDef and validateWorkbenchHooks with backup, presetPack, and Preset pack link', () => {
        const h = mountSearchHarness();
        try {
            expect(validateSettingsDef(h.def).errors).toEqual([]);
            expect(validateWorkbenchHooks(h.def.hooks)).toEqual([]);
            expect(h.def.hooks.backup.sections).toEqual(['search_tools']);
            expect(h.def.hooks.presetPack.kind).toBe('search');

            const link = h.def.links.find(l => l.id === 'search-preset-pack');
            expect(link).toBeDefined();
            link.run({ renderer: 'workbench' });
            expect(h.openPresetPackModal).toHaveBeenCalledWith({ kind: 'search' });
        } finally {
            h.cleanup();
        }
    });

    test('2. presetPack validates real SEARCH_PROVIDERS and strips agentApiPresetName/baseUrl/secrets without arbitrary caps', () => {
        const h = mountSearchHarness({ enabled: true, provider: 'searxng', defaultMaxResults: 40, defaultVisitMaxChars: 120000 });
        try {
            const hook = h.def.hooks.presetPack;
            const stripped = [];
            const extracted = hook.extract(h.def.store, { stripped });
            expect(extracted.enabled).toBe(true);
            expect(extracted.provider).toBe('searxng');
            expect(extracted.defaultMaxResults).toBe(40);
            expect(extracted.defaultVisitMaxChars).toBe(120000);
            expect(extracted.presetBindings).toEqual({ agent: 'Search Organizer Prompt' });
            expect(JSON.stringify(extracted)).not.toContain('Local Search API');
            expect(JSON.stringify(extracted)).not.toContain('http://local-searx:8080');

            const errors = [];
            const validated = hook.validate(extracted, { path: 'payload', errors, warnings: [], stripped: [] });
            expect(errors).toEqual([]);
            expect(validated.defaultMaxResults).toBe(40);
            expect(validated.defaultVisitMaxChars).toBe(120000);

            // Unknown provider fails explicitly
            const badErrors = [];
            expect(hook.validate({ provider: 'wikipedia' }, { path: 'payload', errors: badErrors, warnings: [], stripped: [] })).toBeNull();
            expect(badErrors.some(e => e.code === 'invalid_provider')).toBe(true);
        } finally {
            h.cleanup();
        }
    });

    test('3. presetPack.apply and backup.import run batched lorebook sync, remap agentPresetName, and preserve local bindings/baseUrl', async () => {
        const h = mountSearchHarness();
        try {
            const packHook = h.def.hooks.presetPack;
            const backupHook = h.def.hooks.backup;
            const payload = packHook.validate({
                enabled: true,
                preRequestEnabled: true,
                provider: 'tavily',
                defaultMaxResults: 12,
                defaultVisitMaxChars: 8000,
                safeSearch: 'strict',
                agentSystemPrompt: 'Research deeply.',
                presetBindings: { agent: 'Web Agent Style' },
            }, { path: 'payload', errors: [], warnings: [], stripped: [] });

            expect(packHook.presetRefs(payload)).toEqual(['Web Agent Style']);
            const remapped = packHook.remapPresetRefs(payload, { 'Web Agent Style': 'Web Agent Style (imported)' });
            expect(remapped.presetBindings.agent).toBe('Web Agent Style (imported)');

            h.syncSharedLorebookForCurrentChat.mockClear();
            await packHook.apply(h.def.store, remapped, { ctx: h.ctx });

            expect(h.settings.enabled).toBe(true);
            expect(h.settings.preRequestEnabled).toBe(true);
            expect(h.settings.provider).toBe('tavily');
            expect(h.settings.defaultMaxResults).toBe(12);
            expect(h.settings.agentPresetName).toBe('Web Agent Style (imported)');
            expect(h.settings.agentApiPresetName).toBe('Local Search API');
            expect(h.settings.providers.searxng.baseUrl).toBe('http://local-searx:8080');
            expect(h.syncSharedLorebookForCurrentChat).toHaveBeenCalledTimes(1);
            expect(packHook.describe(remapped)).toContain('Tavily');

            // Backup export -> mutate -> import
            const exported = backupHook.export(h.def.store, { stripped: [] });
            expect(backupHook.summary(exported)).toContain('Tavily');
            expect(JSON.stringify(exported)).not.toContain('Local Search API');
            expect(JSON.stringify(exported)).not.toContain('http://local-searx:8080');
            expect(backupHook.presetRefs(exported)).toEqual(['Web Agent Style (imported)']);

            h.settings.enabled = false;
            h.settings.provider = 'ddg';
            h.settings.agentPresetName = 'Changed';

            const normErrors = [];
            const normalized = backupHook.normalize(exported, { errors: normErrors, warnings: [], stripped: [] });
            expect(normErrors).toEqual([]);
            h.syncSharedLorebookForCurrentChat.mockClear();
            await backupHook.import(h.def.store, normalized, { ctx: h.ctx });

            expect(h.settings.enabled).toBe(true);
            expect(h.settings.provider).toBe('tavily');
            expect(h.settings.agentPresetName).toBe('Web Agent Style (imported)');
            expect(h.settings.agentApiPresetName).toBe('Local Search API');
            expect(h.settings.providers.searxng.baseUrl).toBe('http://local-searx:8080');
            expect(h.syncSharedLorebookForCurrentChat).toHaveBeenCalledTimes(1);
            expect(packHook.describe(remapped)).toContain('Tavily');
            expect(backupHook.summary(exported)).toContain('Tavily');
        } finally {
            h.cleanup();
        }
    });
});
