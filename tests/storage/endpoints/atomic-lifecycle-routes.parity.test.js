// Endpoint parity for atomic lifecycle, preset restore, null-payload save
// protection, idempotent delete-batch replay, trash restore/commit, and
// atomic group chat import across storage engines.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { diskCache } from '../../../src/characters/cache.js';
import { write as writeCardChunk } from '../../../src/character-card-parser.js';
import { router as charactersRouter } from '../../../src/endpoints/characters.js';
import { router as chatsRouter } from '../../../src/endpoints/chats.js';
import { router as presetsRouter } from '../../../src/endpoints/presets.js';
import { router as settingsRouter } from '../../../src/endpoints/settings.js';
import { createSkillsRouter } from '../../../src/endpoints/skills.js';
import { router as trashRouter } from '../../../src/endpoints/trash.js';
import { createIdempotencyMiddleware } from '../../../src/middleware/idempotency.js';
import { createMemoryIndex } from '../../../src/skills/memory-index.js';
import { createSkillRepository } from '../../../src/skills/repository.js';
import {
    getChatRepo,
    getGroupRepo,
    getPresetRepo,
    getSettingsRepo,
} from '../../../src/storage/index.js';

const SEED_PNG_PATH = fileURLToPath(new URL('../../../default/content/default_Seraphina.png', import.meta.url));
const PNG_1X1_BYTES = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
);

function seedCardPng(charsDir, stem, name) {
    fs.mkdirSync(charsDir, { recursive: true });
    const seed = fs.readFileSync(SEED_PNG_PATH);
    const card = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        data: { name, description: 'Harbor watch keeper.' },
    };
    fs.writeFileSync(path.join(charsDir, `${stem}.png`), writeCardChunk(seed, JSON.stringify(card)));
}

function mountGroupImportShim(app, uploadProvider) {
    app.use('/api/chats/group/import', (req, _res, next) => {
        const payload = uploadProvider();
        if (payload) {
            fs.mkdirSync(payload.destination, { recursive: true });
            fs.writeFileSync(path.join(payload.destination, payload.filename), payload.content);
            req.file = { destination: payload.destination, filename: payload.filename };
        }
        next();
    });
}

afterAll(() => diskCache.dispose());

