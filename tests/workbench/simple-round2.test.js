/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版第二轮回归：问问改动刷新后可撤回、AI 文字与卡片同源、超范围直说、自定义组合、
// 按角色卡记住方案、连接测试、方案失效自检、新账号默认方案（已有设置绝不改动）、首页状态条精简。

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
    ASK_UNDO_KIND,
    describeAskAction,
    executeAskActions,
    simpleStateSummary,
    undoAskActionData,
} from '../../public/scripts/extensions/workbench/model/ask-actions.js';
import { askSystemPrompt } from '../../public/scripts/extensions/workbench/model/ask.js';
import { createHistory } from '../../public/scripts/extensions/workbench/model/history.js';
import { captureConfigPayload, createConfigBackupStore } from '../../public/scripts/extensions/workbench/model/config-backups.js';
import {
    applySimplePresetBundle,
    checkSimpleSetupHealth,
    describeCustomCombo,
    matchSimplePresetBundle,
    nearestSimplePresetBundle,
} from '../../public/scripts/extensions/workbench/simple-presets.js';
import {
    SIMPLE_STATE_KEY,
    bindCurrentCard,
    isCardBound,
    probeFreshAccount,
    seedDefaultBundleIfFresh,
    syncCardProfileOnSwitch,
    unbindCurrentCard,
} from '../../public/scripts/extensions/workbench/model/simple-state.js';
import {
    classifyConnectionError,
    redactSecrets,
    testSimpleConnections,
} from '../../public/scripts/extensions/workbench/model/connection-test.js';
import { createWorkbenchRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { createLukerSource } from '../../public/scripts/extensions/workbench/source-luker.js';
import { mountWorkbench } from '../../public/scripts/extensions/workbench/app.js';
import { loadUpstreamSettingDefaults } from './_upstream-settings.js';
import { applyModule } from '../../public/scripts/extensions/workbench/model/modules.js';
import { defaultRegistry } from '../../public/scripts/extensions/workbench/registry.js';
import { registerStandardPlugins, servePluginApis, unregisterStandardPlugins } from './_plugin-defs.js';
import { serveConnectionManager } from './_cm-api.js';

const UPSTREAM = await loadUpstreamSettingDefaults();
const clone = (v) => JSON.parse(JSON.stringify(v));

function createMemoryStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
    };
}

function makeCtx(extra = {}) {
    const worldBooks = {
        LoreA: { entries: { 0: { uid: 10, key: ['castle'], comment: 'Castle Gate', content: 'Old stone gate', disable: true } } },
    };
    let regexScripts = [{ id: 'rx-1', scriptName: 'Strip StatusBar', findRegex: '/<status>/g', disabled: true }];
    let presetBody = {
        prompts: [{ identifier: 'cot-entry', name: 'Chain of Thought', content: 'Think' }],
        prompt_order: [{ character_id: 100001, order: [{ identifier: 'cot-entry', enabled: true }] }],
    };
    const ctx = {
        characterId: 0,
        characters: [
            { name: 'Alice', avatar: 'alice.png', data: {} },
            { name: 'Bob', avatar: 'bob.png', data: {} },
            { name: 'Cara', avatar: 'cara.png', data: {} },
        ],
        extensionSettings: {
            memory_graph: clone(UPSTREAM.memory_graph),
            orchestrator: { ...clone(UPSTREAM.orchestrator), chatOverrides: { 'char:alice.png:chat-1': { agenda: { enabled: true, planner: 'keep-me' } } } },
            search_tools: clone(UPSTREAM.search_tools),
            sd: clone(UPSTREAM.sd),
            workbench: { uiMode: 'simple', entryMode: 'topbar', ask: { allowEdits: true } },
            connectionManager: {
                selectedProfile: 'p-main',
                auxiliaryProfile: 'Flash-Helper',
                auxiliaryPreset: '',
                profiles: [
                    { id: 'p-main', mode: 'cc', name: 'Main-Claude', api: 'claude', model: 'claude-sonnet-4', 'secret-id': 'sec-1' },
                    { id: 'p-aux', mode: 'cc', name: 'Flash-Helper', api: 'custom', model: 'gemini-flash', 'secret-id': 'sec-2' },
                ],
            },
        },
        chatCompletionSettings: { function_calling: false, temp_openai: 0.9, openai_max_tokens: 1024 },
        saveSettingsDebounced: jest.fn(),
        eventTypes: { SETTINGS_UPDATED: 'settings_updated' },
        eventSource: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
        regex: {
            SCRIPT_TYPES: { GLOBAL: 0, SCOPED: 1, PRESET: 2 },
            getScriptsByType: () => regexScripts,
            saveScriptsByType: jest.fn(async (next) => { regexScripts = clone(next); }),
        },
        loadWorldInfo: jest.fn(async (book) => (worldBooks[book] === undefined ? null : clone(worldBooks[book]))),
        saveWorldInfo: jest.fn(async (book, data) => { worldBooks[book] = clone(data); }),
        presets: {
            getLive: () => ({ ref: { name: 'StoryPreset' }, body: clone(presetBody) }),
            getSelected: () => ({ name: 'StoryPreset' }),
            getStored: () => ({ body: clone(presetBody) }),
            save: jest.fn(async (_ref, body) => { presetBody = clone(body); return { ok: true }; }),
        },
        ...extra,
    };
    serveConnectionManager(servePluginApis(ctx));
    globalThis.Luker = { getContext: () => ctx };
    return {
        ctx,
        regex: () => regexScripts,
        world: () => worldBooks.LoreA.entries[0],
        preset: () => presetBody.prompt_order[0].order[0],
    };
}

