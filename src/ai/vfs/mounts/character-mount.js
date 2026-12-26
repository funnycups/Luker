import fs from 'node:fs';
import path from 'node:path';

import {
    encodeBoundPresetStateKey,
} from '../../../../public/scripts/lib/bound-preset-state-key.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../../../../public/scripts/lib/openai-preset-fields.js';
import { readCharacterBoundStateRaw } from '../../../../public/scripts/character/presets-core.js';
import { legacyCharacterStorageFieldSpecs } from '../../../../public/scripts/character/runtime-projection.js';
import {
    deleteCharacterState,
    getCharacter,
    getCharacterState,
    getCharactersSnapshot,
    listCharacterStateNamespaces,
    setCharacterState,
    writeCharacterCard,
} from '../../../characters/service.js';
import { resolveCharacterPath } from '../../../characters/common.js';
import { withCharacterFileLocks } from '../../../characters/locks.js';
import {
    getStoredCharaCardV2,
    toStoredV2Character,
} from '../../../characters/transforms.js';
import {
    deleteAllPresetStates,
    deletePresetState,
    getPresetState,
    listPresetStateNamespaces,
    renamePresetStates,
    setPresetState,
} from '../../../presets/service.js';
import { getSettings, loadOrInitializeSettings, saveSettings } from '../../../settings/service.js';
import { getStorageEngine } from '../../../storage/index.js';
import { withWorldReferenceOperation } from '../../../storage/world-reference-coordination.js';
import {
    cachedVfsRead,
    cloneJson,
    encodeResourceSeg,
    formatJson,
    isPlainObject,
    makeDirStat,
    makeDirent,
    makeFileStat,
    makeSymlinkStat,
    normalizeVfsOwner,
    parseJsonWrite,
    recordVfsMutation,
    stripJsonSuffix,
    syncPresetPromptOrder,
    vfsError,
    withVfsPersistentWrite,
} from '../path-utils.js';

const TRANSIENT_CARD_KEYS = new Set(['shallow', 'json_data', 'date_added', 'date_last_chat', 'chat_size', 'data_size']);

function getDotPath(obj, dotPath) {
    if (!obj || typeof obj !== 'object') return undefined;
    let cur = obj;
    for (const part of dotPath.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[part];
    }
    return cur;
}

function setDotPath(obj, dotPath, value) {
    const parts = dotPath.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        if (!cur[part] || typeof cur[part] !== 'object' || Array.isArray(cur[part])) {
            cur[part] = {};
        }
        cur = cur[part];
    }
    cur[parts[parts.length - 1]] = value;
}

function listAvatarFiles(owner) {
    const dir = normalizeVfsOwner(owner)?.directories?.characters;
    if (typeof dir !== 'string' || !dir || !fs.existsSync(dir)) {
        return [];
    }
    return fs.readdirSync(dir)
        .filter(file => path.extname(file).toLowerCase() === '.png')
        .sort((a, b) => a.localeCompare(b));
}

