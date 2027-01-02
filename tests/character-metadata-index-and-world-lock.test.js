import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripCharacterMetadata, write as writeCardChunk } from '../src/character-card-parser.js';
import encodePng from '../src/png/encode.js';
import extractPng from '../src/png/extract.js';
import PNGtext from 'png-chunk-text';
import {
    diskCache,
    getCharacterMetadataIndex,
    invalidateAllCharacterCaches,
    invalidateCharacterCardMemoryCache,
    primeCharacterCardCache,
} from '../src/characters/cache.js';
import { isCharacterFolderNameShared } from '../src/character-assets.js';
import { assertWorldNotBound } from '../src/character-world-ownership.js';
import { ConflictError } from '../src/storage/errors.js';
import { SettingsRepo } from '../src/storage/repositories/settings-repo.js';
import { WorldInfoRepo } from '../src/storage/repositories/world-info-repo.js';
import { TransactionOutcomeUnknownError } from '../src/storage/transaction-outcome.js';
import {
    createWorldIdentityResolver,
    withCompositeWorldMutation,
    withWorldReferenceOperation,
    withWorldReferenceWrite,
} from '../src/storage/world-reference-coordination.js';
import {
    makeTempFsEngineHarness,
    makeTempSqliteEngineHarness,
} from './storage/harness/contract-harness.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function writeCardPng(dir, fileName, cardJson) {
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, fileName);
    const pngBuffer = writeCardChunk(SEED_BUFFER, JSON.stringify(cardJson));
    fs.writeFileSync(filePath, pngBuffer);
    return filePath;
}

