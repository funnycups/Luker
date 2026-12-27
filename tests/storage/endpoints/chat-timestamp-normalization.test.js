import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, test } from '@jest/globals';

import { testWithResources } from '../../harness/jest.js';
import { makeEndpointHarness } from '../harness/endpoint-harness.js';
import { SqliteEngine } from '../../../src/storage/engines/sqlite-engine.js';
import { ChatRepo } from '../../../src/storage/repositories/chat-repo.js';
import { getChatRepo, getGroupRepo, getStatsRepo } from '../../../src/storage/index.js';
import { getChat, getChatSummary, getRecentChats, listGroupChats, searchChats } from '../../../src/chats/read.js';
import { invalidateRecentChatIndex } from '../../../src/chats/recent-index.js';
import { calculateChatSize } from '../../../src/characters/common.js';
import { recreateStats } from '../../../src/endpoints/stats.js';

describe('Legacy second-precision chat timestamp normalization', () => {
    test('SqliteEngine upgrades legacy second-precision chat timestamps in place idempotently and orders recent chats accurately', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sec-ts-sqlite-'));
        const handle = 'u';
        const userRoot = path.join(tmpDir, handle);
        fs.mkdirSync(userRoot, { recursive: true });
        const dbPath = path.join(userRoot, 'luker-storage.sqlite');

        // Bootstrap schema first, then inject legacy second-precision rows directly into SQLite.
        const seedEngine = new SqliteEngine({ directoriesByHandle: () => ({ root: userRoot }) });
        seedEngine._dbFor(handle);
        seedEngine.close();

        const olderMs = 1_760_000_100_000;
        const earlierCreatedMs = 1_755_000_000_000;
        const newerSec = 1_760_000_200;
        const laterCreatedSec = 1_758_000_000;

        const rawDb = new Database(dbPath);
        try {
            const insert = rawDb.prepare(`
                INSERT INTO chats (handle, char_dir, name, is_group, group_id, header_doc, message_count, body_bytes, updated_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            const insertMsg = rawDb.prepare(`
                INSERT INTO chat_messages (handle, char_dir, name, is_group, group_id, seq, doc, gen_id, luker_gen_id, byte_len)
                VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?)
            `);
            const olderMsg = JSON.stringify({ name: 'U', is_user: true, mes: 'older' });
            const newerMsg = JSON.stringify({ name: 'U', is_user: true, mes: 'newer' });
            insert.run(
                handle,
                'Alice',
                'older-ms-chat',
                0,
                '',
                JSON.stringify({ chat_metadata: { integrity: 'i1' } }),
                1,
                Buffer.byteLength(olderMsg, 'utf8'),
                olderMs,
                earlierCreatedMs,
            );
            insertMsg.run(handle, 'Alice', 'older-ms-chat', 0, '', 0, olderMsg, Buffer.byteLength(olderMsg, 'utf8'));
            insert.run(
                handle,
                'Alice',
                'newer-sec-chat',
                0,
                '',
                JSON.stringify({ chat_metadata: { integrity: 'i2' } }),
                1,
                Buffer.byteLength(newerMsg, 'utf8'),
                newerSec,
                laterCreatedSec,
            );
            insertMsg.run(handle, 'Alice', 'newer-sec-chat', 0, '', 0, newerMsg, Buffer.byteLength(newerMsg, 'utf8'));
        } finally {
            rawDb.close();
        }

        const engine = new SqliteEngine({ directoriesByHandle: () => ({ root: userRoot }) });
        try {
            const repo = new ChatRepo({ engine });
            const listed = await repo.listForCharacter(handle, 'Alice', { orderBy: 'updatedAt' });
            expect(listed.map(item => item.key.name)).toEqual(['newer-sec-chat', 'older-ms-chat']);
            expect(listed[0].updatedAt).toBe(newerSec * 1000);
            expect(listed[0].createdAt).toBe(laterCreatedSec * 1000);
            expect(listed[1].updatedAt).toBe(olderMs);
            expect(listed[1].createdAt).toBe(earlierCreatedMs);
        } finally {
            engine.close();
        }

        // Re-opening must be strictly idempotent (never multiplying millisecond values again).
        const reopened = new SqliteEngine({ directoriesByHandle: () => ({ root: userRoot }) });
        try {
            const repo = new ChatRepo({ engine: reopened });
            const chat = await repo.get(handle, 'Alice', 'newer-sec-chat');
            expect(chat.updatedAt).toBe(newerSec * 1000);
            expect(chat.createdAt).toBe(laterCreatedSec * 1000);
        } finally {
            reopened.close();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    describe.each(['fs', 'sqlite'])('read and aggregation normalization on %s', (mode) => {
        testWithResources('normalizes second-precision timestamps across group stats, character stats, recent chats, and stats service', async (scope) => {
            const harness = await makeEndpointHarness({ scope, mode, mount: () => {} });
            const { handle, dirs } = harness;
            const owner = { handle, directories: dirs };

            fs.mkdirSync(dirs.characters, { recursive: true });
            fs.writeFileSync(path.join(dirs.characters, 'Alice.png'), 'stub');

            const olderMs = 1_760_000_100_000;
            const earlierCreatedMs = 1_755_000_000_000;
            const newerSec = 1_760_000_200;
            const laterCreatedSec = 1_758_000_000;
            const expectedNewerIso = new Date(newerSec * 1000).toISOString();

            await getChatRepo().saveRaw(handle, 'Alice', 'older-ms', {
                header: { user_name: 'U', character_name: 'Alice', chat_metadata: { integrity: 'ms-int' } },
                body: [{ name: 'U', is_user: true, is_system: false, mes: 'older message' }],
                integrity: 'ms-int',
                updatedAt: olderMs,
                createdAt: earlierCreatedMs,
            });
            await getChatRepo().saveRaw(handle, 'Alice', 'newer-sec', {
                header: { user_name: 'U', character_name: 'Alice', chat_metadata: { integrity: 'sec-int' } },
                body: [{ name: 'Alice', is_user: false, is_system: false, mes: 'newer synced message' }],
                integrity: 'sec-int',
                updatedAt: newerSec,
                createdAt: laterCreatedSec,
            });

            await getGroupRepo().save(handle, 'grp-sec', {
                id: 'grp-sec',
                name: 'Sec Group',
                chats: ['gc-older-ms', 'gc-newer-sec'],
                chat_id: 'gc-newer-sec',
            });
            await getChatRepo().saveRaw(
                handle,
                '',
                'gc-older-ms',
                {
                    header: { user_name: 'U', character_name: 'Group', chat_metadata: { integrity: 'g-ms' } },
                    body: [{ name: 'U', is_user: true, is_system: false, mes: 'group older' }],
                    integrity: 'g-ms',
                    updatedAt: olderMs,
                    createdAt: earlierCreatedMs,
                },
                { isGroup: true, groupId: 'gc-older-ms' },
            );
            await getChatRepo().saveRaw(
                handle,
                '',
                'gc-newer-sec',
                {
                    header: { user_name: 'U', character_name: 'Group', chat_metadata: { integrity: 'g-sec' } },
                    body: [{ name: 'U', is_user: true, is_system: false, mes: 'group newer' }],
                    integrity: 'g-sec',
                    updatedAt: newerSec,
                    createdAt: laterCreatedSec,
                },
                { isGroup: true, groupId: 'gc-newer-sec' },
            );

            // 1. Group stats date_last_chat
            const groupsWithStats = await getGroupRepo().listWithChatStats(handle);
            const grp = groupsWithStats.find(g => g.id === 'grp-sec');
            expect(grp.date_last_chat).toBe(newerSec * 1000);

            // 2. Character calculateChatSize dateLastChat
            const charSize = await calculateChatSize(handle, 'Alice');
            expect(charSize.dateLastChat).toBe(newerSec * 1000);

            // 3. Direct chat reads, summaries, search, group chat list, and recent index
            const loadedChat = await getChat(owner, { avatarUrl: 'Alice.png', fileName: 'newer-sec' });
            expect(loadedChat.updatedAt).toBe(newerSec * 1000);

            const summary = await getChatSummary(owner, { avatarUrl: 'Alice.png', fileName: 'newer-sec' });
            expect(summary.last_mes).toBe(expectedNewerIso);
            expect(summary.last_mes.startsWith('1970-')).toBe(false);
            expect(summary.sort_time).toBe(newerSec * 1000);

            const searchHits = await searchChats(owner, { query: 'newer synced', charDir: 'Alice' });
            expect(searchHits).toHaveLength(1);
            expect(searchHits[0].last_mes).toBe(expectedNewerIso);

            const groupSummaries = await listGroupChats(owner, { groupId: 'grp-sec' });
            const newerGroupSummary = groupSummaries.find(item => item.file_id === 'gc-newer-sec');
            expect(newerGroupSummary.last_mes).toBe(expectedNewerIso);
            expect(newerGroupSummary.sort_time).toBe(newerSec * 1000);

            await invalidateRecentChatIndex(owner);
            const recent = await getRecentChats(owner, { max: 10 });
            const aliceRecentOrder = recent.filter(r => r.avatar === 'Alice.png').map(r => r.file_id);
            expect(aliceRecentOrder).toEqual(['newer-sec', 'older-ms']);
            expect(recent.find(r => r.file_id === 'newer-sec').last_mes).toBe(expectedNewerIso);

            // 4. Stats service date_last_chat & date_first_chat (never sunken to 1970-01-21)
            await recreateStats(handle, dirs.chats, dirs.characters);
            const stats = await getStatsRepo().get(handle);
            expect(stats.Alice.date_last_chat).toBe(newerSec * 1000);
            expect(stats.Alice.date_first_chat).toBeGreaterThanOrEqual(earlierCreatedMs);
        });
    });
});