async function flushAsync() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
}

afterEach(() => {
    delete globalThis.Luker;
    document.body.innerHTML = '';
});

let standardPlugins = null;
beforeEach(async () => {
    standardPlugins = await registerStandardPlugins(defaultRegistry);
});
afterEach(() => {
    unregisterStandardPlugins(standardPlugins);
});

describe('1. Ask changes stay undoable after a page reload (serializable undo data)', () => {
    test('records before-values as JSON, undoes every whitelisted kind from a fresh history instance, and keeps later edits', async () => {
        const { ctx, regex, world, preset } = makeCtx();
        const storage = createMemoryStorage();
        const handler = (data) => undoAskActionData(data, ctx);
        const history = createHistory(storage, { undoHandlers: { [ASK_UNDO_KIND]: handler } });

        const res = await executeAskActions([
            { kind: 'apply_bundle', bundle_id: 'long-story-memory' },
            { kind: 'set_feature_tier', feature: 'search-tools', tier: 'free-auto' },
            { kind: 'set_chat_option', key: 'temperature', num_value: 1.3 },
            { kind: 'set_chat_option', key: 'openai_max_tokens', num_value: 2048 },
            { kind: 'set_auxiliary_model', profile_name: 'Main-Claude' },
            { kind: 'toggle_regex', scope: 'global', script_id: 'rx-1', bool_value: true },
            { kind: 'toggle_world_entry', book: 'LoreA', uid: 10, bool_value: true, add_keys: ['gatehouse'] },
            { kind: 'toggle_preset_entry', identifier: 'cot-entry', bool_value: false },
        ], ctx);
        expect(res.undoKind).toBe(ASK_UNDO_KIND);
        // 记录本身可序列化（不含函数），并且只记录真正改动的路径
        expect(JSON.parse(JSON.stringify(res.undoData))).toEqual(res.undoData);
        // bundle + tier write plugin settings; chat options get their own records
        expect(res.undoData.records.map(r => r.type)).toEqual(['settings', 'settings', 'chat', 'chat', 'aux', 'regex', 'world', 'preset']);

        const id = history.record({ ws: 'memory', title: 't', lines: res.appliedLines, undoKind: res.undoKind, undoData: res.undoData });
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(true);
        expect(ctx.chatCompletionSettings.temp_openai).toBe(1.3);
        expect(ctx.chatCompletionSettings.temperature).toBeUndefined();

        // 模拟刷新：同一份存储重新创建改动记录，没有任何内存闭包
        const reloaded = createHistory(storage, { undoHandlers: { [ASK_UNDO_KIND]: handler } });
        expect(reloaded.canUndo(id)).toBe(true);
        // 没注册处理器的旧实例（旧版本页面）不能假装可撤回
        expect(createHistory(storage).canUndo(id)).toBe(false);

        // 应用后用户又手动改了温度：撤回时保留这项，其余全部恢复
        ctx.chatCompletionSettings.temp_openai = 0.5;
        const [first, second] = await Promise.all([reloaded.undo(id), reloaded.undo(id)]);
        expect(second).toBeNull(); // 防重入：并发第二次直接忽略
        expect(first.skipped).toBe(1);
        expect(ctx.chatCompletionSettings.temp_openai).toBe(0.5);
        expect(ctx.chatCompletionSettings.openai_max_tokens).toBe(1024);
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(false);
        expect(ctx.extensionSettings.memory_graph.updateEvery).toBe(UPSTREAM.memory_graph.updateEvery);
        expect(ctx.extensionSettings.memory_lens).toEqual({});
        expect(ctx.extensionSettings.search_tools.enabled).toBe(false);
        expect(ctx.chatCompletionSettings.function_calling).toBe(false);
        expect(ctx.extensionSettings.connectionManager.auxiliaryProfile).toBe('Flash-Helper');
        expect(regex()[0].disabled).toBe(true);
        expect(world().disable).toBe(true);
        expect(world().key).toEqual(['castle']);
        expect(preset().enabled).toBe(true);
        // 编排的单聊覆写从未被碰
        expect(ctx.extensionSettings.orchestrator.chatOverrides['char:alice.png:chat-1'].agenda.planner).toBe('keep-me');

        // 撤回状态持久化，再次刷新后不能重复撤回
        const reloaded2 = createHistory(storage, { undoHandlers: { [ASK_UNDO_KIND]: handler } });
        expect(reloaded2.canUndo(id)).toBe(false);
        await expect(reloaded2.undo(id)).rejects.toThrow();
    });

    test('history page and Ask card share the persisted undo: undo from Backups page after remount', async () => {
        const { ctx } = makeCtx();
        globalThis.Luker = { getContext: () => ctx };
        const storage = createMemoryStorage();
        const registry = createWorkbenchRegistry();
        // the plugins register with the Workbench's own registry, as in the app
        await registerStandardPlugins(registry);
        registry.setUiMode('simple', ctx);
        const source = {
            ...createLukerSource(registry),
            loadSnapshot: async () => ({ chat: { chatId: 'c', label: 'Alice', floors: 1 }, connection: 'Main-Claude', at: Date.now() }),
            historyStorage: () => storage,
            createSessions: () => null,
            listRequests: async () => [],
        };
        let wb = mountWorkbench({ source, registry, container: document.body });
        await flushAsync();
        // 通过「问问」同一条执行链写入（模拟上一页面会话）
        const res = await executeAskActions([{ kind: 'set_feature_tier', feature: 'memory-graph', tier: 'fine' }], ctx);
        createHistory(storage).record({ ws: 'memory', title: 'Fine memory', undoKind: res.undoKind, undoData: res.undoData });
        wb.close();
        await flushAsync();

        // 「刷新」后重新挂载
        wb = mountWorkbench({ source, registry, container: document.body });
        await flushAsync();
        const layer = document.querySelector('.wbench');
        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[2].click();
        await flushAsync();
        // 奶人版不显示高级版的筛选芯片，空态与说明不提 AI 迭代
        expect(layer.querySelector('.wb-hist-page .wb-filters')).toBeNull();
        const undoBtn = layer.querySelector('.wb-hist-sec .wb-hist-card button');
        expect(undoBtn).not.toBeNull();
        undoBtn.click();
        await flushAsync();
        expect(ctx.extensionSettings.memory_graph.enabled).toBe(false);
        expect(layer.querySelector('.wb-hist-item.is-undone')).not.toBeNull();
        wb.close();
    });
});

