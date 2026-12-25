// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { write as writeCardChunk } from '../../src/character-card-parser.js';
import { deleteCharactersBatch } from '../../src/characters/delete.js';
import { listCharacterChats } from '../../src/characters/read.js';
import { deleteChatAtomic, deleteGroupAtomic } from '../../src/chats/atomic-delete-rename.js';
import { listGroupChats } from '../../src/chats/read.js';
import {
    deleteRecentChatIndexForHandle,
    ensureRecentChatIndex,
    refreshRecentChatIndexEntry,
} from '../../src/chats/recent-index.js';
import { router as charactersRouter } from '../../src/endpoints/characters.js';
import { router as chatsRouter } from '../../src/endpoints/chats.js';
import { router as groupsRouter } from '../../src/endpoints/groups.js';
import { router as presetsRouter } from '../../src/endpoints/presets.js';
import { router as stateRouter } from '../../src/endpoints/state.js';
import { router as worldInfoRouter } from '../../src/endpoints/worldinfo.js';
import { deletePresetsBatch } from '../../src/presets/service.js';
import { buildSettingsResponse } from '../../src/settings/service.js';
import {
    getChatRepo,
    getGroupRepo,
    getNamedDocRepo,
    getPresetRepo,
    getWorldInfoRepo,
} from '../../src/storage/index.js';
import { buildSidecarFilename } from '../../src/storage/engines/sidecar-naming.js';
import { getWorldInfoBatch, patchWorldInfo } from '../../src/worldinfo/service.js';
import { encodeBoundPresetStateKey } from '../../public/scripts/lib/bound-preset-state-key.js';
import { executeDeleteCharactersFlow } from '../../public/scripts/character/delete-character-flow.js';
import {
    executeDeleteCharacterChatFlow,
    executeDeleteGroupChatFlow,
    executeDeleteGroupFlow,
} from '../../public/scripts/chats/lifecycle-flows.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';

const SEED_PNG = fileURLToPath(new URL('../../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function seedCard(charsDir, avatarFile, name = avatarFile.replace(/\.png$/i, '')) {
    fs.mkdirSync(charsDir, { recursive: true });
    const png = writeCardChunk(SEED_BUFFER, JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        data: { name, description: `Card ${name}`, extensions: {} },
    }));
    const fullPath = path.join(charsDir, avatarFile);
    fs.writeFileSync(fullPath, png);
    return fullPath;
}

const identityT = (strings, ...vals) => (
    Array.isArray(strings)
        ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '')
        : String(strings)
);

