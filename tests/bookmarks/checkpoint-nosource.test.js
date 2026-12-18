// Degenerate scenario: the character carries no current chat file (e.g.
// right after import). Without an active source chat file, atomic checkpoint
// creation refuses cleanly without dispatching /api/chats/branch or settle/emit.

import '@jest/globals';
import {
    loadBookmarks,
    settleSpy,
    emitSpy,
    saveConditionalSpy,
    resetCallsAndFetch,
} from './_mocks/checkpoint-module-stack.js';

let bookmarks;
beforeAll(async () => {
    bookmarks = await loadBookmarks({
        characters: [{ avatar: 'chara.png', chat: '', name: 'Ari' }],
        chat: [{ name: 'Ari', is_user: false, is_system: false }],
        this_chid: 0,
        chat_metadata: {},
    });
});

test('checkpoint without a resolvable source chat file refuses cleanly without branch request or events', async () => {
    resetCallsAndFetch(async (url) => {
        if (url === '/api/characters/chats') {
            return { ok: true, status: 200, json: async () => [] };
        }
        return { ok: false, status: 500, json: async () => ({}) };
    });

    const name = await bookmarks.createNewBookmark(0, { forceName: 'Ckpt C' });
    expect(name).toBeNull();
    expect(globalThis.fetch.mock.calls.some(([u]) => u === '/api/chats/branch')).toBe(false);
    expect(settleSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();
    expect(saveConditionalSpy).not.toHaveBeenCalled();
});
