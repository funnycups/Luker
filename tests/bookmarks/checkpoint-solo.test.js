// Solo scenario of atomic checkpoint, branch, and solo-to-group conversion:
//
// Checkpoints & branches delegate atomically to POST /api/chats/branch with an
// X-Idempotency-Key after flushing pending chat edits (saveChatConditional),
// then replay settleBranchCreated(payload) BEFORE emitting CHAT_BRANCH_CREATED.
// Solo-to-group conversion delegates atomically to POST /api/chats/convert-to-group
// after flushing pending chat & settings saves, reconciles settingsDelta, updates
// groups incrementally without getCharacters(), and opens the created group.

import '@jest/globals';
import {
    loadBookmarks,
    state,
    calls,
    settleSpy,
    emitSpy,
    saveConditionalSpy,
    flushSettingsSpy,
    reconcileDeltaSpy,
    refreshSnapshotSpy,
    applyIntegritySpy,
    seedMetadataSnapshotSpy,
    seedMessageSnapshotSpy,
    resolveChatStateTargetSpy,
    printCharactersSpy,
    getCharactersSpy,
    setActiveGroupSpy,
    openGroupByIdSpy,
    resetCallsAndFetch,
} from './_mocks/checkpoint-module-stack.js';

let bookmarks;
beforeAll(async () => {
    bookmarks = await loadBookmarks({
        chat: [
            { name: 'Ari', is_user: false, is_system: false, mes: 'Hi' },
            { name: 'You', is_user: true, is_system: false, mes: 'Hello', swipes: ['Hello', 'Hey'], swipe_id: 0 },
            { name: 'Ari', is_user: false, is_system: false, mes: 'Bye' },
        ],
        characters: [{ avatar: 'chara.png', chat: 'chat-main', name: 'Ari' }],
        this_chid: 0,
        chat_metadata: {},
        groups: [],
    });
});

beforeEach(() => {
    state.chat.splice(
        0,
        state.chat.length,
        { name: 'Ari', is_user: false, is_system: false, mes: 'Hi' },
        { name: 'You', is_user: true, is_system: false, mes: 'Hello', swipes: ['Hello', 'Hey'], swipe_id: 0 },
        { name: 'Ari', is_user: false, is_system: false, mes: 'Bye' },
    );
    state.characters.splice(0, state.characters.length, { avatar: 'chara.png', chat: 'chat-main', name: 'Ari' });
    state.this_chid = 0;
    state.groups.splice(0, state.groups.length);
});

test('solo checkpoint calls /api/chats/branch atomically, settles floor-state, and emits CHAT_BRANCH_CREATED', async () => {
    resetCallsAndFetch(async (url) => {
        if (url === '/api/characters/chats') {
            return { ok: true, status: 200, json: async () => [] };
        }
        if (url === '/api/chats/branch') {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    newChatFile: 'Ckpt A',
                    updatedGroup: null,
                    sourceMessageExtra: { bookmark_link: 'Ckpt A' },
                }),
            };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    });

    const name = await bookmarks.createNewBookmark(1, { forceName: 'Ckpt A' });
    expect(name).toBe('Ckpt A');
    expect(state.chat[1].extra).toEqual({ bookmark_link: 'Ckpt A' });

    const branchCall = globalThis.fetch.mock.calls.find(([u]) => u === '/api/chats/branch');
    expect(branchCall).toBeDefined();
    const [, init] = branchCall;
    expect(init.method).toBe('POST');
    expect(init.headers['X-Idempotency-Key']).toEqual(expect.any(String));
    expect(JSON.parse(init.body)).toEqual({
        isGroup: false,
        avatarUrl: 'chara.png',
        sourceChatFile: 'chat-main',
        mesId: 1,
        targetChatFile: 'Ckpt A',
        bookmarkName: 'Ckpt A',
        mode: 'checkpoint',
    });

    const expectedPayload = {
        mesId: 1,
        branchName: 'Ckpt A',
        assistantMessageCount: 1,
        sourceTarget: { is_group: false, avatar_url: 'chara.png', file_name: 'chat-main' },
        targetTarget: { is_group: false, avatar_url: 'chara.png', file_name: 'Ckpt A' },
    };
    expect(settleSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy.mock.calls[0][0]).toEqual(expectedPayload);
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy.mock.calls[0][0]).toBe('chat_branch_created');
    expect(emitSpy.mock.calls[0][1]).toEqual(expectedPayload);
    expect(refreshSnapshotSpy).toHaveBeenCalledTimes(1);
    expect(saveConditionalSpy).toHaveBeenCalledTimes(1);

    const order = calls.map(([label]) => label);
    expect(order).toEqual([
        'fetch:/api/characters/chats',
        'saveConditional',
        'fetch:/api/chats/branch',
        'refreshSnapshot',
        'settle',
        'emit',
    ]);
});

