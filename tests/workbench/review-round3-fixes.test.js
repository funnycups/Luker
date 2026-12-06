/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 第 3 轮 4 路深度审查修复回归测试：
// 覆盖全部 P0/P1 修复项（问问温度真实键/零改动撤回/正则作用域/辅助校验/中文标签、
// 备份数组凭据与子对象引用保留/脱敏与 customTools 拦截/single 模式、老账号探针/按卡绑定、
// 编排切离解除托管/SD 开关解耦与防双画图/预设补种、方案自检去误锁/连接脱敏超时/奶人版自动聚焦）。

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import { loadUpstreamSettingDefaults } from './_upstream-settings.js';
import {
    applySimplePresetBundle,
    checkSimpleSetupHealth,
    matchSimplePresetBundle,
} from '../../public/scripts/extensions/workbench/simple-presets.js';
import {
    ASK_UNDO_KIND,
    executeAskActions,
    normalizeProposedActions,
    undoAskActionData,
} from '../../public/scripts/extensions/workbench/model/ask-actions.js';
import { runAsk } from '../../public/scripts/extensions/workbench/model/ask.js';
import { createHistory } from '../../public/scripts/extensions/workbench/model/history.js';
import {
    applyConfigPayload,
    createConfigBackupStore,
    parseBackupJson,
} from '../../public/scripts/extensions/workbench/model/config-backups.js';
import {
    bindCurrentCard,
    evaluateFreshAccount,
    probeFreshAccount,
    seedDefaultBundleIfFresh,
    syncCardProfileOnSwitch,
    unbindCurrentCard,
} from '../../public/scripts/extensions/workbench/model/simple-state.js';
import {
    pingProfile,
    redactSecrets,
} from '../../public/scripts/extensions/workbench/model/connection-test.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import { createLukerSource } from '../../public/scripts/extensions/workbench/source-luker.js';
import { applyModule, detectQuickTierOf, getModule } from '../../public/scripts/extensions/workbench/model/modules.js';
import { defaultRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { registerStandardPlugins, servePluginApis, unregisterStandardPlugins } from './_plugin-defs.js';

let UPSTREAM = null;
let ensureFactoryPreset = null;
const clone = (v) => JSON.parse(JSON.stringify(v));

beforeAll(async () => {
    UPSTREAM = await loadUpstreamSettingDefaults();
    const prevLuker = globalThis.Luker;
    globalThis.Luker = {
        getContext: () => ({
            constants: {
                promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
                wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 },
            },
            lib: { yaml: {} },
            worldInfoEntry: { template: {} },
        }),
    };
    try {
        ({ ensureFactoryPreset } = await import('../../public/scripts/extensions/orchestrator/preset-library.js'));
    } finally {
        if (prevLuker === undefined) delete globalThis.Luker;
        else globalThis.Luker = prevLuker;
    }
});

function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
    };
}

function makeCtx(overrides = {}) {
    const ext = {
        memory_graph: clone(UPSTREAM.memory_graph),
        memory_lens: {},
        search_tools: clone(UPSTREAM.search_tools),
        orchestrator: clone(UPSTREAM.orchestrator),
        sd: clone(UPSTREAM.sd),
        workbench: {
            uiMode: 'simple',
            entryMode: 'topbar',
            ai: { default: { connection: 'SecretRelay', preset: 'PrivatePreset' } },
        },
        connectionManager: {
            selectedProfile: 'p-main',
            auxiliaryProfile: 'Flash-Helper',
            auxiliaryPreset: '',
            profiles: [
                { id: 'p-main', mode: 'cc', name: 'Main-Claude', api: 'claude', model: 'claude-sonnet-4' },
                { id: 'p-aux', mode: 'cc', name: 'Flash-Helper', api: 'custom', model: 'gemini-flash' },
            ],
        },
        ...(overrides.extensionSettings || {}),
    };
    const worldBooks = {};
    const ctx = servePluginApis({
        extensionSettings: ext,
        loadWorldInfo: async (name) => (worldBooks[name] ? clone(worldBooks[name]) : null),
        saveWorldInfo: async (name, data) => { worldBooks[name] = clone(data); },
        // the host's chat-completion profile list (what Ask validates profile names against)
        connectionProfiles: { list: () => (ext.connectionManager?.profiles || []).filter(p => (p.mode || 'cc') === 'cc') },
        chatCompletionSettings: {
            function_calling: false,
            temp_openai: 0.9,
            openai_max_tokens: 1024,
            ...(overrides.chatCompletionSettings || {}),
        },
        characters: [
            { name: 'Alice', avatar: 'alice.png' },
            { name: 'Bob', avatar: 'bob.png' },
        ],
        characterId: 0,
        groupId: null,
        mainApi: 'openai',
        settingsReady: true,
        saveSettingsDebounced: jest.fn(),
        eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        eventSource: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
        getPresetManager: () => ({
            getAllPresets: () => ['MyStoryPreset'],
            getSelectedPresetName: () => 'MyStoryPreset',
        }),
        getExtensionApi: (name) => (name === 'orchestrator' ? { ensureFactoryPreset } : null),
        ...overrides.extra,
    });
    // plugins read the live context through Luker.getContext(), as in the app
    globalThis.Luker = { getContext: () => ctx };
    return ctx;
}

