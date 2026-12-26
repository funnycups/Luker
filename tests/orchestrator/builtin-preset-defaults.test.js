/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import {
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    clearBuiltinPresetCache,
} from '../../public/scripts/lib/builtin-presets.js';
import { registerLensSharedLocaleData } from '../../public/scripts/lens-shared/locale-data.js';
import { registerRunPanelLocaleData } from '../../public/scripts/run-panel/locale-data.js';
import { registerLocaleData as registerOrchLocaleData } from '../../public/scripts/extensions/orchestrator/i18n.js';
import { renderTemplateParts } from '../../public/scripts/lens-shared/behavior-summary.js';
import { attachWorkbench } from '../_wb-ctx.js';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';

let activeLocale = 'en';
const localeTables = { 'zh-cn': {}, 'zh-tw': {} };

function rebuildLocaleTables() {
    localeTables['zh-cn'] = {};
    localeTables['zh-tw'] = {};
    const collect = (loc, map) => {
        if (loc === 'zh-cn' || loc === 'zh-tw') {
            Object.assign(localeTables[loc], map);
        }
    };
    registerLensSharedLocaleData(collect);
    registerRunPanelLocaleData(collect);
    registerOrchLocaleData(collect);
}
rebuildLocaleTables();

const extensionSettingsMock = {
    orchestrator: {},
    workbench: { ai: {} },
};
let connectionProfilesList = [];
let openAiPresetsList = [];
let skillInventoryList = [];
const generateTaskCalls = [];
let generateTaskImpl = async () => ({ toolCalls: [], text: '', assistantText: '' });
let resolveByNameImpl = () => null;
const popupConfirmQueue = [];
const popupInputQueue = [];
const popupShownInstances = [];

const ctxState = attachWorkbench({
    groupId: null,
    characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
    characterId: 0,
    chat: [
        { is_user: true, mes: 'Alice, inspect the clocktower before midnight.' },
    ],
    chatId: 'chat-clocktower',
    getCurrentChatId: () => 'chat-clocktower',
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('unset'),
    },
    extensionSettings: extensionSettingsMock,
    saveSettings: async () => {},
    saveSettingsDebounced: () => {},
    writeExtensionField: async () => {},
    getExtensionApi: () => null,
    registerExtensionApi: () => {},
    resolveTaskAi: createTestResolveTaskAi(() => ctxState),
    eventSource: { on: () => {}, off: () => {}, emit: async () => {} },
    eventTypes: {},
    addLocaleData: () => {},
    getCurrentLocale: () => activeLocale,
    translate: (text) => (activeLocale === 'en' ? String(text ?? '') : (localeTables[activeLocale]?.[text] ?? String(text ?? ''))),
    createScopedI18n: (tables) => {
        const tr = (text, key = null) => {
            if (activeLocale === 'en') return String(text ?? '');
            const lookupKey = key || text;
            const own = tables?.[activeLocale] && Object.hasOwn(tables[activeLocale], lookupKey)
                ? tables[activeLocale][lookupKey]
                : '';
            if (own) return own;
            return localeTables[activeLocale]?.[lookupKey] ?? String(text ?? '');
        };
        return {
            t: (strings, ...values) => tr(strings.reduce((r, s, i) => r + s + (values[i] !== undefined ? `\${${i}}` : ''), ''))
                .replace(/\$\{(\d+)\}/g, (_, idx) => values[Number(idx)]),
            translate: tr,
            format: (template, ...values) => tr(String(template || '')).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? '')),
            has: (key) => Boolean(activeLocale !== 'en' && tables?.[activeLocale]?.[key]),
        };
    },
    connectionProfiles: {
        list: () => connectionProfilesList.map(p => ({ ...p })),
    },
    character: {
        presets: {
            list: (character) => {
                const raw = character?.data?.extensions?.luker?.chat_completion_preset;
                return Array.isArray(raw?.presets) ? raw.presets : [];
            },
            resolveByName: (character, name) => resolveByNameImpl(character, name),
        },
    },
    getPresetManager: (id) => {
        if (id !== 'openai') return null;
        return {
            getAllPresets: () => openAiPresetsList.slice(),
            findPreset: (name) => (openAiPresetsList.includes(name) ? { name } : null),
            savePreset: jest.fn(async (name) => {
                if (!openAiPresetsList.includes(name)) openAiPresetsList.push(name);
            }),
        };
    },
    skills: {
        list: async () => skillInventoryList.slice(),
    },
    resolveWorldInfoForMessages: async () => ({
        worldInfoBeforeEntries: [],
        worldInfoAfterEntries: [],
        worldInfoDepth: [],
        outletEntries: {},
        worldInfoExamples: [],
        anBefore: [],
        anAfter: [],
    }),
    isStreamingPresetEnabled: () => false,
    generateTask: async (opts) => {
        generateTaskCalls.push(opts);
        return await generateTaskImpl(opts);
    },
    workbench: {
        open: jest.fn(async () => ({ close: () => {} })),
    },
    runPanel: {
        getRunDockPrefs: () => ({ autoOpen: true, defaultSize: 'small' }),
        subscribeRunDockPrefs: () => () => {},
    },
    createMessageEditorHandle: () => ({
        update: async () => {},
        commit: async () => {},
        abort: async () => {},
        discard: async () => {},
        complete: Object.assign(Promise.resolve(), { _settled: false }),
        isSettled: () => false,
    }),
    lib: {
        yaml: { dump: (v) => JSON.stringify(v), load: (s) => JSON.parse(s) },
    },
});

