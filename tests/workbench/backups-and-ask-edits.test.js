/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    BACKUP_FILE_FORMAT,
    BACKUP_SCHEMA_VERSION,
    BACKUP_STORAGE_KEY,
    applyConfigPayload,
    captureConfigPayload,
    createConfigBackupStore,
    parseBackupJson,
} from '../../public/scripts/extensions/workbench/model/config-backups.js';
import {
    describeAskAction,
    executeAskActions,
    normalizeProposedActions,
} from '../../public/scripts/extensions/workbench/model/ask-actions.js';
import { askTools, runAsk } from '../../public/scripts/extensions/workbench/model/ask.js';
import {
    SIMPLE_PRESET_BUNDLES,
    applySimplePresetBundle,
    bundleMatches,
    matchSimplePresetBundle,
} from '../../public/scripts/extensions/workbench/simple-presets.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createLukerSource } from '../../public/scripts/extensions/workbench/source-luker.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import { loadUpstreamSettingDefaults } from './_upstream-settings.js';
import { applyModule, detectQuickTierOf, getModule } from '../../public/scripts/extensions/workbench/model/modules.js';
import { defaultRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { registerStandardPlugins, servePluginApis, unregisterStandardPlugins } from './_plugin-defs.js';
import { createConnectionManagerApi, serveConnectionManager } from './_cm-api.js';

// 四个模块的设置结构取自 Luker 上游真实默认值（方案失效自检要求字段真实存在）
const UPSTREAM = await loadUpstreamSettingDefaults();
const upstreamClone = (key) => JSON.parse(JSON.stringify(UPSTREAM[key]));

function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
        dump: () => Object.fromEntries(map.entries()),
    };
}

function makeMockCtx(overrides = {}) {
    const worldBooks = {
        LoreA: {
            entries: {
                0: { uid: 10, key: ['castle'], comment: 'Castle Gate', content: 'Old stone gate', disable: true },
            },
        },
    };
    let regexScripts = [
        { id: 'rx-1', scriptName: 'Strip StatusBar', findRegex: '/<status>/g', disabled: true },
    ];
    let livePresetBody = {
        prompts: [
            { identifier: 'cot-entry', name: 'Chain of Thought', content: 'Think step by step' },
        ],
        prompt_order: [
            { character_id: 100001, order: [{ identifier: 'cot-entry', enabled: true }] },
        ],
    };

    const ctx = {
        chat: [{ mes: 'Hello there', is_user: false, name: 'Alice' }],
        characterId: 0,
        characters: [{ name: 'Alice', avatar: 'alice.png', chat: 'alice-1', data: { name: 'Alice' } }],
        getCurrentChatId: () => 'alice-1',
        extensionSettings: {
            memory_graph: upstreamClone('memory_graph'),
            orchestrator: upstreamClone('orchestrator'),
            search_tools: upstreamClone('search_tools'),
            sd: upstreamClone('sd'),
            workbench: { uiMode: 'simple', entryMode: 'topbar', ask: { allowEdits: true } },
            connectionManager: {
                selectedProfile: 'p-main',
                auxiliaryProfile: 'Flash-Helper',
                auxiliaryPreset: '',
                profiles: [
                    { id: 'p-main', mode: 'cc', name: 'Main-Claude', api: 'claude', model: 'claude-sonnet-4', 'secret-id': 'sec-1' },
                    { id: 'p-aux', mode: 'cc', name: 'Flash-Helper', api: 'custom', 'api-url': 'https://relay.example.com/v1', model: 'gemini-2.5-flash', 'secret-id': 'sec-2' },
                ],
            },
        },
        chatCompletionSettings: {
            function_calling: false,
            temperature: 0.9,
            openai_max_tokens: 1024,
            preset_settings_openai: 'StoryPreset',
        },
        saveSettingsDebounced: jest.fn(),
        eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        eventSource: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
        regex: {
            SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
            getScripts: () => regexScripts,
            getScriptsByType: () => regexScripts,
            saveScriptsByType: jest.fn(async (next) => { regexScripts = JSON.parse(JSON.stringify(next)); }),
        },
        loadWorldInfo: jest.fn(async (book) => (worldBooks[book] === undefined ? null : JSON.parse(JSON.stringify(worldBooks[book])))),
        saveWorldInfo: jest.fn(async (book, data) => { worldBooks[book] = JSON.parse(JSON.stringify(data)); }),
        presets: {
            getLive: () => ({ ref: { name: 'StoryPreset' }, body: JSON.parse(JSON.stringify(livePresetBody)) }),
            getSelected: () => ({ name: 'StoryPreset' }),
            save: jest.fn(async (_ref, nextBody) => {
                livePresetBody = JSON.parse(JSON.stringify(nextBody));
                return { ok: true };
            }),
        },
        ...overrides,
    };
    serveConnectionManager(servePluginApis(ctx));
    globalThis.Luker = { getContext: () => ctx };
    return {
        ctx,
        getRegexScripts: () => regexScripts,
        getWorldBook: (name) => worldBooks[name],
        getPresetBody: () => livePresetBody,
    };
}

async function flushAsync() {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve();
    }
    await new Promise(resolve => setTimeout(resolve, 10));
}

let standardPlugins = null;
beforeEach(async () => {
    standardPlugins = await registerStandardPlugins(defaultRegistry);
});
afterEach(() => {
    unregisterStandardPlugins(standardPlugins);
});

