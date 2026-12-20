/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import lodash from 'lodash';
import { createEngine } from '../../public/scripts/lib/edits/engine.js';
import { createSetOp } from '../../public/scripts/lib/edits/ops/set.js';
import { createUnsetOp } from '../../public/scripts/lib/edits/ops/unset.js';
import { createCardAppPatchFileOp } from '../../public/scripts/extensions/character-editor-assistant/studio/cardapp-patch-op.js';
import { createCardAppRenameFileOp } from '../../public/scripts/extensions/character-editor-assistant/studio/cardapp-rename-op.js';

let nextPopupAction = null;

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    POPUP_TYPE: { CONFIRM: 2, TEXT: 1 },
    Popup: class MockPopup {
        constructor(content, _type, _input, options) {
            this.content = content;
            this.options = options;
        }
        async show() {
            if (typeof nextPopupAction === 'function') {
                return await nextPopupAction(this.content, this.options);
            }
            return 1;
        }
    },
}));

const { showConflictResolution } = await import('../../public/scripts/lib/edits/conflict-ui.js');

const editsEngine = createEngine({
    get: lodash.get,
    set: lodash.set,
    unset: lodash.unset,
    isEqual: lodash.isEqual,
    cloneDeep: lodash.cloneDeep,
});

const applyPatchExact = (content, oldText, newText) => (
    content.includes(oldText) ? content.replace(oldText, newText) : null
);

editsEngine.registerOp('set', createSetOp());
editsEngine.registerOp('unset', createUnsetOp());
editsEngine.registerOp('cardapp_patch_file', createCardAppPatchFileOp({ applyPatch: applyPatchExact }));
editsEngine.registerOp('cardapp_rename_file', createCardAppRenameFileOp());

const filesStore = new Map();
const savedFiles = [];
const generateTaskMock = jest.fn();
let showConflictResolutionImpl = (...args) => showConflictResolution(...args);

const mockCtx = {
    characters: [{ avatar: 'alice.png', name: 'Alice', data: {} }],
    characterId: 0,
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: jest.fn(),
    getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey || '').replace(/\.png$/i, ''),
    extensionSettings: {
        character_editor_assistant: {
            cardAppStudioSystemPrompt: 'Studio conflict test prompt',
            toolCallRetryMax: 2,
        },
    },
    getExtensionApi: () => null,
    worldInfoEntry: { create: () => {}, delete: () => {} },
    chatWorldInfo: { getNames: () => [], globalSelection: [] },
    getWorldInfoNames: () => [],
    loadWorldInfo: async () => null,
    saveWorldInfo: async () => {},
    createWorldBook: async () => true,
    charUpdatePrimaryWorld: async () => true,
    getCharaAuxWorlds: () => [],
    importEmbeddedWorldInfo: async () => ({}),
    getCharacterEmbeddedWorld: () => null,
    SlashCommandParser: { commands: {} },
    writeExtensionField: async () => true,
    uuidv4: () => 'uuid-conflict-1',
    translate: s => String(s ?? ''),
    generateTask: (...args) => generateTaskMock(...args),
    edits: {
        applyEdits: (...args) => editsEngine.applyEdits(...args),
        showConflictResolution: (...args) => showConflictResolutionImpl(...args),
    },
};

globalThis.Luker = { getContext: () => mockCtx };

let sendAIMessage;
let TOOL_NAMES;