globalThis.Luker = {
    getContext: () => ctxState,
};
globalThis.toastr = {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
};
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

class FakePopup {
    constructor(content, type, inputValue, options) {
        this.content = content;
        this.type = type;
        this.inputValue = inputValue;
        this.options = options;
        this._resolve = null;
        popupShownInstances.push(this);
    }

    async show() {
        return new Promise((resolve) => {
            this._resolve = resolve;
            if (typeof globalThis.__onFakePopupShow === 'function') {
                globalThis.__onFakePopupShow(this);
            } else {
                resolve(0);
            }
        });
    }

    async complete(result) {
        this._resolve?.(result);
    }
}
FakePopup.show = {
    input: async (_heading, _body, defaultValue) => (popupInputQueue.length ? popupInputQueue.shift() : defaultValue),
    confirm: async () => (popupConfirmQueue.length ? popupConfirmQueue.shift() : 1),
};
ctxState.Popup = FakePopup;
ctxState.POPUP_TYPE = { TEXT: 0, INPUT: 1, CONFIRM: 2, DISPLAY: 4 };
ctxState.POPUP_RESULT = { AFFIRMATIVE: 1, CANCELLED: 0, CUSTOM1: 1001, CUSTOM2: 1002 };

let resolverMod;
let agentResolutionMod;
let defaultsMod;
let directorRuntimeMod;
let directorToolsMod;
let specRuntimeMod;
let agendaRuntimeMod;
let loopRuntimeMod;
let collectUnembeddedMod;
let skillResMod;
let collectSkillsMod;
let summaryModelsMod;
let clearCurrentRun;

beforeAll(async () => {
    resolverMod = await import('../../public/scripts/extensions/orchestrator/agent-preset-resolver.js');
    agentResolutionMod = await import('../../public/scripts/extensions/orchestrator/agent-resolution.js');
    defaultsMod = await import('../../public/scripts/extensions/orchestrator/defaults.js');
    directorRuntimeMod = await import('../../public/scripts/extensions/orchestrator/director-runtime.js');
    directorToolsMod = await import('../../public/scripts/extensions/orchestrator/director-tools.js');
    specRuntimeMod = await import('../../public/scripts/extensions/orchestrator/spec-runtime.js');
    agendaRuntimeMod = await import('../../public/scripts/extensions/orchestrator/agenda-runtime.js');
    loopRuntimeMod = await import('../../public/scripts/extensions/orchestrator/loop-runtime.js');
    collectUnembeddedMod = await import('../../public/scripts/extensions/orchestrator/collect-unembedded-presets.js');
    skillResMod = await import('../../public/scripts/extensions/orchestrator/skill-resolution.js');
    collectSkillsMod = await import('../../public/scripts/extensions/orchestrator/collect-active-skills.js');
    summaryModelsMod = await import('../../public/scripts/extensions/orchestrator/lens/model/behavior-summary-models.js');
    await import('../../public/scripts/extensions/workbench/source-luker.js');
    ({ clearCurrentRun } = await import('../../public/scripts/extensions/orchestrator/run-state/store.js'));
});

