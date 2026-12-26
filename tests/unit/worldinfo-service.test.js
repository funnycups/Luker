import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { write as writeCardChunk } from '../../src/character-card-parser.js';
import { diskCache } from '../../src/characters/cache.js';
import { getCharacter } from '../../src/characters/service.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { getChatRepo, getSettingsRepo, getWorldInfoRepo, setReadOnly } from '../../src/storage/index.js';
import { acquireWriter, getGateState, setDirtyListener, syncWriteGateMiddleware } from '../../src/sync/in-progress-gate.js';
import { resolveUserTrashRoot, restoreTrashEntry } from '../../src/trash/service.js';
import * as worldInfoEndpoint from '../../src/endpoints/worldinfo.js';
import {
    WorldInfoBoundError,
    WorldInfoConflictError,
    WorldInfoDomainError,
    WorldInfoNotFoundError,
    WorldInfoValidationError,
} from '../../src/worldinfo/errors.js';
import {
    deleteWorldInfo,
    deleteWorldInfoBatch,
    findMatchingWorldInfoFilename,
    getWorldInfo,
    getWorldInfoBatch,
    importWorldInfo,
    listWorldInfo,
    listWorldInfoWithMetadata,
    normalizeWorldInfoFile,
    patchWorldInfo,
    renameWorldInfo,
    sanitizeImportedWorldInfoFilename,
    saveWorldInfo,
} from '../../src/worldinfo/service.js';