beforeAll(async () => {
    globalThis.fetch = jest.fn(async (url, init = {}) => {
        const strUrl = String(url);
        const method = String(init?.method || 'GET').toUpperCase();
        const fileMatch = strUrl.match(/^\/api\/card-app\/([^/]+)\/(.+)$/);
        if (fileMatch && fileMatch[2] !== 'files' && fileMatch[2] !== 'rename') {
            const path = decodeURIComponent(fileMatch[2]);
            if (method === 'GET') {
                if (!filesStore.has(path)) {
                    return { ok: false, status: 404, text: async () => 'not found', json: async () => ({ error: 'not found' }) };
                }
                const content = filesStore.get(path);
                // Simulate concurrent drift after the first write_file baseline read if configured
                if (typeof globalThis.__onFileRead === 'function') {
                    globalThis.__onFileRead(path);
                }
                return { ok: true, status: 200, text: async () => content };
            }
            if (method === 'PUT') {
                const body = JSON.parse(String(init.body || '{}'));
                filesStore.set(path, body.content);
                savedFiles.push({ path, content: body.content });
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
        }
        return { ok: true, status: 200, text: async () => '', json: async () => ({ ok: true }) };
    });

    ({ sendAIMessage, TOOL_NAMES } = await import('../../public/scripts/extensions/character-editor-assistant/studio/ai-chat.js'));
});

beforeEach(() => {
    filesStore.clear();
    savedFiles.length = 0;
    generateTaskMock.mockReset();
    nextPopupAction = null;
    showConflictResolutionImpl = (...args) => showConflictResolution(...args);
    delete globalThis.__onFileRead;
});

describe('CardApp Studio conflict resolution', () => {
    test('write_file conflict resolved with apply-mine rebases onto live and commits proposed content', async () => {
        filesStore.set('app.js', 'const v = 1;');
        let readCount = 0;
        globalThis.__onFileRead = (path) => {
            if (path === 'app.js' && ++readCount === 1) {
                // Drift happens between executeTool baseline read and loadCardAppFilesLive
                filesStore.set('app.js', 'const v = 2; // live drift');
            }
        };

        nextPopupAction = (container) => {
            const applyRadio = container.querySelector('input[name="merge-0"][value="apply-mine"]');
            expect(applyRadio).not.toBeNull();
            applyRadio.checked = true;
            return 1;
        };

        generateTaskMock
            .mockResolvedValueOnce({
                assistantText: 'Updating app.js',
                toolCalls: [{
                    id: 'tc-write-1',
                    name: TOOL_NAMES.WRITE_FILE,
                    args: { path: 'app.js', content: 'const v = 3; // ai proposed' },
                }],
            })
            .mockResolvedValueOnce({ assistantText: 'All done', toolCalls: [] });

        const toolResults = [];
        const messages = [];
        const res = await sendAIMessage('alice', messages, 'Update app.js', {
            systemPrompt: 'Studio prompt',
            onPendingApproval: async () => true,
            onToolCall: (_name, _args, result) => toolResults.push(result),
        });

        expect(savedFiles).toEqual([{ path: 'app.js', content: 'const v = 3; // ai proposed' }]);
        expect(filesStore.get('app.js')).toBe('const v = 3; // ai proposed');
        expect(res.modifiedFiles).toEqual(['app.js']);
        expect(toolResults).toEqual([
            expect.objectContaining({
                ok: true,
                message: expect.stringContaining('apply-mine'),
            }),
        ]);
    });

    test('cardapp_patch_file anchor conflict hides apply-mine, prefills live text, preserves raw JSON string on manual edit, and commits', async () => {
        const liveJson = '{\n  "version": 2,\n  "title": "Live"\n}';
        const mergedJson = '{\n  "version": 3,\n  "title": "Merged"\n}';
        filesStore.set('manifest.json', liveJson);

        nextPopupAction = (container) => {
            // apply-mine must NOT be offered for an unmatchable anchor conflict
            expect(container.querySelector('input[name="merge-0"][value="apply-mine"]')).toBeNull();
            const manualRadio = container.querySelector('input[name="merge-0"][value="manual"]');
            expect(manualRadio).not.toBeNull();
            const textarea = container.querySelector('.luker-studio-merge-manual');
            expect(textarea).not.toBeNull();
            expect(textarea.value).toBe(liveJson);
            manualRadio.checked = true;
            textarea.value = mergedJson;
            return 1;
        };

        generateTaskMock
            .mockResolvedValueOnce({
                assistantText: 'Patching manifest.json',
                toolCalls: [{
                    id: 'tc-patch-1',
                    name: TOOL_NAMES.PATCH_FILE,
                    args: {
                        path: 'manifest.json',
                        old_text: '"version": 1',
                        new_text: '"version": 3',
                    },
                }],
            })
            .mockResolvedValueOnce({ assistantText: 'Merged', toolCalls: [] });

        const toolResults = [];
        const messages = [];
        const res = await sendAIMessage('alice', messages, 'Patch manifest', {
            systemPrompt: 'Studio prompt',
            onPendingApproval: async () => true,
            onToolCall: (_name, _args, result) => toolResults.push(result),
        });

        expect(savedFiles).toEqual([{ path: 'manifest.json', content: mergedJson }]);
        expect(typeof filesStore.get('manifest.json')).toBe('string');
        expect(res.modifiedFiles).toEqual(['manifest.json']);
        expect(toolResults).toEqual([
            expect.objectContaining({
                ok: true,
                message: expect.stringContaining('manual'),
            }),
        ]);
    });

    test('returns honest apply_failed error instead of silently skipping when unresolvable conflict remains', async () => {
        filesStore.set('broken.js', 'const a = 1;');
        showConflictResolutionImpl = async (conflicts) => conflicts.map(c => ({
            decision: 'apply-mine',
            edit: c.edit,
        }));

        generateTaskMock
            .mockResolvedValueOnce({
                assistantText: 'Patching broken.js',
                toolCalls: [{
                    id: 'tc-patch-fail',
                    name: TOOL_NAMES.PATCH_FILE,
                    args: {
                        path: 'broken.js',
                        old_text: 'const missing = 0;',
                        new_text: 'const missing = 2;',
                    },
                }],
            })
            .mockResolvedValueOnce({ assistantText: 'Understood', toolCalls: [] });

        const toolResults = [];
        const messages = [];
        await sendAIMessage('alice', messages, 'Patch broken', {
            systemPrompt: 'Studio prompt',
            onPendingApproval: async () => true,
            onToolCall: (_name, _args, result) => toolResults.push(result),
        });

        expect(savedFiles).toEqual([]);
        expect(toolResults).toEqual([
            expect.objectContaining({
                ok: false,
                error: expect.stringContaining('unresolved conflicts'),
            }),
        ]);
    });
});