beforeEach(() => {
    activeLocale = 'en';
    document.body.innerHTML = '';
    clearBuiltinPresetCache();
    clearCurrentRun();
    skillResMod.invalidateSkillInventory();
    extensionSettingsMock.orchestrator = {
        ...structuredClone(defaultsMod.defaultSettings),
        executionMode: 'spec',
        llmNodePresetName: '',
        includeWorldInfoWithPreset: true,
        nodeIterationMaxRounds: 4,
        reviewRerunMaxRounds: 0,
        maxRecentMessages: 14,
        toolCallRetryMax: 0,
    };
    extensionSettingsMock.workbench = { ai: {} };
    connectionProfilesList = [{ name: 'MainAPI', api: 'openai', model: 'gpt-4o' }];
    openAiPresetsList = ['UserAlpha', 'UserBeta'];
    skillInventoryList = [];
    generateTaskCalls.length = 0;
    generateTaskImpl = async () => ({ toolCalls: [], text: '', assistantText: '' });
    resolveByNameImpl = (character, name) => {
        const card = character?.data?.extensions?.luker?.chat_completion_preset?.presets || [];
        const cardHit = card.find(p => p.name === name);
        if (cardHit) return { name: cardHit.name, preset: cardHit.preset, origin: 'card' };
        if (openAiPresetsList.includes(name)) return { name, preset: { temperature: 0.7 }, origin: 'global' };
        return null;
    };
    ctxState.characters = [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }];
    ctxState.characterId = 0;
    ctxState.workbench.open.mockClear();
    popupConfirmQueue.length = 0;
    popupInputQueue.length = 0;
    popupShownInstances.length = 0;
    delete globalThis.__onFakePopupShow;
});

function renderSummaryText(model) {
    return (model.rows || [])
        .map(row => `${row.role}: ${renderTemplateParts(row.template, row.tokens).map(p => p.textContent).join('')}`)
        .join('\n');
}