describe.each(['fs', 'sqlite'])('corrupt resource isolation, HTTP error mapping, and 2B delete recovery on %s', (mode) => {
    let harness;

    async function setupHarness() {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use('/api/characters', charactersRouter);
                app.use('/api/chats', chatsRouter);
                app.use('/api/groups', groupsRouter);
                app.use('/api/presets', presetsRouter);
                app.use('/api/state', stateRouter);
                app.use('/api/worldinfo', worldInfoRouter);
            },
        });
        return harness;
    }

    function corruptChat(charDir, name, { isGroup = false } = {}) {
        if (mode === 'sqlite') {
            const db = harness.engine._dbFor(harness.handle);
            const invalidChatDoc = JSON.stringify({ header: 'not-an-object', body: 'not-an-array' });
            if (isGroup) {
                db.prepare('UPDATE chats SET doc = ? WHERE handle = ? AND is_group = 1 AND group_id = ?')
                    .run(invalidChatDoc, harness.handle, name);
            } else {
                db.prepare('UPDATE chats SET doc = ? WHERE handle = ? AND char_dir = ? AND name = ? AND is_group = 0')
                    .run(invalidChatDoc, harness.handle, charDir, name);
            }
        } else {
            const filePath = isGroup
                ? path.join(harness.dirs.groupChats, `${name}.jsonl`)
                : path.join(harness.dirs.chats, charDir, `${name}.jsonl`);
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, '{corrupt-chat\n', 'utf8');
        }
    }

    function corruptChatState(charDir, name, namespace, { isGroup = false } = {}) {
        if (mode === 'sqlite') {
            const db = harness.engine._dbFor(harness.handle);
            if (isGroup) {
                db.prepare('UPDATE chat_states SET doc = ? WHERE handle = ? AND is_group = 1 AND group_id = ? AND namespace = ?')
                    .run('{corrupt-state', harness.handle, name, namespace);
            } else {
                db.prepare('UPDATE chat_states SET doc = ? WHERE handle = ? AND char_dir = ? AND name = ? AND is_group = 0 AND namespace = ?')
                    .run('{corrupt-state', harness.handle, charDir, name, namespace);
            }
        } else {
            const dir = isGroup ? harness.dirs.groupChats : path.join(harness.dirs.chats, charDir);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, buildSidecarFilename(name, namespace)), '{corrupt-state', 'utf8');
        }
    }

    function corruptPreset(name) {
        if (mode === 'sqlite') {
            const db = harness.engine._dbFor(harness.handle);
            db.prepare('UPDATE presets SET doc = ? WHERE handle = ? AND dir_key = ? AND name = ?')
                .run('{corrupt-preset', harness.handle, 'openAI_Settings', name);
        } else {
            fs.writeFileSync(path.join(harness.dirs.openAI_Settings, `${name}.json`), '{corrupt-preset', 'utf8');
        }
    }

    function corruptPresetState(name, namespace) {
        if (mode === 'sqlite') {
            const db = harness.engine._dbFor(harness.handle);
            db.prepare('UPDATE preset_states SET doc = ? WHERE handle = ? AND dir_key = ? AND name = ? AND namespace = ?')
                .run('{corrupt-preset-state', harness.handle, 'openAI_Settings', name, namespace);
        } else {
            const flatPath = path.join(harness.dirs.openAI_Settings, `${name}.luker-state.${namespace}.json`);
            if (fs.existsSync(flatPath)) {
                fs.writeFileSync(flatPath, '{corrupt-preset-state', 'utf8');
                return;
            }
            const extRoot = path.join(harness.dirs.openAI_Settings, '.luker-preset-records');
            if (fs.existsSync(extRoot)) {
                const walk = (dir) => {
                    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) walk(full);
                        else if (entry.name === 'value.json') fs.writeFileSync(full, '{corrupt-preset-state', 'utf8');
                    }
                };
                walk(extRoot);
                return;
            }
            fs.writeFileSync(flatPath, '{corrupt-preset-state', 'utf8');
        }
    }

    function corruptWorld(name) {
        if (mode === 'sqlite') {
            const db = harness.engine._dbFor(harness.handle);
            db.prepare('UPDATE worlds SET doc = ? WHERE handle = ? AND name = ?')
                .run('{corrupt-world', harness.handle, name);
        } else {
            fs.writeFileSync(path.join(harness.dirs.worlds, `${name}.json`), '{corrupt-world', 'utf8');
        }
    }

    function corruptGlobalState(namespace) {
        if (mode === 'sqlite') {
            const db = harness.engine._dbFor(harness.handle);
            db.prepare('UPDATE named_docs SET doc = ? WHERE handle = ? AND bucket = ? AND name = ?')
                .run('{corrupt-global-state', harness.handle, 'globalStates', namespace);
        } else {
            fs.mkdirSync(harness.dirs.states, { recursive: true });
            fs.writeFileSync(path.join(harness.dirs.states, `${namespace}.json`), '{corrupt-global-state', 'utf8');
        }
    }

    afterEach(async () => {
        if (harness) {
            deleteRecentChatIndexForHandle(harness.handle);
            await harness.cleanup();
            harness = null;
        }
        jest.restoreAllMocks();
    });

    test('B-5: chat listing, recent-index build/refresh, group listing, and solo fallback selection isolate unreadable chats', async () => {
        await setupHarness();
        const owner = { handle: harness.handle, directories: harness.dirs };
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        seedCard(harness.dirs.characters, 'Alice.png', 'Alice');
        await chatRepo.save(harness.handle, 'Alice', 'good-solo', { user_name: 'U', chat_metadata: {} }, [{ name: 'Alice', mes: 'hi' }], null);
        await chatRepo.save(harness.handle, 'Alice', 'bad-solo', { user_name: 'U', chat_metadata: {} }, [{ name: 'Alice', mes: 'bad' }], null);
        await chatRepo.save(harness.handle, 'Alice', 'to-delete', { user_name: 'U', chat_metadata: {} }, [{ name: 'Alice', mes: 'bye' }], null);
        await chatRepo.save(harness.handle, null, 'good-gc', { user_name: 'U', chat_metadata: {} }, [{ name: 'Alice', mes: 'group ok' }], null, { isGroup: true, groupId: 'good-gc' });
        await chatRepo.save(harness.handle, null, 'bad-gc', { user_name: 'U', chat_metadata: {} }, [{ name: 'Alice', mes: 'group bad' }], null, { isGroup: true, groupId: 'bad-gc' });
        await groupRepo.save(harness.handle, 'grp-1', { id: 'grp-1', name: 'Party', members: ['Alice.png'], chats: ['good-gc', 'bad-gc'], chat_id: 'good-gc' });

        corruptChat('Alice', 'bad-solo');
        corruptChat('', 'bad-gc', { isGroup: true });

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        const charChats = await listCharacterChats(owner, 'Alice.png');
        expect(charChats.map((c) => c.file_id).sort()).toEqual(['good-solo', 'to-delete']);

        const groupChats = await listGroupChats(owner, { groupId: 'grp-1' });
        expect(groupChats.map((c) => c.file_id)).toEqual(['good-gc']);

        const index = await ensureRecentChatIndex(owner);
        const indexedIds = Array.from(index.values()).map((entry) => entry.file_id).sort();
        expect(indexedIds).toEqual(['good-gc', 'good-solo', 'to-delete']);

        // Corrupt a previously cached chat and refresh: index evicts stale entry instead of throwing.
        corruptChat('Alice', 'good-solo');
        await refreshRecentChatIndexEntry(owner, path.join(harness.dirs.chats, 'Alice', 'good-solo.jsonl'), { avatar: 'Alice.png' });
        expect(Array.from(index.values()).map((entry) => entry.file_id).sort()).toEqual(['good-gc', 'to-delete']);

        // Deleting to-delete with selectFallbackChat when all remaining solo chats are unreadable yields nextChatFile: null.
        const delRes = await deleteChatAtomic(owner, {
            isGroup: false,
            avatarUrl: 'Alice.png',
            chatFile: 'to-delete',
            selectFallbackChat: true,
            undoable: true,
            syncGate: false,
        });
        expect(delRes.ok).toBe(true);
        expect(delRes.nextChatFile).toBeNull();
        expect(warnSpy).toHaveBeenCalled();
    });

    test('B-5: PresetRepo.listWithDocs, buildSettingsResponse, deletePresetsBatch, and getWorldInfoBatch isolate corrupt documents', async () => {
        await setupHarness();
        const owner = { handle: harness.handle, directories: harness.dirs };
        const presetRepo = getPresetRepo();
        const worldRepo = getWorldInfoRepo();

        await presetRepo.save(harness.handle, 'openai', 'GoodPreset', { temperature: 0.7 });
        await presetRepo.save(harness.handle, 'openai', 'BadPreset', { temperature: 0.5 });
        await presetRepo.setState(harness.handle, 'openai', 'GoodPreset', 'corrupt-ns', { x: 1 });
        corruptPreset('BadPreset');

        await worldRepo.save(harness.handle, 'GoodBook', { entries: { 0: { uid: 0, content: 'ok' } } });
        await worldRepo.save(harness.handle, 'BadBook', { entries: { 0: { uid: 0, content: 'bad' } } });
        corruptWorld('BadBook');

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        // listWithDocs skips corrupt preset while point get() still fails fast with PRESET_DOCUMENT_INVALID.
        const listed = await presetRepo.listWithDocs(harness.handle, 'openai');
        expect(listed.map((p) => p.name)).toEqual(['GoodPreset']);
        await expect(presetRepo.get(harness.handle, 'openai', 'BadPreset')).rejects.toMatchObject({ code: 'PRESET_DOCUMENT_INVALID' });

        // buildSettingsResponse succeeds in both full and bootstrap modes even when the selected preset is corrupt.
        const fullResp = await buildSettingsResponse(owner, { includePresetContents: true, syncGate: false });
        expect(fullResp.openai_setting_names).toEqual(['GoodPreset']);

        await request(harness.server).post('/api/presets/save').send({ apiId: 'openai', name: 'AnotherGood', preset: { temperature: 0.9 } }).expect(200);
        const bootResp = await buildSettingsResponse(owner, { includePresetContents: false, syncGate: false });
        expect(bootResp.openai_setting_names).toContain('GoodPreset');

        // Corrupt preset state causes undoable batch delete to record invalid_resource in failed[] instead of 500,
        // and undoable: false deletes it cleanly.
        corruptPresetState('GoodPreset', 'corrupt-ns');
        const undoableDel = await deletePresetsBatch(owner, {
            apiId: 'openai',
            names: ['GoodPreset', 'AnotherGood'],
            undoable: true,
            syncGate: false,
        });
        expect(undoableDel.deleted).toEqual(['AnotherGood']);
        expect(undoableDel.failed).toEqual([
            expect.objectContaining({ name: 'GoodPreset', code: 'invalid_resource' }),
        ]);

        const forceDel = await deletePresetsBatch(owner, {
            apiId: 'openai',
            names: ['GoodPreset'],
            undoable: false,
            syncGate: false,
        });
        expect(forceDel.deleted).toEqual(['GoodPreset']);
        expect(forceDel.failed).toEqual([]);
        expect(await presetRepo.exists(harness.handle, 'openai', 'GoodPreset')).toBe(false);

        // getWorldInfoBatch isolates BadBook and returns GoodBook.
        const worldBatch = await getWorldInfoBatch(owner, ['GoodBook', 'BadBook'], { syncGate: false });
        expect(Object.keys(worldBatch)).toEqual(['GoodBook']);
        expect(worldBatch.GoodBook.entries['0'].content).toBe('ok');
        expect(warnSpy).toHaveBeenCalled();
    });

    test('B-11: Express endpoints map corrupt resources to 422 invalid_resource and missing resources to 404', async () => {
        await setupHarness();
        const owner = { handle: harness.handle, directories: harness.dirs };
        const worldRepo = getWorldInfoRepo();
        const namedDocRepo = getNamedDocRepo();

        // Corrupt character PNG -> POST /get, POST /edit return 422; missing -> 404.
        fs.writeFileSync(path.join(harness.dirs.characters, 'Broken.png'), 'not-a-png', 'utf8');

        const getBroken = await request(harness.server)
            .post('/api/characters/get')
            .send({ avatar_url: 'Broken.png' })
            .expect(422);
        expect(getBroken.body.code).toBe('invalid_resource');

        const editMissing = await request(harness.server)
            .post('/api/characters/edit')
            .send({ avatar_url: 'Missing.png', ch_name: 'Missing' })
            .expect(404);
        expect(editMissing.body.code).toBe('not_found');

        const editBroken = await request(harness.server)
            .post('/api/characters/edit')
            .send({ avatar_url: 'Broken.png', ch_name: 'Broken' })
            .expect(422);
        expect(editBroken.body.code).toBe('invalid_resource');

        await request(harness.server)
            .post('/api/characters/snapshot')
            .send({ avatar_url: 'Missing.png' })
            .expect(404);

        // WorldInfo patch on corrupt book -> 422 invalid_resource (both service & route).
        await worldRepo.save(harness.handle, 'CorruptPatchBook', { entries: {} });
        corruptWorld('CorruptPatchBook');
        await expect(
            patchWorldInfo(owner, 'CorruptPatchBook', [{ op: 'add', path: '/entries/0', value: { uid: 0 } }], { syncGate: false }),
        ).rejects.toMatchObject({ status: 422, code: 'invalid_resource' });

        const patchWorldRes = await request(harness.server)
            .post('/api/worldinfo/patch')
            .send({ name: 'CorruptPatchBook', operations: [{ op: 'add', path: '/entries/0', value: { uid: 0 } }] })
            .expect(422);
        expect(patchWorldRes.body.code).toBe('invalid_resource');

        // Global state patch on corrupt state -> 422 invalid_resource.
        await namedDocRepo.save(harness.handle, 'globalStates', 'broken_ns', { ok: true });
        corruptGlobalState('broken_ns');
        const patchStateRes = await request(harness.server)
            .post('/api/state/patch')
            .send({ namespace: 'broken_ns', operations: [{ op: 'replace', path: '/ok', value: false }] })
            .expect(422);
        expect(patchStateRes.body.code).toBe('invalid_resource');
    });

    test('A-7 backend: corrupt chat state & bound preset state block undoable delete with invalid_resource, isolate siblings in multi-character batch, and permanently delete with undoable: false', async () => {
        await setupHarness();
        const owner = { handle: harness.handle, directories: harness.dirs };
        const chatRepo = getChatRepo();
        const presetRepo = getPresetRepo();
        const groupRepo = getGroupRepo();

        // 1. Multi-character batch with corrupt chat + corrupt bound preset state + healthy sibling
        seedCard(harness.dirs.characters, 'Healthy.png', 'Healthy');
        seedCard(harness.dirs.characters, 'BadChatChar.png', 'BadChatChar');
        seedCard(harness.dirs.characters, 'BadPresetChar.png', 'BadPresetChar');

        await chatRepo.save(harness.handle, 'BadChatChar', 'chat1', { user_name: 'U', chat_metadata: {} }, [{ name: 'BadChatChar', mes: 'hi' }], null);
        await chatRepo.setState(harness.handle, 'BadChatChar', 'chat1', 'corrupt_ns', { ok: true });
        corruptChatState('BadChatChar', 'chat1', 'corrupt_ns');

        const boundKey = encodeBoundPresetStateKey('BadPresetChar.png', 'CharPreset');
        await presetRepo.setState(harness.handle, 'openai', boundKey, 'corrupt_bound_ns', { ok: true });
        corruptPresetState(boundKey, 'corrupt_bound_ns');

        const batchRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({
                avatars: ['Healthy.png', 'BadChatChar.png', 'BadPresetChar.png'],
                deleteChats: true,
                undoable: true,
            })
            .expect(200);

        expect(batchRes.body.deleted).toEqual(['Healthy.png']);
        expect(batchRes.body.failed).toEqual(expect.arrayContaining([
            expect.objectContaining({ avatar: 'BadChatChar.png', code: 'invalid_resource' }),
            expect.objectContaining({ avatar: 'BadPresetChar.png', code: 'invalid_resource' }),
        ]));
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Healthy.png'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'BadChatChar.png'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'BadPresetChar.png'))).toBe(true);

        // Single-character undoable delete with corrupt chat state -> 422 invalid_resource
        const singleErrRes = await request(harness.server)
            .post('/api/characters/delete-batch')
            .send({ avatars: ['BadChatChar.png'], deleteChats: true, undoable: true })
            .expect(422);
        expect(singleErrRes.body.code).toBe('invalid_resource');

        // Permanent delete (undoable: false) succeeds for both corrupt characters and clears corrupt bound preset states
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const forceRes = await deleteCharactersBatch(owner, {
            avatars: ['BadChatChar.png', 'BadPresetChar.png'],
            deleteChats: true,
            undoable: false,
            syncGate: false,
        });
        expect(forceRes.deleted.sort()).toEqual(['BadChatChar.png', 'BadPresetChar.png']);
        expect(forceRes.failed).toEqual([]);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'BadChatChar.png'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'BadPresetChar.png'))).toBe(false);
        expect(await presetRepo.listStateNamespaces(harness.handle, 'openai', boundKey)).toEqual([]);

        // 2. Chat & Group atomic delete with corrupt chat_state: undoable -> 422, undoable: false -> 200
        seedCard(harness.dirs.characters, 'Solo.png', 'Solo');
        await chatRepo.save(harness.handle, 'Solo', 'solo-bad-state', { user_name: 'U', chat_metadata: {} }, [], null);
        await chatRepo.setState(harness.handle, 'Solo', 'solo-bad-state', 'badns', { a: 1 });
        corruptChatState('Solo', 'solo-bad-state', 'badns');

        const soloUndoRes = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .send({ avatarUrl: 'Solo.png', chatFile: 'solo-bad-state', undoable: true })
            .expect(422);
        expect(soloUndoRes.body.code).toBe('invalid_resource');

        const soloForceRes = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .send({ avatarUrl: 'Solo.png', chatFile: 'solo-bad-state', undoable: false })
            .expect(200);
        expect(soloForceRes.body.ok).toBe(true);
        expect(await chatRepo.exists(harness.handle, 'Solo', 'solo-bad-state')).toBe(false);

        await chatRepo.save(harness.handle, null, 'grp-bad-chat', { user_name: 'U', chat_metadata: {} }, [], null, { isGroup: true, groupId: 'grp-bad-chat' });
        await chatRepo.setState(harness.handle, null, 'grp-bad-chat', 'badns', { a: 1 }, { isGroup: true, groupId: 'grp-bad-chat' });
        corruptChatState('', 'grp-bad-chat', 'badns', { isGroup: true });
        await groupRepo.save(harness.handle, 'grp-bad', { id: 'grp-bad', name: 'BrokenGroup', members: [], chats: ['grp-bad-chat'], chat_id: 'grp-bad-chat' });

        await expect(deleteGroupAtomic(owner, { groupId: 'grp-bad', undoable: true, syncGate: false }))
            .rejects.toMatchObject({ status: 422, code: 'invalid_resource' });

        const grpForceRes = await deleteGroupAtomic(owner, { groupId: 'grp-bad', undoable: false, syncGate: false });
        expect(grpForceRes.ok).toBe(true);
        expect(await groupRepo.get(harness.handle, 'grp-bad')).toBeNull();
        expect(await chatRepo.exists(harness.handle, null, 'grp-bad-chat', { isGroup: true, groupId: 'grp-bad-chat' })).toBe(false);
        expect(warnSpy).toHaveBeenCalled();
    });
});

