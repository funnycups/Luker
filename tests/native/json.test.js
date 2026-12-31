import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { isNativeJsonAvailable } from '../../src/chats/jsonl-native.js';
import { searchChats } from '../../src/chats/read.js';
import { FsEngine } from '../../src/storage/engines/fs-engine.js';
import { UnreadableResourceError } from '../../src/storage/errors.js';
import { initStorage } from '../../src/storage/index.js';
import { ChatRepo } from '../../src/storage/repositories/chat-repo.js';
import { resolveRequiredNativeAddonPath, withNativeAddonEnv } from './_addon.js';

describe('native C++20 JSONL parity across FsEngine and searchChats', () => {
    let tmpDir;
    let addonPath;

    beforeEach(() => {
        addonPath = resolveRequiredNativeAddonPath();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-json-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('FsEngine chat reads and searchChats produce identical results with native JSON enabled vs disabled', async () => {
        const handle = 'parity-user';
        const userDir = path.join(tmpDir, handle);
        const dirs = {
            root: userDir,
            chats: path.join(userDir, 'chats'),
            groupChats: path.join(userDir, 'group chats'),
            groups: path.join(userDir, 'groups'),
            settings: userDir,
            worlds: path.join(userDir, 'worlds'),
            themes: path.join(userDir, 'themes'),
            movingUI: path.join(userDir, 'movingUI'),
            quickReplies: path.join(userDir, 'QuickReplies'),
            states: path.join(userDir, 'states'),
        };
        for (const dir of Object.values(dirs)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        const engine = new FsEngine({ directoriesByHandle: () => dirs });
        const repo = new ChatRepo({ engine });

        const header = {
            user_name: 'Tester',
            character_name: 'Alice',
            chat_metadata: { lorebook: 'ParityBook', note: '中文备注' },
        };
        const messages = [
            { name: 'Tester', is_user: true, mes: 'Alpha fragment with 汉字 and TIẾNG VIỆT', send_date: '2026-02-01T10:00:00.000Z', extra: { gen_id: 'gid-a' } },
            { name: 'Alice', is_user: false, mes: 'Beta fragment with Привет and ὈΔΥΣΣΕΎΣ', send_date: '2026-02-01T10:01:00.000Z', swipes: ['Beta fragment with Привет', 'Alt'], extra: { luker_generation_id: '  lgid-b  ' } },
            { name: 'Tester', is_user: true, mes: 'Tail message 🎉', send_date: '2026-02-01T10:02:00.000Z', extra: { gen_id: 'gid-c' } },
        ];

        await repo.save(handle, 'Alice', 'rich-chat', header, messages, null);
        await repo.save(handle, 'Alice', 'header-only', { user_name: 'Tester', chat_metadata: {} }, [], null);
        await repo.save(handle, 'Alice', 'name-match-only', { user_name: 'Tester', chat_metadata: {} }, [
            { name: 'Tester', is_user: true, mes: 'unrelated body' },
        ], null);

        // Also plant a BOM+CRLF chat with blank CRLF lines and a corrupt chat
        const bomFile = path.join(dirs.chats, 'Alice', 'bom-crlf.jsonl');
        fs.writeFileSync(
            bomFile,
            `\uFEFF${JSON.stringify({ user_name: 'Tester', chat_metadata: { integrity: 'bom-int' } })}\r\n\r\n`
            + `${JSON.stringify({ name: 'Tester', mes: 'BOM line one', send_date: '2026-03-01T00:00:00.000Z' })}\r\n`,
            'utf8',
        );
        const corruptFile = path.join(dirs.chats, 'Alice', 'corrupt-chat.jsonl');
        fs.writeFileSync(corruptFile, `${JSON.stringify({ chat_metadata: {} })}\n{broken json\n`, 'utf8');

        const collectSnapshot = async (nativeEnabled) => withNativeAddonEnv(nativeEnabled, addonPath, async () => {
            expect(isNativeJsonAvailable()).toBe(nativeEnabled);
            await initStorage({ mode: 'fs', directoriesByHandle: () => dirs });

            const keyRich = { kind: 'chat', handle, charDir: 'Alice', name: 'rich-chat', isGroup: false };
            const keyEmpty = { kind: 'chat', handle, charDir: 'Alice', name: 'header-only', isGroup: false };
            const keyBom = { kind: 'chat', handle, charDir: 'Alice', name: 'bom-crlf', isGroup: false };
            const keyCorrupt = { kind: 'chat', handle, charDir: 'Alice', name: 'corrupt-chat', isGroup: false };
            const keyMissing = { kind: 'chat', handle, charDir: 'Alice', name: 'absent', isGroup: false };

            const txResults = await engine.withTransaction(handle, async (tx) => {
                const corruptErrors = {};
                for (const [label, fn] of [
                    ['getChatHeader', () => tx.getChatHeader(keyCorrupt)],
                    ['getChatInfo', () => tx.getChatInfo(keyCorrupt)],
                    ['getLastChatMessage', () => tx.getLastChatMessage(keyCorrupt)],
                    ['getChatMessagesRange', () => tx.getChatMessagesRange(keyCorrupt, 0)],
                    ['getChatMessagesBySeq', () => tx.getChatMessagesBySeq(keyCorrupt, [0])],
                    ['findChatMessagesByGenIds', () => tx.findChatMessagesByGenIds(keyCorrupt, { genIds: ['x'] })],
                ]) {
                    try {
                        fn();
                        corruptErrors[label] = 'did-not-throw';
                    } catch (err) {
                        corruptErrors[label] = {
                            isUnreadable: err instanceof UnreadableResourceError,
                            message: err.message,
                        };
                    }
                }

                return {
                    richHeader: tx.getChatHeader(keyRich),
                    richInfo: tx.getChatInfo(keyRich),
                    richLast: tx.getLastChatMessage(keyRich),
                    richRange0: tx.getChatMessagesRange(keyRich, 0),
                    richRange1: tx.getChatMessagesRange(keyRich, 1),
                    richRangeEnd: tx.getChatMessagesRange(keyRich, 10),
                    richBySeq: [...tx.getChatMessagesBySeq(keyRich, [2, 0, 99]).entries()],
                    richGenIds: (() => {
                        const r = tx.findChatMessagesByGenIds(keyRich, {
                            genIds: ['gid-a', 'gid-c', 'missing'],
                            lukerGenIds: ['lgid-b', 'missing'],
                        });
                        return {
                            matchedGenIds: [...r.matchedGenIds].sort(),
                            matchedLukerGenIds: [...r.matchedLukerGenIds].sort(),
                        };
                    })(),
                    emptyHeader: tx.getChatHeader(keyEmpty),
                    emptyInfo: tx.getChatInfo(keyEmpty),
                    emptyLast: tx.getLastChatMessage(keyEmpty),
                    bomInfo: tx.getChatInfo(keyBom),
                    bomFullDoc: await tx.getResource(keyBom),
                    missingInfo: tx.getChatInfo(keyMissing),
                    corruptErrors,
                };
            });

            const owner = { handle, directories: dirs };
            const searchAll = await searchChats(owner, { charDir: 'Alice', query: '' });
            const searchCrossMsg = await searchChats(owner, { charDir: 'Alice', query: 'alpha привет tiếng việt ὀδυσσεύς' });
            const searchName = await searchChats(owner, { charDir: 'Alice', query: 'name-match' });
            const searchCjk = await searchChats(owner, { charDir: 'Alice', query: '汉字' });
            const searchLimited = await searchChats(owner, { charDir: 'Alice', query: '', max: 2 });

            return {
                txResults,
                searchAll,
                searchCrossMsg,
                searchName,
                searchCjk,
                searchLimited,
            };
        });

        const jsSnapshot = await collectSnapshot(false);
        const nativeSnapshot = await collectSnapshot(true);

        expect(nativeSnapshot).toEqual(jsSnapshot);
        expect(nativeSnapshot.txResults.corruptErrors.getChatInfo.isUnreadable).toBe(true);
        expect(nativeSnapshot.searchCrossMsg).toHaveLength(1);
        expect(nativeSnapshot.searchCrossMsg[0].file_name).toBe('rich-chat.jsonl');
        expect(nativeSnapshot.searchName.map((r) => r.file_name)).toEqual(['name-match-only.jsonl']);
    });
});