describe('pure preset resolution & mode-aware defaults', () => {
    test('resolveCardFirstPresetName short-circuits luker:builtin:* and luker:current-preset without calling resolveByName', () => {
        const resolveByName = jest.fn(() => {
            throw new Error('resolveByName must not be called for built-in refs or sentinel');
        });
        const char = { avatar: 'alice.png' };

        expect(resolverMod.resolveCardFirstPresetName({
            explicitName: BUILTIN_PRESET_REFS.agentDirector,
            fallbackName: 'UserAlpha',
            character: char,
            resolveByName,
        })).toEqual({
            name: BUILTIN_PRESET_REFS.agentDirector,
            preset: null,
            origin: 'builtin',
        });

        expect(resolverMod.resolveCardFirstPresetName({
            explicitName: `  ${CURRENT_PRESET_SENTINEL}  `,
            fallbackName: 'UserAlpha',
            character: char,
            resolveByName,
        })).toEqual({
            name: CURRENT_PRESET_SENTINEL,
            preset: null,
            origin: 'current',
        });

        expect(resolverMod.resolveCardFirstPresetName({
            explicitName: '',
            fallbackName: BUILTIN_PRESET_REFS.pluginOnly,
            character: char,
            resolveByName,
        })).toEqual({
            name: BUILTIN_PRESET_REFS.pluginOnly,
            preset: null,
            origin: 'builtin',
        });

        expect(resolverMod.resolveCardFirstPresetName({
            explicitName: 'luker:builtin:future-unknown',
            fallbackName: '',
            character: char,
            resolveByName,
        })).toEqual({
            name: 'luker:builtin:future-unknown',
            preset: null,
            origin: null,
        });

        expect(resolveByName).not.toHaveBeenCalled();
    });

    test('mode-aware resolution maps empty global + empty agent to agent-director in director mode and plugin-only in spec/agenda/loop/single', () => {
        const resolveByName = jest.fn(resolveByNameImpl);
        const char = ctxState.characters[0];

        expect(resolverMod.resolveModeAwarePromptPreset({
            explicitName: '',
            fallbackName: '',
            mode: 'director',
            character: char,
            resolveByName,
        })).toEqual({
            name: BUILTIN_PRESET_REFS.agentDirector,
            preset: null,
            origin: 'builtin',
        });

        for (const mode of ['spec', 'agenda', 'loop', 'single']) {
            expect(resolverMod.resolveModeAwarePromptPreset({
                explicitName: '',
                fallbackName: '',
                mode,
                character: char,
                resolveByName,
            })).toEqual({
                name: BUILTIN_PRESET_REFS.pluginOnly,
                preset: null,
                origin: 'builtin',
            });
        }

        expect(resolverMod.resolveModeAwarePromptPreset({
            explicitName: CURRENT_PRESET_SENTINEL,
            fallbackName: 'UserAlpha',
            mode: 'director',
            character: char,
            resolveByName,
        })).toEqual({
            name: '',
            preset: null,
            origin: 'current',
        });

        openAiPresetsList.push('plugin-only');
        expect(resolverMod.resolveModeAwarePromptPreset({
            explicitName: 'plugin-only',
            fallbackName: '',
            mode: 'director',
            character: char,
            resolveByName,
        })).toEqual({
            name: 'plugin-only',
            preset: { temperature: 0.7 },
            origin: 'global',
        });
    });

    test('agent-resolution resolves mode-aware presets while stored defaultSettings stay empty strings', () => {
        expect(defaultsMod.defaultSettings.llmNodePresetName).toBe('');

        expect(agentResolutionMod.resolveOrchestrationAgentPromptPresetName(
            { executionMode: 'director', llmNodePresetName: '' },
            { promptPresetName: '' },
        )).toEqual({ name: BUILTIN_PRESET_REFS.agentDirector, preset: null, origin: 'builtin' });

        for (const mode of ['spec', 'agenda', 'loop', 'single']) {
            expect(agentResolutionMod.resolveOrchestrationAgentPromptPresetName(
                { executionMode: mode, llmNodePresetName: '' },
                { promptPresetName: '' },
            )).toEqual({ name: BUILTIN_PRESET_REFS.pluginOnly, preset: null, origin: 'builtin' });
        }

        expect(agentResolutionMod.resolveOrchestrationAgentPromptPresetName(
            { executionMode: 'director', llmNodePresetName: '' },
            { promptPresetName: CURRENT_PRESET_SENTINEL },
        )).toEqual({ name: '', preset: null, origin: 'current' });

        expect(agentResolutionMod.resolveOrchestrationAgentPromptPresetName(
            { executionMode: 'director', llmNodePresetName: BUILTIN_PRESET_REFS.pluginOnly },
            { promptPresetName: '' },
        )).toEqual({ name: BUILTIN_PRESET_REFS.pluginOnly, preset: null, origin: 'builtin' });

        // Falls back to ctx.extensionSettings.connectionManager.auxiliaryPreset even when connection-manager API is absent
        extensionSettingsMock.connectionManager = { auxiliaryPreset: 'GlobalAuxPreset' };
        try {
            expect(agentResolutionMod.resolveOrchestrationAgentPromptPresetName(
                { executionMode: 'director', llmNodePresetName: '' },
                { promptPresetName: '' },
            )).toEqual({ name: 'GlobalAuxPreset', preset: null, origin: null });

            expect(agentResolutionMod.resolveOrchestrationAgentPromptPresetName(
                { executionMode: 'director', llmNodePresetName: '' },
                { promptPresetName: '' },
                null,
                { role: 'main' },
            )).toEqual({ name: BUILTIN_PRESET_REFS.agentDirector, preset: null, origin: 'builtin' });
        } finally {
            delete extensionSettingsMock.connectionManager;
        }
    });
});

