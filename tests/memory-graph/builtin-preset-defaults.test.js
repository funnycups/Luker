/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
    loadStateErrorsApi,
} from '../util/browser-module-context.js';
import {
    BUILTIN_PRESET_IDS,
    BUILTIN_PRESET_REFS,
    CURRENT_PRESET_SENTINEL,
    resolvePluginPresetRef,
} from '../../public/scripts/lib/builtin-presets.js';
import { registerLensSharedLocaleData } from '../../public/scripts/lens-shared/locale-data.js';
import { registerLocaleData as registerMgLocaleData } from '../../public/scripts/extensions/memory-graph/i18n.js';
import { renderTemplateParts } from '../../public/scripts/lens-shared/behavior-summary.js';
import {
    buildMgExtractionSectionModel,
    buildMgRecallSectionModel,
} from '../../public/scripts/extensions/memory-graph/lens/settings/behavior-summary-models.js';
import { createSettingsView } from '../../public/scripts/extensions/memory-graph/lens/settings/settings-view.js';
import { attachWorkbench } from '../_wb-ctx.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CORE_LOCALES = {
    'zh-cn': JSON.parse(fs.readFileSync(path.join(ROOT, 'public/locales/zh-cn.json'), 'utf8')),
    'zh-tw': JSON.parse(fs.readFileSync(path.join(ROOT, 'public/locales/zh-tw.json'), 'utf8')),
};

installDomReadyJQuery();
globalThis.window = globalThis.window || globalThis;
globalThis.toastr = {
    info: () => null,
    success: () => null,
    warning: () => null,
    error: () => null,
    clear: () => {},
};

const extensionSettingsMock = { memory_graph: {} };
const stateErrors = await loadStateErrorsApi();
const extensionRegistry = createExtensionRegistry();
let activeLocale = 'en';
const localeTables = { 'zh-cn': {}, 'zh-tw': {} };

function rebuildLocaleTables() {
    localeTables['zh-cn'] = { ...CORE_LOCALES['zh-cn'] };
    localeTables['zh-tw'] = { ...CORE_LOCALES['zh-tw'] };
    const collect = (loc, map) => {
        if (loc === 'zh-cn' || loc === 'zh-tw') {
            Object.assign(localeTables[loc], map);
        }
    };
    registerLensSharedLocaleData(collect);
    registerMgLocaleData(collect);
}
rebuildLocaleTables();

const generateTaskCalls = [];
let generateTaskImpl = async () => ({ toolCalls: [], text: '' });

const runtimeCtx = attachWorkbench({
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({
        is_group: false,
        avatar_url: 'alice.png',
        file_name: 'chat-builtin-preset',
    }),
    getCurrentChatId: () => 'chat-builtin-preset',
    chat: [
        { is_user: true, mes: 'Hello Alice, what happened at the lantern gate?' },
        { is_user: false, mes: 'Alice smiled and recalled the secret covenant at the lantern gate.' },
    ],
    characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
    characterId: 0,
    saveSettings: () => Promise.resolve({ ok: true, status: 'saved' }),
    saveSettingsDebounced: () => {},
    extensionSettings: extensionSettingsMock,
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
    worldInfoEntry: {
        template: () => ({}),
        setGlobalSelection: async () => false,
    },
    stateErrors,
    regex: { getScripts: () => [], saveScripts: () => {} },
    getExtensionApi: extensionRegistry.getExtensionApi,
    registerExtensionApi: extensionRegistry.registerExtensionApi,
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
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    eventTypes: {},
    presets: {
        builtins: {
            IDS: BUILTIN_PRESET_IDS,
            REFS: BUILTIN_PRESET_REFS,
            CURRENT_PRESET_SENTINEL,
            resolvePluginPreset: resolvePluginPresetRef,
        },
    },
    worldNames: [],
    createFloorState: async () => ({
        ready: async () => {},
        reset: async () => ({ ok: true }),
        get: async () => ({ ok: true, state: {} }),
    }),
    buildObjectPatchOperationsAsync: async () => [],
    getChatState: async () => ({ ok: true, state: null }),
    updateChatState: async () => ({ ok: true }),
    loadWorldInfo: async () => ({ entries: {} }),
    saveWorldInfo: async () => {},
    updateWorldInfoList: async () => {},
    resolveWorldInfoForMessages: async () => ({
        worldInfoBeforeEntries: [],
        worldInfoAfterEntries: [],
        worldInfoDepth: [],
        outletEntries: {},
        worldInfoExamples: [],
        anBefore: [],
        anAfter: [],
    }),
    connectionProfiles: {
        embedding: {
            getById: (id) => (id ? { id, source: 'openai', model: 'embed-model', secretId: 'sec-1' } : null),
        },
        rerank: { getById: () => null },
    },
    embeddingService: {
        query: async () => [],
        queryCollection: async () => [],
    },
    generateTask: async (opts) => {
        generateTaskCalls.push(opts);
        return await generateTaskImpl(opts);
    },
    workbench: {
        open: jest.fn(async () => ({ close: () => {} })),
    },
});

