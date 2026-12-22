/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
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

let openCardAppStudio;
let executeTool;
let applyPatch;
let TOOL_NAMES;

async function flushMicrotasks(turns = 12) {
    for (let i = 0; i < turns; i++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

async function openStudioWithoutCodeMirror(charId) {
    const origQuerySelector = document.querySelector.bind(document);
    const qsSpy = jest.spyOn(document, 'querySelector').mockImplementation(sel => (
        sel === '[data-studio-code]' ? null : origQuerySelector(sel)
    ));
    try {
        await openCardAppStudio(charId);
    } finally {
        qsSpy.mockRestore();
    }
}

beforeAll(async () => {
    globalThis.toastr = {
        info: jest.fn(),
        success: jest.fn(),
        warning: jest.fn(),
        error: jest.fn(),
    };
    globalThis.confirm = jest.fn(() => true);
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

    ({ openCardAppStudio } = await import('../../public/scripts/extensions/card-app/studio/studio.js'));
    ({ executeTool, applyPatch, TOOL_NAMES } = await import('../../public/scripts/extensions/card-app/studio/ai-chat.js'));
    applyPatchRef = applyPatch;
});

beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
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

afterEach(async () => {
    const closeBtn = document.querySelector('#card-app-studio-left [data-studio-action="close"]');
    if (closeBtn) {
        closeBtn.click();
        await flushMicrotasks(6);
    }
});

describe('CardApp Studio isomorphic alignment', () => {
    test('1. migrates V1 cardapp_studio_sessions to V2 lightweight index + per-session bodies without rewriting untouched sessions', async () => {
        ensureCharFiles('alice').set('index.js', 'export function init() {}\n');
        characterStateStore.set('alice.png', new Map([
            ['cardapp_studio_sessions', {
                version: 1,
                sessions: [
                    {
                        id: 'sess-active',
                        summary: 'Active work',
                        updatedAt: 5000,
                        messages: [{ role: 'user', content: 'Initial request' }],
                    },
                    {
                        id: 'sess-older',
                        summary: 'Older archive',
                        updatedAt: 2000,
                        messages: [{ role: 'user', content: 'Archived message body' }],
                    },
                ],
            }],
        ]));

        await openStudioWithoutCodeMirror('alice');
        await flushMicrotasks(6);

        const aliceBucket = characterStateStore.get('alice.png');
        const indexState = aliceBucket.get('cardapp_studio_sessions');
        expect(indexState.version).toBe(2);
        expect(indexState.sessions).toHaveLength(2);
        for (const entry of indexState.sessions) {
            expect(entry).not.toHaveProperty('messages');
        }
        expect(aliceBucket.get('cardapp_studio_session_sess-active')?.messages).toEqual([
            { role: 'user', content: 'Initial request' },
        ]);
        expect(aliceBucket.get('cardapp_studio_session_sess-older')?.messages).toEqual([
            { role: 'user', content: 'Archived message body' },
        ]);

        // Clear write log, send a new turn in sess-active, and verify sess-older body is NOT rewritten
        stateWriteLog.length = 0;
        generateTaskMock.mockResolvedValueOnce({
            assistantText: 'Updated active session reply',
            toolCalls: [],
        });

        const input = document.querySelector('[data-studio-input]');
        input.value = 'Follow-up turn';
        document.querySelector('[data-studio-action="send"]').click();
        await flushMicrotasks(10);

        const touchedNamespaces = stateWriteLog.map(entry => entry.ns);
        expect(touchedNamespaces).toContain('cardapp_studio_session_sess-active');
        expect(touchedNamespaces).toContain('cardapp_studio_sessions');
        expect(touchedNamespaces).not.toContain('cardapp_studio_session_sess-older');

        // Delete sess-older from session list -> removes index entry and body namespace
        document.querySelector('[data-studio-action="sessions-toggle"]').click();
        await flushMicrotasks(4);
        const delBtn = document.querySelector('[data-studio-action="delete-session"][data-session-id="sess-older"]');
        expect(delBtn).not.toBeNull();
        delBtn.click();
        await flushMicrotasks(6);

        expect(aliceBucket.has('cardapp_studio_session_sess-older')).toBe(false);
        expect(aliceBucket.get('cardapp_studio_sessions').sessions.map(s => s.id)).toEqual(['sess-active']);
    });

    test('2. renders full untruncated diff previews (>60 lines) and returns untruncated worldinfo_search_entries and slashcmd_list outputs', async () => {
        const existingLines = Array.from({ length: 75 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
        const modifiedLines = Array.from({ length: 75 }, (_, i) => `const line_${i + 1} = ${(i + 1) * 10};`).join('\n');
        const brandNewLines = Array.from({ length: 50 }, (_, i) => `.rule-${i + 1} { opacity: 1; }`).join('\n');
        ensureCharFiles('alice').set('index.js', existingLines);

        await openStudioWithoutCodeMirror('alice');

        generateTaskMock
            .mockResolvedValueOnce({
                assistantText: 'Proposing large file edits',
                toolCalls: [
                    { name: TOOL_NAMES.WRITE_FILE, args: { path: 'index.js', content: modifiedLines }, raw: { id: 'c1' } },
                    { name: TOOL_NAMES.WRITE_FILE, args: { path: 'extra.css', content: brandNewLines }, raw: { id: 'c2' } },
                ],
            })
            .mockResolvedValueOnce({
                assistantText: 'Applied large edits',
                toolCalls: [],
            });

        const input = document.querySelector('[data-studio-input]');
        input.value = 'Rewrite all lines';
        document.querySelector('[data-studio-action="send"]').click();
        await flushMicrotasks(8);

        const approvalCard = document.querySelector('.card-app-studio-chat-msg.approval');
        expect(approvalCard).not.toBeNull();
        expect(approvalCard.textContent).not.toContain('more lines');
        expect(approvalCard.textContent).toContain('const line_75 = 750;');
        expect(approvalCard.textContent).toContain('.rule-50 { opacity: 1; }');

        approvalCard.querySelector('[data-approval-action="approve"]').click();
        await flushMicrotasks(8);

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

    test('3. gates worldinfo and regex write tools behind user approval when Auto-apply is off', async () => {
        ensureCharFiles('alice').set('index.js', 'export function init() {}\n');
        worldBooksStore.set('HarborLore', {
            entries: {
                1: { uid: 1, comment: 'Old Entry', key: ['old'], content: 'Old lore', constant: false, disable: false },
                2: { uid: 2, comment: 'Delete Me', key: ['del'], content: 'Gone soon', constant: false, disable: false },
            },
        });
        extensionSettings.regex = [
            {
                id: 'global-r1',
                scriptName: 'Existing Global Rule',
                findRegex: '/old/g',
                replaceString: 'new',
                trimStrings: [],
                placement: [2],
                disabled: false,
                markdownOnly: false,
                promptOnly: false,
                pluginLanes: [],
                runOnEdit: false,
                substituteRegex: 0,
                minDepth: null,
                maxDepth: null,
            },
        ];

        await openStudioWithoutCodeMirror('alice');
        expect(extensionSettings.card_app.autoApprove).toBe(false);

        const rejectedToolResults = [];
        generateTaskMock
            .mockResolvedValueOnce({
                assistantText: 'Proposing worldinfo and regex mutations',
                toolCalls: [
                    { name: TOOL_NAMES.WORLDINFO_DELETE_ENTRY, args: { book_name: 'HarborLore', uid: 2 }, raw: { id: 'w1' } },
                    { name: TOOL_NAMES.WORLDINFO_REPLACE_ENTRIES, args: { book_name: 'HarborLore', entries: [{ comment: 'Fresh', content: 'Fresh lore' }] }, raw: { id: 'w2' } },
                    { name: TOOL_NAMES.REGEX_CREATE_SCRIPT, args: { scope: 'global', scriptName: 'New Global', findRegex: '/a/g', replaceString: 'b', placement: [2] }, raw: { id: 'r1' } },
                    { name: TOOL_NAMES.REGEX_UPDATE_SCRIPT, args: { scope: 'global', id: 'global-r1', patch: { scriptName: 'Mutated Global' } }, raw: { id: 'r2' } },
                    { name: TOOL_NAMES.REGEX_DELETE_SCRIPT, args: { scope: 'global', id: 'global-r1' }, raw: { id: 'r3' } },
                ],
            })
            .mockImplementationOnce(async opts => {
                const toolMsgs = opts.taskMessages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
                rejectedToolResults.push(...toolMsgs);
                return { assistantText: 'Understood, leaving worldbook and regex untouched.', toolCalls: [] };
            });

        const input = document.querySelector('[data-studio-input]');
        input.value = 'Modify worldbook and global regex';
        document.querySelector('[data-studio-action="send"]').click();
        await flushMicrotasks(8);

        // Pending approval must block disk writes before user decision
        const approvalCard = document.querySelector('.card-app-studio-chat-msg.approval');
        expect(approvalCard).not.toBeNull();
        expect(saveWorldInfoCalls).toHaveLength(0);
        expect(extensionSettings.regex).toHaveLength(1);
        expect(extensionSettings.regex[0].scriptName).toBe('Existing Global Rule');

        // Reject -> still zero mutations, all 5 tool calls receive ok:false
        approvalCard.querySelector('[data-approval-action="reject"]').click();
        await flushMicrotasks(10);

        expect(saveWorldInfoCalls).toHaveLength(0);
        expect(Object.keys(worldBooksStore.get('HarborLore').entries)).toEqual(['1', '2']);
        expect(extensionSettings.regex).toHaveLength(1);
        expect(extensionSettings.regex[0].scriptName).toBe('Existing Global Rule');
        expect(rejectedToolResults).toHaveLength(5);
        expect(rejectedToolResults.every(r => r.ok === false)).toBe(true);

        // Second turn: propose worldinfo_replace_entries + regex_create_script and APPROVE
        generateTaskMock
            .mockResolvedValueOnce({
                assistantText: 'Proposing approved worldinfo + regex writes',
                toolCalls: [
                    { name: TOOL_NAMES.WORLDINFO_REPLACE_ENTRIES, args: { book_name: 'HarborLore', entries: [{ comment: 'Approved Entry', content: 'Approved body' }] }, raw: { id: 'a1' } },
                    { name: TOOL_NAMES.REGEX_CREATE_SCRIPT, args: { scope: 'global', scriptName: 'Approved Regex', findRegex: '/x/g', replaceString: 'y', placement: [2] }, raw: { id: 'a2' } },
                ],
            })
            .mockResolvedValueOnce({
                assistantText: 'Approved writes committed.',
                toolCalls: [],
            });

        input.value = 'Try again and I will approve';
        document.querySelector('[data-studio-action="send"]').click();
        await flushMicrotasks(8);

        const approvalCards = document.querySelectorAll('.card-app-studio-chat-msg.approval');
        const secondApproval = approvalCards[approvalCards.length - 1];
        expect(secondApproval).not.toBeNull();
        expect(saveWorldInfoCalls).toHaveLength(0);

        secondApproval.querySelector('[data-approval-action="approve"]').click();
        await flushMicrotasks(10);

        expect(saveWorldInfoCalls).toHaveLength(1);
        expect(Object.values(worldBooksStore.get('HarborLore').entries).map(e => e.comment)).toEqual(['Approved Entry']);
        expect(extensionSettings.regex.map(r => r.scriptName)).toEqual(['Existing Global Rule', 'Approved Regex']);
    });

    test('4. listens to CHAT_CHANGED to switch Studio character files/session and close on group chat', async () => {
        ensureCharFiles('alice').set('alice-panel.js', 'export const who = "alice";\n');
        ensureCharFiles('bob').set('bob-widget.js', 'export const who = "bob";\n');
        characterStateStore.set('alice.png', new Map([
            ['cardapp_studio_sessions', {
                version: 2,
                sessions: [{ id: 's-alice', summary: 'Alice chat', createdAt: 100, updatedAt: 200 }],
            }],
            ['cardapp_studio_session_s-alice', {
                id: 's-alice',
                summary: 'Alice chat',
                createdAt: 100,
                updatedAt: 200,
                messages: [{ role: 'user', content: 'Build Alice lantern UI' }],
            }],
        ]));
        characterStateStore.set('bob.png', new Map([
            ['cardapp_studio_sessions', {
                version: 2,
                sessions: [{ id: 's-bob', summary: 'Bob chat', createdAt: 300, updatedAt: 400 }],
            }],
            ['cardapp_studio_session_s-bob', {
                id: 's-bob',
                summary: 'Bob chat',
                createdAt: 300,
                updatedAt: 400,
                messages: [{ role: 'user', content: 'Build Bob compass HUD' }],
            }],
        ]));

        await openStudioWithoutCodeMirror('alice');
        expect(document.querySelector('[data-studio-file-list]').textContent).toContain('alice-panel.js');
        expect(document.querySelector('[data-studio-chat]').textContent).toContain('Build Alice lantern UI');

        // Switch active character in main UI to Bob and emit CHAT_CHANGED
        activeCharacterId = 1;
        await eventSource.emit(mockCtx.eventTypes.CHAT_CHANGED);
        await flushMicrotasks(8);

        expect(document.getElementById('card-app-studio-left')).not.toBeNull();
        expect(document.querySelector('[data-studio-file-list]').textContent).toContain('bob-widget.js');
        expect(document.querySelector('[data-studio-file-list]').textContent).not.toContain('alice-panel.js');
        expect(document.querySelector('[data-studio-chat]').textContent).toContain('Build Bob compass HUD');
        expect(document.querySelector('[data-studio-chat]').textContent).not.toContain('Build Alice lantern UI');

        // Switch to group chat and emit CHAT_CHANGED -> closes Studio cleanly
        activeGroupId = 'group-harbor';
        await eventSource.emit(mockCtx.eventTypes.CHAT_CHANGED);
        await flushMicrotasks(8);

        expect(document.getElementById('card-app-studio-left')).toBeNull();
        expect(document.body.classList.contains('card-app-studio-active')).toBe(false);
    });

    test('5. recognizes native AbortController DOMException AbortError as cancellation instead of error', async () => {
        ensureCharFiles('alice').set('index.js', 'export function init() {}\n');
        await openStudioWithoutCodeMirror('alice');

        generateTaskMock.mockImplementationOnce(({ abortSignal }) => new Promise((_resolve, reject) => {
            abortSignal.addEventListener('abort', () => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
            }, { once: true });
        }));

        const input = document.querySelector('[data-studio-input]');
        input.value = 'Cancel me mid-flight';
        document.querySelector('[data-studio-action="send"]').click();
        await flushMicrotasks(3);

        document.querySelector('[data-studio-action="stop"]').click();
        await flushMicrotasks(8);

        const chatText = document.querySelector('[data-studio-chat]').textContent;
        expect(chatText).toContain('(Request cancelled)');
        expect(chatText).not.toContain('Error: The operation was aborted.');
    });

    test('6. orchestrator override tools route through getExtensionApi("orchestrator") without reading extensionSettings.orchestrator', async () => {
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

    test('7. Studio Escape guard respects IME, open Popup, dialog backdrop, and lightbox, and delete uses async Popup.show.confirm', async () => {
        await openStudioWithoutCodeMirror('alice');
        expect(document.getElementById('card-app-studio-left')).not.toBeNull();

        // 1. IME composition Escape (keyCode 229) must not close studio
        const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        Object.defineProperty(imeEsc, 'keyCode', { value: 229 });
        document.dispatchEvent(imeEsc);
        expect(document.getElementById('card-app-studio-left')).not.toBeNull();

        // 2. Active Popup.util.isPopupOpen() must not close studio
        mockCtx.Popup.util.isPopupOpen.mockReturnValue(true);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.getElementById('card-app-studio-left')).not.toBeNull();
        mockCtx.Popup.util.isPopupOpen.mockReturnValue(false);

        // 3. Open .lw-dialog-backdrop must not close studio
        const bd = document.createElement('div');
        bd.className = 'lw-dialog-backdrop';
        document.body.appendChild(bd);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.getElementById('card-app-studio-left')).not.toBeNull();
        bd.remove();

        // 4. Open .lw-att-lightbox must not close studio
        const lb = document.createElement('div');
        lb.className = 'lw-att-lightbox';
        document.body.appendChild(lb);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.getElementById('card-app-studio-left')).not.toBeNull();
        lb.remove();

        // 5. Escape with no nested overlay closes studio
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.getElementById('card-app-studio-left')).toBeNull();
    });

    test('8. applyPatch refuses indentation-mismatch fuzzy fallback and rejects ambiguous duplicate anchors', async () => {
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

    test('9. character_update_orchestrator returns ok:false when card has no saved orchestrator mode', async () => {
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
