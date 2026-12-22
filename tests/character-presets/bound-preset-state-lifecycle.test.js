// SPDX-License-Identifier: AGPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import sanitize from 'sanitize-filename';

import {
    encodeBoundPresetStateKey,
    getBoundPresetStateKeyPrefix,
    isBoundPresetStateKey,
    isBoundPresetStateKeyForAvatar,
    rewriteBoundPresetStateKeyAvatar,
} from '../../public/scripts/lib/bound-preset-state-key.js';
import { createCharacterPresetsApi } from '../../public/scripts/character/presets-core.js';
import { assertSafeRepoName } from '../../src/storage/name-validation.js';
import { getStorageEngine, initStorage } from '../../src/storage/index.js';
import {
    deleteAllPresetStates,
    getPresetState,
    patchPresetState,
    renamePresetStates,
    setPresetState,
} from '../../src/presets/service.js';
import { deleteCharacter, deleteCharactersBatch } from '../../src/characters/delete.js';
import { renameCharacter, renameCharacterAtomic } from '../../src/characters/rename.js';
import { restoreTrashEntry } from '../../src/trash/service.js';
import { writeCharacterCard } from '../../src/characters/common.js';

const SEED_PNG = fileURLToPath(new URL('../../default/content/default_Seraphina.png', import.meta.url));

function makeTempOwner(prefix) {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const userRoot = path.join(dataRoot, 'alice-user');
    const directories = {
        root: userRoot,
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groups: path.join(userRoot, 'groups'),
        groupChats: path.join(userRoot, 'group chats'),
        worlds: path.join(userRoot, 'worlds'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        thumbnailsAvatar: path.join(userRoot, 'thumbnails', 'avatar'),
        userImages: path.join(userRoot, 'User Avatars'),
        cardApps: path.join(userRoot, 'card-apps'),
        backups: path.join(userRoot, 'backups'),
    };
    for (const dir of Object.values(directories)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return {
        dataRoot,
        owner: { handle: 'alice-user', directories },
    };
}

async function seedCharacterCard(owner, avatarName, displayName) {
    const tmpPng = path.join(owner.directories.root, `seed-${avatarName}`);
    fs.copyFileSync(SEED_PNG, tmpPng);
    const cardJson = JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name: displayName,
        data: {
            name: displayName,
            description: 'Test card',
            extensions: {},
        },
    });
    await writeCharacterCard(owner, {
        inputFile: tmpPng,
        data: cardJson,
        outputFile: avatarName.replace(/\.png$/i, ''),
        outputFileName: avatarName,
        syncGate: false,
    });
    fs.unlinkSync(tmpPng);
}

