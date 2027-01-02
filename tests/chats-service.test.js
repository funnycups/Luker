import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initStorage, getChatRepo, getGroupRepo, getStorageEngine } from '../src/storage/index.js';
import { ConflictError, NotFoundError, UnreadableResourceError } from '../src/storage/errors.js';
import { setDirtyListener } from '../src/sync/in-progress-gate.js';
import { getConfigEnvKeys } from '../src/util.js';
import {
    ChatIntegrityConflictError,
    ChatPatchConflictError,
    ChatPatchValidationError,
    ChatValidationError,
} from '../src/chats/errors.js';
import { flushChatBackups, getBackupKey } from '../src/chats/backups.js';
import { ensureRecentChatIndex, invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import {
    resolveChatTarget,
    getChat,
    getChatSummary,
    searchChats,
    getRecentChats,
    exportChat,
    getChatState,
    getChatStateBatch,
    saveChat,
    appendMessages,
    patchMessages,
    updateMetadata,
    patchMetadata,
    mergeChats,
    splitChat,
    renameChat,
    deleteChat,
    importCharacterChats,
    importGroupChat,
    patchChatState,
    setChatState,
    deleteChatState,
} from '../src/chats/service.js';

const BACKUP_CONFIG_KEYS = [
    'backups.chat.enabled',
    'backups.chat.checkIntegrity',
    'backups.chat.maxTotalBackups',
    'backups.chat.throttleInterval',
    'backups.common.numberOfBackups',
];

function collectAllEnvKeys() {
    const keys = [];
    for (const configKey of BACKUP_CONFIG_KEYS) {
        keys.push(...getConfigEnvKeys(configKey));
    }
    return [...new Set(keys)];
}

function saveAndConfigureBackupEnv() {
    const allKeys = collectAllEnvKeys();
    const saved = Object.fromEntries(allKeys.map(k => [k, process.env[k]]));
    for (const k of allKeys) {
        delete process.env[k];
    }
    process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'true';
    process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';
    process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
    process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
    process.env.SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS = '50';
    return saved;
}

function restoreEnv(saved) {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
}

async function captureError(fn) {
    try {
        await fn();
        return null;
    } catch (err) {
        return err;
    }
}

function findFilesRecursive(dir) {
    if (!fs.existsSync(dir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...findFilesRecursive(full));
        } else {
            results.push(full);
        }
    }
    return results;
}

function makeMessage(name, mes, extra = {}) {
    return {
        name,
        is_user: name === 'User',
        is_system: false,
        send_date: '2026-06-22T12:00:00.000Z',
        mes,
        extra,
    };
}

describe('resolveChatTarget', () => {
    const owner = {
        handle: 'default-user',
        directories: {
            root: '/tmp/user-root',
            chats: '/tmp/user-root/chats',
            groupChats: '/tmp/user-root/group chats',
            backups: '/tmp/user-root/backups',
        },
    };

    test('resolves character chat targets from avatar_url/file_name and charDir/name', () => {
        const fromAvatar = resolveChatTarget(owner, {
            avatar_url: 'Alice.png',
            file_name: 'chat-1.jsonl.jsonl',
        });
        expect(fromAvatar).toEqual({
            handle: 'default-user',
            isGroup: false,
            charDir: 'Alice',
            name: 'chat-1',
            groupId: undefined,
            repoOptions: { isGroup: false },
            logicalFilePath: path.join('/tmp/user-root/chats', 'Alice', 'chat-1.jsonl'),
            backupName: 'Alice',
            indexOverrides: { avatar: 'Alice.png' },
        });

        const fromCharDir = resolveChatTarget(owner, {
            charDir: 'Bob',
            name: 'v1.2',
        });
        expect(fromCharDir).toMatchObject({
            handle: 'default-user',
            isGroup: false,
            charDir: 'Bob',
            name: 'v1.2',
            groupId: undefined,
            repoOptions: { isGroup: false },
            backupName: 'Bob',
            indexOverrides: { avatar: 'Bob.png' },
        });

        const fromUppercaseAvatar = resolveChatTarget(owner, {
            avatar_url: 'Alice.PNG',
            file_name: 'chat-upper',
        });
        expect(fromUppercaseAvatar).toEqual({
            handle: 'default-user',
            isGroup: false,
            charDir: 'Alice',
            name: 'chat-upper',
            groupId: undefined,
            repoOptions: { isGroup: false },
            logicalFilePath: path.join('/tmp/user-root/chats', 'Alice', 'chat-upper.jsonl'),
            backupName: 'Alice',
            indexOverrides: { avatar: 'Alice.PNG' },
        });

        const fromCharDirAndUppercaseAvatar = resolveChatTarget(owner, {
            charDir: 'Alice',
            avatarUrl: 'Alice.PNG',
            name: 'chat-upper-2',
        });
        expect(fromCharDirAndUppercaseAvatar.charDir).toBe('Alice');
        expect(fromCharDirAndUppercaseAvatar.indexOverrides).toEqual({ avatar: 'Alice.PNG' });
    });

    test('resolves group chat targets with charDir="" and groupId=name', () => {
        const resolved = resolveChatTarget(owner, {
            isGroup: true,
            id: 'group-session-1.jsonl',
        });
        expect(resolved).toEqual({
            handle: 'default-user',
            isGroup: true,
            charDir: '',
            name: 'group-session-1',
            groupId: 'group-session-1',
            repoOptions: { isGroup: true, groupId: 'group-session-1' },
            logicalFilePath: path.join('/tmp/user-root/group chats', 'group-session-1.jsonl'),
            backupName: 'group-session-1',
            indexOverrides: {},
        });
    });

    test('rejects invalid or path-traversing targets with ChatValidationError', async () => {
        for (const bad of [
            {},
            { avatar_url: '../escape.png', file_name: 'c1' },
            { charDir: 'Alice', name: '../escape' },
            { charDir: '..', name: 'c1' },
            { isGroup: true, id: '../evil' },
            { isGroup: true },
        ]) {
            const err = await captureError(() => resolveChatTarget(owner, bad));
            expect(err).toBeInstanceOf(ChatValidationError);
            expect(err.status).toBe(400);
        }
    });
});

