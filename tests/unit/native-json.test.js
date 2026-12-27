import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { resetNativeBindingCache } from '../../src/native/binding.js';
import {
    findGenIdsBuffer,
    inspectJsonlBuffer,
    inspectJsonlFile,
    isNativeJsonAvailable,
    parseJsonlLines,
    readJsonlBySeq,
    readJsonlRange,
    searchJsonlBuffer,
    searchJsonlFile,
    searchJsonlFilesAsync,
} from '../../src/chats/jsonl-native.js';
import { searchChats } from '../../src/chats/read.js';
import { FsEngine } from '../../src/storage/engines/fs-engine.js';
import { UnreadableResourceError } from '../../src/storage/errors.js';
import { initStorage } from '../../src/storage/index.js';
import { ChatRepo } from '../../src/storage/repositories/chat-repo.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILT_ADDON_PATH = path.join(REPO_ROOT, 'native-core', 'build', 'luker_native.node');
const HAS_BUILT_ADDON = Boolean(process.env.LUKER_NATIVE_ADDON) || fs.existsSync(BUILT_ADDON_PATH);

function withNativeAddonEnv(enabled, fn) {
    const prevDisable = process.env.LUKER_NATIVE_DISABLE;
    const prevAddon = process.env.LUKER_NATIVE_ADDON;
    if (enabled) {
        delete process.env.LUKER_NATIVE_DISABLE;
        if (!process.env.LUKER_NATIVE_ADDON) {
            process.env.LUKER_NATIVE_ADDON = BUILT_ADDON_PATH;
        }
    } else {
        process.env.LUKER_NATIVE_DISABLE = '1';
    }
    resetNativeBindingCache();

    const restore = () => {
        if (prevDisable === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisable;
        if (prevAddon === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddon;
        resetNativeBindingCache();
    };

    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            return result.finally(restore);
        }
        restore();
        return result;
    } catch (error) {
        restore();
        throw error;
    }
}