describe.each(ENDPOINT_HARNESSES)('atomic lifecycle and restore routes on $name', ({ mode }) => {
    let harness;
    let idempotency;
    let uploadPayload;
    let prevDataRoot;

    beforeEach(async () => {
        uploadPayload = null;
        idempotency = createIdempotencyMiddleware();
        const skillCache = new Map();
        const resolveSkills = (req) => {
            const root = req.user.directories.root;
            if (!skillCache.has(root)) {
                const repository = createSkillRepository(root);
                const memoryIndex = createMemoryIndex(repository);
                skillCache.set(root, { repository, memoryIndex });
            }
            return skillCache.get(root);
        };

        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(idempotency);
                mountGroupImportShim(app, () => uploadPayload);
                app.use('/api/presets', presetsRouter);
                app.use('/api/settings', settingsRouter);
                app.use('/api/characters', charactersRouter);
                app.use('/api/chats', chatsRouter);
                app.use('/api/trash', trashRouter);
                app.use('/api/skills', createSkillsRouter({
                    getRepository: (req) => resolveSkills(req).repository,
                    getMemoryIndex: (req) => resolveSkills(req).memoryIndex,
                }));
            },
        });
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = harness.dataRoot;
        fs.mkdirSync(path.join(harness.dataRoot, '_cache', 'characters'), { recursive: true });
    });

    afterEach(() => {
        idempotency?.dispose();
        globalThis.DATA_ROOT = prevDataRoot;
    });

    test('POST /api/presets/restore-default restores default body while preserving preset state, preset skill, and group membership', async () => {
        const apiId = 'textgenerationwebui';
        const presetName = 'Default';
        const tweakedTemp = 1.73;
        const stateNamespace = 'restore-guard-state';
        const skillName = 'restore-guard-skill';
        const groupId = 'grp-restore-guard';

        const lookupRes = await request(harness.server)
            .post('/api/presets/restore')
            .send({ apiId, name: presetName })
            .expect(200);
        expect(lookupRes.body.isDefault).toBe(true);
        const expectedDefaultTemp = lookupRes.body.preset.temp;
        expect(expectedDefaultTemp).not.toBe(tweakedTemp);

        await request(harness.server)
            .post('/api/presets/save')
            .send({ apiId, name: presetName, preset: { ...lookupRes.body.preset, temp: tweakedTemp } })
            .expect(200);

        await request(harness.server)
            .post('/api/presets/state/patch')
            .send({
                apiId,
                name: presetName,
                namespace: stateNamespace,
                operations: [{ op: 'add', path: '/marker', value: 'keep-intact' }],
            })
            .expect(200);

        await request(harness.server)
            .post(`/api/skills/${encodeURIComponent(`preset/${presetName}`)}`)
            .send({
                payload: {
                    files: [{
                        path: 'SKILL.md',
                        encoding: 'utf8',
                        content: `---\nname: ${skillName}\ndescription: Survives default preset restore\n---\nKeep intact.\n`,
                    }],
                },
            })
            .expect(200);

        await getSettingsRepo().save(harness.handle, {
            main_api: apiId,
            power_user: {
                preset_groups: {
                    [apiId]: [{ id: groupId, name: 'Pinned Defaults', presets: [presetName] }],
                },
            },
        });

        const restoreRes = await request(harness.server)
            .post('/api/presets/restore-default')
            .send({ apiId, name: presetName })
            .expect(200);
        expect(restoreRes.body.preset.temp).toBe(expectedDefaultTemp);

        const storedPreset = await getPresetRepo().get(harness.handle, apiId, presetName);
        expect(storedPreset.temp).toBe(expectedDefaultTemp);

        const stateRes = await request(harness.server)
            .get('/api/presets/state/get')
            .query({ account: harness.handle, apiId, name: presetName, namespace: stateNamespace })
            .expect(200);
        expect(stateRes.body).toMatchObject({ ok: true, data: { marker: 'keep-intact' } });

        const skillsRes = await request(harness.server)
            .get('/api/skills')
            .query({ scope: `preset/${presetName}` })
            .expect(200);
        const skillList = Array.isArray(skillsRes.body) ? skillsRes.body : (skillsRes.body.skills || []);
        expect(skillList.map(s => s.name)).toContain(skillName);

        const settingsAfter = await getSettingsRepo().get(harness.handle);
        expect(settingsAfter.power_user?.preset_groups?.[apiId]).toEqual([
            { id: groupId, name: 'Pinned Defaults', presets: [presetName] },
        ]);
    });

    test('POST /api/presets/save rejects null preset payloads without overwriting existing presets', async () => {
        await getPresetRepo().save(harness.handle, 'openai', 'Beacon Beta', {
            temperature: 0.77,
            extensions: { regex_scripts: [{ id: 'rx-beta' }] },
        });

        await request(harness.server)
            .post('/api/presets/save')
            .send({ apiId: 'openai', name: 'Beacon Beta', preset: null })
            .expect(400);

        const after = await getPresetRepo().get(harness.handle, 'openai', 'Beacon Beta');
        expect(after).toEqual({
            temperature: 0.77,
            extensions: { regex_scripts: [{ id: 'rx-beta' }] },
        });
    });

    test('POST /api/characters/delete-batch replays duplicate X-Idempotency-Key cleanly and supports trash restore and commit', async () => {
        const charName = 'Cora';
        const avatar = 'Cora.png';
        seedCardPng(harness.dirs.characters, 'Cora', charName);
        await getChatRepo().save(
            harness.handle,
            charName,
            'Harbor Ledger',
            { user_name: 'User', character_name: charName, chat_metadata: {} },
            [{ name: charName, is_user: false, mes: 'Cora checks the ledger.' }],
            null,
        );

        const galleryPath = path.join(harness.dirs.userImages, charName, 'cora-map.png');
        fs.mkdirSync(path.dirname(galleryPath), { recursive: true });
        fs.writeFileSync(galleryPath, PNG_1X1_BYTES);

        const idempotencyKey = `idem-cora-delete-${Date.now()}`;
        const deleteBody = {
            avatars: [avatar],
            deleteChats: true,
            mediaPaths: [`/user/images/${charName}/cora-map.png`],
            undoable: true,
        };

        const firstRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', idempotencyKey)
            .send(deleteBody)
            .expect(200);
        expect(typeof firstRes.body.undoToken).toBe('string');
        const undoToken = firstRes.body.undoToken;

        const replayRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', idempotencyKey)
            .send(deleteBody)
            .expect(200);
        expect(replayRes.body.undoToken).toBe(undoToken);

        const trashManifest = path.join(harness.dataRoot, '_trash', harness.handle, undoToken, 'manifest.json');
        expect(fs.existsSync(trashManifest)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, avatar))).toBe(false);
        expect(fs.existsSync(galleryPath)).toBe(false);
        expect(await getChatRepo().listForCharacter(harness.handle, charName)).toEqual([]);

        // Restore via /api/trash/restore and verify card, chat, and media return.
        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: undoToken })
            .expect(200);
        expect(fs.existsSync(path.join(harness.dirs.characters, avatar))).toBe(true);
        expect(fs.existsSync(galleryPath)).toBe(true);
        expect(await getChatRepo().listForCharacter(harness.handle, charName)).toHaveLength(1);
        expect(fs.existsSync(trashManifest)).toBe(false);

        // Delete again with a fresh key and commit permanently via /api/trash/commit.
        const secondDelete = await request(harness.server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', `${idempotencyKey}-2`)
            .send(deleteBody)
            .expect(200);
        const secondTrashDir = path.join(harness.dataRoot, '_trash', harness.handle, secondDelete.body.undoToken);
        expect(fs.existsSync(path.join(secondTrashDir, 'manifest.json'))).toBe(true);

        await request(harness.server)
            .post('/api/trash/commit')
            .send({ tokenId: secondDelete.body.undoToken })
            .expect(200);
        expect(fs.existsSync(secondTrashDir)).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, avatar))).toBe(false);
        expect(await getChatRepo().listForCharacter(harness.handle, charName)).toEqual([]);
    });

    test('POST /api/chats/group/import atomically imports chat and appends to group.chats in one request', async () => {
        const groupId = 'grp-harbor-watch';
        await getGroupRepo().save(harness.handle, groupId, {
            id: groupId,
            name: 'Harbor Watch Group',
            members: ['default_Seraphina.png'],
            chats: [],
            chat_id: '',
        });

        const jsonlPayload = [
            JSON.stringify({
                user_name: 'User',
                character_name: 'Seraphina',
                chat_metadata: { integrity: 'atomic-group-import-test' },
            }),
            JSON.stringify({
                name: 'Seraphina',
                is_user: false,
                is_system: false,
                send_date: '2026-12-19',
                mes: '*Logs the rising harbor tide on the slate.*',
            }),
        ].join('\n');

        uploadPayload = {
            destination: path.join(os.tmpdir(), `atomic-group-import-${Date.now()}`),
            filename: 'harbor-atomic-import.jsonl',
            content: jsonlPayload,
        };

        const importRes = await request(harness.server)
            .post('/api/chats/group/import')
            .send({ file_type: 'jsonl', group_id: groupId })
            .expect(200);

        const importedChatId = importRes.body.res;
        expect(typeof importedChatId).toBe('string');
        expect(importRes.body.group).toMatchObject({ id: groupId });
        expect(importRes.body.group.chats).toContain(importedChatId);

        const persistedGroup = await getGroupRepo().get(harness.handle, groupId);
        expect(persistedGroup.chats).toContain(importedChatId);

        const groupGetRes = await request(harness.server)
            .post('/api/chats/group/get')
            .send({ id: importedChatId })
            .expect(200);
        expect(Array.isArray(groupGetRes.body)).toBe(true);
        expect(groupGetRes.body.slice(1).map(m => m.mes)).toEqual(['*Logs the rising harbor tide on the slate.*']);
    });
});