describe('2.3 bound-preset-state-key encoding contract', () => {
    test('produces safe, deterministic, <=128-byte keys matching SHA-256 even for huge CJK and special-char inputs', () => {
        const cases = [
            ['Alice.png', 'Default'],
            ['Alice.png', 'RP: Story / Main .. v2?'],
            ['长角色名称_'.repeat(30) + '.png', '超长中文预设名称_'.repeat(30)],
            ['a::b.png', 'c::d'],
        ];

        for (const [avatar, presetName] of cases) {
            const key = encodeBoundPresetStateKey(avatar, presetName);
            expect(isBoundPresetStateKey(key)).toBe(true);
            expect(isBoundPresetStateKeyForAvatar(key, avatar)).toBe(true);
            expect(isBoundPresetStateKeyForAvatar(key, 'Other.png')).toBe(false);
            expect(key.startsWith(getBoundPresetStateKeyPrefix(avatar))).toBe(true);
            // Must survive sanitize-filename unchanged and pass VARCHAR(128) validation.
            expect(sanitize(`${key}.json`)).toBe(`${key}.json`);
            expect(assertSafeRepoName(key)).toBe(key);
            expect(Buffer.byteLength(key, 'utf8')).toBeLessThanOrEqual(128);
            expect(key).not.toContain(':');
        }

        // Different (avatar, name) pairs must not collide even with delimiter-like characters.
        expect(encodeBoundPresetStateKey('a.png', 'b.c')).not.toBe(encodeBoundPresetStateKey('a.png.b', 'c'));
        expect(encodeBoundPresetStateKey('Alice.png', 'RP')).not.toBe(encodeBoundPresetStateKey('Alice.png', 'RP2'));

        // Prefix rewrite must exactly equal fresh encoding for the new avatar.
        const oldKey = encodeBoundPresetStateKey('Alice.png', 'Story: Main');
        const rewritten = rewriteBoundPresetStateKeyAvatar(oldKey, 'Alice.png', 'Alicia.png');
        expect(rewritten).toBe(encodeBoundPresetStateKey('Alicia.png', 'Story: Main'));

        // Cross-check pure-JS SHA-256 + RFC 4648 base32 output bit-for-bit against Node crypto.
        const toBase32Lower = (buf) => {
            const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
            let bits = 0;
            let value = 0;
            let out = '';
            for (const b of buf) {
                value = (value << 8) | b;
                bits += 8;
                while (bits >= 5) {
                    out += alphabet[(value >>> (bits - 5)) & 31];
                    bits -= 5;
                }
            }
            if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
            return out;
        };
        const expectedAvatarPart = toBase32Lower(crypto.createHash('sha256').update('Alice.png', 'utf8').digest());
        const expectedNamePart = toBase32Lower(crypto.createHash('sha256').update('Default', 'utf8').digest());
        expect(encodeBoundPresetStateKey('Alice.png', 'Default')).toBe(`__lc__.${expectedAvatarPart}.${expectedNamePart}`);

        // Also cross-check multi-byte CJK + surrogate-pair emoji UTF-8 encoding against Node crypto.
        const emojiAvatar = '角色_✨🦊.png';
        const emojiPreset = '剧情预设🎭:v2';
        expect(encodeBoundPresetStateKey(emojiAvatar, emojiPreset)).toBe(
            `__lc__.${toBase32Lower(crypto.createHash('sha256').update(emojiAvatar, 'utf8').digest())}.${toBase32Lower(crypto.createHash('sha256').update(emojiPreset, 'utf8').digest())}`,
        );
    });
});

describe('2.3 Layer 1 character preset mutations synchronize preset state sidecars', () => {
    test('rename, remove, clearAll, and writeCharacterBoundStateById invoke preset state lifecycle APIs', async () => {
        const character = {
            avatar: 'Aqua.png',
            data: {
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [
                                { name: 'Alpha', preset: { temperature: 0.5 } },
                                { name: 'Beta', preset: { temperature: 0.7 } },
                            ],
                            defaultPresetName: 'Alpha',
                        },
                    },
                },
            },
        };
        const stateRename = jest.fn(async () => true);
        const stateDeleteAll = jest.fn(async () => ({ ok: true }));
        const api = createCharacterPresetsApi({
            getContext: () => ({
                characters: [character],
                writeExtensionField: async (_id, ns, updater) => {
                    character.data.extensions[ns] = await updater(structuredClone(character.data.extensions[ns]));
                    return true;
                },
                presets: {
                    state: {
                        rename: stateRename,
                        deleteAll: stateDeleteAll,
                    },
                },
            }),
        });

        await api.renameCharacterBoundPreset(character, 'Alpha', 'AlphaRenamed');
        expect(stateRename).toHaveBeenCalledWith(
            { collection: 'openai', name: 'Alpha', origin: { kind: 'character', avatar: 'Aqua.png' } },
            { collection: 'openai', name: 'AlphaRenamed', origin: { kind: 'character', avatar: 'Aqua.png' } },
        );

        await api.removeCharacterBoundPreset(character, 'AlphaRenamed');
        expect(stateDeleteAll).toHaveBeenCalledWith(
            { collection: 'openai', name: 'AlphaRenamed', origin: { kind: 'character', avatar: 'Aqua.png' } },
        );

        stateDeleteAll.mockClear();
        await api.clearAllCharacterBoundPresets(character);
        expect(stateDeleteAll).toHaveBeenCalledWith(
            { collection: 'openai', name: 'Beta', origin: { kind: 'character', avatar: 'Aqua.png' } },
        );
    });

    test('rolls back card state when deleteAll returns { ok: false } or rename returns { ok: false }', async () => {
        const character = {
            avatar: 'Aqua.png',
            data: {
                extensions: {
                    luker: {
                        chat_completion_preset: {
                            presets: [
                                { name: 'Alpha', preset: { temperature: 0.5 } },
                                { name: 'Beta', preset: { temperature: 0.7 } },
                            ],
                            defaultPresetName: 'Alpha',
                        },
                    },
                },
            },
        };
        const stateRename = jest.fn(async () => ({ ok: false }));
        const stateDeleteAll = jest.fn(async () => ({ ok: false }));
        const api = createCharacterPresetsApi({
            getContext: () => ({
                characters: [character],
                writeExtensionField: async (_id, ns, updater) => {
                    character.data.extensions[ns] = await updater(structuredClone(character.data.extensions[ns]));
                    return true;
                },
                presets: {
                    state: {
                        rename: stateRename,
                        deleteAll: stateDeleteAll,
                    },
                },
            }),
        });

        await expect(api.removeCharacterBoundPreset(character, 'Alpha')).rejects.toThrow(/delete preset state/i);
        expect(character.data.extensions.luker.chat_completion_preset.presets.map(p => p.name)).toEqual(['Alpha', 'Beta']);
        expect(character.data.extensions.luker.chat_completion_preset.defaultPresetName).toBe('Alpha');

        await expect(api.clearAllCharacterBoundPresets(character)).rejects.toThrow(/delete preset state/i);
        expect(character.data.extensions.luker.chat_completion_preset.presets.map(p => p.name)).toEqual(['Alpha', 'Beta']);

        await expect(api.writeCharacterBoundStateById(0, { presets: [{ name: 'Beta', preset: { temperature: 0.7 } }], defaultPresetName: 'Beta' }))
            .rejects.toThrow(/delete preset state/i);
        expect(character.data.extensions.luker.chat_completion_preset.presets.map(p => p.name)).toEqual(['Alpha', 'Beta']);

        await expect(api.renameCharacterBoundPreset(character, 'Alpha', 'AlphaNew')).rejects.toThrow(/rename preset state/i);
        expect(character.data.extensions.luker.chat_completion_preset.presets.map(p => p.name)).toEqual(['Alpha', 'Beta']);
        expect(character.data.extensions.luker.chat_completion_preset.defaultPresetName).toBe('Alpha');
    });
});

