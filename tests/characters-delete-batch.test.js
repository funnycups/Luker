import fs from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as charactersRouter } from '../src/endpoints/characters.js';
import { router as mediaRouter } from '../src/endpoints/media-cleanup.js';
import { router as trashRouter } from '../src/endpoints/trash.js';
import { setCharacterState } from '../src/characters/service.js';
import { diskCache } from '../src/characters/cache.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { setSkillMemoryIndexInvalidator } from '../src/skills/index-invalidation.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, getWorldInfoRepo, setReadOnly } from '../src/storage/index.js';
import { applyJsonPatch } from '../src/storage/repositories/json-patch.js';
import { resolveUserTrashRoot } from '../src/trash/service.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';
import { deleteWorldInfo } from '../src/worldinfo/service.js';

const SEED_BUFFER = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
);

function seedCard(charsDir, avatarFile, { name, world = '', characterBook = undefined } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const data = {
        name,
        description: `Card for ${name}`,
        extensions: world ? { world } : {},
    };
    if (characterBook !== undefined) {
        data.character_book = characterBook;
    }
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: data.description,
        data,
    };
    const filePath = path.join(charsDir, avatarFile);
    fs.writeFileSync(filePath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return filePath;
}

function writeFile(targetPath, content = 'data') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    return targetPath;
}

afterAll(() => {
    diskCache.dispose();
});