describe('character metadata cache index', () => {
    let tempDirs = [];

    function makeTempCharsDir() {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-meta-index-'));
        tempDirs.push(root);
        const charsDir = path.join(root, 'characters');
        fs.mkdirSync(charsDir, { recursive: true });
        return charsDir;
    }

    afterEach(() => {
        jest.restoreAllMocks();
        for (const dir of tempDirs) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        tempDirs = [];
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('getCharacterMetadataIndex parses once on cold read, reuses unchanged entries, refreshes on change, and drops deleted files', async () => {
        const charsDir = makeTempCharsDir();
        const alicePath = writeCardPng(charsDir, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: '  Alice  ',
                extensions: {
                    world: '  Realm One  ',
                    luker: {
                        dedicated_personas: [
                            { avatar: 'alice-p1.png', name: 'Alice P1', lorebook: '  Realm One  ' },
                            { avatar: 'alice-p2.png', name: 'Alice P2', lorebook: 'Other Realm' },
                        ],
                    },
                },
            },
        });
        const dotPath = writeCardPng(charsDir, 'Dot.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: '..', extensions: { world: '' } },
        });
        const v1Path = writeCardPng(charsDir, 'Legacy.png', {
            name: 'Legacy Hero',
            world: 'Old Realm',
        });
        fs.writeFileSync(path.join(charsDir, 'notes.txt'), 'ignore me');

        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');
        const statSpy = jest.spyOn(fs.promises, 'stat');

        // Cold read parses each PNG once.
        const cold = await getCharacterMetadataIndex(charsDir);
        expect(cold.size).toBe(3);
        expect(cold.get('Alice.png')).toEqual({
            mtimeMs: fs.statSync(alicePath).mtimeMs,
            size: fs.statSync(alicePath).size,
            folderName: 'Alice',
            boundWorld: 'Realm One',
            dedicatedPersonaLorebooks: ['Realm One', 'Other Realm'],
        });
        expect(cold.get('Dot.png')).toMatchObject({
            folderName: '',
            boundWorld: '',
            dedicatedPersonaLorebooks: [],
        });
        expect(cold.get('Legacy.png')).toMatchObject({
            folderName: 'Legacy Hero',
            boundWorld: 'Old Realm',
            dedicatedPersonaLorebooks: [],
        });
        expect(readFileSyncSpy).toHaveBeenCalledTimes(3);
        expect(statSpy).toHaveBeenCalledTimes(3);

        // Warm read via owner object reuses cached entries without re-reading PNGs.
        readFileSyncSpy.mockClear();
        statSpy.mockClear();
        const owner = { handle: 'u-meta', directories: { characters: charsDir } };
        const warm = await getCharacterMetadataIndex(owner);
        expect(warm.get('Alice.png')).toEqual(cold.get('Alice.png'));
        expect(readFileSyncSpy).not.toHaveBeenCalled();
        expect(statSpy).toHaveBeenCalledTimes(3);

        // Modifying Alice.png refreshes only Alice.png.
        const oldAliceStat = fs.statSync(alicePath);
        writeCardPng(charsDir, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice Renamed', extensions: { world: 'Realm Two' } },
        });
        const nextMtime = new Date(oldAliceStat.mtimeMs + 2000);
        fs.utimesSync(alicePath, nextMtime, nextMtime);

        readFileSyncSpy.mockClear();
        const refreshed = await getCharacterMetadataIndex(charsDir);
        expect(refreshed.get('Alice.png')).toMatchObject({
            folderName: 'Alice Renamed',
            boundWorld: 'Realm Two',
            dedicatedPersonaLorebooks: [],
        });
        expect(refreshed.get('Legacy.png')).toEqual(cold.get('Legacy.png'));
        expect(readFileSyncSpy).toHaveBeenCalledTimes(1);
        expect(readFileSyncSpy).toHaveBeenCalledWith(alicePath);

        // Deleting Dot.png and Legacy.png drops them from the returned index.
        fs.unlinkSync(dotPath);
        fs.unlinkSync(v1Path);
        readFileSyncSpy.mockClear();
        const afterDelete = await getCharacterMetadataIndex(charsDir);
        expect([...afterDelete.keys()]).toEqual(['Alice.png']);
        expect(readFileSyncSpy).not.toHaveBeenCalled();
    });

    test('invalidateAllCharacterCaches clears targeted entries from characterMetaIndex even when mtimeMs and size match', async () => {
        const charsDir = makeTempCharsDir();
        const alicePath = writeCardPng(charsDir, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', extensions: { world: 'WorldA' } },
        });
        const bobPath = writeCardPng(charsDir, 'Bob.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Bob', extensions: { world: 'WorldB' } },
        });
        const owner = { handle: 'u-inv', directories: { characters: charsDir } };
        const fixedTime = Math.floor(Date.now() / 1000);
        fs.utimesSync(alicePath, fixedTime, fixedTime);
        fs.utimesSync(bobPath, fixedTime, fixedTime);

        const first = await getCharacterMetadataIndex(owner);
        expect(first.get('Alice.png')?.boundWorld).toBe('WorldA');

        // Overwrite Alice.png with same JSON byte length, restore original integer-second mtime,
        // and prime card cache (matching writeCharacterCard's flow) while characterMetaIndex still holds WorldA.
        const origStat = fs.statSync(alicePath);
        const updatedAlice = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', extensions: { world: 'WorldZ' } },
        };
        writeCardPng(charsDir, 'Alice.png', updatedAlice);
        expect(fs.statSync(alicePath).size).toBe(origStat.size);
        fs.utimesSync(alicePath, fixedTime, fixedTime);
        expect(fs.statSync(alicePath).mtimeMs).toBe(origStat.mtimeMs);
        await primeCharacterCardCache(alicePath, JSON.stringify(updatedAlice));

        // Without invalidation, same (mtimeMs, size) hits characterMetaIndex.
        const stillCached = await getCharacterMetadataIndex(owner);
        expect(stillCached.get('Alice.png')?.boundWorld).toBe('WorldA');

        // Clear characterMetaIndex via filePaths/avatars invalidation -> refreshes Alice.png while keeping Bob.png cached.
        invalidateAllCharacterCaches('u-inv', {
            filePaths: [alicePath],
            avatars: ['Alice.png'],
        });

        const statSpy = jest.spyOn(fs.promises, 'stat');
        const reloaded = await getCharacterMetadataIndex(owner);
        expect(reloaded.get('Alice.png')?.boundWorld).toBe('WorldZ');
        expect(reloaded.get('Bob.png')).toEqual(first.get('Bob.png'));
        expect(statSpy).toHaveBeenCalledTimes(2);

        // Also verify avatars-only invalidation when owner.handle was registered.
        const bobStat = fs.statSync(bobPath);
        const updatedBob = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Bob', extensions: { world: 'WorldY' } },
        };
        writeCardPng(charsDir, 'Bob.png', updatedBob);
        expect(fs.statSync(bobPath).size).toBe(bobStat.size);
        fs.utimesSync(bobPath, fixedTime, fixedTime);
        expect(fs.statSync(bobPath).mtimeMs).toBe(bobStat.mtimeMs);
        invalidateCharacterCardMemoryCache([bobPath]);
        await primeCharacterCardCache(bobPath, JSON.stringify(updatedBob));
        invalidateAllCharacterCaches('u-inv', { avatars: ['Bob.png'] });

        const afterAvatarOnly = await getCharacterMetadataIndex(owner);
        expect(afterAvatarOnly.get('Bob.png')?.boundWorld).toBe('WorldY');
    });

    test('coalesces concurrent cold reads on the same directory', async () => {
        const charsDir = makeTempCharsDir();
        writeCardPng(charsDir, 'One.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'One', extensions: { world: '' } },
        });
        writeCardPng(charsDir, 'Two.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Two', extensions: { world: '' } },
        });

        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');
        const [a, b] = await Promise.all([
            getCharacterMetadataIndex(charsDir),
            getCharacterMetadataIndex(charsDir),
        ]);

        expect(a.size).toBe(2);
        expect(b.size).toBe(2);
        expect(readFileSyncSpy).toHaveBeenCalledTimes(2);
    });

    test('isCharacterFolderNameShared resolves shared vs unshared names via cache and respects excludeAvatars and fail-closed errors', async () => {
        const charsDir = makeTempCharsDir();
        writeCardPng(charsDir, 'Alpha.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'SharedName', extensions: {} },
        });
        writeCardPng(charsDir, 'Beta.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'SharedName', extensions: {} },
        });
        writeCardPng(charsDir, 'Gamma.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'SoloName', extensions: {} },
        });
        const owner = { handle: 'u-shared', directories: { characters: charsDir } };

        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');
        expect(await isCharacterFolderNameShared(charsDir, 'SharedName', { excludeAvatars: ['Alpha.png'], owner })).toBe(true);
        expect(readFileSyncSpy).toHaveBeenCalledTimes(3);

        // Subsequent calls reuse cached index with zero synchronous file reads.
        readFileSyncSpy.mockClear();
        expect(await isCharacterFolderNameShared(charsDir, 'SharedName', { excludeAvatars: ['Alpha.png', 'Beta.png'], owner })).toBe(false);
        expect(await isCharacterFolderNameShared(charsDir, 'SoloName', { excludeAvatars: ['Gamma.png'], owner })).toBe(false);
        expect(await isCharacterFolderNameShared(charsDir, 'SoloName', { excludeAvatars: [], owner })).toBe(true);
        expect(readFileSyncSpy).not.toHaveBeenCalled();

        // Plain valid PNGs without character metadata are ignored and do not trigger shared-folder fallback.
        const plainPng = stripCharacterMetadata(SEED_BUFFER);
        fs.writeFileSync(path.join(charsDir, 'current.png'), plainPng);
        const nonCardChunks = extractPng(plainPng);
        nonCardChunks.splice(-1, 0, PNGtext.encode('Comment', 'non-card metadata'));
        fs.writeFileSync(path.join(charsDir, 'caption-only.png'), Buffer.from(encodePng(nonCardChunks)));

        const plainWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const plainIndex = await getCharacterMetadataIndex(owner);
            expect(plainIndex.get('current.png')).toMatchObject({
                folderName: '',
                boundWorld: '',
                dedicatedPersonaLorebooks: [],
                notCharacterCard: true,
            });
            expect(plainIndex.get('current.png')?.error).toBeUndefined();
            expect(plainIndex.get('caption-only.png')?.notCharacterCard).toBe(true);
            expect(plainIndex.get('caption-only.png')?.error).toBeUndefined();

            expect(await isCharacterFolderNameShared(charsDir, 'SoloName', { excludeAvatars: ['Gamma.png'], owner })).toBe(false);
            expect(plainWarnSpy).not.toHaveBeenCalled();
        } finally {
            plainWarnSpy.mockRestore();
        }

        // Corrupt sibling fails closed unless excluded.
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            fs.writeFileSync(path.join(charsDir, 'Broken.png'), 'not-a-png');
            expect(await isCharacterFolderNameShared(charsDir, 'SoloName', { excludeAvatars: ['Gamma.png'], owner })).toBe(true);
            expect(await isCharacterFolderNameShared(charsDir, 'SoloName', { excludeAvatars: ['Gamma.png', 'Broken.png'], owner })).toBe(false);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('assertWorldNotBound runs asynchronously, supports excludeAvatars, and preserves fail-closed binding and parse errors', async () => {
        const charsDir = makeTempCharsDir();
        writeCardPng(charsDir, 'CardA.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'CardA', extensions: { world: 'BoundBook' } },
        });
        writeCardPng(charsDir, 'CardB.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'CardB', extensions: { world: 'BoundBook' } },
        });
        writeCardPng(charsDir, 'CardC.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'CardC', extensions: { world: 'OtherBook' } },
        });
        const owner = { handle: 'u-world', directories: { characters: charsDir } };
        const resolveName = async (name) => (name ? name.trim() : null);

        const readdirSyncSpy = jest.spyOn(fs, 'readdirSync');
        const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');

        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', 'CardA.png', undefined, resolveName, { owner }),
        ).rejects.toThrow(ConflictError);
        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', 'CardA.png', undefined, resolveName, { owner }),
        ).rejects.toMatchObject({ code: 'world_in_use', details: { name: 'BoundBook', avatar: 'CardB.png' } });
        expect(readdirSyncSpy).not.toHaveBeenCalled();

        // Warm call excluding both CardA and CardB via excludeAvatars succeeds with zero sync fs calls.
        readFileSyncSpy.mockClear();
        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', undefined, undefined, resolveName, {
                excludeAvatars: ['CardA.png', 'CardB.png'],
                owner,
            }),
        ).resolves.toBeUndefined();
        expect(readdirSyncSpy).not.toHaveBeenCalled();
        expect(readFileSyncSpy).not.toHaveBeenCalled();

        // Auxiliary settings reference still throws world_in_use even when all binding cards are excluded.
        const settingsWithAux = {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'aux', extraBooks: ['BoundBook'] }],
                },
            },
        };
        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', undefined, settingsWithAux, resolveName, {
                excludeAvatars: ['CardA.png', 'CardB.png'],
                owner,
            }),
        ).rejects.toMatchObject({ code: 'world_in_use', details: { name: 'BoundBook', reference: 'auxiliary' } });

        // Valid PNGs without character metadata cannot bind lorebooks and must not fail ownership checks.
        const plainPng = stripCharacterMetadata(SEED_BUFFER);
        fs.writeFileSync(path.join(charsDir, 'current.png'), plainPng);
        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', undefined, undefined, resolveName, {
                excludeAvatars: ['CardA.png', 'CardB.png'],
                owner,
            }),
        ).resolves.toBeUndefined();

        // Unreadable non-excluded card throws Error (fail-closed), unless excluded.
        fs.writeFileSync(path.join(charsDir, 'Corrupt.png'), 'not-a-png');
        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', undefined, undefined, resolveName, {
                excludeAvatars: ['CardA.png', 'CardB.png'],
                owner,
            }),
        ).rejects.toThrow(/Cannot inspect world book binding in character 'Corrupt\.png'/);

        await expect(
            assertWorldNotBound(charsDir, 'BoundBook', undefined, undefined, resolveName, {
                excludeAvatars: ['CardA.png', 'CardB.png', 'Corrupt.png'],
                owner,
            }),
        ).resolves.toBeUndefined();

        // Dedicated persona lorebook on another character blocks deletion of that world book
        // when deleting a different character, and releases once that character is excluded.
        writeCardPng(charsDir, 'CardDedicated.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'CardDedicated',
                extensions: {
                    luker: {
                        dedicated_personas: [
                            { avatar: 'ded.png', name: 'Knight', lorebook: 'DedicatedOnlyBook' },
                        ],
                    },
                },
            },
        });
        await expect(
            assertWorldNotBound(charsDir, 'DedicatedOnlyBook', 'CardA.png', undefined, resolveName, {
                excludeAvatars: ['Corrupt.png'],
                owner,
            }),
        ).rejects.toMatchObject({ code: 'world_in_use', details: { name: 'DedicatedOnlyBook', avatar: 'CardDedicated.png' } });

        await expect(
            assertWorldNotBound(charsDir, 'DedicatedOnlyBook', undefined, undefined, resolveName, {
                excludeAvatars: ['CardDedicated.png', 'Corrupt.png'],
                owner,
            }),
        ).resolves.toBeUndefined();
    });
});

