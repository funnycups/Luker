/**
 * Tests for memory-graph's real GENERATION_BEFORE_WORLD_INFO_SCAN and
 * GENERATION_AFTER_WORLD_INFO_SCAN eventSource listeners.
 *
 * Covers:
 *   (1) Dry-run / quiet payloads are a hard no-op on both BEFORE_WI and
 *       AFTER_WI, and do NOT abort or interfere with a real Generate's
 *       in-flight recall.
 *   (2) Normal / regenerate payloads on BEFORE_WI await any in-flight
 *       mutation invalidation (e.g. MESSAGE_DELETED) and sync the
 *       persistent lorebook projection (CORE_PACKET) before resolving.
 *   (3) Normal / regenerate payloads on AFTER_WI run recall through
 *       generateTask and mark `payload.requestRescan = true` when the
 *       runtime focusPacket changes.
 */

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';
import {
    createExtensionRegistry,
    installBrowserModuleContext,
    installDomReadyJQuery,
    loadStateErrorsApi,
} from '../util/browser-module-context.js';

const jqueryEnv = installDomReadyJQuery();
globalThis.window = globalThis.window || globalThis;
globalThis.document = globalThis.document || {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
};
globalThis.toastr = {
    info: () => null,
    success: () => null,
    warning: () => null,
    error: () => null,
    clear: () => {},
};

const stateErrors = await loadStateErrorsApi();
const extensionRegistry = createExtensionRegistry();
const extensionSettingsMock = { memory_graph: {} };