describe('2 & 3. AI text and the proposal card read the same state; out-of-scope requests are refused plainly', () => {
    test('overview tier summary uses the same matcher and labels as the card "before" value', async () => {
        const { ctx } = makeCtx();
        await applySimplePresetBundle('long-story-memory', ctx);
        const summary = simpleStateSummary(ctx);
        const card = describeAskAction({ kind: 'set_feature_tier', feature: 'memory-graph', tier: 'fine' }, ctx);
        expect(card.detail.startsWith(`${summary['Memory Graph']} →`)).toBe(true);
        const searchCard = describeAskAction({ kind: 'set_feature_tier', feature: 'search-tools', tier: 'free-auto' }, ctx);
        expect(searchCard.detail.startsWith(`${summary['Web Search']} →`)).toBe(true);
    });

    test('system prompts forbid restating current values and require saying "这个我改不了" for unsupported requests', () => {
        const editable = askSystemPrompt({ allowEdits: true });
        expect(editable).toContain('功能档位');
        expect(editable).toContain('不要复述');
        expect(editable).toContain('这个我改不了');
        expect(editable).toMatch(/更换聊天预设/);
        expect(editable).toMatch(/绝不能声称已经改好/);
        expect(editable).not.toContain('自动备份旧设置');
        const readonly = askSystemPrompt({ allowEdits: false });
        expect(readonly).toContain('我改不了');
    });
});