describe.each(['fs', 'sqlite'])('2.3 server-side bound preset state lifecycle (%s engine)', (mode) => {
    let dataRoot;
    let owner;
    let previousDataRoot;

    beforeEach(async () => {
        previousDataRoot = globalThis.DATA_ROOT;
        ({ dataRoot, owner } = makeTempOwner(`luker-d2-23-${mode}-`));
        globalThis.DATA_ROOT = dataRoot;
        const directoriesByHandle = (h) => (h === owner.handle ? owner.directories : null);
        await initStorage({ mode, directoriesByHandle });
    });

    afterEach(async () => {
        try {
            await getStorageEngine()?.close?.();
        } catch {
            // ignore
        }
        globalThis.DATA_ROOT = previousDataRoot;
        if (dataRoot && fs.existsSync(dataRoot)) {
            fs.rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    test('preset state CRUD and renamePresetStates round-trip cleanly with encoded bound keys', async () => {
        const oldKey = encodeBoundPresetStateKey('Alice.png', 'Story: Main');
        const newKey = encodeBoundPresetStateKey('Alice.png', 'Story: Renamed');
        const globalKey = 'Story';

        await patchPresetState(owner, 'openai', oldKey, 'cpa_session', [{ op: 'add', path: '/turn', value: 3 }], { syncGate: false });
        await setPresetState(owner, 'openai', globalKey, 'cpa_session', { turn: 99 }, { syncGate: false });

        expect(await getPresetState(owner, 'openai', oldKey, 'cpa_session')).toEqual({ turn: 3 });
        expect(await getPresetState(owner, 'openai', globalKey, 'cpa_session')).toEqual({ turn: 99 });

        const renamed = await renamePresetStates(owner, 'openai', oldKey, newKey, { syncGate: false });
        expect(renamed).toEqual({ ok: true, renamed: 1 });
        expect(await getPresetState(owner, 'openai', oldKey, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', newKey, 'cpa_session')).toEqual({ turn: 3 });

        const deleted = await deleteAllPresetStates(owner, 'openai', newKey, { syncGate: false });
        expect(deleted).toEqual({ ok: true, deleted: 1 });
        expect(await getPresetState(owner, 'openai', newKey, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', globalKey, 'cpa_session')).toEqual({ turn: 99 });
    });

    test('renameCharacterAtomic and renameCharacter migrate bound preset states and keep siblings intact', async () => {
        await seedCharacterCard(owner, 'Alice.png', 'Alice');
        await seedCharacterCard(owner, 'Bob.png', 'Bob');

        const aliceKeyA = encodeBoundPresetStateKey('Alice.png', 'RP');
        const aliceKeyB = encodeBoundPresetStateKey('Alice.png', 'Writer');
        const bobKey = encodeBoundPresetStateKey('Bob.png', 'RP');

        await setPresetState(owner, 'openai', aliceKeyA, 'cpa_session', { notes: 'alice-rp' }, { syncGate: false });
        await setPresetState(owner, 'openai', aliceKeyB, 'cpa_session', { notes: 'alice-writer' }, { syncGate: false });
        await setPresetState(owner, 'openai', bobKey, 'cpa_session', { notes: 'bob-rp' }, { syncGate: false });

        const renamedAtomic = await renameCharacterAtomic(owner, {
            avatarUrl: 'Alice.png',
            newName: 'Alicia',
            renameChats: false,
            renameSprites: false,
            syncGate: false,
        });
        expect(renamedAtomic.newAvatar).toBe('Alicia.png');

        const aliciaKeyA = encodeBoundPresetStateKey('Alicia.png', 'RP');
        const aliciaKeyB = encodeBoundPresetStateKey('Alicia.png', 'Writer');
        expect(await getPresetState(owner, 'openai', aliceKeyA, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', aliceKeyB, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', aliciaKeyA, 'cpa_session')).toEqual({ notes: 'alice-rp' });
        expect(await getPresetState(owner, 'openai', aliciaKeyB, 'cpa_session')).toEqual({ notes: 'alice-writer' });
        expect(await getPresetState(owner, 'openai', bobKey, 'cpa_session')).toEqual({ notes: 'bob-rp' });

        // Also verify legacy single-step renameCharacter migrates states.
        const renamedLegacy = await renameCharacter(owner, {
            avatarUrl: 'Alicia.png',
            newName: 'AliceFinal',
            syncGate: false,
        });
        expect(renamedLegacy.avatar).toBe('AliceFinal.png');
        const finalKeyA = encodeBoundPresetStateKey('AliceFinal.png', 'RP');
        expect(await getPresetState(owner, 'openai', aliciaKeyA, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', finalKeyA, 'cpa_session')).toEqual({ notes: 'alice-rp' });
    });

    test('deleteCharactersBatch cleans up bound preset states and trash restore brings them back; deleteCharacter cleans up permanently', async () => {
        await seedCharacterCard(owner, 'Alice.png', 'Alice');
        await seedCharacterCard(owner, 'Bob.png', 'Bob');

        const aliceKey = encodeBoundPresetStateKey('Alice.png', 'RP');
        const bobKey = encodeBoundPresetStateKey('Bob.png', 'RP');
        await setPresetState(owner, 'openai', aliceKey, 'cpa_session', { step: 7 }, { syncGate: false });
        await setPresetState(owner, 'openai', bobKey, 'cpa_session', { step: 2 }, { syncGate: false });

        // Undoable batch delete removes live bound preset state and stages it in trash.
        const batchRes = await deleteCharactersBatch(owner, {
            avatars: ['Alice.png'],
            undoable: true,
            syncGate: false,
        });
        expect(batchRes.deleted).toEqual(['Alice.png']);
        expect(batchRes.undoToken).toBeTruthy();
        expect(await getPresetState(owner, 'openai', aliceKey, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', bobKey, 'cpa_session')).toEqual({ step: 2 });

        // Undo restores both character card and its bound preset state sidecar.
        await restoreTrashEntry(owner, batchRes.undoToken, { syncGate: false });
        expect(fs.existsSync(path.join(owner.directories.characters, 'Alice.png'))).toBe(true);
        expect(await getPresetState(owner, 'openai', aliceKey, 'cpa_session')).toEqual({ step: 7 });

        // Non-undoable single deleteCharacter removes bound preset state cleanly.
        await deleteCharacter(owner, { avatarUrl: 'Alice.png', syncGate: false });
        expect(await getPresetState(owner, 'openai', aliceKey, 'cpa_session')).toBeNull();
        expect(await getPresetState(owner, 'openai', bobKey, 'cpa_session')).toEqual({ step: 2 });
    });
});