export function characterExists(owner, avatar) {
    try {
        const filePath = resolveCharacterPath(owner, avatar);
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
}

function stripTransientCardFields(card, avatar) {
    const clean = cloneJson(card);
    for (const key of TRANSIENT_CARD_KEYS) {
        delete clean[key];
    }
    // Bound presets live solely under /character/by-avatar/<av>/bound-presets/ to avoid overlapping ResourceIds.
    if (isPlainObject(clean?.data?.extensions?.luker)) {
        delete clean.data.extensions.luker.chat_completion_preset;
    }
    clean.avatar = avatar;
    return clean;
}

/**
 * Promote root-level edits made on projected legacy fields into their canonical `data.*`
 * slots whenever the caller changed a projected root key without editing its `data.*` mirror.
 * @param {Record<string, any>} nextCard
 * @param {Record<string, any> | null} prevCard
 */
function promoteRootCardEdits(nextCard, prevCard) {
    for (const [rootField, spec] of Object.entries(legacyCharacterStorageFieldSpecs)) {
        if (!Object.prototype.hasOwnProperty.call(nextCard, rootField)) {
            continue;
        }
        const prevRoot = prevCard ? prevCard[rootField] : undefined;
        const nextRoot = nextCard[rootField];
        const prevData = prevCard ? getDotPath(prevCard, spec.path) : undefined;
        const nextData = getDotPath(nextCard, spec.path);

        const dataUnchanged = JSON.stringify(nextData) === JSON.stringify(prevData);
        const rootChanged = JSON.stringify(nextRoot) !== JSON.stringify(prevRoot);
        if (dataUnchanged && rootChanged) {
            setDotPath(nextCard, spec.path, spec.normalize(nextRoot));
        }
    }
}

/**
 * Read canonical V2 character card snapshot (stripped of volatile runtime flags
 * and bound presets managed via `bound-presets/`).
 * @param {object} owner
 * @param {string} avatar
 */
export async function readCharacterCardSnapshot(owner, avatar) {
    if (!characterExists(owner, avatar)) {
        return { existed: false, kind: 'json', value: null };
    }
    const char = await getCharacter(owner, avatar);
    return {
        existed: true,
        kind: 'json',
        value: stripTransientCardFields(char, avatar),
    };
}

/**
 * Persist a full hydrated V2 character card directly while preserving PNG avatar
 * identity, bound presets on disk, and arbitrary creation/deletion of `data.extensions.*` keys.
 *
 * @param {object} ctx
 * @param {string} avatar
 * @param {Record<string, any>} nextCard
 * @param {{ skipLedger?: boolean, skipGate?: boolean }} [options]
 */
export async function writeCharacterCardDirect(ctx, avatar, nextCard, { skipLedger = false, skipGate = false } = {}) {
    if (!characterExists(ctx.owner, avatar)) {
        throw vfsError('ENOENT', `Character not found: /character/by-avatar/${avatar}/card.json`);
    }
    if (!isPlainObject(nextCard)) {
        throw vfsError('EINVAL', `Character card must be a JSON object: /character/by-avatar/${avatar}/card.json`);
    }

    const avatarPath = resolveCharacterPath(ctx.owner, avatar);
    const stem = avatar.replace(/\.png$/i, '');
    let beforeSnapshot;
    let afterSnapshot;
    let candidateName;

    await withVfsPersistentWrite(ctx.owner, async () => {
        await withWorldReferenceOperation(getStorageEngine(), ctx.owner.handle, async () => {
            await withCharacterFileLocks([avatarPath], async () => {
                if (!characterExists(ctx.owner, avatar)) {
                    throw vfsError('ENOENT', `Character not found: /character/by-avatar/${avatar}/card.json`);
                }
                const rawLiveCard = await getCharacter(ctx.owner, avatar);
                const preservedBoundPresets = rawLiveCard?.data?.extensions?.luker?.chat_completion_preset;
                beforeSnapshot = {
                    existed: true,
                    kind: 'json',
                    value: stripTransientCardFields(rawLiveCard, avatar),
                };

                const cleaned = stripTransientCardFields(nextCard, avatar);
                promoteRootCardEdits(cleaned, beforeSnapshot.value);

                candidateName = String(cleaned?.data?.name ?? cleaned?.name ?? '').trim();
                if (!candidateName || candidateName === '.') {
                    throw vfsError('EINVAL', `Character name must not be empty in /character/by-avatar/${avatar}/card.json`);
                }

                const storedBase = getStoredCharaCardV2(cleaned, false);
                if (!isPlainObject(storedBase.data)) storedBase.data = {};
                storedBase.data.name = candidateName;
                storedBase.name = candidateName;
                const toPersist = toStoredV2Character(storedBase);
                toPersist.avatar = avatar;

                if (preservedBoundPresets !== undefined) {
                    if (!isPlainObject(toPersist.data.extensions)) toPersist.data.extensions = {};
                    if (!isPlainObject(toPersist.data.extensions.luker)) toPersist.data.extensions.luker = {};
                    toPersist.data.extensions.luker.chat_completion_preset = cloneJson(preservedBoundPresets);
                }

                await writeCharacterCard(ctx.owner, {
                    inputFile: avatarPath,
                    data: JSON.stringify(toPersist),
                    outputFile: stem,
                    outputFileName: avatar,
                    allowMissingInputFallback: false,
                    requireExistingOutput: true,
                    normalize: false,
                    syncGate: false,
                });

                afterSnapshot = await readCharacterCardSnapshot(ctx.owner, avatar);
            });
        });
    }, { skipGate });

    await recordVfsMutation(ctx, {
        resourceId: `card:${encodeResourceSeg(avatar)}`,
        path: `/character/by-avatar/${avatar}/card.json`,
        label: `Character ${candidateName} (${avatar})`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'character',
            target: avatar,
            action: 'write',
        },
        skipLedger,
    });
}

export function getCharLoreArray(settings) {
    const modern = settings?.world_info_settings?.world_info?.charLore;
    if (Array.isArray(modern)) {
        return cloneJson(modern);
    }
    const legacy = settings?.world_info?.charLore;
    return Array.isArray(legacy) ? cloneJson(legacy) : [];
}

function getAuxWorldsForAvatar(settings, avatar) {
    const stem = avatar.replace(/\.png$/i, '');
    const charLore = getCharLoreArray(settings);
    const entry = charLore.find(e => e && e.name === stem);
    const list = Array.isArray(entry?.extraBooks)
        ? [...new Set(entry.extraBooks.filter(b => typeof b === 'string' && b.trim()).map(b => b.trim()))]
        : [];
    return { extraBooks: list };
}

export async function readCharLoreSnapshot(owner) {
    const settings = (await getSettings(owner)) || {};
    return { existed: true, kind: 'json', value: getCharLoreArray(settings) };
}

export async function writeCharLoreDirect(ctx, nextCharLore, { skipLedger = false, skipGate = false } = {}) {
    if (!Array.isArray(nextCharLore)) {
        throw vfsError('EINVAL', 'charLore must be an array');
    }
    await ctx.beforeSettingsWrite?.();
    const beforeSnapshot = await readCharLoreSnapshot(ctx.owner);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await withWorldReferenceOperation(getStorageEngine(), ctx.owner.handle, async () => {
            const live = cloneJson((await loadOrInitializeSettings(ctx.owner, { syncGate: false })) || {});
            if (live.world_info_settings !== undefined && live.world_info_settings !== null) {
                if (!isPlainObject(live.world_info_settings)) live.world_info_settings = {};
                if (!isPlainObject(live.world_info_settings.world_info)) live.world_info_settings.world_info = {};
                live.world_info_settings.world_info.charLore = cloneJson(nextCharLore);
                if (isPlainObject(live.world_info) && Object.prototype.hasOwnProperty.call(live.world_info, 'charLore')) {
                    delete live.world_info.charLore;
                }
            } else {
                if (!isPlainObject(live.world_info)) {
                    const migratedGlobalSelect = typeof live.world_info === 'string'
                        ? [live.world_info]
                        : (Array.isArray(live.world_info) ? cloneJson(live.world_info) : undefined);
                    live.world_info = migratedGlobalSelect ? { globalSelect: migratedGlobalSelect } : {};
                }
                live.world_info.charLore = cloneJson(nextCharLore);
            }
            await saveSettings(ctx.owner, live, { syncGate: false });
        });
    }, { skipGate });

    const afterSnapshot = await readCharLoreSnapshot(ctx.owner);
    await recordVfsMutation(ctx, {
        resourceId: 'settings:world_info_char_lore',
        path: '/settings/world_info_char_lore.json',
        label: 'Character Auxiliary Worldbooks',
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'settings',
            target: 'world_info_char_lore',
            action: 'write',
        },
        skipLedger,
    });
}

