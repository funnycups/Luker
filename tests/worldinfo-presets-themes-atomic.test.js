import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as worldinfoRouter } from '../src/endpoints/worldinfo.js';
import { router as presetsRouter } from '../src/endpoints/presets.js';
import { router as themesRouter } from '../src/endpoints/themes.js';
import { router as trashRouter } from '../src/endpoints/trash.js';
import { getCharacter, mergeCharacterAttributes } from '../src/characters/service.js';
import { diskCache } from '../src/characters/cache.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { setSkillMemoryIndexInvalidator } from '../src/skills/index-invalidation.js';
import {
    getChatRepo,
    getNamedDocRepo,
    getPresetRepo,
    getSettingsRepo,
    getWorldInfoRepo,
    setReadOnly,
} from '../src/storage/index.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';
import { resolveUserTrashRoot } from '../src/trash/service.js';
import {
    createLiveSettingsDeltaController,
    createSettingsSaveCoordinator,
    createSettingsSnapshotStore,
} from '../public/scripts/lib/settings-save-coordinator.js';
import { applyCommittedSnapshotOperations } from '../public/scripts/util/fast-json-patch.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function seedCard(charsDir, avatarFile, { name, world = '' } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const data = {
        name,
        description: `Card for ${name}`,
        extensions: world ? { world } : {},
    };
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

function seedPresetSkill(userRoot, presetName, skillName = 'helper-skill') {
    const skillDir = path.join(userRoot, 'skills', 'preset', presetName, skillName);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        `---\nname: ${skillName}\ndescription: "Skill for ${presetName}"\n---\n\nBody\n`,
        'utf8',
    );
    return path.join(userRoot, 'skills', 'preset', presetName);
}

afterAll(() => {
    diskCache.dispose();
});

