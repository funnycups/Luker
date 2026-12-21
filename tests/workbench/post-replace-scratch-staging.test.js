// SPDX-License-Identifier: AGPL-3.0-or-later

import { jest } from '@jest/globals';

describe('workbench post-replace scratch staging and unified Ask launch', () => {
    const prevLuker = globalThis.Luker;
    const prevFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.Luker = prevLuker;
        globalThis.fetch = prevFetch;
        jest.resetModules();
    });

    test('stages previous-book.json and incoming-book.json into /scratch/post-replace/ and opens unified Ask with a concise visible prompt', async () => {
        const writeCalls = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            writeCalls.push({ url, method: init?.method, body: JSON.parse(init?.body || '{}') });
            return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true }),
            };
        });

        const openMock = jest.fn(async () => ({ opened: true }));
        const recordHistoryMock = jest.fn(() => 'hist-pr-1');
        const rebindMock = jest.fn(async () => true);
        const deleteWorldBookMock = jest.fn(async () => true);
        const ownership = { isCurrent: () => true, world: { version: 7 } };
        const importEmbeddedBookMock = jest.fn(async () => ({
            imported: true,
            bound: true,
            bookName: 'NewBook',
            ownership,
        }));

        const targetChar = {
            name: 'Alice',
            avatar: 'alice.png',
            data: {
                name: 'Alice',
                extensions: { world: 'NewBook' },
                character_book: {
                    name: 'NewBook',
                    entries: [{ id: 1, keys: ['forest'], content: 'Incoming forest lore.' }],
                },
            },
        };

        const ctx = {
            characters: [targetChar],
            getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok' }),
            getWorldInfoNames: () => ['OldBook'],
            convertCharacterBook: (book) => ({
                entries: Object.fromEntries(book.entries.map((e, i) => [String(i), { uid: i, key: e.keys, content: e.content }])),
            }),
            loadWorldInfo: jest.fn(async () => ({ entries: {} })),
            importEmbeddedBookForCharacter: importEmbeddedBookMock,
            rebindPreviousPrimaryBook: rebindMock,
            deleteWorldBook: deleteWorldBookMock,
            aiBridge: { getTabId: () => 'tab-42' },
            getExtensionApi: (name) => (name === 'workbench' ? { apiVersion: 1, open: openMock } : null),
        };
        globalThis.Luker = { getContext: () => ctx };

        const { buildPostReplaceMergeAction } = await import('../../public/scripts/extensions/workbench/post-replace/merge-action.js');
        const action = buildPostReplaceMergeAction({
            getContext: () => ctx,
            recordHistory: recordHistoryMock,
        });

        expect(action.id).toBe('workbench-post-replace-merge');
        await action.run({
            characterId: 0,
            character: targetChar,
            previousCharacter: {
                name: 'Alice',
                avatar: 'alice.png',
                data: { name: 'Alice', extensions: { world: 'OldBook' } },
            },
            previousLorebookSnapshot: {
                bookName: 'OldBook',
                entries: {
                    0: { uid: 0, comment: 'Hand-edited note', key: ['secret'], content: 'My custom user note.' },
                },
            },
        });

        expect(importEmbeddedBookMock).toHaveBeenCalledTimes(1);

        // Must stage both previous-book.json and incoming-book.json via POST /api/ai/vfs/write
        const vfsWrites = writeCalls.filter(c => c.url === '/api/ai/vfs/write');
        const paths = vfsWrites.map(c => c.body.path);
        expect(paths).toContain('/scratch/post-replace/previous-book.json');
        expect(paths).toContain('/scratch/post-replace/incoming-book.json');

        const prevWrite = vfsWrites.find(c => c.body.path === '/scratch/post-replace/previous-book.json');
        const nextWrite = vfsWrites.find(c => c.body.path === '/scratch/post-replace/incoming-book.json');
        expect(prevWrite.body.tabId).toBe('tab-42');
        expect(prevWrite.body.sessionId).toBeTruthy();
        expect(nextWrite.body.sessionId).toBe(prevWrite.body.sessionId);
        expect(JSON.parse(prevWrite.body.content).bookName).toBe('OldBook');
        expect(JSON.parse(prevWrite.body.content).entries['0'].content).toBe('My custom user note.');
        expect(JSON.parse(nextWrite.body.content).bookName).toBe('NewBook');
        expect(JSON.parse(nextWrite.body.content).entries['0'].content).toBe('Incoming forest lore.');

        // Must record undoable history entry for the book import/rebind
        expect(recordHistoryMock).toHaveBeenCalledTimes(1);
        const historyEntry = recordHistoryMock.mock.calls[0][0];
        expect(typeof historyEntry.undo).toBe('function');

        // Must open unified Workbench Ask with the same sessionId and a concise visible prompt
        expect(openMock).toHaveBeenCalledTimes(1);
        const openOpts = openMock.mock.calls[0][0];
        expect(openOpts.page).toBe('ask');
        expect(openOpts.sessionId).toBe(prevWrite.body.sessionId);
        expect(openOpts.newSession).toBe(true);
        expect(openOpts.autoSend).toBe(true);
        expect(openOpts.hideSeedFromUi).not.toBe(true);
        expect(openOpts.seedPrompt).toContain('/scratch/post-replace/previous-book.json');
        expect(openOpts.seedPrompt).toContain('/scratch/post-replace/incoming-book.json');
        // Prompt must stay concise — not dump raw book entries verbatim
        expect(openOpts.seedPrompt).not.toContain('My custom user note.');
        expect(openOpts.seedPrompt).not.toContain('Incoming forest lore.');

        // Triggering the recorded history undo restores the previous primary book and deletes the imported one
        await historyEntry.undo();
        expect(rebindMock).toHaveBeenCalledWith(0, 'OldBook', targetChar, { ownership });
        expect(deleteWorldBookMock).toHaveBeenCalledWith('NewBook', { expectedVersion: 7, onlyIfUnbound: true });
    });

    test('rolls back materialized book import and never records Change History when wb.open fails or returns falsy', async () => {
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ok: true }),
        }));

        const openMock = jest.fn(async () => false);
        const recordHistoryMock = jest.fn(() => 'hist-should-not-exist');
        const rebindMock = jest.fn(async () => true);
        const deleteWorldBookMock = jest.fn(async () => true);
        const ownership = { isCurrent: () => true, world: { version: 3 } };
        const importEmbeddedBookMock = jest.fn(async () => ({
            imported: true,
            bound: true,
            bookName: 'RollbackBook',
            ownership,
        }));

        const targetChar = {
            name: 'Bob',
            avatar: 'bob.png',
            data: {
                name: 'Bob',
                extensions: { world: 'RollbackBook' },
                character_book: {
                    name: 'RollbackBook',
                    entries: [{ id: 1, keys: ['gate'], content: 'Incoming gate lore.' }],
                },
            },
        };

        const ctx = {
            characters: [targetChar],
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getWorldInfoNames: () => ['OldBobBook'],
            convertCharacterBook: (book) => ({
                entries: Object.fromEntries(book.entries.map((e, i) => [String(i), { uid: i, key: e.keys, content: e.content }])),
            }),
            loadWorldInfo: jest.fn(async () => ({ entries: {} })),
            importEmbeddedBookForCharacter: importEmbeddedBookMock,
            rebindPreviousPrimaryBook: rebindMock,
            deleteWorldBook: deleteWorldBookMock,
            aiBridge: { getTabId: () => 'tab-99' },
            getExtensionApi: (name) => (name === 'workbench' ? { apiVersion: 1, open: openMock } : null),
        };
        globalThis.Luker = { getContext: () => ctx };

        const { buildPostReplaceMergeAction } = await import('../../public/scripts/extensions/workbench/post-replace/merge-action.js');
        const action = buildPostReplaceMergeAction({
            getContext: () => ctx,
            recordHistory: recordHistoryMock,
        });

        await action.run({
            characterId: 0,
            character: targetChar,
            previousCharacter: {
                name: 'Bob',
                avatar: 'bob.png',
                data: { name: 'Bob', extensions: { world: 'OldBobBook' } },
            },
            previousLorebookSnapshot: {
                bookName: 'OldBobBook',
                entries: { 0: { uid: 0, comment: 'Old', key: ['old'], content: 'Old note.' } },
            },
        });

        expect(openMock).toHaveBeenCalledTimes(1);
        expect(rebindMock).toHaveBeenCalledWith(0, 'OldBobBook', targetChar, { ownership });
        expect(deleteWorldBookMock).toHaveBeenCalledWith('RollbackBook', { expectedVersion: 3, onlyIfUnbound: true });
        expect(recordHistoryMock).not.toHaveBeenCalled();

        // Rejection path also rolls back without recording history
        openMock.mockRejectedValueOnce(new Error('open crashed'));
        rebindMock.mockClear();
        deleteWorldBookMock.mockClear();
        await expect(action.run({
            characterId: 0,
            character: targetChar,
            previousCharacter: {
                name: 'Bob',
                avatar: 'bob.png',
                data: { name: 'Bob', extensions: { world: 'OldBobBook' } },
            },
            previousLorebookSnapshot: {
                bookName: 'OldBobBook',
                entries: { 0: { uid: 0, comment: 'Old', key: ['old'], content: 'Old note.' } },
            },
        })).rejects.toThrow('open crashed');
        expect(rebindMock).toHaveBeenCalledTimes(1);
        expect(deleteWorldBookMock).toHaveBeenCalledTimes(1);
        expect(recordHistoryMock).not.toHaveBeenCalled();
    });
});