describe('A-7 frontend 2B permanent delete retry flows (characters, solo chat, group chat, group)', () => {
    test('executeDeleteCharactersFlow retries on 422 invalid_resource and on multi-select failed invalid_resource without restoring permanently deleted avatars on Undo', async () => {
        const requests = [];
        const emittedEvents = [];
        const undoToasts = [];
        const characters = [
            { avatar: 'Good.png', name: 'Good', data: { name: 'Good' } },
            { avatar: 'Corrupt.png', name: 'Corrupt', data: { name: 'Corrupt' } },
        ];
        const confirmPermanentDelete = jest.fn(async () => true);

        const deps = {
            characters,
            groups: [],
            getThisChid: () => undefined,
            setCharacterId: jest.fn(),
            getSelectedGroup: () => null,
            getName2: () => '',
            getNeutralCharacterName: () => 'Neutral',
            confirmChatSwitchGuard: jest.fn(async () => true),
            waitForChatSwitchAvailability: jest.fn(async () => true),
            confirmTempChatClose: jest.fn(async () => true),
            fetchMediaDeletionCandidates: jest.fn(async () => ({ groups: [], boundLorebooks: {} })),
            promptMediaDeletion: jest.fn(),
            promptBoundLorebooksDeletion: jest.fn(async () => false),
            cancelSaveCharacterDebounced: jest.fn(),
            setDeletionInProgress: jest.fn(),
            flushPendingSettingsSave: jest.fn(async () => {}),
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            reconcileServerSettingsDelta: jest.fn(),
            accountStorage: null,
            getCharacterName: (c) => c?.name || '',
            sanitizeCharacterName: (n) => n,
            buildDefaultChatName: () => 'default',
            notifyInfoCharDelete: jest.fn(),
            teardownActiveChatUI: jest.fn(async () => {}),
            printCharacters: jest.fn(async () => {}),
            showUndoToast: jest.fn((opts) => undoToasts.push(opts)),
            emitEvent: jest.fn(async (type, payload) => emittedEvents.push({ type, payload })),
            eventTypes: { CHAT_DELETED: 'chat_deleted', CHARACTER_DELETED: 'character_deleted' },
            toastr: { error: jest.fn(), warning: jest.fn(), success: jest.fn() },
            t: identityT,
            confirmPermanentDelete,
            fetch: jest.fn(async (url, init = {}) => {
                const body = init.body ? JSON.parse(init.body) : null;
                requests.push({ url, body });
                if (url === '/api/characters/delete-batch' && body.undoable === true) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            ok: true,
                            undoToken: 'trash-char-good',
                            deleted: ['Good.png'],
                            deletedChats: {},
                            updatedGroups: [],
                            failed: [{ avatar: 'Corrupt.png', code: 'invalid_resource', error: 'Unreadable chat' }],
                            settingsDelta: { operations: [] },
                        }),
                    };
                }
                if (url === '/api/characters/delete-batch' && body.undoable === false) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            ok: true,
                            undoToken: null,
                            deleted: ['Corrupt.png'],
                            deletedChats: {},
                            updatedGroups: [],
                            failed: [],
                            settingsDelta: { operations: [] },
                        }),
                    };
                }
                if (url === '/api/trash/restore') {
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ ok: true, restored: { repoRecords: [] }, settingsDelta: { operations: [] }, updatedGroups: [] }),
                    };
                }
                if (url === '/api/characters/get') {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({ avatar: body.avatar_url, name: 'Good', data: { name: 'Good' } }),
                    };
                }
                throw new Error(`Unexpected fetch ${url}`);
            }),
        };

        const ok = await executeDeleteCharactersFlow(deps, ['Good.png', 'Corrupt.png'], { deleteChats: true, mediaPrompt: false });
        expect(ok).toBe(true);
        expect(confirmPermanentDelete).toHaveBeenCalledWith(['Corrupt.png']);
        expect(requests.filter((r) => r.url === '/api/characters/delete-batch')).toEqual([
            expect.objectContaining({ body: expect.objectContaining({ avatars: ['Good.png', 'Corrupt.png'], undoable: true }) }),
            expect.objectContaining({ body: expect.objectContaining({ avatars: ['Corrupt.png'], undoable: false }) }),
        ]);
        expect(characters).toEqual([]);
        // Permanent delete emits CHARACTER_DELETED immediately while undoable delete waits for commit.
        expect(emittedEvents).toEqual([{ type: 'character_deleted', payload: expect.objectContaining({ character: expect.objectContaining({ avatar: 'Corrupt.png' }) }) }]);
        expect(undoToasts).toHaveLength(1);

        // Undo restores ONLY Good.png, never attempting /api/characters/get for permanently deleted Corrupt.png.
        await undoToasts[0].onUndo();
        expect(requests.filter((r) => r.url === '/api/characters/get').map((r) => r.body.avatar_url)).toEqual(['Good.png']);
        expect(characters.map((c) => c.avatar)).toEqual(['Good.png']);
    });

    test('executeDeleteCharacterChatFlow, executeDeleteGroupChatFlow, and executeDeleteGroupFlow retry with undoable: false on 422 invalid_resource', async () => {
        const calls = [];
        const fetchMock = jest.fn(async (url, init = {}) => {
            const body = JSON.parse(init.body);
            calls.push({ url, body });
            if (body.undoable === true) {
                return {
                    ok: false,
                    status: 422,
                    json: async () => ({ code: 'invalid_resource', error: 'invalid_resource' }),
                };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    ok: true,
                    undoToken: null,
                    deletedChat: body.chatFile,
                    deletedChats: ['gc-1'],
                    nextChatFile: null,
                    updatedGroup: { id: 'g1', chats: [], chat_id: '' },
                    settingsDelta: { operations: [] },
                }),
            };
        });

        const baseDeps = {
            fetch: fetchMock,
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            flushPendingSettingsSave: jest.fn(async () => {}),
            reconcileServerSettingsDelta: jest.fn(),
            showUndoToast: jest.fn(),
            emitEvent: jest.fn(async () => {}),
            eventTypes: { CHAT_DELETED: 'chat_deleted', GROUP_CHAT_DELETED: 'group_chat_deleted' },
            toastr: { error: jest.fn(), warning: jest.fn(), success: jest.fn() },
            t: identityT,
            confirmPermanentDelete: jest.fn(async () => true),
        };

        // 1. Solo chat
        const soloOk = await executeDeleteCharacterChatFlow({
            ...baseDeps,
            unshallowCharacter: jest.fn(async () => {}),
            characters: [{ avatar: 'Alice.png', chat: 'other' }],
            getSelectedGroup: () => null,
            getThisChid: () => 0,
            buildDefaultChatName: () => 'Alice - new',
            transitionToReplacementChat: jest.fn(async () => {}),
        }, 0, 'broken.jsonl', { mediaPrompt: false });
        expect(soloOk).toBe(true);

        // 2. Group chat
        const groups = [{ id: 'g1', chats: ['gc-1'], chat_id: 'other' }];
        const gcOk = await executeDeleteGroupChatFlow({
            ...baseDeps,
            groups,
            getSelectedGroup: () => null,
            updateChatMetadata: jest.fn(),
            openGroupChat: jest.fn(async () => {}),
            createNewGroupChat: jest.fn(async () => {}),
        }, 'g1', 'gc-1', { mediaPrompt: false });
        expect(gcOk).toBe(true);

        // 3. Group
        const grpOk = await executeDeleteGroupFlow({
            ...baseDeps,
            groups: [{ id: 'g1', chats: ['gc-1'] }],
            getSelectedGroup: () => null,
            getThisChid: () => undefined,
            bumpChatTransitionEpoch: jest.fn(),
            teardownDeletedGroupUI: jest.fn(async () => {}),
        }, 'g1');
        expect(grpOk).toBe(true);

        expect(calls).toEqual([
            { url: '/api/chats/delete-atomic', body: expect.objectContaining({ chatFile: 'broken', undoable: true }) },
            { url: '/api/chats/delete-atomic', body: expect.objectContaining({ chatFile: 'broken', undoable: false }) },
            { url: '/api/chats/group/delete-atomic', body: expect.objectContaining({ chatFile: 'gc-1', undoable: true }) },
            { url: '/api/chats/group/delete-atomic', body: expect.objectContaining({ chatFile: 'gc-1', undoable: false }) },
            { url: '/api/groups/delete-atomic', body: expect.objectContaining({ groupId: 'g1', undoable: true }) },
            { url: '/api/groups/delete-atomic', body: expect.objectContaining({ groupId: 'g1', undoable: false }) },
        ]);
        expect(baseDeps.confirmPermanentDelete).toHaveBeenCalledTimes(3);
        expect(baseDeps.showUndoToast).not.toHaveBeenCalled();
    });
});
