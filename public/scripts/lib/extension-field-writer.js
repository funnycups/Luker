// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure serialized coordinator for character extension-field writes
 * (`writeExtensionField` and `writeExtensionFieldBulk`).
 *
 * Guarantees:
 *   - Per-(character, key) serialized persists and read/modify/write callbacks.
 *   - Ownership tokens tied to live character object identity (`WeakMap`),
 *     so index shifts publish safely while replaced/removed cards are skipped.
 *   - Bulk updates drain all queued single persists for targeted cards before
 *     issuing the bulk request, and still publish their acknowledged baseline
 *     when a newer single write queues behind them.
 */

import { invalidateCharacterResource } from '../character/resource-read.js';
import { fingerprintJsonValue } from './json-fingerprint.js';

export const UNSET_VALUE = '__@@UNSET@@__';

export function stripUnsetSentinels(node) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
        return node.map(item => stripUnsetSentinels(item));
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
        if (v === UNSET_VALUE) continue;
        out[k] = stripUnsetSentinels(v);
    }
    return out;
}

function isCharacterPresent(context, character) {
    return Boolean(character) && Array.isArray(context?.characters) && context.characters.includes(character);
}

/**
 * @param {object} deps
 * @param {() => { characters: any[], characterId?: number, menuType?: string }} deps.getContext
 * @param {() => Record<string, string>} deps.getRequestHeaders
 * @param {(value: any) => any} deps.cloneAsJsonWire
 * @param {(obj: object, path: string, value: any) => void} deps.setValueByPath
 * @param {(obj: object, path: string) => void} deps.deleteValueByPath
 * @param {(jsonData: string) => void} [deps.syncActiveCharacterJsonData]
 */