async function writeAuxWorldsForAvatar(ctx, avatar, rawPayload) {
    let rawBooks;
    if (Array.isArray(rawPayload)) {
        rawBooks = rawPayload;
    } else if (isPlainObject(rawPayload) && Array.isArray(rawPayload.extraBooks)) {
        rawBooks = rawPayload.extraBooks;
    } else {
        throw vfsError('EINVAL', 'aux_worlds.json must be { extraBooks: string[] } or string[]');
    }
    const extraBooks = [];
    const seen = new Set();
    for (const item of rawBooks) {
        if (typeof item !== 'string') {
            throw vfsError('EINVAL', 'aux_worlds.json extraBooks entries must be strings');
        }
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        extraBooks.push(trimmed);
    }

    const stem = avatar.replace(/\.png$/i, '');
    const settings = (await getSettings(ctx.owner)) || {};
    const charLore = getCharLoreArray(settings);
    const idx = charLore.findIndex(e => e && e.name === stem);
    if (extraBooks.length === 0) {
        if (idx !== -1) charLore.splice(idx, 1);
    } else if (idx === -1) {
        charLore.push({ name: stem, extraBooks });
    } else {
        charLore[idx] = { ...charLore[idx], name: stem, extraBooks };
    }
    await writeCharLoreDirect(ctx, charLore);
}

/**
 * Read a single character-bound preset snapshot from the character card.
 * @param {object} owner
 * @param {string} avatar
 * @param {string} presetName
 */
export async function readBoundPresetSnapshot(owner, avatar, presetName) {
    if (!characterExists(owner, avatar)) {
        return { existed: false, kind: 'json', value: null };
    }
    const char = await getCharacter(owner, avatar);
    const bound = readCharacterBoundStateRaw(char);
    const found = bound.presets.find(p => p && p.name === presetName);
    if (!found || !isPlainObject(found.preset)) {
        return { existed: false, kind: 'json', value: null };
    }
    return { existed: true, kind: 'json', value: cloneJson(stripOpenAIConnectionFieldsFromPreset(found.preset)) };
}

async function saveBoundPresetsOnCard(owner, avatar, mutateFn) {
    const avatarPath = resolveCharacterPath(owner, avatar);
    return await withWorldReferenceOperation(getStorageEngine(), owner.handle, async () => {
        return await withCharacterFileLocks([avatarPath], async () => {
            const char = await getCharacter(owner, avatar);
            const clean = cloneJson(char);
            for (const key of TRANSIENT_CARD_KEYS) delete clean[key];
            clean.avatar = avatar;

            const stored = getStoredCharaCardV2(clean, false);
            if (!isPlainObject(stored.data)) stored.data = {};
            if (!isPlainObject(stored.data.extensions)) stored.data.extensions = {};
            if (!isPlainObject(stored.data.extensions.luker)) stored.data.extensions.luker = {};

            const current = readCharacterBoundStateRaw(stored);
            const nextState = mutateFn({
                presets: cloneJson(current.presets),
                defaultPresetName: current.defaultPresetName,
            });
            if (nextState.presets.length === 0 && !nextState.defaultPresetName) {
                delete stored.data.extensions.luker.chat_completion_preset;
            } else {
                stored.data.extensions.luker.chat_completion_preset = {
                    presets: nextState.presets,
                    defaultPresetName: nextState.defaultPresetName || null,
                };
            }

            const toPersist = toStoredV2Character(stored);
            toPersist.avatar = avatar;
            await writeCharacterCard(owner, {
                inputFile: avatarPath,
                data: JSON.stringify(toPersist),
                outputFile: avatar.replace(/\.png$/i, ''),
                outputFileName: avatar,
                allowMissingInputFallback: false,
                requireExistingOutput: true,
                normalize: false,
                syncGate: false,
            });
        });
    });
}

async function captureBoundPresetStates(owner, avatar, presetName) {
    const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
    const namespaces = await listPresetStateNamespaces(owner, 'openai', encodedKey);
    const captured = [];
    for (const ns of namespaces) {
        const value = await getPresetState(owner, 'openai', encodedKey, ns);
        if (value != null) {
            captured.push({ ns, value: cloneJson(value) });
        }
    }
    return captured;
}