describe.each(ENDPOINT_HARNESSES)('atomic character batch delete and trash undo on $name', ({ mode }) => {
    let harness;
    let idempotency;
    let invalidatedHandles;
    let restoreInvalidator;

    function ownerObj() {
        return {
            handle: harness.handle,
            directories: harness.dirs,
        };
    }

    beforeEach(async () => {
        invalidatedHandles = [];
        const previousInvalidator = setSkillMemoryIndexInvalidator((handle) => {
            invalidatedHandles.push(handle);
        });
        restoreInvalidator = () => setSkillMemoryIndexInvalidator(previousInvalidator);

        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/characters', charactersRouter);
                app.use('/api/trash', trashRouter);
                app.use(storageErrorHandler);
            },
        });
    });

    afterEach(() => {
        setReadOnly(false);
        idempotency?.dispose();
        restoreInvalidator?.();
        jest.restoreAllMocks();
    });

    test('multi-card delete-batch atomically trashes cards, sidecars, CardApps, skills, media, owned folders, chats + chat states, worlds, groups, and settings, then restores and commits', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        await worldRepo.save(harness.handle, 'AtlasWorld', {
            entries: { 0: { uid: 0, key: ['atlas'], content: 'Atlas entry' } },
        });
        await worldRepo.save(harness.handle, 'ChronicleWorld', {
            entries: { 0: { uid: 0, key: ['chron'], content: 'Chronicle entry' } },
        });
        await worldRepo.save(harness.handle, 'SurvivorWorld', {
            entries: { 0: { uid: 0, key: ['surv'], content: 'Survives' } },
        });

        const alicePng = seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', world: 'AtlasWorld' });
        const bobPng = seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob', world: 'ChronicleWorld' });
        const carolPng = seedCard(harness.dirs.characters, 'Carol.png', { name: 'Carol', world: 'SurvivorWorld' });

        await setCharacterState(owner, { avatarUrl: 'Alice.png', namespace: 'panel', data: { pinned: true } });
        await setCharacterState(owner, { avatarUrl: 'Bob.png', namespace: 'panel', data: { stage: 2 } });

        const aliceCardAppFile = writeFile(path.join(harness.dirs.cardApps, 'Alice', 'app.json'), '{"id":"alice-app"}');
        const aliceSkillFile = writeFile(
            path.join(harness.dirs.root, 'skills', 'character', 'Alice.png', 'tactics', 'SKILL.md'),
            '---\nname: tactics\ndescription: test\n---\n',
        );
        const bobSkillFile = writeFile(
            path.join(harness.dirs.root, 'skills', 'character', 'Bob.png', 'craft', 'SKILL.md'),
            '---\nname: craft\ndescription: test\n---\n',
        );
        const carolSkillFile = writeFile(
            path.join(harness.dirs.root, 'skills', 'character', 'Carol.png', 'keep', 'SKILL.md'),
            '---\nname: keep\ndescription: test\n---\n',
        );

        const aliceSprite = writeFile(path.join(harness.dirs.characters, 'Alice', 'happy.png'), 'sprite-a');
        const aliceGallery = writeFile(path.join(harness.dirs.userImages, 'Alice', 'portrait.png'), 'img-a');
        const sharedMedia = writeFile(path.join(harness.dirs.userImages, 'Shared', 'banner.png'), 'img-shared');
        const carolKeepMedia = writeFile(path.join(harness.dirs.userImages, 'Carol', 'stay.png'), 'img-carol');

        await chatRepo.save(
            harness.handle,
            'Alice',
            'main-story',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'AtlasWorld' } },
            [{ name: 'Alice', mes: 'First line' }],
            null,
        );
        await chatRepo.setState(harness.handle, 'Alice', 'main-story', 'op-log', { floor: 1 });
        await chatRepo.save(
            harness.handle,
            'Bob',
            'epilogue',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: {} },
            [{ name: 'Bob', mes: 'Second line' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Carol',
            'keep-chat',
            { user_name: 'tester', character_name: 'Carol', chat_metadata: {} },
            [{ name: 'Carol', mes: 'Keep line' }],
            null,
        );

        await groupRepo.save(harness.handle, 'g-pair', {
            id: 'g-pair',
            name: 'Pair Group',
            members: ['Alice.png', 'Carol.png'],
            disabled_members: ['Bob.png'],
            chats: ['g-pair-chat'],
            chat_id: 'g-pair-chat',
        });
        await groupRepo.save(harness.handle, 'g-empty-ok', {
            id: 'g-empty-ok',
            name: 'Emptied Group',
            members: ['Alice.png'],
            disabled_members: [],
            chats: ['g-empty-chat'],
            chat_id: 'g-empty-chat',
        });

        const initialSettings = {
            active_character: 'Alice.png',
            tag_map: {
                'Alice.png': ['fantasy'],
                'Bob.png': ['sci-fi'],
                'Carol.png': ['mystery'],
            },
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Alice', extraBooks: ['AtlasWorld'] },
                        { name: 'Carol', extraBooks: ['SurvivorWorld'] },
                    ],
                    globalSelect: ['AtlasWorld', 'SurvivorWorld'],
                    pinnedWorlds: ['ChronicleWorld', 'SurvivorWorld'],
                },
            },
            extension_settings: {
                note: {
                    chara: [
                        { name: 'Alice', prompt: 'Alice note' },
                        { name: 'Carol', prompt: 'Carol note' },
                        { name: 'Bob.png', prompt: 'Bob note' },
                    ],
                },
            },
            power_user: {
                persona_description_lorebook: 'AtlasWorld',
                persona_descriptions: {
                    'hero.png': { description: 'Hero', lorebook: 'ChronicleWorld' },
                    'mage.png': { description: 'Mage', lorebook: 'SurvivorWorld' },
                },
            },
        };
        await settingsRepo.save(harness.handle, initialSettings);

        const delRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', 'batch-del-1')
            .send({
                avatars: ['Alice.png', 'Bob.png'],
                deleteChats: true,
                mediaPaths: ['/user/images/Alice/portrait.png', '/user/images/Shared/banner.png'],
                skipAssetCascade: false,
                deleteLorebooks: ['AtlasWorld', 'ChronicleWorld'],
                onlyIfUnboundLorebooks: true,
                undoable: true,
            })
            .expect(200);

        expect(delRes.body.ok).toBe(true);
        expect(typeof delRes.body.undoToken).toBe('string');
        expect(typeof delRes.body.expiresAt).toBe('number');
        expect(delRes.body.deleted).toEqual(['Alice.png', 'Bob.png']);
        expect(delRes.body.failed).toEqual([]);
        expect(delRes.body.deletedChats).toEqual({
            'Alice.png': ['main-story'],
            'Bob.png': ['epilogue'],
        });
        expect(new Set(delRes.body.deletedMediaPaths)).toEqual(new Set([
            '/user/images/Alice/portrait.png',
            '/user/images/Shared/banner.png',
        ]));
        expect(delRes.body.updatedGroups).toEqual(expect.arrayContaining([
            expect.objectContaining({
                id: 'g-pair',
                members: ['Carol.png'],
                disabled_members: [],
            }),
            expect.objectContaining({
                id: 'g-empty-ok',
                members: [],
                disabled_members: [],
            }),
        ]));

        // Verify skill invalidation happened on delete.
        expect(invalidatedHandles).toContain(harness.handle);

        // Verify filesystem deletions while Carol stays intact.
        expect(fs.existsSync(alicePng)).toBe(false);
        expect(fs.existsSync(bobPng)).toBe(false);
        expect(fs.existsSync(carolPng)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Alice.state.panel.json'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Bob.state.panel.json'))).toBe(false);
        expect(fs.existsSync(aliceCardAppFile)).toBe(false);
        expect(fs.existsSync(aliceSkillFile)).toBe(false);
        expect(fs.existsSync(bobSkillFile)).toBe(false);
        expect(fs.existsSync(carolSkillFile)).toBe(true);
        expect(fs.existsSync(aliceSprite)).toBe(false);
        expect(fs.existsSync(aliceGallery)).toBe(false);
        expect(fs.existsSync(sharedMedia)).toBe(false);
        expect(fs.existsSync(carolKeepMedia)).toBe(true);

        // Verify chats, worlds, groups, and settings removed in Repos.
        expect(await chatRepo.get(harness.handle, 'Alice', 'main-story')).toBeNull();
        expect(await chatRepo.get(harness.handle, 'Bob', 'epilogue')).toBeNull();
        expect(await chatRepo.get(harness.handle, 'Carol', 'keep-chat')).not.toBeNull();
        expect(await worldRepo.exists(harness.handle, 'AtlasWorld')).toBe(false);
        expect(await worldRepo.exists(harness.handle, 'ChronicleWorld')).toBe(false);
        expect(await worldRepo.exists(harness.handle, 'SurvivorWorld')).toBe(true);

        expect((await groupRepo.get(harness.handle, 'g-empty-ok'))).not.toBeNull();
        expect((await groupRepo.get(harness.handle, 'g-empty-ok')).members).toEqual([]);
        expect((await groupRepo.get(harness.handle, 'g-pair')).members).toEqual(['Carol.png']);
        expect((await groupRepo.get(harness.handle, 'g-pair')).disabled_members).toEqual([]);

        const liveAfterDelete = await settingsRepo.get(harness.handle);
        expect(liveAfterDelete.active_character).toBeUndefined();
        expect(liveAfterDelete.tag_map).toEqual({ 'Carol.png': ['mystery'] });
        expect(liveAfterDelete.world_info_settings.world_info.charLore).toEqual([
            { name: 'Carol', extraBooks: ['SurvivorWorld'] },
        ]);
        expect(liveAfterDelete.world_info_settings.world_info.globalSelect).toEqual(['SurvivorWorld']);
        expect(liveAfterDelete.world_info_settings.world_info.pinnedWorlds).toEqual(['SurvivorWorld']);
        expect(liveAfterDelete.extension_settings.note.chara).toEqual([
            { name: 'Carol', prompt: 'Carol note' },
        ]);
        expect(liveAfterDelete.power_user.persona_description_lorebook).toBe('');
        expect(liveAfterDelete.power_user.persona_descriptions['hero.png'].lorebook).toBe('');
        expect(liveAfterDelete.power_user.persona_descriptions['mage.png'].lorebook).toBe('SurvivorWorld');

        // Applying returned settingsDelta.operations to pre-delete snapshot matches server state identically.
        const patchedClient = applyJsonPatch(initialSettings, delRes.body.settingsDelta.operations);
        expect(patchedClient).toEqual(liveAfterDelete);

        // Trash directory holds staged entry outside userRoot.
        const trashEntryDir = path.join(resolveUserTrashRoot(owner), delRes.body.undoToken);
        expect(fs.existsSync(trashEntryDir)).toBe(true);

        // Retry with same X-Idempotency-Key replays exact 200 payload cleanly.
        const replayRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', 'batch-del-1')
            .send({
                avatars: ['Alice.png', 'Bob.png'],
                deleteChats: true,
                mediaPaths: ['/user/images/Alice/portrait.png', '/user/images/Shared/banner.png'],
                skipAssetCascade: false,
                deleteLorebooks: ['AtlasWorld', 'ChronicleWorld'],
                onlyIfUnboundLorebooks: true,
                undoable: true,
            })
            .expect(200);
        expect(replayRes.body).toEqual(delRes.body);

        // Simulate concurrent surviving group addition before restore (verifies set-merge rollback).
        const pairBeforeRestore = await groupRepo.get(harness.handle, 'g-pair');
        await groupRepo.save(harness.handle, 'g-pair', {
            ...pairBeforeRestore,
            members: [...pairBeforeRestore.members, 'Concurrent.png'],
        });

        // Restore via /api/trash/restore.
        invalidatedHandles = [];
        const restoreRes = await request(harness.server)
            .post('/api/trash/restore')
            .set('X-Idempotency-Key', 'batch-restore-1')
            .send({ tokenId: delRes.body.undoToken })
            .expect(200);

        expect(restoreRes.body.ok).toBe(true);
        expect(restoreRes.body.kind).toBe('character');
        expect(invalidatedHandles).toContain(harness.handle);
        expect(fs.existsSync(trashEntryDir)).toBe(false);

        // Verify full restoration of files, chats + chat states, worlds, groups, and settings.
        expect(fs.existsSync(alicePng)).toBe(true);
        expect(fs.existsSync(bobPng)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Alice.state.panel.json'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Bob.state.panel.json'))).toBe(true);
        expect(fs.readFileSync(aliceCardAppFile, 'utf8')).toBe('{"id":"alice-app"}');
        expect(fs.existsSync(aliceSkillFile)).toBe(true);
        expect(fs.existsSync(bobSkillFile)).toBe(true);
        expect(fs.readFileSync(aliceSprite, 'utf8')).toBe('sprite-a');
        expect(fs.readFileSync(aliceGallery, 'utf8')).toBe('img-a');
        expect(fs.readFileSync(sharedMedia, 'utf8')).toBe('img-shared');

        await harness.reopenEngine();
        const restoredAliceChat = await getChatRepo().get(harness.handle, 'Alice', 'main-story');
        expect(restoredAliceChat?.body?.[0]?.mes).toBe('First line');
        expect(await getChatRepo().getState(harness.handle, 'Alice', 'main-story', 'op-log')).toEqual({ floor: 1 });
        expect((await getChatRepo().get(harness.handle, 'Bob', 'epilogue'))?.body?.[0]?.mes).toBe('Second line');
        expect(await getWorldInfoRepo().exists(harness.handle, 'AtlasWorld')).toBe(true);
        expect(await getWorldInfoRepo().exists(harness.handle, 'ChronicleWorld')).toBe(true);

        const restoredPairGroup = await getGroupRepo().get(harness.handle, 'g-pair');
        expect(new Set(restoredPairGroup.members)).toEqual(new Set(['Carol.png', 'Concurrent.png', 'Alice.png']));
        expect(restoredPairGroup.disabled_members).toEqual(['Bob.png']);
        expect((await getGroupRepo().get(harness.handle, 'g-empty-ok')).members).toEqual(['Alice.png']);

        const restoredSettings = await getSettingsRepo().get(harness.handle);
        expect(restoredSettings.active_character).toBe('Alice.png');
        expect(restoredSettings.tag_map['Alice.png']).toEqual(['fantasy']);
        expect(restoredSettings.tag_map['Bob.png']).toEqual(['sci-fi']);
        expect(restoredSettings.world_info_settings.world_info.charLore).toHaveLength(2);
        expect(new Set(restoredSettings.world_info_settings.world_info.globalSelect)).toEqual(new Set(['AtlasWorld', 'SurvivorWorld']));
        expect(new Set(restoredSettings.world_info_settings.world_info.pinnedWorlds)).toEqual(new Set(['ChronicleWorld', 'SurvivorWorld']));
        expect(restoredSettings.extension_settings.note.chara).toEqual(initialSettings.extension_settings.note.chara);
        expect(restoredSettings.power_user.persona_description_lorebook).toBe('AtlasWorld');
        expect(restoredSettings.power_user.persona_descriptions['hero.png'].lorebook).toBe('ChronicleWorld');

        // Delete again and commit via /api/trash/commit to verify purge.
        const delAgain = await request(harness.server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', 'batch-del-2')
            .send({ avatars: ['Alice.png'], deleteChats: true })
            .expect(200);
        const trashAgainDir = path.join(resolveUserTrashRoot(owner), delAgain.body.undoToken);
        expect(fs.existsSync(trashAgainDir)).toBe(true);

        await request(harness.server)
            .post('/api/trash/commit')
            .send({ tokenId: delAgain.body.undoToken })
            .expect(200);
        expect(fs.existsSync(trashAgainDir)).toBe(false);
        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: delAgain.body.undoToken })
            .expect(404);
    });

    test('onlyIfUnboundLorebooks permits deleting card + own primary/auxiliary bound worlds, but rejects with 409 world_in_use when a surviving card binds it', async () => {
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        await worldRepo.save(harness.handle, 'SelfBoundBook', {
            entries: { 0: { uid: 0, key: ['self'], content: 'Self bound' } },
        });
        await worldRepo.save(harness.handle, 'SharedPrimaryBook', {
            entries: { 0: { uid: 0, key: ['shared1'], content: 'Shared primary' } },
        });
        await worldRepo.save(harness.handle, 'SharedAuxBook', {
            entries: { 0: { uid: 0, key: ['shared2'], content: 'Shared aux' } },
        });

        const selfPng = seedCard(harness.dirs.characters, 'Self.png', { name: 'Self', world: 'SelfBoundBook' });
        const ownerOfSharedPng = seedCard(harness.dirs.characters, 'OwnerA.png', { name: 'OwnerA', world: 'SharedPrimaryBook' });
        seedCard(harness.dirs.characters, 'SurvivorPrimary.png', { name: 'SurvivorPrimary', world: 'SharedPrimaryBook' });
        seedCard(harness.dirs.characters, 'SurvivorAux.png', { name: 'SurvivorAux' });
        // Valid non-card PNG (e.g. a stray plain image without chara/ccv3 chunks) must not fail batch deletion with bound lorebooks.
        fs.writeFileSync(path.join(harness.dirs.characters, 'current.png'), SEED_BUFFER);

        await settingsRepo.save(harness.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Self', extraBooks: ['SelfBoundBook'] },
                        { name: 'SurvivorAux', extraBooks: ['SharedAuxBook'] },
                    ],
                },
            },
        });

        // 1. Co-deleting Self.png + SelfBoundBook (bound via primary + charLore ONLY by Self) succeeds cleanly.
        const selfRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({
                avatars: ['Self.png'],
                deleteLorebooks: ['SelfBoundBook'],
                onlyIfUnboundLorebooks: true,
            })
            .expect(200);
        expect(selfRes.body.deleted).toEqual(['Self.png']);
        expect(fs.existsSync(selfPng)).toBe(false);
        expect(await worldRepo.exists(harness.handle, 'SelfBoundBook')).toBe(false);

        // 2. Surviving card binding primary world rejects with 409 world_in_use and zero side effects.
        const primaryConflictRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({
                avatars: ['OwnerA.png'],
                deleteLorebooks: ['SharedPrimaryBook'],
                onlyIfUnboundLorebooks: true,
            })
            .expect(409);
        expect(primaryConflictRes.body.code).toBe('world_in_use');
        expect(fs.existsSync(ownerOfSharedPng)).toBe(true);
        expect(await worldRepo.exists(harness.handle, 'SharedPrimaryBook')).toBe(true);

        // 3. Surviving card binding auxiliary charLore world rejects with 409 world_in_use and zero side effects.
        const auxConflictRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({
                avatars: ['OwnerA.png'],
                deleteLorebooks: ['SharedAuxBook'],
                onlyIfUnboundLorebooks: true,
            })
            .expect(409);
        expect(auxConflictRes.body.code).toBe('world_in_use');
        expect(fs.existsSync(ownerOfSharedPng)).toBe(true);
        expect(await worldRepo.exists(harness.handle, 'SharedAuxBook')).toBe(true);
    });

    test('co-deleted cards sharing an asset folder name exclude each other from shared-folder guard unless a survivor also shares it', async () => {
        seedCard(harness.dirs.characters, 'TwinA.png', { name: 'Twin' });
        seedCard(harness.dirs.characters, 'TwinB.png', { name: 'Twin' });
        const spriteFile = writeFile(path.join(harness.dirs.characters, 'Twin', 'pose.png'), 'pose');
        const galleryFile = writeFile(path.join(harness.dirs.userImages, 'Twin', 'pic.png'), 'pic');

        // Delete TwinA alone while TwinB survives -> shared folder is protected!
        const singleRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['TwinA.png'], skipAssetCascade: false })
            .expect(200);
        expect(singleRes.body.deleted).toEqual(['TwinA.png']);
        expect(fs.existsSync(spriteFile)).toBe(true);
        expect(fs.existsSync(galleryFile)).toBe(true);

        // Restore TwinA, then delete both TwinA and TwinB together -> folder cascades cleanly!
        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: singleRes.body.undoToken })
            .expect(200);

        const pairRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['TwinA.png', 'TwinB.png'], skipAssetCascade: false })
            .expect(200);
        expect(pairRes.body.deleted).toEqual(['TwinA.png', 'TwinB.png']);
        expect(fs.existsSync(spriteFile)).toBe(false);
        expect(fs.existsSync(galleryFile)).toBe(false);
    });

    test('returns 404 not_found for single missing card, 400 on invalid payloads, 503 on read-only, partial failed on multi-card, and legacy /delete also cleans character skills', async () => {
        seedCard(harness.dirs.characters, 'Present.png', { name: 'Present' });
        seedCard(harness.dirs.characters, 'Legacy.png', { name: 'Legacy' });
        const legacySkill = writeFile(
            path.join(harness.dirs.root, 'skills', 'character', 'Legacy.png', 'rule', 'SKILL.md'),
            '---\nname: rule\ndescription: legacy\n---\n',
        );

        // Single target missing -> 404 { code: 'not_found' }.
        const missingSingle = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['Nope.png'] })
            .expect(404);
        expect(missingSingle.body.code).toBe('not_found');

        // Invalid payloads -> 400 without deleting Present.png.
        for (const badBody of [
            {},
            { avatars: [] },
            { avatars: 'Present.png' },
            { avatars: ['../Present.png'] },
            { avatars: ['Present.png'], mediaPaths: ['/backups/evil.png'] },
            { avatars: ['Present.png'], mediaPaths: ['/characters/Present.png'] },
            { avatars: ['Present.png'], mediaPaths: ['/user/images/_sandbox_tmp/temp.png'] },
            { avatars: ['Present.png'], deleteChats: 'yes' },
        ]) {
            await request(harness.server)
                .post('/api/characters/delete-batch')
                .send(badBody)
                .expect(400);
        }
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Present.png'))).toBe(true);

        // Read-only storage -> 503.
        setReadOnly(true);
        await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['Present.png'] })
            .expect(503);
        setReadOnly(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Present.png'))).toBe(true);

        // Multi-target with one present and one missing -> deletes Present.png and reports Missing.png in failed.
        const mixedRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['Present.png', 'Missing.png'] })
            .expect(200);
        expect(mixedRes.body.deleted).toEqual(['Present.png']);
        expect(mixedRes.body.failed).toEqual([
            expect.objectContaining({ avatar: 'Missing.png', code: 'not_found' }),
        ]);

        // Legacy POST /api/characters/delete keeps 400 on missing AND cleans character skills + invalidates index.
        await request(harness.server)
            .post('/api/characters/delete')
            .send({ avatar_url: 'MissingLegacy.png' })
            .expect(400);

        invalidatedHandles = [];
        await request(harness.server)
            .post('/api/characters/delete')
            .send({ avatar_url: 'Legacy.png', delete_chats: true })
            .expect(200);
        expect(fs.existsSync(legacySkill)).toBe(false);
        expect(invalidatedHandles).toContain(harness.handle);
    });

    test('deleteCharactersBatch cleans and restores gallery.folders and persona connections, and legacy POST /api/characters/delete cascades settings and groups atomically without leaving ghost charLore', async () => {
        const settingsRepo = getSettingsRepo();
        const groupRepo = getGroupRepo();
        const worldRepo = getWorldInfoRepo();

        seedCard(harness.dirs.characters, 'GalleryChar.png', { name: 'GalleryChar' });
        seedCard(harness.dirs.characters, 'LegacyBound.png', { name: 'LegacyBound' });
        await worldRepo.save(harness.handle, 'GhostProneLore', {
            entries: { 0: { uid: 0, content: 'lore' } },
        });

        await groupRepo.save(harness.handle, 'g-legacy', {
            id: 'g-legacy',
            name: 'Legacy Group',
            members: ['GalleryChar.png', 'LegacyBound.png'],
            disabled_members: ['LegacyBound.png'],
            chats: [],
            chat_id: '',
        });

        await settingsRepo.save(harness.handle, {
            active_character: 'LegacyBound.png',
            tag_map: {
                'GalleryChar.png': ['art'],
                'LegacyBound.png': ['bound'],
            },
            favourites: ['GalleryChar.png', 'LegacyBound.png'],
            extension_settings: {
                gallery: {
                    folders: {
                        'GalleryChar.png': 'CustomGalleryFolder',
                        'LegacyBound.png': 'LegacyGalleryFolder',
                    },
                },
            },
            power_user: {
                persona_descriptions: {
                    'user.png': {
                        description: 'hero persona',
                        connections: [
                            { type: 'character', id: 'GalleryChar.png' },
                            { type: 'character', id: 'LegacyBound.png' },
                            { type: 'group', id: 'g-legacy' },
                        ],
                    },
                },
            },
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'LegacyBound', extraBooks: ['GhostProneLore'] },
                    ],
                },
            },
        });

        // 1. deleteCharactersBatch cleans gallery.folders, persona connections, and favourites, then restores on undo.
        const batchRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['GalleryChar.png'], undoable: true })
            .expect(200);
        expect(batchRes.body.deleted).toEqual(['GalleryChar.png']);

        let liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.extension_settings.gallery.folders['GalleryChar.png']).toBeUndefined();
        expect(liveSettings.favourites).toEqual(['LegacyBound.png']);
        expect(liveSettings.power_user.persona_descriptions['user.png'].connections).toEqual([
            { type: 'character', id: 'LegacyBound.png' },
            { type: 'group', id: 'g-legacy' },
        ]);

        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: batchRes.body.undoToken })
            .expect(200);

        liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.extension_settings.gallery.folders['GalleryChar.png']).toBe('CustomGalleryFolder');
        expect(liveSettings.favourites).toContain('GalleryChar.png');
        expect(liveSettings.power_user.persona_descriptions['user.png'].connections).toEqual(
            expect.arrayContaining([{ type: 'character', id: 'GalleryChar.png' }]),
        );

        // 2. Legacy POST /api/characters/delete cleans charLore, gallery.folders, persona connections, favourites, and GroupRepo.members.
        await request(harness.server)
            .post('/api/characters/delete')
            .send({ avatar_url: 'LegacyBound.png' })
            .expect(200);

        liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.world_info_settings.world_info.charLore).toEqual([]);
        expect(liveSettings.extension_settings.gallery.folders['LegacyBound.png']).toBeUndefined();
        expect(liveSettings.tag_map['LegacyBound.png']).toBeUndefined();
        expect(liveSettings.active_character).toBeUndefined();
        expect(liveSettings.favourites).toEqual(['GalleryChar.png']);
        expect(liveSettings.power_user.persona_descriptions['user.png'].connections).toEqual([
            { type: 'character', id: 'GalleryChar.png' },
            { type: 'group', id: 'g-legacy' },
        ]);

        const liveGroup = await groupRepo.get(harness.handle, 'g-legacy');
        expect(liveGroup.members).toEqual(['GalleryChar.png']);
        expect(liveGroup.disabled_members).toEqual([]);

        // Deleting GhostProneLore with onlyIfUnbound: true must succeed instead of failing with 409 world_in_use!
        await expect(
            deleteWorldInfo({ handle: harness.handle, directories: harness.dirs }, 'GhostProneLore', { onlyIfUnbound: true }),
        ).resolves.toMatchObject({ ok: true, deleted: true, name: 'GhostProneLore' });
    });
});

