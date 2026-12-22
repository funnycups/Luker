import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { appendMessages, saveChat } from '../../src/chats/mutations.js';
import { getChatRepo, initStorage } from '../../src/storage/index.js';

describe('saveChat incomingGenerationId deduplication', () => {
    let tmpDir;
    let dirs;

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-gen-dedup-'));
        dirs = {
            root: tmpDir,
            chats: path.join(tmpDir, 'chats'),
            groupChats: path.join(tmpDir, 'group chats'),
            groups: path.join(tmpDir, 'groups'),
            backups: path.join(tmpDir, 'backups'),
        };
        for (const dir of Object.values(dirs)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => dirs,
        });
    });

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('saveChat records incomingGenerationId so stale-integrity appendMessages short-circuits idempotently', async () => {
        const owner = { handle: 'gen-dedup-user', directories: dirs };
        const target = { charDir: 'Alice', name: 'chat-1', isGroup: false };

        const saved = await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                { name: 'Alice', is_user: false, mes: 'hello' },
            ],
            isNewChat: true,
            checkIntegrity: false,
            incomingGenerationId: 'gen-1',
        });

        const replay = await appendMessages(owner, target, {
            messages: [{ name: 'Alice', is_user: false, mes: 'hello', extra: { luker_generation_id: 'gen-1' } }],
            integrity: 'stale-integrity',
            incomingGenerationId: 'gen-1',
        });

        expect(replay).toMatchObject({
            appended: 0,
            matched_existing_generation_id: true,
            integrity: saved.integrity,
        });

        const persisted = await getChatRepo().get('gen-dedup-user', 'Alice', 'chat-1', { isGroup: false });
        expect(persisted.body).toHaveLength(1);
    });
});