export function createExtensionFieldWriter({
    getContext,
    getRequestHeaders,
    cloneAsJsonWire,
    setValueByPath,
    deleteValueByPath,
    syncActiveCharacterJsonData = () => {},
    unshallowCharacter: explicitUnshallowCharacter,
}) {
    const extensionFieldWrites = new WeakMap();
    const extensionFieldMutations = new WeakMap();
    const extensionFieldPersists = new WeakMap();
    const extensionFieldPersistTokens = new WeakMap();
    const inFlightHydrations = new Map();

    function resolveUnshallowFn(context) {
        if (typeof explicitUnshallowCharacter === 'function') {
            return explicitUnshallowCharacter;
        }
        if (typeof context?.unshallowCharacter === 'function') {
            return context.unshallowCharacter.bind(context);
        }
        return null;
    }

    function findCharacterLocation(context, avatar, hintIndex) {
        const list = Array.isArray(context?.characters) ? context.characters : [];
        if (hintIndex !== undefined && hintIndex !== null && list[hintIndex]?.avatar === avatar) {
            return { character: list[hintIndex], index: hintIndex };
        }
        const foundIndex = list.findIndex((item) => item?.avatar === avatar);
        if (foundIndex !== -1) {
            return { character: list[foundIndex], index: foundIndex };
        }
        return { character: null, index: -1 };
    }

    async function ensureCharacterHydratedForExtensionWrite(character, hintIndex, key) {
        if (!character || character.shallow !== true) {
            return { character, characterId: hintIndex };
        }
        const avatar = String(character.avatar || '');
        if (!avatar) {
            throw new Error(
                `Cannot write extension field "${key}" on unhydrated shallow character at index ${hintIndex}: missing avatar filename.`,
            );
        }

        let hydrationPromise = inFlightHydrations.get(avatar);
        if (!hydrationPromise) {
            hydrationPromise = (async () => {
                const live = getContext();
                const { character: current, index } = findCharacterLocation(live, avatar, hintIndex);
                if (!current || index === -1) {
                    throw new Error(`Cannot hydrate character "${avatar}" for extension field "${key}": character is not loaded.`);
                }
                if (current.shallow === true) {
                    const unshallow = resolveUnshallowFn(live);
                    if (typeof unshallow !== 'function') {
                        throw new Error(
                            `Cannot write extension field "${key}" on unhydrated shallow character "${avatar}": unshallowCharacter is unavailable.`,
                        );
                    }
                    await unshallow(index);
                }
            })().finally(() => {
                if (inFlightHydrations.get(avatar) === hydrationPromise) {
                    inFlightHydrations.delete(avatar);
                }
            });
            inFlightHydrations.set(avatar, hydrationPromise);
        }

        await hydrationPromise;

        const refreshed = getContext();
        const { character: hydratedChar, index: hydratedIndex } = findCharacterLocation(refreshed, avatar, hintIndex);
        if (!hydratedChar || hydratedChar.shallow === true) {
            throw new Error(
                `Refusing to overwrite extension field "${key}" on character "${avatar}": character remained shallow after hydration.`,
            );
        }
        return { character: hydratedChar, characterId: hydratedIndex };
    }

    async function enqueueExtensionFieldPersist(persists, persistTokens, key, run) {
        const previous = persists.get(key) || Promise.resolve();
        const next = previous.catch(() => {}).then(() => {
            const persistToken = {};
            persistTokens.set(key, persistToken);
            return run(persistToken);
        });
        persists.set(key, next);
        try { return await next; } finally { if (persists.get(key) === next) persists.delete(key); }
    }

    async function persistExtensionField(characterId, character, key, value, writes, token, previousFingerprint, { isCurrent, ifMatch, onAcknowledged, requireSaved = false, isWriteOwned = () => writes.get(key) === token }) {
        const extensionPath = `data.extensions.${key}`;
        const isUnset = value === UNSET_VALUE;
        const saveDataRequest = {
            avatar: character.avatar,
            data: {
                extensions: {
                    [key]: value,
                },
            },
            replacePaths: [`data.extensions.${key}`],
        };
        if (ifMatch !== undefined) saveDataRequest.ifMatch = ifMatch;

        const body = JSON.stringify(saveDataRequest);
        const summary = Array.isArray(value)
            ? {
                kind: 'array',
                length: value.length,
                sampleIds: value.slice(0, 5).map(item => String(item?.id || '')),
                bodyLength: body.length,
            }
            : {
                kind: typeof value,
                bodyLength: body.length,
            };

        console.info('[Extensions] writeExtensionField requested', {
            characterId,
            contextCharacterId: getContext().characterId,
            avatar: character.avatar || null,
            key,
            path: extensionPath,
            hasJsonData: Boolean(character.json_data),
            valueSummary: summary,
            isUnset,
        });

        const mergeResponse = await fetch('/api/characters/merge-attributes', {
            method: 'POST',
            headers: getRequestHeaders(),
            body,
        });

        console.info('[Extensions] writeExtensionField merge response', {
            characterId,
            avatar: character.avatar || null,
            key,
            status: mergeResponse.status,
            ok: mergeResponse.ok,
            statusText: mergeResponse.statusText,
        });

        if (!mergeResponse.ok) {
            if (requireSaved) {
                throw new Error(`Failed to save extension field (${mergeResponse.status}): ${mergeResponse.statusText}`);
            }
            console.error('Failed to save extension field', mergeResponse.statusText);
            return false;
        }
        if (character.avatar) {
            await invalidateCharacterResource(character.avatar);
        }
        if (!isCurrent()) return false;

        const live = getContext();
        if (isWriteOwned() && isCharacterPresent(live, character) && fingerprintJsonValue(character.data?.extensions?.[key]) === previousFingerprint) {
            const parsedWrittenValue = JSON.parse(body).data.extensions[key];
            const writtenValue = !isUnset && parsedWrittenValue && typeof parsedWrittenValue === 'object'
                ? stripUnsetSentinels(parsedWrittenValue)
                : parsedWrittenValue;
            if (isUnset) deleteValueByPath(character, extensionPath);
            else setValueByPath(character, extensionPath, writtenValue);
            if (character.json_data) {
                const jsonData = JSON.parse(character.json_data);
                if (isUnset) deleteValueByPath(jsonData, extensionPath);
                else setValueByPath(jsonData, extensionPath, writtenValue);
                character.json_data = JSON.stringify(jsonData);
                if (character.avatar && live.characters[live.characterId] === character && live.menuType !== 'create') {
                    syncActiveCharacterJsonData(character.json_data);
                }
            }
            onAcknowledged?.(mergeResponse);
        }
        return mergeResponse.ok;
    }

    async function writeExtensionField(characterId, key, value, { isCurrent = () => true, ifMatch, onAcknowledged, requireSaved = false } = {}) {
        const context = getContext();
        let character = context.characters[characterId];
        if (!character) {
            if (requireSaved) throw new Error('Character not found');
            console.error('Character not found', characterId);
            return false;
        }
        if (character.shallow === true) {
            ({ character, characterId } = await ensureCharacterHydratedForExtensionWrite(character, characterId, key));
        }
        const writes = extensionFieldWrites.get(character) || new Map();
        extensionFieldWrites.set(character, writes);
        const persists = extensionFieldPersists.get(character) || new Map();
        extensionFieldPersists.set(character, persists);
        const persistTokens = extensionFieldPersistTokens.get(character) || new Map();
        extensionFieldPersistTokens.set(character, persistTokens);

        if (typeof value === 'function') {
            const queues = extensionFieldMutations.get(character) || new Map();
            extensionFieldMutations.set(character, queues);
            const previous = queues.get(key) || Promise.resolve();
            const next = previous.catch(() => {}).then(async () => {
                while (persists.has(key)) {
                    await persists.get(key).catch(() => {});
                }
                if (!isCharacterPresent(getContext(), character) || !isCurrent()) return false;
                if (character.shallow === true) {
                    throw new Error(`Refusing to run extension updater "${key}" on shallow character "${character.avatar || characterId}".`);
                }
                const current = character.data?.extensions?.[key];
                const sourceFingerprint = fingerprintJsonValue(current);
                const token = {};
                writes.set(key, token);
                const replacement = await value(cloneAsJsonWire(current));
                if (!isCharacterPresent(getContext(), character) || writes.get(key) !== token || fingerprintJsonValue(character.data?.extensions?.[key]) !== sourceFingerprint || !isCurrent()) return false;
                return enqueueExtensionFieldPersist(persists, persistTokens, key, persistToken =>
                    persistExtensionField(characterId, character, key, replacement, writes, token, sourceFingerprint, {
                        isCurrent,
                        ifMatch,
                        onAcknowledged,
                        requireSaved,
                        isWriteOwned: () => persistTokens.get(key) === persistToken,
                    }),
                );
            });
            queues.set(key, next);
            try { return await next; } finally { if (queues.get(key) === next) queues.delete(key); }
        }

        if (!isCurrent()) return false;
        const token = {};
        writes.set(key, token);
        return enqueueExtensionFieldPersist(persists, persistTokens, key, persistToken => {
            if (!isCharacterPresent(getContext(), character) || !isCurrent()) return false;
            if (character.shallow === true) {
                throw new Error(`Refusing to overwrite extension field "${key}" on shallow character "${character.avatar || characterId}".`);
            }
            return persistExtensionField(characterId, character, key, value, writes, token, fingerprintJsonValue(character.data?.extensions?.[key]), {
                isCurrent,
                ifMatch,
                onAcknowledged,
                requireSaved,
                isWriteOwned: () => persistTokens.get(key) === persistToken,
            });
        });
    }

    async function writeExtensionFieldBulk(avatars, key, value, { filterPath } = {}) {
        const extensionPath = `data.extensions.${key}`;
        const isUnset = value === UNSET_VALUE;
        const avatarList = Array.isArray(avatars) && avatars.length > 0 ? avatars : [];
        const avatarFilter = avatarList.length > 0 ? new Set(avatarList) : null;

        const requestBody = {
            avatars: avatarList,
            data: {
                data: {
                    extensions: {
                        [key]: value,
                    },
                },
            },
            replacePaths: [`data.extensions.${key}`],
        };

        const resolvedFilterPath = filterPath ?? (isUnset ? extensionPath : undefined);
        if (resolvedFilterPath) {
            requestBody.filter = { path: resolvedFilterPath };
        }

        const body = JSON.stringify(requestBody);

        while (true) {
            const currentContext = getContext();
            const currentEntries = (Array.isArray(currentContext.characters) ? currentContext.characters : [])
                .map((character, index) => ({ character, index }))
                .filter(({ character }) => character && (!avatarFilter || avatarFilter.has(character.avatar)));
            const shallowEntries = currentEntries.filter(({ character }) => character.shallow === true);
            if (shallowEntries.length > 0) {
                await Promise.all(
                    shallowEntries.map(({ character, index }) => ensureCharacterHydratedForExtensionWrite(character, index, key)),
                );
                continue;
            }
            const priorPersists = [];
            for (const { character } of currentEntries) {
                const persists = extensionFieldPersists.get(character);
                if (persists?.has(key)) priorPersists.push(persists.get(key));
            }
            if (priorPersists.length === 0) break;
            await Promise.allSettled(priorPersists);
        }

        const bulkToken = {};
        let resolveBulkDone;
        const bulkDone = new Promise(resolve => { resolveBulkDone = resolve; });
        const trackedChars = [];
        const trackedSet = new Set();
        const preFetchContext = getContext();
        for (const character of (Array.isArray(preFetchContext.characters) ? preFetchContext.characters : [])) {
            if (!character || (avatarFilter && !avatarFilter.has(character.avatar))) continue;
            if (character.shallow === true) {
                throw new Error(
                    `Refusing to bulk-overwrite extension field "${key}" on unhydrated shallow character "${character.avatar}".`,
                );
            }
            let writes = extensionFieldWrites.get(character);
            if (!writes) extensionFieldWrites.set(character, writes = new Map());
            let persists = extensionFieldPersists.get(character);
            if (!persists) extensionFieldPersists.set(character, persists = new Map());
            let persistTokens = extensionFieldPersistTokens.get(character);
            if (!persistTokens) extensionFieldPersistTokens.set(character, persistTokens = new Map());
            writes.set(key, bulkToken);
            persistTokens.set(key, bulkToken);
            persists.set(key, bulkDone);
            trackedChars.push({ character, persists });
            trackedSet.add(character);
        }

        try {
            const mergeResponse = await fetch('/api/characters/merge-attributes', {
                method: 'POST',
                headers: getRequestHeaders(),
                body,
            });

            if (!mergeResponse.ok) {
                console.error('Bulk extension field update failed', mergeResponse.statusText);
                throw new Error(`Bulk extension field update failed: ${mergeResponse.status} ${mergeResponse.statusText}`);
            }

            const result = await mergeResponse.json();
            const updatedSet = new Set(result.updated);
            if (updatedSet.size === 0) {
                return result;
            }
            await Promise.all([...updatedSet].map((avatar) => invalidateCharacterResource(avatar)));
            const parsedWrittenValue = JSON.parse(body).data.data.extensions[key];
            const writtenValue = !isUnset && parsedWrittenValue && typeof parsedWrittenValue === 'object'
                ? stripUnsetSentinels(parsedWrittenValue)
                : parsedWrittenValue;

            const live = getContext();
            const locallyUpdated = new Set();
            for (const character of (Array.isArray(live.characters) ? live.characters : [])) {
                if (!character || !updatedSet.has(character.avatar)) continue;
                const writes = extensionFieldWrites.get(character);
                const persistTokens = extensionFieldPersistTokens.get(character);
                if (trackedSet.has(character)) {
                    if (persistTokens?.get(key) !== bulkToken) continue;
                } else if (writes?.has(key) || persistTokens?.has(key)) {
                    continue;
                }

                const perCharacterValue = !isUnset && writtenValue && typeof writtenValue === 'object'
                    ? structuredClone(writtenValue)
                    : writtenValue;

                if (isUnset) {
                    deleteValueByPath(character, extensionPath);
                } else {
                    setValueByPath(character, extensionPath, perCharacterValue);
                }

                if (character.json_data) {
                    const jsonData = JSON.parse(character.json_data);
                    if (isUnset) {
                        deleteValueByPath(jsonData, extensionPath);
                    } else {
                        setValueByPath(jsonData, extensionPath, structuredClone(perCharacterValue));
                    }
                    character.json_data = JSON.stringify(jsonData);
                }
                locallyUpdated.add(character);
            }

            if (live.characterId !== undefined && live.menuType !== 'create') {
                const activeChar = live.characters[live.characterId];
                if (activeChar && locallyUpdated.has(activeChar) && activeChar.json_data) {
                    syncActiveCharacterJsonData(activeChar.json_data);
                }
            }

            return result;
        } finally {
            for (const { persists } of trackedChars) {
                if (persists.get(key) === bulkDone) persists.delete(key);
            }
            resolveBulkDone();
        }
    }

    return {
        writeExtensionField,
        writeExtensionFieldBulk,
    };
}
