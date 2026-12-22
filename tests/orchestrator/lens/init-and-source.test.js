/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import './_mocks/luker-zh.js';
import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { attachWorkbench } from '../../_wb-ctx.js';

let currentListExtensions = ['orchestrator'];
let disabledExtensions = [];

jest.unstable_mockModule('../../../public/scripts/extensions/connection-manager/profile-resolver.js', () => ({
    getChatCompletionConnectionProfiles: () => [],
}));

jest.unstable_mockModule('../../../public/scripts/extensions/orchestrator/main.js', () => ({
    getSettings: () => globalThis.Luker.getContext().extensionSettings.orchestrator,
}));

const { createLukerSource } = await import('../../../public/scripts/extensions/orchestrator/lens/source-luker.js');
const { initOrchestraLens, openRunDock } = await import('../../../public/scripts/extensions/orchestrator/lens/index.js');
const { buildDiagnoseDraft, buildStatsDiagnoseDraft } = await import('../../../public/scripts/extensions/orchestrator/lens/app.js');
const { createOrchAskProvider, createOrchSuggestRuleProvider } = await import('../../../public/scripts/extensions/orchestrator/lens/providers.js');

function makeContext({ settings = {}, characters = [], chat = [] } = {}) {
    const workspaces = [];
    const askProviders = [];
    const suggestProviders = [];
    const attachDockMock = jest.fn();
    const openWorkbenchMock = jest.fn();

    const ctx = attachWorkbench({
        groupId: null,
        characterId: characters.length ? 0 : -1,
        characters,
        chat,
        chatId: 'chat_1',
        name2: characters[0]?.name || '',
        constants: { promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 }, wiPosition: { atDepth: 6 } },
        extensionSettings: {
            disabledExtensions,
            orchestrator: {
                enabled: true,
                executionMode: 'spec',
                activePresetIds: { spec: 'default' },
                presetLibraries: {
                    spec: {
                        default: {
                            name: 'Default',
                            spec: { stages: [{ id: 'distill', mode: 'serial', nodes: ['distiller'] }] },
                            presets: { distiller: { systemPrompt: 's', userPromptTemplate: 't' } },
                        },
                    },
                },
                ...settings,
            },
        },
        listExtensionNames: () => currentListExtensions,
        addLocaleData: () => {},
        translate: s => String(s ?? ''),
        getCurrentLocale: () => 'en',
        getExtensionApi: (name) => (name === 'orchestrator' ? { loadSkillInventory: async () => [], listExtensionTools: () => [] } : null),
        eventSource: { on() {}, removeListener() {} },
        eventTypes: {},
        saveSettingsDebounced: jest.fn(),
        workbench: {
            registerWorkspace: (def) => { workspaces.push(def); return () => {}; },
            registerAskProvider: (def) => { askProviders.push(def); return () => {}; },
            registerSuggestRuleProvider: (def) => { suggestProviders.push(def); return () => {}; },
            open: openWorkbenchMock,
        },
        runPanel: {
            attachDock: attachDockMock,
            openRunDock: jest.fn(),
            toggleRunDock: jest.fn(),
            getRunRecorder: () => ({
                history: () => [{
                    runId: 'run_fail',
                    source: 'orchestrator',
                    mode: 'spec',
                    status: 'error',
                    error: 'rate limited',
                    startedAt: 1000,
                    endedAt: 29000,
                    rounds: [],
                }],
                currents: () => [],
                subscribe: () => () => {},
            }),
        },
    });
    return { ctx, workspaces, askProviders, suggestProviders, attachDockMock, openWorkbenchMock };
}

beforeEach(() => {
    currentListExtensions = ['orchestrator'];
    disabledExtensions = [];
});