const eventListeners = new Map();
const eventSource = {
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

const eventTypes = {
    CHAT_CHANGED: 'chat_id_changed',
    GENERATION_BEFORE_WORLD_INFO_SCAN: 'generation_before_world_info_scan',
    GENERATION_AFTER_WORLD_INFO_SCAN: 'generation_after_world_info_scan',
    GENERATION_ENDED: 'generation_ended',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_RECEIVED: 'message_received',
};

const baseLukerContext = {
    eventSource,
    eventTypes,
    constants: {
        promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
        promptTypes: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
        wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
        unset: Symbol('UNSET_VALUE'),
    },
    resolveChatStateTarget: () => ({
        is_group: false,
        avatar_url: 'avatar.png',
        file_name: 'chat-wi-scan-listeners',
    }),
    saveSettings: async () => ({ ok: true, status: 'saved' }),
    saveSettingsDebounced: () => {},
    extensionSettings: extensionSettingsMock,
    download: () => {},
    getFileText: async () => '',
    getStringHash: () => '',
    worldInfoEntry: {
        template: {},
        setGlobalSelection: async () => true,
    },
    stateErrors,
    registerCardBindingSlot: () => {},
    regex: {
        getScripts: () => [],
        saveScripts: () => {},
        registerManagedRegexProvider: () => ({ setScripts: () => {}, clear: () => {} }),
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
installBrowserModuleContext(() => activeLukerContext);
globalThis.lukerContext = baseLukerContext;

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
jest.unstable_mockModule('../../public/scripts/extensions/memory-graph/lens/index.js', () => ({
    initMemoryLens: () => {},
}));
jest.unstable_mockModule('../../public/scripts/extensions/memory-graph/settings-def.js', () => ({
    mountMemorySettings: () => {},
}));

let resetFloorStateInstance;
let ensureMemoryStoreLoaded;
let runRebuildGraph;
let defaultSettings;
let getDefaultNodeTypeSchema;
let normalizeNodeTypeSchema;
let normalizeAdvancedSettings;
let configureOverrides;
let invalidateLatestRecallSnapshot;

let chatCounter = 0;

beforeAll(async () => {
    const persistence = await import('../../public/scripts/extensions/memory-graph/persistence.js');
    resetFloorStateInstance = persistence.resetFloorStateInstance;
    const main = await import('../../public/scripts/extensions/memory-graph/main.js');
    for (const cb of jqueryEnv.readyCallbacks) {
        await cb();
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    const overrides = await import('../../public/scripts/extensions/memory-graph/character-overrides.js');
    const adv = await import('../../public/scripts/extensions/memory-graph/config-iteration/advanced-settings.js');
    ensureMemoryStoreLoaded = main.ensureMemoryStoreLoaded;
    runRebuildGraph = main.runRebuildGraph;
    defaultSettings = main.defaultSettings;
    getDefaultNodeTypeSchema = main.getDefaultNodeTypeSchema;
    normalizeNodeTypeSchema = main.normalizeNodeTypeSchema;
    normalizeAdvancedSettings = adv.normalizeAdvancedSettings;
    configureOverrides = overrides.configure;
    invalidateLatestRecallSnapshot = main.invalidateLatestRecallSnapshot;
});

function createLiveHarness({ saveWorldInfoDelayMs = 0, generateTaskImpl = null } = {}) {
    chatCounter += 1;
    const chatId = `wi-scan-${chatCounter}`;
    resetFloorStateInstance();
    invalidateLatestRecallSnapshot?.();

    extensionSettingsMock.memory_graph = {
        ...structuredClone(defaultSettings),
        enabled: true,
        recallEnabled: true,
        recallMethod: 'llm',
        extractBatchTurns: 1,
        extractContextTurns: 1,
        autoCompressionEnabled: false,
        toolCallRetryMax: 0,
        nodeTypeSchema: getDefaultNodeTypeSchema(),
    };
    configureOverrides({
        MODULE_NAME: 'memory_graph',
        defaultSettings,
        normalizeNodeTypeSchema,
        normalizeAdvancedSettings,
        getSettings: () => extensionSettingsMock.memory_graph,
    });

    const committedPayloads = [];
    const savedBooks = new Map([['__MEMORY_GRAPH__', { entries: {} }]]);
    const saveWorldInfoCalls = [];
    const loadWorldInfoCalls = [];
    const generateTaskCalls = [];

    const chat = [
        { name: 'User', is_user: true, is_system: false, mes: 'Who watches the lighthouse?' },
        { name: 'Elena', is_user: false, is_system: false, mes: 'Elena watches the lighthouse beacon.' },
    ];

    const defaultGenerateTask = async (opts) => {
        const names = (opts?.tools || []).map(t => t?.function?.name || '');
        if (names.includes('luker_rpg_extract_done')) {
            return {
                toolCalls: [
                    {
                        name: 'luker_rpg_extract_character_sheet_create',
                        args: { ref: 'c1', title: 'Elena', identity: 'Lighthouse keeper' },
                    },
                    {
                        name: 'luker_rpg_extract_event_create',
                        args: {
                            summary: 'Elena lit the lighthouse beacon.',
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
    };

    const context = {
        ...baseLukerContext,
        chatId,
        characterId: 0,
        characters: [{ name: 'Elena', avatar: 'avatar.png', data: { extensions: {} } }],
        groupId: null,
        chat,
        chatMetadata: {},
        worldNames: ['__MEMORY_GRAPH__'],
        getWorldInfoNames: () => [...savedBooks.keys()],
        resolveChatStateTarget: () => ({ is_group: false, avatar_url: 'avatar.png', file_name: chatId }),
        getChatState: async () => ({ ok: true, state: null }),
        updateChatState: async () => ({ ok: true }),
        deleteChatState: async () => ({ ok: true }),
        createFloorState: async () => ({
            ready: async () => ({ ok: true }),
            reset: async () => {
                committedPayloads.push({});
                return { ok: true };
            },
            get: async () => ({ ok: true, state: committedPayloads.at(-1) || {} }),
            patch: async () => ({ ok: true, updated: true }),
        }),
        buildObjectPatchOperationsAsync: async (_before, after) => {
            committedPayloads.push(structuredClone(after));
            return [{ op: 'replace', path: '/', value: after }];
        },
        loadWorldInfo: async (name) => {
            loadWorldInfoCalls.push(name);
            return savedBooks.has(name) ? structuredClone(savedBooks.get(name)) : { entries: {} };
        },
        saveWorldInfo: async (name, data) => {
            if (saveWorldInfoDelayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, saveWorldInfoDelayMs));
            }
            saveWorldInfoCalls.push({ name, data: structuredClone(data) });
            savedBooks.set(name, structuredClone(data));
        },
        updateWorldInfoList: async () => {},
        chatWorldInfo: { getNames: () => [], globalSelection: ['__MEMORY_GRAPH__'] },
        resolveWorldInfoForMessages: async () => ({
            worldInfoBeforeEntries: [],
            worldInfoAfterEntries: [],
            worldInfoDepth: [],
            outletEntries: {},
            worldInfoExamples: [],
            anBefore: [],
            anAfter: [],
        }),
        generateTask: async (opts) => {
            generateTaskCalls.push(opts);
            if (typeof generateTaskImpl === 'function') {
                return await generateTaskImpl(opts, defaultGenerateTask);
            }
            return await defaultGenerateTask(opts);
        },
    };

    return {
        context,
        chat,
        savedBooks,
        saveWorldInfoCalls,
        loadWorldInfoCalls,
        generateTaskCalls,
    };
}

beforeEach(() => {
    activeLukerContext = baseLukerContext;
});

describe('GENERATION_AFTER_WORLD_INFO_SCAN: dry-run / quiet guard via real eventSource', () => {
    test('dryRun:true and type:"quiet" payloads do NOT invoke recall and do NOT abort an in-flight real recall', async () => {
        let releaseRecall;
        let inFlightRecallSignal = null;
        const recallBarrier = new Promise((resolve) => { releaseRecall = resolve; });

        const harness = createLiveHarness({
            generateTaskImpl: async (opts, fallback) => {
                const names = (opts?.tools || []).map(t => t?.function?.name || '');
                if (names.includes('luker_rpg_recall_plan')) {
                    inFlightRecallSignal = opts.abortSignal;
                    await recallBarrier;
                    const charNodeId = Object.keys((await ensureMemoryStoreLoaded(harness.context)).nodes)
                        .find(id => !id.startsWith('event'));
                    return {
                        toolCalls: [{
                            name: 'luker_rpg_recall_plan',
                            args: {
                                action: 'finalize',
                                selected_node_ids: charNodeId ? [charNodeId] : [],
                                reason: 'selected',
                            },
                        }],
                    };
                }
                return await fallback(opts);
            },
        });

        activeLukerContext = harness.context;
        await ensureMemoryStoreLoaded(harness.context, { force: true });
        await runRebuildGraph(harness.context, extensionSettingsMock.memory_graph);
        harness.generateTaskCalls.length = 0;

        const realPayload = { type: 'regenerate', dryRun: false, coreChat: harness.chat };
        const inFlightPromise = eventSource.emit(eventTypes.GENERATION_AFTER_WORLD_INFO_SCAN, realPayload);

        for (let i = 0; i < 20 && !inFlightRecallSignal; i += 1) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(inFlightRecallSignal).not.toBeNull();
        expect(harness.generateTaskCalls).toHaveLength(1);

        // Concurrent dryRun and quiet scans MUST NOT invoke generateTask or abort the live recall
        await eventSource.emit(eventTypes.GENERATION_AFTER_WORLD_INFO_SCAN, {
            type: 'normal',
            dryRun: true,
            coreChat: harness.chat,
        });
        await eventSource.emit(eventTypes.GENERATION_AFTER_WORLD_INFO_SCAN, {
            type: 'quiet',
            dryRun: false,
            coreChat: harness.chat,
        });

        expect(harness.generateTaskCalls).toHaveLength(1);
        expect(inFlightRecallSignal.aborted).toBe(false);

        releaseRecall();
        await inFlightPromise;

        expect(inFlightRecallSignal.aborted).toBe(false);
        expect(realPayload.requestRescan).toBe(true);
    });
});

describe('GENERATION_BEFORE_WORLD_INFO_SCAN: pre-scan drain + persistent sync via real eventSource', () => {
    test('dryRun:true and type:"quiet" skip lorebook I/O while normal and regenerate await persistent sync', async () => {
        const harness = createLiveHarness({ saveWorldInfoDelayMs: 25 });
        activeLukerContext = harness.context;
        await ensureMemoryStoreLoaded(harness.context, { force: true });
        await runRebuildGraph(harness.context, extensionSettingsMock.memory_graph);

        // Wipe the managed book on disk to prove BEFORE_WI awaits re-syncing CORE_PACKET
        harness.savedBooks.set('__MEMORY_GRAPH__', { entries: {} });
        harness.saveWorldInfoCalls.length = 0;
        harness.loadWorldInfoCalls.length = 0;

        // Dry-run and quiet payloads must perform zero world-info reads/writes
        await eventSource.emit(eventTypes.GENERATION_BEFORE_WORLD_INFO_SCAN, {
            type: 'normal',
            dryRun: true,
        });
        await eventSource.emit(eventTypes.GENERATION_BEFORE_WORLD_INFO_SCAN, {
            type: 'quiet',
            dryRun: false,
        });
        expect(harness.loadWorldInfoCalls).toEqual([]);
        expect(harness.saveWorldInfoCalls).toEqual([]);

        // Normal payload awaits the delayed saveWorldInfo and restores CORE_PACKET before resolving
        await eventSource.emit(eventTypes.GENERATION_BEFORE_WORLD_INFO_SCAN, {
            type: 'normal',
            dryRun: false,
        });
        const entriesAfterNormal = Object.values(harness.savedBooks.get('__MEMORY_GRAPH__')?.entries || {});
        expect(entriesAfterNormal.some(e => String(e?.comment || '').startsWith('MEMORY_GRAPH_PERSISTENT::'))).toBe(true);

        // Regenerate after MESSAGE_DELETED drains the scheduled deletion invalidation before resolving
        harness.chat.pop();
        harness.chat.pop();
        await eventSource.emit(eventTypes.MESSAGE_DELETED, 0, { deletedFromIndex: 0 });
        await eventSource.emit(eventTypes.GENERATION_BEFORE_WORLD_INFO_SCAN, {
            type: 'regenerate',
            dryRun: false,
        });
        const entriesAfterDelete = Object.values(harness.savedBooks.get('__MEMORY_GRAPH__')?.entries || {});
        expect(entriesAfterDelete.some(e => String(e?.content || '').includes('Elena lit the lighthouse beacon'))).toBe(false);
    });
});
