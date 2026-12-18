// Group-chat scenario of atomic checkpoint creation — verifies group target,
// group.chats sync from server response, and settle/emit order.

import '@jest/globals';
import {
    loadBookmarks,
    state,
    calls,
    settleSpy,
    emitSpy,
    saveConditionalSpy,
    refreshSnapshotSpy,
    resetCallsAndFetch,
} from './_mocks/checkpoint-module-stack.js';

let bookmarks;
beforeAll(async () => {
    bookmarks = await loadBookmarks({
        selected_group: '7',
        groups: [{ id: '7', chat_id: 'group-chat', chats: ['group-chat'], name: 'Party' }],
        chat: [
            { name: 'Ari', is_user: false, is_system: false },
            { name: 'Bo', is_user: false, is_system: false },
        ],
        characters: [{ avatar: 'x.png', chat: 'x', name: 'X' }],
        chat_metadata: {},
    });
});

test('group checkpoint calls /api/chats/branch atomically and emits with group chat targets', async () => {
    resetCallsAndFetch(async (url) => {
        if (url === '/api/chats/branch') {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    newChatFile: 'Ckpt B',
                    updatedGroup: { id: '7', chat_id: 'group-chat', chats: ['group-chat', 'Ckpt B'], name: 'Party' },
                    sourceMessageExtra: { bookmark_link: 'Ckpt B' },
                }),
            };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    });

    const name = await bookmarks.createNewBookmark(1, { forceName: 'Ckpt B' });
    expect(name).toBe('Ckpt B');
    expect(state.groups[0].chats).toEqual(['group-chat', 'Ckpt B']);
    expect(state.chat[1].extra).toEqual({ bookmark_link: 'Ckpt B' });

    const branchCall = globalThis.fetch.mock.calls.find(([u]) => u === '/api/chats/branch');
    expect(branchCall).toBeDefined();
    expect(branchCall[1].headers['X-Idempotency-Key']).toEqual(expect.any(String));
    expect(JSON.parse(branchCall[1].body)).toEqual({
        isGroup: true,
        groupId: '7',
        sourceChatFile: 'group-chat',
        mesId: 1,
        targetChatFile: 'Ckpt B',
        bookmarkName: 'Ckpt B',
        mode: 'checkpoint',
    });

    const expectedPayload = {
        mesId: 1,
        branchName: 'Ckpt B',
        assistantMessageCount: 2,
        sourceTarget: { is_group: true, id: 'group-chat' },
        targetTarget: { is_group: true, id: 'Ckpt B' },
    };
    expect(settleSpy.mock.calls[0][0]).toEqual(expectedPayload);
    expect(emitSpy.mock.calls[0][1]).toEqual(expectedPayload);
    expect(refreshSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(saveConditionalSpy).toHaveBeenCalledTimes(1);

    const order = calls.map(([label]) => label);
    expect(order).toEqual([
        'saveConditional',
        'fetch:/api/chats/branch',
        'refreshSnapshot',
        'settle',
        'emit',
    ]);
});
