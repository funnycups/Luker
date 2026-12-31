import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import AdmZip from 'adm-zip';

import { USER_DIRECTORY_TEMPLATE } from '../src/constants.js';
import encodePng from '../src/png/encode.js';
import extractPng from '../src/png/extract.js';
import { read as readCardChunk, stripCharacterMetadata, write as writeCardChunk } from '../src/character-card-parser.js';
import {
    diskCache,
    getCachedCharacterResourceView,
    getCharacterMetadataIndex,
    invalidateAllCharacterCaches,
    primeCharacterCardCache,
    readCharacterData,
    rememberCharacterResourceView,
} from '../src/characters/cache.js';
import {
    CharacterForbiddenError,
    CharacterInvalidResourceError,
    CharacterNotFoundError,
    CharacterValidationError,
} from '../src/characters/errors.js';
import {
    importFromByaf,
    importFromCharX,
    importFromJson,
    importFromPng,
    importFromYaml,
} from '../src/characters/importers.js';
import {
    bulkMergeCharacterAttributes,
    createCharacter,
    deleteCharacter,
    deleteCharacterState,
    duplicateCharacter,
    editCharacter,
    editCharacterAttribute,
    editCharacterAvatar,
    exportCharacter,
    getCharacter,
    getCharacterResourceView,
    getCharacterRuntimeMeta,
    getCharacterSnapshot,
    getCharacterState,
    getCharacterStateBatch,
    getCharactersSnapshot,
    importCharacter,
    listCharacterChats,
    mergeCharacterAttributes,
    patchCharacter,
    patchCharacterState,
    renameCharacter,
    resolveUniqueCharacterName,
    setCharacterState,
    writeCharacterCard,
} from '../src/characters/service.js';
import { UNSET_SENTINEL } from '../src/characters/transforms.js';
import { invalidateRecentChatIndex } from '../src/chats/recent-index.js';
import { ConflictError, PatchTestFailedError, UnsupportedPatchOpError } from '../src/storage/errors.js';
import { getFileVersion } from '../src/storage/file-version.js';
import { getChatRepo, getStorageEngine, getWorldInfoRepo, initStorage } from '../src/storage/index.js';
import { setDirtyListener } from '../src/sync/in-progress-gate.js';

const seedPath = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const HEADER = { user_name: 'Tester', character_name: 'Alice', chat_metadata: {} };
const MESSAGES = [{ name: 'User', is_user: true, mes: 'hi' }, { name: 'Alice', is_user: false, mes: 'hello' }];

let suitePreviousDataRoot;
let suiteCacheRoot;

beforeAll(() => {
    suitePreviousDataRoot = globalThis.DATA_ROOT;
    suiteCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-char-service-cache-'));
    globalThis.DATA_ROOT = suiteCacheRoot;
});

afterAll(() => {
    diskCache.dispose();
    globalThis.DATA_ROOT = suitePreviousDataRoot;
    fs.rmSync(suiteCacheRoot, { recursive: true, force: true });
});

function buildUserDirectories(userRoot) {
    return Object.fromEntries(
        Object.entries(USER_DIRECTORY_TEMPLATE).map(([key, rel]) => [key, rel ? path.join(userRoot, rel) : userRoot]),
    );
}

function seedCardFile(charsDir, fileName, card) {
    fs.mkdirSync(charsDir, { recursive: true });
    const seed = fs.readFileSync(seedPath);
    const png = writeCardChunk(seed, JSON.stringify(card));
    const filePath = path.join(charsDir, fileName);
    fs.writeFileSync(filePath, png);
    return filePath;
}

function seedV2OnlyCardFile(charsDir, fileName, card) {
    fs.mkdirSync(charsDir, { recursive: true });
    const cleanSeed = stripCharacterMetadata(fs.readFileSync(seedPath));
    const chunks = extractPng(cleanSeed);
    const base64V2 = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
    const textChunkData = Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(base64V2, 'latin1')]);
    chunks.splice(-1, 0, { name: 'tEXt', data: textChunkData });
    const filePath = path.join(charsDir, fileName);
    fs.writeFileSync(filePath, encodePng(chunks));
    return filePath;
}

function makeByafBuffer(name = 'Halden the Quill-Keeper') {
    const manifest = {
        formatVersion: 1,
        characters: ['character/halden.json'],
        scenarios: ['scenario/stairwell.json'],
        author: { name: 'service-test', backyardURL: '' },
    };
    const character = {
        name,
        displayName: name,
        persona: 'A quiet archivist.',
        isNSFW: false,
        images: [{ path: '../image/halden.png', label: '' }],
        loreItems: [],
    };
    const scenario = {
        title: 'Stairwell',
        narrative: 'Library stairwell',
        firstMessages: [{ text: 'Welcome to the archive.' }],
        exampleMessages: [],
        formattingInstructions: '',
        messages: [],
    };
    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
    zip.addFile('character/halden.json', Buffer.from(JSON.stringify(character), 'utf8'));
    zip.addFile('scenario/stairwell.json', Buffer.from(JSON.stringify(scenario), 'utf8'));
    zip.addFile('image/halden.png', fs.readFileSync(seedPath));
    return zip.toBuffer();
}

function makeCharXBuffer(name = 'CharX Hero') {
    const card = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
            name,
            description: 'Imported from CharX',
            personality: '',
            scenario: '',
            first_mes: 'Hello from CharX',
            mes_example: '',
            extensions: {},
            assets: [
                { type: 'icon', name: 'main', ext: 'png', uri: 'embeded://assets/icon/main.png' },
            ],
        },
    };
    const zip = new AdmZip();
    zip.addFile('card.json', Buffer.from(JSON.stringify(card), 'utf8'));
    zip.addFile('assets/icon/main.png', fs.readFileSync(seedPath));
    return zip.toBuffer();
}