describe('4. Custom combination shows the closest preset and how many items changed', () => {
    test('manual tier switch keeps the nearest preset with a change count, shared with backup tags', async () => {
        const { ctx } = makeCtx();
        await applySimplePresetBundle('long-story-memory', ctx);
        expect(nearestSimplePresetBundle(ctx)).toEqual({ id: 'long-story-memory', exact: true, changed: 0 });
        await applyModule('search-tools', { tier: 'free-auto', ctx: ctx });
        expect(matchSimplePresetBundle(ctx)).toBe('');
        expect(nearestSimplePresetBundle(ctx)).toEqual({ id: 'long-story-memory', exact: false, changed: 1 });
        await applyModule('memory-graph', { tier: 'off', ctx: ctx });
        // 记忆关 + 免配搜 + 函数调用开 = 恰好是「联网查资料」
        expect(nearestSimplePresetBundle(ctx)).toEqual({ id: 'web-research', exact: true, changed: 0 });
        await applyModule('memory-graph', { tier: 'balanced', ctx: ctx });
        const near = nearestSimplePresetBundle(ctx);
        expect(near.exact).toBe(false);
        expect(near.changed).toBe(1);
        const combo = describeCustomCombo(ctx);
        expect(combo).toMatch(/1/);
        // a backup records the setup's label when it is taken and shows it as its first tag
        const backups = createConfigBackupStore(createMemoryStorage(), { getContext: () => ctx });
        backups.createManual({});
        expect(backups.list()[0].tags[0]).toBe(combo);
    });

    test('Simple Home outlines the nearest card with its change count; status bar only keeps connection + Test', async () => {
        const { ctx } = makeCtx();
        globalThis.Luker = { getContext: () => ctx };
        await applySimplePresetBundle('long-story-memory', ctx);
        await applyModule('search-tools', { tier: 'free-auto', ctx: ctx });
        const registry = createWorkbenchRegistry();
        // the plugins register with the Workbench's own registry, as in the app
        await registerStandardPlugins(registry);
        registry.setUiMode('simple', ctx);
        const source = {
            ...createLukerSource(registry),
            loadSnapshot: async () => ({ chat: { chatId: 'c', label: 'Alice', floors: 1 }, connection: 'Main-Claude', at: Date.now() }),
            historyStorage: () => createMemoryStorage(),
            createSessions: () => null,
            listRequests: async () => [],
        };
        const wb = mountWorkbench({ source, registry, container: document.body });
        await flushAsync();
        const layer = document.querySelector('.wbench');
        const near = layer.querySelector('.wb-sh-preset.is-near');
        expect(near?.dataset.preset).toBe('long-story-memory');
        expect(near?.dataset.changed).toBe('1');
        expect(layer.querySelector('[data-sh-combo]')).not.toBeNull();
        // 13：状态条只保留连接状态与测试按钮
        expect(layer.querySelector('[data-sh-action="quick-backup"]')).toBeNull();
        expect(layer.querySelector('[data-sh-action="go-ask"]')).toBeNull();
        expect(layer.querySelector('.wb-sh-status-bar [data-sh-action="test-connections"]')).not.toBeNull();
        wb.close();
    });
});

