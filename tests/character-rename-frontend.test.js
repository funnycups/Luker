import fs from 'node:fs';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as charactersRouter } from '../src/endpoints/characters.js';
import { diskCache } from '../src/characters/cache.js';
import { getCharacter } from '../src/characters/service.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, setReadOnly } from '../src/storage/index.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';
import {
    createLiveSettingsDeltaController,
    createSettingsSaveCoordinator,
} from '../public/scripts/lib/settings-save-coordinator.js';
import { executeCharacterRename } from '../public/scripts/character/rename-character-flow.js';

const SEED_BUFFER = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
);

function seedCard(charsDir, avatarFile, { name } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: `Card for ${name}`,
        data: { name, description: `Card for ${name}`, extensions: {} },
    };
    const cardPath = path.join(charsDir, avatarFile);
    fs.writeFileSync(cardPath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return cardPath;
}

describe('executeCharacterRename atomic flow', () => {
    const origFetch = globalThis.fetch;
    let harness;
    let idempotency;
    let baseUrl;

    beforeEach(async () => {
        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode: 'sqlite',
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/characters', charactersRouter);
                app.use(storageErrorHandler);
            },
        });
        baseUrl = `http://127.0.0.1:${harness.server.address().port}`;
        globalThis.fetch = async (url, init) => {
            const urlStr = String(url);
            const resolved = urlStr.startsWith('/') ? `${baseUrl}${urlStr}` : urlStr;
            return await origFetch(resolved, init);
        };
    });

    afterEach(() => {
        setReadOnly(false);
        globalThis.fetch = origFetch;
        idempotency?.dispose();
        jest.restoreAllMocks();
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('runs atomic rename, reconciles settings delta, updates open group chat, and surfaces failedChatFiles', async () => {
        const owner = { handle: harness.handle, directories: harness.dirs };
        const settingsRepo = getSettingsRepo();
        const groupRepo = getGroupRepo();
        const chatRepo = getChatRepo();

        seedCard(harness.dirs.characters, 'Alice_v2.png', { name: 'Alice Old' });
        fs.mkdirSync(path.join(harness.dirs.userImages, 'Alice Old'), { recursive: true });
        fs.writeFileSync(path.join(harness.dirs.userImages, 'Alice Old', 'pic.png'), 'img');
        const characters = [await getCharacter(owner, 'Alice_v2.png')];

        const groupDoc = {
            id: 'g1',
            name: 'Raid',
            members: ['Alice_v2.png'],
            disabled_members: [],
            chats: ['g1-chat'],
            chat_id: 'g1-chat',
        };
        await groupRepo.save(harness.handle, 'g1', groupDoc);
        await chatRepo.save(
            harness.handle,
            '',
            'g1-chat',
            { chat_metadata: {}, user_name: 'u', character_name: 'c' },
            [{
                name: 'Alice Old',
                is_user: false,
                is_system: false,
                force_avatar: '/thumbnail?type=avatar&file=Alice_v2.png',
                original_avatar: 'Alice_v2.png',
                mes: 'In party',
            }],
            null,
            { isGroup: true, groupId: 'g1-chat' },
        );

        await chatRepo.save(
            harness.handle,
            'Alice_v2',
            'broken',
            { user_name: 'u', character_name: 'Alice Old', chat_metadata: {} },
            [{ name: 'Alice Old', is_user: false, mes: 'Solo line' }],
            null,
        );
        const origGet = chatRepo.get.bind(chatRepo);
        jest.spyOn(chatRepo, 'get').mockImplementation(async (h, charDir, chatName, opts) => {
            if (charDir === 'Alice_v2' && chatName === 'broken') {
                throw new Error('corrupt solo chat');
            }
            return origGet(h, charDir, chatName, opts);
        });

        const extensionSettings = {
            gallery: { folders: {} },
            note: { chara: [] },
        };
        await settingsRepo.save(harness.handle, {
            tag_map: { 'Alice_v2.png': [] },
            extension_settings: extensionSettings,
            note: { chara: [] },
            world_info: { charLore: [] },
        });
        let latestSettings = await settingsRepo.get(harness.handle);
        const coordinator = createSettingsSaveCoordinator({
            buildSettingsPayload: () => JSON.stringify({ ...latestSettings, extension_settings: extensionSettings }),
            getSettingsSnapshot: () => JSON.stringify(latestSettings),
            rememberSettingsSnapshot: (snap) => { latestSettings = JSON.parse(snap); },
        });
        const deltaController = createLiveSettingsDeltaController({
            coordinator,
            getMirrors: () => ({
                'extension_settings.gallery.folders': extensionSettings.gallery.folders,
                'extension_settings.note': extensionSettings.note,
                extension_settings: extensionSettings,
            }),
            getPersistedSettings: () => latestSettings,
            setPersistedSettings: (next) => { latestSettings = next; },
            isPersistedSettingsSynced: () => true,
        });

        const accountMap = new Map([['AlertRegex_Alice_v2.png', 'true']]);
        const accountStorage = {
            getItem: (k) => accountMap.get(k) ?? null,
            setItem: (k, v) => accountMap.set(k, v),
            removeItem: (k) => accountMap.delete(k),
        };
        const invalidatedAvatars = [];
        const renameGroupMember = jest.fn(async () => {});
        const toastr = { info: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() };
        let setCharacterIdValue = 0;

        const newAvatar = await executeCharacterRename(
            0,
            'Alice_v2',
            { silent: true, renameChats: true, renameChatFiles: false, deferSelection: true },
            {
                characters,
                getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
                sanitizeDisplayName: (s) => s,
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                flushPendingSettingsSave: async () => {},
                reconcileServerSettingsDelta: (ops) => deltaController.reconcile(ops),
                renameGroupMember,
                accountStorage,
                invalidateCharacterResource: async (avatar) => { invalidatedAvatars.push(avatar); },
                eventSource: { emit: jest.fn(async () => {}) },
                event_types: { CHARACTER_RENAMED: 'character_renamed' },
                toastr,
                Popup: { show: { confirm: async () => 1 } },
                POPUP_RESULT: { AFFIRMATIVE: 1 },
                t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
                setCharacterId: (id) => { setCharacterIdValue = id; },
                printCharacters: async () => {},
                selectCharacterById: async () => {},
                updateSelectedChatPole: () => {},
                delay: async () => {},
                getThisChid: () => setCharacterIdValue,
            },
        );

        expect(newAvatar).toBe('Alice_v2.png');
        expect(extensionSettings.gallery.folders['Alice_v2.png']).toBe('Alice Old');
        expect(renameGroupMember).toHaveBeenCalledTimes(1);
        expect(renameGroupMember.mock.calls[0].slice(0, 3)).toEqual(['Alice_v2.png', 'Alice_v2.png', 'Alice_v2']);
        expect(renameGroupMember.mock.calls[0][3].updatedGroups).toEqual([
            expect.objectContaining({ id: 'g1', members: ['Alice_v2.png'] }),
        ]);
        expect(toastr.error).toHaveBeenCalledWith(expect.stringContaining('broken.jsonl'));
        expect(invalidatedAvatars).toEqual(['Alice_v2.png']);
    });

    test('invalidates presetStateRequestCache for both oldAvatar and newAvatar when avatar changes', async () => {
        const invalidatedStateTargets = [];
        const invalidatedAvatars = [];
        const chars = [{ avatar: 'OldHero.png', name: 'OldHero', chat: '' }];
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/characters/rename-atomic') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        ok: true,
                        oldAvatar: 'OldHero.png',
                        newAvatar: 'NewHero.png',
                        character: { avatar: 'NewHero.png', name: 'NewHero', chat: '', data: { name: 'NewHero' } },
                        updatedGroups: [],
                        settingsDelta: { operations: [] },
                        failedChatFiles: [],
                    }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const newAvatar = await executeCharacterRename(
            0,
            'NewHero',
            { silent: true, renameChats: false, deferSelection: true },
            {
                characters: chars,
                getCharacterName: (c) => String(c?.data?.name ?? c?.name ?? ''),
                sanitizeDisplayName: (s) => s,
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                flushPendingSettingsSave: async () => {},
                reconcileServerSettingsDelta: () => {},
                renameGroupMember: async () => {},
                accountStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
                invalidateCharacterResource: async (avatar) => { invalidatedAvatars.push(avatar); },
                invalidatePresetStateCache: async (opts) => { invalidatedStateTargets.push(opts); },
                eventSource: { emit: jest.fn(async () => {}) },
                event_types: { CHARACTER_RENAMED: 'character_renamed' },
                toastr: { info: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() },
                Popup: { show: { confirm: async () => 1 } },
                POPUP_RESULT: { AFFIRMATIVE: 1 },
                t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
                setCharacterId: () => {},
                printCharacters: async () => {},
                selectCharacterById: async () => {},
                updateSelectedChatPole: () => {},
                delay: async () => {},
                getThisChid: () => 0,
            },
        );

        expect(newAvatar).toBe('NewHero.png');
        expect(invalidatedAvatars).toEqual(['OldHero.png', 'NewHero.png']);
        expect(invalidatedStateTargets).toEqual([
            { target: { avatar: 'OldHero.png' } },
            { target: { avatar: 'NewHero.png' } },
        ]);
    });
});