describe('config-backups snapshot store & security filtering', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        globalThis.URL.createObjectURL = jest.fn(() => 'blob:backup-test');
        globalThis.URL.revokeObjectURL = jest.fn();
    });

    afterEach(() => {
        delete globalThis.Luker;
        document.body.innerHTML = '';
    });

    test('supports manual backup, fingerprint-deduped auto backup, pre-restore safety snapshot, and secret-free JSON import/export', async () => {
        const storage = createMemoryStorage();
        const { ctx } = makeMockCtx();
        // Inject sensitive fields to verify physical stripping
        ctx.extensionSettings.search_tools.apiKey = 'tvly-top-secret';
        ctx.extensionSettings.orchestrator.secret_id = 'orch-secret-id';
        ctx.extensionSettings.memory_graph.password = 'mg-pass';
        globalThis.Luker = { getContext: () => ctx };

        const store = createConfigBackupStore(storage, { getContext: () => ctx });
        expect(store.count()).toBe(0);

        // 1. Manual backup captures clean payload and marks isCurrent
        const manual1 = store.createManual({ note: 'Initial pure chat' });
        expect(store.count()).toBe(1);
        expect(store.list()[0]).toMatchObject({
            id: manual1.id,
            kind: 'manual',
            note: 'Initial pure chat',
            isCurrent: true,
        });
        expect(storage.getItem(BACKUP_STORAGE_KEY)).not.toContain('tvly-top-secret');
        expect(storage.getItem(BACKUP_STORAGE_KEY)).not.toContain('orch-secret-id');
        expect(storage.getItem(BACKUP_STORAGE_KEY)).not.toContain('mg-pass');

        // 2. Auto backup deduplicates when fingerprint matches newest entry
        const deduped = store.ensureAutoBackup({ reason: 'No change yet' });
        expect(deduped.id).toBe(manual1.id);
        expect(store.count()).toBe(1);

        // Mutate setup -> ensureAutoBackup creates a new auto entry
        await applySimplePresetBundle('long-story-memory', ctx);
        expect(store.list()[0].isCurrent).toBe(false);
        const auto1 = store.ensureAutoBackup({ reason: 'Before switching again' });
        expect(auto1.id).not.toBe(manual1.id);
        expect(auto1.kind).toBe('auto');
        expect(store.count()).toBe(2);

        // 3. Mutate to an unbacked-up state, then restore manual1 -> creates "Before restore" safety snapshot
        await applySimplePresetBundle('web-research', ctx);
        expect(ctx.extensionSettings.search_tools.enabled).toBe(true);
        expect(store.list().some(item => item.isCurrent)).toBe(false);

        await store.restore(manual1.id);
        expect(ctx.extensionSettings.search_tools.enabled).toBe(false);
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(false);
        // Safety snapshot was automatically inserted before restoring
        expect(store.count()).toBe(3);
        expect(store.list().some(e => e.kind === 'auto' && e.title.includes('Before restore'))).toBe(true);

        // 4. Export & import JSON + prototype pollution / invalid format rejection
        const exported = store.exportJson(auto1.id);
        expect(exported.filename).toMatch(/^luker-backup-.*\.json$/);
        expect(exported.json).not.toContain('tvly-top-secret');

        expect(() => parseBackupJson('')).toThrow();
        expect(() => parseBackupJson('{broken')).toThrow();
        expect(() => parseBackupJson(JSON.stringify({ format: 'wrong', schemaVersion: 1, payload: { extensions: {} } }))).toThrow();
        const pollutedRaw = `{"format":"${BACKUP_FILE_FORMAT}","schemaVersion":${BACKUP_SCHEMA_VERSION},"payload":{"extensions":{},"__proto__":{"polluted":true}}}`;
        expect(() => parseBackupJson(pollutedRaw)).toThrow();

        const freshStore = createConfigBackupStore(createMemoryStorage(), { getContext: () => ctx });
        const imported = await freshStore.importJson(exported.json, { applyImmediately: true });
        expect(imported.kind).toBe('manual');
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(true);
        expect(captureConfigPayload(ctx).extensions.memory_graph.updateEvery).toBe(2);
        // Existing profiles array in connectionManager remains intact
        expect(ctx.extensionSettings.connectionManager.profiles).toHaveLength(2);
    });
});

describe('ask-actions & runAsk({ allowEdits }) proposal + undo engine', () => {
    afterEach(() => {
        delete globalThis.Luker;
    });

    test('gates wb_propose_changes by allowEdits, stages normalized proposals in runAsk, executes multi-target fixes, and cleanly undoes all changes', async () => {
        const { ctx, getRegexScripts, getWorldBook, getPresetBody } = makeMockCtx();
        globalThis.Luker = { getContext: () => ctx };

        // Tool gating check
        expect(askTools({}, [], null, { allowEdits: false }).some(t => t.function.name === 'wb_propose_changes')).toBe(false);
        expect(askTools({}, [], null, { allowEdits: true }).some(t => t.function.name === 'wb_propose_changes')).toBe(true);

        // Normalization strips unknown kinds and clamps numeric chat options
        const cleaned = normalizeProposedActions([
            { kind: 'unknown_hack', foo: 'bar' },
            { kind: 'set_chat_option', key: 'temperature', num_value: 9.5, reason: 'Clamp test' },
            { kind: 'apply_bundle', bundle_id: 'statusbar-clean-memory', reason: 'Enable fine memory + filter' },
        ]);
        expect(cleaned).toHaveLength(2);
        expect(cleaned[0].num_value).toBe(2);
        expect(cleaned[1].bundle_id).toBe('statusbar-clean-memory');

        // runAsk with allowEdits: true stages proposedActions before wb_answer
        const llmTurns = [
            {
                text: '',
                calls: [
                    { id: 'c_read', name: 'wb_read_regex', args: {} },
                ],
            },
            {
                text: '',
                calls: [
                    {
                        id: 'c_prop',
                        name: 'wb_propose_changes',
                        args: {
                            actions: [
                                { kind: 'set_feature_tier', feature: 'memory-graph', tier: 'balanced', reason: '开启均衡记忆' },
                                { kind: 'set_feature_option', feature: 'memory-graph', option: 'filter', option_value: 'think-and-ui', reason: '过滤状态栏与 OOC' }, { kind: 'run_feature_action', feature: 'memory-graph', action: 'ignore-tags', value: '<ooc>, tip_box' },
                                { kind: 'set_chat_option', key: 'function_calling', bool_value: true, reason: '开启函数调用' },
                                { kind: 'toggle_regex', scope: 'global', script_id: 'rx-1', bool_value: true, reason: '启用状态栏正则' },
                                { kind: 'toggle_world_entry', book: 'LoreA', uid: 10, bool_value: true, add_keys: ['gatehouse'], reason: '启用城门词条并补关键词' },
                                { kind: 'toggle_preset_entry', identifier: 'cot-entry', bool_value: false, reason: '关闭冗余思考条目' },
                            ],
                        },
                    },
                    {
                        id: 'c_ans',
                        name: 'wb_answer',
                        args: { text: '已为你准备好 7 项一键修改方案。' },
                    },
                ],
            },
        ];

        const askRes = await runAsk({
            question: '帮我配好记忆图、过滤标签并修一下世界书和正则',
            overview: {},
            allowEdits: true,
            readers: {
                wb_read_regex: async () => [{ id: 'rx-1', scriptName: 'Strip StatusBar', disabled: true }],
            },
            request: async () => llmTurns.shift(),
        });

        // filter mode and extra tags are two separate actions declared by Memory Graph
        expect(askRes.answer).toContain('7 项');
        expect(askRes.proposedActions).toHaveLength(7);
        for (const act of askRes.proposedActions) {
            const d = describeAskAction(act, ctx);
            expect(d.title.length).toBeGreaterThan(0);
        }

        // Execute proposed actions
        const execRes = await executeAskActions(askRes.proposedActions, ctx);
        expect(execRes.appliedLines).toHaveLength(7);
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(true);
        expect(ctx.extensionSettings.memory_graph.updateEvery).toBe(2);
        expect(ctx.extensionSettings.memory_lens.tagFilter.presets[0].black).toContain('statusbar');
        expect(ctx.extensionSettings.memory_lens.tagFilter.presets[0].black).toContain('ooc');
        expect(ctx.extensionSettings.memory_lens.tagFilter.presets[0].black).toContain('tip_box');
        expect(ctx.chatCompletionSettings.function_calling).toBe(true);
        expect(getRegexScripts()[0].disabled).toBe(false);
        expect(getWorldBook('LoreA').entries[0].disable).toBe(false);
        expect(getWorldBook('LoreA').entries[0].key).toEqual(['castle', 'gatehouse']);
        expect(getPresetBody().prompt_order[0].order[0].enabled).toBe(false);

        // Undo rolls back every single config, regex, worldbook, and preset mutation
        await execRes.undo();
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(false);
        expect(ctx.chatCompletionSettings.function_calling).toBe(false);
        expect(getRegexScripts()[0].disabled).toBe(true);
        expect(getWorldBook('LoreA').entries[0].disable).toBe(true);
        expect(getWorldBook('LoreA').entries[0].key).toEqual(['castle']);
        expect(getPresetBody().prompt_order[0].order[0].enabled).toBe(true);
    });
});

