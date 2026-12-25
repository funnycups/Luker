import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test } from '@jest/globals';

import { currentScopeForResources } from './harness/storage-scope.js';
import {
    compareBackupEntriesNewestFirst,
    parseChatBackupFileName,
    parseSettingsBackupFileName,
    planBackupPrune,
    pruneAllUsersBackups,
    pruneChatBackupsDirectory,
    pruneUserBackupsDirectory,
} from '../src/backup-prune.js';

async function writeTimedFile(dir, name, content, mtimeMs) {
    const filePath = path.join(dir, name);
    await fsPromises.writeFile(filePath, content, 'utf8');
    const sec = mtimeMs / 1000;
    await fsPromises.utimes(filePath, sec, sec);
    return filePath;
}

describe('parseChatBackupFileName', () => {
    test('parses ASCII, multi-underscore, CJK-hash, and group chat backup names', () => {
        expect(parseChatBackupFileName('chat_seraphina_20260905-020515.jsonl')).toEqual({
            groupKey: 'seraphina',
            timestamp: '20260905-020515',
        });
        expect(parseChatBackupFileName('chat_default_seraphina_20260905-020515.jsonl')).toEqual({
            groupKey: 'default_seraphina',
            timestamp: '20260905-020515',
        });
        expect(parseChatBackupFileName('chat_____a1b2c3d4_20260905-020515.jsonl')).toEqual({
            groupKey: '____a1b2c3d4',
            timestamp: '20260905-020515',
        });
        expect(parseChatBackupFileName('chat_1700000000000_20260905-020515.jsonl')).toEqual({
            groupKey: '1700000000000',
            timestamp: '20260905-020515',
        });
    });

    test('merges chat_pre_overwrite_ snapshots into the same groupKey as regular chat backups', () => {
        expect(parseChatBackupFileName('chat_pre_overwrite_seraphina_20260905-020515.jsonl')).toEqual({
            groupKey: 'seraphina',
            timestamp: '20260905-020515',
        });
        expect(parseChatBackupFileName('chat_pre_overwrite_default_seraphina_20260905-020515.jsonl')).toEqual({
            groupKey: 'default_seraphina',
            timestamp: '20260905-020515',
        });
        expect(parseChatBackupFileName('chat_pre_overwrite_____a1b2c3d4_20260905-020515.jsonl')).toEqual({
            groupKey: '____a1b2c3d4',
            timestamp: '20260905-020515',
        });
    });

    test('returns null for non-native or malformed filenames', () => {
        expect(parseChatBackupFileName('chat_custom.jsonl')).toBeNull();
        expect(parseChatBackupFileName('chat__20260905-020515.jsonl')).toBeNull();
        expect(parseChatBackupFileName('settings_default-user_20260905-020515.json')).toBeNull();
        expect(parseChatBackupFileName('chat_a_20260905-020515.json')).toBeNull();
        expect(parseChatBackupFileName('secrets_migration_1700000000000.json')).toBeNull();
        expect(parseChatBackupFileName('')).toBeNull();
    });
});

describe('parseSettingsBackupFileName', () => {
    test('matches native settings backups for the given handle only', () => {
        expect(parseSettingsBackupFileName('settings_default-user_20260905-020515.json', 'default-user')).toEqual({
            groupKey: 'settings',
            timestamp: '20260905-020515',
        });
        expect(parseSettingsBackupFileName('settings_default-user_20260905-020515.json', 'alice')).toBeNull();
        expect(parseSettingsBackupFileName('settings_default-user_manual.json', 'default-user')).toBeNull();
        expect(parseSettingsBackupFileName('secrets_migration_1700000000000.json', 'default-user')).toBeNull();
        expect(parseSettingsBackupFileName('settings_default-user_20260905-020515.json', '')).toBeNull();
    });
});