installBrowserModuleContext(runtimeCtx);

jest.unstable_mockModule('../../public/lib.js', async () => {
    const { default: lodash } = await import('lodash');
    return {
        lodash,
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
    };
});
jest.unstable_mockModule('../../public/scripts/request-compression.js', () => ({
    compressRequest: async (r) => r,
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    Popup: class { constructor() {} show() { return Promise.resolve(); } },
    POPUP_TYPE: { DISPLAY: 0, INPUT: 1, CONFIRM: 2 },
    POPUP_RESULT: { CANCELLED: 0, AFFIRMATIVE: 1 },
}));
jest.unstable_mockModule('../../public/scripts/st-context.js', () => ({
    getContext: () => runtimeCtx,
}));
jest.unstable_mockModule('../../public/script.js', () => ({
    event_types: {},
    eventSource: { on: () => {}, off: () => {}, emit: () => {} },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    resolveChatStateTarget: runtimeCtx.resolveChatStateTarget,
    saveSettings: () => Promise.resolve(),
    saveSettingsDebounced: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettingsMock,
    getContext: () => runtimeCtx,
    registerExtensionApi: () => {},
    UNSET_VALUE: runtimeCtx.constants.unset,
}));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({
    performFuzzySearch: () => [],
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    escapeHtml: (s) => String(s || ''),
}));
jest.unstable_mockModule('../../public/scripts/world-info.js', () => ({
    newWorldInfoEntryTemplate: () => ({}),
    setGlobalWorldInfoSelection: () => {},
    world_info_position: runtimeCtx.constants.wiPosition,
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    addLocaleData: () => {},
    translate: (k) => runtimeCtx.translate(k),
    getCurrentLocale: () => activeLocale,
    t: (k) => runtimeCtx.translate(k),
}));
jest.unstable_mockModule(
    '../../public/scripts/extensions/connection-manager/profile-resolver.js',
    () => ({ getChatCompletionConnectionProfiles: () => [] }),
);
jest.unstable_mockModule(
    '../../public/scripts/extensions/connection-manager/embed-rerank.js',
    () => ({
        renderProfileSelect: () => '',
        upsertEmbeddingProfile: () => {},
        upsertRerankProfile: () => {},
        getEmbeddingProfileById: () => null,
        getRerankProfileById: () => null,
    }),
);
jest.unstable_mockModule('../../public/scripts/embedding-service.js', () => ({
    EmbeddingService: class {},
}));

let mainMod;
let presetRefMod;
let sourceLukerMod;
let persistenceMod;
let overridesMod;
let advancedMod;

beforeAll(async () => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = () => {};
    }
    persistenceMod = await import('../../public/scripts/extensions/memory-graph/persistence.js');
    overridesMod = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
    advancedMod = await import('../../public/scripts/extensions/memory-graph/config-iteration/advanced-settings.js');
    presetRefMod = await import('../../public/scripts/extensions/memory-graph/preset-ref.js');
    mainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
    sourceLukerMod = await import('../../public/scripts/extensions/memory-graph/lens/source-luker.js');
});

