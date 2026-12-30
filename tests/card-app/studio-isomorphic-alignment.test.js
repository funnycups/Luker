// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import lodash from 'lodash';
import DiffMatchPatch from 'diff-match-patch';
import { createEngine } from '../../public/scripts/lib/edits/engine.js';
import { createSetOp } from '../../public/scripts/lib/edits/ops/set.js';
import { createUnsetOp } from '../../public/scripts/lib/edits/ops/unset.js';
import { createCardAppPatchFileOp } from '../../public/scripts/extensions/card-app/studio/cardapp-patch-op.js';
import { createCardAppRenameFileOp } from '../../public/scripts/extensions/card-app/studio/cardapp-rename-op.js';
import { createRegexEngine } from '../../public/scripts/extensions/regex/engine-core.js';
import { createTestResolveTaskAi } from '../_mock-task-ai.js';

const rawCharacters = [];
let activeCharacterId = 0;
let activeGroupId = null;

// Per-character state store: Map<avatar, Map<namespace, value>>
const characterStateStore = new Map();
const stateWriteLog = [];
const worldBooksStore = new Map();
const saveWorldInfoCalls = [];
const generateTaskMock = jest.fn();

const eventListeners = new Map();
const eventSource = {
    on(event, fn) {
        if (!eventListeners.has(event)) eventListeners.set(event, new Set());
        eventListeners.get(event).add(fn);
    },
    removeListener(event, fn) {
        eventListeners.get(event)?.delete(fn);
    },
    off(event, fn) {
        eventListeners.get(event)?.delete(fn);
    },
    async emit(event, ...args) {
        const list = [...(eventListeners.get(event) || [])];
        for (const fn of list) {
            await fn(...args);
        }
    },
};

const extensionSettings = {
    card_app: {
        cardAppStudioSystemPrompt: 'Studio test system prompt',
        autoApprove: false,
    },
    disabledExtensions: [],
    regex: [],
    character_allowed_regex: [],
    preset_allowed_regex: {},
};

const regexEngine = createRegexEngine({
    getCharacters: () => rawCharacters,
    getThisChid: () => activeCharacterId,
    getExtensionSettings: () => extensionSettings,
    saveSettingsDebounced: jest.fn(),
    substituteParams: s => s,
    substituteParamsExtended: s => s,
    writeExtensionField: async (characterId, key, value) => {
        const card = rawCharacters[characterId];
        if (!card) return false;
        card.data ??= {};
        card.data.extensions ??= {};
        card.data.extensions[key] = typeof value === 'function'
            ? await value(structuredClone(card.data.extensions[key]))
            : structuredClone(value);
        return true;
    },
    getPresetManager: () => null,
    regexFromString: input => new RegExp(input),
    isRegexScriptPaused: () => false,
    recordRegexExecution: () => {},
    resetRegexScriptState: () => {},
});

let applyPatchRef = (content, oldText, newText) => (content.includes(oldText) ? content.replace(oldText, newText) : null);
const editsEngine = createEngine({
    get: lodash.get,
    set: lodash.set,
    unset: lodash.unset,
    isEqual: lodash.isEqual,
    cloneDeep: lodash.cloneDeep,
});
editsEngine.registerOp('set', createSetOp());
editsEngine.registerOp('unset', createUnsetOp());
editsEngine.registerOp('cardapp_patch_file', createCardAppPatchFileOp({
    applyPatch: (...args) => applyPatchRef(...args),
}));
editsEngine.registerOp('cardapp_rename_file', createCardAppRenameFileOp());

// Virtual file store per charId: Map<charId, Map<filePath, content>>
const virtualDisk = new Map();

function ensureCharFiles(charId) {
    if (!virtualDisk.has(charId)) virtualDisk.set(charId, new Map());
    return virtualDisk.get(charId);
}

const extensionApis = new Map();
let nextUuid = 1;