describe('orchestrator/lens/index.js & source-luker.js', () => {
    test('initOrchestraLens registers workspace, providers, and attaches dock', () => {
        const harness = makeContext();
        globalThis.Luker.getContext = () => harness.ctx;

        initOrchestraLens();

        expect(harness.workspaces.map(w => w.id)).toEqual(['orch']);
        expect(harness.askProviders.map(p => p.id)).toEqual(['orch']);
        expect(harness.suggestProviders.map(p => p.id)).toEqual(['orch']);
        expect(harness.attachDockMock).toHaveBeenCalledTimes(1);
        expect(harness.attachDockMock.mock.calls[0][1].source).toBe('orchestrator');

        // Diagnose from dock opens Workbench AI Assistant on orch workspace
        harness.attachDockMock.mock.calls[0][1].onDiagnose('orchestrator:run_fail');
        expect(harness.openWorkbenchMock).toHaveBeenCalledWith(expect.objectContaining({
            page: 'ask',
            ws: 'orch',
            draft: expect.stringContaining('orchestrator:run_fail'),
        }));
    });

    test('initOrchestraLens gates dock canDiagnose dynamically and falls back to workspace popup when Workbench is disabled', async () => {
        const harness = makeContext();
        const origGetExtensionApi = harness.ctx.getExtensionApi;
        harness.ctx.getExtensionApi = () => null;
        globalThis.Luker.getContext = () => harness.ctx;

        initOrchestraLens();

        expect(harness.attachDockMock).toHaveBeenCalledTimes(1);
        const dockOpts = harness.attachDockMock.mock.calls[0][1];
        expect(typeof dockOpts.onDiagnose).toBe('function');
        expect(dockOpts.canDiagnose()).toBe(false);

        dockOpts.onInspect('orchestrator:run_1');
        const popupEl = document.querySelector('.lw-ws-popup[data-workspace="orch"]');
        expect(popupEl).not.toBeNull();
        popupEl?.querySelector('.lw-ws-popup-close')?.click();

        await openRunDock({ ...harness.ctx, runPanel: null });
        const fallbackDockPopup = document.querySelector('.lw-ws-popup[data-workspace="orch"]');
        expect(fallbackDockPopup).not.toBeNull();
        fallbackDockPopup?.querySelector('.lw-ws-popup-close')?.click();

        // Hot-enabling Workbench makes diagnose available without re-initializing dock
        harness.ctx.getExtensionApi = origGetExtensionApi;
        expect(dockOpts.canDiagnose()).toBe(true);
        dockOpts.onDiagnose('orchestrator:run_fail');
        expect(harness.openWorkbenchMock).toHaveBeenCalledWith(expect.objectContaining({
            page: 'ask',
            ws: 'orch',
            draft: expect.stringContaining('/runtime/requests/index.jsonl'),
        }));

        const runDraft = buildDiagnoseDraft({
            runKey: 'orchestrator:run_fail',
            runView: { runId: 'run_fail', mode: 'spec', status: 'error', duration: 1200, error: 'boom', timeline: [] },
        });
        expect(runDraft).toContain('/settings/extensions/orchestrator.json');
        expect(runDraft).not.toContain('luker_orch_read_run');

        const statsDraft = buildStatsDiagnoseDraft({
            stats: { runs: 4, avgDuration: 2500, failedRuns: 1, agents: [{ agentId: 'distiller', avg: 2500, failed: 1 }] },
            mode: 'spec',
            focus: 'distiller',
        });
        expect(statsDraft).toContain('/runtime/requests/index.jsonl');
        expect(statsDraft).not.toContain('luker_orch_read_run');
    });

    test('source-luker load() invokes getRuntimePresetScope for lazy character card migration', async () => {
        const harness = makeContext({
            characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: { orchestrator: {} } } }],
        });
        const scopeSpy = jest.fn(() => 'global');
        const source = createLukerSource({
            getContext: () => harness.ctx,
            getRuntimePresetScope: scopeSpy,
        });

        await source.load();
        expect(scopeSpy).toHaveBeenCalledWith(harness.ctx, 'alice.png', 'spec');
    });

    test('source-luker load() surfaces getPreset and readAnchors failures instead of silent fallback', async () => {
        const harness = makeContext();
        const failingPresetSource = createLukerSource({
            getContext: () => harness.ctx,
            getPreset: () => { throw new Error('corrupt preset'); },
        });
        await expect(failingPresetSource.load()).rejects.toThrow('corrupt preset');

        const failingAnchorSource = createLukerSource({
            getContext: () => harness.ctx,
            getLoadedAnchorMap: () => { throw new Error('anchor storage broken'); },
        });
        await expect(failingAnchorSource.load()).rejects.toThrow('anchor storage broken');
    });

    test('source-luker load() maps chatIndex-keyed anchors to exact mesids even when earlier messages are hidden', async () => {
        const harness = makeContext({
            chat: [
                { is_user: false, is_system: true, mes: 'Greeting (hidden)' },
                { is_user: true, is_system: true, mes: 'Turn 1 (hidden)' },
                { is_user: false, is_system: false, mes: 'Reply 1' },
                { is_user: true, is_system: false, mes: 'Turn 2' },
            ],
        });
        const source = createLukerSource({
            getContext: () => harness.ctx,
            getLoadedAnchorMap: () => ({
                1: { anchorHash: 'h1', capsuleText: 'cap 1', stageOutputs: [] },
                3: { anchorHash: 'h2', capsuleText: 'cap 2', stageOutputs: [] },
            }),
        });
        const state = await source.load();
        expect(state.anchors.map(a => ({ floor: a.floor, capsuleText: a.capsuleText }))).toEqual([
            { floor: 3, capsuleText: 'cap 2' },
            { floor: 1, capsuleText: 'cap 1' },
        ]);
    });

    test('AskProvider and SuggestRuleProvider build snapshot and surface failed/slow run suggestions', async () => {
        const harness = makeContext();
        const ask = createOrchAskProvider(() => harness.ctx, { getSettings: () => harness.ctx.extensionSettings.orchestrator });
        const snap = await ask.getSnapshot(harness.ctx);
        expect(snap.enabled).toBe(true);
        expect(snap.lastRun.runId).toBe('run_fail');
        expect(snap.lastRun.duration).toBe(28000);
        expect(ask.overviewKey).toBe('Orchestration');
        expect(await ask.getOverview(harness.ctx)).toMatchObject({
            Enabled: true,
            Mode: 'spec',
            Scope: 'global',
        });
        const uninstalledAsk = createOrchAskProvider(() => ({ extensionSettings: {} }), {});
        expect(await uninstalledAsk.getSnapshot({ extensionSettings: {} })).toBeNull();

        const suggest = createOrchSuggestRuleProvider();
        const failedRule = suggest.rules.find(r => r.id === 'orch.failedRun');
        const slowRule = suggest.rules.find(r => r.id === 'orch.slowRun');
        expect(failedRule.check({ orch: snap })).toBeTruthy();
        expect(slowRule.check({ orch: snap })).toBeTruthy();
    });

    test('ORCHESTRATOR_SETTINGS_DEF omits single preset dropdown, syncs singleAgentModeEnabled, and leaves rpmLimit uncapped', async () => {
        const { registerStandardPlugins } = await import('../../workbench/_plugin-defs.js');
        const harness = makeContext({ settings: { enabled: true, executionMode: 'loop', singleAgentModeEnabled: false } });
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => harness.ctx };
        try {
            let orchDef = null;
            await registerStandardPlugins({
                registerSettings(def) {
                    if (def.id === 'orchestrator') orchDef = def;
                    return { unregister() {} };
                },
            }, { only: ['orchestrator'] });
            expect(orchDef).toBeTruthy();

            const allFields = orchDef.groups.flatMap(g => g.fields || []);
            expect(allFields.some(f => f.key === 'activePresetIds.single')).toBe(false);
            expect(allFields.some(f => f.key === 'activePresetIds.loop')).toBe(true);
            expect(allFields.some(f => f.key === 'singleAgentModeEnabled')).toBe(false);
            expect(allFields.find(f => f.key === 'rpmLimit')?.max).toBeUndefined();

            const singlePromptField = allFields.find(f => f.key === 'singleAgentSystemPrompt');
            expect(singlePromptField?.visibleWhen?.({ executionMode: 'single' })).toBe(true);
            expect(singlePromptField?.visibleWhen?.({ executionMode: 'loop', singleAgentModeEnabled: true })).toBe(false);

            orchDef.store.set('executionMode', 'single');
            expect(harness.ctx.extensionSettings.orchestrator.singleAgentModeEnabled).toBe(true);
            orchDef.store.set('executionMode', 'director');
            expect(harness.ctx.extensionSettings.orchestrator.singleAgentModeEnabled).toBe(false);
        } finally {
            globalThis.Luker = prevLuker;
        }
    });

    test('createLukerSource.searchRunStore resolves hyphenated search-tools extension API getRunStore', () => {
        const fakeRunStore = { subscribe: () => () => {}, getCurrentRun: () => null };
        const requestedNames = [];
        const harness = makeContext();
        const origGetExtensionApi = harness.ctx.getExtensionApi;
        harness.ctx.getExtensionApi = (name) => {
            requestedNames.push(name);
            if (name === 'search-tools') return { getRunStore: () => fakeRunStore };
            return origGetExtensionApi(name);
        };
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => harness.ctx };
        try {
            const source = createLukerSource();
            expect(source.searchRunStore()).toBe(fakeRunStore);
            expect(requestedNames).toContain('search-tools');
            expect(requestedNames).not.toContain('search_tools');
        } finally {
            globalThis.Luker = prevLuker;
        }
    });
});
