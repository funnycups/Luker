import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { makeEndpointHarness } from '../harness/endpoint-harness.js';
import { DataMaidService, router as dataMaidRouter } from '../../../src/endpoints/data-maid.js';
import {
    getChatRepo,
    getGroupRepo,
    getNamedDocRepo,
    getPresetRepo,
    getSettingsRepo,
    isStorageInitialized,
    setReadOnly,
} from '../../../src/storage/index.js';
import {
    ensureRecentChatIndex,
    getReadyRecentChatIndexEntry,
} from '../../../src/chats/recent-index.js';
import { buildSidecarFilename } from '../../../src/storage/engines/sidecar-naming.js';
import { TRANSIENT_MEDIA_DIRECTORY } from '../../../src/transient-sessions.js';
import { currentScopeForResources } from '../../harness/storage-scope.js';

function ensureFile(filePath, content = 'stub') {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return filePath;
}

function parseJsonlLines(text) {
    return text
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => JSON.parse(line));
}

function byName(records) {
    return Object.fromEntries(records.map(record => [record.name, record]));
}

describe('Data Maid uninitialized FS mode', () => {
    test('protects images referenced in .luker-state.ns.json preset sidecar', async () => {
        expect(isStorageInitialized()).toBe(false);

        const root = (await currentScopeForResources().directory('data-maid-uninit')).path;
        const dirs = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            characters: path.join(root, 'characters'),
            openAI_Settings: path.join(root, 'OpenAI Settings'),
            userImages: path.join(root, 'user', 'images'),
            files: path.join(root, 'user', 'files'),
            avatars: path.join(root, 'User Avatars'),
            backgrounds: path.join(root, 'backgrounds'),
            thumbnailsAvatar: path.join(root, 'thumbnails', 'avatar'),
            thumbnailsBg: path.join(root, 'thumbnails', 'bg'),
            thumbnailsPersona: path.join(root, 'thumbnails', 'persona'),
            backups: path.join(root, 'backups'),
        };
        for (const dir of Object.values(dirs)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        const protectedImg = ensureFile(path.join(dirs.userImages, '_ai_attachments', 'preset-luker-state.png'), 'img');
        const orphanImg = ensureFile(path.join(dirs.userImages, '_ai_attachments', 'unreferenced.png'), 'img');
        ensureFile(
            path.join(dirs.openAI_Settings, 'Default.luker-state.ns.json'),
            JSON.stringify({ attachments: [{ path: '/user/images/_ai_attachments/preset-luker-state.png' }] }),
        );

        const report = await new DataMaidService('default-user', dirs).generateReport();
        expect(report.images).not.toContain(protectedImg);
        expect(report.images).toContain(orphanImg);
    });
});