describe('7. Per-card setup memory (extension_settings + saveSettingsDebounced, never localStorage)', () => {
    test('bound cards switch their setup, unbound cards use the shared setup, chatOverrides untouched', async () => {
        const { ctx } = makeCtx();
        const setItem = jest.spyOn(Storage.prototype, 'setItem');
        await applySimplePresetBundle('pure-chat', ctx);

        // 在 Alice 上点「为这张卡记住」，随后把 Alice 改成「长剧情防遗忘」（改动跟着 Alice 走）
        ctx.characterId = 0;
        ctx.saveSettingsDebounced.mockClear();
        expect(bindCurrentCard(ctx)).toBe(true);
        expect(isCardBound(ctx)).toBe(true);
        expect(ctx.extensionSettings[SIMPLE_STATE_KEY].cardProfiles['alice.png'].capture).toBeTruthy();
        expect(ctx.saveSettingsDebounced).toHaveBeenCalled();
        await applySimplePresetBundle('long-story-memory', ctx);

        // 切到未绑定的 Bob：回到通用设置（绑定前的纯净聊天）
        ctx.characterId = 1;
        expect(await syncCardProfileOnSwitch(ctx)).toMatchObject({ switched: true, to: 'global' });
        expect(matchSimplePresetBundle(ctx)).toBe('pure-chat');
        // 在 Bob 上改成联网查资料，属于通用设置
        await applySimplePresetBundle('web-research', ctx);

        // 切回 Alice：恢复她记住的方案
        ctx.characterId = 0;
        expect(await syncCardProfileOnSwitch(ctx)).toMatchObject({ switched: true, to: 'card', name: 'Alice' });
        expect(matchSimplePresetBundle(ctx)).toBe('long-story-memory');
        // 在 Alice 上切档位，离开时会记回 Alice
        await applyModule('memory-graph', { tier: 'fine', ctx: ctx });

        // 切到另一张未绑定的卡：用的是刚才 Bob 上改过的通用设置
        ctx.characterId = 2;
        await syncCardProfileOnSwitch(ctx);
        expect(matchSimplePresetBundle(ctx)).toBe('web-research');
        // 同一张卡内换聊天不重复切换
        expect(await syncCardProfileOnSwitch(ctx)).toEqual({ switched: false });

        ctx.characterId = 0;
        await syncCardProfileOnSwitch(ctx);
        expect(ctx.extensionSettings.memory_graph.updateEvery).toBe(1);

        // 群聊不算角色卡
        ctx.groupId = 'g1';
        expect(await syncCardProfileOnSwitch(ctx)).toMatchObject({ switched: true, to: 'global' });
        delete ctx.groupId;
        await syncCardProfileOnSwitch(ctx);

        // 取消绑定：这张卡回到通用设置
        expect(await unbindCurrentCard(ctx)).toBe(true);
        expect(isCardBound(ctx)).toBe(false);
        expect(matchSimplePresetBundle(ctx)).toBe('web-research');

        expect(ctx.extensionSettings.orchestrator.chatOverrides['char:alice.png:chat-1']).toEqual({ agenda: { enabled: true, planner: 'keep-me' } });
        expect(setItem).not.toHaveBeenCalledWith(expect.stringContaining('workbench_simple'), expect.anything());
        setItem.mockRestore();
    });

    test('per-card state is not part of setup backups', () => {
        const { ctx } = makeCtx();
        bindCurrentCard(ctx);
        expect(JSON.stringify(captureConfigPayload(ctx))).not.toContain('cardProfiles');
    });
});

describe('9. Connection test sends one minimal request per connection and explains failures without leaking keys', () => {
    test('classifies common failures', () => {
        expect(classifyConnectionError(new Error('API request failed', { cause: new Error('Unauthorized 401: invalid api key sk-abcdefghijklmnop') })).code).toBe('auth');
        expect(classifyConnectionError(new Error('x', { cause: { status: 404, message: 'The model `gpt-9` does not exist' } })).code).toBe('model');
        expect(classifyConnectionError(Object.assign(new Error('aborted'), { name: 'AbortError' })).code).toBe('timeout');
        expect(classifyConnectionError(new Error('429 Too Many Requests')).code).toBe('rate');
        expect(classifyConnectionError(new TypeError('Failed to fetch')).code).toBe('network');
        const other = classifyConnectionError(new Error('weird failure with key sk-live-1234567890abcdef'));
        expect(other.code).toBe('other');
        expect(other.reason).not.toContain('1234567890abcdef');
        expect(redactSecrets('Bearer abc.def-ghi')).toBe('***');
    });

    test('pings main and helper through ConnectionManagerRequestService.sendRequest with tiny payloads', async () => {
        const { ctx } = makeCtx();
        const consoleSpy = jest.spyOn(console, 'error');
        ctx.ConnectionManagerRequestService = {
            sendRequest: jest.fn(async (profileId, prompt, maxTokens, custom) => {
                expect(Array.isArray(prompt)).toBe(true);
                expect(maxTokens).toBeLessThanOrEqual(64);
                expect(custom.includePreset).toBe(false);
                if (profileId === 'p-aux') throw new Error('API request failed', { cause: new Error('401 Unauthorized') });
                return { content: 'OK' };
            }),
        };
        const res = await testSimpleConnections(ctx);
        expect(res.main.ok).toBe(true);
        expect(res.aux).toMatchObject({ ok: false, code: 'auth' });
        expect(ctx.ConnectionManagerRequestService.sendRequest).toHaveBeenCalledTimes(2);
        expect(consoleSpy).not.toHaveBeenCalled();
        consoleSpy.mockRestore();

        ctx.extensionSettings.connectionManager.auxiliaryProfile = '';
        const follow = await testSimpleConnections(ctx);
        expect(follow.aux).toMatchObject({ ok: null, code: 'follow' });
    });
});