describe('simple-presets 6 orthogonal bundles & 4 quick feature tiers', () => {
    test('each of the 6 SIMPLE_PRESET_BUNDLES matches exclusively after apply', async () => {
        expect(SIMPLE_PRESET_BUNDLES).toHaveLength(6);
        const { ctx } = makeMockCtx();

        for (const bundle of SIMPLE_PRESET_BUNDLES) {
            const applied = await applySimplePresetBundle(bundle.id, ctx);
            expect(applied?.id).toBe(bundle.id);
            expect(matchSimplePresetBundle(ctx)).toBe(bundle.id);

            const matchedIds = SIMPLE_PRESET_BUNDLES.filter(b => bundleMatches(b, ctx)).map(b => b.id);
            expect(matchedIds).toEqual([bundle.id]);
        }
    });

    test('4 module quick-tier switchers update settings in place and handle orchestration-managed memory', async () => {
        const { ctx } = makeMockCtx();

        expect(await applyModule('memory-graph', { tier: 'fine', ctx: ctx })).toBe(true);
        expect(detectQuickTierOf(getModule('memory-graph'))).toBe('fine');

        expect(await applyModule('search-tools', { tier: 'free-auto', ctx: ctx })).toBe(true);
        expect(detectQuickTierOf(getModule('search-tools'))).toBe('free-auto');
        expect(ctx.chatCompletionSettings.function_calling).toBe(true);

        expect(await applyModule('stable-diffusion', { tier: 'manual-studio', ctx: ctx })).toBe(true);
        expect(detectQuickTierOf(getModule('stable-diffusion'))).toBe('manual-studio');

        // Switching orchestrator to director-memory puts memory_graph into managed mode
        expect(await applyModule('orchestrator', { tier: 'director-memory', ctx: ctx })).toBe(true);
        expect(detectQuickTierOf(getModule('orchestrator'))).toBe('director-memory');
        expect(detectQuickTierOf(getModule('memory-graph'))).toBe('managed');

        // Clicking an explicit memory quick tier switches memory back to standalone cadence
        expect(await applyModule('memory-graph', { tier: 'light', ctx: ctx })).toBe(true);
        expect(detectQuickTierOf(getModule('memory-graph'))).toBe('light');
    });
});