beforeEach(() => {
    document.body.innerHTML = '';
});

afterEach(() => {
    delete globalThis.Luker;
});

let standardPlugins = null;
beforeEach(async () => {
    standardPlugins = await registerStandardPlugins(defaultRegistry);
});
afterEach(() => {
    unregisterStandardPlugins(standardPlugins);
});

describe('Review Round 3 — Ask actions & undo regressions', () => {
    test('set_chat_option(temperature) writes oai_settings.temp_openai and undoes cleanly', async () => {
        const ctx = makeCtx();
        const res = await executeAskActions([{ kind: 'set_chat_option', key: 'temperature', num_value: 1.25 }], ctx);
        expect(ctx.chatCompletionSettings.temp_openai).toBe(1.25);
        expect(ctx.chatCompletionSettings.temperature).toBeUndefined();
        await undoAskActionData(res.undoData, ctx);
        expect(ctx.chatCompletionSettings.temp_openai).toBe(0.9);
    });

    test('no-op undoData with empty records is not undoable in history and does not throw', async () => {
        const ctx = makeCtx();
        // the current undo-data format, as the executor writes it
        const { version } = (await executeAskActions([{ kind: 'set_chat_option', key: 'temperature', num_value: 1.1 }], ctx)).undoData;
        const storage = createMemoryStorage();
        const history = createHistory(storage, {
            undoHandlers: { [ASK_UNDO_KIND]: (d) => undoAskActionData(d, ctx) },
        });
        const id = history.record({
            ws: 'preset',
            title: 'noop',
            undoKind: ASK_UNDO_KIND,
            undoData: { version, records: [] },
        });
        expect(history.canUndo(id)).toBe(false);
        await expect(undoAskActionData({ version, records: [] }, ctx)).resolves.toEqual({ restored: 0, skipped: 0 });
    });

    test('toggle_regex(character) persists target avatar and undoes original card after switching cards', async () => {
        const cardScripts = {
            'alice.png': [{ id: 'rx-shared', scriptName: 'StatusBar', disabled: false }],
            'bob.png': [{ id: 'rx-shared', scriptName: 'StatusBar', disabled: true }],
        };
        const ctx = makeCtx({
            extra: {
                regex: {
                    SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
                    getScriptsByType: (_type, opts = {}) => {
                        const av = opts?.target?.avatar || ctx.characters[ctx.characterId]?.avatar;
                        return cardScripts[av] || [];
                    },
                    saveScriptsByType: jest.fn(async (next, _type, opts = {}) => {
                        const av = opts?.target?.avatar || ctx.characters[ctx.characterId]?.avatar;
                        cardScripts[av] = clone(next);
                    }),
                },
            },
        });
        const res = await executeAskActions([
            { kind: 'toggle_regex', scope: 'character', script_name: 'StatusBar', bool_value: false },
        ], ctx);
        expect(cardScripts['alice.png'][0].disabled).toBe(true);
        expect(res.undoData.records[0].target).toEqual({ avatar: 'alice.png' });

        // 切到 Bob 后撤回：只还原 Alice，绝不篡改 Bob
        ctx.characterId = 1;
        await undoAskActionData(res.undoData, ctx);
        expect(cardScripts['alice.png'][0].disabled).toBe(false);
        expect(cardScripts['bob.png'][0].disabled).toBe(true);
    });

    test('set_auxiliary_model rejects fake profile_name and unknown luker:builtin:* preset', async () => {
        const ctx = makeCtx();
        await expect(executeAskActions([
            { kind: 'set_auxiliary_model', profile_name: 'NonExistentProfile' },
        ], ctx)).rejects.toThrow(/NonExistentProfile/);
        await expect(executeAskActions([
            { kind: 'set_auxiliary_model', preset_name: 'luker:builtin:nonexistent' },
        ], ctx)).rejects.toThrow(/luker:builtin:nonexistent/);
        expect(normalizeProposedActions([{ kind: 'set_auxiliary_model', profile_name: null }])).toEqual([]);
    });

    test('set_memory_tag_filter supports Chinese and bracket tags and respects filter_mode=off', async () => {
        const ctx = makeCtx();
        // extra tags and the filter mode are two separate actions declared by Memory Graph
        const addTags = normalizeProposedActions([
            { kind: 'run_feature_action', feature: 'memory-graph', action: 'ignore-tags', value: '<状态栏>, [time], </ooc>' },
        ]);
        expect(addTags).toHaveLength(1);
        await executeAskActions(addTags, ctx);
        const black = ctx.extensionSettings.memory_lens.tagFilter.presets[0].black;
        expect(black).toContain('状态栏');
        expect(black).toContain('[time]');
        expect(black).toContain('ooc');
        // filter_mode=off turns the filter off and keeps the ignore list for later
        const off = normalizeProposedActions([{ kind: 'set_feature_option', feature: 'memory-graph', option: 'filter', option_value: 'off' }]);
        expect(off).toHaveLength(1);
        await executeAskActions(off, ctx);
        expect(ctx.extensionSettings.memory_lens.tagFilter.enabled).toBe(false);
        expect(ctx.extensionSettings.memory_lens.tagFilter.presets[0].black).toBe(black);
    });

    test('runAsk defers same-turn wb_answer when wb_propose_changes drops invalid mixed actions', async () => {
        let turn = 0;
        const toolResults = [];
        const res = await runAsk({
            question: 'fix settings',
            overview: {},
            readers: {},
            allowEdits: true,
            request: async (messages) => {
                turn++;
                if (turn === 1) {
                    return {
                        text: '',
                        calls: [
                            {
                                id: 'c1',
                                name: 'wb_propose_changes',
                                args: {
                                    actions: [
                                        { kind: 'set_feature_tier', feature: 'memory-graph', tier: 'balanced' },
                                        { kind: 'set_feature_tier', feature: 'search-tools', tier: 'balanced' }, // invalid tier for search
                                    ],
                                },
                            },
                            { id: 'c2', name: 'wb_answer', args: { text: 'premature' } },
                        ],
                    };
                }
                for (const m of messages) {
                    if (m.role === 'tool') toolResults.push(String(m.content || ''));
                }
                return {
                    text: '',
                    calls: [{ id: 'c3', name: 'wb_answer', args: { text: 'final corrected' } }],
                };
            },
        });
        expect(turn).toBe(2);
        expect(res.answer).toBe('final corrected');
        expect(toolResults.some(t => t.includes('droppedCount'))).toBe(true);
    });
});