describe('10. Preset self-check against the real upstream setting structure', () => {
    test('all presets and modules pass on real upstream defaults', () => {
        const { ctx } = makeCtx();
        globalThis.Luker = { getContext: () => ctx };
        const health = checkSimpleSetupHealth(ctx);
        for (const id of Object.keys(health.modules)) expect(health.modules[id]).toEqual({ ok: true, missing: [] });
        for (const res of Object.values(health.bundles)) expect(res.ok).toBe(true);
    });

    test('a key renamed upstream is detected, the affected presets are blocked, and unaffected ones still work', async () => {
        const { ctx } = makeCtx();
        // 模拟上游把 updateEvery 改名
        ctx.extensionSettings.memory_graph.extractEveryTurns = ctx.extensionSettings.memory_graph.updateEvery;
        delete ctx.extensionSettings.memory_graph.updateEvery;
        // 以及把 provider 改成对象（类型不符）
        ctx.extensionSettings.search_tools.provider = { id: 'ddg' };
        globalThis.Luker = { getContext: () => ctx };
        const health = checkSimpleSetupHealth(ctx);
        expect(health.modules['memory-graph']).toEqual({ ok: false, missing: ['memory_graph.updateEvery'] });
        expect(health.modules['search-tools'].missing).toEqual(['search_tools.provider']);
        expect(health.bundles['long-story-memory'].ok).toBe(false);
        expect(health.bundles['all-in-director'].ok).toBe(false);
        expect(health.bundles['pure-chat'].ok).toBe(true);

        const before = clone(ctx.extensionSettings);
        await expect(executeAskActions([{ kind: 'apply_bundle', bundle_id: 'long-story-memory' }], ctx)).rejects.toThrow(/memory_graph\.updateEvery/);
        await expect(executeAskActions([{ kind: 'set_feature_tier', feature: 'memory-graph', tier: 'fine' }], ctx)).rejects.toThrow();
        expect(ctx.extensionSettings).toEqual(before);
        // 关闭不依赖这些字段，仍允许
        await expect(executeAskActions([{ kind: 'set_feature_tier', feature: 'memory-graph', tier: 'off' }], ctx)).resolves.toBeTruthy();
    });
});

describe('11. Back to recommended setup', () => {
    test('backs up first, applies Long Story Memory with clean defaults, and can be undone', async () => {
        const { ctx } = makeCtx();
        globalThis.Luker = { getContext: () => ctx };
        await applySimplePresetBundle('all-in-director', ctx);
        const storage = createMemoryStorage();
        const registry = createWorkbenchRegistry();
        // the plugins register with the Workbench's own registry, as in the app
        await registerStandardPlugins(registry);
        registry.setUiMode('simple', ctx);
        const source = {
            ...createLukerSource(registry),
            loadSnapshot: async () => ({ connection: 'Main-Claude', at: Date.now() }),
            historyStorage: () => storage,
            createSessions: () => null,
            listRequests: async () => [],
        };
        const wb = mountWorkbench({ source, registry, container: document.body });
        await flushAsync();
        const layer = document.querySelector('.wbench');
        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[2].click();
        await flushAsync();
        layer.querySelector('[data-bk-action="restore-recommended"]').click();
        await flushAsync();
        expect(matchSimplePresetBundle(ctx)).toBe('long-story-memory');
        expect(ctx.extensionSettings.orchestrator.enabled).toBe(false);
        expect(ctx.extensionSettings.search_tools.enabled).toBe(false);
        expect(layer.querySelectorAll('.wb-bk-item').length).toBeGreaterThanOrEqual(1);
        layer.querySelector('.wb-hist-sec .wb-hist-card button').click();
        await flushAsync();
        expect(matchSimplePresetBundle(ctx)).toBe('all-in-director');
        wb.close();
    });
});