describe('Simple Edition 4-tab shell, Ask proposal card UI, and Setup Backups page UI', () => {
    let wb = null;

    beforeEach(() => {
        document.body.innerHTML = '';
        localStorage.clear();
        globalThis.URL.createObjectURL = jest.fn(() => 'blob:ui-test');
        globalThis.URL.revokeObjectURL = jest.fn();
    });

    afterEach(() => {
        wb?.close?.();
        wb = null;
        delete globalThis.Luker;
        document.body.innerHTML = '';
    });

    test('navigates across Simple 4 tabs, opens ? help modal, applies & undoes Ask proposals, and creates/restores backups', async () => {
        const storage = createMemoryStorage();
        const { ctx } = makeMockCtx();
        globalThis.Luker = { getContext: () => ctx };

        const sessionsMap = new Map();
        const mockSessionStore = {
            list: jest.fn(async () => [...sessionsMap.values()]),
            get: jest.fn(async (id) => (sessionsMap.has(id) ? JSON.parse(JSON.stringify(sessionsMap.get(id))) : null)),
            create: jest.fn(async (fields) => {
                const rec = { id: `sess_${sessionsMap.size + 1}`, turns: [], updatedAt: Date.now(), ...fields };
                sessionsMap.set(rec.id, JSON.parse(JSON.stringify(rec)));
                return JSON.parse(JSON.stringify(rec));
            }),
            update: jest.fn(async (id, patch) => {
                const cur = sessionsMap.get(id);
                if (!cur) return null;
                const next = { ...cur, ...JSON.parse(JSON.stringify(patch)), updatedAt: Date.now() };
                sessionsMap.set(id, next);
                return JSON.parse(JSON.stringify(next));
            }),
            remove: jest.fn(async (id) => { sessionsMap.delete(id); }),
        };

        const registry = createWorkbenchRegistry();
        // the plugins register with the Workbench's own registry, as in the app
        await registerStandardPlugins(registry);
        registry.setUiMode('simple', ctx);

        let askCallStep = 0;
        const baseSource = createLukerSource(registry);
        const source = {
            ...baseSource,
            loadSnapshot: async () => ({
                chat: { chatId: 'alice-1', label: 'Alice', floors: 1 },
                card: { name: 'Alice', books: [] },
                preset: { name: 'StoryPreset' },
                connection: 'Main-Claude',
                at: Date.now(),
            }),
            historyStorage: () => storage,
            createSessions: () => mockSessionStore,
            listRequests: async () => [],
            frontendLogCount: () => 0,
            debugLoggingOn: () => true,
            askOverview: async () => ({ chat: 'Alice' }),
            aiRequest: jest.fn(async () => {
                askCallStep++;
                if (askCallStep === 1) {
                    return {
                        text: '',
                        calls: [
                            {
                                id: 'p1',
                                name: 'wb_propose_changes',
                                args: {
                                    actions: [
                                        { kind: 'set_feature_tier', feature: 'memory-graph', tier: 'balanced', reason: '开启均衡记忆' },
                                        { kind: 'set_feature_tier', feature: 'search-tools', tier: 'free-auto', reason: '顺便开免费搜网' },
                                    ],
                                },
                            },
                            {
                                id: 'a1',
                                name: 'wb_answer',
                                args: { text: '已生成两项配置修改建议，请勾选确认。' },
                            },
                        ],
                    };
                }
                return { text: 'Done', calls: [] };
            }),
        };

        wb = mountWorkbench({
            source,
            registry,
            container: document.body,
            startCollapsed: false,
        });
        await flushAsync();

        const layer = document.querySelector('.wbench');
        expect(layer).not.toBeNull();
        expect(layer.classList.contains('is-simple-shell')).toBe(true);

        // 1. Simple Home: zero .wb-sub clutter, 6 bundle cards, 4 feature quick-tier cards, ? help dialog works
        expect(layer.querySelector('.wb-simple-home .wb-sub')).toBeNull();
        expect(layer.querySelectorAll('.wb-sh-preset')).toHaveLength(6);
        expect(layer.querySelectorAll('.wb-sh-feat')).toHaveLength(4);

        const helpBtn = layer.querySelector('.wb-simple-home .wb-help-btn');
        expect(helpBtn).not.toBeNull();
        helpBtn.click();
        const helpDlg = document.querySelector('dialog.wb-help-dialog');
        expect(helpDlg).not.toBeNull();
        helpDlg.querySelector('.wb-help-close')?.click();
        expect(document.querySelector('dialog.wb-help-dialog')).toBeNull();

        // 2. Navigate to Q&A Assistant via 4-tab simpleNavBar -> stays in simple shell
        const navBtns = layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn');
        expect(navBtns).toHaveLength(4);
        navBtns[1].click(); // 'ask'
        await flushAsync();
        expect(layer.classList.contains('is-simple-shell')).toBe(true);
        expect(layer.querySelector('.wb-ask-page')).not.toBeNull();

        // Send a question in Ask -> receives 2 proposed fixes
        const askInput = layer.querySelector('.wb-ask-page textarea.wb-input');
        askInput.value = '帮我开启记忆';
        layer.querySelector('.wb-ask-page button.wb-send').click();
        await flushAsync();

        const propCard = layer.querySelector('[data-ask-proposal="pending"]');
        expect(propCard).not.toBeNull();
        const checks = propCard.querySelectorAll('input.wb-ask-prop-check');
        expect(checks).toHaveLength(2);

        // Uncheck the second action (search), apply only the first (memory)
        checks[1].checked = false;
        checks[1].dispatchEvent(new Event('change', { bubbles: true }));
        propCard.querySelector('.wb-ask-apply-btn').click();
        await flushAsync();

        expect(ctx.extensionSettings.memory_graph.enabled).toBe(true);
        expect(ctx.extensionSettings.search_tools.enabled).toBe(false);
        expect(layer.querySelector('[data-ask-proposal="applied"]')).not.toBeNull();

        // Click Undo fixes -> rolls back memory_graph.enabled and restores pending card
        const undoBtn = layer.querySelector('.wb-ask-undo-btn');
        expect(undoBtn).not.toBeNull();
        undoBtn.click();
        await flushAsync();
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(false);
        expect(layer.querySelector('[data-ask-proposal="pending"]')).not.toBeNull();

        // 3. Navigate to Backups & History tab via simpleNavBar
        const askNavBtns = layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn');
        askNavBtns[2].click(); // 'hist'
        await flushAsync();
        expect(layer.classList.contains('is-simple-shell')).toBe(true);
        expect(layer.querySelector('.wb-hist-page')).not.toBeNull();

        // Auto backup from before applying Q&A fixes is already listed! Create a manual backup with note too
        const noteInput = layer.querySelector('.wb-bk-input');
        noteInput.value = 'My clean baseline';
        noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        layer.querySelector('[data-bk-action="create-manual"]').click();
        await flushAsync();

        const bkItems = layer.querySelectorAll('.wb-bk-item');
        expect(bkItems.length).toBeGreaterThanOrEqual(1);
        expect(bkItems[0].textContent).toContain('My clean baseline');

        // Change config, then click Restore on the manual backup
        await applySimplePresetBundle('web-research', ctx, registry);
        await flushAsync();
        expect(ctx.extensionSettings.search_tools.enabled).toBe(true);

        const targetId = bkItems[0].dataset.backupId;
        layer.querySelector(`button[data-bk-restore="${targetId}"]`).click();
        await flushAsync();
        expect(ctx.extensionSettings.search_tools.enabled).toBe(false);

        // 4. Navigate to API Settings tab via simpleNavBar -> stays in simple shell with 4-item nav
        const histNavBtns = layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn');
        histNavBtns[3].click(); // 'api'
        await flushAsync();
        expect(layer.classList.contains('is-simple-shell')).toBe(true);
        expect(layer.querySelectorAll('.wb-api-page [data-simple-nav="true"] .lw-seg-btn')).toHaveLength(4);
    });
});

