import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import storage from 'node-persist';

import { write as writeCardChunk } from '../src/character-card-parser.js';
import {
    diskCache,
    getCachedCharacterResourceView,
    getCharacterMetadataIndex,
    readCharacterData,
} from '../src/characters/cache.js';
import { getCharacterResourceView } from '../src/characters/service.js';
import {
    createRestoreUploadSession,
    finalizeRestoreUpload,
    writeRestoreUploadChunk,
} from '../src/restore-upload-sessions.js';
import {
    ensureRecentChatIndex,
    getReadyRecentChatIndexEntry,
} from '../src/chats/recent-index.js';
import {
    TRASH_TTL_MS,
    resolveUserTrashRoot,
    withOptionalSyncGate,
    stageTrashEntry,
    restoreTrashEntry,
    rollbackStagedTrashEntry,
    commitTrashEntry,
    purgeUserTrash,
    sweepExpiredTrashEntries,
    startTrashCleanupScheduler,
} from '../src/trash/service.js';
import {
    TrashError,
    TrashNotFoundError,
    TrashValidationError,
    TrashConflictError,
} from '../src/trash/errors.js';
import { router as trashRouter } from '../src/endpoints/trash.js';
import { router as quickRepliesRouter } from '../src/endpoints/quick-replies.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';
import { router as usersPrivateRouter } from '../src/endpoints/users-private.js';
import { setupPrivateEndpoints } from '../src/server/private-endpoints.js';
import { setSkillMemoryIndexInvalidator, invalidateSkillMemoryIndex } from '../src/skills/index-invalidation.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { removeColorFormatting } from '../src/util.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { syncWriteGateMiddleware, acquireWriter, getGateState, setDirtyListener } from '../src/sync/in-progress-gate.js';
import { applyJsonPatch } from '../src/storage/repositories/json-patch.js';
import {
    initStorage,
    getStorageEngine,
    getChatRepo,
    getGroupRepo,
    getWorldInfoRepo,
    getPresetRepo,
    getNamedDocRepo,
    getSettingsRepo,
    setReadOnly,
} from '../src/storage/index.js';
import { StorageReadOnlyError } from '../src/storage/errors.js';
import { isCompositeWorldMutationActive } from '../src/storage/world-reference-coordination.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function buildDirs(userRoot) {
    const dirs = {
        root: userRoot,
        thumbnails: path.join(userRoot, 'thumbnails'),
        thumbnailsBg: path.join(userRoot, 'thumbnails/bg'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails/avatar'),
        thumbnailsPersona: path.join(userRoot, 'thumbnails/persona'),
        worlds: path.join(userRoot, 'worlds'),
        user: path.join(userRoot, 'user'),
        avatars: path.join(userRoot, 'User Avatars'),
        userImages: path.join(userRoot, 'user/images'),
        groups: path.join(userRoot, 'groups'),
        groupChats: path.join(userRoot, 'group chats'),
        chats: path.join(userRoot, 'chats'),
        characters: path.join(userRoot, 'characters'),
        backgrounds: path.join(userRoot, 'backgrounds'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        themes: path.join(userRoot, 'themes'),
        movingUI: path.join(userRoot, 'movingUI'),
        extensions: path.join(userRoot, 'extensions'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        quickreplies: path.join(userRoot, 'QuickReplies'),
        assets: path.join(userRoot, 'assets'),
        comfyWorkflows: path.join(userRoot, 'user/workflows'),
        files: path.join(userRoot, 'user/files'),
        vectors: path.join(userRoot, 'vectors'),
        backups: path.join(userRoot, 'backups'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        cardApps: path.join(userRoot, 'card-apps'),
        states: path.join(userRoot, 'states'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

function writeCardPng(charsDir, fileName, cardJson) {
    fs.mkdirSync(charsDir, { recursive: true });
    const filePath = path.join(charsDir, fileName);
    const pngBuffer = writeCardChunk(SEED_BUFFER, JSON.stringify(cardJson));
    fs.writeFileSync(filePath, pngBuffer);
    return filePath;
}

describe('trash errors and path validation', () => {
    test('exports TRASH_TTL_MS = 10 minutes and typed error classes', () => {
        expect(TRASH_TTL_MS).toBe(10 * 60 * 1000);

        const baseErr = new TrashError('boom');
        expect(baseErr).toBeInstanceOf(Error);
        expect(baseErr).toBeInstanceOf(TrashError);

        const notFound = new TrashNotFoundError('missing');
        expect(notFound).toBeInstanceOf(TrashError);
        expect(notFound.status).toBe(404);

        const validation = new TrashValidationError('bad token');
        expect(validation).toBeInstanceOf(TrashError);
        expect(validation.status).toBe(400);

        const conflict = new TrashConflictError('collision', {
            conflicts: [{ kind: 'character_png', path: '/tmp/a.png', reason: 'target_exists' }],
        });
        expect(conflict).toBeInstanceOf(TrashError);
        expect(conflict.status).toBe(409);
        expect(conflict.code).toBe('restore_collision');
        expect(conflict.conflicts).toHaveLength(1);
    });

    test('resolveUserTrashRoot resolves sibling _trash/<handle> outside owner.directories.root and rejects traversal', () => {
        const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-trash-root-'));
        try {
            const userRoot = path.join(dataRoot, 'alice');
            const trashRoot = resolveUserTrashRoot({ handle: 'alice', directories: { root: userRoot } });
            expect(trashRoot).toBe(path.resolve(userRoot, '..', '_trash', 'alice'));
            expect(trashRoot.startsWith(userRoot + path.sep)).toBe(false);

            for (const badHandle of ['', '   ', '.', '..', '../bob', 'a/b', 'a\\b', 'a\x00b', 'foo..bar']) {
                expect(() => resolveUserTrashRoot({ handle: badHandle, directories: { root: userRoot } }))
                    .toThrow(TrashValidationError);
            }
            expect(() => resolveUserTrashRoot({ handle: 'alice', directories: {} }))
                .toThrow(TrashValidationError);
        } finally {
            fs.rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    test('skill index invalidation helper decouples from server routes and wires cleanly', () => {
        const calls = [];
        const prev = setSkillMemoryIndexInvalidator((handle) => calls.push(handle));
        try {
            invalidateSkillMemoryIndex('alice');
            expect(calls).toEqual(['alice']);
            invalidateSkillMemoryIndex('');
            expect(calls).toEqual(['alice']);
        } finally {
            setSkillMemoryIndexInvalidator(prev);
        }
    });
});

describe.each([
    { mode: 'fs' },
    { mode: 'sqlite' },
])('trash service cross-engine lifecycle ($mode)', ({ mode }) => {
    let dataRoot;
    let handle;
    let owner;
    let cleanupHandles = [];

    beforeEach(async () => {
        setReadOnly(false);
        dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-trash-${mode}-`));
        handle = 'alice';
        const dirsMap = new Map();
        const getDirs = (h) => {
            if (!dirsMap.has(h)) {
                dirsMap.set(h, buildDirs(path.join(dataRoot, h)));
            }
            return dirsMap.get(h);
        };
        const dirs = getDirs(handle);
        owner = { handle, directories: dirs };
        await initStorage({ mode, directoriesByHandle: getDirs });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        setReadOnly(false);
        for (const stop of cleanupHandles.splice(0)) {
            await stop();
        }
        try {
            await getStorageEngine().close();
        } catch {
            // ignore if uninitialized
        }
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('stageTrashEntry stores manifest (0600) and fsMoves outside userRoot using fs.promises.rename and rolls back in reverse order on failure', async () => {
        const charPng = writeCardPng(owner.directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            data: { name: 'Alice', extensions: { world: 'LoreA' } },
        });
        const spriteFile = path.join(owner.directories.characters, 'Alice', 'happy.png');
        fs.mkdirSync(path.dirname(spriteFile), { recursive: true });
        fs.writeFileSync(spriteFile, 'sprite-bytes');

        const galleryFile = path.join(owner.directories.userImages, 'Alice', 'pic.png');
        fs.mkdirSync(path.dirname(galleryFile), { recursive: true });
        fs.writeFileSync(galleryFile, 'gallery-bytes');

        const renameSpy = jest.spyOn(fs.promises, 'rename');

        const staged = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [
                { from: charPng, kind: 'character_png' },
                { from: path.join(owner.directories.characters, 'Alice'), kind: 'sprite_dir' },
                { from: path.join(owner.directories.userImages, 'Alice'), kind: 'gallery_dir' },
            ],
            repoRecords: [
                {
                    kind: 'chat',
                    charDir: 'Alice',
                    name: 'chat-1',
                    record: {
                        header: { chat_metadata: { integrity: 'orig-int' }, user_name: 'User', character_name: 'Alice' },
                        body: [{ name: 'Alice', mes: 'Hello' }],
                        integrity: 'orig-int',
                        updatedAt: 1700000000000,
                        createdAt: 1699999000000,
                    },
                    states: {
                        varops: { version: 1, entries: ['op1'] },
                    },
                },
            ],
        });

        expect(renameSpy).toHaveBeenCalledTimes(3);
        const expectedDir = path.resolve(owner.directories.root, '..', '_trash', handle, staged.tokenId);
        expect(expectedDir.startsWith(owner.directories.root + path.sep)).toBe(false);
        const manifestPath = path.join(expectedDir, 'manifest.json');
        expect(fs.existsSync(manifestPath)).toBe(true);
        if (process.platform !== 'win32') {
            expect(fs.statSync(manifestPath).mode & 0o777).toBe(0o600);
        }
        expect(staged.manifest.state).toBe('active');
        expect(staged.manifest.kind).toBe('character');
        expect(staged.expiresAt).toBe(staged.manifest.expiresAt);
        expect(fs.existsSync(charPng)).toBe(false);
        expect(fs.existsSync(spriteFile)).toBe(false);
        expect(fs.existsSync(galleryFile)).toBe(false);

        // Now verify mid-stage rename failure rolls back prior moves in reverse order.
        const secondPng = writeCardPng(owner.directories.characters, 'Bob.png', {
            spec: 'chara_card_v2',
            data: { name: 'Bob' },
        });
        const bobSpriteDir = path.join(owner.directories.characters, 'Bob');
        fs.mkdirSync(bobSpriteDir, { recursive: true });
        fs.writeFileSync(path.join(bobSpriteDir, 'idle.png'), 'bob-sprite');

        const bobGalleryDir = path.join(owner.directories.userImages, 'Bob');
        fs.mkdirSync(bobGalleryDir, { recursive: true });
        fs.writeFileSync(path.join(bobGalleryDir, 'photo.png'), 'bob-gallery');

        const origRename = fs.promises.rename.bind(fs.promises);
        renameSpy.mockRestore();
        const rollbackOrder = [];
        let stageRenameCount = 0;
        const failingRenameSpy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (fromPath, toPath) => {
            if (!fromPath.includes(`${path.sep}_trash${path.sep}`)) {
                stageRenameCount += 1;
                if (stageRenameCount === 3) {
                    throw Object.assign(new Error('Simulated rename failure'), { code: 'EIO' });
                }
            } else {
                rollbackOrder.push(toPath);
            }
            return origRename(fromPath, toPath);
        });

        await expect(stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [
                { from: secondPng, kind: 'character_png' },
                { from: bobSpriteDir, kind: 'sprite_dir' },
                { from: bobGalleryDir, kind: 'gallery_dir' },
            ],
        })).rejects.toThrow('Simulated rename failure');

        failingRenameSpy.mockRestore();
        // Reverse order: bobSpriteDir rolled back before secondPng.
        expect(rollbackOrder).toEqual([bobSpriteDir, secondPng]);
        expect(fs.existsSync(secondPng)).toBe(true);
        expect(fs.existsSync(path.join(bobSpriteDir, 'idle.png'))).toBe(true);
        expect(fs.existsSync(path.join(bobGalleryDir, 'photo.png'))).toBe(true);
        // No leftover orphan trash entry dir for the failed stage.
        expect(fs.readdirSync(resolveUserTrashRoot(owner))).toEqual([staged.tokenId]);
    });

    test('stageTrashEntry validates fsMoves against path traversal and respects read-only mode', async () => {
        const outsideFile = path.join(dataRoot, 'outside.txt');
        fs.writeFileSync(outsideFile, 'secret');

        await expect(stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: outsideFile }],
        })).rejects.toThrow(TrashValidationError);

        await expect(stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: path.join(owner.directories.characters, '..', '..', 'outside.txt') }],
        })).rejects.toThrow(TrashValidationError);

        setReadOnly(true);
        await expect(stageTrashEntry(owner, {
            kind: 'world_info',
            repoRecords: [],
        })).rejects.toThrow(StorageReadOnlyError);
    });

    test('restoreTrashEntry restores fsMoves, all repoRecords + sidecars, groupMemberRollback set-merge, minimal RFC 6902 settingsRollback, and invalidates caches', async () => {
        // Seed live settings before delete, then simulate post-delete state + concurrent edits during Undo window.
        await getSettingsRepo().save(handle, {
            active_character: 'Other.png',
            unrelated_setting: 'edited-during-undo',
            tag_map: {
                'Bob.png': ['sci-fi'],
            },
            extension_settings: {
                note: {
                    chara: [
                        { name: 'Bob.png', prompt: 'Bob note', useChara: false },
                    ],
                },
            },
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Alice', extraBooks: ['ExistingBook'] },
                    ],
                    globalSelect: ['ExistingWorld'],
                    pinnedWorlds: ['ExistingPinned'],
                },
            },
            power_user: {
                theme: 'Default',
                theme_source: 'builtin',
                theme_overrides: {
                    OtherTheme: { blur: 2 },
                },
                preset_groups: {
                    openai: [
                        { id: 'pg-1', name: 'RenamedDuringUndo', presets: ['NewPreset'] },
                    ],
                },
                persona_description_lorebook: '',
                persona_descriptions: {
                    'user.png': { description: 'Me', lorebook: '' },
                },
            },
        });

        // Live group had a new chat & new member added during the Undo window.
        await getGroupRepo().save(handle, 'g-live', {
            id: 'g-live',
            name: 'Live Group',
            members: ['Bob.png'],
            disabled_members: ['Carol.png'],
            chats: ['gc-new'],
            chat_id: 'gc-new',
        });

        // Another group whose chat_id was left empty on delete (should fall back on restore).
        await getGroupRepo().save(handle, 'g-empty', {
            id: 'g-empty',
            name: 'Empty Chat Group',
            members: [],
            disabled_members: [],
            chats: [],
            chat_id: '',
        });

        // Prepare files to stage via fsMoves (and remove parent dir to verify mkdir on restore).
        const charPng = writeCardPng(owner.directories.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            data: { name: 'Alice', extensions: { world: 'RestoredWorld' } },
        });
        const sidecarFile = path.join(owner.directories.characters, 'Alice.state.varops.json');
        fs.writeFileSync(sidecarFile, JSON.stringify({ floor: 3 }));
        const skillDir = path.join(owner.directories.root, 'skills', 'character', 'Alice.png', 'my-skill');
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Skill');

        // Prime caches so we verify invalidation on restore.
        await getCharacterMetadataIndex(owner);
        await ensureRecentChatIndex(owner);
        const skillInvalidations = [];
        const prevInvalidator = setSkillMemoryIndexInvalidator((h) => skillInvalidations.push(h));
        cleanupHandles.push(() => setSkillMemoryIndexInvalidator(prevInvalidator));

        const staged = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [
                { from: charPng, kind: 'character_png' },
                { from: sidecarFile, kind: 'character_sidecar' },
                { from: skillDir, kind: 'skill_dir', skillScope: true },
            ],
            repoRecords: [
                {
                    kind: 'world_info',
                    name: 'RestoredWorld',
                    doc: { entries: { 0: { uid: 0, key: ['dragon'], content: 'Fire' } } },
                },
                {
                    kind: 'group',
                    id: 'g-restored',
                    doc: { id: 'g-restored', name: 'Restored Group', members: ['Alice.png'], chats: ['gc-restored'], chat_id: 'gc-restored', date_added: 1700000000123 },
                },
                {
                    kind: 'chat',
                    charDir: 'Alice',
                    name: 'solo-1',
                    record: {
                        header: { chat_metadata: { integrity: 'solo-int' }, user_name: 'User', character_name: 'Alice' },
                        body: [{ name: 'Alice', mes: 'Restored msg' }],
                        integrity: 'solo-int',
                        updatedAt: 1700000001000,
                        createdAt: 1700000000000,
                    },
                    states: {
                        memory: { summary: 'Remembered' },
                    },
                },
                {
                    kind: 'group_chat',
                    name: 'gc-restored',
                    groupId: 'gc-restored',
                    record: {
                        header: { chat_metadata: { integrity: 'grp-int' }, user_name: 'User', character_name: 'Group' },
                        body: [{ name: 'Alice', mes: 'Group restored msg' }],
                        integrity: 'grp-int',
                        updatedAt: 1700000002000,
                        createdAt: 1700000000500,
                    },
                    states: {
                        notes: { pinned: true },
                    },
                },
                {
                    kind: 'preset',
                    apiId: 'openai',
                    name: 'RestoredPreset',
                    doc: { temperature: 0.7 },
                    states: {
                        assistant: { draft: 'v1' },
                    },
                },
                {
                    kind: 'theme',
                    name: 'RestoredTheme',
                    doc: { name: 'RestoredTheme', blur_strength: 12 },
                },
            ],
            groupMemberRollback: [
                {
                    groupId: 'g-live',
                    members: ['Alice.png'],
                    disabled_members: ['Alice.png'],
                    chats: ['gc-old'],
                    chat_id: 'gc-old',
                },
                {
                    groupId: 'g-empty',
                    chats: ['gc-fallback'],
                    chat_id: 'gc-fallback',
                },
            ],
            settingsRollback: [
                { type: 'map_entry', path: '/tag_map', key: 'Alice.png', value: ['rpg'] },
                { type: 'map_entry', path: '/power_user/theme_overrides', key: 'RestoredTheme', value: { ui_font: 'Inter' } },
                { type: 'array_item', path: '/extension_settings/note/chara', index: 0, matchBy: 'name', value: { name: 'Alice.png', prompt: 'Alice note', useChara: true } },
                { type: 'array_item', path: '/world_info/charLore', matchBy: 'name', mergeArrayField: 'extraBooks', value: { name: 'Alice', extraBooks: ['RestoredWorld'] } },
                { type: 'array_item', path: '/world_info/charLore', matchBy: 'name', mergeArrayField: 'extraBooks', value: { name: 'NewChar', extraBooks: ['RestoredWorld'] } },
                { type: 'array_item', path: '/world_info/globalSelect', index: 0, value: 'RestoredWorld' },
                { type: 'array_item', path: '/world_info/pinnedWorlds', index: 0, value: 'RestoredWorld' },
                { type: 'array_item', path: '/power_user/preset_groups/openai', matchBy: 'id', mergeArrayField: 'presets', createIfMissing: false, value: { id: 'pg-1', presets: ['RestoredPreset'] } },
                // active_character is currently 'Other.png' -> MUST NOT clobber!
                { type: 'conditional_scalar', path: '/active_character', value: 'Alice.png', whenAbsentOrEmpty: true },
                // persona lorebooks are empty -> MUST restore!
                { type: 'conditional_scalar', path: '/power_user/persona_description_lorebook', value: 'RestoredWorld', whenAbsentOrEmpty: true },
                { type: 'conditional_scalar', path: '/power_user/persona_descriptions/user.png/lorebook', value: 'RestoredWorld', whenAbsentOrEmpty: true, onlyIfParentExists: true },
                // theme + theme_source pair conditional on theme === 'Default'
                {
                    type: 'conditional_scalar',
                    path: '/power_user/theme_source',
                    value: 'user',
                    condition: { path: '/power_user/theme', whenEquals: ['Default', '', null, undefined] },
                },
                { type: 'conditional_scalar', path: '/power_user/theme', value: 'RestoredTheme', whenEquals: ['Default', '', null, undefined] },
            ],
        });

        // Remove skill parent dir to verify restore recreates target parent dirs.
        fs.rmSync(path.join(owner.directories.root, 'skills'), { recursive: true, force: true });

        const result = await restoreTrashEntry(owner, staged.tokenId);

        expect(result.ok).toBe(true);
        expect(result.kind).toBe('character');
        expect(result.updatedGroups).toHaveLength(2);

        // 1. FS files restored
        expect(fs.existsSync(charPng)).toBe(true);
        expect(JSON.parse(fs.readFileSync(sidecarFile, 'utf8'))).toEqual({ floor: 3 });
        expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe('# Skill');

        // 2. Repo records + sidecars restored
        expect(await getWorldInfoRepo().get(handle, 'RestoredWorld')).toEqual({
            entries: { 0: { uid: 0, key: ['dragon'], content: 'Fire' } },
        });
        expect(await getGroupRepo().get(handle, 'g-restored')).toMatchObject({
            id: 'g-restored',
            date_added: 1700000000123,
        });
        const soloChat = await getChatRepo().get(handle, 'Alice', 'solo-1');
        expect(soloChat).not.toBeNull();
        expect(soloChat.body).toEqual([{ name: 'Alice', mes: 'Restored msg' }]);
        expect(soloChat.integrity).toBe('solo-int');
        expect(await getChatRepo().getState(handle, 'Alice', 'solo-1', 'memory')).toEqual({ summary: 'Remembered' });

        const grpChat = await getChatRepo().get(handle, '', 'gc-restored', { isGroup: true, groupId: 'gc-restored' });
        expect(grpChat).not.toBeNull();
        expect(grpChat.integrity).toBe('grp-int');
        expect(await getChatRepo().getState(handle, '', 'gc-restored', 'notes', { isGroup: true, groupId: 'gc-restored' })).toEqual({ pinned: true });

        expect(await getPresetRepo().get(handle, 'openai', 'RestoredPreset')).toEqual({ temperature: 0.7 });
        expect(await getPresetRepo().getState(handle, 'openai', 'RestoredPreset', 'assistant')).toEqual({ draft: 'v1' });
        expect(await getNamedDocRepo().get(handle, 'themes', 'RestoredTheme')).toEqual({ name: 'RestoredTheme', blur_strength: 12 });

        // 3. Group set-merge without clobbering concurrent additions
        const gLive = await getGroupRepo().get(handle, 'g-live');
        expect(gLive.members).toEqual(['Bob.png', 'Alice.png']);
        expect(gLive.disabled_members).toEqual(['Carol.png', 'Alice.png']);
        expect(gLive.chats).toEqual(['gc-new', 'gc-old']);
        expect(gLive.chat_id).toBe('gc-new');

        const gEmpty = await getGroupRepo().get(handle, 'g-empty');
        expect(gEmpty.chats).toEqual(['gc-fallback']);
        expect(gEmpty.chat_id).toBe('gc-fallback');

        // 4. Minimal RFC 6902 settingsDelta without clobbering unrelated/concurrently edited settings
        expect(result.settingsDelta.operations).toEqual([
            { op: 'add', path: '/tag_map/Alice.png', value: ['rpg'] },
            { op: 'add', path: '/power_user/theme_overrides/RestoredTheme', value: { ui_font: 'Inter' } },
            { op: 'add', path: '/extension_settings/note/chara/0', value: { name: 'Alice.png', prompt: 'Alice note', useChara: true } },
            { op: 'add', path: '/world_info_settings/world_info/charLore/0/extraBooks/1', value: 'RestoredWorld' },
            { op: 'add', path: '/world_info_settings/world_info/charLore/1', value: { name: 'NewChar', extraBooks: ['RestoredWorld'] } },
            { op: 'add', path: '/world_info_settings/world_info/globalSelect/0', value: 'RestoredWorld' },
            { op: 'add', path: '/world_info_settings/world_info/pinnedWorlds/0', value: 'RestoredWorld' },
            { op: 'add', path: '/power_user/preset_groups/openai/0/presets/1', value: 'RestoredPreset' },
            { op: 'replace', path: '/power_user/persona_description_lorebook', value: 'RestoredWorld' },
            { op: 'replace', path: '/power_user/persona_descriptions/user.png/lorebook', value: 'RestoredWorld' },
            { op: 'replace', path: '/power_user/theme_source', value: 'user' },
            { op: 'replace', path: '/power_user/theme', value: 'RestoredTheme' },
        ]);

        const liveSettings = await getSettingsRepo().get(handle);
        expect(liveSettings.active_character).toBe('Other.png');
        expect(liveSettings.unrelated_setting).toBe('edited-during-undo');
        expect(liveSettings.tag_map).toEqual({ 'Bob.png': ['sci-fi'], 'Alice.png': ['rpg'] });
        expect(liveSettings.extension_settings.note.chara).toEqual([
            { name: 'Alice.png', prompt: 'Alice note', useChara: true },
            { name: 'Bob.png', prompt: 'Bob note', useChara: false },
        ]);
        expect(liveSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['ExistingBook', 'RestoredWorld'] },
            { name: 'NewChar', extraBooks: ['RestoredWorld'] },
        ]);
        expect(liveSettings.world_info_settings.world_info.globalSelect).toEqual(['RestoredWorld', 'ExistingWorld']);
        expect(liveSettings.world_info_settings.world_info.pinnedWorlds).toEqual(['RestoredWorld', 'ExistingPinned']);
        expect(liveSettings.power_user.preset_groups.openai).toEqual([
            { id: 'pg-1', name: 'RenamedDuringUndo', presets: ['NewPreset', 'RestoredPreset'] },
        ]);
        expect(liveSettings.power_user.theme).toBe('RestoredTheme');
        expect(liveSettings.power_user.theme_source).toBe('user');
        expect(liveSettings.power_user.persona_description_lorebook).toBe('RestoredWorld');
        expect(liveSettings.power_user.persona_descriptions['user.png'].lorebook).toBe('RestoredWorld');

        // 5. Caches invalidated and trash dir removed
        expect(skillInvalidations).toEqual([handle]);
        expect(await getReadyRecentChatIndexEntry(owner, path.join(owner.directories.chats, 'Alice', 'solo-1.jsonl'))).toBeNull();
        const metaIndex = await getCharacterMetadataIndex(owner);
        expect(metaIndex.get('Alice.png')?.boundWorld).toBe('RestoredWorld');

        const trashEntryDir = path.join(resolveUserTrashRoot(owner), staged.tokenId);
        expect(fs.existsSync(trashEntryDir)).toBe(false);
    });

    test.each([
        ['character_png'],
        ['world_info'],
        ['preset'],
        ['theme'],
        ['group'],
        ['chat'],
        ['group_chat'],
    ])('restoreTrashEntry throws TrashConflictError when target %s was recreated, leaving both new entity and active trash untouched', async (targetType) => {
        const stagedSpec = {
            kind: targetType === 'character_png' ? 'character' : targetType,
            fsMoves: [],
            repoRecords: [],
        };

        let recreateNewEntity;
        let verifyNewEntityIntact;

        if (targetType === 'character_png') {
            const pngPath = writeCardPng(owner.directories.characters, 'Collide.png', {
                spec: 'chara_card_v2',
                data: { name: 'OldCollide' },
            });
            stagedSpec.fsMoves.push({ from: pngPath, kind: 'character_png' });
            recreateNewEntity = async () => {
                writeCardPng(owner.directories.characters, 'Collide.png', {
                    spec: 'chara_card_v2',
                    data: { name: 'NewCollide' },
                });
            };
            verifyNewEntityIntact = async () => {
                const idx = await getCharacterMetadataIndex(owner);
                expect(idx.get('Collide.png')?.folderName).toBe('NewCollide');
            };
        } else if (targetType === 'world_info') {
            stagedSpec.repoRecords.push({
                kind: 'world_info',
                name: 'WorldCollide',
                doc: { entries: { 0: { uid: 0, content: 'Old' } } },
            });
            recreateNewEntity = () => getWorldInfoRepo().save(handle, 'WorldCollide', { entries: { 0: { uid: 0, content: 'New' } } });
            verifyNewEntityIntact = async () => {
                expect(await getWorldInfoRepo().get(handle, 'WorldCollide')).toEqual({ entries: { 0: { uid: 0, content: 'New' } } });
            };
        } else if (targetType === 'preset') {
            stagedSpec.repoRecords.push({
                kind: 'preset',
                apiId: 'openai',
                name: 'PresetCollide',
                doc: { temperature: 0.1 },
            });
            recreateNewEntity = () => getPresetRepo().save(handle, 'openai', 'PresetCollide', { temperature: 0.9 });
            verifyNewEntityIntact = async () => {
                expect(await getPresetRepo().get(handle, 'openai', 'PresetCollide')).toEqual({ temperature: 0.9 });
            };
        } else if (targetType === 'theme') {
            stagedSpec.repoRecords.push({
                kind: 'theme',
                name: 'ThemeCollide',
                doc: { name: 'ThemeCollide', version: 'old' },
            });
            recreateNewEntity = () => getNamedDocRepo().save(handle, 'themes', 'ThemeCollide', { name: 'ThemeCollide', version: 'new' });
            verifyNewEntityIntact = async () => {
                expect(await getNamedDocRepo().get(handle, 'themes', 'ThemeCollide')).toEqual({ name: 'ThemeCollide', version: 'new' });
            };
        } else if (targetType === 'group') {
            stagedSpec.repoRecords.push({
                kind: 'group',
                id: 'GroupCollide',
                doc: { id: 'GroupCollide', name: 'OldGroup' },
            });
            recreateNewEntity = () => getGroupRepo().save(handle, 'GroupCollide', { id: 'GroupCollide', name: 'NewGroup' });
            verifyNewEntityIntact = async () => {
                expect(await getGroupRepo().get(handle, 'GroupCollide')).toMatchObject({ name: 'NewGroup' });
            };
        } else if (targetType === 'chat') {
            stagedSpec.repoRecords.push({
                kind: 'chat',
                charDir: 'Alice',
                name: 'ChatCollide',
                record: {
                    header: { chat_metadata: {}, user_name: 'U', character_name: 'A' },
                    body: [{ mes: 'Old' }],
                },
            });
            recreateNewEntity = () => getChatRepo().save(handle, 'Alice', 'ChatCollide', { chat_metadata: {}, user_name: 'U', character_name: 'A' }, [{ mes: 'New' }]);
            verifyNewEntityIntact = async () => {
                const c = await getChatRepo().get(handle, 'Alice', 'ChatCollide');
                expect(c.body).toEqual([{ mes: 'New' }]);
            };
        } else if (targetType === 'group_chat') {
            stagedSpec.repoRecords.push({
                kind: 'group_chat',
                name: 'GroupChatCollide',
                groupId: 'GroupChatCollide',
                record: {
                    header: { chat_metadata: {}, user_name: 'U', character_name: 'G' },
                    body: [{ mes: 'OldGroupChat' }],
                },
            });
            recreateNewEntity = () => getChatRepo().save(handle, '', 'GroupChatCollide', { chat_metadata: {}, user_name: 'U', character_name: 'G' }, [{ mes: 'NewGroupChat' }], null, { isGroup: true, groupId: 'GroupChatCollide' });
            verifyNewEntityIntact = async () => {
                const c = await getChatRepo().get(handle, '', 'GroupChatCollide', { isGroup: true, groupId: 'GroupChatCollide' });
                expect(c.body).toEqual([{ mes: 'NewGroupChat' }]);
            };
        }

        // Add a second non-colliding item to ensure collision fails BEFORE mutating anything.
        const helperWorld = { kind: 'world_info', name: 'NonCollidingWorld', doc: { entries: {} } };
        stagedSpec.repoRecords.unshift(helperWorld);

        const staged = await stageTrashEntry(owner, stagedSpec);
        await recreateNewEntity();

        let caught;
        try {
            await restoreTrashEntry(owner, staged.tokenId);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(TrashConflictError);
        expect(caught.conflicts.length).toBeGreaterThanOrEqual(1);

        // Neither partial mutation nor trash deletion happened.
        expect(await getWorldInfoRepo().exists(handle, 'NonCollidingWorld')).toBe(false);
        await verifyNewEntityIntact();

        const manifestPath = path.join(resolveUserTrashRoot(owner), staged.tokenId, 'manifest.json');
        expect(fs.existsSync(manifestPath)).toBe(true);
        expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).state).toBe('active');
    });

    test('commitTrashEntry physically deletes trash and is idempotent on repeat or missing token', async () => {
        const pngPath = writeCardPng(owner.directories.characters, 'CommitChar.png', {
            spec: 'chara_card_v2',
            data: { name: 'CommitChar' },
        });
        const staged = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: pngPath, kind: 'character_png' }],
        });
        const trashEntryDir = path.join(resolveUserTrashRoot(owner), staged.tokenId);
        expect(fs.existsSync(trashEntryDir)).toBe(true);

        const first = await commitTrashEntry(owner, staged.tokenId);
        expect(first).toEqual({ ok: true, alreadyPurged: false });
        expect(fs.existsSync(trashEntryDir)).toBe(false);

        const second = await commitTrashEntry(owner, staged.tokenId);
        expect(second).toEqual({ ok: true, alreadyPurged: true });

        const missing = await commitTrashEntry(owner, 'nonexistent-token-123');
        expect(missing).toEqual({ ok: true, alreadyPurged: true });
    });

    test('concurrent restoreTrashEntry and commitTrashEntry serialize cleanly on per-token lock', async () => {
        // Case 1: restore starts first and delays mid-way; commit waits and sees alreadyPurged: true.
        const png1 = writeCardPng(owner.directories.characters, 'Race1.png', {
            spec: 'chara_card_v2',
            data: { name: 'Race1' },
        });
        const staged1 = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: png1, kind: 'character_png' }],
        });

        const origRename = fs.promises.rename.bind(fs.promises);
        let releaseFirstRename;
        const firstRenameEntered = new Promise(r => { releaseFirstRename = r; });
        let continueRename;
        const renameGate = new Promise(r => { continueRename = r; });

        const spy1 = jest.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => {
            releaseFirstRename();
            await renameGate;
            return origRename(a, b);
        });

        const restoreP1 = restoreTrashEntry(owner, staged1.tokenId);
        await firstRenameEntered;
        const commitP1 = commitTrashEntry(owner, staged1.tokenId);
        continueRename();

        const [res1, com1] = await Promise.all([restoreP1, commitP1]);
        spy1.mockRestore();

        expect(res1.ok).toBe(true);
        expect(com1).toEqual({ ok: true, alreadyPurged: true });
        expect(fs.existsSync(png1)).toBe(true);
        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), staged1.tokenId))).toBe(false);

        // Case 2: commit starts first and delays mid-way; restore waits and throws TrashNotFoundError.
        const png2 = writeCardPng(owner.directories.characters, 'Race2.png', {
            spec: 'chara_card_v2',
            data: { name: 'Race2' },
        });
        const staged2 = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: png2, kind: 'character_png' }],
        });

        const origRm = fs.promises.rm.bind(fs.promises);
        let releaseRm;
        const rmEntered = new Promise(r => { releaseRm = r; });
        let continueRm;
        const rmGate = new Promise(r => { continueRm = r; });

        const spy2 = jest.spyOn(fs.promises, 'rm').mockImplementation(async (target, opts) => {
            releaseRm();
            await rmGate;
            return origRm(target, opts);
        });

        const commitP2 = commitTrashEntry(owner, staged2.tokenId);
        await rmEntered;
        const restoreP2 = restoreTrashEntry(owner, staged2.tokenId).catch(e => e);
        continueRm();

        const [com2, res2] = await Promise.all([commitP2, restoreP2]);
        spy2.mockRestore();

        expect(com2).toEqual({ ok: true, alreadyPurged: false });
        expect(res2).toBeInstanceOf(TrashNotFoundError);
        expect(fs.existsSync(png2)).toBe(false);
    });

    test('sweepExpiredTrashEntries removes expired and stale purging entries while keeping active unexpired entries intact', async () => {
        const trashRoot = resolveUserTrashRoot(owner);
        const now = Date.now();

        // Active unexpired
        const active = await stageTrashEntry(owner, { kind: 'world_info', repoRecords: [] });
        // Expired active
        const expiredDir = path.join(trashRoot, 'expired-token');
        fs.mkdirSync(expiredDir, { recursive: true });
        fs.writeFileSync(path.join(expiredDir, 'manifest.json'), JSON.stringify({
            tokenId: 'expired-token',
            handle,
            kind: 'theme',
            state: 'active',
            createdAt: now - TRASH_TTL_MS - 5000,
            expiresAt: now - 1000,
        }));
        // Stale purging (even with future expiresAt)
        const purgingDir = path.join(trashRoot, 'purging-token');
        fs.mkdirSync(purgingDir, { recursive: true });
        fs.writeFileSync(path.join(purgingDir, 'manifest.json'), JSON.stringify({
            tokenId: 'purging-token',
            handle,
            kind: 'preset',
            state: 'purging',
            createdAt: now - 1000,
            expiresAt: now + 60_000,
        }));

        const sweepResult = await sweepExpiredTrashEntries(dataRoot);
        expect(sweepResult.scanned).toBe(3);
        expect(sweepResult.removed).toBe(2);
        expect(fs.existsSync(path.join(trashRoot, active.tokenId))).toBe(true);
        expect(fs.existsSync(expiredDir)).toBe(false);
        expect(fs.existsSync(purgingDir)).toBe(false);

        const stop = startTrashCleanupScheduler(dataRoot, { intervalMs: 60_000 });
        cleanupHandles.push(() => stop());
        expect(typeof stop).toBe('function');
        stop();
    });

    test('restoreTrashEntry rolls back fsMoves, repoRecords, and groupMemberRollback if settings patch fails mid-restore', async () => {
        await getSettingsRepo().save(handle, { tag_map: {} });
        await getGroupRepo().save(handle, 'g-rollback', {
            id: 'g-rollback',
            name: 'Rollback Group',
            members: ['Bob.png'],
            disabled_members: [],
            chats: [],
            chat_id: '',
        });

        const pngPath = writeCardPng(owner.directories.characters, 'RollbackChar.png', {
            spec: 'chara_card_v2',
            data: { name: 'RollbackChar' },
        });
        const staged = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: pngPath, kind: 'character_png' }],
            repoRecords: [
                {
                    kind: 'world_info',
                    name: 'RollbackWorld',
                    doc: { entries: {} },
                },
            ],
            groupMemberRollback: [
                { groupId: 'g-rollback', members: ['RollbackChar.png'] },
            ],
            settingsRollback: [
                { type: 'map_entry', path: '/tag_map', key: 'RollbackChar.png', value: ['tag1'] },
            ],
        });

        const patchSpy = jest.spyOn(getSettingsRepo(), 'patch').mockRejectedValueOnce(new Error('Simulated settings patch error'));
        await expect(restoreTrashEntry(owner, staged.tokenId)).rejects.toThrow('Simulated settings patch error');
        patchSpy.mockRestore();

        // Live state must be completely rolled back and active trash entry preserved.
        expect(fs.existsSync(pngPath)).toBe(false);
        expect(await getWorldInfoRepo().exists(handle, 'RollbackWorld')).toBe(false);
        expect((await getGroupRepo().get(handle, 'g-rollback')).members).toEqual(['Bob.png']);
        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), staged.tokenId, 'manifest.json'))).toBe(true);
    });

    test('commitTrashEntry fails closed under read-only mode without deleting staged trash', async () => {
        const pngPath = writeCardPng(owner.directories.characters, 'ReadOnlyCommit.png', {
            spec: 'chara_card_v2',
            data: { name: 'ReadOnlyCommit' },
        });
        const staged = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: pngPath, kind: 'character_png' }],
        });
        const trashEntryDir = path.join(resolveUserTrashRoot(owner), staged.tokenId);

        setReadOnly(true);
        await expect(commitTrashEntry(owner, staged.tokenId)).rejects.toThrow(StorageReadOnlyError);
        expect(fs.existsSync(path.join(trashEntryDir, 'manifest.json'))).toBe(true);
        setReadOnly(false);

        expect(await commitTrashEntry(owner, staged.tokenId)).toEqual({ ok: true, alreadyPurged: false });
        expect(fs.existsSync(trashEntryDir)).toBe(false);
    });

    test('restoreTrashEntry serializes concurrent different-token restores on settingsRollback, groupMemberRollback, and colliding targets', async () => {
        await getSettingsRepo().save(handle, {
            power_user: { theme: 'Default' },
            tag_map: {},
            world_info_settings: { world_info: { globalSelect: ['Base'] } },
        });
        await getGroupRepo().save(handle, 'g-concurrent', {
            id: 'g-concurrent',
            name: 'Concurrent Group',
            members: ['Existing.png'],
            disabled_members: [],
            chats: ['gc-existing'],
            chat_id: 'gc-existing',
        });

        const pngA = writeCardPng(owner.directories.characters, 'ConcurrentA.png', {
            spec: 'chara_card_v2',
            data: { name: 'ConcurrentA' },
        });
        const pngB = writeCardPng(owner.directories.characters, 'ConcurrentB.png', {
            spec: 'chara_card_v2',
            data: { name: 'ConcurrentB' },
        });

        const stagedA = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: pngA, kind: 'character_png' }],
            groupMemberRollback: [{
                groupId: 'g-concurrent',
                members: ['ConcurrentA.png'],
                chats: ['gc-a'],
            }],
            settingsRollback: [
                { type: 'map_entry', path: '/tag_map', key: 'ConcurrentA.png', value: ['tagA'] },
                { type: 'array_item', path: '/world_info_settings/world_info/globalSelect', value: 'WorldA' },
                { type: 'conditional_scalar', path: '/power_user/theme', value: 'ThemeA', whenEquals: ['Default'] },
            ],
        });
        const stagedB = await stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [{ from: pngB, kind: 'character_png' }],
            groupMemberRollback: [{
                groupId: 'g-concurrent',
                members: ['ConcurrentB.png'],
                chats: ['gc-b'],
            }],
            settingsRollback: [
                { type: 'map_entry', path: '/tag_map', key: 'ConcurrentB.png', value: ['tagB'] },
                { type: 'array_item', path: '/world_info_settings/world_info/globalSelect', value: 'WorldB' },
                { type: 'conditional_scalar', path: '/power_user/theme', value: 'ThemeB', whenEquals: ['Default'] },
            ],
        });

        // Inject an async gap inside GroupRepo.get and SettingsRepo.get so unserialized
        // different-token restores would read stale snapshots and clobber each other.
        const origGroupGet = getGroupRepo().get.bind(getGroupRepo());
        const origSettingsGet = getSettingsRepo().get.bind(getSettingsRepo());
        let sawCompositeInsideSettings = false;
        const groupGetSpy = jest.spyOn(getGroupRepo(), 'get').mockImplementation(async (...args) => {
            const val = await origGroupGet(...args);
            await new Promise((r) => setTimeout(r, 20));
            return val;
        });
        const settingsGetSpy = jest.spyOn(getSettingsRepo(), 'get').mockImplementation(async (...args) => {
            if (isCompositeWorldMutationActive(getStorageEngine(), handle)) {
                sawCompositeInsideSettings = true;
            }
            const val = await origSettingsGet(...args);
            await new Promise((r) => setTimeout(r, 20));
            return val;
        });

        let resA;
        let resB;
        try {
            [resA, resB] = await Promise.all([
                restoreTrashEntry(owner, stagedA.tokenId),
                restoreTrashEntry(owner, stagedB.tokenId),
            ]);
        } finally {
            groupGetSpy.mockRestore();
            settingsGetSpy.mockRestore();
        }

        expect(sawCompositeInsideSettings).toBe(true);
        expect(resA.ok).toBe(true);
        expect(resB.ok).toBe(true);

        const mergedGroup = await getGroupRepo().get(handle, 'g-concurrent');
        expect(mergedGroup.members).toHaveLength(3);
        expect(mergedGroup.members[0]).toBe('Existing.png');
        expect(mergedGroup.members).toEqual(expect.arrayContaining(['Existing.png', 'ConcurrentA.png', 'ConcurrentB.png']));
        expect(mergedGroup.chats).toHaveLength(3);
        expect(mergedGroup.chats).toEqual(expect.arrayContaining(['gc-existing', 'gc-a', 'gc-b']));

        const mergedSettings = await getSettingsRepo().get(handle);
        expect(mergedSettings.tag_map).toEqual({
            'ConcurrentA.png': ['tagA'],
            'ConcurrentB.png': ['tagB'],
        });
        expect(mergedSettings.world_info_settings.world_info.globalSelect).toHaveLength(3);
        expect(mergedSettings.world_info_settings.world_info.globalSelect).toEqual(expect.arrayContaining(['Base', 'WorldA', 'WorldB']));

        const themeInA = resA.settingsDelta.operations.some((op) => op.path === '/power_user/theme');
        const themeInB = resB.settingsDelta.operations.some((op) => op.path === '/power_user/theme');
        expect(themeInA !== themeInB).toBe(true);
        expect(mergedSettings.power_user.theme).toBe(themeInA ? 'ThemeA' : 'ThemeB');

        // Concurrent restores on different tokens targeting the same world must serialize
        // so one succeeds and the second fails cleanly with TrashConflictError.
        const collide1 = await stageTrashEntry(owner, {
            kind: 'world_info',
            repoRecords: [{ kind: 'world_info', name: 'SharedRaceWorld', doc: { entries: { 0: { uid: 0, content: 'v1' } } } }],
        });
        const collide2 = await stageTrashEntry(owner, {
            kind: 'world_info',
            repoRecords: [{ kind: 'world_info', name: 'SharedRaceWorld', doc: { entries: { 0: { uid: 0, content: 'v2' } } } }],
        });

        const origWorldExists = getWorldInfoRepo().exists.bind(getWorldInfoRepo());
        const worldExistsSpy = jest.spyOn(getWorldInfoRepo(), 'exists').mockImplementation(async (...args) => {
            const exists = await origWorldExists(...args);
            await new Promise((r) => setTimeout(r, 20));
            return exists;
        });

        let outcomes;
        try {
            outcomes = await Promise.allSettled([
                restoreTrashEntry(owner, collide1.tokenId),
                restoreTrashEntry(owner, collide2.tokenId),
            ]);
        } finally {
            worldExistsSpy.mockRestore();
        }

        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o) => o.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toBeInstanceOf(TrashConflictError);

        const firstWon = outcomes[0].status === 'fulfilled';
        const winner = firstWon
            ? { tokenId: collide1.tokenId, expectedContent: 'v1' }
            : { tokenId: collide2.tokenId, expectedContent: 'v2' };
        const loser = firstWon ? collide2 : collide1;

        expect(await getWorldInfoRepo().get(handle, 'SharedRaceWorld')).toEqual({
            entries: { 0: { uid: 0, content: winner.expectedContent } },
        });
        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), winner.tokenId, 'manifest.json'))).toBe(false);
        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), loser.tokenId, 'manifest.json'))).toBe(true);
    });

    test('restoreTrashEntry skips parent container creation when conditional_scalar rule does not match or has undefined value', async () => {
        await getSettingsRepo().save(handle, {});

        const staged = await stageTrashEntry(owner, {
            kind: 'theme',
            repoRecords: [],
            settingsRollback: [
                { type: 'conditional_scalar', path: '/power_user/theme', value: 'RestoredTheme', whenEquals: ['Default'] },
                { type: 'conditional_scalar', path: '/missing_parent/nested/flag', value: undefined },
            ],
        });

        const patchSpy = jest.spyOn(getSettingsRepo(), 'patch');
        try {
            const result = await restoreTrashEntry(owner, staged.tokenId);

            expect(result.settingsDelta.operations).toEqual([]);
            expect(patchSpy).not.toHaveBeenCalled();
            expect(await getSettingsRepo().get(handle)).toEqual({});
        } finally {
            patchSpy.mockRestore();
        }
    });

    test('purgeUserTrash deletes target user trash root without touching other users', async () => {
        const bobDirs = buildDirs(path.join(dataRoot, 'bob'));
        const bobOwner = { handle: 'bob', directories: bobDirs };
        const aliceStaged = await stageTrashEntry(owner, { kind: 'theme', repoRecords: [] });
        const bobStaged = await stageTrashEntry(bobOwner, { kind: 'theme', repoRecords: [] });

        await purgeUserTrash(owner, handle);
        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), aliceStaged.tokenId))).toBe(false);
        expect(fs.existsSync(path.join(resolveUserTrashRoot(bobOwner), bobStaged.tokenId))).toBe(true);

        await purgeUserTrash(dataRoot, 'bob');
        expect(fs.existsSync(path.join(resolveUserTrashRoot(bobOwner), bobStaged.tokenId))).toBe(false);
    });

    test('stageTrashEntry rejects colliding normalized trashRelPath values without moving files', async () => {
        const pngA = writeCardPng(owner.directories.characters, 'CollA.png', { spec: 'chara_card_v2', data: { name: 'CollA' } });
        const pngB = writeCardPng(owner.directories.characters, 'CollB.png', { spec: 'chara_card_v2', data: { name: 'CollB' } });

        await expect(stageTrashEntry(owner, {
            kind: 'character',
            fsMoves: [
                { from: pngA, trashRelPath: 'shared/item.png', kind: 'character_png' },
                { from: pngB, trashRelPath: 'shared/./item.png', kind: 'character_png' },
            ],
        })).rejects.toThrow(TrashValidationError);

        expect(fs.existsSync(pngA)).toBe(true);
        expect(fs.existsSync(pngB)).toBe(true);
    });

    test('restoreTrashEntry rejects malformed non-array or non-object manifest.fsMoves with TrashValidationError', async () => {
        const stagedNonArray = await stageTrashEntry(owner, { kind: 'theme', repoRecords: [] });
        const manifestPath1 = path.join(resolveUserTrashRoot(owner), stagedNonArray.tokenId, 'manifest.json');
        const m1 = JSON.parse(fs.readFileSync(manifestPath1, 'utf8'));
        m1.fsMoves = { bad: true };
        fs.writeFileSync(manifestPath1, JSON.stringify(m1));
        await expect(restoreTrashEntry(owner, stagedNonArray.tokenId)).rejects.toThrow(TrashValidationError);

        const stagedBadItem = await stageTrashEntry(owner, { kind: 'theme', repoRecords: [] });
        const manifestPath2 = path.join(resolveUserTrashRoot(owner), stagedBadItem.tokenId, 'manifest.json');
        const m2 = JSON.parse(fs.readFileSync(manifestPath2, 'utf8'));
        m2.fsMoves = ['not-an-object'];
        fs.writeFileSync(manifestPath2, JSON.stringify(m2));
        await expect(restoreTrashEntry(owner, stagedBadItem.tokenId)).rejects.toThrow(TrashValidationError);
    });

    test('group record rollback in restoreTrashEntry preserves non-staged live group chats', async () => {
        await getSettingsRepo().save(handle, { tag_map: {} });
        await getChatRepo().save(
            handle,
            '',
            'live-chat-keep',
            { chat_metadata: {}, user_name: 'U', character_name: 'G' },
            [{ mes: 'Keep alive during rollback' }],
            null,
            { isGroup: true, groupId: 'live-chat-keep' },
        );

        const staged = await stageTrashEntry(owner, {
            kind: 'group',
            repoRecords: [
                {
                    kind: 'group',
                    id: 'grp-rb-safe',
                    doc: { id: 'grp-rb-safe', name: 'Safe Group', chats: ['live-chat-keep'], chat_id: 'live-chat-keep' },
                },
            ],
            settingsRollback: [
                { type: 'map_entry', path: '/tag_map', key: 'grp-rb-safe', value: ['t1'] },
            ],
        });

        const patchSpy = jest.spyOn(getSettingsRepo(), 'patch').mockRejectedValueOnce(new Error('Forced rollback after group save'));
        try {
            await expect(restoreTrashEntry(owner, staged.tokenId)).rejects.toThrow('Forced rollback after group save');
        } finally {
            patchSpy.mockRestore();
        }

        // Restored group metadata was rolled back, while the non-staged live group chat survived intact.
        expect(await getGroupRepo().get(handle, 'grp-rb-safe')).toBeNull();
        const preservedChat = await getChatRepo().get(handle, '', 'live-chat-keep', { isGroup: true, groupId: 'live-chat-keep' });
        expect(preservedChat).not.toBeNull();
        expect(preservedChat.body).toEqual([{ mes: 'Keep alive during rollback' }]);
    });

    test('sweepExpiredTrashEntries expires active manifests with missing or non-finite expiresAt past mtimeMs + TRASH_TTL_MS', async () => {
        const trashRoot = resolveUserTrashRoot(owner);
        const now = Date.now();

        const missingExpDir = path.join(trashRoot, 'missing-expires-token');
        fs.mkdirSync(missingExpDir, { recursive: true });
        fs.writeFileSync(path.join(missingExpDir, 'manifest.json'), JSON.stringify({
            tokenId: 'missing-expires-token',
            handle,
            kind: 'theme',
            state: 'active',
        }));

        const badExpDir = path.join(trashRoot, 'nonfinite-expires-token');
        fs.mkdirSync(badExpDir, { recursive: true });
        fs.writeFileSync(path.join(badExpDir, 'manifest.json'), JSON.stringify({
            tokenId: 'nonfinite-expires-token',
            handle,
            kind: 'theme',
            state: 'active',
            expiresAt: 'not-a-number',
        }));

        // Before mtimeMs + TRASH_TTL_MS -> kept intact.
        const beforeSweep = await sweepExpiredTrashEntries(dataRoot, { now: () => now + 1000 });
        expect(beforeSweep.removed).toBe(0);
        expect(fs.existsSync(missingExpDir)).toBe(true);
        expect(fs.existsSync(badExpDir)).toBe(true);

        // Past mtimeMs + TRASH_TTL_MS -> swept cleanly.
        const afterSweep = await sweepExpiredTrashEntries(dataRoot, { now: () => now + TRASH_TTL_MS + 5000 });
        expect(afterSweep.removed).toBe(2);
        expect(fs.existsSync(missingExpDir)).toBe(false);
        expect(fs.existsSync(badExpDir)).toBe(false);
    });
});

describe('HTTP /api/trash router and user lifecycle cleanup integration', () => {
    let dataRoot;
    let handle;
    let owner;
    let prevDataRoot;
    let idempotencyMw;

    function buildTrashApp({ withPrivateEndpoints = false } = {}) {
        idempotencyMw = createIdempotencyMiddleware();
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle, name: 'Alice', admin: true, enabled: true, password: '', salt: '' },
                directories: owner.directories,
            };
            next();
        });
        app.use(syncWriteGateMiddleware());
        app.use(idempotencyMw);
        if (withPrivateEndpoints) {
            setupPrivateEndpoints(app);
        } else {
            app.use('/api/trash', trashRouter);
        }
        app.use('/api/users', usersAdminRouter);
        app.use('/api/users', usersPrivateRouter);
        app.use(storageErrorHandler);
        return app;
    }

    beforeEach(async () => {
        setReadOnly(false);
        dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-trash-http-'));
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = dataRoot;
        handle = 'alice';
        const dirsByHandle = new Map();
        const getDirs = (h) => {
            if (!dirsByHandle.has(h)) {
                dirsByHandle.set(h, buildDirs(path.join(dataRoot, h)));
            }
            return dirsByHandle.get(h);
        };
        owner = { handle, directories: getDirs(handle) };
        await initStorage({ mode: 'sqlite', directoriesByHandle: getDirs });
    });

    afterEach(async () => {
        setReadOnly(false);
        idempotencyMw?.dispose?.();
        idempotencyMw = null;
        try {
            await getStorageEngine().close();
        } catch {
            // ignore
        }
        globalThis.DATA_ROOT = prevDataRoot;
        fs.rmSync(dataRoot, { recursive: true, force: true });
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('POST /api/trash/restore and POST /api/trash/commit cover 200, 400, 404, 409, and 503 storage_read_only', async () => {
        const app = buildTrashApp({ withPrivateEndpoints: true });

        // 400 on invalid tokenId
        for (const badToken of [undefined, '', '../etc/passwd', 'a/b', 'bad token']) {
            await request(app)
                .post('/api/trash/restore')
                .send({ tokenId: badToken })
                .expect(400);
            await request(app)
                .post('/api/trash/commit')
                .send({ tokenId: badToken })
                .expect(400);
        }

        // 404 on missing or expired token on /restore
        await request(app)
            .post('/api/trash/restore')
            .send({ tokenId: 'missing-token-1' })
            .expect(404);

        const expiredDir = path.join(resolveUserTrashRoot(owner), 'expired-http');
        fs.mkdirSync(expiredDir, { recursive: true });
        fs.writeFileSync(path.join(expiredDir, 'manifest.json'), JSON.stringify({
            tokenId: 'expired-http',
            handle,
            kind: 'world_info',
            state: 'active',
            createdAt: Date.now() - 20 * 60 * 1000,
            expiresAt: Date.now() - 1000,
        }));
        await request(app)
            .post('/api/trash/restore')
            .send({ tokenId: 'expired-http' })
            .expect(404);

        // 200 restore via /api/trash/restore (mounted via setupPrivateEndpoints) + idempotency replay
        const stagedRestore = await stageTrashEntry(owner, {
            kind: 'world_info',
            repoRecords: [
                {
                    kind: 'world_info',
                    name: 'HttpWorld',
                    doc: { entries: { 0: { uid: 0, content: 'HTTP restored' } } },
                },
            ],
        });

        // 503 storage_read_only forwarded to storageErrorHandler for both /restore and /commit
        setReadOnly(true);
        const roRes = await request(app)
            .post('/api/trash/restore')
            .send({ tokenId: stagedRestore.tokenId })
            .expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
        const roCommitRes = await request(app)
            .post('/api/trash/commit')
            .send({ tokenId: stagedRestore.tokenId })
            .expect(503);
        expect(roCommitRes.body.error).toBe('storage_read_only');
        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), stagedRestore.tokenId, 'manifest.json'))).toBe(true);
        setReadOnly(false);

        const okRes = await request(app)
            .post('/api/trash/restore')
            .set('X-Idempotency-Key', 'restore-idem-1')
            .send({ tokenId: stagedRestore.tokenId })
            .expect(200);
        expect(okRes.body.ok).toBe(true);
        expect(okRes.body.kind).toBe('world_info');
        expect(await getWorldInfoRepo().get(handle, 'HttpWorld')).toEqual({
            entries: { 0: { uid: 0, content: 'HTTP restored' } },
        });

        // Idempotent replay returns cached 200 without failing with 404
        const replayRes = await request(app)
            .post('/api/trash/restore')
            .set('X-Idempotency-Key', 'restore-idem-1')
            .send({ tokenId: stagedRestore.tokenId })
            .expect(200);
        expect(replayRes.body).toEqual(okRes.body);

        // 409 restore_collision when target recreated before Undo, then 200 /commit
        const stagedCollide = await stageTrashEntry(owner, {
            kind: 'theme',
            repoRecords: [
                { kind: 'theme', name: 'HttpTheme', doc: { name: 'HttpTheme', v: 1 } },
            ],
        });
        await getNamedDocRepo().save(handle, 'themes', 'HttpTheme', { name: 'HttpTheme', v: 2 });

        const conflictRes = await request(app)
            .post('/api/trash/restore')
            .send({ tokenId: stagedCollide.tokenId })
            .expect(409);
        expect(conflictRes.body.code).toBe('restore_collision');
        expect(conflictRes.body.conflicts).toHaveLength(1);
        expect(await getNamedDocRepo().get(handle, 'themes', 'HttpTheme')).toEqual({ name: 'HttpTheme', v: 2 });

        const commit1 = await request(app)
            .post('/api/trash/commit')
            .send({ tokenId: stagedCollide.tokenId })
            .expect(200);
        expect(commit1.body).toEqual({ ok: true, alreadyPurged: false });

        const commit2 = await request(app)
            .post('/api/trash/commit')
            .send({ tokenId: stagedCollide.tokenId })
            .expect(200);
        expect(commit2.body).toEqual({ ok: true, alreadyPurged: true });
    });

    test('users-admin /delete purges target user trash and clears idempotency entries', async () => {
        const app = buildTrashApp();
        await storage.init({ dir: path.join(dataRoot, '_storage'), ttl: false, expiredInterval: 0 });
        await storage.setItem('user:bob', {
            handle: 'bob',
            name: 'Bob',
            created: 0,
            password: '',
            salt: '',
            admin: false,
            enabled: true,
        });

        const bobOwner = { handle: 'bob', directories: buildDirs(path.join(dataRoot, 'bob')) };
        const bobStaged = await stageTrashEntry(bobOwner, { kind: 'theme', repoRecords: [] });

        // Populate idempotency cache for bob (without passing through trash router: hit any idempotent route)
        let bobCalls = 0;
        app.post('/api/test-bob', (_req, res) => {
            bobCalls += 1;
            res.json({ bobCalls });
        });
        const bobApp = express();
        bobApp.use(express.json());
        bobApp.use((req, _res, next) => {
            req.user = { profile: { handle: 'bob' }, directories: bobOwner.directories };
            next();
        });
        bobApp.use(idempotencyMw);
        bobApp.post('/api/test-bob', (_req, res) => {
            bobCalls += 1;
            res.json({ bobCalls });
        });
        await request(bobApp).post('/api/test-bob').set('X-Idempotency-Key', 'bob-k1').expect(200);
        await request(bobApp).post('/api/test-bob').set('X-Idempotency-Key', 'bob-k1').expect(200);
        expect(bobCalls).toBe(1);

        await request(app)
            .post('/api/users/delete')
            .send({ handle: 'bob', purge: false })
            .expect(204);

        expect(fs.existsSync(path.join(resolveUserTrashRoot(bobOwner), bobStaged.tokenId))).toBe(false);

        // Idempotency store for bob was cleared -> repeating key executes fresh handler.
        await request(bobApp).post('/api/test-bob').set('X-Idempotency-Key', 'bob-k1').expect(200);
        expect(bobCalls).toBe(2);
    });

    test('users-private /reset-step2 purges user trash and clears idempotency entries', async () => {
        const app = buildTrashApp();
        await storage.init({ dir: path.join(dataRoot, '_storage'), ttl: false, expiredInterval: 0 });
        await storage.setItem('user:alice', {
            handle: 'alice',
            name: 'Alice',
            created: 0,
            password: '',
            salt: '',
            admin: true,
            enabled: true,
        });
        const staged = await stageTrashEntry(owner, { kind: 'world_info', repoRecords: [] });
        fs.writeFileSync(path.join(owner.directories.root, 'settings.json'), '{}');

        // Seed idempotency entry for alice on /api/trash/commit
        await request(app)
            .post('/api/trash/commit')
            .set('X-Idempotency-Key', 'alice-reset-idem')
            .send({ tokenId: 'missing-idempotent-probe' })
            .expect(200);

        // Trigger reset-step1 (captures logged 6-digit code), then reset-step2
        const logged = [];
        const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => {
            logged.push(args.map(String).join(' '));
        });
        try {
            await request(app)
                .post('/api/users/reset-step1')
                .send({})
                .expect(204);
        } finally {
            logSpy.mockRestore();
        }
        const resetLine = logged.map(removeColorFormatting).find(line => /reset code is:/i.test(line));
        const codeMatch = resetLine?.match(/(\d{6})/);
        expect(codeMatch).toBeTruthy();

        await request(app)
            .post('/api/users/reset-step2')
            .send({ code: codeMatch[1] })
            .expect(204);

        expect(fs.existsSync(path.join(resolveUserTrashRoot(owner), staged.tokenId))).toBe(false);

        // Verify clearIdempotencyStoreForHandle was invoked (re-staging & committing with same key executes fresh)
        const stagedAfter = await stageTrashEntry(owner, { kind: 'world_info', repoRecords: [] });
        const commitAfter = await request(app)
            .post('/api/trash/commit')
            .set('X-Idempotency-Key', 'alice-reset-idem')
            .send({ tokenId: stagedAfter.tokenId })
            .expect(200);
        expect(commitAfter.body).toEqual({ ok: true, alreadyPurged: false });
    });

    test('users-private /restore-backup and /import/data-zip invalidate character caches, clear idempotency store, and purge trash on overwrite', async () => {
        const restoreHandle = 'carol';
        const carolDirs = buildDirs(path.join(dataRoot, restoreHandle));
        await initStorage({
            mode: 'sqlite',
            directoriesByHandle: (h) => (h === restoreHandle ? carolDirs : owner.directories),
        });
        const carolOwner = { handle: restoreHandle, directories: carolDirs };

        await storage.init({ dir: path.join(dataRoot, '_storage'), ttl: false, expiredInterval: 0 });
        await storage.setItem(`user:${restoreHandle}`, {
            handle: restoreHandle,
            name: 'Carol',
            created: 0,
            password: '',
            salt: '',
            admin: true,
            enabled: true,
        });

        let injectedUploadFile = null;
        const app = express();
        app.use(express.json());
        idempotencyMw = createIdempotencyMiddleware();
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: restoreHandle, admin: true },
                directories: carolDirs,
            };
            if (injectedUploadFile) {
                req.file = injectedUploadFile;
                injectedUploadFile = null;
            }
            next();
        });
        app.use(syncWriteGateMiddleware());
        app.use(idempotencyMw);
        app.use('/api/trash', trashRouter);
        app.use('/api/users', usersPrivateRouter);
        app.use(storageErrorHandler);

        // Seed v1 character card and create backup archive containing v1
        const aliceCardPath = writeCardPng(carolDirs.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'backup-v1', extensions: {} },
        });
        fs.writeFileSync(path.join(carolDirs.root, 'settings.json'), '{}');

        const backupRes = await request(app)
            .post('/api/users/backup')
            .send({ handle: restoreHandle, selection: { characters: true, settings: true } })
            .buffer(true)
            .parse((res, cb) => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => cb(null, Buffer.concat(chunks)));
            })
            .expect(200);
        const archiveBytes = backupRes.body;
        const archivePath = path.join(dataRoot, 'carol-backup.zip');
        fs.writeFileSync(archivePath, archiveBytes);

        // Overwrite Alice.png on disk with v2 and warm character resource view + card memory cache
        writeCardPng(carolDirs.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'live-v2-stale', extensions: {} },
        });
        await readCharacterData(aliceCardPath);
        const cachedBefore = await getCharacterResourceView(carolOwner, 'Alice.png');
        expect(JSON.parse(cachedBefore.raw).data.description).toBe('live-v2-stale');
        expect(getCachedCharacterResourceView(restoreHandle, 'Alice.png')).toBeDefined();

        // Stage a trash entry and cache an idempotency key before overwrite restore
        const stagedBeforeRestore = await stageTrashEntry(carolOwner, { kind: 'world_info', repoRecords: [] });
        await request(app)
            .post('/api/trash/commit')
            .set('X-Idempotency-Key', 'restore-idem-clear-1')
            .send({ tokenId: 'probe-before-restore' })
            .expect(200);

        // Upload backup chunks and invoke POST /api/users/restore-backup in overwrite mode
        const session = await createRestoreUploadSession({
            dataRoot,
            handle: restoreHandle,
            fileName: 'carol-backup.zip',
            size: archiveBytes.length,
        });
        await writeRestoreUploadChunk({
            dataRoot,
            uploadId: session.uploadId,
            offset: 0,
            stream: Readable.from([archiveBytes]),
            declaredSize: archiveBytes.length,
        });
        await finalizeRestoreUpload({ dataRoot, uploadId: session.uploadId, meta: session.meta });

        await request(app)
            .post('/api/users/restore-backup')
            .send({
                handle: restoreHandle,
                uploadId: session.uploadId,
                mode: 'overwrite',
                selection: { characters: true, settings: true },
            })
            .expect(200);

        // 1. Character resource view & card memory caches invalidated -> reading returns restored backup-v1
        expect(getCachedCharacterResourceView(restoreHandle, 'Alice.png')).toBeUndefined();
        expect(JSON.parse(await readCharacterData(aliceCardPath)).data.description).toBe('backup-v1');

        // 2. Selective overwrite (characters + settings only) preserves unrelated trash entries
        expect(fs.existsSync(path.join(resolveUserTrashRoot(carolOwner), stagedBeforeRestore.tokenId))).toBe(true);

        // 3. Idempotency cache was cleared for handle
        let counterCalls = 0;
        app.post('/api/test-counter', (_req, res) => {
            counterCalls += 1;
            res.json({ counterCalls });
        });
        const stagedAfter1 = await stageTrashEntry(carolOwner, { kind: 'world_info', repoRecords: [] });
        await request(app).post('/api/test-counter').set('X-Idempotency-Key', 'zip-import-idem').send({}).expect(200);
        expect(counterCalls).toBe(1);

        // Warm v2 cache again before /import/data-zip
        writeCardPng(carolDirs.characters, 'Alice.png', {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'before-data-zip', extensions: {} },
        });
        await getCharacterResourceView(carolOwner, 'Alice.png');
        expect(getCachedCharacterResourceView(restoreHandle, 'Alice.png')).toBeDefined();

        const zipCopyPath = path.join(dataRoot, 'upload-data.zip');
        fs.copyFileSync(archivePath, zipCopyPath);
        injectedUploadFile = { path: zipCopyPath, originalname: 'backup.zip' };

        await request(app)
            .post('/api/users/import/data-zip')
            .send({ mode: 'overwrite' })
            .expect(200);

        expect(getCachedCharacterResourceView(restoreHandle, 'Alice.png')).toBeUndefined();
        expect(JSON.parse(await readCharacterData(aliceCardPath)).data.description).toBe('backup-v1');
        expect(fs.existsSync(path.join(resolveUserTrashRoot(carolOwner), stagedAfter1.tokenId))).toBe(false);

        const afterZipIdem = await request(app).post('/api/test-counter').set('X-Idempotency-Key', 'zip-import-idem').send({}).expect(200);
        expect(afterZipIdem.body.counterCalls).toBe(2);
    });

    test('stageTrashEntry, restoreTrashEntry, and rollbackStagedTrashEntry handle EXDEV cross-device moves via cp + rm', async () => {
        const charPng = writeCardPng(owner.directories.characters, 'ExdevHero.png', {
            spec: 'chara_card_v2',
            data: { name: 'ExdevHero' },
        });
        const spriteFile = path.join(owner.directories.characters, 'ExdevHero', 'smile.png');
        fs.mkdirSync(path.dirname(spriteFile), { recursive: true });
        fs.writeFileSync(spriteFile, 'exdev-sprite-bytes');

        const exdevError = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
        const renameSpy = jest.spyOn(fs.promises, 'rename').mockRejectedValue(exdevError);
        const cpSpy = jest.spyOn(fs.promises, 'cp');

        try {
            const staged = await stageTrashEntry(owner, {
                kind: 'character',
                fsMoves: [
                    { from: charPng, kind: 'character_png' },
                    { from: path.join(owner.directories.characters, 'ExdevHero'), kind: 'sprite_dir' },
                ],
            });
            expect(renameSpy).toHaveBeenCalled();
            expect(cpSpy).toHaveBeenCalled();
            expect(fs.existsSync(charPng)).toBe(false);
            expect(fs.existsSync(spriteFile)).toBe(false);

            const restored = await restoreTrashEntry(owner, staged.tokenId);
            expect(restored.ok).toBe(true);
            expect(fs.existsSync(charPng)).toBe(true);
            expect(fs.readFileSync(spriteFile, 'utf8')).toBe('exdev-sprite-bytes');

            // Also verify rollbackStagedTrashEntry under EXDEV
            const staged2 = await stageTrashEntry(owner, {
                kind: 'character',
                fsMoves: [{ from: charPng, kind: 'character_png' }],
            });
            expect(fs.existsSync(charPng)).toBe(false);
            await rollbackStagedTrashEntry(owner, staged2);
            expect(fs.existsSync(charPng)).toBe(true);
        } finally {
            renameSpy.mockRestore();
            cpSpy.mockRestore();
        }
    });

    test('POST /api/quick-replies/rename cascades SettingsRepo updates atomically and POST /api/quick-replies/delete supports undoable trash restore with 409 collision check', async () => {
        const app = buildTrashApp();
        app.use('/api/quick-replies', quickRepliesRouter);
        app.use(storageErrorHandler);

        const qrDoc = {
            version: 2,
            name: 'CombatMacros',
            disableSend: false,
            placeBeforeInput: false,
            injectInput: false,
            qrList: [
                {
                    id: 1,
                    label: 'Slash',
                    message: '/send Attack!',
                    contextList: [{ set: 'CombatMacros', isChained: true }],
                },
            ],
        };
        await request(app).post('/api/quick-replies/save').send(qrDoc).expect(200);
        await request(app).post('/api/quick-replies/save').send({ name: 'ExistingSet', qrList: [] }).expect(200);

        const initialSettings = {
            extension_settings: {
                quickReplyV2: {
                    isEnabled: true,
                    config: {
                        setList: [
                            { set: 'CombatMacros', isVisible: true },
                            { set: 'ExistingSet', isVisible: false },
                        ],
                    },
                    characterConfigs: {
                        'Alice.png': {
                            setList: [{ set: 'CombatMacros', isVisible: true }],
                        },
                    },
                },
                quickReply: {
                    selectedPreset: 'CombatMacros',
                    config: {
                        setList: [{ set: 'CombatMacros', name: 'CombatMacros' }],
                    },
                    charConfig: {
                        'Alice.png': {
                            name: 'CombatMacros',
                            setList: [{ name: 'CombatMacros' }],
                        },
                    },
                },
            },
        };
        await getSettingsRepo().save(handle, initialSettings);

        // Read-only rejection on rename and delete
        setReadOnly(true);
        const roRename = await request(app)
            .post('/api/quick-replies/rename')
            .send({ oldName: 'CombatMacros', newName: 'BattleMacros' })
            .expect(503);
        expect(roRename.body.error).toBe('storage_read_only');
        const roDelete = await request(app)
            .post('/api/quick-replies/delete')
            .send({ name: 'CombatMacros', undoable: true })
            .expect(503);
        expect(roDelete.body.error).toBe('storage_read_only');
        setReadOnly(false);

        // 404 when oldName does not exist; 409 when newName collides
        await request(app)
            .post('/api/quick-replies/rename')
            .send({ oldName: 'MissingSet', newName: 'Anything' })
            .expect(404);
        await request(app)
            .post('/api/quick-replies/rename')
            .send({ oldName: 'CombatMacros', newName: 'ExistingSet' })
            .expect(409);

        // Valid atomic rename
        const renameRes = await request(app)
            .post('/api/quick-replies/rename')
            .send({ oldName: 'CombatMacros', newName: 'BattleMacros' })
            .expect(200);
        expect(renameRes.body).toMatchObject({
            ok: true,
            oldName: 'CombatMacros',
            newName: 'BattleMacros',
            settingsDelta: { operations: expect.any(Array) },
        });
        expect(await getNamedDocRepo().get(handle, 'quickReplies', 'CombatMacros')).toBeNull();
        const renamedDoc = await getNamedDocRepo().get(handle, 'quickReplies', 'BattleMacros');
        expect(renamedDoc).toMatchObject({
            name: 'BattleMacros',
            qrList: [
                expect.objectContaining({
                    contextList: [{ set: 'BattleMacros', isChained: true }],
                }),
            ],
        });

        const liveAfterRename = await getSettingsRepo().get(handle);
        expect(liveAfterRename.extension_settings.quickReplyV2.config.setList[0].set).toBe('BattleMacros');
        expect(liveAfterRename.extension_settings.quickReplyV2.characterConfigs['Alice.png'].setList[0].set).toBe('BattleMacros');
        expect(liveAfterRename.extension_settings.quickReply.selectedPreset).toBe('BattleMacros');
        expect(liveAfterRename.extension_settings.quickReply.config.setList[0]).toEqual({
            set: 'BattleMacros',
            name: 'BattleMacros',
        });
        expect(liveAfterRename.extension_settings.quickReply.charConfig['Alice.png']).toEqual({
            name: 'BattleMacros',
            setList: [{ name: 'BattleMacros' }],
        });
        expect(applyJsonPatch(initialSettings, renameRes.body.settingsDelta.operations)).toEqual(liveAfterRename);

        // Undoable delete -> trash restore
        const delUndoRes = await request(app)
            .post('/api/quick-replies/delete')
            .send({ name: 'BattleMacros', undoable: true })
            .expect(200);
        expect(delUndoRes.body.ok).toBe(true);
        expect(typeof delUndoRes.body.trashToken).toBe('string');
        expect(typeof delUndoRes.body.expiresAt).toBe('number');
        expect(await getNamedDocRepo().get(handle, 'quickReplies', 'BattleMacros')).toBeNull();

        const restoreRes = await request(app)
            .post('/api/trash/restore')
            .send({ tokenId: delUndoRes.body.trashToken })
            .expect(200);
        expect(restoreRes.body.ok).toBe(true);
        expect(await getNamedDocRepo().get(handle, 'quickReplies', 'BattleMacros')).toEqual(renamedDoc);

        // Collision check on restore when target recreated
        const delUndoRes2 = await request(app)
            .post('/api/quick-replies/delete')
            .send({ name: 'BattleMacros', undoable: true })
            .expect(200);
        await request(app)
            .post('/api/quick-replies/save')
            .send({ name: 'BattleMacros', qrList: [{ id: 99, label: 'New' }] })
            .expect(200);
        const collideRes = await request(app)
            .post('/api/trash/restore')
            .send({ tokenId: delUndoRes2.body.trashToken })
            .expect(409);
        expect(collideRes.body.code).toBe('restore_collision');
    });

    test('withOptionalSyncGate resolves userRoot from handle-only owner and enforces writer lock and dirty notification', async () => {
        const dirtyCalls = [];
        setDirtyListener((info) => dirtyCalls.push(info));
        try {
            const releaseWriter = await acquireWriter(owner.directories.root);
            let settled = false;
            const pending = withOptionalSyncGate({ handle }, true, async () => {
                settled = true;
                return 'ok-handle-only';
            });
            while (getGateState(owner.directories.root).waitingReaders === 0) {
                await new Promise((resolve) => setImmediate(resolve));
            }
            expect(settled).toBe(false);
            releaseWriter();
            expect(await pending).toBe('ok-handle-only');
            expect(dirtyCalls).toEqual([{ handle, userRoot: owner.directories.root }]);
        } finally {
            setDirtyListener(null);
        }
    });
});