describe.each([
    { name: 'fs', make: makeTempFsEngineHarness },
    { name: 'sqlite', make: makeTempSqliteEngineHarness },
])('withCompositeWorldMutation on $name engine', ({ make }) => {
    let h;

    beforeEach(async () => {
        h = await make();
        fs.mkdirSync(h.dirs.characters, { recursive: true });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await h.cleanup();
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('executes worldInfoRepo.delete (with and without beforeDelete) and settingsRepo.patch inside one slot without deadlocking while serializing external writers', async () => {
        const worlds = new WorldInfoRepo({ engine: h.engine });
        const settings = new SettingsRepo({ engine: h.engine });
        const owner = { handle: h.handle, directories: h.dirs };

        const vOwned = await worlds.save(h.handle, 'OwnedWorld', { entries: { '1': { content: 'owned' } } });
        await worlds.save(h.handle, 'SecondWorld', { entries: { '2': { content: 'second' } } });
        await worlds.save(h.handle, 'KeepWorld', { entries: { '3': { content: 'keep' } } });
        await settings.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'CardA', extraBooks: ['OwnedWorld'] },
                        { name: 'CardKeep', extraBooks: ['KeepWorld'] },
                    ],
                },
            },
        });
        writeCardPng(h.dirs.characters, 'CardA.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'CardA', extensions: { world: 'OwnedWorld' } },
        });

        let releaseGate;
        const gate = new Promise((resolve) => { releaseGate = resolve; });
        let enteredComposite;
        const insideComposite = new Promise((resolve) => { enteredComposite = resolve; });

        const events = [];

        const compositePromise = withCompositeWorldMutation(
            h.engine,
            h.handle,
            ['OwnedWorld', 'SecondWorld'],
            async ({ catalog, resolveName }) => {
                events.push('composite:start');
                enteredComposite();
                await gate;

                expect(await resolveName('OwnedWorld')).toBe('OwnedWorld');
                expect(catalog.has((await catalog.resolve('OwnedWorld')).locator)).toBe(true);

                // Clean auxiliary reference via SettingsRepo.patch inside the composite slot (must not deadlock).
                await settings.patch(h.handle, [
                    { op: 'replace', path: '/world_info_settings/world_info/charLore', value: [{ name: 'CardKeep', extraBooks: ['KeepWorld'] }] },
                ]);

                // Delete OwnedWorld with beforeDelete using assertWorldNotBound excluding CardA.png.
                const deletedOwned = await worlds.delete(h.handle, 'OwnedWorld', {
                    expectedVersion: vOwned,
                    beforeDelete: async (deleteResolveName) => {
                        await assertWorldNotBound(
                            h.dirs.characters,
                            'OwnedWorld',
                            undefined,
                            await settings.get(h.handle),
                            deleteResolveName,
                            { excludeAvatars: ['CardA.png'], owner },
                        );
                    },
                });
                expect(deletedOwned).toBe(true);

                // Delete SecondWorld without expectedVersion/beforeDelete inside the same composite slot.
                const deletedSecond = await worlds.delete(h.handle, 'SecondWorld');
                expect(deletedSecond).toBe(true);

                events.push('composite:end');
                return 'composite-done';
            },
        );

        await insideComposite;

        // Concurrent external writer attempting to bind OwnedWorld must serialize behind composite and reject with world_deleted.
        let externalSettled = false;
        const externalBadWrite = withWorldReferenceOperation(h.engine, h.handle, () =>
            withWorldReferenceWrite(h.engine, h.handle, async (assertReferences) => {
                events.push('external-bad:start');
                await assertReferences(['OwnedWorld']);
                externalSettled = true;
            }),
        ).then(
            () => ({ ok: true }),
            (error) => {
                externalSettled = true;
                return { ok: false, code: error.code };
            },
        );

        // Concurrent external settings.save referencing surviving KeepWorld must also serialize behind composite, then succeed.
        const externalGoodWrite = settings.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'CardKeep', extraBooks: ['KeepWorld'] }],
                },
            },
            marker: 'after-composite',
        }).then(() => {
            events.push('external-good:done');
            return { ok: true };
        });

        // Different handle must NOT be blocked by composite mutation on h.handle.
        const otherHandleWrite = withWorldReferenceWrite(h.engine, 'other-user', async () => {
            events.push('other-user:done');
            return true;
        });
        expect(await otherHandleWrite).toBe(true);

        // Yield microtasks — neither external same-handle write may overtake composite while gate is held.
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(externalSettled).toBe(false);
        expect(events).toEqual(['composite:start', 'other-user:done']);

        releaseGate();

        expect(await compositePromise).toBe('composite-done');
        expect(await externalBadWrite).toEqual({ ok: false, code: 'world_deleted' });
        expect(await externalGoodWrite).toEqual({ ok: true });

        expect(events).toEqual([
            'composite:start',
            'other-user:done',
            'composite:end',
            'external-bad:start',
            'external-good:done',
        ]);
        expect(await worlds.get(h.handle, 'OwnedWorld')).toBeNull();
        expect(await worlds.get(h.handle, 'SecondWorld')).toBeNull();
        expect(await worlds.get(h.handle, 'KeepWorld')).toEqual({ entries: { '3': { content: 'keep' } } });
        expect((await settings.get(h.handle)).marker).toBe('after-composite');
    });

    test('refused or aborted composite world deletion does not block waiting external writes', async () => {
        const worlds = new WorldInfoRepo({ engine: h.engine });
        const settings = new SettingsRepo({ engine: h.engine });
        const version = await worlds.save(h.handle, 'SurvivorWorld', { entries: {} });
        writeCardPng(h.dirs.characters, 'Keeper.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Keeper', extensions: { world: 'SurvivorWorld' } },
        });

        let releaseGate;
        const gate = new Promise((resolve) => { releaseGate = resolve; });
        let entered;
        const enteredPromise = new Promise((resolve) => { entered = resolve; });

        const compositePromise = withCompositeWorldMutation(
            h.engine,
            h.handle,
            ['SurvivorWorld'],
            async () => {
                entered();
                await gate;
                await worlds.delete(h.handle, 'SurvivorWorld', {
                    expectedVersion: version,
                    beforeDelete: async (resolveName) => {
                        await assertWorldNotBound(h.dirs.characters, 'SurvivorWorld', undefined, undefined, resolveName);
                    },
                });
            },
        );

        await enteredPromise;

        const waitingSave = settings.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'aux', extraBooks: ['SurvivorWorld'] }],
                },
            },
        });

        releaseGate();

        await expect(compositePromise).rejects.toMatchObject({ code: 'world_in_use' });
        await expect(waitingSave).resolves.toBeUndefined();
        expect(await worlds.get(h.handle, 'SurvivorWorld')).toEqual({ entries: {} });
    });

    test('createWorldIdentityResolver works with composite catalog inside task', async () => {
        const worlds = new WorldInfoRepo({ engine: h.engine });
        await worlds.save(h.handle, 'TargetBook', { entries: {} });

        const resolved = await withCompositeWorldMutation(
            h.engine,
            h.handle,
            ['TargetBook'],
            async ({ catalog, resolveName }) => {
                const viaArg = await resolveName('TargetBook');
                const viaHelper = await createWorldIdentityResolver(catalog)('TargetBook');
                return { viaArg, viaHelper };
            },
        );

        expect(resolved).toEqual({ viaArg: 'TargetBook', viaHelper: 'TargetBook' });
    });

    test('beforeDelete throwing TransactionOutcomeUnknownError inside composite slot classifies deletion as refused rather than unknown', async () => {
        const worlds = new WorldInfoRepo({ engine: h.engine });
        const settings = new SettingsRepo({ engine: h.engine });
        await worlds.save(h.handle, 'OwnedWorld', { entries: { '1': { content: 'keep' } } });

        let releaseGate;
        const gate = new Promise((resolve) => { releaseGate = resolve; });
        let entered;
        const enteredPromise = new Promise((resolve) => { entered = resolve; });

        const compositePromise = withCompositeWorldMutation(
            h.engine,
            h.handle,
            ['OwnedWorld'],
            async () => {
                entered();
                await gate;
                await worlds.delete(h.handle, 'OwnedWorld', {
                    beforeDelete: async () => {
                        throw new TransactionOutcomeUnknownError('COMMIT', new Error('simulated beforeDelete error'));
                    },
                });
            },
        );

        await enteredPromise;

        const waitingSave = settings.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'adopter', extraBooks: ['OwnedWorld'] }],
                },
            },
        });

        releaseGate();

        await expect(compositePromise).rejects.toBeInstanceOf(TransactionOutcomeUnknownError);
        await expect(waitingSave).resolves.toBeUndefined();
        expect(await worlds.get(h.handle, 'OwnedWorld')).toEqual({ entries: { '1': { content: 'keep' } } });
    });

    test('pre-registered world created inside composite task captures fresh identity when deleted in the same slot', async () => {
        const worlds = new WorldInfoRepo({ engine: h.engine });
        const settings = new SettingsRepo({ engine: h.engine });

        let releaseGate;
        const gate = new Promise((resolve) => { releaseGate = resolve; });
        let entered;
        const enteredPromise = new Promise((resolve) => { entered = resolve; });
        let resolvedInBeforeDelete;
        let deletedResult;

        const compositePromise = withCompositeWorldMutation(
            h.engine,
            h.handle,
            ['CreatedInTask'],
            async () => {
                entered();
                await gate;
                const version = await worlds.save(h.handle, 'CreatedInTask', { entries: { '1': { content: 'fresh' } } });
                deletedResult = await worlds.delete(h.handle, 'CreatedInTask', {
                    expectedVersion: version,
                    beforeDelete: async (resolveName) => {
                        resolvedInBeforeDelete = await resolveName('CreatedInTask');
                    },
                });
            },
        );

        await enteredPromise;

        const waitingBadSave = settings.save(h.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'adopter', extraBooks: ['CreatedInTask'] }],
                },
            },
        }).then(
            () => ({ ok: true }),
            (error) => ({ ok: false, code: error.code }),
        );

        releaseGate();

        await expect(compositePromise).resolves.toBeUndefined();
        expect(resolvedInBeforeDelete).toBe('CreatedInTask');
        expect(deletedResult).toBe(true);
        expect(await worlds.get(h.handle, 'CreatedInTask')).toBeNull();
        expect(await waitingBadSave).toEqual({ ok: false, code: 'world_deleted' });
    });
});