describe('High-risk security, rollback, concurrency & modal lifecycle regressions', () => {
    let wb = null;

    beforeEach(() => {
        document.body.innerHTML = '';
        localStorage.clear();
        globalThis.URL.createObjectURL = jest.fn(() => 'blob:reg-test');
        globalThis.URL.revokeObjectURL = jest.fn();
    });

    afterEach(() => {
        wb?.close?.();
        wb = null;
        delete globalThis.Luker;
        document.body.innerHTML = '';
    });

    test('Regression 1: strips sd.*_auth/*_url, searxng.baseUrl, chatOverrides & local bindings on export, and preserves local secrets + object references in place on restore', async () => {
        const storage = createMemoryStorage();
        const { ctx } = makeMockCtx();
        // the plugins' real settings carry their defaults; only the private values below matter here
        ctx.extensionSettings.sd = {
            ...upstreamClone('sd'),
            source: 'auto',
            auto_url: 'http://192.168.1.50:7860',
            auto_auth: 'alice:hunter2',
            vlad_auth: 'bob:vladpass',
            comfy_url: 'http://10.0.0.8:8188',
            connection_profile: 'sd-local-conn',
            illustration: { enabled: false, autoGenerate: false },
        };
        const cachedSdRef = ctx.extensionSettings.sd;

        ctx.extensionSettings.search_tools = {
            ...upstreamClone('search_tools'),
            enabled: false,
            preRequestEnabled: false,
            provider: 'searxng',
            tavilyApiKey: 'tvly-prefixed-key',
            agentApiPresetName: 'SearchLocalConn',
            customHeaders: { Authorization: 'Bearer priv-tok' },
            providers: {
                searxng: { baseUrl: 'https://searx.myhome.lan', safeSearch: 'moderate' },
            },
        };
        ctx.extensionSettings.orchestrator = {
            ...upstreamClone('orchestrator'),
            enabled: false,
            executionMode: 'loop',
            llmNodeApiPresetName: 'OrchLocalConn',
            chatOverrides: {
                'private-chat-1': { enabled: true, note: 'single-chat-secret' },
            },
        };
        ctx.extensionSettings.memory_graph = {
            ...upstreamClone('memory_graph'),
            enabled: false,
            embeddingProfileId: 'emb-prof-99',
            recallApiPresetName: 'RecallLocalConn',
        };
        globalThis.Luker = { getContext: () => ctx };

        const store = createConfigBackupStore(storage, { getContext: () => ctx });
        const snap = store.createManual({ title: 'Baseline' });

        // Storage & exported JSON must never contain credentials, private URLs, or single-chat overrides
        const rawStored = storage.getItem(BACKUP_STORAGE_KEY);
        for (const secret of [
            'alice:hunter2',
            'bob:vladpass',
            '192.168.1.50',
            '10.0.0.8',
            'tvly-prefixed-key',
            'priv-tok',
            'searx.myhome.lan',
            'private-chat-1',
            'single-chat-secret',
        ]) {
            expect(rawStored).not.toContain(secret);
        }

        const exported = store.exportJson(snap.id);
        for (const leaked of [
            'alice:hunter2',
            '192.168.1.50',
            'searx.myhome.lan',
            'private-chat-1',
            'sd-local-conn',
            'SearchLocalConn',
            'OrchLocalConn',
            'emb-prof-99',
            'RecallLocalConn',
            'p-main',
            'Flash-Helper',
        ]) {
            expect(exported.json).not.toContain(leaked);
        }

        // Mutate features, enable tagFilter, and switch chat preset name
        const wandBefore = ctx.extensionSettings.sd.wand_visible;
        await applySimplePresetBundle('illustrated-story', ctx);
        ctx.extensionSettings.memory_lens = { tagFilter: { enabled: true, presets: [] } };
        ctx.chatCompletionSettings.preset_settings_openai = 'SwitchedMainPreset';
        expect(ctx.extensionSettings.sd.function_tool).toBe(true);
        expect(ctx.extensionSettings.sd.wand_visible).toBe(wandBefore);

        // Restore -> preserves cachedSdRef identity, local auth/URLs, searxng.baseUrl, and chatOverrides!
        await store.restore(snap.id);
        expect(ctx.extensionSettings.sd).toBe(cachedSdRef);
        expect(cachedSdRef.auto_auth).toBe('alice:hunter2');
        expect(cachedSdRef.vlad_auth).toBe('bob:vladpass');
        expect(cachedSdRef.comfy_url).toBe('http://10.0.0.8:8188');
        expect(cachedSdRef.function_tool).toBe(upstreamClone('sd').function_tool);
        expect(ctx.extensionSettings.search_tools.providers.searxng.baseUrl).toBe('https://searx.myhome.lan');
        expect(ctx.extensionSettings.orchestrator.chatOverrides['private-chat-1']).toEqual({
            enabled: true,
            note: 'single-chat-secret',
        });
        expect(ctx.extensionSettings.memory_lens?.tagFilter).toBeUndefined();
        // Changing preset_settings_openai does not drift snapshot fingerprint
        expect(store.list().find(e => e.id === snap.id)?.isCurrent).toBe(true);

        // Schema validation: sections no installed extension declares are dropped (never kept or
        // applied: a backup from an install with more plugins still restores); bad enums and deep
        // nesting are rejected
        const unknownOnly = parseBackupJson(JSON.stringify({
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            payload: { extensions: { evil_plugin: { run: 'x' } } },
        }));
        expect(unknownOnly.payload.extensions).not.toHaveProperty('evil_plugin');
        expect(JSON.stringify(unknownOnly)).not.toContain('evil_plugin');
        expect(() => parseBackupJson(JSON.stringify({
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            payload: { extensions: { workbench: { uiMode: 'hacked' } } },
        }))).toThrow();
        let deepObj = { leaf: 1 };
        for (let i = 0; i < 40; i++) deepObj = { child: deepObj };
        expect(() => parseBackupJson(JSON.stringify({
            format: BACKUP_FILE_FORMAT,
            schemaVersion: BACKUP_SCHEMA_VERSION,
            payload: { extensions: { sd: deepObj } },
        }))).toThrow();
    });

    test('Regression 2 & 3: blocks dangling profile IDs on empty profile list, supports unbinding selectedProfile="", protects 12th oldest auto backup on restore, and handles storage quota', async () => {
        // Empty profiles list must NOT accept non-existent profile bindings
        const { ctx: emptyConnCtx } = makeMockCtx();
        emptyConnCtx.extensionSettings.connectionManager = {
            selectedProfile: '',
            auxiliaryProfile: '',
            auxiliaryPreset: '',
            profiles: [],
        };
        await applyConfigPayload(emptyConnCtx, {
            extensions: { memory_graph: { enabled: true } },
            bindings: { selectedProfile: 'dangling-id', auxiliaryProfile: 'Dangling-Aux', auxiliaryPreset: 'PresetX' },
            chatCompletion: { function_calling: false },
        });
        expect(emptyConnCtx.extensionSettings.connectionManager.selectedProfile).toBe('');
        expect(emptyConnCtx.extensionSettings.connectionManager.auxiliaryProfile).toBe('');

        // Unbinding selectedProfile === '' restores cleanly when previously bound
        const { ctx } = makeMockCtx();
        ctx.extensionSettings.connectionManager.selectedProfile = '';
        const unboundSnap = captureConfigPayload(ctx);
        ctx.extensionSettings.connectionManager.selectedProfile = 'p-main';
        await applyConfigPayload(ctx, unboundSnap);
        expect(ctx.extensionSettings.connectionManager.selectedProfile).toBe('');

        // Fill 12 distinct auto backups, mutate to 13th state, and restore the 12th oldest auto backup
        const storage = createMemoryStorage();
        const store = createConfigBackupStore(storage, { getContext: () => ctx });
        const createdAutoIds = [];
        for (let i = 1; i <= 12; i++) {
            ctx.extensionSettings.memory_graph = { enabled: true, updateEvery: i };
            const entry = store.ensureAutoBackup({ reason: `step-${i}` }, ctx);
            createdAutoIds.push(entry.id);
        }
        const oldestAutoId = createdAutoIds[0];
        expect(store.list().filter(e => e.kind === 'auto')).toHaveLength(12);

        // Move to unbacked-up state 99 -> restoring oldestAutoId inserts "Before restore" auto point without evicting oldestAutoId
        ctx.extensionSettings.memory_graph = { enabled: true, updateEvery: 99 };
        await store.restore(oldestAutoId, ctx);
        expect(ctx.extensionSettings.memory_graph.updateEvery).toBe(1);
        const afterRestoreList = store.list();
        expect(afterRestoreList.some(e => e.id === oldestAutoId)).toBe(true);
        expect(afterRestoreList.find(e => e.id === oldestAutoId)?.isCurrent).toBe(true);
        expect(afterRestoreList.filter(e => e.kind === 'auto').length).toBeLessThanOrEqual(12);

        // Quota exceeded rolls back memory entries and surfaces clear error when no auto backups remain to evict
        let failWrites = false;
        const quotaStorage = {
            getItem: () => null,
            setItem: () => {
                if (failWrites) {
                    const err = new Error('QuotaExceededError');
                    err.name = 'QuotaExceededError';
                    throw err;
                }
            },
        };
        const quotaStore = createConfigBackupStore(quotaStorage, { getContext: () => ctx });
        quotaStore.createManual({ title: 'First OK' }, ctx);
        expect(quotaStore.count()).toBe(1);
        failWrites = true;
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(() => quotaStore.createManual({ title: 'Overflow' }, ctx)).toThrow(/storage|存储|儲存/i);
        } finally {
            warnSpy.mockRestore();
        }
        expect(quotaStore.count()).toBe(1);
    });

    test('Regression 4: rolls back mid-batch failures atomically, blocks built-in presets, preserves sibling preset edits on undo, and blocks premature wb_answer when wb_propose_changes fails', async () => {
        const { ctx, getRegexScripts, getWorldBook } = makeMockCtx();
        const streamBox = document.createElement('input');
        streamBox.type = 'checkbox';
        streamBox.id = 'stream_toggle';
        streamBox.checked = false;
        document.body.appendChild(streamBox);

        // 4a. Mid-batch write failure in step 4 rolls back steps 1-3 atomically
        // (only LoreA fails: switching Memory Graph on also writes its own shared lorebook)
        const realSaveWorldInfo = ctx.saveWorldInfo.getMockImplementation();
        ctx.saveWorldInfo.mockImplementation(async (book, data) => {
            if (book === 'LoreA') {
                ctx.saveWorldInfo.mockImplementation(realSaveWorldInfo);
                throw new Error('Simulated disk failure');
            }
            return realSaveWorldInfo(book, data);
        });
        await expect(executeAskActions([
            { kind: 'set_feature_tier', feature: 'memory-graph', tier: 'fine' },
            { kind: 'set_chat_option', key: 'stream_openai', bool_value: true },
            { kind: 'toggle_regex', scope: 'global', script_id: 'rx-1', bool_value: true },
            { kind: 'toggle_world_entry', book: 'LoreA', uid: 10, bool_value: true },
        ], ctx)).rejects.toThrow('Simulated disk failure');

        expect(ctx.extensionSettings.memory_graph.enabled).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(ctx.chatCompletionSettings, 'stream_openai')).toBe(false);
        expect(streamBox.checked).toBe(false);
        expect(getRegexScripts()[0].disabled).toBe(true);
        expect(getWorldBook('LoreA').entries[0].disable).toBe(true);

        // frontend_debug_logging is no longer accepted as a fake-success chat option
        expect(normalizeProposedActions([
            { kind: 'set_chat_option', key: 'frontend_debug_logging', bool_value: true },
        ])).toHaveLength(0);

        // 4b. Built-in preset is rejected before writing; non-destructive undo preserves later edits and active preset selection
        let storedPresets = {
            StoryPreset: {
                api_server_override: 'https://should-be-stripped.example',
                prompts: [
                    { identifier: 'cot-entry', name: 'Chain of Thought', content: 'Think' },
                    { identifier: 'style-entry', name: 'Writing Style', content: 'Original style' },
                ],
                prompt_order: [
                    {
                        character_id: 100001,
                        order: [
                            { identifier: 'cot-entry', enabled: true },
                            { identifier: 'style-entry', enabled: true },
                        ],
                    },
                ],
            },
            OtherPreset: {
                prompts: [],
                prompt_order: [{ character_id: 100001, order: [] }],
            },
        };
        let activePresetName = 'luker:builtin:agent-director';
        const saveCalls = [];
        ctx.presets = {
            getSelected: () => ({ name: activePresetName }),
            getLive: () => ({
                ref: { name: activePresetName },
                body: JSON.parse(JSON.stringify(storedPresets[activePresetName] || storedPresets.StoryPreset)),
            }),
            getStored: (ref) => (storedPresets[ref?.name]
                ? { ref, body: JSON.parse(JSON.stringify(storedPresets[ref.name])) }
                : null),
            save: jest.fn(async (ref, body, opts) => {
                saveCalls.push({ ref, opts });
                storedPresets[ref.name] = JSON.parse(JSON.stringify(body));
                if (opts?.select === true) activePresetName = ref.name;
                return { ok: true };
            }),
        };

        await expect(executeAskActions([
            { kind: 'toggle_preset_entry', identifier: 'cot-entry', bool_value: false },
        ], ctx)).rejects.toThrow(/read-only|只读|唯讀/i);
        expect(ctx.presets.save).not.toHaveBeenCalled();

        // Switch to editable StoryPreset, toggle cot-entry off, then user edits style-entry and switches to OtherPreset
        activePresetName = 'StoryPreset';
        const presetExec = await executeAskActions([
            { kind: 'toggle_preset_entry', identifier: 'cot-entry', bool_value: false },
        ], ctx);
        expect(storedPresets.StoryPreset.prompt_order[0].order[0].enabled).toBe(false);

        storedPresets.StoryPreset.prompts[1].content = 'User edited style later';
        activePresetName = 'OtherPreset';

        await presetExec.undo();
        // cot-entry is restored, user's later edit to style-entry is preserved, and active preset was NOT force-switched!
        expect(storedPresets.StoryPreset.prompt_order[0].order[0].enabled).toBe(true);
        expect(storedPresets.StoryPreset.prompts[1].content).toBe('User edited style later');
        expect(activePresetName).toBe('OtherPreset');
        expect(saveCalls[saveCalls.length - 1].opts).toBeUndefined();

        // 4c. runAsk blocks premature wb_answer when same-turn wb_propose_changes has 0 valid actions
        const turns = [
            {
                text: '',
                calls: [
                    {
                        id: 'bad_prop',
                        name: 'wb_propose_changes',
                        args: {
                            actions: [
                                // Invalid tier for set_memory_tier ('free-auto' belongs to search) -> normalizes to []
                                { kind: 'set_feature_tier', feature: 'memory-graph', tier: 'free-auto', reason: 'Wrong tier' },
                            ],
                        },
                    },
                    {
                        id: 'premature_ans',
                        name: 'wb_answer',
                        args: { text: '我已经准备好修改卡片了（其实上轮参数错了）' },
                    },
                ],
            },
            {
                text: '',
                calls: [
                    {
                        id: 'fixed_prop',
                        name: 'wb_propose_changes',
                        args: {
                            actions: [
                                { kind: 'set_feature_tier', feature: 'memory-graph', tier: 'balanced', reason: '修正为均衡记忆' },
                            ],
                        },
                    },
                    {
                        id: 'final_ans',
                        name: 'wb_answer',
                        args: { text: '已修正参数并生成一键修改卡片。' },
                    },
                ],
            },
        ];
        const askOut = await runAsk({
            question: '帮我开均衡记忆',
            overview: {},
            allowEdits: true,
            readers: {},
            request: async () => turns.shift(),
        });
        expect(turns).toHaveLength(0);
        expect(askOut.proposedActions).toHaveLength(1);
        expect(askOut.proposedActions[0]).toMatchObject({ kind: 'set_feature_tier', feature: 'memory-graph', tier: 'balanced' });
        expect(askOut.answer).toContain('已修正参数');
    });

    test('Regression 4d & 5: prevents cross-session apply race, syncs History undo back to Ask card, restores ? button focus, and cleans floating dialogs on collapse/close', async () => {
        const storage = createMemoryStorage();
        const { ctx } = makeMockCtx();
        globalThis.Luker = { getContext: () => ctx };

        const sessionsMap = new Map([
            ['sess_1', {
                id: 'sess_1',
                kind: 'ask',
                title: 'Session One',
                updatedAt: 1000,
                turns: [
                    { role: 'user', text: 'Q1' },
                    {
                        role: 'ai',
                        answer: 'Here is fix for Session 1',
                        at: 1001,
                        proposedActions: [
                            { id: 'act_1', kind: 'toggle_world_entry', book: 'LoreA', uid: 10, bool_value: true, reason: 'Enable gate' },
                        ],
                    },
                ],
            }],
            ['sess_2', {
                id: 'sess_2',
                kind: 'ask',
                title: 'Session Two',
                updatedAt: 2000,
                turns: [
                    { role: 'user', text: 'Q2' },
                    { role: 'ai', answer: 'Pure answer in Session 2', at: 2001 },
                ],
            }],
        ]);

        const mockSessionStore = {
            list: jest.fn(async () => [...sessionsMap.values()]),
            get: jest.fn(async (id) => (sessionsMap.has(id) ? JSON.parse(JSON.stringify(sessionsMap.get(id))) : null)),
            create: jest.fn(async (fields) => {
                const rec = { id: `sess_${sessionsMap.size + 1}`, turns: [], updatedAt: Date.now(), ...fields };
                sessionsMap.set(rec.id, JSON.parse(JSON.stringify(rec)));
                return JSON.parse(JSON.stringify(rec));
            }),
            update: jest.fn(async (id, patch) => {
                const cur = sessionsMap.get(id);
                if (!cur) return null;
                const next = { ...cur, ...JSON.parse(JSON.stringify(patch)), updatedAt: Date.now() };
                sessionsMap.set(id, next);
                return JSON.parse(JSON.stringify(next));
            }),
            remove: jest.fn(async (id) => { sessionsMap.delete(id); }),
        };

        // Gate loadWorldInfo so we can switch sessions mid-apply!
        let releaseWorldLoad = null;
        const origLoadWorld = ctx.loadWorldInfo;
        ctx.loadWorldInfo = jest.fn((book) => new Promise((resolve) => {
            releaseWorldLoad = () => resolve(origLoadWorld(book));
        }));

        const registry = createWorkbenchRegistry();
        // the plugins register with the Workbench's own registry, as in the app
        await registerStandardPlugins(registry);
        registry.setUiMode('simple', ctx);
        const baseSource = createLukerSource(registry);
        const source = {
            ...baseSource,
            loadSnapshot: async () => ({
                chat: { chatId: 'alice-1', label: 'Alice', floors: 1 },
                card: { name: 'Alice', books: ['LoreA'] },
                preset: { name: 'StoryPreset' },
                connection: 'Main-Claude',
                at: Date.now(),
            }),
            historyStorage: () => storage,
            createSessions: () => mockSessionStore,
            listRequests: async () => [],
            frontendLogCount: () => 0,
            debugLoggingOn: () => true,
        };

        wb = mountWorkbench({
            source,
            registry,
            container: document.body,
            startCollapsed: false,
        });
        await flushAsync();
        const layer = document.querySelector('.wbench');

        // 5a. Focus restoration on ? help button after Escape close
        const helpBtn = layer.querySelector('.wb-simple-home .wb-help-btn');
        helpBtn.focus();
        helpBtn.click();
        const helpDlg = document.querySelector('dialog.wb-help-dialog');
        expect(helpDlg).not.toBeNull();
        helpDlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(document.querySelector('dialog.wb-help-dialog')).toBeNull();
        expect(document.activeElement).toBe(helpBtn);

        // 4d. Go to Ask, select sess_1, click Apply, switch to sess_2 mid-flight, then finish apply
        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[1].click(); // 'ask'
        await flushAsync();

        const histSelect = layer.querySelector('select.wb-chat-hist');
        histSelect.value = 'sess_1';
        histSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync();

        const applyBtn = layer.querySelector('.wb-ask-apply-btn');
        expect(applyBtn).not.toBeNull();
        applyBtn.click();
        await Promise.resolve();

        // While loadWorldInfo is suspended, user switches to sess_2!
        histSelect.value = 'sess_2';
        histSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync();

        // Now release world load to finish applying sess_1's proposal
        expect(typeof releaseWorldLoad).toBe('function');
        releaseWorldLoad();
        await flushAsync();
        // 撤回改为按持久化数据重新读取世界书，恢复正常读取（门控只用于模拟应用中途切会话）
        ctx.loadWorldInfo = origLoadWorld;

        // sess_1 received appliedAt; sess_2 was NEVER mutated!
        expect(sessionsMap.get('sess_1').turns[1].appliedAt).toEqual(expect.any(Number));
        expect(sessionsMap.get('sess_2').turns[1].appliedAt).toBeUndefined();

        // Undo from History page -> switch back to Ask sess_1 -> card reflects Undone & pending state!
        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[2].click(); // 'hist'
        await flushAsync();
        const histUndoBtn = layer.querySelector('.wb-hist-sec .wb-hist-card button');
        expect(histUndoBtn).not.toBeNull();
        histUndoBtn.click();
        await flushAsync();

        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[1].click(); // 'ask'
        await flushAsync();
        const askSelect2 = layer.querySelector('select.wb-chat-hist');
        askSelect2.value = 'sess_1';
        askSelect2.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync();

        expect(layer.querySelector('[data-ask-proposal="applied"]')).toBeNull();
        expect(layer.querySelector('[data-ask-proposal="pending"]')).not.toBeNull();

        // 5b. Open floating dialogs onSimple Home, then close workbench -> zero orphan dialogs left on document.body
        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[0].click(); // 'simple'
        await flushAsync();
        layer.querySelector('.wb-simple-home .wb-help-btn').click();
        layer.querySelector('[data-sh-action="import-preset"]').click();
        expect(document.querySelectorAll('dialog.wb-help-dialog, dialog.lw-pp-dialog').length).toBe(2);

        wb.close();
        wb = null;
        expect(document.querySelectorAll('dialog.wb-help-dialog, dialog.lw-pp-dialog')).toHaveLength(0);
    });

    test('Regression 6: backup exportJsonAsync bundles referenced Luker feature presets (never main preset or connection keys) and restores with select:false & conflict rename', async () => {
        const storage1 = createMemoryStorage();
        const { ctx: srcCtx } = makeMockCtx();
        srcCtx.extensionSettings.connectionManager.auxiliaryPreset = 'Shared Tool Preset';
        srcCtx.extensionSettings.memory_graph.extractPresetName = 'Mem Extract Preset';
        srcCtx.extensionSettings.orchestrator.llmNodePresetName = 'Director Custom';
        srcCtx.extensionSettings.workbench.ai = {
            default: { connection: 'SecretLocalRelay', preset: 'Shared Tool Preset' },
        };

        const srcPresets = {
            'My Private Main': { temperature: 1.3, prompts: [{ identifier: 'main', content: 'SECRET MAIN RP' }] },
            'Shared Tool Preset': { temperature: 0.4, openai_model: 'gpt-4o', proxy_password: 'sk-bak-leak', prompts: [{ identifier: 'main', content: 'tool body' }] },
            'Mem Extract Preset': { temperature: 0.2, custom_url: 'https://priv.internal/v1', prompts: [{ identifier: 'main', content: 'mem body' }] },
            'Director Custom': { temperature: 0.7, prompts: [{ identifier: 'main', content: 'dir body' }] },
        };
        srcCtx.getPresetManager = () => ({
            getSelectedPresetName: () => 'My Private Main',
            getAllPresets: () => Object.keys(srcPresets),
            getStoredPreset: () => ({ _summary: true }),
            ensurePresetHydrated: jest.fn(async (name) => JSON.parse(JSON.stringify(srcPresets[name] || null))),
        });

        const srcStore = createConfigBackupStore(storage1, { getContext: () => srcCtx });
        const snap = srcStore.createManual({ title: 'WithFeaturePresets' });
        const exported = await srcStore.exportJsonAsync(snap.id);

        // 严格脱敏：绝不泄露主聊天预设、密钥、私有 URL 和本地连接名
        expect(exported.json).not.toContain('My Private Main');
        expect(exported.json).not.toContain('SECRET MAIN RP');
        expect(exported.json).not.toContain('sk-bak-leak');
        expect(exported.json).not.toContain('priv.internal');
        expect(exported.json).not.toContain('SecretLocalRelay');

        const parsedDoc = JSON.parse(exported.json);
        expect(parsedDoc.payload.bindings).toBeUndefined();
        expect(parsedDoc.payload.auxiliaryPreset).toBe('Shared Tool Preset');
        expect(Object.keys(parsedDoc.payload.featurePresets || {}).sort()).toEqual([
            'Director Custom',
            'Mem Extract Preset',
            'Shared Tool Preset',
        ]);
        expect(parsedDoc.payload.extensions.workbench.ai).toEqual({ default: { preset: 'Shared Tool Preset' } });

        // 导入到目标机并应用：目标机已有不同内容的 Director Custom 与独立连接 KeepTargetConn
        const storage2 = createMemoryStorage();
        const { ctx: dstCtx } = makeMockCtx();
        dstCtx.extensionSettings.workbench.ai = { default: { connection: 'KeepTargetConn', preset: '' } };
        const dstPresets = {
            'Target Active Main': { temperature: 1.0, prompts: [{ identifier: 'main', content: 'target main' }] },
            'Director Custom': { name: 'Director Custom', temperature: 0.9, prompts: [{ identifier: 'main', content: 'EXISTING DIR' }] },
        };
        let activeMain = 'Target Active Main';
        const savePreset = jest.fn(async (name, body, opts) => {
            dstPresets[name] = JSON.parse(JSON.stringify(body));
            if (opts?.select !== false) activeMain = name;
        });
        dstCtx.getPresetManager = () => ({
            getSelectedPresetName: () => activeMain,
            getAllPresets: () => Object.keys(dstPresets),
            getStoredPreset: (n) => (dstPresets[n] ? JSON.parse(JSON.stringify(dstPresets[n])) : null),
            ensurePresetHydrated: async (n) => (dstPresets[n] ? JSON.parse(JSON.stringify(dstPresets[n])) : null),
            savePreset,
        });
        const cmApi = createConnectionManagerApi(dstCtx);
        const setAuxiliaryConfig = jest.spyOn(cmApi, 'setAuxiliaryConfig');
        dstCtx.getExtensionApi = (name) => (name === 'connection-manager' ? cmApi : null);

        const dstStore = createConfigBackupStore(storage2, { getContext: () => dstCtx });
        await dstStore.importJson(exported.json, { applyImmediately: true }, dstCtx);

        // 主聊天预设与本机连接名纹丝不动
        expect(activeMain).toBe('Target Active Main');
        expect(dstCtx.extensionSettings.workbench.ai.default.connection).toBe('KeepTargetConn');
        for (const call of savePreset.mock.calls) {
            expect(call[2]).toEqual({ select: false });
        }
        // 附带功能预设安全入库且撞名自动避让改名，模块预设绑定同步生效
        expect(dstPresets['Shared Tool Preset']).toBeTruthy();
        expect(dstPresets['Mem Extract Preset']).toBeTruthy();
        expect(dstPresets['Director Custom'].prompts[0].content).toBe('EXISTING DIR');
        expect(dstPresets['Director Custom (imported)'].prompts[0].content).toBe('dir body');
        expect(dstCtx.extensionSettings.memory_graph.extractPresetName).toBe('Mem Extract Preset');
        expect(dstCtx.extensionSettings.orchestrator.llmNodePresetName).toBe('Director Custom (imported)');
        expect(dstCtx.extensionSettings.connectionManager.auxiliaryPreset).toBe('Shared Tool Preset');
        expect(dstCtx.extensionSettings.workbench.ai.default.preset).toBe('Shared Tool Preset');
        expect(setAuxiliaryConfig).toHaveBeenCalledWith({ presetName: 'Shared Tool Preset' });
    });
});