beforeEach(() => {
    activeLocale = 'en';
    document.body.innerHTML = '';
    generateTaskCalls.length = 0;
    generateTaskImpl = async () => ({ toolCalls: [], text: '' });
    runtimeCtx.extensionSettings.workbench = { ai: {} };
    runtimeCtx.workbench.open.mockClear();
    persistenceMod.resetFloorStateInstance();
    extensionSettingsMock.memory_graph = {
        ...structuredClone(mainMod.defaultSettings),
        nodeTypeSchema: mainMod.getDefaultNodeTypeSchema(),
        extractBatchTurns: 1,
        extractContextTurns: 1,
        autoCompressionEnabled: false,
        recallMethod: 'llm',
        toolCallRetryMax: 0,
    };
    overridesMod.configure({
        MODULE_NAME: 'memory_graph',
        defaultSettings: mainMod.defaultSettings,
        normalizeNodeTypeSchema: mainMod.normalizeNodeTypeSchema,
        normalizeAdvancedSettings: advancedMod.normalizeAdvancedSettings,
        getSettings: () => extensionSettingsMock.memory_graph,
    });
});

function renderRowText(row) {
    return renderTemplateParts(row.template, row.tokens).map(p => p.textContent).join('');
}

describe('Memory Graph behavior summary built-in preset labels', () => {
    const baseOptions = {
        connections: ['MainAPI'],
        presets: ['DefaultPreset'],
        embeddingProfiles: [{ id: 'emb-1', name: 'Embed 1' }],
        rerankProfiles: [{ id: 'rr-1', name: 'Rerank 1' }],
        positions: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    };

    test('buildMgExtractionSectionModel maps empty to Default (Built-in plugin-only), sentinel to Follow active main preset, and warns only on missing user preset', () => {
        const defaultModel = buildMgExtractionSectionModel({
            values: { autoExtractionEnabled: true, autoCompressionEnabled: true, extractApiPresetName: '', extractPresetName: '' },
            advanced: { updateEvery: 2, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractIncludeWorldInfo: true, llmVisibleRecentMessages: 5 },
            options: baseOptions,
        });
        expect(defaultModel.rows[0].tokens.extractPresetName).toEqual({
            field: 'extractPresetName',
            text: 'Default (Built-in plugin-only)',
            tone: 'active',
        });
        expect(renderRowText(defaultModel.rows[0])).toContain('Default (Built-in plugin-only)');

        const currentModel = buildMgExtractionSectionModel({
            values: { autoExtractionEnabled: true, autoCompressionEnabled: true, extractApiPresetName: '', extractPresetName: CURRENT_PRESET_SENTINEL },
            advanced: { updateEvery: 2, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractIncludeWorldInfo: true, llmVisibleRecentMessages: 5 },
            options: baseOptions,
        });
        expect(currentModel.rows[0].tokens.extractPresetName).toEqual({
            field: 'extractPresetName',
            text: 'Follow active main preset',
            tone: 'active',
        });

        const builtinOverrideModel = buildMgExtractionSectionModel({
            values: { autoExtractionEnabled: true, autoCompressionEnabled: true, extractApiPresetName: '', extractPresetName: BUILTIN_PRESET_REFS.pluginOnly },
            advanced: { updateEvery: 2, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractIncludeWorldInfo: true, llmVisibleRecentMessages: 5 },
            options: baseOptions,
        });
        expect(builtinOverrideModel.rows[0].tokens.extractPresetName).toEqual({
            field: 'extractPresetName',
            text: 'Built-in · plugin-only',
            tone: 'active',
        });

        const missingModel = buildMgExtractionSectionModel({
            values: { autoExtractionEnabled: true, autoCompressionEnabled: true, extractApiPresetName: '', extractPresetName: 'DeletedPreset' },
            advanced: { updateEvery: 2, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractIncludeWorldInfo: true, llmVisibleRecentMessages: 5 },
            options: baseOptions,
        });
        expect(missingModel.rows[0].tokens.extractPresetName.tone).toBe('warn');
        expect(missingModel.rows[0].tokens.extractPresetName.text).toContain('DeletedPreset');
        expect(missingModel.rows[0].tokens.extractPresetName.text).toContain('(missing)');
    });

    test('buildMgRecallSectionModel reports built-in and sentinel states for both LLM recall and RAG query rewrite without false warn', () => {
        const llmDefault = buildMgRecallSectionModel({
            values: { recallEnabled: true, recallMethod: 'llm', recallApiPresetName: '', recallPresetName: '' },
            advanced: { persistentInjectionMaxSeqDistance: 0, recallIncludeWorldInfo: true },
            options: baseOptions,
        });
        expect(llmDefault.rows[1].tokens.recallPresetName).toEqual({
            field: 'recallPresetName',
            text: 'Default (Built-in plugin-only)',
            tone: 'active',
        });

        const llmCurrent = buildMgRecallSectionModel({
            values: { recallEnabled: true, recallMethod: 'llm', recallApiPresetName: '', recallPresetName: CURRENT_PRESET_SENTINEL },
            advanced: { persistentInjectionMaxSeqDistance: 0, recallIncludeWorldInfo: true },
            options: baseOptions,
        });
        expect(llmCurrent.rows[1].tokens.recallPresetName).toEqual({
            field: 'recallPresetName',
            text: 'Follow active main preset',
            tone: 'active',
        });

        const llmMissing = buildMgRecallSectionModel({
            values: { recallEnabled: true, recallMethod: 'llm', recallApiPresetName: '', recallPresetName: 'plugin-only' },
            advanced: { persistentInjectionMaxSeqDistance: 0, recallIncludeWorldInfo: true },
            options: baseOptions,
        });
        expect(llmMissing.rows[1].tokens.recallPresetName.tone).toBe('warn');

        const ragDefault = buildMgRecallSectionModel({
            values: {
                recallEnabled: true,
                recallMethod: 'rag',
                embeddingProfileId: 'emb-1',
                ragUseQueryRewrite: true,
                ragRewriteApiPresetName: 'MainAPI',
                ragRewriteLlmPresetName: '',
            },
            advanced: { persistentInjectionMaxSeqDistance: 0 },
            options: baseOptions,
        });
        expect(ragDefault.rows[1].tokens.ragRewriteLlmPresetName).toEqual({
            field: 'ragRewriteLlmPresetName',
            text: 'Default (Built-in plugin-only)',
            tone: 'active',
        });

        const ragCurrent = buildMgRecallSectionModel({
            values: {
                recallEnabled: true,
                recallMethod: 'rag',
                embeddingProfileId: 'emb-1',
                ragUseQueryRewrite: true,
                ragRewriteApiPresetName: 'MainAPI',
                ragRewriteLlmPresetName: CURRENT_PRESET_SENTINEL,
            },
            advanced: { persistentInjectionMaxSeqDistance: 0 },
            options: baseOptions,
        });
        expect(ragCurrent.rows[1].tokens.ragRewriteLlmPresetName).toEqual({
            field: 'ragRewriteLlmPresetName',
            text: 'Follow active main preset',
            tone: 'active',
        });

        const ragMissing = buildMgRecallSectionModel({
            values: {
                recallEnabled: true,
                recallMethod: 'rag',
                embeddingProfileId: 'emb-1',
                ragUseQueryRewrite: true,
                ragRewriteApiPresetName: 'MainAPI',
                ragRewriteLlmPresetName: 'MissingRewritePreset',
            },
            advanced: { persistentInjectionMaxSeqDistance: 0 },
            options: baseOptions,
        });
        expect(ragMissing.rows[1].tokens.ragRewriteLlmPresetName.tone).toBe('warn');
    });
});

