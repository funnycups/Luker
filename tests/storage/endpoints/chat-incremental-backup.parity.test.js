// Incremental chat mutations create real backup files in the owner's directory.
// Closing the endpoint fixture drains pending backups before releasing its data.

import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as chatsRouter } from '../../../src/endpoints/chats.js';
import { getChatRepo } from '../../../src/storage/index.js';
import { currentScopeForResources } from '../../harness/storage-scope.js';

const HEADER = { user_name: 'tester', character_name: 'Alice', chat_metadata: {} };
const MESSAGES = [
    { name: 'User', is_user: true, mes: 'hi' },
    { name: 'Alice', is_user: false, mes: 'hello' },
];

function listBackupFiles(harness, prefix) {
    const dir = harness.dirs.backups;
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(n => n.startsWith(`chat_${prefix.toLowerCase()}_`) && n.endsWith('.jsonl'));
}

describe.each(ENDPOINT_HARNESSES)('chat incremental backup on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => { app.use('/api/chats', chatsRouter); },
        });
        fs.mkdirSync(harness.dirs.backups, { recursive: true });
    });

    test('fixture cleanup writes the latest pending backup before releasing its data root', async () => {
        await getChatRepo().save(harness.handle, 'Alice', 'c1', HEADER, MESSAGES, null);
        const directory = await currentScopeForResources().directory('retained chat backup observation');
        harness.dirs.backups = directory.path;
        for (const message of ['leading lifecycle reply', 'pending lifecycle reply']) {
            const current = await getChatRepo().get(harness.handle, 'Alice', 'c1');
            await request(harness.server).post('/api/chats/append').send({
                avatar_url: 'Alice.png', file_name: 'c1', integrity: current.integrity,
                messages: [{ name: 'Alice', mes: message }],
            }).expect(200);
        }
        const backupBytes = () => listBackupFiles(harness, 'alice').map(name => fs.readFileSync(path.join(directory.path, name), 'utf8')).join('\n');
        expect(backupBytes()).toContain('leading lifecycle reply');
        expect(backupBytes()).not.toContain('pending lifecycle reply');
        await harness.cleanup();
        expect(backupBytes()).toContain('pending lifecycle reply');
        expect(fs.existsSync(harness.dataRoot)).toBe(false);
    });

    test('REGRESSION: solo /append, /patch, and /meta/patch trigger chat backup; /state/patch does not rewrite full chat backup', async () => {
        for (const charName of ['SoloAppend', 'SoloPatch', 'SoloMeta', 'SoloState']) {
            await getChatRepo().save(harness.handle, charName, 'c1', { ...HEADER, character_name: charName }, MESSAGES, null);
        }

        const cAppend = await getChatRepo().get(harness.handle, 'SoloAppend', 'c1');
        await request(harness.server)
            .post('/api/chats/append')
            .send({ avatar_url: 'SoloAppend.png', file_name: 'c1', integrity: cAppend.integrity, messages: [{ name: 'Alice', mes: 'a fresh reply' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'soloappend').length).toBeGreaterThan(0);

        const cPatch = await getChatRepo().get(harness.handle, 'SoloPatch', 'c1');
        await request(harness.server)
            .post('/api/chats/patch')
            .send({ avatar_url: 'SoloPatch.png', file_name: 'c1', integrity: cPatch.integrity, operations: [{ op: 'replace', path: '/0/mes', value: 'edited via patch' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'solopatch').length).toBeGreaterThan(0);

        const cMeta = await getChatRepo().get(harness.handle, 'SoloMeta', 'c1');
        await request(harness.server)
            .post('/api/chats/meta/patch')
            .send({ avatar_url: 'SoloMeta.png', file_name: 'c1', integrity: cMeta.integrity, operations: [{ op: 'add', path: '/theme', value: 'noir' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'solometa').length).toBeGreaterThan(0);

        await request(harness.server)
            .post('/api/chats/state/patch')
            .send({ avatar_url: 'SoloState.png', file_name: 'c1', namespace: 'demo', operations: [{ op: 'add', path: '/k', value: 'v' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'solostate').length).toBe(0);
    });

    test('REGRESSION: group /save, /append, /patch, and /meta/patch trigger chat backup; /state/patch does not rewrite full chat backup', async () => {
        await request(harness.server)
            .post('/api/chats/group/save')
            .send({ id: 'gsave', chat: [HEADER, ...MESSAGES] })
            .expect(200);
        expect(listBackupFiles(harness, 'gsave').length).toBeGreaterThan(0);

        for (const gid of ['gappend', 'gpatch', 'gmeta', 'gstate']) {
            await getChatRepo().save(harness.handle, '', gid, HEADER, MESSAGES, null, { isGroup: true, groupId: gid });
        }

        await request(harness.server)
            .post('/api/chats/group/append')
            .send({ id: 'gappend', messages: [{ name: 'Bot', mes: 'group reply' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'gappend').length).toBeGreaterThan(0);

        const gPatch = await getChatRepo().get(harness.handle, '', 'gpatch', { isGroup: true, groupId: 'gpatch' });
        await request(harness.server)
            .post('/api/chats/group/patch')
            .send({ id: 'gpatch', integrity: gPatch.integrity, operations: [{ op: 'replace', path: '/body/0/mes', value: 'group edit' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'gpatch').length).toBeGreaterThan(0);

        const gMeta = await getChatRepo().get(harness.handle, '', 'gmeta', { isGroup: true, groupId: 'gmeta' });
        await request(harness.server)
            .post('/api/chats/group/meta/patch')
            .send({ id: 'gmeta', integrity: gMeta.integrity, operations: [{ op: 'add', path: '/theme', value: 'sunset' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'gmeta').length).toBeGreaterThan(0);

        await request(harness.server)
            .post('/api/chats/state/patch')
            .send({ is_group: true, id: 'gstate', namespace: 'demo', operations: [{ op: 'add', path: '/k', value: 'v' }] })
            .expect(200);
        expect(listBackupFiles(harness, 'gstate').length).toBe(0);
    });
});