describe('runtime dispatchers resolve mode-aware built-ins and sentinel at runtime', () => {
    test('director-runtime and director-tools default empty presets to luker:builtin:agent-director and sentinel to ""', async () => {
        const handle = ctxState.createMessageEditorHandle();
        const streamMain = jest.fn(async () => ({
            assistantText: '',
            toolCalls: [{ id: 'tc-fin', name: 'finalize', args: {} }],
        }));
        extensionSettingsMock.orchestrator.executionMode = 'director';
        extensionSettingsMock.orchestrator.llmNodePresetName = '';

        await directorRuntimeMod.runMainAgentLoop({
            handle,
            profile: {
                mode: 'director',
                mainAgent: { systemPrompt: 'Direct.', promptPresetName: '', apiPresetName: '' },
                subAgents: [],
                tools: {},
                maxRounds: 2,
            },
            eventData: { abortSignal: new AbortController().signal },
            deps: {
                settings: extensionSettingsMock.orchestrator,
                generateTaskStreamForMainAgent: streamMain,
                generateTask: async () => ({ assistantText: 'sub done', toolCalls: [] }),
                executeLoopTool: async () => ({ ok: true }),
            },
        });
        expect(streamMain.mock.calls[0][0].llmPresetName).toBe(BUILTIN_PRESET_REFS.agentDirector);

        streamMain.mockClear();
        await directorRuntimeMod.runMainAgentLoop({
            handle,
            profile: {
                mode: 'director',
                mainAgent: { systemPrompt: 'Direct.', promptPresetName: CURRENT_PRESET_SENTINEL, apiPresetName: '' },
                subAgents: [],
                tools: {},
                maxRounds: 2,
            },
            eventData: { abortSignal: new AbortController().signal },
            deps: {
                settings: extensionSettingsMock.orchestrator,
                generateTaskStreamForMainAgent: streamMain,
                generateTask: async () => ({ assistantText: 'sub done', toolCalls: [] }),
                executeLoopTool: async () => ({ ok: true }),
            },
        });
        expect(streamMain.mock.calls[0][0].llmPresetName).toBe('');

        const subGenerate = jest.fn(async () => ({ assistantText: 'analyst report', toolCalls: [] }));
        const dispatcher = directorToolsMod.createSubagentDispatcher({
            subAgents: [
                { id: 'default_sub', description: 'd', systemPrompt: 'analyze', promptPresetName: '', apiPresetName: '' },
                { id: 'override_sub', description: 'd', systemPrompt: 'analyze', promptPresetName: BUILTIN_PRESET_REFS.pluginOnly, apiPresetName: '' },
            ],
            directorProfile: { mode: 'director', subAgents: [] },
            generateTask: subGenerate,
            handle,
            settings: extensionSettingsMock.orchestrator,
            getContentPayload: () => null,
            tools: {},
        });

        const h1 = await dispatcher.dispatch({ subagentId: 'default_sub', task: 'check lore' });
        const h2 = await dispatcher.dispatch({ subagentId: 'override_sub', task: 'check grammar' });
        const h3 = await dispatcher.dispatchInline({ systemPrompt: 'inline check', task: 'scan chat' });
        const h4 = await dispatcher.dispatchInline({ systemPrompt: 'inline current', task: 'scan', promptPresetName: CURRENT_PRESET_SENTINEL });
        await dispatcher.awaitAll([h1, h2, h3, h4]);

        expect(subGenerate.mock.calls.map(c => c[0].llmPresetName)).toEqual([
            BUILTIN_PRESET_REFS.agentDirector,
            BUILTIN_PRESET_REFS.pluginOnly,
            BUILTIN_PRESET_REFS.agentDirector,
            '',
        ]);
    });

    test('spec-runtime (including single mode), agenda-runtime, and loop-runtime default empty presets to luker:builtin:plugin-only', async () => {
        generateTaskImpl = async (opts) => {
            const firstTool = opts.tools?.[0]?.function?.name;
            if (firstTool === 'luker_orch_planner_step') {
                return { toolCalls: [{ id: 'p1', name: 'luker_orch_planner_step', args: { finalize: 'done' } }] };
            }
            if (firstTool === 'luker_orch_submit_result') {
                return { toolCalls: [{ id: 'r1', name: 'luker_orch_submit_result', args: { text: 'agenda guidance' } }] };
            }
            if (firstTool === 'finalize') {
                return { toolCalls: [{ id: 'l1', name: 'finalize', args: { capsule_text: 'loop guidance' } }] };
            }
            return {
                toolCalls: [{ id: 's1', name: firstTool || 'luker_orch_final_guidance', args: { text: 'guidance' } }],
            };
        };

        // single mode runs through runSpecOrchestration even if settings.executionMode is unset
        extensionSettingsMock.orchestrator.executionMode = 'single';
        await specRuntimeMod.runSpecOrchestration(ctxState, { type: 'normal', signal: new AbortController().signal }, ctxState.chat, {
            mode: 'single',
            spec: { stages: [{ id: 'single', mode: 'serial', nodes: [{ id: 'single_agent', preset: 'single_agent' }] }] },
            presets: { single_agent: { systemPrompt: 'Single sys.', userPromptTemplate: 'Go {{last_user}}', promptPresetName: '' } },
        });
        expect(generateTaskCalls.at(-1).llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);

        // spec mode explicitly overrides settings.executionMode === 'director' when run directly
        extensionSettingsMock.orchestrator.executionMode = 'director';
        generateTaskCalls.length = 0;
        await specRuntimeMod.runSpecOrchestration(ctxState, { type: 'normal', signal: new AbortController().signal }, ctxState.chat, {
            mode: 'spec',
            spec: { stages: [{ id: 's1', mode: 'serial', nodes: [{ id: 'n1', preset: 'p1' }] }] },
            presets: { p1: { systemPrompt: 'Worker.', userPromptTemplate: 'Work {{last_user}}', promptPresetName: '' } },
        });
        expect(generateTaskCalls[0].llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);

        // agenda mode planner + final agent
        generateTaskCalls.length = 0;
        await agendaRuntimeMod.runAgendaOrchestration(ctxState, { type: 'normal', signal: new AbortController().signal }, ctxState.chat, {
            mode: 'agenda',
            planner: { systemPrompt: 'Plan.', userPromptTemplate: 'User: {{last_user}}', promptPresetName: '' },
            agents: { writer: { systemPrompt: 'Write.', userPromptTemplate: 'Task', promptPresetName: CURRENT_PRESET_SENTINEL } },
            finalAgentId: 'writer',
            limits: { plannerMaxRounds: 2, maxConcurrentAgents: 1, maxTotalRuns: 2 },
        });
        expect(generateTaskCalls.map(c => c.llmPresetName)).toEqual([
            BUILTIN_PRESET_REFS.pluginOnly,
            '',
        ]);

        // loop-runtime defaultSendLlm path
        generateTaskCalls.length = 0;
        await loopRuntimeMod.runLoopOrchestration(ctxState, { signal: new AbortController().signal, coreChat: [] }, {
            mode: 'loop',
            apiPresetName: '',
            promptPresetName: '',
            system_prompt: 'Research loop.',
            tools: { finalize: true },
            max_rounds: 2,
            wall_clock_budget_ms: 10000,
        }, { settings: extensionSettingsMock.orchestrator });
        expect(generateTaskCalls[0].llmPresetName).toBe(BUILTIN_PRESET_REFS.pluginOnly);
    });
});