describe('Memory Graph runtime preset resolution', () => {
    test('resolveMgPresetRef delegates to ctx.presets.builtins.resolvePluginPreset and maps empty, sentinel, and literal names', () => {
        const { resolveMgPresetRef } = presetRefMod;
        expect(resolveMgPresetRef(runtimeCtx, '')).toBe('luker:builtin:plugin-only');
        expect(resolveMgPresetRef(runtimeCtx, CURRENT_PRESET_SENTINEL)).toBe('');
        expect(resolveMgPresetRef(runtimeCtx, 'plugin-only')).toBe('plugin-only');
        expect(resolveMgPresetRef(runtimeCtx, BUILTIN_PRESET_REFS.pluginOnly)).toBe('luker:builtin:plugin-only');

        const customResolver = jest.fn(() => 'custom-result');
        expect(resolveMgPresetRef({ presets: { builtins: { resolvePluginPreset: customResolver } } }, 'abc')).toBe('custom-result');
        expect(customResolver).toHaveBeenCalledWith('abc', { defaultBuiltin: 'plugin-only' });
    });

    test('summarizeRollupWithLLM resolves extractPresetName across empty, sentinel, and literal preset names', async () => {
        generateTaskImpl = async () => ({
            toolCalls: [{ name: 'luker_rpg_summary', args: { summary: 'Synthesized event summary' } }],
            text: '',
        });
        const children = [{ id: 'ev_1', type: 'event', level: 'semantic', title: 'Gate', seqFrom: 1, seqTo: 1, fields: { summary: 'Gate opened' } }];
        const spec = { id: 'event', tableColumns: ['summary'], compression: { summarizeInstruction: 'Summarize concisely.' } };

        await mainMod.summarizeRollupWithLLM(runtimeCtx, { ...extensionSettingsMock.memory_graph, extractPresetName: '' }, spec, 'Summarize concisely.', children);
        await mainMod.summarizeRollupWithLLM(runtimeCtx, { ...extensionSettingsMock.memory_graph, extractPresetName: CURRENT_PRESET_SENTINEL }, spec, 'Summarize concisely.', children);
        await mainMod.summarizeRollupWithLLM(runtimeCtx, { ...extensionSettingsMock.memory_graph, extractPresetName: 'plugin-only' }, spec, 'Summarize concisely.', children);

        expect(generateTaskCalls.map(c => c.llmPresetName)).toEqual([
            'luker:builtin:plugin-only',
            '',
            'plugin-only',
        ]);
    });

    test('runExtractionForStore (oneshot and crawl) resolves extractPresetName', async () => {
        await mainMod.ensureMemoryStoreLoaded(runtimeCtx);

        generateTaskImpl = async (opts) => {
            const names = (opts.tools || []).map(t => t.function?.name);
            if (names.includes('luker_rpg_extract_crawl_done')) {
                return { toolCalls: [{ name: 'luker_rpg_extract_crawl_done', args: {} }], text: '' };
            }
            return {
                toolCalls: [
                    { name: 'luker_rpg_extract_event_create', args: { summary: 'Alice arrived at the lantern gate.', links: [], no_link_reason: 'Initial scene' } },
                    { name: 'luker_rpg_extract_done', args: {} },
                ],
                text: '',
            };
        };

        const oneshotStore = persistenceMod.createEmptyStore();
        extensionSettingsMock.memory_graph.extractMode = 'oneshot';
        extensionSettingsMock.memory_graph.extractPresetName = '';
        await mainMod.runExtractionForStore(runtimeCtx, oneshotStore, { force: true });

        const crawlStore = persistenceMod.createEmptyStore();
        crawlStore.nodes.n_1 = { id: 'n_1', type: 'character_sheet', level: 'semantic', title: 'Alice', seqFrom: 0, seqTo: 0, fields: { title: 'Alice', identity: 'Traveler' }, archived: false };
        extensionSettingsMock.memory_graph.extractMode = 'crawl';
        extensionSettingsMock.memory_graph.extractPresetName = CURRENT_PRESET_SENTINEL;
        await mainMod.runExtractionForStore(runtimeCtx, crawlStore, { force: true });

        expect(generateTaskCalls.map(c => c.llmPresetName)).toEqual([
            'luker:builtin:plugin-only',
            '',
            '',
        ]);
    });

    test('runRecallDebug (LLM recall and RAG query rewrite) resolves recallPresetName and ragRewriteLlmPresetName', async () => {
        const loaded = await mainMod.ensureMemoryStoreLoaded(runtimeCtx);
        loaded.nodes.n_1 = {
            id: 'n_1',
            type: 'location_state',
            level: 'semantic',
            title: 'Lantern Gate',
            seqFrom: 1,
            seqTo: 1,
            fields: { summary: 'Ancient gate', state: 'open' },
            archived: false,
        };
        loaded.coveredSeqTo = 1;

        let recallDrillMode = true;
        generateTaskImpl = async (opts) => {
            const names = (opts.tools || []).map(t => t.function?.name);
            if (names.includes('luker_rpg_recall_plan')) {
                if (recallDrillMode) {
                    recallDrillMode = false;
                    return {
                        toolCalls: [{
                            name: 'luker_rpg_recall_plan',
                            args: { action: 'drill', expand_plan: [{ seed_node_id: 'n_1', depth: 1 }], selected_node_ids: ['n_1'], reason: 'drill' },
                        }],
                        text: '',
                    };
                }
                return { toolCalls: [{ name: 'luker_rpg_recall_plan', args: { action: 'finalize', selected_node_ids: ['n_1'], reason: 'ok' } }], text: '' };
            }
            if (names.includes('luker_rpg_recall_finalize')) {
                return { toolCalls: [{ name: 'luker_rpg_recall_finalize', args: { selected_node_ids: ['n_1'], reason: 'ok' } }], text: '' };
            }
            if (names.includes('rewrite_recall_query')) {
                return { toolCalls: [{ name: 'rewrite_recall_query', args: { rewritten_query: 'lantern gate covenant' } }], text: '' };
            }
            return { toolCalls: [], text: '' };
        };

        extensionSettingsMock.memory_graph.recallMethod = 'llm';
        extensionSettingsMock.memory_graph.recallPresetName = '';
        await mainMod.runRecallDebug(runtimeCtx, 'Tell me about the gate');

        extensionSettingsMock.memory_graph.recallPresetName = CURRENT_PRESET_SENTINEL;
        await mainMod.runRecallDebug(runtimeCtx, 'Tell me about the gate');

        extensionSettingsMock.memory_graph.recallMethod = 'rag';
        extensionSettingsMock.memory_graph.embeddingProfileId = 'emb-1';
        extensionSettingsMock.memory_graph.ragUseQueryRewrite = true;
        extensionSettingsMock.memory_graph.ragRewriteApiPresetName = 'RewriteAPI';
        extensionSettingsMock.memory_graph.ragRewriteLlmPresetName = '';
        await mainMod.runRecallDebug(runtimeCtx, 'Tell me about the gate');

        extensionSettingsMock.memory_graph.ragRewriteLlmPresetName = CURRENT_PRESET_SENTINEL;
        await mainMod.runRecallDebug(runtimeCtx, 'Tell me about the gate');

        expect(generateTaskCalls.map(c => c.llmPresetName)).toEqual([
            'luker:builtin:plugin-only',
            'luker:builtin:plugin-only',
            '',
            'luker:builtin:plugin-only',
            '',
        ]);
    });

    test('diagnoseFilter in lens/source-luker resolves workbench memory -> default -> resolveTaskAi auxiliary across enabled and disabled Workbench', async () => {
        const source = sourceLukerMod.createLukerSource();
        generateTaskImpl = async () => ({
            toolCalls: [{ name: 'submit_filter', args: { body: 'bare', black: ['think'], white: [], reason: 'strip thoughts' } }],
            text: '',
        });

        const liveCtx = globalThis.Luker.getContext();
        let wbAssignment = null;
        let cmState = { auxiliaryProfile: 'AuxConn', auxiliaryPreset: 'AuxPreset' };
        const prevGetExtApi = liveCtx.getExtensionApi;
        const prevResolveTaskAi = liveCtx.resolveTaskAi;
        liveCtx.getExtensionApi = (name) => {
            if (name === 'workbench') {
                return wbAssignment ? { apiVersion: 1, getAiAssignment: () => wbAssignment } : null;
            }
            if (name === 'connection-manager') {
                return { getState: () => cmState };
            }
            return prevGetExtApi ? prevGetExtApi(name) : null;
        };
        const resolveCalls = [];
        liveCtx.resolveTaskAi = jest.fn((opts) => {
            resolveCalls.push(opts);
            const conn = opts.ownConnection || opts.fallbackConnection || cmState.auxiliaryProfile;
            const rawPre = opts.ownPreset || opts.fallbackPreset || cmState.auxiliaryPreset;
            return {
                apiPresetName: conn,
                llmPresetName: resolvePluginPresetRef(rawPre, { defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly }),
            };
        });

        try {
            wbAssignment = { connection: 'MemConn', preset: 'MemPreset', defaultConnection: 'SharedConn', defaultPreset: 'SharedPreset' };
            await source.ai.diagnoseFilter('<think>plan</think>Lantern gate opens.');

            wbAssignment = { connection: '', preset: '', defaultConnection: 'SharedConn', defaultPreset: 'SharedPreset' };
            await source.ai.diagnoseFilter('<think>plan</think>Lantern gate opens.');

            wbAssignment = null;
            await source.ai.diagnoseFilter('<think>plan</think>Lantern gate opens.');

            cmState = { auxiliaryProfile: '', auxiliaryPreset: '' };
            await source.ai.diagnoseFilter('<think>plan</think>Lantern gate opens.');
        } finally {
            liveCtx.getExtensionApi = prevGetExtApi;
            liveCtx.resolveTaskAi = prevResolveTaskAi;
        }

        expect(resolveCalls).toEqual([
            { role: 'auxiliary', ownConnection: 'MemConn', ownPreset: 'MemPreset', fallbackConnection: 'SharedConn', fallbackPreset: 'SharedPreset' },
            { role: 'auxiliary', ownConnection: '', ownPreset: '', fallbackConnection: 'SharedConn', fallbackPreset: 'SharedPreset' },
            { role: 'auxiliary', ownConnection: '', ownPreset: '', fallbackConnection: '', fallbackPreset: '' },
            { role: 'auxiliary', ownConnection: '', ownPreset: '', fallbackConnection: '', fallbackPreset: '' },
        ]);
        expect(generateTaskCalls.map(c => c.llmPresetName)).toEqual([
            'MemPreset',
            'SharedPreset',
            'AuxPreset',
            BUILTIN_PRESET_REFS.pluginOnly,
        ]);
    });
});

