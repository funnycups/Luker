import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initStorage, getChatRepo, getGroupRepo } from '../src/storage/index.js';
import {
    ensureRecentChatIndex,
    getReadyRecentChatIndexEntry,
    refreshRecentChatIndexEntry,
    deleteRecentChatIndexEntry,
    invalidateRecentChatIndex,
    deleteRecentChatIndexEntriesUnderDirectory,
    isPathUnderDirectory,
} from '../src/chats/recent-index.js';

// isPathUnderDirectory underpins recent-chat index invalidation after bulk
// chat directory removal. The boundary check via path.sep matters because the
// reported bug surfaces with character names that share a prefix ("Alice" was
// deleted, a new card got the name "Alice1") - a naive startsWith would
// invalidate the new card's chats too.

describe('isPathUnderDirectory', () => {
    const root = path.sep === '/' ? '/chats' : 'C:\\chats';
    const aliceDir = path.join(root, 'Alice');
    const alice1Dir = path.join(root, 'Alice1');

    test('matches the directory itself', () => {
        expect(isPathUnderDirectory(aliceDir, aliceDir)).toBe(true);
    });

    test('matches files inside the directory', () => {
        expect(
            isPathUnderDirectory(path.join(aliceDir, 'session1.jsonl'), aliceDir),
        ).toBe(true);
        expect(
            isPathUnderDirectory(path.join(aliceDir, 'nested', 'session2.jsonl'), aliceDir),
        ).toBe(true);
    });

    test('does not match sibling directory sharing a name prefix', () => {
        expect(isPathUnderDirectory(alice1Dir, aliceDir)).toBe(false);
        expect(
            isPathUnderDirectory(path.join(alice1Dir, 'session.jsonl'), aliceDir),
        ).toBe(false);
    });

    test('does not match unrelated paths', () => {
        expect(
            isPathUnderDirectory(path.join(root, 'Bob', 'session.jsonl'), aliceDir),
        ).toBe(false);
    });

    test('returns false on empty or missing inputs', () => {
        expect(isPathUnderDirectory('', aliceDir)).toBe(false);
        expect(isPathUnderDirectory(aliceDir, '')).toBe(false);
        expect(isPathUnderDirectory('', '')).toBe(false);
    });

    test('treats a trailing separator on the directory as equivalent', () => {
        const dirWithSep = aliceDir + path.sep;
        expect(
            isPathUnderDirectory(path.join(aliceDir, 'session.jsonl'), dirWithSep),
        ).toBe(true);
        expect(isPathUnderDirectory(alice1Dir, dirWithSep)).toBe(false);
    });
});