describe('guardrails ignore luker:builtin:* and luker:current-preset', () => {
    test('collectUnembeddedPresets returns [] for built-in refs and luker:current-preset while still flagging literal user copies', () => {
        const resolveByName = jest.fn(resolveByNameImpl);
        const char = ctxState.characters[0];

        expect(collectUnembeddedMod.collectUnembeddedPresets({
            mode: 'loop',
            promptPresetName: BUILTIN_PRESET_REFS.pluginOnly,
        }, char, resolveByName)).toEqual([]);

        expect(collectUnembeddedMod.collectUnembeddedPresets({
            mode: 'agenda',
            planner: { plannerPromptPresetName: CURRENT_PRESET_SENTINEL },
            agents: { a1: { promptPresetName: BUILTIN_PRESET_REFS.pluginOnly } },
        }, char, resolveByName)).toEqual([]);

        expect(collectUnembeddedMod.collectUnembeddedPresets({
            mode: 'director',
            mainAgent: { promptPresetName: BUILTIN_PRESET_REFS.agentDirector },
            subAgents: [{ id: 's1', promptPresetName: CURRENT_PRESET_SENTINEL }],
        }, char, resolveByName)).toEqual([]);

        expect(resolveByName).not.toHaveBeenCalled();

        openAiPresetsList.push('plugin-only');
        expect(collectUnembeddedMod.collectUnembeddedPresets({
            mode: 'loop',
            promptPresetName: 'plugin-only',
        }, char, resolveByName)).toEqual([
            { name: 'plugin-only', usages: ['loop root prompt preset'] },
        ]);
    });

    test('skill resolution and collectResolvedSkillsForOrchPreset skip preset skill lookup for built-in refs and sentinel', async () => {
        skillInventoryList = [
            { name: 'global-skill', description: 'g', scope: { kind: 'global' } },
            { name: 'builtin-clash', description: 'should not leak', scope: { kind: 'preset', name: BUILTIN_PRESET_REFS.pluginOnly } },
            { name: 'sentinel-clash', description: 'should not leak', scope: { kind: 'preset', name: CURRENT_PRESET_SENTINEL } },
            { name: 'user-skill', description: 'user preset', scope: { kind: 'preset', name: 'plugin-only' } },
            { name: 'orch-skill', description: 'orch preset', scope: { kind: 'orch-preset', mode: 'director', name: 'StoryDir' } },
        ];

        const builtinRt = skillResMod.buildSkillRuntimeContext(ctxState, { promptPresetName: BUILTIN_PRESET_REFS.agentDirector });
        const sentinelRt = skillResMod.buildSkillRuntimeContext(ctxState, { promptPresetName: CURRENT_PRESET_SENTINEL });
        const userCopyRt = skillResMod.buildSkillRuntimeContext(ctxState, { promptPresetName: 'plugin-only' });

        expect(builtinRt.presetName).toBeUndefined();
        expect(sentinelRt.presetName).toBeUndefined();
        expect(userCopyRt.presetName).toBe('plugin-only');

        const visibleForManualBuiltin = await skillResMod.resolveAgentVisibleSkills({
            modeProfile: { skills: { visible: ['*'], deny: [] } },
            agentConfig: null,
            runtimeContext: { presetName: BUILTIN_PRESET_REFS.pluginOnly },
        });
        expect(visibleForManualBuiltin.map(s => s.name)).toEqual(['global-skill']);

        const visibleForManualSentinel = await skillResMod.resolveAgentVisibleSkills({
            modeProfile: { skills: { visible: ['*'], deny: [] } },
            agentConfig: null,
            runtimeContext: { presetName: CURRENT_PRESET_SENTINEL },
        });
        expect(visibleForManualSentinel.map(s => s.name)).toEqual(['global-skill']);

        const exported = await collectSkillsMod.collectResolvedSkillsForOrchPreset({
            mode: 'director',
            name: 'StoryDir',
            profile: {
                skills: { visible: ['*'], deny: [] },
                mainAgent: { promptPresetName: BUILTIN_PRESET_REFS.agentDirector },
                subAgents: [{ id: 's1', promptPresetName: CURRENT_PRESET_SENTINEL }],
            },
        });

        const exportedNames = [...exported.values()].flatMap(group => group.names);
        expect(exportedNames).toEqual(expect.arrayContaining(['global-skill', 'orch-skill']));
        expect(exportedNames).not.toContain('builtin-clash');
        expect(exportedNames).not.toContain('sentinel-clash');
    });
});