describe('frontend deleteCharacter delta migration flow', () => {
    let harness;
    let idempotency;
    let baseUrl;
    let origFetch;

    beforeEach(async () => {
        origFetch = globalThis.fetch;
        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode: 'sqlite',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/characters', charactersRouter);
                app.use('/api/media', mediaRouter);
                app.use('/api/trash', trashRouter);
                app.use(storageErrorHandler);
            },
        });
        const addr = harness.server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(() => {
        setReadOnly(false);
        globalThis.fetch = origFetch;
        idempotency?.dispose();
        jest.restoreAllMocks();
    });

    function makeStorage() {
        const map = new Map();
        return {
            getItem: (k) => (map.has(k) ? map.get(k) : null),
            setItem: (k, v) => { map.set(k, String(v)); },
            removeItem: (k) => { map.delete(k); },
            _map: map,
        };
    }

    function createFlowDeps({
        characters,
        groups = [],
        thisChid = 0,
        selectedGroup = null,
        name2 = 'Alice',
        settingsDoc = {},
        onMediaCandidates,
        promptMedia = jest.fn(async () => ({ action: 'delete', paths: [] })),
        promptLorebooks = jest.fn(async () => true),
        confirmChatSwitchGuard = jest.fn(async () => true),
        waitForChatSwitchAvailability = jest.fn(async () => true),
        confirmTempChatClose = jest.fn(async () => true),
    }) {
        const events = [];
        const networkLog = [];
        const toastCallbacks = [];
        const deltaOpsApplied = [];
        const accountStorage = makeStorage();
        let currentChid = thisChid;
        let currentName2 = name2;
        let deletionInProgress = false;
        let loreSyncCount = 0;
        let teardownCount = 0;
        let printCount = 0;
        const selectedIds = [];

        const trackedFetch = async (url, init) => {
            const urlStr = String(url);
            networkLog.push({
                url: urlStr,
                method: init?.method || 'GET',
                headers: init?.headers || {},
                body: init?.body ? JSON.parse(init.body) : null,
            });
            const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
            return await origFetch(resolved, init);
        };

        const flushPendingSettingsSave = jest.fn(async () => {
            events.push('flush_settings');
        });
        const reconcileServerSettingsDelta = jest.fn((ops) => {
            deltaOpsApplied.push(ops);
            if (ops?.length) {
                const patched = applyJsonPatch(settingsDoc, ops);
                for (const key of Object.keys(settingsDoc)) {
                    if (!Object.hasOwn(patched, key)) {
                        delete settingsDoc[key];
                    }
                }
                Object.assign(settingsDoc, patched);
            }
        });

        const deps = {
            characters,
            groups,
            getThisChid: () => currentChid,
            setCharacterId: (v) => { currentChid = v; },
            setCharacterName: (v) => { currentName2 = v; },
            setActiveCharacter: jest.fn(),
            resetSelectedGroup: jest.fn(),
            getSelectedGroup: () => selectedGroup,
            getName2: () => currentName2,
            setName2: (v) => { currentName2 = v; },
            getNeutralCharacterName: () => 'Assistant',
            getSystemUserName: () => 'System',
            confirmChatSwitchGuard,
            waitForChatSwitchAvailability,
            confirmTempChatClose,
            cancelSaveCharacterDebounced: jest.fn(),
            setDeletionInProgress: (flag) => { deletionInProgress = flag; },
            isDeletionInProgress: () => deletionInProgress,
            fetchMediaDeletionCandidates: async (payload) => {
                if (onMediaCandidates) {
                    return await onMediaCandidates(payload);
                }
                const res = await trackedFetch('/api/media/deletion-candidates', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                if (!res.ok) throw new Error(`deletion-candidates failed: ${res.status}`);
                return await res.json();
            },
            promptMediaDeletion: promptMedia,
            promptBoundLorebooksDeletion: promptLorebooks,
            flushPendingSettingsSave,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            fetch: trackedFetch,
            reconcileServerSettingsDelta,
            syncAfterLorebooksMutated: jest.fn(async () => {
                loreSyncCount += 1;
            }),
            invalidateCharacterResource: jest.fn(async () => {}),
            accountStorage,
            getCharacterName: (c) => c?.data?.name || c?.name || '',
            sanitizeCharacterName: (n) => String(n ?? ''),
            buildDefaultChatName: (c) => `${c?.name || 'Char'} - Default`,
            notifyInfoCharDelete: jest.fn(),
            teardownActiveChatUI: jest.fn(async () => {
                teardownCount += 1;
                currentChid = undefined;
                currentName2 = 'System';
                events.push('teardown_active_chat');
            }),
            printCharacters: jest.fn(async () => {
                printCount += 1;
                events.push('print_characters');
            }),
            selectCharacterById: jest.fn(async (id) => {
                currentChid = id;
                selectedIds.push(id);
            }),
            showUndoToast: jest.fn((opts) => {
                toastCallbacks.push(opts);
            }),
            emitEvent: jest.fn(async (type, payload) => {
                events.push(['event', type, payload]);
            }),
            eventTypes: {
                CHAT_DELETED: 'chat_deleted',
                CHARACTER_DELETED: 'characterDeleted',
            },
            toastr: {
                error: jest.fn(),
                warning: jest.fn(),
                info: jest.fn(),
            },
            t: (strings, ...values) => strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), ''),
        };

        return {
            deps,
            events,
            networkLog,
            toastCallbacks,
            deltaOpsApplied,
            accountStorage,
            getState: () => ({
                currentChid,
                currentName2,
                deletionInProgress,
                loreSyncCount,
                teardownCount,
                printCount,
                selectedIds,
            }),
        };
    }

    test('deduplicates boundLorebooks across chatBound and characterImported and cancels cleanly from media prompt', async () => {
        const {
            deduplicateBoundLorebooks,
            executeDeleteCharactersFlow,
        } = await import('../public/scripts/character/delete-character-flow.js');

        const deduped = deduplicateBoundLorebooks({
            chatBound: [
                { name: 'Shared Realm', chats: ['main'], avatar: 'Alice.png' },
                { name: 'Shared Realm', chats: ['solo'], avatar: 'Bob.png' },
            ],
            characterImported: [
                { name: 'Shared Realm', avatar: 'Alice.png' },
                { name: 'Solo Book', avatar: 'Bob.png' },
            ],
        });
        expect(deduped).toEqual([
            { name: 'Shared Realm', hasChatBound: true, hasCharacterImported: true },
            { name: 'Solo Book', hasChatBound: false, hasCharacterImported: true },
        ]);

        const characters = [{ avatar: 'Alice.png', name: 'Alice', data: { name: 'Alice' } }];
        const { deps, networkLog } = createFlowDeps({
            characters,
            onMediaCandidates: async () => ({
                groups: [{ kind: 'image', items: [{ path: '/user/images/Alice/a.png', size: 10 }] }],
                notes: [],
                byAvatar: { 'Alice.png': ['/user/images/Alice/a.png'] },
                boundLorebooks: { chatBound: [], characterImported: [] },
            }),
            promptMedia: async () => ({ action: 'cancel', paths: [] }),
        });

        const ok = await executeDeleteCharactersFlow(deps, 'Alice.png', { deleteChats: true, mediaPrompt: true });
        expect(ok).toBe(false);
        expect(characters).toHaveLength(1);
        expect(networkLog.some((r) => r.url.includes('/delete-batch'))).toBe(false);
        expect(deps.flushPendingSettingsSave).not.toHaveBeenCalled();
    });

    test('batch delete executes single flush + idempotent /delete-batch + incremental deltas + server undo restore + commit event order without getCharacters', async () => {
        const {
            executeDeleteCharactersFlow,
        } = await import('../public/scripts/character/delete-character-flow.js');

        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        await worldRepo.save(harness.handle, 'AtlasBook', { entries: { 0: { uid: 0, key: ['k'], content: 'v' } } });
        seedCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'AtlasBook',
            characterBook: { name: 'AtlasBook', entries: [{ keys: ['k'], content: 'v' }] },
        });
        seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob' });
        seedCard(harness.dirs.characters, 'Carol.png', { name: 'Carol' });
        const imgPath = writeFile(path.join(harness.dirs.userImages, 'Alice', 'pic.png'), 'img');

        await chatRepo.save(
            harness.handle,
            'Alice',
            'main-chat',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'AtlasBook' } },
            [{ name: 'Alice', mes: '<img src="/user/images/Alice/pic.png">' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Alice',
            'second-chat',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'AtlasBook' } },
            [{ name: 'Alice', mes: 'bye' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Bob',
            'shared-atlas',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: { world_info: 'AtlasBook' } },
            [{ name: 'Bob', mes: 'shared' }],
            null,
        );
        await groupRepo.save(harness.handle, 'grp-1', {
            id: 'grp-1',
            name: 'Party',
            members: ['Alice.png', 'Carol.png'],
            disabled_members: ['Bob.png'],
            chats: ['grp-1-chat'],
            chat_id: 'grp-1-chat',
        });

        const settingsDoc = {
            active_character: 'Alice.png',
            tag_map: { 'Alice.png': ['lead'], 'Carol.png': ['npc'] },
            world_info_settings: { world_info: { charLore: [{ name: 'Alice', extraBooks: ['AtlasBook'] }], globalSelect: ['AtlasBook'] } },
            extension_settings: { note: { chara: [{ name: 'Alice', prompt: 'note' }] } },
        };
        await settingsRepo.save(harness.handle, settingsDoc);

        const characters = [
            { avatar: 'Alice.png', name: 'Alice', chat: 'main-chat', data: { name: 'Alice', extensions: { world: 'AtlasBook' } } },
            { avatar: 'Bob.png', name: 'Bob', chat: 'Bob - Default', data: { name: 'Bob' } },
            { avatar: 'Carol.png', name: 'Carol', chat: 'Carol - Default', data: { name: 'Carol' } },
        ];
        const groups = [{ id: 'grp-1', members: ['Alice.png', 'Carol.png'], disabled_members: ['Bob.png'] }];

        const h = createFlowDeps({
            characters,
            groups,
            thisChid: 0, // Active character is Alice.png
            settingsDoc,
            promptMedia: async (opts) => ({
                action: 'delete',
                paths: opts.groups.flatMap((g) => g.items.map((i) => i.path)),
            }),
            promptLorebooks: jest.fn(async () => true),
        });
        h.accountStorage.setItem('AlertWI_Alice.png', 'true');
        h.accountStorage.setItem('AlertRegex_Alice.png', 'true');
        h.accountStorage.setItem('mediaWarningShown:Alice.png', '1');
        h.accountStorage.setItem('AlertSkills_Alice.png', 'true');

        const ok = await executeDeleteCharactersFlow(h.deps, ['Alice.png', 'Bob.png'], { deleteChats: true, mediaPrompt: true });
        expect(ok).toBe(true);

        // Prompted once for media and once for deduplicated lorebook AtlasBook.
        expect(h.deps.promptBoundLorebooksDeletion).toHaveBeenCalledTimes(1);
        expect(h.deps.promptBoundLorebooksDeletion.mock.calls[0][0]).toEqual([
            { name: 'AtlasBook', hasChatBound: true, hasCharacterImported: false },
        ]);

        // Only deletion-candidates + delete-batch hit server (ZERO /api/characters/all, ZERO /api/characters/chats).
        expect(h.networkLog.map((r) => r.url)).toEqual([
            '/api/media/deletion-candidates',
            '/api/characters/delete-batch',
        ]);
        expect(h.networkLog[1].headers['X-Idempotency-Key']).toMatch(/^[\x21-\x7e]{1,128}$/);
        expect(h.deps.flushPendingSettingsSave).toHaveBeenCalledTimes(1);
        expect(h.deps.teardownActiveChatUI).toHaveBeenCalledTimes(1);
        expect(h.deps.syncAfterLorebooksMutated).toHaveBeenCalledTimes(1);

        // Incremental local updates verified.
        expect(characters.map((c) => c.avatar)).toEqual(['Carol.png']);
        expect(groups[0].members).toEqual(['Carol.png']);
        expect(groups[0].disabled_members).toEqual([]);
        expect(settingsDoc.tag_map).toEqual({ 'Carol.png': ['npc'] });
        expect(settingsDoc.active_character).toBeUndefined();
        expect(h.accountStorage.getItem('AlertWI_Alice.png')).toBeNull();
        expect(h.accountStorage.getItem('AlertRegex_Alice.png')).toBeNull();
        expect(h.accountStorage.getItem('mediaWarningShown:Alice.png')).toBeNull();
        expect(fs.existsSync(imgPath)).toBe(false);

        // Events wait for commit, not emitted before undo expires.
        expect(h.deps.emitEvent).not.toHaveBeenCalled();
        expect(h.toastCallbacks).toHaveLength(1);

        // Undo restores via /api/trash/restore + /api/characters/get (ZERO /api/characters/all!).
        await h.toastCallbacks[0].onUndo();
        expect(h.networkLog.slice(2).map((r) => r.url)).toEqual([
            '/api/trash/restore',
            '/api/characters/get',
            '/api/characters/get',
        ]);
        expect(h.deps.flushPendingSettingsSave).toHaveBeenCalledTimes(2);
        expect(characters.map((c) => c.avatar)).toEqual(['Alice.png', 'Bob.png', 'Carol.png']);
        expect(groups[0].members).toEqual(['Carol.png', 'Alice.png']);
        expect(groups[0].disabled_members).toEqual(['Bob.png']);
        expect(settingsDoc.tag_map['Alice.png']).toEqual(['lead']);
        expect(settingsDoc.active_character).toBe('Alice.png');
        expect(h.accountStorage.getItem('AlertWI_Alice.png')).toBe('true');
        expect(h.accountStorage.getItem('AlertSkills_Alice.png')).toBe('true');
        expect(h.deps.selectCharacterById).toHaveBeenCalledWith(0, { skipSwitchGuard: true });
        expect(h.deps.printCharacters).toHaveBeenCalled();
        expect(fs.existsSync(imgPath)).toBe(true);

        // Re-delete Bob.png + test onCommit event ordering (CHAT_DELETED before CHARACTER_DELETED).
        h.toastCallbacks.length = 0;
        h.deps.promptBoundLorebooksDeletion.mockResolvedValueOnce(false);
        await chatRepo.save(
            harness.handle,
            'Bob',
            'bob-chat-1',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: {} },
            [{ name: 'Bob', mes: 'hi' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Bob',
            'bob-chat-2',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: {} },
            [{ name: 'Bob', mes: 'bye' }],
            null,
        );
        await executeDeleteCharactersFlow(h.deps, 'Bob.png', { deleteChats: true, mediaPrompt: false });
        expect(h.toastCallbacks).toHaveLength(1);
        h.events.length = 0;
        await h.toastCallbacks[0].onCommit();
        const emittedEvents = h.events.filter((e) => e[0] === 'event');
        expect(emittedEvents.map((e) => e[1])).toEqual([
            'chat_deleted',
            'chat_deleted',
            'chat_deleted',
            'characterDeleted',
        ]);
        expect(new Set(emittedEvents.slice(0, 3).map((e) => e[2]))).toEqual(new Set(['shared-atlas', 'bob-chat-1', 'bob-chat-2']));
        expect(emittedEvents[3][2].character.avatar).toBe('Bob.png');

        // Clicking undo after commit shows expired error toast clearly.
        await h.toastCallbacks[0].onUndo();
        expect(h.deps.toastr.error).toHaveBeenCalled();
    });

    test('shows clear error toasts on 409 world_in_use and 409 restore_collision without mutating characters list', async () => {
        const {
            executeDeleteCharactersFlow,
        } = await import('../public/scripts/character/delete-character-flow.js');

        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();
        await worldRepo.save(harness.handle, 'BoundShared', { entries: { 0: { uid: 0, key: ['k'], content: 'v' } } });
        seedCard(harness.dirs.characters, 'DeleteMe.png', {
            name: 'DeleteMe',
            world: 'BoundShared',
            characterBook: { name: 'BoundShared', entries: [] },
        });
        seedCard(harness.dirs.characters, 'Survivor.png', {
            name: 'Survivor',
            world: 'BoundShared',
        });
        await settingsRepo.save(harness.handle, { active_character: '' });

        const characters = [
            { avatar: 'DeleteMe.png', name: 'DeleteMe', data: { name: 'DeleteMe', extensions: { world: 'BoundShared' } } },
            { avatar: 'Survivor.png', name: 'Survivor', data: { name: 'Survivor', extensions: { world: 'BoundShared' } } },
        ];
        const h1 = createFlowDeps({
            characters,
            thisChid: 1, // Surviving card is selected; its index shifts cleanly if DeleteMe deleted later
            promptLorebooks: async () => true,
        });

        const rejected = await executeDeleteCharactersFlow(h1.deps, 'DeleteMe.png', { deleteChats: false, mediaPrompt: false });
        expect(rejected).toBe(false);
        expect(h1.deps.toastr.error).toHaveBeenCalledWith(expect.stringContaining('BoundShared'));
        expect(characters.map((c) => c.avatar)).toEqual(['DeleteMe.png', 'Survivor.png']);

        // Now delete without deleting BoundShared (user clicks No), keep Survivor open, verify index shift & 409 restore_collision handling.
        const h2 = createFlowDeps({
            characters,
            thisChid: 1,
            promptLorebooks: async () => false,
        });
        const deleted = await executeDeleteCharactersFlow(h2.deps, 'DeleteMe.png', { deleteChats: false, mediaPrompt: false });
        expect(deleted).toBe(true);
        // Active character Survivor.png stayed open without teardown, and this_chid shifted from 1 -> 0.
        expect(h2.deps.teardownActiveChatUI).not.toHaveBeenCalled();
        expect(h2.getState().currentChid).toBe(0);

        // Recreate DeleteMe.png during undo window to force a real 409 restore_collision.
        seedCard(harness.dirs.characters, 'DeleteMe.png', { name: 'ConflictReplacement' });
        await h2.toastCallbacks[0].onUndo();
        expect(h2.deps.toastr.error).toHaveBeenCalledWith(expect.stringContaining('DeleteMe.png'));
        expect(characters.map((c) => c.avatar)).toEqual(['Survivor.png']);
    });

    test('runs chat switch guard when deleting an active group member and skips guard for non-member', async () => {
        const {
            executeDeleteCharactersFlow,
        } = await import('../public/scripts/character/delete-character-flow.js');

        seedCard(harness.dirs.characters, 'Member.png', { name: 'Member' });
        seedCard(harness.dirs.characters, 'Outsider.png', { name: 'Outsider' });
        const settingsRepo = getSettingsRepo();
        const groupRepo = getGroupRepo();
        await settingsRepo.save(harness.handle, { active_character: '' });
        const activeGroup = {
            id: 'grp-active',
            name: 'Active Group',
            members: ['Member.png'],
            disabled_members: [],
            chats: ['chat-1'],
            chat_id: 'chat-1',
        };
        await groupRepo.save(harness.handle, 'grp-active', activeGroup);

        const characters = [
            { avatar: 'Member.png', name: 'Member', data: { name: 'Member' } },
            { avatar: 'Outsider.png', name: 'Outsider', data: { name: 'Outsider' } },
        ];
        const groups = [structuredClone(activeGroup)];

        // Non-member deleted while group chat is open -> guard does not block deletion
        const outsiderFlow = createFlowDeps({
            characters,
            groups,
            selectedGroup: 'grp-active',
            confirmChatSwitchGuard: jest.fn(async () => false),
            waitForChatSwitchAvailability: jest.fn(async () => false),
        });
        outsiderFlow.deps.getThisChid = () => undefined;
        const nonMemberDeleted = await executeDeleteCharactersFlow(outsiderFlow.deps, 'Outsider.png', {
            deleteChats: false,
            mediaPrompt: false,
        });
        expect(nonMemberDeleted).toBe(true);
        expect(outsiderFlow.deps.confirmChatSwitchGuard).not.toHaveBeenCalled();

        // Active group member deleted -> runs confirmChatSwitchGuard & waitForChatSwitchAvailability; cancel aborts delete
        const confirmGuard = jest.fn(async () => false);
        const waitAvailability = jest.fn(async () => true);
        const blockedMemberFlow = createFlowDeps({
            characters,
            groups,
            selectedGroup: 'grp-active',
            confirmChatSwitchGuard: confirmGuard,
            waitForChatSwitchAvailability: waitAvailability,
        });
        blockedMemberFlow.deps.getThisChid = () => undefined;
        const blocked = await executeDeleteCharactersFlow(blockedMemberFlow.deps, 'Member.png', {
            deleteChats: false,
            mediaPrompt: false,
        });
        expect(blocked).toBe(false);
        expect(confirmGuard).toHaveBeenCalledTimes(1);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Member.png'))).toBe(true);

        // When both guard checks pass, waitForChatSwitchAvailability runs and group member deletion proceeds
        // Even if this_chid was inspecting Member.png (chid 0) while in the group chat, it must NOT tear down the active group chat!
        const allowGuard = jest.fn(async () => true);
        const allowWait = jest.fn(async () => true);
        const allowedMemberFlow = createFlowDeps({
            characters,
            groups,
            selectedGroup: 'grp-active',
            confirmChatSwitchGuard: allowGuard,
            waitForChatSwitchAvailability: allowWait,
        });
        let inspectedChid = 0;
        const refreshActiveGroupMembers = jest.fn(async () => {});
        allowedMemberFlow.deps.getThisChid = () => inspectedChid;
        allowedMemberFlow.deps.setCharacterId = (next) => { inspectedChid = next; };
        allowedMemberFlow.deps.refreshActiveGroupMembers = refreshActiveGroupMembers;
        allowedMemberFlow.deps.accountStorage.setItem('AlertSkills_Member.png', 'true');

        const allowed = await executeDeleteCharactersFlow(allowedMemberFlow.deps, 'Member.png', {
            deleteChats: false,
            mediaPrompt: false,
        });
        expect(allowed).toBe(true);
        expect(allowGuard).toHaveBeenCalledTimes(1);
        expect(allowWait).toHaveBeenCalledTimes(1);
        expect(allowedMemberFlow.deps.teardownActiveChatUI).not.toHaveBeenCalled();
        expect(inspectedChid).toBeUndefined();
        expect(refreshActiveGroupMembers).toHaveBeenCalledWith('grp-active');
        expect(allowedMemberFlow.deps.accountStorage.getItem('AlertSkills_Member.png')).toBeNull();
    });

    test('onUndo does not hijack focus when user switched to another character or group during Undo window', async () => {
        const {
            executeDeleteCharactersFlow,
        } = await import('../public/scripts/character/delete-character-flow.js');

        const settingsRepo = getSettingsRepo();
        await settingsRepo.save(harness.handle, { active_character: '' });
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice' });
        seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob' });

        // Case A: User switches to Bob.png while Alice is in trash -> onUndo preserves Bob and updates shifted this_chid
        const charsA = [
            { avatar: 'Alice.png', name: 'Alice', data: { name: 'Alice' } },
            { avatar: 'Bob.png', name: 'Bob', data: { name: 'Bob' } },
        ];
        let activeChid = 0;
        const hA = createFlowDeps({
            characters: charsA,
            thisChid: 0,
        });
        hA.deps.getThisChid = () => activeChid;
        hA.deps.setCharacterId = jest.fn((v) => { activeChid = v; });
        hA.deps.teardownActiveChatUI = jest.fn(async () => { activeChid = undefined; });

        expect(await executeDeleteCharactersFlow(hA.deps, 'Alice.png', { deleteChats: false, mediaPrompt: false })).toBe(true);
        // Simulate user clicking Bob.png (now at index 0) during Undo window
        activeChid = 0;
        hA.deps.setCharacterId.mockClear();

        await hA.toastCallbacks[0].onUndo();
        expect(hA.deps.selectCharacterById).not.toHaveBeenCalled();
        expect(charsA.map((c) => c.avatar)).toEqual(['Alice.png', 'Bob.png']);
        expect(hA.deps.setCharacterId).toHaveBeenCalledWith(1);
        expect(activeChid).toBe(1);

        // Case B: User switches to a group chat during Undo window -> onUndo does not hijack focus back to restored character
        seedCard(harness.dirs.characters, 'Carol.png', { name: 'Carol' });
        const charsB = [
            { avatar: 'Carol.png', name: 'Carol', data: { name: 'Carol' } },
        ];
        let currentGroup = null;
        let chidB = 0;
        const hB = createFlowDeps({
            characters: charsB,
            thisChid: 0,
        });
        hB.deps.getThisChid = () => chidB;
        hB.deps.getSelectedGroup = () => currentGroup;
        hB.deps.teardownActiveChatUI = jest.fn(async () => { chidB = undefined; });

        expect(await executeDeleteCharactersFlow(hB.deps, 'Carol.png', { deleteChats: false, mediaPrompt: false })).toBe(true);
        currentGroup = 'grp-switched';

        await hB.toastCallbacks[0].onUndo();
        expect(hB.deps.selectCharacterById).not.toHaveBeenCalled();
        expect(charsB.map((c) => c.avatar)).toEqual(['Carol.png']);
        expect(chidB).toBeUndefined();
    });

    test('aborts deletion with toastr.error when media candidate lookup fails and logs non-404 trash commit errors', async () => {
        const {
            executeDeleteCharactersFlow,
        } = await import('../public/scripts/character/delete-character-flow.js');

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice' });
        const characters = [{ avatar: 'Alice.png', name: 'Alice', data: { name: 'Alice' } }];
        const failedLookup = createFlowDeps({
            characters,
            onMediaCandidates: async () => {
                throw new Error('deletion-candidates failed: 502');
            },
        });

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const ok = await executeDeleteCharactersFlow(failedLookup.deps, 'Alice.png', {
                deleteChats: true,
                mediaPrompt: true,
            });
            expect(ok).toBe(false);
            expect(characters).toHaveLength(1);
            expect(failedLookup.deps.toastr.error).toHaveBeenCalledWith(
                expect.stringContaining('deletion-candidates failed: 502'),
            );
            expect(failedLookup.networkLog.some((r) => r.url.includes('/delete-batch'))).toBe(false);

            // Non-404 trash commit error logs console.error with HTTP status; 404 is ignored quietly
            let commitStatus = 500;
            const commitFlow = createFlowDeps({ characters });
            const baseFetch = commitFlow.deps.fetch;
            commitFlow.deps.fetch = async (url, init) => {
                if (String(url).includes('/api/trash/commit')) {
                    return {
                        ok: false,
                        status: commitStatus,
                        statusText: commitStatus === 404 ? 'Not Found' : 'Internal Server Error',
                        text: async () => JSON.stringify({
                            code: commitStatus === 404 ? 'trash_not_found' : 'commit_boom',
                            message: commitStatus === 404 ? 'Expired' : 'Disk write error',
                        }),
                    };
                }
                return await baseFetch(url, init);
            };

            expect(await executeDeleteCharactersFlow(commitFlow.deps, 'Alice.png', {
                deleteChats: false,
                mediaPrompt: false,
            })).toBe(true);

            errSpy.mockClear();
            await commitFlow.toastCallbacks[0].onCommit();
            expect(errSpy).toHaveBeenCalledWith(
                expect.stringMatching(/HTTP 500.*Disk write error/),
                expect.any(Error),
            );

            errSpy.mockClear();
            commitStatus = 404;
            await commitFlow.toastCallbacks[0].onCommit();
            expect(errSpy).not.toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
        }
    });
});