describe('12. New account default preset (existing settings are never touched)', () => {
    test('only an account with none of the probe keys at load time gets Long Story Memory', async () => {
        // Luker 默认 settings.json 自带 sd 等键：不影响新账号判定
        const freshRaw = { sd: { interactive_mode: false }, regex: [], tts: {} };
        const probe = probeFreshAccount(freshRaw);
        expect(probe).toMatchObject({ ready: true, presentKeys: [] });

        const { ctx } = makeCtx();
        delete ctx.extensionSettings.workbench;
        // a new account has no connection profiles and no global regex scripts yet (checked at APP_READY)
        ctx.extensionSettings.connectionManager.profiles = [];
        ctx.regex.getScriptsByType = () => [];
        expect(await seedDefaultBundleIfFresh(ctx, probe)).toBe(true);
        expect(matchSimplePresetBundle(ctx)).toBe('long-story-memory');
        expect(ctx.extensionSettings[SIMPLE_STATE_KEY].seeded.bundleId).toBe('long-story-memory');
        // 只套用一次
        await applySimplePresetBundle('pure-chat', ctx);
        expect(await seedDefaultBundleIfFresh(ctx, probe)).toBe(false);
        expect(matchSimplePresetBundle(ctx)).toBe('pure-chat');
    });

    test.each(['memory_graph', 'orchestrator', 'search_tools', 'sd'])('an account that already has "%s" saved is left exactly as it was', async (key) => {
        const raw = { [key]: key === 'memory_graph' ? clone(UPSTREAM.memory_graph) : {} };
        const probe = probeFreshAccount(raw);
        expect(probe.ready).toBe(true);
        const { ctx } = makeCtx();
        await applySimplePresetBundle('pure-chat', ctx);
        ctx.saveSettingsDebounced.mockClear();
        const before = clone(ctx.extensionSettings);
        expect(await seedDefaultBundleIfFresh(ctx, probe)).toBe(false);
        expect(ctx.extensionSettings).toEqual(before);
        expect(ctx.saveSettingsDebounced).not.toHaveBeenCalled();
    });

    test('no probe (e.g. workbench mounted without startup sampling) never seeds', async () => {
        const { ctx } = makeCtx();
        const before = clone(ctx.extensionSettings);
        expect(await seedDefaultBundleIfFresh(ctx, null)).toBe(false);
        expect(ctx.extensionSettings).toEqual(before);
    });
});

describe('5. Simple mode hides advanced-only wording on the Ask page', () => {
    beforeEach(() => { localStorage.clear(); });

    test('no "Sent to the AI" details and no "show me before sending" toggle in simple mode', async () => {
        const { ctx } = makeCtx();
        globalThis.Luker = { getContext: () => ctx };
        const registry = createWorkbenchRegistry();
        // the plugins register with the Workbench's own registry, as in the app
        await registerStandardPlugins(registry);
        registry.setUiMode('simple', ctx);
        const sessions = new Map([['s1', { id: 's1', kind: 'ask', title: 'S', updatedAt: 1, turns: [
            { role: 'user', text: 'Q' },
            { role: 'ai', answer: 'A', at: 2, sent: 3200, reads: [] },
        ] }]]);
        const store = {
            list: async () => [...sessions.values()],
            get: async (id) => clone(sessions.get(id)),
            create: async (f) => ({ id: 'n', turns: [], ...f }),
            update: async (id, patch) => ({ ...sessions.get(id), ...patch }),
            remove: async () => {},
        };
        const source = {
            ...createLukerSource(registry),
            loadSnapshot: async () => ({ connection: 'Main-Claude', at: Date.now() }),
            historyStorage: () => createMemoryStorage(),
            createSessions: () => store,
            listRequests: async () => [],
        };
        const wb = mountWorkbench({ source, registry, container: document.body });
        await flushAsync();
        const layer = document.querySelector('.wbench');
        layer.querySelectorAll('[data-simple-nav="true"] .lw-seg-btn')[1].click();
        await flushAsync();
        const sel = layer.querySelector('select.wb-chat-hist');
        sel.value = 's1';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await flushAsync();
        expect(layer.querySelector('.wb-ask-page .wb-msg-ai')).not.toBeNull();
        expect(layer.querySelector('.wb-ask-page details.wb-sent')).toBeNull();
        expect(layer.querySelector('.wb-ask-page .wb-composer-opts .lw-check')).toBeNull();

        registry.setUiMode('advanced', ctx);
        await flushAsync();
        wb.close();
    });
});