describe('behavior summary models & Lens UI surfaces', () => {
    test('buildOrchDefaultModelSummary renders mode-aware built-in labels, warns only on missing user presets, and localizes to zh-CN', () => {
        const dirModel = summaryModelsMod.buildOrchDefaultModelSummary({
            mode: 'director',
            values: { llmNodeApiPresetName: '', llmNodePresetName: '', includeWorldInfoWithPreset: true },
            options: { connections: [], presets: ['UserAlpha'] },
        });
        expect(dirModel.tone).toBe('active');
        expect(dirModel.rows[0].tokens.llmNodePresetName).toEqual({
            field: 'llmNodePresetName',
            text: 'Default (Built-in agent-director)',
            tone: 'active',
        });
        expect(renderSummaryText(dirModel)).toContain('Default (Built-in agent-director)');

        for (const mode of ['spec', 'agenda', 'loop', 'single']) {
            const m = summaryModelsMod.buildOrchDefaultModelSummary({
                mode,
                values: { llmNodeApiPresetName: '', llmNodePresetName: '', includeWorldInfoWithPreset: true },
                options: { connections: [], presets: ['UserAlpha'] },
            });
            expect(m.tone).toBe('active');
            expect(m.rows[0].tokens.llmNodePresetName.text).toBe('Default (Built-in plugin-only)');
        }

        const sentinelModel = summaryModelsMod.buildOrchDefaultModelSummary({
            mode: 'director',
            values: { llmNodeApiPresetName: '', llmNodePresetName: CURRENT_PRESET_SENTINEL, includeWorldInfoWithPreset: true },
            options: { connections: [], presets: [] },
        });
        expect(sentinelModel.tone).toBe('active');
        expect(sentinelModel.rows[0].tokens.llmNodePresetName).toEqual({
            field: 'llmNodePresetName',
            text: 'Follow active main preset',
            tone: 'active',
        });

        const missingModel = summaryModelsMod.buildOrchDefaultModelSummary({
            mode: 'spec',
            values: { llmNodeApiPresetName: '', llmNodePresetName: 'DeletedUserPreset', includeWorldInfoWithPreset: true },
            options: { connections: [], presets: [] },
        });
        expect(missingModel.tone).toBe('warn');
        expect(missingModel.rows[0].tokens.llmNodePresetName.tone).toBe('warn');
        expect(missingModel.rows[0].tokens.llmNodePresetName.text).toContain('DeletedUserPreset');
        expect(missingModel.rows[0].tokens.llmNodePresetName.text).toContain('(missing)');
    });
});