describe.each(ENDPOINT_HARNESSES)('atomic worldinfo, presets, and themes lifecycle on $name', ({ mode }) => {
    let harness;
    let idempotency;
    let invalidatedHandles;
    let previousInvalidator;

    function ownerObj() {
        return {
            handle: harness.handle,
            directories: harness.dirs,
        };
    }

    beforeEach(async () => {
        idempotency = createIdempotencyMiddleware();
        invalidatedHandles = [];
        previousInvalidator = setSkillMemoryIndexInvalidator((handle) => {
            invalidatedHandles.push(handle);
        });
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/worldinfo', worldinfoRouter);
                app.use('/api/presets', presetsRouter);
                app.use('/api/themes', themesRouter);
                app.use('/api/trash', trashRouter);
                app.use(storageErrorHandler);
            },
        });
    });

    afterEach(() => {
        setReadOnly(false);
        setSkillMemoryIndexInvalidator(previousInvalidator);
        idempotency?.dispose();
        jest.restoreAllMocks();
    });

    describe('WorldInfo atomic rename & delete-batch', () => {
        test('POST /api/worldinfo/rename updates world book, bound PNGs, SettingsRepo bindings, and activeChat, with opt-out for PNGs', async () => {
            const owner = ownerObj();
            const worldRepo = getWorldInfoRepo();
            const settingsRepo = getSettingsRepo();
            const chatRepo = getChatRepo();

            seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', world: 'OldWorld' });
            seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob', world: 'OtherWorld' });

            const oldBook = {
                entries: {
                    0: { uid: 0, key: ['dragon'], content: 'Old lore content' },
                },
            };
            await worldRepo.save(harness.handle, 'OldWorld', oldBook);

            await settingsRepo.save(harness.handle, {
                world_info_settings: {
                    world_info: {
                        charLore: [
                            { name: 'Alice.png', extraBooks: ['OldWorld', 'OtherWorld'] },
                            { name: 'Bob.png', extraBooks: ['OtherWorld'] },
                        ],
                        globalSelect: ['OldWorld', 'OtherWorld'],
                        pinnedWorlds: ['OldWorld'],
                    },
                },
                power_user: {
                    persona_description_lorebook: 'OldWorld',
                    persona_descriptions: {
                        'p1.png': { description: 'Hero', lorebook: 'OldWorld' },
                        'p2.png': { description: 'Sidekick', lorebook: 'OtherWorld' },
                    },
                },
            });

            await chatRepo.save(
                harness.handle,
                'Alice',
                'chat-1',
                {
                    user_name: 'User',
                    character_name: 'Alice',
                    chat_metadata: { world_info: 'OldWorld' },
                },
                [],
                null,
                { isGroup: false },
            );

            const res = await request(harness.server)
                .post('/api/worldinfo/rename')
                .set('X-Idempotency-Key', 'wi-rename-1')
                .send({
                    oldName: 'OldWorld',
                    newName: 'NewWorld',
                    updateBoundCharacters: true,
                    activeChat: {
                        isGroup: false,
                        avatarUrl: 'Alice.png',
                        chatFile: 'chat-1.jsonl',
                    },
                })
                .expect(200);

            expect(res.body.ok).toBe(true);
            expect(res.body.oldName).toBe('OldWorld');
            expect(res.body.newName).toBe('NewWorld');
            expect(res.body.updatedAvatars).toEqual(['Alice.png']);
            expect(res.body.updatedActiveChat).toBe(true);
            expect(res.body.settingsDelta.operations.length).toBeGreaterThan(0);

            // Idempotent replay returns identical body
            const replay = await request(harness.server)
                .post('/api/worldinfo/rename')
                .set('X-Idempotency-Key', 'wi-rename-1')
                .send({
                    oldName: 'OldWorld',
                    newName: 'NewWorld',
                    updateBoundCharacters: true,
                    activeChat: {
                        isGroup: false,
                        avatarUrl: 'Alice.png',
                        chatFile: 'chat-1.jsonl',
                    },
                })
                .expect(200);
            expect(replay.body).toEqual(res.body);

            expect(await worldRepo.exists(harness.handle, 'OldWorld')).toBe(false);
            expect(await worldRepo.get(harness.handle, 'NewWorld')).toEqual(oldBook);

            const alice = await getCharacter(owner, 'Alice.png');
            const bob = await getCharacter(owner, 'Bob.png');
            expect(alice.data.extensions.world).toBe('NewWorld');
            expect(bob.data.extensions.world).toBe('OtherWorld');

            const updatedChat = await chatRepo.get(harness.handle, 'Alice', 'chat-1', { isGroup: false });
            expect(updatedChat.header.chat_metadata.world_info).toBe('NewWorld');

            const nextSettings = await settingsRepo.get(harness.handle);
            expect(nextSettings.world_info_settings.world_info.charLore[0].extraBooks).toEqual(['NewWorld', 'OtherWorld']);
            expect(nextSettings.world_info_settings.world_info.globalSelect).toEqual(['NewWorld', 'OtherWorld']);
            expect(nextSettings.world_info_settings.world_info.pinnedWorlds).toEqual(['NewWorld']);
            expect(nextSettings.power_user.persona_description_lorebook).toBe('NewWorld');
            expect(nextSettings.power_user.persona_descriptions['p1.png'].lorebook).toBe('NewWorld');
            expect(nextSettings.power_user.persona_descriptions['p2.png'].lorebook).toBe('OtherWorld');

            // Rename again with updateBoundCharacters: false leaves Alice.png pointing to NewWorld
            const resNoChar = await request(harness.server)
                .post('/api/worldinfo/rename')
                .set('X-Idempotency-Key', 'wi-rename-2')
                .send({
                    oldName: 'NewWorld',
                    newName: 'FinalWorld',
                    updateBoundCharacters: false,
                })
                .expect(200);

            expect(resNoChar.body.updatedAvatars).toEqual([]);
            expect(resNoChar.body.updatedActiveChat).toBe(false);
            const aliceAfterOptOut = await getCharacter(owner, 'Alice.png');
            expect(aliceAfterOptOut.data.extensions.world).toBe('NewWorld');
            expect(await worldRepo.exists(harness.handle, 'FinalWorld')).toBe(true);
            expect(await worldRepo.exists(harness.handle, 'NewWorld')).toBe(false);
        });

        test('POST /api/worldinfo/rename rolls back LIFO on mid-operation failure', async () => {
            const owner = ownerObj();
            const worldRepo = getWorldInfoRepo();
            const settingsRepo = getSettingsRepo();

            seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', world: 'SourceBook' });
            const doc = { entries: { 0: { uid: 0, key: ['a'], content: 'alpha' } } };
            await worldRepo.save(harness.handle, 'SourceBook', doc);
            await settingsRepo.save(harness.handle, {
                world_info_settings: {
                    world_info: {
                        globalSelect: ['SourceBook'],
                    },
                },
            });

            jest.spyOn(settingsRepo, 'patch').mockRejectedValueOnce(new Error('Injected settings patch failure'));

            await request(harness.server)
                .post('/api/worldinfo/rename')
                .send({ oldName: 'SourceBook', newName: 'TargetBook', updateBoundCharacters: true })
                .expect(500);

            expect(await worldRepo.get(harness.handle, 'SourceBook')).toEqual(doc);
            expect(await worldRepo.exists(harness.handle, 'TargetBook')).toBe(false);
            const alice = await getCharacter(owner, 'Alice.png');
            expect(alice.data.extensions.world).toBe('SourceBook');
        });

        test('POST /api/worldinfo/rename re-locks and updates characters bound concurrently after pre-lock scan, and returns 409 on unbounded binding churn', async () => {
            const owner = ownerObj();
            const worldRepo = getWorldInfoRepo();

            seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', world: 'PreLockBook' });
            seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob' });
            await worldRepo.save(harness.handle, 'PreLockBook', {
                entries: { 0: { uid: 0, key: ['k'], content: 'prelock' } },
            });

            // Simulate Bob.png binding to PreLockBook after the pre-lock scan completes and before mutation begins.
            const origRead = worldRepo.read.bind(worldRepo);
            let readCount = 0;
            const readSpy = jest.spyOn(worldRepo, 'read').mockImplementation(async (...args) => {
                readCount += 1;
                if (readCount === 2) {
                    await mergeCharacterAttributes(owner, {
                        update: { avatar: 'Bob.png', data: { extensions: { world: 'PreLockBook' } } },
                        syncGate: false,
                    });
                }
                return await origRead(...args);
            });

            const res = await request(harness.server)
                .post('/api/worldinfo/rename')
                .send({ oldName: 'PreLockBook', newName: 'PostLockBook', updateBoundCharacters: true })
                .expect(200);

            expect(readSpy).toHaveBeenCalled();
            expect(res.body.updatedAvatars).toEqual(['Alice.png', 'Bob.png']);
            expect((await getCharacter(owner, 'Alice.png')).data.extensions.world).toBe('PostLockBook');
            expect((await getCharacter(owner, 'Bob.png')).data.extensions.world).toBe('PostLockBook');
            expect(await worldRepo.exists(harness.handle, 'PreLockBook')).toBe(false);
            expect(await worldRepo.exists(harness.handle, 'PostLockBook')).toBe(true);

            // Continuous concurrent bindings on every retry return 409 Conflict instead of infinite looping, with zero partial mutation.
            readSpy.mockRestore();
            let churnSeq = 0;
            await worldRepo.save(harness.handle, 'ChurnBook', {
                entries: { 0: { uid: 0, key: ['c'], content: 'churn' } },
            });
            const churnRead = jest.spyOn(worldRepo, 'read').mockImplementation(async (...args) => {
                const targetName = args[1];
                if (targetName === 'ChurnBook' && churnSeq > 0) {
                    const racer = `Racer${churnSeq}.png`;
                    seedCard(harness.dirs.characters, racer, { name: `Racer${churnSeq}`, world: 'ChurnBook' });
                }
                churnSeq += 1;
                return await origRead(...args);
            });

            const conflictRes = await request(harness.server)
                .post('/api/worldinfo/rename')
                .send({ oldName: 'ChurnBook', newName: 'ChurnRenamed', updateBoundCharacters: true })
                .expect(409);

            churnRead.mockRestore();
            expect(conflictRes.body.code).toBeTruthy();
            expect(await worldRepo.exists(harness.handle, 'ChurnBook')).toBe(true);
            expect(await worldRepo.exists(harness.handle, 'ChurnRenamed')).toBe(false);
        });

        test('POST /api/worldinfo/delete-batch enforces onlyIfUnbound, trashes books + settings/Persona bindings, and restores cleanly', async () => {
            const worldRepo = getWorldInfoRepo();
            const settingsRepo = getSettingsRepo();

            seedCard(harness.dirs.characters, 'BoundCard.png', { name: 'BoundCard', world: 'BoundWorld' });
            const bookA = { entries: { 0: { uid: 0, key: ['a'], content: 'A' } } };
            const bookB = { entries: { 0: { uid: 0, key: ['b'], content: 'B' } } };
            await worldRepo.save(harness.handle, 'BoundWorld', bookA);
            await worldRepo.save(harness.handle, 'FreeWorld', bookB);
            await worldRepo.save(harness.handle, 'SurvivorWorld', { entries: {} });

            await settingsRepo.save(harness.handle, {
                world_info_settings: {
                    world_info: {
                        charLore: [
                            { name: 'BoundCard.png', extraBooks: ['BoundWorld', 'SurvivorWorld'] },
                            { name: 'SoloChar.png', extraBooks: ['FreeWorld'] },
                        ],
                        globalSelect: ['BoundWorld', 'FreeWorld', 'SurvivorWorld'],
                        pinnedWorlds: ['FreeWorld', 'SurvivorWorld'],
                    },
                },
                power_user: {
                    persona_description_lorebook: 'BoundWorld',
                    persona_descriptions: {
                        'me.png': { description: 'Me', lorebook: 'FreeWorld' },
                    },
                },
            });

            // onlyIfUnbound: true rejects bound book with 409 world_in_use
            const blocked = await request(harness.server)
                .post('/api/worldinfo/delete-batch')
                .send({ names: ['BoundWorld', 'FreeWorld'], onlyIfUnbound: true })
                .expect(409);
            expect(blocked.body.code).toBe('world_in_use');
            expect(await worldRepo.exists(harness.handle, 'BoundWorld')).toBe(true);
            expect(await worldRepo.exists(harness.handle, 'FreeWorld')).toBe(true);

            // Batch delete without onlyIfUnbound succeeds with trash token
            const delRes = await request(harness.server)
                .post('/api/worldinfo/delete-batch')
                .set('X-Idempotency-Key', 'wi-del-1')
                .send({ names: ['BoundWorld', 'FreeWorld'], undoable: true })
                .expect(200);

            expect(delRes.body.ok).toBe(true);
            expect(typeof delRes.body.undoToken).toBe('string');
            expect(delRes.body.deleted).toEqual(['BoundWorld', 'FreeWorld']);
            expect(delRes.body.failed).toEqual([]);
            expect(delRes.body.settingsDelta.operations.length).toBeGreaterThan(0);

            expect(await worldRepo.exists(harness.handle, 'BoundWorld')).toBe(false);
            expect(await worldRepo.exists(harness.handle, 'FreeWorld')).toBe(false);

            const afterDelete = await settingsRepo.get(harness.handle);
            expect(afterDelete.world_info_settings.world_info.charLore).toEqual([
                { name: 'BoundCard.png', extraBooks: ['SurvivorWorld'] },
            ]);
            expect(afterDelete.world_info_settings.world_info.globalSelect).toEqual(['SurvivorWorld']);
            expect(afterDelete.world_info_settings.world_info.pinnedWorlds).toEqual(['SurvivorWorld']);
            expect(afterDelete.power_user.persona_description_lorebook).toBe('');
            expect(afterDelete.power_user.persona_descriptions['me.png'].lorebook).toBe('');

            // Restore via POST /api/trash/restore
            const restoreRes = await request(harness.server)
                .post('/api/trash/restore')
                .set('X-Idempotency-Key', 'wi-restore-1')
                .send({ tokenId: delRes.body.undoToken })
                .expect(200);

            expect(restoreRes.body.ok).toBe(true);
            expect(restoreRes.body.kind).toBe('world_info');
            expect(restoreRes.body.settingsDelta.operations.length).toBeGreaterThan(0);

            expect(await worldRepo.get(harness.handle, 'BoundWorld')).toEqual(bookA);
            expect(await worldRepo.get(harness.handle, 'FreeWorld')).toEqual(bookB);

            const afterRestore = await settingsRepo.get(harness.handle);
            expect(afterRestore.world_info_settings.world_info.globalSelect).toEqual(
                expect.arrayContaining(['BoundWorld', 'FreeWorld', 'SurvivorWorld']),
            );
            expect(afterRestore.world_info_settings.world_info.pinnedWorlds).toEqual(
                expect.arrayContaining(['FreeWorld', 'SurvivorWorld']),
            );
            const restoredBoundCharLore = afterRestore.world_info_settings.world_info.charLore.find(
                (entry) => entry.name === 'BoundCard.png',
            );
            expect(restoredBoundCharLore.extraBooks).toEqual(expect.arrayContaining(['SurvivorWorld', 'BoundWorld']));
            const restoredSoloCharLore = afterRestore.world_info_settings.world_info.charLore.find(
                (entry) => entry.name === 'SoloChar.png',
            );
            expect(restoredSoloCharLore.extraBooks).toEqual(['FreeWorld']);
            expect(afterRestore.power_user.persona_description_lorebook).toBe('BoundWorld');
            expect(afterRestore.power_user.persona_descriptions['me.png'].lorebook).toBe('FreeWorld');

            // Commit a subsequent non-restored delete permanently removes trash entry
            const delRes2 = await request(harness.server)
                .post('/api/worldinfo/delete-batch')
                .send({ names: ['FreeWorld'], undoable: true })
                .expect(200);
            const trashDir = path.join(resolveUserTrashRoot(ownerObj()), delRes2.body.undoToken);
            expect(fs.existsSync(trashDir)).toBe(true);

            await request(harness.server)
                .post('/api/trash/commit')
                .send({ tokenId: delRes2.body.undoToken })
                .expect(200);
            expect(fs.existsSync(trashDir)).toBe(false);
        });
    });

    describe('Presets atomic rename, delete-batch & legacy delete', () => {
        test('POST /api/presets/rename copies preset, renames sidecars, moves unshared skills, updates SettingsRepo, and rolls back on failure', async () => {
            const presetRepo = getPresetRepo();
            const settingsRepo = getSettingsRepo();

            const presetDoc = { temperature: 0.75, extensions: { custom: { flag: true } } };
            await presetRepo.save(harness.handle, 'openai', 'Alpha', presetDoc);
            await presetRepo.setState(harness.handle, 'openai', 'Alpha', 'history', { turn: 3 });
            const oldSkillDir = seedPresetSkill(harness.dirs.root, 'Alpha', 'alpha-skill');

            await settingsRepo.save(harness.handle, {
                oai_settings: {
                    preset_settings_openai: 'Alpha',
                    global_preset_settings_openai: 'Alpha',
                },
                power_user: {
                    preset_groups: {
                        openai: [{ id: 'pg-1', name: 'Favorites', presets: ['Alpha', 'Other'] }],
                    },
                },
            });

            const res = await request(harness.server)
                .post('/api/presets/rename')
                .set('X-Idempotency-Key', 'preset-rename-1')
                .send({ apiId: 'openai', oldName: 'Alpha', newName: 'Beta' })
                .expect(200);

            expect(res.body.ok).toBe(true);
            expect(res.body.oldName).toBe('Alpha');
            expect(res.body.newName).toBe('Beta');
            expect(res.body.renamedStates).toBe(1);
            expect(res.body.movedSkills).toBe(true);
            expect(res.body.settingsDelta.operations.length).toBeGreaterThan(0);

            expect(await presetRepo.exists(harness.handle, 'openai', 'Alpha')).toBe(false);
            expect(await presetRepo.get(harness.handle, 'openai', 'Beta')).toEqual(presetDoc);
            expect(await presetRepo.getState(harness.handle, 'openai', 'Beta', 'history')).toEqual({ turn: 3 });
            expect(await presetRepo.listStateNamespaces(harness.handle, 'openai', 'Alpha')).toEqual([]);
            expect(fs.existsSync(oldSkillDir)).toBe(false);
            expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'preset', 'Beta', 'alpha-skill', 'SKILL.md'))).toBe(true);
            expect(invalidatedHandles).toContain(harness.handle);

            const settings = await settingsRepo.get(harness.handle);
            expect(settings.oai_settings.preset_settings_openai).toBe('Beta');
            expect(settings.oai_settings.global_preset_settings_openai).toBe('Beta');
            expect(settings.power_user.preset_groups.openai[0].presets).toEqual(['Beta', 'Other']);

            // Shared skill across another distinct dirKey ('novel') must NOT move skills/preset/<name>
            await presetRepo.save(harness.handle, 'novel', 'Beta', { temperature: 1.0 });
            invalidatedHandles = [];

            const sharedRenameRes = await request(harness.server)
                .post('/api/presets/rename')
                .send({ apiId: 'openai', oldName: 'Beta', newName: 'Gamma' })
                .expect(200);

            expect(sharedRenameRes.body.movedSkills).toBe(false);
            expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'preset', 'Beta', 'alpha-skill', 'SKILL.md'))).toBe(true);
            expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'preset', 'Gamma'))).toBe(false);
            expect(invalidatedHandles).toEqual([]);

            // Mid-operation failure triggers LIFO rollback
            await presetRepo.delete(harness.handle, 'novel', 'Beta');
            await presetRepo.save(harness.handle, 'openai', 'Gamma', presetDoc);
            await presetRepo.setState(harness.handle, 'openai', 'Gamma', 'notes', { kept: true });
            seedPresetSkill(harness.dirs.root, 'Gamma', 'gamma-skill');
            jest.spyOn(settingsRepo, 'patch').mockRejectedValueOnce(new Error('Simulated preset settings patch error'));

            await request(harness.server)
                .post('/api/presets/rename')
                .send({ apiId: 'openai', oldName: 'Gamma', newName: 'Delta' })
                .expect(500);

            expect(await presetRepo.exists(harness.handle, 'openai', 'Gamma')).toBe(true);
            expect(await presetRepo.exists(harness.handle, 'openai', 'Delta')).toBe(false);
            expect(await presetRepo.getState(harness.handle, 'openai', 'Gamma', 'notes')).toEqual({ kept: true });
            expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'preset', 'Gamma', 'gamma-skill', 'SKILL.md'))).toBe(true);
            expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'preset', 'Delta'))).toBe(false);
        });

        test('POST /api/presets/delete-batch respects cross-dirKey skill sharing and kobold/koboldhorde shared dirKey, and restores via /api/trash/restore', async () => {
            const presetRepo = getPresetRepo();
            const settingsRepo = getSettingsRepo();

            await presetRepo.save(harness.handle, 'openai', 'UnsharedPreset', { temperature: 0.5 });
            await presetRepo.setState(harness.handle, 'openai', 'UnsharedPreset', 'state1', { v: 1 });
            await presetRepo.save(harness.handle, 'openai', 'SharedPreset', { temperature: 0.8 });
            await presetRepo.save(harness.handle, 'novel', 'SharedPreset', { temperature: 1.2 });

            const unsharedSkillDir = seedPresetSkill(harness.dirs.root, 'UnsharedPreset', 'unshared-skill');
            const sharedSkillDir = seedPresetSkill(harness.dirs.root, 'SharedPreset', 'shared-skill');

            // kobold & koboldhorde share dirKey koboldAI_Settings; deleting via kobold must still trash the skill dir!
            await presetRepo.save(harness.handle, 'kobold', 'KoboldOnly', { temp: 0.9 });
            const koboldSkillDir = seedPresetSkill(harness.dirs.root, 'KoboldOnly', 'kobold-skill');

            await settingsRepo.save(harness.handle, {
                oai_settings: {
                    preset_settings_openai: 'UnsharedPreset',
                    global_preset_settings_openai: 'UnsharedPreset',
                },
                power_user: {
                    preset_groups: {
                        openai: [{ id: 'pg-1', name: 'Main', presets: ['UnsharedPreset', 'SharedPreset', 'Keep'] }],
                    },
                },
            });

            const delOaiRes = await request(harness.server)
                .post('/api/presets/delete-batch')
                .set('X-Idempotency-Key', 'preset-del-1')
                .send({ apiId: 'openai', names: ['UnsharedPreset', 'SharedPreset'], undoable: true })
                .expect(200);

            expect(delOaiRes.body.ok).toBe(true);
            expect(typeof delOaiRes.body.undoToken).toBe('string');
            expect(delOaiRes.body.deleted).toEqual(['UnsharedPreset', 'SharedPreset']);
            expect(await presetRepo.exists(harness.handle, 'openai', 'UnsharedPreset')).toBe(false);
            expect(await presetRepo.exists(harness.handle, 'openai', 'SharedPreset')).toBe(false);
            expect(await presetRepo.listStateNamespaces(harness.handle, 'openai', 'UnsharedPreset')).toEqual([]);
            expect(fs.existsSync(unsharedSkillDir)).toBe(false);
            // Shared across distinct dirKeys (openai + novel) -> skill remains!
            expect(fs.existsSync(path.join(sharedSkillDir, 'shared-skill', 'SKILL.md'))).toBe(true);
            expect(invalidatedHandles).toContain(harness.handle);

            const afterDeleteSettings = await settingsRepo.get(harness.handle);
            expect(afterDeleteSettings.power_user.preset_groups.openai[0].presets).toEqual(['Keep']);
            expect(afterDeleteSettings.oai_settings.preset_settings_openai).toBe('');
            expect(afterDeleteSettings.oai_settings.global_preset_settings_openai).toBe('');

            // Delete kobold preset -> koboldhorde shares same dirKey so skill IS trashed
            const delKoboldRes = await request(harness.server)
                .post('/api/presets/delete-batch')
                .send({ apiId: 'kobold', names: ['KoboldOnly'], undoable: true })
                .expect(200);
            expect(delKoboldRes.body.deleted).toEqual(['KoboldOnly']);
            expect(fs.existsSync(koboldSkillDir)).toBe(false);

            // Restore OpenAI batch
            invalidatedHandles = [];
            const restoreRes = await request(harness.server)
                .post('/api/trash/restore')
                .set('X-Idempotency-Key', 'preset-restore-1')
                .send({ tokenId: delOaiRes.body.undoToken })
                .expect(200);

            expect(restoreRes.body.ok).toBe(true);
            expect(restoreRes.body.kind).toBe('preset');
            expect(await presetRepo.get(harness.handle, 'openai', 'UnsharedPreset')).toEqual({ temperature: 0.5 });
            expect(await presetRepo.getState(harness.handle, 'openai', 'UnsharedPreset', 'state1')).toEqual({ v: 1 });
            expect(await presetRepo.get(harness.handle, 'openai', 'SharedPreset')).toEqual({ temperature: 0.8 });
            expect(fs.existsSync(path.join(unsharedSkillDir, 'unshared-skill', 'SKILL.md'))).toBe(true);
            expect(invalidatedHandles).toContain(harness.handle);

            const afterRestoreSettings = await settingsRepo.get(harness.handle);
            expect(afterRestoreSettings.power_user.preset_groups.openai[0].presets).toEqual(
                expect.arrayContaining(['Keep', 'UnsharedPreset', 'SharedPreset']),
            );
            expect(afterRestoreSettings.oai_settings.preset_settings_openai).toBe('UnsharedPreset');
            expect(afterRestoreSettings.oai_settings.global_preset_settings_openai).toBe('UnsharedPreset');
        });

        test('legacy POST /api/presets/delete cleans unshared skills and leaves cross-dirKey shared skills intact', async () => {
            const presetRepo = getPresetRepo();

            await presetRepo.save(harness.handle, 'openai', 'LegacySolo', { temperature: 0.6 });
            const soloSkillDir = seedPresetSkill(harness.dirs.root, 'LegacySolo', 'solo-skill');

            await presetRepo.save(harness.handle, 'openai', 'LegacyShared', { temperature: 0.7 });
            await presetRepo.save(harness.handle, 'instruct', 'LegacyShared', { name: 'LegacyShared', input_sequence: 'User:' });
            const sharedSkillDir = seedPresetSkill(harness.dirs.root, 'LegacyShared', 'shared-skill');

            await request(harness.server)
                .post('/api/presets/delete')
                .send({ apiId: 'openai', name: 'LegacySolo' })
                .expect(200);
            expect(fs.existsSync(soloSkillDir)).toBe(false);
            expect(invalidatedHandles).toContain(harness.handle);

            invalidatedHandles = [];
            await request(harness.server)
                .post('/api/presets/delete')
                .send({ apiId: 'openai', name: 'LegacyShared' })
                .expect(200);
            expect(fs.existsSync(path.join(sharedSkillDir, 'shared-skill', 'SKILL.md'))).toBe(true);
            expect(invalidatedHandles).toEqual([]);

            await request(harness.server)
                .post('/api/presets/delete')
                .send({ apiId: 'openai', name: 'DoesNotExist' })
                .expect(404);
        });
    });

    describe('Themes atomic delete-batch', () => {
        test('POST /api/themes/delete-batch rejects built-in themes with 403, trashes user themes + theme_overrides, and restores cleanly', async () => {
            const namedDocRepo = getNamedDocRepo();
            const settingsRepo = getSettingsRepo();

            const themeA = { name: 'Harbor Dusk', main_text_color: '#eee', custom_css: '/* harbor */' };
            const themeB = { name: 'Paper Fog', main_text_color: '#111', custom_css: '/* paper */' };
            await namedDocRepo.save(harness.handle, 'themes', 'Harbor Dusk', themeA);
            await namedDocRepo.save(harness.handle, 'themes', 'Paper Fog', themeB);

            await settingsRepo.save(harness.handle, {
                power_user: {
                    theme: 'Lens',
                    theme_overrides: {
                        'Harbor Dusk': { ui_font: { preset: 'sys-serif' } },
                        'Paper Fog': { palette: 'mist' },
                        'KeepMe': { palette: 'ink' },
                    },
                },
            });

            // Built-in theme ('Lens') must be rejected with 403 without mutating user themes
            const builtinRes = await request(harness.server)
                .post('/api/themes/delete-batch')
                .send({ names: ['Harbor Dusk', 'Lens'] })
                .expect(403);
            expect(builtinRes.body.code).toBe('builtin_theme_readonly');
            expect((await namedDocRepo.read(harness.handle, 'themes', 'Harbor Dusk')).exists).toBe(true);

            // Delete user themes
            const delRes = await request(harness.server)
                .post('/api/themes/delete-batch')
                .set('X-Idempotency-Key', 'theme-del-1')
                .send({ names: ['Harbor Dusk', 'Paper Fog'], undoable: true })
                .expect(200);

            expect(delRes.body.ok).toBe(true);
            expect(typeof delRes.body.undoToken).toBe('string');
            expect(delRes.body.deleted).toEqual(['Harbor Dusk', 'Paper Fog']);
            expect(delRes.body.failed).toEqual([]);
            expect(delRes.body.settingsDelta.operations.length).toBeGreaterThan(0);

            expect((await namedDocRepo.read(harness.handle, 'themes', 'Harbor Dusk')).exists).toBe(false);
            expect((await namedDocRepo.read(harness.handle, 'themes', 'Paper Fog')).exists).toBe(false);
            const afterDelete = await settingsRepo.get(harness.handle);
            expect(afterDelete.power_user.theme_overrides).toEqual({
                KeepMe: { palette: 'ink' },
            });

            // Restore via POST /api/trash/restore
            const restoreRes = await request(harness.server)
                .post('/api/trash/restore')
                .set('X-Idempotency-Key', 'theme-restore-1')
                .send({ tokenId: delRes.body.undoToken })
                .expect(200);

            expect(restoreRes.body.ok).toBe(true);
            expect(restoreRes.body.kind).toBe('theme');
            expect(restoreRes.body.settingsDelta.operations.length).toBeGreaterThan(0);

            expect((await namedDocRepo.read(harness.handle, 'themes', 'Harbor Dusk')).value).toEqual(themeA);
            expect((await namedDocRepo.read(harness.handle, 'themes', 'Paper Fog')).value).toEqual(themeB);
            const afterRestore = await settingsRepo.get(harness.handle);
            expect(afterRestore.power_user.theme_overrides).toEqual({
                KeepMe: { palette: 'ink' },
                'Harbor Dusk': { ui_font: { preset: 'sys-serif' } },
                'Paper Fog': { palette: 'mist' },
            });
        });

        test('POST /api/themes/delete-batch keeps builtin:<name> collision overrides untouched and skips trash when undoable=false', async () => {
            const namedDocRepo = getNamedDocRepo();
            const settingsRepo = getSettingsRepo();

            await namedDocRepo.save(harness.handle, 'themes', 'Lens', { name: 'Lens', custom_css: '/* user lens */' });
            await settingsRepo.save(harness.handle, {
                power_user: {
                    theme: 'Lens',
                    theme_source: 'builtin',
                    theme_overrides: {
                        'Lens': { ui_font: { preset: 'sys-mono' } },
                        'builtin:Lens': { palette: 'mist', ui_font: { preset: 'sys-serif' } },
                    },
                },
            });

            const res = await request(harness.server)
                .post('/api/themes/delete-batch')
                .set('X-Idempotency-Key', 'theme-collision-non-undoable')
                .send({ names: ['Lens'], undoable: false })
                .expect(200);

            expect(res.body.ok).toBe(true);
            expect(res.body.undoToken).toBeNull();
            expect(res.body.deleted).toEqual(['Lens']);
            expect((await namedDocRepo.read(harness.handle, 'themes', 'Lens')).exists).toBe(false);

            const afterSettings = await settingsRepo.get(harness.handle);
            expect(afterSettings.power_user.theme_overrides).toEqual({
                'builtin:Lens': { palette: 'mist', ui_font: { preset: 'sys-serif' } },
            });

            const trashRoot = resolveUserTrashRoot(ownerObj());
            const entriesDir = path.join(trashRoot, 'entries');
            expect(fs.existsSync(entriesDir) ? fs.readdirSync(entriesDir) : []).toEqual([]);
        });

        test('POST /api/worldinfo/rename updates group activeChat array lorebook and delete-batch skips corrupt books into failed', async () => {
            const wiRepo = getWorldInfoRepo();
            const chatRepo = getChatRepo();

            await wiRepo.save(harness.handle, 'GroupOld', { entries: { 0: { uid: 0, content: 'g' } } });
            await wiRepo.save(harness.handle, 'GoodBook', { entries: { 0: { uid: 0, content: 'ok' } } });
            await wiRepo.save(harness.handle, 'CorruptBook', { entries: { 0: { uid: 0, content: 'bad' } } });

            await chatRepo.save(
                harness.handle,
                null,
                'group-chat',
                {
                    chat_metadata: { world_info: ['GroupOld', 'GoodBook'] },
                },
                [{ name: 'User', mes: 'hi' }],
                null,
                { isGroup: true, groupId: 'grp-1' },
            );

            const renameRes = await request(harness.server)
                .post('/api/worldinfo/rename')
                .set('X-Idempotency-Key', 'wi-group-rename-1')
                .send({
                    oldName: 'GroupOld',
                    newName: 'GroupNew',
                    updateBoundCharacters: false,
                    activeChat: { isGroup: true, groupId: 'grp-1', chatFile: 'group-chat.jsonl' },
                })
                .expect(200);
            expect(renameRes.body.updatedActiveChat).toBe(true);
            const groupChat = await chatRepo.get(harness.handle, null, 'group-chat', { isGroup: true, groupId: 'grp-1' });
            expect(groupChat.header.chat_metadata.world_info).toEqual(['GroupNew', 'GoodBook']);

            const origRead = wiRepo.read.bind(wiRepo);
            const readSpy = jest.spyOn(wiRepo, 'read').mockImplementation(async (handle, name, ...rest) => {
                if (name === 'CorruptBook') {
                    return { exists: true, valid: false, detail: 'Simulated invalid JSON' };
                }
                return origRead(handle, name, ...rest);
            });

            let delRes;
            try {
                delRes = await request(harness.server)
                    .post('/api/worldinfo/delete-batch')
                    .set('X-Idempotency-Key', 'wi-corrupt-skip-1')
                    .send({ names: ['GoodBook', 'CorruptBook'], undoable: true })
                    .expect(200);
            } finally {
                readSpy.mockRestore();
            }

            expect(delRes.body.deleted).toEqual(['GoodBook']);
            expect(delRes.body.failed).toEqual([
                expect.objectContaining({ name: 'CorruptBook', code: 'invalid_resource' }),
            ]);
            expect(typeof delRes.body.undoToken).toBe('string');
            expect((await wiRepo.read(harness.handle, 'GoodBook')).exists).toBe(false);
            expect((await wiRepo.read(harness.handle, 'CorruptBook')).exists).toBe(true);
        });

        test('POST /api/presets/rename, delete-batch, and restore update power_user.sysprompt.name and power_user.reasoning.name', async () => {
            const presetRepo = getPresetRepo();
            const settingsRepo = getSettingsRepo();

            await presetRepo.save(harness.handle, 'sysprompt', 'SysA', { name: 'SysA', content: 'Be helpful.' });
            await presetRepo.save(harness.handle, 'reasoning', 'ReasonA', { name: 'ReasonA', prefix: '<t>', suffix: '</t>', separator: '\n' });

            await settingsRepo.save(harness.handle, {
                power_user: {
                    sysprompt: { name: 'SysA', enabled: true },
                    reasoning: { name: 'ReasonA', auto_parse: true },
                    preset_groups: {
                        sysprompt: [{ id: 'sg1', name: 'SysGroup', presets: ['SysA'] }],
                        reasoning: [{ id: 'rg1', name: 'ReasonGroup', presets: ['ReasonA'] }],
                    },
                },
            });

            // 1. Rename active sysprompt and reasoning templates
            const sysRenameRes = await request(harness.server)
                .post('/api/presets/rename')
                .set('X-Idempotency-Key', 'sysprompt-rename-1')
                .send({ apiId: 'sysprompt', oldName: 'SysA', newName: 'SysB' })
                .expect(200);
            expect(sysRenameRes.body.settingsDelta.operations).toEqual(expect.arrayContaining([
                { op: 'replace', path: '/power_user/sysprompt/name', value: 'SysB' },
            ]));

            const reasonRenameRes = await request(harness.server)
                .post('/api/presets/rename')
                .set('X-Idempotency-Key', 'reasoning-rename-1')
                .send({ apiId: 'reasoning', oldName: 'ReasonA', newName: 'ReasonB' })
                .expect(200);
            expect(reasonRenameRes.body.settingsDelta.operations).toEqual(expect.arrayContaining([
                { op: 'replace', path: '/power_user/reasoning/name', value: 'ReasonB' },
            ]));

            let liveSettings = await settingsRepo.get(harness.handle);
            expect(liveSettings.power_user.sysprompt.name).toBe('SysB');
            expect(liveSettings.power_user.reasoning.name).toBe('ReasonB');

            // 2. Delete active sysprompt and reasoning templates and verify trash restore restores .name fields
            const sysDelRes = await request(harness.server)
                .post('/api/presets/delete-batch')
                .set('X-Idempotency-Key', 'sysprompt-del-1')
                .send({ apiId: 'sysprompt', names: ['SysB'], undoable: true })
                .expect(200);
            expect(sysDelRes.body.settingsDelta.operations).toEqual(expect.arrayContaining([
                { op: 'replace', path: '/power_user/sysprompt/name', value: '' },
            ]));

            const reasonDelRes = await request(harness.server)
                .post('/api/presets/delete-batch')
                .set('X-Idempotency-Key', 'reasoning-del-1')
                .send({ apiId: 'reasoning', names: ['ReasonB'], undoable: true })
                .expect(200);
            expect(reasonDelRes.body.settingsDelta.operations).toEqual(expect.arrayContaining([
                { op: 'replace', path: '/power_user/reasoning/name', value: '' },
            ]));

            liveSettings = await settingsRepo.get(harness.handle);
            expect(liveSettings.power_user.sysprompt.name).toBe('');
            expect(liveSettings.power_user.reasoning.name).toBe('');

            const sysRestoreRes = await request(harness.server)
                .post('/api/trash/restore')
                .set('X-Idempotency-Key', 'sysprompt-restore-1')
                .send({ tokenId: sysDelRes.body.undoToken })
                .expect(200);
            expect(sysRestoreRes.body.settingsDelta.operations).toEqual(expect.arrayContaining([
                { op: 'replace', path: '/power_user/sysprompt/name', value: 'SysB' },
            ]));

            const reasonRestoreRes = await request(harness.server)
                .post('/api/trash/restore')
                .set('X-Idempotency-Key', 'reasoning-restore-1')
                .send({ tokenId: reasonDelRes.body.undoToken })
                .expect(200);
            expect(reasonRestoreRes.body.settingsDelta.operations).toEqual(expect.arrayContaining([
                { op: 'replace', path: '/power_user/reasoning/name', value: 'ReasonB' },
            ]));

            liveSettings = await settingsRepo.get(harness.handle);
            expect(liveSettings.power_user.sysprompt.name).toBe('SysB');
            expect(liveSettings.power_user.reasoning.name).toBe('ReasonB');
        });

        test('dual-container settings.json (world_info_settings.world_info + top-level world_info) reconciles cleanly through delete-batch, trash restore, and rename', async () => {
            const wiRepo = getWorldInfoRepo();
            const settingsRepo = getSettingsRepo();

            await wiRepo.save(harness.handle, 'DualTarget', { entries: { 0: { uid: 0, content: 'target' } } });
            await wiRepo.save(harness.handle, 'KeepDual', { entries: { 0: { uid: 0, content: 'keep' } } });

            const initialSettings = {
                world_info_settings: {
                    world_info: {
                        charLore: [{ name: 'Alice.png', extraBooks: ['DualTarget'] }],
                        globalSelect: ['DualTarget', 'KeepDual'],
                        pinnedWorlds: ['KeepDual', 'DualTarget'],
                    },
                },
                world_info: {
                    charLore: [{ name: 'Alice.png', extraBooks: ['DualTarget'] }],
                    globalSelect: ['DualTarget', 'KeepDual'],
                    pinnedWorlds: ['DualTarget', 'KeepDual'],
                },
            };
            await settingsRepo.save(harness.handle, initialSettings);

            const liveWorldInfo = JSON.parse(JSON.stringify(initialSettings.world_info_settings.world_info));
            const selectedWorldInfo = ['DualTarget', 'KeepDual'];
            let persistedSettings = JSON.parse(JSON.stringify(initialSettings));
            const snapshotStore = createSettingsSnapshotStore();
            snapshotStore.remember(JSON.parse(JSON.stringify(initialSettings)));

            const coord = createSettingsSaveCoordinator({
                buildSettingsPayload: () => ({ world_info_settings: { world_info: liveWorldInfo } }),
                getSettingsSnapshot: () => snapshotStore.get(),
                rememberSettingsSnapshot: (snap) => snapshotStore.remember(snap),
                onAfterSave: () => {},
                eventSource: { emit: async () => {} },
                eventTypes: {},
            });
            const deltaCtrl = createLiveSettingsDeltaController({
                coordinator: coord,
                getMirrors: () => ({ world_info: liveWorldInfo }),
                getPrefixMirrors: () => [['/world_info_settings/world_info', liveWorldInfo]],
                getSelectedWorldInfo: () => selectedWorldInfo,
                getWorldInfo: () => liveWorldInfo,
                getPersistedSettings: () => persistedSettings,
                setPersistedSettings: (next) => { persistedSettings = next; },
                isPersistedSettingsSynced: () => true,
                applyCommittedSnapshotOperations,
            });

            // 1. Delete batch on dual-container settings.json must NOT throw or drop KeepDual
            const delRes = await request(harness.server)
                .post('/api/worldinfo/delete-batch')
                .set('X-Idempotency-Key', 'dual-wi-del-1')
                .send({ names: ['DualTarget'], undoable: true })
                .expect(200);

            expect(() => deltaCtrl.reconcile(delRes.body.settingsDelta.operations)).not.toThrow();
            expect(liveWorldInfo.charLore).toEqual([]);
            expect(liveWorldInfo.globalSelect).toEqual(['KeepDual']);
            expect(liveWorldInfo.pinnedWorlds).toEqual(['KeepDual']);
            expect(selectedWorldInfo).toEqual(['KeepDual']);
            expect(snapshotStore.get()).toEqual(await settingsRepo.get(harness.handle));
            expect(persistedSettings).toEqual(await settingsRepo.get(harness.handle));

            // 2. Restore from trash must NOT duplicate DualTarget in live mirror arrays
            const restoreRes = await request(harness.server)
                .post('/api/trash/restore')
                .set('X-Idempotency-Key', 'dual-wi-restore-1')
                .send({ tokenId: delRes.body.undoToken })
                .expect(200);

            expect(() => deltaCtrl.reconcile(restoreRes.body.settingsDelta.operations)).not.toThrow();
            expect(liveWorldInfo.charLore).toEqual([{ name: 'Alice.png', extraBooks: ['DualTarget'] }]);
            expect(liveWorldInfo.globalSelect).toEqual(['DualTarget', 'KeepDual']);
            expect(liveWorldInfo.pinnedWorlds).toEqual(['KeepDual', 'DualTarget']);
            expect(selectedWorldInfo).toEqual(['DualTarget', 'KeepDual']);
            expect(snapshotStore.get()).toEqual(await settingsRepo.get(harness.handle));

            // 3. Rename on dual-container settings.json reconciles cleanly
            const renameRes = await request(harness.server)
                .post('/api/worldinfo/rename')
                .set('X-Idempotency-Key', 'dual-wi-rename-1')
                .send({ oldName: 'DualTarget', newName: 'DualRenamed', updateBoundCharacters: false })
                .expect(200);

            expect(() => deltaCtrl.reconcile(renameRes.body.settingsDelta.operations)).not.toThrow();
            expect(liveWorldInfo.charLore).toEqual([{ name: 'Alice.png', extraBooks: ['DualRenamed'] }]);
            expect(liveWorldInfo.globalSelect).toEqual(['DualRenamed', 'KeepDual']);
            expect(liveWorldInfo.pinnedWorlds).toEqual(['KeepDual', 'DualRenamed']);
            expect(selectedWorldInfo).toEqual(['DualRenamed', 'KeepDual']);
            expect(snapshotStore.get()).toEqual(await settingsRepo.get(harness.handle));
        });

        test('read-only storage returns 503 storage_read_only across all five atomic routes', async () => {
            setReadOnly(true);

            for (const [endpoint, body] of [
                ['/api/worldinfo/rename', { oldName: 'A', newName: 'B' }],
                ['/api/worldinfo/delete-batch', { names: ['A'] }],
                ['/api/presets/rename', { apiId: 'openai', oldName: 'A', newName: 'B' }],
                ['/api/presets/delete-batch', { apiId: 'openai', names: ['A'] }],
                ['/api/themes/delete-batch', { names: ['A'] }],
            ]) {
                const res = await request(harness.server)
                    .post(endpoint)
                    .send(body)
                    .expect(503);
                expect(res.body.error).toBe('storage_read_only');
            }
        });
    });
});