const mockCtx = {
    get characters() {
        return rawCharacters;
    },
    get characterId() {
        return activeCharacterId;
    },
    get groupId() {
        return activeGroupId;
    },
    eventSource,
    eventTypes: {
        CHAT_CHANGED: 'chat_id_changed',
    },
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: () => {},
    getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey || '').replace(/\.png$/i, ''),
    extensionSettings,
    getExtensionApi: name => extensionApis.get(name) || null,
    resolveTaskAi: createTestResolveTaskAi(() => mockCtx),
    getCharacterState: async (avatar, ns) => {
        const bucket = characterStateStore.get(avatar);
        const val = bucket?.has(ns) ? structuredClone(bucket.get(ns)) : null;
        return { ok: true, state: val };
    },
    updateCharacterState: async (avatar, ns, updater) => {
        if (!characterStateStore.has(avatar)) characterStateStore.set(avatar, new Map());
        const bucket = characterStateStore.get(avatar);
        const current = bucket.has(ns) ? structuredClone(bucket.get(ns)) : null;
        const next = await updater(current);
        stateWriteLog.push({ op: 'update', avatar, ns });
        if (next === null) {
            if (current === null) return { ok: true, state: null, updated: false };
            bucket.delete(ns);
            return { ok: true, state: null, updated: true };
        }
        bucket.set(ns, structuredClone(next));
        return { ok: true, state: structuredClone(next), updated: true };
    },
    deleteCharacterState: async (avatar, ns) => {
        stateWriteLog.push({ op: 'delete', avatar, ns });
        characterStateStore.get(avatar)?.delete(ns);
        return { ok: true };
    },
    generateTask: (...args) => generateTaskMock(...args),
    updateCharacterData: async (characterId, patch) => {
        Object.assign(rawCharacters[characterId].data, patch);
    },
    writeExtensionField: async (characterId, key, value) => {
        const card = rawCharacters[characterId];
        if (!card) return false;
        card.data ??= {};
        card.data.extensions ??= {};
        card.data.extensions[key] = typeof value === 'function'
            ? await value(structuredClone(card.data.extensions[key]))
            : structuredClone(value);
        return true;
    },
    worldInfoEntry: {
        create: (_bookName, data) => {
            data.entries ??= {};
            const uid = Object.keys(data.entries).length + 1;
            const entry = { uid, comment: '', content: '', key: [], keysecondary: [], constant: false, disable: false };
            data.entries[uid] = entry;
            return entry;
        },
        delete: async (data, uid) => {
            if (data?.entries) delete data.entries[uid];
        },
    },
    chatWorldInfo: { getNames: () => [], globalSelection: [] },
    getWorldInfoNames: () => [...worldBooksStore.keys()],
    loadWorldInfo: async name => (worldBooksStore.has(name) ? structuredClone(worldBooksStore.get(name)) : null),
    saveWorldInfo: async (name, data) => {
        saveWorldInfoCalls.push({ name, data: structuredClone(data) });
        worldBooksStore.set(name, structuredClone(data));
    },
    createWorldBook: async name => {
        worldBooksStore.set(name, { entries: {} });
        return true;
    },
    charUpdatePrimaryWorld: async () => true,
    getCharaAuxWorlds: () => [],
    importEmbeddedWorldInfo: async () => ({ imported: true, bound: true, bookName: 'Imported' }),
    getCharacterEmbeddedWorld: () => null,
    SlashCommandParser: { commands: {} },
    uuidv4: () => `uuid-${nextUuid++}`,
    translate: s => String(s ?? ''),
    Popup: {
        show: { confirm: jest.fn(async () => 1) },
        util: { isPopupOpen: jest.fn(() => false) },
    },
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null },
    edits: {
        applyEdits: (...args) => editsEngine.applyEdits(...args),
        showConflictResolution: async () => null,
    },
    regex: {
        SCRIPT_TYPES: regexEngine.SCRIPT_TYPES,
        getScriptsByType: regexEngine.getScriptsByType,
        saveScriptsByType: regexEngine.saveScriptsByType,
        getPluginLanes: regexEngine.getPluginLanes,
        omitLegacyPluginScope: regexEngine.omitLegacyPluginScope,
        normalizePluginScriptRecord: regexEngine.normalizePluginScriptRecord,
    },
    lib: {
        DOMPurify: { sanitize: html => html },
        DiffMatchPatch,
        showdown: {
            Converter: class {
                makeHtml(text) { return `<p>${text}</p>`; }
            },
        },
    },
};

globalThis.Luker = { getContext: () => mockCtx };

let executeTool;
let applyPatch;
let TOOL_NAMES;