describe('AI routing prompt data parity', () => {
    test('buildAgentPromptPresetRoutingPromptData exposes available_builtin_chat_completion_presets and current_preset_sentinel', () => {
        ctxState.characters = [{
            avatar: 'alice.png',
            name: 'Alice',
            data: {
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [{ name: 'CardOnly', preset: { temperature: 0.4 } }],
                        },
                    },
                },
            },
        }];
        openAiPresetsList = ['CardOnly', 'GlobalPortable'];

        const data = agentResolutionMod.buildAgentPromptPresetRoutingPromptData(ctxState, { llmNodePresetName: '' });
        expect(data.available_builtin_chat_completion_presets).toEqual([
            BUILTIN_PRESET_REFS.pluginOnly,
            BUILTIN_PRESET_REFS.agentDirector,
        ]);
        expect(data.current_preset_sentinel).toBe(CURRENT_PRESET_SENTINEL);
        expect(data.available_local_global_chat_completion_presets).toEqual(['GlobalPortable']);
        expect(data.available_card_bound_chat_completion_presets).toEqual(['CardOnly']);
        expect(data.empty_value_behavior).toContain(BUILTIN_PRESET_REFS.agentDirector);
        expect(data.empty_value_behavior).toContain(BUILTIN_PRESET_REFS.pluginOnly);
        expect(data.empty_value_behavior).toContain(CURRENT_PRESET_SENTINEL);
    });
});
