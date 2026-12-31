import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
    loadStateErrorsApi,
} from '../util/browser-module-context.js';

const jqueryEnv = installDomReadyJQuery();

const extensionSettingsMock = { memory_graph: {} };
const toastrErrors = [];
const prevToastr = globalThis.toastr;
globalThis.toastr = {
    info: () => null,
    success: () => null,
    warning: () => null,
    error: (msg) => { toastrErrors.push(String(msg || '')); return null; },
    clear: () => {},
};

const stateErrors = await loadStateErrorsApi();
const extensionRegistry = createExtensionRegistry();
const eventListeners = new Map();
const realEventSource = {
    on(event, fn) {
        if (!eventListeners.has(event)) eventListeners.set(event, new Set());
        eventListeners.get(event).add(fn);
    },
    off(event, fn) {
        eventListeners.get(event)?.delete(fn);
    },
    removeListener(event, fn) {
        eventListeners.get(event)?.delete(fn);
    },
    async emit(event, ...args) {
        for (const fn of [...(eventListeners.get(event) || [])]) {
            await fn(...args);
        }
    },
};
const realEventTypes = {
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_BEFORE_WORLD_INFO_SCAN: 'generation_before_world_info_scan',
    GENERATION_AFTER_WORLD_INFO_SCAN: 'generation_after_world_info_scan',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_RECEIVED: 'message_received',
};
const baseLukerContext = {
    eventSource: realEventSource,
    eventTypes: realEventTypes,
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({
        is_group: false,
        avatar_url: 'avatar.png',
        file_name: 'chat-dedup',
    }),
    saveSettings: () => Promise.resolve(),
    saveSettingsDebounced: () => {},
    extensionSettings: extensionSettingsMock,
    download: () => {},
    getFileText: () => Promise.resolve(''),
    getStringHash: () => '',
    worldInfoEntry: {
        template: {},
        setGlobalSelection: () => {},
    },
    stateErrors,
    registerCardBindingSlot: () => {},
    regex: {
        SCRIPT_TYPES: {},
        placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
        getScripts: () => [],
        getScriptsByType: () => [],
        saveScripts: () => {},
        registerManagedRegexProvider: () => ({ setScripts: () => {}, clear: () => {}, unregister: () => {} }),
        registerRegexProvider: () => ({ refresh: () => {}, unregister: () => {} }),
    },
    getExtensionApi: extensionRegistry.getExtensionApi,
    registerExtensionApi: extensionRegistry.registerExtensionApi,
    resolveTaskAi: createTestResolveTaskAi(() => activeLukerContext),
    translate: (s) => String(s ?? ''),
    addLocaleData: () => {},
    getCurrentLocale: () => 'en-US',
    lib: {
        showdown: { Converter: class { makeHtml(t) { return String(t || ''); } } },
        DOMPurify: { sanitize: (h) => h },
    },
};

let activeLukerContext = baseLukerContext;
const browserEnv = installBrowserModuleContext(() => activeLukerContext);

afterAll(() => {
    browserEnv.restore();
    jqueryEnv.restore();
    if (prevToastr === undefined) {
        delete globalThis.toastr;
    } else {
        globalThis.toastr = prevToastr;
    }
});

let getMemoryGraphReadApi;
let formatNodeBrief;
let buildGraphNodeHints;
let runRebuildGraph;
let runRecallDebug;
let ensureMemoryStoreLoaded;
let getDefaultNodeTypeSchema;
let defaultSettings;
let normalizeNodeTypeSchema;
let normalizeAdvancedSettings;
let configureOverrides;
let resetFloorStateInstance;
let invalidateLatestRecallSnapshot;