describe.each([
    { name: 'fs', mode: 'fs' },
    { name: 'sqlite', mode: 'sqlite' },
])('src/chats/service.js on $name engine', ({ mode }) => {
    const handle = 'default-user';
    let savedEnv;
    let tmpRoot;
    let directories;
    let owner;

    beforeEach(async () => {
        savedEnv = saveAndConfigureBackupEnv();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-chat-service-${mode}-`));
        const userRoot = path.join(tmpRoot, handle);
        directories = {
            root: userRoot,
            chats: path.join(userRoot, 'chats'),
            groupChats: path.join(userRoot, 'group chats'),
            groups: path.join(userRoot, 'groups'),
            backups: path.join(userRoot, 'backups'),
        };
        for (const dir of Object.values(directories)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        await initStorage({
            mode,
            directoriesByHandle: (h) => {
                if (h === handle) return directories;
                throw new Error(`Unknown handle: ${h}`);
            },
        });

        owner = { handle, directories };
    });

    afterEach(async () => {
        setDirtyListener(null);
        flushChatBackups(directories.backups);
        await invalidateRecentChatIndex(owner);
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        restoreEnv(savedEnv);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('saveChat, appendMessages, patchMessages, updateMetadata, and patchMetadata never write .chat_sync.json and enforce real DB/FS integrity', async () => {
        const target = { charDir: 'Alice', name: 'main-chat' };
        const header = { user_name: 'User', character_name: 'Alice', chat_metadata: { note: 'v0' } };
        const initialMsg = makeMessage('User', 'Hello Alice');

        const saved = await saveChat(owner, target, { chatData: [header, initialMsg] });
        expect(typeof saved.integrity).toBe('string');
        expect(saved.integrity.length).toBeGreaterThan(0);

        const appended = await appendMessages(owner, target, {
            messages: [makeMessage('Alice', 'Hello User')],
            integrity: saved.integrity,
        });
        expect(appended.appended).toBe(1);
        expect(appended.created).toBe(false);
        expect(appended.integrity).toBe(saved.integrity);

        const patched = await patchMessages(owner, target, {
            operations: [{ op: 'replace', path: '/1/mes', value: 'Hello User (edited)' }],
            integrity: appended.integrity,
        });
        expect(patched.applied).toBe(1);
        expect(patched.total_messages).toBe(2);
        expect(patched.integrity).toBe(saved.integrity);

        const metaUpdated = await updateMetadata(owner, target, {
            chatMetadata: { note: 'v1', extraFlag: true },
            integrity: patched.integrity,
        });
        expect(metaUpdated).toMatchObject({ updated: true, total_messages: 2, created: false });
        expect(metaUpdated.integrity).toBe(saved.integrity);

        const metaPatched = await patchMetadata(owner, target, {
            operations: [{ op: 'add', path: '/patchedKey', value: 42 }],
            integrity: metaUpdated.integrity,
        });
        expect(metaPatched).toMatchObject({ applied: 1, total_messages: 2, created: false });
        const latestIntegrity = metaPatched.integrity;
        expect(latestIntegrity).toBe(saved.integrity);

        // No .luker-state.*.chat_sync.json sidecar files may ever be created.
        const diskFiles = [
            ...findFilesRecursive(directories.chats),
            ...findFilesRecursive(directories.groupChats),
        ];
        expect(diskFiles.some(f => f.includes('.chat_sync.json'))).toBe(false);
        const expectedDiskCount = mode === 'sqlite' ? 0 : 1;
        expect(diskFiles).toHaveLength(expectedDiskCount);

        // Stale integrity across all 5 write endpoints must throw ChatIntegrityConflictError with real currentIntegrity.
        const staleSlug = 'stale-integrity-token';
        const staleCases = [
            () => saveChat(owner, target, {
                chatData: [{ ...header, chat_metadata: { integrity: staleSlug } }, initialMsg],
            }),
            () => appendMessages(owner, target, {
                messages: [makeMessage('User', 'Should fail')],
                integrity: staleSlug,
            }),
            () => patchMessages(owner, target, {
                operations: [{ op: 'replace', path: '/0/mes', value: 'Should fail' }],
                integrity: staleSlug,
            }),
            () => updateMetadata(owner, target, {
                chatMetadata: { note: 'bad' },
                integrity: staleSlug,
            }),
            () => patchMetadata(owner, target, {
                operations: [{ op: 'replace', path: '/note', value: 'bad' }],
                integrity: staleSlug,
            }),
        ];

        for (const runStale of staleCases) {
            const err = await captureError(runStale);
            expect(err).toBeInstanceOf(ChatIntegrityConflictError);
            expect(err.status).toBe(409);
            expect(err.code).toBe('integrity');
            expect(err.currentIntegrity).toBe(latestIntegrity);
            expect(err.expectedIntegrity).toBe(staleSlug);
        }

        // Verify stored state remained untouched after all 5 rejected writes.
        const current = await getChat(owner, target);
        expect(current.integrity).toBe(latestIntegrity);
        expect(current.body.map(m => m.mes)).toEqual(['Hello Alice', 'Hello User (edited)']);
        expect(current.header.chat_metadata).toMatchObject({ note: 'v1', extraFlag: true, patchedKey: 42 });
    });

    test('saveChat handles allowHeaderless for group chats and propagates UnreadableResourceError on getChat', async () => {
        const groupTarget = { isGroup: true, groupId: 'grp-headerless' };
        const saved = await saveChat(owner, groupTarget, {
            chatData: [makeMessage('User', 'Group start')],
            allowHeaderless: true,
        });
        expect(saved.integrity).toBeTruthy();

        const loaded = await getChat(owner, groupTarget);
        expect(loaded.header.chat_metadata).toEqual({ integrity: saved.integrity });
        expect(loaded.body).toHaveLength(1);
        expect(loaded.body[0].mes).toBe('Group start');

        const missing = await getChat(owner, { charDir: 'Alice', name: 'missing-chat' });
        expect(missing).toBeNull();
    });

    test('appendMessages creates missing chats, deduplicates by 60s generation id and tail equality, and strips luker_generation_id', async () => {
        const target = { charDir: 'Alice', name: 'dedup-chat' };
        const firstMsg = makeMessage('Alice', 'First reply', { luker_generation_id: 'gen-1', model: 'm1' });

        const created = await appendMessages(owner, target, {
            messages: [firstMsg],
            chatMetadata: { note: 'created' },
            incomingGenerationId: 'gen-1',
        });
        expect(created).toMatchObject({ appended: 1, created: true });
        expect(created.integrity).toBeTruthy();
        // Original caller payload should not be mutated to drop extra field if caller inspects it later,
        // while stored message must be stripped of luker_generation_id.
        const storedAfterCreate = await getChat(owner, target);
        expect(storedAfterCreate.body[0].extra).toEqual({ model: 'm1' });
        expect('luker_generation_id' in storedAfterCreate.body[0].extra).toBe(false);

        // Retry with same generation id (even slightly altered metadata or same message) is skipped via gen-id dedup.
        const genRetry = await appendMessages(owner, target, {
            messages: [makeMessage('Alice', 'Retry variant', { luker_generation_id: 'gen-1' })],
            integrity: created.integrity,
            incomingGenerationId: 'gen-1',
        });
        expect(genRetry).toMatchObject({
            appended: 0,
            created: false,
            skipped: 1,
            matched_existing_generation_id: true,
            integrity: created.integrity,
        });

        // Tail-message content equality dedup even with a different generation id.
        const secondMsg = makeMessage('User', 'Next prompt');
        const appendedTwo = await appendMessages(owner, target, {
            messages: [makeMessage('Alice', 'First reply', { model: 'm1' }), secondMsg],
            integrity: created.integrity,
            incomingGenerationId: 'gen-2',
        });
        expect(appendedTwo).toMatchObject({
            appended: 1,
            created: false,
            skipped: 1,
            matched_existing_generation_id: false,
        });
        const storedAfterSecond = await getChat(owner, target);
        expect(storedAfterSecond.body.map(m => m.mes)).toEqual(['First reply', 'Next prompt']);
    });

    test('group patchMessages with allowDocumentPointers=true strips luker_generation_id and supports relative and /body pointers', async () => {
        const target = { isGroup: true, groupId: 'grp-patch-test' };

        // allowMissing: false rejects missing chat with ChatValidationError('chat_not_found', 400).
        const missingErr = await captureError(() => patchMessages(owner, target, {
            operations: [{ op: 'replace', path: '/0/mes', value: 'x' }],
            allowMissing: false,
        }));
        expect(missingErr).toBeInstanceOf(ChatValidationError);
        expect(missingErr.code).toBe('chat_not_found');
        expect(missingErr.status).toBe(400);

        await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: '', chat_metadata: { tag: 'keep' } },
                makeMessage('User', 'msg-0'),
                makeMessage('Bot', 'msg-1', { model: 'm1' }),
            ],
        });

        // Message-relative pointer with embedded luker_generation_id and explicit /extra/luker_generation_id op.
        const relPatch = await patchMessages(owner, target, {
            allowMissing: false,
            allowDocumentPointers: true,
            incomingGenerationId: 'grp-gen-1',
            operations: [
                { op: 'add', path: '/1/extra/luker_generation_id', value: 'grp-gen-1' },
                {
                    op: 'replace',
                    path: '/1',
                    value: makeMessage('Bot', 'msg-1-rel', { model: 'm1', luker_generation_id: 'grp-gen-1' }),
                },
            ],
        });
        expect(relPatch).toMatchObject({ applied: 1, total_messages: 2 });

        let current = await getChat(owner, target);
        expect(current.body[1].mes).toBe('msg-1-rel');
        expect('luker_generation_id' in current.body[1].extra).toBe(false);

        // Document-relative /body and /header pointers with /body/.../extra/luker_generation_id stripped.
        const docPatch = await patchMessages(owner, target, {
            allowMissing: false,
            allowDocumentPointers: true,
            integrity: relPatch.integrity,
            operations: [
                { op: 'replace', path: '/body/0/extra/luker_generation_id', value: 'drop-me' },
                { op: 'replace', path: '/body/0/mes', value: 'msg-0-doc' },
                { op: 'add', path: '/header/chat_metadata/docPatched', value: true },
            ],
        });
        expect(docPatch).toMatchObject({ applied: 2, total_messages: 2 });

        current = await getChat(owner, target);
        expect(current.body[0].mes).toBe('msg-0-doc');
        expect(current.header.chat_metadata).toMatchObject({ tag: 'keep', docPatched: true });

        // Test failed JSON patch classifies as ChatPatchConflictError (409) and invalid op as ChatPatchValidationError (400).
        const conflictErr = await captureError(() => patchMessages(owner, target, {
            allowMissing: false,
            allowDocumentPointers: true,
            integrity: docPatch.integrity,
            operations: [
                { op: 'test', path: '/0/mes', value: 'wrong-text' },
                { op: 'replace', path: '/0/mes', value: 'never' },
            ],
        }));
        expect(conflictErr).toBeInstanceOf(ChatPatchConflictError);
        expect(conflictErr.status).toBe(409);

        const validationErr = await captureError(() => patchMessages(owner, target, {
            allowMissing: false,
            allowDocumentPointers: true,
            integrity: docPatch.integrity,
            operations: [{ op: 'invalid_op', path: '/0/mes', value: 'x' }],
        }));
        expect(validationErr).toBeInstanceOf(ChatPatchValidationError);
        expect(validationErr.status).toBe(400);
    });

    test('mergeChats and splitChat (solo + group with parentGroupId) update getRecentChats, GroupRepo, and backups', async () => {
        // Warm the recent index first to verify incremental updates land immediately.
        await ensureRecentChatIndex(owner);

        // 1) Solo merge & split
        await saveChat(owner, { charDir: 'Alice', name: 's1' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: { main_chat: 'old' } },
                makeMessage('User', 's1-0'),
                makeMessage('Alice', 's1-1'),
            ],
        });
        await saveChat(owner, { charDir: 'Alice', name: 's2' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('User', 's2-0'),
            ],
        });

        const mergedSolo = await mergeChats(owner, {
            isGroup: false,
            charDir: 'Alice',
            segments: [{ source: 's1', range: [1, 2] }, { source: 's2' }],
            targetName: 'solo-merged',
        });
        expect(mergedSolo).toEqual({ file_name: 'solo-merged' });

        const splitSolo = await splitChat(owner, {
            isGroup: false,
            charDir: 'Alice',
            sourceName: 'solo-merged',
            splitPoints: [1],
            targetNames: ['solo-part-a', 'solo-part-b'],
        });
        expect(splitSolo).toEqual({
            new_chats: [{ file_name: 'solo-part-a' }, { file_name: 'solo-part-b' }],
        });

        // 2) Group merge & split with parentGroupId
        const parentGroupId = 'parent-grp-1';
        await getGroupRepo().save(handle, parentGroupId, {
            id: parentGroupId,
            name: 'Watchers',
            members: ['Alice.png'],
            chats: ['g1', 'g2'],
            chat_id: 'g1',
        });
        await saveChat(owner, { isGroup: true, groupId: 'g1' }, {
            chatData: [
                { user_name: 'User', character_name: '', chat_metadata: {} },
                makeMessage('User', 'g1-0'),
                makeMessage('Alice', 'g1-1'),
            ],
        });
        await saveChat(owner, { isGroup: true, groupId: 'g2' }, {
            chatData: [
                { user_name: 'User', character_name: '', chat_metadata: {} },
                makeMessage('User', 'g2-0'),
            ],
        });

        const mergedGroup = await mergeChats(owner, {
            isGroup: true,
            parentGroupId,
            segments: [{ source: 'g1' }, { source: 'g2' }],
            targetName: 'grp-merged',
        });
        expect(mergedGroup).toEqual({ file_name: 'grp-merged' });

        const splitGroup = await splitChat(owner, {
            isGroup: true,
            parentGroupId,
            sourceName: 'grp-merged',
            splitPoints: [1],
            targetNames: ['grp-part-1', 'grp-part-2'],
        });
        expect(splitGroup).toEqual({
            new_chats: [{ file_name: 'grp-part-1' }, { file_name: 'grp-part-2' }],
        });

        const updatedGroup = await getGroupRepo().get(handle, parentGroupId);
        expect(updatedGroup.chats).toEqual([
            'g1',
            'g2',
            'grp-merged',
            'grp-part-1',
            'grp-part-2',
        ]);

        const recent = await getRecentChats(owner, {});
        const byId = new Map(recent.map(entry => [entry.file_id, entry]));

        expect(byId.get('solo-merged')).toMatchObject({ file_id: 'solo-merged', avatar: 'Alice.png', chat_items: 2 });
        expect(byId.get('solo-part-a')).toMatchObject({ file_id: 'solo-part-a', avatar: 'Alice.png', chat_items: 1 });
        expect(byId.get('solo-part-b')).toMatchObject({ file_id: 'solo-part-b', avatar: 'Alice.png', chat_items: 1 });

        expect(byId.get('grp-merged')).toMatchObject({ file_id: 'grp-merged', group: parentGroupId, chat_items: 3 });
        expect(byId.get('grp-part-1')).toMatchObject({ file_id: 'grp-part-1', group: parentGroupId, chat_items: 1 });
        expect(byId.get('grp-part-2')).toMatchObject({ file_id: 'grp-part-2', group: parentGroupId, chat_items: 2 });

        flushChatBackups(directories.backups);
        const backupFiles = fs.readdirSync(directories.backups);
        expect(backupFiles.some(f => f.startsWith(`chat_${getBackupKey('Alice')}_`))).toBe(true);
        expect(backupFiles.some(f => f.startsWith(`chat_${getBackupKey('grp-merged')}_`))).toBe(true);
        expect(backupFiles.some(f => f.startsWith(`chat_${getBackupKey('grp-part-1')}_`))).toBe(true);
        expect(backupFiles.some(f => f.startsWith(`chat_${getBackupKey('grp-part-2')}_`))).toBe(true);
    });

    test('splitChat attaches partialWrites on partial failure and registers/backs up/indexes written segments', async () => {
        await ensureRecentChatIndex(owner);
        const parentGroupId = 'parent-partial';
        await getGroupRepo().save(handle, parentGroupId, {
            id: parentGroupId,
            name: 'Partial Group',
            members: [],
            chats: ['src-partial'],
            chat_id: 'src-partial',
        });
        await saveChat(owner, { isGroup: true, groupId: 'src-partial' }, {
            chatData: [
                { user_name: 'User', character_name: '', chat_metadata: {} },
                makeMessage('User', 'p0'),
                makeMessage('Bot', 'p1'),
            ],
        });

        // Occupy a slot right at the 238-byte filename budget so segment 1 writes and segment 2 fails with target_name_exhausted.
        const chatRepo = getChatRepo();
        const nearLimitName = 't'.repeat(235);
        await chatRepo.save(handle, '', nearLimitName, { chat_metadata: {} }, [], null, { isGroup: true, groupId: nearLimitName });

        const err = await captureError(() => splitChat(owner, {
            isGroup: true,
            parentGroupId,
            sourceName: 'src-partial',
            splitPoints: [1],
            targetNames: ['written-slice', nearLimitName],
        }));
        expect(err).toBeInstanceOf(ConflictError);
        expect(err.code).toBe('target_name_exhausted');
        expect(err.partialWrites).toEqual(['written-slice']);

        const groupDoc = await getGroupRepo().get(handle, parentGroupId);
        expect(groupDoc.chats).toEqual(['src-partial', 'written-slice']);

        const recent = await getRecentChats(owner, {});
        expect(recent.find(e => e.file_id === 'written-slice')).toMatchObject({
            file_id: 'written-slice',
            group: parentGroupId,
        });

        flushChatBackups(directories.backups);
        const backupFiles = fs.readdirSync(directories.backups);
        expect(backupFiles.some(f => f.startsWith(`chat_${getBackupKey('written-slice')}_`))).toBe(true);
    });

    test('splitChat does not attach empty partialWrites when segment 1 fails before any write', async () => {
        await saveChat(owner, { charDir: 'Alice', name: 'src-seg1-fail' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('User', 'm0'),
                makeMessage('Alice', 'm1'),
            ],
        });

        const invalidNameErr = await captureError(() => splitChat(owner, {
            isGroup: false,
            charDir: 'Alice',
            sourceName: 'src-seg1-fail',
            splitPoints: [1],
            targetNames: ['///', 'valid-part-2'],
        }));
        expect(invalidNameErr).toBeInstanceOf(ChatValidationError);
        expect(invalidNameErr.code).toBe('target_name_invalid');
        expect(invalidNameErr.partialWrites).toBeUndefined();
    });

    test('uppercase .PNG character avatars share charDir with character service and preserve avatar casing in warm recent index', async () => {
        await ensureRecentChatIndex(owner);

        await saveChat(owner, { avatar_url: 'Alice.PNG', file_name: 'upper-a' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('User', 'u0'),
                makeMessage('Alice', 'u1'),
            ],
        });

        const listed = await getChatRepo().listForCharacter(handle, 'Alice', { orderBy: 'name' });
        expect(listed.map(e => e.key.name)).toEqual(['upper-a']);

        let recent = await getRecentChats(owner, {});
        expect(recent.find(e => e.file_id === 'upper-a')).toMatchObject({
            file_id: 'upper-a',
            avatar: 'Alice.PNG',
        });

        const merged = await mergeChats(owner, {
            isGroup: false,
            charDir: 'Alice',
            avatarUrl: 'Alice.PNG',
            segments: [{ source: 'upper-a' }],
            targetName: 'upper-merged',
        });
        expect(merged.file_name).toBe('upper-merged');

        const split = await splitChat(owner, {
            isGroup: false,
            charDir: 'Alice',
            avatarUrl: 'Alice.PNG',
            sourceName: 'upper-a',
            splitPoints: [1],
            targetNames: ['upper-p1', 'upper-p2'],
        });
        expect(split.new_chats.map(c => c.file_name)).toEqual(['upper-p1', 'upper-p2']);

        recent = await getRecentChats(owner, {});
        expect(recent.find(e => e.file_id === 'upper-merged')?.avatar).toBe('Alice.PNG');
        expect(recent.find(e => e.file_id === 'upper-p1')?.avatar).toBe('Alice.PNG');
        expect(recent.find(e => e.file_id === 'upper-p2')?.avatar).toBe('Alice.PNG');
    });

    test('syncGate: true triggers one dirty notification and syncGate: false triggers none', async () => {
        const events = [];
        setDirtyListener((info) => events.push(info));

        const target = { charDir: 'Alice', name: 'gated-chat' };
        await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('User', 'gated write'),
            ],
        });
        expect(events).toEqual([{ handle, userRoot: path.resolve(directories.root) }]);

        await appendMessages(owner, target, {
            messages: [makeMessage('Alice', 'ungated write')],
            syncGate: false,
        });
        expect(events).toHaveLength(1);

        // Failed write must not notify dirty.
        const err = await captureError(() => appendMessages(owner, target, {
            messages: [makeMessage('User', 'fail write')],
            integrity: 'wrong-slug',
            syncGate: true,
        }));
        expect(err).toBeInstanceOf(ChatIntegrityConflictError);
        expect(events).toHaveLength(1);
    });

    test('read, summary, search, export, rename, delete, import, and state operations work end-to-end', async () => {
        const parentGroupId = 'grp-def';
        await getGroupRepo().save(handle, parentGroupId, {
            id: parentGroupId,
            name: 'Group Def',
            members: [],
            chats: ['grp-one'],
            chat_id: 'grp-one',
        });

        await saveChat(owner, { charDir: 'Alice', name: 'c1' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('User', 'findable dragon lore'),
            ],
        });
        await saveChat(owner, { isGroup: true, groupId: 'grp-one' }, {
            chatData: [
                { user_name: 'User', character_name: '', chat_metadata: {} },
                makeMessage('Bot', 'group harbor story'),
            ],
        });

        // Summary & export
        const summary = await getChatSummary(owner, { isGroup: true, groupId: 'grp-one' });
        expect(summary).toMatchObject({
            file_id: 'grp-one',
            file_name: 'grp-one.jsonl',
            chat_items: 1,
            mes: 'group harbor story',
        });
        expect(await getChatSummary(owner, { isGroup: true, groupId: 'missing' })).toBeNull();

        const jsonlExport = await exportChat(owner, { charDir: 'Alice', name: 'c1' }, 'jsonl');
        expect(jsonlExport.contentType).toBe('application/x-ndjson; charset=utf-8');
        expect(jsonlExport.content).toContain('findable dragon lore');
        const txtExport = await exportChat(owner, { charDir: 'Alice', name: 'c1' }, 'txt');
        expect(txtExport).toEqual({
            contentType: 'text/plain; charset=utf-8',
            content: 'User: findable dragon lore\n\n',
        });
        expect(await exportChat(owner, { charDir: 'Alice', name: 'missing' }, 'txt')).toBeNull();

        // Search (solo + group)
        const soloHits = await searchChats(owner, { query: 'dragon', charDir: 'Alice' });
        expect(soloHits.map(r => r.file_name)).toEqual(['c1.jsonl']);
        const groupHits = await searchChats(owner, { query: 'harbor', groupId: parentGroupId });
        expect(groupHits.map(r => r.file_name)).toEqual(['grp-one.jsonl']);

        // Chat state patch / get / get-batch / delete
        const statePatched = await patchChatState(owner, { charDir: 'Alice', name: 'c1' }, {
            namespace: 'Memory_Graph',
            operations: [{ op: 'add', path: '/cursor', value: 7 }],
        });
        expect(statePatched).toEqual({ applied: 1, created: true });
        expect(await getChatState(owner, { charDir: 'Alice', name: 'c1' }, 'memory_graph')).toEqual({ cursor: 7 });
        expect(await getChatStateBatch(owner, { charDir: 'Alice', name: 'c1' }, ['memory_graph', 'absent'])).toEqual({
            memory_graph: { cursor: 7 },
            absent: null,
        });
        expect(await deleteChatState(owner, { charDir: 'Alice', name: 'c1' }, 'memory_graph')).toEqual({ deleted: true });
        expect(await getChatState(owner, { charDir: 'Alice', name: 'c1' }, 'memory_graph')).toBeNull();

        // Warm recent index, then rename group chat preserving parentGroupId tag
        await ensureRecentChatIndex(owner);
        const renamedGroup = await renameChat(owner, {
            isGroup: true,
            originalName: 'grp-one.jsonl',
            renamedName: 'grp-two?safe.jsonl',
        });
        expect(renamedGroup).toEqual({ sanitizedFileName: 'grp-twosafe' });
        const recentAfterRename = await getRecentChats(owner, {});
        expect(recentAfterRename.find(e => e.file_id === 'grp-twosafe')).toMatchObject({
            file_id: 'grp-twosafe',
            group: parentGroupId,
        });

        // Rename solo chat and preflight errors
        const missingRenameErr = await captureError(() => renameChat(owner, {
            isGroup: false,
            charDir: 'Alice',
            originalName: 'does-not-exist',
            renamedName: 'x',
        }));
        expect(missingRenameErr).toBeInstanceOf(ChatValidationError);
        expect(missingRenameErr.code).toBe('chat_not_found');

        await saveChat(owner, { charDir: 'Alice', name: 'occupied' }, {
            chatData: [{ user_name: 'User', character_name: 'Alice', chat_metadata: {} }, makeMessage('User', 'taken')],
        });
        const collisionErr = await captureError(() => renameChat(owner, {
            isGroup: false,
            charDir: 'Alice',
            originalName: 'c1',
            renamedName: 'occupied',
        }));
        expect(collisionErr).toBeInstanceOf(ChatValidationError);
        expect(collisionErr.code).toBe('target_name_exists');

        // Delete solo chat + associated state
        await patchChatState(owner, { charDir: 'Alice', name: 'c1' }, {
            namespace: 'notes',
            operations: [{ op: 'add', path: '/k', value: 'v' }],
        });
        expect(await deleteChat(owner, { charDir: 'Alice', name: 'c1' })).toEqual({ ok: true });
        expect(await getChat(owner, { charDir: 'Alice', name: 'c1' })).toBeNull();
        expect(await getChatState(owner, { charDir: 'Alice', name: 'c1' }, 'notes')).toBeNull();

        // Import character & group chats (including a leading UTF-8 BOM on JSON upload)
        const charImported = await importCharacterChats(owner, {
            charDir: 'Alice',
            characterName: 'Alice',
            userName: 'User',
            format: 'json',
            rawData: `\uFEFF${JSON.stringify({ data_visible: [['imported q', 'imported \uFEFFa']] })}`,
        });
        expect(charImported.fileNames).toHaveLength(1);
        const importedName = path.parse(charImported.fileNames[0]).name;
        const importedDoc = await getChat(owner, { charDir: 'Alice', name: importedName });
        expect(importedDoc.body.map(m => m.mes)).toEqual(['imported q', 'imported \uFEFFa']);

        const groupImported = await importGroupChat(owner, {
            rawData: [
                JSON.stringify({ name: 'User', is_user: true, mes: 'headerless group import' }),
            ].join('\n'),
        });
        expect(typeof groupImported.chatName).toBe('string');
        const importedGroupDoc = await getChat(owner, { isGroup: true, groupId: groupImported.chatName });
        expect(importedGroupDoc.header.chat_metadata.is_group_chat).toBeUndefined();
        expect(importedGroupDoc.body[0].mes).toBe('headerless group import');

        // Pinned elevation and max limit in getRecentChats (without false avatar===undefined cross-group match)
        const pinnedRecent = await getRecentChats(owner, {
            pinned: [{ file_name: 'occupied.jsonl', avatar: 'Alice.png' }],
            max: 1,
        });
        expect(pinnedRecent[0]).toMatchObject({ file_id: 'occupied', avatar: 'Alice.png' });
        expect(pinnedRecent).toHaveLength(2);

        // Idempotent duplicate add in patchMessages
        const beforeDupAdd = await getChat(owner, { charDir: 'Alice', name: 'occupied' });
        const dupAddRes = await patchMessages(owner, { charDir: 'Alice', name: 'occupied' }, {
            integrity: beforeDupAdd.integrity,
            operations: [{ op: 'add', path: '/0', value: { ...beforeDupAdd.body[0] } }],
        });
        expect(dupAddRes.total_messages).toBe(1);
    });

    test('appendMessages and patchMetadata close TOCTOU lost-update window when integrity is omitted', async () => {
        const appendTarget = { charDir: 'Alice', name: 'toctou-append' };
        const initialAppend = await saveChat(owner, appendTarget, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: { step: 0 } },
                makeMessage('User', 'base message'),
            ],
        });

        // 1) Concurrent appendMessages calls with omitted integrity never silently lose updates:
        // serialized engines (sqlite) commit both; lock-free fs rejects the loser with 409 conflict.
        const appendOutcomes = await Promise.allSettled([
            appendMessages(owner, appendTarget, {
                messages: [makeMessage('Alice', 'concurrent first')],
            }),
            appendMessages(owner, appendTarget, {
                messages: [makeMessage('User', 'concurrent second')],
            }),
        ]);
        const fulfilledAppends = appendOutcomes.filter(r => r.status === 'fulfilled');
        const rejectedAppends = appendOutcomes.filter(r => r.status === 'rejected');
        expect(fulfilledAppends.length).toBeGreaterThanOrEqual(mode === 'sqlite' ? 2 : 1);
        for (const r of rejectedAppends) {
            expect(r.reason).toBeInstanceOf(ChatIntegrityConflictError);
            expect(r.reason.status).toBe(409);
        }

        const afterAppendRace = await getChat(owner, appendTarget);
        const expectedMessages = ['base message'];
        if (appendOutcomes[0].status === 'fulfilled') expectedMessages.push('concurrent first');
        if (appendOutcomes[1].status === 'fulfilled') expectedMessages.push('concurrent second');
        expect(afterAppendRace.body.map(m => m.mes).sort()).toEqual(expectedMessages.sort());
        expect(afterAppendRace.integrity).toBe(initialAppend.integrity);

        const staleCountErr = await captureError(() => appendMessages(owner, appendTarget, {
            integrity: initialAppend.integrity,
            expectedMessageCount: 1,
            messages: [makeMessage('User', 'stale loser')],
        }));
        expect(staleCountErr).toBeInstanceOf(ChatPatchConflictError);
        expect(staleCountErr.status).toBe(409);

        const wrongIntegrityAppendErr = await captureError(() => appendMessages(owner, appendTarget, {
            integrity: 'wrong-chat-integrity',
            messages: [makeMessage('User', 'wrong chat loser')],
        }));
        expect(wrongIntegrityAppendErr).toBeInstanceOf(ChatIntegrityConflictError);
        expect(wrongIntegrityAppendErr.status).toBe(409);
        expect(wrongIntegrityAppendErr.expectedIntegrity).toBe('wrong-chat-integrity');
        expect(wrongIntegrityAppendErr.currentIntegrity).toBe(afterAppendRace.integrity);

        // 2) Concurrent patchMetadata calls with omitted integrity never silently lose updates,
        // and RFC 6902 test guards reject stale metadata edits while keeping integrity stable.
        const metaTarget = { charDir: 'Alice', name: 'toctou-meta' };
        const initialMeta = await saveChat(owner, metaTarget, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: { note: 'v0' } },
                makeMessage('User', 'hello'),
            ],
        });

        const metaOutcomes = await Promise.allSettled([
            patchMetadata(owner, metaTarget, {
                operations: [{ op: 'add', path: '/branchA', value: 1 }],
            }),
            patchMetadata(owner, metaTarget, {
                operations: [{ op: 'add', path: '/branchB', value: 2 }],
            }),
        ]);
        const fulfilledMeta = metaOutcomes.filter(r => r.status === 'fulfilled');
        const rejectedMeta = metaOutcomes.filter(r => r.status === 'rejected');
        expect(fulfilledMeta.length).toBeGreaterThanOrEqual(mode === 'sqlite' ? 2 : 1);
        for (const r of rejectedMeta) {
            expect(r.reason).toBeInstanceOf(ChatIntegrityConflictError);
            expect(r.reason.status).toBe(409);
        }

        const afterMetaRace = await getChat(owner, metaTarget);
        const expectedMeta = { note: 'v0' };
        if (metaOutcomes[0].status === 'fulfilled') expectedMeta.branchA = 1;
        if (metaOutcomes[1].status === 'fulfilled') expectedMeta.branchB = 2;
        expect(afterMetaRace.header.chat_metadata).toMatchObject(expectedMeta);
        expect(afterMetaRace.integrity).toBe(initialMeta.integrity);

        const staleTestMetaErr = await captureError(() => patchMetadata(owner, metaTarget, {
            integrity: initialMeta.integrity,
            operations: [
                { op: 'test', path: '/branchA', value: 999 },
                { op: 'add', path: '/staleKey', value: true },
            ],
        }));
        expect(staleTestMetaErr).toBeInstanceOf(ChatPatchConflictError);
        expect(staleTestMetaErr.status).toBe(409);

        const wrongIntegrityMetaErr = await captureError(() => patchMetadata(owner, metaTarget, {
            integrity: 'wrong-meta-integrity',
            operations: [{ op: 'add', path: '/staleKey', value: true }],
        }));
        expect(wrongIntegrityMetaErr).toBeInstanceOf(ChatIntegrityConflictError);
        expect(wrongIntegrityMetaErr.status).toBe(409);
        expect(wrongIntegrityMetaErr.expectedIntegrity).toBe('wrong-meta-integrity');
        expect(wrongIntegrityMetaErr.currentIntegrity).toBe(afterMetaRace.integrity);
        expect((await getChat(owner, metaTarget)).header.chat_metadata.staleKey).toBeUndefined();
    });

    test('scoped search matches group chat filenames as well as bare IDs', async () => {
        await getGroupRepo().save(handle, 'club', { id: 'club', chats: ['story.JSONL', 'story.jsonl'] });
        for (const id of ['story', 'other']) {
            await saveChat(owner, { isGroup: true, groupId: id }, {
                chatData: [{ chat_metadata: {} }, makeMessage('Bot', 'at the harbor')],
            });
        }

        const hits = await searchChats(owner, { groupId: 'club', query: 'harbor' });
        expect(hits.map(hit => hit.file_name)).toEqual(['story.jsonl']);
    });

    test('searchChats rejects traversal and unsafe charDir values without reading outside chats/', async () => {
        await saveChat(owner, { isGroup: true, groupId: 'grp-outside' }, {
            chatData: [
                { user_name: 'User', character_name: '', chat_metadata: {} },
                makeMessage('Bot', 'outside secret phrase'),
            ],
        });
        await saveChat(owner, { charDir: 'Alice', name: 'safe-chat' }, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('Alice', 'inside alice phrase'),
            ],
        });

        const repo = getChatRepo();
        const origListForCharacter = repo.listForCharacter.bind(repo);
        let listCalls = 0;
        repo.listForCharacter = async (...args) => {
            listCalls += 1;
            return origListForCharacter(...args);
        };

        try {
            for (const badCharDir of ['..', '../backups', '../group chats', '.', 'Alice/sub', 'Alice\\sub', 'Alice\0']) {
                const err = await captureError(() => searchChats(owner, { query: '', charDir: badCharDir }));
                expect(err).toBeInstanceOf(ChatValidationError);
                expect(err.status).toBe(400);
                expect(err.code).toBe('invalid_target');
            }
            expect(listCalls).toBe(0);
        } finally {
            repo.listForCharacter = origListForCharacter;
        }
    });

    test('renameChat rejects names that sanitize to empty or unsafe path tokens with ChatValidationError invalid_name', async () => {
        const target = { charDir: 'Alice', name: 'rename-guard-src' };
        await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('Alice', 'keep intact'),
            ],
        });

        for (const badName of ['???', '???.jsonl', '..', '...jsonl', '.', '..jsonl']) {
            const renameToErr = await captureError(() => renameChat(owner, {
                isGroup: false,
                charDir: 'Alice',
                originalName: 'rename-guard-src',
                renamedName: badName,
            }));
            expect(renameToErr).toBeInstanceOf(ChatValidationError);
            expect(renameToErr.status).toBe(400);
            expect(renameToErr.code).toBe('invalid_name');

            const renameFromErr = await captureError(() => renameChat(owner, {
                isGroup: false,
                charDir: 'Alice',
                originalName: badName,
                renamedName: 'rename-guard-dest',
            }));
            expect(renameFromErr).toBeInstanceOf(ChatValidationError);
            expect(renameFromErr.status).toBe(400);
            expect(renameFromErr.code).toBe('invalid_name');
        }

        const stillThere = await getChat(owner, target);
        expect(stillThere).not.toBeNull();
        expect(stillThere.body.map(m => m.mes)).toEqual(['keep intact']);
    });

    test('patchMessages rejects non-object operations with ChatPatchValidationError without mutating or rotating integrity', async () => {
        const target = { charDir: 'Alice', name: 'patch-non-obj' };
        const initial = await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: { tag: 'stable' } },
                makeMessage('Alice', 'original line'),
            ],
        });

        for (const badOps of [
            [null],
            ['bad', { op: 'replace', path: '/0/mes', value: 'x' }],
        ]) {
            const err = await captureError(() => patchMessages(owner, target, {
                integrity: initial.integrity,
                operations: badOps,
            }));
            expect(err).toBeInstanceOf(ChatPatchValidationError);
            expect(err.status).toBe(400);
        }

        const after = await getChat(owner, target);
        expect(after.integrity).toBe(initial.integrity);
        expect(after.body.map(m => m.mes)).toEqual(['original line']);
    });

    test('setChatState writes and overwrites full state, validates inputs, enforces syncGate, and does not rewrite parent chat backups', async () => {
        const target = { charDir: 'Alice', name: 'state-set-chat' };
        await saveChat(owner, target, {
            chatData: [
                { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
                makeMessage('User', 'parent chat'),
            ],
        });

        await flushChatBackups(directories.backups);
        for (const existingBackup of fs.readdirSync(directories.backups)) {
            fs.rmSync(path.join(directories.backups, existingBackup), { force: true });
        }

        const events = [];
        setDirtyListener((info) => events.push(info));

        const firstWrite = await setChatState(owner, target, {
            namespace: 'Memory_Graph',
            data: { cursor: 1, staleKey: 'drop-on-overwrite' },
        });
        expect(firstWrite).toEqual({ ok: true });
        expect(await getChatState(owner, target, 'memory_graph')).toEqual({
            cursor: 1,
            staleKey: 'drop-on-overwrite',
        });
        expect(events).toEqual([{ handle, userRoot: path.resolve(directories.root) }]);

        await flushChatBackups(directories.backups);
        const backupFiles = fs.readdirSync(directories.backups);
        expect(backupFiles.some(f => f.startsWith(`chat_${getBackupKey('Alice')}_`))).toBe(false);

        const secondWrite = await setChatState(owner, target, {
            namespace: 'memory_graph',
            data: { cursor: 2 },
            syncGate: false,
        });
        expect(secondWrite).toEqual({ ok: true });
        expect(await getChatState(owner, target, 'memory_graph')).toEqual({ cursor: 2 });
        expect(events).toHaveLength(1);

        for (const badNamespace of ['', '   ', null, undefined]) {
            const err = await captureError(() => setChatState(owner, target, {
                namespace: badNamespace,
                data: { ok: true },
            }));
            expect(err).toBeInstanceOf(ChatValidationError);
            expect(err.status).toBe(400);
            expect(err.code).toBe('invalid_namespace');
        }

        for (const badData of [null, undefined, 'string', 42, true, ['a', 'b']]) {
            const err = await captureError(() => setChatState(owner, target, {
                namespace: 'memory_graph',
                data: badData,
            }));
            expect(err).toBeInstanceOf(ChatValidationError);
            expect(err.status).toBe(400);
            expect(err.code).toBe('invalid_state');
        }

        const missingChatErr = await captureError(() => setChatState(owner, { charDir: 'Alice', name: 'missing-parent' }, {
            namespace: 'memory_graph',
            data: { cursor: 9 },
        }));
        expect(missingChatErr).toBeInstanceOf(NotFoundError);
        expect(events).toHaveLength(1);
    });

    test('legacy deleteChat and renameChat for group chats atomically cascade GroupRepo chats and chat_id with rollback on failure', async () => {
        const groupRepo = getGroupRepo();

        await saveChat(owner, { isGroup: true, id: 'gchat-alpha' }, {
            chatData: [{ chat_metadata: {} }, makeMessage('User', 'alpha')],
        });
        await saveChat(owner, { isGroup: true, id: 'gchat-beta' }, {
            chatData: [{ chat_metadata: {} }, makeMessage('User', 'beta')],
        });

        await groupRepo.save(handle, 'grp-cascade-1', {
            id: 'grp-cascade-1',
            name: 'Cascade Group',
            members: [],
            chats: ['gchat-alpha', 'gchat-beta'],
            chat_id: 'gchat-alpha',
        });

        // 1. Legacy renameChat updates group.chats and active group.chat_id, rolling back on GroupRepo.save fault.
        const failRenameGroupSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('rename_group_save_boom'));
        await expect(renameChat(owner, {
            isGroup: true,
            originalName: 'gchat-alpha',
            renamedName: 'gchat-alpha-v2',
        })).rejects.toThrow('rename_group_save_boom');
        failRenameGroupSpy.mockRestore();
        expect(await getChat(owner, { isGroup: true, id: 'gchat-alpha' })).not.toBeNull();
        expect(await getChat(owner, { isGroup: true, id: 'gchat-alpha-v2' })).toBeNull();

        const renamed = await renameChat(owner, {
            isGroup: true,
            originalName: 'gchat-alpha',
            renamedName: 'gchat-alpha-v2',
        });
        expect(renamed).toEqual({ sanitizedFileName: 'gchat-alpha-v2' });

        let liveGroup = await groupRepo.get(handle, 'grp-cascade-1');
        expect(liveGroup.chats).toEqual(['gchat-alpha-v2', 'gchat-beta']);
        expect(liveGroup.chat_id).toBe('gchat-alpha-v2');

        // 2. Legacy deleteChat removes chat from group.chats and falls back group.chat_id, rolling back on GroupRepo.save fault.
        const failDeleteGroupSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('delete_group_save_boom'));
        await expect(deleteChat(owner, { isGroup: true, id: 'gchat-alpha-v2' })).rejects.toThrow('delete_group_save_boom');
        failDeleteGroupSpy.mockRestore();
        expect(await getChat(owner, { isGroup: true, id: 'gchat-alpha-v2' })).not.toBeNull();

        const deleted = await deleteChat(owner, { isGroup: true, id: 'gchat-alpha-v2' });
        expect(deleted).toEqual({ ok: true });
        expect(await getChat(owner, { isGroup: true, id: 'gchat-alpha-v2' })).toBeNull();

        liveGroup = await groupRepo.get(handle, 'grp-cascade-1');
        expect(liveGroup.chats).toEqual(['gchat-beta']);
        expect(liveGroup.chat_id).toBe('gchat-beta');

        // Deleting the last group chat clears group.chat_id to ''.
        await deleteChat(owner, { isGroup: true, id: 'gchat-beta' });
        liveGroup = await groupRepo.get(handle, 'grp-cascade-1');
        expect(liveGroup.chats).toEqual([]);
        expect(liveGroup.chat_id).toBe('');
    });
});

describe('src/chats/service.js fs-specific unreadable propagation', () => {
    const handle = 'default-user';
    let savedEnv;
    let tmpRoot;
    let directories;
    let owner;

    beforeEach(async () => {
        savedEnv = saveAndConfigureBackupEnv();
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-chat-service-fs-unreadable-'));
        const userRoot = path.join(tmpRoot, handle);
        directories = {
            root: userRoot,
            chats: path.join(userRoot, 'chats'),
            groupChats: path.join(userRoot, 'group chats'),
            groups: path.join(userRoot, 'groups'),
            backups: path.join(userRoot, 'backups'),
        };
        for (const dir of Object.values(directories)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => directories,
        });
        owner = { handle, directories };
    });

    afterEach(async () => {
        flushChatBackups(directories.backups);
        await invalidateRecentChatIndex(owner);
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        restoreEnv(savedEnv);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('getChat propagates UnreadableResourceError on corrupted files', async () => {
        const corruptPath = path.join(directories.chats, 'Alice', 'corrupt.jsonl');
        fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
        fs.writeFileSync(corruptPath, '{corrupted', 'utf8');

        const err = await captureError(() => getChat(owner, { charDir: 'Alice', name: 'corrupt' }));
        expect(err).toBeInstanceOf(UnreadableResourceError);
    });
});