describe('Memory Graph settings view built-in preset UI', () => {
    test('renders built-in default + sentinel options, View built-in plugin-only action, and passes referencePreset on derive', () => {
        const setCalls = [];
        const snapshot = {
            values: {
                enabled: true,
                autoExtractionEnabled: true,
                autoCompressionEnabled: true,
                recallEnabled: true,
                recallMethod: 'llm',
                embeddingProfileId: '',
                rerankProfileId: '',
                ragUseRerank: false,
                ragUseQueryRewrite: false,
                vectorTopK: 20,
                hybridMaxResults: 15,
                ragDefaultPerTypeK: 3,
                ragRewriteApiPresetName: '',
                ragRewriteLlmPresetName: '',
                recallInjectPosition: 6,
                recallInjectDepth: 4,
                recallInjectRole: 0,
                recallApiPresetName: '',
                recallPresetName: CURRENT_PRESET_SENTINEL,
                extractApiPresetName: '',
                extractPresetName: '',
            },
            options: {
                connections: ['MainAPI'],
                presets: ['DefaultPreset'],
                embeddingProfiles: [],
                rerankProfiles: [],
                positions: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
                roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
                compressibleTypes: [{ id: 'event', label: 'Event' }],
            },
            advanced: {
                values: {
                    updateEvery: 2,
                    extractBatchTurns: 2,
                    extractContextTurns: 2,
                    extractExcludeRecentTurns: 0,
                    extractMode: 'oneshot',
                    extractCrawlMaxRounds: 3,
                    extractCrawlCandidateLimit: 40,
                    extractCrawlMaxReads: 12,
                    persistentInjectionMaxSeqDistance: 0,
                    extractIncludeWorldInfo: true,
                    recallIncludeWorldInfo: true,
                    recallMaxIterations: 3,
                    extractMaxContinuations: 3,
                    toolCallRetryMax: 2,
                    rpmLimit: 0,
                    recallQueryMessages: 2,
                    llmVisibleRecentMessages: 5,
                    extractConcurrent: false,
                    extractCrawlSystemPrompt: 'crawl',
                    extractTemplate: 'tmpl',
                    extractEdgeRules: 'edge',
                    recallRouteSystemPrompt: 'route',
                    recallFinalizeSystemPrompt: 'fin',
                    ragRewriteSystemPrompt: 'rw',
                    configIterSystemPrompt: 'cfg',
                    graphIterSystemPrompt: 'graph',
                },
                defaults: {},
                scope: 'global',
                hasAvatar: false,
                hasOverride: false,
                avatar: '',
                characterName: '',
            },
        };
        const source = {
            settings: {
                read: () => snapshot,
                set: (key, val) => {
                    setCalls.push([key, val]);
                    snapshot.values[key] = val;
                    return val;
                },
                subscribe: () => () => {},
            },
            ops: {
                status: () => 'Idle',
                onStatus: () => () => {},
                stats: () => ({ nodeCount: 1, edgeCount: 0, messageCount: 2, sourceMessageCount: 2, levelCount: { semantic: 1 } }),
                latestSeq: () => 1,
                rebuildRange: () => ({ latestSeq: 1, minFloor: 0, maxFloor: 1, assistantFloors: [1] }),
            },
        };
        const view = createSettingsView({ showToast: () => {} }, source);
        document.body.appendChild(view.el);
        view.render();

        const extractSelect = view.el.querySelector('[data-field-key="extractPresetName"] select');
        expect(extractSelect).toBeTruthy();
        expect(extractSelect.value).toBe('');
        const extractLabels = [...extractSelect.options].map(o => ({ value: o.value, label: o.textContent }));
        expect(extractLabels).toEqual([
            { value: '', label: 'Default (Built-in plugin-only)' },
            { value: CURRENT_PRESET_SENTINEL, label: 'Follow active main preset' },
            { value: 'DefaultPreset', label: 'DefaultPreset' },
        ]);

        const recallSelect = view.el.querySelector('[data-field-key="recallPresetName"] select');
        expect(recallSelect.value).toBe(CURRENT_PRESET_SENTINEL);
        expect([...recallSelect.options].some(o => o.textContent.includes('(missing)'))).toBe(false);

        const extractConnSelect = view.el.querySelector('[data-field-key="extractApiPresetName"] select');
        expect(extractConnSelect.options[0]?.textContent).toBe('Follow Background Helper API');

        expect(view.el.textContent).toContain('View built-in plugin-only');
        expect(view.el.textContent).not.toContain('Import example');
        expect(view.el.textContent).not.toContain('Re-import example');

        const deriveBtn = [...view.el.querySelectorAll('.ml-preset-actions button')]
            .find(btn => btn.textContent === 'Derive from an existing preset');
        expect(deriveBtn).toBeTruthy();
        deriveBtn.click();
        expect(runtimeCtx.workbench.open).toHaveBeenCalledWith({
            page: 'ai',
            ws: 'preset',
            launch: {
                presetMode: 'jailbreak-only',
                referencePreset: BUILTIN_PRESET_REFS.pluginOnly,
            },
        });
        expect(setCalls).toEqual([]);
        view.destroy();
    });

    test('renders localized View built-in plugin-only and selector labels in zh-cn and zh-tw', () => {
        activeLocale = 'zh-cn';
        const cnModel = buildMgExtractionSectionModel({
            values: { autoExtractionEnabled: true, autoCompressionEnabled: true, extractApiPresetName: '', extractPresetName: '' },
            advanced: { updateEvery: 2, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractIncludeWorldInfo: true, llmVisibleRecentMessages: 5 },
            options: { connections: [], presets: [] },
        });
        expect(cnModel.rows[0].tokens.extractPresetName).toEqual({
            field: 'extractPresetName',
            text: '默认（内置 plugin-only）',
            tone: 'active',
        });

        activeLocale = 'zh-tw';
        const twModel = buildMgExtractionSectionModel({
            values: { autoExtractionEnabled: true, autoCompressionEnabled: true, extractApiPresetName: '', extractPresetName: CURRENT_PRESET_SENTINEL },
            advanced: { updateEvery: 2, extractBatchTurns: 2, extractContextTurns: 2, extractExcludeRecentTurns: 0, extractIncludeWorldInfo: true, llmVisibleRecentMessages: 5 },
            options: { connections: [], presets: [] },
        });
        expect(twModel.rows[0].tokens.extractPresetName).toEqual({
            field: 'extractPresetName',
            text: '跟隨目前主預設',
            tone: 'active',
        });
    });
});