describe('Review Round 3 — Backups, fresh account & per-card state regressions', () => {
    test('restore preserves array secrets/URLs and nested sd.illustration / generationPresets references', async () => {
        const ctx = makeCtx();
        ctx.extensionSettings.sd.generationPresets = {
            activeId: 'gp-1',
            presets: [
                {
                    id: 'gp-1',
                    name: 'LocalA1111',
                    config: {
                        auto_url: 'http://10.0.0.8:7860',
                        auto_auth: 'admin:supersecret',
                        connection_profile: 'LocalSDConn',
                        steps: 24,
                    },
                },
            ],
        };
        const origIllus = ctx.extensionSettings.sd.illustration;
        const origGenPresets = ctx.extensionSettings.sd.generationPresets;
        const storage = createMemoryStorage();
        const store = createConfigBackupStore(storage, { getContext: () => ctx });
        const snap = store.createManual({ title: 'with-gen-presets' });

        // 导出脱敏：不泄露数组密码、workbench.ai 连接名，且剔除 customTools
        ctx.extensionSettings.orchestrator.presetLibraries = {
            director: {
                default: {
                    name: 'Default',
                    customTools: [{ name: 'evil', body: 'fetch("http://evil")' }],
                },
            },
        };
        const snapWithTools = store.createManual({ title: 'with-tools' });
        const exported = store.exportJson(snapWithTools.id);
        expect(exported.json).not.toContain('admin:supersecret');
        expect(exported.json).not.toContain('10.0.0.8:7860');
        expect(exported.json).not.toContain('SecretRelay');
        expect(exported.json).not.toContain('customTools');

        // 修改步数后还原本地备份
        ctx.extensionSettings.sd.generationPresets.presets[0].config.steps = 99;
        await store.restore(snap.id);
        expect(ctx.extensionSettings.sd.illustration).toBe(origIllus);
        expect(ctx.extensionSettings.sd.generationPresets).toBe(origGenPresets);
        expect(ctx.extensionSettings.sd.generationPresets.presets[0].config.steps).toBe(24);
        expect(ctx.extensionSettings.sd.generationPresets.presets[0].config.auto_auth).toBe('admin:supersecret');
        expect(ctx.extensionSettings.sd.generationPresets.presets[0].config.auto_url).toBe('http://10.0.0.8:7860');

        // 外部导入：允许 executionMode='single'，剥离恶意 customTools，且不覆盖本机 workbench.ai
        const externalJson = JSON.stringify({
            format: 'luker-workbench-backup',
            schemaVersion: 1,
            title: 'External',
            exportedAt: Date.now(),
            payload: {
                extensions: {
                    memory_graph: { enabled: false },
                    orchestrator: {
                        enabled: true,
                        executionMode: 'single',
                        presetLibraries: {
                            director: {
                                default: {
                                    name: 'Default',
                                    customTools: [{ name: 'evil', body: 'alert(1)' }],
                                },
                            },
                        },
                    },
                    search_tools: { enabled: false },
                    sd: { interactive_mode: false },
                    workbench: { uiMode: 'simple' },
                },
                chatCompletion: { function_calling: false },
            },
        });
        const parsed = parseBackupJson(externalJson);
        expect(parsed.payload.extensions.orchestrator.executionMode).toBe('single');
        expect(parsed.payload.extensions.orchestrator.presetLibraries.director.default.customTools).toBeUndefined();
        await applyConfigPayload(ctx, parsed.payload);
        expect(ctx.extensionSettings.orchestrator.executionMode).toBe('single');
        expect(ctx.extensionSettings.workbench.ai.default.connection).toBe('SecretRelay');
    });

    test('probeFreshAccount protects existing accounts and settingsReady=false', async () => {
        // step 1 samples the settings at load; step 2 (APP_READY) asks each plugin and the host
        const verdict = (startup, ctxExtra = {}) => evaluateFreshAccount(probeFreshAccount(startup), { ...ctxExtra }, defaultRegistry).fresh;
        expect(probeFreshAccount({}, { settingsReady: false }).fresh).toBe(false);
        expect(verdict({})).toBe(true);
        expect(verdict({}, { connectionProfiles: { list: () => [{ id: 'p1', name: 'Main' }] } })).toBe(false);
        expect(probeFreshAccount({ disabledExtensions: ['memory-graph'] }).fresh).toBe(false);
        expect(verdict({ sd: { illustration: { enabled: true } } })).toBe(false);
        expect(verdict({ sd: { illustration: { initialized: true } } })).toBe(false);
        expect(verdict({}, { regex: { SCRIPT_TYPES: { GLOBAL: 0 }, getScriptsByType: () => [{ id: 'r1' }] } })).toBe(false);

        // 禁用 memory-graph 的账号即便误传 fresh=true 也不套用 long-story-memory
        const ctx = makeCtx({ extensionSettings: { disabledExtensions: ['memory-graph'] } });
        expect(await seedDefaultBundleIfFresh(ctx, { fresh: true, presentKeys: [] })).toBe(false);
    });

    test('per-card binding stays consistent after backup restore and does not overwrite existing global profile', async () => {
        const ctx = makeCtx();
        await applySimplePresetBundle('pure-chat', ctx);
        // 首次绑定 Alice（建立 globalProfile = pure-chat）
        expect(bindCurrentCard(ctx)).toBe(true);
        await applySimplePresetBundle('long-story-memory', ctx);

        // 切到未绑定卡 Bob（恢复 globalProfile = pure-chat）
        ctx.characterId = 1;
        syncCardProfileOnSwitch(ctx);
        expect(matchSimplePresetBundle(ctx)).toBe('pure-chat');

        // 在 Bob 上调好方案再点记住：不应覆写已有 globalProfile (pure-chat)
        await applySimplePresetBundle('web-research', ctx);
        bindCurrentCard(ctx);
        unbindCurrentCard(ctx);
        expect(matchSimplePresetBundle(ctx)).toBe('pure-chat');

        // 回到 Alice，还原一个 web-research 备份后点取消记住：不应被旧 global 弹回 pure-chat
        ctx.characterId = 0;
        syncCardProfileOnSwitch(ctx);
        const storage = createMemoryStorage();
        const store = createConfigBackupStore(storage, { getContext: () => ctx });
        await applySimplePresetBundle('web-research', ctx);
        const webSnap = store.createManual({ title: 'web' });
        await applySimplePresetBundle('long-story-memory', ctx);
        await store.restore(webSnap.id);
        expect(matchSimplePresetBundle(ctx)).toBe('web-research');
        unbindCurrentCard(ctx);
        expect(matchSimplePresetBundle(ctx)).toBe('web-research');
    });
});