describe.each(['fs', 'sqlite'])('Data Maid parity on %s', (mode) => {
    let harness;
    let handle;

    beforeEach(async () => {
        const suffix = randomBytes(6).toString('hex');
        handle = `maid-${mode}-${suffix}`;
        harness = await makeEndpointHarness({
            mode,
            handle,
            mount: (app) => {
                app.use('/api/data-maid', dataMaidRouter);
            },
        });
        // Ensure commonly scanned FS directories exist.
        for (const key of [
            'userImages',
            'files',
            'backgrounds',
            'avatars',
            'thumbnailsAvatar',
            'thumbnailsBg',
            'thumbnailsPersona',
            'states',
        ]) {
            fs.mkdirSync(harness.dirs[key], { recursive: true });
        }
    });

    afterEach(() => {
        setReadOnly(false);
        jest.restoreAllMocks();
        DataMaidService.TOKENS.clear();
    });

    test('protects all repo-referenced images and attachments and flags only true orphans', async () => {
        const { dirs } = harness;

        // Owner records so chats are active (non-orphan).
        ensureFile(path.join(dirs.characters, 'Alice.png'), 'png');
        await getGroupRepo().save(handle, 'grp-1', { id: 'grp-1', name: 'Group One', chats: ['group-active'] });

        // Active referenced images on disk.
        const extraImg = ensureFile(path.join(dirs.userImages, 'Alice', 'extra-img.png'));
        const mediaImg = ensureFile(path.join(dirs.userImages, 'Alice', 'media-img.png'));
        const bgImg = ensureFile(path.join(dirs.userImages, 'bg-img.png'));
        const inlineImg = ensureFile(path.join(dirs.userImages, 'Alice', 'inline-img.png'));
        const groupImg = ensureFile(path.join(dirs.userImages, 'group-img.png'));
        const groupInlineImg = ensureFile(path.join(dirs.userImages, 'group-inline.png'));
        const globalRefImg = ensureFile(path.join(dirs.userImages, '_references', 'global-ref.png'));
        const chatStateRefImg = ensureFile(path.join(dirs.userImages, '_ai_attachments', 'chat-state-ref.png'));
        const presetStateRefImg = ensureFile(path.join(dirs.userImages, '_ai_attachments', 'preset-state-ref.png'));
        const charSidecarRefImg = ensureFile(path.join(dirs.userImages, '_ai_attachments', 'char-sidecar-ref.png'));
        const styleRefImg = ensureFile(path.join(dirs.userImages, '_style_references', 'style-ref.png'));
        const orphanImg = ensureFile(path.join(dirs.userImages, 'Alice', 'orphan.png'));

        // Active referenced files/attachments on disk.
        const msgFile = ensureFile(path.join(dirs.files, 'msg-file.txt'), 'msg');
        const headerAtt = ensureFile(path.join(dirs.files, 'header-att.txt'), 'hdr');
        const groupFile = ensureFile(path.join(dirs.files, 'group-file.txt'), 'grp');
        const settingsAtt = ensureFile(path.join(dirs.files, 'settings-att.txt'), 'set');
        const charAtt = ensureFile(path.join(dirs.files, 'char-att.txt'), 'chr');
        const orphanFile = ensureFile(path.join(dirs.files, 'orphan.txt'), 'orphan');

        // Seed solo chat with structured + inline references.
        await getChatRepo().save(
            handle,
            'Alice',
            'solo-active',
            {
                user_name: 'Tester',
                character_name: 'Alice',
                chat_metadata: {
                    chat_backgrounds: ['/user/images/bg-img.png'],
                    attachments: [{ url: '/user/files/header-att.txt' }],
                },
            },
            [
                {
                    name: 'Alice',
                    is_user: false,
                    mes: 'Look <img src="/user/images/Alice/inline-img.png" alt="inline">',
                    extra: {
                        image: '/user/images/Alice/extra-img.png',
                        media: [{ url: '/user/images/Alice/media-img.png' }],
                        file: { url: '/user/files/msg-file.txt' },
                    },
                },
            ],
            null,
        );
        await getChatRepo().setState(handle, 'Alice', 'solo-active', 'workbench', {
            attachments: [{ path: '/user/images/_ai_attachments/chat-state-ref.png' }],
        });

        // Seed group chat with structured + inline references.
        await getChatRepo().save(
            handle,
            '',
            'group-active',
            {
                user_name: 'Tester',
                character_name: 'Group',
                chat_metadata: {},
            },
            [
                {
                    name: 'Alice',
                    is_user: false,
                    mes: 'Group <img src="/user/images/group-inline.png">',
                    extra: {
                        image: '/user/images/group-img.png',
                        file: { url: '/user/files/group-file.txt' },
                    },
                },
            ],
            null,
            { isGroup: true, groupId: 'group-active' },
        );

        // Seed settings, globalStates, preset state, and FS character sidecar.
        await getSettingsRepo().save(handle, {
            extension_settings: {
                attachments: [{ url: '/user/files/settings-att.txt' }],
                character_attachments: {
                    'Alice.png': [{ url: '/user/files/char-att.txt' }],
                },
                sd: {
                    style_references: [{ imagePath: '/user/images/_style_references/style-ref.png' }],
                },
            },
        });
        await getNamedDocRepo().save(handle, 'globalStates', 'sd_character_profiles', {
            profiles: {
                c1: { referenceImages: [{ path: '/user/images/_references/global-ref.png' }] },
            },
        });
        await getPresetRepo().save(handle, 'openai', 'Default', { temperature: 0.7 });
        await getPresetRepo().setState(handle, 'openai', 'Default', 'workbench', {
            attachments: [{ path: '/user/images/_ai_attachments/preset-state-ref.png' }],
        });
        ensureFile(
            path.join(dirs.characters, 'Alice.state.workbench.json'),
            JSON.stringify({ attachments: [{ path: '/user/images/_ai_attachments/char-sidecar-ref.png' }] }),
        );

        // Confirm DB mode genuinely has no raw JSONL/settings files on disk.
        if (mode === 'sqlite') {
            expect(fs.existsSync(path.join(dirs.chats, 'Alice', 'solo-active.jsonl'))).toBe(false);
            expect(fs.existsSync(path.join(dirs.groupChats, 'group-active.jsonl'))).toBe(false);
            expect(fs.existsSync(path.join(dirs.root, 'settings.json'))).toBe(false);
        }

        const res = await request(harness.server)
            .post('/api/data-maid/report')
            .send({})
            .expect(200);

        const { report } = res.body;
        const reportedImages = report.images.map(r => r.name);
        const reportedFiles = report.files.map(r => r.name);

        expect(reportedImages).toEqual([path.basename(orphanImg)]);
        for (const protectedImg of [
            extraImg,
            mediaImg,
            bgImg,
            inlineImg,
            groupImg,
            groupInlineImg,
            globalRefImg,
            chatStateRefImg,
            presetStateRefImg,
            charSidecarRefImg,
            styleRefImg,
        ]) {
            expect(reportedImages).not.toContain(path.basename(protectedImg));
        }

        expect(reportedFiles).toEqual([path.basename(orphanFile)]);
        for (const protectedFile of [msgFile, headerAtt, groupFile, settingsAtt, charAtt]) {
            expect(reportedFiles).not.toContain(path.basename(protectedFile));
        }

        expect(report.chats).toEqual([]);
        expect(report.groupChats).toEqual([]);
    });

    test('protects images referenced in standalone character-bound preset states and excludes transient media directory', async () => {
        const { dirs } = harness;

        const charBoundPresetImg = ensureFile(
            path.join(dirs.userImages, '_ai_attachments', 'char-bound-preset-ref.png'),
            'bound-img',
        );
        const transientRootFile = ensureFile(
            path.join(dirs.userImages, TRANSIENT_MEDIA_DIRECTORY, 'staged-direct.png'),
            'transient-direct',
        );
        const transientSessionFile = ensureFile(
            path.join(dirs.userImages, TRANSIENT_MEDIA_DIRECTORY, '11111111-2222-4333-8444-555555555555', 'candidate.png'),
            'transient-nested',
        );
        const trueOrphanImg = ensureFile(
            path.join(dirs.userImages, '_ai_attachments', 'true-orphan.png'),
            'orphan-img',
        );

        // Save preset state under a synthetic character-bound key with NO parent preset row.
        await getPresetRepo().setState(handle, 'openai', '__char_bound__Alice.png', 'cpa_iter', {
            turns: [{ attachments: [{ path: '/user/images/_ai_attachments/char-bound-preset-ref.png' }] }],
        });
        expect(await getPresetRepo().get(handle, 'openai', '__char_bound__Alice.png')).toBeNull();

        const res = await request(harness.server)
            .post('/api/data-maid/report')
            .send({})
            .expect(200);

        const reportedImages = res.body.report.images.map(r => r.name);
        expect(reportedImages).not.toContain(path.basename(charBoundPresetImg));
        expect(reportedImages).not.toContain(path.basename(transientRootFile));
        expect(reportedImages).not.toContain(path.basename(transientSessionFile));
        expect(reportedImages).toEqual([path.basename(trueOrphanImg)]);
    });

    test('detects, views, and deletes orphan solo and group chats with sidecar cascade and recentChatIndex invalidation', async () => {
        const owner = { handle, directories: harness.dirs };
        const soloHeader = { user_name: 'Tester', character_name: 'MissingChar', chat_metadata: { note: 'solo' } };
        const soloBody = [{ name: 'MissingChar', is_user: false, mes: 'orphan solo message' }];
        const groupHeader = { user_name: 'Tester', character_name: 'OrphanGroup', chat_metadata: { note: 'group' } };
        const groupBody = [{ name: 'Bot', is_user: false, mes: 'orphan group message' }];

        await getChatRepo().save(handle, 'MissingChar', 'orphan-solo', soloHeader, soloBody, null);
        await getChatRepo().setState(handle, 'MissingChar', 'orphan-solo', 'mg', { floor: 1 });

        await getChatRepo().save(handle, '', 'orphan-group', groupHeader, groupBody, null, { isGroup: true, groupId: 'orphan-group' });
        await getChatRepo().setState(handle, '', 'orphan-group', 'mg', { floor: 2 }, { isGroup: true, groupId: 'orphan-group' });

        await ensureRecentChatIndex(owner);
        const soloDiskPath = path.join(harness.dirs.chats, 'MissingChar', 'orphan-solo.jsonl');
        const groupDiskPath = path.join(harness.dirs.groupChats, 'orphan-group.jsonl');
        expect(await getReadyRecentChatIndexEntry(owner, soloDiskPath)).not.toBeNull();
        expect(await getReadyRecentChatIndexEntry(owner, groupDiskPath)).not.toBeNull();

        const reportRes = await request(harness.server)
            .post('/api/data-maid/report')
            .send({})
            .expect(200);
        const { report, token } = reportRes.body;

        expect(report.chats).toHaveLength(1);
        expect(report.groupChats).toHaveLength(1);

        const soloEntry = byName(report.chats)['orphan-solo.jsonl'];
        const groupEntry = byName(report.groupChats)['orphan-group.jsonl'];

        expect(soloEntry).toBeDefined();
        expect(soloEntry.name).toBe('orphan-solo.jsonl');
        expect(soloEntry.parent).toBe('MissingChar');
        expect(Number.isFinite(soloEntry.size) && soloEntry.size > 0).toBe(true);
        expect(Number.isFinite(soloEntry.mtime)).toBe(true);

        expect(groupEntry).toBeDefined();
        expect(groupEntry.name).toBe('orphan-group.jsonl');
        expect(groupEntry.parent).toBeUndefined();
        expect(Number.isFinite(groupEntry.size) && groupEntry.size > 0).toBe(true);
        expect(Number.isFinite(groupEntry.mtime)).toBe(true);

        // Preview both via GET /api/data-maid/view
        const soloView = await request(harness.server)
            .get('/api/data-maid/view')
            .query({ token, hash: soloEntry.hash })
            .expect(200);
        expect(soloView.headers['content-type']).toMatch(/text\/plain/i);
        const soloLines = parseJsonlLines(soloView.text);
        expect(soloLines[0].chat_metadata.note).toBe('solo');
        expect(soloLines[1].mes).toBe('orphan solo message');

        const groupView = await request(harness.server)
            .get('/api/data-maid/view')
            .query({ token, hash: groupEntry.hash })
            .expect(200);
        expect(groupView.headers['content-type']).toMatch(/text\/plain/i);
        const groupLines = parseJsonlLines(groupView.text);
        expect(groupLines[0].chat_metadata.note).toBe('group');
        expect(groupLines[1].mes).toBe('orphan group message');

        // Delete both via POST /api/data-maid/delete
        await request(harness.server)
            .post('/api/data-maid/delete')
            .send({ token, hashes: [soloEntry.hash, groupEntry.hash] })
            .expect(204);

        expect(await getChatRepo().get(handle, 'MissingChar', 'orphan-solo')).toBeNull();
        expect(await getChatRepo().get(handle, '', 'orphan-group', { isGroup: true, groupId: 'orphan-group' })).toBeNull();
        expect(await getChatRepo().getState(handle, 'MissingChar', 'orphan-solo', 'mg')).toBeNull();
        expect(await getChatRepo().getState(handle, '', 'orphan-group', 'mg', { isGroup: true, groupId: 'orphan-group' })).toBeNull();

        if (mode === 'fs') {
            expect(fs.existsSync(path.join(harness.dirs.chats, 'MissingChar', buildSidecarFilename('orphan-solo', 'mg')))).toBe(false);
            expect(fs.existsSync(path.join(harness.dirs.groupChats, buildSidecarFilename('orphan-group', 'mg')))).toBe(false);
        }

        // recentChatIndex must be invalidated.
        expect(await getReadyRecentChatIndexEntry(owner, soloDiskPath)).toBeNull();
        expect(await getReadyRecentChatIndexEntry(owner, groupDiskPath)).toBeNull();

        // Subsequent /view must return 404.
        await request(harness.server)
            .get('/api/data-maid/view')
            .query({ token, hash: soloEntry.hash })
            .expect(404);
        await request(harness.server)
            .get('/api/data-maid/view')
            .query({ token, hash: groupEntry.hash })
            .expect(404);
    });

    test('POST /api/data-maid/delete returns 503 when storage is read-only', async () => {
        const orphanImg = ensureFile(path.join(harness.dirs.userImages, 'orphan-ro.png'), 'keep-me');
        const reportRes = await request(harness.server)
            .post('/api/data-maid/report')
            .send({})
            .expect(200);
        const { report, token } = reportRes.body;
        const entry = byName(report.images)['orphan-ro.png'];
        expect(entry).toBeDefined();

        setReadOnly(true);
        try {
            const delRes = await request(harness.server)
                .post('/api/data-maid/delete')
                .send({ token, hashes: [entry.hash] })
                .expect(503);
            expect(delRes.body?.error).toBe('storage_read_only');
        } finally {
            setReadOnly(false);
        }

        expect(fs.existsSync(orphanImg)).toBe(true);
    });

    test('reads each chat at most once during generateReport (single-pass scan)', async () => {
        ensureFile(path.join(harness.dirs.characters, 'Alice.png'), 'png');
        await getGroupRepo().save(handle, 'grp-1', { id: 'grp-1', name: 'Group One', chats: ['group-1'] });
        await getChatRepo().save(
            handle,
            'Alice',
            'solo-1',
            { user_name: 'Tester', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'hello' }],
            null,
        );
        await getChatRepo().save(
            handle,
            '',
            'group-1',
            { user_name: 'Tester', character_name: 'Group', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'hi group' }],
            null,
            { isGroup: true, groupId: 'group-1' },
        );

        const service = new DataMaidService(handle, harness.dirs);

        if (mode === 'fs') {
            const soloPath = path.join(harness.dirs.chats, 'Alice', 'solo-1.jsonl');
            const groupPath = path.join(harness.dirs.groupChats, 'group-1.jsonl');
            const readSpy = jest.spyOn(fsPromises, 'readFile');
            await service.generateReport();
            const soloReads = readSpy.mock.calls.filter(([filePath]) => path.normalize(String(filePath)) === path.normalize(soloPath)).length;
            const groupReads = readSpy.mock.calls.filter(([filePath]) => path.normalize(String(filePath)) === path.normalize(groupPath)).length;
            expect(soloReads).toBe(1);
            expect(groupReads).toBe(1);
        } else {
            const getSpy = jest.spyOn(getChatRepo(), 'get');
            await service.generateReport();
            const soloGets = getSpy.mock.calls.filter(([, charDir, name, opts]) => !opts?.isGroup && charDir === 'Alice' && name === 'solo-1').length;
            const groupGets = getSpy.mock.calls.filter(([, , name, opts]) => opts?.isGroup && name === 'group-1').length;
            expect(soloGets).toBe(1);
            expect(groupGets).toBe(1);
        }
    });
});