describe('src/chats/jsonl-native.js', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-json-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('returns null cleanly when native binding is disabled', () => {
        withNativeAddonEnv(false, () => {
            expect(isNativeJsonAvailable()).toBe(false);
            expect(inspectJsonlBuffer('{"chat_metadata":{}}\n')).toBeNull();
            expect(parseJsonlLines('{"a":1}\n')).toBeNull();
        });
    });

    if (!HAS_BUILT_ADDON) {
        return;
    }

    test('inspect, range, by-seq, gen-id, parseJsonlLines, and search handle BOM, CRLF, Unicode, swipes, and corrupt lines', async () => {
        await withNativeAddonEnv(true, async () => {
            expect(isNativeJsonAvailable()).toBe(true);

            const header = { user_name: '用户', character_name: 'Alice', chat_metadata: { integrity: 'int-1', note: 'meta' } };
            const messages = [
                {
                    name: 'User',
                    is_user: true,
                    mes: 'First message with ELEPHANTS and Привет 🌍',
                    send_date: '2026-01-01T00:00:00.000Z',
                    extra: { gen_id: 'g-0', luker_generation_id: ' lg-0 ' },
                },
                {
                    name: 'Alice',
                    is_user: false,
                    mes: 'Second message about 大象 and "quotes"',
                    send_date: '2026-01-02T00:00:00.000Z',
                    swipes: ['Second message about 大象 and "quotes"', 'Hidden DRAGON alternate'],
                    extra: { gen_id: 'g-1', large_blob: 'x'.repeat(2048) },
                },
                {
                    name: 'User',
                    is_user: true,
                    mes: 'Third tail message',
                    send_date: 1735862400000,
                    extra: { luker_generation_id: 'lg-2' },
                },
            ];

            const raw = `\uFEFF${JSON.stringify(header)}\r\n\r\n${JSON.stringify(messages[0])}\r\n\n\uFEFF${JSON.stringify(messages[1])}\r\n${JSON.stringify(messages[2])}\r\n`;
            const chatFile = path.join(tmpDir, 'unicode.jsonl');
            fs.writeFileSync(chatFile, raw, 'utf8');

            const inspectedFile = inspectJsonlFile(chatFile);
            const inspectedBuf = inspectJsonlBuffer(Buffer.from(raw, 'utf8'));
            expect(inspectedFile).toEqual(inspectedBuf);
            expect(inspectedFile.messageCount).toBe(3);
            expect(JSON.parse(inspectedFile.headerJson)).toEqual(header);
            expect(JSON.parse(inspectedFile.lastMessageJson)).toEqual(messages[2]);
            expect(inspectedFile.byteSize).toBe(Buffer.byteLength(raw, 'utf8'));
            expect(inspectedFile.firstLineBytes).toBe(Buffer.byteLength(JSON.stringify(header), 'utf8'));

            // Range reads: positive, count-limited, and negative tail
            const tailTwo = readJsonlRange(chatFile, -2);
            expect(tailTwo.map((l) => JSON.parse(l))).toEqual([messages[1], messages[2]]);

            const middleOne = readJsonlRange(chatFile, 1, 1);
            expect(middleOne.map((l) => JSON.parse(l))).toEqual([messages[1]]);

            // By-seq lookup
            const bySeq = readJsonlBySeq(chatFile, [2, 0, 99]);
            expect(bySeq.map((item) => ({ seq: item.seq, mes: JSON.parse(item.json).mes }))).toEqual([
                { seq: 0, mes: messages[0].mes },
                { seq: 2, mes: messages[2].mes },
            ]);

            // Gen ID scan
            const genFound = findGenIdsBuffer(Buffer.from(raw, 'utf8'), ['g-1', 'absent'], ['lg-0', 'lg-2']);
            expect(genFound.matchedGenIds).toEqual(['g-1']);
            expect(new Set(genFound.matchedLukerGenIds)).toEqual(new Set(['lg-0', 'lg-2']));

            // Search: Cyrillic case-insensitivity, swipes, cross-message fragments, numeric send_date
            const cyrillicHit = searchJsonlFile(chatFile, 'привет');
            expect(cyrillicHit.matches).toHaveLength(1);
            expect(cyrillicHit.matches[0]).toMatchObject({ seq: 0, matchedField: 'mes', name: 'User' });
            expect(cyrillicHit.lastMessageSendDate).toBe(1735862400000);

            const swipeHit = searchJsonlBuffer(Buffer.from(raw, 'utf8'), 'dragon', { includeSwipes: true });
            expect(swipeHit.matches).toHaveLength(1);
            expect(swipeHit.matches[0]).toMatchObject({ seq: 1, matchedField: 'swipe', swipeIndex: 1 });

            const fragHit = searchJsonlFile(chatFile, 'elephants 大象', { matchAllFragments: true });
            expect(fragHit.allFragmentsMatched).toBe(true);
            expect(fragHit.completingSeq).toBe(1);
            expect(fragHit.completingMessage).toBe(messages[1].mes);

            // Corrupt line reports actionable line number and error code
            const corruptFile = path.join(tmpDir, 'corrupt.jsonl');
            fs.writeFileSync(corruptFile, `${JSON.stringify(header)}\n${JSON.stringify(messages[0])}\n{"mes": broken}\n`);
            let corruptErr = null;
            try {
                inspectJsonlFile(corruptFile);
            } catch (error) {
                corruptErr = error;
            }
            expect(corruptErr).toMatchObject({
                code: 'LUKER_JSONL_PARSE_ERROR',
                line: 3,
            });
            expect(corruptErr.message).toContain('line 3');

            // Symlink refusal on direct file reads
            const symlinkPath = path.join(tmpDir, 'link.jsonl');
            fs.symlinkSync(chatFile, symlinkPath);
            let symlinkErr = null;
            try {
                inspectJsonlFile(symlinkPath);
            } catch (error) {
                symlinkErr = error;
            }
            expect(symlinkErr).toMatchObject({
                code: 'LUKER_JSONL_NOT_REGULAR_FILE',
            });

            // Async batch search isolates corrupt & missing files without aborting valid files
            const missingFile = path.join(tmpDir, 'missing.jsonl');
            const batch = await searchJsonlFilesAsync([chatFile, corruptFile, missingFile], 'elephants', { matchAllFragments: true });
            expect(batch).toHaveLength(3);
            expect(batch[0]).toMatchObject({ ok: true, filePath: chatFile });
            expect(batch[0].result.allFragmentsMatched).toBe(true);
            expect(batch[1]).toMatchObject({ ok: false, filePath: corruptFile, code: 'LUKER_JSONL_PARSE_ERROR', line: 3 });
            expect(batch[2]).toMatchObject({ ok: false, filePath: missingFile, code: 'LUKER_JSONL_ENOENT' });

            // parseJsonlLines
            const parsedLines = parseJsonlLines('\uFEFF{"a":1}\r\n   \r\n{"b":2}\n', { skipWhitespaceLines: true });
            expect(parsedLines).toEqual(['{"a":1}', '{"b":2}']);
        });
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
            { name: 'Tester', is_user: true, mes: 'Alpha fragment with 汉字', send_date: '2026-02-01T10:00:00.000Z', extra: { gen_id: 'gid-a' } },
            { name: 'Alice', is_user: false, mes: 'Beta fragment with Привет', send_date: '2026-02-01T10:01:00.000Z', swipes: ['Beta fragment with Привет', 'Alt'], extra: { luker_generation_id: '  lgid-b  ' } },
            { name: 'Tester', is_user: true, mes: 'Tail message 🎉', send_date: '2026-02-01T10:02:00.000Z', extra: { gen_id: 'gid-c' } },
        ];

        await repo.save(handle, 'Alice', 'rich-chat', header, messages, null);
        await repo.save(handle, 'Alice', 'header-only', { user_name: 'Tester', chat_metadata: {} }, [], null);
        await repo.save(handle, 'Alice', 'name-match-only', { user_name: 'Tester', chat_metadata: {} }, [
            { name: 'Tester', is_user: true, mes: 'unrelated body' },
        ], null);

        // Also plant a BOM+CRLF chat and a corrupt chat
        const bomFile = path.join(dirs.chats, 'Alice', 'bom-crlf.jsonl');
        fs.writeFileSync(
            bomFile,
            `\uFEFF${JSON.stringify({ user_name: 'Tester', chat_metadata: { integrity: 'bom-int' } })}\r\n`
            + `${JSON.stringify({ name: 'Tester', mes: 'BOM line one', send_date: '2026-03-01T00:00:00.000Z' })}\r\n`,
            'utf8',
        );
        const corruptFile = path.join(dirs.chats, 'Alice', 'corrupt-chat.jsonl');
        fs.writeFileSync(corruptFile, `${JSON.stringify({ chat_metadata: {} })}\n{broken json\n`, 'utf8');

        const collectSnapshot = async (nativeEnabled) => withNativeAddonEnv(nativeEnabled, async () => {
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
                    missingInfo: tx.getChatInfo(keyMissing),
                    corruptErrors,
                };
            });

            const owner = { handle, directories: dirs };
            const searchAll = await searchChats(owner, { charDir: 'Alice', query: '' });
            const searchCrossMsg = await searchChats(owner, { charDir: 'Alice', query: 'alpha привет' });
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