beforeAll(async () => {
    const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
    resetFloorStateInstance = persistence.resetFloorStateInstance;
    const main = await import('../../public/scripts/extensions/memory-graph/main.js');
    for (const cb of jqueryEnv.readyCallbacks) {
        await cb();
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    const readApiMod = await import('../../public/scripts/extensions/memory-graph/read-api.js');
    const overrides = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
    const adv = await import('../../public/scripts/extensions/memory-graph/advanced-settings.js');
    getMemoryGraphReadApi = readApiMod.getMemoryGraphReadApi;
    formatNodeBrief = main.formatNodeBrief;
    buildGraphNodeHints = main.buildGraphNodeHints;
    runRebuildGraph = main.runRebuildGraph;
    runRecallDebug = main.runRecallDebug;
    ensureMemoryStoreLoaded = main.ensureMemoryStoreLoaded;
    getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
    defaultSettings = main.defaultSettings;
    normalizeNodeTypeSchema = main.normalizeNodeTypeSchema;
    normalizeAdvancedSettings = adv.normalizeAdvancedSettings;
    configureOverrides = overrides.configure;
    invalidateLatestRecallSnapshot = main.invalidateLatestRecallSnapshot;
});

function configureSettings(overrides = {}) {
    resetFloorStateInstance();
    invalidateLatestRecallSnapshot?.();
    toastrErrors.length = 0;
    extensionSettingsMock.memory_graph = {
        ...structuredClone(defaultSettings),
        nodeTypeSchema: getDefaultNodeTypeSchema(),
        extractBatchTurns: 1,
        extractContextTurns: 1,
        autoCompressionEnabled: false,
        recallMethod: 'llm',
        toolCallRetryMax: 0,
        ...overrides,
    };
    configureOverrides({
        MODULE_NAME: 'memory_graph',
        defaultSettings,
        normalizeNodeTypeSchema,
        normalizeAdvancedSettings,
        getSettings: () => extensionSettingsMock.memory_graph,
    });
    return extensionSettingsMock.memory_graph;
}

describe('buildLlmFriendlyNodeProjection field deduplication', () => {
    test('event leaf and rollup do not duplicate summary into key_values or row_values', () => {
        const settings = configureSettings();
        const schema = settings.nodeTypeSchema;
        const summary = 'Day 1 at Harbor: Elena warned the party about the storm.';
        const leaf = {
            id: 'evt_1',
            level: 'semantic',
            type: 'event',
            title: 'Harbor warning',
            fields: { summary },
            seqTo: 1,
            childrenIds: [],
            semanticDepth: 0,
            archived: false,
        };
        const rollup = {
            id: 'evt_r1',
            level: 'semantic',
            type: 'event',
            title: 'Arc 1 rollup',
            fields: { summary: 'Consolidated arc summary.' },
            seqTo: 5,
            childrenIds: ['evt_1'],
            semanticDepth: 1,
            semanticRollup: true,
            archived: false,
        };
        const store = { nodes: { evt_1: leaf, evt_r1: rollup }, edges: [], seqCounter: 5 };

        const leafBrief = formatNodeBrief(leaf, settings);
        expect(leafBrief.summary).toBe(summary);
        expect(leafBrief.key_values).toEqual({});
        expect(leafBrief.row_values).toEqual({});

        const rollupBrief = formatNodeBrief(rollup, settings);
        expect(rollupBrief.summary).toBe('Consolidated arc summary.');
        expect(rollupBrief.key_values).toEqual({});
        expect(rollupBrief.row_values).toEqual({});

        const hints = buildGraphNodeHints(store, schema, 0, { scope: 'full' });
        const leafHint = hints.find(row => row.id === 'evt_1');
        expect(leafHint.summary).toBe(summary);
        expect(leafHint.key_values).toEqual({});
        expect(leafHint.row_values).toEqual({});

        const apiBrief = getMemoryGraphReadApi(store, {}).getNodeBrief('evt_r1', { includeEdgeSummary: false });
        expect(apiBrief.summary).toBe('Consolidated arc summary.');
        expect(apiBrief.key_values).toEqual({});
        expect(apiBrief.row_values).toEqual({});
    });

    test('character_sheet and thread project primary keys into key_values and remaining columns into row_values without overlap', () => {
        const settings = configureSettings();
        const character = {
            id: 'char_1',
            level: 'semantic',
            type: 'character_sheet',
            title: 'Elena',
            fields: {
                title: 'Elena',
                aliases: 'Keeper',
                traits: 'calm, vigilant',
                identity: 'Lighthouse keeper',
            },
            seqTo: 2,
            childrenIds: [],
            archived: false,
        };
        const thread = {
            id: 'thr_1',
            level: 'semantic',
            type: 'thread',
            title: 'Signal lamp',
            fields: {
                title: 'Signal lamp',
                status: 'active',
                note: 'Must be lit before the equinox.',
            },
            seqTo: 2,
            childrenIds: [],
            archived: false,
        };

        const charBrief = formatNodeBrief(character, settings);
        expect(charBrief.title).toBe('Elena');
        expect(charBrief.key_values).toEqual({ title: 'Elena', aliases: 'Keeper' });
        expect(charBrief.row_values).toEqual({ traits: 'calm, vigilant', identity: 'Lighthouse keeper' });

        const threadBrief = formatNodeBrief(thread, settings);
        expect(threadBrief.title).toBe('Signal lamp');
        expect(threadBrief.key_values).toEqual({ title: 'Signal lamp' });
        expect(threadBrief.row_values).toEqual({ status: 'active', note: 'Must be lit before the equinox.' });
    });

    test('custom schema without primaryKeyColumns omits top-level title and summary from row_values', () => {
        const customSchema = [
            {
                id: 'dossier',
                label: 'Dossier',
                tableName: 'dossier_table',
                tableColumns: ['title', 'summary', 'detail'],
                requiredColumns: ['title', 'summary', 'detail'],
                primaryKeyColumns: [],
                forceUpdate: false,
                alwaysInject: false,
                editable: true,
                compression: { mode: 'none' },
            },
        ];
        const settings = configureSettings({ nodeTypeSchema: customSchema });
        const node = {
            id: 'dos_1',
            level: 'semantic',
            type: 'dossier',
            title: 'Harbor Charter',
            fields: {
                title: 'Harbor Charter',
                summary: 'Grants anchorage rights.',
                detail: 'Signed by the guild council.',
            },
            seqTo: 1,
            childrenIds: [],
            archived: false,
        };

        const brief = formatNodeBrief(node, settings);
        expect(brief.title).toBe('Harbor Charter');
        expect(brief.summary).toBe('Grants anchorage rights.');
        expect(brief.key_values).toEqual({});
        expect(brief.row_values).toEqual({ detail: 'Signed by the guild council.' });
    });
});

describe('managed memory-graph world info stripping', () => {
    function buildRuntimeHarness({ managedBooks = {}, resolvedWorldInfo = null, substituteParams = null, settingsOverrides = {} } = {}) {
        configureSettings({
            enabled: true,
            extractIncludeWorldInfo: true,
            recallIncludeWorldInfo: true,
            ...settingsOverrides,
        });

        const committedPayloads = [];
        const observedCalls = [];
        const savedBooks = new Map(Object.entries(managedBooks).map(([name, data]) => [name, structuredClone(data)]));

        const resolveWorldInfoForMessages = jest.fn(async () => structuredClone(resolvedWorldInfo || {
            worldInfoBeforeEntries: [],
            worldInfoAfterEntries: [],
            worldInfoDepth: [],
            outletEntries: {},
            worldInfoExamples: [],
            anBefore: [],
            anAfter: [],
        }));

        const context = {
            ...baseLukerContext,
            chat: [
                { is_user: true, name: 'User', mes: 'Tell me about the northern lighthouse.' },
                { is_user: false, name: 'Guide', mes: 'Elena guards the northern lighthouse every winter.' },
            ],
            characters: [],
            characterId: null,
            worldNames: [],
            createFloorState: async () => ({
                ready: async () => {},
                reset: async () => ({ ok: true }),
                get: async () => ({ ok: true, state: committedPayloads.at(-1) || {} }),
            }),
            buildObjectPatchOperationsAsync: async (_before, after) => {
                committedPayloads.push(structuredClone(after));
                return [{ op: 'replace', path: '/', value: after }];
            },
            getChatState: async () => ({ ok: true, state: null }),
            updateChatState: async () => ({ ok: true }),
            loadWorldInfo: async (name) => (savedBooks.has(name) ? structuredClone(savedBooks.get(name)) : { entries: {} }),
            saveWorldInfo: async (name, data) => { savedBooks.set(name, structuredClone(data)); },
            updateWorldInfoList: async () => {},
            resolveWorldInfoForMessages,
            ...(substituteParams ? { substituteParams } : {}),
            generateTask: jest.fn(async (opts) => {
                const toolNames = (opts.tools || []).map(t => t.function.name);
                const kind = toolNames.includes('luker_rpg_recall_plan') ? 'recall' : 'extract';
                observedCalls.push({ kind, runtimeWorldInfo: opts.runtimeWorldInfo });

                if (kind === 'extract') {
                    return {
                        toolCalls: [
                            {
                                name: 'luker_rpg_extract_character_sheet_create',
                                args: { ref: 'c1', title: 'Elena', identity: 'Lighthouse keeper' },
                            },
                            {
                                name: 'luker_rpg_extract_event_create',
                                args: {
                                    summary: 'Elena guards the lighthouse.',
                                    links: [{ target_ref: 'c1', relation: 'mentions', direction: 'outgoing' }],
                                },
                            },
                            { name: 'luker_rpg_extract_done', args: {} },
                        ],
                    };
                }
                return {
                    toolCalls: [{
                        name: 'luker_rpg_recall_plan',
                        args: { action: 'finalize', selected_node_ids: [], reason: 'done' },
                    }],
                };
            }),
        };

        return { context, observedCalls, savedBooks, resolveWorldInfoForMessages };
    }

    test('extraction and debug recall strip __MEMORY_GRAPH__ managed entries while keeping user world info', async () => {
        const coreContent = '[Table: Core event_table]\n| summary |\n| --- |\n| {{char}} guarded the lighthouse. |';
        const focusContent = '[Table: Recall character_table]\n| title |\n| --- |\n| Elena |';
        const substituteParams = (text) => String(text || '').replace(/\{\{char\}\}/g, 'Elena');

        const { context, observedCalls, savedBooks, resolveWorldInfoForMessages } = buildRuntimeHarness({
            managedBooks: {
                __MEMORY_GRAPH__: {
                    entries: {
                        0: { comment: 'MEMORY_GRAPH_PERSISTENT::CORE_PACKET', content: coreContent },
                        1: { comment: 'MEMORY_GRAPH_RUNTIME::FOCUS_PACKET', content: focusContent },
                    },
                },
            },
            substituteParams,
        });

        // Mirror real world-info.js: every scan activates the live __MEMORY_GRAPH__
        // entries (with macros resolved) alongside the user's lorebooks.
        resolveWorldInfoForMessages.mockImplementation(async () => {
            const book = savedBooks.get('__MEMORY_GRAPH__') || { entries: {} };
            const managed = Object.values(book.entries || {});
            const persistent = managed
                .filter(entry => String(entry?.comment || '').startsWith('MEMORY_GRAPH_PERSISTENT::'))
                .map(entry => substituteParams(entry.content));
            const runtime = managed
                .filter(entry => String(entry?.comment || '').startsWith('MEMORY_GRAPH_RUNTIME::'))
                .map(entry => substituteParams(entry.content));
            return {
                worldInfoBeforeEntries: ['USER_LORE_BEFORE', ...runtime],
                worldInfoAfterEntries: ['USER_LORE_AFTER', ...persistent],
                worldInfoDepth: [],
                outletEntries: {},
                worldInfoExamples: [],
                anBefore: [],
                anAfter: [],
            };
        });

        await ensureMemoryStoreLoaded(context, { force: true });
        await runRebuildGraph(context, extensionSettingsMock.memory_graph);
        await runRecallDebug(context, 'Where is Elena?');

        const extractCall = observedCalls.find(call => call.kind === 'extract');
        const recallCall = observedCalls.find(call => call.kind === 'recall');
        expect(extractCall).toBeTruthy();
        expect(recallCall).toBeTruthy();

        expect(extractCall.runtimeWorldInfo.worldInfoBeforeEntries).toEqual(['USER_LORE_BEFORE']);
        expect(extractCall.runtimeWorldInfo.worldInfoAfterEntries).toEqual(['USER_LORE_AFTER']);

        expect(recallCall.runtimeWorldInfo.worldInfoBeforeEntries).toEqual(['USER_LORE_BEFORE']);
        expect(recallCall.runtimeWorldInfo.worldInfoAfterEntries).toEqual(['USER_LORE_AFTER']);
    });

    test('generation recall strips CORE_PACKET from wiAfterPayload without triggering a redundant WI rescan', async () => {
        const { context, observedCalls, savedBooks, resolveWorldInfoForMessages } = buildRuntimeHarness();
        const prevContext = activeLukerContext;
        activeLukerContext = context;
        try {
            await ensureMemoryStoreLoaded(context, { force: true });
            await runRebuildGraph(context, extensionSettingsMock.memory_graph);
            resolveWorldInfoForMessages.mockClear();
            observedCalls.length = 0;

            const managedBook = savedBooks.get('__MEMORY_GRAPH__');
            const coreEntry = Object.values(managedBook?.entries || {}).find(
                entry => String(entry?.comment || '').startsWith('MEMORY_GRAPH_PERSISTENT::'),
            );
            expect(coreEntry?.content).toBeTruthy();

            // Case 1: payload has both user lore and CORE_PACKET at depth 9999.
            await realEventSource.emit(realEventTypes.GENERATION_AFTER_WORLD_INFO_SCAN, {
                type: 'normal',
                dryRun: false,
                coreChat: context.chat,
                worldInfoBeforeEntries: ['USER_LORE_BEFORE'],
                worldInfoAfterEntries: [],
                worldInfoDepth: [{ depth: 9999, role: 0, entries: [coreEntry.content, 'USER_DEPTH_LORE'] }],
                worldInfoResolution: {
                    activatedEntries: [
                        { world: '__MEMORY_GRAPH__', comment: coreEntry.comment, content: coreEntry.content },
                        { world: 'UserBook', comment: 'user', content: 'USER_DEPTH_LORE' },
                    ],
                },
            });

            expect(observedCalls).toHaveLength(1);
            expect(observedCalls[0].kind).toBe('recall');
            expect(observedCalls[0].runtimeWorldInfo.worldInfoBeforeEntries).toEqual(['USER_LORE_BEFORE']);
            expect(observedCalls[0].runtimeWorldInfo.worldInfoAfterEntries).toEqual(['USER_DEPTH_LORE']);
            expect(resolveWorldInfoForMessages).not.toHaveBeenCalled();

            // Case 2: payload contains ONLY CORE_PACKET (user has no worldbooks).
            observedCalls.length = 0;
            await realEventSource.emit(realEventTypes.GENERATION_AFTER_WORLD_INFO_SCAN, {
                type: 'normal',
                dryRun: false,
                coreChat: context.chat,
                worldInfoBeforeEntries: [],
                worldInfoAfterEntries: [],
                worldInfoDepth: [{ depth: 9999, role: 0, entries: [coreEntry.content] }],
                worldInfoResolution: {
                    activatedEntries: [
                        { world: '__MEMORY_GRAPH__', comment: coreEntry.comment, content: coreEntry.content },
                    ],
                },
            });

            expect(observedCalls).toHaveLength(1);
            expect(observedCalls[0].kind).toBe('recall');
            expect(observedCalls[0].runtimeWorldInfo.worldInfoBeforeEntries).toEqual([]);
            expect(observedCalls[0].runtimeWorldInfo.worldInfoAfterEntries).toEqual([]);
            expect(resolveWorldInfoForMessages).not.toHaveBeenCalled();
        } finally {
            activeLukerContext = prevContext;
        }
    });
});

describe('independent extraction and recall world-info toggles', () => {
    function buildToggleHarness(overrides = {}) {
        resetFloorStateInstance();
        toastrErrors.length = 0;
        extensionSettingsMock.memory_graph = {
            ...structuredClone(defaultSettings),
            nodeTypeSchema: getDefaultNodeTypeSchema(),
            extractBatchTurns: 1,
            extractContextTurns: 1,
            autoCompressionEnabled: false,
            recallMethod: 'llm',
            toolCallRetryMax: 0,
            ...overrides,
        };
        configureOverrides({
            MODULE_NAME: 'memory_graph',
            defaultSettings,
            normalizeNodeTypeSchema,
            normalizeAdvancedSettings,
            getSettings: () => extensionSettingsMock.memory_graph,
        });

        const committedPayloads = [];
        const observedWorldInfoByCall = [];
        const resolveWorldInfoForMessages = jest.fn(async () => ({
            worldInfoBeforeEntries: ['LORE_BEFORE_ENTRY'],
            worldInfoAfterEntries: [],
            worldInfoDepth: [],
            outletEntries: {},
            worldInfoExamples: [],
            anBefore: [],
            anAfter: [],
        }));

        const context = {
            chat: [
                { is_user: true, name: 'User', mes: 'Tell me about the northern lighthouse.' },
                { is_user: false, name: 'Guide', mes: 'Elena guards the northern lighthouse every winter.' },
            ],
            characters: [],
            characterId: null,
            worldNames: [],
            createFloorState: async () => ({
                ready: async () => {},
                reset: async () => ({ ok: true }),
                get: async () => ({ ok: true, state: committedPayloads.at(-1) || {} }),
            }),
            buildObjectPatchOperationsAsync: async (_before, after) => {
                committedPayloads.push(structuredClone(after));
                return [{ op: 'replace', path: '/', value: after }];
            },
            getChatState: async () => ({ ok: true, state: null }),
            updateChatState: async () => ({ ok: true }),
            loadWorldInfo: async () => ({ entries: {} }),
            saveWorldInfo: async () => {},
            updateWorldInfoList: async () => {},
            resolveWorldInfoForMessages,
            generateTask: jest.fn(async (opts) => {
                const toolNames = (opts.tools || []).map(t => t.function.name);
                const kind = toolNames.includes('luker_rpg_recall_plan') ? 'recall' : 'extract';
                observedWorldInfoByCall.push({ kind, runtimeWorldInfo: opts.runtimeWorldInfo });

                if (kind === 'extract') {
                    return {
                        toolCalls: [
                            { name: 'luker_rpg_extract_character_sheet_create', args: { ref: 'c1', title: 'Elena', identity: 'Lighthouse keeper' } },
                            {
                                name: 'luker_rpg_extract_event_create',
                                args: {
                                    summary: '时间: Day 1 09:00\n地点: Harbor\n\nLearned Elena guards the lighthouse.',
                                    links: [{ target_ref: 'c1', relation: 'mentions', direction: 'outgoing' }],
                                },
                            },
                            { name: 'luker_rpg_extract_done', args: {} },
                        ],
                    };
                }
                return {
                    toolCalls: [{ name: 'luker_rpg_recall_plan', args: { action: 'finalize', selected_node_ids: [], reason: 'done' } }],
                };
            }),
        };

        return { context, observedWorldInfoByCall, resolveWorldInfoForMessages };
    }

    test('extractIncludeWorldInfo=false skips WI on extraction while recallIncludeWorldInfo=true attaches it on recall', async () => {
        const { context, observedWorldInfoByCall, resolveWorldInfoForMessages } = buildToggleHarness({
            extractIncludeWorldInfo: false,
            recallIncludeWorldInfo: true,
        });
        await ensureMemoryStoreLoaded(context, { force: true });
        await runRebuildGraph(context, extensionSettingsMock.memory_graph);
        await runRecallDebug(context, 'Where is Elena?');

        expect(toastrErrors).toEqual([]);
        expect(observedWorldInfoByCall.find(c => c.kind === 'extract').runtimeWorldInfo).toEqual({});
        expect(observedWorldInfoByCall.find(c => c.kind === 'recall').runtimeWorldInfo.worldInfoBeforeEntries).toEqual(['LORE_BEFORE_ENTRY']);
        expect(resolveWorldInfoForMessages).toHaveBeenCalledTimes(1);
    });

    test('extractIncludeWorldInfo=true attaches WI on extraction while recallIncludeWorldInfo=false skips it on recall', async () => {
        const { context, observedWorldInfoByCall, resolveWorldInfoForMessages } = buildToggleHarness({
            extractIncludeWorldInfo: true,
            recallIncludeWorldInfo: false,
        });
        await ensureMemoryStoreLoaded(context, { force: true });
        await runRebuildGraph(context, extensionSettingsMock.memory_graph);
        await runRecallDebug(context, 'Where is Elena?');

        expect(toastrErrors).toEqual([]);
        expect(observedWorldInfoByCall.find(c => c.kind === 'extract').runtimeWorldInfo.worldInfoBeforeEntries).toEqual(['LORE_BEFORE_ENTRY']);
        expect(observedWorldInfoByCall.find(c => c.kind === 'recall').runtimeWorldInfo).toEqual({});
        expect(resolveWorldInfoForMessages).toHaveBeenCalledTimes(1);
    });
});
