import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, test } from '@jest/globals';

import { ensureRun, trackScope } from './harness/jest-run.js';
import { currentScopeForResources } from './harness/storage-scope.js';
import { setConfigFilePath } from '../src/util.js';
import { compareDataMaidBackupsNewestFirst, selectOlderBackupItems } from '../public/scripts/data-maid-backup-prune.js';

let DataMaidService;

function emptyRawReport(overrides = {}) {
    return {
        images: [],
        files: [],
        chats: [],
        groupChats: [],
        avatarThumbnails: [],
        backgroundThumbnails: [],
        personaThumbnails: [],
        chatBackups: [],
        settingsBackups: [],
        ...overrides,
    };
}

describe('Data Maid backup pruning helpers', () => {
    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'data-maid-backup-prune-cfg' }));
        const cfgDir = (await scope.directory('cfg')).path;
        const cfgPath = path.join(cfgDir, 'config.yaml');
        fs.writeFileSync(cfgPath, 'backups:\n  chat:\n    enabled: true\n', 'utf8');
        setConfigFilePath(cfgPath);
        ({ DataMaidService } = await import('../src/endpoints/data-maid.js'));
    });

    let caseDir;

    beforeEach(async () => {
        caseDir = (await currentScopeForResources().directory('case')).path;
    });

    test('DataMaidService.sanitizeReport annotates native chat and settings backups only', async () => {
        const backupsDir = path.join(caseDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });

        const makeFile = (name, content, mtimeMs) => {
            const p = path.join(backupsDir, name);
            fs.writeFileSync(p, content, 'utf8');
            fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
            return p;
        };

        const chatNative = makeFile('chat_default_seraphina_20260905-020515.jsonl', 'a', 1000);
        const chatCjk = makeFile('chat_____a1b2c3d4_20260905-020525.jsonl', 'b', 2000);
        const chatCustom = makeFile('chat_manual.jsonl', 'c', 3000);
        const settingsOwn = makeFile('settings_tester_20260905-020515.json', '{}', 1000);
        const settingsOther = makeFile('settings_other_20260905-020515.json', '{}', 1000);
        const settingsCustom = makeFile('settings_tester_manual.json', '{}', 1000);

        const service = new DataMaidService('tester', { root: caseDir, backups: backupsDir });
        const sanitized = await service.sanitizeReport(emptyRawReport({
            chatBackups: [chatNative, chatCjk, chatCustom],
            settingsBackups: [settingsOwn, settingsOther, settingsCustom],
        }));

        const byName = list => Object.fromEntries(list.map(item => [item.name, item]));
        const chats = byName(sanitized.chatBackups);
        expect(chats['chat_default_seraphina_20260905-020515.jsonl'].backupGroup).toBe('default_seraphina');
        expect(chats['chat_default_seraphina_20260905-020515.jsonl'].backupTimestamp).toBe('20260905-020515');
        expect(chats['chat_____a1b2c3d4_20260905-020525.jsonl'].backupGroup).toBe('____a1b2c3d4');
        expect(chats['chat_____a1b2c3d4_20260905-020525.jsonl'].backupTimestamp).toBe('20260905-020525');
        expect(chats['chat_manual.jsonl'].backupGroup).toBeUndefined();
        expect(chats['chat_manual.jsonl'].backupTimestamp).toBeUndefined();

        const settings = byName(sanitized.settingsBackups);
        expect(settings['settings_tester_20260905-020515.json'].backupGroup).toBe('settings');
        expect(settings['settings_tester_20260905-020515.json'].backupTimestamp).toBe('20260905-020515');
        expect(settings['settings_other_20260905-020515.json'].backupGroup).toBeUndefined();
        expect(settings['settings_tester_manual.json'].backupGroup).toBeUndefined();
    });

    test('selectOlderBackupItems keeps newest per backupGroup, skips ungrouped items, and adapts after manual delete', () => {
        const items = [
            { name: 'chat_alice_20260101-100000.jsonl', hash: 'a1', size: 10, mtime: 1000, backupGroup: 'alice', backupTimestamp: '20260101-100000' },
            { name: 'chat_alice_20260101-120000.jsonl', hash: 'a3', size: 30, mtime: 2000, backupGroup: 'alice', backupTimestamp: '20260101-120000' },
            { name: 'chat_alice_20260101-110000.jsonl', hash: 'a2', size: 20, mtime: 2000, backupGroup: 'alice', backupTimestamp: '20260101-110000' },
            { name: 'chat_bob_20260101-100000.jsonl', hash: 'b1', size: 40, mtime: 1500, backupGroup: 'bob', backupTimestamp: '20260101-100000' },
            { name: 'chat_manual.jsonl', hash: 'm1', size: 50, mtime: 500 },
        ];

        const sorted = items.slice().sort(compareDataMaidBackupsNewestFirst);
        expect(sorted.map(i => i.hash)).toEqual(['a3', 'a2', 'b1', 'a1', 'm1']);

        const firstPass = selectOlderBackupItems(sorted);
        expect(firstPass.olderItems.map(i => i.hash)).toEqual(['a2', 'a1']);
        expect(firstPass.freedBytes).toBe(30);

        // Simulate user manually deleting the newest backup (a3) before clicking "Keep only latest".
        const afterManualDelete = sorted.filter(i => i.hash !== 'a3');
        const secondPass = selectOlderBackupItems(afterManualDelete);
        expect(secondPass.olderItems.map(i => i.hash)).toEqual(['a1']);
        expect(secondPass.freedBytes).toBe(10);
    });

    test('DataMaidService.generateReport recognizes uppercase .PNG character cards as owning their chat folder', async () => {
        const dirs = {
            root: caseDir,
            characters: path.join(caseDir, 'characters'),
            chats: path.join(caseDir, 'chats'),
            groupChats: path.join(caseDir, 'group chats'),
            groups: path.join(caseDir, 'groups'),
            userImages: path.join(caseDir, 'user/images'),
            files: path.join(caseDir, 'user/files'),
            thumbnailsAvatar: path.join(caseDir, 'thumbnails/avatar'),
            thumbnailsBg: path.join(caseDir, 'thumbnails/bg'),
            thumbnailsPersona: path.join(caseDir, 'thumbnails/persona'),
            backgrounds: path.join(caseDir, 'backgrounds'),
            avatars: path.join(caseDir, 'User Avatars'),
            backups: path.join(caseDir, 'backups'),
        };
        for (const dir of Object.values(dirs)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        fs.writeFileSync(path.join(dirs.characters, 'Alice.PNG'), 'stub-png');
        const ownedChat = path.join(dirs.chats, 'Alice', 'session.jsonl');
        const orphanChat = path.join(dirs.chats, 'Orphan', 'loose.jsonl');
        fs.mkdirSync(path.dirname(ownedChat), { recursive: true });
        fs.mkdirSync(path.dirname(orphanChat), { recursive: true });
        fs.writeFileSync(ownedChat, '{}\n');
        fs.writeFileSync(orphanChat, '{}\n');

        const service = new DataMaidService('tester', dirs);
        const report = await service.generateReport();
        expect(report.chats).toEqual([orphanChat]);
    });
});