beforeAll(async () => {
    globalThis.fetch = jest.fn(async (url, init = {}) => {
        const strUrl = String(url);
        const method = String(init?.method || 'GET').toUpperCase();
        if (strUrl.endsWith('/history') && method === 'GET') {
            return { ok: true, status: 200, json: async () => ({ commits: [] }) };
        }
        const filesMatch = strUrl.match(/^\/api\/card-app\/([^/]+)\/files$/);
        if (filesMatch && method === 'GET') {
            const charId = decodeURIComponent(filesMatch[1]);
            const map = ensureCharFiles(charId);
            const files = [...map.entries()].map(([path, body]) => ({
                path,
                type: 'file',
                size: String(body).length,
            }));
            return { ok: true, status: 200, json: async () => ({ files }) };
        }
        const renameMatch = strUrl.match(/^\/api\/card-app\/([^/]+)\/rename$/);
        if (renameMatch && method === 'POST') {
            const charId = decodeURIComponent(renameMatch[1]);
            const payload = JSON.parse(init.body);
            const map = ensureCharFiles(charId);
            const prev = map.get(payload.from) ?? '';
            map.delete(payload.from);
            map.set(payload.to, prev);
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        const itemMatch = strUrl.match(/^\/api\/card-app\/([^/]+)\/([^/]+)$/);
        if (itemMatch) {
            const charId = decodeURIComponent(itemMatch[1]);
            const filePath = decodeURIComponent(itemMatch[2]);
            const map = ensureCharFiles(charId);
            if (method === 'GET') {
                if (!map.has(filePath)) {
                    return { ok: false, status: 404, text: async () => 'Not found' };
                }
                const body = map.get(filePath);
                return { ok: true, status: 200, text: async () => body };
            }
            if (method === 'PUT') {
                const payload = JSON.parse(init.body);
                map.set(filePath, payload.content);
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
            if (method === 'DELETE') {
                map.delete(filePath);
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
        }
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });

    ({ executeTool, applyPatch, TOOL_NAMES } = await import('../../public/scripts/extensions/card-app/studio/ai-chat.js'));
    applyPatchRef = applyPatch;
});

beforeEach(() => {
    nextUuid = 1;
    activeCharacterId = 0;
    activeGroupId = null;
    characterStateStore.clear();
    stateWriteLog.length = 0;
    worldBooksStore.clear();
    saveWorldInfoCalls.length = 0;
    virtualDisk.clear();
    extensionApis.clear();
    eventListeners.clear();
    generateTaskMock.mockReset();
    extensionSettings.card_app.autoApprove = false;
    extensionSettings.regex = [];
    delete extensionSettings.orchestrator;
    rawCharacters.splice(
        0,
        rawCharacters.length,
        { name: 'Alice', avatar: 'alice.png', data: { description: 'Alice card', extensions: {} } },
        { name: 'Bob', avatar: 'bob.png', data: { description: 'Bob card', extensions: {} } },
    );
});

describe('CardApp Studio isomorphic alignment', () => {
    test('returns untruncated worldinfo_search_entries and slashcmd_list outputs', async () => {
        // Verify worldinfo_search_entries has no 200-char truncation
        const longEntryContent = 'LORE_START_' + 'alpha_beta_gamma_'.repeat(20) + '_LORE_TAIL_MARKER';
        expect(longEntryContent.length).toBeGreaterThan(250);
        worldBooksStore.set('HarborLore', {
            entries: {
                1: {
                    uid: 1,
                    comment: 'Tide Bell',
                    key: ['bell'],
                    keysecondary: [],
                    constant: true,
                    disable: false,
                    content: longEntryContent,
                },
            },
        });
        const searchRes = await executeTool('alice', TOOL_NAMES.WORLDINFO_SEARCH_ENTRIES, {
            book_name: 'HarborLore',
            text: 'bell',
        });
        expect(searchRes.ok).toBe(true);
        expect(searchRes.entries[0].content_preview).toBe(longEntryContent);

        // Verify slashcmd_list has no 157-char truncation
        const longHelp = 'SLASH_HELP_HEAD_' + 'detailed parameter documentation '.repeat(8) + '_SLASH_HELP_END';
        expect(longHelp.length).toBeGreaterThan(200);
        mockCtx.SlashCommandParser.commands = {
            harborwatch: {
                name: 'harborwatch',
                helpString: longHelp,
                aliases: ['hw'],
            },
        };
        const cmdRes = await executeTool('alice', TOOL_NAMES.SLASHCMD_LIST, { filter: 'harborwatch' });
        expect(cmdRes.ok).toBe(true);
        expect(cmdRes.commands[0].help).toBe(longHelp);
    });

    test('orchestrator override tools route through getExtensionApi("orchestrator") without reading extensionSettings.orchestrator', async () => {
        Object.defineProperty(extensionSettings, 'orchestrator', {
            configurable: true,
            get() {
                throw new Error('Cross-plugin direct read of extensionSettings.orchestrator is forbidden');
            },
        });

        const setActiveMock = jest.fn(async () => ({ ok: true, mode: 'loop' }));
        const applyModeMock = jest.fn(() => true);
        const persistOrchExtMock = jest.fn(async (_ctx, _idx, updater) => {
            updater({ override: { mode: 'loop' } });
            return true;
        });
        const internalOrchSettings = { executionMode: 'loop' };

        extensionApis.set('orchestrator', {
            getSettings: () => internalOrchSettings,
            getCharacterIndexByAvatar: () => 0,
            setCharacterActivePresetForSavedMode: setActiveMock,
            persistOrchestratorCharacterExtension: persistOrchExtMock,
            applyCharacterExecutionModeForAvatar: applyModeMock,
        });

        try {
            const setRes = await executeTool('alice', TOOL_NAMES.ORCHESTRATOR_SET_OVERRIDE, {
                presetId: 'tide_log',
            });
            expect(setRes).toMatchObject({ ok: true, mode: 'loop', presetId: 'tide_log' });
            expect(setActiveMock).toHaveBeenCalledWith(mockCtx, internalOrchSettings, 'alice.png', 'tide_log');

            const clearRes = await executeTool('alice', TOOL_NAMES.ORCHESTRATOR_CLEAR_OVERRIDE, {});
            expect(clearRes).toMatchObject({ ok: true });
            expect(applyModeMock).toHaveBeenCalledWith(mockCtx, internalOrchSettings, 'alice.png');
        } finally {
            delete extensionSettings.orchestrator;
        }
    });

    test('applyPatch refuses indentation-mismatch fuzzy fallback and rejects ambiguous duplicate anchors', async () => {
        const tabFile = 'function demo() {\n\tconst a = 1;\n\tconst b = 2;\n}\n';
        expect(applyPatch(tabFile, '    const a = 1;', '    const a = 9;')).toBeNull();

        const dupFile = 'const x = 1;\nconst y = 2;\nconst x = 1;\n';
        expect(() => applyPatch(dupFile, 'const x = 1;', 'const x = 9;')).toThrow(/multiple_matches/);

        const dupTrailingFile = 'const x = 1;  \nconst y = 2;\nconst x = 1;\t\n';
        expect(() => applyPatch(dupTrailingFile, 'const x = 1;', 'const x = 9;')).toThrow(/multiple_matches/);

        ensureCharFiles('alice').set('tab.js', tabFile);
        const mismatchRes = await executeTool('alice', TOOL_NAMES.PATCH_FILE, {
            path: 'tab.js',
            old_text: '    const a = 1;',
            new_text: '    const a = 9;',
        }, { deferWriteOps: false });
        expect(mismatchRes.ok).toBe(false);
        expect(mismatchRes.diagnosis).toBeDefined();
        expect(ensureCharFiles('alice').get('tab.js')).toBe(tabFile);

        ensureCharFiles('alice').set('dup.js', dupFile);
        const dupRes = await executeTool('alice', TOOL_NAMES.PATCH_FILE, {
            path: 'dup.js',
            old_text: 'const x = 1;',
            new_text: 'const x = 9;',
        }, { deferWriteOps: false });
        expect(dupRes.ok).toBe(false);
        expect(dupRes.error).toBe('multiple_matches');
        expect(ensureCharFiles('alice').get('dup.js')).toBe(dupFile);
    });

    test('character_update_orchestrator returns ok:false when card has no saved orchestrator mode', async () => {
        extensionApis.set('orchestrator', {
            getSettings: () => ({ executionMode: 'loop' }),
            setCharacterActivePresetForSavedMode: jest.fn(async () => ({ ok: false, reason: 'no_saved_mode' })),
        });

        const res = await executeTool('alice', TOOL_NAMES.ORCHESTRATOR_SET_OVERRIDE, {
            presetId: 'p1',
        });
        expect(res.ok).toBe(false);
        expect(typeof res.error).toBe('string');
        expect(res.error.length).toBeGreaterThan(0);
    });
});