describe('planBackupPrune', () => {
    test('tie-breaks identical mtimeMs by filename timestamp descending', () => {
        const entries = [
            { name: 'chat_alice_20260905-020515.jsonl', groupKey: 'alice', timestamp: '20260905-020515', mtimeMs: 1000, size: 100 },
            { name: 'chat_alice_20260905-020525.jsonl', groupKey: 'alice', timestamp: '20260905-020525', mtimeMs: 1000, size: 200 },
            { name: 'chat_alice_20260905-020520.jsonl', groupKey: 'alice', timestamp: '20260905-020520', mtimeMs: 1000, size: 150 },
        ];
        const sorted = entries.slice().sort(compareBackupEntriesNewestFirst);
        expect(sorted.map(e => e.timestamp)).toEqual(['20260905-020525', '20260905-020520', '20260905-020515']);

        const plan = planBackupPrune(entries, { keepPerGroup: 1 });
        expect(plan.keep.map(e => e.name)).toEqual(['chat_alice_20260905-020525.jsonl']);
        expect(plan.remove.map(e => e.name)).toEqual([
            'chat_alice_20260905-020520.jsonl',
            'chat_alice_20260905-020515.jsonl',
        ]);
        expect(plan.freedBytes).toBe(250);
    });

    test('enforces keepPerGroup 0, 1, 2 independently per group and optional maxTotal cap', () => {
        const entries = [
            { name: 'chat_a_20260101-000001.jsonl', groupKey: 'a', timestamp: '20260101-000001', mtimeMs: 100, size: 10 },
            { name: 'chat_a_20260101-000002.jsonl', groupKey: 'a', timestamp: '20260101-000002', mtimeMs: 200, size: 20 },
            { name: 'chat_a_20260101-000003.jsonl', groupKey: 'a', timestamp: '20260101-000003', mtimeMs: 500, size: 30 },
            { name: 'chat_b_20260101-000001.jsonl', groupKey: 'b', timestamp: '20260101-000001', mtimeMs: 300, size: 40 },
            { name: 'chat_b_20260101-000002.jsonl', groupKey: 'b', timestamp: '20260101-000002', mtimeMs: 400, size: 50 },
        ];

        const keep0 = planBackupPrune(entries, { keepPerGroup: 0 });
        expect(keep0.keep).toHaveLength(0);
        expect(keep0.remove).toHaveLength(5);
        expect(keep0.freedBytes).toBe(150);

        const keep2Unlimited = planBackupPrune(entries, { keepPerGroup: 2, maxTotal: -1 });
        expect(keep2Unlimited.keep.map(e => e.name).sort()).toEqual([
            'chat_a_20260101-000002.jsonl',
            'chat_a_20260101-000003.jsonl',
            'chat_b_20260101-000001.jsonl',
            'chat_b_20260101-000002.jsonl',
        ]);
        expect(keep2Unlimited.remove.map(e => e.name)).toEqual(['chat_a_20260101-000001.jsonl']);
        expect(keep2Unlimited.freedBytes).toBe(10);

        const keep2Max2 = planBackupPrune(entries, { keepPerGroup: 2, maxTotal: 2 });
        expect(keep2Max2.keep.map(e => e.name)).toEqual([
            'chat_a_20260101-000003.jsonl',
            'chat_b_20260101-000002.jsonl',
        ]);
        expect(keep2Max2.remove).toHaveLength(3);
        expect(keep2Max2.freedBytes).toBe(70);
    });

    test('throws RangeError for invalid keepPerGroup or maxTotal', () => {
        expect(() => planBackupPrune([], { keepPerGroup: -1 })).toThrow(RangeError);
        expect(() => planBackupPrune([], { keepPerGroup: 1.5 })).toThrow(RangeError);
        expect(() => planBackupPrune([], { keepPerGroup: Number.NaN })).toThrow(RangeError);
        expect(() => planBackupPrune([], { keepPerGroup: 1, maxTotal: -2 })).toThrow(RangeError);
        expect(() => planBackupPrune([], { keepPerGroup: 1, maxTotal: 1.2 })).toThrow(RangeError);
    });
});