const SEED_PNG = fileURLToPath(new URL('../../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(predicate) {
    while (!predicate()) {
        await tick();
    }
}

function seedCard(charsDir, avatarFile, { name, world = '', dedicatedPersonas = [] } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const extensions = world ? { world } : {};
    if (dedicatedPersonas.length > 0) {
        extensions.luker = { dedicated_personas: dedicatedPersonas };
    }
    const data = {
        name,
        description: `Card for ${name}`,
        extensions,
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

function ownerOf(harness) {
    return {
        handle: harness.handle,
        directories: harness.dirs,
    };
}

describe('worldinfo domain service', () => {
    afterEach(() => {
        setReadOnly(false);
        setDirtyListener(null);
        jest.restoreAllMocks();
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('exports typed error hierarchy and legacy endpoint helpers', () => {
        expect(new WorldInfoValidationError('bad')).toBeInstanceOf(WorldInfoDomainError);
        expect(new WorldInfoNotFoundError('missing')).toBeInstanceOf(WorldInfoDomainError);
        expect(new WorldInfoConflictError('conflict')).toBeInstanceOf(WorldInfoDomainError);
        expect(new WorldInfoBoundError('bound')).toBeInstanceOf(WorldInfoConflictError);
        expect(new WorldInfoBoundError('bound')).toBeInstanceOf(WorldInfoDomainError);

        expect(typeof worldInfoEndpoint.readWorldInfoFile).toBe('function');
        expect(typeof worldInfoEndpoint.resolveWorldInfoFilename).toBe('function');
        expect(typeof worldInfoEndpoint.normalizeWorldInfoFile).toBe('function');
        expect(typeof worldInfoEndpoint.findMatchingWorldInfoFilename).toBe('function');
        expect(typeof worldInfoEndpoint.sanitizeImportedWorldInfoFilename).toBe('function');
        expect(typeof worldInfoEndpoint.getWorldInfoListWithMetadata).toBe('function');

        expect(sanitizeImportedWorldInfoFilename('Lore Book .json')).toBe('Lore Book.json');
        expect(findMatchingWorldInfoFilename(['Lore Book .json'], 'Lore Book')).toBe('Lore Book .json');
    });

    testWithResources('supports request-free CRUD, import, patch, list, and syncGate control', async (scope) => {
        const dirtyProbe = jest.fn();
        setDirtyListener(dirtyProbe);
        const h = await makeEndpointHarness({ scope, mode: 'fs', mount: () => {} });
        const owner = ownerOf(h);

        const saved = await saveWorldInfo(owner, 'Alpha', {
            entries: [{ uid: 2, key: ['a'], content: 'first' }],
            extensions: { tag: 'v1' },
        });
        expect(saved.ok).toBe(true);
        expect(saved.name).toBe('Alpha');
        expect(typeof saved.version).toBe('string');
        expect(dirtyProbe).toHaveBeenCalledTimes(1);

        const imported = await importWorldInfo(owner, {
            originalName: 'Beta .json',
            rawContent: JSON.stringify({ entries: [{ uid: 0, content: 'imported' }] }),
            syncGate: false,
        });
        expect(imported.name).toBe('Beta');
        expect(dirtyProbe).toHaveBeenCalledTimes(1);

        const patched = await patchWorldInfo(owner, 'Alpha', [
            { op: 'replace', path: '/entries/2/content', value: 'updated' },
        ]);
        expect(patched.ok).toBe(true);
        expect(patched.applied).toBe(1);
        expect(dirtyProbe).toHaveBeenCalledTimes(2);

        expect(await listWorldInfo(owner)).toEqual(['Alpha', 'Beta']);
        const meta = await listWorldInfoWithMetadata(owner);
        expect(meta.names).toEqual(['Alpha', 'Beta']);
        expect(meta.items.map((item) => item.file_id)).toEqual(['Alpha', 'Beta']);
        expect(await worldInfoEndpoint.getWorldInfoListWithMetadata(h.handle)).toEqual(meta);

        const loaded = await getWorldInfo(owner, 'Alpha');
        expect(loaded.entries['2'].content).toBe('updated');
        expect(await getWorldInfo(owner, 'Missing')).toBeNull();
        expect(await getWorldInfo(owner, 'Missing', { allowDummy: true })).toEqual({ entries: {} });

        await expect(patchWorldInfo(owner, 'Alpha', [
            { op: 'test', path: '/entries/2/content', value: 'wrong' },
        ])).rejects.toBeInstanceOf(WorldInfoConflictError);
        await expect(saveWorldInfo(owner, 'Bad:Name', { entries: {} })).rejects.toBeInstanceOf(WorldInfoValidationError);
        expect(normalizeWorldInfoFile({ entries: [null, { uid: 5, content: 'ok' }] }).changed).toBe(true);
    });

    testWithResources('strips legacy originalData across read, save, import, and patch paths', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'fs', mount: () => {} });
        const owner = ownerOf(h);

        // 1. Legacy file on disk with originalData gets cleaned on read and written back.
        const legacyPath = path.join(h.dirs.worlds, 'LegacyRead.json');
        fs.writeFileSync(legacyPath, JSON.stringify({
            entries: { '0': { uid: 0, content: 'from-disk' } },
            originalData: { name: 'LegacyRead', entries: [{ id: 0, content: 'from-disk' }] },
        }));
        const readDoc = await getWorldInfo(owner, 'LegacyRead');
        expect(readDoc).toEqual({ entries: { '0': { uid: 0, content: 'from-disk' } } });
        expect(JSON.parse(fs.readFileSync(legacyPath, 'utf8'))).toEqual({
            entries: { '0': { uid: 0, content: 'from-disk' } },
        });

        // 2. saveWorldInfo strips originalData before persisting.
        await saveWorldInfo(owner, 'SavedBook', {
            entries: { '1': { uid: 1, content: 'saved' } },
            originalData: { entries: [{ id: 1, content: 'saved' }] },
        });
        expect(JSON.parse(fs.readFileSync(path.join(h.dirs.worlds, 'SavedBook.json'), 'utf8'))).toEqual({
            entries: { '1': { uid: 1, content: 'saved' } },
        });

        // 3. importWorldInfo strips originalData before persisting.
        await importWorldInfo(owner, {
            originalName: 'ImportedBook.json',
            rawContent: JSON.stringify({
                entries: { '2': { uid: 2, content: 'imported' } },
                originalData: { entries: [{ id: 2, content: 'imported' }] },
            }),
            syncGate: false,
        });
        expect(JSON.parse(fs.readFileSync(path.join(h.dirs.worlds, 'ImportedBook.json'), 'utf8'))).toEqual({
            entries: { '2': { uid: 2, content: 'imported' } },
        });

        // 4. patchWorldInfo strips legacy originalData on disk and blocks re-adding it via patch.
        const patchPath = path.join(h.dirs.worlds, 'PatchedBook.json');
        fs.writeFileSync(patchPath, JSON.stringify({
            entries: { '3': { uid: 3, content: 'before' } },
            originalData: { entries: [{ id: 3, content: 'before' }] },
        }));
        const patched = await patchWorldInfo(owner, 'PatchedBook', [
            { op: 'replace', path: '/entries/3/content', value: 'after' },
            { op: 'add', path: '/originalData', value: { entries: [{ id: 3, content: 'after' }] } },
        ]);
        expect(patched.doc).toEqual({ entries: { '3': { uid: 3, content: 'after' } } });
        expect(JSON.parse(fs.readFileSync(patchPath, 'utf8'))).toEqual({
            entries: { '3': { uid: 3, content: 'after' } },
        });
    });

    testWithResources('read-time normalization acquires runGatedWrite only when mutating in service and HTTP routes', async (scope) => {
        const dirtyProbe = jest.fn();
        setDirtyListener(dirtyProbe);
        const h = await makeEndpointHarness({
            scope,
            mode: 'fs',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use('/api/worldinfo', worldInfoEndpoint.router);
                app.use(storageErrorHandler);
            },
        });
        const owner = ownerOf(h);

        fs.writeFileSync(
            path.join(h.dirs.worlds, 'ArrayWorld.json'),
            JSON.stringify({ entries: [null, { uid: 4, content: 'legacy-array' }] }),
        );
        fs.writeFileSync(
            path.join(h.dirs.worlds, 'BatchArray.json'),
            JSON.stringify({ entries: [{ uid: 7, content: 'batch-array' }] }),
        );
        await saveWorldInfo(owner, 'CleanWorld', { entries: { '0': { uid: 0, content: 'clean' } } });
        dirtyProbe.mockClear();

        // Already normalized read must NOT acquire the write lock or notify dirty.
        const releaseClean = await acquireWriter(h.dirs.root);
        let cleanFinished = false;
        const cleanRead = getWorldInfo(owner, 'CleanWorld').then((res) => {
            cleanFinished = true;
            return res;
        });
        await tick();
        expect(cleanFinished).toBe(true);
        expect((await cleanRead).entries['0'].content).toBe('clean');
        expect(getGateState(h.dirs.root).waitingReaders).toBe(0);
        expect(dirtyProbe).not.toHaveBeenCalled();
        releaseClean();

        // Mutating getWorldInfo must wait for writer lock and notify dirty once.
        const releaseWriter = await acquireWriter(h.dirs.root);
        let normalizedSettled = false;
        const pendingNormalized = getWorldInfo(owner, 'ArrayWorld').then((res) => {
            normalizedSettled = true;
            return res;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(normalizedSettled).toBe(false);
        releaseWriter();
        const normalizedDoc = await pendingNormalized;
        expect(normalizedDoc.entries).toEqual({ '4': { uid: 4, content: 'legacy-array' } });
        expect(dirtyProbe).toHaveBeenCalledTimes(1);
        expect(dirtyProbe).toHaveBeenCalledWith({ handle: h.handle, userRoot: h.dirs.root });

        // Re-reading normalized world must skip write lock and dirty notification.
        dirtyProbe.mockClear();
        const releaseAfter = await acquireWriter(h.dirs.root);
        const batchClean = await getWorldInfoBatch(owner, ['ArrayWorld', 'CleanWorld']);
        expect(batchClean.ArrayWorld.entries['4'].content).toBe('legacy-array');
        expect(getGateState(h.dirs.root).waitingReaders).toBe(0);
        expect(dirtyProbe).not.toHaveBeenCalled();
        releaseAfter();

        // Mutating getWorldInfoBatch must wait for writer lock and notify dirty.
        const releaseBatch = await acquireWriter(h.dirs.root);
        let batchSettled = false;
        const pendingBatch = getWorldInfoBatch(owner, ['BatchArray', 'CleanWorld']).then((res) => {
            batchSettled = true;
            return res;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(batchSettled).toBe(false);
        releaseBatch();
        const batchResult = await pendingBatch;
        expect(batchResult.BatchArray.entries).toEqual({ '7': { uid: 7, content: 'batch-array' } });
        expect(dirtyProbe).toHaveBeenCalledTimes(1);

        // HTTP GET /get on an unnormalized world must also acquire runGatedWrite.
        dirtyProbe.mockClear();
        fs.writeFileSync(
            path.join(h.dirs.worlds, 'HttpLegacy.json'),
            JSON.stringify({ entries: [{ uid: 9, content: 'http-legacy' }] }),
        );
        const releaseHttp = await acquireWriter(h.dirs.root);
        let httpSettled = false;
        const pendingHttp = request(h.server)
            .get('/api/worldinfo/get')
            .query({ account: h.handle, name: 'HttpLegacy' })
            .then((res) => {
                httpSettled = true;
                return res;
            });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(httpSettled).toBe(false);
        releaseHttp();
        const httpRes = await pendingHttp;
        expect(httpRes.status).toBe(200);
        expect(httpRes.body.entries).toEqual({ '9': { uid: 9, content: 'http-legacy' } });
        expect(dirtyProbe).toHaveBeenCalledTimes(1);
    });

    testWithResources('renameWorldInfo updates bound characters, settings, active chat, and rolls back on fault', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();
        const chatRepo = getChatRepo();

        seedCard(h.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'OldLore',
            dedicatedPersonas: [
                { avatar: 'alice-p1.png', name: 'Alice P1', lorebook: 'OldLore' },
                { avatar: 'alice-p2.png', name: 'Alice P2', lorebook: 'OtherLore' },
            ],
        });
        seedCard(h.dirs.characters, 'Bob.png', {
            name: 'Bob',
            world: 'OtherLore',
            dedicatedPersonas: [
                { avatar: 'bob-p1.png', name: 'Bob P1', lorebook: 'OldLore' },
            ],
        });
        await saveWorldInfo(owner, 'OldLore', { entries: { '1': { uid: 1, content: 'history' } } });
        await saveWorldInfo(owner, 'OtherLore', { entries: { '2': { uid: 2, content: 'other' } } });
        await settingsRepo.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'Alice', extraBooks: ['OldLore', 'OtherLore'] }],
                    globalSelect: ['OldLore'],
                    pinnedWorlds: ['OldLore'],
                },
            },
            power_user: {
                persona_description_lorebook: 'OldLore',
                persona_descriptions: { 'p1': { lorebook: 'OldLore' } },
            },
        });
        await chatRepo.save(
            h.handle,
            'Alice',
            'active-chat',
            { chat_metadata: { world_info: 'OldLore' } },
            [{ mes: 'hi' }],
        );

        // Fault injection on final delete must roll back new world, character PNG, settings, and active chat.
        const origDelete = worldRepo.delete.bind(worldRepo);
        let failDelete = true;
        const deleteSpy = jest.spyOn(worldRepo, 'delete').mockImplementation(async (...args) => {
            if (failDelete && args[1] === 'OldLore') {
                throw new Error('simulated delete fault');
            }
            return origDelete(...args);
        });

        await expect(renameWorldInfo(owner, {
            oldName: 'OldLore',
            newName: 'NewLore',
            activeChat: { charDir: 'Alice', chatFile: 'active-chat.jsonl' },
        })).rejects.toThrow('simulated delete fault');

        expect(await worldRepo.get(h.handle, 'OldLore')).not.toBeNull();
        expect(await worldRepo.get(h.handle, 'NewLore')).toBeNull();
        const aliceAfterFault = await getCharacter(owner, 'Alice.png');
        expect(aliceAfterFault.data.extensions.world).toBe('OldLore');
        expect(aliceAfterFault.data.extensions.luker.dedicated_personas.map((entry) => entry.lorebook)).toEqual(['OldLore', 'OtherLore']);
        expect((await getCharacter(owner, 'Bob.png')).data.extensions.luker.dedicated_personas[0].lorebook).toBe('OldLore');
        expect((await settingsRepo.get(h.handle)).power_user.persona_description_lorebook).toBe('OldLore');
        expect((await chatRepo.get(h.handle, 'Alice', 'active-chat')).header.chat_metadata.world_info).toBe('OldLore');

        failDelete = false;
        deleteSpy.mockRestore();

        const renamed = await renameWorldInfo(owner, {
            oldName: 'OldLore',
            newName: 'NewLore',
            activeChat: { charDir: 'Alice', chatFile: 'active-chat.jsonl' },
        });
        expect(renamed.ok).toBe(true);
        expect(renamed.oldName).toBe('OldLore');
        expect(renamed.newName).toBe('NewLore');
        expect([...renamed.updatedAvatars].sort()).toEqual(['Alice.png', 'Bob.png']);
        expect(renamed.updatedActiveChat).toBe(true);
        expect(await worldRepo.get(h.handle, 'OldLore')).toBeNull();
        expect((await worldRepo.get(h.handle, 'NewLore')).entries['1'].content).toBe('history');
        const aliceAfterRename = await getCharacter(owner, 'Alice.png');
        expect(aliceAfterRename.data.extensions.world).toBe('NewLore');
        expect(aliceAfterRename.data.extensions.luker.dedicated_personas.map((entry) => entry.lorebook)).toEqual(['NewLore', 'OtherLore']);
        const bobAfterRename = await getCharacter(owner, 'Bob.png');
        expect(bobAfterRename.data.extensions.world).toBe('OtherLore');
        expect(bobAfterRename.data.extensions.luker.dedicated_personas.map((entry) => entry.lorebook)).toEqual(['NewLore']);
        const nextSettings = await settingsRepo.get(h.handle);
        expect(nextSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['NewLore', 'OtherLore'] },
        ]);
        expect(nextSettings.world_info_settings.world_info.globalSelect).toEqual(['NewLore']);
        expect(nextSettings.world_info_settings.world_info.pinnedWorlds).toEqual(['NewLore']);
        expect(nextSettings.power_user.persona_description_lorebook).toBe('NewLore');
        expect(nextSettings.power_user.persona_descriptions.p1.lorebook).toBe('NewLore');
        const renamedActiveChat = await chatRepo.get(h.handle, 'Alice', 'active-chat');
        expect(renamedActiveChat.header.chat_metadata.world_info).toBe('NewLore');
        expect(renamed.activeChatIntegrity).toBe(renamedActiveChat.integrity);
    });

    testWithResources('renameWorldInfo retargets dedicated persona lorebooks even when primary character links are declined', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const worldRepo = getWorldInfoRepo();

        seedCard(h.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'OldLore',
            dedicatedPersonas: [{ avatar: 'alice-p1.png', name: 'Alice P1', lorebook: 'OldLore' }],
        });
        seedCard(h.dirs.characters, 'Bob.png', {
            name: 'Bob',
            world: 'OtherLore',
            dedicatedPersonas: [{ avatar: 'bob-p1.png', name: 'Bob P1', lorebook: 'OldLore' }],
        });
        await saveWorldInfo(owner, 'OldLore', { entries: { '1': { uid: 1, content: 'history' } } });
        await saveWorldInfo(owner, 'OtherLore', { entries: { '2': { uid: 2, content: 'other' } } });

        const renamed = await renameWorldInfo(owner, {
            oldName: 'OldLore',
            newName: 'NewLore',
            updateBoundCharacters: false,
        });
        expect(renamed.ok).toBe(true);
        expect([...renamed.updatedAvatars].sort()).toEqual(['Alice.png', 'Bob.png']);
        expect(await worldRepo.get(h.handle, 'OldLore')).toBeNull();
        expect(await worldRepo.get(h.handle, 'NewLore')).not.toBeNull();

        const alice = await getCharacter(owner, 'Alice.png');
        expect(alice.data.extensions.world).toBe('OldLore');
        expect(alice.data.extensions.luker.dedicated_personas[0].lorebook).toBe('NewLore');
        const bob = await getCharacter(owner, 'Bob.png');
        expect(bob.data.extensions.world).toBe('OtherLore');
        expect(bob.data.extensions.luker.dedicated_personas[0].lorebook).toBe('NewLore');
    });

    testWithResources('deleteWorldInfo enforces onlyIfUnbound, expectedVersion, and missing semantics', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);

        seedCard(h.dirs.characters, 'Keeper.png', { name: 'Keeper', world: 'BoundBook' });
        const saved = await saveWorldInfo(owner, 'BoundBook', { entries: { '0': { uid: 0, content: 'x' } } });

        await expect(deleteWorldInfo(owner, 'MissingBook')).rejects.toBeInstanceOf(WorldInfoNotFoundError);
        await expect(deleteWorldInfo(owner, 'BoundBook', { onlyIfUnbound: true })).rejects.toBeInstanceOf(WorldInfoBoundError);
        await expect(deleteWorldInfo(owner, 'BoundBook', { expectedVersion: 'wrong-version' })).rejects.toBeInstanceOf(WorldInfoConflictError);

        const deleted = await deleteWorldInfo(owner, 'BoundBook', { expectedVersion: saved.version });
        expect(deleted).toEqual({
            ok: true,
            deleted: true,
            name: 'BoundBook',
            settingsDelta: { operations: [] },
        });
        expect(await getWorldInfo(owner, 'BoundBook')).toBeNull();
    });

    testWithResources('legacy deleteWorldInfo and POST /api/worldinfo/delete atomically clean SettingsRepo references so subsequent settings saves never hit 409 world_deleted', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use('/api/worldinfo', worldInfoEndpoint.router);
                app.use(storageErrorHandler);
            },
        });
        const owner = ownerOf(h);
        const settingsRepo = getSettingsRepo();

        await saveWorldInfo(owner, 'LegacyDelWorld', { entries: { '0': { uid: 0, content: 'lore' } } });
        await saveWorldInfo(owner, 'SurvivingWorld', { entries: { '1': { uid: 1, content: 'keep' } } });

        await settingsRepo.save(h.handle, {
            world_info_settings: {
                world_info: {
                    globalSelect: ['LegacyDelWorld', 'SurvivingWorld'],
                    pinnedWorlds: ['LegacyDelWorld'],
                    charLore: [
                        { name: 'Alice', extraBooks: ['LegacyDelWorld', 'SurvivingWorld'] },
                        { name: 'Bob', extraBooks: ['LegacyDelWorld'] },
                    ],
                },
            },
            power_user: {
                persona_description_lorebook: 'LegacyDelWorld',
                persona_descriptions: {
                    'user.png': { lorebook: 'LegacyDelWorld' },
                },
            },
        });

        const delRes = await request(h.server)
            .post('/api/worldinfo/delete')
            .send({ name: 'LegacyDelWorld' })
            .expect(200);
        expect(delRes.text).toBe('OK');
        expect(typeof delRes.headers['x-settings-delta']).toBe('string');
        const deltaOps = JSON.parse(Buffer.from(delRes.headers['x-settings-delta'], 'base64').toString('utf8'));
        expect(deltaOps.length).toBeGreaterThan(0);

        const cleanedSettings = await settingsRepo.get(h.handle);
        expect(cleanedSettings.world_info_settings.world_info.globalSelect).toEqual(['SurvivingWorld']);
        expect(cleanedSettings.world_info_settings.world_info.pinnedWorlds).toEqual([]);
        expect(cleanedSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['SurvivingWorld'] },
        ]);
        expect(cleanedSettings.power_user.persona_description_lorebook).toBe('');
        expect(cleanedSettings.power_user.persona_descriptions['user.png'].lorebook).toBe('');

        // Subsequent settings save succeeds cleanly without 409 world_deleted.
        await expect(
            settingsRepo.save(h.handle, { ...cleanedSettings, extraFlag: true }),
        ).resolves.toBeUndefined();
    });

    testWithResources('deleteWorldInfoBatch stages trash, cleans settings, and rolls back on fault', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        await saveWorldInfo(owner, 'BookA', { entries: { '1': { uid: 1, content: 'a' } } });
        await saveWorldInfo(owner, 'BookB', { entries: { '2': { uid: 2, content: 'b' } } });
        await settingsRepo.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'Hero', extraBooks: ['BookA', 'KeepBook'] }],
                    globalSelect: ['BookA', 'BookB'],
                    pinnedWorlds: ['BookB'],
                },
            },
            power_user: {
                persona_description_lorebook: 'BookA',
            },
        });

        const origDelete = worldRepo.delete.bind(worldRepo);
        let failSecondDelete = true;
        const deleteSpy = jest.spyOn(worldRepo, 'delete').mockImplementation(async (...args) => {
            if (failSecondDelete && args[1] === 'BookB') {
                throw new Error('simulated batch delete fault');
            }
            return origDelete(...args);
        });

        await expect(deleteWorldInfoBatch(owner, { names: ['BookA', 'BookB'] })).rejects.toThrow('simulated batch delete fault');

        expect((await worldRepo.get(h.handle, 'BookA')).entries['1'].content).toBe('a');
        expect((await worldRepo.get(h.handle, 'BookB')).entries['2'].content).toBe('b');
        const rolledBackSettings = await settingsRepo.get(h.handle);
        expect(rolledBackSettings.world_info_settings.world_info.globalSelect).toEqual(['BookA', 'BookB']);
        expect(rolledBackSettings.power_user.persona_description_lorebook).toBe('BookA');
        const trashRoot = resolveUserTrashRoot(owner);
        const trashAfterRollback = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : [];
        expect(trashAfterRollback).toEqual([]);

        failSecondDelete = false;
        deleteSpy.mockRestore();

        const result = await deleteWorldInfoBatch(owner, { names: ['BookA', 'BookB'] });
        expect(result.ok).toBe(true);
        expect(result.deleted).toEqual(['BookA', 'BookB']);
        expect(typeof result.undoToken).toBe('string');
        expect(await worldRepo.get(h.handle, 'BookA')).toBeNull();
        expect(await worldRepo.get(h.handle, 'BookB')).toBeNull();
        const cleanedSettings = await settingsRepo.get(h.handle);
        expect(cleanedSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Hero', extraBooks: ['KeepBook'] },
        ]);
        expect(cleanedSettings.world_info_settings.world_info.globalSelect).toEqual([]);
        expect(cleanedSettings.world_info_settings.world_info.pinnedWorlds).toEqual([]);
        expect(cleanedSettings.power_user.persona_description_lorebook).toBe('');
    });

    testWithResources('deleteWorldInfo and deleteWorldInfoBatch clear character dedicated_personas lorebooks, roll back on fault, and restore on trash undo', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const worldRepo = getWorldInfoRepo();

        seedCard(h.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'KeepBook',
            dedicatedPersonas: [
                { avatar: 'alice-p1.png', name: 'Alice P1', lorebook: 'SingleDel' },
                { avatar: 'alice-p2.png', name: 'Alice P2', lorebook: 'BatchDel' },
                { avatar: 'alice-p3.png', name: 'Alice P3', lorebook: 'KeepBook' },
            ],
        });
        seedCard(h.dirs.characters, 'Bob.png', {
            name: 'Bob',
            dedicatedPersonas: [
                { avatar: 'bob-p1.png', name: 'Bob P1', lorebook: 'BatchDel' },
            ],
        });
        await saveWorldInfo(owner, 'SingleDel', { entries: { '1': { uid: 1, content: 's' } } });
        await saveWorldInfo(owner, 'BatchDel', { entries: { '2': { uid: 2, content: 'b' } } });
        await saveWorldInfo(owner, 'KeepBook', { entries: { '3': { uid: 3, content: 'k' } } });

        // onlyIfUnbound must reject deleting a book referenced only by a character's dedicated_personas
        await expect(deleteWorldInfo(owner, 'SingleDel', { onlyIfUnbound: true })).rejects.toBeInstanceOf(WorldInfoBoundError);
        await expect(deleteWorldInfoBatch(owner, { names: ['BatchDel'], onlyIfUnbound: true })).rejects.toBeInstanceOf(WorldInfoBoundError);

        // Single delete clears matching dedicated_personas[].lorebook and leaves siblings untouched
        const singleRes = await deleteWorldInfo(owner, 'SingleDel');
        expect(singleRes.updatedAvatars).toEqual(['Alice.png']);
        const aliceAfterSingle = await getCharacter(owner, 'Alice.png');
        expect(aliceAfterSingle.data.extensions.luker.dedicated_personas.map((e) => e.lorebook)).toEqual(['', 'BatchDel', 'KeepBook']);

        // Batch delete clears dedicated_personas[].lorebook across characters and stages undo rollback
        const batchRes = await deleteWorldInfoBatch(owner, { names: ['BatchDel'], undoable: true });
        expect(batchRes.ok).toBe(true);
        expect([...batchRes.updatedAvatars].sort()).toEqual(['Alice.png', 'Bob.png']);
        expect(typeof batchRes.undoToken).toBe('string');
        expect((await getCharacter(owner, 'Alice.png')).data.extensions.luker.dedicated_personas.map((e) => e.lorebook)).toEqual(['', '', 'KeepBook']);
        expect((await getCharacter(owner, 'Bob.png')).data.extensions.luker.dedicated_personas.map((e) => e.lorebook)).toEqual(['']);

        // Undo via restoreTrashEntry restores the world book and character dedicated_personas[].lorebook links
        const restored = await restoreTrashEntry(owner, batchRes.undoToken, { syncGate: false });
        expect(restored.ok).toBe(true);
        expect(await worldRepo.get(h.handle, 'BatchDel')).not.toBeNull();
        expect(restored.updatedCharacters.map((c) => c.avatar).sort()).toEqual(['Alice.png', 'Bob.png']);
        expect((await getCharacter(owner, 'Alice.png')).data.extensions.luker.dedicated_personas.map((e) => e.lorebook)).toEqual(['', 'BatchDel', 'KeepBook']);
        expect((await getCharacter(owner, 'Bob.png')).data.extensions.luker.dedicated_personas.map((e) => e.lorebook)).toEqual(['BatchDel']);
    });

    testWithResources('HTTP POST /get and /get-batch handle whitespace names and errors without unhandled rejections', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'fs',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use('/api/worldinfo', worldInfoEndpoint.router);
                app.use(storageErrorHandler);
            },
        });

        await request(h.server)
            .post('/api/worldinfo/get')
            .send({})
            .expect(400);

        const whitespaceRes = await request(h.server)
            .post('/api/worldinfo/get')
            .send({ name: '   ' })
            .expect(200);
        expect(whitespaceRes.body).toEqual({ entries: {} });

        const nonStringRes = await request(h.server)
            .post('/api/worldinfo/get')
            .send({ name: 123 })
            .expect(200);
        expect(nonStringRes.body).toEqual({ entries: {} });

        const worldRepo = getWorldInfoRepo();
        const readSpy = jest.spyOn(worldRepo, 'read').mockRejectedValue(new Error('simulated read failure'));
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await request(h.server)
                .post('/api/worldinfo/get')
                .send({ name: 'AnyBook' })
                .expect(500);
            await request(h.server)
                .post('/api/worldinfo/get-batch')
                .send({ names: ['AnyBook'] })
                .expect(500);
        } finally {
            readSpy.mockRestore();
            consoleSpy.mockRestore();
        }
    });
});