export async function writeBoundPresetDirect(ctx, avatar, presetName, presetDoc, { skipLedger = false, skipGate = false } = {}) {
    if (!characterExists(ctx.owner, avatar)) {
        throw vfsError('ENOENT', `Character not found: ${avatar}`);
    }
    if (!isPlainObject(presetDoc)) {
        throw vfsError('EINVAL', `Bound preset payload must be a JSON object: ${presetName}`);
    }
    const normalized = stripOpenAIConnectionFieldsFromPreset(syncPresetPromptOrder(presetDoc));
    const avatarPath = resolveCharacterPath(ctx.owner, avatar);
    let beforeSnapshot;
    let afterSnapshot;

    await withVfsPersistentWrite(ctx.owner, async () => {
        await withWorldReferenceOperation(getStorageEngine(), ctx.owner.handle, async () => {
            await withCharacterFileLocks([avatarPath], async () => {
                beforeSnapshot = await readBoundPresetSnapshot(ctx.owner, avatar, presetName);
                await saveBoundPresetsOnCard(ctx.owner, avatar, (cur) => {
                    const idx = cur.presets.findIndex(p => p && p.name === presetName);
                    if (idx === -1) {
                        cur.presets.push({ name: presetName, preset: normalized });
                    } else {
                        cur.presets[idx] = { name: presetName, preset: normalized };
                    }
                    return cur;
                });
                afterSnapshot = await readBoundPresetSnapshot(ctx.owner, avatar, presetName);
            });
        });
    }, { skipGate });

    await recordVfsMutation(ctx, {
        resourceId: `bound_preset:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}`,
        path: `/character/by-avatar/${avatar}/bound-presets/${presetName}.json`,
        label: `Bound Preset ${avatar}#${presetName}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'bound_preset',
            target: { avatar, name: presetName, apiId: 'openai' },
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function deleteBoundPresetDirect(
    ctx,
    avatar,
    presetName,
    { skipLedger = false, skipGate = false, cascadeStates = true } = {},
) {
    if (!characterExists(ctx.owner, avatar)) {
        throw vfsError('ENOENT', `Bound preset not found: /character/by-avatar/${avatar}/bound-presets/${presetName}.json`);
    }
    const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
    const avatarPath = resolveCharacterPath(ctx.owner, avatar);
    let beforeSnapshot;
    let capturedStates = [];

    await withVfsPersistentWrite(ctx.owner, async () => {
        await withWorldReferenceOperation(getStorageEngine(), ctx.owner.handle, async () => {
            await withCharacterFileLocks([avatarPath], async () => {
                beforeSnapshot = await readBoundPresetSnapshot(ctx.owner, avatar, presetName);
                if (!beforeSnapshot.existed) {
                    throw vfsError('ENOENT', `Bound preset not found: /character/by-avatar/${avatar}/bound-presets/${presetName}.json`);
                }
                capturedStates = cascadeStates ? await captureBoundPresetStates(ctx.owner, avatar, presetName) : [];
                await saveBoundPresetsOnCard(ctx.owner, avatar, (cur) => {
                    cur.presets = cur.presets.filter(p => p && p.name !== presetName);
                    if (cur.defaultPresetName === presetName) {
                        cur.defaultPresetName = null;
                    }
                    return cur;
                });
                if (cascadeStates) {
                    await deleteAllPresetStates(ctx.owner, 'openai', encodedKey, { syncGate: false });
                }
            });
        });
    }, { skipGate });

    // Record child state deletions BEFORE parent preset deletion so reverse-order revert restores preset first, then states.
    for (const { ns, value } of capturedStates) {
        await recordVfsMutation(ctx, {
            resourceId: `bound_preset_state:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}#${encodeResourceSeg(ns)}`,
            path: `/character/by-avatar/${avatar}/bound-preset-state/${presetName}/${ns}.json`,
            label: `Bound Preset State ${avatar}#${presetName}#${ns}`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            event: {
                domain: 'preset_state',
                target: { avatar, name: presetName, namespace: ns, apiId: 'openai' },
                action: 'delete',
            },
            skipLedger,
        });
    }

    await recordVfsMutation(ctx, {
        resourceId: `bound_preset:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}`,
        path: `/character/by-avatar/${avatar}/bound-presets/${presetName}.json`,
        label: `Bound Preset ${avatar}#${presetName}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'bound_preset',
            target: { avatar, name: presetName, apiId: 'openai' },
            action: 'delete',
        },
        skipLedger,
    });
}

export async function listBoundPresetStateNamespacesForAvatar(owner, avatar, presetName) {
    const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
    return await listPresetStateNamespaces(owner, 'openai', encodedKey);
}

export async function renameBoundPresetDirect(ctx, avatar, oldName, newName) {
    if (oldName === newName) {
        return;
    }
    if (!characterExists(ctx.owner, avatar)) {
        throw vfsError('ENOENT', `Bound preset not found: ${oldName}`);
    }
    const oldKey = encodeBoundPresetStateKey(avatar, oldName);
    const newKey = encodeBoundPresetStateKey(avatar, newName);
    const avatarPath = resolveCharacterPath(ctx.owner, avatar);
    let beforeOld;
    let beforeNew;
    let sourceStates = [];
    let targetBeforeStates = [];

    // Mutate preset states BEFORE writing the character PNG so no collision can leave the card half-updated.
    await withVfsPersistentWrite(ctx.owner, async () => {
        await withWorldReferenceOperation(getStorageEngine(), ctx.owner.handle, async () => {
            await withCharacterFileLocks([avatarPath], async () => {
                beforeOld = await readBoundPresetSnapshot(ctx.owner, avatar, oldName);
                if (!beforeOld.existed) {
                    throw vfsError('ENOENT', `Bound preset not found: ${oldName}`);
                }
                beforeNew = await readBoundPresetSnapshot(ctx.owner, avatar, newName);
                sourceStates = await captureBoundPresetStates(ctx.owner, avatar, oldName);
                targetBeforeStates = beforeNew.existed
                    ? await captureBoundPresetStates(ctx.owner, avatar, newName)
                    : [];

                if (targetBeforeStates.length > 0) {
                    await deleteAllPresetStates(ctx.owner, 'openai', newKey, { syncGate: false });
                }
                if (sourceStates.length > 0) {
                    await renamePresetStates(ctx.owner, 'openai', oldKey, newKey, { syncGate: false });
                }
                await saveBoundPresetsOnCard(ctx.owner, avatar, (cur) => {
                    const entry = cur.presets.find(p => p && p.name === oldName);
                    cur.presets = cur.presets.filter(p => p && p.name !== oldName && p.name !== newName);
                    if (entry) {
                        cur.presets.push({ name: newName, preset: entry.preset });
                    }
                    if (cur.defaultPresetName === oldName) {
                        cur.defaultPresetName = newName;
                    }
                    return cur;
                });
            });
        });
    });

    const sourceStateMap = new Map(sourceStates.map(({ ns, value }) => [ns, value]));
    const targetBeforeStateMap = new Map(targetBeforeStates.map(({ ns, value }) => [ns, value]));
    const allTargetNamespaces = [...new Set([...targetBeforeStateMap.keys(), ...sourceStateMap.keys()])]
        .sort((a, b) => a.localeCompare(b));

    // Record order: old states deleted -> old preset deleted -> new preset updated/created -> new states reconciled.
    // Reverse-order revert: revert new states -> revert/delete new preset -> restore old preset -> restore old states.
    for (const { ns, value } of sourceStates) {
        await recordVfsMutation(ctx, {
            resourceId: `bound_preset_state:${encodeResourceSeg(avatar)}#${encodeResourceSeg(oldName)}#${encodeResourceSeg(ns)}`,
            path: `/character/by-avatar/${avatar}/bound-preset-state/${oldName}/${ns}.json`,
            label: `Bound Preset State ${avatar}#${oldName}#${ns}`,
            kind: 'json',
            beforeSnapshot: { existed: true, kind: 'json', value },
            afterSnapshot: { existed: false, kind: 'json', value: null },
            event: { domain: 'preset_state', target: { avatar, name: oldName, namespace: ns, apiId: 'openai' }, action: 'delete' },
        });
    }
    await recordVfsMutation(ctx, {
        resourceId: `bound_preset:${encodeResourceSeg(avatar)}#${encodeResourceSeg(oldName)}`,
        path: `/character/by-avatar/${avatar}/bound-presets/${oldName}.json`,
        label: `Bound Preset ${avatar}#${oldName}`,
        kind: 'json',
        beforeSnapshot: beforeOld,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: { domain: 'bound_preset', target: { avatar, name: oldName, apiId: 'openai' }, action: 'delete' },
    });
    await recordVfsMutation(ctx, {
        resourceId: `bound_preset:${encodeResourceSeg(avatar)}#${encodeResourceSeg(newName)}`,
        path: `/character/by-avatar/${avatar}/bound-presets/${newName}.json`,
        label: `Bound Preset ${avatar}#${newName}`,
        kind: 'json',
        beforeSnapshot: beforeNew,
        afterSnapshot: { existed: true, kind: 'json', value: beforeOld.value },
        event: {
            domain: 'bound_preset',
            target: { avatar, name: newName, apiId: 'openai' },
            action: beforeNew.existed ? 'write' : 'create',
        },
    });
    for (const ns of allTargetNamespaces) {
        const hadTargetBefore = targetBeforeStateMap.has(ns);
        const hasSourceAfter = sourceStateMap.has(ns);
        await recordVfsMutation(ctx, {
            resourceId: `bound_preset_state:${encodeResourceSeg(avatar)}#${encodeResourceSeg(newName)}#${encodeResourceSeg(ns)}`,
            path: `/character/by-avatar/${avatar}/bound-preset-state/${newName}/${ns}.json`,
            label: `Bound Preset State ${avatar}#${newName}#${ns}`,
            kind: 'json',
            beforeSnapshot: hadTargetBefore
                ? { existed: true, kind: 'json', value: targetBeforeStateMap.get(ns) }
                : { existed: false, kind: 'json', value: null },
            afterSnapshot: hasSourceAfter
                ? { existed: true, kind: 'json', value: sourceStateMap.get(ns) }
                : { existed: false, kind: 'json', value: null },
            event: {
                domain: 'preset_state',
                target: { avatar, name: newName, namespace: ns, apiId: 'openai' },
                action: hasSourceAfter ? (hadTargetBefore ? 'write' : 'create') : 'delete',
            },
        });
    }
}