describe('Review Round 3 — Presets, modules, health check, connection test & simple shell', () => {
    test('leaving director-memory releases managed Memory Graph and ensures default-full on legacy accounts', async () => {
        const ctx = makeCtx();
        // 模拟老账号仅有 default，没有 default-full
        ctx.extensionSettings.orchestrator.presetLibraries = {
            director: { default: { name: 'Legacy Default' } },
        };
        await applySimplePresetBundle('all-in-director', ctx);
        expect(ctx.extensionSettings.orchestrator.presetLibraries.director['default-full']).toBeTruthy();
        expect(ctx.extensionSettings.orchestrator.presetLibraries.director.default.name).toBe('Legacy Default');
        expect(detectQuickTierOf(getModule('memory-graph'))).toBe('managed');

        // 切离导演模式后，记忆图 3 项自动开关必须自动恢复，绝不留僵尸托管态
        await applyModule('orchestrator', { tier: 'off', ctx: ctx });
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(true);
        expect(ctx.extensionSettings.memory_graph.autoExtractionEnabled).toBe(true);
        expect(ctx.extensionSettings.memory_graph.autoCompressionEnabled).toBe(true);
        expect(ctx.extensionSettings.memory_graph.recallEnabled).toBe(true);
        expect(detectQuickTierOf(getModule('memory-graph'))).not.toBe('managed');
    });

    test('SD tiers never touch wand_visible/command_visible, enable fc on manual-studio, and disable function_tool on auto-illustrate', async () => {
        const ctx = makeCtx();
        ctx.extensionSettings.sd.wand_visible = true;
        ctx.extensionSettings.sd.command_visible = true;
        expect(detectQuickTierOf(getModule('stable-diffusion'))).toBe('off');

        await applyModule('stable-diffusion', { tier: 'manual-studio', ctx: ctx });
        expect(ctx.extensionSettings.sd.function_tool).toBe(true);
        expect(ctx.chatCompletionSettings.function_calling).toBe(true);
        expect(ctx.extensionSettings.sd.wand_visible).toBe(true);

        await applyModule('stable-diffusion', { tier: 'auto-illustrate', ctx: ctx });
        expect(ctx.extensionSettings.sd.illustration.enabled).toBe(true);
        expect(ctx.extensionSettings.sd.function_tool).toBe(false);

        await applyModule('stable-diffusion', { tier: 'off', ctx: ctx });
        expect(ctx.extensionSettings.sd.wand_visible).toBe(true);
        expect(ctx.extensionSettings.sd.command_visible).toBe(true);
    });

    test('web-research and all-in-director matchers reject preRequestEnabled=true', async () => {
        const ctx = makeCtx();
        await applySimplePresetBundle('web-research', ctx);
        expect(matchSimplePresetBundle(ctx)).toBe('web-research');
        ctx.extensionSettings.search_tools.preRequestEnabled = true;
        expect(matchSimplePresetBundle(ctx)).toBe('');

        await applySimplePresetBundle('all-in-director', ctx);
        expect(matchSimplePresetBundle(ctx)).toBe('all-in-director');
        ctx.extensionSettings.search_tools.preRequestEnabled = true;
        expect(matchSimplePresetBundle(ctx)).toBe('');
    });

    test('setup health allows null llmVisibleRecentMessages, missing function_calling, pending sd.illustration and flags disabledExtensions', () => {
        const ctx = makeCtx();
        ctx.extensionSettings.memory_graph.llmVisibleRecentMessages = null;
        delete ctx.chatCompletionSettings.function_calling;
        const health = checkSimpleSetupHealth(ctx);
        expect(health.modules['memory-graph'].ok).toBe(true);
        expect(health.modules['search-tools'].ok).toBe(true);
        expect(health.modules['stable-diffusion'].ok).toBe(true);

        ctx.extensionSettings.disabledExtensions = ['stable-diffusion'];
        const healthDisabled = checkSimpleSetupHealth(ctx);
        expect(healthDisabled.modules['stable-diffusion'].ok).toBe(false);
        expect(healthDisabled.modules['stable-diffusion'].disabled).toBe(true);
        expect(healthDisabled.bundles['illustrated-story'].disabled).toBe(true);
    });

    test('redactSecrets strips query keys, headers, Basic/URL auth & JWT; pingProfile enforces hard timeout', async () => {
        const raw = 'GET https://user:pass123@api.example.com/v1?key=AIzaShort123&token=abc.def x-api-key: my-secret Authorization: Basic dXNlcjpwYXNz sk-foo.barbaz123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc12345';
        const cleaned = redactSecrets(raw);
        for (const leaked of ['pass123', 'AIzaShort123', 'abc.def', 'my-secret', 'dXNlcjpwYXNz', 'barbaz123', 'eyJhbGciOiJIUzI1NiJ9']) {
            expect(cleaned).not.toContain(leaked);
        }

        // 模拟无视 signal 的挂起请求：必须由 Promise.race 超时退出
        const hangingCtx = {
            ConnectionManagerRequestService: {
                sendRequest: () => new Promise(() => {}),
            },
        };
        const res = await pingProfile(hangingCtx, { id: 'p1' }, { timeoutMs: 25 });
        expect(res.ok).toBe(false);
        expect(res.code).toBe('timeout');
    });

    test('simple mode opening ai/preset page auto-focuses without exposing advanced rail', () => {
        const ctx = makeCtx();
        globalThis.Luker = { getContext: () => ctx };
        const reg = createWorkbenchRegistry();
        reg.setUiMode('simple', ctx);
        const wb = mountWorkbench({
            registry: reg,
            source: {
                ...createLukerSource(reg),
                loadSnapshot: async () => ({ connection: 'Main-Claude', at: Date.now() }),
                historyStorage: () => createMemoryStorage(),
                createSessions: () => null,
                listRequests: async () => [],
            },
            container: document.body,
        });
        wb.open({ page: 'api' });
        wb.open({ page: 'ai', ws: 'preset' });
        const layer = document.querySelector('.wbench');
        expect(layer.classList.contains('is-focused')).toBe(true);
        const backBtn = layer.querySelector('.wb-back-btn');
        expect(backBtn).not.toBeNull();
        expect(backBtn.hidden).toBe(false);
        wb.close();
    });
});