describe('recent-chat index with { handle, directories } owner', () => {
    const handle = 'default-user';
    let tmpDir;
    let directories;
    let owner;

    beforeEach(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-recent-index-'));
        directories = {
            root: tmpDir,
            chats: path.join(tmpDir, 'chats'),
            groupChats: path.join(tmpDir, 'group_chats'),
            groups: path.join(tmpDir, 'groups'),
        };
        fs.mkdirSync(directories.chats, { recursive: true });
        fs.mkdirSync(directories.groupChats, { recursive: true });
        fs.mkdirSync(directories.groups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => directories,
        });

        owner = {
            handle,
            directories: {
                chats: directories.chats,
                groupChats: directories.groupChats,
            },
        };
    });

    afterEach(async () => {
        await invalidateRecentChatIndex(owner);
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('ensureRecentChatIndex lists character and group chats and resolves owning GroupRepo id', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        await chatRepo.save(
            handle,
            'Alice',
            'chat-1',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Hello from Alice', send_date: '2026-01-01T10:00:00.000Z' }],
        );
        await chatRepo.save(
            handle,
            '',
            'grp-chat-1',
            { user_name: 'User', character_name: 'unused', chat_metadata: {} },
            [{ name: 'Bob', is_user: false, is_system: false, mes: 'Hello from Group', send_date: '2026-01-02T10:00:00.000Z' }],
            undefined,
            { isGroup: true, groupId: 'grp-chat-1' },
        );
        await chatRepo.save(
            handle,
            '',
            'orphan-grp-chat',
            { user_name: 'User', character_name: 'unused', chat_metadata: {} },
            [{ name: 'Carol', is_user: false, is_system: false, mes: 'Orphan group chat', send_date: '2026-01-03T10:00:00.000Z' }],
            undefined,
            { isGroup: true, groupId: 'orphan-grp-chat' },
        );
        await groupRepo.save(handle, 'group-uuid-1', {
            id: 'group-uuid-1',
            name: 'Party',
            chats: ['grp-chat-1'],
        });

        const charFilePath = path.resolve(path.join(directories.chats, 'Alice', 'chat-1.jsonl'));
        const groupFilePath = path.resolve(path.join(directories.groupChats, 'grp-chat-1.jsonl'));
        const orphanGroupFilePath = path.resolve(path.join(directories.groupChats, 'orphan-grp-chat.jsonl'));

        expect(await getReadyRecentChatIndexEntry(owner, charFilePath)).toBeNull();

        const entries = await ensureRecentChatIndex(owner);

        expect(entries.size).toBe(3);

        const charEntry = entries.get(charFilePath);
        expect(charEntry).toMatchObject({
            file_id: 'chat-1',
            file_name: 'chat-1.jsonl',
            chat_items: 1,
            mes: 'Hello from Alice',
            last_mes: '2026-01-01T10:00:00.000Z',
            sort_time: Date.parse('2026-01-01T10:00:00.000Z'),
            avatar: 'Alice.png',
        });
        expect(charEntry.group).toBeUndefined();

        const groupEntry = entries.get(groupFilePath);
        expect(groupEntry).toMatchObject({
            file_id: 'grp-chat-1',
            file_name: 'grp-chat-1.jsonl',
            chat_items: 1,
            mes: 'Hello from Group',
            group: 'group-uuid-1',
        });

        const orphanEntry = entries.get(orphanGroupFilePath);
        expect(orphanEntry).toMatchObject({
            file_id: 'orphan-grp-chat',
            group: 'orphan-grp-chat',
        });

        expect(await getReadyRecentChatIndexEntry(owner, groupFilePath)).toEqual(groupEntry);
    });

    test('a cold build reads each group at most once and keeps the first matching owner', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const names = ['shared', 'current', 'other', 'missing'];
        for (const name of names) {
            await chatRepo.save(handle, '', name, {}, [], undefined, { isGroup: true, groupId: name });
        }
        await groupRepo.save(handle, 'a', { id: 'a', chats: ['shared'], chat_id: 'current' });
        await groupRepo.save(handle, 'b', { id: 'b', chats: ['shared', 'other'] });
        const refs = await groupRepo.list(handle);
        const list = jest.spyOn(groupRepo, 'list');
        const get = jest.spyOn(groupRepo, 'get');
        try {
            const entries = await ensureRecentChatIndex(owner);
            const owners = names.map(name => entries.get(path.join(directories.groupChats, name + '.jsonl')).group);
            expect(owners).toEqual([refs[0].key.id, 'a', 'b', 'missing']);
            expect(await ensureRecentChatIndex(owner)).toBe(entries);
            expect(list).toHaveBeenCalledTimes(1);
            expect(get).toHaveBeenCalledTimes(2);
        } finally {
            list.mockRestore();
            get.mockRestore();
        }
    });

    test('a cold build stops reading groups once all chats are resolved', async () => {
        const groupRepo = getGroupRepo();
        await getChatRepo().save(handle, '', 'only', {}, [], undefined, { isGroup: true, groupId: 'only' });
        await groupRepo.save(handle, 'a', { id: 'a', chats: ['only'] });
        await groupRepo.save(handle, 'b', { id: 'b', chats: ['only'] });
        const get = jest.spyOn(groupRepo, 'get');
        try {
            await ensureRecentChatIndex(owner);
            expect(get).toHaveBeenCalledTimes(1);
        } finally {
            get.mockRestore();
        }
    });

    test('refreshRecentChatIndexEntry incrementally updates an entry on a warm index', async () => {
        const chatRepo = getChatRepo();
        await chatRepo.save(
            handle,
            'Alice',
            'chat-1',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Initial', send_date: '2026-01-01T10:00:00.000Z' }],
        );

        const entries = await ensureRecentChatIndex(owner);
        expect(entries.size).toBe(1);

        await chatRepo.save(
            handle,
            'Alice',
            'chat-2',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Updated second chat', send_date: '2026-01-04T12:00:00.000Z' }],
        );

        const chat2Path = path.join(directories.chats, 'Alice', 'chat-2.jsonl');
        await refreshRecentChatIndexEntry(owner, chat2Path, { avatar: 'Alice.png' });

        expect(entries.size).toBe(2);
        const refreshed = await getReadyRecentChatIndexEntry(owner, chat2Path);
        expect(refreshed).toMatchObject({
            file_id: 'chat-2',
            file_name: 'chat-2.jsonl',
            mes: 'Updated second chat',
            avatar: 'Alice.png',
            sort_time: Date.parse('2026-01-04T12:00:00.000Z'),
        });

        await chatRepo.delete(handle, 'Alice', 'chat-2');
        await refreshRecentChatIndexEntry(owner, chat2Path, { avatar: 'Alice.png' });
        expect(await getReadyRecentChatIndexEntry(owner, chat2Path)).toBeNull();
    });

    test('deleteRecentChatIndexEntry and deleteRecentChatIndexEntriesUnderDirectory remove targets without touching same-prefix siblings', async () => {
        const chatRepo = getChatRepo();
        await chatRepo.save(
            handle,
            'Alice',
            'session1',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Alice 1', send_date: '2026-01-01T10:00:00.000Z' }],
        );
        await chatRepo.save(
            handle,
            'Alice',
            'session2',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Alice 2', send_date: '2026-01-02T10:00:00.000Z' }],
        );
        await chatRepo.save(
            handle,
            'Alice1',
            'sessionA',
            { user_name: 'User', character_name: 'Alice1', chat_metadata: {} },
            [{ name: 'Alice1', is_user: false, is_system: false, mes: 'Alice1 A', send_date: '2026-01-03T10:00:00.000Z' }],
        );

        const entries = await ensureRecentChatIndex(owner);
        expect(entries.size).toBe(3);

        const aliceSession1 = path.join(directories.chats, 'Alice', 'session1.jsonl');
        const aliceSession2 = path.join(directories.chats, 'Alice', 'session2.jsonl');
        const alice1SessionA = path.join(directories.chats, 'Alice1', 'sessionA.jsonl');

        await deleteRecentChatIndexEntry(owner, aliceSession1);
        expect(await getReadyRecentChatIndexEntry(owner, aliceSession1)).toBeNull();
        expect(await getReadyRecentChatIndexEntry(owner, aliceSession2)).not.toBeNull();

        await deleteRecentChatIndexEntriesUnderDirectory(owner, path.join(directories.chats, 'Alice'));
        expect(await getReadyRecentChatIndexEntry(owner, aliceSession2)).toBeNull();
        expect(await getReadyRecentChatIndexEntry(owner, alice1SessionA)).not.toBeNull();
    });

    test('invalidateRecentChatIndex forces the next ensureRecentChatIndex to rebuild from Repo', async () => {
        const chatRepo = getChatRepo();
        await chatRepo.save(
            handle,
            'Alice',
            'chat-1',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'First', send_date: '2026-01-01T10:00:00.000Z' }],
        );

        const firstEntries = await ensureRecentChatIndex(owner);
        expect(firstEntries.size).toBe(1);

        await chatRepo.save(
            handle,
            'Alice',
            'chat-2',
            { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Second', send_date: '2026-01-02T10:00:00.000Z' }],
        );

        const stillCached = await ensureRecentChatIndex(owner);
        expect(stillCached.size).toBe(1);

        await invalidateRecentChatIndex(owner);
        expect(await getReadyRecentChatIndexEntry(owner, path.join(directories.chats, 'Alice', 'chat-1.jsonl'))).toBeNull();

        const rebuiltEntries = await ensureRecentChatIndex(owner);
        expect(rebuiltEntries.size).toBe(2);
        expect(rebuiltEntries.has(path.resolve(path.join(directories.chats, 'Alice', 'chat-2.jsonl')))).toBe(true);
    });
});
