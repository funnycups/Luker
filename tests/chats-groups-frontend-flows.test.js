/**
 * @jest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { TextDecoder, TextEncoder } from 'node:util';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;
if (typeof globalThis.fetch !== 'function') {
    const nodeFetch = (await import('node-fetch')).default;
    globalThis.fetch = nodeFetch;
}

const { ENDPOINT_HARNESSES, makeEndpointHarness } = await import('./storage/harness/endpoint-harness.js');
const { router: chatsRouter } = await import('../src/endpoints/chats.js');
const { router: groupsRouter } = await import('../src/endpoints/groups.js');
const { router: mediaRouter } = await import('../src/endpoints/media-cleanup.js');
const { router: trashRouter } = await import('../src/endpoints/trash.js');
const { diskCache } = await import('../src/characters/cache.js');
const { readCharacterChatPointer } = await import('../src/characters/chat-pointer.js');
const { write: writeCardChunk } = await import('../src/character-card-parser.js');
const { createIdempotencyMiddleware } = await import('../src/middleware/idempotency.js');
const { storageErrorHandler } = await import('../src/middleware/storage-errors.js');
const { getChatRepo, getGroupRepo, getSettingsRepo, getWorldInfoRepo, setReadOnly } = await import('../src/storage/index.js');
const { syncWriteGateMiddleware } = await import('../src/sync/in-progress-gate.js');
const {
    createLiveSettingsDeltaController,
    createSettingsSaveCoordinator,
} = await import('../public/scripts/lib/settings-save-coordinator.js');
const {
    executeDeleteCharacterChatFlow,
    executeDeleteGroupChatFlow,
    executeDeleteGroupFlow,
    executeRenameChatFlow,
    fetchGroupChatList,
} = await import('../public/scripts/chats/lifecycle-flows.js');

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function seedCard(charsDir, avatarFile, { name, chat = '' } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        chat,
        description: `Card for ${name}`,
        data: { name, description: `Card for ${name}`, extensions: {} },
    };
    const cardPath = path.join(charsDir, avatarFile);
    fs.writeFileSync(cardPath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return cardPath;
}

function writeMediaFile(targetPath, bytes = 'img-bytes') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, bytes);
    return targetPath;
}

const mockIdentity = (strings, ...vals) => (
    Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)
);

// Minimal boundary mocks solely so chat-merge-split.js can be imported without loading
// the monolithic public/script.js entry bundle into jsdom.
jest.unstable_mockModule('../public/script.js', () => ({
    characters: [],
    confirmChatSwitchGuard: jest.fn(async () => true),
    getCurrentChatId: jest.fn(() => ''),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    openCharacterChat: jest.fn(async () => {}),
    saveChatConditional: jest.fn(async () => {}),
    this_chid: undefined,
}));
jest.unstable_mockModule('../public/scripts/events.js', () => ({
    eventSource: { emit: jest.fn(async () => {}) },
    event_types: { CHAT_MERGED: 'chat_merged', CHAT_SPLIT: 'chat_split' },
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: mockIdentity,
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(),
    Popup: { show: { confirm: jest.fn(async () => 1) } },
    POPUP_TYPE: { CONFIRM: 2 },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
}));
jest.unstable_mockModule('../public/scripts/st-context.js', () => ({
    getContext: () => ({ groups: [] }),
}));
jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    groups: [],
    openGroupChat: jest.fn(async () => {}),
    selected_group: null,
}));

let fetchChatListForContext;
let origFetch;

beforeAll(async () => {
    origFetch = globalThis.fetch;
    ({ fetchChatListForContext } = await import('../public/scripts/chat-merge-split.js'));
});

afterAll(() => {
    diskCache.dispose();
});

describe.each(ENDPOINT_HARNESSES)('atomic chat and group frontend lifecycle flows on $name', ({ mode }) => {
    let harness;
    let idempotency;
    let baseUrl;
    let fetchCalls;

    function ownerObj() {
        return { handle: harness.handle, directories: harness.dirs };
    }

    function createDeltaHarness(initialSettings) {
        let persistedSettings = JSON.parse(JSON.stringify(initialSettings));
        let flushedCount = 0;
        const settingsProxy = JSON.parse(JSON.stringify(initialSettings));
        const coordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => JSON.stringify(settingsProxy),
            getSettingsSnapshot: () => JSON.stringify(persistedSettings),
            rememberSettingsSnapshot: (snap) => { persistedSettings = JSON.parse(snap); },
        });
        const deltaController = createLiveSettingsDeltaController({
            coordinator,
            getMirrors: () => ({
                'world_info_settings.world_info.globalSelect': settingsProxy.world_info_settings?.world_info?.globalSelect,
                'world_info.globalSelect': settingsProxy.world_info?.globalSelect,
                tag_map: settingsProxy.tag_map,
            }),
            getPersistedSettings: () => persistedSettings,
            setPersistedSettings: (next) => {
                persistedSettings = next;
                if (next?.tag_map !== undefined) {
                    settingsProxy.tag_map = next.tag_map;
                }
                if (next?.active_group !== undefined) {
                    settingsProxy.active_group = next.active_group;
                } else {
                    delete settingsProxy.active_group;
                }
                if (next?.world_info_settings?.world_info?.globalSelect !== undefined) {
                    settingsProxy.world_info_settings = settingsProxy.world_info_settings || {};
                    settingsProxy.world_info_settings.world_info = settingsProxy.world_info_settings.world_info || {};
                    settingsProxy.world_info_settings.world_info.globalSelect = next.world_info_settings.world_info.globalSelect;
                }
            },
            isPersistedSettingsSynced: () => true,
        });
        return {
            settingsProxy,
            getPersisted: () => persistedSettings,
            getFlushedCount: () => flushedCount,
            flushPendingSettingsSave: async () => {
                flushedCount += 1;
            },
            reconcileServerSettingsDelta: (ops) => deltaController.reconcile(ops),
        };
    }

    beforeEach(async () => {
        fetchCalls = [];
        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/chats', chatsRouter);
                app.use('/api/groups', groupsRouter);
                app.use('/api/media', mediaRouter);
                app.use('/api/trash', trashRouter);
                app.use(storageErrorHandler);
            },
        });
        baseUrl = `http://127.0.0.1:${harness.server.address().port}`;
        globalThis.fetch = async (url, init = {}) => {
            const urlStr = String(url);
            fetchCalls.push({
                url: urlStr,
                method: init.method || 'GET',
                headers: init.headers || {},
            });
            const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
            return await origFetch(resolved, init);
        };
    });

    afterEach(() => {
        setReadOnly(false);
        globalThis.fetch = origFetch;
        idempotency?.dispose();
        jest.restoreAllMocks();
    });

    test('executeDeleteCharacterChatFlow performs single precheck, atomic delete, delta reconcile, trash undo, and commit-gated CHAT_DELETED', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'ChatCurrent' });
        await worldRepo.save(harness.handle, 'SoloLore', {
            entries: { 0: { uid: 0, key: ['solo'], content: 'Solo lore entry' } },
        });
        const mediaPath = writeMediaFile(path.join(harness.dirs.userImages, 'Alice', 'snap.png'), 'png-data');

        const initialSettings = {
            world_info_settings: { world_info: { globalSelect: ['SoloLore', 'KeepLore'] } },
            world_info: { charLore: [] },
        };
        await settingsRepo.save(harness.handle, initialSettings);

        await chatRepo.save(
            harness.handle,
            'Alice',
            'ChatOld',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'Older chat' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Alice',
            'ChatCurrent',
            { user_name: 'User', character_name: 'Alice', chat_metadata: { world_info: 'SoloLore' } },
            [{
                name: 'Alice',
                is_user: false,
                mes: 'Current chat',
                extra: { media: [{ type: 'image', url: '/user/images/Alice/snap.png' }] },
            }],
            null,
        );

        const delta = createDeltaHarness(initialSettings);
        const characters = [{ name: 'Alice', avatar: 'Alice.png', chat: 'ChatCurrent' }];
        let activeChid = 0;
        const events = [];
        const toasts = [];
        const toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };
        const fetchMediaCandidatesSpy = jest.fn(async (req) => {
            const res = await globalThis.fetch('/api/media/deletion-candidates', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(req),
            });
            return await res.json();
        });
        const promptMediaDeletion = jest.fn(async ({ groups }) => ({
            action: 'delete',
            paths: groups.flatMap((g) => g.items.map((i) => i.path)),
        }));
        const promptBoundLorebooksDeletion = jest.fn(async () => true);
        const transitionToReplacementChat = jest.fn(async (cid, replacement) => {
            characters[cid].chat = replacement;
        });
        const reopenRestoredChat = jest.fn(async (cid, fileBase) => {
            characters[cid].chat = fileBase;
        });
        const refreshVisibleDeletedChatViews = jest.fn(async () => {});
        const syncAfterLorebooksMutated = jest.fn(async () => {});

        const deps = {
            unshallowCharacter: async () => {},
            characters,
            getSelectedGroup: () => null,
            getThisChid: () => activeChid,
            confirmChatSwitchGuard: async () => true,
            fetchMediaDeletionCandidates: fetchMediaCandidatesSpy,
            promptMediaDeletion,
            promptBoundLorebooksDeletion,
            flushPendingSettingsSave: delta.flushPendingSettingsSave,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            reconcileServerSettingsDelta: delta.reconcileServerSettingsDelta,
            syncAfterLorebooksMutated,
            buildDefaultChatName: () => 'Alice - fallback',
            transitionToReplacementChat,
            reopenRestoredChat,
            refreshVisibleDeletedChatViews,
            showUndoToast: (opts) => toasts.push(opts),
            emitEvent: async (type, payload) => { events.push({ type, payload }); },
            eventTypes: { CHAT_DELETED: 'chat_deleted' },
            toastr,
            t: mockIdentity,
        };

        const deleted = await executeDeleteCharacterChatFlow(deps, 0, 'ChatCurrent.jsonl', { mediaPrompt: true });
        expect(deleted).toBe(true);
        expect(fetchMediaCandidatesSpy).toHaveBeenCalledTimes(1);
        expect(promptMediaDeletion).toHaveBeenCalledTimes(1);
        expect(promptBoundLorebooksDeletion).toHaveBeenCalledTimes(1);
        expect(delta.getFlushedCount()).toBe(1);
        expect(transitionToReplacementChat).toHaveBeenCalledWith(0, 'ChatOld');
        expect(syncAfterLorebooksMutated).toHaveBeenCalledTimes(1);
        expect(events).toEqual([]);
        expect(toasts).toHaveLength(1);

        // Verify delete-atomic attached idempotency header and did not touch legacy endpoints.
        const atomicDeleteCall = fetchCalls.find((c) => c.url === '/api/chats/delete-atomic');
        expect(atomicDeleteCall).toBeDefined();
        expect(atomicDeleteCall.headers['X-Idempotency-Key']).toBeTruthy();
        expect(fetchCalls.some((c) => c.url === '/api/chats/delete' || c.url === '/api/chats/get' || c.url === '/api/worldinfo/delete')).toBe(false);

        // Verify server state & live delta after deletion.
        expect(await chatRepo.exists(harness.handle, 'Alice', 'ChatCurrent', { isGroup: false })).toBe(false);
        expect(await worldRepo.get(harness.handle, 'SoloLore')).toBeNull();
        expect(fs.existsSync(mediaPath)).toBe(false);
        expect(delta.settingsProxy.world_info_settings.world_info.globalSelect).toEqual(['KeepLore']);

        // Undo via toast -> restores chat, lorebook, media, PNG chat pointer, settings, and reopens chat.
        await toasts[0].onUndo();
        expect(delta.getFlushedCount()).toBe(2);
        expect(await chatRepo.exists(harness.handle, 'Alice', 'ChatCurrent', { isGroup: false })).toBe(true);
        expect(await worldRepo.get(harness.handle, 'SoloLore')).not.toBeNull();
        expect(fs.existsSync(mediaPath)).toBe(true);
        expect(delta.settingsProxy.world_info_settings.world_info.globalSelect).toEqual(['SoloLore', 'KeepLore']);
        expect((await readCharacterChatPointer(owner, 'Alice.png')).chat).toBe('ChatCurrent');
        expect(reopenRestoredChat).toHaveBeenCalledWith(0, 'ChatCurrent');
        expect(refreshVisibleDeletedChatViews).toHaveBeenCalledWith('ChatCurrent.jsonl');
        expect(events).toEqual([]);

        // Delete again without media prompt and let Undo Toast commit -> CHAT_DELETED emitted only on commit.
        toasts.length = 0;
        const deletedSecond = await executeDeleteCharacterChatFlow(deps, 0, 'ChatOld', { mediaPrompt: false });
        expect(deletedSecond).toBe(true);
        expect(events).toEqual([]);
        await toasts[0].onCommit();
        expect(events).toEqual([{ type: 'chat_deleted', payload: 'ChatOld' }]);
    });

    test('executeDeleteGroupChatFlow preserves concurrent new group chat on Undo and emits GROUP_CHAT_DELETED only on commit', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        const initialGroup = {
            id: 'g-flow',
            name: 'Flow Group',
            members: [],
            disabled_members: [],
            chats: ['gc-1', 'gc-2'],
            chat_id: 'gc-2',
        };
        await groupRepo.save(harness.handle, 'g-flow', initialGroup);
        await chatRepo.save(
            harness.handle,
            '',
            'gc-1',
            { chat_metadata: {} },
            [{ name: 'A', is_user: false, mes: 'One' }],
            null,
            { isGroup: true, groupId: 'gc-1' },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'gc-2',
            { chat_metadata: {} },
            [{ name: 'A', is_user: false, mes: 'Two' }],
            null,
            { isGroup: true, groupId: 'gc-2' },
        );

        const groups = [JSON.parse(JSON.stringify(initialGroup))];
        const delta = createDeltaHarness({ world_info: {} });
        const events = [];
        const toasts = [];
        const openGroupChat = jest.fn(async (gid, cid) => {
            const g = groups.find((x) => x.id === gid);
            if (g) g.chat_id = cid;
        });

        const deps = {
            groups,
            getSelectedGroup: () => 'g-flow',
            confirmChatSwitchGuard: async () => true,
            fetchMediaDeletionCandidates: async () => ({ groups: [], boundLorebooks: [] }),
            promptMediaDeletion: jest.fn(),
            promptBoundLorebooksDeletion: jest.fn(),
            flushPendingSettingsSave: delta.flushPendingSettingsSave,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            reconcileServerSettingsDelta: delta.reconcileServerSettingsDelta,
            syncAfterLorebooksMutated: jest.fn(),
            updateChatMetadata: jest.fn(),
            openGroupChat,
            createNewGroupChat: jest.fn(),
            isPastChatsPopupVisible: () => false,
            displayPastChats: jest.fn(),
            refreshWelcomeScreenIfVisible: jest.fn(),
            showUndoToast: (opts) => toasts.push(opts),
            emitEvent: async (type, payload) => { events.push({ type, payload }); },
            eventTypes: { GROUP_CHAT_DELETED: 'group_chat_deleted' },
            toastr: { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() },
            t: mockIdentity,
        };

        const deleted = await executeDeleteGroupChatFlow(deps, 'g-flow', 'gc-2');
        expect(deleted).toBe(true);
        expect(groups[0].chats).toEqual(['gc-1']);
        expect(openGroupChat).toHaveBeenCalledWith('g-flow', 'gc-1', { skipSwitchGuard: true });
        expect(events).toEqual([]);
        expect(toasts).toHaveLength(1);

        // User creates a brand-new group chat during the Undo window.
        await chatRepo.save(
            harness.handle,
            '',
            'gc-new',
            { chat_metadata: {} },
            [{ name: 'A', is_user: false, mes: 'New concurrent' }],
            null,
            { isGroup: true, groupId: 'gc-new' },
        );
        const serverAfterNew = await groupRepo.get(harness.handle, 'g-flow');
        await groupRepo.save(harness.handle, 'g-flow', {
            ...serverAfterNew,
            chats: [...serverAfterNew.chats, 'gc-new'],
            chat_id: 'gc-new',
        });
        groups[0].chats.push('gc-new');
        groups[0].chat_id = 'gc-new';
        openGroupChat.mockClear();

        await toasts[0].onUndo();
        expect(await chatRepo.exists(harness.handle, '', 'gc-2', { isGroup: true, groupId: 'gc-2' })).toBe(true);
        expect(groups[0].chats).toEqual(expect.arrayContaining(['gc-1', 'gc-new', 'gc-2']));
        expect(groups[0].chat_id).toBe('gc-new');
        // Concurrent new chat became active, so undo must NOT hijack back to gc-2.
        expect(openGroupChat).not.toHaveBeenCalled();

        // Now delete gc-1 cleanly and commit -> emits GROUP_CHAT_DELETED on commit.
        toasts.length = 0;
        await executeDeleteGroupChatFlow(deps, 'g-flow', 'gc-1', { mediaPrompt: false });
        expect(events).toEqual([]);
        await toasts[0].onCommit();
        expect(events).toEqual([{ type: 'group_chat_deleted', payload: 'gc-1' }]);
    });

    test('executeDeleteGroupFlow attaches Undo Toast, preserves event suppression on server failure, reconciles tag_map, restores, and emits GROUP_CHAT_DELETED on commit', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const settingsRepo = getSettingsRepo();

        const groupDoc = {
            id: 'g-del',
            name: 'Delete Me',
            members: ['Alice.png'],
            disabled_members: [],
            chats: ['gd-1', 'gd-2'],
            chat_id: 'gd-1',
        };
        await groupRepo.save(harness.handle, 'g-del', groupDoc);
        for (const cid of groupDoc.chats) {
            await chatRepo.save(
                harness.handle,
                '',
                cid,
                { chat_metadata: {} },
                [{ name: 'Alice', is_user: false, mes: `msg ${cid}` }],
                null,
                { isGroup: true, groupId: cid },
            );
        }
        const initialSettings = {
            tag_map: { 'g-del': ['tag1'], keepGroup: ['tag2'] },
            active_group: 'g-del',
        };
        await settingsRepo.save(harness.handle, initialSettings);

        const groups = [JSON.parse(JSON.stringify(groupDoc))];
        let selectedGroup = 'g-del';
        let activeChid = undefined;
        const delta = createDeltaHarness(initialSettings);
        const events = [];
        const toasts = [];
        const toastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };
        const openGroupById = jest.fn(async (id) => { selectedGroup = id; });
        const teardownDeletedGroupUI = jest.fn(async ({ wasSelectedGroup }) => {
            if (wasSelectedGroup) {
                selectedGroup = null;
            }
        });
        const getGroups = jest.fn(async () => {
            const live = await groupRepo.get(harness.handle, 'g-del');
            groups.splice(0, groups.length, ...(live ? [live] : []));
        });
        const printCharacters = jest.fn(async () => {});

        const deps = {
            groups,
            getSelectedGroup: () => selectedGroup,
            getThisChid: () => activeChid,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: delta.flushPendingSettingsSave,
            reconcileServerSettingsDelta: delta.reconcileServerSettingsDelta,
            bumpChatTransitionEpoch: jest.fn(),
            teardownDeletedGroupUI,
            getGroups,
            printCharacters,
            openGroupById,
            showUndoToast: (opts) => toasts.push(opts),
            emitEvent: async (type, payload) => { events.push({ type, payload }); },
            eventTypes: { GROUP_CHAT_DELETED: 'group_chat_deleted' },
            toastr,
            t: mockIdentity,
        };

        // Failure case (read-only 503): must fail cleanly without emitting GROUP_CHAT_DELETED.
        setReadOnly(true);
        const failed = await executeDeleteGroupFlow(deps, 'g-del');
        expect(failed).toBe(false);
        expect(events).toEqual([]);
        expect(toastr.error).toHaveBeenCalledWith('Storage is currently read-only.');
        expect(await groupRepo.get(harness.handle, 'g-del')).not.toBeNull();

        setReadOnly(false);
        const succeeded = await executeDeleteGroupFlow(deps, 'g-del');
        expect(succeeded).toBe(true);
        expect(groups).toEqual([]);
        expect(selectedGroup).toBeNull();
        expect(teardownDeletedGroupUI).toHaveBeenCalledWith({ groupId: 'g-del', wasSelectedGroup: true });
        expect(delta.settingsProxy.tag_map['g-del']).toBeUndefined();
        expect(delta.settingsProxy.tag_map.keepGroup).toEqual(['tag2']);
        expect(await groupRepo.get(harness.handle, 'g-del')).toBeNull();
        expect(events).toEqual([]);
        expect(toasts).toHaveLength(1);

        // Undo restores group, member chats, settings tag_map, and reopens group.
        await toasts[0].onUndo();
        expect(await groupRepo.get(harness.handle, 'g-del')).not.toBeNull();
        expect(await chatRepo.exists(harness.handle, '', 'gd-1', { isGroup: true, groupId: 'gd-1' })).toBe(true);
        expect(await chatRepo.exists(harness.handle, '', 'gd-2', { isGroup: true, groupId: 'gd-2' })).toBe(true);
        expect(delta.settingsProxy.tag_map['g-del']).toEqual(['tag1']);
        expect(openGroupById).toHaveBeenCalledWith('g-del', { skipSwitchGuard: true });
        expect(events).toEqual([]);

        // Delete again and commit -> emits GROUP_CHAT_DELETED for both member chats.
        toasts.length = 0;
        const secondDelete = await executeDeleteGroupFlow(deps, 'g-del');
        expect(secondDelete).toBe(true);
        await toasts[0].onCommit();
        expect(events).toEqual([
            { type: 'group_chat_deleted', payload: 'gd-1' },
            { type: 'group_chat_deleted', payload: 'gd-2' },
        ]);
    });

    test('executeRenameChatFlow renames solo and group chats atomically without extra round trips', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'SoloOld' });
        await chatRepo.save(
            harness.handle,
            'Alice',
            'SoloOld',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'Solo message' }],
            null,
        );

        await groupRepo.save(harness.handle, 'g-ren', {
            id: 'g-ren',
            name: 'Rename Group',
            members: ['Alice.png'],
            disabled_members: [],
            chats: ['GroupOld', 'OtherChat'],
            chat_id: 'GroupOld',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'GroupOld',
            { chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'Group message' }],
            null,
            { isGroup: true, groupId: 'GroupOld' },
        );

        const characters = [{ name: 'Alice', avatar: 'Alice.png', chat: 'SoloOld' }];
        const groups = [{ id: 'g-ren', chats: ['GroupOld', 'OtherChat'], chat_id: 'GroupOld' }];
        const poleValues = [];
        const events = [];
        const reloadCurrentChat = jest.fn(async () => {});
        const saveChatConditional = jest.fn(async () => {});
        const invalidateCharacterResource = jest.fn();
        let activeChatId = 'SoloOld';
        let selectedGroup = null;

        const deps = {
            getCurrentChatId: () => activeChatId,
            getSelectedGroup: () => selectedGroup,
            equalsIgnoreCaseAndAccents: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
            loader: { show: () => ({ hide: jest.fn(async () => {}) }), ToastMode: { STATIC: 'static' } },
            characters,
            getThisChid: () => 0,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            applyRenamedGroupChat: (gid, _oldBase, _finalName, updatedGroup) => {
                const g = groups.find((x) => x.id === gid);
                if (g && updatedGroup) {
                    g.chats = [...updatedGroup.chats];
                    g.chat_id = updatedGroup.chat_id;
                }
            },
            updateSelectedChatPole: (val) => poleValues.push(val),
            reloadCurrentChat,
            saveChatConditional,
            invalidateCharacterResource,
            emitEvent: async (type, payload) => events.push({ type, payload }),
            eventTypes: { CHAT_RENAMED: 'chat_renamed' },
            delay: async () => {},
            showRenameFailurePopup: jest.fn(async () => {}),
            toastr: { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() },
            t: mockIdentity,
        };

        const soloRes = await executeRenameChatFlow(deps, {
            characterId: 0,
            oldFileName: 'SoloOld',
            newFileName: 'SoloNew',
            loader: true,
        });
        expect(soloRes).toEqual({ ok: true });
        expect(characters[0].chat).toBe('SoloNew');
        expect(poleValues).toEqual(['SoloNew']);
        expect(saveChatConditional).toHaveBeenCalledTimes(1);
        expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(invalidateCharacterResource).toHaveBeenCalledWith('Alice.png');
        expect((await readCharacterChatPointer(owner, 'Alice.png')).chat).toBe('SoloNew');
        expect(await chatRepo.exists(harness.handle, 'Alice', 'SoloNew', { isGroup: false })).toBe(true);
        expect(await chatRepo.exists(harness.handle, 'Alice', 'SoloOld', { isGroup: false })).toBe(false);

        // Renaming a group chat while active session is still on solo chat 'SoloNew' must NOT reload or save the active solo chat
        activeChatId = 'SoloNew';
        selectedGroup = null;
        const groupRes = await executeRenameChatFlow(deps, {
            groupId: 'g-ren',
            oldFileName: 'GroupOld',
            newFileName: 'GroupNew',
            loader: false,
        });
        expect(groupRes).toEqual({ ok: true });
        expect(saveChatConditional).toHaveBeenCalledTimes(1);
        expect(reloadCurrentChat).toHaveBeenCalledTimes(1);
        expect(groups[0].chats).toEqual(['GroupNew', 'OtherChat']);
        expect(groups[0].chat_id).toBe('GroupNew');
        expect(await chatRepo.exists(harness.handle, '', 'GroupNew', { isGroup: true, groupId: 'GroupNew' })).toBe(true);

        expect(fetchCalls.filter((c) => c.url === '/api/chats/rename-atomic')).toHaveLength(2);
        expect(fetchCalls.some((c) => c.url === '/api/characters/merge-attributes' || c.url === '/api/groups/edit')).toBe(false);
        expect(events).toHaveLength(2);
    });

    test('fetchGroupChatList and chat-merge-split fetchChatListForContext load group chat summaries in one batch call', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        await groupRepo.save(harness.handle, 'g-list', {
            id: 'g-list',
            name: 'Batch Group',
            members: [],
            disabled_members: [],
            chats: ['c1', 'missing-chat', 'c2'],
            chat_id: 'c2',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'c1',
            { chat_metadata: {} },
            [
                { name: 'A', is_user: true, mes: 'Hi' },
                { name: 'B', is_user: false, mes: 'Hello back', send_date: '2026-01-01T00:00:00.000Z' },
            ],
            null,
            { isGroup: true, groupId: 'c1' },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'c2',
            { chat_metadata: {} },
            [{ name: 'B', is_user: false, mes: 'Second chat', send_date: '2026-02-01T00:00:00.000Z' }],
            null,
            { isGroup: true, groupId: 'c2' },
        );

        const pastChats = await fetchGroupChatList({
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        }, 'g-list');

        expect(pastChats).toHaveLength(2);
        expect(pastChats.map((c) => c.file_name)).toEqual(['c1.jsonl', 'c2.jsonl']);
        expect(pastChats.map((c) => c.chat_items)).toEqual([2, 1]);

        const mergeItems = await fetchChatListForContext({ isGroup: true, groupId: 'g-list' });
        expect(mergeItems).toEqual([
            { file_name: 'c1', messageCount: 2 },
            { file_name: 'c2', messageCount: 1 },
        ]);

        expect(fetchCalls.filter((c) => c.url === '/api/chats/group/list')).toHaveLength(2);
        expect(fetchCalls.some((c) => c.url === '/api/chats/group/info' || c.url === '/api/chats/group/get')).toBe(false);
    });

    test('resolveChatDeletionExtras forwards and restores all boundLorebooks [0..N] on chat delete', async () => {
        const chatRepo = getChatRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'MultiChat' });
        await worldRepo.save(harness.handle, 'BoundA', { entries: { 0: { uid: 0, key: ['a'], content: 'Lore A' } } });
        await worldRepo.save(harness.handle, 'BoundB', { entries: { 0: { uid: 0, key: ['b'], content: 'Lore B' } } });
        const initialSettings = {
            world_info_settings: { world_info: { globalSelect: ['BoundA', 'BoundB', 'StayLore'] } },
        };
        await settingsRepo.save(harness.handle, initialSettings);
        await chatRepo.save(
            harness.handle,
            'Alice',
            'MultiChat',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'Two worlds' }],
            null,
        );

        const delta = createDeltaHarness(initialSettings);
        const characters = [{ name: 'Alice', avatar: 'Alice.png', chat: 'MultiChat' }];
        const toasts = [];
        const syncAfterLorebooksMutated = jest.fn(async () => {});

        const deps = {
            unshallowCharacter: async () => {},
            characters,
            getSelectedGroup: () => null,
            getThisChid: () => 0,
            confirmChatSwitchGuard: async () => true,
            fetchMediaDeletionCandidates: async () => ({
                groups: [],
                boundLorebooks: {
                    chatBound: [
                        { name: 'BoundA', chats: ['MultiChat'] },
                        { name: 'BoundB', chats: ['MultiChat'] },
                    ],
                    characterImported: [],
                },
            }),
            promptMediaDeletion: jest.fn(),
            promptBoundLorebooksDeletion: jest.fn(async () => true),
            flushPendingSettingsSave: delta.flushPendingSettingsSave,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            reconcileServerSettingsDelta: delta.reconcileServerSettingsDelta,
            syncAfterLorebooksMutated,
            buildDefaultChatName: () => 'Alice - fallback',
            transitionToReplacementChat: jest.fn(async (cid, rep) => { characters[cid].chat = rep; }),
            reopenRestoredChat: jest.fn(async (cid, fileBase) => { characters[cid].chat = fileBase; }),
            refreshVisibleDeletedChatViews: jest.fn(async () => {}),
            showUndoToast: (opts) => toasts.push(opts),
            emitEvent: async () => {},
            eventTypes: { CHAT_DELETED: 'chat_deleted' },
            toastr: { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() },
            t: mockIdentity,
        };

        const deleted = await executeDeleteCharacterChatFlow(deps, 0, 'MultiChat.jsonl', { mediaPrompt: true });
        expect(deleted).toBe(true);
        expect(await worldRepo.get(harness.handle, 'BoundA')).toBeNull();
        expect(await worldRepo.get(harness.handle, 'BoundB')).toBeNull();
        expect(delta.settingsProxy.world_info_settings.world_info.globalSelect).toEqual(['StayLore']);

        await toasts[0].onUndo();
        expect(await worldRepo.get(harness.handle, 'BoundA')).not.toBeNull();
        expect(await worldRepo.get(harness.handle, 'BoundB')).not.toBeNull();
        expect(delta.settingsProxy.world_info_settings.world_info.globalSelect).toEqual(['BoundA', 'BoundB', 'StayLore']);
    });

    test('aborts solo and group chat deletion with toastr.error when media lookup fails and logs non-404 trash commit errors', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'GuardChat' });
        await chatRepo.save(
            harness.handle,
            'Alice',
            'GuardChat',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'Keep safe' }],
            null,
        );
        await groupRepo.save(harness.handle, 'g-guard', {
            id: 'g-guard',
            name: 'Guard Group',
            members: [],
            disabled_members: [],
            chats: ['gc-guard'],
            chat_id: 'gc-guard',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'gc-guard',
            { chat_metadata: {} },
            [{ name: 'A', is_user: false, mes: 'Group keep safe' }],
            null,
            { isGroup: true, groupId: 'gc-guard' },
        );

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const soloToastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };
            const soloDeps = {
                unshallowCharacter: async () => {},
                characters: [{ name: 'Alice', avatar: 'Alice.png', chat: 'GuardChat' }],
                getSelectedGroup: () => null,
                getThisChid: () => 0,
                confirmChatSwitchGuard: async () => true,
                fetchMediaDeletionCandidates: async () => {
                    throw new Error('media lookup 503');
                },
                promptMediaDeletion: jest.fn(),
                promptBoundLorebooksDeletion: jest.fn(),
                flushPendingSettingsSave: async () => {},
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                reconcileServerSettingsDelta: () => {},
                buildDefaultChatName: () => 'Alice - fallback',
                transitionToReplacementChat: jest.fn(),
                reopenRestoredChat: jest.fn(),
                refreshVisibleDeletedChatViews: jest.fn(),
                showUndoToast: jest.fn(),
                emitEvent: async () => {},
                eventTypes: { CHAT_DELETED: 'chat_deleted' },
                toastr: soloToastr,
                t: mockIdentity,
            };

            expect(await executeDeleteCharacterChatFlow(soloDeps, 0, 'GuardChat.jsonl', { mediaPrompt: true })).toBe(false);
            expect(soloToastr.error).toHaveBeenCalledWith('media lookup 503', 'Failed to delete chat.');
            expect(await chatRepo.exists(harness.handle, 'Alice', 'GuardChat', { isGroup: false })).toBe(true);

            const groupToastr = { error: jest.fn(), warning: jest.fn(), info: jest.fn(), success: jest.fn() };
            const groupDeps = {
                groups: [{ id: 'g-guard', chats: ['gc-guard'], chat_id: 'gc-guard' }],
                getSelectedGroup: () => 'g-guard',
                confirmChatSwitchGuard: async () => true,
                fetchMediaDeletionCandidates: async () => {
                    throw new Error('group media lookup 500');
                },
                promptMediaDeletion: jest.fn(),
                promptBoundLorebooksDeletion: jest.fn(),
                flushPendingSettingsSave: async () => {},
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                reconcileServerSettingsDelta: () => {},
                updateChatMetadata: jest.fn(),
                openGroupChat: jest.fn(),
                createNewGroupChat: jest.fn(),
                showUndoToast: jest.fn(),
                emitEvent: async () => {},
                eventTypes: { GROUP_CHAT_DELETED: 'group_chat_deleted' },
                toastr: groupToastr,
                t: mockIdentity,
            };

            expect(await executeDeleteGroupChatFlow(groupDeps, 'g-guard', 'gc-guard', { mediaPrompt: true })).toBe(false);
            expect(groupToastr.error).toHaveBeenCalledWith('group media lookup 500', 'Group chat could not be deleted');
            expect(await chatRepo.exists(harness.handle, '', 'gc-guard', { isGroup: true, groupId: 'gc-guard' })).toBe(true);

            // Verify non-404 trash commit failure logging across solo chat, group chat, and group deletion
            let commitStatus = 500;
            const makeCommitFetch = () => async (url, init) => {
                if (String(url).includes('/api/trash/commit')) {
                    return {
                        ok: false,
                        status: commitStatus,
                        statusText: commitStatus === 404 ? 'Not Found' : 'Internal Server Error',
                        text: async () => JSON.stringify({
                            code: commitStatus === 404 ? 'trash_not_found' : 'commit_failed',
                            message: commitStatus === 404 ? 'Already cleaned' : 'Commit IO failure',
                        }),
                    };
                }
                return await globalThis.fetch(url, init);
            };

            const soloToasts = [];
            expect(await executeDeleteCharacterChatFlow({
                ...soloDeps,
                fetch: makeCommitFetch(),
                showUndoToast: (opts) => soloToasts.push(opts),
            }, 0, 'GuardChat.jsonl', { mediaPrompt: false })).toBe(true);

            errSpy.mockClear();
            await soloToasts[0].onCommit();
            expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/HTTP 500.*Commit IO failure/), expect.any(Error));

            const groupChatToasts = [];
            expect(await executeDeleteGroupChatFlow({
                ...groupDeps,
                fetch: makeCommitFetch(),
                showUndoToast: (opts) => groupChatToasts.push(opts),
            }, 'g-guard', 'gc-guard', { mediaPrompt: false })).toBe(true);

            errSpy.mockClear();
            await groupChatToasts[0].onCommit();
            expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/HTTP 500.*Commit IO failure/), expect.any(Error));

            const groupDeleteToasts = [];
            expect(await executeDeleteGroupFlow({
                groups: [{ id: 'g-guard', chats: [] }],
                getSelectedGroup: () => null,
                getThisChid: () => undefined,
                fetch: makeCommitFetch(),
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                flushPendingSettingsSave: async () => {},
                reconcileServerSettingsDelta: () => {},
                bumpChatTransitionEpoch: jest.fn(),
                teardownDeletedGroupUI: async () => {},
                getGroups: async () => {},
                printCharacters: async () => {},
                openGroupById: async () => {},
                showUndoToast: (opts) => groupDeleteToasts.push(opts),
                emitEvent: async () => {},
                eventTypes: { GROUP_CHAT_DELETED: 'group_chat_deleted' },
                toastr: groupToastr,
                t: mockIdentity,
            }, 'g-guard')).toBe(true);

            errSpy.mockClear();
            await groupDeleteToasts[0].onCommit();
            expect(errSpy).toHaveBeenCalledWith(expect.stringMatching(/HTTP 500.*Commit IO failure/), expect.any(Error));

            // 404 already-purged commit is ignored without console.error
            errSpy.mockClear();
            commitStatus = 404;
            await groupDeleteToasts[0].onCommit();
            expect(errSpy).not.toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
        }
    });
});