describe('Data Maid SQLite orphan group chat hash parity', () => {
    let harness;
    let handle;

    beforeEach(async () => {
        const suffix = randomBytes(6).toString('hex');
        handle = `maid-grp-hash-${suffix}`;
        harness = await makeEndpointHarness({
            mode: 'sqlite',
            handle,
            mount: (app) => {
                app.use('/api/data-maid', dataMaidRouter);
            },
        });
        for (const key of [
            'userImages',
            'files',
            'backgrounds',
            'avatars',
            'thumbnailsAvatar',
            'thumbnailsBg',
            'thumbnailsPersona',
            'states',
        ]) {
            fs.mkdirSync(harness.dirs[key], { recursive: true });
        }
    });

    afterEach(() => {
        setReadOnly(false);
        jest.restoreAllMocks();
        DataMaidService.TOKENS.clear();
    });

    test('assigns distinct hashes, previews, and selective deletion to orphan DB group chats sharing a groupId', async () => {
        const sharedGroupId = 'shared-orphan-group';
        await getChatRepo().save(
            handle,
            '',
            'orphan-chat-a',
            { user_name: 'Tester', character_name: 'GroupA', chat_metadata: { note: 'chat-a' } },
            [{ name: 'Bot', is_user: false, mes: 'message from chat A' }],
            null,
            { isGroup: true, groupId: sharedGroupId },
        );
        await getChatRepo().save(
            handle,
            '',
            'orphan-chat-b',
            { user_name: 'Tester', character_name: 'GroupB', chat_metadata: { note: 'chat-b' } },
            [{ name: 'Bot', is_user: false, mes: 'message from chat B' }],
            null,
            { isGroup: true, groupId: sharedGroupId },
        );

        const reportRes = await request(harness.server)
            .post('/api/data-maid/report')
            .send({})
            .expect(200);
        const { report, token } = reportRes.body;

        expect(report.groupChats).toHaveLength(2);
        const byChatName = byName(report.groupChats);
        const entryA = byChatName['orphan-chat-a.jsonl'];
        const entryB = byChatName['orphan-chat-b.jsonl'];
        expect(entryA).toBeDefined();
        expect(entryB).toBeDefined();
        expect(entryA.hash).not.toBe(entryB.hash);

        const viewA = await request(harness.server)
            .get('/api/data-maid/view')
            .query({ token, hash: entryA.hash })
            .expect(200);
        const viewB = await request(harness.server)
            .get('/api/data-maid/view')
            .query({ token, hash: entryB.hash })
            .expect(200);

        expect(parseJsonlLines(viewA.text)[0].chat_metadata.note).toBe('chat-a');
        expect(parseJsonlLines(viewA.text)[1].mes).toBe('message from chat A');
        expect(parseJsonlLines(viewB.text)[0].chat_metadata.note).toBe('chat-b');
        expect(parseJsonlLines(viewB.text)[1].mes).toBe('message from chat B');

        await request(harness.server)
            .post('/api/data-maid/delete')
            .send({ token, hashes: [entryA.hash] })
            .expect(204);

        expect(await getChatRepo().get(handle, '', 'orphan-chat-a', { isGroup: true, groupId: sharedGroupId })).toBeNull();
        const remaining = await getChatRepo().get(handle, '', 'orphan-chat-b', { isGroup: true, groupId: sharedGroupId });
        expect(remaining).not.toBeNull();
        expect(remaining.body[0].mes).toBe('message from chat B');
    });

    test('skips genuinely corrupt preset state and chat records during generateReport while still protecting valid references', async () => {
        const protectedImg = ensureFile(path.join(harness.dirs.userImages, 'Alice', 'good-ref.png'), 'img');
        const orphanImg = ensureFile(path.join(harness.dirs.userImages, 'Alice', 'true-orphan.png'), 'img');
        ensureFile(path.join(harness.dirs.characters, 'Alice.png'), 'png-stub');

        await getChatRepo().save(
            handle,
            'Alice',
            'valid-chat',
            { user_name: 'Tester', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: '<img src="/user/images/Alice/good-ref.png">' }],
            null,
        );
        await getChatRepo().save(
            handle,
            'Alice',
            'corrupt-chat',
            { user_name: 'Tester', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'will be corrupted' }],
            null,
        );
        await getChatRepo().setState(handle, 'Alice', 'valid-chat', 'corrupt-chat-ns', { ok: true });
        await getPresetRepo().save(handle, 'openai', 'Default', { temperature: 0.7 });
        await getPresetRepo().setState(handle, 'openai', 'Default', 'corrupt-preset-ns', { ok: true });

        const db = harness.engine._dbFor(handle);
        db.prepare('UPDATE preset_states SET doc = ? WHERE handle = ? AND name = ? AND namespace = ?')
            .run('{corrupt-preset-state', handle, 'Default', 'corrupt-preset-ns');
        db.prepare('UPDATE chats SET doc = ? WHERE handle = ? AND char_dir = ? AND name = ?')
            .run(JSON.stringify({ header: 'not-an-object', body: 'not-an-array' }), handle, 'Alice', 'corrupt-chat');
        db.prepare('UPDATE chat_states SET doc = ? WHERE handle = ? AND char_dir = ? AND name = ? AND namespace = ?')
            .run('{corrupt-chat-state', handle, 'Alice', 'valid-chat', 'corrupt-chat-ns');

        const report = await new DataMaidService(handle, harness.dirs).generateReport();
        expect(report.images).not.toContain(protectedImg);
        expect(report.images).toContain(orphanImg);
    });
});