describe.each([
    { name: 'fs', mode: 'fs' },
    { name: 'sqlite', mode: 'sqlite' },
])('src/characters/service.js & importers.js on $name engine', ({ mode }) => {
    const handle = 'default-user';
    let tmpRoot;
    let directories;
    let owner;
    let dirtyEvents;

    beforeEach(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-char-service-${mode}-`));
        const userRoot = path.join(tmpRoot, handle);
        directories = buildUserDirectories(userRoot);
        for (const dirPath of [
            directories.root,
            directories.characters,
            directories.chats,
            directories.cardApps,
            directories.worlds,
            directories.userImages,
            directories.thumbnailsAvatar,
            directories.groups,
            directories.groupChats,
            directories.backups,
        ]) {
            fs.mkdirSync(dirPath, { recursive: true });
        }

        await initStorage({
            mode,
            directoriesByHandle: (requestedHandle) => {
                if (requestedHandle === handle) return directories;
                throw new Error(`Unknown handle: ${requestedHandle}`);
            },
        });

        owner = { handle, directories };
        dirtyEvents = [];
        setDirtyListener((info) => dirtyEvents.push(info));
    });

    afterEach(async () => {
        setDirtyListener(null);
        await invalidateRecentChatIndex(owner);
        invalidateAllCharacterCaches(handle, {
            filePaths: fs.existsSync(directories.characters)
                ? fs.readdirSync(directories.characters).map((name) => path.join(directories.characters, name))
                : [],
            avatars: fs.existsSync(directories.characters)
                ? fs.readdirSync(directories.characters)
                : [],
        });
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('createCharacter does not create an empty chats/<internalName> directory on disk', async () => {
        const created = await createCharacter(owner, {
            body: { ch_name: 'Aria', description: 'Archivist' },
        });

        expect(created.avatarName).toBe('Aria.png');
        expect(typeof created.version).toBe('string');
        expect(fs.existsSync(path.join(directories.characters, 'Aria.png'))).toBe(true);
        expect(fs.existsSync(path.join(directories.chats, 'Aria'))).toBe(false);
    });

    test('resolveUniqueCharacterName detects orphaned ChatRepo chats after deleteCharacter(deleteChats: false)', async () => {
        await createCharacter(owner, { body: { ch_name: 'Alice', description: 'v1' } });
        await getChatRepo().save(handle, 'Alice', 'orphan-chat', HEADER, MESSAGES, null);

        await deleteCharacter(owner, { avatarUrl: 'Alice.png', deleteChats: false });
        expect(fs.existsSync(path.join(directories.characters, 'Alice.png'))).toBe(false);

        const remaining = await getChatRepo().listForCharacter(handle, 'Alice', { limit: 1 });
        expect(remaining).toHaveLength(1);

        expect(await resolveUniqueCharacterName(owner, 'Alice')).toBe('Alice1');

        const recreated = await createCharacter(owner, { body: { ch_name: 'Alice', description: 'v2' } });
        expect(recreated.avatarName).toBe('Alice1.png');
        expect(fs.existsSync(path.join(directories.characters, 'Alice1.png'))).toBe(true);
    });

    test('resolveUniqueCharacterName checks cardApps collisions, excludeInternalName, and partial directories', async () => {
        fs.mkdirSync(path.join(directories.cardApps, 'AppBound'), { recursive: true });
        expect(await resolveUniqueCharacterName(owner, 'AppBound')).toBe('AppBound1');
        expect(await resolveUniqueCharacterName(owner, 'AppBound', { excludeInternalName: 'AppBound' })).toBe('AppBound');

        const partialOwner = { directories: { characters: directories.characters } };
        seedCardFile(directories.characters, 'Existing.png', { spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Existing' } });
        expect(await resolveUniqueCharacterName(partialOwner, 'Existing')).toBe('Existing1');
    });

    test('getCharacter returns real non-zero date_last_chat matching getCharactersSnapshot', async () => {
        await createCharacter(owner, { body: { ch_name: 'Alice', description: 'hello' } });
        await getChatRepo().save(handle, 'Alice', 'main', HEADER, MESSAGES, null);

        const single = await getCharacter(owner, 'Alice.png');
        const list = await getCharactersSnapshot(owner, { shallow: false });
        const listed = list.find((entry) => entry.avatar === 'Alice.png');

        expect(listed).toBeDefined();
        expect(single.date_last_chat).toBeGreaterThan(0);
        expect(single.date_last_chat).toBe(listed.date_last_chat);

        const meta = await getCharacterRuntimeMeta(owner, 'Alice.png');
        expect(meta.date_last_chat).toBe(single.date_last_chat);
        expect(meta.date_added).toBe(single.date_added);
        expect(meta.chat_size).toBe(single.chat_size);

        const viewEntryBefore = await getCharacterResourceView(owner, 'Alice.png');
        expect(viewEntryBefore.raw).toBe(single.json_data);

        await getChatRepo().save(handle, 'Alice', 'second', HEADER, MESSAGES, null);
        const viewEntryAfter = await getCharacterResourceView(owner, 'Alice.png');
        expect(viewEntryAfter).toBe(viewEntryBefore);

        await expect(getCharacterRuntimeMeta(owner, 'Missing.png')).rejects.toBeInstanceOf(CharacterNotFoundError);
        await expect(getCharacterResourceView(owner, 'Missing.png')).rejects.toBeInstanceOf(CharacterNotFoundError);
        fs.writeFileSync(path.join(directories.characters, 'Broken.png'), 'not-a-png');
        await expect(getCharacterResourceView(owner, 'Broken.png')).rejects.toBeInstanceOf(CharacterInvalidResourceError);
    });

    test('patchCharacter preserves V2/V3 untouched fields/extensions (normalize: false) and rejects forbidden paths or empty names', async () => {
        const cardPath = seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            unknown_root: { keep: 'yes' },
            data: {
                name: 'Alice',
                description: 'old',
                extensions: { custom_plugin: { preserved: true } },
                character_book: { name: 'book', entries: [{ content: 'entry' }] },
            },
        });

        await patchCharacter(owner, {
            avatarUrl: 'Alice.png',
            operations: [{ op: 'replace', path: '/data/description', value: 'new' }],
        });

        const after = JSON.parse(readCardChunk(fs.readFileSync(cardPath)));
        expect(after.spec).toBe('chara_card_v3');
        expect(after.unknown_root).toEqual({ keep: 'yes' });
        expect(after.data.description).toBe('new');
        expect(after.data.extensions).toEqual({ custom_plugin: { preserved: true } });
        expect(after.data.character_book).toEqual({ name: 'book', entries: [{ content: 'entry' }] });

        await expect(patchCharacter(owner, {
            avatarUrl: 'Alice.png',
            operations: [{ op: 'add', path: '/data/extensions', value: {} }],
        })).rejects.toBeInstanceOf(CharacterValidationError);

        await expect(patchCharacter(owner, {
            avatarUrl: 'Alice.png',
            operations: [{ op: 'add', path: '/data/extensions/custom_plugin/preserved', value: false }],
        })).rejects.toBeInstanceOf(CharacterValidationError);

        await expect(patchCharacter(owner, {
            avatarUrl: 'Alice.png',
            operations: [{ op: 'add', path: '/data/__proto__/polluted', value: true }],
        })).rejects.toBeInstanceOf(CharacterValidationError);

        const origHasOwnCall = Object.prototype.hasOwnProperty.call;
        const origPushCall = Array.prototype.push.call;
        try {
            await expect(patchCharacter(owner, {
                avatarUrl: 'Alice.png',
                operations: [{ op: 'replace', path: '/data/hasOwnProperty/call', value: 'pwn' }],
            })).rejects.toBeInstanceOf(CharacterValidationError);

            await expect(patchCharacter(owner, {
                avatarUrl: 'Alice.png',
                operations: [{ op: 'replace', path: '/data/toString/call', value: 'pwn' }],
            })).rejects.toBeInstanceOf(CharacterValidationError);

            await expect(patchCharacter(owner, {
                avatarUrl: 'Alice.png',
                operations: [{ op: 'replace', path: '/data/character_book/entries/push/call', value: 'pwn' }],
            })).rejects.toBeInstanceOf(UnsupportedPatchOpError);

            expect(Object.prototype.hasOwnProperty.call).toBe(origHasOwnCall);
            expect(Array.prototype.push.call).toBe(origPushCall);
        } finally {
            Object.prototype.hasOwnProperty.call = origHasOwnCall;
            Array.prototype.push.call = origPushCall;
        }

        await expect(patchCharacter(owner, {
            avatarUrl: 'Alice.png',
            operations: [{ op: 'replace', path: '/data/name', value: '   ' }],
        })).rejects.toBeInstanceOf(CharacterValidationError);

        await expect(patchCharacter(owner, {
            avatarUrl: 'Alice.png',
            operations: [{ op: 'replace', path: '/data/name', value: '.' }],
        })).rejects.toBeInstanceOf(CharacterValidationError);

        expect({}.polluted).toBeUndefined();
    });

    test('mergeCharacterAttributes handles replacePaths, UNSET_SENTINEL, and OCC ConflictError; bulkMergeCharacterAttributes filters and isolates failures', async () => {
        const worldVersion = await getWorldInfoRepo().save(handle, 'SharedWorld', { entries: {} });
        const alicePath = seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Alice',
                description: 'orig',
                personality: '',
                scenario: '',
                first_mes: 'hi',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: [],
                creator: '',
                character_version: '',
                extensions: {
                    world: 'SharedWorld',
                    plugin_a: { keep: 1, drop: 2, replaceMe: { stale: true, extra: 1 } },
                },
            },
        });
        const v0 = getFileVersion(alicePath);

        const merged = await mergeCharacterAttributes(owner, {
            update: {
                avatar: 'Alice.png',
                replacePaths: ['data.extensions.plugin_a.replaceMe'],
                ifMatch: {
                    characterVersion: v0,
                    world: { name: 'SharedWorld', version: worldVersion },
                },
                data: {
                    extensions: {
                        plugin_a: {
                            drop: UNSET_SENTINEL,
                            replaceMe: { fresh: true },
                        },
                    },
                },
            },
        });
        expect(merged.version).not.toBe(v0);

        const savedAlice = JSON.parse(readCardChunk(fs.readFileSync(alicePath)));
        expect(savedAlice.data.extensions.plugin_a).toEqual({
            keep: 1,
            replaceMe: { fresh: true },
        });

        await expect(mergeCharacterAttributes(owner, {
            update: {
                avatar: 'Alice.png',
                ifMatch: {
                    characterVersion: v0,
                    world: { name: 'SharedWorld', version: worldVersion },
                },
                data: { description: 'stale' },
            },
        })).rejects.toBeInstanceOf(ConflictError);

        seedCardFile(directories.characters, 'Bob.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Bob',
                description: 'bob',
                personality: '',
                scenario: '',
                first_mes: '',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: [],
                creator: '',
                character_version: '',
                extensions: { optIn: true },
            },
        });
        seedCardFile(directories.characters, 'SkipMe.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'SkipMe',
                description: 'skip',
                personality: '',
                scenario: '',
                first_mes: '',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: [],
                creator: '',
                character_version: '',
                extensions: {},
            },
        });
        fs.writeFileSync(path.join(directories.characters, 'Corrupt.png'), 'bad-png');

        const bulk = await bulkMergeCharacterAttributes(owner, {
            avatars: ['Bob.png', 'SkipMe.png', 'Corrupt.png'],
            filter: { path: 'data.extensions.optIn' },
            data: { data: { description: 'bulk-updated' } },
        });
        expect(bulk).toEqual({
            updated: ['Bob.png'],
            skipped: ['SkipMe.png'],
            failed: ['Corrupt.png'],
        });

        // Rejects prototype-chain field/replacePaths/filter paths across edit/merge/bulk-merge
        const origHasOwnCall = Object.prototype.hasOwnProperty.call;
        const origPushCall = Array.prototype.push.call;
        try {
            for (const badField of [
                'hasOwnProperty.call',
                'data.extensions.hasOwnProperty.call',
                '__proto__.polluted',
                'data.tags.push.call',
            ]) {
                await expect(editCharacterAttribute(owner, {
                    avatarUrl: 'Alice.png',
                    chName: 'Alice',
                    field: badField,
                    value: 'pwn',
                })).rejects.toBeInstanceOf(CharacterValidationError);
            }

            await expect(mergeCharacterAttributes(owner, {
                update: {
                    avatar: 'Alice.png',
                    replacePaths: ['data.extensions.hasOwnProperty.call'],
                    data: { extensions: {} },
                },
            })).rejects.toBeInstanceOf(CharacterValidationError);

            await expect(bulkMergeCharacterAttributes(owner, {
                avatars: ['Bob.png'],
                filter: { path: 'hasOwnProperty.call' },
                data: { data: { description: 'nope' } },
            })).rejects.toBeInstanceOf(CharacterValidationError);

            await expect(bulkMergeCharacterAttributes(owner, {
                avatars: ['Bob.png'],
                replacePaths: ['data.extensions.hasOwnProperty.call'],
                data: { data: { description: 'nope' } },
            })).rejects.toBeInstanceOf(CharacterValidationError);

            // Legitimate nested array element edit still works
            await editCharacterAttribute(owner, {
                avatarUrl: 'Alice.png',
                chName: 'Alice',
                field: 'data.extensions.plugin_a.keep',
                value: 2,
            });
            expect(JSON.parse(readCardChunk(fs.readFileSync(alicePath))).data.extensions.plugin_a.keep).toBe(2);

            expect(Object.prototype.hasOwnProperty.call).toBe(origHasOwnCall);
            expect(Array.prototype.push.call).toBe(origPushCall);
        } finally {
            Object.prototype.hasOwnProperty.call = origHasOwnCall;
            Array.prototype.push.call = origPushCall;
        }
    });

    test('mergeCharacterAttributes and bulkMergeCharacterAttributes normalize merged data.character_book without extensions on V2-only cards', async () => {
        const makeV2OnlyCard = (name) => ({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name,
                description: 'desc',
                personality: '',
                scenario: '',
                first_mes: 'hi',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: [],
                creator: '',
                character_version: '',
                extensions: {},
            },
        });

        const singlePath = seedV2OnlyCardFile(directories.characters, 'SingleBook.png', makeV2OnlyCard('SingleBook'));
        const bulkPath = seedV2OnlyCardFile(directories.characters, 'BulkBook.png', makeV2OnlyCard('BulkBook'));

        await mergeCharacterAttributes(owner, {
            update: {
                avatar: 'SingleBook.png',
                data: {
                    character_book: {
                        name: 'Single Lore',
                        entries: [{ id: 1, keys: ['a'], content: 'b', enabled: true }],
                    },
                },
            },
        });
        const savedSingle = JSON.parse(readCardChunk(fs.readFileSync(singlePath)));
        expect(savedSingle.data.character_book).toEqual({
            name: 'Single Lore',
            entries: [{ id: 1, keys: ['a'], content: 'b', enabled: true }],
            extensions: {},
        });

        const bulkResult = await bulkMergeCharacterAttributes(owner, {
            avatars: ['BulkBook.png'],
            data: {
                data: {
                    character_book: {
                        name: 'Bulk Lore',
                        entries: [],
                    },
                },
            },
        });
        expect(bulkResult).toEqual({ updated: ['BulkBook.png'], skipped: [], failed: [] });
        const savedBulk = JSON.parse(readCardChunk(fs.readFileSync(bulkPath)));
        expect(savedBulk.data.character_book).toEqual({
            name: 'Bulk Lore',
            entries: [],
            extensions: {},
        });
    });

    test('renameCharacter migrates ChatRepo chats, cardApps, state sidecars, and invalidates old thumbnail and caches', async () => {
        const oldPath = seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'original', extensions: {} },
        });
        await getChatRepo().save(handle, 'Alice', 'session-1', HEADER, MESSAGES, null);
        fs.mkdirSync(path.join(directories.cardApps, 'Alice'), { recursive: true });
        fs.writeFileSync(path.join(directories.cardApps, 'Alice', 'index.js'), 'console.log(1);');
        await setCharacterState(owner, { avatarUrl: 'Alice.png', namespace: 'panel', data: { step: 3 } });

        const oldThumb = path.join(directories.thumbnailsAvatar, 'Alice.png');
        fs.writeFileSync(oldThumb, 'stale-thumb');

        // Warm both readCharacterData memory cache and characterResourceViews
        const oldStat = fs.statSync(oldPath);
        await readCharacterData(oldPath);
        await getCharacterResourceView(owner, 'Alice.png');
        expect(getCachedCharacterResourceView(handle, 'Alice.png')).toBeDefined();

        const renamed = await renameCharacter(owner, { avatarUrl: 'Alice.png', newName: 'Alicia' });
        expect(renamed).toEqual({ avatar: 'Alicia.png' });

        expect(fs.existsSync(oldPath)).toBe(false);
        expect(fs.existsSync(path.join(directories.characters, 'Alicia.png'))).toBe(true);
        expect(fs.existsSync(oldThumb)).toBe(false);
        expect(getCachedCharacterResourceView(handle, 'Alice.png')).toBeUndefined();
        await expect(getCharacterResourceView(owner, 'Alice.png')).rejects.toBeInstanceOf(CharacterNotFoundError);

        // Verify memoryCache for oldPath was invalidated (even if recreated with identical mtime)
        seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'RebornAlice', description: 'fresh', extensions: {} },
        });
        fs.utimesSync(oldPath, oldStat.atime, oldStat.mtime);
        const freshRead = await readCharacterData(oldPath);
        expect(JSON.parse(freshRead).data.name).toBe('RebornAlice');
        fs.unlinkSync(oldPath);

        const newChats = await getChatRepo().listForCharacter(handle, 'Alicia');
        expect(newChats.map((c) => c.key.name)).toEqual(['session-1']);
        expect(await getChatRepo().listForCharacter(handle, 'Alice')).toEqual([]);

        expect(fs.existsSync(path.join(directories.cardApps, 'Alice'))).toBe(false);
        expect(fs.readFileSync(path.join(directories.cardApps, 'Alicia', 'index.js'), 'utf8')).toBe('console.log(1);');
        expect(await getCharacterState(owner, 'Alicia.png', 'panel')).toEqual({ step: 3 });
        expect(fs.existsSync(path.join(directories.characters, 'Alice.state.panel.json'))).toBe(false);
    });

    test('deleteCharacter enforces asset cascade, shared-name fail-closed protection, forbidden unsanitized names, and cache invalidation', async () => {
        for (const forbiddenAvatar of ['Bad:Name.png', '.', '..', 'foo\\bar.png']) {
            await expect(deleteCharacter(owner, { avatarUrl: forbiddenAvatar })).rejects.toBeInstanceOf(CharacterForbiddenError);
        }

        const alicePath = seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'SharedName', description: 'first', extensions: {} },
        });
        seedCardFile(directories.characters, 'AliceCopy.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'SharedName', description: 'second', extensions: {} },
        });

        const sharedSprites = path.join(directories.characters, 'SharedName');
        const sharedGallery = path.join(directories.userImages, 'SharedName');
        fs.mkdirSync(sharedSprites, { recursive: true });
        fs.writeFileSync(path.join(sharedSprites, 'happy.png'), 'sprite');
        fs.mkdirSync(sharedGallery, { recursive: true });
        fs.writeFileSync(path.join(sharedGallery, 'cg.png'), 'cg');

        const aliceStat = fs.statSync(alicePath);
        await readCharacterData(alicePath);
        await getCharacterResourceView(owner, 'Alice.png');
        expect(getCachedCharacterResourceView(handle, 'Alice.png')).toBeDefined();

        // Shared folder name must NOT be deleted while AliceCopy still points to SharedName
        await deleteCharacter(owner, { avatarUrl: 'Alice.png' });
        expect(fs.existsSync(alicePath)).toBe(false);
        expect(getCachedCharacterResourceView(handle, 'Alice.png')).toBeUndefined();

        // Verify memoryCache for alicePath was invalidated
        seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'FreshAlice', description: 'reborn', extensions: {} },
        });
        fs.utimesSync(alicePath, aliceStat.atime, aliceStat.mtime);
        expect(JSON.parse(await readCharacterData(alicePath)).data.name).toBe('FreshAlice');
        fs.unlinkSync(alicePath);
        expect(fs.existsSync(path.join(sharedSprites, 'happy.png'))).toBe(true);
        expect(fs.existsSync(path.join(sharedGallery, 'cg.png'))).toBe(true);

        // With skipAssetCascade: true, even an unshared folder is preserved
        await deleteCharacter(owner, { avatarUrl: 'AliceCopy.png', skipAssetCascade: true });
        expect(fs.existsSync(path.join(sharedGallery, 'cg.png'))).toBe(true);

        // Now unshared Solo card with CardApp, state sidecars, thumbnail, and chats cascades completely
        const soloPath = seedCardFile(directories.characters, 'Solo.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'SoloFolder', description: 'solo', extensions: {} },
        });
        fs.mkdirSync(path.join(directories.characters, 'SoloFolder'), { recursive: true });
        fs.mkdirSync(path.join(directories.userImages, 'SoloFolder'), { recursive: true });
        fs.mkdirSync(path.join(directories.cardApps, 'Solo'), { recursive: true });
        fs.writeFileSync(path.join(directories.thumbnailsAvatar, 'Solo.png'), 'thumb');
        await setCharacterState(owner, { avatarUrl: 'Solo.png', namespace: 'mem', data: { k: 1 } });
        await getChatRepo().save(handle, 'Solo', 'solo-chat', HEADER, MESSAGES, null);
        await getCharacterResourceView(owner, 'Solo.png');

        await deleteCharacter(owner, { avatarUrl: 'Solo.png', deleteChats: true });
        expect(fs.existsSync(soloPath)).toBe(false);
        expect(fs.existsSync(path.join(directories.characters, 'SoloFolder'))).toBe(false);
        expect(fs.existsSync(path.join(directories.userImages, 'SoloFolder'))).toBe(false);
        expect(fs.existsSync(path.join(directories.cardApps, 'Solo'))).toBe(false);
        expect(fs.existsSync(path.join(directories.thumbnailsAvatar, 'Solo.png'))).toBe(false);
        expect(fs.existsSync(path.join(directories.characters, 'Solo.state.mem.json'))).toBe(false);
        expect(getCachedCharacterResourceView(handle, 'Solo.png')).toBeUndefined();
        expect(await getChatRepo().listForCharacter(handle, 'Solo')).toEqual([]);
    });

    test('exportCharacter shares one pipeline for PNG/JSON, never mutates on-disk card, cleans embedded_skills_source, and emits warnings', async () => {
        const storedEmbed = { version: 1, items: [{ bundleFormat: 'inline-files-v1', name: 'stale', files: [] }] };
        const cardPath = seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Alice',
                description: 'exportable',
                extensions: {
                    world: 'MissingWorld',
                    luker: {
                        embedded_skills_source: storedEmbed,
                        bound_preset: {
                            temperature: 0.7,
                            extensions: { luker: { embedded_skills_source: storedEmbed } },
                        },
                    },
                },
            },
        });
        const beforeBytes = fs.readFileSync(cardPath);

        const jsonExport = await exportCharacter(owner, 'Alice.png', { format: 'json', includeSkills: false });
        expect(jsonExport.format).toBe('json');
        expect(jsonExport.warnings).toEqual([{ reason: 'world_not_found', name: 'MissingWorld' }]);
        const exportedJsonCard = JSON.parse(jsonExport.json);
        expect(exportedJsonCard.data.extensions.luker.embedded_skills_source).toBeUndefined();
        expect(exportedJsonCard.data.extensions.luker.bound_preset.extensions.luker.embedded_skills_source).toBeUndefined();

        const pngExport = await exportCharacter(owner, 'Alice.png', { format: 'png', includeSkills: false });
        expect(pngExport.format).toBe('png');
        expect(pngExport.contentType).toBe('image/png');
        expect(pngExport.fileName).toBe('Alice.png');
        expect(pngExport.warnings).toEqual([{ reason: 'world_not_found', name: 'MissingWorld' }]);
        const exportedPngCard = JSON.parse(readCardChunk(pngExport.buffer));
        expect(exportedPngCard.data.extensions.luker.embedded_skills_source).toBeUndefined();
        expect(exportedPngCard.data.extensions.luker.bound_preset.extensions.luker.embedded_skills_source).toBeUndefined();

        // On-disk card remains byte-identical
        expect(fs.readFileSync(cardPath).equals(beforeBytes)).toBe(true);

        // Corrupt / metadata-less PNG yields CharacterValidationError on JSON export
        fs.writeFileSync(path.join(directories.characters, 'Corrupt.png'), 'not-a-png');
        fs.writeFileSync(path.join(directories.characters, 'NoMeta.png'), stripCharacterMetadata(fs.readFileSync(seedPath)));
        await expect(exportCharacter(owner, 'Corrupt.png', { format: 'json' })).rejects.toBeInstanceOf(CharacterValidationError);
        await expect(exportCharacter(owner, 'NoMeta.png', { format: 'json' })).rejects.toBeInstanceOf(CharacterValidationError);
    });

    test('exportCharacter supports v3 (default), v3-compat, and allowlisted v2 cardSpec modes', async () => {
        seedCardFile(directories.characters, 'SpecHero.png', {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: {
                name: 'SpecHero',
                description: 'Spec export test',
                nickname: 'HeroNick',
                group_only_greetings: ['Group hello'],
                assets: [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }],
                source: ['https://example.invalid/spec-hero'],
                extensions: { custom_ext: { enabled: true } },
            },
        });

        const readChunkKeywords = (buffer) => extractPng(buffer)
            .filter(chunk => chunk.name === 'tEXt')
            .map(chunk => {
                const sep = chunk.data.indexOf(0);
                return Buffer.from(chunk.data.buffer, chunk.data.byteOffset, sep).toString('latin1').toLowerCase();
            })
            .filter(k => k === 'chara' || k === 'ccv3');

        // Default PNG -> V3 only (single ccv3 chunk)
        const v3Png = await exportCharacter(owner, 'SpecHero.png', { format: 'png' });
        expect(readChunkKeywords(v3Png.buffer)).toEqual(['ccv3']);
        expect(JSON.parse(readCardChunk(v3Png.buffer))).toMatchObject({
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: { name: 'SpecHero', nickname: 'HeroNick', group_only_greetings: ['Group hello'] },
        });

        // PNG v3-compat -> dual chunks (chara V2 allowlisted + ccv3 V3 full)
        const compatPng = await exportCharacter(owner, 'SpecHero.png', { format: 'png', cardSpec: 'v3-compat' });
        expect(readChunkKeywords(compatPng.buffer).sort()).toEqual(['ccv3', 'chara']);
        expect(v3Png.buffer.length).toBeLessThan(compatPng.buffer.length);

        // PNG v2 -> single chara chunk with V3 fields stripped and extensions preserved
        const v2Png = await exportCharacter(owner, 'SpecHero.png', { format: 'png', cardSpec: 'v2' });
        expect(readChunkKeywords(v2Png.buffer)).toEqual(['chara']);
        const v2FromPng = JSON.parse(readCardChunk(v2Png.buffer));
        expect(Object.keys(v2FromPng)).toEqual(['spec', 'spec_version', 'data']);
        expect(v2FromPng.spec).toBe('chara_card_v2');
        expect(v2FromPng.spec_version).toBe('2.0');
        expect(v2FromPng.data.nickname).toBeUndefined();
        expect(v2FromPng.data.group_only_greetings).toBeUndefined();
        expect(v2FromPng.data.assets).toBeUndefined();
        expect(v2FromPng.data.source).toBeUndefined();
        expect(v2FromPng.data.extensions.custom_ext).toEqual({ enabled: true });

        // JSON default -> V3; JSON v2 -> allowlisted V2
        const v3Json = JSON.parse((await exportCharacter(owner, 'SpecHero.png', { format: 'json' })).json);
        expect(v3Json.spec).toBe('chara_card_v3');
        expect(v3Json.data.nickname).toBe('HeroNick');

        const v2Json = JSON.parse((await exportCharacter(owner, 'SpecHero.png', { format: 'json', cardSpec: 'v2' })).json);
        expect(Object.keys(v2Json)).toEqual(['spec', 'spec_version', 'data']);
        expect(v2Json.spec).toBe('chara_card_v2');
        expect(v2Json.data.nickname).toBeUndefined();
        expect(v2Json.data.extensions.custom_ext).toEqual({ enabled: true });

        // Invalid cardSpec or JSON + v3-compat -> CharacterValidationError
        await expect(exportCharacter(owner, 'SpecHero.png', { format: 'png', cardSpec: 'v1' })).rejects.toBeInstanceOf(CharacterValidationError);
        await expect(exportCharacter(owner, 'SpecHero.png', { format: 'json', cardSpec: 'v3-compat' })).rejects.toBeInstanceOf(CharacterValidationError);
    });

    test('importCharacter fixes Gradio chat field, preserves caller source filePath across all formats, and supports preservedName/preservedChat', async () => {
        const scratchDir = path.join(tmpRoot, 'caller-sources');
        fs.mkdirSync(scratchDir, { recursive: true });

        // Gradio JSON
        const gradioPath = path.join(scratchDir, 'gradio.json');
        fs.writeFileSync(gradioPath, JSON.stringify({
            char_name: 'GradioHero',
            char_persona: 'Brave',
            char_greeting: 'Hello!',
            example_dialogue: '<START>',
            world_scenario: 'Arena',
        }), 'utf8');
        const gradioResult = await importCharacter(owner, { filePath: gradioPath, format: 'json' });
        expect(gradioResult.fileName).toBe('GradioHero');
        expect(fs.existsSync(gradioPath)).toBe(true);
        const gradioImported = await getCharacter(owner, 'GradioHero.png');
        expect(gradioImported.chat).toMatch(/^GradioHero - /);
        expect(gradioImported.chat).not.toContain('undefined - ');

        // YAML
        const yamlPath = path.join(scratchDir, 'char.yaml');
        fs.writeFileSync(yamlPath, 'name: YamlBard\ncontext: Wandering minstrel\ngreeting: Tune?\n', 'utf8');
        const yamlResult = await importCharacter(owner, { filePath: yamlPath, format: 'yaml' });
        expect(yamlResult.fileName).toBe('YamlBard');
        expect(fs.existsSync(yamlPath)).toBe(true);

        // PNG + preservedName + preservedChat + CardApp extraction
        const pngSourcePath = path.join(scratchDir, 'upload.png');
        fs.writeFileSync(pngSourcePath, writeCardChunk(fs.readFileSync(seedPath), JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'PngMage',
                description: 'Updated',
                extensions: {
                    card_app: { enabled: true, files: { 'app.js': 'export default 1;' } },
                },
            },
        })));
        const pngResult = await importCharacter(owner, {
            filePath: pngSourcePath,
            format: 'png',
            preservedName: 'ExistingSlot.png',
            preservedChat: 'ExistingSlot - preserved',
        });
        expect(pngResult.fileName).toBe('ExistingSlot');
        expect(fs.existsSync(pngSourcePath)).toBe(true);
        const preservedImported = await getCharacter(owner, 'ExistingSlot.png');
        expect(preservedImported.chat).toBe('ExistingSlot - preserved');
        expect(fs.existsSync(path.join(directories.cardApps, 'ExistingSlot', 'app.js'))).toBe(true);

        // CharX
        const charxPath = path.join(scratchDir, 'hero.charx');
        fs.writeFileSync(charxPath, makeCharXBuffer('CharX Hero'));
        const charxResult = await importCharacter(owner, { filePath: charxPath, format: 'charx' });
        expect(charxResult.fileName).toBe('CharX Hero');
        expect(fs.existsSync(charxPath)).toBe(true);

        // BYAF
        const byafPath = path.join(scratchDir, 'halden.byaf');
        fs.writeFileSync(byafPath, makeByafBuffer('Halden'));
        const byafResult = await importCharacter(owner, { filePath: byafPath, format: 'byaf', userName: 'Reader' });
        expect(byafResult.fileName).toBe('Halden');
        expect(fs.existsSync(byafPath)).toBe(true);
        expect((await getChatRepo().listForCharacter(handle, 'Halden')).length).toBeGreaterThan(0);

        // Direct importer calls also never unlink inputPath
        const directJsonPath = path.join(scratchDir, 'direct.json');
        fs.writeFileSync(directJsonPath, JSON.stringify({ name: 'DirectV1', description: 'd', first_mes: 'hi' }));
        const directOut = await importFromJson(owner, directJsonPath, {
            writeCard: (payload) => writeCharacterCard(owner, payload),
            resolveUniqueName: (name) => resolveUniqueCharacterName(owner, name),
        });
        expect(directOut).toBe('DirectV1');
        expect(fs.existsSync(directJsonPath)).toBe(true);
    });

    test('syncGate: true triggers dirtyListener exactly once per top-level write and syncGate: false triggers zero times', async () => {
        const sourceJson = path.join(tmpRoot, 'gate-import.json');
        fs.writeFileSync(sourceJson, JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'GateImport', description: 'test' },
        }));

        await createCharacter(owner, { body: { ch_name: 'GateOne' } });
        expect(dirtyEvents).toHaveLength(1);

        await renameCharacter(owner, { avatarUrl: 'GateOne.png', newName: 'GateTwo' });
        expect(dirtyEvents).toHaveLength(2);

        await importCharacter(owner, { filePath: sourceJson, format: 'json' });
        expect(dirtyEvents).toHaveLength(3);

        await createCharacter(owner, { body: { ch_name: 'SilentGate' }, syncGate: false });
        await renameCharacter(owner, { avatarUrl: 'SilentGate.png', newName: 'SilentRenamed', syncGate: false });
        await importCharacter(owner, { filePath: sourceJson, format: 'json', syncGate: false });
        expect(dirtyEvents).toHaveLength(3);
    });

    test('writeCharacterCard throws a real Error on unwritable directory instead of returning false', async () => {
        const inputPath = seedCardFile(directories.characters, 'Input.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Input', description: 'seed' },
        });
        const cardJson = JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Blocked', description: 'fail' },
        });

        fs.chmodSync(directories.characters, 0o500);
        try {
            await expect(writeCharacterCard(owner, {
                inputFile: inputPath,
                data: cardJson,
                outputFile: 'Blocked',
            })).rejects.toThrow();
        } finally {
            fs.chmodSync(directories.characters, 0o700);
        }
    });

    test('preserves uppercase .PNG extension across edit, patch, rename (same stem), and supports exact non-sanitized names while blocking traversal', async () => {
        const keeperPath = seedCardFile(directories.characters, 'Keeper.PNG', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Keeper', description: 'v0', extensions: {} },
        });

        await editCharacter(owner, {
            body: { avatar_url: 'Keeper.PNG', ch_name: 'Keeper', description: 'v1-edit' },
        });
        expect(fs.readdirSync(directories.characters)).toEqual(['Keeper.PNG']);

        await patchCharacter(owner, {
            avatarUrl: 'Keeper.PNG',
            operations: [{ op: 'replace', path: '/data/description', value: 'v2-patch' }],
        });
        expect(fs.readdirSync(directories.characters)).toEqual(['Keeper.PNG']);

        await editCharacterAvatar(owner, { avatarUrl: 'Keeper.PNG', avatarFilePath: seedPath });
        await editCharacterAttribute(owner, { avatarUrl: 'Keeper.PNG', chName: 'Keeper', field: 'description', value: 'v3-attr' });

        const renamedSameStem = await renameCharacter(owner, { avatarUrl: 'Keeper.PNG', newName: 'Keeper' });
        expect(renamedSameStem).toEqual({ avatar: 'Keeper.PNG' });
        expect(fs.readdirSync(directories.characters)).toEqual(['Keeper.PNG']);
        expect(JSON.parse(readCardChunk(fs.readFileSync(keeperPath))).data.description).toBe('v3-attr');

        // Preserves exact non-sanitized filename like ' Alice.png' and 'Alice:Prime.png'
        seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'plain' },
        });
        seedCardFile(directories.characters, ' Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'leading-space' },
        });
        expect((await getCharacter(owner, ' Alice.png')).description).toBe('leading-space');

        seedCardFile(directories.characters, 'Alice:Prime.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'AlicePrime', description: 'colon' },
        });
        expect((await getCharacter(owner, 'Alice:Prime.png')).description).toBe('colon');

        // Traversal rejected on single-character operations
        for (const bad of ['../Alice.png', 'sub/Alice.png', '/etc/passwd', '.', '..', '']) {
            await expect(getCharacter(owner, bad)).rejects.toBeInstanceOf(CharacterValidationError);
            await expect(patchCharacter(owner, {
                avatarUrl: bad,
                operations: [{ op: 'replace', path: '/data/description', value: 'x' }],
            })).rejects.toBeInstanceOf(CharacterValidationError);
        }
    });

    test('supports snapshot, listCharacterChats, duplicateCharacter, and character state CRUD', async () => {
        seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'base' },
        });
        await getChatRepo().save(handle, 'Alice', 'chat-a', HEADER, MESSAGES, null);

        await setCharacterState(owner, { avatarUrl: 'Alice.png', namespace: 'ns_one', data: { count: 1 } });
        expect(await getCharacterState(owner, 'Alice.png', 'ns_one')).toEqual({ count: 1 });
        expect(await getCharacterStateBatch(owner, 'Alice.png', ['ns_one', 'missing'])).toEqual({
            ns_one: { count: 1 },
            missing: null,
        });

        const patchedState = await patchCharacterState(owner, {
            avatarUrl: 'Alice.png',
            namespace: 'ns_one',
            operations: [{ op: 'replace', path: '/count', value: 2 }],
        });
        expect(patchedState).toEqual({ ok: true, applied: 1, created: false });
        expect(await getCharacterState(owner, 'Alice.png', 'ns_one')).toEqual({ count: 2 });

        const snap = await getCharacterSnapshot(owner, 'Alice.png');
        expect(snap.avatar_url).toBe('Alice.png');
        expect(typeof snap.card).toBe('string');
        expect(snap.states).toEqual([{ namespace: 'ns_one', data: { count: 2 } }]);

        const chats = await listCharacterChats(owner, 'Alice.png', { metadata: true });
        expect(chats).toHaveLength(1);
        expect(chats[0].file_id).toBe('chat-a');
        expect(chats[0].chat_items).toBe(MESSAGES.length);

        const dup = await duplicateCharacter(owner, { avatarUrl: 'Alice.png' });
        expect(dup).toEqual({ path: 'Alice_1.png' });
        expect(fs.existsSync(path.join(directories.characters, 'Alice_1.png'))).toBe(true);

        const delState = await deleteCharacterState(owner, { avatarUrl: 'Alice.png', namespace: 'ns_one' });
        expect(delState).toEqual({ ok: true, deleted: true });
        expect(await getCharacterState(owner, 'Alice.png', 'ns_one')).toBeNull();
    });

    test('safely skips optional directory operations while still gating writes by handle when caller passes partial owner.directories', async () => {
        const partialOwner = {
            handle,
            directories: {
                characters: directories.characters,
            },
        };

        const created = await createCharacter(partialOwner, {
            body: { ch_name: 'PartialHero', description: 'minimal owner' },
        });
        expect(created.avatarName).toBe('PartialHero.png');
        // Resolved userRoot from handle via storage engine -> syncGate runs cleanly
        expect(dirtyEvents).toHaveLength(1);

        const exported = await exportCharacter(partialOwner, 'PartialHero.png', { format: 'json', includeSkills: false });
        expect(JSON.parse(exported.json).data.name).toBe('PartialHero');

        const renamed = await renameCharacter(partialOwner, { avatarUrl: 'PartialHero.png', newName: 'PartialRenamed' });
        expect(renamed).toEqual({ avatar: 'PartialRenamed.png' });

        await deleteCharacter(partialOwner, { avatarUrl: 'PartialRenamed.png', deleteChats: true });
        expect(fs.existsSync(path.join(directories.characters, 'PartialRenamed.png'))).toBe(false);
    });

    test('exportCharacter with includeSkills embeds bound world book and character skills, and reports skills_pack_failed warning', async () => {
        await getWorldInfoRepo().save(handle, 'ExportWorld', {
            entries: {
                0: { uid: 0, key: ['lantern'], keysecondary: [], comment: 'c', content: 'Lantern lore', order: 100, position: 0 },
            },
        });
        seedCardFile(directories.characters, 'Skilled.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Skilled',
                description: 'with world and skills',
                extensions: { world: 'ExportWorld' },
            },
        });

        const skillDir = path.join(directories.root, 'skills', 'character', 'Skilled.png', 'alpha-skill');
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: alpha-skill\ndescription: test\n---\nBody\n');

        const exported = await exportCharacter(owner, 'Skilled.png', { format: 'json', includeSkills: true });
        expect(exported.warnings).toEqual([]);
        const card = JSON.parse(exported.json);
        expect(card.data.character_book.name).toBe('ExportWorld');
        expect(card.data.character_book.entries).toHaveLength(1);
        expect(card.data.extensions.luker.embedded_skills_source.items.map((i) => i.name)).toEqual(['alpha-skill']);

        // Break skills scope path (file instead of dir) -> emits skills_pack_failed warning
        fs.rmSync(path.join(directories.root, 'skills', 'character', 'Skilled.png'), { recursive: true, force: true });
        fs.writeFileSync(path.join(directories.root, 'skills', 'character', 'Skilled.png'), 'not-a-dir');

        const failedPack = await exportCharacter(owner, 'Skilled.png', { format: 'png', includeSkills: true });
        expect(failedPack.warnings.map((w) => w.reason)).toEqual(['skills_pack_failed']);
        const failedCard = JSON.parse(readCardChunk(failedPack.buffer));
        expect(failedCard.data.extensions.luker?.embedded_skills_source).toBeUndefined();
    });

    test('patchCharacter propagates PatchTestFailedError and UnsupportedPatchOpError, and world deletion conflict aborts createCharacter without dirtying sync gate', async () => {
        seedCardFile(directories.characters, 'PatchErrors.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'PatchErrors', description: 'actual' },
        });

        await expect(patchCharacter(owner, {
            avatarUrl: 'PatchErrors.png',
            operations: [{ op: 'test', path: '/data/description', value: 'wrong' }],
        })).rejects.toBeInstanceOf(PatchTestFailedError);

        await expect(patchCharacter(owner, {
            avatarUrl: 'PatchErrors.png',
            operations: [{ op: 'move', from: '/data/name', path: '/data/description' }],
        })).rejects.toBeInstanceOf(UnsupportedPatchOpError);

        const worlds = getWorldInfoRepo();
        const worldVersion = await worlds.save(handle, 'EphemeralWorld', { entries: {} });
        let createPromise;
        await worlds.delete(handle, 'EphemeralWorld', {
            expectedVersion: worldVersion,
            beforeDelete: async () => {
                createPromise = createCharacter(owner, {
                    body: { ch_name: 'Doomed', world: 'EphemeralWorld' },
                });
                await new Promise((resolve) => setImmediate(resolve));
            },
        });

        await expect(createPromise).rejects.toBeInstanceOf(ConflictError);
        expect(fs.existsSync(path.join(directories.characters, 'Doomed.png'))).toBe(false);
        expect(dirtyEvents).toHaveLength(0);
    });

    test('all five direct importer functions leave inputPath intact on disk', async () => {
        const srcDir = path.join(tmpRoot, 'direct-importers');
        fs.mkdirSync(srcDir, { recursive: true });
        const callbacks = {
            writeCard: (payload) => writeCharacterCard(owner, { ...payload, syncGate: false }),
            resolveUniqueName: (name, opts) => resolveUniqueCharacterName(owner, name, opts),
        };

        const yamlFile = path.join(srcDir, 'bard.yml');
        fs.writeFileSync(yamlFile, 'name: DirectYaml\ncontext: ctx\ngreeting: hi\n');
        expect(await importFromYaml(owner, yamlFile, callbacks)).toBe('DirectYaml');
        expect(fs.existsSync(yamlFile)).toBe(true);

        const pngFile = seedCardFile(srcDir, 'direct.png', {
            name: 'DirectPngV1',
            description: 'v1',
            personality: '',
            scenario: '',
            first_mes: 'hello',
            mes_example: '',
        });
        expect(await importFromPng(owner, pngFile, callbacks)).toBe('DirectPngV1');
        expect(fs.existsSync(pngFile)).toBe(true);

        const charxFile = path.join(srcDir, 'direct.charx');
        fs.writeFileSync(charxFile, makeCharXBuffer('DirectCharX'));
        expect(await importFromCharX(owner, charxFile, callbacks)).toBe('DirectCharX');
        expect(fs.existsSync(charxFile)).toBe(true);

        const byafFile = path.join(srcDir, 'direct.byaf');
        fs.writeFileSync(byafFile, makeByafBuffer('DirectByaf'));
        expect(await importFromByaf(owner, byafFile, { ...callbacks, userName: 'Tester' })).toBe('DirectByaf');
        expect(fs.existsSync(byafFile)).toBe(true);
    });

    test('renameCharacter preserves exact whitespace-prefixed stem and avoids sibling overwrite', async () => {
        seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'plain-alice' },
        });
        const aliceBytesBefore = fs.readFileSync(path.join(directories.characters, 'Alice.png'));

        seedCardFile(directories.characters, ' Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: ' Alice', description: 'leading-space-alice' },
        });

        const sameStemRename = await renameCharacter(owner, {
            avatarUrl: ' Alice.png',
            newName: ' Alice',
        });
        expect(sameStemRename).toEqual({ avatar: ' Alice.png' });
        expect(fs.existsSync(path.join(directories.characters, ' Alice.png'))).toBe(true);
        expect(fs.existsSync(path.join(directories.characters, ' Alice1.png'))).toBe(false);
        expect((await getCharacter(owner, ' Alice.png')).description).toBe('leading-space-alice');

        const collideRename = await renameCharacter(owner, {
            avatarUrl: ' Alice.png',
            newName: 'Alice',
        });
        expect(collideRename).toEqual({ avatar: 'Alice1.png' });
        expect(fs.readFileSync(path.join(directories.characters, 'Alice.png')).equals(aliceBytesBefore)).toBe(true);
        expect((await getCharacter(owner, 'Alice.png')).description).toBe('plain-alice');
        expect(fs.existsSync(path.join(directories.characters, ' Alice.png'))).toBe(false);
        expect(fs.existsSync(path.join(directories.characters, 'Alice1.png'))).toBe(true);
        expect((await getCharacter(owner, 'Alice1.png')).description).toBe('leading-space-alice');
    });

    test('nameless BYAF and empty/dot-stem imports reject with import_empty and leave zero orphan assets or chats', async () => {
        const seedBytes = fs.readFileSync(seedPath);
        const manifest = {
            formatVersion: 1,
            characters: ['character/nameless.json'],
            scenarios: ['scenario/empty.json'],
            author: { name: 'service-test', backyardURL: '' },
        };
        const namelessChar = {
            name: '',
            displayName: '',
            persona: 'Nameless persona.',
            isNSFW: false,
            images: [
                { path: '../image/icon.png', label: '' },
                { path: '../image/alt.png', label: 'alt' },
            ],
            loreItems: [],
        };
        const scenario = {
            title: 'Orphan Check',
            backgroundImage: 'bg/stairwell.png',
            narrative: 'Stairwell',
            firstMessages: [{ text: 'Hello.' }],
            exampleMessages: [],
            formattingInstructions: '',
            messages: [],
        };
        const zip = new AdmZip();
        zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'));
        zip.addFile('character/nameless.json', Buffer.from(JSON.stringify(namelessChar), 'utf8'));
        zip.addFile('scenario/empty.json', Buffer.from(JSON.stringify(scenario), 'utf8'));
        zip.addFile('image/icon.png', seedBytes);
        zip.addFile('image/alt.png', seedBytes);
        zip.addFile('bg/stairwell.png', seedBytes);

        const namelessByafPath = path.join(tmpRoot, 'nameless.byaf');
        fs.writeFileSync(namelessByafPath, zip.toBuffer());

        await expect(importCharacter(owner, {
            filePath: namelessByafPath,
            format: 'byaf',
            userName: 'Reader',
        })).rejects.toMatchObject({
            name: 'CharacterValidationError',
            code: 'import_empty',
        });

        expect(fs.readdirSync(directories.userImages)).toEqual([]);
        expect(fs.readdirSync(directories.characters)).toEqual([]);
        expect(fs.readdirSync(directories.chats)).toEqual([]);
        expect(await getChatRepo().listForCharacter(handle, '')).toEqual([]);
        expect(await getChatRepo().listAll(handle)).toEqual([]);

        // V2/V3 JSON, YAML, PNG, and CharX with empty/dot/unsanitizable names also reject with import_empty
        const scratchDir = path.join(tmpRoot, 'invalid-imports');
        fs.mkdirSync(scratchDir, { recursive: true });

        for (const [spec, specVersion] of [['chara_card_v2', '2.0'], ['chara_card_v3', '3.0']]) {
            for (const badName of ['.', '..', '???', '   ']) {
                const jsonPath = path.join(scratchDir, `bad-${spec}.json`);
                fs.writeFileSync(jsonPath, JSON.stringify({
                    spec,
                    spec_version: specVersion,
                    data: { name: badName, description: 'invalid name' },
                }));
                await expect(importCharacter(owner, {
                    filePath: jsonPath,
                    format: 'json',
                })).rejects.toMatchObject({
                    name: 'CharacterValidationError',
                    code: 'import_empty',
                });
            }
        }

        const traversalNameJsonPath = path.join(scratchDir, 'traversal-v3.json');
        fs.writeFileSync(traversalNameJsonPath, JSON.stringify({
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: { name: '../escape', description: 'sanitized' },
        }));
        const sanitizedOut = await importCharacter(owner, {
            filePath: traversalNameJsonPath,
            format: 'json',
        });
        expect(sanitizedOut.fileName).toBe('..escape');
        expect(fs.existsSync(path.join(directories.characters, '..escape.png'))).toBe(true);
        await deleteCharacter(owner, { avatarUrl: '..escape.png' });

        const badYamlPath = path.join(scratchDir, 'bad.yaml');
        fs.writeFileSync(badYamlPath, 'name: "???"\ncontext: ctx\n');
        await expect(importCharacter(owner, { filePath: badYamlPath, format: 'yaml' })).rejects.toMatchObject({
            name: 'CharacterValidationError',
            code: 'import_empty',
        });

        const badPngPath = seedCardFile(scratchDir, 'bad.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: '???', description: 'empty after sanitize' },
        });
        await expect(importCharacter(owner, { filePath: badPngPath, format: 'png' })).rejects.toMatchObject({
            name: 'CharacterValidationError',
            code: 'import_empty',
        });

        const badCharXPath = path.join(scratchDir, 'bad.charx');
        fs.writeFileSync(badCharXPath, makeCharXBuffer('???'));
        await expect(importCharacter(owner, { filePath: badCharXPath, format: 'charx' })).rejects.toMatchObject({
            name: 'CharacterValidationError',
            code: 'import_empty',
        });

        expect(fs.readdirSync(directories.characters)).toEqual([]);
    });

    test('createCharacter rejects dot, whitespace, empty, and unsanitizable stems with CharacterValidationError (400)', async () => {
        for (const badFileName of ['.', '..', '   ', '', '../escape']) {
            await expect(createCharacter(owner, {
                body: { ch_name: 'Alice', file_name: badFileName },
            })).rejects.toMatchObject({
                name: 'CharacterValidationError',
                status: 400,
            });
        }

        for (const badChName of ['.', '..', '???', '   ', '']) {
            await expect(createCharacter(owner, {
                body: { ch_name: badChName },
            })).rejects.toMatchObject({
                name: 'CharacterValidationError',
                status: 400,
            });
        }

        expect(fs.readdirSync(directories.characters)).toEqual([]);
    });

    test('editCharacter fails closed without overwriting embedded lorebook or extensions when existing card cannot be read or parsed', async () => {
        await expect(editCharacter(owner, {
            body: { avatar_url: 'Missing.png', ch_name: 'Missing', description: 'x' },
        })).rejects.toBeInstanceOf(CharacterNotFoundError);

        const corruptPngPath = path.join(directories.characters, 'CorruptBinary.png');
        fs.writeFileSync(corruptPngPath, 'not-a-valid-png-stream');
        await expect(editCharacter(owner, {
            body: { avatar_url: 'CorruptBinary.png', ch_name: 'CorruptBinary', description: 'overwrite attempt' },
        })).rejects.toBeInstanceOf(CharacterInvalidResourceError);
        expect(fs.readFileSync(corruptPngPath, 'utf8')).toBe('not-a-valid-png-stream');

        await expect(editCharacter(owner, {
            body: { avatar_url: 'CorruptBinary.png', ch_name: 'CorruptBinary', description: 'avatar replace attempt' },
            avatarFilePath: seedPath,
        })).rejects.toBeInstanceOf(CharacterInvalidResourceError);
        expect(fs.readFileSync(corruptPngPath, 'utf8')).toBe('not-a-valid-png-stream');

        const cleanSeed = stripCharacterMetadata(fs.readFileSync(seedPath));
        const badJsonChunks = extractPng(cleanSeed);
        const brokenBase64 = Buffer.from('{"spec":"chara_card_v2","data":{"character_book":BROKEN', 'utf8').toString('base64');
        badJsonChunks.splice(-1, 0, {
            name: 'tEXt',
            data: Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(brokenBase64, 'latin1')]),
        });
        const badJsonBytes = encodePng(badJsonChunks);
        const badJsonPath = path.join(directories.characters, 'BadJson.png');
        fs.writeFileSync(badJsonPath, badJsonBytes);

        await expect(editCharacter(owner, {
            body: { avatar_url: 'BadJson.png', ch_name: 'BadJson', description: 'bare form overwrite' },
        })).rejects.toBeInstanceOf(CharacterInvalidResourceError);
        expect(fs.readFileSync(badJsonPath).equals(badJsonBytes)).toBe(true);
    });

    test('duplicateCharacter invalidates character caches and advances metadata index generation', async () => {
        seedCardFile(directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Alice',
                description: 'source card',
                extensions: { world: 'BoundRealm' },
            },
        });
        await getWorldInfoRepo().save(handle, 'BoundRealm', { entries: {} });

        const targetDupPath = path.join(directories.characters, 'Alice_1.png');
        await primeCharacterCardCache(targetDupPath, JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'StaleGhost', description: 'ghost', extensions: {} },
        }));
        rememberCharacterResourceView(handle, 'Alice_1.png', {
            raw: '{}',
            view: { values: new Map(), rawLayout: [] },
            fieldRepresentations: new Map(),
            fieldsDirectoryRepresentation: null,
        });

        const indexBefore = await getCharacterMetadataIndex(owner);
        expect(indexBefore.has('Alice.png')).toBe(true);
        expect(indexBefore.has('Alice_1.png')).toBe(false);

        const duplicated = await duplicateCharacter(owner, { avatarUrl: 'Alice.png' });
        expect(duplicated).toEqual({ path: 'Alice_1.png' });
        expect(getCachedCharacterResourceView(handle, 'Alice_1.png')).toBeUndefined();
        expect(fs.readdirSync(directories.characters).filter((name) => name.startsWith('.dup-'))).toEqual([]);

        const indexAfter = await getCharacterMetadataIndex(owner);
        expect(indexAfter.get('Alice_1.png')).toMatchObject({
            folderName: 'Alice',
            boundWorld: 'BoundRealm',
        });
    });

    test('listCharacterChats skips unreadable chat files with a warning instead of failing the list', async () => {
        seedCardFile(directories.characters, 'Reader.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Reader', description: '', extensions: {} },
        });
        await getChatRepo().save(
            handle,
            'Reader',
            'valid-chat',
            { user_name: 'Tester', character_name: 'Reader', chat_metadata: {} },
            [{ name: 'Reader', is_user: false, mes: 'readable reply' }],
            null,
        );
        await getChatRepo().save(
            handle,
            'Reader',
            'corrupt-chat',
            { user_name: 'Tester', character_name: 'Reader', chat_metadata: {} },
            [{ name: 'Reader', is_user: false, mes: 'to be corrupted' }],
            null,
        );
        const engine = getStorageEngine();
        if (engine.kind === 'sqlite') {
            engine._dbFor(handle)
                .prepare('UPDATE chats SET header_doc = ? WHERE handle = ? AND char_dir = ? AND name = ?')
                .run('"not-an-object"', handle, 'Reader', 'corrupt-chat');
        } else {
            const corruptPath = path.join(directories.chats, 'Reader', 'corrupt-chat.jsonl');
            fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
            fs.writeFileSync(corruptPath, '{not-valid-jsonl\n', 'utf8');
        }

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const chats = await listCharacterChats(owner, 'Reader.png');
            expect(chats.map((c) => c.file_id)).toEqual(['valid-chat']);
            expect(warnSpy).toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
        }
    });
});