test('solo branch calls /api/chats/branch with swipeId and settles before CHAT_BRANCH_CREATED', async () => {
    resetCallsAndFetch(async (url) => {
        if (url === '/api/chats/branch') {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    newChatFile: 'chat-main - Branch #1',
                    updatedGroup: null,
                    sourceMessageExtra: { branches: ['chat-main - Branch #1'] },
                }),
            };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    });

    const name = await bookmarks.createBranch(1, { swipeId: 1 });
    expect(name).toBe('chat-main - Branch #1');
    expect(state.chat[1].extra).toEqual({ branches: ['chat-main - Branch #1'] });

    const branchCall = globalThis.fetch.mock.calls.find(([u]) => u === '/api/chats/branch');
    expect(branchCall).toBeDefined();
    expect(branchCall[1].headers['X-Idempotency-Key']).toEqual(expect.any(String));
    expect(JSON.parse(branchCall[1].body)).toEqual({
        isGroup: false,
        avatarUrl: 'chara.png',
        sourceChatFile: 'chat-main',
        mesId: 1,
        swipeId: 1,
        mode: 'branch',
    });

    expect(calls.map(([label]) => label)).toEqual([
        'saveConditional',
        'fetch:/api/chats/branch',
        'refreshSnapshot',
        'settle',
        'emit',
    ]);
});

test('convertSoloToGroupChat invokes /api/chats/convert-to-group, reconciles settings delta, updates groups incrementally without getCharacters', async () => {
    const serverGroup = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        name: 'Group: Ari',
        members: ['chara.png'],
        chats: ['2026-12-17@10h00m00s000ms'],
        chat_id: '2026-12-17@10h00m00s000ms',
    };
    const settingsOps = [{ op: 'add', path: `/tag_map/${serverGroup.id}`, value: ['t1'] }];

    resetCallsAndFetch(async (url) => {
        if (url === '/api/chats/convert-to-group') {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    group: serverGroup,
                    chatId: serverGroup.chat_id,
                    settingsDelta: { operations: settingsOps },
                }),
            };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    });

    await bookmarks.convertSoloToGroupChat();

    expect(getCharactersSpy).not.toHaveBeenCalled();
    expect(saveConditionalSpy).toHaveBeenCalledTimes(1);
    expect(flushSettingsSpy).toHaveBeenCalledTimes(1);
    expect(reconcileDeltaSpy).toHaveBeenCalledWith(settingsOps);
    expect(state.groups).toEqual([serverGroup]);
    expect(printCharactersSpy).toHaveBeenCalledWith(false);
    expect(setActiveGroupSpy).toHaveBeenCalledWith(serverGroup.id);
    expect(openGroupByIdSpy).toHaveBeenCalledWith(serverGroup.id, { skipSwitchGuard: true });

    const convertCall = globalThis.fetch.mock.calls.find(([u]) => u === '/api/chats/convert-to-group');
    expect(convertCall).toBeDefined();
    expect(convertCall[1].headers['X-Idempotency-Key']).toEqual(expect.any(String));
    expect(JSON.parse(convertCall[1].body)).toEqual({
        avatarUrl: 'chara.png',
        chatFile: 'chat-main',
        groupName: 'Group: Ari',
        members: ['chara.png'],
    });
});

test('failed /api/chats/branch or /api/chats/convert-to-group leaves client state unchanged and suppresses events', async () => {
    resetCallsAndFetch(async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: 'storage_read_only' }),
    }));

    const branchResult = await bookmarks.createBranch(1);
    expect(branchResult).toBeUndefined();
    expect(state.chat[1].extra).toBeUndefined();
    expect(settleSpy).not.toHaveBeenCalled();
    expect(emitSpy).not.toHaveBeenCalled();

    await bookmarks.convertSoloToGroupChat();
    expect(state.groups).toEqual([]);
    expect(reconcileDeltaSpy).not.toHaveBeenCalled();
    expect(openGroupByIdSpy).not.toHaveBeenCalled();
});

test('branchChatAtomic skips redundant refreshChatWriteSnapshotsFromServer when server returns sourceIntegrity', async () => {
    resetCallsAndFetch(async (url) => {
        if (url === '/api/chats/branch') {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    newChatFile: 'FastBranch',
                    updatedGroup: null,
                    sourceIntegrity: 'srv-integrity-uuid-99',
                    sourceMessageExtra: { branches: ['FastBranch'] },
                }),
            };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    });

    const created = await bookmarks.createBranch(1);
    expect(created).toBe('FastBranch');
    expect(refreshSnapshotSpy).not.toHaveBeenCalled();
    expect(resolveChatStateTargetSpy).toHaveBeenCalledTimes(1);
    expect(applyIntegritySpy).toHaveBeenCalledTimes(1);
    expect(applyIntegritySpy).toHaveBeenCalledWith(
        { integrity: 'srv-integrity-uuid-99' },
        { is_group: false, id: 'chat-main' },
        state.chat_metadata,
    );
    expect(seedMetadataSnapshotSpy).toHaveBeenCalledWith({ is_group: false, id: 'chat-main' }, state.chat_metadata);
    expect(seedMessageSnapshotSpy).toHaveBeenCalledWith({ is_group: false, id: 'chat-main' }, state.chat);
});
