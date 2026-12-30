// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';
import lodash from 'lodash';
import { createEngine } from '../../public/scripts/lib/edits/engine.js';
import { createSetOp } from '../../public/scripts/lib/edits/ops/set.js';
import { createUnsetOp } from '../../public/scripts/lib/edits/ops/unset.js';
import { createCardAppPatchFileOp } from '../../public/scripts/extensions/card-app/studio/cardapp-patch-op.js';
import { createCardAppRenameFileOp } from '../../public/scripts/extensions/card-app/studio/cardapp-rename-op.js';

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
let showConflictResolutionImpl = async () => null;

const mockCtx = {
    characters: [{ avatar: 'alice.png', name: 'Alice', data: {} }],
    characterId: 0,
    getRequestHeaders: () => ({}),
    saveSettingsDebounced: jest.fn(),
    getCharaFilename: (_chid, opts) => String(opts?.manualAvatarKey || '').replace(/\.png$/i, ''),
    extensionSettings: {
        card_app: {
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

    ({ sendAIMessage, TOOL_NAMES } = await import('../../public/scripts/extensions/card-app/studio/ai-chat.js'));
});

beforeEach(() => {
    filesStore.clear();
    savedFiles.length = 0;
    generateTaskMock.mockReset();
    showConflictResolutionImpl = async () => null;
});

describe('CardApp Studio conflict resolution', () => {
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