export async function readBoundPresetStateSnapshot(owner, avatar, presetName, namespace) {
    const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
    const value = await getPresetState(owner, 'openai', encodedKey, namespace);
    if (value == null) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(value) };
}

export async function writeBoundPresetStateDirect(ctx, avatar, presetName, namespace, data, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(data)) {
        throw vfsError('EINVAL', 'Bound preset state must be a JSON object');
    }
    const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
    const beforeSnapshot = await readBoundPresetStateSnapshot(ctx.owner, avatar, presetName, namespace);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await setPresetState(ctx.owner, 'openai', encodedKey, namespace, data, { syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readBoundPresetStateSnapshot(ctx.owner, avatar, presetName, namespace);
    await recordVfsMutation(ctx, {
        resourceId: `bound_preset_state:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}#${encodeResourceSeg(namespace)}`,
        path: `/character/by-avatar/${avatar}/bound-preset-state/${presetName}/${namespace}.json`,
        label: `Bound Preset State ${avatar}#${presetName}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'preset_state',
            target: { avatar, name: presetName, namespace, apiId: 'openai' },
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function deleteBoundPresetStateDirect(ctx, avatar, presetName, namespace, { skipLedger = false, skipGate = false } = {}) {
    const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
    const beforeSnapshot = await readBoundPresetStateSnapshot(ctx.owner, avatar, presetName, namespace);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Bound preset state not found: ${namespace}`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deletePresetState(ctx.owner, 'openai', encodedKey, namespace, { syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `bound_preset_state:${encodeResourceSeg(avatar)}#${encodeResourceSeg(presetName)}#${encodeResourceSeg(namespace)}`,
        path: `/character/by-avatar/${avatar}/bound-preset-state/${presetName}/${namespace}.json`,
        label: `Bound Preset State ${avatar}#${presetName}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'preset_state',
            target: { avatar, name: presetName, namespace, apiId: 'openai' },
            action: 'delete',
        },
        skipLedger,
    });
}

export async function readCharacterStateSnapshot(owner, avatar, namespace) {
    if (!characterExists(owner, avatar)) return { existed: false, kind: 'json', value: null };
    const value = await getCharacterState(owner, avatar, namespace);
    if (value == null) return { existed: false, kind: 'json', value: null };
    return { existed: true, kind: 'json', value: cloneJson(value) };
}

export async function writeCharacterStateDirect(ctx, avatar, namespace, data, { skipLedger = false, skipGate = false } = {}) {
    if (!isPlainObject(data)) {
        throw vfsError('EINVAL', 'Character state must be a JSON object');
    }
    const beforeSnapshot = await readCharacterStateSnapshot(ctx.owner, avatar, namespace);
    await withVfsPersistentWrite(ctx.owner, async () => {
        await setCharacterState(ctx.owner, { avatarUrl: avatar, namespace, data, syncGate: false });
    }, { skipGate });
    const afterSnapshot = await readCharacterStateSnapshot(ctx.owner, avatar, namespace);
    await recordVfsMutation(ctx, {
        resourceId: `state:character:${encodeResourceSeg(avatar)}#${encodeResourceSeg(namespace)}`,
        path: `/character/by-avatar/${avatar}/state/${namespace}.json`,
        label: `Character State ${avatar}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot,
        event: {
            domain: 'character_state',
            target: { avatar, namespace },
            action: beforeSnapshot.existed ? 'write' : 'create',
        },
        skipLedger,
    });
}

export async function deleteCharacterStateDirect(ctx, avatar, namespace, { skipLedger = false, skipGate = false } = {}) {
    const beforeSnapshot = await readCharacterStateSnapshot(ctx.owner, avatar, namespace);
    if (!beforeSnapshot.existed) {
        throw vfsError('ENOENT', `Character state not found: /character/by-avatar/${avatar}/state/${namespace}.json`);
    }
    await withVfsPersistentWrite(ctx.owner, async () => {
        await deleteCharacterState(ctx.owner, { avatarUrl: avatar, namespace, syncGate: false });
    }, { skipGate });
    await recordVfsMutation(ctx, {
        resourceId: `state:character:${encodeResourceSeg(avatar)}#${encodeResourceSeg(namespace)}`,
        path: `/character/by-avatar/${avatar}/state/${namespace}.json`,
        label: `Character State ${avatar}#${namespace}`,
        kind: 'json',
        beforeSnapshot,
        afterSnapshot: { existed: false, kind: 'json', value: null },
        event: {
            domain: 'character_state',
            target: { avatar, namespace },
            action: 'delete',
        },
        skipLedger,
    });
}

async function buildCatalog(owner) {
    const list = await getCharactersSnapshot(owner, { shallow: true });
    return list.map(c => ({
        avatar: c.avatar,
        name: c.data?.name || c.name || '',
        tags: Array.isArray(c.data?.tags) ? c.data.tags : (Array.isArray(c.tags) ? c.tags : []),
        creator: c.data?.creator || '',
        version: c.data?.character_version || '',
        date_added: c.date_added ?? 0,
    }));
}

function getActiveCharacterAvatar(ctx) {
    if (ctx.activeTabContext?.isGroup) return null;
    const avatar = String(ctx.activeTabContext?.characterAvatar || '').trim();
    if (!avatar || !characterExists(ctx.owner, avatar)) return null;
    return avatar;
}

function getCharacterCached(ctx, avatar) {
    return cachedVfsRead(ctx, `char:raw:${avatar}`, () => getCharacter(ctx.owner, avatar));
}

function readCharacterCardCached(ctx, avatar) {
    return cachedVfsRead(ctx, `char:card:${avatar}`, async () => {
        if (!characterExists(ctx.owner, avatar)) {
            return { existed: false, kind: 'json', value: null };
        }
        const char = await getCharacterCached(ctx, avatar);
        return {
            existed: true,
            kind: 'json',
            value: stripTransientCardFields(char, avatar),
        };
    });
}

function listBoundPresetNamesCached(ctx, avatar) {
    return cachedVfsRead(ctx, `char:bp_names:${avatar}`, async () => {
        const char = await getCharacterCached(ctx, avatar);
        const bound = readCharacterBoundStateRaw(char);
        return bound.presets
            .map(p => String(p?.name || '').trim())
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));
    });
}

function readBoundPresetCached(ctx, avatar, presetName) {
    return cachedVfsRead(ctx, `char:bp\0${avatar}\0${presetName}`, async () => {
        if (!characterExists(ctx.owner, avatar)) {
            return { existed: false, kind: 'json', value: null };
        }
        const char = await getCharacterCached(ctx, avatar);
        const bound = readCharacterBoundStateRaw(char);
        const found = bound.presets.find(p => p && p.name === presetName);
        if (!found || !isPlainObject(found.preset)) {
            return { existed: false, kind: 'json', value: null };
        }
        return { existed: true, kind: 'json', value: cloneJson(stripOpenAIConnectionFieldsFromPreset(found.preset)) };
    });
}

function readBoundPresetStateCached(ctx, avatar, presetName, namespace) {
    return cachedVfsRead(
        ctx,
        `char:bp_state\0${avatar}\0${presetName}\0${namespace}`,
        () => readBoundPresetStateSnapshot(ctx.owner, avatar, presetName, namespace),
    );
}

function readCharacterStateCached(ctx, avatar, namespace) {
    return cachedVfsRead(
        ctx,
        `char:state\0${avatar}\0${namespace}`,
        () => readCharacterStateSnapshot(ctx.owner, avatar, namespace),
    );
}

function buildCatalogCached(ctx) {
    return cachedVfsRead(ctx, 'char:catalog', () => buildCatalog(ctx.owner));
}

export function createCharacterMount(ctx) {
    return {
        async lstat(segs) {
            if (segs.length === 0) return makeDirStat();
            if (segs.length === 1 && segs[0] === 'catalog.json') {
                const catalog = await buildCatalogCached(ctx);
                return makeFileStat(Buffer.byteLength(formatJson(catalog), 'utf8'));
            }
            if (segs.length === 1 && segs[0] === 'current') {
                const active = getActiveCharacterAvatar(ctx);
                if (!active) throw vfsError('ENOENT', 'No active solo character');
                return makeSymlinkStat(`/character/by-avatar/${active}`);
            }
            if (segs[0] === 'by-avatar') {
                if (segs.length === 1) return makeDirStat();
                const avatar = segs[1];
                if (!characterExists(ctx.owner, avatar)) {
                    throw vfsError('ENOENT', `Character not found: /character/by-avatar/${avatar}`);
                }
                if (segs.length === 2) return makeDirStat();
                if (segs.length === 3) {
                    if (segs[2] === 'card.json') {
                        const snap = await readCharacterCardCached(ctx, avatar);
                        return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
                    }
                    if (segs[2] === 'aux_worlds.json') {
                        const settings = (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
                        return makeFileStat(Buffer.byteLength(formatJson(getAuxWorldsForAvatar(settings, avatar)), 'utf8'));
                    }
                    if (segs[2] === 'bound-presets' || segs[2] === 'bound-preset-state' || segs[2] === 'state') {
                        return makeDirStat();
                    }
                }
                if (segs.length === 4 && segs[2] === 'bound-presets') {
                    const name = stripJsonSuffix(segs[3]);
                    if (!name) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    const snap = await readBoundPresetCached(ctx, avatar, name);
                    if (!snap.existed) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
                }
                if (segs[2] === 'bound-preset-state') {
                    const presetName = segs[3];
                    if (segs.length === 4) {
                        const names = await listBoundPresetNamesCached(ctx, avatar);
                        const encodedKey = encodeBoundPresetStateKey(avatar, presetName);
                        const namespaces = await cachedVfsRead(
                            ctx,
                            `char:bp_state_ns\0${avatar}\0${presetName}`,
                            () => listPresetStateNamespaces(ctx.owner, 'openai', encodedKey),
                        );
                        if (!names.includes(presetName) && namespaces.length === 0) {
                            throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                        }
                        return makeDirStat();
                    }
                    if (segs.length === 5) {
                        const ns = stripJsonSuffix(segs[4]);
                        if (!ns) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                        const snap = await readBoundPresetStateCached(ctx, avatar, presetName, ns);
                        if (!snap.existed) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                        return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
                    }
                }
                if (segs.length === 4 && segs[2] === 'state') {
                    const ns = stripJsonSuffix(segs[3]);
                    if (!ns) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    const snap = await readCharacterStateCached(ctx, avatar, ns);
                    if (!snap.existed) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    return makeFileStat(Buffer.byteLength(formatJson(snap.value), 'utf8'));
                }
            }
            throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
        },

        async readlink(segs) {
            if (segs.length === 1 && segs[0] === 'current') {
                const active = getActiveCharacterAvatar(ctx);
                if (!active) throw vfsError('ENOENT', 'No active solo character');
                return `/character/by-avatar/${active}`;
            }
            throw vfsError('EINVAL', `Not a symlink: /character/${segs.join('/')}`);
        },

        async readdir(segs) {
            if (segs.length === 0) {
                const entries = [
                    makeDirent('catalog.json', 'file'),
                    makeDirent('by-avatar', 'directory'),
                ];
                if (getActiveCharacterAvatar(ctx)) {
                    entries.splice(1, 0, makeDirent('current', 'symlink'));
                }
                return entries;
            }
            if (segs[0] === 'by-avatar') {
                if (segs.length === 1) {
                    return listAvatarFiles(ctx.owner).map(av => makeDirent(av, 'directory'));
                }
                const avatar = segs[1];
                if (!characterExists(ctx.owner, avatar)) {
                    throw vfsError('ENOENT', `Character not found: /character/by-avatar/${avatar}`);
                }
                if (segs.length === 2) {
                    return [
                        makeDirent('card.json', 'file'),
                        makeDirent('aux_worlds.json', 'file'),
                        makeDirent('bound-presets', 'directory'),
                        makeDirent('bound-preset-state', 'directory'),
                        makeDirent('state', 'directory'),
                    ];
                }
                if (segs.length === 3 && segs[2] === 'bound-presets') {
                    const names = await listBoundPresetNamesCached(ctx, avatar);
                    return names.map(name => makeDirent(`${name}.json`, 'file'));
                }
                if (segs.length === 3 && segs[2] === 'bound-preset-state') {
                    const names = await listBoundPresetNamesCached(ctx, avatar);
                    return names.map(name => makeDirent(name, 'directory'));
                }
                if (segs.length === 4 && segs[2] === 'bound-preset-state') {
                    const encodedKey = encodeBoundPresetStateKey(avatar, segs[3]);
                    const namespaces = await cachedVfsRead(
                        ctx,
                        `char:bp_state_ns\0${avatar}\0${segs[3]}`,
                        () => listPresetStateNamespaces(ctx.owner, 'openai', encodedKey),
                    );
                    return namespaces.map(ns => makeDirent(`${ns}.json`, 'file'));
                }
                if (segs.length === 3 && segs[2] === 'state') {
                    const namespaces = await cachedVfsRead(
                        ctx,
                        `char:state_ns:${avatar}`,
                        () => listCharacterStateNamespaces(ctx.owner, { avatarUrl: avatar }),
                    );
                    return namespaces.map(ns => makeDirent(`${ns}.json`, 'file'));
                }
            }
            throw vfsError('ENOTDIR', `Not a directory: /character/${segs.join('/')}`);
        },

        async readFile(segs) {
            if (segs.length === 1 && segs[0] === 'catalog.json') {
                return formatJson(await buildCatalogCached(ctx));
            }
            if (segs[0] === 'by-avatar' && segs.length >= 3) {
                const avatar = segs[1];
                if (!characterExists(ctx.owner, avatar)) {
                    throw vfsError('ENOENT', `Character not found: /character/by-avatar/${avatar}`);
                }
                if (segs.length === 3 && segs[2] === 'card.json') {
                    const snap = await readCharacterCardCached(ctx, avatar);
                    return formatJson(snap.value);
                }
                if (segs.length === 3 && segs[2] === 'aux_worlds.json') {
                    const settings = (await cachedVfsRead(ctx, 'settings', () => getSettings(ctx.owner))) || {};
                    return formatJson(getAuxWorldsForAvatar(settings, avatar));
                }
                if (segs.length === 4 && segs[2] === 'bound-presets') {
                    const name = stripJsonSuffix(segs[3]);
                    if (!name) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    const snap = await readBoundPresetCached(ctx, avatar, name);
                    if (!snap.existed) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    return formatJson(snap.value);
                }
                if (segs.length === 5 && segs[2] === 'bound-preset-state') {
                    const ns = stripJsonSuffix(segs[4]);
                    if (!ns) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    const snap = await readBoundPresetStateCached(ctx, avatar, segs[3], ns);
                    if (!snap.existed) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    return formatJson(snap.value);
                }
                if (segs.length === 4 && segs[2] === 'state') {
                    const ns = stripJsonSuffix(segs[3]);
                    if (!ns) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    const snap = await readCharacterStateCached(ctx, avatar, ns);
                    if (!snap.existed) throw vfsError('ENOENT', `Not found: /character/${segs.join('/')}`);
                    return formatJson(snap.value);
                }
            }
            throw vfsError('ENOENT', `File not found: /character/${segs.join('/')}`);
        },

        async writeFile(segs, content) {
            const fullPath = `/character/${segs.join('/')}`;
            if (segs.length === 1 && segs[0] === 'catalog.json') {
                throw vfsError('EROFS', `Read-only character catalog: ${fullPath}`);
            }
            if (segs[0] === 'by-avatar' && segs.length >= 3) {
                const avatar = segs[1];
                if (!characterExists(ctx.owner, avatar)) {
                    throw vfsError('ENOENT', `Character not found: /character/by-avatar/${avatar}`);
                }
                if (segs.length === 3 && segs[2] === 'card.json') {
                    const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                    await writeCharacterCardDirect(ctx, avatar, parsed);
                    return;
                }
                if (segs.length === 3 && segs[2] === 'aux_worlds.json') {
                    const parsed = parseJsonWrite(content, fullPath);
                    await writeAuxWorldsForAvatar(ctx, avatar, parsed);
                    return;
                }
                if (segs.length === 4 && segs[2] === 'bound-presets') {
                    const name = stripJsonSuffix(segs[3]);
                    if (!name) throw vfsError('EINVAL', `Bound preset filename must end in .json: ${fullPath}`);
                    const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                    await writeBoundPresetDirect(ctx, avatar, name, parsed);
                    return;
                }
                if (segs.length === 5 && segs[2] === 'bound-preset-state') {
                    const ns = stripJsonSuffix(segs[4]);
                    if (!ns) throw vfsError('EINVAL', `State filename must end in .json: ${fullPath}`);
                    const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                    await writeBoundPresetStateDirect(ctx, avatar, segs[3], ns, parsed);
                    return;
                }
                if (segs.length === 4 && segs[2] === 'state') {
                    const ns = stripJsonSuffix(segs[3]);
                    if (!ns) throw vfsError('EINVAL', `State filename must end in .json: ${fullPath}`);
                    const parsed = parseJsonWrite(content, fullPath, { expectObject: true });
                    await writeCharacterStateDirect(ctx, avatar, ns, parsed);
                    return;
                }
            }
            throw vfsError('EROFS', `Cannot write to ${fullPath}`);
        },

        assertCanRemoveFile(segs) {
            const fullPath = `/character/${segs.join('/')}`;
            if (segs[0] === 'by-avatar' && segs.length >= 4) {
                if (segs.length === 4 && segs[2] === 'bound-presets' && stripJsonSuffix(segs[3])) return;
                if (segs.length === 5 && segs[2] === 'bound-preset-state' && stripJsonSuffix(segs[4])) return;
                if (segs.length === 4 && segs[2] === 'state' && stripJsonSuffix(segs[3])) return;
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async rm(segs) {
            const fullPath = `/character/${segs.join('/')}`;
            if (segs[0] === 'by-avatar' && segs.length >= 4) {
                const avatar = segs[1];
                if (segs.length === 4 && segs[2] === 'bound-presets') {
                    const name = stripJsonSuffix(segs[3]);
                    if (!name) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    await deleteBoundPresetDirect(ctx, avatar, name);
                    return;
                }
                if (segs.length === 5 && segs[2] === 'bound-preset-state') {
                    const ns = stripJsonSuffix(segs[4]);
                    if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    await deleteBoundPresetStateDirect(ctx, avatar, segs[3], ns);
                    return;
                }
                if (segs.length === 4 && segs[2] === 'state') {
                    const ns = stripJsonSuffix(segs[3]);
                    if (!ns) throw vfsError('ENOENT', `Not found: ${fullPath}`);
                    await deleteCharacterStateDirect(ctx, avatar, ns);
                    return;
                }
            }
            throw vfsError('EROFS', `Cannot remove ${fullPath}`);
        },

        async mv(srcSegs, dstSegs) {
            if (srcSegs.length === 4 && dstSegs.length === 4
                && srcSegs[0] === 'by-avatar' && dstSegs[0] === 'by-avatar'
                && srcSegs[1] === dstSegs[1]
                && srcSegs[2] === 'bound-presets' && dstSegs[2] === 'bound-presets') {
                const oldName = stripJsonSuffix(srcSegs[3]);
                const newName = stripJsonSuffix(dstSegs[3]);
                if (!oldName || !newName) {
                    throw vfsError('EINVAL', 'Bound preset filenames must end in .json');
                }
                await renameBoundPresetDirect(ctx, srcSegs[1], oldName, newName);
                return true;
            }
            return false;
        },
    };
}