describe('directory backup pruning', () => {
    let caseDir;

    beforeEach(async () => {
        caseDir = (await currentScopeForResources().directory('backup-prune-case')).path;
    });

    test('dryRun previews counts and bytes without deleting; live prune deletes only older native files', async () => {
        const backupsDir = path.join(caseDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });

        await writeTimedFile(backupsDir, 'chat_alice_20260101-100000.jsonl', 'old-a1', 1000);
        await writeTimedFile(backupsDir, 'chat_alice_20260101-110000.jsonl', 'old-a2-longer', 2000);
        await writeTimedFile(backupsDir, 'chat_alice_20260101-120000.jsonl', 'new-a3', 3000);
        await writeTimedFile(backupsDir, 'chat_____abcd1234_20260101-100000.jsonl', 'cjk-old', 1000);
        await writeTimedFile(backupsDir, 'chat_____abcd1234_20260101-110000.jsonl', 'cjk-new', 1000);
        await writeTimedFile(backupsDir, 'chat_manual.jsonl', 'keep-manual', 500);
        await writeTimedFile(backupsDir, 'settings_tester_20260101-100000.json', '{"a":1}', 1000);
        await writeTimedFile(backupsDir, 'settings_tester_20260101-110000.json', '{"a":2}', 2000);
        await writeTimedFile(backupsDir, 'settings_other_20260101-100000.json', '{"o":1}', 1000);
        await writeTimedFile(backupsDir, 'secrets_migration_1700000000000.json', '{}', 500);

        const chatDry = await pruneChatBackupsDirectory(backupsDir, { keepPerGroup: 1, dryRun: true });
        expect(chatDry).toEqual({
            dryRun: true,
            deletedCount: 3,
            freedBytes: Buffer.byteLength('old-a1') + Buffer.byteLength('old-a2-longer') + Buffer.byteLength('cjk-old'),
            keptCount: 2,
        });
        expect(fs.readdirSync(backupsDir)).toHaveLength(10);

        const userDry = await pruneUserBackupsDirectory(backupsDir, 'tester', { keepPerGroup: 1, dryRun: true });
        expect(userDry).toEqual({
            dryRun: true,
            deletedCount: 4,
            freedBytes: chatDry.freedBytes + Buffer.byteLength('{"a":1}'),
            chatDeletedCount: 3,
            settingsDeletedCount: 1,
            keptChatCount: 2,
            keptSettingsCount: 1,
        });
        expect(fs.readdirSync(backupsDir)).toHaveLength(10);

        const userLive = await pruneUserBackupsDirectory(backupsDir, 'tester', { keepPerGroup: 1, dryRun: false });
        expect(userLive).toEqual({
            dryRun: false,
            deletedCount: 4,
            freedBytes: userDry.freedBytes,
            chatDeletedCount: 3,
            settingsDeletedCount: 1,
            keptChatCount: 2,
            keptSettingsCount: 1,
        });

        expect(fs.readdirSync(backupsDir).sort()).toEqual([
            'chat_____abcd1234_20260101-110000.jsonl',
            'chat_alice_20260101-120000.jsonl',
            'chat_manual.jsonl',
            'secrets_migration_1700000000000.json',
            'settings_other_20260101-100000.json',
            'settings_tester_20260101-110000.json',
        ]);
    });

    test('returns zero counts when backups directory is missing and throws on non-directory path', async () => {
        const missingDir = path.join(caseDir, 'does-not-exist');
        expect(await pruneChatBackupsDirectory(missingDir, { keepPerGroup: 1 })).toEqual({
            dryRun: false,
            deletedCount: 0,
            freedBytes: 0,
            keptCount: 0,
        });
        expect(await pruneUserBackupsDirectory(missingDir, 'tester', { keepPerGroup: 1 })).toEqual({
            dryRun: false,
            deletedCount: 0,
            freedBytes: 0,
            chatDeletedCount: 0,
            settingsDeletedCount: 0,
            keptChatCount: 0,
            keptSettingsCount: 0,
        });

        const fileNotDir = path.join(caseDir, 'not-a-dir');
        fs.writeFileSync(fileNotDir, 'x', 'utf8');
        await expect(pruneChatBackupsDirectory(fileNotDir, { keepPerGroup: 1 })).rejects.toThrow();
        await expect(pruneUserBackupsDirectory(fileNotDir, 'tester', { keepPerGroup: 1 })).rejects.toThrow();
    });

    test('pruneAllUsersBackups aggregates results across multiple handles', async () => {
        const dirA = path.join(caseDir, 'u1', 'backups');
        const dirB = path.join(caseDir, 'u2', 'backups');
        fs.mkdirSync(dirA, { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });

        await writeTimedFile(dirA, 'chat_a_20260101-000001.jsonl', '1111', 1000);
        await writeTimedFile(dirA, 'chat_a_20260101-000002.jsonl', '2222', 2000);
        await writeTimedFile(dirB, 'settings_u2_20260101-000001.json', '{"x":1}', 1000);
        await writeTimedFile(dirB, 'settings_u2_20260101-000002.json', '{"x":2}', 2000);

        const summary = await pruneAllUsersBackups({
            handles: ['u1', 'u2', 'u3-missing'],
            getBackupsDir: handle => path.join(caseDir, handle, 'backups'),
            keepPerGroup: 1,
            maxTotalChatBackups: -1,
            dryRun: false,
        });

        expect(summary).toEqual({
            dryRun: false,
            deletedCount: 2,
            freedBytes: Buffer.byteLength('1111') + Buffer.byteLength('{"x":1}'),
            chatDeletedCount: 1,
            settingsDeletedCount: 1,
            usersProcessed: 3,
        });
        expect(fs.readdirSync(dirA)).toEqual(['chat_a_20260101-000002.jsonl']);
        expect(fs.readdirSync(dirB)).toEqual(['settings_u2_20260101-000002.json']);
    });

    test('pruneChatBackupsDirectory groups chat_pre_overwrite_ snapshots together with regular backups', async () => {
        const backupsDir = path.join(caseDir, 'pre-overwrite-backups');
        fs.mkdirSync(backupsDir, { recursive: true });

        await writeTimedFile(backupsDir, 'chat_alice_20260101-100000.jsonl', 'reg-old', 1000);
        await writeTimedFile(backupsDir, 'chat_pre_overwrite_alice_20260101-110000.jsonl', 'pre-mid', 2000);
        await writeTimedFile(backupsDir, 'chat_alice_20260101-120000.jsonl', 'reg-new', 3000);

        const result = await pruneChatBackupsDirectory(backupsDir, { keepPerGroup: 1, dryRun: false });
        expect(result).toEqual({
            dryRun: false,
            deletedCount: 2,
            freedBytes: Buffer.byteLength('reg-old') + Buffer.byteLength('pre-mid'),
            keptCount: 1,
        });
        expect(fs.readdirSync(backupsDir)).toEqual(['chat_alice_20260101-120000.jsonl']);
    });
});
